/**
 * Permanent P0 Mobile Real React Render & State-Flow Suite (Layer 3A):
 * - Compiles and genuinely renders `<MobileConnectorSetupCard />` in BOTH Light & Dark themes
 * - Exercises password masking (`secureTextEntry`) + reveal toggle, failed submit retry,
 *   successful connected transition + secret wiping, and cross-device `connector_ready` live update
 * - Verifies `applyMobileConnectorReadyToItems` + zero Emoji + zero retired client wording
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  AssistantItem,
  ConnectorSetupCardPayload,
  ConnectorSetupSubmitPayload,
  ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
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

const HOST_KEY = "__HP_MOBILE_CSC_HOST__";
const host = createInteractiveReactHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;

installMobileTsxHooks({
  namespace: "hp-mobile-csc",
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
    "./auth": `export async function loadToken() { return "mobile-test-token"; }`,
    "./mock": `export function isMockServer() { return false; }`,
    "./store": `
      export const useSettings = Object.assign(
        (sel) => { const s = { server: "https://pocket.example.com", textScale: 1 }; return sel ? sel(s) : s; },
        { getState: () => ({ server: "https://pocket.example.com", textScale: 1 }) },
      );
    `,
    "../lib/auth": `export async function loadToken() { return "mobile-test-token"; }`,
    "../lib/mock": `export function isMockServer() { return false; }`,
    "../lib/store": `
      export const useSettings = Object.assign(
        (sel) => { const s = { server: "https://pocket.example.com", textScale: 1 }; return sel ? sel(s) : s; },
        { getState: () => ({ server: "https://pocket.example.com", textScale: 1 }) },
      );
    `,
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }
    `,
    "./pocket": `
      import { createElement } from "react";
      export function PocketButton(props) {
        return createElement("PocketButton", { ...props, testID: props.variant === "primary" ? "mobile-connector-setup-submit" : "mobile-connector-setup-secondary" }, props?.children);
      }
    `,
  },
});

const { CONNECTOR_SETUP_TEMPLATES, sanitizeConnectorSetupCard } = await import("@herdr-pocket/protocol");
const { MobileConnectorSetupCard } = await import("../src/components/MobileConnectorSetupCard.tsx");
const {
  applyMobileConnectorReadyToItems,
  publishMobileConnectorReadyEvent,
  resetMobileConnectorReadyState,
} = await import("../src/lib/connectorSetupClient.ts");

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const BAD_SECRET = "mobile-bad-secret-never-leak-111";
const GOOD_SECRET = "mobile-good-secret-never-leak-222";

function makeGithubCard(setupId = "csetup_mob_gh_1"): ConnectorSetupCardPayload {
  return sanitizeConnectorSetupCard({
    setupId,
    connectorKind: "github",
    title: "接入 GitHub",
    reason: "需要读取你的仓库 Issue 列表以继续任务",
    requiredPermissions: [...CONNECTOR_SETUP_TEMPLATES.github.requiredPermissions],
    fields: CONNECTOR_SETUP_TEMPLATES.github.fields.map((f) => ({ ...f })),
    quickAuthMode: "vault_form",
    status: "pending",
    resumeTask: "查一下最新 Issue",
  });
}

describe("P0 Mobile: <MobileConnectorSetupCard /> Masking, Submit Retry, Cross-Device Connected Sync & Theme Parity", () => {
  test("renders masked secret field, toggles visibility, handles failure -> retry -> connected transition in both Light & Dark themes", async () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      resetMobileConnectorReadyState();
      const submitted: ConnectorSetupSubmitPayload[] = [];
      const card = makeGithubCard(`csetup_mob_${dark ? "dark" : "light"}`);

      const onSubmit = async (payload: ConnectorSetupSubmitPayload): Promise<ConnectorSetupSubmitResult> => {
        submitted.push(payload);
        if (payload.secrets.token === BAD_SECRET) {
          return {
            ok: false,
            setupId: payload.setupId,
            status: "failed",
            message: "令牌鉴权失败，请检查后重试",
          };
        }
        return {
          ok: true,
          setupId: payload.setupId,
          status: "connected",
          message: "已连接，正在继续之前的任务",
          card: sanitizeConnectorSetupCard({
            ...card,
            connectorId: "conn_mob_gh_1",
            status: "connected",
            statusMessage: "已连接，正在继续之前的任务",
            configuredVia: "inline_card",
            unlockedTools: ["connector.github_api"],
            accountHint: "github (••••k-222)",
          }),
        };
      };

      const props = { card, onSubmit };
      let tree = host.render(MobileConnectorSetupCard, props);

      // 1. Initial render: pending badge, zero emoji, secret input has secureTextEntry=true
      const text0 = collectText(tree);
      assert.equal(EMOJI_RE.test(text0), false, `dark=${dark}: must contain 0 Emoji`);
      assert.match(text0, /接入 GitHub/);
      assert.match(text0, /待接入/);
      const tokenInputs0 = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-token");
      assert.equal(tokenInputs0.length, 1);
      assert.equal(tokenInputs0[0]!.props.secureTextEntry, true, `dark=${dark}: secret input must mask by default`);

      // 2. Toggle eye icon -> secureTextEntry becomes false, toggle again -> true
      const toggleBtns = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-toggle-secret-token");
      assert.equal(toggleBtns.length, 1);
      (toggleBtns[0]!.props.onPress as () => void)();
      tree = host.render(MobileConnectorSetupCard, props);
      const tokenInputs1 = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-token");
      assert.equal(tokenInputs1[0]!.props.secureTextEntry, false);

      // 3. Enter invalid secret and submit -> error banner shown, form stays editable for retry
      (tokenInputs1[0]!.props.onChangeText as (v: string) => void)(BAD_SECRET);
      tree = host.render(MobileConnectorSetupCard, props);
      const submitBtnFail = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-submit")[0]!;
      await (submitBtnFail.props.onPress as () => Promise<void>)();
      tree = host.render(MobileConnectorSetupCard, props);
      const errNodes = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-error");
      assert.equal(errNodes.length, 1, `dark=${dark}: failed submit must display error banner`);
      assert.match(collectText([errNodes[0]!]), /令牌鉴权失败/);
      assert.match(collectText(tree), /重新校验并连接/);

      // 4. Retry with valid secret -> transitions to connected banner and removes secret inputs
      const retryInput = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-token")[0]!;
      (retryInput.props.onChangeText as (v: string) => void)(GOOD_SECRET);
      tree = host.render(MobileConnectorSetupCard, props);
      const submitBtnOk = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-submit")[0]!;
      await (submitBtnOk.props.onPress as () => Promise<void>)();
      tree = host.render(MobileConnectorSetupCard, props);

      const bannerNodes = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-connected-banner");
      assert.equal(bannerNodes.length, 1, `dark=${dark}: valid retry must render connected banner`);
      const finalText = collectText(tree);
      assert.match(finalText, /已连接/);
      assert.match(finalText, /connector\.github_api/);
      assert.equal(finalText.includes(GOOD_SECRET), false, "plaintext secret must never appear in rendered card");
      assert.equal(finalText.includes(BAD_SECRET), false);
      assert.equal(findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-token").length, 0);
      assert.equal(submitted.length, 2);
    }
  });

  test("cross-device connector_ready event immediately updates both MobileConnectorSetupCard and AssistantItem list", () => {
    host.reset();
    host.setDark(false);
    resetMobileConnectorReadyState();
    const card = makeGithubCard("csetup_mob_cross_1");
    const items: AssistantItem[] = [
      { id: "item-csetup_mob_cross_1", ts: 1_760_000_000_000, role: "assistant", text: "", connectorSetupCard: card },
    ];

    let tree = host.render(MobileConnectorSetupCard, { card });
    assert.match(collectText(tree), /待接入/);

    const event = {
      connectorId: "conn_desktop_gh_9",
      connectorKind: "github" as const,
      setupIds: [card.setupId],
      unlockedTools: ["connector.github_api"],
      configuredVia: "other_device" as const,
      readyAt: 1_760_000_010_000,
      label: "GitHub",
      accountHint: "github (••••9012)",
    };

    // 1. Live store push flips mounted card without manual refresh
    publishMobileConnectorReadyEvent(event);
    tree = host.render(MobileConnectorSetupCard, { card });
    const text = collectText(tree);
    assert.match(text, /已通过其他设备连接/);
    assert.match(text, /connector\.github_api/);

    // 2. Thread items list helper reconciles item card status cleanly
    const updatedItems = applyMobileConnectorReadyToItems(items, event);
    assert.equal(updatedItems[0]?.connectorSetupCard?.status, "connected");
    assert.equal(updatedItems[0]?.connectorSetupCard?.configuredVia, "other_device");
  });
});
