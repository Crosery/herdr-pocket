/**
 * Permanent deterministic regression & guardrail suite for ALL 18 v0.3.17 backend deep-audit fixes:
 *
 * - B-317-BE-01: `readOmpPlan` parses OMP v3 JSONL with leading `{"type":"title","v":1,...}` prelude before `{"type":"session","version":3,"id":...}`.
 * - B-317-BE-02: `UnifloAdapter.children()` falls back to `/v1/sessions?q=parent:<key>` when global `is:sub` snapshot hits the 300-row cap.
 * - B-317-BE-03: Hostd pure OSC-0/1/2 1s throttle flushes trailing suppressed final title (`✓ Done`) cleanly (plus `local_term.rs` inline Rust trailing-flush tests).
 * - B-317-BE-04: `UnifloAdapter.onLiveFrame` resets `subSessionsLoaded`/`lastSubRefreshAt` on `lagged` and accepts `hello { seq: 0 }` resetting `lastStreamSeq` to `0`.
 * - B-317-BE-05: `readAntigravityLatestStepsEvent` detects >2 MiB oversized `USER_INPUT` / `CHECKPOINT` lines and refuses to resurrect prior-turn `update_steps` (while oversized `TOOL_RESPONSE` does not block active-turn `update_steps`).
 * - B-317-BE-06: `parseConvPos(1e21) === null`, `parseConvPos("1.5") === null`, `parseConvPos("1e21") === null`, and `compareConvEvents` handles `id: undefined` without throwing.
 * - B-317-BE-07 & B-317-BE-16: `isLoopbackAddress("127.999.999.999") === false`, `isLoopbackAddress("127.0.0.1") === true`, and `DirectServer` rejects replayed local `(nonce, proof)` and rotates `localToken` at threshold without allowing evicted nonce replays.
 * - B-317-BE-08: `SAFE_IDEMPOTENT_READ_RPCS` contains all 8 newly aligned read RPCs and both desktop `direct.ts` & mobile `relay.ts` import it.
 * - B-317-BE-09: `UnifloAdapter.enrich()` binds explicit CLI `codex resume <subagent-uuid>` even when `s.parent` is set, while heuristic/PID matching still excludes subagents.
 * - B-317-BE-10: Host `MAX_CONCURRENT_PTYS` atomic `creatingPtys` guard across `agent.create`, `sessions.resume`, and `restore.resume`.
 * - B-317-BE-11: Multi-pane `(from, surfaceId)` `terminal.resize` `resizeSeq` isolation + accepting initial `resizeSeq: 0`.
 * - B-317-BE-12: `session_replace` rotate merge prefers `partial: false` over stale `partial: true`.
 * - B-317-BE-13: Relay `sendData` UTF-8 CJK byte backpressure accounting.
 * - B-317-BE-14: Relay fair multi-host allocation under `MAX_GLOBAL_SNAPSHOT_AGENTS = 4,000` (host #3 is never starved by two 2,000-agent hosts).
 * - B-317-BE-15: `formatDirectWsHost("[fd7a:115c:a1e0::1]") === "[fd7a:115c:a1e0::1]"` (no double brackets).
 * - B-317-BE-17: `modelsMeta` invalidates `WeakMap` index on in-place catalog mutation & unknown harness returns `[]` presets (not Claude presets).
 * - B-317-BE-18: `unifloSupervisor` `parseLaunchdUnifloPlist` & `parseSystemdUnifloShowOutput` detect managed units and `UnifloDaemonSupervisor` delegates to kickstart/service manager instead of spawning a competing orphan `uniflo daemon` child.
 */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Agent, AgentModelOption, ConvEvent, RpcMethod, ServerFrame } from "@herdr-pocket/protocol";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const TEST_DIR = path.dirname(THIS_FILE);
const REPO_ROOT = path.resolve(TEST_DIR, "../..");
const DESKTOP_ROOT = path.resolve(REPO_ROOT, "apps/desktop");
const DESKTOP_PKG_PATH = path.resolve(DESKTOP_ROOT, "package.json");
const DESKTOP_PKG_URL = pathToFileURL(DESKTOP_PKG_PATH).href;
const HOSTD_PKG_PATH = path.resolve(REPO_ROOT, "apps/hostd/package.json");
const HOSTD_PKG_URL = pathToFileURL(HOSTD_PKG_PATH).href;
const RELAY_PKG_PATH = path.resolve(REPO_ROOT, "apps/relay/package.json");
const RELAY_PKG_URL = pathToFileURL(RELAY_PKG_PATH).href;
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;
const UPDATE_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/update/src/index.ts")).href;

const desktopRequire = createRequire(DESKTOP_PKG_PATH);
const hostdRequire = createRequire(HOSTD_PKG_PATH);
const relayRequire = createRequire(RELAY_PKG_PATH);
const ts = desktopRequire("typescript") as typeof import("typescript");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "@herdr-pocket/update") {
      return { url: UPDATE_URL, shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/core") {
      return { url: "herdr-v317be-stub:tauri-core", shortCircuit: true };
    }
    if (specifier === "@tauri-apps/api/event") {
      return { url: "herdr-v317be-stub:tauri-event", shortCircuit: true };
    }
    if (specifier.startsWith("@tauri-apps/")) {
      return { url: "herdr-v317be-stub:tauri-noop", shortCircuit: true };
    }
    if (/\.(?:css|png|jpe?g|webp|gif|svg|woff2?)(?:\?.*)?$/i.test(specifier)) {
      return { url: "herdr-v317be-stub:asset", shortCircuit: true };
    }

    const parentIsRepo =
      typeof context.parentURL === "string" &&
      context.parentURL.startsWith("file://") &&
      !context.parentURL.includes("/node_modules/");

    if (
      parentIsRepo &&
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+(?:\?.*)?$/i.test(specifier)
    ) {
      const [baseSpec, queryPart] = specifier.split("?");
      const suffix = queryPart ? `?${queryPart}` : "";
      const baseFs = fileURLToPath(new URL(baseSpec!, context.parentURL));
      for (const candidate of [
        `${baseFs}.ts`,
        `${baseFs}.tsx`,
        path.join(baseFs, "index.ts"),
        path.join(baseFs, "index.tsx"),
      ]) {
        if (existsSync(candidate)) {
          return { url: `${pathToFileURL(candidate).href}${suffix}`, shortCircuit: true };
        }
      }
    }

    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if (
        (err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" &&
        parentIsRepo &&
        !specifier.startsWith("node:") &&
        !specifier.startsWith("./") &&
        !specifier.startsWith("../") &&
        !specifier.startsWith("/") &&
        !specifier.startsWith("file:") &&
        !specifier.startsWith("herdr-v317be-stub:")
      ) {
        for (const [pkgUrl, req] of [
          [HOSTD_PKG_URL, hostdRequire],
          [RELAY_PKG_URL, relayRequire],
          [DESKTOP_PKG_URL, desktopRequire],
        ] as const) {
          try {
            return nextResolve(specifier, { ...context, parentURL: pkgUrl });
          } catch {
            // fall through
          }
          try {
            const resolved = req.resolve(specifier);
            return { url: pathToFileURL(resolved).href, shortCircuit: true };
          } catch {
            // fall through
          }
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-v317be-stub:asset" || url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url === "herdr-v317be-stub:tauri-core") {
      return {
        format: "module",
        shortCircuit: true,
        source:
          'export async function invoke() { return null; } export function convertFileSrc(p) { return String(p ?? ""); }',
      };
    }
    if (url === "herdr-v317be-stub:tauri-event") {
      return {
        format: "module",
        shortCircuit: true,
        source: "export async function listen() { return () => {}; } export async function emit() {}",
      };
    }
    if (url === "herdr-v317be-stub:tauri-noop") {
      return { format: "module", shortCircuit: true, source: "export default {};" };
    }
    if (url.startsWith("file://") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const cleanUrl = url.split("?")[0]!.split("#")[0]!;
      if (cleanUrl.endsWith(".tsx") || cleanUrl.endsWith(".ts")) {
        const fsPath = path.resolve(fileURLToPath(cleanUrl));
        if (fsPath !== THIS_FILE) {
          const out = ts.transpileModule(readFileSync(fsPath, "utf8"), {
            fileName: fsPath,
            compilerOptions: {
              module: ts.ModuleKind.ESNext,
              target: ts.ScriptTarget.ES2022,
              jsx: ts.JsxEmit.ReactJSX,
            },
          });
          return { format: "module", shortCircuit: true, source: out.outputText };
        }
      }
    }
    return nextLoad(url, context);
  },
});

const [
  protocolMod,
  nativeTodoMod,
  unifloMod,
  directMod,
  hostMod,
  supervisorMod,
  relayMod,
  desktopDirectMod,
] = await Promise.all([
  import("@herdr-pocket/protocol"),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/nativeTodo.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/uniflo.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/direct.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/host.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/hostd/src/unifloSupervisor.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/relay/src/server.ts")).href),
  import(pathToFileURL(path.resolve(REPO_ROOT, "apps/desktop/src/lib/direct.ts")).href),
]);

const {
  DIRECT_PATH,
  SAFE_IDEMPOTENT_READ_RPCS,
  compareConvEvents,
  formatDirectWsHost,
  isSafeIdempotentReadRpc,
  parseConvPos,
  parseTerminalModelAndThinking,
  synthesizeFallbackAgentModels,
} = protocolMod;
const { readAntigravityLatestStepsEvent, readOmpPlan } = nativeTodoMod;
const { UnifloAdapter } = unifloMod;
const {
  DirectServer,
  LOCAL_NONCE_ROTATE_THRESHOLD,
  isLoopbackAddress,
  localDirectProof,
} = directMod;
const { Host, MAX_CONCURRENT_PTYS, OSC_ONLY_TITLE_MIN_INTERVAL_MS } = hostMod;
const {
  UnifloDaemonSupervisor,
  parseLaunchdUnifloPlist,
  parseSystemdUnifloShowOutput,
} = supervisorMod;
const { Relay } = relayMod;
const { SAFE_AGAIN: DESKTOP_SAFE_AGAIN } = desktopDirectMod;

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  const deviceId = overrides.deviceId ?? "host-1";
  const localId = overrides.localId ?? "t1";
  return {
    key: overrides.key ?? `${deviceId}/hc:${localId}`,
    deviceId,
    source: "hc",
    localId,
    harness: "claude",
    status: "idle",
    title: "Test Agent",
    where: "workspace",
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("v0.3.17 backend deep-audit regression & guardrail suite (B-317-BE-01 .. B-317-BE-18)", () => {
  test("B-317-BE-01: readOmpPlan parses OMP v3 JSONL with leading title prelude before session header", async (t) => {
    const home = mkdtempSync(path.join(tmpdir(), "hp-v317-be01-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const sessDir = path.join(home, ".omp", "agent", "sessions", "work-repo");
    mkdirSync(sessDir, { recursive: true });
    const sessionId = "omp-v3-session-001";
    const filePath = path.join(sessDir, `2026-12-11T01-00-00-000Z_${sessionId}.jsonl`);

    const lines = [
      JSON.stringify({ type: "title", v: 1, title: "Deep audit v0.3.17", id: "title-prelude" }),
      JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: "/work/repo" }),
      JSON.stringify({
        type: "message",
        id: "msg-todo-1",
        parentId: "root",
        timestamp: "2026-12-11T01:02:03.000Z",
        message: {
          role: "toolResult",
          toolName: "todo",
          isError: false,
          details: {
            op: "init",
            phases: [
              {
                name: "Phase 1",
                tasks: [
                  { id: "t1", content: "Fix OMP v3 prelude", status: "completed" },
                  { id: "t2", content: "Add regression tests", status: "in_progress" },
                ],
              },
            ],
          },
        },
      }),
      // Trailing metadata title update must not hijack cursorId from the active branch.
      JSON.stringify({ type: "title", v: 1, title: "Updated title", id: "title-tail" }),
    ];
    writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

    const ev = await readOmpPlan(`omp:${sessionId}`, filePath, home);
    assert.ok(ev, "readOmpPlan must parse OMP v3 transcripts whose line 1 is type:'title'");
    assert.equal(ev.kind, "tool_call");
    assert.equal(ev.name, "todo.phases.TodoWrite");
    assert.equal(ev.id, "msg-todo-1");
    assert.equal(ev.session, `omp:${sessionId}`);
    assert.deepEqual((ev.input as { todos: unknown[] }).todos, [
      { id: "t1", content: "Fix OMP v3 prelude", status: "completed" },
      { id: "t2", content: "Add regression tests", status: "in_progress" },
    ]);

    // Session ID mismatch must still be rejected cleanly.
    const wrong = await readOmpPlan("omp:different-session-id", filePath, home);
    assert.equal(wrong, undefined);
  });

  test("B-317-BE-02: UnifloAdapter.children() falls back to /v1/sessions?q=parent:<key> when global is:sub hits 300-row cap", async () => {
    const adapter = new UnifloAdapter("http://127.0.0.1:9");
    const requestedPaths: string[] = [];

    const parentMissing = "claude:parent-beyond-300";
    const childBeyond300 = {
      key: "claude:sub-301",
      harness: "claude",
      parent: parentMissing,
      updated_at: 2_000,
      status: "work",
      title: "Worker 301",
    };

    // Build 300 sub-sessions for other parents so the global `is:sub` fetch hits SUB_SESSIONS_GLOBAL_LIMIT (300).
    const cappedSubs = Array.from({ length: 300 }, (_, idx) => ({
      key: `claude:sub-other-${idx}`,
      harness: "claude",
      parent: `claude:other-parent-${idx % 10}`,
      updated_at: 1_000 + idx,
      status: "idle",
    }));

    const internal = adapter as unknown as {
      get: (p: string) => Promise<unknown>;
      live: boolean;
    };
    internal.live = true;
    internal.get = async (p: string) => {
      requestedPaths.push(p);
      if (p.includes("q=is:root")) return [{ key: parentMissing, harness: "claude", updated_at: 2_500, status: "work" }];
      if (p.includes("q=is:sub")) return cappedSubs;
      if (p.includes(`parent%3A${encodeURIComponent(parentMissing)}`) || p.includes(`q=parent:${parentMissing}`)) {
        return [childBeyond300];
      }
      return [];
    };

    await adapter.refresh();
    const children = await adapter.children(parentMissing);
    assert.equal(children.length, 1, "must not drop sub-sessions when global is:sub hit 300-row truncation cap");
    assert.equal(children[0]!.key, childBeyond300.key);
    assert.ok(
      requestedPaths.some((p) => p.includes("/v1/sessions?") && p.includes("parent")),
      `expected targeted /v1/sessions?q=parent:<key> fallback, got ${JSON.stringify(requestedPaths)}`,
    );

    // Control: when `is:sub` returns < 300 rows (untruncated), `children()` serves from memory without an extra HTTP call.
    requestedPaths.length = 0;
    const smallParent = "claude:small-parent";
    const smallChild = {
      key: "claude:small-sub-1",
      harness: "claude",
      parent: smallParent,
      updated_at: 3_000,
      status: "idle",
      title: "Small worker",
    };
    internal.get = async (p: string) => {
      requestedPaths.push(p);
      if (p.includes("q=is:root")) return [{ key: smallParent, harness: "claude", updated_at: 3_100, status: "idle" }];
      if (p.includes("q=is:sub")) return [smallChild];
      return [];
    };
    // Force a sub refresh by clearing lastSubRefreshAt.
    (adapter as unknown as { lastSubRefreshAt: number }).lastSubRefreshAt = 0;
    await adapter.refresh();
    requestedPaths.length = 0;
    const cachedChildren = await adapter.children(smallParent);
    assert.equal(cachedChildren.length, 1);
    assert.equal(cachedChildren[0]!.key, smallChild.key);
    assert.equal(requestedPaths.length, 0, "untruncated live index should serve children() without extra HTTP");
  });

  test("B-317-BE-03: Hostd pure OSC-0/1/2 1s throttle flushes trailing final title cleanly + local_term.rs has inline Rust tests", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 10_000 });
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "host-1", name: "test-host" },
      log: () => {},
    });
    t.after(() => host.stop());

    const agent = makeAgent({ key: "host-1/hc:t1", localId: "t1", status: "working" });
    const sent: ServerFrame[] = [];
    const internal = host as unknown as {
      agents: Agent[];
      collect: () => Agent[];
      send: (f: ServerFrame) => void;
      handleStreamSubscribe: (f: {
        type: "stream_subscribe";
        id: string;
        from: string;
        stream: "terminal";
        params: Record<string, unknown>;
      }) => Promise<void>;
    };
    internal.agents = [agent];
    internal.collect = () => [agent];
    internal.send = (f) => sent.push(f);

    let emitRaw!: (chunk: Buffer, cols: number, rows: number) => void;
    host.hc.watchRaw = async (_id, _opts, onChunk) => {
      emitRaw = onChunk;
      return () => {};
    };

    await internal.handleStreamSubscribe({
      type: "stream_subscribe",
      id: "stream-osc-1",
      from: "viewer-1",
      stream: "terminal",
      params: { agent: agent.key, raw: true, cols: 120, rows: 36 },
    });

    const decodePayloads = () =>
      sent
        .filter((f): f is Extract<ServerFrame, { type: "stream_event" }> => f.type === "stream_event")
        .map((f) => Buffer.from((f.event as { data: string }).data, "base64").toString("utf8"));

    // 1. Leading spinner emits immediately; rapid spinners + final `✓ Done` within 1s coalesce to trailing flush.
    emitRaw(Buffer.from("\x1b]0;⠋ working 1\x07", "utf8"), 120, 36);
    t.mock.timers.tick(100);
    emitRaw(Buffer.from("\x1b]0;⠙ working 2\x07", "utf8"), 120, 36);
    t.mock.timers.tick(150);
    emitRaw(Buffer.from("\x1b]0;✓ Done\x07", "utf8"), 120, 36);
    assert.deepEqual(decodePayloads(), ["\x1b]0;⠋ working 1\x07"], "intermediate spinners within 1s must be throttled");

    // Advance past the 1s throttle window -> trailing suppressed final title MUST flush!
    t.mock.timers.tick(OSC_ONLY_TITLE_MIN_INTERVAL_MS);
    assert.deepEqual(
      decodePayloads(),
      ["\x1b]0;⠋ working 1\x07", "\x1b]0;✓ Done\x07"],
      "trailing suppressed final OSC title (`✓ Done`) must flush cleanly at end of 1s window",
    );

    // 2. Non-OSC output arriving while a suppressed title is buffered flushes the buffered title right before it.
    t.mock.timers.tick(OSC_ONLY_TITLE_MIN_INTERVAL_MS + 50);
    emitRaw(Buffer.from("\x1b]2;⠋ spin\x1b\\", "utf8"), 120, 36);
    t.mock.timers.tick(80);
    emitRaw(Buffer.from("\x1b]2;✓ Pre-text\x1b\\", "utf8"), 120, 36);
    t.mock.timers.tick(20);
    emitRaw(Buffer.from("ready> ", "utf8"), 120, 36);

    const payloads = decodePayloads();
    assert.deepEqual(payloads.slice(-3), ["\x1b]2;⠋ spin\x1b\\", "\x1b]2;✓ Pre-text\x1b\\", "ready> "]);

    // 3. Verify Rust `local_term.rs` retains inline trailing-edge flush & multi-channel burst tests.
    const localTermRs = readFileSync(path.join(REPO_ROOT, "apps/desktop/src-tauri/src/local_term.rs"), "utf8");
    assert.match(localTermRs, /struct OscTitleThrottleState[\s\S]*pending_osc_title:\s*Option<Vec<u8>>/);
    assert.match(localTermRs, /fn flush_if_due\(/);
    assert.match(localTermRs, /fn drain_all_pending\(/);
    assert.match(localTermRs, /#\[test\]\s*fn osc_title_throttle_book_survives_high_frequency_multichannel_burst_stress/);
  });

  test("B-317-BE-04: UnifloAdapter.onLiveFrame resets sub-session cache on lagged and accepts hello { seq: 0 }", () => {
    const adapter = new UnifloAdapter("http://127.0.0.1:9");
    const internal = adapter as unknown as {
      onLiveFrame: (raw: string) => void;
      lastStreamSeq: number;
      subSessionsLoaded: boolean;
      subSessionsTruncated: boolean;
      lastSubRefreshAt: number;
      refreshSoon: () => void;
      wakeAll: () => void;
    };

    let refreshSoonCalls = 0;
    let wakeAllCalls = 0;
    internal.refreshSoon = () => {
      refreshSoonCalls += 1;
    };
    internal.wakeAll = () => {
      wakeAllCalls += 1;
    };

    // Establish live seq=42 with loaded sub-session metadata.
    internal.onLiveFrame(`id: 42\nevent: hello\ndata: ${JSON.stringify({ type: "hello", seq: 42 })}`);
    assert.equal(internal.lastStreamSeq, 42);
    internal.subSessionsLoaded = true;
    internal.subSessionsTruncated = true;
    internal.lastSubRefreshAt = 1_700_000_000_000;

    // `lagged` MUST invalidate sub-session freshness flags so subagent rollups re-sync on next refresh.
    internal.onLiveFrame(`id: 43\nevent: lagged\ndata: ${JSON.stringify({ type: "lagged", seq: 43 })}`);
    assert.equal(internal.lastStreamSeq, 43);
    assert.equal(internal.subSessionsLoaded, false, "lagged must reset subSessionsLoaded");
    assert.equal(internal.subSessionsTruncated, false, "lagged must reset subSessionsTruncated");
    assert.equal(internal.lastSubRefreshAt, 0, "lagged must reset lastSubRefreshAt");
    assert.ok(refreshSoonCalls >= 1 && wakeAllCalls >= 1);

    // Uniflo restart emits `hello { seq: 0 }` -> `lastStreamSeq` MUST reset to `0`.
    internal.onLiveFrame(`id: 0\nevent: hello\ndata: ${JSON.stringify({ type: "hello", seq: 0 })}`);
    assert.equal(internal.lastStreamSeq, 0, "hello { seq: 0 } must reset lastStreamSeq to 0");

    // Verify SSE `id: 0` fallback (when JSON omits `seq`) also resets `lastStreamSeq` to `0`.
    internal.onLiveFrame(`id: 19\nevent: hello\ndata: ${JSON.stringify({ type: "hello", seq: 19 })}`);
    assert.equal(internal.lastStreamSeq, 19);
    internal.onLiveFrame(`id: 0\nevent: hello\ndata: ${JSON.stringify({ type: "hello" })}`);
    assert.equal(internal.lastStreamSeq, 0, "SSE id: 0 hello frame must reset lastStreamSeq to 0");
  });

  test("B-317-BE-05: readAntigravityLatestStepsEvent enforces >2 MiB USER_INPUT/CHECKPOINT boundaries without blocking on oversized TOOL_RESPONSE", async (t) => {
    const home = mkdtempSync(path.join(tmpdir(), "hp-v317-be05-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));

    const brainDir = path.join(home, ".gemini", "antigravity", "brain", "conv-oversized");
    mkdirSync(brainDir, { recursive: true });
    const transcriptPath = path.join(brainDir, "transcript.jsonl");

    const priorStepsLine = JSON.stringify({
      type: "MODEL_ACTION",
      step_index: 3,
      created_at: "2026-12-11T01:00:00.000Z",
      tool_calls: [
        {
          name: "update_steps",
          args: { steps: [{ title: "Prior turn checklist", status: "in_progress" }] },
        },
      ],
    });
    const bigBlob = "A".repeat(2_300_000); // > 2 MiB (ANTIGRAVITY_STEPS_LINE_MAX_BYTES)
    const benignTail = JSON.stringify({ type: "MODEL_THOUGHT", text: "still thinking" });

    // Case 1: Oversized USER_INPUT (>2 MiB) MUST stop reverse scan and refuse to resurrect prior-turn update_steps.
    const oversizedUserInput = JSON.stringify({ type: "USER_INPUT", attachment_b64: bigBlob });
    writeFileSync(transcriptPath, `${priorStepsLine}\n${oversizedUserInput}\n${benignTail}\n`, "utf8");
    assert.equal(
      await readAntigravityLatestStepsEvent("antigravity:conv-oversized", transcriptPath, home),
      undefined,
      "oversized >2 MiB USER_INPUT must prevent resurrecting prior-turn update_steps",
    );

    // Case 2: Oversized CHECKPOINT (>2 MiB), including when "type":"CHECKPOINT" trails after the 2.3 MiB payload.
    const oversizedCheckpointLateType = `{"payload":"${bigBlob}","type":"CHECKPOINT"}`;
    writeFileSync(transcriptPath, `${priorStepsLine}\n${oversizedCheckpointLateType}\n${benignTail}\n`, "utf8");
    assert.equal(
      await readAntigravityLatestStepsEvent("antigravity:conv-oversized", transcriptPath, home),
      undefined,
      "oversized >2 MiB CHECKPOINT must prevent resurrecting prior-turn update_steps even when type trails payload",
    );

    // Case 3: Oversized TOOL_RESPONSE (>2 MiB, even containing escaped USER_INPUT text inside its output)
    // MUST NOT block active-turn `update_steps`!
    const activeStepsLine = JSON.stringify({
      type: "MODEL_ACTION",
      step_index: 9,
      created_at: "2026-12-11T01:05:00.000Z",
      tool_calls: [
        {
          name: "update_steps",
          args: { steps: [{ title: "Current turn active step", status: "in_progress" }] },
        },
      ],
    });
    const oversizedToolResponse = JSON.stringify({
      type: "TOOL_RESPONSE",
      output: `${bigBlob} {"type":"USER_INPUT"} {"type":"CHECKPOINT"}`,
    });
    writeFileSync(transcriptPath, `${activeStepsLine}\n${oversizedToolResponse}\n${benignTail}\n`, "utf8");
    const found = await readAntigravityLatestStepsEvent("antigravity:conv-oversized", transcriptPath, home);
    assert.ok(found, "oversized TOOL_RESPONSE must NOT block active-turn update_steps");
    assert.equal(found.id, "s9:c0");
    assert.deepEqual((found.input as { steps: unknown[] }).steps, [
      { title: "Current turn active step", status: "in_progress" },
    ]);
  });

  test("B-317-BE-06: parseConvPos rejects scientific/decimal positions and compareConvEvents tolerates undefined id", () => {
    // Reject non-safe/scientific/decimal numeric and string positions cleanly.
    assert.equal(parseConvPos(1e21), null);
    assert.equal(parseConvPos(1.5), null);
    assert.equal(parseConvPos(Number.MAX_SAFE_INTEGER + 1), null);
    assert.equal(parseConvPos("1.5"), null);
    assert.equal(parseConvPos("1e21"), null);
    assert.equal(parseConvPos("1E+21"), null);
    assert.equal(parseConvPos("2e-3"), null);
    assert.equal(parseConvPos("0.5"), null);

    // Valid integer, max-safe-integer, and composite positions still parse cleanly.
    assert.equal(parseConvPos(0), 0);
    assert.equal(parseConvPos("42"), 42);
    assert.equal(parseConvPos("12:3"), 12);
    assert.equal(parseConvPos(String(Number.MAX_SAFE_INTEGER)), Number.MAX_SAFE_INTEGER);
    assert.equal(parseConvPos("999999999999999999999"), null, "values above MAX_SAFE_INTEGER safely return null from parseConvPos");

    // compareConvEvents must NEVER throw when `id` is `undefined` or `pos` is scientific/decimal.
    const mk = (overrides: Record<string, unknown>) =>
      ({
        id: undefined,
        session: "claude:s1",
        ts: 1_000,
        kind: "assistant_message",
        text: "hi",
        ...overrides,
      }) as unknown as ConvEvent;

    const pairs: Array<[ConvEvent, ConvEvent]> = [
      [mk({ pos: "5" }), mk({ pos: "5", id: "e2" })],
      [mk({ pos: "5", id: undefined }), mk({ pos: "5", id: undefined })],
      [mk({ pos: undefined, id: undefined }), mk({ pos: undefined, id: "e1" })],
      [mk({ pos: "1e21", id: undefined, ts: 100 }), mk({ pos: "1.5", id: "e3", ts: 100 })],
      [mk({ pos: 1e21, id: undefined, ts: 100 }), mk({ pos: "999999999999999999999", id: undefined, ts: 200 })],
    ];

    for (const [a, b] of pairs) {
      const ab = compareConvEvents(a, b);
      const ba = compareConvEvents(b, a);
      assert.equal(typeof ab, "number");
      assert.ok(Number.isFinite(ab));
      assert.equal(Math.sign(ab) + Math.sign(ba), 0, "compareConvEvents must remain antisymmetric");
    }
  });

  test("B-317-BE-07 & B-317-BE-16: isLoopbackAddress rejects malformed 127.x octets and DirectServer rotates localToken at threshold without evicted nonce replays", async (t) => {
    // B-317-BE-07: Strict IPv4 octet validation.
    assert.equal(isLoopbackAddress("127.999.999.999"), false);
    assert.equal(isLoopbackAddress("127.0.0.256"), false);
    assert.equal(isLoopbackAddress("::ffff:127.999.0.1"), false);
    assert.equal(isLoopbackAddress("127.0.0.1"), true);
    assert.equal(isLoopbackAddress("127.255.255.254"), true);
    assert.equal(isLoopbackAddress("::1"), true);
    assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);

    // B-317-BE-16: Local nonce replay protection + token rotation at threshold.
    const dir = mkdtempSync(path.join(tmpdir(), "hp-v317-be16-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const bootstrapPath = path.join(dir, "hostd-direct.json");

    const srv = new DirectServer({
      port: 0,
      hostId: () => "host-local-be16",
      onFrame: () => {},
      onClose: () => {},
      localBootstrapPath: bootstrapPath,
    });
    await srv.start();
    t.after(() => srv.stop());

    const internal = srv as unknown as {
      verifyLocal: (url: URL, remoteAddress: string | undefined) => { deviceId: string; key: Buffer } | null;
      usedLocalNonces: Set<string>;
    };

    const token0 = srv.localBootstrapToken!;
    assert.match(token0, /^[0-9a-f]{64}$/);
    const mkUrl = (token: string, nonce: string) =>
      new URL(`ws://127.0.0.1:${srv.port}${DIRECT_PATH}?local=1&device=desktop-1&nonce=${nonce}&proof=${localDirectProof(token, nonce)}`);

    const nonce0 = randomBytes(16).toString("hex");
    const url0 = mkUrl(token0, nonce0);
    assert.notEqual(internal.verifyLocal(url0, "127.0.0.1"), null, "first use of valid (nonce0, proof0) must succeed");
    assert.equal(internal.verifyLocal(url0, "127.0.0.1"), null, "immediate replay of (nonce0, proof0) must be rejected");
    assert.equal(internal.verifyLocal(mkUrl(token0, randomBytes(16).toString("hex")), "127.999.999.999"), null);

    // Fill `usedLocalNonces` to threshold - 1 (nonce0 is already slot 1).
    for (let i = internal.usedLocalNonces.size; i < LOCAL_NONCE_ROTATE_THRESHOLD - 1; i += 1) {
      internal.usedLocalNonces.add(i.toString(16).padStart(32, "0"));
    }
    assert.equal(internal.usedLocalNonces.size, LOCAL_NONCE_ROTATE_THRESHOLD - 1);

    // The threshold-hitting handshake succeeds under token0 and atomically rotates localToken -> token1.
    const nonceThreshold = randomBytes(16).toString("hex");
    const urlThreshold = mkUrl(token0, nonceThreshold);
    assert.notEqual(
      internal.verifyLocal(urlThreshold, "127.0.0.1"),
      null,
      "handshake hitting LOCAL_NONCE_ROTATE_THRESHOLD must succeed before rotating token",
    );

    const token1 = srv.localBootstrapToken!;
    assert.notEqual(token1, token0, "localToken must rotate at LOCAL_NONCE_ROTATE_THRESHOLD");
    assert.equal(internal.usedLocalNonces.size, 0, "usedLocalNonces must clear cleanly after token rotation");
    const diskBootstrap = JSON.parse(readFileSync(bootstrapPath, "utf8")) as { token: string };
    assert.equal(diskBootstrap.token, token1, "hostd-direct.json must atomically publish the rotated token");

    // Replaying evicted `nonce0` or `nonceThreshold` with retired `token0` MUST fail!
    assert.equal(internal.verifyLocal(url0, "127.0.0.1"), null, "evicted nonce0 replay must remain rejected after rotation");
    assert.equal(internal.verifyLocal(urlThreshold, "127.0.0.1"), null, "threshold nonce replay must remain rejected after rotation");

    // Fresh handshake with the new rotated token1 succeeds.
    const nonceFresh = randomBytes(16).toString("hex");
    assert.notEqual(internal.verifyLocal(mkUrl(token1, nonceFresh), "127.0.0.1"), null);
  });

  test("B-317-BE-08: SAFE_IDEMPOTENT_READ_RPCS aligns all 8 read RPCs across protocol, desktop direct.ts & mobile relay.ts", () => {
    const newlyAligned: RpcMethod[] = [
      "herdr.doc.get",
      "agent.commands",
      "agent.usage",
      "agent.models",
      "agent.btw",
      "git.status",
      "git.diff",
      "git.log",
    ];
    for (const method of newlyAligned) {
      assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has(method), true, `SAFE_IDEMPOTENT_READ_RPCS missing ${method}`);
      assert.equal(isSafeIdempotentReadRpc(method), true, `isSafeIdempotentReadRpc(${method}) must be true`);
      assert.equal(DESKTOP_SAFE_AGAIN.has(method), true, `desktop direct.ts SAFE_AGAIN missing ${method}`);
    }
    // Mutating RPCs must NEVER be in SAFE_IDEMPOTENT_READ_RPCS.
    for (const unsafe of ["terminal.send", "terminal.kill", "agent.create", "sessions.resume", "restore.resume"] as RpcMethod[]) {
      assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has(unsafe), false, `mutating RPC ${unsafe} must not be replay-safe`);
    }

    assert.equal(DESKTOP_SAFE_AGAIN, SAFE_IDEMPOTENT_READ_RPCS, "desktop direct.ts SAFE_AGAIN must alias SAFE_IDEMPOTENT_READ_RPCS");

    const desktopDirectSrc = readFileSync(path.join(REPO_ROOT, "apps/desktop/src/lib/direct.ts"), "utf8");
    const mobileRelaySrc = readFileSync(path.join(REPO_ROOT, "apps/mobile/src/lib/relay.ts"), "utf8");
    assert.match(desktopDirectSrc, /\bSAFE_IDEMPOTENT_READ_RPCS\b/);
    assert.match(mobileRelaySrc, /\bSAFE_IDEMPOTENT_READ_RPCS\b/);
    assert.match(mobileRelaySrc, /\.\.\.SAFE_IDEMPOTENT_READ_RPCS/);
  });

  test("B-317-BE-09: UnifloAdapter.enrich() binds explicit codex resume <subagent-uuid> while heuristic/PID excludes subagents", (t) => {
    const adapter = new UnifloAdapter("http://127.0.0.1:9");
    adapter.asyncTranscriptMeta = true;
    t.mock.method(adapter as unknown as { get: (p: string) => Promise<unknown> }, "get", async () => {
      throw new Error("not indexed");
    });

    const now = Date.now();
    const rootUuid = "11111111-2222-4333-8444-555555555555";
    const subUuid = "66666666-7777-4888-8999-aaaaaaaaaaaa";
    const rootSession = {
      key: `codex:${rootUuid}`,
      harness: "codex",
      cwd: "/work/repo",
      pid: 4100,
      started_at: now - 120_000,
      updated_at: now - 60_000,
      status: "idle",
    };
    const subSession = {
      key: `codex:${subUuid}`,
      harness: "codex",
      cwd: "/work/repo",
      parent: rootSession.key,
      pid: 4200,
      started_at: now - 30_000,
      updated_at: now - 1_000,
      status: "work",
    };

    const internal = adapter as unknown as {
      sessions: Array<typeof rootSession>;
      subSessionsByKey: Map<string, typeof subSession>;
    };
    internal.sessions = [rootSession];
    internal.subSessionsByKey.set(subSession.key, subSession);

    // 1. Explicit CLI resume hint (`codex resume <subagent-uuid>`): MUST bind the subagent directly.
    const explicitAgent = makeAgent({
      key: "host-1/hc:t-resume",
      localId: "t-resume",
      harness: "codex",
      cwd: "/work/repo",
      status: "working",
    });
    const [enrichedExplicit] = adapter.enrich(
      [explicitAgent],
      new Map([[explicitAgent.key, 4200]]),
      new Map([[explicitAgent.key, subSession.key]]),
      new Map([[explicitAgent.key, now - 40_000]]),
    );
    assert.equal(enrichedExplicit!.sessionKey, subSession.key, "explicit CLI `codex resume <subagent-uuid>` must bind subagent");

    // 2. Heuristic / PID-only matching (NO explicit hint): MUST NOT bind a subagent even when present in `sessions` with matching cwd & PID!
    internal.sessions = [rootSession, subSession];
    const heuristicAgent = makeAgent({
      key: "host-1/hc:t-heuristic",
      localId: "t-heuristic",
      harness: "codex",
      cwd: "/work/repo",
      status: "working",
    });
    const [enrichedHeuristic] = adapter.enrich(
      [heuristicAgent],
      new Map([[heuristicAgent.key, 4200]]),
      new Map(),
      new Map([[heuristicAgent.key, now - 5_000]]),
    );
    assert.notEqual(enrichedHeuristic!.sessionKey, subSession.key, "heuristic/PID matching without explicit hint must exclude subagents");

    // 3. Shared-PID parent ownership guard: when the same PID owns the parent root, an explicit child hint yields to parent root.
    const sharedPidAgent = makeAgent({
      key: "host-1/hc:t-shared-pid",
      localId: "t-shared-pid",
      harness: "codex",
      cwd: "/work/repo",
      status: "working",
    });
    const [enrichedShared] = adapter.enrich(
      [sharedPidAgent],
      new Map([[sharedPidAgent.key, rootSession.pid]]),
      new Map([[sharedPidAgent.key, subSession.key]]),
      new Map([[sharedPidAgent.key, now - 150_000]]),
    );
    assert.equal(enrichedShared!.sessionKey, rootSession.key, "shared-PID parent root must take precedence over child hint");
  });

  test("B-317-BE-10: Host MAX_CONCURRENT_PTYS atomic creatingPtys guard blocks TOCTOU bursts across agent.create, sessions.resume & restore.resume", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hp-v317-be10-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "host-1", name: "test-host" },
      restoreStatePath: path.join(dir, "restore.json"),
      log: () => {},
    });
    t.after(() => host.stop());

    const internal = host as unknown as {
      sources: string[];
      launchersCache: { at: number; list: Promise<Array<{ id: string; label: string; takesTask?: boolean }>> } | null;
      installed: () => Promise<Set<string>>;
      creatingPtys: number;
      app: {
        create: (opts: unknown) => Promise<{ space: string; tab: string; terminal: string }>;
        open: (opts: unknown) => Promise<{ space: string; tab: string; terminal: string }>;
      };
      handlers: Record<string, (p: Record<string, unknown>, from: string) => Promise<unknown>>;
      refreshNames: () => Promise<void>;
    };

    internal.sources = ["hc", "uniflo"];
    internal.launchersCache = {
      at: Date.now(),
      list: Promise.resolve([{ id: "claude", label: "Claude", takesTask: false }]),
    };
    internal.installed = async () => new Set(["claude"]);
    internal.refreshNames = async () => {};
    host.hc.list = async () => {};
    host.uniflo.resume = async () => ({ supported: true, argv: ["claude", "--resume", "s1"], cwd: dir });

    // Fill active hc terminals to MAX_CONCURRENT_PTYS - 1 so exactly 1 PTY slot remains.
    for (let i = 0; i < MAX_CONCURRENT_PTYS - 1; i += 1) {
      host.hc.terminals.set(`term-${i}`, {
        address: `term-${i}`,
        state: "live",
        cwd: dir,
      } as never);
    }

    const firstSpawnGate = deferred<{ space: string; tab: string; terminal: string }>();
    let appCreateCount = 0;
    internal.app.create = async () => {
      appCreateCount += 1;
      return firstSpawnGate.promise;
    };
    internal.app.open = async () => ({ space: "sp-1", tab: "tab-1", terminal: "term-resumed" });

    // Launch first `agent.create` -> consumes the final slot atomically via `creatingPtys === 1`.
    const pCreate1 = internal.handlers["agent.create"]!({ launcher: "claude", folder: dir }, "viewer-1");
    await new Promise((r) => setImmediate(r));
    assert.equal(internal.creatingPtys, 1, "in-flight agent.create must hold creatingPtys === 1");
    assert.equal(appCreateCount, 1);

    // Concurrent second `agent.create` MUST be rejected immediately by `assertPtyCapacity()`.
    await assert.rejects(
      () => internal.handlers["agent.create"]!({ launcher: "claude", folder: dir }, "viewer-1"),
      (err: unknown) => (err as { code?: string; message?: string })?.code === "bad_request" && String((err as Error).message).includes(String(MAX_CONCURRENT_PTYS)),
      "concurrent agent.create must not bypass MAX_CONCURRENT_PTYS while spawn #1 is in flight",
    );

    // Concurrent `sessions.resume` MUST also be rejected while spawn #1 is in flight.
    await assert.rejects(
      () => internal.handlers["sessions.resume"]!({ session: "claude:sess-burst-1" }, "relay"),
      (err: unknown) => (err as { code?: string; message?: string })?.code === "bad_request" && String((err as Error).message).includes(String(MAX_CONCURRENT_PTYS)),
      "concurrent sessions.resume must not bypass MAX_CONCURRENT_PTYS while spawn #1 is in flight",
    );

    // Concurrent `restore.resume` flows through `sessionRestorer` -> `respawnTerminal` -> `this.newTerminal()` -> `assertPtyCapacity()`.
    const restorerRespawn = (
      host.sessionRestorer as unknown as {
        deps: { respawnTerminal: (o: { argv: string[]; folder?: string }) => Promise<unknown> };
      }
    ).deps.respawnTerminal;
    await assert.rejects(
      () => restorerRespawn({ argv: ["claude"], folder: dir }),
      (err: unknown) => (err as { code?: string; message?: string })?.code === "bad_request" && String((err as Error).message).includes(String(MAX_CONCURRENT_PTYS)),
      "concurrent restore.resume respawnTerminal must enforce MAX_CONCURRENT_PTYS while spawn #1 is in flight",
    );

    // Release spawn #1 and verify `creatingPtys` cleans up to 0.
    firstSpawnGate.resolve({ space: "sp-1", tab: "tab-1", terminal: "term-last" });
    const created = (await pCreate1) as { terminal: string };
    assert.equal(created.terminal, "term-last");
    assert.equal(internal.creatingPtys, 0, "creatingPtys must return to 0 after spawn completes");
  });

  test("B-317-BE-11: terminal.resize isolates (from, surfaceId) watermarks across split panes and accepts initial resizeSeq: 0", async (t) => {
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "host-1", name: "test-host" },
      log: () => {},
    });
    t.after(() => host.stop());

    const agent = makeAgent({ key: "host-1/hc:t1", localId: "t1", status: "working" });
    const internal = host as unknown as {
      agents: Agent[];
      collect: () => Agent[];
      handlers: Record<string, (p: Record<string, unknown>, from: string) => Promise<unknown>>;
    };
    internal.agents = [agent];
    internal.collect = () => [agent];

    const calls: Array<{ cols: number; rows: number }> = [];
    host.hc.resize = async (_id, cols, rows) => {
      calls.push({ cols, rows });
    };

    const resize = (p: Record<string, unknown>, from = "desktop-1") => internal.handlers["terminal.resize"]!(p, from);

    // Initial `resizeSeq: 0` MUST be accepted (never dropped by default 0 watermark).
    await resize({ agent: agent.key, cols: 80, rows: 24, resizeSeq: 0, surfaceId: "pane-A" });
    assert.deepEqual(calls, [{ cols: 80, rows: 24 }], "initial resizeSeq: 0 must be accepted");

    // Duplicate `resizeSeq: 0` or negative seq on pane-A must be ignored.
    await resize({ agent: agent.key, cols: 81, rows: 24, resizeSeq: 0, surfaceId: "pane-A" });
    await resize({ agent: agent.key, cols: 82, rows: 24, resizeSeq: -1, surfaceId: "pane-A" });
    assert.equal(calls.length, 1);

    // Advance pane-A watermark to seq 10.
    await resize({ agent: agent.key, cols: 120, rows: 40, resizeSeq: 10, surfaceId: "pane-A" });
    assert.equal(calls.length, 2);

    // Same device `desktop-1`, different split pane `pane-B` with lower seq 2 MUST be accepted (isolated watermark).
    await resize({ agent: agent.key, cols: 90, rows: 30, resizeSeq: 2, surfaceId: "pane-B" });
    assert.deepEqual(calls[2], { cols: 90, rows: 30 }, "pane-B must have an independent resizeSeq watermark from pane-A");

    // Stale seq 5 on pane-A is still dropped, while advancing seq 3 on pane-B succeeds.
    await resize({ agent: agent.key, cols: 77, rows: 22, resizeSeq: 5, surfaceId: "pane-A" });
    await resize({ agent: agent.key, cols: 95, rows: 32, resizeSeq: 3, surfaceId: "pane-B" });
    assert.equal(calls.length, 4);
    assert.deepEqual(calls[3], { cols: 95, rows: 32 });
  });

  test("B-317-BE-12: session_replace rotate merge prefers finalized partial:false over stale partial:true snapshots", async (t) => {
    const host = new Host({
      config: { server: "http://127.0.0.1:9", token: "test-token", deviceId: "host-1", name: "test-host" },
      log: () => {},
    });
    t.after(() => host.stop());

    const agent = makeAgent({ key: "host-1/hc:t1", localId: "t1", sessionKey: "claude:s1" });
    const sent: ServerFrame[] = [];
    const liveListeners = new Map<string, (e: ConvEvent | null) => void>();
    let nextEventsGate = deferred<{ events: ConvEvent[]; more: boolean; nextBefore?: string }>();

    const internal = host as unknown as {
      sources: string[];
      agents: Agent[];
      collect: () => Agent[];
      send: (f: ServerFrame) => void;
      streamMeta: Map<string, { rebindSession?: (k: string) => void }>;
      handleStreamSubscribe: (f: {
        type: "stream_subscribe";
        id: string;
        from: string;
        stream: "session";
        params: Record<string, unknown>;
      }) => Promise<void>;
    };
    internal.sources = ["hc", "uniflo"];
    internal.agents = [agent];
    internal.collect = () => [agent];
    internal.send = (f) => sent.push(f);

    host.uniflo.onEvents = (key, cb) => {
      liveListeners.set(key, cb);
      return () => {
        if (liveListeners.get(key) === cb) liveListeners.delete(key);
      };
    };
    host.uniflo.events = async (key) => {
      if (key === "claude:s1") return { events: [], more: false };
      return nextEventsGate.promise;
    };

    await internal.handleStreamSubscribe({
      type: "stream_subscribe",
      id: "stream-rot-1",
      from: "viewer-1",
      stream: "session",
      params: { agent: agent.key },
    });

    const meta = internal.streamMeta.get("stream-rot-1");
    assert.ok(meta?.rebindSession);

    // Start rotation to claude:s2 while HTTP events("claude:s2", 200) is still in flight.
    nextEventsGate = deferred();
    meta.rebindSession("claude:s2");
    const pushS2 = liveListeners.get("claude:s2")!;
    assert.ok(pushS2);

    // Live SSE emits finalized `e1` (partial: false) AND then a stale/duplicate partial: true `e1`,
    // plus a stale partial: true `e2` (where HTTP page will have finalized `e2`).
    pushS2({
      id: "e1",
      session: "claude:s2",
      ts: 2_000,
      pos: "1",
      kind: "assistant_message",
      text: "Final live answer",
      partial: false,
    });
    pushS2({
      id: "e1",
      session: "claude:s2",
      ts: 2_100,
      pos: "1",
      kind: "assistant_message",
      text: "Truncated",
      partial: true,
    });
    pushS2({
      id: "e2",
      session: "claude:s2",
      ts: 2_500,
      pos: "2",
      kind: "assistant_message",
      text: "Partial live",
      partial: true,
    });

    // Resolve HTTP rotation page: stale partial:true for `e1`, finalized partial:false for `e2`.
    nextEventsGate.resolve({
      more: false,
      events: [
        {
          id: "e1",
          session: "claude:s2",
          ts: 1_500,
          pos: "1",
          kind: "assistant_message",
          text: "Stale HTTP partial",
          partial: true,
        },
        {
          id: "e2",
          session: "claude:s2",
          ts: 2_000,
          pos: "2",
          kind: "assistant_message",
          text: "Final HTTP answer",
          partial: false,
        },
      ],
    });
    await new Promise((r) => setImmediate(r));

    const replaceFrame = sent.find(
      (f): f is Extract<ServerFrame, { type: "stream_event" }> =>
        f.type === "stream_event" && (f.event as { kind?: string }).kind === "session_replace",
    );
    assert.ok(replaceFrame, "session_replace frame must be emitted");
    const merged = (replaceFrame.event as { events: ConvEvent[] }).events;
    const byId = new Map(merged.map((ev) => [ev.id, ev]));

    const e1 = byId.get("e1") as Extract<ConvEvent, { kind: "assistant_message" }>;
    const e2 = byId.get("e2") as Extract<ConvEvent, { kind: "assistant_message" }>;
    assert.equal(e1.partial, false, "live finalized event must beat stale HTTP partial:true snapshot");
    assert.equal(e1.text, "Final live answer");
    assert.equal(e2.partial, false, "HTTP finalized event must beat stale live partial:true snapshot");
    assert.equal(e2.text, "Final HTTP answer");
  });

  test("B-317-BE-13 & B-317-BE-14: Relay sendData UTF-8 CJK backpressure accounting & fair multi-host allocation under 4,000 cap", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hp-v317-be13-14-"));
    const relay = new Relay({
      dbPath: path.join(dir, "relay.db"),
      adminToken: "test-admin-token-placeholder-be1314",
      connBufferBytes: 1_000,
      log: () => {},
    });
    try {
      const internal = relay as unknown as {
        sendData: (conn: unknown, data: string, frameType: string) => void;
        agents: Map<string, Agent[]>;
        allAgents: () => Agent[];
      };

      // B-317-BE-13: 300 CJK chars = 300 UTF-16 code units, 900 UTF-8 bytes.
      // With bufferedAmount = 400 and limit = 1,000:
      // - UTF-16 bug: 400 + 300 = 700 <= 1,000 (wrongly sent!)
      // - UTF-8 fix:  400 + 900 = 1,300 > 1,000 -> MUST drop stream_event!
      const cjkDropPayload = "测".repeat(300);
      assert.equal(cjkDropPayload.length, 300);
      assert.equal(Buffer.byteLength(cjkDropPayload, "utf8"), 900);

      let sendCount = 0;
      let terminateCount = 0;
      const conn = {
        device: { id: "viewer-cjk", name: "CJK Viewer" },
        dropped: 0,
        ws: {
          readyState: 1, // WebSocket.OPEN
          bufferedAmount: 400,
          send: () => {
            sendCount += 1;
          },
          terminate: () => {
            terminateCount += 1;
          },
        },
      };

      internal.sendData(conn, cjkDropPayload, "stream_event");
      assert.equal(sendCount, 0, "CJK stream_event exceeding UTF-8 byte buffer limit must be dropped");
      assert.equal(conn.dropped, 1);
      assert.equal(terminateCount, 0);

      // Huge CJK frame whose UTF-16 length (1,500) is below 4×limit (4,000) but UTF-8 length (4,500) exceeds close threshold!
      const cjkClosePayload = "字".repeat(1_500);
      assert.equal(cjkClosePayload.length, 1_500);
      assert.equal(Buffer.byteLength(cjkClosePayload, "utf8"), 4_500);
      conn.ws.bufferedAmount = 0;
      internal.sendData(conn, cjkClosePayload, "stream_event");
      assert.equal(terminateCount, 1, "CJK frame exceeding close threshold in UTF-8 bytes must terminate socket");

      // ASCII frame safely inside limit still sends normally.
      conn.ws.bufferedAmount = 100;
      internal.sendData(conn, "a".repeat(200), "stream_event");
      assert.equal(sendCount, 1);

      // B-317-BE-14: Fair max-min allocation across hosts under MAX_GLOBAL_SNAPSHOT_AGENTS = 4,000.
      const mkList = (hostId: string, count: number) =>
        Array.from({ length: count }, (_, idx) =>
          makeAgent({ deviceId: hostId, localId: `t-${idx}`, key: `${hostId}/hc:t-${idx}` }),
        );
      internal.agents.set("host-1", mkList("host-1", 2_000));
      internal.agents.set("host-2", mkList("host-2", 2_000));
      internal.agents.set("host-3", mkList("host-3", 500));

      const snap = internal.allAgents();
      assert.equal(snap.length, 4_000, "global snapshot must stay capped at 4,000 agents");
      const counts = new Map<string, number>();
      for (const a of snap) counts.set(a.deviceId, (counts.get(a.deviceId) ?? 0) + 1);
      assert.equal(counts.get("host-3"), 500, "host #3 (500 agents) must never be starved by two 2,000-agent hosts");
      assert.equal(counts.get("host-1"), 1_750, "host #1 gets fair remaining share (1,750)");
      assert.equal(counts.get("host-2"), 1_750, "host #2 gets fair remaining share (1,750)");

      // Equal-heavy 3-host case (2,000 × 3 = 6,000 -> 4,000 split within ±1 across all 3 hosts).
      internal.agents.set("host-3", mkList("host-3", 2_000));
      const equalSnap = internal.allAgents();
      assert.equal(equalSnap.length, 4_000);
      const eqCounts = ["host-1", "host-2", "host-3"].map(
        (id) => equalSnap.filter((a) => a.deviceId === id).length,
      );
      assert.ok(Math.min(...eqCounts) >= 1_333 && Math.max(...eqCounts) <= 1_334, `got ${JSON.stringify(eqCounts)}`);
    } finally {
      relay.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("B-317-BE-15 & B-317-BE-17: formatDirectWsHost avoids double brackets; modelsMeta invalidates WeakMap on mutation & unknown harness returns [] presets", () => {
    // B-317-BE-15: IPv6 bracket normalization.
    assert.equal(formatDirectWsHost("[fd7a:115c:a1e0::1]"), "[fd7a:115c:a1e0::1]");
    assert.equal(formatDirectWsHost("fd7a:115c:a1e0::1"), "[fd7a:115c:a1e0::1]");
    assert.equal(formatDirectWsHost("[[::1]]"), "[::1]");
    assert.equal(formatDirectWsHost("  [fe80::1]  "), "[fe80::1]");
    assert.equal(formatDirectWsHost("127.0.0.1"), "127.0.0.1");

    // B-317-BE-17 (a): WeakMap catalog index invalidates on in-place array/object mutations.
    const catalog: AgentModelOption[] = [
      { id: "alpha-1", label: "Alpha One", provider: "acme" },
      { id: "beta-1", label: "Beta One", provider: "acme" },
      { id: "gamma-1", label: "Gamma One", provider: "acme" },
    ];
    assert.deepEqual(parseTerminalModelAndThinking("omp", "Beta One · high", catalog), {
      currentModel: "beta-1",
      currentThinking: "high",
    });

    // Mutate middle slot (same length, same first, same last!).
    catalog[1] = { id: "delta-2", label: "Delta Two", provider: "acme" };
    assert.deepEqual(parseTerminalModelAndThinking("omp", "Delta Two · high", catalog), {
      currentModel: "delta-2",
      currentThinking: "high",
    });

    // Mutate object properties in place (same object reference at index 1!).
    catalog[1]!.id = "epsilon-3";
    catalog[1]!.label = "Epsilon Three";
    assert.deepEqual(parseTerminalModelAndThinking("omp", "Epsilon Three · high", catalog), {
      currentModel: "epsilon-3",
      currentThinking: "high",
    });

    // B-317-BE-17 (b): Unknown harness must return [] presets (never fall back to Claude presets).
    const unknownFallback = synthesizeFallbackAgentModels(
      { harness: "unknown-custom-harness-xyz", source: "hc", isShell: false },
      [],
    );
    assert.deepEqual(unknownFallback.models, [], "unknown harness must return empty fallback models, not Claude presets");
    const claudeFallback = synthesizeFallbackAgentModels(
      { harness: "claude", source: "hc", isShell: false },
      [],
    );
    assert.ok(claudeFallback.models.length > 0, "known claude harness keeps its fallback presets");
  });

  test("B-317-BE-18: unifloSupervisor detects launchd/systemd units and delegates to kickstart instead of spawning orphan daemon", async () => {
    // 1. launchd XML plist parsing.
    const launchdXml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.example.uniflo</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/uniflo</string>
    <string>daemon</string>
    <string>--bind</string>
    <string>127.0.0.1:7311</string>
  </array>
  <key>KeepAlive</key><true/>
</dict>
</plist>`;
    const parsedPlist = parseLaunchdUnifloPlist(launchdXml, "/tmp/com.example.uniflo.plist");
    assert.ok(parsedPlist);
    assert.equal(parsedPlist.label, "com.example.uniflo");
    assert.equal(parsedPlist.keepAlive, true);
    assert.equal(parsedPlist.disabled, false);
    assert.deepEqual(parsedPlist.bindTarget, {});

    const customBindXml = launchdXml.replace("127.0.0.1:7311", "127.0.0.1:7444");
    assert.deepEqual(parseLaunchdUnifloPlist(customBindXml)?.bindTarget, { bind: "127.0.0.1:7444" });
    assert.equal(
      parseLaunchdUnifloPlist(`<plist><dict><key>Label</key><string>com.example.other</string><key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>`),
      null,
    );

    // 2. systemd `systemctl --user show` output parsing.
    const systemdOut = [
      "LoadState=loaded",
      "UnitFileState=enabled",
      "ActiveState=inactive",
      "SubState=dead",
      "Restart=always",
      "ExecStart={ path=/usr/bin/uniflo ; argv[]=/usr/bin/uniflo daemon ; ignore_errors=no }",
    ].join("\n");
    const parsedSystemd = parseSystemdUnifloShowOutput("uniflo.service", systemdOut);
    assert.ok(parsedSystemd);
    assert.equal(parsedSystemd.unit, "uniflo.service");
    assert.equal(parsedSystemd.keepAlive, true);
    assert.deepEqual(parsedSystemd.bindTarget, {});

    assert.equal(
      parseSystemdUnifloShowOutput("uniflo.service", "LoadState=not-found\nUnitFileState=\nActiveState=inactive\n"),
      null,
    );
    assert.equal(
      parseSystemdUnifloShowOutput("uniflo.service", "LoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\n"),
      null,
    );

    // 3. UnifloDaemonSupervisor delegates to kickstartManagedService and NEVER spawns an orphan child.
    let healthy = false;
    let kickstartCalls = 0;
    let orphanSpawnCalls = 0;
    const managedSvc = {
      manager: "launchd" as const,
      id: "com.example.uniflo",
      keepAlive: true,
      loaded: true,
    };

    const supervisor = new UnifloDaemonSupervisor({
      baseUrl: "http://127.0.0.1:7311",
      isHealthy: async () => healthy,
      detectManagedService: async () => managedSvc,
      kickstartManagedService: async (svc) => {
        kickstartCalls += 1;
        assert.equal(svc.id, managedSvc.id);
        healthy = true;
      },
      spawnDaemon: async () => {
        orphanSpawnCalls += 1;
      },
      readyTimeoutMs: 200,
      readyPollMs: 10,
      sleep: async () => {},
    });

    const ok = await supervisor.ensureRunning("crash");
    assert.equal(ok, true);
    assert.equal(kickstartCalls, 1, "supervisor must delegate startup to OS service manager kickstart");
    assert.equal(orphanSpawnCalls, 0, "supervisor must NEVER spawn a competing orphan uniflo daemon child");

    // Even if kickstart throws, supervisor yields to launchd/systemd KeepAlive instead of spawning an orphan child.
    healthy = false;
    const failingSupervisor = new UnifloDaemonSupervisor({
      baseUrl: "http://127.0.0.1:7311",
      isHealthy: async () => false,
      detectManagedService: async () => ({ manager: "systemd", id: "uniflo.service", keepAlive: true, loaded: true }),
      kickstartManagedService: async () => {
        throw new Error("simulated kickstart error");
      },
      spawnDaemon: async () => {
        orphanSpawnCalls += 1;
      },
      readyTimeoutMs: 20,
      readyPollMs: 10,
      sleep: async () => {},
    });
    const ok2 = await failingSupervisor.ensureRunning("recovery");
    assert.equal(ok2, false);
    assert.equal(orphanSpawnCalls, 0, "kickstart failure must yield to service manager rather than spawning orphan child");
  });
});
