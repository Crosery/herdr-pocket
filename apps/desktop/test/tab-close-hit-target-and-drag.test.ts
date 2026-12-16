import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
const shell = readFileSync(new URL("../src/shell/ShellWork.tsx", import.meta.url), "utf8");

test("tab close keeps a stable, clickable hit target before hover", () => {
  const base = css.match(/^\.v3-tab-x\s*\{([^}]*)\}/m)?.[1] ?? "";
  assert.ok(Number(base.match(/\bwidth:\s*(\d+)px/)?.[1]) >= 20);
  assert.ok(Number(base.match(/\bheight:\s*(\d+)px/)?.[1]) >= 20);
  for (const [, rule] of css.matchAll(/\.v3-tab-x\b[^{}]*\{([^}]*)\}/g)) {
    assert.doesNotMatch(rule, /\bwidth:\s*0(?:px)?\b|transition(?:-property)?:[^;]*\bwidth\b/);
  }
  const idle = ".v3-tab:not(.active):not(:hover):not(:focus-within)";
  assert.ok(!css.includes(`${idle} {`));
  const close = css.split(`${idle} .v3-tab-x {`)[1]?.split("}")[0] ?? "";
  assert.match(close, /opacity:\s*0\.35;/);
  assert.match(close, /pointer-events:\s*auto;/);
  assert.doesNotMatch(close, /margin-left:|overflow:/);
});

test("tab close isolates pointer, mouse and drag events", () => {
  const button = shell.match(/<button\b[^<]*className="v3-tab-x"[^<]*/)?.[0] ?? "";
  assert.match(button, /type="button"/);
  assert.match(button, /draggable=\{false\}/);
  assert.match(button, /data-tauri-drag-region="false"/);
  assert.match(button, /onMouseDown=\{\(e\) => e\.stopPropagation\(\)\}/);
  assert.match(button, /onPointerDown=\{\(e\) => e\.stopPropagation\(\)\}/);
  assert.match(button, /onDragStart=\{\(e\) => \{\s*e\.preventDefault\(\);\s*e\.stopPropagation\(\);\s*\}\}/);
});

test("tab drag rejects close button descendants before changing drag state", () => {
  const drag = shell.split("const onDragStartTab = useCallback(")[1]?.split("}, []);")[0] ?? "";
  const guard = drag.match(/if \(\(e\.target[^)]*\)\?\.closest\("\.v3-tab-x"\)\) \{([\s\S]*?)\n    \}/);
  assert.ok(guard && guard.index! < drag.indexOf("setDraggingId(id)"));
  assert.match(guard[1], /e\.preventDefault\(\);[\s\S]*return;/);
  assert.match(guard[1], /logAction\("ui", "ui\.tab\.close_drag_blocked", \{ tabId: id \}\)/);
});
