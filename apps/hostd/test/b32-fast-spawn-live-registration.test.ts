import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { ClientFrame } from "@herdr-pocket/protocol";
import {
  buildCreatedHcTerminal,
  createTrailingRefresher,
  isDetachedGhostHcTerminal,
  recordObservedLiveTerminals,
  registerCreatedHcTerminal,
  shouldRefreshHcOnResolveMiss,
} from "../src/hcSpawnRegistration.ts";
import type { HcTerminal } from "../src/hc.ts";
import { Host } from "../src/host.ts";

const tmp = mkdtempSync(join(tmpdir(), "herdr-pocket-fast-spawn-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

function makeHostWithStubbedHc(opts?: {
  onList?: () => Promise<void>;
  spawnSeqPrefix?: string;
}) {
  const host = new Host({
    config: {
      server: "https://pocket.example.com",
      token: "test-token",
      deviceId: "dev-fast-spawn",
      name: "Test Host",
    },
    readOnly: false,
    log: () => {},
  });

  const sent: ClientFrame[] = [];
  let spawnCounter = 0;
  const terminals = new Map<string, HcTerminal>();
  const observedLiveAt = new Map<string, number>();

  const hcStub = {
    terminals,
    observedLiveAt,
    registerCreatedTerminal: (term: HcTerminal, now = Date.now()) =>
      registerCreatedHcTerminal(terminals, observedLiveAt, term, now),
    list: async () => {
      if (opts?.onList) await opts.onList();
    },
    read: async (addr: string) => ({ text: `prompt:${addr}`, ansi: `prompt:${addr}`, cols: 80, rows: 24 }),
    resize: async () => {},
    input: async () => {},
    keys: async () => {},
    send: async () => {},
    label: async () => {},
    docGet: async () => null,
    spawnTerminal: async (_argv: string[], cwd: string, _env?: Record<string, string>, spawnOpts?: { receipt?: { terminal?: HcTerminal } }) => {
      spawnCounter += 1;
      const addr = `${opts?.spawnSeqPrefix ?? "t-fast-"}${spawnCounter}`;
      const term: HcTerminal = {
        address: addr,
        state: "live",
        cwd,
        argv: ["zsh"],
        created_ms: Date.now(),
      };
      if (spawnOpts?.receipt) spawnOpts.receipt.terminal = term;
      return addr;
    },
    subscribeRaw: () => () => {},
    snapshotText: async () => "",
  };

  const anyHost = host as any;
  anyHost.deviceId = "dev-fast-spawn";
  anyHost.sources = ["hc"];
  anyHost.hc = hcStub;
  anyHost.herdr = { agents: [], workspaces: [], resolveWorkspaceName: () => undefined, resolveTabName: () => undefined };
  anyHost.uniflo = {
    live: false,
    enrich: (agents: any[]) => agents,
    sessionRevision: () => 0,
    clearNamedWait: () => {},
  };
  anyHost.app = {
    create: async () => {
      throw new Error("桌面 herdr 没有打开");
    },
    spacesFromDocs: () => [{ id: "sp-1", name: "demo", folder: tmp, tabs: 0, terminals: 0, active: true }],
    spaces: async () => [{ id: "sp-1", name: "demo", folder: tmp, tabs: 0, terminals: 0, active: true }],
    readHerdrDocFromDisk: async () => null,
  };
  Object.defineProperty(anyHost, "launchers", {
    value: Promise.resolve([{ id: "shell", label: "终端", takesTask: false }]),
    configurable: true,
  });
  anyHost.refreshNames = async () => {};
  anyHost.send = (frame: ClientFrame) => {
    sent.push(frame);
  };
  anyHost.herdrWindowClosedUntil = Date.now() + 60_000;

  return { host, anyHost, hcStub, terminals, observedLiveAt, sent };
}

test("agent.create synchronously registers & publishes the new terminal BEFORE returning, so immediate reads never hit not_found", async () => {
  // Block hc.list() behind a deferred gate to simulate heavy hostd load during spawn.
  const listGate = deferred();
  let listCalls = 0;
  const { anyHost, sent } = makeHostWithStubbedHc({
    onList: async () => {
      listCalls += 1;
      await listGate.promise;
    },
  });

  const created = await anyHost.handlers["agent.create"]({
    launcher: "shell",
    space: "sp-1",
    spaceName: "demo",
    folder: tmp,
  });

  assert.equal(created.agent, "dev-fast-spawn/hc:t-fast-1");
  assert.equal(created.terminal, "t-fast-1");

  // Authoritative in-memory list AND outbound `agents` frame ALREADY contain the created agent
  // even while the async post-create `hc.list()` has not completed yet!
  const agentsRes = await anyHost.handlers["agents.list"]({ includeShells: true });
  assert.ok(
    agentsRes.agents.some((a: { key: string }) => a.key === created.agent),
    "agents.list immediately after agent.create must contain the newly created agent",
  );
  const publishedAgentsFrames = sent.filter((f) => f.type === "agents");
  assert.ok(
    publishedAgentsFrames.some(
      (f) => f.type === "agents" && f.agents.some((a) => a.key === created.agent),
    ),
    "hostd must publish an agents frame with the new terminal before agent.create returns",
  );

  // Immediate follow-up terminal & metadata RPCs must succeed with zero `not_found`.
  const readRes = await anyHost.handlers["terminal.read"]({ agent: created.agent, lines: 50 });
  assert.equal(readRes.text, "prompt:t-fast-1");
  const resizeRes = await anyHost.handlers["terminal.resize"]({ agent: created.agent, cols: 120, rows: 40 }, "viewer-1");
  assert.deepEqual(resizeRes, { ok: true });
  const inputRes = await anyHost.handlers["terminal.input"]({ agent: created.agent, data: "ls\n" });
  assert.deepEqual(inputRes, { ok: true });
  const cmdRes = await anyHost.handlers["agent.commands"]({ agent: created.agent });
  assert.deepEqual(cmdRes.commands, []);

  assert.equal(listCalls, 1);
  listGate.resolve();
});

test("rapid concurrent 5-terminal agent.create burst registers all 5 immediately and triggers a trailing post-create refresh", async () => {
  const firstListGate = deferred();
  let listCalls = 0;
  const { anyHost } = makeHostWithStubbedHc({
    onList: async () => {
      listCalls += 1;
      if (listCalls === 1) await firstListGate.promise;
    },
    spawnSeqPrefix: "t-burst-",
  });

  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      anyHost.handlers["agent.create"]({ launcher: "shell", space: "sp-1", spaceName: "demo", folder: tmp }),
    ),
  );

  assert.equal(results.length, 5);
  const createdKeys = results.map((r) => r.agent);
  assert.equal(new Set(createdKeys).size, 5, "all 5 rapid spawns must yield distinct agent keys");

  const listRes = await anyHost.handlers["agents.list"]({ includeShells: true });
  for (const key of createdKeys) {
    assert.ok(
      listRes.agents.some((a: { key: string }) => a.key === key),
      `burst terminal ${key} must be immediately queryable`,
    );
  }

  // Releasing pass #1 must trigger a trailing refresh pass #2 covering spawns #2..#5.
  firstListGate.resolve();
  await anyHost.postCreateRefresher.trigger();
  assert.ok(listCalls >= 2, `expected trailing post-create refresh (>=2 calls), got ${listCalls}`);
});

test("resolveOrRefreshHc recovers a locally spawned hc terminal on miss and still throws not_found for genuinely dead terminals", async () => {
  let listCalls = 0;
  const { anyHost, terminals, observedLiveAt, sent } = makeHostWithStubbedHc({
    onList: async () => {
      listCalls += 1;
      // Simulate hc discovering a terminal created directly via Rust `localTermCreateShell`.
      if (!terminals.has("t-local-rust")) {
        registerCreatedHcTerminal(terminals, observedLiveAt, {
          address: "t-local-rust",
          state: "live",
          cwd: tmp,
          argv: ["zsh"],
          created_ms: Date.now(),
        });
      }
    },
  });

  // Initially absent from host.agents (localTermCreateShell bypassed agent.create).
  const res = await anyHost.handlers["terminal.read"]({ agent: "dev-fast-spawn/hc:t-local-rust", lines: 20 });
  assert.equal(res.text, "prompt:t-local-rust");
  assert.equal(listCalls, 1);
  assert.ok(
    sent.some((f) => f.type === "agents" && f.agents.some((a) => a.key === "dev-fast-spawn/hc:t-local-rust")),
    "on-demand hc refresh must publish the discovered local terminal immediately",
  );

  // A genuinely dead/non-existent terminal MUST still fail with `not_found` (never swallow real exits!).
  await assert.rejects(
    () => anyHost.handlers["terminal.read"]({ agent: "dev-fast-spawn/hc:t-genuinely-gone", lines: 20 }),
    (err: any) => err?.code === "not_found",
  );
});

test("warm-standby shell pre-warmed 5 minutes ago is NOT dropped as a detached ghost upon claim, while real closed ghosts still are", () => {
  const now = 1_800_000_000_000;
  const prewarmed5MinAgo = now - 300_000;
  const prevTerminals = new Map<string, HcTerminal>();
  const observedLiveAt = new Map<string, number>();

  const claimedWarmShell: HcTerminal = {
    address: "t-warm-1",
    state: "live",
    created_ms: prewarmed5MinAgo,
    labels: { "pocket.standby": "", where: "demo" },
  };
  const nextTerminals = new Map<string, HcTerminal>([[claimedWarmShell.address, claimedWarmShell]]);

  // Claim transition: terminal enters live map for the first time -> observedLiveAt stamped with `now`.
  recordObservedLiveTerminals(prevTerminals, nextTerminals, observedLiveAt, now);
  assert.equal(observedLiveAt.get("t-warm-1"), now);

  const appSpaceNames = new Set(["demo"]);
  assert.equal(
    isDetachedGhostHcTerminal(claimedWarmShell, {
      inApp: false,
      isChildOfOpen: false,
      appSpaceNames,
      observedLiveAt: observedLiveAt.get("t-warm-1"),
      now: now + 2_000,
    }),
    false,
    "newly claimed warm-standby shell must NOT be dropped as a detached ghost",
  );

  // By contrast, an old already-live terminal whose tab Herdr.app closed with keep:true IS a detached ghost.
  const closedGhost: HcTerminal = {
    address: "t-ghost-1",
    state: "live",
    created_ms: now - 120_000,
    labels: { "herdr.seen": "4", where: "demo" },
  };
  assert.equal(
    isDetachedGhostHcTerminal(closedGhost, {
      inApp: false,
      isChildOfOpen: false,
      appSpaceNames,
      observedLiveAt: now - 120_000,
      now,
    }),
    true,
    "stale detached closed tab must still be filtered as a ghost",
  );
});

test("hcSpawnRegistration helpers: buildCreatedHcTerminal, createTrailingRefresher, and shouldRefreshHcOnResolveMiss", async () => {
  const built = buildCreatedHcTerminal({
    address: "t-9",
    argv: ["claude"],
    cwd: "/workspace/demo",
    space: "sp-9",
    spaceName: "Demo",
    tab: "tb-9",
    launcherId: "claude",
    createdMs: 12345,
  });
  assert.equal(built.address, "t-9");
  assert.equal(built.labels?.["herdr.space"], "sp-9");
  assert.equal(built.labels?.["herdr.tab"], "tb-9");
  assert.equal(built.labels?.where, "Demo");
  assert.equal(built.labels?.["pocket.launcher"], "claude");

  assert.equal(shouldRefreshHcOnResolveMiss("dev-1/hc:t1", "dev-1", ["hc"]), true);
  assert.equal(shouldRefreshHcOnResolveMiss("hc:t1", "dev-1", ["hc"]), true);
  assert.equal(shouldRefreshHcOnResolveMiss("t1", "dev-1", ["hc"]), true);
  assert.equal(shouldRefreshHcOnResolveMiss("dev-2/hc:t1", "dev-1", ["hc"]), false);
  assert.equal(shouldRefreshHcOnResolveMiss("dev-1/uniflo:s1", "dev-1", ["hc"]), false);
  assert.equal(shouldRefreshHcOnResolveMiss("dev-1/hc:t1", "dev-1", ["uniflo"]), false);

  // Trailing refresher runs one coalesced trailing pass for bursts arriving mid-flight.
  const gate1 = deferred();
  let runs = 0;
  const refresher = createTrailingRefresher(async () => {
    runs += 1;
    if (runs === 1) await gate1.promise;
  });
  const p1 = refresher.trigger();
  const p2 = refresher.trigger();
  const p3 = refresher.trigger();
  assert.equal(refresher.isInFlight(), true);
  assert.equal(runs, 1);
  gate1.resolve();
  await Promise.all([p1, p2, p3]);
  assert.equal(runs, 2);
  assert.equal(refresher.isInFlight(), false);
});
