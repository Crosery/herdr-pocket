import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import type { AssistantConnectorConfig, AssistantConnectorKind } from "@herdr-pocket/protocol";
import type { FeishuBotIdentityView } from "../src/lib/feishuBotBindings.ts";
import type { AssistantPhoneAccount } from "../src/lib/assistantPhoneTypes.ts";
import type { PhoneConnectionPage } from "../src/lib/phoneConnectionCatalog.ts";
import {
  collectText, createDesktopInteractiveHost, createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource, createVirtualDesktopUiStubs, findNodes, installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const key = "__pocketPhoneConnectionHost";
const host = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[key] = host;
installDesktopTsxHooks({
  namespace: "phone-connections",
  stubs: {
    react: createVirtualDesktopReactSource(key) + `export * from ${JSON.stringify(import.meta.resolve("react"))};`,
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    "react-dom": createVirtualDesktopUiStubs()["react-dom"] + "export const flushSync = fn => fn();",
  },
});
const { createElement: h } = await import("react");
const { ASSISTANT_CONNECTOR_KINDS, SOCIAL_QR_PLATFORMS, getConnectorSetupTemplate, resolveConnectorQrPlatform } =
  await import("@herdr-pocket/protocol");
const { mainPhoneConnectors, phoneChannelName, phoneConnectorKind, phoneConnectorStatus } =
  await import("../src/lib/phoneConnectionCatalog.ts");
const { settingsStore } = await import("../src/lib/store.ts");
const { DEMO_URL } = await import("../src/lib/mock.ts");
const { assistantConfigStore } = await import("../src/lib/assistant.ts");
const { assistantPhoneStore } = await import("../src/lib/assistantPhoneState.ts");
const { ConnectorSetupCard } = await import("../src/components/ConnectorSetupCard.tsx");
const { buildSettingsQuickSetupCard } = await import("../src/components/SettingsQuickConnectPanel.tsx");
const { seedDemoFeishuBindings, resetDemoFeishuBindingsState } = await import("../src/lib/feishuBotBindings.ts");
const { connectorReadyStore } = await import("../src/lib/connectorSetupClient.ts");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantPhoneAccountRoster } = await import("../src/components/AssistantPhoneAccountRoster.tsx");
const { FeishuSocialAccountsEnhance } = await import("../src/components/FeishuSocialAccountsEnhance.tsx");
const { AssistantSocialAccountsSpace, AssistantDotCompanionCard } = await import("../src/components/AssistantInlineWorkspace.tsx");

const initialReady = connectorReadyStore.get();
const initialConfig = assistantConfigStore.get();
const initialPhone = assistantPhoneStore.get();
const initialSettings = settingsStore.get();
afterEach(() => {
  host.reset();
  resetDemoFeishuBindingsState();
  connectorReadyStore.set(initialReady);
  settingsStore.set(initialSettings);
  assistantConfigStore.set(initialConfig);
  assistantPhoneStore.set(initialPhone);
});

function row(kind: AssistantConnectorKind, overrides: Partial<AssistantConnectorConfig> = {}): AssistantConnectorConfig {
  return { id: "config-" + kind, kind, enabled: true, label: "账号 " + kind, ...overrides };
}
function seed(connectors: AssistantConnectorConfig[] = []) {
  settingsStore.set({ server: DEMO_URL });
  assistantConfigStore.set({ config: { connectors } as NonNullable<typeof initialConfig.config> });
}
function render(Component: unknown, props = {}) {
  return host.render(() => h(ToastProvider, null, h(Component as never, props)));
}
const all = (tree: unknown[], id: string) => findNodes(tree, node => node.props?.["data-testid"] === id);
function get(tree: unknown[], id: string) {
  const nodes = all(tree, id);
  assert.equal(nodes.length, 1, id);
  return nodes[0]!;
}

test("both connection modes offer exactly the protocol catalog, not just the QR subset", () => {
  seed();
  let next: PhoneConnectionPage | null = null;
  function draw() {
    return render(AssistantSocialAccountsSpace, { page: null, onPageChange: (page: PhoneConnectionPage) => { next = page; } });
  }
  for (const mode of ["quick", "manual"] as const) {
    if (mode === "manual") get(draw(), "social-account-add-btn").props.onClick();
    const tree = draw();
    const list = get(tree, "social-platform-list");
    assert.equal(findNodes([list], node => node.tag === "button").length, ASSISTANT_CONNECTOR_KINDS.length);
    for (const kind of ASSISTANT_CONNECTOR_KINDS) {
      const button = get([list], "social-platform-" + kind);
      assert.ok(collectText([button]).includes(phoneChannelName[kind]));
      assert.ok(!button.props.disabled);
      next = null;
      button.props.onClick();
      assert.deepEqual(next, { kind, mode });
    }
  }
});

test("all manual selections open their own credential fields, never a default Feishu form", () => {
  seed();
  for (const kind of ASSISTANT_CONNECTOR_KINDS) {
    host.reset();
    const page: PhoneConnectionPage = { kind, mode: "manual" };
    const tree = render(AssistantSocialAccountsSpace, { page });
    const form = get(tree, "social-account-inline-form");
    if (resolveConnectorQrPlatform(kind)) {
      get([form], "social-" + kind + "-secret-input");
      assert.equal(get([form], "social-" + kind + "-connect-btn").props.disabled, true, "no demo credential submission");
    } else {
      assert.equal(get(tree, "connector-setup-card").props["data-connector-kind"], kind);
      for (const field of getConnectorSetupTemplate(kind).fields) {
        const input = get([form], "connector-setup-field-" + field.key);
        if (field.secret) assert.equal(input.props.type, "password");
      }
      assert.equal(get([form], "connector-setup-submit").props.disabled, true, "no simulated ready receipt");
    }
  }
});

test("owner scope is independent of config order, role, QR support and enabled state", () => {
  const worker = { id: "binding", connectorId: "assigned", assistantId: "worker" } as AssistantPhoneAccount;
  const disputed = { ...worker, assistantId: "main" };
  const project = row("feishu", { id: worker.connectorId });
  const rows = ASSISTANT_CONNECTOR_KINDS.map((kind, index) => row(kind, {
    role: index % 2 ? "im" : "subscription", enabled: index % 2 === 0,
  }));
  for (const position of rows.keys()) {
    const input = [...rows];
    input.splice(position, 0, project);
    assert.deepEqual(mainPhoneConnectors(input, [worker, disputed]), rows);
    assert.deepEqual(mainPhoneConnectors(input, [disputed, worker]), rows);
  }
  seed([...rows, project]);
  assistantPhoneStore.set({ accounts: [worker] });
  const index = render(AssistantSocialAccountsSpace);
  for (const c of rows) get(index, "social-manage-" + c.id);
  assert.equal(all(index, "social-manage-" + project.id).length, 0);
  const stale = render(AssistantSocialAccountsSpace, { page: { mode: "manage", kind: project.kind, connectorId: project.id } });
  assert.equal(all(stale, "social-managed-" + project.id).length, 0);
  assert.equal(all(stale, "social-qr-provision-stage").length, 0);
});

test("only managed legacy bridges are remapped; services do not claim a QR live state", () => {
  for (const kind of ["wecom", "dingtalk"] as const) {
    const bridge = row("webhook", { endpoint: kind + "://bot", role: "im" });
    assert.equal(phoneConnectorKind(bridge), kind);
    assert.equal(phoneConnectorKind({ ...bridge, role: "subscription" }), "webhook");
  }
  for (const kind of ASSISTANT_CONNECTOR_KINDS) {
    const item = row(kind);
    assert.equal(phoneConnectorStatus({ ...item, enabled: false, liveState: "connected" }).label, "已暂停");
    assert.equal(phoneConnectorStatus(item).label, SOCIAL_QR_PLATFORMS.some(q => q === kind) ? "待重扫接入" : "已设置");
    assert.ok(!phoneConnectorStatus(item).label.includes("在线"));
  }
});

test("existing service opens its own management without starting a second authorization", () => {
  const item = row("telegram", { enabled: false, role: "subscription" });
  seed([item]);
  let page: PhoneConnectionPage | null = null;
  const onPageChange = (next: PhoneConnectionPage | null) => { page = next; };
  const draw = () => render(AssistantSocialAccountsSpace, { page, onPageChange });
  get(draw(), "social-manage-" + item.id).props.onClick();
  assert.deepEqual(page, { kind: item.kind, mode: "manage", connectorId: item.id });
  const tree = draw();
  get(tree, "social-managed-" + item.id);
  get(tree, "social-test-btn-" + item.id);
  assert.equal(all(tree, "connector-setup-card").length, 0);
  assert.equal(all(tree, "social-qr-provision-stage").length, 0);
});

test("project phones bind their own Feishu bot and do not mount owner-wide settings", () => {
  seed([row("github")]);
  const props = { assistantId: "worker", assistantName: "美术助理" };
  let setup: string | null = null;
  const tree = render(AssistantPhoneAccountRoster, {
    ...props, accounts: [], activeAccountId: null, searchQuery: "", onSetup: (next: string) => { setup = next; },
  });
  assert.equal(all(tree, "phone-add-connection").length, 0);
  assert.equal(all(tree, "assistant-phone-subscriptions").length, 0);
  assert.equal(all(tree, "phone-manage-config-github").length, 0);
  get(tree, "phone-add-project-feishu").props.onClick({ currentTarget: null });
  assert.equal(setup, "project-feishu");
  const form = render(FeishuSocialAccountsEnhance, props);
  assert.equal(get(form, "feishu-bot-binding-card").props["data-target-kind"], "project");
  assert.match(collectText(form), /美术助理/);
});

test("the phone, not the team rail, owns desktop notification preferences", () => {
  seed();
  const rail = render(AssistantDotCompanionCard);
  for (const id of ["dot-browser-row", "dot-plugins-row", "dot-edit-profile-btn", "dot-device-summary"]) {
    get(rail, id);
  }
  for (const id of ["dot-quick-memories", "dot-utility-toggle", "dot-subscriptions-btn", "dot-connectors-btn", "dot-teahouse-row", "dot-desktop-notify-toggle"]) {
    assert.equal(all(rail, id).length, 0);
  }
  const draw = () => render(AssistantPhoneAccountRoster, { assistantId: "main", accounts: [], activeAccountId: null, searchQuery: "" });
  for (const next of [!initialSettings.notifications, initialSettings.notifications]) {
    const control = get(draw(), "phone-desktop-notify-toggle");
    assert.equal(control.props.role, "switch");
    control.props.onClick();
    assert.equal(settingsStore.get().notifications, next);
    assert.equal(get(draw(), "phone-desktop-notify-toggle").props["aria-checked"], next);
  }
});

test("a phone setup requires its own verified receipt, never another form's ready broadcast", async () => {
  seed();
  const card = buildSettingsQuickSetupCard("rss");
  const ready = { setupIds: [card.setupId], connectorId: "someone-else", connectorKind: card.connectorKind,
    readyAt: Date.now(), unlockedTools: [], configuredVia: "settings" as const };
  connectorReadyStore.set({ byKind: { rss: { ...ready, setupIds: [] } }, bySetupId: { [card.setupId]: ready } });
  const connector = row("rss");
  const valid = { ok: true, status: "connected", setupId: card.setupId, connector };
  let result: unknown;
  let submissions = 0;
  let blocked = true;
  const draw = () => render(ConnectorSetupCard, { card, source: "settings", phone: { manual: true, blocked },
    onSubmit: async () => { submissions++; return result; } });
  const submit = () => get(draw(), "connector-setup-manual-form").props.onSubmit({ preventDefault() {} });
  const input = get(draw(), "connector-setup-field-endpoint");
  input.props.onChange({ target: { value: "https://example.invalid/rss" } });
  await submit();
  assert.equal(submissions, 0);
  blocked = false;
  for (result of [{ ...valid, connector: undefined }, { ...valid, connector: row("slack") }, { ...valid, setupId: "old" }]) {
    await submit();
    assert.equal(all(draw(), "connector-setup-connected-banner").length, 0);
    assert.match(collectText(draw()), /尚未确认/);
  }
  result = { ok: false, message: "校验失败", card: { ...card, status: "connected", connectorId: "unconfirmed" } };
  await submit();
  assert.equal(all(draw(), "connector-setup-connected-banner").length, 0);
  result = valid;
  await submit();
  assert.equal(submissions, 5);
  get(draw(), "connector-setup-connected-banner");
  assert.doesNotMatch(collectText(draw()), /继续之前的任务/);
});

test("opening the second Feishu account never binds, revokes or edits the first or a project's bot", async () => {
  seed();
  const first: FeishuBotIdentityView = {
    connectorId: "first", bindingId: "b-1", bindingVersion: 1, targetKind: "main", region: "feishu",
    assistantName: "首个机器人", syncStates: ["in_sync"], groupMsgCapability: "mention_only", defaultScenario: "owner_dm",
    pureLlmReplyEnabled: false, botToBotThreadEnabled: false, maxBotChainDepth: 2, status: "active",
  };
  const second = { ...first, connectorId: "second", bindingId: "b-2", assistantName: "第二个机器人" };
  const worker = { ...second, targetKind: "project" as const, botId: "worker", bindingId: "b-3", assistantName: "项目机器人" };
  const draw = () => render(FeishuSocialAccountsEnhance, { assistantId: "main", connectorId: "second" });
  for (const bindings of [[first, second], [second, first], [first, worker], [second, worker], [first]]) {
    host.reset();
    seedDemoFeishuBindings(bindings);
    draw();
    host.flushEffects();
    await new Promise<void>(resolve => setImmediate(resolve));
    const tree = draw();
    const permitted = bindings.includes(second) && !bindings.includes(worker);
    assert.equal(all(tree, "feishu-bot-revoke-btn").length, Number(permitted));
    assert.equal(collectText(tree).includes(second.assistantName), permitted);
    assert.doesNotMatch(collectText(tree), /首个机器人|项目机器人/);
    assert.equal(all(tree, "feishu-bot-provision-btn").length, 0);
  }
});
