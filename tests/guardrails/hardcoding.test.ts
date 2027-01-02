import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { auditHardcoding, inspectHardcoding, isHardcodingSource } from "../../scripts/verify/hardcoding.mjs";

const cli = resolve(import.meta.dirname, "../../scripts/verify/hardcoding.mjs");
const sentinel = "do-not-print-fixture";
const userFile = ["", "Users", sentinel, "data"].join("/");
const admin = "apps/admin/src/index.tsx";
const tests = "tests/contracts/fixture.test.ts";
const magic = "@typescript-eslint/no-magic-numbers";
// The negative cases deliberately inline one second and HTTP's standard port.
const timer = "setTimeout(refresh, 1000);";
const fixed = "server.listen(80);";
const ephemeral = "server.listen(0);";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pocket-hardcoding-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull,
  };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  git("init", "-q");
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const snapshot = () => {
    git("add", "-A");
    const tree = git("write-tree");
    const commit = git("-c", "user.name=QA", "-c", "user.email=qa@pocket.example.com", "commit-tree", tree, "-m", "fixture");
    git("update-ref", "HEAD", commit);
    return commit;
  };
  const run = (...args: string[]) => {
    const result = spawnSync(process.execPath, [cli, "--json", ...args], { cwd: root, encoding: "utf8", env });
    assert.equal(result.stderr.includes(sentinel) || result.stdout.includes(sentinel), false);
    return { status: result.status, report: JSON.parse(result.stdout) };
  };
  return { root, write, snapshot, run, git };
}

test("whole repository includes admin, scripts, fixtures and non-workspace apps, excluding artifacts", (t) => {
  const { root, write, snapshot } = fixture(t);
  const paths = [admin, tests, "scripts/verify/probe.mjs", "apps/mobile/index.js", "packages/shared/index.cts"];
  for (const file of paths) write(file, timer);
  for (const file of ["apps/relay/src/admin/dist/asset.js", "dist/trace.js", "apps/site/generated/shell.js", "out.min.js"]) {
    assert.equal(isHardcodingSource(file), false);
    write(file, "invalid :::");
  }
  snapshot();
  const result = auditHardcoding({ root, full: true });
  assert.equal(result.files, paths.length);
  assert.equal(result.ok, true);
  assert.equal(result.rules["literal-delay"].after, paths.length);
  assert.equal(result.rules[magic].after, paths.length);
  assert.equal(result.rules[magic].blocking, false);
  assert.equal(auditHardcoding({ root }).files, 0);
});

test("literal timer and path patterns are AST findings, not source-text matches or inline suppressions", () => {
  const cases = [
    "setInterval(refresh, 1000)", "await timers.setTimeout(1000)", "await page.waitForTimeout(1000)",
    "AbortSignal.timeout(1000)", "await sleep(1000)", "await delay(60 * 1000)",
  ];
  const windows = ["C:", "Users", sentinel, "data"].join("\\");
  const src = [
    "// eslint-disable-next-line no-restricted-syntax",
    ...cases,
    "const file = " + JSON.stringify(windows),
    "const prefix = " + JSON.stringify(userFile),
    "const message = " + JSON.stringify(timer),
    "setTimeout(refresh, 0)", "await delay(REQUEST_TIMEOUT_MS)",
  ].join(";\n");
  const hits = inspectHardcoding(admin, src);
  assert.equal(hits.filter((h: {rule: string}) => h.rule === "literal-delay").length, cases.length);
  assert.equal(hits.filter((h: {rule: string}) => h.rule === "machine-path").length, 2);
  assert.equal(hits.some((h: {rule: string}) => h.rule === "inline-disable"), true);
  assert.equal(JSON.stringify(hits).includes(sentinel), false);
});

test("a constant's name is not a waiver, but design/protocol numbers are an inventory, not automatic failures", (t) => {
  const { root, write, snapshot } = fixture(t);
  write(admin, "export const item = <span />;");
  snapshot();
  write(admin, "export const item = <span style={{ minHeight: 44 }} />;");
  write(tests, ephemeral + " expect(response.status).toBe(200);");
  const report = auditHardcoding({ root });
  assert.equal(report.ok, true);
  assert.ok(report.rules[magic].added > 0);
  assert.equal(report.rules["fixed-test-port"].added, 0);
});

test("moving debt across files or scopes, changing a value and duplicating a hit cannot offset each other", (t) => {
  const { root, write, snapshot } = fixture(t);
  const repeat = "function repeat() { " + timer + " }";
  write(admin, ["function old() { " + timer + " }", repeat, "function changed() { " + timer + " }"].join("\n"));
  write(tests, fixed);
  const base = snapshot();
  write(admin, ["// line shift", repeat, "function old() { " + timer + " }", "function changed() { " + timer + " }"].join("\n"));
  assert.equal(auditHardcoding({ root, base }).ok, true);
  write(admin, [
    "function moved() { " + timer + " }",
    "function repeat() { " + timer + timer + " }",
    "function changed() { setTimeout(refresh, 60_000); }",
  ].join("\n"));
  write(tests, ephemeral);
  write("scripts/test.mjs", fixed);
  const result = auditHardcoding({ root, base });
  assert.equal(result.ok, false);
  assert.equal(result.rules["literal-delay"].added, 3);
  assert.equal(result.rules["literal-delay"].removed, 2);
  assert.equal(result.rules["fixed-test-port"].added, 1);
  assert.equal(result.rules["fixed-test-port"].removed, 1);
});

test("CLI compares the requested revision, staged and untracked sources and emits redacted JSON", (t) => {
  const { write, snapshot, run, git } = fixture(t);
  write(tests, ephemeral);
  const base = snapshot();
  write(tests, fixed);
  snapshot();
  write("scripts/local.js", "const machine = " + JSON.stringify(userFile) + ";");
  git("add", "scripts/local.js");
  write(admin, "/* eslint-disable */ " + timer);
  const { status, report } = run("--base", base);
  assert.equal(status, 1);
  assert.equal(report.untracked, 1);
  assert.equal(report.files, 3);
  assert.deepEqual(report.violations.map((v: {rule: string}) => v.rule).sort(),
    ["fixed-test-port", "inline-disable", "literal-delay", "machine-path"]);
});

test("missing Git baseline, invalid source and unreadable link are errors, never empty passes", (t) => {
  const { root, write, snapshot, run } = fixture(t);
  write(tests, ephemeral);
  snapshot();
  assert.equal(run("--base", "absent-" + sentinel).status, 2);
  write(admin, "const " + sentinel + " :::");
  const result = run("--full");
  assert.equal(result.status, 2);
  assert.equal(result.report.error.file, admin);
  if (process.platform !== "win32") {
    rmSync(join(root, admin));
    symlinkSync(join(root, tests), join(root, admin));
    assert.throws(() => auditHardcoding({ root }), /unreadable-source/);
  }
});

test("fixed loopback addresses and literal bind constants are not confused with ephemeral ports or API routes", () => {
  const fixtureSource = [
    "const port = 80; server.listen(port)",
    "server.listen({ port: 80 })",
    "server.listen({ port: 0 })",
    "const ephemeral = 0; listener.listen(ephemeral)",
    "const endpoint = " + JSON.stringify(["http://localhost", "80"].join(":")),
    "const route = '/api/users/fixture'",
    "const docs = " + JSON.stringify(["https://pocket.example.com", "home", "start"].join("/")),
  ].join(";\n");
  assert.deepEqual(inspectHardcoding(tests, fixtureSource)
    .filter((h: { rule: string }) => h.rule !== magic)
    .map((h: { rule: string }) => h.rule), ["fixed-test-port", "fixed-test-port", "fixed-test-port"]);
  assert.deepEqual(inspectHardcoding(admin, fixtureSource).filter((h: { rule: string }) => h.rule !== magic), []);
});

test("changing which branch runs a previous delay cannot reuse its fingerprint", () => {
  const key = (condition: string) => inspectHardcoding(admin, "if (" + condition + ") " + timer)
    .find((h: { rule: string }) => h.rule === "literal-delay").fingerprint;
  assert.notEqual(key("isReady"), key("isWaiting"));
});
