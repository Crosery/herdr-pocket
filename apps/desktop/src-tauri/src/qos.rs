//! Cross-platform thread QoS scheduling helpers.
//!
//! On macOS (Apple Silicon M-series), assigns interactive terminal I/O threads to
//! `QOS_CLASS_USER_INTERACTIVE` (Performance cores) and background maintenance /
//! warm-pool / disk-logging threads to `QOS_CLASS_BACKGROUND` (Efficiency cores),
//! maximizing responsiveness while minimizing thermal load and battery drain.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QosClass {
    /// Latency-critical PTY reader/writer & active UI paths (P-cores on Apple Silicon).
    UserInteractive,
    /// User-initiated work awaiting a direct action (prefers P-cores).
    UserInitiated,
    /// Balanced event/warmup tasks.
    Utility,
    /// Warm-pool refills, pruning, log flushing & cleanup (strictly E-cores on Apple Silicon).
    Background,
}

/// Applies the requested Quality-of-Service class to the current OS thread.
/// Returns `true` when the OS scheduler accepted the QoS hint.
pub fn set_current_thread_qos(class: QosClass) -> bool {
    #[cfg(target_os = "macos")]
    {
        let raw = match class {
            QosClass::UserInteractive => libc::qos_class_t::QOS_CLASS_USER_INTERACTIVE,
            QosClass::UserInitiated => libc::qos_class_t::QOS_CLASS_USER_INITIATED,
            QosClass::Utility => libc::qos_class_t::QOS_CLASS_UTILITY,
            QosClass::Background => libc::qos_class_t::QOS_CLASS_BACKGROUND,
        };
        // SAFETY: `pthread_set_qos_class_self_np` only adjusts the calling thread's QoS attribute
        // using a valid `qos_class_t` enum discriminant and relative priority 0.
        unsafe { libc::pthread_set_qos_class_self_np(raw, 0) == 0 }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = class;
        false
    }
}
