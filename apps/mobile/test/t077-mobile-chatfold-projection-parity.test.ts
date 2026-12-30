import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ChatDisplayMode, ConvEvent } from "@herdr-pocket/protocol";
import type { MobileIncrementalFoldCache, Row } from "../src/lib/chatFold";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

const SESSION = "codex:t077-chatfold-parity";
const MODES: readonly ChatDisplayMode[] = ["compact", "standard", "expanded"];
const MD_BODY = "**阶段进展**\n\n已完成核查并继续执行下一步。";

async function loadModules() {
  installMobileTsxHooks({
    namespace: "t077-chatfold-parity",
    stubs: {
      "react-native-reanimated":
        "export const Easing = { bezier: () => (t) => t, inOut: (f) => f, out: (f) => f, in: (f) => f, cubic: (t) => t, quad: (t) => t, linear: (t) => t }; export default {};",
      "react-native": "export const Platform = { OS: 'ios', select: (m) => m.ios ?? m.default }; export default {};",
    },
  });
  const [chatFold, projection, choices, toolHelpers, tokens] = await Promise.all([
    import("../src/lib/chatFold.ts"),
    import("../src/lib/mobileChatFoldProjection.ts"),
    import("../src/lib/choices.ts"),
    import("../src/lib/mobileChatToolHelpers.ts"),
    import("../src/theme/tokens.ts"),
  ]);
  return { chatFold, projection, choices, toolHelpers, tokens };
}

function visibleAssistantTexts(rows: readonly Row[]): string[] {
  return rows.filter((r): r is Extract<Row, { type: "assistant" }> => r.type === "assistant").map((r) => r.text);
}

function countTools(rows: readonly Row[]): number {
  return rows.reduce((sum, r) => sum + (r.type === "tool" ? 1 : r.type === "tools" ? r.items.length : 0), 0);
}

describe("t077 mobile chatFold high-fidelity projection & finality parity", async () => {
  const { chatFold, projection, choices, toolHelpers, tokens } = await loadModules();
  const { foldEvents, foldMobileConvEventsIncremental, mergeEvents, combineOlderAndLiveEvents, toolSummary } = chatFold;
  const { advancesConvEvent, canCoalesceFinalDuplicateAssistant, normalizeAssistantDedupText, sameConvEventQuick } = projection;
  const { findOpenMobileQuestionToolCall } = choices;
  const { describeMobileMessageToolState, friendlyToolMeta } = toolHelpers;
  const { makePalette } = tokens;

  function assertIncrementalMatchesFull(stream: readonly ConvEvent[], mode: ChatDisplayMode): Row[] {
    let events: ConvEvent[] = [];
    let cache: MobileIncrementalFoldCache | null = null;
    let lastRows: Row[] = [];
    for (const ev of stream) {
      events = mergeEvents(events, [ev]);
      const inc = foldMobileConvEventsIncremental(cache, events, mode);
      cache = inc.cache;
      lastRows = inc.rows;
      const full = foldEvents(events, mode);
      assert.deepEqual(
        inc.rows,
        full,
        `${mode}: incremental fold diverged from full fold after event ${ev.id}`,
      );
    }
    return lastRows;
  }

  test("1. normal-stream-final-replay: finalized event never regresses to late partial or shorter prefix", () => {
    const baseTs = 1_790_000_000_000;
    const partial1: ConvEvent = {
      id: "asst-final-replay",
      session: SESSION,
      ts: baseTs,
      pos: "10",
      kind: "assistant_message",
      text: "已",
      partial: true,
    };
    const finalEv: ConvEvent = {
      id: "asst-final-replay",
      session: SESSION,
      ts: baseTs + 10,
      pos: "10",
      kind: "assistant_message",
      text: "已经完成",
      partial: false,
    };
    const latePartial: ConvEvent = {
      id: "asst-final-replay",
      session: SESSION,
      ts: baseTs + 20,
      pos: "11",
      kind: "assistant_message",
      text: "已",
      partial: true,
    };

    assert.equal(advancesConvEvent(partial1, finalEv), true);
    assert.equal(advancesConvEvent(finalEv, latePartial), false);

    let state = mergeEvents([], [partial1]);
    assert.equal(visibleAssistantTexts(foldEvents(state, "standard"))[0]?.length, 1);
    state = mergeEvents(state, [finalEv]);
    assert.equal(visibleAssistantTexts(foldEvents(state, "standard"))[0], "已经完成");
    state = mergeEvents(state, [latePartial]);
    assert.equal(visibleAssistantTexts(foldEvents(state, "standard"))[0], "已经完成");

    const batch = mergeEvents([], [partial1, finalEv, latePartial]);
    assert.equal(batch.length, 1);
    assert.equal(batch[0]?.kind === "assistant_message" && batch[0].text, "已经完成");
    assert.equal(batch[0]?.partial, false);
  });

  test("2. async-receipt-error-updated: is_error mutation on same tool_result id refreshes and retracts promotion", () => {
    const baseTs = 1_790_000_010_000;
    const callEv: ConvEvent = {
      id: "call-amend",
      session: SESSION,
      ts: baseTs,
      pos: "20",
      kind: "tool_call",
      call_id: "c_amend",
      name: "send_message_to_user_async",
      input: { message: MD_BODY },
    };
    const okResult: ConvEvent = {
      id: "out-amend",
      session: SESSION,
      ts: baseTs + 10,
      pos: "21",
      kind: "tool_result",
      call_id: "c_amend",
      output: '{"accepted":true}',
      is_error: false,
    };
    const errResult: ConvEvent = {
      ...okResult,
      is_error: true,
    };

    assert.equal(sameConvEventQuick(okResult, errResult), false);
    assert.equal(advancesConvEvent(okResult, errResult), true);

    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull([callEv, okResult, errResult], mode);
      assert.deepEqual(visibleAssistantTexts(rows), [], `${mode}: error-amended receipt must not remain promoted`);
      assert.equal(countTools(rows), 1, `${mode}: failed tool call must remain visible as a tool row`);
      const merged = mergeEvents(mergeEvents(mergeEvents([], [callEv]), [okResult]), [errResult]);
      const resEv = merged.find((e) => e.kind === "tool_result");
      assert.equal(resEv?.kind === "tool_result" && resEv.is_error, true);
    }
  });

  test("3. normal-dual-id-after-cache-window: incremental and full fold agree past 15s and preserve <=15s dedup", () => {
    const baseTs = 1_790_000_020_000;
    const overWindow: ConvEvent[] = [
      { id: "same-1", session: SESSION, ts: baseTs, pos: "30", kind: "assistant_message", text: MD_BODY, partial: false },
      { id: "blank-sep", session: SESSION, ts: baseTs + 1, pos: "31", kind: "assistant_message", text: "   ", partial: false },
      {
        id: "same-2",
        session: SESSION,
        ts: baseTs + 15_001,
        pos: "32",
        kind: "assistant_message",
        text: MD_BODY,
        partial: false,
      },
    ];

    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(overWindow, mode);
      assert.deepEqual(visibleAssistantTexts(rows), [MD_BODY, MD_BODY], `${mode}: >15s dual-ID must keep both rows`);
    }

    const withinWindow: ConvEvent[] = [
      { id: "echo-1", session: SESSION, ts: baseTs, pos: "40", kind: "assistant_message", text: MD_BODY, partial: false },
      {
        id: "echo-2",
        session: SESSION,
        ts: baseTs + 3_000,
        pos: "41",
        kind: "assistant_message",
        text: MD_BODY,
        partial: false,
      },
    ];
    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(withinWindow, mode);
      assert.deepEqual(visibleAssistantTexts(rows), [MD_BODY], `${mode}: <=15s dual-ID echo must coalesce`);
    }

    assert.equal(
      canCoalesceFinalDuplicateAssistant(
        { id: "a1", ts: baseTs, normText: "same", fromProjectedTool: true },
        { id: "a2", ts: baseTs + 100, normText: "same", partial: false },
        15_000,
      ),
      false,
    );
  });

  test("4. screenshot-six: promotes confirmed send_message_to_user_async out of tools:6 into native prose with 5 remaining tools", () => {
    const baseTs = 1_790_000_030_000;
    const mkRead = (n: number, offset: number): ConvEvent[] => [
      {
        id: `read-c-${n}`,
        session: SESSION,
        ts: baseTs + offset,
        pos: String(100 + offset),
        kind: "tool_call",
        call_id: `c_read_${n}`,
        name: "read_file",
        input: { path: `docs/file-${n}.md` },
      },
      {
        id: `read-r-${n}`,
        session: SESSION,
        ts: baseTs + offset + 1,
        pos: String(101 + offset),
        kind: "tool_result",
        call_id: `c_read_${n}`,
        output: "ok",
        is_error: false,
      },
    ];
    const stream: ConvEvent[] = [
      { id: "pre", session: SESSION, ts: baseTs, pos: "99", kind: "assistant_message", text: "开始处理", partial: false },
      ...mkRead(1, 2),
      ...mkRead(2, 4),
      {
        id: "async-msg",
        session: SESSION,
        ts: baseTs + 6,
        pos: "106",
        kind: "tool_call",
        call_id: "c_async",
        name: "send_message_to_user_async",
        input: { message: MD_BODY },
      },
      {
        id: "out-async-msg",
        session: SESSION,
        ts: baseTs + 7,
        pos: "107",
        kind: "tool_result",
        call_id: "c_async",
        output: '{"accepted":true}',
        is_error: false,
      },
      ...mkRead(3, 8),
      ...mkRead(4, 10),
      ...mkRead(5, 12),
      { id: "post", session: SESSION, ts: baseTs + 14, pos: "114", kind: "assistant_message", text: "已经完成", partial: false },
    ];

    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(stream, mode);
      assert.deepEqual(visibleAssistantTexts(rows), ["开始处理", MD_BODY, "已经完成"]);
      assert.equal(countTools(rows), 5, `${mode}: promoted message must not count inside tool groups`);
      const promotedRow = rows.find((r): r is Extract<Row, { type: "assistant" }> => r.type === "assistant" && r.id === "async-msg");
      assert.equal(promotedRow?.projectedTool?.callId, "c_async");
      assert.equal(promotedRow?.projectedTool?.deliveryState, "accepted");
    }
  });

  test("5. distinct call_ids, delayed receipts, duplicate receipts after barrier, and turn boundaries", () => {
    const baseTs = 1_790_000_040_000;

    const distinctSameText: ConvEvent[] = [
      { id: "c1", session: SESSION, ts: baseTs, pos: "200", kind: "tool_call", call_id: "cid_1", name: "send_message_to_user_async", input: { message: MD_BODY } },
      { id: "r1", session: SESSION, ts: baseTs + 1, pos: "201", kind: "tool_result", call_id: "cid_1", output: '{"accepted":true}', is_error: false },
      { id: "c2", session: SESSION, ts: baseTs + 2, pos: "202", kind: "tool_call", call_id: "cid_2", name: "send_message_to_user_async", input: { message: MD_BODY } },
      { id: "r2", session: SESSION, ts: baseTs + 3, pos: "203", kind: "tool_result", call_id: "cid_2", output: '{"accepted":true}', is_error: false },
      { id: "a-same", session: SESSION, ts: baseTs + 4, pos: "204", kind: "assistant_message", text: MD_BODY, partial: false },
    ];
    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(distinctSameText, mode);
      assert.deepEqual(visibleAssistantTexts(rows), [MD_BODY, MD_BODY, MD_BODY]);
    }

    const delayedReceipt: ConvEvent[] = [
      { id: "c-delay", session: SESSION, ts: baseTs + 10, pos: "210", kind: "tool_call", call_id: "cid_delay", name: "send_message_to_user_async", input: { message: MD_BODY } },
      { id: "a-mid", session: SESSION, ts: baseTs + 11, pos: "211", kind: "assistant_message", text: "中间说明", partial: false },
      { id: "r-delay", session: SESSION, ts: baseTs + 12, pos: "212", kind: "tool_result", call_id: "cid_delay", output: '{"accepted":true}', is_error: false },
    ];
    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(delayedReceipt, mode);
      assert.deepEqual(visibleAssistantTexts(rows), [MD_BODY, "中间说明"]);
      assert.equal(countTools(rows), 0);
    }

    const dupAfterBarrier: ConvEvent[] = [
      { id: "c-dup", session: SESSION, ts: baseTs + 20, pos: "220", kind: "tool_call", call_id: "cid_dup", name: "send_message_to_user_async", input: { message: MD_BODY } },
      { id: "r-dup-1", session: SESSION, ts: baseTs + 21, pos: "221", kind: "tool_result", call_id: "cid_dup", output: '{"accepted":true}', is_error: false },
      { id: "a-bar-1", session: SESSION, ts: baseTs + 22, pos: "222", kind: "assistant_message", text: "阶段一", partial: false },
      { id: "a-bar-2", session: SESSION, ts: baseTs + 23, pos: "223", kind: "assistant_message", text: "阶段二", partial: false },
      { id: "r-dup-2", session: SESSION, ts: baseTs + 24, pos: "224", kind: "tool_result", call_id: "cid_dup", output: '{"accepted":true}', is_error: false },
    ];
    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(dupAfterBarrier, mode);
      assert.deepEqual(visibleAssistantTexts(rows), [MD_BODY, "阶段一", "阶段二"]);
      assert.equal(countTools(rows), 0);
    }
  });

  test("6. negative guards & request_user_input_async standalone question card preservation", () => {
    const baseTs = 1_790_000_050_000;
    const deniedFixtures: Array<{ label: string; events: ConvEvent[] }> = [
      {
        label: "rejected-receipt",
        events: [
          { id: "c-rej", session: SESSION, ts: baseTs, pos: "300", kind: "tool_call", call_id: "c_rej", name: "send_message_to_user_async", input: { message: MD_BODY } },
          { id: "r-rej", session: SESSION, ts: baseTs + 1, pos: "301", kind: "tool_result", call_id: "c_rej", output: '{"accepted":false}', is_error: false },
        ],
      },
      {
        label: "unknown-empty-receipt",
        events: [
          { id: "c-unk", session: SESSION, ts: baseTs, pos: "310", kind: "tool_call", call_id: "c_unk", name: "send_message_to_user_async", input: { message: MD_BODY } },
          { id: "r-unk", session: SESSION, ts: baseTs + 1, pos: "311", kind: "tool_result", call_id: "c_unk", output: "{}", is_error: false },
        ],
      },
      {
        label: "no-receipt-yet",
        events: [
          { id: "c-pend", session: SESSION, ts: baseTs, pos: "320", kind: "tool_call", call_id: "c_pend", name: "send_message_to_user_async", input: { message: MD_BODY } },
        ],
      },
      {
        label: "malformed-input",
        events: [
          { id: "c-bad", session: SESSION, ts: baseTs, pos: "330", kind: "tool_call", call_id: "c_bad", name: "send_message_to_user_async", input: '{"message":"broken' },
          { id: "r-bad", session: SESSION, ts: baseTs + 1, pos: "331", kind: "tool_result", call_id: "c_bad", output: '{"accepted":true}', is_error: false },
        ],
      },
      {
        label: "cross-session-receipt",
        events: [
          { id: "c-xs", session: SESSION, ts: baseTs, pos: "340", kind: "tool_call", call_id: "c_xs", name: "send_message_to_user_async", input: { message: MD_BODY } },
          { id: "r-xs", session: "codex:other-session", ts: baseTs + 1, pos: "341", kind: "tool_result", call_id: "c_xs", output: '{"accepted":true}', is_error: false },
        ],
      },
      {
        label: "cross-turn-orphan-receipt",
        events: [
          { id: "c-xt", session: SESSION, ts: baseTs, pos: "350", kind: "tool_call", call_id: "c_xt", name: "send_message_to_user_async", input: { message: MD_BODY } },
          { id: "te-xt", session: SESSION, ts: baseTs + 1, pos: "351", kind: "turn_end" },
          { id: "r-xt", session: SESSION, ts: baseTs + 2, pos: "352", kind: "tool_result", call_id: "c_xt", output: '{"accepted":true}', is_error: false },
        ],
      },
    ];

    for (const fixture of deniedFixtures) {
      for (const mode of MODES) {
        const rows = assertIncrementalMatchesFull(fixture.events, mode);
        assert.deepEqual(visibleAssistantTexts(rows), [], `${fixture.label} (${mode}) must never promote to assistant`);
      }
    }

    const questionEvents: ConvEvent[] = [
      {
        id: "c-q",
        session: SESSION,
        ts: baseTs + 100,
        pos: "400",
        kind: "tool_call",
        call_id: "c_question",
        name: "request_user_input_async",
        input: {
          questions: [
            {
              id: "pick",
              header: "方案",
              question: "采用哪一种方案？",
              options: [
                { label: "甲", description: "默认方案" },
                { label: "乙", description: "备选方案" },
              ],
            },
          ],
        },
      },
      {
        id: "r-q",
        session: SESSION,
        ts: baseTs + 101,
        pos: "401",
        kind: "tool_result",
        call_id: "c_question",
        output: '{"accepted":true}',
        is_error: false,
      },
    ];
    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(questionEvents, mode);
      assert.deepEqual(visibleAssistantTexts(rows), [], `${mode}: request_user_input_async must not promote to assistant`);
      assert.equal(countTools(rows), 1);
    }
    const openQuestion = findOpenMobileQuestionToolCall(questionEvents);
    assert.ok(openQuestion, "request_user_input_async must remain open as a structured mobile question card");
    assert.equal(openQuestion.callId, "c_question");
    assert.equal(openQuestion.isAsync, true);
  });

  test("7. visual purity: CRLF->LF paragraph fidelity, zero raw JSON summary, clean 发送中/未发出/发送失败 labels", () => {
    const baseTs = 1_790_000_060_000;
    const crlfMarkdown = "第一段  \r\n\r\n第二段\r\n- 项目甲\n- 项目乙\n\n~~~ts\nconst x = 1;\n~~~";
    const expectedLf = "第一段  \n\n第二段\n- 项目甲\n- 项目乙\n\n~~~ts\nconst x = 1;\n~~~";
    const crlfStream: ConvEvent[] = [
      {
        id: "c-crlf",
        session: SESSION,
        ts: baseTs,
        pos: "500",
        kind: "tool_call",
        call_id: "c_crlf",
        name: "send_message_to_user_async",
        input: { message: crlfMarkdown },
      },
      {
        id: "r-crlf",
        session: SESSION,
        ts: baseTs + 1,
        pos: "501",
        kind: "tool_result",
        call_id: "c_crlf",
        output: '{"accepted":true}',
        is_error: false,
      },
    ];
    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(crlfStream, mode);
      assert.deepEqual(visibleAssistantTexts(rows), [expectedLf], `${mode}: must normalize only CRLF->LF and keep paragraphs/fences`);
      assert.equal(visibleAssistantTexts(rows)[0]?.includes("\r"), false);
    }

    const palette = makePalette(false);
    const meta = friendlyToolMeta("send_message_to_user_async", palette, { message: MD_BODY });
    assert.equal(meta.label, "发送消息");
    assert.equal(meta.label.includes("异步"), false);

    // Pending (in-progress): must show 发送中 (never 待确认) and clean prose preview (never raw JSON)
    const sendingState = describeMobileMessageToolState(
      { name: "send_message_to_user_async", input: { message: "**阶段进展**\r\n\r\n第二段" } },
      undefined,
      false,
    );
    assert.ok(sendingState);
    assert.equal(sendingState.statusLabel, "发送中");
    assert.equal(sendingState.statusLabel.includes("待确认"), false);
    assert.equal(sendingState.preview, "**阶段进展** 第二段");
    assert.equal(sendingState.preview.includes('{"message"'), false);

    // Rejected receipt: must show 未发出 with isError=true and clean preview
    const rejectedState = describeMobileMessageToolState(
      { name: "functions.send_message_to_user_async", input: JSON.stringify({ message: MD_BODY }) },
      { output: '{"accepted":false}', is_error: false },
      false,
    );
    assert.ok(rejectedState);
    assert.equal(rejectedState.statusLabel, "未发出");
    assert.equal(rejectedState.isError, true);
    assert.equal(rejectedState.preview.includes("阶段进展"), true);
    assert.equal(rejectedState.preview.includes('{"message"'), false);

    // Failed receipt (is_error: true): must show 发送失败 with isError=true and clean preview
    const failedState = describeMobileMessageToolState(
      { name: "send_message_to_user_async", input: { message: MD_BODY } },
      { output: '{"accepted":true}', is_error: true },
      false,
    );
    assert.ok(failedState);
    assert.equal(failedState.statusLabel, "发送失败");
    assert.equal(failedState.isError, true);
    assert.equal(failedState.preview.includes('{"message"'), false);

    // Malformed / invalid payload: never leak raw {"message":...} JSON on summary line
    const malformedState = describeMobileMessageToolState(
      { name: "send_message_to_user_async", input: '{"message":"broken' },
      { output: '{"accepted":true}', is_error: false },
      false,
    );
    assert.ok(malformedState);
    assert.equal(malformedState.statusLabel, "未发出");
    assert.equal(malformedState.preview.includes('{"message"'), false);

    // Generic toolSummary also extracts clean prose from {"message": ...}
    assert.equal(toolSummary({ message: "**阶段进展**\n\n继续处理" }), "**阶段进展** 继续处理");
    assert.equal(toolSummary(JSON.stringify({ message: "已完成" })), "已完成");
    assert.equal(toolSummary('{"message":"流式摘要').includes('{"message"'), false);
  });

  test("8. semantic whitespace & ZWJ preservation: never collapses distinct assistant/reasoning messages across fold or older-page merge", () => {
    const baseTs = 1_790_000_070_000;
    const semanticPairs: ReadonlyArray<readonly [string, string, string]> = [
      ["spaces-in-identifier", "变量名：foo bar", "变量名：foobar"],
      ["hard-break", "一条  \n两条", "一条两条"],
      ["markdown-heading", "# 计划", "#计划"],
      ["markdown-list", "- 完成任务", "-完成任务"],
      ["code-indent", "~~~python\nif done:\n  log()\nstop()\n~~~", "~~~python\nif done:\n  log()\n  stop()\n~~~"],
      ["split-address", "联系人：林 小陆", "联系人：林小陆"],
      ["newline-vs-text", "第一批\n第二批", "第一批第二批"],
      ["code-literal", "令牌：`A B`", "令牌：`AB`"],
      ["two-words", "请保留 short cut", "请保留 shortcut"],
      ["joined-emoji", "学生：\u{1F469}\u200D\u{1F393}", "学生：\u{1F469}\u{1F393}"],
    ];

    for (const [label, a, b] of semanticPairs) {
      assert.notEqual(
        normalizeAssistantDedupText(a),
        normalizeAssistantDedupText(b),
        `${label}: normalizeAssistantDedupText must keep semantic whitespace/ZWJ distinct`,
      );
      const stream: ConvEvent[] = [
        { id: `asst-a-${label}`, session: SESSION, ts: baseTs, pos: "600", kind: "assistant_message", text: a, partial: false },
        { id: `asst-b-${label}`, session: SESSION, ts: baseTs + 500, pos: "601", kind: "assistant_message", text: b, partial: false },
      ];
      for (const mode of MODES) {
        const rows = assertIncrementalMatchesFull(stream, mode);
        assert.deepEqual(
          visibleAssistantTexts(rows),
          [a, b],
          `${label} (${mode}): adjacent assistant messages differing in whitespace/ZWJ must NOT collapse`,
        );
      }

      // Same-pos older+live combine must also preserve distinct whitespace/ZWJ messages
      const olderEv: ConvEvent = { id: `old-${label}`, session: SESSION, ts: baseTs, pos: "700", kind: "assistant_message", text: a, partial: false };
      const liveEv: ConvEvent = { id: `live-${label}`, session: SESSION, ts: baseTs + 100, pos: "700", kind: "assistant_message", text: b, partial: false };
      const combined = combineOlderAndLiveEvents([olderEv], [liveEv]);
      assert.equal(combined.length, 2, `${label}: combineOlderAndLiveEvents must not swallow distinct whitespace/ZWJ`);
    }

    // Reasoning rows differing only in internal whitespace or ZWJ must also remain distinct
    const reasoningPair: ConvEvent[] = [
      { id: "r-sp-1", session: SESSION, ts: baseTs, pos: "800", kind: "reasoning", text: "检查 foo bar", partial: false },
      { id: "r-sp-2", session: SESSION, ts: baseTs + 200, pos: "801", kind: "reasoning", text: "检查 foobar", partial: false },
    ];
    const reasoningRows = foldEvents(reasoningPair, "expanded").filter((r) => r.type === "thinking");
    assert.equal(reasoningRows.length, 2, "distinct reasoning texts differing in space must not collapse");

    // True wire-dual-receipt (exact same text within 15s, different IDs) still coalesces cleanly
    const dualReceipt: ConvEvent[] = [
      { id: "wire-1", session: SESSION, ts: baseTs, pos: "900", kind: "assistant_message", text: "存盘完成。", partial: false },
      { id: "wire-2", session: SESSION, ts: baseTs + 250, pos: "901", kind: "assistant_message", text: "存盘完成。\r\n", partial: false },
    ];
    for (const mode of MODES) {
      const rows = assertIncrementalMatchesFull(dualReceipt, mode);
      assert.deepEqual(visibleAssistantTexts(rows), ["存盘完成。"], `${mode}: exact wire-dual-receipt must still coalesce`);
    }
  });
});
