import { compareEdges } from "./architecture.mjs";
import { limits, evaluateEvidence } from "../perf-proof.mjs";
import { percentile } from "../scorecard/chromeHarness.mjs";
import { round2, scoreLowerBetter, SCORING_THRESHOLDS } from "../scorecard/rubric.mjs";
import { ROUNDS } from "./lab.mjs";
import { READS } from "./relay-sample.mjs";

// Only fixed slots earn points. A passing test added to a failing cohort is
// useful coverage, never a way to dilute the failing test.
const slots = {
  capability: ["S1", "S2", "S3", "S4", "S5", "S7"],
  reliability: ["critical", "roundtrips", "contracts", "boundaries", "bugs", "e2e", "simulation"],
  experience: ["geometry", "journey", "interaction", "design"],
  performance: ["trace", "memory", "inventory", ...Object.values(limits).flatMap(Object.keys)],
  architecture: ["package-boundaries", "dependency-cycles", "layering", "structure"],
};
const groups = {
  critical: "收发、已完成、恢复与升级", roundtrips: "后端回环与持久化", contracts: "跨端契约",
  boundaries: "边界契约", bugs: "历史回归", e2e: "端到端场景", simulation: "故障与压力仿真",
};
const valid = n => Number.isFinite(n) && n >= 0 && n <= 100;
const mean = values => values.reduce((s, n) => s + n, 0) / values.length;
const binary = ok => ok ? 100 : 0;

export function aggregate(rows) {
  const dimensions = [], families = {};
  for (const [name, ids] of Object.entries(slots)) {
    const scores = ids.map(id => {
      const found = rows.filter(d => d.id === id);
      const d = found[0];
      const measured = found.length === 1 && valid(d.score);
      dimensions.push({ ...d, id, family: name, score: measured ? round2(d.score) : 0, measured });
      return measured ? d.score : 0;
    });
    families[name] = round2(mean(scores));
  }
  const missing = dimensions.filter(d => !d.measured).map(d => d.id);
  const malformed = rows.length !== dimensions.length || missing.length > 0;
  return { dimensions, families, missing, malformed, score: round2(mean(Object.values(families))) };
}

export function evaluateRuns(rounds) {
  const issues = [], metrics = [];
  const samples = [];
  if (rounds.length !== ROUNDS) return { issues: ["performance: missing rounds"], metrics, samples };
  for (const [index, run] of rounds.entries()) {
    const id = "performance/" + (index + 1);
    const { scenarios = [], testSummary: summary, relay } = run;
    const parsed = evaluateEvidence({ scenarios, suite: "all", filtered: false, summary, markers: scenarios.length });
    const intact = run.mode === "strict-gate" && !run.gaps?.length && !parsed.gaps.length;
    if (!intact || run.processExit !== 0 || !run.allBudgetsPass || !run.ok || summary?.fail !== 0 ||
        parsed.metrics.some(m => !m.pass)) issues.push(id);
    // Keep raw measurements from a failed budget, but never score a
    // contradictory "all green" export from a crashed or failing process.
    const contradicted = parsed.metrics.every(m => m.pass) && (run.processExit !== 0 ||
      !run.allBudgetsPass || !run.ok || summary?.fail !== 0);
    if (intact && !contradicted) metrics.push(...parsed.metrics);
    if (relay?.ok && relay.samples?.length === READS && relay.samples.every(x => Number.isFinite(x) && x > 0) &&
        Number.isFinite(relay.coldMs) && relay.coldMs > 0) samples.push(...relay.samples);
    else issues.push(id + "/inventory");
  }
  const summaries = [];
  for (const [scenario, columns] of Object.entries(Object.assign({}, ...Object.values(limits)))) {
    for (const [metric, budget] of Object.entries(columns)) {
      const readings = metrics.filter(m => m.scenario === scenario && m.metric === metric);
      const values = readings.map(m => m.measured);
      const complete = values.length === ROUNDS && values.every(n => Number.isFinite(n) && n >= 0);
      summaries.push({
        scenario, metric, budget, values, unit: readings[0]?.unit,
        median: complete ? percentile(values, 50) : null,
        ok: complete && readings.every(m => m.pass),
      });
    }
  }
  return { issues, metrics: summaries, samples };
}

export function score(side) {
  const { graph, journey, audits, report } = side.probe;
  const rows = [], blockers = [];
  const add = (id, title, score, evidence) => rows.push({ id, title, score, evidence });
  for (const s of report.scenarios) {
    if (!s.ok) blockers.push(s.id);
    if (s.id !== "S6") add(s.id, s.title, s.incomplete ? null : binary(s.ok), s.passedCases + "/" + s.totalCases);
  }
  if (report.composite.incomplete) blockers.push("scenario: incomplete");
  const six = report.scenarios.find(s => s.id === "S6");
  const m = !six?.incomplete && six?.metrics || {};
  add("geometry", "四格裁切、遮挡与溢出", m.uxScore, m.totalControls && [m.clippedCount, m.occludedCount, m.totalControls].join("/"));
  add("trace", "前端响应与主机延迟", m.perfScore, m.interactionP95Ms + " ms");
  add("memory", "内存与首屏包体", m.memoryScore, m.initialTotalGzipKB + " KB gzip");
  const success = journey.cells.filter(c => c.ok).length;
  const full = journey.cells.length === 4 && journey.cells.every(c => c.steps.length === 3);
  add("journey", "工作台→助理→原会话", full ? 100 * success / journey.cells.length : null, success + "/4");
  const ux = SCORING_THRESHOLDS.D1.interactionP95Ms;
  add("interaction", "点击至状态呈现 P95", full && journey.interactionP95Ms > 0 ?
    scoreLowerBetter(journey.interactionP95Ms, ux.ideal, ux.floor) : null, journey.interactionP95Ms + " ms");
  if (!full || !journey.ok || success !== journey.cells.length) blockers.push("journey");
  if (journey.interactionP95Ms >= ux.floor || m.interactionP95Ms >= ux.floor) blockers.push("interaction floor");
  for (const [id, title] of Object.entries(groups)) {
    const files = side.groups[id] ?? [];
    const fails = files.filter(f => !f.ok);
    if (!files.length || fails.length) blockers.push(id);
    const count = files.reduce((sum, f) => sum + f.cases.length, 0);
    // One outstanding file costs one unit of debt, with the same fixed
    // 100-point reference as the dependency graph. No pass-count denominator.
    add(id, title, files.length && files.every(f => f.complete) ? 100 * 100 / (100 + fails.length) : null,
      (files.length - fails.length) + "/" + files.length + " 文件 · " + count + " 项");
  }
  if (!graph.ok) blockers.push("graph");
  for (const d of graph.dimensions) add(d.id, d.title, graph.ok ? d.score : null, d.debt + " 条边");
  add("structure", "模块体积、重复度与规范", audits.structure.score, audits.monoliths + " 个超限文件");
  add("design", "控件与设计规范", audits.sources > 0 ? audits.design.score : null, audits.sources + " 个源文件");
  for (const check of audits.hygiene) if (!check.ok) blockers.push(check.id);
  const { issues, metrics, samples } = evaluateRuns(side.perf);
  blockers.push(...issues);
  const inventory = Object.fromEntries([50, 95, 99, 100].map(p => ["p" + p, percentile(samples, p)]));
  inventory.count = samples.length;
  // A real successful roundtrip is the functional condition. Report latency
  // separately: there is no approved absolute SLO for this route yet.
  add("inventory", "设备列表 HTTP 正确回读", samples.length === ROUNDS * READS ? 100 : null,
    samples.length + " 次 · P95 " + inventory.p95 + " ms");
  for (const scenario of slots.performance.slice(3)) {
    const readings = metrics.filter(m => m.scenario === scenario);
    const hits = readings.filter(m => m.ok).length;
    add(scenario, scenario, readings.length && readings.every(m => m.median !== null) ?
      binary(hits === readings.length) : null, hits + "/" + readings.length + " 预算");
  }
  const result = aggregate(rows);
  if (result.malformed) blockers.push("incomplete: " + result.missing.join(", "));
  return { ...result, blockers, metrics, inventory, runtime: m, phases: side.phases };
}

function caseLedger(side) {
  const cases = new Map();
  const suites = side.probe.report.scenarios.flatMap(s => s.checks)
    .filter(c => c.id !== "s6-chromium-hostd-runtime-probe");
  for (const file of [...Object.values(side.groups).flat(), ...suites]) {
    for (const c of file.cases ?? []) {
      const key = file.file + " :: " + c.name;
      if (!cases.has(key) || c.status !== "passed") cases.set(key, c.status);
    }
  }
  return cases;
}

// Product release target, not a point bonus. Keep raw measurements and existing
// thresholds immutable; a gain elsewhere cannot offset a lower scoring slot.
export const RELEASE_FAMILY_FLOOR = 95;
export function releaseTargets(before, after) {
  const reasons = [];
  if (before.malformed || after.malformed) reasons.push("评分证据不完整");
  for (const [family, ids] of Object.entries(slots)) {
    const score = after.families[family], base = before.families[family];
    if (!valid(score) || score < RELEASE_FAMILY_FLOOR) reasons.push(family + " 未达到 " + RELEASE_FAMILY_FLOOR + " 分");
    if (valid(base) && score < base) reasons.push(family + " 分组退步");
    for (const id of ids) {
      const a = before.dimensions.find(d => d.id === id);
      const b = after.dimensions.find(d => d.id === id);
      if (a?.measured && b?.measured && b.score < a.score) {
        reasons.push(id + " 单项退步 " + a.score + " → " + b.score);
      }
    }
  }
  return reasons;
}

export function compare(pair) {
  const before = score(pair.before), after = score(pair.after);
  const a = caseLedger(pair.before), b = caseLedger(pair.after);
  const unmeasured = new Set(Object.values(pair.after.groups).flat().filter(f => !f.complete).map(f => f.file));
  const missing = [...a.keys()].filter(k => !b.has(k));
  const removed = missing.filter(k => !unmeasured.has(k.split(" :: ", 1)[0]));
  const unobserved = missing.filter(k => unmeasured.has(k.split(" :: ", 1)[0]));
  const failures = [...b.keys()].filter(k => b.get(k) !== "passed");
  const newlyFailing = failures.filter(k => a.get(k) === "passed");
  const recovered = [...a.keys()].filter(k => a.get(k) === "failed" && b.get(k) === "passed");
  const blockers = [...after.blockers, ...pair.meta.policy.violations, ...releaseTargets(before, after)];
  if (newlyFailing.length) blockers.push("newly failing: " + newlyFailing.length);
  if (unmeasured.size) blockers.push("incomplete regression files: " + unmeasured.size);
  if (removed.length) blockers.push("missing cases: " + removed.length);
  if (before.malformed) blockers.push("baseline incomplete");
  if (pair.after.probe.audits.design.score < pair.before.probe.audits.design.score) blockers.push("design regression");
  if (pair.after.probe.audits.excessLines > pair.before.probe.audits.excessLines) blockers.push("module growth");
  for (const d of pair.after.probe.graph.dimensions) {
    const prev = pair.before.probe.graph.dimensions.find(x => x.id === d.id);
    if (!prev || d.debt > prev.debt) blockers.push("structural regression: " + d.id);
  }
  const previousGraph = pair.before.probe.graph, nextGraph = pair.after.probe.graph;
  if (!previousGraph.ok || !nextGraph.ok) blockers.push("incomplete dependency graph");
  else for (const change of compareEdges(previousGraph, nextGraph)) {
    for (const edge of change.added) blockers.push("new " + change.id + ": " + edge);
  }
  if (pair.meta.dirty) blockers.push("uncommitted inputs");
  return {
    schema: "quality/v1", before, after, delta: round2(after.score - before.score),
    blockers, ok: blockers.length === 0, failures, removed, unobserved, unmeasuredFiles: [...unmeasured], newlyFailing, recovered,
  };
}
