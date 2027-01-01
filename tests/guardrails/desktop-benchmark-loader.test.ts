import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { REPO_ROOT } from "../../scripts/verify/lib.mjs";
import { runScenarioSuiteCheck } from "../../scripts/verify/benchmarkProbes.mjs";

test("desktop benchmark resolves extensionless TS imports in the measured checkout, without accepting missing code", (t) => {
  const checkout = mkdtempSync(join(tmpdir(), "desktop-probe-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const dir = join(checkout, "apps/desktop/test");
  mkdirSync(dir, { recursive: true });
  copyFileSync(join(REPO_ROOT, "apps/desktop/test/_loader.mjs"), join(dir, "_loader.mjs"));
  const check = { id: "desktop-loader", mode: "test", file: "apps/desktop/test/viewport.test.ts", minimumCases: 1 };
  writeFileSync(join(checkout, check.file), `
    import { test } from "node:test";
    import assert from "node:assert/strict";
    import { currentView } from "./viewport";
    test("the active pane is visible", () => assert.ok(currentView.visible));
  `);
  const module = join(dir, "viewport.ts");
  writeFileSync(module, "export const currentView = { visible: true };");
  const loaded = runScenarioSuiteCheck(checkout, check);
  assert.ok(loaded.ok, loaded.errorSummary);
  assert.deepEqual(loaded.cases.map(c => c.name), ["the active pane is visible"]);
  writeFileSync(module, "export const currentView = { visible: false };");
  assert.equal(runScenarioSuiteCheck(checkout, check).ok, false, "must not reuse a previous result");
  rmSync(module);
  assert.equal(runScenarioSuiteCheck(checkout, check).ok, false, "missing dependencies must still fail");
});
