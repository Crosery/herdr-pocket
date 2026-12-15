import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { ToolStep, TurnEntry } from "../src/lib/chatFold.ts";
import {
  COMPACT_TRACE_STYLE_STORAGE_KEY,
  DEFAULT_COMPACT_TRACE_STYLE,
  getCompactTraceStyle,
  normalizeCompactTraceStyle,
  resetCompactTraceStyleForTest,
  setCompactTraceStyle,
  type ActivityGroupRow,
} from "../src/lib/compactTraceMode.ts";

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

const { CompactTraceStyleControl, CompactTraceViewport } = await import(
  "../src/components/CompactTraceViewport.tsx"
);

function buildSampleGroupRow(): ActivityGroupRow {
  const baseTs = 1_700_000_000_000;
  const tool: ToolStep = {
    id: "t-clean-1",
    callId: "call-clean-1",
    name: "run_command",
    category: "run",
    summary: "pnpm test",
    input: { command: "pnpm test" },
    running: false,
    isError: false,
    ts: baseTs + 1000,
  };
  const entries: TurnEntry[] = [
    { kind: "thinking", id: "th-clean-1", text: "Checking build status", ts: baseTs },
    { kind: "tool", id: "t-clean-1", step: tool, ts: baseTs + 1000 },
  ];
  return {
    kind: "activity_group",
    id: "grp-clean-0329",
    ts: baseTs,
    endTs: baseTs + 35_000,
    tools: [tool],
    thoughts: ["Checking build status"],
    notes: [],
    entries,
    latestThought: "Checking build status",
    running: false,
    streamingThinking: false,
    failedCount: 0,
    headline: "执行了 1 个工具",
    detailLine: "pnpm test",
    series: [{ name: "run_command", category: "run", count: 1, running: false, error: false }],
    defaultOpen: true,
    hasFollowingAssistant: false,
  };
}

describe("BUG-CHATUI-CLEAN-DEFAULT-0329: clean original ChatUI default & zero inline trace mode switcher", () => {
  test("default trace mode is detailed and storage key is bumped to v2 so v0.3.28 deepseek prefs do not hijack upgrades", async () => {
    assert.equal(DEFAULT_COMPACT_TRACE_STYLE, "detailed");
    assert.equal(COMPACT_TRACE_STYLE_STORAGE_KEY, "herdr-pocket-compact-trace-style-v2");
    assert.notEqual(COMPACT_TRACE_STYLE_STORAGE_KEY, "herdr-pocket-compact-trace-style-v1");
    assert.equal(normalizeCompactTraceStyle(undefined), "detailed");
    assert.equal(normalizeCompactTraceStyle(""), "detailed");
    assert.equal(normalizeCompactTraceStyle("bogus"), "detailed");

    // Simulate an existing v0.3.28 installation whose v1 key stored "deepseek"
    const store = new Map<string, string>([
      ["herdr-pocket-compact-trace-style-v1", "deepseek"],
    ]);
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
      },
    });
    try {
      // Fresh import with query cache-buster to exercise module-load readPersistedStyle()
      const fresh = await import(`../src/lib/compactTraceMode.ts?v2-upgrade=${Date.now()}`);
      assert.equal(
        fresh.getCompactTraceStyle(),
        "detailed",
        "upgraded installs with v1='deepseek' must immediately fall back to clean 'detailed' ChatUI",
      );

      // Explicitly selecting a mode in Settings persists under v2 only
      fresh.setCompactTraceStyle("t3");
      assert.equal(store.get("herdr-pocket-compact-trace-style-v2"), "t3");
      assert.equal(store.get("herdr-pocket-compact-trace-style-v1"), "deepseek");

      // Restoring default persists cleanly
      fresh.setCompactTraceStyle("detailed");
      assert.equal(store.get("herdr-pocket-compact-trace-style-v2"), "detailed");
    } finally {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: prevStorage,
      });
      resetCompactTraceStyleForTest();
      assert.equal(getCompactTraceStyle(), "detailed");
    }
  });

  test("no inline [精简流 | 极简 | 完整] mode-switcher pill exists anywhere in ChatTimeline or CompactTraceViewport", () => {
    const row = buildSampleGroupRow();
    const dsHtml = renderToStaticMarkup(
      createElement(CompactTraceViewport, { mode: "deepseek", row, groupActive: false }),
    );
    const t3Html = renderToStaticMarkup(
      createElement(CompactTraceViewport, { mode: "t3", row, groupActive: false }),
    );

    for (const [label, html] of [
      ["deepseek", dsHtml],
      ["t3", t3Html],
    ] as const) {
      assert.doesNotMatch(
        html,
        /compact-trace-mode-switcher|ctv-mode-switch|ctv-mode-btn|role="radiogroup"/,
        `${label} trace viewport must not render inline mode switcher`,
      );
      assert.doesNotMatch(
        html,
        /精简流|极简|完整/,
        `${label} trace viewport must not show inline [精简流 | 极简 | 完整] buttons`,
      );
    }

    // Source-level guardrail: inline switcher must stay deleted from ChatTimeline, CompactTraceViewport, and CSS
    const chatTimelineSrc = readFileSync(new URL("../src/components/ChatTimeline.tsx", import.meta.url), "utf8");
    const viewportSrc = readFileSync(new URL("../src/components/CompactTraceViewport.tsx", import.meta.url), "utf8");
    const cssSrc = readFileSync(new URL("../src/styles/compact-trace.css", import.meta.url), "utf8");
    for (const [name, src] of [
      ["ChatTimeline.tsx", chatTimelineSrc],
      ["CompactTraceViewport.tsx", viewportSrc],
      ["compact-trace.css", cssSrc],
    ] as const) {
      assert.doesNotMatch(
        src,
        /CompactTraceModeSwitcher|compact-trace-mode-switcher|ctv-mode-switch|ctv-mode-btn/,
        `${name} must not reintroduce inline chat trace mode-switcher pills`,
      );
    }

    // Settings control must still exist and expose all 3 modes cleanly
    const settingsHtml = renderToStaticMarkup(createElement(CompactTraceStyleControl));
    assert.match(settingsHtml, /data-testid="settings-compact-trace-control"/);
    assert.match(settingsHtml, /role="radiogroup"/);
    assert.match(settingsHtml, /精简流/);
    assert.match(settingsHtml, /极简/);
    assert.match(settingsHtml, /完整/);
  });

  test("default detailed ChatTimelineRows renders original clean t3-work-block without DeepSeek summary boxes", async () => {
    resetCompactTraceStyleForTest();
    assert.equal(getCompactTraceStyle(), "detailed");
    const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");

    const row = buildSampleGroupRow();
    const html = renderToStaticMarkup(
      createElement(ChatTimelineRows, {
        rows: [row],
        subs: [],
        isWorking: false,
      }),
    );

    // Classic ChatUI activity block is rendered
    assert.match(html, /class="t3-work-block"/);
    assert.match(html, /class="t3-work-row"/);
    // Zero DeepSeek/T3 hijacking boxes and zero inline switcher buttons
    assert.doesNotMatch(html, /data-testid="compact-trace-root"/);
    assert.doesNotMatch(html, /已完成，共 \d+ 步/);
    assert.doesNotMatch(html, /compact-trace-mode-switcher|ctv-mode-switch|精简流|极简|完整/);
  });

  test("opt-in Settings switch to deepseek or t3 still renders CompactTraceViewport without inline switcher", async () => {
    const { ChatTimelineRows } = await import("../src/components/ChatTimeline.tsx");
    const row = buildSampleGroupRow();
    try {
      for (const mode of ["deepseek", "t3"] as const) {
        setCompactTraceStyle(mode);
        const html = renderToStaticMarkup(
          createElement(ChatTimelineRows, { rows: [row], subs: [], isWorking: true }),
        );
        assert.match(html, new RegExp(`data-trace-style="${mode}"`));
        assert.doesNotMatch(html, /compact-trace-mode-switcher|ctv-mode-switch|精简流|极简|完整/);
      }
    } finally {
      resetCompactTraceStyleForTest();
    }
  });
});
