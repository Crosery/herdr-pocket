import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { AssistantItem } from "@herdr-pocket/protocol";
import { buildAssistantActivityGroupRow } from "../src/lib/assistantExecProgress.ts";
import {
  buildDeepSeekFooterPhase,
  buildDeepSeekHeaderSummary,
  classifyTraceEntry,
} from "../src/lib/compactTraceMode.ts";
import {
  buildMobileInterleavedTraceTimeline,
  classifyMobileToolIconName,
} from "../../mobile/src/lib/mobileCompanion.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      const cssContent = fs.readFileSync(new URL(url), "utf8");
      return { format: "module", source: `export default ${JSON.stringify(cssContent)};`, shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(fs.readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { CompactTraceViewport } = await import("../src/components/CompactTraceViewport.tsx");

describe("M1xM4 integration: ACP fallback kind=note trace steps render as note entries alongside thinking", () => {
  test("note fallback step + fallback model thinking keep both visible as distinct note & thinking entries", () => {
    const item: AssistantItem = {
      id: "asst-fallback-note-1",
      role: "assistant",
      text: "已通过备用模型完成答复。",
      ts: 1_760_000_005_000,
      model: "Gemini 4 Hydrogen",
      traceSteps: [
        {
          id: "acp-fallback-1",
          kind: "note",
          title: "已切换至备用模型 Gemini 4 Hydrogen",
          detail: "ACP 宿主机当前离线",
          status: "done",
          startedAt: 1_760_000_001_000,
          durationMs: 20,
        },
        {
          id: "thinking-fallback-1",
          kind: "thinking",
          title: "思考过程",
          content: "检查问题上下文并整理简洁回答。",
          status: "done",
          startedAt: 1_760_000_001_100,
          durationMs: 1800,
        },
      ],
    };

    const row = buildAssistantActivityGroupRow(item, {
      isTurnActive: false,
      startedAt: 1_760_000_001_000,
    });

    assert.equal(row.tools.length, 0, "fallback note must not be miscounted as a tool invocation");
    assert.equal(row.notes.length, 1);
    assert.equal(row.notes[0]?.summary, "已切换至备用模型 Gemini 4 Hydrogen");
    assert.match(row.notes[0]?.text ?? "", /ACP 宿主机当前离线/);
    assert.equal(row.entries.length, 2);
    assert.equal(row.entries[0]?.kind, "note");
    assert.equal(row.entries[1]?.kind, "thinking");

    const classified = row.entries.map(classifyTraceEntry);
    assert.equal(classified[0]?.iconKind, "note");
    assert.equal(classified[0]?.verb, "记录");
    assert.equal(classified[0]?.summary, "已切换至备用模型 Gemini 4 Hydrogen");
    assert.equal(classified[1]?.iconKind, "thinking");

    const html = renderToStaticMarkup(
      createElement(CompactTraceViewport, {
        mode: "deepseek",
        row: { ...row, defaultOpen: true },
        groupActive: false,
      }),
    );

    assert.match(html, /data-trace-kind="note"/);
    assert.match(html, /data-icon-kind="note"/);
    assert.match(html, /已切换至备用模型 Gemini 4 Hydrogen/);
    assert.match(html, /data-trace-kind="thinking"/);
    assert.doesNotMatch(html, /调用工具/);
  });

  test("note-only fallback turn renders fallback summary in collapsed header instead of thinking label", () => {
    const item: AssistantItem = {
      id: "asst-fallback-note-only",
      role: "assistant",
      text: "备用模型已直接响应。",
      ts: 1_760_000_010_000,
      model: "Gemini 4 Hydrogen",
      traceSteps: [
        {
          id: "acp-fallback-only",
          kind: "note",
          title: "已切换至备用模型 Gemini 4 Hydrogen",
          detail: "ACP 宿主机当前离线",
          status: "done",
          startedAt: 1_760_000_008_000,
          durationMs: 15,
        },
      ],
    };

    const row = buildAssistantActivityGroupRow(item, {
      isTurnActive: false,
      startedAt: 1_760_000_008_000,
    });
    const classified = row.entries.map(classifyTraceEntry);
    const header = buildDeepSeekHeaderSummary(row, classified, false);
    const footer = buildDeepSeekFooterPhase(row, false, 2);

    assert.equal(header.leadText, "已切换至备用模型 Gemini 4 Hydrogen");
    assert.match(footer.text, /已完成，共 1 步/);

    const collapsedHtml = renderToStaticMarkup(
      createElement(CompactTraceViewport, {
        mode: "deepseek",
        row,
        groupActive: false,
      }),
    );
    assert.match(collapsedHtml, /已切换至备用模型 Gemini 4 Hydrogen/);
    assert.doesNotMatch(collapsedHtml, />思考过程</);
  });

  test("mobile trace icon classifier maps kind=note to information-outline", () => {
    assert.equal(classifyMobileToolIconName("已切换至备用模型 Gemini 4 Hydrogen", "note"), "information-outline");
    const timeline = buildMobileInterleavedTraceTimeline({
      steps: [],
      isTurnActive: false,
      traceSteps: [
        {
          id: "acp-fallback-mob-1",
          kind: "note",
          title: "已切换至备用模型 Gemini 4 Hydrogen",
          detail: "ACP 宿主机当前离线",
          status: "done",
        },
      ],
    });
    assert.equal(timeline.entries.length, 1);
    assert.equal(timeline.entries[0]?.iconName, "information-outline");
    assert.equal(timeline.entries[0]?.expandable, true);
  });
});
