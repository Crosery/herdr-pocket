/**
 * Permanent P0 Mobile React Render & State-Flow Regression Suite:
 * All-Connectors Zero-Friction Quick-Auth Cards (`<MobileConnectorSetupCard />` +
 * `<MobileConnectorQuickAuthPanel />` + `connectorQuickAuthClient.ts`) across Light & Dark palettes.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { AssistantConnectorKind, ConnectorSetupCardPayload } from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_MOBILE_ALL_QA_HOST__";
const LINKING_KEY = "__HP_MOBILE_ALL_QA_URLS__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
(globalThis as Record<string, unknown>)[LINKING_KEY] = [] as string[];

installMobileTsxHooks({
  namespace: "hp-mobile-all-qa",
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
      export const Linking = { openURL: async (url) => { globalThis.${LINKING_KEY}.push(url); } };
    `,
    "react-native-paper": `
      import { createElement } from "react";
      export function Text(props) { return createElement("Text", props, props?.children); }
    `,
    "@expo/vector-icons": `
      import { createElement } from "react";
      export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }
    `,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-secure-store": `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "./auth": `export async function loadToken() { return "mobile-qa-token"; }`,
    "./mock": `export function isMockServer() { return false; }`,
    "./store": `
      export const useSettings = Object.assign(
        (sel) => { const s = { server: "https://pocket.example.com/pocket/", textScale: 1 }; return sel ? sel(s) : s; },
        { getState: () => ({ server: "https://pocket.example.com/pocket/", textScale: 1 }) },
      );
    `,
    "../lib/auth": `export async function loadToken() { return "mobile-qa-token"; }`,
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
const {
  CONNECTOR_SETUP_TEMPLATES,
  GITHUB_DEVICE_VERIFY_URL,
  getConnectorQuickAuthMeta,
  resolveDefaultConnectorQuickAuthMode,
  sanitizeConnectorSetupCard,
} = await import("@herdr-pocket/protocol");
const { MobileConnectorSetupCard } = await import("../src/components/MobileConnectorSetupCard.tsx");
const { resetMobileConnectorReadyState } = await import("../src/lib/connectorSetupClient.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const MOCK_TTL_MS = 900_000;
const IDLE_POLL_MS = 60_000;

function makeQuickCard(kind: AssistantConnectorKind, setupId: string): ConnectorSetupCardPayload {
  const now = Date.now();
  const tpl = CONNECTOR_SETUP_TEMPLATES[kind];
  const meta = getConnectorQuickAuthMeta(kind);
  return sanitizeConnectorSetupCard({
    setupId,
    connectorKind: kind,
    title: tpl.title,
    reason: tpl.defaultReason,
    requiredPermissions: [...tpl.requiredPermissions],
    fields: tpl.fields.map((f) => ({ ...f })),
    quickAuthMode: resolveDefaultConnectorQuickAuthMode(kind),
    quickAuthActionLabel: meta.quickAuthActionLabel,
    ...(meta.quickAuthUrl ? { quickAuthUrl: meta.quickAuthUrl } : {}),
    ...(meta.quickAuthPresets?.length ? { quickAuthPresets: meta.quickAuthPresets } : {}),
    ...(kind === "github"
      ? { quickAuthUrl: GITHUB_DEVICE_VERIFY_URL, deviceUserCode: "WDJB-MJHT", quickAuthAttemptId: "cqa_mob_gh_1", quickAuthExpiresAt: now + MOCK_TTL_MS }
      : {}),
    status: "pending",
    createdAt: now,
  });
}

describe("P0 Mobile: All-Connectors Zero-Friction Quick-Auth Parity (Light & Dark)", () => {
  test("GitHub Device Flow, RSS auto-discover, Managed Webhook, Email presets, and Slack OAuth link render frame-0 CTAs with folded manual form", async () => {
    for (const dark of [false, true]) {
      const palette = makePalette(dark);

      // 1. GitHub Device Flow: bold code + 1-click official link + folded manual form
      host.reset();
      resetMobileConnectorReadyState();
      ((globalThis as Record<string, unknown>)[LINKING_KEY] as string[]).length = 0;
      const ghProps = { card: makeQuickCard("github", `csetup_m_gh_${dark}`), palette, qrPollIntervalMs: IDLE_POLL_MS };
      const ghTree = host.render(MobileConnectorSetupCard, ghProps);
      const ghText = collectText(ghTree);
      assert.equal(EMOJI_RE.test(ghText), false);
      assert.match(ghText, /WDJB-MJHT/);
      assert.equal(findNodes(ghTree, (n) => n.props?.testID === "mobile-connector-setup-manual-form").length, 0);
      const ghBtn = findNodes(ghTree, (n) => n.props?.testID === "mobile-connector-qa-primary-cta")[0]!;
      (ghBtn.props.onPress as () => void)();
      assert.deepEqual((globalThis as Record<string, unknown>)[LINKING_KEY], [GITHUB_DEVICE_VERIFY_URL]);

      // 2. Managed Webhook: 1-click generation -> connected with webhook URL & 0 plaintext whsec_
      host.reset();
      resetMobileConnectorReadyState();
      const whProps = {
        card: makeQuickCard("webhook", `csetup_m_wh_${dark}`),
        palette,
        qrApiOptions: {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                id: "cqa_mob_wh_1",
                connectorKind: "webhook",
                mode: "managed_webhook",
                status: "connected",
                instruction: "已生成",
                statusText: "托管 Webhook 已一键生成并启用",
                createdAt: Date.now(),
                expiresAt: Date.now() + MOCK_TTL_MS,
                connectorId: "conn_mob_wh_1",
                connectorLabel: "托管 Webhook",
                accountHint: "已托管签名密钥 (••••abcd)",
                webhookUrl: "https://pocket.example.com/v1/assistant/connectors/ingest?connectorId=conn_mob_wh_1",
                maskedSecretHint: "••••abcd",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
      };
      let whTree = host.render(MobileConnectorSetupCard, whProps);
      assert.equal(findNodes(whTree, (n) => n.props?.testID === "mobile-connector-setup-manual-form").length, 0);
      (findNodes(whTree, (n) => n.props?.testID === "mobile-connector-qa-webhook-generate")[0]!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 20));
      whTree = host.render(MobileConnectorSetupCard, whProps);
      const whFinal = collectText(whTree);
      assert.match(whFinal, /已连接/);
      assert.match(whFinal, /conn_mob_wh_1/);
      assert.equal(whFinal.includes("whsec_"), false);

      // 3. RSS Auto-Discover: single URL input + 1-click connect
      host.reset();
      resetMobileConnectorReadyState();
      const rssProps = {
        card: makeQuickCard("rss", `csetup_m_rss_${dark}`),
        palette,
        qrApiOptions: {
          fetchImpl: async () =>
            new Response(
              JSON.stringify({
                ok: true,
                connectorKind: "rss",
                discoveredUrl: "https://blog.example.com/feed.xml",
                title: "技术博客",
                connected: true,
                connectorId: "conn_mob_rss_1",
                accountHint: "blog.example.com",
                message: "已自动识别并接入「技术博客」",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
      };
      let rssTree = host.render(MobileConnectorSetupCard, rssProps);
      const rssInput = findNodes(rssTree, (n) => n.props?.testID === "mobile-connector-qa-discover-input")[0]!;
      (rssInput.props.onChangeText as (v: string) => void)("https://blog.example.com");
      rssTree = host.render(MobileConnectorSetupCard, rssProps);
      (findNodes(rssTree, (n) => n.props?.testID === "mobile-connector-qa-discover-submit")[0]!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 20));
      rssTree = host.render(MobileConnectorSetupCard, rssProps);
      assert.match(collectText(rssTree), /RSS 订阅拉取/);

      // 4. Email Preset Chips: QQ 邮箱 expands manual form with endpoint pre-filled, toggle collapses back
      host.reset();
      resetMobileConnectorReadyState();
      const emailProps = { card: makeQuickCard("email", `csetup_m_em_${dark}`), palette };
      let emailTree = host.render(MobileConnectorSetupCard, emailProps);
      assert.equal(findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-setup-manual-form").length, 0);
      (findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-qa-preset-qq_mail")[0]!.props.onPress as () => void)();
      emailTree = host.render(MobileConnectorSetupCard, emailProps);
      const epField = findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-setup-field-endpoint")[0]!;
      assert.equal(epField.props.value, "https://imap.qq.com/");
      (findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-setup-toggle-manual")[0]!.props.onPress as () => void)();
      emailTree = host.render(MobileConnectorSetupCard, emailProps);
      assert.equal(findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-setup-manual-form").length, 0);

      // 5. Slack OAuth link: 1-click official deep-link
      host.reset();
      resetMobileConnectorReadyState();
      ((globalThis as Record<string, unknown>)[LINKING_KEY] as string[]).length = 0;
      const slackTree = host.render(MobileConnectorSetupCard, { card: makeQuickCard("slack", `csetup_m_sl_${dark}`), palette });
      (findNodes(slackTree, (n) => n.props?.testID === "mobile-connector-qa-oauth-primary")[0]!.props.onPress as () => void)();
      assert.deepEqual((globalThis as Record<string, unknown>)[LINKING_KEY], ["https://api.slack.com/apps?new_app=1"]);
    }
  });
});
