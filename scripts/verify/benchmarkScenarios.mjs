/**
 * Atmamis Real 7-Scenario Product Benchmark Matrix (S1–S7).
 *
 * Pure definitions, honest zero-inflation scoring, history persistence/diffing,
 * and Boss-ready Markdown + self-contained HTML table renderers.
 *
 * Anti-forgery invariants:
 *   1. Fixed 7 scenarios (`S1`–`S7`) whose canonical weights sum strictly to 100.
 *   2. Fixed denominator = 100 (`normalized: false` always). Missing or skipped
 *      scenarios contribute strictly 0 points, set `incomplete: true`, and cap
 *      composite Grade at `C` (`INCOMPLETE_MAX_GRADE`).
 *   3. Any failing test case or probe honestly deducts points and exposes the
 *      exact failing suite/metric in `deductions` and `evidence`.
 *   4. Zero Emoji, zero external brand words, zero `<script>`, and zero external
 *      URLs in rendered Markdown and HTML fragments so `capture-connected-redbox-report.mjs`
 *      and `product-scorecard.mjs` can embed them safely.
 */
import { basename } from "node:path";
import { inspectRuntime } from "./quality/suite-runtime.mjs";
import { registeredResults } from "./quality/suite-evidence.mjs";
import {
  DEFAULT_HISTORY_REL,
  DEFAULT_LATEST_REL,
  SCENARIO_BENCHMARK_SCHEMA_VERSION,
  buildCompactScenarioHistoryEntry,
  compareScenarioReports,
  loadLatestScenarioBenchmark,
  loadPreviousScenarioBenchmark,
  recordScenarioBenchmarkHistory,
  renderScenarioHtmlSection,
  renderScenarioMarkdownTable,
  toScorecardAiBenchSummary,
  writeLatestScenarioBenchmark,
} from "./benchmarkReporters.mjs";
import {
  evaluateD1Performance,
  evaluateD2Memory,
  evaluateD3UxMatrix,
} from "./scorecard/evaluators.mjs";
import {
  GRADE_BANDS,
  INCOMPLETE_MAX_GRADE,
  resolveGrade,
  round2,
} from "./scorecard/rubric.mjs";

export {
  DEFAULT_HISTORY_REL,
  DEFAULT_LATEST_REL,
  INCOMPLETE_MAX_GRADE,
  SCENARIO_BENCHMARK_SCHEMA_VERSION,
  buildCompactScenarioHistoryEntry,
  compareScenarioReports,
  loadLatestScenarioBenchmark,
  loadPreviousScenarioBenchmark,
  recordScenarioBenchmarkHistory,
  renderScenarioHtmlSection,
  renderScenarioMarkdownTable,
  toScorecardAiBenchSummary,
  writeLatestScenarioBenchmark,
};

/**
 * Blend 70% case-level pass rate with 30% suite-level integrity so a single failing
 * test case inside a large suite still yields a clear visible score deduction.
 */
export const TEST_SCORE_CASE_WEIGHT = 0.7;
export const TEST_SCORE_SUITE_WEIGHT = 0.3;
/** Any scenario with a failing check or failed test case can never round up to 100. */
export const FAILED_SCENARIO_MAX_SCORE = 99;
/** S6 combines 40% real Chromium 4-cell UX geometry + 30% Trace/FPS perf + 30% Memory/Bundle restraint. */
export const S6_COMPONENT_WEIGHTS = Object.freeze({
  ux: 0.4,
  performance: 0.3,
  memory: 0.3,
});
/** Grade C minimum floor (62.0) required alongside hard 0-occlusion/0-overflow/0-error UX gates. */
export const S6_MIN_PASS_SCORE = 62;

const GRADE_RANK = Object.freeze({ S: 4, A: 3, B: 2, C: 1, D: 0 });
export const SCENARIO_GRADE_BANDS = GRADE_BANDS;

/**
 * Canonical 7 real product scenarios (`S1`–`S7`), weights sum strictly to 100.
 * minimumCases is the registered leaf-test inventory per file/filter, not a
 * target pass count. New cases are welcome; a missing case is not. A positive
 * floor also makes an already merged optionalUntilMerged entry mandatory.
 */
export const SCENARIO_SPECS = Object.freeze([
  Object.freeze({
    id: "S1",
    key: "assistant_self_op_extensibility",
    title: "主助理全软件自操作与自扩展",
    weight: 20,
    kind: "test-suites",
    description:
      "主助理能力注册发现、机主读写协作助理零误拦、零二次接入动态扩展新能力域与跨端动作执行",
    checks: Object.freeze([
      Object.freeze({
        id: "b32-app-capability-registry",
        minimumCases: 7,
        title: "主助理声明式自注册能力架构与机主零误拦",
        file: "apps/relay/test/b32-app-capability-registry.test.ts",
        mode: "test",
        optionalUntilMerged: true,
      }),
      Object.freeze({
        id: "collab-bots-five-layer",
        minimumCases: 18,
        title: "协作助理 CRUD、fiveLayer 工具与直聊契约",
        file: "apps/relay/test/v0347-collab-bots-model-and-crud.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "collab-bot-space-binding",
        minimumCases: 4,
        title: "协作助理空间绑定与上下文自动注入",
        file: "apps/relay/test/b32-collab-bot-space-binding.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "plugin-sdk-and-media-composition",
        minimumCases: 5,
        title: "15 插件 SDK v1 能力注册、跨插件联动与红队安全",
        file: "tests/e2e/plugin-sdk-and-media-composition.bench.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "task-completion-lifecycle",
        minimumCases: 1,
        title: "36 场景跨端任务完成闭环、404 容错与零误判防线",
        file: "tests/e2e/task-completion-lifecycle.bench.test.ts",
        mode: "test",
      }),
    ]),
  }),
  Object.freeze({
    id: "S2",
    key: "feishu_text_and_auth",
    title: "飞书通道与纯文本/身份鉴权",
    weight: 12,
    kind: "test-suites",
    description:
      "飞书纯文本收发、无静默丢回复与状态标签清理、429 容错、图文收发与卡片回调、身份隔离及全链路 Trace 追踪",
    checks: Object.freeze([
      Object.freeze({
        id: "feishu-text-mode-and-avatars",
        minimumCases: 3,
        title: "飞书默认纯文本（非卡片退化）、超时兜底与头像代理",
        file: "apps/relay/test/b32-feishu-text-mode-and-avatars.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "feishu-pairing-routing-arbiter",
        minimumCases: 3,
        title: "飞书配对交接、机主/外部路由仲裁与项目直聊",
        file: "apps/relay/test/t077-feishu-pairing-routing-arbiter.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "feishu-scenario-multibot",
        minimumCases: 1,
        title: "飞书多助理 B1–B5 真实传输、零信任隐私墙与话题工具调度",
        file: "tests/e2e/feishu-scenario-multibot.bench.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "feishu-owner-dialogue",
        minimumCases: 2,
        title: "机主私聊：限制操作、保留指定格式、同会话追问和账号隔离（受控模型）",
        file: "apps/relay/test/b33-feishu-owner-dialogue.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "feishu-no-silent-drop-and-status-tag",
        minimumCases: 5,
        title: "飞书防静默丢回复、done 清空状态标签、429 不永久毒化卡片与慢轮次进度提示",
        file: "apps/relay/test/b34-feishu-no-silent-drop-and-status-tag.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "feishu-media-markdown-and-callbacks",
        minimumCases: 6,
        title: "飞书图文双向收发、纯文本 Markdown 清洗、card.action.trigger 路由与 OAuth 降级",
        file: "apps/relay/test/b34-feishu-media-markdown-and-callbacks.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "feishu-trace-and-im-observability",
        minimumCases: 5,
        title: "飞书 feishu.turn 全链路 traceId、零泄露 rootSpan、工具失败透传与鉴权回归",
        file: "apps/relay/test/b34-telemetry-traces-and-im-observability.test.ts",
        mode: "test",
      }),
    ]),
  }),
  Object.freeze({
    id: "S3",
    key: "browser_space_dynamic_web",
    title: "浏览器空间与复杂动态网页",
    weight: 15,
    kind: "test-suites",
    description: "真 Headless Chromium 多窗口整站探索、异步流式 Feed 无限滚动、浏览器空间 Hub 管理与防标签堆积 GC",
    checks: Object.freeze([
      Object.freeze({
        id: "ai-browser-real-world",
        minimumCases: 1,
        title: "真 Headless Chromium 多窗口整站/异步 Feed/多步交互",
        file: "tests/e2e/ai-browser-real-world.bench.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "browser-space-ai-gc",
        minimumCases: 5,
        title: "浏览器空间复用优先、2m 休眠/10m 回收 GC 与保护锁",
        file: "apps/hostd/test/b32-browser-space-ai-gc.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "browser-space-governance",
        minimumCases: 3,
        title: "浏览器空间 Hub 生命周期治理",
        file: "apps/hostd/test/b30-browser-space-governance.test.ts",
        mode: "test",
      }),
    ]),
  }),
  Object.freeze({
    id: "S4",
    key: "desktop_opencu_deep_chain",
    title: "桌面操控与 20+ 步长链路深度执行",
    weight: 15,
    kind: "test-suites",
    description: "OpenCU 多步桌面操控流、20+ 步深度执行不中途截断与自做/委派精准路由",
    checks: Object.freeze([
      Object.freeze({
        id: "opencu-workflow",
        minimumCases: 1,
        title: "OpenCU 真实 MCP JSON-RPC 多步操控与 64 路急停容错",
        file: "tests/e2e/opencu-workflow.bench.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "assistant-deep-execution-routing",
        minimumCases: 3,
        title: "20 步深度执行不截断、动态流恢复、停滞熔断与 16 场景自办/委派",
        file: "tests/e2e/assistant-deep-execution-and-human-likeness.bench.test.ts",
        mode: "test",
        testNamePattern: "^Benchmark A[1-4]\\b",
      }),
      Object.freeze({
        id: "adaptive-problem-solving",
        minimumCases: 6,
        title: "6 场景通用自适应策略切换与主动检索容错",
        file: "scripts/verify/bench-adaptive-problem-solving.mjs",
        mode: "script",
        scriptTag: "adaptive-bench",
        requiredCaseIds: Object.freeze(["A01", "A02", "A03", "A04", "A05", "A06"]),
      }),
    ]),
  }),
  Object.freeze({
    id: "S5",
    key: "unified_memory_fts5_dedup",
    title: "统一双层记忆（=备忘录）FTS5 召回与去重",
    weight: 13,
    kind: "test-suites",
    description: "SQLite FTS5 BM25+时效衰减召回、Tier-1 常驻 Token 预算截断、ADD/UPDATE/MERGE 去重与专职席位零泄漏隔离",
    checks: Object.freeze([
      Object.freeze({
        id: "unified-memory-engine",
        minimumCases: 5,
        title: "统一记忆 SQLite FTS5、Tier-1 预算、去重合并与专职席位零泄漏",
        file: "apps/relay/test/b32-unified-memory-engine.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "memory-v3-distill-scope-recall",
        minimumCases: 7,
        title: "记忆作用域蒸馏隔离与跨场景召回契约",
        file: "apps/relay/test/memory-v3-distill-scope-recall.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "memory-precision-and-utilization",
        minimumCases: 3,
        title: "记忆召回精度与利用率基准",
        file: "apps/relay/test/memory-precision-and-utilization.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "memo-generation-isolation",
        minimumCases: 2,
        title: "备忘录代际隔离防串台契约",
        file: "apps/relay/test/t090-memo-generation-isolation.test.ts",
        mode: "test",
      }),
    ]),
  }),
  Object.freeze({
    id: "S6",
    key: "perf_memory_dual_theme_ux",
    title: "性能、内存与明暗双主题零遮挡/零裁切",
    weight: 13,
    kind: "runtime-probe",
    description: "真实运行性能/DOM/Listener/内存回归 + 真 Headless Chrome 明暗双主题宽窄视口 0 裁切 0 elementFromPoint 遮挡",
    checks: Object.freeze([
      Object.freeze({
        id: "desktop-perf-switch-media",
        minimumCases: 8,
        title: "桌面切屏与媒体播放热路径性能回归",
        file: "apps/desktop/test/perf-switch-and-media-player.test.ts",
        mode: "test",
      }),
    ]),
  }),
  Object.freeze({
    id: "S7",
    key: "human_likeness_anti_slop",
    title: "拟人度与反 AI 腔（CharacterEval + EQ-Bench Anti-Slop）",
    weight: 12,
    kind: "test-suites",
    description: "真实对话自然度、反机械模板腔、诚实失败表达与零工程黑话外露",
    checks: Object.freeze([
      Object.freeze({
        id: "assistant-human-likeness-rubric",
        minimumCases: 2,
        title: "CharacterEval + EQ-Bench 反 AI 腔与韵律门禁（A5–A7）",
        file: "tests/e2e/assistant-deep-execution-and-human-likeness.bench.test.ts",
        mode: "test",
        testNamePattern: "^Benchmark A[5-7]\\b",
      }),
      Object.freeze({
        id: "human-factual-copy-and-commitments",
        minimumCases: 2,
        title: "未核实事实诚实表达与零内部工具名/工程黑话外露",
        file: "tests/e2e/t077-human-factual-copy-and-commitments.bench.test.ts",
        mode: "test",
      }),
      Object.freeze({
        id: "human-daily-briefing-no-shred",
        minimumCases: 4,
        title: "日常简报自然口吻与无碎片化提示词质量",
        file: "apps/relay/test/p0-human-daily-briefing-no-shred-and-prompt.test.ts",
        mode: "test",
      }),
    ]),
  }),
]);

export function resolveScenarioGrade(score) {
  return resolveGrade(score);
}

/**
 * Pure honest evaluator for test-suite-backed scenarios (`S1`, `S2`, `S3`, `S4`, `S5`, `S7`).
 * Never invents scores for skipped/empty suites and exposes every real deduction.
 */
export function evaluateTestBackedScenario(spec, checkResults = [], options = {}) {
  if (options.skipped) {
    const reason = options.skipReason || "场景未实跑（按 0 分计入总分且封顶 Grade C）";
    return {
      id: spec.id,
      key: spec.key,
      title: spec.title,
      weight: spec.weight,
      kind: spec.kind,
      status: "skipped",
      ok: false,
      score: null,
      grade: "N/A",
      gradeLabel: "未实测",
      passedCases: 0,
      totalCases: 0,
      passedSuites: 0,
      totalSuites: 0,
      durationMs: 0,
      evidence: reason,
      deductions: [reason],
      checks: [],
      pendingOptionalChecks: [],
    };
  }

  // Preserve diagnostics for legacy, failed, aggregate-only custom suites.
  // Such summaries can explain a deduction but can never certify a pass.
  const legacyFailure = checkResults.some((c) => c?.ok === false) &&
    checkResults.every((c) => c && !c.cases && !spec.checks.some((ch) => ch.id === c.id));
  const { checks, unexpected } = !checkResults.length || legacyFailure
    ? { checks: checkResults, unexpected: [] }
    : registeredResults(spec, checkResults);
  const pendingOptional = checks.filter((c) => c.pendingOptional);
  const executed = checks.filter((c) => !c.pendingOptional);
  const durationMs = executed.reduce((sum, c) => sum + (Number(c.durationMs) || 0), 0);

  if (executed.length === 0) {
    const reason = "无有效实跑测试套件（按未实测处理，0 分计入总分并封顶 Grade C）";
    return {
      id: spec.id,
      key: spec.key,
      title: spec.title,
      weight: spec.weight,
      kind: spec.kind,
      status: "skipped",
      ok: false,
      score: null,
      grade: "N/A",
      gradeLabel: "未实测",
      passedCases: 0,
      totalCases: 0,
      passedSuites: 0,
      totalSuites: 0,
      durationMs,
      evidence: reason,
      deductions: [reason],
      checks: [],
      pendingOptionalChecks: pendingOptional.map((c) => c.file),
    };
  }

  const incomplete = unexpected.length > 0 || executed.some((c) => c.incomplete);
  const totalSuites = executed.length;
  const passedSuites = executed.filter((c) => c.ok).length;
  const failedChecks = executed.filter((c) => !c.ok);
  const totalCases = executed.reduce((sum, c) => sum + Math.max(0, Number(c.totalCases) || 0), 0);
  const passedCases = executed.reduce((sum, c) => sum + Math.max(0, Number(c.passedCases) || 0), 0);

  let score = 0;
  if (!incomplete && totalCases > 0) {
    const caseRate = (passedCases / totalCases) * 100;
    const suiteRate = (passedSuites / totalSuites) * 100;
    const raw = round2(caseRate * TEST_SCORE_CASE_WEIGHT + suiteRate * TEST_SCORE_SUITE_WEIGHT);
    score =
      failedChecks.length > 0 || passedCases < totalCases
        ? Math.min(FAILED_SCENARIO_MAX_SCORE, raw)
        : raw;
  }

  const ok = !incomplete && failedChecks.length === 0 && totalCases > 0 && passedCases === totalCases;
  const { grade, label: gradeLabel } = resolveScenarioGrade(score);

  const deductions = failedChecks.map((c) => {
    const detail = c.errorSummary ? `: ${c.errorSummary}` : "";
    return `${c.id} 失败 (${c.passedCases}/${c.totalCases} 用例, exit=${c.exitCode ?? "err"}${detail})`;
  });
  if (unexpected.length) deductions.push(`存在未注册的测试套件: ${unexpected.join(", ")}`);
  if (totalCases === 0) {
    deductions.push("实跑用例数为 0，判定无效并记 0 分");
  }

  const evidenceParts = [`${passedSuites}/${totalSuites} 套件实测 (${passedCases}/${totalCases} 用例)`];
  if (deductions.length > 0) {
    evidenceParts.push(`扣分: ${deductions.join("; ")}`);
  } else {
    evidenceParts.push("零失败、零扣分");
  }
  if (pendingOptional.length > 0) {
    evidenceParts.push(`待合入自动纳入: ${pendingOptional.map((c) => basename(c.file)).join(", ")}`);
  }

  return {
    id: spec.id,
    key: spec.key,
    title: spec.title,
    weight: spec.weight,
    kind: spec.kind,
    status: "measured",
    incomplete,
    ok,
    score,
    grade,
    gradeLabel,
    passedCases,
    totalCases,
    passedSuites,
    totalSuites,
    durationMs: Math.round(durationMs),
    evidence: evidenceParts.join(" · "),
    deductions,
    checks: executed,
    pendingOptionalChecks: pendingOptional.map((c) => c.file),
  };
}

/**
 * Pure honest evaluator for S6 (Performance, Memory, and Dual-Theme Zero Clip / Zero Occlusion).
 * Reuses canonical `evaluateD1Performance`, `evaluateD2Memory`, and `evaluateD3UxMatrix` rubric formulas
 * so every real Chrome Trace Long Task, gzip bundle bloat, memory/listener delta, or clipped control
 * deducts points transparently.
 */
export function evaluateS6PerformanceAndUxScenario(spec, probeInput = {}) {
  const durationMs = Math.round(Number(probeInput.durationMs) || 0);
  if (probeInput.skipped || !probeInput.chromeResult?.available) {
    const reason =
      probeInput.skipReason ||
      probeInput.chromeResult?.reason ||
      "缺少真 Headless Chromium 或 apps/desktop/dist（按 0 分计入总分且封顶 Grade C）";
    return {
      id: spec.id,
      key: spec.key,
      title: spec.title,
      weight: spec.weight,
      kind: spec.kind,
      status: "skipped",
      ok: false,
      score: null,
      grade: "N/A",
      gradeLabel: "未实测",
      passedCases: 0,
      totalCases: 0,
      passedSuites: 0,
      totalSuites: 0,
      durationMs,
      evidence: reason,
      deductions: [reason],
      checks: [],
      metrics: null,
      pendingOptionalChecks: [],
    };
  }

  const { hostdRuntime = null, bundleAssets = null } = probeInput;
  const { checks: [perfSuiteCheck] } = registeredResults(spec, [probeInput.perfSuiteCheck].filter(Boolean));
  const probe = inspectRuntime(probeInput);
  const { ux, perf, mem, cases } = probe;
  const probePassed = cases.filter((c) => c.status === "passed").length;
  const probeTotal = cases.length;
  const passedCases = probePassed + perfSuiteCheck.passedCases;
  const totalCases = probeTotal + perfSuiteCheck.totalCases;
  const incomplete = probe.incomplete || Boolean(perfSuiteCheck.incomplete);

  // Never reweight surviving dimensions or treat absent measurements as ideal.
  const d1 = probe.incomplete ? null : evaluateD1Performance({ chromePerf: perf, hostdRuntime });
  const d2 = probe.incomplete ? null : evaluateD2Memory({ chromeMemory: mem, bundleAssets, hostdRuntime });
  const d3 = probe.incomplete ? null : evaluateD3UxMatrix(ux);
  const runtimeScore = probe.incomplete ? 0 : round2(
    d1.score * S6_COMPONENT_WEIGHTS.performance +
    d2.score * S6_COMPONENT_WEIGHTS.memory +
    d3.score * S6_COMPONENT_WEIGHTS.ux,
  );
  const runtimeOk = probePassed === probeTotal && runtimeScore >= S6_MIN_PASS_SCORE;
  const hardPass = runtimeOk && perfSuiteCheck.ok;
  const score = incomplete ? 0 : hardPass ? runtimeScore : Math.min(
    S6_MIN_PASS_SCORE - 1,
    round2(runtimeScore * perfSuiteCheck.passedCases / perfSuiteCheck.totalCases),
  );
  const ok = !incomplete && hardPass;
  const { grade, label: gradeLabel } = resolveScenarioGrade(score);

  const deductions = [...new Set(cases.filter((c) => c.status !== "passed").map((c) => c.detail))];
  if (incomplete) deductions.unshift("必测证据不完整，场景计 0 分");
  else if (!hardPass) deductions.unshift(`未满足 S6 硬门禁，得分低于 ${S6_MIN_PASS_SCORE}`);
  if (!perfSuiteCheck.ok) {
    deductions.push(`桌面热路径性能单测失败 (${perfSuiteCheck.passedCases}/${perfSuiteCheck.totalCases}): ${perfSuiteCheck.errorSummary}`);
  }
  if (d3?.score < 99.9 && d3.primaryDeduction) deductions.push(`UX: ${d3.primaryDeduction}`);
  if (d1?.score < 99.9 && d1.primaryDeduction) deductions.push(`性能: ${d1.primaryDeduction}`);
  if (d2?.score < 99.9 && d2.primaryDeduction) deductions.push(`内存/包体: ${d2.primaryDeduction}`);
  const evidenceSummary = probe.incomplete ? [] : [
    `UX 零遮挡 ${ux.zeroOcclusionRatePct}% / 零裁切 ${ux.zeroClipRatePct}% (${ux.clippedCount}/${ux.totalControls})`,
    `首绘 ${perf.loadReadyMs}ms · LongTask ${perf.traceSummary.longTaskCount} · TBT ${perf.traceSummary.tbtMs}ms · ${perf.fps}fps`,
    `Heap Δ+${mem.heapDeltaMB}MB · DOM Δ+${mem.nodesDelta} · Listeners Δ+${mem.listenersDelta}`,
    `首屏 ${bundleAssets.initialTotalGzipKB}KB gz`,
    `hostd RSS ${hostdRuntime.rssMB}MB`,
  ];
  if (deductions.length > 0) evidenceSummary.push(`扣分: ${deductions.slice(0, 2).join("; ")}`);

  const checks = [
    {
      id: "s6-chromium-hostd-runtime-probe",
      title: "真 Headless Chrome 明暗双主题宽窄视口 + Trace + GC 内存 + hostd 探针",
      file: "scripts/verify/scorecard/chromeProbe.mjs",
      ok: runtimeOk,
      cases,
      incomplete: probe.incomplete,
      passedCases: probePassed,
      totalCases: probeTotal,
      failedCases: probeTotal - probePassed,
      durationMs: Math.round(Number(probeInput.probeDurationMs ?? durationMs) || 0),
      exitCode: runtimeOk ? 0 : 1,
      errorSummary: runtimeOk ? "" : deductions.join("; "),
    },
    perfSuiteCheck,
  ];

  return {
    id: spec.id,
    key: spec.key,
    title: spec.title,
    weight: spec.weight,
    kind: spec.kind,
    status: "measured",
    incomplete,
    ok,
    score,
    grade,
    gradeLabel,
    passedCases,
    totalCases,
    passedSuites: checks.filter((c) => c.ok).length,
    totalSuites: checks.length,
    durationMs,
    evidence: evidenceSummary.join(" · "),
    deductions,
    checks,
    metrics: {
      uxScore: d3?.score ?? null,
      perfScore: d1?.score ?? null,
      memoryScore: d2?.score ?? null,
      cells: probe.cells,
      themeTokens: probeInput.chromeResult.runtimeThemeTokens ?? null,
      transitions: perf.transitions ?? [],
      timingFailure: perf.failedStep ?? null,
      memoryFailure: mem.failedStep ?? null,
      visitedSurfaces: mem.visitedSurfaces ?? [],
      traceEvents: perf.traceSummary?.totalEvents ?? null,
      memoryBefore: mem.before ?? null,
      memoryAfter: mem.after ?? null,
      zeroClipRatePct: ux.zeroClipRatePct,
      zeroOcclusionRatePct: ux.zeroOcclusionRatePct,
      clippedCount: ux.clippedCount,
      occludedCount: ux.occludedCount,
      totalControls: ux.totalControls,
      overflowCellFails: ux.overflowCellFails,
      runtimeErrorCount: ux.runtimeErrorCount,
      loadReadyMs: perf.loadReadyMs,
      interactionP95Ms: perf.interactionP95Ms,
      longTaskCount: perf.traceSummary?.longTaskCount ?? null,
      tbtMs: perf.traceSummary?.tbtMs ?? null,
      fps: perf.fps,
      heapDeltaMB: mem.heapDeltaMB,
      nodesDelta: mem.nodesDelta,
      listenersDelta: mem.listenersDelta,
      initialTotalGzipKB: bundleAssets?.available ? bundleAssets.initialTotalGzipKB : null,
      lazyChunkRatioPct: bundleAssets?.available ? bundleAssets.lazyChunkRatioPct : null,
      hostdRssMB: hostdRuntime?.available ? hostdRuntime.rssMB : null,
      hostdIdleLagP99Ms: hostdRuntime?.available ? hostdRuntime.idleLagP99Ms : null,
      hostdLoadLagP99Ms: hostdRuntime?.available ? hostdRuntime.loadLagP99Ms : null,
    },
    pendingOptionalChecks: [],
  };
}

/**
 * 100% honest zero-inflation composite scorer across S1–S7:
 *   - Fixed denominator = totalWeight (100). NEVER renormalizes missing scenarios (`normalized: false`).
 *   - Any unmeasured/skipped scenario contributes strictly 0 points, sets `incomplete: true`,
 *     and caps the composite Grade at `C` (`INCOMPLETE_MAX_GRADE`).
 */
export function computeScenarioComposite(scenarios) {
  // Always use the registry, even when a caller omitted a scenario, supplied a
  // duplicate, or changed its weight. A file may be shared across scenarios
  // (S4/S7), but a single named test must never be counted twice.
  const totalWeight = SCENARIO_SPECS.reduce((sum, spec) => sum + spec.weight, 0);
  const samples = new Map();
  const invalid = new Set();
  for (const scenario of scenarios) {
    for (const check of scenario.checks ?? []) {
      for (const row of check.cases ?? []) {
        const key = JSON.stringify([check.file, row.name]);
        if (samples.has(key)) {
          invalid.add(samples.get(key));
          invalid.add(scenario.id);
        }
        samples.set(key, scenario.id);
      }
    }
  }
  const measured = [];
  const skippedIds = [];
  for (const spec of SCENARIO_SPECS) {
    const matches = scenarios.filter((s) => s.id === spec.id);
    const s = matches[0];
    if (matches.length === 1 && !invalid.has(spec.id) && !s.incomplete && s.status === "measured" &&
        s.weight === spec.weight && Number.isFinite(s.score) && s.score >= 0 && s.score <= 100) {
      measured.push(s);
    } else {
      skippedIds.push(spec.id);
    }
  }
  const measuredWeight = measured.reduce((sum, s) => sum + s.weight, 0);
  const incomplete = skippedIds.length > 0 || measuredWeight < totalWeight || scenarios.length !== SCENARIO_SPECS.length;
  if (measuredWeight <= 0 || totalWeight <= 0) {
    return {
      score: 0,
      grade: "D",
      uncappedGrade: "D",
      gradeCapped: skippedIds.length > 0,
      gradeLabel: "未完成有效评测",
      measuredWeight: 0,
      totalWeight,
      coveragePct: 0,
      normalized: false,
      incomplete: true,
      unmeasuredPenaltyPoints: totalWeight,
      skippedIds,
    };
  }

  const weightedSum = measured.reduce((sum, s) => sum + s.score * s.weight, 0);
  const score = round2(weightedSum / totalWeight);
  const raw = resolveScenarioGrade(score);
  // A complete measurement can still fail, e.g. clipped UI on only one cell.
  // Keep the weighted score for comparisons without awarding a passing grade.
  const failedIds = measured.filter((s) => !s.ok).map((s) => s.id);
  const shouldCap = (incomplete || failedIds.length > 0) &&
    (GRADE_RANK[raw.grade] ?? 0) > GRADE_RANK[INCOMPLETE_MAX_GRADE];
  const finalGrade = shouldCap ? INCOMPLETE_MAX_GRADE : raw.grade;
  const issues = [];
  if (incomplete) issues.push("评测不完整，未测场景按 0 分计");
  if (failedIds.length) issues.push(`${failedIds.join(", ")} 未通过`);
  if (shouldCap) issues.push(`等级封顶 ${finalGrade}`);
  const gradeLabel = issues.join("，") || raw.label;

  return {
    score,
    grade: finalGrade,
    uncappedGrade: raw.grade,
    gradeCapped: shouldCap,
    gradeLabel,
    measuredWeight,
    totalWeight,
    coveragePct: round2((measuredWeight / totalWeight) * 100),
    normalized: false,
    incomplete,
    unmeasuredPenaltyPoints: round2(totalWeight - measuredWeight),
    skippedIds,
  };
}

/**
 * Assembles the complete structured report with backward-compatible top-level
 * `{ passed, failed, total, results }` fields alongside the 7-scenario matrix.
 */
export function assembleScenarioBenchmarkReport({
  version,
  commit,
  branch,
  startedAt,
  finishedAt,
  durationMs,
  scenarios,
  comparison = null,
}) {
  const composite = computeScenarioComposite(scenarios);
  const flatResults = [];
  for (const sc of scenarios) {
    for (const c of sc.checks ?? []) {
      flatResults.push({
        scenarioId: sc.id,
        id: c.id,
        title: c.title,
        file: c.file,
        ok: Boolean(c.ok),
        passedCases: Number(c.passedCases) || 0,
        totalCases: Number(c.totalCases) || 0,
        durationMs: Math.round(Number(c.durationMs) || 0),
        exitCode: c.exitCode ?? (c.ok ? 0 : 1),
      });
    }
  }

  const passed = flatResults.filter((r) => r.ok).length;
  const failed = flatResults.length - passed;
  const passedScenarios = scenarios.filter((s) => s.status === "measured" && s.ok).length;
  const totalCases = scenarios.reduce((sum, s) => sum + (Number(s.totalCases) || 0), 0);
  const passedCases = scenarios.reduce((sum, s) => sum + (Number(s.passedCases) || 0), 0);

  const report = {
    schemaVersion: SCENARIO_BENCHMARK_SCHEMA_VERSION,
    version,
    commit,
    branch,
    startedAt: startedAt ?? new Date().toISOString(),
    finishedAt: finishedAt ?? new Date().toISOString(),
    durationMs: Math.round(Number(durationMs) || 0),
    composite,
    passedScenarios,
    totalScenarios: scenarios.length,
    passedCases,
    totalCases,
    passed,
    failed,
    total: flatResults.length,
    scenarios,
    results: flatResults,
    comparison,
  };
  return report;
}
