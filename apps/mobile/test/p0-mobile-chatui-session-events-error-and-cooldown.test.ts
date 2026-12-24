/**
 * Permanent P0 Regression & Compiled Light/Dark Component Render Suite:
 * Mobile ChatUI `session.events` timeout / RPC failure / `uniflo events cooldown` handling.
 *
 * Verifies:
 * 1. Timeout / RPC / network errors and real `uniflo.ts` `: 5xx` suffix errors with 0 rendered rows
 *    classify as `events_error` (never blank or `"暂无消息"` / `"还没有对话"`), with sanitized reason
 *    summaries (zero `sessionKey`, `/v1/...`, `Bearer`, `?token=`, `/private/`, `/var/`, `/tmp/` leakage).
 * 2. `uniflo events cooldown` (error string OR server cooldown response marker) with 0 rendered rows
 *    classifies as `uniflo_cooldown` with one-click「立即重试」action (main & subagent).
 * 3. Chinese timeout/offline copy (`请求超时`, `电脑那边没有及时回应`, `这台电脑不在线`, `连接断开了`, `还没连上服务器`)
 *    classifies accurately.
 * 4. Existing rendered messages (`hasRenderedRows === true`) degrade gracefully (`kind: "none"`).
 * 5. Real compiled `<MobileChatEmptyNotice />` via `_tsxRenderHelper.mjs` renders cleanly across
 *    Light & Dark themes: `events_error` / `uniflo_cooldown`, `retrying={true}` (`正在重试…`, disabled+loading),
 *    working `onRetry` / `onSwitchToTerminal` callbacks, 0 Emoji, and 0 `sticky`/`absolute` positioning.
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
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  flattenStyle,
  installMobileTsxHooks,
  type RenderedNode,
} from "./_tsxRenderHelper.mjs";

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

test("Mobile parses real uniflo :5xx suffix, Chinese timeout/offline messages, and redacts secrets/paths/sessionKeys", () => {
  const rawUniflo500 = "uniflo /v1/sessions/antigravity%3A9de488b8-8ae4/events?limit=80&max_text=12000: 500";
  const parsed500 = parseMobileSessionEventsError(new Error(rawUniflo500));
  assert.ok(parsed500);
  assert.equal(parsed500.kind, "rpc_error");
  assert.match(parsed500.summary, /HTTP 500/);
  assert.doesNotMatch(parsed500.summary, /antigravity|9de488b8|\/v1\/|limit=80|max_text/);

  const rawCooldown502 =
    "uniflo events cooldown (3 failures): uniflo /v1/sessions/antigravity%3A9de488b8-8ae4/events?limit=80&max_text=12000: 502";
  const parsedCd502 = parseMobileSessionEventsError(new Error(rawCooldown502));
  assert.ok(parsedCd502);
  assert.equal(parsedCd502.kind, "uniflo_cooldown");
  assert.equal(parsedCd502.failureCount, 3);
  assert.match(parsedCd502.summary, /HTTP 502/);
  assert.doesNotMatch(parsedCd502.summary, /antigravity|9de488b8|\/v1\/|limit=80/);

  const secretPayload =
    "rpc failed Bearer tok_super_secret_99 ?token=abc123&key=myKey&secret=s1&password=p1&auth=a1 /private/var/folders/x/db.sqlite /tmp/hostd.sock antigravity:9de488b8-8ae4";
  const parsedSecret = parseMobileSessionEventsError(new Error(secretPayload));
  assert.ok(parsedSecret);
  assert.doesNotMatch(
    parsedSecret.summary,
    /Bearer|tok_super_secret|token=|key=|secret=|password=|auth=|\/private\/|\/var\/|\/tmp\/|9de488b8|antigravity:/i,
  );

  for (const cnTimeout of ["请求超时", "电脑那边没有及时回应"]) {
    const p = parseMobileSessionEventsError(new Error(cnTimeout));
    assert.ok(p);
    assert.equal(p.kind, "timeout", `expected timeout for "${cnTimeout}"`);
    assert.match(p.summary, /超时/);
  }
  for (const cnOffline of ["这台电脑不在线", "连接断开了", "还没连上服务器"]) {
    const p = parseMobileSessionEventsError(new Error(cnOffline));
    assert.ok(p);
    assert.equal(p.kind, "rpc_error");
    assert.match(p.summary, /主机连接暂时不可用或网络中断/);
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

  const subCd = resolveMobileChatEmptyNotice({ ...baseMainInput, isSub: true, queryData: respData });
  assert.equal(subCd.kind, "uniflo_cooldown");
  assert.equal(subCd.retryLabel, "立即重试");

  assert.equal(
    extractMobileResponseCooldownFailure({ events: [{ id: "e1", ts: 1, kind: "assistant", text: "ok" }], cooldown: true }),
    null,
  );
});

test("Mobile preserves rendered messages on error/cooldown and handles quiet empty + connection pill cleanly", () => {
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

  assert.equal(resolveMobileChatEmptyNotice({ ...baseMainInput }).kind, "none");
  const subEmpty = resolveMobileChatEmptyNotice({ ...baseMainInput, isSub: true });
  assert.equal(subEmpty.kind, "empty");
  assert.equal(subEmpty.title, "还没有对话");

  assert.equal(
    resolveMobileChatEmptyNotice({ ...baseMainInput, showEndedRecovery: true, isQueryError: true, queryError: new Error("timeout") }).kind,
    "ended",
  );
  assert.equal(
    resolveMobileChatEmptyNotice({ ...baseMainInput, sessionCleared: true, isQueryError: true, queryError: new Error("timeout") }).kind,
    "cleared",
  );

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

  const objCd = parseMobileSessionEventsError({ status: "cooldown" });
  assert.ok(objCd);
  assert.equal(objCd.kind, "uniflo_cooldown");
  assert.equal(objCd.isCooldown, true);
});

// ---------------------------------------------------------------------------
// Real Compiled TSX Component Render Acceptance (Light & Dark themes)
// ---------------------------------------------------------------------------

const HOST_KEY = "__HP_B14_MOBILE_CHAT_EMPTY_HOST__";
const DARK_MODE_KEY = "__HP_B14_MOBILE_CHAT_EMPTY_DARK__";
const renderHost = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = renderHost;
(globalThis as Record<string, unknown>)[DARK_MODE_KEY] = false;

installMobileTsxHooks({
  namespace: "hp-b14-mobile-chat-empty",
  resolveOverride(specifier) {
    if (specifier === "../theme/theme") {
      return { url: "virtual-hp-b14-mobile-chat-empty:theme-hook", shortCircuit: true };
    }
    if (specifier === "./pocket") {
      return { url: "virtual-hp-b14-mobile-chat-empty:pocket-btn", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      import { createElement } from "react";
      export function View(props) { return createElement("View", props, props?.children); }
      export function Pressable(props) { return createElement("Pressable", props, props?.children); }
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-reanimated": `
      export const Easing = { bezier: () => (t) => t, linear: (t) => t, ease: (t) => t, inOut: (x) => x };
      export default {};
    `,
    "theme-hook": `
      import { makePalette } from ${JSON.stringify(new URL("../src/theme/tokens.ts", import.meta.url).href)};
      export function usePalette() {
        return makePalette(Boolean(globalThis[${JSON.stringify(DARK_MODE_KEY)}]));
      }
    `,
    "pocket-btn": `
      import { createElement } from "react";
      export function PocketButton(props) { return createElement("PocketButton", props, props?.children); }
    `,
  },
});

const { MobileChatEmptyNotice } = (await import("../src/components/MobileChatEmptyNotice.tsx")) as unknown as {
  MobileChatEmptyNotice: (props: Record<string, unknown>) => unknown;
};

test("Compiled <MobileChatEmptyNotice /> renders Light & Dark themes, retrying state, button callbacks, 0 Emoji, and 0 sticky/absolute", () => {
  const errDesc = resolveMobileChatEmptyNotice({
    ...baseMainInput,
    isQueryError: true,
    queryError: new Error("uniflo /v1/sessions/antigravity%3A9de488b8-8ae4/events?limit=80: 500"),
    queryData: undefined,
  });
  const cdDesc = resolveMobileChatEmptyNotice({
    ...baseMainInput,
    isQueryError: true,
    queryError: new Error("uniflo events cooldown (3 failures): request timed out"),
    queryData: undefined,
  });

  const surfaceByTheme: Record<string, unknown> = {};

  for (const [themeLabel, isDark] of [["light", false], ["dark", true]] as const) {
    (globalThis as Record<string, unknown>)[DARK_MODE_KEY] = isDark;
    let retryClicks = 0;
    let termClicks = 0;

    // 1. events_error state
    renderHost.reset();
    const errTree = renderHost.render(MobileChatEmptyNotice, {
      descriptor: errDesc,
      retrying: false,
      onRetry: () => { retryClicks += 1; },
      onSwitchToTerminal: () => { termClicks += 1; },
    }) as RenderedNode[];
    const errCard = findNodes(errTree, (n) => n.props?.testID === "mobile-chat-empty-notice")[0];
    assert.ok(errCard, `${themeLabel}: mobile-chat-empty-notice card must render`);
    const cardStyle = flattenStyle(errCard.props?.style);
    surfaceByTheme[themeLabel] = cardStyle.backgroundColor;
    assert.ok(cardStyle.backgroundColor, `${themeLabel}: card must bind palette backgroundColor`);

    const errText = collectText(errTree);
    assert.match(errText, /加载对话失败/);
    assert.match(errText, /HTTP 500/);
    assert.doesNotMatch(errText, /暂无消息|还没有对话|antigravity|\/v1\//);
    assert.equal(EMOJI_RE.test(errText), false, `${themeLabel}: 0 emojis allowed`);

    const errIcons = findNodes(errTree, (n) => n.tag === "MaterialCommunityIcons");
    assert.equal(errIcons[0]?.props?.name, "alert-circle-outline");

    // 0 sticky/absolute positioning on any rendered node
    const badPositioned = findNodes(errTree, (n) => {
      const st = flattenStyle(n.props?.style);
      return st.position === "sticky" || st.position === "absolute";
    });
    assert.deepEqual(badPositioned, [], `${themeLabel}: zero sticky/absolute positioning allowed`);

    // Click onRetry & onSwitchToTerminal
    const buttons = findNodes(errTree, (n) => n.tag === "PocketButton");
    const retryBtn = buttons.find((b) => collectText([b]).includes("重试加载"));
    const termBtn = buttons.find((b) => collectText([b]).includes("查看终端"));
    assert.ok(retryBtn && termBtn, `${themeLabel}: both 重试加载 and 查看终端 buttons must render`);
    assert.equal(retryBtn.props?.disabled, false);
    (retryBtn.props?.onPress as () => void)();
    (termBtn.props?.onPress as () => void)();
    assert.equal(retryClicks, 1);
    assert.equal(termClicks, 1);

    // 2. uniflo_cooldown + retrying={true} state
    renderHost.reset();
    const cdTree = renderHost.render(MobileChatEmptyNotice, {
      descriptor: cdDesc,
      retrying: true,
      centered: true,
      onRetry: () => { retryClicks += 1; },
      onSwitchToTerminal: () => { termClicks += 1; },
    }) as RenderedNode[];
    const cdText = collectText(cdTree);
    assert.match(cdText, /对话同步短暂冷却中/);
    assert.match(cdText, /正在重试…/);
    assert.doesNotMatch(cdText, /暂无消息|还没有对话/);
    assert.equal(EMOJI_RE.test(cdText), false);
    const cdIcons = findNodes(cdTree, (n) => n.tag === "MaterialCommunityIcons");
    assert.equal(cdIcons[0]?.props?.name, "clock-alert-outline");
    const cdRetryBtn = findNodes(cdTree, (n) => n.tag === "PocketButton" && collectText([n]).includes("正在重试…"))[0];
    assert.ok(cdRetryBtn, `${themeLabel}: retrying state must render 正在重试… button`);
    assert.equal(cdRetryBtn.props?.disabled, true);
    assert.equal(cdRetryBtn.props?.loading, true);
  }

  assert.notEqual(surfaceByTheme.light, surfaceByTheme.dark, "Light and Dark themes must bind distinct palette surface tokens");
});
