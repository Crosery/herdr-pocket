use herdr_pocket_desktop_lib::{
    diagnostics, is_force_exit, mark_force_exit, reset_force_exit_for_test, should_prevent_close,
    updater::{
        is_applying_update, macos_apply_update_script, macos_relaunch_script,
        release_apply_update_guard, try_begin_apply_update,
    },
};
use std::sync::{Arc, Barrier, Mutex};
use std::time::{Duration, Instant};

static GUARD_TEST_LOCK: Mutex<()> = Mutex::new(());

#[test]
fn macos_updater_and_relaunch_scripts_enforce_launchservices_invariants() {
    let apply = macos_apply_update_script();
    let relaunch = macos_relaunch_script();

    for (name, script) in [("apply-update", apply), ("relaunch", relaunch)] {
        assert!(
            !script.contains("open -n"),
            "{name} script must NEVER use `open -n` (forces duplicate LaunchServices instance)"
        );
        assert!(
            !script.contains("Contents/MacOS/herdr-pocket-desktop"),
            "{name} script must NEVER direct-exec the binary bypassing LaunchServices"
        );
        assert!(
            script.contains("kill -TERM"),
            "{name} script must escalate stalled old PID with SIGTERM"
        );
        assert!(
            script.contains("kill -KILL"),
            "{name} script must escalate SIGTERM-ignoring old PID with SIGKILL"
        );
        assert!(
            script.contains("survived SIGKILL"),
            "{name} script must hard-abort if old process survives SIGKILL"
        );
        assert!(
            script.contains("mkdir \"$LOCK_DIR\""),
            "{name} script must enforce an exclusive single-flight lockdir"
        );
        assert!(
            script.contains("\"$OPEN_BIN\" \"$TARGET_APP\""),
            "{name} script must relaunch via LaunchServices `open \"$TARGET_APP\"`"
        );
        assert!(
            script.contains("LOG_FILE"),
            "{name} script must record post-mortem logs"
        );
    }

    // Staged .app must be deleted BEFORE lsregister -f and open so LaunchServices
    // never sees two copies of the bundle identifier simultaneously.
    let rm_staged_idx = apply
        .find("rm -rf \"$STAGED_APP\"")
        .expect("apply script must delete STAGED_APP");
    let lsreg_idx = apply
        .find("\"$LSREGISTER_BIN\" -f \"$TARGET_APP\"")
        .expect("apply script must refresh LaunchServices registration");
    let open_idx = apply
        .find("\"$OPEN_BIN\" \"$TARGET_APP\"")
        .expect("apply script must launch TARGET_APP");
    assert!(
        rm_staged_idx < lsreg_idx && lsreg_idx < open_idx,
        "order must be: remove staged app ({rm_staged_idx}) -> lsregister -f ({lsreg_idx}) -> open ({open_idx})"
    );
    assert!(
        apply.contains(".updating-") && apply.contains(".backup-"),
        "apply script must use non-.app temp and backup suffixes for atomic rollback"
    );
}

#[test]
fn rust_single_flight_apply_update_guard_allows_exactly_one_winner_under_concurrency() {
    let _serial = GUARD_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    release_apply_update_guard();
    assert!(!is_applying_update());

    let workers = 16;
    let barrier = Arc::new(Barrier::new(workers));
    let mut handles = Vec::with_capacity(workers);
    for _ in 0..workers {
        let b = Arc::clone(&barrier);
        handles.push(std::thread::spawn(move || {
            b.wait();
            try_begin_apply_update()
        }));
    }

    let winners = handles
        .into_iter()
        .map(|h| h.join().expect("worker thread panicked"))
        .filter(|&won| won)
        .count();
    assert_eq!(
        winners, 1,
        "exactly one caller must win the update/relaunch single-flight gate"
    );
    assert!(is_applying_update());
    assert!(!try_begin_apply_update());

    release_apply_update_guard();
    assert!(!is_applying_update());
}

#[test]
fn tray_close_prevention_is_bypassed_during_update_force_exit() {
    let _serial = GUARD_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    reset_force_exit_for_test();
    assert!(!is_force_exit());
    assert!(should_prevent_close(true, false));
    assert!(!should_prevent_close(false, false));

    mark_force_exit();
    assert!(is_force_exit());
    assert!(
        !should_prevent_close(true, is_force_exit()),
        "close-to-tray MUST NOT block update/relaunch shutdown"
    );
    assert!(!should_prevent_close(false, is_force_exit()));

    reset_force_exit_for_test();
}

#[test]
fn startup_os_version_is_fast_and_non_empty() {
    let started = Instant::now();
    let v1 = diagnostics::os_version();
    let first_elapsed = started.elapsed();
    let started2 = Instant::now();
    let v2 = diagnostics::os_version();
    let cached_elapsed = started2.elapsed();

    assert!(!v1.trim().is_empty(), "os_version must not be empty");
    assert_eq!(v1, v2, "os_version should be stable and cached");
    #[cfg(target_os = "macos")]
    {
        assert!(
            v1.starts_with("macOS "),
            "macOS os_version should start with `macOS `, got: {v1}"
        );
        assert!(
            first_elapsed < Duration::from_millis(200),
            "macOS os_version must not block startup on slow subprocesses (took {first_elapsed:?})"
        );
    }
    assert!(
        cached_elapsed < Duration::from_millis(50),
        "cached os_version must return immediately (took {cached_elapsed:?})"
    );
}

#[cfg(unix)]
mod unix_exec_tests {
    use herdr_pocket_desktop_lib::updater::{
        macos_apply_update_script, macos_relaunch_script, spawn_detached_shell_script,
    };
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::{Path, PathBuf};
    use std::process::{Child, Command, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(1);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "hp-mac-updater-test-{}-{}-{}",
                tag,
                std::process::id(),
                n
            ));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).expect("create temp dir");
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    struct ChildGuard(Option<Child>);
    impl ChildGuard {
        fn new(c: Child) -> Self {
            Self(Some(c))
        }
        fn pid(&self) -> u32 {
            self.0.as_ref().map(|c| c.id()).unwrap_or(0)
        }
        fn reap_if_dead(&mut self) -> bool {
            match self.0.as_mut() {
                Some(c) => matches!(c.try_wait(), Ok(Some(_))),
                None => true,
            }
        }
    }
    impl Drop for ChildGuard {
        fn drop(&mut self) {
            if let Some(mut c) = self.0.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }

    fn write_exec(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent dirs");
        }
        fs::write(path, content).expect("write executable");
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).expect("chmod 0755");
    }

    fn make_mock_app(bundle_path: &Path, version: &str) {
        let macos_dir = bundle_path.join("Contents/MacOS");
        fs::create_dir_all(&macos_dir).expect("create mock bundle");
        fs::write(
            bundle_path.join("Contents/Info.plist"),
            format!("<plist><dict><key>CFBundleShortVersionString</key><string>{version}</string></dict></plist>"),
        )
        .expect("write mock Info.plist");
        write_exec(
            &macos_dir.join("mock-app"),
            &format!("#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 1; done\n# ver={version}\n"),
        );
    }

    fn make_portable_ditto(dir: &Path) -> PathBuf {
        let p = dir.join("mock-ditto.sh");
        write_exec(&p, "#!/bin/sh\nset -e\ncp -R \"$1\" \"$2\"\n");
        p
    }

    fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if pred() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        pred()
    }

    #[test]
    fn macos_updater_kills_stubborn_sigterm_ignoring_old_pid_before_swap_and_launches_once() {
        let tmp = TempDir::new("stubborn-pid");
        let target_app = tmp.path().join("Herdr Pocket.app");
        let staged_app = tmp.path().join("staged/Herdr Pocket.app");
        let dmg_path = tmp.path().join("herdr-pocket-0.3.9-macos-arm64.dmg");
        let script_path = tmp.path().join("apply-update.sh");
        let log_path = tmp.path().join("apply-update.log");
        let lock_dir = tmp.path().join("apply-update.lock");
        let events_log = tmp.path().join("events.log");
        let ditto_bin = make_portable_ditto(tmp.path());

        make_mock_app(&target_app, "0.3.8");
        make_mock_app(&staged_app, "0.3.9");
        fs::write(&dmg_path, b"fake-dmg").unwrap();
        write_exec(&script_path, macos_apply_update_script());

        // Spawn stubborn OLD_PID that traps & ignores SIGTERM.
        let old_proc = ChildGuard::new(
            Command::new("/bin/sh")
                .args(["-c", "trap '' TERM; while true; do sleep 1; done"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn stubborn old pid"),
        );
        // Spawn a SECOND lingering instance executing from inside Target.app/Contents/MacOS/.
        let extra_proc = ChildGuard::new(
            Command::new(target_app.join("Contents/MacOS/mock-app"))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn lingering second bundle process"),
        );

        // Give both mock processes a moment to install their SIGTERM traps.
        std::thread::sleep(Duration::from_millis(120));
        let old_pid = old_proc.pid();
        let extra_pid = extra_proc.pid();

        // Mock lsregister checks staged_app is already gone before registering.
        let mock_lsreg = tmp.path().join("mock-lsregister.sh");
        write_exec(
            &mock_lsreg,
            &format!(
                "#!/bin/sh\nSTAGED=\"{}\"\n[ -e \"$STAGED\" ] && echo \"ERR_STAGED_STILL_EXISTS\" >> \"{}\"\necho \"LSREG $*\" >> \"{}\"\n",
                staged_app.display(),
                events_log.display(),
                events_log.display()
            ),
        );

        // Mock open asserts: no `-n`, both old & extra PIDs are already dead, and target is 0.3.9.
        let mock_open = tmp.path().join("mock-open.sh");
        write_exec(
            &mock_open,
            &format!(
                r#"#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-n" ]; then
    echo "ERR_FORBIDDEN_DASH_N" >> "{events}"
    exit 99
  fi
done
if kill -0 "{old_pid}" 2>/dev/null; then
  echo "ERR_OLD_PID_STILL_ALIVE" >> "{events}"
  exit 98
fi
if kill -0 "{extra_pid}" 2>/dev/null; then
  echo "ERR_EXTRA_PID_STILL_ALIVE" >> "{events}"
  exit 97
fi
if ! grep -q "0.3.9" "$1/Contents/Info.plist" 2>/dev/null; then
  echo "ERR_NOT_SWAPPED" >> "{events}"
  exit 96
fi
echo "OPEN $*" >> "{events}"
"#,
                events = events_log.display(),
                old_pid = old_pid,
                extra_pid = extra_pid,
            ),
        );

        // Reap children asynchronously once SIGKILL kills them so `kill -0` returns ESRCH
        // (remember on Unix a zombie still responds to `kill -0` until its parent calls wait!).
        let old_reap = std::thread::spawn(move || {
            let mut g = old_proc;
            let dead = wait_until(Duration::from_secs(10), || g.reap_if_dead());
            dead
        });
        let extra_reap = std::thread::spawn(move || {
            let mut g = extra_proc;
            let dead = wait_until(Duration::from_secs(10), || g.reap_if_dead());
            dead
        });

        let status = Command::new("/bin/sh")
            .arg(&script_path)
            .arg(old_pid.to_string())
            .arg(&staged_app)
            .arg(&target_app)
            .arg(&dmg_path)
            .arg(&log_path)
            .arg(&lock_dir)
            .env("HERDR_UPDATE_OPEN_BIN", &mock_open)
            .env("HERDR_UPDATE_LSREGISTER_BIN", &mock_lsreg)
            .env("HERDR_UPDATE_DITTO_BIN", &ditto_bin)
            .env("HERDR_UPDATE_GRACE_TICKS", "2")
            .env("HERDR_UPDATE_TERM_TICKS", "3")
            .env("HERDR_UPDATE_KILL_TICKS", "20")
            .env("HERDR_UPDATE_SETTLE_SECS", "0.05")
            .env("HERDR_UPDATE_SKIP_ADMIN_PROMPT", "1")
            .status()
            .expect("run apply-update.sh");

        let log_body = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(
            status.success(),
            "apply-update.sh failed: status={status}\nlog:\n{log_body}"
        );
        assert!(old_reap.join().unwrap(), "stubborn OLD_PID was not killed");
        assert!(
            extra_reap.join().unwrap(),
            "lingering second bundle PID was not killed"
        );

        let events = fs::read_to_string(&events_log).unwrap_or_default();
        assert!(
            !events.contains("ERR_"),
            "invariant violation during open/lsregister:\n{events}\nlog:\n{log_body}"
        );
        let open_lines: Vec<&str> = events.lines().filter(|l| l.starts_with("OPEN ")).collect();
        assert_eq!(
            open_lines.len(),
            1,
            "must launch updated app EXACTLY ONCE, got:\n{events}"
        );
        let lsreg_pos = events.find("LSREG ").expect("lsregister should run");
        let open_pos = events.find("OPEN ").expect("open should run");
        assert!(lsreg_pos < open_pos, "lsregister must run before open");

        let plist = fs::read_to_string(target_app.join("Contents/Info.plist")).unwrap();
        assert!(plist.contains("0.3.9"), "target bundle must be upgraded to 0.3.9");
        assert!(!staged_app.exists(), "staged .app must be cleaned up");
        assert!(!dmg_path.exists(), "DMG must be cleaned up");
        assert!(!lock_dir.exists(), "lockdir must be cleaned up on exit");
        assert!(
            log_body.contains("sending SIGTERM") && log_body.contains("sending SIGKILL"),
            "log must record SIGTERM -> SIGKILL escalation:\n{log_body}"
        );
    }

    #[test]
    fn spawn_detached_shell_script_places_helper_in_new_session() {
        let tmp = TempDir::new("setsid");
        let script_path = tmp.path().join("check-sid.sh");
        let out_path = tmp.path().join("sid.txt");
        write_exec(
            &script_path,
            "#!/bin/sh\nps -o pgid=,pid= -p \"$$\" > \"$1\"\n",
        );

        let mut child = spawn_detached_shell_script(
            &script_path,
            &[out_path.to_string_lossy().into_owned()],
        )
        .expect("spawn detached script");
        let status = child.wait().expect("wait detached script");
        assert!(status.success());

        let text = fs::read_to_string(&out_path).expect("read pgid output");
        let nums: Vec<i32> = text
            .split_whitespace()
            .filter_map(|s| s.parse::<i32>().ok())
            .collect();
        assert_eq!(nums.len(), 2, "expected pgid and pid, got: {text}");
        let (child_pgid, child_pid) = (nums[0], nums[1]);
        let my_pgid = unsafe { libc::getpgrp() };
        assert_eq!(
            child_pgid, child_pid,
            "detached helper must be its own process group/session leader (setsid)"
        );
        assert_ne!(
            child_pgid, my_pgid,
            "detached helper must NOT remain in parent app's process group"
        );
    }

    #[test]
    fn macos_updater_concurrent_storm_runs_swap_and_launch_exactly_once() {
        let tmp = TempDir::new("concurrent-storm");
        let target_app = tmp.path().join("Herdr Pocket.app");
        let staged_app = tmp.path().join("staged/Herdr Pocket.app");
        let script_path = tmp.path().join("apply-update.sh");
        let log_path = tmp.path().join("apply-update.log");
        let lock_dir = tmp.path().join("apply-update.lock");
        let open_log = tmp.path().join("open.log");
        let ditto_bin = make_portable_ditto(tmp.path());

        make_mock_app(&target_app, "0.3.8");
        make_mock_app(&staged_app, "0.3.9");
        write_exec(&script_path, macos_apply_update_script());

        let mock_open = tmp.path().join("mock-open.sh");
        write_exec(
            &mock_open,
            &format!("#!/bin/sh\necho \"OPEN $*\" >> \"{}\"\n", open_log.display()),
        );
        let mock_lsreg = tmp.path().join("mock-lsreg.sh");
        write_exec(&mock_lsreg, "#!/bin/sh\nexit 0\n");

        // Spawn a short-lived old process so the lock is held long enough for all 8 contenders to collide.
        let mut short_old = Command::new("/bin/sh")
            .args(["-c", "sleep 0.35"])
            .spawn()
            .expect("spawn short-lived old pid");
        let old_pid = short_old.id();
        let reaper = std::thread::spawn(move || {
            let _ = short_old.wait();
        });

        let mut helpers = Vec::new();
        for _ in 0..8 {
            helpers.push(
                Command::new("/bin/sh")
                    .arg(&script_path)
                    .arg(old_pid.to_string())
                    .arg(&staged_app)
                    .arg(&target_app)
                    .arg("")
                    .arg(&log_path)
                    .arg(&lock_dir)
                    .env("HERDR_UPDATE_OPEN_BIN", &mock_open)
                    .env("HERDR_UPDATE_LSREGISTER_BIN", &mock_lsreg)
                    .env("HERDR_UPDATE_DITTO_BIN", &ditto_bin)
                    .env("HERDR_UPDATE_GRACE_TICKS", "20")
                    .env("HERDR_UPDATE_SETTLE_SECS", "0.05")
                    .env("HERDR_UPDATE_SKIP_ADMIN_PROMPT", "1")
                    .spawn()
                    .expect("spawn contender"),
            );
        }

        for mut h in helpers {
            let st = h.wait().expect("wait helper");
            assert!(st.success(), "every helper (winner & deduplicated losers) must exit 0");
        }
        reaper.join().unwrap();

        let opens = fs::read_to_string(&open_log).unwrap_or_default();
        let open_count = opens.lines().filter(|l| l.starts_with("OPEN ")).count();
        assert_eq!(
            open_count, 1,
            "8-way concurrent update storm must launch app EXACTLY ONCE, got:\n{opens}"
        );
        let plist = fs::read_to_string(target_app.join("Contents/Info.plist")).unwrap();
        assert!(plist.contains("0.3.9"));
        assert!(!lock_dir.exists());
    }

    #[test]
    fn macos_updater_recovers_stale_lock_and_retries_transient_open_failure() {
        let tmp = TempDir::new("stale-lock-retry");
        let target_app = tmp.path().join("Herdr Pocket.app");
        let staged_app = tmp.path().join("staged/Herdr Pocket.app");
        let script_path = tmp.path().join("apply-update.sh");
        let log_path = tmp.path().join("apply-update.log");
        let lock_dir = tmp.path().join("apply-update.lock");
        let open_attempts = tmp.path().join("open-attempts.log");
        let ditto_bin = make_portable_ditto(tmp.path());

        make_mock_app(&target_app, "0.3.8");
        make_mock_app(&staged_app, "0.3.9");
        write_exec(&script_path, macos_apply_update_script());

        // Pre-seed a stale lock held by a dead PID.
        fs::create_dir_all(&lock_dir).unwrap();
        fs::write(lock_dir.join("pid"), "999999\n").unwrap();

        // Mock open fails on attempt #1 (simulating transient LaunchServices -600) and succeeds on #2.
        let mock_open = tmp.path().join("mock-flaky-open.sh");
        write_exec(
            &mock_open,
            &format!(
                "#!/bin/sh\necho attempt >> \"{a}\"\nCOUNT=$(wc -l < \"{a}\" | tr -d ' ')\nif [ \"$COUNT\" -eq 1 ]; then\n  echo \"LSOpenURLsWithRole() failed with error -600\" >&2\n  exit 1\nfi\nexit 0\n",
                a = open_attempts.display()
            ),
        );
        let mock_lsreg = tmp.path().join("mock-lsreg.sh");
        write_exec(&mock_lsreg, "#!/bin/sh\nexit 0\n");

        let status = Command::new("/bin/sh")
            .arg(&script_path)
            .arg("999998")
            .arg(&staged_app)
            .arg(&target_app)
            .arg("")
            .arg(&log_path)
            .arg(&lock_dir)
            .env("HERDR_UPDATE_OPEN_BIN", &mock_open)
            .env("HERDR_UPDATE_LSREGISTER_BIN", &mock_lsreg)
            .env("HERDR_UPDATE_DITTO_BIN", &ditto_bin)
            .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
            .env("HERDR_UPDATE_SKIP_ADMIN_PROMPT", "1")
            .status()
            .expect("run apply-update.sh");

        let log_body = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(status.success(), "expected recovery success:\n{log_body}");
        assert!(
            log_body.contains("removing stale lock"),
            "log should confirm stale lock recovery:\n{log_body}"
        );
        let attempts = fs::read_to_string(&open_attempts).unwrap_or_default();
        assert_eq!(attempts.lines().count(), 2, "must retry open exactly once");
        assert!(!lock_dir.exists());
    }

    #[test]
    fn macos_updater_preserves_target_and_skips_relaunch_when_swap_fails() {
        let tmp = TempDir::new("swap-fail-rollback");
        let target_app = tmp.path().join("Herdr Pocket.app");
        let staged_app = tmp.path().join("staged/Herdr Pocket.app");
        let script_path = tmp.path().join("apply-update.sh");
        let log_path = tmp.path().join("apply-update.log");
        let lock_dir = tmp.path().join("apply-update.lock");
        let open_log = tmp.path().join("open.log");

        make_mock_app(&target_app, "0.3.8");
        make_mock_app(&staged_app, "0.3.9");
        write_exec(&script_path, macos_apply_update_script());

        let failing_ditto = tmp.path().join("failing-ditto.sh");
        write_exec(&failing_ditto, "#!/bin/sh\nexit 1\n");
        let mock_open = tmp.path().join("mock-open.sh");
        write_exec(
            &mock_open,
            &format!("#!/bin/sh\necho \"OPEN $*\" >> \"{}\"\n", open_log.display()),
        );

        let status = Command::new("/bin/sh")
            .arg(&script_path)
            .arg("999997")
            .arg(&staged_app)
            .arg(&target_app)
            .arg("")
            .arg(&log_path)
            .arg(&lock_dir)
            .env("HERDR_UPDATE_OPEN_BIN", &mock_open)
            .env("HERDR_UPDATE_DITTO_BIN", &failing_ditto)
            .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
            .env("HERDR_UPDATE_SKIP_ADMIN_PROMPT", "1")
            .status()
            .expect("run apply-update.sh");

        assert!(!status.success(), "swap failure must exit non-zero");
        let plist = fs::read_to_string(target_app.join("Contents/Info.plist")).unwrap();
        assert!(
            plist.contains("0.3.8"),
            "existing target bundle must remain intact on failed swap"
        );
        assert!(
            staged_app.exists(),
            "staged bundle must be preserved on failed swap"
        );
        assert!(
            !open_log.exists(),
            "must NEVER relaunch when bundle swap failed"
        );
        assert!(!lock_dir.exists());
    }

    #[test]
    fn macos_relaunch_script_kills_stubborn_pid_and_launches_once_without_dash_n() {
        let tmp = TempDir::new("relaunch-stubborn");
        let target_app = tmp.path().join("Herdr Pocket.app");
        let script_path = tmp.path().join("relaunch.sh");
        let log_path = tmp.path().join("relaunch.log");
        let lock_dir = tmp.path().join("relaunch.lock");
        let open_log = tmp.path().join("open.log");

        make_mock_app(&target_app, "0.3.9");
        write_exec(&script_path, macos_relaunch_script());

        let old_proc = ChildGuard::new(
            Command::new("/bin/sh")
                .args(["-c", "trap '' TERM; while true; do sleep 1; done"])
                .spawn()
                .expect("spawn stubborn pid"),
        );
        std::thread::sleep(Duration::from_millis(100));
        let old_pid = old_proc.pid();
        let reaper = std::thread::spawn(move || {
            let mut g = old_proc;
            wait_until(Duration::from_secs(10), || g.reap_if_dead())
        });

        let mock_open = tmp.path().join("mock-open.sh");
        write_exec(
            &mock_open,
            &format!(
                "#!/bin/sh\nfor a in \"$@\"; do [ \"$a\" = \"-n\" ] && exit 99; done\nkill -0 \"{old_pid}\" 2>/dev/null && exit 98\necho \"OPEN $*\" >> \"{}\"\n",
                open_log.display()
            ),
        );

        let status = Command::new("/bin/sh")
            .arg(&script_path)
            .arg(old_pid.to_string())
            .arg(&target_app)
            .arg(&log_path)
            .arg(&lock_dir)
            .env("HERDR_UPDATE_OPEN_BIN", &mock_open)
            .env("HERDR_UPDATE_GRACE_TICKS", "2")
            .env("HERDR_UPDATE_TERM_TICKS", "3")
            .env("HERDR_UPDATE_KILL_TICKS", "20")
            .env("HERDR_UPDATE_SETTLE_SECS", "0.02")
            .status()
            .expect("run relaunch.sh");

        let log_body = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(status.success(), "relaunch.sh failed:\n{log_body}");
        assert!(reaper.join().unwrap(), "old PID must be terminated before relaunch");
        let opens = fs::read_to_string(&open_log).unwrap_or_default();
        assert_eq!(opens.lines().filter(|l| l.starts_with("OPEN ")).count(), 1);
        assert!(!lock_dir.exists());
    }
}
