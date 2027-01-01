import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import type { MobileAgentQuickFilter } from "../src/lib/mobileQuickSessions.ts";
import {
  createInteractiveReactHost, createVirtualJsxRuntimeSource, createVirtualReactHostSource,
  findNodes, installMobileTsxHooks, collectText,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
Object.assign(globalThis, { __sessionControls: host });
installMobileTsxHooks({
  namespace: "session-controls", transpileTs: true,
  stubs: {
    react: createVirtualReactHostSource("__sessionControls"), "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": 'export const ActivityIndicator="ActivityIndicator", Animated={}, Easing={}, Modal="Modal", PanResponder={}, Platform={OS:"ios"}, TextInput="TextInput", useWindowDimensions=()=>({}), View="View", Pressable="Pressable", ScrollView="ScrollView", StyleSheet={create:s=>s};',
    "react-native-safe-area-context": "export const useSafeAreaInsets=()=>({});",
    "../theme/theme": "export const usePalette=()=>globalThis.__sessionPalette;",
    "../lib/useKeyboardState": "export const useKeyboardState=()=>({});",
    "./icons": "export const CuteIcon='Icon';",
    "./PocketKeyboardAvoidingView": "export const PocketKeyboardAvoidingView='View';",
    "./IconTile": "export const IconTile='IconTile';",
    "react-native-paper": 'export const Text="Text";',
    "@expo/vector-icons": 'export const MaterialCommunityIcons="Icon";',
    "react-native-reanimated": 'export const Easing={bezier:()=>x=>x};',
  },
});
const { SessionQuickFilters } = await import("../src/components/experimental/SessionQuickFilters.tsx");
const { MobileProjectPickerSheet } = await import("../src/components/MobileProjectPickerSheet.tsx");
const { buildMobileProjectDirectory } = await import("../src/lib/mobileProjectLocator.ts");
const { makePalette } = await import("../src/theme/tokens.ts");

const devices = {
  local: { id: "local", name: "本机", online: true },
  remote: { id: "remote", name: "远程", online: false },
};
const online = (a: Agent) => a.deviceId === devices.local.id;
function row(deviceId: string, status: Agent["status"]): Agent {
  return { key: deviceId + "/" + status, deviceId, source: "hc", localId: status,
    status, harness: "claude", title: status, where: "项目 / " + status, updatedAt: Date.now() } as Agent;
}
const unexpectedProjectSelection = () => { throw Error("不应触发项目切换"); };
const palette = makePalette(false);
Object.assign(globalThis, { __sessionPalette: palette });
test("状态筛选按在线会话计数，读完最后一条后同一按钮仍能取消", () => {
  host.reset();
  let filter: MobileAgentQuickFilter = null;
  const agents = [row("local", "working"), row("local", "blocked"), row("remote", "done")];
  const press = (name: string, expected: string) => {
    const tree = host.render(SessionQuickFilters, {
      padLeft: 0, padRight: 0, agents: [...agents], isOnline: online,
      filter, onFilter: (value: MobileAgentQuickFilter) => { filter = value; },
      projects: [], activeProject: null, onProject: unexpectedProjectSelection, openPicker: unexpectedProjectSelection,
    });
    const btn = findNodes(tree, n => n.props.testID === "mobile-agents-filter-" + name);
    assert.equal(collectText(btn), expected);
    (btn[0]!.props.onPress as () => void)();
  };
  agents.push(row("local", "done"));
  press("active", "仅活跃 2");
  assert.equal(filter, "active");
  press("blocked", "需要你 1");
  assert.equal(filter, "blocked");
  press("done", "已完成 1");
  assert.equal(filter, "done");
  agents.pop();
  press("done", "已完成 0");
  assert.equal(filter, null);
});

test("仅非空闲成员的项目也能请求关闭：同名离线电脑不显示操作，先收起项目再请求确认", () => {
  for (const status of ["working", "blocked", "done"] as const) {
    for (const agents of [[row("local", status)], [row("local", status), row("remote", status)]]) {
      host.reset();
      const events: string[] = [];
      const tree = host.render(MobileProjectPickerSheet, {
        visible: true, palette, projects: buildMobileProjectDirectory(agents, devices, online),
        totalSessions: agents.length, activeProject: null, onSelectProject: unexpectedProjectSelection,
        onDismiss: () => events.push("dismiss"),
        canCloseHost: (id: string) => id === devices.local.id,
        onRequestClose: (id: string, name: string) => events.push(id + ":" + name),
      });
      const controls = findNodes(tree, n => String(n.props.accessibilityLabel).startsWith("关闭空间 "));
      assert.equal(controls.length, 1);
      assert.deepEqual(events, []);
      (controls[0]!.props.onPress as () => void)();
      assert.deepEqual(events, ["dismiss", "local:项目"]);
    }
  }
});
