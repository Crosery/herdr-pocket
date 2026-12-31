import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { parsePeerProtocolEnvelope } from "@herdr-pocket/protocol";
import {
  HRP_DEPRECATION_MESSAGE,
  detectCliBin,
  isDeprecatedHrpInvocation,
  maybeEmitHrpDeprecationWarning,
} from "../src/cliBrand.ts";
import {
  ATMA_SKILL_NAME,
  HRP_SKILL_NAME,
  detectHrpCliBinary,
  ensureExperimentalHrpCollabSkill,
  getHrpSkillStatus,
  getHrpSkillStatusReport,
  installHrpSkill,
  installHrpSkillForDetectedHarnesses,
  renderHrpSkillBundle,
  skillDirPath,
  syncHrpSkill,
  uninstallManagedHrpSkills,
} from "../src/hrpSkill.ts";
import { stampSkill } from "../src/hrpSkillFiles.ts";
import { peerEnvelope, peerReplyEnvelope } from "../src/peerTimeline.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const HOSTD_DIR = join(TEST_DIR, "..");
const REPO_ROOT = join(HOSTD_DIR, "..", "..");
const BIN_ATMA = join(HOSTD_DIR, "bin", "atma");
const BIN_HRP = join(HOSTD_DIR, "bin", "hrp");
const BIN_LEGACY = join(HOSTD_DIR, "bin", "herdr-pocket");
const INSTALL_SH = join(REPO_ROOT, "scripts", "install-host.sh");
const INSTALL_PS1 = join(REPO_ROOT, "scripts", "install-host.ps1");

function cleanCliEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    "HC_SCOPE",
    "HC_TERMINAL_ID",
    "HC_TERMINAL_SOCKET",
    "HERDR_POCKET_INSTANCE",
    "HERDR_POCKET_PTY_PID",
    "ATMA_INVOKED_AS",
    "HRP_INVOKED_AS",
    "ATMA_HOME",
    "ATMAMIS_HOME",
    "ATMA_STATE",
    "ATMAMIS_STATE",
    "HERDR_POCKET_HOME",
    "HERDR_POCKET_STATE",
    "HRP_SKILL_HOME",
  ]) {
    delete env[key];
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

describe("B32 primary `atma` CLI migration, `hrp` deprecation notice, Skill & replyVia", () => {
  test("cliBrand detects ATMA_INVOKED_AS / argv1 deprecation across POSIX and Windows without false positives", () => {
    assert.equal(detectCliBin("/usr/local/bin/atma", {}), "atma");
    assert.equal(detectCliBin("/usr/local/bin/hrp", { ATMA_INVOKED_AS: "atma" }), "atma");
    assert.equal(detectCliBin("/usr/local/bin/atma", { ATMA_INVOKED_AS: "hrp" }), "hrp");

    assert.equal(isDeprecatedHrpInvocation("/Users/demo/.local/bin/hrp", {}), true);
    assert.equal(isDeprecatedHrpInvocation("C:\\Users\\demo\\bin\\hrp.cmd", {}), true);
    assert.equal(isDeprecatedHrpInvocation("C:\\Users\\demo\\bin\\hrp.exe", {}), true);
    assert.equal(isDeprecatedHrpInvocation("/repo/apps/hostd/src/cli.ts", { ATMA_INVOKED_AS: "hrp" }), true);
    assert.equal(isDeprecatedHrpInvocation("/repo/apps/hostd/src/cli.ts", { ATMA_INVOKED_AS: "hrp.cmd" }), true);
    assert.equal(isDeprecatedHrpInvocation("/repo/apps/hostd/src/cli.ts", { ATMA_INVOKED_AS: "hrp.exe" }), true);

    // Direct `atma` or internal `node src/cli.ts` MUST NOT trigger deprecation notice
    assert.equal(isDeprecatedHrpInvocation("/Users/demo/.local/bin/atma", {}), false);
    assert.equal(isDeprecatedHrpInvocation("C:\\Users\\demo\\bin\\atma.cmd", {}), false);
    assert.equal(isDeprecatedHrpInvocation("/repo/apps/hostd/src/cli.ts", { ATMA_INVOKED_AS: "atma" }), false);
    assert.equal(isDeprecatedHrpInvocation("/repo/apps/hostd/src/cli.ts", {}), false);

    let captured = "";
    const fakeStderr = { write(chunk: string) { captured += chunk; return true; } };
    assert.equal(maybeEmitHrpDeprecationWarning("/Users/demo/.local/bin/atma", {}, fakeStderr), false);
    assert.equal(captured, "");
    assert.equal(maybeEmitHrpDeprecationWarning("/Users/demo/.local/bin/hrp", {}, fakeStderr), true);
    assert.equal(captured, `${HRP_DEPRECATION_MESSAGE}\n`);
  });

  test("package.json lists atma first in bin and preserves executable shims", () => {
    const pkg = JSON.parse(readFileSync(join(HOSTD_DIR, "package.json"), "utf8")) as {
      bin: Record<string, string>;
    };
    assert.equal(Object.keys(pkg.bin)[0], "atma");
    assert.equal(pkg.bin.atma, "./bin/atma");
    assert.equal(pkg.bin.hrp, "./bin/hrp");
    assert.equal(pkg.bin["herdr-pocket"], "./bin/herdr-pocket");
    if (process.platform !== "win32") {
      for (const p of [BIN_ATMA, BIN_HRP, BIN_LEGACY]) {
        assert.ok((statSync(p).mode & 0o111) !== 0, `${p} must remain executable`);
      }
    }
  });

  test("real CLI invocation: `hrp` works with deprecation notice on stderr and pure JSON stdout; `atma` has zero deprecation warning", { skip: process.platform === "win32" }, () => {
    const tmp = mkdtempSync(join(tmpdir(), "b32-atma-deprecation-"));
    try {
      const env = cleanCliEnv({ HERDR_POCKET_HOME: join(tmp, "cfg"), HOME: tmp, HRP_SKILL_HOME: tmp });

      for (const args of [
        ["--version"],
        ["status", "--json"],
        ["capabilities", "--json"],
        ["skill", "status", "--json"],
      ]) {
        const atmaRes = spawnSync(BIN_ATMA, args, { encoding: "utf8", env });
        assert.equal(atmaRes.status, 0, `atma ${args.join(" ")} failed: ${atmaRes.stderr}`);
        assert.doesNotMatch(atmaRes.stderr, /\[DEPRECATED\]/, `atma ${args.join(" ")} must not print deprecation warning`);
        if (args.includes("--json")) {
          const parsed = JSON.parse(atmaRes.stdout) as { ok: boolean };
          assert.equal(parsed.ok, true);
        }

        const hrpRes = spawnSync(BIN_HRP, args, { encoding: "utf8", env });
        assert.equal(hrpRes.status, 0, `hrp ${args.join(" ")} failed: ${hrpRes.stderr}`);
        assert.ok(
          hrpRes.stderr.includes(HRP_DEPRECATION_MESSAGE),
          `hrp ${args.join(" ")} stderr missing exact deprecation notice: ${hrpRes.stderr}`,
        );
        assert.doesNotMatch(hrpRes.stdout, /\[DEPRECATED\]/, `hrp ${args.join(" ")} must never pollute stdout`);
        if (args.includes("--json")) {
          const parsed = JSON.parse(hrpRes.stdout) as { ok: boolean };
          assert.equal(parsed.ok, true, `hrp ${args.join(" ")} stdout must remain pure parseable JSON`);
        }
      }

      // Inherited parent env pollution regression:
      // Even when a parent process tree carries ATMA_INVOKED_AS=hrp & HRP_INVOKED_AS=hrp,
      // invoking `bin/atma` MUST unconditionally override to `atma` with zero deprecation warning.
      const pollutedParentEnv = cleanCliEnv({
        HERDR_POCKET_HOME: join(tmp, "cfg"),
        HOME: tmp,
        HRP_SKILL_HOME: tmp,
        ATMA_INVOKED_AS: "hrp",
        HRP_INVOKED_AS: "hrp",
      });
      const atmaVerPolluted = spawnSync(BIN_ATMA, ["--version"], { encoding: "utf8", env: pollutedParentEnv });
      assert.equal(atmaVerPolluted.status, 0, atmaVerPolluted.stderr);
      assert.doesNotMatch(atmaVerPolluted.stderr, /\[DEPRECATED\]/);

      const atmaCapPolluted = spawnSync(BIN_ATMA, ["capabilities", "--json"], { encoding: "utf8", env: pollutedParentEnv });
      assert.equal(atmaCapPolluted.status, 0, atmaCapPolluted.stderr);
      assert.doesNotMatch(atmaCapPolluted.stderr, /\[DEPRECATED\]/);
      const atmaCapJson = JSON.parse(atmaCapPolluted.stdout) as { ok: boolean; data: { cli: string } };
      assert.equal(atmaCapJson.ok, true);
      assert.equal(atmaCapJson.data.cli, "atma");

      // And vice versa: invoking `bin/hrp` under ATMA_INVOKED_AS=atma MUST still emit deprecation notice.
      const atmaParentEnv = cleanCliEnv({
        HERDR_POCKET_HOME: join(tmp, "cfg"),
        HOME: tmp,
        HRP_SKILL_HOME: tmp,
        ATMA_INVOKED_AS: "atma",
        HRP_INVOKED_AS: "atma",
      });
      const hrpUnderAtmaEnv = spawnSync(BIN_HRP, ["--version"], { encoding: "utf8", env: atmaParentEnv });
      assert.equal(hrpUnderAtmaEnv.status, 0, hrpUnderAtmaEnv.stderr);
      assert.ok(hrpUnderAtmaEnv.stderr.includes(HRP_DEPRECATION_MESSAGE));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("install-host.sh installs primary ~/.local/bin/atma and compatibility symlinks hrp/herdr-pocket -> atma, upgrading safely from legacy atma -> hrp symlink", { skip: process.platform === "win32" }, () => {
    const syntax = spawnSync("bash", ["-n", INSTALL_SH], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);

    const tmp = mkdtempSync(join(tmpdir(), "b32-install-atma-"));
    try {
      const stageDir = join(tmp, "stage", "atmamis-0.0.0-test");
      mkdirSync(join(stageDir, "apps", "hostd", "src"), { recursive: true });
      writeFileSync(join(stageDir, "package.json"), JSON.stringify({ name: "atmamis", version: "0.0.0-test" }));
      writeFileSync(
        join(stageDir, "apps", "hostd", "src", "cli.ts"),
        `console.log(JSON.stringify({ atmaEnv: process.env.ATMA_INVOKED_AS ?? "", hrpEnv: process.env.HRP_INVOKED_AS ?? "", args: process.argv.slice(2) }));\n`,
      );
      const bundle = join(tmp, "atmamis-0.0.0-test.tar.gz");
      const tarRes = spawnSync("tar", ["-czf", bundle, "-C", join(tmp, "stage"), "atmamis-0.0.0-test"], { encoding: "utf8" });
      assert.equal(tarRes.status, 0, tarRes.stderr);

      const fakeHome = join(tmp, "home");
      const binDir = join(fakeHome, ".local", "bin");
      mkdirSync(binDir, { recursive: true });
      // Simulate a legacy machine where hrp was the real shim and atma was a symlink -> hrp
      writeFileSync(join(binDir, "hrp"), "#!/bin/sh\n# Written by install-host.sh\nexit 0\n", { mode: 0o755 });
      symlinkSync("hrp", join(binDir, "atma"));

      const inst = spawnSync("bash", [INSTALL_SH, "--source", bundle, "--dir", join(tmp, "install-root"), "--no-service"], {
        encoding: "utf8",
        env: cleanCliEnv({ HOME: fakeHome, PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin` }),
      });
      assert.equal(inst.status, 0, `install-host.sh failed:\n${inst.stdout}\n${inst.stderr}`);
      assert.match(inst.stderr, /atma up/);

      const atmaPath = join(binDir, "atma");
      const hrpPath = join(binDir, "hrp");
      const legacyPath = join(binDir, "herdr-pocket");

      assert.equal(lstatSync(atmaPath).isFile(), true, "atma must be the primary real executable file");
      assert.equal(lstatSync(atmaPath).isSymbolicLink(), false, "atma must not remain a symlink after upgrade");
      assert.equal(lstatSync(hrpPath).isSymbolicLink(), true, "hrp must be a compatibility symlink");
      assert.equal(readlinkSync(hrpPath), "atma", "hrp symlink must point to atma");
      assert.equal(lstatSync(legacyPath).isSymbolicLink(), true, "herdr-pocket must be a compatibility symlink");
      assert.equal(readlinkSync(legacyPath), "atma", "herdr-pocket symlink must point to atma");

      for (const [cmdPath, expected] of [
        [atmaPath, "atma"],
        [hrpPath, "hrp"],
        [legacyPath, "herdr-pocket"],
      ] as const) {
        const res = spawnSync(cmdPath, ["status", "--json"], {
          encoding: "utf8",
          env: cleanCliEnv({ HOME: fakeHome, ATMA_INVOKED_AS: "hrp", HRP_INVOKED_AS: "hrp" }),
        });
        assert.equal(res.status, 0, `${expected} failed: ${res.stderr}`);
        const parsed = JSON.parse(res.stdout) as { atmaEnv: string; hrpEnv: string; args: string[] };
        assert.equal(parsed.atmaEnv, expected);
        assert.equal(parsed.hrpEnv, expected);
        assert.deepEqual(parsed.args, ["status", "--json"]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("install-host.ps1 emits primary atma.cmd before deprecated hrp.cmd and exports ATMA_INVOKED_AS", () => {
    const ps1 = readFileSync(INSTALL_PS1, "utf8");
    const atmaIdx = ps1.indexOf('Name = "atma"');
    const hrpIdx = ps1.indexOf('Name = "hrp"');
    assert.ok(atmaIdx > 0 && hrpIdx > atmaIdx, "atma.cmd must be defined before deprecated hrp.cmd");
    assert.match(ps1, /set `"ATMA_INVOKED_AS=\$\(\$entry\.Name\)`"/);
    assert.doesNotMatch(ps1, /if not defined ATMA_INVOKED_AS/);
    assert.doesNotMatch(ps1, /if not defined HRP_INVOKED_AS/);
    assert.match(ps1, /atma up/);
    assert.match(ps1, /atma update/);
  });

  test("detectHrpCliBinary prioritizes atma over hrp on POSIX and Windows", () => {
    const tmp = mkdtempSync(join(tmpdir(), "b32-detect-atma-"));
    try {
      const posixBin = join(tmp, "posix");
      mkdirSync(posixBin, { recursive: true });
      writeFileSync(join(posixBin, "atma"), "#!/bin/sh\n", "utf8");
      writeFileSync(join(posixBin, "hrp"), "#!/bin/sh\n", "utf8");
      const hit = detectHrpCliBinary({ env: { PATH: posixBin }, platform: "darwin", homeDir: join(tmp, "empty") });
      assert.equal(hit.reachable, true);
      assert.equal(hit.cliPath, join(posixBin, "atma"));
      assert.equal(hit.legacyCliPath, join(posixBin, "hrp"));

      const winBin = join(tmp, "win");
      mkdirSync(winBin, { recursive: true });
      writeFileSync(join(winBin, "atma.cmd"), "@echo off\r\n", "utf8");
      writeFileSync(join(winBin, "hrp.cmd"), "@echo off\r\n", "utf8");
      const winHit = detectHrpCliBinary({ env: { PATH: winBin }, platform: "win32", homeDir: join(tmp, "empty") });
      assert.equal(winHit.reachable, true);
      assert.equal(winHit.cliPath, join(winBin, "atma.cmd"));
      assert.equal(winHit.legacyCliPath, join(winBin, "hrp.cmd"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("dynamic index Skill migrates primary entry to `atma` and marks existing managed legacy `hrp` skills deprecated without touching custom files", () => {
    assert.equal(ATMA_SKILL_NAME, "atma");
    assert.equal(HRP_SKILL_NAME, "atma");

    const tmp = mkdtempSync(join(tmpdir(), "b32-atma-skill-"));
    const home = join(tmp, "home");
    const cfg = join(tmp, "config.json");
    try {
      mkdirSync(join(home, ".agents"), { recursive: true });
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(cfg, JSON.stringify({ version: 1, plugins: { aiBrowser: true, computerUse: true } }), "utf8");

      const bundle = renderHrpSkillBundle({ configPath: cfg });
      assert.equal(bundle.name, "atma");
      assert.ok(bundle.lines <= 40, `atma SKILL.md must remain <= 40 lines (got ${bundle.lines})`);
      assert.match(bundle.skillMd, /^---\nname: atma\n/);
      assert.match(bundle.skillMd, /atma where/);
      assert.match(bundle.skillMd, /atma agents tell/);
      assert.match(bundle.skillMd, /atma agents reply/);
      assert.match(bundle.references["reference/platform.md"] ?? "", /atma where/);
      assert.match(bundle.references["reference/plugin-browser.md"] ?? "", /atma plugin browser mcp/);
      assert.match(bundle.references["reference/plugin-computer-use.md"] ?? "", /atma cu doctor/);
      assert.match(bundle.references["reference/catalog.md"] ?? "", /atma capabilities --json/);

      // Clean home: syncHrpSkill must still NOT auto-install
      const cleanSync = syncHrpSkill({ homeDir: home, configPath: cfg });
      assert.equal(cleanSync.syncedCount, 0);

      // Plant an existing managed legacy hrp skill in `.agents/skills/hrp` AND a custom user hrp skill in `.claude/skills/hrp`
      const legacyAgentsDir = join(home, ".agents", "skills", "hrp");
      mkdirSync(join(legacyAgentsDir, "reference"), { recursive: true });
      const oldManagedHrpSkill = stampSkill("---\nname: hrp\ndescription: old\n---\n\n# hrp — Dynamic Index Skill\n");
      const oldManagedRef = stampSkill("# hrp Platform Management\n");
      writeFileSync(join(legacyAgentsDir, "SKILL.md"), oldManagedHrpSkill, "utf8");
      writeFileSync(join(legacyAgentsDir, "reference", "platform.md"), oldManagedRef, "utf8");

      const customClaudeHrp = join(home, ".claude", "skills", "hrp", "SKILL.md");
      mkdirSync(dirname(customClaudeHrp), { recursive: true });
      writeFileSync(customClaudeHrp, "# My custom hrp notes\n", "utf8");

      // Status detects legacy-only agents install as pending sync
      const stBefore = getHrpSkillStatus({ homeDir: home, configPath: cfg });
      const agentsBefore = stBefore.targets.find((t) => t.harness === "agents");
      assert.equal(agentsBefore?.installed, true);
      assert.equal(agentsBefore?.upToDate, false);

      // syncHrpSkill migrates agents to primary `atma` skill and turns managed legacy `hrp` into deprecation stub
      const migrated = syncHrpSkill({ homeDir: home, configPath: cfg });
      assert.equal(migrated.updatedCount, 1);
      assert.equal(existsSync(join(skillDirPath("agents", home), "SKILL.md")), true);
      assert.match(readFileSync(join(skillDirPath("agents", home), "SKILL.md"), "utf8"), /^---\nname: atma\n/);
      const deprecatedStub = readFileSync(join(legacyAgentsDir, "SKILL.md"), "utf8");
      assert.match(deprecatedStub, /hrp` 已废弃，请改用 `atma/);
      assert.match(deprecatedStub, /DEPRECATED/);
      assert.equal(existsSync(join(legacyAgentsDir, "reference", "platform.md")), false, "stale managed legacy hrp reference must be pruned");

      // Install on detected harnesses does NOT overwrite custom claude hrp skill and does NOT create new hrp dir in codex
      const inst = installHrpSkillForDetectedHarnesses({ homeDir: home, configPath: cfg });
      assert.equal(inst.ok, true);
      assert.equal(existsSync(join(home, ".codex", "skills", "atma", "SKILL.md")), true);
      assert.equal(existsSync(join(home, ".codex", "skills", "hrp", "SKILL.md")), false, "fresh harness must not create new legacy hrp dir");
      assert.equal(readFileSync(customClaudeHrp, "utf8"), "# My custom hrp notes\n");

      const report = getHrpSkillStatusReport({ homeDir: home, configPath: cfg });
      assert.equal(report.allDetectedReady, true);

      // ensureExperimentalHrpCollabSkill is idempotent after install
      const auto = ensureExperimentalHrpCollabSkill({ homeDir: home, configPath: cfg });
      assert.equal(auto.enabled, true);
      assert.equal(auto.updatedCount, 0);

      // Uninstall cleans managed atma + managed legacy hrp while keeping custom claude hrp intact
      const rm = uninstallManagedHrpSkills({ homeDir: home });
      assert.ok(rm.removedCount >= 3);
      assert.equal(existsSync(join(home, ".agents", "skills", "atma")), false);
      assert.equal(existsSync(legacyAgentsDir), false);
      assert.equal(readFileSync(customClaudeHrp, "utf8"), "# My custom hrp notes\n");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("peerEnvelope / peerReplyEnvelope migrate replyVia & note to `atma`, while protocol parser accepts both `atma` and legacy `hrp`", () => {
    const id = randomUUID();
    const msgWire = peerEnvelope(id, "dev1/hc:t1", "Run targeted checks");
    const msgObj = JSON.parse(msgWire) as { replyVia: string };
    assert.equal(msgObj.replyVia, "atma agents reply <id> <text>");

    const replyWire = peerReplyEnvelope(id, "dev1/hc:t2", "All green");
    const replyObj = JSON.parse(replyWire) as { note: string };
    assert.equal(replyObj.note, "Peer reply delivered automatically; do NOT call atma agents reply on a peer_reply.");

    // Protocol parser must parse BOTH new `atma` and legacy `hrp` envelopes cleanly
    const parsedNewMsg = parsePeerProtocolEnvelope(msgWire);
    assert.equal(parsedNewMsg?.kind, "peer_message");
    assert.equal(parsedNewMsg?.id, id);

    const parsedNewReply = parsePeerProtocolEnvelope(replyWire);
    assert.equal(parsedNewReply?.kind, "peer_reply");
    assert.equal(parsedNewReply?.id, id);

    const legacyMsg = JSON.stringify({
      type: "peer_message",
      id,
      from: "dev1/hc:t1",
      text: "Legacy message",
      replyVia: "hrp agents reply <id> <text>",
    });
    const legacyReply = JSON.stringify({
      type: "peer_reply",
      replyTo: id,
      from: "dev1/hc:t2",
      text: "Legacy reply",
      note: "Peer reply delivered automatically; do NOT call hrp agents reply on a peer_reply.",
    });
    assert.equal(parsePeerProtocolEnvelope(legacyMsg)?.kind, "peer_message");
    assert.equal(parsePeerProtocolEnvelope(legacyReply)?.kind, "peer_reply");
  });
});
