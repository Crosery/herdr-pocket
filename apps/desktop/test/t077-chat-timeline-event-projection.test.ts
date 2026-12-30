/**
 * T-21 Desktop ChatTimeline Event Projection regression suite.
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/t077-chat-timeline-event-projection.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ChatDisplayMode, ConvEvent } from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx") && !url.includes("/node_modules/") && url.includes("/apps/desktop/src/")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const { foldConvEvents, foldConvEventsIncremental } = await import("../src/lib/chatFold.ts");
const { advanceChatThread, seedChatThread, segmentThread } = await import("../src/lib/chatThreadLedger.ts");
const { resetCompactTraceStyleForTest } = await import("../src/lib/compactTraceMode.ts");
const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");

const SESSION = "codex:desktop-anon-01";

function ordinaryPair(tag: string, ts: number, posBase: number): ConvEvent[] {
  return [
    {
      kind: "tool_call",
      id: `tc_${tag}`,
      session: SESSION,
      ts,
      pos: String(posBase),
      call_id: `call_${tag}`,
      name: "read_file",
      input: { path: `/workspace/demo/${tag}.ts` },
    },
    {
      kind: "tool_result",
      id: `tr_${tag}`,
      session: SESSION,
      ts: ts + 1,
      pos: String(posBase + 1),
      call_id: `call_${tag}`,
      name: "read_file",
      output: "ok",
      is_error: false,
    },
  ];
}

function asyncMessagePair(
  tag: string,
  text: string,
  ts: number,
  posBase: number,
  opts: { serialized?: boolean; output?: string; is_error?: boolean; name?: string; session?: string } = {},
): ConvEvent[] {
  return [
    {
      kind: "tool_call",
      id: `tc_${tag}`,
      session: SESSION,
      ts,
      pos: String(posBase),
      call_id: `call_${tag}`,
      name: opts.name ?? "send_message_to_user_async",
      input: opts.serialized ? JSON.stringify({ message: text }) : { message: text },
    },
    {
      kind: "tool_result",
      id: `tr_${tag}`,
      session: opts.session ?? SESSION,
      ts: ts + 1,
      pos: String(posBase + 1),
      call_id: `call_${tag}`,
      name: opts.name ?? "send_message_to_user_async",
      output: opts.output ?? '{"accepted":true}',
      is_error: opts.is_error ?? false,
    },
  ];
}

function renderTimeline(events: ConvEvent[], mode: ChatDisplayMode = "compact"): string {
  const rows = foldConvEvents(events, mode);
  return renderToStaticMarkup(React.createElement(ChatTimelineRows, { rows, subs: [], isWorking: false }));
}

function extractAssistantBodies(html: string): string[] {
  return [...html.matchAll(/<div class="t3-assistant-body">([\s\S]*?)<\/div><div class="bubble-time-meta/g)].map(
    (m) => m[1] ?? "",
  );
}

describe("T-21 Desktop ChatTimeline Real SSR Event Projection", () => {
  test("promotes send_message_to_user_async (object & JSON string) out of folded tools with Markdown and zero raw accepted JSON", () => {
    const md1 = "第一批核查结论：**协议层通过**\n\n- 已核对 2 个模块";
    const md2 = "第二批核查结论：**桌面端就绪**";
    const events: ConvEvent[] = [
      { kind: "user_message", id: "u1", session: SESSION, ts: 1000, pos: "10", text: "请按阶段同步排查结果" },
      { kind: "assistant_message", id: "a0", session: SESSION, ts: 1010, pos: "20", text: "开始排查" },
      ...ordinaryPair("o1", 1020, 30),
      ...ordinaryPair("o2", 1030, 40),
      ...asyncMessagePair("m1", md1, 1040, 50, { serialized: true }),
      ...ordinaryPair("o3", 1050, 60),
      ...ordinaryPair("o4", 1060, 70),
      ...ordinaryPair("o5", 1070, 80),
      ...asyncMessagePair("m2", md2, 1080, 90, { serialized: false }),
      { kind: "assistant_message", id: "a1", session: SESSION, ts: 1090, pos: "100", text: "全部核验完毕" },
    ];

    for (const style of ["detailed", "deepseek", "t3"] as const) {
      resetCompactTraceStyleForTest(style);
      for (const mode of ["compact", "standard", "expanded"] as const) {
        const rows = foldConvEvents(events, mode);
        const remainingToolCount = rows.reduce(
          (acc, r) => acc + (r.kind === "tool" ? 1 : r.kind === "activity_group" ? r.tools.length : 0),
          0,
        );
        assert.equal(remainingToolCount, 5, `${style}/${mode}: promoted async messages must not count as ordinary tools`);

        const html = renderToStaticMarkup(React.createElement(ChatTimelineRows, { rows, subs: [], isWorking: false }));
        assert.ok(html.includes('data-projected-kind="user_visible_message"'), `${style}/${mode}`);
        assert.ok(html.includes('data-projected-channel="async_message_tool"'), `${style}/${mode}`);
        assert.ok(html.includes('title="'), `${style}/${mode}: accessible provenance tooltip must exist`);
        assert.ok(html.includes("消息来源：send_message_to_user_async"), `${style}/${mode}: provenance in accessible metadata`);
        assert.equal(html.includes("异步同步"), false, `${style}/${mode}: normal delivered prose must have zero blue badge clutter`);
        assert.equal(html.includes("主动通知"), false, `${style}/${mode}: normal delivered prose must have zero visible tool badge`);
        assert.equal(html.includes("chat-q-tag"), false, `${style}/${mode}: normal delivered prose must not render tag pills`);
        assert.ok(html.includes("<strong>协议层通过</strong>"), `${style}/${mode}: Markdown bold must render`);
        assert.ok(html.includes("<strong>桌面端就绪</strong>"), `${style}/${mode}: object input Markdown must render`);
        assert.equal(html.includes('{"accepted":true}'), false, `${style}/${mode}: raw accepted JSON must never leak`);
        assert.equal(html.includes("&quot;accepted&quot;:true"), false, `${style}/${mode}: escaped accepted JSON must never leak`);
        assert.equal(html.includes("已调用 7 个工具"), false, `${style}/${mode}: must not fold async messages into tool count`);
        assert.equal(html.includes("已调用 6 个工具"), false, `${style}/${mode}: must not fold async messages into tool count`);
      }
    }
    resetCompactTraceStyleForTest("detailed");
  });

  test("preserves two distinct accepted callIds with identical text, marks retries, and suppresses fake bubbles on accepted:false/pending/cross-session", () => {
    const repeated = "阶段 **同步**：等待最终回归";
    const events: ConvEvent[] = [
      // Rejected with is_error: false -> MUST NOT become assistant bubble
      ...asyncMessagePair("rej", repeated, 1000, 10, { output: '{"accepted":false,"reason":"busy"}', is_error: false }),
      // Retry with distinct callId (accepted: true) -> promoted + marked retry
      ...asyncMessagePair("ok1", repeated, 1010, 20),
      // Second distinct accepted callId with identical text -> MUST ALSO render separately!
      ...asyncMessagePair("ok2", repeated, 1020, 30),
      // Failed hard error -> must show 发送失败 with clean preview (no raw JSON)
      ...asyncMessagePair("fail", "网络超时导致未发出的内容", 1025, 35, { output: "timeout", is_error: true }),
      // Pending without result -> MUST NOT become assistant bubble; label must be 发送中 (never 待确认)
      {
        kind: "tool_call",
        id: "tc_pend",
        session: SESSION,
        ts: 1030,
        pos: "40",
        call_id: "call_pend",
        name: "send_message_to_user_async",
        input: JSON.stringify({ message: "未确认的临时文本" }),
      },
      // Foreign session result -> MUST NOT confirm
      {
        kind: "tool_result",
        id: "tr_foreign",
        session: "codex:foreign-session",
        ts: 1031,
        pos: "41",
        call_id: "call_pend",
        name: "send_message_to_user_async",
        output: '{"accepted":true}',
        is_error: false,
      },
    ];

    const html = renderTimeline(events, "compact");
    const promotedMatches = [...html.matchAll(/data-projected-kind="user_visible_message"/g)];
    const bodies = extractAssistantBodies(html);
    assert.equal(promotedMatches.length, 2, "must render exactly the 2 confirmed calls, never rejected/pending/foreign");
    assert.equal(bodies.length, 2, "only confirmed calls may render assistant message bodies");
    assert.ok(html.includes('data-call-id="call_ok1"'));
    assert.ok(html.includes('data-call-id="call_ok2"'));
    assert.ok(html.includes('data-projected-retry="true"'));
    assert.equal(html.includes('data-call-id="call_rej"'), false);
    assert.equal(html.includes('data-call-id="call_pend"'), false);
    assert.equal(html.includes("异步同步"), false, "zero visible engineering badge in normal prose");
    assert.equal(bodies.some((b) => b.includes("未确认的临时文本")), false, "pending unconfirmed text must not render as visible message");

    // Verify standalone rejected / pending / failed tool headers show honest labels + clean plain preview, ZERO raw JSON
    const declinedHtml = renderTimeline(
      asyncMessagePair("rej_solo", "被拒收的正文预览", 2000, 100, { serialized: true, output: '{"accepted":false}', is_error: false }),
      "standard",
    );
    assert.ok(declinedHtml.includes("未发出"));
    assert.ok(declinedHtml.includes("被拒收的正文预览"));
    assert.equal(declinedHtml.includes('{"message":'), false);
    assert.equal(declinedHtml.includes("&quot;message&quot;:"), false);

    const pendingHtml = renderTimeline(
      [
        {
          kind: "tool_call",
          id: "tc_solo_pend",
          session: SESSION,
          ts: 2010,
          pos: "110",
          call_id: "call_solo_pend",
          name: "send_message_to_user_async",
          input: JSON.stringify({ message: "正在发送的阶段说明" }),
        },
      ],
      "standard",
    );
    assert.ok(pendingHtml.includes("发送中"));
    assert.equal(pendingHtml.includes("待确认"), false, "in-flight message tool must never mislead as 待确认");
    assert.ok(pendingHtml.includes("正在发送的阶段说明"));
    assert.equal(pendingHtml.includes('{"message":'), false);
    assert.equal(pendingHtml.includes("&quot;message&quot;:"), false);

    const failedHtml = renderTimeline(
      asyncMessagePair("fail_solo", "通道异常的正文", 2020, 120, { serialized: true, output: "network error", is_error: true }),
      "standard",
    );
    assert.ok(failedHtml.includes("发送失败"));
    assert.ok(failedHtml.includes("通道异常的正文"));
    assert.equal(failedHtml.includes("&quot;message&quot;:"), false);
  });

  test("prevents private reasoning and hidden thought blocks from leaking into rendered assistant prose", () => {
    const events: ConvEvent[] = [
      { kind: "user_message", id: "u1", session: SESSION, ts: 1000, pos: "10", text: "给出最终摘要" },
      { kind: "reasoning", id: "r1", session: SESSION, ts: 1010, pos: "20", text: "PRIVATE_REASONING_TOKEN_ALPHA" },
      {
        kind: "assistant_message",
        id: "a1",
        session: SESSION,
        ts: 1020,
        pos: "30",
        text: "<hidden_thought>PRIVATE_HIDDEN_TOKEN_BETA</hidden_thought>\n最终结论：**全部通过**",
      },
    ];

    const html = renderTimeline(events, "standard");
    const bodies = extractAssistantBodies(html);
    assert.equal(bodies.length, 1);
    assert.ok(bodies[0]!.includes("<strong>全部通过</strong>"));
    assert.equal(bodies[0]!.includes("PRIVATE_REASONING_TOKEN_ALPHA"), false);
    assert.equal(bodies[0]!.includes("PRIVATE_HIDDEN_TOKEN_BETA"), false);
    assert.equal(html.includes("PRIVATE_HIDDEN_TOKEN_BETA"), false);
  });

  test("renders interactive_question pending vs answered accurately and separates status_update checklists", () => {
    const baseEvents: ConvEvent[] = [
      {
        kind: "tool_call",
        id: "tc_plan",
        session: SESSION,
        ts: 1000,
        pos: "10",
        call_id: "call_plan",
        name: "update_plan",
        input: { plan: [{ step: "补齐协议层", status: "completed" }, { step: "渲染结构化问题", status: "in_progress" }] },
      },
      { kind: "tool_result", id: "tr_plan", session: SESSION, ts: 1001, pos: "11", call_id: "call_plan", name: "update_plan", output: "ok", is_error: false },
      {
        kind: "tool_call",
        id: "tc_q1",
        session: SESSION,
        ts: 1010,
        pos: "20",
        call_id: "call_q1",
        name: "request_user_input_async",
        input: { questions: [{ header: "发布模式", question: "是否先走灰度？", options: ["先走灰度", "直接全量"] }] },
      },
      { kind: "tool_result", id: "tr_q1", session: SESSION, ts: 1011, pos: "21", call_id: "call_q1", name: "request_user_input_async", output: '{"accepted":true}', is_error: false },
    ];

    // Before user replies, accepted receipt MUST keep question pending (data-question-answered="false")
    const pendingHtml = renderTimeline(baseEvents, "standard");
    assert.ok(pendingHtml.includes('data-projected-kind="status_update"'));
    assert.ok(pendingHtml.includes("任务 1/2"));
    assert.ok(pendingHtml.includes('data-projected-kind="interactive_question"'));
    assert.ok(pendingHtml.includes('data-question-answered="false"'));
    assert.ok(pendingHtml.includes("待回复"));

    // After user replies, question transitions to answered (data-question-answered="true")
    const answeredHtml = renderTimeline(
      [...baseEvents, { kind: "user_message", id: "u2", session: SESSION, ts: 1020, pos: "30", text: "先走灰度" }],
      "standard",
    );
    assert.ok(answeredHtml.includes('data-question-answered="true"'));
    assert.ok(answeredHtml.includes("已回复"));
  });

  test("4-path desktop ledger + incremental fold parity (history == initial == live stream == older-page split + reconnect)", () => {
    const events: ConvEvent[] = [
      { kind: "user_message", id: "u1", session: SESSION, ts: 1000, pos: "10", text: "开始执行" },
      ...ordinaryPair("o1", 1010, 20),
      ...asyncMessagePair("m1", "中间进度：**已完成 50%**", 1020, 30, { serialized: true }),
      ...ordinaryPair("o2", 1030, 40),
      { kind: "assistant_message", id: "a_end", session: SESSION, ts: 1040, pos: "50", text: "执行完成" },
    ];

    const projectRoute = (rows: ReturnType<typeof foldConvEvents>) => {
      const ordered = segmentThread(rows, { unmatched: [], claimedRowIds: new Set() }, [], undefined, {
        scope: SESSION,
        byRow: new Map(),
      }).flatMap((seg) => (seg.kind === "rows" ? seg.rows : [seg.row]));
      return ordered.filter((r) => r.kind === "assistant").map((r) => r.text);
    };

    // 1. History & Initial
    const historyTexts = projectRoute(foldConvEvents(events, "compact"));

    // 2. Live streaming frame-by-frame with incremental cache (including duplicate frame replay)
    let liveThread = seedChatThread(SESSION);
    let cache = null;
    let liveRows = foldConvEvents([], "compact");
    for (const ev of [...events, events[3]!, events[4]!]) {
      liveThread = advanceChatThread(liveThread, SESSION, [ev], "merge");
      const inc = foldConvEventsIncremental(cache, liveThread.events, "compact");
      cache = inc.cache;
      liveRows = inc.rows;
      assert.deepEqual(projectRoute(liveRows), projectRoute(foldConvEvents(liveThread.events, "compact")));
    }
    const liveTexts = projectRoute(liveRows);

    // 3. Split right between tool_call (idx 3) and tool_result (idx 4), then prepend older page
    const splitAt = 4;
    let pagedThread = advanceChatThread(seedChatThread(SESSION), SESSION, events.slice(splitAt), "page");
    pagedThread = advanceChatThread(pagedThread, SESSION, events.slice(0, splitAt), "older");
    const pagedTexts = projectRoute(foldConvEvents(pagedThread.events, "compact"));

    assert.deepEqual(historyTexts, ["中间进度：**已完成 50%**", "执行完成"]);
    assert.deepEqual(liveTexts, historyTexts);
    assert.deepEqual(pagedTexts, historyTexts);
  });

  test("preserves dual-ID finalized assistant messages beyond 15s window (desktop/mobile parity) and preserves Markdown newlines", () => {
    const dualBeyondWindow: ConvEvent[] = [
      { kind: "assistant_message", id: "dup_1", session: SESSION, ts: 10_000, pos: "10", text: "相同阶段回复" },
      { kind: "assistant_message", id: "dup_blank", session: SESSION, ts: 15_000, pos: "15", text: "   " },
      { kind: "assistant_message", id: "dup_2", session: SESSION, ts: 25_001, pos: "20", text: "相同阶段回复" },
    ];
    const fullRows = foldConvEvents(dualBeyondWindow, "standard");
    assert.deepEqual(
      fullRows.filter((r) => r.kind === "assistant").map((r) => r.text),
      ["相同阶段回复", "相同阶段回复"],
    );
    let cache = null;
    let incRows = foldConvEvents([], "standard");
    for (let i = 1; i <= dualBeyondWindow.length; i += 1) {
      const step = foldConvEventsIncremental(cache, dualBeyondWindow.slice(0, i), "standard");
      cache = step.cache;
      incRows = step.rows;
    }
    assert.deepEqual(
      incRows.filter((r) => r.kind === "assistant").map((r) => r.text),
      ["相同阶段回复", "相同阶段回复"],
    );

    // Within 15s window, dual-ID echo still coalesces
    const dualWithinWindow: ConvEvent[] = [
      { kind: "assistant_message", id: "echo_1", session: SESSION, ts: 10_000, pos: "10", text: "短窗回声" },
      { kind: "assistant_message", id: "echo_2", session: SESSION, ts: 12_000, pos: "20", text: "短窗回声" },
    ];
    assert.equal(foldConvEvents(dualWithinWindow, "standard").filter((r) => r.kind === "assistant").length, 1);

    // Markdown CRLF + paragraph blank lines + lists + code blocks fidelity
    const mdPayload = "第一段：**关键状态**\r\n\r\n- 项目甲\r\n- 项目乙\r\n\r\n~~~js\r\nconsole.log(1);\r\n~~~";
    const mdHtml = renderTimeline(asyncMessagePair("md_fidelity", mdPayload, 30_000, 30, { serialized: true }), "standard");
    const mdPlain = mdHtml.replace(/<[^>]+>/g, "");
    assert.ok(mdHtml.includes("<strong>关键状态</strong>"));
    assert.ok(mdHtml.includes("<ul") && mdHtml.includes("项目甲") && mdHtml.includes("项目乙"));
    assert.ok(mdHtml.includes("<pre") && mdPlain.includes("console.log(1);"));
  });

  test("never swallows distinct adjacent assistant messages differing by Markdown spaces, indentation, hard breaks, or ZWJ emoji", () => {
    const pairs: ReadonlyArray<{ label: string; a: string; b: string }> = [
      { label: "markdown-heading", a: "# 计划", b: "#计划" },
      { label: "markdown-list", a: "- 完成任务", b: "-完成任务" },
      { label: "code-indent", a: "~~~python\nif done:\n  log()\nstop()\n~~~", b: "~~~python\nif done:\n  log()\n  stop()\n~~~" },
      { label: "hard-break", a: "一条  \n两条", b: "一条两条" },
      { label: "newline-vs-text", a: "第一批\n第二批", b: "第一批第二批" },
      { label: "code-literal", a: "令牌：`A B`", b: "令牌：`AB`" },
      { label: "joined-emoji", a: "学生：👩‍🎓", b: "学生：👩🎓" },
      { label: "spaces-in-identifier", a: "变量名：foo bar", b: "变量名：foobar" },
      { label: "two-words", a: "请保留 short cut", b: "请保留 shortcut" },
      { label: "split-address", a: "联系人：林 小陆", b: "联系人：林小陆" },
    ];

    for (const { label, a, b } of pairs) {
      const evs: ConvEvent[] = [
        { kind: "assistant_message", id: `p_${label}_1`, session: SESSION, ts: 40_000, pos: "10", text: a },
        { kind: "assistant_message", id: `p_${label}_2`, session: SESSION, ts: 40_500, pos: "20", text: b },
      ];
      const rows = foldConvEvents(evs, "standard");
      assert.deepEqual(
        rows.filter((r) => r.kind === "assistant").map((r) => r.text),
        [a, b],
        `${label}: both distinct messages must survive folding`,
      );
      const html = renderToStaticMarkup(React.createElement(ChatTimelineRows, { rows, subs: [], isWorking: false }));
      const bodies = extractAssistantBodies(html);
      assert.equal(bodies.length, 2, `${label}: real SSR must render 2 distinct assistant rows`);
    }
  });
});
