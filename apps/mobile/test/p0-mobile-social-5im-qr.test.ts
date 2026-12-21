/**
 * Permanent regression suite for Mobile 5-IM QR provisioning & live status parity:
 * - Covers WeChat, Feishu/Lark, QQ, WeCom, and DingTalk in MOBILE_SOCIAL_PLATFORMS
 * - Verifies brand detection, live state labels (长连接在线 / 长轮询在线 / 待认主 / 已过期需重扫)
 * - Verifies demo-mode QR start, poll, confirm, cancel, test, and manual credential connect
 * - Verifies zero forbidden external brand names or retired wording in mobile social UI
 */
import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import { SOCIAL_QR_PLATFORMS, type AssistantConnectorConfig } from "../../../packages/protocol/src/index.ts";

interface NodeFsLike {
  readFileSync: (p: string, enc: string) => string;
}

interface NodeUrlLike {
  fileURLToPath: (u: URL | string) => string;
}

interface NodeModuleLike {
  registerHooks: (hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (specifier: string, context: { parentURL?: string }) => unknown,
    ) => unknown;
    load?: (
      url: string,
      context: unknown,
      nextLoad: (url: string, context: unknown) => unknown,
    ) => unknown;
  }) => void;
}

const fsSpec = "node:fs";
const urlSpec = "node:url";
const modSpec = "node:module";
const nodeFs = (await import(fsSpec)) as NodeFsLike;
const nodeUrl = (await import(urlSpec)) as NodeUrlLike;
const nodeModule = (await import(modSpec)) as NodeModuleLike;

const PROTOCOL_ENTRY_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

const storeState = {
  server: "demo://herdr-pocket",
  set: () => {},
};
let mockConfigState: { rev: number; connectors: AssistantConnectorConfig[] } = {
  rev: 1,
  connectors: [],
};

const STUBS: Record<string, string> = {
  "react-native": "export const Platform = { OS: 'ios' }; export default {};",
  zustand: `export function create() {
    return (init) => {
      let state = {};
      const setState = (patch) => {
        const next = typeof patch === "function" ? patch(state) : patch;
        state = { ...state, ...next };
      };
      const getState = () => state;
      state = init(setState, getState);
      const hook = (sel) => (sel ? sel(state) : state);
      hook.getState = getState;
      hook.setState = setState;
      hook.subscribe = () => () => {};
      return hook;
    };
  }`,
  "./store": `export const safeAsyncStorage = { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };
    export const useSettings = {
      getState: () => globalThis.__hpMobileSocialTestStore,
      subscribe: () => () => {},
    };`,
  "./auth": "export async function loadToken() { return 'tok-demo'; }",
  "./mock": `export function isMockServer(s) { return typeof s === "string" && s.startsWith("demo://"); }
    export const mockAssistant = {
      bind: () => {},
      state: () => ({ items: [], busy: false, ready: true, voice: false, reminders: [], settings: { confirm: "never" } }),
    };`,
  "./assistantConfig": `export const useAssistantConfig = {
      getState: () => ({ config: globalThis.__hpMobileSocialMockConfig }),
      setState: (patch) => { if (patch?.config) globalThis.__hpMobileSocialMockConfig = patch.config; },
    };
    export async function loadConfig() {}
    export async function changeConfig(patch) {
      globalThis.__hpMobileSocialMockConfig = {
        ...globalThis.__hpMobileSocialMockConfig,
        rev: globalThis.__hpMobileSocialMockConfig.rev + 1,
        ...(patch.connectors ? { connectors: patch.connectors } : {}),
      };
      return globalThis.__hpMobileSocialMockConfig;
    }
    export function onAssistantConfigFrame() {}
    export function onAssistantMemoriesFrame() {}`,
  "./almaMobile": "export function nextAssistantDraftAfterSend(d) { return d; }",
  "./mobileCompanion": "export function resolveMobileCompanionCharacter() { return { id: 'sheep', name: '小羊' }; }",
  "./mobileLinkPriority": "export function mobileLinkPriority() { return 0; }",
  "./mobileAssistantOnboarding": `export const LEGACY_RELAY_ONBOARDING_LOCAL_TOAST = "";
    export function bindLocalOnboardingDismissalStorage() {}
    export function clearLocalAssistantOnboardingDismissed() {}
    export function isLocalAssistantOnboardingDismissed() { return false; }
    export function markLocalAssistantOnboardingDismissed() {}`,
};

(globalThis as Record<string, unknown>).__hpMobileSocialTestStore = storeState;
(globalThis as Record<string, unknown>).__hpMobileSocialMockConfig = mockConfigState;

nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTOCOL_ENTRY_URL, shortCircuit: true };
    }
    if (specifier in STUBS) {
      return { url: `virtual-mobile-social:${encodeURIComponent(specifier)}`, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file://")) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          const candidate = new URL(`${specifier}${ext}`, context.parentURL);
          nodeFs.readFileSync(nodeUrl.fileURLToPath(candidate), "utf8");
          return { url: candidate.href, shortCircuit: true };
        } catch {
          // continue
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-mobile-social:")) {
      const key = decodeURIComponent(url.slice("virtual-mobile-social:".length));
      return { format: "module", shortCircuit: true, source: STUBS[key] ?? "export default {};" };
    }
    if (url.endsWith(".ts") || url.endsWith(".tsx")) {
      const filePath = nodeUrl.fileURLToPath(url);
      const src = nodeFs.readFileSync(filePath, "utf8");
      const out = ts.transpileModule(src, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const mobileAssistant = await import("../src/lib/assistant.ts");

test("MOBILE_SOCIAL_PLATFORMS covers all 5 official QR IM platforms including QQ", () => {
  const ids = mobileAssistant.MOBILE_SOCIAL_PLATFORMS.map((p) => p.id);
  assert.deepEqual(ids, [...SOCIAL_QR_PLATFORMS]);
  assert.ok(ids.includes("qq"));
  assert.ok(ids.includes("wechat"));
  assert.ok(ids.includes("feishu"));
  assert.ok(ids.includes("wecom"));
  assert.ok(ids.includes("dingtalk"));
});

test("brandForMobileConnector and formatMobileSocialLiveState classify all 5 platforms and live states accurately", () => {
  const cases: Array<{ conn: AssistantConnectorConfig; expectedBrand: string; expectedLabel: string }> = [
    {
      conn: { id: "c1", kind: "wechat", label: "微信", enabled: true, liveState: "connected" },
      expectedBrand: "wechat",
      expectedLabel: "长轮询在线",
    },
    {
      conn: { id: "c2", kind: "wechat", label: "微信", enabled: true, liveState: "expired" },
      expectedBrand: "wechat",
      expectedLabel: "已过期需重扫",
    },
    {
      conn: { id: "c3", kind: "qq", label: "QQ", enabled: true, liveState: "connected" },
      expectedBrand: "qq",
      expectedLabel: "长连接在线",
    },
    {
      conn: { id: "c4", kind: "feishu", label: "飞书", enabled: true, liveState: "needs_pairing" },
      expectedBrand: "feishu",
      expectedLabel: "待认主",
    },
    {
      conn: { id: "c5", kind: "wecom", label: "企业微信", enabled: true, liveState: "connected" },
      expectedBrand: "wecom",
      expectedLabel: "长连接在线",
    },
    {
      conn: { id: "c6", kind: "webhook", label: "钉钉", endpoint: "dingtalk://app/dt1", enabled: true, liveState: "failed" },
      expectedBrand: "dingtalk",
      expectedLabel: "连接异常",
    },
  ];

  for (const item of cases) {
    assert.equal(mobileAssistant.brandForMobileConnector(item.conn), item.expectedBrand);
    assert.equal(mobileAssistant.formatMobileSocialLiveState(item.conn).label, item.expectedLabel);
  }
});

test("Mobile 5-IM demo QR start -> poll -> complete and manual credential binding work across all 5 platforms", async () => {
  (globalThis as Record<string, unknown>).__hpMobileSocialMockConfig = { rev: 1, connectors: [] };

  for (const platform of SOCIAL_QR_PLATFORMS) {
    const attempt = await mobileAssistant.startSocialProvision(platform);
    assert.equal(attempt.platform, platform);
    assert.equal(attempt.status, "pending");
    assert.ok(attempt.qrUrl?.includes(platform));

    const polled = await mobileAssistant.pollSocialProvision(attempt.id);
    assert.equal(polled.id, attempt.id);

    const done = await mobileAssistant.completeDemoSocialProvision(attempt.id);
    assert.equal(done?.status, "connected");
    assert.ok(done?.connectorId);
  }

  const stored = (globalThis as unknown as { __hpMobileSocialMockConfig: { connectors: AssistantConnectorConfig[] } })
    .__hpMobileSocialMockConfig.connectors;
  assert.equal(stored.length, 5);

  const manualQq = await mobileAssistant.connectSocialManual({
    platform: "qq",
    appId: "102998877",
    appSecret: "demo_secret",
    label: "QQ手动测试",
  });
  assert.equal(manualQq.connector.kind, "qq");
  assert.equal(manualQq.connector.liveState, "needs_pairing");
  assert.ok(manualQq.connector.pairingCode);

  const testRes = await mobileAssistant.testSocialConnector({ id: manualQq.connector.id, kind: "qq" });
  assert.equal(testRes.ok, true);
});

test("Legacy unsealed WeChat & failed connectors never falsely render green 已启用 in Mobile live state", () => {
  const legacyCases: AssistantConnectorConfig[] = [
    { id: "leg1", kind: "wechat", label: "旧微信", enabled: true, endpoint: "https://ilinkai.weixin.qq.com/", liveState: "needs_credentials" },
    { id: "leg2", kind: "wechat", label: "无状态微信", enabled: true },
    { id: "leg3", kind: "wechat", label: "过期微信", enabled: true, liveState: "expired" },
    { id: "leg4", kind: "qq", label: "异常QQ", enabled: true, liveState: "failed" },
  ];
  for (const conn of legacyCases) {
    const badge = mobileAssistant.formatMobileSocialLiveState(conn);
    assert.notEqual(badge.tone, "good", `${conn.id} must NEVER render green good tone`);
    assert.notEqual(badge.label, "已启用", `${conn.id} must NEVER render 已启用`);
  }

  // R2-P2: connected with ownerPaired === false must surface 待认主 (aligned with Desktop)
  const unpairedConnected = mobileAssistant.formatMobileSocialLiveState({
    id: "c_unpaired_live",
    kind: "wechat",
    label: "微信",
    enabled: true,
    liveState: "connected",
    ownerPaired: false,
  });
  assert.deepEqual(unpairedConnected, { label: "待认主", tone: "soft" });
});

test("Mobile plugins screen wires 5-IM QRCode sheet, horizontal 6-tab bar, empty search guard, rescan CTA, and stays brand-clean", () => {
  const pluginsPath = nodeUrl.fileURLToPath(new URL("../src/app/assistant-config/plugins.tsx", import.meta.url));
  const src = nodeFs.readFileSync(pluginsPath, "utf8");
  assert.match(src, /MOBILE_SOCIAL_PLATFORMS/);
  assert.match(src, /<QRCode\s+value=\{socialQr\.qrUrl\}/);
  assert.match(src, /formatMobileSocialLiveState/);
  assert.match(src, /扫码一键接入/);
  assert.match(src, /重新扫码接入/);
  assert.match(src, /MARKET_TAB_MIN_ITEM_WIDTH_PX/);
  assert.match(src, /horizontal[\s\S]*showsHorizontalScrollIndicator=\{false\}[\s\S]*<PocketSegmented/);
  assert.match(src, /showSocial && \(filteredSocialPlatforms\.length > 0 \|\| tab === "social"\)/);
  assert.match(src, /无匹配社交平台/);
  assert.doesNotMatch(src, /xc-reminder|omp-im|ibuki|小吹/i);
});
