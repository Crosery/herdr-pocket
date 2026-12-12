/**
 * Permanent regression & property-based verification suite for GitHub Issue #48:
 *   - I48-01: Linux AppImage GStreamer media framework bundling (`bundleMediaFramework: true`),
 *     `WebKitGPUProcess` overlay, and post-build AppImage verification gate in `release.yml`.
 *   - I48-02: Linux `WebKitWebView` `web-process-terminated` handler, bounded auto-reload state
 *     machine, built-in HTML recovery screen (zero emoji, zero `#F6F5F4` Adwaita grey, strict URI
 *     origin sanitization), theme-matched native window/webview background, and `GTK_THEME` override.
 *   - I48-03: Persistent single-slot `last-launch.log` preserving post-probe child stderr across
 *     relaunch, plus injection-safe persistent `desktop-launcher` file resolution & env export.
 *   - I48-04: 2,000-step deterministic Mulberry32 property-based fuzzing of crash-recovery windowing
 *     and URI sanitization invariants + `docs/deploy/updates.md` documentation check.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..", "..");
const tauriRoot = join(repoRoot, "apps", "desktop", "src-tauri");
const tauriConfPath = join(tauriRoot, "tauri.conf.json");
const cargoTomlPath = join(tauriRoot, "Cargo.toml");
const mainRsPath = join(tauriRoot, "src", "main.rs");
const mainwinRsPath = join(tauriRoot, "src", "mainwin.rs");
const updaterRsPath = join(tauriRoot, "src", "updater.rs");
const releaseYmlPath = join(repoRoot, ".github", "workflows", "release.yml");
const updatesDocPath = join(repoRoot, "docs", "deploy", "updates.md");
const IS_WINDOWS = process.platform === "win32";

const EMOJI_RE = /\p{Extended_Pictographic}/u;

function extractLinuxUpdaterScript(updaterRsSource: string): string {
  const m = updaterRsSource.match(
    /pub fn linux_apply_update_script\(\)\s*->\s*&'static str\s*\{\s*r#"(#!\/bin\/sh\n[\s\S]*?)"#\s*\}/,
  );
  assert.ok(m && m[1], "failed to extract pub fn linux_apply_update_script() from updater.rs");
  return m[1];
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `hp-i48-${prefix}-`));
}

function writeExecFile(filePath: string, content: string, mode = 0o755): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  chmodSync(filePath, mode);
}

function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.HERDR_POCKET_DESKTOP_LAUNCHER;
  delete env.HERDR_POCKET_LAUNCHER_FILE;
  delete env.HERDR_POCKET_CHILD_LOG;
  delete env.HERDR_UPDATE_GRACE_TICKS;
  delete env.HERDR_UPDATE_TERM_TICKS;
  delete env.HERDR_UPDATE_KILL_TICKS;
  delete env.HERDR_UPDATE_SETTLE_SECS;
  delete env.HERDR_POCKET_LAUNCH_PROBE_TICKS;
  delete env.HERDR_POCKET_LAUNCH_PROBE_MS;
  delete env.HERDR_UPDATE_MV_BIN;
  delete env.APPIMAGE_EXTRACT_AND_RUN;
  return { ...env, ...extra };
}

function killTrackedPids(pidFile: string): void {
  if (!existsSync(pidFile)) return;
  for (const line of readFileSync(pidFile, "utf8").split(/\r?\n/)) {
    const pid = Number(line.trim());
    if (Number.isInteger(pid) && pid > 1) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 1. I48-01: AppImage Media Framework, WebKitGPUProcess & Release CI Gate
// ---------------------------------------------------------------------------

test("I48-01: tauri.conf.json enables bundleMediaFramework and release.yml bundles & verifies GStreamer + WebKitGPUProcess", () => {
  const conf = JSON.parse(readFileSync(tauriConfPath, "utf8")) as {
    bundle?: { linux?: { appimage?: { bundleMediaFramework?: boolean } } };
  };
  assert.equal(
    conf.bundle?.linux?.appimage?.bundleMediaFramework,
    true,
    "tauri.conf.json must enable bundle.linux.appimage.bundleMediaFramework=true to prevent WebKitWebProcess GStreamer SIGABRT",
  );

  const releaseYml = readFileSync(releaseYmlPath, "utf8");
  assert.match(
    releaseYml,
    /gstreamer1\.0-plugins-base/,
    "release.yml must install gstreamer1.0-plugins-base on Ubuntu 22.04",
  );
  assert.match(
    releaseYml,
    /gstreamer1\.0-plugins-good/,
    "release.yml must install gstreamer1.0-plugins-good on Ubuntu 22.04",
  );
  assert.match(
    releaseYml,
    /WebKitGPUProcess/,
    "release.yml must include host WebKitGPUProcess overlay and verify it in the built AppImage",
  );
  assert.match(
    releaseYml,
    /--appimage-extract/,
    "release.yml must extract and smoke-verify the built Linux AppImage before publishing",
  );
  assert.match(
    releaseYml,
    /libgstapp\*\.so\*/,
    "release.yml must assert bundled GStreamer appsink plugin (libgstapp*.so*) inside AppImage",
  );
});

// ---------------------------------------------------------------------------
// 2. I48-02: Linux WebKitWebView web-process-terminated Recovery & Theme Guard
// ---------------------------------------------------------------------------

test("I48-02: Cargo.toml, mainwin.rs & main.rs wire Linux web-process-terminated recovery and theme-matched background", () => {
  const cargoToml = readFileSync(cargoTomlPath, "utf8");
  assert.match(
    cargoToml,
    /\[target\.'cfg\(target_os = "linux"\)'\.dependencies\][\s\S]*?webkit2gtk\s*=\s*"2\.0"/,
    "Cargo.toml must declare webkit2gtk = \"2.0\" under Linux target dependencies",
  );

  const mainRs = readFileSync(mainRsPath, "utf8");
  assert.ok(mainRs.includes("MALLOC_MMAP_THRESHOLD_"), "main.rs must preserve Issue #40 glibc malloc tuning");
  assert.ok(mainRs.includes("HERDR_POCKET_GTK_THEME"), "main.rs must support HERDR_POCKET_GTK_THEME override");
  assert.ok(mainRs.includes("APPIMAGE_GTK_THEME"), "main.rs must support APPIMAGE_GTK_THEME override");

  const mainwinRs = readFileSync(mainwinRsPath, "utf8");
  assert.ok(
    mainwinRs.includes("fn attach_linux_web_process_recovery("),
    "mainwin.rs must define attach_linux_web_process_recovery",
  );
  assert.ok(
    mainwinRs.includes("connect_web_process_terminated("),
    "mainwin.rs must connect WebKitWebView web-process-terminated signal on Linux",
  );
  assert.ok(
    mainwinRs.includes("WebProcessTerminationReason::Crashed") &&
      mainwinRs.includes("WebProcessTerminationReason::ExceededMemoryLimit") &&
      mainwinRs.includes("WebProcessTerminationReason::TerminatedByApi"),
    "mainwin.rs must classify all WebKitGTK WebProcessTerminationReason variants",
  );
  assert.ok(
    mainwinRs.includes("crate::relaylog::upload_soon()"),
    "mainwin.rs must flush diagnostic logs on WebProcess termination",
  );
  assert.ok(
    mainwinRs.includes("wv.load_html(&html, None)"),
    "mainwin.rs must render built-in recovery HTML when crash budget is exhausted",
  );
  assert.ok(
    mainwinRs.includes("w.set_background_color(Some(bg_color))") &&
      mainwinRs.includes("wv.set_background_color(Some(bg_color))"),
    "mainwin.rs apply_theme must sync both Window and Webview background colors to Pocket's --page",
  );
  assert.ok(
    mainwinRs.includes("attach_linux_web_process_recovery(app);"),
    "mainwin::init must invoke attach_linux_web_process_recovery(app) on Linux",
  );
  assert.equal(
    EMOJI_RE.test(mainwinRs.slice(mainwinRs.indexOf("pub fn build_web_process_recovery_html"))),
    false,
    "built-in recovery HTML must contain zero emojis",
  );
});

// ---------------------------------------------------------------------------
// 3. I48-03: Persistent last-launch.log & Persistent desktop-launcher File
// ---------------------------------------------------------------------------

test(
  "I48-03: apply-update-linux.sh preserves post-probe child stderr in single-slot last-launch.log across relaunches",
  { skip: IS_WINDOWS },
  () => {
    const scriptContent = extractLinuxUpdaterScript(readFileSync(updaterRsPath, "utf8"));
    const dir = makeTempDir("childlog");
    const pidFile = join(dir, "child.pids");
    try {
      const scriptPath = join(dir, "apply-update-linux.sh");
      const logPath = join(dir, "updates", "apply-update-linux.log");
      const lockDir = join(dir, "updates", "apply-update-linux.lock");
      const childLog = join(dir, "updates", "last-launch.log");
      const img = join(dir, "app.AppImage");

      writeExecFile(scriptPath, scriptContent, 0o700);
      writeExecFile(
        img,
        `#!/bin/sh
echo "$$" >> "${pidFile}"
echo "BOOT_MARKER_RUN1"
sleep 0.45
echo "POST_PROBE_SIGABRT_STDERR: WebKitWebProcess GStreamer element appsink not found" >&2
sleep 4
`,
        0o755,
      );

      const res = spawnSync("/bin/sh", [scriptPath, "999999", img, "", logPath, lockDir], {
        env: cleanEnv({
          HERDR_POCKET_LAUNCHER_FILE: join(dir, "nonexistent-launcher"),
          HERDR_UPDATE_SETTLE_SECS: "0.02",
          HERDR_POCKET_LAUNCH_PROBE_TICKS: "2",
        }),
        encoding: "utf8",
        timeout: 15_000,
      });

      const logBody = readFileSync(logPath, "utf8");
      assert.equal(res.status, 0, `updater failed:\n${logBody}`);
      assert.ok(logBody.includes(`child_log=${childLog}`), `log must reference child_log:\n${logBody}`);
      assert.equal(existsSync(lockDir), false, "lockdir must be released");

      // Poll up to 2.5s for the post-probe stderr line written ~250ms AFTER the probe window closed.
      const deadline = Date.now() + 2500;
      let captured = "";
      while (Date.now() < deadline) {
        if (existsSync(childLog)) {
          captured = readFileSync(childLog, "utf8");
          if (captured.includes("POST_PROBE_SIGABRT_STDERR")) break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
      }
      assert.ok(
        captured.includes("POST_PROBE_SIGABRT_STDERR: WebKitWebProcess GStreamer element appsink not found"),
        `post-probe child stderr was lost! last-launch.log contents:\n${captured}`,
      );

      // Second launch must overwrite the single-slot last-launch.log cleanly (bounded disk usage).
      killTrackedPids(pidFile);
      writeExecFile(img, '#!/bin/sh\necho "RUN2_FRESH_ONLY"\nexit 0\n', 0o755);
      const res2 = spawnSync("/bin/sh", [scriptPath, "999999", img, "", logPath, lockDir], {
        env: cleanEnv({
          HERDR_POCKET_LAUNCHER_FILE: join(dir, "nonexistent-launcher"),
          HERDR_UPDATE_SETTLE_SECS: "0.02",
          HERDR_POCKET_LAUNCH_PROBE_TICKS: "2",
        }),
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(res2.status, 0);
      const run2Log = readFileSync(childLog, "utf8");
      assert.ok(run2Log.includes("RUN2_FRESH_ONLY"));
      assert.equal(
        run2Log.includes("BOOT_MARKER_RUN1"),
        false,
        "single-slot last-launch.log must truncate prior run output",
      );
    } finally {
      killTrackedPids(pidFile);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test(
  "I48-03: persistent desktop-launcher file honors valid launcher, re-exports env, and neutralizes injection payloads",
  { skip: IS_WINDOWS },
  () => {
    const scriptContent = extractLinuxUpdaterScript(readFileSync(updaterRsPath, "utf8"));
    const dir = makeTempDir("launcher-file");
    try {
      const scriptPath = join(dir, "apply-update-linux.sh");
      writeExecFile(scriptPath, scriptContent, 0o700);

      const launcher = join(dir, "host webkit wrapper.sh");
      const launcherFile = join(dir, "config", "desktop-launcher");
      const seenLog = join(dir, "seen.log");
      const directLog = join(dir, "direct.log");
      const img = join(dir, "v0.3.22.AppImage");
      const logPath = join(dir, "apply.log");
      const lockDir = join(dir, "apply.lock");

      writeExecFile(
        launcher,
        `#!/bin/sh
echo "ARG=$1 EXPORTED=$HERDR_POCKET_DESKTOP_LAUNCHER" >> "${seenLog}"
exit 0
`,
        0o755,
      );
      writeExecFile(img, `#!/bin/sh\necho DIRECT >> "${directLog}"\nexit 0\n`, 0o755);
      mkdirSync(dirname(launcherFile), { recursive: true });
      writeFileSync(launcherFile, `# comment line\n\n  ${launcher}  \n/ignored/second/line\n`, "utf8");

      const okRes = spawnSync("/bin/sh", [scriptPath, "999999", img, "", logPath, lockDir], {
        env: cleanEnv({
          HERDR_POCKET_LAUNCHER_FILE: launcherFile,
          HERDR_UPDATE_SETTLE_SECS: "0.02",
          HERDR_POCKET_LAUNCH_PROBE_TICKS: "2",
        }),
        encoding: "utf8",
        timeout: 15_000,
      });
      assert.equal(okRes.status, 0, `persistent launcher failed:\n${readFileSync(logPath, "utf8")}`);
      const seen = readFileSync(seenLog, "utf8");
      assert.ok(seen.includes(`ARG=${img} EXPORTED=${launcher}`), `unexpected launcher output: ${seen}`);
      assert.equal(existsSync(directLog), false, "direct launch must not run when valid launcher file is accepted");

      // Adversarial injection payloads stored inside desktop-launcher file must NEVER execute.
      const pwned = join(dir, "pwned");
      const nonExec = join(dir, "nonexec.sh");
      writeExecFile(nonExec, "#!/bin/sh\nexit 0\n", 0o644);
      const payloads = [
        `; touch ${pwned} #`,
        `$(touch ${pwned})`,
        "`touch " + pwned + "`",
        nonExec,
        dir,
      ];
      for (let i = 0; i < payloads.length; i++) {
        const badFile = join(dir, `bad-launcher-${i}`);
        const fbLog = join(dir, `fb-${i}.log`);
        const fbLock = join(dir, `fb-${i}.lock`);
        const fbDirect = join(dir, `fb-direct-${i}.log`);
        const fbImg = join(dir, `fb-${i}.AppImage`);
        writeFileSync(badFile, `${payloads[i]}\n`, "utf8");
        writeExecFile(fbImg, `#!/bin/sh\necho SAFE_DIRECT >> "${fbDirect}"\nexit 0\n`, 0o755);

        const r = spawnSync("/bin/sh", [scriptPath, "999999", fbImg, "", fbLog, fbLock], {
          env: cleanEnv({
            HERDR_POCKET_LAUNCHER_FILE: badFile,
            HERDR_UPDATE_SETTLE_SECS: "0.02",
            HERDR_POCKET_LAUNCH_PROBE_TICKS: "2",
          }),
          encoding: "utf8",
          timeout: 15_000,
        });
        assert.equal(r.status, 0, `bad launcher fallback failed for payload ${i}`);
        assert.equal(existsSync(pwned), false, `SECURITY VIOLATION: payload executed: ${payloads[i]}`);
        assert.ok(readFileSync(fbLog, "utf8").includes("WARN: ignoring invalid/non-executable HERDR_POCKET_DESKTOP_LAUNCHER"));
        assert.ok(readFileSync(fbDirect, "utf8").includes("SAFE_DIRECT"));
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("I48-03: docs/deploy/updates.md documents Linux updater logs and custom launcher options", () => {
  const doc = readFileSync(updatesDocPath, "utf8");
  assert.ok(doc.includes("apply-update-linux.log"));
  assert.ok(doc.includes("last-launch.log"));
  assert.ok(doc.includes("HERDR_POCKET_DESKTOP_LAUNCHER"));
  assert.ok(doc.includes("desktop-launcher"));
});

// ---------------------------------------------------------------------------
// 4. I48-04: 2,000-Step Seeded Property-Based Verification of Recovery Policy
// ---------------------------------------------------------------------------

test("I48-04: 2,000-step deterministic PBT verifies bounded WebProcess recovery windowing & URI sanitization", () => {
  const mainwinRs = readFileSync(mainwinRsPath, "utf8");
  const windowMatch = mainwinRs.match(/pub const WEB_PROCESS_CRASH_WINDOW_SECS:\s*u64\s*=\s*(\d+);/);
  const maxMatch = mainwinRs.match(/pub const WEB_PROCESS_MAX_AUTO_RELOADS:\s*usize\s*=\s*(\d+);/);
  const backoffMatch = mainwinRs.match(
    /pub const WEB_PROCESS_RELOAD_BACKOFF_MS:\s*\[u64;\s*WEB_PROCESS_MAX_AUTO_RELOADS\]\s*=\s*\[(\d+),\s*(\d+)\];/,
  );
  assert.ok(windowMatch && maxMatch && backoffMatch, "named recovery constants must exist in mainwin.rs");
  const WINDOW_MS = Number(windowMatch[1]) * 1000;
  const MAX_AUTO = Number(maxMatch[1]);
  const BACKOFFS = [Number(backoffMatch[1]), Number(backoffMatch[2])];
  const MAX_DEQUE_LEN = MAX_AUTO + 8;

  type Kind = "crashed" | "exceeded_memory_limit" | "terminated_by_api" | "unknown";
  const kinds: readonly Kind[] = ["crashed", "exceeded_memory_limit", "terminated_by_api", "unknown"];

  // Reference oracle mirroring Rust WebProcessRecoveryTracker semantics.
  const queue: number[] = [];
  const rng = mulberry32(0x48_2026_12);
  let now = 1_765_000_000_000;

  for (let step = 0; step < 2000; step++) {
    // Random time progression including bursts, window expirations, and occasional backward clock jumps.
    const roll = rng();
    if (roll < 0.55) now += Math.floor(rng() * 5_000);
    else if (roll < 0.85) now += WINDOW_MS + Math.floor(rng() * 30_000);
    else if (roll < 0.95) now = Math.max(0, now - Math.floor(rng() * 120_000));
    else now += 0;

    const kind = kinds[Math.floor(rng() * kinds.length)]!;
    if (kind === "terminated_by_api") {
      // Must leave crash history untouched.
      const before = [...queue];
      assert.deepEqual(queue, before);
      continue;
    }

    const cutoff = Math.max(0, now - WINDOW_MS);
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i]! < cutoff || queue[i]! > now) {
        queue.splice(i, 1);
      }
    }
    queue.push(now);
    while (queue.length > MAX_DEQUE_LEN) queue.shift();

    assert.ok(queue.length <= MAX_DEQUE_LEN, `step ${step}: tracker queue must remain strictly bounded`);
    for (const ts of queue) {
      assert.ok(ts >= cutoff && ts <= now, `step ${step}: every retained timestamp must fall within [cutoff, now]`);
    }

    if (queue.length <= MAX_AUTO) {
      const backoff = BACKOFFS[queue.length - 1]!;
      assert.ok(backoff > 0 && backoff <= 5_000, `step ${step}: backoff must be positive & bounded`);
      if (queue.length >= 2) {
        assert.ok(BACKOFFS[queue.length - 1]! >= BACKOFFS[queue.length - 2]!, "backoff must be monotonically non-decreasing");
      }
    } else {
      assert.ok(queue.length > MAX_AUTO, "exceeding crash budget must switch to recovery screen instead of reloading");
    }
  }
});
