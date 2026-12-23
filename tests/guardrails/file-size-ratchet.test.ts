/**
 * Permanent Guardrail Test: Single-File Line-Count Ratchet Gate (`scripts/verify/file-size-ratchet.mjs`).
 *
 * Verifies:
 *   (a) The live repository passes with 0 violations and a deterministically sorted ratchet manifest.
 *   (b) A temp fixture with a new 801-line production `.ts` file fails with actionable split guidance.
 *   (c) A temp fixture where a ratcheted legacy file exceeds its cap by +1 line fails.
 *   (d) `--update-down` strictly lowers caps / removes entries that drop <= 800 lines,
 *       and refuses to raise caps or add new >800-line files.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_RATCHET_PATH,
  MAX_NEW_SOURCE_FILE_LINES,
  checkFileSizeRatchet,
  updateFileSizeRatchetDown,
} from "../../scripts/verify/file-size-ratchet.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const RATCHET_SCRIPT = join(REPO_ROOT, "scripts", "verify", "file-size-ratchet.mjs");

function makeLines(count: number, prefix = "export const v"): string {
  const rows: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    rows.push(`${prefix}_${i} = ${i};`);
  }
  return `${rows.join("\n")}\n`;
}

function writeFixtureRatchet(rootDir: string, files: Record<string, number>): string {
  const ratchetPath = join(rootDir, "scripts", "verify", "file-size-ratchet.json");
  mkdirSync(dirname(ratchetPath), { recursive: true });
  writeFileSync(
    ratchetPath,
    `${JSON.stringify({ maxNewFileLines: MAX_NEW_SOURCE_FILE_LINES, files }, null, 2)}\n`,
    "utf8",
  );
  return ratchetPath;
}

describe("Guardrail: Single-File Line-Count Ratchet Gate", () => {
  test("(a) live repository passes with 0 violations and sorted manifest keys", () => {
    const result = checkFileSizeRatchet({ rootDir: REPO_ROOT, ratchetPath: DEFAULT_RATCHET_PATH });
    assert.equal(
      result.ok,
      true,
      `Live repository failed file-size ratchet: ${JSON.stringify(result.violations, null, 2)}`,
    );
    assert.ok(result.scannedFiles > 0, "Expected production source files to be scanned");
    assert.equal(result.maxNewFileLines, MAX_NEW_SOURCE_FILE_LINES);

    const raw = JSON.parse(readFileSync(DEFAULT_RATCHET_PATH, "utf8")) as {
      maxNewFileLines: number;
      files: Record<string, number>;
    };
    const keys = Object.keys(raw.files);
    const sorted = [...keys].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(keys, sorted, "file-size-ratchet.json keys must be deterministically sorted");
    for (const [rel, cap] of Object.entries(raw.files)) {
      assert.ok(
        Number.isInteger(cap) && cap > MAX_NEW_SOURCE_FILE_LINES,
        `Invalid ratchet cap for ${rel}: ${cap}`,
      );
    }
  });

  test("(b) rejects a new 801-line production .ts file while allowing <= 800 lines and test files > 800 lines", (t) => {
    const root = mkdtempSync(join(tmpdir(), "hp-file-ratchet-new-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const ratchetPath = writeFixtureRatchet(root, {});
    mkdirSync(join(root, "apps/relay/src"), { recursive: true });
    mkdirSync(join(root, "apps/relay/test"), { recursive: true });

    // Exactly 800 lines and >800-line test file are both allowed
    writeFileSync(join(root, "apps/relay/src/ok800.ts"), makeLines(MAX_NEW_SOURCE_FILE_LINES), "utf8");
    writeFileSync(join(root, "apps/relay/test/big.test.ts"), makeLines(MAX_NEW_SOURCE_FILE_LINES + 150), "utf8");
    writeFileSync(join(root, "apps/relay/src/types.d.ts"), makeLines(MAX_NEW_SOURCE_FILE_LINES + 50), "utf8");

    const passRes = checkFileSizeRatchet({ rootDir: root, ratchetPath });
    assert.equal(passRes.ok, true, `Expected 800-line file + test/d.ts exclusions to pass: ${JSON.stringify(passRes.violations)}`);

    // Adding an 801-line production source file MUST fail
    writeFileSync(join(root, "apps/relay/src/tooBig.ts"), makeLines(MAX_NEW_SOURCE_FILE_LINES + 1), "utf8");
    const failRes = checkFileSizeRatchet({ rootDir: root, ratchetPath });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.violations.length, 1);
    assert.equal(failRes.violations[0]!.rule, "file-size-new-file-limit");
    assert.equal(failRes.violations[0]!.file, "apps/relay/src/tooBig.ts");
    assert.equal(failRes.violations[0]!.lines, MAX_NEW_SOURCE_FILE_LINES + 1);
    assert.match(failRes.violations[0]!.message, /Split this file into focused domain modules/i);

    // CLI invocation exits non-zero as well
    const cli = spawnSync(
      process.execPath,
      [RATCHET_SCRIPT, "--root", root, "--ratchet", ratchetPath],
      { encoding: "utf8" },
    );
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /apps\/relay\/src\/tooBig\.ts/);
  });

  test("(c) rejects a ratcheted legacy file that grows by even +1 line over its cap", (t) => {
    const root = mkdtempSync(join(tmpdir(), "hp-file-ratchet-grow-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const legacyCap = MAX_NEW_SOURCE_FILE_LINES + 120;
    const ratchetPath = writeFixtureRatchet(root, {
      "apps/hostd/src/legacyGiant.ts": legacyCap,
    });
    mkdirSync(join(root, "apps/hostd/src"), { recursive: true });

    // Exactly at cap -> PASS
    writeFileSync(join(root, "apps/hostd/src/legacyGiant.ts"), makeLines(legacyCap), "utf8");
    assert.equal(checkFileSizeRatchet({ rootDir: root, ratchetPath }).ok, true);

    // +1 line over cap -> FAIL
    writeFileSync(join(root, "apps/hostd/src/legacyGiant.ts"), makeLines(legacyCap + 1), "utf8");
    const failRes = checkFileSizeRatchet({ rootDir: root, ratchetPath });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.violations.length, 1);
    assert.equal(failRes.violations[0]!.rule, "file-size-ratchet-exceeded");
    assert.equal(failRes.violations[0]!.file, "apps/hostd/src/legacyGiant.ts");
    assert.equal(failRes.violations[0]!.delta, 1);
  });

  test("(d) --update-down only tightens caps downward, removes entries <= 800L, and refuses to raise caps or add new >800L files", (t) => {
    const root = mkdtempSync(join(tmpdir(), "hp-file-ratchet-down-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const capShrink = MAX_NEW_SOURCE_FILE_LINES + 200;
    const capDropUnder = MAX_NEW_SOURCE_FILE_LINES + 50;
    const capGrow = MAX_NEW_SOURCE_FILE_LINES + 100;
    const ratchetPath = writeFixtureRatchet(root, {
      "apps/relay/src/shrinkMe.ts": capShrink,
      "apps/relay/src/underLimitNow.ts": capDropUnder,
      "apps/relay/src/triedToGrow.ts": capGrow,
      "apps/relay/src/deletedLegacy.ts": MAX_NEW_SOURCE_FILE_LINES + 40,
    });

    mkdirSync(join(root, "apps/relay/src"), { recursive: true });
    // shrinkMe shrank from 1000 -> 880
    writeFileSync(join(root, "apps/relay/src/shrinkMe.ts"), makeLines(MAX_NEW_SOURCE_FILE_LINES + 80), "utf8");
    // underLimitNow dropped to 750 (<= 800 -> must be deleted from ratchet!)
    writeFileSync(join(root, "apps/relay/src/underLimitNow.ts"), makeLines(MAX_NEW_SOURCE_FILE_LINES - 50), "utf8");
    // triedToGrow grew from 900 -> 905 (MUST refuse to raise!)
    writeFileSync(join(root, "apps/relay/src/triedToGrow.ts"), makeLines(capGrow + 5), "utf8");
    // brandNewBig is an unratcheted 850-line file (MUST refuse to add!)
    writeFileSync(join(root, "apps/relay/src/brandNewBig.ts"), makeLines(MAX_NEW_SOURCE_FILE_LINES + 50), "utf8");

    const res = updateFileSizeRatchetDown({ rootDir: root, ratchetPath, write: true });
    assert.equal(res.ok, false, "--update-down must fail when any file exceeds cap or adds new >800L file");
    assert.equal(res.violations.length, 2);
    assert.ok(res.violations.some((v) => v.rule === "file-size-ratchet-refuse-raise" && v.file === "apps/relay/src/triedToGrow.ts"));
    assert.ok(res.violations.some((v) => v.rule === "file-size-ratchet-refuse-add" && v.file === "apps/relay/src/brandNewBig.ts"));

    // Verify persisted JSON tightened downward entries, removed <=800L & deleted entries,
    // kept triedToGrow at its original cap (NEVER raised!), and did NOT add brandNewBig!
    const persisted = JSON.parse(readFileSync(ratchetPath, "utf8")) as { files: Record<string, number> };
    assert.equal(persisted.files["apps/relay/src/shrinkMe.ts"], MAX_NEW_SOURCE_FILE_LINES + 80);
    assert.equal("apps/relay/src/underLimitNow.ts" in persisted.files, false);
    assert.equal("apps/relay/src/deletedLegacy.ts" in persisted.files, false);
    assert.equal(persisted.files["apps/relay/src/triedToGrow.ts"], capGrow, "Cap must NEVER be raised");
    assert.equal("apps/relay/src/brandNewBig.ts" in persisted.files, false, "New >800L file must NEVER be added");

    // Once the two offending files are fixed, CLI --update-down exits 0 cleanly
    writeFileSync(join(root, "apps/relay/src/triedToGrow.ts"), makeLines(capGrow - 10), "utf8");
    rmSync(join(root, "apps/relay/src/brandNewBig.ts"));
    const cli = spawnSync(
      process.execPath,
      [RATCHET_SCRIPT, "--update-down", "--root", root, "--ratchet", ratchetPath],
      { encoding: "utf8" },
    );
    assert.equal(cli.status, 0, `Expected --update-down to succeed once clean, stderr=${cli.stderr}`);
    const afterClean = JSON.parse(readFileSync(ratchetPath, "utf8")) as { files: Record<string, number> };
    assert.equal(afterClean.files["apps/relay/src/triedToGrow.ts"], capGrow - 10);
  });
});
