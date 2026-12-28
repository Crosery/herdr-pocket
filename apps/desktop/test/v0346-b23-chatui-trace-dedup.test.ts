/**
 * Permanent deterministic regression & real-Chromium acceptance suite for T-050:
 * - Single authoritative live status header (zero stacked bottom `.ctv-ds-footer` bar and
 *   zero duplicate `正在分析结果，规划下一步…` across header + synthetic tail row).
 * - Refined vertical-rail timeline steps: unwraps parenthesized duplicate verb prefixes
 *   (`桌面操控（家里的 Mac）` -> `家里的 Mac`), omits verbose `记录 · ` prefix on rendered note
 *   rows, preserves coordinate pairs `(1050, 680)`, and keeps completed thinking rows settled
 *   during inter-step planning gaps.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem, AssistantTraceStep } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  buildAssistantActivityGroupRow,
  isGenericPlanningPlaceholder,
  isSyntheticPlanningTraceEntry,
  resolveCompactStreamPresentation,
} from "../src/lib/assistantExecProgress.ts";
import {
  buildDeepSeekHeaderSummary,
  classifyTraceEntry,
} from "../src/lib/compactTraceMode.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import * as watchdog from "../../../scripts/verify/brand-hygiene-watchdog.mjs";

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

const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport.tsx");
const { AssistantTurnProgressPreview } = await import("../src/views/AssistantView.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function makeReproItem(now: number, streaming = true): AssistantItem {
  return {
    id: "asst-t050-repro",
    ts: now,
    role: "assistant",
    text: streaming ? "" : "家里的 Mac 当前开启了 Safari 和 Finder。",
    streaming,
    traceSteps: [
      {
        id: "th-1",
        kind: "thinking",
        title: "思考过程",
        content: "Listing Mac apps",
        status: "done",
        startedAt: now - 29_000,
        durationMs: 1800,
      },
      {
        id: "note-1",
        kind: "note",
        title: "已切换至备用模型 GPT-6.1 Terra",
        detail: "主模型超时，已自动切换",
        status: "done",
        startedAt: now - 27_000,
        durationMs: 40,
      },
      {
        id: "cu-1",
        kind: "tool",
        title: "桌面操控（1b96cf2d0005）",
        detail: "读取窗口列表",
        status: "done",
        startedAt: now - 25_000,
        durationMs: 3200,
      },
      {
        id: "th-2",
        kind: "thinking",
        title: "思考过程",
        content: "Trying the exact name",
        status: "done",
        startedAt: now - 19_000,
        durationMs: 1100,
      },
      {
        id: "cu-2",
        kind: "tool",
        title: "桌面操控（家里的 Mac）",
        detail: "查询运行中的应用",
        status: "done",
        startedAt: now - 14_000,
        durationMs: 4200,
      },
    ],
  };
}

describe("T-050: Single authoritative live trace header, zero duplicate planning rows, and clean step labels", () => {
  test("exact screenshot repro renders 1 authoritative status header, 0 bottom footer bars, 0 synthetic planning rows, 0 verbose note prefix, and 0 duplicate desktop-control verbs", () => {
    const now = 1_770_000_030_000;
    const item = makeReproItem(now, true);
    const html = renderToStaticMarkup(
      createElement(AssistantTurnProgressPreview, {
        item,
        isTurnActive: true,
        busyLabel: "正在分析结果，规划下一步…",
      }),
    );

    const visibleText = stripHtmlTags(html);
    const footerMatches = html.match(/data-testid="compact-trace-deepseek-footer"/g) ?? [];
    const rowMatches = html.match(/data-testid="compact-trace-row"/g) ?? [];

    assert.equal(footerMatches.length, 1, "Must render exactly ONE status/duration meta slot (inside header)");
    assert.equal(html.includes('class="ctv-ds-footer'), false, "Must NEVER stack a separate bottom .ctv-ds-footer bar");
    assert.equal(rowMatches.length, 5, "Must render only the 5 concrete steps (omitting synthetic -planning-next row)");
    assert.equal(visibleText.includes("正在分析结果"), false, `Visible text must not repeat filler planning copy: "${visibleText}"`);
    assert.equal(visibleText.includes("记录"), false, `Note row must omit verbose '记录 · ' prefix: "${visibleText}"`);
    assert.equal(visibleText.includes("桌面操控"), false, `Desktop tool rows must not repeat '桌面操控': "${visibleText}"`);
    assert.ok(visibleText.includes("已切换至备用模型 GPT-6.1 Terra"));
    assert.ok(visibleText.includes("1b96cf2d0005"));
    assert.ok(visibleText.includes("家里的 Mac"));
    assert.equal(html.includes('data-thinking-streaming="true"'), false, "Settled thinking steps must not falsely turn live during inter-step gaps");
    assert.equal(visibleText.includes("思考中…"), false, "Settled thinking steps must not display 思考中… while waiting for next tool");
  });

  test("stripRedundantVerbPrefix unwraps fullwidth/ASCII parenthesized targets without mangling coordinates or compound words", () => {
    const cases: Array<[string, string, string, string, string]> = [
      ["computer_act", "other", "桌面操控（家里的 Mac）", "操控桌面", "家里的 Mac"],
      ["computer_act", "other", "桌面操控 (1b96cf2d0005)", "操控桌面", "1b96cf2d0005"],
      ["computer_act", "other", "桌面操控（家里的 Mac）· 打开 Safari", "操控桌面", "家里的 Mac · 打开 Safari"],
      ["computer_act", "other", "操作桌面 · Finder", "操控桌面", "Finder"],
      ["run_action_chain", "other", "执行行动链（3 步）", "行动链执行", "3 步"],
      ["browser_act", "web", "浏览器 click (1050, 680)", "点击元素", "(1050, 680)"],
      ["run_command", "run", "运行命令行工具", "运行命令", "运行命令行工具"],
    ];

    for (const [name, category, summary, expectedVerb, expectedSummary] of cases) {
      const classified = classifyTraceEntry({
        kind: "tool",
        id: `case-${name}-${summary}`,
        ts: 1000,
        step: {
          id: `s-${name}`,
          callId: `c-${name}`,
          name,
          category: category as "other" | "web" | "run",
          summary,
          input: {},
          running: false,
          isError: false,
          ts: 1000,
        },
      });
      assert.equal(classified.verb, expectedVerb, `verb mismatch for "${summary}"`);
      assert.equal(classified.summary, expectedSummary, `summary mismatch for "${summary}"`);
    }
  });

  test("PBT: resolveCompactStreamPresentation enforces zero synthetic planning leaks and zero header/row duplication across 150 randomized turns", () => {
    const gen = makeGen((rng) => {
      const stepCount = rng.int(1, 10);
      const isLive = rng.bool();
      const hasRunningTail = isLive && rng.bool();
      const open = rng.bool();
      const busyLabel = rng.pick([
        "正在分析结果，规划下一步…",
        "正在分析结果并规划下一步…",
        "正在思考…",
        "正在核对结果…",
        null,
      ]);
      const baseTs = 1_770_000_000_000;
      const traceSteps: AssistantTraceStep[] = [];
      for (let i = 0; i < stepCount; i += 1) {
        const isLast = i === stepCount - 1;
        const kind = rng.pick(["thinking", "tool", "note", "browser", "command"] as const);
        if (kind === "thinking") {
          traceSteps.push({
            id: `pbt-th-${i}`,
            kind: "thinking",
            title: "思考过程",
            content: `分析阶段 ${i + 1}`,
            status: isLast && hasRunningTail ? "running" : "done",
            startedAt: baseTs + i * 400,
            durationMs: 300,
          });
        } else if (kind === "note") {
          traceSteps.push({
            id: `pbt-nt-${i}`,
            kind: "note",
            title: `状态记录 ${i + 1}`,
            status: "done",
            startedAt: baseTs + i * 400,
            durationMs: 20,
          });
        } else {
          traceSteps.push({
            id: `pbt-tl-${i}`,
            kind,
            title: kind === "tool" ? `桌面操控（主机-${i + 1}）` : `执行命令 · step-${i + 1}`,
            status: isLast && hasRunningTail ? "running" : "done",
            startedAt: baseTs + i * 400,
            durationMs: 300,
          });
        }
      }
      return { value: { traceSteps, isLive, open, busyLabel, baseTs }, children: () => [] };
    });

    assertProperty(
      gen,
      ({ traceSteps, isLive, open, busyLabel, baseTs }) => {
        const row = buildAssistantActivityGroupRow(
          {
            id: "pbt-t050",
            ts: baseTs + traceSteps.length * 400,
            role: "assistant",
            text: isLive ? "" : "已完成。",
            traceSteps,
            streaming: isLive,
          },
          { isTurnActive: isLive, busyLabel, startedAt: baseTs },
        );
        const classified = row.entries.map(classifyTraceEntry);
        const header = buildDeepSeekHeaderSummary(row, classified, isLive);
        const view = resolveCompactStreamPresentation({ classified, header, open });

        assert.ok(view.visibleEntries.length >= 1);
        assert.equal(
          view.visibleEntries.some((e) => isSyntheticPlanningTraceEntry(e)),
          false,
          "Synthetic -planning-next row must never leak into visible timeline rows when concrete steps exist",
        );
        assert.equal(
          isGenericPlanningPlaceholder(view.headerSnippet),
          false,
          `Generic planning filler must never appear in headerSnippet: "${view.headerSnippet}"`,
        );
        if (open && view.headerSnippet) {
          const last = view.visibleEntries[view.visibleEntries.length - 1];
          assert.notEqual(view.headerSnippet, (last?.summary ?? "").trim(), "Open header must not repeat last visible row summary");
        }
      },
      { name: "t050-zero-duplicate-live-trace", runs: 150 },
    );
  });

  test("compact-trace.css defines fine vertical rail, compact desktop rows, and passes brand-hygiene watchdog with zero forbidden copy", () => {
    const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/compact-trace.css"), "utf8");
    const tsx = readFileSync(resolve(DESKTOP_ROOT, "src/components/CompactTraceViewport.tsx"), "utf8");
    const execLib = readFileSync(resolve(DESKTOP_ROOT, "src/lib/assistantExecProgress.ts"), "utf8");
    const modeLib = readFileSync(resolve(DESKTOP_ROOT, "src/lib/compactTraceMode.ts"), "utf8");

    assert.match(css, /\.asst-exec-chain\.is-chatui\s+\.ctv-root\.mode-deepseek\s+\.ctv-ds-viewport\.asst-exec-steps\s*\{[^}]*border-left:\s*1px solid/s);
    assert.match(css, /@media\s*\(hover:\s*hover\)\s+and\s+\(pointer:\s*fine\)/);
    assert.equal(css.includes(":has("), false);
    assert.doesNotMatch(css, /#(?:fff|ffffff|000|000000)\b/i);

    for (const [rel, src] of [
      ["apps/desktop/src/styles/compact-trace.css", css],
      ["apps/desktop/src/components/CompactTraceViewport.tsx", tsx],
      ["apps/desktop/src/lib/assistantExecProgress.ts", execLib],
      ["apps/desktop/src/lib/compactTraceMode.ts", modeLib],
    ] as const) {
      assert.deepEqual(watchdog.scanBrandText(rel, src), [], `${rel} must pass brand-hygiene-watchdog`);
    }
  });

  test("Real Headless Chromium (Light & Dark): unified single header, 1px vertical rail, compact 26px rows, 0px expand shift, 0 clipping/occlusion", async (t) => {
    const entry = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { buildAssistantActivityGroupRow } from "/src/lib/assistantExecProgress.ts";
import { CompactTraceViewport } from "/src/components/CompactTraceViewport.tsx";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
import "/src/styles/assistant-call.css";
import "/src/styles/collab-bot-stage.css";
import "/src/styles/compact-trace.css";

const h = React.createElement;
const root = createRoot(document.getElementById("test"));
const frame = () => new Promise((r) => requestAnimationFrame(r));

function Harness() {
  const now = Date.now();
  const baseItem = {
    id: "t050-browser",
    ts: now,
    role: "assistant",
    text: "",
    streaming: true,
    traceSteps: [
      { id: "th-1", kind: "thinking", title: "思考过程", content: "Listing Mac apps", status: "done", startedAt: now - 29_000, durationMs: 1800 },
      { id: "nt-1", kind: "note", title: "已切换至备用模型 GPT-6.1 Terra", status: "done", startedAt: now - 27_000, durationMs: 50 },
      { id: "cu-1", kind: "tool", title: "桌面操控（1b96cf2d0005）", status: "done", startedAt: now - 25_000, durationMs: 3200 },
      { id: "th-2", kind: "thinking", title: "思考过程", content: "Trying the exact name", status: "done", startedAt: now - 19_000, durationMs: 1200 },
      { id: "cu-2", kind: "tool", title: "桌面操控（家里的 Mac）", status: "done", startedAt: now - 14_000, durationMs: 4200 },
    ],
  };
  const liveRow = buildAssistantActivityGroupRow(baseItem, {
    isTurnActive: true,
    busyLabel: "正在分析结果，规划下一步…",
    startedAt: now - 29_000,
  });
  const settledRow = buildAssistantActivityGroupRow(
    { ...baseItem, id: "t050-settled", text: "完成。", streaming: false },
    { isTurnActive: false, busyLabel: null, startedAt: now - 29_000 },
  );
  return h("div", {
    className: "assistant-pane-root is-full-stage",
    "data-chatui-parity": "1",
    "data-conversation": "main",
    style: { width: "760px", padding: "20px", background: "var(--page)", color: "var(--ink)" },
  },
    h("div", { id: "live-box", className: "asst-turn-progress-stack" },
      h("div", { className: "asst-exec-chain is-chatui is-running is-live" },
        h("div", { className: "pk-trace-motion" },
          h(CompactTraceViewport, { mode: "deepseek", row: liveRow, groupActive: true, headerBtnClassName: "asst-exec-head", viewportClassName: "asst-exec-steps" })
        )
      )
    ),
    h("div", { id: "settled-box", className: "asst-turn-progress-stack", style: { marginTop: "20px" } },
      h("div", { className: "asst-exec-chain is-chatui" },
        h("div", { className: "pk-trace-motion" },
          h(CompactTraceViewport, { mode: "deepseek", row: settledRow, groupActive: false, headerBtnClassName: "asst-exec-head", viewportClassName: "asst-exec-steps" })
        )
      )
    )
  );
}

window.run = async (theme) => {
  document.documentElement.dataset.theme = theme;
  flushSync(() => root.render(h(Harness, { key: theme })));
  await frame();
  await frame();

  const liveBox = document.getElementById("live-box");
  const liveText = (liveBox.innerText || "").replace(/\s+/g, " ").trim();
  const liveVp = liveBox.querySelector('[data-testid="compact-trace-deepseek-viewport"]');
  const liveRows = [...liveBox.querySelectorAll("button.ctv-ds-row")];
  const rowHeights = liveRows.map((b) => Math.round(b.getBoundingClientRect().height));
  const bottomFooters = document.querySelectorAll(".ctv-ds-footer").length;

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const allBtns = [...document.querySelectorAll("button")];
  const badBtns = [];
  for (const b of allBtns) {
    const r = b.getBoundingClientRect();
    const clipped = r.left < 0 || r.top < 0 || r.right > vw + 1 || r.bottom > vh + 1;
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const occluded = !hit || (hit !== b && !b.contains(hit));
    if (clipped || occluded) badBtns.push({ text: (b.innerText || "").slice(0, 32), clipped, occluded });
  }

  // Click settled header and measure horizontal shift of trailing meta
  const settledHead = document.querySelector('#settled-box [data-testid="compact-trace-deepseek-header"]');
  const settledMeta = document.querySelector('#settled-box [data-testid="compact-trace-deepseek-footer"]');
  const beforeRight = settledMeta.getBoundingClientRect().right;
  settledHead.click();
  await frame();
  const expandedVp = Boolean(document.querySelector('#settled-box [data-testid="compact-trace-deepseek-viewport"]'));
  const afterRight = settledMeta.getBoundingClientRect().right;
  settledHead.click();
  await frame();
  const collapsedAgain = !document.querySelector('#settled-box [data-testid="compact-trace-deepseek-viewport"]');

  return {
    liveRowCount: liveRows.length,
    liveFooterCount: liveBox.querySelectorAll('[data-testid="compact-trace-deepseek-footer"]').length,
    bottomFooters,
    planningCount: (liveText.match(/正在分析结果/g) || []).length,
    hasDuplicateDesktop: liveText.includes("桌面操控"),
    hasVerboseNote: liveText.includes("记录"),
    railWidth: getComputedStyle(liveVp).borderLeftWidth,
    maxRowHeight: Math.max(...rowHeights),
    badBtns,
    expandedVp,
    collapsedAgain,
    metaShiftPx: Math.abs(afterRight - beforeRight),
  };
};
`;

    await runRendererProbe(
      t,
      { entry, entries: ["src/components/CompactTraceViewport.tsx", "src/lib/assistantExecProgress.ts"] },
      async (page) => {
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 960,
          height: 760,
          deviceScaleFactor: 1,
          mobile: false,
        });
        for (const theme of ["light", "dark"] as const) {
          const res = await page.evalJson(`window.run(${JSON.stringify(theme)})`);
          assert.equal(res.liveRowCount, 5, `[${theme}] expected 5 concrete rows (no synthetic planning row)`);
          assert.equal(res.liveFooterCount, 1, `[${theme}] expected exactly 1 unified live status meta`);
          assert.equal(res.bottomFooters, 0, `[${theme}] expected 0 stacked bottom .ctv-ds-footer bars`);
          assert.equal(res.planningCount, 0, `[${theme}] expected 0 repeated filler planning phrases in visible text`);
          assert.equal(res.hasDuplicateDesktop, false, `[${theme}] expected 0 duplicate 桌面操控 labels`);
          assert.equal(res.hasVerboseNote, false, `[${theme}] expected 0 verbose 记录 prefixes`);
          assert.equal(res.railWidth, "1px", `[${theme}] expected 1px hairline vertical rail`);
          assert.ok(res.maxRowHeight <= 30, `[${theme}] expected compact desktop row height <=30px, got ${res.maxRowHeight}`);
          assert.deepEqual(res.badBtns, [], `[${theme}] expected 0 clipped or occluded buttons`);
          assert.equal(res.expandedVp, true, `[${theme}] settled header must expand on click`);
          assert.equal(res.collapsedAgain, true, `[${theme}] settled header must collapse cleanly on second click`);
          assert.ok(res.metaShiftPx <= 1, `[${theme}] header meta must not shift on expand, shifted ${res.metaShiftPx}px`);
        }
      },
    );
  });
});
