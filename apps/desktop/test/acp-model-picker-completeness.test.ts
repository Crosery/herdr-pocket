import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  ACP_PICKER_INITIAL_VISIBLE_MODELS,
  filterAndWindowAcpModels,
  mergeAcpHarnessModelChoices,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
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

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

describe("Desktop & Mobile ACP model picker completeness, provider disambiguation & >500 model performance", () => {
  test("AssistantUnifiedModelPopover hydrates live models directly from harnesses[].models (Antigravity 29 & OpenCode/Pi 524) without secondary fetch and handles >500 models smoothly", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");

    const agyModels: AcpModelOptionView[] = [
      { id: "gemini-4-neon", label: "Gemini 4 Neon", isDefault: true, thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", thinkingLevels: ["low", "medium", "high"] },
      { id: "gemini-helium", label: "Gemini Helium", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
      { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", thinkingLevels: ["low", "medium", "high"] },
    ];

    const bigPiModels: AcpModelOptionView[] = Array.from({ length: 540 }, (_, i) => ({
      id: i === 539 ? "openrouter/anthropic/claude-opus-5-5" : `acme-gw/model-${i}`,
      label: i === 539 ? "Claude Opus 5.5" : `Model ${i}`,
      description: i === 539 ? "openrouter/anthropic" : "acme-gw",
    }));

    const harnesses: AcpHarnessInfoView[] = [
      {
        id: "antigravity",
        label: "Antigravity",
        command: "agy",
        args: ["acp"],
        available: true,
        probeStatus: "installed",
        version: "1.6.0",
        supportsModelSelect: true,
        supportsSessionResume: true,
        models: agyModels,
      },
      {
        id: "pi",
        label: "Pi",
        command: "pi",
        args: ["(builtin-acp)"],
        available: true,
        probeStatus: "installed",
        version: "1.10.0",
        supportsModelSelect: true,
        supportsSessionResume: true,
        models: bigPiModels,
      },
    ];

    const agyHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: null,
        harnesses,
        driverMode: "model",
        activeAgentKey: null,
        selectedAcp: { harness: "antigravity", model: "claude-opus-5-5" },
        onSelectAcp: () => {},
        onSelectEffort: () => {},
        onSelectHttpModel: () => {},
      }),
    );

    // All 8 Antigravity base models appear immediately on first render without phantom static seeds
    for (const m of agyModels) {
      assert.ok(agyHtml.includes(`data-testid="ump-model-antigravity-${m.id}"`), `must render ${m.id} immediately`);
    }
    assert.equal(agyHtml.includes("ump-model-antigravity-gemini-2.5-pro"), false, "live Antigravity scan must not mix in phantom unsupported seed models");
    assert.ok(agyHtml.includes("8 个模型"), "pane header must show discovered model count");

    // 540-model Pi pane renders fast using progressive windowing, keeps selected #540 visible, and offers load-more + show-all
    const t0 = performance.now();
    const piHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: null,
        harnesses,
        driverMode: "model",
        activeAgentKey: null,
        selectedAcp: { harness: "pi", model: "openrouter/anthropic/claude-opus-5-5" },
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    assert.ok(performance.now() - t0 < 250, "540-model popover render must remain fast (<250ms)");
    assert.ok(piHtml.includes('data-testid="ump-model-pi-openrouter/anthropic/claude-opus-5-5"'), "selected model past initial window must remain visible");
    assert.ok(piHtml.includes('data-testid="ump-models-load-more-btn"'), "large catalog must expose progressive expand button");
    assert.ok(piHtml.includes('data-testid="ump-models-show-all-btn"'), "large catalog must expose show-all button");
    assert.ok(piHtml.includes("540 个模型"));
  });

  test("mergeAcpHarnessModelChoices preserves provider prefixes & tuple IDs without collisions, and pickers contain zero hard .slice(0, 6|8) truncations", () => {
    const mergedOpencode = mergeAcpHarnessModelChoices("opencode", [
      { id: "acme-gw/claude-opus-5-5", label: "AcmeGW/Claude Opus 5.5" },
      { id: "openrouter/anthropic/claude-opus-5-5", label: "OpenRouter/Anthropic: Claude Opus 5.5" },
      { id: "google/gemini-4-neon", label: "Google/Gemini 4 Neon" },
    ]);
    assert.equal(mergedOpencode.length, 3);
    assert.equal(mergedOpencode[0]?.label, "Claude Opus 5.5");
    assert.equal(mergedOpencode[0]?.detail, "AcmeGW");
    assert.equal(mergedOpencode[1]?.detail, "OpenRouter");
    assert.equal(mergedOpencode[2]?.label, "Gemini 4 Neon");
    assert.equal(mergedOpencode[2]?.detail, "Google");

    const mergedPrime = mergeAcpHarnessModelChoices("prime", [
      { id: '["google","gemini-2.5-flash"]', label: "Gemini 2.5 Flash (google)" },
      { id: '["gateway-a","acme-gw/gpt-6.2-sol"]', label: '["gateway-a","acme-gw/gpt-6.2-sol"]' },
    ]);
    assert.equal(mergedPrime[0]?.label, "Gemini 2.5 Flash (google)");
    assert.equal(mergedPrime[1]?.detail, "gateway-a");

    // Guardrail: neither desktop inline onboarding nor mobile pickers may hard-slice ACP models to 6 or 8 items
    for (const rel of [
      "apps/desktop/src/components/AssistantInlineWorkspace.tsx",
      "apps/mobile/src/app/assistant-config/models.tsx",
      "apps/mobile/src/components/MobileAssistantOnboardingModal.tsx",
    ]) {
      const src = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      assert.equal(/modelChoices\.slice\(0,\s*[68]\)/i.test(src), false, `${rel} must not hard-slice modelChoices`);
    }
  });

  test("PBT: mergeAcpHarnessModelChoices + filterAndWindowAcpModels preserve 100% searchability, uniqueness & selected visibility across 300 random large catalogs", () => {
    const catalogGen = makeGen((rng) => {
      const n = rng.int(1, 600);
      const live: AcpModelOptionView[] = [];
      for (let i = 0; i < n; i++) {
        const prov = rng.pick(["google", "acme-gw", "openrouter/anthropic", "custom-gw", ""]);
        const slug = `model-${i % Math.max(1, Math.floor(n * 0.9))}`;
        const id = prov ? `${prov}/${slug}` : slug;
        live.push({
          id,
          label: prov ? `${prov}/${slug}` : `Label ${slug}`,
          ...(i === 0 ? { isDefault: true } : {}),
        });
      }
      const pick = live[rng.int(0, live.length - 1)]!.id;
      const query = rng.pick(["", "acme-gw", "openrouter", `model-${rng.int(0, Math.min(n - 1, 20))}`]);
      return { value: { live, pick, query }, children: () => [] };
    });

    assertProperty(
      catalogGen,
      ({ live, pick, query }) => {
        const merged = mergeAcpHarnessModelChoices("opencode", live, pick);
        const ids = merged.map((m) => m.id);
        assert.equal(new Set(ids).size, ids.length, "merged models must be unique");
        assert.ok(ids.includes(pick), "selected model must always exist in merged list");

        // Full unfiltered list has 100% of unique non-default live IDs
        const expectedUnique = new Set(live.map((m) => m.id.trim()).filter((x) => x && x !== "default"));
        expectedUnique.add(pick);
        assert.equal(ids.length, expectedUnique.size);

        // Windowed view always caps rendered items to limit, preserves selectedId when matched, and accurately reports remainingCount
        const windowed = filterAndWindowAcpModels(merged, {
          query,
          limit: ACP_PICKER_INITIAL_VISIBLE_MODELS,
          selectedId: pick,
        });
        assert.ok(windowed.items.length <= ACP_PICKER_INITIAL_VISIBLE_MODELS);
        assert.equal(windowed.items.length + windowed.remainingCount, windowed.totalMatches);
        if (!query) {
          assert.ok(windowed.items.some((m) => m.id === pick), "selected model must remain visible inside the window");
        }
      },
      { name: "acp-picker-merge-and-window-pbt", runs: 300 },
    );
  });
});
