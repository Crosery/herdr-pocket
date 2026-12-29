use std::time::Duration;

// Remote controllers and a floating viewer can use the helper even while the main
// window is hidden. Keep the existing ten-second activity grace in either state.
const ACTIVE_GRACE: Duration = Duration::from_secs(10);

pub(super) fn eligible(idle_for: Duration, force: bool, window_visible: bool) -> bool {
    idle_for >= ACTIVE_GRACE
        && crate::energy::should_reap_portal_worker(idle_for, force, window_visible)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::energy::{PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS, PORTAL_WORKER_IDLE_TTL_SECS};

    #[test]
    fn force_protects_recent_activity_even_when_main_window_is_hidden() {
        for visible in [false, true] {
            assert!(!eligible(Duration::ZERO, true, visible));
            assert!(!eligible(
                ACTIVE_GRACE - Duration::from_nanos(1),
                true,
                visible
            ));
            assert!(eligible(ACTIVE_GRACE, true, visible));
        }
    }

    #[test]
    fn ordinary_sweep_keeps_visibility_based_idle_ttl() {
        for (visible, ttl) in [
            (false, PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS),
            (true, PORTAL_WORKER_IDLE_TTL_SECS),
        ] {
            let threshold = Duration::from_secs(ttl);
            assert!(!eligible(
                threshold - Duration::from_nanos(1),
                false,
                visible
            ));
            assert!(eligible(threshold, false, visible));
        }
    }
}
