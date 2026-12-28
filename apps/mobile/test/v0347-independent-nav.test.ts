import assert from "node:assert/strict";
import test from "node:test";
import { createMobileNavGuard } from "../src/lib/mobileNavGuard.ts";
import {
  createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource, createVirtualZustandSource, installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const stack = ["sessions"];
const nav = {
  push: ({ params }: { params: { key: string } }) => { stack.push(params.key); },
  navigate: (route: string) => { stack.push(route); },
  replace: (route: string) => { stack.splice(-1, 1, route); },
  back: () => { stack.pop(); },
  canGoBack: () => stack.length > 1,
};
const runtime = { nav, host, experimental: false };
Object.assign(globalThis, { __phoneNav: runtime, __phoneReact: host });
installMobileTsxHooks({
  namespace: "independent-phone-nav",
  transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource("__phoneReact"), "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(), "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "react-native": `export const Platform={OS:"android"}, StyleSheet={hairlineWidth:0.5}, Pressable="Pressable", View="View", Text="Text";`,
    "react-native-safe-area-context": "export const useSafeAreaInsets=()=>({bottom:0});",
    "expo-router": `export const useRouter=()=>globalThis.__phoneNav.nav, router=globalThis.__phoneNav.nav,
      Tabs=Object.assign(({children})=>children,{Screen:()=>null}), Redirect=()=>null;`,
    "expo-router/js-tabs": "export const BottomTabBar=()=>null;",
    "../../components/icons": "export const CuteIcon=()=>null;",
    "../../components/experimental/ExperimentalTabBar": "export const ExperimentalTabBar=()=>null;",
    "../../components/UpdatePrompt": "export const UpdatePrompt=()=>null;",
    "../../components/MobileWalkthroughOverlay": "export const MobileWalkthroughOverlay=()=>null;",
    "../../components/MobileAssistantOnboardingModal": "export const MobileAssistantOnboardingModal=()=>null;",
    "../../theme/theme": "export const usePalette=()=>({});",
    "../../theme/tokens": "export const fonts={};",
    "../../lib/assistant": "export const useAssistant=()=>0;",
    "../../lib/useKeyboardState": "export const useKeyboardState=()=>({keyboardOpen:false});",
    "./store": "export const useSettings={getState:()=>({deviceId:'phone'})};",
    "../../lib/store": `const data={hasSnapshot:true,agents:{host:[{key:"host/a"},{key:"host/b"}]},devices:{host:{online:true}}};
      export const useLive=Object.assign(f=>f(data),{getState:()=>data});
      export const useSettings=f=>f({server:"mock://demo",mobileUiV3:globalThis.__phoneNav.experimental});`,
  },
});
const sync = await import("../src/lib/uiStateSync.ts");
const { default: Layout } = await import("../src/app/(tabs)/_layout.tsx");

// The same broadcast sequence must not navigate when already inside a detail, or from a tab.
for (const experimental of [false, true]) {
  test(`${experimental ? "experimental" : "classic"}: remote focus remains passive; one back leaves a manually opened detail`, () => {
    host.reset();
    sync.clearMobileSyncedUiStateForTest();
    runtime.experimental = experimental;
    stack.splice(0, stack.length, "sessions");
    const guard = createMobileNavGuard();
    const broadcasts = 1_000;
    for (let rev = 1; rev <= broadcasts; rev++) {
      if (rev === broadcasts / 2) assert.ok(guard.openAgent(nav, { key: "host/a" }));
      const before = stack.slice();
      sync.applyMobileRemoteUiState({
        version: 1, rev, updatedAt: rev,
        lastFocus: {
          updatedAt: rev, sourceDeviceId: "computer", workbenchMode: rev % 2 ? "assistant" : "work",
          selectedAgentKey: rev % 3 ? "host/b" : "host/missing",
        },
      });
      host.render(Layout, {});
      host.flushEffects();
      assert.deepEqual(stack, before);
    }
    assert.equal(sync.useSyncedUiState.getState().state.rev, broadcasts);
    assert.equal(guard.goBackFromAgent(nav, "/agents"), true);
    assert.deepEqual(stack, ["sessions"]);
  });
}
