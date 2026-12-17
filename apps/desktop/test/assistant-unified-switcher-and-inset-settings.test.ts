import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  COMMON_ACP_HARNESS_CATALOG,
  mergeAcpHarnessModelChoices,
} from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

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

describe("Unified 2-pane model/agent/effort switcher, inset-grouped settings, and editorial onboarding", () => {
  test("AssistantUnifiedModelPopover renders search, 2-pane rail, seeded models, and 5-stop effort bar", async () => {
    const { AssistantUnifiedModelPopover } = await import(
      "../src/components/AssistantUnifiedModelPopover"
    );
    const { AssistantInlineOnboarding } = await import(
      "../src/components/AssistantInlineWorkspace"
    );
    const { ToastProvider } = await import("../src/components/PocketUI");

    const popoverHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        cfg: {
          rev: 1,
          name: "小羊",
          executionMode: "acp",
          acp: {
            harness: "claude",
            model: "claude-sonnet-4-6",
            effort: "high",
            fallbackToModel: true,
            permissionMode: "auto",
            fallbacks: [],
          },
          providers: [],
          models: [],
          voice: { provider: null, key: { set: false, from: null }, from: "server" },
          edited: false,
          warnings: [],
        },
        harnesses: [
          {
            id: "claude",
            label: "Claude Code",
            command: "claude",
            args: [],
            available: true,
            supportsModelSelect: true,
            supportsSessionResume: true,
          },
        ],
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
        testId: "test-unified-popover",
      }),
    );

    assert.ok(popoverHtml.includes('data-testid="test-unified-popover"'));
    assert.ok(popoverHtml.includes("Claude Sonnet 4.6"), "must render seeded model choices immediately");
    assert.ok(popoverHtml.includes('data-testid="ump-effort-high"'), "must render 5-stop effort control");

    const onboardingHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(AssistantInlineOnboarding, { onClose: () => {}, onApplied: () => {} }),
      ),
    );
    assert.ok(onboardingHtml.includes('data-testid="onboarding-step-1-btn"'));
    assert.ok(onboardingHtml.includes('data-testid="onboarding-model-pills"'));
  });

  test("PBT: mergeAcpHarnessModelChoices deduplicates live + seeded models and preserves explicit currentModel", () => {
    const ids = COMMON_ACP_HARNESS_CATALOG.map((c) => c.id);
    const modelMergeGen = makeGen((rng) => {
      const harnessId = rng.pick(ids);
      const count = rng.int(0, 6);
      const live: Array<{ id: string; label?: string }> = [];
      for (let i = 0; i < count; i++) {
        const id = rng.pick(["claude-sonnet-4-6", "gpt-5.4", `live-model-${i}`, "default", ""]);
        live.push({ id, label: `Live ${id}` });
      }
      const current = rng.pick(["", "default", "claude-sonnet-4-6", "custom-account-model"]);
      return { value: { harnessId, live, current }, children: () => [] };
    });

    assertProperty(
      modelMergeGen,
      ({ harnessId, live, current }) => {
        const choices = mergeAcpHarnessModelChoices(harnessId, live, current);
        const seen = new Set<string>();
        for (const c of choices) {
          assert.ok(c.id && c.id !== "default", "must filter empty and 'default' sentinel ids");
          assert.ok(!seen.has(c.id), `duplicate model choice ${c.id}`);
          seen.add(c.id);
        }
        if (current && current !== "default") {
          assert.ok(seen.has(current), "explicit currentModel must always remain selectable");
        }
      },
      { name: "acp-model-choices-merge", runs: 300 },
    );
  });
});
