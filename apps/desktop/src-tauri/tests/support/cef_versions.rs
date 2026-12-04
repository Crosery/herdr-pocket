use super::installed_engine_satisfies_version;

#[test]
fn both_installed_and_running_versions_must_satisfy_the_requested_update() {
    let mut seed = 872u32;
    let mut tuple = || {
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        (seed % 3, (seed >> 8) % 16, (seed >> 16) % 24)
    };
    let fmt = |(a, b, c)| format!("{a}.{b}.{c}");
    for i in 0..500 {
        let target = tuple();
        let disk = if i % 4 == 0 { target } else { tuple() };
        let live = if i % 5 == 0 { target } else { tuple() };
        for explicit in [true, false] {
            for running in [None, Some(live)] {
                let expected = if explicit {
                    disk == target && running.is_none_or(|v| v == target)
                } else {
                    disk >= target && running.is_none_or(|v| v >= target)
                };
                assert_eq!(
                    installed_engine_satisfies_version(
                        Some("installed"),
                        Some(&fmt(disk)),
                        running.map(fmt).as_deref(),
                        &fmt(target),
                        explicit
                    ),
                    expected
                );
            }
        }
    }
}
