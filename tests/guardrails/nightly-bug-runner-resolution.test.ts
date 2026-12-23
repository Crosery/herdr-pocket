/**
 * Permanent Guardrail Test (`v0.3.46-beta.11` / Issue #110 #11):
 * Verifies Nightly / PR bug regression runners resolve workspace dependencies
 * (`ws`, `react`, `typescript`, `@herdr-pocket/protocol`, desktop `_loader.mjs`)
 * consistently under strict pnpm workspace layouts.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import {
  REPO_ROOT,
  WORKSPACE_RESOLVE_HOOK_IMPORT,
  WORKSPACE_RESOLVE_HOOK_PATH,
  buildBugTestNodeArgs,
  buildWorkspaceNodePath,
  collectBugLedger,
  toNodeImportSpecifier,
  toPosixPath,
} from "../../scripts/verify/lib.mjs";
import { buildNightlySteps } from "../../scripts/verify/nightly.mjs";
import { runBugRegressionSuite } from "../../scripts/verify/pr.mjs";

describe("Guardrail: Nightly & PR Bug Regression Workspace Module Resolution (Issue #110 #11)", () => {
  test("buildBugTestNodeArgs wires file:// workspace-resolve-hook + desktop/mobile loaders cleanly across OSes", () => {
    assert.ok(
      WORKSPACE_RESOLVE_HOOK_IMPORT.startsWith("file://"),
      `WORKSPACE_RESOLVE_HOOK_IMPORT must be a file:// URL for Windows ESM compatibility, got: ${WORKSPACE_RESOLVE_HOOK_IMPORT}`,
    );
    assert.ok(
      toNodeImportSpecifier("D:\\work\\repo\\scripts\\verify\\workspace-resolve-hook.mjs").startsWith("file:///D:/"),
      "Windows drive-letter paths must convert to file:// URLs",
    );

    const hostdArgs = buildBugTestNodeArgs({
      file: "tests/bugs/hostd-redteam-v0288-bugs.test.ts",
      loader: null,
    });
    assert.deepEqual(hostdArgs, [
      "--import",
      WORKSPACE_RESOLVE_HOOK_IMPORT,
      "--test",
      "tests/bugs/hostd-redteam-v0288-bugs.test.ts",
    ]);

    const explicitAbsArgs = buildBugTestNodeArgs(
      { file: "tests/bugs/hostd-redteam-v0288-bugs.test.ts", loader: null },
      { hookPath: WORKSPACE_RESOLVE_HOOK_PATH },
    );
    assert.equal(explicitAbsArgs[0], "--import");
    assert.ok(explicitAbsArgs[1]!.startsWith("file://"), "Absolute hookPath must serialize as file:// URL");

    const desktopArgs = buildBugTestNodeArgs({
      file: "tests/bugs/desktop-bugs.test.ts",
      loader: "./apps/desktop/test/_loader.mjs",
    });
    assert.equal(desktopArgs[0], "--import");
    assert.equal(desktopArgs[1], WORKSPACE_RESOLVE_HOOK_IMPORT);
    assert.equal(desktopArgs[2], "--import");
    assert.ok(
      desktopArgs[3]!.startsWith("file://") && desktopArgs[3]!.endsWith("/apps/desktop/test/_loader.mjs"),
      `Desktop loader must be a file:// URL, got: ${desktopArgs[3]}`,
    );
    assert.deepEqual(desktopArgs.slice(4), ["--test", "tests/bugs/desktop-bugs.test.ts"]);

    const mobileArgs = buildBugTestNodeArgs({
      file: "tests/bugs/mobile-bugs.test.ts",
      loader: null,
    });
    assert.deepEqual(mobileArgs, [
      "--import",
      WORKSPACE_RESOLVE_HOOK_IMPORT,
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "--test",
      "tests/bugs/mobile-bugs.test.ts",
    ]);

    const nodePath = buildWorkspaceNodePath("");
    const parts = nodePath.split(delimiter).map((p) => toPosixPath(p));
    assert.ok(
      parts.some((p) => p.endsWith("/apps/hostd/node_modules")),
      `Expected apps/hostd/node_modules in NODE_PATH, got: ${nodePath}`,
    );
    assert.ok(
      parts.some((p) => p.endsWith("/apps/relay/node_modules")),
      `Expected apps/relay/node_modules in NODE_PATH, got: ${nodePath}`,
    );
  });

  test("nightly --bugs-only step and representative hostd/relay/desktop bug suites pass via runBugRegressionSuite", async () => {
    const nightlySteps = buildNightlySteps({ bugsOnly: true });
    assert.equal(nightlySteps.length, 1);
    assert.equal(nightlySteps[0]!.id, "tests:bugs");

    const fullLedger = collectBugLedger();
    const hasDesktopDeps = existsSync(join(REPO_ROOT, "apps/desktop/node_modules"));
    assert.ok(
      fullLedger.entries.some(
        (e) =>
          e.file === "tests/bugs/desktop-v0313-dark-mode-and-zero-flash-switch-bugs.test.ts" &&
          e.loader === "./apps/desktop/test/_loader.mjs",
      ),
      "Expected representative desktop bug suite with desktop loader in ledger",
    );
    const targetFiles = new Set([
      "tests/bugs/hostd-redteam-v0288-bugs.test.ts",
      "tests/bugs/relay-hostd-bugs.test.ts",
      ...(hasDesktopDeps ? ["tests/bugs/desktop-v0313-dark-mode-and-zero-flash-switch-bugs.test.ts"] : []),
    ]);
    const subsetEntries = fullLedger.entries.filter((e) => targetFiles.has(e.file));
    assert.equal(subsetEntries.length, targetFiles.size, "Expected all representative bug suites in ledger");

    const res = await runBugRegressionSuite({
      json: true,
      ledger: {
        ...fullLedger,
        entries: subsetEntries,
        testFiles: subsetEntries.map((e) => e.file),
      },
    });
    assert.equal(res.ok, true, `Representative bug suites failed: ${JSON.stringify(res.details.runs, null, 2)}`);
    assert.equal(res.details.passedFiles, targetFiles.size);
    assert.equal(res.details.failedFiles, 0);
  });
});
