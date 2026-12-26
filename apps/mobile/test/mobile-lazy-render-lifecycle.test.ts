import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";

test("mounting drawer content on grant does not replace the edge responder", async () => {
  // Execute the real JSX with host elements only, without loading native code.
  const fsModule = "node:fs";
  const { readFileSync } = await import(fsModule);
  const file = new URL("../src/components/Sidebar.tsx", import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(file, "utf8"), {
    fileName: "Sidebar.tsx",
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
  });
  type Element = { type: unknown; props: { children?: (Element | null)[]; onResponderGrant?: () => void } };
  const jsx = (type: unknown, props: object) => ({ type, props });
  const mocks: Record<string, object> = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    "react-native": { View: "View" },
  };
  const components = {} as { Sidebar: (props: object) => Element };
  new Function("exports", "require", outputText)(components, (name: string) => mocks[name] ?? {});
  const grant = () => { state.mounted = true; };
  const state = { open: false, mounted: false, edge: { panHandlers: { onResponderGrant: grant } } };
  const render = () => components.Sidebar({ s: state, d: {} });
  const slots = (root: Element) => root.type === "Fragment" ? root.props.children! : [root];
  const before = render();
  const edge = slots(before)[0]!;
  assert.equal(edge.props.onResponderGrant, grant);
  assert.equal(slots(before).filter(Boolean).length, 1, "no drawer tree while closed");
  edge.props.onResponderGrant!();
  const after = render();
  assert.equal(after.type, before.type, "grant must not unmount the responder's parent");
  assert.equal(slots(after)[0]?.type, edge.type);
  assert.equal(slots(after)[0]?.props.onResponderGrant, grant);
  assert.equal(slots(after).filter(Boolean).length, 2);
  state.open = true;
  assert.equal(slots(render()).some((child) => child?.props.onResponderGrant === grant), false);
});
