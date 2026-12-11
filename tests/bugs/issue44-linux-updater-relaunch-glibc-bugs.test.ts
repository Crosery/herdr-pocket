import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..");

const releaseYmlPath = join(repoRoot, ".github", "workflows", "release.yml");
const ciYmlPath = join(repoRoot, ".github", "workflows", "ci.yml");
const updaterRsPath = join(repoRoot, "apps", "desktop", "src-tauri", "src", "updater.rs");

const IS_WINDOWS = process.platform === "win32";

function extractLinuxUpdaterScript(rustSource: string): string {
  const m = rustSource.match(
    /pub fn linux_apply_update_script\(\)\s*->\s*&'static str\s*\{\s*r#"(#!\/bin\/sh\n[\s\S]*?)"#\s*\}/,
  );
  assert.ok(m && m[1], "failed to extract pub fn linux_apply_update_script() from updater.rs");
  return m[1];
}

function writeExecFile(filePath: string, content: string, mode = 0o755): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, mode);
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `hp-issue44-${prefix}-`));
}

function cleanEnv(overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.HERDR_POCKET_DESKTOP_LAUNCHER;
  delete env.APPIMAGE_EXTRACT_AND_RUN;
  delete env.HERDR_UPDATE_MV_BIN;
  delete env.HERDR_UPDATE_GRACE_TICKS;
  delete env.HERDR_UPDATE_TERM_TICKS;
  delete env.HERDR_UPDATE_KILL_TICKS;
  delete env.HERDR_UPDATE_SETTLE_SECS;
  delete env.HERDR_POCKET_LAUNCH_PROBE_TICKS;
  delete env.HERDR_POCKET_LAUNCH_PROBE_MS;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

function killTrackedPids(pidFile: string): void {
  if (!existsSync(pidFile)) return;
  const lines = readFileSync(pidFile, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const pid = Number.parseInt(line.trim(), 10);
    if (Number.isInteger(pid) && pid > 1) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 1. Static Workflow Gates (GLIBC 2.35 / Ubuntu 22.04 Parity)
// ---------------------------------------------------------------------------

test("I44-01: release.yml pins desktop-linux-x64 to ubuntu-22.04 and preserves Tauri Linux deps", () => {
  const yml = readFileSync(releaseYmlPath, "utf8");

  const linuxMatrixBlock = yml.match(
    /-\s*os:\s*([^\n]+)\n\s*target:\s*x86_64-unknown-linux-gnu\n\s*bundles:\s*deb,appimage\n\s*artifact:\s*desktop-linux-x64/,
  );
  assert.ok(linuxMatrixBlock, "desktop-linux-x64 matrix entry must exist in release.yml");
  assert.equal(
    linuxMatrixBlock[1]!.trim(),
    "ubuntu-22.04",
    `desktop-linux-x64 must run on ubuntu-22.04 for GLIBC 2.35 compatibility, got ${linuxMatrixBlock[1]}`,
  );
  assert.ok(
    !yml.includes("ubuntu-24.04"),
    "release.yml must NOT pin any desktop Linux build job to ubuntu-24.04",
  );
  assert.match(
    yml,
    /libwebkit2gtk-4\.1-dev/,
    "release.yml must preserve libwebkit2gtk-4.1-dev for Tauri Linux builds",
  );
  assert.match(
    yml,
    /\bpatchelf\b/,
    "release.yml must preserve patchelf for AppImage bundling",
  );
  assert.match(
    yml,
    /key:\s*\$\{\{\s*matrix\.artifact\s*\}\}-\$\{\{\s*matrix\.os\s*\}\}/,
    "release.yml rust-cache key must include matrix.os so ubuntu-22.04 never restores ubuntu-24.04 cache",
  );
});

test("I44-01: ci.yml pins desktop-rust to ubuntu-22.04, preserves Linux Tauri deps, and wires Issue #44 bug suite", () => {
  const yml = readFileSync(ciYmlPath, "utf8");

  const desktopRustSection = yml.match(/desktop-rust:[\s\S]*?(?=\n  [a-z0-9_-]+:|\s*$)/);
  assert.ok(desktopRustSection, "desktop-rust job must exist in ci.yml");
  const block = desktopRustSection[0];

  assert.match(
    block,
    /runs-on:\s*ubuntu-22\.04\b/,
    "ci.yml desktop-rust job must run on ubuntu-22.04 to match Release GLIBC 2.35 toolchain",
  );
  assert.ok(
    !block.includes("ubuntu-24.04"),
    "ci.yml desktop-rust job must NOT use ubuntu-24.04",
  );
  assert.match(
    block,
    /libwebkit2gtk-4\.1-dev/,
    "ci.yml desktop-rust must preserve libwebkit2gtk-4.1-dev",
  );
  assert.match(
    block,
    /key:\s*ci-desktop-rust-ubuntu-22\.04/,
    "ci.yml desktop-rust rust-cache key must isolate ubuntu-22.04",
  );
  assert.ok(
    yml.includes("tests/bugs/issue44-linux-updater-relaunch-glibc-bugs.test.ts"),
    "ci.yml must run tests/bugs/issue44-linux-updater-relaunch-glibc-bugs.test.ts permanently",
  );
});

// ---------------------------------------------------------------------------
// 2. Static Rust Source & Script Invariant Gates
// ---------------------------------------------------------------------------

test("I44-02..05: updater.rs exports cross-platform linux_apply_update_script and unifies detached Linux path", () => {
  const src = readFileSync(updaterRsPath, "utf8");
  const script = extractLinuxUpdaterScript(src);

  // Function must not be restricted to #[cfg(target_os = "linux")] so macOS & Linux CI both test it.
  const fnIdx = src.indexOf("pub fn linux_apply_update_script() -> &'static str");
  assert.ok(fnIdx > 0);
  const precedingContext = src.slice(Math.max(0, fnIdx - 120), fnIdx);
  assert.ok(
    !precedingContext.includes('target_os = "linux"'),
    "linux_apply_update_script() must remain cross-platform testable without #[cfg(target_os = \"linux\")]",
  );

  // Verify Linux branch in update_restart_and_apply uses unified detached helper (no early direct Command::new spawn).
  const applyIdx = src.indexOf("pub fn update_restart_and_apply(");
  assert.ok(applyIdx > 0);
  const applyEnd = src.indexOf("exit_app_with_watchdog", applyIdx);
  assert.ok(applyEnd > applyIdx);
  const applyBody = src.slice(applyIdx, applyEnd);

  const linuxBranchStart = applyBody.indexOf('#[cfg(all(not(target_os = "macos"), not(windows)))]');
  assert.ok(linuxBranchStart > 0, "Linux cfg branch must exist in update_restart_and_apply");
  const linuxBranch = applyBody.slice(linuxBranchStart);

  assert.ok(
    linuxBranch.includes("linux_apply_update_script()"),
    "Linux branch must write linux_apply_update_script()",
  );
  assert.ok(
    linuxBranch.includes('dir.join("apply-update-linux.sh")'),
    "Linux branch must write updates/apply-update-linux.sh",
  );
  assert.ok(
    linuxBranch.includes('dir.join("apply-update-linux.log")'),
    "Linux branch must pass updates/apply-update-linux.log",
  );
  assert.ok(
    linuxBranch.includes('dir.join("apply-update-linux.lock")'),
    "Linux branch must pass updates/apply-update-linux.lock",
  );
  assert.ok(
    linuxBranch.includes("spawn_detached_shell_script(&script_path, &args)?"),
    "Linux branch must launch via spawn_detached_shell_script (setsid)",
  );
  assert.ok(
    !linuxBranch.includes("Command::new(&staged.staged_path)"),
    "Linux branch must NOT have a racy early Command::new(&staged.staged_path).spawn() path for non-AppImage mode",
  );

  // Verify script structural security & reliability invariants.
  assert.ok(script.startsWith("#!/bin/sh\n"));
  assert.ok(script.includes('mkdir "$LOCK_DIR"'));
  assert.ok(script.includes('kill -TERM "$OLD_PID"'));
  assert.ok(script.includes('kill -KILL "$OLD_PID"'));
  assert.ok(script.includes("survived SIGKILL"));
  assert.ok(script.includes("APPIMAGE_EXTRACT_AND_RUN=1"));
  assert.ok(script.includes("HERDR_POCKET_DESKTOP_LAUNCHER"));
  assert.ok(script.includes("date -u '+%Y-%m-%dT%H:%M:%SZ'"));
  assert.ok(script.includes(".updating."));
  assert.ok(script.includes("trap cleanup EXIT"));
  assert.ok(!/(?:^|\s)eval\s/.test(script), "script must NEVER invoke eval");
  assert.ok(!script.includes("sh -c"), "script must NEVER invoke sh -c");
});

// ---------------------------------------------------------------------------
// 3. Real /bin/sh Behavioral Execution Tests (Extracted Directly from updater.rs)
// ---------------------------------------------------------------------------

test("I44-02/04: real /bin/sh atomic AppImage replace writes UTC phase logs and cleans lockdir", { skip: IS_WINDOWS }, () => {
  const scriptContent = extractLinuxUpdaterScript(readFileSync(updaterRsPath, "utf8"));
  const dir = makeTempDir("atomic");
  const pidFile = join(dir, "child.pids");
  try {
    const scriptPath = join(dir, "apply-update-linux.sh");
    const logPath = join(dir, "apply-update-linux.log");
    const lockDir = join(dir, "apply-update-linux.lock");
    const newImg = join(dir, "updates", "herdr-pocket-0.3.19.AppImage");
    const dstImg = join(dir, "bin", "HerdrPocket.AppImage");
    const eventsPath = join(dir, "events.log");

    writeExecFile(scriptPath, scriptContent, 0o700);
    writeExecFile(dstImg, "#!/bin/sh\necho OLD\n", 0o755);
    writeExecFile(
      newImg,
      `#!/bin/sh\necho "$$" >> "${pidFile}"\necho "NEW_RUNNING $0" >> "${eventsPath}"\nsleep 5\n`,
      0o644,
    );

    const res = spawnSync("/bin/sh", [scriptPath, "999999", newImg, dstImg, logPath, lockDir], {
      env: cleanEnv({
        HERDR_UPDATE_SETTLE_SECS: "0.02",
        HERDR_POCKET_LAUNCH_PROBE_TICKS: "3",
      }),
      encoding: "utf8",
      timeout: 15_000,
    });

    const logBody = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nlog:\n${logBody}`);
    assert.equal(existsSync(newImg), false, "NEW_IMG should be moved into DST_IMG");
    assert.equal(existsSync(dstImg), true, "DST_IMG must exist");
    assert.ok((statSync(dstImg).mode & 0o111) !== 0, "DST_IMG must have executable bit");
    assert.ok(readFileSync(dstImg, "utf8").includes("NEW_RUNNING"));
    assert.ok(readFileSync(eventsPath, "utf8").includes(`NEW_RUNNING ${dstImg}`));
    assert.equal(existsSync(lockDir), false, "LOCK_DIR must be cleaned on exit");

    assert.match(logBody, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z \[apply-update-linux pid=\d+\]/m);
    for (const marker of ["start ", "lock acquired", "replace:", "chmod:", "launch:", "probe:", "done"]) {
      assert.ok(logBody.includes(marker), `log missing expected phase "${marker}":\n${logBody}`);
    }
  } finally {
    killTrackedPids(pidFile);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("I44-04: cross-filesystem EXDEV fallback copies to sibling temp, chmods +x, atomically renames, and cleans staged file", { skip: IS_WINDOWS }, () => {
  const scriptContent = extractLinuxUpdaterScript(readFileSync(updaterRsPath, "utf8"));
  const dir = makeTempDir("crossfs");
  try {
    const scriptPath = join(dir, "apply-update-linux.sh");
    const logPath = join(dir, "apply-update-linux.log");
    const lockDir = join(dir, "apply-update-linux.lock");
    const newImg = join(dir, "fs_stage", "herdr-pocket-next.AppImage");
    const dstImg = join(dir, "fs_apps", "HerdrPocket.AppImage");
    const eventsPath = join(dir, "events.log");
    const mockMv = join(dir, "mock-exdev-mv.sh");

    writeExecFile(
      mockMv,
      `#!/bin/sh
if [ "$1" = "-f" ]; then shift; fi
if [ "$(dirname "$1")" != "$(dirname "$2")" ]; then
  echo "mv: cannot move '$1' to '$2': Invalid cross-device link" >&2
  exit 1
fi
exec /bin/mv -f "$1" "$2"
`,
      0o755,
    );
    writeExecFile(scriptPath, scriptContent, 0o700);
    writeExecFile(dstImg, "#!/bin/sh\necho OLD\n", 0o755);
    writeExecFile(newImg, `#!/bin/sh\necho "CROSSFS_LAUNCHED $0" >> "${eventsPath}"\nexit 0\n`, 0o644);

    const res = spawnSync("/bin/sh", [scriptPath, "999999", newImg, dstImg, logPath, lockDir], {
      env: cleanEnv({
        HERDR_UPDATE_MV_BIN: mockMv,
        HERDR_UPDATE_SETTLE_SECS: "0.02",
        HERDR_POCKET_LAUNCH_PROBE_TICKS: "3",
      }),
      encoding: "utf8",
      timeout: 15_000,
    });

    const logBody = readFileSync(logPath, "utf8");
    assert.equal(res.status, 0, `cross-FS fallback failed:\n${logBody}`);
    assert.equal(existsSync(newImg), false, "staged NEW_IMG must be deleted after atomic sibling rename");
    assert.ok((statSync(dstImg).mode & 0o111) !== 0, "replaced DST_IMG must be executable");
    assert.ok(readFileSync(eventsPath, "utf8").includes(`CROSSFS_LAUNCHED ${dstImg}`));
    assert.ok(logBody.includes("cross-filesystem sibling copy + atomic mv"));
    const leftovers = readdirSync(dirname(dstImg)).filter((f) => f.includes(".updating."));
    assert.deepEqual(leftovers, [], "no .updating.* sibling temp file may remain");
    assert.equal(existsSync(lockDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("I44-02/04: FUSE libfuse.so.2 early crash captures stderr and retries once with APPIMAGE_EXTRACT_AND_RUN=1", { skip: IS_WINDOWS }, () => {
  const scriptContent = extractLinuxUpdaterScript(readFileSync(updaterRsPath, "utf8"));
  const dir = makeTempDir("fuse");
  const pidFile = join(dir, "child.pids");
  try {
    const scriptPath = join(dir, "apply-update-linux.sh");
    const logPath = join(dir, "apply-update-linux.log");
    const lockDir = join(dir, "apply-update-linux.lock");
    const newImg = join(dir, "new.AppImage");
    const dstImg = join(dir, "dst.AppImage");
    const attemptsPath = join(dir, "attempts.log");

    writeExecFile(scriptPath, scriptContent, 0o700);
    writeExecFile(
      newImg,
      `#!/bin/sh
echo "TRY extract=\${APPIMAGE_EXTRACT_AND_RUN:-unset}" >> "${attemptsPath}"
if [ "\${APPIMAGE_EXTRACT_AND_RUN:-0}" != "1" ]; then
  echo "dlopen(): error loading libfuse.so.2" >&2
  exit 127
fi
echo "$$" >> "${pidFile}"
sleep 5
`,
      0o755,
    );

    const res = spawnSync("/bin/sh", [scriptPath, "999999", newImg, dstImg, logPath, lockDir], {
      env: cleanEnv({
        HERDR_UPDATE_SETTLE_SECS: "0.02",
        HERDR_POCKET_LAUNCH_PROBE_MS: "350",
      }),
      encoding: "utf8",
      timeout: 15_000,
    });

    const logBody = readFileSync(logPath, "utf8");
    assert.equal(res.status, 0, `FUSE fallback should succeed:\n${logBody}`);
    const attempts = readFileSync(attemptsPath, "utf8").trim().split(/\r?\n/);
    assert.deepEqual(attempts, ["TRY extract=unset", "TRY extract=1"]);
    assert.ok(logBody.includes("dlopen(): error loading libfuse.so.2"));
    assert.ok(logBody.includes("rc=127"));
    assert.ok(logBody.includes("fuse-fallback"));
    assert.ok(logBody.includes("done"));
    assert.equal(existsSync(lockDir), false);

    // Also verify persistent failure (both direct and FUSE fallback fail) logs FATAL and exits non-zero.
    const failImg = join(dir, "always-fail.AppImage");
    const failLog = join(dir, "fail.log");
    const failLock = join(dir, "fail.lock");
    writeExecFile(failImg, '#!/bin/sh\necho "fatal loader error" >&2\nexit 1\n', 0o755);
    const failRes = spawnSync("/bin/sh", [scriptPath, "999999", failImg, "", failLog, failLock], {
      env: cleanEnv({
        HERDR_UPDATE_SETTLE_SECS: "0.02",
        HERDR_POCKET_LAUNCH_PROBE_TICKS: "3",
      }),
      encoding: "utf8",
      timeout: 15_000,
    });
    const failLogBody = readFileSync(failLog, "utf8");
    assert.notEqual(failRes.status, 0, "persistent launch failure must exit non-zero");
    assert.ok(failLogBody.includes("fatal loader error"));
    assert.ok(failLogBody.includes("FATAL:"));
    assert.equal(existsSync(failLock), false);
  } finally {
    killTrackedPids(pidFile);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("I44-04: HERDR_POCKET_DESKTOP_LAUNCHER invokes valid executable safely and neutralizes shell injection payloads", { skip: IS_WINDOWS }, () => {
  const scriptContent = extractLinuxUpdaterScript(readFileSync(updaterRsPath, "utf8"));
  const dir = makeTempDir("launcher");
  try {
    const scriptPath = join(dir, "apply-update-linux.sh");
    writeExecFile(scriptPath, scriptContent, 0o700);

    // Valid custom launcher (path with spaces).
    const customLauncher = join(dir, "custom launcher dir", "launch-wrapper.sh");
    const launcherLog = join(dir, "launcher.log");
    const directLog = join(dir, "direct.log");
    const img1 = join(dir, "app1.AppImage");
    const log1 = join(dir, "log1.log");
    const lock1 = join(dir, "lock1.lock");

    writeExecFile(customLauncher, `#!/bin/sh\necho "LAUNCHER_GOT $1" >> "${launcherLog}"\nexit 0\n`, 0o755);
    writeExecFile(img1, `#!/bin/sh\necho "DIRECT" >> "${directLog}"\nexit 0\n`, 0o755);

    const okRes = spawnSync("/bin/sh", [scriptPath, "999999", img1, "", log1, lock1], {
      env: cleanEnv({
        HERDR_POCKET_DESKTOP_LAUNCHER: customLauncher,
        HERDR_UPDATE_SETTLE_SECS: "0.02",
        HERDR_POCKET_LAUNCH_PROBE_TICKS: "3",
      }),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(okRes.status, 0, `valid custom launcher failed:\n${readFileSync(log1, "utf8")}`);
    assert.ok(readFileSync(launcherLog, "utf8").includes(`LAUNCHER_GOT ${img1}`));
    assert.equal(existsSync(directLog), false);

    // Injection & invalid launcher payloads.
    const pwnedFile = join(dir, "pwned");
    const nonExec = join(dir, "not-exec.sh");
    const dirTarget = join(dir, "some-dir");
    writeExecFile(nonExec, "#!/bin/sh\nexit 0\n", 0o644);
    mkdirSync(dirTarget, { recursive: true });

    const maliciousPayloads = [
      `; touch ${pwnedFile} #`,
      `$(touch ${pwnedFile})`,
      "`touch " + pwnedFile + "`",
      nonExec,
      dirTarget,
    ];

    for (let i = 0; i < maliciousPayloads.length; i++) {
      const payload = maliciousPayloads[i]!;
      const fbEvents = join(dir, `fb-${i}.log`);
      const fbImg = join(dir, `fb-${i}.AppImage`);
      const fbLog = join(dir, `fb-${i}.log.txt`);
      const fbLock = join(dir, `fb-${i}.lock`);
      writeExecFile(fbImg, `#!/bin/sh\necho "FALLBACK_DIRECT" >> "${fbEvents}"\nexit 0\n`, 0o755);

      const r = spawnSync("/bin/sh", [scriptPath, "999999", fbImg, "", fbLog, fbLock], {
        env: cleanEnv({
          HERDR_POCKET_DESKTOP_LAUNCHER: payload,
          HERDR_UPDATE_SETTLE_SECS: "0.02",
          HERDR_POCKET_LAUNCH_PROBE_TICKS: "2",
        }),
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(r.status, 0, `fallback launch should succeed for rejected payload: ${payload}`);
      assert.equal(existsSync(pwnedFile), false, `SECURITY VIOLATION: payload executed: ${payload}`);
      assert.ok(readFileSync(fbLog, "utf8").includes("WARN: ignoring invalid/non-executable HERDR_POCKET_DESKTOP_LAUNCHER"));
      assert.ok(readFileSync(fbEvents, "utf8").includes("FALLBACK_DIRECT"));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("I44-03: single-flight lock rejects active holder, deduplicates concurrent storm, and reclaims stale dead/empty locks", { skip: IS_WINDOWS }, async () => {
  const scriptContent = extractLinuxUpdaterScript(readFileSync(updaterRsPath, "utf8"));
  const dir = makeTempDir("lock");
  try {
    const scriptPath = join(dir, "apply-update-linux.sh");
    writeExecFile(scriptPath, scriptContent, 0o700);

    // (1) Live lock held by current test PID blocks contender cleanly without touching active lock.
    const liveLock = join(dir, "live.lock");
    const liveLog = join(dir, "live.log");
    const liveImg = join(dir, "live.AppImage");
    const liveEv = join(dir, "live-ev.log");
    mkdirSync(liveLock, { recursive: true });
    writeFileSync(join(liveLock, "pid"), `${process.pid}\n`, "utf8");
    writeExecFile(liveImg, `#!/bin/sh\necho RAN >> "${liveEv}"\nexit 0\n`, 0o755);

    const liveRes = spawnSync("/bin/sh", [scriptPath, "999998", liveImg, "", liveLog, liveLock], {
      env: cleanEnv({ HERDR_UPDATE_SETTLE_SECS: "0.02", HERDR_POCKET_LAUNCH_PROBE_TICKS: "2" }),
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(liveRes.status, 0);
    assert.equal(existsSync(liveEv), false, "contender must not launch while live PID holds lock");
    assert.equal(existsSync(liveLock), true, "contender must not delete active holder's lockdir");
    assert.ok(readFileSync(liveLog, "utf8").includes("another updater instance is active"));

    // (2) Stale dead-PID lock and stale empty-PID lock are both reclaimed.
    for (const [label, pidContent] of [
      ["dead", "999999\n"],
      ["empty", ""],
    ] as const) {
      const sLock = join(dir, `stale-${label}.lock`);
      const sLog = join(dir, `stale-${label}.log`);
      const sImg = join(dir, `stale-${label}.AppImage`);
      const sEv = join(dir, `stale-${label}-ev.log`);
      mkdirSync(sLock, { recursive: true });
      if (pidContent) writeFileSync(join(sLock, "pid"), pidContent, "utf8");
      writeExecFile(sImg, `#!/bin/sh\necho RECLAIMED_${label} >> "${sEv}"\nexit 0\n`, 0o755);

      const sr = spawnSync("/bin/sh", [scriptPath, "999998", sImg, "", sLog, sLock], {
        env: cleanEnv({ HERDR_UPDATE_SETTLE_SECS: "0.02", HERDR_POCKET_LAUNCH_PROBE_TICKS: "2" }),
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(sr.status, 0, `stale ${label} lock reclaim failed:\n${readFileSync(sLog, "utf8")}`);
      assert.ok(readFileSync(sLog, "utf8").includes("reclaiming stale lock"));
      assert.ok(readFileSync(sEv, "utf8").includes(`RECLAIMED_${label}`));
      assert.equal(existsSync(sLock), false);
    }

    // (3) 6-way concurrent storm launches exactly once.
    const stormLock = join(dir, "storm.lock");
    const stormLog = join(dir, "storm.log");
    const stormNew = join(dir, "storm-new.AppImage");
    const stormDst = join(dir, "storm-dst.AppImage");
    const stormEv = join(dir, "storm-ev.log");
    writeExecFile(stormDst, "#!/bin/sh\necho OLD\n", 0o755);
    writeExecFile(stormNew, `#!/bin/sh\necho STORM_LAUNCH >> "${stormEv}"\nexit 0\n`, 0o755);

    const shortOld = spawn("/bin/sh", ["-c", "sleep 0.35"], { stdio: "ignore" });
    const oldPid = String(shortOld.pid!);
    const oldDone = new Promise<void>((resolveDone) => shortOld.once("exit", () => resolveDone()));

    const contenders = Array.from({ length: 6 }, () => {
      const child = spawn("/bin/sh", [scriptPath, oldPid, stormNew, stormDst, stormLog, stormLock], {
        env: cleanEnv({
          HERDR_UPDATE_GRACE_TICKS: "20",
          HERDR_UPDATE_SETTLE_SECS: "0.05",
          HERDR_POCKET_LAUNCH_PROBE_TICKS: "2",
        }),
        stdio: "ignore",
      });
      return new Promise<number | null>((resolveCode) => child.once("exit", (code) => resolveCode(code)));
    });

    const codes = await Promise.all(contenders);
    await oldDone;
    assert.deepEqual(codes, [0, 0, 0, 0, 0, 0]);
    const launchLines = readFileSync(stormEv, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter((l) => l === "STORM_LAUNCH");
    assert.equal(launchLines.length, 1, "6-way concurrent storm must launch EXACTLY ONCE");
    assert.equal(existsSync(stormLock), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("I44-03/05: SIGTERM->SIGKILL escalation kills stubborn OLD_PID before swap, and non-AppImage waits before launch", { skip: IS_WINDOWS }, async () => {
  const scriptContent = extractLinuxUpdaterScript(readFileSync(updaterRsPath, "utf8"));
  const dir = makeTempDir("signals");
  try {
    const scriptPath = join(dir, "apply-update-linux.sh");
    writeExecFile(scriptPath, scriptContent, 0o700);

    // (1) Stubborn OLD_PID trapping SIGTERM gets escalated to SIGKILL before replacement.
    const oldProc = spawn("/bin/sh", ["-c", "trap '' TERM; while true; do sleep 1; done"], {
      stdio: "ignore",
    });
    await new Promise((r) => setTimeout(r, 120));
    const oldPid = String(oldProc.pid!);
    let oldExited = false;
    const oldDone = new Promise<void>((resolveDone) =>
      oldProc.once("exit", () => {
        oldExited = true;
        resolveDone();
      }),
    );

    const log1 = join(dir, "stubborn.log");
    const lock1 = join(dir, "stubborn.lock");
    const new1 = join(dir, "new1.AppImage");
    const dst1 = join(dir, "dst1.AppImage");
    const ev1 = join(dir, "ev1.log");
    writeExecFile(dst1, "#!/bin/sh\necho OLD\n", 0o755);
    writeExecFile(
      new1,
      `#!/bin/sh\nif kill -0 "${oldPid}" 2>/dev/null; then echo ERR_ALIVE >> "${ev1}"; exit 99; fi\necho ESCALATION_OK >> "${ev1}"\nexit 0\n`,
      0o755,
    );

    const updater1 = spawn("/bin/sh", [scriptPath, oldPid, new1, dst1, log1, lock1], {
      env: cleanEnv({
        HERDR_UPDATE_GRACE_TICKS: "2",
        HERDR_UPDATE_TERM_TICKS: "3",
        HERDR_UPDATE_KILL_TICKS: "25",
        HERDR_UPDATE_SETTLE_SECS: "0.02",
        HERDR_POCKET_LAUNCH_PROBE_TICKS: "2",
      }),
      stdio: "ignore",
    });
    const code1 = await new Promise<number | null>((resolveCode) =>
      updater1.once("exit", (code) => resolveCode(code)),
    );
    await oldDone;

    const log1Body = readFileSync(log1, "utf8");
    assert.equal(code1, 0, `stubborn PID escalation failed:\n${log1Body}`);
    assert.equal(oldExited, true);
    assert.ok(log1Body.includes("sending SIGTERM") && log1Body.includes("sending SIGKILL"));
    assert.ok(readFileSync(ev1, "utf8").includes("ESCALATION_OK"));
    assert.equal(existsSync(lock1), false);

    // (2) Non-AppImage mode (DST_IMG="") waits for OLD_PID exit and launches NEW_IMG without deleting/overwriting it.
    const exitingOld = spawn("/bin/sh", ["-c", "sleep 0.25"], { stdio: "ignore" });
    const exitingPid = String(exitingOld.pid!);
    const exitingDone = new Promise<void>((resolveDone) => exitingOld.once("exit", () => resolveDone()));

    const log2 = join(dir, "nonapp.log");
    const lock2 = join(dir, "nonapp.lock");
    const new2 = join(dir, "staged-nonapp.AppImage");
    const ev2 = join(dir, "ev2.log");
    writeExecFile(
      new2,
      `#!/bin/sh\nif kill -0 "${exitingPid}" 2>/dev/null; then echo ERR_RACED >> "${ev2}"; exit 98; fi\necho NONAPP_OK >> "${ev2}"\nexit 0\n`,
      0o644,
    );

    const updater2 = spawn("/bin/sh", [scriptPath, exitingPid, new2, "", log2, lock2], {
      env: cleanEnv({
        HERDR_UPDATE_GRACE_TICKS: "20",
        HERDR_UPDATE_SETTLE_SECS: "0.02",
        HERDR_POCKET_LAUNCH_PROBE_TICKS: "2",
      }),
      stdio: "ignore",
    });
    const code2 = await new Promise<number | null>((resolveCode) =>
      updater2.once("exit", (code) => resolveCode(code)),
    );
    await exitingDone;

    const log2Body = readFileSync(log2, "utf8");
    assert.equal(code2, 0, `non-AppImage mode failed:\n${log2Body}`);
    assert.equal(existsSync(new2), true, "NEW_IMG must remain on disk in non-AppImage mode");
    assert.ok((statSync(new2).mode & 0o111) !== 0, "NEW_IMG must be chmod +x");
    assert.ok(readFileSync(ev2, "utf8").includes("NONAPP_OK"));
    assert.ok(log2Body.includes("non-AppImage mode"));
    assert.equal(existsSync(lock2), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
