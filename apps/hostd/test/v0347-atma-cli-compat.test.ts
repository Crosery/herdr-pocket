import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  brandHelpPayload,
  detectCliBin,
  formatCliCommand,
  formatCliGuide,
  resolveCliBrand,
} from "../src/cliBrand.ts";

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
    "HRP_INVOKED_AS",
    "ATMA_HOME",
    "ATMAMIS_HOME",
    "ATMA_STATE",
    "ATMAMIS_STATE",
    "HERDR_POCKET_HOME",
    "HERDR_POCKET_STATE",
  ]) {
    delete env[key];
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

describe("T-017 Atmamis CLI compatibility (atma <-> hrp <-> herdr-pocket)", () => {
  test("cliBrand.ts detects invoked binary name cleanly and preserves non-command identifiers", () => {
    assert.equal(detectCliBin("/usr/local/bin/atma", {}), "atma");
    assert.equal(detectCliBin("C:\\Users\\demo\\bin\\atma.cmd", {}), "atma");
    assert.equal(detectCliBin("/usr/local/bin/hrp", { HRP_INVOKED_AS: "atma" }), "atma");
    assert.equal(detectCliBin("/usr/local/bin/hrp", {}), "hrp");
    assert.equal(detectCliBin("/repo/apps/hostd/src/cli.ts", {}), "hrp");
    assert.equal(detectCliBin("/usr/local/bin/herdr-pocket", {}), "hrp");

    const atmaBrand = resolveCliBrand("/usr/local/bin/atma", {});
    assert.equal(atmaBrand.bin, "atma");
    assert.deepEqual(atmaBrand.aliases, ["hrp", "herdr-pocket"]);
    assert.match(atmaBrand.productTitle, /Atmamis/);

    const hrpBrand = resolveCliBrand("/usr/local/bin/hrp", {});
    assert.equal(hrpBrand.bin, "hrp");
    assert.ok(hrpBrand.aliases.includes("atma"));
    assert.ok(hrpBrand.aliases.includes("herdr-pocket"));

    // hrp mode is an exact pass-through
    const sample = "hrp tasks list --source hrp|manual · .agents/skills/hrp/SKILL.md · hrpSkill · HRP_INVOKED_AS";
    assert.equal(formatCliCommand(sample, "hrp"), sample);

    // atma mode rewrites CLI commands without corrupting enum values, skill paths, or identifiers
    const rewritten = formatCliCommand(sample, "atma");
    assert.equal(
      rewritten,
      "atma tasks list --source hrp|manual · .agents/skills/hrp/SKILL.md · hrpSkill · HRP_INVOKED_AS",
    );
    assert.equal(formatCliCommand("hrp", "atma"), "atma");
    assert.equal(formatCliCommand("\x1b[36mhrp status\x1b[0m", "atma"), "\x1b[36matma status\x1b[0m");
    assert.equal(formatCliCommand("\x1b[36mhrp\x1b[0m", "atma"), "\x1b[36matma\x1b[0m");

    const guided = formatCliGuide(
      { code: "usage", message: "unknown command", hint: "Try `hrp --help`", example: "hrp status", next: ["hrp --help"] },
      "atma",
    );
    assert.equal(guided.hint, "Try `atma --help`");
    assert.equal(guided.example, "atma status");
    assert.deepEqual(guided.next, ["atma --help"]);

    const brandedObj = brandHelpPayload(
      { command: "tasks", configKey: "plugins.aiBrowser", usage: "hrp tasks list --source hrp|manual" },
      "atma",
    );
    assert.equal(brandedObj.command, "tasks");
    assert.equal(brandedObj.configKey, "plugins.aiBrowser");
    assert.equal(brandedObj.usage, "atma tasks list --source hrp|manual");
  });

  test("package.json exposes atma alongside hrp and herdr-pocket without changing published package identity", () => {
    const pkg = JSON.parse(readFileSync(join(HOSTD_DIR, "package.json"), "utf8")) as {
      name: string;
      bin: Record<string, string>;
    };
    assert.equal(pkg.name, "@herdr-pocket/hostd");
    assert.equal(pkg.bin.hrp, "./bin/hrp");
    assert.equal(pkg.bin.atma, "./bin/atma");
    assert.equal(pkg.bin["herdr-pocket"], "./bin/herdr-pocket");
    assert.ok(existsSync(BIN_ATMA), "apps/hostd/bin/atma must exist");
    assert.ok(existsSync(BIN_HRP), "apps/hostd/bin/hrp must exist");
    assert.ok(existsSync(BIN_LEGACY), "apps/hostd/bin/herdr-pocket must exist");
    if (process.platform !== "win32") {
      assert.ok((statSync(BIN_ATMA).mode & 0o111) !== 0, "apps/hostd/bin/atma must be executable");
    }
  });

  test("end-to-end bin/atma, symlink atma, and bin/hrp share identical structure and exit codes", { skip: process.platform === "win32" }, () => {
    const tmp = mkdtempSync(join(tmpdir(), "atma-cli-e2e-"));
    try {
      const isolatedHome = join(tmp, "pocket-home");
      const symAtma = join(tmp, "atma");
      symlinkSync(BIN_ATMA, symAtma);
      const env = cleanCliEnv({ HERDR_POCKET_HOME: isolatedHome, HOME: tmp });

      // 1) --version & --version --json
      const vAtma = spawnSync(BIN_ATMA, ["--version"], { encoding: "utf8", env });
      const vHrp = spawnSync(BIN_HRP, ["--version"], { encoding: "utf8", env });
      const vSym = spawnSync(symAtma, ["--version", "--json"], { encoding: "utf8", env });
      assert.equal(vAtma.status, 0, vAtma.stderr);
      assert.equal(vHrp.status, 0, vHrp.stderr);
      assert.equal(vSym.status, 0, vSym.stderr);
      assert.equal(vAtma.stdout.trim(), vHrp.stdout.trim());
      const vSymJson = JSON.parse(vSym.stdout) as { ok: boolean; data: { version: string; bin: string; aliases: string[] } };
      assert.equal(vSymJson.ok, true);
      assert.equal(vSymJson.data.version, vHrp.stdout.trim());
      assert.equal(vSymJson.data.bin, "atma");
      assert.deepEqual(vSymJson.data.aliases, ["hrp", "herdr-pocket"]);

      // 2) --help (--ai and --json)
      const helpAtmaAi = spawnSync(BIN_ATMA, ["--help", "--ai"], { encoding: "utf8", env });
      const helpHrpAi = spawnSync(BIN_HRP, ["--help", "--ai"], { encoding: "utf8", env });
      assert.equal(helpAtmaAi.status, 0, helpAtmaAi.stderr);
      assert.equal(helpHrpAi.status, 0, helpHrpAi.stderr);
      assert.match(helpAtmaAi.stdout, /^atma v/);
      assert.match(helpAtmaAi.stdout, /Where am I\? atma where/);
      assert.match(helpHrpAi.stdout, /^hrp v/);
      assert.match(helpHrpAi.stdout, /Where am I\? hrp where/);

      const helpAtmaJson = spawnSync(BIN_ATMA, ["--help", "--json"], { encoding: "utf8", env });
      assert.equal(helpAtmaJson.status, 0, helpAtmaJson.stderr);
      const helpParsed = JSON.parse(helpAtmaJson.stdout) as { ok: boolean; data: { bin: string; aliases: string[] }; next: string[] };
      assert.equal(helpParsed.ok, true);
      assert.equal(helpParsed.data.bin, "atma");
      assert.deepEqual(helpParsed.data.aliases, ["hrp", "herdr-pocket"]);
      assert.ok(helpParsed.next.every((s) => s.startsWith("atma ")));

      // 3) status --json
      const stAtma = spawnSync(BIN_ATMA, ["status", "--json"], { encoding: "utf8", env });
      const stHrp = spawnSync(BIN_HRP, ["status", "--json"], { encoding: "utf8", env });
      assert.equal(stAtma.status, 0, stAtma.stderr);
      assert.equal(stHrp.status, 0, stHrp.stderr);
      const stAtmaJson = JSON.parse(stAtma.stdout) as { ok: boolean; command: string; data: { configured: boolean }; next: string[] };
      const stHrpJson = JSON.parse(stHrp.stdout) as { ok: boolean; command: string; data: { configured: boolean }; next: string[] };
      assert.equal(stAtmaJson.ok, true);
      assert.equal(stAtmaJson.command, "status");
      assert.deepEqual(stAtmaJson.data, stHrpJson.data);
      assert.equal(stAtmaJson.next[0], "atma up --server <url>");
      assert.equal(stHrpJson.next[0], "hrp up --server <url>");

      // 4) capabilities --json
      const capAtma = spawnSync(symAtma, ["capabilities", "--json"], { encoding: "utf8", env });
      const capHrp = spawnSync(BIN_HRP, ["capabilities", "--json"], { encoding: "utf8", env });
      assert.equal(capAtma.status, 0, capAtma.stderr);
      assert.equal(capHrp.status, 0, capHrp.stderr);
      const capAtmaJson = JSON.parse(capAtma.stdout) as { ok: boolean; data: { cli: string; aliases: string[]; commands: unknown[]; plugins: Array<{ id: string; prefix: string }> } };
      const capHrpJson = JSON.parse(capHrp.stdout) as { ok: boolean; data: { cli: string; aliases: string[]; commands: unknown[]; plugins: Array<{ id: string; prefix: string }> } };
      assert.equal(capAtmaJson.ok, true);
      assert.equal(capAtmaJson.data.cli, "atma");
      assert.deepEqual(capAtmaJson.data.aliases, ["hrp", "herdr-pocket"]);
      assert.equal(capHrpJson.data.cli, "hrp");
      assert.ok(capHrpJson.data.aliases.includes("herdr-pocket"));
      assert.ok(capHrpJson.data.aliases.includes("atma"));
      assert.equal(capAtmaJson.data.commands.length, capHrpJson.data.commands.length);
      assert.ok(capAtmaJson.data.plugins.some((p) => p.id === "ai-browser" && p.prefix === "atma plugin browser"));

      // 5) Help parity for `atma help <cmd>` === `atma <cmd> --help`
      for (const [lhs, rhs] of [
        [["help", "where", "--ai"], ["where", "--help", "--ai"]],
        [["help", "split", "--json"], ["split", "--help", "--json"]],
        [["help", "agents", "read", "--ai"], ["agents", "read", "--help", "--ai"]],
        [["help", "tasks", "--json"], ["tasks", "--help", "--json"]],
      ] as Array<[string[], string[]]>) {
        const a = spawnSync(BIN_ATMA, lhs, { encoding: "utf8", env });
        const b = spawnSync(BIN_ATMA, rhs, { encoding: "utf8", env });
        assert.equal(a.status, 0, a.stderr);
        assert.equal(b.status, 0, b.stderr);
        assert.equal(a.stdout, b.stdout, `atma help parity mismatch for ${lhs.join(" ")}`);
        assert.match(a.stdout, /atma /);
      }

      // 6) Unknown command echoes `atma` in guidance while exiting with EXIT_USAGE (2)
      const badAtma = spawnSync(BIN_ATMA, ["nonexistent-cmd-xyz", "--json"], { encoding: "utf8", env });
      assert.equal(badAtma.status, 2);
      const badAtmaJson = JSON.parse(badAtma.stdout) as { ok: boolean; error: { code: string }; next: string[] };
      assert.equal(badAtmaJson.ok, false);
      assert.equal(badAtmaJson.error.code, "usage");
      assert.ok(badAtmaJson.next.some((s) => s.includes("atma")), "unknown command guidance should echo atma");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("install-host.sh passes bash -n and creates hrp, herdr-pocket, and atma pointing to the same CLI in an isolated temp dir", { skip: process.platform === "win32" }, () => {
    const syntax = spawnSync("bash", ["-n", INSTALL_SH], { encoding: "utf8" });
    assert.equal(syntax.status, 0, `bash -n scripts/install-host.sh failed: ${syntax.stderr}`);

    const tmp = mkdtempSync(join(tmpdir(), "atma-install-drill-"));
    try {
      const stageDir = join(tmp, "stage", "herdr-pocket-0.0.0-test");
      mkdirSync(join(stageDir, "apps", "hostd", "src"), { recursive: true });
      writeFileSync(join(stageDir, "package.json"), JSON.stringify({ name: "herdr-pocket", version: "0.0.0-test" }));
      writeFileSync(
        join(stageDir, "apps", "hostd", "src", "cli.ts"),
        `console.log(JSON.stringify({ invokedAs: process.env.HRP_INVOKED_AS ?? "", args: process.argv.slice(2) }));\n`,
      );
      const bundle = join(tmp, "herdr-pocket-0.0.0-test.tar.gz");
      const tarRes = spawnSync("tar", ["-czf", bundle, "-C", join(tmp, "stage"), "herdr-pocket-0.0.0-test"], {
        encoding: "utf8",
      });
      assert.equal(tarRes.status, 0, tarRes.stderr);

      const fakeHome = join(tmp, "home");
      const installDir = join(tmp, "install-root");
      mkdirSync(fakeHome, { recursive: true });

      const inst = spawnSync(
        "bash",
        [INSTALL_SH, "--source", bundle, "--dir", installDir, "--no-service"],
        {
          encoding: "utf8",
          env: cleanCliEnv({
            HOME: fakeHome,
            PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
          }),
        },
      );
      assert.equal(inst.status, 0, `install-host.sh drill failed:\nstdout: ${inst.stdout}\nstderr: ${inst.stderr}`);

      const binDir = join(fakeHome, ".local", "bin");
      const hrpPath = join(binDir, "hrp");
      const atmaPath = join(binDir, "atma");
      const legacyPath = join(binDir, "herdr-pocket");

      assert.ok(existsSync(atmaPath), "atma primary shim must be installed");
      assert.equal(lstatSync(atmaPath).isSymbolicLink(), false, "atma must be the primary executable shim");
      assert.equal(lstatSync(hrpPath).isSymbolicLink(), true, "hrp must be a deprecated compatibility symlink");
      assert.equal(readlinkSync(hrpPath), "atma", "hrp symlink must point to atma");
      assert.equal(lstatSync(legacyPath).isSymbolicLink(), true, "herdr-pocket must remain a symlink");
      assert.equal(readlinkSync(legacyPath), "atma", "herdr-pocket symlink must point to atma");

      for (const [cmdPath, expectedName] of [
        [hrpPath, "hrp"],
        [atmaPath, "atma"],
        [legacyPath, "herdr-pocket"],
      ] as const) {
        const out = spawnSync(cmdPath, ["status", "--json"], { encoding: "utf8", env: cleanCliEnv({ HOME: fakeHome }) });
        assert.equal(out.status, 0, `${expectedName} failed: ${out.stderr}`);
        const parsed = JSON.parse(out.stdout) as { invokedAs: string; args: string[] };
        assert.equal(parsed.invokedAs, expectedName);
        assert.deepEqual(parsed.args, ["status", "--json"]);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("install scripts preserve legacy repo, service identifiers, and add Windows atma.cmd shim", () => {
    const shSrc = readFileSync(INSTALL_SH, "utf8");
    const ps1Src = readFileSync(INSTALL_PS1, "utf8");

    // Phase 2 rebrand: primary repo moves to atmamis/atmamis with legacy Crosery/herdr-pocket fallback, service names move to Atmamis with legacy cleanup, dual-read archives
    assert.match(shSrc, /REPO="\$\{ATMAMIS_REPO:-\$\{HERDR_POCKET_REPO:-atmamis\/atmamis\}\}"/);
    assert.match(shSrc, /LEGACY_REPO="Crosery\/herdr-pocket"/);
    assert.match(shSrc, /LABEL=com\.atmamis\.hostd/);
    assert.match(shSrc, /LEGACY_LABEL=com\.herdr-pocket\.hostd/);
    assert.match(shSrc, /UNIT=atmamis-hostd\.service/);
    assert.match(shSrc, /LEGACY_UNIT=herdr-pocket-hostd\.service/);
    assert.match(shSrc, /atmamis-\$ver\.tar\.gz/);
    assert.match(shSrc, /herdr-pocket-\$ver\.tar\.gz/);
    assert.match(shSrc, /ATMA_HOME/);
    assert.match(shSrc, /ATMAMIS_HOME/);

    assert.match(ps1Src, /Crosery\/herdr-pocket/);
    assert.match(ps1Src, /atmamis-\$ver\.tar\.gz/);
    assert.match(ps1Src, /herdr-pocket-\$ver\.tar\.gz/);
    assert.match(ps1Src, /Name = "hrp"/);
    assert.match(ps1Src, /Name = "atma"/);
    assert.match(ps1Src, /Name = "herdr-pocket"/);
    assert.match(ps1Src, /HRP_INVOKED_AS/);
    assert.match(ps1Src, /ATMA_HOME/);
    assert.match(ps1Src, /ATMAMIS_HOME/);
  });
});
