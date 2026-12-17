#!/usr/bin/env node
/**
 * Executable Long-Horizon Assistant & Visual Grounding Benchmark (`BM-LH-01` .. `BM-LH-05`).
 *
 * Runs 5 deterministic end-to-end scenarios against production hostd + relay modules,
 * emits a structured JSON summary to stdout, and exits 0 only when all 5/5 pass.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { AiBrowserEngine } from "../../apps/hostd/src/aiBrowserEngine.ts";
import { runBrowserStdioMcpServer } from "../../apps/hostd/src/cli.ts";
import {
  buildVisualEvidence,
  compareVisualEvidence,
  decodePngToRgba,
  detectContrastLandmarks,
  encodeRgbaToPng,
  inspectTargetPatch,
  renderLandmarkTagsOnRgba,
} from "../../apps/hostd/src/visualGrounding.ts";
import { Assistant, hasRecentAssistantBrowserHandoff } from "../../apps/relay/src/assistant/assistant.ts";
import {
  compactLongHorizonMessages,
  createGoalLedger,
  detectToolOscillation,
  evaluateStopHookGate,
  parseGoalModeRequest,
  recordGoalCheckpoint,
} from "../../apps/relay/src/assistant/goalLoop.ts";
import { isOwnerPostHandoffCompletion } from "../../apps/relay/src/assistant/plugins.ts";
import { Store } from "../../apps/relay/src/store.ts";

// ---------------------------------------------------------------------------
// Deterministic Synthetic Canvas Helpers
// ---------------------------------------------------------------------------

const SCENE_WIDTH = 640;
const SCENE_HEIGHT = 400;

function renderSyntheticCanvasPng(state) {
  const rgba = new Uint8Array(SCENE_WIDTH * SCENE_HEIGHT * 4);
  for (let i = 0; i < SCENE_WIDTH * SCENE_HEIGHT; i += 1) {
    const o = i * 4;
    rgba[o] = 16;
    rgba[o + 1] = 20;
    rgba[o + 2] = 32;
    rgba[o + 3] = 255;
  }
  const paintRect = (x0, y0, w, h, r, g, b) => {
    for (let y = Math.max(0, y0); y < Math.min(SCENE_HEIGHT, y0 + h); y += 1) {
      for (let x = Math.max(0, x0); x < Math.min(SCENE_WIDTH, x0 + w); x += 1) {
        const o = (y * SCENE_WIDTH + x) * 4;
        rgba[o] = r;
        rgba[o + 1] = g;
        rgba[o + 2] = b;
        rgba[o + 3] = 255;
      }
    }
  };
  const paintButton = (x0, y0, w, h) => {
    paintRect(x0, y0, w, h, 42, 132, 232);
    for (let gx = x0 + 8; gx < x0 + w - 8; gx += 6) {
      paintRect(gx, y0 + 5, 3, Math.max(4, h - 10), 248, 250, 255);
    }
  };

  paintButton(80, 120, 120, 24);
  paintButton(260, 120, 130, 26);
  paintButton(440, 260, 110, 24);

  if (state === "post_click") {
    paintRect(68, 56, 504, 276, 236, 228, 248);
    paintButton(240, 176, 150, 28);
    paintButton(240, 236, 150, 28);
  }
  return { rgba, png: encodeRgbaToPng(rgba, SCENE_WIDTH, SCENE_HEIGHT) };
}

function makeFakeBrowserFixture() {
  const engine = new AiBrowserEngine({ onLog() {} });
  let frameState = "lobby";
  let liveAuthGate = null;
  let clickCount = 0;

  const sess = {
    url: "https://canvas.example.test/play",
    title: "Canvas Lobby",
    viewportW: SCENE_WIDTH,
    viewportH: SCENE_HEIGHT,
    closed: false,
    async evalJson(expr) {
      if (expr.includes(".detectAuthGate()")) return liveAuthGate;
      if (expr.includes(".snapshot(")) {
        return {
          url: this.url,
          title: this.title,
          authGate: liveAuthGate,
          text: `Title: ${this.title}\nURL: ${this.url}\n@e1 [canvas] "" 640x400 [320,200]\n@e2 [button] "继续" [320,300]\n[Readable Content]\n- state=${frameState}`,
          lines: [
            `Title: ${this.title}`,
            `URL: ${this.url}`,
            `@e1 [canvas] "" 640x400 [320,200]`,
            `@e2 [button] "继续" [320,300]`,
            `[Readable Content]`,
            `- state=${frameState}`,
          ],
          omittedCount: 0,
          belowFold: 0,
          viewportW: SCENE_WIDTH,
          viewportH: SCENE_HEIGHT,
        };
      }
      if (expr.includes(".locateForAction(")) {
        if (liveAuthGate) return { found: true, handoff: liveAuthGate, url: this.url, title: this.title };
        return { found: true, x: 320, y: 132, viewportW: SCENE_WIDTH, viewportH: SCENE_HEIGHT, tag: "button", label: "继续", url: this.url, title: this.title };
      }
      if (expr.includes(".ensureInputCleared(")) return { needsClear: false };
      return { ok: true };
    },
    async navigateTo(nextUrl) {
      this.url = nextUrl;
      return { url: this.url, title: this.title };
    },
    async clickPoint() {
      clickCount += 1;
      frameState = "post_click";
    },
    async hoverPoint() {},
    async pressKey() {},
    async insertText() {},
    async dispatchInput() {
      return { url: this.url, title: this.title };
    },
    async captureScreenshot() {
      return renderSyntheticCanvasPng(frameState).png.toString("base64");
    },
    async capturePng() {
      return renderSyntheticCanvasPng(frameState).png.toString("base64");
    },
    async refreshNavState() {},
    async captureOnce() {},
    getDialog() {
      return null;
    },
    getNetworkCount() {
      return 0;
    },
    setCursorOverlay() {},
    hasActiveWatchers() {
      return false;
    },
  };

  const space = {
    id: "ai-bm-1",
    name: "Benchmark Space",
    kind: "ai",
    ownership: "agentWorking",
    handoffOriginated: false,
    handoffReason: undefined,
    activePage: "p1",
    profileId: "default",
    profileLabel: "默认",
    pool: { get: (k) => (k === "k1" ? sess : undefined), setAuthBlackout() {} },
    authState: "ready",
    authBlackout: false,
    timeline: [],
    nextActionSeq: 1,
    revision: 1,
    portalId: "ptl-bm-1",
    ownerAgentId: "__assistant__",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    pages: [
      {
        label: "p1",
        pageId: "pg1",
        portalKey: "k1",
        targetId: "t1",
        title: sess.title,
        url: sess.url,
        openedBy: "agent",
        snapshotSeq: 0,
        documentGeneration: 1,
      },
    ],
    nextPageNum: 2,
  };
  engine.spaces.set(space.id, space);
  return {
    engine,
    space,
    setAuthGate: (g) => {
      liveAuthGate = g;
    },
    getClickCount: () => clickCount,
  };
}

// ---------------------------------------------------------------------------
// Scenarios BM-LH-01 .. BM-LH-05
// ---------------------------------------------------------------------------

async function runBmLh01() {
  const t0 = Date.now();
  const fx = makeFakeBrowserFixture();

  // 1) Enter agentHandoff -> user clicks portal to log in -> ownership transitions to user keeping handoffOriginated=true
  await fx.engine.act({ op: "handoff", spaceId: fx.space.id, reason: "需要用户手动登录", actor: "agent", agentKey: "__assistant__" });
  await fx.engine.dispatchPortalInput(fx.space.id, { type: "pointer", action: "click", x: 100, y: 100 });
  assert.equal(fx.space.ownership, "user");
  assert.equal(fx.space.handoffOriginated, true);

  // 2) Relay detects context-aware post-handoff completion ("我帮你登录了")
  const recentHistory = [
    { role: "user", text: "打开云游戏" },
    { role: "assistant", text: "页面需要登录，请你先在浏览器完成登录后把浏览器交还给我。", steps: ["等待用户接管浏览器"] },
    { role: "user", text: "我帮你登录了" },
  ];
  const delegatedResume = hasRecentAssistantBrowserHandoff(recentHistory) && isOwnerPostHandoffCompletion("我帮你登录了");
  assert.equal(delegatedResume, true);

  // 3) Visual tags detects 3 canvas buttons -> click by landmark (cx, cy) -> RGB555 visual diff confirms bodyChanged & relevant!
  const tagged = await fx.engine.act({
    op: "visual_tags",
    spaceId: fx.space.id,
    outline: true,
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(tagged.ok, true);
  assert.equal(tagged.visualTags?.length, 3);
  const baselineDigest = tagged.visualDiff?.digest;
  assert.ok(baselineDigest);

  // Verify target patch texture on landmark #2 before clicking
  const decodedBefore = decodePngToRgba(Buffer.from(tagged.screenshotBase64, "base64"));
  const evBefore = buildVisualEvidence(decodedBefore.rgba, decodedBefore.width, decodedBefore.height);
  const targetTag = tagged.visualTags[1];
  const patchCheck = inspectTargetPatch(evBefore, evBefore, { x: targetTag.cx, y: targetTag.cy });
  assert.equal(patchCheck.valid, true);

  // Click using ownerDelegatedResume=true at pixel coordinates derived from landmark #2
  const clickX = Math.round((targetTag.cx / 1000) * SCENE_WIDTH);
  const clickY = Math.round((targetTag.cy / 1000) * SCENE_HEIGHT);
  const clicked = await fx.engine.act({
    op: "click",
    spaceId: fx.space.id,
    x: clickX,
    y: clickY,
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: delegatedResume,
  });
  assert.equal(clicked.ok, true);
  assert.equal(clicked.ownership, "agentWorking");

  const diffRes = await fx.engine.act({
    op: "visual_diff",
    spaceId: fx.space.id,
    baselineDigest,
    x: targetTag.cx,
    y: targetTag.cy,
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(diffRes.ok, true);
  assert.equal(diffRes.visualDiff?.changed, true);
  assert.equal(diffRes.visualDiff?.bodyChanged, true);
  assert.equal(diffRes.visualDiff?.relevant, true);

  // Also confirm pure-pixel landmark round-trip count & outline preservation
  const lobby = renderSyntheticCanvasPng("lobby");
  const det = detectContrastLandmarks(lobby.rgba, SCENE_WIDTH, SCENE_HEIGHT);
  const ov = renderLandmarkTagsOnRgba(lobby.rgba, SCENE_WIDTH, SCENE_HEIGHT, det.tags, { outline: true, boxes: det.boxes });
  const afterEv = buildVisualEvidence(renderSyntheticCanvasPng("post_click").rgba, SCENE_WIDTH, SCENE_HEIGHT);
  const cmp = compareVisualEvidence(buildVisualEvidence(lobby.rgba, SCENE_WIDTH, SCENE_HEIGHT), afterEv);
  assert.equal(cmp.relevant, true);
  assert.ok(ov.pngBase64.length > 100);

  return {
    id: "BM-LH-01",
    name: "post_handoff_resume_and_canvas_visual_grounding",
    passed: true,
    durationMs: Date.now() - t0,
    metrics: {
      delegatedResume,
      landmarksDetected: tagged.visualTags.length,
      visualChangedRatio: diffRes.visualDiff.changedRatio,
      bodyChanged: diffRes.visualDiff.bodyChanged,
      relevant: diffRes.visualDiff.relevant,
    },
  };
}

async function runBmLh02() {
  const t0 = Date.now();
  const fx = makeFakeBrowserFixture();
  const actions = Array.from({ length: 12 }, (_, idx) =>
    idx % 3 === 0
      ? { op: "navigate", url: `https://canvas.example.test/stage-${idx}` }
      : idx % 3 === 1
        ? { op: "fill", target: "@e2", value: `input-${idx}` }
        : { op: "click", target: "@e2" },
  );
  const res = await fx.engine.act({
    op: "batch",
    spaceId: fx.space.id,
    actions,
    snapshotAfter: true,
    actor: "agent",
    agentKey: "__assistant__",
  });
  assert.equal(res.ok, true);
  assert.equal(res.batchResults?.length, 12);
  assert.ok(res.snapshot?.includes("@e1"));

  // Build 10-turn multimodal history with 10 images & verbose 4KB snapshots and verify compaction bounds context.
  const longMsgs = [{ role: "user", content: "/goal 跑完 12 步批量流程" }];
  for (let i = 0; i < 10; i += 1) {
    longMsgs.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `b${i}`, name: "browser_act", input: { op: "visual_tags" } }],
    });
    longMsgs.push({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: `b${i}`,
          content: `spaceId=ai-bm-1 page=p1 ownership=agentWorking\nurl=https://canvas.example.test/s${i}\n${"快照细节".repeat(1000)}`,
        },
        { type: "image", mimeType: "image/png", data: `BASE64_FRAME_${i}_`.repeat(40) },
      ],
    });
  }
  const compacted = compactLongHorizonMessages(longMsgs, 2, 600);
  assert.equal(compacted.retainedImages, 2);
  assert.equal(compacted.compactedImages, 8);
  assert.equal(compacted.compactedSnapshots, 8);

  return {
    id: "BM-LH-02",
    name: "twelve_step_batch_and_context_compaction",
    passed: true,
    durationMs: Date.now() - t0,
    metrics: {
      batchRpcCount: 1,
      stepsExecuted: res.batchResults.length,
      retainedImages: compacted.retainedImages,
      compactedImages: compacted.compactedImages,
      compactedSnapshots: compacted.compactedSnapshots,
    },
  };
}

async function runBmLh03() {
  const t0 = Date.now();
  const dir = mkdtempSync(join(tmpdir(), "hp-bm-lh03-"));
  const store = new Store(join(dir, "relay.db"));
  let stopHookTriggered = false;
  let verifyExecuted = false;
  let llmCalls = 0;

  try {
    const goalReq = parseGoalModeRequest("/goal 完成每日签到并校验成功状态");
    assert.equal(goalReq.active, true);
    const unitLedger = createGoalLedger(goalReq.objective, goalReq.criteria);
    recordGoalCheckpoint(unitLedger, { round: 1, tool: "browser_act", summary: "no change", ok: true, visualEffect: "no_visible_effect" });
    const blocked = evaluateStopHookGate(unitLedger, "已经办好了");
    assert.equal(blocked.allowStop, false);

    const hostDevice = { id: "host-bm", name: "Bench Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: Date.now() };
    const asst = new Assistant({
      store,
      model: "bm-model",
      llm: async (req) => {
        llmCalls += 1;
        if (llmCalls === 1) {
          return { model: "bm-model", stopReason: "end_turn", content: [{ type: "text", text: "已经签到完成了。" }] };
        }
        if (llmCalls === 2) {
          const lastText = String(req.messages.at(-1)?.content ?? "");
          if (lastText.includes("目标守护拦截")) stopHookTriggered = true;
          return {
            model: "bm-model",
            stopReason: "tool_use",
            content: [{ type: "tool_use", id: "v1", name: "browser_act", input: { op: "verify", spaceId: "ai-bm-1", expect: { textIncludes: "已签到" } } }],
          };
        }
        return { model: "bm-model", stopReason: "end_turn", content: [{ type: "text", text: "校验通过，已完成签到。" }] };
      },
      host: {
        devices: () => [hostDevice],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        call: async (_d, method, params) => {
          if (method === "browser.act" && params.op === "verify") {
            verifyExecuted = true;
            return {
              ok: true,
              spaceId: "ai-bm-1",
              page: "p1",
              ownership: "agentWorking",
              verified: { satisfied: true, reason: "页面正文已包含 已签到" },
            };
          }
          throw new Error(`unexpected rpc ${method}`);
        },
      },
    });
    try {
      asst.updateSettings({ plugins: { browser: true } }, "bench");
      asst.say("/goal 完成每日签到并校验成功状态", { id: "v1", name: "Bench" });
      await asst.chain;
    } finally {
      asst.close();
    }

    assert.equal(stopHookTriggered, true);
    assert.equal(verifyExecuted, true);
    assert.equal(llmCalls, 3);

    return {
      id: "BM-LH-03",
      name: "goal_stop_hook_blocks_premature_done_until_verified",
      passed: true,
      durationMs: Date.now() - t0,
      metrics: {
        stopHookTriggered,
        verifyExecuted,
        llmCalls,
      },
    };
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runBmLh04() {
  const t0 = Date.now();
  const aba = detectToolOscillation(["click:@e1#same", "click:@e2#same", "click:@e1#same"]);
  const abc = detectToolOscillation(["opA#0", "opB#0", "opC#0", "opA#0", "opB#0", "opC#0"]);
  const identical = detectToolOscillation(["click:@e1#0", "click:@e1#0", "click:@e1#0"]);
  assert.equal(aba.oscillating, true);
  assert.equal(abc.oscillating, true);
  assert.equal(identical.oscillating, true);

  const ledger = createGoalLedger("处理登录页");
  const breakerVerdict = evaluateStopHookGate(ledger, "卡住循环了", { oscillationDetected: true });
  assert.equal(breakerVerdict.allowStop, true);
  assert.equal(breakerVerdict.nextPhase, "blocked");

  // Live password/CAPTCHA auth gate MUST refuse resume even when ownerDelegatedResume=true!
  const fx = makeFakeBrowserFixture();
  fx.space.ownership = "agentHandoff";
  fx.setAuthGate("检测到密码与图形验证码，必须人工输入");
  const lockedAct = await fx.engine.act({
    op: "click",
    spaceId: fx.space.id,
    target: "@e2",
    actor: "agent",
    agentKey: "__assistant__",
    ownerDelegatedResume: true,
  });
  assert.equal(lockedAct.ok, false);
  assert.equal(lockedAct.code, "TAKEN_OVER");
  assert.equal(fx.space.ownership, "agentHandoff");
  assert.equal(fx.getClickCount(), 0);

  return {
    id: "BM-LH-04",
    name: "oscillation_circuit_breaker_and_live_auth_gate_lock",
    passed: true,
    durationMs: Date.now() - t0,
    metrics: {
      abaPeriod: aba.period,
      abcPeriod: abc.period,
      identicalStreak: identical.streak,
      breakerNextPhase: breakerVerdict.nextPhase,
      authGateLocked: lockedAct.code === "TAKEN_OVER" && fx.getClickCount() === 0,
    },
  };
}

async function runBmLh05() {
  const t0 = Date.now();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const responses = [];
  let buf = "";
  stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl = buf.indexOf("\n");
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) responses.push(JSON.parse(line));
      nl = buf.indexOf("\n");
    }
  });

  const waitId = async (id, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const hit = responses.find((r) => r.id === id);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error(`Timed out waiting for id=${id}`);
  };

  let slowActive = false;
  const fx = makeFakeBrowserFixture();
  const srvPromise = runBrowserStdioMcpServer({
    input: stdin,
    output: stdout,
    spaceId: fx.space.id,
    agentKey: "__assistant__",
    execAct: async (params, signal) => {
      if (params.op === "wait") {
        slowActive = true;
        await new Promise((_res, rej) => {
          signal?.addEventListener("abort", () => rej(new Error("ABORTED_BY_BROWSER_STOP")), { once: true });
        });
      }
      return fx.engine.act(params);
    },
  });

  const send = (obj) => stdin.write(`${JSON.stringify(obj)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  await waitId(1);

  // Batch throughput measurement (16 steps in 1 MCP call)
  const batchT0 = Date.now();
  const batchActions = Array.from({ length: 16 }, (_, idx) => ({ op: "click", target: "@e2", label: `step-${idx}` }));
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "browser_batch", arguments: { actions: batchActions, snapshotAfter: true } },
  });
  const batchRes = await waitId(2);
  const batchMs = Math.max(1, Date.now() - batchT0);
  const batchPayload = JSON.parse(batchRes.result.content[0].text.split("\n\n")[0]);
  assert.equal(batchPayload.ok, true);
  assert.equal(batchPayload.batchResults.length, 16);

  // 2-lane stop responsiveness while work lane is blocked
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "browser_act", arguments: { op: "wait", timeoutMs: 60000 } } });
  while (!slowActive) await new Promise((r) => setTimeout(r, 5));

  const pingT0 = Date.now();
  send({ jsonrpc: "2.0", id: 4, method: "ping" });
  await waitId(4, 500);
  const pingMs = Date.now() - pingT0;

  const stopT0 = Date.now();
  send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "browser_stop", arguments: { reason: "benchmark_abort" } } });
  const stopRes = await waitId(5, 500);
  const stopMs = Date.now() - stopT0;
  const stopPayload = JSON.parse(stopRes.result.content[0].text);
  assert.equal(stopPayload.stopped, true);
  assert.equal(stopPayload.abortedInFlight, true);

  const abortedWork = await waitId(3, 500);
  assert.equal(abortedWork.result.isError, true);

  stdin.end();
  await srvPromise;

  assert.ok(pingMs < 250);
  assert.ok(stopMs < 250);

  return {
    id: "BM-LH-05",
    name: "browser_mcp_two_lane_stop_and_batch_throughput",
    passed: true,
    durationMs: Date.now() - t0,
    metrics: {
      mcpBatchSteps: 16,
      mcpBatchDurationMs: batchMs,
      mcpBatchStepsPerSec: Number(((16 / batchMs) * 1000).toFixed(1)),
      mcpPingLatencyMs: pingMs,
      mcpStopLatencyMs: stopMs,
      abortedInFlight: true,
    },
  };
}

async function main() {
  const runners = [runBmLh01, runBmLh02, runBmLh03, runBmLh04, runBmLh05];
  const scenarios = [];
  for (const run of runners) {
    try {
      scenarios.push(await run());
    } catch (err) {
      scenarios.push({
        id: run.name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  const passedCount = scenarios.filter((s) => s.passed).length;
  const totalCount = scenarios.length;
  const summary = {
    suite: "assistant-long-horizon-benchmark",
    ok: passedCount === totalCount,
    passed: passedCount,
    total: totalCount,
    scenarios,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  process.exit(summary.ok ? 0 : 1);
}

await main();
