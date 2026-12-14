use herdr_pocket_desktop_lib::energy::{
    build_bounded_tokio_runtime, classify_kernel_memory_pressure_flags,
    resolve_tokio_worker_threads, should_allow_warm_pool_refill, should_cap_frame_rate_60fps,
    should_reap_portal_worker, CooldownGate, KernelMemoryPressure, LocalTermCoalescedEmit,
    LocalTermEventCoalescer, DISPATCH_MEMORYPRESSURE_CRITICAL, DISPATCH_MEMORYPRESSURE_NORMAL,
    DISPATCH_MEMORYPRESSURE_WARN, LOCAL_TERM_EVENT_COALESCE_HIDDEN_MS,
    LOCAL_TERM_EVENT_COALESCE_VISIBLE_MS, MAX_TOKIO_WORKER_THREADS, MIN_TOKIO_WORKER_THREADS,
    PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS, PORTAL_WORKER_IDLE_TTL_SECS,
};
use herdr_pocket_desktop_lib::{
    issue_mem_html_preview_url, mem_html_preview_stats, trim_mem_html_previews,
    MEM_HTML_PRESSURE_MAX_BYTES, MEM_HTML_TOTAL_MAX_BYTES,
};
use std::time::{Duration, Instant};

#[test]
fn bounded_tokio_runtime_caps_worker_threads_across_all_core_counts() {
    for cores in 0..=256usize {
        let workers = resolve_tokio_worker_threads(cores);
        assert!(
            (MIN_TOKIO_WORKER_THREADS..=MAX_TOKIO_WORKER_THREADS).contains(&workers),
            "cores={cores} produced out-of-bounds workers={workers}"
        );
    }
    let rt = build_bounded_tokio_runtime().expect("bounded Tokio runtime must build");
    let metrics_workers = rt.metrics().num_workers();
    assert!(
        metrics_workers >= MIN_TOKIO_WORKER_THREADS && metrics_workers <= MAX_TOKIO_WORKER_THREADS,
        "built Tokio runtime worker count {metrics_workers} exceeded bounded cap {MAX_TOKIO_WORKER_THREADS}"
    );
    let val = rt.block_on(async { 42u32 });
    assert_eq!(val, 42);
}

#[test]
fn frame_rate_and_warm_pool_energy_policies_exhaustive_truth_table() {
    for low_power in [false, true] {
        for visible in [false, true] {
            for focused in [false, true] {
                let capped = should_cap_frame_rate_60fps(low_power, visible, focused);
                let expected = low_power || !visible || !focused;
                assert_eq!(
                    capped, expected,
                    "low_power={low_power} visible={visible} focused={focused}"
                );
            }
        }
    }
    assert!(should_allow_warm_pool_refill(true, false));
    assert!(!should_allow_warm_pool_refill(false, false));
    assert!(!should_allow_warm_pool_refill(true, true));
    assert!(!should_allow_warm_pool_refill(false, true));
}

#[test]
fn portal_reap_policy_honors_visible_hidden_and_forced_boundaries() {
    assert!(!should_reap_portal_worker(
        Duration::from_secs(PORTAL_WORKER_IDLE_TTL_SECS - 1),
        false,
        true
    ));
    assert!(should_reap_portal_worker(
        Duration::from_secs(PORTAL_WORKER_IDLE_TTL_SECS),
        false,
        true
    ));
    assert!(!should_reap_portal_worker(
        Duration::from_secs(PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS - 1),
        false,
        false
    ));
    assert!(should_reap_portal_worker(
        Duration::from_secs(PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS),
        false,
        false
    ));
    assert!(should_reap_portal_worker(Duration::ZERO, true, true));
}

#[test]
fn local_term_event_coalescer_survives_50k_event_storm_without_dropping_trailing_edge() {
    let mut c = LocalTermEventCoalescer::default();
    let visible_iv = LocalTermEventCoalescer::interval_for_visibility(true);
    let hidden_iv = LocalTermEventCoalescer::interval_for_visibility(false);
    assert_eq!(
        visible_iv,
        Duration::from_millis(LOCAL_TERM_EVENT_COALESCE_VISIBLE_MS)
    );
    assert_eq!(
        hidden_iv,
        Duration::from_millis(LOCAL_TERM_EVENT_COALESCE_HIDDEN_MS)
    );
    assert!(hidden_iv >= visible_iv * 5);

    let t0 = Instant::now();
    let mut emitted_count = 0usize;
    let mut saw_doc = false;
    let mut saw_terms = false;
    // Simulate 50,000 bursts across 1 second (1 event every 20 microseconds).
    for i in 0..50_000u64 {
        let now = t0 + Duration::from_micros(i * 20);
        let doc = i % 3 == 0;
        let terms = i % 2 == 0;
        if let Some(ev) = c.record(doc, terms, now, visible_iv) {
            emitted_count += 1;
            saw_doc |= ev.doc_changed;
            saw_terms |= ev.terminals_changed;
        }
    }
    // Flush trailing edge after window elapses.
    let final_flush = c.flush_if_due(t0 + Duration::from_secs(2), visible_iv);
    if let Some(ev) = final_flush {
        emitted_count += 1;
        saw_doc |= ev.doc_changed;
        saw_terms |= ev.terminals_changed;
    }
    assert!(saw_doc && saw_terms, "must preserve both doc & terminals flags");
    // 1 second / 120ms = <= 10 coalesced emits instead of 50,000 raw IPC wakeups!
    assert!(
        emitted_count <= 12 && emitted_count >= 2,
        "50k events must coalesce into ~9-10 emits, got {emitted_count}"
    );
    assert_eq!(c.next_flush_deadline(visible_iv), None);
    assert_eq!(
        c.record(false, false, t0 + Duration::from_secs(3), visible_iv),
        None
    );

    // Explicit flush_now delivers immediately on disconnect.
    let t1 = t0 + Duration::from_secs(5);
    let first = c.record(true, false, t1, visible_iv);
    assert_eq!(
        first,
        Some(LocalTermCoalescedEmit {
            doc_changed: true,
            terminals_changed: false
        })
    );
    assert_eq!(
        c.record(false, true, t1 + Duration::from_millis(5), visible_iv),
        None
    );
    assert_eq!(
        c.flush_now(t1 + Duration::from_millis(10)),
        Some(LocalTermCoalescedEmit {
            doc_changed: false,
            terminals_changed: true
        })
    );
}

#[test]
fn mem_html_preview_store_enforces_aggregate_byte_ceiling_dedup_and_pressure_trim() {
    // Insert 8 distinct 10 MiB HTML payloads (= 80 MiB raw) and verify total retained bytes
    // stay strictly bounded <= MEM_HTML_TOTAL_MAX_BYTES (64 MiB instead of 32 * 32 MiB = 1 GiB).
    let chunk_size = 10 * 1024 * 1024;
    let mut urls = Vec::new();
    for i in 0..8usize {
        let mut html = String::with_capacity(chunk_size + 64);
        html.push_str(&format!("<!doctype html><html><body>preview-{i}-"));
        html.push_str(&"x".repeat(chunk_size));
        html.push_str("</body></html>");
        let name = format!("energy-cap-{i}.html");
        let url = issue_mem_html_preview_url(&name, &html).expect("valid <=32MiB html");
        // Immediate dedup check: identical name+content must reuse exact URL without growing bytes.
        let (_, bytes_before_dedup) = mem_html_preview_stats();
        let dup_url = issue_mem_html_preview_url(&name, &html).expect("dedup html");
        let (_, bytes_after_dedup) = mem_html_preview_stats();
        assert_eq!(url, dup_url, "identical preview must dedup to the same token");
        assert_eq!(
            bytes_before_dedup, bytes_after_dedup,
            "dedup hit must not increase retained byte count"
        );
        assert!(
            bytes_after_dedup <= MEM_HTML_TOTAL_MAX_BYTES,
            "retained bytes {bytes_after_dedup} exceeded MEM_HTML_TOTAL_MAX_BYTES {MEM_HTML_TOTAL_MAX_BYTES}"
        );
        urls.push(url);
    }

    let (count_before_trim, bytes_before_trim) = mem_html_preview_stats();
    assert!(count_before_trim >= 2);
    assert!(bytes_before_trim <= MEM_HTML_TOTAL_MAX_BYTES);

    // Hard pressure trim must reclaim older previews down to <= MEM_HTML_PRESSURE_MAX_BYTES
    // while preserving at least the newest preview entry.
    let reclaimed = trim_mem_html_previews(MEM_HTML_PRESSURE_MAX_BYTES);
    let (count_after_trim, bytes_after_trim) = mem_html_preview_stats();
    assert!(reclaimed > 0, "expected hard trim to reclaim > 0 bytes");
    assert!(count_after_trim >= 1, "newest active preview must survive trim");
    assert!(
        bytes_after_trim <= MEM_HTML_PRESSURE_MAX_BYTES,
        "after trim bytes {bytes_after_trim} exceeded pressure ceiling {MEM_HTML_PRESSURE_MAX_BYTES}"
    );
}

#[test]
fn kernel_memory_pressure_classifier_and_cooldown_storm_protection() {
    assert_eq!(classify_kernel_memory_pressure_flags(0), None);
    assert_eq!(
        classify_kernel_memory_pressure_flags(DISPATCH_MEMORYPRESSURE_NORMAL),
        Some(KernelMemoryPressure::Normal)
    );
    assert_eq!(
        classify_kernel_memory_pressure_flags(DISPATCH_MEMORYPRESSURE_WARN),
        Some(KernelMemoryPressure::Warn)
    );
    assert_eq!(
        classify_kernel_memory_pressure_flags(
            DISPATCH_MEMORYPRESSURE_NORMAL
                | DISPATCH_MEMORYPRESSURE_WARN
                | DISPATCH_MEMORYPRESSURE_CRITICAL
        ),
        Some(KernelMemoryPressure::Critical)
    );

    let mut gate = CooldownGate::new(Duration::from_secs(15));
    let t0 = Instant::now();
    let mut fired = 0usize;
    for ms in 0..10_000u64 {
        if gate.try_acquire(t0 + Duration::from_millis(ms * 3)) {
            fired += 1;
        }
    }
    // 30s span with 15s cooldown => at most 2 fires out of 10,000 storm probes.
    assert_eq!(fired, 2, "cooldown gate must collapse 10k burst probes to 2 fires");
}
