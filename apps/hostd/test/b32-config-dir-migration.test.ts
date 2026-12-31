import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { defaultClientConfig } from "@herdr-pocket/protocol";
import { resolveAssistantHome } from "../src/acpAssistantRunner.ts";
import { restoreSettings, type HostConfig } from "../src/config.ts";
import { resolveLocalLogPaths } from "../src/dualLogs.ts";
import { IS_WINDOWS, configDir, stateDir } from "../src/platform.ts";
import { upstreamCheckEnabled } from "../src/upstream.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

describe("b32 hostd config dir migration, env dual-read, and installer service transition", () => {
  test("hostd platform re-exports migrate ~/.config/herdr-pocket once into ~/.config/atmamis without deleting legacy", () => {
    const fakeHome = mkdtempSync(join(tmpdir(), "hostd-b32-mig-"));
    try {
      const legacy = IS_WINDOWS
        ? join(fakeHome, "AppData", "Roaming", "herdr-pocket")
        : join(fakeHome, ".config", "herdr-pocket");
      const primary = IS_WINDOWS
        ? join(fakeHome, "AppData", "Roaming", "atmamis")
        : join(fakeHome, ".config", "atmamis");

      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, "hostd.json"), '{"server":"https://pocket.example.com","token":"abc"}\n');

      assert.equal(configDir({}, IS_WINDOWS, fakeHome), primary);
      assert.equal(readFileSync(join(primary, "hostd.json"), "utf8"), '{"server":"https://pocket.example.com","token":"abc"}\n');
      assert.equal(existsSync(join(legacy, "hostd.json")), true, "legacy dir must remain untouched");

      // State dir falls back to legacy when only legacy exists
      const legacyState = IS_WINDOWS
        ? join(fakeHome, "AppData", "Local", "herdr-pocket")
        : join(fakeHome, ".local", "state", "herdr-pocket");
      mkdirSync(legacyState, { recursive: true });
      assert.equal(stateDir({}, IS_WINDOWS, fakeHome), legacyState);
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("restoreSettings, upstreamCheckEnabled, resolveAssistantHome, and resolveLocalLogPaths prefer ATMAMIS_* over HERDR_POCKET_*", () => {
    const cfg: HostConfig = {
      server: "https://pocket.example.com",
      token: "t",
      deviceId: "d1",
      name: "demo",
    };
    const prev = {
      ATMAMIS_AUTO_RESUME: process.env.ATMAMIS_AUTO_RESUME,
      HERDR_POCKET_AUTO_RESUME: process.env.HERDR_POCKET_AUTO_RESUME,
      ATMAMIS_AUTO_RESUME_MODE: process.env.ATMAMIS_AUTO_RESUME_MODE,
      HERDR_POCKET_AUTO_RESUME_MODE: process.env.HERDR_POCKET_AUTO_RESUME_MODE,
      ATMAMIS_AUTO_CONTINUE: process.env.ATMAMIS_AUTO_CONTINUE,
      HERDR_POCKET_AUTO_CONTINUE: process.env.HERDR_POCKET_AUTO_CONTINUE,
    };
    try {
      process.env.ATMAMIS_AUTO_RESUME = "1";
      process.env.HERDR_POCKET_AUTO_RESUME = "0";
      process.env.ATMAMIS_AUTO_RESUME_MODE = "working_only";
      process.env.HERDR_POCKET_AUTO_RESUME_MODE = "working_first";
      process.env.ATMAMIS_AUTO_CONTINUE = "0";
      process.env.HERDR_POCKET_AUTO_CONTINUE = "1";
      const s1 = restoreSettings(cfg);
      assert.equal(s1.autoResume, true, "ATMAMIS_AUTO_RESUME=1 overrides legacy 0");
      assert.equal(s1.autoResumeMode, "working_only", "ATMAMIS_AUTO_RESUME_MODE wins");
      assert.equal(s1.autoContinueOnRestart, false, "ATMAMIS_AUTO_CONTINUE=0 wins");

      delete process.env.ATMAMIS_AUTO_RESUME;
      delete process.env.ATMAMIS_AUTO_RESUME_MODE;
      delete process.env.ATMAMIS_AUTO_CONTINUE;
      const s2 = restoreSettings(cfg);
      assert.equal(s2.autoResume, false, "falls back to HERDR_POCKET_AUTO_RESUME=0");
      assert.equal(s2.autoResumeMode, "working_first");
      assert.equal(s2.autoContinueOnRestart, true);
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const clientCfg = defaultClientConfig();
    assert.equal(upstreamCheckEnabled({ ATMAMIS_UPDATE_CHECK: "0", HERDR_POCKET_UPDATE_CHECK: "1" }, clientCfg), false);
    assert.equal(upstreamCheckEnabled({ ATMAMIS_UPDATE_CHECK: "1", HERDR_POCKET_UPDATE_CHECK: "0" }, clientCfg), true);
    assert.equal(upstreamCheckEnabled({ HERDR_POCKET_UPDATE_CHECK: "0" }, clientCfg), false);

    const aHomeNew = join(tmpdir(), "atmamis-assistant-new");
    const aHomeOld = join(tmpdir(), "atmamis-assistant-old");
    assert.equal(
      resolveAssistantHome({ ATMAMIS_ASSISTANT_HOME: aHomeNew, HERDR_POCKET_ASSISTANT_HOME: aHomeOld }),
      aHomeNew,
    );
    assert.equal(resolveAssistantHome({ HERDR_POCKET_ASSISTANT_HOME: aHomeOld }), aHomeOld);

    const macLogs = resolveLocalLogPaths({ platform: "darwin", homeDir: "/workspace/demo", env: {} });
    assert.equal(macLogs.hostdPaths[0], "/workspace/demo/.local/state/atmamis/hostd.log");
    assert.ok(macLogs.hostdPaths.includes("/workspace/demo/.local/state/herdr-pocket/hostd.log"));
    assert.ok(macLogs.hostdPaths.includes("/workspace/demo/Library/Logs/atmamis/hostd.log"));
    assert.ok(macLogs.hostdPaths.includes("/workspace/demo/Library/Logs/herdr-pocket/hostd.log"));
    assert.ok(macLogs.hostdPaths.includes("/tmp/atmamis-hostd.log"));
    assert.ok(macLogs.hostdPaths.includes("/tmp/herdr-pocket-hostd.log"));

    const envLogs = resolveLocalLogPaths({
      platform: "linux",
      homeDir: "/workspace/demo",
      env: { ATMAMIS_STATE: "/custom/new", HERDR_POCKET_STATE: "/custom/old" },
    });
    assert.equal(envLogs.hostdPaths[0], "/custom/new/hostd.log");
  });

  test("install-host.sh migrates legacy config dir safely and cleans up legacy launchd/systemd service names", () => {
    const shPath = join(REPO_ROOT, "scripts/install-host.sh");
    const ps1Path = join(REPO_ROOT, "scripts/install-host.ps1");
    const sh = readFileSync(shPath, "utf8");
    const ps1 = readFileSync(ps1Path, "utf8");

    assert.match(sh, /LABEL=com\.atmamis\.hostd/);
    assert.match(sh, /LEGACY_LABEL=com\.herdr-pocket\.hostd/);
    assert.match(sh, /launchctl bootout "gui\/\$uid\/\$LEGACY_LABEL"/);
    assert.match(sh, /UNIT=atmamis-hostd\.service/);
    assert.match(sh, /LEGACY_UNIT=herdr-pocket-hostd\.service/);
    assert.match(sh, /systemctl --user disable --now "\$LEGACY_UNIT"/);
    assert.match(sh, /\(atmamis\|herdr-pocket\)-/);
    assert.match(ps1, /\(atmamis\|herdr-pocket\)-/);
    assert.match(ps1, /\$env:ATMAMIS_HOME/);
    assert.match(ps1, /\$env:ATMAMIS_MIRROR/);
    assert.match(ps1, /ReparsePoint/);
    assert.match(ps1, /\[IO\.Directory\]::Move/);

    if (IS_WINDOWS) return;
    // Execute resolve_config_dir() directly from scripts/install-host.sh in an isolated temp HOME
    const fakeHome = mkdtempSync(join(tmpdir(), "install-sh-mig-"));
    try {
      const legacy = join(fakeHome, ".config", "herdr-pocket");
      const primary = join(fakeHome, ".config", "atmamis");
      const outside = join(fakeHome, "outside-secret.txt");
      const outsideDir = join(fakeHome, "outside-dir");
      mkdirSync(join(legacy, "sub"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(outside, "TOP_SECRET\n");
      writeFileSync(join(outsideDir, "leak.txt"), "DIR_SECRET\n");
      writeFileSync(join(legacy, "hostd.json"), '{"server":"https://pocket.example.com"}\n', { mode: 0o600 });
      chmodSync(join(legacy, "hostd.json"), 0o600);
      writeFileSync(join(legacy, "sub", "nested.json"), '{"ok":true}\n');
      writeFileSync(join(legacy, "hostd.json.tmp.123"), "stale");
      symlinkSync(outside, join(legacy, "evil-link"));
      symlinkSync(outsideDir, join(legacy, "evil-dir-link"));

      const fnBlock = sh.slice(sh.indexOf("resolve_config_dir()"), sh.indexOf("# Mainland China"));
      const r = spawnSync("bash", ["-euo", "pipefail", "-c", `${fnBlock}\nresolve_config_dir`], {
        encoding: "utf8",
        env: { PATH: process.env.PATH, HOME: fakeHome },
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), primary);
      assert.equal(readFileSync(join(primary, "hostd.json"), "utf8"), '{"server":"https://pocket.example.com"}\n');
      assert.equal(statSync(join(primary, "hostd.json")).mode & 0o777, 0o600, "0600 file permissions preserved");
      assert.equal(readFileSync(join(primary, "sub", "nested.json"), "utf8"), '{"ok":true}\n');
      assert.equal(existsSync(join(primary, "evil-link")), false, "file symlinks must never be copied");
      assert.equal(existsSync(join(primary, "evil-dir-link")), false, "directory symlinks must never be copied");
      assert.equal(existsSync(join(primary, "hostd.json.tmp.123")), false, "transient temp files must be skipped");
      assert.equal(existsSync(join(legacy, "hostd.json")), true, "shell migration must preserve legacy directory");
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("install-host.sh resolve_config_dir handles concurrent parallel calls without nesting staging directories", async () => {
    if (IS_WINDOWS) return;
    const sh = readFileSync(join(REPO_ROOT, "scripts/install-host.sh"), "utf8");
    const fnBlock = sh.slice(sh.indexOf("resolve_config_dir()"), sh.indexOf("# Mainland China"));
    const fakeHome = mkdtempSync(join(tmpdir(), "install-sh-race-"));
    try {
      const legacy = join(fakeHome, ".config", "herdr-pocket");
      const primary = join(fakeHome, ".config", "atmamis");
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, "hostd.json"), '{"server":"https://pocket.example.com","token":"race"}\n');

      const workers = Array.from({ length: 8 }, () =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((res) => {
          const child = spawn("bash", ["-euo", "pipefail", "-c", `${fnBlock}\nresolve_config_dir`], {
            env: { PATH: process.env.PATH, HOME: fakeHome },
          });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (d) => (stdout += String(d)));
          child.stderr.on("data", (d) => (stderr += String(d)));
          child.on("close", (status) => res({ status, stdout, stderr }));
        }),
      );
      const results = await Promise.all(workers);
      for (const res of results) {
        assert.equal(res.status, 0, res.stderr);
        assert.equal(res.stdout.trim(), primary);
      }
      assert.equal(readFileSync(join(primary, "hostd.json"), "utf8"), '{"server":"https://pocket.example.com","token":"race"}\n');
      const primaryEntries = readdirSync(primary);
      assert.equal(
        primaryEntries.some((e) => e.startsWith(".atmamis-migrate")),
        false,
        `must never nest staging dir inside primary: ${JSON.stringify(primaryEntries)}`,
      );
      const cfgEntries = readdirSync(join(fakeHome, ".config"));
      assert.equal(
        cfgEntries.some((e) => e.startsWith(".atmamis-migrate")),
        false,
        `no leftover lock or staging dirs in .config: ${JSON.stringify(cfgEntries)}`,
      );
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  test("install scripts default to Crosery/atmamis with legacy Crosery/herdr-pocket fallback and portal excludes Atmamis", () => {
    const hostSh = readFileSync(join(REPO_ROOT, "scripts/install-host.sh"), "utf8");
    const hostPs1 = readFileSync(join(REPO_ROOT, "scripts/install-host.ps1"), "utf8");
    const relaySh = readFileSync(join(REPO_ROOT, "scripts/install-relay.sh"), "utf8");
    for (const [name, src] of [
      ["install-host.sh", hostSh],
      ["install-host.ps1", hostPs1],
      ["install-relay.sh", relaySh],
    ] as const) {
      assert.match(src, /Crosery\/atmamis/, `${name} defaults to Crosery/atmamis`);
      assert.match(src, /Crosery\/herdr-pocket/, `${name} keeps Crosery/herdr-pocket transition fallback`);
    }
    const osCaptureSrc = readFileSync(join(REPO_ROOT, "apps/hostd/src/portal/osCapture.ts"), "utf8");
    assert.match(osCaptureSrc, /name == "Atmamis" \|\| name == "Herdr Pocket"/);
    assert.match(osCaptureSrc, /"Atmamis", "Herdr Pocket"/);
  });
});
