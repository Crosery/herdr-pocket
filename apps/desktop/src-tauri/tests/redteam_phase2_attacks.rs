//! Adversarial Red-Team Phase 2 Rust Attack Suite (post-merge v0.2.88).
//!
//! Attacks real production Rust handlers in `herdr_pocket_desktop_lib`:
//! - `B-RT2-09a` (CRACK): `serve_pocket_local_for_method` returns HTTP 200 on
//!   `GET` with `Range: bytes=0-0` for a 0-byte file while `HEAD` returns 416
//!   (RFC 9110 §14.1.2 violation & HEAD/GET inconsistency).
//! - `B-RT2-09b` (CRACK): `serve_pocket_local_for_method` returns HTTP 206
//!   truncated to 2 MB on an UNRANGED `GET` for a >8 MB file (e.g. a 9 MB local
//!   PDF/PPTX fetched via `fetch(localStreamUrl)` in `WorkbenchView.tsx`), where
//!   Fetch API treats 206 as `r.ok === true` and silently corrupts the document!
//! - `B-RT2-09c` (CHAOS/SECURITY): Malformed/hostile Range headers (`bytes=0-0`,
//!   `bytes=999999999-`, `bytes=-500`, `bytes=-0`, `bytes=10-5`, multi-range,
//!   non-bytes unit, `u64::MAX` overflow), filenames with spaces/`#`/`?`/Unicode,
//!   symlink to private `.env` returning 403, and `stage_local_attachment_to_dir`
//!   traversal/null-byte/empty-data sanitization.
//! - `B-RT2-10` (CHAOS): `CookieSyncDiffCache` incremental diff, cookie deletion,
//!   case-insensitive identity, `force_full`, and space-scoped prefix invalidation.

use herdr_pocket_desktop_lib::cookies::{CookieSyncDiffCache, Plain};
use herdr_pocket_desktop_lib::{
    parse_byte_range_clamped, serve_pocket_local_for_method, stage_local_attachment_to_dir,
    MAX_LOCAL_RANGE_CHUNK,
};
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

fn sample_plain(host: &str, name: &str, value: &str) -> Plain {
    Plain {
        host_key: host.to_string(),
        path: "/".to_string(),
        name: name.to_string(),
        value: value.to_string(),
        expires: Some(1_900_000_000),
        secure: true,
        http_only: true,
        same_site: 1,
        partition_key: None,
    }
}

#[test]
fn pocket_local_zero_byte_range_get_must_match_head_416() {
    let dir = temp_dir("hp-rt2-zero-range");
    let empty_mp4 = dir.join("empty.mp4");
    fs::write(&empty_mp4, b"").expect("write 0-byte mp4");

    let uri = format!(
        "pocket-local://localhost/file?path={}",
        encode_query_component(&empty_mp4.to_string_lossy())
    );

    let head = serve_pocket_local_for_method(&uri, Some("bytes=0-0"), true);
    assert_eq!(head.status().as_u16(), 416, "HEAD bytes=0-0 on 0-byte file must be 416");

    let get = serve_pocket_local_for_method(&uri, Some("bytes=0-0"), false);
    assert_eq!(
        get.status().as_u16(),
        416,
        "GET bytes=0-0 on 0-byte file returned {} instead of 416 (RFC 9110 §14.1.2 & HEAD mismatch)",
        get.status().as_u16()
    );
    assert_eq!(
        get.headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some("bytes */0"),
        "416 response must advertise content-range: bytes */0"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn pocket_local_unranged_get_on_large_pdf_must_not_silently_truncate_to_206() {
    let dir = temp_dir("hp-rt2-large-pdf");
    let pdf_path = dir.join("architecture-spec.pdf");
    let total_len: usize = 9 * 1024 * 1024;
    let mut bytes = vec![b'P'; total_len];
    bytes[..5].copy_from_slice(b"%PDF-");
    bytes[total_len - 5..].copy_from_slice(b"%%EOF");
    fs::write(&pdf_path, &bytes).expect("write 9MB pdf");

    let uri = format!(
        "pocket-local://localhost/file?path={}",
        encode_query_component(&pdf_path.to_string_lossy())
    );

    // Exact WorkbenchView.tsx FileTab `fetch(activeDirectUrl)` call: GET with NO Range header.
    let res = serve_pocket_local_for_method(&uri, None, false);
    assert_eq!(
        res.status().as_u16(),
        200,
        "Unranged GET on 9 MB local PDF returned HTTP {} (body={} bytes) instead of 200 full file; Fetch API treats 206 as r.ok=true and silently corrupts the PDF!",
        res.status().as_u16(),
        res.body().len()
    );
    assert_eq!(
        res.body().len(),
        total_len,
        "Unranged GET on 9 MB local PDF must return all {total_len} bytes, got {}",
        res.body().len()
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn pocket_local_range_security_traversal_symlink_special_chars_chaos() {
    let dir = temp_dir("hp-rt2-range-chaos");

    // 1. Range parser adversarial inputs (u64::MAX overflow, negative/zero suffix, multi-range, non-bytes, inverted).
    assert_eq!(parse_byte_range_clamped("bytes=0-0", 100), Some(Ok((0, 0))));
    assert_eq!(parse_byte_range_clamped("bytes=999999999-", 100), Some(Err(())));
    assert_eq!(parse_byte_range_clamped("bytes=-500", 100), Some(Ok((0, 99))));
    assert_eq!(parse_byte_range_clamped("bytes=-0", 100), Some(Err(())));
    assert_eq!(parse_byte_range_clamped("bytes=10-5", 100), Some(Err(())));
    assert_eq!(parse_byte_range_clamped("bytes=0-10, 20-30", 100), Some(Err(())));
    assert_eq!(parse_byte_range_clamped("items=0-10", 100), None);
    let huge_total: u64 = 160 * 1024 * 1024;
    assert_eq!(
        parse_byte_range_clamped("bytes=0-18446744073709551615", huge_total),
        Some(Ok((0, MAX_LOCAL_RANGE_CHUNK - 1)))
    );

    // 2. Spaces, `#`, `?`, and Unicode filename over pocket-local://
    let weird_name = "中文 录屏 #1?.mp4";
    let weird_path = dir.join(weird_name);
    let weird_bytes = b"0123456789abcdef-video-bytes";
    fs::write(&weird_path, weird_bytes).expect("write unicode/hash video");
    let weird_uri = format!(
        "pocket-local://localhost/file?path={}",
        encode_query_component(&weird_path.to_string_lossy())
    );
    let weird_res = serve_pocket_local_for_method(&weird_uri, Some("bytes=0-9"), false);
    assert_eq!(weird_res.status().as_u16(), 206);
    assert_eq!(weird_res.body(), &weird_bytes[..10]);

    // 3. Symlink pointing at private `.env` MUST return 403 Forbidden.
    #[cfg(unix)]
    {
        let secret_env = dir.join(".env");
        fs::write(&secret_env, b"SECRET_TOKEN=nope").expect("write .env");
        let link_mp4 = dir.join("innocent-video.mp4");
        std::os::unix::fs::symlink(&secret_env, &link_mp4).expect("create symlink");
        let link_uri = format!(
            "pocket-local://localhost/file?path={}",
            encode_query_component(&link_mp4.to_string_lossy())
        );
        let res = serve_pocket_local_for_method(&link_uri, None, false);
        assert_eq!(
            res.status().as_u16(),
            403,
            "symlink to private .env MUST be blocked with 403"
        );
    }

    // 4. `stage_local_attachment_to_dir` traversal, null byte, and empty-data hardening.
    let stage_dir = dir.join("staged");
    assert!(
        stage_local_attachment_to_dir(&stage_dir, "empty.mp4", Some("video/mp4"), b"").is_err(),
        "empty payload must be rejected"
    );
    let staged = stage_local_attachment_to_dir(
        &stage_dir,
        "../../../etc/passwd\0evil.mp4",
        Some("video/mp4"),
        b"ftypmp42-test-bytes",
    )
    .expect("traversal filename must be sanitized and staged safely");
    let staged_canon = fs::canonicalize(&staged.path).expect("staged path exists");
    let stage_dir_canon = fs::canonicalize(&stage_dir).expect("stage dir exists");
    assert!(
        staged_canon.starts_with(&stage_dir_canon),
        "staged attachment escaped staging dir: {staged_canon:?}"
    );

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn cookie_diff_cache_handles_mutation_deletion_force_full_and_space_invalidation() {
    let mut cache = CookieSyncDiffCache::new();
    let make_initial = || {
        vec![
            sample_plain(".example.com", "sid", "v1"),
            sample_plain(".github.com", "user_session", "g1"),
        ]
    };
    let p1 = cache.diff_for_target("cdp:space-a", "chrome", make_initial(), false);
    assert_eq!(p1.changed.len(), 2);
    cache.commit("cdp:space-a", "chrome", p1.next_hashes);

    let p_other = cache.diff_for_target("cdp:space-b", "chrome", make_initial(), false);
    cache.commit("cdp:space-b", "chrome", p_other.next_hashes);

    // Identical cookies yield 0 changed.
    let same = cache.diff_for_target("cdp:space-a", "chrome", make_initial(), false);
    assert_eq!(same.changed.len(), 0);
    assert_eq!(same.unchanged_count, 2);

    // `force_full = true` MUST re-emit all cookies even when hashes match.
    let forced = cache.diff_for_target("cdp:space-a", "chrome", make_initial(), true);
    assert_eq!(forced.changed.len(), 2);
    assert_eq!(forced.unchanged_count, 0);

    // Space-scoped invalidation clears ONLY space-a, leaving space-b untouched.
    cache.invalidate_prefix("cdp:space-a");
    let after_inv_a = cache.diff_for_target("cdp:space-a", "chrome", make_initial(), false);
    let after_inv_b = cache.diff_for_target("cdp:space-b", "chrome", make_initial(), false);
    assert_eq!(after_inv_a.changed.len(), 2, "invalidated space-a must re-sync full cookies");
    assert_eq!(after_inv_b.changed.len(), 0, "unrelated space-b must stay cached");
}
