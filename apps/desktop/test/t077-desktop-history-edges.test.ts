/**
 * T-21 / history-edges Desktop & Protocol regression suite.
 *
 * Covers the 5 desktop/protocol history-edges invariants with compiled runtime & real component execution:
 * 1. Reused `call_id` & interleaved `request_user_input_async` prompt lifecycles (`askQuestion` + `agentPromptGuard`).
 * 2. Pure-noise older history pages & 20,000 pagination cap never falsely claiming "对话开头" (`chatFold` + `chatThreadLedger` + `olderHistoryResilience` + `<ChatHistoryTopStatus />`).
 * 3. Cross-page shift=1 `<command-name>` / `<local-command-stdout|stderr>` coalescing without duplicate generic cards (`mergeAdjacentSplitCommandLabel` + `foldConvEvents`).
 * 4. Compiled `<SessionRecoveryModal />` excluding `blocked` from in-place replace and forwarding `expectedTargetSessionKey`.
 * 5. Compiled `<RewindModal />` forwarding `expectedSessionKey` / `expectedProgramPid` and preserving well-formed 20,001+ char UTF-16 surrogate pairs on replay roundtrip.
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/t077-desktop-history-edges.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import * as protocol from "@herdr-pocket/protocol";
import type { Agent, ConvEvent, RestorableSession } from "@herdr-pocket/protocol";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const REACT_HOST_KEY = "__t077HistEdgesReactHost";
const RPC_KEY = "__t077HistEdgesRpc";

const host = createDesktopInteractiveHost();
const rpcState: {
  handler: ((deviceId: string, method: string, params: Record<string, unknown>) => Promise<unknown>) | null;
} = { handler: null };

(globalThis as Record<string, unknown>)[REACT_HOST_KEY] = host;
(globalThis as Record<string, unknown>)[RPC_KEY] = rpcState;
if (typeof globalThis.requestAnimationFrame !== "function") {
  (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
  (globalThis as Record<string, unknown>).cancelAnimationFrame = (id: ReturnType<typeof setTimeout>) => clearTimeout(id);
}

installDesktopTsxHooks({
  namespace: "t077-hist-edges",
  resolveOverride(specifier) {
    if (specifier === "../lib/relay" || specifier.endsWith("/lib/relay") || specifier.endsWith("/lib/relay.ts")) {
      return { url: "virtual-t077-hist-edges:relay", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualDesktopReactSource(REACT_HOST_KEY),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    relay: `
      export async function rpcCall(deviceId, method, params) {
        const h = globalThis[${JSON.stringify(RPC_KEY)}]?.handler;
        if (!h) throw new Error("unexpected rpcCall: " + method);
        return await h(deviceId, method, params || {});
      }
      export function subscribeRpc() { return () => {}; }
      export function getSocketState() { return "open"; }
    `,
  },
});

const React = (await import("react")).default as unknown as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const { findOpenQuestionToolCallWithId } = await import("../src/lib/askQuestion.ts");
const { inspectAgentPrompt, currentPromptDeck } = await import("../src/lib/agentPromptGuard.ts");
const {
  MAX_PAGINATED_EVENTS,
  foldConvEvents,
  mergeConvEvents,
  reconcileSessionEventsBatch,
} = await import("../src/lib/chatFold.ts");
const { advanceChatThread } = await import("../src/lib/chatThreadLedger.ts");
const { fetchOlderHistoryPageWithRetry } = await import("../src/lib/olderHistoryResilience.ts");
const { liveStore } = await import("../src/lib/store.ts");
const { shellStore, closeRecoveryModal } = await import("../src/shell/shellStore.ts");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { ChatHistoryTopStatus } = await import("../src/components/ChatEmptyStateNotice.tsx");
const { SessionRecoveryModal, restoreCacheStore } = await import("../src/components/SessionRecoveryModal.tsx");
const { RewindModal } = await import("../src/components/RewindModal.tsx");

const BASE_TS = Date.UTC(2030, 0, 1);
const SESSION_A = "codex:anon-session-a";

const BASE_AGENT: Agent = {
  key: "dev-anon:win-a",
  deviceId: "dev-anon",
  localId: "win-a",
  name: "workspace-demo",
  space: "workspace-demo",
  cwd: "/workspace/demo",
  harness: "codex",
  source: "hc",
  status: "idle",
  sessionKey: SESSION_A,
  programPid: 4242,
};

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeEvent(
  seq: number,
  kind: ConvEvent["kind"],
  extra: Record<string, unknown> = {},
  session = SESSION_A,
): ConvEvent {
  return {
    id: `${session}-${seq}`,
    session,
    kind,
    ts: BASE_TS + seq * 100,
    pos: String(seq),
    ...(kind === "user_message" || kind === "assistant_message" ? { text: `synthetic note ${seq}` } : {}),
    ...extra,
  } as ConvEvent;
}

afterEach(() => {
  host.reset();
  rpcState.handler = null;
});

describe("1. Async question call_id reuse & lifecycle invariants", () => {
  const qCall = (seq: number, callId: string, name = "request_user_input_async"): ConvEvent =>
    makeEvent(seq, "tool_call", {
      name,
      call_id: callId,
      input: {
        questions: [
          {
            header: "theme",
            question: "Select workspace theme?",
            options: [{ label: "Dark mode" }, { label: "Light mode" }],
          },
        ],
      },
    });

  const qAck = (seq: number, callId: string, output: string, extra: Record<string, unknown> = {}): ConvEvent =>
    makeEvent(seq, "tool_result", {
      name: "request_user_input_async",
      call_id: callId,
      output,
      ...extra,
    });

  const RECEIPT = '{"accepted":true}';
  const FINAL = '{"answers":{"theme":"Dark mode"}}';

  test("reused call_id in a later turn remains open despite earlier settled tool_result", () => {
    const events: ConvEvent[] = [
      qCall(1, "q1"),
      qAck(2, "q1", FINAL),
      makeEvent(3, "turn_end"),
      makeEvent(4, "user_message", { text: "continue" }),
      qCall(5, "q1"),
      qAck(6, "q1", RECEIPT),
    ];
    const merged = mergeConvEvents(mergeConvEvents([], events.slice(-2)), events.slice(0, -1));
    const open = findOpenQuestionToolCallWithId(merged);
    assert.equal(open?.callId, "q1");

    const owner: Agent = { ...BASE_AGENT, status: "working" };
    const inspection = inspectAgentPrompt(owner, merged, SESSION_A);
    assert.equal(inspection.prompt?.call?.callId, "q1");
    const deck = inspection.prompt ? currentPromptDeck(inspection.prompt, merged, [], owner.status) : null;
    assert.equal(deck?.callId, "q1");
  });

  test("interleaved async questions settle individually, partial results do not close, sync closes on turn_end", () => {
    const interleaved = [
      qCall(1, "q1"),
      qAck(2, "q1", RECEIPT),
      qCall(3, "q2"),
      qAck(4, "q2", RECEIPT),
      qAck(5, "q1", FINAL),
    ];
    assert.equal(findOpenQuestionToolCallWithId(interleaved)?.callId, "q2");

    const partialResult = [qCall(1, "q1"), qAck(2, "q1", '{"ans', { partial: true })];
    assert.equal(findOpenQuestionToolCallWithId(partialResult)?.callId, "q1");

    const syncEnded = [qCall(1, "q1", "request_user_input"), makeEvent(2, "turn_end")];
    assert.equal(findOpenQuestionToolCallWithId(syncEnded), null);
  });
});

describe("2. Pure-noise older pages & 20,000 cap top-of-history honesty", () => {
  test("reconcileSessionEventsBatch keeps advancing cursor across empty filtered noise pages and stops on stagnant cursors", () => {
    const owner = { agentKey: BASE_AGENT.key, sessionKey: SESSION_A };
    const verdict = reconcileSessionEventsBatch({
      kind: "older",
      prevEvents: [],
      owner,
      track: owner,
      requestAgentKey: BASE_AGENT.key,
      requestSessionKey: SESSION_A,
      responseSessionKey: SESSION_A,
      responseEvents: [],
      more: true,
      nextBefore: "201",
      beforeCursor: "401",
    });
    assert.equal(verdict.action, "merge");
    assert.equal(verdict.olderCursor, "201");

    const stagnant = reconcileSessionEventsBatch({
      kind: "older",
      prevEvents: [],
      owner,
      track: owner,
      requestAgentKey: BASE_AGENT.key,
      requestSessionKey: SESSION_A,
      responseSessionKey: SESSION_A,
      responseEvents: [],
      more: true,
      nextBefore: "401",
      beforeCursor: "401",
    });
    assert.equal(stagnant.olderCursor, null);
  });

  test("advanceChatThread + fetchOlderHistoryPageWithRetry + <ChatHistoryTopStatus /> skip pure-noise pages and never mark capped 20,001/20,400 histories as 对话开头", async () => {
    const renderTopBanner = (props: {
      loadingOlder: boolean;
      loadOlderError: boolean;
      olderCursor: string | null;
      hasLoadedOlder: boolean;
      hasRows: boolean;
    }) => {
      const tree = host.render(ChatHistoryTopStatus as unknown as (p: Record<string, unknown>) => unknown, {
        ...props,
        onRetryOlder: () => {},
      });
      return collectText(tree);
    };

    const runOlderCycle = async (
      head: ConvEvent[],
      initialCursor: string | null,
      fetchPage: (before: string, limit: number) => Promise<{ sessionKey: string; events: ConvEvent[]; more: boolean; nextBefore: string | null }>,
    ) => {
      const owner = { agentKey: BASE_AGENT.key, sessionKey: SESSION_A };
      let thread = { sessionKey: SESSION_A as string | null, events: head };
      let curCursor = initialCursor;
      let hasLoadedOlder = false;
      const checkCap = (nextThread: typeof thread, pageEvents: ConvEvent[], nextCur: string | null) =>
        nextThread.events.length >= MAX_PAGINATED_EVENTS &&
        (Boolean(nextCur) || (pageEvents.length > 0 && !nextThread.events.some((e) => e.id === pageEvents[0]!.id)));

      let guard = 0;
      while (curCursor && guard < 200) {
        guard += 1;
        const reqCursor = curCursor;
        const fetched = await fetchOlderHistoryPageWithRetry({
          isAutoFill: false,
          isStale: () => false,
          fetchPage: (limit) => fetchPage(reqCursor, limit),
          sleep: async () => {},
        });
        assert.equal(fetched.stale, false);
        const res = fetched.result;
        const verdict = reconcileSessionEventsBatch({
          kind: "older",
          prevEvents: [],
          owner,
          track: owner,
          requestAgentKey: BASE_AGENT.key,
          requestSessionKey: SESSION_A,
          responseSessionKey: res.sessionKey,
          responseEvents: res.events,
          more: res.more,
          nextBefore: res.nextBefore,
          beforeCursor: reqCursor,
        });
        assert.equal(verdict.action, "merge");
        curCursor = verdict.olderCursor ?? null;
        if (res.events.length > 0) {
          thread = advanceChatThread(thread, verdict.nextOwner.sessionKey, res.events, "older");
          if (checkCap(thread, res.events, curCursor)) {
            curCursor = null;
            hasLoadedOlder = false;
            break;
          }
          hasLoadedOlder = true;
        } else if (!curCursor) {
          hasLoadedOlder = true;
        }
      }

      const banner = renderTopBanner({
        loadingOlder: false,
        loadOlderError: false,
        olderCursor: curCursor,
        hasLoadedOlder,
        hasRows: thread.events.length > 0,
      });
      return {
        first: thread.events[0]?.pos,
        count: thread.events.length,
        cursor: curCursor,
        claimsTop: banner.includes("对话开头"),
      };
    };

    // (a) Pure-noise middle page: 401 -> empty noise page (nextBefore: "201") -> real page 1..200.
    const oldestPage = Array.from({ length: 200 }, (_, i) => makeEvent(i + 1, "user_message"));
    const newestPage = Array.from({ length: 200 }, (_, i) => makeEvent(i + 401, "user_message"));
    const afterNoise = await runOlderCycle(newestPage, "401", async (before) => {
      if (before === "401") return { sessionKey: SESSION_A, events: [], more: true, nextBefore: "201" };
      if (before === "201") return { sessionKey: SESSION_A, events: oldestPage, more: false, nextBefore: null };
      throw new Error(`unexpected cursor ${before}`);
    });
    assert.equal(afterNoise.first, "1");
    assert.equal(afterNoise.count, 400);
    assert.equal(afterNoise.cursor, null);
    assert.equal(afterNoise.claimsTop, true);

    // (b) Exact cap (20,000) reaches pos="1" and legitimately claims "对话开头".
    // (c) Over cap (20,001 & 20,400) stops at 20,000 and MUST NOT falsely claim "对话开头".
    for (const total of [MAX_PAGINATED_EVENTS, MAX_PAGINATED_EVENTS + 1, MAX_PAGINATED_EVENTS + 400]) {
      const all = Array.from({ length: total }, (_, i) => makeEvent(i + 1, "user_message"));
      const snap = await runOlderCycle(all.slice(-200), String(total - 199), async (before, limit) => {
        const end = Number(before) - 1;
        const start = Math.max(0, end - limit);
        return {
          sessionKey: SESSION_A,
          events: all.slice(start, end),
          more: start > 0,
          nextBefore: start > 0 ? String(start + 1) : null,
        };
      });
      assert.equal(snap.count, MAX_PAGINATED_EVENTS);
      assert.equal(snap.cursor, null);
      if (total === MAX_PAGINATED_EVENTS) {
        assert.equal(snap.first, "1");
        assert.equal(snap.claimsTop, true);
      } else {
        assert.notEqual(snap.first, "1");
        assert.equal(snap.claimsTop, false);
      }
    }
  });
});

describe("3. Cross-page shift=1 split command output coalescing", () => {
  test("mergeAdjacentSplitCommandLabel pairs named slash command with generic split output only", () => {
    const named = { command: "/status", text: "preview result", isError: false, ts: BASE_TS };
    const generic = { command: "命令输出", text: "preview result\r\n", isError: false, ts: BASE_TS + 200 };
    assert.equal(protocol.mergeAdjacentSplitCommandLabel(named, generic), "/status");
    assert.equal(protocol.mergeAdjacentSplitCommandLabel(generic, named), "/status");

    assert.equal(protocol.mergeAdjacentSplitCommandLabel(named, { ...named, ts: BASE_TS + 200 }), null);
    assert.equal(protocol.mergeAdjacentSplitCommandLabel(generic, { ...generic, ts: BASE_TS + 200 }), null);
    assert.equal(protocol.mergeAdjacentSplitCommandLabel(named, { ...generic, isError: true }), null);
    assert.equal(protocol.mergeAdjacentSplitCommandLabel(named, { ...generic, ts: BASE_TS + 20_000 }), null);
  });

  test("foldConvEvents deduplicates split stdout/stderr command_result across shift=1 page boundary", () => {
    for (const [isError, subtype, genericLabel] of [
      [false, "command_output", "命令输出"],
      [true, "command_error", "命令失败"],
    ] as const) {
      const coalescedFromFirstPage = makeEvent(1, "system", {
        subtype,
        summary: "/status",
        text: "preview result",
      });
      const uncoalescedFromShiftedPage = makeEvent(2, "system", {
        subtype,
        summary: genericLabel,
        text: "preview result",
      });
      const rows = foldConvEvents([coalescedFromFirstPage, uncoalescedFromShiftedPage], "standard");
      const cmdRows = rows.filter((r) => r.kind === "command_result");
      assert.equal(cmdRows.length, 1);
      assert.equal(cmdRows[0]!.command, "/status");
      assert.equal(cmdRows[0]!.isError, isError);
    }
  });
});

describe("4. Compiled <SessionRecoveryModal /> blocked guard & expectedTargetSessionKey", () => {
  const chosenItem: RestorableSession = {
    id: "uniflo:codex:chosen-run",
    sessionKey: "codex:chosen-run",
    source: "uniflo_recent",
    reason: "history",
    canResume: true,
    harness: "codex",
    title: "匿名历史任务",
    cwd: "/workspace/demo",
    lastSeenAt: Date.now() - 60_000,
  };

  async function renderAndClickRecovery(agentStatus: "idle" | "working" | "blocked", openInNewTab = false) {
    const prevLive = liveStore.get();
    const prevShell = shellStore.get();
    const prevCache = restoreCacheStore.get();
    const resumeRequests: Array<Record<string, unknown>> = [];

    try {
      host.reset();
      liveStore.set({
        ...prevLive,
        devices: {
          [BASE_AGENT.deviceId]: { id: BASE_AGENT.deviceId, name: "工作站A", kind: "host", online: true } as never,
        },
        agents: { [BASE_AGENT.deviceId]: [{ ...BASE_AGENT, status: agentStatus }] },
      });
      restoreCacheStore.set({
        byHost: {
          [BASE_AGENT.deviceId]: {
            autoResume: false,
            autoResuming: false,
            autoResumedCount: 0,
            unifloReady: true,
            trackedLostCount: 0,
            items: [chosenItem],
          },
        },
        updatedAt: Date.now(),
      });
      shellStore.set({
        ...prevShell,
        tabs: [{ id: `agent:${BASE_AGENT.key}`, kind: "agent", agentKey: BASE_AGENT.key, mode: "chat" } as never],
        activeTabId: `agent:${BASE_AGENT.key}`,
        recoveryOpen: true,
        recoverySeed: {
          source: "slash_resume",
          agentStatus,
          hostId: BASE_AGENT.deviceId,
          currentSessionKey: SESSION_A,
          localId: BASE_AGENT.localId,
          agentKey: BASE_AGENT.key,
          cwd: BASE_AGENT.cwd,
          harness: BASE_AGENT.harness,
        },
      });

      rpcState.handler = async (_hostId, method, params) => {
        if (method === "restore.list") {
          return {
            autoResume: false,
            autoResuming: false,
            autoResumedCount: 0,
            unifloReady: true,
            trackedLostCount: 0,
            items: [chosenItem],
          };
        }
        if (method === "restore.resume") {
          resumeRequests.push(params);
          return {
            resumed: [{ harness: "codex", agent: "dev-anon:win-new", inPlace: Boolean(params.replaceTarget) }],
            replacedAddress: params.replaceTarget ? BASE_AGENT.localId : undefined,
            skipped: 0,
            errors: [],
          };
        }
        return {};
      };

      const renderModal = () => {
        function Wrapper() {
          return React.createElement(ToastProvider, null, React.createElement(SessionRecoveryModal, null));
        }
        return host.render(Wrapper as (p: Record<string, unknown>) => unknown);
      };

      let tree = renderModal();
      host.flushEffects();
      await flushAsync();
      tree = renderModal();
      const modalText = collectText(tree);

      const newTabBtn = findNodes(
        tree,
        (n) => n.tag === "button" && typeof n.props?.["aria-label"] === "string" && n.props["aria-label"].startsWith("在新标签恢复"),
      )[0];
      const primaryBtn = findNodes(
        tree,
        (n) =>
          n.tag === "button" &&
          (collectText([n]).trim() === "原位切换" || collectText([n]).trim() === "恢复"),
      )[0];
      assert.ok(primaryBtn, `expected primary resume button for status=${agentStatus}`);

      if (openInNewTab) {
        assert.ok(newTabBtn, "expected new-tab resume icon button when idle");
        (newTabBtn.props.onClick as () => void)();
      } else {
        (primaryBtn.props.onClick as () => void)();
      }
      await flushAsync();

      return {
        modalText,
        primaryLabel: collectText([primaryBtn]).trim(),
        hasNewTabBtn: Boolean(newTabBtn),
        req: resumeRequests[0]!,
        tabs: shellStore.get().tabs,
      };
    } finally {
      closeRecoveryModal();
      restoreCacheStore.set(prevCache);
      shellStore.set(prevShell);
      liveStore.set(prevLive);
    }
  }

  test("blocked and working agents forbid in-place replacement; idle passes expectedTargetSessionKey", async () => {
    const blocked = await renderAndClickRecovery("blocked");
    assert.equal(blocked.primaryLabel, "恢复");
    assert.equal(blocked.hasNewTabBtn, false);
    assert.match(blocked.modalText, /等待确认 · Enter 同空间新开/);
    assert.equal(blocked.req.replaceTarget, undefined);
    assert.equal(blocked.req.expectedTargetSessionKey, undefined);
    assert.equal(blocked.tabs.some((t) => t.kind === "agent" && t.agentKey === BASE_AGENT.key), true);
    assert.equal(blocked.tabs.some((t) => t.kind === "agent" && t.agentKey === "dev-anon:win-new"), true);

    const working = await renderAndClickRecovery("working");
    assert.equal(working.primaryLabel, "恢复");
    assert.equal(working.hasNewTabBtn, false);
    assert.equal(working.req.replaceTarget, undefined);

    const idle = await renderAndClickRecovery("idle");
    assert.equal(idle.primaryLabel, "原位切换");
    assert.equal(idle.hasNewTabBtn, true);
    assert.equal(idle.req.replaceTarget, true);
    assert.equal(idle.req.expectedTargetSessionKey, SESSION_A);
    assert.equal(idle.tabs.some((t) => t.kind === "agent" && t.agentKey === "dev-anon:win-new"), true);

    const newTab = await renderAndClickRecovery("idle", true);
    assert.equal(newTab.req.replaceTarget, undefined);
    assert.equal(newTab.req.expectedTargetSessionKey, undefined);
  });
});

describe("5. Compiled <RewindModal /> expected session guards & 20,001-char surrogate-pair roundtrip", () => {
  test("clicking real reset & native undo buttons passes expectedSessionKey/expectedProgramPid and preserves well-formed 20,001-char surrogate pairs", async () => {
    const fullText = `${"x".repeat(19_999)}🌕`;
    assert.equal(fullText.length, 20_001);
    assert.equal(fullText.isWellFormed(), true);

    const firstEv = makeEvent(1, "user_message", { text: fullText });
    const turns = protocol.extractRewindTurns([firstEv]);

    const sentParams: Array<Record<string, unknown>> = [];
    const completions: Array<{ mode: string; restoredText?: string }> = [];
    rpcState.handler = async (_dev, method, params) => {
      assert.equal(method, "session.rewind");
      sentParams.push(params);
      // Simulate a legacy host slicing messageText at UTF-16 code unit 20,000 (splitting the surrogate pair).
      const echoed = typeof params.messageText === "string" ? params.messageText.slice(0, 20_000) : undefined;
      return { command: "/new", boundaryTs: BASE_TS, restoredText: echoed };
    };

    const opencodeAgent: Agent = { ...BASE_AGENT, harness: "opencode" };
    const renderRewind = (agent: Agent) => {
      function Wrapper() {
        return React.createElement(
          ToastProvider,
          null,
          React.createElement(RewindModal, {
            open: true,
            onOpenChange: () => {},
            agent,
            turns,
            isTurnBusy: false,
            onRewindComplete: (payload: { mode: string; restoredText?: string }) => completions.push(payload),
            onSwitchToTerminal: () => {},
          }),
        );
      }
      return host.render(Wrapper as (p: Record<string, unknown>) => unknown);
    };

    // 1. Codex context reset replay button: verifies expectedSessionKey, expectedProgramPid & 20,001-char surrogate preservation.
    let tree = renderRewind(BASE_AGENT);
    host.flushEffects();
    tree = renderRewind(BASE_AGENT);
    const resetBtn = findNodes(tree, (n) => n.tag === "button" && collectText([n]).includes("重置对话"))[0];
    assert.ok(resetBtn, "expected 重置对话 button");
    (resetBtn.props.onClick as () => void)();
    await flushAsync();

    assert.equal(sentParams.length, 1);
    assert.equal(sentParams[0]!.expectedSessionKey, SESSION_A);
    assert.equal(sentParams[0]!.expectedProgramPid, BASE_AGENT.programPid);
    assert.equal(completions.length, 1);
    assert.equal(completions[0]!.restoredText, fullText);
    assert.equal(completions[0]!.restoredText?.length, 20_001);
    assert.equal(completions[0]!.restoredText?.isWellFormed(), true);

    // 2. OpenCode native /undo button: verifies expectedSessionKey & expectedProgramPid on native mode.
    host.reset();
    tree = renderRewind(opencodeAgent);
    host.flushEffects();
    tree = renderRewind(opencodeAgent);
    const undoBtn = findNodes(tree, (n) => n.tag === "button" && collectText([n]).includes("原生 /undo"))[0];
    assert.ok(undoBtn, "expected 原生 /undo button");
    (undoBtn.props.onClick as () => void)();
    await flushAsync();

    assert.equal(sentParams.length, 2);
    assert.equal(sentParams[1]!.mode, "native_undo");
    assert.equal(sentParams[1]!.expectedSessionKey, SESSION_A);
    assert.equal(sentParams[1]!.expectedProgramPid, BASE_AGENT.programPid);
  });
});
