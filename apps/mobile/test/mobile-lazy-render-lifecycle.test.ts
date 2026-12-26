import assert from "node:assert/strict";
import test from "node:test";
import {
  createInteractiveReactHost, createVirtualReactHostSource, createVirtualJsxRuntimeSource,
  installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
const hostKey = "__pocketSidebarHost";
Object.assign(globalThis, { [hostKey]: host });
installMobileTsxHooks({
  namespace: "sidebar",
  stubs: {
    react: createVirtualReactHostSource(hostKey),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": `
      export const View = "View", Pressable = "Pressable", ScrollView = "ScrollView";
      export const useWindowDimensions = () => ({ width: 390 });
      export const Animated = { Value: class {}, timing: () => ({ start: cb => cb({ finished: true }) }) };
      export const Easing = { out: value => value, cubic: t => t };
      export const PanResponder = { create: panHandlers => ({ panHandlers }) };
      export const BackHandler = { addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": 'export const Text = "Text";',
    "@expo/vector-icons": 'export const MaterialCommunityIcons = "Icon";',
    "expo-router": "export const router = {};",
    "react-native-safe-area-context": "export const useSafeAreaInsets = () => ({});",
    "./agents": 'export const SpaceBadge = "SpaceBadge";',
    "./Mascot": 'export const Mascot = "Mascot";',
    "./icons": 'export const CuteIcon = "CuteIcon";',
    "./pocket": 'export const PocketSearch = "PocketSearch";',
    "./ui": 'export const IconTile = "IconTile";',
    "../theme/theme": "export const usePalette = () => ({});",
    "../theme/tokens": "export const fonts = {}, radius = {}, space = {};",
  },
});
const { Sidebar, useSidebar } = await import("../src/components/Sidebar.tsx");

test("a swipe keeps the edge responder mounted until release, even as drawer content loads", t => {
  t.after(() => { host.reset(); Reflect.deleteProperty(globalThis, hostKey); });
  const noop = () => {};
  const d = {
    hosts: [], hostCounts: {}, allCount: 0, hostFilter: null, onHost: noop,
    spaces: [], scopeCount: 0, spaceFilter: null, onSpace: noop, onNewSpace: noop, onNewInSpace: noop,
  };
  type Element = { type: unknown; key?: string; props: {
    children?: (Element | null)[];
    onPanResponderGrant?: () => void;
    onPanResponderRelease?: (event: object, gesture: { dx: number; vx: number }) => void;
  } };
  const render = () => {
    host.beginRender();
    const s = useSidebar();
    const tree = Sidebar({ s, d }) as Element;
    const slots = tree.type === Symbol.for("react.fragment") ? tree.props.children! : [tree];
    return { s, tree, slots };
  };
  const before = render();
  const edge = before.slots[0]!;
  assert.equal(before.s.mounted, false);
  assert.equal(before.slots.filter(Boolean).length, 1);
  edge.props.onPanResponderGrant!();
  const during = render();
  assert.equal(during.s.mounted, true);
  assert.equal(during.tree.type, before.tree.type, "grant must not replace the responder's parent");
  assert.equal(during.slots[0]?.type, edge.type);
  assert.equal(during.slots[0]?.key, edge.key);
  assert.equal(during.slots.filter(Boolean).length, 2);
  edge.props.onPanResponderRelease!({}, { dx: during.s.panelW, vx: 0 });
  const opened = render();
  assert.equal(opened.s.open, true);
  assert.equal(opened.slots.some(node => node?.props.onPanResponderGrant), false);
  opened.s.hide();
  assert.equal(render().s.mounted, false);
});
