import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import {
  Assistant,
  COMPUTER_USE_RPC_TIMEOUT_MS,
  hasRecentAssistantBrowserHandoff,
  resolveTurnRoundBudget,
} from "../src/assistant/assistant.ts";
import {
  GOAL_MODE_MAX_ROUNDS,
  compactLongHorizonMessages,
  createGoalLedger,
  detectToolOscillation,
  evaluateStopHookGate,
  parseGoalModeRequest,
  recordGoalCheckpoint,
} from "../src/assistant/goalLoop.ts";
import type { ContentBlock, Llm, Msg } from "../src/assistant/llm.ts";
import {
  executePluginTool,
  isOwnerPostHandoffCompletion,
  normalizePlugins,
  pluginToolDefs,
} from "../src/assistant/plugins.ts";
import { Store } from "../src/store.ts";

// ---------------------------------------------------------------------------
// 1. Context-Aware Post-Handoff Completion & Handoff Detection
// ---------------------------------------------------------------------------

test("Post-handoff completion recognizer matches natural Chinese/English confirmations and strictly rejects negations/stop phrases", () => {
  const positives = [
    "我帮你登录了",
    "登录好了",
    "登进去了",
    "我登好了",
    "验证码填好了",
    "好了",
    "搞定了",
    "进去了",
    "可以了",
    "已经登录",
    "logged in",
    "done",
    "finished",
    "all set",
  ];
  for (const s of positives) {
    assert.equal(isOwnerPostHandoffCompletion(s), true, `expected post-handoff completion=true for: ${s}`);
  }

  const negatives = [
    "",
    "我还没登录好",
    "没登进去，报错了",
    "登录失败",
    "验证码没过",
    "停下，我自己来",
    "不要动，我自己点",
    "急停",
    "not done yet",
    "haven't logged in",
    "stop now",
    "wait a moment",
    "帮我看下今天天气怎么样",
  ];
  for (const s of negatives) {
    assert.equal(isOwnerPostHandoffCompletion(s), false, `expected post-handoff completion=false for: ${s}`);
  }
});

test("hasRecentAssistantBrowserHandoff activates ONLY immediately after an assistant handoff turn", () => {
  assert.equal(hasRecentAssistantBrowserHandoff([]), false);
  assert.equal(
    hasRecentAssistantBrowserHandoff([
      { role: "user", text: "今天天气如何" },
      { role: "assistant", text: "今天晴天，22度。" },
      { role: "user", text: "好了" },
    ]),
    false,
  );
  assert.equal(
    hasRecentAssistantBrowserHandoff([
      { role: "user", text: "打开云游戏" },
      { role: "assistant", text: "页面需要登录，请你先在展开的浏览器里完成登录，好了把浏览器交还给我。" },
      { role: "user", text: "我帮你登录了" },
    ]),
    true,
  );
  assert.equal(
    hasRecentAssistantBrowserHandoff([
      { role: "user", text: "打开后台" },
      { role: "assistant", text: "等你操作一下。", steps: ["等待用户接管浏览器"] },
      { role: "user", text: "好了" },
    ]),
    true,
  );
  // Stale handoff from an earlier turn must NOT persist after a completed non-handoff assistant reply.
  assert.equal(
    hasRecentAssistantBrowserHandoff([
      { role: "assistant", text: "等待用户接管，请你登录。" },
      { role: "user", text: "我帮你登录了" },
      { role: "assistant", text: "任务已经全部办完了。" },
      { role: "user", text: "好了" },
    ]),
    false,
  );
});

// ---------------------------------------------------------------------------
// 2. plugins.ts: read-only ops preserved during agentHandoff, vision images unblinded, rich ops & args
// ---------------------------------------------------------------------------

test("plugins.ts: read-only ops are NOT swallowed during agentHandoff, visual_tags/screenshot return image blocks, and rich ops/maxChars=5200 are exposed", async () => {
  const defs = pluginToolDefs(normalizePlugins({ browser: true }), []);
  const actDef = defs.find((d) => d.name === "browser_act");
  assert.ok(actDef);
  const props = (actDef.input_schema as { properties: Record<string, { enum?: string[] }> }).properties;
  for (const op of ["batch", "visual_tags", "visual_diff", "drag", "wait", "verify"]) {
    assert.ok(props.op?.enum?.includes(op), `browser_act schema must expose op=${op}`);
  }
  for (const key of ["x", "y", "toX", "toY", "actions", "stopOnError", "outline", "baselineDigest", "maxChars", "expect"]) {
    assert.ok(key in props, `browser_act schema must expose arg=${key}`);
  }

  const seenCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const deps = {
    plugins: normalizePlugins({ browser: true }),
    webhooks: [],
    resolveDevice: () => "host-mac",
    deviceName: () => "MacBook",
    requireConfirm: () => null,
    callHost: async <T = unknown>(_id: string, method: string, params: Record<string, unknown>) => {
      seenCalls.push({ method, params });
      if (params.op === "visual_tags") {
        return {
          ok: true,
          spaceId: "ai-1",
          page: "p1",
          ownership: "agentHandoff",
          handoffReason: "等待登录",
          visualTags: [{ id: 1, x: 100, y: 200, width: 150, height: 40, cx: 175, cy: 220 }],
          screenshotBase64: "iVBORw0KGgoAAAANSUhEUg==",
          visualDiff: { changed: true, relevant: true, bodyChanged: true, targetChanged: false, changedRatio: 0.42, digest: "abc123" },
        } as T;
      }
      if (params.op === "snapshot") {
        return {
          ok: true,
          spaceId: "ai-1",
          page: "p1",
          ownership: "agentHandoff",
          handoffReason: "等待登录",
          snapshot: "@e1 [button] \"登录\"\n[Readable Content]\n- 请扫码",
        } as T;
      }
      if (params.op === "click") {
        return {
          ok: false,
          code: "TAKEN_OVER",
          spaceId: "ai-1",
          page: "p1",
          ownership: "agentHandoff",
          handoffReason: "等待登录",
        } as T;
      }
      return {
        ok: false,
        code: "BATCH_STEP_FAILED",
        spaceId: "ai-1",
        page: "p1",
        ownership: "agentWorking",
        batchResults: [{ index: 0, op: "click", ok: false, code: "not_found" }],
        note: "步骤失败",
      } as T;
    },
  };

  // Read-only snapshot during agentHandoff MUST return actual snapshot + [ownership=agentHandoff]!
  const snapRes = await executePluginTool("browser_act", { op: "snapshot", spaceId: "ai-1" }, deps);
  assert.ok(snapRes);
  assert.match(snapRes.out, /\[ownership=agentHandoff\]/);
  assert.match(snapRes.out, /@e1 \[button\] "登录"/);
  assert.equal(seenCalls[0]?.params.maxChars, 5200, "default snapshot maxChars must be 5200");

  // Read-only visual_tags during agentHandoff MUST return tags + image block!
  const vtRes = await executePluginTool("browser_act", { op: "visual_tags", spaceId: "ai-1" }, deps);
  assert.ok(vtRes);
  assert.match(vtRes.out, /\[ownership=agentHandoff\]/);
  assert.match(vtRes.out, /#01 center=\(175,220\)/);
  assert.equal(vtRes.images?.length, 1);
  assert.equal(vtRes.images?.[0]?.mime, "image/png");
  assert.equal(vtRes.images?.[0]?.data, "iVBORw0KGgoAAAANSUhEUg==");

  // Mutating click during agentHandoff still reports handoff pause message
  const clickRes = await executePluginTool("browser_act", { op: "click", target: "@e1", spaceId: "ai-1" }, deps);
  assert.ok(clickRes);
  assert.match(clickRes.out, /等待用户协助/);

  // Non-ok result surfaces ok=false & code clearly
  const batchFail = await executePluginTool(
    "browser_act",
    { op: "batch", spaceId: "ai-1", actions: [{ op: "click", target: "@e99" }] },
    deps,
  );
  assert.ok(batchFail);
  assert.match(batchFail.out, /ok=false code=BATCH_STEP_FAILED/);

  // browser_run forwards ownerDelegatedResume ONLY when server-verified
  await executePluginTool("browser_run", { script: "return 1;", spaceId: "ai-1" }, { ...deps, ownerDelegatedBrowserResume: true });
  assert.equal(seenCalls.at(-1)?.method, "browser.run");
  assert.equal(seenCalls.at(-1)?.params.ownerDelegatedResume, true);
});

// ---------------------------------------------------------------------------
// 3. GoalLoop Pure Logic: /goal parser, Stop-Hook Gate, Oscillation Guard, Context Compactor
// ---------------------------------------------------------------------------

test("goalLoop: Stop-Hook blocks premature completion until verified, rests cleanly on handoff, detects A-B-A & A-B-C-A-B-C oscillation, and compacts long-horizon context", () => {
  assert.equal(parseGoalModeRequest("/goal/path.md").active, false);
  const parsed = parseGoalModeRequest("/goal 完成云游戏签到并领取奖励\n验收: 页面显示已签到; 奖励已到账");
  assert.equal(parsed.active, true);
  assert.equal(parsed.criteria.length, 2);

  const ledger = createGoalLedger(parsed.objective, parsed.criteria);
  // Premature stop with zero checkpoints -> blocked!
  const v0 = evaluateStopHookGate(ledger, "我已经完成了");
  assert.equal(v0.allowStop, false);
  assert.equal(v0.reason, "no_evidence");
  assert.ok(v0.feedback && v0.feedback.includes("目标守护拦截"));

  // Post-action no_visible_effect -> still blocked!
  recordGoalCheckpoint(ledger, { round: 1, tool: "browser_act", summary: "click #01", ok: true, visualEffect: "no_visible_effect" });
  const v1 = evaluateStopHookGate(ledger, "搞定了");
  assert.equal(v1.allowStop, false);
  assert.equal(v1.reason, "no_visible_effect");

  // Handoff -> transitions cleanly to zero-token resting!
  recordGoalCheckpoint(ledger, { round: 2, tool: "browser_act", summary: "需要扫码登录", ok: false, handoffBlocked: true, handoffReason: "等待扫码" });
  const vRest = evaluateStopHookGate(ledger, "请你扫码登录");
  assert.equal(vRest.allowStop, true);
  assert.equal(vRest.nextPhase, "resting");
  assert.equal(ledger.phase, "resting");

  // After resume & verified pass -> completes cleanly!
  recordGoalCheckpoint(ledger, { round: 3, tool: "browser_act", summary: "verify passed", ok: true, visualEffect: "changed", verifiedSatisfied: true });
  const vDone = evaluateStopHookGate(ledger, "已经签到成功");
  assert.equal(vDone.allowStop, true);
  assert.equal(vDone.nextPhase, "completed");

  // Oscillation guard catches 3 identical, A-B-A, A-B-A-B, and A-B-C-A-B-C while allowing distinct progress!
  assert.equal(detectToolOscillation(["a", "b", "c", "d"]).oscillating, false);
  assert.equal(detectToolOscillation(["a", "a"]).oscillating, false);
  const idStreak = detectToolOscillation(["x", "a", "a", "a"]);
  assert.equal(idStreak.oscillating, true);
  assert.equal(idStreak.kind, "identical_streak");

  const aba = detectToolOscillation(["click:@e1", "click:@e2", "click:@e1"]);
  assert.equal(aba.oscillating, true);
  assert.equal(aba.kind, "periodic_loop");
  assert.equal(aba.period, 2);

  const abc = detectToolOscillation(["a", "b", "c", "a", "b", "c"]);
  assert.equal(abc.oscillating, true);
  assert.equal(abc.kind, "periodic_loop");
  assert.equal(abc.period, 3);

  // Sliding-window context compactor keeps latest 2 images & collapses older images and snapshots
  const longMsgs: Msg[] = [{ role: "user", content: "/goal 跑完整流程" }];
  for (let i = 0; i < 6; i += 1) {
    longMsgs.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `c${i}`, name: "browser_act", input: { op: "visual_tags" } }],
    });
    longMsgs.push({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: `c${i}`,
          content: `spaceId=ai-1 page=p1 ownership=agentWorking\nurl=https://example.test/step-${i}\n${"长快照内容".repeat(400)}`,
        },
        { type: "image", mimeType: "image/png", data: `IMG_DATA_${i}` },
      ],
    });
  }
  const compacted = compactLongHorizonMessages(longMsgs, 2, 600);
  assert.equal(compacted.retainedImages, 2);
  assert.equal(compacted.compactedImages, 4);
  assert.equal(compacted.compactedSnapshots, 4);
  const keptImgData: string[] = [];
  for (const m of compacted.messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type === "image") keptImgData.push(b.data);
    }
  }
  assert.deepEqual(keptImgData, ["IMG_DATA_4", "IMG_DATA_5"]);
});

// ---------------------------------------------------------------------------
// 4. End-to-End Assistant: "我帮你登录了" resume + browser_act vision fusion + /goal Stop-Hook + 145s CU timeout
// ---------------------------------------------------------------------------

test("Assistant E2E: '我帮你登录了' resumes browser_act/browser_run/computer_act (timeout 145s), feeds visual_tags PNG to LLM, and /goal Stop-Hook blocks premature finish", async () => {
  assert.equal(COMPUTER_USE_RPC_TIMEOUT_MS, 145_000);
  assert.equal(resolveTurnRoundBudget({ occasion: "text", goalMode: true }), GOAL_MODE_MAX_ROUNDS);

  const dir = mkdtempSync(join(tmpdir(), "hp-asst-goal-"));
  const store = new Store(join(dir, "relay.db"));

  try {
    const hostDevice: Device = { id: "host-1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: Date.now() };
    const rpcLog: Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }> = [];
    const seenVisionImages: Array<{ mimeType: string; data: string }> = [];
    let llmCallNum = 0;

    const llm: Llm = async (req) => {
      for (const m of req.messages) {
        if (!Array.isArray(m.content)) continue;
        for (const b of m.content) {
          if (b.type === "image") seenVisionImages.push({ mimeType: b.mimeType, data: b.data });
        }
      }
      llmCallNum += 1;
      // Turn 1: open -> enters agentHandoff
      if (llmCallNum === 1) {
        return {
          model: "test-v",
          stopReason: "tool_use",
          content: [{ type: "tool_use", id: "t1", name: "browser_act", input: { op: "click", target: "@e1" } }],
        };
      }
      if (llmCallNum === 2) {
        return {
          model: "test-v",
          stopReason: "end_turn",
          content: [{ type: "text", text: "页面需要登录，请你先在浏览器完成登录，好了告诉我把浏览器交还给我。" }],
        };
      }
      // Turn 2 ("我帮你登录了"): call browser_act(visual_tags) + browser_run + computer_act
      if (llmCallNum === 3) {
        return {
          model: "test-v",
          stopReason: "tool_use",
          content: [
            { type: "tool_use", id: "t2", name: "browser_act", input: { op: "visual_tags", spaceId: "ai-1" } },
            { type: "tool_use", id: "t3", name: "browser_run", input: { spaceId: "ai-1", script: "return 'ok';" } },
            { type: "tool_use", id: "t4", name: "computer_act", input: { tool: "get_app_state", args: { app: "Safari" } } },
          ],
        };
      }
      if (llmCallNum === 4) {
        return {
          model: "test-v",
          stopReason: "end_turn",
          content: [{ type: "text", text: "已经恢复并看到了视觉地标图，继续执行完成了。" }],
        };
      }
      // Turn 3 ("/goal 完成签到"): Round 1 tries premature finish -> Stop-Hook blocks! Round 2 runs verify -> Round 3 finishes!
      if (llmCallNum === 5) {
        return {
          model: "test-v",
          stopReason: "end_turn",
          content: [{ type: "text", text: "我已经签完到了。" }],
        };
      }
      if (llmCallNum === 6) {
        const lastUserText = req.messages.at(-1)?.content;
        assert.match(String(lastUserText), /目标守护拦截/, "Stop-Hook must inject corrective feedback before allowing premature finish");
        return {
          model: "test-v",
          stopReason: "tool_use",
          content: [{ type: "tool_use", id: "t5", name: "browser_act", input: { op: "verify", spaceId: "ai-1", expect: { textIncludes: "已签到" } } }],
        };
      }
      return {
        model: "test-v",
        stopReason: "end_turn",
        content: [{ type: "text", text: "已通过页面 verify 核验，签到完成。" }],
      };
    };

    const asst = new Assistant({
      store,
      llm,
      model: "test-v",
      host: {
        devices: () => [hostDevice],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        call: async <M extends RpcMethod>(_d: string, method: M, params: RpcParams<M>, timeoutMs?: number): Promise<RpcResult<M>> => {
          rpcLog.push({ method, params: params as unknown as Record<string, unknown>, timeoutMs });
          if (method === "browser.act") {
            const p = params as unknown as RpcParams<"browser.act">;
            if (p.op === "click") {
              return { ok: false, spaceId: "ai-1", page: "p1", ownership: "agentHandoff", handoffReason: "需要密码登录" } as RpcResult<M>;
            }
            if (p.op === "visual_tags") {
              return {
                ok: true,
                spaceId: "ai-1",
                page: "p1",
                ownership: "agentWorking",
                visualTags: [{ id: 1, x: 200, y: 300, width: 140, height: 40, cx: 270, cy: 320 }],
                screenshotBase64: "QlJPV1NFUl9WSVNVQUxfVEFHX1BORw==",
                visualDiff: { changed: true, relevant: true, bodyChanged: true, targetChanged: false, changedRatio: 0.35, digest: "d1" },
              } as RpcResult<M>;
            }
            if (p.op === "verify") {
              return {
                ok: true,
                spaceId: "ai-1",
                page: "p1",
                ownership: "agentWorking",
                verified: { satisfied: true, reason: "所有预期条件已满足" },
              } as RpcResult<M>;
            }
          }
          if (method === "browser.run") {
            return { ok: true, stdout: "ok", stderr: "", spaceId: "ai-1" } as RpcResult<M>;
          }
          if (method === "cu.act") {
            return {
              ok: true,
              sessionId: "cu-1",
              platform: "macos",
              mode: "background",
              ownership: "agentWorking",
              tool: "get_app_state",
              content: [{ type: "text", text: "App: Safari" }],
              durationMs: 50,
            } as RpcResult<M>;
          }
          throw new Error(`unexpected rpc ${method}`);
        },
      },
    });

    try {
      asst.updateSettings({ plugins: { browser: true } }, "test");
      // Turn 1: non-delegation open -> hits handoff
      asst.say("打开云游戏看看页面", { id: "v1", name: "iPhone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      assert.equal(rpcLog[0]?.params.ownerDelegatedResume, undefined);

      // Turn 2: user says "我帮你登录了" -> context-aware resume forwards ownerDelegatedResume=true to browser.act, browser.run, AND cu.act!
      asst.say("我帮你登录了", { id: "v1", name: "iPhone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      const visualTagsCall = rpcLog.find((c) => c.method === "browser.act" && c.params.op === "visual_tags");
      const runCall = rpcLog.find((c) => c.method === "browser.run");
      const cuCall = rpcLog.find((c) => c.method === "cu.act");
      assert.equal(visualTagsCall?.params.ownerDelegatedResume, true, "browser.act must receive ownerDelegatedResume=true after '我帮你登录了'");
      assert.equal(runCall?.params.ownerDelegatedResume, true, "browser.run must receive ownerDelegatedResume=true after '我帮你登录了'");
      assert.equal(cuCall?.params.ownerDelegatedResume, true, "cu.act must receive ownerDelegatedResume=true after '我帮你登录了'");
      assert.equal(cuCall?.timeoutMs, 145_000, "cu.act RPC timeout must be 145_000ms");
      assert.ok(
        seenVisionImages.some((img) => img.data === "QlJPV1NFUl9WSVNVQUxfVEFHX1BORw=="),
        "browser_act visual_tags PNG MUST be delivered as a multimodal image block to the LLM",
      );

      // Turn 3: /goal Stop-Hook blocks premature finish until verify passes!
      asst.say("/goal 完成签到", { id: "v1", name: "iPhone" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      const verifyCall = rpcLog.find((c) => c.method === "browser.act" && c.params.op === "verify");
      assert.ok(verifyCall, "/goal Stop-Hook must force verify call before allowing completion");
      assert.equal(llmCallNum, 7);
    } finally {
      asst.close();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
