import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { computeTurnTelemetry } from "../src/lib/turnTelemetry.ts";
import type { AgentUsageReport, ConvEvent } from "@herdr-pocket/protocol";

const startedAt = 1_800_000_000_000;
const agent = { key: "d/hc:t", harness: "codex", model: "gpt-5.4", sessionKey: "codex:example", status: "working" };
const session = {
  input: 5000,
  output: 900,
  cacheRead: 5000,
  cacheWrite: 0,
  reasoning: 0,
  costUsd: 1,
  turns: 5,
  prompts: 5,
  steps: 8,
  unpricedSteps: 0,
  turnOutputRate: { startedAt, elapsedMs: 2000, outputTokens: 120 },
};
const report = {
  session,
  harness: agent.harness,
  sessionKey: agent.sessionKey,
  quotas: [],
  models: [],
  day24h: null,
  day7d: null,
};
const prompt: ConvEvent = { kind: "user_message", text: "test", ts: startedAt, session: agent.sessionKey, id: "p" };

test("filtered transcripts and terminal mode expose average output speed independently of the context window", () => {
  assert.equal(computeTurnTelemetry([prompt], report, agent).tps, 60);
  assert.equal(computeTurnTelemetry([], report, agent).tps, 60);
  assert.equal(computeTurnTelemetry([], { ...report, sessionKey: "other" }, agent).tps, null);
  assert.equal(computeTurnTelemetry([{ ...prompt, ts: startedAt + 5000 }], report, agent).tps, null);
  for (const elapsedMs of [0, -10, NaN, Infinity]) {
    const bad = { ...session.turnOutputRate, elapsedMs };
    assert.equal(
      computeTurnTelemetry([], { ...report, session: { ...session, turnOutputRate: bad } }, agent).tps,
      null,
    );
  }
});

test("telemetry reads only the latest turn and preserves legacy event-only speed with synthetic prompts", () => {
  const tail: ConvEvent[] = [
    prompt,
    { ...prompt, kind: "reasoning", ts: startedAt + 800 },
    { ...prompt, synthetic: true, ts: startedAt + 900 },
    { ...prompt, kind: "usage", output: 120, ts: startedAt + 2800 },
  ];
  const events = Array<ConvEvent>(100_000).fill(prompt).concat(tail);
  Object.defineProperty(events, 0, {
    get() {
      throw Error("read obsolete history");
    },
  });
  const result = computeTurnTelemetry(events, null, agent);
  assert.equal(result.tps, 60);
  assert.equal(result.ttftMs, 800);
});

registerHooks({
  load(url, context, nextLoad) {
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

test("one context indicator, one speed, keyboard tabs and accessible details even with sparse data", async () => {
  const { AgentUsageCard } = await import("../src/components/AgentUsageCard.tsx");
  const render = (data: AgentUsageReport) =>
    renderToStaticMarkup(
      createElement(AgentUsageCard, {
        agent,
        report: data,
        telemetry: computeTurnTelemetry([], data, agent),
        loading: false,
        error: null,
        onRefresh() {},
        onClose() {},
      }),
    );
  const html = render({
    ...report,
    session: { ...session, contextTokens: 125, contextLimit: 1000 },
    quotas: [
      { provider: "openai", label: "weekly", usedPct: 3 },
      { provider: "google", label: "weekly", usedPct: 7 },
    ],
  });
  assert.equal((html.match(/role="progressbar"/g) ?? []).length, 1);
  assert.match(html, /aria-valuenow="12.5"/);
  assert.match(html, /<details/);
  assert.equal((html.match(/role="tab"/g) ?? []).length, 2);
  assert.match(html, /tabindex="-1"/i);
  assert.doesNotMatch(html, /usage-vial-col|今日花费|轮次与步骤/);
  const sparse = render(report).replace(/<[^>]+>/g, "");
  assert.equal((sparse.match(/60\.0 tok\/s/g) ?? []).length, 1);
  assert.doesNotMatch(sparse, /NaN|Infinity/);
});
