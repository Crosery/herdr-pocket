import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const DESKTOP_ROOT = path.resolve(import.meta.dirname, "..");
const STYLES_DIR = path.join(DESKTOP_ROOT, "src/styles");

function readDesktop(rel: string): string {
  return fs.readFileSync(path.join(DESKTOP_ROOT, rel), "utf8");
}

function listCssFiles(): string[] {
  return fs
    .readdirSync(STYLES_DIR)
    .filter((name) => name.endsWith(".css"))
    .sort()
    .map((name) => path.join(STYLES_DIR, name));
}

function stripCssComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "");
}

/**
 * Extract top-level rule blocks (`selector { body }`) matching `.v3-mode-switch`.
 * Intentionally inspects every CSS file so an unscoped late rule like
 * `.v3-mode-switch { display: grid; grid-template-columns: 1fr 1fr; }`
 * (which broke 3-button FileViewer `预览 / 源码 / 编辑` into 2 rows in e08a7beb)
 * can never silently clobber the single-row inline-flex control again.
 */
function findModeSwitchRules(css: string): Array<{ selector: string; body: string }> {
  const cleaned = stripCssComments(css);
  const rules: Array<{ selector: string; body: string }> = [];
  const re = /([^{}@]+)\{([^{}]+)\}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(cleaned)) !== null) {
    const selector = match[1]!.trim();
    const body = match[2]!.trim();
    if (/\.v3-mode-switch\b/.test(selector)) {
      rules.push({ selector, body });
    }
  }
  return rules;
}

test("unscoped .v3-mode-switch must remain single-row inline-flex and never be overridden with 2-col grid", () => {
  const unscopedGridOverrides: string[] = [];
  let foundBaseInlineFlex = false;

  for (const file of listCssFiles()) {
    const rel = path.relative(DESKTOP_ROOT, file);
    const rules = findModeSwitchRules(fs.readFileSync(file, "utf8"));
    for (const rule of rules) {
      const selectors = rule.selector.split(",").map((s) => s.trim());
      const isUnscoped = selectors.some((s) => s === ".v3-mode-switch");
      if (!isUnscoped) continue;
      if (/display\s*:\s*grid\b|grid-template-columns\s*:|flex-wrap\s*:\s*wrap\b/i.test(rule.body)) {
        unscopedGridOverrides.push(`${rel}: ${rule.selector} { ${rule.body} }`);
      }
      if (/display\s*:\s*inline-flex\b/i.test(rule.body) && /flex-wrap\s*:\s*nowrap\b/i.test(rule.body)) {
        foundBaseInlineFlex = true;
      }
    }
  }

  assert.deepEqual(
    unscopedGridOverrides,
    [],
    `Unscoped .v3-mode-switch grid/wrap override would wrap 3-item file mode switch onto 2 rows:\n${unscopedGridOverrides.join("\n")}`,
  );
  assert.ok(foundBaseInlineFlex, "shell.css must define .v3-mode-switch with display: inline-flex and flex-wrap: nowrap");
});

test("FileViewer standalone header segmented toggle and pane header 3-button mode switch enforce nowrap", () => {
  const appCss = readDesktop("src/styles/app.css");
  const shellWork = readDesktop("src/shell/ShellWork.tsx");

  assert.match(
    appCss,
    /\.viewer-head\s+\.segmented\s*\{[^}]*flex-wrap\s*:\s*nowrap/s,
    ".viewer-head .segmented must stay single-row",
  );
  assert.match(
    shellWork,
    /className="v3-mode-switch"[^>]*aria-label="视图"[\s\S]*?源码[\s\S]*?编辑/,
    "ShellWork file header must keep 预览 / 源码 / 编辑 inside .v3-mode-switch",
  );
});
