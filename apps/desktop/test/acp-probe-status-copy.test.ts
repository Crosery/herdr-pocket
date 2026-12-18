import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AcpHarnessInfoView } from "@herdr-pocket/protocol";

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

describe("Desktop ACP probe status copy accuracy (never falsely labels transient failures as 未安装)", () => {
  test("AssistantUnifiedModelPopover and AcpHarnessGridPicker render real probe statuses instead of 未安装", async () => {
    const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover");
    const { AcpHarnessGridPicker, mergeAcpHarnessCatalog } = await import("../src/components/AcpHarnessGridPicker");

    const harnesses: AcpHarnessInfoView[] = [
      {
        id: "dsh",
        label: "DSH",
        command: "dsh",
        args: ["--profile", "acp"],
        available: false,
        probeStatus: "timeout",
        probeError: "timeout",
        supportsModelSelect: false,
        supportsSessionResume: false,
      },
      {
        id: "pi",
        label: "Pi",
        command: "pi",
        args: [],
        available: false,
        probeStatus: "cancelled",
        probeError: "cancelled",
        supportsModelSelect: false,
        supportsSessionResume: false,
      },
      {
        id: "kimi",
        label: "Kimi CLI",
        command: "kimi",
        args: ["acp"],
        available: false,
        probeStatus: "error",
        probeError: "rpc_error",
        supportsModelSelect: false,
        supportsSessionResume: false,
      },
      {
        id: "qwen",
        label: "Qwen Code",
        command: "qwen",
        args: ["--acp"],
        available: false,
        probeStatus: "missing_binary",
        probeError: "harness_unavailable",
        supportsModelSelect: false,
        supportsSessionResume: false,
      },
    ];

    const merged = mergeAcpHarnessCatalog(harnesses);
    assert.equal(merged.find((m) => m.id === "dsh")?.probeStatus, "timeout");
    assert.equal(merged.find((m) => m.id === "pi")?.probeStatus, "cancelled");
    assert.equal(merged.find((m) => m.id === "kimi")?.probeStatus, "error");
    assert.equal(merged.find((m) => m.id === "qwen")?.probeStatus, "missing_binary");

    const popoverHtml = renderToStaticMarkup(
      createElement(AssistantUnifiedModelPopover, {
        embedded: true,
        acpOnly: true,
        cfg: null,
        harnesses,
        driverMode: "model",
        activeAgentKey: null,
        selectedAcp: { harness: "dsh" },
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
      }),
    );
    assert.ok(popoverHtml.includes("探测超时"), "timeout harness must show 探测超时");
    assert.equal(popoverHtml.includes("这台电脑未安装"), false, "timeout harness must NEVER say 这台电脑未安装");

    const gridHtml = renderToStaticMarkup(
      createElement(AcpHarnessGridPicker, {
        value: "dsh",
        onChange: () => {},
        harnesses,
      }),
    );
    assert.ok(gridHtml.includes("探测超时"), "grid picker must show 探测超时 for timed-out DSH");
    assert.equal(gridHtml.includes("dsh · 未安装"), false, "grid picker must NEVER label timed-out DSH as 未安装");
  });
});
