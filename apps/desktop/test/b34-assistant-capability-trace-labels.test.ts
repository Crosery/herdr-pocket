import assert from "node:assert/strict";
import test from "node:test";
import { inferAssistantStepToolMeta } from "../src/lib/assistantExecProgress.ts";
import { classifyToolStepAction } from "../src/lib/compactTraceMode.ts";
import {
  CONTINUOUS_RAF_SLEEP_JUMP_GUARD_MS,
  startContinuousRafLongFrameDetector,
  summarizeNormalRpcWindow,
} from "../src/lib/perfTelemetrySamplers.ts";
import { buildPerfFpsPayload, computeFrameStats } from "../src/lib/perfTelemetry.ts";

test("capability denial & assistant/settings/plugin steps never mislabel as 读取文件", () => {
  const deniedSteps = [
    "拒绝未授权能力 查看协作助理列表",
    "拒绝未授权能力 读取软件与主助理设置",
    "拒绝未授权能力 查看插件与技能列表",
  ];
  for (const title of deniedSteps) {
    const meta = inferAssistantStepToolMeta(title, "tool");
    assert.equal(meta.name, "capability_denied", `expected capability_denied for "${title}"`);
    assert.equal(meta.category, "other");
    const classified = classifyToolStepAction({
      id: "s1",
      callId: "c1",
      name: meta.name,
      category: meta.category,
      summary: title,
      input: "",
      ts: 1,
      running: false,
      isError: true,
    });
    assert.equal(classified.verb, "权限受限");
    assert.notEqual(classified.verb, "读取文件");
  }

  const cases: Array<{ title: string; expectedVerb: string }> = [
    { title: "查看协作助理", expectedVerb: "查询助理" },
    { title: "创建协作助理", expectedVerb: "管理助理" },
    { title: "读取软件与主助理设置", expectedVerb: "读取设置" },
    { title: "查看插件与技能列表", expectedVerb: "查看能力" },
  ];
  for (const c of cases) {
    const meta = inferAssistantStepToolMeta(c.title, "tool");
    assert.equal(meta.name, "app_capability", `expected app_capability for "${c.title}"`);
    const classified = classifyToolStepAction({
      id: "s2",
      callId: "c2",
      name: meta.name,
      category: meta.category,
      summary: c.title,
      input: "",
      ts: 1,
      running: false,
      isError: false,
    });
    assert.equal(classified.verb, c.expectedVerb);
    assert.notEqual(classified.verb, "读取文件");
  }

  // Genuine file reads remain accurately classified as 读取文件.
  const fileMeta = inferAssistantStepToolMeta("读取文件 package.json", "read");
  assert.equal(fileMeta.name, "read_file");
  const fileClassified = classifyToolStepAction({
    id: "s3",
    callId: "c3",
    name: fileMeta.name,
    category: fileMeta.category,
    summary: "读取文件 package.json",
    input: "",
    ts: 1,
    running: false,
    isError: false,
  });
  assert.equal(fileClassified.verb, "读取文件");
});

test("continuous WKWebView RAF long-frame detector captures >=50ms/>=100ms/>=250ms jank and ignores sleep jumps", () => {
  const callbacks: Array<(ts: number) => void> = [];
  let active = true;
  const detector = startContinuousRafLongFrameDetector({
    isActive: () => active,
    requestFrame: (cb) => {
      callbacks.push(cb);
      return callbacks.length;
    },
    cancelFrame: () => {},
  });

  // Drive deterministic timestamps without real timers: 16ms, 62ms, 130ms, 310ms, and a 5000ms OS sleep jump.
  const timestamps = [100, 116, 178, 308, 618, 618 + CONTINUOUS_RAF_SLEEP_JUMP_GUARD_MS + 1000];
  for (const ts of timestamps) {
    const next = callbacks.shift();
    assert.ok(next, "expected scheduled RAF frame");
    next(ts);
  }
  const snap = detector.drain();
  assert.equal(snap.continuousLongFrames50ms, 3);
  assert.equal(snap.continuousLongFrames100ms, 2);
  assert.equal(snap.continuousLongFrames250ms, 1);
  assert.equal(snap.continuousMaxFrameMs, 310);
  assert.equal(snap.continuousSampledFrames, 4);

  const payload = buildPerfFpsPayload({
    stats: computeFrameStats([16.6, 16.7, 62, 130]),
    longTaskSupported: false,
    longTasks: 0,
    longTaskMaxMs: 0,
    continuousLongFrames: snap,
  });
  assert.equal(payload.longTaskSupported, false);
  assert.equal(payload.continuousLongFrames50ms, 3);
  assert.equal(payload.continuousLongFrames100ms, 2);

  // Subsequent drain starts clean from zero.
  active = false;
  detector.stop();
  assert.equal(detector.drain().continuousSampledFrames, 0);
});

test("summarizeNormalRpcWindow captures normal p50/p95 latencies and per-method breakdown (not slow-only tail)", () => {
  const summary = summarizeNormalRpcWindow([
    { method: "session.events", ms: 42, direct: true, ok: true },
    { method: "session.events", ms: 68, direct: true, ok: true },
    { method: "session.events", ms: 120, direct: false, ok: false },
    { method: "agent.usage", ms: 2400, direct: false, ok: true },
    { method: "spaces.list", ms: 18, direct: true, ok: true },
  ]);
  assert.equal(summary.rpcCount, 5);
  assert.equal(summary.rpcNormalCount, 4);
  assert.equal(summary.rpcSlowCount, 1);
  assert.equal(summary.rpcErrors, 1);
  assert.equal(summary.rpcP50Ms, 68);
  assert.equal(summary.slowestRpc, "agent.usage");
  const byMethod = summary.rpcByMethod as Array<{ method: string; count: number; p50Ms: number; errors: number }>;
  assert.ok(Array.isArray(byMethod) && byMethod.length === 3);
  assert.equal(byMethod[0]!.method, "session.events");
  assert.equal(byMethod[0]!.count, 3);
  assert.equal(byMethod[0]!.errors, 1);
});

test("desktop /v1/logs uploader attaches platform, appVersion, and x-pocket-app-version header at runtime", async (t) => {
  const { resetLogStateForTest, logger, flushLogsNow } = await import("../src/lib/log.ts");
  const { startRelayLink, stopRelayLink } = await import("../src/lib/relay.ts");

  const origFetch = globalThis.fetch;
  const origWs = globalThis.WebSocket;
  const uploads: Array<{ url: string; headers: Record<string, string>; body: { entries: Array<Record<string, unknown>> } }> = [];

  class StubWs {
    static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    onclose: (() => void) | null = null;
    send() {}
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = StubWs as unknown as typeof WebSocket;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/logs")) {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const body = JSON.parse(String(init?.body ?? "{}")) as { entries: Array<Record<string, unknown>> };
      uploads.push({ url, headers, body });
      return Response.json({ ok: true, stored: body.entries.length });
    }
    return Response.json({ ok: true });
  };
  t.after(() => {
    stopRelayLink();
    resetLogStateForTest();
    globalThis.fetch = origFetch;
    globalThis.WebSocket = origWs;
  });

  resetLogStateForTest({ uploadEnabled: true });
  startRelayLink("https://logs.pocket.example.com", "hp_test_token_1234567890123456");
  logger.warn("perf.test", "runtime upload metadata check", { sample: 1 });
  flushLogsNow();
  // Drain microtask queue for async fetch upload.
  for (let i = 0; i < 10 && uploads.length === 0; i += 1) {
    await Promise.resolve();
  }
  assert.ok(uploads.length >= 1, "expected /v1/logs upload request");
  const req = uploads[0]!;
  assert.ok(typeof req.body.entries[0]?.platform === "string" && (req.body.entries[0]!.platform as string).length > 0, "uploaded entry must include platform");
  assert.ok(
    typeof req.body.entries[0]?.appVersion === "string" && (req.body.entries[0]!.appVersion as string).length > 0,
    "uploaded entry must include appVersion",
  );
  assert.equal(req.headers["x-pocket-app-version"], req.body.entries[0]!.appVersion, "must send x-pocket-app-version header");
});
