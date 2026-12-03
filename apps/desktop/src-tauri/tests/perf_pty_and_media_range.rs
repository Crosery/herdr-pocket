use std::time::{Duration, Instant};

use herdr_pocket_desktop_lib::{
    parse_byte_range_clamped, serve_pocket_local_for_method,
    warm_pool::{
        build_claim_labels, build_standby_cd_command, should_use_warm_pool, WarmShellEntry,
        WarmShellPool, WARM_POOL_MAX_AGE, WARM_POOL_TARGET,
    },
};

#[test]
fn warm_pool_policy_and_lifecycle() {
    assert!(WARM_POOL_TARGET >= 1 && WARM_POOL_TARGET <= 4);
    assert!(should_use_warm_pool(None));
    assert!(should_use_warm_pool(Some(&[])));
    assert!(!should_use_warm_pool(Some(&["claude".to_string()])));

    let mut pool = WarmShellPool::new(2, Duration::from_secs(60));
    let now = Instant::now();
    assert!(pool.needs_refill(now));

    let e1 = WarmShellEntry {
        terminal: "t-warm-1".into(),
        channel: 11,
        cwd: "/Users/demo".into(),
        cols: 120,
        rows: 36,
        automatic_input: true,
        created_at: now,
    };
    let e2 = WarmShellEntry {
        terminal: "t-warm-2".into(),
        channel: 12,
        cwd: "/Users/demo".into(),
        cols: 120,
        rows: 36,
        automatic_input: true,
        created_at: now,
    };
    let e3 = WarmShellEntry {
        terminal: "t-warm-3".into(),
        channel: 13,
        cwd: "/Users/demo".into(),
        cols: 120,
        rows: 36,
        automatic_input: true,
        created_at: now,
    };

    assert!(pool.push(e1).is_none());
    assert!(pool.push(e2).is_none());
    assert!(!pool.needs_refill(now));
    // Pushing beyond capacity returns the evicted overflow entry so caller can kill it cleanly.
    let evicted = pool.push(e3).expect("overflow entry must be returned for cleanup");
    assert_eq!(evicted.terminal, "t-warm-1");

    // Claim pops a ready standby shell and immediately marks pool needing refill.
    let claimed = pool.claim(now).expect("warm shell should be claimed");
    assert_eq!(claimed.terminal, "t-warm-2");
    assert!(pool.needs_refill(now));

    // Expired entries are purged on prune/claim.
    let expired_time = now + WARM_POOL_MAX_AGE + Duration::from_secs(1);
    let expired = pool.prune_expired(expired_time);
    assert_eq!(expired.len(), 1);
    assert_eq!(expired[0].terminal, "t-warm-3");
    assert!(pool.claim(expired_time).is_none());

    // Shutdown drain returns all remaining entries for terminal.kill cleanup.
    pool.push(WarmShellEntry {
        terminal: "t-warm-4".into(),
        channel: 14,
        cwd: "/Users/demo".into(),
        cols: 120,
        rows: 36,
        automatic_input: false,
        created_at: now,
    });
    let drained = pool.drain_all();
    assert_eq!(drained.len(), 1);
    assert_eq!(drained[0].terminal, "t-warm-4");
    assert!(pool.drain_all().is_empty());
}

#[test]
fn warm_pool_standby_cd_quoting_blocks_injection_and_skips_same_cwd() {
    // Same directory needs no cd command.
    assert_eq!(build_standby_cd_command("/Users/demo", "/Users/demo"), None);

    // Normal directory with spaces + single quote + shell metacharacters must be strictly single-quoted.
    let cmd = build_standby_cd_command("/Users/demo", "/tmp/my 'dir' $(id) `uname`; rm -rf /")
        .expect("should produce cd command");
    assert!(cmd.starts_with(" cd '"), "must start with leading space for HIST_IGNORE_SPACE: {cmd}");
    assert!(cmd.ends_with(" && clear\r"), "must end with clear + CR: {cmd}");
    assert!(
        cmd.contains("'\\''dir'\\''"),
        "single quotes must be POSIX escaped as '\\'': {cmd}"
    );
    // Reject control characters / newlines / NUL that could smuggle a second command.
    assert_eq!(build_standby_cd_command("/Users/demo", "/tmp/bad\nid"), None);
    assert_eq!(build_standby_cd_command("/Users/demo", "/tmp/bad\rid"), None);
    assert_eq!(build_standby_cd_command("/Users/demo", "/tmp/bad\0id"), None);
}

#[test]
fn warm_pool_claim_labels_clears_standby_and_sets_space_metadata() {
    let labels = build_claim_labels(Some(" proj "), Some("sp-1"), Some("tb-2"));
    assert_eq!(labels.get("pocket.standby").map(String::as_str), Some(""));
    assert_eq!(labels.get("where").map(String::as_str), Some("proj"));
    assert_eq!(labels.get("herdr.space").map(String::as_str), Some("sp-1"));
    assert_eq!(labels.get("herdr.tab").map(String::as_str), Some("tb-2"));

    let minimal = build_claim_labels(None, Some("  "), None);
    assert_eq!(minimal.len(), 1);
    assert_eq!(minimal.get("pocket.standby").map(String::as_str), Some(""));
}

#[test]
fn media_byte_range_caps_explicit_gigantic_ranges_and_head_returns_zero_body() {
    let total_500mb: u64 = 500 * 1024 * 1024;
    // Small AVFoundation/WebKit probe `bytes=0-1` MUST return exact 2 bytes.
    assert_eq!(
        parse_byte_range_clamped("bytes=0-1", total_500mb),
        Some(Ok((0, 1)))
    );
    // Explicit gigantic range `bytes=0-524287999` MUST be capped to avoid 500MB synchronous RAM reads.
    let (start, end) = parse_byte_range_clamped("bytes=0-524287999", total_500mb)
        .expect("range parsed")
        .expect("valid range");
    assert_eq!(start, 0);
    assert!(
        end - start + 1 <= 4 * 1024 * 1024,
        "explicit gigantic range must be capped <= 4 MiB, got {} bytes",
        end - start + 1
    );

    // HEAD request on a real local temp media file must return 200 + exact Content-Length + EMPTY body.
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("herdr-pocket-media-head-{nanos}"));
    std::fs::create_dir_all(&dir).unwrap();
    let sample = dir.join("clip.mp4");
    let payload = vec![0x42u8; 8192];
    std::fs::write(&sample, &payload).unwrap();

    let uri = format!(
        "pocket-local://localhost/file?path={}",
        sample.to_string_lossy()
    );
    let head_resp = serve_pocket_local_for_method(&uri, None, true);
    assert_eq!(head_resp.status().as_u16(), 200);
    assert_eq!(
        head_resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(
        head_resp.headers().get("content-length").and_then(|v| v.to_str().ok()),
        Some("8192")
    );
    assert_eq!(
        head_resp.headers().get("accept-ranges").and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    assert!(head_resp.body().is_empty(), "HEAD response must carry zero body bytes");

    let get_resp = serve_pocket_local_for_method(&uri, Some("bytes=0-1"), false);
    assert_eq!(get_resp.status().as_u16(), 206);
    assert_eq!(get_resp.body().len(), 2);

    let _ = std::fs::remove_dir_all(&dir);
}
