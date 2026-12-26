import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { getAgentModels, readSessionLiveModelAndThinking } from "../src/models.ts";
import { ModelCatalogCache } from "../src/modelCatalogCache.ts";
import { ObservedModels, projectModelReadback } from "../src/observedModels.ts";
import { readJsonlModelAndThinkingTail, UnifloAdapter, type UnifloSession } from "../src/uniflo.ts";

describe("Issue #130: Long OMP JSONL scan, dot/hyphen model equivalence, and readback preservation", () => {
  test("recovers head-only thinking_level_change in >256 KiB and >4.5 MiB OMP JSONL across sync, async, and readSessionLiveModelAndThinking, while latest beats head", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-issue130-omp-jsonl-"));
    try {
      const padLine = JSON.stringify({ type: "assistant", text: `turn-output-${"x".repeat(4000)}` });

      // 1. >256 KiB OMP JSONL with head-only thinking_level_change
      const longHeadFile = join(dir, "omp-long-head.jsonl");
      const headLines: string[] = [
        JSON.stringify({ type: "model_change", model: "anthropic/claude-opus-5-6" }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "xhigh" }),
      ];
      for (let i = 0; i < 80; i += 1) headLines.push(padLine);
      headLines.push(JSON.stringify({ type: "assistant", message: { model: "anthropic/claude-opus-5-6" } }));
      writeFileSync(longHeadFile, `${headLines.join("\n")}\n`);
      assert.ok(statSync(longHeadFile).size > 256 * 1024);

      const syncTail = readJsonlModelAndThinkingTail(longHeadFile);
      assert.equal(syncTail.model, "anthropic/claude-opus-5-6");
      assert.equal(syncTail.thinkingLevel, "xhigh");

      const liveSession = await readSessionLiveModelAndThinking({
        harness: "omp",
        sessionSourcePath: longHeadFile,
      });
      assert.deepEqual(liveSession, {
        currentModel: "anthropic/claude-opus-5-6",
        currentThinking: "xhigh",
      });

      // Async UnifloAdapter path also recovers head-only thinking_level_change
      const adapter = new UnifloAdapter("http://127.0.0.1:1");
      (adapter as unknown as { asyncTranscriptMeta: boolean }).asyncTranscriptMeta = true;
      let notifyCount = 0;
      (adapter as unknown as { onChange: () => void }).onChange = () => {
        notifyCount += 1;
      };
      const now = Date.now();
      adapter.sessions = [
        {
          key: "omp:issue130-long",
          harness: "omp",
          cwd: "/workspace/demo",
          source: longHeadFile,
          updated_at: now,
          status: "work",
          pid: 4242,
        } satisfies UnifloSession,
      ];
      const baseAgent: Agent = {
        key: "dev/hc:omp1",
        deviceId: "dev",
        source: "hc",
        localId: "omp1",
        harness: "omp",
        cwd: "/workspace/demo",
        status: "working",
        isShell: false,
        updatedAt: now,
      };
      const pids = new Map([[baseAgent.key, 4242]]);
      adapter.enrich([baseAgent], pids);
      const deadline = Date.now() + 2000;
      while (notifyCount === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.ok(notifyCount >= 1, "async transcript metadata refresh must notify onChange");
      const hydrated = adapter.enrich([baseAgent], pids);
      assert.equal(hydrated[0]?.model, "anthropic/claude-opus-5-6");
      assert.equal(hydrated[0]?.thinkingLevel, "xhigh");

      // 2. Latest mid-session thinking_level_change beats head entry even when >256 KiB before tail
      const latestWinsFile = join(dir, "omp-latest-wins.jsonl");
      const latestLines: string[] = [
        JSON.stringify({ type: "model_change", model: "anthropic/claude-opus-5-6" }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "low" }),
        padLine,
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "high" }),
      ];
      for (let i = 0; i < 80; i += 1) latestLines.push(padLine);
      writeFileSync(latestWinsFile, `${latestLines.join("\n")}\n`);
      const latestTail = readJsonlModelAndThinkingTail(latestWinsFile);
      assert.equal(latestTail.model, "anthropic/claude-opus-5-6");
      assert.equal(latestTail.thinkingLevel, "high");

      // 3. >4.5 MiB OMP JSONL beyond backward budget still recovers via 64 KiB head pass
      const hugeFile = join(dir, "omp-huge-head.jsonl");
      const bigPad = JSON.stringify({ type: "assistant", text: "y".repeat(60_000) });
      const hugeLines: string[] = [
        JSON.stringify({ type: "model_change", model: "anthropic/claude-opus-5-6" }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "minimal" }),
        JSON.stringify({ type: "thinking_level_change", thinkingLevel: "max" }),
      ];
      for (let i = 0; i < 80; i += 1) hugeLines.push(bigPad);
      hugeLines.push(JSON.stringify({ type: "assistant", message: { model: "anthropic/claude-opus-5-6" } }));
      writeFileSync(hugeFile, `${hugeLines.join("\n")}\n`);
      assert.ok(statSync(hugeFile).size > 4 * 1024 * 1024 + 256 * 1024);
      const hugeTail = readJsonlModelAndThinkingTail(hugeFile);
      assert.equal(hugeTail.model, "anthropic/claude-opus-5-6");
      assert.equal(hugeTail.thinkingLevel, "max");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ObservedModels treats claude-opus-5.6 <-> anthropic/claude-opus-5-6 as equivalent without wiping screen/thinking or losing provider", () => {
    const obs = new ObservedModels();
    const agent: Agent = {
      key: "dev/hc:omp2",
      deviceId: "dev",
      source: "hc",
      localId: "omp2",
      harness: "omp",
      status: "idle",
      isShell: false,
      updatedAt: 1,
      model: "anthropic/claude-opus-5-6",
      thinkingLevel: "xhigh",
    };

    const initial = obs.project(agent);
    assert.equal(initial.model, "anthropic/claude-opus-5-6");
    assert.equal(initial.thinkingLevel, "xhigh");

    // Terminal footer reports bare dotted model + thinking: keeps provider-qualified ID
    const observedChanged = obs.observe(agent, { currentModel: "claude-opus-5.6", currentThinking: "high" });
    assert.equal(observedChanged, true);
    assert.deepEqual(obs.selection(agent), {
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "high",
    });

    // Subsequent footer with dotted model and no thinking MUST NOT wipe observed thinking
    const observedNoThinking = obs.observe(agent, { currentModel: "claude-opus-5.6" });
    assert.equal(observedNoThinking, false);
    assert.deepEqual(obs.selection(agent), {
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "high",
    });

    // Authoritative finalized turn with hyphenated provider-qualified model MUST NOT wipe screen
    const reconciled = obs.reconcileTurnModel(agent, "anthropic/claude-opus-5-6");
    assert.equal(reconciled, false);
    assert.deepEqual(obs.selection(agent), {
      currentModel: "anthropic/claude-opus-5-6",
      currentThinking: "high",
    });

    // Projecting with transcript model preserves provider + observed thinking
    const projected = obs.project({ ...agent, model: "anthropic/claude-opus-5-6", thinkingLevel: "xhigh" });
    assert.equal(projected.model, "anthropic/claude-opus-5-6");
    assert.equal(projected.thinkingLevel, "high");

    // Distinct provider MUST still be treated as a real model change
    const switchedProvider = obs.observe(agent, { currentModel: "openrouter/claude-opus-5-6" });
    assert.equal(switchedProvider, true);
    assert.deepEqual(obs.selection(agent), {
      currentModel: "openrouter/claude-opus-5-6",
      currentThinking: undefined,
    });
  });

  test("getAgentModels({ discovery }) preserves live thinking on equivalent model without terminal effort glyph and clears on genuine model change", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-issue130-discovery-"));
    try {
      const discovery = new ModelCatalogCache(async () => [
        {
          id: "anthropic/claude-opus-5-6",
          label: "Claude Opus 5.6",
          provider: "anthropic",
          reasoning: true,
          thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh"],
          source: "catalog",
        },
        {
          id: "openai/gpt-6.2-astra",
          label: "GPT 6.2 Astra",
          provider: "openai",
          reasoning: true,
          thinkingLevels: ["low", "medium", "high", "xhigh"],
          source: "catalog",
        },
      ]);
      const baseRead = discovery.read.bind(discovery);
      discovery.read = (q) => baseRead({ ...q, env: { HOME: dir, HERDR_POCKET_HOME: dir, PATH: "" }, waitForFresh: true });

      const ompAgent: Agent = {
        key: "dev/hc:omp3",
        deviceId: "dev",
        source: "hc",
        localId: "omp3",
        harness: "omp",
        cwd: dir,
        status: "idle",
        isShell: false,
        updatedAt: 1,
        model: "anthropic/claude-opus-5-6",
        thinkingLevel: "xhigh",
      };

      // Case 1: OMP footer shows bare dotted model WITHOUT effort token -> keeps liveThinking ("xhigh") while onObserved receives raw evidence
      let observedEvidence: { currentModel?: string; currentThinking?: string } | undefined;
      const sameModelRes = await getAgentModels(ompAgent, {
        discovery,
        homeDir: dir,
        readTerminalTail: async () => "π > ⬢ Claude Opus 5.6 ▶──12%──┃──200K\n",
        onObserved: (ev) => {
          observedEvidence = ev;
        },
      });
      assert.equal(observedEvidence?.currentModel, "claude-opus-5.6");
      assert.equal(observedEvidence?.currentThinking, undefined);
      assert.equal(sameModelRes.currentThinking, "xhigh");

      // Case 2: OMP footer shows genuine different model without effort token -> does NOT leak old model's thinking
      const diffModelRes = await getAgentModels(ompAgent, {
        discovery,
        homeDir: dir,
        readTerminalTail: async () => "π > ⬢ GPT 6.2 Astra ▶──12%──┃──200K\n",
      });
      assert.equal(diffModelRes.currentModel, "gpt-6.2-astra");
      assert.notEqual(diffModelRes.currentThinking, "xhigh");

      // Case 3: projectModelReadback preserves non-Codex thinking while keeping Codex strict
      const ompReadback = projectModelReadback(sameModelRes, ompAgent, { currentModel: "claude-opus-5.6" });
      assert.equal(ompReadback.stale, false);
      assert.equal(ompReadback.currentModel, "anthropic/claude-opus-5-6");
      assert.equal(ompReadback.currentThinking, "xhigh");

      const codexAgent = { harness: "codex", model: "provider/gpt-5.4", thinkingLevel: "high" } as Agent;
      const codexBare = projectModelReadback(
        { harness: "codex", models: [], canSwitch: true },
        codexAgent,
        { currentModel: "gpt-5.4", currentThinking: "high" },
      );
      assert.equal(codexBare.stale, true);
      const codexExactNoThinking = projectModelReadback(
        { harness: "codex", models: [], canSwitch: true },
        codexAgent,
        { currentModel: "provider/gpt-5.4" },
      );
      assert.equal(codexExactNoThinking.stale, false);
      assert.equal(codexExactNoThinking.currentThinking, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
