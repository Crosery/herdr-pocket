import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import {
  collectText, createDesktopInteractiveHost, createVirtualDesktopJsxRuntimeSource,
  createVirtualDesktopReactSource, createVirtualDesktopUiStubs, findNodes, installDesktopTsxHooks,
} from "./_t077InteractiveTsxHelper.mjs";

const key = "__pocketExperimentalSettingsHost";
const host = createDesktopInteractiveHost();
(globalThis as Record<string, unknown>)[key] = host;
const ui = createVirtualDesktopUiStubs();
installDesktopTsxHooks({
  namespace: "experimental-settings",
  stubs: {
    react: createVirtualDesktopReactSource(key) + `export * from ${JSON.stringify(import.meta.resolve("react"))};`,
    "react/jsx-runtime": createVirtualDesktopJsxRuntimeSource(),
    ...ui,
    "react-dom": ui["react-dom"] + "export const flushSync = fn => fn();",
  },
});
after(() => { delete (globalThis as Record<string, unknown>)[key]; });

const { parseClientConfig } = await import("@herdr-pocket/protocol");
const { settingsStore } = await import("../src/lib/store.ts");
const { DEMO_URL, mockApi } = await import("../src/lib/mock.ts");
const { assistantStore } = await import("../src/lib/assistant.ts");
const { assistantAvatarStore } = await import("../src/lib/assistantAvatarStore.ts");
const { clientConfigStore } = await import("../src/lib/config.ts");
const { ExperimentalPane } = await import("../src/views/settings/ExperimentalPane.tsx");
const { LookGraduatedControls } = await import("../src/views/settings/LookGraduatedControls.tsx");
const { MachinesGraduatedSection } = await import("../src/views/settings/MachinesGraduatedSection.tsx");
const { PluginsPane } = await import("../src/views/settings/PluginsPane.tsx");
const { buildSettingsNavGroups, filterSettingsNavGroups } = await import("../src/views/settings/settingsGroups.ts");

const initialSettings = settingsStore.get();
const initialAssistant = assistantStore.get();
const initialAvatar = assistantAvatarStore.get();
const initialConfig = clientConfigStore.get();
const demo = mockApi.assistantSettings();
afterEach(() => {
  host.reset();
  mockApi.saveAssistantSettings({ teaHouseEnabled: demo.teaHouseEnabled, liveAvatarDiyEnabled: demo.liveAvatarDiyEnabled });
  clientConfigStore.set(initialConfig);
  assistantAvatarStore.set(initialAvatar);
  assistantStore.set(initialAssistant);
  settingsStore.set(initialSettings);
});

function seed() {
  settingsStore.set({ server: DEMO_URL });
  mockApi.saveAssistantSettings({ teaHouseEnabled: false, liveAvatarDiyEnabled: false });
  // A saved profile with each graduated preference opposite to its default.
  const { config, problems } = parseClientConfig({
    experimental: { chatTurnRail: false, spaceGroups: false, hrpAutoCollab: false, swarmHiveView: false, dshTuiAdapter: false },
    plugins: { aiBrowser: true, computerUse: true },
  });
  assert.deepEqual(problems, []);
  clientConfigStore.set({ loaded: true, config });
  return structuredClone(config);
}

function control(tree: unknown[], id: string) {
  const matches = findNodes(tree, node => node.props["data-testid"] === id);
  assert.equal(matches.length, 1, id);
  return matches[0].props;
}

for (const mobileLayout of [false, true]) {
  test(`实验页只保留工坊和伙伴，来回开关不改已保存的正式设置（${mobileLayout ? "手机布局" : "桌面布局"}）`, async () => {
    const original = seed();
    const render = () => host.render(ExperimentalPane, { mobileLayout });
    render();
    host.flushEffects();
    const tree = render();
    const avatar = "exp-live-avatar-diy-switch";
    const partner = "exp-tea-house-switch";
    const retired = ["exp-graduated-fold", "exp-ai-browser-switch", "exp-chat-turn-rail-switch",
      "exp-opencu-switch", "exp-space-groups-switch", "exp-hrp-auto-collab-switch", "exp-swarm-hive-switch", "exp-dsh-tui-switch"];
    assert.deepEqual(findNodes(tree, n => retired.includes(n.props["data-testid"])), []);
    assert.doesNotMatch(collectText(tree), /已转正的内置能力|已迁至正式设置|兼容开关/);
    for (const enabled of [true, false]) {
      for (const id of [avatar, partner]) {
        const button = control(render(), id);
        assert.equal(button.role, "switch");
        assert.equal(button["aria-checked"], !enabled);
        assert.ok(!button.disabled);
        await button.onClick();
        assert.equal(control(render(), id)["aria-checked"], enabled);
        assert.deepEqual(clientConfigStore.get().config, original);
      }
      assert.equal(assistantAvatarStore.get().liveAvatarDiyEnabled, enabled);
      const studio = findNodes(render(), node => node.props["data-testid"] === "exp-open-avatar-studio");
      assert.equal(studio.length, enabled ? 1 : 0);
      if (enabled) assert.equal(typeof studio[0].props.onClick, "function");
      assert.equal(assistantStore.get().settings.teaHouseEnabled, enabled);
    }
  });
}

test("正式设置仍按原偏好呈现五项开关及两项已安装扩展", () => {
  seed();
  const look = host.render(LookGraduatedControls);
  for (const id of ["look-chat-turn-rail-switch", "look-space-groups-switch"]) {
    assert.equal(control(look, id)["aria-checked"], false);
  }
  host.reset();
  const machines = host.render(MachinesGraduatedSection);
  for (const id of ["machines-hrp-auto-collab-switch", "machines-swarm-hive-switch", "machines-dsh-tui-switch"]) {
    assert.equal(control(machines, id)["aria-checked"], false);
  }
  host.reset();
  const installed = host.render(PluginsPane, { initialTab: "installed" });
  for (const id of ["sdk-plugin-card-browser", "ext-plugin-card-computer-use"]) {
    assert.match(control(installed, id).className, /\bis-installed\b/);
  }
});

test("从设置搜索定位正式功能不再误入实验页，两个实验入口仍可搜到", () => {
  const groups = buildSettingsNavGroups("macos");
  const routes = {
    look: ["轮次刻度", "空间组合", "space group"],
    machines: ["Atma", "hrp", "跨会话协作", "skill", "蜂群", "swarm", "dsh-tui"],
    plugins: ["AI 浏览器", "OpenCU", "跨端桌面操控"],
    experimental: ["动态形象工坊", "伙伴"],
  };
  for (const [id, terms] of Object.entries(routes)) {
    for (const term of terms) {
      const hits = filterSettingsNavGroups(groups, term).flatMap(group => group.items.map(item => item.id));
      assert.ok(hits.includes(id), term);
      assert.equal(hits.includes("experimental"), id === "experimental", term);
    }
  }
});
