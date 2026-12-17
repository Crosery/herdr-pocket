import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      !url.endsWith("unified-workspace-search-repro.test.ts")
    ) {
      const sourceText = fs.readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
        },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(TEST_DIR, "..");

test("FileTree renders a single unified full-search input with zero pre-search mode-toggle buttons", async () => {
  const { FileTree } = await import("../src/views/WorkbenchView.tsx");
  const html = renderToStaticMarkup(
    createElement(FileTree, {
      agent: {
        key: "dev1/hc:t1",
        deviceId: "dev1",
        source: "hc",
        localId: "t1",
        harness: "codex",
        status: "idle",
        cwd: "/Users/dev/repo",
        updatedAt: Date.now(),
      },
      onOpen: () => {},
    }),
  );

  assert.match(html, /data-testid="file-tree-search-bar"/);
  assert.match(html, /data-testid="file-tree-search-input"/);
  assert.doesNotMatch(
    html,
    /file-tree-search-mode-files|file-tree-search-mode-content|role="tablist"/,
    "FileTree must NOT render confusing pre-search mode-toggle buttons; one box searches both filenames and contents",
  );
  assert.match(html, /搜索文件名或内容/, "Visible placeholder must state unified full search");
});

test("WorkbenchView executes filename and full-text content search in parallel and groups both result sections", () => {
  const src = fs.readFileSync(path.join(DESKTOP_ROOT, "src/views/WorkbenchView.tsx"), "utf8");
  assert.match(
    src,
    /Promise\.allSettled\(\[\s*runSingleMode\("files"\),\s*runSingleMode\("content"\),\s*\]\)/,
    "FileTree must fire filename and content searches simultaneously in parallel",
  );
  assert.match(src, /文件名命中/);
  assert.match(src, /文件内容命中/);
});

test("AssistantView defines Chinese step labels for full-spectrum browser input ops", () => {
  const src = fs.readFileSync(path.join(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");
  for (const [op, label] of [
    ["key_down", "按住按键"],
    ["key_up", "松开按键"],
    ["mouse_down", "按住鼠标"],
    ["mouse_up", "松开鼠标"],
    ["mouse_move", "移动光标"],
  ]) {
    assert.ok(src.includes(`${op}: "${label}"`), `missing BROWSER_STEP_LABELS.${op}`);
  }
});
