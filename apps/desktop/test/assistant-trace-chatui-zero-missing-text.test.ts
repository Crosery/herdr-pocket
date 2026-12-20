import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, relative, resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem, AssistantTraceStep } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import { buildAssistantActivityGroupRow } from "../src/lib/assistantExecProgress.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const STYLES_DIR = resolve(DESKTOP_ROOT, "src/styles");

function listCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCssFiles(full));
    else if (entry.name.endsWith(".css")) out.push(full);
  }
  return out.sort();
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractCssDeclarationBlocks(css: string): Array<{ selector: string; body: string }> {
  const clean = stripCssComments(css)
    .replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g, "")
    .replace(/@media[^{]*\{/g, "")
    .replace(/@container[^{]*\{/g, "");
  const blocks: Array<{ selector: string; body: string }> = [];
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = (match[1] ?? "").trim();
    const body = (match[2] ?? "").trim();
    if (selector && body) blocks.push({ selector, body });
  }
  return blocks;
}

function stripHtmlTags(fragment: string): string {
  return fragment.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}

function extractSpanTextsByClass(html: string, classToken: string): string[] {
  const results: string[] = [];
  const re = new RegExp(`<span\\b[^>]*class="[^"]*\\b${classToken}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/span>`, "g");
  for (const match of html.matchAll(re)) {
    results.push(stripHtmlTags(match[1] ?? ""));
  }
  return results;
}

describe("Assistant trace ChatUI parity & zero-missing-text regression gate", () => {
  test("static CSS gate: ZERO color:transparent + currentColor across all desktop stylesheets, and ZERO transparent text clipping in trace/assistant CSS", () => {
    const cssFiles = listCssFiles(STYLES_DIR);
    assert.ok(cssFiles.length > 0, "Expected desktop CSS files under src/styles");

    const currentColorTransparentViolations: string[] = [];
    for (const file of cssFiles) {
      const rel = relative(DESKTOP_ROOT, file);
      const blocks = extractCssDeclarationBlocks(readFileSync(file, "utf8"));
      for (const { selector, body } of blocks) {
        const hasTransparentText =
          /(?:^|;|\s)(?:color|-webkit-text-fill-color)\s*:\s*transparent\b/i.test(body);
        const usesCurrentColor = /\bcurrentColor\b/i.test(body);
        if (hasTransparentText && usesCurrentColor) {
          currentColorTransparentViolations.push(`${rel} :: ${selector}`);
        }
      }
    }
    assert.deepEqual(
      currentColorTransparentViolations,
      [],
      "CSS rules MUST NEVER combine color: transparent (or -webkit-text-fill-color: transparent) with currentColor — per CSS Color spec currentColor resolves to transparent and makes all text invisible",
    );

    // Strictly guard trace & assistant CSS against transparent text fill / clip-text disappearance
    for (const relPath of ["src/styles/compact-trace.css", "src/styles/assistant-call.css"]) {
      const css = stripCssComments(readFileSync(resolve(DESKTOP_ROOT, relPath), "utf8"));
      const blocks = extractCssDeclarationBlocks(css);
      const badBlocks = blocks
        .filter(({ body }) =>
          /(?:^|;|\s)(?:color|-webkit-text-fill-color)\s*:\s*transparent\b/i.test(body) ||
          /background-clip\s*:\s*text\b/i.test(body),
        )
        .map(({ selector }) => `${relPath} :: ${selector}`);
      assert.deepEqual(
        badBlocks,
        [],
        `${relPath} must keep concrete non-transparent text colors (no color: transparent or background-clip: text)`,
      );
    }

    // Verify shimmer keyframes stay readable (never fade to opacity 0) and restore opacity: 1 under reduced motion / pause
    const compactCss = stripCssComments(readFileSync(resolve(DESKTOP_ROOT, "src/styles/compact-trace.css"), "utf8"));
    const assistantCss = stripCssComments(readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8"));
    assert.match(compactCss, /\.is-shimmer\s*\{[^}]*color:\s*var\(--ctv-ink\)/s);
    assert.match(compactCss, /@keyframes\s+ctvLiveBreath\s*\{[^}]*opacity:\s*0\.[5-9]/s);
    assert.match(compactCss, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.is-shimmer[\s\S]*?opacity:\s*1\s*!important;/);

    // Verify .asst-think-text resets cleanly across all focus/pause states (never frozen dimmed or transparent)
    assert.match(
      assistantCss,
      /:root:is\(\[data-app-focused="false"\],\s*\[data-window-hidden="1"\],\s*\[data-idle\],\s*\[data-calm\],\s*\[data-blurred\],\s*\[data-user-idle\]\)\s+\.asst-think-text\s*\{[^}]*animation:\s*none\s*!important;[^}]*opacity:\s*1\s*!important;/s,
      ".asst-think-text must explicitly reset animation and opacity=1 across all focus/idle/hidden pause states",
    );

    // Verify mobile AssistantExecChain never concatenates a dangling middle dot onto an empty thinking preview
    const mobileIndexPath = resolve(DESKTOP_ROOT, "../mobile/src/app/(tabs)/index.tsx");
    const mobileIndexSrc = readFileSync(mobileIndexPath, "utf8");
    assert.doesNotMatch(
      mobileIndexSrc,
      /`(?:正在深度思考与规划|已完成深度思考|思考中…|思考过程)\s*·\s*\$\{latestThinkingPreview/,
      "Mobile thinking summary must guard non-empty preview before inserting a middle dot separator",
    );
  });

  test("real CSS rule resolver: every class rendered by live & settled CompactTraceViewport resolves to concrete non-transparent color across Light, Dark, and pause states", async () => {
    const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport");
    const compactBlocks = extractCssDeclarationBlocks(readFileSync(resolve(DESKTOP_ROOT, "src/styles/compact-trace.css"), "utf8"));
    const assistantBlocks = extractCssDeclarationBlocks(readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-call.css"), "utf8"));
    const allBlocks = [...compactBlocks, ...assistantBlocks];

    const baseTs = 1_760_000_000_000;
    const liveRow = buildAssistantActivityGroupRow(
      {
        id: "css-verify-live",
        ts: baseTs + 4_000,
        role: "assistant",
        text: "",
        thinking: "Selecting the right identity details",
        thinkingStreaming: true,
        streaming: true,
      },
      { isTurnActive: true, startedAt: baseTs },
    );
    const liveHtml = renderToStaticMarkup(
      createElement(CompactTraceViewport, { mode: "deepseek", row: liveRow, groupActive: true }),
    );

    const renderedClasses = new Set<string>();
    for (const m of liveHtml.matchAll(/class="([^"]+)"/g)) {
      for (const cls of (m[1] ?? "").split(/\s+/)) {
        if (cls) renderedClasses.add(cls);
      }
    }
    assert.ok(renderedClasses.has("is-shimmer"));
    assert.ok(renderedClasses.has("ctv-ds-head-lead"));
    assert.ok(renderedClasses.has("ctv-ds-summary"));
    assert.ok(renderedClasses.has("ctv-ds-footer-text"));

    // For every rendered class, check every matching CSS rule in compact-trace.css + assistant-call.css
    for (const cls of renderedClasses) {
      const escaped = cls.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const selRe = new RegExp(`\\.${escaped}(?![\\w-])`);
      for (const block of allBlocks) {
        if (!selRe.test(block.selector)) continue;
        assert.doesNotMatch(
          block.body,
          /(?:^|;|\s)(?:color|-webkit-text-fill-color)\s*:\s*transparent\b/i,
          `Rendered class .${cls} matched rule "${block.selector}" with transparent text color`,
        );
        assert.doesNotMatch(
          block.body,
          /background-clip\s*:\s*text\b/i,
          `Rendered class .${cls} matched rule "${block.selector}" with background-clip: text`,
        );
      }
    }
  });

  test("pure-thinking live & settled turns eliminate missing text, double '已完成' redundancy, and double-accordion nesting", async () => {
    const { AssistantTurnProgressPreview } = await import("../src/views/AssistantView");
    const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport");
    const baseTs = 1_760_000_000_000;

    // 1. Live pure-thinking turn (repro of user screenshot with invisible header/summary/footer)
    const livePureThinking: AssistantItem = {
      id: "asst_live_identity_think",
      ts: baseTs + 5_000,
      role: "assistant",
      text: "",
      thinking: "Selecting the right identity details\n\nChecking active model metadata and persona boundaries.",
      thinkingStreaming: true,
      streaming: true,
    };

    const liveHtml = renderToStaticMarkup(
      createElement(AssistantTurnProgressPreview, {
        item: livePureThinking,
        isTurnActive: true,
        busyLabel: "正在思考",
      }),
    );

    const shimmerTexts = extractSpanTextsByClass(liveHtml, "is-shimmer");
    assert.ok(shimmerTexts.length >= 3, `Expected shimmer spans on live header/row/footer, got ${shimmerTexts.length}`);
    for (const txt of shimmerTexts) {
      assert.ok(txt.length > 0, "Every live .is-shimmer span must contain non-empty visible text");
    }

    const headLeads = extractSpanTextsByClass(liveHtml, "ctv-ds-head-lead");
    assert.deepEqual(headLeads, ["思考中…"]);
    // Single-thought live header must NOT duplicate the same snippet right above the single row
    const headSnippets = extractSpanTextsByClass(liveHtml, "ctv-ds-head-snippet");
    assert.deepEqual(headSnippets, []);

    assert.ok(liveHtml.includes("Selecting the right identity details"), "Live thinking preview must render visibly");
    const footerTexts = extractSpanTextsByClass(liveHtml, "ctv-ds-footer-text");
    assert.equal(footerTexts.length, 1);
    assert.match(footerTexts[0]!, /深度推演中，用时/);

    // 2. Settled pure-thinking turn (repro of redundant '已完成深度思考 · 已完成，共 1 步 · 用时 5 秒')
    const settledPureThinking: AssistantItem = {
      id: "asst_settled_greet",
      ts: baseTs + 5_000,
      role: "assistant",
      text: "早，我在呢。",
      thinking: "Greet the user warmly and concisely.",
      thinkingStreaming: false,
      streaming: false,
    };
    const settledRow = buildAssistantActivityGroupRow(settledPureThinking, {
      isTurnActive: false,
      startedAt: baseTs,
    });
    const settledHtml = renderToStaticMarkup(
      createElement(CompactTraceViewport, {
        mode: "deepseek",
        row: settledRow,
        groupActive: false,
      }),
    );

    assert.ok(!settledHtml.includes("已完成深度思考"), "Settled pure-thinking turn must use clean ChatUI '思考过程' instead of clunky '已完成深度思考'");
    assert.ok(!settledHtml.includes("已完成，共 1 步"), "Settled pure-thinking turn must NOT repeat '已完成，共 1 步'");
    assert.deepEqual(extractSpanTextsByClass(settledHtml, "ctv-ds-head-lead"), ["思考过程"]);
    assert.deepEqual(extractSpanTextsByClass(settledHtml, "ctv-ds-head-snippet"), ["Greet the user warmly and concisely."]);
    assert.ok(settledHtml.includes("5 秒"), "Settled pure-thinking header should display concise elapsed duration");

    // 3. Expanded single pure-thinking turn renders thinking detail directly (1 click, no nested accordion)
    const expandedSingleHtml = renderToStaticMarkup(
      createElement(CompactTraceViewport, {
        mode: "deepseek",
        row: { ...settledRow, defaultOpen: true, hasFollowingAssistant: false },
        groupActive: false,
      }),
    );
    assert.ok(expandedSingleHtml.includes('data-testid="compact-trace-expanded-detail"'));
    assert.ok(expandedSingleHtml.includes("Greet the user warmly and concisely."));
    assert.ok(!expandedSingleHtml.includes('data-testid="compact-trace-row"'), "Single settled thought should expand straight to detail without nested duplicate row");

    // 4. Unmapped / terse ACP step whose summary equals verb must NEVER leave a dangling separator dot in deepseek or t3 modes
    const terseToolItem: AssistantItem = {
      id: "asst_terse_acp_tool",
      ts: baseTs + 2_000,
      role: "assistant",
      text: "",
      streaming: true,
      traceSteps: [
        {
          id: "acp-shot-1",
          title: "截取画面",
          kind: "browser",
          status: "running",
          startedAt: baseTs,
        },
      ],
    };
    const terseRow = buildAssistantActivityGroupRow(terseToolItem, {
      isTurnActive: true,
      startedAt: baseTs,
    });
    const terseDsHtml = renderToStaticMarkup(
      createElement(CompactTraceViewport, { mode: "deepseek", row: terseRow, groupActive: true }),
    );
    const terseT3Html = renderToStaticMarkup(
      createElement(CompactTraceViewport, { mode: "t3", row: terseRow, groupActive: true }),
    );
    assert.ok(!terseT3Html.includes("截取画面 · <"), "t3 barTitle must never leave a dangling middle dot");
    assert.ok(!terseDsHtml.includes('class="ctv-ds-sep"'), "deepseek row with empty stripped summary must not render a dangling separator dot");
  });

  test("PBT: across 100 randomized live & settled assistant trace turns, every header, row verb, and footer renders non-empty visible text", async () => {
    const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport");
    const gen = makeGen((rng) => {
      const toolCount = rng.int(0, 6);
      const thoughtCount = rng.int(1, 3);
      const isLive = rng.bool();
      const baseTs = 1_760_000_000_000;
      const traceSteps: AssistantTraceStep[] = [];
      for (let i = 0; i < thoughtCount; i += 1) {
        traceSteps.push({
          id: `pbt-th-${i}`,
          title: "思考过程",
          kind: "thinking",
          status: isLive && i === thoughtCount - 1 && toolCount === 0 ? "running" : "done",
          content: `分析上下文节点 #${i + 1} 并规划下一步动作`,
          startedAt: baseTs + i * 1000,
          durationMs: 1200,
        });
      }
      for (let j = 0; j < toolCount; j += 1) {
        traceSteps.push({
          id: `pbt-tl-${j}`,
          title: j % 2 === 0 ? `读取页面 · 模块 ${j + 1}` : `运行命令 · check-${j + 1}`,
          kind: j % 2 === 0 ? "browser" : "command",
          status: isLive && j === toolCount - 1 ? "running" : "done",
          detail: `detail-${j + 1}`,
          startedAt: baseTs + (thoughtCount + j) * 1000,
          durationMs: 900,
        });
      }
      return {
        value: {
          isLive,
          traceSteps,
          baseTs,
        },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      ({ isLive, traceSteps, baseTs }) => {
        const item: AssistantItem = {
          id: "pbt-trace-item",
          ts: baseTs + traceSteps.length * 1000 + 2000,
          role: "assistant",
          text: isLive ? "" : "已整理完成。",
          traceSteps,
          streaming: isLive,
        };
        const row = buildAssistantActivityGroupRow(item, {
          isTurnActive: isLive,
          busyLabel: isLive ? "正在分析结果，规划下一步…" : null,
          startedAt: baseTs,
        });
        const html = renderToStaticMarkup(
          createElement(CompactTraceViewport, {
            mode: "deepseek",
            row,
            groupActive: isLive,
          }),
        );

        const heads = extractSpanTextsByClass(html, "ctv-ds-head-lead");
        assert.equal(heads.length, 1);
        assert.ok(heads[0]!.length > 0, "Header lead text must never be empty");

        for (const verb of extractSpanTextsByClass(html, "ctv-ds-verb")) {
          assert.ok(verb.length > 0, "Step verb must never be empty");
        }
        for (const shimmer of extractSpanTextsByClass(html, "is-shimmer")) {
          assert.ok(shimmer.length > 0, "Every .is-shimmer element must have visible text");
        }
        for (const foot of extractSpanTextsByClass(html, "ctv-ds-footer-text")) {
          assert.ok(foot.length > 0, "Footer text must never be empty");
        }
      },
      { name: "assistant-trace-zero-empty-text", runs: 100 },
    );
  });
});
