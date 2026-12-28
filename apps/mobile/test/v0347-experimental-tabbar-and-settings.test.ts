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

test("seeded reorder permutations conserve visible + hidden counts and always exclude settings", () => {
  const runs = 1_000;
  let seed = 347; // reproducible sequence for this version's phone navigation contract
  const random = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  let order = normalizePhoneOrder(["settings", "agents", "agents", null, "missing"]);
  assert.deepEqual(order, PHONE_TABS);
  for (let run = 0; run < runs; run++) {
    const from = random(order.length), to = dragSlot(from, random(9) - 4, 1, order.length);
    const before = [...order];
    order = movePhoneTab(order, from, to);
    assert.equal(order[to], before[from]);
    assert.deepEqual(new Set(order), new Set(PHONE_TABS));
    assert.deepEqual(normalizePhoneOrder(order), order);
    const counts = { agents: random(runs), assistant: random(runs) };
    const active = PHONE_TABS[random(order.length)]!;
    const slots = phoneSlots(order, active, counts);
    assert.equal(slots.length, PINNED_SLOTS + 1);
    assert.equal(slots.at(-1)?.id, "more");
    assert.equal(slots.reduce((sum, slot) => sum + slot.badge, 0), counts.agents + counts.assistant);
    assert.equal(slots.filter(slot => slot.active).length, 1);
    assert.equal(slots.find(slot => slot.active)?.id, order.indexOf(active) < PINNED_SLOTS ? active : "more");
    assert.equal(slots.find(slot => slot.id === "calendar")?.badge ?? 0, 0);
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
    "react-native-reanimated": `export const useSharedValue=value=>({value}),useAnimatedStyle=fn=>({...fn(),fromMotion:true});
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
    "../../theme/theme": "export const usePalette=()=>({dark:globalThis.__navHost.isDark(),divider:'line'});",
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

test("a handoff rechecks its captured session on press without following subsequent broadcasts", () => {
  host.reset();
  runtime.events.length = 0;
  const listing = new Set(["computer/demo", "computer/other"]);
  let focus = "computer/demo";
  const draw = () => render(ExperimentalTabBar, {
    state: { index: 0, routes: [{ name: "index", key: "index" }] },
    descriptors: { index: { options: {} } },
    getHandoffKey: (snapshot = focus) => listing.has(snapshot) ? snapshot : null,
  });
  press(byId(draw(), "experimental-tab-more"));
  listing.delete(focus);
  focus = "computer/other";
  press(byId(draw(), "phone-handoff"));
  assert.deepEqual([...runtime.events], []);
  press(byId(draw(), "experimental-tab-more"));
  focus = "computer/demo";
  press(byId(draw(), "phone-handoff"));
  assert.deepEqual(runtime.events, ["computer/other"]);
});

test("docked bar, live drawer, cancel/commit/reset and settings dispatch use the real native components", () => {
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
      getHandoffKey: () => null,
    };
    const draw = () => render(ExperimentalTabBar, props);
    const tree = draw();
    const style = flattenStyle(byId(tree, "experimental-tab-bar").props.style);
    assert.equal(style.width, "100%");
    assert.equal(style.borderTopWidth, 0.5);
    assert.equal(style.paddingBottom, 24);
    assert.equal(style.borderRadius, undefined);
    assert.equal(findNodes(tree, n => n.tag === "Icon" && n.props.size === 24).length, PINNED_SLOTS + 1);
    assert.doesNotMatch(collectText(tree), /设置|\p{Extended_Pictographic}/u);
    assert.equal(collectText([byId(tree, "experimental-tab-badge-agents")]), "1");
    press(byId(tree, "experimental-tab-more"));
    const drag = byId(draw(), "phone-drag-agents");
    const event = (name: string, pageY: number) =>
      (drag.props[name] as (event: object) => void)({ nativeEvent: { pageY } });
    const bottom = Number.MAX_SAFE_INTEGER;
    event("onResponderGrant", 0);
    event("onResponderMove", bottom);
    assert.equal(collectText([byId(draw(), "phone-preview-badge-more")]), "1");
    assert.deepEqual(settings.phoneTabOrder, PHONE_TABS, "preview must not persist before release");
    event("onResponderTerminate", bottom);
    assert.deepEqual(settings.phoneTabOrder, PHONE_TABS);
    event("onResponderGrant", 0);
    event("onResponderMove", bottom);
    event("onResponderRelease", bottom);
    assert.equal(settings.phoneTabOrder.at(-1), "agents");
    const settled = draw();
    assert.equal(collectText([byId(settled, "experimental-tab-badge-more")]), "1");
    // Android retains the previous native transform if an animated style is simply detached.
    const rows = findNodes(settled, n => n.tag === "MotionView" && !!flattenStyle(n.props.style).transform);
    assert.equal(rows.length, PHONE_TABS.length);
    for (const row of rows) {
      const style = flattenStyle(row.props.style);
      assert.equal(style.fromMotion, true, "the same animated style must own the row for its lifetime");
      assert.deepEqual(style.transform, [{ translateY: 0 }]);
    }
    press(byId(draw(), "phone-order-reset"));
    assert.deepEqual(settings.phoneTabOrder, PHONE_TABS);
    press(byId(draw(), "phone-more-settings"));
    assert.deepEqual(runtime.events, ["settings"]);
    assert.deepEqual(render(ExperimentalTabBar, { ...props, state: { index: routes.length - 1, routes } }), []);
  }
});

test("one hero + four inset groups: every visible destination is actionable, unsupported options disappear", () => {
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
    assert.deepEqual(findNodes(tree, n => n.tag === "SectionHeader").map(n => n.props.title),
      ["电脑与连接", "体验与感知", "工作区", "帮助与关于"]);
    const segments = findNodes([byId(tree, "phone-settings-default")], n => n.tag === "Pressable");
    assert.deepEqual(segments.map(n => collectText([n])), ["对话 UI", "终端 TUI"]);
    press(segments[1]!);
    assert.equal(findNodes(tree, n => n.props.testID === "phone-setting-alerts").length, 0);
    const visible = PHONE_GROUPS.flatMap(group => [...group.rows] as PhoneSetting[]).filter(id => id !== "alerts");
    for (const id of visible) {
      const row = byId(tree, `phone-setting-${id}`);
      const icons = findNodes([row], n => n.tag === "Icon");
      assert.equal(icons.at(-1)?.props.name, id === "support" ? "arrow-top-right" : "chevron-right");
      press(row);
    }
    press(byId(tree, "phone-settings-back"));
    assert.deepEqual(visited, ["terminal", ...visible, "back"]);
  }
});
