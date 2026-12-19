import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AcpHarnessInfoView, AssistantConfigView } from "@herdr-pocket/protocol";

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

const BASE_CFG: AssistantConfigView = {
  rev: 3,
  name: "小羊",
  providers: [],
  models: [],
  voice: { provider: null, hasKey: false },
  executionMode: "acp",
  acp: {
    harness: "omp",
    model: "gemini-4-hydrogen",
    effort: "high",
    fallbackToModel: false,
    permissionMode: "auto",
  },
  subAssistant: {
    enabled: true,
    model: null,
    autoMemory: true,
    autoCalendar: true,
    autoWake: true,
  },
  edited: true,
  warnings: [],
};

const HARNESSES: AcpHarnessInfoView[] = [
  { id: "claude", label: "Claude Code", command: "claude", args: [], available: true, supportsModelSelect: true, supportsSessionResume: true },
  { id: "codex", label: "Codex", command: "codex", args: ["exec"], available: true, supportsModelSelect: true, supportsSessionResume: true },
  { id: "omp", label: "OMP", command: "omp", args: ["acp"], available: true, supportsModelSelect: true, supportsSessionResume: true },
  { id: "opencode", label: "OpenCode", command: "opencode", args: ["acp"], available: true, supportsModelSelect: true, supportsSessionResume: true },
  { id: "gemini", label: "Gemini CLI", command: "gemini", args: ["--acp"], available: true, supportsModelSelect: true, supportsSessionResume: true },
];

describe("Desktop ACP error recovery card & labelled unified picker rail", () => {
  test("recovery card never shows 快速切换电脑助手 when already in ACP mode, and preserves it in model mode", async () => {
    const { getAssistantReplyErrorRecoveryCopy } = await import("../src/views/AssistantView");
    const acpCopy = getAssistantReplyErrorRecoveryCopy("acp");
    assert.equal(acpCopy.isAcp, true);
    assert.ok(!acpCopy.prompt.includes("快速切换电脑助手"));
    assert.ok(!acpCopy.primaryLabel.includes("快速切换电脑助手"));
    assert.equal(acpCopy.primaryLabel, "切换智能体或模型");
    assert.equal(acpCopy.secondaryLabel, "助理设置");

    const modelCopy = getAssistantReplyErrorRecoveryCopy("model");
    assert.equal(modelCopy.isAcp, false);
    assert.equal(modelCopy.primaryLabel, "快速切换电脑助手");
    assert.equal(modelCopy.secondaryLabel, "检查模型设置");
  });

  test("AssistantUnifiedModelPopover renders readable text labels alongside icons in the left rail", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");
    const html = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        cfg: BASE_CFG,
        harnesses: HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    assert.ok(html.includes("v3-ump-rail-label"), "rail items must render readable text labels");
    for (const label of ["Claude", "Codex", "OMP", "OpenCode", "Gemini", "API 模型"]) {
      assert.ok(html.includes(label), `expected labelled rail to display "${label}"`);
    }
  });
});
