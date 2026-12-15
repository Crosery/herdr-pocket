import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { seeded } from "../_seed.ts";
import { FORBIDDEN_BRAND_PATTERNS, scanBrandHygiene } from "../../scripts/verify/brand-hygiene-watchdog.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (name: string) => readFileSync(join(root, name), "utf8");
const ui = "scripts/verify/ui-qa-clickthrough.mjs";
const mutation = "scripts/verify/mutation-gate.mjs";

// Keep the documented prompt authoritative when its filename changes.
test("the release agreement links a complete real-browser acceptance prompt and blocking checks", () => {
  const agreement = read("AGENTS.md");
  const promptPath = ["docs/qa/agent-ui-ux-qa-prompt.md", "docs/qa/AGENT-UI-UX-ACCEPTANCE-PROMPT.md"]
    .find(name => agreement.includes(name));
  assert.ok(promptPath, "missing UI/UX prompt in AGENTS.md");
  const prompt = read(promptPath);
  const verification = read("docs/testing-and-verification.md");
  for (const token of ["elementFromPoint", "brand-hygiene-watchdog.mjs", "mutation"]) {
    assert.match(agreement, new RegExp(token, "i"));
  }
  for (const token of ["getBoundingClientRect", "elementFromPoint", "console.error", "pageerror", "100%", "实机截图"]) {
    assert.ok(prompt.includes(token), `incomplete acceptance prompt: ${token}`);
  }
  for (const token of ["verify:guard", "verify:hygiene", "tests/guardrails/", "mutation"]) {
    assert.ok(verification.includes(token), `missing verification section: ${token}`);
  }
  assert.match(read("scripts/verify/hygiene.mjs"), /scanBrandHygiene\(\)/);
});

test("brand sentinel detects a forbidden UI label with the actual watchdog", () => {
  // Derive positive controls from Unicode codepoints without placing literal external names in fixtures.
  const rule = FORBIDDEN_BRAND_PATTERNS.find(r => r.id === "external_name");
  assert.ok(rule);
  const sample = String.fromCharCode(0x4f, 0x72, 0x63, 0x61);
  const retired = "\u8fde\u63a5\u5668";
  const base = join(root, "dist");
  mkdirSync(base, { recursive: true });
  const temp = mkdtempSync(join(base, "brand-test-"));
  try {
    const src = join(temp, "apps/desktop/src");
    mkdirSync(src, { recursive: true });
    const file = join(src, "label.tsx");
    writeFileSync(file, '<span>正常标题</span>');
    assert.deepEqual(scanBrandHygiene(temp), { scannedFiles: 1, findings: [] });
    writeFileSync(file, `<span>${sample}</span>`);
    assert.deepEqual(scanBrandHygiene(temp).findings.map(f => [f.ruleId, f.line]), [[rule.id, 1]]);
    writeFileSync(file, `<span>${retired}</span>`);
    assert.deepEqual(scanBrandHygiene(temp).findings.map(f => [f.ruleId, f.line]), [["retired_client_copy", 1]]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("live product files and the complete QA harness stay free of forbidden branding", () => {
  const { scannedFiles, findings } = scanBrandHygiene();
  assert.ok(scannedFiles > 0);
  assert.deepEqual(findings.map(f => `${f.file}:${f.line}`), []);
  for (const name of [ui, mutation, "tests/guardrails/brand-and-ui-qa-gates.test.ts", "docs/testing-and-verification.md"]) {
    const source = read(name);
    for (const rule of FORBIDDEN_BRAND_PATTERNS) {
      if (rule.releaseNotesRegex) assert.doesNotMatch(source, rule.releaseNotesRegex, name);
    }
  }
});

test("the UI gate loads without opening a browser and requires real clicks, diagnostics and screenshots", async () => {
  const { viewports, themes } = await import("../../scripts/verify/ui-qa-clickthrough.mjs");
  assert.deepEqual(viewports, [[1440, 900], [1280, 800], [1024, 768]]);
  assert.deepEqual(themes, ["light", "dark"]);
  const source = read(ui);
  for (const feature of ["Input.dispatchMouseEvent", "mousePressed", "mouseReleased", "elementFromPoint",
    "getBoundingClientRect", "Page.captureScreenshot", "screenshots-dir", "Runtime.exceptionThrown",
    "Runtime.consoleAPICalled", "MutationObserver", "data-preset", "assistant-inline-config", "demo://pocket"]) {
    assert.ok(source.includes(feature), `missing real browser check: ${feature}`);
  }
  assert.doesNotMatch(source, /\.click\(\)/);
});

test("1,024 seeded topbar layouts reject even fractional overlap, clipping, obstruction and drift", async () => {
  const { auditGeometry } = await import("../../scripts/verify/ui-qa-clickthrough.mjs");
  const pick = seeded(0x0332);
  for (let i = 0; i < 1_024; i++) {
    const width = 640 + pick(1_600);
    const left = pick(280);
    const bar = { left, top: 0, right: left + width, bottom: 44 };
    const button = (name: string, x: number) => ({ name, left: x, right: x + 24, top: 8, bottom: 32, hit: true });
    const center = button("center", left + width / 2 - 12);
    const a = button("first", left + width - 48);
    const b = button("second", a.right);
    const check = (delta = 0, last = b, offset = 0) => auditGeometry({
      width: bar.right, height: 768, bar, center: button("center", center.left + offset),
      items: [button("left", left), button("center", center.left + offset), button("first", a.left + delta), last],
    });
    const fraction = (1 + pick(255)) / 256;
    assert.equal(check(0, b, 4).offset, 4);
    assert.throws(() => check(fraction), /overlap/);
    assert.throws(() => check(0, { ...b, right: b.right + fraction }), /clip/);
    assert.throws(() => check(0, { ...b, hit: false }), /obstruct/);
    assert.throws(() => check(0, b, -(4 + fraction)), /center/);
  }
});

test("the mutation gate distinguishes targeted assertion failures from broken infrastructure", async () => {
  const { classifyRun } = await import("../../scripts/verify/mutation-gate.mjs");
  const assertion = { name: "target", result: "assertion" };
  assert.equal(classifyRun(1, [assertion], /target/), "killed");
  assert.equal(classifyRun(0, [{ name: "target", result: "pass" }], /target/), "passed");
  for (const [status, events] of [[1, []], [0, []], [null, [assertion]], [1, [{ ...assertion, name: "other" }]],
    [1, [assertion, { name: "load", result: "error" }]], [0, [{ ...assertion, result: "skip" }]],
    [1, [assertion, { ...assertion, name: "unrelated" }]]]) {
    assert.equal(classifyRun(status, events, /target/), "invalid");
  }
});
