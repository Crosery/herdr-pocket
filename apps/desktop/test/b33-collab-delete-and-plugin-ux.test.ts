/**
 * Permanent regression tests for b33 desktop/H5 UX & stability fixes:
 * 1. P0 xterm renderer-dimensions crash guard (`safeRefreshXterm` across terminal modules).
 * 2. P0 2-click Pocket-native deletion of collaborative assistants across Desktop & H5.
 * 3. P0/P1 Desktop OpenCU (`computer-use`) toggle unification (`cu.setEnabled` + local config).
 * 4. Companion Phone OS plugin readiness badges & config deep-link, lightweight helper ordering,
 *    honest email connector copy, graceful ACP/unsupported `includeLiveProbe`, and Settings quick-jump.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { after, afterEach, describe, test } from "node:test";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const HOST_KEY = "__b33DesktopUxHost";
const host = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[HOST_KEY] = host;
const uiStubs = createVirtualDesktopUiStubs();
installDesktopTsxHooks({
  namespace: "b33-desktop-ux",
  stubs: {
    react: createVirtualDesktopReactSource(HOST_KEY) + `export * from ${JSON.stringify(import.meta.resolve("react"))};`,
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...uiStubs,
    "react-dom": uiStubs["react-dom"] + "export const flushSync = fn => fn();",
  },
});
after(() => {
  delete (globalThis as Record<string, unknown>)[HOST_KEY];
});

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");
const SAMPLE_ROWS = 24;
const EXPECTED_LAST_ROW = SAMPLE_ROWS - 1;
const HTTP_BAD_REQUEST = 400;
const EXPECTED_CATALOG_COUNT = 15;
const FORBIDDEN_EMAIL_JARGON_RE = /\b(?:CalDAV|ICS|AES-256|IMAP|SMTP)\b/i;

const { hasXtermRendererDims, safeRefreshXterm } = await import("../src/lib/terminalScroll.ts");
const { clearTerminalTextureAtlasSafe } = await import("../src/lib/terminalWebglPatch.ts");
const { recoverActiveTerminalAfterWebglDispose } = await import("../src/lib/terminalActivation.ts");
const { CollabBotDeleteModal, deleteCollaborativeBotAndCleanup } = await import(
  "../src/components/CollabBotDeleteModal.tsx"
);
const { confirmsName } = await import("../src/components/CollabBotConfigPanel.tsx");
const { syncDesktopComputerUseEnabled } = await import("../src/views/settings/openCuToggleHelper.ts");
const { AssistantPhoneSettingsTab } = await import("../src/components/AssistantPhoneSettingsTab.tsx");
const { LIGHTWEIGHT_HELPER_PLUGIN_IDS, SdkPluginCenterSection, SdkPluginDetailView } = await import(
  "../src/components/SdkPluginCenterSection.tsx"
);
const { ConnectorQuickAuthPanel } = await import("../src/components/ConnectorQuickAuthPanel.tsx");
const { PluginAutoSetupPanel } = await import("../src/components/PluginAutoSetupPanel.tsx");
const { AssistantPluginSetupCard } = await import("../src/components/AssistantPluginSetupCard.tsx");
const { assistantConfigStore, assistantStore } = await import("../src/lib/assistant.ts");
const { settingsStore } = await import("../src/lib/store.ts");
const { closeSettingsFrame, shellStore } = await import("../src/shell/shellStore.ts");
const {
  OFFICIAL_ASSISTANT_PLUGIN_CATALOG,
  getConnectorSetupTemplate,
  getOfficialAssistantPluginMeta,
} = await import("@herdr-pocket/protocol");

const prevSettings = settingsStore.get();
const prevAssistant = assistantStore.get();
const prevConfig = assistantConfigStore.get();
const prevShell = shellStore.get();

afterEach(() => {
  host.reset();
  settingsStore.set(prevSettings);
  assistantStore.set(prevAssistant);
  assistantConfigStore.set(prevConfig);
  shellStore.set(prevShell);
  closeSettingsFrame();
});

describe("P0: xterm renderer-dimensions crash guard", () => {
  test("safeRefreshXterm blocks detached/disposed renderers and catches transient throws", () => {
    let detachedRefreshCalls = 0;
    const detachedTerm = {
      rows: SAMPLE_ROWS,
      cols: SAMPLE_ROWS,
      _core: {
        _renderService: {
          _renderer: { value: undefined },
          hasRenderer: () => false,
        },
      },
      refresh: () => {
        detachedRefreshCalls += 1;
        throw new TypeError("undefined is not an object (evaluating 'this._renderer.value.dimensions')");
      },
      clearTextureAtlas: () => {},
    };

    assert.equal(hasXtermRendererDims(detachedTerm), false);
    assert.equal(safeRefreshXterm(detachedTerm), false);
    assert.equal(detachedRefreshCalls, 0);
    assert.equal(recoverActiveTerminalAfterWebglDispose(detachedTerm, true), true);
    assert.doesNotThrow(() =>
      clearTerminalTextureAtlasSafe(detachedTerm, {
        _renderer: { _charAtlas: { clearTexture: () => {} } },
      }),
    );

    const throwingReadyTerm = {
      rows: SAMPLE_ROWS,
      _core: {
        _renderService: {
          _renderer: { value: { dimensions: { css: { cell: { width: 8, height: 16 } } } } },
          dimensions: { css: { cell: { width: 8, height: 16 } } },
          hasRenderer: () => true,
        },
      },
      refresh: () => {
        throw new Error("mid-swap");
      },
    };
    assert.equal(safeRefreshXterm(throwingReadyTerm), false);

    const refreshedRanges: Array<[number, number]> = [];
    const healthyTerm = {
      rows: SAMPLE_ROWS,
      _core: {
        _renderService: {
          _renderer: { value: { dimensions: { css: { cell: { width: 8, height: 16 } } } } },
          dimensions: { css: { cell: { width: 8, height: 16 } } },
          hasRenderer: () => true,
        },
      },
      refresh: (start: number, end: number) => {
        refreshedRanges.push([start, end]);
      },
    };
    assert.equal(safeRefreshXterm(healthyTerm), true);
    assert.deepEqual(refreshedRanges, [[0, EXPECTED_LAST_ROW]]);
  });

  test("zero unguarded term.refresh(...) calls remain in desktop terminal modules", () => {
    const files = [
      "components/TerminalSurface.tsx",
      "lib/terminalWebglPatch.ts",
      "lib/terminalActivation.ts",
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(DESKTOP_SRC, rel), "utf8");
      assert.equal(/\bterm\.refresh\s*\(/.test(src), false, `${rel} must route refreshes through safeRefreshXterm`);
    }
  });
});

describe("P0: 2-click collaborative assistant deletion across Desktop & H5", () => {
  test("deleteCollaborativeBotAndCleanup deletes, retires topics, and navigates to main only if active", async () => {
    const events: string[] = [];
    await deleteCollaborativeBotAndCleanup("bot-active", {
      deleteBot: async (id) => {
        events.push(`delete:${id}`);
      },
      retireTopics: (id) => {
        events.push(`retire:${id}`);
      },
      getActiveAssistantId: () => "bot-active",
      navigateToMain: () => {
        events.push("nav:main");
      },
    });
    assert.deepEqual(events, ["delete:bot-active", "retire:bot-active", "nav:main"]);

    const bgEvents: string[] = [];
    await deleteCollaborativeBotAndCleanup("bot-other", {
      deleteBot: async (id) => {
        bgEvents.push(`delete:${id}`);
      },
      retireTopics: (id) => {
        bgEvents.push(`retire:${id}`);
      },
      getActiveAssistantId: () => "bot-stay",
      navigateToMain: () => {
        bgEvents.push("nav:main");
      },
    });
    assert.deepEqual(bgEvents, ["delete:bot-other", "retire:bot-other"]);
  });

  test("CollabBotDeleteModal confirms deletion in 1 click without exact-name typing wall", async () => {
    const deleted: string[] = [];
    let closed = false;
    const props = {
      botId: "bot-alpha",
      botName: "发版管家",
      onClose: () => {
        closed = true;
      },
      deps: {
        deleteBot: async (id: string) => {
          deleted.push(id);
        },
        retireTopics: () => {},
        getActiveAssistantId: () => "main",
        navigateToMain: () => {},
      },
    };
    const tree = host.render(CollabBotDeleteModal, props);
    const text = collectText(tree);
    assert.ok(text.includes("发版管家"));
    assert.equal(findNodes(tree, (n) => n.type === "input").length, 0, "must not require typing bot name");
    const confirmBtn = findNodes(tree, (n) => n.props["data-testid"] === "collab-delete-confirm-btn")[0];
    assert.ok(confirmBtn);
    assert.equal(Boolean(confirmBtn.props.disabled), false);

    await (confirmBtn.props.onClick as () => Promise<void>)();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(deleted, ["bot-alpha"]);
    assert.equal(closed, true);
  });

  test("CollabBotConfigPanel preserves confirmsName export for compatibility", () => {
    assert.equal(confirmsName("小岚", "小岚"), true);
    assert.equal(confirmsName("错误", "小岚"), false);
  });
});

describe("P0/P1: Unified OpenCU toggle, Phone OS plugin readiness, honest email & ACP liveProbe", () => {
  test("syncDesktopComputerUseEnabled syncs cu.setEnabled on local & remote online hosts without split-brain", async () => {
    const localLog: string[] = [];
    const localRes = await syncDesktopComputerUseEnabled({
      enabled: true,
      targetHostId: "host-local",
      targetHostOnline: true,
      isRemoteHost: false,
      isMock: false,
      setLocalConfig: async (v) => {
        localLog.push(`local:${v}`);
      },
      callHostSetEnabled: async (id, v) => {
        localLog.push(`rpc:${id}:${v}`);
      },
      refreshStatus: (id) => {
        localLog.push(`refresh:${id}`);
      },
    });
    assert.equal(localRes.hostSynced, true);
    assert.deepEqual(localLog, ["local:true", "rpc:host-local:true", "refresh:host-local"]);

    const remoteLog: string[] = [];
    const remoteRes = await syncDesktopComputerUseEnabled({
      enabled: false,
      targetHostId: "host-remote",
      targetHostOnline: true,
      isRemoteHost: true,
      isMock: false,
      setLocalConfig: async (v) => {
        remoteLog.push(`local:${v}`);
      },
      callHostSetEnabled: async (id, v) => {
        remoteLog.push(`rpc:${id}:${v}`);
      },
      refreshStatus: (id) => {
        remoteLog.push(`refresh:${id}`);
      },
    });
    assert.equal(remoteRes.hostSynced, true);
    assert.deepEqual(remoteLog, ["rpc:host-remote:false", "refresh:host-remote"]);

    const mockLog: string[] = [];
    const mockRes = await syncDesktopComputerUseEnabled({
      enabled: true,
      targetHostId: "host-demo",
      targetHostOnline: true,
      isRemoteHost: false,
      isMock: true,
      setLocalConfig: async (v) => {
        mockLog.push(`local:${v}`);
      },
      callHostSetEnabled: async () => {
        mockLog.push("rpc:unexpected");
      },
      refreshStatus: (id) => {
        mockLog.push(`refresh:${id}`);
      },
    });
    assert.equal(mockRes.hostSynced, false);
    assert.deepEqual(mockLog, ["local:true", "refresh:host-demo"]);
  });

  test("AssistantPhoneSettingsTab displays readiness badges and routes unconfigured toggles to plugin config", async () => {
    settingsStore.set({ ...prevSettings, server: "https://pocket.example.com" });
    assistantStore.set({
      ...prevAssistant,
      settings: {
        ...prevAssistant.settings,
        plugins: { ...prevAssistant.settings.plugins, "image-gen": false },
        pluginConfigs: {},
      },
    });

    const tree = host.render(AssistantPhoneSettingsTab, {
      assistant: { id: "main", kind: "main", name: "小羊", roleLabel: "主助理" },
      skinName: "默认",
      onlineAccounts: 0,
      totalAccounts: 0,
    });

    const badge = findNodes(tree, (n) => n.props["data-testid"] === "phone-settings-plugin-status-image-gen")[0];
    assert.ok(badge, "image-gen must show projected readiness badge");
    assert.equal(collectText([badge]), "待填参数");

    const row = findNodes(tree, (n) => n.props["data-testid"] === "phone-settings-plugin-image-gen")[0];
    assert.ok(row);
    const toggleBtn = findNodes([row], (n) => n.props.role === "switch")[0];
    assert.ok(toggleBtn);
    await (toggleBtn.props.onClick as () => Promise<void>)();

    assert.equal(shellStore.get().settings, "plugins");
    assert.equal(shellStore.get().settingsSubTab, "plugin:image-gen");
  });

  test("SdkPluginCenterSection keeps all 15 plugins while sorting lightweight helpers last with honest detail note", () => {
    const emptyController = {
      effectiveConfigs: {},
      drafts: {},
      testResults: {},
      busyPluginId: null,
      testingId: null,
      dirtyByPlugin: {},
      modelSwitchDirty: false,
      assistantContext: null,
      resetDraft: () => {},
      updateFieldValue: () => {},
      updateSecretValue: () => {},
      handleClearSecret: async () => {},
      handleSaveForm: async () => {},
      handleTestConnection: async () => {},
    };
    const tree = host.render(SdkPluginCenterSection, {
      plugins: prevAssistant.settings.plugins,
      serverConnected: true,
      savingKey: null,
      queryWords: [],
      layout: "gallery",
      controller: emptyController,
      onTogglePlugin: () => {},
    });
    const cards = findNodes(tree, (n) => typeof n.props["data-plugin-id"] === "string");
    assert.equal(cards.length, EXPECTED_CATALOG_COUNT);
    const ids = cards.map((c) => String(c.props["data-plugin-id"]));
    const firstHelperIdx = Math.min(...[...LIGHTWEIGHT_HELPER_PLUGIN_IDS].map((id) => ids.indexOf(id)));
    const lastCoreIdx = Math.max(
      ...OFFICIAL_ASSISTANT_PLUGIN_CATALOG.filter((e) => !LIGHTWEIGHT_HELPER_PLUGIN_IDS.has(e.id)).map((e) =>
        ids.indexOf(e.id),
      ),
    );
    assert.ok(firstHelperIdx > lastCoreIdx, "lightweight helpers should sort after core actionable plugins");

    const docDigest = getOfficialAssistantPluginMeta("doc-digest")!;
    const detailTree = host.render(SdkPluginDetailView, {
      entry: docDigest,
      plugins: prevAssistant.settings.plugins,
      controller: emptyController,
      serverConnected: true,
      savingKey: null,
      onTogglePlugin: () => {},
    });
    const note = findNodes(detailTree, (n) => n.props["data-testid"] === "sdk-plugin-lightweight-note")[0];
    assert.ok(note);
    assert.ok(collectText([note]).includes("内置轻量文本整理能力"));
  });

  test("ConnectorQuickAuthPanel displays honest email connector status without developer jargon", () => {
    const tpl = getConnectorSetupTemplate("email");
    const emailCard = {
      setupId: "setup_email_b33",
      connectorKind: "email" as const,
      title: tpl.title,
      reason: tpl.defaultReason,
      requiredPermissions: [...tpl.requiredPermissions],
      status: "pending" as const,
      fields: [...tpl.fields],
      unlockedTools: [...tpl.unlockedTools],
      createdAt: 1,
    };
    const tree = host.render(ConnectorQuickAuthPanel, {
      card: emailCard,
      mode: "auto_discover",
      onConnected: () => {},
    });
    const note = findNodes(tree, (n) => n.props["data-testid"] === "connector-qa-email-honest-note")[0];
    assert.ok(note);
    const text = collectText([note]);
    assert.ok(text.includes("仅安全保存邮箱连接凭证"));
    assert.equal(FORBIDDEN_EMAIL_JARGON_RE.test(text), false);
  });

  test("PluginAutoSetupPanel & AssistantPluginSetupCard handle ACP mode and unsupported liveProbe gracefully", async () => {
    assistantConfigStore.set({
      ...prevConfig,
      loaded: true,
      config: {
        ...(prevConfig.config ?? ({} as never)),
        executionMode: "acp",
      },
    });
    const imageGen = getOfficialAssistantPluginMeta("image-gen")!;
    let preparedCount = 0;
    const cardTree = host.render(AssistantPluginSetupCard, {
      card: {
        kind: "plugin_setup",
        pluginId: imageGen.id,
        title: "设置 AI 生图",
        summary: "检查并启用扩展",
        action: "review",
        requiresSealedSecret: false,
        mayIncurCost: true,
        verificationLevel: "unverified",
        goal: "configure_and_enable",
      },
      serverConnected: true,
      onPrepare: async (_id, opts) => {
        preparedCount += 1;
        if (opts.includeLiveProbe) {
          const err = Object.assign(new Error("此配置不支持安全的模型目录检查"), {
            httpStatus: HTTP_BAD_REQUEST,
            code: "unsupported",
          });
          throw err;
        }
        return {
          planId: "plan-acp-safe",
          planRev: 1,
          expiresAt: Date.now() + 60_000,
          steps: [{ id: "enable-1", kind: "enable_plugin", title: "启用扩展", safeAuto: false, requiresHuman: true }],
          canAutoApply: false,
        };
      },
    });
    const prepBtn = findNodes(cardTree, (n) => n.props["data-testid"] === "assistant-plugin-setup-prepare-btn")[0];
    assert.ok(prepBtn);
    await (prepBtn.props.onClick as () => Promise<void>)();
    const afterTree = host.render(AssistantPluginSetupCard, {
      card: {
        kind: "plugin_setup",
        pluginId: imageGen.id,
        title: "设置 AI 生图",
        summary: "检查并启用扩展",
        action: "review",
        requiresSealedSecret: false,
        mayIncurCost: true,
        verificationLevel: "unverified",
        goal: "configure_and_enable",
      },
      serverConnected: true,
    });
    assert.equal(preparedCount, 1);
    const probeToggle = findNodes(afterTree, (n) => n.props["data-testid"] === "assistant-plugin-setup-probe-toggle")[0];
    assert.ok(probeToggle);
    assert.ok(collectText([probeToggle]).includes("无需模型目录联网探测"));

    const autoTree = host.render(PluginAutoSetupPanel, {
      entry: { meta: imageGen, health: null, savedConfig: { values: {}, secrets: {} } },
      enabled: false,
      savedCfg: { values: {}, secrets: {} },
      activeHealth: null,
      serverConnected: true,
      onSaveSecret: async () => {},
      onApplied: () => {},
    });
    assert.ok(collectText(autoTree).length > 0);
  });
});
