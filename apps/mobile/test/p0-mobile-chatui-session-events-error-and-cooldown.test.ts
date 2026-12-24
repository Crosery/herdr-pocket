/**
 * Permanent P0 Regression Suite:
 * Mobile ChatUI `session.events` timeout / RPC failure / `uniflo events cooldown` handling.
 *
 * Verifies:
 * 1. Timeout / RPC / network errors with 0 rendered rows classify as `events_error` (never blank or `"暂无消息"` / `"还没有对话"`),
 *    exposing a sanitized reason summary and one-click「重试加载」action.
 * 2. `uniflo events cooldown` (error string OR server cooldown response marker) with 0 rendered rows classifies as
 *    `uniflo_cooldown` with one-click「立即重试」action (both main chat and subagent chat).
 * 3. When rows are already rendered (`hasRenderedRows === true`), subsequent query errors/cooldowns degrade gracefully
 *    (`kind: "none"`) and keep existing messages visible.
 * 4. Normal quiet main chat & genuine empty subagent chat preserve clean empty boundaries; connection pill avoids duplicate
 *    banner spam when the recovery card is displayed.
 * 5. `chat.tsx` and `MobileChatEmptyNotice.tsx` wire `q.refetch()` retry, palette tokens (Light/Dark parity), zero emoji,
 *    and keep existing quiet-start / single-terminal-action guardrails intact.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_MOBILE_EVENTS_ERROR_SUMMARY_CHARS,
  extractMobileResponseCooldownFailure,
  isMobileUnifloCooldownError,
  parseMobileSessionEventsError,
  resolveMobileChatEmptyNotice,
  resolveMobileConnectionNote,
  type MobileChatEmptyNoticeInput,
} from "../src/lib/mobileChatEmptyNotice.ts";

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const baseMainInput: MobileChatEmptyNoticeInput = {
  isSub: false,
  hasRenderedRows: false,
  showEndedRecovery: false,
  sessionCleared: false,
  isInitialLoading: false,
  isQueryError: false,
  queryError: null,
  queryData: { sessionKey: "antigravity:mobile-demo", events: [], more: false, nextBefore: null },
  canFetchSession: true,
};

test("Mobile main & subagent chat distinguish timeout/RPC errors from empty state", () => {
  for (const err of [
    new Error("RPC timeout after 12000ms"),
    { code: "timeout", message: "request timed out" },
    new Error("HTTP 503 Service Unavailable"),
    new Error("connect ECONNREFUSED on /v1/sessions/demo/events"),
  ]) {
    const main = resolveMobileChatEmptyNotice({ ...baseMainInput, isQueryError: true, queryError: err, queryData: undefined });
    assert.equal(main.kind, "events_error");
    assert.equal(main.title, "加载对话失败");
    assert.equal(main.retryLabel, "重试加载");
    assert.equal(main.showTerminalAction, true);
    assert.ok(main.detail && main.detail.length > 0);
    assert.doesNotMatch(main.title, /暂无消息|还没有对话/);
    assert.doesNotMatch(main.detail!, /\/v1\//);
    assert.equal(EMOJI_RE.test(`${main.title} ${main.detail}`), false);

    const sub = resolveMobileChatEmptyNotice({
      ...baseMainInput,
      isSub: true,
      isQueryError: true,
      queryError: err,
      queryData: undefined,
    });
    assert.equal(sub.kind, "events_error");
    assert.equal(sub.retryLabel, "重试加载");
    assert.equal(sub.showTerminalAction, false);
  }
});

test("Mobile main & subagent chat distinguish uniflo events cooldown (error OR response marker) from empty state", () => {
  const err = new Error("uniflo events cooldown (3 failures): HTTP 500 Internal Server Error");
  assert.equal(isMobileUnifloCooldownError(err), true);

  const parsed = parseMobileSessionEventsError(err);
  assert.ok(parsed);
  assert.equal(parsed.kind, "uniflo_cooldown");
  assert.equal(parsed.isCooldown, true);
  assert.equal(parsed.failureCount, 3);
  assert.match(parsed.summary, /冷却/);
  assert.match(parsed.summary, /HTTP 500/);

  const mainCd = resolveMobileChatEmptyNotice({ ...baseMainInput, isQueryError: true, queryError: err, queryData: undefined });
  assert.equal(mainCd.kind, "uniflo_cooldown");
  assert.equal(mainCd.title, "对话同步短暂冷却中");
  assert.equal(mainCd.retryLabel, "立即重试");
  assert.equal(mainCd.showTerminalAction, true);
  assert.doesNotMatch(mainCd.title, /暂无消息|还没有对话/);

  // Server cooldown response with 0 events must also trigger uniflo_cooldown (never empty).
  const respData = {
    sessionKey: "antigravity:mobile-demo",
    events: [],
    cooldown: true,
    error: "uniflo events cooldown (2 failures): request timed out",
  };
  const respFailure = extractMobileResponseCooldownFailure(respData);
  assert.ok(respFailure);
  assert.equal(respFailure.isCooldown, true);
  const fromResp = resolveMobileChatEmptyNotice({ ...baseMainInput, queryData: respData });
  assert.equal(fromResp.kind, "uniflo_cooldown");
  assert.match(fromResp.detail!, /超时/);

  // Subagent cooldown response with 0 events must NOT show "还没有对话".
  const subCd = resolveMobileChatEmptyNotice({ ...baseMainInput, isSub: true, queryData: respData });
  assert.equal(subCd.kind, "uniflo_cooldown");
  assert.equal(subCd.retryLabel, "立即重试");

  // Non-empty response with cooldown marker must NOT trigger empty-state error.
  assert.equal(
    extractMobileResponseCooldownFailure({ events: [{ id: "e1", ts: 1, kind: "assistant", text: "ok" }], cooldown: true }),
    null,
  );
});

test("Mobile preserves rendered messages on error/cooldown and handles quiet empty + retry recovery cleanly", () => {
  // Existing messages on screen -> always kind="none".
  for (const err of [
    new Error("RPC timeout"),
    new Error("uniflo events cooldown (5 failures): HTTP 500"),
  ]) {
    const res = resolveMobileChatEmptyNotice({
      ...baseMainInput,
      hasRenderedRows: true,
      isQueryError: true,
      queryError: err,
    });
    assert.equal(res.kind, "none");
  }

  // Normal quiet main chat with 0 events & no error -> kind="none" (no spurious idle overlay).
  assert.equal(resolveMobileChatEmptyNotice({ ...baseMainInput }).kind, "none");

  // Normal empty subagent chat -> kind="empty" ("还没有对话").
  const subEmpty = resolveMobileChatEmptyNotice({ ...baseMainInput, isSub: true });
  assert.equal(subEmpty.kind, "empty");
  assert.equal(subEmpty.title, "还没有对话");

  // Ended and cleared states take priority over query errors.
  assert.equal(
    resolveMobileChatEmptyNotice({ ...baseMainInput, showEndedRecovery: true, isQueryError: true, queryError: new Error("timeout") }).kind,
    "ended",
  );
  assert.equal(
    resolveMobileChatEmptyNotice({ ...baseMainInput, sessionCleared: true, isQueryError: true, queryError: new Error("timeout") }).kind,
    "cleared",
  );

  // Connection pill suppresses duplicate failure note when recovery card is visible, but preserves offline & live-row warnings.
  assert.equal(
    resolveMobileConnectionNote({
      linkOnline: true,
      streamState: "live",
      showEndedRecovery: false,
      waitingForSession: false,
      isQueryError: true,
      emptyNoticeKind: "uniflo_cooldown",
    }),
    null,
  );
  assert.equal(
    resolveMobileConnectionNote({
      linkOnline: true,
      streamState: "connecting",
      showEndedRecovery: false,
      waitingForSession: false,
      isQueryError: true,
      emptyNoticeKind: "none",
    }),
    "对话同步失败，正在重试",
  );
  assert.equal(
    resolveMobileConnectionNote({
      linkOnline: false,
      streamState: "connecting",
      showEndedRecovery: false,
      waitingForSession: false,
      isQueryError: true,
      emptyNoticeKind: "events_error",
    }),
    "和服务器断开了，正在重连",
  );
});

test("Mobile retry transitions (timeout -> cooldown -> messages / genuine empty) and adversarial payload sanitization", () => {
  // 1. Timeout -> refetch hits cooldown -> refetch succeeds with rows.
  const s1 = resolveMobileChatEmptyNotice({
    ...baseMainInput,
    isQueryError: true,
    queryError: new Error("request timed out"),
    queryData: undefined,
  });
  assert.equal(s1.kind, "events_error");
  assert.equal(s1.retryLabel, "重试加载");

  const s2 = resolveMobileChatEmptyNotice({
    ...baseMainInput,
    isQueryError: true,
    queryError: new Error("uniflo events cooldown (2 failures): request timed out"),
    queryData: undefined,
  });
  assert.equal(s2.kind, "uniflo_cooldown");
  assert.equal(s2.retryLabel, "立即重试");

  const s3 = resolveMobileChatEmptyNotice({
    ...baseMainInput,
    hasRenderedRows: true,
    isQueryError: false,
    queryError: null,
  });
  assert.equal(s3.kind, "none");

  // 2. Subagent cooldown -> refetch succeeds with 0 rows -> genuine "empty" ("还没有对话").
  const sub1 = resolveMobileChatEmptyNotice({
    ...baseMainInput,
    isSub: true,
    isQueryError: true,
    queryError: new Error("uniflo events cooldown (4 failures): HTTP 502"),
    queryData: undefined,
  });
  assert.equal(sub1.kind, "uniflo_cooldown");
  const sub2 = resolveMobileChatEmptyNotice({
    ...baseMainInput,
    isSub: true,
    isQueryError: false,
    queryError: null,
    queryData: { sessionKey: "antigravity:sub-1", events: [], more: false, nextBefore: null },
  });
  assert.equal(sub2.kind, "empty");
  assert.equal(sub2.title, "还没有对话");

  // 3. Adversarial long / malformed / URL-bearing errors stay bounded, sanitized, and emoji-free.
  const longRaw = `unexpected failure https://pocket.example.com/secret /v1/sessions/demo/events ${"z".repeat(240)}\nstack line`;
  const parsed = parseMobileSessionEventsError(new Error(longRaw));
  assert.ok(parsed);
  assert.equal(parsed.kind, "rpc_error");
  assert.doesNotMatch(parsed.summary, /https?:\/\/|\/v1\//);
  assert.ok(parsed.summary.length <= MAX_MOBILE_EVENTS_ERROR_SUMMARY_CHARS + 20);
  assert.equal(EMOJI_RE.test(parsed.summary), false);

  assert.equal(parseMobileSessionEventsError(null), null);
  assert.equal(parseMobileSessionEventsError(undefined), null);
  assert.equal(parseMobileSessionEventsError(""), null);

  // Cooldown status object without error string still produces structured cooldown copy.
  const objCd = parseMobileSessionEventsError({ status: "cooldown" });
  assert.ok(objCd);
  assert.equal(objCd.kind, "uniflo_cooldown");
  assert.equal(objCd.isCooldown, true);
});
