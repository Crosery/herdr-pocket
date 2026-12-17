import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { assistantMemoryStore } from "../src/lib/assistant.ts";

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

const paneSrc = readFileSync(new URL("../src/views/settings/AssistantMemoryPane.tsx", import.meta.url), "utf8");
const cssSrc = readFileSync(new URL("../src/styles/assistant-memory.css", import.meta.url), "utf8");
const libSrc = readFileSync(new URL("../src/lib/assistant.ts", import.meta.url), "utf8");

describe("Memory V2 Desktop governance UI & guardrails", () => {
  it("renders Core/Archival utilization bar, Sleep-Time consolidate button, and Clean-Slate reset button via Pocket primitives", () => {
    const prev = assistantMemoryStore.get();
    try {
      assistantMemoryStore.set({
        ...prev,
        loading: false,
        error: null,
        nodes: [
          {
            id: "mem_core_1",
            fact: "正式版发布前必须经我确认，默认只发测试版",
            summary: "发版渠道规则",
            category: "发布",
            tags: ["发版", "测试版"],
            temporalKind: "commitment",
            authority: "owner",
            validity: "current",
            confidence: 0.95,
            sourceCount: 1,
            attention: 1,
            tier: "hot",
            pinned: true,
            version: 1,
            recallCount: 4,
            usefulCount: 3,
            createdAt: Date.now() - 10_000,
            updatedAt: Date.now() - 10_000,
          },
        ],
        edges: [],
        stats: {
          totalNodes: 1,
          totalEdges: 0,
          byTier: { hot: 1, warm: 0, cold: 0, dormant: 0 },
          byValidity: { current: 1, needs_review: 0, disputed: 0, historical: 0 },
          pinnedCount: 1,
          revision: 5,
          engine: "rust-wasm",
          indexBuildMs: 1.2,
          lastQueryMs: 0.4,
          recalledNodes: 1,
          neverRecalledNodes: 0,
          durableNodes: 1,
          transientNodes: 0,
          totalRecallHits: 4,
          recalledRatePct: 100,
          coreNodes: 1,
          archivalNodes: 0,
          usefulNodes: 1,
          totalUsefulHits: 3,
          effectiveUtilizationPct: 100,
          admissionBlockedCount: 12,
        },
      });
      const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(AssistantMemoryPane)));
      assert.match(html, /data-testid="memory-utilization-bar"/);
      assert.match(html, /核心常驻 1/);
      assert.match(html, /按需 0/);
      assert.match(html, /实际命中/);
      assert.match(html, /100%/);
      assert.match(html, /data-testid="memory-consolidate-btn"/);
      assert.match(html, /睡眠整理/);
      assert.match(html, /data-testid="memory-reset-btn"/);
      assert.match(html, /清空重建/);
    } finally {
      assistantMemoryStore.set(prev);
    }
  });

  it("enforces UI guardrails (PocketModal confirm, zero window.confirm, zero emoji, zero hardcoded hex/has)", () => {
    assert.match(paneSrc, /data-testid="memory-reset-confirm"/);
    assert.match(paneSrc, /PocketModal/);
    assert.match(paneSrc, /PocketSwitch/);
    assert.doesNotMatch(paneSrc, /window\.confirm/);
    assert.doesNotMatch(paneSrc, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(cssSrc, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(cssSrc, /#(?:fff|000)\b/i);
    assert.doesNotMatch(cssSrc, /:has\(/);
    assert.match(libSrc, /\/v1\/assistant\/memories\/consolidate/);
    assert.match(libSrc, /\/v1\/assistant\/memories\/reset/);
  });
});
