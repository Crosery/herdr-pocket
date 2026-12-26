/**
 * Permanent L2 regression & property-based test suite for Mobile
 * `request_user_input_async` (Track P3.5-C).
 *
 * Mirrors Desktop `askQuestion.ts` invariants on Mobile `choices.ts`:
 *  - `isAsyncQuestionToolName` / `isSupportedQuestionToolName` / `isQuestionToolName`
 *  - `isAsyncQuestionAcceptedOutput` positive & negative truth tables
 *  - `findOpenMobileQuestionToolCall` async persistence vs sync closure invariants
 *  - `buildMobileAskState` working-screen anti-false-suppression + terminal zombie guards
 *  - `asyncMessageReply` + `resolveMobileAsyncQuestionOptionReply` / `resolveMobileAsyncQuestionWriteInReply`
 *  - Seeded property-based simulation across async & sync conversation streams
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, AgentInteraction, ConvEvent } from "@herdr-pocket/protocol";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

const HOOK_KEY = "__hpPhase35MobileAsyncQuestionHooks";
const globalState = globalThis as Record<string, unknown>;
if (!globalState[HOOK_KEY]) {
  globalState[HOOK_KEY] = true;
  installMobileTsxHooks({ namespace: "hp-phase35-mobile-async-question" });
}

const protocol = (await import("@herdr-pocket/protocol")) as typeof import("@herdr-pocket/protocol");
const {
  buildMobileAskState,
  findOpenMobileQuestionToolCall,
  isAsyncQuestionAcceptedOutput,
  isAsyncQuestionToolName,
  isQuestionToolName,
  isSupportedQuestionToolName,
  parseChoices,
  resolveMobileAsyncQuestionOptionReply,
  resolveMobileAsyncQuestionWriteInReply,
} = (await import("../src/lib/choices.ts")) as typeof import("../src/lib/choices.ts");

function makeAsyncQuestionCall(
  callId = "m-async-1",
  name = "request_user_input_async",
): ConvEvent {
  return {
    id: `ev-${callId}`,
    session: "codex:mobile-async",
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

function makeSyncQuestionCall(callId = "m-sync-1", name = "request_user_input"): ConvEvent {
  return {
    id: `ev-${callId}`,
    session: "codex:mobile-sync",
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

test("Mobile isAsyncQuestionToolName, isSupportedQuestionToolName & isQuestionToolName match Desktop semantics", () => {
  for (const name of [
    "request_user_input_async",
    "  REQUEST_USER_INPUT_ASYNC  ",
    "functions.request_user_input_async",
    "codex:request_user_input_async",
    "mcp__codex__request_user_input_async",
    "tools/request_user_input_async",
  ]) {
    assert.equal(isAsyncQuestionToolName(name), true);
    assert.equal(isSupportedQuestionToolName(name), true);
    assert.equal(isQuestionToolName(name), true);
  }

  for (const name of ["request_user_input", "ask_question", "AskUserQuestion", "ask"]) {
    assert.equal(isAsyncQuestionToolName(name), false);
    assert.equal(isSupportedQuestionToolName(name), true);
    assert.equal(isQuestionToolName(name), true);
  }

  for (const name of [null, undefined, "", "exec_command", "my_request_user_input_async", "request_user_input_async2"]) {
    assert.equal(isAsyncQuestionToolName(name), false);
    assert.equal(isSupportedQuestionToolName(name), false);
    assert.equal(isQuestionToolName(name), false);
  }
});

test("Mobile isAsyncQuestionAcceptedOutput distinguishes acceptance receipts from real answers, cancellations & failures", () => {
  for (const receipt of [
    { accepted: true },
    '{"accepted":true}',
    '{"accepted":true,"status":"pending"}',
    '{"accepted":true,"status":"queued","request_id":"req_123"}',
    '{"status":"accepted"}',
    '{"status":"pending","ok":true}',
    '{"accepted":true,"answers":{}}',
    '{"accepted":true,"answers":[]}',
    'Created At: 2026-12-26T08:00:00Z\n{"accepted":true}',
    { content: [{ type: "text", text: '{"accepted":true,"status":"pending"}' }] },
    "accepted: true",
    "accepted: true, status: pending",
  ]) {
    assert.equal(isAsyncQuestionAcceptedOutput(receipt), true, `expected true for ${JSON.stringify(receipt)}`);
  }

  for (const nonReceipt of [
    null,
    undefined,
    "",
    {},
    '{"ok":true}',
    '{"accepted":false}',
    '{"accepted":true,"ok":false}',
    '{"status":"pending","ok":false}',
    '{"accepted":true,"answers":{"q1":"Canary 10%"}}',
    '{"accepted":true,"answer":"Canary 10%"}',
    '{"accepted":true,"selected":"Canary 10%"}',
    '{"accepted":true,"response":"Canary 10%"}',
    '{"accepted":true,"responses":["Canary 10%"]}',
    '{"accepted":true,"cancelled":true}',
    '{"accepted":true,"dismissed":true}',
    '{"accepted":true,"status":"answered"}',
    '{"accepted":true,"status":"completed"}',
    '{"accepted":true,"status":"cancelled"}',
    '{"accepted":true,"error":"failed"}',
    { content: [{ type: "text", text: '{"accepted":true}' }], isError: true },
    "User answered: Canary 10%",
    "User cancelled",
    "A1: accepted: true",
  ]) {
    assert.equal(isAsyncQuestionAcceptedOutput(nonReceipt), false, `expected false for ${JSON.stringify(nonReceipt)}`);
  }
});

test("findOpenMobileQuestionToolCall keeps async questions open across receipts and follow-up model work while closing strictly on answer/user_message", () => {
  for (const toolName of [
    "request_user_input_async",
    "functions.request_user_input_async",
    "mcp__codex__request_user_input_async",
  ]) {
    const asyncCall = makeAsyncQuestionCall("m-async-1", toolName);
    const events: ConvEvent[] = [
      asyncCall,
      {
        id: "mr1",
        session: "codex:mobile-async",
        ts: 1_796_400_000_100,
        kind: "tool_result",
        call_id: "m-async-1",
        output: '{"accepted":true,"status":"pending"}',
        is_error: false,
      },
      {
        id: "mrs1",
        session: "codex:mobile-async",
        ts: 1_796_400_000_200,
        kind: "reasoning",
        text: "先继续核对改动并等待用户选择。",
      },
      {
        id: "mtc2",
        session: "codex:mobile-async",
        ts: 1_796_400_000_300,
        kind: "tool_call",
        call_id: "m-cmd-1",
        name: "shell",
        input: { command: "git diff --stat" },
      },
      {
        id: "mtr2",
        session: "codex:mobile-async",
        ts: 1_796_400_000_400,
        kind: "tool_result",
        call_id: "m-cmd-1",
        name: "shell",
        output: "2 files changed",
        is_error: false,
      },
      {
        id: "ma1",
        session: "codex:mobile-async",
        ts: 1_796_400_000_500,
        kind: "assistant_message",
        text: "改动已统计完，等你确认上面的发布策略。",
      },
    ];

    const open = findOpenMobileQuestionToolCall(events);
    assert.ok(open, `expected ${toolName} to remain open on mobile`);
    assert.equal(open.callId, "m-async-1");
    assert.equal(open.isAsync, true);
    assert.equal(open.questions.length, 2);

    // user_message closes immediately
    assert.equal(
      findOpenMobileQuestionToolCall([
        ...events,
        { id: "mu1", session: "codex:mobile-async", ts: 1_796_400_001_000, kind: "user_message", text: "1" },
      ]),
      null,
    );

    // real answer tool_result closes immediately
    assert.equal(
      findOpenMobileQuestionToolCall([
        ...events,
        {
          id: "mr-ans",
          session: "codex:mobile-async",
          ts: 1_796_400_001_100,
          kind: "tool_result",
          call_id: "m-async-1",
          output: '{"answers":{"deploy_strategy":"Canary 10%"}}',
          is_error: false,
        },
      ]),
      null,
    );

    // error tool_result closes immediately
    assert.equal(
      findOpenMobileQuestionToolCall([
        asyncCall,
        {
          id: "mr-err",
          session: "codex:mobile-async",
          ts: 1_796_400_000_100,
          kind: "tool_result",
          call_id: "m-async-1",
          output: '{"accepted":true}',
          is_error: true,
        },
      ]),
      null,
    );
  }

  // Synchronous request_user_input NEVER gets accepted-receipt exemption
  const syncCall = makeSyncQuestionCall("m-sync-1", "request_user_input");
  assert.equal(
    findOpenMobileQuestionToolCall([
      syncCall,
      {
        id: "sr1",
        session: "codex:mobile-sync",
        ts: 1_796_400_000_100,
        kind: "tool_result",
        call_id: "m-sync-1",
        output: '{"accepted":true}',
        is_error: false,
      },
    ]),
    null,
  );
});

test("buildMobileAskState renders open async question card while working terminal scrolls, merges live menu, and blocks zombies", () => {
  const asyncCall = makeAsyncQuestionCall("m-async-deck-1");
  const events: ConvEvent[] = [
    asyncCall,
    {
      id: "mr-acc",
      session: "codex:mobile-async",
      ts: 1_796_400_000_100,
      kind: "tool_result",
      call_id: "m-async-deck-1",
      output: '{"accepted":true,"status":"pending"}',
      is_error: false,
    },
    {
      id: "ma-prog",
      session: "codex:mobile-async",
      ts: 1_796_400_000_200,
      kind: "assistant_message",
      text: "先继续执行检查，请随时在上方选择。",
    },
  ];

  const workingCodexScreen = [
    "• Ran pnpm typecheck",
    "⣯ Running verification... (esc to interrupt)",
    "1 question",
  ];
  assert.equal(protocol.terminalScreenShowsInteractivePrompt(workingCodexScreen), false);

  const workingState = buildMobileAskState({
    agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
    events,
    tailLines: workingCodexScreen,
    liveChoices: [],
  });
  assert.ok(workingState, "mobile async question card must render while agent is working with scrolled terminal output");
  assert.equal(workingState.callId, "m-async-deck-1");
  assert.equal(workingState.fromStructuredTool, true);
  assert.equal(workingState.terminalMenuSynced, false);
  assert.equal(workingState.asyncMessageReply, true);
  assert.equal(workingState.question, "这次改动希望如何灰度上线？");
  assert.equal(workingState.header, "发布策略");
  assert.equal(workingState.totalQuestions, 2);
  assert.equal(workingState.entries.length, 3);
  assert.equal(workingState.entries[0]!.recommended, true);
  assert.equal(workingState.entries[0]!.title, "Canary 10%");
  assert.equal(workingState.entries[0]!.description, "先放量 10% 观察 15 分钟");
  assert.equal(workingState.entries[2]!.isWriteIn, true);

  // Collapsed async question card MUST resolve option/write-in replies as safe chat messages (never terminal.keys).
  assert.equal(resolveMobileAsyncQuestionOptionReply(workingState, "1"), "Canary 10%");
  assert.equal(resolveMobileAsyncQuestionOptionReply(workingState, "2"), "全量发布");
  assert.equal(resolveMobileAsyncQuestionOptionReply(workingState, "99"), null);
  assert.equal(resolveMobileAsyncQuestionWriteInReply(workingState, "  先灰度北京区 5%  "), "先灰度北京区 5%");
  assert.equal(resolveMobileAsyncQuestionWriteInReply(workingState, "   "), null);
  assert.equal(resolveMobileAsyncQuestionOptionReply(null, "1"), null);
  assert.equal(resolveMobileAsyncQuestionWriteInReply(undefined, "hello"), null);

  // Sync structured fallback MUST NOT set asyncMessageReply (still uses terminal.keys).
  const syncBlockedState = buildMobileAskState({
    agent: { status: "blocked" } as Pick<Agent, "status" | "interaction">,
    events: [makeSyncQuestionCall("m-sync-blocked-1")],
    tailLines: [],
    liveChoices: [],
  });
  assert.ok(syncBlockedState);
  assert.equal(syncBlockedState.terminalMenuSynced, false);
  assert.equal(syncBlockedState.asyncMessageReply, undefined);
  assert.equal(resolveMobileAsyncQuestionOptionReply(syncBlockedState, "1"), null);
  assert.equal(resolveMobileAsyncQuestionWriteInReply(syncBlockedState, "自定义"), null);

  // Sync question on the exact same working screen MUST still be suppressed.
  assert.equal(
    buildMobileAskState({
      agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
      events: [makeSyncQuestionCall("m-sync-screen-1")],
      tailLines: workingCodexScreen,
      liveChoices: [],
    }),
    null,
  );

  // Blocked status renders card.
  assert.ok(
    buildMobileAskState({
      agent: { status: "blocked" } as Pick<Agent, "status" | "interaction">,
      events,
      tailLines: workingCodexScreen,
      liveChoices: [],
    }),
  );

  // Strictly respects submittedCallId, dismissedCallId, and seenLiveMenuCallId.
  assert.equal(
    buildMobileAskState({
      agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
      events,
      tailLines: workingCodexScreen,
      liveChoices: [],
      submittedCallId: "m-async-deck-1",
    }),
    null,
  );
  assert.equal(
    buildMobileAskState({
      agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
      events,
      tailLines: workingCodexScreen,
      liveChoices: [],
      dismissedCallId: "m-async-deck-1",
    }),
    null,
  );
  assert.equal(
    buildMobileAskState({
      agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
      events,
      tailLines: workingCodexScreen,
      liveChoices: [],
      seenLiveMenuCallId: "m-async-deck-1",
    }),
    null,
  );

  // Inactive terminal states without interactive choices MUST return null.
  for (const terminalStatus of ["idle", "done", "unknown"] as const) {
    assert.equal(
      buildMobileAskState({
        agent: { status: terminalStatus } as Pick<Agent, "status" | "interaction">,
        events,
        tailLines: workingCodexScreen,
        liveChoices: [],
      }),
      null,
      `mobile agentStatus=${terminalStatus} without active interaction must return null`,
    );
  }

  // Live terminal menu merges structured Q2 metadata cleanly.
  const q2Lines = [
    "是否同步触发端到端回归？",
    "› 1. 是，全量跑一遍 (Recommended)",
    "  2. 仅跑核心冒烟",
  ];
  const liveQ2State = buildMobileAskState({
    agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
    events,
    tailLines: q2Lines,
    liveChoices: parseChoices(q2Lines),
  });
  assert.ok(liveQ2State);
  assert.equal(liveQ2State.terminalMenuSynced, true);
  assert.equal(liveQ2State.asyncMessageReply, undefined);
  assert.equal(resolveMobileAsyncQuestionOptionReply(liveQ2State, "1"), null, "synced live menu must keep terminal.keys sequence");
  assert.equal(resolveMobileAsyncQuestionWriteInReply(liveQ2State, "自定义"), null, "synced live menu must keep terminal write-in sequence");
  assert.equal(liveQ2State.currentQuestionIndex, 1);
  assert.equal(liveQ2State.totalQuestions, 2);
  assert.equal(liveQ2State.header, "回归检查");
  assert.equal(liveQ2State.entries[0]!.recommended, true);
  assert.equal(liveQ2State.entries[0]!.description, "耗时约 4 分钟");

  // Inactive status WITH hostd question interaction still merges metadata.
  const hostdInteraction: AgentInteraction = {
    kind: "question",
    prompt: "这次改动希望如何灰度上线？",
    source: "terminal",
    choices: [
      { key: "1", label: "Canary 10% (Recommended)", selected: true },
      { key: "2", label: "全量发布", selected: false },
    ],
  };
  const interactionState = buildMobileAskState({
    agent: { status: "idle", interaction: hostdInteraction },
    events,
    tailLines: [],
    liveChoices: [],
  });
  assert.ok(interactionState);
  assert.equal(interactionState.header, "发布策略");
  assert.equal(interactionState.entries[0]!.description, "先放量 10% 观察 15 分钟");
});

test("Mobile seeded PBT (500 trials): async vs sync question lifecycle invariants hold across arbitrary interleavings", () => {
  let seed = 0x35c0_9b77;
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
    '{"accepted":true,"dismissed":true}',
    "User cancelled",
  ];

  for (let trial = 0; trial < 500; trial += 1) {
    const isAsync = (nextRand() & 1) === 1;
    const callId = `mpbt-call-${trial}`;
    const name = isAsync
      ? asyncNames[nextRand() % asyncNames.length]!
      : syncNames[nextRand() % syncNames.length]!;
    const callEv = isAsync ? makeAsyncQuestionCall(callId, name) : makeSyncQuestionCall(callId, name);
    const events: ConvEvent[] = [callEv];

    events.push({
      id: `mrcpt-${trial}`,
      session: "codex:mpbt",
      ts: 1000 + trial * 100 + 1,
      kind: "tool_result",
      call_id: callId,
      output: receipts[nextRand() % receipts.length]!,
      is_error: false,
    });

    const steps = 1 + (nextRand() % 4);
    for (let s = 0; s < steps; s += 1) {
      const kindPick = nextRand() % 3;
      const baseTs = 1000 + trial * 100 + 10 + s * 5;
      if (kindPick === 0) {
        events.push({ id: `mrs-${trial}-${s}`, session: "codex:mpbt", ts: baseTs, kind: "reasoning", text: `step ${s}` });
      } else if (kindPick === 1) {
        events.push({ id: `mas-${trial}-${s}`, session: "codex:mpbt", ts: baseTs, kind: "assistant_message", text: `progress ${s}` });
      } else {
        const cmdId = `mcmd-${trial}-${s}`;
        events.push({
          id: `mtc-${trial}-${s}`,
          session: "codex:mpbt",
          ts: baseTs,
          kind: "tool_call",
          call_id: cmdId,
          name: "exec_command",
          input: { cmd: "echo ok" },
        });
        events.push({
          id: `mtr-${trial}-${s}`,
          session: "codex:mpbt",
          ts: baseTs + 1,
          kind: "tool_result",
          call_id: cmdId,
          name: "exec_command",
          output: "ok",
          is_error: false,
        });
      }
    }

    const openMid = findOpenMobileQuestionToolCall(events);
    const workingState = buildMobileAskState({
      agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
      events,
      tailLines: ["• Ran echo ok", "⣯ Working... (esc to interrupt)", "1 question"],
      liveChoices: [],
    });
    const idleState = buildMobileAskState({
      agent: { status: "idle" } as Pick<Agent, "status" | "interaction">,
      events,
      tailLines: [],
      liveChoices: [],
    });

    if (isAsync) {
      assert.equal(openMid?.callId, callId);
      assert.equal(openMid?.isAsync, true);
      assert.ok(workingState);
      assert.equal(idleState, null);
    } else {
      assert.equal(openMid, null);
      assert.equal(workingState, null);
    }

    if ((nextRand() & 1) === 0) {
      events.push({ id: `mu-${trial}`, session: "codex:mpbt", ts: 1000 + trial * 100 + 80, kind: "user_message", text: "1" });
    } else {
      events.push({
        id: `mfin-${trial}`,
        session: "codex:mpbt",
        ts: 1000 + trial * 100 + 80,
        kind: "tool_result",
        call_id: callId,
        output: closers[nextRand() % closers.length]!,
        is_error: false,
      });
    }
    assert.equal(findOpenMobileQuestionToolCall(events), null);
    assert.equal(
      buildMobileAskState({
        agent: { status: "working" } as Pick<Agent, "status" | "interaction">,
        events,
        tailLines: [],
        liveChoices: [],
      }),
      null,
    );
  }
});
