import assert from "node:assert/strict";
import test from "node:test";
import {
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  findNodes,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const key = "__callInsetsProbe";
const host = createInteractiveReactHost();
const state = {
  safe: 0,
  w: 0,
  h: 0,
  dark: false,
  focused: true,
  reduced: false,
  actions: [] as string[],
  subscriptions: 0,
};
Object.assign(globalThis, { [key]: host, [key + "State"]: state });
const env = "const env=globalThis." + key + "State;";
installMobileTsxHooks({
  namespace: "call-clearance",
  transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource(key),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native":
      env +
      `
      export const ActivityIndicator="Spinner", Pressable="Pressable", View="View", Image="Image", ScrollView="ScrollView",
        BackHandler={addEventListener:()=>({remove(){}})}, AppState={currentState:"active",addEventListener:()=>({remove(){}})},
        useWindowDimensions=()=>({width:env.w,height:env.h});`,
    "react-native-paper": 'export const Text="Text";',
    "expo-router": env + "export const router={}, useIsFocused=()=>env.focused;",
    "react-native-safe-area-context":
      env + "export const useSafeAreaInsets=()=>({bottom:env.safe,left:0,right:0,top:0});",
    "expo-linear-gradient": 'export const LinearGradient="Gradient";',
    "react-native-reanimated":
      env +
      `
      export default { View:"Animated" };
      export const Easing={bezier:()=>null},FadeIn={duration:()=>null},FadeInDown=FadeIn,FadeOut=FadeIn,LinearTransition=FadeIn;
      export const useAnimatedStyle=f=>f(),useSharedValue=value=>({value}),withTiming=x=>x,
        useFrameCallback=()=>{env.subscriptions++;return {setActive(){}}};`,
    "react-native-svg":
      'export default "Svg";export const Defs="Defs",Path="Path",Rect="Rect",LinearGradient="SVGGradient",RadialGradient="Radial",Stop="Stop";',
    "@expo/vector-icons": 'export const MaterialCommunityIcons="Icon";',
    "../theme/pocketMotion": env + "export const useReducedMotionFlag=()=>env.reduced;",
    "../theme/theme": env + "export const usePalette=()=>({dark:env.dark});",
    "../lib/voice":
      env +
      `
      export const callLevel={value:0},callPhase=()=>"listening",useVoice=f=>f({status:"ready",lines:[],startedAt:null}),
        hangup=()=>env.actions.push("hangup"),toggleMute=()=>env.actions.push("mute");`,
    "../lib/assistant": "export const useAssistant=f=>f({items:[]});",
    "../lib/store": "export const findAgent=()=>null;",
    "./notice": 'export const NoticeIcon="NoticeIcon",noticeLook=()=>({});',
    "./icons": 'export const CuteIcon="CuteIcon";',
    "./ui": 'export const IconTile="IconTile";',
    "./Mascot": 'export const Sparkle="Sparkle";',
    "./PocketAnimatedSticker": 'export const PocketAnimatedSticker="Sticker";',
  },
});
const { CallScreen } = await import("../src/components/CallScreen.tsx");
const { solveMobileBottomBoundary, MOBILE_TAB_CLEARANCE_GAP_DP, callUnderlayProps } = await import(
  "../src/lib/mobileBottomBoundary.ts"
);
const { computeV3TabBarMetrics } = await import("../src/lib/layoutMetrics.ts");
function render(tabBarMode: "floating" | "docked", platform: "android" | "ios" | "web" = "android") {
  host.reset();
  state.actions = [];
  state.subscriptions = 0;
  const boundary = solveMobileBottomBoundary({
    tabBarMode,
    windowHeight: state.h,
    screenHeight: state.h,
    platform,
    safeBottomInset: state.safe,
    keyboardOpen: false,
    keyboardHeight: 0,
    keyboardConsumedByAncestor: false,
  });
  const tree = host.render(CallScreen, { name: "伙伴", onMinimize: () => state.actions.push("fold"), boundary });
  host.flushEffects();
  return tree;
}

function style(source: unknown): Record<string, unknown> {
  return (source && typeof source === "object" ? source : {}) as Record<string, unknown>;
}

for (const platform of ["android", "ios", "web"] as const) {
  test(`${platform}: full control clearance without charging the docked safe area twice`, () => {
    // Reference displays: Android full HD at 420 dpi, compact Android, edge-to-edge phone.
    const density = 420 / 160;
    for (const [w, h, safe] of [
      [1080 / density, 2400 / density, 24],
      [320, 568, 0],
      [390, 844, 34],
    ] as const) {
      Object.assign(state, { w, h, safe });
      for (const dark of [false, true])
        for (const mode of ["floating", "docked"] as const) {
          state.dark = dark;
          const tree = render(mode, platform);
          const chrome = findNodes(
            tree,
            (n) => n.tag === "Gradient" && style(n.props.style).position === "absolute",
          )[0];
          const buttons = findNodes(
            tree,
            (n) =>
              n.tag === "View" &&
              style(n.props.style).alignItems === "flex-start" &&
              "paddingBottom" in style(n.props.style),
          );
          assert.ok(chrome && buttons.length === 1);
          const clearance =
            Number(style(chrome.props.style).paddingBottom) + Number(style(buttons[0]!.props.style).paddingBottom);
          const { barHeight, bottomOffset } = computeV3TabBarMetrics(safe);
          if (mode === "floating") assert.equal(clearance, barHeight + bottomOffset + MOBILE_TAB_CLEARANCE_GAP_DP);
          else assert.ok(clearance >= 0 && clearance < barHeight + bottomOffset);
          for (const label of ["静音", "挂断", "打字"]) {
            const controls = findNodes(tree, (n) => n.tag === "Pressable" && n.props.accessibilityLabel === label);
            assert.equal(controls.length, 1);
            const press = controls[0]!.props.onPress;
            assert.ok(typeof press === "function");
            press();
          }
          assert.deepEqual(state.actions, ["mute", "hangup", "fold"]);
        }
    }
  });
}

test("The portrait has no external pulse; reduced motion and offscreen calls have no media or frame work", () => {
  Object.assign(state, { safe: 0, w: 390, h: 844 });
  for (const focused of [false, true])
    for (const reduced of [false, true]) {
      Object.assign(state, { focused, reduced });
      const tree = render("floating");
      const moving = focused && !reduced;
      assert.equal(findNodes(tree, (n) => n.tag === "Svg").length, 0);
      assert.equal(findNodes(tree, (n) => n.tag === "Sticker").length, moving ? 1 : 0);
      assert.equal(state.subscriptions, moving ? 1 : 0);
    }
});

test("fullscreen calls isolate the covered composer, suggestions and header from touch and screen readers", () => {
  const active = callUnderlayProps(true);
  assert.equal(active.style.display, "none");
  assert.equal(active.pointerEvents, "none");
  assert.equal(active.importantForAccessibility, "no-hide-descendants");
  assert.equal(active.accessibilityElementsHidden, true);
  const minimized = callUnderlayProps(false);
  assert.equal(minimized.style.display, "flex");
  assert.equal(minimized.pointerEvents, "auto");
  assert.equal(minimized.importantForAccessibility, "auto");
  assert.equal(minimized.accessibilityElementsHidden, false);
});
