import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { SAFE_IDEMPOTENT_READ_RPCS } from "@herdr-pocket/protocol";

const root = mkdtempSync(join(tmpdir(), "pocket-skill-oneclick-"));
const defaultSkillHome = join(root, "home");
process.env.HERDR_POCKET_HOME = root;
process.env.HRP_SKILL_HOME = defaultSkillHome;
const configPath = join(root, "config.json");

const { Host } = await import("../src/host.ts");
const {
  ALL_SKILL_HARNESS_SPECS,
  detectHrpCliBinary,
  getHrpSkillStatusReport,
  installHrpSkillForDetectedHarnesses,
  renderHrpSkillBundle,
  resolveSkillHarnessPaths,
  uninstallManagedHrpSkills,
} = await import("../src/hrpSkill.ts");

after(() => rmSync(root, { recursive: true, force: true }));

function writeCfg(aiBrowser: boolean, computerUse: boolean, hrpAutoCollab = false, target = configPath) {
  writeFileSync(
    target,
    JSON.stringify({
      version: 1,
      plugins: { aiBrowser, computerUse },
      experimental: { hrpAutoCollab },
    }),
    "utf8",
  );
}

function makeHost(opts?: { readOnly?: boolean }) {
  return new Host({
    config: { server: "http://127.0.0.1:9", token: "fixture", deviceId: "host-test", name: "test-host" },
    autoStartUniflo: false,
    readOnly: opts?.readOnly,
    log() {},
  });
}

describe("hrp skill 1-click provisioning, rich status report & browser reference discovery", () => {
  test("reference/plugin-browser.md exposes batch, screenshotAfter, visualDiffAfter, holdMs, norm1000 & resident mcp while SKILL.md stays <= 40 lines", () => {
    writeCfg(true, true, false);
    const bundle = renderHrpSkillBundle({ configPath });
    assert.ok(bundle.lines <= 40, `SKILL.md must stay <= 40 lines (got ${bundle.lines})`);

    const browserRef = bundle.references["reference/plugin-browser.md"] ?? "";
    assert.match(browserRef, /\bbatch\b/);
    assert.match(browserRef, /screenshotAfter/);
    assert.match(browserRef, /visualDiffAfter/);
    assert.match(browserRef, /holdMs/);
    assert.match(browserRef, /coordSpace:\s*"norm1000"/);
    assert.match(browserRef, /atma plugin browser mcp/);
    assert.match(browserRef, /7x–31x/);

    const catalog = bundle.references["reference/catalog.md"] ?? "";
    assert.match(catalog, /\bbatch\b/);
    assert.match(catalog, /\bmcp\b/);
  });

  test("detectHrpCliBinary finds POSIX and Windows hrp/herdr-pocket binaries without hardcoded paths", () => {
    const binTmp = mkdtempSync(join(tmpdir(), "hrp-cli-probe-"));
    try {
      const posixBin = join(binTmp, "posix-bin");
      mkdirSync(posixBin, { recursive: true });
      writeFileSync(join(posixBin, "hrp"), "#!/bin/sh\n", "utf8");
      writeFileSync(join(posixBin, "herdr-pocket"), "#!/bin/sh\n", "utf8");

      const posixHit = detectHrpCliBinary({
        env: { PATH: posixBin },
        platform: "darwin",
        homeDir: join(binTmp, "empty-home"),
      });
      assert.equal(posixHit.reachable, true);
      assert.equal(posixHit.cliPath, join(posixBin, "hrp"));
      assert.equal(posixHit.legacyCliPath, join(posixBin, "herdr-pocket"));

      const winBin = join(binTmp, "win-bin");
      mkdirSync(winBin, { recursive: true });
      writeFileSync(join(winBin, "hrp.cmd"), "@echo off\r\n", "utf8");

      const winHit = detectHrpCliBinary({
        env: { PATH: `${join(binTmp, "missing")};${winBin}` },
        platform: "win32",
        homeDir: join(binTmp, "empty-home"),
      });
      assert.equal(winHit.reachable, true);
      assert.equal(winHit.cliPath, join(winBin, "hrp.cmd"));

      const miss = detectHrpCliBinary({
        env: { PATH: join(binTmp, "missing") },
        platform: "linux",
        homeDir: join(binTmp, "empty-home"),
      });
      assert.equal(miss.reachable, false);
      assert.equal(miss.cliPath, undefined);

      // Pure path resolution check across POSIX & Windows
      const ompSpec = ALL_SKILL_HARNESS_SPECS.find((s) => s.id === "omp")!;
      assert.equal(
        resolveSkillHarnessPaths(ompSpec, "/workspace/demo-home", "linux").skillFile,
        "/workspace/demo-home/.omp/agent/skills/atma/SKILL.md",
      );
      assert.equal(
        resolveSkillHarnessPaths(ompSpec, "C:\\Users\\demo", "win32").skillFile,
        "C:\\Users\\demo\\.omp\\agent\\skills\\atma\\SKILL.md",
      );
    } finally {
      rmSync(binTmp, { recursive: true, force: true });
    }
  });

  test("installHrpSkillForDetectedHarnesses defaults to agents on clean home, provisions detected harnesses, skips custom SKILL.md, tracks live plugin toggles, and uninstalls with zero residue", () => {
    const cleanHome = join(root, "clean-home");
    const cfg = join(root, "clean-config.json");
    writeCfg(true, false, false, cfg);

    // 1) Clean home with zero harness dirs -> pendingCount = 1, installs into `agents` by default
    const beforeClean = getHrpSkillStatusReport({ homeDir: cleanHome, configPath: cfg, env: { PATH: "" } });
    assert.equal(beforeClean.detectedCount, 0);
    assert.equal(beforeClean.pendingCount, 1);
    assert.equal(beforeClean.allDetectedReady, false);

    const cleanInstall = installHrpSkillForDetectedHarnesses({ homeDir: cleanHome, configPath: cfg, env: { PATH: "" } });
    assert.equal(cleanInstall.ok, true);
    assert.equal(cleanInstall.installedCount, 1);
    assert.equal(cleanInstall.targets[0]?.harness, "agents");
    assert.equal(cleanInstall.targets[0]?.status, "installed");
    assert.equal(cleanInstall.status.allDetectedReady, true);
    assert.equal(cleanInstall.status.readyCount, 1);

    // 2) Multi-harness home with custom hand-written SKILL.md in `claude` and unreadable directory blocker in `gemini`
    const multiHome = join(root, "multi-home");
    for (const dir of [".agents", ".claude", ".codex", ".gemini", ".dsh", ".omp"]) {
      mkdirSync(join(multiHome, dir), { recursive: true });
    }
    const customSkillPath = join(multiHome, ".claude", "skills", "atma", "SKILL.md");
    const customContent = "# My Personal Hand-Written Skill\nDo not overwrite me.\n";
    mkdirSync(join(multiHome, ".claude", "skills", "atma"), { recursive: true });
    writeFileSync(customSkillPath, customContent, "utf8");
    // Directory where SKILL.md should be -> must isolate error without blocking others
    mkdirSync(join(multiHome, ".gemini", "skills", "atma", "SKILL.md"), { recursive: true });

    const preReport = getHrpSkillStatusReport({ homeDir: multiHome, configPath: cfg, env: { PATH: "" } });
    assert.equal(preReport.detectedCount, 6);
    assert.equal(preReport.targets.find((t) => t.harness === "claude")?.custom, true);
    assert.equal(preReport.targets.find((t) => t.harness === "claude")?.managed, false);
    assert.equal(preReport.allDetectedReady, false);

    const res1 = installHrpSkillForDetectedHarnesses({ homeDir: multiHome, configPath: cfg, env: { PATH: "" } });
    assert.equal(res1.installedCount, 4); // agents, codex, dsh, omp
    assert.equal(res1.skippedCustomCount, 1); // claude
    assert.equal(res1.targets.find((t) => t.harness === "claude")?.status, "skipped_custom");
    assert.equal(res1.targets.find((t) => t.harness === "gemini")?.status, "error");
    assert.equal(readFileSync(customSkillPath, "utf8"), customContent);
    assert.equal(existsSync(join(multiHome, ".claude", "skills", "atma", "reference")), false);

    // Remove the artificial directory blocker in gemini so full readiness can be verified
    rmSync(join(multiHome, ".gemini", "skills", "atma", "SKILL.md"), { recursive: true, force: true });
    const res2 = installHrpSkillForDetectedHarnesses({ homeDir: multiHome, configPath: cfg, env: { PATH: "" } });
    assert.equal(res2.ok, true);
    assert.equal(res2.installedCount, 1); // gemini
    assert.equal(res2.skippedCustomCount, 1); // claude
    assert.equal(res2.status.allDetectedReady, true);
    assert.equal(res2.status.readyCount, 5);

    // 3) Flip plugins -> re-install refreshes all 5 managed harnesses and keeps custom file byte-for-byte intact
    writeCfg(false, true, false, cfg);
    const staleStatus = getHrpSkillStatusReport({ homeDir: multiHome, configPath: cfg, env: { PATH: "" } });
    assert.equal(staleStatus.allDetectedReady, false);
    assert.equal(staleStatus.pendingCount, 5);
    assert.equal(staleStatus.indexedPlugins.find((p) => p.id === "ai-browser")?.enabled, false);
    assert.equal(staleStatus.indexedPlugins.find((p) => p.id === "computer-use")?.enabled, true);

    const refreshed = installHrpSkillForDetectedHarnesses({ homeDir: multiHome, configPath: cfg, env: { PATH: "" } });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.updatedCount, 5);
    assert.equal(refreshed.status.allDetectedReady, true);
    assert.equal(readFileSync(customSkillPath, "utf8"), customContent);

    // 4) Uninstall managed skills leaves zero managed residue and keeps custom SKILL.md intact
    const removed = uninstallManagedHrpSkills({ homeDir: multiHome });
    assert.equal(removed.removedCount, 5);
    assert.equal(removed.skippedCustomCount, 1);
    assert.equal(readFileSync(customSkillPath, "utf8"), customContent);
    for (const managedDir of [
      join(multiHome, ".agents", "skills", "atma"),
      join(multiHome, ".codex", "skills", "atma"),
      join(multiHome, ".gemini", "skills", "atma"),
      join(multiHome, ".dsh", "skills", "atma"),
      join(multiHome, ".omp", "agent", "skills", "atma"),
    ]) {
      assert.equal(existsSync(managedDir), false, `expected managed dir ${managedDir} removed cleanly`);
    }
  });

  test("Host RPC round-trip for skill.status & skill.install enforces protocol safety, viewer/local auth, and read-only guard", async () => {
    assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has("skill.status"), true);
    assert.equal(SAFE_IDEMPOTENT_READ_RPCS.has("skill.install"), false);

    const rpcHome = join(root, "rpc-home");
    mkdirSync(join(rpcHome, ".claude"), { recursive: true });
    mkdirSync(join(rpcHome, ".codex"), { recursive: true });
    mkdirSync(join(rpcHome, ".gemini"), { recursive: true });
    process.env.HRP_SKILL_HOME = rpcHome;
    writeCfg(true, true, false, configPath);

    try {
      const h = makeHost();

      const initialStatus = await h.callLocal("skill.status", {});
      assert.equal(initialStatus.detectedCount, 3);
      assert.equal(initialStatus.readyCount, 0);
      assert.equal(initialStatus.pendingCount, 3);
      assert.equal(initialStatus.allDetectedReady, false);

      const installRes = await h.callLocal("skill.install", { actor: "user" });
      assert.equal(installRes.ok, true);
      assert.equal(installRes.installedCount, 3);
      assert.equal(installRes.status.allDetectedReady, true);
      assert.equal(installRes.status.readyCount, 3);
      assert.equal(installRes.status.pendingCount, 0);
      assert.equal(installRes.indexedPlugins.find((p) => p.id === "ai-browser")?.enabled, true);
      assert.equal(installRes.indexedPlugins.find((p) => p.id === "computer-use")?.enabled, true);

      // Second install is idempotent (0 new installs, 0 updates)
      const secondInstall = await h.callLocal("skill.install", { actor: "user" });
      assert.equal(secondInstall.ok, true);
      assert.equal(secondInstall.installedCount, 0);
      assert.equal(secondInstall.updatedCount, 0);

      // Invalid harness returns structured bad_request error
      await assert.rejects(
        () => h.callLocal("skill.install", { harness: "not-a-real-harness", actor: "user" }),
        /bad_request/,
      );

      // Read-only host refuses mutating skill.install while still serving skill.status
      const ro = makeHost({ readOnly: true });
      const roStatus = await ro.callLocal("skill.status", {});
      assert.equal(roStatus.readyCount, 3);
      await assert.rejects(() => ro.callLocal("skill.install", { actor: "user" }), /forbidden/);
    } finally {
      process.env.HRP_SKILL_HOME = defaultSkillHome;
    }
  });
});
