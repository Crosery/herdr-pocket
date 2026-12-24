/**
 * Permanent P0 Mobile Real React Render & State-Flow Suite (Layer 3A + Round-2):
 * - [P0-5] Connected capability pills show clean Chinese labels (0 raw English tool IDs)
 * - [P1-2] `(connectorId, readyAt)` dedup, `setupIds` scoping (no cross-card pollution), reset & unbind prune
 * - [P1-3] `resolveRelaySubpathUrl` subpath/trailing-slash URL safety & HTTP 400 Chinese error preservation
 * - [P1-4] Renders `field.hint` & wires `onOpenSettings` button cleanly across Light & Dark themes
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
        (sel) => { const s = { server: "https://pocket.example.com/pocket/", textScale: 1 }; return sel ? sel(s) : s; },
        { getState: () => ({ server: "https://pocket.example.com/pocket/", textScale: 1 }) },
      );
    `,
    "../lib/auth": `export async function loadToken() { return "mobile-test-token"; }`,
    "../lib/mock": `export function isMockServer() { return false; }`,
    "../lib/store": `
      export const useSettings = Object.assign(
        (sel) => { const s = { server: "https://pocket.example.com/pocket/", textScale: 1 }; return sel ? sel(s) : s; },
        { getState: () => ({ server: "https://pocket.example.com/pocket/", textScale: 1 }) },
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

const { makePalette } = await import("../src/theme/tokens.ts");
const { CONNECTOR_SETUP_TEMPLATES, sanitizeConnectorSetupCard } = await import("@herdr-pocket/protocol");
const { MobileConnectorSetupCard } = await import("../src/components/MobileConnectorSetupCard.tsx");
const {
  applyMobileConnectorReadyToItems,
  pruneMobileConnectorReadyByActiveKinds,
  publishMobileConnectorReadyEvent,
  resetMobileConnectorReadyState,
  resolveMobileConnectorSetupCardUrl,
  submitMobileConnectorSetupCard,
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
    fields: CONNECTOR_SETUP_TEMPLATES.github.fields.map((f, idx) =>
      idx === 0 ? { ...f, hint: "仅需只读仓库权限即可" } : { ...f },
    ),
    quickAuthMode: "vault_form",
    status: "pending",
    createdAt: 1_760_000_000_000,
    resumeTask: "查一下最新 Issue",
  });
}

describe("P0 Mobile: <MobileConnectorSetupCard /> Masking, Hints, Settings Nav, Chinese Pills, Subpath URL & Dedup", () => {
  test("renders field.hint, onOpenSettings, masked secret toggle, failure retry -> connected Chinese pills in Light & Dark", async () => {
    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      resetMobileConnectorReadyState();
      const submitted: ConnectorSetupSubmitPayload[] = [];
      let openedSettingsCount = 0;
      const card = makeGithubCard(`csetup_mob_${dark ? "dark" : "light"}`);

      const onSubmit = async (payload: ConnectorSetupSubmitPayload): Promise<ConnectorSetupSubmitResult> => {
        submitted.push(payload);
        if (payload.secrets.token === BAD_SECRET) {
          return { ok: false, setupId: payload.setupId, status: "failed", message: "令牌鉴权失败，请检查后重试" };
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
            unlockedTools: ["connector_github_api"],
            accountHint: "github (••••k-222)",
          }),
        };
      };

      const props = { card, palette: makePalette(dark), onSubmit, onOpenSettings: () => { openedSettingsCount += 1; } };
      let tree = host.render(MobileConnectorSetupCard, props);

      // P1-4: field.hint rendered + onOpenSettings button works
      const text0 = collectText(tree);
      assert.equal(EMOJI_RE.test(text0), false, `dark=${dark}: must contain 0 Emoji`);
      assert.match(text0, /仅需只读仓库权限即可/);
      assert.match(text0, /前往设置/);
      const settingsBtn = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-secondary")[0]!;
      (settingsBtn.props.onPress as () => void)();
      assert.equal(openedSettingsCount, 1);

      // Secret masked by default -> toggle reveals
      const tokenInputs0 = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-token");
      assert.equal(tokenInputs0[0]!.props.secureTextEntry, true);
      const toggleBtn = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-toggle-secret-token")[0]!;
      (toggleBtn.props.onPress as () => void)();
      tree = host.render(MobileConnectorSetupCard, props);
      const tokenInput1 = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-token")[0]!;
      assert.equal(tokenInput1.props.secureTextEntry, false);

      // Failed submit -> error banner + retry
      (tokenInput1.props.onChangeText as (v: string) => void)(BAD_SECRET);
      tree = host.render(MobileConnectorSetupCard, props);
      await (findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-submit")[0]!.props.onPress as () => Promise<void>)();
      tree = host.render(MobileConnectorSetupCard, props);
      const errNodes = findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-error");
      assert.equal(errNodes.length, 1);
      assert.match(collectText([errNodes[0]!]), /令牌鉴权失败/);

      // Retry with valid secret -> connected banner with Chinese capability label (0 raw English tool ID!)
      (findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-field-token")[0]!.props.onChangeText as (v: string) => void)(GOOD_SECRET);
      tree = host.render(MobileConnectorSetupCard, props);
      await (findNodes(tree, (n) => n.props?.testID === "mobile-connector-setup-submit")[0]!.props.onPress as () => Promise<void>)();
      tree = host.render(MobileConnectorSetupCard, props);

      const finalText = collectText(tree);
      assert.match(finalText, /已连接/);
      assert.match(finalText, /读取 GitHub 仓库与 Issue/);
      assert.equal(finalText.includes("connector_github_api"), false, "must NOT expose raw English tool ID");
      assert.equal(finalText.includes(GOOD_SECRET), false);
      assert.equal(submitted.length, 2);
    }
  });

  test("[P1-2/P1-3] subpath URL avoids //v1/..., HTTP 400 preserves Chinese message, dedup & scoping prevent cross-card pollution", async () => {
    host.reset();
    host.setDark(false);
    resetMobileConnectorReadyState();

    // P1-3: trailing slash & /pocket/ subpath resolution
    assert.equal(
      resolveMobileConnectorSetupCardUrl("https://pocket.example.com/pocket/"),
      "https://pocket.example.com/pocket/v1/assistant/connectors/setup-card",
    );
    assert.equal(
      resolveMobileConnectorSetupCardUrl("https://pocket.example.com/"),
      "https://pocket.example.com/v1/assistant/connectors/setup-card",
    );

    let capturedUrl = "";
    const http400Res = await submitMobileConnectorSetupCard(
      { setupId: "csetup_mob_sub", connectorKind: "github", values: {}, secrets: { token: BAD_SECRET } },
      {
        serverOverride: "https://pocket.example.com/pocket/",
        tokenOverride: "tok_1",
        fetchImpl: async (url) => {
          capturedUrl = String(url);
          return new Response(
            JSON.stringify({ ok: false, setupId: "csetup_mob_sub", status: "failed", message: "自定义中继中文报错" }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        },
      },
    );
    assert.equal(capturedUrl, "https://pocket.example.com/pocket/v1/assistant/connectors/setup-card");
    assert.equal(http400Res.ok, false);
    assert.equal(http400Res.message, "自定义中继中文报错");

    // P1-2: card-specific setupIds MUST NOT flip unrelated card of same kind; duplicate (connectorId, readyAt) deduped
    const cardA = makeGithubCard("csetup_mob_A");
    const cardB = makeGithubCard("csetup_mob_B");
    const items: AssistantItem[] = [
      { id: "item-A", ts: 1_760_000_000_000, role: "assistant", text: "", connectorSetupCard: cardA },
      { id: "item-B", ts: 1_760_000_000_000, role: "assistant", text: "", connectorSetupCard: cardB },
    ];
    const evForA = {
      connectorId: "conn_desktop_gh_9",
      connectorKind: "github" as const,
      setupIds: [cardA.setupId],
      unlockedTools: ["connector_github_api"],
      configuredVia: "other_device" as const,
      readyAt: 1_760_000_010_000,
      label: "GitHub",
    };
    assert.equal(publishMobileConnectorReadyEvent(evForA), true);
    assert.equal(publishMobileConnectorReadyEvent(evForA), false, "duplicate ready event must be suppressed");

    const updatedItems = applyMobileConnectorReadyToItems(items, evForA);
    assert.equal(updatedItems[0]?.connectorSetupCard?.status, "connected");
    assert.equal(updatedItems[1]?.connectorSetupCard?.status, "pending", "unrelated card B must remain pending");

    // Card B stays pending even when rendered after card A's targeted ready event!
    const treeB = host.render(MobileConnectorSetupCard, { card: cardB });
    assert.match(collectText(treeB), /待接入/);

    // External settings event (setupIds=[]) flips card B cleanly with Chinese pill, then prune clears byKind
    const externalEv = { ...evForA, setupIds: [], readyAt: 1_760_000_020_000 };
    publishMobileConnectorReadyEvent(externalEv);
    const treeBConnected = host.render(MobileConnectorSetupCard, { card: cardB });
    assert.match(collectText(treeBConnected), /已通过其他设备连接/);
    assert.match(collectText(treeBConnected), /读取 GitHub 仓库与 Issue/);
    assert.equal(collectText(treeBConnected).includes("connector_github_api"), false);

    pruneMobileConnectorReadyByActiveKinds(new Set());
    const cardC = makeGithubCard("csetup_mob_C");
    const treeC = host.render(MobileConnectorSetupCard, { card: cardC });
    assert.match(collectText(treeC), /待接入/, "pruned kind must not flip new card C");
  });
});
