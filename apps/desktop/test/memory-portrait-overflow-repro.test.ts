import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantMemoryNode } from "@herdr-pocket/protocol";
import { assistantMemoryStore, clearAssistantMemorySearch, loadAssistantMemories } from "../src/lib/assistant.ts";
import {
  MAX_VISIBLE_DIR_CATEGORIES,
  buildAssistantPortraitSummary,
  buildMemoryDirectoryCategories,
  classifyMemoryPortraitLens,
  formatHumanMemorySourceLabel,
  stripMemoryMarkdownNoise,
} from "../src/lib/assistantMemoryGraph.ts";
import { DEMO_URL, mockApi } from "../src/lib/mock.ts";
import { settingsStore } from "../src/lib/store.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantMemoryPane } = await import("../src/views/settings/AssistantMemoryPane.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function makeNode(overrides: Partial<AssistantMemoryNode> & { id: string }): AssistantMemoryNode {
  const now = 1_760_000_000_000;
  return {
    fact: "测试记忆正文",
    summary: "测试记忆标题",
    category: "偏好",
    tags: [],
    temporalKind: "stable_preference",
    authority: "owner",
    validity: "current",
    confidence: 0.9,
    sourceCount: 1,
    attention: 0.8,
    tier: "hot",
    pinned: false,
    version: 1,
    recallCount: 2,
    createdAt: now - 100_000,
    updatedAt: now - 50_000,
    ...overrides,
  };
}

describe("Memory Portrait 4-lens classification, markdown stripping & jargon-free summary", () => {
  it("classifies memories accurately into persona / work / comms / tasks lenses", () => {
    const persona = makeNode({
      id: "m-persona",
      category: "偏好",
      summary: "下午三点后不喝咖啡",
      fact: "改喝温水或无因焙茶，保护夜间睡眠。",
      tags: ["作息", "饮品"],
    });
    const work = makeNode({
      id: "m-work",
      category: "规则",
      summary: "默认只发 Beta 预发布",
      fact: "只有明确指令发正式版时才发正式版，同时每个缺陷沉淀永久回归测试。",
      temporalKind: "commitment",
      tags: ["发布", "测试"],
    });
    const comms = makeNode({
      id: "m-comms",
      category: "协作",
      summary: "群里汇报先给结论再用卡片",
      fact: "给同事同步进展时精简表达，优先用飞书互动卡片和流程图。",
      tags: ["沟通", "汇报"],
    });
    const tasks = makeNode({
      id: "m-tasks",
      category: "任务",
      summary: "每周五下午五点整理交付摘要",
      fact: "定时汇总各台设备本周推进进度。",
      temporalKind: "episodic",
      linkedTaskIds: ["task-weekly-1"],
      sources: [{ kind: "calendar_task", taskId: "task-weekly-1", taskTitle: "周五摘要", at: 1_760_000_000_000 }],
    });

    assert.equal(classifyMemoryPortraitLens(persona), "persona");
    assert.equal(classifyMemoryPortraitLens(work), "work");
    assert.equal(classifyMemoryPortraitLens(comms), "comms");
    assert.equal(classifyMemoryPortraitLens(tasks), "tasks");

    // Human source labels stay plain & intuitive
    assert.equal(formatHumanMemorySourceLabel(persona), "你亲自交代");
    assert.equal(formatHumanMemorySourceLabel(tasks), "定时任务");
    assert.equal(
      formatHumanMemorySourceLabel(
        makeNode({
          id: "m-agent",
          authority: "inferred",
          sources: [{ kind: "agent_turn", spaceName: "移动端重构", at: 1_760_000_000_000 }],
        }),
      ),
      "从 Agent 提炼 · 移动端重构",
    );
    assert.equal(
      formatHumanMemorySourceLabel(
        makeNode({
          id: "m-chat",
          authority: "assistant",
          sources: [{ kind: "chat", at: 1_760_000_000_000 }],
        }),
      ),
      "对话中记住",
    );
  });

  it("strips raw markdown noise cleanly while preserving snake_case identifiers", () => {
    const raw =
      "## **发版规则**\n- 默认走 `beta` 通道，参考 [发布说明](https://example.com/release)\n> __严禁__ 改动 `test_guard_check` 和 `snake_case_var`\n```ts\nconst ok = true;\n```";
    const clean = stripMemoryMarkdownNoise(raw);
    assert.doesNotMatch(clean, /\*\*|__|##|`|```|\[发布说明\]/);
    assert.match(clean, /发版规则/);
    assert.match(clean, /beta/);
    assert.match(clean, /发布说明/);
    assert.match(clean, /test_guard_check/);
    assert.match(clean, /snake_case_var/);
  });

  it("synthesizes a concise, jargon-free portrait summary with up to 4 trait chips", () => {
    const nodes = [
      makeNode({ id: "p1", pinned: true, summary: "**极简克制排版**", category: "偏好", attention: 0.98 }),
      makeNode({ id: "p2", pinned: true, summary: "默认只发测试版", category: "发布", attention: 0.95 }),
      makeNode({ id: "p3", summary: "汇报先给结论", category: "沟通", attention: 0.9 }),
      makeNode({ id: "p4", summary: "上午深度编码", category: "作息", attention: 0.85 }),
      makeNode({ id: "p5", summary: "第五条不溢出胶囊", category: "偏好", attention: 0.8 }),
      makeNode({
        id: "t1",
        summary: "临时构建进度",
        category: "任务",
        temporalKind: "episodic",
        linkedTaskIds: ["t-1"],
        pinned: true,
        attention: 1,
      }),
    ];

    const summary = buildAssistantPortraitSummary(nodes);
    assert.equal(summary.chips.length, 4, "portrait chips must cap cleanly at 4");
    assert.equal(summary.chips[0], "极简克制排版", "markdown bold must be stripped in chips");
    assert.equal(summary.chips.includes("临时构建进度"), false, "transient tasks must not pollute enduring trait chips");
    assert.doesNotMatch(summary.headline, /节点|召回|活跃层|核心常驻|引擎|JSON|API/);
    assert.equal(summary.durableCount, 5);
    assert.equal(summary.activeLensCount, 4);

    const empty = buildAssistantPortraitSummary([]);
    assert.equal(empty.chips.length, 0);
    assert.ok(empty.headline.length > 0);
  });
});

describe("Scalable 2-Level Directory under 20+ categories / 80+ memories & Drawer SSR", () => {
  it("renders Level 1 Portrait Hero + Directory and Level 2 Category Switcher cleanly in drawerMode", async () => {
    mockApi.resetAssistantMemories();
    settingsStore.set({ server: DEMO_URL });
    clearAssistantMemorySearch();
    await loadAssistantMemories();

    // Level 1 Overview
    const level1Html = renderToStaticMarkup(
      createElement(ToastProvider, null, createElement(AssistantMemoryPane, { drawerMode: true })),
    );
    assert.match(level1Html, /data-testid="memory-portrait-hero"/);
    assert.match(level1Html, /它眼中的你/);
    assert.match(level1Html, /data-testid="memory-lens-grid"/);
    assert.match(level1Html, /data-testid="memory-lens-persona"/);
    assert.match(level1Html, /data-testid="memory-lens-work"/);
    assert.match(level1Html, /data-testid="memory-lens-comms"/);
    assert.match(level1Html, /data-testid="memory-lens-tasks"/);
    assert.match(level1Html, /data-testid="memory-drawer-maintenance"/);
    assert.doesNotMatch(level1Html, /data-testid="memory-utilization-bar"/, "drawer mode hides top engineering bar");

    // Level 2 Drilled into a category
    const level2Html = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(AssistantMemoryPane, { drawerMode: true, initialCategoryId: "lens:work" }),
      ),
    );
    assert.match(level2Html, /data-testid="memory-dir-subhead"/);
    assert.match(level2Html, /data-testid="memory-dir-back-btn"/);
    assert.match(level2Html, /全部分类/);
    assert.match(level2Html, /data-testid="memory-category-select"/);
    assert.match(level2Html, /data-testid="assistant-memory-list"/);
    assert.doesNotMatch(level2Html, /data-testid="memory-portrait-hero"/, "Level 2 dedicates full height to list");
  });

  it("stress test: 24 custom categories & 84 memories fold cleanly beyond 6 visible rows and expose PocketSelect switcher", () => {
    const prev = assistantMemoryStore.get();
    try {
      const customCategories = Array.from({ length: 24 }, (_, idx) => `专题领域-${String(idx + 1).padStart(2, "0")}`);
      const stressNodes: AssistantMemoryNode[] = [];
      for (let i = 0; i < 84; i += 1) {
        const cat = customCategories[i % customCategories.length]!;
        const isTask = i % 7 === 0;
        stressNodes.push(
          makeNode({
            id: `stress-${i}`,
            category: cat,
            summary: `**${cat}** 第 ${i + 1} 条要点`,
            fact: `### 说明\n- 在 \`${cat}\` 中记录的第 ${i + 1} 条很长很长的自然语言记忆内容，用来验证水平不溢出和折行表现。`,
            temporalKind: isTask ? "episodic" : i % 3 === 0 ? "commitment" : "stable_preference",
            pinned: i < 4,
            attention: 1 - i * 0.008,
            updatedAt: 1_760_000_000_000 - i * 1_000,
            ...(isTask ? { linkedTaskIds: [`t-${i}`] } : {}),
            ...(i % 5 === 0 ? { tags: ["沟通", "汇报"] } : i % 3 === 0 ? { tags: ["发布", "测试"] } : {}),
          }),
        );
      }

      const dirs = buildMemoryDirectoryCategories(stressNodes);
      // 4 core lenses + 24 custom topic clusters = 28 categories
      assert.ok(dirs.length >= 24, `expected >= 24 directory categories, got ${dirs.length}`);
      const hiddenCount = dirs.length - MAX_VISIBLE_DIR_CATEGORIES;
      assert.ok(hiddenCount >= 18, `expected >= 18 folded categories, got ${hiddenCount}`);

      assistantMemoryStore.set({
        ...prev,
        loading: false,
        error: null,
        searchQuery: "",
        searchHits: [],
        nodes: stressNodes,
        edges: [],
      });

      // Level 1 must render ONLY MAX_VISIBLE_DIR_CATEGORIES rows + expand-more fold button!
      const level1Html = renderToStaticMarkup(
        createElement(ToastProvider, null, createElement(AssistantMemoryPane, { drawerMode: true })),
      );
      const renderedRows = level1Html.match(/class="amm-dir-row"/g)?.length ?? 0;
      assert.equal(renderedRows, MAX_VISIBLE_DIR_CATEGORIES, "Level 1 overview must cap visible rows at 6");
      assert.match(level1Html, /data-testid="memory-lens-expand-more"/);
      assert.ok(
        level1Html.includes(`展开其余 ${hiddenCount} 个分类`),
        `expected fold label '展开其余 ${hiddenCount} 个分类'`,
      );
      // Raw markdown syntax stripped in directory previews
      assert.doesNotMatch(level1Html, /\*\*专题领域-/);

      // Level 2 renders PocketSelect switcher + clean markdown-stripped cards
      const targetTopicId = dirs.find((d) => d.kind === "topic")!.id;
      const level2Html = renderToStaticMarkup(
        createElement(
          ToastProvider,
          null,
          createElement(AssistantMemoryPane, { drawerMode: true, initialCategoryId: targetTopicId }),
        ),
      );
      assert.match(level2Html, /data-testid="memory-category-select"/);
      assert.match(level2Html, /data-testid="assistant-memory-list"/);
      assert.doesNotMatch(level2Html, /\*\*专题领域-/, "Level 2 titles must strip raw markdown bold");
      assert.doesNotMatch(level2Html, /### 说明/, "Level 2 excerpts must strip raw markdown headings");
    } finally {
      assistantMemoryStore.set(prev);
    }
  });
});

describe("5-Layer Horizontal Overflow Fix & Strict UI Guardrails", () => {
  it("enforces all 5 horizontal overflow fixes across app.css and assistant-memory.css plus zero :has(/#fff/#000/emoji", () => {
    const appCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/app.css"), "utf8");
    const memCss = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-memory.css"), "utf8");
    const paneSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/AssistantMemoryPane.tsx"), "utf8");
    const graphSrc = readFileSync(resolve(DESKTOP_ROOT, "src/lib/assistantMemoryGraph.ts"), "utf8");

    // Layer 1: .v3-dot-drawer-stage
    assert.match(appCss, /\.v3-dot-drawer-stage\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s);
    // Layer 2: .v3-dot-drawer .v3-asst-inline-page & .v3-asst-inline-page
    assert.match(appCss, /\.v3-dot-drawer \.v3-asst-inline-page\s*\{[^}]*overflow-x:\s*hidden;/s);
    assert.match(appCss, /\n\.v3-asst-inline-page\s*\{[^}]*overflow-x:\s*hidden;/s);

    // Layer 3: .amm-root
    assert.match(memCss, /\.amm-root\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*100%;/s);
    // Layer 4: .amm-list-col & drawer override
    assert.match(memCss, /\.amm-list-col\s*\{[^}]*overflow-x:\s*hidden;/s);
    assert.match(memCss, /\.amm-workspace\.is-drawer-mode \.amm-list-col\s*\{[^}]*overflow:\s*visible;/s);
    // Layer 5: .amm-item, .amm-item-top, .amm-item-meta, .amm-item-excerpt, .amm-filters
    assert.match(
      memCss,
      /\.amm-item\s*\{[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*align-items:\s*stretch;[^}]*overflow:\s*hidden;/s,
    );
    assert.match(memCss, /\.amm-item-top\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;/s);
    assert.match(
      memCss,
      /\.amm-item-meta\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;/s,
    );
    assert.match(memCss, /\.amm-item-meta\s*>\s*\.truncate\s*\{[^}]*flex:\s*0 1 auto;[^}]*min-width:\s*0;/s);
    assert.match(
      memCss,
      /\.amm-item-meta\s*>\s*:not\(\.truncate\)\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s,
    );
    assert.match(
      memCss,
      /\.amm-item-excerpt\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*100%;[^}]*min-width:\s*0;[^}]*overflow-wrap:\s*anywhere;[^}]*word-break:\s*break-word;/s,
    );
    assert.match(memCss, /\.amm-filters\s*\{[^}]*flex-wrap:\s*wrap;[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s);

    // Guardrails: zero :has(, zero #fff/#000, zero emoji, Pocket primitives only
    assert.doesNotMatch(memCss, /:has\(/);
    assert.doesNotMatch(memCss, /#(?:fff(?:fff)?|000(?:000)?)\b/i);
    assert.doesNotMatch(memCss, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(paneSrc, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(graphSrc, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(paneSrc, /<select\b|<input[^>]+type=["']checkbox["']|\bwindow\.(?:confirm|alert|prompt)\b/i);
  });
});
