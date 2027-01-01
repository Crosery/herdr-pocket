import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileUsesBrowserTestRuntime } from "../../scripts/verify/run-desktop-ci-shard.mjs";
import { buildWorkspaceTestEnv } from "../../scripts/verify/lib.mjs";
import { finishRegression, runRegressionBatch } from "../../scripts/verify/quality/regressions.mjs";
import { renderRegressionFailures } from "../../scripts/verify/quality/report.mjs";

test("a real worker reports the failure category, not arbitrary assertion data, and the report escapes its title", t => {
  const dir = mkdtempSync(join(tmpdir(), "quality-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = "assertion.test.mjs";
  writeFileSync(join(dir, file), [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'test("<untrusted>", () => assert.fail("sensitive fixture value"));',
  ].join("\n"));
  const reporter = new URL("../../scripts/verify/quality/suite-reporter.mjs", import.meta.url);
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=" + reporter.href, file],
    { cwd: dir, env: buildWorkspaceTestEnv(), encoding: "utf8" });
  assert.equal(run.status, 1);
  const evidence = finishRegression({ file, exitCode: run.status }, run.stdout);
  assert.equal(evidence.ok, false);
  assert.equal(evidence.complete, true);
  assert.equal(evidence.cases[0].failure, "assertion");
  assert.doesNotMatch(run.stdout, /sensitive fixture value/);
  const html = renderRegressionFailures({}, { groups: { bugs: [evidence] } });
  assert.match(html, /L3 断言失败 · &lt;untrusted&gt;/);
  assert.doesNotMatch(html, /<untrusted>|sensitive fixture value/);
});

test("process-level failure survives a truncated stream and overrides an apparently green child", () => {
  const file = "pending.test.ts";
  const counts = { tests: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, todo: 0 };
  const green = JSON.stringify({ cases: [{ name: "first", line: 1, status: "passed", durationMs: 0, file }],
    worker: counts, runner: counts, errors: [] });
  assert.equal(finishRegression({ file, exitCode: 0 }, green).ok, true);
  for (const stdout of ["", "{", green]) {
    const result = finishRegression({ file, exitCode: 0 }, stdout, "timeout");
    assert.equal(result.error, "timeout");
    assert.equal(result.complete, false);
    assert.equal(result.ok, false);
    assert.match(renderRegressionFailures({}, { groups: { bugs: [result] } }), /超时/);
  }
});

test("browser probes are exclusive, but even failed files keep their original manifest positions", async () => {
  const files = ["browser-light", "unit-left", "browser-dark", "unit-right"];
  const exclusive = (name: string) => name.startsWith("browser-");
  const running = new Set<string>();
  const runs = await runRegressionBatch(files, async (file: string) => {
    assert.ok(!running.has(file));
    running.add(file);
    if ([...running].some(exclusive)) assert.equal(running.size, 1);
    await new Promise<void>(resolve => setImmediate(resolve));
    running.delete(file);
    return { file, ok: file !== "browser-light" };
  }, exclusive);
  assert.deepEqual(runs.map((r: { file: string }) => r.file), files);
  assert.equal(runs[0].ok, false);
});

test("exclusive browser detection follows side effects and directory helpers, but not out-of-scope imports", t => {
  const root = mkdtempSync(join(tmpdir(), "quality-browser-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scope = join(root, "suite");
  const helper = join(scope, "helper");
  mkdirSync(helper, { recursive: true });
  writeFileSync(join(helper, "index.ts"), "export const run = () => withQaBrowser();");
  writeFileSync(join(scope, "first.ts"), "export const check = () => true;");
  writeFileSync(join(scope, "test.ts"), 'import "./first"; import "./helper";');
  writeFileSync(join(root, "outside.ts"), "launchBrowser();");
  writeFileSync(join(scope, "plain.ts"), 'import "../outside"; import "./first";');
  const cache = new Map();
  assert.equal(fileUsesBrowserTestRuntime(join(scope, "test.ts"), scope, cache), true);
  assert.equal(fileUsesBrowserTestRuntime(join(scope, "plain.ts"), scope, cache), false);
});
