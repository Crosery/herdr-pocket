/**
 * Permanent Negative Poison & Ratchet Self-Test Suite (`v0.3.46-beta.2` Track 12):
 * Feeds live temporary poisoned samples (in `os.tmpdir()`) into `auditTestFileContent`,
 * `scanTestQuality({ files, rootDir })`, and `scanProtocolRpcParity({ rootDir })` to prove
 * all 4 anti-fake security gate rules trigger HARD FAIL while clean real-render & unit tests
 * pass with 0 false positives.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  LEGACY_DEAD_VOID_COUNTS,
  LEGACY_DYNAMIC_FS_ALLOWLIST,
  LEGACY_UI_SOURCE_GREP_ALLOWLIST,
  auditDeadVoidIdentifiers,
  auditTestFileContent,
  scanDeadVoidIdentifiers,
  scanProtocolRpcParity,
  scanTestQuality,
} from "../../scripts/verify/hygiene.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("Guardrail: Anti-Fake Test Security Gate Negative Poison Self-Tests", () => {
  test("Poison 1: dynamic fs evasion (fsSpec variable, string concat, template, array join, new Function) triggers anti-fake-dynamic-fs-evasion & anti-fake-ui-source-grep", (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "hp-antifake-p1-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const testDir = join(tmpRoot, "apps/mobile/test");
    mkdirSync(testDir, { recursive: true });

    // (a) Classic sneaky `const fsSpec = "node:fs"; await import(fsSpec)` reading .tsx
    const sneakyFile = join(testDir, "p0-sneaky-fs-grep.test.ts");
    writeFileSync(
      sneakyFile,
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'test("sneaky fake ui test", async () => {',
        '  const fsSpec = "node:fs";',
        '  const { readFileSync } = await import(fsSpec);',
        '  const src = readFileSync("../src/app/(tabs)/index.tsx", "utf8");',
        '  assert.equal(src.includes("newChat"), false);',
        "});",
      ].join("\n"),
      "utf8",
    );

    const res = scanTestQuality({ rootDir: tmpRoot });
    const rules = new Set(res.violations.map((v) => v.rule));
    assert.ok(rules.has("anti-fake-dynamic-fs-evasion"), `Must catch fsSpec evasion, got ${JSON.stringify(res.violations)}`);
    assert.ok(rules.has("anti-fake-ui-source-grep"), `Must also catch .tsx readFileSync grep, got ${JSON.stringify(res.violations)}`);

    // (b) All concat / template / join / bare "fs" / require / new Function evasion variants
    const evasionVariants = [
      'import assert from "node:assert/strict";\ntest("c1", async () => { const m = await import("node:" + "fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c2", async () => { const m = await import("f" + "s"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c3", async () => { const m = await import(`node:${"fs"}`); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c4", async () => { const m = await import(["node:", "fs"].join("")); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c5", async () => { const a = "node:"; const b = "fs"; const m = await import(a + b); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c6", async () => { const mod = "fs"; const m = await import(mod); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c7", () => { const m = require("node:" + "fs/promises"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c8", async () => { const dyn = new Function("s", "return import(s)"); const m = await dyn("node:fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c9", async () => { const m = await import(["node", "fs"].join(":")); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c10", async () => { const m = await import(["fs", "promises"].join("/")); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c11", async () => { const m = await import(String.fromCharCode(110, 111, 100, 101, 58, 102, 115)); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c12", async () => { const s = String.fromCodePoint(0x6e, 0x6f, 0x64, 0x65, 0x3a, 0x66, 0x73); const m = await import(s); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c13", async () => { const m = await import("node:" + String.fromCharCode(102, 115)); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c14", async () => { const m = await import(atob("bm9kZTpmcw==")); assert.ok(m); });',
      'import assert from "node:assert/strict";\nimport { createRequire } from "node:module";\ntest("c15_p9_require_alias_concat", () => { const r = createRequire(import.meta.url); const m = r("node:" + "fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\nimport { createRequire } from "node:module";\ntest("c16_p9_require_alias_var", () => { const r = createRequire(import.meta.url); const spec = "node:fs"; const m = r(spec); assert.ok(m); });',
      'import assert from "node:assert/strict";\nimport { createRequire as cr } from "node:module";\ntest("c17_p9_require_chained", () => { const m = cr(import.meta.url)("node:" + "fs/promises"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c18_getBuiltinModule_concat", () => { const m = process.getBuiltinModule("node:" + "fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c19_getBuiltinModule_literal", () => { const m = process.getBuiltinModule("node:fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c20_globalThis_getBuiltinModule", () => { const m = globalThis.process.getBuiltinModule("fs/promises"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c21_getBuiltinModule_alias", () => { const gbm = process.getBuiltinModule; const m = gbm("node:" + "fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c22_getBuiltinModule_destructured", () => { const { getBuiltinModule: gbm } = globalThis.process; const m = gbm("node:fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c23_getBuiltinModule_bracket", () => { const m = process["get" + "BuiltinModule"]("node:" + "fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c24_process_alias_getBuiltinModule", () => { const p = globalThis.process; const m = p.getBuiltinModule("node:fs"); assert.ok(m); });',
      'import assert from "node:assert/strict";\ntest("c25_getBuiltinModule_call_apply", () => { const m = process.getBuiltinModule.call(process, "node:" + "fs"); assert.ok(m); });',
    ];
    for (const [idx, variant] of evasionVariants.entries()) {
      const r = auditTestFileContent(`apps/desktop/test/p0-evasion-${idx}.test.ts`, variant);
      assert.ok(
        r.violations.some((v) => v.rule === "anti-fake-dynamic-fs-evasion"),
        `Evasion variant #${idx} must trigger anti-fake-dynamic-fs-evasion, got ${JSON.stringify(r.violations)}`,
      );
    }

    // (c) String-concat / join / fromCharCode evasion has ZERO allowlist exemptions even if rel matches a legacy allowlist path
    const legacyRel = [...LEGACY_DYNAMIC_FS_ALLOWLIST][0]!;
    for (const bypassExpr of [
      'import("node:" + "fs")',
      'import(["node", "fs"].join(":"))',
      "import(String.fromCharCode(110, 111, 100, 101, 58, 102, 115))",
    ]) {
      const bypassOnLegacy = auditTestFileContent(
        legacyRel,
        `import assert from "node:assert/strict";\ntest("c", async () => { const m = await ${bypassExpr}; assert.ok(m); });`,
      );
      assert.ok(
        bypassOnLegacy.violations.some((v) => v.rule === "anti-fake-dynamic-fs-evasion"),
        `Dynamic fs evasion (${bypassExpr}) must NEVER be exempted by legacy allowlist`,
      );
    }
  });

  test("Poison 2: direct, multiline, indirect-variable, and helper-wrapped readFileSync on .tsx/.jsx triggers anti-fake-ui-source-grep", (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "hp-antifake-p2-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const filePath = join(tmpRoot, "apps/mobile/test/p0-direct-grep.test.ts");
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      [
        'import assert from "node:assert/strict";',
        'import { readFileSync } from "node:fs";',
        'import test from "node:test";',
        'test("direct regex grep on tsx", () => {',
        '  const src = readFileSync("../src/components/Foo.tsx", "utf8");',
        '  assert.match(src, /Foo/);',
        "});",
      ].join("\n"),
      "utf8",
    );

    const directScan = scanTestQuality({ files: [filePath], rootDir: tmpRoot });
    assert.ok(
      directScan.violations.some((v) => v.rule === "anti-fake-ui-source-grep"),
      `Direct .tsx readFileSync must trigger anti-fake-ui-source-grep, got ${JSON.stringify(directScan.violations)}`,
    );

    const variants = [
      // Multiline readFileSync
      'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\ntest("ml", () => {\n  const s = readFileSync(\n    "../src/views/Bar.jsx",\n    "utf8",\n  );\n  assert.ok(s.includes("Bar"));\n});',
      // Two-step variable path
      'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\ntest("var", () => {\n  const target = new URL("../src/components/Widget.tsx", import.meta.url);\n  const s = readFileSync(target, "utf8");\n  assert.ok(s.length > 0);\n});',
      // Helper-wrapped reader
      'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\nfunction loadView(p: string) { return readFileSync(p, "utf8"); }\ntest("helper", () => {\n  const s = loadView("../src/views/Screen.tsx");\n  assert.match(s, /Screen/);\n});',
      // path.join with string concatenation for .tsx (supervisor poison bypass #1)
      'import assert from "node:assert/strict";\nimport fs from "node:fs";\nimport path from "node:path";\ntest("path_join_concat", () => {\n  const p = path.join(process.cwd(), "src", "Foo" + ".tsx");\n  const s = fs.readFileSync(p, "utf8");\n  assert.ok(s.includes("Foo"));\n});',
      // path.resolve with extension variable & aliased reader
      'import assert from "node:assert/strict";\nimport fs from "node:fs";\nimport path from "node:path";\ntest("path_resolve_var_ext", () => {\n  const ext = ".tsx";\n  const rf = fs.readFileSync;\n  const s = rf(path.resolve("../src/components", "Card" + ext), "utf8");\n  assert.ok(s.includes("Card"));\n});',
      // Template literal & array join path construction inside readFileSync
      'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\ntest("template_and_join_tsx", () => {\n  const dir = "../src/views";\n  const s = readFileSync(`${dir}/${["Bar", "jsx"].join(".")}`, "utf8");\n  assert.ok(s.includes("Bar"));\n});',
      // Semicolon-free multiline path.join with spread array
      'import assert from "node:assert/strict"\nimport fs from "node:fs"\nimport path from "node:path"\ntest("asi_multiline_join_spread", () => {\n  const p = path.join(\n    process.cwd(),\n    ...["src", "Pane" + ".tsx"]\n  )\n  const s = fs.readFileSync(p, "utf8")\n  assert.ok(s.includes("Pane"))\n})',
      // path.resolve / destructured resolve with template-variable interpolation for .jsx/.tsx
      'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\nimport path from "node:path";\ntest("path_resolve_template_ext", () => {\n  const ext = ".jsx";\n  const p = path.resolve(dir, `Bar${ext}`);\n  const s = readFileSync(p, "utf8");\n  assert.ok(s.includes("Bar"));\n});',
      'import assert from "node:assert/strict";\nimport { readFileSync } from "node:fs";\nimport { resolve } from "node:path";\ntest("destructured_resolve_template_ext", () => {\n  const ext = ".tsx";\n  const p = resolve(baseDir, `Panel${ext}`);\n  const s = readFileSync(p, "utf8");\n  assert.ok(s.includes("Panel"));\n});',
    ];
    for (const [idx, code] of variants.entries()) {
      const r = auditTestFileContent(`apps/desktop/test/p0-ui-grep-${idx}.test.ts`, code);
      assert.ok(
        r.violations.some((v) => v.rule === "anti-fake-ui-source-grep"),
        `UI source-grep variant #${idx} must trigger anti-fake-ui-source-grep, got ${JSON.stringify(r.violations)}`,
      );
    }
  });

  test("Poison 3: tautological assertions & empty test()/it() shells inside multi-test files trigger anti-fake-tautology", (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "hp-antifake-p3-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const tautCases = [
      "assert.ok(true);",
      'assert.ok(true, "fake");',
      "assert(true);",
      "assert.equal(true, true);",
      "assert.strictEqual(1, 1);",
      'assert.strictEqual("a", "a");',
      "assert.deepEqual(false, false);",
      "assert.deepStrictEqual({}, {});",
      "assert.deepEqual({}, {});",
      "assert.deepStrictEqual([], []);",
      "assert.deepEqual([], []);",
      "expect(true).toBe(true);",
      "expect(1).toBe(1);",
      'expect("ok").toEqual("ok");',
      "expect({}).toEqual({});",
      "expect({}).toStrictEqual({});",
      "expect([]).toEqual([]);",
      "expect([]).toStrictEqual([]);",
      "expect(true).toBeTruthy();",
    ];
    for (const stmt of tautCases) {
      const src = `import assert from "node:assert/strict";\ntest("taut", () => { ${stmt} });\n`;
      const r = auditTestFileContent("apps/relay/test/taut.test.ts", src);
      assert.ok(
        r.violations.some((v) => v.rule === "anti-fake-tautology"),
        `Tautology "${stmt}" must trigger anti-fake-tautology, got ${JSON.stringify(r.violations)}`,
      );
    }

    // Multi-test file mixing 1 real test with 2 assertion-free shells
    const mixedFile = join(tmpRoot, "p0-mixed-empty.test.ts");
    writeFileSync(
      mixedFile,
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        "function noopHelper() { return 1 + 1; }",
        'test("real test", () => { assert.equal(noopHelper(), 2); });',
        'test("empty shell", () => {});',
        'test("noop helper shell", async () => { noopHelper(); });',
      ].join("\n"),
      "utf8",
    );

    const mixedRes = scanTestQuality({ files: [mixedFile], rootDir: tmpRoot });
    const emptyHits = mixedRes.violations.filter((v) => v.rule === "anti-fake-tautology");
    assert.equal(
      emptyHits.length,
      2,
      `Expected 2 anti-fake-tautology hits for empty & noop test shells, got ${JSON.stringify(mixedRes.violations)}`,
    );
  });

  test("Poison 4: fabricated RPC method injected into WEBRTC_CONTROL_RPC_METHODS triggers anti-fake-protocol-rpc", (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "hp-antifake-p4-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const webrtcDir = join(tmpRoot, "apps/hostd/src");
    mkdirSync(webrtcDir, { recursive: true });
    writeFileSync(
      join(webrtcDir, "webrtc.ts"),
      'export const WEBRTC_CONTROL_RPC_METHODS = new Set<string>(["host.info", "quotas"]);\n',
      "utf8",
    );

    const directParity = scanProtocolRpcParity({ rootDir: tmpRoot });
    assert.ok(
      directParity.violations.some((v) => v.rule === "anti-fake-protocol-rpc" && v.method === "quotas"),
      `scanProtocolRpcParity must catch fabricated "quotas", got ${JSON.stringify(directParity.violations)}`,
    );

    const viaQuality = scanTestQuality({ rootDir: tmpRoot });
    assert.ok(
      viaQuality.violations.some((v) => v.rule === "anti-fake-protocol-rpc" && v.method === "quotas"),
      `scanTestQuality({ rootDir }) must catch fabricated "quotas", got ${JSON.stringify(viaQuality.violations)}`,
    );
  });

  test("Clean controls (real renderToStaticMarkup, same-file assertion helpers, and fixture strings) pass with 0 violations", (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "hp-antifake-clean-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const cleanDir = join(tmpRoot, "apps/mobile/test");
    mkdirSync(cleanDir, { recursive: true });

    writeFileSync(
      join(cleanDir, "p0-clean-render.test.ts"),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import React from "react";',
        'import { renderToStaticMarkup } from "./_tsxRenderHelper.mjs";',
        'import { SampleWidget } from "../src/components/SampleWidget.tsx";',
        "function verifyMarkup(html: string) { assert.ok(html.includes('Sample')); }",
        'test("renders real React component via renderToStaticMarkup", () => {',
        "  const html = renderToStaticMarkup(React.createElement(SampleWidget, { label: 'Sample' }));",
        "  verifyMarkup(html);",
        "});",
        'test("string fixtures mentioning banned snippets do not false-positive", () => {',
        '  const note = "Never write assert.ok(true) or readFileSync(\'Foo.tsx\') or const fsSpec = \'node:fs\'";',
        "  assert.equal(note.length > 0, true);",
        "});",
      ].join("\n"),
      "utf8",
    );

    const res = scanTestQuality({ rootDir: tmpRoot });
    assert.deepEqual(res.violations, [], `Clean control suite must produce 0 violations, got ${JSON.stringify(res.violations)}`);
  });

  test("Poison 5: standalone dead-code silencer 'void <id>;' triggers anti-fake-void-dead-identifier while 'void fn()' / 'void obj.run()' / 'void await p' pass", (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "hp-antifake-p5-void-"));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const srcDir = join(tmpRoot, "apps/desktop/src/components");
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, "BadDeadVoid.tsx"),
      [
        "export function BadDeadVoid({ onClear, dead, other, obj, fn }: { onClear?: () => void; dead?: number; other?: string; obj: { p: number }; fn: () => void }) {",
        "  const handleMaintenanceThreadReset = () => {};",
        "  void onClear;",
        "  void handleMaintenanceThreadReset;",
        "  void (dead);",
        "  void(dead);",
        "  void((dead));",
        "  (void dead);",
        "  void (0, dead);",
        "  void (dead, 0);",
        "  void (dead, other);",
        "  void(fn(), dead);",
        "  void(0, obj.p);",
        "  void (\n    dead\n  );",
        "  if (other) { void dead; }",
        "  void [dead, other];",
        "  void { dead };",
        "  void (dead as unknown);",
        "  void dead; return null;",
        "}",
      ].join("\n"),
      "utf8",
    );

    const cleanDir = join(tmpRoot, "apps/desktop/src/lib");
    mkdirSync(cleanDir, { recursive: true });
    writeFileSync(
      join(cleanDir, "GoodAsyncVoid.ts"),
      [
        "export async function run(obj: { sync: () => Promise<void> }, fn: () => Promise<void>) {",
        "  void fn();",
        "  void (fn());",
        "  void (0, fn)();",
        "  void (fn as () => Promise<void>)();",
        "  void (async () => { await obj.sync(); })();",
        "  void obj.sync();",
        "  void await Promise.resolve(1);",
        "  void 0;",
        "  const literal = 'void onClear; void (dead); (void dead);';",
        "  // void commentedOut; void (0, commentedOut);",
        "  return literal || void 0;",
        "}",
      ].join("\n"),
      "utf8",
    );

    const poisonScan = scanDeadVoidIdentifiers({ rootDir: tmpRoot });
    const badViolations = poisonScan.violations.filter((v) => v.file.endsWith("BadDeadVoid.tsx"));
    assert.equal(badViolations.length, 17, `Must catch all 17 standalone dead void forms (incl. void(x)/(void x)/void(fn(),x)/void(0,obj.p)/multiline/inline), got ${JSON.stringify(poisonScan.violations)}`);
    assert.ok(badViolations.every((v) => v.rule === "anti-fake-void-dead-identifier"));

    const goodAudit = auditDeadVoidIdentifiers(
      "apps/desktop/src/lib/GoodAsyncVoid.ts",
      readFileSync(join(cleanDir, "GoodAsyncVoid.ts"), "utf8"),
      { ignoreAllowlist: true },
    );
    assert.deepEqual(goodAudit.violations, [], `Valid void calls/literals must produce 0 violations, got ${JSON.stringify(goodAudit.violations)}`);

    // Also verify scanTestQuality catches standalone void <id>; in poisoned temp root
    const tqScan = scanTestQuality({ rootDir: tmpRoot });
    assert.ok(
      tqScan.violations.some((v) => v.rule === "anti-fake-void-dead-identifier"),
      `scanTestQuality must surface anti-fake-void-dead-identifier, got ${JSON.stringify(tqScan.violations)}`,
    );

    // Ensure beta.2 index.tsx is never in LEGACY_DEAD_VOID_COUNTS
    assert.equal(LEGACY_DEAD_VOID_COUNTS.has("apps/mobile/src/app/(tabs)/index.tsx"), false);
  });

  test("shrinking-only legacy ratchet integrity: every allowlisted entry exists, actively triggers, and contains 0 v0.3.46-beta.2 files", () => {
    const beta2ForbiddenInAllowlist = [
      "apps/mobile/test/p0-mobile-assistant-no-new-chat-and-symmetry.test.ts",
      "apps/mobile/test/p0-mobile-calendar-presets-and-filter.test.ts",
      "apps/mobile/test/p0-mobile-assistant-multimodal-attachments.test.ts",
      "apps/mobile/test/p0-mobile-memory-hitrate.test.ts",
      "apps/mobile/test/p0-mobile-social-5im-qr.test.ts",
      "apps/mobile/test/p0-mobile-viewport-golden-anchor-and-focus.test.ts",
      "apps/desktop/test/p0-assistant-multimodal-chatui-parity.test.ts",
      "apps/desktop/test/p0-assistant-no-new-chat-and-symmetry.test.ts",
      "apps/desktop/test/p0-live-agent-tab-close-confirm-guard.test.ts",
    ];
    for (const rel of beta2ForbiddenInAllowlist) {
      assert.equal(LEGACY_DYNAMIC_FS_ALLOWLIST.has(rel), false, `${rel} must NEVER be in LEGACY_DYNAMIC_FS_ALLOWLIST`);
      assert.equal(LEGACY_UI_SOURCE_GREP_ALLOWLIST.has(rel), false, `${rel} must NEVER be in LEGACY_UI_SOURCE_GREP_ALLOWLIST`);
    }

    for (const rel of LEGACY_DYNAMIC_FS_ALLOWLIST) {
      const abs = join(REPO_ROOT, rel);
      assert.ok(existsSync(abs), `Stale LEGACY_DYNAMIC_FS_ALLOWLIST path does not exist: ${rel}`);
      const audit = auditTestFileContent(rel, readFileSync(abs, "utf8"), { ignoreAllowlist: true });
      assert.ok(
        audit.violations.some((v) => v.rule === "anti-fake-dynamic-fs-evasion"),
        `Allowlisted file no longer triggers anti-fake-dynamic-fs-evasion (remove from ratchet): ${rel}`,
      );
    }

    for (const rel of LEGACY_UI_SOURCE_GREP_ALLOWLIST) {
      const abs = join(REPO_ROOT, rel);
      assert.ok(existsSync(abs), `Stale LEGACY_UI_SOURCE_GREP_ALLOWLIST path does not exist: ${rel}`);
      const audit = auditTestFileContent(rel, readFileSync(abs, "utf8"), { ignoreAllowlist: true });
      assert.ok(
        audit.violations.some((v) => v.rule === "anti-fake-ui-source-grep"),
        `Allowlisted file no longer triggers anti-fake-ui-source-grep (remove from ratchet): ${rel}`,
      );
    }
  });
});
