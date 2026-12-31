use std::time::{Duration, Instant};

use herdr_pocket_desktop_lib::warm_pool::{
    WarmShellEntry, WarmShellPool, WARM_POOL_MAX_AGE, WARM_POOL_TARGET,
};

#[test]
fn b32_warm_pool_cap_stays_at_most_3_and_evicts_overflow_cleanly() {
    assert!(
        WARM_POOL_TARGET <= 3,
        "Phase A memory slimming requires WARM_POOL_TARGET <= 3, got {WARM_POOL_TARGET}"
    );
    assert!(
        WARM_POOL_MAX_AGE <= Duration::from_secs(300),
        "Idle warm standby shells must expire within 300s, got {WARM_POOL_MAX_AGE:?}"
    );

    let mut pool = WarmShellPool::default();
    assert_eq!(pool.target(), WARM_POOL_TARGET);
    let now = Instant::now();

    // Simulate pushing 10 standby shells (legacy cap); strictly <= 3 may stay resident.
    let mut evicted = Vec::new();
    for i in 0..10u32 {
        let entry = WarmShellEntry {
            terminal: format!("standby-{i}"),
            channel: 100 + i,
            cwd: "/workspace/demo".into(),
            cols: 120,
            rows: 36,
            automatic_input: true,
            created_at: now,
        };
        if let Some(old) = pool.push(entry) {
            evicted.push(old.terminal);
        }
        assert!(
            pool.len() <= WARM_POOL_TARGET,
            "pool exceeded cap {WARM_POOL_TARGET}: len={}",
            pool.len()
        );
    }
    assert_eq!(pool.len(), WARM_POOL_TARGET);
    assert_eq!(evicted.len(), 10 - WARM_POOL_TARGET);

    // Idle expiry purges all entries once WARM_POOL_MAX_AGE elapses.
    let expired = pool.prune_expired(now + WARM_POOL_MAX_AGE + Duration::from_secs(1));
    assert_eq!(expired.len(), WARM_POOL_TARGET);
    assert!(pool.is_empty());
}
