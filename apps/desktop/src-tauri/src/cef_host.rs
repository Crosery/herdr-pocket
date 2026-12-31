//! Standalone CEF 158 native browser plugin host for Atmamis Desktop.
//!
//! Design invariant: `herdr-pocket-desktop` (`src-tauri`) NEVER statically links
//! Chromium/CEF. All Chromium binaries live strictly in the optional CEF plugin
//! folder (`~/.local/share/herdr-pocket/plugins/cef-browser/` or the local dev
//! bundle under `plugins/pocket/ai-browser/cef/target/bundle/`).
//!
//! Responsibilities:
//! 1. Runtime discovery, on-demand release download with fail-closed official
//!    GitHub SHA-256 verification + mirror fallback, and serialized lifecycle.
//! 2. Authenticated loopback HTTP/1.1 control proxy to `herdr-pocket-cef`
//!    (`127.0.0.1:<controlPort>` with Bearer token from `cef-bridge.json`).
//! 3. Direct Chromium/Firefox cookie decryption (`crate::cookies`) -> CEF
//!    `CookieManager` injection without ever touching the WebView JS heap.
//! 4. macOS native Retina 2x surface presentation (`PocketCefSurfaceView`):
//!    - Auto-remapping `mmap` reader tracking SHM `generation` & `slot_capacity`
//!      (zero SIGBUS, zero dropped frames after resize, ARM Acquire fence).
//!    - `CALayer.contents` swap with `CATransaction` disabled actions & `topLeft`
//!      gravity (zero crossfade blur, zero distortion).
//!    - Full macOS `NSTextInputClient` (native Chinese Pinyin/CJK IME with
//!      candidate bar placement), responder edit actions (`copy:`/`paste:`/`cut:`/
//!      `selectAll:`/`undo:`/`redo:`), `NSTrackingArea` hover/leave events, and
//!      coalesced non-blocking input forwarding.

use crate::updater::release_sources::{official_urls, valid_path_version};
use crate::{browser, cookies, logging};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const CEF_ENGINE_VERSION: &str = "0.1.1";
/// File in the install directory naming the engine version that was downloaded there.
const ENGINE_VERSION_MARKER: &str = ".engine-version";
/// Installs made before the marker existed are cef-v0.1.0, the first published engine.
const UNMARKED_ENGINE_VERSION: &str = "0.1.0";
pub const CEF_BRIDGE_FILENAME: &str = "cef-bridge.json";
pub const EVENT_CEF_PROGRESS: &str = "cef://progress";
const CEF_SHM_MAGIC: u32 = 0x4850_4346; // "HPCF"
const CEF_SHM_HEADER_BYTES: usize = 64;
const MAX_ARCHIVE_BYTES: u64 = 512 * 1024 * 1024;
const BASE_SPAWN_BACKOFF_MS: u64 = 1_500;
const MAX_SPAWN_BACKOFF_MS: u64 = 60_000;

static INSTALLING: AtomicBool = AtomicBool::new(false);
static INSTALL_EPOCH: AtomicU64 = AtomicU64::new(0);
static SPAWNED_PID: AtomicU32 = AtomicU32::new(0);

#[derive(Debug, Default)]
struct SpawnBackoffState {
    consecutive_failures: u32,
    cooldown_until: Option<Instant>,
    last_error: Option<String>,
}

impl SpawnBackoffState {
    fn check_cooldown(&self, now: Instant) -> Result<(), String> {
        if let Some(until) = self.cooldown_until {
            if now < until {
                let remain_secs = until
                    .saturating_duration_since(now)
                    .as_secs_f32()
                    .ceil()
                    .max(1.0) as u64;
                let detail = self
                    .last_error
                    .as_deref()
                    .unwrap_or("CEF 158 内核连续启动失败");
                return Err(format!(
                    "CEF 158 内核处于故障退避冷却期（剩余 {remain_secs} 秒）：{detail}"
                ));
            }
        }
        Ok(())
    }

    fn record_failure(&mut self, now: Instant, reason: String) -> Duration {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        let exp = self.consecutive_failures.saturating_sub(1).min(6);
        let factor = 1u64.checked_shl(exp).unwrap_or(u64::MAX);
        let delay_ms = BASE_SPAWN_BACKOFF_MS
            .saturating_mul(factor)
            .min(MAX_SPAWN_BACKOFF_MS);
        let delay = Duration::from_millis(delay_ms);
        self.cooldown_until = Some(now + delay);
        self.last_error = Some(reason);
        delay
    }

    fn reset_backoff(&mut self) {
        self.consecutive_failures = 0;
        self.cooldown_until = None;
        self.last_error = None;
    }
}

fn spawn_backoff_slot() -> &'static Mutex<SpawnBackoffState> {
    static SLOT: OnceLock<Mutex<SpawnBackoffState>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(SpawnBackoffState::default()))
}

fn check_spawn_backoff() -> Result<(), String> {
    let guard = spawn_backoff_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.check_cooldown(Instant::now())
}

fn record_spawn_failure(reason: String) {
    let mut guard = spawn_backoff_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let delay = guard.record_failure(Instant::now(), reason.clone());
    logging::warn(
        "cef",
        "CEF engine startup failed; entering crash-loop backoff",
        json!({
            "consecutiveFailures": guard.consecutive_failures,
            "cooldownMs": delay.as_millis() as u64,
            "reason": reason,
        }),
    );
}

fn reset_spawn_backoff() {
    let mut guard = spawn_backoff_slot()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.reset_backoff();
}

fn spawned_child_slot() -> &'static Mutex<Option<Child>> {
    static SLOT: OnceLock<Mutex<Option<Child>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn store_spawned_child(child: Child) {
    if let Ok(mut guard) = spawned_child_slot().lock() {
        if let Some(mut prev) = guard.take() {
            let _ = prev.try_wait();
        }
        *guard = Some(child);
    }
}

fn reap_spawned_child_if_pid(pid: u32) -> Option<bool> {
    let mut guard = spawned_child_slot().lock().ok()?;
    let matches = guard.as_ref().is_some_and(|c| c.id() == pid);
    if !matches {
        return None;
    }
    let exited = guard
        .as_mut()
        .is_some_and(|c| matches!(c.try_wait(), Ok(Some(_))));
    if exited {
        *guard = None;
        Some(false)
    } else {
        Some(true)
    }
}

#[derive(Debug, Clone, Default)]
struct InstallProgressState {
    downloading: bool,
    progress: f32,
    stage: Option<String>,
    error: Option<String>,
}

fn install_progress_slot() -> &'static Mutex<InstallProgressState> {
    static SLOT: OnceLock<Mutex<InstallProgressState>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(InstallProgressState::default()))
}

fn start_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn cached_bridge_slot() -> &'static Mutex<Option<(Instant, CefBridgeFile)>> {
    static CACHE: OnceLock<Mutex<Option<(Instant, CefBridgeFile)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

fn invalidate_bridge_cache() {
    if let Ok(mut g) = cached_bridge_slot().lock() {
        *g = None;
    }
}

struct InstallGuard;
impl Drop for InstallGuard {
    fn drop(&mut self) {
        INSTALLING.store(false, Ordering::SeqCst);
    }
}

fn loopback_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .no_proxy()
                .tcp_nodelay(true)
                .connect_timeout(Duration::from_secs(2))
                .timeout(Duration::from_secs(12))
                .build()
                .map_err(|e| format!("无法创建 CEF 本地回环客户端：{e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn download_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(8))
                .tcp_nodelay(true)
                .user_agent("herdr-pocket-cef-installer")
                .build()
                .map_err(|e| format!("无法创建 CEF 下载客户端：{e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

// ---------------------------------------------------------------------------
// Wire / status types matching plugins/pocket/ai-browser/protocol.ts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CefBridgeFile {
    #[allow(dead_code)]
    version: Option<String>,
    #[allow(dead_code)]
    cef_version: Option<String>,
    #[allow(dead_code)]
    chromium_version: Option<String>,
    pid: Option<u32>,
    control_port: u16,
    #[allow(dead_code)]
    cdp_port: Option<u16>,
    #[allow(dead_code)]
    cdp_ws_url: Option<String>,
    token: String,
    #[allow(dead_code)]
    profile_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CefTabSummary {
    pub tab_id: String,
    pub space_id: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    pub width: u32,
    pub height: u32,
    pub dpr: f32,
    pub windowed: bool,
    pub ephemeral: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shm_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_id: Option<String>,
    pub frame_seq: u64,
    /// Set on popup windows a page opened (`window.open`); they belong to this tab.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub opener_tab_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CefHealthPayload {
    ok: bool,
    #[serde(default)]
    version: String,
    #[serde(default)]
    cef_version: String,
    #[serde(default)]
    chromium_version: String,
    #[serde(default)]
    cdp_port: u16,
    #[serde(default)]
    cdp_ws_url: String,
    #[serde(default)]
    proprietary_codecs: bool,
    #[allow(dead_code)]
    #[serde(default)]
    tabs: Vec<CefTabSummary>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CefRuntimeInstallStatus {
    pub installed: bool,
    pub running: bool,
    pub source: &'static str,
    pub install_dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub engine_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cef_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chromium_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cdp_port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cdp_ws_url: Option<String>,
    pub downloading: bool,
    pub progress: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub native_surface_supported: bool,
    /// True only when the running CEF build explicitly reports proprietary H.264/HEVC/AAC codecs.
    pub proprietary_codecs: bool,
    /// Live target refresh rate (Hz) of the main display (e.g. 120 on ProMotion, 75 on 75Hz external).
    pub max_frame_rate: u32,
    /// Engine version this desktop build needs.
    pub required_engine_version: &'static str,
    /// The downloaded engine is older than `required_engine_version` and must be downloaded again.
    pub needs_update: bool,
}

/// Computes the adaptive SHM presenter poll interval (ms) for a target display refresh rate (Hz).
/// - Active motion (`idle_ticks < 24`): paces directly to the display (120Hz -> 8ms, 75Hz -> 13ms, 60Hz -> 16ms).
/// - Short idle (`24..90`): relaxes gently to 20ms to save energy without visible wake latency.
/// - Deep static page (`>= 90`): relaxes to 36ms and snaps immediately back to 8ms/13ms/16ms on the first new frame.
pub fn compute_cef_poll_interval_ms(display_hz: u32, idle_ticks: u32) -> u64 {
    let hz = if display_hz == 0 {
        60
    } else {
        display_hz.clamp(30, 240)
    } as u64;
    let active_ms = (1000 / hz).clamp(4, 33);
    if idle_ticks < 24 {
        active_ms
    } else if idle_ticks < 90 {
        active_ms.max(20)
    } else {
        active_ms.max(36)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CefProgressEvent {
    pub downloading: bool,
    pub progress: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CefCreateTabRequest {
    pub tab_id: Option<String>,
    pub space_id: Option<String>,
    pub url: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub dpr: Option<f32>,
    pub windowed: Option<bool>,
    pub ephemeral: Option<bool>,
    pub frame_rate: Option<u32>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CefNavigateTabRequest {
    pub url: Option<String>,
    pub back: Option<bool>,
    pub forward: Option<bool>,
    pub reload: Option<bool>,
    pub stop: Option<bool>,
}

// ---------------------------------------------------------------------------
// Paths & binary discovery
// ---------------------------------------------------------------------------

fn cef_data_dir() -> PathBuf {
    if crate::trial_isolation::is_trial_isolated() { return crate::trial_isolation::trial_root_dir().join("cef"); }
    #[cfg(windows)]
    { if let Some(local) = std::env::var_os("LOCALAPPDATA").filter(|v| !v.is_empty()) { let b = PathBuf::from(local); return crate::brand::resolve_existing_or_new_dir(b.join("atmamis"), b.join("herdr-pocket")); } }
    if let Some(home) = crate::home_dir() { return home.join(".local").join("share").join("herdr-pocket"); }
    std::env::temp_dir().join("herdr-pocket")
}

fn install_root_dir() -> PathBuf {
    cef_data_dir().join("plugins").join("cef-browser")
}

/// Version of the engine downloaded into the install directory (`None` when nothing is installed there).
fn installed_engine_version(root: &Path) -> Option<String> {
    if !is_executable_file(&binary_inside_root(root)) {
        return None;
    }
    let marked = fs::read_to_string(root.join(ENGINE_VERSION_MARKER))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    Some(marked.unwrap_or_else(|| UNMARKED_ENGINE_VERSION.to_string()))
}

/// True when dotted version `a` is older than `b` (missing parts count as 0).
fn version_older(a: &str, b: &str) -> bool {
    let parse = |v: &str| -> Vec<u64> {
        v.trim()
            .trim_start_matches('v')
            .split('.')
            .map(|p| p.parse::<u64>().unwrap_or(0))
            .collect()
    };
    let (pa, pb) = (parse(a), parse(b));
    for i in 0..pa.len().max(pb.len()) {
        let (x, y) = (
            pa.get(i).copied().unwrap_or(0),
            pb.get(i).copied().unwrap_or(0),
        );
        if x != y {
            return x < y;
        }
    }
    false
}

/// True when either the live running engine or the downloaded engine on disk is older than `required_version`.
fn status_needs_update(
    running_version: Option<&str>,
    downloaded_version: Option<&str>,
    required_version: &str,
) -> bool {
    let live_outdated = running_version
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|v| version_older(v, required_version));
    let disk_outdated = downloaded_version
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some_and(|v| version_older(v, required_version));
    live_outdated || disk_outdated
}

/// True when the currently installed (and, if running, live) engine already satisfies `target_version`.
fn installed_engine_satisfies_version(
    discovered_source: Option<&str>,
    downloaded_version: Option<&str>,
    running_version: Option<&str>,
    target_version: &str,
    explicit_version: bool,
) -> bool {
    let Some(src) = discovered_source else {
        return false;
    };
    let live_ok = match running_version.map(str::trim).filter(|s| !s.is_empty()) {
        Some(live) if explicit_version => live == target_version,
        Some(live) => !version_older(live, target_version),
        None => true,
    };
    if !live_ok {
        return false;
    }
    if src != "installed" {
        return !explicit_version;
    }
    match downloaded_version.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) if explicit_version => v == target_version,
        Some(v) => !version_older(v, target_version),
        None => false,
    }
}

fn bridge_file_path() -> Option<PathBuf> {
    crate::hostd_config_dir().map(|d| d.join(CEF_BRIDGE_FILENAME))
}

fn binary_inside_root(root: &Path) -> PathBuf {
    #[cfg(target_os = "macos")]
    {
        root.join("herdr-pocket-cef.app")
            .join("Contents")
            .join("MacOS")
            .join("herdr-pocket-cef")
    }
    #[cfg(windows)]
    {
        root.join("herdr-pocket-cef.exe")
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        root.join("herdr-pocket-cef")
    }
}

fn is_executable_file(path: &Path) -> bool {
    match fs::metadata(path) {
        Ok(m) if m.is_file() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                m.permissions().mode() & 0o111 != 0
            }
            #[cfg(not(unix))]
            {
                true
            }
        }
        _ => false,
    }
}

fn discover_binary() -> Option<(PathBuf, &'static str)> {
    if let Some(env_bin) = crate::brand::brand_env_os("CEF_BIN") {
        let p = PathBuf::from(env_bin);
        if is_executable_file(&p) {
            return Some((p, "dev"));
        }
    }

    let installed = binary_inside_root(&install_root_dir());
    if is_executable_file(&installed) {
        return Some((installed, "installed"));
    }

    let mut probe_roots: Vec<PathBuf> = Vec::new();
    #[cfg(debug_assertions)]
    {
        if let Some(repo_root) = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
        {
            probe_roots.push(repo_root.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        let mut cur = Some(cwd.as_path());
        for _ in 0..5 {
            if let Some(d) = cur {
                probe_roots.push(d.to_path_buf());
                cur = d.parent();
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..6 {
            if let Some(d) = cur {
                probe_roots.push(d.to_path_buf());
                cur = d.parent();
            }
        }
    }
    for root in probe_roots {
        let bundle_dir = root
            .join("plugins")
            .join("pocket")
            .join("ai-browser")
            .join("cef")
            .join("target")
            .join("bundle");
        let candidate = binary_inside_root(&bundle_dir);
        if is_executable_file(&candidate) {
            return Some((candidate, "dev"));
        }
    }
    None
}

fn read_bridge() -> Option<CefBridgeFile> {
    let path = bridge_file_path()?;
    let raw = fs::read_to_string(path).ok()?;
    let parsed: CefBridgeFile = serde_json::from_str(&raw).ok()?;
    if parsed.control_port == 0 || parsed.token.trim().is_empty() {
        return None;
    }
    Some(parsed)
}

fn read_bridge_cached() -> Option<CefBridgeFile> {
    if let Ok(g) = cached_bridge_slot().lock() {
        if let Some((at, ref b)) = *g {
            if at.elapsed() < Duration::from_secs(5) {
                return Some(b.clone());
            }
        }
    }
    let fresh = read_bridge()?;
    if let Ok(mut g) = cached_bridge_slot().lock() {
        *g = Some((Instant::now(), fresh.clone()));
    }
    Some(fresh)
}

async fn fetch_health(bridge: &CefBridgeFile) -> Option<CefHealthPayload> {
    let client = loopback_client().ok()?;
    let resp = client
        .get(format!(
            "http://127.0.0.1:{}/v1/health",
            bridge.control_port
        ))
        .bearer_auth(&bridge.token)
        .timeout(Duration::from_millis(1500))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let payload: CefHealthPayload = resp.json().await.ok()?;
    payload.ok.then_some(payload)
}

async fn current_status_inner() -> CefRuntimeInstallStatus {
    let install_dir = install_root_dir().display().to_string();
    let discovered = discover_binary();
    let bridge = read_bridge();
    let health = match bridge.as_ref() {
        Some(b) => fetch_health(b).await,
        None => None,
    };
    let progress = install_progress_slot()
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let (installed, source, binary_path) = match discovered {
        Some((p, src)) => (true, src, Some(p.display().to_string())),
        None => (false, "none", None),
    };
    let downloaded_version = (source == "installed")
        .then(|| installed_engine_version(&install_root_dir()))
        .flatten();

    CefRuntimeInstallStatus {
        installed,
        running: health.is_some(),
        source,
        install_dir,
        binary_path,
        engine_version: health
            .as_ref()
            .map(|h| h.version.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| downloaded_version.clone())
            .or_else(|| installed.then(|| CEF_ENGINE_VERSION.to_string())),
        cef_version: health
            .as_ref()
            .map(|h| h.cef_version.clone())
            .filter(|s| !s.is_empty()),
        chromium_version: health
            .as_ref()
            .map(|h| h.chromium_version.clone())
            .filter(|s| !s.is_empty()),
        cdp_port: health.as_ref().map(|h| h.cdp_port).filter(|&p| p > 0),
        cdp_ws_url: health
            .as_ref()
            .map(|h| h.cdp_ws_url.clone())
            .filter(|s| !s.is_empty()),
        downloading: progress.downloading,
        progress: progress.progress,
        stage: progress.stage,
        error: progress.error,
        native_surface_supported: cfg!(target_os = "macos"),
        proprietary_codecs: health.as_ref().is_some_and(|h| h.proprietary_codecs),
        max_frame_rate: browser::cached_display_refresh_rate_hz(),
        required_engine_version: CEF_ENGINE_VERSION,
        needs_update: status_needs_update(health.as_ref().map(|h| h.version.as_str()), downloaded_version.as_deref(), CEF_ENGINE_VERSION),
    }
}

/// Builds CLI launch arguments for the standalone CEF 158 AI Browser engine.
/// Enforces `--mute-audio` by default so background AI browser operations stay silent
/// unless the user explicitly sets `ATMAMIS_BROWSER_UNMUTE=1` (or legacy `HERDR_POCKET_BROWSER_UNMUTE=1`).
pub fn build_cef_engine_launch_args(
    cfg_dir: &Path,
    data_dir: &Path,
    bridge_path: &Path,
    profile_dir: &Path,
    shm_dir: &Path,
    parent_pid: u32,
    unmute_env: Option<&str>,
) -> Vec<String> {
    let mut args = vec![
        "--config-dir".to_string(),
        cfg_dir.to_string_lossy().into_owned(),
        "--data-dir".to_string(),
        data_dir.to_string_lossy().into_owned(),
        "--bridge-file".to_string(),
        bridge_path.to_string_lossy().into_owned(),
        "--profile-dir".to_string(),
        profile_dir.to_string_lossy().into_owned(),
        "--shm-dir".to_string(),
        shm_dir.to_string_lossy().into_owned(),
        "--parent-pid".to_string(),
        parent_pid.to_string(),
    ];
    if unmute_env.map(str::trim) != Some("1") {
        args.push("--mute-audio".to_string());
    }
    args
}

async fn ensure_running_bridge() -> Result<CefBridgeFile, String> {
    if let Some(b) = read_bridge_cached() {
        if fetch_health(&b).await.is_some() {
            reset_spawn_backoff();
            return Ok(b);
        }
        invalidate_bridge_cache();
    }

    // Serialize engine startup so concurrent tab/status calls never spawn two CEF processes.
    let _guard = start_lock().lock().await;
    if let Some(b) = read_bridge() {
        if fetch_health(&b).await.is_some() {
            reset_spawn_backoff();
            if let Ok(mut g) = cached_bridge_slot().lock() {
                *g = Some((Instant::now(), b.clone()));
            }
            return Ok(b);
        }
    }

    // Enforce exponential crash-loop backoff before spawning a new CEF process.
    check_spawn_backoff()?;

    let (bin, src) = discover_binary()
        .ok_or_else(|| "CEF 158 浏览器内核尚未安装，请先在插件市场下载内核".to_string())?;
    let cfg_dir = crate::hostd_config_dir()
        .ok_or_else(|| "无法定位本机 Atmamis 配置目录".to_string())?;
    let data_dir = cef_data_dir();
    let profile_dir = data_dir.join("cef-profile");
    let shm_dir = data_dir.join("cef-shm");
    let bridge_path = cfg_dir.join(CEF_BRIDGE_FILENAME);
    let _ = fs::create_dir_all(&cfg_dir);
    let _ = fs::create_dir_all(&profile_dir);
    let _ = fs::create_dir_all(&shm_dir);

    let log_file = File::create(data_dir.join("cef-engine.log")).ok();
    let unmute_env = crate::brand::brand_env("BROWSER_UNMUTE");
    let launch_args = build_cef_engine_launch_args(
        &cfg_dir,
        &data_dir,
        &bridge_path,
        &profile_dir,
        &shm_dir,
        std::process::id(),
        unmute_env.as_deref(),
    );
    let mut cmd = Command::new(&bin);
    cmd.args(&launch_args).stdin(Stdio::null());
    if let Some(f) = log_file {
        let err_f = f.try_clone().ok();
        cmd.stdout(Stdio::from(f));
        if let Some(ef) = err_f {
            cmd.stderr(Stdio::from(ef));
        } else {
            cmd.stderr(Stdio::null());
        }
    } else {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let msg = format!("启动 CEF 158 内核失败：{e}");
            record_spawn_failure(msg.clone());
            return Err(msg);
        }
    };
    let pid = child.id();
    SPAWNED_PID.store(pid, Ordering::SeqCst);
    logging::info(
        "cef",
        "spawned standalone CEF 158 engine",
        json!({ "pid": pid, "source": src }),
    );

    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(160)).await;
        if let Some(b) = read_bridge() {
            if fetch_health(&b).await.is_some() {
                store_spawned_child(child);
                reset_spawn_backoff();
                if let Ok(mut g) = cached_bridge_slot().lock() {
                    *g = Some((Instant::now(), b.clone()));
                }
                return Ok(b);
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            let _ = SPAWNED_PID.compare_exchange(pid, 0, Ordering::SeqCst, Ordering::SeqCst);
            let msg = format!("CEF 158 内核启动后立即退出（{status}），请检查 cef-engine.log");
            record_spawn_failure(msg.clone());
            return Err(msg);
        }
    }
    // Terminate and reap timed-out child process so it does not stay behind as an orphan.
    let _ = child.kill();
    let _ = child.wait();
    if SPAWNED_PID
        .compare_exchange(pid, 0, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
    {
        #[cfg(unix)]
        unsafe {
            let _ = libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }
    }
    let msg = "CEF 158 内核启动超时（15 秒内未就绪），请检查 cef-engine.log".to_string();
    record_spawn_failure(msg.clone());
    Err(msg)
}

// ---------------------------------------------------------------------------
// On-demand CEF runtime downloader & extractor (fail-closed SHA-256)
// ---------------------------------------------------------------------------

fn platform_asset_suffix() -> Result<(&'static str, &'static str), String> {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    return Ok(("macos-arm64", "tar.gz"));
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    return Ok(("macos-x64", "tar.gz"));
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    return Ok(("windows-x64", "zip"));
    #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
    return Ok(("linux-x64", "tar.gz"));
    #[allow(unreachable_code)]
    Err(format!(
        "当前平台 {}-{} 暂未提供预编译 CEF 内核包",
        std::env::consts::OS,
        std::env::consts::ARCH
    ))
}

fn mirror_urls(tag: &str, filename: &str) -> Vec<String> {
    let [base, _] = official_urls(tag, filename);
    vec![
        format!("https://ghfast.top/{base}"),
        format!("https://gh-proxy.com/{base}"),
        format!("https://cdn.gh-proxy.com/{base}"),
        base,
    ]
}

fn emit_progress(
    app: &AppHandle,
    downloading: bool,
    progress: f32,
    stage: Option<&str>,
    error: Option<&str>,
) {
    if let Ok(mut guard) = install_progress_slot().lock() {
        guard.downloading = downloading;
        guard.progress = progress;
        guard.stage = stage.map(ToString::to_string);
        guard.error = error.map(ToString::to_string);
    }
    let _ = app.emit(
        EVENT_CEF_PROGRESS,
        CefProgressEvent {
            downloading,
            progress,
            stage: stage.map(ToString::to_string),
            error: error.map(ToString::to_string),
        },
    );
}

fn parse_sha256_for_asset(sums_text: &str, asset_name: &str) -> Option<String> {
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let hash = parts.next()?;
        let name = parts.next()?.trim_start_matches('*');
        if name == asset_name && hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

/// Fetches expected SHA-256 strictly from the official GitHub Release `SHA256SUMS`
/// (never trusting third-party archive mirrors for integrity verification).
async fn fetch_official_sha256(tag: &str, asset_name: &str) -> Result<String, String> {
    let client = download_client()?;
    let [old, new] = official_urls(tag, "SHA256SUMS");
    let fetch = |url: String| client.get(url).timeout(Duration::from_secs(12)).send();
    // A missing path can be a rename. Never retry an invalid checksum on another source.
    let resp = match fetch(old).await {
        Ok(r) if matches!(r.status().as_u16(), 404 | 410) => fetch(new).await,
        primary => primary,
    }
    .map_err(|e| format!("无法从官方 GitHub Release 获取 SHA256SUMS 校验文件：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "官方 Release {tag} 尚未发布 SHA256SUMS（HTTP {}）",
            resp.status().as_u16()
        ));
    }
    let txt = resp
        .text()
        .await
        .map_err(|e| format!("读取 SHA256SUMS 失败：{e}"))?;
    parse_sha256_for_asset(&txt, asset_name)
        .ok_or_else(|| format!("SHA256SUMS 中未包含 {asset_name} 的校验值，已拒绝安装"))
}

async fn download_archive_with_mirrors(
    app: &AppHandle,
    tag: &str,
    asset_name: &str,
    dest: &Path,
    epoch: u64,
) -> Result<String, String> {
    let client = download_client()?;
    let mut last_err = "所有下载源均不可达".to_string();

    let [_, renamed] = official_urls(tag, asset_name);
    for url in mirror_urls(tag, asset_name).into_iter().chain([renamed]) {
        if INSTALL_EPOCH.load(Ordering::SeqCst) != epoch {
            return Err("已取消下载".into());
        }
        emit_progress(app, true, 0.02, Some("连接下载源"), None);
        let resp = match client
            .get(&url)
            .timeout(Duration::from_secs(300))
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            Ok(r) => {
                last_err = format!("下载源返回 HTTP {}", r.status().as_u16());
                continue;
            }
            Err(e) => {
                last_err = format!("下载源连接失败：{e}");
                continue;
            }
        };
        let total = resp.content_length().unwrap_or(0);
        if total > MAX_ARCHIVE_BYTES {
            last_err = "内核包体积异常，已中止下载".into();
            continue;
        }
        let file = File::create(dest).map_err(|e| format!("无法创建临时文件：{e}"))?;
        let mut writer = BufWriter::new(file);
        let mut hasher = Sha256::new();
        let mut received: u64 = 0;
        let mut last_emit = Instant::now();
        let mut stream_ok = true;

        let mut resp = resp;
        loop {
            if INSTALL_EPOCH.load(Ordering::SeqCst) != epoch {
                let _ = fs::remove_file(dest);
                return Err("已取消下载".into());
            }
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    received += chunk.len() as u64;
                    if received > MAX_ARCHIVE_BYTES {
                        last_err = "内核包超过大小上限".into();
                        stream_ok = false;
                        break;
                    }
                    if let Err(e) = writer.write_all(&chunk) {
                        last_err = format!("写入临时文件失败：{e}");
                        stream_ok = false;
                        break;
                    }
                    hasher.update(&chunk);
                    if last_emit.elapsed() >= Duration::from_millis(120) {
                        let frac = if total > 0 {
                            0.05 + 0.80 * (received as f32 / total as f32).clamp(0.0, 1.0)
                        } else {
                            0.35
                        };
                        emit_progress(app, true, frac, Some("下载 CEF 158 内核"), None);
                        last_emit = Instant::now();
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    last_err = format!("下载中断：{e}");
                    stream_ok = false;
                    break;
                }
            }
        }
        if !stream_ok {
            let _ = fs::remove_file(dest);
            continue;
        }
        if let Err(e) = writer.flush() {
            let _ = fs::remove_file(dest);
            last_err = format!("刷新缓存失败：{e}");
            continue;
        }
        let digest = hasher
            .finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        return Ok(digest);
    }

    Err(last_err)
}

fn extract_archive(archive: &Path, stage_dir: &Path, ext: &str) -> Result<(), String> {
    let _ = fs::remove_dir_all(stage_dir);
    fs::create_dir_all(stage_dir).map_err(|e| format!("无法创建解压目录：{e}"))?;

    #[cfg(unix)]
    {
        let _ = ext;
        let status = Command::new("tar")
            .arg("-xzf")
            .arg(archive)
            .arg("-C")
            .arg(stage_dir)
            .status()
            .map_err(|e| format!("无法执行 tar 解压：{e}"))?;
        if !status.success() {
            return Err("解压 CEF 内核压缩包失败".into());
        }
    }
    #[cfg(windows)]
    {
        let status = if ext == "zip" {
            Command::new("powershell")
                .args([
                    "-NoProfile",
                    "-Command",
                    &format!(
                        "Expand-Archive -Force -LiteralPath '{}' -DestinationPath '{}'",
                        archive.display().to_string().replace('\'', "''"),
                        stage_dir.display().to_string().replace('\'', "''"),
                    ),
                ])
                .status()
                .map_err(|e| format!("无法调用 PowerShell 解压：{e}"))?
        } else {
            Command::new("tar")
                .arg("-xzf")
                .arg(archive)
                .arg("-C")
                .arg(stage_dir)
                .status()
                .map_err(|e| format!("无法调用 tar 解压：{e}"))?
        };
        if !status.success() {
            return Err("解压 CEF 内核压缩包失败".into());
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Authenticated control proxy helpers
// ---------------------------------------------------------------------------

async fn cef_post_json<T: for<'de> Deserialize<'de>>(
    path: &str,
    body: &Value,
) -> Result<T, String> {
    let bridge = ensure_running_bridge().await?;
    let client = loopback_client()?;
    let resp = client
        .post(format!("http://127.0.0.1:{}{path}", bridge.control_port))
        .bearer_auth(&bridge.token)
        .json(body)
        .send()
        .await
        .map_err(|e| {
            invalidate_bridge_cache();
            format!("CEF 控制通道请求失败：{e}")
        })?;
    let status = resp.status();
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 CEF 响应失败：{e}"))?;
    if !status.is_success() {
        let msg = val
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("CEF 内核返回错误");
        return Err(msg.to_string());
    }
    serde_json::from_value(val).map_err(|e| format!("解码 CEF 数据失败：{e}"))
}

async fn cef_get_json<T: for<'de> Deserialize<'de>>(path: &str) -> Result<T, String> {
    let bridge = ensure_running_bridge().await?;
    let client = loopback_client()?;
    let resp = client
        .get(format!("http://127.0.0.1:{}{path}", bridge.control_port))
        .bearer_auth(&bridge.token)
        .send()
        .await
        .map_err(|e| {
            invalidate_bridge_cache();
            format!("CEF 控制通道请求失败：{e}")
        })?;
    let status = resp.status();
    let val: Value = resp
        .json()
        .await
        .map_err(|e| format!("解析 CEF 响应失败：{e}"))?;
    if !status.is_success() {
        let msg = val
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("CEF 内核返回错误");
        return Err(msg.to_string());
    }
    serde_json::from_value(val).map_err(|e| format!("解码 CEF 数据失败：{e}"))
}

// ---------------------------------------------------------------------------
// macOS Native Retina 2x Surface Presenter + Full IME & Edit Shortcuts
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
mod mac_surface {
    use super::{invalidate_bridge_cache, read_bridge_cached, CEF_SHM_HEADER_BYTES, CEF_SHM_MAGIC};
    use crate::browser::Rect;
    use core_graphics::base::{
        kCGBitmapByteOrder32Little, kCGImageAlphaPremultipliedFirst, kCGRenderingIntentDefault,
    };
    use core_graphics::color_space::CGColorSpace;
    use core_graphics::data_provider::CGDataProvider;
    use core_graphics::image::{CGImage, CGImageRef};
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Sel};
    use objc2::{define_class, msg_send, sel, DeclaredClass, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSCursor, NSEvent, NSEventModifierFlags, NSMenu, NSMenuItem, NSOpenPanel, NSSavePanel, NSTextInputClient, NSTrackingArea,
        NSTrackingAreaOptions, NSView, NSWindow,
    };
    use objc2_foundation::{
        NSArray, NSAttributedString, NSAttributedStringKey, NSNotFound, NSPoint, NSRange,
        NSRangePointer, NSRect, NSSize, NSString, NSUInteger, NSURL,
    };
    use serde_json::{json, Value};
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;
    use std::fs::OpenOptions;
    use std::os::fd::AsRawFd;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{fence, AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex, OnceLock};
    use std::time::Duration;
    use tauri::{AppHandle, Emitter, Manager};

    struct SendCgImage(CGImage);
    unsafe impl Send for SendCgImage {}

    /// Read-only `mmap` view of CEF's double-buffered BGRA surface with automatic
    /// re-mapping whenever CEF grows `slot_capacity` (`generation` bump).
    struct ShmReader {
        path: PathBuf,
        ptr: *const u8,
        len: usize,
        mapped_generation: u32,
    }
    unsafe impl Send for ShmReader {}
    unsafe impl Sync for ShmReader {}

    impl ShmReader {
        fn open(path: PathBuf) -> Result<Self, String> {
            let mut reader = Self {
                path,
                ptr: std::ptr::null(),
                len: 0,
                mapped_generation: 0,
            };
            reader.remap()?;
            Ok(reader)
        }

        fn unmap(&mut self) {
            if !self.ptr.is_null() && self.len > 0 {
                unsafe {
                    libc::munmap(self.ptr as *mut libc::c_void, self.len);
                }
                self.ptr = std::ptr::null();
                self.len = 0;
            }
        }

        fn remap(&mut self) -> Result<(), String> {
            self.unmap();
            let file = OpenOptions::new()
                .read(true)
                .open(&self.path)
                .map_err(|e| format!("无法打开 CEF 共享显存文件：{e}"))?;
            let len = file
                .metadata()
                .map_err(|e| format!("无法读取 SHM 大小：{e}"))?
                .len() as usize;
            if len < CEF_SHM_HEADER_BYTES {
                return Err("CEF SHM 文件长度无效".into());
            }
            let ptr = unsafe {
                libc::mmap(
                    std::ptr::null_mut(),
                    len,
                    libc::PROT_READ,
                    libc::MAP_SHARED,
                    file.as_raw_fd(),
                    0,
                )
            };
            if ptr == libc::MAP_FAILED {
                return Err("mmap CEF 共享显存失败".into());
            }
            self.ptr = ptr as *const u8;
            self.len = len;
            self.mapped_generation = self.header_u32(40);
            Ok(())
        }

        #[inline]
        fn header_u32(&self, byte_off: usize) -> u32 {
            unsafe { (*(self.ptr.add(byte_off) as *const AtomicU32)).load(Ordering::Acquire) }
        }

        #[inline]
        fn header_u64(&self, byte_off: usize) -> u64 {
            unsafe { (*(self.ptr.add(byte_off) as *const AtomicU64)).load(Ordering::Acquire) }
        }

        fn seq(&self) -> u64 {
            if self.ptr.is_null() || self.header_u32(0) != CEF_SHM_MAGIC {
                return 0;
            }
            self.header_u64(8)
        }

        /// `(ui_seq, cursor)` from header bytes `44..52` (both `0` on engines that predate them).
        fn ui_header(&self) -> Option<(u32, u32)> {
            if self.ptr.is_null() || self.header_u32(0) != CEF_SHM_MAGIC {
                return None;
            }
            Some((self.header_u32(44), self.header_u32(48)))
        }

        /// Reads the latest complete frame as a `CGImage` if `seq > last_seq`.
        /// Automatically re-maps if CEF grew the SHM file (`generation` or `slot_capacity`),
        /// and uses an Acquire fence + seqlock validation to guarantee tear-free reads on ARM64.
        fn read_next_image(&mut self, last_seq: u64) -> Option<(u64, f64, SendCgImage)> {
            if self.ptr.is_null() || self.header_u32(0) != CEF_SHM_MAGIC {
                return None;
            }
            for _attempt in 0..3 {
                let gen = self.header_u32(40);
                let slot_cap_peek = self.header_u32(36) as usize;
                let required_total =
                    CEF_SHM_HEADER_BYTES.saturating_add(slot_cap_peek.saturating_mul(2));
                if (gen != 0 && gen != self.mapped_generation) || required_total > self.len {
                    if self.remap().is_err() {
                        return None;
                    }
                }

                let seq_before = self.header_u64(8);
                if seq_before == 0 || seq_before == last_seq {
                    return None;
                }
                let active_slot = (self.header_u32(16) as usize) & 1;
                let width = self.header_u32(20) as usize;
                let height = self.header_u32(24) as usize;
                let dpr_x100 = self.header_u32(28).max(100);
                let stride = self.header_u32(32) as usize;
                let slot_cap = self.header_u32(36) as usize;
                if width == 0 || height == 0 || stride < width * 4 {
                    return None;
                }
                let byte_len = stride.checked_mul(height)?;
                let slot_off =
                    CEF_SHM_HEADER_BYTES.checked_add(active_slot.checked_mul(slot_cap)?)?;
                let end = slot_off.checked_add(byte_len)?;
                if end > self.len {
                    if self.remap().is_err() {
                        return None;
                    }
                    continue;
                }
                // Skip redundant zero-initialization of 12-48 MB frame buffer before immediate copy.
                let mut pixels: Vec<u8> = Vec::with_capacity(byte_len);
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        self.ptr.add(slot_off),
                        pixels.as_mut_ptr(),
                        byte_len,
                    );
                    pixels.set_len(byte_len);
                }
                // Acquire fence prevents ARM64 reordering of the pixel loads past `seq_after`.
                fence(Ordering::Acquire);
                let seq_after = self.header_u64(8);
                if seq_after != seq_before {
                    continue;
                }
                let cs = CGColorSpace::create_device_rgb();
                let provider = CGDataProvider::from_buffer(Arc::new(pixels));
                let cg = CGImage::new(
                    width,
                    height,
                    8,
                    32,
                    stride,
                    &cs,
                    kCGImageAlphaPremultipliedFirst | kCGBitmapByteOrder32Little,
                    &provider,
                    false,
                    kCGRenderingIntentDefault,
                );
                let dpr = (dpr_x100 as f64) / 100.0;
                return Some((seq_before, dpr, SendCgImage(cg)));
            }
            None
        }
    }

    #[cfg(test)]
    pub(super) struct TestShmHandle(ShmReader);

    #[cfg(test)]
    pub(super) fn test_open_shm(path: PathBuf) -> Result<TestShmHandle, String> {
        ShmReader::open(path).map(TestShmHandle)
    }

    #[cfg(test)]
    impl TestShmHandle {
        pub(super) fn test_read(&mut self, last_seq: u64) -> Option<(u64, usize, usize)> {
            let (seq, _dpr, img) = self.0.read_next_image(last_seq)?;
            Some((seq, img.0.width(), img.0.height()))
        }
    }

    impl Drop for ShmReader {
        fn drop(&mut self) {
            self.unmap();
        }
    }

    // -----------------------------------------------------------------------
    // Async non-blocking input forwarder with bridge cache & mouseMove coalescing
    // -----------------------------------------------------------------------

    fn input_tx() -> &'static tokio::sync::mpsc::UnboundedSender<(String, Value)> {
        static TX: OnceLock<tokio::sync::mpsc::UnboundedSender<(String, Value)>> = OnceLock::new();
        TX.get_or_init(|| {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, Value)>();
            tauri::async_runtime::spawn(async move {
                let Ok(client) = reqwest::Client::builder()
                    .no_proxy()
                    .tcp_nodelay(true)
                    .timeout(Duration::from_secs(2))
                    .build()
                else {
                    return;
                };
                while let Some((mut tab_id, mut payload)) = rx.recv().await {
                    // Coalesce back-to-back non-leave `mouseMove` events for the same tab
                    // so high-Hz trackpad movement never queues stale pointer backlog.
                    if payload.get("type").and_then(Value::as_str) == Some("mouseMove")
                        && payload.get("leave").and_then(Value::as_bool) != Some(true)
                    {
                        while let Ok((next_tab, next_payload)) = rx.try_recv() {
                            if next_tab == tab_id
                                && next_payload.get("type").and_then(Value::as_str)
                                    == Some("mouseMove")
                                && next_payload.get("leave").and_then(Value::as_bool) != Some(true)
                            {
                                payload = next_payload;
                            } else {
                                // Flush coalesced move first, then deliver `next_payload`.
                                post_input(&client, &tab_id, &payload).await;
                                tab_id = next_tab;
                                payload = next_payload;
                                if payload.get("type").and_then(Value::as_str) != Some("mouseMove")
                                {
                                    break;
                                }
                            }
                        }
                    }
                    post_input(&client, &tab_id, &payload).await;
                }
            });
            tx
        })
    }

    async fn post_input(client: &reqwest::Client, tab_id: &str, payload: &Value) {
        let Ok(tab_id) = super::validate_cef_tab_id(tab_id) else {
            return;
        };
        let Some(bridge) = read_bridge_cached() else {
            return;
        };
        let url = format!(
            "http://127.0.0.1:{}/v1/tabs/{}/input",
            bridge.control_port, tab_id
        );
        if client
            .post(url)
            .bearer_auth(&bridge.token)
            .json(payload)
            .send()
            .await
            .is_err()
        {
            invalidate_bridge_cache();
        }
    }

    fn cef_modifiers(flags: NSEventModifierFlags) -> u32 {
        let mut m = 0u32;
        if flags.contains(NSEventModifierFlags::Shift) {
            m |= 1 << 1;
        }
        if flags.contains(NSEventModifierFlags::Control) {
            m |= 1 << 2;
        }
        if flags.contains(NSEventModifierFlags::Option) {
            m |= 1 << 3;
        }
        if flags.contains(NSEventModifierFlags::Command) {
            m |= 1 << 7;
        }
        m
    }

    fn mac_keycode_to_vk(kc: u16, unmodified: Option<&str>) -> i32 {
        match kc {
            36 | 76 => 0x0D, // Return / Numpad Enter
            48 => 0x09,      // Tab
            49 => 0x20,      // Space
            51 => 0x08,      // Backspace
            53 => 0x1B,      // Escape
            117 => 0x2E,     // Forward Delete
            115 => 0x24,     // Home
            119 => 0x23,     // End
            116 => 0x21,     // PageUp
            121 => 0x22,     // PageDown
            123 => 0x25,     // Left
            124 => 0x27,     // Right
            125 => 0x28,     // Down
            126 => 0x26,     // Up
            122 => 0x70,     // F1
            120 => 0x71,     // F2
            99 => 0x72,      // F3
            118 => 0x73,     // F4
            96 => 0x74,      // F5
            97 => 0x75,      // F6
            98 => 0x76,      // F7
            100 => 0x77,     // F8
            101 => 0x78,     // F9
            109 => 0x79,     // F10
            103 => 0x7A,     // F11
            111 => 0x7B,     // F12
            _ => {
                if let Some(ch) = unmodified.and_then(|s| s.chars().next()) {
                    let up = ch.to_ascii_uppercase();
                    if up.is_ascii_alphanumeric() {
                        return up as i32;
                    }
                    return match ch {
                        '-' | '_' => 0xBD,
                        '=' | '+' => 0xBB,
                        '[' | '{' => 0xDB,
                        ']' | '}' => 0xDD,
                        '\\' | '|' => 0xDC,
                        ';' | ':' => 0xBA,
                        '\'' | '"' => 0xDE,
                        ',' | '<' => 0xBC,
                        '.' | '>' => 0xBE,
                        '/' | '?' => 0xBF,
                        '`' | '~' => 0xC0,
                        _ => 0,
                    };
                }
                0
            }
        }
    }

    fn extract_any_nsstring(obj: &AnyObject) -> String {
        if let Some(s) = obj.downcast_ref::<NSString>() {
            return s.to_string();
        }
        if let Some(attr) = obj.downcast_ref::<NSAttributedString>() {
            return attr.string().to_string();
        }
        String::new()
    }

    // -----------------------------------------------------------------------
    // PocketCefSurfaceView (NSView + NSTextInputClient + Responder Edit Actions)
    // -----------------------------------------------------------------------

    /// The context menu the page asked for, kept until an item is picked or the menu closes.
    struct MenuCtx {
        prompt_id: u64,
        x: f64,
        y: f64,
        link_url: String,
        src_url: String,
    }

    /// Tags of the items the host adds to the page's context menu (Chromium's ids are positive).
    const TAG_COPY_LINK: isize = -1;
    const TAG_COPY_IMAGE: isize = -2;
    const TAG_INSPECT: isize = -3;

    #[derive(Default)]
    struct SurfaceViewIvars {
        tab_id: RefCell<String>,
        marked_text: RefCell<String>,
        last_click_pt: Cell<(f64, f64)>,
        current_key: Cell<Option<(i32, u16, u32)>>,
        ime_handled: Cell<bool>,
        /// `CefCursorKind` the page wants (0 = not set yet).
        cursor_kind: Cell<u32>,
        /// Caret bounds of the focused field in view points, reported by CEF.
        ime_rect: Cell<Option<(f64, f64, f64, f64)>>,
        menu_ctx: RefCell<Option<MenuCtx>>,
    }

    define_class!(
        #[unsafe(super(NSView))]
        #[thread_kind = MainThreadOnly]
        #[ivars = SurfaceViewIvars]
        struct PocketCefSurfaceView;

        impl PocketCefSurfaceView {
            #[unsafe(method(isFlipped))]
            fn __is_flipped(&self) -> bool {
                true
            }

            #[unsafe(method(acceptsFirstResponder))]
            fn __accepts_first_responder(&self) -> bool {
                true
            }

            #[unsafe(method(mouseDown:))]
            fn __mouse_down(&self, event: &NSEvent) {
                let pt = self.local_point_f64(event);
                self.ivars().last_click_pt.set(pt);
                self.claim_focus();
                self.dispatch_mouse_click(event, "left", false);
            }

            #[unsafe(method(mouseUp:))]
            fn __mouse_up(&self, event: &NSEvent) {
                self.dispatch_mouse_click(event, "left", true);
            }

            #[unsafe(method(rightMouseDown:))]
            fn __right_mouse_down(&self, event: &NSEvent) {
                self.claim_focus();
                self.dispatch_mouse_click(event, "right", false);
            }

            #[unsafe(method(rightMouseUp:))]
            fn __right_mouse_up(&self, event: &NSEvent) {
                self.dispatch_mouse_click(event, "right", true);
            }

            #[unsafe(method(otherMouseDown:))]
            fn __other_mouse_down(&self, event: &NSEvent) {
                self.claim_focus();
                self.dispatch_mouse_click(event, "middle", false);
            }

            #[unsafe(method(otherMouseUp:))]
            fn __other_mouse_up(&self, event: &NSEvent) {
                self.dispatch_mouse_click(event, "middle", true);
            }

            #[unsafe(method(mouseMoved:))]
            fn __mouse_moved(&self, event: &NSEvent) {
                self.dispatch_mouse_move(event, 0, false);
                // The webview underneath also tracks this area; re-assert the page's cursor.
                let kind = self.ivars().cursor_kind.get();
                if kind != 0 {
                    ns_cursor(kind).set();
                }
            }

            #[unsafe(method(cursorUpdate:))]
            fn __cursor_update(&self, _event: &NSEvent) {
                ns_cursor(self.ivars().cursor_kind.get()).set();
            }

            #[unsafe(method(pocketMenuPick:))]
            fn __menu_pick(&self, sender: Option<&AnyObject>) {
                let tag = sender
                    .and_then(|s| s.downcast_ref::<NSMenuItem>())
                    .map(|item| item.tag());
                self.finish_menu(tag);
            }

            #[unsafe(method(mouseExited:))]
            fn __mouse_exited(&self, event: &NSEvent) {
                self.dispatch_mouse_move(event, 0, true);
            }

            #[unsafe(method(mouseDragged:))]
            fn __mouse_dragged(&self, event: &NSEvent) {
                self.dispatch_mouse_move(event, 1 << 4, false);
            }

            #[unsafe(method(rightMouseDragged:))]
            fn __right_mouse_dragged(&self, event: &NSEvent) {
                self.dispatch_mouse_move(event, 1 << 6, false);
            }

            #[unsafe(method(scrollWheel:))]
            fn __scroll_wheel(&self, event: &NSEvent) {
                let pt = self.local_point(event);
                let scale = if event.hasPreciseScrollingDeltas() { 1.0 } else { 40.0 };
                let dx = (event.scrollingDeltaX() * scale).round() as i32;
                let dy = (event.scrollingDeltaY() * scale).round() as i32;
                let mods = cef_modifiers(event.modifierFlags());
                self.send_input(json!({
                    "type": "mouseWheel",
                    "x": pt.0,
                    "y": pt.1,
                    "deltaX": dx,
                    "deltaY": dy,
                    "modifiers": mods,
                }));
            }

            // Native macOS Edit menu & shortcut responder actions (Cmd+C/V/X/A/Z)
            #[unsafe(method(copy:))]
            fn __copy(&self, _sender: Option<&AnyObject>) {
                self.send_edit_command("copy");
            }

            #[unsafe(method(paste:))]
            fn __paste(&self, _sender: Option<&AnyObject>) {
                self.send_edit_command("paste");
            }

            #[unsafe(method(cut:))]
            fn __cut(&self, _sender: Option<&AnyObject>) {
                self.send_edit_command("cut");
            }

            #[unsafe(method(selectAll:))]
            fn __select_all(&self, _sender: Option<&AnyObject>) {
                self.send_edit_command("selectAll");
            }

            #[unsafe(method(undo:))]
            fn __undo(&self, _sender: Option<&AnyObject>) {
                self.send_edit_command("undo");
            }

            #[unsafe(method(redo:))]
            fn __redo(&self, _sender: Option<&AnyObject>) {
                self.send_edit_command("redo");
            }

            #[unsafe(method(keyDown:))]
            fn __key_down(&self, event: &NSEvent) {
                let flags = event.modifierFlags();
                let kc = event.keyCode();
                let mods = cef_modifiers(flags);
                let unmod = event.charactersIgnoringModifiers().map(|s| s.to_string());

                // Route macOS Command edit shortcuts directly to CEF Frame edit commands.
                if flags.contains(NSEventModifierFlags::Command)
                    && !flags.contains(NSEventModifierFlags::Control)
                {
                    if let Some(ch) = unmod.as_deref().and_then(|s| s.chars().next()) {
                        let cmd = match ch.to_ascii_lowercase() {
                            'c' => Some("copy"),
                            'v' => Some("paste"),
                            'x' => Some("cut"),
                            'a' => Some("selectAll"),
                            'z' if flags.contains(NSEventModifierFlags::Shift) => Some("redo"),
                            'z' => Some("undo"),
                            _ => None,
                        };
                        if let Some(c) = cmd {
                            self.send_edit_command(c);
                            return;
                        }
                    }
                }

                let vk = mac_keycode_to_vk(kc, unmod.as_deref());
                self.ivars().current_key.set(Some((vk, kc, mods)));
                self.ivars().ime_handled.set(false);

                // Route through macOS Input Method Kit so Chinese Pinyin / CJK IME works natively.
                let arr = NSArray::from_slice(&[event]);
                self.interpretKeyEvents(&arr);

                if !self.ivars().ime_handled.get() {
                    let chars = event.characters().map(|s| s.to_string());
                    self.send_key_event("down", vk, kc, chars.as_deref(), unmod.as_deref(), mods);
                }
                self.ivars().current_key.set(None);
            }

            #[unsafe(method(keyUp:))]
            fn __key_up(&self, event: &NSEvent) {
                if !self.ivars().marked_text.borrow().is_empty() {
                    return;
                }
                let kc = event.keyCode();
                let mods = cef_modifiers(event.modifierFlags());
                let chars = event.characters().map(|s| s.to_string());
                let unmod = event.charactersIgnoringModifiers().map(|s| s.to_string());
                let vk = mac_keycode_to_vk(kc, unmod.as_deref());
                self.send_key_event("up", vk, kc, chars.as_deref(), unmod.as_deref(), mods);
            }
        }

        unsafe impl NSTextInputClient for PocketCefSurfaceView {
            #[unsafe(method(insertText:replacementRange:))]
            unsafe fn __insert_text(&self, string: &AnyObject, _replacement_range: NSRange) {
                self.ivars().ime_handled.set(true);
                let text = extract_any_nsstring(string);
                let had_marked = {
                    let mut m = self.ivars().marked_text.borrow_mut();
                    let was = !m.is_empty();
                    m.clear();
                    was
                };
                if text.is_empty() {
                    return;
                }
                // Single ASCII character without active IME composition: send standard keydown+char
                // so web apps with keydown shortcuts (e.g. GitHub `/`) work seamlessly.
                if !had_marked && text.is_ascii() && text.len() == 1 {
                    if let Some((vk, kc, mods)) = self.ivars().current_key.get() {
                        self.send_key_event("down", vk, kc, Some(&text), Some(&text), mods);
                        self.send_key_event("char", vk, kc, Some(&text), Some(&text), mods);
                        return;
                    }
                }
                // Chinese / CJK IME commit or multi-char text insertion:
                self.send_input(json!({
                    "type": "imeCommit",
                    "text": text,
                }));
            }

            #[unsafe(method(doCommandBySelector:))]
            unsafe fn __do_command_by_selector(&self, _selector: Sel) {
                self.ivars().ime_handled.set(true);
                if let Some((vk, kc, mods)) = self.ivars().current_key.get() {
                    let ch = match vk {
                        0x0D => Some("\r"),
                        0x09 => Some("\t"),
                        _ => None,
                    };
                    self.send_key_event("down", vk, kc, ch, ch, mods);
                    if vk == 0x0D {
                        self.send_key_event("char", vk, kc, Some("\r"), Some("\r"), mods);
                    }
                }
            }

            #[unsafe(method(setMarkedText:selectedRange:replacementRange:))]
            unsafe fn __set_marked_text(
                &self,
                string: &AnyObject,
                selected_range: NSRange,
                _replacement_range: NSRange,
            ) {
                self.ivars().ime_handled.set(true);
                let text = extract_any_nsstring(string);
                *self.ivars().marked_text.borrow_mut() = text.clone();
                if text.is_empty() {
                    self.send_input(json!({ "type": "imeCancel" }));
                } else {
                    let from = selected_range.location as u32;
                    let to = (selected_range.location + selected_range.length) as u32;
                    self.send_input(json!({
                        "type": "imeComposition",
                        "text": text,
                        "selectionFrom": from,
                        "selectionTo": to,
                    }));
                }
            }

            #[unsafe(method(unmarkText))]
            fn __unmark_text(&self) {
                let pending = {
                    let mut m = self.ivars().marked_text.borrow_mut();
                    std::mem::take(&mut *m)
                };
                if !pending.is_empty() {
                    self.send_input(json!({ "type": "imeCommit", "text": pending }));
                } else {
                    self.send_input(json!({ "type": "imeCancel" }));
                }
            }

            #[unsafe(method(selectedRange))]
            fn __selected_range(&self) -> NSRange {
                NSRange::new(NSNotFound as usize, 0)
            }

            #[unsafe(method(markedRange))]
            fn __marked_range(&self) -> NSRange {
                let len = self.ivars().marked_text.borrow().encode_utf16().count();
                if len == 0 {
                    NSRange::new(NSNotFound as usize, 0)
                } else {
                    NSRange::new(0, len)
                }
            }

            #[unsafe(method(hasMarkedText))]
            fn __has_marked_text(&self) -> bool {
                !self.ivars().marked_text.borrow().is_empty()
            }

            #[unsafe(method_id(attributedSubstringForProposedRange:actualRange:))]
            unsafe fn __attributed_substring(
                &self,
                _range: NSRange,
                _actual_range: NSRangePointer,
            ) -> Option<Retained<NSAttributedString>> {
                None
            }

            #[unsafe(method_id(validAttributesForMarkedText))]
            fn __valid_attributes(&self) -> Retained<NSArray<NSAttributedStringKey>> {
                NSArray::new()
            }

            #[unsafe(method(firstRectForCharacterRange:actualRange:))]
            unsafe fn __first_rect(
                &self,
                _range: NSRange,
                _actual_range: NSRangePointer,
            ) -> NSRect {
                // CEF reports the caret of the focused field; before it does, fall back to the
                // last click so the candidate window still opens near the text.
                let local = match self.ivars().ime_rect.get() {
                    Some((x, y, w, h)) => NSRect::new(NSPoint::new(x, y), NSSize::new(w.max(1.0), h.max(1.0))),
                    None => {
                        let (cx, cy) = self.ivars().last_click_pt.get();
                        NSRect::new(NSPoint::new(cx, cy + 18.0), NSSize::new(1.0, 20.0))
                    }
                };
                let in_win = self.convertRect_toView(local, None);
                if let Some(win) = self.window() {
                    win.convertRectToScreen(in_win)
                } else {
                    in_win
                }
            }

            #[unsafe(method(characterIndexForPoint:))]
            fn __character_index(&self, _point: NSPoint) -> NSUInteger {
                0
            }
        }
    );

    impl PocketCefSurfaceView {
        fn new(mtm: MainThreadMarker, frame: NSRect, tab_id: String) -> Retained<Self> {
            let this = mtm.alloc::<Self>().set_ivars(SurfaceViewIvars {
                tab_id: RefCell::new(tab_id),
                marked_text: RefCell::new(String::new()),
                last_click_pt: Cell::new((40.0, 40.0)),
                current_key: Cell::new(None),
                ime_handled: Cell::new(false),
                cursor_kind: Cell::new(0),
                ime_rect: Cell::new(None),
                menu_ctx: RefCell::new(None),
            });
            let view: Retained<Self> = unsafe { msg_send![super(this), initWithFrame: frame] };
            view.setWantsLayer(true);
            // Set `kCAGravityTopLeft`, opaque backing, async draw, and window-matched background
            // so attach/resize transitions never flash white or stretch frames.
            unsafe {
                let layer: *mut AnyObject = msg_send![&*view, layer];
                if !layer.is_null() {
                    let gravity = NSString::from_str("topLeft");
                    let _: () = msg_send![layer, setContentsGravity: &*gravity];
                    let _: () = msg_send![layer, setMasksToBounds: true];
                    let _: () = msg_send![layer, setOpaque: true];
                    let _: () = msg_send![layer, setDrawsAsynchronously: true];
                    let bg = objc2_app_kit::NSColor::windowBackgroundColor();
                    let cg_bg: *mut AnyObject = msg_send![&*bg, CGColor];
                    if !cg_bg.is_null() {
                        let _: () = msg_send![layer, setBackgroundColor: cg_bg];
                    }
                }
            }
            // Install NSTrackingArea so CSS `:hover` and `mouseExited` work without clicking first.
            let opts = NSTrackingAreaOptions::MouseEnteredAndExited
                | NSTrackingAreaOptions::MouseMoved
                | NSTrackingAreaOptions::CursorUpdate
                | NSTrackingAreaOptions::ActiveInKeyWindow
                | NSTrackingAreaOptions::InVisibleRect;
            let tracking = unsafe {
                NSTrackingArea::initWithRect_options_owner_userInfo(
                    mtm.alloc(),
                    view.bounds(),
                    opts,
                    Some(&*view),
                    None,
                )
            };
            view.addTrackingArea(&tracking);
            view
        }

        fn tab_id(&self) -> String {
            self.ivars().tab_id.borrow().clone()
        }

        fn local_point_f64(&self, event: &NSEvent) -> (f64, f64) {
            let win_pt = event.locationInWindow();
            let pt = self.convertPoint_fromView(win_pt, None);
            (pt.x, pt.y)
        }

        fn local_point(&self, event: &NSEvent) -> (i32, i32) {
            let (x, y) = self.local_point_f64(event);
            (x.round() as i32, y.round() as i32)
        }

        fn claim_focus(&self) {
            if let Some(win) = self.window() {
                let _ = win.makeFirstResponder(Some(self));
            }
            self.send_input(json!({ "type": "focus", "focused": true }));
        }

        fn send_edit_command(&self, command: &str) {
            self.send_input(json!({
                "type": "editCommand",
                "command": command,
            }));
        }

        fn dispatch_mouse_click(&self, event: &NSEvent, button: &str, up: bool) {
            let pt = self.local_point(event);
            let mods = cef_modifiers(event.modifierFlags());
            let click_count = event.clickCount().max(1) as i32;
            self.send_input(json!({
                "type": "mouseClick",
                "x": pt.0,
                "y": pt.1,
                "button": button,
                "up": up,
                "clickCount": click_count,
                "modifiers": mods,
            }));
        }

        fn dispatch_mouse_move(&self, event: &NSEvent, extra_mods: u32, leave: bool) {
            let pt = self.local_point(event);
            let mods = cef_modifiers(event.modifierFlags()) | extra_mods;
            self.send_input(json!({
                "type": "mouseMove",
                "x": pt.0,
                "y": pt.1,
                "modifiers": mods,
                "leave": leave,
            }));
        }

        fn send_key_event(
            &self,
            kind: &str,
            vk: i32,
            kc: u16,
            character: Option<&str>,
            unmodified: Option<&str>,
            modifiers: u32,
        ) {
            self.send_input(json!({
                "type": "key",
                "kind": kind,
                "windowsKeyCode": vk,
                "nativeKeyCode": kc as i32,
                "character": character,
                "unmodifiedCharacter": unmodified,
                "modifiers": modifiers,
            }));
        }

        fn send_input(&self, payload: Value) {
            let id = self.tab_id();
            if !id.is_empty() {
                let _ = input_tx().send((id, payload));
            }
        }

        fn present_cg_image(&self, cg: &CGImage, dpr: f64) {
            let cg_ptr = std::ptr::from_ref::<CGImageRef>(cg) as *const AnyObject;
            unsafe {
                let layer: *mut AnyObject = msg_send![self, layer];
                if layer.is_null() {
                    return;
                }
                if let Some(tx_cls) = AnyClass::get(c"CATransaction") {
                    let _: () = msg_send![tx_cls, begin];
                    let _: () = msg_send![tx_cls, setDisableActions: true];
                    let _: () = msg_send![layer, setContentsScale: dpr];
                    let _: () = msg_send![layer, setContents: cg_ptr];
                    let _: () = msg_send![tx_cls, commit];
                } else {
                    let _: () = msg_send![layer, setContentsScale: dpr];
                    let _: () = msg_send![layer, setContents: cg_ptr];
                }
            }
        }

        fn set_cursor_kind(&self, kind: u32) {
            self.ivars().cursor_kind.set(kind);
            if self.mouse_inside() {
                ns_cursor(kind).set();
            }
        }

        fn mouse_inside(&self) -> bool {
            if self.isHidden() {
                return false;
            }
            let Some(win) = self.window() else {
                return false;
            };
            let p = self.convertPoint_fromView(win.mouseLocationOutsideOfEventStream(), None);
            let b = self.bounds();
            p.x >= 0.0 && p.y >= 0.0 && p.x < b.size.width && p.y < b.size.height
        }

        fn set_ime_rect(&self, rect: Option<(f64, f64, f64, f64)>) {
            if self.ivars().ime_rect.get() == rect {
                return;
            }
            self.ivars().ime_rect.set(rect);
            if let Some(ctx) = self.inputContext() {
                ctx.invalidateCharacterCoordinates();
            }
        }

        /// Answers the page's context menu: `tag` is the picked item, `None` when it was dismissed.
        fn finish_menu(&self, tag: Option<isize>) {
            let Some(ctx) = self.ivars().menu_ctx.borrow_mut().take() else {
                return;
            };
            let tab_id = self.tab_id();
            let mut body = json!({ "id": ctx.prompt_id, "cancel": true });
            let mut inspect = None;
            match tag {
                Some(TAG_COPY_LINK) => crate::plain_clipboard::macos::copy_link(self.mtm(), &ctx.link_url),
                Some(TAG_COPY_IMAGE) => crate::plain_clipboard::macos::copy_link(self.mtm(), &ctx.src_url),
                Some(TAG_INSPECT) => inspect = Some(json!({ "x": ctx.x, "y": ctx.y })),
                Some(cmd) if cmd > 0 => body = json!({ "id": ctx.prompt_id, "commandId": cmd }),
                _ => {}
            }
            tauri::async_runtime::spawn(async move {
                let _ =
                    control_request("POST", &format!("/v1/tabs/{tab_id}/ui/resolve"), Some(body))
                        .await;
                if let Some(at) = inspect {
                    let _ =
                        control_request("POST", &format!("/v1/tabs/{tab_id}/devtools"), Some(at))
                            .await;
                }
            });
        }
    }

    /// AppKit cursor for a `CefCursorKind` (see `plugins/pocket/ai-browser/protocol.ts`).
    // The resize cursors' replacements need macOS 15; the app still runs on older systems.
    #[allow(deprecated)]
    fn ns_cursor(kind: u32) -> Retained<NSCursor> {
        match kind {
            2 => NSCursor::pointingHandCursor(),
            3 => NSCursor::IBeamCursor(),
            4 => NSCursor::crosshairCursor(),
            5 => NSCursor::resizeLeftRightCursor(),
            6 => NSCursor::resizeUpDownCursor(),
            7 => NSCursor::operationNotAllowedCursor(),
            8 => NSCursor::openHandCursor(),
            9 => NSCursor::IBeamCursorForVerticalLayout(),
            10 => NSCursor::contextualMenuCursor(),
            11 => NSCursor::dragLinkCursor(),
            12 => NSCursor::dragCopyCursor(),
            // 13 (`none`) keeps the arrow: hiding needs balanced unhide calls across views.
            _ => NSCursor::arrowCursor(),
        }
    }

    /// One request on the engine's control API using the cached bridge (no engine start).
    async fn control_request(
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let bridge = read_bridge_cached().ok_or("CEF 内核未运行")?;
        let client = super::loopback_client()?;
        let url = format!("http://127.0.0.1:{}{path}", bridge.control_port);
        let req = if method == "GET" {
            client.get(url)
        } else {
            client.post(url).json(&body.unwrap_or(json!({})))
        };
        let resp = req
            .bearer_auth(&bridge.token)
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .map_err(|e| {
                invalidate_bridge_cache();
                e.to_string()
            })?;
        let ok = resp.status().is_success();
        let val: Value = resp.json().await.map_err(|e| e.to_string())?;
        if !ok {
            return Err(val
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("CEF 内核返回错误")
                .to_string());
        }
        Ok(val)
    }

    fn menu_item(
        mtm: MainThreadMarker,
        view: &PocketCefSurfaceView,
        title: &str,
        tag: isize,
        action: bool,
    ) -> Retained<NSMenuItem> {
        let item = unsafe {
            NSMenuItem::initWithTitle_action_keyEquivalent(
                mtm.alloc(),
                &NSString::from_str(title),
                action.then_some(sel!(pocketMenuPick:)),
                &NSString::from_str(""),
            )
        };
        if action {
            let target: &AnyObject = view.as_ref();
            unsafe { item.setTarget(Some(target)) };
        }
        item.setTag(tag);
        item
    }

    fn build_menu(
        mtm: MainThreadMarker,
        view: &PocketCefSurfaceView,
        items: &[Value],
    ) -> Retained<NSMenu> {
        let menu = NSMenu::new(mtm);
        menu.setAutoenablesItems(false);
        let mut after_separator = true;
        for it in items {
            if it.get("visible").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            let kind = it.get("kind").and_then(Value::as_str).unwrap_or("command");
            if kind == "separator" {
                if !after_separator {
                    menu.addItem(&NSMenuItem::separatorItem(mtm));
                    after_separator = true;
                }
                continue;
            }
            let label = it.get("label").and_then(Value::as_str).unwrap_or("");
            let id = it.get("commandId").and_then(Value::as_i64).unwrap_or(0) as isize;
            let item = menu_item(mtm, view, label, id, kind != "submenu");
            item.setEnabled(it.get("enabled").and_then(Value::as_bool).unwrap_or(true));
            if it.get("checked").and_then(Value::as_bool) == Some(true) {
                item.setState(1);
            }
            if kind == "submenu" {
                let sub_items = it
                    .get("items")
                    .and_then(Value::as_array)
                    .map(Vec::as_slice)
                    .unwrap_or(&[]);
                item.setSubmenu(Some(&build_menu(mtm, view, sub_items)));
            }
            menu.addItem(&item);
            after_separator = false;
        }
        menu
    }

    fn present_context_menu(mtm: MainThreadMarker, view: &PocketCefSurfaceView, prompt: &Value) {
        let text = |k: &str| {
            prompt
                .get(k)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        let x = prompt.get("x").and_then(Value::as_f64).unwrap_or(0.0);
        let y = prompt.get("y").and_then(Value::as_f64).unwrap_or(0.0);
        let (link_url, src_url) = (text("linkUrl"), text("srcUrl"));
        // A menu still open for an older prompt is answered as dismissed first.
        view.finish_menu(None);
        *view.ivars().menu_ctx.borrow_mut() = Some(MenuCtx {
            prompt_id: prompt.get("id").and_then(Value::as_u64).unwrap_or(0),
            x,
            y,
            link_url: link_url.clone(),
            src_url: src_url.clone(),
        });
        let items = prompt
            .get("items")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let menu = build_menu(mtm, view, items);
        let mut extras: Vec<Retained<NSMenuItem>> = Vec::new();
        if !link_url.is_empty() {
            extras.push(menu_item(mtm, view, "复制链接地址", TAG_COPY_LINK, true));
        }
        if !src_url.is_empty() {
            extras.push(menu_item(mtm, view, "复制图片地址", TAG_COPY_IMAGE, true));
        }
        if !extras.is_empty() {
            if menu.numberOfItems() > 0 {
                menu.addItem(&NSMenuItem::separatorItem(mtm));
            }
            for item in &extras {
                menu.addItem(item);
            }
        }
        if menu.numberOfItems() > 0 {
            menu.addItem(&NSMenuItem::separatorItem(mtm));
        }
        menu.addItem(&menu_item(mtm, view, "检查", TAG_INSPECT, true));
        let picked =
            menu.popUpMenuPositioningItem_atLocation_inView(None, NSPoint::new(x, y), Some(view));
        if !picked {
            view.finish_menu(None);
        }
    }

    /// Runs the native open/save panel for a page's file chooser; `None` when cancelled.
    fn run_file_panel(mtm: MainThreadMarker, prompt: &Value) -> Option<Vec<String>> {
        let text = |k: &str| {
            prompt
                .get(k)
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        };
        let mode = text("mode");
        let title = text("title");
        let default_path = text("defaultPath");
        let default_path = Path::new(&default_path);
        let start_dir = default_path
            .is_absolute()
            .then(|| {
                if default_path.is_dir() {
                    Some(default_path)
                } else {
                    default_path.parent()
                }
            })
            .flatten()
            .map(|dir| NSURL::fileURLWithPath(&NSString::from_str(&dir.to_string_lossy())));
        if mode == "save" {
            let panel = NSSavePanel::savePanel(mtm);
            panel.setCanCreateDirectories(true);
            if !title.is_empty() {
                panel.setTitle(Some(&NSString::from_str(&title)));
            }
            if let Some(name) = default_path.file_name() {
                panel.setNameFieldStringValue(&NSString::from_str(&name.to_string_lossy()));
            }
            panel.setDirectoryURL(start_dir.as_deref());
            if panel.runModal() != 1 {
                return None;
            }
            return panel
                .URL()
                .and_then(|u| u.path())
                .map(|p| vec![p.to_string()]);
        }
        let panel = NSOpenPanel::openPanel(mtm);
        let folder = mode == "openFolder";
        panel.setCanChooseFiles(!folder);
        panel.setCanChooseDirectories(folder);
        panel.setAllowsMultipleSelection(mode == "openMultiple");
        if !title.is_empty() {
            panel.setMessage(Some(&NSString::from_str(&title)));
        }
        panel.setDirectoryURL(start_dir.as_deref());
        if panel.runModal() != 1 {
            return None;
        }
        Some(
            panel
                .URLs()
                .iter()
                .filter_map(|u| u.path().map(|p| p.to_string()))
                .collect(),
        )
    }

    // -----------------------------------------------------------------------
    // Page UI channel: the engine bumps `ui_seq` in the SHM header; one worker then reads
    // `GET /v1/tabs/{id}/ui` in order, shows native menus/panels and forwards the rest to the UI.
    // -----------------------------------------------------------------------

    /// Last prompt id shown natively per tab, so one prompt never opens twice.
    fn presented_prompts() -> &'static Mutex<HashMap<String, u64>> {
        static SHOWN: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
        SHOWN.get_or_init(|| Mutex::new(HashMap::new()))
    }

    fn ui_tx(app: &AppHandle) -> &'static tokio::sync::mpsc::UnboundedSender<(String, bool)> {
        static TX: OnceLock<tokio::sync::mpsc::UnboundedSender<(String, bool)>> = OnceLock::new();
        TX.get_or_init(|| {
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(String, bool)>();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(first) = rx.recv().await {
                    // Coalesce a burst (e.g. download progress) into one read per tab.
                    let mut batch = vec![first];
                    while let Ok(next) = rx.try_recv() {
                        match batch.iter_mut().find(|(id, _)| *id == next.0) {
                            Some(slot) => slot.1 = next.1,
                            None => batch.push(next),
                        }
                    }
                    for (tab_id, visible) in batch {
                        handle_ui_change(&app, tab_id, visible).await;
                    }
                }
            });
            tx
        })
    }

    async fn handle_ui_change(app: &AppHandle, tab_id: String, visible: bool) {
        let Ok(clean_id) = super::validate_cef_tab_id(&tab_id) else {
            return;
        };
        let tab_id = clean_id.to_string();
        // Claim only what the person can see; unclaimed prompts are cancelled by the engine.
        let claim = if visible { "?claim=1" } else { "" };
        let Ok(state) = control_request("GET", &format!("/v1/tabs/{tab_id}/ui{claim}"), None).await
        else {
            return;
        };
        let _ = app.emit(
            "cef://downloads",
            json!({ "tabId": tab_id, "downloads": state.get("downloads") }),
        );
        let prompt = state.get("prompt").filter(|p| p.is_object()).cloned();
        let kind = prompt
            .as_ref()
            .and_then(|p| p.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let dialog = if kind == "jsDialog" {
            prompt.clone()
        } else {
            None
        };
        let _ = app.emit("cef://dialog", json!({ "tabId": tab_id, "prompt": dialog }));
        let ime = state.get("ime").and_then(|r| {
            Some((
                r.get("x")?.as_f64()?,
                r.get("y")?.as_f64()?,
                r.get("width")?.as_f64()?,
                r.get("height")?.as_f64()?,
            ))
        });
        let native = prompt
            .filter(|_| visible && (kind == "contextMenu" || kind == "file"))
            .filter(|p| {
                let id = p.get("id").and_then(Value::as_u64).unwrap_or(0);
                let Ok(mut shown) = presented_prompts().lock() else {
                    return false;
                };
                shown.insert(tab_id.clone(), id) != Some(id)
            });
        let _ = app.run_on_main_thread(move || {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            // Clone the view out of the table: menus and panels run a nested event loop.
            let Some(view) = SURFACE_VIEWS.with(|c| c.borrow().get(&tab_id).cloned()) else {
                return;
            };
            view.set_ime_rect(ime);
            let Some(prompt) = native else {
                return;
            };
            let id = prompt.get("id").and_then(Value::as_u64).unwrap_or(0);
            if view.isHidden() {
                let body = json!({ "id": id, "cancel": true });
                tauri::async_runtime::spawn(async move {
                    let _ = control_request(
                        "POST",
                        &format!("/v1/tabs/{tab_id}/ui/resolve"),
                        Some(body),
                    )
                    .await;
                });
                return;
            }
            if kind == "contextMenu" {
                present_context_menu(mtm, &view, &prompt);
                return;
            }
            let body = match run_file_panel(mtm, &prompt) {
                Some(paths) => json!({ "id": id, "paths": paths }),
                None => json!({ "id": id, "cancel": true }),
            };
            tauri::async_runtime::spawn(async move {
                let _ =
                    control_request("POST", &format!("/v1/tabs/{tab_id}/ui/resolve"), Some(body))
                        .await;
            });
        });
    }

    // -----------------------------------------------------------------------
    // Surface registry (main-thread NSView table + background 60Hz SHM poller)
    // -----------------------------------------------------------------------

    thread_local! {
        static SURFACE_VIEWS: RefCell<HashMap<String, Retained<PocketCefSurfaceView>>> =
            RefCell::new(HashMap::new());
    }

    struct AttachedSurface {
        shm_path: PathBuf,
        reader: Option<ShmReader>,
        visible: bool,
        last_seq: u64,
        last_ui_seq: u32,
        last_cursor: u32,
    }

    fn surface_table() -> &'static Mutex<HashMap<String, AttachedSurface>> {
        static TABLE: OnceLock<Mutex<HashMap<String, AttachedSurface>>> = OnceLock::new();
        TABLE.get_or_init(|| Mutex::new(HashMap::new()))
    }

    static POLLER_STARTED: AtomicBool = AtomicBool::new(false);

    fn ensure_poller_running(app: AppHandle) {
        if POLLER_STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        tauri::async_runtime::spawn(async move {
            let mut idle_ticks: u32 = 0;
            loop {
                let display_hz = crate::browser::cached_display_refresh_rate_hz();
                let sleep_ms = super::compute_cef_poll_interval_ms(display_hz, idle_ticks);
                tokio::time::sleep(Duration::from_millis(sleep_ms)).await;
                let mut updates: Vec<(String, f64, SendCgImage)> = Vec::new();
                let mut cursors: Vec<(String, u32)> = Vec::new();
                let mut ui_changes: Vec<(String, bool)> = Vec::new();
                let has_any = {
                    let Ok(mut table) = surface_table().lock() else {
                        continue;
                    };
                    if table.is_empty() {
                        false
                    } else {
                        for (tab_id, entry) in table.iter_mut() {
                            if entry.reader.is_none() && entry.shm_path.is_file() {
                                entry.reader = ShmReader::open(entry.shm_path.clone()).ok();
                            }
                            // UI state is followed for hidden tabs too (downloads, prompts to cancel).
                            if let Some((ui_seq, cursor)) =
                                entry.reader.as_ref().and_then(ShmReader::ui_header)
                            {
                                if ui_seq != entry.last_ui_seq {
                                    entry.last_ui_seq = ui_seq;
                                    ui_changes.push((tab_id.clone(), entry.visible));
                                }
                                if entry.visible && cursor != 0 && cursor != entry.last_cursor {
                                    entry.last_cursor = cursor;
                                    cursors.push((tab_id.clone(), cursor));
                                }
                            }
                            if !entry.visible {
                                continue;
                            }
                            if let Some(reader) = entry.reader.as_mut() {
                                if reader.seq() != entry.last_seq {
                                    if let Some((seq, dpr, img)) =
                                        reader.read_next_image(entry.last_seq)
                                    {
                                        entry.last_seq = seq;
                                        updates.push((tab_id.clone(), dpr, img));
                                    }
                                }
                            }
                        }
                        true
                    }
                };
                if !has_any {
                    idle_ticks = idle_ticks.saturating_add(10);
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    continue;
                }
                for change in ui_changes {
                    let _ = ui_tx(&app).send(change);
                }
                if updates.is_empty() && cursors.is_empty() {
                    idle_ticks = idle_ticks.saturating_add(1);
                    continue;
                }
                idle_ticks = 0;
                let _ = app.run_on_main_thread(move || {
                    SURFACE_VIEWS.with(|cell| {
                        let views = cell.borrow();
                        for (tab_id, kind) in cursors {
                            if let Some(view) = views.get(&tab_id) {
                                view.set_cursor_kind(kind);
                            }
                        }
                        for (tab_id, dpr, img) in updates {
                            if let Some(view) = views.get(&tab_id) {
                                view.present_cg_image(&img.0, dpr);
                            }
                        }
                    });
                });
            }
        });
    }

    fn css_rect_to_appkit_frame(content_view: &NSView, rect: Rect) -> NSRect {
        let fin = |v: f64| if v.is_finite() { v } else { 0.0 };
        let x = fin(rect.x);
        let y = fin(rect.y);
        let w = fin(rect.width).max(1.0);
        let h = fin(rect.height).max(1.0);
        let parent_h = content_view.bounds().size.height;
        let appkit_y = if content_view.isFlipped() {
            y
        } else {
            parent_h - y - h
        };
        NSRect::new(NSPoint::new(x, appkit_y), NSSize::new(w, h))
    }

    pub async fn attach(
        app: &AppHandle,
        tab_id: String,
        shm_path: String,
        rect: Rect,
    ) -> Result<bool, String> {
        let path = PathBuf::from(&shm_path);
        let mut reader = if path.is_file() {
            ShmReader::open(path.clone()).ok()
        } else {
            None
        };
        let initial_frame = reader.as_mut().and_then(|r| r.read_next_image(0));
        let initial_seq = initial_frame.as_ref().map(|f| f.0).unwrap_or(0);

        {
            let mut table = surface_table()
                .lock()
                .map_err(|_| "surface lock poisoned".to_string())?;
            table.insert(
                tab_id.clone(),
                AttachedSurface {
                    shm_path: path,
                    reader,
                    visible: true,
                    last_seq: initial_seq,
                    last_ui_seq: 0,
                    last_cursor: 0,
                },
            );
        }

        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let handle = app.clone();
        let tid = tab_id.clone();
        app.run_on_main_thread(move || {
            let res = (|| -> Result<(), String> {
                let mtm = MainThreadMarker::new().ok_or("不在主线程")?;
                let win = handle.get_webview_window("main").ok_or("找不到主窗口")?;
                let ns_ptr = win
                    .ns_window()
                    .map_err(|e| format!("获取主窗口句柄失败：{e}"))?;
                if ns_ptr.is_null() {
                    return Err("主窗口尚未就绪".into());
                }
                let ns_win = unsafe { &*(ns_ptr as *const NSWindow) };
                ns_win.setAcceptsMouseMovedEvents(true);
                let content_view = ns_win.contentView().ok_or("主窗口内容视图尚未就绪")?;
                let frame = css_rect_to_appkit_frame(&content_view, rect);

                SURFACE_VIEWS.with(|cell| {
                    let mut views = cell.borrow_mut();
                    let view = if let Some(existing) = views.get(&tid) {
                        existing.setFrame(frame);
                        existing.setHidden(false);
                        existing.clone()
                    } else {
                        let created = PocketCefSurfaceView::new(mtm, frame, tid.clone());
                        content_view.addSubview(&created);
                        views.insert(tid.clone(), created.clone());
                        created
                    };
                    if let Some((_, dpr, img)) = initial_frame {
                        view.present_cg_image(&img.0, dpr);
                    }
                });
                Ok(())
            })();
            let _ = tx.send(res);
        })
        .map_err(|e| e.to_string())?;

        rx.await
            .map_err(|_| "主线程附加 CEF 画面失败".to_string())??;
        ensure_poller_running(app.clone());
        Ok(true)
    }

    pub async fn set_bounds(app: &AppHandle, tab_id: String, rect: Rect) -> Result<(), String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let handle = app.clone();
        app.run_on_main_thread(move || {
            let res = (|| -> Result<(), String> {
                let Some(win) = handle.get_webview_window("main") else {
                    return Ok(());
                };
                let Ok(ns_ptr) = win.ns_window() else {
                    return Ok(());
                };
                if ns_ptr.is_null() {
                    return Ok(());
                }
                let ns_win = unsafe { &*(ns_ptr as *const NSWindow) };
                let Some(content_view) = ns_win.contentView() else {
                    return Ok(());
                };
                let frame = css_rect_to_appkit_frame(&content_view, rect);
                SURFACE_VIEWS.with(|cell| {
                    if let Some(view) = cell.borrow().get(&tab_id) {
                        unsafe {
                            if let Some(tx_cls) = AnyClass::get(c"CATransaction") {
                                let _: () = msg_send![tx_cls, begin];
                                let _: () = msg_send![tx_cls, setDisableActions: true];
                                view.setFrame(frame);
                                let _: () = msg_send![tx_cls, commit];
                            } else {
                                view.setFrame(frame);
                            }
                        }
                    }
                });
                Ok(())
            })();
            let _ = tx.send(res);
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|_| "更新 CEF 画面尺寸失败".to_string())?
    }

    pub async fn set_visible(app: &AppHandle, tab_id: String, visible: bool) -> Result<(), String> {
        if let Ok(mut table) = surface_table().lock() {
            if let Some(entry) = table.get_mut(&tab_id) {
                entry.visible = visible;
                if visible {
                    entry.last_seq = 0;
                    // Re-read the UI state so a prompt that waited while hidden gets shown.
                    entry.last_ui_seq = 0;
                    entry.last_cursor = 0;
                }
            }
        }
        let tid_ui = tab_id.clone();
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        app.run_on_main_thread(move || {
            SURFACE_VIEWS.with(|cell| {
                if let Some(view) = cell.borrow().get(&tid_ui) {
                    view.setHidden(!visible);
                }
            });
            let _ = tx.send(());
        })
        .map_err(|e| e.to_string())?;
        let _ = rx.await;

        // Notify CEF `was_hidden` so hidden background tabs suspend rendering & timers.
        if let (Ok(clean_id), Some(bridge)) = (
            super::validate_cef_tab_id(&tab_id),
            read_bridge_cached(),
        ) {
            if let Ok(client) = super::loopback_client() {
                let _ = client
                    .post(format!(
                        "http://127.0.0.1:{}/v1/tabs/{clean_id}/visibility",
                        bridge.control_port
                    ))
                    .bearer_auth(&bridge.token)
                    .json(&json!({ "hidden": !visible }))
                    .timeout(Duration::from_millis(800))
                    .send()
                    .await;
            }
        }
        Ok(())
    }

    pub async fn detach(app: &AppHandle, tab_id: String) -> Result<(), String> {
        if let Ok(mut table) = surface_table().lock() {
            table.remove(&tab_id);
        }
        if let Ok(mut shown) = presented_prompts().lock() {
            shown.remove(&tab_id);
        }
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        app.run_on_main_thread(move || {
            SURFACE_VIEWS.with(|cell| {
                if let Some(view) = cell.borrow_mut().remove(&tab_id) {
                    view.removeFromSuperview();
                }
            });
            let _ = tx.send(());
        })
        .map_err(|e| e.to_string())?;
        let _ = rx.await;
        Ok(())
    }

    pub fn detach_all_sync(app: &AppHandle) {
        if let Ok(mut table) = surface_table().lock() {
            table.clear();
        }
        let _ = app.run_on_main_thread(move || {
            SURFACE_VIEWS.with(|cell| {
                for (_, view) in cell.borrow_mut().drain() {
                    view.removeFromSuperview();
                }
            });
        });
    }
}

#[cfg(not(target_os = "macos"))]
mod mac_surface {
    use crate::browser::Rect;
    use tauri::AppHandle;

    pub async fn attach(
        _app: &AppHandle,
        _tab_id: String,
        _shm_path: String,
        _rect: Rect,
    ) -> Result<bool, String> {
        Ok(false)
    }

    pub async fn set_bounds(_app: &AppHandle, _tab_id: String, _rect: Rect) -> Result<(), String> {
        Ok(())
    }

    pub async fn set_visible(
        _app: &AppHandle,
        _tab_id: String,
        _visible: bool,
    ) -> Result<(), String> {
        Ok(())
    }

    pub async fn detach(_app: &AppHandle, _tab_id: String) -> Result<(), String> {
        Ok(())
    }

    pub fn detach_all_sync(_app: &AppHandle) {}
}

// ---------------------------------------------------------------------------
// App shutdown hook
// ---------------------------------------------------------------------------

pub fn on_exit(app: &AppHandle) {
    mac_surface::detach_all_sync(app);
    invalidate_bridge_cache();
    let pid = SPAWNED_PID.swap(0, Ordering::SeqCst);
    if pid == 0 {
        return;
    }
    if let Some(bridge) = read_bridge() {
        let port = bridge.control_port;
        let token = bridge.token;
        let _ = crate::relaylog::run_bounded("cef-exit", Duration::from_millis(800), move || {
            if let Ok(mut stream) = std::net::TcpStream::connect_timeout(
                &std::net::SocketAddr::from(([127, 0, 0, 1], port)),
                Duration::from_millis(250),
            ) {
                let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
                let req = format!(
                    "POST /v1/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
                );
                let _ = stream.write_all(req.as_bytes());
            }
            std::thread::sleep(Duration::from_millis(450));
            #[cfg(unix)]
            unsafe {
                if libc::kill(pid as libc::pid_t, 0) == 0 {
                    let _ = libc::kill(pid as libc::pid_t, libc::SIGTERM);
                }
            }
        });
    }
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn cef_engine_status() -> CefRuntimeInstallStatus {
    current_status_inner().await
}

#[tauri::command]
pub async fn cef_engine_start() -> Result<CefRuntimeInstallStatus, String> {
    let _ = ensure_running_bridge().await?;
    Ok(current_status_inner().await)
}

fn collect_stop_pids(spawned_pid: u32, bridge_pid: Option<u32>) -> Vec<u32> {
    let self_pid = std::process::id();
    let mut pids = Vec::with_capacity(2);
    for candidate in [Some(spawned_pid), bridge_pid].into_iter().flatten() {
        if candidate > 1 && candidate != self_pid && !pids.contains(&candidate) {
            pids.push(candidate);
        }
    }
    pids
}

fn is_pid_alive(pid: u32) -> bool {
    if pid <= 1 {
        return false;
    }
    if let Some(alive) = reap_spawned_child_if_pid(pid) {
        return alive;
    }
    #[cfg(unix)]
    {
        unsafe {
            if libc::kill(pid as libc::pid_t, 0) == 0 {
                return true;
            }
            std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
        }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn terminate_pid(pid: u32, force: bool) {
    if pid <= 1 {
        return;
    }
    #[cfg(unix)]
    {
        let sig = if force { libc::SIGKILL } else { libc::SIGTERM };
        unsafe {
            let _ = libc::kill(pid as libc::pid_t, sig);
        }
    }
    #[cfg(windows)]
    {
        let mut cmd = Command::new("taskkill");
        if force {
            cmd.arg("/F");
        }
        let _ = cmd.args(["/PID", &pid.to_string()]).status();
    }
}

fn remove_stale_bridge_file(path: &Path) {
    let _ = fs::remove_file(path);
}

/// Atomically swaps `stage_dir` into `root` by moving any existing `root` to a
/// sibling backup directory first and rolling it back if the rename fails.
fn swap_install_dir_atomic(stage_dir: &Path, root: &Path) -> Result<(), String> {
    if !stage_dir.exists() {
        return Err("待安装的 CEF 临时目录不存在".into());
    }
    if let Some(parent) = root.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建 CEF 安装父目录失败：{e}"))?;
    }
    let backup_dir = root.with_file_name(format!(
        "{}.backup-{}",
        root.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("cef-browser"),
        std::process::id()
    ));
    if backup_dir.exists() {
        let _ = fs::remove_dir_all(&backup_dir);
    }

    let had_existing = root.exists();
    if had_existing {
        fs::rename(root, &backup_dir).map_err(|e| format!("备份现有 CEF 目录失败：{e}"))?;
    }

    if let Err(err) = fs::rename(stage_dir, root) {
        if had_existing {
            let _ = fs::rename(&backup_dir, root);
        }
        return Err(format!("安装 CEF 目录失败：{err}"));
    }

    if had_existing {
        let _ = fs::remove_dir_all(&backup_dir);
    }
    Ok(())
}

#[tauri::command]
pub async fn cef_engine_stop(app: AppHandle) -> Result<CefRuntimeInstallStatus, String> {
    mac_surface::detach_all_sync(&app);
    invalidate_bridge_cache();

    let bridge = read_bridge();
    let bridge_pid = bridge.as_ref().and_then(|b| b.pid);
    let spawned_pid = SPAWNED_PID.swap(0, Ordering::SeqCst);
    let stop_pids = collect_stop_pids(spawned_pid, bridge_pid);

    if let Some(ref b) = bridge {
        if let Ok(client) = loopback_client() {
            let _ = client
                .post(format!(
                    "http://127.0.0.1:{}/v1/shutdown",
                    b.control_port
                ))
                .bearer_auth(&b.token)
                .json(&json!({}))
                .timeout(Duration::from_secs(3))
                .send()
                .await;
        }
    }

    // Actively wait for graceful exit instead of sleeping a fixed duration.
    let graceful_deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < graceful_deadline {
        let any_pid_alive = stop_pids.iter().any(|&p| is_pid_alive(p));
        let health_alive = if stop_pids.is_empty() {
            match bridge.as_ref() {
                Some(b) => fetch_health(b).await.is_some(),
                None => false,
            }
        } else {
            false
        };
        if !any_pid_alive && !health_alive {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // Escalate to SIGTERM -> SIGKILL for any surviving spawned or inherited bridge PID.
    let mut survivors: Vec<u32> = stop_pids
        .iter()
        .copied()
        .filter(|&p| is_pid_alive(p))
        .collect();
    if !survivors.is_empty() {
        for &pid in &survivors {
            terminate_pid(pid, false);
        }
        let term_deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < term_deadline {
            survivors.retain(|&p| is_pid_alive(p));
            if survivors.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
    if !survivors.is_empty() {
        for &pid in &survivors {
            terminate_pid(pid, true);
        }
        let kill_deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < kill_deadline {
            survivors.retain(|&p| is_pid_alive(p));
            if survivors.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    if let Some(path) = bridge_file_path() {
        remove_stale_bridge_file(&path);
    }
    invalidate_bridge_cache();
    Ok(current_status_inner().await)
}

#[tauri::command]
pub async fn cef_engine_install(
    app: AppHandle,
    version: Option<String>,
    force: Option<bool>,
) -> Result<CefRuntimeInstallStatus, String> {
    let selected = version.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let explicit_version = selected.is_some();
    let ver = selected.unwrap_or(CEF_ENGINE_VERSION).to_string();
    if !valid_path_version(&ver) {
        return Err("CEF 内核版本号格式无效".into());
    }

    if force != Some(true) {
        let discovered_src = discover_binary().map(|(_, src)| src);
        let downloaded_ver = (discovered_src == Some("installed"))
            .then(|| installed_engine_version(&install_root_dir()))
            .flatten();
        let running_ver = match read_bridge() {
            Some(b) => fetch_health(&b).await.map(|h| h.version),
            None => None,
        };
        if installed_engine_satisfies_version(
            discovered_src,
            downloaded_ver.as_deref(),
            running_ver.as_deref(),
            &ver,
            explicit_version,
        ) {
            let _ = ensure_running_bridge().await;
            return Ok(current_status_inner().await);
        }
    }
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("CEF 158 内核正在下载中".into());
    }
    let _guard = InstallGuard;
    let epoch = INSTALL_EPOCH.fetch_add(1, Ordering::SeqCst) + 1;
    let tag = format!("cef-v{ver}");
    let (platform, ext) = platform_asset_suffix()?;
    let asset_name = format!("herdr-pocket-cef-{ver}-{platform}.{ext}");

    let root = install_root_dir();
    let tmp_dir = cef_data_dir().join("tmp-cef-install");
    let _ = fs::create_dir_all(&tmp_dir);
    let archive_path = tmp_dir.join(&asset_name);
    let stage_dir = tmp_dir.join("stage");

    // Fail-closed: require official GitHub Release SHA256SUMS before accepting any mirror binary.
    emit_progress(&app, true, 0.01, Some("获取官方校验和"), None);
    let expected_sha = match fetch_official_sha256(&tag, &asset_name).await {
        Ok(h) => h,
        Err(e) => {
            emit_progress(&app, false, 0.0, None, Some(&e));
            let _ = fs::remove_dir_all(&tmp_dir);
            return Err(e);
        }
    };

    let actual_sha =
        match download_archive_with_mirrors(&app, &tag, &asset_name, &archive_path, epoch).await {
            Ok(s) => s,
            Err(e) => {
                emit_progress(&app, false, 0.0, None, Some(&e));
                let _ = fs::remove_dir_all(&tmp_dir);
                return Err(e);
            }
        };

    if actual_sha != expected_sha {
        let msg = "CEF 内核 SHA-256 校验不匹配，已中止安装";
        emit_progress(&app, false, 0.0, None, Some(msg));
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(msg.into());
    }

    emit_progress(&app, true, 0.88, Some("解压 CEF 158 内核"), None);
    let archive_for_extract = archive_path.clone();
    let stage_for_extract = stage_dir.clone();
    let ext_owned = ext.to_string();
    let extract_res = tauri::async_runtime::spawn_blocking(move || {
        extract_archive(&archive_for_extract, &stage_for_extract, &ext_owned)
    })
    .await
    .map_err(|e| e.to_string())?;
    if let Err(e) = extract_res {
        emit_progress(&app, false, 0.0, None, Some(&e));
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(e);
    }

    // Write the version marker inside the staged directory before atomic swap.
    let _ = fs::write(stage_dir.join(ENGINE_VERSION_MARKER), &ver);

    // Stop any running CEF engine cleanly before replacing the install directory.
    let _ = cef_engine_stop(app.clone()).await;

    if let Err(msg) = swap_install_dir_atomic(&stage_dir, &root) {
        emit_progress(&app, false, 0.0, None, Some(&msg));
        let _ = fs::remove_dir_all(&tmp_dir);
        return Err(msg);
    }
    let _ = fs::remove_dir_all(&tmp_dir);
    let _ = fs::write(root.join(ENGINE_VERSION_MARKER), &ver);
    reset_spawn_backoff();

    emit_progress(&app, true, 0.96, Some("启动 CEF 158 内核"), None);
    if let Err(e) = ensure_running_bridge().await {
        emit_progress(&app, false, 1.0, Some("已安装"), Some(&e));
        return Ok(current_status_inner().await);
    }
    emit_progress(&app, false, 1.0, Some("已就绪"), None);
    Ok(current_status_inner().await)
}

#[tauri::command]
pub fn cef_engine_cancel_install(app: AppHandle) {
    INSTALL_EPOCH.fetch_add(1, Ordering::SeqCst);
    emit_progress(&app, false, 0.0, None, Some("已取消下载"));
}

#[tauri::command]
pub async fn cef_engine_uninstall(
    app: AppHandle,
    clear_profile: Option<bool>,
) -> Result<CefRuntimeInstallStatus, String> {
    let _ = cef_engine_stop(app).await;
    reset_spawn_backoff();
    let root = install_root_dir();
    if root.exists() {
        fs::remove_dir_all(&root).map_err(|e| format!("卸载 CEF 内核目录失败：{e}"))?;
    }
    if clear_profile == Some(true) {
        let profile = cef_data_dir().join("cef-profile");
        let _ = fs::remove_dir_all(&profile);
    }
    Ok(current_status_inner().await)
}

#[tauri::command]
pub async fn cef_tab_list() -> Result<Vec<CefTabSummary>, String> {
    #[derive(Deserialize)]
    struct Reply {
        tabs: Vec<CefTabSummary>,
    }
    let reply: Reply = cef_get_json("/v1/tabs").await?;
    Ok(reply.tabs)
}

#[tauri::command]
pub async fn cef_tab_create(mut req: CefCreateTabRequest) -> Result<CefTabSummary, String> {
    #[derive(Deserialize)]
    struct Reply {
        tab: CefTabSummary,
    }
    if req.frame_rate.is_none() {
        req.frame_rate = Some(browser::cached_display_refresh_rate_hz().max(30));
    }
    let body = serde_json::to_value(&req).map_err(|e| e.to_string())?;
    let reply: Reply = cef_post_json("/v1/tabs/create", &body).await?;
    Ok(reply.tab)
}

#[tauri::command]
pub async fn cef_tab_navigate(
    tab_id: String,
    op: CefNavigateTabRequest,
) -> Result<CefTabSummary, String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    #[derive(Deserialize)]
    struct Reply {
        tab: CefTabSummary,
    }
    let body = serde_json::to_value(&op).map_err(|e| e.to_string())?;
    let reply: Reply = cef_post_json(&format!("/v1/tabs/{tab_id}/navigate"), &body).await?;
    Ok(reply.tab)
}

#[tauri::command]
pub async fn cef_tab_resize(
    tab_id: String,
    width: u32,
    height: u32,
    dpr: Option<f32>,
) -> Result<CefTabSummary, String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    #[derive(Deserialize)]
    struct Reply {
        tab: CefTabSummary,
    }
    let body = json!({
        "width": width.max(160),
        "height": height.max(120),
        "dpr": dpr.unwrap_or(2.0),
    });
    let reply: Reply = cef_post_json(&format!("/v1/tabs/{tab_id}/resize"), &body).await?;
    Ok(reply.tab)
}

#[tauri::command]
pub async fn cef_tab_input(tab_id: String, event: Value) -> Result<(), String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    let _: Value = cef_post_json(&format!("/v1/tabs/{tab_id}/input"), &event).await?;
    Ok(())
}

#[tauri::command]
pub async fn cef_tab_popout(tab_id: String) -> Result<CefTabSummary, String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    #[derive(Deserialize)]
    struct Reply {
        tab: CefTabSummary,
    }
    let reply: Reply = cef_post_json(&format!("/v1/tabs/{tab_id}/popout"), &json!({})).await?;
    Ok(reply.tab)
}

#[tauri::command]
pub async fn cef_tab_close(app: AppHandle, tab_id: String) -> Result<(), String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    let _ = mac_surface::detach(&app, tab_id.to_string()).await;
    let _: Value = cef_post_json(&format!("/v1/tabs/{tab_id}/close"), &json!({})).await?;
    Ok(())
}

/// The tab's page UI state: cursor, IME caret, the prompt waiting for the person, downloads.
#[tauri::command]
pub async fn cef_tab_ui(tab_id: String, claim: Option<bool>) -> Result<Value, String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    let query = if claim.unwrap_or(false) {
        "?claim=1"
    } else {
        ""
    };
    cef_get_json(&format!("/v1/tabs/{tab_id}/ui{query}")).await
}

/// Answers the tab's open prompt (`{ id, cancel | commandId | paths | accept, text }`).
#[tauri::command]
pub async fn cef_tab_ui_resolve(tab_id: String, body: Value) -> Result<(), String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    let _: Value = cef_post_json(&format!("/v1/tabs/{tab_id}/ui/resolve"), &body).await?;
    Ok(())
}

/// Opens Chromium DevTools for the tab in its own window.
#[tauri::command]
pub async fn cef_tab_devtools(tab_id: String) -> Result<(), String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    let _: Value = cef_post_json(&format!("/v1/tabs/{tab_id}/devtools"), &json!({})).await?;
    Ok(())
}

const CEF_MIN_ZOOM_FACTOR: f64 = 0.25;
const CEF_MAX_ZOOM_FACTOR: f64 = 3.0;

fn clamp_cef_zoom_factor(factor: f64) -> f64 {
    if factor.is_finite() {
        factor.clamp(CEF_MIN_ZOOM_FACTOR, CEF_MAX_ZOOM_FACTOR)
    } else {
        1.0
    }
}

fn validate_cef_tab_id(raw: &str) -> Result<&str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains("..")
        || trimmed
            .bytes()
            .any(|b| b.is_ascii_control() || b.is_ascii_whitespace() || b == b'%')
    {
        return Err("CEF 标签页编号无效".into());
    }
    Ok(trimmed)
}

/// Evaluates JavaScript inside a CEF tab via DevTools `Runtime.evaluate` and returns the JSON value.
/// Accepts either `id` or `tabId` (and `js` or `expr`) from the Tauri frontend bridge.
#[tauri::command]
pub async fn cef_tab_eval(
    id: Option<String>,
    tab_id: Option<String>,
    js: Option<String>,
    expr: Option<String>,
) -> Result<Value, String> {
    let resolved_id = id
        .or(tab_id)
        .ok_or_else(|| "缺少 CEF 标签页编号".to_string())?;
    let clean_id = validate_cef_tab_id(&resolved_id)?;
    let script = js.or(expr).unwrap_or_default();
    #[derive(Deserialize)]
    struct Reply {
        #[serde(default)]
        ok: Option<bool>,
        #[serde(default)]
        result: Value,
        #[serde(default)]
        error: Option<String>,
    }
    let reply: Reply = cef_post_json(
        &format!("/v1/tabs/{clean_id}/eval"),
        &json!({ "js": script, "expr": script }),
    )
    .await?;
    if reply.ok == Some(false) {
        return Err(reply.error.unwrap_or_else(|| "CEF 脚本执行失败".into()));
    }
    Ok(reply.result)
}

/// Sets page zoom factor for a CEF tab, clamped to `[0.25, 3.0]`.
#[tauri::command]
pub async fn cef_tab_set_zoom(
    id: Option<String>,
    tab_id: Option<String>,
    factor: f64,
) -> Result<(), String> {
    let resolved_id = id
        .or(tab_id)
        .ok_or_else(|| "缺少 CEF 标签页编号".to_string())?;
    let clean_id = validate_cef_tab_id(&resolved_id)?;
    let clamped = clamp_cef_zoom_factor(factor);
    let _: Value = cef_post_json(
        &format!("/v1/tabs/{clean_id}/zoom"),
        &json!({ "factor": clamped }),
    )
    .await?;
    Ok(())
}

#[tauri::command]
pub async fn cef_tab_frame_png(tab_id: String) -> Result<String, String> {
    let tab_id = validate_cef_tab_id(&tab_id)?;
    let bridge = ensure_running_bridge().await?;
    let client = loopback_client()?;
    let resp = client
        .get(format!(
            "http://127.0.0.1:{}/v1/tabs/{tab_id}/frame.png",
            bridge.control_port
        ))
        .bearer_auth(&bridge.token)
        .send()
        .await
        .map_err(|e| format!("读取 CEF 帧失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("读取 CEF 帧返回 HTTP {}", resp.status().as_u16()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    Ok(prefixed_base64("data:image/png;base64,", &bytes))
}

#[tauri::command]
pub async fn cef_surface_attach(
    app: AppHandle,
    tab_id: String,
    shm_path: String,
    rect: browser::Rect,
) -> Result<bool, String> {
    let tab_id = validate_cef_tab_id(&tab_id)?.to_string();
    mac_surface::attach(&app, tab_id, shm_path, rect).await
}

#[tauri::command]
pub async fn cef_surface_set_bounds(
    app: AppHandle,
    tab_id: String,
    rect: browser::Rect,
) -> Result<(), String> {
    let tab_id = validate_cef_tab_id(&tab_id)?.to_string();
    mac_surface::set_bounds(&app, tab_id, rect).await
}

#[tauri::command]
pub async fn cef_surface_set_visible(
    app: AppHandle,
    tab_id: String,
    visible: bool,
) -> Result<(), String> {
    let tab_id = validate_cef_tab_id(&tab_id)?.to_string();
    mac_surface::set_visible(&app, tab_id, visible).await
}

#[tauri::command]
pub async fn cef_surface_detach(app: AppHandle, tab_id: String) -> Result<(), String> {
    let tab_id = validate_cef_tab_id(&tab_id)?.to_string();
    mac_surface::detach(&app, tab_id).await
}

pub(crate) async fn import_cdp_payloads_to_cef(
    plain_cookies: Vec<cookies::CdpCookiePayload>,
    mut result: cookies::ImportResult,
    space_id: Option<&str>,
) -> Result<cookies::ImportResult, String> {
    if crate::trial_isolation::is_trial_isolated() { return Err("本地隔离试用包已禁用本机浏览器登录态导入".into()); }
    if crate::config::native().browser_cookie_import == "off" { return Err("设置里关闭了从其他浏览器导入 Cookie".into()); }
    if plain_cookies.is_empty() {
        return Ok(result);
    }
    let space_id = space_id.map(str::trim).filter(|s| !s.is_empty());

    let cef_cookies: Vec<Value> = plain_cookies
        .into_iter()
        .filter_map(|c| {
            let host_only = c.domain.is_none();
            let domain = c.domain.or_else(|| {
                c.url
                    .as_deref()
                    .and_then(|u| url::Url::parse(u).ok())
                    .and_then(|u| u.host_str().map(ToString::to_string))
            })?;
            let same_site = match c.same_site {
                Some("None") => "no_restriction",
                Some("Lax") => "lax",
                Some("Strict") => "strict",
                _ => "unspecified",
            };
            let mut obj = json!({
                "name": c.name,
                "value": c.value,
                "domain": domain,
                "hostOnly": host_only,
                "path": c.path,
                "secure": c.secure,
                "httpOnly": c.http_only,
                "sameSite": same_site,
                "expires": c.expires,
            });
            if let Some(u) = c.url {
                obj["url"] = json!(u);
            }
            if let Some(pk) = c.partition_key {
                obj["partitionKey"] = json!(pk);
            }
            Some(obj)
        })
        .collect();

    #[derive(Deserialize)]
    struct Reply {
        #[serde(default)]
        imported: usize,
        #[serde(default)]
        rejected: usize,
    }
    const CEF_COOKIE_BATCH_SIZE: usize = 300;
    const CEF_COOKIE_BATCH_MAX_BYTES: usize = 512 * 1024;
    let mut total_imported = 0usize;
    let mut total_rejected = 0usize;
    for batch in cookies::build_cookie_batches(
        &cef_cookies,
        CEF_COOKIE_BATCH_SIZE,
        CEF_COOKIE_BATCH_MAX_BYTES,
    ) {
        let mut body = json!({ "cookies": batch });
        if let Some(sid) = space_id {
            body["spaceId"] = json!(sid);
        }
        let reply: Reply = cef_post_json("/v1/cookies/import", &body).await?;
        total_imported += reply.imported;
        total_rejected += reply.rejected;
    }
    result.imported = total_imported;
    result.failed += total_rejected;
    Ok(result)
}

/// Decrypts cookies strictly inside Rust (`crate::cookies`) and pushes them directly
/// into `herdr-pocket-cef`'s native `CookieManager` over authenticated loopback HTTP
/// in bounded batches so full multi-domain jars transfer cleanly.
#[tauri::command]
pub async fn cef_cookies_import(
    browser: String,
    profile: String,
    domains: Vec<String>,
    include_session: Option<bool>,
    space_id: Option<String>,
) -> Result<cookies::ImportResult, String> {
    if crate::trial_isolation::is_trial_isolated() { return Err("本地隔离试用包已禁用本机浏览器登录态导入".into()); }
    if crate::config::native().browser_cookie_import == "off" { return Err("设置里关闭了从其他浏览器导入 Cookie".into()); }
    let include_session = include_session.unwrap_or(true);
    let (plain_cookies, result) = tauri::async_runtime::spawn_blocking(move || {
        cookies::build_cdp_cookies_for_injection(&browser, &profile, domains, include_session)
    })
    .await
    .map_err(|e| e.to_string())??;

    // Push chunked cookie batches over loopback `/v1/cookies/import` so large jars stay well under CEF limits.
    import_cdp_payloads_to_cef(plain_cookies, result, space_id.as_deref()).await
}

use crate::local_term::prefixed_base64;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sha256_sums_lines() {
        let sample = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  herdr-pocket-cef-0.1.0-macos-arm64.tar.gz\n\
                      bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb *herdr-pocket-cef-0.1.0-windows-x64.zip\n";
        assert_eq!(
            parse_sha256_for_asset(sample, "herdr-pocket-cef-0.1.0-macos-arm64.tar.gz").as_deref(),
            Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
        );
        assert_eq!(
            parse_sha256_for_asset(sample, "herdr-pocket-cef-0.1.0-windows-x64.zip").as_deref(),
            Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
        );
        assert_eq!(parse_sha256_for_asset(sample, "missing.tar.gz"), None);
    }

    #[test]
    fn engine_version_order() {
        assert!(version_older("0.1.0", "0.1.1"));
        assert!(version_older("0.1.9", "0.2"));
        assert!(version_older("v0.1.0", "0.10.0"));
        assert!(!version_older("0.1.0", "0.1.0"));
        assert!(!version_older("0.2.0", "0.1.5"));
    }

    #[test]
    fn installed_engine_version_reads_marker_and_defaults_unmarked_installs() {
        let root = std::env::temp_dir().join(format!("hp-cef-ver-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        assert_eq!(installed_engine_version(&root), None, "nothing installed");

        let bin = binary_inside_root(&root);
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::write(&bin, b"#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(
            installed_engine_version(&root).as_deref(),
            Some(UNMARKED_ENGINE_VERSION)
        );

        fs::write(root.join(ENGINE_VERSION_MARKER), "0.0.9\n").unwrap();
        assert_eq!(installed_engine_version(&root).as_deref(), Some("0.0.9"));
        assert!(
            version_older("0.0.9", CEF_ENGINE_VERSION),
            "an older marked engine needs a download"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn mirror_list_has_direct_github_fallback() {
        let urls = mirror_urls("cef-v0.1.0", "herdr-pocket-cef-0.1.0-macos-arm64.tar.gz");
        assert!(urls.len() >= 4);
        assert!(urls
            .last()
            .unwrap()
            .starts_with("https://github.com/Crosery/atmamis/releases/download/cef-v0.1.0/"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn shm_reader_remaps_seamlessly_when_slot_grows() {
        use std::io::{Seek, SeekFrom};
        let dir = std::env::temp_dir().join(format!("hp-cef-shm-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file_path = dir.join("tab.bin");

        let write_frame = |f: &mut File,
                           slot_cap: usize,
                           generation: u32,
                           seq: u64,
                           active_slot: u32,
                           w: u32,
                           h: u32,
                           fill: u8| {
            let total = CEF_SHM_HEADER_BYTES + slot_cap * 2;
            if f.metadata().unwrap().len() < total as u64 {
                f.set_len(total as u64).unwrap();
            }
            let stride = w * 4;
            let pixels = vec![fill; (stride * h) as usize];
            let slot_off = CEF_SHM_HEADER_BYTES + (active_slot as usize) * slot_cap;
            f.seek(SeekFrom::Start(slot_off as u64)).unwrap();
            f.write_all(&pixels).unwrap();
            let mut hdr = [0u8; CEF_SHM_HEADER_BYTES];
            hdr[0..4].copy_from_slice(&CEF_SHM_MAGIC.to_le_bytes());
            hdr[4..8].copy_from_slice(&1u32.to_le_bytes());
            hdr[8..16].copy_from_slice(&seq.to_le_bytes());
            hdr[16..20].copy_from_slice(&active_slot.to_le_bytes());
            hdr[20..24].copy_from_slice(&w.to_le_bytes());
            hdr[24..28].copy_from_slice(&h.to_le_bytes());
            hdr[28..32].copy_from_slice(&200u32.to_le_bytes());
            hdr[32..36].copy_from_slice(&stride.to_le_bytes());
            hdr[36..40].copy_from_slice(&(slot_cap as u32).to_le_bytes());
            hdr[40..44].copy_from_slice(&generation.to_le_bytes());
            f.seek(SeekFrom::Start(0)).unwrap();
            f.write_all(&hdr).unwrap();
            f.sync_all().unwrap();
        };

        let mut f = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&file_path)
            .unwrap();

        // Initial small slot (64x64)
        write_frame(&mut f, 64 * 64 * 4, 1, 1, 0, 64, 64, 0xAA);
        let mut reader = mac_surface::test_open_shm(file_path.clone()).unwrap();
        let (seq1, w1, h1) = reader.test_read(0).expect("initial frame should decode");
        assert_eq!((seq1, w1, h1), (1, 64, 64));

        // Grow in place (128x128) into slot 1 with generation 2 — reader MUST auto-remap!
        write_frame(&mut f, 128 * 128 * 4, 2, 2, 1, 128, 128, 0x55);
        let (seq2, w2, h2) = reader
            .test_read(seq1)
            .expect("grown slot 1 frame should remap and decode without dropping frames");
        assert_eq!((seq2, w2, h2), (2, 128, 128));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cef_zoom_clamping_and_tab_id_validation() {
        assert_eq!(clamp_cef_zoom_factor(0.1), 0.25);
        assert_eq!(clamp_cef_zoom_factor(0.5), 0.5);
        assert_eq!(clamp_cef_zoom_factor(1.5), 1.5);
        assert_eq!(clamp_cef_zoom_factor(5.0), 3.0);
        assert_eq!(clamp_cef_zoom_factor(f64::NAN), 1.0);
        assert_eq!(clamp_cef_zoom_factor(f64::INFINITY), 1.0);

        assert_eq!(validate_cef_tab_id("cef-1").unwrap(), "cef-1");
        assert_eq!(validate_cef_tab_id(" ai-sp-1-p1 ").unwrap(), "ai-sp-1-p1");
        assert!(validate_cef_tab_id("").is_err());
        assert!(validate_cef_tab_id("../escape").is_err());
        assert!(validate_cef_tab_id("a/b").is_err());
        assert!(validate_cef_tab_id("a?q=1").is_err());
        assert!(validate_cef_tab_id("a#frag").is_err());
        assert!(validate_cef_tab_id("a%2fb").is_err());
        assert!(validate_cef_tab_id("a b").is_err());
        assert!(validate_cef_tab_id("a\r\nb").is_err());
    }

    #[test]
    fn status_needs_update_checks_live_health_version_and_disk_version() {
        // Stale live running health.version forces needs_update = true even when disk marker is current.
        assert!(status_needs_update(
            Some("0.1.0"),
            Some(CEF_ENGINE_VERSION),
            CEF_ENGINE_VERSION
        ));
        // Unmarked / older disk version forces needs_update = true when engine is stopped.
        assert!(status_needs_update(
            None,
            Some(UNMARKED_ENGINE_VERSION),
            CEF_ENGINE_VERSION
        ));
        // Both disk and live engine match required version -> no update needed.
        assert!(!status_needs_update(
            Some(CEF_ENGINE_VERSION),
            Some(CEF_ENGINE_VERSION),
            CEF_ENGINE_VERSION
        ));
        // Blank live version falls back to disk version without false positive.
        assert!(!status_needs_update(
            Some("   "),
            Some(CEF_ENGINE_VERSION),
            CEF_ENGINE_VERSION
        ));
        // Dev binary (downloaded_version = None) running an older engine still flags needs_update.
        assert!(status_needs_update(Some("0.1.0"), None, CEF_ENGINE_VERSION));
        assert!(!status_needs_update(None, None, CEF_ENGINE_VERSION));
    }

    #[test]
    fn installed_engine_satisfies_version_honors_explicit_and_live_versions() {
        // Default target 0.1.1: installed 0.1.1 + stopped -> satisfied.
        assert!(installed_engine_satisfies_version(
            Some("installed"),
            Some("0.1.1"),
            None,
            "0.1.1",
            false
        ));
        // Disk is 0.1.1 but live running process is stale 0.1.0 -> NOT satisfied.
        assert!(!installed_engine_satisfies_version(
            Some("installed"),
            Some("0.1.1"),
            Some("0.1.0"),
            "0.1.1",
            false
        ));
        // Explicit version request for 0.1.2 when 0.1.1 is installed -> NOT satisfied.
        assert!(!installed_engine_satisfies_version(
            Some("installed"),
            Some("0.1.1"),
            Some("0.1.1"),
            "0.1.2",
            true
        ));
        // Explicit version request matching installed & running -> satisfied.
        assert!(installed_engine_satisfies_version(
            Some("installed"),
            Some("0.1.1"),
            Some("0.1.1"),
            "0.1.1",
            true
        ));
        // Dev binary does not satisfy an explicit version download request.
        assert!(!installed_engine_satisfies_version(
            Some("dev"),
            None,
            None,
            "0.1.1",
            true
        ));
    }

    #[test]
    fn collect_stop_pids_targets_inherited_bridge_pid_and_removes_stale_bridge_file() {
        let self_pid = std::process::id();
        // Inherited engine surviving desktop restart: SPAWNED_PID is 0, bridge.pid is populated.
        assert_eq!(collect_stop_pids(0, Some(42424)), vec![42424]);
        // Deduplicates when spawned_pid == bridge.pid and filters invalid/self PIDs.
        assert_eq!(collect_stop_pids(55555, Some(55555)), vec![55555]);
        assert_eq!(collect_stop_pids(11111, Some(22222)), vec![11111, 22222]);
        assert_eq!(collect_stop_pids(0, Some(1)), Vec::<u32>::new());
        assert_eq!(collect_stop_pids(self_pid, Some(self_pid)), Vec::<u32>::new());

        let dir = std::env::temp_dir().join(format!("hp-cef-bridge-stop-{}", self_pid));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let bridge_file = dir.join(CEF_BRIDGE_FILENAME);
        fs::write(&bridge_file, r#"{"pid":42424,"controlPort":9999,"token":"abc"}"#).unwrap();
        assert!(bridge_file.exists());
        remove_stale_bridge_file(&bridge_file);
        assert!(
            !bridge_file.exists(),
            "stale cef-bridge.json must be removed on stop"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_swap_install_dir_replaces_and_rolls_back_on_failure() {
        let base = std::env::temp_dir().join(format!("hp-cef-swap-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("cef-browser");
        let stage = base.join("stage");

        // 1. Atomic upgrade replaces existing install and cleans up backup directory.
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join(ENGINE_VERSION_MARKER), "0.1.0").unwrap();
        fs::create_dir_all(&stage).unwrap();
        fs::write(stage.join(ENGINE_VERSION_MARKER), "0.1.1").unwrap();

        swap_install_dir_atomic(&stage, &root).expect("atomic swap should succeed");
        assert_eq!(
            fs::read_to_string(root.join(ENGINE_VERSION_MARKER)).unwrap(),
            "0.1.1"
        );
        assert!(!stage.exists());
        let backup = root.with_file_name(format!("cef-browser.backup-{}", std::process::id()));
        assert!(!backup.exists(), "backup directory should be cleaned after swap");

        // 2. Rollback preserves working install when swap fails (e.g. stage directory removed/unrenameable).
        let missing_stage = base.join("missing-stage");
        assert!(swap_install_dir_atomic(&missing_stage, &root).is_err());
        assert_eq!(
            fs::read_to_string(root.join(ENGINE_VERSION_MARKER)).unwrap(),
            "0.1.1",
            "existing install must remain intact when stage is missing"
        );

        // Simulate rename failure after backup by staging a non-existent path inside a file-blocked swap:
        // Replace stage with a directory, make root exist, and verify rollback when destination parent is read-only or stage is missing.
        // Here we directly verify rollback when `stage_dir == backup_dir` (moves root -> backup, then fails renaming backup? No, test with a broken symlink target or missing subpath).
        // Better: create a file as `stage_dir` inside a non-empty root? On POSIX rename(file, non-empty-dir) fails, and after moving root -> backup_dir, rename(dir_with_same_path_as_root_parent) fails with EINVAL!
        let rollback_stage = base.clone(); // Renaming ancestor directory `base` into child `base/cef-browser` always fails with EINVAL!
        let err = swap_install_dir_atomic(&rollback_stage, &root).unwrap_err();
        assert!(err.contains("安装 CEF 目录失败"), "unexpected err: {err}");
        assert!(
            root.exists(),
            "working install directory must be rolled back after rename failure"
        );
        assert_eq!(
            fs::read_to_string(root.join(ENGINE_VERSION_MARKER)).unwrap(),
            "0.1.1",
            "rolled-back install must retain prior files"
        );
        assert!(!backup.exists(), "backup directory must be moved back to root");

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn spawn_crash_loop_backoff_escalates_enforces_cooldown_and_resets() {
        let mut backoff = SpawnBackoffState::default();
        let t0 = Instant::now();
        assert!(backoff.check_cooldown(t0).is_ok());

        // Consecutive failures escalate exponentially (1.5s, 3s, 6s, 12s, 24s, 48s, 60s cap).
        let d1 = backoff.record_failure(t0, "exit 1".into());
        assert_eq!(d1, Duration::from_millis(1_500));
        assert!(
            backoff.check_cooldown(t0 + Duration::from_millis(500)).is_err(),
            "must reject spawn attempts while inside active cooldown"
        );
        assert!(
            backoff.check_cooldown(t0 + Duration::from_millis(1_500)).is_ok(),
            "must allow retry once cooldown expires"
        );

        let d2 = backoff.record_failure(t0, "exit 1".into());
        let d3 = backoff.record_failure(t0, "exit 1".into());
        assert_eq!(d2, Duration::from_millis(3_000));
        assert_eq!(d3, Duration::from_millis(6_000));

        let mut last = d3;
        for _ in 0..8 {
            last = backoff.record_failure(t0, "crash loop".into());
        }
        assert_eq!(
            last,
            Duration::from_millis(MAX_SPAWN_BACKOFF_MS),
            "backoff must cap at MAX_SPAWN_BACKOFF_MS"
        );

        // Healthy start resets failure count and clears cooldown immediately.
        backoff.reset_backoff();
        assert_eq!(backoff.consecutive_failures, 0);
        assert!(backoff.check_cooldown(t0).is_ok());
    }

    #[test]
    fn cef_engine_launch_args_enforce_mute_audio_by_default_unless_explicitly_unmuted() {
        let base = std::env::temp_dir().join("hp-cef-args-test");
        let default_args = build_cef_engine_launch_args(
            &base.join("cfg"),
            &base.join("data"),
            &base.join("cfg/cef-bridge.json"),
            &base.join("profile"),
            &base.join("shm"),
            4242,
            None,
        );
        assert!(
            default_args.iter().any(|a| a == "--mute-audio"),
            "CEF AI browser engine must pass --mute-audio by default"
        );

        let falsy_env_args = build_cef_engine_launch_args(
            &base.join("cfg"),
            &base.join("data"),
            &base.join("cfg/cef-bridge.json"),
            &base.join("profile"),
            &base.join("shm"),
            4242,
            Some("0"),
        );
        assert!(
            falsy_env_args.iter().any(|a| a == "--mute-audio"),
            "non-'1' HERDR_POCKET_BROWSER_UNMUTE must keep --mute-audio enabled"
        );

        let unmuted_args = build_cef_engine_launch_args(
            &base.join("cfg"),
            &base.join("data"),
            &base.join("cfg/cef-bridge.json"),
            &base.join("profile"),
            &base.join("shm"),
            4242,
            Some("1"),
        );
        assert!(
            !unmuted_args.iter().any(|a| a == "--mute-audio"),
            "explicit HERDR_POCKET_BROWSER_UNMUTE=1 must omit --mute-audio"
        );
    }
}

#[cfg(test)]
#[path = "../tests/support/cef_versions.rs"]
mod version_properties;
