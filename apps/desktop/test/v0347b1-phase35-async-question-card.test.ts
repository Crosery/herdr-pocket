/**
 * Permanent L2 regression & property-based test suite for Desktop
 * `request_user_input_async` (Track P3.5-C).
 *
 * Covers:
 *  - `isAsyncQuestionToolName` / `isSupportedQuestionToolName` / `isQuestionToolName`
 *  - `isAsyncQuestionAcceptedOutput` positive & negative truth tables
 *  - `findOpenQuestionToolCallWithId` async persistence vs sync closure invariants
 *  - `buildAskQuestionDeck` working-screen anti-false-suppression + terminal zombie guards
 *  - `asyncMessageReply` + `resolveAsyncQuestionOptionReply` / `resolveAsyncQuestionWriteInReply`
 *  - Seeded property-based simulation across async & sync conversation streams
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  parseTerminalChoices,
  terminalScreenShowsInteractivePrompt,
  type AgentInteraction,
  type ConvEvent,
} from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (url.endsWith(".tsx")) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { AskQuestionDeck } = await import("../src/components/AskQuestionDeck.tsx");
import {
  buildAskQuestionDeck,
  findOpenQuestionToolCall,
  findOpenQuestionToolCallWithId,
  isAsyncQuestionAcceptedOutput,
  isAsyncQuestionToolName,
  isQuestionToolName,
  isSupportedQuestionToolName,
  resolveAsyncQuestionOptionReply,
  resolveAsyncQuestionWriteInReply,
} from "../src/lib/askQuestion.ts";

function makeAsyncQuestionCall(
  callId = "call-async-1",
  name = "request_user_input_async",
): ConvEvent {
  return {
    id: `ev-${callId}`,
    session: "codex:sess-async",
    ts: 1_796_400_000_000,
    kind: "tool_call",
    call_id: callId,
    name,
    input: {
      questions: [
        {
          id: "deploy_strategy",
          header: "发布策略",
          question: "这次改动希望如何灰度上线？",
          options: [
            { label: "Canary 10% (Recommended)", description: "先放量 10% 观察 15 分钟" },
            { label: "全量发布", description: "直接切全部节点" },
            { label: "Write-in...", description: "自定义发布节奏" },
          ],
        },
        {
          id: "run_e2e",
          header: "回归检查",
          question: "是否同步触发端到端回归？",
          options: [
            { label: "是，全量跑一遍 (Recommended)", description: "耗时约 4 分钟" },
            { label: "仅跑核心冒烟", description: "耗时约 45 秒" },
          ],
        },
      ],
    },
  };
}

function makeSyncQuestionCall(callId = "call-sync-1", name = "request_user_input"): ConvEvent {
  return {
    id: `ev-${callId}`,
    session: "codex:sess-sync",
    ts: 1_796_400_000_000,
    kind: "tool_call",
    call_id: callId,
    name,
    input: {
      questions: [
        {
          header: "同步确认",
          question: "确认继续构建？",
          options: [
            { label: "继续 (Recommended)", description: "执行构建" },
            { label: "取消", description: "停止操作" },
          ],
        },
      ],
    },
  };
}

test("isAsyncQuestionToolName, isSupportedQuestionToolName & isQuestionToolName recognize namespace/case variants strictly", () => {
  const asyncPositive = [
    "request_user_input_async",
    "  REQUEST_USER_INPUT_ASYNC  ",
    "Request_User_Input_Async",
    "functions.request_user_input_async",
    "codex:request_user_input_async",
    "mcp__codex__request_user_input_async",
    "mcp__my_server__request_user_input_async",
    "tools/request_user_input_async",
    "default_api.request_user_input_async",
  ];
  for (const name of asyncPositive) {
    assert.equal(isAsyncQuestionToolName(name), true, `expected async true for ${name}`);
    assert.equal(isSupportedQuestionToolName(name), true, `expected supported true for ${name}`);
    assert.equal(isQuestionToolName(name), true, `expected isQuestionToolName true for ${name}`);
  }

  const syncOnly = ["request_user_input", "ask_question", "AskUserQuestion", "ask_user_question", "ask"];
  for (const name of syncOnly) {
    assert.equal(isAsyncQuestionToolName(name), false, `sync tool must NOT match async: ${name}`);
    assert.equal(isSupportedQuestionToolName(name), true, `sync tool must remain supported: ${name}`);
    assert.equal(isQuestionToolName(name), true, `sync tool must remain recognized: ${name}`);
  }

  const nonQuestion = [
    null,
    undefined,
    "",
    "   ",
    "exec_command",
    "shell",
    "read_file",
    "my_request_user_input_async",
    "request_user_input_async_status",
    "request_user_input_async2",
    "request_user_input_async.extra",
  ];
  for (const name of nonQuestion) {
    assert.equal(isAsyncQuestionToolName(name), false, `expected async false for ${String(name)}`);
    assert.equal(isSupportedQuestionToolName(name), false, `expected supported false for ${String(name)}`);
    assert.equal(isQuestionToolName(name), false, `expected isQuestionToolName false for ${String(name)}`);
  }
});

test("isAsyncQuestionAcceptedOutput accurately distinguishes pending acceptance receipts from real answers, cancellations & errors", () => {
  const validReceipts: unknown[] = [
    { accepted: true },
    '{"accepted":true}',
    '{"accepted":true,"status":"pending"}',
    '{"accepted":true,"status":"queued","request_id":"req_123"}',
    '{"accepted":true,"status":"accepted","id":"q-7"}',
    '{"status":"pending"}',
    '{"status":"queued"}',
    '{"status":"accepted"}',
    '{"status":"pending","ok":true}',
    '{"accepted":true,"answers":{}}',
    '{"accepted":true,"answers":[]}',
    '{"accepted":true,"answer":""}',
    '{"accepted":true,"answer":null}',
    '{"accepted":true,"message":"Waiting for user response"}',
    'Created At: 2026-12-26T08:00:00Z\nCompleted At: 2026-12-26T08:00:01Z\n{"accepted":true,"request_id":"req_9"}',
    JSON.stringify('{"accepted":true,"status":"pending"}'),
    { content: [{ type: "text", text: '{"accepted":true,"status":"pending"}' }] },
    "accepted: true",
    "accepted: true, status: pending",
    "accepted=true; request_id=req-42",
  ];
  for (const receipt of validReceipts) {
    assert.equal(
      isAsyncQuestionAcceptedOutput(receipt),
      true,
      `expected accepted output=true for ${JSON.stringify(receipt)}`,
    );
  }

  const nonReceipts: unknown[] = [
    null,
    undefined,
    "",
    "   ",
    0,
    42,
    true,
    false,
    [],
    {},
    '{"ok":true}',
    '{"accepted":false}',
    '{"accepted":false,"status":"pending"}',
    '{"accepted":true,"ok":false}',
    '{"status":"pending","ok":false}',
    '{"accepted":true,"error":"dialog unavailable"}',
    '{"accepted":true,"is_error":true}',
    { content: [{ type: "text", text: '{"accepted":true}' }], isError: true },
    '{"accepted":true,"answers":{"deploy_strategy":"Canary 10%"}}',
    '{"accepted":true,"answers":["Canary 10%"]}',
    '{"accepted":true,"answer":"Canary 10%"}',
    '{"accepted":true,"selected":"Canary 10%"}',
    '{"accepted":true,"selected":["Canary 10%"]}',
    '{"accepted":true,"response":"Canary 10%"}',
    '{"accepted":true,"responses":[{"id":"deploy_strategy","value":"Canary 10%"}]}',
    '{"accepted":true,"customText":"先灰度一台机器"}',
    '{"accepted":true,"cancelled":true}',
    '{"accepted":true,"canceled":true}',
    '{"accepted":true,"dismissed":true}',
    '{"accepted":true,"declined":true}',
    '{"accepted":true,"rejected":true}',
    '{"accepted":true,"answered":true}',
    '{"accepted":true,"status":"answered"}',
    '{"accepted":true,"status":"completed"}',
    '{"accepted":true,"status":"cancelled"}',
    '{"accepted":true,"status":"canceled"}',
    '{"accepted":true,"status":"dismissed"}',
    '{"accepted":true,"status":"failed"}',
    '{"accepted":true,"status":"error"}',
    '{"accepted":true,"status":"expired"}',
    '{"accepted":true,"status":"timeout"}',
    '{"answers":{"deploy_strategy":"Canary 10%"}}',
    "User answered: Canary 10%",
    "User selected: accepted: true",
    "User cancelled",
    "A1: accepted: true",
    "accepted: true, status: answered",
    "ok",
  ];
  for (const payload of nonReceipts) {
    assert.equal(
      isAsyncQuestionAcceptedOutput(payload),
      false,
      `expected accepted output=false for ${JSON.stringify(payload)}`,
    );
  }
});

test("findOpenQuestionToolCallWithId preserves open request_user_input_async across accepted receipt and follow-up model work", () => {
  for (const toolName of [
    "request_user_input_async",
    "functions.request_user_input_async",
    "mcp__codex__request_user_input_async",
  ]) {
    const asyncCall = makeAsyncQuestionCall("async-1", toolName);
    const events: ConvEvent[] = [
      asyncCall,
      {
        id: "r1",
        session: "codex:sess-async",
        ts: 1_796_400_000_100,
        kind: "tool_result",
        call_id: "async-1",
        output: '{"accepted":true,"status":"pending","request_id":"req-1"}',
        is_error: false,
      },
      {
        id: "rs1",
        session: "codex:sess-async",
        ts: 1_796_400_000_200,
        kind: "reasoning",
        text: "问题已弹出，我先继续核对构建脚本和依赖变更。",
      },
      {
        id: "tc2",
        session: "codex:sess-async",
        ts: 1_796_400_000_300,
        kind: "tool_call",
        call_id: "cmd-1",
        name: "exec_command",
        input: { cmd: "git status --short" },
      },
      {
        id: "tr2",
        session: "codex:sess-async",
        ts: 1_796_400_000_400,
        kind: "tool_result",
        call_id: "cmd-1",
        name: "exec_command",
        output: "M apps/desktop/src/lib/askQuestion.ts",
        is_error: false,
      },
      {
        id: "a1",
        session: "codex:sess-async",
        ts: 1_796_400_000_500,
        kind: "assistant_message",
        text: "我已经先检查了本地改动，等你选完上面的发布策略我就执行。",
      },
    ];

    const open = findOpenQuestionToolCallWithId(events);
    assert.ok(open, `expected ${toolName} to remain open`);
    assert.equal(open.callId, "async-1");
    assert.equal(open.isAsync, true);
    assert.equal(open.questions.length, 2);
    assert.equal(open.questions[0]!.header, "发布策略");
    assert.equal(findOpenQuestionToolCall(events).length, 2);

    // 1. Subsequent user_message MUST close async question immediately.
    assert.equal(
      findOpenQuestionToolCallWithId([
        ...events,
        { id: "u1", session: "codex:sess-async", ts: 1_796_400_001_000, kind: "user_message", text: "选 Canary 10%" },
      ]),
      null,
    );

    // 2. Subsequent real answer tool_result for same call_id MUST close async question immediately.
    assert.equal(
      findOpenQuestionToolCallWithId([
        ...events,
        {
          id: "r-final",
          session: "codex:sess-async",
          ts: 1_796_400_001_100,
          kind: "tool_result",
          call_id: "async-1",
          name: toolName,
          output: '{"answers":{"deploy_strategy":"Canary 10%","run_e2e":"是，全量跑一遍"}}',
          is_error: false,
        },
      ]),
      null,
    );

    // 3. Subsequent cancelled tool_result MUST close async question immediately.
    assert.equal(
      findOpenQuestionToolCallWithId([
        ...events,
        {
          id: "r-cancel",
          session: "codex:sess-async",
          ts: 1_796_400_001_100,
          kind: "tool_result",
          call_id: "async-1",
          output: '{"accepted":true,"status":"cancelled"}',
          is_error: false,
        },
      ]),
      null,
    );

    // 4. Error tool_result (is_error: true) MUST close async question even if output mentions accepted.
    assert.equal(
      findOpenQuestionToolCallWithId([
        asyncCall,
        {
          id: "r-err",
          session: "codex:sess-async",
          ts: 1_796_400_000_100,
          kind: "tool_result",
          call_id: "async-1",
          output: '{"accepted":true}',
          is_error: true,
        },
      ]),
      null,
    );
  }
});

test("synchronous question tools never get accepted-receipt exemption or post-reasoning survival", () => {
  const syncCall = makeSyncQuestionCall("sync-1", "request_user_input");

  // Even if output looks like {"accepted":true}, a synchronous call MUST close immediately.
  assert.equal(
    findOpenQuestionToolCallWithId([
      syncCall,
      {
        id: "r-sync",
        session: "codex:sess-sync",
        ts: 1_796_400_000_100,
        kind: "tool_result",
        call_id: "sync-1",
        name: "request_user_input",
        output: '{"accepted":true}',
        is_error: false,
      },
    ]),
    null,
  );

  // Sync calls still close on reasoning, assistant_message, or non-question tool_call.
  for (const follower of [
    { id: "f1", session: "codex:sess-sync", ts: 1_796_400_000_200, kind: "reasoning", text: "continuing" } as ConvEvent,
    { id: "f2", session: "codex:sess-sync", ts: 1_796_400_000_200, kind: "assistant_message", text: "done" } as ConvEvent,
    {
      id: "f3",
      session: "codex:sess-sync",
      ts: 1_796_400_000_200,
      kind: "tool_call",
      call_id: "c-other",
      name: "exec_command",
      input: { cmd: "pwd" },
    } as ConvEvent,
  ]) {
    assert.equal(findOpenQuestionToolCallWithId([syncCall, follower]), null);
  }
});

test("buildAskQuestionDeck renders open async question card while working terminal scrolls, merges live menu, and blocks zombies", () => {
  const asyncCall = makeAsyncQuestionCall("async-deck-1");
  const events: ConvEvent[] = [
    asyncCall,
    {
      id: "r-acc",
      session: "codex:sess-async",
      ts: 1_796_400_000_100,
      kind: "tool_result",
      call_id: "async-deck-1",
      output: '{"accepted":true}',
      is_error: false,
    },
    {
      id: "a-prog",
      session: "codex:sess-async",
      ts: 1_796_400_000_200,
      kind: "assistant_message",
      text: "我先继续跑测试，你可以随时选择上面的选项。",
    },
  ];

  // Realistic Codex terminal screen while working on another command with minimized `1 question` badge:
  // terminalScreenShowsInteractivePrompt returns false here, which previously caused shouldSuppressAskFallback Rule 3 to kill the card!
  const workingCodexScreen = [
    "• Ran pnpm typecheck",
    "  Done in 1.2s",
    "⣯ Running unit tests... (esc to interrupt)",
    "1 question",
  ];
  assert.equal(terminalScreenShowsInteractivePrompt(workingCodexScreen), false);

  const workingDeck = buildAskQuestionDeck({
    events,
    choiceLines: workingCodexScreen,
    choices: [],
    agentStatus: "working",
  });
  assert.ok(workingDeck, "async question card MUST still render while agent is working with scrolled terminal output");
  assert.equal(workingDeck.callId, "async-deck-1");
  assert.equal(workingDeck.fromStructuredTool, true);
  assert.equal(workingDeck.terminalMenuSynced, false);
  assert.equal(workingDeck.asyncMessageReply, true);
  assert.equal(workingDeck.question, "这次改动希望如何灰度上线？");
  assert.equal(workingDeck.header, "发布策略");
  assert.equal(workingDeck.totalQuestions, 2);
  assert.equal(workingDeck.entries.length, 3);
  assert.equal(workingDeck.entries[0]!.recommended, true);
  assert.equal(workingDeck.entries[0]!.title, "Canary 10%");
  assert.equal(workingDeck.entries[0]!.description, "先放量 10% 观察 15 分钟");
  assert.equal(workingDeck.entries[2]!.isWriteIn, true);

  // Collapsed async question card MUST resolve option/write-in replies as safe chat messages (never arrow/Enter keys).
  assert.equal(resolveAsyncQuestionOptionReply(workingDeck, "1"), "Canary 10%");
  assert.equal(resolveAsyncQuestionOptionReply(workingDeck, "2"), "全量发布");
  assert.equal(resolveAsyncQuestionOptionReply(workingDeck, "99"), null);
  assert.equal(resolveAsyncQuestionWriteInReply(workingDeck, "  先灰度北京区 5%  "), "先灰度北京区 5%");
  assert.equal(resolveAsyncQuestionWriteInReply(workingDeck, "   "), null);

  // Synchronous structured fallback MUST NOT enable asyncMessageReply (still uses terminal keyboard navigation).
  const syncFallbackDeck = buildAskQuestionDeck({
    events: [makeSyncQuestionCall("sync-fallback-1")],
    choiceLines: [],
    choices: [],
    agentStatus: "blocked",
  });
  assert.ok(syncFallbackDeck);
  assert.equal(syncFallbackDeck.asyncMessageReply, undefined);
  assert.equal(resolveAsyncQuestionOptionReply(syncFallbackDeck, "1"), null);
  assert.equal(resolveAsyncQuestionWriteInReply(syncFallbackDeck, "自定义"), null);

  // Sync question on the exact same working screen MUST STILL be suppressed (no regression on B-ASK-04).
  assert.equal(
    buildAskQuestionDeck({
      events: [makeSyncQuestionCall("sync-screen-1")],
      choiceLines: workingCodexScreen,
      choices: [],
      agentStatus: "working",
    }),
    null,
  );

  // Blocked status and omitted status both render the async fallback card.
  assert.ok(
    buildAskQuestionDeck({
      events,
      choiceLines: workingCodexScreen,
      choices: [],
      agentStatus: "blocked",
    }),
  );
  assert.ok(
    buildAskQuestionDeck({
      events,
      choiceLines: [],
      choices: [],
    }),
  );

  // Respects submittedCallId and dismissedCallId strictly.
  assert.equal(
    buildAskQuestionDeck({
      events,
      choiceLines: workingCodexScreen,
      choices: [],
      agentStatus: "working",
      submittedCallId: "async-deck-1",
    }),
    null,
  );
  assert.equal(
    buildAskQuestionDeck({
      events,
      choiceLines: workingCodexScreen,
      choices: [],
      agentStatus: "working",
      dismissedCallId: "async-deck-1",
    }),
    null,
  );

  // Respects seenLiveMenuCallId when no hostd question interaction is active, while keeping card if hostd confirms interaction.
  assert.equal(
    buildAskQuestionDeck({
      events,
      choiceLines: workingCodexScreen,
      choices: [],
      agentStatus: "working",
      seenLiveMenuCallId: "async-deck-1",
    }),
    null,
  );
  const interactionConfirmed = buildAskQuestionDeck({
    events,
    choiceLines: workingCodexScreen,
    choices: [],
    agentStatus: "working",
    seenLiveMenuCallId: "async-deck-1",
    interaction: { kind: "question", prompt: "这次改动希望如何灰度上线？", source: "terminal" },
  });
  assert.ok(interactionConfirmed);

  // Inactive terminal states (`idle` / `done` / `unknown`) without interactive choices MUST return null (zero zombie cards!).
  for (const terminalStatus of ["idle", "done", "unknown"] as const) {
    assert.equal(
      buildAskQuestionDeck({
        events,
        choiceLines: workingCodexScreen,
        choices: [],
        agentStatus: terminalStatus,
      }),
      null,
      `agentStatus=${terminalStatus} without active interaction must never render zombie deck`,
    );
  }

  // Live terminal choices (e.g. expanded Q2 menu) merge structured metadata cleanly.
  const q2Lines = [
    "是否同步触发端到端回归？",
    "› 1. 是，全量跑一遍 (Recommended)",
    "  2. 仅跑核心冒烟",
  ];
  const liveQ2Deck = buildAskQuestionDeck({
    events,
    choiceLines: q2Lines,
    choices: parseTerminalChoices(q2Lines),
    agentStatus: "working",
  });
  assert.ok(liveQ2Deck);
  assert.equal(liveQ2Deck.terminalMenuSynced, true);
  assert.equal(liveQ2Deck.asyncMessageReply, undefined);
  assert.equal(resolveAsyncQuestionOptionReply(liveQ2Deck, "1"), null, "synced live menu must keep terminal keyboard sequence");
  assert.equal(resolveAsyncQuestionWriteInReply(liveQ2Deck, "自定义"), null, "synced live menu must keep terminal write-in sequence");
  assert.equal(liveQ2Deck.fromStructuredTool, true);
  assert.equal(liveQ2Deck.currentQuestionIndex, 1);
  assert.equal(liveQ2Deck.totalQuestions, 2);
  assert.equal(liveQ2Deck.header, "回归检查");
  assert.equal(liveQ2Deck.entries[0]!.recommended, true);
  assert.equal(liveQ2Deck.entries[0]!.description, "耗时约 4 分钟");

  // Inactive status WITH explicit hostd question interaction still merges structured metadata.
  const hostdInteraction: AgentInteraction = {
    kind: "question",
    prompt: "这次改动希望如何灰度上线？",
    source: "terminal",
    choices: [
      { key: "1", label: "Canary 10% (Recommended)", selected: true },
      { key: "2", label: "全量发布", selected: false },
    ],
  };
  const interactionDeck = buildAskQuestionDeck({
    events,
    choiceLines: [],
    choices: [],
    agentStatus: "idle",
    interaction: hostdInteraction,
  });
  assert.ok(interactionDeck);
  assert.equal(interactionDeck.header, "发布策略");
  assert.equal(interactionDeck.entries[0]!.description, "先放量 10% 观察 15 分钟");
});

test("seeded PBT (500 trials): async vs sync question lifecycle invariants hold across arbitrary event interleavings", () => {
  let seed = 0x35c0_d301;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };

  const asyncNames = [
    "request_user_input_async",
    "functions.request_user_input_async",
    "codex:request_user_input_async",
    "mcp__codex__request_user_input_async",
  ];
  const syncNames = ["request_user_input", "ask_question", "AskUserQuestion"];
  const receipts = [
    '{"accepted":true}',
    '{"accepted":true,"status":"pending"}',
    '{"accepted":true,"status":"queued","request_id":"r-1"}',
    '{"status":"accepted"}',
    "accepted: true",
  ];
  const closers = [
    '{"answers":{"deploy_strategy":"Canary 10%"}}',
    '{"accepted":true,"answers":{"deploy_strategy":"Canary 10%"}}',
    '{"accepted":true,"status":"answered"}',
    '{"accepted":true,"status":"cancelled"}',
    '{"accepted":true,"cancelled":true}',
    "User cancelled",
  ];

  for (let trial = 0; trial < 500; trial += 1) {
    const isAsync = (nextRand() & 1) === 1;
    const callId = `pbt-call-${trial}`;
    const name = isAsync
      ? asyncNames[nextRand() % asyncNames.length]!
      : syncNames[nextRand() % syncNames.length]!;
    const callEv = isAsync ? makeAsyncQuestionCall(callId, name) : makeSyncQuestionCall(callId, name);
    const events: ConvEvent[] = [callEv];

    // Step 1: Immediate accepted receipt tool_result
    const receipt = receipts[nextRand() % receipts.length]!;
    events.push({
      id: `rcpt-${trial}`,
      session: "codex:pbt",
      ts: 1000 + trial * 100 + 1,
      kind: "tool_result",
      call_id: callId,
      output: receipt,
      is_error: false,
    });

    // Step 2: 1..4 interleaved follow-up work events (reasoning / assistant / exec_command + result)
    const steps = 1 + (nextRand() % 4);
    for (let s = 0; s < steps; s += 1) {
      const kindPick = nextRand() % 3;
      const baseTs = 1000 + trial * 100 + 10 + s * 5;
      if (kindPick === 0) {
        events.push({ id: `rs-${trial}-${s}`, session: "codex:pbt", ts: baseTs, kind: "reasoning", text: `step ${s}` });
      } else if (kindPick === 1) {
        events.push({ id: `as-${trial}-${s}`, session: "codex:pbt", ts: baseTs, kind: "assistant_message", text: `progress ${s}` });
      } else {
        const cmdId = `cmd-${trial}-${s}`;
        events.push({
          id: `tc-${trial}-${s}`,
          session: "codex:pbt",
          ts: baseTs,
          kind: "tool_call",
          call_id: cmdId,
          name: "exec_command",
          input: { cmd: "echo ok" },
        });
        events.push({
          id: `tr-${trial}-${s}`,
          session: "codex:pbt",
          ts: baseTs + 1,
          kind: "tool_result",
          call_id: cmdId,
          name: "exec_command",
          output: "ok",
          is_error: false,
        });
      }
    }

    const openMid = findOpenQuestionToolCallWithId(events);
    const deckWorking = buildAskQuestionDeck({
      events,
      choiceLines: ["• Ran echo ok", "⣯ Working... (esc to interrupt)", "1 question"],
      choices: [],
      agentStatus: "working",
    });
    const deckIdle = buildAskQuestionDeck({
      events,
      choiceLines: [],
      choices: [],
      agentStatus: "idle",
    });

    if (isAsync) {
      assert.equal(openMid?.callId, callId, `trial ${trial}: async call must remain open`);
      assert.equal(openMid?.isAsync, true);
      assert.ok(deckWorking, `trial ${trial}: async working deck must render`);
      assert.equal(deckIdle, null, `trial ${trial}: async idle deck without interaction must be null`);
    } else {
      assert.equal(openMid, null, `trial ${trial}: sync call must close on receipt/follow-up`);
      assert.equal(deckWorking, null, `trial ${trial}: sync call must never resurrect zombie deck`);
    }

    // Step 3: Terminal closure via either user_message or non-receipt tool_result
    if ((nextRand() & 1) === 0) {
      events.push({ id: `u-${trial}`, session: "codex:pbt", ts: 1000 + trial * 100 + 80, kind: "user_message", text: "1" });
    } else {
      events.push({
        id: `fin-${trial}`,
        session: "codex:pbt",
        ts: 1000 + trial * 100 + 80,
        kind: "tool_result",
        call_id: callId,
        output: closers[nextRand() % closers.length]!,
        is_error: false,
      });
    }
    assert.equal(findOpenQuestionToolCallWithId(events), null, `trial ${trial}: closed event stream must return null`);
    assert.equal(
      buildAskQuestionDeck({ events, choiceLines: [], choices: [], agentStatus: "working" }),
      null,
      `trial ${trial}: closed event stream must produce null deck`,
    );
  }
});

test("AskQuestionDeck compiled render: asyncMessageReply hides raw Esc/Enter terminal-key footer while terminalMenuSynced keeps it", () => {
  const asyncEvents: ConvEvent[] = [
    makeAsyncQuestionCall("call-deck-render"),
    {
      id: "ev-ack",
      session: "codex:sess-async",
      ts: 1_796_400_000_500,
      kind: "tool_result",
      call_id: "call-deck-render",
      output: JSON.stringify({ accepted: true }),
      is_error: false,
    },
  ];
  const asyncDeck = buildAskQuestionDeck({
    events: asyncEvents,
    choiceLines: [],
    choices: [],
    agentStatus: "working",
  });
  assert.ok(asyncDeck && asyncDeck.asyncMessageReply === true && asyncDeck.terminalMenuSynced === false);
  const asyncHtml = renderToStaticMarkup(
    React.createElement(AskQuestionDeck, {
      deck: asyncDeck,
      onSelectKey: () => {},
      onSubmitWriteIn: () => {},
      onSendRawKey: () => {},
      onDismiss: () => {},
    }),
  );
  assert.equal(asyncHtml.includes("取消 (Esc)"), false, "async unsynced deck must hide raw Esc terminal-key button");
  assert.equal(asyncHtml.includes("ask-deck-opt"), true, "async unsynced deck must still render structured options");

  const syncedDeck = buildAskQuestionDeck({
    events: asyncEvents,
    choiceLines: ["1. 暂不建任务，先交方案", "2. 立即开工"],
    choices: [
      { key: "1", label: "暂不建任务，先交方案", selected: true },
      { key: "2", label: "立即开工", selected: false },
    ],
    agentStatus: "blocked",
  });
  assert.ok(syncedDeck && syncedDeck.terminalMenuSynced === true && !syncedDeck.asyncMessageReply);
  const syncedHtml = renderToStaticMarkup(
    React.createElement(AskQuestionDeck, {
      deck: syncedDeck,
      onSelectKey: () => {},
      onSubmitWriteIn: () => {},
      onSendRawKey: () => {},
      onDismiss: () => {},
    }),
  );
  assert.equal(syncedHtml.includes("取消 (Esc)"), true, "synced live menu deck must preserve raw Esc terminal-key button");
});
