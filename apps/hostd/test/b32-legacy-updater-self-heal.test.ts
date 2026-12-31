import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { trySelfHealHostdService } from "../src/hostdServiceHeal.ts";
import { serviceIsOwner } from "../src/hostdWatchdog.ts";
import { sanitizeInstallerDiagnostics } from "../src/stageTool.ts";
import { ToolUpdateManager, type ToolUpdateDeps } from "../src/toolUpdate.ts";

const unix = process.platform !== "win32";
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const makeFakeBinary = (id: string, version: string) =>
  `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${id} ${version}'; exit 0; fi\nexit 0\n`;

function createManagedInstallFixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "b32-hostd-heal-"));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const home = join(base, "home");
  const root = join(home, ".local/share/herdr-pocket");
  const releaseDir = join(root, "releases/0.3.46-beta.16");
  const cliFile = join(releaseDir, "apps/hostd/src/cli.ts");
  mkdirSync(dirname(cliFile), { recursive: true });
  mkdirSync(join(releaseDir, "apps/hostd/bin"), { recursive: true });
  writeFileSync(cliFile, "// hostd cli stub\n");
  writeFileSync(join(releaseDir, "apps/hostd/bin/atma"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  symlinkSync("releases/0.3.46-beta.16", join(root, "current"));
  return { base, home, root, releaseDir };
}

test("serviceIsOwner accepts atma/atmamis entrypoints under current while still rejecting pinned releases", { skip: !unix }, (t) => {
  const { root } = createManagedInstallFixture(t);
  const cli = join(root, "current/apps/hostd/src/cli.ts");
  const atmaBin = join(root, "current/apps/hostd/bin/atma");
  const atmamisBin = join(root, "current/apps/hostd/bin/atmamis");
  const pinnedCli = join(root, "releases/0.3.46-beta.16/apps/hostd/src/cli.ts");

  const darwinOut = (entry: string) =>
    [
      "state = running",
      "pid = 4242",
      "properties = keepalive | run at load",
      "arguments = {",
      `  ${entry}`,
      "  run",
      "}",
    ].join("\n");

  assert.equal(serviceIsOwner("darwin", darwinOut(atmaBin), cli, 4242), true);
  assert.equal(serviceIsOwner("darwin", darwinOut(atmamisBin), cli, 4242), true);
  assert.equal(serviceIsOwner("darwin", darwinOut(pinnedCli), cli, 4242), false);

  const linuxOut = (entry: string) =>
    `MainPID=4242\nActiveState=active\nRestart=always\nExecStart={ path=${entry} ; argv[]=${entry} run }\n`;
  assert.equal(serviceIsOwner("linux", linuxOut(atmaBin), cli, 4242), true);
  assert.equal(serviceIsOwner("linux", linuxOut(pinnedCli), cli, 4242), false);
});

test("trySelfHealHostdService repairs pinned beta.16 macOS LaunchAgent plist and legacy com.atmamis.hostd cleanly", { skip: !unix }, async (t) => {
  const { home, root, releaseDir } = createManagedInstallFixture(t);
  const agentsDir = join(home, "Library/LaunchAgents");
  mkdirSync(agentsDir, { recursive: true });
  const plistPath = join(agentsDir, "com.herdr-pocket.hostd.plist");

  // Beta.16 pinned plist pointing to releases/0.3.46-beta.16 without KeepAlive or HOME
  writeFileSync(
    plistPath,
    `<plist><dict><key>Label</key><string>com.herdr-pocket.hostd</string><key>ProgramArguments</key><array><string>/usr/local/bin/node</string><string>${root}/releases/0.3.46-beta.16/apps/hostd/src/cli.ts</string><string>run</string></array></dict></plist>`,
  );

  const res = await trySelfHealHostdService(root, 4242, {
    platform: "darwin",
    home,
    appRoot: releaseDir,
    execPath: "/usr/local/bin/node",
    uid: 501,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    run: async () => {
      throw new Error("not loaded");
    },
  });

  assert.equal(res.repaired, true);
  assert.equal(res.serviceId, "com.herdr-pocket.hostd");
  const updated = readFileSync(plistPath, "utf8");
  assert.match(updated, /current\/apps\/hostd\/src\/cli\.ts/);
  assert.match(updated, /<key>KeepAlive<\/key><true\/>/);
  assert.match(updated, /<key>HOME<\/key><string>/);

  // Second pass is idempotent no-op
  const second = await trySelfHealHostdService(root, 4242, {
    platform: "darwin",
    home,
    appRoot: releaseDir,
    execPath: "/usr/local/bin/node",
    uid: 501,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    run: async () => {
      throw new Error("not loaded");
    },
  });
  assert.equal(second.repaired, false);
  assert.equal(second.reason, "plist already healthy");

  // If launchctl reports com.atmamis.hostd owns our pid, self-heal repairs com.atmamis.hostd.plist
  const aliasRes = await trySelfHealHostdService(root, 4242, {
    platform: "darwin",
    home,
    appRoot: releaseDir,
    execPath: "/usr/local/bin/node",
    uid: 501,
    env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
    run: async (_cmd, args) => {
      if (args[1]?.endsWith("com.atmamis.hostd")) {
        return { stdout: "state = running\npid = 4242\n", stderr: "" };
      }
      throw new Error("not loaded");
    },
  });
  assert.equal(aliasRes.repaired, true);
  assert.equal(aliasRes.serviceId, "com.atmamis.hostd");
  assert.match(readFileSync(join(agentsDir, "com.atmamis.hostd.plist"), "utf8"), /current\/apps\/hostd\/src\/cli\.ts/);
});

test("trySelfHealHostdService repairs pinned Linux systemd user unit and strictly refuses git checkouts or unrelated plists", { skip: !unix }, async (t) => {
  const { base, home, root, releaseDir } = createManagedInstallFixture(t);
  const unitDir = join(home, ".config/systemd/user");
  mkdirSync(unitDir, { recursive: true });
  const unitPath = join(unitDir, "herdr-pocket-hostd.service");
  writeFileSync(
    unitPath,
    `[Service]\nExecStart=/usr/bin/node ${root}/releases/0.3.46-beta.16/apps/hostd/src/cli.ts run\nRestart=on-failure\n`,
  );

  const calls: string[] = [];
  const linuxRes = await trySelfHealHostdService(root, 9001, {
    platform: "linux",
    home,
    appRoot: releaseDir,
    execPath: "/usr/bin/node",
    env: { PATH: "/usr/bin:/bin" },
    run: async (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      return { stdout: "", stderr: "" };
    },
  });
  assert.equal(linuxRes.repaired, true);
  const unitText = readFileSync(unitPath, "utf8");
  assert.match(unitText, /current\/apps\/hostd\/src\/cli\.ts/);
  assert.match(unitText, /Restart=always/);
  assert.match(unitText, /Environment="HOME=/);
  assert.ok(calls.some((c) => c.includes("daemon-reload")));

  // Refuses unrelated external plist
  const agentsDir = join(home, "Library/LaunchAgents");
  mkdirSync(agentsDir, { recursive: true });
  const unrelatedPlist = join(agentsDir, "com.herdr-pocket.hostd.plist");
  writeFileSync(unrelatedPlist, "<plist><dict><string>/opt/custom-daemon/run</string></dict></plist>");
  const refusedCustom = await trySelfHealHostdService(root, 4242, {
    platform: "darwin",
    home,
    appRoot: releaseDir,
    execPath: "/usr/local/bin/node",
    uid: 501,
    run: async () => {
      throw new Error("not loaded");
    },
  });
  assert.equal(refusedCustom.repaired, false);
  assert.match(refusedCustom.reason, /outside managed install root/);

  // Refuses root outside user home
  const outsideHome = join(base, "other-home");
  mkdirSync(outsideHome, { recursive: true });
  const refusedOutside = await trySelfHealHostdService(root, 4242, {
    platform: "darwin",
    home: outsideHome,
    appRoot: releaseDir,
  });
  assert.equal(refusedOutside.repaired, false);
  assert.match(refusedOutside.reason, /outside user home/);

  // Refuses .git source checkout
  mkdirSync(join(root, ".git"), { recursive: true });
  const refusedGit = await trySelfHealHostdService(root, 4242, {
    platform: "darwin",
    home,
    appRoot: releaseDir,
  });
  assert.equal(refusedGit.repaired, false);
  assert.match(refusedGit.reason, /git checkout/);
});

function createHcBundleFixture(
  t: TestContext,
  opts: {
    failPrimaryManifest?: boolean;
    failInstallAttempts?: number;
    installStderr?: string;
    installStdout?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "b32-hc-stage-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const binDir = join(home, ".local/bin");
  const binary = join(binDir, "herdr-core");
  mkdirSync(binDir, { recursive: true });

  const oldVer = "0.14.0";
  const nextVer = "0.14.1";
  const macApp = join(home, ".local/share/herdr-core/active/Herdr Core.app");
  const rel = "Contents/MacOS/herdr-core";
  const actual = join(macApp, rel);
  mkdirSync(dirname(actual), { recursive: true });
  writeFileSync(actual, makeFakeBinary("herdr-core", oldVer), { mode: 0o755 });
  symlinkSync(macApp, join(home, ".local/share/herdr-core/current"));
  symlinkSync(join(home, ".local/share/herdr-core/current", rel), binary);
  symlinkSync("herdr-core", join(binDir, "hc"));

  const tree = join(root, "release");
  const archivePath = `Herdr Core.app/${rel}`;
  mkdirSync(dirname(join(tree, archivePath)), { recursive: true });
  writeFileSync(join(tree, archivePath), makeFakeBinary("herdr-core", nextVer), { mode: 0o755 });
  const bytes = execFileSync("tar", ["-czf", "-", "-C", tree, "."]);
  const digest = sha256(bytes);

  const fetchedUrls: string[] = [];
  const downloadMirrorsSeen: string[][] = [];
  const cmdCalls: string[] = [];
  let installAttempt = 0;
  let stageEntriesInsideCoreDir: string[] = [];

  const deps: ToolUpdateDeps = {
    home,
    env: {
      HC_INSTALL_DIR: binDir,
      HERDR_RELEASES_URL: "https://primary.pocket.example.com",
      HERDR_RELEASES_FALLBACK_URLS: "https://mirror.pocket.example.com",
    },
    platform: "darwin",
    arch: "arm64",
    getToolBin: () => binary,
    setToolBin() {},
    hcBin: () => join(binDir, "hc"),
    getTools: () => ({ hc: oldVer, latest: { hc: nextVer } }),
    setToolVersion() {},
    setLatestVersion() {},
    refreshUpstream: async () => {},
    automaticEnabled: () => true,
    hc: { version: oldVer, hello: async () => ({ version: oldVer, generation: 1 }), available: async () => true },
    fetchText: async (url) => {
      fetchedUrls.push(url);
      if (opts.failPrimaryManifest && url.startsWith("https://primary.pocket.example.com")) {
        throw new Error("HTTP 503");
      }
      const origin = new URL(url).origin;
      return JSON.stringify({
        version: nextVer,
        generation: 1,
        targets: {
          "macos-aarch64": {
            url: `${origin}/core/herdr-core-${nextVer}.tar.gz`,
            mirrors: ["http://insecure.invalid/skip.tar.gz", "not-a-valid-url", "https://cdn.pocket.example.com/core/herdr-core.tar.gz"],
            sha256: digest,
          },
        },
      });
    },
    download: async (dlOpts) => {
      downloadMirrorsSeen.push([...dlOpts.mirrors]);
      writeFileSync(dlOpts.destPath, bytes);
      return {
        path: dlOpts.destPath,
        mirror: dlOpts.mirrors[0]!,
        sha256: digest,
        size: bytes.length,
        chunks: 1,
        chunkSizeBytes: bytes.length,
        usedRange: false,
      };
    },
    runCmd: async (cmd, args) => {
      cmdCalls.push(`${cmd.split("/").pop()} ${args[0] ?? ""}`.trim());
      if (args[0] === "--version") {
        return { code: 0, stdout: execFileSync(cmd, args, { encoding: "utf8" }), stderr: "" };
      }
      if (cmd === "/usr/bin/codesign") {
        return { code: 0, stdout: "", stderr: 'designated => identifier "dev.herdr.core" and anchor apple generic' };
      }
      if (cmd === "/usr/bin/xattr") {
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "--hc-install-bundle") {
        stageEntriesInsideCoreDir = readdirSync(join(home, ".local/share/herdr-core")).filter((n) =>
          n.startsWith(".pocket-"),
        );
        installAttempt += 1;
        if (installAttempt <= (opts.failInstallAttempts ?? 0)) {
          return {
            code: 1,
            stdout: opts.installStdout ?? "",
            stderr: opts.installStderr ?? "error: quarantined bundle",
          };
        }
        renameSync(cmd, actual);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 2, stdout: "", stderr: "unexpected command" };
    },
  };

  const manager = new ToolUpdateManager(deps);
  return {
    home,
    execute: () => manager.startOrJoinUpdate({ targets: ["hc"], mode: "automatic" }),
    fetchedUrls,
    downloadMirrorsSeen,
    cmdCalls,
    getStageEntriesInsideCoreDir: () => stageEntriesInsideCoreDir,
    getInstallAttempts: () => installAttempt,
  };
}

test("hc staging falls back to secondary manifest/mirror, isolates staging dir, and recovers via xattr quarantine retry", { skip: !unix }, async (t) => {
  const f = createHcBundleFixture(t, {
    failPrimaryManifest: true,
    failInstallAttempts: 1,
    installStderr: "error: bundle blocked by com.apple.quarantine",
  });
  const job = await f.execute();
  assert.equal(job.completed[0]?.status, "staged", job.completed[0]?.message);
  assert.deepEqual(f.fetchedUrls, [
    "https://primary.pocket.example.com/core/latest.json",
    "https://mirror.pocket.example.com/core/latest.json",
  ]);
  assert.ok(f.downloadMirrorsSeen[0]?.includes("https://mirror.pocket.example.com/core/herdr-core-0.14.1.tar.gz"));
  assert.ok(f.downloadMirrorsSeen[0]?.includes("https://cdn.pocket.example.com/core/herdr-core.tar.gz"));
  assert.ok(f.downloadMirrorsSeen[0]?.includes("https://primary.pocket.example.com/core/herdr-core-0.14.1.tar.gz"));
  assert.deepEqual(f.getStageEntriesInsideCoreDir(), [], "staging dir must stay outside ~/.local/share/herdr-core");
  assert.equal(f.getInstallAttempts(), 2);
  assert.ok(f.cmdCalls.includes("xattr -dr"), "should invoke xattr quarantine cleanup before retry");
});

test("hc bundle install persistent exit 1 surfaces concise sanitized stderr snippet without leaking paths or secrets", { skip: !unix }, async (t) => {
  const syntheticUserPath = ["", "Users", "sample-account", ".local", "share", "herdr-core"].join("/");
  const f = createHcBundleFixture(t, {
    failInstallAttempts: 5,
    installStderr: `checking ${syntheticUserPath}\nerror: HOME is unset (token=secret_12345)`,
  });
  const job = await f.execute();
  assert.equal(job.completed[0]?.status, "failed");
  const msg = job.completed[0]?.message ?? "";
  assert.match(msg, /hc 整包安装失败（退出码 1：.*HOME is unset/);
  assert.ok(!msg.includes("sample-account"), `must redact user path, got: ${msg}`);
  assert.ok(!msg.includes("secret_12345"), `must redact secret token, got: ${msg}`);

  const syntheticLinuxHome = ["", "home", "sample-linux"].join("/");
  const direct = sanitizeInstallerDiagnostics(
    `Bearer abcdef12345 https://user:pass@pocket.example.com/file failed at ${syntheticLinuxHome}/work`,
    "",
    syntheticLinuxHome,
  );
  assert.ok(!direct.includes("abcdef12345"));
  assert.ok(!direct.includes("user:pass"));
  assert.ok(!direct.includes("sample-linux"));
});
