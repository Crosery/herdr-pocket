import assert from "node:assert/strict";
import test from "node:test";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, installMobileTsxHooks, type RenderedNode,
} from "./_tsxRenderHelper.mjs";
import { createHeroScroll, PORTRAIT } from "../src/lib/phoneHeroScroll.ts";

const host = createInteractiveReactHost();
const key = "__phoneIdentityTest";
const original = "你是 {{name}}，保留这行。";
const state = {
  reduced: false, effects: [] as string[], patches: [] as unknown[],
  settings: { companionId: "sheep", assistantCustomName: "小羊" },
  config: { name: "小羊", executionMode: "model", models: [], providers: [], voice: { provider: null } },
  prompts: [{ id: "base", text: original, defaultText: original, title: "基础原文", edited: false }],
  memories: [{ id: "first", fact: "喜欢安静" }],
};
Object.assign(globalThis, { [key]: host, [key + "State"]: state });
const env = "const env=globalThis." + key + "State;";
installMobileTsxHooks({
  namespace: "phone-identity-interaction", transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource(key),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      export const View="View", Modal="Modal", Pressable="Pressable", ScrollView="ScrollView",
        AppState={currentState:"active",addEventListener:()=>({remove(){}})}, Keyboard={dismiss(){}},
        StyleSheet={create:x=>x,absoluteFill:{},hairlineWidth:1}, useWindowDimensions=()=>({width:390,height:844}),
        PanResponder={create:panHandlers=>({panHandlers})};`,
    "react-native-safe-area-context": "export const useSafeAreaInsets=()=>({top:0,bottom:0,left:0,right:0});",
    "react-native-paper": 'export const Text="Text",IconButton="IconButton";',
    "@expo/vector-icons": 'export const MaterialCommunityIcons="Icon";',
    "react-native-reanimated": env + `
      import {useRef} from "react";
      export default {View:"Animated"};
      export const useReducedMotion=()=>env.reduced,cancelAnimation=()=>{},useAnimatedStyle=f=>f(),
        useSharedValue=value=>{const ref=useRef(value);return {get:()=>ref.current,set:v=>ref.current=v}},
        withTiming=x=>x,withRepeat=x=>{env.effects.push("breathe");return x;},
        withSpring=(x,options,cb)=>{env.effects.push("spring:"+x);cb?.(true);return x;};`,
    "react-native-worklets": "export const scheduleOnRN=f=>f();",
    "expo-haptics": env + `
      export const ImpactFeedbackStyle={Light:"light"}, NotificationFeedbackType={Success:"success"},
        selectionAsync=async()=>env.effects.push("select"), impactAsync=async()=>env.effects.push("tap"),
        notificationAsync=async()=>env.effects.push("saved");`,
    "../../theme/theme": "export const usePalette=()=>({});",
    "../../theme/tokens": "export const space={sm:8,md:12,lg:16},motion={},radius={},fonts={};",
    "../../theme/pocketMotion": env + `
      export const POCKET_SPRING={snappy:{},press:{}},useReducedMotionFlag=()=>env.reduced,
        triggerCommitHaptic=()=>env.effects.push("commit");`,
    "../PocketKeyboardAvoidingView": 'export const PocketKeyboardAvoidingView="Keyboard";',
    "../rows": 'export const Toggle="Toggle";',
    "../pocket": 'export const PocketButton="Button",PocketInput="Input",PocketSegmented="Segmented";',
    "../MobileLivingCompanion": 'export const MobileLivingCompanion="Portrait";',
    "../../lib/mobileCompanion": `
      export const MOBILE_COMPANION_CHARACTERS=[{id:"sheep",tagline:"小羊"},{id:"cat",tagline:"黑猫"}],
        resolveMobileCompanionCharacter=id=>MOBILE_COMPANION_CHARACTERS.find(c=>c.id===id);`,
    "../../lib/assistant": env + `
      export const pushGlobalAppearanceSettings=async(patch,opts)=>env.patches.push({patch,opts});`,
    "../../lib/store": env + `
      export const useSettings=Object.assign(fn=>fn(env.settings),{
        subscribe:()=>{},getState:()=>({set:patch=>Object.assign(env.settings,patch)})});
      export const useLive=fn=>fn({devices:{}});`,
    "../../lib/useMobileAcpCatalog": `export const useMobileAcpCatalog=()=>({acpHarnesses:[],acpLiveModels:[]});`,
    "../../lib/assistantConfig": env + `
      export const useConfigWatch=()=>{},useAssistantConfig=Object.assign(f=>f(env),{getState:()=>env}),
        changeConfig=async patch=>{env.patches.push(patch);Object.assign(env.config,patch)},
        loadConfig=async()=>{},loadPrompts=async()=>{},loadMemories=async()=>{},loadVoices=async()=>({voices:[]}),
        savePrompt=async(id,text)=>{env.prompts.find(p=>p.id===id).text=text},
        resetPrompt=async()=>{env.prompts[0].text=env.prompts[0].defaultText},
        createMemory=async input=>env.patches.push(input),
        updateMemory=async(id,patch)=>env.patches.push({id,patch}),
        deleteMemory=async id=>env.patches.push({id});`,
  },
});
const { PhoneAssistantHero } = await import("../src/components/experimental/PhoneAssistantHero.tsx");
const { usePhoneProfile } = await import("../src/components/experimental/PhoneIdentityFields.tsx");
const { PhoneProfileEditor } = await import("../src/components/experimental/PhoneProfileEditor.tsx");
const { PhoneProfileSections } = await import("../src/components/experimental/PhoneProfileSections.tsx");

type Tree = RenderedNode[];
function unique(tree: Tree, predicate: (node: RenderedNode) => boolean) {
  const matches = findNodes(tree, predicate);
  assert.equal(matches.length, 1);
  return matches[0]!;
}
const id = (tree: Tree, value: string) => unique(tree, e => e.props.testID === value);
const label = (tree: Tree, value: string) => unique(tree, e => e.props.accessibilityLabel === value);
const button = (tree: Tree, value: string) => unique(tree, e => e.tag === "Button" && collectText(e.children) === value);
function fire(node: RenderedNode, handler = "onPress", ...args: unknown[]) {
  assert.ok(!node.props.disabled && typeof node.props[handler] === "function");
  return (node.props[handler] as (...values: unknown[]) => unknown)(...args);
}

function enter(reduced: boolean) {
  host.reset();
  state.reduced = reduced;
  state.effects = [];
  const props = {
    name: "小羊", status: "在线", workspace: "工作空间", active: true, compact: false,
    renderCompanion: (size: number) => String(size), scroll: createHeroScroll(),
  };
  const render = () => {
    const tree = host.render(PhoneAssistantHero, props);
    host.flushEffects();
    return tree;
  };
  const measure = (node: RenderedNode, size: number) => {
    (node.props.ref as { current: unknown }).current = {
      measureInWindow: (callback: (...args: number[]) => void) => callback(0, 0, size, size),
    };
  };
  const hero = id(render(), "assistant-hero");
  assert.equal(collectText(hero.children), String(PORTRAIT));
  measure(hero, PORTRAIT);
  fire(hero);
  const modal = render();
  const destination = unique(modal, n => Boolean(n.props.onLayout && n.props.ref));
  const size = (destination.props.style as { width: number }).width;
  assert.ok(size > PORTRAIT);
  measure(destination, size);
  fire(destination, "onLayout");
  return { render, size };
}

test("Android grab claims touch-down, ignores sideways/short movement, dismisses vertically and honors reduced motion", () => {
  for (const reduced of [false, true]) {
    const { render, size } = enter(reduced);
    const drag = id(render(), "identity-drag");
    assert.equal(fire(drag, "onStartShouldSetPanResponder"), true);
    assert.equal(fire(drag, "onPanResponderTerminationRequest"), false);
    for (const [dx, dy] of [[size * 2, size], [0, 1], [0, -size], [0, size]]) {
      const gesture = { dx, dy, vy: 0 };
      fire(drag, "onPanResponderMove", null, gesture);
      fire(drag, "onPanResponderRelease", null, gesture);
      const open = findNodes(render(), n => n.props.testID === "assistant-identity-card").length;
      assert.equal(open, dx === 0 && dy === size ? 0 : 1);
    }
    if (reduced) assert.deepEqual(state.effects, []);
    else for (const effect of ["tap", "breathe", "spring:1", "spring:0"]) assert.ok(state.effects.includes(effect));
  }
});

test("dismissing by blank space or system back closes the same identity surface", () => {
  for (const method of ["backdrop", "system", "close"]) {
    const { render } = enter(false);
    const tree = render();
    if (method === "system") fire(unique(tree, n => n.tag === "Modal"), "onRequestClose");
    else fire(method === "backdrop" ? id(tree, "identity-backdrop") : label(tree, "收起身份卡"));
    assert.equal(findNodes(render(), n => n.tag === "Modal").length, 0);
  }
});

test("name and avatar save to shared settings, style survives reopening in the three-section editor", async () => {
  state.patches = [];
  const { render } = enter(false);
  const tree = render();
  fire(label(tree, "黑猫"));
  fire(id(tree, "profile-name"), "onChangeText", "小栗");
  fire(id(tree, "profile-style"), "onChangeText", "先讲结论");
  fire(id(tree, "identity-backdrop"));
  let profile!: ReturnType<typeof usePhoneProfile>;
  host.render(() => { profile = usePhoneProfile(); return null; });
  await profile.journal.flush();
  assert.deepEqual(state.patches, [
    { patch: { avatarId: "cat" }, opts: { requireSync: true } },
    { name: "小栗" },
    { patch: { customName: "小栗" }, opts: { requireSync: true } },
  ]);
  assert.ok(state.prompts[0]!.text.startsWith(original));
  assert.ok(state.effects.includes("select"));
  const form = host.render(PhoneProfileEditor, { subject: "identity" as const, open() {} });
  assert.equal(id(form, "profile-name").props.value, "小栗");
  assert.equal(id(form, "profile-style").props.value, "先讲结论");
  assert.equal(collectText(id(form, "profile-status").children), "已保存");
  assert.deepEqual(label(form, "黑猫").props.accessibilityState, { checked: true, selected: true });
});

test("all three subjects can expand or collapse; raw text is opt-in and each prompt opens by id", () => {
  host.reset();
  const nav: unknown[] = [];
  const open = (...args: unknown[]) => { nav.push(args); };
  const render = () => host.render(PhoneProfileSections, { name: "小栗", open, children: "核心能力" });
  let tree = render();
  assert.equal(findNodes(tree, n => String(n.props.testID ?? "").startsWith("core-")).length, 3);
  assert.ok(!collectText(tree).includes("基础原文"));
  for (const subject of ["身份与性格", "对我的记忆与偏好", "模型与能力"]) {
    fire(label(tree, subject));
    tree = render();
    assert.deepEqual(label(tree, subject).props.accessibilityState, { expanded: true });
    fire(label(tree, subject));
    tree = render();
    assert.deepEqual(label(tree, subject).props.accessibilityState, { expanded: false });
  }
  fire(button(tree, "高级提示词原文"));
  assert.ok(!collectText(render()).includes("核心能力"));
  const advanced = host.render(PhoneProfileEditor, { subject: "original" as const, open });
  fire(label(advanced, "基础原文"));
  assert.deepEqual(nav, [["prompts", "base"]]);
});

test("key memory edits detect stale facts, and deleting requires an explicit second action", () => {
  host.reset();
  state.patches = [];
  const render = () => host.render(PhoneProfileEditor, { subject: "memory" as const, open() {} });
  fire(label(render(), "编辑记忆"));
  fire(label(render(), "记忆内容"), "onChangeText", "更改");
  state.memories = [{ id: "first", fact: "另一台设备刚改过" }];
  fire(button(render(), "保存记忆"));
  assert.ok(collectText(render()).includes("有变动"));
  fire(button(render(), "取消"));
  fire(label(render(), "删除记忆"));
  assert.deepEqual(state.patches, []);
  fire(button(render(), "取消"));
  fire(label(render(), "删除记忆"));
  fire(button(render(), "确认删除"));
  assert.deepEqual(state.patches, [{ id: "first" }]);
});
