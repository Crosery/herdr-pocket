import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

const SESSION = "codex:t077-history-edges";

async function loadModules() {
  installMobileTsxHooks({
    namespace: "t077-history-edges",
    stubs: {
      "react-native-reanimated":
        "export const Easing = { bezier: () => (t) => t, inOut: (f) => f, out: (f) => f, in: (f) => f, cubic: (t) => t, quad: (t) => t, linear: (t) => t }; export default {};",
      "react-native": "export const Platform = { OS: 'ios', select: (m) => m.ios ?? m.default }; export default {};",
    },
  });
  const [choices, chatFold, projection, slashGlyph] = await Promise.all([
    import("../src/lib/choices.ts"),
    import("../src/lib/chatFold.ts"),
    import("../src/lib/mobileChatFoldProjection.ts"),
    import("../src/lib/mobileSlashGlyph.ts"),
  ]);
  return { choices, chatFold, projection, slashGlyph };
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "host-demo/hc:t1",
    deviceId: "host-demo",
    source: "hc",
    localId: "t1",
    harness: "claude",
    status: "blocked",
    statusSince: 1_790_000_000_000,
    updatedAt: 1_790_000_000_000,
    isShell: false,
    sessionKey: SESSION,
    ...overrides,
  };
}

function makeAsyncQuestionCall(id: string, callId: string, question: string, options: string[], ts: number, pos: string): ConvEvent {
  return {
    id,
    session: SESSION,
    ts,
    pos,
    kind: "tool_call",
    call_id: callId,
    name: "request_user_input_async",
    input: {
      questions: [
        {
          id: callId,
          header: "偏好确认",
          question,
          options: options.map((label) => ({ label, description: `${label}说明` })),
        },
      ],
    },
  };
}

function makeSyncQuestionCall(id: string, callId: string, question: string, options: string[], ts: number, pos: string): ConvEvent {
  return {
    id,
    session: SESSION,
    ts,
    pos,
    kind: "tool_call",
    call_id: callId,
    name: "AskUserQuestion",
    input: {
      questions: [
        {
          id: callId,
          header: "同步提问",
          question,
          options: options.map((label) => ({ label })),
        },
      ],
    },
  };
}

describe("t077 mobile history edges, permission/auth gate preemption & pagination safety", async () => {
  const { choices, chatFold, projection, slashGlyph } = await loadModules();
  const { buildMobileAskState, findOpenMobileQuestionToolCall } = choices;
  const { foldEvents, mergeEvents, combineOlderAndLiveEvents, resolveMobileOlderPageNext } = chatFold;
  const { KEEP_EVENTS, advancesConvEvent, getTrimmedLiveDroppedWatermark } = projection;
  const { mobileSlashGlyph } = slashGlyph;

  test("1. P0 gate preemption: live permission & auth gates NEVER get replaced by stale pending async questions", () => {
    const baseTs = 1_790_000_000_000;
    const pendingAsyncEvents: ConvEvent[] = [
      makeAsyncQuestionCall(
        "async-theme-call",
        "call_theme_old",
        "希望使用哪种界面？",
        ["切换到深色主题", "保持浅色主题"],
        baseTs,
        "10",
      ),
    ];

    for (const gateKind of ["permission", "auth"] as const) {
      const promptText = gateKind === "permission" ? "允许打开预览文件吗？" : "需要登录授权以继续执行";
      const agent = makeAgent({
        status: "blocked",
        interaction: {
          source: "terminal",
          kind: gateKind,
          prompt: promptText,
          choices: [
            { key: "1", label: "允许", selected: true },
            { key: "2", label: "拒绝", selected: false },
          ],
        },
      });

      const state = buildMobileAskState({
        agent,
        liveChoices: [],
        tailLines: [],
        events: pendingAsyncEvents,
      });

      assert.ok(state, `${gateKind} gate must render an ask state`);
      assert.equal(state.interactionKind, gateKind, `${gateKind} gate kind must be preserved`);
      assert.equal(state.question, promptText, `${gateKind} prompt must never be overwritten by historical async question`);
      assert.equal(state.callId, undefined, `${gateKind} gate must not inherit historical async callId`);
      assert.equal(state.terminalMenuSynced, true, `${gateKind} gate must stay synced to terminal choices`);
      assert.equal(state.asyncMessageReply, undefined, `${gateKind} gate must not downgrade to async chat reply`);
      assert.deepEqual(
        state.entries.map((e) => e.title),
        ["允许", "拒绝"],
        `${gateKind} choice labels must match the real gate, never stale theme options`,
      );
    }

    // Once permission/auth gate clears, the still-open async question can safely resume display.
    const clearedAgent = makeAgent({ status: "blocked", interaction: undefined });
    const resumed = buildMobileAskState({
      agent: clearedAgent,
      liveChoices: [],
      tailLines: [],
      events: pendingAsyncEvents,
    });
    assert.ok(resumed);
    assert.equal(resumed.question, "希望使用哪种界面？");
    assert.equal(resumed.asyncMessageReply, true);
    assert.equal(resumed.callId, "call_theme_old");
    assert.deepEqual(
      resumed.entries.map((e) => e.title),
      ["切换到深色主题", "保持浅色主题"],
    );
  });

  test("2. findOpenMobileQuestionToolCall handles partial receipts, interleaved calls, reused IDs, and sync turn_end", () => {
    const baseTs = 1_790_000_010_000;

    // 2a. partial tool_result must NOT settle an open async question
    const partialStream: ConvEvent[] = [
      makeAsyncQuestionCall("c1", "q1", "确认发布版本？", ["立即发布", "暂缓"], baseTs, "1"),
      {
        id: "r1-partial",
        session: SESSION,
        ts: baseTs + 100,
        pos: "2",
        kind: "tool_result",
        call_id: "q1",
        name: "request_user_input_async",
        output: "waiting for user",
        is_error: false,
        partial: true,
      },
    ];
    assert.equal(findOpenMobileQuestionToolCall(partialStream)?.callId, "q1");

    const settledStream: ConvEvent[] = [
      ...partialStream,
      {
        id: "r1-final",
        session: SESSION,
        ts: baseTs + 200,
        pos: "3",
        kind: "tool_result",
        call_id: "q1",
        name: "request_user_input_async",
        output: '{"answers":{"q1":"立即发布"}}',
        is_error: false,
        partial: false,
      },
    ];
    assert.equal(findOpenMobileQuestionToolCall(settledStream), null);

    // 2b. interleaved: answering q1 must NOT close newer q2
    const interleaved: ConvEvent[] = [
      makeAsyncQuestionCall("ic1", "q1", "第一题？", ["A", "B"], baseTs, "10"),
      makeAsyncQuestionCall("ic2", "q2", "第二题？", ["C", "D"], baseTs + 10, "11"),
      {
        id: "ir1",
        session: SESSION,
        ts: baseTs + 20,
        pos: "12",
        kind: "tool_result",
        call_id: "q1",
        name: "request_user_input_async",
        output: '{"answers":{"q1":"A"}}',
        is_error: false,
      },
    ];
    const openAfterQ1 = findOpenMobileQuestionToolCall(interleaved);
    assert.equal(openAfterQ1?.callId, "q2");
    assert.equal(openAfterQ1?.questions[0]?.question, "第二题？");

    // 2c. reused call_id across turns: Turn 1 result must NOT poison Turn 2 call
    const reused: ConvEvent[] = [
      makeAsyncQuestionCall("rc1", "q_reuse", "旧问题？", ["甲", "乙"], baseTs, "20"),
      {
        id: "rr1",
        session: SESSION,
        ts: baseTs + 10,
        pos: "21",
        kind: "tool_result",
        call_id: "q_reuse",
        name: "request_user_input_async",
        output: '{"answers":{"q_reuse":"甲"}}',
        is_error: false,
      },
      { id: "te1", session: SESSION, ts: baseTs + 20, pos: "22", kind: "turn_end" },
      makeAsyncQuestionCall("rc2", "q_reuse", "新问题？", ["丙", "丁"], baseTs + 30, "23"),
    ];
    const openReused = findOpenMobileQuestionToolCall(reused);
    assert.equal(openReused?.callId, "q_reuse");
    assert.equal(openReused?.questions[0]?.question, "新问题？");

    // 2d. sync question closes on turn_end, whereas async question survives turn_end until answered
    const syncEnded: ConvEvent[] = [
      makeSyncQuestionCall("sc1", "sync_q1", "同步选择？", ["是", "否"], baseTs, "30"),
      { id: "te2", session: SESSION, ts: baseTs + 10, pos: "31", kind: "turn_end" },
    ];
    assert.equal(findOpenMobileQuestionToolCall(syncEnded), null);

    const asyncAcrossTurnEnd: ConvEvent[] = [
      makeAsyncQuestionCall("ac1", "async_q1", "异步选择？", ["是", "否"], baseTs, "40"),
      { id: "te3", session: SESSION, ts: baseTs + 10, pos: "41", kind: "turn_end" },
    ];
    assert.equal(findOpenMobileQuestionToolCall(asyncAcrossTurnEnd)?.callId, "async_q1");
  });

  test("3. live buffer overflow > KEEP_EVENTS trims head cleanly without tearing middle gaps in combineOlderAndLiveEvents", () => {
    const baseTs = 1_790_000_100_000;
    const makeSeq = (start: number, count: number): ConvEvent[] =>
      Array.from({ length: count }, (_, idx) => {
        const n = start + idx;
        return {
          id: `ev-${n}`,
          session: SESSION,
          ts: baseTs + n * 10,
          pos: String(n),
          kind: n % 2 === 0 ? "user_message" : "assistant_message",
          text: `turn-${n}`,
        };
      });

    const older = makeSeq(1, 180);
    let live = makeSeq(181, KEEP_EVENTS - 20);
    // Contiguous older + live merges cleanly before overflow.
    const beforeOverflow = combineOlderAndLiveEvents(older, live);
    assert.equal(beforeOverflow.length, older.length + live.length);
    assert.equal(beforeOverflow[0]?.pos, "1");
    assert.equal(beforeOverflow.at(-1)?.pos, String(180 + KEEP_EVENTS - 20));

    // Push live past KEEP_EVENTS (+21 then +60) so head entries around 181..220 are evicted.
    live = mergeEvents(live, makeSeq(181 + KEEP_EVENTS - 20, 21));
    assert.equal(live.length, KEEP_EVENTS);
    assert.ok(getTrimmedLiveDroppedWatermark(live), "evicted live head must record dropped watermark");

    const combined4001 = combineOlderAndLiveEvents(older, live);
    assert.equal(combined4001, live, "disconnected older slice before evicted watermark must be dropped rather than creating a gap");
    for (let i = 1; i < combined4001.length; i += 1) {
      assert.equal(Number(combined4001[i]!.pos), Number(combined4001[i - 1]!.pos) + 1, "merged events must remain contiguous");
    }

    live = mergeEvents(live, makeSeq(181 + KEEP_EVENTS + 1, 39));
    assert.equal(live.length, KEEP_EVENTS);
    const combined4040 = combineOlderAndLiveEvents(older, live);
    assert.equal(combined4040, live);
    for (let i = 1; i < combined4040.length; i += 1) {
      assert.equal(Number(combined4040[i]!.pos), Number(combined4040[i - 1]!.pos) + 1);
    }

    // Verify advancesConvEvent protects explicit partial:false while preserving legacy tail partial updates.
    const explicitFinal: ConvEvent = {
      id: "fin-1",
      session: SESSION,
      ts: baseTs,
      pos: "10",
      kind: "assistant_message",
      text: "完整结论",
      partial: false,
    };
    const latePartial: ConvEvent = { ...explicitFinal, text: "完整", partial: true, pos: "11", ts: baseTs + 5 };
    assert.equal(advancesConvEvent(explicitFinal, latePartial), false);
    const untaggedTail: ConvEvent = {
      id: "tail-1",
      session: SESSION,
      ts: baseTs,
      pos: "12",
      kind: "assistant_message",
      text: "msg-1",
    };
    const streamingRewrite: ConvEvent = { ...untaggedTail, text: "streamed chunk 1", partial: true };
    assert.equal(advancesConvEvent(untaggedTail, streamingRewrite), true);
  });

  test("4. resolveMobileOlderPageNext skips filtered-empty noise pages only when allowFilteredEmpty is set", () => {
    // Legacy default contract: 0 events returns null
    assert.equal(
      resolveMobileOlderPageNext({
        more: true,
        nextBefore: "240",
        beforeCursor: "300",
        eventCount: 0,
        fallbackPos: null,
      }),
      null,
    );
    // Opt-in noise-page skipping advances cleanly when cursor moves
    assert.equal(
      resolveMobileOlderPageNext({
        more: true,
        nextBefore: "240",
        beforeCursor: "300",
        eventCount: 0,
        fallbackPos: null,
        allowFilteredEmpty: true,
      }),
      "240",
    );
    // Guardrails still stop non-advancing cursor or more=false
    assert.equal(
      resolveMobileOlderPageNext({
        more: true,
        nextBefore: "300",
        beforeCursor: "300",
        eventCount: 0,
        allowFilteredEmpty: true,
      }),
      null,
    );
    assert.equal(
      resolveMobileOlderPageNext({
        more: false,
        nextBefore: "240",
        beforeCursor: "300",
        eventCount: 0,
        allowFilteredEmpty: true,
      }),
      null,
    );
  });

  test("5. cross-page command_result coalescing & distinct numbered image attachment preservation", () => {
    const baseTs = 1_790_000_200_000;
    // 5a. stdout & stderr split across page boundary must coalesce without duplicate generic card
    for (const isStderr of [false, true]) {
      const tag = isStderr ? "local-command-stderr" : "local-command-stdout";
      const subtype = isStderr ? "command_error" : "command_output";
      const genericSummary = isStderr ? "命令失败" : "命令输出";
      const body = isStderr ? "status check failed: timeout" : "All 3 workers healthy";
      const events: ConvEvent[] = [
        {
          id: `cmd-out-generic-${tag}`,
          session: SESSION,
          ts: baseTs + 50,
          pos: "101",
          kind: "system",
          subtype,
          summary: genericSummary,
          text: `<${tag}>${body}</${tag}>`,
        },
        {
          id: `cmd-out-specific-${tag}`,
          session: SESSION,
          ts: baseTs + 100,
          pos: "102",
          kind: "system",
          subtype,
          summary: "/status",
          text: body,
        },
      ];
      const rows = foldEvents(events, "standard");
      const cmdRows = rows.filter((r) => r.type === "command_result");
      assert.equal(cmdRows.length, 1, `${tag} must coalesce into a single command_result card`);
      assert.equal(cmdRows[0]?.command, "/status", `${tag} must upgrade generic label to specific command title`);
      assert.equal(cmdRows[0]?.isError, isStderr);
    }

    // 5b. Two numbered image attachments [Image #1] and [Image #2] must NEVER merge into one
    const twoImages: ConvEvent[] = [
      {
        id: "img-1",
        session: SESSION,
        ts: baseTs + 1000,
        pos: "200",
        kind: "user_message",
        text: "[Image #1]",
      },
      {
        id: "img-2",
        session: SESSION,
        ts: baseTs + 1050,
        pos: "201",
        kind: "user_message",
        text: "[Image #2]",
      },
    ];
    const twoImageRows = foldEvents(twoImages, "standard").filter((r) => r.type === "user");
    assert.equal(twoImageRows.length, 2, "distinct [Image #1] and [Image #2] must remain 2 user entries");

    // Meanwhile, [Image #1] paired with its resolved local path echo still coalesces cleanly.
    const resolvedEcho: ConvEvent[] = [
      {
        id: "img-ph",
        session: SESSION,
        ts: baseTs + 2000,
        pos: "210",
        kind: "user_message",
        text: "帮我看这张截图\n[Image #1]",
      },
      {
        id: "img-path",
        session: SESSION,
        ts: baseTs + 2100,
        pos: "211",
        kind: "user_message",
        text: "帮我看这张截图\n/workspace/demo/shot-1.png",
      },
    ];
    const echoRows = foldEvents(resolvedEcho, "standard").filter((r) => r.type === "user");
    assert.equal(echoRows.length, 1, "placeholder image paired with resolved path echo should coalesce into 1 entry");
  });

  test("6. extracted mobileSlashGlyph maps known and custom slash command kinds cleanly", () => {
    assert.equal(mobileSlashGlyph("status"), "pulse");
    assert.equal(mobileSlashGlyph("shield"), "shield-check-outline");
    assert.equal(mobileSlashGlyph("auth"), "account-check-outline");
    assert.equal(mobileSlashGlyph("custom"), "tune-variant");
  });
});
