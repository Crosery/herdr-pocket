import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { aggregate, evaluateRuns, compare } from "../../scripts/verify/quality/score.mjs";
import { ROUNDS, previousRelease } from "../../scripts/verify/quality/lab.mjs";
import { inspectPolicy, promotedTests } from "../../scripts/verify/quality/policy.mjs";
import { readEvents, regressionPlan } from "../../scripts/verify/quality/regressions.mjs";
import { collectBugLedger, REPO_ROOT } from "../../scripts/verify/lib.mjs";
import { limits } from "../../scripts/verify/perf-proof.mjs";

test("every scoring slot, removed, renamed, repeated or malformed, fails closed with no dilution", () => {
  const slots = aggregate([]).dimensions.map(({ id }) => ({ id, score: 100 }));
  assert.equal(aggregate(slots).score, 100);
  for (const d of slots) {
    const rest = slots.filter(s => s !== d);
    const omitted = aggregate(rest);
    assert.ok(omitted.score < 100);
    assert.deepEqual(omitted.missing, [d.id]);
    for (const mutation of [[], [d, d], [{ ...d, id: "unregistered" }], [{ ...d, score: Infinity }],
      [{ ...d, score: "100" }], [{ ...d, score: -1 }]]) {
      const result = aggregate([...rest, ...mutation]);
      assert.equal(result.score, omitted.score);
      assert.equal(result.malformed, true);
    }
  }
});

test("the same worker must finish tests, not just print results or return a file-level pass", () => {
  const worker = { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 };
  const sample = { name: "inventory", status: "passed", durationMs: 0, line: 1 };
  const record = { runner: worker, worker, cases: [sample], errors: [] };
  assert.ok(readEvents(JSON.stringify(record), 0).ok);
  assert.equal(readEvents(JSON.stringify(record), 0, "tests/e2e/source.test.ts").ok, false);
  assert.ok(!readEvents(JSON.stringify(record), 1).ok);
  for (const mutation of [{ worker: null }, { cases: [] }, { cases: [sample, sample] },
    { errors: ["skipped suite"] }, { worker: { ...worker, todo: 1 } }, { runner: { ...worker, skipped: 1 } }]) {
    assert.equal(readEvents(JSON.stringify({ ...record, ...mutation }), 0).ok, false);
  }
});

test("a passing flag, incomplete run or best-of subset cannot hide a bad performance round", () => {
  const scenarios = Object.entries(Object.assign({}, ...Object.values(limits))).map(([id, columns]) => ({
    id, metrics: Object.entries(columns).map(([metric, value]) => {
      const budget = String(value);
      const [, limit, unit] = budget.match(/([\d.]+) *(\w+)$/)!;
      return { metric, budget, pass: true, measured: Number(limit), unit };
    }),
  }));
  const run = { scenarios, processExit: 0, mode: "strict-gate", ok: true, allBudgetsPass: true, gaps: [],
    testSummary: { tests: scenarios.length, pass: scenarios.length, fail: 0, skipped: 0 } };
  const rounds = Array.from({ length: ROUNDS }, () => structuredClone(run));
  assert.equal(evaluateRuns(rounds).metrics.every(m => m.ok), true);
  const terminated = structuredClone(rounds);
  terminated[0].processExit = 1;
  assert.ok(evaluateRuns(terminated).metrics.every(m => !m.ok && m.median === null));
  const reading = rounds.at(-1)!.scenarios[0].metrics[0];
  reading.measured += 1;
  const first = evaluateRuns(rounds).metrics[0];
  assert.equal(first.ok, false);
  assert.equal(first.median, scenarios[0].metrics[0].measured);
  assert.ok(evaluateRuns(rounds.slice(1)).issues.length);
  assert.ok(evaluateRuns(rounds).issues.some(i => i.endsWith("/inventory")));
});

test("the paired run discovers the historical ledger and runs its performance file in the separate strict phase", () => {
  const plan = regressionPlan();
  const ledger = collectBugLedger();
  assert.ok(ledger.testFiles.length > 0);
  for (const file of ledger.testFiles) assert.ok(plan.bugs.includes(file) || file === "tests/bugs/perf-latency-bugs.test.ts");
  assert.ok(plan.e2e.includes("tests/e2e/agent-completion-roundtrip.test.ts"));
  assert.ok(plan.roundtrips.includes("scripts/verify/bench-v0346b19-room-live.mjs"));
  const release = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
  assert.match(release, /\n  gate:\n +name: Core CI release gate\n +needs: \[meta, quality\]/);
});

test("prior tag excludes the current tag; an inherited policy catches renames, edits and missing regressions", t => {
  const root = mkdtempSync(join(tmpdir(), "quality-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path: string, value: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), value);
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@pocket.example.com");
  put("package.json", JSON.stringify({ scripts: { "verify:benchmark": "node scripts/verify/run-benchmarks.mjs" } }));
  const policy = "scripts/verify/quality/policy.mjs", previousTest = "tests/e2e/previous.test.ts";
  put(policy, "export const policy = true;");
  put(previousTest, "import 'node:test';");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "release fixture");
  const baseline = git("rev-parse", "HEAD");
  git("tag", "v1.0.0");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "candidate fixture", "--allow-empty");
  git("tag", "v1.0.1");
  assert.equal(previousRelease(root).commit, baseline);
  put("apps/relay/src/inventory.ts", "export const name = 'inventory';");
  assert.equal(inspectPolicy(root, baseline).ok, false);
  put("apps/relay/test/inventory.test.ts", "import 'node:test';");
  assert.equal(inspectPolicy(root, baseline).ok, true);
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "new regression");
  const inventory = "apps/relay/test/inventory.test.ts";
  assert.deepEqual(promotedTests(root), [inventory]);
  const prior = git("rev-parse", "HEAD");
  put(inventory, "import test from 'node:test'; test('revision', () => {});");
  const edited = inspectPolicy(root, prior);
  assert.deepEqual(edited.revisedTests, [inventory]);
  assert.ok(edited.violations.includes(inventory));
  assert.ok(!edited.additions.includes(inventory));
  assert.equal(regressionPlan(edited.revisedTests).critical.filter(f => f === inventory).length, 1);
  renameSync(join(root, previousTest), join(root, "tests/e2e/new.test.ts"));
  put(policy, "export const policy = false;");
  const result = inspectPolicy(root, baseline);
  assert.ok(result.violations.includes(previousTest));
  assert.ok(result.violations.includes(policy));
});

test("a scenario-only case lost on replay, a slower interaction and a design drop each block release", () => {
  const check = { file: "tests/e2e/journey.test.ts", cases: [{ name: "return", status: "passed" }] };
  const before = {
    probe: {
      report: { scenarios: [{ id: "S1", ok: true, checks: [check] }], composite: {} },
      graph: { ok: true, dimensions: [] },
      journey: { cells: [], interactionP95Ms: 1 },
      audits: { design: { score: 100 }, structure: { score: 100 }, hygiene: [], sources: 1 },
    },
    perf: [], groups: {},
  };
  const after = structuredClone(before);
  after.probe.report.scenarios[0].checks[0].cases[0].name = "different";
  after.probe.audits.design.score = 0;
  after.probe.journey.interactionP95Ms = Number.MAX_SAFE_INTEGER;
  const result = compare({ before, after, meta: { policy: { violations: [] } } });
  assert.deepEqual(result.removed, [check.file + " :: return"]);
  const timeout = compare({ before, after: { ...after, groups: { e2e: [
    { file: check.file, cases: [], ok: false, complete: false, error: "timeout" },
  ] } }, meta: { policy: { violations: [] } } });
  assert.deepEqual(timeout.removed, []);
  assert.deepEqual(timeout.unobserved, result.removed);
  assert.deepEqual(timeout.unmeasuredFiles, [check.file]);
  assert.ok(!timeout.ok);
  for (const blocker of ["interaction floor", "design regression", "missing cases: 1"]) {
    assert.ok(result.blockers.includes(blocker), blocker);
  }
});
