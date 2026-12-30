import test from "node:test";
import assert from "node:assert/strict";
import { createElement, useCallback, useMemo, useState } from "react";
import * as jsx from "react/jsx-runtime";
import ts from "typescript";
import { nodeFs, renderToStaticMarkup } from "./_tsxRenderHelper.mjs";

function declarations(path: string) {
  const file = ts.createSourceFile(path, nodeFs.readFileSync(new URL("../src/" + path, import.meta.url), "utf8"),
    ts.ScriptTarget.ESNext, true);
  function part(match: (n: ts.Node) => boolean) {
    const nodes: ts.Node[] = [];
    function visit(n: ts.Node) {
      if (match(n)) nodes.push(n);
      ts.forEachChild(n, visit);
    }
    visit(file);
    assert.equal(nodes.length, 1, path + ": expected one matching declaration");
    return nodes[0]!.getText(file);
  }
  return {
    constant: (name: string) => "const " + part(n => ts.isVariableDeclaration(n) && n.name.getText(file) === name) + ";",
    fn: (name: string) => part(n => ts.isFunctionDeclaration(n) && n.name?.text === name),
    liveLabel: () => part(n => ts.isJsxElement(n) && n.openingElement.getText(file).includes("experimental-room-live-text-")),
  };
}

// Isolate the real hook expressions from the native screen graph. Trigger
// render-phase updates on the same React mount; replacing the palette would
// otherwise mask a stale scale dependency.
test("V3 live and settled room replies read the same current scale, including reset without a palette change", () => {
  const root = declarations("app/(tabs)/index.tsx");
  const chat = declarations("components/chat.tsx");
  const hub = declarations("components/experimental/ExperimentalAssistantHub.tsx");
  const room = declarations("components/experimental/ExperimentalActiveRoomView.tsx");
  const code = [
    chat.constant("mdCache"), chat.fn("mdStyles"), chat.fn("makeMdStyles"),
    "const p={}, fonts={}, radius={}, space={}, Md='md', Text='text';",
    "export function Case(){",
    "const [i, setI] = useState(0); const snapshot={textScale:[1,1.3,1.15,1][i]};",
    "const useSettings=fn=>fn(snapshot); useSettings.getState=()=>snapshot;",
    root.constant("asstRoomMdStyles"), root.constant("renderV3Markdown"),
    hub.constant("textScale"), hub.constant("scale"),
    "const live={text:'本地示例',runId:'one'}; const streaming=" + room.liveLabel() + ";",
    "capture(streaming.props.style,renderV3Markdown(live.text).props.style.body);",
    "if(i<3)setI(i+1); return null; }",
  ].join("\n");
  const { outputText } = ts.transpileModule(code, {
    fileName: "ScaleReplay.tsx",
    compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.CommonJS },
  });
  const result = {} as { Case: () => null };
  const rows: number[][] = [];
  type Scale = { fontSize: number; lineHeight: number };
  const capture = (live: Scale, final: Scale) => {
    rows.push([live.fontSize, live.lineHeight, final.fontSize, final.lineHeight].map(n => +n.toFixed(2)));
  };
  const evaluate = new Function("exports", "require", "useState", "useCallback", "useMemo", "capture", outputText);
  evaluate(result, (name: string) => { assert.equal(name, "react/jsx-runtime"); return jsx; }, useState, useCallback, useMemo, capture);
  renderToStaticMarkup(createElement(result.Case));
  assert.deepEqual(rows, [[16, 24, 16, 24], [20.8, 31.2, 20.8, 31.2], [18.4, 27.6, 18.4, 27.6], [16, 24, 16, 24]]);
});
