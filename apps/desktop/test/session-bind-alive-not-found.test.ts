import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  classifyChatEmptyNotice,
  isLiveBusyAgent,
  resolveSessionNotFoundVerdict,
} from "../src/lib/sessionEventsCache.ts";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function readDesktopSrc(relPath: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, relPath), "utf8");
}

test("resolveSessionNotFoundVerdict preserves rendered ChatUI while non-shell TUI is alive, and wipes only when exited/shell", () => {
  // 1. Live non-shell agent with rendered history: NEVER wipe history, NEVER set sessionEnded
  assert.deepEqual(
    resolveSessionNotFoundVerdict({
      exitedToShell: false,
      isShell: false,
      renderedEventsCount: 12,
      recentClear: false,
    }),
    {
      shouldWipeSession: false,
      setSessionEnded: false,
      showBindingHint: false,
    },
  );

  // 2. Live non-shell agent with 0 rendered events: do not wipe, show binding hint instead of crash banner
  assert.deepEqual(
    resolveSessionNotFoundVerdict({
      exitedToShell: false,
      isShell: false,
      renderedEventsCount: 0,
      recentClear: false,
    }),
    {
      shouldWipeSession: false,
      setSessionEnded: false,
      showBindingHint: true,
    },
  );

  // 3. Truly crashed/exited-to-shell terminal: wipe and show ended recovery (unless recent /clear)
  assert.deepEqual(
    resolveSessionNotFoundVerdict({
      exitedToShell: true,
      isShell: false,
      renderedEventsCount: 8,
      recentClear: false,
    }),
    {
      shouldWipeSession: true,
      setSessionEnded: true,
      showBindingHint: false,
    },
  );

  // 4. Bare shell or recent clean reset: wipe without crash banner when recentClear is true
  assert.deepEqual(
    resolveSessionNotFoundVerdict({
      exitedToShell: false,
      isShell: true,
      renderedEventsCount: 4,
      recentClear: true,
    }),
    {
      shouldWipeSession: true,
      setSessionEnded: false,
      showBindingHint: false,
    },
  );
});

test("classifyChatEmptyNotice and isLiveBusyAgent block bogus session_ended while working/blocked and handle idle unassociated agents", () => {
  assert.equal(isLiveBusyAgent({ exitedToShell: false, isShell: false, agentStatus: "working" }), true);
  assert.equal(isLiveBusyAgent({ exitedToShell: false, isShell: false, agentStatus: "blocked" }), true);
  assert.equal(isLiveBusyAgent({ exitedToShell: false, isShell: false, agentStatus: "idle" }), false);
  assert.equal(isLiveBusyAgent({ exitedToShell: true, isShell: false, agentStatus: "working" }), false);
  assert.equal(isLiveBusyAgent({ exitedToShell: false, isShell: true, agentStatus: "working" }), false);

  // Even if sessionEnded was somehow true, live working/blocked non-shell agents NEVER show session_ended!
  for (const agentStatus of ["working", "blocked"] as const) {
    assert.equal(
      classifyChatEmptyNotice({
        hasAnyRenderedRows: false,
        isPlainShellChat: false,
        activeSub: false,
        sessionEnded: true,
        exitedToShell: false,
        isShell: false,
        sessionKey: undefined,
        hostSources: ["hc", "uniflo"],
        isInitialLoading: false,
        isBindingSession: false,
        agentStatus,
        awaitingReply: false,
        hasSending: false,
      }),
      "binding_session",
      `agentStatus=${agentStatus} with !sessionKey must show binding_session instead of session_ended`,
    );

    assert.notEqual(
      classifyChatEmptyNotice({
        hasAnyRenderedRows: false,
        isPlainShellChat: false,
        activeSub: false,
        sessionEnded: true,
        exitedToShell: false,
        isShell: false,
        sessionKey: "omp:root-1",
        hostSources: ["hc", "uniflo"],
        isInitialLoading: false,
        isBindingSession: false,
        agentStatus,
        awaitingReply: false,
        hasSending: false,
      }),
      "session_ended",
      `agentStatus=${agentStatus} with active sessionKey must never show session_ended`,
    );
  }

  // Idle unassociated agent after probe retries -> explicit session_unbound guidance (not bogus crash banner)
  assert.equal(
    classifyChatEmptyNotice({
      hasAnyRenderedRows: false,
      isPlainShellChat: false,
      activeSub: false,
      sessionEnded: false,
      exitedToShell: false,
      isShell: false,
      sessionKey: undefined,
      hostSources: ["hc", "uniflo"],
      isInitialLoading: false,
      isBindingSession: false,
      agentStatus: "idle",
      awaitingReply: false,
      hasSending: false,
    }),
    "session_unbound",
  );

  // Truly exited-to-shell without sessionKey still shows session_ended
  assert.equal(
    classifyChatEmptyNotice({
      hasAnyRenderedRows: false,
      isPlainShellChat: false,
      activeSub: false,
      sessionEnded: true,
      exitedToShell: true,
      isShell: false,
      sessionKey: undefined,
      hostSources: ["hc", "uniflo"],
      isInitialLoading: false,
      isBindingSession: false,
      agentStatus: "idle",
      awaitingReply: false,
      hasSending: false,
    }),
    "session_ended",
  );
});

test("AgentsView wires live not_found protection, liveBusyAgent banner gate, and retryable session_unbound UI", () => {
  const src = readDesktopSrc("src/views/AgentsView.tsx");
  assert.ok(src.includes("resolveSessionNotFoundVerdict("), "AgentsView must delegate not_found handling to resolveSessionNotFoundVerdict");
  assert.ok(src.includes("isLiveBusyAgent("), "AgentsView must gate crash banner via isLiveBusyAgent");
  assert.ok(src.includes('emptyNoticeKind === "session_unbound"'), "AgentsView must render actionable session_unbound guidance");
  assert.ok(src.includes("重试关联"), "AgentsView session_unbound state must offer one-click retry bind action");

  const nfIdx = src.indexOf('if (st?.code === "not_found")');
  assert.ok(nfIdx >= 0);
  const nfBlock = src.slice(nfIdx, nfIdx + 900);
  const guardIdx = nfBlock.indexOf("if (!nfVerdict.shouldWipeSession)");
  const resetIdx = nfBlock.indexOf("resetSessionViewState(");
  assert.ok(guardIdx >= 0 && resetIdx > guardIdx, "live not_found must early-return before resetSessionViewState()");
});
