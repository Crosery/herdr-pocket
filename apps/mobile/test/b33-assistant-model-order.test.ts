import assert from "node:assert/strict";
import test from "node:test";
import type { ModelRef, ProviderView } from "@herdr-pocket/protocol";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource,
  createVirtualReactHostSource, findNodes, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const provider = (id: string): ProviderView => ({
  id, label: "团队服务", protocol: "openai", baseUrl: "https://pocket.example.com",
  auth: "none", key: { set: false, from: null, hint: null }, from: "server",
});
const model = "项目统一模型-长名称-支持多语言-聊天与总结";
const primary: ModelRef = { provider: "east", model, effort: "low" };
const standby: ModelRef = { provider: "west", model, effort: "high" };
const state = {
  config: {
    rev: 1, executionMode: "model", autoFailover: true,
    models: [primary, standby], providers: [provider("east"), provider("west")], warnings: [],
  },
  tests: {} as Record<string, unknown>,
  fail: false, probes: [] as ModelRef[], routes: [] as unknown[],
};
Object.assign(globalThis, { __modelOrderHost: host, __modelOrderState: state });
const tags = (...names: string[]) => names.map(name => `export const ${name}="${name}";`).join("\n");
installMobileTsxHooks({
  namespace: "assistant-model-order",
  transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource("__modelOrderHost"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": tags("Pressable", "ScrollView", "View", "TextInput"),
    "react-native-paper": tags("Text"),
    "expo-router": 'export const Stack = { Screen: "Screen" };',
    "@expo/vector-icons": tags("MaterialCommunityIcons"),
    "../../lib/routerReadiness": 'export const mobileRouter={push:path=>globalThis.__modelOrderState.routes.push(path)};',
    "../../components/pocket": tags("PocketButton", "PocketSpinner", "RowAction"),
    "../../components/ui": tags("HarnessAvatar", "PageBackground") + `
      import {createElement} from "react";
      export function SectionHeader({title,right}) { return createElement("Header", {}, title, right); }
    `,
    "../../components/rows": tags("Row", "RowDivider", "Toggle"),
    "../../components/configParts": tags("ConfigSnackbar", "ConfirmDialog", "LoadState", "Note", "WarningCard"),
    "../../components/ModelBrandIcon": tags("ModelBrandIcon"),
    "../../components/AddModelSheet": tags("AddModelSheet"),
    "../../components/MobileModelsHarnessGrid": tags("MobileModelsHarnessGrid"),
    "../../components/MobileConfigKeyboardFrame": tags("MobileConfigKeyboardFrame") +
      'export const CONFIG_SCROLL_FRAME_STYLE={flex:1}, useConfigScrollBottomPad=()=>0;',
    "../../lib/mobileAssistantOnboarding": 'export const mergeMobileAcpHarnesses=items=>items;',
    "../../lib/useMobileAcpCatalog": 'export const useMobileAcpCatalog=()=>({acpHarnesses:[], acpLiveModels:[], canSelectAcp:()=>true});',
    "../../lib/format": 'export const relTime=()=>"刚刚";',
    "../../theme/theme": "export const usePalette=()=>({dark:globalThis.__modelOrderHost.isDark()});",
    "../../theme/tokens": "export const fonts={},radius={},space={},statusColors=()=>({});",
    "../../lib/assistantConfig": `
      const state = globalThis.__modelOrderState;
      export const useAssistantConfig = selector => selector(state), useConfigWatch = () => {}, loadConfig = () => {};
      export const PROTOCOL_LABEL = {openai:"兼容接口"}, providerName=(p,id)=>p?.label || id || p?.id;
      export const modelKey = m => m.provider+":"+m.model;
      export const changeConfig = async patch => {
        if (state.fail) throw new Error("保存失败：连接中断");
        state.config = {...state.config, ...patch, rev: state.config.rev + 1};
        return state.config;
      };
      export const testModel = async m => {
        state.probes.push(m);
        state.tests[modelKey(m)] = m.provider==="west" ? {ok:false,error:"HTTP 429"} : {ok:true,firstMs:500};
      };
    `,
  },
});
const { default: Models } = await import("../src/app/assistant-config/models.tsx");
function render() {
  const tree = host.render(Models);
  host.flushEffects();
  return tree;
}
function one(tag: string, match: (node: RenderedNode) => boolean = () => true) {
  const nodes = findNodes(render(), n => n.tag === tag && match(n));
  assert.equal(nodes.length, 1, tag);
  return nodes[0]!.props;
}
async function tap(label: string) {
  const control = one("PocketButton", n => collectText(n.children) === label);
  assert.ok(!control.disabled);
  await (control.onPress as () => unknown)();
}
function reset() {
  host.reset();
  state.config = { ...state.config, models: [primary, standby], providers: [provider("east"), provider("west")], autoFailover: true };
  state.fail = false;
  state.tests = {};
  state.probes = [];
  state.routes = [];
}

test("助理默认模型：同名服务商可辨，提升备用保留思考深度，撤销恢复原顺序", async () => {
  for (const dark of [false, true]) {
    reset();
    host.setDark(dark);
    const initial = collectText(render());
    for (const text of [model, "east · 团队服务", "west · 团队服务", "备用 1"]) assert.ok(initial.includes(text));
    await tap("设为主模型");
    assert.deepEqual(state.config.models, [standby, primary]);
    await tap("撤销");
    assert.deepEqual(state.config.models, [primary, standby]);
    const toggle = one("Toggle", n => n.props.label === "自动回退");
    (toggle.onChange as (enabled: boolean) => void)(false);
    await Promise.resolve();
    assert.equal(state.config.autoFailover, false);
    assert.deepEqual(state.config.models, [primary, standby]);
  }
});

test("测速与保存出错互不覆盖：结果按服务商归属，写入失败不改变主模型", async () => {
  reset();
  await tap("全部测速");
  assert.deepEqual(state.probes, [primary, standby]);
  const results = collectText(render());
  assert.ok(results.includes("首字") && results.includes("HTTP 429"));
  state.fail = true;
  await tap("设为主模型");
  assert.ok(collectText(render()).includes("保存失败：连接中断"));
  const close = one("RowAction", n => n.props.a11y === "关闭保存提示");
  (close.onPress as () => void)();
  assert.ok(!collectText(render()).includes("保存失败：连接中断"));
  assert.ok(collectText(render()).includes("HTTP 429"));
  assert.deepEqual(state.config.models, [primary, standby]);
});

test("空列表先加服务商，再加模型；取消选择不写入", async () => {
  reset();
  state.config.models = [];
  state.config.providers = [];
  await tap("添加服务商");
  assert.deepEqual(state.routes, ["/assistant-config/provider"]);
  state.config.providers = [provider("east"), provider("west")];
  await tap("添加模型");
  const sheet = one("AddModelSheet");
  const choices = (sheet.config as {providers: ProviderView[]}).providers;
  assert.deepEqual(choices.map(p => p.label), ["east · 团队服务", "west · 团队服务"]);
  (sheet.onDismiss as () => void)();
  assert.equal(findNodes(render(), n => n.tag === "AddModelSheet").length, 0);
  assert.deepEqual(state.config.models, []);
});

test("保存反馈在列表外占位，可关闭；其他设备更新版本后不能撤销覆盖", async () => {
  reset();
  await tap("设为主模型");
  const frame = findNodes(render(), n => n.tag === "MobileConfigKeyboardFrame")[0]!;
  const sections = findNodes(frame.children, n => n.tag === "ScrollView");
  const feedback = sections.find(n => n.props.testID === "assistant-model-feedback");
  assert.ok(feedback && collectText(feedback.children).includes("主模型已换为"));
  const settings = sections.find(n => collectText(n.children).includes("设为主模型"));
  assert.ok(settings && !collectText(settings.children).includes("撤销"));
  assert.ok(collectText(feedback!.children).includes("撤销"));
  state.config = { ...state.config, rev: state.config.rev + 1 };
  assert.ok(!collectText(render()).includes("撤销"));
  const close = one("RowAction", n => n.props.a11y === "关闭保存提示");
  (close.onPress as () => void)();
  assert.equal(findNodes(render(), n => n.props.testID === "assistant-model-feedback").length, 0);
  assert.deepEqual(state.config.models, [standby, primary]);
});
