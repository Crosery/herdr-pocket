use herdr_pocket_desktop_lib::warm_pool::{WarmShellEntry, WarmShellPool};
use std::collections::VecDeque;
use std::time::{Duration, Instant};

#[test]
fn claiming_or_evicting_a_standby_accounts_for_each_channel_exactly_once() {
    let mut seed = 287u32;
    let mut pick = |n| {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (seed >> 8) % n
    };
    let start = Instant::now();
    for capacity in 0..8 {
        let mut pool = WarmShellPool::new(capacity, Duration::from_millis(40));
        let mut model: VecDeque<(u32, u64)> = VecDeque::new();
        let mut tick = 0u64;
        for channel in 0..400 {
            tick += u64::from(pick(17));
            let now = start + Duration::from_millis(tick);
            if pick(3) != 0 {
                model.push_back((channel, tick));
                let expected = if model.len() > capacity {
                    model.pop_front().map(|p| p.0)
                } else {
                    None
                };
                let actual = pool.push(WarmShellEntry {
                    channel,
                    terminal: channel.to_string(),
                    cwd: "example".into(),
                    cols: 80,
                    rows: 24,
                    automatic_input: false,
                    created_at: now,
                });
                assert_eq!(actual.map(|p| p.channel), expected);
            } else {
                let (claimed, expired) = pool.claim_with_expired(now);
                let count = model.iter().take_while(|p| tick - p.1 >= 40).count();
                assert_eq!(
                    expired.iter().map(|p| p.channel).collect::<Vec<_>>(),
                    model.drain(..count).map(|p| p.0).collect::<Vec<_>>()
                );
                assert_eq!(claimed.map(|p| p.channel), model.pop_front().map(|p| p.0));
            }
            assert_eq!(pool.len(), model.len());
        }
    }
}
