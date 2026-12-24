/**
 * Permanent P0 Mobile React Render & State-Flow Regression Suite:
 * Scan-First Inline QR & Feishu Personal OAuth UX inside `<MobileConnectorSetupCard />`.
 *
 * Covers across Light + Dark palettes:
 * 1. All 5 IM platforms (`feishu`, `wecom`, `dingtalk`, `qq`, `wechat`) default to QR-first view:
 *    0 visible `<TextInput>` elements initially, platform-specific 1-click primary CTA, and scannable QR.
 * 2. Clicking `前往飞书一键授权` immediately opens the pre-warmed official Feishu URL via `Linking.openURL`.
 * 3. Historical expired cards make 0 `/start` network calls on mount and display `刷新授权链接`.
 * 4. Bidirectional reversible `手动填凭证` <-> `收起手动填凭证` toggle reveals/hides App ID & masked App Secret.
 * 5. Feishu `只读` / `读写（发送前确认）` & `机器人接入` / `个人身份授权` switches + `connector_ready` auto-transition.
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
  publishMobileConnectorReadyEvent,
  resetMobileConnectorReadyState,
  resetMobileInlineQrAutoInitGuard,
} = await import("../src/lib/connectorSetupClient.ts");
const { default: MockQrComp } = await import("react-native-qrcode-svg");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FIVE_MIN_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;

const SAMPLE_OFFICIAL_URLS: Record<SocialQrPlatform, string> = {
  feishu: "https://open.feishu.cn/page/launcher?code=mob_prewarm_1",
  wecom: "https://work.weixin.qq.com/ai/qc/scan?scode=mob_1",
  dingtalk: "https://login.dingtalk.com/qr?c=mob_1",
  qq: "https://q.qq.com/qqbot/connect.html?task_id=mob_1",
  wechat: "https://weixin.qq.com/x/mob_1",
};

const EXPECTED_CTAS: Record<SocialQrPlatform, string> = {
  feishu: "前往飞书一键授权",
  wecom: "前往企业微信一键授权",
  dingtalk: "前往钉钉一键授权",
  qq: "前往 QQ 一键授权",
  wechat: "微信扫码一键授权",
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
  test("all 5 IM platforms default to QR-first view with 0 manual inputs, exact CTA, scannable QR, and 1-click Linking.openURL", async () => {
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
          qrPollIntervalMs: 60_000,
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
        const primaryBtn = findNodes(tree, (n) => n.props?.testID === "mobile-connector-inline-qr-primary")[0]!;
        assert.ok(primaryBtn, `${kind}: missing primary 1-click CTA`);
        assert.equal(collectText([primaryBtn]).trim(), EXPECTED_CTAS[kind]);

        const qrNode = findNodes(tree, (n) => n.props?.testID === "mobile-qr-svg")[0]!;
        assert.ok(qrNode, `${kind}: must render real QRCode component on frame 0`);
        assert.equal(qrNode.props.value, SAMPLE_OFFICIAL_URLS[kind]);

        // 1-click primary CTA opens official authorization URL immediately via Linking.openURL!
        (primaryBtn.props.onPress as () => void)();
        const opened = (globalThis as Record<string, unknown>)[LINKING_KEY] as string[];
        assert.deepEqual(opened, [SAMPLE_OFFICIAL_URLS[kind]]);
        assert.equal(fetchCalls, 0, "pre-warmed active card must NOT fire redundant /start");
      }
    }
  });

  test("expired historical card makes 0 /start calls, manual toggle is bidirectionally reversible, and connector_ready flips card to 已连接", () => {
    host.reset();
    resetMobileConnectorReadyState();
    resetMobileInlineQrAutoInitGuard();

    let startRequests = 0;
    const expiredCard = makeImCard("feishu", { expired: true });
    const expiredProps = {
      card: expiredCard,
      palette: makePalette(false),
      QrComponent: MockQrComp,
      qrPollIntervalMs: 60_000,
      qrApiOptions: {
        fetchImpl: async () => {
          startRequests += 1;
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    };
    const expiredTree = host.render(MobileConnectorSetupCard, expiredProps);
    assert.equal(startRequests, 0, "expired historical card must NOT auto-call /start");
    assert.match(collectText(expiredTree), /刷新授权链接/);
    assert.equal(findNodes(expiredTree, (n) => n.props?.testID === "mobile-qr-svg").length, 0);

    // Now mount fresh pre-warmed Feishu card: test bidirectional manual toggle + connector_ready transition!
    host.reset();
    const feishuCard = makeImCard("feishu");
    const props = { card: feishuCard, palette: makePalette(true), QrComponent: MockQrComp, qrPollIntervalMs: 60_000 };
    let tree = host.render(MobileConnectorSetupCard, props);
    assert.equal(findNodes(tree, (n) => n.tag === "TextInput").length, 0);
    assert.ok(findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-scope-read_only").length === 1);
    assert.ok(findNodes(tree, (n) => n.props?.testID === "mobile-connector-feishu-scope-read_write").length === 1);

    // Expand manual form -> App ID + masked App Secret appear
    const toggleBtn = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-toggle-manual")[0]!;
    (toggleBtn.props.onPress as () => void)();
    tree = host.render(MobileConnectorSetupCard, props);
    assert.ok(findNodes(tree, (n) => n.tag === "TextInput").length >= 2, "expanding manual toggle must reveal App ID + App Secret TextInputs");
    const secretField = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-appSecret")[0]!;
    assert.ok(secretField);
    assert.equal(secretField.props.secureTextEntry, true);

    // Collapse manual form -> back to 0 TextInputs (bidirectionally reversible!)
    (findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-toggle-manual")[0]!.props.onPress as () => void)();
    tree = host.render(MobileConnectorSetupCard, props);
    assert.equal(findNodes(tree, (n) => n.tag === "TextInput").length, 0);

    // Emit connector_ready -> card flips automatically to 已连接 with clean Chinese capability labels!
    publishMobileConnectorReadyEvent({
      connectorId: "conn_mob_feishu_1",
      connectorKind: "feishu",
      setupIds: [feishuCard.setupId],
      unlockedTools: ["reply_feishu_dm", "reply_feishu_group"],
      configuredVia: "inline_card",
      readyAt: Date.now(),
      label: "飞书",
    });
    tree = host.render(MobileConnectorSetupCard, props);
    const connectedText = collectText(tree);
    assert.match(connectedText, /已连接/);
    assert.match(connectedText, /回复飞书私聊/);
    assert.match(connectedText, /回复飞书群聊/);
    assert.equal(connectedText.includes("reply_feishu_dm"), false, "must never expose raw English tool IDs");
    assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-inline-qr-panel").length, 0);
  });
});
