#!/usr/bin/env node
/**
 * Unified Real-World Capability & Human-Likeness Benchmark Runner.
 *
 * Runs the permanent benchmark suites covering:
 *  1. AI Browser real headless Chromium tasks (Desktop-OS whole-site exploration, async social feed, interactive workflow)
 *  2. OpenCU multi-step desktop control workflow + permission/stop-latch resilience
 *  3. Personal Assistant deep multi-step execution (20+ rounds without premature cutoff) + self-vs-delegate routing
 *  4. Human-Likeness & Anti-AI-Slop linguistic quality gate (CharacterEval + EQ-Bench Slop Profile)
 *
 * Usage:
 *   node scripts/verify/run-benchmarks.mjs
 *   node scripts/verify/run-benchmarks.mjs --json dist/benchmarks/latest.json
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

const SUITES = [
  {
    id: "ai-browser-real-world",
    title: "AI 浏览器真实整站/异步信息流/交互基准（无头 Chromium）",
    file: "tests/e2e/ai-browser-real-world.bench.test.ts",
  },
  {
    id: "opencu-workflow",
    title: "OpenCU 多步桌面操控与急停/权限容错基准",
    file: "tests/e2e/opencu-workflow.bench.test.ts",
  },
  {
    id: "assistant-deep-and-human",
    title: "私人助理长链路深度执行 + 自办/派活 + 说人话去 AI 味基准",
    file: "tests/e2e/assistant-deep-execution-and-human-likeness.bench.test.ts",
  },
  {
    id: "task-completion-lifecycle",
    title: "任务完成自动划掉全链路 + 404 容错 + 零误判防线基准（36 场景）",
    file: "tests/e2e/task-completion-lifecycle.bench.test.ts",
  },
  {
    id: "adaptive-problem-solving",
    title: "通用自适应策略切换与主动检索容错基准（6 场景）",
    file: "scripts/verify/bench-adaptive-problem-solving.mjs",
    mode: "script",
  },
  {
    id: "social-multichannel-autonomy",
    title: "多渠道社交自主运行 + 实时活动监控 + 阶梯换渠追联 + 从助理四态裁决基准（5 大真机场景）",
    file: "tests/e2e/social-multichannel-autonomy.bench.test.ts",
  },
  {
    id: "plugin-sdk-and-media-composition",
    title: "插件 SDK v1 全量契约 + 生图/生视频/表情包跨插件联动 + 红队安全基准（15 插件）",
    file: "tests/e2e/plugin-sdk-and-media-composition.bench.test.ts",
  },
];

const { values } = parseArgs({
  options: {
    json: { type: "string" },
  },
});

const startedAt = new Date().toISOString();
const results = [];
let failed = 0;

for (const suite of SUITES) {
  const t0 = performance.now();
  const args =
    suite.mode === "script"
      ? ["--experimental-strip-types", resolve(REPO_ROOT, suite.file)]
      : ["--experimental-strip-types", "--test", resolve(REPO_ROOT, suite.file)];
  const proc = spawnSync(
    process.execPath,
    args,
    { cwd: REPO_ROOT, encoding: "utf8", env: process.env },
  );
  const ms = Math.round(performance.now() - t0);
  const ok = proc.status === 0;
  if (!ok) failed += 1;
  results.push({
    id: suite.id,
    title: suite.title,
    file: suite.file,
    ok,
    durationMs: ms,
    exitCode: proc.status,
  });
  const tag = ok ? "PASS" : "FAIL";
  console.log(`[benchmark] ${tag}  ${suite.id} (${ms}ms) — ${suite.title}`);
  if (!ok) {
    if (proc.stdout) console.error(proc.stdout);
    if (proc.stderr) console.error(proc.stderr);
  }
}

const summary = {
  startedAt,
  finishedAt: new Date().toISOString(),
  passed: results.length - failed,
  failed,
  total: results.length,
  results,
};

if (values.json) {
  const outPath = resolve(REPO_ROOT, values.json);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(summary, null, 2));
}

if (failed > 0) {
  console.error(`[benchmark] FAILED: ${failed}/${results.length} suite(s) failed`);
  process.exit(1);
}
console.log(`[benchmark] ALL PASS: ${summary.passed}/${summary.total} real-world benchmark suites green.`);
