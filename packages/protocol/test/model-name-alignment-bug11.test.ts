import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyTerminalModelFallback,
  isPlausibleModelId,
  parseDshTuiStatusLine,
  parseTerminalModelAndThinking,
  resolveEffectiveModelId,
  resolveModelBrand,
  sanitizePlausibleModelId,
  synthesizeFallbackAgentModels,
  type AgentModelOption,
  type AgentModelsResult,
} from "../src/index.ts";

const AGY_CATALOG: readonly AgentModelOption[] = [
  {
    id: "gemini-4-neon-low",
    label: "Gemini 4 Neon (Low)",
    reasoning: true,
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    source: "catalog",
  },
  {
    id: "gemini-4-neon-medium",
    label: "Gemini 4 Neon (Medium)",
    reasoning: true,
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    source: "catalog",
  },
  {
    id: "gemini-4-neon-high",
    label: "Gemini 4 Neon (High)",
    reasoning: true,
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    effortModelMap: {
      low: "gemini-4-neon-low",
      medium: "gemini-4-neon-medium",
      high: "gemini-4-neon-high",
      xhigh: "gemini-4-neon-xhigh",
    },
    source: "catalog",
  },
  {
    id: "gemini-4-neon-xhigh",
    label: "Gemini 4 Neon (XHigh)",
    reasoning: true,
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    effortModelMap: {
      low: "gemini-4-neon-low",
      medium: "gemini-4-neon-medium",
      high: "gemini-4-neon-high",
      xhigh: "gemini-4-neon-xhigh",
    },
    source: "catalog",
  },
  {
    id: "gemini-pro-orchestrator",
    label: "Orchestrator (Carbon)",
    reasoning: false,
    source: "catalog",
  },
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("BUG-11: exact Antigravity scrollback/worktree repro never produces t55x-ad5ea70b-tri-h5... as a model", () => {
  // Exact failure shape: CJK prose containing `1to1-parity` (`o1-` substring) and commit SHAs
  // captured mid-repaint when the bottom status bar is temporarily absent.
  const proseScrollback = [
    "  t55x 已将 ad5ea70b 合入 tri-h5-1to1-parity（fd6adda1），正在推进 61216b49 合流；上游自动监听已续挂至 cursor 107（task-919）。",
    "────────────────────────────────────────────────────────────────────────",
    ">",
    "────────────────────────────────────────────────────────────────────────",
    "  ● [22:09:55] node ~/work/demo/scratch/wait_upstream.mjs 109 running",
  ].join("\n");

  for (const catalog of [undefined, AGY_CATALOG]) {
    assert.deepEqual(
      parseTerminalModelAndThinking("antigravity", proseScrollback, catalog),
      {},
      "CJK prose containing 1to1-parity must never be parsed as a model ID",
    );
  }

  // Swarm worker status row directly above footer must never match `worker` as a model.
  const swarmRows = [
    "  ● Swarm(Release Integration)  upstream-reviewer: @coordinator [done] #477 · 480 posts · alt+s board · alt+x dismiss",
    "  ● Agent(worker: Swarm Worker (qa-integrator))  Waiting for @mentions after #479 · 51m5s",
    "────────────────────────────────────────────────────────────────────────",
  ].join("\n");
  assert.deepEqual(parseTerminalModelAndThinking("antigravity", swarmRows), {});
  assert.deepEqual(parseTerminalModelAndThinking("antigravity", swarmRows, AGY_CATALOG), {});
});

test("BUG-11: narrow/reordered TUI status-bar column shifts recover real models and reject branches, worktrees, paths, PR refs, and peer IDs", () => {
  // Reordered narrow Antigravity status lines where cwd/branch shifts left ahead of the model
  assert.deepEqual(
    parseTerminalModelAndThinking(
      "antigravity",
      "~/work/demo · t55x-ad5ea70b-tri-h5-1to1-parity · Gemini 4 Neon (XHigh) · 39% ctx · idle",
      AGY_CATALOG,
    ),
    { currentModel: "gemini-4-neon-xhigh", currentThinking: "xhigh" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking(
      "antigravity",
      "auto · t55x-ad5ea70b-tri-h5-1to1-parity · Gemini 4 Neon · xhigh · 39% ctx",
    ),
    { currentModel: "gemini-4-neon-xhigh", currentThinking: "xhigh" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking(
      "antigravity",
      "Gemini 4 Neon (XHigh) · 39% ctx · idle\n",
    ),
    { currentModel: "gemini-4-neon-xhigh", currentThinking: "xhigh" },
  );

  // Branch/worktree/path/PR/peer noise lines without a real model MUST return `{}` across every harness
  const noiseLines = [
    "~/work/demo · t55x-ad5ea70b-tri-h5-1to1-parity",
    "auto · t55x-ad5ea70b-tri-h5-1to1-parity",
    "auto · dev/alice/tri-h5-1to1-parity",
    "dev/alice/tri-h5-1to1-parity · high",
    "dev/alice/tri-h5-1to1-parity · ctx 24%",
    "t55x-ad5ea70b-tri-h5-1to1-parity · ctx 24%",
    "t55x-ad5ea70b-tri-h5-1to1-parity · high",
    "apps/hostd/src/models.ts",
    "apps/hostd/src/models.ts · high",
    "origin/main · 12% ctx",
    "refs/remotes/origin/main",
    "pr-1234 · ctx 24%",
    "worktree-2 · high",
    "Batch 2 · high",
    "32bfdcc1f909/hc:t55x · idle",
    "worker-1 high · ~/work/demo",
    "o1-parity · ~/work/demo",
    "Updated codex-effort.ts in apps/hostd/src",
    "Fixed gemini-client.ts retry logic",
    "t55x 已将 ad5ea70b 合入 tri-h5-1to1-parity",
  ];

  for (const harness of ["antigravity", "omp", "pi", "claude-code", "codex", "gemini", "opencode", "dsh"]) {
    for (const line of noiseLines) {
      const parsed = parseTerminalModelAndThinking(harness, line);
      assert.equal(
        parsed.currentModel,
        undefined,
        `harness=${harness} wrongly parsed noise line ${JSON.stringify(line)} as ${JSON.stringify(parsed)}`,
      );
    }
  }

  // OMP / generic status lines must NEVER hijack adjacent status/branch/worktree tokens as provider prefixes
  assert.deepEqual(
    parseTerminalModelAndThinking("omp", "Gemini 4 Neon · idle · 40% ctx"),
    { currentModel: "gemini-4-neon" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("omp", "main · Gemini 4 Neon · high · 40% ctx"),
    { currentModel: "gemini-4-neon", currentThinking: "high" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("omp", "t55x-ad5ea70b-tri-h5 · Gemini 4 Neon · xhigh"),
    { currentModel: "gemini-4-neon", currentThinking: "xhigh" },
  );

  // DSH parser must reject source file names like `deepseek-v4.ts`
  assert.equal(parseDshTuiStatusLine("edited deepseek-v4.ts in src/").model, undefined);

  // CJK-named workspace paths in sibling status-bar columns must NOT block model detection
  assert.deepEqual(
    parseTerminalModelAndThinking("antigravity", "~/项目/演示 · main   Gemini 4 Neon · xhigh · 32% ctx"),
    { currentModel: "gemini-4-neon-xhigh", currentThinking: "xhigh" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("omp", "π ~/项目/演示 · main   openai · gpt-5.4 · high · 42%"),
    { currentModel: "openai/gpt-5.4", currentThinking: "high" },
  );
  assert.deepEqual(
    parseTerminalModelAndThinking("gemini", "~/文档/项目 (main)   gemini-2.5-pro (high)   80% context left"),
    { currentModel: "gemini-2.5-pro", currentThinking: "high" },
  );
  // Single-column CJK prose mentioning a model name must STILL be rejected
  assert.deepEqual(parseTerminalModelAndThinking("gemini", "正在用 gemini-2.5-pro 修复登录问题"), {});
  assert.deepEqual(parseTerminalModelAndThinking("antigravity", "已完成 · 用 Gemini 4 Neon 跑完验证"), {});
});

test("BUG-11: isPlausibleModelId, sanitizePlausibleModelId, resolveEffectiveModelId, and applyTerminalModelFallback guard against polluted strings", () => {
  const polluted = [
    "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
    "t55x-ad5ea70b-tri-h5-1to1-parity",
    "agent-worker-swarm-worker-qa-integrator-waiting-for-mentions-after-479",
    "dev/alice/tri-h5-1to1-parity",
    "apps/hostd/src/models.ts",
    "codex-effort.ts",
    "gemini-client.ts",
    "refs/remotes/origin/main",
    "origin/main",
    "~/work/demo",
    "/Users/demo/project",
    "32bfdcc1f909/hc:t55x",
    "deadbeef1234",
    "f175797d-657c-46fa-ae49-98e3da28a279",
    "idle",
    "working",
    "<synthetic>",
    "pr-42",
    "中文模型名",
    "model with spaces",
  ];
  for (const bad of polluted) {
    assert.equal(isPlausibleModelId(bad), false, `expected implausible: ${bad}`);
    assert.equal(sanitizePlausibleModelId(bad), undefined, `expected undefined sanitize: ${bad}`);
  }

  const valid = [
    "gemini-4-neon-xhigh",
    "gemini-4-neon-high",
    "claude-opus-5-5",
    "claude-opus-4-5-20251101",
    "claude-opus-4-7[1m]",
    "gpt-6.3-astra",
    "demo/gpt-6.3-astra-fast",
    "acme-gw/team/gpt-6.2-sol-ultrafast:xhigh",
    "zz-local/gemini-4-argon",
    "deepseek-reasoner",
    "deepseek-r1-0528",
    "auto/deepseek-v4.1-flash",
    "minimax/MiniMax-M3.1-Flash-Preview",
    "qwen3:8b",
    "openrouter/free",
    "default",
    "opus",
    "provider/b",
    "beta-1",
    "gateway/model-99",
    "custom-private-model",
    "gateway/custom-reasoning-alpha",
  ];
  for (const ok of valid) {
    assert.equal(isPlausibleModelId(ok), true, `expected plausible: ${ok}`);
    assert.equal(sanitizePlausibleModelId(ok), ok);
  }

  // resolveEffectiveModelId skips polluted agent/fetched model and falls back to authoritative transcript turn model
  assert.equal(
    resolveEffectiveModelId({
      fetchedModel: "t55x-ad5ea70b-tri-h5-1to1-parity-fd6adda1-61216b49-cursor-107-task-919",
      agentModel: "t55x-ad5ea70b-tri-h5-1to1-parity",
      transcriptTurnModel: "gemini-4-neon-xhigh",
    }),
    "gemini-4-neon-xhigh",
  );

  // applyTerminalModelFallback replaces a corrupted base.currentModel when terminal shows a real footer
  const corruptedBase: AgentModelsResult = {
    harness: "antigravity",
    currentModel: "t55x-ad5ea70b-tri-h5-1to1-parity",
    currentThinking: "xhigh",
    canSwitch: true,
    models: [{ id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", source: "catalog" }],
  };
  const healed = applyTerminalModelFallback(
    corruptedBase,
    "antigravity",
    "Gemini 4 Neon (XHigh) · 39% ctx · idle\n",
  );
  assert.equal(healed.currentModel, "gemini-4-neon-xhigh");
  assert.equal(healed.currentThinking, "xhigh");

  // synthesizeFallbackAgentModels drops polluted agent.model and polluted peer models
  const synth = synthesizeFallbackAgentModels(
    {
      harness: "antigravity",
      model: "t55x-ad5ea70b-tri-h5-1to1-parity",
      thinkingLevel: "xhigh",
      isShell: false,
      source: "hc",
    },
    ["dev/alice/tri-h5-1to1-parity", "gemini-4-neon-xhigh"],
  );
  assert.equal(synth.currentModel, undefined);
  assert.ok(!synth.models.some((m) => m.id.includes("t55x") || m.id.includes("tri-h5")));
  assert.ok(synth.models.some((m) => m.id === "gemini-4-neon-xhigh"));
});

test("BUG-11: resolveModelBrand maps Antigravity & DSH harness fallbacks cleanly without overriding explicit non-Google models", () => {
  assert.equal(resolveModelBrand("gemini-4-neon-xhigh", { provider: "antigravity" }), "gemini");
  assert.equal(resolveModelBrand("Orchestrator (Carbon)", { provider: "antigravity" }), "gemini");
  assert.equal(resolveModelBrand(undefined, { provider: "antigravity" }), "gemini");
  assert.equal(resolveModelBrand(undefined, { provider: "agy" }), "gemini");
  assert.equal(resolveModelBrand("claude-opus-5-5-high", { provider: "antigravity" }), "claude");
  assert.equal(resolveModelBrand("gpt-oss-120b-medium", { provider: "antigravity" }), "openai");
  assert.equal(resolveModelBrand(undefined, { provider: "dsh" }), "deepseek");
});

test("BUG-11 adversarial fuzz: 300 seeded narrow/wide status bars with worktrees, SHAs, paths, CJK prose, and Swarm rows produce zero false models", () => {
  const rng = mulberry32(0xb0011011);
  const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;
  const hex = (len: number) => {
    const chars = "0123456789abcdef";
    let out = "";
    for (let i = 0; i < len; i++) out += chars[Math.floor(rng() * chars.length)]!;
    // Ensure mixed hex so it resembles a real git SHA
    return `${out.slice(0, Math.max(1, len - 2))}a9`;
  };

  const prefixes = ["dev/alice", "feat", "fix", "worktree", "refs/heads", "origin", "apps/hostd/src", "tools/runner"];
  const suffixes = ["tri-h5-1to1-parity", "proto3-sync", "demo4-fix", "hero1-ui", "worker-pool", "mr-42", "task-919"];
  const delims = [" · ", " | ", " • ", "    ", "\t"];
  const efforts = ["low", "medium", "high", "xhigh", "max", "auto", "fast", "normal"];
  const harnesses = ["antigravity", "omp", "pi", "claude-code", "codex", "gemini", "opencode", "dsh"];

  for (let i = 0; i < 300; i++) {
    const sha = hex(8);
    const termId = `t${(100 + (i % 899)).toString(36)}`;
    const branch = `${pick(prefixes)}/${pick(suffixes)}`;
    const worktreeSlug = `${termId}-${sha}-${pick(suffixes)}`;
    const d = pick(delims);
    const h = pick(harnesses);

    const adversarialLines = [
      `${worktreeSlug}${d}${pick(efforts)}${d}${Math.floor(rng() * 99)}% ctx`,
      `~/work/repo${d}${worktreeSlug}${d}idle`,
      `auto${d}${branch}${d}${Math.floor(rng() * 99)}% ctx`,
      `  ${termId} 已合入 ${sha} 到 ${pick(suffixes)}（${hex(8)}），等待 ${pick(efforts)} 校验`,
      `  ● Agent(worker: Swarm Worker (${pick(suffixes)}))  Waiting for @mentions · ${i}m`,
      `  ● [${String(i % 24).padStart(2, "0")}:09:55] node ${branch}/run.mjs running`,
      `${worktreeSlug} · ctx ${Math.floor(rng() * 99)}%`,
    ];

    const screen = adversarialLines.join("\n");
    const parsed = parseTerminalModelAndThinking(h, screen);
    assert.equal(
      parsed.currentModel,
      undefined,
      `fuzz trial=${i} harness=${h} falsely parsed ${JSON.stringify(parsed.currentModel)} from:\n${screen}`,
    );
  }
});
