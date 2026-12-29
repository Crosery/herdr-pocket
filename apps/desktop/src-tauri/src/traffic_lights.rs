//! macOS titlebar traffic-light safe-zone measurement, fullscreen transition tracking, and
//! WebView synchronization (`app://traffic-lights`).
//!
//! Separated from `mainwin.rs` so fullscreen startup races (restored fullscreen Space animation
//! vs. async WebView event listener attach) are handled deterministically and stay cross-platform
//! unit-testable.

use serde::Serialize;
#[cfg(target_os = "macos")]
use std::sync::Mutex;
#[cfg(target_os = "macos")]
use std::time::{Duration, Instant};
use tauri::AppHandle;
#[cfg(target_os = "macos")]
use tauri::{Emitter, Manager};

pub const TRAFFIC_LIGHTS_EVENT: &str = "app://traffic-lights";
/// `NSWindowStyleMask::FullScreen` (`1 << 14`) on macOS AppKit.
pub const NS_WINDOW_STYLE_MASK_FULL_SCREEN: usize = 1 << 14;
/// Main-thread round-trip budget for `query_traffic_light_metrics` during startup Space transitions.
pub const TRAFFIC_LIGHT_QUERY_TIMEOUT_MS: u64 = 1000;
/// Safety expiry for an in-flight `WillEnter`/`WillExit` transition hint if AppKit fails to emit `Did*`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const FULLSCREEN_TRANSITION_HINT_TTL_MS: u64 = 3000;

#[cfg(target_os = "macos")]
const FALLBACK_WINDOWED_SAFE_LEFT: f64 = 88.0;
#[cfg(target_os = "macos")]
const FALLBACK_WINDOWED_SAFE_TOP: f64 = 38.0;
const FULLSCREEN_SAFE_LEFT: f64 = 14.0;
const FULLSCREEN_SAFE_TOP: f64 = 0.0;

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrafficLightMetrics {
    pub supported: bool,
    pub fullscreen: bool,
    pub safe_left: f64,
    pub safe_top: f64,
}

#[derive(Debug, Default)]
pub struct TrafficLightEmitterState {
    last_emitted: Option<TrafficLightMetrics>,
}

impl TrafficLightEmitterState {
    pub const fn new() -> Self {
        Self { last_emitted: None }
    }

    /// Updates cached metrics and returns `true` when `app://traffic-lights` must be emitted.
    /// When `force` is true (fullscreen transitions, window focus/show, startup recovery),
    /// emission is never suppressed by an identical cached entry from before WebView listener attach.
    pub fn record_and_should_emit(&mut self, metrics: TrafficLightMetrics, force: bool) -> bool {
        let changed = self.last_emitted.as_ref() != Some(&metrics);
        self.last_emitted = Some(metrics);
        force || changed
    }
}

pub fn compute_traffic_light_safe_zone(
    fullscreen: bool,
    zoom_right_x: f64,
    zoom_bottom_y: f64,
) -> (f64, f64) {
    if fullscreen {
        return (FULLSCREEN_SAFE_LEFT, FULLSCREEN_SAFE_TOP);
    }
    let safe_left = if zoom_right_x.is_finite() && zoom_right_x > 0.0 {
        (zoom_right_x + 12.0).ceil().clamp(80.0, 128.0)
    } else {
        88.0
    };
    let safe_top = if zoom_bottom_y.is_finite() && zoom_bottom_y > 0.0 {
        (zoom_bottom_y + 10.0).ceil().clamp(36.0, 52.0)
    } else {
        38.0
    };
    (safe_left, safe_top)
}

/// Resolves macOS fullscreen state using an active AppKit `WillEnter`/`WillExit` hint first,
/// otherwise combining Tauri's `is_fullscreen()` with `NSWindow::styleMask()` (`FullScreen` bit).
pub fn resolve_macos_fullscreen_state(
    tauri_fullscreen: bool,
    style_mask_bits: usize,
    pending_transition: Option<bool>,
) -> bool {
    if let Some(target) = pending_transition {
        return target;
    }
    tauri_fullscreen || (style_mask_bits & NS_WINDOW_STYLE_MASK_FULL_SCREEN) != 0
}

#[cfg(target_os = "macos")]
static LAST_EMITTER: Mutex<TrafficLightEmitterState> = Mutex::new(TrafficLightEmitterState::new());
#[cfg(target_os = "macos")]
static LAST_MEASURED: Mutex<Option<TrafficLightMetrics>> = Mutex::new(None);
#[cfg(target_os = "macos")]
static PENDING_FULLSCREEN: Mutex<Option<(bool, Instant)>> = Mutex::new(None);

#[cfg(target_os = "macos")]
pub fn mark_fullscreen_transition(entering: bool) {
    if let Ok(mut guard) = PENDING_FULLSCREEN.lock() {
        *guard = Some((entering, Instant::now()));
    }
}

#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
pub fn mark_fullscreen_transition(_entering: bool) {}

#[cfg(target_os = "macos")]
pub fn clear_fullscreen_transition() {
    if let Ok(mut guard) = PENDING_FULLSCREEN.lock() {
        *guard = None;
    }
}

#[cfg(target_os = "macos")]
fn active_pending_fullscreen() -> Option<bool> {
    let mut guard = PENDING_FULLSCREEN.lock().ok()?;
    let (target, at) = (*guard)?;
    if at.elapsed() <= Duration::from_millis(FULLSCREEN_TRANSITION_HINT_TTL_MS) {
        Some(target)
    } else {
        *guard = None;
        None
    }
}

#[cfg(target_os = "macos")]
fn fallback_windowed_metrics() -> TrafficLightMetrics {
    TrafficLightMetrics {
        supported: true,
        fullscreen: false,
        safe_left: FALLBACK_WINDOWED_SAFE_LEFT,
        safe_top: FALLBACK_WINDOWED_SAFE_TOP,
    }
}

#[cfg(target_os = "macos")]
fn fullscreen_metrics() -> TrafficLightMetrics {
    let (safe_left, safe_top) = compute_traffic_light_safe_zone(true, 0.0, 0.0);
    TrafficLightMetrics {
        supported: true,
        fullscreen: true,
        safe_left,
        safe_top,
    }
}

#[cfg(target_os = "macos")]
fn record_last_measured(metrics: TrafficLightMetrics) {
    if let Ok(mut guard) = LAST_MEASURED.lock() {
        *guard = Some(metrics);
    }
}

#[cfg(target_os = "macos")]
fn fallback_metrics_on_timeout() -> TrafficLightMetrics {
    if let Some(entering) = active_pending_fullscreen() {
        if entering {
            return fullscreen_metrics();
        }
    }
    if let Ok(guard) = LAST_MEASURED.lock() {
        if let Some(cached) = *guard {
            return cached;
        }
    }
    fallback_windowed_metrics()
}

#[cfg(target_os = "macos")]
fn measure_main_traffic_lights_on_main(app: &AppHandle) -> TrafficLightMetrics {
    use objc2::msg_send;
    use objc2_app_kit::{NSView, NSWindow};

    let pending = active_pending_fullscreen();
    let Some(w) = app.get_webview_window("main") else {
        let metrics = if pending == Some(true) {
            fullscreen_metrics()
        } else {
            fallback_windowed_metrics()
        };
        record_last_measured(metrics);
        return metrics;
    };
    let tauri_fullscreen = w.is_fullscreen().unwrap_or(false);
    let ns_ptr = w.ns_window().ok().filter(|p| !p.is_null());
    let style_mask_bits = ns_ptr
        .map(|ptr| {
            let ns_win = unsafe { &*(ptr as *const NSWindow) };
            ns_win.styleMask().bits()
        })
        .unwrap_or(0);
    if resolve_macos_fullscreen_state(tauri_fullscreen, style_mask_bits, pending) {
        let metrics = fullscreen_metrics();
        record_last_measured(metrics);
        return metrics;
    }
    let Some(ptr) = ns_ptr else {
        let metrics = fallback_windowed_metrics();
        record_last_measured(metrics);
        return metrics;
    };
    let ns_win = unsafe { &*(ptr as *const NSWindow) };
    let zoom_ptr: *mut NSView = unsafe { msg_send![ns_win, standardWindowButton: 2usize] };
    if zoom_ptr.is_null() {
        let metrics = fallback_windowed_metrics();
        record_last_measured(metrics);
        return metrics;
    }
    let zoom_view = unsafe { &*zoom_ptr };
    let bounds = zoom_view.bounds();
    let rect = zoom_view.convertRect_toView(bounds, None);
    let win_h = ns_win.frame().size.height;
    let zoom_right_x = rect.origin.x + rect.size.width;
    let zoom_bottom_y = (win_h - rect.origin.y).max(26.0);
    let (safe_left, safe_top) = compute_traffic_light_safe_zone(false, zoom_right_x, zoom_bottom_y);
    let metrics = TrafficLightMetrics {
        supported: true,
        fullscreen: false,
        safe_left,
        safe_top,
    };
    record_last_measured(metrics);
    metrics
}

pub fn query_traffic_light_metrics(app: &AppHandle) -> TrafficLightMetrics {
    #[cfg(target_os = "macos")]
    {
        if objc2_foundation::MainThreadMarker::new().is_some() {
            return measure_main_traffic_lights_on_main(app);
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let app2 = app.clone();
        if app
            .run_on_main_thread(move || {
                let _ = tx.send(measure_main_traffic_lights_on_main(&app2));
            })
            .is_ok()
        {
            if let Ok(m) = rx.recv_timeout(Duration::from_millis(TRAFFIC_LIGHT_QUERY_TIMEOUT_MS)) {
                return m;
            }
        }
        // Main thread was busy (e.g. macOS Space animation); push authoritative metrics once it drains.
        sync_traffic_light_metrics_force(app);
        fallback_metrics_on_timeout()
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        TrafficLightMetrics {
            supported: false,
            fullscreen: false,
            safe_left: 0.0,
            safe_top: 0.0,
        }
    }
}

fn sync_traffic_light_metrics_inner(app: &AppHandle, force: bool) {
    #[cfg(target_os = "macos")]
    {
        let app2 = app.clone();
        let _ = app.run_on_main_thread(move || {
            let metrics = measure_main_traffic_lights_on_main(&app2);
            let should_emit = LAST_EMITTER
                .lock()
                .ok()
                .map(|mut guard| guard.record_and_should_emit(metrics, force))
                .unwrap_or(true);
            if should_emit {
                let _ = app2.emit_to("main", TRAFFIC_LIGHTS_EVENT, metrics);
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (app, force);
}

pub fn sync_traffic_light_metrics(app: &AppHandle) {
    sync_traffic_light_metrics_inner(app, false);
}

pub fn sync_traffic_light_metrics_force(app: &AppHandle) {
    sync_traffic_light_metrics_inner(app, true);
}

#[cfg(target_os = "macos")]
fn notification_matches_main_window(
    app: &AppHandle,
    note: &objc2_foundation::NSNotification,
) -> bool {
    let Some(w) = app.get_webview_window("main") else {
        return false;
    };
    let Ok(main_ptr) = w.ns_window() else {
        return false;
    };
    if main_ptr.is_null() {
        return false;
    }
    match note.object() {
        Some(obj) => std::ptr::eq(
            objc2::rc::Retained::as_ptr(&obj) as *const std::ffi::c_void,
            main_ptr,
        ),
        None => true,
    }
}

#[cfg(target_os = "macos")]
pub fn install_fullscreen_observers(app: &AppHandle) {
    use objc2_app_kit::{
        NSWindowDidEnterFullScreenNotification, NSWindowDidExitFullScreenNotification,
        NSWindowWillEnterFullScreenNotification, NSWindowWillExitFullScreenNotification,
    };
    use objc2_foundation::{NSNotification, NSNotificationCenter, NSOperationQueue};
    use std::ptr::NonNull;

    let center = NSNotificationCenter::defaultCenter();
    let queue = NSOperationQueue::mainQueue();

    let register = |name: &'static objc2_foundation::NSNotificationName, transition: Option<bool>| {
        let app_h = app.clone();
        let block = block2::RcBlock::new(move |n: NonNull<NSNotification>| {
            let note = unsafe { n.as_ref() };
            if !notification_matches_main_window(&app_h, note) {
                return;
            }
            match transition {
                Some(entering) => mark_fullscreen_transition(entering),
                None => clear_fullscreen_transition(),
            }
            sync_traffic_light_metrics_force(&app_h);
        });
        let observer = unsafe {
            center.addObserverForName_object_queue_usingBlock(
                Some(name),
                None,
                Some(&queue),
                &block,
            )
        };
        std::mem::forget(observer);
    };

    // SAFETY: AppKit static notification name constants; handlers execute on mainQueue.
    unsafe {
        register(NSWindowWillEnterFullScreenNotification, Some(true));
        register(NSWindowDidEnterFullScreenNotification, None);
        register(NSWindowWillExitFullScreenNotification, Some(false));
        register(NSWindowDidExitFullScreenNotification, None);
    }
}
