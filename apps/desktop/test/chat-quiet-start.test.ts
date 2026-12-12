import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { reconcileSessionEventsBatch } from "../src/lib/chatFold.ts";
import { classifyChatEmptyNotice, type ChatEmptyNoticeInput } from "../src/lib/sessionEventsCache.ts";

const fresh: ChatEmptyNoticeInput = {
  hasAnyRenderedRows: false,
  isPlainShellChat: false,
  activeSub: false,
  sessionEnded: false,
  exitedToShell: false,
  sessionKey: undefined,
  isInitialLoading: false,
  isBindingSession: false,
  agentStatus: "idle",
  awaitingReply: false,
  hasSending: false,
  hasHistory: false,
};
const notice = (patch: Partial<ChatEmptyNoticeInput>) => classifyChatEmptyNotice({ ...fresh, ...patch });

test("a fresh chat stays quiet through background probes, including when a draft is present", () => {
  for (const sessionKey of [null, undefined, "new"]) {
    for (const agentStatus of ["idle", "working", "blocked"]) {
      for (const isBindingSession of [true, false]) {
        assert.equal(notice({ sessionKey, agentStatus, isBindingSession }), "none");
      }
    }
  }
  assert.equal(notice({ isInitialLoading: true }), "none");
  assert.equal(notice({ isBindingSession: true, hasHistory: true, hasSending: true }), "none");
  assert.equal(notice({ isBindingSession: true, hasHistory: true, agentStatus: "working" }), "none");
});

test("offline, actual request failure, missing history and exit still have recovery paths", () => {
  assert.equal(notice({ hostSources: ["hc"] }), "uniflo_offline");
  assert.equal(notice({ bindFailed: true }), "session_unbound");
  assert.equal(notice({ sessionEnded: true }), "session_ended");
  assert.equal(notice({ hasHistory: true, isBindingSession: true }), "binding_session");
  assert.equal(notice({ hasHistory: true }), "session_unbound");
  assert.equal(notice({ hasAnyRenderedRows: true, bindFailed: true }), "none");
  assert.equal(notice({ activeSub: true }), "empty");
});

test("cold bind uses the original request key, never resurrects an old session", () => {
  const view = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
  const probe = view.slice(view.indexOf("const probeBind"), view.indexOf("function scheduleSlowBackgroundBind"));
  assert.match(probe, /applySessionEventsResponse\("initial", agent.key, agent.sessionKey, res,/);
  const owner = { agentKey: "a", sessionKey: null };
  const batch = {
    kind: "initial" as const,
    prevEvents: [],
    owner,
    track: owner,
    requestAgentKey: "a",
    responseSessionKey: "first",
    responseEvents: [{ id: "one", session: "first", ts: 100, kind: "user_message" as const, text: "hello" }],
  };
  assert.deepEqual(reconcileSessionEventsBatch(batch).events, batch.responseEvents);
  assert.equal(reconcileSessionEventsBatch({ ...batch, requestSessionKey: "first" }).action, "discard");
  assert.equal(reconcileSessionEventsBatch({ ...batch, owner: { ...owner, sessionKey: "next" } }).action, "discard");
});
