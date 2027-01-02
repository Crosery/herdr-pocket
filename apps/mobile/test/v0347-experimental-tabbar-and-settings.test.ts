import assert from "node:assert/strict";
import test from "node:test";
import {
  dragSlot, movePhoneTab, normalizePhoneOrder, PHONE_TABS, phoneSlots, PINNED_SLOTS, type PhoneTab,
} from "../src/lib/phoneNavigation.ts";
import { PHONE_GROUPS, SETTING_LABELS, type PhoneSetting } from "../src/lib/phoneSettings.ts";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, flattenStyle, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";

test("fixed 4-tab order conserves badges and always renders 会话/助理/设备/设置 with zero more slot", () => {
  const runs = 200;
  let seed = 347; // reproducible sequence for this version's phone navigation contract
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  assert.deepEqual(PHONE_TABS, ["agents", "assistant", "devices", "settings"]);
  assert.equal(PINNED_SLOTS, 4);
  assert.deepEqual(normalizePhoneOrder(["settings", "agents", "agents", null, "missing"]), PHONE_TABS);
  assert.deepEqual(movePhoneTab(PHONE_TABS, 0, 2), PHONE_TABS);
  assert.equal(dragSlot(1, 3, 1, PHONE_TABS.length), 1);

  for (let run = 0; run < runs; run++) {
    const counts = { agents: random(runs), assistant: random(runs) };
    const active = PHONE_TABS[random(PHONE_TABS.length)]!;
    const slots = phoneSlots(PHONE_TABS, active, counts);
    assert.equal(slots.length, PINNED_SLOTS);
    assert.deepEqual(slots.map((slot) => slot.id), [...PHONE_TABS]);
    assert.equal(slots.reduce((sum, slot) => sum + slot.badge, 0), counts.agents + counts.assistant);
    assert.equal(slots.filter((slot) => slot.active).length, 1);
    assert.equal(slots.find((slot) => slot.active)?.id, active);
    assert.equal(slots.find((slot) => slot.id === "devices")?.badge, 0);
    assert.equal(slots.find((slot) => slot.id === "settings")?.badge, 0);
  }
});

const host = createInteractiveReactHost();
const settings = {
  phoneTabOrder: [...PHONE_TABS] as PhoneTab[], defaultAgentMode: "chat",
  set: (patch: object) => Object.assign(settings, patch),
};
const runtime = {
  settings, keyboard: false, events: [] as string[],
  live: {
    agents: { computer: [{ key: "computer/demo", deviceId: "computer", status: "blocked" }] },
    devices: { computer: { online: true } },
  },
};
Object.assign(globalThis, { __navHost: host, __nav: runtime });
installMobileTsxHooks({
  namespace: "phone-nav-settings", transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource("__navHost"), "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `export const View="View",Text="Text",ScrollView="ScrollView",Pressable="Pressable",
      StyleSheet={create:x=>x,flatten:x=>x,hairlineWidth:0.5};`,
    "react-native-paper": 'export const Text="Text";',
    "react-native-reanimated": `export const useSharedValue=value=>({value}),useAnimatedStyle=fn=>({...fn(),fromMotion:true}),
      Easing={bezier:()=>()=>{},out:x=>x,cubic:x=>x,ease:x=>x,linear:x=>x};
      export default {View:"MotionView"};`,
    "react-native-safe-area-context": "export const useSafeAreaInsets=()=>({top:0,bottom:24,left:0,right:0});",
    "expo-router": "export const router={navigate:path=>globalThis.__nav.events.push(path),push:route=>globalThis.__nav.events.push(route.params.key)};",
    "@expo/vector-icons": 'export const MaterialCommunityIcons="Icon";',
    "../icons": 'export const CuteIcon="Icon";',
    "../ui": 'export const SectionHeader="SectionHeader";',
    "../pocket": `
      import {createElement as h} from "react";
      export const PocketSheet=p=>h("Sheet",p,p.headerRight,p.children,p.footer);
      export const PocketSegmented=p=>h("Segment",p,p.segments.map(item=>
        h("Pressable",{onPress:()=>p.onChange(item.value)},item.label)));
    `,
    "../../lib/store": `
      export const useSettings=f=>f(globalThis.__nav.settings),useLive=f=>f(globalThis.__nav.live);
      export const allAgents=agents=>Object.values(agents).flat();
    `,
    "../../lib/useKeyboardState": "export const useKeyboardState=()=>({keyboardOpen:globalThis.__nav.keyboard});",
    "../../lib/assistant": "export const useAssistant=f=>f({items:[],unread:3});",
    "../../lib/mobileProjectBotClient": "export const useMobileProjectBots=f=>f({overview:null});",
    "../../lib/mobileBotCollaborationClient": `
      export const buildLocalNeedsYouFallback=()=>({items:[]}),computeNeedsYouBadgeCount=()=>0,loadMobileNeedsYou=async()=>{};
      export const useMobileBotCollaboration=f=>f({needsYou:{total:2,items:[
        {source:"agent_blocked",id:"agent:computer/demo",agentKey:"computer/demo"},
        {source:"schedule",id:"schedule:routine",deviceId:"computer"}
      ]}});
    `,
    "../theme/theme": "export const usePalette=()=>({dark:globalThis.__navHost.isDark(),divider:'line',surface:'#fff',ink:'#111'});",
    "../theme/tokens": "export const fonts={},radius={},space={lg:16};",
    "../../theme/theme": "export const usePalette=()=>({dark:globalThis.__navHost.isDark(),divider:'line',surface:'#fff',ink:'#111'});",
    "../../theme/tokens": "export const fonts={},radius={},space={lg:16};",
    "../../theme/pocketMotion": "export const useReducedMotionFlag=()=>true,triggerCommitHaptic=()=>{};",
  },
});

const { ExperimentalTabBar } = await import("../src/components/experimental/ExperimentalTabBar.tsx");
const { ExperimentalSettingsView } = await import("../src/components/experimental/ExperimentalSettingsView.tsx");
const render = (component: unknown, props: Record<string, unknown>) =>
  host.render(component as (props: Record<string, unknown>) => unknown, props);
function byId(tree: RenderedNode[], id: string) {
  const node = findNodes(tree, n => n.props.testID === id)[0];
  assert.ok(node, id);
  return node;
}
function press(node: RenderedNode) {
  assert.equal(typeof node.props.onPress, "function");
  (node.props.onPress as () => void)();
}

test("docked 4-tab bar renders 会话/助理/设备/设置, stays visible on Settings tab, and dispatches navigation cleanly", () => {
  for (const dark of [false, true]) {
    host.reset();
    host.setDark(dark);
    runtime.events.length = 0;
    const routes = ["agents", "index", "devices", "settings"].map(name => ({ key: name, name }));
    const props = {
      state: { index: 0, routes },
      descriptors: Object.fromEntries(routes.map(({ name }) => [name, { options: {} }])),
      emitter: { emit: () => ({ defaultPrevented: false }) },
      navigateToTab: (key: string) => runtime.events.push(key),
    };
    const draw = () => render(ExperimentalTabBar, props);
    const tree = draw();
    const style = flattenStyle(byId(tree, "experimental-tab-bar").props.style);
    const pillStyle = flattenStyle(byId(tree, "experimental-tab-pill").props.style);
    assert.equal(style.width, "100%");
    assert.equal(style.backgroundColor, "transparent");
    assert.equal(style.paddingBottom, 24);
    assert.equal(pillStyle.borderRadius, 999);
    assert.equal(pillStyle.width, "100%");
    assert.equal(findNodes(tree, n => n.tag === "Icon" && n.props.size === 22).length, PINNED_SLOTS);
    assert.doesNotMatch(collectText(tree), /更多|\p{Extended_Pictographic}/u);
    assert.match(collectText(tree), /会话.*助理.*设备.*设置/);
    assert.equal(collectText([byId(tree, "experimental-tab-badge-agents")]), "1");
    assert.equal(findNodes(tree, n => n.props.testID === "experimental-tab-more").length, 0);

    press(byId(tree, "experimental-tab-settings"));
    assert.deepEqual(runtime.events, ["settings"]);

    // Tab bar remains docked and visible on Tab 4 (Settings)
    const settingsTree = render(ExperimentalTabBar, { ...props, state: { index: routes.length - 1, routes } });
    assert.equal(findNodes(settingsTree, n => n.props.testID === "experimental-tab-bar").length, 1);
  }
});

test("one hero + three inset groups (7 rows): every visible destination is actionable, unsupported options disappear", () => {
  for (const dark of [false, true]) {
    host.reset();
    host.setDark(dark);
    const visited: string[] = [];
    const props = {
      mode: "chat", onMode: (mode: string) => visited.push(mode),
      onBack: () => visited.push("back"), onOpen: (id: string) => visited.push(id),
      values: { ...SETTING_LABELS, alerts: undefined },
    };
    const tree = render(ExperimentalSettingsView, props);
    assert.doesNotMatch(collectText(tree), /\p{Extended_Pictographic}/u);
    assert.equal(findNodes(tree, n => n.tag === "Segment").length, 1);
    assert.deepEqual(
      findNodes(tree, n => n.tag === "SectionHeader").map(n => n.props.title),
      ["常用", "工具", "系统"],
    );
    const segments = findNodes([byId(tree, "phone-settings-default")], n => n.tag === "Pressable");
    assert.deepEqual(segments.map(n => collectText([n])), ["对话 UI", "终端 TUI"]);
    press(segments[1]!);
    assert.equal(findNodes(tree, n => n.props.testID === "phone-setting-alerts").length, 0);
    const visible = PHONE_GROUPS.flatMap(group => [...group.rows] as PhoneSetting[]).filter(id => id !== "alerts");
    assert.equal(visible.length, 6);
    for (const id of visible) {
      const row = byId(tree, `phone-setting-${id}`);
      const icons = findNodes([row], n => n.tag === "Icon");
      assert.equal(icons.at(-1)?.props.name, "chevron-right");
      press(row);
    }
    press(byId(tree, "phone-settings-back"));
    assert.deepEqual(visited, ["terminal", ...visible, "back"]);
  }
});
