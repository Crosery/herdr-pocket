import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, ConvEvent, HerdrDoc, HerdrDocNode } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { renderHrpSkillBundle } from "../src/hrpSkill.ts";
import { controlAddress } from "../src/platform.ts";
import {
  AREA_MATCH_EPSILON,
  SPATIAL_ERROR_CODES,
  SpatialControlError,
  THREAD_READ_RESULT_MAX_BYTES,
  clipUtf8CodepointSafe,
  decodeThreadPointer,
  encodeThreadPointer,
  formatBudgetedThreadEvents,
  inspectHerdrDocSpatialLayout,
  inspectHerdrTabLayout,
  parseGridSpec,
  planEqualAreaGrid,
  rebalanceHerdrTabRoot,
} from "../src/spatialLayout.ts";
import { lineSplitter } from "../src/util.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(HERE, "../src/cli.ts");

function runCliAsync(
  args: string[],
  envOverrides?: Record<string, string | undefined>,
  cwd?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const mergedEnv: Record<string, string | undefined> = {
      ...process.env,
      // Clear any ambient Pocket/Herdr terminal markers from the outer host shell so tests are 100% isolated.
      HERDR_POCKET_AGENT_KEY: undefined,
      HERDR_AGENT_KEY: undefined,
      HERDR_POCKET_TERMINAL: undefined,
      HC_TERMINAL_ID: undefined,
      HC_TERMINAL: undefined,
      HERDR_TERMINAL_ID: undefined,
      HERDR_TERMINAL: undefined,
      HERDR_PANE: undefined,
      HERDR_POCKET_SESSION_KEY: undefined,
      UNIFLO_SESSION_KEY: undefined,
      HRP_OUTPUT: undefined,
      ...envOverrides,
    };
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(mergedEnv)) {
      if (v !== undefined) cleanEnv[k] = v;
    }
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: cleanEnv,
      ...(cwd ? { cwd } : {}),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function makeAgent(
  localId: string,
  opts: Partial<Agent> & { deviceId?: string } = {},
): Agent {
  const deviceId = opts.deviceId ?? "dev1";
  return {
    deviceId,
    key: `${deviceId}/hc:${localId}`,
    localId,
    source: "hc",
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 1_700_000_000_000,
    cwd: "/repo",
    programPid: 90_000 + localId.charCodeAt(localId.length - 1),
    ...opts,
  };
}

function makeBlock(id: string, terminal: string, weight = 1): HerdrDocNode {
  return { id, type: "block", size: { weight }, content: { terminal } };
}

interface IsolatedHarness {
  tmpDir: string;
  host: Host;
  server: Server;
  envBase: Record<string, string>;
  getDoc: () => { doc: HerdrDoc; version: number };
  setDoc: (doc: HerdrDoc, version: number) => void;
  spawns: Array<{ argv: string[]; cwd: string; terminalId: string }>;
  docWrites: Array<{ version: number; doc: HerdrDoc }>;
  terminalSends: Array<{ id: string; text: string }>;
  terminalKeys: Array<{ id: string; keys: string[] }>;
  setNextCasConflicts: (count: number, onConflict?: () => void) => void;
  close: () => Promise<void>;
}

async function createIsolatedHostCli(opts: {
  deviceId?: string;
  agents: Agent[];
  doc: HerdrDoc;
  version?: number;
  eventsBySession?: Map<string, ConvEvent[]>;
  omitCapabilities?: boolean;
}): Promise<IsolatedHarness> {
  const tmpDir = mkdtempSync(join(tmpdir(), "hrp-spatial-test-"));
  const deviceId = opts.deviceId ?? "dev1";
  const cfg = {
    deviceId,
    name: "workstation",
    token: "fixture-token",
    server: "http://127.0.0.1:9",
  };
  writeFileSync(join(tmpDir, "hostd.json"), JSON.stringify(cfg), "utf8");

  const host = new Host({
    config: cfg,
    readOnly: false,
    autoStartUniflo: false,
    log: () => {},
  });

  let curDoc: HerdrDoc = structuredClone(opts.doc);
  let curVersion = opts.version ?? 10;
  let spawnSeq = 100;
  let remainingConflicts = 0;
  let conflictHook: (() => void) | undefined;

  const spawns: Array<{ argv: string[]; cwd: string; terminalId: string }> = [];
  const docWrites: Array<{ version: number; doc: HerdrDoc }> = [];
  const terminalSends: Array<{ id: string; text: string }> = [];
  const terminalKeys: Array<{ id: string; keys: string[] }> = [];

  const syncSelfMaps = () => {
    host["selfByKey"] = new Map(host.agents.map((a) => [a.key, a]));
    host["selfByLocal"].clear();
    for (const a of host.agents) {
      host["selfByLocal"].set(a.localId, host["selfByLocal"].has(a.localId) ? null : a);
    }
  };

  host.agents = opts.agents.map((a) => ({ ...a }));
  syncSelfMaps();
  host.collect = () => host.agents;
  host.app.readHerdrDocFromDisk = () => null;

  host.hc.list = async () => {};
  host.hc.label = async () => {};
  host.hc.send = async (id, text) => {
    terminalSends.push({ id, text });
  };
  host.hc.keys = async (id, keys) => {
    terminalKeys.push({ id, keys });
  };
  host.hc.docGet = async (name) => {
    if (name !== "herdr-app") return null;
    return { value: structuredClone(curDoc), version: curVersion };
  };
  host.hc.docSetCas = async (name, value, version) => {
    if (name !== "herdr-app") throw new Error("unexpected doc name");
    if (remainingConflicts > 0 || version !== curVersion) {
      if (remainingConflicts > 0) {
        remainingConflicts -= 1;
        curVersion += 1;
        conflictHook?.();
      }
      return { ok: false, conflict: true, value: structuredClone(curDoc), version: curVersion };
    }
    curDoc = structuredClone(value as HerdrDoc);
    curVersion += 1;
    docWrites.push({ version: curVersion, doc: structuredClone(curDoc) });
    return { ok: true, version: curVersion };
  };
  host.hc.spawnTerminal = async (argv, cwd) => {
    const terminalId = `tnew${++spawnSeq}`;
    spawns.push({ argv: [...argv], cwd, terminalId });
    return terminalId;
  };

  const eventsMap = opts.eventsBySession ?? new Map<string, ConvEvent[]>();
  host.uniflo.events = async (sessionKey, limit = 120, before?: string) => {
    const all = eventsMap.get(sessionKey) ?? [];
    let filtered = all;
    if (before) {
      const idx = all.findIndex((e) => e.pos === before || e.id === before);
      if (idx >= 0) filtered = all.slice(0, idx);
    }
    const start = Math.max(0, filtered.length - limit);
    const slice = filtered.slice(start);
    return {
      events: slice,
      more: start > 0,
      nextBefore: start > 0 ? (slice[0]?.pos ?? slice[0]?.id ?? null) : null,
    };
  };

  const sockPath = controlAddress(tmpDir);
  const server = createServer((sock) => {
    sock.on(
      "data",
      lineSplitter(async (line) => {
        let req: any;
        try {
          req = JSON.parse(line);
        } catch {
          return;
        }
        let res: unknown;
        try {
          if (req.op === "state") {
            res = {
              ok: true,
              deviceId: host.deviceId,
              connected: true,
              sources: ["hc", "uniflo"],
              local: host.agents.length,
              tools: {},
              ...(opts.omitCapabilities
                ? {}
                : {
                    capabilities: {
                      spatialWhere: true,
                      tabSplit: true,
                      tabRebalance: true,
                      threadRead: true,
                    },
                  }),
              devices: [{ id: deviceId, name: "workstation", kind: "host", online: true, lastSeenAt: Date.now() }],
              agents: host.stateAgents(),
            };
          } else if (req.op === "peer") {
            res = { ok: true, result: await host.peerControl(req) };
          } else {
            res = { ok: false, error: "unknown op" };
          }
        } catch (e) {
          const err = e as Error & {
            code?: string;
            changed?: boolean;
            next?: string[];
            details?: Record<string, unknown>;
          };
          res = {
            ok: false,
            error: err.message,
            ...(err.code ? { code: err.code } : {}),
            ...(err.changed !== undefined ? { changed: err.changed } : {}),
            ...(err.next ? { next: err.next } : {}),
            ...(err.details ? { details: err.details } : {}),
          };
        }
        sock.end(`${JSON.stringify(res)}\n`);
      }),
    );
    sock.on("error", () => {});
  });

  await new Promise<void>((resolve) => server.listen(sockPath, resolve));

  return {
    tmpDir,
    host,
    server,
    envBase: { HERDR_POCKET_HOME: tmpDir },
    getDoc: () => ({ doc: curDoc, version: curVersion }),
    setDoc: (doc, version) => {
      curDoc = structuredClone(doc);
      curVersion = version;
    },
    spawns,
    docWrites,
    terminalSends,
    terminalKeys,
    setNextCasConflicts: (count, onConflict) => {
      remainingConflicts = count;
      conflictHook = onConflict;
    },
    close: async () => {
      host.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Pure Spatial Engine & Exact Equal-Area 1/N Math Unit Tests
// ---------------------------------------------------------------------------

describe("spatialLayout.ts: exact 1/N equal-area grid planner, stack/px guards, and ASCII map", () => {
  test("auto equal-area planner guarantees exact 1/N area with zero holes for N = 1..16", () => {
    for (let n = 1; n <= 16; n += 1) {
      // Build a degenerate nested recursive-halving chain (50%, 25%, 12.5%...) as input!
      let nested: HerdrDocNode = makeBlock("p1", "t1");
      for (let i = 2; i <= n; i += 1) {
        nested = {
          id: `nest_${i}`,
          type: i % 2 === 0 ? "row" : "column",
          size: { weight: 1 },
          children: [nested, makeBlock(`p${i}`, `t${i}`)],
        };
      }

      const rebuilt = rebalanceHerdrTabRoot(nested);
      const layout = inspectHerdrTabLayout({
        deviceId: "d1",
        spaceId: "s1",
        spaceName: "demo",
        tabId: "tab1",
        tabName: "work",
        revision: 1,
        root: rebuilt.root,
        selfLocalId: "t1",
        selfPaneId: "p1",
        selfVisibility: "visible",
        agentByLocalId: new Map(),
      });

      assert.equal(layout.geometry, "normalized", `N=${n}: geometry must be normalized`);
      assert.equal(layout.visiblePaneCount, n, `N=${n}: must preserve all ${n} panes`);
      let totalArea = 0;
      const expectedArea = 1 / n;
      for (const pane of layout.panes) {
        assert.ok(pane.rect, `N=${n}: rect missing on ${pane.paneId}`);
        const area = pane.rect![2] * pane.rect![3];
        assert.ok(
          Math.abs(area - expectedArea) <= AREA_MATCH_EPSILON,
          `N=${n}: pane ${pane.paneId} area=${area} expected=${expectedArea}`,
        );
        totalArea += area;
      }
      assert.ok(Math.abs(totalArea - 1) <= AREA_MATCH_EPSILON, `N=${n}: total area=${totalArea} must equal 1`);

      // Check specific canonical shapes from Codex spec
      if (n === 2) assert.deepEqual(rebuilt.plan.rowCounts, [2]);
      if (n === 3) assert.deepEqual(rebuilt.plan.rowCounts, [3]);
      if (n === 4) assert.deepEqual(rebuilt.plan.rowCounts, [2, 2]);
      if (n === 5) assert.deepEqual(rebuilt.plan.rowCounts, [3, 2]);
      if (n === 6) assert.deepEqual(rebuilt.plan.rowCounts, [3, 3]);
    }
  });

  test("explicit --grid COLSxROWS distinguishes 3x2 (3 cols x 2 rows) from 2x3 and fails closed on mismatch", () => {
    const root6: HerdrDocNode = {
      id: "s0",
      type: "row",
      children: [1, 2, 3, 4, 5, 6].map((i) => makeBlock(`p${i}`, `t${i}`)),
    };

    const g3x2 = rebalanceHerdrTabRoot(root6, { grid: parseGridSpec("3x2") });
    assert.deepEqual(g3x2.plan.rowCounts, [3, 3]);
    assert.equal(g3x2.root.type, "column");
    assert.equal(g3x2.root.children?.length, 2);
    assert.equal(g3x2.root.children?.[0]?.children?.length, 3);
    assert.equal(g3x2.root.children?.[1]?.children?.length, 3);

    const g2x3 = rebalanceHerdrTabRoot(root6, { grid: parseGridSpec("2x3") });
    assert.deepEqual(g2x3.plan.rowCounts, [2, 2, 2]);
    assert.equal(g2x3.root.children?.length, 3);
    assert.equal(g2x3.root.children?.[0]?.children?.length, 2);

    assert.throws(
      () => planEqualAreaGrid(5, parseGridSpec("3x2")),
      (err: unknown) =>
        err instanceof SpatialControlError &&
        err.code === SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH &&
        err.changed === false &&
        /5 panes exist; 3x2 needs 6/.test(err.message),
    );
  });

  test("stack-inactive caller never mislabels active stack page as *YOU and rebalance preserves all stack members", () => {
    const stackNode: HerdrDocNode = {
      id: "stk1",
      type: "stack",
      active: "p2",
      size: { weight: 1 },
      children: [makeBlock("p2", "t2"), makeBlock("p3", "t3")],
    };
    const doc: HerdrDoc = {
      spaces: [
        {
          id: "s1",
          name: "workspace",
          folder: "/repo",
          tabs: [
            {
              id: "tab7",
              name: "main",
              root: {
                id: "r1",
                type: "row",
                children: [makeBlock("p1", "t1", 3), stackNode],
              },
            },
          ],
        },
      ],
    };

    const layout = inspectHerdrDocSpatialLayout(doc, {
      deviceId: "d1",
      revision: 18,
      selfLocalId: "t3",
      agentByLocalId: new Map([
        ["t1", makeAgent("t1", { deviceId: "d1" })],
        ["t2", makeAgent("t2", { deviceId: "d1" })],
        ["t3", makeAgent("t3", { deviceId: "d1" })],
      ]),
    });
    assert.ok(layout);
    assert.equal(layout.selfPaneId, "p3");
    assert.equal(layout.selfVisibility, "stack-inactive");
    assert.equal(layout.visiblePaneCount, 2);
    assert.equal(layout.stackedInactiveCount, 1);
    assert.equal(layout.panes.some((p) => p.isSelf), false, "active stack page must NEVER be marked isSelf");
    assert.doesNotMatch(layout.ascii, /\*YOU/, "ASCII map must not put *YOU on visible active page");
    assert.match(layout.summary, /stack-inactive/);

    // Rebalancing preserves the entire stack node and its inactive member t3!
    const reb = rebalanceHerdrTabRoot(doc.spaces[0]!.tabs[0]!.root);
    const rebasedStack = reb.root.children?.find((c) => c.type === "stack");
    assert.ok(rebasedStack, "stack node must remain intact");
    assert.equal(rebasedStack.active, "p2");
    assert.deepEqual(
      rebasedStack.children?.map((c) => c.id),
      ["p2", "p3"],
    );
  });

  test("fixed-px, plugin/mod, and hidden nodes fail closed on rebalance while fixed-px stays readable in where", () => {
    const pxRoot: HerdrDocNode = {
      id: "r1",
      type: "row",
      children: [
        { id: "p1", type: "block", size: { px: 280 }, content: { terminal: "t1" } },
        makeBlock("p2", "t2"),
      ],
    };
    const pxLayout = inspectHerdrTabLayout({
      deviceId: "d1",
      spaceId: "s1",
      spaceName: "s1",
      tabId: "tab1",
      tabName: "tab1",
      revision: 4,
      root: pxRoot,
      selfLocalId: "t2",
      selfPaneId: "p2",
      selfVisibility: "visible",
      agentByLocalId: new Map(),
    });
    assert.equal(pxLayout.geometry, "unknown");
    assert.equal(pxLayout.order, "tree");
    assert.equal(pxLayout.rebalanceable, false);
    assert.equal(pxLayout.panes[0]?.rect, null);
    assert.equal(pxLayout.panes[1]?.rect, null);
    assert.match(pxLayout.ascii, /exact proportions unknown/);

    assert.throws(
      () => rebalanceHerdrTabRoot(pxRoot),
      (err: unknown) => err instanceof SpatialControlError && err.code === SPATIAL_ERROR_CODES.UNREBALANCEABLE_LAYOUT && err.changed === false,
    );

    const modRoot: HerdrDocNode = {
      id: "r2",
      type: "row",
      children: [
        { id: "pm", type: "block", content: { mod: "explorer", props: {} } },
        makeBlock("p2", "t2"),
      ],
    };
    assert.throws(
      () => rebalanceHerdrTabRoot(modRoot),
      (err: unknown) => err instanceof SpatialControlError && err.code === SPATIAL_ERROR_CODES.UNREBALANCEABLE_LAYOUT && err.changed === false,
    );

    const hiddenRoot: HerdrDocNode = {
      id: "r3",
      type: "row",
      children: [{ ...makeBlock("p1", "t1"), hidden: true }, makeBlock("p2", "t2")],
    };
    assert.throws(
      () => rebalanceHerdrTabRoot(hiddenRoot),
      (err: unknown) => err instanceof SpatialControlError && err.code === SPATIAL_ERROR_CODES.UNREBALANCEABLE_LAYOUT && err.changed === false,
    );
  });
});

// ---------------------------------------------------------------------------
// 2. Thread Pointer Codec & T3Code-Grade 30,000 UTF-8 Byte Budgeter
// ---------------------------------------------------------------------------

describe("spatialLayout.ts: opaque thread pointer codec & 30,000 UTF-8 byte transcript budgeter", () => {
  test("pointer round-trips cleanly and rejects tampered/malformed pointers", () => {
    const ptr = encodeThreadPointer({ deviceId: "d1", agentKey: "d1/hc:t2", sessionKey: "codex:sess-42" });
    assert.ok(ptr.startsWith("thread:"));
    const decoded = decodeThreadPointer(ptr);
    assert.deepEqual(decoded, { v: 1, deviceId: "d1", agentKey: "d1/hc:t2", sessionKey: "codex:sess-42" });

    assert.throws(() => decodeThreadPointer("not-a-pointer"), SpatialControlError);
    assert.throws(() => decodeThreadPointer("thread:!!!invalid!!!"), SpatialControlError);
    assert.throws(
      () => decodeThreadPointer(`thread:${Buffer.from('{"v":99}', "utf8").toString("base64url")}`),
      SpatialControlError,
    );
  });

  test("enforces strict <= 30,000 UTF-8 byte cap, lowers via maxBytes, truncates surrogate/CJK safely, and strips reasoning/secrets", () => {
    const sessionRef = {
      deviceId: "d1",
      agentKey: "d1/hc:rowan",
      sessionKey: "claude:rowan-1",
      harness: "claude",
      title: "Rowan",
      threadPointer: encodeThreadPointer({ deviceId: "d1", agentKey: "d1/hc:rowan", sessionKey: "claude:rowan-1" }),
    };

    const hugeEvents: ConvEvent[] = [
      { id: "e1", session: "claude:rowan-1", ts: 1000, kind: "reasoning", text: "HIDDEN_CHAIN_OF_THOUGHT_MUST_NOT_LEAK" },
      {
        id: "e2",
        session: "claude:rowan-1",
        ts: 1001,
        kind: "tool_call",
        call_id: "c1",
        name: "read_secret",
        input: { apiKey: ["sk", "secret-must-not-leak-0000000000000000"].join("-"), privatePath: "/etc/shadow" },
      },
      {
        id: "e3",
        session: "claude:rowan-1",
        ts: 1002,
        kind: "user_message",
        text: JSON.stringify({
          type: "peer_message",
          id: "m1",
          from: "d1/hc:alice",
          text: "Check auth with Bearer hp_secret_must_not_leak_99999",
        }),
      },
      {
        id: "e4",
        session: "claude:rowan-1",
        ts: 1003,
        kind: "assistant_message",
        text: "Decision: use LRU cache with 256MB cap. " + "缓存🚀".repeat(5_000),
      },
      {
        id: "e5",
        session: "claude:rowan-1",
        ts: 1004,
        kind: "assistant_message",
        partial: true,
        text: "PARTIAL_STREAM_MUST_BE_EXCLUDED",
      },
    ];

    // 1) Default budget (<= 30,000 bytes), even when caller asks for 500,000!
    const capped = formatBudgetedThreadEvents({
      sessionRef,
      rawEvents: hugeEvents,
      maxBytes: 500_000,
    });
    const rawJson = JSON.stringify(capped);
    const actualBytes = Buffer.byteLength(rawJson, "utf8");
    assert.ok(actualBytes <= THREAD_READ_RESULT_MAX_BYTES, `serialized bytes ${actualBytes} > 30,000`);
    assert.equal(capped.bytesUsed, actualBytes);
    assert.equal(capped.maxBytes, THREAD_READ_RESULT_MAX_BYTES);
    assert.equal(capped.truncated, true);
    assert.ok(capped.nextBefore && capped.nextBefore.startsWith("msg:e4:"), `expected intra-message cursor, got ${capped.nextBefore}`);
    assert.doesNotMatch(rawJson, /HIDDEN_CHAIN_OF_THOUGHT/);
    assert.doesNotMatch(rawJson, /PARTIAL_STREAM_MUST_BE_EXCLUDED/);
    assert.doesNotMatch(rawJson, /sk-secret-must-not-leak/);
    assert.doesNotMatch(rawJson, /hp_secret_must_not_leak/);
    // Verify zero replacement chars or broken UTF-16 surrogates in truncated text!
    const msgText = capped.events[0]!.text;
    assert.equal(msgText.includes("\ufffd"), false);
    assert.equal(Buffer.from(msgText, "utf8").toString("utf8"), msgText);

    // 2) Paging with returned `msg:e4:<offset>` cursor retrieves earlier slice cleanly!
    const page2 = formatBudgetedThreadEvents({
      sessionRef,
      rawEvents: hugeEvents,
      maxBytes: 2_000,
      before: capped.nextBefore!,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(page2), "utf8") <= 2_000);
    assert.equal(page2.events.length, 1);
    assert.equal(page2.events[0]!.eventId, "e4");

    // 3) Smaller messages preserve true peer sender attribution and omit private tool_call input!
    const small = formatBudgetedThreadEvents({
      sessionRef,
      rawEvents: hugeEvents.slice(0, 3),
    });
    assert.equal(small.truncated, false);
    assert.equal(small.events.some((e) => e.kind === "reasoning"), false);
    const toolEv = small.events.find((e) => e.eventId === "e2");
    assert.equal(toolEv?.text, "[tool_call: read_secret]");
    const peerEv = small.events.find((e) => e.eventId === "e3");
    assert.equal(peerEv?.sender, "d1/hc:alice");
    assert.doesNotMatch(peerEv?.text ?? "", /hp_secret_must_not_leak/);

    // 4) Direct clipUtf8CodepointSafe surrogate pair stress check
    const emojiStr = "😀😃😄😁😆😅😂🤣".repeat(20);
    for (const budget of [5, 7, 10, 13, 19, 31, 64]) {
      const clipped = clipUtf8CodepointSafe(emojiStr, budget, { fromEnd: true });
      assert.ok(Buffer.byteLength(clipped.text, "utf8") <= budget);
      assert.equal(Buffer.from(clipped.text, "utf8").toString("utf8"), clipped.text);
    }
  });
});

// ---------------------------------------------------------------------------
// 3. All 7 Codex Blind CLI Comprehension Contract Scenarios (End-to-End CLI)
// ---------------------------------------------------------------------------

describe("End-to-end CLI comprehension contracts (7 Codex scenarios + help parity + skill)", () => {
  test("Scenario 1: background tab right half with identical active foreground tab + inactive stack page -> zero writes", async () => {
    const doc: HerdrDoc = {
      activeSpaceId: "s1",
      spaces: [
        {
          id: "s1",
          name: "alpha",
          folder: "/repo",
          activeTabId: "tab-fg",
          tabs: [
            {
              id: "tab-fg",
              name: "work",
              active: true,
              root: {
                id: "fg-root",
                type: "row",
                children: [makeBlock("fg1", "tfg1"), makeBlock("fg2", "tfg2"), makeBlock("fg3", "tfg3")],
              },
            },
            {
              id: "tab-bg",
              name: "work",
              active: false,
              root: {
                id: "bg-root",
                type: "row",
                children: [
                  {
                    id: "stk-left",
                    type: "stack",
                    active: "p1",
                    size: { weight: 1 },
                    children: [makeBlock("p1", "t1"), makeBlock("p1-bg", "t1bg")],
                  },
                  makeBlock("p2", "t2"),
                ],
              },
            },
          ],
        },
      ],
    };

    const h = await createIsolatedHostCli({
      doc,
      version: 18,
      agents: [
        makeAgent("tfg1", { where: "alpha / work" }),
        makeAgent("tfg2", { where: "alpha / work" }),
        makeAgent("tfg3", { where: "alpha / work" }),
        makeAgent("t1", { where: "alpha / work", sessionKey: "claude:t1" }),
        makeAgent("t1bg", { where: "alpha / work", sessionKey: "claude:t1bg" }),
        makeAgent("t2", { where: "alpha / work", sessionKey: "claude:t2" }),
      ],
    });
    try {
      const jsonRes = await runCliAsync(["where", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t2",
      });
      assert.equal(jsonRes.status, 0, jsonRes.stderr);
      const env = JSON.parse(jsonRes.stdout) as { ok: boolean; command: string; data: { layout: any; self: any } };
      assert.equal(env.ok, true);
      assert.equal(env.command, "where");
      assert.equal(env.data.layout.tabId, "tab-bg", "must bind to caller's background tab, NOT foreground tab-fg");
      assert.equal(env.data.layout.visiblePaneCount, 2);
      assert.equal(env.data.layout.stackedInactiveCount, 1);
      assert.equal(env.data.layout.selfPaneId, "p2");
      assert.equal(env.data.layout.selfVisibility, "visible");
      assert.equal(env.data.layout.panes[1].label, "right");
      assert.ok(env.data.self.threadPointer.startsWith("thread:"));

      const aiRes = await runCliAsync(["where", "--ai"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t2",
      });
      assert.equal(aiRes.status, 0, aiRes.stderr);
      assert.doesNotMatch(aiRes.stdout, /\x1b\[/);
      assert.match(aiRes.stdout, /tab tab-bg/);
      assert.match(aiRes.stdout, /2 visible panes \(1 stacked inactive\)/);
      assert.match(aiRes.stdout, /you: p2, right half/);
      assert.match(aiRes.stdout, /2 p2 \*YOU/);
      assert.equal(h.docWrites.length, 0, "where must perform zero writes");
      assert.equal(h.spawns.length, 0);
    } finally {
      await h.close();
    }
  });

  test("Scenario 2: --panes TOTAL grows 3 -> 4 equal 1/4 panes (+1 shell), idempotent at 4, refuses shrink 4 -> 3", async () => {
    const doc: HerdrDoc = {
      spaces: [
        {
          id: "s1",
          name: "alpha",
          folder: "/repo",
          tabs: [
            {
              id: "tab-main",
              name: "main",
              root: {
                id: "r1",
                type: "row",
                children: [makeBlock("p_z", "tz", 2), makeBlock("p_a", "ta", 1), makeBlock("p_m", "tm", 1)],
              },
            },
            {
              id: "tab-other",
              name: "other",
              root: makeBlock("p_other", "tother"),
            },
          ],
        },
      ],
    };

    const h = await createIsolatedHostCli({
      doc,
      version: 5,
      agents: [
        makeAgent("tz", { title: "Alpha" }),
        makeAgent("ta", { title: "Zulu" }),
        makeAgent("tm", { title: "Mike" }),
        makeAgent("tother", { title: "Other" }),
      ],
    });
    try {
      // 3 -> 4: adds ONLY 1 new shell pane, preserves all 3 original IDs & leaves tab-other untouched!
      const res = await runCliAsync(["split", "--panes", "4", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "ta",
      });
      assert.equal(res.status, 0, res.stderr);
      const env = JSON.parse(res.stdout) as { ok: boolean; command: string; data: any };
      assert.equal(env.ok, true);
      assert.equal(env.command, "split");
      assert.equal(env.data.tabId, "tab-main");
      assert.equal(env.data.createdPaneIds.length, 1);
      assert.deepEqual(env.data.unchangedPaneIds, ["p_z", "p_a", "p_m"]);
      assert.equal(h.spawns.length, 1);
      assert.deepEqual(h.spawns[0]!.argv, [], "new pane defaults to empty shell");
      for (const pane of env.data.layout.panes) {
        const area = pane.rect[2] * pane.rect[3];
        assert.ok(Math.abs(area - 0.25) <= AREA_MATCH_EPSILON, `expected 1/4 area, got ${area}`);
      }
      assert.equal(h.getDoc().doc.spaces[0]!.tabs[1]!.root.id, "p_other");

      // Idempotent at 4: creates 0 new panes!
      const idem = await runCliAsync(["split", "--panes", "4", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "ta",
      });
      assert.equal(idem.status, 0, idem.stderr);
      const idemEnv = JSON.parse(idem.stdout);
      assert.equal(idemEnv.data.changed, false);
      assert.equal(h.spawns.length, 1, "must NOT create any extra terminal when already at TOTAL");

      // Refuse shrink 4 -> 3 with GRID_SIZE_MISMATCH and ZERO deletion!
      const shrink = await runCliAsync(["split", "--panes", "3", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "ta",
      });
      assert.equal(shrink.status, 2);
      const shrinkEnv = JSON.parse(shrink.stdout);
      assert.equal(shrinkEnv.ok, false);
      assert.equal(shrinkEnv.error.code, SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH);
      assert.equal(shrinkEnv.data.changed, false);
      assert.equal(h.docWrites.length, 1);

      // Reject confusing --count flag with self-correcting message
      const badCount = await runCliAsync(["split", "--count", "2", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "ta",
      });
      assert.equal(badCount.status, 2);
      assert.match(badCount.stdout, /--panes/);
    } finally {
      await h.close();
    }
  });

  test("Scenario 3: --panes 3 --harness codex starts 2 Codex workers alongside existing Claude without touching original", async () => {
    const doc: HerdrDoc = {
      spaces: [{ id: "s1", name: "alpha", folder: "/repo", tabs: [{ id: "tab1", name: "solo", root: makeBlock("p1", "t1") }] }],
    };
    const h = await createIsolatedHostCli({
      doc,
      version: 2,
      agents: [makeAgent("t1", { harness: "claude-code", sessionKey: "claude:s1" })],
    });
    try {
      const res = await runCliAsync(["split", "--panes", "3", "--harness", "codex", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t1",
      });
      assert.equal(res.status, 0, res.stderr);
      const env = JSON.parse(res.stdout);
      assert.equal(env.ok, true);
      assert.equal(env.data.layoutCommitted, true);
      assert.equal(env.data.createdPaneIds.length, 2);
      assert.deepEqual(env.data.unchangedPaneIds, ["p1"]);
      assert.equal(h.spawns.length, 2);
      assert.ok(h.spawns.every((s) => s.argv[0]?.endsWith("codex")));
      assert.equal(env.data.readiness.length, 2);
      assert.equal(env.data.readiness[0].harness, "codex");
      assert.equal(env.data.readiness[0].ready, false, "readiness reported separately from layout commit");
      assert.equal(h.terminalSends.length, 0, "must NOT auto-send messages or tasks");
      assert.equal(h.terminalKeys.length, 0);
      for (const p of env.data.layout.panes) {
        assert.ok(Math.abs(p.rect[2] * p.rect[3] - 1 / 3) <= AREA_MATCH_EPSILON);
      }

      // Also verify --harness self resolves caller's claude-code -> claude launcher!
      const selfRes = await runCliAsync(["split", "--panes", "4", "--harness", "self", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t1",
      });
      assert.equal(selfRes.status, 0, selfRes.stderr);
      assert.equal(h.spawns.length, 3);
      assert.ok(h.spawns[2]!.argv[0]?.endsWith("claude"));
    } finally {
      await h.close();
    }
  });

  test("Scenario 4: deeply nested 6 panes -> `hrp tab rebalance --grid 3x2` produces exact 3 cols x 2 rows, 0 spawns", async () => {
    let nested: HerdrDocNode = makeBlock("p1", "t1");
    for (let i = 2; i <= 6; i += 1) {
      nested = { id: `n${i}`, type: "row", children: [nested, makeBlock(`p${i}`, `t${i}`)] };
    }
    const doc: HerdrDoc = {
      spaces: [{ id: "s1", name: "alpha", folder: "/repo", tabs: [{ id: "tab6", name: "six", root: nested }] }],
    };
    const h = await createIsolatedHostCli({
      doc,
      version: 9,
      agents: [1, 2, 3, 4, 5, 6].map((i) => makeAgent(`t${i}`)),
    });
    try {
      const res = await runCliAsync(["tab", "rebalance", "--grid", "3x2", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t6",
      });
      assert.equal(res.status, 0, res.stderr);
      const env = JSON.parse(res.stdout);
      assert.equal(env.ok, true);
      assert.equal(env.command, "tab rebalance");
      assert.equal(env.data.changed, true);
      assert.equal(h.spawns.length, 0);
      assert.deepEqual(env.data.gridPlan.rowCounts, [3, 3]);
      assert.deepEqual(env.data.unchangedPaneIds, ["p1", "p2", "p3", "p4", "p5", "p6"]);
      const p6 = env.data.layout.panes.find((p: any) => p.paneId === "p6");
      assert.equal(p6.row, 2);
      assert.equal(p6.col, 3);
      assert.match(p6.positionText, /row 2, col 3 \/ 6 panes/);

      // Second rebalance is a successful no-op (changed: false, no extra doc write)!
      const second = await runCliAsync(["rebalance", "--grid", "3x2", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t6",
      });
      assert.equal(second.status, 0, second.stderr);
      const secondEnv = JSON.parse(second.stdout);
      assert.equal(secondEnv.data.changed, false);
      assert.equal(h.docWrites.length, 1);

      // Mismatched grid fails closed with GRID_SIZE_MISMATCH
      const badGrid = await runCliAsync(["tab", "rebalance", "--grid", "4x2", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t6",
      });
      assert.equal(badGrid.status, 2);
      const badEnv = JSON.parse(badGrid.stdout);
      assert.equal(badEnv.error.code, SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH);
      assert.equal(badEnv.data.changed, false);
    } finally {
      await h.close();
    }
  });

  test("Scenario 5: Rowan cache decision read via threadPointer — zero wakeups, pinned session, flag guards", async () => {
    const rowanReal = makeAgent("t-rowan", {
      title: "Rowan",
      harness: "codex",
      sessionKey: "codex:rowan-real",
    });
    const rowanDecoy = makeAgent("t-rowan-decoy", {
      title: "Rowan-old",
      harness: "codex",
      sessionKey: "codex:rowan-decoy",
    });
    const selfAgent = makeAgent("t-self", { harness: "claude", sessionKey: "claude:self-1" });

    const doc: HerdrDoc = {
      spaces: [
        {
          id: "s1",
          name: "alpha",
          folder: "/repo",
          tabs: [
            {
              id: "tab1",
              name: "team",
              root: {
                id: "r1",
                type: "row",
                children: [makeBlock("p1", "t-self"), makeBlock("p2", "t-rowan"), makeBlock("p3", "t-rowan-decoy")],
              },
            },
          ],
        },
      ],
    };

    const eventsBySession = new Map<string, ConvEvent[]>([
      [
        "codex:rowan-real",
        [
          { id: "r-think", session: "codex:rowan-real", ts: 1000, kind: "reasoning", text: "INTERNAL_SECRET_THOUGHT" },
          { id: "r-u1", session: "codex:rowan-real", ts: 1001, kind: "user_message", text: "What cache eviction policy should we ship?" },
          { id: "r-a1", session: "codex:rowan-real", ts: 1002, kind: "assistant_message", text: "We decided on segmented LRU with a 512MB ceiling and 10m TTL." },
        ],
      ],
      [
        "codex:rowan-decoy",
        [
          { id: "d-a1", session: "codex:rowan-decoy", ts: 1002, kind: "assistant_message", text: "DECOY_WRONG_ANSWER: disable cache completely." },
        ],
      ],
    ]);

    const h = await createIsolatedHostCli({
      doc,
      agents: [selfAgent, rowanReal, rowanDecoy],
      eventsBySession,
    });
    try {
      // Discover threadPointer from `hrp where --json`
      const whereRes = await runCliAsync(["where", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t-self",
      });
      assert.equal(whereRes.status, 0, whereRes.stderr);
      const whereEnv = JSON.parse(whereRes.stdout);
      const rowanPeer = whereEnv.data.peers.find((p: any) => p.target === "dev1/hc:t-rowan");
      assert.ok(rowanPeer?.threadPointer?.startsWith("thread:"));

      // Read via opaque threadPointer (auto-selects --view thread)
      const readRes = await runCliAsync(["agents", "read", rowanPeer.threadPointer, "--json"], h.envBase);
      assert.equal(readRes.status, 0, readRes.stderr);
      const readEnv = JSON.parse(readRes.stdout);
      assert.equal(readEnv.ok, true);
      assert.equal(readEnv.command, "agents read");
      assert.equal(readEnv.data.sessionRef.sessionKey, "codex:rowan-real");
      assert.ok(readEnv.data.bytesUsed <= THREAD_READ_RESULT_MAX_BYTES);
      const decisionEv = readEnv.data.events.find((e: any) => e.eventId === "r-a1");
      assert.ok(decisionEv);
      assert.match(decisionEv.sender, /Rowan/);
      assert.match(decisionEv.text, /segmented LRU with a 512MB ceiling/);
      assert.doesNotMatch(readRes.stdout, /INTERNAL_SECRET_THOUGHT/);
      assert.doesNotMatch(readRes.stdout, /DECOY_WRONG_ANSWER/);
      assert.equal(h.terminalSends.length, 0, "reading thread must NEVER send input");
      assert.equal(h.terminalKeys.length, 0, "reading thread must NEVER send keys");

      // Also works via explicit agent key + `--view thread`
      const explicitRes = await runCliAsync(["agents", "read", "dev1/hc:t-rowan", "--view", "thread", "--ai"], h.envBase);
      assert.equal(explicitRes.status, 0, explicitRes.stderr);
      assert.match(explicitRes.stdout, /\[r-a1\] assistant \(Rowan/);

      // Reject incompatible flag mixes!
      const badMix1 = await runCliAsync(["agents", "read", "dev1/hc:t-rowan", "--view", "thread", "--lines", "20", "--json"], h.envBase);
      assert.equal(badMix1.status, 2);
      assert.equal(JSON.parse(badMix1.stdout).error.code, "bad_request");

      const badMix2 = await runCliAsync(["agents", "read", "dev1/hc:t-rowan", "--view", "terminal", "--before", "ev:r-a1", "--json"], h.envBase);
      assert.equal(badMix2.status, 2);
      assert.equal(JSON.parse(badMix2.stdout).error.code, SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED);

      const badMix3 = await runCliAsync(["agents", "read", rowanPeer.threadPointer, "--view", "terminal", "--json"], h.envBase);
      assert.equal(badMix3.status, 2);
      assert.equal(JSON.parse(badMix3.stdout).error.code, SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED);

      // Session rotation on the same terminal MUST fail closed (never follow the rotated session!)
      h.host.agents.find((a) => a.localId === "t-rowan")!.sessionKey = "codex:rowan-new-session";
      const rotated = await runCliAsync(["agents", "read", rowanPeer.threadPointer, "--json"], h.envBase);
      assert.equal(rotated.status, 1);
      assert.equal(JSON.parse(rotated.stdout).error.code, SPATIAL_ERROR_CODES.THREAD_SESSION_ROTATED);
    } finally {
      await h.close();
    }
  });

  test("Scenario 6: CAS conflict with foreground switch, requestId idempotency, dry-run, and bound-tab vanished STALE_LAYOUT", async () => {
    const doc: HerdrDoc = {
      activeSpaceId: "s1",
      spaces: [
        {
          id: "s1",
          name: "alpha",
          folder: "/repo",
          activeTabId: "tab-target",
          tabs: [
            {
              id: "tab-target",
              name: "target",
              root: {
                id: "r1",
                type: "row",
                children: [makeBlock("p1", "t1"), makeBlock("p2", "t2"), makeBlock("p3", "t3")],
              },
            },
            {
              id: "tab-other",
              name: "other",
              root: makeBlock("p99", "t99"),
            },
          ],
        },
      ],
    };

    const h = await createIsolatedHostCli({
      doc,
      version: 10,
      agents: [makeAgent("t1"), makeAgent("t2"), makeAgent("t3"), makeAgent("t99")],
    });
    try {
      // 1) --dry-run creates 0 terminals and performs 0 doc writes
      const dry = await runCliAsync(["split", "--panes", "4", "--dry-run", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t1",
      });
      assert.equal(dry.status, 0, dry.stderr);
      const dryEnv = JSON.parse(dry.stdout);
      assert.equal(dryEnv.data.dryRun, true);
      assert.equal(dryEnv.data.changed, false);
      assert.equal(dryEnv.data.panesToCreate, 1);
      assert.equal(dryEnv.data.layout.visiblePaneCount, 4);
      assert.equal(h.spawns.length, 0);
      assert.equal(h.docWrites.length, 0);

      // 2) Simulate foreground tab switching to `tab-other` during a CAS conflict on attempt 1!
      h.setNextCasConflicts(1, () => {
        const cur = h.getDoc();
        (cur.doc.spaces[0] as Record<string, unknown>).activeTabId = "tab-other";
      });
      const committed = await runCliAsync(["split", "--panes", "4", "--request-id", "req-split-4", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t1",
      });
      assert.equal(committed.status, 0, committed.stderr);
      const committedEnv = JSON.parse(committed.stdout);
      assert.equal(committedEnv.ok, true);
      assert.equal(committedEnv.data.tabId, "tab-target", "must commit ONLY onto caller's bound tab even after foreground switch!");
      assert.equal(committedEnv.data.layout.visiblePaneCount, 4);
      assert.equal(h.spawns.length, 1);
      assert.equal(h.getDoc().doc.spaces[0]!.tabs[1]!.root.id, "p99", "tab-other must remain completely untouched");

      // 3) Retry with SAME --request-id (simulating lost receipt) returns original receipt with ZERO extra spawns/writes!
      const replay = await runCliAsync(["split", "--panes", "4", "--request-id", "req-split-4", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t1",
      });
      assert.equal(replay.status, 0, replay.stderr);
      const replayEnv = JSON.parse(replay.stdout);
      assert.equal(replayEnv.data.replayed, true);
      assert.deepEqual(replayEnv.data.createdPaneIds, committedEnv.data.createdPaneIds);
      assert.equal(h.spawns.length, 1, "idempotent retry must NOT double-spawn");
      assert.equal(h.docWrites.length, 1, "idempotent retry must NOT double-write");

      // 4) Persistent CAS conflict where caller's tab disappears -> STALE_LAYOUT, never replays onto tab-other!
      const unbalancedDoc: HerdrDoc = structuredClone(doc);
      unbalancedDoc.spaces[0]!.tabs[0]!.root = {
        id: "r1",
        type: "row",
        children: [makeBlock("p1", "t1", 5), makeBlock("p2", "t2", 1), makeBlock("p3", "t3", 1)],
      };
      h.setDoc(unbalancedDoc, 20);
      h.setNextCasConflicts(3, () => {
        const cur = h.getDoc();
        cur.doc.spaces[0]!.tabs = [cur.doc.spaces[0]!.tabs[1]!];
      });
      const staleRes = await runCliAsync(["tab", "rebalance", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t1",
      });
      assert.equal(staleRes.status, 1);
      const staleEnv = JSON.parse(staleRes.stdout);
      assert.equal(staleEnv.error.code, SPATIAL_ERROR_CODES.STALE_LAYOUT);
      assert.equal(h.getDoc().doc.spaces[0]!.tabs[0]!.id, "tab-other");
      assert.equal(h.getDoc().doc.spaces[0]!.tabs[0]!.root.id, "p99", "must NEVER replay onto another tab");

      // 5) Two-phase partial-spawn recovery: spawn succeeds, CAS exhausts retries, retry with SAME --request-id reuses spawned terminal!
      h.setDoc(doc, 30);
      h.setNextCasConflicts(3);
      const spawnsBefore = h.spawns.length;
      const firstFail = await runCliAsync(["split", "--panes", "4", "--request-id", "req-recover-1", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t1",
      });
      assert.equal(firstFail.status, 1);
      assert.equal(JSON.parse(firstFail.stdout).error.code, SPATIAL_ERROR_CODES.STALE_LAYOUT);
      assert.equal(h.spawns.length, spawnsBefore + 1);

      const recovered = await runCliAsync(["split", "--panes", "4", "--request-id", "req-recover-1", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t1",
      });
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.equal(h.spawns.length, spawnsBefore + 1, "recovery retry must reuse spawned terminal instead of double-spawning");
      assert.equal(JSON.parse(recovered.stdout).data.layout.visiblePaneCount, 4);
    } finally {
      await h.close();
    }
  });

  test("Scenario 7: ambiguous cwd fails closed with UNBOUND_INSTANCE; fixed-px reports geometry:unknown with 0 writes", async () => {
    const doc: HerdrDoc = {
      spaces: [
        {
          id: "s1",
          name: "alpha",
          folder: "/repo",
          tabs: [
            {
              id: "tab-px",
              name: "px",
              root: {
                id: "r1",
                type: "row",
                children: [
                  { id: "p1", type: "block", size: { px: 300 }, content: { terminal: "t1" } },
                  makeBlock("p2", "t2"),
                ],
              },
            },
          ],
        },
      ],
    };

    const h = await createIsolatedHostCli({
      doc,
      agents: [
        makeAgent("t1", { cwd: "/repo", programPid: 88_101 }),
        makeAgent("t2", { cwd: "/repo", programPid: 88_102 }),
      ],
    });
    try {
      // 7a: No instance marker, ambiguous cwd -> UNBOUND_INSTANCE, zero writes!
      const unboundWhere = await runCliAsync(["where", "--json"], h.envBase, tmpdir());
      assert.equal(unboundWhere.status, 1);
      const uwEnv = JSON.parse(unboundWhere.stdout);
      assert.equal(uwEnv.ok, false);
      assert.equal(uwEnv.error.code, SPATIAL_ERROR_CODES.UNBOUND_INSTANCE);
      assert.equal(uwEnv.data.changed, false);

      // 7b: Bound agent in fixed-px tab -> geometry:unknown, rect:null, zero writes!
      const pxWhere = await runCliAsync(["where", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t2",
      });
      assert.equal(pxWhere.status, 0, pxWhere.stderr);
      const pwEnv = JSON.parse(pxWhere.stdout);
      assert.equal(pwEnv.data.layout.geometry, "unknown");
      assert.equal(pwEnv.data.layout.order, "tree");
      assert.equal(pwEnv.data.layout.panes[0].rect, null);
      assert.equal(pwEnv.data.layout.panes[1].rect, null);

      const pxReb = await runCliAsync(["tab", "rebalance", "--json"], {
        ...h.envBase,
        HERDR_POCKET_TERMINAL: "t2",
      });
      assert.equal(pxReb.status, 1);
      assert.equal(JSON.parse(pxReb.stdout).error.code, SPATIAL_ERROR_CODES.UNREBALANCEABLE_LAYOUT);
      assert.equal(h.docWrites.length, 0);
      assert.equal(h.spawns.length, 0);
    } finally {
      await h.close();
    }
  });

  test("Help parity (`hrp help <cmd>` === `<cmd> --help`), global flag positions, whoami invocation, skill <= 40 lines, and capabilities", async () => {
    const pairs: Array<[string[], string[]]> = [
      [["help", "where", "--ai"], ["where", "--help", "--ai"]],
      [["help", "where", "--json"], ["where", "--help", "--json"]],
      [["help", "split", "--ai"], ["split", "--help", "--ai"]],
      [["help", "split", "--json"], ["split", "--help", "--json"]],
      [["help", "tab", "--ai"], ["tab", "--help", "--ai"]],
      [["help", "rebalance", "--ai"], ["tab", "rebalance", "--help", "--ai"]],
      [["help", "rebalance", "--json"], ["rebalance", "--help", "--json"]],
      [["help", "agents", "--ai"], ["agents", "--help", "--ai"]],
      [["help", "agents", "read", "--ai"], ["agents", "read", "--help", "--ai"]],
      [["help", "agents", "read", "--json"], ["agents", "read", "--help", "--json"]],
    ];

    for (const [lhs, rhs] of pairs) {
      const a = await runCliAsync(lhs);
      const b = await runCliAsync(rhs);
      assert.equal(a.status, 0, `${lhs.join(" ")} failed: ${a.stderr}`);
      assert.equal(b.status, 0, `${rhs.join(" ")} failed: ${b.stderr}`);
      assert.equal(a.stdout, b.stdout, `help parity mismatch: ${lhs.join(" ")} vs ${rhs.join(" ")}`);
    }

    // Split help line 1 states TOTAL semantics clearly
    const splitHelp = await runCliAsync(["split", "--help", "--ai"]);
    assert.equal(splitHelp.stdout.split("\n")[0], "TOTAL includes existing panes; new panes default to shells.");

    // Root help contains 1-line intent router
    const rootHelp = await runCliAsync(["--help", "--ai"]);
    assert.match(rootHelp.stdout, /Where am I\? hrp where/);
    assert.match(rootHelp.stdout, /Split this tab: hrp split --panes N/);

    // Skill stays strictly <= 40 lines and includes Codex routing guide + negative triggers
    const bundle = renderHrpSkillBundle();
    assert.ok(bundle.lines <= 40, `SKILL.md exceeded 40 lines: ${bundle.lines}`);
    assert.match(bundle.skillMd, /Locate yourself or inspect this tab: use `atma where`/);
    assert.match(bundle.skillMd, /Reading does not contact the colleague\./);
    assert.match(bundle.skillMd, /Do NOT trigger for general coding/i);

    // Leading vs trailing `--json` + whoami invocation + capabilities against old vs new hostd
    const doc: HerdrDoc = {
      spaces: [{ id: "s1", name: "alpha", folder: "/repo", tabs: [{ id: "tab1", name: "main", root: makeBlock("p1", "t1") }] }],
    };
    const newHost = await createIsolatedHostCli({ doc, agents: [makeAgent("t1")] });
    const oldHost = await createIsolatedHostCli({ doc, agents: [makeAgent("t1")], omitCapabilities: true });
    try {
      const lead = await runCliAsync(["--json", "where"], { ...newHost.envBase, HERDR_POCKET_TERMINAL: "t1" });
      const trail = await runCliAsync(["where", "--json"], { ...newHost.envBase, HERDR_POCKET_TERMINAL: "t1" });
      assert.equal(lead.status, 0);
      assert.equal(lead.stdout, trail.stdout);

      const whoami = await runCliAsync(["whoami", "--json"], { ...newHost.envBase, HERDR_POCKET_TERMINAL: "t1" });
      assert.equal(whoami.status, 0);
      const wEnv = JSON.parse(whoami.stdout);
      assert.equal(wEnv.command, "where");
      assert.equal(wEnv.data.invocation, "whoami");

      const capsNew = await runCliAsync(["capabilities", "--json"], newHost.envBase);
      assert.equal(capsNew.status, 0);
      assert.equal(JSON.parse(capsNew.stdout).data.hostCapabilities.supported, true);

      const capsOld = await runCliAsync(["capabilities", "--json"], oldHost.envBase);
      assert.equal(capsOld.status, 0);
      assert.equal(JSON.parse(capsOld.stdout).data.hostCapabilities.supported, false);
    } finally {
      await newHost.close();
      await oldHost.close();
    }
  });
});
