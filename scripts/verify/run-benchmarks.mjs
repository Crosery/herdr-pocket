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
    id: "project-progress-roundtrip",
    title: "进度直聊、项目管理与单次接力：回环 HTTP/SQLite/WS/主机/临时 Git 仓库 + 受控终端",
    file: "scripts/verify/bench-v0346b19-project-progress.mjs",
  },
  {
    id: "acp-recovery-roundtrip",
    title: "本地会话自动恢复：多轮、进程重启、坏缓存与拒绝重派（独立进程受控协议端）",
    file: "scripts/verify/bench-v0346b19-acp-recovery.mjs",
  },
  {
    id: "room-live-roundtrip",
    title: "直聊与群聊增量：双查看端、断线补读、单次尝试边界和停止（受控上游流）",
    file: "scripts/verify/bench-v0346b19-room-live.mjs",
  },
  {
    id: "image-chat-delivery",
    title: "生图、改图与上传复核：真实聊天入口、原文件、失败回执与重启回读（受控上游）",
    file: "scripts/verify/bench-v0346b19-image-delivery.mjs",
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
  {
    id: "feishu-scenario-multibot",
    title: "飞书多助理独立建号/漂移同步 + 纯模型共享仲裁 + 话题内双通路防环接力基准（B1–B5 真实传输）",
    file: "tests/e2e/feishu-scenario-multibot.bench.test.ts",
  },
  {
    id: "human-factual-copy-and-commitments",
    title: "未核实/未取消真实存储事实文案 + 禁止工程黑话/内部工具名外露基准（Anti-Slop 永久门禁）",
    file: "tests/e2e/t077-human-factual-copy-and-commitments.bench.test.ts",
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
