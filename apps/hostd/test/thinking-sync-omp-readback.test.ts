import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, AgentModelsResult } from "@herdr-pocket/protocol";
import { ModelCatalogCache } from "../src/modelCatalogCache.ts";
import { getAgentModels, readSessionLiveModelAndThinking } from "../src/models.ts";
import { ObservedModels, projectModelReadback } from "../src/observedModels.ts";
import { readJsonlModelAndThinkingTail } from "../src/uniflo.ts";

function makeOmpAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "dev1/hc:omp-130",
    deviceId: "dev1",
    localId: "omp-130",
    source: "hc",
    harness: "omp",
    isShell: false,
    status: "idle",
    programPid: 4242,
    sessionKey: "omp:sess-130",
    model: "anthropic/claude-opus-5-6",
    thinkingLevel: "xhigh",
    updatedAt: Date.now(),
    ...overrides,
  };
}

function buildLargeOmpJsonl(headLines: object[], paddingBytes = 170_000, tailLines: object[] = []): string {
  const out = headLines.map((o) => JSON.stringify(o));
  const chunkText = "x".repeat(4000);
  let bytes = out.join("\n").length;
  let i = 0;
  while (bytes < paddingBytes) {
    const line = JSON.stringify({
      type: "message",
      id: `m-${i++}`,
      message: { role: "assistant", model: "anthropic/claude-opus-5-6", content: [{ type: "text", text: chunkText }] },
    });
    out.push(line);
    bytes += line.length + 1;
  }
  for (const t of tailLines) out.push(JSON.stringify(t));
  return `${out.join("\n")}\n`;
}

describe("Hostd OMP JSONL head thinking, discovery preservation, and readback/turn reconciliation (#130)", () => {
  test("reads thinking_level_change from JSONL head when tail window (>128 KiB) has none, while newer tail change still wins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-omp-head-130-"));
    try {
      const sessionsDir = join(dir, ".omp", "agent", "sessions", "proj");
      mkdirSync(sessionsDir, { recursive: true });
      const headOnlyPath = join(sessionsDir, "2026-01-01_sess-head.jsonl");
      writeFileSync(
        headOnlyPath,
        buildLargeOmpJsonl([
          { type: "session", id: "sess-head" },
          { type: "model_change", provider: "anthropic", modelId: "claude-opus-5-6" },
          { type: "thinking_level_change", thinkingLevel: "xhigh" },
        ]),
      );

      const tailRead = readJsonlModelAndThinkingTail(headOnlyPath, 64 * 1024, false);
      assert.equal(tailRead.model, "anthropic/claude-opus-5-6");
      assert.equal(tailRead.thinkingLevel, "xhigh");

      const liveRead = await readSessionLiveModelAndThinking({
        sessionKey: "omp:sess-head",
        harness: "omp",
        homeDir: dir,
        sessionSourcePath: headOnlyPath,
      });
      assert.equal(liveRead.currentModel, "anthropic/claude-opus-5-6");
      assert.equal(liveRead.currentThinking, "xhigh");

      const overrideTailPath = join(sessionsDir, "2026-01-01_sess-tail.jsonl");
      writeFileSync(
        overrideTailPath,
        buildLargeOmpJsonl(
          [
            { type: "session", id: "sess-tail" },
            { type: "thinking_level_change", thinkingLevel: "xhigh" },
          ],
          170_000,
          [{ type: "thinking_level_change", thinkingLevel: "low" }],
        ),
      );
      const overridden = readJsonlModelAndThinkingTail(overrideTailPath, 64 * 1024, false);
      assert.equal(overridden.thinkingLevel, "low", "newer tail thinking_level_change must override older head value");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("getAgentModels with discovery does NOT wipe liveThinking when terminal footer omits thinking, and parses \\u25D5 xhigh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-discovery-thinking-130-"));
    try {
      const sessionsDir = join(dir, ".omp", "agent", "sessions", "proj");
      mkdirSync(sessionsDir, { recursive: true });
      const jsonlPath = join(sessionsDir, "2026-01-01_sess-130.jsonl");
      writeFileSync(
        jsonlPath,
        buildLargeOmpJsonl([
          { type: "session", id: "sess-130" },
          { type: "model_change", provider: "anthropic", modelId: "claude-opus-5-6" },
          { type: "thinking_level_change", thinkingLevel: "xhigh" },
        ]),
      );

      const discovery = new ModelCatalogCache(async () => [
        {
          id: "anthropic/claude-opus-5-6",
          label: "Claude Opus 5.6",
          provider: "anthropic",
          reasoning: true,
          thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
          source: "catalog",
        },
      ]);
      const origRead = discovery.read.bind(discovery);
      discovery.read = (q) => origRead({ ...q, env: { HOME: dir, HERDR_POCKET_HOME: dir, PATH: "" }, waitForFresh: true });

      // 1) Without discovery: getAgentModels reads JSONL head "xhigh" even when agent.thinkingLevel is undefined
      const noDiscoveryRes = await getAgentModels(makeOmpAgent({ sessionKey: "omp:sess-130", thinkingLevel: undefined }), {
        homeDir: dir,
        readCatalog: async () => [
          {
            id: "anthropic/claude-opus-5-6",
            label: "Claude Opus 5.6",
            provider: "anthropic",
            reasoning: true,
            thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
            source: "catalog",
          },
        ],
        readTerminalTail: async () => "⬢ Claude Opus 5.6 · anthropic ▶──15%──┃──1M\n",
      });
      assert.equal(noDiscoveryRes.currentThinking, "xhigh");

      // 2) With discovery: terminal footer omitting thinking MUST NOT overwrite existing liveThinking ("xhigh") with undefined
      const agent = makeOmpAgent({ sessionKey: "omp:sess-130", thinkingLevel: "xhigh" });
      const modelOnlyRes = await getAgentModels(agent, {
        homeDir: dir,
        discovery,
        readTerminalTail: async () => "⬢ Claude Opus 5.6 · anthropic ▶──15%──┃──1M\n",
      });
      assert.equal(modelOnlyRes.currentThinking, "xhigh");

      // Terminal footer shows OMP ◕ xhigh icon -> must parse and return "xhigh"
      const iconRes = await getAgentModels(makeOmpAgent({ sessionKey: "omp:missing", thinkingLevel: "medium" }), {
        homeDir: dir,
        discovery,
        readTerminalTail: async () => "⬢ Claude Opus 5.6 · anthropic · \u25D5 xhigh ▶──15%──┃──1M\n",
      });
      assert.equal(iconRes.currentThinking, "xhigh");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("projectModelReadback preserves active thinking on fresh non-Codex readback without observed effort, while keeping Codex bare-readback guard", () => {
    const ompAgent = makeOmpAgent({ model: "anthropic/claude-opus-5-6", thinkingLevel: "xhigh" });
    const baseResult: AgentModelsResult = {
      harness: "omp",
      canSwitch: true,
      currentModel: "anthropic/claude-opus-5-6",
      models: [{ id: "anthropic/claude-opus-5-6", label: "Claude Opus 5.6", source: "current" }],
    };

    const projected = projectModelReadback(baseResult, ompAgent, {
      currentModel: "anthropic/claude-opus-5-6",
    });
    assert.equal(projected.stale, false);
    assert.equal(projected.currentThinking, "xhigh");

    // Codex bare readback without result.currentThinking still refuses to borrow stale active.thinkingLevel
    const codexAgent = makeOmpAgent({ harness: "codex", model: "provider/model", thinkingLevel: "high" });
    const codexProjected = projectModelReadback(
      { harness: "codex", canSwitch: true, models: [] },
      codexAgent,
      { currentModel: "provider/model" },
    );
    assert.equal(codexProjected.stale, false);
    assert.equal(codexProjected.currentThinking, undefined);
  });

  test("ObservedModels.reconcileTurnModel treats dot-vs-hyphen versions and [1m] context brackets as same model without wiping r.screen", () => {
    const obs = new ObservedModels();
    const agent = makeOmpAgent({
      model: "anthropic/claude-opus-5-6",
      thinkingLevel: "medium",
    });
    obs.project(agent);

    assert.equal(
      obs.observe(agent, { currentModel: "anthropic/claude-opus-5.6[1m]", currentThinking: "xhigh" }),
      true,
    );
    assert.equal(obs.project(agent).thinkingLevel, "xhigh");

    // Finalized turn reports hyphenated version without [1m] -> MUST NOT wipe latched xhigh screen state
    assert.equal(obs.reconcileTurnModel(agent, "claude-opus-5-6"), false);
    assert.equal(obs.reconcileTurnModel(agent, "anthropic/claude-opus-5-6"), false);
    assert.equal(obs.project(agent).thinkingLevel, "xhigh");

    // Also verify 4.6[1m] vs 4-6
    const claudeAgent = makeOmpAgent({
      key: "dev1/hc:claude-130",
      harness: "claude",
      model: "claude-opus-4-6",
      thinkingLevel: "low",
    });
    obs.project(claudeAgent);
    assert.equal(
      obs.observe(claudeAgent, { currentModel: "claude-opus-4.6[1m]", currentThinking: "max" }),
      true,
    );
    assert.equal(obs.reconcileTurnModel(claudeAgent, "claude-opus-4-6"), false);
    assert.equal(obs.project(claudeAgent).thinkingLevel, "max");

    // A genuinely different model still reconciles and replaces latched screen state
    assert.equal(obs.reconcileTurnModel(claudeAgent, "claude-sonnet-4-6"), true);
    assert.equal(obs.project(claudeAgent).model, "claude-sonnet-4-6");
  });
});
