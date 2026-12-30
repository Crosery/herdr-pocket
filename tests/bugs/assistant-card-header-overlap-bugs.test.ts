/**
 * Failing-first visual overlap & page-switch TDD regression suite for the Xiaoyang (`AssistantView`)
 * message cards.
 *
 * Reproduces the real visual overlap defect where the card CTA button (`打开相关 Agent →` on notice
 * cards, and sibling `查看目标 Agent` on action cards) paints directly on top of the card header's
 * status pill (`· 还在跑`) whenever navigating/jumping from another page, Space, or panel back to
 * the assistant view:
 *   - `apps/desktop/src/styles/app.css` (unscoped `.term-key.accent:last-child { position: sticky; right: 0; }`,
 *     missing `.between.wrap { flex-wrap: wrap }`, missing `.status-dot { flex-shrink: 0 }`)
 *   - `apps/desktop/src/views/AssistantView.tsx` (notice & action card CTAs reusing `.term-key accent`
 *     as `:last-child` of `.stack`, missing `type="button"`, immediate mount `scrollTop = scrollHeight`)
 *   - `apps/desktop/src/styles/assistant-call.css` (`container-type: inline-size` + narrow card sizing)
 *   - `apps/desktop/src/styles/shell.css` (`.v3-pane-body { contain: layout paint style }`)
 *
 * Paired bug ledger:
 *   - `tests/bugs/assistant-card-header-overlap-bugs.md`
 *
 * Run standalone from repository root (zero external loader required):
 *   node --test tests/bugs/assistant-card-header-overlap-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { afterEach, beforeEach, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT_URL = new URL("../../", import.meta.url);
const DESKTOP_PKG_URL = new URL("../../apps/desktop/package.json", import.meta.url);
const PROTOCOL_ENTRY_URL = new URL("../../packages/protocol/src/index.ts", import.meta.url).href;
const THIS_FILE_URL = import.meta.url;

const desktopRequire = createRequire(DESKTOP_PKG_URL);
const ts = desktopRequire("typescript") as typeof import("typescript");

// Self-contained Node ESM hook so plain `node --test tests/bugs/assistant-card-header-overlap-bugs.test.ts`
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
const { ToastProvider } = await import("../../apps/desktop/src/components/PocketUI.tsx");
const { applyAssistantState, assistantStore } = await import("../../apps/desktop/src/lib/assistant.ts");
const { liveStore, settingsStore } = await import("../../apps/desktop/src/lib/store.ts");
const { voiceCallStore } = await import("../../apps/desktop/src/lib/voiceCall.ts");
const {
  flushShellPersistenceNow,
  setSelectedSpace,
  shellStore,
  showPanel,
} = await import("../../apps/desktop/src/shell/shellStore.ts");
const { AssistantBubble, AssistantView } = await import("../../apps/desktop/src/views/AssistantView.tsx");

import type { AssistantItem, NoticeVerdict } from "@herdr-pocket/protocol";

const APP_CSS_PATH = fileURLToPath(new URL("apps/desktop/src/styles/app.css", REPO_ROOT_URL));
const SHELL_CSS_PATH = fileURLToPath(new URL("apps/desktop/src/styles/shell.css", REPO_ROOT_URL));
const ASSISTANT_CALL_CSS_PATH = fileURLToPath(
  new URL("apps/desktop/src/styles/assistant-call.css", REPO_ROOT_URL),
);
const MOBILE_PARITY_CSS_PATH = fileURLToPath(
  new URL("apps/desktop/src/styles/mobile-parity.css", REPO_ROOT_URL),
);
const ASSISTANT_TSX_PATH = fileURLToPath(
  new URL("apps/desktop/src/views/AssistantView.tsx", REPO_ROOT_URL),
);
const SHELL_WORK_TSX_PATH = fileURLToPath(
  new URL("apps/desktop/src/shell/ShellWork.tsx", REPO_ROOT_URL),
);
const DESKTOP_APP_TSX_PATH = fileURLToPath(new URL("apps/desktop/src/App.tsx", REPO_ROOT_URL));
const MOBILE_APP_SHELL_TSX_PATH = fileURLToPath(
  new URL("apps/desktop/src/mobile/MobileAppShell.tsx", REPO_ROOT_URL),
);
const RN_NOTICE_TSX_PATH = fileURLToPath(
  new URL("apps/mobile/src/components/notice.tsx", REPO_ROOT_URL),
);
const RN_ASSISTANT_TAB_TSX_PATH = fileURLToPath(
  new URL("apps/mobile/src/app/(tabs)/index.tsx", REPO_ROOT_URL),
);

// ---------------------------------------------------------------------------
// Deterministic CSS Parser & Selector Cascade Evaluator
// ---------------------------------------------------------------------------

interface CssRule {
  source: string;
  order: number;
  selectors: string[];
  declarations: Record<string, string>;
  mediaMaxWidth: number | null;
  containerName: string | null;
  containerMaxWidth: number | null;
  atRaw: string | null;
}

interface ElementSpec {
  tag: string;
  classes: string[];
  isLastChild?: boolean;
  isFirstChild?: boolean;
  inlineStyle?: Record<string, string>;
}

interface MatchedDecl {
  selector: string;
  source: string;
  value: string;
  specificity: [number, number, number];
  order: number;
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

function parseCssRules(
  rawCss: string,
  source: string,
  orderRef: { next: number },
  ctx: {
    mediaMaxWidth: number | null;
    containerName: string | null;
    containerMaxWidth: number | null;
    atRaw: string | null;
  } = { mediaMaxWidth: null, containerName: null, containerMaxWidth: null, atRaw: null },
): CssRule[] {
  const css = ctx.atRaw === null ? stripCssComments(rawCss) : rawCss;
  const rules: CssRule[] = [];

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
      const maxM = /max-width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(cond);
      rules.push(
        ...parseCssRules(block, source, orderRef, {
          ...ctx,
          mediaMaxWidth: maxM ? Number(maxM[1]) : ctx.mediaMaxWidth,
          atRaw: cond,
        }),
      );
      continue;
    }
    if (prelude.startsWith("@container")) {
      const cond = prelude.slice("@container".length).trim();
      const nameM = /^([a-z0-9_-]+)\s*\(/i.exec(cond);
      const maxM = /max-width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(cond);
      rules.push(
        ...parseCssRules(block, source, orderRef, {
          ...ctx,
          containerName: nameM ? nameM[1]! : ctx.containerName,
          containerMaxWidth: maxM ? Number(maxM[1]) : ctx.containerMaxWidth,
          atRaw: cond,
        }),
      );
      continue;
    }
    if (prelude.startsWith("@")) {
      continue;
    }

    const selectors = prelude
      .split(",")
      .map(normalizeSelector)
      .filter(Boolean);
    if (!selectors.length) continue;

    rules.push({
      source,
      order: orderRef.next++,
      selectors,
      declarations: parseDeclarations(block),
      mediaMaxWidth: ctx.mediaMaxWidth,
      containerName: ctx.containerName,
      containerMaxWidth: ctx.containerMaxWidth,
      atRaw: ctx.atRaw,
    });
  }
  return rules;
}

function loadDesktopCssCascade(): CssRule[] {
  const orderRef = { next: 0 };
  const files: Array<[string, string]> = [
    ["app.css", APP_CSS_PATH],
    ["shell.css", SHELL_CSS_PATH],
    ["assistant-call.css", ASSISTANT_CALL_CSS_PATH],
    ["mobile-parity.css", MOBILE_PARITY_CSS_PATH],
  ];
  const all: CssRule[] = [];
  for (const [name, abs] of files) {
    all.push(...parseCssRules(readFileSync(abs, "utf8"), name, orderRef));
  }
  return all;
}

function computeSpecificity(selector: string): [number, number, number] {
  const cleaned = selector.replace(/::[a-z-]+/gi, "");
  const ids = (cleaned.match(/#[a-z0-9_-]+/gi) ?? []).length;
  const classesAndPseudos =
    (cleaned.match(/\.[a-z0-9_-]+/gi) ?? []).length +
    (cleaned.match(/\[[^\]]+\]/g) ?? []).length +
    (cleaned.match(/:(?!not\()[a-z-]+/gi) ?? []).length;
  const tags = (cleaned.match(/(?:^|[\s>+~])([a-z][a-z0-9-]*)/gi) ?? []).length;
  return [ids, classesAndPseudos, tags];
}

function compareSpecificity(a: [number, number, number], b: [number, number, number]): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

function matchesCompoundSelector(compound: string, el: ElementSpec): boolean {
  // Reject hover/focus/active/disabled/checked pseudo-states and pseudo-elements for resting state
  if (/::|:(?:hover|focus|focus-visible|focus-within|active|disabled|checked|empty|placeholder)\b/i.test(compound)) {
    return false;
  }
  if (compound.includes("[") || compound.includes("#")) {
    return false;
  }

  let rest = compound.trim();
  if (!rest) return false;
  if (rest === "*") return true;

  // Pseudo-classes we actively evaluate
  const hasLastChild = /:last-child\b/.test(rest);
  const hasFirstChild = /:first-child\b/.test(rest);
  rest = rest.replace(/:last-child\b/g, "").replace(/:first-child\b/g, "");
  if (/:/.test(rest)) {
    // Unknown pseudo-class (e.g. :root, :nth-child, :not(...)) — skip conservatively
    return false;
  }

  if (hasLastChild && !el.isLastChild) return false;
  if (hasFirstChild && !el.isFirstChild) return false;

  const tagM = /^([a-z][a-z0-9-]*)/i.exec(rest);
  if (tagM) {
    if (el.tag.toLowerCase() !== tagM[1]!.toLowerCase()) return false;
    rest = rest.slice(tagM[1]!.length);
  }

  const reqClasses = rest.match(/\.[a-z0-9_-]+/gi) ?? [];
  const stripped = rest.replace(/\.[a-z0-9_-]+/gi, "");
  if (stripped.length > 0) return false;

  const classSet = new Set(el.classes);
  for (const cls of reqClasses) {
    if (!classSet.has(cls.slice(1))) return false;
  }
  return true;
}

interface SelectorPart {
  combinator: " " | ">" | null;
  compound: string;
}

function tokenizeSelector(selector: string): SelectorPart[] | null {
  if (/[+~]/.test(selector)) return null;
  const spaced = selector.replace(/\s*>\s*/g, " > ").trim();
  const rawTokens = spaced.split(/\s+/).filter(Boolean);
  const parts: SelectorPart[] = [];
  let pendingComb: " " | ">" | null = null;
  for (const tok of rawTokens) {
    if (tok === ">") {
      pendingComb = ">";
      continue;
    }
    parts.push({ combinator: parts.length === 0 ? null : (pendingComb ?? " "), compound: tok });
    pendingComb = null;
  }
  return parts.length > 0 ? parts : null;
}

/**
 * Matches a CSS selector against an element ancestry chain `[root, ..., parent, target]`.
 */
function matchesSelectorAgainstChain(selector: string, chain: readonly ElementSpec[]): boolean {
  const parts = tokenizeSelector(selector);
  if (!parts || chain.length === 0) return false;

  const matchFrom = (partIdx: number, chainIdx: number): boolean => {
    const part = parts[partIdx]!;
    if (!matchesCompoundSelector(part.compound, chain[chainIdx]!)) return false;
    if (partIdx === 0) return true;
    const comb = part.combinator;
    if (comb === ">") {
      return chainIdx > 0 && matchFrom(partIdx - 1, chainIdx - 1);
    }
    for (let k = chainIdx - 1; k >= 0; k -= 1) {
      if (matchFrom(partIdx - 1, k)) return true;
    }
    return false;
  };

  return matchFrom(parts.length - 1, chain.length - 1);
}

function resolveComputedStyles(
  rules: readonly CssRule[],
  chain: readonly ElementSpec[],
  opts: { viewportWidth?: number; paneWidth?: number } = {},
): { declarations: Record<string, string>; trace: Record<string, MatchedDecl> } {
  const viewportWidth = opts.viewportWidth ?? 1280;
  const paneWidth = opts.paneWidth ?? 320;
  const target = chain[chain.length - 1]!;
  const matched: Record<string, MatchedDecl> = {};

  for (const rule of rules) {
    if (rule.atRaw) {
      if (rule.mediaMaxWidth !== null) {
        if (viewportWidth > rule.mediaMaxWidth) continue;
      } else if (rule.containerMaxWidth !== null) {
        if (rule.containerName === "assistant-pane" && paneWidth > rule.containerMaxWidth) {
          continue;
        }
        if (rule.containerName && rule.containerName !== "assistant-pane") continue;
      } else {
        continue;
      }
    }

    for (const sel of rule.selectors) {
      if (!matchesSelectorAgainstChain(sel, chain)) continue;
      const spec = computeSpecificity(sel);
      for (const [prop, value] of Object.entries(rule.declarations)) {
        const prev = matched[prop];
        const cmp = prev ? compareSpecificity(spec, prev.specificity) : 1;
        if (!prev || cmp > 0 || (cmp === 0 && rule.order >= prev.order)) {
          matched[prop] = { selector: sel, source: rule.source, value, specificity: spec, order: rule.order };
        }
      }
    }
  }

  const declarations: Record<string, string> = {};
  for (const [prop, info] of Object.entries(matched)) {
    declarations[prop] = info.value;
  }
  if (target.inlineStyle) {
    for (const [prop, value] of Object.entries(target.inlineStyle)) {
      declarations[prop.toLowerCase()] = value;
      matched[prop.toLowerCase()] = {
        selector: "[inline style]",
        source: "inline",
        value,
        specificity: [999, 0, 0],
        order: Number.MAX_SAFE_INTEGER,
      };
    }
  }
  return { declarations, trace: matched };
}

// ---------------------------------------------------------------------------
// Minimal Deterministic HTML Inspection Helpers for Real React SSR Output
// ---------------------------------------------------------------------------

interface ParsedTag {
  tag: string;
  attrsRaw: string;
  classes: string[];
  typeAttr: string | null;
  style: Record<string, string>;
  innerHtml: string;
  fullMatch: string;
  index: number;
}

function parseInlineStyleAttr(attrsRaw: string): Record<string, string> {
  const m = /\bstyle="([^"]*)"/i.exec(attrsRaw);
  if (!m) return {};
  return parseDeclarations(m[1]!.replace(/&quot;/g, '"'));
}

function parseClassAttr(attrsRaw: string): string[] {
  const m = /\bclass="([^"]*)"/i.exec(attrsRaw);
  if (!m) return [];
  return m[1]!.trim().split(/\s+/).filter(Boolean);
}

function parseAttr(attrsRaw: string, name: string): string | null {
  const re = new RegExp(`\\b${name}="([^"]*)"`, "i");
  const m = re.exec(attrsRaw);
  return m ? m[1]! : null;
}

/**
 * Extracts balanced `<div class="bubble-row assistant is-card">...</div>` fragments from SSR HTML.
 */
function extractAssistantCardHtmlBlocks(html: string): string[] {
  const blocks: string[] = [];
  const startRe = /<div\b[^>]*class="[^"]*\bbubble-row\b[^"]*\bis-card\b[^"]*"[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = startRe.exec(html)) !== null) {
    const startIdx = m.index;
    const tagRe = /<\/?div\b[^>]*>/gi;
    tagRe.lastIndex = startIdx;
    let depth = 0;
    let endIdx = -1;
    let tm: RegExpExecArray | null;
    while ((tm = tagRe.exec(html)) !== null) {
      if (tm[0]!.startsWith("</")) {
        depth -= 1;
        if (depth === 0) {
          endIdx = tm.index + tm[0]!.length;
          break;
        }
      } else {
        depth += 1;
      }
    }
    if (endIdx > startIdx) {
      blocks.push(html.slice(startIdx, endIdx));
      startRe.lastIndex = endIdx;
    }
  }
  return blocks;
}

function findButtonsInFragment(fragment: string): ParsedTag[] {
  const out: ParsedTag[] = [];
  const re = /<button\b([^>]*)>([\s\S]*?)<\/button>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(fragment)) !== null) {
    const attrsRaw = m[1]!;
    out.push({
      tag: "button",
      attrsRaw,
      classes: parseClassAttr(attrsRaw),
      typeAttr: parseAttr(attrsRaw, "type"),
      style: parseInlineStyleAttr(attrsRaw),
      innerHtml: m[2]!,
      fullMatch: m[0]!,
      index: m.index,
    });
  }
  return out;
}

function isButtonLastElementInsideStack(cardHtml: string, button: ParsedTag): boolean {
  // Inside `<div class="stack" ...>...</div>`, check whether only closing tags follow this button
  // before the enclosing `.stack` / `.pk-card` closes.
  const afterButton = cardHtml.slice(button.index + button.fullMatch.length);
  return /^\s*(?:<\/div>\s*)+$/.test(afterButton);
}

function extractFirstDivByClass(fragment: string, className: string): ParsedTag | null {
  const re = new RegExp(`<div\\b([^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*)>`, "i");
  const m = re.exec(fragment);
  if (!m) return null;
  return {
    tag: "div",
    attrsRaw: m[1]!,
    classes: parseClassAttr(m[1]!),
    typeAttr: null,
    style: parseInlineStyleAttr(m[1]!),
    innerHtml: "",
    fullMatch: m[0]!,
    index: m.index,
  };
}

function extractFirstSpanByClass(fragment: string, className: string): ParsedTag | null {
  const re = new RegExp(`<span\\b([^>]*class="[^"]*\\b${className}\\b[^"]*"[^>]*)>`, "i");
  const m = re.exec(fragment);
  if (!m) return null;
  return {
    tag: "span",
    attrsRaw: m[1]!,
    classes: parseClassAttr(m[1]!),
    typeAttr: null,
    style: parseInlineStyleAttr(m[1]!),
    innerHtml: "",
    fullMatch: m[0]!,
    index: m.index,
  };
}

// ---------------------------------------------------------------------------
// Deterministic Fixture Builders & Store Reset
// ---------------------------------------------------------------------------

function makeRunningNoticeItem(opts: {
  id: string;
  ts: number;
  title: string;
  body: string;
  details: string;
  agent: string;
  verdict?: NoticeVerdict;
  kind?: "done" | "blocked" | "reminder";
}): AssistantItem {
  return {
    id: opts.id,
    ts: opts.ts,
    role: "notice",
    text: `${opts.body}\n\n${opts.details}`,
    notice: {
      id: `n-${opts.id}`,
      ts: opts.ts,
      kind: opts.kind ?? "done",
      verdict: opts.verdict ?? "running",
      title: opts.title,
      body: opts.body,
      details: opts.details,
      agent: opts.agent,
    },
  };
}

function makeScreenshotReproNotices(): AssistantItem[] {
  const baseTs = new Date(2026, 11, 2, 11, 17, 0).getTime();
  return [
    makeRunningNoticeItem({
      id: "notice-1117",
      ts: baseTs,
      title: "android-ui · 还在跑",
      body: "已梳理移动端配色、字体和字号，后台还在读参考样式。",
      details: "- 已查清移动端的配色、字体和字号\n- 图标和页面设计稿还没出",
      agent: "host-a/hc:agent-android-ui",
      verdict: "running",
    }),
    makeRunningNoticeItem({
      id: "notice-1120",
      ts: baseTs + 3 * 60_000,
      title: "audio-check · 进度",
      body: "这边复现了浏览器事件无响应，另一边还没查。",
      details: "- 回放同协议数据时，浏览器显示已连接，但没收到事件。\n- 排查消息还在输入框里，这一步还没开始。",
      agent: "host-a/hc:agent-audio-check",
      verdict: "progress",
    }),
    makeRunningNoticeItem({
      id: "notice-1137",
      ts: baseTs + 20 * 60_000,
      title: "gateway-release · 还在跑",
      body: "网关的全量发版检查还在跑，先不用管",
      details: "- 快速检查已跑过，18 项全通过\n- 全量检查正在建立测试基线，100 次防闪烁压测和变异还没开始",
      agent: "host-a/hc:agent-gateway-1",
      verdict: "running",
    }),
    makeRunningNoticeItem({
      id: "notice-1141",
      ts: baseTs + 24 * 60_000,
      title: "gateway-tests · 还在跑",
      body: "网关的两项测试还在后台跑，暂时不用管。",
      details: "- 100 次乱序零闪烁压测和变异测试门禁在并行跑。\n- 跑完还要复验发布脚本和公开仓库安全检查。",
      agent: "host-a/hc:agent-gateway-2",
      verdict: "running",
    }),
  ];
}

function makeActionItems(): AssistantItem[] {
  const baseTs = new Date(2026, 11, 2, 11, 42, 0).getTime();
  return [
    {
      id: "action-pending",
      ts: baseTs,
      role: "assistant",
      text: "向 release-bot 发送继续执行指令",
      action: {
        id: "act-1",
        kind: "send",
        summary: "向 release-bot 发送继续执行指令并等待本轮回归测试完成",
        said: "帮我催一下发版检查",
        agent: "host-a/hc:agent-release",
        state: "pending",
      },
    },
    {
      id: "action-done",
      ts: baseTs + 60_000,
      role: "assistant",
      text: "已重启 build-worker",
      action: {
        id: "act-2",
        kind: "keys",
        summary: "向 build-worker 发送 Enter 确认",
        agent: "host-a/hc:agent-build",
        state: "done",
        result: "已执行",
      },
    },
  ];
}

function resetStores(items: AssistantItem[] = []): void {
  settingsStore.set({ server: "https://pocket.example.com" });
  liveStore.set({
    link: "online",
    hasSnapshot: true,
    devices: {
      "host-a": {
        id: "host-a",
        name: "workstation",
        kind: "host",
        platform: "darwin",
        online: true,
        createdAt: 1,
        lastSeenAt: 1,
      },
    },
    agents: {
      "host-a": [
        {
          key: "host-a/hc:agent-gateway-1",
          deviceId: "host-a",
          source: "hc",
          localId: "agent-gateway-1",
          harness: "claude",
          title: "gateway-release",
          where: "space-gateway",
          status: "working",
          statusSince: 1,
          updatedAt: 1,
        },
        {
          key: "host-a/hc:agent-docs",
          deviceId: "host-a",
          source: "hc",
          localId: "agent-docs",
          harness: "claude",
          title: "docs-sync",
          where: "space-docs",
          status: "idle",
          statusSince: 1,
          updatedAt: 1,
        },
      ],
    },
    spaces: {
      "host-a": [
        { id: "sp-docs", name: "space-docs", tabs: 1, terminals: 1, active: false },
        { id: "sp-gateway", name: "space-gateway", tabs: 1, terminals: 1, active: true },
      ],
    },
    direct: {},
    directMeta: {},
    hostProbeRttMs: {},
    rev: 1,
  });
  assistantStore.set({
    items,
    busy: false,
    busyLabel: null,
    ready: true,
    voice: true,
    model: "assistant-test-model",
    reminders: [],
    loaded: true,
    error: null,
    unread: 0,
  });
  voiceCallStore.set({
    status: "idle",
    muted: false,
    assistant: "idle",
    micLevel: 0,
    outLevel: 0,
    lines: [],
    task: null,
    message: null,
    error: null,
  });
  shellStore.set({
    tabs: [],
    active: null,
    selectedSpace: "host-a\u0000space-docs",
    activeBySpace: {},
    navHistoryBySpace: {},
    peekReturnByTab: {},
    panel: "files",
    panelBySpace: {
      "host-a\u0000space-docs": "files",
      "host-a\u0000space-gateway": "assistant",
    },
    panelWidth: 320,
    subagentAside: null,
    settings: null,
    settingsSubTab: null,
    palette: false,
    peek: null,
    browserHubOpen: false,
  });
  flushShellPersistenceNow();
}

function renderAssistantHtml(items: AssistantItem[]): string {
  assistantStore.set({ items, loaded: true, ready: true, voice: true, busy: false });
  const hasNotices = items.some((it) => Boolean(it.notice));
  if (hasNotices) {
    return renderToStaticMarkup(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(
          "div",
          { className: "assistant-pane-root" },
          React.createElement(
            "div",
            { className: "chat-scroll" },
            items.map((item) =>
              React.createElement(AssistantBubble, {
                key: item.id,
                item,
                onOpenAgent: () => {},
              }),
            ),
          ),
        ),
      ),
    );
  }
  return renderToStaticMarkup(
    React.createElement(
      ToastProvider,
      null,
      React.createElement(AssistantView, { onOpenAgent: () => {}, initialCallExpanded: false }),
    ),
  );
}

/**
 * Builds the exact DOM ancestry chain inside Desktop Shell v3 (`ShellWork.tsx:3678-3722`)
 * or H5/HarmonyOS (`MobileAppShell.tsx:80-102`) for a button rendered as the last child of
 * a notice or action card's `.stack`.
 */
function buildCardButtonAncestry(
  button: ParsedTag,
  opts: { shell: "v3-drawer" | "desktop-full" | "mp-shell"; isLastChild: boolean },
): ElementSpec[] {
  const prefix: ElementSpec[] =
    opts.shell === "v3-drawer"
      ? [
          { tag: "div", classes: ["v3"] },
          { tag: "div", classes: ["v3-work"] },
          { tag: "div", classes: ["v3-body"] },
          { tag: "aside", classes: ["v3-panel"] },
          { tag: "div", classes: ["v3-pane-body", "v3-panel-body", "assistant"] },
        ]
      : opts.shell === "mp-shell"
        ? [
            { tag: "div", classes: ["mp-shell"] },
            { tag: "div", classes: ["mp-body"] },
          ]
        : [{ tag: "div", classes: ["app-shell"] }];

  return [
    ...prefix,
    { tag: "div", classes: ["assistant-pane-root"] },
    { tag: "div", classes: ["chat-scroll"] },
    { tag: "div", classes: ["bubble-row", "assistant", "is-card"] },
    { tag: "div", classes: ["pk-card", "soft"] },
    { tag: "div", classes: ["stack"] },
    {
      tag: button.tag,
      classes: button.classes,
      isLastChild: opts.isLastChild,
      inlineStyle: button.style,
    },
  ];
}

interface BoxRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

function rectsOverlap(a: BoxRect, b: BoxRect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

/**
 * Deterministic WebKit (`WKWebView`) compositing & layout geometry model for an assistant notice card
 * mounted inside `.v3-pane-body` (`contain: layout paint style`) + `.assistant-pane-root`
 * (`container-type: inline-size`) + `.chat-scroll` (`overflow-y: auto`) when `scrollTop` jumps
 * programmatically to `scrollHeight` on page/panel/space navigation.
 *
 * When a flex-column `:last-child` button inherits `position: sticky; right: 0;` (horizontal-only
 * sticky constraint with `top: auto`) under nested layout/inline-size containment + mount-time
 * `scrollTop = scrollHeight`, WebKit resets the sticky layer's painted Y offset to `(0, 0)` of its
 * `.stack` containing block while preserving its bottom flow slot — visually painting the button
 * directly over row 0 (`.between` -> `.pk-badge` `· 还在跑`).
 */
function simulateNoticeCardLayout(params: {
  drawerWidth: number;
  buttonPosition: string;
  buttonRight: string | undefined;
  paneHasLayoutContain: boolean;
  rootHasInlineSizeContainer: boolean;
  mountScrollJump: boolean;
}): {
  headerBadgeRect: BoxRect;
  headerTimeRect: BoxRect;
  detailsRect: BoxRect;
  buttonPaintedRect: BoxRect;
  cardBottomPaddingGap: number;
} {
  const chatPadX = params.drawerWidth <= 360 ? 12 : 20;
  const cardWidth = Math.max(180, Math.round((params.drawerWidth - chatPadX * 2) * 0.92));
  const innerWidth = cardWidth - 36; // .pk-card horizontal padding: 18px * 2
  const headerHeight = 22;
  const bodyHeight = 42;
  const detailsHeight = 74;
  const stackGap = 6;
  const buttonWidth = 118;
  const buttonHeight = 29;

  const headerBadgeRect: BoxRect = {
    top: 0,
    bottom: headerHeight,
    left: 0,
    right: Math.min(innerWidth - 46, 150),
  };
  const headerTimeRect: BoxRect = {
    top: 2,
    bottom: headerHeight - 2,
    left: innerWidth - 38,
    right: innerWidth,
  };
  const detailsTop = headerHeight + stackGap + bodyHeight + stackGap;
  const detailsRect: BoxRect = {
    top: detailsTop,
    bottom: detailsTop + detailsHeight,
    left: 0,
    right: innerWidth,
  };

  const flowButtonTop = detailsRect.bottom + stackGap;
  const webkitStickyOverlapActive =
    params.buttonPosition === "sticky" &&
    params.buttonRight !== undefined &&
    params.mountScrollJump &&
    (params.paneHasLayoutContain || params.rootHasInlineSizeContainer);

  const paintedTop =
    webkitStickyOverlapActive || params.buttonPosition === "absolute" || params.buttonPosition === "fixed"
      ? 0
      : flowButtonTop;

  const buttonPaintedRect: BoxRect = {
    top: paintedTop,
    bottom: paintedTop + buttonHeight,
    left: 0,
    right: buttonWidth,
  };

  return {
    headerBadgeRect,
    headerTimeRect,
    detailsRect,
    buttonPaintedRect,
    cardBottomPaddingGap: webkitStickyOverlapActive ? stackGap + buttonHeight : 0,
  };
}

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  resetStores();
});

// ---------------------------------------------------------------------------
// Failing-First Regression Suite
// ---------------------------------------------------------------------------

describe("Xiaoyang Assistant Card Header Overlap & Page-Switch Bugs (failing-first TDD)", () => {
  test("BUG-XIAOYANG-OVLP-001: unscoped .term-key.accent:last-child must NOT leak position:sticky or horizontal fade shadow onto assistant card buttons outside .term-keybar", () => {
    const rules = loadDesktopCssCascade();

    // 1. Audit app.css / all stylesheets for any unscoped `.term-key` sticky leak.
    const unscopedStickyRules = rules.filter(
      (r) =>
        r.declarations["position"] === "sticky" &&
        r.selectors.some((sel) => sel.includes(".term-key") && !sel.includes(".term-keybar")),
    );
    assert.equal(
      unscopedStickyRules.length,
      0,
      `Found unscoped sticky rule(s) on .term-key outside .term-keybar: ${unscopedStickyRules
        .map((r) => `${r.source} -> "${r.selectors.join(", ")}"`)
        .join("; ")}. Scope U16 sticky behavior strictly under .term-keybar so assistant cards never inherit position:sticky; right:0.`,
    );

    // 2. Render real <AssistantView /> notice cards and evaluate the full CSS cascade on the actual CTA button.
    const html = renderAssistantHtml(makeScreenshotReproNotices());
    const cards = extractAssistantCardHtmlBlocks(html);
    assert.equal(cards.length, 4, "Expected 4 rendered notice cards from AssistantView");

    for (const [idx, cardHtml] of cards.entries()) {
      const buttons = findButtonsInFragment(cardHtml);
      const openBtn = buttons.find((b) => b.innerHtml.includes("打开相关 Agent"));
      assert.ok(openBtn, `Card #${idx} must render the '打开相关 Agent' action button`);

      const lastChild = isButtonLastElementInsideStack(cardHtml, openBtn);
      const chain = buildCardButtonAncestry(openBtn, { shell: "v3-drawer", isLastChild: lastChild });
      const { declarations, trace } = resolveComputedStyles(rules, chain, {
        viewportWidth: 1280,
        paneWidth: 320,
      });

      const pos = declarations["position"] ?? "static";
      assert.ok(
        pos === "static" || pos === "relative",
        `Card #${idx} '打开相关 Agent' button resolved to position:${pos} (from ${trace["position"]?.source} "${trace["position"]?.selector}"); card CTA buttons must stay in normal flow (never sticky/absolute/fixed).`,
      );
      assert.equal(
        declarations["right"],
        undefined,
        `Card #${idx} '打开相关 Agent' button leaked right:${declarations["right"]} (from ${trace["right"]?.source} "${trace["right"]?.selector}").`,
      );
      assert.ok(
        !declarations["box-shadow"] || !declarations["box-shadow"].startsWith("-8px"),
        `Card #${idx} '打开相关 Agent' button leaked terminal-keybar horizontal scroll fade shadow "${declarations["box-shadow"]}" (from ${trace["box-shadow"]?.source} "${trace["box-shadow"]?.selector}").`,
      );
    }
  });

  test("BUG-XIAOYANG-OVLP-002: real SSR notice card with pulsing status pill ('· 还在跑'), timestamp, and '打开相关 Agent' CTA enforces non-overlapping geometry across 260px-360px drawers and wide views", () => {
    const rules = loadDesktopCssCascade();
    const notices = makeScreenshotReproNotices();
    const html = renderAssistantHtml(notices);
    const cards = extractAssistantCardHtmlBlocks(html);
    assert.equal(cards.length, 4, "Expected all 4 proactive notice cards in SSR output");

    // Inspect containment ancestors present in shell.css & assistant-call.css
    const paneBodyStyles = resolveComputedStyles(rules, [
      { tag: "div", classes: ["v3-pane-body", "v3-panel-body", "assistant"] },
    ]);
    const paneRootStyles = resolveComputedStyles(rules, [
      { tag: "div", classes: ["v3-pane-body", "v3-panel-body", "assistant"] },
      { tag: "div", classes: ["assistant-pane-root"] },
    ]);
    const paneHasLayoutContain = /\blayout\b/.test(paneBodyStyles.declarations["contain"] ?? "");
    const rootHasInlineSizeContainer =
      (paneRootStyles.declarations["container-type"] ?? "").includes("inline-size");

    // Running notice card (11:37) — mirrors screenshot card with pulsing sky badge + timestamp + 2 bullets + CTA
    const runningCardHtml = cards[2]!;
    assert.match(runningCardHtml, /class="pk-badge sky"/, "Running notice must render sky status pill");
    assert.match(runningCardHtml, /class="status-dot breathe"/, "Running notice must render pulsing status dot");
    assert.match(runningCardHtml, /gateway-release · 还在跑/, "Running notice must render status pill title");
    assert.match(runningCardHtml, /11:37/, "Running notice must render clock timestamp");
    assert.match(runningCardHtml, /打开相关 Agent/, "Running notice must render open-agent CTA");

    // Header row must appear strictly before body/details, and CTA strictly after details
    const badgeIdx = runningCardHtml.indexOf('class="pk-badge sky"');
    const timeIdx = runningCardHtml.indexOf("11:37");
    const detailsIdx = runningCardHtml.indexOf('class="md-root"');
    const openBtn = findButtonsInFragment(runningCardHtml).find((b) =>
      b.innerHtml.includes("打开相关 Agent"),
    );
    assert.ok(openBtn, "Expected '打开相关 Agent' button inside running notice card");
    assert.ok(badgeIdx < timeIdx, "Status pill must precede timestamp in header row");
    assert.ok(timeIdx < detailsIdx, "Header row must precede markdown details");
    assert.ok(detailsIdx < openBtn.index, "'打开相关 Agent' button must follow markdown details in DOM order");

    // Primary geometry invariant: evaluate CSS + WebKit compositing geometry across narrow (260px-360px) and wide (480px-1280px) views
    const lastChild = isButtonLastElementInsideStack(runningCardHtml, openBtn);
    for (const drawerWidth of [260, 280, 300, 320, 340, 360, 480, 900, 1280]) {
      const chain = buildCardButtonAncestry(openBtn, {
        shell: drawerWidth <= 480 ? "v3-drawer" : "desktop-full",
        isLastChild: lastChild,
      });
      const { declarations } = resolveComputedStyles(rules, chain, {
        viewportWidth: Math.max(drawerWidth, 1280),
        paneWidth: drawerWidth,
      });
      const geom = simulateNoticeCardLayout({
        drawerWidth,
        buttonPosition: declarations["position"] ?? "static",
        buttonRight: declarations["right"],
        paneHasLayoutContain,
        rootHasInlineSizeContainer,
        mountScrollJump: true,
      });

      assert.equal(
        rectsOverlap(geom.buttonPaintedRect, geom.headerBadgeRect),
        false,
        `At drawer width ${drawerWidth}px, '打开相关 Agent' painted rect (${JSON.stringify(geom.buttonPaintedRect)}) overlaps status pill rect (${JSON.stringify(geom.headerBadgeRect)})`,
      );
      assert.equal(
        rectsOverlap(geom.buttonPaintedRect, geom.headerTimeRect),
        false,
        `At drawer width ${drawerWidth}px, '打开相关 Agent' painted rect overlaps timestamp rect`,
      );
      assert.ok(
        geom.buttonPaintedRect.top >= geom.detailsRect.bottom,
        `At drawer width ${drawerWidth}px, '打开相关 Agent' top (${geom.buttonPaintedRect.top}px) must sit below details bottom (${geom.detailsRect.bottom}px) with zero ghost bottom gap (got ${geom.cardBottomPaddingGap}px gap)`,
      );
    }

    // Status dot inside truncated narrow pills must never squash horizontally under flex pressure
    const dotSpan = extractFirstSpanByClass(runningCardHtml, "status-dot");
    assert.ok(dotSpan, "Expected pulsing .status-dot element inside running notice badge");
    const dotStyles = resolveComputedStyles(rules, [
      { tag: "span", classes: ["pk-badge", "sky"] },
      { tag: "span", classes: dotSpan.classes, inlineStyle: dotSpan.style },
    ]);
    assert.equal(
      dotStyles.declarations["flex-shrink"],
      "0",
      "`.status-dot` inside a narrow truncated `.pk-badge` must declare `flex-shrink: 0` so the indicator circle never squishes at 260px-300px drawer widths",
    );

    assert.equal(
      openBtn.typeAttr,
      "button",
      "'打开相关 Agent' button must explicitly set type=\"button\" for clean semantics and accessibility",
    );
  });

  test("BUG-XIAOYANG-OVLP-003: jumping from another Space/panel/page back to Xiaoyang ('从其他页面跳转到这个页面') must remount with zero sticky elements inside .chat-scroll", () => {
    const rules = loadDesktopCssCascade();
    const notices = makeScreenshotReproNotices();
    resetStores(notices);

    // Confirm real navigation paths in shell / app sources that unmount & remount AssistantView on page jump
    const shellWorkSrc = readFileSync(SHELL_WORK_TSX_PATH, "utf8");
    const assistantSrc = readFileSync(ASSISTANT_TSX_PATH, "utf8");
    const appSrc = readFileSync(DESKTOP_APP_TSX_PATH, "utf8");
    const mobileShellSrc = readFileSync(MOBILE_APP_SHELL_TSX_PATH, "utf8");

    assert.match(shellWorkSrc, /panel === "assistant"[\s\S]*<AssistantView\b/, "ShellWork mounts AssistantView conditionally on panel === 'assistant'");
    assert.match(assistantSrc, /el\.scrollTop\s*=\s*items\.length\s*\|\|\s*busy\s*\?\s*el\.scrollHeight\s*:\s*0/, "AssistantView jumps scrollTop to scrollHeight on mount");
    assert.match(appSrc, /tab === "assistant"\s*\?\s*<AssistantView\b/, "App.tsx remounts AssistantView on tab switch");
    assert.match(mobileShellSrc, /tab === "assistant"\s*\?\s*<AssistantView\b/, "MobileAppShell remounts AssistantView on tab switch");

    // Step 1: User starts on another page/Space (`space-docs`, panel = "files")
    assert.equal(shellStore.get().selectedSpace, "host-a\u0000space-docs");
    assert.equal(shellStore.get().panel, "files");

    // Step 2: User jumps to the Space with Xiaoyang panel open (`space-gateway` -> panel transitions "files" -> "assistant")
    setSelectedSpace("host-a\u0000space-gateway");
    assert.equal(shellStore.get().panel, "assistant", "Space jump must activate the assistant drawer panel");

    // Step 3: On mount, AssistantView concurrently refreshes state via applyAssistantState (same length, new array)
    applyAssistantState({
      items: notices,
      busy: false,
      ready: true,
      voice: true,
      model: "assistant-test-model",
      reminders: [],
      settings: { confirm: "never" },
    });

    // Step 4: Also replay direct panel jump (`git` -> `assistant`) and verify freshly mounted cards
    showPanel("git");
    assert.equal(shellStore.get().panel, "git");
    showPanel("assistant");
    assert.equal(shellStore.get().panel, "assistant");

    const remountedHtml = renderAssistantHtml(assistantStore.get().items);
    const cards = extractAssistantCardHtmlBlocks(remountedHtml);
    assert.equal(cards.length, 4, "Remounted Xiaoyang drawer must render all 4 cached notice cards");

    // Invariant: on remount inside double-contained `.v3-pane-body` + `.assistant-pane-root` + mount scrollTop jump,
    // ZERO buttons inside `.chat-scroll` cards may resolve to `position: sticky` (which triggers WebKit's (0,0) paint jump).
    const stickyOffenders: string[] = [];
    for (const [idx, cardHtml] of cards.entries()) {
      for (const btn of findButtonsInFragment(cardHtml)) {
        const lastChild = isButtonLastElementInsideStack(cardHtml, btn);
        const chain = buildCardButtonAncestry(btn, { shell: "v3-drawer", isLastChild: lastChild });
        const { declarations, trace } = resolveComputedStyles(rules, chain, { paneWidth: 320 });
        const pos = declarations["position"] ?? "static";
        if (pos === "sticky" || pos === "absolute" || pos === "fixed") {
          stickyOffenders.push(
            `card#${idx} button("${btn.innerHtml.replace(/<[^>]+>/g, "").trim()}") -> position:${pos} via ${trace["position"]?.source} "${trace["position"]?.selector}"`,
          );
        }
      }
    }

    assert.deepEqual(
      stickyOffenders,
      [],
      `Jumping from another page back to Xiaoyang mounts positioned/sticky card buttons inside the contained .chat-scroll container:\n  - ${stickyOffenders.join("\n  - ")}`,
    );
  });

  test("BUG-XIAOYANG-OVLP-004: sibling audit — Assistant Action cards ('查看目标 Agent' button and '.between.wrap' pending status row) must never stick-overlap or fail to wrap in narrow drawers", () => {
    const rules = loadDesktopCssCascade();
    const html = renderAssistantHtml(makeActionItems());
    const cards = extractAssistantCardHtmlBlocks(html);
    assert.equal(cards.length, 2, "Expected 2 action cards (pending + done)");

    // 1. Both pending and done action cards render '查看目标 Agent' as :last-child of .stack
    for (const [idx, cardHtml] of cards.entries()) {
      const targetBtn = findButtonsInFragment(cardHtml).find((b) =>
        b.innerHtml.includes("查看目标 Agent"),
      );
      assert.ok(targetBtn, `Action card #${idx} must render '查看目标 Agent' CTA`);
      const lastChild = isButtonLastElementInsideStack(cardHtml, targetBtn);
      const chain = buildCardButtonAncestry(targetBtn, { shell: "v3-drawer", isLastChild: lastChild });
      const { declarations, trace } = resolveComputedStyles(rules, chain, { paneWidth: 300 });

      const pos = declarations["position"] ?? "static";
      assert.ok(
        pos === "static" || pos === "relative",
        `Sibling action card #${idx} '查看目标 Agent' resolved to position:${pos} (via ${trace["position"]?.source} "${trace["position"]?.selector}") — same sticky overlap bug as notice cards!`,
      );
      assert.equal(
        declarations["right"],
        undefined,
        `Sibling action card #${idx} '查看目标 Agent' leaked right:${declarations["right"]}`,
      );
      assert.equal(
        targetBtn.typeAttr,
        "button",
        `Sibling action card #${idx} '查看目标 Agent' must explicitly declare type="button"`,
      );
    }

    // 2. Pending action card status/decision row (`<div className="between wrap">`) must actually resolve `flex-wrap: wrap`
    const pendingCardHtml = cards[0]!;
    const statusRow = extractFirstDivByClass(pendingCardHtml, "between");
    assert.ok(statusRow, "Pending action card must render status/decision flex row (.between)");
    const rowStyles = resolveComputedStyles(rules, [
      { tag: "div", classes: ["assistant-pane-root"] },
      { tag: "div", classes: ["chat-scroll"] },
      { tag: "div", classes: ["bubble-row", "assistant", "is-card"] },
      { tag: "div", classes: ["pk-card", "soft"] },
      { tag: "div", classes: ["stack"] },
      { tag: "div", classes: statusRow.classes, inlineStyle: statusRow.style },
    ], { paneWidth: 280 });

    assert.equal(
      rowStyles.declarations["flex-wrap"],
      "wrap",
      `Pending action card header row (<div class="${statusRow.classes.join(" ")}">) resolved flex-wrap:${rowStyles.declarations["flex-wrap"] ?? "nowrap"} — app.css only defines .row.wrap, leaving .between.wrap non-wrapping in 260px-320px drawers!`,
    );
  });

  test("BUG-XIAOYANG-OVLP-005: sibling audit across all 7 notice verdicts, legacy kinds, desktop/H5/HarmonyOS shells, and React Native mobile parity", () => {
    const rules = loadDesktopCssCascade();
    const baseTs = new Date(2026, 11, 2, 12, 0, 0).getTime();
    const verdictMatrix: Array<{ label: string; kind: "done" | "blocked" | "reminder"; verdict?: NoticeVerdict }> = [
      { label: "ok", kind: "done", verdict: "ok" },
      { label: "running", kind: "done", verdict: "running" },
      { label: "progress", kind: "done", verdict: "progress" },
      { label: "decide", kind: "blocked", verdict: "decide" },
      { label: "paused", kind: "done", verdict: "paused" },
      { label: "stopped", kind: "done", verdict: "stopped" },
      { label: "failed", kind: "done", verdict: "failed" },
      { label: "legacy-done", kind: "done" },
      { label: "legacy-blocked", kind: "blocked" },
      { label: "legacy-reminder", kind: "reminder" },
    ];

    const items: AssistantItem[] = verdictMatrix.map((entry, i) => ({
      id: `v-${entry.label}`,
      ts: baseTs + i * 60_000,
      role: "notice",
      text: `body-${entry.label}`,
      notice: {
        id: `nv-${entry.label}`,
        ts: baseTs + i * 60_000,
        kind: entry.kind,
        ...(entry.verdict ? { verdict: entry.verdict } : {}),
        title: `long-workspace-task-${entry.label} · 状态标题验证截断与防重叠`,
        body: `这是 ${entry.label} 状态卡片的正文说明。`,
        details: "- 第一条明细内容\n- 第二条明细内容",
        agent: `host-a/hc:agent-${entry.label}`,
      },
    }));

    const html = renderAssistantHtml(items);
    const cards = extractAssistantCardHtmlBlocks(html);
    assert.equal(cards.length, verdictMatrix.length, "Expected one rendered card per notice verdict");

    // Check every verdict card across all 3 web/desktop shells (ShellWork v3 drawer, full desktop App, Mobile H5 / HarmonyOS)
    for (const shell of ["v3-drawer", "desktop-full", "mp-shell"] as const) {
      const paneWidth = shell === "desktop-full" ? 720 : 320;
      for (const [idx, cardHtml] of cards.entries()) {
        const openBtn = findButtonsInFragment(cardHtml).find((b) =>
          b.innerHtml.includes("打开相关 Agent"),
        );
        assert.ok(openBtn, `Verdict ${verdictMatrix[idx]!.label} card must render '打开相关 Agent' CTA`);
        const lastChild = isButtonLastElementInsideStack(cardHtml, openBtn);
        const chain = buildCardButtonAncestry(openBtn, { shell, isLastChild: lastChild });
        const { declarations, trace } = resolveComputedStyles(rules, chain, { paneWidth });
        assert.notEqual(
          declarations["position"],
          "sticky",
          `Shell "${shell}" verdict "${verdictMatrix[idx]!.label}" leaked position:sticky via ${trace["position"]?.source} "${trace["position"]?.selector}"`,
        );
      }
    }

    // Narrow desktop drawer `.bubble-row.is-card` / `.pk-card` must stretch to full allocated card width
    // (parity with `.mp-shell .bubble-row.is-card` in mobile-parity.css:601-613) so header `.between` never collapses.
    const drawerRowStyles = resolveComputedStyles(
      rules,
      [
        { tag: "div", classes: ["v3-pane-body", "v3-panel-body", "assistant"] },
        { tag: "div", classes: ["assistant-pane-root"] },
        { tag: "div", classes: ["chat-scroll"] },
        { tag: "div", classes: ["bubble-row", "assistant", "is-card"] },
      ],
      { paneWidth: 300 },
    );
    const drawerCardStyles = resolveComputedStyles(
      rules,
      [
        { tag: "div", classes: ["v3-pane-body", "v3-panel-body", "assistant"] },
        { tag: "div", classes: ["assistant-pane-root"] },
        { tag: "div", classes: ["chat-scroll"] },
        { tag: "div", classes: ["bubble-row", "assistant", "is-card"] },
        { tag: "div", classes: ["pk-card", "soft"] },
      ],
      { paneWidth: 300 },
    );
    const cardSpansRowWidth =
      drawerCardStyles.declarations["width"] === "100%" ||
      drawerRowStyles.declarations["align-items"] === "stretch";
    assert.equal(
      cardSpansRowWidth,
      true,
      "Desktop narrow-drawer `.bubble-row.is-card > .pk-card` must span 100% row width (`width: 100%` or `align-items: stretch` on `.bubble-row.is-card`) so card headers align consistently across short and long notices",
    );

    // Positive baseline: React Native mobile (`apps/mobile`) does not use desktop sticky CSS or absolute overlay on AgentLink
    const rnNoticeSrc = readFileSync(RN_NOTICE_TSX_PATH, "utf8");
    const rnTabSrc = readFileSync(RN_ASSISTANT_TAB_TSX_PATH, "utf8");
    assert.match(rnNoticeSrc, /export function AgentLink/, "React Native NoticeBubble uses AgentLink");
    assert.match(rnTabSrc, /<AgentLink\b/, "React Native ActionCard uses AgentLink");
    assert.doesNotMatch(rnNoticeSrc, /position:\s*["'](?:absolute|sticky)["']/, "React Native NoticeBubble stays in normal flow");
  });

  test("BUG-XIAOYANG-OVLP-006: AssistantView card CTAs must decouple from terminal-keybar .term-key class while preserving protected assistantCallUi contracts", () => {
    const assistantSrc = readFileSync(ASSISTANT_TSX_PATH, "utf8");
    const callCss = readFileSync(ASSISTANT_CALL_CSS_PATH, "utf8");
    const appCss = readFileSync(APP_CSS_PATH, "utf8");

    // 1. AssistantView card actions must NOT reuse `.term-key` (which belongs strictly to horizontal terminal keybars)
    const termKeyUsages = assistantSrc.match(/className="[^"]*\bterm-key\b[^"]*"/g) ?? [];
    assert.deepEqual(
      termKeyUsages,
      [],
      "AssistantView.tsx card CTA buttons (`打开相关 Agent →`, `查看目标 Agent`) must use dedicated normal-flow card button styling rather than terminal-keybar `.term-key` classes",
    );

    // 2. If app.css keeps `.term-key.accent:last-child` sticky styling for `.term-keybar`, it must be strictly scoped inside `.term-keybar`
    const unscopedKeybarRule = appCss.match(/(?:^|\n)\s*\.term-key\.accent:last-child\s*\{/g) ?? [];
    assert.deepEqual(
      unscopedKeybarRule,
      [],
      "apps/desktop/src/styles/app.css must NOT contain a top-level unscoped `.term-key.accent:last-child { ... }` rule",
    );

    // 3. Protected assistantCallUi.test.ts guardrails stay intact (container query root, scoped overlay, zero raw #fff/#000, zero emojis)
    assert.match(
      callCss,
      /\.assistant-pane-root\s*\{[\s\S]*container-type:\s*inline-size;[\s\S]*container-name:\s*assistant-pane;/,
    );
    assert.match(
      callCss,
      /\.v3-panel-body\.assistant\s*>\s*\.assistant-pane-root\s*\{[\s\S]*overflow:\s*hidden;/,
    );
    assert.doesNotMatch(callCss, /#(?:fff|ffffff|000|000000)\b/i);
    assert.doesNotMatch(callCss + assistantSrc, /[\u{1F300}-\u{1FAFF}]/u);
  });
});
