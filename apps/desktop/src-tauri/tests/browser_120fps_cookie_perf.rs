use herdr_pocket_desktop_lib::browser::{
    bounds_changed_significantly, clamp_display_refresh_rate_hz, Rect,
};
use herdr_pocket_desktop_lib::cef_host::compute_cef_poll_interval_ms;
use herdr_pocket_desktop_lib::cookies::{
    plan_cookie_write_chunks, CookieSyncDiffCache, PartitionKey, Plain,
    MAC_COOKIE_WRITE_CHUNK_SIZE,
};

fn make_cookie(idx: usize, value: &str) -> Plain {
    Plain {
        host_key: format!(".site-{}.example.com", idx % 791),
        name: format!("sess_{idx}"),
        value: value.to_string(),
        path: "/".to_string(),
        expires: Some(1_900_000_000 + (idx as i64)),
        secure: idx % 2 == 0,
        http_only: true,
        same_site: 1,
        partition_key: None,
    }
}

fn make_cookies(count: usize, tag: &str) -> Vec<Plain> {
    (0..count)
        .map(|i| make_cookie(i, &format!("tok-{tag}-{i}")))
        .collect()
}

#[test]
fn cookie_diff_cache_skips_unchanged_2500_cookie_wal_storm_and_diffs_only_mutations() {
    let mut cache = CookieSyncDiffCache::new();
    let src = "chrome:Default";

    // 1. Initial cold sync writes all 2,500 cookies.
    let plan1 = cache.diff_for_target("native", src, make_cookies(2500, "v1"), false);
    assert_eq!(plan1.changed.len(), 2500);
    assert_eq!(plan1.unchanged_count, 0);

    // 2. If the write fails and commit() is NOT called, cache stays uncommitted so no cookies are lost.
    let retry = cache.diff_for_target("native", src, make_cookies(2500, "v1"), false);
    assert_eq!(retry.changed.len(), 2500);
    assert_eq!(retry.unchanged_count, 0);

    // 3. Commit after successful write.
    cache.commit("native", src, plan1.next_hashes);

    // 4. Chrome Cookies-wal mtime ticks with identical cookie content -> ZERO writes!
    let unchanged = cache.diff_for_target("native", src, make_cookies(2500, "v1"), false);
    assert_eq!(unchanged.changed.len(), 0);
    assert_eq!(unchanged.unchanged_count, 2500);

    // 5. Mutate 3 cookies (value, expiry, http_only) + add 2 new cookies -> writes EXACTLY 5!
    let mut mutated = make_cookies(2500, "v1");
    mutated[17].value = "tok-v2-rotated".to_string();
    mutated[404].expires = Some(1_999_999_999);
    mutated[1999].http_only = false;
    mutated.push(make_cookie(2500, "brand-new-1"));
    mutated.push(make_cookie(2501, "brand-new-2"));

    let delta = cache.diff_for_target("native", src, mutated, false);
    assert_eq!(delta.changed.len(), 5);
    assert_eq!(delta.unchanged_count, 2497);
    cache.commit("native", src, delta.next_hashes);

    // 6. Force-sync bypasses cache when explicitly requested.
    let mut mutated_for_force = make_cookies(2500, "v1");
    mutated_for_force[17].value = "tok-v2-rotated".to_string();
    mutated_for_force[404].expires = Some(1_999_999_999);
    mutated_for_force[1999].http_only = false;
    mutated_for_force.push(make_cookie(2500, "brand-new-1"));
    mutated_for_force.push(make_cookie(2501, "brand-new-2"));
    let forced = cache.diff_for_target("native", src, mutated_for_force, true);
    assert_eq!(forced.changed.len(), 2502);
    assert_eq!(forced.unchanged_count, 0);

    // 7. Switching source profile invalidates diff comparison automatically.
    let diff_src = cache.diff_for_target("native", "chrome:Profile 1", make_cookies(10, "v1"), false);
    assert_eq!(diff_src.changed.len(), 10);

    // 8. Prefix invalidation clears only the targeted namespace, isolating CEF/CDP spaces.
    let cef_plan = cache.diff_for_target("cef:sp-1", src, make_cookies(10, "v1"), false);
    cache.commit("cef:sp-1", src, cef_plan.next_hashes);
    cache.invalidate_prefix("native");

    let native_after_clear = cache.diff_for_target("native", src, make_cookies(10, "v1"), false);
    assert_eq!(native_after_clear.changed.len(), 10);
    let cef_still_cached = cache.diff_for_target("cef:sp-1", src, make_cookies(10, "v1"), false);
    assert_eq!(cef_still_cached.changed.len(), 0);
    assert_eq!(cef_still_cached.unchanged_count, 10);
}

#[test]
fn cookie_content_hash_detects_every_attribute_including_partition_key() {
    let base = make_cookie(1, "secret-value-A");
    let h_base = CookieSyncDiffCache::cookie_content_hash(&base);

    let diff_val = make_cookie(1, "secret-value-B");
    assert_ne!(h_base, CookieSyncDiffCache::cookie_content_hash(&diff_val));

    let mut diff_secure = make_cookie(1, "secret-value-A");
    diff_secure.secure = !base.secure;
    assert_ne!(h_base, CookieSyncDiffCache::cookie_content_hash(&diff_secure));

    let mut diff_samesite = make_cookie(1, "secret-value-A");
    diff_samesite.same_site = 2;
    assert_ne!(
        h_base,
        CookieSyncDiffCache::cookie_content_hash(&diff_samesite)
    );

    let mut diff_part = make_cookie(1, "secret-value-A");
    diff_part.partition_key = Some(PartitionKey {
        top_level_site: "https://example.com".to_string(),
        has_cross_site_ancestor: true,
    });
    assert_ne!(h_base, CookieSyncDiffCache::cookie_content_hash(&diff_part));
}

#[test]
fn cookie_write_chunks_bound_macos_main_thread_slice_size() {
    // Exact reproduction of forensic 2,435-cookie sync storm.
    let chunks = plan_cookie_write_chunks(2435, MAC_COOKIE_WRITE_CHUNK_SIZE);
    assert_eq!(
        chunks.len(),
        (2435 + MAC_COOKIE_WRITE_CHUNK_SIZE - 1) / MAC_COOKIE_WRITE_CHUNK_SIZE
    );
    let mut covered = 0usize;
    for range in &chunks {
        assert_eq!(range.start, covered);
        assert!(!range.is_empty() && range.len() <= MAC_COOKIE_WRITE_CHUNK_SIZE);
        covered = range.end;
    }
    assert_eq!(covered, 2435);

    // Boundary & degenerate inputs.
    assert!(plan_cookie_write_chunks(0, 32).is_empty());
    assert_eq!(plan_cookie_write_chunks(1, 32), vec![0..1]);
    assert_eq!(plan_cookie_write_chunks(32, 32), vec![0..32]);
    assert_eq!(plan_cookie_write_chunks(33, 32), vec![0..32, 32..33]);
    assert_eq!(plan_cookie_write_chunks(3, 0), vec![0..1, 1..2, 2..3]);
}

#[test]
fn display_refresh_rate_and_cef_poller_cadence_scale_to_promotion_120hz() {
    assert_eq!(clamp_display_refresh_rate_hz(-1), 60);
    assert_eq!(clamp_display_refresh_rate_hz(0), 60);
    assert_eq!(clamp_display_refresh_rate_hz(10), 30);
    assert_eq!(clamp_display_refresh_rate_hz(60), 60);
    assert_eq!(clamp_display_refresh_rate_hz(75), 75);
    assert_eq!(clamp_display_refresh_rate_hz(120), 120);
    assert_eq!(clamp_display_refresh_rate_hz(144), 144);
    assert_eq!(clamp_display_refresh_rate_hz(240), 240);
    assert_eq!(clamp_display_refresh_rate_hz(999), 240);

    // Active streaming cadence matches display refresh rate (120Hz -> 8ms, 75Hz -> 13ms, 60Hz -> 16ms).
    assert_eq!(compute_cef_poll_interval_ms(120, 0), 8);
    assert_eq!(compute_cef_poll_interval_ms(75, 0), 13);
    assert_eq!(compute_cef_poll_interval_ms(60, 0), 16);
    assert_eq!(compute_cef_poll_interval_ms(0, 0), 16);

    // Idle backoff saves CPU when page is static and snaps back instantly on frame arrival.
    assert_eq!(compute_cef_poll_interval_ms(120, 60), 20);
    assert_eq!(compute_cef_poll_interval_ms(120, 300), 36);
    assert_eq!(compute_cef_poll_interval_ms(120, 0), 8);
}

#[test]
fn bounds_dedup_suppresses_subpixel_jitter_while_applying_real_resizes() {
    let base = Rect {
        x: 240.0,
        y: 88.0,
        width: 2293.0,
        height: 1314.0,
    };
    assert!(bounds_changed_significantly(None, base));
    let prev = Some((base.x, base.y, base.width, base.height));

    // Sub-0.5pt rounding noise must not trigger redundant setFrame calls.
    assert!(!bounds_changed_significantly(
        prev,
        Rect {
            x: 240.4,
            y: 88.3,
            width: 2293.45,
            height: 1313.6,
        }
    ));

    // Real 30pt height or >=0.5pt move must apply immediately.
    assert!(bounds_changed_significantly(
        prev,
        Rect {
            x: 240.0,
            y: 88.0,
            width: 2293.0,
            height: 1284.0,
        }
    ));
    assert!(bounds_changed_significantly(
        prev,
        Rect {
            x: 241.0,
            y: 88.0,
            width: 2293.0,
            height: 1314.0,
        }
    ));
}
