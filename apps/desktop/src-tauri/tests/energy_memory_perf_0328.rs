use herdr_pocket_desktop_lib::energy::{
    build_bounded_tokio_runtime, classify_kernel_memory_pressure_flags,
    resolve_tokio_worker_threads, should_allow_warm_pool_refill, should_cap_frame_rate_60fps,
    should_reap_portal_worker, CooldownGate, KernelMemoryPressure, KernelMemoryPressureGate,
    KernelPressureAction, LocalTermCoalescedEmit, LocalTermEventCoalescer, ReaperHandoff,
    DISPATCH_MEMORYPRESSURE_CRITICAL, DISPATCH_MEMORYPRESSURE_NORMAL, DISPATCH_MEMORYPRESSURE_WARN,
    KERNEL_MEMORY_PRESSURE_COOLDOWN_SECS, LOCAL_TERM_EVENT_COALESCE_HIDDEN_MS,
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
fn portal_reaper_handoff_prevents_toctou_stranded_worker_under_deterministic_and_chaos_races() {
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Barrier};

    // 1. Deterministic forced-interleaving reproducing the exact TOCTOU race:
    //    Reaper observes live_pid == 0 -> pauses before exit -> spawner publishes live_pid = 4242
    //    and calls try_claim_start() (returns false because reaper is still running) ->
    //    reaper calls try_release_if_idle() -> MUST return false and keep is_running() == true!
    let handoff = ReaperHandoff::new();
    let live_pid = AtomicU32::new(0);
    assert!(handoff.try_claim_start(), "initial reaper claims start");
    assert_eq!(live_pid.load(Ordering::SeqCst), 0);

    // Concurrent spawner publishes new worker and sees reaper already running.
    live_pid.store(4242, Ordering::SeqCst);
    assert!(
        !handoff.try_claim_start(),
        "spawner must see existing reaper as running"
    );

    // Exiting reaper executes Dekker handoff: MUST detect live_pid != 0 and stay running!
    assert!(
        !handoff.try_release_if_idle(|| live_pid.load(Ordering::SeqCst) != 0),
        "reaper MUST NOT exit when a live worker arrived during exit handoff"
    );
    assert!(handoff.is_running());

    // Once worker is reaped (live_pid == 0), reaper cleanly exits.
    live_pid.store(0, Ordering::SeqCst);
    assert!(handoff.try_release_if_idle(|| live_pid.load(Ordering::SeqCst) != 0));
    assert!(!handoff.is_running());

    // 2. 10,000-iteration dual-thread race chaos test: after every round where a live worker was
    //    published, EITHER the reaper stayed running OR the spawner won claim_start (0 orphans).
    let shared_handoff = Arc::new(ReaperHandoff::new());
    let shared_pid = Arc::new(AtomicU32::new(0));
    let start_barrier = Arc::new(Barrier::new(2));
    let end_barrier = Arc::new(Barrier::new(2));

    let h_spawner = Arc::clone(&shared_handoff);
    let p_spawner = Arc::clone(&shared_pid);
    let sb_spawner = Arc::clone(&start_barrier);
    let eb_spawner = Arc::clone(&end_barrier);

    let spawner = std::thread::spawn(move || {
        for round in 1..=10_000u32 {
            sb_spawner.wait();
            p_spawner.store(round, Ordering::SeqCst);
            let _ = h_spawner.try_claim_start();
            eb_spawner.wait();
        }
    });

    for round in 1..=10_000u32 {
        shared_pid.store(0, Ordering::SeqCst);
        shared_handoff.force_release();
        assert!(shared_handoff.try_claim_start());

        start_barrier.wait();
        let _exited = shared_handoff.try_release_if_idle(|| shared_pid.load(Ordering::SeqCst) != 0);
        end_barrier.wait();

        assert!(
            shared_handoff.is_running(),
            "round {round}: live worker {round} was stranded with REAPER_HANDOFF=false!"
        );
    }
    spawner.join().expect("spawner thread must join cleanly");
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

#[test]
fn kernel_memory_pressure_gate_allows_escalation_and_fresh_episode_after_normal() {
    let cooldown = Duration::from_secs(KERNEL_MEMORY_PRESSURE_COOLDOWN_SECS);
    let mut gate = KernelMemoryPressureGate::new(cooldown);
    let t0 = Instant::now();

    // 1. WARN -> CRITICAL within 15s MUST escalate immediately (never suppressed by WARN cooldown).
    assert_eq!(
        gate.on_signal(KernelMemoryPressure::Warn, t0),
        KernelPressureAction::Trigger(KernelMemoryPressure::Warn)
    );
    assert_eq!(gate.active_level(), Some(KernelMemoryPressure::Warn));
    // Repeated WARN within cooldown is coalesced.
    assert_eq!(
        gate.on_signal(KernelMemoryPressure::Warn, t0 + Duration::from_secs(2)),
        KernelPressureAction::Suppress
    );
    // Escalation to CRITICAL inside 15s MUST fire immediately!
    assert_eq!(
        gate.on_signal(KernelMemoryPressure::Critical, t0 + Duration::from_secs(3)),
        KernelPressureAction::Trigger(KernelMemoryPressure::Critical)
    );
    assert_eq!(gate.active_level(), Some(KernelMemoryPressure::Critical));

    // 2. Same-or-lower severity bursts during ongoing CRITICAL are coalesced without lowering level.
    assert_eq!(
        gate.on_signal(KernelMemoryPressure::Critical, t0 + Duration::from_secs(4)),
        KernelPressureAction::Suppress
    );
    assert_eq!(
        gate.on_signal(KernelMemoryPressure::Warn, t0 + Duration::from_secs(5)),
        KernelPressureAction::Suppress
    );
    assert_eq!(
        gate.active_level(),
        Some(KernelMemoryPressure::Critical),
        "suppressed WARN during CRITICAL must not downgrade level to bypass cooldown"
    );
    assert_eq!(
        gate.on_signal(KernelMemoryPressure::Critical, t0 + Duration::from_secs(6)),
        KernelPressureAction::Suppress
    );

    // 3. NORMAL resets episode state so any fresh pressure episode passes immediately inside 15s.
    assert_eq!(
        gate.on_signal(KernelMemoryPressure::Normal, t0 + Duration::from_secs(7)),
        KernelPressureAction::Clear
    );
    assert_eq!(gate.active_level(), None);
    assert_eq!(
        gate.on_signal(KernelMemoryPressure::Critical, t0 + Duration::from_secs(8)),
        KernelPressureAction::Trigger(KernelMemoryPressure::Critical)
    );
    assert_eq!(gate.active_level(), Some(KernelMemoryPressure::Critical));

    // 4. Exact WARN -> NORMAL -> CRITICAL sequence inside 15s.
    let mut gate2 = KernelMemoryPressureGate::new(cooldown);
    assert_eq!(
        gate2.on_signal(KernelMemoryPressure::Warn, t0),
        KernelPressureAction::Trigger(KernelMemoryPressure::Warn)
    );
    assert_eq!(
        gate2.on_signal(KernelMemoryPressure::Normal, t0 + Duration::from_secs(1)),
        KernelPressureAction::Clear
    );
    assert_eq!(
        gate2.on_signal(KernelMemoryPressure::Critical, t0 + Duration::from_secs(2)),
        KernelPressureAction::Trigger(KernelMemoryPressure::Critical)
    );

    // 5. Sustained episode refreshes after full cooldown elapses.
    assert_eq!(
        gate2.on_signal(
            KernelMemoryPressure::Critical,
            t0 + Duration::from_secs(2) + cooldown - Duration::from_millis(1)
        ),
        KernelPressureAction::Suppress
    );
    assert_eq!(
        gate2.on_signal(
            KernelMemoryPressure::Critical,
            t0 + Duration::from_secs(2) + cooldown
        ),
        KernelPressureAction::Trigger(KernelMemoryPressure::Critical)
    );
}

#[cfg(target_os = "macos")]
#[test]
fn macos_kqueue_config_watcher_converges_after_80_atomic_swaps_and_trailing_inplace_write_with_zero_fd_leaks() {
    use herdr_pocket_desktop_lib::{write_config_atomic, MacosConfigWatcher};
    use std::sync::{Arc, Condvar, Mutex};

    fn open_fd_count() -> usize {
        std::fs::read_dir("/dev/fd")
            .map(|it| it.count())
            .unwrap_or(0)
    }

    let base_dir = std::env::temp_dir().join(format!(
        "hp-kqueue-stress-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    ));
    let _ = std::fs::remove_dir_all(&base_dir);
    std::fs::create_dir_all(&base_dir).expect("create stress temp root");

    let fd_before_all = open_fd_count();

    for trial in 0..8usize {
        let trial_dir = base_dir.join(format!("trial-{trial}"));
        std::fs::create_dir_all(&trial_dir).expect("create trial dir");
        let cfg_path = trial_dir.join("config.json");

        let observed = Arc::new((Mutex::new(Option::<String>::None), Condvar::new()));
        let observed_cb = Arc::clone(&observed);
        let watcher = MacosConfigWatcher::start_with_callback(cfg_path.clone(), move |p| {
            let content = std::fs::read_to_string(p).ok();
            let (lock, cv) = &*observed_cb;
            if let Ok(mut g) = lock.lock() {
                *g = content;
                cv.notify_all();
            }
        })
        .expect("MacosConfigWatcher must start on macOS");

        let wait_for = |expected: Option<&str>, label: &str| {
            let (lock, cv) = &*observed;
            let deadline = Instant::now() + Duration::from_secs(3);
            let mut g = lock.lock().unwrap();
            while g.as_deref() != expected {
                let now = Instant::now();
                assert!(
                    now < deadline,
                    "trial {trial} ({label}): watcher timed out waiting for {expected:?}, last observed={:?}",
                    *g
                );
                let (next_g, _) = cv.wait_timeout(g, deadline.saturating_duration_since(now)).unwrap();
                g = next_g;
            }
        };

        // Initial atomic create, inline edit, delete, recreate.
        let s1 = format!("{{\"version\":1,\"trial\":{trial},\"step\":\"create\"}}");
        write_config_atomic(&cfg_path, s1.as_bytes()).unwrap();
        wait_for(Some(&s1), "create");

        let s2 = format!("{{\"version\":1,\"trial\":{trial},\"step\":\"inline\"}}");
        std::fs::write(&cfg_path, s2.as_bytes()).unwrap();
        wait_for(Some(&s2), "inline");

        std::fs::remove_file(&cfg_path).unwrap();
        wait_for(None, "delete");

        // Rapid 80-swap atomic replacement burst followed immediately by a trailing in-place write
        // (with ZERO sibling files touched after the burst).
        for batch in 0..80usize {
            let payload = format!("{{\"version\":1,\"batch\":{batch}}}");
            write_config_atomic(&cfg_path, payload.as_bytes()).unwrap();
        }
        let final_payload = format!(
            "{{\"version\":1,\"final\":true,\"trial\":{trial},\"general\":{{\"closeToTray\":true}}}}"
        );
        std::fs::write(&cfg_path, final_payload.as_bytes()).unwrap();
        wait_for(Some(&final_payload), "80-burst + trailing in-place write");

        // Dropping the watcher must wake kevent via EVFILT_USER, join promptly, and close all FDs.
        let drop_start = Instant::now();
        drop(watcher);
        assert!(
            drop_start.elapsed() < Duration::from_secs(1),
            "trial {trial}: MacosConfigWatcher drop took {:?}",
            drop_start.elapsed()
        );
    }

    let _ = std::fs::remove_dir_all(&base_dir);
    let fd_after_all = open_fd_count();
    // 8 trials opened 8 kqueues + 8 dir_fds + hundreds of file_fds; net FD delta must stay near 0.
    assert!(
        fd_after_all <= fd_before_all + 2,
        "kqueue watcher leaked file descriptors: before={fd_before_all}, after={fd_after_all}"
    );
}
