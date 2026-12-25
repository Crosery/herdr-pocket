/**
 * Permanent P0 Mobile React Render & State-Flow Regression Suite:
 * - All-Connectors Zero-Friction Quick-Auth Cards (`<MobileConnectorSetupCard />` +
 *   `<MobileConnectorQuickAuthPanel />` + `connectorQuickAuthClient.ts`) across Light & Dark palettes.
 * - GitHub code copy, pending refresh (cancels old attempt), and `cancelled` poll stop.
 * - Managed Webhook `/v1/assistant/webhooks/:hookId` URL copy, one-time signing secret copy,
 *   and persisted non-secret `webhookUrl` surviving remount (0 raw secret in card).
 * - Calendar preset stays zero-friction without expanding broken manual form; zero `CalDAV`/`ICS`/`AES-256` jargon.
 * - `<MobileSettingsQuickConnectSection />` exposes all 9 non-IM connectors in Settings -> Connections!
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
    "expo-clipboard": `export async function setStringAsync() {}`,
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
const {
  MOBILE_NON_IM_QUICK_CONNECT_KINDS,
  MobileSettingsQuickConnectSection,
} = await import("../src/components/MobileSettingsQuickConnectSection.tsx");
const { resetMobileConnectorReadyState } = await import("../src/lib/connectorSetupClient.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const DEV_JARGON_RE = /\b(?:CalDAV|ICS|AES-256)\b/i;
const MOCK_TTL_MS = 900_000;
const IDLE_POLL_MS = 60_000;
const FAST_POLL_MS = 20;
const MOCK_WH_SECRET = "whsec_mob_0123456789abcdef0123456789abcdef";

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

describe("P0 Mobile: All-Connectors Zero-Friction Quick-Auth & Settings Connections Parity (Light & Dark)", () => {
  test("GitHub code copy/refresh/cancelled stop, Webhook copy/secret/remount, RSS, Email, Calendar & Slack work cleanly", async () => {
    for (const dark of [false, true]) {
      const palette = makePalette(dark);
      const copied: string[] = [];
      const onCopyText = (txt: string) => { copied.push(txt); };

      // 1. GitHub Device Flow: bold code + copy button + pending refresh (cancels old attempt first!) + 1-click link
      host.reset();
      resetMobileConnectorReadyState();
      ((globalThis as Record<string, unknown>)[LINKING_KEY] as string[]).length = 0;
      const ghRequests: string[] = [];
      const ghProps = {
        card: makeQuickCard("github", `csetup_m_gh_${dark}`),
        palette,
        onCopyText,
        qrPollIntervalMs: IDLE_POLL_MS,
        qrApiOptions: {
          fetchImpl: async (input: string | URL | Request) => {
            const u = String(input);
            ghRequests.push(u);
            if (u.endsWith("/quick-auth/start")) {
              return new Response(
                JSON.stringify({
                  id: "cqa_mob_gh_2",
                  connectorKind: "github",
                  mode: "device_flow",
                  status: "pending",
                  verificationUrl: GITHUB_DEVICE_VERIFY_URL,
                  userCode: "NEW1-2345",
                  instruction: "填入新授权码",
                  statusText: "正在等待授权确认…",
                  createdAt: Date.now(),
                  expiresAt: Date.now() + MOCK_TTL_MS,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
          },
        },
      };
      let ghTree = host.render(MobileConnectorSetupCard, ghProps);
      const ghText = collectText(ghTree);
      assert.equal(EMOJI_RE.test(ghText), false);
      assert.equal(DEV_JARGON_RE.test(ghText), false);
      assert.match(ghText, /WDJB-MJHT/);
      assert.equal(findNodes(ghTree, (n) => n.props?.testID === "mobile-connector-setup-manual-form").length, 0);

      (findNodes(ghTree, (n) => n.props?.testID === "mobile-connector-qa-copy-code")[0]!.props.onPress as () => void)();
      assert.equal(copied[copied.length - 1], "WDJB-MJHT", "copy code button must copy WDJB-MJHT");

      (findNodes(ghTree, (n) => n.props?.testID === "mobile-connector-qa-primary-cta")[0]!.props.onPress as () => void)();
      assert.deepEqual((globalThis as Record<string, unknown>)[LINKING_KEY], [GITHUB_DEVICE_VERIFY_URL]);

      // Pending refresh cancels prior attempt before starting a new one
      (findNodes(ghTree, (n) => n.props?.testID === "mobile-connector-qa-refresh")[0]!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 25));
      ghTree = host.render(MobileConnectorSetupCard, ghProps);
      assert.ok(ghRequests.some((u) => u.includes("/cqa_mob_gh_1/cancel")), "refresh must cancel previous attempt");
      assert.match(collectText(ghTree), /NEW1-2345/);

      // 2. Managed Webhook: real /v1/assistant/webhooks/:hookId + copy URL + one-time copy secret + persisted URL survives remount
      host.reset();
      resetMobileConnectorReadyState();
      copied.length = 0;
      let persistedWhCard: ConnectorSetupCardPayload | null = null;
      const whProps = {
        card: makeQuickCard("webhook", `csetup_m_wh_${dark}`),
        palette,
        onCopyText,
        onCardUpdated: (next: ConnectorSetupCardPayload) => { persistedWhCard = next; },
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
                accountHint: "已托管签名密钥 (••••cdef)",
                hookId: "whk_mob_1",
                webhookUrl: "https://pocket.example.com/v1/assistant/webhooks/whk_mob_1",
                signingSecret: MOCK_WH_SECRET,
                maskedSecretHint: "••••cdef",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
        },
      };
      let whTree = host.render(MobileConnectorSetupCard, whProps);
      (findNodes(whTree, (n) => n.props?.testID === "mobile-connector-qa-webhook-generate")[0]!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 25));
      whTree = host.render(MobileConnectorSetupCard, whProps);
      const whFinal = collectText(whTree);
      assert.match(whFinal, /已连接/);
      assert.match(whFinal, /\/v1\/assistant\/webhooks\/whk_mob_1/);
      assert.equal(whFinal.includes("whsec_"), false, "raw signing secret must not render in visible text");
      (findNodes(whTree, (n) => n.props?.testID === "mobile-connector-qa-copy-webhook")[0]!.props.onPress as () => void)();
      (findNodes(whTree, (n) => n.props?.testID === "mobile-connector-qa-copy-secret")[0]!.props.onPress as () => void)();
      assert.ok(copied.includes("https://pocket.example.com/v1/assistant/webhooks/whk_mob_1"));
      assert.ok(copied.includes(MOCK_WH_SECRET));
      assert.ok(persistedWhCard && JSON.stringify(persistedWhCard).includes("whk_mob_1"));
      assert.equal(JSON.stringify(persistedWhCard).includes("whsec_"), false, "persisted card must NEVER contain signingSecret");

      // Remount with persisted card -> non-secret webhookUrl still shown, one-time secret row gone!
      host.reset();
      const remountedWhTree = host.render(MobileConnectorSetupCard, { card: persistedWhCard!, palette, onCopyText });
      assert.match(collectText(remountedWhTree), /\/v1\/assistant\/webhooks\/whk_mob_1/);
      assert.equal(findNodes(remountedWhTree, (n) => n.props?.testID === "mobile-connector-qa-webhook-secret").length, 0);

      // 3. RSS Auto-Discover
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
      (findNodes(rssTree, (n) => n.props?.testID === "mobile-connector-qa-discover-input")[0]!.props.onChangeText as (v: string) => void)("https://blog.example.com");
      rssTree = host.render(MobileConnectorSetupCard, rssProps);
      (findNodes(rssTree, (n) => n.props?.testID === "mobile-connector-qa-discover-submit")[0]!.props.onPress as () => void)();
      await new Promise((r) => setTimeout(r, 25));
      rssTree = host.render(MobileConnectorSetupCard, rssProps);
      assert.match(collectText(rssTree), /RSS 订阅拉取/);

      // 4. Email Preset Chips + Calendar Preset (no broken manual expansion, no dev jargon) + Slack OAuth
      host.reset();
      resetMobileConnectorReadyState();
      const emailProps = { card: makeQuickCard("email", `csetup_m_em_${dark}`), palette };
      let emailTree = host.render(MobileConnectorSetupCard, emailProps);
      (findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-qa-preset-qq_mail")[0]!.props.onPress as () => void)();
      emailTree = host.render(MobileConnectorSetupCard, emailProps);
      assert.equal(findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-setup-field-endpoint")[0]!.props.value, "https://imap.qq.com/");
      assert.equal(DEV_JARGON_RE.test(collectText(emailTree)), false);
      (findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-setup-toggle-manual")[0]!.props.onPress as () => void)();
      emailTree = host.render(MobileConnectorSetupCard, emailProps);
      assert.equal(findNodes(emailTree, (n) => n.props?.testID === "mobile-connector-setup-manual-form").length, 0);

      host.reset();
      resetMobileConnectorReadyState();
      const calProps = { card: makeQuickCard("calendar", `csetup_m_cal_${dark}`), palette };
      let calTree = host.render(MobileConnectorSetupCard, calProps);
      (findNodes(calTree, (n) => n.props?.testID === "mobile-connector-qa-preset-icloud_cal")[0]!.props.onPress as () => void)();
      calTree = host.render(MobileConnectorSetupCard, calProps);
      assert.equal(findNodes(calTree, (n) => n.props?.testID === "mobile-connector-setup-manual-form").length, 0, "Calendar preset must NOT expand manual form");
      assert.equal(DEV_JARGON_RE.test(collectText(calTree)), false, "Calendar card must contain 0 CalDAV/ICS dev jargon");

      host.reset();
      resetMobileConnectorReadyState();
      ((globalThis as Record<string, unknown>)[LINKING_KEY] as string[]).length = 0;
      const slackTree = host.render(MobileConnectorSetupCard, { card: makeQuickCard("slack", `csetup_m_sl_${dark}`), palette });
      (findNodes(slackTree, (n) => n.props?.testID === "mobile-connector-qa-oauth-primary")[0]!.props.onPress as () => void)();
      assert.deepEqual((globalThis as Record<string, unknown>)[LINKING_KEY], ["https://api.slack.com/apps?new_app=1"]);
    }
  });

  test("Mobile device_flow stops polling on status === cancelled AND MobileSettingsQuickConnectSection exposes all 9 non-IM connectors", async () => {
    // 1. status === "cancelled" stops polling
    let cancelPolls = 0;
    host.reset();
    resetMobileConnectorReadyState();
    const palette = makePalette(false);
    const cancelProps = {
      card: makeQuickCard("github", "csetup_m_gh_cancel"),
      palette,
      qrPollIntervalMs: FAST_POLL_MS,
      qrApiOptions: {
        fetchImpl: async () => {
          cancelPolls += 1;
          return new Response(
            JSON.stringify({
              id: "cqa_mob_gh_1",
              connectorKind: "github",
              mode: "device_flow",
              status: "cancelled",
              instruction: "已取消",
              statusText: "已取消本次快捷授权",
              createdAt: Date.now(),
              expiresAt: Date.now() + MOCK_TTL_MS,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    };
    host.render(MobileConnectorSetupCard, cancelProps);
    host.flushEffects();
    await new Promise((r) => setTimeout(r, FAST_POLL_MS * 3));
    host.render(MobileConnectorSetupCard, cancelProps);
    host.flushEffects();
    const afterStop = cancelPolls;
    assert.ok(afterStop >= 1);
    await new Promise((r) => setTimeout(r, FAST_POLL_MS * 4));
    assert.equal(cancelPolls, afterStop, "Mobile poller must stop once status === cancelled");

    // 2. Product P0-3: Mobile Settings -> Connections exposes all 9 non-IM connectors in Light & Dark palettes!
    assert.equal(MOBILE_NON_IM_QUICK_CONNECT_KINDS.length, 9);
    for (const dark of [false, true]) {
      host.reset();
      resetMobileConnectorReadyState();
      const p = makePalette(dark);
      const secProps = {
        palette: p,
        connectors: [{ id: "conn_gh_1", kind: "github" as const, role: "subscription" as const, label: "GitHub", enabled: true }],
        SetupCardComponent: MobileConnectorSetupCard,
      };
      let tree = host.render(MobileSettingsQuickConnectSection, secProps);
      host.flushEffects();
      const txt = collectText(tree);
      assert.equal(EMOJI_RE.test(txt), false);
      assert.equal(DEV_JARGON_RE.test(txt), false);
      for (const kind of MOBILE_NON_IM_QUICK_CONNECT_KINDS) {
        assert.equal(
          findNodes(tree, (n) => n.props?.testID === `mobile-settings-quick-connect-${kind}`).length,
          1,
          `Mobile Settings must render quick-connect row for ${kind}`,
        );
      }
      // Tap RSS -> opens inline MobileConnectorSetupCard with source="settings" -> tap collapse closes cleanly
      (findNodes(tree, (n) => n.props?.testID === "mobile-settings-quick-connect-rss")[0]!.props.onPress as () => void)();
      tree = host.render(MobileSettingsQuickConnectSection, secProps);
      host.flushEffects();
      assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-quick-auth-panel").length, 1);
      (findNodes(tree, (n) => n.props?.testID === "mobile-settings-quick-connect-collapse")[0]!.props.onPress as () => void)();
      tree = host.render(MobileSettingsQuickConnectSection, secProps);
      host.flushEffects();
      assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-quick-auth-panel").length, 0);
    }
  });
});
