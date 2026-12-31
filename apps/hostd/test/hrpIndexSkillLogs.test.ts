import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getHrpSkillStatus,
  installHrpSkill,
  renderHrpSkillBundle,
  skillDirPath,
  syncHrpSkill,
  uninstallHrpSkill,
} from "../src/hrpSkill.ts";
import {
  filterAndMergeDualLogs,
  mapRelayLogEntry,
  parseDesktopLogLine,
  parseHostdLogLine,
  parseLogLevel,
  parseLogLimit,
  parseLogSide,
  parseSinceCutoff,
  readLocalDualLogs,
  readTailLines,
  resolveLocalLogPaths,
} from "../src/dualLogs.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(HERE, "../src/cli.ts");

function runCli(args: string[], envOverrides?: Record<string, string>) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...envOverrides },
  });
}

function runCliAsync(
  args: string[],
  envOverrides?: Record<string, string>,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { ...process.env, ...envOverrides },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

describe("hrp plugin browser tri-mode home & help", () => {
  test("bare `hrp plugin browser` and `--help` render rich tri-mode guide across --human, --ai, --json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hrp-browser-cli-"));
    const cfgPath = join(tmp, "config.json");
    writeFileSync(cfgPath, JSON.stringify({ version: 1, plugins: { aiBrowser: false } }), "utf8");

    try {
      // 1) --human bare plugin home includes ANSI sections, dots, grouped commands (not flat single-line status)
      const humanRes = runCli(["plugin", "browser", "--human"], {
        HERDR_POCKET_HOME: tmp,
        NO_COLOR: "",
        FORCE_COLOR: "1",
      });
      assert.equal(humanRes.status, 0, humanRes.stderr);
      assert.match(humanRes.stdout, /\x1b\[/, "--human should emit ANSI colors");
      assert.match(humanRes.stdout, /AI 浏览器插件/);
      assert.match(humanRes.stdout, /核心操作流/);
      assert.match(humanRes.stdout, /hrp plugin browser open/);
      assert.ok(humanRes.stdout.split("\n").length > 20, "bare plugin home must render full grouped guide");

      // 2) --ai bare plugin home has zero ANSI, compact Markdown table, loop, and next commands
      const aiRes = runCli(["plugin", "browser", "--ai"], { HERDR_POCKET_HOME: tmp });
      assert.equal(aiRes.status, 0, aiRes.stderr);
      assert.doesNotMatch(aiRes.stdout, /\x1b\[/, "--ai must never emit ANSI escapes");
      assert.match(aiRes.stdout, /\| group \| verbs \| purpose \|/);
      assert.match(aiRes.stdout, /loop: open <url> -> snapshot/);
      assert.match(aiRes.stdout, /^next:/m);

      // 3) --json bare & --help & `browser --help --json` emit strict { ok, command, data, next } envelope
      for (const argv of [
        ["plugin", "browser", "--json"],
        ["plugin", "browser", "--help", "--json"],
        ["browser", "--help", "--json"],
      ]) {
        const res = runCli(argv, { HERDR_POCKET_HOME: tmp });
        assert.equal(res.status, 0, `${argv.join(" ")} stderr: ${res.stderr}`);
        const env = JSON.parse(res.stdout) as {
          ok: boolean;
          command: string;
          data: {
            plugin: { id: string; prefix: string };
            status: { enabled: boolean };
            loop: string[];
            groups: Array<{ id: string; commands: unknown[] }>;
          };
          next?: string[];
        };
        assert.equal(env.ok, true);
        assert.equal(env.data.plugin.id, "ai-browser");
        assert.equal(env.data.plugin.prefix, "hrp plugin browser");
        assert.equal(env.data.status.enabled, false);
        assert.ok(Array.isArray(env.data.loop) && env.data.loop.length >= 4);
        assert.ok(Array.isArray(env.data.groups) && env.data.groups.length >= 4);
        assert.ok(Array.isArray(env.next) && env.next.length >= 1);
      }

      // 4) status, doctor, skill respect --human / --ai / --json consistently
      const stHuman = runCli(["plugin", "browser", "status", "--human"], {
        HERDR_POCKET_HOME: tmp,
        NO_COLOR: "",
        FORCE_COLOR: "1",
      });
      assert.equal(stHuman.status, 0, stHuman.stderr);
      assert.match(stHuman.stdout, /\x1b\[/);
      assert.match(stHuman.stdout, /AI 浏览器状态/);

      const stAi = runCli(["plugin", "browser", "status", "--ai"], { HERDR_POCKET_HOME: tmp });
      assert.equal(stAi.status, 0, stAi.stderr);
      assert.doesNotMatch(stAi.stdout, /\x1b\[/);
      assert.match(stAi.stdout, /hrp plugin browser status/);

      const docJson = runCli(["plugin", "browser", "doctor", "--json"], { HERDR_POCKET_HOME: tmp });
      assert.equal(docJson.status, 0, docJson.stderr);
      const docEnv = JSON.parse(docJson.stdout) as { ok: boolean; command: string; data: { enabled: boolean } };
      assert.equal(docEnv.ok, true);
      assert.equal(docEnv.command, "plugin browser doctor");
      assert.equal(docEnv.data.enabled, false);

      const skillAi = runCli(["plugin", "browser", "skill", "--ai"], { HERDR_POCKET_HOME: tmp });
      assert.equal(skillAi.status, 0, skillAi.stderr);
      assert.match(skillAi.stdout.trim(), /\[herdr-pocket:browser:skill\] end of guide$/);

      const skillJson = runCli(["plugin", "browser", "skill", "--json"], { HERDR_POCKET_HOME: tmp });
      assert.equal(skillJson.status, 0, skillJson.stderr);
      const skillEnv = JSON.parse(skillJson.stdout) as { ok: boolean; command: string; data: { guide: string } };
      assert.equal(skillEnv.ok, true);
      assert.equal(skillEnv.command, "plugin browser skill");
      assert.match(skillEnv.data.guide, /\[herdr-pocket:browser:skill\] end of guide/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("dynamic impeccable/xcu-style hrp index Skill + syncHrpSkill + config hook", () => {
  test("SKILL.md stays <= 40 lines with negative triggers, writes reference/*.md, and syncHrpSkill never auto-installs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hrp-dyn-skill-"));
    const home = join(tmp, "home");
    const cfgPath = join(tmp, "config.json");

    try {
      mkdirSync(join(home, ".claude"), { recursive: true });
      mkdirSync(join(home, ".codex"), { recursive: true });
      mkdirSync(join(home, ".gemini"), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ version: 1, plugins: { aiBrowser: false } }), "utf8");

      const bundleOff = renderHrpSkillBundle({ configPath: cfgPath });
      assert.ok(bundleOff.lines <= 40, `SKILL.md must stay <= 40 lines (got ${bundleOff.lines})`);
      assert.match(bundleOff.skillMd, /Do NOT trigger for general coding/i);
      assert.match(bundleOff.skillMd, /reference\/platform\.md/);
      assert.match(bundleOff.skillMd, /reference\/plugin-browser\.md/);
      assert.match(bundleOff.skillMd, /reference\/catalog\.md/);
      assert.match(bundleOff.skillMd, /\| disabled \|/);

      // 1) syncHrpSkill on clean home MUST NEVER auto-install
      const drySync = syncHrpSkill({ homeDir: home, configPath: cfgPath });
      assert.equal(drySync.syncedCount, 0);
      assert.equal(drySync.updatedCount, 0);
      assert.ok(drySync.targets.every((t) => t.status === "skipped"));
      assert.equal(getHrpSkillStatus({ homeDir: home, configPath: cfgPath }).installedCount, 0);

      // 2) Install ONLY to agents + claude
      const inst = installHrpSkill({ homeDir: home, harness: "agents,claude", configPath: cfgPath });
      assert.equal(inst.targets.length, 2);
      for (const h of ["agents", "claude"] as const) {
        const dir = skillDirPath(h, home);
        assert.ok(existsSync(join(dir, "SKILL.md")));
        assert.ok(existsSync(join(dir, "reference/platform.md")));
        assert.ok(existsSync(join(dir, "reference/plugin-browser.md")));
        assert.ok(existsSync(join(dir, "reference/catalog.md")));
        assert.match(readFileSync(join(dir, "reference/plugin-browser.md"), "utf8"), /disabled/);
      }
      assert.equal(existsSync(join(skillDirPath("codex", home), "SKILL.md")), false);
      assert.equal(existsSync(join(skillDirPath("gemini", home), "SKILL.md")), false);

      // 3) Plant a stale managed reference file AND an unrelated user note file
      const claudeRefDir = join(skillDirPath("claude", home), "reference");
      writeFileSync(join(claudeRefDir, "plugin-obsolete.md"), "old", "utf8");
      writeFileSync(join(claudeRefDir, "user-custom-note.md"), "keep me", "utf8");

      // 4) Flip plugins.aiBrowser -> true; status detects outdated, sync updates ONLY installed targets
      writeFileSync(cfgPath, JSON.stringify({ version: 1, plugins: { aiBrowser: true } }), "utf8");
      const beforeSync = getHrpSkillStatus({ homeDir: home, configPath: cfgPath });
      assert.equal(beforeSync.installedCount, 2);
      assert.ok(beforeSync.targets.filter((t) => t.installed).every((t) => !t.upToDate));

      const synced = syncHrpSkill({ homeDir: home, configPath: cfgPath });
      assert.equal(synced.syncedCount, 2);
      assert.equal(synced.updatedCount, 2);
      assert.equal(synced.targets.find((t) => t.harness === "codex")?.status, "skipped");
      assert.equal(synced.targets.find((t) => t.harness === "gemini")?.status, "skipped");
      assert.equal(existsSync(join(skillDirPath("codex", home), "SKILL.md")), false);
      assert.equal(existsSync(join(claudeRefDir, "plugin-obsolete.md")), false, "stale managed ref should be pruned");
      assert.equal(existsSync(join(claudeRefDir, "user-custom-note.md")), true, "unrelated user file must stay intact");

      const claudeSkill = readFileSync(join(skillDirPath("claude", home), "SKILL.md"), "utf8");
      assert.ok(claudeSkill.trimEnd().split("\n").length <= 40);
      assert.match(claudeSkill, /\| enabled \|/);
      assert.match(readFileSync(join(claudeRefDir, "plugin-browser.md"), "utf8"), /\*\*enabled\*\*/);
      assert.match(readFileSync(join(claudeRefDir, "catalog.md"), "utf8"), /\| ai-browser \| browser \|.*\| enabled \|/);

      // Idempotent second sync
      const secondSync = syncHrpSkill({ homeDir: home, configPath: cfgPath });
      assert.equal(secondSync.syncedCount, 2);
      assert.equal(secondSync.updatedCount, 0);
      assert.ok(secondSync.targets.filter((t) => t.status !== "skipped").every((t) => t.status === "unchanged"));

      // 5) Uninstall cleans SKILL.md + managed reference/*.md + empty dirs (and preserves unrelated user file)
      const rmAgents = uninstallHrpSkill({ homeDir: home, harness: "agents" });
      assert.equal(rmAgents.removedCount, 1);
      assert.equal(existsSync(skillDirPath("agents", home)), false, "empty skill dir should be removed");

      const rmClaude = uninstallHrpSkill({ homeDir: home, harness: "claude" });
      assert.equal(rmClaude.removedCount, 1);
      assert.equal(existsSync(join(skillDirPath("claude", home), "SKILL.md")), false);
      assert.equal(existsSync(join(claudeRefDir, "platform.md")), false);
      assert.equal(existsSync(join(claudeRefDir, "user-custom-note.md")), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("`hrp config set plugins.aiBrowser` auto-syncs already-installed skills and never auto-installs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "hrp-cfg-sync-"));
    const home = join(tmp, "home");
    const cfgDir = join(tmp, "pocket-home");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config.json");
    const env = { HRP_SKILL_HOME: home, HERDR_POCKET_HOME: cfgDir };

    try {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(cfgPath, JSON.stringify({ version: 1, plugins: { aiBrowser: false } }), "utf8");

      // Before install: `hrp config set plugins.aiBrowser true` must NOT install skill
      const setBefore = runCli(["config", "set", "plugins.aiBrowser", "true"], env);
      assert.equal(setBefore.status, 0, setBefore.stderr);
      assert.equal(setBefore.stdout.trim(), "plugins.aiBrowser = true");
      assert.equal(getHrpSkillStatus({ homeDir: home, configPath: cfgPath }).installedCount, 0);

      // Opt-in install to agents only
      const inst = runCli(["skill", "install", "--harness", "agents", "--json"], env);
      assert.equal(inst.status, 0, inst.stderr);
      assert.match(readFileSync(join(skillDirPath("agents", home), "SKILL.md"), "utf8"), /\| enabled \|/);

      // Toggle off via `hrp config set plugins.aiBrowser false` -> auto-syncs agents, leaves claude uninstalled!
      const setOff = runCli(["config", "set", "plugins.aiBrowser", "false"], env);
      assert.equal(setOff.status, 0, setOff.stderr);
      assert.equal(setOff.stdout.trim(), "plugins.aiBrowser = false");
      assert.match(readFileSync(join(skillDirPath("agents", home), "SKILL.md"), "utf8"), /\| disabled \|/);
      assert.equal(existsSync(join(skillDirPath("claude", home), "SKILL.md")), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("dual-side `hrp logs` correlation, filtering, redaction & chaos bounds", () => {
  test("resolveLocalLogPaths resolves macOS, Linux XDG, and Windows AppData paths accurately", () => {
    const mac = resolveLocalLogPaths({ platform: "darwin", homeDir: "/Users/demo", env: {} });
    assert.equal(mac.desktopPath, "/Users/demo/Library/Logs/dev.crosery.herdrpocket.desktop/herdr-pocket-desktop.log");
    assert.equal(mac.hostdPaths[0], "/Users/demo/.local/state/atmamis/hostd.log");
    assert.ok(mac.hostdPaths.includes("/Users/demo/.local/state/herdr-pocket/hostd.log"));
    assert.ok(mac.hostdPaths.includes("/Users/demo/Library/Logs/atmamis/hostd.log"));
    assert.ok(mac.hostdPaths.includes("/Users/demo/Library/Logs/herdr-pocket/hostd.log"));

    const linux = resolveLocalLogPaths({
      platform: "linux",
      homeDir: "/home/demo",
      env: { XDG_DATA_HOME: "/xdg/data", XDG_STATE_HOME: "/xdg/state" },
    });
    assert.equal(linux.desktopPath, "/xdg/data/dev.crosery.herdrpocket.desktop/logs/herdr-pocket-desktop.log");
    assert.equal(linux.hostdPaths[0], "/xdg/state/atmamis/hostd.log");
    assert.ok(linux.hostdPaths.includes("/xdg/state/herdr-pocket/hostd.log"));

    const win = resolveLocalLogPaths({
      platform: "win32",
      homeDir: "C:\\Users\\demo",
      env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
    });
    assert.equal(win.desktopPath, "C:\\Users\\demo\\AppData\\Local\\dev.crosery.herdrpocket.desktop\\logs\\herdr-pocket-desktop.log");
    assert.equal(win.hostdPaths[0], "C:\\Users\\demo\\AppData\\Local\\atmamis\\hostd.log");
    assert.ok(win.hostdPaths.includes("C:\\Users\\demo\\AppData\\Local\\herdr-pocket\\hostd.log"));
  });

  test("merges desktop + hostd + relay entries in chronological order, redacts secrets, and bounds large files", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "hrp-dual-logs-"));
    const desktopLog = join(tmp, "herdr-pocket-desktop.log");
    const hostdLog = join(tmp, "hostd.log");
    const hostdCfgDir = join(tmp, "cfg");
    mkdirSync(hostdCfgDir, { recursive: true });

    const now = Date.now();
    const secretToken = "hp_super_secret_token_987654321";

    // Write local desktop NDJSON + malformed line + embedded secret
    writeFileSync(
      desktopLog,
      [
        JSON.stringify({
          ts: now - 30_000,
          level: "info",
          src: "web",
          kind: "ui.page",
          msg: "page.enter settings/machines",
          data: { token: secretToken, pagePath: "settings/machines" },
        }),
        "{not-valid-json-line with Bearer secret_abcdef123456",
        JSON.stringify({
          ts: now - 10_000,
          level: "error",
          src: "native",
          kind: "ui.page.crash",
          msg: `failed fetch ?token=${secretToken}`,
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Write local hostd plain-text + JSON lines
    const tsHost = new Date(now - 20_000).toISOString();
    writeFileSync(
      hostdLog,
      [
        `${tsHost} [hostd] warn: reconnect timeout sk-secretkey1234567890`,
        JSON.stringify({ ts: now - 5_000, level: "warn", kind: "ui.page.sync", msg: "hostd saw sync" }),
      ].join("\n") + "\n",
      "utf8",
    );

    // Mock Relay `/v1/logs` HTTP server
    let seenAuth = "";
    const srv = createServer((req, res) => {
      if ((req.url ?? "").startsWith("/v1/logs")) {
        seenAuth = req.headers.authorization ?? "";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            entries: [
              {
                id: 42,
                ts: now - 15_000,
                level: "warn",
                source: "viewer",
                device: "dev-phone",
                deviceName: "iPhone",
                kind: "ui.page.mobile",
                msg: `relay saw Authorization: Bearer ${secretToken}`,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const port = (srv.address() as AddressInfo).port;

    try {
      // Pure unit verification of local read + merge + redaction
      const localRead = readLocalDualLogs({
        env: { HRP_DESKTOP_LOG_PATH: desktopLog, HRP_HOSTD_LOG_PATH: hostdLog },
      });
      const relayMapped = mapRelayLogEntry({
        id: 42,
        ts: now - 15_000,
        level: "warn",
        source: "viewer",
        device: "dev-phone",
        deviceName: "iPhone",
        kind: "ui.page.mobile",
        msg: `relay saw Bearer ${secretToken}`,
      });
      const merged = filterAndMergeDualLogs([localRead.entries, [relayMapped]], {
        cutoffMs: parseSinceCutoff("15m", now),
        kind: "ui.page",
        limit: 50,
      });
      assert.equal(merged.length, 4);
      assert.deepEqual(
        merged.map((e) => e.source),
        ["desktop", "relay", "desktop", "hostd"],
      );
      assert.ok(merged[0]!.ts <= merged[1]!.ts && merged[1]!.ts <= merged[2]!.ts && merged[2]!.ts <= merged[3]!.ts);
      const serialized = JSON.stringify(merged);
      assert.doesNotMatch(serialized, new RegExp(secretToken), "Secret token must NEVER leak into logs");

      // CLI end-to-end with real loopback Relay + local files
      writeFileSync(
        join(hostdCfgDir, "hostd.json"),
        JSON.stringify({ server: `http://127.0.0.1:${port}`, token: secretToken, deviceId: "dev-mac", name: "Mac" }),
        "utf8",
      );

      const cliRes = await runCliAsync(["logs", "--side", "both", "--since", "15m", "--kind", "ui.page", "--limit", "10", "--json"], {
        HERDR_POCKET_HOME: hostdCfgDir,
        HRP_DESKTOP_LOG_PATH: desktopLog,
        HRP_HOSTD_LOG_PATH: hostdLog,
      });
      assert.equal(cliRes.status, 0, cliRes.stderr);
      assert.equal(seenAuth, `Bearer ${secretToken}`, "Relay request must authenticate via Bearer token");
      assert.doesNotMatch(cliRes.stdout, new RegExp(secretToken), "CLI stdout must NEVER print Bearer token");
      const envJson = JSON.parse(cliRes.stdout) as {
        ok: boolean;
        command: string;
        data: { side: string; entries: Array<{ source: string; ts: number }> };
      };
      assert.equal(envJson.ok, true);
      assert.equal(envJson.command, "logs");
      assert.equal(envJson.data.side, "both");
      assert.ok(envJson.data.entries.some((e) => e.source === "desktop"));
      assert.ok(envJson.data.entries.some((e) => e.source === "hostd"));
      assert.ok(envJson.data.entries.some((e) => e.source === "relay"));
      for (let i = 1; i < envJson.data.entries.length; i++) {
        assert.ok(envJson.data.entries[i - 1]!.ts <= envJson.data.entries[i]!.ts, "merged entries must be time-sorted");
      }

      // Verify --side local works with zero Relay contact + --ai produces clean Markdown table
      const localAi = runCli(["logs", "--side", "local", "--since", "15m", "--level", "warn", "--limit", "5", "--ai"], {
        HRP_DESKTOP_LOG_PATH: desktopLog,
        HRP_HOSTD_LOG_PATH: hostdLog,
      });
      assert.equal(localAi.status, 0, localAi.stderr);
      assert.doesNotMatch(localAi.stdout, /\x1b\[/);
      assert.match(localAi.stdout, /\| time \| source \| level \| kind \| message \|/);
      assert.doesNotMatch(localAi.stdout, /sk-secretkey1234567890/);
      assert.doesNotMatch(localAi.stdout, new RegExp(secretToken));

      // Verify invalid flags exit with code 2 (EXIT_USAGE)
      assert.equal(runCli(["logs", "--side", "bogus", "--json"]).status, 2);
      assert.equal(runCli(["logs", "--level", "bogus", "--json"]).status, 2);
      assert.equal(runCli(["logs", "--limit", "0", "--json"]).status, 2);
      assert.equal(runCli(["logs", "--since", "not-a-duration", "--json"]).status, 2);

      // Verify tail bounding handles >2 MB log file without OOM or slowness
      const bigLog = join(tmp, "big.log");
      const line = `${JSON.stringify({ ts: now, level: "info", kind: "stress", msg: "x".repeat(200) })}\n`;
      writeFileSync(bigLog, line.repeat(12_000), "utf8"); // ~3 MB
      const t0 = performance.now();
      const tail = readTailLines(bigLog, 64 * 1024);
      const elapsed = performance.now() - t0;
      assert.ok(tail.length > 50 && tail.length < 400, `bounded tail count=${tail.length}`);
      assert.ok(elapsed < 500, `readTailLines took ${elapsed.toFixed(1)}ms`);

      // Sanity check parsers & direct helpers
      assert.equal(parseLogSide("LOCAL"), "local");
      assert.equal(parseLogLevel("WARNING"), "warn");
      assert.equal(parseLogLimit("25"), 25);
      assert.ok(parseDesktopLogLine("plain warning: failed")?.level === "warn");
      assert.ok(parseHostdLogLine("2026-12-05 11:00:00 [browser] error: crash")?.kind === "browser");
      void seenAuth;
    } finally {
      srv.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
