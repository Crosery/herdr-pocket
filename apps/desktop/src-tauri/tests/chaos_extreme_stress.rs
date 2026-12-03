use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use herdr_pocket_desktop_lib::{
    parse_byte_range_clamped,
    qos::{set_current_thread_qos, QosClass},
    warm_pool::{
        build_standby_cd_command, resolve_preattached_adopt_plan, WarmHint, WarmShellEntry,
        WarmShellPool, WARM_POOL_MAX_AGE, WARM_POOL_TARGET,
    },
    MAX_LOCAL_RANGE_CHUNK,
};

struct XorShift64(u64);
impl XorShift64 {
    fn next(&mut self) -> u64 {
        let mut x = self.0;
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        self.0 = x;
        x
    }
}

#[test]
fn chaos_rust_01_24_thread_50k_warm_pool_thundering_herd_zero_leaks() {
    let pool = Arc::new(Mutex::new(WarmShellPool::new(
        WARM_POOL_TARGET,
        Duration::from_millis(20),
    )));
    let pushed = Arc::new(AtomicUsize::new(0));
    let claimed = Arc::new(AtomicUsize::new(0));
    let evicted = Arc::new(AtomicUsize::new(0));
    let expired = Arc::new(AtomicUsize::new(0));
    let removed = Arc::new(AtomicUsize::new(0));
    let drained = Arc::new(AtomicUsize::new(0));
    let channel_seq = Arc::new(AtomicUsize::new(1));

    let cwds: Arc<Vec<String>> = Arc::new((0..50).map(|i| format!("/tmp/ws-{i}")).collect());
    let base_now = Instant::now();

    let mut handles = Vec::new();
    for tid in 0..24usize {
        let pool = Arc::clone(&pool);
        let pushed = Arc::clone(&pushed);
        let claimed = Arc::clone(&claimed);
        let evicted = Arc::clone(&evicted);
        let expired = Arc::clone(&expired);
        let removed = Arc::clone(&removed);
        let drained = Arc::clone(&drained);
        let channel_seq = Arc::clone(&channel_seq);
        let cwds = Arc::clone(&cwds);

        handles.push(thread::spawn(move || {
            let mut rng = XorShift64(
                0x9e37_79b9_7f4a_7c15u64
                    ^ (tid as u64 + 1).wrapping_mul(0xbf58_476d_1ce4_e5b9),
            );
            for step in 0..2_200usize {
                let op = rng.next() % 10;
                let cwd = &cwds[(rng.next() as usize) % cwds.len()];
                // Simulate advancing virtual clock + occasional expiry bursts.
                let virtual_now = base_now + Duration::from_millis((step as u64) / 20);

                let mut guard = pool.lock().expect("pool mutex must never poison");
                match op {
                    0..=3 => {
                        let ch = channel_seq.fetch_add(1, Ordering::Relaxed) as u32;
                        let age_jitter = Duration::from_millis(rng.next() % 30);
                        let created = virtual_now.checked_sub(age_jitter).unwrap_or(base_now);
                        pushed.fetch_add(1, Ordering::Relaxed);
                        if guard
                            .push(WarmShellEntry {
                                terminal: format!("t-{tid}-{step}-{ch}"),
                                channel: ch,
                                cwd: cwd.clone(),
                                cols: 120,
                                rows: 36,
                                automatic_input: true,
                                created_at: created,
                            })
                            .is_some()
                        {
                            evicted.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    4..=6 => {
                        let (hit, exp) = guard.claim_for_cwd(cwd, virtual_now);
                        if hit.is_some() {
                            claimed.fetch_add(1, Ordering::Relaxed);
                        }
                        if !exp.is_empty() {
                            expired.fetch_add(exp.len(), Ordering::Relaxed);
                        }
                    }
                    7 => {
                        let exp = guard.prune_expired(virtual_now);
                        if !exp.is_empty() {
                            expired.fetch_add(exp.len(), Ordering::Relaxed);
                        }
                    }
                    8 => {
                        let target_ch = (rng.next() % 500) as u32;
                        if guard.remove_by_channel(target_ch).is_some() {
                            removed.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    _ => {
                        let _ = guard.has_fresh_for_cwd(cwd, virtual_now);
                        let _ = guard.needs_refill(virtual_now);
                        if step % 200 == 0 {
                            let d = guard.drain_all();
                            drained.fetch_add(d.len(), Ordering::Relaxed);
                        }
                    }
                }
                assert!(
                    guard.len() <= WARM_POOL_TARGET,
                    "hard pool capacity violated: {} > {}",
                    guard.len(),
                    WARM_POOL_TARGET
                );
            }
        }));
    }

    for h in handles {
        h.join().expect("worker thread panicked under thundering herd");
    }

    let final_drained = pool.lock().unwrap().drain_all().len();
    drained.fetch_add(final_drained, Ordering::Relaxed);

    let total_in = pushed.load(Ordering::Relaxed);
    let total_out = claimed.load(Ordering::Relaxed)
        + evicted.load(Ordering::Relaxed)
        + expired.load(Ordering::Relaxed)
        + removed.load(Ordering::Relaxed)
        + drained.load(Ordering::Relaxed);

    assert!(total_in > 15_000, "expected >15k pushed entries, got {total_in}");
    assert_eq!(
        total_in, total_out,
        "STRICT PTY CONSERVATION VIOLATED: pushed={total_in} != accounted={total_out}"
    );
}

#[test]
fn chaos_rust_02_adversarial_shell_injection_fuzz_5000_cases() {
    let mut rng = XorShift64(0xdead_beef_cafe_babe);
    let nasty_tokens = [
        "'", "\"", "`", "$(id)", "; rm -rf /", "| cat /etc/passwd", "&& touch /tmp/pwn",
        "\\", " ", "  ", "中文路径", "🚀", "\u{202e}", "$HOME", "*", "?", "~",
    ];
    let control_bytes: [u8; 7] = [0x00, 0x07, 0x08, 0x0a, 0x0d, 0x1b, 0x7f];

    // 2,500 valid-charset adversarial paths with shell metacharacters, quotes, CJK, and huge lengths.
    for i in 0..2_500usize {
        let segs = 1 + (rng.next() as usize % 8);
        let mut dir = String::from("/tmp/");
        for _ in 0..segs {
            dir.push_str(nasty_tokens[(rng.next() as usize) % nasty_tokens.len()]);
            dir.push('/');
        }
        if i == 0 {
            dir.push_str(&"a".repeat(32_768));
        }
        let cmd = build_standby_cd_command("/Users/demo", &dir)
            .expect("valid printable path must produce escaped cd command");
        assert!(cmd.starts_with(" cd '"));
        assert!(cmd.ends_with(" && clear\r"));
        let body = &cmd[..cmd.len() - 1]; // strip trailing CR
        assert!(
            !body.bytes().any(|b| b < 0x20 || b == 0x7f),
            "escaped command body must never contain control bytes"
        );
    }

    // 2,500 control-char smuggling payloads MUST ALL BE REJECTED (`None`).
    for _ in 0..2_500usize {
        let bad = control_bytes[(rng.next() as usize) % control_bytes.len()] as char;
        let payload = format!("/tmp/ok{bad}rm -rf /");
        assert_eq!(
            build_standby_cd_command("/Users/demo", &payload),
            None,
            "control byte 0x{:02x} MUST be rejected",
            bad as u32
        );
    }
}

#[test]
fn chaos_rust_03_preattach_adopt_exhaustive_20k_matrix() {
    let mut rng = XorShift64(0x1234_5678_9abc_def0);
    for _ in 0..20_000 {
        let pre_c = (rng.next() % 65536) as u16;
        let pre_r = (rng.next() % 65536) as u16;
        let req_c = (rng.next() % 65536) as u16;
        let req_r = (rng.next() % 65536) as u16;
        let has_early = (rng.next() & 1) == 1;

        let plan = resolve_preattached_adopt_plan(pre_c, pre_r, req_c, req_r, has_early);
        if has_early {
            assert_eq!(plan.ret_cols, pre_c);
            assert_eq!(plan.ret_rows, pre_r);
            assert!(!plan.send_resize_now);
        } else if (req_c, req_r) != (pre_c, pre_r) {
            assert_eq!(plan.ret_cols, req_c);
            assert_eq!(plan.ret_rows, req_r);
            assert!(plan.send_resize_now);
        } else {
            assert_eq!(plan.ret_cols, pre_c);
            assert_eq!(plan.ret_rows, pre_r);
            assert!(!plan.send_resize_now);
        }
    }

    // WarmHint extreme boundary clamping
    for c in [0u16, 1, 19, 20, 120, 500, 501, u16::MAX] {
        for r in [0u16, 1, 4, 5, 36, 200, 201, u16::MAX] {
            let h = WarmHint::new("/tmp".into(), c, r);
            assert!((20..=500).contains(&h.cols));
            assert!((5..=200).contains(&h.rows));
        }
    }
}

#[test]
fn chaos_rust_04_media_range_100gb_and_10k_adversarial_headers() {
    let hundred_gb: u64 = 100 * 1024 * 1024 * 1024;
    let adversarial = [
        "bytes=0-107374182400",
        "bytes=0-18446744073709551615",
        "bytes=99999999999999999999999999-",
        "bytes=-999999999999999",
        "bytes=500-100",
        "bytes=0-0",
        "bytes=0-1",
        "bytes=100-",
        "bytes=-1",
        "bytes=-0",
        "bytes=abc-def",
        "bytes=0-10, 20-30",
        "items=0-10",
        "",
        "bytes=-",
    ];
    for hdr in adversarial {
        for total in [0u64, 1, 2, 1024, hundred_gb, u64::MAX / 2] {
            if let Some(Ok((s, e))) = parse_byte_range_clamped(hdr, total) {
                assert!(s <= e, "start {s} > end {e} for {hdr}");
                assert!(e < total, "end {e} >= total {total} for {hdr}");
                assert!(
                    e - s + 1 <= MAX_LOCAL_RANGE_CHUNK,
                    "chunk {} exceeded MAX_LOCAL_RANGE_CHUNK for {hdr}",
                    e - s + 1
                );
            }
        }
    }

    let mut rng = XorShift64(0xf00d_cafe_1234_5678);
    for _ in 0..10_000 {
        let total = 1 + (rng.next() % hundred_gb);
        let s = rng.next() % (total + 1024);
        let e = rng.next() % (total + 1024);
        let hdr = match rng.next() % 3 {
            0 => format!("bytes={s}-{e}"),
            1 => format!("bytes={s}-"),
            _ => format!("bytes=-{}", 1 + (rng.next() % (MAX_LOCAL_RANGE_CHUNK * 4))),
        };
        if let Some(Ok((rs, re))) = parse_byte_range_clamped(&hdr, total) {
            assert!(rs <= re && re < total);
            assert!(re - rs + 1 <= MAX_LOCAL_RANGE_CHUNK);
        }
    }
    // Keep WARM_POOL_MAX_AGE referenced so test covers constant bounds cleanly.
    assert!(WARM_POOL_MAX_AGE >= Duration::from_secs(60));
}

#[test]
fn chaos_rust_05_16_thread_rapid_qos_oscillation() {
    let classes = [
        QosClass::UserInteractive,
        QosClass::UserInitiated,
        QosClass::Utility,
        QosClass::Background,
    ];
    let mut handles = Vec::new();
    for tid in 0..16usize {
        handles.push(thread::spawn(move || {
            for i in 0..200usize {
                let ok = set_current_thread_qos(classes[(tid + i) % classes.len()]);
                #[cfg(target_os = "macos")]
                assert!(ok, "QoS transition failed on macOS at tid={tid} i={i}");
                #[cfg(not(target_os = "macos"))]
                let _ = ok;
            }
        }));
    }
    for h in handles {
        h.join().expect("QoS stress thread panicked");
    }
}
