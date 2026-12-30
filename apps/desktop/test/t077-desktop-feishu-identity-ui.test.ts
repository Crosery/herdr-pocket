/**
 * T-29 Desktop Feishu Identity UI & Client Integrity regression suite.
 *
 * Covers (via compiled interactive real TSX component rendering & real client execution):
 * 1. Main assistant customName display & QR provisioning without stale config-name override (`desktop.qr.main`).
 * 2. `startSocialProvision` backward-compatible optional identity/name forwarding.
 * 3. Read-only `probe` vs explicit `pull_to_assistant` separation & absent remote `feishuName` safety (`desktop.renamed-local-kept`, `desktop.absent-remote-name`).
 * 4. Honest `handleOpenConsole` error reporting when `openExternalUrl` or `copyToClipboard` fails (`desktop.error-console`, `desktop.error-copy`).
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test apps/desktop/test/t077-desktop-feishu-identity-ui.test.ts
 */
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  collectText,
  createDesktopInteractiveHost,
  createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource,
  createVirtualDesktopUiStubs,
  findNodes,
  installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const REACT_HOST_KEY = "__t077FeishuIdentityReactHost";
const BRIDGE_KEY = "__t077FeishuIdentityBridge";

const host = createDesktopInteractiveHost();
const bridgeState: {
  copied: string[];
  opened: string[];
  copyImpl: ((text: string) => Promise<boolean>) | null;
  openImpl: ((url: string) => Promise<unknown>) | null;
} = {
  copied: [],
  opened: [],
  copyImpl: null,
  openImpl: null,
};

(globalThis as Record<string, unknown>)[REACT_HOST_KEY] = host;
(globalThis as Record<string, unknown>)[BRIDGE_KEY] = bridgeState;

installDesktopTsxHooks({
  namespace: "t077-feishu-ui",
  resolveOverride(specifier, context) {
    if (
      (specifier === "../lib/bridge" || specifier.endsWith("/lib/bridge") || specifier.endsWith("/lib/bridge.ts")) &&
      context.parentURL?.endsWith("/FeishuBotBindingCard.tsx")
    ) {
      return { url: "virtual-t077-feishu-ui:bridge", shortCircuit: true };
    }
    return null;
  },
  stubs: {
    react: createVirtualDesktopReactSource(REACT_HOST_KEY),
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...createVirtualDesktopUiStubs(),
    bridge: `
      const state = () => globalThis[${JSON.stringify(BRIDGE_KEY)}];
      export async function copyToClipboard(text) {
        const s = state();
        if (s.copyImpl) return await s.copyImpl(text);
        s.copied.push(text);
        return true;
      }
      export async function openExternalUrl(url) {
        const s = state();
        if (s.openImpl) return await s.openImpl(url);
        s.opened.push(url);
        return true;
      }
      export function isTauri() { return false; }
      export function isHarmonyWeb() { return false; }
    `,
  },
});

const React = (await import("react")).default as unknown as {
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
};
const feishuClient = await import("../src/lib/feishuBotBindings.ts");
const { assistantConfigStore, assistantStore, startSocialProvision } = await import("../src/lib/assistant.ts");
const { settingsStore } = await import("../src/lib/store.ts");
const { FeishuBotBindingCard } = await import("../src/components/FeishuBotBindingCard.tsx");
const { FeishuSocialAccountsEnhance } = await import("../src/components/FeishuSocialAccountsEnhance.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function makeBinding(overrides: Partial<feishuClient.FeishuBotIdentityView> = {}): feishuClient.FeishuBotIdentityView {
  return {
    connectorId: "conn-1",
    bindingId: "fb-1",
    bindingVersion: 1,
    targetKind: "project",
    botId: "alpha",
    region: "feishu",
    appIdHint: "cli_anon_01",
    feishuName: "伙伴alpha",
    assistantName: "本地新名字",
    syncStates: ["name_drift"],
    consoleUrl: "https://open.feishu.cn/app/cli_anon_01/baseinfo",
    groupMsgCapability: "full",
    defaultScenario: "multi_bot_war_room",
    pureLlmReplyEnabled: true,
    botToBotThreadEnabled: true,
    maxBotChainDepth: 4,
    status: "active",
    ...overrides,
  };
}

function renderInToast(renderChild: () => unknown) {
  function Wrapper() {
    return React.createElement(ToastProvider, null, renderChild());
  }
  return host.render(Wrapper as (p: Record<string, unknown>) => unknown);
}

function getToastTexts(tree: ReturnType<typeof host.render>): string[] {
  return findNodes(
    tree,
    (n) => typeof n.props?.className === "string" && n.props.className.split(/\s+/).includes("toast-item"),
  ).map((n) => collectText([n]));
}

function getErrorTexts(tree: ReturnType<typeof host.render>): string[] {
  return findNodes(tree, (n) => n.props?.role === "alert").map((n) => collectText([n]));
}

afterEach(() => {
  host.reset();
  bridgeState.copied = [];
  bridgeState.opened = [];
  bridgeState.copyImpl = null;
  bridgeState.openImpl = null;
});

describe("1. Main assistant customName & QR provision payload integrity", () => {
  test("FeishuSocialAccountsEnhance prefers assistantStore.settings.customName over stale cfg.name", () => {
    const prevCfg = assistantConfigStore.get();
    const prevAsst = assistantStore.get();
    try {
      assistantConfigStore.set({ ...prevCfg, config: { ...(prevCfg.config ?? {}), name: "默认名称" } as never });
      assistantStore.set({
        ...prevAsst,
        settings: { ...prevAsst.settings, customName: "主助理星云" },
      });
      const tree = renderInToast(() => React.createElement(FeishuSocialAccountsEnhance, null));
      const text = collectText(tree);
      assert.match(text, /主助理星云/);
      assert.doesNotMatch(text, /默认名称/);
    } finally {
      assistantConfigStore.set(prevCfg);
      assistantStore.set(prevAsst);
    }
  });

  test("main-assistant provision omits stale name so relay resolves authoritative customName, while project passes bot name", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = (async (url, init) => {
      const urlStr = String(url ?? "");
      if (urlStr.includes("cancel") || String(init?.method ?? "").toUpperCase() === "DELETE") {
        return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response;
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      const qrName = typeof body.name === "string" ? body.name : "主助理星云";
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          attempt: {
            id: "sp_1",
            platform: "feishu",
            status: "pending",
            qrUrl: `https://open.feishu.cn/page/launcher?name=${encodeURIComponent(qrName)}`,
            instruction: "scan",
            createdAt: Date.now(),
            expiresAt: Date.now() + 60_000,
          },
        }),
      } as Response;
    }) as typeof fetch;

    const apiOptions = { serverOverride: "https://pocket.example.com", tokenOverride: "tok", demoMode: false, fetchImpl };

    // Main assistant: clicking real provision button must NOT send stale name prop.
    const renderMain = () =>
      renderInToast(() =>
        React.createElement(FeishuBotBindingCard, {
          targetKind: "main",
          assistantName: "默认名称",
          initialBinding: null,
          apiOptions,
        }),
      );
    let tree = renderMain();
    host.flushEffects();
    const mainBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-provision-btn")[0];
    assert.ok(mainBtn, "expected main provision button");
    (mainBtn.props.onClick as () => void)();
    await flushAsync();
    tree = renderMain();
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0]!.targetKind, "main");
    assert.equal("name" in bodies[0]!, false, "main provision must not override relay settings.customName with stale prop");
    const openQrBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-open-qr-url")[0];
    assert.ok(openQrBtn, "expected QR stage button to render after provision");
    (openQrBtn.props.onClick as () => void)();
    await flushAsync();
    assert.equal(new URL(bridgeState.opened[0]!).searchParams.get("name"), "主助理星云");

    // Project bot: clicking real provision button passes explicit bot name + botId.
    host.reset();
    const renderProject = () =>
      renderInToast(() =>
        React.createElement(FeishuBotBindingCard, {
          targetKind: "project",
          botId: "alpha",
          assistantName: "伙伴alpha",
          initialBinding: null,
          apiOptions,
        }),
      );
    tree = renderProject();
    host.flushEffects();
    const projBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-provision-btn")[0];
    assert.ok(projBtn, "expected project provision button");
    (projBtn.props.onClick as () => void)();
    await flushAsync();
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]!.targetKind, "project");
    assert.equal(bodies[1]!.botId, "alpha");
    assert.equal(bodies[1]!.name, "伙伴alpha");
  });

  test("startSocialProvision preserves 1-arg compatibility and forwards optional identity/name fields", async () => {
    const prevSettings = settingsStore.get();
    const prevFetch = globalThis.fetch;
    const sent: Array<Record<string, unknown>> = [];
    try {
      settingsStore.set({ ...prevSettings, server: "https://pocket.example.com", token: "tok" });
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sent.push(body);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: "sp_x", platform: body.platform, status: "pending" }),
          json: async () => ({ id: "sp_x", platform: body.platform, status: "pending" }),
        } as Response;
      }) as typeof fetch;

      await startSocialProvision("feishu");
      await startSocialProvision("feishu", { targetKind: "main", name: "  主助理星云  ", region: "feishu" });
      assert.deepEqual(sent[0], { platform: "feishu" });
      assert.deepEqual(sent[1], { platform: "feishu", targetKind: "main", name: "主助理星云", region: "feishu" });
    } finally {
      globalThis.fetch = prevFetch;
      settingsStore.set(prevSettings);
    }
  });
});

describe("2. Separated read-only probe vs explicit pull & absent remote name safety", () => {
  test("primary sync button strictly probes (preserves local rename) and explicit pull button only renders when remote feishuName exists", async () => {
    const sentDirections: string[] = [];
    const syncedNames: string[] = [];
    const initial = makeBinding({ assistantName: "本地新名字", feishuName: "伙伴alpha", syncStates: ["name_drift"] });
    const fetchImpl: typeof fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { direction: string };
      sentDirections.push(body.direction);
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, binding: initial }),
      } as Response;
    }) as typeof fetch;
    const apiOptions = { serverOverride: "https://pocket.example.com", tokenOverride: "tok", demoMode: false, fetchImpl };

    const renderWithName = () =>
      renderInToast(() =>
        React.createElement(FeishuBotBindingCard, {
          targetKind: "project",
          botId: "alpha",
          assistantName: "本地新名字",
          initialBinding: initial,
          apiOptions,
          onAssistantNameSynced: (name: string) => syncedNames.push(name),
        }),
      );
    let tree = renderWithName();
    host.flushEffects();
    const pullBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-pull-name-btn")[0];
    assert.ok(pullBtn, "expected explicit pull button when remote feishuName exists and name_drift is active");
    assert.match(collectText([pullBtn]), /用飞书名覆盖本地/);

    const syncBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-sync-btn")[0];
    assert.ok(syncBtn, "expected primary sync button");
    (syncBtn.props.onClick as () => void)();
    await flushAsync();
    tree = renderWithName();
    assert.deepEqual(sentDirections, ["probe"]);
    assert.equal(syncedNames.length, 0);
    assert.match(getToastTexts(tree)[0] ?? "", /保留本地名称/);

    // Absent remote feishuName: explicit pull button must NOT render.
    host.reset();
    const absentTree = renderInToast(() =>
      React.createElement(FeishuBotBindingCard, {
        targetKind: "project",
        botId: "alpha",
        assistantName: "本地新名字",
        initialBinding: makeBinding({ feishuName: undefined, syncStates: ["unknown"] }),
        apiOptions: { demoMode: true },
      }),
    );
    assert.equal(findNodes(absentTree, (n) => n.props?.["data-testid"] === "feishu-bot-pull-name-btn").length, 0);
  });

  test("absent remote app_name never overwrites local name or reports false success in either probe or pull", async () => {
    const absentBinding = makeBinding({ assistantName: "又一次本地改名", feishuName: undefined, syncStates: ["unknown"] });
    const fetchImpl: typeof fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, binding: absentBinding }),
    })) as unknown as typeof fetch;
    const apiOptions = { serverOverride: "https://pocket.example.com", tokenOverride: "tok", demoMode: false, fetchImpl };
    const syncedNames: string[] = [];

    // Probe when remote returns absent feishuName.
    const renderProbe = () =>
      renderInToast(() =>
        React.createElement(FeishuBotBindingCard, {
          targetKind: "project",
          botId: "alpha",
          assistantName: "又一次本地改名",
          initialBinding: absentBinding,
          apiOptions,
          onAssistantNameSynced: (name: string) => syncedNames.push(name),
        }),
      );
    let tree = renderProbe();
    host.flushEffects();
    const syncBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-sync-btn")[0];
    assert.ok(syncBtn);
    (syncBtn.props.onClick as () => void)();
    await flushAsync();
    tree = renderProbe();
    assert.equal(getToastTexts(tree).length, 0, "absent remote name must not report false success toast");
    assert.match(getErrorTexts(tree).join(" "), /未返回机器人名称/);

    // Explicit pull when remote now returns absent feishuName.
    host.reset();
    const staleWithRemoteName = makeBinding({ assistantName: "又一次本地改名", feishuName: "旧远端名", syncStates: ["name_drift"] });
    const renderPull = () =>
      renderInToast(() =>
        React.createElement(FeishuBotBindingCard, {
          targetKind: "project",
          botId: "alpha",
          assistantName: "又一次本地改名",
          initialBinding: staleWithRemoteName,
          apiOptions,
          onAssistantNameSynced: (name: string) => syncedNames.push(name),
        }),
      );
    tree = renderPull();
    host.flushEffects();
    const pullBtn = findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-pull-name-btn")[0];
    assert.ok(pullBtn);
    (pullBtn.props.onClick as () => void)();
    await flushAsync();
    tree = renderPull();
    assert.equal(getToastTexts(tree).length, 0);
    assert.equal(syncedNames.length, 0);
    assert.match(getErrorTexts(tree).join(" "), /未返回机器人名称/);

    // Demo client also rejects pull_to_assistant when feishuName is absent.
    feishuClient.seedDemoFeishuBindings([absentBinding]);
    await assert.rejects(
      () => feishuClient.syncFeishuBotIdentity(absentBinding.bindingId, "pull_to_assistant", { demoMode: true }),
      /未返回机器人名称/,
    );
  });
});

describe("3. Honest console open & clipboard copy error handling", () => {
  const noopFetch = (async () => { throw new Error("unexpected fetch"); }) as unknown as typeof fetch;
  const boundMain = makeBinding({
    targetKind: "main",
    botId: undefined,
    assistantName: "主助理星云",
    feishuName: "主助理星云",
    syncStates: ["in_sync"],
  });

  function renderMainCard() {
    return renderInToast(() =>
      React.createElement(FeishuBotBindingCard, {
        targetKind: "main",
        assistantName: "默认名称",
        initialBinding: boundMain,
        apiOptions: { serverOverride: "https://pocket.example.com", tokenOverride: "tok", demoMode: false, fetchImpl: noopFetch },
      }),
    );
  }

  test("reports success only when both copy and open succeed; prefers authoritative binding name on main", async () => {
    let tree = renderMainCard();
    host.flushEffects();
    const btn = findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-console-btn")[0];
    assert.ok(btn);
    (btn.props.onClick as () => void)();
    await flushAsync();
    tree = renderMainCard();
    assert.deepEqual(bridgeState.copied, ["主助理星云"]);
    assert.equal(bridgeState.opened.length, 1);
    assert.equal(getErrorTexts(tree).length, 0);
    assert.equal(getToastTexts(tree)[0], "已复制助理名称，正在打开飞书后台");
  });

  test("openExternalUrl failure does not throw, sets errorText, and emits zero success toast", async () => {
    bridgeState.copyImpl = async () => { throw new Error("clipboard unavailable"); };
    bridgeState.openImpl = async () => { throw new Error("cannot open console"); };
    let tree = renderMainCard();
    host.flushEffects();
    (findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-console-btn")[0]!.props.onClick as () => void)();
    await flushAsync();
    tree = renderMainCard();
    assert.equal(getToastTexts(tree).length, 0);
    assert.match(getErrorTexts(tree).join(" "), /cannot open console/);

    host.reset();
    bridgeState.copyImpl = null;
    bridgeState.openImpl = async () => false;
    tree = renderMainCard();
    host.flushEffects();
    (findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-console-btn")[0]!.props.onClick as () => void)();
    await flushAsync();
    tree = renderMainCard();
    assert.equal(getToastTexts(tree).length, 0);
    assert.match(getErrorTexts(tree).join(" "), /无法打开飞书开放平台后台/);
  });

  test("copyToClipboard failure (throw or false) never claims 已复制 when console opens", async () => {
    for (const copyImpl of [
      async () => { throw new Error("clipboard unavailable"); },
      async () => false,
    ]) {
      host.reset();
      bridgeState.opened = [];
      bridgeState.copyImpl = copyImpl;
      bridgeState.openImpl = null;
      let tree = renderMainCard();
      host.flushEffects();
      (findNodes(tree, (n) => n.props?.["data-testid"] === "feishu-bot-console-btn")[0]!.props.onClick as () => void)();
      await flushAsync();
      tree = renderMainCard();
      assert.equal(bridgeState.opened.length, 1);
      assert.equal(getErrorTexts(tree).length, 0);
      const toasts = getToastTexts(tree);
      assert.equal(toasts.length, 1);
      assert.doesNotMatch(toasts[0]!, /已复制/);
      assert.match(toasts[0]!, /复制助理名称失败/);
    }
  });
});
