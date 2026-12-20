/**
 * Permanent regression & static guardrail suite for Issue #98:
 * [Linux Desktop / WebKit2GTK] Single-core 96-110% CPU saturation, 130k-140k/s minor page faults,
 * and thermal throttling while ChatUI is in working state.
 *
 * Covers:
 * - I98-01: Cross-file audit of ALL desktop CSS `@keyframes` referenced by `infinite` animations:
 *   zero non-composited expensive properties (`background-position`, `box-shadow`, `filter`,
 *   `backdrop-filter`, `width`, `height`, `top`, `left`, `margin`, `padding`, `stroke-dashoffset`).
 * - I98-02: Elimination of `effortCosmicShift` `background-position` infinite repaint and
 *   `compact-trace.css` `steps(48)` 32Hz shimmer storm; `contain: layout paint style` paint
 *   isolation on working indicators/spinners/shimmers; Linux WebKit2GTK (`html[data-platform="linux-webkit"]`),
 *   inactive window (`data-window-inactive="true"`), and `prefers-reduced-motion: reduce` rules.
 * - I98-03: Rust `linux_env.rs` / `main.rs` / `resources.rs` / `diagnostics.rs` & docs invariants:
 *   1 MiB `MALLOC_MMAP_THRESHOLD_` default (1048576), explicit user override & escape hatch,
 *   legacy Issue #40 aggressive wrapper env detection (4 classes) & NVIDIA + X11 `WEBKIT_DISABLE_DMABUF_RENDERER=1` advice.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const THIS_FILE = path.resolve(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(THIS_FILE), "../..");
const STYLES_DIR = path.resolve(REPO_ROOT, "apps/desktop/src/styles");
const TAURI_SRC_DIR = path.resolve(REPO_ROOT, "apps/desktop/src-tauri/src");
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const FORBIDDEN_INFINITE_KEYFRAME_PROPS = new Set([
  "background-position",
  "background-position-x",
  "background-position-y",
  "background-size",
  "background-color",
  "background",
  "box-shadow",
  "filter",
  "backdrop-filter",
  "width",
  "height",
  "top",
  "left",
  "right",
  "bottom",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border-width",
  "stroke-dashoffset",
]);

const ALLOWED_COMPOSITED_KEYFRAME_PROPS = new Set([
  "transform",
  "opacity",
  "visibility",
  "animation-timing-function",
]);

interface KeyframeDef {
  file: string;
  name: string;
  line: number;
  properties: string[];
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractKeyframes(css: string, file: string): KeyframeDef[] {
  const out: KeyframeDef[] = [];
  const kfRe = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = kfRe.exec(css)) !== null) {
    const name = m[1]!;
    const line = css.slice(0, m.index).split("\n").length;
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < css.length && depth > 0) {
      if (css[i] === "{") depth += 1;
      else if (css[i] === "}") depth -= 1;
      i += 1;
    }
    const body = stripCssComments(css.slice(m.index + m[0].length, i - 1));
    const props = new Set<string>();
    for (const block of body.matchAll(/\{([^{}]*)\}/g)) {
      const decls = block[1] ?? "";
      for (const decl of decls.split(";")) {
        const colon = decl.indexOf(":");
        if (colon <= 0) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        if (!prop || prop.startsWith("--")) continue;
        props.add(prop);
      }
    }
    out.push({ file, name, line, properties: [...props] });
  }
  return out;
}

function findInfiniteKeyframeViolations(files: Array<{ file: string; css: string }>): Array<{
  file: string;
  name: string;
  line: number;
  badProps: string[];
}> {
  const defsByName = new Map<string, KeyframeDef[]>();
  for (const { file, css } of files) {
    for (const def of extractKeyframes(css, file)) {
      const list = defsByName.get(def.name) ?? [];
      list.push(def);
      defsByName.set(def.name, list);
    }
  }

  const infiniteNames = new Set<string>();
  const allNames = [...defsByName.keys()];
  for (const { css } of files) {
    const clean = stripCssComments(css);
    for (const decl of clean.matchAll(/animation(?:-name)?\s*:([^;{}]+);/g)) {
      const val = decl[1] ?? "";
      if (!/\binfinite\b/.test(val)) continue;
      for (const name of allNames) {
        if (new RegExp(`(^|[\\s,])${name}([\\s,;]|$)`).test(val)) {
          infiniteNames.add(name);
        }
      }
    }
    for (const block of clean.matchAll(/\{([^{}]*animation-iteration-count\s*:\s*infinite[^{}]*)\}/g)) {
      const body = block[1] ?? "";
      for (const name of allNames) {
        if (new RegExp(`\\b${name}\\b`).test(body)) {
          infiniteNames.add(name);
        }
      }
    }
  }

  const violations: Array<{ file: string; name: string; line: number; badProps: string[] }> = [];
  for (const name of infiniteNames) {
    for (const def of defsByName.get(name) ?? []) {
      const badProps = def.properties.filter(
        (p) => FORBIDDEN_INFINITE_KEYFRAME_PROPS.has(p) || !ALLOWED_COMPOSITED_KEYFRAME_PROPS.has(p),
      );
      if (badProps.length > 0) {
        violations.push({ file: def.file, name: def.name, line: def.line, badProps });
      }
    }
  }
  return violations;
}

function readStyle(name: string): string {
  return readFileSync(path.join(STYLES_DIR, name), "utf8");
}

function extractCssRuleBodies(css: string, selectorFragment: string): string {
  const clean = stripCssComments(css);
  const bodies: string[] = [];
  let searchIdx = 0;
  while (searchIdx < clean.length) {
    const found = clean.indexOf(selectorFragment, searchIdx);
    if (found === -1) break;
    const openBrace = clean.indexOf("{", found);
    if (openBrace === -1) break;
    // Ensure no closing brace appears between fragment and openBrace (same selector prelude)
    const between = clean.slice(found, openBrace);
    if (!between.includes("}")) {
      let depth = 1;
      let i = openBrace + 1;
      while (i < clean.length && depth > 0) {
        if (clean[i] === "{") depth += 1;
        else if (clean[i] === "}") depth -= 1;
        i += 1;
      }
      bodies.push(clean.slice(openBrace + 1, i - 1));
    }
    searchIdx = found + selectorFragment.length;
  }
  return bodies.join("\n");
}

test("I98-01: Every desktop CSS @keyframes referenced by an infinite animation drives ONLY composited properties (zero non-composited repaints)", () => {
  const cssEntries = readdirSync(STYLES_DIR)
    .filter((f) => f.endsWith(".css"))
    .sort()
    .map((file) => ({ file, css: readFileSync(path.join(STYLES_DIR, file), "utf8") }));

  assert.ok(cssEntries.length >= 20, "expected full desktop styles directory");
  const violations = findInfiniteKeyframeViolations(cssEntries);
  assert.deepEqual(
    violations,
    [],
    `Found infinite @keyframes animating non-composited properties: ${JSON.stringify(violations, null, 2)}`,
  );

  // Mutation self-check: auditor must catch every forbidden non-composited infinite animation class.
  const adversarialCss = [
    "@keyframes badBg { 0% { background-position: 0% 50%; } 100% { background-position: 100% 50%; } }",
    "@keyframes badShadow { 0% { box-shadow: 0 0 2px red; } 100% { box-shadow: 0 0 8px red; } }",
    "@keyframes badFilter { 0% { filter: blur(1px); } 100% { filter: blur(4px); } }",
    "@keyframes badLayout { 0% { width: 10px; top: 0; margin-left: 0; padding: 2px; } 100% { width: 20px; top: 4px; margin-left: 2px; padding: 4px; } }",
    ".a { animation: badBg 2s linear infinite; }",
    ".b { animation: badShadow 2s ease infinite; }",
    ".c { animation: badFilter 2s ease infinite; }",
    ".d { animation: badLayout 2s ease infinite; }",
  ].join("\n");
  const caught = findInfiniteKeyframeViolations([{ file: "synthetic.css", css: adversarialCss }]);
  assert.equal(caught.length, 4, "auditor must catch all 4 adversarial non-composited infinite keyframes");
});

test("I98-02: ChatUI working indicators have paint containment, eliminate 32Hz shimmer & cosmic background-position, and throttle/pause on Linux WebKit & inactive windows", () => {
  const chatTools = readStyle("chat-tools.css");
  const compactTrace = readStyle("compact-trace.css");
  const shellCss = readStyle("shell.css");
  const appCss = readStyle("app.css");
  const statusCss = readStyle("status-indicator.css");
  const runtimeDockCss = readStyle("runtime-dock.css");
  const assistantCallCss = readStyle("assistant-call.css");
  const chatStreamCss = readStyle("chat-stream.css");

  // 1) effortCosmicShift no longer animates background-position; uses composited transform/opacity on ::before.
  const effortKf = extractKeyframes(chatTools, "chat-tools.css").find((k) => k.name === "effortCosmicShift");
  assert.ok(effortKf, "effortCosmicShift keyframe should exist as composited sheen");
  assert.equal(effortKf.properties.includes("background-position"), false);
  assert.ok(effortKf.properties.includes("transform"), "effortCosmicShift must animate transform");
  assert.match(chatTools, /\.effort-slider-track\.is-cosmic::before\s*\{/);

  // 2) compact-trace.css eliminates 32Hz steps(48) shimmer and hides shimmer decor on Linux WebKit & inactive window.
  assert.equal(/steps\s*\(\s*48\b/.test(compactTrace), false, "compact-trace.css must eliminate 32Hz steps(48) shimmer");
  assert.match(compactTrace, /html\[data-platform="linux-webkit"\]\s+\.ctv-shimmer-decor\s*\{[^}]*display:\s*none\s*!important;/s);
  assert.match(compactTrace, /:root\[data-window-inactive="true"\]\s+\.ctv-shimmer-decor/);
  assert.match(compactTrace, /@media\s*\(prefers-reduced-motion:\s*reduce\)/);

  // 3) Paint boundary containment (`contain: layout paint style`) on key working indicators/spinners/shimmers.
  const containmentTargets: Array<{ name: string; css: string; selector: string }> = [
    { name: "chat-tools .act-spin", css: chatTools, selector: ".act-spin" },
    { name: "chat-tools .chat-typing-dots", css: chatTools, selector: ".chat-typing-dots" },
    { name: "chat-tools .effort-slider-track.is-cosmic", css: chatTools, selector: ".effort-slider-track.is-cosmic" },
    { name: "chat-tools .effort-cosmic-stars", css: chatTools, selector: ".effort-cosmic-stars" },
    { name: "compact-trace .ctv-shimmer-root", css: compactTrace, selector: ".ctv-shimmer-root" },
    { name: "compact-trace .ctv-shimmer-decor", css: compactTrace, selector: ".ctv-shimmer-decor" },
    { name: "compact-trace .ctv-ds-row-live-dot", css: compactTrace, selector: ".ctv-ds-row-live-dot" },
    { name: "compact-trace .ctv-ds-footer-ic", css: compactTrace, selector: ".ctv-ds-footer-ic" },
    { name: "shell .v3-spinner", css: shellCss, selector: ".v3-spinner" },
    { name: "shell .v3-asst-status-eq", css: shellCss, selector: ".v3-asst-status-eq" },
    { name: "app .status-dot", css: appCss, selector: ".status-dot" },
    { name: "status-indicator .si-root", css: statusCss, selector: ".si-root" },
    { name: "runtime-dock .rt-pin-spin", css: runtimeDockCss, selector: ".rt-pin-spin" },
    { name: "assistant-call .asst-step-spinner", css: assistantCallCss, selector: ".asst-step-spinner" },
    { name: "assistant-call .asst-live-turn-indicator", css: assistantCallCss, selector: ".asst-live-turn-indicator" },
  ];
  for (const target of containmentTargets) {
    const body = extractCssRuleBodies(target.css, target.selector);
    assert.match(
      body,
      /contain:\s*layout\s+paint\s+style;/,
      `${target.name} must isolate repaints with "contain: layout paint style;"`,
    );
  }

  // 4) Linux WebKit low-framerate / pause & inactive-window pause rules exist across all ChatUI working stylesheets.
  for (const [label, css] of [
    ["chat-tools.css", chatTools],
    ["compact-trace.css", compactTrace],
    ["shell.css", shellCss],
    ["app.css", appCss],
    ["status-indicator.css", statusCss],
    ["runtime-dock.css", runtimeDockCss],
    ["assistant-call.css", assistantCallCss],
    ["chat-stream.css", chatStreamCss],
  ] as const) {
    assert.ok(
      css.includes('html[data-platform="linux-webkit"]'),
      `${label} must declare html[data-platform="linux-webkit"] throttling/pause rules`,
    );
    assert.ok(
      css.includes('[data-window-inactive="true"]'),
      `${label} must declare [data-window-inactive="true"] background pause/detach rules`,
    );
  }

  // 5) App.tsx & DesktopShell.tsx wire `linux-webkit` platform tagging and `data-window-inactive="true"`.
  const appTsx = readFileSync(path.resolve(REPO_ROOT, "apps/desktop/src/App.tsx"), "utf8");
  const shellTsx = readFileSync(path.resolve(REPO_ROOT, "apps/desktop/src/shell/DesktopShell.tsx"), "utf8");
  assert.match(appTsx, /resolveDocumentPlatformAttr\(/);
  assert.match(shellTsx, /dataset\.windowInactive\s*=\s*"true"/);
});

test("I98-03: Rust Linux allocator 1 MiB default, legacy Issue #40 env var detector, telemetry wiring, and Linux docs invariants", () => {
  const linuxEnvRs = readFileSync(path.join(TAURI_SRC_DIR, "linux_env.rs"), "utf8");
  const mainRs = readFileSync(path.join(TAURI_SRC_DIR, "main.rs"), "utf8");
  const resourcesRs = readFileSync(path.join(TAURI_SRC_DIR, "resources.rs"), "utf8");
  const diagnosticsRs = readFileSync(path.join(TAURI_SRC_DIR, "diagnostics.rs"), "utf8");
  const updatesDoc = readFileSync(path.resolve(REPO_ROOT, "docs/deploy/updates.md"), "utf8");

  // 1) Semantic 1 MiB default constant and pure functions exist in linux_env.rs.
  assert.match(linuxEnvRs, /pub\s+const\s+LINUX_DEFAULT_MALLOC_MMAP_THRESHOLD_BYTES:\s*u64\s*=\s*1024\s*\*\s*1024;/);
  assert.match(linuxEnvRs, /pub\s+fn\s+resolve_linux_malloc_mmap_threshold\b/);
  assert.match(linuxEnvRs, /pub\s+fn\s+detect_legacy_linux_webkit_env_warnings\b/);
  assert.ok(linuxEnvRs.includes("WEBKIT_DISABLE_COMPOSITING_MODE"));
  assert.ok(linuxEnvRs.includes("MALLOC_TRIM_THRESHOLD_"));
  assert.ok(linuxEnvRs.includes("LD_PRELOAD"));
  assert.ok(linuxEnvRs.includes("MALLOC_MMAP_THRESHOLD_"));
  assert.ok(linuxEnvRs.includes("WEBKIT_DISABLE_DMABUF_RENDERER=1"));
  assert.equal(EMOJI_RE.test(linuxEnvRs), false, "linux_env.rs must contain zero emojis");

  // 2) main.rs no longer hardcodes "65536" and delegates to resolve_linux_malloc_mmap_threshold + warnings.
  assert.equal(mainRs.includes('"65536"'), false, "main.rs must not hardcode legacy 65536 MALLOC_MMAP_THRESHOLD_");
  assert.ok(mainRs.includes("MALLOC_MMAP_THRESHOLD_"), "main.rs must preserve MALLOC_MMAP_THRESHOLD_ wiring");
  assert.ok(mainRs.includes("HERDR_POCKET_DISABLE_LINUX_MALLOC_TUNE"), "main.rs must preserve escape hatch");
  assert.ok(mainRs.includes("resolve_linux_malloc_mmap_threshold"));
  assert.ok(mainRs.includes("collect_current_linux_webkit_env_warnings"));

  // 3) resources.rs & diagnostics.rs surface structured legacy warnings in Usage, sys.resources, and diagnostics bundle.
  assert.ok(resourcesRs.includes("linux_env_warnings"));
  assert.ok(resourcesRs.includes("linuxEnvWarnings"));
  assert.ok(resourcesRs.includes("collect_current_linux_webkit_env_warnings"));
  assert.ok(diagnosticsRs.includes("linuxWebkitEnv"));

  // 4) Linux docs document 1 MiB default, legacy cleanup, and NVIDIA + X11 DMABUF recommendation.
  assert.ok(updatesDoc.includes("MALLOC_MMAP_THRESHOLD_=1048576"));
  assert.ok(updatesDoc.includes("HERDR_POCKET_DISABLE_LINUX_MALLOC_TUNE=1"));
  assert.ok(updatesDoc.includes("WEBKIT_DISABLE_COMPOSITING_MODE=1"));
  assert.ok(updatesDoc.includes("WEBKIT_DISABLE_DMABUF_RENDERER=1"));
  assert.equal(EMOJI_RE.test(updatesDoc), false, "docs/deploy/updates.md must contain zero emojis");
});
