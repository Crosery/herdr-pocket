import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Agent, ConvEvent } from "@herdr-pocket/protocol";
import { Host } from "../src/host.ts";
import { getAgentModels, parseAgyModelsText } from "../src/models.ts";
import { ObservedModels } from "../src/observedModels.ts";
import { UnifloAdapter } from "../src/uniflo.ts";

function makeAgyAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    key: "dev1/hc:t59s",
    deviceId: "dev1",
    localId: "t59s",
    source: "hc",
    harness: "antigravity",
    isShell: false,
    status: "working",
    programPid: 86660,
    sessionKey: "antigravity:f175797d-657c-46fa-ae49-98e3da28a279",
    model: "gemini-4-neon-xhigh",
    thinkingLevel: "xhigh",
    updatedAt: Date.now(),
    ...overrides,
  };
}

test("BUG-11: ObservedModels rejects implausible worktree/branch/prose model observations and preserves authoritative model", () => {
  const obs = new ObservedModels();
  const base = makeAgyAgent();
  assert.equal(obs.project(base).model, "gemini-4-neon-xhigh");

  const pollutedObservations = [
    { currentModel: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919" },
    { currentModel: "t55x-ad5ea70b-tri-h5-1to1-parity", currentThinking: "high" },
    { currentModel: "agent-worker-swarm-worker-qa-integrator-waiting-for-mentions-after-479" },
    { currentModel: "dev/alice/tri-h5-1to1-parity" },
    { currentModel: "apps/hostd/src/models.ts" },
    { currentModel: "codex-effort.ts", currentThinking: "low" },
    { currentModel: "32bfdcc1f909/hc:t55x" },
  ];

  for (const bad of pollutedObservations) {
    assert.equal(obs.observe(base, bad), false, `must reject polluted observation ${JSON.stringify(bad)}`);
    const projected = obs.project(base);
    assert.equal(projected.model, "gemini-4-neon-xhigh");
    assert.equal(projected.thinkingLevel, "xhigh");
  }
});

test("BUG-11: ObservedModels.reconcileTurnModel heals stale/mismatched screen observation when a finalized turn completes with authoritative model", () => {
  const obs = new ObservedModels();
  const base = makeAgyAgent({ model: "gemini-4-neon-xhigh", thinkingLevel: "xhigh" });
  obs.project(base);

  // Suppose a valid-looking but wrong/stale screen observation latched onto another model
  assert.equal(obs.observe(base, { currentModel: "gemini-4-carbon-high", currentThinking: "high" }), true);
  assert.equal(obs.project(base).model, "gemini-4-carbon-high");
  assert.equal(obs.project(base).thinkingLevel, "high");

  // Authoritative completed assistant turn reports `gemini-4-neon-xhigh` -> must reconcile immediately
  assert.equal(obs.reconcileTurnModel(base, "gemini-4-neon-xhigh"), true);
  const healed = obs.project(base);
  assert.equal(healed.model, "gemini-4-neon-xhigh");
  assert.equal(healed.thinkingLevel, "xhigh");

  // Bare leaf echo matching an already-known provider-qualified screen model must NOT strip the provider prefix
  const ompAgent = makeAgyAgent({
    key: "dev1/hc:t88",
    harness: "omp",
    sessionKey: "omp:s1",
    model: "zz-local/gemini-4-argon",
    thinkingLevel: "max",
  });
  obs.project(ompAgent);
  assert.equal(obs.observe(ompAgent, { currentModel: "zz-local/gemini-4-argon", currentThinking: "max" }), true);
  assert.equal(obs.reconcileTurnModel(ompAgent, "gemini-4-argon"), false);
  assert.equal(obs.project(ompAgent).model, "zz-local/gemini-4-argon");
  assert.equal(obs.project(ompAgent).thinkingLevel, "max");

  // Implausible or synthetic turn models must never reconcile/overwrite
  assert.equal(obs.reconcileTurnModel(ompAgent, "<synthetic>"), false);
  assert.equal(obs.reconcileTurnModel(ompAgent, "t55x-ad5ea70b-tri-h5-1to1-parity"), false);
  assert.equal(obs.project(ompAgent).model, "zz-local/gemini-4-argon");
});

test("BUG-11: getAgentModels ignores corrupted currentModelOverride and polluted recent models, recovering authoritative transcript model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-bug11-models-"));
  try {
    const agyUuid = "f175797d-657c-46fa-ae49-98e3da28a279";
    const transcriptDir = join(dir, ".gemini", "antigravity-cli", "brain", agyUuid, ".system_generated", "logs");
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(
      join(transcriptDir, "transcript.jsonl"),
      [
        JSON.stringify({ type: "USER_INPUT", content: "status?" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-xhigh", content: "all green" }),
      ].join("\n") + "\n",
    );

    const agyCatalog = parseAgyModelsText(
      [
        "gemini-4-neon-low\tGemini 4 Neon (Low)",
        "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
      ].join("\n"),
    );

    const res = await getAgentModels(
      makeAgyAgent({
        model: "t55x-ad5ea70b-tri-h5-1to1-parity",
        thinkingLevel: "xhigh",
        sessionKey: `antigravity:${agyUuid}`,
      }),
      {
        homeDir: dir,
        currentModelOverride: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
        currentThinkingOverride: "xhigh",
        unifloReady: true,
        uniflo: {
          recentModels: async () => [
            "t55x-ad5ea70b-tri-h5-1to1-parity",
            "dev/alice/tri-h5-1to1-parity",
            "gemini-4-neon-high",
          ],
        },
        readCatalog: async () => agyCatalog,
        readTerminalTail: async () =>
          "  t55x 已将 ad5ea70b 合入 tri-h5-1to1-parity（fd6adda1），正在推进 61216b49 合流\n",
      },
    );

    assert.equal(res.currentModel, "gemini-4-neon-xhigh");
    assert.equal(res.currentThinking, "xhigh");
    assert.ok(
      !res.models.some((m) => m.id.includes("t55x") || m.id.includes("tri-h5")),
      `polluted entries leaked into catalog: ${JSON.stringify(res.models.map((m) => m.id))}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("BUG-11: Host.observeLiveSessionEvent ignores out-of-order assistant_message older than a newer system/model_switch", async (t) => {
  const host = new Host({
    config: { deviceId: "dev1", name: "test", server: "http://127.0.0.1:9", token: "t" },
    autoStartUniflo: false,
    autoUpgrade: false,
    directBootstrapPath: null,
    log() {},
  });
  t.after(() => host.stop());
  host.uniflo = new UnifloAdapter("http://127.0.0.1:9");

  const sessionKey = "antigravity:f175797d-657c-46fa-ae49-98e3da28a279";
  const agent = makeAgyAgent({
    sessionKey,
    model: "gemini-4-carbon-high",
    thinkingLevel: "high",
  });
  host.agents = [agent];

  const h = host as unknown as {
    observedModels: ObservedModels;
    observeLiveSessionEvent(k: string, ev: ConvEvent): void;
    publish(): void;
  };
  h.publish = () => {};

  // Seed ObservedModels record for this agent
  assert.equal(h.observedModels.project(agent).model, "gemini-4-carbon-high");

  // Explicit model_switch arrives at pos 21 -> switches to gemini-4-neon-xhigh
  h.observeLiveSessionEvent(sessionKey, {
    id: "sys-21",
    session: sessionKey,
    kind: "system",
    subtype: "model_switch",
    pos: "21",
    ts: 2100,
    text: "Set model to gemini-4-neon-xhigh",
  });
  assert.equal(h.observedModels.project(agent).model, "gemini-4-neon-xhigh");

  // Out-of-order finalized assistant_message at pos 20 (older than model_switch at pos 21) must NOT regress model
  h.observeLiveSessionEvent(sessionKey, {
    id: "asst-20",
    session: sessionKey,
    kind: "assistant_message",
    pos: "20",
    ts: 2000,
    text: "older turn finished",
    model: "gemini-4-carbon-high",
  });
  assert.equal(h.observedModels.project(agent).model, "gemini-4-neon-xhigh");

  // A newer finalized assistant_message at pos 25 DOES reconcile cleanly
  h.observeLiveSessionEvent(sessionKey, {
    id: "asst-25",
    session: sessionKey,
    kind: "assistant_message",
    pos: "25",
    ts: 2500,
    text: "newer turn finished",
    model: "gemini-4-argon-high",
  });
  assert.equal(h.observedModels.project(agent).model, "gemini-4-argon-high");
});
