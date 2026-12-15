import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  clearAssistantMemorySearch,
  loadAssistantMemories,
} from "../src/lib/assistant.ts";
import {
  filterMemoryNodes,
  formatMemoryNodeSourceBrief,
  formatMemorySourceLabel,
  primaryMemorySource,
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

// Dynamic import required so registerHooks() above intercepts .tsx and .css before module evaluation.
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { AssistantMemoryPane } = await import("../src/views/settings/AssistantMemoryPane.tsx");
const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

test("MEMORY-PROVENANCE-0331-01: source labels, from_agent/from_task filters & SSR provenance jump bar", async () => {
  mockApi.resetAssistantMemories();
  settingsStore.set({ server: DEMO_URL });
  clearAssistantMemorySearch();

  const res = await loadAssistantMemories();
  assert.ok(res);

  const agentNodes = filterMemoryNodes(res.nodes, "from_agent");
  const taskNodes = filterMemoryNodes(res.nodes, "from_task");
  assert.ok(agentNodes.length >= 1, "demo dataset must include agent-sourced memory");
  assert.ok(taskNodes.length >= 1, "demo dataset must include task-bound memory");

  const mem02 = res.nodes.find((n) => n.id === "mem-02");
  assert.ok(mem02);
  const src = primaryMemorySource(mem02);
  assert.ok(src);
  assert.equal(formatMemorySourceLabel(src), "Agent · herdr手机端");
  assert.equal(formatMemoryNodeSourceBrief(mem02), "Agent · herdr手机端");

  // SSR renders filter tabs & provenance bar cleanly
  const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(AssistantMemoryPane)));
  assert.match(html, /data-testid="memory-filter-from_agent"/);
  assert.match(html, /data-testid="memory-filter-from_task"/);
  assert.match(html, /data-testid="memory-provenance-bar"/);
  assert.match(html, /data-testid="memory-source-agent-jump"/);
  assert.match(html, /data-testid="memory-linked-task-jump"/);
});

test("MEMORY-PROVENANCE-0331-02: Desktop & HarmonyOS UI guardrails (zero emoji, zero #fff/#000/:has(, task notice jump)", () => {
  const paneSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/AssistantMemoryPane.tsx"), "utf8");
  const cssSrc = readFileSync(resolve(DESKTOP_ROOT, "src/styles/assistant-memory.css"), "utf8");
  const assistantViewSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AssistantView.tsx"), "utf8");

  assert.match(paneSrc, /openAgentTab/);
  assert.match(paneSrc, /openTasksTab/);
  assert.match(paneSrc, /closeSettingsFrame/);
  assert.match(assistantViewSrc, /n\.taskId/);
  assert.match(assistantViewSrc, /查看关联任务/);

  assert.doesNotMatch(cssSrc, /#(?:fff(?:fff)?|000(?:000)?)\b/i);
  assert.doesNotMatch(cssSrc, /:has\(/);
  const emojiRe = /\p{Extended_Pictographic}/u;
  assert.equal(emojiRe.test(paneSrc), false);
  assert.equal(emojiRe.test(cssSrc), false);
});
