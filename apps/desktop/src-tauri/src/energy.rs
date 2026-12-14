//! Modular desktop energy, memory-pressure, and wake-budget controller.
//!
//! Centralizes cross-platform policies (pure, unit-testable state machines) and native macOS
//! OS integrations so the desktop shell avoids idle wakeups, unbounded helper processes, and
//! stale WebKit memory caches while preserving full interactive responsiveness when focused.

use serde::Serialize;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

/// Event emitted to the main webview when native window visibility/occlusion or focus changes.
pub const WINDOW_VISIBILITY_EVENT: &str = "pocket:window-visibility";
/// Event emitted to the main webview when battery / OS low-power state changes.
pub const POWER_STATE_EVENT: &str = "pocket:power-state";

/// Lower bound on Tokio runtime worker threads so concurrent I/O and timers never starve.
pub const MIN_TOKIO_WORKER_THREADS: usize = 2;
/// Upper bound on Tokio runtime worker threads: the desktop shell runs light async tasks
/// (telemetry, log upload, occasional HTTP/IPC); capping workers prevents spawning 12-24
/// idle condvar threads on high-core Apple Silicon / workstation CPUs.
pub const MAX_TOKIO_WORKER_THREADS: usize = 4;

/// Idle TTL (seconds) before persistent macOS `hp-mac-portal-v3` helper workers are reaped
/// while the main window is visible. Reclaims ~100 MiB when Remote Desktop portal is idle.
pub const PORTAL_WORKER_IDLE_TTL_SECS: u64 = 60;
/// Faster idle TTL (seconds) for persistent portal helper workers while the main window is hidden.
pub const PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS: u64 = 20;
/// Check interval (seconds) for the self-terminating portal reaper (runs ONLY while a worker lives).
pub const PORTAL_REAPER_CHECK_SECS: u64 = 15;

/// Coalescing window (ms) for `local-term://doc-changed` and `local-term://terminals-changed`
/// notifications while the main window is visible (120ms preserves snappy tab/status sync while
/// collapsing bursty multi-agent `hc` event floods into one IPC wake).
pub const LOCAL_TERM_EVENT_COALESCE_VISIBLE_MS: u64 = 120;
/// Coalescing window (ms) for `local-term://` metadata notifications while the window is hidden.
pub const LOCAL_TERM_EVENT_COALESCE_HIDDEN_MS: u64 = 1_200;

/// Minimum cooldown (seconds) between consecutive kernel memory-pressure cache purges so
/// rapid macOS `DISPATCH_SOURCE_TYPE_MEMORYPRESSURE` notifications cannot thrash CPU/UI.
pub const KERNEL_MEMORY_PRESSURE_COOLDOWN_SECS: u64 = 15;
/// Minimum cooldown (seconds) between native WebKit memory-cache purges triggered by telemetry.
pub const WEBKIT_CACHE_PURGE_COOLDOWN_SECS: u64 = 45;

/// Cache TTL (seconds) for Settings `dir_size` filesystem walks so repeated panel opens/polls
/// never re-traverse 40,000+ cache files per minute.
pub const RESOURCE_DIR_SIZE_CACHE_TTL_SECS: u64 = 30;

static MAIN_WINDOW_FOCUSED: AtomicBool = AtomicBool::new(true);
static MEMORY_PRESSURE_ACTIVE: AtomicBool = AtomicBool::new(false);
static HARD_MEMORY_PRESSURE_ACTIVE: AtomicBool = AtomicBool::new(false);

/// Lightweight, zero-disk-I/O snapshot of power & visibility state for frontend energy gating.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PowerState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_battery: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_low_power: Option<bool>,
    pub low_power: bool,
    pub window_visible: bool,
    pub window_focused: bool,
}

/// Computes the bounded Tokio worker-thread count for the desktop process from logical core count.
pub const fn resolve_tokio_worker_threads(logical_cores: usize) -> usize {
    if logical_cores < MIN_TOKIO_WORKER_THREADS {
        MIN_TOKIO_WORKER_THREADS
    } else if logical_cores > MAX_TOKIO_WORKER_THREADS {
        MAX_TOKIO_WORKER_THREADS
    } else {
        logical_cores
    }
}

/// Builds a bounded multi-thread Tokio runtime with Apple Silicon `Utility` QoS on workers so
/// background async work stays on Efficiency cores and does not spawn 12+ idle threads.
pub fn build_bounded_tokio_runtime() -> std::io::Result<tokio::runtime::Runtime> {
    let cores = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(MIN_TOKIO_WORKER_THREADS);
    let workers = resolve_tokio_worker_threads(cores);
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(workers)
        .thread_name("pocket-rt")
        .on_thread_start(|| {
            let _ = crate::qos::set_current_thread_qos(crate::qos::QosClass::Utility);
        })
        .enable_all()
        .build()
}

/// Decides whether WKWebView should cap rendering near 60 FPS (`PreferPageRenderingUpdatesNear60FPSEnabled`).
///
/// Full 120Hz ProMotion runs whenever the user is actively focused on a visible window and
/// Low Power Mode is off. Capping to 60Hz when unfocused, occluded, or in low-power mode cuts
/// host `CVDisplayLink` wakeups and GPU compositing energy with zero perceived latency impact.
pub const fn should_cap_frame_rate_60fps(
    is_low_power: bool,
    window_visible: bool,
    window_focused: bool,
) -> bool {
    is_low_power || !window_visible || !window_focused
}

/// Decides whether a persistent portal worker (`hp-mac-portal-v3`) should be reaped.
pub fn should_reap_portal_worker(idle_for: Duration, force: bool, window_visible: bool) -> bool {
    if force {
        return true;
    }
    let ttl_secs = if window_visible {
        PORTAL_WORKER_IDLE_TTL_SECS
    } else {
        PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS
    };
    idle_for >= Duration::from_secs(ttl_secs)
}

/// Lock-free Dekker (`SeqCst`) lifecycle coordinator for a self-terminating background reaper.
///
/// Prevents the TOCTOU race where a reaper observes 0 live workers and prepares to exit while a
/// concurrent spawner publishes a new worker, sees `running == true`, and skips spawning a
/// replacement reaper. Callers MUST publish worker liveness (`SeqCst`) before calling
/// [`Self::try_claim_start`], and the exiting reaper MUST call [`Self::try_release_if_idle`]
/// instead of blindly storing `false`.
#[derive(Debug)]
pub struct ReaperHandoff {
    running: AtomicBool,
}

impl Default for ReaperHandoff {
    fn default() -> Self {
        Self::new()
    }
}

impl ReaperHandoff {
    pub const fn new() -> Self {
        Self {
            running: AtomicBool::new(false),
        }
    }

    /// Attempts to claim ownership to spawn a reaper thread (`false -> true`, `SeqCst`).
    pub fn try_claim_start(&self) -> bool {
        self.running
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    /// Attempts to exit when the reaper thinks no live work remains.
    /// Publishes `running = false` (`SeqCst`), then re-checks `has_live_work()`. If new live
    /// work arrived concurrently and we win `false -> true`, returns `false` so the caller stays
    /// in its loop and never leaves a live worker unreaped.
    pub fn try_release_if_idle<F: Fn() -> bool>(&self, has_live_work: F) -> bool {
        self.running.store(false, Ordering::SeqCst);
        if has_live_work() && self.try_claim_start() {
            false
        } else {
            true
        }
    }

    /// Unconditionally releases ownership (on process shutdown or thread spawn failure).
    pub fn force_release(&self) {
        self.running.store(false, Ordering::SeqCst);
    }

    pub fn is_running(&self) -> bool {
        self.running.load(Ordering::SeqCst)
    }
}

/// Decides whether background `warm_pool` standby shell refills are permitted right now.
/// Refills pause while the window is hidden or memory pressure is active to avoid spawning
/// idle login shells in the background; on-demand `Cmd+T` still works immediately via fallback.
pub const fn should_allow_warm_pool_refill(
    window_visible: bool,
    memory_pressured: bool,
) -> bool {
    window_visible && !memory_pressured
}

/// Updates tracked main-window focus state and returns `true` if the value changed.
pub fn set_window_focused(focused: bool) -> bool {
    MAIN_WINDOW_FOCUSED.swap(focused, Ordering::AcqRel) != focused
}

/// Returns whether the main desktop window currently has focus.
pub fn window_focused() -> bool {
    MAIN_WINDOW_FOCUSED.load(Ordering::Acquire)
}

/// Updates tracked memory-pressure flags (used by `local_term` warm-pool gating).
pub fn set_memory_pressure_state(soft_or_hard: bool, hard: bool) {
    MEMORY_PRESSURE_ACTIVE.store(soft_or_hard, Ordering::Release);
    HARD_MEMORY_PRESSURE_ACTIVE.store(hard, Ordering::Release);
}

/// Returns `true` when soft or hard memory pressure is currently active.
pub fn is_memory_pressured() -> bool {
    MEMORY_PRESSURE_ACTIVE.load(Ordering::Acquire)
}

/// Returns `true` when hard memory pressure is currently active.
pub fn is_hard_memory_pressured() -> bool {
    HARD_MEMORY_PRESSURE_ACTIVE.load(Ordering::Acquire)
}

/// Emits native visibility + focus state to the main webview so frontend schedulers can pause
/// timers and release GPU surfaces immediately on macOS Space switch or window occlusion.
pub fn emit_window_visibility(app: &AppHandle, visible: bool, focused: bool) {
    let _ = app.emit_to(
        "main",
        WINDOW_VISIBILITY_EVENT,
        json!({
            "visible": visible,
            "focused": focused,
        }),
    );
}

/// Emits lightweight power state to the main webview whenever battery / low-power status changes.
pub fn emit_power_state(app: &AppHandle, state: PowerState) {
    let _ = app.emit_to("main", POWER_STATE_EVENT, state);
}

/// Coalesces rapid bursts of `local-term://doc-changed` and `local-term://terminals-changed`
/// events onto a bounded interval while guaranteeing the trailing edge is always delivered.
#[derive(Debug, Default)]
pub struct LocalTermEventCoalescer {
    pending_doc: bool,
    pending_terms: bool,
    last_emit_at: Option<Instant>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LocalTermCoalescedEmit {
    pub doc_changed: bool,
    pub terminals_changed: bool,
}

impl LocalTermCoalescedEmit {
    pub const fn any(self) -> bool {
        self.doc_changed || self.terminals_changed
    }
}

impl LocalTermEventCoalescer {
    /// Returns the coalescing interval for the current window visibility state.
    pub const fn interval_for_visibility(window_visible: bool) -> Duration {
        if window_visible {
            Duration::from_millis(LOCAL_TERM_EVENT_COALESCE_VISIBLE_MS)
        } else {
            Duration::from_millis(LOCAL_TERM_EVENT_COALESCE_HIDDEN_MS)
        }
    }

    /// Records newly observed `doc` / `terminals` change flags and returns an immediate emit
    /// if the coalescing window has already elapsed (leading-edge delivery for zero UI lag).
    pub fn record(
        &mut self,
        doc_changed: bool,
        terminals_changed: bool,
        now: Instant,
        interval: Duration,
    ) -> Option<LocalTermCoalescedEmit> {
        self.pending_doc |= doc_changed;
        self.pending_terms |= terminals_changed;
        if !self.pending_doc && !self.pending_terms {
            return None;
        }
        let due = match self.last_emit_at {
            None => true,
            Some(prev) => now.saturating_duration_since(prev) >= interval,
        };
        if due {
            let emit = LocalTermCoalescedEmit {
                doc_changed: self.pending_doc,
                terminals_changed: self.pending_terms,
            };
            self.pending_doc = false;
            self.pending_terms = false;
            self.last_emit_at = Some(now);
            Some(emit)
        } else {
            None
        }
    }

    /// Returns the next deadline at which buffered trailing events must flush, if any.
    pub fn next_flush_deadline(&self, interval: Duration) -> Option<Instant> {
        if !self.pending_doc && !self.pending_terms {
            return None;
        }
        match self.last_emit_at {
            Some(prev) => prev.checked_add(interval),
            None => Some(Instant::now()),
        }
    }

    /// Flushes buffered trailing events once `interval` has elapsed since the previous emit.
    pub fn flush_if_due(&mut self, now: Instant, interval: Duration) -> Option<LocalTermCoalescedEmit> {
        if !self.pending_doc && !self.pending_terms {
            return None;
        }
        let due = match self.last_emit_at {
            None => true,
            Some(prev) => now.saturating_duration_since(prev) >= interval,
        };
        if !due {
            return None;
        }
        let emit = LocalTermCoalescedEmit {
            doc_changed: self.pending_doc,
            terminals_changed: self.pending_terms,
        };
        self.pending_doc = false;
        self.pending_terms = false;
        self.last_emit_at = Some(now);
        Some(emit)
    }

    /// Forces any pending trailing events out immediately (used on channel close / EOF).
    pub fn flush_now(&mut self, now: Instant) -> Option<LocalTermCoalescedEmit> {
        if !self.pending_doc && !self.pending_terms {
            return None;
        }
        let emit = LocalTermCoalescedEmit {
            doc_changed: self.pending_doc,
            terminals_changed: self.pending_terms,
        };
        self.pending_doc = false;
        self.pending_terms = false;
        self.last_emit_at = Some(now);
        Some(emit)
    }
}

/// Classification of macOS kernel `DISPATCH_SOURCE_TYPE_MEMORYPRESSURE` bitmask flags.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KernelMemoryPressure {
    Normal,
    Warn,
    Critical,
}

impl KernelMemoryPressure {
    /// Strict numeric severity rank (`Normal < Warn < Critical`) for escalation checks.
    pub const fn severity_rank(self) -> u8 {
        match self {
            Self::Normal => 0,
            Self::Warn => 1,
            Self::Critical => 2,
        }
    }
}

/// Decision emitted by [`KernelMemoryPressureGate`] for each kernel pressure transition.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KernelPressureAction {
    /// Kernel returned to normal pressure: clear active flags and emit clear event.
    Clear,
    /// Activate, escalate (`Warn -> Critical`), start a fresh episode after `Normal`, or
    /// refresh after cooldown elapsed during sustained pressure.
    Trigger(KernelMemoryPressure),
    /// Duplicate same-or-lower severity burst within the active episode cooldown window.
    Suppress,
}

/// Episode- and severity-aware rate-limiting gate for kernel memory-pressure signals.
///
/// Invariants:
/// - `Normal` immediately clears the active episode so any subsequent pressure episode
///   (`Warn` or `Critical`) triggers immediately without waiting for a prior cooldown.
/// - Severity escalation (`Warn -> Critical`) ALWAYS triggers immediately inside cooldown.
/// - Repeated same-or-lower severity signals (`Warn -> Warn`, `Critical -> Critical`, or
///   `Critical -> Warn`) within the same ongoing episode are coalesced for `cooldown`
///   without lowering the recorded active severity (preventing `Critical -> Warn -> Critical`
///   cooldown bypasses).
#[derive(Debug)]
pub struct KernelMemoryPressureGate {
    cooldown: Duration,
    active_level: Option<KernelMemoryPressure>,
    last_emitted: Option<Instant>,
}

impl KernelMemoryPressureGate {
    pub const fn new(cooldown: Duration) -> Self {
        Self {
            cooldown,
            active_level: None,
            last_emitted: None,
        }
    }

    pub const fn active_level(&self) -> Option<KernelMemoryPressure> {
        self.active_level
    }

    pub fn on_signal(&mut self, kind: KernelMemoryPressure, now: Instant) -> KernelPressureAction {
        match kind {
            KernelMemoryPressure::Normal => {
                self.active_level = None;
                self.last_emitted = None;
                KernelPressureAction::Clear
            }
            KernelMemoryPressure::Warn | KernelMemoryPressure::Critical => {
                let is_fresh_episode = self.active_level.is_none();
                let is_escalation = self
                    .active_level
                    .is_some_and(|prev| kind.severity_rank() > prev.severity_rank());
                let cooldown_elapsed = self
                    .last_emitted
                    .map(|prev| now.saturating_duration_since(prev) >= self.cooldown)
                    .unwrap_or(true);
                if is_fresh_episode || is_escalation || cooldown_elapsed {
                    self.active_level = Some(kind);
                    self.last_emitted = Some(now);
                    KernelPressureAction::Trigger(kind)
                } else {
                    KernelPressureAction::Suppress
                }
            }
        }
    }
}

/// Bitmask constants from `<dispatch/source.h>`.
pub const DISPATCH_MEMORYPRESSURE_NORMAL: usize = 0x01;
pub const DISPATCH_MEMORYPRESSURE_WARN: usize = 0x02;
pub const DISPATCH_MEMORYPRESSURE_CRITICAL: usize = 0x04;

/// Decodes a macOS libdispatch memory-pressure bitmask, prioritizing the highest severity bit.
pub const fn classify_kernel_memory_pressure_flags(flags: usize) -> Option<KernelMemoryPressure> {
    if flags & DISPATCH_MEMORYPRESSURE_CRITICAL != 0 {
        Some(KernelMemoryPressure::Critical)
    } else if flags & DISPATCH_MEMORYPRESSURE_WARN != 0 {
        Some(KernelMemoryPressure::Warn)
    } else if flags & DISPATCH_MEMORYPRESSURE_NORMAL != 0 {
        Some(KernelMemoryPressure::Normal)
    } else {
        None
    }
}

/// Rate-limiting gate that prevents bursty kernel pressure signals or telemetry ticks from
/// repeatedly firing heavy cache purges within a short cooldown window.
#[derive(Debug)]
pub struct CooldownGate {
    cooldown: Duration,
    last_fired: Option<Instant>,
}

impl CooldownGate {
    pub const fn new(cooldown: Duration) -> Self {
        Self {
            cooldown,
            last_fired: None,
        }
    }

    pub fn try_acquire(&mut self, now: Instant) -> bool {
        match self.last_fired {
            Some(prev) if now.saturating_duration_since(prev) < self.cooldown => false,
            _ => {
                self.last_fired = Some(now);
                true
            }
        }
    }
}

fn cache_purge_gate() -> &'static Mutex<CooldownGate> {
    static GATE: OnceLock<Mutex<CooldownGate>> = OnceLock::new();
    GATE.get_or_init(|| {
        Mutex::new(CooldownGate::new(Duration::from_secs(
            WEBKIT_CACHE_PURGE_COOLDOWN_SECS,
        )))
    })
}

/// Reclaims volatile WebKit memory caches (`WKWebsiteDataTypeMemoryCache` + `NSURLCache` on
/// macOS, WebKit2GTK `WebContext::clear_cache` on Linux) without touching cookies, localStorage,
/// IndexedDB, or session credentials.
pub fn purge_webkit_memory_caches(app: &AppHandle, reason: &'static str, force: bool) -> bool {
    if !force {
        let allowed = cache_purge_gate()
            .lock()
            .map(|mut g| g.try_acquire(Instant::now()))
            .unwrap_or(false);
        if !allowed {
            return false;
        }
    }

    #[cfg(target_os = "macos")]
    {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            purge_macos_caches_on_main_thread(&handle, reason);
        });
        true
    }
    #[cfg(target_os = "linux")]
    {
        let _ = reason;
        crate::mainwin::clear_linux_webkit_cache(app);
        true
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "linux")))]
    {
        let _ = (app, reason);
        false
    }
}

#[cfg(target_os = "macos")]
fn purge_macos_caches_on_main_thread(app: &AppHandle, reason: &'static str) {
    use objc2::msg_send;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2_foundation::{NSDate, NSSet, NSString};

    // 1. Drop in-memory Foundation URL responses (never touches cookies or credentials).
    if let Some(cls) = AnyClass::get(c"NSURLCache") {
        unsafe {
            let shared: *mut AnyObject = msg_send![cls, sharedURLCache];
            if !shared.is_null() {
                let _: () = msg_send![shared, removeAllCachedResponses];
            }
        }
    }

    // 2. Evict WKWebView volatile decoded memory cache ONLY (`WKWebsiteDataTypeMemoryCache`).
    //    Cookies, localStorage, IndexedDB, and session storage stay 100% untouched.
    if let Some(webview) = app.get_webview("main") {
        let _ = webview.with_webview(move |pw| {
            let p = pw.inner();
            if p.is_null() {
                return;
            }
            // SAFETY: wry's WKWebView on the macOS main thread.
            let wk = unsafe { &*(p as *const objc2_web_kit::WKWebView) };
            let store = unsafe { wk.configuration().websiteDataStore() };
            let types: objc2::rc::Retained<NSSet<NSString>> =
                NSSet::from_slice(&[unsafe { objc2_web_kit::WKWebsiteDataTypeMemoryCache }]);
            let epoch = NSDate::dateWithTimeIntervalSince1970(0.0);
            let done = block2::RcBlock::new(move || {});
            unsafe {
                store.removeDataOfTypes_modifiedSince_completionHandler(&types, &epoch, &done);
            }
        });
    }

    crate::logging::info(
        "sys.energy",
        "purged macOS volatile WebKit/URL memory caches",
        json!({ "reason": reason }),
    );
}

/// Runs unified native memory reclamation in response to soft/hard pressure:
/// - Hard pressure: reaps idle portal helpers immediately, drains idle warm standby shells,
///   and purges volatile WebKit/NSURLCache memory caches.
/// - Soft pressure: reaps idle portal helpers past hidden TTL and pauses warm-pool refills.
pub fn handle_memory_pressure(app: &AppHandle, level: &str, source: &'static str) {
    let is_hard = level == "hard";
    set_memory_pressure_state(true, is_hard);
    crate::portal_bridge::reap_idle_workers(is_hard);
    if is_hard {
        crate::local_term::drain_warm_pool_on_pressure();
        let _ = crate::commands::trim_mem_html_previews(crate::commands::MEM_HTML_PRESSURE_MAX_BYTES);
        let _ = purge_webkit_memory_caches(app, source, false);
    }
}

/// Clears native memory-pressure gating once footprint drops below recovery threshold.
pub fn handle_memory_pressure_clear() {
    set_memory_pressure_state(false, false);
}

/// Starts OS-native memory-pressure monitoring (macOS kernel `DISPATCH_SOURCE_TYPE_MEMORYPRESSURE`,
/// 0 polling wakeups/s). Safe to call once during app setup.
pub fn start_os_monitors(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    mac_pressure::start(app);
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[cfg(target_os = "macos")]
mod mac_pressure {
    use super::{
        classify_kernel_memory_pressure_flags, handle_memory_pressure, handle_memory_pressure_clear,
        KernelMemoryPressure, KernelMemoryPressureGate, KernelPressureAction,
        DISPATCH_MEMORYPRESSURE_CRITICAL, DISPATCH_MEMORYPRESSURE_NORMAL,
        DISPATCH_MEMORYPRESSURE_WARN, KERNEL_MEMORY_PRESSURE_COOLDOWN_SECS,
    };
    use serde_json::json;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter};

    static STARTED: AtomicBool = AtomicBool::new(false);
    static APP: OnceLock<AppHandle> = OnceLock::new();
    static SOURCE_PTR: OnceLock<usize> = OnceLock::new();
    static PRESSURE_GATE: OnceLock<Mutex<KernelMemoryPressureGate>> = OnceLock::new();

    extern "C" {
        static _dispatch_source_type_memorypressure: c_void;
        fn dispatch_queue_create(
            label: *const std::ffi::c_char,
            attr: *const c_void,
        ) -> *mut c_void;
        fn dispatch_source_create(
            source_type: *const c_void,
            handle: usize,
            mask: usize,
            queue: *mut c_void,
        ) -> *mut c_void;
        fn dispatch_source_set_event_handler_f(
            source: *mut c_void,
            handler: extern "C" fn(*mut c_void),
        );
        fn dispatch_source_get_data(source: *mut c_void) -> usize;
        fn dispatch_resume(object: *mut c_void);
        fn dispatch_release(object: *mut c_void);
    }

    extern "C" fn on_kernel_memory_pressure(_ctx: *mut c_void) {
        let Some(&raw_src) = SOURCE_PTR.get() else {
            return;
        };
        let Some(app) = APP.get() else {
            return;
        };
        let flags = unsafe { dispatch_source_get_data(raw_src as *mut c_void) };
        let Some(kind) = classify_kernel_memory_pressure_flags(flags) else {
            return;
        };
        let gate = PRESSURE_GATE.get_or_init(|| {
            Mutex::new(KernelMemoryPressureGate::new(Duration::from_secs(
                KERNEL_MEMORY_PRESSURE_COOLDOWN_SECS,
            )))
        });
        let action = gate
            .lock()
            .map(|mut g| g.on_signal(kind, Instant::now()))
            .unwrap_or(KernelPressureAction::Suppress);
        match action {
            KernelPressureAction::Clear => {
                handle_memory_pressure_clear();
                let _ = app.emit(
                    "pocket:memory-pressure-clear",
                    json!({ "source": "macos-kernel" }),
                );
            }
            KernelPressureAction::Trigger(triggered) => {
                let level = if triggered == KernelMemoryPressure::Critical {
                    "hard"
                } else {
                    "soft"
                };
                crate::logging::warn(
                    "sys.energy",
                    "macOS kernel memory pressure received",
                    json!({ "level": level, "flags": flags }),
                );
                handle_memory_pressure(app, level, "macos-kernel");
                let _ = app.emit(
                    "pocket:memory-pressure",
                    json!({
                        "level": level,
                        "source": "macos-kernel",
                    }),
                );
            }
            KernelPressureAction::Suppress => {}
        }
    }

    pub fn start(app: &AppHandle) {
        if STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let _ = APP.set(app.clone());
        let mask = DISPATCH_MEMORYPRESSURE_NORMAL
            | DISPATCH_MEMORYPRESSURE_WARN
            | DISPATCH_MEMORYPRESSURE_CRITICAL;
        unsafe {
            let queue = dispatch_queue_create(c"pocket-mem-pressure".as_ptr(), std::ptr::null());
            if queue.is_null() {
                return;
            }
            let src = dispatch_source_create(
                &_dispatch_source_type_memorypressure as *const c_void,
                0,
                mask,
                queue,
            );
            if src.is_null() {
                dispatch_release(queue);
                return;
            }
            let _ = SOURCE_PTR.set(src as usize);
            dispatch_source_set_event_handler_f(src, on_kernel_memory_pressure);
            dispatch_resume(src);
        }
    }
}

#[tauri::command]
pub fn get_power_state() -> PowerState {
    crate::resources::power_state()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokio_worker_budget_clamps_high_core_machines() {
        assert_eq!(resolve_tokio_worker_threads(0), MIN_TOKIO_WORKER_THREADS);
        assert_eq!(resolve_tokio_worker_threads(1), MIN_TOKIO_WORKER_THREADS);
        assert_eq!(resolve_tokio_worker_threads(2), 2);
        assert_eq!(resolve_tokio_worker_threads(3), 3);
        assert_eq!(resolve_tokio_worker_threads(4), 4);
        assert_eq!(resolve_tokio_worker_threads(14), MAX_TOKIO_WORKER_THREADS);
        assert_eq!(resolve_tokio_worker_threads(64), MAX_TOKIO_WORKER_THREADS);
    }

    #[test]
    fn frame_rate_policy_keeps_120hz_when_focused_visible_and_caps_background_or_low_power() {
        // Active foreground window without low-power: uncapped 120Hz ProMotion.
        assert!(!should_cap_frame_rate_60fps(false, true, true));
        // Unfocused, hidden, or low-power: cap near 60Hz to cut CVDisplayLink wakeups.
        assert!(should_cap_frame_rate_60fps(false, true, false));
        assert!(should_cap_frame_rate_60fps(false, false, true));
        assert!(should_cap_frame_rate_60fps(false, false, false));
        assert!(should_cap_frame_rate_60fps(true, true, true));
    }

    #[test]
    fn portal_worker_reap_policy_respects_visibility_ttl_and_force() {
        assert!(should_reap_portal_worker(Duration::from_secs(0), true, true));
        assert!(!should_reap_portal_worker(
            Duration::from_secs(PORTAL_WORKER_IDLE_TTL_SECS - 1),
            false,
            true,
        ));
        assert!(should_reap_portal_worker(
            Duration::from_secs(PORTAL_WORKER_IDLE_TTL_SECS),
            false,
            true,
        ));
        assert!(!should_reap_portal_worker(
            Duration::from_secs(PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS - 1),
            false,
            false,
        ));
        assert!(should_reap_portal_worker(
            Duration::from_secs(PORTAL_WORKER_HIDDEN_IDLE_TTL_SECS),
            false,
            false,
        ));
    }

    #[test]
    fn warm_pool_refill_pauses_when_hidden_or_pressured() {
        assert!(should_allow_warm_pool_refill(true, false));
        assert!(!should_allow_warm_pool_refill(false, false));
        assert!(!should_allow_warm_pool_refill(true, true));
        assert!(!should_allow_warm_pool_refill(false, true));
    }

    #[test]
    fn local_term_event_coalescer_delivers_leading_and_trailing_edges_without_loss() {
        let mut c = LocalTermEventCoalescer::default();
        let t0 = Instant::now();
        let interval = LocalTermEventCoalescer::interval_for_visibility(true);
        assert_eq!(interval, Duration::from_millis(LOCAL_TERM_EVENT_COALESCE_VISIBLE_MS));

        // First event fires immediately (leading edge = zero interactive lag).
        assert_eq!(
            c.record(true, false, t0, interval),
            Some(LocalTermCoalescedEmit {
                doc_changed: true,
                terminals_changed: false,
            })
        );
        // Burst within coalescing window is merged instead of spamming IPC.
        for ms in [10, 25, 60, 100] {
            assert_eq!(
                c.record(ms == 25, true, t0 + Duration::from_millis(ms), interval),
                None
            );
        }
        assert!(c.next_flush_deadline(interval).is_some());
        // Before deadline: nothing flushes.
        assert_eq!(c.flush_if_due(t0 + Duration::from_millis(119), interval), None);
        // At deadline: trailing edge delivers merged flags in a single emit.
        assert_eq!(
            c.flush_if_due(t0 + Duration::from_millis(120), interval),
            Some(LocalTermCoalescedEmit {
                doc_changed: true,
                terminals_changed: true,
            })
        );
        assert!(c.next_flush_deadline(interval).is_none());
    }

    #[test]
    fn kernel_memory_pressure_flags_prioritize_highest_severity() {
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
                DISPATCH_MEMORYPRESSURE_WARN | DISPATCH_MEMORYPRESSURE_CRITICAL
            ),
            Some(KernelMemoryPressure::Critical)
        );
    }

    #[test]
    fn cooldown_gate_rate_limits_bursts_and_recovers_after_window() {
        let mut gate = CooldownGate::new(Duration::from_secs(15));
        let t0 = Instant::now();
        assert!(gate.try_acquire(t0));
        assert!(!gate.try_acquire(t0 + Duration::from_secs(1)));
        assert!(!gate.try_acquire(t0 + Duration::from_secs(14)));
        assert!(gate.try_acquire(t0 + Duration::from_secs(15)));
    }
}
