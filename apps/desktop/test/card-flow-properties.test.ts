import assert from "node:assert/strict";
import test from "node:test";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssistantItem } from "@herdr-pocket/protocol";
import { seeded } from "../../../tests/_seed.ts";

// The package test loader resolves aliases; Node cannot strip JSX or load styles itself.
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export {};" };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const path = fileURLToPath(url);
    return {
      format: "module",
      shortCircuit: true,
      source: ts.transpileModule(readFileSync(path, "utf8"), {
        fileName: path,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          jsx: ts.JsxEmit.ReactJSX,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText,
    };
  },
});
const { AssistantBubble, AssistantView } = await import("../src/views/AssistantView.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { assistantStore } = await import("../src/lib/assistant.ts");

test("remounted notice and action cards keep CTAs out of the terminal keybar across variable content", () => {
  const pick = seeded(736),
    initial = assistantStore.get();
  try {
    for (let round = 0; round < 100; round++) {
      let linked = 0;
      const items: AssistantItem[] = Array.from({ length: 1 + pick(8) }, (_, i) => {
        const id = `item-${i}`,
          label = "文".repeat(1 + pick(100)),
          agent = pick(3) ? `host/hc:${i}` : undefined;
        if (agent) linked++;
        if (pick(2))
          return {
            id,
            role: "notice",
            ts: 1,
            text: label,
            notice: {
              id,
              kind: "done",
              title: label,
              body: label,
              ts: 1,
              agent,
              verdict: (["ok", "running", "progress", "decide", "paused", "stopped", "failed"] as const)[pick(7)],
            },
          };
        return {
          id,
          role: "assistant",
          ts: 1,
          text: label,
          action: {
            id,
            kind: "send",
            summary: label,
            agent,
            state: (["done", "pending", "failed"] as const)[pick(3)]!,
          },
        };
      });
      assistantStore.set({ items, ready: true, loaded: true, busy: false });
      const html = renderToStaticMarkup(
        React.createElement(
          ToastProvider,
          null,
          React.createElement(
            "div",
            null,
            items.map((item) => React.createElement(AssistantBubble, { key: item.id, item, onOpenAgent() {} })),
          ),
        ),
      );
      const viewHtml = renderToStaticMarkup(
        React.createElement(ToastProvider, null, React.createElement(AssistantView, { onOpenAgent() {} })),
      );
      const tags = [...html.matchAll(/<button\b[^>]*class="([^"]*)"[^>]*>/g)];
      const viewTags = [...viewHtml.matchAll(/<button\b[^>]*class="([^"]*)"[^>]*>/g)];
      assert.equal(tags.filter((t) => t[1]!.split(/\s+/).includes("assistant-card-cta")).length, linked);
      assert.ok(tags.every((t) => !t[1]!.split(/\s+/).includes("term-key")));
      assert.ok(viewTags.every((t) => !t[1]!.split(/\s+/).includes("term-key")));
    }
  } finally {
    assistantStore.set(initial);
  }
});
