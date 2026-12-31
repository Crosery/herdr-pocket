import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { COMMON_ACP_HARNESS_CATALOG, type AcpHarnessInfoView } from "@herdr-pocket/protocol";
import { assertProperty, gen, makeGen } from "../../../tests/_pbt.ts";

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

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");

describe("Clean single-column side drawer, harness-first quick onboarding, and 1-click ACP composer switcher", () => {
  test("Companion Phone OS models subpage renders single-column quick switcher instead of cramped 2-column ProviderMasterDetailWorkbench", async () => {
    const { AssistantInlineOnboarding } = await import(
      "../src/components/AssistantInlineWorkspace"
    );
    const { AssistantPhoneConfigSubPage, MobileAssistantConfigPanel } = await import(
      "../src/components/AssistantPhoneConfigSubPages"
    );
    const { ToastProvider } = await import("../src/components/PocketUI");
    const { assistantConfigStore } = await import("../src/lib/assistant");

    assistantConfigStore.set({
      loading: false,
      prompts: [],
      config: {
        rev: 3,
        name: "小羊",
        executionMode: "acp",
        acp: {
          harness: "claude",
          fallbackToModel: true,
          permissionMode: "auto",
          fallbacks: [],
        },
        providers: [
          {
            id: "custom",
            label: "网关服务",
            protocol: "anthropic",
            baseUrl: "https://api.example.com",
            key: { set: true, hint: "1234", from: "server" },
            from: "server",
          },
        ],
        models: [
          { provider: "custom", model: "claude-sonnet-4-6-long-display-name" },
          { provider: "custom", model: "gpt-5.4-pro-preview" },
        ],
        voice: { provider: null, key: { set: false, from: null }, from: "server" },
        edited: false,
        warnings: [],
      },
    });

    const phoneModelsHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(AssistantPhoneConfigSubPage, { subPage: "models", onNavigate: () => {}, onBack: () => {} }),
      ),
    );

    assert.ok(
      !phoneModelsHtml.includes('data-testid="assistant-providers-studio"'),
      "Compact Phone OS viewport MUST NOT cram the 2-column ProviderMasterDetailWorkbench into subPage=models",
    );
    assert.ok(
      phoneModelsHtml.includes('data-testid="assistant-drawer-models-quick"'),
      "Phone OS models subpage must render dedicated single-column quick model & provider panel",
    );
    assert.ok(
      !phoneModelsHtml.includes('data-testid="drawer-open-full-models-btn"'),
      "Phone OS models subpage must not render dead button to retired desktop Assistant Settings window",
    );

    const mobileModelsHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(MobileAssistantConfigPanel, { subTab: "models", onSubTab: () => {} }),
      ),
    );
    assert.ok(
      mobileModelsHtml.includes('data-testid="assistant-providers-studio"'),
      "Wide mobile config panel still renders the full ProviderMasterDetailWorkbench",
    );

    assistantConfigStore.set({ ...assistantConfigStore.get(), config: null });
    const onboardingHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(AssistantInlineOnboarding, { onClose: () => {}, onApplied: () => {} }),
      ),
    );
    assert.ok(
      onboardingHtml.includes('data-testid="onboarding-acp-harness-grid"'),
      "Quick onboarding must render visual ACP agent harness selection grid",
    );
    assert.ok(
      onboardingHtml.includes('data-testid="assistant-onboarding-apply-btn"'),
      "Quick onboarding must preserve apply button testid",
    );
  });

  test("AssistantView composer switcher reflects active ACP harness and models.css uses container-responsive layout", () => {
    const assistantViewSrc = readFileSync(resolve(DESKTOP_SRC, "views/AssistantView.tsx"), "utf8");
    const modelsCss = readFileSync(resolve(DESKTOP_SRC, "styles/models.css"), "utf8");

    assert.match(
      assistantViewSrc,
      /assistant-driver-acp-section/,
      "Composer driver switcher popover must expose 1-click ACP agent harness switching section",
    );
    assert.match(
      assistantViewSrc,
      /executionMode === "acp"/,
      "Composer pill must display active ACP harness when executionMode is 'acp' instead of stale HTTP model name",
    );
    assert.match(
      modelsCss,
      /@container\b[\s\S]{0,240}\.pv-studio\s*\{[\s\S]{0,120}grid-template-columns:\s*minmax\(0,\s*1fr\)/,
      "models.css must collapse .pv-studio to single column via @container when placed inside narrow containers",
    );
  });

  test("PBT: mergeAcpHarnessCatalog deterministically orders detected harnesses first without duplicates across 300 subsets", async () => {
    const { mergeAcpHarnessCatalog } = await import("../src/components/AcpHarnessGridPicker");
    const ids = COMMON_ACP_HARNESS_CATALOG.map((c) => c.id);
    const liveEntryGen = gen.map(
      gen.chain(gen.int(0, ids.length - 1), (idx) =>
        gen.map(gen.bool(), (available): AcpHarnessInfoView => ({
          id: ids[idx]!,
          label: `${ids[idx]} live`,
          command: ids[idx]!,
          args: ["acp"],
          available,
          supportsModelSelect: available,
          supportsSessionResume: available,
        })),
      ),
      (x) => x,
    );
    const listGen = makeGen((rng) => {
      const len = rng.int(0, 14);
      const out: AcpHarnessInfoView[] = [];
      for (let i = 0; i < len; i++) {
        out.push(liveEntryGen.generate(rng, 20).value);
      }
      return { value: out, children: () => [] };
    });

    assertProperty(listGen, (liveList) => {
      const merged = mergeAcpHarnessCatalog(liveList);
      const seen = new Set<string>();
      let sawUnavailable = false;
      for (const item of merged) {
        assert.ok(!seen.has(item.id), `duplicate harness id ${item.id}`);
        seen.add(item.id);
        if (!item.available) {
          sawUnavailable = true;
        } else {
          assert.equal(sawUnavailable, false, "all available harnesses must sort ahead of unavailable ones");
        }
      }
      assert.equal(merged.length, COMMON_ACP_HARNESS_CATALOG.length);
    }, { name: "acp-catalog-merge-ordering", runs: 300 });
  });
});
