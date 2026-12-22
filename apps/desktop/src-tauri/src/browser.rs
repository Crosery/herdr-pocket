//! The built-in browser: web pages shown inside the main window as child
//! webviews (`Window::add_child`, tauri feature `unstable`), one per panel id
//! the UI picks. A panel is created on the first `browser_open` for its id,
//! only shown and moved on later ones (the UI remounts its view), and destroyed
//! on `browser_close`. Bounds are CSS pixels relative to the window's content.
//!
//! Pages get their own cookie store, apart from the app's: macOS 14+ a
//! persistent `WKWebsiteDataStore` of their own (WebKit keeps it under
//! ~/Library/WebKit/<bundle id>/), macOS 11–13 a non-persistent one (cookies
//! last until the last panel closes), Windows/Linux a WebView2/WebKit data
//! folder under the app's data folder (WebView2 starts a second browser
//! process group for it, only while a panel is open).
//!
//! Remote pages cannot call the app's commands (Tauri only lets local origins
//! do that), so a panel must never load the app's own origin: only http(s)
//! to other origins and about:blank load; window.open goes to the system browser.
//!
//! Native views draw above the React UI: the UI hides panels while a dialog or
//! menu covers them (`browser_set_visible`).

use crate::logging;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::webview::{DownloadEvent, NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Url, Webview, WebviewBuilder,
    WebviewUrl,
};

/// To the main window: `{ id, kind: "url" | "title" | "loading" | "loaded" | "error" | "download", url?, title?, error?, ok?, path? }`.
pub const EVENT: &str = "browser://event";
/// Guest -> host push channel for isolated Element Grab & live Pin clicks.
pub const GUEST_EVENT: &str = "browser://guest-event";
const GUEST_TITLE_PREFIX: &str = "\u{200B}__HP_GUEST__:";
#[cfg(target_os = "macos")]
const GUEST_HANDLER_NAME: &str = "hpGuest";
const PREFIX: &str = "browser-";
const MAX_PANELS: usize = 24;
const NEW_WINDOW_DEDUPE_MS: u64 = 450;
const MAX_DOWNGRADE_RETRIES: u32 = 1;
const MIN_ZOOM_FACTOR: f64 = 0.25;
const MAX_ZOOM_FACTOR: f64 = 3.0;
const MAX_SCREENSHOT_WIDTH_PT: f64 = 2560.0;
const MIN_PANEL_BOUND_PT: f64 = 64.0;
const DEFAULT_OPEN_WIDTH_PT: f64 = 1024.0;
const DEFAULT_OPEN_HEIGHT_PT: f64 = 680.0;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MIN_SNAPSHOT_WIDTH_PT: f64 = 120.0;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MIN_SNAPSHOT_HEIGHT_PT: f64 = 80.0;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MIN_SNAPSHOT_ASPECT: f64 = 0.25;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MAX_SNAPSHOT_ASPECT: f64 = 5.0;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MIN_SNAPSHOT_PIXEL_WIDTH: usize = 64;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const MIN_SNAPSHOT_PIXEL_HEIGHT: usize = 40;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const SNAPSHOT_FLAT_STD_THRESHOLD: f64 = 4.5;
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const SNAPSHOT_FLAT_DOMINANT_THRESHOLD: f64 = 0.97;
static GUEST_TOKEN_SEQ: AtomicU64 = AtomicU64::new(1);
static DISPLAY_REFRESH_RATE_HZ: AtomicU32 = AtomicU32::new(60);

/// Clamps raw display refresh rate (Hz) from `NSScreen.maximumFramesPerSecond` or monitor APIs
/// into a sane `[30, 240]` range, falling back to `60` on invalid/non-positive values.
pub fn clamp_display_refresh_rate_hz(raw_hz: i64) -> u32 {
    if raw_hz <= 0 {
        return 60;
    }
    raw_hz.clamp(30, 240) as u32
}

/// Returns the most recently probed display refresh rate (Hz) of the main window's screen.
pub fn cached_display_refresh_rate_hz() -> u32 {
    DISPLAY_REFRESH_RATE_HZ.load(Ordering::Relaxed).clamp(30, 240)
}

/// Returns true only when `next` differs from `prev` by more than `0.5pt` on any axis,
/// preventing redundant AppKit relayouts and white-flash frame churn during steady-state renders.
pub fn bounds_changed_significantly(prev: Option<(f64, f64, f64, f64)>, next: Rect) -> bool {
    let Some((px, py, pw, ph)) = prev else {
        return true;
    };
    (px - next.x).abs() > 0.5
        || (py - next.y).abs() > 0.5
        || (pw - next.width).abs() > 0.5
        || (ph - next.height).abs() > 0.5
}

/// Extends `bounds_changed_significantly` with the AppKit superview height (`parent_h`),
/// because a vertical window resize shifts `appkit_y = parent_h - y - height` even when
/// CSS `(x, y, width, height)` did not change.
pub fn bounds_or_parent_changed_significantly(
    prev: Option<(f64, f64, f64, f64, f64)>,
    next: Rect,
    parent_h: f64,
) -> bool {
    let Some((px, py, pw, ph, p_parent_h)) = prev else {
        return true;
    };
    bounds_changed_significantly(Some((px, py, pw, ph)), next)
        || (p_parent_h - parent_h).abs() > 0.5
}
/// The panels' own WKWebsiteDataStore (macOS 14+); any fixed UUID works, it only has to stay the same.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const DATA_STORE_ID: [u8; 16] = [
    0x6b, 0x2f, 0x0e, 0x4d, 0x93, 0x1a, 0x4c, 0x2b, 0x9e, 0x51, 0x7d, 0x30, 0xa4, 0x18, 0xc6, 0x57,
];
/// Written when browsing data should go but no panel is open to clear it; done when the next one opens.
const CLEAR_PENDING: &str = "browser-clear-pending";
/// The User-Agent the panels' HTTP cache was filled under.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const CACHE_UA: &str = "browser-cache-ua";
const REFUSED: &str = "内置浏览器只能打开 http 和 https 网页";

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct NavOp {
    pub url: Option<String>,
    pub back: Option<bool>,
    pub forward: Option<bool>,
    pub reload: Option<bool>,
    pub stop: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PanelInfo {
    pub id: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserGuestPinRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserGuestPin {
    pub id: String,
    pub badge: u32,
    pub selector: String,
    pub rect_page: BrowserGuestPinRect,
    #[serde(default)]
    pub is_fixed: bool,
    #[serde(default)]
    pub comment_preview: Option<String>,
    #[serde(default)]
    pub intent: Option<String>,
    #[serde(default)]
    pub active: bool,
}

fn default_find_forward() -> bool {
    true
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserFindOptions {
    #[serde(default = "default_find_forward")]
    pub forward: bool,
    #[serde(default)]
    pub find_next: bool,
    #[serde(default)]
    pub match_case: bool,
    #[serde(default)]
    pub clear: bool,
}

impl Default for BrowserFindOptions {
    fn default() -> Self {
        Self {
            forward: true,
            find_next: false,
            match_case: false,
            clear: false,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrowserFindResult {
    pub active_match_ordinal: u32,
    pub matches: u32,
}

#[derive(Debug, Clone)]
struct PanelState {
    guest_token: String,
    grab_mode: String,
    pins: Vec<BrowserGuestPin>,
    color_scheme: String,
    last_non_downgrade_url: Option<Url>,
    downgrade_retry_count: u32,
    last_bounds: Option<(f64, f64, f64, f64, f64)>,
}

impl PanelState {
    fn new() -> Self {
        Self {
            guest_token: generate_guest_token(),
            grab_mode: "off".to_string(),
            pins: Vec::new(),
            color_scheme: "match".to_string(),
            last_non_downgrade_url: None,
            downgrade_retry_count: 0,
            last_bounds: None,
        }
    }
}

fn panel_states() -> &'static Mutex<HashMap<String, PanelState>> {
    static STATES: OnceLock<Mutex<HashMap<String, PanelState>>> = OnceLock::new();
    STATES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn generate_guest_token() -> String {
    let mut seed = Vec::with_capacity(64);
    #[cfg(unix)]
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let mut buf = [0u8; 32];
        if f.read_exact(&mut buf).is_ok() {
            seed.extend_from_slice(&buf);
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    seed.extend_from_slice(&nanos.to_le_bytes());
    seed.extend_from_slice(&std::process::id().to_le_bytes());
    let seq = GUEST_TOKEN_SEQ.fetch_add(1, Ordering::Relaxed);
    seed.extend_from_slice(&seq.to_le_bytes());
    let digest = Sha256::digest(&seed);
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

fn ensure_panel_token(id: &str) -> String {
    let mut guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
    guard
        .entry(id.to_string())
        .or_insert_with(PanelState::new)
        .guest_token
        .clone()
}

fn remove_panel_state(id: &str) {
    let mut guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
    guard.remove(id);
}

fn clamp_rect_logical(rect: Rect) -> Rect {
    let (pos, size) = clamp(rect);
    Rect {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    }
}

/// Clears the cached logical bounds for `id` so the next `apply_panel_bounds_atomic`
/// (e.g. after hide/show, reopen, or DevTools detach) always applies the live frame.
pub(crate) fn invalidate_panel_bounds(id: &str) {
    if let Ok(mut guard) = panel_states().lock() {
        if let Some(st) = guard.get_mut(id) {
            st.last_bounds = None;
        }
    }
}

/// Records the most recently applied clamped logical bounds + superview height for `id`.
pub(crate) fn record_panel_bounds(id: &str, rect: Rect, parent_h: f64) {
    let clamped = clamp_rect_logical(rect);
    if let Ok(mut guard) = panel_states().lock() {
        if let Some(st) = guard.get_mut(id) {
            st.last_bounds = Some((clamped.x, clamped.y, clamped.width, clamped.height, parent_h));
        }
    }
}

/// Returns `true` when `rect` (after logical clamping) or `parent_h` differs from the cached
/// bounds for `id`, or when no bounds are cached (fresh panel / post-hide / post-reopen).
/// Returns `false` for unchanged logical bounds to short-circuit redundant AppKit `setFrame:` / `CATransaction`.
pub(crate) fn should_apply_panel_bounds_update(id: &str, rect: Rect, parent_h: f64) -> bool {
    let clamped = clamp_rect_logical(rect);
    let prev = panel_states()
        .lock()
        .ok()
        .and_then(|g| g.get(id).and_then(|s| s.last_bounds));
    bounds_or_parent_changed_significantly(prev, clamped, parent_h)
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn is_bilibili_downgrade_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    let host_lower = host.to_ascii_lowercase();
    if host_lower != "bilibili.com" && !host_lower.ends_with(".bilibili.com") {
        return false;
    }
    let path_lower = url.path().to_ascii_lowercase();
    let trimmed = path_lower.trim_end_matches('/');
    trimmed == "/blackboard/fe/activity-cjjbuad7xw.html"
}

fn is_generic_downgrade_path(path_lower: &str) -> bool {
    let trimmed = path_lower.trim_end_matches('/');
    matches!(
        trimmed,
        "/unsupported-browser"
            | "/unsupported-browser.html"
            | "/low-version"
            | "/low-version.html"
            | "/browser-unsupported"
            | "/browser-unsupported.html"
            | "/upgrade-browser"
            | "/upgrade-browser.html"
            | "/outdated-browser"
            | "/outdated-browser.html"
            | "/browser-upgrade"
            | "/browser-upgrade.html"
    )
}

fn is_legacy_ua_downgrade_url(url: &Url) -> bool {
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    is_bilibili_downgrade_url(url) || is_generic_downgrade_path(&url.path().to_ascii_lowercase())
}

/// Detects known legacy-UA "browser version too old" bounce URLs (such as Bilibili's
/// `activity-CjJbuaD7Xw.html` or `/unsupported-browser?redirect=...`) and returns the clean
/// recovery target URL. Returns `None` for normal web pages.
pub(crate) fn recover_legacy_ua_url(url: &Url) -> Option<Url> {
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    if is_bilibili_downgrade_url(url) {
        return Url::parse("https://www.bilibili.com/").ok();
    }
    if !is_generic_downgrade_path(&url.path().to_ascii_lowercase()) {
        return None;
    }
    const REDIRECT_KEYS: &[&str] = &[
        "redirect",
        "from",
        "return_url",
        "returnurl",
        "target",
        "url",
        "next",
    ];
    for wanted_key in REDIRECT_KEYS {
        for (k, v) in url.query_pairs() {
            if !k.eq_ignore_ascii_case(wanted_key) {
                continue;
            }
            let raw = v.trim();
            if raw.is_empty() {
                continue;
            }
            let parsed = if raw.starts_with('/') && !raw.starts_with("//") {
                url.join(raw).ok()
            } else {
                Url::parse(raw).ok()
            };
            if let Some(cand) = parsed {
                if matches!(cand.scheme(), "http" | "https")
                    && cand.host_str().is_some()
                    && !is_legacy_ua_downgrade_url(&cand)
                {
                    return Some(cand);
                }
            }
        }
    }
    let mut root = url.clone();
    root.set_path("/");
    root.set_query(None);
    root.set_fragment(None);
    Some(root)
}

fn note_non_downgrade_start(id: &str, url: &Url) {
    if url.as_str() == "about:blank" || is_legacy_ua_downgrade_url(url) {
        return;
    }
    let mut guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
    let entry = guard.entry(id.to_string()).or_insert_with(PanelState::new);
    entry.last_non_downgrade_url = Some(url.clone());
}

fn note_non_downgrade_finished(id: &str, url: &Url) {
    if url.as_str() == "about:blank" || is_legacy_ua_downgrade_url(url) {
        return;
    }
    let mut guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
    let entry = guard.entry(id.to_string()).or_insert_with(PanelState::new);
    entry.last_non_downgrade_url = Some(url.clone());
    entry.downgrade_retry_count = 0;
}

fn try_begin_downgrade_recovery(id: &str, recovered: &Url) -> Option<Url> {
    let mut guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
    let entry = guard.entry(id.to_string()).or_insert_with(PanelState::new);
    if entry.downgrade_retry_count >= MAX_DOWNGRADE_RETRIES {
        return None;
    }
    entry.downgrade_retry_count += 1;
    let target = entry
        .last_non_downgrade_url
        .as_ref()
        .filter(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.as_str() != "about:blank"
                && !is_legacy_ua_downgrade_url(u)
        })
        .cloned()
        .unwrap_or_else(|| recovered.clone());
    Some(target)
}

fn clamp_zoom_factor(factor: f64) -> f64 {
    if !factor.is_finite() {
        1.0
    } else {
        factor.clamp(MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR)
    }
}

/// The page's id for a panel ("panel-web", "w:k3x9") becomes the webview label `browser-<id>`.
/// Letters, digits, `-`, `_` and `:` only: all allowed in Tauri labels, no path characters.
fn label_for(id: &str) -> Result<String, String> {
    let ok = !id.is_empty()
        && id.len() <= 32
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ':'));
    if ok {
        Ok(format!("{PREFIX}{id}"))
    } else {
        Err("浏览器页面的编号不对".into())
    }
}

fn panels(app: &AppHandle) -> Vec<Webview> {
    app.webviews()
        .into_iter()
        .filter(|(label, _)| label.starts_with(PREFIX))
        .map(|(_, w)| w)
        .collect()
}

fn panel(app: &AppHandle, id: &str) -> Result<Webview, String> {
    let label = label_for(id)?;
    app.get_webview(&label)
        .ok_or_else(|| "这个浏览器页面已经关闭".to_string())
}

/// Any open panel: they all share one cookie store, so cookies set on one reach all.
pub fn webview(app: &AppHandle) -> Option<Webview> {
    panels(app).into_iter().next()
}

fn emit(app: &AppHandle, id: &str, kind: &str, extra: Value) {
    let mut payload = json!({ "id": id, "kind": kind });
    if let (Some(p), Value::Object(m)) = (payload.as_object_mut(), extra) {
        p.extend(m);
    }
    let _ = app.emit_to("main", EVENT, payload);
}

/// http(s) to anywhere except the app's own origins, scoped pocket-local preview capabilities, and about:blank.
pub fn allowed(url: &Url, app_dev_url: Option<&Url>) -> bool {
    match url.scheme() {
        "pocket-local" => {
            url.host_str()
                .map(|h| h.eq_ignore_ascii_case("localhost"))
                .unwrap_or(false)
                && url.path().starts_with("/cap/")
        }
        "http" | "https" => {
            let host = url.host_str().unwrap_or_default().to_ascii_lowercase();
            if host == "pocket-local.localhost" {
                return url.scheme() == "http" && url.path().starts_with("/cap/");
            }
            // tauri.localhost: the app itself on Windows/Linux; ipc./asset.localhost: its protocols.
            if matches!(
                host.as_str(),
                "tauri.localhost" | "ipc.localhost" | "asset.localhost"
            ) {
                return false;
            }
            match app_dev_url {
                Some(dev) => url.origin() != dev.origin(),
                None => true,
            }
        }
        "about" => url.as_str() == "about:blank",
        _ => false,
    }
}

fn dev_url(app: &AppHandle) -> Option<Url> {
    if cfg!(debug_assertions) {
        app.config().build.dev_url.clone()
    } else {
        None
    }
}

/// What was typed in the address bar: a URL, a host name, or words to search for.
pub fn normalize_input(input: &str, engine: &str) -> Option<String> {
    let t = input.trim();
    if t.is_empty() {
        return None;
    }
    if let Ok(u) = Url::parse(t) {
        if matches!(u.scheme(), "http" | "https")
            || (u.scheme() == "pocket-local"
                && u.host_str().map(|h| h.eq_ignore_ascii_case("localhost")).unwrap_or(false)
                && u.path().starts_with("/cap/"))
        {
            return Some(u.to_string());
        }
        if u.as_str().eq_ignore_ascii_case("about:blank") {
            return Some("about:blank".to_string());
        }
    }
    let is_ipv6_loopback =
        t == "[::1]" || t.starts_with("[::1]:") || t.starts_with("[::1]/");
    let looks_like_host = !t.contains(char::is_whitespace)
        && (is_ipv6_loopback
            || ((t.contains('.') || t.starts_with("localhost"))
                && !t.starts_with('.')
                && !t.ends_with('.')));
    if looks_like_host {
        let scheme = if t.starts_with("localhost")
            || t.starts_with("127.")
            || t.starts_with("[::1]")
        {
            "http"
        } else {
            "https"
        };
        if let Ok(u) = Url::parse(&format!("{scheme}://{t}")) {
            return Some(u.to_string());
        }
    }
    let base = match engine {
        "google" => "https://www.google.com/search?q=",
        "baidu" => "https://www.baidu.com/s?wd=",
        "duckduckgo" => "https://duckduckgo.com/?q=",
        _ => "https://www.bing.com/search?q=",
    };
    let q: String = url::form_urlencoded::byte_serialize(t.as_bytes()).collect();
    Some(format!("{base}{q}"))
}

fn config_str(pointer: &str) -> Option<String> {
    crate::config::read()
        .raw
        .pointer(pointer)
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Modern Chrome User-Agent so sites don't block embedded WKWebView/WebKit with "浏览器版本过低".
fn modern_chrome_user_agent() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    }
    #[cfg(windows)]
    {
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36"
    }
}

/// Reloads open browser panels whose current host matches any imported cookie domain.
pub fn reload_matching_panels(app: &AppHandle, wanted: &[String]) {
    let all = wanted.iter().any(|w| w == "*");
    for w in panels(app) {
        let should_reload = if all {
            true
        } else if let Ok(u) = w.url() {
            u.host_str()
                .is_some_and(|host| crate::cookies::domain_matches(host, wanted))
        } else {
            false
        };
        if should_reload {
            let _ = w.eval("window.location.reload()");
        }
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn macos_major() -> isize {
    objc2_foundation::NSProcessInfo::processInfo()
        .operatingSystemVersion()
        .majorVersion
}

/// `persistent`, or `session` where imported cookies only last until the last panel closes (macOS 11–13).
pub fn store_kind() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        if macos_major() >= 14 {
            "persistent"
        } else {
            "session"
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        "persistent"
    }
}

/// Where the panels keep cookies and cache on disk (for sizes and clearing).
pub fn data_dir(app: &AppHandle) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        // WebKit keeps identified stores under ~/Library/WebKit/<bundle id>/WebsiteDataStore/<UUID>.
        let uuid = DATA_STORE_ID
            .iter()
            .enumerate()
            .map(|(i, b)| {
                if matches!(i, 4 | 6 | 8 | 10) {
                    format!("-{b:02X}")
                } else {
                    format!("{b:02X}")
                }
            })
            .collect::<String>();
        let home = std::env::var_os("HOME").map(PathBuf::from)?;
        let p = home
            .join("Library/WebKit")
            .join(&app.config().identifier)
            .join("WebsiteDataStore")
            .join(uuid);
        p.exists().then_some(p)
    }
    #[cfg(not(target_os = "macos"))]
    {
        app.path()
            .app_local_data_dir()
            .ok()
            .map(|d| d.join("browser-data"))
    }
}

fn pending_marker(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|d| d.join(CLEAR_PENDING))
}

/// WebKit follows a cached redirect with the request it stored, User-Agent included: a redirect cached
/// under another UA (builds before v0.2.5 sent WebKit's bare one) keeps sending it after a restart, and
/// sites that sniff it on the redirect target answer "浏览器版本过低".
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn cache_ua_stale(recorded: Option<&str>) -> bool {
    recorded.map(str::trim) != Some(modern_chrome_user_agent())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn cache_ua_marker(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|d| d.join(CACHE_UA))
}

fn record_cache_ua(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if let Some(p) = cache_ua_marker(app) {
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let _ = std::fs::write(p, modern_chrome_user_agent());
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// The persistent store's HTTP cache was filled under another UA (macOS 11–13 panels are incognito).
fn http_cache_needs_reset(app: &AppHandle) -> bool {
    #[cfg(target_os = "macos")]
    {
        if macos_major() < 14 {
            return false;
        }
        let recorded = cache_ua_marker(app).and_then(|p| std::fs::read_to_string(p).ok());
        cache_ua_stale(recorded.as_deref())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        false
    }
}

/// Drops the HTTP disk, memory, and fetch caches (cookies and logins stay), re-asserts
/// `customUserAgent`, and then loads `target`.
fn reset_http_cache_then_load(app: &AppHandle, w: &Webview, target: Url) {
    #[cfg(target_os = "macos")]
    {
        let next = (app.clone(), w.clone(), target.clone());
        let res = w.with_webview(move |platform| {
            use objc2_foundation::{NSDate, NSSet, NSString};
            // SAFETY: wry's WKWebView, on the main thread (with_webview runs there).
            let wk = unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
            let store = unsafe { wk.configuration().websiteDataStore() };
            let types = NSSet::from_slice(&[
                unsafe { objc2_web_kit::WKWebsiteDataTypeDiskCache },
                unsafe { objc2_web_kit::WKWebsiteDataTypeMemoryCache },
                unsafe { objc2_web_kit::WKWebsiteDataTypeFetchCache },
            ]);
            let pending = std::cell::Cell::new(Some(next));
            let done = block2::RcBlock::new(move || {
                if let Some((app, w, target)) = pending.take() {
                    record_cache_ua(&app);
                    logging::info(
                        "browser",
                        "http cache reset for the user agent",
                        Value::Null,
                    );
                    let _ = w.with_webview(move |platform| {
                        let wk = unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
                        let ua = NSString::from_str(modern_chrome_user_agent());
                        unsafe { wk.setCustomUserAgent(Some(&ua)) };
                    });
                    let _ = w.navigate(target);
                }
            });
            unsafe {
                store.removeDataOfTypes_modifiedSince_completionHandler(
                    &types,
                    &NSDate::distantPast(),
                    &done,
                )
            };
        });
        if res.is_ok() {
            return;
        }
    }
    let _ = app;
    let _ = w.navigate(target);
}

/// Clears all browsing data for a pending clear request, then chains navigation to `target`
/// strictly inside the async completion handler on macOS (avoiding a fire-and-forget race).
fn clear_all_browsing_data_then_load(app: &AppHandle, w: &Webview, target: Url) {
    #[cfg(target_os = "macos")]
    {
        let next = (app.clone(), w.clone(), target.clone());
        let res = w.with_webview(move |platform| {
            use objc2_foundation::{NSDate, NSString};
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                if let Some((app, w, target)) = Some(next) {
                    if let Some(p) = pending_marker(&app) {
                        let _ = std::fs::remove_file(p);
                    }
                    record_cache_ua(&app);
                    let _ = w.navigate(target);
                }
                return;
            };
            let wk = unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
            let store = unsafe { wk.configuration().websiteDataStore() };
            let types = unsafe { objc2_web_kit::WKWebsiteDataStore::allWebsiteDataTypes(mtm) };
            let pending = std::cell::Cell::new(Some(next));
            let done = block2::RcBlock::new(move || {
                if let Some((app, w, target)) = pending.take() {
                    if let Some(p) = pending_marker(&app) {
                        let _ = std::fs::remove_file(p);
                    }
                    logging::info("browser", "pending browsing data cleared", Value::Null);
                    record_cache_ua(&app);
                    let _ = w.with_webview(move |platform| {
                        let wk = unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
                        let ua = NSString::from_str(modern_chrome_user_agent());
                        unsafe { wk.setCustomUserAgent(Some(&ua)) };
                    });
                    let _ = w.navigate(target);
                }
            });
            unsafe {
                store.removeDataOfTypes_modifiedSince_completionHandler(
                    &types,
                    &NSDate::distantPast(),
                    &done,
                )
            };
        });
        if res.is_ok() {
            return;
        }
    }
    let _ = w.clear_all_browsing_data();
    if let Some(p) = pending_marker(app) {
        let _ = std::fs::remove_file(p);
    }
    logging::info("browser", "pending browsing data cleared", Value::Null);
    record_cache_ua(app);
    let _ = w.navigate(target);
}

fn unique_download_path(dir: &Path, name: &str) -> PathBuf {
    let clean: String = name
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let clean = if clean.trim().is_empty() || clean.starts_with('.') {
        format!("download{clean}")
    } else {
        clean
    };
    let first = dir.join(&clean);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match clean.rfind('.') {
        Some(i) if i > 0 => (clean.get(..i).unwrap_or(clean.as_str()), clean.get(i..).unwrap_or("")),
        _ => (clean.as_str(), ""),
    };
    (1..1000)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

static NEW_WINDOW_DEDUPE: OnceLock<Mutex<HashMap<String, (String, Instant)>>> = OnceLock::new();

fn new_window_dedupe() -> &'static Mutex<HashMap<String, (String, Instant)>> {
    NEW_WINDOW_DEDUPE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn should_dedupe_new_window(panel_id: &str, url: &str) -> bool {
    let Ok(mut map) = new_window_dedupe().lock() else {
        return false;
    };
    let now = Instant::now();
    if let Some((prev_url, at)) = map.get(panel_id) {
        if prev_url == url && now.duration_since(*at) < Duration::from_millis(NEW_WINDOW_DEDUPE_MS) {
            return true;
        }
    }
    map.insert(panel_id.to_string(), (url.to_string(), now));
    if map.len() > 64 {
        map.retain(|_, (_, at)| now.duration_since(*at) < Duration::from_secs(5));
    }
    false
}

/// Validates, deduplicates, logs, and routes a `target="_blank"` / `window.open` URL to an
/// in-app browser subtab. `about:blank` is ignored silently so two-step `window.open()` +
/// `win.location = url` flows never flash a spurious error banner.
pub(crate) fn route_new_window_url(
    app: &AppHandle,
    panel_id: &str,
    raw_url: &str,
    dev: Option<&Url>,
) -> bool {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("about:blank") {
        return false;
    }
    let Ok(u) = Url::parse(trimmed) else {
        return false;
    };
    if matches!(u.scheme(), "http" | "https") && allowed(&u, dev) {
        if should_dedupe_new_window(panel_id, u.as_str()) {
            return true;
        }
        logging::info(
            "browser",
            "popup routed to in-app subtab",
            json!({ "id": panel_id, "origin": crate::net::origin(u.as_str()) }),
        );
        emit(app, panel_id, "new_window", json!({ "url": u.as_str() }));
        true
    } else {
        emit(app, panel_id, "error", json!({ "error": REFUSED }));
        false
    }
}

/// Page-world initialization script injected into every native browser frame.
/// Keeps `window.chrome` shim and wraps `window.open` (including the two-step `const w = window.open(); w.location = url`
/// pattern) to dispatch `__hp_open_popup__` for the isolated `defaultClientWorld` listener.
pub(crate) fn page_world_init_script() -> &'static str {
    r#"(function(){
if(!window.chrome){window.chrome={runtime:{}};}
if(window.__hpPopupOpenHooked)return;
window.__hpPopupOpenHooked=true;
var origOpen=typeof window.open==="function"?window.open.bind(window):null;
var isMac=/Mac/i.test(navigator.platform||"");
function resolveHttp(raw){
  if(raw==null)return "";
  var s=String(raw).trim();
  if(!s||s==="about:blank"||/^javascript:/i.test(s))return "";
  try{
    var u=new URL(s,document.baseURI||location.href);
    if(u.protocol==="http:"||u.protocol==="https:")return u.href;
  }catch(_){}
  return "";
}
function notifyPopup(href){
  try{window.dispatchEvent(new CustomEvent("__hp_open_popup__",{detail:href}));}catch(_){}
}
function makeStub(){
  var closed=false;
  var curHref="about:blank";
  var loc={
    get href(){return curHref;},
    set href(v){var h=resolveHttp(v);if(h){curHref=h;notifyPopup(h);}},
    assign:function(v){var h=resolveHttp(v);if(h){curHref=h;notifyPopup(h);}},
    replace:function(v){var h=resolveHttp(v);if(h){curHref=h;notifyPopup(h);}},
    reload:function(){},
    toString:function(){return curHref;}
  };
  var stub={
    get closed(){return closed;},
    opener:window,
    focus:function(){},
    blur:function(){},
    close:function(){closed=true;},
    postMessage:function(){},
    get location(){return loc;},
    set location(v){var h=resolveHttp(v);if(h){curHref=h;notifyPopup(h);}}
  };
  return stub;
}
window.open=function(url,target,features){
  var t=target==null?"":String(target).trim().toLowerCase();
  if(t==="_self"){
    var selfHref=resolveHttp(url);
    if(selfHref){location.href=selfHref;return window;}
  }
  var href=resolveHttp(url);
  if(href){
    notifyPopup(href);
    if(!isMac&&origOpen){try{origOpen(href,target,features);}catch(_){}}
    return makeStub();
  }
  if(!url||String(url).trim()===""||String(url).trim().toLowerCase()==="about:blank"){
    return makeStub();
  }
  if(origOpen){try{return origOpen(url,target,features);}catch(_){}}
  return null;
};
})();"#
}

/// Isolated `WKContentWorld::defaultClientWorld` script that holds the per-panel `token`
/// (inaccessible to page JS) and reliably routes `<a target="_blank">`, Cmd/Ctrl/middle clicks,
/// and `window.open` (`__hp_open_popup__`) into in-app browser subtabs via `hpGuest`.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn build_isolated_new_window_script(token: &str) -> String {
    let tok_json = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r##"(function(){{
if(window.__hpIsolatedNewWinInstalled)return;
window.__hpIsolatedNewWinInstalled=true;
var TOKEN={tok_json};
function resolveHttp(raw){{
  if(raw==null)return "";
  var s=String(raw).trim();
  if(!s||s.charAt(0)==="#"||/^javascript:/i.test(s)||/^mailto:/i.test(s)||/^tel:/i.test(s))return "";
  try{{
    var u=new URL(s,document.baseURI||location.href);
    if(u.protocol==="http:"||u.protocol==="https:")return u.href;
  }}catch(_){{}}
  return "";
}}
function postNewWin(href){{
  if(!href)return;
  try{{
    var h=window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.hpGuest;
    if(h&&typeof h.postMessage==="function"){{
      h.postMessage(JSON.stringify({{token:TOKEN,kind:"new-window",url:href}}));
    }}
  }}catch(_){{}}
}}
function findAnchor(ev){{
  if(typeof ev.composedPath==="function"){{
    var path=ev.composedPath();
    for(var i=0;i<path.length;i++){{
      var n=path[i];
      if(n&&n.nodeType===1&&n.tagName==="A"&&n.getAttribute("href")!=null)return n;
    }}
  }}
  var el=ev.target;
  if(el&&el.nodeType!==1)el=el.parentElement;
  return el&&typeof el.closest==="function"?el.closest("a[href]"):null;
}}
function wantsNewTab(a,ev){{
  if(ev.button===1||ev.metaKey||ev.ctrlKey)return true;
  if(ev.button!==0)return false;
  var tgt=(a.getAttribute("target")||"").trim().toLowerCase();
  if(!tgt){{
    var base=document.querySelector("base[target]");
    if(base)tgt=(base.getAttribute("target")||"").trim().toLowerCase();
  }}
  if(!tgt)return false;
  return tgt!=="_self"&&tgt!=="_parent"&&tgt!=="_top";
}}
function onLinkEvent(ev){{
  if(ev.defaultPrevented)return;
  if(globalThis.__hpGuestRt&&globalThis.__hpGuestRt.mode&&globalThis.__hpGuestRt.mode!=="off")return;
  var a=findAnchor(ev);
  if(!a)return;
  if(a.hasAttribute("download"))return;
  if(!wantsNewTab(a,ev))return;
  var href=resolveHttp(a.getAttribute("href")||a.href);
  if(!href)return;
  ev.preventDefault();
  ev.stopPropagation();
  postNewWin(href);
}}
document.addEventListener("click",onLinkEvent,false);
document.addEventListener("auxclick",onLinkEvent,false);
window.addEventListener("__hp_open_popup__",function(ev){{
  var href=resolveHttp(ev&&ev.detail);
  if(href)postNewWin(href);
}},false);
}})();"##,
        tok_json = tok_json
    )
}

fn builder(app: &AppHandle, id: &str, label: &str, url: Url) -> WebviewBuilder<tauri::Wry> {
    let dev = dev_url(app);
    let (a1, a2, a3, a4, a5) = (
        app.clone(),
        app.clone(),
        app.clone(),
        app.clone(),
        app.clone(),
    );
    let (i1, i2, i3, i4, i5) = (
        id.to_string(),
        id.to_string(),
        id.to_string(),
        id.to_string(),
        id.to_string(),
    );
    let (dev1, dev2) = (dev.clone(), dev);
    let mut b = WebviewBuilder::new(label, WebviewUrl::External(url))
        .on_navigation(move |u| {
            let ok = allowed(u, dev1.as_ref());
            if !ok {
                logging::info(
                    "browser",
                    "navigation refused",
                    json!({ "scheme": u.scheme() }),
                );
                emit(&a1, &i1, "error", json!({ "error": REFUSED }));
            }
            ok
        })
        .on_page_load(move |w, p| {
            let page_url = p.url();
            let url = page_url.as_str();
            match p.event() {
                PageLoadEvent::Started => {
                    if let Some(recovered) = recover_legacy_ua_url(page_url) {
                        if let Some(target) = try_begin_downgrade_recovery(&i2, &recovered) {
                            logging::info(
                                "browser",
                                "legacy-ua downgrade redirect detected, clearing cache and retrying",
                                json!({ "id": &i2, "origin": crate::net::origin(target.as_str()) }),
                            );
                            reset_http_cache_then_load(&a2, &w, target);
                            return;
                        }
                    } else {
                        note_non_downgrade_start(&i2, page_url);
                    }
                    emit(&a2, &i2, "loading", json!({ "url": url }));
                    emit(&a2, &i2, "url", json!({ "url": url }));
                }
                PageLoadEvent::Finished => {
                    if let Some(recovered) = recover_legacy_ua_url(page_url) {
                        if let Some(target) = try_begin_downgrade_recovery(&i2, &recovered) {
                            logging::info(
                                "browser",
                                "legacy-ua downgrade page detected after load, clearing cache and retrying",
                                json!({ "id": &i2, "origin": crate::net::origin(target.as_str()) }),
                            );
                            reset_http_cache_then_load(&a2, &w, target);
                            return;
                        }
                    } else {
                        note_non_downgrade_finished(&i2, page_url);
                    }
                    emit(&a2, &i2, "loaded", json!({ "url": url }));
                    reapply_panel_state_after_load(&w, &i2);
                }
            }
        })
        .on_document_title_changed(move |_w, title| {
            if on_guest_title(&a3, &i3, &title) {
                return;
            }
            if crate::browser_ai::on_rpc_title(&a3, &i3, &title) {
                return;
            }
            emit(&a3, &i3, "title", json!({ "title": title }));
        })
        .on_new_window(move |u, _features| {
            // Route target=_blank and window.open into an in-app browser subtab instead of kicking out to an external app.
            if matches!(u.scheme(), "http" | "https") && allowed(&u, dev2.as_ref()) {
                if !should_dedupe_new_window(&i4, u.as_str()) {
                    logging::info(
                        "browser",
                        "popup routed to in-app subtab",
                        json!({ "id": &i4, "origin": crate::net::origin(u.as_str()) }),
                    );
                    emit(&a4, &i4, "new_window", json!({ "url": u.as_str() }));
                }
            } else if !u.as_str().eq_ignore_ascii_case("about:blank") {
                emit(&a4, &i4, "error", json!({ "error": REFUSED }));
            }
            NewWindowResponse::Deny
        })
        .on_download(move |_w, ev| match ev {
            DownloadEvent::Requested { url, destination } => {
                let Some(dir) = a5.path().download_dir().ok().filter(|d| d.is_dir()) else {
                    return false;
                };
                let name = destination
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .filter(|n| !n.is_empty())
                    .or_else(|| {
                        url.path_segments()
                            .and_then(|mut s| s.next_back().map(str::to_string))
                    })
                    .unwrap_or_else(|| "download".into());
                *destination = unique_download_path(&dir, &name);
                logging::info(
                    "browser",
                    "download started",
                    json!({ "origin": crate::net::origin(url.as_str()) }),
                );
                true
            }
            DownloadEvent::Finished { url, path, success } => {
                logging::info(
                    "browser",
                    "download finished",
                    json!({ "origin": crate::net::origin(url.as_str()), "ok": success }),
                );
                emit(
                    &a5,
                    &i5,
                    "download",
                    json!({ "ok": success, "path": path.map(|p| p.display().to_string()) }),
                );
                true
            }
            _ => true,
        })
        .user_agent(modern_chrome_user_agent())
        .initialization_script(page_world_init_script())
        .devtools(true);
    #[cfg(target_os = "macos")]
    {
        b = if macos_major() >= 14 {
            b.data_store_identifier(DATA_STORE_ID)
        } else {
            b.incognito(true)
        };
    }
    #[cfg(not(target_os = "macos"))]
    {
        if let Some(dir) = data_dir(app) {
            b = b.data_directory(dir);
        }
    }
    b
}

pub(crate) fn should_apply_bounds(width: f64, height: f64) -> bool {
    width.is_finite()
        && height.is_finite()
        && width >= MIN_PANEL_BOUND_PT
        && height >= MIN_PANEL_BOUND_PT
}

pub(crate) fn normalize_open_rect(
    rect: Rect,
    window_fallback: Option<(f64, f64)>,
) -> (LogicalPosition<f64>, LogicalSize<f64>) {
    let fin = |v: f64| if v.is_finite() { v } else { 0.0 };
    let pos = LogicalPosition::new(fin(rect.x).max(0.0), fin(rect.y).max(0.0));
    let (w, h) = if should_apply_bounds(rect.width, rect.height) {
        (rect.width, rect.height)
    } else if let Some((fw, fh)) = window_fallback.filter(|&(w, h)| should_apply_bounds(w, h)) {
        (fw, fh)
    } else {
        (DEFAULT_OPEN_WIDTH_PT, DEFAULT_OPEN_HEIGHT_PT)
    };
    (pos, LogicalSize::new(w, h))
}

fn clamp(rect: Rect) -> (LogicalPosition<f64>, LogicalSize<f64>) {
    let fin = |v: f64| if v.is_finite() { v } else { 0.0 };
    (
        LogicalPosition::new(fin(rect.x).max(0.0), fin(rect.y).max(0.0)),
        LogicalSize::new(fin(rect.width).max(1.0), fin(rect.height).max(1.0)),
    )
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn is_valid_snapshot_view_size(width: f64, height: f64) -> bool {
    if !width.is_finite() || !height.is_finite() {
        return false;
    }
    if width < MIN_SNAPSHOT_WIDTH_PT || height < MIN_SNAPSHOT_HEIGHT_PT {
        return false;
    }
    let aspect = width / height;
    aspect.is_finite() && (MIN_SNAPSHOT_ASPECT..=MAX_SNAPSHOT_ASPECT).contains(&aspect)
}

#[derive(Debug, Clone, Copy, PartialEq)]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) struct SnapshotQualityStats {
    pub max_channel_std: f64,
    pub dominant_ratio: f64,
    pub width: usize,
    pub height: usize,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn validate_snapshot_rgba(
    pixels: &[u8],
    width: usize,
    height: usize,
    bytes_per_row: usize,
    samples_per_pixel: usize,
) -> Result<SnapshotQualityStats, &'static str> {
    if width < MIN_SNAPSHOT_PIXEL_WIDTH || height < MIN_SNAPSHOT_PIXEL_HEIGHT {
        return Err("snapshot dimensions below minimum threshold");
    }
    let aspect = (width as f64) / (height as f64);
    if !aspect.is_finite() || !(MIN_SNAPSHOT_ASPECT..=MAX_SNAPSHOT_ASPECT).contains(&aspect) {
        return Err("snapshot aspect ratio out of range");
    }
    if samples_per_pixel < 3 {
        return Err("snapshot samples_per_pixel must be at least 3");
    }
    let row_bytes = width
        .checked_mul(samples_per_pixel)
        .ok_or("snapshot row byte overflow")?;
    if bytes_per_row < row_bytes {
        return Err("snapshot bytes_per_row smaller than row width");
    }
    let required_bytes = height
        .checked_sub(1)
        .and_then(|h| h.checked_mul(bytes_per_row))
        .and_then(|off| off.checked_add(row_bytes))
        .ok_or("snapshot buffer size overflow")?;
    if pixels.len() < required_bytes {
        return Err("snapshot pixel buffer truncated");
    }

    let total_px = width.saturating_mul(height);
    let step = if total_px > 524_288 {
        ((total_px as f64) / 262_144.0).sqrt().ceil().max(1.0) as usize
    } else {
        1
    };

    let mut sum_r = 0.0_f64;
    let mut sum_g = 0.0_f64;
    let mut sum_b = 0.0_f64;
    let mut sum_r2 = 0.0_f64;
    let mut sum_g2 = 0.0_f64;
    let mut sum_b2 = 0.0_f64;
    let mut count: u64 = 0;
    let mut bins = vec![0u32; 4096];

    let sample_rgb = |row: &[u8], x: usize| -> (u8, u8, u8) {
        let off = x * samples_per_pixel;
        let r = row[off];
        let g = row[off + 1];
        let b = row[off + 2];
        if samples_per_pixel >= 4 {
            let a = row[off + 3];
            if a == 255 {
                (r, g, b)
            } else if a == 0 {
                (255, 255, 255)
            } else {
                let a16 = a as u16;
                let inv = 255 - a16;
                (
                    ((r as u16 * a16 + 255 * inv + 127) / 255) as u8,
                    ((g as u16 * a16 + 255 * inv + 127) / 255) as u8,
                    ((b as u16 * a16 + 255 * inv + 127) / 255) as u8,
                )
            }
        } else {
            (r, g, b)
        }
    };

    for y in (0..height).step_by(step) {
        let row = &pixels[y * bytes_per_row..y * bytes_per_row + row_bytes];
        for x in (0..width).step_by(step) {
            let (r, g, b) = sample_rgb(row, x);
            let rf = r as f64;
            let gf = g as f64;
            let bf = b as f64;
            sum_r += rf;
            sum_g += gf;
            sum_b += bf;
            sum_r2 += rf * rf;
            sum_g2 += gf * gf;
            sum_b2 += bf * bf;
            let bin = (((r >> 4) as usize) << 8)
                | (((g >> 4) as usize) << 4)
                | ((b >> 4) as usize);
            bins[bin] += 1;
            count += 1;
        }
    }

    if count == 0 {
        return Err("snapshot contained no sampled pixels");
    }
    let n = count as f64;
    let mean_r = sum_r / n;
    let mean_g = sum_g / n;
    let mean_b = sum_b / n;
    let std_r = (sum_r2 / n - mean_r * mean_r).max(0.0).sqrt();
    let std_g = (sum_g2 / n - mean_g * mean_g).max(0.0).sqrt();
    let std_b = (sum_b2 / n - mean_b * mean_b).max(0.0).sqrt();
    let max_channel_std = std_r.max(std_g).max(std_b);

    let max_bin = bins.into_iter().max().unwrap_or(0) as f64;
    let mut dominant_ratio = max_bin / n;

    if max_channel_std < SNAPSHOT_FLAT_STD_THRESHOLD
        && dominant_ratio < SNAPSHOT_FLAT_DOMINANT_THRESHOLD
    {
        let mut near_mean: u64 = 0;
        for y in (0..height).step_by(step) {
            let row = &pixels[y * bytes_per_row..y * bytes_per_row + row_bytes];
            for x in (0..width).step_by(step) {
                let (r, g, b) = sample_rgb(row, x);
                if (r as f64 - mean_r).abs() <= 12.0
                    && (g as f64 - mean_g).abs() <= 12.0
                    && (b as f64 - mean_b).abs() <= 12.0
                {
                    near_mean += 1;
                }
            }
        }
        dominant_ratio = dominant_ratio.max((near_mean as f64) / n);
    }

    if max_channel_std < SNAPSHOT_FLAT_STD_THRESHOLD
        && dominant_ratio >= SNAPSHOT_FLAT_DOMINANT_THRESHOLD
    {
        return Err("snapshot rejected: flat or monochrome frame");
    }

    Ok(SnapshotQualityStats {
        max_channel_std,
        dominant_ratio,
        width,
        height,
    })
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[allow(clippy::too_many_arguments)]
fn flatten_bitmap_to_opaque_white_rgb(
    src: &[u8],
    width: usize,
    height: usize,
    bytes_per_row: usize,
    samples_per_pixel: usize,
    has_alpha: bool,
    alpha_first: bool,
    non_premultiplied: bool,
) -> Option<Vec<u8>> {
    if width == 0 || height == 0 || samples_per_pixel < 3 {
        return None;
    }
    let src_row_bytes = width.checked_mul(samples_per_pixel)?;
    if bytes_per_row < src_row_bytes {
        return None;
    }
    let required = height
        .checked_sub(1)?
        .checked_mul(bytes_per_row)?
        .checked_add(src_row_bytes)?;
    if src.len() < required {
        return None;
    }
    let dst_row_bytes = width.checked_mul(3)?;
    let mut out = vec![255u8; dst_row_bytes.checked_mul(height)?];
    for y in 0..height {
        let srow = &src[y * bytes_per_row..y * bytes_per_row + src_row_bytes];
        let drow = &mut out[y * dst_row_bytes..(y + 1) * dst_row_bytes];
        for x in 0..width {
            let soff = x * samples_per_pixel;
            let doff = x * 3;
            let (r, g, b) = if has_alpha && samples_per_pixel >= 4 {
                let (cr, cg, cb, a) = if alpha_first {
                    (srow[soff + 1], srow[soff + 2], srow[soff + 3], srow[soff])
                } else {
                    (srow[soff], srow[soff + 1], srow[soff + 2], srow[soff + 3])
                };
                if a == 255 {
                    (cr, cg, cb)
                } else if a == 0 {
                    (255, 255, 255)
                } else if non_premultiplied {
                    let a16 = a as u16;
                    let inv = 255 - a16;
                    (
                        ((cr as u16 * a16 + 255 * inv + 127) / 255) as u8,
                        ((cg as u16 * a16 + 255 * inv + 127) / 255) as u8,
                        ((cb as u16 * a16 + 255 * inv + 127) / 255) as u8,
                    )
                } else {
                    let inv = 255 - a;
                    (
                        cr.saturating_add(inv),
                        cg.saturating_add(inv),
                        cb.saturating_add(inv),
                    )
                }
            } else if alpha_first && samples_per_pixel >= 4 {
                (srow[soff + 1], srow[soff + 2], srow[soff + 3])
            } else {
                (srow[soff], srow[soff + 1], srow[soff + 2])
            };
            drow[doff] = r;
            drow[doff + 1] = g;
            drow[doff + 2] = b;
        }
    }
    Some(out)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn is_snapshot_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
}

fn parse_target(app: &AppHandle, input: &str) -> Result<Url, String> {
    let engine = config_str("/browser/searchEngine").unwrap_or_else(|| "bing".into());
    let target = normalize_input(input, &engine).ok_or_else(|| "地址不能为空".to_string())?;
    let target = Url::parse(&target).map_err(|_| "地址不对".to_string())?;
    let dev = dev_url(app);
    if !allowed(&target, dev.as_ref()) {
        return Err(REFUSED.into());
    }
    if let Some(recovered) = recover_legacy_ua_url(&target) {
        if allowed(&recovered, dev.as_ref()) {
            logging::info(
                "browser",
                "recovered legacy-ua downgrade url before load",
                json!({ "origin": crate::net::origin(recovered.as_str()) }),
            );
            return Ok(recovered);
        }
    }
    Ok(target)
}

#[cfg(target_os = "macos")]
fn ensure_macos_devtools_detached_defaults() {
    use objc2::runtime::AnyObject;
    use objc2::{class, msg_send};
    use objc2_foundation::NSString;
    unsafe {
        let defaults: *mut AnyObject = msg_send![class!(NSUserDefaults), standardUserDefaults];
        if defaults.is_null() {
            return;
        }
        // Keep child WKWebView Web Inspector strictly detached in its own _WKInspectorWindow so
        // WebKit never inserts WKInspectorWKWebView into mainWindow.contentView or resets the
        // child WKWebView frame over the app sidebar.
        for key in [
            "WebKit2InspectorStartsAttached",
            "__WebInspectorPageGroupLevel1__.WebKit2InspectorStartsAttached",
        ] {
            let k = NSString::from_str(key);
            let _: () = msg_send![defaults, setBool: false, forKey: &*k];
        }
    }
}

fn configure_macos_media_and_fullscreen(w: &Webview) {
    #[cfg(target_os = "macos")]
    {
        let is_low_power = crate::mainwin::is_low_power_mode();
        let _ = w.with_webview(move |platform| {
            use objc2::runtime::{AnyObject, NSObjectProtocol};
            use objc2::{msg_send, sel};
            ensure_macos_devtools_detached_defaults();
            let p = platform.inner();
            if p.is_null() {
                return;
            }
            // SAFETY: wry's WKWebView on the main thread (with_webview dispatches there).
            let wk = unsafe { &*(p as *const objc2_web_kit::WKWebView) };
            let cfg = unsafe { wk.configuration() };
            let prefs = unsafe { cfg.preferences() };
            unsafe {
                if prefs.respondsToSelector(sel!(setElementFullscreenEnabled:)) {
                    prefs.setElementFullscreenEnabled(true);
                }
                if prefs.respondsToSelector(sel!(setJavaScriptCanOpenWindowsAutomatically:)) {
                    prefs.setJavaScriptCanOpenWindowsAutomatically(true);
                }
                if cfg.respondsToSelector(sel!(setAllowsAirPlayForMediaPlayback:)) {
                    cfg.setAllowsAirPlayForMediaPlayback(true);
                }
                if cfg.respondsToSelector(sel!(setMediaTypesRequiringUserActionForPlayback:)) {
                    cfg.setMediaTypesRequiringUserActionForPlayback(
                        objc2_web_kit::WKAudiovisualMediaTypes::None,
                    );
                }
                // Unlock ProMotion 120Hz on child WKWebView panels by clearing WebKit's 60Hz cap
                // (unless the user/OS enabled low-power mode).
                let unlocked = crate::mainwin::apply_wkwebview_frame_rate_policy(wk, is_low_power);
                // Prevent pure-white initial-paint / overscroll flash by matching window background.
                if wk.respondsToSelector(sel!(setUnderPageBackgroundColor:)) {
                    let bg = objc2_app_kit::NSColor::windowBackgroundColor();
                    let _: () = msg_send![wk, setUnderPageBackgroundColor: &*bg];
                }
                let layer: *mut AnyObject = msg_send![wk, layer];
                if !layer.is_null() {
                    let _: () = msg_send![layer, setDrawsAsynchronously: true];
                }
                logging::debug(
                    "browser",
                    "configured child WKWebView high-fps and surface policy",
                    json!({
                        "lowPower": is_low_power,
                        "unlockedHighFps": unlocked && !is_low_power,
                    }),
                );
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = w;
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn apply_frame_rate_policy_to_all_panels(app: &AppHandle, is_low_power: bool) {
    for w in panels(app) {
        let _ = w.with_webview(move |platform| {
            let p = platform.inner();
            if p.is_null() {
                return;
            }
            let wk = unsafe { &*(p as *const objc2_web_kit::WKWebView) };
            let _ = crate::mainwin::apply_wkwebview_frame_rate_policy(wk, is_low_power);
        });
    }
}

/// Applies `(pos, size)` atomically on macOS inside a disabled-actions `CATransaction` so
/// AppKit never animates/stretches or white-flashes the child `WKWebView` during resize/switch.
fn apply_panel_bounds_atomic(
    _app: &AppHandle,
    id: &str,
    w: &Webview,
    rect: Rect,
) -> Result<(), String> {
    let (pos, size) = clamp(rect);
    let clamped_rect = Rect {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    };
    #[cfg(target_os = "macos")]
    {
        let x = pos.x;
        let y = pos.y;
        let width = size.width;
        let height = size.height;
        let id_owned = id.to_string();
        let applied_via_appkit = w
            .with_webview(move |platform| {
                use objc2::msg_send;
                use objc2::runtime::{AnyClass, AnyObject};
                use objc2_app_kit::NSView;
                use objc2_foundation::{NSPoint, NSRect, NSSize};
                let p = platform.inner();
                if p.is_null() {
                    invalidate_panel_bounds(&id_owned);
                    return;
                }
                let view = unsafe { &*(p as *const NSView) };
                let Some(superview) = (unsafe { view.superview() }) else {
                    // View is not attached to a superview yet; never cache unapplied bounds.
                    invalidate_panel_bounds(&id_owned);
                    return;
                };
                let is_flipped = superview.isFlipped();
                let parent_h = if is_flipped {
                    0.0
                } else {
                    superview.bounds().size.height
                };
                if !should_apply_panel_bounds_update(&id_owned, clamped_rect, parent_h) {
                    return;
                }
                let appkit_y = if is_flipped {
                    y
                } else {
                    parent_h - y - height
                };
                let frame = NSRect::new(NSPoint::new(x, appkit_y), NSSize::new(width, height));
                unsafe {
                    if let Some(tx_cls) = AnyClass::get(c"CATransaction") {
                        let _: () = msg_send![tx_cls, begin];
                        let _: () = msg_send![tx_cls, setDisableActions: true];
                        view.setFrame(frame);
                        let _: () = msg_send![tx_cls, commit];
                    } else {
                        view.setFrame(frame);
                    }
                    let layer: *mut AnyObject = msg_send![view, layer];
                    if !layer.is_null() {
                        let _: () = msg_send![layer, removeAllAnimations];
                    }
                }
                record_panel_bounds(&id_owned, clamped_rect, parent_h);
            })
            .is_ok();
        if !applied_via_appkit {
            if !should_apply_panel_bounds_update(id, clamped_rect, 0.0) {
                return Ok(());
            }
            w.set_position(pos).map_err(|e| e.to_string())?;
            w.set_size(size).map_err(|e| e.to_string())?;
            record_panel_bounds(id, clamped_rect, 0.0);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        if !should_apply_panel_bounds_update(id, clamped_rect, 0.0) {
            return Ok(());
        }
        w.set_position(pos).map_err(|e| e.to_string())?;
        w.set_size(size).map_err(|e| e.to_string())?;
        record_panel_bounds(id, clamped_rect, 0.0);
    }
    Ok(())
}

fn open(app: &AppHandle, id: &str, url: &str, rect: Rect) -> Result<(), String> {
    let label = label_for(id)?;
    // A second open for the same id: the UI came back to the page. Show it where it is now, no reload.
    // Never shrink or flash an existing panel when the caller reports collapsed (< 64x64) layout bounds.
    if let Some(w) = app.get_webview(&label) {
        if !should_apply_bounds(rect.width, rect.height) {
            return Ok(());
        }
        invalidate_panel_bounds(id);
        apply_panel_bounds_atomic(app, id, &w, rect)?;
        return w.show().map_err(|e| e.to_string());
    }
    // A new tab (empty or about:blank) starts on `browser.homePage` when one is set.
    let input = if url.trim().is_empty() || url.trim() == "about:blank" {
        config_str("/browser/homePage").unwrap_or_else(|| "about:blank".into())
    } else {
        url.to_string()
    };
    let target = parse_target(app, &input)?;
    if panels(app).len() >= MAX_PANELS {
        return Err(format!("内置浏览器最多同时打开 {MAX_PANELS} 个页面"));
    }
    let window = app
        .get_window("main")
        .ok_or_else(|| "找不到主窗口".to_string())?;
    let window_fallback = window.inner_size().ok().and_then(|phys| {
        let scale = window
            .scale_factor()
            .ok()
            .filter(|s| s.is_finite() && *s > 0.0)
            .unwrap_or(1.0);
        let w = (phys.width as f64) / scale;
        let h = (phys.height as f64) / scale;
        should_apply_bounds(w, h).then_some((w, h))
    });
    let (pos, size) = normalize_open_rect(rect, window_fallback);
    let clear_first = pending_marker(app).is_some_and(|p| p.exists());
    let reset_cache = !clear_first && http_cache_needs_reset(app);
    let first_url = if clear_first || reset_cache {
        Url::parse("about:blank").expect("valid url")
    } else {
        target.clone()
    };
    let guest_token = ensure_panel_token(id);
    let w = window
        .add_child(builder(app, id, &label, first_url), pos, size)
        .map_err(|e| {
            remove_panel_state(id);
            logging::warn("browser", "panel failed", json!({ "error": e.to_string() }));
            format!("无法打开内置浏览器：{e}")
        })?;
    configure_macos_media_and_fullscreen(&w);
    attach_guest_handler(app, &w, id, &guest_token);
    crate::resources::refresh_macos_webview_pids(app);
    if clear_first {
        clear_all_browsing_data_then_load(app, &w, target.clone());
    } else if reset_cache {
        reset_http_cache_then_load(app, &w, target.clone());
    }
    logging::info(
        "browser",
        "panel opened",
        json!({ "id": id, "origin": crate::net::origin(target.as_str()), "panels": panels(app).len(), "store": store_kind() }),
    );
    Ok(())
}

/// The main window went to the background: nothing to do (WebKit and WebView2 throttle hidden pages).
pub fn on_main_hidden(_app: &AppHandle) {}

/// `browser.clearOnExit`: browsing data goes now (open panels) or when the next panel opens.
pub fn on_exit(app: &AppHandle) {
    crate::browser_ai::on_exit();
    if !crate::config::native().browser_clear_on_exit {
        return;
    }
    let open = panels(app);
    for w in &open {
        let _ = w.clear_all_browsing_data();
    }
    if open.is_empty() {
        mark_pending(app);
    }
    logging::info(
        "browser",
        "browsing data cleared on exit",
        json!({ "panels": open.len() }),
    );
}

fn mark_pending(app: &AppHandle) {
    if let Some(p) = pending_marker(app) {
        if let Some(parent) = p.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(p, b"1");
    }
}

/// The panels' cookies, cache and storage. Returns the bytes they took.
pub async fn clear_data(app: &AppHandle) -> Result<u64, String> {
    crate::cookies::invalidate_sync_cache("native");
    let dir = data_dir(app);
    let bytes = dir
        .as_deref()
        .map(|d| crate::resources::dir_size(d, 50_000))
        .unwrap_or(0);
    let open = panels(app);
    for w in &open {
        w.clear_all_browsing_data().map_err(|e| e.to_string())?;
    }
    if open.is_empty() {
        #[cfg(not(target_os = "macos"))]
        if let Some(d) = &dir {
            let _ = std::fs::remove_dir_all(d);
        }
        #[cfg(target_os = "macos")]
        if dir.is_some() {
            // macOS 14+: the store under ~/Library/WebKit/<bundle id>/ goes through WebKit itself.
            match remove_mac_store(app).await {
                Ok(()) => {
                    logging::info(
                        "browser",
                        "browser data store removed",
                        json!({ "bytes": bytes }),
                    );
                    return Ok(bytes);
                }
                Err(e) => logging::info(
                    "browser",
                    "browser data store busy, cleared on next open",
                    json!({ "error": e }),
                ),
            }
        }
        // Still there (or busy): cleared before the next panel loads anything.
        mark_pending(app);
    }
    Ok(bytes)
}

/// Deletes the panels' WKWebsiteDataStore (macOS 14+). WebKit refuses while a webview still
/// uses it.
#[cfg(target_os = "macos")]
async fn remove_mac_store(app: &AppHandle) -> Result<(), String> {
    if macos_major() < 14 {
        return Err("no persistent store before macOS 14".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
    app.run_on_main_thread(move || {
        let Some(mtm) = objc2::MainThreadMarker::new() else {
            let _ = tx.send(Err("not on the main thread".into()));
            return;
        };
        let id = objc2_foundation::NSUUID::from_bytes(DATA_STORE_ID);
        let tx = std::sync::Mutex::new(Some(tx));
        let done = block2::RcBlock::new(move |err: *mut objc2_foundation::NSError| {
            let r = if err.is_null() {
                Ok(())
            } else {
                Err(format!("WebKit error {}", unsafe { (*err).code() }))
            };
            if let Some(tx) = tx.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(r);
            }
        });
        unsafe {
            objc2_web_kit::WKWebsiteDataStore::removeDataStoreForIdentifier_completionHandler(
                &id, &done, mtm,
            );
        }
    })
    .map_err(|e| e.to_string())?;
    match tokio::time::timeout(std::time::Duration::from_secs(10), rx).await {
        Ok(Ok(r)) => r,
        _ => Err("WebKit did not answer".into()),
    }
}

// ---------------------------------------------------------------------------
// Commands (async: webview calls from a synchronous command can deadlock on Windows)
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn browser_open(
    app: AppHandle,
    id: String,
    url: String,
    rect: Rect,
) -> Result<(), String> {
    open(&app, &id, &url, rect)
}

#[tauri::command]
pub async fn browser_set_bounds(app: AppHandle, id: String, rect: Rect) -> Result<(), String> {
    if !should_apply_bounds(rect.width, rect.height) {
        return Ok(());
    }
    let w = panel(&app, &id)?;
    apply_panel_bounds_atomic(&app, &id, &w, rect)
}

/// Queries the real hardware refresh rate (Hz) of the display currently hosting the main window.
/// On macOS ProMotion MacBook Pro displays this returns 120; on 75Hz external monitors 75; etc.
#[tauri::command]
pub async fn browser_display_refresh_rate(app: AppHandle) -> u32 {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<u32>();
        let handle = app.clone();
        if app
            .run_on_main_thread(move || {
                use objc2::MainThreadMarker;
                use objc2_app_kit::{NSScreen, NSWindow};
                let hz = (|| -> Option<u32> {
                    let mtm = MainThreadMarker::new()?;
                    let screen = handle
                        .get_webview_window("main")
                        .and_then(|win| win.ns_window().ok())
                        .filter(|ptr| !ptr.is_null())
                        .and_then(|ptr| {
                            let ns_win = unsafe { &*(ptr as *const NSWindow) };
                            ns_win.screen()
                        })
                        .or_else(|| NSScreen::mainScreen(mtm))?;
                    let raw = screen.maximumFramesPerSecond() as i64;
                    Some(clamp_display_refresh_rate_hz(raw))
                })()
                .unwrap_or_else(cached_display_refresh_rate_hz);
                let _ = tx.send(hz);
            })
            .is_ok()
        {
            if let Ok(Ok(hz)) =
                tokio::time::timeout(std::time::Duration::from_millis(500), rx).await
            {
                let prev = DISPLAY_REFRESH_RATE_HZ.swap(hz, Ordering::Relaxed);
                if prev != hz {
                    logging::info(
                        "browser",
                        "display refresh rate updated",
                        json!({ "prevHz": prev, "hz": hz }),
                    );
                }
                return hz;
            }
        }
        return cached_display_refresh_rate_hz();
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        cached_display_refresh_rate_hz()
    }
}

#[tauri::command]
pub async fn browser_navigate(app: AppHandle, id: String, op: NavOp) -> Result<(), String> {
    let w = panel(&app, &id)?;
    if let Some(input) = op.url.as_deref() {
        let target = parse_target(&app, input)?;
        logging::info(
            "browser",
            "panel navigate",
            json!({ "id": id, "op": "url", "origin": crate::net::origin(target.as_str()) }),
        );
        return w.navigate(target).map_err(|e| e.to_string());
    }
    let (op_name, js) = if op.back == Some(true) {
        ("back", "history.back()")
    } else if op.forward == Some(true) {
        ("forward", "history.forward()")
    } else if op.stop == Some(true) {
        ("stop", "window.stop()")
    } else if op.reload == Some(true) {
        logging::info("browser", "panel navigate", json!({ "id": id, "op": "reload" }));
        return w.reload().map_err(|e| e.to_string());
    } else {
        return Ok(());
    };
    logging::info("browser", "panel navigate", json!({ "id": id, "op": op_name }));
    w.eval(js).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_set_visible(app: AppHandle, id: String, visible: bool) -> Result<(), String> {
    let w = panel(&app, &id)?;
    if !visible {
        invalidate_panel_bounds(&id);
    }
    if visible { w.show() } else { w.hide() }.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_close(app: AppHandle, id: String) -> Result<(), String> {
    remove_panel_state(&id);
    let Ok(w) = panel(&app, &id) else {
        return Ok(());
    };
    detach_guest_handler(&w);
    w.close().map_err(|e| e.to_string())?;
    crate::resources::refresh_macos_webview_pids(&app);
    logging::info("browser", "panel closed", json!({ "id": id }));
    Ok(())
}

#[tauri::command]
pub async fn browser_list(app: AppHandle) -> Vec<PanelInfo> {
    panels(&app)
        .into_iter()
        .map(|w| PanelInfo {
            id: w.label().trim_start_matches(PREFIX).to_string(),
            url: w.url().map(|u| u.to_string()).unwrap_or_default(),
        })
        .collect()
}

#[tauri::command]
pub async fn browser_clear_data(app: AppHandle) -> Result<u64, String> {
    let bytes = clear_data(&app).await?;
    logging::info(
        "browser",
        "browsing data cleared",
        json!({ "bytes": bytes }),
    );
    Ok(bytes)
}

#[tauri::command]
pub fn browser_store_kind() -> &'static str {
    store_kind()
}

#[cfg(target_os = "macos")]
use crate::local_term::prefixed_base64;

/// Captures a compact JPEG thumbnail (`data:image/jpeg;base64,...`) of an open native browser panel
/// for Browser Spaces Hub preview cards. TIFF->opaque RGB validation & JPEG encoding run off the main AppKit thread.
#[tauri::command]
pub async fn browser_snapshot(app: AppHandle, id: String) -> Result<Option<String>, String> {
    let Ok(w) = panel(&app, &id) else {
        return Ok(None);
    };
    let Ok(url) = w.url() else {
        return Ok(None);
    };
    if !is_snapshot_url(&url) {
        return Ok(None);
    }
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<u8>>>();
        let tx_cell = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
        let tx_err = std::sync::Arc::clone(&tx_cell);
        let res = w.with_webview(move |platform| {
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                if let Some(t) = tx_cell.lock().ok().and_then(|mut g| g.take()) {
                    let _ = t.send(None);
                }
                return;
            };
            let wk: &objc2_web_kit::WKWebView =
                unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
            let view_size = wk.bounds().size;
            if !is_valid_snapshot_view_size(view_size.width, view_size.height) {
                if let Some(t) = tx_cell.lock().ok().and_then(|mut g| g.take()) {
                    let _ = t.send(None);
                }
                return;
            }
            let cfg = unsafe { objc2_web_kit::WKSnapshotConfiguration::new(mtm) };
            // 320pt = 640px on 2x Retina: sharp in Hub cards while cutting TIFF size ~3x.
            let width = objc2_foundation::NSNumber::new_f64(320.0);
            unsafe {
                cfg.setSnapshotWidth(Some(&width));
                cfg.setAfterScreenUpdates(false);
            }
            let tx_done = std::sync::Arc::clone(&tx_cell);
            let handler = block2::RcBlock::new(
                move |image: *mut objc2_app_kit::NSImage, err: *mut objc2_foundation::NSError| {
                    let tiff_bytes = if !err.is_null() || image.is_null() {
                        None
                    } else {
                        unsafe {
                            (&*image)
                                .TIFFRepresentation()
                                .map(|tiff| tiff.as_bytes_unchecked().to_vec())
                        }
                    };
                    if let Some(t) = tx_done.lock().ok().and_then(|mut g| g.take()) {
                        let _ = t.send(tiff_bytes);
                    }
                },
            );
            unsafe {
                wk.takeSnapshotWithConfiguration_completionHandler(Some(&cfg), &handler);
            }
        });
        if res.is_err() {
            if let Some(t) = tx_err.lock().ok().and_then(|mut g| g.take()) {
                let _ = t.send(None);
            }
            return Ok(None);
        }
        let Some(tiff_bytes) =
            (match tokio::time::timeout(std::time::Duration::from_secs(3), rx).await {
                Ok(Ok(val)) => val,
                _ => None,
            })
        else {
            return Ok(None);
        };
        let encoded = tokio::task::spawn_blocking(move || -> Option<String> {
            unsafe {
                use objc2::AnyThread;
                let data = objc2_foundation::NSData::with_bytes(&tiff_bytes);
                let rep = objc2_app_kit::NSBitmapImageRep::imageRepWithData(&data)?;
                let width = usize::try_from(rep.pixelsWide()).ok()?;
                let height = usize::try_from(rep.pixelsHigh()).ok()?;
                let bytes_per_row = usize::try_from(rep.bytesPerRow()).ok()?;
                let samples_per_pixel = usize::try_from(rep.samplesPerPixel()).ok()?;
                let bits_per_sample = rep.bitsPerSample();
                let raw_ptr = rep.bitmapData();
                if width == 0
                    || height == 0
                    || bytes_per_row == 0
                    || samples_per_pixel < 3
                    || bits_per_sample != 8
                    || rep.isPlanar()
                    || raw_ptr.is_null()
                {
                    return None;
                }
                let total_bytes = bytes_per_row.checked_mul(height)?;
                let raw_pixels = std::slice::from_raw_parts(raw_ptr, total_bytes);
                let fmt = rep.bitmapFormat();
                let has_alpha = rep.hasAlpha();
                let alpha_first = fmt.contains(objc2_app_kit::NSBitmapFormat::AlphaFirst);
                let non_premultiplied =
                    fmt.contains(objc2_app_kit::NSBitmapFormat::AlphaNonpremultiplied);

                let opaque_rgb = flatten_bitmap_to_opaque_white_rgb(
                    raw_pixels,
                    width,
                    height,
                    bytes_per_row,
                    samples_per_pixel,
                    has_alpha,
                    alpha_first,
                    non_premultiplied,
                )?;
                let rgb_row_bytes = width.checked_mul(3)?;
                let stats = match validate_snapshot_rgba(&opaque_rgb, width, height, rgb_row_bytes, 3)
                {
                    Ok(s) => s,
                    Err(reason) => {
                        logging::debug(
                            "browser",
                            "dropped degenerate browser snapshot",
                            json!({ "reason": reason, "width": width, "height": height }),
                        );
                        return None;
                    }
                };
                let _ = (
                    stats.max_channel_std,
                    stats.dominant_ratio,
                    stats.width,
                    stats.height,
                );

                let opaque_rep = objc2_app_kit::NSBitmapImageRep::initWithBitmapDataPlanes_pixelsWide_pixelsHigh_bitsPerSample_samplesPerPixel_hasAlpha_isPlanar_colorSpaceName_bytesPerRow_bitsPerPixel(
                    objc2_app_kit::NSBitmapImageRep::alloc(),
                    std::ptr::null_mut(),
                    width as objc2_foundation::NSInteger,
                    height as objc2_foundation::NSInteger,
                    8,
                    3,
                    false,
                    false,
                    objc2_app_kit::NSCalibratedRGBColorSpace,
                    rgb_row_bytes as objc2_foundation::NSInteger,
                    24,
                )?;
                let dst_ptr = opaque_rep.bitmapData();
                let dst_bpr = usize::try_from(opaque_rep.bytesPerRow()).ok()?;
                if dst_ptr.is_null() || dst_bpr < rgb_row_bytes {
                    return None;
                }
                let dst_total = dst_bpr.checked_mul(height)?;
                let dst_slice = std::slice::from_raw_parts_mut(dst_ptr, dst_total);
                for y in 0..height {
                    let src_row = &opaque_rgb[y * rgb_row_bytes..(y + 1) * rgb_row_bytes];
                    let dst_row = &mut dst_slice[y * dst_bpr..y * dst_bpr + rgb_row_bytes];
                    dst_row.copy_from_slice(src_row);
                }

                let key = objc2_app_kit::NSImageCompressionFactor;
                for quality in [0.60_f64, 0.40_f64] {
                    let val = objc2_foundation::NSNumber::new_f64(quality);
                    let props = objc2_foundation::NSDictionary::<
                        objc2_app_kit::NSBitmapImageRepPropertyKey,
                        objc2::runtime::AnyObject,
                    >::from_slices(
                        &[key],
                        &[val.as_ref() as &objc2::runtime::AnyObject],
                    );
                    if let Some(jpeg) = opaque_rep.representationUsingType_properties(
                        objc2_app_kit::NSBitmapImageFileType::JPEG,
                        &props,
                    ) {
                        let bytes = jpeg.as_bytes_unchecked();
                        if !bytes.is_empty() && bytes.len() <= 260_000 {
                            return Some(prefixed_base64("data:image/jpeg;base64,", bytes));
                        }
                    }
                }
                None
            }
        })
        .await
        .ok()
        .flatten();
        return Ok(encoded);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = w;
        Ok(None)
    }
}

// ---------------------------------------------------------------------------
// Isolated Guest Event Bridge (macOS WKScriptMessageHandler + cross-platform title fallback)
// ---------------------------------------------------------------------------

fn decode_base64_str(input: &str) -> Result<String, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' | b'-' => Some(62),
            b'/' | b'_' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace() && *b != b'=')
        .collect();
    let mut out = Vec::with_capacity((clean.len() * 3) / 4);
    let mut i = 0;
    while i + 1 < clean.len() {
        let b0 = val(clean[i]).ok_or_else(|| "invalid base64 char".to_string())?;
        let b1 = val(clean[i + 1]).ok_or_else(|| "invalid base64 char".to_string())?;
        out.push((b0 << 2) | (b1 >> 4));
        if i + 2 < clean.len() {
            let b2 = val(clean[i + 2]).ok_or_else(|| "invalid base64 char".to_string())?;
            out.push((b1 << 4) | (b2 >> 2));
            if i + 3 < clean.len() {
                let b3 = val(clean[i + 3]).ok_or_else(|| "invalid base64 char".to_string())?;
                out.push((b2 << 6) | b3);
            }
        }
        i += 4;
    }
    String::from_utf8(out).map_err(|e| format!("invalid utf8 payload: {e}"))
}

fn is_allowed_guest_event_kind(kind: &str) -> bool {
    matches!(kind, "grab-hover" | "grab-pick" | "grab-cancel" | "pin-click")
}

fn handle_guest_message_json(app: &AppHandle, panel_id: &str, expected_token: &str, raw_json: &str) {
    let Ok(mut val) = serde_json::from_str::<Value>(raw_json) else {
        return;
    };
    let Some(obj) = val.as_object_mut() else {
        return;
    };
    let Some(token) = obj.remove("token").and_then(|v| v.as_str().map(str::to_string)) else {
        return;
    };
    if !constant_time_eq(&token, expected_token) {
        return;
    }
    let Some(kind) = obj.get("kind").and_then(Value::as_str) else {
        return;
    };
    if kind == "new-window" {
        if let Some(raw_url) = obj.get("url").and_then(Value::as_str) {
            route_new_window_url(app, panel_id, raw_url, dev_url(app).as_ref());
        }
        return;
    }
    if !is_allowed_guest_event_kind(kind) {
        return;
    }
    obj.insert("id".to_string(), Value::String(panel_id.to_string()));
    let _ = app.emit_to("main", GUEST_EVENT, Value::Object(std::mem::take(obj)));
}

fn parse_guest_title(title: &str) -> Option<(&str, &str)> {
    let rest = title.strip_prefix(GUEST_TITLE_PREFIX)?;
    let (token, b64) = rest.split_once(':')?;
    if token.is_empty() || b64.is_empty() {
        return None;
    }
    Some((token, b64))
}

/// Cross-platform fallback for guest push events encoded in `document.title` when
/// macOS `WKScriptMessageHandler` is unavailable. Returns `true` if intercepted.
fn on_guest_title(app: &AppHandle, panel_id: &str, title: &str) -> bool {
    if !title.starts_with(GUEST_TITLE_PREFIX) {
        return false;
    }
    let Some((token, b64)) = parse_guest_title(title) else {
        return true;
    };
    let expected = {
        let guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
        guard.get(panel_id).map(|s| s.guest_token.clone())
    };
    let Some(expected_token) = expected else {
        return true;
    };
    if !constant_time_eq(token, &expected_token) {
        return true;
    }
    if let Ok(decoded) = decode_base64_str(b64) {
        handle_guest_message_json(app, panel_id, &expected_token, &decoded);
    }
    true
}

#[cfg(target_os = "macos")]
mod mac_guest {
    use super::*;
    use objc2::rc::Retained;
    use objc2::runtime::{NSObject, NSObjectProtocol, ProtocolObject};
    use objc2::{define_class, msg_send, DeclaredClass, MainThreadMarker, MainThreadOnly};
    use objc2_foundation::NSString;
    use objc2_web_kit::{
        WKContentWorld, WKScriptMessage, WKScriptMessageHandler, WKUserContentController,
        WKUserScript, WKUserScriptInjectionTime, WKWebView,
    };

    pub(super) struct GuestHandlerIvars {
        app: AppHandle,
        panel_id: String,
        token: String,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[name = "HerdrPocketGuestMessageHandler"]
        #[ivars = GuestHandlerIvars]
        pub(super) struct HpGuestMessageHandler;

        unsafe impl NSObjectProtocol for HpGuestMessageHandler {}

        unsafe impl WKScriptMessageHandler for HpGuestMessageHandler {
            #[unsafe(method(userContentController:didReceiveScriptMessage:))]
            unsafe fn user_content_controller_did_receive_script_message(
                &self,
                _user_content_controller: &WKUserContentController,
                message: &WKScriptMessage,
            ) {
                let body = unsafe { message.body() };
                let Some(raw_ns) = body.downcast_ref::<NSString>() else {
                    return;
                };
                let raw = raw_ns.to_string();
                let ivars = self.ivars();
                handle_guest_message_json(&ivars.app, &ivars.panel_id, &ivars.token, &raw);
            }
        }
    );

    impl HpGuestMessageHandler {
        pub(super) fn new(
            mtm: MainThreadMarker,
            app: AppHandle,
            panel_id: String,
            token: String,
        ) -> Retained<Self> {
            let this = Self::alloc(mtm).set_ivars(GuestHandlerIvars {
                app,
                panel_id,
                token,
            });
            unsafe { msg_send![super(this), init] }
        }
    }

    pub(super) fn attach(app: &AppHandle, w: &Webview, id: &str, token: &str) {
        let app_c = app.clone();
        let id_c = id.to_string();
        let tok_c = token.to_string();
        let _ = w.with_webview(move |platform| {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let wk = unsafe { &*(platform.inner() as *const WKWebView) };
            let ucc = unsafe { wk.configuration().userContentController() };
            let world = unsafe { WKContentWorld::defaultClientWorld(mtm) };
            let name = NSString::from_str(GUEST_HANDLER_NAME);
            unsafe {
                ucc.removeScriptMessageHandlerForName_contentWorld(&name, &world);
            }
            let handler = HpGuestMessageHandler::new(mtm, app_c, id_c, tok_c.clone());
            let proto = ProtocolObject::from_ref(&*handler);
            let isolated_src = NSString::from_str(&build_isolated_new_window_script(&tok_c));
            let user_script = unsafe {
                WKUserScript::initWithSource_injectionTime_forMainFrameOnly_inContentWorld(
                    mtm.alloc::<WKUserScript>(),
                    &isolated_src,
                    WKUserScriptInjectionTime::AtDocumentStart,
                    false,
                    &world,
                )
            };
            unsafe {
                ucc.addScriptMessageHandler_contentWorld_name(proto, &world, &name);
                ucc.addUserScript(&user_script);
                // Also evaluate once immediately in defaultClientWorld so an already-loading initial page gets the hook too.
                wk.evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                    &isolated_src,
                    None,
                    &world,
                    None,
                );
            }
        });
    }

    pub(super) fn detach(w: &Webview) {
        let _ = w.with_webview(|platform| {
            let Some(mtm) = MainThreadMarker::new() else {
                return;
            };
            let wk = unsafe { &*(platform.inner() as *const WKWebView) };
            let ucc = unsafe { wk.configuration().userContentController() };
            let world = unsafe { WKContentWorld::defaultClientWorld(mtm) };
            let name = NSString::from_str(GUEST_HANDLER_NAME);
            unsafe {
                ucc.removeScriptMessageHandlerForName_contentWorld(&name, &world);
            }
        });
    }
}

fn attach_guest_handler(app: &AppHandle, w: &Webview, id: &str, token: &str) {
    #[cfg(target_os = "macos")]
    mac_guest::attach(app, w, id, token);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, w, id, token);
    }
}

fn detach_guest_handler(w: &Webview) {
    #[cfg(target_os = "macos")]
    mac_guest::detach(w);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = w;
    }
}

// ---------------------------------------------------------------------------
// JSON-wrapped Script Evaluation (isolated defaultClientWorld + cross-platform fallback)
// ---------------------------------------------------------------------------

fn has_unquoted_semicolon(src: &str) -> bool {
    let mut chars = src.chars().peekable();
    let mut quote: Option<char> = None;
    while let Some(ch) = chars.next() {
        if let Some(q) = quote {
            if ch == '\\' {
                let _ = chars.next();
            } else if ch == q {
                quote = None;
            }
            continue;
        }
        match ch {
            '\'' | '"' | '`' => quote = Some(ch),
            '/' => {
                if chars.peek() == Some(&'/') {
                    chars.next();
                    for c in chars.by_ref() {
                        if c == '\n' {
                            break;
                        }
                    }
                } else if chars.peek() == Some(&'*') {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '*' && chars.peek() == Some(&'/') {
                            chars.next();
                            break;
                        }
                    }
                }
            }
            ';' => return true,
            _ => {}
        }
    }
    false
}

fn wrap_eval_js(js: &str) -> String {
    let trimmed = js.trim();
    if trimmed.is_empty() {
        return "(function(){return JSON.stringify({ok:true,data:null});})()".to_string();
    }
    let is_iife_expr = trimmed.starts_with("(function")
        || trimmed.starts_with("(()")
        || trimmed.starts_with("((function")
        || trimmed.starts_with("(async");
    let looks_like_statements = !is_iife_expr
        && (trimmed.starts_with("return ")
            || trimmed.starts_with("return;")
            || trimmed.starts_with("return(")
            || trimmed.starts_with("var ")
            || trimmed.starts_with("let ")
            || trimmed.starts_with("const ")
            || trimmed.starts_with("if ")
            || trimmed.starts_with("if(")
            || trimmed.starts_with("for ")
            || trimmed.starts_with("for(")
            || trimmed.starts_with("while ")
            || trimmed.starts_with("while(")
            || trimmed.starts_with("try ")
            || trimmed.starts_with("try{")
            || trimmed.starts_with("throw ")
            || trimmed.starts_with("function ")
            || has_unquoted_semicolon(trimmed));
    if looks_like_statements {
        format!(
            "(function(){{try{{var __r=(function(){{\n{trimmed}\n}})();return JSON.stringify({{ok:true,data:__r===undefined?null:__r}});}}catch(e){{return JSON.stringify({{ok:false,error:String(e&&e.message||e)}});}}}})()"
        )
    } else {
        format!(
            "(function(){{try{{var __r=({trimmed});return JSON.stringify({{ok:true,data:__r===undefined?null:__r}});}}catch(e){{return JSON.stringify({{ok:false,error:String(e&&e.message||e)}});}}}})()"
        )
    }
}

fn parse_eval_envelope(raw: &str) -> Result<Value, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Value::Null);
    }
    let first: Value = serde_json::from_str(trimmed)
        .map_err(|e| format!("invalid eval json response: {e}"))?;
    let envelope = match first {
        Value::String(inner) => serde_json::from_str::<Value>(&inner).unwrap_or(Value::String(inner)),
        other => other,
    };
    if let Some(obj) = envelope.as_object() {
        if let Some(ok) = obj.get("ok").and_then(Value::as_bool) {
            return if ok {
                Ok(obj.get("data").cloned().unwrap_or(Value::Null))
            } else {
                Err(obj
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("script evaluation failed")
                    .to_string())
            };
        }
    }
    Ok(envelope)
}

async fn eval_webview_json(
    w: &Webview,
    js: &str,
    isolated_world: bool,
    timeout_ms: u64,
) -> Result<Value, String> {
    let wrapped = wrap_eval_js(js);

    #[cfg(target_os = "macos")]
    if isolated_world {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
        let tx_cell = Arc::new(Mutex::new(Some(tx)));
        let tx_err = Arc::clone(&tx_cell);
        let script = wrapped.clone();
        let res = w.with_webview(move |platform| {
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                if let Some(t) = tx_cell.lock().ok().and_then(|mut g| g.take()) {
                    let _ = t.send(Err("not on the main thread".into()));
                }
                return;
            };
            let wk = unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
            let world = unsafe { objc2_web_kit::WKContentWorld::defaultClientWorld(mtm) };
            let ns_js = objc2_foundation::NSString::from_str(&script);
            let tx_done = Arc::clone(&tx_cell);
            let handler = block2::RcBlock::new(
                move |val: *mut objc2::runtime::AnyObject, err: *mut objc2_foundation::NSError| {
                    let out = if !err.is_null() {
                        Err(unsafe { (*err).localizedDescription().to_string() })
                    } else if !val.is_null() {
                        let obj = unsafe { &*val };
                        if let Some(ns_str) = obj.downcast_ref::<objc2_foundation::NSString>() {
                            Ok(ns_str.to_string())
                        } else {
                            Ok(String::new())
                        }
                    } else {
                        Ok(String::new())
                    };
                    if let Some(t) = tx_done.lock().ok().and_then(|mut g| g.take()) {
                        let _ = t.send(out);
                    }
                },
            );
            unsafe {
                wk.evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                    &ns_js,
                    None,
                    &world,
                    Some(&handler),
                );
            }
        });
        if let Err(e) = res {
            if let Some(t) = tx_err.lock().ok().and_then(|mut g| g.take()) {
                let _ = t.send(Err(e.to_string()));
            }
            return Err(e.to_string());
        }
        return match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(Ok(raw))) => parse_eval_envelope(&raw),
            Ok(Ok(Err(e))) => Err(e),
            Ok(Err(_)) => Err("浏览器脚本回调通道已关闭".into()),
            Err(_) => Err("浏览器页面脚本响应超时".into()),
        };
    }

    #[cfg(not(target_os = "macos"))]
    let _ = isolated_world;

    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx_cell = Arc::new(Mutex::new(Some(tx)));
    let tx_cb = Arc::clone(&tx_cell);
    w.eval_with_callback(wrapped, move |raw| {
        if let Some(t) = tx_cb.lock().ok().and_then(|mut g| g.take()) {
            let _ = t.send(raw);
        }
    })
    .map_err(|e| e.to_string())?;

    match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
        Ok(Ok(raw)) => parse_eval_envelope(&raw),
        Ok(Err(_)) => Err("浏览器脚本回调通道已关闭".into()),
        Err(_) => Err("浏览器页面脚本响应超时".into()),
    }
}

fn fire_and_forget_isolated_js(w: &Webview, js: String) {
    #[cfg(target_os = "macos")]
    {
        let _ = w.with_webview(move |platform| {
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                return;
            };
            let wk = unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
            let world = unsafe { objc2_web_kit::WKContentWorld::defaultClientWorld(mtm) };
            let ns_js = objc2_foundation::NSString::from_str(&js);
            unsafe {
                wk.evaluateJavaScript_inFrame_inContentWorld_completionHandler(
                    &ns_js, None, &world, None,
                );
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = w.eval(&js);
    }
}

// ---------------------------------------------------------------------------
// Guest Grab & Numbered Pins Runtime + Find-in-Page + Color Scheme Scripts
// ---------------------------------------------------------------------------

const GUEST_RUNTIME_JS: &str = r###"
(function(token, titlePrefix, handlerName){
  var g = globalThis;
  if (g.__hpGuestRt && g.__hpGuestRt.__v === 1) {
    g.__hpGuestRt.token = token;
    return g.__hpGuestRt;
  }

  var state = {
    __v: 1,
    token: token,
    mode: "off",
    pins: [],
    rootHost: null,
    shadow: null,
    hoverBox: null,
    hoverBadge: null,
    pinsLayer: null,
    pinEls: new Map(),
    listenersOn: false,
    pinTrackOn: false,
    mutationObserver: null,
    hoverRaf: 0,
    pinRaf: 0,
    pendingHoverPt: null,
    lastHoverEl: null
  };

  function send(obj) {
    try {
      var payload = Object.assign({}, obj, { token: state.token });
      var encoded = JSON.stringify(payload);
      if (
        typeof window !== "undefined" &&
        window.webkit &&
        window.webkit.messageHandlers &&
        window.webkit.messageHandlers[handlerName]
      ) {
        window.webkit.messageHandlers[handlerName].postMessage(encoded);
        return;
      }
      var prev = document.title || "";
      var b64 = btoa(unescape(encodeURIComponent(encoded)));
      document.title = titlePrefix + state.token + ":" + b64;
      setTimeout(function() {
        if (document.title.indexOf(titlePrefix) === 0) {
          document.title = prev;
        }
      }, 20);
    } catch (_e) {}
  }

  function cssEscape(str) {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(str);
    }
    return String(str).replace(/[^a-zA-Z0-9_-]/g, function(ch) {
      return "\\" + ch;
    });
  }

  function getClassString(el) {
    if (!el) return "";
    if (typeof el.className === "string") return el.className.trim();
    if (el.className && typeof el.className.baseVal === "string") return el.className.baseVal.trim();
    return "";
  }

  function simplePart(el) {
    if (!el || el.nodeType !== 1) return "";
    if (el.id) {
      return "#" + cssEscape(el.id);
    }
    var tag = (el.tagName || "div").toLowerCase();
    var cls = getClassString(el)
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map(function(c) { return "." + cssEscape(c); })
      .join("");
    return tag + cls;
  }

  function isUnique(sel) {
    try {
      return document.querySelectorAll(sel).length === 1;
    } catch (_e) {
      return false;
    }
  }

  function nthPart(el) {
    var base = simplePart(el);
    if (!el.parentElement) return base;
    var tag = el.tagName;
    var idx = 1;
    var sib = el.previousElementSibling;
    while (sib) {
      if (sib.tagName === tag) idx += 1;
      sib = sib.previousElementSibling;
    }
    return base + ":nth-of-type(" + idx + ")";
  }

  function buildUniqueSelector(el) {
    if (!el || el.nodeType !== 1) return "element";
    if (el.id) {
      var idSel = "#" + cssEscape(el.id);
      if (isUnique(idSel)) return idSel.slice(0, 700);
    }
    var own = simplePart(el);
    if (isUnique(own)) return own.slice(0, 700);
    var parts = [];
    var cur = el;
    for (var depth = 0; cur && cur.nodeType === 1 && depth < 6; depth += 1) {
      var seg = cur.id ? "#" + cssEscape(cur.id) : nthPart(cur);
      parts.unshift(seg);
      var candidate = parts.join(" > ");
      if (cur.id || isUnique(candidate)) {
        return candidate.slice(0, 700);
      }
      cur = cur.parentElement;
    }
    return parts.join(" > ").slice(0, 700) || own;
  }

  function sanitizeUrl(raw) {
    try {
      var u = new URL(raw);
      if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "file:") {
        u.search = "";
        u.hash = "";
        return u.toString();
      }
      return raw === "about:blank" ? "about:blank" : "";
    } catch (_e) {
      return raw === "about:blank" ? "about:blank" : "";
    }
  }

  function isElementFixed(el) {
    var cur = el;
    while (cur && cur.nodeType === 1) {
      var pos = window.getComputedStyle(cur).position;
      if (pos === "fixed" || pos === "sticky") return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function implicitRole(el) {
    var explicit = el.getAttribute && el.getAttribute("role");
    if (explicit) return explicit.trim().slice(0, 100);
    var tag = (el.tagName || "").toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "img") return "img";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    if (tag === "header") return "banner";
    if (tag === "footer") return "contentinfo";
    if (tag === "textarea") return "textbox";
    if (tag === "select") return "combobox";
    if (tag === "input") {
      var t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "submit" || t === "button" || t === "reset") return "button";
      return "textbox";
    }
    return "";
  }

  function accessibleName(el) {
    var aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim().slice(0, 300);
    var alt = el.getAttribute && el.getAttribute("alt");
    if (alt && alt.trim()) return alt.trim().slice(0, 300);
    var title = el.getAttribute && el.getAttribute("title");
    if (title && title.trim()) return title.trim().slice(0, 300);
    var placeholder = el.getAttribute && el.getAttribute("placeholder");
    if (placeholder && placeholder.trim()) return placeholder.trim().slice(0, 300);
    var txt = (el.textContent || "").trim().replace(/\s+/g, " ");
    return txt.slice(0, 120);
  }

  function buildPayload(el) {
    var rect = el.getBoundingClientRect();
    var cs = window.getComputedStyle(el);
    var attrs = {};
    var attrList = el.attributes || [];
    for (var i = 0; i < attrList.length && i < 24; i += 1) {
      var a = attrList[i];
      if (!a || !a.name) continue;
      attrs[a.name] = String(a.value || "").slice(0, 300);
    }
    var fullParts = [];
    var ancestors = [];
    var cur = el;
    while (cur && cur.nodeType === 1 && fullParts.length < 12) {
      var p = simplePart(cur);
      fullParts.unshift(p);
      if (cur !== el && ancestors.length < 10) ancestors.unshift(p);
      cur = cur.parentElement;
    }
    var nearbyText = [];
    var nearbyElements = [];
    if (el.parentElement) {
      var children = el.parentElement.children;
      for (var j = 0; j < children.length; j += 1) {
        var sib = children[j];
        if (sib === el || sib === state.rootHost) continue;
        var stxt = (sib.textContent || "").trim().replace(/\s+/g, " ").slice(0, 200);
        if (stxt && nearbyText.length < 10) nearbyText.push(stxt);
        if (nearbyElements.length < 6) nearbyElements.push(simplePart(sib).slice(0, 160));
      }
    }
    var selObj = window.getSelection ? window.getSelection() : null;
    var sx = window.scrollX || 0;
    var sy = window.scrollY || 0;
    return {
      page: {
        sanitizedUrl: sanitizeUrl(window.location.href),
        title: (document.title || "").slice(0, 300),
        viewportWidth: window.innerWidth || 0,
        viewportHeight: window.innerHeight || 0,
        scrollX: sx,
        scrollY: sy,
        capturedAt: new Date().toISOString()
      },
      target: {
        tagName: (el.tagName || "element").toLowerCase(),
        selector: buildUniqueSelector(el),
        elementPath: fullParts.slice(-4).join(" > ").slice(0, 900),
        fullPath: fullParts.join(" > ").slice(0, 900),
        cssClasses: getClassString(el).slice(0, 500),
        textSnippet: (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 200),
        selectedText: selObj ? String(selObj).trim().slice(0, 500) : "",
        htmlSnippet: (el.outerHTML || "").slice(0, 4096),
        sourceFile: "",
        reactComponents: "",
        nearbyElements: nearbyElements,
        isFixed: isElementFixed(el),
        attributes: attrs,
        accessibility: {
          role: implicitRole(el),
          accessibleName: accessibleName(el)
        },
        rectViewport: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
        rectPage: { x: rect.left + sx, y: rect.top + sy, width: rect.width, height: rect.height },
        computedStyles: {
          display: cs.display,
          position: cs.position,
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          fontSize: cs.fontSize,
          fontWeight: cs.fontWeight,
          fontFamily: cs.fontFamily,
          lineHeight: cs.lineHeight,
          padding: cs.padding,
          margin: cs.margin,
          borderRadius: cs.borderRadius,
          width: cs.width,
          height: cs.height,
          opacity: cs.opacity,
          zIndex: cs.zIndex
        }
      },
      nearbyText: nearbyText,
      ancestorPath: ancestors,
      screenshot: null
    };
  }

  function ensureRoot() {
    if (state.rootHost && document.documentElement && document.documentElement.contains(state.rootHost)) {
      return true;
    }
    if (!document.documentElement) return false;
    var existing = document.getElementById("__hp_grab_root__");
    if (existing) existing.remove();
    var host = document.createElement("div");
    host.id = "__hp_grab_root__";
    host.style.cssText = "position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:visible;";
    var shadow = host.attachShadow({ mode: "closed" });
    var style = document.createElement("style");
    style.textContent = [
      ".hp-hover-box{position:fixed;border:2px solid #F27BA6;border-radius:4px;background:rgba(242,123,166,0.12);box-shadow:0 0 0 1px rgba(255,255,255,0.72);pointer-events:none;display:none;box-sizing:border-box;}",
      ".hp-hover-badge{position:fixed;background:#2A2231;color:#FFF6F9;border:1px solid rgba(242,123,166,0.65);border-radius:6px;padding:2px 7px;font:600 11px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;max-width:340px;overflow:hidden;text-overflow:ellipsis;pointer-events:none;display:none;box-shadow:0 4px 12px rgba(0,0,0,0.22);}",
      ".hp-pins-layer{position:fixed;inset:0;pointer-events:none;}",
      ".hp-pin{position:fixed;width:24px;height:24px;margin:-12px 0 0 -12px;border-radius:999px;background:#F27BA6;color:#FFFFFF;border:2px solid #FFFFFF;box-shadow:0 2px 8px rgba(42,34,49,0.28);font:700 11px/1 -apple-system,BlinkMacSystemFont,sans-serif;display:flex;align-items:center;justify-content:center;cursor:pointer;pointer-events:auto;user-select:none;padding:0;transition:transform 120ms ease,box-shadow 120ms ease;}",
      ".hp-pin:hover{transform:scale(1.14);}",
      ".hp-pin.is-question{background:#B67AF2;}",
      ".hp-pin.is-active{transform:scale(1.18);box-shadow:0 0 0 3px rgba(242,123,166,0.45),0 3px 10px rgba(42,34,49,0.34);}"
    ].join("\n");
    shadow.appendChild(style);
    var hoverBox = document.createElement("div");
    hoverBox.className = "hp-hover-box";
    var hoverBadge = document.createElement("div");
    hoverBadge.className = "hp-hover-badge";
    var pinsLayer = document.createElement("div");
    pinsLayer.className = "hp-pins-layer";
    shadow.appendChild(hoverBox);
    shadow.appendChild(hoverBadge);
    shadow.appendChild(pinsLayer);
    document.documentElement.appendChild(host);
    state.rootHost = host;
    state.shadow = shadow;
    state.hoverBox = hoverBox;
    state.hoverBadge = hoverBadge;
    state.pinsLayer = pinsLayer;
    state.pinEls.clear();
    return true;
  }

  function hideHover() {
    if (state.hoverBox) state.hoverBox.style.display = "none";
    if (state.hoverBadge) state.hoverBadge.style.display = "none";
    state.lastHoverEl = null;
  }

  function maybeCleanupRoot() {
    if (state.mode === "off" && state.pins.length === 0) {
      hideHover();
      if (state.rootHost) {
        state.rootHost.remove();
        state.rootHost = null;
        state.shadow = null;
        state.hoverBox = null;
        state.hoverBadge = null;
        state.pinsLayer = null;
        state.pinEls.clear();
      }
    }
  }

  function pickElementAt(x, y) {
    var el = document.elementFromPoint(x, y);
    if (!el || el === state.rootHost) return null;
    if (el === document.documentElement || el === document.body) return el;
    return el;
  }

  function updateHoverNow() {
    state.hoverRaf = 0;
    if (state.mode === "off" || !state.pendingHoverPt) return;
    var pt = state.pendingHoverPt;
    state.pendingHoverPt = null;
    if (!ensureRoot()) return;
    var el = pickElementAt(pt.x, pt.y);
    if (!el) {
      hideHover();
      return;
    }
    var r = el.getBoundingClientRect();
    state.hoverBox.style.display = "block";
    state.hoverBox.style.left = Math.round(r.left) + "px";
    state.hoverBox.style.top = Math.round(r.top) + "px";
    state.hoverBox.style.width = Math.max(2, Math.round(r.width)) + "px";
    state.hoverBox.style.height = Math.max(2, Math.round(r.height)) + "px";

    var sel = simplePart(el);
    state.hoverBadge.textContent = sel + " (" + Math.round(r.width) + "x" + Math.round(r.height) + ")";
    state.hoverBadge.style.display = "block";
    var badgeTop = r.top >= 28 ? r.top - 24 : Math.min(window.innerHeight - 26, r.bottom + 6);
    var badgeLeft = Math.max(6, Math.min(window.innerWidth - 220, r.left));
    state.hoverBadge.style.left = Math.round(badgeLeft) + "px";
    state.hoverBadge.style.top = Math.round(Math.max(4, badgeTop)) + "px";

    if (el !== state.lastHoverEl) {
      state.lastHoverEl = el;
      send({
        kind: "grab-hover",
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
        tagName: (el.tagName || "element").toLowerCase(),
        selector: sel
      });
    }
  }

  function onPointerMove(e) {
    if (state.mode === "off") return;
    state.pendingHoverPt = { x: e.clientX, y: e.clientY };
    if (!state.hoverRaf) {
      state.hoverRaf = requestAnimationFrame(updateHoverNow);
    }
  }

  function onPick(e) {
    if (state.mode === "off") return;
    if (e.target === state.rootHost) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    var el = pickElementAt(e.clientX, e.clientY);
    if (!el) return;
    hideHover();
    var payload = buildPayload(el);
    send({
      kind: "grab-pick",
      viaContextMenu: e.type === "contextmenu",
      payload: payload
    });
  }

  function onKeyDown(e) {
    if (state.mode === "off") return;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopImmediatePropagation();
      setMode("off");
      send({ kind: "grab-cancel" });
    }
  }

  function attachGrabListeners() {
    if (state.listenersOn) return;
    state.listenersOn = true;
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("click", onPick, true);
    document.addEventListener("contextmenu", onPick, true);
    document.addEventListener("keydown", onKeyDown, true);
  }

  function detachGrabListeners() {
    if (!state.listenersOn) return;
    state.listenersOn = false;
    document.removeEventListener("pointermove", onPointerMove, true);
    document.removeEventListener("click", onPick, true);
    document.removeEventListener("contextmenu", onPick, true);
    document.removeEventListener("keydown", onKeyDown, true);
    if (state.hoverRaf) {
      cancelAnimationFrame(state.hoverRaf);
      state.hoverRaf = 0;
    }
    hideHover();
  }

  function positionPinsNow() {
    state.pinRaf = 0;
    if (!state.pins.length || !state.pinsLayer) return;
    var sx = window.scrollX || 0;
    var sy = window.scrollY || 0;
    var vw = window.innerWidth || 0;
    var vh = window.innerHeight || 0;
    for (var i = 0; i < state.pins.length; i += 1) {
      var pin = state.pins[i];
      var btn = state.pinEls.get(pin.id);
      if (!btn) continue;
      var rx = null;
      var ry = null;
      var visible = true;
      if (pin.selector) {
        try {
          var target = document.querySelector(pin.selector);
          if (target) {
            var r = target.getBoundingClientRect();
            if (r.width > 0 || r.height > 0) {
              rx = r.left + Math.max(8, r.width - 4);
              ry = r.top + 4;
              if (r.bottom < -24 || r.top > vh + 24 || r.right < -24 || r.left > vw + 24) {
                visible = false;
              }
            }
          }
        } catch (_e) {}
      }
      if (rx === null || ry === null) {
        var rp = pin.rectPage || { x: 0, y: 0, width: 0, height: 0 };
        var vx = pin.isFixed ? rp.x : rp.x - sx;
        var vy = pin.isFixed ? rp.y : rp.y - sy;
        rx = vx + Math.max(8, (rp.width || 0) - 4);
        ry = vy + 4;
        if (vy + (rp.height || 0) < -24 || vy > vh + 24 || vx + (rp.width || 0) < -24 || vx > vw + 24) {
          visible = false;
        }
      }
      if (!visible) {
        btn.style.display = "none";
      } else {
        btn.style.display = "flex";
        btn.style.left = Math.round(Math.max(12, Math.min(vw - 12, rx))) + "px";
        btn.style.top = Math.round(Math.max(12, Math.min(vh - 12, ry))) + "px";
      }
    }
  }

  function schedulePinUpdate() {
    if (!state.pins.length || state.pinRaf) return;
    state.pinRaf = requestAnimationFrame(positionPinsNow);
  }

  function attachPinTracking() {
    if (state.pinTrackOn) return;
    state.pinTrackOn = true;
    window.addEventListener("scroll", schedulePinUpdate, true);
    window.addEventListener("resize", schedulePinUpdate, true);
    if (typeof MutationObserver === "function" && document.documentElement) {
      state.mutationObserver = new MutationObserver(schedulePinUpdate);
      state.mutationObserver.observe(document.body || document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["style", "class"]
      });
    }
  }

  function detachPinTracking() {
    if (!state.pinTrackOn) return;
    state.pinTrackOn = false;
    window.removeEventListener("scroll", schedulePinUpdate, true);
    window.removeEventListener("resize", schedulePinUpdate, true);
    if (state.mutationObserver) {
      state.mutationObserver.disconnect();
      state.mutationObserver = null;
    }
    if (state.pinRaf) {
      cancelAnimationFrame(state.pinRaf);
      state.pinRaf = 0;
    }
  }

  function setMode(nextMode) {
    state.mode = nextMode === "grab" || nextMode === "annotate" ? nextMode : "off";
    if (state.mode !== "off") {
      ensureRoot();
      attachGrabListeners();
    } else {
      detachGrabListeners();
      maybeCleanupRoot();
    }
  }

  function syncPins(nextPins) {
    state.pins = Array.isArray(nextPins) ? nextPins : [];
    if (state.pins.length === 0) {
      detachPinTracking();
      if (state.pinsLayer) {
        state.pinsLayer.textContent = "";
      }
      state.pinEls.clear();
      maybeCleanupRoot();
      return;
    }
    if (!ensureRoot()) return;
    state.pinsLayer.textContent = "";
    state.pinEls.clear();
    for (var i = 0; i < state.pins.length; i += 1) {
      (function(pin) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.className = "hp-pin"
          + (pin.intent === "question" ? " is-question" : "")
          + (pin.active ? " is-active" : "");
        btn.textContent = String(pin.badge);
        if (pin.commentPreview) {
          btn.title = String(pin.commentPreview).slice(0, 120);
        }
        btn.addEventListener("click", function(e) {
          e.preventDefault();
          e.stopPropagation();
          send({ kind: "pin-click", annotationId: pin.id });
        });
        state.pinsLayer.appendChild(btn);
        state.pinEls.set(pin.id, btn);
      })(state.pins[i]);
    }
    attachPinTracking();
    positionPinsNow();
  }

  state.setMode = setMode;
  state.syncPins = syncPins;
  g.__hpGuestRt = state;
  return state;
})
"###;

const FIND_SCRIPT_JS: &str = r###"
(function(query, opts){
  var g = globalThis;
  var STYLE_ID = "__hp_find_style__";
  var HIGHLIGHT_ALL = "hp-find";
  var HIGHLIGHT_ACTIVE = "hp-find-active";

  function clearMarks() {
    var marks = document.querySelectorAll("mark[data-hp-find]");
    for (var i = 0; i < marks.length; i += 1) {
      var m = marks[i];
      var parent = m.parentNode;
      if (!parent) continue;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
      parent.normalize();
    }
  }

  function clearAll() {
    try {
      if (typeof CSS !== "undefined" && CSS.highlights) {
        CSS.highlights.delete(HIGHLIGHT_ALL);
        CSS.highlights.delete(HIGHLIGHT_ACTIVE);
      }
    } catch (_e) {}
    clearMarks();
    var st = document.getElementById(STYLE_ID);
    if (st) st.remove();
    g.__hpFindState = null;
  }

  if (!opts || opts.clear || !query) {
    clearAll();
    return { activeMatchOrdinal: 0, matches: 0 };
  }

  var matchCase = Boolean(opts.matchCase);
  var forward = opts.forward !== false;
  var findNext = Boolean(opts.findNext);
  var needle = matchCase ? query : query.toLowerCase();

  var styleEl = document.getElementById(STYLE_ID);
  if (!styleEl && document.head) {
    styleEl = document.createElement("style");
    styleEl.id = STYLE_ID;
    styleEl.textContent = [
      "::highlight(hp-find){background-color:rgba(242,123,166,0.34);color:inherit;}",
      "::highlight(hp-find-active){background-color:#F27BA6;color:#FFFFFF;}",
      "mark[data-hp-find]{background:rgba(242,123,166,0.34);color:inherit;border-radius:2px;padding:0;}",
      "mark[data-hp-find-active=\"1\"]{background:#F27BA6;color:#FFFFFF;}"
    ].join("\n");
    document.head.appendChild(styleEl);
  }

  clearMarks();
  var root = document.body || document.documentElement;
  if (!root) {
    return { activeMatchOrdinal: 0, matches: 0 };
  }

  var hits = [];
  var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: function(node) {
      var p = node.parentElement;
      if (!p) return NodeFilter.FILTER_REJECT;
      var tag = p.tagName;
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE") {
        return NodeFilter.FILTER_REJECT;
      }
      if (p.id === "__hp_grab_root__" || (p.closest && p.closest("#__hp_grab_root__"))) {
        return NodeFilter.FILTER_REJECT;
      }
      var cs = window.getComputedStyle(p);
      if (cs.display === "none" || cs.visibility === "hidden") {
        return NodeFilter.FILTER_REJECT;
      }
      return NodeFilter.FILTER_ACCEPT;
    }
  });

  var node;
  while ((node = walker.nextNode())) {
    var text = node.nodeValue || "";
    if (!text) continue;
    var hay = matchCase ? text : text.toLowerCase();
    var idx = hay.indexOf(needle);
    while (idx !== -1 && hits.length < 2000) {
      hits.push({ node: node, start: idx, end: idx + needle.length });
      idx = hay.indexOf(needle, idx + Math.max(1, needle.length));
    }
  }

  var total = hits.length;
  if (total === 0) {
    try {
      if (typeof CSS !== "undefined" && CSS.highlights) {
        CSS.highlights.delete(HIGHLIGHT_ALL);
        CSS.highlights.delete(HIGHLIGHT_ACTIVE);
      }
    } catch (_e) {}
    g.__hpFindState = { query: query, matchCase: matchCase, index: -1 };
    return { activeMatchOrdinal: 0, matches: 0 };
  }

  var prev = g.__hpFindState;
  var nextIndex;
  if (findNext && prev && prev.query === query && prev.matchCase === matchCase && typeof prev.index === "number" && prev.index >= 0) {
    nextIndex = (prev.index + (forward ? 1 : -1) + total) % total;
  } else {
    nextIndex = forward ? 0 : total - 1;
  }
  g.__hpFindState = { query: query, matchCase: matchCase, index: nextIndex };

  var useCustomHighlight = typeof CSS !== "undefined" && Boolean(CSS.highlights) && typeof Highlight === "function";
  if (useCustomHighlight) {
    try {
      var ranges = [];
      for (var r = 0; r < hits.length; r += 1) {
        var range = document.createRange();
        range.setStart(hits[r].node, hits[r].start);
        range.setEnd(hits[r].node, hits[r].end);
        ranges.push(range);
      }
      CSS.highlights.set(HIGHLIGHT_ALL, new Highlight(...ranges));
      CSS.highlights.set(HIGHLIGHT_ACTIVE, new Highlight(ranges[nextIndex]));
      var activeEl = hits[nextIndex].node.parentElement;
      if (activeEl && activeEl.scrollIntoView) {
        activeEl.scrollIntoView({ block: "center", inline: "nearest" });
      }
      return { activeMatchOrdinal: nextIndex + 1, matches: total };
    } catch (_e) {}
  }

  // Fallback for engines without CSS Custom Highlight API: wrap in reverse order.
  var activeMark = null;
  for (var k = hits.length - 1; k >= 0; k -= 1) {
    try {
      var h = hits[k];
      var mr = document.createRange();
      mr.setStart(h.node, h.start);
      mr.setEnd(h.node, h.end);
      var mark = document.createElement("mark");
      mark.setAttribute("data-hp-find", "1");
      if (k === nextIndex) {
        mark.setAttribute("data-hp-find-active", "1");
        activeMark = mark;
      }
      mr.surroundContents(mark);
    } catch (_e) {}
  }
  if (activeMark && activeMark.scrollIntoView) {
    activeMark.scrollIntoView({ block: "center", inline: "nearest" });
  }
  return { activeMatchOrdinal: nextIndex + 1, matches: total };
})
"###;

fn build_guest_mode_script(token: &str, mode: &str) -> String {
    let tok = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".into());
    let prefix = serde_json::to_string(GUEST_TITLE_PREFIX).unwrap_or_else(|_| "\"\"".into());
    let mode_s = serde_json::to_string(mode).unwrap_or_else(|_| "\"off\"".into());
    format!(
        "var __rt = ({GUEST_RUNTIME_JS})({tok}, {prefix}, \"hpGuest\"); __rt.setMode({mode_s}); return true;"
    )
}

fn build_guest_pins_script(token: &str, pins: &[BrowserGuestPin]) -> String {
    let tok = serde_json::to_string(token).unwrap_or_else(|_| "\"\"".into());
    let prefix = serde_json::to_string(GUEST_TITLE_PREFIX).unwrap_or_else(|_| "\"\"".into());
    let pins_json = serde_json::to_string(pins).unwrap_or_else(|_| "[]".into());
    format!(
        "var __rt = ({GUEST_RUNTIME_JS})({tok}, {prefix}, \"hpGuest\"); __rt.syncPins({pins_json}); return true;"
    )
}

fn build_color_scheme_css_script(scheme: &str) -> String {
    match scheme {
        "dark" | "light" => {
            let cs = serde_json::to_string(scheme).unwrap_or_else(|_| "\"light\"".into());
            format!(
                "(function(){{var el=document.getElementById('__hp_cs__');if(!el){{el=document.createElement('style');el.id='__hp_cs__';(document.head||document.documentElement).appendChild(el);}}el.textContent=':root{{color-scheme:'+{cs}+';}}';}})()"
            )
        }
        _ => "(function(){var el=document.getElementById('__hp_cs__');if(el)el.remove();})()".to_string(),
    }
}

fn apply_color_scheme_to_webview(w: &Webview, scheme: &str) {
    #[cfg(target_os = "macos")]
    {
        let scheme_owned = scheme.to_string();
        let _ = w.with_webview(move |platform| {
            use objc2_app_kit::{
                NSAppearance, NSAppearanceCustomization, NSAppearanceNameAqua,
                NSAppearanceNameDarkAqua,
            };
            let wk = unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
            match scheme_owned.as_str() {
                "dark" => {
                    if let Some(app) = NSAppearance::appearanceNamed(unsafe { NSAppearanceNameDarkAqua }) {
                        wk.setAppearance(Some(&app));
                    }
                }
                "light" => {
                    if let Some(app) = NSAppearance::appearanceNamed(unsafe { NSAppearanceNameAqua }) {
                        wk.setAppearance(Some(&app));
                    }
                }
                _ => {
                    wk.setAppearance(None);
                }
            }
        });
    }
    let css_js = build_color_scheme_css_script(scheme);
    let _ = w.eval(&css_js);
}

fn reapply_panel_state_after_load(w: &Webview, id: &str) {
    let snapshot = {
        let guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
        guard.get(id).cloned()
    };
    let Some(st) = snapshot else {
        return;
    };
    if st.color_scheme != "match" {
        apply_color_scheme_to_webview(w, &st.color_scheme);
    }
    if st.grab_mode != "off" {
        let js = format!(
            "(function(){{{}}})()",
            build_guest_mode_script(&st.guest_token, &st.grab_mode)
        );
        fire_and_forget_isolated_js(w, js);
    }
    if !st.pins.is_empty() {
        let js = format!(
            "(function(){{{}}})()",
            build_guest_pins_script(&st.guest_token, &st.pins)
        );
        fire_and_forget_isolated_js(w, js);
    }
}

// ---------------------------------------------------------------------------
// Native Workbench Parity Commands
// ---------------------------------------------------------------------------

/// Captures a full-resolution lossless PNG (`data:image/png;base64,...`) of an open native
/// browser panel for screenshot markup and frozen overlay backdrops.
#[tauri::command]
pub async fn browser_capture_screenshot(
    app: AppHandle,
    id: String,
) -> Result<Option<String>, String> {
    let Ok(w) = panel(&app, &id) else {
        return Ok(None);
    };
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Option<Vec<u8>>>();
        let tx_cell = Arc::new(Mutex::new(Some(tx)));
        let tx_err = Arc::clone(&tx_cell);
        let res = w.with_webview(move |platform| {
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                if let Some(t) = tx_cell.lock().ok().and_then(|mut g| g.take()) {
                    let _ = t.send(None);
                }
                return;
            };
            let wk: &objc2_web_kit::WKWebView =
                unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
            let view_size = wk.bounds().size;
            if !is_valid_snapshot_view_size(view_size.width, view_size.height) {
                if let Some(t) = tx_cell.lock().ok().and_then(|mut g| g.take()) {
                    let _ = t.send(None);
                }
                return;
            }
            let cfg = unsafe { objc2_web_kit::WKSnapshotConfiguration::new(mtm) };
            if view_size.width > MAX_SCREENSHOT_WIDTH_PT {
                let capped = objc2_foundation::NSNumber::new_f64(MAX_SCREENSHOT_WIDTH_PT);
                unsafe {
                    cfg.setSnapshotWidth(Some(&capped));
                }
            }
            unsafe {
                cfg.setAfterScreenUpdates(true);
            }
            let tx_done = Arc::clone(&tx_cell);
            let handler = block2::RcBlock::new(
                move |image: *mut objc2_app_kit::NSImage, err: *mut objc2_foundation::NSError| {
                    let tiff_bytes = if !err.is_null() || image.is_null() {
                        None
                    } else {
                        unsafe {
                            (&*image)
                                .TIFFRepresentation()
                                .map(|tiff| tiff.as_bytes_unchecked().to_vec())
                        }
                    };
                    if let Some(t) = tx_done.lock().ok().and_then(|mut g| g.take()) {
                        let _ = t.send(tiff_bytes);
                    }
                },
            );
            unsafe {
                wk.takeSnapshotWithConfiguration_completionHandler(Some(&cfg), &handler);
            }
        });
        if res.is_err() {
            if let Some(t) = tx_err.lock().ok().and_then(|mut g| g.take()) {
                let _ = t.send(None);
            }
            return Ok(None);
        }
        let Some(tiff_bytes) =
            (match tokio::time::timeout(Duration::from_secs(5), rx).await {
                Ok(Ok(val)) => val,
                _ => None,
            })
        else {
            return Ok(None);
        };
        let encoded = tokio::task::spawn_blocking(move || -> Option<String> {
            unsafe {
                let data = objc2_foundation::NSData::with_bytes(&tiff_bytes);
                let rep = objc2_app_kit::NSBitmapImageRep::imageRepWithData(&data)?;
                let props = objc2_foundation::NSDictionary::<
                    objc2_app_kit::NSBitmapImageRepPropertyKey,
                    objc2::runtime::AnyObject,
                >::new();
                let png = rep.representationUsingType_properties(
                    objc2_app_kit::NSBitmapImageFileType::PNG,
                    &props,
                )?;
                let bytes = png.as_bytes_unchecked();
                if bytes.is_empty() {
                    return None;
                }
                Some(prefixed_base64("data:image/png;base64,", bytes))
            }
        })
        .await
        .ok()
        .flatten();
        return Ok(encoded);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = w;
        Ok(None)
    }
}

/// Evaluates JavaScript inside panel `id` and returns the JSON-serialized result.
#[tauri::command]
pub async fn browser_eval(app: AppHandle, id: String, js: String) -> Result<Value, String> {
    let w = panel(&app, &id)?;
    eval_webview_json(&w, &js, false, 5_000).await
}

/// Sets the Element Grab / Annotate interaction mode (`"off" | "grab" | "annotate"`) inside
/// panel `id`'s isolated closed ShadowRoot overlay.
#[tauri::command]
pub async fn browser_grab_set_mode(
    app: AppHandle,
    id: String,
    mode: String,
) -> Result<(), String> {
    let normalized = match mode.trim() {
        "off" => "off",
        "grab" | "copy" => "grab",
        "annotate" => "annotate",
        _ => return Err("无效的元素抓取模式".into()),
    };
    let w = panel(&app, &id)?;
    let token = {
        let mut guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(id.clone()).or_insert_with(PanelState::new);
        entry.grab_mode = normalized.to_string();
        entry.guest_token.clone()
    };
    let script = build_guest_mode_script(&token, normalized);
    let res = eval_webview_json(&w, &script, true, 5_000).await;
    match &res {
        Ok(_) => logging::info(
            "browser",
            "grab mode updated",
            json!({ "id": id, "mode": normalized }),
        ),
        Err(err) => logging::warn(
            "browser",
            "grab mode update failed",
            json!({ "id": id, "mode": normalized, "error": err }),
        ),
    }
    let _ = res?;
    Ok(())
}

/// Syncs numbered design-annotation pin badges into panel `id`'s guest page overlay.
#[tauri::command]
pub async fn browser_pins_sync(
    app: AppHandle,
    id: String,
    pins: Vec<BrowserGuestPin>,
) -> Result<(), String> {
    let w = panel(&app, &id)?;
    let token = {
        let mut guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(id.clone()).or_insert_with(PanelState::new);
        entry.pins = pins.clone();
        entry.guest_token.clone()
    };
    let script = build_guest_pins_script(&token, &pins);
    let _ = eval_webview_json(&w, &script, true, 5_000).await?;
    Ok(())
}

/// Sets page zoom for panel `id`, clamped to `[0.25, 3.0]`.
#[tauri::command]
pub async fn browser_set_zoom(app: AppHandle, id: String, factor: f64) -> Result<(), String> {
    let w = panel(&app, &id)?;
    let clamped = clamp_zoom_factor(factor);
    let res = w.set_zoom(clamped).map_err(|e| e.to_string());
    logging::info(
        "browser",
        "panel zoom updated",
        json!({ "id": id, "zoom": clamped, "ok": res.is_ok() }),
    );
    res
}

/// Finds and highlights text inside panel `id` using CSS Custom Highlight API (with `<mark>` fallback).
#[tauri::command]
pub async fn browser_find(
    app: AppHandle,
    id: String,
    query: String,
    opts: Option<BrowserFindOptions>,
) -> Result<BrowserFindResult, String> {
    let w = panel(&app, &id)?;
    let options = opts.unwrap_or_default();
    let clear = options.clear || query.is_empty();
    let q_json = serde_json::to_string(&query).unwrap_or_else(|_| "\"\"".into());
    let opts_json = json!({
        "forward": options.forward,
        "findNext": options.find_next,
        "matchCase": options.match_case,
        "clear": clear,
    });
    let script = format!("return ({FIND_SCRIPT_JS})({q_json}, {opts_json});");
    let val = eval_webview_json(&w, &script, true, 5_000).await?;
    if clear {
        logging::info("browser", "panel find cleared", json!({ "id": id }));
        return Ok(BrowserFindResult {
            active_match_ordinal: 0,
            matches: 0,
        });
    }
    let parsed: BrowserFindResult = serde_json::from_value(val).unwrap_or_default();
    logging::info(
        "browser",
        "panel find",
        json!({ "id": id, "matches": parsed.matches, "active": parsed.active_match_ordinal }),
    );
    Ok(parsed)
}

/// Applies per-panel preferred color scheme (`"match" | "light" | "dark"`) via native macOS
/// `NSAppearance` and cross-platform CSS `:root { color-scheme }`.
#[tauri::command]
pub async fn browser_set_color_scheme(
    app: AppHandle,
    id: String,
    scheme: String,
) -> Result<(), String> {
    let normalized = match scheme.trim() {
        "match" => "match",
        "light" => "light",
        "dark" => "dark",
        _ => return Err("无效的页面外观模式".into()),
    };
    let w = panel(&app, &id)?;
    {
        let mut guard = panel_states().lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.entry(id.clone()).or_insert_with(PanelState::new);
        entry.color_scheme = normalized.to_string();
    }
    apply_color_scheme_to_webview(&w, normalized);
    logging::info(
        "browser",
        "panel color scheme updated",
        json!({ "id": id, "scheme": normalized }),
    );
    Ok(())
}

/// Opens the native Web Inspector / DevTools window for browser panel `id`.
///
/// On macOS, child `WKWebView` panels live as subviews inside `mainWindow.contentView`. Calling
/// `_inspector.show` while WebKit defaults to attached mode inserts `WKInspectorWKWebView` into
/// `mainWindow.contentView` and resets the child `WKWebView`'s frame to `(0, 0, fullWidth, h)`,
/// covering the left sidebar. We force detached defaults, explicitly detach + show + focus the
/// standalone `_WKInspectorWindow`, and preserve/restore the exact panel frame.
#[tauri::command]
pub async fn browser_open_devtools(app: AppHandle, id: String) -> Result<(), String> {
    let w = panel(&app, &id)?;
    // Invalidate cached bounds so any subsequent layout sync re-applies cleanly.
    invalidate_panel_bounds(&id);

    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(bool, bool, bool), String>>();
        let tx_cell = Arc::new(Mutex::new(Some(tx)));
        let tx_err = Arc::clone(&tx_cell);
        let id_for_guard = id.clone();
        let w_for_guard = w.clone();

        let dispatch = w.with_webview(move |platform| {
            use objc2::runtime::{AnyObject, NSObjectProtocol};
            use objc2::{msg_send, sel};
            use objc2_foundation::{NSNumber, NSString};

            let send_res = |res: Result<(bool, bool, bool), String>| {
                if let Some(t) = tx_cell.lock().ok().and_then(|mut g| g.take()) {
                    let _ = t.send(res);
                }
            };

            let p = platform.inner();
            if p.is_null() {
                send_res(Err("原生浏览器视图尚未就绪".into()));
                return;
            }
            let wk = unsafe { &*(p as *const objc2_web_kit::WKWebView) };
            let orig_frame = wk.frame();

            // 1) Force WebKit to open Web Inspector detached in its own window.
            ensure_macos_devtools_detached_defaults();

            // 2) Ensure developerExtrasEnabled & inspectable are active on this child panel.
            unsafe {
                let prefs = wk.configuration().preferences();
                let key = NSString::from_str("developerExtrasEnabled");
                let yes = NSNumber::new_bool(true);
                let _: () = msg_send![&*prefs, setValue: yes.as_ref() as &AnyObject, forKey: &*key];
                if wk.respondsToSelector(sel!(setInspectable:)) {
                    let _: () = msg_send![wk, setInspectable: true];
                }
            }

            // 3) Show _WKInspector (starts detached via WebKit2InspectorStartsAttached=false).
            // Only call `detach` if WebKit actually attached into the main window, because
            // WebInspectorUIProxyMac::platformDetach() resets the inspected view's frame to
            // superview.bounds (which would slide the child WKWebView over the left sidebar).
            let (has_insp_win, frame_restored) = unsafe {
                if !wk.respondsToSelector(sel!(_inspector)) {
                    send_res(Err("当前系统 WebKit 不支持内置开发者工具".into()));
                    return;
                }
                let insp: *mut AnyObject = msg_send![wk, _inspector];
                if insp.is_null() {
                    send_res(Err("无法获取 Web Inspector 实例".into()));
                    return;
                }
                let _: () = msg_send![insp, show];
                let wk_win: *mut AnyObject = msg_send![wk, window];
                let mut insp_win: *mut AnyObject = std::ptr::null_mut();
                let has_insp_wv_sel: bool = msg_send![insp, respondsToSelector: sel!(inspectorWebView)];
                if has_insp_wv_sel {
                    let insp_wv: *mut AnyObject = msg_send![insp, inspectorWebView];
                    if !insp_wv.is_null() {
                        let has_win_sel: bool = msg_send![insp_wv, respondsToSelector: sel!(window)];
                        if has_win_sel {
                            insp_win = msg_send![insp_wv, window];
                        }
                    }
                }
                if !insp_win.is_null() && insp_win == wk_win {
                    let can_detach: bool = msg_send![insp, respondsToSelector: sel!(detach)];
                    if can_detach {
                        let _: () = msg_send![insp, detach];
                        if has_insp_wv_sel {
                            let insp_wv: *mut AnyObject = msg_send![insp, inspectorWebView];
                            if !insp_wv.is_null() {
                                insp_win = msg_send![insp_wv, window];
                            }
                        }
                    }
                }
                let has_win = !insp_win.is_null() && insp_win != wk_win;
                if has_win {
                    let nil_sender: *const AnyObject = std::ptr::null();
                    let _: () = msg_send![insp_win, makeKeyAndOrderFront: nil_sender];
                }
                let after = wk.frame();
                let mutated = (after.origin.x - orig_frame.origin.x).abs() > 0.5
                    || (after.origin.y - orig_frame.origin.y).abs() > 0.5
                    || (after.size.width - orig_frame.size.width).abs() > 0.5
                    || (after.size.height - orig_frame.size.height).abs() > 0.5;
                if mutated {
                    wk.setFrame(orig_frame);
                }
                (has_win, mutated)
            };

            send_res(Ok((true, frame_restored, has_insp_win)));
        });

        if let Err(err) = dispatch {
            if let Some(t) = tx_err.lock().ok().and_then(|mut g| g.take()) {
                let _ = t.send(Err(err.to_string()));
            }
            logging::warn(
                "browser",
                "devtools open dispatch failed",
                json!({ "id": id, "error": err.to_string() }),
            );
            return Err(err.to_string());
        }

        let res = match tokio::time::timeout(Duration::from_secs(5), rx).await {
            Ok(Ok(inner)) => inner,
            Ok(Err(_)) => Err("开发者工具回调通道已关闭".into()),
            Err(_) => Err("打开开发者工具超时".into()),
        };

        // Post-open async guard: if WebKit asynchronously re-attaches or resets frame after
        // inspector bootstrap completes, detach again and restore the panel's bounds.
        if res.is_ok() {
            let app_guard = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(220)).await;
                let cached = panel_states()
                    .lock()
                    .ok()
                    .and_then(|g| g.get(&id_for_guard).and_then(|s| s.last_bounds));
                let _ = w_for_guard.with_webview(move |platform| {
                    use objc2::runtime::{AnyObject, NSObjectProtocol};
                    use objc2::{msg_send, sel};
                    let p = platform.inner();
                    if p.is_null() {
                        return;
                    }
                    let wk = unsafe { &*(p as *const objc2_web_kit::WKWebView) };
                    unsafe {
                        if wk.respondsToSelector(sel!(_inspector)) {
                            let insp: *mut AnyObject = msg_send![wk, _inspector];
                            if !insp.is_null() {
                                let wk_win: *mut AnyObject = msg_send![wk, window];
                                let has_wv: bool = msg_send![insp, respondsToSelector: sel!(inspectorWebView)];
                                let insp_win: *mut AnyObject = if has_wv {
                                    let wv: *mut AnyObject = msg_send![insp, inspectorWebView];
                                    if !wv.is_null() { msg_send![wv, window] } else { std::ptr::null_mut() }
                                } else {
                                    std::ptr::null_mut()
                                };
                                if !insp_win.is_null() && insp_win == wk_win {
                                    let can_detach: bool = msg_send![insp, respondsToSelector: sel!(detach)];
                                    if can_detach {
                                        let _: () = msg_send![insp, detach];
                                    }
                                }
                            }
                        }
                    }
                    if let Some((x, y, w_pt, h_pt, parent_h)) = cached {
                        if parent_h > 0.0 && w_pt >= MIN_PANEL_BOUND_PT && h_pt >= MIN_PANEL_BOUND_PT {
                            let expected = objc2_foundation::NSRect::new(
                                objc2_foundation::NSPoint::new(x, (parent_h - y - h_pt).max(0.0)),
                                objc2_foundation::NSSize::new(w_pt, h_pt),
                            );
                            let cur = wk.frame();
                            if (cur.origin.x - expected.origin.x).abs() > 0.5
                                || (cur.size.width - expected.size.width).abs() > 0.5
                            {
                                wk.setFrame(expected);
                                logging::warn(
                                    "browser",
                                    "restored child WKWebView frame after async devtools open",
                                    json!({ "id": id_for_guard }),
                                );
                            }
                        }
                    }
                });
                let _ = app_guard;
            });
        }

        match res {
            Ok((detached, frame_restored, has_insp_win)) => {
                logging::info(
                    "browser",
                    "devtools opened",
                    json!({
                        "id": id,
                        "detached": detached,
                        "frameRestored": frame_restored,
                        "hasInspectorWindow": has_insp_win,
                    }),
                );
                return Ok(());
            }
            Err(err) => {
                logging::warn(
                    "browser",
                    "devtools open failed",
                    json!({ "id": id, "error": err }),
                );
                return Err(err);
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        w.open_devtools();
        logging::info(
            "browser",
            "devtools opened",
            json!({ "id": id, "detached": false }),
        );
        Ok(())
    }
}

pub fn config_changed(app: &AppHandle) {
    crate::browser_ai::config_changed(app);
}

pub fn panel_exists(app: &AppHandle, id: &str) -> bool {
    panel(app, id).is_ok()
}

pub fn panel_url(app: &AppHandle, id: &str) -> Option<String> {
    panel(app, id).ok()?.url().ok().map(|u| u.to_string())
}

pub fn eval_panel_js(app: &AppHandle, id: &str, js: &str) -> Result<(), String> {
    let w = panel(app, id)?;
    w.eval(js).map_err(|e| e.to_string())
}

pub fn eval_all_panels(app: &AppHandle, js: &str) {
    for w in panels(app) {
        let _ = w.eval(js);
    }
}

pub fn open_headless_panel(app: &AppHandle, id: &str, url: &str) -> Result<(), String> {
    open(
        app,
        id,
        url,
        Rect {
            x: 16.0,
            y: 80.0,
            width: 800.0,
            height: 600.0,
        },
    )?;
    if let Ok(w) = panel(app, id) {
        let _ = w.hide();
    }
    Ok(())
}

pub fn navigate_panel_sync(app: &AppHandle, id: &str, input: &str) -> Result<(), String> {
    let w = panel(app, id)?;
    let target = parse_target(app, input)?;
    w.navigate(target).map_err(|e| e.to_string())
}

pub fn close_panel_sync(app: &AppHandle, id: &str) -> Result<(), String> {
    remove_panel_state(id);
    let Ok(w) = panel(app, id) else {
        return Ok(());
    };
    detach_guest_handler(&w);
    w.close().map_err(|e| e.to_string())?;
    crate::resources::refresh_macos_webview_pids(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn only_http_and_never_the_apps_own_origins() {
        let dev = u("http://localhost:1420/");
        assert!(allowed(&u("https://example.com/a"), Some(&dev)));
        assert!(allowed(&u("http://localhost:3000/"), Some(&dev)));
        assert!(!allowed(&u("http://localhost:1420/index.html"), Some(&dev)));
        assert!(!allowed(&u("https://tauri.localhost/"), None));
        assert!(!allowed(&u("http://ipc.localhost/cmd"), None));
        assert!(!allowed(&u("tauri://localhost/"), None));
        assert!(!allowed(&u("file:///etc/hosts"), None));
        assert!(!allowed(&u("javascript:alert(1)"), None));
        assert!(!allowed(&u("data:text/html,hi"), None));
        assert!(!allowed(&u("about:srcdoc"), None));
        assert!(allowed(&u("about:blank"), None));
        assert!(allowed(&u("pocket-local://localhost/cap/abc123/index.html"), None));
        assert!(allowed(&u("http://pocket-local.localhost/cap/abc123/index.html"), None));
        assert!(!allowed(&u("pocket-local://localhost/file?path=/etc/passwd"), None));
    }

    #[test]
    fn address_bar_input() {
        assert_eq!(
            normalize_input("example.com", "bing").unwrap(),
            "https://example.com/"
        );
        assert_eq!(
            normalize_input("localhost:5173", "bing").unwrap(),
            "http://localhost:5173/"
        );
        assert_eq!(
            normalize_input("https://a.example.com/x?y=1", "bing").unwrap(),
            "https://a.example.com/x?y=1"
        );
        assert_eq!(
            normalize_input("rust 异步", "baidu").unwrap(),
            "https://www.baidu.com/s?wd=rust+%E5%BC%82%E6%AD%A5"
        );
        assert!(normalize_input("  ", "bing").is_none());
    }

    #[test]
    fn http_cache_follows_the_user_agent() {
        // No record: the cache may hold redirects stored under WebKit's bare UA.
        assert!(cache_ua_stale(None));
        assert!(cache_ua_stale(Some(
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)"
        )));
        assert!(!cache_ua_stale(Some(modern_chrome_user_agent())));
        assert!(!cache_ua_stale(Some(&format!(
            "{}\n",
            modern_chrome_user_agent()
        ))));
    }

    #[test]
    fn panel_ids() {
        assert_eq!(label_for("tab-1").unwrap(), "browser-tab-1");
        // The v3 shell's ids.
        assert_eq!(label_for("panel-web").unwrap(), "browser-panel-web");
        assert_eq!(label_for("w:k3x9z").unwrap(), "browser-w:k3x9z");
        assert!(label_for("../x").is_err());
        assert!(label_for("w/x").is_err());
        assert!(label_for("").is_err());
    }

    #[test]
    fn download_names() {
        let dir = std::env::temp_dir().join(format!("hp-dl-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(
            unique_download_path(&dir, "a/b.txt").file_name().unwrap(),
            "a_b.txt"
        );
        std::fs::write(dir.join("r.zip"), b"x").unwrap();
        assert_eq!(
            unique_download_path(&dir, "r.zip").file_name().unwrap(),
            "r (1).zip"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recover_legacy_ua_url_handles_bilibili_and_generic_bounces() {
        // Bilibili downgrade landing URLs (case variations, apex/www, http/https, query/hash)
        for raw in [
            "https://www.bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html",
            "https://www.bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html?spm_id_from=333.1007&from=nav#upgrade",
            "http://www.bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html",
            "https://bilibili.com/blackboard/fe/activity-CjJbuaD7Xw.html",
            "HTTPS://WWW.BILIBILI.COM/BLACKBOARD/FE/activity-CjJbuaD7Xw.html",
        ] {
            let recovered = recover_legacy_ua_url(&u(raw));
            assert_eq!(
                recovered.as_ref().map(Url::as_str),
                Some("https://www.bilibili.com/"),
                "raw={raw}"
            );
        }

        // Normal Bilibili pages & unrelated pages must NEVER false-positive
        for normal in [
            "https://www.bilibili.com/",
            "https://www.bilibili.com/video/BV1xx411c7mD",
            "https://www.bilibili.com/video/BV1xx411c7mD?p=2",
            "https://www.bilibili.com/blackboard/activity-normal-event.html",
            "https://www.bilibili.com/opus/12345",
            "https://space.bilibili.com/12345",
            "https://docs.example.com/guide/upgrade-browser-policy",
            "about:blank",
        ] {
            assert_eq!(
                recover_legacy_ua_url(&u(normal)),
                None,
                "false positive on {normal}"
            );
        }

        // Generic legacy-browser bounce URLs with redirect/from/return_url params
        assert_eq!(
            recover_legacy_ua_url(&u(
                "https://app.example.com/unsupported-browser?redirect=https%3A%2F%2Fapp.example.com%2Fpage%2F42"
            ))
            .as_ref()
            .map(Url::as_str),
            Some("https://app.example.com/page/42")
        );
        assert_eq!(
            recover_legacy_ua_url(&u(
                "https://app.example.com/low-version?from=https%3A%2F%2Fapp.example.com%2Fdashboard"
            ))
            .as_ref()
            .map(Url::as_str),
            Some("https://app.example.com/dashboard")
        );
        assert_eq!(
            recover_legacy_ua_url(&u(
                "https://app.example.com/upgrade-browser?return_url=%2Fworkspace%2F1"
            ))
            .as_ref()
            .map(Url::as_str),
            Some("https://app.example.com/workspace/1")
        );
        // Unsafe redirect target falls back to clean host root (never javascript:/data:)
        assert_eq!(
            recover_legacy_ua_url(&u(
                "https://app.example.com/unsupported-browser?redirect=javascript%3Aalert(1)"
            ))
            .as_ref()
            .map(Url::as_str),
            Some("https://app.example.com/")
        );
        // Bounce without redirect falls back to clean host root
        assert_eq!(
            recover_legacy_ua_url(&u("https://portal.example.org:8443/low-version"))
                .as_ref()
                .map(Url::as_str),
            Some("https://portal.example.org:8443/")
        );
    }

    #[test]
    fn downgrade_retry_guard_caps_at_one_and_resets_after_clean_finish() {
        let id = "test-downgrade-guard";
        remove_panel_state(id);
        let original = u("https://www.bilibili.com/video/BV1xx411c7mD");
        let recovered = u("https://www.bilibili.com/");

        note_non_downgrade_start(id, &original);
        assert_eq!(
            try_begin_downgrade_recovery(id, &recovered),
            Some(original.clone())
        );
        // Second consecutive bounce must be blocked to prevent loops
        assert_eq!(try_begin_downgrade_recovery(id, &recovered), None);

        // Once a clean page finishes loading, the counter resets
        note_non_downgrade_finished(id, &recovered);
        assert_eq!(try_begin_downgrade_recovery(id, &recovered), Some(recovered));
        remove_panel_state(id);
    }

    #[test]
    fn eval_wrapping_and_envelope_parsing() {
        assert!(wrap_eval_js("return 1;").contains("(function(){\nreturn 1;\n})()"));
        assert!(wrap_eval_js("document.title").contains("var __r=(document.title);"));
        assert!(wrap_eval_js("(() => 42)()").contains("var __r=((() => 42)());"));

        // Double-encoded JSON string (as returned by NSJSONSerialization on macOS)
        let mac_raw = serde_json::to_string(r#"{"ok":true,"data":{"matches":3}}"#).unwrap();
        assert_eq!(
            parse_eval_envelope(&mac_raw).unwrap(),
            json!({ "matches": 3 })
        );
        // Direct JSON object
        assert_eq!(
            parse_eval_envelope(r#"{"ok":true,"data":123}"#).unwrap(),
            json!(123)
        );
        // Error envelope
        assert_eq!(
            parse_eval_envelope(r#"{"ok":false,"error":"boom"}"#).unwrap_err(),
            "boom"
        );
        assert_eq!(parse_eval_envelope("").unwrap(), Value::Null);
    }

    #[test]
    fn guest_title_parsing_and_zoom_clamping() {
        let b64 = "eyJraW5kIjoiZ3JhYi1jYW5jZWwifQ==";
        let title = format!("{GUEST_TITLE_PREFIX}deadbeef:{b64}");
        assert_eq!(parse_guest_title(&title), Some(("deadbeef", b64)));
        assert_eq!(
            decode_base64_str(b64).unwrap(),
            r#"{"kind":"grab-cancel"}"#
        );
        assert_eq!(parse_guest_title("Normal Page Title"), None);

        assert_eq!(clamp_zoom_factor(0.1), 0.25);
        assert_eq!(clamp_zoom_factor(1.25), 1.25);
        assert_eq!(clamp_zoom_factor(5.0), 3.0);
        assert_eq!(clamp_zoom_factor(f64::NAN), 1.0);
        assert_eq!(clamp_zoom_factor(f64::INFINITY), 1.0);
    }

    #[test]
    fn bounds_and_open_rect_reject_collapsed_sizes() {
        assert!(!should_apply_bounds(0.0, 0.0));
        assert!(!should_apply_bounds(1.0, 1.0));
        assert!(!should_apply_bounds(63.9, 64.0));
        assert!(!should_apply_bounds(64.0, 63.9));
        assert!(!should_apply_bounds(f64::NAN, 400.0));
        assert!(!should_apply_bounds(800.0, f64::INFINITY));
        assert!(!should_apply_bounds(-100.0, 400.0));
        assert!(should_apply_bounds(64.0, 64.0));
        assert!(should_apply_bounds(1200.0, 800.0));

        // Valid rect is preserved verbatim (with negative origin clamped to 0.0).
        let (pos, size) = normalize_open_rect(
            Rect {
                x: -12.0,
                y: 48.0,
                width: 960.0,
                height: 640.0,
            },
            Some((1440.0, 900.0)),
        );
        assert_eq!((pos.x, pos.y), (0.0, 48.0));
        assert_eq!((size.width, size.height), (960.0, 640.0));

        // Collapsed 0x0 rect falls back to valid window size.
        let (pos2, size2) = normalize_open_rect(
            Rect {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 0.0,
            },
            Some((1280.0, 820.0)),
        );
        assert_eq!((pos2.x, pos2.y), (0.0, 0.0));
        assert_eq!((size2.width, size2.height), (1280.0, 820.0));

        // Collapsed 0x0 rect with missing/collapsed window fallback uses 1024x680.
        let (_, size3) = normalize_open_rect(
            Rect {
                x: f64::NAN,
                y: f64::NAN,
                width: 1.0,
                height: 1.0,
            },
            None,
        );
        assert_eq!((size3.width, size3.height), (1024.0, 680.0));
        let (_, size4) = normalize_open_rect(
            Rect {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 0.0,
            },
            Some((32.0, 32.0)),
        );
        assert_eq!((size4.width, size4.height), (1024.0, 680.0));
    }

    #[test]
    fn snapshot_view_size_and_url_guards() {
        assert!(!is_valid_snapshot_view_size(0.0, 0.0));
        assert!(!is_valid_snapshot_view_size(1.0, 1.0));
        assert!(!is_valid_snapshot_view_size(119.0, 80.0));
        assert!(!is_valid_snapshot_view_size(120.0, 79.0));
        assert!(!is_valid_snapshot_view_size(640.0, 100.0)); // aspect 6.4 > 5.0
        assert!(!is_valid_snapshot_view_size(120.0, 500.0)); // aspect 0.24 < 0.25
        assert!(!is_valid_snapshot_view_size(f64::NAN, 400.0));
        assert!(is_valid_snapshot_view_size(120.0, 80.0));
        assert!(is_valid_snapshot_view_size(120.0, 480.0)); // aspect 0.25
        assert!(is_valid_snapshot_view_size(400.0, 80.0)); // aspect 5.0
        assert!(is_valid_snapshot_view_size(1200.0, 800.0));

        assert!(is_snapshot_url(&u("https://example.com/")));
        assert!(is_snapshot_url(&u("http://localhost:3000/")));
        assert!(!is_snapshot_url(&u("about:blank")));
        assert!(!is_snapshot_url(&u("file:///tmp/index.html")));
    }

    #[test]
    fn validate_snapshot_rgba_rejects_mustard_yellow_and_flat_frames_and_accepts_real_pages() {
        // 1. Forensically reproduced 640x640 mustard-yellow (#8e6403) with +/-2 JPEG block noise.
        let (w, h) = (640usize, 640usize);
        let mut mustard_rgba = vec![0u8; w * h * 4];
        for y in 0..h {
            for x in 0..w {
                let idx = (y * w + x) * 4;
                let noise = ((((x >> 3) * 31 + (y >> 3) * 17 + (x & 7) * 3 + (y & 7)) % 5) as i16) - 2;
                mustard_rgba[idx] = (141 + noise) as u8;
                mustard_rgba[idx + 1] = (99 + noise) as u8;
                mustard_rgba[idx + 2] = (4 + noise) as u8;
                mustard_rgba[idx + 3] = 255;
            }
        }
        assert!(
            validate_snapshot_rgba(&mustard_rgba, w, h, w * 4, 4).is_err(),
            "640x640 solid mustard-yellow (#8e6403 +/- JPEG noise) must be rejected"
        );
        let flattened_mustard =
            flatten_bitmap_to_opaque_white_rgb(&mustard_rgba, w, h, w * 4, 4, true, false, false)
                .unwrap();
        assert!(
            validate_snapshot_rgba(&flattened_mustard, w, h, w * 3, 3).is_err(),
            "flattened RGB mustard-yellow frame must also be rejected"
        );

        // 2. Boundary-straddling solid gray (128, 120, 112) +/-2 noise.
        let mut boundary_gray = vec![0u8; 320 * 200 * 4];
        for y in 0..200usize {
            for x in 0..320usize {
                let idx = (y * 320 + x) * 4;
                let noise = (((x + y) % 5) as i16) - 2;
                boundary_gray[idx] = (128 + noise) as u8;
                boundary_gray[idx + 1] = (120 + noise) as u8;
                boundary_gray[idx + 2] = (112 + noise) as u8;
                boundary_gray[idx + 3] = 255;
            }
        }
        assert!(validate_snapshot_rgba(&boundary_gray, 320, 200, 320 * 4, 4).is_err());

        // 3. Pure white, pure black, fully transparent, 1x1, and 640x10 strip.
        let white = vec![255u8; 320 * 200 * 4];
        assert!(validate_snapshot_rgba(&white, 320, 200, 320 * 4, 4).is_err());

        let mut black = vec![0u8; 320 * 200 * 4];
        for px in black.chunks_exact_mut(4) {
            px[3] = 255;
        }
        assert!(validate_snapshot_rgba(&black, 320, 200, 320 * 4, 4).is_err());

        let transparent = vec![0u8; 320 * 200 * 4];
        assert!(validate_snapshot_rgba(&transparent, 320, 200, 320 * 4, 4).is_err());
        assert!(validate_snapshot_rgba(&[142, 99, 4, 255], 1, 1, 4, 4).is_err());

        let mut strip = vec![255u8; 640 * 10 * 4];
        for (i, px) in strip.chunks_exact_mut(4).enumerate() {
            px[0] = ((i * 53) % 255) as u8;
            px[1] = ((i * 97) % 255) as u8;
            px[2] = ((i * 19) % 255) as u8;
        }
        assert!(validate_snapshot_rgba(&strip, 640, 10, 640 * 4, 4).is_err());

        // 4. Minimal real webpage (320x200: ~97.5% white + ~2.5% dark charcoal text bands).
        let (mw, mh) = (320usize, 200usize);
        let mut minimal = vec![255u8; mw * mh * 4];
        let paint_rect = |buf: &mut [u8], bw: usize, x0: usize, y0: usize, rw: usize, rh: usize, rgb: [u8; 3]| {
            for y in y0..(y0 + rh) {
                for x in x0..(x0 + rw) {
                    let idx = (y * bw + x) * 4;
                    buf[idx] = rgb[0];
                    buf[idx + 1] = rgb[1];
                    buf[idx + 2] = rgb[2];
                    buf[idx + 3] = 255;
                }
            }
        };
        paint_rect(&mut minimal, mw, 16, 0, 200, 6, [24, 24, 28]);
        paint_rect(&mut minimal, mw, 16, 100, 66, 6, [24, 24, 28]);
        let min_res = validate_snapshot_rgba(&minimal, mw, mh, mw * 4, 4);
        assert!(
            min_res.is_ok(),
            "minimal real page with ~2.5% dark text must be accepted"
        );
        let min_stats = min_res.unwrap();
        assert!(min_stats.max_channel_std >= 4.5);
        assert_eq!((min_stats.width, min_stats.height), (mw, mh));

        // 5. Rich multi-color webpage (640x400: nav bar, hero banner, cards).
        let (rw, rh) = (640usize, 400usize);
        let mut rich = vec![248u8; rw * rh * 4];
        for px in rich.chunks_exact_mut(4) {
            px[0] = 248;
            px[1] = 249;
            px[2] = 251;
            px[3] = 255;
        }
        paint_rect(&mut rich, rw, 0, 0, rw, 56, [24, 24, 32]);
        paint_rect(&mut rich, rw, 0, 56, rw, 96, [255, 143, 179]);
        paint_rect(&mut rich, rw, 24, 184, 172, 176, [30, 41, 59]);
        paint_rect(&mut rich, rw, 224, 184, 172, 176, [16, 185, 129]);
        paint_rect(&mut rich, rw, 424, 184, 172, 176, [245, 158, 11]);
        let rich_res = validate_snapshot_rgba(&rich, rw, rh, rw * 4, 4);
        assert!(rich_res.is_ok(), "rich multi-color page must be accepted");
        let rich_stats = rich_res.unwrap();
        assert!(rich_stats.max_channel_std >= 20.0);
        assert!(rich_stats.dominant_ratio < 0.9);

        // 6. Opaque white alpha flattening check (premultiplied & non-premultiplied).
        let rgba_sample = [
            0u8, 0, 0, 0,       // fully transparent -> white (255, 255, 255)
            100, 50, 25, 255,   // fully opaque -> preserved (100, 50, 25)
        ];
        let flat_premul =
            flatten_bitmap_to_opaque_white_rgb(&rgba_sample, 2, 1, 8, 4, true, false, false)
                .unwrap();
        assert_eq!(flat_premul, vec![255, 255, 255, 100, 50, 25]);
        let rgba_half = [0u8, 0, 0, 128]; // 50% black over white -> ~127 gray
        let flat_straight =
            flatten_bitmap_to_opaque_white_rgb(&rgba_half, 1, 1, 4, 4, true, false, true).unwrap();
        assert_eq!(flat_straight, vec![127, 127, 127]);
    }

    #[test]
    fn wrap_eval_js_ignores_semicolons_inside_string_and_template_literals() {
        let split_expr = wrap_eval_js("location.href.split(';')[0]");
        assert!(
            split_expr.contains("var __r=(location.href.split(';')[0]);"),
            "semicolon inside single-quoted string must wrap as expression, got: {split_expr}"
        );
        assert!(wrap_eval_js("'a;b'").contains("var __r=('a;b');"));
        assert!(wrap_eval_js("\"x;y\"").contains("var __r=(\"x;y\");"));
        assert!(wrap_eval_js("`a;b`").contains("var __r=(`a;b`);"));
        assert!(wrap_eval_js("'it\\';ok'").contains("var __r=('it\\';ok');"));
        assert!(wrap_eval_js("/* a; b */ document.title")
            .contains("var __r=(/* a; b */ document.title);"));

        // Real multi-statement scripts still wrap as statement blocks.
        assert!(wrap_eval_js("const a = 1; return a;")
            .contains("(function(){\nconst a = 1; return a;\n})()"));
        assert!(wrap_eval_js("foo(); bar();").contains("(function(){\nfoo(); bar();\n})()"));
        assert!(wrap_eval_js("\"a\\\\\"; bar()")
            .contains("(function(){\n\"a\\\\\"; bar()\n})()"));
    }

    #[test]
    fn normalize_input_handles_ipv6_loopback_and_non_blank_about_urls() {
        assert_eq!(
            normalize_input("[::1]", "bing").unwrap(),
            "http://[::1]/"
        );
        assert_eq!(
            normalize_input("[::1]:8080", "bing").unwrap(),
            "http://[::1]:8080/"
        );
        assert_eq!(
            normalize_input("[::1]:5173/app?ok=1", "bing").unwrap(),
            "http://[::1]:5173/app?ok=1"
        );
        assert!(allowed(&u(&normalize_input("[::1]:8080", "bing").unwrap()), None));

        assert_eq!(normalize_input("about:blank", "bing").unwrap(), "about:blank");
        let srcdoc = normalize_input("about:srcdoc", "bing").unwrap();
        assert_eq!(srcdoc, "https://www.bing.com/search?q=about%3Asrcdoc");
        assert!(
            allowed(&u(&srcdoc), None),
            "about:srcdoc must route to an allowed search URL instead of hitting REFUSED"
        );
    }

    #[test]
    fn label_for_enforces_surface_id_contract_and_accepts_hashed_html_ids() {
        assert_eq!(
            label_for("html:1:7f9a3c21b04e"),
            Ok("browser-html:1:7f9a3c21b04e".to_string())
        );
        assert_eq!(
            label_for("html:n:0123456789abcdef"),
            Ok("browser-html:n:0123456789abcdef".to_string())
        );
        assert_eq!(
            label_for("html-preview-1"),
            Ok("browser-html-preview-1".to_string())
        );
        assert_eq!(label_for(""), Err("浏览器页面的编号不对".to_string()));
        assert_eq!(
            label_for("file-html:1:local:/workspace/v0.3.46-beta.5-delivery-report.html"),
            Err("浏览器页面的编号不对".to_string())
        );
        assert_eq!(
            label_for("delivery-report.html"),
            Err("浏览器页面的编号不对".to_string())
        );
        assert_eq!(
            label_for("path/with/slash"),
            Err("浏览器页面的编号不对".to_string())
        );
        let overlong = "a".repeat(33);
        assert_eq!(
            label_for(&overlong),
            Err("浏览器页面的编号不对".to_string())
        );
    }

    #[test]
    fn panel_bounds_cache_short_circuits_equal_rect_and_resets_after_hide_or_reopen() {
        let id = "html:9:boundsdedupe01";
        remove_panel_state(id);
        let _ = ensure_panel_token(id);

        let base = Rect {
            x: 240.0,
            y: 56.0,
            width: 960.0,
            height: 680.0,
        };
        let parent_h = 840.0;

        // First call on fresh panel must apply.
        assert!(should_apply_panel_bounds_update(id, base, parent_h));
        record_panel_bounds(id, base, parent_h);

        // Identical logical rect + identical superview height must short-circuit (skip).
        assert!(!should_apply_panel_bounds_update(id, base, parent_h));

        // Negative origin clamping equivalence (-4.0 -> 0.0 == 0.0) must also short-circuit.
        let neg_origin = Rect { x: -4.0, ..base };
        assert!(should_apply_panel_bounds_update(id, neg_origin, parent_h));
        record_panel_bounds(id, neg_origin, parent_h);
        assert!(!should_apply_panel_bounds_update(
            id,
            Rect { x: 0.0, ..base },
            parent_h
        ));

        // Re-anchor at `base` and verify every single axis mutation triggers an apply.
        record_panel_bounds(id, base, parent_h);
        assert!(should_apply_panel_bounds_update(
            id,
            Rect { x: 244.0, ..base },
            parent_h
        ));
        assert!(should_apply_panel_bounds_update(
            id,
            Rect { y: 60.0, ..base },
            parent_h
        ));
        assert!(should_apply_panel_bounds_update(
            id,
            Rect { width: 1024.0, ..base },
            parent_h
        ));
        assert!(should_apply_panel_bounds_update(
            id,
            Rect { height: 720.0, ..base },
            parent_h
        ));
        assert!(should_apply_panel_bounds_update(id, base, 900.0));

        // After hide (`invalidate_panel_bounds`), the same rect must apply cleanly again.
        invalidate_panel_bounds(id);
        assert!(should_apply_panel_bounds_update(id, base, parent_h));
        record_panel_bounds(id, base, parent_h);
        assert!(!should_apply_panel_bounds_update(id, base, parent_h));

        // After close & reopen (`remove_panel_state` + `ensure_panel_token`), same rect must apply.
        remove_panel_state(id);
        let _ = ensure_panel_token(id);
        assert!(should_apply_panel_bounds_update(id, base, parent_h));

        remove_panel_state(id);
    }
}
