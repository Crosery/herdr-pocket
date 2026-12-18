import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  formatUserModelDisplayName,
  sanitizeAssistantBusyLabel,
  type AssistantItem,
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

const DESKTOP_SRC = resolve(import.meta.dirname, "../src");

describe("ChatUI thinking level morphing transform, complete ACP de-jargonization, and live thinking/step trace", () => {
  test("PBT: formatUserModelDisplayName and sanitizeAssistantBusyLabel purge ACP/harness/provider path jargon across 300 runs", () => {
    const prefixes = ["", "ACP · ", "acp:", "OMP · ", "Claude Code · ", "Codex · "];
    const harnesses = ["", "omp/", "claude/", "codex/", "opencode/"];
    const providers = ["", "google-ai-ultra/", "anthropic/", "openai/", "openrouter/google/"];
    const models = [
      { slug: "gemini-4-hydrogen", expected: "Gemini 4 Hydrogen" },
      { slug: "gemini-4-neon", expected: "Gemini 4 Neon" },
      { slug: "gemini-3.5-flash-lite", expected: "Gemini 3.5 Flash-Lite" },
      { slug: "claude-sonnet-4-6", expected: "Claude Sonnet 4.6" },
      { slug: "claude-opus-4-6", expected: "Claude Opus 4.6" },
      { slug: "gpt-5.4", expected: "GPT-5.4" },
      { slug: "gpt-5.3-codex", expected: "GPT-5.3 Codex" },
      { slug: "kimi-k2.5", expected: "Kimi K2.5" },
    ] as const;

    const rawGen = makeGen((rng) => {
      const pfx = rng.pick(prefixes);
      const hrn = rng.pick(harnesses);
      const prv = rng.pick(providers);
      const mdl = rng.pick(models);
      return {
        value: { raw: `${pfx}${hrn}${prv}${mdl.slug}`, expected: mdl.expected },
        children: () => [],
      };
    });

    assertProperty(
      rawGen,
      ({ raw, expected }) => {
        const display = formatUserModelDisplayName(raw);
        assert.equal(display, expected, `formatUserModelDisplayName("${raw}") should be "${expected}", got "${display}"`);
        assert.ok(!/\bACP\b/i.test(display), `must never leak ACP in "${display}"`);
        assert.ok(!display.includes("/"), `must never leak slash paths in "${display}"`);
        assert.ok(!/\bOMP\b/i.test(display), `must never leak OMP prefix in "${display}"`);

        const cleanBusy = sanitizeAssistantBusyLabel(raw);
        assert.ok(!/\bACP\b/i.test(cleanBusy), `sanitizeAssistantBusyLabel("${raw}") leaked ACP: "${cleanBusy}"`);
        assert.ok(!cleanBusy.includes("/"), `sanitizeAssistantBusyLabel("${raw}") leaked path: "${cleanBusy}"`);
      },
      { name: "clean-user-model-and-busy-labels", runs: 300 },
    );
  });

  test("EffortSliderControl renders ChatUI dynamic thinking slider, compact footer stops, and cosmic persistent track", async () => {
    const { EffortSliderControl } = await import("../src/components/ModelSwitchDropdown");

    const highHtml = renderToStaticMarkup(
      createElement(EffortSliderControl, {
        levels: ["low", "medium", "high", "xhigh", "persistent"],
        currentLevel: "high",
        modelLabel: "google-ai-ultra/gemini-4-hydrogen",
        onSelect: () => {},
        onOpenModels: () => {},
      }),
    );
    assert.ok(highHtml.includes('data-testid="effort-slider-track"'), "must render interactive slider track");
    assert.ok(highHtml.includes('data-testid="effort-persistent-orb"'), "must render persistent infinity orb when persistent is supported");
    assert.ok(!highHtml.includes("google-ai-ultra/"), "slider model subtitle must clean raw provider prefix");

    const cosmicHtml = renderToStaticMarkup(
      createElement(EffortSliderControl, {
        levels: ["low", "medium", "high", "xhigh", "persistent"],
        currentLevel: "persistent",
        modelLabel: "gpt-5.4",
        onSelect: () => {},
      }),
    );
    assert.ok(
      cosmicHtml.includes("effort-slider-track is-cosmic"),
      "persistent thinking level must morph slider into ChatUI cosmic starlight track",
    );

    const compactHtml = renderToStaticMarkup(
      createElement(EffortSliderControl, {
        compact: true,
        levels: ["low", "medium", "high", "xhigh"],
        currentLevel: "high",
        stopTestIdPrefix: "ump-effort",
        onSelect: () => {},
      }),
    );
    assert.ok(compactHtml.includes('data-testid="ump-effort-high"'), "compact slider must preserve ump-effort-<lvl> testids");
  });

  test("AssistantView inherits ChatUI .composer-model-combo split thinking morphing button and renders live thinking + running/done traceSteps", async () => {
    const assistantViewSrc = readFileSync(resolve(DESKTOP_SRC, "views/AssistantView.tsx"), "utf8");
    assert.match(
      assistantViewSrc,
      /composer-model-combo/,
      "AssistantView composer must use ChatUI .composer-model-combo split pill",
    );
    assert.match(
      assistantViewSrc,
      /composer-effort-btn/,
      "AssistantView composer must render dedicated right-half .composer-effort-btn thinking morph button",
    );
    assert.match(
      assistantViewSrc,
      /data-testid="assistant-effort-switcher"/,
      "AssistantView must expose data-testid=assistant-effort-switcher for standalone EffortSliderControl popover",
    );
    assert.ok(
      !assistantViewSrc.includes('>智能体</span>') && !assistantViewSrc.includes('>助手</span>') && !assistantViewSrc.includes('>免密钥</span>'),
      "AssistantView composer pill must remove meaningless '智能体' / '助手' / '免密钥' badges",
    );

    const { AssistantTurnProgressPreview } = await import("../src/views/AssistantView");
    const inFlightItem: AssistantItem = {
      id: "a_live_1",
      ts: Date.now(),
      role: "assistant",
      text: "",
      thinking: "先查看家里的 Mac 上打开的浏览器页面，再核对登录状态…",
      thinkingStreaming: true,
      streaming: true,
      traceSteps: [
        { id: "st_1", title: "查看在线设备列表", kind: "read", status: "done", durationMs: 42 },
        { id: "st_2", title: "读取家里的 Mac 浏览器标签页", kind: "browser", status: "running" },
      ],
    };

    const traceHtml = renderToStaticMarkup(
      createElement(AssistantTurnProgressPreview, { item: inFlightItem }),
    );
    assert.ok(
      traceHtml.includes('data-testid="assistant-thinking-trace"'),
      "Must render live expandable thinking trace block even before final answer text starts",
    );
    assert.ok(
      traceHtml.includes("先查看家里的 Mac 上打开的浏览器页面"),
      "Must display live streaming thinking preview line",
    );
    assert.ok(
      traceHtml.includes('data-testid="assistant-exec-chain"'),
      "Must render live execution step trace chain",
    );
    assert.ok(
      traceHtml.includes("读取家里的 Mac 浏览器标签页"),
      "Must display in-progress tool execution step title",
    );
    assert.ok(
      traceHtml.includes("is-running"),
      "Running traceStep must render live running indicator state",
    );
  });
});
