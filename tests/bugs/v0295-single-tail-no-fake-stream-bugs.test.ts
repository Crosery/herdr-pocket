/**
 * Executable regression & stress suite for v0.2.95 (`B-295-01`..`B-295-05`):
 * - Single-tail-only, real-time-only live streaming (zero multi-caret / zero fake replay)
 * - Bounded one-shot `streamKey` animation guard under 5,000-key fuzz & rapid tab-switch storm
 * - Concise answered `ask_question` rendering focused on user's actual choice / custom write-in
 * - Direct in-ChatUI confirmation (no redundant terminal-redirect banner; permission choices supported)
 * - Zero tab-switch style-recalc / memo-bust / premature DOM-hibernation regressions
 *
 * Run:
 *   node --test tests/bugs/v0295-single-tail-no-fake-stream-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PROTO_URL = pathToFileURL(resolve(ROOT, "packages/protocol/src/index.ts")).href;
const DESKTOP_REACT_URL = pathToFileURL(resolve(ROOT, "apps/desktop/node_modules/react/index.js")).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if (specifier === "react" && context.parentURL?.includes("/apps/desktop/")) {
      return { url: DESKTOP_REACT_URL, shortCircuit: true };
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const cand = resolve(parentDir, specifier + suffix);
        if (existsSync(cand) && !cand.endsWith("/")) {
          try {
            return nextResolve(pathToFileURL(cand).href, context);
          } catch {
            // continue
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const protocol = await import("../../packages/protocol/src/index.ts");
const desktopStream = await import("../../apps/desktop/src/lib/smoothStream.ts");
const desktopAsk = await import("../../apps/desktop/src/lib/askQuestion.ts");
const mobileStream = await import("../../apps/mobile/src/lib/smoothStream.ts");
const mobileChatFold = await import("../../apps/mobile/src/lib/chatFold.ts");
const mobileChoices = await import("../../apps/mobile/src/lib/choices.ts");

function readRepo(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8");
}

describe("B-295-01 & B-295-02: Single-tail real-time-only streaming & one-shot streamKey", () => {
  beforeEach(() => {
    desktopStream.resetConsumedStreamKeysForTest();
    mobileStream.resetConsumedStreamKeysForTest();
  });

  test("B-295-01: Mobile applyMobileSingleTailFreshLive marks at most ONE in-progress tail row and never fake-streams idle or pre-tool rows", () => {
    const scope = "dev-a:agent-1:sess-42";
    const fresh = new Set(["a1", "a2", "a3", "a4"]);

    // Multi-tool turn where a tool call is currently the newest item (3 earlier assistant rows above it).
    const invertedWithToolNewest = [
      { type: "pending", id: "p0", text: "queued", ts: 500, send: {} as never, agentKey: "agent-1" },
      {
        type: "tool",
        id: "t4",
        call: { kind: "tool_call", id: "t4", call_id: "c4", name: "Bash", input: "python3 poll.py", ts: 450 },
      },
      { type: "assistant", id: "a3", text: "轮询完成", ts: 400 },
      { type: "assistant", id: "a2", text: "轮询中", ts: 300 },
      { type: "assistant", id: "a1", text: "开始轮询", ts: 200 },
    ] as Parameters<typeof mobileChatFold.applyMobileSingleTailFreshLive>[0];

    const toolTailOut = mobileChatFold.applyMobileSingleTailFreshLive(invertedWithToolNewest, fresh, true, scope, true);
    for (const row of toolTailOut) {
      if (row.type === "assistant" || row.type === "thinking") {
        assert.equal(row.freshLive, undefined, `earlier row ${row.id} above tool call must never stream`);
      }
    }

    // Active working turn with assistant a4 at newest slot (ignoring trailing command_result):
    // ONLY a4 gets freshLive + session-scoped streamKey; a1..a3 stay completely static.
    const invertedWithAssistantNewest = [
      { type: "command_result", id: "cmd1", captureId: "cmd1", command: "/cost", text: "$0.01", ts: 600 },
      { type: "assistant", id: "a4", text: "正在实时输出最新内容", ts: 550 },
      { type: "assistant", id: "a3", text: "前一段已完成文本", ts: 400 },
      { type: "assistant", id: "a2", text: "更早一段", ts: 300 },
      { type: "assistant", id: "a1", text: "最早一段", ts: 200 },
    ] as Parameters<typeof mobileChatFold.applyMobileSingleTailFreshLive>[0];

    const activeOut = mobileChatFold.applyMobileSingleTailFreshLive(invertedWithAssistantNewest, fresh, true, scope, true);
    const liveAssistants = activeOut.filter((r) => r.type === "assistant" && Boolean(r.freshLive));
    assert.equal(liveAssistants.length, 1);
    assert.equal(liveAssistants[0]!.id, "a4");
    assert.equal((liveAssistants[0] as { streamKey?: string }).streamKey, `${scope}:a4`);

    // Finished / idle turn (isWorking = false, no partial/streaming): ZERO fake char-0 streaming ("为了流式而流式")!
    const idleOut = mobileChatFold.applyMobileSingleTailFreshLive(invertedWithAssistantNewest, fresh, true, scope, false);
    assert.equal(idleOut, invertedWithAssistantNewest, "idle finished turn must render immediately without fake streaming");

    // Explicitly finalized row (partial: false) even while working: ZERO fake streaming!
    const finalizedTail = [
      { type: "assistant", id: "a4", text: "已完成回复", ts: 550, partial: false },
    ] as Parameters<typeof mobileChatFold.applyMobileSingleTailFreshLive>[0];
    assert.equal(
      mobileChatFold.applyMobileSingleTailFreshLive(finalizedTail, fresh, true, scope, true),
      finalizedTail,
    );

    // Hidden tab (isVisible = false): ZERO fake streaming!
    assert.equal(
      mobileChatFold.applyMobileSingleTailFreshLive(invertedWithAssistantNewest, fresh, false, scope, true),
      invertedWithAssistantNewest,
    );
  });

  test("B-295-02: claimInitialStreamAnimation is strictly one-shot per streamKey on Desktop & Mobile and stays bounded under 5,000-key fuzz", () => {
    for (const claim of [desktopStream.claimInitialStreamAnimation, mobileStream.claimInitialStreamAnimation]) {
      assert.equal(claim(undefined), true);
      assert.equal(claim(""), true);

      assert.equal(claim("scopeA:msg-1"), true);
      assert.equal(claim("scopeA:msg-1"), false, "remount/tab-switch must never re-animate same message");
      assert.equal(claim("scopeA:msg-1"), false);

      assert.equal(claim("scopeB:msg-1"), true, "distinct session scope must be independent");
      assert.equal(claim("scopeB:msg-1"), false);

      for (let i = 0; i < 5000; i += 1) {
        assert.equal(claim(`fuzz-scope:msg-${i}`), true);
      }
      assert.equal(claim("fuzz-scope:msg-4999"), false);
      assert.equal(claim("fuzz-scope:msg-4500"), false);
    }
  });

  test("B-295-01/02: Rapid hidden->visible tab-switch storm during multi-tool burst never replays old rows on Desktop or Mobile", () => {
    const now = 1_750_000_000_000;
    for (const mod of [desktopStream, mobileStream]) {
      const tracker = mod.createLiveArrivalTracker("scope-storm");
      mod.updateLiveArrivalTracker(tracker, {
        scopeKey: "scope-storm",
        items: [{ id: "u1", streamable: false, ts: now - 5_000 }],
        isWorking: true,
        isVisible: true,
        nowMs: now,
      });

      const burst = [
        { id: "u1", streamable: false, ts: now - 5_000 },
        { id: "a1", streamable: true, ts: now + 100 },
        { id: "t1", streamable: false, ts: now + 200 },
        { id: "a2", streamable: true, ts: now + 300 },
        { id: "t2", streamable: false, ts: now + 400 },
        { id: "a3", streamable: true, ts: now + 500 },
        { id: "t3", streamable: false, ts: now + 600 },
        { id: "a4", streamable: true, ts: now + 700 },
      ];
      // Off-screen arrivals while user is on another tab are absorbed silently.
      assert.equal(
        mod.updateLiveArrivalTracker(tracker, { scopeKey: "scope-storm", items: burst, isWorking: true, isVisible: false, nowMs: now + 800 }).size,
        0,
      );
      // 20 rapid tab flips back and forth produce ZERO replays.
      for (let flip = 0; flip < 20; flip += 1) {
        const res = mod.updateLiveArrivalTracker(tracker, {
          scopeKey: "scope-storm",
          items: burst,
          isWorking: true,
          isVisible: flip % 2 === 0,
          nowMs: now + 900 + flip * 50,
        });
        assert.equal(res.size, 0, `tab flip ${flip} must never replay absorbed rows`);
      }
    }
  });

  test("B-295-01/02: Desktop ChatTimeline/AgentsView & Mobile chat.tsx enforce single-tail, real-time-only, non-lingering caret, and streamKey wiring", () => {
    const desktopTimeline = readRepo("apps/desktop/src/components/ChatTimeline.tsx");
    const desktopAgents = readRepo("apps/desktop/src/views/AgentsView.tsx");
    const mobileChat = readRepo("apps/mobile/src/components/chat.tsx");

    assert.ok(desktopTimeline.includes("export function findLastContentRowIndex"));
    assert.ok(desktopTimeline.includes("const canAnimateTail = Boolean(isVisible && isTailSegment && isSingleTail);"));
    assert.ok(desktopTimeline.includes("const liveInProgress = Boolean(isWorking || row.streaming || row.partial === true) && row.partial !== false;"));
    assert.ok(desktopTimeline.includes("const showCaret = explicitPartial || (streaming && isAnimating);"));
    assert.ok(desktopTimeline.includes("entry.id === lastEntryId && freshLiveIds?.has(entry.id)"));
    assert.ok(desktopTimeline.includes("streamKey={rowStreamKey}"));

    assert.ok(desktopAgents.includes("isTailSegment={segIdx === lastRowsSegIdx}"));
    assert.ok(desktopAgents.includes("freshLiveIds={freshLiveIds}"));

    assert.ok(mobileChat.includes("applyMobileSingleTailFreshLive(marked, freshLiveIds, active, conv, working)"));
    assert.ok(mobileChat.includes("const showCaret = explicitPartial || (streaming && isAnimating);"));
    assert.ok(mobileChat.includes("streamKey={item.streamKey ?? item.id}"));
  });
});

describe("B-295-03: Answered ask_question cards focus cleanly on user's actual choice", () => {
  const sampleQuestions = protocol.parseAskQuestionInput({
    questions: [
      {
        question: "需要通过本机安全弹窗展示并复制哪项密钥信息？",
        options: [
          "(Recommended) host-a 的 SSH 私钥",
          "host-a 的网页管理密钥",
          "host-a 的网关调用 Key",
          "prod-node 控制台管理员密码 (console.example.com)",
        ],
      },
    ],
  }).questions;

  test("extractAskQuestionAnswers parses Antigravity Q1/A1 custom free-text with commas intact without mis-splitting", () => {
    const output = [
      "Created At: 2026-12-05T12:40:01+08:00",
      "Completed At: 2026-12-05T12:40:18+08:00",
      "Q1: 需要通过本机安全弹窗展示并复制哪项密钥信息？",
      "A1: 对应的我们网关的那台机器的，example.com 的那个",
    ].join("\n");

    const parsed = protocol.extractAskQuestionAnswers(output, sampleQuestions);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.isCustom, true);
    assert.deepEqual(parsed[0]!.answers, ["对应的我们网关的那台机器的，example.com 的那个"]);
    assert.deepEqual(parsed[0]!.matchedOptionIndices, []);
    assert.equal(
      protocol.summarizeAskQuestionAnswer(output, sampleQuestions),
      "对应的我们网关的那台机器的，example.com 的那个",
    );
  });

  test("extractAskQuestionAnswers matches predefined options, multi-select arrays, Claude quoted pairs, and cancellations", () => {
    // 1. Predefined option match via JSON object
    const jsonRes = protocol.extractAskQuestionAnswers(
      JSON.stringify({
        answers: {
          "需要通过本机安全弹窗展示并复制哪项密钥信息？": "prod-node 控制台管理员密码 (console.example.com)",
        },
      }),
      sampleQuestions,
    );
    assert.equal(jsonRes.length, 1);
    assert.equal(jsonRes[0]!.isCustom, false);
    assert.deepEqual(jsonRes[0]!.matchedOptionIndices, [3]);
    assert.deepEqual(jsonRes[0]!.answers, ["prod-node 控制台管理员密码 (console.example.com)"]);

    // 2. Multi-select comma-separated known options split cleanly into individual matched chips
    const multiRes = protocol.extractAskQuestionAnswers(
      "A1: host-a 的网页管理密钥, prod-node 控制台管理员密码 (console.example.com)",
      sampleQuestions,
    );
    assert.equal(multiRes.length, 1);
    assert.equal(multiRes[0]!.isCustom, false);
    assert.deepEqual(multiRes[0]!.matchedOptionIndices, [1, 3]);
    assert.equal(multiRes[0]!.answers.length, 2);

    // 3. Claude Code plain-text answered format
    const claudeRes = protocol.extractAskQuestionAnswers(
      'User has answered your questions: "需要通过本机安全弹窗展示并复制哪项密钥信息？"="host-a 的网关调用 Key". You can now continue.',
      sampleQuestions,
    );
    assert.equal(claudeRes.length, 1);
    assert.deepEqual(claudeRes[0]!.matchedOptionIndices, [2]);
    assert.deepEqual(claudeRes[0]!.answers, ["host-a 的网关调用 Key"]);

    // 4. User cancelled
    const cancelRes = protocol.extractAskQuestionAnswers("User cancelled the question.", sampleQuestions);
    assert.equal(cancelRes.length, 1);
    assert.equal(cancelRes[0]!.cancelled, true);
    assert.equal(protocol.summarizeAskQuestionAnswer("User cancelled the question.", sampleQuestions), "已取消");
  });

  test("Desktop ChatTimeline & Mobile chat.tsx render focused answered chips and hide unselected options by default", () => {
    const desktopTimeline = readRepo("apps/desktop/src/components/ChatTimeline.tsx");
    const mobileChat = readRepo("apps/mobile/src/components/chat.tsx");

    assert.ok(desktopTimeline.includes("extractAskQuestionAnswers(step.result.output, questionItems)"));
    assert.ok(desktopTimeline.includes("chat-q-card is-answered"));
    assert.ok(desktopTimeline.includes("chat-q-chosen"));
    assert.ok(desktopTimeline.includes("chat-q-more-btn"));
    assert.ok(desktopTimeline.includes("isActiveDeckQuestion"));

    assert.ok(mobileChat.includes("extractAskQuestionAnswers(result.output, questionItems)"));
    assert.ok(mobileChat.includes("已选：${questionAnswerSummary}"));
  });
});

describe("B-295-04: Direct in-ChatUI confirmation without redundant terminal-redirect banners", () => {
  test("Desktop buildAskQuestionDeck & Mobile buildMobileAskState surface permission/auth choice menus directly in ChatUI", () => {
    const permissionInteraction = {
      kind: "permission" as const,
      prompt: "允许执行 rm -rf ./build 吗？",
      choices: [
        { key: "1", label: "允许本次", selected: true },
        { key: "2", label: "始终允许", selected: false },
        { key: "3", label: "拒绝", selected: false },
      ],
    };

    const desktopDeck = desktopAsk.buildAskQuestionDeck({
      events: [],
      choiceLines: [],
      choices: [],
      agentStatus: "blocked",
      interaction: permissionInteraction,
    });
    assert.ok(desktopDeck, "Desktop AskQuestionDeck must open for permission choice menus");
    assert.equal(desktopDeck.interactionKind, "permission");
    assert.equal(desktopDeck.entries.length, 3);
    assert.equal(desktopDeck.question, "允许执行 rm -rf ./build 吗？");

    const mobileDeck = mobileChoices.buildMobileAskState({
      agent: { status: "blocked", interaction: permissionInteraction },
      events: [],
      tailLines: [],
      liveChoices: [],
    });
    assert.ok(mobileDeck, "Mobile WaitingCard must open for permission choice menus");
    assert.equal(mobileDeck.interactionKind, "permission");
    assert.equal(mobileDeck.entries.length, 3);
  });

  test("Desktop AgentsView suppresses .t3-blocked-bar when questionDeck is open and provides direct in-ChatUI confirm buttons when blocked without choices", () => {
    const agentsView = readRepo("apps/desktop/src/views/AgentsView.tsx");
    const askDeck = readRepo("apps/desktop/src/components/AskQuestionDeck.tsx");
    const mobileDetail = readRepo("apps/mobile/src/components/detail.tsx");

    // Must never render the redundant blocked bar alongside an already-open AskQuestionDeck!
    assert.ok(agentsView.includes('agent.status === "blocked" && !questionDeck'));
    assert.equal(agentsView.includes("切到终端处理"), false, "must replace terminal-only dead-end with in-ChatUI actions");
    assert.ok(agentsView.includes("确认 (Enter)"));
    assert.ok(agentsView.includes("允许 (y)"));
    assert.ok(agentsView.includes("拒绝 (n)"));
    assert.ok(agentsView.includes("取消 (Esc)"));
    assert.ok(agentsView.includes('agent.interaction?.kind === "permission"'));

    assert.ok(askDeck.includes("请求授权确认"));
    assert.ok(mobileDetail.includes("请求授权确认"));
    assert.ok(mobileDetail.includes('agent.interaction?.kind === "permission"'));
  });
});

describe("B-295-05: Zero tab-switch style-recalc, memo-bust, or premature DOM-hibernation regressions", () => {
  test("CSS avoids universal descendant selectors under .v3-tab-layer.is-hidden", () => {
    const shellCss = readRepo("apps/desktop/src/styles/shell.css");
    const appCss = readRepo("apps/desktop/src/styles/app.css");

    assert.equal(shellCss.includes(".v3-tab-layer.is-hidden *"), false, "shell.css must not invalidate all descendants on tab switch");
    assert.equal(appCss.includes(".v3-tab-layer.is-hidden *"), false, "app.css must not invalidate all descendants/pseudos on tab switch");
    assert.ok(shellCss.includes("content-visibility: hidden;"));
  });

  test("ShellWork SplitPaneSlot memoizes AgentDetailPanel callbacks and AgentsView keeps active/working chat DOM warm", () => {
    const shellWork = readRepo("apps/desktop/src/shell/ShellWork.tsx");
    const agentsView = readRepo("apps/desktop/src/views/AgentsView.tsx");

    assert.ok(shellWork.includes("onModeChange={handleAgentModeChange}"));
    assert.ok(shellWork.includes("onBack={handleAgentBack}"));
    assert.ok(shellWork.includes("onOpenWorkbench={handleOpenWorkbench}"));

    assert.ok(
      agentsView.includes('agent.status !== "working" && agent.status !== "blocked"'),
      "must not destroy chat DOM of working/blocked tabs",
    );
    assert.ok(agentsView.includes("300_000"), "idle DOM hibernation threshold must be >= 5 minutes (300_000ms)");
  });
});
