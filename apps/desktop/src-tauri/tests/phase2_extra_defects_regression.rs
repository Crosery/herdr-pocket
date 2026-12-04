//! Permanent regression tests for Phase-2 extra code-verified Rust defects:
//! 1. `browser::bounds_or_parent_changed_significantly`: vertical window resize shifting
//!    AppKit `parent_h` (and thus `appkit_y = parent_h - y - height`) must NOT be skipped
//!    even when CSS `(x, y, width, height)` did not change.
//! 2. `cookies::CookieSyncDiffCache`: committing `next_hashes` after a cookie deletion
//!    (when `changed` is empty) must prune deleted cookies so a re-added cookie with the
//!    same value later is NOT wrongly skipped as unchanged.
//! 3. `serve_pocket_local_for_method`: 0-byte unranged GET -> 200, 0-byte ranged GET -> 416,
//!    >8 MB unranged GET -> 200 full bytes, >8 MB ranged GET -> 206 clamped to 2 MB.

use herdr_pocket_desktop_lib::browser::{bounds_or_parent_changed_significantly, Rect};
use herdr_pocket_desktop_lib::cookies::{CookieSyncDiffCache, Plain};
use herdr_pocket_desktop_lib::{serve_pocket_local_for_method, MAX_LOCAL_RANGE_CHUNK};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn temp_dir(prefix: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("{prefix}-{}-{nanos}", std::process::id()));
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn encode_query_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn plain_cookie(host: &str, name: &str, value: &str) -> Plain {
    Plain {
        host_key: host.to_string(),
        path: "/".to_string(),
        name: name.to_string(),
        value: value.to_string(),
        expires: Some(1_950_000_000),
        secure: true,
        http_only: true,
        same_site: 1,
        partition_key: None,
    }
}

#[test]
fn bounds_dedup_tracks_parent_height_changes_for_appkit_y_flip() {
    let rect = Rect {
        x: 240.0,
        y: 88.0,
        width: 1200.0,
        height: 700.0,
    };
    assert!(bounds_or_parent_changed_significantly(None, rect, 900.0));
    let cached = Some((rect.x, rect.y, rect.width, rect.height, 900.0));

    // Identical rect and sub-0.5pt parent_h jitter -> skip redundant AppKit relayout.
    assert!(!bounds_or_parent_changed_significantly(cached, rect, 900.4));

    // Identical CSS rect, but vertical window resize changed parent_h by 40pt ->
    // appkit_y = parent_h - y - height shifted by 40pt, so setFrame MUST run!
    assert!(bounds_or_parent_changed_significantly(cached, rect, 940.0));
    assert!(bounds_or_parent_changed_significantly(cached, rect, 860.0));
}

#[test]
fn cookie_diff_cache_commit_on_deletion_prunes_removed_cookie_hashes() {
    let mut cache = CookieSyncDiffCache::new();
    let initial = vec![
        plain_cookie(".example.com", "sid", "tok-1"),
        plain_cookie(".example.com", "prefs", "dark"),
    ];
    let p1 = cache.diff_for_target("cdp:sp-del", "chrome:Default", initial, false);
    assert_eq!(p1.changed.len(), 2);
    cache.commit("cdp:sp-del", "chrome:Default", p1.next_hashes);

    // User logs out -> `sid` deleted from Chrome, `prefs` untouched.
    // `changed` is empty (0 writes needed), yet `next_hashes` has only 1 entry (`prefs`).
    let after_logout = vec![plain_cookie(".example.com", "prefs", "dark")];
    let p2 = cache.diff_for_target("cdp:sp-del", "chrome:Default", after_logout, false);
    assert_eq!(p2.changed.len(), 0);
    assert_eq!(p2.unchanged_count, 1);
    assert_eq!(p2.next_hashes.len(), 1);
    cache.commit("cdp:sp-del", "chrome:Default", p2.next_hashes);

    // Later, `sid` reappears with the exact same value `"tok-1"`.
    // Because `p2.next_hashes` was committed, `sid` MUST be detected as changed (not skipped!).
    let relogin = vec![
        plain_cookie(".example.com", "sid", "tok-1"),
        plain_cookie(".example.com", "prefs", "dark"),
    ];
    let p3 = cache.diff_for_target("cdp:sp-del", "chrome:Default", relogin, false);
    assert_eq!(p3.changed.len(), 1, "re-added cookie must be detected after deletion commit");
    assert_eq!(p3.changed[0].name, "sid");
    assert_eq!(p3.unchanged_count, 1);
}

#[test]
fn pocket_local_distinguishes_unranged_full_get_from_clamped_ranged_get_and_zero_byte_cases() {
    let dir = temp_dir("hp-p2-local-get");

    // 1. 0-byte file: unranged GET -> 200 empty; ranged GET -> 416 bytes */0.
    let empty_file = dir.join("empty.bin");
    fs::write(&empty_file, b"").expect("write empty");
    let empty_uri = format!(
        "pocket-local://localhost/file?path={}",
        encode_query_component(&empty_file.to_string_lossy())
    );
    let empty_unranged = serve_pocket_local_for_method(&empty_uri, None, false);
    assert_eq!(empty_unranged.status().as_u16(), 200);
    assert_eq!(empty_unranged.body().len(), 0);

    let empty_ranged = serve_pocket_local_for_method(&empty_uri, Some("bytes=0-0"), false);
    assert_eq!(empty_ranged.status().as_u16(), 416);
    assert_eq!(
        empty_ranged
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some("bytes */0")
    );

    // 2. 9 MB file: unranged GET returns full 9 MB 200 OK; ranged GET `bytes=0-` clamps to 2 MB 206.
    let big_file = dir.join("spec.pdf");
    let big_len = 9 * 1024 * 1024;
    let payload = vec![0x55u8; big_len];
    fs::write(&big_file, &payload).expect("write 9MB file");
    let big_uri = format!(
        "pocket-local://localhost/file?path={}",
        encode_query_component(&big_file.to_string_lossy())
    );

    let full = serve_pocket_local_for_method(&big_uri, None, false);
    assert_eq!(full.status().as_u16(), 200);
    assert_eq!(full.body().len(), big_len);

    let ranged = serve_pocket_local_for_method(&big_uri, Some("bytes=0-"), false);
    assert_eq!(ranged.status().as_u16(), 206);
    assert_eq!(ranged.body().len() as u64, MAX_LOCAL_RANGE_CHUNK);

    let _ = fs::remove_dir_all(&dir);
}
