//! Core CEF 158 multi-tab browser engine:
//! - Embedded Retina OSR tabs (uncompressed BGRA double-buffered SHM)
//! - Native Pop-Out Chromium windows sharing the same profile / space context & CDP session
//! - Full Chromium 158 CDP endpoint on loopback
//! - Native mouse / wheel / keyboard / IME / edit-command dispatch
//! - Direct cookie injection into CEF's CookieManager

use crate::shm::{self, ShmSurface, MAX_PIXEL_HEIGHT, MAX_PIXEL_WIDTH};
use cef::*;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const CEF_VERSION_STR: &str = "158.0.6";
pub const CHROMIUM_VERSION_STR: &str = "158";
const MIN_VIEWPORT_W: u32 = 160;
const MIN_VIEWPORT_H: u32 = 120;
const MIN_ZOOM_FACTOR: f64 = 0.25;
const MAX_ZOOM_FACTOR: f64 = 3.0;
/// A menu, file chooser or JS dialog nobody at the desktop has picked up by then is answered
/// with "cancel" (for example a tab only an agent drives), so the page never waits forever.
const PROMPT_CLAIM_TIMEOUT: Duration = Duration::from_secs(10);
/// Downloads kept in the list the desktop shows.
const MAX_DOWNLOADS: usize = 20;

static ENGINE: OnceLock<Arc<EngineState>> = OnceLock::new();
static NEXT_TAB_NUM: AtomicU64 = AtomicU64::new(1);
static NEXT_PROMPT_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_DEVTOOLS_MSG_ID: AtomicI32 = AtomicI32::new(100);
/// Open DevTools windows (they keep the engine a regular app with a Dock icon while open).
static DEVTOOLS_OPEN: AtomicU32 = AtomicU32::new(0);

// Ephemeral incognito RequestContexts and transient DevTools observer registrations live
// strictly on the CEF UI thread.
thread_local! {
    static EPHEMERAL_CONTEXTS: RefCell<HashMap<String, RequestContext>> = RefCell::new(HashMap::new());
    static PENDING_EVAL_REGS: RefCell<HashMap<i32, Registration>> = RefCell::new(HashMap::new());
}

fn clamp_viewport(width: u32, height: u32, dpr: f32) -> (u32, u32, f32) {
    let dpr = if dpr.is_finite() {
        dpr.clamp(1.0, 3.0)
    } else {
        1.0
    };
    let max_logical_w = ((MAX_PIXEL_WIDTH as f32) / dpr).floor() as u32;
    let max_logical_h = ((MAX_PIXEL_HEIGHT as f32) / dpr).floor() as u32;
    let w = width.clamp(MIN_VIEWPORT_W, max_logical_w.max(MIN_VIEWPORT_W));
    let h = height.clamp(MIN_VIEWPORT_H, max_logical_h.max(MIN_VIEWPORT_H));
    (w, h, dpr)
}

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub profile_dir: PathBuf,
    pub shm_dir: PathBuf,
    pub bridge_file: PathBuf,
    /// Where page downloads are saved (the user's Downloads folder unless `--download-dir`).
    pub download_dir: PathBuf,
    pub cdp_port: u16,
    pub control_port: u16,
    pub token: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSummary {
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
    /// Set on a popup window a page opened (`window.open` with features, OAuth / payment
    /// sign-in): the tab that opened it. Such a tab is not the space's own page.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opener_tab_id: Option<String>,
    pub frame_seq: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineHealth {
    pub ok: bool,
    pub version: &'static str,
    pub cef_version: &'static str,
    pub chromium_version: &'static str,
    pub pid: u32,
    pub cdp_port: u16,
    pub cdp_ws_url: String,
    pub gpu_accelerated: bool,
    pub proprietary_codecs: bool,
    pub max_frame_rate: u32,
    pub transport: &'static str,
    pub profile_dir: String,
    pub tab_count: usize,
    pub tabs: Vec<TabSummary>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateTabRequest {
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

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResizeTabRequest {
    pub width: u32,
    pub height: u32,
    pub dpr: Option<f32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NavigateTabRequest {
    pub url: Option<String>,
    pub back: Option<bool>,
    pub forward: Option<bool>,
    pub reload: Option<bool>,
    pub stop: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibilityRequest {
    pub hidden: bool,
}

/// The person's answer to the tab's pending prompt (`POST /v1/tabs/{id}/ui/resolve`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvePromptRequest {
    /// The prompt's id from `GET /v1/tabs/{id}/ui`; an answer to an older prompt is refused.
    pub id: u64,
    #[serde(default)]
    pub cancel: bool,
    /// Context menu: the chosen item's command id.
    pub command_id: Option<i32>,
    /// File chooser: the chosen paths.
    pub paths: Option<Vec<String>>,
    /// JS dialog: OK (`true`) or Cancel (`false`).
    pub accept: Option<bool>,
    /// JS `prompt()`: the text typed.
    pub text: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevToolsRequest {
    /// Element to inspect, in view coordinates (DIP); omitted = just open DevTools.
    pub x: Option<i32>,
    pub y: Option<i32>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvalTabRequest {
    #[serde(default)]
    pub js: Option<String>,
    #[serde(default)]
    pub expr: Option<String>,
    #[serde(default)]
    pub expression: Option<String>,
}

impl EvalTabRequest {
    pub fn script(&self) -> Option<&str> {
        self.js
            .as_deref()
            .or(self.expr.as_deref())
            .or(self.expression.as_deref())
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ZoomTabRequest {
    pub factor: f64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum InputEvent {
    MouseMove {
        x: i32,
        y: i32,
        #[serde(default)]
        modifiers: u32,
        #[serde(default)]
        leave: bool,
    },
    MouseClick {
        x: i32,
        y: i32,
        button: String,
        up: bool,
        #[serde(default = "default_click_count")]
        click_count: i32,
        #[serde(default)]
        modifiers: u32,
    },
    MouseWheel {
        x: i32,
        y: i32,
        #[serde(rename = "deltaX", default)]
        delta_x: i32,
        #[serde(rename = "deltaY", default)]
        delta_y: i32,
        #[serde(default)]
        modifiers: u32,
    },
    Key {
        kind: String,
        #[serde(rename = "windowsKeyCode")]
        windows_key_code: i32,
        #[serde(rename = "nativeKeyCode", default)]
        native_key_code: i32,
        character: Option<String>,
        #[serde(rename = "unmodifiedCharacter")]
        unmodified_character: Option<String>,
        #[serde(default)]
        modifiers: u32,
    },
    EditCommand {
        command: String,
    },
    ImeComposition {
        text: String,
        #[serde(rename = "selectionFrom")]
        selection_from: Option<u32>,
        #[serde(rename = "selectionTo")]
        selection_to: Option<u32>,
    },
    ImeCommit {
        text: String,
    },
    ImeCancel,
    Focus {
        focused: bool,
    },
}

fn default_click_count() -> i32 {
    1
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieInput {
    pub name: String,
    pub value: String,
    pub domain: String,
    #[serde(default)]
    pub host_only: Option<bool>,
    #[serde(default)]
    pub url: Option<String>,
    pub path: Option<String>,
    pub secure: Option<bool>,
    pub http_only: Option<bool>,
    pub expires: Option<f64>,
    pub same_site: Option<String>,
}

pub struct TabRecord {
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
    pub shm: Option<ShmSurface>,
    pub browser: Option<Browser>,
    pub devtools_reg: Option<Registration>,
    pub target_id: Option<String>,
    pub frame_seq: u64,
    /// Open widget popup (`<select>` list, date/colour picker): its rect in view DIPs. Off-screen
    /// rendering paints it apart from the page (`PaintElementType::POPUP`), so it is drawn over
    /// the page here; without that a `<select>` opened but showed nothing.
    pub popup_rect: Option<Rect>,
    /// The popup's last paint (BGRA, physical pixels) and its size.
    pub popup_frame: Vec<u8>,
    pub popup_size: (u32, u32),
    /// While a popup is open: the page's last paint (BGRA, physical pixels) and its size, so the
    /// popup can be drawn over it and taken away again without waiting for a page repaint.
    pub view_frame: Vec<u8>,
    pub view_size: (u32, u32),
    /// Reused buffer for page + popup.
    pub compose_frame: Vec<u8>,
    /// See [`TabSummary::opener_tab_id`].
    pub opener_tab_id: Option<String>,
    /// Bumped on every change the host has to fetch (`shm` header `ui_seq`).
    pub ui_seq: u32,
    /// Current mouse cursor as a `CefCursorKind` code (`shm` header `cursor`).
    pub cursor: u32,
    /// Bounds of the IME composition's first character in view DIPs, so the host can put the
    /// input method's candidate window next to the text being typed.
    pub ime_rect: Option<Rect>,
    /// A context menu, file chooser or JS dialog waiting for the person at the desktop.
    pub prompt: Option<PendingPrompt>,
}

impl TabRecord {
    #[allow(clippy::too_many_arguments)]
    fn new(
        tab_id: String,
        space_id: String,
        url: String,
        (width, height, dpr): (u32, u32, f32),
        windowed: bool,
        ephemeral: bool,
        shm: Option<ShmSurface>,
        opener_tab_id: Option<String>,
    ) -> Self {
        Self {
            tab_id,
            space_id,
            url,
            title: String::new(),
            loading: true,
            can_go_back: false,
            can_go_forward: false,
            width,
            height,
            dpr,
            windowed,
            ephemeral,
            shm,
            browser: None,
            devtools_reg: None,
            target_id: None,
            frame_seq: 0,
            popup_rect: None,
            popup_frame: Vec::new(),
            popup_size: (0, 0),
            view_frame: Vec::new(),
            view_size: (0, 0),
            compose_frame: Vec::new(),
            opener_tab_id,
            ui_seq: 0,
            cursor: 0,
            ime_rect: None,
            prompt: None,
        }
    }

    /// Tells the host something in [`EngineState::ui_state`] changed.
    fn bump_ui(&mut self) {
        self.ui_seq = self.ui_seq.wrapping_add(1).max(1);
        self.publish_ui();
    }

    fn publish_ui(&mut self) {
        let (seq, cursor) = (self.ui_seq, self.cursor);
        if let Some(shm) = self.shm.as_mut() {
            shm.set_ui(seq, cursor);
        }
    }

    pub fn summary(&self) -> TabSummary {
        TabSummary {
            tab_id: self.tab_id.clone(),
            space_id: self.space_id.clone(),
            url: self.url.clone(),
            title: self.title.clone(),
            loading: self.loading,
            can_go_back: self.can_go_back,
            can_go_forward: self.can_go_forward,
            width: self.width,
            height: self.height,
            dpr: self.dpr,
            windowed: self.windowed,
            ephemeral: self.ephemeral,
            shm_path: self
                .shm
                .as_ref()
                .map(|s| s.path().to_string_lossy().into_owned()),
            target_id: self.target_id.clone(),
            opener_tab_id: self.opener_tab_id.clone(),
            frame_seq: self.frame_seq,
        }
    }
}

/// How a pending prompt is answered back to Chromium.
pub enum PromptResolver {
    ContextMenu(RunContextMenuCallback),
    File(FileDialogCallback),
    JsDialog(JsdialogCallback),
}

impl PromptResolver {
    /// Answers "cancel" (menu closed, no file, dialog dismissed). UI thread only.
    fn dismiss(self) {
        match self {
            PromptResolver::ContextMenu(cb) => cb.cancel(),
            PromptResolver::File(cb) => cb.cancel(),
            PromptResolver::JsDialog(cb) => cb.cont(0, None),
        }
    }
}

pub struct PendingPrompt {
    pub id: u64,
    /// The host has shown it to the person; until then it is cancelled after
    /// [`PROMPT_CLAIM_TIMEOUT`].
    pub claimed: bool,
    /// What the host shows (`kind`, `id` and the kind's fields; see `CefTabPrompt` in protocol.ts).
    pub info: Value,
    pub resolver: PromptResolver,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadInfo {
    pub id: u32,
    /// The space's own tab (popups report through their opener).
    pub tab_id: String,
    pub url: String,
    pub name: String,
    pub path: String,
    pub received_bytes: i64,
    pub total_bytes: i64,
    /// `-1` while the size is unknown.
    pub percent: i32,
    /// `progress` | `complete` | `canceled` | `interrupted`
    pub state: &'static str,
}

pub struct EngineState {
    pub config: EngineConfig,
    pub ready: AtomicBool,
    pub shutting_down: AtomicBool,
    pub cdp_ws_url: Mutex<String>,
    pub tabs: Mutex<HashMap<String, Arc<Mutex<TabRecord>>>>,
    /// Recent downloads, newest last.
    pub downloads: Mutex<Vec<DownloadInfo>>,
}

impl EngineState {
    pub fn init(config: EngineConfig) -> Arc<Self> {
        let state = Arc::new(Self {
            config,
            ready: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            cdp_ws_url: Mutex::new(String::new()),
            tabs: Mutex::new(HashMap::new()),
            downloads: Mutex::new(Vec::new()),
        });
        let _ = ENGINE.set(state.clone());
        state
    }

    fn tab(&self, tab_id: &str) -> Result<Arc<Mutex<TabRecord>>, String> {
        self.tabs
            .lock()
            .unwrap()
            .get(tab_id)
            .cloned()
            .ok_or_else(|| format!("tab not found: {tab_id}"))
    }

    /// What the host needs besides frames (`GET /v1/tabs/{id}/ui`). `claim` marks the pending
    /// prompt as shown to the person, so it is no longer cancelled after a timeout.
    pub fn ui_state(&self, tab_id: &str, claim: bool) -> Result<Value, String> {
        let tab = self.tab(tab_id)?;
        let downloads = json!(*self.downloads.lock().unwrap());
        let mut g = tab.lock().unwrap();
        if claim {
            if let Some(p) = g.prompt.as_mut() {
                p.claimed = true;
            }
        }
        Ok(json!({
            "uiSeq": g.ui_seq,
            "cursor": g.cursor,
            "ime": g.ime_rect.as_ref().map(|r| json!({
                "x": r.x, "y": r.y, "width": r.width, "height": r.height,
            })),
            "prompt": g.prompt.as_ref().map(|p| p.info.clone()),
            "downloads": downloads,
        }))
    }

    pub fn global() -> Option<Arc<Self>> {
        ENGINE.get().cloned()
    }

    pub fn health(&self) -> EngineHealth {
        let tabs: Vec<TabSummary> = self
            .tabs
            .lock()
            .unwrap()
            .values()
            .map(|t| t.lock().unwrap().summary())
            .collect();
        let ws = self.cdp_ws_url.lock().unwrap().clone();
        EngineHealth {
            ok: self.ready.load(Ordering::Acquire),
            version: ENGINE_VERSION,
            cef_version: CEF_VERSION_STR,
            chromium_version: CHROMIUM_VERSION_STR,
            pid: std::process::id(),
            cdp_port: self.config.cdp_port,
            cdp_ws_url: ws,
            gpu_accelerated: cfg!(feature = "accelerated_osr"),
            proprietary_codecs: cfg!(feature = "proprietary_codecs"),
            max_frame_rate: 120,
            transport: "shm-bgra",
            profile_dir: self.config.profile_dir.to_string_lossy().into_owned(),
            tab_count: tabs.len(),
            tabs,
        }
    }

    pub fn list_tabs(&self) -> Vec<TabSummary> {
        self.tabs
            .lock()
            .unwrap()
            .values()
            .map(|t| t.lock().unwrap().summary())
            .collect()
    }

    pub fn encode_tab_png(&self, tab_id: &str) -> Result<Vec<u8>, String> {
        let tab = self
            .tabs
            .lock()
            .unwrap()
            .get(tab_id)
            .cloned()
            .ok_or_else(|| format!("tab not found: {tab_id}"))?;
        // Copy BGRA pixels quickly under lock, then drop lock BEFORE PNG compression
        // so the CEF UI thread is never blocked by PNG encoding.
        let (w, h, bgra) = {
            let guard = tab.lock().unwrap();
            let shm = guard
                .shm
                .as_ref()
                .ok_or_else(|| "tab has no OSR surface".to_string())?;
            shm.snapshot_bgra()?
        };
        shm::encode_bgra_to_png(w, h, &bgra)
    }
}

// ---------------------------------------------------------------------------
// UI-thread task runner
// ---------------------------------------------------------------------------

wrap_task! {
    struct ClosureTask {
        func: Arc<Mutex<Option<Box<dyn FnOnce() + Send>>>>,
    }

    impl Task {
        fn execute(&self) {
            if let Some(f) = self.func.lock().unwrap().take() {
                f();
            }
        }
    }
}

pub fn run_on_ui<F>(f: F)
where
    F: FnOnce() + Send + 'static,
{
    if currently_on(ThreadId::UI) != 0 {
        f();
        return;
    }
    let mut task = ClosureTask::new(Arc::new(Mutex::new(Some(Box::new(f)))));
    post_task(ThreadId::UI, Some(&mut task));
}

pub fn call_on_ui<T, F>(f: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    let (tx, rx) = mpsc::sync_channel::<Result<T, String>>(1);
    run_on_ui(move || {
        let _ = tx.send(f());
    });
    rx.recv_timeout(Duration::from_secs(12))
        .map_err(|_| "CEF UI thread timed out".to_string())?
}

fn get_or_create_ephemeral_context(space_id: &str) -> Option<RequestContext> {
    EPHEMERAL_CONTEXTS.with(|cell| {
        let mut map = cell.borrow_mut();
        if let Some(existing) = map.get(space_id) {
            return Some(existing.clone());
        }
        let ctx_settings = RequestContextSettings::default();
        let created = request_context_create_context(
            Some(&ctx_settings),
            None::<&mut RequestContextHandler>,
        )?;
        map.insert(space_id.to_string(), created.clone());
        Some(created)
    })
}

fn normalize_nav_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "about:blank".into();
    }
    if trimmed == "about:blank"
        || trimmed.starts_with("http://")
        || trimmed.starts_with("https://")
        || trimmed.starts_with("file://")
        || trimmed.starts_with("data:")
    {
        return trimmed.to_string();
    }
    if !trimmed.contains(char::is_whitespace) && trimmed.contains('.') {
        format!("https://{trimmed}")
    } else {
        format!("https://www.bing.com/search?q={trimmed}")
    }
}

// ---------------------------------------------------------------------------
// Public commands invoked by IPC server
// ---------------------------------------------------------------------------

pub fn create_tab(req: CreateTabRequest) -> Result<TabSummary, String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    if !state.ready.load(Ordering::Acquire) {
        return Err("CEF context not initialized yet".into());
    }
    let tab_id = req
        .tab_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("cef-{}", NEXT_TAB_NUM.fetch_add(1, Ordering::Relaxed)));
    let space_id = req
        .space_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| tab_id.clone());
    let url = req
        .url
        .filter(|s| !s.trim().is_empty())
        .map(|u| normalize_nav_url(&u))
        .unwrap_or_else(|| "about:blank".into());
    let (width, height, dpr) = clamp_viewport(
        req.width.unwrap_or(1280),
        req.height.unwrap_or(820),
        req.dpr.unwrap_or(2.0),
    );
    let windowed = req.windowed.unwrap_or(false);
    let ephemeral = req.ephemeral.unwrap_or(false);
    let target_fps = req.frame_rate.unwrap_or(120).clamp(30, 120) as i32;

    // Atomic check-and-insert under a single lock so concurrent create calls never race.
    let tab = {
        let mut map = state.tabs.lock().unwrap();
        if map.contains_key(&tab_id) {
            return Err(format!("tab already exists: {tab_id}"));
        }
        let shm = if windowed {
            None
        } else {
            Some(ShmSurface::create(&state.config.shm_dir, &tab_id)?)
        };
        let tab = Arc::new(Mutex::new(TabRecord::new(
            tab_id.clone(),
            space_id.clone(),
            url.clone(),
            (width, height, dpr),
            windowed,
            ephemeral,
            shm,
            None,
        )));
        map.insert(tab_id.clone(), tab.clone());
        tab
    };

    let tab_for_ui = tab.clone();
    let url_for_ui = url.clone();
    let space_for_ui = space_id.clone();
    let create_res = call_on_ui(move || {
        let mut client = TabClient::new(tab_for_ui.clone());
        let mut browser_settings = BrowserSettings::default();
        browser_settings.windowless_frame_rate = target_fps;

        let mut req_ctx = if ephemeral {
            get_or_create_ephemeral_context(&space_for_ui)
        } else {
            None
        };

        let cef_url = CefString::from(url_for_ui.as_str());

        if windowed {
            #[cfg(target_os = "macos")]
            crate::mac::activate_for_popout();

            let mut view_delegate = PopoutBrowserViewDelegate::new();
            let browser_view = browser_view_create(
                Some(&mut client),
                Some(&cef_url),
                Some(&browser_settings),
                None::<&mut DictionaryValue>,
                req_ctx.as_mut(),
                Some(&mut view_delegate),
            );
            let Some(bv) = browser_view else {
                return Err("failed to create CEF BrowserView".into());
            };
            let mut win_delegate = PopoutWindowDelegate::new(
                Arc::new(Mutex::new(Some(bv))),
                width as i32,
                height as i32,
            );
            let _win = window_create_top_level(Some(&mut win_delegate));
        } else {
            let mut win_info = WindowInfo::default();
            win_info.windowless_rendering_enabled = 1;
            win_info.runtime_style = RuntimeStyle::ALLOY;
            let ok = browser_host_create_browser(
                Some(&win_info),
                Some(&mut client),
                Some(&cef_url),
                Some(&browser_settings),
                None::<&mut DictionaryValue>,
                req_ctx.as_mut(),
            );
            if ok == 0 {
                return Err("browser_host_create_browser returned false".into());
            }
        }
        Ok(())
    });

    if let Err(err) = create_res {
        // Roll back entry & remove SHM file on creation failure.
        let mut map = state.tabs.lock().unwrap();
        if let Some(cur) = map.get(&tab_id) {
            if Arc::ptr_eq(cur, &tab) {
                map.remove(&tab_id);
            }
        }
        return Err(err);
    }

    let summary = tab.lock().unwrap().summary();
    Ok(summary)
}

pub fn navigate_tab(tab_id: &str, req: NavigateTabRequest) -> Result<TabSummary, String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state
        .tabs
        .lock()
        .unwrap()
        .get(tab_id)
        .cloned()
        .ok_or_else(|| format!("tab not found: {tab_id}"))?;
    let tab_ui = tab.clone();
    call_on_ui(move || {
        // CRITICAL: clone `browser` and DROP the tab lock BEFORE calling any CEF method!
        // CEF synchronously invokes `render_handler`, `on_loading_state_change`, and
        // `on_address_change` inside `load_url` / `go_back` / `reload`, which lock `tab_ui`.
        let browser = {
            let guard = tab_ui.lock().unwrap();
            guard
                .browser
                .clone()
                .ok_or_else(|| "browser instance not created yet".to_string())?
        };
        if req.back == Some(true) {
            browser.go_back();
        } else if req.forward == Some(true) {
            browser.go_forward();
        } else if req.reload == Some(true) {
            browser.reload();
        } else if req.stop == Some(true) {
            browser.stop_load();
        } else if let Some(raw_url) = req.url {
            let norm = normalize_nav_url(&raw_url);
            if let Some(frame) = browser.main_frame() {
                let u = CefString::from(norm.as_str());
                frame.load_url(Some(&u));
                tab_ui.lock().unwrap().url = norm;
            }
        }
        let summary = tab_ui.lock().unwrap().summary();
        Ok(summary)
    })
}

pub fn resize_tab(tab_id: &str, req: ResizeTabRequest) -> Result<TabSummary, String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state
        .tabs
        .lock()
        .unwrap()
        .get(tab_id)
        .cloned()
        .ok_or_else(|| format!("tab not found: {tab_id}"))?;
    let tab_ui = tab.clone();
    call_on_ui(move || {
        let (summary, browser, size_changed, dpr_changed) = {
            let mut guard = tab_ui.lock().unwrap();
            let dpr_req = req.dpr.unwrap_or(guard.dpr);
            let (next_w, next_h, next_dpr) = clamp_viewport(req.width, req.height, dpr_req);
            let dpr_changed = (next_dpr - guard.dpr).abs() > 0.01;
            let size_changed = guard.width != next_w || guard.height != next_h;
            guard.width = next_w;
            guard.height = next_h;
            guard.dpr = next_dpr;
            (
                guard.summary(),
                guard.browser.clone(),
                size_changed,
                dpr_changed,
            )
        };
        if let Some(browser) = browser {
            if let Some(host) = browser.host() {
                if dpr_changed {
                    host.notify_screen_info_changed();
                }
                if size_changed || dpr_changed {
                    host.was_resized();
                }
                host.invalidate(PaintElementType::VIEW);
            }
        }
        Ok(summary)
    })
}

pub fn set_tab_visibility(tab_id: &str, hidden: bool) -> Result<(), String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state
        .tabs
        .lock()
        .unwrap()
        .get(tab_id)
        .cloned()
        .ok_or_else(|| format!("tab not found: {tab_id}"))?;
    run_on_ui(move || {
        let browser = tab.lock().unwrap().browser.clone();
        if let Some(browser) = browser {
            if let Some(host) = browser.host() {
                host.was_hidden(i32::from(hidden));
                if !hidden {
                    host.invalidate(PaintElementType::VIEW);
                }
            }
        }
    });
    Ok(())
}

pub fn send_input(tab_id: &str, ev: InputEvent) -> Result<(), String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state
        .tabs
        .lock()
        .unwrap()
        .get(tab_id)
        .cloned()
        .ok_or_else(|| format!("tab not found: {tab_id}"))?;
    run_on_ui(move || {
        let browser = tab.lock().unwrap().browser.clone();
        let Some(browser) = browser else { return };
        let Some(host) = browser.host() else { return };
        match ev {
            InputEvent::MouseMove {
                x,
                y,
                modifiers,
                leave,
            } => {
                let mouse = MouseEvent { x, y, modifiers };
                host.send_mouse_move_event(Some(&mouse), i32::from(leave));
            }
            InputEvent::MouseClick {
                x,
                y,
                button,
                up,
                click_count,
                modifiers,
            } => {
                host.set_focus(1);
                let mouse = MouseEvent { x, y, modifiers };
                let btn = match button.as_str() {
                    "right" => MouseButtonType::RIGHT,
                    "middle" => MouseButtonType::MIDDLE,
                    _ => MouseButtonType::LEFT,
                };
                host.send_mouse_click_event(Some(&mouse), btn, i32::from(up), click_count.max(1));
            }
            InputEvent::MouseWheel {
                x,
                y,
                delta_x,
                delta_y,
                modifiers,
            } => {
                let mouse = MouseEvent { x, y, modifiers };
                host.send_mouse_wheel_event(Some(&mouse), delta_x, delta_y);
            }
            InputEvent::Key {
                kind,
                windows_key_code,
                native_key_code,
                character,
                unmodified_character,
                modifiers,
            } => {
                let ch = character
                    .as_deref()
                    .and_then(|s| s.encode_utf16().next())
                    .unwrap_or(0);
                let unmod = unmodified_character
                    .as_deref()
                    .and_then(|s| s.encode_utf16().next())
                    .unwrap_or(ch);
                let ev_type = match kind.as_str() {
                    "up" => KeyEventType::KEYUP,
                    "char" => KeyEventType::CHAR,
                    _ => KeyEventType::RAWKEYDOWN,
                };
                let ke = KeyEvent {
                    size: std::mem::size_of::<KeyEvent>(),
                    type_: ev_type,
                    modifiers,
                    windows_key_code,
                    native_key_code,
                    is_system_key: 0,
                    character: ch,
                    unmodified_character: unmod,
                    focus_on_editable_field: 1,
                };
                host.send_key_event(Some(&ke));
            }
            InputEvent::EditCommand { command } => {
                let frame = browser.focused_frame().or_else(|| browser.main_frame());
                if let Some(frame) = frame {
                    match command.as_str() {
                        "copy" => frame.copy(),
                        "paste" => frame.paste(),
                        "cut" => frame.cut(),
                        "selectAll" => frame.select_all(),
                        "undo" => frame.undo(),
                        "redo" => frame.redo(),
                        "delete" => frame.del(),
                        _ => {}
                    }
                }
            }
            InputEvent::ImeComposition {
                text,
                selection_from,
                selection_to,
            } => {
                let cef_text = CefString::from(text.as_str());
                let len = text.encode_utf16().count() as u32;
                let repl = Range {
                    from: u32::MAX,
                    to: u32::MAX,
                };
                let sel = Range {
                    from: selection_from.unwrap_or(len),
                    to: selection_to.unwrap_or(len),
                };
                host.ime_set_composition(Some(&cef_text), None, Some(&repl), Some(&sel));
            }
            InputEvent::ImeCommit { text } => {
                let cef_text = CefString::from(text.as_str());
                let repl = Range {
                    from: u32::MAX,
                    to: u32::MAX,
                };
                host.ime_commit_text(Some(&cef_text), Some(&repl), 0);
            }
            InputEvent::ImeCancel => {
                host.ime_cancel_composition();
            }
            InputEvent::Focus { focused } => {
                host.set_focus(i32::from(focused));
            }
        }
    });
    Ok(())
}

/// Answers the tab's pending prompt with the person's choice.
pub fn resolve_prompt(tab_id: &str, req: ResolvePromptRequest) -> Result<(), String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state.tab(tab_id)?;
    call_on_ui(move || {
        let prompt = {
            let mut g = tab.lock().unwrap();
            if !matches!(&g.prompt, Some(p) if p.id == req.id) {
                return Err("this prompt is no longer open".to_string());
            }
            let p = g.prompt.take();
            g.bump_ui();
            p
        };
        let Some(prompt) = prompt else {
            return Ok(());
        };
        // Chromium is called with the tab lock released (its callbacks can come back into it).
        match prompt.resolver {
            PromptResolver::ContextMenu(cb) => match req.command_id {
                Some(id) if !req.cancel => cb.cont(id, EventFlags::default()),
                _ => cb.cancel(),
            },
            PromptResolver::File(cb) => {
                let paths = req.paths.unwrap_or_default();
                if req.cancel || paths.is_empty() {
                    cb.cancel();
                } else {
                    let mut list = CefStringList::new();
                    for p in &paths {
                        list.append(p);
                    }
                    cb.cont(Some(&mut list));
                }
            }
            PromptResolver::JsDialog(cb) => {
                let accept = !req.cancel && req.accept.unwrap_or(true);
                let text = req.text.as_deref().map(CefString::from);
                cb.cont(i32::from(accept), text.as_ref());
            }
        }
        Ok(())
    })
}

/// Opens DevTools for the tab in its own window, inspecting the element at (`x`, `y`) if given.
pub fn show_devtools(tab_id: &str, req: DevToolsRequest) -> Result<(), String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state.tab(tab_id)?;
    call_on_ui(move || {
        let browser = tab
            .lock()
            .unwrap()
            .browser
            .clone()
            .ok_or_else(|| "browser instance not created yet".to_string())?;
        let host = browser.host().ok_or("browser host unavailable")?;
        #[cfg(target_os = "macos")]
        crate::mac::activate_for_popout();
        let mut info = WindowInfo::default();
        info.windowless_rendering_enabled = 0;
        // DevTools cannot use Alloy style; let CEF pick its own window style.
        info.runtime_style = RuntimeStyle::DEFAULT;
        info.bounds = Rect {
            x: 80,
            y: 80,
            width: 1100,
            height: 760,
        };
        let mut client = DevToolsClient::new();
        let settings = BrowserSettings::default();
        let at = match (req.x, req.y) {
            (Some(x), Some(y)) => Some(Point { x, y }),
            _ => None,
        };
        host.show_dev_tools(Some(&info), Some(&mut client), Some(&settings), at.as_ref());
        Ok(())
    })
}

fn next_devtools_msg_id() -> i32 {
    loop {
        let cur = NEXT_DEVTOOLS_MSG_ID.load(Ordering::Relaxed);
        let next = if cur >= 1_000_000_000 { 100 } else { cur + 1 };
        if NEXT_DEVTOOLS_MSG_ID
            .compare_exchange(cur, next, Ordering::Relaxed, Ordering::Relaxed)
            .is_ok()
        {
            return cur;
        }
    }
}

pub(crate) fn zoom_factor_to_cef_level(factor: f64) -> f64 {
    let clamped = if factor.is_finite() {
        factor.clamp(MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR)
    } else {
        1.0
    };
    clamped.ln() / 1.2_f64.ln()
}

pub(crate) fn parse_runtime_evaluate_result(
    success: bool,
    result: Option<&[u8]>,
) -> Result<Value, String> {
    let parsed = result.and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok());
    if !success {
        let msg = parsed
            .as_ref()
            .and_then(|v| {
                v.get("message")
                    .and_then(Value::as_str)
                    .or_else(|| v.pointer("/error/message").and_then(Value::as_str))
            })
            .unwrap_or("DevTools Runtime.evaluate failed");
        return Err(msg.to_string());
    }
    let Some(val) = parsed else {
        return Ok(Value::Null);
    };
    if let Some(exc) = val.get("exceptionDetails").filter(|v| !v.is_null()) {
        let msg = exc
            .pointer("/exception/description")
            .and_then(Value::as_str)
            .or_else(|| exc.get("text").and_then(Value::as_str))
            .unwrap_or("JavaScript evaluation threw an exception");
        return Err(msg.to_string());
    }
    if let Some(value) = val.pointer("/result/value") {
        return Ok(value.clone());
    }
    Ok(Value::Null)
}

struct PendingEval {
    expected_id: AtomicI32,
    tx: Mutex<Option<mpsc::SyncSender<Result<Value, String>>>>,
}

wrap_dev_tools_message_observer! {
    struct EvalDevToolsObserver {
        pending: Arc<PendingEval>,
    }

    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(
            &self,
            _browser: Option<&mut Browser>,
            message_id: ::std::os::raw::c_int,
            success: ::std::os::raw::c_int,
            result: Option<&[u8]>,
        ) {
            if message_id != self.pending.expected_id.load(Ordering::Acquire) {
                return;
            }
            let outcome = parse_runtime_evaluate_result(success != 0, result);
            if let Some(tx) = self.pending.tx.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(outcome);
            }
        }

        fn on_dev_tools_agent_detached(&self, _browser: Option<&mut Browser>) {
            if let Some(tx) = self.pending.tx.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(Err("DevTools agent detached during eval".to_string()));
            }
        }
    }
}

/// Evaluates JavaScript inside the tab via CEF DevTools `Runtime.evaluate` (`returnByValue` + `awaitPromise`).
pub fn eval_tab(tab_id: &str, req: EvalTabRequest) -> Result<Value, String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state.tab(tab_id)?;
    let script = req.script().unwrap_or("").trim().to_string();
    if script.is_empty() {
        return Ok(Value::Null);
    }

    let msg_id = next_devtools_msg_id();
    let (tx, rx) = mpsc::sync_channel::<Result<Value, String>>(1);
    let pending = Arc::new(PendingEval {
        expected_id: AtomicI32::new(msg_id),
        tx: Mutex::new(Some(tx)),
    });
    let pending_ui = pending.clone();

    call_on_ui(move || {
        let browser = tab
            .lock()
            .unwrap()
            .browser
            .clone()
            .ok_or_else(|| "browser instance not created yet".to_string())?;
        let host = browser.host().ok_or("browser host unavailable")?;
        let mut obs = EvalDevToolsObserver::new(pending_ui.clone());
        let reg = host
            .add_dev_tools_message_observer(Some(&mut obs))
            .ok_or_else(|| "failed to register DevTools observer".to_string())?;
        PENDING_EVAL_REGS.with(|cell| {
            cell.borrow_mut().insert(msg_id, reg);
        });

        let Some(mut params) = dictionary_value_create() else {
            PENDING_EVAL_REGS.with(|cell| {
                cell.borrow_mut().remove(&msg_id);
            });
            return Err("failed to allocate DevTools params dictionary".into());
        };
        let expr_key = CefString::from("expression");
        let expr_val = CefString::from(script.as_str());
        params.set_string(Some(&expr_key), Some(&expr_val));
        let rbv_key = CefString::from("returnByValue");
        params.set_bool(Some(&rbv_key), 1);
        let ap_key = CefString::from("awaitPromise");
        params.set_bool(Some(&ap_key), 1);
        let ug_key = CefString::from("userGesture");
        params.set_bool(Some(&ug_key), 1);

        let method = CefString::from("Runtime.evaluate");
        let assigned = host.execute_dev_tools_method(msg_id, Some(&method), Some(&mut params));
        if assigned == 0 {
            PENDING_EVAL_REGS.with(|cell| {
                cell.borrow_mut().remove(&msg_id);
            });
            return Err("execute_dev_tools_method(Runtime.evaluate) failed".into());
        }
        pending_ui.expected_id.store(assigned, Ordering::Release);
        Ok(())
    })?;

    let recv = rx.recv_timeout(Duration::from_secs(10));
    run_on_ui(move || {
        PENDING_EVAL_REGS.with(|cell| {
            cell.borrow_mut().remove(&msg_id);
        });
    });
    match recv {
        Ok(res) => res,
        Err(_) => Err("CEF Runtime.evaluate timed out".to_string()),
    }
}

/// Applies page zoom factor (`[0.25, 3.0]`) to the tab via CEF `host.set_zoom_level`.
pub fn set_tab_zoom(tab_id: &str, factor: f64) -> Result<f64, String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state.tab(tab_id)?;
    let level = zoom_factor_to_cef_level(factor);
    call_on_ui(move || {
        let browser = tab
            .lock()
            .unwrap()
            .browser
            .clone()
            .ok_or_else(|| "browser instance not created yet".to_string())?;
        let host = browser.host().ok_or("browser host unavailable")?;
        host.set_zoom_level(level);
        Ok(level)
    })
}

pub fn close_tab(tab_id: &str) -> Result<(), String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let tab = state
        .tabs
        .lock()
        .unwrap()
        .get(tab_id)
        .cloned()
        .ok_or_else(|| format!("tab not found: {tab_id}"))?;
    call_on_ui(move || {
        let (browser, id) = {
            let g = tab.lock().unwrap();
            (g.browser.clone(), g.tab_id.clone())
        };
        if let Some(browser) = browser {
            if let Some(host) = browser.host() {
                host.close_browser(1);
            }
        } else if let Some(st) = EngineState::global() {
            let mut map = st.tabs.lock().unwrap();
            if let Some(cur) = map.get(&id) {
                if Arc::ptr_eq(cur, &tab) {
                    map.remove(&id);
                }
            }
        }
        Ok(())
    })
}

pub fn popout_tab(tab_id: &str) -> Result<TabSummary, String> {
    let state = EngineState::global().ok_or("engine not initialized")?;
    let (old_tab, url, space_id, width, height, ephemeral) = {
        let mut map = state.tabs.lock().unwrap();
        let tab = map
            .remove(tab_id)
            .ok_or_else(|| format!("tab not found: {tab_id}"))?;
        let g = tab.lock().unwrap();
        let info = (
            tab.clone(),
            g.url.clone(),
            g.space_id.clone(),
            g.width,
            g.height,
            g.ephemeral,
        );
        drop(g);
        info
    };

    // Close the old off-screen browser cleanly so we don't duplicate the page.
    run_on_ui(move || {
        let browser = old_tab.lock().unwrap().browser.clone();
        if let Some(browser) = browser {
            if let Some(host) = browser.host() {
                host.close_browser(1);
            }
        }
    });

    // Reuse `tab_id` and `space_id` so the pop-out shares the same ephemeral context (if any)
    // and closing the pop-out releases `tab_id` cleanly for future re-creation.
    create_tab(CreateTabRequest {
        tab_id: Some(tab_id.to_string()),
        space_id: Some(space_id),
        url: Some(url),
        width: Some(width),
        height: Some(height),
        dpr: None,
        windowed: Some(true),
        ephemeral: Some(ephemeral),
        frame_rate: None,
    })
}

struct CookieBatchState {
    imported: AtomicUsize,
    rejected: AtomicUsize,
    remaining: AtomicUsize,
    done_tx: Mutex<Option<mpsc::SyncSender<()>>>,
}

impl CookieBatchState {
    fn complete_one(&self) {
        if self.remaining.fetch_sub(1, Ordering::AcqRel) == 1 {
            if let Some(tx) = self.done_tx.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(());
            }
        }
    }
}

wrap_set_cookie_callback! {
    struct CookieSetResultCallback {
        state: Arc<CookieBatchState>,
    }

    impl SetCookieCallback {
        fn on_complete(&self, success: ::std::os::raw::c_int) {
            if success != 0 {
                self.state.imported.fetch_add(1, Ordering::Relaxed);
            } else {
                self.state.rejected.fetch_add(1, Ordering::Relaxed);
            }
            self.state.complete_one();
        }
    }
}

wrap_completion_callback! {
    struct CookieFlushCallback {
        done: Arc<Mutex<Option<mpsc::SyncSender<()>>>>,
    }

    impl CompletionCallback {
        fn on_complete(&self) {
            if let Some(tx) = self.done.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(());
            }
        }
    }
}

pub fn import_cookies(
    cookies: Vec<CookieInput>,
    space_id: Option<String>,
) -> Result<(usize, usize), String> {
    if cookies.is_empty() {
        return Ok((0, 0));
    }

    let space_id = space_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let now_unix = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);

    let (init_tx, init_rx) = mpsc::sync_channel::<Result<usize, String>>(1);
    let (sets_tx, sets_rx) = mpsc::sync_channel::<()>(1);
    let state = Arc::new(CookieBatchState {
        imported: AtomicUsize::new(0),
        rejected: AtomicUsize::new(0),
        remaining: AtomicUsize::new(0),
        done_tx: Mutex::new(Some(sets_tx)),
    });
    let state_ui = state.clone();
    let space_id_ui = space_id.clone();

    run_on_ui(move || {
        let mgr = if let Some(ref sid) = space_id_ui {
            let ephemeral_ctx =
                EPHEMERAL_CONTEXTS.with(|cell| cell.borrow().get(sid).cloned());
            if let Some(req_ctx) = ephemeral_ctx {
                req_ctx.cookie_manager(None::<&mut CompletionCallback>)
            } else {
                cookie_manager_get_global_manager(None::<&mut CompletionCallback>)
            }
        } else {
            cookie_manager_get_global_manager(None::<&mut CompletionCallback>)
        };
        let Some(mgr) = mgr else {
            let _ = init_tx.send(Err("CEF CookieManager unavailable".into()));
            return;
        };

        let mut prepared: Vec<(String, Cookie)> = Vec::with_capacity(cookies.len());
        let mut pre_rejected = 0usize;

        for c in cookies {
            let raw_domain = c.domain.trim();
            let clean_domain = raw_domain.trim_start_matches('.');
            if clean_domain.is_empty() || c.name.is_empty() {
                pre_rejected += 1;
                continue;
            }
            if let Some(exp_unix) = c.expires {
                if exp_unix.is_finite() && exp_unix > 0.0 && exp_unix <= now_unix {
                    continue;
                }
            }

            let is_host_prefix = c.name.starts_with("__Host-");
            let is_secure_prefix = c.name.starts_with("__Secure-");
            let host_only = is_host_prefix
                || c.host_only
                    .unwrap_or_else(|| !raw_domain.starts_with('.'));
            let secure = is_host_prefix || is_secure_prefix || c.secure.unwrap_or(false);
            let path = if is_host_prefix {
                "/".to_string()
            } else {
                let raw_path = c.path.as_deref().unwrap_or("/");
                if raw_path.is_empty() {
                    "/".to_string()
                } else if raw_path.starts_with('/') {
                    raw_path.to_string()
                } else {
                    format!("/{raw_path}")
                }
            };
            let scheme = if secure { "https" } else { "http" };
            let url = if is_host_prefix {
                format!("https://{clean_domain}/")
            } else if let Some(explicit_url) = c
                .url
                .as_deref()
                .map(str::trim)
                .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
            {
                if secure && explicit_url.starts_with("http://") {
                    format!("https://{}", &explicit_url["http://".len()..])
                } else {
                    explicit_url.to_string()
                }
            } else {
                format!("{scheme}://{clean_domain}{path}")
            };

            let mut cef_cookie = Cookie::default();
            cef_cookie.name = CefString::from(c.name.as_str());
            cef_cookie.value = CefString::from(c.value.as_str());
            // CEF treats empty `cef_cookie.domain` as host-only (mandatory for host-only and `__Host-` cookies).
            if host_only {
                cef_cookie.domain = CefString::default();
            } else {
                cef_cookie.domain = CefString::from(raw_domain);
            }
            cef_cookie.path = CefString::from(path.as_str());
            cef_cookie.secure = i32::from(secure);
            cef_cookie.httponly = i32::from(c.http_only.unwrap_or(false));
            if let Some(exp_unix) = c.expires {
                if exp_unix.is_finite() && exp_unix > 0.0 {
                    // CEF BaseTime is microseconds since 1601-01-01 UTC (Unix epoch offset: 11_644_473_600s).
                    let chrome_us = ((exp_unix + 11_644_473_600.0) * 1_000_000.0) as i64;
                    cef_cookie.has_expires = 1;
                    cef_cookie.expires = Basetime { val: chrome_us };
                }
            }
            cef_cookie.same_site = match c.same_site.as_deref() {
                Some("no_restriction") if secure => CookieSameSite::NO_RESTRICTION,
                Some("lax") => CookieSameSite::LAX_MODE,
                Some("strict") => CookieSameSite::STRICT_MODE,
                _ => CookieSameSite::UNSPECIFIED,
            };
            prepared.push((url, cef_cookie));
        }

        state_ui.rejected.store(pre_rejected, Ordering::Relaxed);
        let queued = prepared.len();
        if queued == 0 {
            let _ = init_tx.send(Ok(0));
            return;
        }
        state_ui.remaining.store(queued, Ordering::Release);

        for (url, cef_cookie) in prepared {
            let cef_url = CefString::from(url.as_str());
            let mut cb = CookieSetResultCallback::new(state_ui.clone());
            if mgr.set_cookie(Some(&cef_url), Some(&cef_cookie), Some(&mut cb)) == 0 {
                state_ui.rejected.fetch_add(1, Ordering::Relaxed);
                state_ui.complete_one();
            }
        }
        let _ = init_tx.send(Ok(queued));
    });

    let queued = init_rx
        .recv_timeout(Duration::from_secs(12))
        .map_err(|_| "CEF UI thread timed out starting cookie import".to_string())??;

    if queued > 0 {
        let _ = sets_rx.recv_timeout(Duration::from_secs(25));
        // Flush the CEF CookieManager backing store so imported cookies persist durably before reload.
        let (flush_tx, flush_rx) = mpsc::sync_channel::<()>(1);
        let space_id_flush = space_id.clone();
        run_on_ui(move || {
            let mgr = if let Some(ref sid) = space_id_flush {
                let ephemeral_ctx =
                    EPHEMERAL_CONTEXTS.with(|cell| cell.borrow().get(sid).cloned());
                if let Some(req_ctx) = ephemeral_ctx {
                    req_ctx.cookie_manager(None::<&mut CompletionCallback>)
                } else {
                    cookie_manager_get_global_manager(None::<&mut CompletionCallback>)
                }
            } else {
                cookie_manager_get_global_manager(None::<&mut CompletionCallback>)
            };
            if let Some(mgr) = mgr {
                let done = Arc::new(Mutex::new(Some(flush_tx)));
                let mut flush_cb = CookieFlushCallback::new(done.clone());
                if mgr.flush_store(Some(&mut flush_cb)) == 0 {
                    if let Some(tx) = done.lock().ok().and_then(|mut g| g.take()) {
                        let _ = tx.send(());
                    }
                }
            } else {
                let _ = flush_tx.send(());
            }
        });
        let _ = flush_rx.recv_timeout(Duration::from_secs(10));
    }

    Ok((
        state.imported.load(Ordering::Acquire),
        state.rejected.load(Ordering::Acquire),
    ))
}

pub fn request_graceful_shutdown() {
    let Some(state) = EngineState::global() else {
        return;
    };
    if state.shutting_down.swap(true, Ordering::SeqCst) {
        return;
    }
    // Bounded fallback so a hung renderer or beforeunload dialog can never block exit forever.
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(3));
        run_on_ui(|| {
            quit_message_loop();
        });
    });
    run_on_ui(move || {
        EPHEMERAL_CONTEXTS.with(|cell| cell.borrow_mut().clear());
        PENDING_EVAL_REGS.with(|cell| cell.borrow_mut().clear());
        let browsers: Vec<Browser> = state
            .tabs
            .lock()
            .unwrap()
            .values()
            .filter_map(|t| t.lock().unwrap().browser.clone())
            .collect();
        if browsers.is_empty() {
            quit_message_loop();
            return;
        }
        for b in browsers {
            if let Some(h) = b.host() {
                h.close_browser(1);
            }
        }
    });
}

// ---------------------------------------------------------------------------
// CEF App & BrowserProcessHandler
// ---------------------------------------------------------------------------

wrap_app! {
    pub struct PocketCefApp {
        cdp_port: u16,
    }

    impl App {
        fn on_before_command_line_processing(
            &self,
            _process_type: Option<&CefString>,
            command_line: Option<&mut CommandLine>,
        ) {
            let Some(cl) = command_line else { return };
            let port_str = self.cdp_port.to_string();
            cl.append_switch_with_value(
                Some(&CefString::from("remote-debugging-port")),
                Some(&CefString::from(port_str.as_str())),
            );
            cl.append_switch_with_value(
                Some(&CefString::from("remote-allow-origins")),
                Some(&CefString::from("http://127.0.0.1,http://localhost")),
            );
            cl.append_switch_with_value(
                Some(&CefString::from("disable-blink-features")),
                Some(&CefString::from("AutomationControlled")),
            );
            cl.append_switch(Some(&CefString::from("no-first-run")));
            cl.append_switch(Some(&CefString::from("no-default-browser-check")));
            cl.append_switch(Some(&CefString::from("hide-crash-restore-bubble")));
            cl.append_switch(Some(&CefString::from("disable-session-crashed-bubble")));
            cl.append_switch(Some(&CefString::from("use-mock-keychain")));
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(PocketBrowserProcessHandler::new())
        }
    }
}

wrap_browser_process_handler! {
    struct PocketBrowserProcessHandler;

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            if let Some(state) = EngineState::global() {
                state.ready.store(true, Ordering::Release);
                // Discover the live CDP WebSocket endpoint off the UI thread and write cef-bridge.json.
                let state_bg = state.clone();
                std::thread::spawn(move || {
                    let ws = crate::ipc::discover_cdp_ws_url(
                        state_bg.config.cdp_port,
                        &state_bg.config.profile_dir,
                    )
                    .unwrap_or_else(|| format!("http://127.0.0.1:{}", state_bg.config.cdp_port));
                    *state_bg.cdp_ws_url.lock().unwrap() = ws.clone();
                    if let Err(e) = crate::ipc::write_bridge_file(&state_bg.config, &ws) {
                        eprintln!("[herdr-pocket-cef] write_bridge_file error: {e}");
                    }
                    eprintln!(
                        "[herdr-pocket-cef] ready pid={} ctrl=127.0.0.1:{} cdp=127.0.0.1:{} ws={}",
                        std::process::id(),
                        state_bg.config.control_port,
                        state_bg.config.cdp_port,
                        ws
                    );
                });
            }
        }
    }
}

// ---------------------------------------------------------------------------
// CEF Client & Handlers (RenderHandler, DisplayHandler, LoadHandler, LifeSpanHandler)
// ---------------------------------------------------------------------------

wrap_client! {
    struct TabClient {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl Client {
        fn render_handler(&self) -> Option<RenderHandler> {
            if self.tab.lock().unwrap().windowed {
                None
            } else {
                Some(TabRenderHandler::new(self.tab.clone()))
            }
        }

        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(TabDisplayHandler::new(self.tab.clone()))
        }

        fn load_handler(&self) -> Option<LoadHandler> {
            Some(TabLoadHandler::new(self.tab.clone()))
        }

        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(TabLifeSpanHandler::new(self.tab.clone()))
        }

        // Off-screen tabs have no native view for Chromium to put menus and dialogs on; they go
        // to the desktop as prompts instead. Windowed tabs keep Chromium's own.
        fn context_menu_handler(&self) -> Option<ContextMenuHandler> {
            if self.tab.lock().unwrap().windowed {
                None
            } else {
                Some(TabContextMenuHandler::new(self.tab.clone()))
            }
        }

        fn dialog_handler(&self) -> Option<DialogHandler> {
            if self.tab.lock().unwrap().windowed {
                None
            } else {
                Some(TabDialogHandler::new(self.tab.clone()))
            }
        }

        fn jsdialog_handler(&self) -> Option<JsdialogHandler> {
            if self.tab.lock().unwrap().windowed {
                None
            } else {
                Some(TabJsDialogHandler::new(self.tab.clone()))
            }
        }

        // Without a download handler Chromium cancels every download.
        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(TabDownloadHandler::new(self.tab.clone()))
        }
    }
}

// DevTools windows: no handlers of their own, so closing one never touches a tab's record.
wrap_client! {
    struct DevToolsClient {}

    impl Client {
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(DevToolsLifeSpanHandler::new())
        }
    }
}

wrap_life_span_handler! {
    struct DevToolsLifeSpanHandler {}

    impl LifeSpanHandler {
        fn on_after_created(&self, _browser: Option<&mut Browser>) {
            DEVTOOLS_OPEN.fetch_add(1, Ordering::SeqCst);
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            let _ = DEVTOOLS_OPEN.fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1));
            maybe_restore_accessory();
        }
    }
}

/// The record of a popup window `opener` is about to open: same space (and so the same
/// incognito context when the opener has one), native window, listed with its opener.
fn new_popup_record(opener: &Arc<Mutex<TabRecord>>) -> Arc<Mutex<TabRecord>> {
    let (opener_id, space_id, ephemeral) = {
        let g = opener.lock().unwrap();
        (g.tab_id.clone(), g.space_id.clone(), g.ephemeral)
    };
    let tab_id = format!(
        "{opener_id}-popup-{}",
        NEXT_TAB_NUM.fetch_add(1, Ordering::Relaxed)
    );
    let rec = Arc::new(Mutex::new(TabRecord::new(
        tab_id.clone(),
        space_id,
        "about:blank".into(),
        (520, 680, 2.0),
        true,
        ephemeral,
        None,
        Some(opener_id),
    )));
    if let Some(state) = EngineState::global() {
        state
            .tabs
            .lock()
            .unwrap()
            .insert(tab_id.clone(), rec.clone());
        // Chromium can still abort the popup after we said yes; then no browser ever arrives
        // and the record must not linger (it would also keep the Dock icon).
        let weak = Arc::downgrade(&rec);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(15));
            let Some(rec) = weak.upgrade() else { return };
            if rec.lock().unwrap().browser.is_some() {
                return;
            }
            let removed = {
                let mut map = state.tabs.lock().unwrap();
                match map.get(&tab_id) {
                    Some(cur) if Arc::ptr_eq(cur, &rec) => map.remove(&tab_id).is_some(),
                    _ => false,
                }
            };
            if removed {
                run_on_ui(maybe_restore_accessory);
            }
        });
    }
    rec
}

/// Back to no Dock icon once no native window (popup, pop-out, DevTools) is left.
fn maybe_restore_accessory() {
    #[cfg(target_os = "macos")]
    {
        let any_windowed = EngineState::global()
            .map(|st| {
                st.tabs
                    .lock()
                    .unwrap()
                    .values()
                    .any(|t| t.lock().unwrap().windowed)
            })
            .unwrap_or(false);
        if !any_windowed && DEVTOOLS_OPEN.load(Ordering::SeqCst) == 0 {
            crate::mac::restore_accessory_policy();
        }
    }
}

/// Puts a prompt in front of the person at the desktop. A prompt it replaces is cancelled; one
/// nobody claims within [`PROMPT_CLAIM_TIMEOUT`] is cancelled too. UI thread only.
fn post_prompt(tab: &Arc<Mutex<TabRecord>>, kind: &str, mut info: Value, resolver: PromptResolver) {
    let id = NEXT_PROMPT_ID.fetch_add(1, Ordering::Relaxed);
    if let Some(obj) = info.as_object_mut() {
        obj.insert("id".into(), json!(id));
        obj.insert("kind".into(), json!(kind));
    }
    let previous = {
        let mut g = tab.lock().unwrap();
        let prev = g.prompt.replace(PendingPrompt {
            id,
            claimed: false,
            info,
            resolver,
        });
        g.bump_ui();
        prev
    };
    if let Some(p) = previous {
        p.resolver.dismiss();
    }
    let weak = Arc::downgrade(tab);
    std::thread::spawn(move || {
        std::thread::sleep(PROMPT_CLAIM_TIMEOUT);
        run_on_ui(move || {
            let Some(tab) = weak.upgrade() else { return };
            let stale = {
                let mut g = tab.lock().unwrap();
                if matches!(&g.prompt, Some(p) if p.id == id && !p.claimed) {
                    let p = g.prompt.take();
                    g.bump_ui();
                    p
                } else {
                    None
                }
            };
            if let Some(p) = stale {
                p.resolver.dismiss();
            }
        });
    });
}

/// Drops a JS dialog that Chromium closed by itself (navigation, CDP `Page.handleJavaScriptDialog`).
fn forget_js_prompt(tab: &Arc<Mutex<TabRecord>>) {
    let mut g = tab.lock().unwrap();
    if matches!(&g.prompt, Some(p) if matches!(p.resolver, PromptResolver::JsDialog(_))) {
        g.prompt = None;
        g.bump_ui();
    }
}

fn cef_text(s: Option<&CefString>) -> String {
    s.map(CefString::to_string).unwrap_or_default()
}

fn userfree_text(s: &CefStringUserfree) -> String {
    CefString::from(s).to_string()
}

/// `CefCursorKind` (protocol.ts): the few cursors macOS has, CEF's types mapped onto them.
fn cursor_kind(t: CursorType) -> u32 {
    if t == CursorType::HAND {
        2
    } else if t == CursorType::IBEAM {
        3
    } else if t == CursorType::CROSS || t == CursorType::CELL {
        4
    } else if t == CursorType::EASTRESIZE
        || t == CursorType::WESTRESIZE
        || t == CursorType::EASTWESTRESIZE
        || t == CursorType::COLUMNRESIZE
    {
        5
    } else if t == CursorType::NORTHRESIZE
        || t == CursorType::SOUTHRESIZE
        || t == CursorType::NORTHSOUTHRESIZE
        || t == CursorType::ROWRESIZE
    {
        6
    } else if t == CursorType::NOTALLOWED || t == CursorType::NODROP {
        7
    } else if t == CursorType::MOVE {
        8
    } else if t == CursorType::VERTICALTEXT {
        9
    } else if t == CursorType::CONTEXTMENU {
        10
    } else if t == CursorType::ALIAS {
        11
    } else if t == CursorType::COPY {
        12
    } else if t == CursorType::NONE {
        13
    } else {
        1
    }
}

/// Chinese labels for the items Chromium puts in a page's context menu (`cef_menu_id_t`).
fn zh_menu_label(command_id: i32) -> Option<&'static str> {
    Some(match command_id {
        100 => "返回",
        101 => "前进",
        102 => "重新加载",
        103 => "强制重新加载",
        104 => "停止加载",
        110 => "撤销",
        111 => "重做",
        112 => "剪切",
        113 => "复制",
        114 => "粘贴",
        115 => "粘贴并匹配样式",
        116 => "删除",
        117 => "全选",
        130 => "查找",
        205 => "无拼写建议",
        206 => "添加到词典",
        _ => return None,
    })
}

/// Print and view-source need a window of their own, which an off-screen tab does not have.
/// The platform cursor handle CEF passes to `on_cursor_change` (cef-rs has no alias on macOS).
#[cfg(target_os = "macos")]
type NativeCursor = *mut u8;
#[cfg(not(target_os = "macos"))]
type NativeCursor = CursorHandle;

const MENU_ID_FORWARD: i32 = 101;
const MENU_ID_RELOAD: i32 = 102;
const MENU_ID_PRINT: i32 = 131;
const MENU_ID_VIEW_SOURCE: i32 = 132;

fn menu_items_json(model: &MenuModel, depth: u32) -> Vec<Value> {
    (0..model.count())
        .map(|i| {
            let t = model.type_at(i);
            let kind = if t == MenuItemType::SEPARATOR {
                "separator"
            } else if t == MenuItemType::SUBMENU {
                "submenu"
            } else if t == MenuItemType::CHECK {
                "check"
            } else if t == MenuItemType::RADIO {
                "radio"
            } else {
                "command"
            };
            let items = if kind == "submenu" && depth < 3 {
                model
                    .sub_menu_at(i)
                    .map(|m| Value::Array(menu_items_json(&m, depth + 1)))
            } else {
                None
            };
            json!({
                "commandId": model.command_id_at(i),
                "kind": kind,
                // Chromium marks mnemonics with `&` ("&&" is a literal ampersand).
                "label": userfree_text(&model.label_at(i)).replace("&&", "\u{0}").replace('&', "").replace('\u{0}', "&"),
                "enabled": model.is_enabled_at(i) != 0,
                "checked": model.is_checked_at(i) != 0,
                "visible": model.is_visible_at(i) != 0,
                "items": items,
            })
        })
        .collect()
}

wrap_context_menu_handler! {
    struct TabContextMenuHandler {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl ContextMenuHandler {
        fn on_before_context_menu(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _params: Option<&mut ContextMenuParams>,
            model: Option<&mut MenuModel>,
        ) {
            let Some(model) = model else { return };
            model.remove(MENU_ID_PRINT);
            model.remove(MENU_ID_VIEW_SOURCE);
            // Chromium's page menu has only Back/Forward; add Reload after them like Chrome.
            let forward = model.index_of(MENU_ID_FORWARD);
            if forward >= 0 && model.index_of(MENU_ID_RELOAD) < 0 {
                model.insert_item_at(forward as usize + 1, MENU_ID_RELOAD, Some(&CefString::from("重新加载")));
            }
            // No separator left at either end or twice in a row.
            let mut i = 0usize;
            let mut prev_sep = true;
            while i < model.count() {
                let sep = model.type_at(i) == MenuItemType::SEPARATOR;
                if sep && prev_sep {
                    model.remove_at(i);
                    continue;
                }
                prev_sep = sep;
                i += 1;
            }
            while model.count() > 0 && model.type_at(model.count() - 1) == MenuItemType::SEPARATOR {
                model.remove_at(model.count() - 1);
            }
            for i in 0..model.count() {
                if let Some(zh) = zh_menu_label(model.command_id_at(i)) {
                    model.set_label_at(i, Some(&CefString::from(zh)));
                }
            }
        }

        fn run_context_menu(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            params: Option<&mut ContextMenuParams>,
            model: Option<&mut MenuModel>,
            callback: Option<&mut RunContextMenuCallback>,
        ) -> ::std::os::raw::c_int {
            let (Some(params), Some(model), Some(callback)) = (params, model, callback) else {
                return 0;
            };
            let has_image = params.has_image_contents() != 0;
            let info = json!({
                "x": params.xcoord(),
                "y": params.ycoord(),
                "linkUrl": userfree_text(&params.link_url()),
                "srcUrl": if has_image { userfree_text(&params.source_url()) } else { String::new() },
                "selectionText": userfree_text(&params.selection_text()),
                "editable": params.is_editable() != 0,
                "items": menu_items_json(model, 0),
            });
            post_prompt(&self.tab, "contextMenu", info, PromptResolver::ContextMenu(callback.clone()));
            1
        }
    }
}

wrap_dialog_handler! {
    struct TabDialogHandler {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl DialogHandler {
        fn on_file_dialog(
            &self,
            _browser: Option<&mut Browser>,
            mode: FileDialogMode,
            title: Option<&CefString>,
            default_file_path: Option<&CefString>,
            _accept_filters: Option<&mut CefStringList>,
            _accept_extensions: Option<&mut CefStringList>,
            _accept_descriptions: Option<&mut CefStringList>,
            callback: Option<&mut FileDialogCallback>,
        ) -> ::std::os::raw::c_int {
            let Some(callback) = callback else { return 0 };
            let mode = if mode == FileDialogMode::OPEN_MULTIPLE {
                "openMultiple"
            } else if mode == FileDialogMode::OPEN_FOLDER {
                "openFolder"
            } else if mode == FileDialogMode::SAVE {
                "save"
            } else {
                "open"
            };
            let info = json!({
                "mode": mode,
                "title": cef_text(title),
                "defaultPath": cef_text(default_file_path),
            });
            post_prompt(&self.tab, "file", info, PromptResolver::File(callback.clone()));
            1
        }
    }
}

wrap_jsdialog_handler! {
    struct TabJsDialogHandler {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl JsdialogHandler {
        fn on_jsdialog(
            &self,
            _browser: Option<&mut Browser>,
            origin_url: Option<&CefString>,
            dialog_type: JsdialogType,
            message_text: Option<&CefString>,
            default_prompt_text: Option<&CefString>,
            callback: Option<&mut JsdialogCallback>,
            _suppress_message: Option<&mut ::std::os::raw::c_int>,
        ) -> ::std::os::raw::c_int {
            let Some(callback) = callback else { return 0 };
            let dialog_type = if dialog_type == JsdialogType::CONFIRM {
                "confirm"
            } else if dialog_type == JsdialogType::PROMPT {
                "prompt"
            } else {
                "alert"
            };
            let info = json!({
                "dialogType": dialog_type,
                "origin": cef_text(origin_url),
                "message": cef_text(message_text),
                "defaultText": cef_text(default_prompt_text),
            });
            post_prompt(&self.tab, "jsDialog", info, PromptResolver::JsDialog(callback.clone()));
            1
        }

        fn on_before_unload_dialog(
            &self,
            _browser: Option<&mut Browser>,
            message_text: Option<&CefString>,
            is_reload: ::std::os::raw::c_int,
            callback: Option<&mut JsdialogCallback>,
        ) -> ::std::os::raw::c_int {
            let Some(callback) = callback else { return 0 };
            let info = json!({
                "dialogType": "beforeunload",
                "message": cef_text(message_text),
                "isReload": is_reload != 0,
            });
            post_prompt(&self.tab, "jsDialog", info, PromptResolver::JsDialog(callback.clone()));
            1
        }

        fn on_reset_dialog_state(&self, _browser: Option<&mut Browser>) {
            forget_js_prompt(&self.tab);
        }

        fn on_dialog_closed(&self, _browser: Option<&mut Browser>) {
            forget_js_prompt(&self.tab);
        }
    }
}

/// `name`, made safe as a file name, in `dir`; " (1)", " (2)"… added while the name is taken.
fn unique_download_path(dir: &Path, name: &str) -> PathBuf {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c == ':' || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_start_matches('.').to_string();
    let cleaned = if cleaned.is_empty() {
        "download".to_string()
    } else {
        cleaned
    };
    let first = dir.join(&cleaned);
    if !first.exists() {
        return first;
    }
    let (stem, ext) = match cleaned.rfind('.') {
        Some(i) if i > 0 => (&cleaned[..i], &cleaned[i..]),
        _ => (cleaned.as_str(), ""),
    };
    (1..10_000)
        .map(|n| dir.join(format!("{stem} ({n}){ext}")))
        .find(|p| !p.exists())
        .unwrap_or(first)
}

/// Records a download's progress and tells the desktop (through the space's own tab).
fn record_download(tab: &Arc<Mutex<TabRecord>>, item: &DownloadItem, path: Option<&Path>) {
    let Some(state) = EngineState::global() else {
        return;
    };
    let (own_id, opener) = {
        let g = tab.lock().unwrap();
        (g.tab_id.clone(), g.opener_tab_id.clone())
    };
    let root_id = opener.unwrap_or(own_id);
    let status = if item.is_complete() != 0 {
        "complete"
    } else if item.is_canceled() != 0 {
        "canceled"
    } else if item.is_interrupted() != 0 {
        "interrupted"
    } else {
        "progress"
    };
    let id = item.id();
    let full_path = path
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| userfree_text(&item.full_path()));
    let name = Path::new(&full_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| userfree_text(&item.suggested_file_name()));
    let next = DownloadInfo {
        id,
        tab_id: root_id.clone(),
        url: userfree_text(&item.original_url()),
        name,
        path: full_path,
        received_bytes: item.received_bytes(),
        total_bytes: item.total_bytes(),
        percent: item.percent_complete(),
        state: status,
    };
    let changed = {
        let mut list = state.downloads.lock().unwrap();
        match list.iter_mut().find(|d| d.id == id) {
            Some(d) => {
                let mut next = next;
                if userfree_text(&item.full_path()).is_empty() && path.is_none() {
                    // Chromium only knows the path once the file is created; keep ours.
                    next.path = d.path.clone();
                    next.name = d.name.clone();
                }
                // Progress ticks many times a second: only whole percents and state changes count.
                let changed =
                    d.percent != next.percent || d.state != next.state || d.path != next.path;
                *d = next;
                changed
            }
            None => {
                list.push(next);
                let excess = list.len().saturating_sub(MAX_DOWNLOADS);
                list.drain(..excess);
                true
            }
        }
    };
    if changed {
        let root = state.tabs.lock().unwrap().get(&root_id).cloned();
        if let Some(root) = root.or_else(|| Some(tab.clone())) {
            root.lock().unwrap().bump_ui();
        }
    }
}

wrap_download_handler! {
    struct TabDownloadHandler {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl DownloadHandler {
        // cef-rs defaults this to 0, which would block every download (CEF's C++ default is true).
        fn can_download(
            &self,
            _browser: Option<&mut Browser>,
            _url: Option<&CefString>,
            _request_method: Option<&CefString>,
        ) -> ::std::os::raw::c_int {
            1
        }

        fn on_before_download(
            &self,
            _browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            suggested_name: Option<&CefString>,
            callback: Option<&mut BeforeDownloadCallback>,
        ) -> ::std::os::raw::c_int {
            let (Some(item), Some(callback)) = (download_item, callback) else {
                return 0;
            };
            let Some(state) = EngineState::global() else { return 0 };
            let dir = state.config.download_dir.clone();
            let _ = std::fs::create_dir_all(&dir);
            let path = unique_download_path(&dir, &cef_text(suggested_name));
            let path_str = path.to_string_lossy().into_owned();
            callback.cont(Some(&CefString::from(path_str.as_str())), 0);
            record_download(&self.tab, item, Some(&path));
            1
        }

        fn on_download_updated(
            &self,
            _browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            _callback: Option<&mut DownloadItemCallback>,
        ) {
            if let Some(item) = download_item {
                record_download(&self.tab, item, None);
            }
        }
    }
}

wrap_render_handler! {
    struct TabRenderHandler {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl RenderHandler {
        fn view_rect(&self, _browser: Option<&mut Browser>, rect: Option<&mut Rect>) {
            let Some(rect) = rect else { return };
            let g = self.tab.lock().unwrap();
            rect.x = 0;
            rect.y = 0;
            rect.width = g.width.max(MIN_VIEWPORT_W) as i32;
            rect.height = g.height.max(MIN_VIEWPORT_H) as i32;
        }

        fn screen_info(
            &self,
            _browser: Option<&mut Browser>,
            screen_info: Option<&mut ScreenInfo>,
        ) -> i32 {
            let Some(info) = screen_info else { return 0 };
            let g = self.tab.lock().unwrap();
            let rect = Rect {
                x: 0,
                y: 0,
                width: g.width.max(MIN_VIEWPORT_W) as i32,
                height: g.height.max(MIN_VIEWPORT_H) as i32,
            };
            info.device_scale_factor = if g.dpr.is_finite() {
                g.dpr.clamp(1.0, 3.0)
            } else {
                1.0
            };
            info.depth = 32;
            info.depth_per_component = 8;
            info.is_monochrome = 0;
            info.rect = rect.clone();
            info.available_rect = rect;
            1
        }

        fn on_paint(
            &self,
            browser: Option<&mut Browser>,
            type_: PaintElementType,
            _dirty_rects: Option<&[Rect]>,
            buffer: *const u8,
            width: i32,
            height: i32,
        ) {
            if buffer.is_null() || width <= 0 || height <= 0 {
                return;
            }
            let (w, h) = (width as u32, height as u32);
            let byte_len = (width as usize) * (height as usize) * 4;
            let pixels = unsafe { std::slice::from_raw_parts(buffer, byte_len) };
            let mut need_view = false;
            {
                let mut g = self.tab.lock().unwrap();
                if type_ == PaintElementType::VIEW {
                    if g.popup_rect.is_none() {
                        // No popup: straight from Chromium's buffer, as before.
                        if !g.view_frame.is_empty() {
                            g.view_frame = Vec::new();
                            g.compose_frame = Vec::new();
                        }
                        write_frame(&mut g, pixels, w, h);
                        return;
                    }
                    g.view_frame.clear();
                    g.view_frame.extend_from_slice(pixels);
                    g.view_size = (w, h);
                } else if type_ == PaintElementType::POPUP {
                    if g.popup_rect.is_none() {
                        return;
                    }
                    g.popup_frame.clear();
                    g.popup_frame.extend_from_slice(pixels);
                    g.popup_size = (w, h);
                    // The page has not been painted since the popup opened: ask for it.
                    need_view = g.view_frame.is_empty();
                } else {
                    return;
                }
                if !need_view {
                    write_with_popup(&mut g);
                }
            }
            // CEF is called only with the tab lock released (its callbacks can come back into it).
            if need_view {
                if let Some(host) = browser.and_then(|b| b.host()) {
                    host.invalidate(PaintElementType::VIEW);
                }
            }
        }

        fn on_popup_show(&self, browser: Option<&mut Browser>, show: ::std::os::raw::c_int) {
            {
                let mut g = self.tab.lock().unwrap();
                if show != 0 {
                    // The rect follows in `on_popup_size`; until then the popup has nowhere to go.
                    g.popup_rect = Some(Rect::default());
                    g.popup_frame.clear();
                    g.popup_size = (0, 0);
                } else {
                    g.popup_rect = None;
                    g.popup_frame = Vec::new();
                    g.popup_size = (0, 0);
                    // Put the page back as it was under the popup right away.
                    let (vw, vh) = g.view_size;
                    if !g.view_frame.is_empty() {
                        let view = std::mem::take(&mut g.view_frame);
                        write_frame(&mut g, &view, vw, vh);
                    }
                    g.compose_frame = Vec::new();
                }
            }
            if let Some(host) = browser.and_then(|b| b.host()) {
                host.invalidate(PaintElementType::VIEW);
            }
        }

        fn on_popup_size(&self, _browser: Option<&mut Browser>, rect: Option<&Rect>) {
            let Some(rect) = rect else { return };
            let mut g = self.tab.lock().unwrap();
            if g.popup_rect.is_some() {
                g.popup_rect = Some(rect.clone());
            }
        }

        fn on_ime_composition_range_changed(
            &self,
            _browser: Option<&mut Browser>,
            _selected_range: Option<&cef::Range>,
            character_bounds: Option<&[Rect]>,
        ) {
            // The first character's box: macOS puts the candidate window under it.
            let next = character_bounds.and_then(|b| b.first()).cloned();
            let mut g = self.tab.lock().unwrap();
            let same = match (&g.ime_rect, &next) {
                (None, None) => true,
                (Some(a), Some(b)) => a.x == b.x && a.y == b.y && a.width == b.width && a.height == b.height,
                _ => false,
            };
            if !same {
                g.ime_rect = next;
                g.bump_ui();
            }
        }
    }
}

/// Writes one finished frame to the tab's shared memory.
fn write_frame(g: &mut TabRecord, pixels: &[u8], w: u32, h: u32) {
    let dpr = g.dpr;
    if let Some(shm) = g.shm.as_mut() {
        match shm.write_bgra(pixels, w, h, dpr) {
            Ok(seq) => g.frame_seq = seq,
            Err(err) => {
                eprintln!(
                    "[herdr-pocket-cef] write_bgra failed for tab {}: {err}",
                    g.tab_id
                );
            }
        }
    }
}

/// Writes the page with the open popup drawn over it (or the page alone until the popup has painted).
fn write_with_popup(g: &mut TabRecord) {
    let (vw, vh) = g.view_size;
    if g.view_frame.is_empty() {
        return;
    }
    let mut out = std::mem::take(&mut g.compose_frame);
    out.clear();
    out.extend_from_slice(&g.view_frame);
    if let Some(rect) = g.popup_rect.as_ref() {
        let (pw, ph) = g.popup_size;
        if !g.popup_frame.is_empty() {
            let x = (rect.x as f32 * g.dpr).round() as i32;
            let y = (rect.y as f32 * g.dpr).round() as i32;
            blit_bgra(&mut out, vw, vh, &g.popup_frame, pw, ph, x, y);
        }
    }
    write_frame(g, &out, vw, vh);
    g.compose_frame = out;
}

/// Copies `src` (`sw`×`sh` BGRA) into `dst` (`dw`×`dh` BGRA) with its top-left at (`x`, `y`),
/// clipped to `dst`. Buffers shorter than their stated size are left alone.
pub(crate) fn blit_bgra(
    dst: &mut [u8],
    dw: u32,
    dh: u32,
    src: &[u8],
    sw: u32,
    sh: u32,
    x: i32,
    y: i32,
) {
    let (dw, dh, sw, sh) = (dw as i64, dh as i64, sw as i64, sh as i64);
    if dst.len() < (dw * dh * 4) as usize || src.len() < (sw * sh * 4) as usize {
        return;
    }
    let (x, y) = (x as i64, y as i64);
    let x0 = x.max(0);
    let x1 = (x + sw).min(dw);
    let y0 = y.max(0);
    let y1 = (y + sh).min(dh);
    if x0 >= x1 || y0 >= y1 {
        return;
    }
    let row = ((x1 - x0) * 4) as usize;
    for dy in y0..y1 {
        let sy = dy - y;
        let s = ((sy * sw + (x0 - x)) * 4) as usize;
        let d = ((dy * dw + x0) * 4) as usize;
        dst[d..d + row].copy_from_slice(&src[s..s + row]);
    }
}

#[cfg(test)]
mod popup_tests {
    use super::blit_bgra;

    fn px(buf: &[u8], w: u32, x: u32, y: u32) -> u8 {
        buf[((y * w + x) * 4) as usize]
    }

    #[test]
    fn popup_lands_at_its_rect_and_is_clipped_to_the_page() {
        let (dw, dh) = (8u32, 6u32);
        let mut page = vec![0u8; (dw * dh * 4) as usize];
        let popup = vec![9u8; (3 * 2 * 4) as usize];
        blit_bgra(&mut page, dw, dh, &popup, 3, 2, 2, 1);
        assert_eq!(px(&page, dw, 1, 1), 0);
        assert_eq!(px(&page, dw, 2, 1), 9);
        assert_eq!(px(&page, dw, 4, 2), 9);
        assert_eq!(px(&page, dw, 5, 2), 0);
        assert_eq!(px(&page, dw, 2, 3), 0);

        // Hanging off the bottom-right corner: only the part inside the page is drawn.
        let mut page2 = vec![0u8; (dw * dh * 4) as usize];
        blit_bgra(&mut page2, dw, dh, &popup, 3, 2, 6, 5);
        assert_eq!(px(&page2, dw, 6, 5), 9);
        assert_eq!(px(&page2, dw, 7, 5), 9);
        // Above-left of the page: clipped, no panic.
        let mut page3 = vec![0u8; (dw * dh * 4) as usize];
        blit_bgra(&mut page3, dw, dh, &popup, 3, 2, -2, -1);
        assert_eq!(px(&page3, dw, 0, 0), 9);
        assert_eq!(px(&page3, dw, 1, 0), 0);
        // Entirely outside, or a short buffer: nothing happens.
        let before = page3.clone();
        blit_bgra(&mut page3, dw, dh, &popup, 3, 2, 50, 50);
        blit_bgra(&mut page3, dw, dh, &popup[..4], 3, 2, 0, 0);
        assert_eq!(page3, before);
    }
}

wrap_display_handler! {
    struct TabDisplayHandler {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl DisplayHandler {
        fn on_address_change(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            url: Option<&CefString>,
        ) {
            if let Some(f) = frame {
                if f.is_main() == 0 {
                    return;
                }
            }
            if let Some(u) = url {
                let s = u.to_string();
                if !s.is_empty() {
                    self.tab.lock().unwrap().url = s;
                }
            }
        }

        fn on_cursor_change(
            &self,
            _browser: Option<&mut Browser>,
            _cursor: NativeCursor,
            type_: CursorType,
            _custom_cursor_info: Option<&CursorInfo>,
        ) -> ::std::os::raw::c_int {
            let mut g = self.tab.lock().unwrap();
            if g.windowed {
                // A native window sets its own cursor.
                return 0;
            }
            let kind = cursor_kind(type_);
            if g.cursor != kind {
                g.cursor = kind;
                g.publish_ui();
            }
            1
        }

        fn on_title_change(&self, browser: Option<&mut Browser>, title: Option<&CefString>) {
            let s = title.map(CefString::to_string).unwrap_or_default();
            // Drop tab lock BEFORE calling into CEF Views APIs.
            let is_windowed = {
                let mut g = self.tab.lock().unwrap();
                g.title = s.clone();
                g.windowed
            };
            if is_windowed {
                if let Some(mut b) = browser.cloned() {
                    if let Some(bv) = browser_view_get_for_browser(Some(&mut b)) {
                        if let Some(w) = bv.window() {
                            let t = CefString::from(s.as_str());
                            w.set_title(Some(&t));
                        }
                    }
                }
            }
        }
    }
}

wrap_load_handler! {
    struct TabLoadHandler {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl LoadHandler {
        fn on_loading_state_change(
            &self,
            _browser: Option<&mut Browser>,
            is_loading: i32,
            can_go_back: i32,
            can_go_forward: i32,
        ) {
            let mut g = self.tab.lock().unwrap();
            g.loading = is_loading != 0;
            g.can_go_back = can_go_back != 0;
            g.can_go_forward = can_go_forward != 0;
        }
    }
}

wrap_dev_tools_message_observer! {
    struct TargetInfoObserver {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(
            &self,
            _browser: Option<&mut Browser>,
            message_id: ::std::os::raw::c_int,
            success: ::std::os::raw::c_int,
            result: Option<&[u8]>,
        ) {
            if message_id != 1 || success == 0 {
                return;
            }
            let Some(bytes) = result else { return };
            if let Ok(val) = serde_json::from_slice::<serde_json::Value>(bytes) {
                if let Some(tid) = val
                    .pointer("/targetInfo/targetId")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    let mut g = self.tab.lock().unwrap();
                    g.target_id = Some(tid.to_string());
                    // Detach observer once the exact targetId is recorded.
                    g.devtools_reg = None;
                }
            }
        }
    }
}

wrap_life_span_handler! {
    struct TabLifeSpanHandler {
        tab: Arc<Mutex<TabRecord>>,
    }

    impl LifeSpanHandler {
        fn on_before_popup(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: ::std::os::raw::c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            _user_gesture: ::std::os::raw::c_int,
            popup_features: Option<&PopupFeatures>,
            window_info: Option<&mut WindowInfo>,
            client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut ::std::os::raw::c_int>,
        ) -> ::std::os::raw::c_int {
            let url = target_url.map(CefString::to_string).unwrap_or_default();
            let is_web = url.starts_with("http://") || url.starts_with("https://");
            // A sized `window.open` (OAuth / payment sign-in) and a blank page the opener fills
            // in both need a real window that keeps `window.opener`; links that open a new tab
            // stay in this tab, which is the space's one page.
            if target_disposition == WindowOpenDisposition::NEW_POPUP || !is_web {
                if let Some(c) = client {
                    let popup = new_popup_record(&self.tab);
                    *c = Some(TabClient::new(popup));
                    if let Some(info) = window_info {
                        let parent_windowed = self.tab.lock().unwrap().windowed;
                        if !parent_windowed {
                            // The opener is off-screen: the popup gets a native window of its own.
                            info.windowless_rendering_enabled = 0;
                            info.runtime_style = RuntimeStyle::ALLOY;
                            #[cfg(target_os = "macos")]
                            {
                                info.parent_view = std::ptr::null_mut();
                            }
                            #[cfg(windows)]
                            {
                                info.parent_window = cef::sys::HWND(std::ptr::null_mut());
                            }
                            #[cfg(all(unix, not(target_os = "macos")))]
                            {
                                info.parent_window = 0;
                            }
                            let f = popup_features;
                            let pick = |set: i32, v: i32, fallback: i32| if set != 0 && v > 0 { v } else { fallback };
                            info.bounds = Rect {
                                x: f.map(|f| pick(f.x_set, f.x, 120)).unwrap_or(120),
                                y: f.map(|f| pick(f.y_set, f.y, 120)).unwrap_or(120),
                                width: f.map(|f| pick(f.width_set, f.width, 520)).unwrap_or(520),
                                height: f.map(|f| pick(f.height_set, f.height, 680)).unwrap_or(680),
                            };
                        }
                    }
                    #[cfg(target_os = "macos")]
                    crate::mac::activate_for_popout();
                    return 0;
                }
                return 1;
            }
            // Cancelled: release the opener's client CEF handed us for the popup, so the tab's
            // record is not kept alive by it.
            if let Some(c) = client {
                *c = None;
            }
            if is_web {
                if let Some(b) = browser.cloned() {
                    run_on_ui(move || {
                        if let Some(main) = b.main_frame() {
                            let u = CefString::from(url.as_str());
                            main.load_url(Some(&u));
                        }
                    });
                }
            }
            1
        }

        fn on_after_created(&self, browser: Option<&mut Browser>) {
            if let Some(b) = browser.cloned() {
                let is_windowed = {
                    let mut g = self.tab.lock().unwrap();
                    if g.browser.is_some() {
                        return;
                    }
                    g.browser = Some(b.clone());
                    g.windowed
                };
                if let Some(host) = b.host() {
                    // Query exact CDP targetId for THIS specific CefBrowser via DevTools observer
                    // (zero URL-guessing, 100% accurate even with multiple `about:blank` tabs).
                    let mut obs = TargetInfoObserver::new(self.tab.clone());
                    let reg = host.add_dev_tools_message_observer(Some(&mut obs));
                    self.tab.lock().unwrap().devtools_reg = reg;
                    let method = CefString::from("Target.getTargetInfo");
                    let _ = host.execute_dev_tools_method(1, Some(&method), None::<&mut DictionaryValue>);

                    if !is_windowed {
                        host.was_resized();
                        host.set_focus(1);
                    }
                }
            }
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            let (tab_id, space_id, was_windowed, was_ephemeral) = {
                let mut g = self.tab.lock().unwrap();
                g.browser = None;
                g.devtools_reg = None;
                // Explicitly drop ShmSurface right on close so `.bin` is unmapped and unlinked
                // immediately even if CEF delays dropping Client references.
                g.shm = None;
                // A prompt still open dies with the browser; Chromium no longer waits for it.
                g.prompt = None;
                (
                    g.tab_id.clone(),
                    g.space_id.clone(),
                    g.windowed,
                    g.ephemeral,
                )
            };
            if let Some(state) = EngineState::global() {
                let (remaining, any_windowed, any_same_eph_space) = {
                    let mut map = state.tabs.lock().unwrap();
                    if let Some(cur) = map.get(&tab_id) {
                        if Arc::ptr_eq(cur, &self.tab) {
                            map.remove(&tab_id);
                        }
                    }
                    let mut any_win = false;
                    let mut any_eph = false;
                    for t in map.values() {
                        let tg = t.lock().unwrap();
                        if tg.windowed {
                            any_win = true;
                        }
                        if was_ephemeral && tg.ephemeral && tg.space_id == space_id {
                            any_eph = true;
                        }
                    }
                    (map.len(), any_win, any_eph)
                };
                // Immediately release ephemeral RequestContext when its last tab closes.
                if was_ephemeral && !any_same_eph_space {
                    EPHEMERAL_CONTEXTS.with(|cell| {
                        cell.borrow_mut().remove(&space_id);
                    });
                }
                if was_windowed && !any_windowed {
                    maybe_restore_accessory();
                }
                if remaining == 0 && state.shutting_down.load(Ordering::Acquire) {
                    quit_message_loop();
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Native Pop-Out Window Delegates
// ---------------------------------------------------------------------------

wrap_window_delegate! {
    struct PopoutWindowDelegate {
        browser_view: Arc<Mutex<Option<BrowserView>>>,
        width: i32,
        height: i32,
    }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size {
                width: self.width,
                height: self.height,
            }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            let bv = self.browser_view.lock().unwrap().clone();
            let (Some(window), Some(bv)) = (window, bv) else {
                return;
            };
            let mut view = View::from(&bv);
            window.add_child_view(Some(&mut view));
            window.show();
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            *self.browser_view.lock().unwrap() = None;
        }

        fn can_close(&self, _window: Option<&mut Window>) -> i32 {
            let bv = self.browser_view.lock().unwrap().clone();
            if let Some(bv) = bv {
                if let Some(browser) = bv.browser() {
                    if let Some(host) = browser.host() {
                        return host.try_close_browser();
                    }
                }
            }
            1
        }
    }
}

wrap_browser_view_delegate! {
    struct PopoutBrowserViewDelegate {}

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn on_popup_browser_view_created(
            &self,
            _browser_view: Option<&mut BrowserView>,
            popup_browser_view: Option<&mut BrowserView>,
            _is_devtools: i32,
        ) -> i32 {
            let mut win_delegate = PopoutWindowDelegate::new(
                Arc::new(Mutex::new(popup_browser_view.cloned())),
                1100,
                760,
            );
            window_create_top_level(Some(&mut win_delegate));
            1
        }
    }
}

#[cfg(test)]
mod download_tests {
    use super::unique_download_path;

    #[test]
    fn names_from_the_server_stay_inside_the_download_folder() {
        let dir = std::env::temp_dir().join(format!("hp-cef-dl-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        for raw in ["../../etc/passwd", "..", "/abs/name.txt", "a\\b:c.zip", ".hidden"] {
            let p = unique_download_path(&dir, raw);
            assert_eq!(p.parent(), Some(dir.as_path()), "{raw} escaped to {p:?}");
            assert!(!p.file_name().unwrap().to_string_lossy().starts_with('.'));
        }
        assert_eq!(unique_download_path(&dir, "  ").file_name().unwrap(), "download");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn taken_names_get_a_number_before_the_extension() {
        let dir = std::env::temp_dir().join(format!("hp-cef-dl2-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("report.pdf"), b"x").unwrap();
        std::fs::write(dir.join("report (1).pdf"), b"x").unwrap();
        assert_eq!(unique_download_path(&dir, "report.pdf"), dir.join("report (2).pdf"));
        assert_eq!(unique_download_path(&dir, "new.pdf"), dir.join("new.pdf"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn zoom_factor_conversion_and_eval_result_parsing() {
        use super::{parse_runtime_evaluate_result, zoom_factor_to_cef_level};
        use serde_json::json;

        assert!((zoom_factor_to_cef_level(1.0) - 0.0).abs() < 1e-9);
        assert!((zoom_factor_to_cef_level(1.2) - 1.0).abs() < 1e-9);
        assert!((1.2_f64.powf(zoom_factor_to_cef_level(0.5)) - 0.5).abs() < 1e-9);
        assert!((1.2_f64.powf(zoom_factor_to_cef_level(0.1)) - 0.25).abs() < 1e-9);
        assert!((1.2_f64.powf(zoom_factor_to_cef_level(9.0)) - 3.0).abs() < 1e-9);
        assert!((zoom_factor_to_cef_level(f64::NAN) - 0.0).abs() < 1e-9);

        let ok_bytes = br#"{"result":{"type":"object","value":{"ok":true,"count":3}}}"#;
        assert_eq!(
            parse_runtime_evaluate_result(true, Some(ok_bytes)).unwrap(),
            json!({ "ok": true, "count": 3 })
        );
        let undef_bytes = br#"{"result":{"type":"undefined"}}"#;
        assert_eq!(
            parse_runtime_evaluate_result(true, Some(undef_bytes)).unwrap(),
            serde_json::Value::Null
        );
        let exc_bytes = br#"{"result":{"type":"object"},"exceptionDetails":{"text":"Uncaught","exception":{"description":"ReferenceError: nope is not defined"}}}"#;
        assert_eq!(
            parse_runtime_evaluate_result(true, Some(exc_bytes)).unwrap_err(),
            "ReferenceError: nope is not defined"
        );
        let err_bytes = br#"{"code":-32000,"message":"Context destroyed"}"#;
        assert_eq!(
            parse_runtime_evaluate_result(false, Some(err_bytes)).unwrap_err(),
            "Context destroyed"
        );
    }

    #[test]
    fn clamp_viewport_sanitizes_non_finite_dpr() {
        use super::clamp_viewport;

        assert_eq!(clamp_viewport(1280, 820, f32::NAN), (1280, 820, 1.0));
        assert_eq!(clamp_viewport(1280, 820, f32::INFINITY), (1280, 820, 1.0));
        assert_eq!(
            clamp_viewport(1280, 820, f32::NEG_INFINITY),
            (1280, 820, 1.0)
        );
        assert_eq!(clamp_viewport(1280, 820, 0.25), (1280, 820, 1.0));
        assert_eq!(clamp_viewport(1280, 820, 2.0), (1280, 820, 2.0));
        assert_eq!(clamp_viewport(1280, 820, 9.0), (1280, 820, 3.0));
        assert_eq!(clamp_viewport(10, 10, f32::NAN), (160, 120, 1.0));
    }
}
