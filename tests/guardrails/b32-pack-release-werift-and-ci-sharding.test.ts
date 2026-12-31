import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DESKTOP_CI_SHARDS, fileUsesBrowserTestRuntime, partitionDesktopTests } from "../../scripts/verify/run-desktop-ci-shard.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

describe("b32 WebRTC werift/@shinyoshiaki/jspack bundle & 3x CI/CD speedup contracts", () => {
  test("scripts/pack-release.sh uses hoisted node-linker and smoke-checks werift under normal and --preserve-symlinks", () => {
    const src = readFileSync(join(REPO_ROOT, "scripts/pack-release.sh"), "utf8");
    assert.match(src, /--config\.node-linker=hoisted/, "pack-release.sh must use hoisted node_modules so werift transitive deps like @shinyoshiaki/jspack never break across tar/junctions/--preserve-symlinks");
    assert.match(src, /r\.resolve\(['"]werift['"]\)/, "pack-release.sh must smoke-test werift import before packing");
    assert.match(src, /--preserve-symlinks/, "pack-release.sh must also verify werift import with --preserve-symlinks");

    // Verify werift + @shinyoshiaki/jspack resolve cleanly in the workspace hostd package.
    const req = createRequire(join(REPO_ROOT, "apps/hostd/package.json"));
    const weriftPath = req.resolve("werift");
    assert.ok(weriftPath.includes("werift"));
    const weriftReq = createRequire(weriftPath);
    const jspackPath = weriftReq.resolve("@shinyoshiaki/jspack");
    assert.ok(jspackPath.includes("jspack"));

    // bash syntax check
    execFileSync("bash", ["-n", join(REPO_ROOT, "scripts/pack-release.sh")], { stdio: "pipe" });
  });

  test("run-desktop-ci-shard.mjs covers 100% of apps/desktop/test/*.test.ts across 4 balanced shards with 0 duplicates or omissions", () => {
    assert.deepEqual([...DESKTOP_CI_SHARDS], ["unit-1", "unit-2", "browser-1", "browser-2"]);
    const testDir = join(REPO_ROOT, "apps/desktop/test");
    const actualFiles = readdirSync(testDir)
      .filter((f) => f.endsWith(".test.ts"))
      .map((f) => `test/${f}`)
      .sort((a, b) => a.localeCompare(b));

    const plan = partitionDesktopTests(testDir);
    assert.equal(plan.total, actualFiles.length);
    const seen = new Set<string>();
    const combined: string[] = [];
    for (const shard of DESKTOP_CI_SHARDS) {
      const list = plan.shards[shard];
      assert.ok(list.length > 0, `shard ${shard} must be non-empty`);
      for (const f of list) {
        assert.equal(seen.has(f), false, `duplicate test file across shards: ${f}`);
        seen.add(f);
        combined.push(f);
      }
    }
    combined.sort((a, b) => a.localeCompare(b));
    assert.deepEqual(combined, actualFiles, "4-shard union must equal 100% of apps/desktop/test/*.test.ts");
    assert.ok(Math.abs(plan.shards["unit-1"].length - plan.shards["unit-2"].length) <= 1);
    assert.ok(Math.abs(plan.shards["browser-1"].length - plan.shards["browser-2"].length) <= 1);

    // Strictly verify ZERO direct or transitive browser/Chromium helpers leak into unit-1 or unit-2.
    const cache = new Map<string, boolean>();
    for (const unitShard of ["unit-1", "unit-2"] as const) {
      for (const rel of plan.shards[unitShard]) {
        const abs = join(REPO_ROOT, "apps/desktop", rel);
        const src = readFileSync(abs, "utf8");
        assert.equal(
          fileUsesBrowserTestRuntime(abs, testDir, cache),
          false,
          `${unitShard} must not include browser test ${rel}`,
        );
        assert.equal(
          /_v0347Renderer|_phoneSourceRuntime|launchBrowser|findHeadlessChromeBinary|startVite/.test(src),
          false,
          `${unitShard} must not reference Chromium helper in ${rel}`,
        );
      }
    }
    // Spot-check that known transitive `_v0347Renderer` / `_phoneSourceRuntime` tests land in browser shards.
    const allBrowser = new Set([...plan.shards["browser-1"], ...plan.shards["browser-2"]]);
    assert.ok(plan.browserCount >= 170, `expected >= 170 browser tests incl. transitive helpers, got ${plan.browserCount}`);
    for (const file of actualFiles) {
      const src = readFileSync(join(REPO_ROOT, "apps/desktop", file), "utf8");
      if (/_v0347Renderer|_phoneSourceRuntime/.test(src)) {
        assert.equal(allBrowser.has(file), true, `transitive browser test ${file} must be in browser-1 or browser-2`);
      }
    }
  });

  test("ci.yml and release.yml implement 4-way desktop sharding, parallel Windows bundle dep, and decoupled TestFlight", () => {
    const ciYml = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
    assert.match(ciYml, /^  bundle:\n\s+name:\s*Release bundle/m);
    assert.match(ciYml, /^  windows:\n\s+name:\s*Windows computer\n\s+needs:\s*bundle/m);
    assert.match(ciYml, /^  windows-agents:\n\s+name:\s*Windows agents\n\s+needs:\s*bundle/m);
    assert.match(ciYml, /shard:\s*\[unit-1,\s*unit-2,\s*browser-1,\s*browser-2\]/);
    assert.match(ciYml, /run-desktop-ci-shard\.mjs --shard \$\{\{ matrix\.shard \}\}/);

    const relYml = readFileSync(join(REPO_ROOT, ".github/workflows/release.yml"), "utf8");
    assert.match(relYml, /^  gate:\n[\s\S]{0,200}actions:\s*read/m, "release.yml gate job must grant actions: read for exact-SHA CI dedup query");
    assert.match(relYml, /^  ios-testflight:\n\s+needs:\s*\[meta,\s*ios\]/m);
    assert.match(relYml, /Check whether exact-SHA CI already passed/);
    assert.match(relYml, /needs:\s*\[meta,\s*gate,\s*bundle,\s*image,\s*android,\s*ios,\s*harmony,\s*desktop\]/);
  });
});
