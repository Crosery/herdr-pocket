import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  canCoalesceFinalDuplicateAssistant,
  canonicalizeSessionEvents,
  classifySessionToolKind,
  createProjectedSessionState,
  extractUserVisibleMessagePayload,
  extractUserVisibleMessages,
  FINAL_ASSISTANT_DUP_WINDOW_MS,
  isAsyncUserVisibleMessageToolName,
  isInteractiveQuestionToolName,
  isStatusUpdateToolName,
  isUserVisibleMessageToolName,
  mergeProjectedSessionEvents,
  normalizeAssistantDedupText,
  parseUserVisibleToolResult,
  projectSessionEvents,
  resolveUserVisibleToolPromotions,
  stripPrivateReasoningBlocks,
  summarizeUserVisibleMessageToolInput,
  type ConvEvent,
} from "../src/index.ts";

const SESSION = "codex:anon-session-01";
const OTHER_SESSION = "codex:anon-session-02";

function makeCall(
  id: string,
  callId: string,
  name: string,
  input: unknown,
  opts: { ts?: number; pos?: string; session?: string; partial?: boolean } = {},
): ConvEvent {
  return {
    kind: "tool_call",
    id,
    session: opts.session ?? SESSION,
    ts: opts.ts ?? 1000,
    ...(opts.pos ? { pos: opts.pos } : {}),
    ...(opts.partial !== undefined ? { partial: opts.partial } : {}),
    call_id: callId,
    name,
    input,
  };
}

function makeResult(
  id: string,
  callId: string,
  output: string,
  opts: { ts?: number; pos?: string; session?: string; name?: string; is_error?: boolean } = {},
): ConvEvent {
  return {
    kind: "tool_result",
    id,
    session: opts.session ?? SESSION,
    ts: opts.ts ?? 1005,
    ...(opts.pos ? { pos: opts.pos } : {}),
    ...(opts.name ? { name: opts.name } : {}),
    call_id: callId,
    output,
    is_error: opts.is_error ?? false,
  };
}

describe("T-21 Shared Session Event Projection (Protocol SSOT)", () => {
  test("classifies all harness tool variants into strict semantic kinds without false positives", () => {
    for (const name of [
      "send_message_to_user_async",
      "functions.send_message_to_user_async",
      "mcp__codex__send_message_to_user_async",
      "tools/notify_user",
      "default_api:send_message_to_user",
      "notify_user",
      "message_user",
      "SendMessageToUserAsync",
    ]) {
      assert.equal(classifySessionToolKind(name), "user_visible_message", name);
      assert.equal(isUserVisibleMessageToolName(name), true, name);
    }

    assert.equal(isAsyncUserVisibleMessageToolName("send_message_to_user_async"), true);
    assert.equal(isAsyncUserVisibleMessageToolName("functions.send_message_to_user_async"), true);
    assert.equal(isAsyncUserVisibleMessageToolName("notify_user"), false);

    for (const name of [
      "ask_question",
      "request_user_input",
      "request_user_input_async",
      "functions.request_user_input_async",
      "AskUserQuestion",
      "ask_user_question",
      "mcp__tools__ask_question",
    ]) {
      assert.equal(classifySessionToolKind(name), "interactive_question", name);
      assert.equal(isInteractiveQuestionToolName(name), true, name);
    }

    for (const name of [
      "update_plan",
      "functions.update_plan",
      "update_steps",
      "TodoWrite",
      "todo_write",
      "task_boundary",
    ]) {
      assert.equal(classifySessionToolKind(name), "status_update", name);
      assert.equal(isStatusUpdateToolName(name), true, name);
    }

    for (const ordinary of [
      "send_message",
      "other_send_message_to_user_async",
      "send_message_to_user_async_result",
      "read_file",
      "edit_file",
      "run_command",
      "bash",
      "grep",
      "think",
      "sequentialthinking",
    ]) {
      assert.equal(classifySessionToolKind(ordinary), "tool_activity", ordinary);
      assert.equal(isUserVisibleMessageToolName(ordinary), false, ordinary);
    }
  });

  test("extracts dual-form Uniflo inputs (object + JSON string + multiline Markdown) and strictly rejects invalid payloads", () => {
    const md = "阶段 **1** 核验通过\n\n- 检查协议层\n- 检查时间线";
    assert.deepEqual(extractUserVisibleMessagePayload({ message: md }), { text: md });
    assert.deepEqual(extractUserVisibleMessagePayload(JSON.stringify({ message: md })), { text: md });
    assert.deepEqual(extractUserVisibleMessagePayload(JSON.stringify(JSON.stringify({ text: md }))), { text: md });
    assert.deepEqual(extractUserVisibleMessagePayload({ payload: { body: md }, title: "进度简报" }), {
      text: md,
      title: "进度简报",
    });
    assert.deepEqual(
      extractUserVisibleMessagePayload({ content: [{ type: "output_text", text: "第一段" }, { type: "text", text: "第二段" }] }),
      { text: "第一段\n第二段" },
    );

    const crlfAndCode = "第一行  \r\n\r\n第二行\n第三行\n\n- 列表一\n- **列表二**\n\n~~~ts\nconst x = \"a\\nb\";\n~~~\n\n末尾说明";
    const expectedLf = "第一行  \n\n第二行\n第三行\n\n- 列表一\n- **列表二**\n\n~~~ts\nconst x = \"a\\nb\";\n~~~\n\n末尾说明";
    assert.deepEqual(extractUserVisibleMessagePayload(JSON.stringify({ message: crlfAndCode })), { text: expectedLf });

    // Clean single-line preview for unconfirmed/failed tool headers — zero raw JSON leakage
    assert.equal(summarizeUserVisibleMessageToolInput(JSON.stringify({ message: "**进度**提示\n下一行" })), "进度提示 下一行");
    assert.equal(summarizeUserVisibleMessageToolInput({ message: "未收到回执的正文" }), "未收到回执的正文");
    assert.equal(summarizeUserVisibleMessageToolInput('{"message":"broken'), "");
    assert.equal(summarizeUserVisibleMessageToolInput("{}"), "");

    // Dual-ID assistant dedup window parity with Mobile (<= 15s or same pos coalesces; > 15s keeps both)
    assert.equal(
      canCoalesceFinalDuplicateAssistant(
        { id: "a1", ts: 1000, pos: "10", normText: "same" },
        { id: "a2", ts: 1000 + FINAL_ASSISTANT_DUP_WINDOW_MS, pos: "20", normText: "same" },
      ),
      true,
    );
    assert.equal(
      canCoalesceFinalDuplicateAssistant(
        { id: "a1", ts: 1000, pos: "10", normText: "same" },
        { id: "a2", ts: 1000 + FINAL_ASSISTANT_DUP_WINDOW_MS + 1, pos: "20", normText: "same" },
      ),
      false,
    );
    assert.equal(
      canCoalesceFinalDuplicateAssistant(
        { id: "a1", ts: 1000, pos: "10", normText: "same", fromProjectedTool: true },
        { id: "a2", ts: 1005, pos: "20", normText: "same" },
      ),
      false,
    );

    // Semantic whitespace / Markdown / ZWJ preservation: NEVER strip internal spaces, indentation, newlines, or \u200D!
    const distinctPairs: ReadonlyArray<[string, string]> = [
      ["# 计划", "#计划"],
      ["- 完成任务", "-完成任务"],
      ["~~~python\nif done:\n  log()\nstop()\n~~~", "~~~python\nif done:\n  log()\n  stop()\n~~~"],
      ["变量名：foo bar", "变量名：foobar"],
      ["一条  \n两条", "一条两条"],
      ["第一批\n第二批", "第一批第二批"],
      ["令牌：`A B`", "令牌：`AB`"],
      ["请保留 short cut", "请保留 shortcut"],
      ["联系人：林 小陆", "联系人：林小陆"],
      ["学生：👩‍🎓", "学生：👩🎓"],
    ];
    for (const [a, b] of distinctPairs) {
      assert.notEqual(normalizeAssistantDedupText(a), normalizeAssistantDedupText(b), `${a} !== ${b}`);
      assert.equal(
        canCoalesceFinalDuplicateAssistant(
          { id: "d1", ts: 1000, pos: "10", text: a },
          { id: "d2", ts: 1005, pos: "20", text: b },
        ),
        false,
        `must NEVER coalesce distinct pair: ${JSON.stringify([a, b])}`,
      );
    }
    // Identical prose differing only by CRLF / outer edge whitespace/BOM still coalesces cleanly within window
    assert.equal(
      canCoalesceFinalDuplicateAssistant(
        { id: "e1", ts: 1000, pos: "10", text: "第一行\r\n第二行" },
        { id: "e2", ts: 1005, pos: "20", text: "\uFEFF第一行\n第二行\n" },
      ),
      true,
    );

    // Strict rejections: malformed truncated JSON, non-string nested object, empty/whitespace, missing key
    assert.equal(extractUserVisibleMessagePayload(JSON.stringify({ message: md }).slice(0, -1)), null);
    assert.equal(extractUserVisibleMessagePayload(JSON.stringify({ message: { value: md } })), null);
    assert.equal(extractUserVisibleMessagePayload({}), null);
    assert.equal(extractUserVisibleMessagePayload("{}"), null);
    assert.equal(extractUserVisibleMessagePayload({ message: " \n\t\r\n " }), null);
  });

  test("parses tool_result strictly: accepted:false with is_error:false is rejected; exit_code:1 and unknown {} never confirm", () => {
    for (const okOut of [
      '{"accepted":true}',
      JSON.stringify([{ type: "output_text", text: '{"accepted":true}' }]),
      JSON.stringify({ output: '{"accepted":true}', metadata: { exit_code: 0 } }),
      { accepted: true },
      "accepted: true",
      'Created At: 2026-12-29T10:00:00Z\n{"accepted":true}\nCompleted At: 2026-12-29T10:00:01Z',
    ]) {
      const res = parseUserVisibleToolResult(okOut, false, true);
      assert.equal(res.deliveryState, "accepted", JSON.stringify(okOut));
      assert.equal(res.confirmed, true, JSON.stringify(okOut));
      assert.equal(res.receiptSuppressed, true, JSON.stringify(okOut));
    }

    // Critical Uniflo 0.2.18 case: accepted: false while is_error === false!
    const rejected = parseUserVisibleToolResult('{"accepted":false,"reason":"queue_full"}', false, true);
    assert.equal(rejected.deliveryState, "rejected");
    assert.equal(rejected.confirmed, false);
    assert.equal(rejected.deliveryReason, "queue_full");

    // Must not match substring "accepted:true" inside message when accepted is false
    const tricky = parseUserVisibleToolResult('{"accepted":false,"message":"accepted:true"}', false, true);
    assert.equal(tricky.deliveryState, "rejected");
    assert.equal(tricky.confirmed, false);

    // Non-boolean accepted string, error field, non-zero metadata.exit_code, unknown empty {}
    for (const badOut of [
      '{"accepted":"false"}',
      JSON.stringify({ accepted: true, error: "denied" }),
      JSON.stringify({ output: '{"accepted":true}', metadata: { exit_code: 1 } }),
      "{}",
    ]) {
      const res = parseUserVisibleToolResult(badOut, false, true);
      assert.equal(res.confirmed, false, badOut);
    }

    const hardErr = parseUserVisibleToolResult("transport timeout", true, true);
    assert.equal(hardErr.deliveryState, "failed");
    assert.equal(hardErr.confirmed, false);
    assert.equal(hardErr.deliveryReason, "transport timeout");
  });

  test("pairs strictly by (session, callId), distinguishes pending/accepted/rejected/retry, and never merges distinct callIds by text", () => {
    const repeatedText = "已完成第 2 批扫描，**无阻塞项**。";
    const events: ConvEvent[] = [
      // 1. Rejected call_1 (accepted:false with is_error:false)
      makeCall("e1", "call_1", "send_message_to_user_async", JSON.stringify({ message: repeatedText }), { ts: 100, pos: "10" }),
      makeResult("e2", "call_1", '{"accepted":false,"reason":"rate_limit"}', { ts: 105, pos: "20", is_error: false }),
      // 2. Retry call_2 with IDENTICAL text (accepted:true)
      makeCall("e3", "call_2", "send_message_to_user_async", { message: repeatedText }, { ts: 110, pos: "30" }),
      makeResult("e4", "call_2", '{"accepted":true}', { ts: 115, pos: "40", is_error: false }),
      // 3. Another distinct accepted call_3 with IDENTICAL text -> MUST NOT merge with call_2!
      makeCall("e5", "call_3", "send_message_to_user_async", { message: repeatedText }, { ts: 120, pos: "50" }),
      makeResult("e6", "call_3", '{"accepted":true}', { ts: 125, pos: "60", is_error: false }),
      // 4. Pending call_4 with no result yet
      makeCall("e7", "call_4", "send_message_to_user_async", { message: "等待回执的消息" }, { ts: 130, pos: "70" }),
      // 5. Cross-session result MUST NOT confirm call_4
      makeResult("e8", "call_4", '{"accepted":true}', { ts: 135, pos: "80", session: OTHER_SESSION }),
    ];

    const items = projectSessionEvents(events);
    const allMsgItems = extractUserVisibleMessages(items, { includeUnconfirmed: true });
    assert.equal(allMsgItems.length, 4);

    assert.equal(allMsgItems[0]!.callId, "call_1");
    assert.equal(allMsgItems[0]!.deliveryState, "rejected");
    assert.equal(allMsgItems[0]!.confirmed, false);
    assert.equal(allMsgItems[0]!.deliveryReason, "rate_limit");

    assert.equal(allMsgItems[1]!.callId, "call_2");
    assert.equal(allMsgItems[1]!.deliveryState, "accepted");
    assert.equal(allMsgItems[1]!.confirmed, true);
    assert.equal(allMsgItems[1]!.isRetry, true);
    assert.equal(allMsgItems[1]!.retryOfCallId, "call_1");

    assert.equal(allMsgItems[2]!.callId, "call_3");
    assert.equal(allMsgItems[2]!.deliveryState, "accepted");
    assert.equal(allMsgItems[2]!.confirmed, true);
    assert.notEqual(allMsgItems[1]!.id, allMsgItems[2]!.id);

    assert.equal(allMsgItems[3]!.callId, "call_4");
    assert.equal(allMsgItems[3]!.deliveryState, "pending");
    assert.equal(allMsgItems[3]!.confirmed, false);

    // Default extractUserVisibleMessages returns ONLY confirmed messages (call_2 + call_3, both preserved!)
    const confirmedOnly = extractUserVisibleMessages(items);
    assert.deepEqual(confirmedOnly.map((m) => [m.callId, m.text]), [
      ["call_2", repeatedText],
      ["call_3", repeatedText],
    ]);

    // Promotion plan for folders promotes ONLY call_2 and call_3 (indices 2 and 4)
    const plan = resolveUserVisibleToolPromotions(events);
    assert.deepEqual([...plan.promotedByCallIndex.keys()], [2, 4]);
    assert.deepEqual([...plan.suppressedResultIndices], [3, 5]);
    assert.equal(plan.hasUnconfirmedCall, true);
  });

  test("preserves call order for out-of-order results, result-after-next-message, turn-reused callId, and duplicate receipts", () => {
    const events: ConvEvent[] = [
      makeCall("c1", "par_1", "send_message_to_user_async", { message: "并行消息 A" }, { ts: 100, pos: "10" }),
      makeCall("c2", "par_2", "send_message_to_user_async", { message: "并行消息 B" }, { ts: 101, pos: "20" }),
      makeResult("r2", "par_2", '{"accepted":true}', { ts: 102, pos: "30" }),
      makeResult("r1", "par_1", '{"accepted":true}', { ts: 103, pos: "40" }),
      // Duplicate receipt for par_1 in same turn -> must suppress without creating duplicate or orphan tool
      makeResult("r1_dup", "par_1", '{"accepted":true}', { ts: 104, pos: "45" }),
      // Delayed result arriving AFTER an assistant_message
      makeCall("c3", "delayed_1", "send_message_to_user_async", { message: "延迟回执消息" }, { ts: 105, pos: "50" }),
      { kind: "assistant_message", id: "a1", session: SESSION, ts: 106, pos: "60", text: "中间说明" },
      makeResult("r3", "delayed_1", '{"accepted":true}', { ts: 107, pos: "70" }),
      // Turn end closes prior turn; reused callId in next turn stays distinct
      { kind: "turn_end", id: "te1", session: SESSION, ts: 108, pos: "80" },
      makeCall("c4", "par_1", "send_message_to_user_async", { message: "下一轮复用 callId" }, { ts: 200, pos: "90" }),
      makeResult("r4", "par_1", '{"accepted":true}', { ts: 205, pos: "100" }),
    ];

    const items = projectSessionEvents(events);
    const visible = extractUserVisibleMessages(items);
    assert.deepEqual(visible.map((m) => m.text), [
      "并行消息 A",
      "并行消息 B",
      "延迟回执消息",
      "中间说明",
      "下一轮复用 callId",
    ]);
    assert.equal(items.filter((it) => it.kind === "tool_activity").length, 0);
  });

  test("strictly filters private reasoning events and hidden thought tags while preserving code fences", () => {
    const events: ConvEvent[] = [
      { kind: "reasoning", id: "r1", session: SESSION, ts: 100, pos: "10", text: "私有思维链：不应展示给用户" },
      {
        kind: "assistant_message",
        id: "a_only_think",
        session: SESSION,
        ts: 110,
        pos: "20",
        text: "<hidden_thought>隐藏草稿内容</hidden_thought>",
      },
      {
        kind: "assistant_message",
        id: "a_mixed",
        session: SESSION,
        ts: 120,
        pos: "30",
        text: "<think>私有思考步骤</think>\n公开结论如下：\n```xml\n<think>示例代码保留</think>\n```",
      },
    ];

    const items = projectSessionEvents(events);
    const visible = extractUserVisibleMessages(items);
    assert.equal(visible.length, 1);
    assert.equal(visible[0]!.text.includes("私有思维链"), false);
    assert.equal(visible[0]!.text.includes("隐藏草稿内容"), false);
    assert.equal(visible[0]!.text.includes("私有思考步骤"), false);
    assert.equal(visible[0]!.text.includes("公开结论如下"), true);
    assert.equal(visible[0]!.text.includes("<think>示例代码保留</think>"), true);
    assert.equal(stripPrivateReasoningBlocks("前导推理</think>\n正式答复"), "正式答复");
  });

  test("tracks interactive_question answered/pending lifecycle and status_update separation accurately", () => {
    const beforeUserReply: ConvEvent[] = [
      makeCall(
        "p1",
        "plan_1",
        "update_plan",
        { explanation: "分两步实施", plan: [{ step: "补齐协议投影", status: "completed" }, { step: "接入桌面渲染", status: "in_progress" }] },
        { ts: 100, pos: "10" },
      ),
      makeResult("p1r", "plan_1", "Plan updated", { ts: 101, pos: "11" }),
      makeCall(
        "q1",
        "ask_async_1",
        "request_user_input_async",
        { questions: [{ header: "发布策略", question: "选择哪种灰度方式？", multiSelect: false, options: ["先 10% 灰度", "直接全量"] }] },
        { ts: 110, pos: "20" },
      ),
      makeResult("q1r", "ask_async_1", '{"accepted":true}', { ts: 111, pos: "21" }),
    ];

    const pendingItems = projectSessionEvents(beforeUserReply);
    const status = pendingItems.find((it) => it.kind === "status_update");
    assert.ok(status && status.kind === "status_update");
    assert.equal(status.completedCount, 1);
    assert.equal(status.totalCount, 2);

    const qBefore = pendingItems.find((it) => it.kind === "interactive_question");
    assert.ok(qBefore && qBefore.kind === "interactive_question");
    assert.equal(qBefore.answered, false, "accepted receipt must NOT mark async question as answered");
    assert.equal(qBefore.pending, true);

    const afterUserReply: ConvEvent[] = [
      ...beforeUserReply,
      { kind: "user_message", id: "u2", session: SESSION, ts: 120, pos: "30", text: "先 10% 灰度" },
      makeCall(
        "q2",
        "ask_sync_2",
        "AskUserQuestion",
        { questions: [{ question: "需要同时清理缓存吗？", multiSelect: true, options: ["清理构建缓存", "保留本地依赖"] }] },
        { ts: 130, pos: "40" },
      ),
      makeResult("q2r", "ask_sync_2", "A1: 清理构建缓存", { ts: 135, pos: "45" }),
    ];

    const answeredItems = projectSessionEvents(afterUserReply);
    const questions = answeredItems.filter((it) => it.kind === "interactive_question");
    assert.equal(questions.length, 2);
    assert.equal(questions[0]!.answered, true);
    assert.equal(questions[0]!.answeredBy, "user_message");
    assert.equal(questions[0]!.answerSummary, "先 10% 灰度");
    assert.equal(questions[1]!.answered, true);
    assert.equal(questions[1]!.answeredBy, "tool_result");
    assert.equal(questions[1]!.multiSelect, true);
    assert.equal(questions[1]!.answerSummary, "清理构建缓存");
  });

  test("4-path isomorphism: history == initial == live stream == older-page prepend + out-of-order reconnect overlap", () => {
    const fullHistory: ConvEvent[] = [
      { kind: "user_message", id: "u1", session: SESSION, ts: 1000, pos: "10", text: "请排查并汇报每一步结果" },
      { kind: "reasoning", id: "th1", session: SESSION, ts: 1010, pos: "20", text: "内部私有思考：先读配置和日志" },
      makeCall("t1", "read_1", "read_file", { path: "/workspace/demo/src/app.ts" }, { ts: 1020, pos: "30" }),
      makeResult("t1r", "read_1", "ok", { ts: 1025, pos: "40" }),
      makeCall("m1", "msg_1", "send_message_to_user_async", JSON.stringify({ message: "阶段一：**已完成定位**\n\n- 模块 A 正常" }), { ts: 1030, pos: "50" }),
      makeResult("m1r", "msg_1", '{"accepted":true}', { ts: 1035, pos: "60" }),
      makeCall("m2", "msg_2", "send_message_to_user_async", { message: "正在提交验证报告" }, { ts: 1040, pos: "70" }),
      makeResult("m2r", "msg_2", '{"accepted":false,"reason":"busy"}', { ts: 1045, pos: "80", is_error: false }),
      makeCall("m3", "msg_3", "send_message_to_user_async", { message: "正在提交验证报告" }, { ts: 1050, pos: "90" }),
      makeResult("m3r", "msg_3", '{"accepted":true}', { ts: 1055, pos: "100" }),
      makeCall("q1", "ask_1", "request_user_input_async", { questions: [{ question: "继续执行？", options: ["继续", "暂停"] }] }, { ts: 1060, pos: "110" }),
      makeResult("q1r", "ask_1", '{"accepted":true}', { ts: 1065, pos: "120" }),
      { kind: "user_message", id: "u2", session: SESSION, ts: 1070, pos: "130", text: "继续" },
      { kind: "assistant_message", id: "a1", session: SESSION, ts: 1080, pos: "140", text: "<think>内部草稿</think>\n全部处理完毕。" },
    ];

    // Path 1: Full History Fetch
    const historyState = createProjectedSessionState(fullHistory);

    // Path 2: Initial Render
    const initialItems = projectSessionEvents(fullHistory);
    const initialVisible = extractUserVisibleMessages(initialItems);

    // Path 3: Live Stream Frame-by-Frame (with pos-less live shadow call + partial assistant deltas + reversed late result!)
    let liveState = createProjectedSessionState([]);
    const liveFrames: ConvEvent[] = [
      fullHistory[0]!,
      fullHistory[1]!,
      fullHistory[2]!,
      fullHistory[3]!,
      // Live SSE shadow without pos & with transport-local id before canonical persisted event arrives
      makeCall("live-shadow-m1", "msg_1", "send_message_to_user_async", JSON.stringify({ message: "阶段一：**已完成定位**\n\n- 模块 A 正常" }), { ts: 1030 }),
      fullHistory[4]!,
      fullHistory[5]!,
      fullHistory[6]!,
      fullHistory[7]!,
      // Reversed order: result arrives before call in live burst
      fullHistory[9]!,
      fullHistory[8]!,
      fullHistory[10]!,
      fullHistory[11]!,
      fullHistory[12]!,
      // Partial assistant streaming delta before final
      { kind: "assistant_message", id: "a1", session: SESSION, ts: 1078, partial: true, text: "<think>内部草稿</think>\n全部" },
      fullHistory[13]!,
    ];
    for (const frame of liveFrames) {
      liveState = mergeProjectedSessionEvents(liveState, [frame], { mode: "append" });
    }

    // Path 4: Tail Initial Page (sliced between call and result!) + Out-of-Order Reconnect Overlap + Older Page Prepend
    const tailSplitIdx = 7; // starts right at m2r (orphan result before m2!)
    let pagedState = createProjectedSessionState(fullHistory.slice(tailSplitIdx));
    // Reconnect replays overlapping, out-of-order events including a pos-less duplicate of m3
    const reconnectBatch: ConvEvent[] = [
      fullHistory[13]!,
      fullHistory[9]!,
      makeCall("reconnect-dup-m3", "msg_3", "send_message_to_user_async", { message: "正在提交验证报告" }, { ts: 1050 }),
      fullHistory[8]!,
      fullHistory[5]!,
      fullHistory[4]!,
    ];
    pagedState = mergeProjectedSessionEvents(pagedState, reconnectBatch, { mode: "reconnect" });
    // Scroll up prepends older page (with overlap on index 4..7)
    pagedState = mergeProjectedSessionEvents(pagedState, fullHistory.slice(0, 8), { mode: "prepend" });

    assert.deepEqual(initialItems, historyState.items);
    assert.deepEqual(liveState.items, historyState.items);
    assert.deepEqual(pagedState.items, historyState.items);

    assert.deepEqual(initialVisible, historyState.userVisibleMessages);
    assert.deepEqual(liveState.userVisibleMessages, historyState.userVisibleMessages);
    assert.deepEqual(pagedState.userVisibleMessages, historyState.userVisibleMessages);

    assert.deepEqual(
      historyState.userVisibleMessages.map((m) => [m.id, m.text, m.deliveryState]),
      [
        ["call:msg_1", "阶段一：**已完成定位**\n\n- 模块 A 正常", "accepted"],
        ["call:msg_3", "正在提交验证报告", "accepted"],
        ["a1", "全部处理完毕。", "delivered"],
      ],
    );
    assert.equal(canonicalizeSessionEvents(fullHistory).length, fullHistory.length);
  });
});
