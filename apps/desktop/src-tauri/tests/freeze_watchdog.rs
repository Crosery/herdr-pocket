use herdr_pocket_desktop_lib::freeze_watchdog::{
    clear_breadcrumb, consume_unrecovered_breadcrumb, drain_relay_for_test, emit_watchdog_event,
    flush_log_for_test, init_log_for_test, log_dir_for_test, report_unrecovered_on_boot,
    write_breadcrumb, FreezeBreadcrumb, FreezeWatchdogState, WatchdogEvent, WebViewHeartbeat,
    BREADCRUMB_FILE, FREEZE_WARN_MS, HEARTBEAT_INTERVAL_MS, SLEEP_JUMP_GUARD_MS, WATCHDOG_POLL_MS,
};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

static RELAY_QUEUE_TEST_LOCK: Mutex<()> = Mutex::new(());

fn shared_log_dir() -> PathBuf {
    static DIR: OnceLock<PathBuf> = OnceLock::new();
    let dir = DIR
        .get_or_init(|| {
            let d = unique_temp_dir("shared-log");
            init_log_for_test(d.clone());
            d
        })
        .clone();
    log_dir_for_test().unwrap_or(dir)
}

fn unique_temp_dir(label: &str) -> PathBuf {
    static SEQ: AtomicU64 = AtomicU64::new(0);
    let id = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!(
        "hp-freeze-watchdog-{label}-{}-{id}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn sample_ctx() -> WebViewHeartbeat {
    WebViewHeartbeat {
        page_path: Some("/workbench".into()),
        active_tab_kind: Some("file".into()),
        total_tabs: Some(12),
        active_file_ext: Some("png".into()),
        in_flight_preview_id: Some("pv_test_1".into()),
        in_flight_upload_id: None,
        in_flight_rpcs: Some(3),
    }
}

#[test]
fn freeze_detected_after_2500ms_writes_disk_log_relay_queue_and_recovers_cleanly() {
    let _guard = RELAY_QUEUE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    assert_eq!(HEARTBEAT_INTERVAL_MS, 1_000);
    assert_eq!(WATCHDOG_POLL_MS, 1_000);
    assert_eq!(FREEZE_WARN_MS, 2_500);

    let dir = unique_temp_dir("freeze-recover");
    let log_dir = shared_log_dir();
    let _ = drain_relay_for_test(10_000);

    let mut wd = FreezeWatchdogState::new();
    // Cold state before first JS heartbeat must not false-alarm.
    assert_eq!(wd.poll(1_000, 1_700_000_001_000, true), None);
    assert_eq!(wd.poll(5_000, 1_700_000_005_000, true), None);

    // Arm with first heartbeat at t=10_000ms.
    let base_wall = 1_700_000_010_000i64;
    assert_eq!(wd.record_heartbeat(10_000, base_wall, sample_ctx()), None);

    // Normal 1s polls up to 2_000ms gap must not trigger freeze.
    assert_eq!(wd.poll(11_000, base_wall + 1_000, true), None);
    assert_eq!(wd.poll(12_000, base_wall + 2_000, true), None);
    assert!(!wd.is_frozen());

    // At 13_000ms (gap = 3_000ms > 2_500ms), watchdog MUST detect freeze.
    let frozen_ev = wd
        .poll(13_000, base_wall + 3_000, true)
        .expect("must emit WatchdogEvent::Frozen when gap > 2500ms");
    match &frozen_ev {
        WatchdogEvent::Frozen { gap_ms, ctx, .. } => {
            assert_eq!(*gap_ms, 3_000);
            assert_eq!(ctx.active_file_ext.as_deref(), Some("png"));
            assert_eq!(ctx.total_tabs, Some(12));
        }
        other => panic!("expected Frozen, got {other:?}"),
    }
    assert!(wd.is_frozen());

    // Emitting Frozen writes breadcrumb + local log + relay queue even while WebView is dead.
    emit_watchdog_event(Some(&dir), &frozen_ev);
    assert!(dir.join(BREADCRUMB_FILE).is_file(), "freeze-breadcrumb.json must exist");

    // Subsequent poll while still frozen must not duplicate the freeze alarm.
    assert_eq!(wd.poll(14_000, base_wall + 4_000, true), None);

    // Heartbeat resumes at t=16_500ms -> emits Recovered and clears breadcrumb.
    let rec_ev = wd
        .record_heartbeat(16_500, base_wall + 6_500, sample_ctx())
        .expect("must emit WatchdogEvent::Recovered when heartbeat resumes");
    match &rec_ev {
        WatchdogEvent::Recovered { frozen_ms, .. } => assert_eq!(*frozen_ms, 6_500),
        other => panic!("expected Recovered, got {other:?}"),
    }
    assert!(!wd.is_frozen());
    emit_watchdog_event(Some(&dir), &rec_ev);
    assert!(
        !dir.join(BREADCRUMB_FILE).exists(),
        "breadcrumb must be removed upon recovery"
    );

    // Verify relay queue received both perf.freeze (error) and perf.freeze.recovered (info).
    let relayed = drain_relay_for_test(1_000);
    assert!(
        relayed.iter().any(|e| e["kind"] == "perf.freeze" && e["level"] == "error"),
        "relay queue must contain perf.freeze error entry: {relayed:?}"
    );
    assert!(
        relayed.iter().any(|e| e["kind"] == "perf.freeze.recovered"),
        "relay queue must contain perf.freeze.recovered entry: {relayed:?}"
    );

    // Verify local disk log deterministically contains both perf.freeze and perf.freeze.recovered.
    flush_log_for_test(5_000);
    let log_file = log_dir.join("herdr-pocket-desktop.log");
    let text = fs::read_to_string(&log_file).expect("shared disk log must exist after flush");
    assert!(text.contains("\"kind\":\"perf.freeze\""), "disk log missing perf.freeze");
    assert!(
        text.contains("\"kind\":\"perf.freeze.recovered\""),
        "disk log missing perf.freeze.recovered"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn cold_boot_reports_perf_freeze_unrecovered_and_consumes_breadcrumb_once() {
    let _guard = RELAY_QUEUE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = unique_temp_dir("unrecovered-boot");
    let log_dir = shared_log_dir();
    let _ = drain_relay_for_test(10_000);

    // Simulate previous process dying while frozen (unrecovered breadcrumb left on disk).
    let bc = FreezeBreadcrumb {
        recovered: false,
        started_wall_ms: 1_700_000_123_000,
        gap_ms: 4_200,
        ctx: sample_ctx(),
    };
    write_breadcrumb(&dir, &bc).expect("write atomic breadcrumb");
    assert!(dir.join(BREADCRUMB_FILE).is_file());

    let reported = report_unrecovered_on_boot(&dir).expect("must report unrecovered freeze on boot");
    assert_eq!(reported.gap_ms, 4_200);
    assert!(!reported.recovered);
    assert!(
        !dir.join(BREADCRUMB_FILE).exists(),
        "breadcrumb must be consumed after reporting"
    );
    // Second boot must not re-report.
    assert_eq!(report_unrecovered_on_boot(&dir), None);

    let relayed = drain_relay_for_test(1_000);
    assert!(
        relayed
            .iter()
            .any(|e| e["kind"] == "perf.freeze.unrecovered" && e["level"] == "error"),
        "relay queue must contain perf.freeze.unrecovered: {relayed:?}"
    );
    flush_log_for_test(5_000);
    let log_text = fs::read_to_string(log_dir.join("herdr-pocket-desktop.log"))
        .expect("disk log must exist after unrecovered boot flush");
    assert!(
        log_text.contains("\"kind\":\"perf.freeze.unrecovered\""),
        "disk log missing perf.freeze.unrecovered"
    );

    // Recovered breadcrumbs must never report as unrecovered.
    write_breadcrumb(
        &dir,
        &FreezeBreadcrumb {
            recovered: true,
            started_wall_ms: 1_700_000_200_000,
            gap_ms: 3_000,
            ctx: sample_ctx(),
        },
    )
    .expect("write recovered breadcrumb");
    assert_eq!(consume_unrecovered_breadcrumb(&dir), None);
    clear_breadcrumb(&dir);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn sleep_clock_jumps_and_hidden_window_never_trigger_false_freeze() {
    let mut wd = FreezeWatchdogState::new();
    let wall = 1_700_000_500_000i64;
    assert_eq!(wd.record_heartbeat(1_000, wall, sample_ctx()), None);

    // Case A: macOS deep sleep (monotonic clock paused +1s while wall clock jumped +600s).
    assert_eq!(
        wd.poll(2_000, wall + 600_000, true),
        None,
        "wall-clock sleep jump must reset baseline without firing perf.freeze"
    );
    assert!(!wd.is_frozen());

    // Case B: OS thread suspension where monotonic clock itself jumped > poll + SLEEP_JUMP_GUARD_MS.
    let mono_jump = 2_000 + WATCHDOG_POLL_MS + (SLEEP_JUMP_GUARD_MS as u64) + 500;
    assert_eq!(
        wd.poll(mono_jump, wall + 600_000 + (mono_jump - 2_000) as i64, true),
        None,
        "single-tick monotonic suspension jump must not fire perf.freeze"
    );
    assert!(!wd.is_frozen());

    // Case C: NTP backward wall-clock correction.
    assert_eq!(
        wd.poll(mono_jump + 1_000, wall + 500_000, true),
        None,
        "backward wall clock jump must not fire perf.freeze"
    );

    // Case D: Hidden window (App Nap / occluded) throttles WebView timers legitimately.
    let base_m = mono_jump + 1_000;
    let base_w = wall + 500_000;
    for step in 1..=6u64 {
        assert_eq!(
            wd.poll(base_m + step * 1_000, base_w + (step * 1_000) as i64, false),
            None,
            "hidden window must not emit false perf.freeze"
        );
    }
    assert!(!wd.is_frozen());
}

#[test]
fn heartbeat_sanitizes_tokens_and_paths_and_refuses_symlinks() {
    let dirty = WebViewHeartbeat {
        page_path: Some("Bearer dummy_secret_token_abcdef123456".into()),
        active_tab_kind: Some("file".into()),
        total_tabs: Some(3),
        active_file_ext: Some("html".into()),
        in_flight_preview_id: Some("hp_placeholder_token_987654321".into()),
        in_flight_upload_id: None,
        in_flight_rpcs: Some(1),
    }
    .sanitized();
    assert!(!dirty.page_path.as_deref().unwrap_or("").contains("abcdef123456"));
    assert!(!dirty.in_flight_preview_id.as_deref().unwrap_or("").contains("987654321"));

    #[cfg(unix)]
    {
        let dir = unique_temp_dir("symlink-guard");
        let decoy = dir.join("decoy.txt");
        fs::write(&decoy, b"untouched").expect("write decoy");
        let link = dir.join(BREADCRUMB_FILE);
        std::os::unix::fs::symlink(&decoy, &link).expect("create symlink");

        let res = write_breadcrumb(
            &dir,
            &FreezeBreadcrumb {
                recovered: false,
                started_wall_ms: 1,
                gap_ms: 3_000,
                ctx: sample_ctx(),
            },
        );
        assert!(res.is_err(), "write_breadcrumb must refuse symlink targets");
        assert_eq!(consume_unrecovered_breadcrumb(&dir), None);
        assert_eq!(fs::read_to_string(&decoy).unwrap(), "untouched");
        let _ = fs::remove_dir_all(&dir);
    }
}
