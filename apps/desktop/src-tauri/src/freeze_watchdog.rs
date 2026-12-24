//! Native Rust WebView hard-freeze watchdog and crash/freeze breadcrumb recorder.
//! Polls off the WebView thread so `perf.freeze` is flushed to disk and queued to relay even on full lockup.
use crate::{logging, qos, redact, relaylog, resources};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::Manager;

pub const HEARTBEAT_INTERVAL_MS: u64 = 1_000;
pub const WATCHDOG_POLL_MS: u64 = 1_000;
pub const FREEZE_WARN_MS: u64 = 2_500;
pub const SLEEP_JUMP_GUARD_MS: i64 = 3_000;
pub const BREADCRUMB_FILE: &str = "freeze-breadcrumb.json";
const MAX_FIELD_LEN: usize = 48;
const FREEZE_FLUSH_TIMEOUT_MS: u64 = 2_000;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebViewHeartbeat {
    #[serde(default, skip_serializing_if = "Option::is_none")] pub page_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub active_tab_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub total_tabs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub active_file_ext: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub in_flight_preview_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub in_flight_upload_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub in_flight_rpcs: Option<u32>,
}

fn clean_opt(raw: Option<String>, max_len: usize) -> Option<String> {
    raw.map(|s| redact::clip(&redact::text(s.trim()), max_len)).filter(|s| !s.is_empty())
}

impl WebViewHeartbeat {
    pub fn sanitized(self) -> Self {
        Self {
            page_path: clean_opt(self.page_path, MAX_FIELD_LEN),
            active_tab_kind: clean_opt(self.active_tab_kind, 24),
            total_tabs: self.total_tabs,
            active_file_ext: clean_opt(self.active_file_ext, 12),
            in_flight_preview_id: clean_opt(self.in_flight_preview_id, MAX_FIELD_LEN),
            in_flight_upload_id: clean_opt(self.in_flight_upload_id, MAX_FIELD_LEN),
            in_flight_rpcs: self.in_flight_rpcs,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FreezeBreadcrumb { pub recovered: bool, pub started_wall_ms: i64, pub gap_ms: u64, pub ctx: WebViewHeartbeat }

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchdogEvent { Frozen { gap_ms: u64, wall_ms: i64, ctx: WebViewHeartbeat }, Recovered { frozen_ms: u64, wall_ms: i64, ctx: WebViewHeartbeat } }

#[derive(Debug, Default)]
pub struct FreezeWatchdogState {
    armed: bool, last_hb_mono_ms: u64, last_poll_mono_ms: u64, last_poll_wall_ms: i64,
    frozen: bool, freeze_started_mono_ms: u64, freeze_count: u32, last_ctx: WebViewHeartbeat,
}

impl FreezeWatchdogState {
    pub fn new() -> Self { Self::default() }
    pub fn is_frozen(&self) -> bool { self.frozen }
    pub fn record_heartbeat(&mut self, mono_ms: u64, wall_ms: i64, ctx: WebViewHeartbeat) -> Option<WatchdogEvent> {
        let clean = ctx.sanitized();
        let ev = self.frozen.then(|| {
            self.frozen = false;
            WatchdogEvent::Recovered { frozen_ms: mono_ms.saturating_sub(self.freeze_started_mono_ms), wall_ms, ctx: clean.clone() }
        });
        (self.armed, self.last_hb_mono_ms, self.last_poll_mono_ms, self.last_poll_wall_ms, self.last_ctx) = (true, mono_ms, mono_ms, wall_ms, clean);
        ev
    }
    pub fn poll(&mut self, mono_ms: u64, wall_ms: i64, window_visible: bool) -> Option<WatchdogEvent> {
        if !self.armed {
            self.last_poll_mono_ms = mono_ms;
            self.last_poll_wall_ms = wall_ms;
            return None;
        }
        let mono_delta = mono_ms.saturating_sub(self.last_poll_mono_ms) as i64;
        let wall_delta = wall_ms.saturating_sub(self.last_poll_wall_ms);
        self.last_poll_mono_ms = mono_ms;
        self.last_poll_wall_ms = wall_ms;
        let sleep_jump = (wall_delta - mono_delta).abs() >= SLEEP_JUMP_GUARD_MS
            || mono_delta >= (WATCHDOG_POLL_MS as i64 + SLEEP_JUMP_GUARD_MS)
            || wall_delta < -SLEEP_JUMP_GUARD_MS;
        if sleep_jump || (!window_visible && !self.frozen) {
            self.last_hb_mono_ms = mono_ms;
            return None;
        }
        let gap_ms = mono_ms.saturating_sub(self.last_hb_mono_ms);
        if gap_ms > FREEZE_WARN_MS && !self.frozen {
            self.frozen = true;
            self.freeze_started_mono_ms = self.last_hb_mono_ms;
            self.freeze_count = self.freeze_count.saturating_add(1);
            return Some(WatchdogEvent::Frozen { gap_ms, wall_ms, ctx: self.last_ctx.clone() });
        }
        None
    }
}

fn ensure_not_symlink(p: &Path) -> std::io::Result<()> {
    match fs::symlink_metadata(p) {
        Ok(m) if m.file_type().is_symlink() => Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "refusing symlink")),
        _ => Ok(()),
    }
}

pub fn write_breadcrumb(dir: &Path, bc: &FreezeBreadcrumb) -> std::io::Result<()> {
    ensure_not_symlink(dir)?;
    fs::create_dir_all(dir)?;
    let target = dir.join(BREADCRUMB_FILE);
    ensure_not_symlink(&target)?;
    static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
    let tmp = dir.join(format!(".{BREADCRUMB_FILE}.{}.{}.tmp", std::process::id(), TMP_SEQ.fetch_add(1, Ordering::Relaxed)));
    let bytes = serde_json::to_vec(bc).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let mut opts = OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    { use std::os::unix::fs::OpenOptionsExt; opts.mode(0o600); }
    let write_res = opts.open(&tmp).and_then(|mut f| { f.write_all(&bytes)?; f.sync_all() });
    if let Err(e) = write_res { let _ = fs::remove_file(&tmp); return Err(e); }
    if let Err(e) = fs::rename(&tmp, &target) {
        #[cfg(windows)]
        { ensure_not_symlink(&target)?; let _ = fs::remove_file(&target); if fs::rename(&tmp, &target).is_ok() { return Ok(()); } }
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

pub fn clear_breadcrumb(dir: &Path) {
    let target = dir.join(BREADCRUMB_FILE);
    if fs::symlink_metadata(&target).is_ok_and(|m| m.is_file() && !m.file_type().is_symlink()) { let _ = fs::remove_file(&target); }
}

pub fn consume_unrecovered_breadcrumb(dir: &Path) -> Option<FreezeBreadcrumb> {
    let target = dir.join(BREADCRUMB_FILE);
    let meta = fs::symlink_metadata(&target).ok()?;
    if !meta.is_file() || meta.file_type().is_symlink() { return None; }
    let raw = fs::read_to_string(&target).ok()?;
    let _ = fs::remove_file(&target);
    serde_json::from_str::<FreezeBreadcrumb>(&raw).ok().filter(|bc| !bc.recovered)
}

pub fn emit_watchdog_event(dir: Option<&Path>, ev: &WatchdogEvent) {
    match ev {
        WatchdogEvent::Frozen { gap_ms, wall_ms, ctx } => {
            if let Some(d) = dir { let _ = write_breadcrumb(d, &FreezeBreadcrumb { recovered: false, started_wall_ms: *wall_ms, gap_ms: *gap_ms, ctx: ctx.clone() }); }
            logging::error("perf.freeze", format!("webview heartbeat stalled ({gap_ms}ms)"), json!({ "source": "native_watchdog", "gapMs": gap_ms, "ctx": ctx }));
            relaylog::upload_soon();
            logging::flush(Duration::from_millis(FREEZE_FLUSH_TIMEOUT_MS));
        }
        WatchdogEvent::Recovered { frozen_ms, ctx, .. } => {
            if let Some(d) = dir { clear_breadcrumb(d); }
            logging::info("perf.freeze.recovered", format!("webview heartbeat recovered after {frozen_ms}ms"), json!({ "source": "native_watchdog", "frozenMs": frozen_ms, "ctx": ctx }));
            relaylog::upload_soon();
            logging::flush(Duration::from_millis(FREEZE_FLUSH_TIMEOUT_MS));
        }
    }
}

pub fn report_unrecovered_on_boot(dir: &Path) -> Option<FreezeBreadcrumb> {
    let bc = consume_unrecovered_breadcrumb(dir)?;
    logging::error("perf.freeze.unrecovered", format!("previous session terminated while frozen ({}ms)", bc.gap_ms), json!({ "source": "native_watchdog", "gapMs": bc.gap_ms, "startedWallMs": bc.started_wall_ms, "ctx": bc.ctx }));
    relaylog::upload_soon();
    logging::flush(Duration::from_millis(FREEZE_FLUSH_TIMEOUT_MS));
    Some(bc)
}

struct GlobalWatchdog { epoch: Instant, state: Arc<Mutex<FreezeWatchdogState>>, started: AtomicBool, stop: Arc<AtomicBool>, dir: Mutex<Option<PathBuf>> }
fn global() -> &'static GlobalWatchdog {
    static G: OnceLock<GlobalWatchdog> = OnceLock::new();
    G.get_or_init(|| GlobalWatchdog { epoch: Instant::now(), state: Arc::new(Mutex::new(FreezeWatchdogState::new())), started: AtomicBool::new(false), stop: Arc::new(AtomicBool::new(false)), dir: Mutex::new(None) })
}

#[tauri::command]
pub fn webview_heartbeat(ctx: WebViewHeartbeat) {
    let g = global();
    let ev = g.state.lock().ok().and_then(|mut s| s.record_heartbeat(g.epoch.elapsed().as_millis() as u64, logging::now_ms(), ctx));
    if let Some(ev) = ev { emit_watchdog_event(g.dir.lock().ok().and_then(|d| d.clone()).as_deref(), &ev); }
}

pub fn start(app: tauri::AppHandle) {
    let g = global();
    if g.started.swap(true, Ordering::SeqCst) { return; }
    let dir = logging::log_dir().or_else(|| app.path().app_log_dir().ok());
    if let Ok(mut d) = g.dir.lock() { *d = dir.clone(); }
    if let Some(ref d) = dir { let _ = report_unrecovered_on_boot(d); }
    let (state, stop, epoch) = (Arc::clone(&g.state), Arc::clone(&g.stop), g.epoch);
    let _ = std::thread::Builder::new().name("pocket-freeze-watchdog".into()).spawn(move || {
        let _ = qos::set_current_thread_qos(qos::QosClass::Background);
        while !stop.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(WATCHDOG_POLL_MS));
            if stop.load(Ordering::Relaxed) { break; }
            if let Some(ev) = state.lock().ok().and_then(|mut s| s.poll(epoch.elapsed().as_millis() as u64, logging::now_ms(), resources::window_visible())) {
                emit_watchdog_event(dir.as_deref(), &ev);
            }
        }
    });
}

pub fn shutdown() {
    let g = global();
    g.stop.store(true, Ordering::Relaxed);
    if !g.state.lock().map(|s| s.is_frozen()).unwrap_or(false) {
        if let Some(dir) = g.dir.lock().ok().and_then(|d| d.clone()) { clear_breadcrumb(&dir); }
    }
}

pub fn init_log_for_test(dir: PathBuf) { logging::init(dir, 1); }
pub fn log_dir_for_test() -> Option<PathBuf> { logging::log_dir() }
pub fn flush_log_for_test(timeout_ms: u64) { logging::flush(Duration::from_millis(timeout_ms)); }
pub fn drain_relay_for_test(max: usize) -> Vec<Value> { logging::take_relay_batch(max).into_iter().filter_map(|e| serde_json::to_value(e).ok()).collect() }
