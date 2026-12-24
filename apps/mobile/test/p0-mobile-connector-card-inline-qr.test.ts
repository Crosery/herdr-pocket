/**
 * Permanent P0 Mobile React Render & State-Flow Regression Suite:
 * Scan-First Inline QR & Feishu Personal OAuth UX inside `<MobileConnectorSetupCard />`.
 *
 * Covers across Light + Dark palettes:
 * 1. All 5 IM platforms default to QR-first view (0 visible `<TextInput>`s, scannable QR on frame 0);
 *    Feishu/WeCom/DingTalk/QQ open official URL via `Linking.openURL`; WeChat shows `用手机微信扫一扫确认`
 *    QR hero and NEVER calls `Linking.openURL` (Product P1-3).
 * 2. Feishu bot mode hides fake scope switch (Product P0-2) and renders human-readable boundary copy;
 *    clicking `个人身份授权` before bot connection shows calm 2-step guide with 0 `/user-oauth/start` calls (Product P0-3).
 * 3. Historical expired cards make 0 `/start` calls and display `刷新授权链接`; manual toggle is bidirectionally reversible.
 * 4. Connected Feishu card exposes bidirectional `开启个人身份授权（查我的飞书消息）` toggle revealing real scope switch;
 *    `parseMobileInlineQrAttempt` rejects untrusted URLs fail-closed (QA P0-4); `isMobileConnectorHttpNotFound` detects 404 (Product P1-1);
 *    `publishMobileConnectorReadyEvent` deduplicates duplicate events while preserving unlocked tools (QA P1-2);
 *    `claimMobileInlineQrAutoInit` enforces bounded capacity & reset (QA P1-1).
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ConnectorSetupCardPayload, SocialQrPlatform } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_MOBILE_IM_QR_HOST__";
const LINKING_KEY = "__HP_MOBILE_IM_QR_OPENED_URLS__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[LINKING_KEY] = [] as string[];

installMobileTsxHooks({
  namespace: "hp-mobile-im-qr",
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const StyleSheet = { hairlineWidth: 1, create: (s) => s };
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const Linking = {
        openURL: async (url) => { globalThis.${LINKING_KEY}.push(url); },
      };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-qrcode-svg": `
      import { createElement } from "react";
      export default function QRCode(props) { return createElement("QRCodeSvg", { ...props, testID: "mobile-qr-svg" }); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "./auth": `export async function loadToken() { return "mobile-qr-token"; }`,
    "./mock": `export function isMockServer() { return false; }`,
    "./store": `
      export const useSettings = Object.assign(
        (sel) => { const s = { server: "https://pocket.example.com/pocket/", textScale: 1 }; return sel ? sel(s) : s; },
        { getState: () => ({ server: "https://pocket.example.com/pocket/", textScale: 1 }) },
      );
    `,
    "../lib/auth": `export async function loadToken() { return "mobile-qr-token"; }`,
    "../lib/mock": `export function isMockServer() { return false; }`,
    "../lib/store": `
      export const useSettings = Object.assign(
        (sel) => { const s = { server: "https://pocket.example.com/pocket/", textScale: 1 }; return sel ? sel(s) : s; },
        { getState: () => ({ server: "https://pocket.example.com/pocket/", textScale: 1 }) },
      );
    `,
  },
});

const { makePalette } = await import("../src/theme/tokens.ts");
const { CONNECTOR_QR_IM_KINDS, CONNECTOR_SETUP_TEMPLATES, sanitizeConnectorSetupCard } = await import("@herdr-pocket/protocol");
const { MobileConnectorSetupCard } = await import("../src/components/MobileConnectorSetupCard.tsx");
const {
  MobileConnectorHttpError,
  applyMobileConnectorReadyToCard,
  claimMobileInlineQrAutoInit,
  isMobileConnectorHttpNotFound,
  parseMobileInlineQrAttempt,
  publishMobileConnectorReadyEvent,
  resetMobileConnectorReadyState,
  resetMobileInlineQrAutoInitGuard,
  useMobileConnectorReady,
} = await import("../src/lib/connectorSetupClient.ts");
const { default: MockQrComp } = await import("react-native-qrcode-svg");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FIVE_MIN_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const IDLE_POLL_MS = 60_000;
const BOUNDED_AUTO_INIT_STRESS_COUNT = 140;
const HTTP_STATUS_NOT_FOUND = 404;
const HTTP_STATUS_SERVER_ERROR = 500;

const SAMPLE_OFFICIAL_URLS: Record<SocialQrPlatform, string> = {
  feishu: "https://open.feishu.cn/page/launcher?code=mob_prewarm_1",
  wecom: "https://work.weixin.qq.com/ai/qc/scan?scode=mob_1",
  dingtalk: "https://login.dingtalk.com/qr?c=mob_1",
  qq: "https://q.qq.com/qqbot/connect.html?task_id=mob_1",
  wechat: "https://weixin.qq.com/x/mob_1",
};

const EXPECTED_CTAS: Record<Exclude<SocialQrPlatform, "wechat">, string> = {
  feishu: "前往飞书一键授权",
  wecom: "前往企业微信一键授权",
  dingtalk: "前往钉钉一键授权",
  qq: "前往 QQ 一键授权",
};

function makeImCard(kind: SocialQrPlatform, opts: { expired?: boolean } = {}): ConnectorSetupCardPayload {
  const now = Date.now();
  const tpl = CONNECTOR_SETUP_TEMPLATES[kind];
  const createdAt = opts.expired ? now - ONE_HOUR_MS : now;
  const qrExpiresAt = opts.expired ? now - FIVE_MIN_MS : now + FIVE_MIN_MS;
  return sanitizeConnectorSetupCard({
    setupId: `csetup_mob_${kind}_${opts.expired ? "exp" : "live"}`,
    connectorKind: kind,
    title: tpl.title,
    reason: tpl.defaultReason,
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: "qr",
    qrPlatform: kind,
    provisionAttemptId: `sp_mob_${kind}_1`,
    qrUrl: SAMPLE_OFFICIAL_URLS[kind],
    qrExpiresAt,
    ...(tpl.authScopesMode ? { authScopesMode: tpl.authScopesMode } : {}),
    ...(tpl.supportsUserOAuth ? { supportsUserOAuth: true } : {}),
    status: "pending",
    createdAt,
    resumeTask: `继续处理 ${kind} 任务`,
  });
}

describe("P0 Mobile: <MobileConnectorSetupCard /> Scan-First Inline QR & Feishu OAuth UX", () => {
  test("all 5 IM platforms hide manual inputs on frame 0; 4 platforms open official URL while WeChat stays QR-only", () => {
    for (const dark of [false, true]) {
      for (const kind of CONNECTOR_QR_IM_KINDS) {
        host.reset();
        resetMobileConnectorReadyState();
        resetMobileInlineQrAutoInitGuard();
        ((globalThis as Record<string, unknown>)[LINKING_KEY] as string[]).length = 0;

        let fetchCalls = 0;
        const card = makeImCard(kind);
        const tree = host.render(MobileConnectorSetupCard, {
          card,
          palette: makePalette(dark),
          QrComponent: MockQrComp,
          qrPollIntervalMs: IDLE_POLL_MS,
          qrApiOptions: {
            fetchImpl: async () => {
              fetchCalls += 1;
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
          },
        });

        const text = collectText(tree);
        assert.equal(EMOJI_RE.test(text), false, `${kind} dark=${dark}: must contain 0 Emoji`);
        assert.equal(findNodes(tree, (n) => n.tag === "TextInput").length, 0, `${kind}: default view must expose 0 TextInputs`);

        const qrNode = findNodes(tree, (n) => n.props?.testID === "mobile-qr-svg")[0]!;
        assert.ok(qrNode, `${kind}: must render real QRCode component on frame 0`);
        assert.equal(qrNode.props.value, SAMPLE_OFFICIAL_URLS[kind]);

        if (kind === "wechat") {
          const hint = findNodes(tree, (n) => n.props?.testID === "mobile-connector-inline-qr-wechat-hint")[0]!;
          assert.ok(hint, "wechat must display scan-with-wechat hint");
          assert.match(collectText([hint]), /用手机微信扫一扫确认/);
          assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-inline-qr-primary").length, 0);
          assert.deepEqual((globalThis as Record<string, unknown>)[LINKING_KEY], [], "wechat must NEVER call Linking.openURL");
        } else {
          const primaryBtn = findNodes(tree, (n) => n.props?.testID === "mobile-connector-inline-qr-primary")[0]!;
          assert.ok(primaryBtn, `${kind}: missing primary 1-click CTA`);
          assert.equal(collectText([primaryBtn]).trim(), EXPECTED_CTAS[kind]);
          (primaryBtn.props.onPress as () => void)();
          assert.deepEqual((globalThis as Record<string, unknown>)[LINKING_KEY], [SAMPLE_OFFICIAL_URLS[kind]]);
        }
        assert.equal(fetchCalls, 0, "pre-warmed active card must NOT fire redundant /start");
      }
    }
  });

  test("Feishu bot mode hides fake scope switch, shows 2-step guide before connect, and exposes bidirectional personal OAuth after connect", () => {
    host.reset();
    resetMobileConnectorReadyState();
    resetMobileInlineQrAutoInitGuard();

    let startRequests = 0;
    const expiredCard = makeImCard("feishu", { expired: true });
    const expiredTree = host.render(MobileConnectorSetupCard, {
      card: expiredCard,
      palette: makePalette(false),
      QrComponent: MockQrComp,
      qrPollIntervalMs: IDLE_POLL_MS,
      qrApiOptions: {
        fetchImpl: async () => {
          startRequests += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    });
    assert.equal(startRequests, 0, "expired historical card must NOT auto-call /start");
    assert.match(collectText(expiredTree), /刷新授权链接/);
    assert.equal(findNodes(expiredTree, (n) => n.props?.testID === "mobile-qr-svg").length, 0);

    // Fresh pre-warmed Feishu card: bot mode hides scope switch & shows boundary copy
    host.reset();
    const feishuCard = makeImCard("feishu");
    const props = {
      card: feishuCard,
      palette: makePalette(true),
      QrComponent: MockQrComp,
      qrPollIntervalMs: IDLE_POLL_MS,
      qrApiOptions: {
        fetchImpl: async () => {
          startRequests += 1;
          return new Response(JSON.stringify({
            id: "fuo_mob_1",
            region: "feishu",
            permissionMode: "read_only",
            status: "pending",
            verificationUrl: "https://accounts.feishu.cn/oauth/device?user_code=MOB-1",
            instruction: "请点击或扫码授权",
            statusText: "等待确认…",
            createdAt: Date.now(),
            expiresAt: Date.now() + FIVE_MIN_MS,
          }), { status: 200 });
        },
      },
    };
    let tree = host.render(MobileConnectorSetupCard, props);
    assert.equal(findNodes(tree, (n) => n.tag === "TextInput").length, 0);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-scope-switch").length, 0, "bot mode MUST hide fake scope switch");
    assert.match(collectText(findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-boundary-note")), /机器人身份/);

    // Clicking 个人身份授权 before bot connect -> calm 2-step guide, 0 /user-oauth/start requests, 0 red error!
    (findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-identity-user")[0]!.props.onPress as () => void)();
    tree = host.render(MobileConnectorSetupCard, props);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-two-step-guide").length, 1);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-inline-qr-error").length, 0);
    assert.equal(startRequests, 0, "unconnected personal OAuth click MUST NOT call /user-oauth/start");

    // Return to Step 1 -> preserves bot QR intact
    (findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-back-to-bot")[0]!.props.onPress as () => void)();
    tree = host.render(MobileConnectorSetupCard, props);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-qr-svg")[0]?.props.value, SAMPLE_OFFICIAL_URLS.feishu);

    // Bidirectional manual credentials toggle
    (findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-toggle-manual")[0]!.props.onPress as () => void)();
    tree = host.render(MobileConnectorSetupCard, props);
    assert.ok(findNodes(tree, (n) => n.tag === "TextInput").length >= 2);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-appSecret")[0]!.props.secureTextEntry, true);
    (findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-toggle-manual")[0]!.props.onPress as () => void)();
    tree = host.render(MobileConnectorSetupCard, props);
    assert.equal(findNodes(tree, (n) => n.tag === "TextInput").length, 0);

    // Emit connector_ready -> flips to connected with clean Chinese labels + 开启个人身份授权 toggle!
    publishMobileConnectorReadyEvent({
      connectorId: "conn_mob_feishu_1",
      connectorKind: "feishu",
      setupIds: [feishuCard.setupId],
      unlockedTools: ["reply_feishu_dm", "reply_feishu_group", "connector_feishu_user_query"],
      configuredVia: "inline_card",
      readyAt: Date.now(),
      label: "飞书",
    });
    tree = host.render(MobileConnectorSetupCard, props);
    const connectedText = collectText(tree);
    assert.match(connectedText, /已连接/);
    assert.match(connectedText, /回复飞书私聊/);
    assert.match(connectedText, /查询本人飞书消息与联系人/);
    assert.equal(connectedText.includes("reply_feishu_dm"), false);

    // Expand personal OAuth inside connected Feishu card -> reveals real scope switch; collapse cleanly hides it!
    const openUserOAuth = findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-open-user-oauth")[0]!;
    assert.ok(openUserOAuth, "connected Feishu card must expose 开启个人身份授权 entry");
    (openUserOAuth.props.onPress as () => void)();
    tree = host.render(MobileConnectorSetupCard, props);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-scope-switch").length, 1);
    (findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-open-user-oauth")[0]!.props.onPress as () => void)();
    tree = host.render(MobileConnectorSetupCard, props);
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-scope-switch").length, 0);
  });

  test("mobile client helpers enforce URL host pinning, 404 detection, ready-event dedup/tool preservation, and bounded auto-init guard", () => {
    const phish = parseMobileInlineQrAttempt(
      {
        id: "sp_phish_1",
        platform: "feishu",
        status: "pending",
        qrUrl: "https://evil.example.com/phish",
        instruction: "x",
        statusText: "x",
        createdAt: Date.now(),
        expiresAt: Date.now() + FIVE_MIN_MS,
      },
      "feishu",
      "飞书",
    );
    assert.equal(phish.untrustedUrlBlocked, true);
    assert.equal(phish.safeUrl, undefined);

    assert.equal(isMobileConnectorHttpNotFound(new MobileConnectorHttpError(HTTP_STATUS_NOT_FOUND, "not found")), true);
    assert.equal(isMobileConnectorHttpNotFound(new MobileConnectorHttpError(HTTP_STATUS_SERVER_ERROR, "server error")), false);
    assert.equal(isMobileConnectorHttpNotFound(new Error("network")), false);

    resetMobileConnectorReadyState();
    const card = makeImCard("feishu");
    const evt = {
      connectorId: "conn_mob_dedup_1",
      connectorKind: "feishu" as const,
      setupIds: [card.setupId],
      unlockedTools: ["reply_feishu_dm", "connector_feishu_user_query"],
      configuredVia: "inline_card" as const,
      readyAt: 1_000,
      label: "飞书",
    };
    publishMobileConnectorReadyEvent(evt);
    const firstState = useMobileConnectorReady.getState().bySetupId[card.setupId];
    publishMobileConnectorReadyEvent({ ...evt, unlockedTools: [], readyAt: 2_000 });
    const secondState = useMobileConnectorReady.getState().bySetupId[card.setupId];
    assert.equal(secondState?.readyAt, firstState?.readyAt, "duplicate mobile ready events for same (connectorId, setupId) must be deduped");
    assert.deepEqual(secondState?.unlockedTools, evt.unlockedTools, "duplicate mobile ready event must preserve unlockedTools");
    const connected = applyMobileConnectorReadyToCard(card, evt);
    const afterEmptyOverlay = applyMobileConnectorReadyToCard(connected, { ...evt, unlockedTools: [], readyAt: 3_000 });
    assert.deepEqual(afterEmptyOverlay.unlockedTools, evt.unlockedTools, "empty overlay MUST NOT clobber unlockedTools");

    resetMobileInlineQrAutoInitGuard();
    assert.equal(claimMobileInlineQrAutoInit("setup_0"), true);
    assert.equal(claimMobileInlineQrAutoInit("setup_0"), false);
    for (let i = 1; i <= BOUNDED_AUTO_INIT_STRESS_COUNT; i += 1) {
      assert.equal(claimMobileInlineQrAutoInit(`setup_${i}`), true);
    }
    assert.equal(claimMobileInlineQrAutoInit("setup_0"), true, "oldest setupId must be FIFO-evicted once bounded cap is exceeded");
  });
});
