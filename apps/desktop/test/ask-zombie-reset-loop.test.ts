/**
 * Failing-first L2 regression suite for the Classic Ask Zombie Card & Bounce-Back Bug
 * (`B-ASK-01`..`B-ASK-06`).
 *
 * Companion bug ledger:
 *   `tests/bugs/ask-zombie-reset-loop-bugs.md`
 *   `tests/bugs/ask-zombie-reset-loop-bugs.test.ts`
 *
 * Run standalone:
 *   node --test apps/desktop/test/ask-zombie-reset-loop.test.ts
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import * as protocol from "@herdr-pocket/protocol";
import type { ConvEvent, ParsedQuestionItem } from "@herdr-pocket/protocol";
import { buildAskQuestionDeck, findOpenQuestionToolCallWithId } from "../src/lib/askQuestion.ts";
import { foldConvEvents } from "../src/lib/chatFold.ts";

const DESKTOP_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

function readDesktopFile(relPath: string): string {
  return readFileSync(path.resolve(DESKTOP_ROOT, relPath), "utf8");
}

function makeTwoQuestionAskCall(callId = "s6442:0"): ConvEvent {
  return {
    id: "s6442:c0",
    session: "antigravity:sess-1",
    ts: 1_796_273_189_000,
    kind: "tool_call",
    call_id: callId,
    name: "ask_question",
    input: {
      questions: JSON.stringify([
        {
          is_multi_select: false,
          question: "关于本地缓存占用过高的问题，希望怎么处理？",
          options: [
            "(Recommended) 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
            "只加固缓存上限与秒级回收（不改动远端协议）",
            "暂不动挂载配置，优先推进主线任务",
          ],
        },
        {
          is_multi_select: false,
          question: "本次独立建仓的范围是否包含额外子项目？",
          options: [
            "(Recommended) 仅迁移核心 5 个服务，其余仓库暂不动",
            "连同额外子项目一起镜像迁入",
          ],
        },
      ]),
    },
  };
}

test("B-ASK-01: drifted tool_result carrying A1/A2 ask answers closes open ask_question call and completes folded tool step", () => {
  const proto = protocol as Record<string, unknown>;
  assert.equal(
    typeof proto.isAskQuestionResultOutput,
    "function",
    "protocol must export isAskQuestionResultOutput to detect ask answers despite call_id drift",
  );
  const isAskQuestionResultOutput = proto.isAskQuestionResultOutput as (
    output: unknown,
    questions: readonly ParsedQuestionItem[],
  ) => boolean;

  const askCall = makeTwoQuestionAskCall("s6442:0");
  const parsedQs = protocol.parseAskQuestionInput(
    askCall.kind === "tool_call" ? askCall.input : undefined,
  ).questions;

  const driftedAnswerOutput =
    "Created At: 2026-12-03T12:48:30+08:00\n" +
    "Completed At: 2026-12-03T12:48:51+08:00\n" +
    "A1: (Recommended) 立即加固缓存上限与秒级回收，并检查是否可启用直写模式\n" +
    "A2: (Recommended) 仅迁移核心 5 个服务，其余仓库暂不动";

  assert.equal(isAskQuestionResultOutput(driftedAnswerOutput, parsedQs), true);

  // Strict false-positive guards: normal command/file outputs MUST NOT be misclassified as ask answers,
  // even when command stdout happens to echo an A1: line matching an option substring!
  assert.equal(
    isAskQuestionResultOutput(
      "Command exited with code 0.\n\nCommand output:\nA1: 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
      parsedQs,
    ),
    false,
  );
  assert.equal(
    isAskQuestionResultOutput("Showing lines 1-20 of 50\n1: A1: header", parsedQs),
    false,
  );
  assert.equal(isAskQuestionResultOutput("Showing binary file of type image/png", parsedQs), false);

  // Exact Antigravity FIFO off-by-one call_id drift sequence:
  const events: ConvEvent[] = [
    {
      id: "s6440:c0",
      session: "antigravity:sess-1",
      ts: 1_796_273_126_000,
      kind: "tool_call",
      call_id: "s6440:0",
      name: "run_command",
      input: { CommandLine: "ls -lh /tmp/cache" },
    },
    {
      id: "s6441",
      session: "antigravity:sess-1",
      ts: 1_796_273_188_000,
      kind: "tool_result",
      call_id: "s6438:0",
      name: "run_command",
      output: "Command exited with code 0.\n\nCommand output:\ntotal 0",
      is_error: false,
    },
    askCall,
    {
      id: "s6443",
      session: "antigravity:sess-1",
      ts: 1_796_273_331_000,
      kind: "tool_result",
      call_id: "s6440:0", // drifted call_id from earlier run_command!
      name: "run_command",
      output: driftedAnswerOutput,
      is_error: false,
    },
  ];

  // 1. findOpenQuestionToolCallWithId MUST recognize s6443 answered s6442:0 and return null!
  assert.equal(findOpenQuestionToolCallWithId(events), null);

  // 2. buildAskQuestionDeck MUST NOT resurrect a zombie Q1 card when agent is working!
  assert.equal(
    buildAskQuestionDeck({
      events,
      choiceLines: [],
      choices: [],
      agentStatus: "working",
    }),
    null,
  );

  // 3. foldConvEvents MUST attach s6443 to the ask_question step and mark it no longer running!
  const rows = foldConvEvents(events, "standard");
  const askSteps = rows.flatMap((r) =>
    r.kind === "tool"
      ? [r.step]
      : r.kind === "activity_group"
        ? r.tools
        : [],
  ).filter((s) => s.name === "ask_question");
  assert.equal(askSteps.length, 1);
  assert.equal(askSteps[0]!.running, false, "ask_question step must not stay spinning after drifted A1/A2 result");
  assert.equal(askSteps[0]!.result?.id, "s6443", "drifted A1/A2 result must pair with the open ask_question step");
});

test("B-ASK-02: answering the final question immediately forbids bouncing back to Question 1 even before tool_result arrives", () => {
  const proto = protocol as Record<string, unknown>;
  assert.equal(
    typeof proto.shouldMarkAskCallSubmitted,
    "function",
    "protocol must export shouldMarkAskCallSubmitted",
  );
  const shouldMarkAskCallSubmitted = proto.shouldMarkAskCallSubmitted as (
    action: "select" | "writein" | "enter" | "esc" | "left" | "right",
    deck: { currentQuestionIndex: number; totalQuestions: number; multiSelect: boolean; isSubmitStep?: boolean },
  ) => boolean;

  const askCall = makeTwoQuestionAskCall("s6442:0");
  const events: ConvEvent[] = [askCall];

  // Step 1: Q1 live menu is displayed.
  const q1Lines = [
    "? 关于本地缓存占用过高的问题，希望怎么处理？",
    "❯ (Recommended) 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
    "  只加固缓存上限与秒级回收（不改动远端协议）",
    "  暂不动挂载配置，优先推进主线任务",
    "  Other",
  ];
  const q1Deck = buildAskQuestionDeck({
    events,
    choiceLines: q1Lines,
    choices: protocol.parseTerminalChoices(q1Lines),
    agentStatus: "blocked",
  });
  assert.ok(q1Deck);
  assert.equal(q1Deck.terminalMenuSynced, true);
  assert.equal(q1Deck.currentQuestionIndex, 0);
  assert.equal(q1Deck.totalQuestions, 2);
  assert.equal(shouldMarkAskCallSubmitted("select", q1Deck), false, "clicking Q1 of 2 must NOT mark call submitted");

  // Step 2: Terminal advances to Q2 live menu.
  const q2Lines = [
    "? 本次独立建仓的范围是否包含额外子项目？",
    "❯ (Recommended) 仅迁移核心 5 个服务，其余仓库暂不动",
    "  连同额外子项目一起镜像迁入",
    "  Other",
  ];
  const q2Deck = buildAskQuestionDeck({
    events,
    choiceLines: q2Lines,
    choices: protocol.parseTerminalChoices(q2Lines),
    agentStatus: "blocked",
    seenLiveMenuCallId: "s6442:0",
  } as Parameters<typeof buildAskQuestionDeck>[0]);
  assert.ok(q2Deck);
  assert.equal(q2Deck.currentQuestionIndex, 1);
  assert.equal(shouldMarkAskCallSubmitted("select", q2Deck), true, "clicking Q2 of 2 MUST mark call submitted");

  // Step 3: User clicked Q2 Option 1 -> CLI closes choice menu (`choices: []`), tool_result has NOT arrived yet, agent is working.
  // Deck MUST return null and NEVER bounce back to Q1 (`问题 1 / 2`)!
  const postSubmitDeck = buildAskQuestionDeck({
    events,
    choiceLines: [],
    choices: [],
    agentStatus: "working",
    submittedCallId: "s6442:0",
    seenLiveMenuCallId: "s6442:0",
  } as Parameters<typeof buildAskQuestionDeck>[0]);
  assert.equal(postSubmitDeck, null, "post-submit empty terminal must NEVER bounce back to Question 1 fallback");

  // Even when `agentStatus` lags at `"blocked"` briefly after final-step submit and menu is gone,
  // `submittedCallId` ALONE (even without `seenLiveMenuCallId`) MUST suppress fake Q1!
  const laggingBlockedDeck = buildAskQuestionDeck({
    events,
    choiceLines: [],
    choices: [],
    agentStatus: "blocked",
    submittedCallId: "s6442:0",
    seenLiveMenuCallId: null,
  } as Parameters<typeof buildAskQuestionDeck>[0]);
  assert.equal(laggingBlockedDeck, null);
});

test("B-ASK-03: live-menu-closed lock prevents Q1 flicker during repaint while preserving Claude Code Submit answers step", () => {
  const askCall = makeTwoQuestionAskCall("call-multi-2");
  const events: ConvEvent[] = [askCall];

  // 1. Mid-transition empty frame after Q1 live menu was already shown -> MUST return null (never resurrect clickable Q1!).
  const midGap = buildAskQuestionDeck({
    events,
    choiceLines: [],
    choices: [],
    agentStatus: "working",
    seenLiveMenuCallId: "call-multi-2",
  } as Parameters<typeof buildAskQuestionDeck>[0]);
  assert.equal(midGap, null, "empty poll after seeing live terminal menu must not resurrect unsynced Q1 fallback");

  // 2. Claude Code extra "Submit answers" confirmation step STILL renders even after Q2 set submittedCallId!
  const submitLines = ["Ready to submit your answers?", "❯ 1. Submit answers", "  2. Cancel"];
  const submitDeck = buildAskQuestionDeck({
    events,
    choiceLines: submitLines,
    choices: protocol.parseTerminalChoices(submitLines),
    agentStatus: "blocked",
    submittedCallId: "call-multi-2",
    seenLiveMenuCallId: "call-multi-2",
  } as Parameters<typeof buildAskQuestionDeck>[0]);
  assert.ok(submitDeck, "live terminal Submit answers step must still render even after final question was answered");
  assert.equal(submitDeck.isSubmitStep, true);
  assert.equal(submitDeck.terminalMenuSynced, true);
});

test("B-ASK-04: non-empty working terminal screen without interactive prompt chrome suppresses zombie fallback even before any click", () => {
  const proto = protocol as Record<string, unknown>;
  assert.equal(
    typeof proto.terminalScreenShowsInteractivePrompt,
    "function",
    "protocol must export terminalScreenShowsInteractivePrompt",
  );
  const terminalScreenShowsInteractivePrompt = proto.terminalScreenShowsInteractivePrompt as (
    lines: readonly string[],
  ) => boolean;

  const workingScreen = [
    "● Read(storage_settings.py)",
    "  ⎿  Read 85 lines (ctrl+o to collapse)",
    "⣯ Inspecting cache eviction flags... (esc to cancel) 16s",
    "────────────────────────────────────────────",
    ">",
    "Gemini 4 · 5% ctx · working",
  ];
  assert.equal(
    terminalScreenShowsInteractivePrompt(workingScreen),
    false,
    "active working spinner with (esc to cancel) must NOT be treated as an interactive choice prompt",
  );

  const askCall = makeTwoQuestionAskCall("s6442:0");
  const deckOnWorkingScreen = buildAskQuestionDeck({
    events: [askCall],
    choiceLines: workingScreen,
    choices: [],
    agentStatus: "working",
  });
  assert.equal(
    deckOnWorkingScreen,
    null,
    "live working terminal screen with no interactive prompt must suppress unsynced fallback card",
  );

  // Genuine unparsed interactive prompt screen still reports true.
  const promptScreen = [
    "Choose deployment strategy:",
    "Enter to select · Use arrow keys to navigate · Esc to cancel",
  ];
  assert.equal(terminalScreenShowsInteractivePrompt(promptScreen), true);
});

test("B-ASK-05: custom write-in answers and Esc cancellation close/suppress zombie Ask cards cleanly", () => {
  const proto = protocol as Record<string, unknown>;
  const isAskQuestionResultOutput = proto.isAskQuestionResultOutput as (
    output: unknown,
    questions: readonly ParsedQuestionItem[],
  ) => boolean;
  const shouldMarkAskCallSubmitted = proto.shouldMarkAskCallSubmitted as (
    action: "select" | "writein" | "enter" | "esc" | "left" | "right",
    deck: { currentQuestionIndex: number; totalQuestions: number; multiSelect: boolean; isSubmitStep?: boolean },
  ) => boolean;

  const askCall = makeTwoQuestionAskCall("s7000:0");
  const parsedQs = protocol.parseAskQuestionInput(
    askCall.kind === "tool_call" ? askCall.input : undefined,
  ).questions;

  // Custom free-text answers in A1:/A2: format still close drifted ask_question calls.
  const customOut =
    "Created At: 2026-12-03T12:48:30+08:00\n" +
    "Completed At: 2026-12-03T12:49:00+08:00\n" +
    "A1: 先暂停大文件下载再清理缓存\n" +
    "A2: 暂不迁入任何额外子项目";
  assert.equal(isAskQuestionResultOutput(customOut, parsedQs), true);
  assert.equal(
    findOpenQuestionToolCallWithId([
      askCall,
      { id: "s7001", session: "antigravity:sess-1", ts: 2000, kind: "tool_result", call_id: "s6998:0", name: "run_command", output: customOut, is_error: false },
    ]),
    null,
  );

  assert.equal(
    shouldMarkAskCallSubmitted("esc", { currentQuestionIndex: 0, totalQuestions: 2, multiSelect: false }),
    true,
    "Esc must always mark the ask call submitted/cancelled",
  );
  assert.equal(
    shouldMarkAskCallSubmitted("left", { currentQuestionIndex: 1, totalQuestions: 2, multiSelect: false }),
    false,
  );
  assert.equal(
    shouldMarkAskCallSubmitted("right", { currentQuestionIndex: 0, totalQuestions: 2, multiSelect: false }),
    false,
  );
});

test("B-ASK-06: source & CSS guardrails enforce Ask lifecycle tracking, structured telemetry, nowrap 推荐 badge, and stacked long options", () => {
  const agentsViewSrc = readDesktopFile("src/views/AgentsView.tsx");
  const askDeckSrc = readDesktopFile("src/components/AskQuestionDeck.tsx");
  const chatToolsCss = readDesktopFile("src/styles/chat-tools.css");

  // 1. AgentsView wires seenLiveMenuCallId, submittedAskCallId, shouldMarkAskCallSubmitted, and structured ask telemetry.
  assert.ok(agentsViewSrc.includes("seenLiveMenuCallId"), "AgentsView must track seenLiveMenuCallId");
  assert.ok(agentsViewSrc.includes("submittedAskCallId"), "AgentsView must track submittedAskCallId");
  assert.ok(agentsViewSrc.includes("shouldMarkAskCallSubmitted("), "AgentsView must call shouldMarkAskCallSubmitted");
  assert.ok(/logAction\s*\(\s*["']ask["']/.test(agentsViewSrc), "AgentsView must emit structured ask telemetry");

  // 2. AskQuestionDeck switches to single-column stacked layout when options are long.
  assert.ok(askDeckSrc.includes("is-stacked"), "AskQuestionDeck must apply is-stacked for long option labels");

  // 3. Inline `.chat-q-rec` badge never breaks vertically into two stacked lines ("推\n荐").
  const recRuleMatch = /\.chat-q-rec\s*\{([^}]*)\}/.exec(chatToolsCss);
  assert.ok(recRuleMatch, "expected .chat-q-rec CSS rule in chat-tools.css");
  assert.ok(/white-space\s*:\s*nowrap/.test(recRuleMatch[1]!), ".chat-q-rec must set white-space: nowrap");
  assert.ok(/flex-shrink\s*:\s*0/.test(recRuleMatch[1]!), ".chat-q-rec must set flex-shrink: 0");

  // 4. Stacked `.ask-deck-options.is-stacked` rule exists in chat-tools.css.
  assert.ok(
    /\.ask-deck-options\.is-stacked\s*\{[^}]*grid-template-columns\s*:\s*1fr/.test(chatToolsCss),
    "chat-tools.css must define .ask-deck-options.is-stacked with grid-template-columns: 1fr",
  );
});

test("B-ASK-07 (Extreme): exhaustive truth tables for isAskQuestionResultOutput, terminalScreenShowsInteractivePrompt, shouldMarkAskCallSubmitted & shouldSuppressAskFallback", () => {
  const {
    isAskQuestionResultOutput,
    terminalScreenShowsInteractivePrompt,
    shouldMarkAskCallSubmitted,
    shouldSuppressAskFallback,
  } = protocol;

  const twoQs = protocol.parseAskQuestionInput(
    makeTwoQuestionAskCall("c-ext").kind === "tool_call"
      ? (makeTwoQuestionAskCall("c-ext") as Extract<ConvEvent, { kind: "tool_call" }>).input
      : undefined,
  ).questions;
  const shortYesNoQs: ParsedQuestionItem[] = [
    {
      question: "继续吗？",
      multiSelect: false,
      options: [
        { title: "是", recommended: true, isWriteIn: false, rawLabel: "(Recommended) 是" },
        { title: "否", recommended: false, isWriteIn: false, rawLabel: "否" },
      ],
    },
  ];

  // 1. isAskQuestionResultOutput exhaustive positive & negative matrix
  for (const bad of [
    null,
    undefined,
    0,
    42,
    true,
    "",
    "   \n  ",
    [],
    ["A1: x"],
    {},
    { answers: {} },
    { answers: [] },
    "{}",
    '{"answers":{}}',
    "{not-valid-json",
    "Created At: 2026-12-03T12:00:00Z\nCompleted At: 2026-12-03T12:00:01Z",
    "A2: missing A1 line",
    "A2: first\nA3: second",
    "A2: 仅迁移核心 5 个服务，其余仓库暂不动",
    "A1: unrelated single line for two-question ask",
    "random log line\nA1: unrelated text",
    "Command exited with code 0.\n\nCommand output:\nA1: 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
    "Command exited with code -1\nA1: 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
    "Command output:\nA1: 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
    "Showing lines 1-5 of 10\nA1: 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
    "Showing binary file of type image/png",
    "Made 1 replacement in foo.ts\nA1: 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
    "Created file.\nA1: 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
    "No matches found\nA1: 立即加固缓存上限与秒级回收，并检查是否可启用直写模式",
  ]) {
    assert.equal(
      isAskQuestionResultOutput(bad, twoQs),
      false,
      `expected false for non-ask output: ${JSON.stringify(bad)}`,
    );
  }

  for (const good of [
    { answers: { q1: "方案一" } },
    { answers: ["方案一"] },
    '{"answers":{"q1":"方案一"}}',
    '{"answers":["方案一"]}',
    "User has answered your questions: Q1=A",
    "Created At: 2026-12-03T12:00:00Z\nUser answered: option 1",
    "User cancelled",
    "User declined",
    "Cancelled by user",
    "Question cancelled",
    "Ask cancelled",
    "Q1: 关于本地缓存\nA1: 自定义内容\nQ2: 范围\nA2: 自定义内容二",
    "A1: 自定义内容\nA2: 仅迁移核心 5 个服务，其余仓库暂不动",
  ]) {
    assert.equal(
      isAskQuestionResultOutput(good, twoQs),
      true,
      `expected true for valid ask output: ${JSON.stringify(good)}`,
    );
  }

  // Short 1-char exact option match (even alongside header prose where allStructuredLines=false) + single-question custom write-in
  assert.equal(isAskQuestionResultOutput("A1: 是", shortYesNoQs), true);
  assert.equal(isAskQuestionResultOutput("Answer summary:\nA1: 是", shortYesNoQs), true);
  assert.equal(isAskQuestionResultOutput("A1: 我的自由回答", shortYesNoQs), true);
  assert.equal(isAskQuestionResultOutput("普通日志行\nA1: 可能是别的", shortYesNoQs), false);

  // Two questions with IDENTICAL options ("是"/"否") and shared 12-char prefix MUST still distinguish Q2 from Q1 via exact question match!
  const sharedPrefixYesNoCall: ConvEvent = {
    id: "sp-1",
    session: "s1",
    ts: 1000,
    kind: "tool_call",
    call_id: "sp-call-1",
    name: "ask_question",
    input: {
      questions: JSON.stringify([
        { question: "关于本次发布配置项检查，是否启用方案甲？", options: ["是", "否"] },
        { question: "关于本次发布配置项检查，是否启用方案乙？", options: ["是", "否"] },
      ]),
    },
  };
  const q2YesNoLines = ["? 关于本次发布配置项检查，是否启用方案乙？", "❯ 是", "  否"];
  const q2YesNoDeck = buildAskQuestionDeck({
    events: [sharedPrefixYesNoCall],
    choiceLines: q2YesNoLines,
    choices: protocol.parseTerminalChoices(q2YesNoLines),
    agentStatus: "blocked",
  });
  assert.ok(q2YesNoDeck);
  assert.equal(q2YesNoDeck.currentQuestionIndex, 1, "shared-prefix yes/no Q2 must match index 1, not tie with Q1");
  assert.equal(q2YesNoDeck.question, "关于本次发布配置项检查，是否启用方案乙？");

  // 2. terminalScreenShowsInteractivePrompt exhaustive positive & negative matrix
  assert.equal(terminalScreenShowsInteractivePrompt([]), false);
  assert.equal(terminalScreenShowsInteractivePrompt(["   ", "\x1b[32m   \x1b[0m"]), false);
  for (const glyph of ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷", "⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏", "✢", "✶", "✳", "✻", "✽"]) {
    assert.equal(
      terminalScreenShowsInteractivePrompt([`${glyph} Working on task... (esc to cancel)`]),
      false,
      `spinner ${glyph} with (esc to cancel) must NOT trigger interactive prompt`,
    );
  }
  assert.equal(
    terminalScreenShowsInteractivePrompt(["? Old question from scrollback", "⣯ Now working on answer..."]),
    false,
    "question line above an active working spinner must return false",
  );
  assert.equal(
    terminalScreenShowsInteractivePrompt(["? Old question from scrollback", ">"]),
    false,
    "question line above bare idle composer prompt must return false",
  );
  assert.equal(
    terminalScreenShowsInteractivePrompt(["? Which branch to deploy?", "  Wait for selection..."]),
    true,
    "active ? question line near bottom without spinner or bare composer must return true",
  );
  for (const promptLine of [
    "Enter to select · Esc to cancel",
    "Enter to submit",
    "Space to toggle",
    "Use arrow keys to navigate",
    "↑/↓ move",
    "←/→ switch question",
    "Press a number to choose",
    "Type your own answer",
    "Submit answers",
    "Question 2 of 3",
    "Question 1/2",
    "Continue? [y/n]",
    "Proceed (y/n)",
    "Do you want to proceed?",
    "Allow once",
    "Permission required",
    "按数字选择",
    "输入你的回答",
    "确认提交",
  ]) {
    assert.equal(
      terminalScreenShowsInteractivePrompt([promptLine]),
      true,
      `expected interactive prompt cue to return true: ${promptLine}`,
    );
  }

  // 3. shouldMarkAskCallSubmitted full truth table
  assert.equal(shouldMarkAskCallSubmitted("select", { currentQuestionIndex: 0, totalQuestions: 1, multiSelect: false }), true);
  assert.equal(shouldMarkAskCallSubmitted("select", { currentQuestionIndex: 0, totalQuestions: 1, multiSelect: true }), false);
  assert.equal(shouldMarkAskCallSubmitted("select", { currentQuestionIndex: 1, totalQuestions: 2, multiSelect: true }), false);
  assert.equal(shouldMarkAskCallSubmitted("select", { currentQuestionIndex: 1, totalQuestions: 2, multiSelect: true, isSubmitStep: true }), true);
  assert.equal(shouldMarkAskCallSubmitted("writein", { currentQuestionIndex: 0, totalQuestions: 2, multiSelect: false }), false);
  assert.equal(shouldMarkAskCallSubmitted("writein", { currentQuestionIndex: 1, totalQuestions: 2, multiSelect: false }), true);
  assert.equal(shouldMarkAskCallSubmitted("writein", { currentQuestionIndex: 0, totalQuestions: 2, multiSelect: false, isSubmitStep: true }), true);
  assert.equal(shouldMarkAskCallSubmitted("enter", { currentQuestionIndex: 0, totalQuestions: 2, multiSelect: true }), false);
  assert.equal(shouldMarkAskCallSubmitted("enter", { currentQuestionIndex: 1, totalQuestions: 2, multiSelect: true }), true);
  assert.equal(shouldMarkAskCallSubmitted("enter", { currentQuestionIndex: 0, totalQuestions: 2, multiSelect: false, isSubmitStep: true }), true);
  assert.equal(shouldMarkAskCallSubmitted("esc", { currentQuestionIndex: 0, totalQuestions: 3, multiSelect: true }), true);
  assert.equal(shouldMarkAskCallSubmitted("left", { currentQuestionIndex: 1, totalQuestions: 2, multiSelect: false, isSubmitStep: true }), false);
  assert.equal(shouldMarkAskCallSubmitted("right", { currentQuestionIndex: 0, totalQuestions: 2, multiSelect: false, isSubmitStep: true }), false);

  // 4. shouldSuppressAskFallback full truth table
  assert.equal(
    shouldSuppressAskFallback({
      callId: undefined,
      agentStatus: "blocked",
      hasQuestionInteraction: false,
      choiceLines: [],
      submittedCallId: "__submitted__",
      seenLiveMenuCallId: null,
    }),
    true,
  );
  assert.equal(
    shouldSuppressAskFallback({
      callId: "new-call-2",
      agentStatus: "blocked",
      hasQuestionInteraction: false,
      choiceLines: [],
      submittedCallId: "old-call-1",
      seenLiveMenuCallId: "old-call-1",
    }),
    false,
    "locks from an older callId must NEVER suppress a brand-new ask_question call",
  );
  assert.equal(
    shouldSuppressAskFallback({
      callId: "c1",
      agentStatus: "blocked",
      hasQuestionInteraction: true,
      choiceLines: [],
      submittedCallId: null,
      seenLiveMenuCallId: "c1",
    }),
    false,
    "active hostd question interaction overrides seenLiveMenuCallId lock",
  );
  assert.equal(
    shouldSuppressAskFallback({
      callId: "c1",
      agentStatus: "blocked",
      hasQuestionInteraction: false,
      choiceLines: ["● Read(a.ts)", "⣯ Working..."],
      submittedCallId: null,
      seenLiveMenuCallId: null,
    }),
    false,
    "agentStatus=blocked must NOT be suppressed by Rule 3 working-screen check alone",
  );
  assert.equal(
    shouldSuppressAskFallback({
      callId: "c1",
      agentStatus: "working",
      hasQuestionInteraction: true,
      choiceLines: ["● Read(a.ts)", "⣯ Working..."],
      submittedCallId: null,
      seenLiveMenuCallId: null,
    }),
    false,
    "hasQuestionInteraction=true must NOT be suppressed by Rule 3 working-screen check",
  );
  assert.equal(
    shouldSuppressAskFallback({
      callId: "c1",
      agentStatus: "working",
      hasQuestionInteraction: false,
      choiceLines: ["Enter to select · ↑/↓ to navigate"],
      submittedCallId: null,
      seenLiveMenuCallId: null,
    }),
    false,
    "working terminal screen with genuine interactive prompt chrome must NOT be suppressed",
  );
});

test("B-ASK-08 (Extreme): parallel unrelated tool_result keeps ask open, sequential asks isolate cleanly, and 3000-step multi-harness chaos fuzz guarantees 0 zombie bounces", () => {
  const { parseTerminalChoices, shouldMarkAskCallSubmitted } = protocol;

  // 1. Unrelated run_command tool_result arriving while ask_question is genuinely open MUST NOT close it or hijack foldConvEvents.
  const runCall: ConvEvent = {
    id: "e1",
    session: "s1",
    ts: 100,
    kind: "tool_call",
    call_id: "cmd-1",
    name: "run_command",
    input: { CommandLine: "echo hi" },
  };
  const askCall = makeTwoQuestionAskCall("ask-1");
  const unrelatedRes: ConvEvent = {
    id: "e2",
    session: "s1",
    ts: 200,
    kind: "tool_result",
    call_id: "cmd-1",
    name: "run_command",
    output: "Command exited with code 0.\n\nCommand output:\nhi",
    is_error: false,
  };
  assert.equal(findOpenQuestionToolCallWithId([runCall, askCall, unrelatedRes])?.callId, "ask-1");
  const foldedParallel = foldConvEvents([runCall, askCall, unrelatedRes], "standard");
  const parallelSteps = foldedParallel.flatMap((r) =>
    r.kind === "tool" ? [r.step] : r.kind === "activity_group" ? r.tools : [],
  );
  const parallelAsk = parallelSteps.find((s) => s.callId === "ask-1");
  const parallelRun = parallelSteps.find((s) => s.callId === "cmd-1");
  assert.equal(parallelAsk?.running, true, "unrelated run_command result must leave open ask_question running");
  assert.equal(parallelRun?.running, false, "run_command result must still pair with its own cmd-1 step");

  // 2. Sequential asks: first answered via name="ask_question" with mismatched call_id, second still open.
  const ask2 = makeTwoQuestionAskCall("ask-2");
  const namedRes: ConvEvent = {
    id: "e3",
    session: "s1",
    ts: 300,
    kind: "tool_result",
    call_id: "drifted-other-id",
    name: "ask_question",
    output: "ok",
    is_error: false,
  };
  assert.equal(findOpenQuestionToolCallWithId([askCall, namedRes]), null);
  assert.equal(findOpenQuestionToolCallWithId([askCall, namedRes, ask2])?.callId, "ask-2");

  // 3. 3,000-step deterministic multi-harness chaos fuzz:
  //    Simulates Antigravity (1Q/2Q/3Q, drifted/normal results, write-in, Esc), Claude Code (multi-select + Submit step),
  //    Codex & OMP across rapid clicks, mid-transition empty repaint frames, lagging blocked status, and working screens.
  let seed = 0xa5c0_9137;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  for (let trial = 0; trial < 3000; trial += 1) {
    const numQ = 1 + (rnd() % 3); // 1, 2, or 3 questions
    const multiSelect = (rnd() & 3) === 0;
    const hasSubmitScreen = (rnd() & 1) === 1;
    const callId = `fuzz-ask-${trial}`;
    const questions = Array.from({ length: numQ }, (_, qi) => ({
      question: `Fuzz question ${qi + 1} for trial ${trial}?`,
      is_multi_select: multiSelect,
      options: [
        `(Recommended) Alpha option ${trial}_${qi}_1`,
        `Beta option ${trial}_${qi}_2`,
        "Other",
      ],
    }));
    const callEv: ConvEvent = {
      id: `tc-${trial}`,
      session: "fuzz:s1",
      ts: 1000 + trial * 10,
      kind: "tool_call",
      call_id: callId,
      name: multiSelect ? "AskUserQuestion" : "ask_question",
      input: { questions: JSON.stringify(questions) },
    };

    let seenLiveMenuCallId: string | null = null;
    let submittedCallId: string | null = null;
    let events: ConvEvent[] = [callEv];

    // Walk through every question live
    for (let qi = 0; qi < numQ; qi += 1) {
      const q = questions[qi]!;
      const screen = multiSelect
        ? [q.question, `❯ 1. [ ] ${q.options[0]}`, `  2. [ ] ${q.options[1]}`, "  3. [ ] Other"]
        : [`? ${q.question}`, `❯ ${q.options[0]}`, `  ${q.options[1]}`, "  Other"];
      const deck = buildAskQuestionDeck({
        events,
        choiceLines: screen,
        choices: parseTerminalChoices(screen),
        agentStatus: "blocked",
        submittedCallId,
        seenLiveMenuCallId,
      });
      assert.ok(deck, `trial ${trial} q${qi}: live menu must render`);
      assert.equal(deck.currentQuestionIndex, qi, `trial ${trial} q${qi}: must match question index`);
      assert.equal(deck.terminalMenuSynced, true);
      seenLiveMenuCallId = deck.callId ?? seenLiveMenuCallId;

      if (multiSelect) {
        // Clicking checkbox never marks submitted; pressing Enter on final question does.
        assert.equal(shouldMarkAskCallSubmitted("select", deck), false);
        if (shouldMarkAskCallSubmitted("enter", deck)) submittedCallId = deck.callId || "__submitted__";
      } else {
        const action = (rnd() & 7) === 0 ? "writein" : "select";
        if (shouldMarkAskCallSubmitted(action, deck)) submittedCallId = deck.callId || "__submitted__";
      }

      // Simulate transient mid-transition empty repaint frame between questions -> MUST NEVER bounce back to Q1!
      if (qi + 1 < numQ) {
        const gapDeck = buildAskQuestionDeck({
          events,
          choiceLines: [],
          choices: [],
          agentStatus: "working",
          submittedCallId,
          seenLiveMenuCallId,
        });
        assert.equal(gapDeck, null, `trial ${trial} q${qi}: empty repaint gap must NEVER bounce back to Q1`);
      }
    }

    // Optional Claude Code Submit answers step after final question
    if (hasSubmitScreen) {
      const subLines = ["Ready to submit?", "❯ 1. Submit answers", "  2. Cancel"];
      const subDeck = buildAskQuestionDeck({
        events,
        choiceLines: subLines,
        choices: parseTerminalChoices(subLines),
        agentStatus: "blocked",
        submittedCallId,
        seenLiveMenuCallId,
      });
      assert.ok(subDeck && subDeck.isSubmitStep === true, `trial ${trial}: live Submit answers screen must remain accessible`);
      assert.equal(shouldMarkAskCallSubmitted("select", subDeck), true);
      submittedCallId = subDeck.callId || "__submitted__";
    }

    // Post-submit: terminal menu is closed, tool_result has NOT arrived yet, status may be working OR lagging blocked -> MUST BE NULL!
    for (const status of ["working", "blocked"] as const) {
      const postDeck = buildAskQuestionDeck({
        events,
        choiceLines: status === "working" ? ["⣯ Thinking... (esc to cancel)", ">"] : [],
        choices: [],
        agentStatus: status,
        submittedCallId,
        seenLiveMenuCallId,
      });
      assert.equal(postDeck, null, `trial ${trial}: zombie Q1 resurrected post-submit under status=${status}`);
    }

    // Drifted tool_result arrives with wrong call_id & wrong name -> MUST close open call even with fresh locks!
    const driftedOut =
      "Created At: 2026-12-03T12:48:30+08:00\n" +
      questions.map((q, idx) => `A${idx + 1}: ${q.options[0]}`).join("\n");
    events = [
      ...events,
      {
        id: `tr-${trial}`,
        session: "fuzz:s1",
        ts: 1005 + trial * 10,
        kind: "tool_result",
        call_id: `drifted-prev-${trial}`,
        name: "run_command",
        output: driftedOut,
        is_error: false,
      },
    ];
    assert.equal(findOpenQuestionToolCallWithId(events), null, `trial ${trial}: drifted result must close open call`);
    assert.equal(
      buildAskQuestionDeck({ events, choiceLines: [], choices: [], agentStatus: "working" }),
      null,
      `trial ${trial}: deck must stay null after drifted result`,
    );
  }
});
