use std::time::{Duration, Instant};

use herdr_pocket_desktop_lib::{
    qos::{set_current_thread_qos, QosClass},
    warm_pool::{
        resolve_preattached_adopt_plan, WarmHint, WarmShellEntry, WarmShellPool, WARM_POOL_MAX_AGE,
    },
};

#[test]
fn b_pct_01_preattached_adopt_preserves_recorded_cols_when_early_frames_exist() {
    // When early frames already captured zsh PROMPT_SP (`%` + pre_cols-1 spaces + \r \r),
    // adopting into a narrower viewport MUST report (pre_cols, pre_rows) and defer KIND_RESIZE
    // so xterm parses PROMPT_SP at the recorded width first and never wraps `%` onto row 0.
    let plan = resolve_preattached_adopt_plan(138, 40, 128, 40, true);
    assert_eq!(plan.ret_cols, 138);
    assert_eq!(plan.ret_rows, 40);
    assert!(
        !plan.send_resize_now,
        "must not send KIND_RESIZE before xterm replays early_frames recorded at pre_cols"
    );

    // Same dimensions with early frames: no resize needed, return matching dims.
    let exact = resolve_preattached_adopt_plan(128, 40, 128, 40, true);
    assert_eq!(exact.ret_cols, 128);
    assert_eq!(exact.ret_rows, 40);
    assert!(!exact.send_resize_now);

    // Empty early buffer + size mismatch: safe and optimal to resize immediately.
    let empty_mismatch = resolve_preattached_adopt_plan(120, 36, 100, 32, false);
    assert_eq!(empty_mismatch.ret_cols, 100);
    assert_eq!(empty_mismatch.ret_rows, 32);
    assert!(empty_mismatch.send_resize_now);

    // Empty early buffer + matching dimensions: no redundant resize frame.
    let empty_match = resolve_preattached_adopt_plan(120, 36, 120, 36, false);
    assert_eq!(empty_match.ret_cols, 120);
    assert_eq!(empty_match.ret_rows, 36);
    assert!(!empty_match.send_resize_now);
}

#[test]
fn b_inst_01_warm_pool_prioritizes_exact_cwd_match_for_zero_cd_instant_launch() {
    let mut pool = WarmShellPool::new(2, WARM_POOL_MAX_AGE);
    let now = Instant::now();

    // Push older HOME standby shell first, then workspace-targeted standby shell second.
    assert!(pool
        .push(WarmShellEntry {
            terminal: "t-home".into(),
            channel: 10,
            cwd: "/Users/demo".into(),
            cols: 120,
            rows: 36,
            automatic_input: true,
            created_at: now - Duration::from_secs(10),
        })
        .is_none());
    assert!(pool
        .push(WarmShellEntry {
            terminal: "t-proj".into(),
            channel: 11,
            cwd: "/private/tmp/proj".into(),
            cols: 132,
            rows: 40,
            automatic_input: true,
            created_at: now - Duration::from_secs(2),
        })
        .is_none());

    assert!(pool.has_fresh_for_cwd("/private/tmp/proj", now));
    assert!(!pool.has_fresh_for_cwd("/private/tmp/other", now));

    // Claiming for `/private/tmp/proj` MUST pick `t-proj` (0ms cd, 0ms clear, 0ms Starship re-run)
    // instead of blindly popping older `t-home`.
    let (claimed, expired) = pool.claim_for_cwd("/private/tmp/proj", now);
    assert!(expired.is_empty());
    let hit = claimed.expect("exact cwd warm shell should be claimed");
    assert_eq!(hit.terminal, "t-proj");
    assert_eq!(hit.cwd, "/private/tmp/proj");
    assert_eq!(pool.len(), 1);

    // Claiming for an uncached cwd falls back cleanly to remaining fresh `t-home`.
    let (fallback, expired2) = pool.claim_for_cwd("/private/tmp/other", now);
    assert!(expired2.is_empty());
    assert_eq!(fallback.expect("fallback warm shell").terminal, "t-home");
    assert!(pool.is_empty());

    // Expired exact-cwd entry MUST be pruned and never returned.
    let stale_time = now - (WARM_POOL_MAX_AGE + Duration::from_secs(5));
    pool.push(WarmShellEntry {
        terminal: "t-stale-proj".into(),
        channel: 12,
        cwd: "/private/tmp/proj".into(),
        cols: 120,
        rows: 36,
        automatic_input: true,
        created_at: stale_time,
    });
    assert!(!pool.has_fresh_for_cwd("/private/tmp/proj", now));
    let (none_hit, pruned) = pool.claim_for_cwd("/private/tmp/proj", now);
    assert!(none_hit.is_none());
    assert_eq!(pruned.len(), 1);
    assert_eq!(pruned[0].terminal, "t-stale-proj");
}

#[test]
fn b_inst_02_warm_hint_normalizes_and_clamps_dimensions() {
    let hint = WarmHint::new("/private/tmp/proj".into(), 132, 42);
    assert_eq!(hint.cwd, "/private/tmp/proj");
    assert_eq!(hint.cols, 132);
    assert_eq!(hint.rows, 42);

    let clamped = WarmHint::new("/tmp".into(), 5, 999);
    assert_eq!(clamped.cols, 20);
    assert_eq!(clamped.rows, 200);
}

#[test]
fn b_qos_01_apple_silicon_qos_classes_apply_safely() {
    let h = std::thread::spawn(|| {
        let ok_bg = set_current_thread_qos(QosClass::Background);
        let ok_util = set_current_thread_qos(QosClass::Utility);
        let ok_ui = set_current_thread_qos(QosClass::UserInteractive);
        (ok_bg, ok_util, ok_ui)
    });
    let (ok_bg, ok_util, ok_ui) = h.join().expect("qos thread should not panic");
    #[cfg(target_os = "macos")]
    {
        assert!(ok_bg, "QOS_CLASS_BACKGROUND must succeed on macOS");
        assert!(ok_util, "QOS_CLASS_UTILITY must succeed on macOS");
        assert!(ok_ui, "QOS_CLASS_USER_INTERACTIVE must succeed on macOS");
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (ok_bg, ok_util, ok_ui);
    }
}
