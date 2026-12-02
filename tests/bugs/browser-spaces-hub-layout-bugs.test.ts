/**
 * Failing-first layout & visual-parity TDD regression suite for `BrowserSpacesHub`.
 *
 * Reproduces visual geometry, containment, sparse-grid sizing, theme-token blue bleed,
 * blank-page white preview, header control alignment, and multi-count stress bugs in:
 *   - `apps/desktop/src/components/BrowserSpacesHub.tsx`
 *   - `apps/desktop/src/styles/browser-hub.css`
 *   - `apps/desktop/src/styles/tokens.css`
 *   - `apps/desktop/src/views/WorkbenchView.tsx`
 *
 * Paired bug ledger:
 *   - `tests/bugs/browser-spaces-hub-layout-bugs.md`
 *
 * Run standalone from repository root (zero external loader required):
 *   node --test tests/bugs/browser-spaces-hub-layout-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { afterEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT_URL = new URL("../../", import.meta.url);
const DESKTOP_PKG_URL = new URL("../../apps/desktop/package.json", import.meta.url);
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const THIS_FILE_URL = import.meta.url;

const desktopRequire = createRequire(DESKTOP_PKG_URL);
const ts = desktopRequire("typescript") as typeof import("typescript");

// Self-contained Node ESM hook so plain `node --test tests/bugs/browser-spaces-hub-layout-bugs.test.ts`
// resolves `@herdr-pocket/protocol`, desktop packages (`react`, `react-dom`, `lucide-react`, `@radix-ui/*`),
// extensionless `.ts`/`.tsx` imports, CSS stubs, and TSX transpilation cleanly from repo root.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return nextResolve(PROTOCOL_ENTRY_URL, context);
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z0-9]+$/i.test(specifier) &&
      context.parentURL
    ) {
      const base = new URL(specifier, context.parentURL);
      for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const candidate = new URL(base.href + suffix);
        if (existsSync(fileURLToPath(candidate))) {
          return nextResolve(candidate.href, context);
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND") {
        return nextResolve(specifier, { ...context, parentURL: DESKTOP_PKG_URL.href });
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "export default '';" };
    }
    if (
      (url.endsWith(".tsx") || url.endsWith(".ts")) &&
      !url.includes("/node_modules/") &&
      url !== THIS_FILE_URL
    ) {
      const filePath = fileURLToPath(url);
      const sourceText = readFileSync(filePath, "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: filePath,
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

const React = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const { liveStore } = await import("../../apps/desktop/src/lib/store.ts");
const { ToastProvider } = await import("../../apps/desktop/src/components/PocketUI.tsx");
const { BrowserSpacesHub, browserHubCacheStore } = await import(
  "../../apps/desktop/src/components/BrowserSpacesHub.tsx"
);
const { shellStore } = await import("../../apps/desktop/src/shell/shellStore.ts");

type HubSpaceEntry = import("../../apps/desktop/src/components/BrowserSpacesHub.tsx").HubSpaceEntry;

const HUB_TSX_PATH = fileURLToPath(new URL("apps/desktop/src/components/BrowserSpacesHub.tsx", REPO_ROOT_URL));
const HUB_CSS_PATH = fileURLToPath(new URL("apps/desktop/src/styles/browser-hub.css", REPO_ROOT_URL));
const TOKENS_CSS_PATH = fileURLToPath(new URL("apps/desktop/src/styles/tokens.css", REPO_ROOT_URL));
const WORKBENCH_TSX_PATH = fileURLToPath(new URL("apps/desktop/src/views/WorkbenchView.tsx", REPO_ROOT_URL));

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (mulberry32) — fully reproducible
// ---------------------------------------------------------------------------

function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Lightweight Deterministic CSS Rule & Color Parser
// ---------------------------------------------------------------------------

interface CssRule {
  selectors: string[];
  declarations: Record<string, string>;
  mediaMaxWidth: number | null;
  mediaHoverNone: boolean;
  mediaRaw: string | null;
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function normalizeSelector(sel: string): string {
  return sel.trim().replace(/\s+/g, " ");
}

function parseDeclarations(body: string): Record<string, string> {
  const decls: Record<string, string> = {};
  let depth = 0;
  let start = 0;
  const pushPart = (raw: string) => {
    const colon = raw.indexOf(":");
    if (colon <= 0) return;
    const prop = raw.slice(0, colon).trim().toLowerCase();
    const val = raw.slice(colon + 1).trim();
    if (prop && val) decls[prop] = val;
  };
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    else if (ch === ";" && depth === 0) {
      pushPart(body.slice(start, i));
      start = i + 1;
    }
  }
  if (start < body.length) pushPart(body.slice(start));
  return decls;
}

function parseCssRules(rawCss: string, mediaRaw: string | null = null): CssRule[] {
  const css = mediaRaw === null ? stripCssComments(rawCss) : rawCss;
  const rules: CssRule[] = [];
  const mediaMaxMatch = mediaRaw ? /max-width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(mediaRaw) : null;
  const mediaMaxWidth = mediaMaxMatch ? Number(mediaMaxMatch[1]) : null;
  const mediaHoverNone = Boolean(mediaRaw && /hover\s*:\s*none/i.test(mediaRaw));

  let i = 0;
  const len = css.length;
  while (i < len) {
    while (i < len && /\s/.test(css[i]!)) i += 1;
    if (i >= len) break;

    const braceIdx = css.indexOf("{", i);
    if (braceIdx < 0) break;
    const prelude = css.slice(i, braceIdx).trim();

    let depth = 1;
    let j = braceIdx + 1;
    while (j < len && depth > 0) {
      if (css[j] === "{") depth += 1;
      else if (css[j] === "}") depth -= 1;
      j += 1;
    }
    const block = css.slice(braceIdx + 1, j - 1);
    i = j;

    if (prelude.startsWith("@media")) {
      const cond = prelude.slice("@media".length).trim();
      rules.push(...parseCssRules(block, cond));
      continue;
    }
    if (prelude.startsWith("@")) {
      // Skip @keyframes, @font-face, etc.
      continue;
    }
    const selectors = prelude
      .split(",")
      .map(normalizeSelector)
      .filter(Boolean);
    if (!selectors.length) continue;
    rules.push({
      selectors,
      declarations: parseDeclarations(block),
      mediaMaxWidth,
      mediaHoverNone,
      mediaRaw,
    });
  }
  return rules;
}

function getEffectiveDeclarations(
  rules: CssRule[],
  targetSelectors: readonly string[],
  viewportWidth = 1440,
): Record<string, string> {
  const wanted = new Set(targetSelectors.map(normalizeSelector));
  const out: Record<string, string> = {};
  for (const rule of rules) {
    if (rule.mediaHoverNone) continue;
    if (rule.mediaRaw && rule.mediaMaxWidth === null) continue;
    if (rule.mediaMaxWidth !== null && viewportWidth > rule.mediaMaxWidth) continue;
    if (rule.selectors.some((s) => wanted.has(s))) {
      Object.assign(out, rule.declarations);
    }
  }
  return out;
}

function parsePx(value: string | undefined): number | null {
  if (!value) return null;
  const m = /^(-?\d+(?:\.\d+)?)px\b/.exec(value.trim());
  return m ? Number(m[1]) : null;
}

function parseAspectRatio(value: string | undefined): number | null {
  if (!value) return null;
  const frac = /^(\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(value.trim());
  if (frac) {
    const w = Number(frac[1]);
    const h = Number(frac[2]);
    return h > 0 ? w / h : null;
  }
  const num = Number(value.trim());
  return Number.isFinite(num) && num > 0 ? num : null;
}

function parseShorthandBoxSide(value: string | undefined, side: "top" | "right" | "bottom" | "left"): number {
  if (!value) return 0;
  const parts = value.trim().split(/\s+/).map((p) => parsePx(p) ?? 0);
  if (parts.length === 1) return parts[0]!;
  if (parts.length === 2) return side === "top" || side === "bottom" ? parts[0]! : parts[1]!;
  if (parts.length === 3) {
    if (side === "top") return parts[0]!;
    if (side === "bottom") return parts[2]!;
    return parts[1]!;
  }
  if (side === "top") return parts[0] ?? 0;
  if (side === "right") return parts[1] ?? 0;
  if (side === "bottom") return parts[2] ?? 0;
  return parts[3] ?? 0;
}

function parseBorderWidthPx(decls: Record<string, string>): number {
  if (decls["border-width"]) return parsePx(decls["border-width"]) ?? 0;
  if (decls["border"]) {
    if (/^(?:0|none)\b/i.test(decls["border"].trim())) return 0;
    const m = /(\d+(?:\.\d+)?)px/.exec(decls["border"]);
    return m ? Number(m[1]) : 0;
  }
  return 0;
}

function parseColumnGapPx(decls: Record<string, string>): number {
  if (decls["column-gap"]) return parsePx(decls["column-gap"]) ?? 0;
  if (decls["gap"]) {
    const parts = decls["gap"].trim().split(/\s+/);
    return parsePx(parts[1] ?? parts[0]) ?? 0;
  }
  return 0;
}

interface GridGeometry {
  columns: number;
  columnWidth: number;
  gap: number;
  totalUsedWidth: number;
}

function parseMinPxArg(raw: string): number {
  const s = raw.trim();
  if (s === "0") return 0;
  const m = /^(\d+(?:\.\d+)?)px$/.exec(s);
  return m ? Number(m[1]) : 0;
}

function evaluateGridTrackGeometry(
  templateCols: string,
  availableWidth: number,
  gap: number,
  itemCount: number,
): GridGeometry {
  const clean = templateCols.trim();
  const minArg = "(?:0|\\d+(?:\\.\\d+)?px)";

  // repeat(auto-fill|auto-fit, minmax(MIN, MAXpx|1fr))
  const autoMatch = new RegExp(
    `^repeat\\(\\s*(?:auto-fill|auto-fit)\\s*,\\s*minmax\\(\\s*(${minArg})\\s*,\\s*(?:(\\d+(?:\\.\\d+)?)px|1fr)\\s*\\)\\s*\\)$`,
  ).exec(clean);
  if (autoMatch) {
    const minPx = Math.max(1, parseMinPxArg(autoMatch[1]!));
    const maxPx = autoMatch[2] ? Number(autoMatch[2]) : null;
    const colsFit = Math.max(1, Math.floor((availableWidth + gap) / (minPx + gap)));
    const columns = Math.min(colsFit, Math.max(1, itemCount));
    const rawWidth = (availableWidth - gap * (colsFit - 1)) / colsFit;
    const columnWidth = maxPx !== null ? Math.min(maxPx, rawWidth) : rawWidth;
    return {
      columns,
      columnWidth,
      gap,
      totalUsedWidth: columns * columnWidth + Math.max(0, columns - 1) * gap,
    };
  }

  // repeat(N, minmax(MIN, MAXpx|1fr))
  const repeatMinmax = new RegExp(
    `^repeat\\(\\s*(\\d+)\\s*,\\s*minmax\\(\\s*(${minArg})\\s*,\\s*(?:(\\d+(?:\\.\\d+)?)px|1fr)\\s*\\)\\s*\\)$`,
  ).exec(clean);
  if (repeatMinmax) {
    const columns = Math.max(1, Number(repeatMinmax[1]));
    const maxPx = repeatMinmax[3] ? Number(repeatMinmax[3]) : null;
    const rawWidth = (availableWidth - gap * (columns - 1)) / columns;
    const columnWidth = maxPx !== null ? Math.min(maxPx, rawWidth) : rawWidth;
    return {
      columns,
      columnWidth,
      gap,
      totalUsedWidth: columns * columnWidth + Math.max(0, columns - 1) * gap,
    };
  }

  // repeat(N, 1fr | Xpx)
  const repeatSimple = /^repeat\(\s*(\d+)\s*,\s*(?:(\d+(?:\.\d+)?)px|1fr)\s*\)$/.exec(clean);
  if (repeatSimple) {
    const columns = Math.max(1, Number(repeatSimple[1]));
    const fixedPx = repeatSimple[2] ? Number(repeatSimple[2]) : null;
    const rawWidth = (availableWidth - gap * (columns - 1)) / columns;
    const columnWidth = fixedPx !== null ? fixedPx : rawWidth;
    return {
      columns,
      columnWidth,
      gap,
      totalUsedWidth: columns * columnWidth + Math.max(0, columns - 1) * gap,
    };
  }

  // Single track: minmax(0, 320px) or minmax(0, 1fr) or 1fr or 320px
  const singleMinmax = new RegExp(
    `^minmax\\(\\s*(${minArg})\\s*,\\s*(?:(\\d+(?:\\.\\d+)?)px|1fr)\\s*\\)$`,
  ).exec(clean);
  if (singleMinmax) {
    const maxPx = singleMinmax[2] ? Number(singleMinmax[2]) : null;
    const columnWidth = maxPx !== null ? Math.min(maxPx, availableWidth) : availableWidth;
    return { columns: 1, columnWidth, gap, totalUsedWidth: columnWidth };
  }
  const singlePx = /^(\d+(?:\.\d+)?)px$/.exec(clean);
  if (singlePx) {
    const columnWidth = Number(singlePx[1]);
    return { columns: 1, columnWidth, gap, totalUsedWidth: columnWidth };
  }
  if (clean === "1fr") {
    return { columns: 1, columnWidth: availableWidth, gap, totalUsedWidth: availableWidth };
  }

  throw new Error(`Unsupported grid-template-columns syntax in test evaluator: ${templateCols}`);
}

interface RgbColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseColorTokenValue(raw: string): RgbColor | null {
  const s = raw.trim();
  const hex3 = /^#([0-9a-f]{3})$/i.exec(s);
  if (hex3) {
    const h = hex3[1]!;
    return {
      r: parseInt(h[0]! + h[0]!, 16),
      g: parseInt(h[1]! + h[1]!, 16),
      b: parseInt(h[2]! + h[2]!, 16),
      a: 1,
    };
  }
  const hex6 = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(s);
  if (hex6) {
    const h = hex6[1]!;
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: hex6[2] ? parseInt(hex6[2], 16) / 255 : 1,
    };
  }
  const rgba = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d+(?:\.\d+)?))?\s*\)$/i.exec(
    s,
  );
  if (rgba) {
    return {
      r: Number(rgba[1]),
      g: Number(rgba[2]),
      b: Number(rgba[3]),
      a: rgba[4] !== undefined ? Number(rgba[4]) : 1,
    };
  }
  return null;
}

function isBlueHue(rgb: RgbColor): boolean {
  // Detects cobalt / sky / royal blue tints (e.g. #2563EB, #1D4ED8, #3B82F6, #EFF6FF, #60A5FA, #93C5FD)
  // while allowing neutral greys (r~=g~=b), warm pinks (r>b), and balanced off-whites.
  return rgb.b - rgb.r >= 14 && rgb.b > rgb.g && rgb.b >= 120;
}

function parseThemeTokens(tokensCss: string): { light: Record<string, string>; dark: Record<string, string> } {
  const rules = parseCssRules(tokensCss);
  const light: Record<string, string> = {};
  const dark: Record<string, string> = {};
  for (const rule of rules) {
    if (rule.mediaRaw) continue;
    const isLight = rule.selectors.some((s) => s === ":root" || s === ':root[data-theme="light"]');
    const isDark = rule.selectors.some((s) => s === ':root[data-theme="dark"]');
    for (const [k, v] of Object.entries(rule.declarations)) {
      if (!k.startsWith("--")) continue;
      if (isLight) light[k] = v;
      if (isDark) dark[k] = v;
    }
  }
  return { light, dark };
}

function extractReferencedVars(value: string | undefined): string[] {
  if (!value) return [];
  const out: string[] = [];
  const re = /var\(\s*(--[a-z0-9-]+)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(value)) !== null) {
    out.push(m[1]!);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Store Reset & Real SSR Harness for `<BrowserSpacesHub />`
// ---------------------------------------------------------------------------

function configureHubStores(opts?: { onlineHostCount?: 1 | 2 }): void {
  const hostCount = opts?.onlineHostCount ?? 2;
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: null,
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    panel: null,
    panelBySpace: {},
    panelWidth: 368,
    subagentAside: null,
    settings: null,
    palette: false,
    peek: null,
    browserHubOpen: true,
  });

  const devices: Record<string, any> = {
    "host-a": {
      id: "host-a",
      name: "workstation",
      kind: "host",
      platform: "darwin",
      online: true,
      createdAt: 1,
      lastSeenAt: 1,
    },
  };
  if (hostCount >= 2) {
    devices["host-b"] = {
      id: "host-b",
      name: "buildbox",
      kind: "host",
      platform: "linux",
      online: true,
      createdAt: 1,
      lastSeenAt: 1,
    };
  }

  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices,
    agents: {},
    spaces: {},
    direct: {},
    directMeta: {},
    hostProbeRttMs: {},
    rev: 1,
  });
  browserHubCacheStore.set({
    spacesByHost: {},
    enabledByHost: {},
    updatedAt: 0,
  });
}

function renderHubHtml(
  previewSpaces: HubSpaceEntry[],
  opts?: { onlineHostCount?: 1 | 2; disabledHostNames?: string[] },
): string {
  configureHubStores({ onlineHostCount: opts?.onlineHostCount ?? 2 });
  return renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(BrowserSpacesHub, {
        previewSpaces,
        ...(opts?.disabledHostNames ? { disabledHostNames: opts.disabledHostNames } : {}),
      }),
    ),
  );
}

function makeNativeBlankSpace(overrides?: Partial<HubSpaceEntry["space"]>): HubSpaceEntry {
  return {
    hostId: "host-a",
    hostName: "workstation",
    isLocalHost: true,
    engineKind: "native",
    space: {
      id: "bs-native-1",
      name: "新建浏览器空间",
      kind: "user",
      ownership: "user",
      pages: [{ label: "p1", title: "新标签页", url: "about:blank", active: true }],
      ...overrides,
    },
  };
}

function makeDeterministicSpaces(count: number, seed = 20261202): HubSpaceEntry[] {
  const rng = createSeededRng(seed);
  const templates: Array<() => HubSpaceEntry> = [
    () => ({
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      engineKind: "native",
      space: {
        id: "",
        name: "新建浏览器空间",
        kind: "user",
        ownership: "user",
        previewDataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        pages: [{ label: "p1", title: "新标签页", url: "about:blank", active: true }],
      },
    }),
    () => ({
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      engineKind: "native",
      space: {
        id: "",
        name: "日常文档与接口控制台（超长标题验证省略保护与容器对齐）",
        kind: "user",
        ownership: "user",
        previewDataUrl: "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
        pages: [{ label: "p1", title: "Docs Portal", url: "https://docs.example.com/guide", active: true }],
      },
    }),
    () => ({
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      engineKind: "ai",
      space: {
        id: "",
        name: "OAuth 授权确认",
        kind: "ai",
        ownership: "agentHandoff",
        handoffReason: "需要你完成扫码验证",
        pages: [{ label: "p1", title: "Sign in", url: "https://accounts.example.com/oauth", active: true }],
      },
    }),
    () => ({
      hostId: "host-a",
      hostName: "workstation",
      isLocalHost: true,
      engineKind: "ai",
      space: {
        id: "",
        name: "AI 调研空间",
        kind: "ai",
        ownership: "agentWorking",
        pages: [
          { label: "p1", title: "Home", url: "https://example.com/", active: false },
          { label: "p2", title: "Results", url: "https://example.com/search", active: true },
        ],
      },
    }),
    () => ({
      hostId: "host-b",
      hostName: "buildbox",
      isLocalHost: false,
      engineKind: "remote",
      space: {
        id: "",
        name: "无痕回归验证",
        kind: "user",
        ownership: "user",
        profileId: "ephemeral-iso-1",
        profileLabel: "临时隔离",
        pages: [{ label: "p1", title: "Staging", url: "https://staging.example.com/", active: true }],
      },
    }),
  ];

  const out: HubSpaceEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const pick = i === 0 ? 0 : Math.floor(rng() * templates.length);
    const entry = templates[pick]!();
    entry.space.id = `sp-${i + 1}`;
    if (i > 0) {
      entry.space.name = `${entry.space.name} #${i + 1}`;
    }
    out.push(entry);
  }
  return out;
}

function extractModalMaxWidth(html: string): number {
  const m = /class="pk-dialog bhub-dialog"[^>]*style="[^"]*max-width:\s*(\d+)px/i.exec(html);
  assert.ok(m, "Expected SSR .pk-dialog.bhub-dialog with inline max-width");
  return Number(m[1]);
}

function extractGridClasses(html: string): string[] {
  const m = /<div class="(bhub-grid[^"]*)"/.exec(html);
  assert.ok(m, "Expected .bhub-grid container in SSR markup");
  return m[1]!.trim().split(/\s+/);
}

function extractArticleCards(html: string): string[] {
  return html.match(/<article\b[^>]*class="bhub-card[^"]*"[\s\S]*?<\/article>/g) ?? [];
}

function extractAddCardHtml(html: string): string {
  const m = /<button\b[^>]*data-testid="browser-hub-add-card"[^>]*>[\s\S]*?<\/button>/.exec(html);
  assert.ok(m, 'Expected "+ 新建浏览器空间" button with data-testid="browser-hub-add-card"');
  return m[0]!;
}

function countNestedButtons(fragment: string): number {
  let depth = 0;
  let nested = 0;
  const tagRe = /<\/?button\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(fragment)) !== null) {
    if (m[0]!.startsWith("</")) {
      depth = Math.max(0, depth - 1);
    } else {
      if (depth > 0) nested += 1;
      depth += 1;
    }
  }
  return nested;
}

afterEach(() => {
  configureHubStores({ onlineHostCount: 2 });
});

// ---------------------------------------------------------------------------
// Failing-First Layout & Visual Parity Bug Suite
// ---------------------------------------------------------------------------

describe("BrowserSpacesHub Layout & Visual Parity Bugs (failing-first TDD)", () => {
  test("BUG-HUB-LAY-001a: flex-column <button> card wrappers and .ego-hub-card-ring must stretch to 100% column width so thumbnails never collapse to ~58%", () => {
    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    const rules = parseCssRules(hubCss);

    const cardMain = getEffectiveDeclarations(rules, [".bhub-card-main"]);
    const cardRing = getEffectiveDeclarations(rules, [".ego-hub-card-ring"]);
    const preview = getEffectiveDeclarations(rules, [".bhub-preview"]);
    const cardFoot = getEffectiveDeclarations(rules, [".bhub-card-foot"]);
    const newCard = getEffectiveDeclarations(rules, [".bhub-new-card"]);

    assert.equal(cardMain["display"], "flex", ".bhub-card-main must remain a flex container");
    assert.equal(cardMain["flex-direction"], "column", ".bhub-card-main must stack preview and footer vertically");
    assert.equal(cardMain["width"], "100%", ".bhub-card-main must span 100% of .bhub-card");
    assert.equal(
      cardMain["align-items"],
      "stretch",
      "WebKit/Blink UA stylesheets set `button { align-items: flex-start }`; `.bhub-card-main` MUST explicitly declare `align-items: stretch` so `.ego-hub-card-ring` and `.bhub-card-foot` never shrink-wrap",
    );

    assert.equal(
      cardRing["width"],
      "100%",
      "`.ego-hub-card-ring` MUST declare `width: 100%` so the thumbnail frame fills the full grid column instead of collapsing to a 320px native snapshot intrinsic width",
    );
    assert.equal(
      cardFoot["width"],
      "100%",
      "`.bhub-card-foot` MUST declare `width: 100%` so `justify-content: space-between` aligns title and source badge across the full card width",
    );
    assert.equal(
      newCard["width"],
      "100%",
      "`.bhub-new-card` MUST declare `width: 100%` so the add-space button fills its grid column",
    );
    assert.equal(
      newCard["align-items"],
      "stretch",
      "`.bhub-new-card` is a flex-column `<button>` and MUST explicitly declare `align-items: stretch`",
    );

    // Preview aspect-ratio & full-width contract
    assert.equal(preview["width"], "100%", "`.bhub-preview` must span 100% of its ring wrapper");
    const aspect = parseAspectRatio(preview["aspect-ratio"]);
    assert.ok(
      aspect !== null && aspect >= 1.4 && aspect <= 1.9,
      `".bhub-preview" must define a clean landscape aspect-ratio (expected 1.4..1.9, got ${preview["aspect-ratio"] ?? "unset"})`,
    );
    assert.equal(
      parsePx(preview["max-width"]),
      null,
      "`.bhub-preview` must not impose a narrow fixed pixel max-width inside its card",
    );

    // Deterministic WebKit flex-column geometry simulation:
    // Native WKSnapshotConfiguration captures thumbnails at 320pt width inside a 542px or 300px column.
    for (const columnWidth of [542, 300]) {
      const snapshotIntrinsicWidth = 320;
      const ringInsetX =
        parseShorthandBoxSide(cardRing["padding"], "left") +
        parseShorthandBoxSide(cardRing["padding"], "right") +
        parseBorderWidthPx(cardRing) * 2;
      // Under WebKit UA stylesheet, `<button>` defaults to `align-items: flex-start` unless overridden.
      const effectiveMainAlign = cardMain["align-items"] ?? "flex-start";
      const ringStretches = effectiveMainAlign === "stretch" || cardRing["width"] === "100%";
      const computedRingWidth = ringStretches ? columnWidth : Math.min(columnWidth, snapshotIntrinsicWidth + ringInsetX);
      const footStretches = effectiveMainAlign === "stretch" || cardFoot["width"] === "100%";
      const computedFootWidth = footStretches ? columnWidth : Math.min(columnWidth, 148);

      assert.ok(
        computedRingWidth / columnWidth >= 0.99,
        `Simulated thumbnail ring collapsed to ${computedRingWidth}px / ${columnWidth}px (${Math.round((computedRingWidth / columnWidth) * 100)}%) instead of 100%`,
      );
      assert.ok(
        computedFootWidth / columnWidth >= 0.99,
        `Simulated card footer collapsed to ${computedFootWidth}px / ${columnWidth}px instead of spanning 100%`,
      );
    }
  });

  test("BUG-HUB-LAY-001b: [分屏] and [删除] quick actions must stay visually contained inside the preview frame with zero detached floating gap", () => {
    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    const rules = parseCssRules(hubCss);

    const cardMain = getEffectiveDeclarations(rules, [".bhub-card-main"]);
    const cardRing = getEffectiveDeclarations(rules, [".ego-hub-card-ring"]);
    const actions = getEffectiveDeclarations(rules, [".bhub-card-actions"]);

    // Verify real SSR card DOM structure
    const html = renderHubHtml([makeNativeBlankSpace()]);
    const cards = extractArticleCards(html);
    assert.equal(cards.length, 1, "Expected exactly 1 space card");
    const cardHtml = cards[0]!;
    assert.equal(countNestedButtons(cardHtml), 0, "Space card must never nest <button> inside <button>");
    assert.match(cardHtml, /class="bhub-card-actions"/, "Card must render .bhub-card-actions");
    assert.match(cardHtml, /分屏/, "Card quick actions must include 分屏 button");
    assert.match(cardHtml, /aria-label="删除空间 新建浏览器空间"/, "Card quick actions must include accessible delete button");

    const ringTopInset =
      parseShorthandBoxSide(cardRing["padding"], "top") + parseBorderWidthPx(cardRing);
    const ringRightInset =
      parseShorthandBoxSide(cardRing["padding"], "right") + parseBorderWidthPx(cardRing);
    const ringTotalX =
      parseShorthandBoxSide(cardRing["padding"], "left") +
      parseShorthandBoxSide(cardRing["padding"], "right") +
      parseBorderWidthPx(cardRing) * 2;

    const columnWidth = 542;
    const effectiveMainAlign = cardMain["align-items"] ?? "flex-start";
    const ringStretches = effectiveMainAlign === "stretch" || cardRing["width"] === "100%";
    const renderedRingRightEdge = ringStretches ? columnWidth : Math.min(columnWidth, 320 + ringTotalX);
    const renderedPreviewRightEdge = renderedRingRightEdge - ringRightInset;

    if (actions["position"] === "absolute") {
      const actionsRight = parsePx(actions["right"] ?? actions["inset-inline-end"]);
      const actionsTop = parsePx(actions["top"] ?? actions["inset-block-start"]);
      assert.ok(actionsRight !== null && actionsTop !== null, ".bhub-card-actions absolute overlay must set numeric top/right px");

      const actionsRightEdge = columnWidth - actionsRight;
      const floatingGapOutsidePreview = Math.max(0, actionsRightEdge - renderedPreviewRightEdge);
      assert.equal(
        floatingGapOutsidePreview,
        0,
        `Quick actions float ${floatingGapOutsidePreview}px outside the preview frame right edge (${renderedPreviewRightEdge}px vs actions right edge ${actionsRightEdge}px)`,
      );

      // Even after full-width stretch, actions anchored to .bhub-card must clear .ego-hub-card-ring's
      // outer padding+border (5px) by at least 6px so they sit cleanly inside .bhub-preview (not kissing its border at 3px).
      const innerRightMargin = actionsRight - ringRightInset;
      const innerTopMargin = actionsTop - ringTopInset;
      assert.ok(
        innerRightMargin >= 6 && innerTopMargin >= 6,
        `Absolute .bhub-card-actions (top:${actionsTop}px, right:${actionsRight}px) must sit >= 6px inside .bhub-preview after clearing .ego-hub-card-ring inset (${ringTopInset}px/${ringRightInset}px); actual inner margin is top:${innerTopMargin}px, right:${innerRightMargin}px`,
      );
    } else {
      // Non-absolute footer/in-flow containment also satisfies containment cleanly.
      assert.ok(
        ringStretches,
        "Even with in-flow action placement, the preview ring must stretch to 100% card width",
      );
    }
  });

  test("BUG-HUB-LAY-002a: sparse 1- and 2-space grids must cap desktop card track width <= 340px even with multi-host selector on 1440px+ viewports", () => {
    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    const rules = parseCssRules(hubCss);
    const scrollDecls = getEffectiveDeclarations(rules, [".bhub-scroll"]);
    const scrollPadX =
      parseShorthandBoxSide(scrollDecls["padding"], "left") +
      parseShorthandBoxSide(scrollDecls["padding"], "right");

    const MAX_CARD_WIDTH_PX = 340;
    const MIN_CARD_WIDTH_PX = 220;

    // Scenario A: Real SSR renders with 2 online hosts (`showHostSelect === true`, matching user screenshot!)
    for (const spaceCount of [0, 1, 2, 3, 4]) {
      const spaces = makeDeterministicSpaces(spaceCount);
      const html = renderHubHtml(spaces, { onlineHostCount: 2 });
      const modalWidth = extractModalMaxWidth(html);
      const gridClasses = extractGridClasses(html);

      const selectorList = [".bhub-grid", ...gridClasses.filter((c) => c !== "bhub-grid").map((c) => `.bhub-grid.${c}`)];
      const gridDecls = getEffectiveDeclarations(rules, selectorList, 1440);
      const gap = parseColumnGapPx(gridDecls);
      const availableWidth = modalWidth - scrollPadX;
      const geom = evaluateGridTrackGeometry(
        gridDecls["grid-template-columns"] ?? "repeat(4, minmax(0, 1fr))",
        availableWidth,
        gap,
        spaceCount + 1,
      );

      assert.ok(
        geom.columnWidth <= MAX_CARD_WIDTH_PX,
        `With ${spaceCount} space(s) and 2 online hosts (modal=${modalWidth}px, class="${gridClasses.join(" ")}"), card column stretched to ${geom.columnWidth.toFixed(1)}px (max allowed ${MAX_CARD_WIDTH_PX}px)`,
      );
      assert.ok(
        geom.columnWidth >= MIN_CARD_WIDTH_PX,
        `With ${spaceCount} space(s), card column shrank below ${MIN_CARD_WIDTH_PX}px (${geom.columnWidth.toFixed(1)}px)`,
      );
    }

    // Scenario B: Even when the modal itself is 1140px wide (e.g., search active with 1-2 filtered results),
    // `.bhub-grid.is-two` and `.bhub-grid.is-three` MUST cap each column <= 340px rather than stretching into 542px slabs.
    for (const [variant, itemCount] of [
      [".bhub-grid.is-two", 2],
      [".bhub-grid.is-three", 3],
    ] as const) {
      const gridDecls = getEffectiveDeclarations(rules, [".bhub-grid", variant], 1440);
      const gap = parseColumnGapPx(gridDecls);
      const geom = evaluateGridTrackGeometry(
        gridDecls["grid-template-columns"] ?? "",
        1140 - scrollPadX,
        gap,
        itemCount,
      );
      assert.ok(
        geom.columnWidth <= MAX_CARD_WIDTH_PX,
        `${variant} inside an 1140px modal produces oversized ${geom.columnWidth.toFixed(1)}px tracks (must cap <= ${MAX_CARD_WIDTH_PX}px)`,
      );
    }
  });

  test("BUG-HUB-LAY-002b: '+ 新建浏览器空间' card must match space card outer ring framing, preview dimensions, and top-edge alignment", () => {
    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    const rules = parseCssRules(hubCss);

    const cardRing = getEffectiveDeclarations(rules, [".ego-hub-card-ring"]);
    const preview = getEffectiveDeclarations(rules, [".bhub-preview"]);
    const newCard = getEffectiveDeclarations(rules, [".bhub-new-card"]);
    const newPreview = getEffectiveDeclarations(rules, [".bhub-new-preview"]);

    // Identical preview aspect ratio & border radius
    const spaceAspect = parseAspectRatio(preview["aspect-ratio"]);
    const newAspect = parseAspectRatio(newPreview["aspect-ratio"]);
    assert.ok(spaceAspect !== null && newAspect !== null, "Both .bhub-preview and .bhub-new-preview must define aspect-ratio");
    assert.equal(
      Math.abs(spaceAspect - newAspect) < 0.001,
      true,
      `Aspect ratio mismatch: .bhub-preview=${preview["aspect-ratio"]} vs .bhub-new-preview=${newPreview["aspect-ratio"]}`,
    );
    assert.equal(
      preview["border-radius"],
      newPreview["border-radius"],
      `Border-radius mismatch: .bhub-preview=${preview["border-radius"]} vs .bhub-new-preview=${newPreview["border-radius"]}`,
    );

    // Outer ring framing parity in real SSR DOM
    const html = renderHubHtml([makeNativeBlankSpace()]);
    const addCardHtml = extractAddCardHtml(html);
    const hasRingWrapper = /class="[^"]*\bego-hub-card-ring\b[^"]*"/.test(addCardHtml);

    const ringTopInset =
      parseShorthandBoxSide(cardRing["padding"], "top") + parseBorderWidthPx(cardRing);
    const ringSideInset =
      parseShorthandBoxSide(cardRing["padding"], "left") +
      parseShorthandBoxSide(cardRing["padding"], "right") +
      parseBorderWidthPx(cardRing) * 2;

    const newCardTopInset = hasRingWrapper
      ? ringTopInset
      : parseShorthandBoxSide(newCard["padding"], "top") + parseBorderWidthPx(newCard);
    const newCardSideInset = hasRingWrapper
      ? ringSideInset
      : parseShorthandBoxSide(newCard["padding"], "left") +
        parseShorthandBoxSide(newCard["padding"], "right") +
        parseBorderWidthPx(newCard) * 2;

    const colWidth = 300;
    const spacePreviewWidth = colWidth - ringSideInset;
    const spacePreviewHeight = spacePreviewWidth / spaceAspect;
    const addPreviewWidth = colWidth - newCardSideInset;
    const addPreviewHeight = addPreviewWidth / newAspect;

    assert.equal(
      newCardTopInset,
      ringTopInset,
      `Top-edge misalignment: regular space card preview starts at y=${ringTopInset}px (inside .ego-hub-card-ring) while '+ 新建浏览器空间' starts at y=${newCardTopInset}px`,
    );
    assert.equal(
      addPreviewWidth,
      spacePreviewWidth,
      `Preview width mismatch: regular space preview is ${spacePreviewWidth}px while '+ 新建浏览器空间' preview is ${addPreviewWidth}px`,
    );
    assert.ok(
      Math.abs(addPreviewHeight - spacePreviewHeight) < 0.1,
      `Preview height mismatch: regular space preview is ${spacePreviewHeight.toFixed(2)}px while '+ 新建浏览器空间' preview is ${addPreviewHeight.toFixed(2)}px`,
    );
  });

  test("BUG-HUB-LAY-003: hub CSS/TSX must contain zero hardcoded blue and resting '+ 新建浏览器空间' / quick actions / dialog chrome must not resolve to cobalt blue", () => {
    const hubTsx = readFileSync(HUB_TSX_PATH, "utf8");
    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    const tokensCss = readFileSync(TOKENS_CSS_PATH, "utf8");

    // 1. Zero hardcoded blue hex/rgb literals anywhere in BrowserSpacesHub.tsx or browser-hub.css
    const rawColorRe = /#[0-9a-f]{3,8}\b|rgba?\(\s*\d+\s*,\s*\d+\s*,\s*\d+(?:\s*,\s*[\d.]+)?\s*\)/gi;
    const hardcodedBlues: string[] = [];
    for (const [label, content] of [
      ["BrowserSpacesHub.tsx", hubTsx],
      ["browser-hub.css", stripCssComments(hubCss)],
    ] as const) {
      let m: RegExpExecArray | null;
      rawColorRe.lastIndex = 0;
      while ((m = rawColorRe.exec(content)) !== null) {
        const parsed = parseColorTokenValue(m[0]!);
        if (parsed && isBlueHue(parsed)) {
          hardcodedBlues.push(`${label}: ${m[0]}`);
        }
      }
    }
    assert.deepEqual(
      hardcodedBlues,
      [],
      `Found hardcoded blue colors in BrowserSpacesHub sources: ${hardcodedBlues.join(", ")}`,
    );

    // 2. Resolved-token check against active default tokens.css (Light + Dark):
    // In minimal-white (tokens.css default), --line-pink, --accent-soft, and --accent-text resolve to cobalt blue.
    // Resting (non-hover) chrome on `+ 新建浏览器空间`, quick buttons, and hub dialog frame must NOT resolve to blue!
    const rules = parseCssRules(hubCss);
    const themeTokens = parseThemeTokens(tokensCss);

    const restingTargets: Array<{ selector: string; props: string[] }> = [
      { selector: ".bhub-new-preview", props: ["border", "border-color", "background", "background-color", "color"] },
      { selector: ".bhub-new-plus", props: ["border", "border-color", "background", "background-color", "color"] },
      { selector: ".bhub-quick-btn", props: ["border", "border-color", "background", "background-color", "color"] },
      { selector: ".pk-dialog.bhub-dialog", props: ["border", "border-color"] },
    ];

    const blueTokenFindings: string[] = [];
    for (const target of restingTargets) {
      const decls = getEffectiveDeclarations(rules, [target.selector]);
      for (const prop of target.props) {
        const val = decls[prop];
        if (!val) continue;
        const vars = extractReferencedVars(val);
        for (const varName of vars) {
          for (const mode of ["light", "dark"] as const) {
            const resolved = themeTokens[mode][varName];
            const rgb = resolved ? parseColorTokenValue(resolved) : null;
            if (rgb && isBlueHue(rgb)) {
              blueTokenFindings.push(
                `${target.selector} { ${prop}: ${val} } -> ${varName}=${resolved} (${mode}) resolves to cobalt blue`,
              );
            }
          }
        }
      }
    }

    assert.deepEqual(
      blueTokenFindings,
      [],
      `Resting BrowserSpacesHub surfaces resolve to cobalt blue under default tokens.css:\n${blueTokenFindings.join("\n")}`,
    );

    // 3. Hover/focus accents must remain token-driven via --primary / --on-primary (adapts cleanly across minimal-white, blush-pink, and dark themes)
    const newPreviewHover = getEffectiveDeclarations(rules, [".bhub-new-card:hover .bhub-new-preview"]);
    const newPlusHover = getEffectiveDeclarations(rules, [".bhub-new-card:hover .bhub-new-plus"]);
    assert.match(
      `${newPreviewHover["border-color"] ?? ""} ${newPreviewHover["border"] ?? ""}`,
      /var\(--primary\)/,
      ".bhub-new-card:hover .bhub-new-preview must accent border via var(--primary)",
    );
    assert.match(
      `${newPlusHover["background"] ?? ""} ${newPlusHover["background-color"] ?? ""}`,
      /var\(--primary\)/,
      ".bhub-new-card:hover .bhub-new-plus must accent circle via var(--primary)",
    );
  });

  test("BUG-HUB-LAY-004a: blank/new-tab spaces (about:blank or empty URL) must render structured .bhub-preview-fallback chrome instead of a blank white screenshot <img>", () => {
    const blankWhiteJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";

    // 1. Space without previewDataUrl -> renders structured fallback chrome
    const noPreviewHtml = renderHubHtml([makeNativeBlankSpace({ id: "sp-no-img", previewDataUrl: undefined })]);
    assert.match(noPreviewHtml, /class="bhub-preview-fallback"/);
    assert.match(noPreviewHtml, /class="bhub-preview-chrome"/);
    assert.match(noPreviewHtml, /class="bhub-preview-dots"/);
    assert.match(noPreviewHtml, /class="bhub-preview-domain[^"]*">起始页<\/span>/);
    assert.match(noPreviewHtml, /class="bhub-preview-page-title"/);
    assert.match(noPreviewHtml, /class="bhub-preview-url[^"]*"/);

    // 2. Newly created native space on about:blank WITH a stale/blank white WKWebView previewDataUrl
    // (exact reproduction of the blank white rounded rectangle in the user's screenshot!)
    const blankWithSnapHtml = renderHubHtml([
      makeNativeBlankSpace({
        id: "sp-blank-snap",
        name: "新建浏览器空间",
        previewDataUrl: blankWhiteJpeg,
        pages: [{ label: "p1", title: "新标签页", url: "about:blank", active: true }],
      }),
    ]);
    assert.equal(
      /<img\b[^>]*class="bhub-preview-img"/.test(blankWithSnapHtml),
      false,
      "A blank/new-tab space (url=about:blank) must NOT render a blank-white previewDataUrl <img>; it must show the structured .bhub-preview-fallback placeholder",
    );
    assert.match(
      blankWithSnapHtml,
      /class="bhub-preview-fallback"/,
      "Blank/new-tab space must render structured .bhub-preview-fallback chrome",
    );
    assert.match(
      blankWithSnapHtml,
      /class="bhub-preview-domain[^"]*">起始页<\/span>/,
      "Blank/new-tab fallback must show 起始页 domain chip",
    );

    // 3. Real navigated space WITH previewDataUrl MUST still render its live screenshot <img>
    const navigatedHtml = renderHubHtml([
      makeNativeBlankSpace({
        id: "sp-navigated",
        name: "示例门户",
        previewDataUrl: blankWhiteJpeg,
        pages: [{ label: "p1", title: "Portal", url: "https://portal.example.com/", active: true }],
      }),
    ]);
    assert.match(
      navigatedHtml,
      new RegExp(`<img\\b[^>]*class="bhub-preview-img"[^>]*src="${blankWhiteJpeg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`),
      "A navigated space with a real URL and previewDataUrl must keep rendering its preview <img>",
    );

    // 4. WorkbenchView.tsx loaded-event capture must skip about:blank / file:// pages so blank white snapshots are never captured
    const workbenchSrc = readFileSync(WORKBENCH_TSX_PATH, "utf8");
    const loadedBlockMatch = /if\s*\(\s*e\.kind\s*===\s*"loaded"\s*&&\s*supported[\s\S]{0,420}captureNativeSpacePreview\(tab\.id\)/.exec(
      workbenchSrc,
    );
    assert.ok(loadedBlockMatch, "Expected WorkbenchView loaded-event captureNativeSpacePreview handler");
    assert.match(
      loadedBlockMatch[0]!,
      /about:blank|isBlankStart/,
      "WorkbenchView loaded-event preview capture must skip about:blank / blank-start tabs before calling captureNativeSpacePreview(tab.id)",
    );
  });

  test("BUG-HUB-LAY-004b: space card metadata row must span 100% card width with min-width:0 and truncate overflow protection", () => {
    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    const rules = parseCssRules(hubCss);

    const cardFoot = getEffectiveDeclarations(rules, [".bhub-card-foot"]);
    const cardFootLeft = getEffectiveDeclarations(rules, [".bhub-card-foot-left"]);
    const cardName = getEffectiveDeclarations(rules, [".bhub-card-name"]);
    const cardSource = getEffectiveDeclarations(rules, [".ego-card-source"]);

    assert.equal(cardFoot["width"], "100%", ".bhub-card-foot must span 100% of the card width");
    assert.equal(cardFoot["min-width"], "0", ".bhub-card-foot must set min-width: 0");
    assert.equal(cardFoot["justify-content"], "space-between", ".bhub-card-foot must push title left and source badge right");
    assert.equal(cardFootLeft["min-width"], "0", ".bhub-card-foot-left must set min-width: 0");
    assert.equal(cardName["min-width"], "0", ".bhub-card-name must set min-width: 0");
    assert.equal(cardSource["flex"], "none", ".ego-card-source badge must not collapse/wrap under long titles");

    const longName = "超长浏览器空间标题-用于验证单行省略与右侧原生引擎标签不挤压重叠-ABCDEFGHIJKLMNOPQRSTUVWXYZ-0123456789";
    const html = renderHubHtml([makeNativeBlankSpace({ id: "sp-long", name: longName })]);
    assert.match(
      html,
      /class="bhub-card-name truncate"/,
      ".bhub-card-name must carry .truncate class for ellipsis overflow protection",
    );
    assert.match(
      html,
      /class="ego-card-source truncate[^"]*"[^>]*>原生<\/span>/,
      ".ego-card-source must carry .truncate class and display 原生 badge",
    );
  });

  test("BUG-HUB-LAY-005: top header bar must align controls at uniform height, protect center overflow, omit dead chevron when filter cannot cycle, and use Pocket primitives only", () => {
    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    const rules = parseCssRules(hubCss);

    const head = getEffectiveDeclarations(rules, [".ego-hub-head"]);
    const left = getEffectiveDeclarations(rules, [".ego-hub-left"]);
    const center = getEffectiveDeclarations(rules, [".ego-hub-center"]);
    const right = getEffectiveDeclarations(rules, [".ego-hub-right"]);

    assert.equal(head["align-items"], "center", ".ego-hub-head must vertically center all 3 header slots");
    assert.equal(left["min-width"], "0", ".ego-hub-left must declare min-width: 0");
    assert.equal(center["min-width"], "0", ".ego-hub-center must declare min-width: 0 so long titles never push right icons out");
    assert.equal(right["min-width"], "0", ".ego-hub-right must declare min-width: 0");

    // Uniform toolbar control height across left/right header controls (<= 2px delta)
    const hostSelect = getEffectiveDeclarations(rules, [".bhub-host-select-trigger", ".ego-hub-left .bhub-host-select-trigger"]);
    const toolbarIcon = getEffectiveDeclarations(rules, [".bhub-toolbar-icon", ".ego-hub-right .bhub-toolbar-icon"]);
    const searchInput = getEffectiveDeclarations(rules, [".bhub-search-input", ".ego-hub-right .bhub-search-input"]);
    const filterSeg = getEffectiveDeclarations(rules, [".bhub-filter-seg", ".ego-hub-left .bhub-filter-seg"]);
    const filterBtn = getEffectiveDeclarations(rules, [".bhub-filter-btn", ".ego-hub-left .bhub-filter-btn"]);

    const selectH = parsePx(hostSelect["height"]);
    const iconH = parsePx(toolbarIcon["height"]);
    const searchH = parsePx(searchInput["height"]);
    const filterBtnH = parsePx(filterBtn["height"]);
    const filterSegPadY =
      parseShorthandBoxSide(filterSeg["padding"], "top") +
      parseShorthandBoxSide(filterSeg["padding"], "bottom");
    const filterSegBorderY = parseBorderWidthPx(filterSeg) * 2;
    const filterSegOuterH =
      parsePx(filterSeg["height"]) ?? (filterBtnH !== null ? filterBtnH + filterSegPadY + filterSegBorderY : null);

    assert.ok(
      selectH !== null && iconH !== null && searchH !== null && filterSegOuterH !== null,
      "Header controls must declare explicit pixel heights",
    );
    const heights = [selectH, iconH, searchH, filterSegOuterH];
    const maxDelta = Math.max(...heights) - Math.min(...heights);
    assert.ok(
      maxDelta <= 2,
      `Header toolbar control heights drift by ${maxDelta}px (select=${selectH}px, icon=${iconH}px, search=${searchH}px, filterSeg=${filterSegOuterH}px; expected <= 2px delta)`,
    );

    // Honest center title affordance: with 1 normal native space (handoffCount=0, workingCount=0),
    // clicking cycleFilter() is a no-op, so header center must NOT render an active clickable chevron trigger.
    const singleHtml = renderHubHtml([makeNativeBlankSpace()], { onlineHostCount: 2 });
    assert.match(singleHtml, /<h2 class="bhub-title">1 个浏览器空间<\/h2>/);
    const centerBlock = /<div class="ego-hub-center">([\s\S]*?)<\/div>/.exec(singleHtml)?.[1] ?? "";
    const hasActiveDeadChevron =
      /<button\b(?![^>]*\bdisabled\b)[^>]*class="ego-hub-title-btn"[^>]*>[\s\S]*?lucide-chevron-down/.test(
        centerBlock,
      );
    assert.equal(
      hasActiveDeadChevron,
      false,
      "When no handoff/working spaces exist (filter cannot cycle), .ego-hub-center must not render an enabled dropdown chevron button that performs a no-op on click",
    );

    // Pocket primitives & zero raw OS controls / zero emoji across multi-host + 8-space search view
    const denseHtml = renderHubHtml(makeDeterministicSpaces(8), { onlineHostCount: 2 });
    assert.match(denseHtml, /pk-select-trigger/, "Multi-host selector must render PocketSelect trigger");
    assert.match(denseHtml, /pk-input/, "8+ space hub search must render PocketInput");
    assert.match(denseHtml, /aria-label="浏览历史"/, "Header must include accessible History button");
    assert.match(denseHtml, /aria-label="刷新浏览器空间"/, "Header must include accessible Refresh button");
    assert.match(denseHtml, /aria-label="关闭浏览器空间总览"/, "Header must include accessible Close button");
    assert.equal(/<select\b(?![^>]*aria-hidden="true")/i.test(denseHtml), false, "Must never render visible raw <select>");
    assert.equal(/<input\b[^>]*type="checkbox"/i.test(denseHtml), false, "Must never render raw checkbox");
    assert.equal(/\p{Extended_Pictographic}/u.test(denseHtml), false, "Hub must render zero emoji");
  });

  test("BUG-HUB-LAY-006: layout stress matrix across 0, 1, 2, 3, 5, 8, 12 spaces and 360px..1920px viewports enforces balanced DOM, ring parity, zero orphaned wrappers, and bounded tracks", () => {
    const hubCss = readFileSync(HUB_CSS_PATH, "utf8");
    const rules = parseCssRules(hubCss);
    const scrollDecls = getEffectiveDeclarations(rules, [".bhub-scroll"]);
    const scrollPadX =
      parseShorthandBoxSide(scrollDecls["padding"], "left") +
      parseShorthandBoxSide(scrollDecls["padding"], "right");

    const spaceCounts = [0, 1, 2, 3, 5, 8, 12] as const;
    const viewports = [360, 520, 768, 1140, 1440, 1920] as const;

    for (const count of spaceCounts) {
      const spaces = makeDeterministicSpaces(count, 20261202 + count);
      for (const hostCount of [1, 2] as const) {
        const html = renderHubHtml(spaces, { onlineHostCount: hostCount });
        const cards = extractArticleCards(html);
        const addCardHtml = extractAddCardHtml(html);

        // 1. Strict card & action counts (zero orphaned wrappers, zero nested buttons)
        assert.equal(cards.length, count, `Expected ${count} space cards for N=${count} (hosts=${hostCount})`);
        const allActionWrappers = html.match(/class="bhub-card-actions"/g) ?? [];
        assert.equal(
          allActionWrappers.length,
          count,
          `Orphaned/missing .bhub-card-actions for N=${count}: found ${allActionWrappers.length}`,
        );
        const splitButtons = html.match(/title="在当前工作区右侧分屏打开"/g) ?? [];
        const deleteButtons = html.match(/aria-label="删除空间 [^"]+"/g) ?? [];
        assert.equal(splitButtons.length, count, `Expected ${count} split buttons for N=${count}`);
        assert.equal(deleteButtons.length, count, `Expected ${count} delete buttons with accessible labels for N=${count}`);
        assert.equal(countNestedButtons(html), 0, `Nested <button> detected in hub markup for N=${count}`);
        assert.equal(/\p{Extended_Pictographic}/u.test(html), false, `Emoji leaked in hub markup for N=${count}`);

        // 2. Ring framing parity across ALL N space cards + the trailing "+ 新建浏览器空间" card
        const ringWrappers = html.match(/class="[^"]*\bego-hub-card-ring\b[^"]*"/g) ?? [];
        assert.equal(
          ringWrappers.length,
          count + 1,
          `Ring framing mismatch for N=${count}: expected ${count + 1} .ego-hub-card-ring wrappers (${count} space cards + 1 add card), found ${ringWrappers.length}`,
        );
        assert.match(
          addCardHtml,
          /class="[^"]*\bego-hub-card-ring\b[^"]*"/,
          `Add card must wrap .bhub-new-preview in .ego-hub-card-ring for N=${count}`,
        );

        // 3. Blank-tab space (index 0 when count >= 1) never displays blank-white <img>
        if (count >= 1) {
          assert.equal(
            /<img\b[^>]*class="bhub-preview-img"/.test(cards[0]!),
            false,
            `Blank-tab card 0 for N=${count} must show fallback placeholder instead of blank-white <img>`,
          );
          assert.match(cards[0]!, /class="bhub-preview-fallback"/);
        }

        // 4. Responsive grid geometry across narrow & wide viewports
        const modalMaxWidth = extractModalMaxWidth(html);
        const gridClasses = extractGridClasses(html);
        const selectors = [
          ".bhub-grid",
          ...gridClasses.filter((c) => c !== "bhub-grid").map((c) => `.bhub-grid.${c}`),
        ];

        for (const viewport of viewports) {
          const dialogMargin = viewport <= 560 ? 24 : 48;
          const dialogWidth = Math.min(modalMaxWidth, Math.max(240, viewport - dialogMargin));
          const availableWidth = Math.max(200, dialogWidth - scrollPadX);
          const gridDecls = getEffectiveDeclarations(rules, selectors, viewport);
          const gap = parseColumnGapPx(gridDecls);
          const geom = evaluateGridTrackGeometry(
            gridDecls["grid-template-columns"] ?? "repeat(4, minmax(0, 1fr))",
            availableWidth,
            gap,
            count + 1,
          );

          assert.ok(
            geom.totalUsedWidth <= availableWidth + 0.5,
            `Horizontal overflow at N=${count}, hosts=${hostCount}, viewport=${viewport}px: used=${geom.totalUsedWidth.toFixed(1)}px > available=${availableWidth.toFixed(1)}px`,
          );
          if (viewport >= 1140) {
            assert.ok(
              geom.columnWidth <= 340,
              `Oversized card track at N=${count}, hosts=${hostCount}, viewport=${viewport}px: columnWidth=${geom.columnWidth.toFixed(1)}px (max 340px)`,
            );
            assert.ok(
              geom.columnWidth >= 220,
              `Cramped card track at N=${count}, hosts=${hostCount}, viewport=${viewport}px: columnWidth=${geom.columnWidth.toFixed(1)}px (min 220px)`,
            );
          }
          if (viewport <= 560) {
            assert.equal(
              geom.columns,
              1,
              `Narrow viewport ${viewport}px must collapse grid to 1 column (got ${geom.columns})`,
            );
          }
        }
      }
    }
  });
});
