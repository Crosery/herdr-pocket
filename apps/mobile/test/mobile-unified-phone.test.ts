import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantConnectorConfig, AssistantItem, SocialPhoneAccount } from "@herdr-pocket/protocol";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  createVirtualZustandSource, findNodes, installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const key = "__unifiedMobilePhoneHost";
(globalThis as Record<string, unknown>)[key] = host;
const store = `export const useSettings = Object.assign(sel => sel({}), {getState: () => ({})});`;
const auth = `export async function loadToken() { return "fixture"; }`;
installMobileTsxHooks({
  namespace: "mobile-unified-phone",
  stubs: {
    react: createVirtualReactHostSource(key),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "react-native-reanimated": `export const Easing = { bezier: () => t => t };`,
    "react-native": `
      import { createElement } from "react";
      const make = tag => props => createElement(tag, props, props?.children);
      export const View = make("View"), ScrollView = make("ScrollView"), Pressable = make("Pressable"), TextInput = make("TextInput");
      export const StyleSheet = { hairlineWidth: 1, create: s => s };
      export const Platform = { OS: "ios", select: m => m.ios ?? m.default };
      export const Linking = { openURL: () => { throw Error("No external browser"); } };
    `,
    "react-native-paper": `import { createElement } from "react"; export const Text = p => createElement("Text", p, p.children);`,
    "@expo/vector-icons": `import { createElement } from "react"; export const MaterialCommunityIcons = p => createElement("Icon", p);`,
    "../theme/pocketMotion": `export const triggerCommitHaptic = () => {}; export const resolveTactilePressScale = () => 1;`,
    "./auth": auth, "../lib/auth": auth,
    "./store": store, "../lib/store": store,
    "./mock": `export function isMockServer() { return false; }`,
  },
});
const { ASSISTANT_CONNECTOR_KINDS, getConnectorSetupTemplate, isAssistantChatItem, projectAssistantChat, resolveConnectorQrPlatform } =
  await import("@herdr-pocket/protocol");
const { MOBILE_PHONE_DEFAULT_TOKENS, resolveMobilePhoneUiAccents, resolveMobilePhoneSheetLayout } =
  await import("../src/lib/mobilePhoneDefaultTheme.ts");
const { computeWcagContrastRatio, deriveMobileExternalThreads, MOBILE_PHONE_SKINS, resolveMobilePhoneEffectivePalette, getMobilePhoneFinishById } = await import("../src/lib/mobilePhoneSkins.ts");
const { scopedPhoneConnectors, scopedLegacyPhoneThreads } = await import("../src/lib/mobilePhoneOwnership.ts");
const { deriveMobilePhoneSocialAccounts, deriveMobilePhoneSubscriptionSources, fetchMobileSocialPhoneState } =
  await import("../src/lib/mobilePhoneSources.ts");
const { MobilePhoneSourceConnectView } = await import("../src/components/MobilePhoneSourceConnectView.tsx");
const { useMobilePhoneSnapshot } = await import("../src/components/useMobilePhoneSnapshot.ts");
const { resetMobileConnectorReadyState } = await import("../src/lib/connectorSetupClient.ts");
await import("../src/components/MobileConnectorSetupCard.tsx");

type Tree = ReturnType<typeof host.render>;
const services = ASSISTANT_CONNECTOR_KINDS.filter(kind => !resolveConnectorQrPlatform(kind));
const find = (tree: Tree, id: string) => findNodes(tree, node => node.props.testID === id);
function get(tree: Tree, id: string) {
  const nodes = find(tree, id);
  assert.equal(nodes.length, 1, id);
  return nodes[0]!.props as {
    onPress: () => void | Promise<void>;
    onChangeText: (v: string) => void;
    accessibilityLabel: string;
  };
}

function view(extra = {}) {
  host.reset();
  resetMobileConnectorReadyState();
  const draw = () => host.render(MobilePhoneSourceConnectView as never, {
    mode: "apps", skin: MOBILE_PHONE_DEFAULT_TOKENS.light, isDark: false, server: "https://fixture.invalid",
    tokenOverride: "", fetchImpl: async () => { throw Error("Only injected responses are permitted"); },
    assistantId: "main", assistantName: "主助理", onBack() {}, reducedMotion: true, ...extra,
  });
  return draw;
}

test("mixed legacy cache: chat excludes external and background records without deleting phone history", () => {
  const base: AssistantItem = { id: "mine", ts: 1, role: "user", text: "同一段话" };
  const external: AssistantItem = { ...base, id: "external", origin: { channel: "feishu", chatType: "dm", connectorId: "one", threadId: "r" } };
  const cache = Object.freeze([external, { ...base, id: "n", role: "notice" } as AssistantItem, base]);
  assert.deepEqual(projectAssistantChat(cache), [base]);
  assert.equal(cache.slice(0, 2).some(isAssistantChatItem), false);
  assert.equal(deriveMobileExternalThreads(cache, "主助理")[0]?.messages[0]?.id, external.id);
  assert.equal(cache.length, 3);
});

test("service role, disabled state and labels never hide actual configurations or create a chat bridge", () => {
  const configs: AssistantConnectorConfig[] = ASSISTANT_CONNECTOR_KINDS.map((kind, i) => ({
    id: kind, kind, enabled: i % 2 === 0, role: "im", label: kind === "slack" ? "钉钉备份" : kind,
  }));
  const accounts = deriveMobilePhoneSocialAccounts(configs, []);
  const sources = deriveMobilePhoneSubscriptionSources(configs);
  assert.deepEqual(new Set(accounts.map(a => a.id)), new Set(configs.filter(c => resolveConnectorQrPlatform(c.kind)).map(c => c.id)));
  assert.deepEqual(new Set(sources.map(s => s.id)), new Set(services));
  for (const s of sources) assert.match(s.liveLabel, /^(已设置|已暂停)$/);
  assert.equal(deriveMobilePhoneSocialAccounts([{ ...configs[0]!, role: "subscription" }], []).length, 0);
  const missing = deriveMobilePhoneSubscriptionSources([{ id: "missing", kind: "telegram", label: "提醒", enabled: true, liveState: "needs_credentials" }]);
  assert.equal(missing[0]?.liveLabel, "需补全密钥");
  assert.equal(missing[0]?.liveTone, "error");
});

test("remote binding scope is authoritative before the first message and when two owners claim one config", async () => {
  const own: SocialPhoneAccount = { assistantId: "worker", connectorId: "one", id: "binding", channel: "feishu",
    channelLabel: "飞书", botName: "项目账号", enabled: true, liveState: "connected", updatedAt: 1 };
  const config: AssistantConnectorConfig[] = [{ id: "one", label: "私有名称", kind: "feishu", enabled: true, role: "im" }];
  const snapshot = await fetchMobileSocialPhoneState({
    server: "https://fixture.invalid", token: "fixture", fetchImpl: async () =>
      Response.json({ ok: true, threads: [], accounts: [own] }),
  });
  assert.equal(snapshot.status, "ready");
  assert.deepEqual(scopedPhoneConnectors("main", config, snapshot.accounts), []);
  assert.deepEqual(scopedPhoneConnectors("main", config, undefined), []);
  assert.equal(scopedPhoneConnectors("worker", config, snapshot.accounts)[0]?.label, "项目账号");
  const disputed = [{ ...own, assistantId: "main" }, own];
  for (const list of [disputed, [...disputed].reverse()]) {
    for (const id of ["main", "worker"]) assert.deepEqual(scopedPhoneConnectors(id, config, list), []);
  }
});

test("stale local threads and ambiguous unscoped counts do not cross assistant or connector ownership", () => {
  const base: AssistantItem = { id: "old", ts: 2, role: "user", text: "保留旧记录",
    origin: { channel: "feishu", threadId: "thread", chatType: "dm", connectorId: "A" } };
  const legacy = deriveMobileExternalThreads([base], "主助理");
  const owner: SocialPhoneAccount = { assistantId: "main", connectorId: "A", id: "binding", channel: "feishu",
    channelLabel: "飞书", botName: "个人", enabled: true, liveState: "connected", updatedAt: 1 };
  const other = { ...owner, assistantId: "project" };
  assert.deepEqual(scopedLegacyPhoneThreads(legacy, undefined), legacy);
  assert.deepEqual(scopedLegacyPhoneThreads(legacy, [owner]), legacy);
  for (const snapshot of [[], [other], [owner, other], [other, owner]]) {
    assert.deepEqual(scopedLegacyPhoneThreads(legacy, snapshot), []);
  }
  const configs: AssistantConnectorConfig[] = ["A", "B"].map(id => ({ id, label: id, kind: "feishu", enabled: true }));
  const mixed = [...legacy, { ...legacy[0]!, connectorId: undefined }, { ...legacy[0]!, channel: "wechat" as const }];
  const accounts = deriveMobilePhoneSocialAccounts(configs, mixed);
  assert.deepEqual(accounts.map(a => [a.id, a.unreadCount]), [["A", 1], ["B", 0]]);
});

test("phone snapshot keeps server identity generations and activity together until pairing changes or authorization fails", async () => {
  host.reset();
  let device = "A";
  let revoked = false;
  const result = (owner: string) => Response.json({ ok: true, accounts: [], threads: [],
    assistants: [{ id: "assistant-" + owner, generationUid: "gen-" + owner }],
    recentActivity: [{ opId: "event-" + owner, assistantId: "assistant-" + owner }] });
  const earlier = Promise.withResolvers<Response>();
  const fetchImpl = async () => device === "A" ? earlier.promise : revoked ? new Response("", { status: 403 }) : result(device);
  function draw() {
    let captured!: ReturnType<typeof useMobilePhoneSnapshot>;
    function Snapshot() {
      captured = useMobilePhoneSnapshot(true, "https://fixture.invalid", device, "online", fetchImpl);
      return null;
    }
    host.render(Snapshot, {});
    host.flushEffects();
    return captured;
  }
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  draw();
  await flush();
  device = "B";
  assert.deepEqual(draw().remoteAssistants, []);
  await flush();
  earlier.resolve(result("A"));
  await flush();
  assert.equal(draw().remoteAssistants[0]?.generationUid, "gen-B");
  assert.equal(draw().recentActivity[0]?.opId, "event-B");
  revoked = true;
  await draw().syncSocialPhoneState();
  const cleared = draw();
  assert.equal(cleared.socialPhoneStatus, "offline");
  for (const rows of [cleared.remoteAccounts, cleared.remoteAssistants, cleared.remoteSocialThreads, cleared.recentActivity]) {
    assert.deepEqual(rows, []);
  }
  host.reset();
});

test("both native themes expose the 14 protocol choices and every service's own form, with a return path", async () => {
  for (const dark of [false, true]) for (const kind of services) {
    host.reset();
    const draw = view({ isDark: dark, skin: dark ? MOBILE_PHONE_DEFAULT_TOKENS.dark : MOBILE_PHONE_DEFAULT_TOKENS.light });
    const root = draw();
    for (const id of ASSISTANT_CONNECTOR_KINDS) get(root, "phone-connect-platform-" + id);
    assert.match(collectText(root), /不作为聊天账号/);
    get(root, "phone-connect-platform-" + kind).onPress();
    get(draw(), "phone-service-setup");
    host.flushEffects();
    await new Promise<void>(resolve => setImmediate(resolve));
    const form = draw();
    get(form, "mobile-connector-quick-auth-panel");
    assert.equal(get(form, "mobile-connector-setup-card").accessibilityLabel, getConnectorSetupTemplate(kind).title);
    get(form, "mobile-connector-setup-toggle-manual").onPress();
    const manual = draw();
    get(manual, "mobile-connector-setup-manual-form");
    for (const f of getConnectorSetupTemplate(kind).fields) {
      if (f.kind !== "select") get(manual, "mobile-connector-setup-field-" + f.key);
    }
    get(manual, "phone-service-back").onPress();
    get(draw(), "phone-service-choices");
  }
});

test("project scope, offline mode and demo never start an owner service", () => {
  const worker = view({ assistantId: "worker" });
  get(worker(), "phone-connect-change-platform-btn").onPress();
  assert.equal(find(worker(), "phone-service-choices").length, 0);
  for (const opts of [{ online: false }, { server: "mock://demo" }, { server: "demo://local" }]) {
    host.reset();
    const draw = view(opts);
    get(draw(), "phone-connect-platform-telegram").onPress();
    get(draw(), "phone-service-blocked");
    assert.equal(find(draw(), "mobile-connector-setup-card").length, 0);
  }
});

test("manual service submission only succeeds on a matching relay receipt", async () => {
  const calls: string[] = [];
  let successes = 0;
  const draw = view({
    onConnected: () => { successes++; },
    fetchImpl: async (url: string, init: RequestInit) => {
      const req = JSON.parse(String(init.body));
      calls.push(url);
      assert.equal(req.connectorKind, "rss");
      if (calls.length === 2) return Response.json({ ok: false, message: "校验失败", card: {
        connectorKind: req.connectorKind, setupId: req.setupId, connectorId: "unconfirmed", status: "connected" } });
      return Response.json({ ok: true, status: "connected", setupId: req.setupId,
        ...(calls.length === 3 ? { connector: { id: "fixture-id", kind: req.connectorKind } } : {}) });
    },
  });
  get(draw(), "phone-connect-platform-rss").onPress();
  draw();
  host.flushEffects();
  await new Promise<void>(resolve => setImmediate(resolve));
  get(draw(), "mobile-connector-setup-toggle-manual").onPress();
  get(draw(), "mobile-connector-setup-field-endpoint").onChangeText("https://feed.invalid/rss");
  for (let i = 0; i < 2; ++i) {
    await get(draw(), "mobile-connector-setup-submit").onPress();
    assert.equal(successes, 0);
    get(draw(), "mobile-connector-setup-error");
  }
  await get(draw(), "mobile-connector-setup-submit").onPress();
  assert.equal(successes, 1);
  get(draw(), "mobile-connector-setup-connected-banner");
  assert.deepEqual(calls, Array(3).fill("https://fixture.invalid/v1/assistant/connectors/setup-card"));
});

test("factory theme uses lavender with readable foregrounds while explicit skin colors survive", () => {
  for (const dark of [false, true]) {
    const skin = dark ? MOBILE_PHONE_DEFAULT_TOKENS.dark : MOBILE_PHONE_DEFAULT_TOKENS.light;
    const ui = resolveMobilePhoneUiAccents(skin, true, dark);
    assert.equal(ui.activeTabInk, dark ? "#C8B8F6" : "#6552A0");
    for (const [ink, bg] of [[ui.activeTabInk, ui.activeTabBg], [ui.actionInk, ui.actionBg], [skin.muted, skin.screen]] as const)
      assert.ok(computeWcagContrastRatio(ink, bg) >= 4.5);
    for (const custom of MOBILE_PHONE_SKINS) {
      const selected = dark ? custom.dark : custom.light;
      const finish = getMobilePhoneFinishById(selected.frameFinish);
      assert.equal(resolveMobilePhoneEffectivePalette({ skin: custom, finish }, dark).online, selected.online);
    }
  }
  for (const viewportWidth of [280, 320, 360, 390, 744]) {
    const layout = resolveMobilePhoneSheetLayout({ viewportWidth, topInset: 0, bottomInset: 0 });
    assert.ok(layout.sheetWidth + layout.horizontalInset * 2 <= viewportWidth);
  }
});
