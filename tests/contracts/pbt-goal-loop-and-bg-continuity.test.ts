import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Device } from "@herdr-pocket/protocol";
import { Assistant, hasRecentAssistantBrowserHandoff, type AssistantHost } from "../../apps/relay/src/assistant/assistant.ts";
import { Sealer } from "../../apps/relay/src/assistant/configstore.ts";
import {
  DEFAULT_MAX_OLD_SNAPSHOT_CHARS,
  DEFAULT_MAX_RETAINED_IMAGES,
  GOAL_MAX_STOP_HOOK_INTERVENTIONS,
  compactLongHorizonMessages,
  createGoalLedger,
  detectToolOscillation,
  evaluateStopHookGate,
  recordGoalCheckpoint,
  type GoalLedger,
} from "../../apps/relay/src/assistant/goalLoop.ts";
import { makeLlm, type ContentBlock, type Llm, type LlmTarget, type Msg, type ToolDef } from "../../apps/relay/src/assistant/llm.ts";
import { DEFAULT_PLUGINS, executePluginTool } from "../../apps/relay/src/assistant/plugins.ts";
import { Store } from "../../apps/relay/src/store.ts";
import { assertModel, assertProperty, gen, type ModelCommand } from "../_pbt.ts";

describe("PBT Relay Assistant Goal Loop, Compaction, Background Continuity & Protocol Hardening (INV-01..INV-03)", () => {
  test("INV-01: GoalLedger stateful model enforces sticky handoff (CE-01), no-bluff, bounded stop-hook termination, and non-browser completion (Bug #4)", () => {
    interface GoalModel {
      handoffSticky: boolean;
      oscillating: boolean;
      round: number;
      criteriaCount: number;
    }

    type GoalCmd = ModelCommand<GoalModel, GoalLedger, unknown>;

    const cmdGen = gen.oneOf<GoalCmd>(
      // 1. Trigger handoff pause
      gen.constantFrom("需要密码登录", "请完成验证码", "扫码授权").map((reason) => ({
        name: "handoff_block",
        payload: reason,
        run(m, sut) {
          m.round += 1;
          m.handoffSticky = true;
          recordGoalCheckpoint(sut, {
            round: m.round,
            tool: "browser_act",
            summary: reason,
            ok: false,
            handoffBlocked: true,
            handoffReason: reason,
          });
        },
      })),
      // 2. Unrelated read-only ok=true tool checkpoint MUST NEVER clear sticky handoff (CE-01!)
      gen.constantFrom("list_devices", "read_agent", "recall_memories", "list_agents").map((tool) => ({
        name: "unrelated_readonly_ok",
        payload: tool,
        run(m, sut) {
          m.round += 1;
          recordGoalCheckpoint(sut, {
            round: m.round,
            tool,
            summary: `ok from ${tool}`,
            ok: true,
          });
        },
      })),
      // 3. Read-only browser_act with visualEffect="unknown" MUST NEVER clear sticky handoff (CE-01!)
      gen.constant<GoalCmd>({
        name: "browser_readonly_unknown",
        payload: "snapshot",
        run(m, sut) {
          m.round += 1;
          recordGoalCheckpoint(sut, {
            round: m.round,
            tool: "browser_act",
            summary: "read snapshot",
            ok: true,
            visualEffect: "unknown",
          });
        },
      }),
      // 4. Explicit handoff resolution or browser visual progress clears sticky handoff
      gen.bool(0.5).map((explicitFlag) => ({
        name: "resolve_handoff",
        payload: { explicitFlag },
        run(m, sut) {
          m.round += 1;
          m.handoffSticky = false;
          recordGoalCheckpoint(sut, {
            round: m.round,
            tool: "browser_act",
            summary: "resumed browser",
            ok: true,
            ...(explicitFlag ? { handoffResolved: true } : { visualEffect: "changed" }),
          });
        },
      })),
      // 5. Visual no_visible_effect followed later by verify pass (stale no_visible_effect cleared)
      gen.constant<GoalCmd>({
        name: "no_visible_effect",
        payload: null,
        run(m, sut) {
          m.round += 1;
          recordGoalCheckpoint(sut, {
            round: m.round,
            tool: "browser_act",
            summary: "click unchanged",
            ok: true,
            visualEffect: "no_visible_effect",
          });
        },
      }),
      // 6. Incremental single-criterion verify (`satisfyNextOnly: true`)
      gen.constant<GoalCmd>({
        name: "verify_next_criterion",
        payload: null,
        run(m, sut) {
          m.round += 1;
          m.handoffSticky = false;
          recordGoalCheckpoint(sut, {
            round: m.round,
            tool: "browser_act",
            summary: "verified one criterion",
            ok: true,
            verifiedSatisfied: true,
            satisfyNextOnly: true,
          });
        },
      }),
      // 7. Bluff stop attempt: MUST NEVER complete with phase="completed"
      gen.constantFrom("我就从这个新窗口接着肝。", "接下来我去点按钮。", "我马上点确认。").map((bluff) => ({
        name: "attempt_bluff_stop",
        payload: bluff,
        run(_m, sut) {
          const verdict = evaluateStopHookGate(sut, bluff);
          assert.notEqual(verdict.nextPhase, "completed", `future-promise bluff must NEVER complete: ${bluff}`);
          if (verdict.allowStop) {
            assert.ok(verdict.nextPhase === "resting" || verdict.nextPhase === "blocked");
          }
        },
      })),
      // 8. Normal stop attempt
      gen.constant<GoalCmd>({
        name: "attempt_normal_stop",
        payload: null,
        run(m, sut) {
          const verdict = evaluateStopHookGate(sut, "已完成当前步骤。");
          if (m.handoffSticky && !m.oscillating) {
            assert.equal(verdict.allowStop, true);
            assert.equal(verdict.nextPhase, "resting");
          }
        },
      }),
    );

    assertModel(cmdGen, {
      name: "INV-01-goal-ledger-model",
      seed: 2001,
      runs: 140,
      minCommands: 6,
      maxCommands: 24,
      setup: () => ({
        model: { handoffSticky: false, oscillating: false, round: 0, criteriaCount: 2 },
        sut: createGoalLedger("完成两项验证目标", ["条件1", "条件2"]),
      }),
      invariant: (m, sut) => {
        assert.equal(sut.handoffPending, m.handoffSticky, `handoffPending drift: sut=${sut.handoffPending} model=${m.handoffSticky}`);
        if (m.handoffSticky && !m.oscillating) {
          assert.equal(sut.phase, "resting", "sticky handoff must keep phase === resting");
        }
        assert.ok(
          sut.stopHookBlocks <= GOAL_MAX_STOP_HOOK_INTERVENTIONS,
          `stopHookBlocks exceeded limit: ${sut.stopHookBlocks}`,
        );
      },
      classify: (cmds) => {
        const names = new Set(cmds.map((c) => c.name));
        const tags: string[] = [];
        if (names.has("handoff_block") && names.has("unrelated_readonly_ok")) tags.push("sticky_handoff_tested");
        if (names.has("attempt_bluff_stop")) tags.push("bluff_tested");
        if (names.has("verify_next_criterion")) tags.push("incremental_verify");
        return tags;
      },
      coverage: { sticky_handoff_tested: 35, bluff_tested: 40, incremental_verify: 40 },
    });

    // Direct regression checks for Bug #4:
    // (a) Stale no_visible_effect cleared by verifiedSatisfied=true (even when visualEffect is omitted/"unknown")
    const staleLedger = createGoalLedger("核验页面状态", ["单条验收项"]);
    recordGoalCheckpoint(staleLedger, { round: 1, tool: "browser_act", summary: "click", ok: true, visualEffect: "no_visible_effect" });
    assert.equal(staleLedger.lastVisualEffect, "no_visible_effect");
    recordGoalCheckpoint(staleLedger, { round: 2, tool: "browser_act", summary: "verify ok", ok: true, verifiedSatisfied: true });
    assert.notEqual(staleLedger.lastVisualEffect, "no_visible_effect");
    const vCleared = evaluateStopHookGate(staleLedger, "核验通过");
    assert.equal(vCleared.allowStop, true);
    assert.equal(vCleared.nextPhase, "completed");

    // (b) Multi-criteria satisfyNextOnly marks ONLY 1 criterion per verify, never over-completing
    const multiLedger = createGoalLedger("双条件任务", ["条件A", "条件B"]);
    recordGoalCheckpoint(multiLedger, { round: 1, tool: "browser_act", summary: "verify A", ok: true, verifiedSatisfied: true, satisfyNextOnly: true });
    assert.equal(multiLedger.criteria[0]!.done, true);
    assert.equal(multiLedger.criteria[1]!.done, false);
    const vPartial = evaluateStopHookGate(multiLedger, "做完了", { verifiedSatisfied: true });
    assert.equal(vPartial.allowStop, false);
    recordGoalCheckpoint(multiLedger, { round: 2, tool: "browser_act", summary: "verify B", ok: true, verifiedSatisfied: true, satisfyNextOnly: true });
    const vFull = evaluateStopHookGate(multiLedger, "两项都完成了", { verifiedSatisfied: true });
    assert.equal(vFull.allowStop, true);
    assert.equal(vFull.nextPhase, "completed");

    // (c) Non-browser tool goal completes cleanly without burning 4 stop-hook retries
    const nonBrowserLedger = createGoalLedger("检查所有在线设备");
    recordGoalCheckpoint(nonBrowserLedger, { round: 1, tool: "list_devices", summary: "MacBook online", ok: true });
    const vNonBrowser = evaluateStopHookGate(nonBrowserLedger, "已检查完毕，MacBook 在线。");
    assert.equal(vNonBrowser.allowStop, true);
    assert.equal(vNonBrowser.nextPhase, "completed");
    assert.equal(nonBrowserLedger.stopHookBlocks, 0);
  });

  test("INV-02: detectToolOscillation strict cycle mode & compactLongHorizonMessages NaN-safety + strict idempotence (CE-02a/b)", () => {
    // 1. Oscillation properties
    assertProperty(
      gen.record({
        a: gen.constantFrom("act:A#1", "act:A#2", "scroll:1"),
        b: gen.constantFrom("act:B#1", "act:B#2", "scroll:2"),
        c: gen.constantFrom("act:C#1", "act:C#2", "scroll:3"),
      }),
      ({ a, b, c }) => {
        // 3 identical always trips
        const id3 = detectToolOscillation([a, a, a], { requireFullCycle: true });
        assert.equal(id3.oscillating, true);
        assert.equal(id3.kind, "identical_streak");

        // 3-step A-B-A does NOT false-trip when requireFullCycle=true
        const aba = detectToolOscillation([a, b, a], { requireFullCycle: true });
        assert.equal(aba.oscillating, false);

        // Full 2-cycle A-B-A-B ALWAYS trips
        const abab = detectToolOscillation([a, b, a, b], { requireFullCycle: true });
        assert.equal(abab.oscillating, true);
        assert.equal(abab.kind, "periodic_loop");
        assert.equal(abab.period, 2);
        assert.equal(abab.streak, 4);

        // Full 2-cycle A-B-C-A-B-C ALWAYS trips
        const abcabc = detectToolOscillation([a, b, c, a, b, c], { requireFullCycle: true });
        assert.equal(abcabc.oscillating, true);
        assert.equal(abcabc.kind, "periodic_loop");
        assert.equal(abcabc.period, 3);
      },
      { name: "INV-02a-oscillation-full-cycle", seed: 2002, runs: 80 },
    );

    // 2. Context compaction: NaN/Infinity/negative safety + strict idempotence (CE-02a/b)
    assertProperty(
      gen.record({
        turns: gen.int(1, 10),
        maxRetainedImages: gen.adversarialNumber(-5, 8),
        maxOldSnapshotChars: gen.adversarialNumber(-50, 1200),
        bodyLen: gen.int(100, 1800),
      }),
      ({ turns, maxRetainedImages, maxOldSnapshotChars, bodyLen }) => {
        const msgs: Msg[] = [{ role: "user", content: "/goal test compaction" }];
        for (let i = 0; i < turns; i += 1) {
          msgs.push({
            role: "assistant",
            content: [{ type: "tool_use", id: `t${i}`, name: "browser_act", input: { op: "snapshot" } }],
          });
          msgs.push({
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: `t${i}`,
                content: `spaceId=ai-1 page=p1\nurl=https://example.test/${i}\n${"x".repeat(bodyLen)}`,
              },
              { type: "image", mimeType: "image/png", data: `IMG_${i}` },
            ],
          });
        }

        const expectedCap =
          typeof maxRetainedImages === "number" && Number.isFinite(maxRetainedImages)
            ? Math.max(0, Math.floor(maxRetainedImages))
            : DEFAULT_MAX_RETAINED_IMAGES;
        const expectedSnapCap =
          typeof maxOldSnapshotChars === "number" && Number.isFinite(maxOldSnapshotChars)
            ? Math.max(80, Math.floor(maxOldSnapshotChars))
            : DEFAULT_MAX_OLD_SNAPSHOT_CHARS;

        const first = compactLongHorizonMessages(msgs, maxRetainedImages, maxOldSnapshotChars);
        assert.equal(first.retainedImages, Math.min(turns, expectedCap));
        assert.equal(first.compactedImages + first.retainedImages, turns);

        // Every compacted snapshot is bounded <= expectedSnapCap
        for (let mi = 0; mi < first.messages.length; mi += 1) {
          const m = first.messages[mi]!;
          if (!Array.isArray(m.content)) continue;
          for (const b of m.content) {
            if (b.type === "tool_result" && b.content.includes("[compacted earlier snapshot")) {
              assert.ok(
                b.content.length <= expectedSnapCap,
                `compacted snapshot length ${b.content.length} exceeded bound ${expectedSnapCap}`,
              );
            }
          }
        }

        // Strict idempotence: compact(compact(m)) performs ZERO additional compactions and preserves messages verbatim
        const second = compactLongHorizonMessages(first.messages, maxRetainedImages, maxOldSnapshotChars);
        assert.equal(second.compactedImages, 0);
        assert.equal(second.compactedSnapshots, 0);
        assert.deepEqual(second.messages, first.messages);
      },
      {
        name: "INV-02b-compaction-nan-and-idempotence",
        seed: 2003,
        runs: 140,
        examples: [
          { turns: 6, maxRetainedImages: NaN, maxOldSnapshotChars: NaN, bodyLen: 1200 },
          { turns: 6, maxRetainedImages: Infinity, maxOldSnapshotChars: 20, bodyLen: 900 },
          { turns: 6, maxRetainedImages: -3, maxOldSnapshotChars: -100, bodyLen: 500 },
        ],
        classify: ({ maxRetainedImages, maxOldSnapshotChars }) =>
          !Number.isFinite(maxRetainedImages) || !Number.isFinite(maxOldSnapshotChars) ? "non_finite" : "finite",
        coverage: { non_finite: 8, finite: 40 },
      },
    );
  });

  test("INV-03a: Assistant end-to-end fixes — CE-03 phase honesty, Bug #1/#10 memory isolation, Bug #3 abort & ACP bypass, Bug #5 scroll SHA-256, Bug #6 heartbeat/isolation, Bug #7 maxRounds=1, Bug #8 Feishu bg routing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-pbt-asst-"));
    const dbPath = join(dir, "relay.db");
    const store = new Store(dbPath);
    const sealer = new Sealer(`${dbPath}.key`);
    const mesh = store.memoryMesh(sealer);

    try {
      // Seed a durableFallback memory (non-core, non-agent_turn) to verify Bug #10 utilization tracking!
      mesh.create(
        {
          fact: "平时用深烘焙耶加雪菲手冲豆",
          category: "日常",
          temporalKind: "episodic",
          authority: "assistant",
          sources: [{ kind: "chat", at: Date.now() }],
        },
        { skipAutoLinks: true },
      );

      // Bug #6: Background-goal heartbeat message MUST NOT mask foreground handoff
      assert.equal(
        hasRecentAssistantBrowserHandoff([
          { role: "user", text: "打开页面" },
          { role: "assistant", text: "页面需要登录，请先完成登录再交还 AI。", steps: ["等待用户接管浏览器"] },
          { role: "assistant", text: "后台任务 `goal_g1` 进展（第 4/48 轮）：浏览器 click" },
          { role: "user", text: "我帮你登录了" },
        ]),
        true,
      );

      const events: Array<{ kind: string; msg: string; data?: Record<string, unknown> }> = [];
      const hostDevice: Device = { id: "d1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: Date.now() };
      let mode: "handoff_bg" | "scroll3" | "abort_seq" | "feishu_bg" | "fallback_mem" = "fallback_mem";
      let seqToolCalls = 0;
      let releaseFirstSeqTool: (() => void) | null = null;
      let scrollCallIdx = 0;
      let scrollRoundCount = 0;
      let handoffBgCalls = 0;
      let capturedResumeFlags: Array<boolean | undefined> = [];

      const llm: Llm = async (req) => {
        if (mode === "fallback_mem") {
          return {
            model: "test",
            stopReason: "end_turn",
            content: [{ type: "text", text: "好的，记得你喜欢深烘焙耶加雪菲手冲豆。" }],
          };
        }
        if (mode === "handoff_bg") {
          handoffBgCalls += 1;
          if (handoffBgCalls === 1) {
            return {
              model: "test",
              stopReason: "tool_use",
              content: [{ type: "tool_use", id: "h1", name: "browser_act", input: { op: "click", target: "@e1" } }],
            };
          }
          return {
            model: "test",
            stopReason: "end_turn",
            content: [{ type: "text", text: "页面需要扫码登录，等你完成后告诉我。" }],
          };
        }
        if (mode === "scroll3") {
          scrollRoundCount += 1;
          if (scrollRoundCount <= 3) {
            // Check no false stagnation warning injected on rounds 2..3
            const lastMsg = req.messages.at(-1);
            const lastText = Array.isArray(lastMsg?.content)
              ? lastMsg.content.filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text").map((b) => b.text).join("\n")
              : String(lastMsg?.content ?? "");
            assert.doesNotMatch(lastText, /连续重复 3 次|周期性原地循环/, "3 scrolls with distinct bodies must NOT false-trip oscillation");
            return {
              model: "test",
              stopReason: "tool_use",
              content: [{ type: "tool_use", id: `sc_${scrollRoundCount}`, name: "browser_act", input: { op: "scroll", deltaY: 600 } }],
            };
          }
          return {
            model: "test",
            stopReason: "end_turn",
            content: [{ type: "text", text: "翻了 3 页都看到了不同内容。" }],
          };
        }
        if (mode === "abort_seq") {
          return {
            model: "test",
            stopReason: "tool_use",
            content: [
              { type: "tool_use", id: "s1", name: "browser_act", input: { op: "click", target: "@e1" } },
              { type: "tool_use", id: "s2", name: "browser_act", input: { op: "click", target: "@e2" } },
            ],
          };
        }
        // feishu_bg
        return {
          model: "test",
          stopReason: "end_turn",
          content: [{ type: "text", text: "后台巡检已处理完毕。" }],
        };
      };

      const host: AssistantHost = {
        devices: () => [hostDevice],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        event: (ev) => events.push({ kind: ev.kind, msg: ev.msg, data: ev.data }),
        call: async (_d, method, params) => {
          if (method === "browser.act") {
            const p = params as Record<string, unknown>;
            capturedResumeFlags.push(p.ownerDelegatedResume as boolean | undefined);
            if (mode === "handoff_bg") {
              return { ok: false, spaceId: "ai-1", page: "p1", ownership: "agentHandoff", handoffReason: "需要扫码登录" } as never;
            }
            if (mode === "scroll3") {
              scrollCallIdx += 1;
              // Identical >220-char header prefix, distinct body after offset 220!
              const longSharedHeader = `Title: Long Feed ${"H".repeat(220)}\nURL: https://example.test/feed`;
              return {
                ok: true,
                spaceId: "ai-1",
                page: "p1",
                ownership: "agentWorking",
                snapshot: `${longSharedHeader}\nUNIQUE_PAGE_BODY_${scrollCallIdx}`,
              } as never;
            }
            if (mode === "abort_seq") {
              seqToolCalls += 1;
              if (seqToolCalls === 1) {
                await new Promise<void>((r) => {
                  releaseFirstSeqTool = r;
                });
              }
              return { ok: true, spaceId: "ai-1", page: "p1", ownership: "agentWorking" } as never;
            }
          }
          return {} as never;
        },
      };

      const asst = new Assistant({ store, memoryMesh: mesh, host, llm, confirm: "never", promptEpoch: 0 });
      try {
        asst.updateSettings({ plugins: { browser: true } }, "test");

        // 1. Bug #10: durableFallback memory included in memoryContext & utilization event!
        mode = "fallback_mem";
        const memReply = await asst.askFromChannel({ channel: "飞书", text: "今天喝啥" });
        assert.match(memReply, /耶加雪菲/);
        const utilEv = events.find((e) => e.kind === "assistant.memory.utilization");
        assert.ok(utilEv, "expected assistant.memory.utilization event");
        assert.equal(utilEv.data?.injectedCount, 1, "durableFallback node must be counted in injectedCount");
        assert.equal(utilEv.data?.matchedInReplyCount, 1);

        // 2. Bug #2 / CE-03: Detached background goal hitting handoff preserves phase="resting" and NEVER claims "已完成"
        mode = "handoff_bg";
        handoffBgCalls = 0;
        asst.say("后台帮我处理页面登录检查");
        let bgId = "";
        for (let i = 0; i < 40; i += 1) {
          const goals = asst.getBackgroundGoals();
          if (goals.length > 0) {
            bgId = goals[0]!.id;
            if (goals[0]!.phase !== "active") break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.ok(bgId);
        const restingGoal = asst.getBackgroundGoals().find((g) => g.id === bgId)!;
        assert.equal(restingGoal.phase, "resting", "background goal halted by handoff MUST keep phase='resting'");
        const goalBubble = asst.state().items.filter((it) => it.role === "assistant" && (it.text ?? "").includes(bgId)).at(-1);
        assert.ok(goalBubble);
        assert.doesNotMatch(goalBubble.text, /已完成/, "resting background goal must NEVER falsely claim 已完成");
        assert.match(goalBubble.text, /暂停|协助/);

        // 3. Bug #5: 3 scrolls with identical >180-char header and different body do NOT trip oscillation
        mode = "scroll3";
        scrollCallIdx = 0;
        scrollRoundCount = 0;
        asst.say("帮我刷 3 页信息流");
        await (asst as unknown as { chain: Promise<unknown> }).chain;
        assert.equal(scrollCallIdx, 3);

        // 4. Bug #3: Aborting mid-sequential multi-tool execution prevents tool #2 from running
        mode = "abort_seq";
        seqToolCalls = 0;
        releaseFirstSeqTool = null;
        capturedResumeFlags = [];
        asst.say("后台帮我执行多步操作");
        for (let i = 0; i < 40 && !releaseFirstSeqTool; i += 1) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.ok(releaseFirstSeqTool, "first sequential tool should be in flight");
        asst.stopBackgroundGoal();
        releaseFirstSeqTool!();
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(seqToolCalls, 1, "second sequential tool MUST NOT execute after abort");

        // 5. Bug #8: Feishu askFromChannel routes background goal launch & stop identically to answer()
        mode = "abort_seq";
        seqToolCalls = 0;
        releaseFirstSeqTool = null;
        const launchMsg = await asst.askFromChannel({ channel: "飞书", senderLabel: "owner", text: "后台帮我持续巡检项目" });
        assert.match(launchMsg, /已在后台启动长程任务/);
        assert.equal(asst.getBackgroundGoals().some((g) => g.phase === "active"), true);
        const stopMsg = await asst.askFromChannel({ channel: "飞书", senderLabel: "owner", text: "停止后台任务" });
        assert.match(stopMsg, /已立即停止/);
        releaseFirstSeqTool?.();
        await new Promise((r) => setTimeout(r, 30));

        // 6. Bug #7: maxRounds=1 with promisesLookWithoutTools reply NEVER throws `results.push is not a function`
        const oneRoundRun = await (
          asst as unknown as {
            run: (
              msgs: Msg[],
              opts: { occasion: "text"; maxRounds: number },
            ) => Promise<{ text: string }>;
          }
        ).run([{ role: "user", content: "看下状态" }], { occasion: "text", maxRounds: 1 });
        assert.equal(typeof oneRoundRun.text, "string");
      } finally {
        asst.close();
      }
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("INV-03b: Bug #9 (LLM toolChoice='none' across Anthropic/Responses/Gemini, unusable tool-only rejection, SSE EOF flush) & Bug #17 (browser_net clear confirm + oversized image diagnostic)", async () => {
    const seenBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
    let mode: "anthropic" | "responses" | "gemini" | "tool_only_fallback" | "sse_eof_no_nl" = "anthropic";

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c.toString("utf8");
      });
      req.on("end", () => {
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        seenBodies.push({ path: req.url ?? "", body });
        res.writeHead(200, { "content-type": "text/event-stream" });

        if (mode === "anthropic") {
          res.write(`data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`);
          res.write(`data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "anth-ok" } })}\n\n`);
          res.end(`data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" } })}\n\n`);
          return;
        }
        if (mode === "responses") {
          res.write(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: "resp-ok" })}\n\n`);
          res.end(`data: ${JSON.stringify({ type: "response.completed" })}\n\n`);
          return;
        }
        if (mode === "gemini") {
          res.end(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: "gem-ok" }] }, finishReason: "STOP" }] })}\n\n`);
          return;
        }
        if (mode === "tool_only_fallback") {
          if (req.url?.includes("/bad/")) {
            res.end(
              `data: ${JSON.stringify({
                choices: [{ delta: { tool_calls: [{ index: 0, id: "tc1", function: { name: "list_agents", arguments: "{}" } }] }, finish_reason: "tool_calls" }],
              })}\n\n`,
            );
          } else {
            res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "fallback-text-ok" }, finish_reason: "stop" }] })}\n\n`);
          }
          return;
        }
        // sse_eof_no_nl: intentionally omit trailing newline at EOF!
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: "eof-flushed" }, finish_reason: "stop" }] })}`);
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;
    const tools: ToolDef[] = [{ name: "list_agents", description: "list", input_schema: { type: "object", properties: {} } }];
    const msgs: Msg[] = [{ role: "user", content: "汇总一下" }];

    try {
      // 1. Anthropic honors toolChoice: "none" -> tool_choice: { type: "none" }
      mode = "anthropic";
      const anthTarget: LlmTarget = { provider: "anth", protocol: "anthropic", baseUrl: `${base}/anth`, apiKey: "k", model: "claude" };
      const rAnth = await makeLlm({ targets: [anthTarget] })({ system: "s", messages: msgs, tools, toolChoice: "none" });
      assert.deepEqual(rAnth.content, [{ type: "text", text: "anth-ok" }]);
      assert.deepEqual(seenBodies.at(-1)!.body.tool_choice, { type: "none" });

      // 2. OpenAI Responses honors toolChoice: "none" -> tool_choice: "none"
      mode = "responses";
      const respTarget: LlmTarget = { provider: "resp", protocol: "openai-responses", baseUrl: `${base}/resp/v1`, apiKey: "k", model: "gpt" };
      const rResp = await makeLlm({ targets: [respTarget] })({ system: "s", messages: msgs, tools, toolChoice: "none" });
      assert.deepEqual(rResp.content, [{ type: "text", text: "resp-ok" }]);
      assert.equal(seenBodies.at(-1)!.body.tool_choice, "none");

      // 3. Gemini honors toolChoice: "none" -> toolConfig.functionCallingConfig.mode = "NONE"
      mode = "gemini";
      const gemTarget: LlmTarget = { provider: "gem", protocol: "gemini", baseUrl: `${base}/gem`, apiKey: "k", model: "gemini" };
      const rGem = await makeLlm({ targets: [gemTarget] })({ system: "s", messages: msgs, tools, toolChoice: "none" });
      assert.deepEqual(rGem.content, [{ type: "text", text: "gem-ok" }]);
      assert.deepEqual(seenBodies.at(-1)!.body.toolConfig, { functionCallingConfig: { mode: "NONE" } });

      // 4. toolChoice="none" rejects tool-call-only response as unusable and falls back to second provider
      mode = "tool_only_fallback";
      const badT: LlmTarget = { provider: "bad", protocol: "openai", baseUrl: `${base}/bad/v1`, apiKey: "k", model: "m1" };
      const goodT: LlmTarget = { provider: "good", protocol: "openai", baseUrl: `${base}/good/v1`, apiKey: "k", model: "m2" };
      const rFb = await makeLlm({ targets: [badT, goodT] })({ system: "s", messages: msgs, tools, toolChoice: "none" });
      assert.deepEqual(rFb.content, [{ type: "text", text: "fallback-text-ok" }]);

      // 5. SSE EOF without trailing newline still flushes final event
      mode = "sse_eof_no_nl";
      const rEof = await makeLlm({ targets: [goodT] })({ system: "s", messages: msgs, tools: [] });
      assert.deepEqual(rEof.content, [{ type: "text", text: "eof-flushed" }]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }

    // Bug #17: browser_net(action="clear") requires confirmation & oversized screenshot emits diagnostic note
    let hostCalls = 0;
    const clearBlocked = await executePluginTool(
      "browser_net",
      { action: "clear" },
      {
        plugins: { ...DEFAULT_PLUGINS, browser: true },
        webhooks: [],
        resolveDevice: () => "d1",
        deviceName: () => "Mac",
        callHost: async () => {
          hostCalls += 1;
          return { ok: true } as never;
        },
        requireConfirm: (_key, summary, confirmed) => (confirmed ? null : `NEED_CONFIRM:${summary}`),
      },
    );
    assert.ok(clearBlocked);
    assert.match(clearBlocked.out, /^NEED_CONFIRM:/);
    assert.equal(hostCalls, 0, "browser_net clear must NOT invoke hostd before confirmation");

    const hugeShot = await executePluginTool(
      "browser_act",
      { op: "screenshot", spaceId: "ai-1" },
      {
        plugins: { ...DEFAULT_PLUGINS, browser: true },
        webhooks: [],
        resolveDevice: () => "d1",
        deviceName: () => "Mac",
        callHost: async () =>
          ({
            ok: true,
            spaceId: "ai-1",
            page: "p1",
            ownership: "agentWorking",
            screenshotBase64: "A".repeat(1_500_005),
          }) as never,
        requireConfirm: () => null,
      },
    );
    assert.ok(hugeShot);
    assert.equal(hugeShot.images, undefined);
    assert.match(hugeShot.out, /截图超出体积上限未附带/);
  });
});
