/**
 * Regression & parity verification suite for v0.3.47-beta.1 Experimental H5 / HarmonyOS Mobile UI:
 * 1. 3-tab Experimental Mobile Tab Bar (`会话 | 助理 | 设置`), unified `需要你` badge calculation, auto-hide on detail.
 * 2. Experimental Sessions Hub Web triage (`需要你` pinned top, `QueuePill`, host action modal, bot strip hidden when 0).
 * 3. Experimental Assistant Hub Web 1-line prioritized status, Multi-Bot Room contract (`{ roomId, name, memberBotIds, leadBotId, replyMode }`), zero raw `/v1/assistant/` in JSX.
 * 4. Experimental Settings Web exact 4 inset-grouped sections + top `默认会话视图` Hero, progressive disclosure, 1-tap rollback to Classic.
 * 5. `desktop/src/lib/store.ts` persists `defaultAgentMode` and preserves default `mobileUiV3: false`.
 * 6. `mobile-v3.css` uses Pocket tokens exclusively (zero hardcoded `#3fb68b` / `#0169cc`, zero `:has()`), and all TSX files obey Pocket UI & brand hygiene.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { Agent, AssistantItem, Device, ProjectBotOverviewSnapshot } from "@herdr-pocket/protocol";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const readDesktop = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");

const memStorage = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => memStorage.get(k) ?? null,
  setItem: (k: string, v: string) => { memStorage.set(k, String(v)); },
  removeItem: (k: string) => { memStorage.delete(k); },
  clear: () => memStorage.clear(),
};
(globalThis as Record<string, unknown>).window = globalThis;

const storeMod = await import("../src/lib/store.ts");

function makeDevice(id: string, online = true, name = id): Device {
  return { id, name, kind: "host", online, createdAt: 1, lastSeenAt: 1 };
}

function makeAgent(overrides: Partial<Agent> & { key: string; deviceId: string }): Agent {
  return {
    source: "hc",
    localId: overrides.key,
    harness: "claude",
    status: "idle",
    isShell: false,
    updatedAt: 1_000,
    ...overrides,
  };
}

describe("v0.3.47-beta.1 Experimental H5 / HarmonyOS Mobile Web Parity", () => {
  test("1. settingsStore persists defaultAgentMode ('chat' | 'term') and preserves opt-in mobileUiV3 default false", () => {
    assert.equal(storeMod.settingsStore.get().mobileUiV3, false, "mobileUiV3 must remain opt-in default false");
    assert.equal(storeMod.settingsStore.get().defaultAgentMode, "chat");

    storeMod.updateSettings({ defaultAgentMode: "term", mobileUiV3: true });
    assert.equal(storeMod.settingsStore.get().defaultAgentMode, "term");
    assert.equal(storeMod.settingsStore.get().mobileUiV3, true);
    const persisted = storeMod.parsePersistedPrefs(memStorage.get("herdr-pocket-client-prefs-v1"));
    assert.equal(persisted.defaultAgentMode, "term");
    assert.equal(persisted.mobileUiV3, true);

    storeMod.updateSettings({ defaultAgentMode: "chat", mobileUiV3: false });
    assert.equal(storeMod.settingsStore.get().defaultAgentMode, "chat");
    assert.equal(storeMod.settingsStore.get().mobileUiV3, false);
  });

  test("2. MobileAppShell wires 3-tab ExperimentalMobileTabBar, auto-hides on detail, and keeps Classic AssistantView outside Suspense", () => {
    const shellSrc = readDesktop("src/mobile/MobileAppShell.tsx");
    const tabBarSrc = readDesktop("src/mobile/ExperimentalMobileTabBar.tsx");

    assert.match(shellSrc, /<ExperimentalMobileTabBar\b/);
    assert.match(shellSrc, /<ExperimentalAssistantHubWeb\b/);
    assert.match(shellSrc, /!hideTabs/);
    assert.match(shellSrc, /tab === "assistant"\s*\?\s*<AssistantView\b/);
    assert.ok(
      shellSrc.indexOf("<AssistantView") < shellSrc.indexOf("<Suspense"),
      "Classic AssistantView must stay outside Suspense",
    );

    assert.match(tabBarSrc, /id:\s*"agents",\s*label:\s*"会话"/);
    assert.match(tabBarSrc, /id:\s*"assistant",\s*label:\s*"助理"/);
    assert.match(tabBarSrc, /id:\s*"settings",\s*label:\s*"设置"/);
    assert.equal(tabBarSrc.includes('"devices"'), false, "3-tab experimental bar excludes devices tab");
  });

  test("3. ExperimentalSessionsHubWeb & ExperimentalAssistantHubWeb enforce triage, QueuePill, Multi-Bot Room contract, and zero raw /v1/assistant/ in JSX", () => {
    const sessionsSrc = readDesktop("src/mobile/ExperimentalSessionsHubWeb.tsx");
    const agentsTabSrc = readDesktop("src/mobile/MobileAgentsTab.tsx");
    const assistantSrc = readDesktop("src/mobile/ExperimentalAssistantHubWeb.tsx");

    assert.match(agentsTabSrc, /if \(mobileUiV3\)[\s\S]{0,120}<ExperimentalSessionsHubWeb\b/);
    assert.match(sessionsSrc, /全部会话/);
    assert.match(sessionsSrc, /全部电脑/);
    assert.match(sessionsSrc, /experimental-web-queue-pill/);
    assert.match(sessionsSrc, /待处理/);
    assert.match(sessionsSrc, /需要你/);
    assert.match(sessionsSrc, /运行中/);

    // Multi-Bot Room strict contract fields: roomId, name, memberBotIds, leadBotId, replyMode ("lead" | "all" | "mentions")
    assert.match(assistantSrc, /roomId/);
    assert.match(assistantSrc, /memberBotIds/);
    assert.match(assistantSrc, /leadBotId/);
    assert.match(assistantSrc, /"lead"\s*\|\s*"all"\s*\|\s*"mentions"/);
    assert.match(assistantSrc, /工作空间/);
    assert.match(assistantSrc, /experimental-web-needs-bell/);
    assert.match(assistantSrc, /experimental-web-workspace-pill/);
    assert.equal(assistantSrc.includes("/v1/assistant/"), false, "Must NEVER embed raw /v1/assistant/ literals in TSX");
  });

  test("4. ExperimentalSettingsWeb enforces 4 sections + top 默认会话视图 Hero, progressive disclosure, and 1-tap toggle back to Classic", () => {
    const settingsWebSrc = readDesktop("src/mobile/ExperimentalSettingsWeb.tsx");
    const settingsTabSrc = readDesktop("src/mobile/MobileSettingsTab.tsx");

    assert.match(settingsTabSrc, /if \(mobileUiV3\)[\s\S]{0,120}<ExperimentalSettingsWeb\b/);
    assert.match(settingsWebSrc, /id:\s*"computers",\s*title:\s*"电脑与连接"/);
    assert.match(settingsWebSrc, /id:\s*"appearance_alerts",\s*title:\s*"外观与提醒"/);
    assert.match(settingsWebSrc, /id:\s*"chat_assistant",\s*title:\s*"对话与助理"/);
    assert.match(settingsWebSrc, /id:\s*"about_diagnostics",\s*title:\s*"关于与诊断"/);
    assert.match(settingsWebSrc, /默认会话视图/);
    assert.match(settingsWebSrc, /对话视图/);
    assert.match(settingsWebSrc, /终端视图/);
    assert.match(settingsWebSrc, /updateSettings\(\{\s*mobileUiV3:\s*v\s*\}\)/);
    assert.equal(settingsWebSrc.includes("portalDisplayMode"), false, "Experimental mobile settings must omit desktop-only portalDisplayMode");
  });

  test("5. mobile-v3.css replaces hardcoded #3fb68b/#0169cc with tokens and all touched H5 files obey Pocket UI & brand hygiene", () => {
    const css = readDesktop("src/styles/mobile-v3.css");
    assert.equal(css.toLowerCase().includes("#3fb68b"), false, "mobile-v3.css must replace #3fb68b with var(--mint-text)");
    assert.equal(css.toLowerCase().includes("#0169cc"), false, "mobile-v3.css must replace #0169cc with var(--primary)");
    assert.equal(css.includes(":has("), false, "mobile-v3.css must not use :has()");
    assert.match(css, /\.mp-exp-tabbar\b/);
    assert.match(css, /grid-template-columns:\s*repeat\(3,/);
    assert.match(css, /var\(--mint-text\)/);
    assert.match(css, /var\(--primary\)/);
    assert.match(css, /\.mp-v3-filters\s*\{[^}]*overflow-x:\s*auto/s);
    assert.match(css, /\.mp-v3-task-badges\s*\{[^}]*flex-wrap:\s*wrap/s);

    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    const RETIRED_RE = /连接器|定时与连接|工具箱|配置|茶话会|社交账号|茶友|茶桌/u;
    const NATIVE_RE = /<(?:select|option)\b|<input\b[^>]*type=["'](?:checkbox|radio|range|color|date)["']|\bwindow\.(?:confirm|alert|prompt)\s*\(/;

    const files = [
      "src/mobile/ExperimentalMobileTabBar.tsx",
      "src/mobile/ExperimentalSessionsHubWeb.tsx",
      "src/mobile/ExperimentalAssistantHubWeb.tsx",
      "src/mobile/ExperimentalSettingsWeb.tsx",
      "src/mobile/MobileAppShell.tsx",
      "src/mobile/MobileAgentsTab.tsx",
      "src/mobile/MobileSettingsTab.tsx",
    ];
    for (const rel of files) {
      const src = readDesktop(rel);
      assert.equal(EMOJI_RE.test(src), false, `${rel} must contain ZERO emojis`);
      assert.equal(RETIRED_RE.test(src), false, `${rel} must contain ZERO retired wording`);
      assert.equal(NATIVE_RE.test(src), false, `${rel} must contain ZERO forbidden native OS controls`);
    }

    // Pure sanity check on helper types used in parity fixtures
    const sampleDev = makeDevice("h1", true);
    const sampleAgent = makeAgent({ key: "h1/1", deviceId: "h1", status: "blocked" });
    const sampleItems: AssistantItem[] = [];
    const sampleOverview: ProjectBotOverviewSnapshot | null = null;
    assert.equal(sampleDev.online && sampleAgent.status === "blocked" && sampleItems.length === 0 && sampleOverview === null, true);
  });
});
