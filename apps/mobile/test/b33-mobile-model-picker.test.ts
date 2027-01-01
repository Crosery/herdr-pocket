import assert from "node:assert/strict";
import test from "node:test";
import type { MobileModelPickerSheetProps as Props } from "../src/components/MobileModelPickerSheet.tsx";
import {
  collectText, createInteractiveReactHost, createVirtualJsxRuntimeSource,
  createVirtualReactHostSource, findNodes, installMobileTsxHooks,
} from "./_tsxRenderHelper.mjs";

const host = createInteractiveReactHost();
Object.assign(globalThis, { __picker: host });
installMobileTsxHooks({
  namespace: "mobile-session-picker",
  stubs: {
    react: createVirtualReactHostSource("__picker"),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    "react-native": 'export const View="View", Pressable="Pressable", ScrollView="ScrollView";',
    "react-native-paper": 'export const Text="Text";',
    "react-native-reanimated": "export const Easing = { bezier: () => t => t };",
    "@expo/vector-icons": 'export const MaterialCommunityIcons="Icon";',
    "../theme/theme": `
      import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}";
      export const usePalette = () => makePalette(globalThis.__picker.isDark());
    `,
    "./ModelBrandIcon": 'export const ModelBrandIcon = "Brand";',
    "./pocket": `
      import { createElement } from "react";
      export const PocketSearch = "Search", PocketSpinner = "Spinner";
      export function PocketSheet(p) { return p.visible ? createElement("Sheet", p, p.title, p.sub, p.headerRight, p.children) : null; }
      export function PocketButton(p) { return createElement("Pressable", { ...p, accessibilityLabel: p.a11y ?? p.children }); }
    `,
  },
});
const { MobileModelPickerSheet } = await import("../src/components/MobileModelPickerSheet.tsx");
const options = ["east", "west"].map(provider => ({
  id: provider + "/shared", provider, label: "Shared", source: "catalog" as const,
}));

function mount(patch: Partial<Props> = {}) {
  host.reset();
  const writes: string[] = [];
  const props: Props = {
    visible: true, harness: "omp", isOmp: true, isCodex: false, effectiveCurrentModel: options[1]!.id,
    activeModelData: { harness: "omp", models: options, canSwitch: true, modelRoles: { plan: options[0]!.id } },
    thinkingLevels: ["low", "high"], effectiveCurrentThinking: "low", modelSwitching: false,
    modelLoading: false, modelFilter: "", modelError: null, switchOutcome: null, ompTab: "session", editingRole: null,
    onFilterChange: value => { props.modelFilter = value; }, onOmpTabChange: tab => { props.ompTab = tab; },
    onEditingRoleChange: slot => { props.editingRole = slot; },
    onSelectModel: id => writes.push(id), onSelectThinking: level => writes.push(level),
    onSelectRoleModel: (slot, id) => writes.push(slot + ":" + id),
    onDismiss: () => writes.push("dismiss"), onRefresh: () => writes.push("refresh"), onRetry: () => writes.push("session retry"),
    ...patch,
  };
  const tree = () => host.render(MobileModelPickerSheet as unknown as (p: Record<string, unknown>) => unknown, { ...props });
  const node = (name: string) => findNodes(tree(), n => n.tag === name || n.props.accessibilityLabel === name)[0]!;
  function tap(name: string) {
    const button = node(name);
    assert.ok(button, name);
    assert.ok(!button.props.disabled);
    (button.props.onPress as () => void)();
  }
  const checked = () => findNodes(tree(), n => (n.props.accessibilityState as {checked?: boolean})?.checked === true)
    .map(n => n.props.accessibilityLabel);
  return { tree, props, node, writes, tap, checked };
}

test("thinking opens directly; only an explicit action exposes model selection", () => {
  for (const dark of [false, true]) {
    host.setDark(dark);
    const { tree, node, writes, tap } = mount({ initialFocus: "thinking" });
    assert.ok(collectText(tree()).includes("当前会话"));
    assert.equal(node("Search"), undefined);
    tap("思考强度 高");
    assert.deepEqual(writes, ["high"]);
    tap("切换模型");
    assert.ok(node("Search"));
  }
});

test("an ambiguous search never chooses the first provider, nor changes the actual selection", () => {
  const { node, props, checked, writes, tap } = mount();
  assert.ok(checked().includes("west/shared"));
  assert.ok(!checked().includes("east/shared"));
  (node("Search").props.onChangeText as (q: string) => void)("shared");
  (node("Search").props.onSubmitEditing as () => void)();
  assert.deepEqual(writes, []);
  props.effectiveCurrentModel = "shared";
  props.modelFilter = "east";
  assert.ok(!checked().includes("east/shared"));
  tap("east/shared");
  assert.deepEqual(writes, ["east/shared"]);
});

test("read-only catalog remains searchable; independent effort permission and loading lock writes", () => {
  const { props, node, writes } = mount();
  props.activeModelData.canSwitchThinking = false;
  assert.equal(node("思考强度 高").props.disabled, true);
  assert.equal(node("east/shared").props.disabled, false);
  props.activeModelData.canSwitch = false;
  assert.equal(node("Search").props.editable, true);
  props.modelFilter = "east/shared";
  (node("Search").props.onSubmitEditing as () => void)();
  assert.equal(node("east/shared").props.disabled, true);
  props.activeModelData.canSwitch = true;
  props.modelLoading = true;
  assert.equal(node("east/shared").props.disabled, true);
  assert.ok(node("Spinner"));
  assert.deepEqual(writes, []);
});

test("role assignment and retry never replay a previous session switch", () => {
  const { tap, tree, props, checked, writes } = mount();
  const roleTab = findNodes(tree(), n => n.props.accessibilityRole === "tab" && collectText([n]) === "角色模型")[0];
  assert.ok(roleTab, "role model settings must be a separate scope");
  (roleTab.props.onPress as () => void)();
  assert.equal(props.ompTab, "roles");
  tap("设置架构规划");
  assert.ok(checked().includes("east/shared"));
  tap("返回角色列表");
  assert.equal(props.editingRole, null);
  tap("设置架构规划");
  tap("west/shared");
  props.editingRole = null;
  props.modelError = "角色更新失败";
  tap("重试");
  assert.deepEqual(writes, ["plan:west/shared", "plan:west/shared"]);
});
