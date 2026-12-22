//! Commands for logging, the config file, permissions and resource use.
//! Voice input and the browser panel have theirs in `voice` and `browser`.

use crate::logging::{self, Level};
use crate::{config, diagnostics, perms, relaylog, resources};
use serde::Serialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Emitter, Manager};

/// Bounded process-wide queue of deep-link URLs (`herdrpocket://` / `herdr://`) captured from
/// macOS `RunEvent::Opened` or startup `std::env::args()` before the WebView mounts.
pub const MAX_PENDING_OPEN_URLS: usize = 32;
pub const MAX_DEEP_LINK_URL_BYTES: usize = 4096;

static PENDING_OPEN_URLS: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Validates that `raw` is a syntactically well-formed, control-character-free `herdrpocket://`
/// or `herdr://` deep-link URL within `MAX_DEEP_LINK_URL_BYTES`.
pub fn is_allowed_deep_link_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_DEEP_LINK_URL_BYTES
        || trimmed.chars().any(|c| c.is_control())
    {
        return false;
    }
    let lower_prefix_ok = trimmed
        .get(..14)
        .map(|p| p.eq_ignore_ascii_case("herdrpocket://"))
        .unwrap_or(false)
        || trimmed
            .get(..8)
            .map(|p| p.eq_ignore_ascii_case("herdr://"))
            .unwrap_or(false);
    if !lower_prefix_ok {
        return false;
    }
    match url::Url::parse(trimmed) {
        Ok(parsed) => matches!(parsed.scheme(), "herdrpocket" | "herdr"),
        Err(_) => false,
    }
}

/// Filters an iterator of OS URLs / CLI arguments down to deduplicated, bounded `herdrpocket://`
/// and `herdr://` deep links, preserving arrival order (retaining the latest entries if capped).
pub fn extract_deep_link_urls<I, S>(candidates: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut out = Vec::new();
    for cand in candidates {
        let raw = cand.as_ref().trim();
        if !is_allowed_deep_link_url(raw) {
            continue;
        }
        if out.iter().any(|existing: &String| existing == raw) {
            continue;
        }
        if out.len() >= MAX_PENDING_OPEN_URLS {
            out.remove(0);
        }
        out.push(raw.to_string());
    }
    out
}

/// Enqueues validated `herdrpocket://` / `herdr://` deep links into the bounded process-wide queue
/// and returns the accepted URLs for immediate WebView forwarding.
pub fn enqueue_pending_open_urls<I, S>(candidates: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let accepted = extract_deep_link_urls(candidates);
    if accepted.is_empty() {
        return accepted;
    }
    let mut guard = PENDING_OPEN_URLS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    for url in &accepted {
        if guard.iter().any(|existing| existing == url) {
            continue;
        }
        if guard.len() >= MAX_PENDING_OPEN_URLS {
            guard.remove(0);
        }
        guard.push(url.clone());
    }
    accepted
}

/// Single-consume drain of any deep-link URLs captured at launch or via OS `Opened` events.
#[tauri::command]
pub fn take_pending_open_urls() -> Vec<String> {
    let mut guard = PENDING_OPEN_URLS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    std::mem::take(&mut *guard)
}

#[tauri::command]
pub fn log_write(level: String, kind: String, msg: String, data: Option<Value>) {
    let parsed = Level::parse(&level).unwrap_or(Level::Info);
    logging::write(parsed, "web", &kind, &msg, data.unwrap_or(Value::Null));
    if parsed >= Level::Error {
        relaylog::upload_soon();
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFile {
    name: String,
    bytes: u64,
    modified: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogFolderInfo {
    dir: String,
    files: Vec<LogFile>,
    total_bytes: u64,
    queued_for_relay: usize,
}

#[tauri::command]
pub fn log_info() -> Option<LogFolderInfo> {
    let dir = logging::log_dir()?;
    let files: Vec<LogFile> = logging::files(&dir)
        .into_iter()
        .rev()
        .filter_map(|p| {
            let meta = fs::metadata(&p).ok()?;
            let modified = meta
                .modified()
                .ok()
                .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            Some(LogFile {
                name: p.file_name()?.to_string_lossy().into_owned(),
                bytes: meta.len(),
                modified,
            })
        })
        .collect();
    let total_bytes = files.iter().map(|f| f.bytes).sum();
    Some(LogFolderInfo {
        dir: dir.display().to_string(),
        files,
        total_bytes,
        queued_for_relay: logging::relay_queue_len(),
    })
}

#[tauri::command]
pub fn log_open_folder() -> Result<(), String> {
    let dir = logging::log_dir().ok_or_else(|| "日志文件夹还没有创建".to_string())?;
    tauri_plugin_opener::open_path(dir.display().to_string(), None::<&str>)
        .map_err(|e| format!("无法打开日志文件夹：{e}"))
}

#[tauri::command]
pub async fn log_export_diagnostics(
    app: AppHandle,
    context: Option<Value>,
) -> Result<String, String> {
    let path = tauri::async_runtime::spawn_blocking(move || diagnostics::export(&app, context))
        .await
        .map_err(|e| e.to_string())??;
    let _ = tauri_plugin_opener::reveal_item_in_dir(&path);
    Ok(path.display().to_string())
}

#[tauri::command]
pub async fn log_upload_now(app: AppHandle) -> usize {
    relaylog::upload(&app).await
}

#[tauri::command]
pub fn config_load() -> config::ConfigFile {
    config::read()
}

#[tauri::command]
pub fn config_set(
    app: AppHandle,
    changes: Map<String, Value>,
) -> Result<config::ConfigFile, String> {
    let had_changes = !changes.is_empty();
    let res = config::set(Some(&app), changes)?;
    if had_changes {
        crate::voice::refresh_cached_voice_sounds();
        crate::voice_ai::invalidate_hud_badge_cache();
    }
    Ok(res)
}

#[tauri::command]
pub fn config_reveal() -> Result<(), String> {
    let p = config::path().ok_or_else(|| "找不到配置文件夹".to_string())?;
    if p.exists() {
        tauri_plugin_opener::reveal_item_in_dir(&p).map_err(|e| e.to_string())
    } else {
        let dir = p
            .parent()
            .map(|d| d.to_path_buf())
            .ok_or_else(|| "找不到配置文件夹".to_string())?;
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        tauri_plugin_opener::open_path(dir.display().to_string(), None::<&str>)
            .map_err(|e| e.to_string())
    }
}

/// Opens config.json in the app the system uses for .json files (created first if missing,
/// the same way Settings writes it). With no such app: the default text editor (macOS) or
/// Notepad (Windows).
#[tauri::command]
pub fn config_open(app: AppHandle) -> Result<(), String> {
    let p = config::path().ok_or_else(|| "找不到配置文件夹".to_string())?;
    if !p.exists() {
        config::set(Some(&app), Map::new())?;
    }
    let shown = p.display().to_string();
    let r = tauri_plugin_opener::open_path(&shown, None::<&str>).or_else(|e| {
        #[cfg(target_os = "macos")]
        let fallback = std::process::Command::new("open")
            .arg("-t")
            .arg(&p)
            .status();
        #[cfg(windows)]
        let fallback = std::process::Command::new("notepad.exe")
            .arg(&p)
            .spawn()
            .map(|_| ());
        #[cfg(not(any(target_os = "macos", windows)))]
        let fallback: std::io::Result<()> = Err(std::io::Error::other(e.to_string()));
        match fallback {
            #[cfg(target_os = "macos")]
            Ok(s) if !s.success() => Err(format!("打不开配置文件：{e}")),
            Ok(_) => Ok(()),
            Err(_) => Err(format!("打不开配置文件：{e}")),
        }
    });
    logging::info(
        "config",
        if r.is_ok() {
            "config file opened"
        } else {
            "config file open failed"
        },
        serde_json::json!({ "error": r.as_ref().err() }),
    );
    r
}

/// Also notices a permission granted in System Settings: the voice hotkey retries then.
#[tauri::command]
pub async fn permissions_status(app: AppHandle) -> perms::Status {
    let s = tauri::async_runtime::spawn_blocking(perms::status)
        .await
        .unwrap_or_else(|_| perms::status());
    if perms::note_change(&s) {
        let _ = app.emit_to("main", "app://permissions", &s);
        crate::voice::config_changed(&app);
    }
    s
}

#[tauri::command]
pub async fn permission_request(app: AppHandle, kind: String) -> Result<perms::Status, String> {
    let kind_req = kind.clone();
    let s = tauri::async_runtime::spawn_blocking(move || perms::request(&kind_req))
        .await
        .map_err(|e| e.to_string())??;
    if perms::note_change(&s) {
        let _ = app.emit_to("main", "app://permissions", &s);
        crate::voice::config_changed(&app);
    }
    Ok(s)
}

#[tauri::command]
pub async fn permission_open_settings(
    app: AppHandle,
    kind: String,
    register: Option<bool>,
) -> Result<(), String> {
    let reg = register.unwrap_or(true);
    let kind_req = kind.clone();
    tauri::async_runtime::spawn_blocking(move || perms::open_settings_and_register(&kind_req, reg))
        .await
        .map_err(|e| e.to_string())??;

    let s = tauri::async_runtime::spawn_blocking(perms::status)
        .await
        .unwrap_or_else(|_| perms::status());
    if perms::note_change(&s) {
        let _ = app.emit_to("main", "app://permissions", &s);
        crate::voice::config_changed(&app);
    }
    if perms::state_of(&s, &kind) != perms::State::Granted
        && crate::perm_companion::supports_companion(&kind)
    {
        crate::perm_companion::show(&app, &kind);
    }
    Ok(())
}

/// Async: a sync command runs on the main thread, and `/usr/bin/open -R` must not hold it.
#[tauri::command]
pub async fn permission_reveal_app_bundle() -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(perms::reveal_app_bundle)
        .await
        .map_err(|e| e.to_string())?
}

/// Sync on purpose: AppKit drag sessions must start on the main thread, inside the mouse event.
#[tauri::command]
pub fn permission_drag_app_bundle(app: AppHandle) -> Result<bool, String> {
    perms::start_app_bundle_drag(&app)
}

#[tauri::command]
pub async fn reset_mac_permission(app: AppHandle, kind: String) -> Result<perms::Status, String> {
    let app_for_task = app.clone();
    let s = tauri::async_runtime::spawn_blocking(move || {
        perms::reset_mac_permission(&app_for_task, &kind)
    })
    .await
    .map_err(|e| e.to_string())??;
    if perms::note_change(&s) {
        let _ = app.emit_to("main", "app://permissions", &s);
        crate::voice::config_changed(&app);
    }
    Ok(s)
}

#[tauri::command]
pub fn relaunch_app(app: AppHandle) {
    if !crate::updater::try_begin_apply_update() {
        return;
    }
    crate::mark_force_exit();
    crate::prepare_relaunch(&app);

    #[cfg(target_os = "macos")]
    {
        if let Some(bundle) = std::env::current_exe()
            .ok()
            .and_then(|p| crate::updater::macos_current_app_bundle(&p))
        {
            if crate::updater::spawn_macos_relaunch_helper(&bundle).is_ok() {
                crate::updater::exit_app_with_watchdog(
                    &app,
                    std::time::Duration::from_secs(3),
                );
                return;
            }
        }
    }

    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(60));
        app.restart();
    });
}

#[tauri::command]
pub async fn resource_usage(app: AppHandle) -> resources::Usage {
    let a = app.clone();
    tauri::async_runtime::spawn_blocking(move || resources::usage(&a))
        .await
        .unwrap_or_else(|_| resources::usage(&app))
}

/// Empties this app's cache folder and the browser panel's data; returns the bytes freed.
#[tauri::command]
pub async fn clear_caches(app: AppHandle) -> Result<u64, String> {
    let mut freed = 0u64;
    if let Ok(cache) = app.path().app_cache_dir() {
        freed += resources::dir_size(&cache, 50_000);
        if cache.exists() {
            for entry in fs::read_dir(&cache).map_err(|e| e.to_string())?.flatten() {
                let p = entry.path();
                let _ = if p.is_dir() {
                    fs::remove_dir_all(&p)
                } else {
                    fs::remove_file(&p)
                };
            }
        }
    }
    freed += crate::browser::clear_data(&app).await?;
    resources::invalidate_dir_size_cache();
    logging::info(
        "app.cache",
        "caches cleared",
        serde_json::json!({ "bytes": freed }),
    );
    Ok(freed)
}

// ---------------------------------------------------------------------------
// Update checks: the region override and the source race the CLI and daemon share
// ---------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateEnv {
    /// HERDR_POCKET_MIRROR as the app was started with (decideRegion reads it).
    #[serde(skip_serializing_if = "Option::is_none")]
    mirror: Option<String>,
}

#[tauri::command]
pub fn update_env() -> UpdateEnv {
    UpdateEnv {
        mirror: std::env::var("HERDR_POCKET_MIRROR")
            .ok()
            .filter(|v| !v.trim().is_empty()),
    }
}

/// `sources.json` in the state folder (packages/update/src/paths.ts `stateDir`).
fn source_cache_path() -> Option<std::path::PathBuf> {
    if let Some(dir) = std::env::var_os("HERDR_POCKET_STATE").filter(|v| !v.is_empty()) {
        return Some(std::path::PathBuf::from(dir).join("sources.json"));
    }
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(std::path::PathBuf::from)
            .or_else(|| {
                std::env::var_os("USERPROFILE")
                    .map(|h| std::path::PathBuf::from(h).join("AppData").join("Local"))
            })?;
        Some(base.join("herdr-pocket").join("sources.json"))
    }
    #[cfg(not(windows))]
    {
        let home = std::env::var_os("HOME").filter(|v| !v.is_empty())?;
        Some(
            std::path::PathBuf::from(home)
                .join(".local/state/herdr-pocket")
                .join("sources.json"),
        )
    }
}

/// What `update_fetch_sums` may fetch: the latest or tagged release's SHA256SUMS or RELEASE-NOTES.md
/// on github.com, directly or through a mirror prefix (https, or plain http on this machine).
fn is_sums_url(url: &str) -> bool {
    const LATEST_SUFFIXES: [&str; 3] = [
        "/releases/latest/download/SHA256SUMS",
        "/releases/latest/download/RELEASE-NOTES.md",
        "/releases/latest/download/RELEASE-MANIFEST.json",
    ];
    const TAGGED_MARKER: &str = "/releases/download/v";
    const TAGGED_SUFFIXES: [&str; 3] = [
        "/SHA256SUMS",
        "/RELEASE-NOTES.md",
        "/RELEASE-MANIFEST.json",
    ];
    let Ok(u) = url::Url::parse(url) else {
        return false;
    };
    let local = matches!(u.host_str(), Some("localhost" | "127.0.0.1"));
    let scheme_ok = u.scheme() == "https" || (u.scheme() == "http" && local);
    let path_ok = LATEST_SUFFIXES.iter().any(|s| url.ends_with(s))
        || (url.contains(TAGGED_MARKER) && TAGGED_SUFFIXES.iter().any(|s| url.ends_with(s)));
    scheme_ok
        && path_ok
        && url.contains("https://github.com/")
        && u.query().is_none()
        && u.fragment().is_none()
}

/// The release listing, fetched natively: github.com's redirect has no CORS headers,
/// so the webview's fetch() can never read it. Uses the system proxy.
#[tauri::command]
pub async fn update_fetch_sums(url: String, timeout_ms: Option<u64>) -> Result<String, String> {
    if !is_sums_url(&url) {
        return Err("not a release listing URL".into());
    }
    let timeout = std::time::Duration::from_millis(timeout_ms.unwrap_or(8000).clamp(500, 30_000));
    let res = crate::net::client()
        .get(&url)
        .header("Cache-Control", "no-cache")
        .header("Pragma", "no-cache")
        .timeout(timeout)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                format!("no answer within {} ms", timeout.as_millis())
            } else {
                "connection failed".to_string()
            }
        })?;
    if !res.status().is_success() {
        return Err(format!("HTTP {}", res.status().as_u16()));
    }
    let body = res
        .bytes()
        .await
        .map_err(|_| "connection failed".to_string())?;
    if body.len() > 256 * 1024 {
        return Err("listing too large".into());
    }
    Ok(String::from_utf8_lossy(&body).into_owned())
}

#[tauri::command]
pub fn update_source_cache_read() -> Option<Value> {
    let raw = fs::read_to_string(source_cache_path()?).ok()?;
    serde_json::from_str(&raw).ok()
}

/// The race's winner and probes (`SourceCache` in the protocol), for the CLI and daemon too.
#[tauri::command]
pub fn update_source_cache_write(cache: Value) -> Result<(), String> {
    if !cache.is_object() {
        return Err("bad source cache".into());
    }
    let p = source_cache_path().ok_or_else(|| "no state folder".to_string())?;
    if let Some(dir) = p.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let mut data = serde_json::to_vec(&cache).map_err(|e| e.to_string())?;
    data.push(b'\n');
    config::write_atomic(&p, &data).map_err(|e| e.to_string())
}

fn expand_initial_folder(raw: Option<String>) -> Option<std::path::PathBuf> {
    let trimmed = raw.as_deref()?.trim();
    if trimmed.is_empty() {
        return crate::home_dir();
    }
    let expanded = if trimmed == "~" {
        crate::home_dir()?
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        crate::home_dir()?.join(rest)
    } else {
        std::path::PathBuf::from(trimmed)
    };
    if expanded.is_dir() {
        Some(expanded)
    } else {
        expanded
            .parent()
            .filter(|p| p.is_dir())
            .map(|p| p.to_path_buf())
            .or_else(crate::home_dir)
    }
}

fn format_picked_folder(path: &std::path::Path) -> String {
    #[cfg(not(windows))]
    if let Some(home) = crate::home_dir() {
        if path == home {
            return "~".to_string();
        }
        if let Ok(rel) = path.strip_prefix(&home) {
            return format!("~/{}", rel.display());
        }
    }
    path.display().to_string()
}

/// Opens the OS-native folder or file selection dialog cleanly without duplicating platform code.
async fn pick_os_path(
    app: AppHandle,
    initial_dir: Option<String>,
    choose_dirs: bool,
) -> Result<Option<String>, String> {
    let start_dir = expand_initial_folder(initial_dir);

    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let res = (|| -> Result<Option<String>, String> {
                let Some(mtm) = objc2::MainThreadMarker::new() else {
                    return Err("不在主线程上，无法打开选择器".into());
                };
                use objc2_app_kit::NSOpenPanel;
                use objc2_foundation::{NSString, NSURL};

                let panel = NSOpenPanel::openPanel(mtm);
                panel.setCanChooseDirectories(choose_dirs);
                panel.setCanChooseFiles(!choose_dirs);
                panel.setCanCreateDirectories(choose_dirs);
                if let Some(dir) = &start_dir {
                    let s = NSString::from_str(&dir.to_string_lossy());
                    let url = NSURL::fileURLWithPath(&s);
                    panel.setDirectoryURL(Some(&url));
                }
                let resp = panel.runModal();
                if resp != 1 {
                    return Ok(None);
                }
                let picked = panel.URL().and_then(|u| u.path()).map(|ns| {
                    let s = ns.to_string();
                    if choose_dirs {
                        format_picked_folder(std::path::Path::new(&s))
                    } else {
                        s
                    }
                });
                Ok(picked)
            })();
            let _ = tx.send(res);
        })
        .map_err(|e| format!("无法弹出选择框：{e}"))?;

        return tauri::async_runtime::spawn_blocking(move || {
            rx.recv().map_err(|_| "选择框已关闭".to_string())?
        })
        .await
        .map_err(|e| e.to_string())?;
    }

    #[cfg(windows)]
    {
        let _ = app;
        return tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
            use std::ffi::c_void;
            use std::os::windows::ffi::OsStrExt;
            use std::ptr::{null, null_mut};
            use windows_sys::core::{GUID, HRESULT, PCWSTR, PWSTR};
            use windows_sys::Win32::System::Com::{
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
            };
            use windows_sys::Win32::UI::Shell::{
                FileOpenDialog, SHCreateItemFromParsingName, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS,
                SIGDN_FILESYSPATH,
            };

            const IID_IFILEOPENDIALOG: GUID = GUID::from_u128(0xd57c7288_d4ad_4768_be02_9d969532d960);
            const IID_ISHELLITEM: GUID = GUID::from_u128(0x43826d1e_e718_42ee_bc55_a1e261c37bfe);
            const HRESULT_CANCELLED: HRESULT = 0x800704C7u32 as i32;

            unsafe {
                let hr_init = CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32);
                let uninit = hr_init >= 0;
                struct Uninit(bool);
                impl Drop for Uninit {
                    fn drop(&mut self) {
                        if self.0 {
                            unsafe { CoUninitialize() };
                        }
                    }
                }
                let _guard = Uninit(uninit);

                let mut dlg: *mut c_void = null_mut();
                let hr = CoCreateInstance(
                    &FileOpenDialog,
                    null_mut(),
                    CLSCTX_INPROC_SERVER,
                    &IID_IFILEOPENDIALOG,
                    &mut dlg,
                );
                if hr < 0 || dlg.is_null() {
                    return Err(format!("打不开选择框 (0x{hr:08x})"));
                }
                let vtbl = *(dlg as *const *const *const c_void);
                let release: unsafe extern "system" fn(*mut c_void) -> u32 =
                    std::mem::transmute(*vtbl.add(2));
                let show: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT =
                    std::mem::transmute(*vtbl.add(3));
                let set_options: unsafe extern "system" fn(*mut c_void, u32) -> HRESULT =
                    std::mem::transmute(*vtbl.add(9));
                let get_options: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT =
                    std::mem::transmute(*vtbl.add(10));
                let set_folder: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT =
                    std::mem::transmute(*vtbl.add(12));
                let get_result: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HRESULT =
                    std::mem::transmute(*vtbl.add(20));

                let mut opts: u32 = 0;
                if get_options(dlg, &mut opts) >= 0 {
                    let flags = if choose_dirs {
                        opts | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM
                    } else {
                        (opts & !FOS_PICKFOLDERS) | FOS_FORCEFILESYSTEM
                    };
                    let _ = set_options(dlg, flags);
                }

                if let Some(dir) = start_dir {
                    let wide: Vec<u16> = dir
                        .as_os_str()
                        .encode_wide()
                        .chain(std::iter::once(0))
                        .collect();
                    let mut folder_item: *mut c_void = null_mut();
                    if SHCreateItemFromParsingName(
                        wide.as_ptr(),
                        null_mut(),
                        &IID_ISHELLITEM,
                        &mut folder_item,
                    ) >= 0
                        && !folder_item.is_null()
                    {
                        let _ = set_folder(dlg, folder_item);
                        let ivtbl = *(folder_item as *const *const *const c_void);
                        let irel: unsafe extern "system" fn(*mut c_void) -> u32 =
                            std::mem::transmute(*ivtbl.add(2));
                        irel(folder_item);
                    }
                }

                let hr_show = show(dlg, null_mut());
                if hr_show == HRESULT_CANCELLED || hr_show < 0 {
                    release(dlg);
                    return Ok(None);
                }

                let mut item: *mut c_void = null_mut();
                let hr_res = get_result(dlg, &mut item);
                release(dlg);
                if hr_res < 0 || item.is_null() {
                    return Ok(None);
                }

                let ivtbl = *(item as *const *const *const c_void);
                let irel: unsafe extern "system" fn(*mut c_void) -> u32 =
                    std::mem::transmute(*ivtbl.add(2));
                let get_display_name: unsafe extern "system" fn(
                    *mut c_void,
                    i32,
                    *mut PWSTR,
                ) -> HRESULT = std::mem::transmute(*ivtbl.add(5));
                let mut psz: PWSTR = null_mut();
                let hr_name = get_display_name(item, SIGDN_FILESYSPATH, &mut psz);
                irel(item);
                if hr_name < 0 || psz.is_null() {
                    return Ok(None);
                }
                let mut len = 0usize;
                while *psz.add(len) != 0 {
                    len += 1;
                }
                let picked = String::from_utf16_lossy(std::slice::from_raw_parts(psz, len));
                CoTaskMemFree(psz as *const c_void);
                let _ = PCWSTR::default();
                Ok(Some(if choose_dirs {
                    format_picked_folder(std::path::Path::new(&picked))
                } else {
                    picked
                }))
            }
        })
        .await
        .map_err(|e| e.to_string())?;
    }

    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        let _ = app;
        return tauri::async_runtime::spawn_blocking(move || -> Result<Option<String>, String> {
            let start = start_dir
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "/".to_string());
            let mut z_args = vec!["--file-selection"];
            if choose_dirs {
                z_args.push("--directory");
            }
            let filename_arg = format!("{}/", start.trim_end_matches('/'));
            z_args.extend(["--filename", &filename_arg]);
            if let Ok(out) = std::process::Command::new("zenity").args(&z_args).output() {
                if out.status.success() {
                    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !s.is_empty() {
                        return Ok(Some(if choose_dirs {
                            format_picked_folder(std::path::Path::new(&s))
                        } else {
                            s
                        }));
                    }
                }
                return Ok(None);
            }
            let k_flag = if choose_dirs { "--getexistingdirectory" } else { "--getopenfilename" };
            if let Ok(out) = std::process::Command::new("kdialog").args([k_flag, &start]).output() {
                if out.status.success() {
                    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    if !s.is_empty() {
                        return Ok(Some(if choose_dirs {
                            format_picked_folder(std::path::Path::new(&s))
                        } else {
                            s
                        }));
                    }
                }
                return Ok(None);
            }
            Err("当前 Linux 环境未安装 zenity / kdialog".into())
        })
        .await
        .map_err(|e| e.to_string())?;
    }
}

/// Opens the OS-native folder selection dialog (Finder sheet on macOS, Explorer on Windows).
#[tauri::command]
pub async fn pick_folder(
    app: AppHandle,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    pick_os_path(app, initial_dir, true).await
}

/// Opens the OS-native file selection dialog for previewing files in tabs or the built-in browser.
#[tauri::command]
pub async fn pick_file(
    app: AppHandle,
    initial_dir: Option<String>,
) -> Result<Option<String>, String> {
    pick_os_path(app, initial_dir, false).await
}

/// Opens the OS-native multi-file selection dialog returning real OS paths (`DraggedOsItem`)
/// so local-Mac chat attachments attach instantaneously with zero HTTP/P2P copy and zero size cap.
#[tauri::command]
pub async fn pick_files(
    app: AppHandle,
    initial_dir: Option<String>,
    max_files: Option<usize>,
) -> Result<Vec<crate::drag_paths::DraggedOsItem>, String> {
    let limit = max_files.unwrap_or(20).clamp(1, 50);
    let start_dir = expand_initial_folder(initial_dir);

    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let res = (|| -> Result<Vec<crate::drag_paths::DraggedOsItem>, String> {
                let Some(mtm) = objc2::MainThreadMarker::new() else {
                    return Err("不在主线程上，无法打开选择器".into());
                };
                use objc2_app_kit::NSOpenPanel;
                use objc2_foundation::{NSString, NSURL};

                let panel = NSOpenPanel::openPanel(mtm);
                panel.setCanChooseDirectories(false);
                panel.setCanChooseFiles(true);
                panel.setAllowsMultipleSelection(true);
                panel.setCanCreateDirectories(false);
                if let Some(dir) = &start_dir {
                    let s = NSString::from_str(&dir.to_string_lossy());
                    let url = NSURL::fileURLWithPath(&s);
                    panel.setDirectoryURL(Some(&url));
                }
                let resp = panel.runModal();
                if resp != 1 {
                    return Ok(Vec::new());
                }
                let urls = panel.URLs();
                let mut paths = Vec::new();
                for url in urls.iter() {
                    if let Some(ns) = url.path() {
                        paths.push(PathBuf::from(ns.to_string()));
                    }
                }
                let mut items = crate::drag_paths::collect_unique_dragged_items(paths);
                items.truncate(limit);
                Ok(items)
            })();
            let _ = tx.send(res);
        })
        .map_err(|e| format!("无法弹出选择框：{e}"))?;

        return tauri::async_runtime::spawn_blocking(move || {
            rx.recv().map_err(|_| "选择框已关闭".to_string())?
        })
        .await
        .map_err(|e| e.to_string())?;
    }

    #[cfg(windows)]
    {
        let _ = app;
        return tauri::async_runtime::spawn_blocking(
            move || -> Result<Vec<crate::drag_paths::DraggedOsItem>, String> {
                use std::ffi::c_void;
                use std::os::windows::ffi::OsStrExt;
                use std::ptr::{null, null_mut};
                use windows_sys::core::{GUID, HRESULT, PWSTR};
                use windows_sys::Win32::System::Com::{
                    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
                };
                use windows_sys::Win32::UI::Shell::{
                    FileOpenDialog, SHCreateItemFromParsingName, FOS_ALLOWMULTISELECT,
                    FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, SIGDN_FILESYSPATH,
                };

                const IID_IFILEOPENDIALOG: GUID =
                    GUID::from_u128(0xd57c7288_d4ad_4768_be02_9d969532d960);
                const IID_ISHELLITEM: GUID =
                    GUID::from_u128(0x43826d1e_e718_42ee_bc55_a1e261c37bfe);
                const HRESULT_CANCELLED: HRESULT = 0x800704C7u32 as i32;

                unsafe {
                    let hr_init = CoInitializeEx(null(), COINIT_APARTMENTTHREADED as u32);
                    let uninit = hr_init >= 0;
                    struct Uninit(bool);
                    impl Drop for Uninit {
                        fn drop(&mut self) {
                            if self.0 {
                                unsafe { CoUninitialize() };
                            }
                        }
                    }
                    let _guard = Uninit(uninit);

                    let mut dlg: *mut c_void = null_mut();
                    let hr = CoCreateInstance(
                        &FileOpenDialog,
                        null_mut(),
                        CLSCTX_INPROC_SERVER,
                        &IID_IFILEOPENDIALOG,
                        &mut dlg,
                    );
                    if hr < 0 || dlg.is_null() {
                        return Err(format!("打不开选择框 (0x{hr:08x})"));
                    }
                    let vtbl = *(dlg as *const *const *const c_void);
                    let release: unsafe extern "system" fn(*mut c_void) -> u32 =
                        std::mem::transmute(*vtbl.add(2));
                    let show: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT =
                        std::mem::transmute(*vtbl.add(3));
                    let set_options: unsafe extern "system" fn(*mut c_void, u32) -> HRESULT =
                        std::mem::transmute(*vtbl.add(9));
                    let get_options: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT =
                        std::mem::transmute(*vtbl.add(10));
                    let set_folder: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HRESULT =
                        std::mem::transmute(*vtbl.add(12));
                    let get_results: unsafe extern "system" fn(
                        *mut c_void,
                        *mut *mut c_void,
                    ) -> HRESULT = std::mem::transmute(*vtbl.add(27));

                    let mut opts: u32 = 0;
                    if get_options(dlg, &mut opts) >= 0 {
                        let flags =
                            (opts & !FOS_PICKFOLDERS) | FOS_FORCEFILESYSTEM | FOS_ALLOWMULTISELECT;
                        let _ = set_options(dlg, flags);
                    }

                    if let Some(dir) = start_dir {
                        let wide: Vec<u16> = dir
                            .as_os_str()
                            .encode_wide()
                            .chain(std::iter::once(0))
                            .collect();
                        let mut folder_item: *mut c_void = null_mut();
                        if SHCreateItemFromParsingName(
                            wide.as_ptr(),
                            null_mut(),
                            &IID_ISHELLITEM,
                            &mut folder_item,
                        ) >= 0
                            && !folder_item.is_null()
                        {
                            let _ = set_folder(dlg, folder_item);
                            let ivtbl = *(folder_item as *const *const *const c_void);
                            let irel: unsafe extern "system" fn(*mut c_void) -> u32 =
                                std::mem::transmute(*ivtbl.add(2));
                            irel(folder_item);
                        }
                    }

                    let hr_show = show(dlg, null_mut());
                    if hr_show == HRESULT_CANCELLED || hr_show < 0 {
                        release(dlg);
                        return Ok(Vec::new());
                    }

                    let mut arr: *mut c_void = null_mut();
                    let hr_arr = get_results(dlg, &mut arr);
                    release(dlg);
                    if hr_arr < 0 || arr.is_null() {
                        return Ok(Vec::new());
                    }

                    let avtbl = *(arr as *const *const *const c_void);
                    let arel: unsafe extern "system" fn(*mut c_void) -> u32 =
                        std::mem::transmute(*avtbl.add(2));
                    let get_count: unsafe extern "system" fn(*mut c_void, *mut u32) -> HRESULT =
                        std::mem::transmute(*avtbl.add(7));
                    let get_item_at: unsafe extern "system" fn(
                        *mut c_void,
                        u32,
                        *mut *mut c_void,
                    ) -> HRESULT = std::mem::transmute(*avtbl.add(8));

                    let mut count: u32 = 0;
                    let mut paths = Vec::new();
                    if get_count(arr, &mut count) >= 0 {
                        for idx in 0..count.min(limit as u32) {
                            let mut item: *mut c_void = null_mut();
                            if get_item_at(arr, idx, &mut item) >= 0 && !item.is_null() {
                                let ivtbl = *(item as *const *const *const c_void);
                                let irel: unsafe extern "system" fn(*mut c_void) -> u32 =
                                    std::mem::transmute(*ivtbl.add(2));
                                let get_display_name: unsafe extern "system" fn(
                                    *mut c_void,
                                    i32,
                                    *mut PWSTR,
                                ) -> HRESULT = std::mem::transmute(*ivtbl.add(5));
                                let mut psz: PWSTR = null_mut();
                                if get_display_name(item, SIGDN_FILESYSPATH, &mut psz) >= 0
                                    && !psz.is_null()
                                {
                                    let mut len = 0usize;
                                    while *psz.add(len) != 0 {
                                        len += 1;
                                    }
                                    let s = String::from_utf16_lossy(std::slice::from_raw_parts(
                                        psz, len,
                                    ));
                                    CoTaskMemFree(psz as *const c_void);
                                    if !s.is_empty() {
                                        paths.push(PathBuf::from(s));
                                    }
                                }
                                irel(item);
                            }
                        }
                    }
                    arel(arr);
                    let mut items = crate::drag_paths::collect_unique_dragged_items(paths);
                    items.truncate(limit);
                    Ok(items)
                }
            },
        )
        .await
        .map_err(|e| e.to_string())?;
    }

    #[cfg(all(not(target_os = "macos"), not(windows)))]
    {
        let _ = app;
        return tauri::async_runtime::spawn_blocking(
            move || -> Result<Vec<crate::drag_paths::DraggedOsItem>, String> {
                let start = start_dir
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| "/".to_string());
                let filename_arg = format!("{}/", start.trim_end_matches('/'));
                if let Ok(out) = std::process::Command::new("zenity")
                    .args([
                        "--file-selection",
                        "--multiple",
                        "--separator=\n",
                        "--filename",
                        &filename_arg,
                    ])
                    .output()
                {
                    if out.status.success() {
                        let paths = String::from_utf8_lossy(&out.stdout)
                            .lines()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(PathBuf::from)
                            .collect::<Vec<_>>();
                        let mut items = crate::drag_paths::collect_unique_dragged_items(paths);
                        items.truncate(limit);
                        return Ok(items);
                    }
                    return Ok(Vec::new());
                }
                if let Ok(out) = std::process::Command::new("kdialog")
                    .args(["--multiple", "--separate-output", "--getopenfilename", &start])
                    .output()
                {
                    if out.status.success() {
                        let paths = String::from_utf8_lossy(&out.stdout)
                            .lines()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(PathBuf::from)
                            .collect::<Vec<_>>();
                        let mut items = crate::drag_paths::collect_unique_dragged_items(paths);
                        items.truncate(limit);
                        return Ok(items);
                    }
                    return Ok(Vec::new());
                }
                Err("当前 Linux 环境未安装 zenity / kdialog".into())
            },
        )
        .await
        .map_err(|e| e.to_string())?;
    }
}

const LOCAL_ATTACHMENT_KEEP_SECS: u64 = 7 * 24 * 3600;
const MAX_LOCAL_STAGE_BYTES: usize = 512 * 1024 * 1024;

fn local_attachments_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("HERDR_POCKET_STATE").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir).join("attachments");
    }
    #[cfg(windows)]
    {
        if let Some(base) = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| crate::home_dir().map(|h| h.join("AppData").join("Local")))
        {
            return base.join("herdr-pocket").join("attachments");
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = crate::home_dir() {
            return home.join(".local/state/herdr-pocket/attachments");
        }
    }
    std::env::temp_dir().join("herdr-pocket-attachments")
}

fn safe_attachment_ext(raw_name: &str, mime: Option<&str>) -> String {
    let base = raw_name.rsplit(['/', '\\']).next().unwrap_or("");
    if let Some((_, ext)) = base.rsplit_once('.') {
        if !ext.is_empty() && ext.len() <= 10 && ext.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return ext.to_ascii_lowercase();
        }
    }
    match mime.map(|m| m.split(';').next().unwrap_or("").trim().to_ascii_lowercase()).as_deref() {
        Some("image/png") => "png",
        Some("image/jpeg") => "jpg",
        Some("image/webp") => "webp",
        Some("image/gif") => "gif",
        Some("image/svg+xml") => "svg",
        Some("video/mp4") => "mp4",
        Some("video/quicktime") => "mov",
        Some("video/webm") => "webm",
        Some("video/x-matroska") => "mkv",
        Some("audio/mpeg") => "mp3",
        Some("audio/wav") => "wav",
        Some("application/pdf") => "pdf",
        Some("text/markdown") => "md",
        Some("text/plain") => "txt",
        Some("application/json") => "json",
        Some("application/zip") => "zip",
        _ => "bin",
    }
    .to_string()
}

fn safe_staged_filename(raw_name: &str, mime: Option<&str>) -> (String, String) {
    let base = raw_name.rsplit(['/', '\\']).next().unwrap_or("");
    let ext = safe_attachment_ext(base, mime);
    let raw_stem = base
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(base);
    let mut stem = String::with_capacity(raw_stem.len().min(55));
    let mut prev_dash = false;
    for ch in raw_stem.chars() {
        if stem.len() >= 55 {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            stem.push(ch);
            prev_dash = false;
        } else if !prev_dash && !stem.is_empty() {
            stem.push('-');
            prev_dash = true;
        }
    }
    let trimmed = stem.trim_matches(['.', '-']).to_string();
    let final_stem = if trimmed.chars().any(|c| c.is_ascii_alphanumeric()) {
        trimmed
    } else if mime.unwrap_or("").starts_with("image/") {
        "clipboard-image".to_string()
    } else if mime.unwrap_or("").starts_with("video/") {
        "clipboard-video".to_string()
    } else {
        "clipboard-file".to_string()
    };
    (final_stem, ext)
}

fn prune_old_staged_attachments(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let cutoff = std::time::SystemTime::now()
        .checked_sub(std::time::Duration::from_secs(LOCAL_ATTACHMENT_KEEP_SECS));
    let Some(cutoff) = cutoff else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        if let Ok(mtime) = meta.modified() {
            if mtime < cutoff {
                let _ = fs::remove_file(&path);
            }
        }
    }
}

/// Writes an in-memory clipboard/pasted blob directly to a local owner-only attachment directory
/// without touching HTTP, P2P, or relay transports. Returns a real local OS path (`DraggedOsItem`).
pub fn stage_local_attachment_to_dir(
    dir: &Path,
    name: &str,
    mime: Option<&str>,
    data: &[u8],
) -> Result<crate::drag_paths::DraggedOsItem, String> {
    use std::io::Write;
    if data.is_empty() {
        return Err("附件内容为空".into());
    }
    if data.len() > MAX_LOCAL_STAGE_BYTES {
        return Err("粘贴的附件超过 512 MB 上限".into());
    }
    fs::create_dir_all(dir).map_err(|e| format!("无法创建本地附件目录：{e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    prune_old_staged_attachments(dir);

    let (stem, ext) = safe_staged_filename(name, mime);
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    for n in 1u32..=999 {
        let candidate_name = if n == 1 {
            format!("{stem}-{stamp}.{ext}")
        } else {
            format!("{stem}-{stamp}-{n}.{ext}")
        };
        let dest = dir.join(&candidate_name);
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&dest) {
            Ok(mut f) => {
                if let Err(e) = f.write_all(data) {
                    let _ = fs::remove_file(&dest);
                    return Err(format!("写入本地附件失败：{e}"));
                }
                let display_name = name
                    .rsplit(['/', '\\'])
                    .next()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string)
                    .unwrap_or(candidate_name);
                return Ok(crate::drag_paths::DraggedOsItem {
                    path: dest.to_string_lossy().into_owned(),
                    name: display_name,
                    is_dir: false,
                    size: data.len() as u64,
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("创建本地附件失败：{e}")),
        }
    }
    Err("无法生成唯一本地附件文件名".into())
}

/// Stages a pasted/in-memory attachment directly to local disk (zero HTTP, zero P2P, zero relay).
/// Accepts either raw binary IPC body (with `x-file-name` / `x-file-mime` headers) or JSON `{ name, mime, base64 }`.
#[tauri::command]
pub async fn stage_local_attachment(
    request: tauri::ipc::Request<'_>,
) -> Result<crate::drag_paths::DraggedOsItem, String> {
    let header_name = request
        .headers()
        .get("x-file-name")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| decode_uri_segment(s).ok());
    let header_mime = request
        .headers()
        .get("x-file-mime")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);

    let (name, mime, bytes): (String, Option<String>, Vec<u8>) = match request.body() {
        tauri::ipc::InvokeBody::Raw(raw) => (
            header_name.unwrap_or_else(|| "attachment".to_string()),
            header_mime,
            raw.clone(),
        ),
        tauri::ipc::InvokeBody::Json(val) => {
            let obj = val
                .as_object()
                .ok_or_else(|| "附件参数格式不正确".to_string())?;
            let n = obj
                .get("name")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .or(header_name)
                .unwrap_or_else(|| "attachment".to_string());
            let m = obj
                .get("mime")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
                .or(header_mime);
            let b64 = obj
                .get("base64")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "缺少附件数据".to_string())?;
            let decoded = crate::local_term::base64_decode(b64.as_bytes())
                .ok_or_else(|| "附件数据编码无效".to_string())?;
            (n, m, decoded)
        }
    };

    tauri::async_runtime::spawn_blocking(move || {
        let dir = local_attachments_dir();
        stage_local_attachment_to_dir(&dir, &name, mime.as_deref(), &bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

const MAX_LOCAL_IMAGE_READ_BYTES: u64 = 128 * 1024 * 1024;
const MAX_LOCAL_MEDIA_READ_BYTES: u64 = 128 * 1024 * 1024;
const MAX_LOCAL_OFFICE_READ_BYTES: u64 = 32 * 1024 * 1024;
const DEFAULT_LOCAL_READ_BYTES: usize = 512 * 1024;
const MAX_LOCAL_READ_BYTES: usize = 32 * 1024 * 1024;
const SNIFF_LOCAL_BYTES: usize = 8192;
const LOCAL_DIR_MAX_ENTRIES: usize = 500;
const WORKSPACE_SUFFIX_MAX_DEPTH: usize = 8;
const WORKSPACE_SUFFIX_MAX_ENTRIES: usize = 12_000;
const SECONDARY_OUTPUT_PASS_MAX_ENTRIES: usize = 4_000;
const ARTIFACT_SEARCH_MAX_DEPTH: usize = 6;
const ARTIFACT_RECENT_SUBDIR_CAP: usize = 64;
const ARTIFACT_SEARCH_MAX_ENTRIES: usize = 12_000;
const GIT_WORKTREE_ANCESTOR_MAX_DEPTH: usize = 16;
const GIT_SIBLING_WORKTREE_CAP: usize = 64;
const SEARCH_DEFAULT_LIMIT: usize = 50;
const SEARCH_MAX_LIMIT: usize = 200;
const SEARCH_MAX_QUERY_CHARS: usize = 256;
const SEARCH_MAX_FILE_WALK_ENTRIES: usize = 50_000;
const SEARCH_MAX_CONTENT_FILE_BYTES: u64 = 2 * 1024 * 1024;
const SEARCH_MAX_MATCHES_PER_FILE: usize = 50;
const SEARCH_MAX_SNIPPET_CHARS: usize = 240;
const SEARCH_MAX_WALK_DEPTH: usize = 16;
const SEARCH_THREADS_CAP: usize = 8;
const EXACT_FILENAME_SCORE_BASE: u32 = 1_000_000;
const PREFIX_FILENAME_SCORE_BASE: u32 = 500_000;
const SUBSTR_FILENAME_SCORE_BASE: u32 = 250_000;

#[derive(Debug, Clone)]
pub struct ResolvedLocalFile {
    pub canon: std::path::PathBuf,
    pub display_path: String,
    pub size: u64,
    pub mtime: i64,
    pub ext: String,
    pub language: Option<String>,
}

fn ends_with_path_suffix(haystack: &str, suffix: &str) -> bool {
    haystack
        .strip_suffix(suffix)
        .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with('/'))
}

fn is_secondary_output_dir(name: &str) -> bool {
    matches!(name, ".works" | "dist" | "build" | "out")
}

fn is_ignored_workspace_dir(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | ".hg"
            | ".svn"
            | "node_modules"
            | ".pnpm-store"
            | "bower_components"
            | ".venv"
            | "venv"
            | "__pycache__"
            | ".mypy_cache"
            | ".pytest_cache"
            | ".ruff_cache"
            | ".tox"
            | "target"
            | "dist"
            | "build"
            | ".next"
            | ".nuxt"
            | ".svelte-kit"
            | ".turbo"
            | ".parcel-cache"
            | ".cache"
            | "coverage"
            | "out"
            | ".output"
            | "vendor"
            | "Pods"
            | ".gradle"
            | ".idea"
            | "DerivedData"
    )
}

/// True when any path contains a `.agents` segment followed by a `credentials` segment
/// (e.g. `~/.agents/credentials` or `~/.agents/<profile>/credentials`).
fn is_private_agent_credentials_path(path: &std::path::Path) -> bool {
    let mut saw_agents = false;
    for comp in path.components() {
        if let std::path::Component::Normal(s) = comp {
            let low = s.to_string_lossy().to_ascii_lowercase();
            if low == ".agents" {
                saw_agents = true;
            } else if saw_agents && low == "credentials" {
                return true;
            }
        }
    }
    false
}

fn is_path_blocked_by_security(
    canon: &std::path::Path,
    real_cfg: Option<&std::path::Path>,
) -> Result<(), String> {
    for comp in canon.components() {
        if let std::path::Component::Normal(s) = comp {
            if is_private_local_component(&s.to_string_lossy()) {
                return Err("这个文件可能存有密钥，不在这里显示".into());
            }
        }
    }
    if is_private_agent_credentials_path(canon) {
        return Err("这个文件可能存有密钥，不在这里显示".into());
    }
    if let Some(cfg) = real_cfg {
        if canon.starts_with(cfg) {
            return Err("这是 herdr-pocket 自己的设置目录，不在这里显示".into());
        }
    }
    Ok(())
}

/// Zero-subprocess sibling git worktree discovery (<1ms): parses `.git` (file or dir)
/// and `<git-common-dir>/worktrees/*/gitdir` to locate main + sibling worktree roots.
fn discover_sibling_git_worktrees(real_cwd: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut cur = Some(real_cwd);
    let mut git_common_dir: Option<std::path::PathBuf> = None;
    let mut main_root: Option<std::path::PathBuf> = None;

    for _ in 0..GIT_WORKTREE_ANCESTOR_MAX_DEPTH {
        let Some(dir) = cur else { break };
        let dot_git = dir.join(".git");
        if let Ok(meta) = fs::metadata(&dot_git) {
            if meta.is_dir() {
                git_common_dir = fs::canonicalize(&dot_git).ok().or(Some(dot_git));
                main_root = fs::canonicalize(dir).ok().or_else(|| Some(dir.to_path_buf()));
                break;
            }
            if meta.is_file() {
                if let Ok(content) = fs::read_to_string(&dot_git) {
                    if let Some(raw_gd) = content
                        .lines()
                        .find_map(|line| line.trim().strip_prefix("gitdir:"))
                        .map(str::trim)
                    {
                        let gd_path = std::path::PathBuf::from(raw_gd);
                        let wt_git_dir = if gd_path.is_absolute() {
                            gd_path
                        } else {
                            dir.join(gd_path)
                        };
                        let wt_git_canon =
                            fs::canonicalize(&wt_git_dir).unwrap_or(wt_git_dir.clone());
                        let common = fs::read_to_string(wt_git_canon.join("commondir"))
                            .ok()
                            .and_then(|c| {
                                let trimmed = c.trim();
                                if trimmed.is_empty() {
                                    None
                                } else {
                                    let p = std::path::PathBuf::from(trimmed);
                                    let joined = if p.is_absolute() {
                                        p
                                    } else {
                                        wt_git_canon.join(p)
                                    };
                                    Some(fs::canonicalize(&joined).unwrap_or(joined))
                                }
                            })
                            .or_else(|| {
                                let parent = wt_git_canon.parent()?;
                                if parent.file_name().and_then(|s| s.to_str()) == Some("worktrees")
                                {
                                    parent.parent().map(std::path::Path::to_path_buf)
                                } else {
                                    None
                                }
                            });
                        if let Some(cdir) = common {
                            if let Some(parent) = cdir.parent() {
                                main_root = fs::canonicalize(parent).ok();
                            }
                            git_common_dir = Some(cdir);
                        }
                    }
                }
                break;
            }
        }
        cur = dir.parent();
    }

    let mut roots: Vec<std::path::PathBuf> = Vec::new();
    let push_unique = |roots: &mut Vec<std::path::PathBuf>, cand: std::path::PathBuf| {
        if cand != real_cwd && !roots.contains(&cand) && roots.len() < GIT_SIBLING_WORKTREE_CAP {
            roots.push(cand);
        }
    };

    if let Some(main) = main_root {
        push_unique(&mut roots, main);
    }

    if let Some(common_dir) = git_common_dir {
        let worktrees_dir = common_dir.join("worktrees");
        if let Ok(rd) = fs::read_dir(&worktrees_dir) {
            for entry in rd.flatten().take(GIT_SIBLING_WORKTREE_CAP * 2) {
                if roots.len() >= GIT_SIBLING_WORKTREE_CAP {
                    break;
                }
                let gitdir_file = entry.path().join("gitdir");
                let Ok(raw) = fs::read_to_string(&gitdir_file) else {
                    continue;
                };
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let p = std::path::PathBuf::from(trimmed);
                let dot_git_path = if p.is_absolute() {
                    p
                } else {
                    entry.path().join(p)
                };
                let Some(wt_root) = dot_git_path.parent() else {
                    continue;
                };
                if let Ok(canon_wt) = fs::canonicalize(wt_root) {
                    if canon_wt.is_dir() {
                        push_unique(&mut roots, canon_wt);
                    }
                }
            }
        }
    }

    roots
}

fn find_workspace_file_by_suffix(
    real_cwd: &std::path::Path,
    raw_suffix: &str,
    cfg_dir: Option<&std::path::Path>,
    allow_output_dirs: bool,
) -> Option<std::path::PathBuf> {
    use std::collections::VecDeque;

    if raw_suffix.is_empty() || raw_suffix.contains('\0') {
        return None;
    }
    let normalized = raw_suffix.replace('\\', "/");
    let parts: Vec<&str> = normalized
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .collect();
    if parts.is_empty() || parts.iter().any(|s| *s == ".." || is_private_local_component(s)) {
        return None;
    }
    let clean_suffix = parts.join("/");
    let lower_suffix = clean_suffix.to_ascii_lowercase();
    let allow_hidden_dirs = parts[0].starts_with('.') || allow_output_dirs;
    let real_cfg = cfg_dir.map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.to_path_buf()));

    let mut exact_best: Option<(usize, String, std::path::PathBuf)> = None;
    let mut ci_best: Option<(usize, String, std::path::PathBuf)> = None;
    let mut queue: VecDeque<(std::path::PathBuf, usize)> = VecDeque::new();
    queue.push_back((real_cwd.to_path_buf(), 0));

    let max_depth = WORKSPACE_SUFFIX_MAX_DEPTH;
    let mut visited = 0usize;
    let max_entries = if allow_output_dirs {
        SECONDARY_OUTPUT_PASS_MAX_ENTRIES
    } else {
        WORKSPACE_SUFFIX_MAX_ENTRIES
    };

    while let Some((dir, depth)) = queue.pop_front() {
        if visited >= max_entries {
            break;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > max_entries {
                break;
            }
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            if is_private_local_component(&name) {
                continue;
            }
            let Ok(ft) = entry.file_type() else {
                continue;
            };
            let full = entry.path();
            if ft.is_dir() {
                if depth + 1 >= max_depth {
                    continue;
                }
                if is_ignored_workspace_dir(&name)
                    && !(allow_output_dirs && is_secondary_output_dir(&name))
                {
                    continue;
                }
                if !allow_hidden_dirs && name.starts_with('.') {
                    continue;
                }
                if allow_output_dirs && name.starts_with('.') && !is_secondary_output_dir(&name) && !parts[0].starts_with('.') {
                    continue;
                }
                queue.push_back((full, depth + 1));
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let Ok(rel) = full.strip_prefix(real_cwd) else {
                continue;
            };
            let rel_str = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            let rel_lower = rel_str.to_ascii_lowercase();
            let is_exact = ends_with_path_suffix(&rel_str, &clean_suffix);
            let is_ci = is_exact || ends_with_path_suffix(&rel_lower, &lower_suffix);
            if !is_exact && !is_ci {
                continue;
            }
            let Ok(canon) = fs::canonicalize(&full) else {
                continue;
            };
            if !canon.starts_with(real_cwd) {
                continue;
            }
            if is_path_blocked_by_security(&canon, real_cfg.as_deref()).is_err() {
                continue;
            }
            let comp_depth = rel_str.matches('/').count();
            if is_exact {
                let better = match &exact_best {
                    None => true,
                    Some((bd, br, _)) => comp_depth < *bd || (comp_depth == *bd && &rel_str < br),
                };
                if better {
                    exact_best = Some((comp_depth, rel_str, canon));
                }
            } else {
                let better = match &ci_best {
                    None => true,
                    Some((bd, br, _)) => comp_depth < *bd || (comp_depth == *bd && &rel_str < br),
                };
                if better {
                    ci_best = Some((comp_depth, rel_str, canon));
                }
            }
        }
    }

    exact_best.or(ci_best).map(|(_, _, p)| p)
}

/// Bounded depth-6 lookup inside standard local Agent artifact / uploaded-file roots
/// (`~/.local/state/herdr-pocket/files`, `~/.local/state/herdr-pocket/attachments`,
/// `~/.local/state/herdr-core`, `~/.gemini/antigravity*/brain`, `~/.claude`, `~/.codex`),
/// sorting top-level `brain/` UUID subdirectories by `mtime DESC` (top 64 first).
fn find_artifact_file_in_roots(
    raw_target: &std::path::Path,
    roots: &[std::path::PathBuf],
    cfg_dir: Option<&std::path::Path>,
) -> Option<std::path::PathBuf> {
    use std::collections::VecDeque;

    let norm = raw_target.to_string_lossy().replace('\\', "/");
    let segs: Vec<&str> = norm
        .split('/')
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .collect();
    if segs.is_empty() || segs.iter().any(|s| is_private_local_component(s)) {
        return None;
    }
    let mut raw_suffixes: Vec<String> = Vec::new();
    if segs.len() >= 4 {
        raw_suffixes.push(segs[segs.len() - 4..].join("/"));
    }
    if segs.len() >= 3 {
        raw_suffixes.push(segs[segs.len() - 3..].join("/"));
    }
    if segs.len() >= 2 {
        raw_suffixes.push(segs[segs.len() - 2..].join("/"));
    }
    raw_suffixes.push(segs[segs.len() - 1].to_string());

    let suffixes_lower: Vec<String> = raw_suffixes
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();

    let real_cfg = cfg_dir.map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.to_path_buf()));

    // Tier A: O(1) direct join probe across known artifact roots.
    for base in roots {
        let Ok(real_base) = fs::canonicalize(base) else {
            continue;
        };
        for sfx in &raw_suffixes {
            let joined = real_base.join(sfx);
            let Ok(canon) = fs::canonicalize(&joined) else {
                continue;
            };
            if !canon.starts_with(&real_base) {
                continue;
            }
            if is_path_blocked_by_security(&canon, real_cfg.as_deref()).is_err() {
                continue;
            }
            if fs::metadata(&canon).is_ok_and(|m| m.is_file()) {
                return Some(canon);
            }
        }
    }

    // Tier B: Bounded depth-6 BFS, sorting top-level subdirectories by `mtime DESC` (top 64 first)
    // so recent `brain/<uuid>/...` artifacts are found immediately even with hundreds of old sessions.
    let mut best: Option<(usize, u128, std::path::PathBuf)> = None;
    for base in roots {
        let Ok(real_base) = fs::canonicalize(base) else {
            continue;
        };
        let mut queue: VecDeque<(std::path::PathBuf, usize)> = VecDeque::new();
        queue.push_back((real_base.clone(), 0));
        let mut visited = 0usize;
        while let Some((dir, depth)) = queue.pop_front() {
            if visited >= ARTIFACT_SEARCH_MAX_ENTRIES {
                break;
            }
            let Ok(rd) = fs::read_dir(&dir) else {
                continue;
            };
            let mut subdirs_to_rank: Vec<(u128, std::path::PathBuf)> = Vec::new();
            let rank_top_subdirs = depth == 0;
            for entry in rd.flatten() {
                visited += 1;
                if visited > ARTIFACT_SEARCH_MAX_ENTRIES {
                    break;
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if name == ".system_generated"
                    || name == "node_modules"
                    || name == ".git"
                    || is_private_local_component(&name)
                {
                    continue;
                }
                let full = entry.path();
                let Ok(ft) = entry.file_type() else {
                    continue;
                };
                if ft.is_dir() {
                    if depth < ARTIFACT_SEARCH_MAX_DEPTH {
                        if rank_top_subdirs {
                            let dir_mtime = fs::metadata(&full)
                                .ok()
                                .and_then(|m| m.modified().ok())
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_millis())
                                .unwrap_or(0);
                            subdirs_to_rank.push((dir_mtime, full));
                        } else {
                            queue.push_back((full, depth + 1));
                        }
                    }
                    continue;
                }
                if !ft.is_file() {
                    continue;
                }
                let full_lower = full
                    .to_string_lossy()
                    .replace('\\', "/")
                    .to_ascii_lowercase();
                let mut matched_priority: Option<usize> = None;
                for (si, sfx) in suffixes_lower.iter().enumerate() {
                    if ends_with_path_suffix(&full_lower, sfx) {
                        matched_priority = Some(si);
                        break;
                    }
                }
                let Some(prio) = matched_priority else {
                    continue;
                };
                let Ok(canon) = fs::canonicalize(&full) else {
                    continue;
                };
                if !canon.starts_with(&real_base) {
                    continue;
                }
                if is_path_blocked_by_security(&canon, real_cfg.as_deref()).is_err() {
                    continue;
                }
                let mtime_ms = fs::metadata(&canon)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                let better = match &best {
                    None => true,
                    Some((bp, bm, _)) => prio < *bp || (prio == *bp && mtime_ms > *bm),
                };
                if better {
                    best = Some((prio, mtime_ms, canon));
                }
            }
            if rank_top_subdirs && !subdirs_to_rank.is_empty() {
                subdirs_to_rank.sort_by(|a, b| b.0.cmp(&a.0));
                for (_, sub) in subdirs_to_rank.into_iter().take(ARTIFACT_RECENT_SUBDIR_CAP) {
                    queue.push_back((sub, 1));
                }
            }
        }
    }

    best.map(|(_, _, p)| p)
}

fn find_artifact_file_by_suffix(
    raw_target: &std::path::Path,
    cfg_dir: Option<&std::path::Path>,
) -> Option<std::path::PathBuf> {
    let home = crate::home_dir()?;
    let roots = [
        home.join(".local/state/herdr-pocket/files"),
        home.join(".local/state/herdr-pocket/attachments"),
        home.join(".local/state/herdr-core/default/files"),
        home.join(".local/state/herdr-core"),
        home.join(".gemini/antigravity-cli/brain"),
        home.join(".gemini/antigravity/brain"),
        home.join(".claude"),
        home.join(".codex"),
    ];
    find_artifact_file_in_roots(raw_target, &roots, cfg_dir)
}

fn build_trailing_suffix_cascade(
    raw_target: &std::path::Path,
    cwd_expanded: Option<&std::path::Path>,
    real_cwd: Option<&std::path::Path>,
) -> Vec<String> {
    let mut suffixes: Vec<String> = Vec::new();
    let mut push_unique = |s: String| {
        let trimmed = s.trim_matches('/').to_string();
        if !trimmed.is_empty() && !suffixes.contains(&trimmed) {
            suffixes.push(trimmed);
        }
    };

    if !raw_target.is_absolute() {
        push_unique(raw_target.to_string_lossy().replace('\\', "/"));
    } else {
        if let Some(base) = cwd_expanded {
            if let Ok(rel) = raw_target.strip_prefix(base) {
                push_unique(rel.to_string_lossy().replace('\\', "/"));
            }
        }
        if let Some(rcwd) = real_cwd {
            if let Ok(rel) = raw_target.strip_prefix(rcwd) {
                push_unique(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }

    let norm = raw_target.to_string_lossy().replace('\\', "/");
    let segs: Vec<&str> = norm
        .split('/')
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .collect();
    if segs.len() >= 3 {
        push_unique(segs[segs.len() - 3..].join("/"));
    }
    if segs.len() >= 2 {
        push_unique(segs[segs.len() - 2..].join("/"));
    }
    if let Some(last) = segs.last() {
        push_unique((*last).to_string());
    }
    suffixes
}

fn join_candidate_path(
    target: &std::path::Path,
    cwd_expanded: Option<&std::path::Path>,
) -> std::path::PathBuf {
    if target.is_absolute() {
        target.to_path_buf()
    } else if let Some(base) = cwd_expanded {
        base.join(target)
    } else if let Some(home) = crate::home_dir() {
        home.join(target)
    } else {
        target.to_path_buf()
    }
}

const LOCAL_RESOLVE_CACHE_MAX_ENTRIES: usize = 1024;
const LOCAL_RESOLVE_MISS_TTL: std::time::Duration = std::time::Duration::from_secs(5);

enum LocalBfsCacheEntry {
    Hit(PathBuf),
    Miss {
        recorded_at: std::time::Instant,
        cwd_mtime_ns: Option<u128>,
    },
}

struct LocalBfsCache {
    order: VecDeque<String>,
    entries: HashMap<String, LocalBfsCacheEntry>,
}

impl LocalBfsCache {
    fn new() -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
        }
    }

    fn insert(&mut self, key: String, entry: LocalBfsCacheEntry) {
        if self.entries.contains_key(&key) {
            self.order.retain(|k| k != &key);
        } else {
            while self.entries.len() >= LOCAL_RESOLVE_CACHE_MAX_ENTRIES {
                if let Some(oldest) = self.order.pop_front() {
                    self.entries.remove(&oldest);
                } else {
                    break;
                }
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, entry);
    }
}

type LocalResolveInflightCell =
    std::sync::Arc<(Mutex<Option<Option<PathBuf>>>, std::sync::Condvar)>;

static LOCAL_BFS_RESOLVE_CACHE: OnceLock<Mutex<LocalBfsCache>> = OnceLock::new();
static LOCAL_BFS_RESOLVE_INFLIGHT: OnceLock<Mutex<HashMap<String, LocalResolveInflightCell>>> =
    OnceLock::new();

fn local_bfs_cache() -> &'static Mutex<LocalBfsCache> {
    LOCAL_BFS_RESOLVE_CACHE.get_or_init(|| Mutex::new(LocalBfsCache::new()))
}

fn local_bfs_inflight() -> &'static Mutex<HashMap<String, LocalResolveInflightCell>> {
    LOCAL_BFS_RESOLVE_INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn dir_mtime_nanos(path: Option<&Path>) -> Option<u128> {
    let p = path?;
    fs::metadata(p)
        .ok()?
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_nanos())
}

struct LocalResolveInflightGuard {
    key: String,
    cell: LocalResolveInflightCell,
    completed: bool,
}

impl LocalResolveInflightGuard {
    fn finish(mut self, result: Option<PathBuf>) {
        self.completed = true;
        if let Ok(mut map) = local_bfs_inflight().lock() {
            map.remove(&self.key);
        }
        if let Ok(mut slot) = self.cell.0.lock() {
            *slot = Some(result);
            self.cell.1.notify_all();
        }
    }
}

impl Drop for LocalResolveInflightGuard {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        if let Ok(mut map) = local_bfs_inflight().lock() {
            map.remove(&self.key);
        }
        if let Ok(mut slot) = self.cell.0.lock() {
            if slot.is_none() {
                *slot = Some(None);
                self.cell.1.notify_all();
            }
        }
    }
}

fn resolve_safe_local_target_inner(
    cwd: Option<&str>,
    path: &str,
    cfg_dir: Option<&std::path::Path>,
) -> Result<(std::path::PathBuf, Option<std::path::PathBuf>, fs::Metadata), String> {
    let cwd_expanded = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(expand_home_path)
        .transpose()?;
    let real_cfg = cfg_dir.map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.to_path_buf()));

    // 1. Try literal file:// + ~ expansion first so disk filenames containing literal `#`, `?`, or `%20` match directly.
    let literal_hit = expand_home_path_literal(path)
        .ok()
        .and_then(|lit_target| fs::canonicalize(join_candidate_path(&lit_target, cwd_expanded.as_deref())).ok());

    let raw_target = expand_home_path(path)?;
    let candidate = join_candidate_path(&raw_target, cwd_expanded.as_deref());

    let canon = if let Some(c) = literal_hit {
        c
    } else if let Ok(c) = fs::canonicalize(&candidate) {
        c
    } else {
        // 2. Fallback for pre-stripped percent-encoded file paths (e.g. `/Users/.../%E5%BC%B9...mp4`)
        // while still checking literal `%` filenames first above.
        let decoded_alt_target = if path.contains('%') {
            let decoded_str = decode_file_uri_percent(path);
            if decoded_str != path {
                expand_home_path(&decoded_str).ok()
            } else {
                None
            }
        } else {
            None
        };
        let decoded_hit = decoded_alt_target.as_ref().and_then(|alt_target| {
            fs::canonicalize(join_candidate_path(alt_target, cwd_expanded.as_deref())).ok()
        });

        if let Some(c) = decoded_hit {
            c
        } else {
            let real_cwd = cwd_expanded
                .as_deref()
                .and_then(|base| fs::canonicalize(base).ok());
            let cur_cwd_mtime = dir_mtime_nanos(real_cwd.as_deref());
            let cache_key = format!(
                "{}\0{}\0{}",
                real_cwd
                    .as_deref()
                    .map(|p| p.to_string_lossy())
                    .unwrap_or_default(),
                path,
                real_cfg
                    .as_deref()
                    .map(|p| p.to_string_lossy())
                    .unwrap_or_default()
            );

            // Consult bounded positive + negative BFS cache before triggering expensive multi-worktree scans.
            let cached_outcome: Option<Option<PathBuf>> = {
                if let Ok(cache) = local_bfs_cache().lock() {
                    match cache.entries.get(&cache_key) {
                        Some(LocalBfsCacheEntry::Hit(cached_path)) => {
                            if fs::metadata(cached_path).is_ok_and(|m| m.is_file())
                                && is_path_blocked_by_security(cached_path, real_cfg.as_deref()).is_ok()
                            {
                                Some(Some(cached_path.clone()))
                            } else {
                                None
                            }
                        }
                        Some(LocalBfsCacheEntry::Miss {
                            recorded_at,
                            cwd_mtime_ns,
                        }) => {
                            if recorded_at.elapsed() < LOCAL_RESOLVE_MISS_TTL
                                && *cwd_mtime_ns == cur_cwd_mtime
                            {
                                Some(None)
                            } else {
                                None
                            }
                        }
                        None => None,
                    }
                } else {
                    None
                }
            };

            let resolved_via_bfs = if let Some(cached) = cached_outcome {
                cached
            } else {
                // Single-flight deduplication so concurrent image/video loads for the same
                // unresolved path share one BFS instead of saturating the blocking thread pool.
                enum FlightRole {
                    Leader(LocalResolveInflightGuard),
                    Follower(LocalResolveInflightCell),
                }
                let role = {
                    let mut map = local_bfs_inflight()
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(existing) = map.get(&cache_key) {
                        FlightRole::Follower(std::sync::Arc::clone(existing))
                    } else {
                        let cell = std::sync::Arc::new((
                            Mutex::new(None),
                            std::sync::Condvar::new(),
                        ));
                        map.insert(cache_key.clone(), std::sync::Arc::clone(&cell));
                        FlightRole::Leader(LocalResolveInflightGuard {
                            key: cache_key.clone(),
                            cell,
                            completed: false,
                        })
                    }
                };

                match role {
                    FlightRole::Follower(cell) => {
                        let mut guard = cell.0.lock().unwrap_or_else(|e| e.into_inner());
                        while guard.is_none() {
                            guard = cell.1.wait(guard).unwrap_or_else(|e| e.into_inner());
                        }
                        guard.clone().flatten()
                    }
                    FlightRole::Leader(flight_guard) => {
                        let mut suffixes = build_trailing_suffix_cascade(
                            decoded_alt_target.as_deref().unwrap_or(&raw_target),
                            cwd_expanded.as_deref(),
                            real_cwd.as_deref(),
                        );
                        if decoded_alt_target.is_some() {
                            for sfx in build_trailing_suffix_cascade(
                                &raw_target,
                                cwd_expanded.as_deref(),
                                real_cwd.as_deref(),
                            ) {
                                if !suffixes.contains(&sfx) {
                                    suffixes.push(sfx);
                                }
                            }
                        }
                        let sibling_worktrees = real_cwd
                            .as_deref()
                            .map(discover_sibling_git_worktrees)
                            .unwrap_or_default();

                        let mut found: Option<std::path::PathBuf> = None;

                        // 3A. O(1) direct join of trailing suffixes in cwd and sibling git worktrees.
                        if found.is_none() {
                            let mut search_roots: Vec<&std::path::Path> = Vec::new();
                            if let Some(ref rcwd) = real_cwd {
                                search_roots.push(rcwd.as_path());
                            }
                            for wt in &sibling_worktrees {
                                search_roots.push(wt.as_path());
                            }
                            'direct: for root_dir in &search_roots {
                                for sfx in &suffixes {
                                    if sfx.split('/').any(|seg| seg == ".." || is_private_local_component(seg)) {
                                        continue;
                                    }
                                    let probe = root_dir.join(sfx);
                                    if let Ok(c) = fs::canonicalize(&probe) {
                                        if c.starts_with(root_dir)
                                            && is_path_blocked_by_security(&c, real_cfg.as_deref()).is_ok()
                                            && fs::metadata(&c).is_ok_and(|m| m.is_file())
                                        {
                                            found = Some(c);
                                            break 'direct;
                                        }
                                    }
                                }
                            }
                        }

                        // 3B. Fast primary BFS in cwd across suffix cascade (skipping heavy ignored dirs).
                        if found.is_none() {
                            if let Some(ref rcwd) = real_cwd {
                                for sfx in &suffixes {
                                    if let Some(hit) = find_workspace_file_by_suffix(rcwd, sfx, cfg_dir, false) {
                                        found = Some(hit);
                                        break;
                                    }
                                }
                            }
                        }

                        // 3C. Fast primary BFS in sibling git worktrees across suffix cascade.
                        if found.is_none() {
                            'wt_primary: for wt in &sibling_worktrees {
                                for sfx in &suffixes {
                                    if let Some(hit) = find_workspace_file_by_suffix(wt, sfx, cfg_dir, false) {
                                        found = Some(hit);
                                        break 'wt_primary;
                                    }
                                }
                            }
                        }

                        // 3D. Artifact / brain/ search (depth-6, mtime DESC top 64 subdirs first).
                        if found.is_none() {
                            found = find_artifact_file_by_suffix(&raw_target, cfg_dir);
                        }

                        // 3E. Bounded secondary pass allowing `.works`, `dist`, `build`, `out` inside cwd and sibling worktrees.
                        if found.is_none() {
                            let mut secondary_roots: Vec<&std::path::Path> = Vec::new();
                            if let Some(ref rcwd) = real_cwd {
                                secondary_roots.push(rcwd.as_path());
                            }
                            for wt in &sibling_worktrees {
                                secondary_roots.push(wt.as_path());
                            }
                            'secondary: for root_dir in secondary_roots {
                                for sfx in &suffixes {
                                    if let Some(hit) = find_workspace_file_by_suffix(root_dir, sfx, cfg_dir, true)
                                    {
                                        found = Some(hit);
                                        break 'secondary;
                                    }
                                }
                            }
                        }

                        if let Ok(mut cache) = local_bfs_cache().lock() {
                            match &found {
                                Some(hit) => {
                                    cache.insert(cache_key.clone(), LocalBfsCacheEntry::Hit(hit.clone()));
                                }
                                None => {
                                    cache.insert(
                                        cache_key.clone(),
                                        LocalBfsCacheEntry::Miss {
                                            recorded_at: std::time::Instant::now(),
                                            cwd_mtime_ns: cur_cwd_mtime,
                                        },
                                    );
                                }
                            }
                        }
                        flight_guard.finish(found.clone());
                        found
                    }
                }
            };

            resolved_via_bfs.ok_or_else(|| "没有这个文件或目录".to_string())?
        }
    };

    is_path_blocked_by_security(&canon, real_cfg.as_deref())?;

    let meta = fs::metadata(&canon).map_err(|e| format!("无法读取文件信息：{e}"))?;
    Ok((canon, cwd_expanded, meta))
}

fn resolve_safe_local_reveal_target_with_cfg_dir(
    cwd: Option<&str>,
    path: &str,
    cfg_dir: Option<&std::path::Path>,
) -> Result<std::path::PathBuf, String> {
    let (canon, _, meta) = resolve_safe_local_target_inner(cwd, path, cfg_dir)?;
    if !meta.is_file() && !meta.is_dir() {
        return Err("这不是普通文件或目录".into());
    }
    Ok(canon)
}

pub fn resolve_safe_local_reveal_target(
    cwd: Option<&str>,
    path: &str,
) -> Result<std::path::PathBuf, String> {
    let cfg_dir = crate::hostd_config_dir();
    resolve_safe_local_reveal_target_with_cfg_dir(cwd, path, cfg_dir.as_deref())
}

pub fn resolve_safe_local_file(
    cwd: Option<&str>,
    path: &str,
) -> Result<ResolvedLocalFile, String> {
    let cfg_dir = crate::hostd_config_dir();
    let (canon, cwd_expanded, meta) =
        resolve_safe_local_target_inner(cwd, path, cfg_dir.as_deref())?;
    if meta.is_dir() {
        return Err("这是一个目录，无法当文件打开".into());
    }
    if !meta.is_file() {
        return Err("这不是普通文件".into());
    }

    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let name = canon
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = canon
        .extension()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let language = local_language(&name, &ext).map(ToString::to_string);

    let display_path = cwd_expanded
        .as_deref()
        .and_then(|base| fs::canonicalize(base).ok())
        .and_then(|real_cwd| {
            canon.strip_prefix(&real_cwd).ok().map(|rel| {
                rel.components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/")
            })
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| canon.to_string_lossy().into_owned());

    Ok(ResolvedLocalFile {
        canon,
        display_path,
        size,
        mtime,
        ext,
        language,
    })
}

pub(crate) fn local_stream_mime(ext: &str) -> &'static str {
    if ext == "svg" {
        return "image/svg+xml";
    }
    if let Some(m) = local_image_mime(ext) {
        return m;
    }
    if let Some((m, _)) = local_media_mime(ext) {
        return m;
    }
    if let Some((m, _)) = local_office_mime(ext) {
        return m;
    }
    match ext {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" | "cjs" => "text/javascript; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "csv" => "text/csv; charset=utf-8",
        "tsv" => "text/tab-separated-values; charset=utf-8",
        "psv" | "txt" | "log" | "md" | "markdown" | "mdx" | "ts" | "tsx" | "jsx" | "rs" | "py" | "toml" | "yaml" | "yml" | "sh" => "text/plain; charset=utf-8",
        "json" | "jsonl" | "ndjson" | "map" => "application/json; charset=utf-8",
        _ => "application/octet-stream",
    }
}

struct CapPreviewRegistry {
    order: VecDeque<String>,
    entries: HashMap<String, (PathBuf, PathBuf)>,
}

static CAP_PREVIEWS: OnceLock<Mutex<CapPreviewRegistry>> = OnceLock::new();
static CAP_SEQ: AtomicU64 = AtomicU64::new(1);

fn cap_registry() -> &'static Mutex<CapPreviewRegistry> {
    CAP_PREVIEWS.get_or_init(|| {
        Mutex::new(CapPreviewRegistry {
            order: VecDeque::new(),
            entries: HashMap::new(),
        })
    })
}

fn next_cap_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let seq = CAP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let r1 = RandomState::new().build_hasher().finish();
    let r2 = RandomState::new().build_hasher().finish();
    let mut hasher = Sha256::new();
    hasher.update(seq.to_le_bytes());
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(r1.to_le_bytes());
    hasher.update(r2.to_le_bytes());
    let digest = hasher.finalize();
    digest[..16].iter().map(|b| format!("{b:02x}")).collect()
}

fn encode_uri_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn decode_uri_segment(seg: &str) -> Result<String, u16> {
    let bytes = seg.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(400);
            }
            let hi = (bytes[i + 1] as char).to_digit(16).ok_or(400u16)?;
            let lo = (bytes[i + 2] as char).to_digit(16).ok_or(400u16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| 400)
}

fn build_resolved_local_file(canon: PathBuf) -> Result<ResolvedLocalFile, u16> {
    let meta = fs::metadata(&canon).map_err(|_| 404u16)?;
    if !meta.is_file() {
        return Err(404);
    }
    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let name = canon
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = canon
        .extension()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let language = local_language(&name, &ext).map(ToString::to_string);
    let display_path = canon.to_string_lossy().into_owned();
    Ok(ResolvedLocalFile {
        canon,
        display_path,
        size,
        mtime,
        ext,
        language,
    })
}

pub(crate) fn resolve_cap_preview_file(token: &str, rel_path: &str) -> Result<ResolvedLocalFile, u16> {
    if token.is_empty() || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(404);
    }
    let (root_dir, default_file) = {
        let guard = cap_registry().lock().map_err(|_| 500u16)?;
        guard.entries.get(token).cloned().ok_or(404u16)?
    };
    let trimmed = rel_path.trim_matches('/');
    let target = if trimmed.is_empty() {
        default_file
    } else {
        let mut joined = root_dir.clone();
        for seg in trimmed.split('/') {
            if seg.is_empty() {
                continue;
            }
            let decoded = decode_uri_segment(seg)?;
            if decoded.contains('\0') || decoded.contains('\\') || decoded.contains('/') {
                return Err(403);
            }
            if decoded == "." || decoded == ".." {
                return Err(403);
            }
            if is_private_local_component(&decoded) {
                return Err(403);
            }
            joined.push(decoded);
        }
        joined
    };
    let canon = fs::canonicalize(&target).map_err(|_| 404u16)?;
    if !canon.starts_with(&root_dir) {
        return Err(403);
    }
    for comp in canon.components() {
        if let Component::Normal(part) = comp {
            if is_private_local_component(&part.to_string_lossy()) {
                return Err(403);
            }
        }
    }
    if let Some(cfg_dir) = crate::hostd_config_dir() {
        if let Ok(cfg_canon) = fs::canonicalize(&cfg_dir) {
            if canon.starts_with(&cfg_canon) {
                return Err(403);
            }
        }
    }
    let _ = Path::new(&canon);
    build_resolved_local_file(canon)
}

pub fn issue_local_preview_url(cwd: Option<&str>, path: &str) -> Result<String, String> {
    preview_url_for_file(resolve_safe_local_file(cwd, path)?)
}

fn preview_url_for_file(resolved: ResolvedLocalFile) -> Result<String, String> {
    // A navigation has no Range header. Never materialize a large document in a
    // custom-scheme response or expose the media server's shared staging token.
    if resolved.size > crate::MAX_UNRANGED_LOCAL_GET_BYTES {
        return crate::local_media::register_document_url(resolved.canon);
    }
    let parent = resolved
        .canon
        .parent()
        .ok_or_else(|| "无法定位文件所在目录".to_string())?;
    let root_dir = fs::canonicalize(parent).map_err(|e| format!("无法访问文件目录：{e}"))?;
    let file_name = resolved
        .canon
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "文件名无效".to_string())?;
    let token = {
        let mut guard = cap_registry().lock().map_err(|_| "注册表锁定失败".to_string())?;
        if let Some((existing, _)) = guard
            .entries
            .iter()
            .find(|(_, (r, c))| r == &root_dir && c == &resolved.canon)
        {
            existing.clone()
        } else {
            let tok = next_cap_token();
            if guard.order.len() >= 512 {
                if let Some(old) = guard.order.pop_front() {
                    guard.entries.remove(&old);
                }
            }
            guard.order.push_back(tok.clone());
            guard
                .entries
                .insert(tok.clone(), (root_dir, resolved.canon));
            tok
        }
    };
    let origin = if cfg!(target_os = "windows") {
        "http://pocket-local.localhost"
    } else {
        "pocket-local://localhost"
    };
    Ok(format!("{origin}/cap/{token}/{}", encode_uri_segment(&file_name)))
}

#[tauri::command]
pub async fn register_local_preview_token(
    cwd: Option<String>,
    path: String,
    include_size: Option<bool>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let resolved = resolve_safe_local_file(cwd.as_deref(), &path)?;
        let size = resolved.size;
        let url = preview_url_for_file(resolved)?;
        // Existing callers expect the URL string. File viewers can also request
        // the size already available from resolution without a second IPC read.
        Ok(if include_size == Some(true) {
            serde_json::json!({ "url": url, "size": size })
        } else {
            Value::String(url)
        })
    })
    .await
    .map_err(|e| format!("注册本地预览地址失败：{e}"))?
}

const MEM_HTML_CAP_MAX: usize = 32;
const MEM_HTML_MAX_BYTES: usize = 32 * 1024 * 1024;
/// Aggregate byte budget across all retained in-memory HTML previews so repeated large previews
/// cannot grow unboundedly toward `32 * 32 MiB = 1 GiB`.
pub const MEM_HTML_TOTAL_MAX_BYTES: usize = 64 * 1024 * 1024;
/// Tighter aggregate byte ceiling applied during hard memory pressure (always keeps newest entry).
pub const MEM_HTML_PRESSURE_MAX_BYTES: usize = 16 * 1024 * 1024;

struct MemHtmlPreviewRegistry {
    order: VecDeque<String>,
    entries: HashMap<String, (String, std::sync::Arc<Vec<u8>>)>,
    total_bytes: usize,
}

impl MemHtmlPreviewRegistry {
    fn touch_lru(&mut self, token: &str) {
        if let Some(pos) = self.order.iter().position(|t| t == token) {
            self.order.remove(pos);
            self.order.push_back(token.to_string());
        }
    }

    fn evict_oldest(&mut self) -> Option<usize> {
        let old = self.order.pop_front()?;
        let removed_bytes = self
            .entries
            .remove(&old)
            .map(|(_, bytes)| bytes.len())
            .unwrap_or(0);
        self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
        Some(removed_bytes)
    }

    fn evict_to_budget(&mut self, incoming_bytes: usize, max_entries: usize, max_total_bytes: usize) {
        while !self.order.is_empty()
            && (self.order.len() >= max_entries
                || self.total_bytes.saturating_add(incoming_bytes) > max_total_bytes)
        {
            if self.evict_oldest().is_none() {
                break;
            }
        }
    }
}

static MEM_HTML_PREVIEWS: OnceLock<Mutex<MemHtmlPreviewRegistry>> = OnceLock::new();

fn mem_html_registry() -> &'static Mutex<MemHtmlPreviewRegistry> {
    MEM_HTML_PREVIEWS.get_or_init(|| {
        Mutex::new(MemHtmlPreviewRegistry {
            order: VecDeque::new(),
            entries: HashMap::new(),
            total_bytes: 0,
        })
    })
}

pub fn issue_mem_html_preview_url(file_name: &str, html: &str) -> Result<String, String> {
    let raw_bytes = html.as_bytes();
    if raw_bytes.len() > MEM_HTML_MAX_BYTES {
        return Err("HTML 预览内容超过 32 MB 上限".into());
    }
    // Strip ASCII/Unicode control characters (including \r, \n, \t, \0) from file/title names
    // so multiline HTML <title> values never inject illegal control bytes into capability URLs.
    let cleaned_name: String = file_name
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned_name.trim().replace('\\', "/");
    let raw_base = Path::new(&trimmed)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let collapsed = raw_base.split_whitespace().collect::<Vec<_>>().join(" ");
    let base_name = if !collapsed.is_empty() && collapsed != "." && collapsed != ".." {
        collapsed
    } else {
        "preview.html".to_string()
    };
    let token = {
        let mut guard = mem_html_registry()
            .lock()
            .map_err(|_| "内存预览注册表锁定失败".to_string())?;
        // Check dedup against borrowed `raw_bytes` BEFORE allocating a copy.
        let existing_token = guard
            .entries
            .iter()
            .find(|(_, (n, b))| n == &base_name && b.as_slice() == raw_bytes)
            .map(|(k, _)| k.clone());
        if let Some(existing) = existing_token {
            guard.touch_lru(&existing);
            existing
        } else {
            let tok = format!("mem-{}", next_cap_token());
            guard.evict_to_budget(raw_bytes.len(), MEM_HTML_CAP_MAX, MEM_HTML_TOTAL_MAX_BYTES);
            let bytes = std::sync::Arc::new(raw_bytes.to_vec());
            let len = bytes.len();
            guard.order.push_back(tok.clone());
            guard.entries.insert(tok.clone(), (base_name.clone(), bytes));
            guard.total_bytes = guard.total_bytes.saturating_add(len);
            tok
        }
    };
    let origin = if cfg!(target_os = "windows") {
        "http://pocket-local.localhost"
    } else {
        "pocket-local://localhost"
    };
    Ok(format!("{origin}/cap/{token}/{}", encode_uri_segment(&base_name)))
}

/// Returns the shared payload bytes without cloning on lookup (callers only clone when building
/// a GET body; HEAD requests inspect `len()` with zero heap copy).
pub(crate) fn get_mem_html_preview(token: &str, rel_path: &str) -> Option<std::sync::Arc<Vec<u8>>> {
    let hex = token.strip_prefix("mem-")?;
    if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let guard = mem_html_registry().lock().ok()?;
    let (stored_name, bytes) = guard.entries.get(token)?;
    let trimmed = rel_path.trim_matches('/');
    if !trimmed.is_empty() {
        let decoded = decode_uri_segment(trimmed).ok()?;
        if &decoded != stored_name {
            return None;
        }
    }
    Some(std::sync::Arc::clone(bytes))
}

/// Trims older in-memory HTML previews under memory pressure down to `max_bytes`, preserving at
/// least the most recently opened preview so an active tab never 404s. Returns bytes reclaimed.
pub fn trim_mem_html_previews(max_bytes: usize) -> usize {
    let Ok(mut guard) = mem_html_registry().lock() else {
        return 0;
    };
    let mut reclaimed = 0usize;
    while guard.order.len() > 1 && guard.total_bytes > max_bytes {
        match guard.evict_oldest() {
            Some(bytes) => reclaimed = reclaimed.saturating_add(bytes),
            None => break,
        }
    }
    reclaimed
}

/// Snapshot of `(entry_count, total_bytes)` for tests and diagnostics.
pub fn mem_html_preview_stats() -> (usize, usize) {
    mem_html_registry()
        .lock()
        .map(|g| (g.entries.len(), g.total_bytes))
        .unwrap_or((0, 0))
}

#[tauri::command]
pub async fn register_mem_html_preview(file_name: String, html: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || issue_mem_html_preview_url(&file_name, &html))
        .await
        .map_err(|e| format!("注册内存预览地址失败：{e}"))?
}

#[tauri::command]
pub async fn register_local_media_url(
    cwd: Option<String>,
    path: String,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::local_media::register_local_file_url(cwd.as_deref(), &path)
    })
    .await
    .map_err(|e| format!("注册本地媒体流地址失败：{e}"))?
}

#[tauri::command]
pub fn local_media_stage_endpoint() -> Result<String, String> {
    crate::local_media::stage_endpoint_url()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HrpSkillTargetItem {
    pub harness: String,
    pub path: String,
    pub installed: bool,
    pub up_to_date: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HrpIndexedPluginItem {
    pub id: String,
    pub cli_name: String,
    pub prefix: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HrpCliStatus {
    pub installed: bool,
    pub hrp_path: Option<String>,
    pub legacy_path: Option<String>,
    pub on_path: bool,
    pub version: Option<String>,
    pub skill_installed_count: usize,
    pub skill_targets: Vec<HrpSkillTargetItem>,
    pub indexed_plugins: Vec<HrpIndexedPluginItem>,
}

fn locate_hrp_binary() -> (Option<PathBuf>, Option<PathBuf>, bool) {
    let path_hrp = crate::find_program_path("hrp");
    let path_legacy = crate::find_program_path("herdr-pocket");
    let on_path = path_hrp.is_some();

    let mut hrp_path = path_hrp;
    if hrp_path.is_none() {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            let h = PathBuf::from(home);
            for cand in [
                h.join(".local/bin/hrp"),
                h.join(".local/share/herdr-pocket/bin/hrp"),
                h.join("AppData/Local/Programs/herdr-pocket/bin/hrp.cmd"),
            ] {
                if cand.is_file() {
                    hrp_path = Some(cand);
                    break;
                }
            }
        }
    }
    (hrp_path, path_legacy, on_path)
}

fn run_hrp_cli_json(bin: &Path, args: &[&str]) -> Option<serde_json::Value> {
    let mut cmd = std::process::Command::new(bin);
    cmd.args(args)
        .env("NO_COLOR", "1")
        .env("HRP_OUTPUT", "json")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str::<serde_json::Value>(text.trim()).ok()
}

fn fallback_skill_targets() -> Vec<HrpSkillTargetItem> {
    let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) else {
        return Vec::new();
    };
    let h = PathBuf::from(home);
    [
        ("agents", ".agents"),
        ("claude", ".claude"),
        ("codex", ".codex"),
        ("gemini", ".gemini"),
    ]
    .into_iter()
    .map(|(harness, root)| {
        let p = h.join(root).join("skills").join("hrp").join("SKILL.md");
        let installed = p.is_file();
        HrpSkillTargetItem {
            harness: harness.to_string(),
            path: p.display().to_string(),
            installed,
            up_to_date: installed,
        }
    })
    .collect()
}

fn fallback_indexed_plugins() -> Vec<HrpIndexedPluginItem> {
    let ai_browser_on = crate::config::read()
        .raw
        .pointer("/plugins/aiBrowser")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    vec![HrpIndexedPluginItem {
        id: "ai-browser".to_string(),
        cli_name: "browser".to_string(),
        prefix: "hrp plugin browser".to_string(),
        enabled: ai_browser_on,
    }]
}

fn collect_hrp_cli_status() -> HrpCliStatus {
    let (hrp_path, legacy_path, on_path) = locate_hrp_binary();
    let active_bin = hrp_path.as_ref().or(legacy_path.as_ref());
    let installed = active_bin.is_some();

    let mut version: Option<String> = None;
    let mut skill_targets: Option<Vec<HrpSkillTargetItem>> = None;
    let mut indexed_plugins: Option<Vec<HrpIndexedPluginItem>> = None;

    if let Some(bin) = active_bin {
        if let Some(v) = run_hrp_cli_json(bin, &["skill", "status", "--json"]) {
            if let Some(targets) = v
                .pointer("/data/targets")
                .and_then(|t| t.as_array())
            {
                let mut parsed = Vec::new();
                for item in targets {
                    let harness = item
                        .get("harness")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    let path = item
                        .get("path")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    if harness.is_empty() || path.is_empty() {
                        continue;
                    }
                    parsed.push(HrpSkillTargetItem {
                        harness,
                        path,
                        installed: item
                            .get("installed")
                            .and_then(|x| x.as_bool())
                            .unwrap_or(false),
                        up_to_date: item
                            .get("upToDate")
                            .and_then(|x| x.as_bool())
                            .unwrap_or(false),
                    });
                }
                if !parsed.is_empty() {
                    skill_targets = Some(parsed);
                }
            }
        }
        if let Some(v) = run_hrp_cli_json(bin, &["plugin", "list", "--json"]) {
            if let Some(plugins) = v.pointer("/data/plugins").and_then(|p| p.as_array()) {
                let mut parsed = Vec::new();
                for p in plugins {
                    let id = p.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
                    let cli_name = p
                        .get("cliName")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    let prefix = p
                        .get("prefix")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    if id.is_empty() || prefix.is_empty() {
                        continue;
                    }
                    parsed.push(HrpIndexedPluginItem {
                        id,
                        cli_name,
                        prefix,
                        enabled: p.get("enabled").and_then(|x| x.as_bool()).unwrap_or(false),
                    });
                }
                if !parsed.is_empty() {
                    indexed_plugins = Some(parsed);
                }
            }
        }
        if let Some(v) = run_hrp_cli_json(bin, &["capabilities", "--json"]) {
            version = v
                .pointer("/data/version")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string());
        }
    }

    let targets = skill_targets.unwrap_or_else(fallback_skill_targets);
    let skill_installed_count = targets.iter().filter(|t| t.installed).count();
    let plugins = indexed_plugins.unwrap_or_else(fallback_indexed_plugins);

    HrpCliStatus {
        installed,
        hrp_path: hrp_path.map(|p| p.display().to_string()),
        legacy_path: legacy_path.map(|p| p.display().to_string()),
        on_path,
        version,
        skill_installed_count,
        skill_targets: targets,
        indexed_plugins: plugins,
    }
}

#[tauri::command]
pub async fn hrp_cli_status() -> HrpCliStatus {
    tauri::async_runtime::spawn_blocking(collect_hrp_cli_status)
        .await
        .unwrap_or_else(|_| collect_hrp_cli_status())
}

#[tauri::command]
pub async fn hrp_skill_action(
    action: String,
    harness: Option<String>,
) -> Result<HrpCliStatus, String> {
    let norm_action = match action.trim() {
        "install" => "install",
        "sync" => "sync",
        "uninstall" => "uninstall",
        _ => return Err("不支持的 Skill 操作".into()),
    };
    let clean_harness = match harness {
        Some(h) if !h.trim().is_empty() => {
            let trimmed = h.trim().to_string();
            if !trimmed
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b == b',')
            {
                return Err("无效的 harness 参数".into());
            }
            Some(trimmed)
        }
        _ => None,
    };

    tauri::async_runtime::spawn_blocking(move || -> Result<HrpCliStatus, String> {
        let (hrp_path, legacy_path, _) = locate_hrp_binary();
        let Some(bin) = hrp_path.as_ref().or(legacy_path.as_ref()) else {
            return Err("未检测到本机 hrp 命令，请先按需安装 hrp CLI".into());
        };
        let mut args: Vec<&str> = vec!["skill", norm_action];
        if let Some(ref h) = clean_harness {
            args.push("--harness");
            args.push(h.as_str());
        }
        args.push("--json");
        let mut cmd = std::process::Command::new(bin);
        cmd.args(&args)
            .env("NO_COLOR", "1")
            .env("HRP_OUTPUT", "json")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let out = cmd.output().map_err(|e| format!("执行 hrp 失败：{e}"))?;
        if !out.status.success() {
            let err_text = String::from_utf8_lossy(&out.stderr);
            let stdout_text = String::from_utf8_lossy(&out.stdout);
            let msg = if !err_text.trim().is_empty() {
                err_text.trim().to_string()
            } else if !stdout_text.trim().is_empty() {
                stdout_text.trim().to_string()
            } else {
                format!("hrp skill {norm_action} 执行失败")
            };
            logging::warn(
                "hrp.skill",
                "skill action failed",
                serde_json::json!({ "action": norm_action, "error": msg }),
            );
            return Err(msg);
        }
        let status = collect_hrp_cli_status();
        logging::info(
            "hrp.skill",
            "skill action completed",
            serde_json::json!({
                "action": norm_action,
                "installedCount": status.skill_installed_count,
            }),
        );
        Ok(status)
    })
    .await
    .map_err(|e| format!("后台任务失败：{e}"))?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDirEntry {
    pub name: String,
    pub path: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileSlice {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub size: u64,
    pub mtime: i64,
    pub binary: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entries: Option<Vec<LocalDirEntry>>,
    pub truncated: bool,
    pub offset: u64,
    pub bytes: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bom: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base64: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preview_html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
}

fn is_private_local_component(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        ".ssh"
            | ".gnupg"
            | ".aws"
            | ".azure"
            | ".kube"
            | ".docker"
            | ".password-store"
            | ".netrc"
            | ".pgpass"
            | ".git-credentials"
            | ".npmrc"
            | ".pypirc"
            | "keychains"
            | "id_rsa"
            | "id_rsa.pub"
            | "id_dsa"
            | "id_dsa.pub"
            | "id_ecdsa"
            | "id_ecdsa.pub"
            | "id_ed25519"
            | "id_ed25519.pub"
    ) {
        return true;
    }
    if lower == ".env"
        || (lower.starts_with(".env.")
            && !matches!(
                lower.as_str(),
                ".env.example" | ".env.sample" | ".env.template" | ".env.dist"
            ))
    {
        return true;
    }
    matches!(
        std::path::Path::new(&lower)
            .extension()
            .and_then(|s| s.to_str()),
        Some("pem" | "key" | "p12" | "pfx" | "keystore" | "jks" | "kdbx")
    )
}

/// Percent-decodes RFC 3986 `%HH` UTF-8 bytes in a `file://` URI path without turning literal `+` into space.
/// Falls back to the original string if the decoded bytes are not valid UTF-8.
fn decode_file_uri_percent(raw: &str) -> String {
    if !raw.contains('%') {
        return raw.to_string();
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

/// Strips an ASCII prefix case-insensitively without slicing inside multi-byte UTF-8 code points.
fn strip_prefix_ascii_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    let pb = prefix.as_bytes();
    if !prefix.is_ascii() {
        return None;
    }
    let head = s.as_bytes().get(..pb.len())?;
    if !head.eq_ignore_ascii_case(pb) {
        return None;
    }
    s.get(pb.len()..)
}

fn normalize_file_uri_prefix(raw_trimmed: &str) -> Option<String> {
    let mut rest = strip_prefix_ascii_ci(raw_trimmed, "file://")?;
    if let Some(after_host) = strip_prefix_ascii_ci(rest, "localhost") {
        if after_host.starts_with('/') {
            rest = after_host;
        }
    }
    let decoded = decode_file_uri_percent(rest);
    // Normalize `file:///~/...` or `file:///~` -> `~/...` or `~`
    let tilde_fixed = if decoded == "/~" || decoded.starts_with("/~/") {
        decoded[1..].to_string()
    } else if !decoded.starts_with('/') && !decoded.starts_with('~') {
        // Normalize 2-slash Unix absolute URIs such as `file://Users/...` -> `/Users/...`
        const TWO_SLASH_ROOTS: &[&str] = &[
            "Users/",
            "home/",
            "var/",
            "tmp/",
            "private/",
            "opt/",
            "etc/",
            "Volumes/",
            "mnt/",
            "srv/",
            "data/",
            "workspace/",
        ];
        if TWO_SLASH_ROOTS.iter().any(|p| decoded.starts_with(p)) {
            format!("/{decoded}")
        } else {
            decoded
        }
    } else {
        decoded
    };
    let win_fixed = if let Some(win_rest) = tilde_fixed.strip_prefix('/') {
        let wb = win_rest.as_bytes();
        if wb.len() >= 2
            && wb[0].is_ascii_alphabetic()
            && wb[1] == b':'
            && (wb.len() == 2 || matches!(wb[2], b'/' | b'\\'))
        {
            win_rest.to_string()
        } else {
            tilde_fixed
        }
    } else {
        tilde_fixed
    };
    Some(win_fixed)
}

fn expand_tilde_only(trimmed: &str) -> Result<std::path::PathBuf, String> {
    if trimmed.is_empty() || trimmed.contains('\0') {
        return Err("路径不对".into());
    }
    if trimmed == "~" {
        return crate::home_dir().ok_or_else(|| "无法确定主目录".into());
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| {
        if cfg!(windows) {
            trimmed.strip_prefix("~\\")
        } else {
            None
        }
    }) {
        let home = crate::home_dir().ok_or_else(|| "无法确定主目录".to_string())?;
        return Ok(home.join(rest));
    }
    Ok(std::path::PathBuf::from(trimmed))
}

fn expand_home_path_literal(raw: &str) -> Result<std::path::PathBuf, String> {
    let raw_trimmed = raw.trim();
    if let Some(uri_path) = normalize_file_uri_prefix(raw_trimmed) {
        return expand_tilde_only(uri_path.trim());
    }
    expand_tilde_only(raw_trimmed)
}

fn ends_with_ext_hint(s: &str) -> bool {
    let Some(base) = s.rsplit(['/', '\\']).next() else {
        return false;
    };
    let Some((stem, ext)) = base.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty()
        && !ext.is_empty()
        && ext.len() <= 12
        && ext
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn strip_location_and_trailing_punct(input: &str) -> String {
    let mut s = input
        .replace(['\u{200B}', '\u{200C}', '\u{FEFF}', '\r', '\n'], "")
        .trim()
        .to_string();

    // Strip symmetric or stray wrapper quotes/angle brackets (without eating internal parentheses)
    while let Some(first) = s.chars().next() {
        if matches!(first, '<' | '"' | '\'' | '`' | '\u{201c}' | '\u{2018}') {
            s = s[first.len_utf8()..].to_string();
        } else {
            break;
        }
    }
    while let Some(last) = s.chars().next_back() {
        if matches!(
            last,
            '>' | '"'
                | '\''
                | '`'
                | '\u{201d}'
                | '\u{2019}'
                | ','
                | ';'
                | '!'
                | '?'
                | '，'
                | '。'
                | '！'
                | '？'
                | '；'
                | '：'
                | '、'
                | '）'
                | '】'
                | '》'
                | '」'
                | '』'
        ) {
            s.pop();
        } else {
            break;
        }
    }

    // Re-handle `file://` if quotes previously hid the prefix
    if let Some(uri_path) = normalize_file_uri_prefix(&s) {
        s = uri_path;
    }

    // Strip `#L10`, `#L10-L20`, `#L10C5-L20C10`
    if let Some(hash_idx) = s.rfind('#') {
        let frag = &s[hash_idx + 1..];
        let is_line_frag = frag
            .strip_prefix(['L', 'l'])
            .is_some_and(|rest| {
                let mut seen_digit = false;
                for ch in rest.chars() {
                    if ch.is_ascii_digit() {
                        seen_digit = true;
                    } else if matches!(ch, 'C' | 'c' | '-' | 'L' | 'l') {
                        continue;
                    } else {
                        return false;
                    }
                }
                seen_digit
            });
        let prefix = &s[..hash_idx];
        if is_line_frag || (!prefix.is_empty() && ends_with_ext_hint(prefix)) {
            s.truncate(hash_idx);
        }
    }

    // Strip `?query` only when preceded by a file extension (keeps literal `?` inside names intact)
    if let Some(q_idx) = s.rfind('?') {
        let prefix = &s[..q_idx];
        if !prefix.is_empty() && ends_with_ext_hint(prefix) {
            s.truncate(q_idx);
        }
    }

    // Strip `(line)` or `(line,col)` suffix when preceded by a path/filename
    if s.ends_with(')') {
        if let Some(open_idx) = s.rfind('(') {
            let inner = s[open_idx + 1..s.len() - 1].trim();
            let valid_paren_loc = !inner.is_empty()
                && inner.split(',').count() <= 2
                && inner
                    .split(',')
                    .all(|part| !part.trim().is_empty() && part.trim().bytes().all(|b| b.is_ascii_digit()));
            let prefix = &s[..open_idx];
            if valid_paren_loc && !prefix.is_empty() && (ends_with_ext_hint(prefix) || prefix.contains('/')) {
                s.truncate(open_idx);
            }
        }
    }

    // Strip `:line`, `:line:col`, `:line-endLine`, `:line:col-endLine` (never strip Windows `C:`)
    loop {
        let Some(colon_idx) = s.rfind(':') else {
            break;
        };
        let prefix = &s[..colon_idx];
        if prefix.is_empty()
            || (prefix.len() == 1 && prefix.as_bytes()[0].is_ascii_alphabetic())
        {
            break;
        }
        let tail = &s[colon_idx + 1..];
        let is_loc_tail = !tail.is_empty()
            && tail.split('-').count() <= 2
            && tail
                .split('-')
                .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_digit()));
        if is_loc_tail {
            s.truncate(colon_idx);
            continue;
        }
        break;
    }

    // Strip trailing sentence period only when the remaining text already ends with a file extension (e.g. `foo.ts.`)
    while s.ends_with('.') && s.len() > 2 {
        let without_dot = &s[..s.len() - 1];
        if ends_with_ext_hint(without_dot) {
            s.pop();
        } else {
            break;
        }
    }

    s.trim().to_string()
}

fn expand_home_path(raw: &str) -> Result<std::path::PathBuf, String> {
    let cleaned = strip_location_and_trailing_punct(raw);
    expand_tilde_only(&cleaned)
}

fn local_image_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

fn local_media_mime(ext: &str) -> Option<(&'static str, &'static str)> {
    match ext {
        "pdf" => Some(("application/pdf", "pdf")),
        "mp3" => Some(("audio/mpeg", "audio")),
        "wav" => Some(("audio/wav", "audio")),
        "ogg" => Some(("audio/ogg", "audio")),
        "flac" => Some(("audio/flac", "audio")),
        "m4a" => Some(("audio/mp4", "audio")),
        "aac" => Some(("audio/aac", "audio")),
        "opus" => Some(("audio/opus", "audio")),
        "weba" => Some(("audio/webm", "audio")),
        "aiff" | "aif" => Some(("audio/aiff", "audio")),
        "caf" => Some(("audio/x-caf", "audio")),
        "mp4" | "m4v" => Some(("video/mp4", "video")),
        "webm" => Some(("video/webm", "video")),
        "mov" => Some(("video/quicktime", "video")),
        "mkv" => Some(("video/x-matroska", "video")),
        "avi" => Some(("video/x-msvideo", "video")),
        "ogv" => Some(("video/ogg", "video")),
        "mpg" | "mpeg" => Some(("video/mpeg", "video")),
        _ => None,
    }
}

fn local_office_mime(ext: &str) -> Option<(&'static str, &'static str)> {
    match ext {
        "docx" => Some((
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "document",
        )),
        "doc" => Some(("application/msword", "document")),
        "rtf" => Some(("application/rtf", "document")),
        "odt" => Some(("application/vnd.oasis.opendocument.text", "document")),
        "xlsx" => Some((
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "spreadsheet",
        )),
        "xls" => Some(("application/vnd.ms-excel", "spreadsheet")),
        "ods" => Some((
            "application/vnd.oasis.opendocument.spreadsheet",
            "spreadsheet",
        )),
        "pptx" => Some((
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "presentation",
        )),
        _ => None,
    }
}

#[cfg(target_os = "macos")]
fn convert_doc_with_textutil(path: &std::path::Path) -> Option<String> {
    let out = std::process::Command::new("/usr/bin/textutil")
        .args(["-convert", "html", "-stdout"])
        .arg(path)
        .output()
        .ok()?;
    if !out.status.success() || out.stdout.is_empty() {
        return None;
    }
    let html = String::from_utf8_lossy(&out.stdout).into_owned();
    (!html.trim().is_empty()).then_some(html)
}

#[cfg(not(target_os = "macos"))]
fn convert_doc_with_textutil(_path: &std::path::Path) -> Option<String> {
    None
}

fn local_language(name: &str, ext: &str) -> Option<&'static str> {
    match ext {
        "ts" | "mts" | "cts" | "ets" => Some("ts"),
        "tsx" => Some("tsx"),
        "js" | "mjs" | "cjs" => Some("js"),
        "jsx" => Some("jsx"),
        "py" => Some("py"),
        "rs" => Some("rs"),
        "go" => Some("go"),
        "java" => Some("java"),
        "kt" | "kts" => Some("kt"),
        "swift" => Some("swift"),
        "c" | "h" => Some("c"),
        "cc" | "cpp" | "cxx" | "hpp" => Some("cpp"),
        "cs" => Some("cs"),
        "rb" => Some("rb"),
        "php" => Some("php"),
        "lua" => Some("lua"),
        "sh" | "bash" | "zsh" | "fish" => Some("sh"),
        "ps1" => Some("ps1"),
        "bat" | "cmd" => Some("bat"),
        "md" | "markdown" => Some("md"),
        "json" | "jsonc" | "json5" | "jsonl" | "ndjson" => Some("json"),
        "csv" | "tsv" | "psv" => Some("csv"),
        "yaml" | "yml" => Some("yaml"),
        "toml" => Some("toml"),
        "ini" => Some("ini"),
        "xml" | "svg" => Some("xml"),
        "html" | "htm" => Some("html"),
        "css" => Some("css"),
        "scss" => Some("scss"),
        "less" => Some("less"),
        "sql" => Some("sql"),
        "vue" => Some("vue"),
        "svelte" => Some("svelte"),
        "dart" => Some("dart"),
        "gradle" => Some("gradle"),
        "txt" | "log" => Some("text"),
        _ => match name.to_ascii_lowercase().as_str() {
            "dockerfile" => Some("dockerfile"),
            "makefile" => Some("makefile"),
            "cmakelists.txt" => Some("cmake"),
            _ => None,
        },
    }
}

fn looks_binary_local(head: &[u8]) -> bool {
    crate::file_encoding::detect_file_encoding(head, head.len() >= SNIFF_LOCAL_BYTES).binary
}

fn utf8_prefix_len(buf: &[u8]) -> usize {
    match std::str::from_utf8(buf) {
        Ok(_) => buf.len(),
        Err(e) => e.valid_up_to(),
    }
}

pub fn read_local_file_sync(
    cwd: Option<&str>,
    path: &str,
    max_bytes: Option<usize>,
) -> Result<LocalFileSlice, String> {
    read_local_file_slice_sync(cwd, path, max_bytes, None)
}

fn format_local_display_path(
    canon: &std::path::Path,
    cwd_expanded: Option<&std::path::Path>,
) -> String {
    cwd_expanded
        .and_then(|base| fs::canonicalize(base).ok())
        .and_then(|real_cwd| {
            canon.strip_prefix(&real_cwd).ok().map(|rel| {
                rel.components()
                    .map(|c| c.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/")
            })
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| canon.to_string_lossy().into_owned())
}

fn read_local_directory_slice_sync(
    canon: &std::path::Path,
    cwd_expanded: Option<&std::path::Path>,
    meta: &fs::Metadata,
    cfg_dir: Option<&std::path::Path>,
) -> Result<LocalFileSlice, String> {
    let real_cfg = cfg_dir.map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.to_path_buf()));
    let display_path = format_local_display_path(canon, cwd_expanded);
    let resolved_path = canon.to_string_lossy().into_owned();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let rd = fs::read_dir(canon).map_err(|e| format!("读不了这个目录：{e}"))?;
    let mut rows: Vec<(bool, String, LocalDirEntry)> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() || is_private_local_component(&name) {
            continue;
        }
        let full = entry.path();
        if is_private_agent_credentials_path(&full) {
            continue;
        }
        if let Some(ref cfg) = real_cfg {
            if full.starts_with(cfg) {
                continue;
            }
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let (kind, is_dir, size, entry_mtime) = if ft.is_symlink() {
            match fs::canonicalize(&full) {
                Ok(target)
                    if is_path_blocked_by_security(&target, real_cfg.as_deref()).is_ok() =>
                {
                    match fs::metadata(&target) {
                        Ok(m) if m.is_dir() => (
                            "dir".to_string(),
                            true,
                            None,
                            m.modified()
                                .ok()
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_millis() as i64),
                        ),
                        Ok(m) if m.is_file() => (
                            "file".to_string(),
                            false,
                            Some(m.len()),
                            m.modified()
                                .ok()
                                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                                .map(|d| d.as_millis() as i64),
                        ),
                        _ => ("link".to_string(), false, None, None),
                    }
                }
                _ => ("link".to_string(), false, None, None),
            }
        } else if ft.is_dir() {
            let em = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64);
            ("dir".to_string(), true, None, em)
        } else if ft.is_file() {
            let em_meta = entry.metadata().ok();
            let sz = em_meta.as_ref().map(|m| m.len());
            let em = em_meta
                .and_then(|m| m.modified().ok())
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64);
            ("file".to_string(), false, sz, em)
        } else {
            continue;
        };

        let entry_path = if display_path.is_empty() || display_path == "." {
            name.clone()
        } else {
            format!("{}/{}", display_path.trim_end_matches('/'), name)
        };
        let sort_key = name.to_ascii_lowercase();
        rows.push((
            !is_dir,
            sort_key,
            LocalDirEntry {
                name,
                path: entry_path,
                kind,
                size,
                mtime: entry_mtime,
            },
        ));
    }

    rows.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)).then_with(|| a.2.name.cmp(&b.2.name)));
    let truncated = rows.len() > LOCAL_DIR_MAX_ENTRIES;
    let entries: Vec<LocalDirEntry> = rows
        .into_iter()
        .take(LOCAL_DIR_MAX_ENTRIES)
        .map(|(_, _, e)| e)
        .collect();

    Ok(LocalFileSlice {
        path: display_path,
        resolved_path: Some(resolved_path),
        size: 0,
        mtime,
        binary: false,
        kind: Some("dir".into()),
        entries: Some(entries),
        truncated,
        offset: 0,
        bytes: 0,
        text: None,
        encoding: None,
        bom: None,
        base64: None,
        mime: None,
        preview_html: None,
        language: None,
    })
}

const MAX_LOCAL_WRITE_BYTES: usize = 5 * 1024 * 1024;
const LOCAL_WRITE_CONFLICT_PREFIX: &str = "CONFLICT:";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalWriteResult {
    pub path: String,
    pub resolved_path: String,
    pub size: u64,
    pub mtime: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bom: Option<bool>,
}

fn local_write_locks() -> &'static Mutex<HashMap<String, std::sync::Arc<Mutex<()>>>> {
    static LOCKS: OnceLock<Mutex<HashMap<String, std::sync::Arc<Mutex<()>>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn acquire_local_write_lock(canon: &std::path::Path) -> std::sync::Arc<Mutex<()>> {
    let raw_key = canon.to_string_lossy().into_owned();
    let key = if cfg!(windows) {
        raw_key.to_ascii_lowercase()
    } else {
        raw_key
    };
    let mut map = local_write_locks()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if map.len() > 256 {
        map.retain(|_, v| std::sync::Arc::strong_count(v) > 1);
    }
    std::sync::Arc::clone(
        map.entry(key)
            .or_insert_with(|| std::sync::Arc::new(Mutex::new(()))),
    )
}

fn is_git_component(name: &str) -> bool {
    name.eq_ignore_ascii_case(".git")
}

fn is_sensitive_local_write_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    is_private_local_component(&lower)
        || matches!(
            lower.as_str(),
            "hostd.json" | "relay.db" | "relay.db-wal" | "relay.db-shm"
        )
        || lower.ends_with(".db.key")
}

fn is_user_persistence_autostart_dir(path: &std::path::Path, home: Option<&std::path::Path>) -> bool {
    #[cfg(unix)]
    {
        if let Some(h) = home {
            let mut home_roots = vec![h.to_path_buf()];
            if let Ok(canon_h) = fs::canonicalize(h) {
                if canon_h != h {
                    home_roots.push(canon_h);
                }
            }
            for root in home_roots {
                let blocked_user_dirs = [
                    root.join("Library").join("LaunchAgents"),
                    root.join("Library").join("LaunchDaemons"),
                    root.join(".config").join("autostart"),
                ];
                for dir in &blocked_user_dirs {
                    if path == dir || path.starts_with(dir) {
                        return true;
                    }
                    if let Ok(canon_dir) = fs::canonicalize(dir) {
                        if path == canon_dir || path.starts_with(&canon_dir) {
                            return true;
                        }
                    }
                }
            }
        }
        // Structural check for persistence startup paths even when resolved through symlinks.
        let comps: Vec<String> = path
            .components()
            .filter_map(|c| match c {
                std::path::Component::Normal(s) => Some(s.to_string_lossy().to_ascii_lowercase()),
                _ => None,
            })
            .collect();
        for win in comps.windows(2) {
            if (win[0] == "library" && (win[1] == "launchagents" || win[1] == "launchdaemons"))
                || (win[0] == ".config" && win[1] == "autostart")
            {
                return true;
            }
        }
        false
    }
    #[cfg(windows)]
    {
        let _ = home;
        let comps: Vec<String> = path
            .components()
            .filter_map(|c| match c {
                std::path::Component::Normal(s) => Some(s.to_string_lossy().to_ascii_lowercase()),
                _ => None,
            })
            .collect();
        for win in comps.windows(2) {
            if win[0] == "programs" && win[1] == "startup" {
                return true;
            }
        }
        false
    }
}

fn is_protected_system_write_dir_with_home(
    canon: &std::path::Path,
    home: Option<&std::path::Path>,
) -> bool {
    if is_user_persistence_autostart_dir(canon, home) {
        return true;
    }
    #[cfg(unix)]
    {
        const BLOCKED_ROOTS: &[&str] = &[
            "/System",
            "/Library",
            "/usr",
            "/bin",
            "/sbin",
            "/etc",
            "/private/etc",
            "/dev",
            "/proc",
            "/sys",
            "/boot",
        ];
        for root in BLOCKED_ROOTS {
            let p = std::path::Path::new(root);
            if canon == p || canon.starts_with(p) {
                return true;
            }
        }
        false
    }
    #[cfg(windows)]
    {
        let raw = canon.to_string_lossy().replace('/', "\\");
        let stripped = raw
            .strip_prefix(r"\\?\")
            .unwrap_or(&raw)
            .to_ascii_lowercase();
        if stripped.len() >= 3 && stripped.as_bytes()[1] == b':' {
            let tail = &stripped[2..];
            const BLOCKED_WIN: &[&str] = &[
                r"\windows",
                r"\program files",
                r"\program files (x86)",
                r"\programdata",
            ];
            return BLOCKED_WIN.iter().any(|prefix| {
                tail == *prefix || tail.starts_with(&format!("{prefix}\\"))
            });
        }
        false
    }
}

fn check_local_write_path_policy_with_home(
    path: &std::path::Path,
    raw_cfg: Option<&std::path::Path>,
    real_cfg: Option<&std::path::Path>,
    home: Option<&std::path::Path>,
) -> Result<(), String> {
    for comp in path.components() {
        if let std::path::Component::Normal(s) = comp {
            let name = s.to_string_lossy();
            if is_git_component(&name) {
                return Err("为防止仓库损坏与安全风险，禁止写入 .git 目录及其内容".into());
            }
            if is_sensitive_local_write_name(&name) {
                return Err("这个文件可能存有密钥或敏感设置，禁止写入".into());
            }
        }
    }
    if is_private_agent_credentials_path(path) {
        return Err("这个文件可能存有密钥或敏感设置，禁止写入".into());
    }
    if let Some(cfg) = raw_cfg {
        if path.starts_with(cfg) {
            return Err("这是 herdr-pocket 自己的设置目录，禁止写入".into());
        }
    }
    is_path_blocked_by_security(path, real_cfg)?;
    if is_protected_system_write_dir_with_home(path, home) {
        return Err("受保护的系统或启动目录禁止直接编辑保存".into());
    }
    Ok(())
}

fn resolve_safe_local_write_target_with_roots(
    cwd: Option<&str>,
    path: &str,
    cfg_dir: Option<&std::path::Path>,
    home_dir: Option<&std::path::Path>,
) -> Result<(std::path::PathBuf, Option<std::path::PathBuf>, fs::Metadata), String> {
    if path.trim().is_empty() || path.contains('\0') {
        return Err("路径不对".into());
    }
    if let Some(c) = cwd {
        if c.contains('\0') {
            return Err("工作目录路径不对".into());
        }
    }

    let cwd_expanded = cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(expand_home_path_literal)
        .transpose()?;
    let real_cwd = match cwd_expanded.as_deref() {
        Some(base) => {
            let c = fs::canonicalize(base).map_err(|_| "工作目录不存在或无法访问".to_string())?;
            if !fs::metadata(&c).is_ok_and(|m| m.is_dir()) {
                return Err("工作目录不是有效文件夹".into());
            }
            Some(c)
        }
        None => None,
    };
    let real_cfg = cfg_dir.map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.to_path_buf()));

    // Strict literal resolution only (NEVER fuzzy BFS fallback for writes).
    let raw_target = expand_home_path_literal(path)?;
    let target_is_relative = !raw_target.is_absolute();
    if target_is_relative && real_cwd.is_none() {
        return Err("本地直写需要有效的绝对路径或工作目录".into());
    }
    if target_is_relative
        && raw_target
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("不能写入工作目录以外的路径".into());
    }

    let candidate = join_candidate_path(&raw_target, real_cwd.as_deref());
    // Enforce full path policy on the uncanonicalized candidate path BEFORE resolving symlinks
    // (blocks symlinks placed under .git, .agents/*/credentials, cfg_dir, or LaunchAgents/autostart).
    check_local_write_path_policy_with_home(&candidate, cfg_dir, real_cfg.as_deref(), home_dir)?;

    // Must already exist on disk (prevents arbitrary creation of unknown local paths).
    let link_meta = fs::symlink_metadata(&candidate).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "目标文件不存在，无法保存".to_string(),
        std::io::ErrorKind::PermissionDenied => "没有权限访问目标文件".to_string(),
        _ => format!("无法访问目标文件：{e}"),
    })?;
    if !link_meta.file_type().is_symlink() {
        if link_meta.is_dir() {
            return Err("这是一个目录，不能按文件写入".into());
        }
        if !link_meta.file_type().is_file() {
            return Err("这不是普通文件，无法写入".into());
        }
    }

    // Resolve symlinks (rejects dangling symlinks cleanly).
    let canon = fs::canonicalize(&candidate).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => "不能通过无效符号链接写入文件".to_string(),
        std::io::ErrorKind::PermissionDenied => "没有权限访问目标文件".to_string(),
        _ => format!("无法解析目标文件路径：{e}"),
    })?;

    if target_is_relative {
        if let Some(ref rcwd) = real_cwd {
            if !canon.starts_with(rcwd) {
                return Err("这个链接指向工作目录以外，禁止写入".into());
            }
        }
    }

    // Enforce full path policy again on the canonical resolved real_path.
    check_local_write_path_policy_with_home(&canon, cfg_dir, real_cfg.as_deref(), home_dir)?;

    let meta = fs::symlink_metadata(&canon).map_err(|e| format!("无法读取文件信息：{e}"))?;
    if meta.is_dir() {
        return Err("这是一个目录，不能按文件写入".into());
    }
    if !meta.file_type().is_file() {
        return Err("这不是普通文件，无法写入".into());
    }

    Ok((canon, real_cwd, meta))
}

fn file_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn write_local_file_sync_with_roots_and_encoding(
    cwd: Option<&str>,
    path: &str,
    content: &str,
    encoding: Option<&str>,
    expected_mtime: Option<i64>,
    force: bool,
    cfg_dir: Option<&std::path::Path>,
    home_dir: Option<&std::path::Path>,
) -> Result<LocalWriteResult, String> {
    use crate::file_encoding::{
        detect_file_encoding_with_size, encode_text_with_encoding, normalize_file_encoding,
        FileEncoding,
    };
    use std::io::{Read, Write};
    use std::sync::atomic::{AtomicU64, Ordering};
    static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

    let explicit_encoding: Option<FileEncoding> = match encoding {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err("encoding 参数无效".into());
            }
            Some(
                normalize_file_encoding(trimmed)
                    .ok_or_else(|| format!("不支持的文件编码：{raw}"))?,
            )
        }
        None => None,
    };

    if content.contains('\0') {
        return Err("仅支持写入纯文本内容，禁止包含空字节".into());
    }

    if let Some(enc) = explicit_encoding {
        let preview_bytes = encode_text_with_encoding(content, enc);
        if preview_bytes.len() > MAX_LOCAL_WRITE_BYTES {
            return Err(format!(
                "文件内容超过 {} MB 写入上限",
                MAX_LOCAL_WRITE_BYTES / (1024 * 1024)
            ));
        }
    }

    let (canon, real_cwd, _initial_meta) =
        resolve_safe_local_write_target_with_roots(cwd, path, cfg_dir, home_dir)?;

    let lock = acquire_local_write_lock(&canon);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());

    // Re-stat under per-file lock so concurrent saves cannot race expected_mtime.
    let meta = fs::symlink_metadata(&canon).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => {
            format!("{LOCAL_WRITE_CONFLICT_PREFIX}文件已被外部删除或移动，请先重新加载或确认路径")
        }
        std::io::ErrorKind::PermissionDenied => "没有权限访问目标文件".to_string(),
        _ => format!("无法读取文件信息：{e}"),
    })?;
    if meta.is_dir() {
        return Err("这是一个目录，不能按文件写入".into());
    }
    if !meta.file_type().is_file() {
        return Err("这不是普通文件，无法写入".into());
    }

    // Sniff existing file header before overwriting so binary/SQLite/executable files are never clobbered,
    // and preserve existing file encoding automatically when no explicit encoding override is given.
    let mut detected_existing_encoding = FileEncoding::Utf8;
    {
        let sniff_len = (meta.len().min(SNIFF_LOCAL_BYTES as u64)) as usize;
        if sniff_len > 0 {
            let mut head_fh = fs::File::open(&canon).map_err(|e| match e.kind() {
                std::io::ErrorKind::PermissionDenied => "没有权限读取目标文件".to_string(),
                _ => format!("无法校验目标文件类型：{e}"),
            })?;
            let mut head_buf = vec![0u8; sniff_len];
            let read_n = head_fh
                .read(&mut head_buf)
                .map_err(|e| format!("无法校验目标文件类型：{e}"))?;
            let sniffed = detect_file_encoding_with_size(
                &head_buf[..read_n],
                (read_n as u64) < meta.len(),
                Some(meta.len()),
            );
            if sniffed.binary {
                return Err("目标文件为二进制文件，禁止按纯文本覆写".into());
            }
            detected_existing_encoding = sniffed.encoding;
        }
    }

    let target_encoding = explicit_encoding.unwrap_or(detected_existing_encoding);
    let encoded_bytes = encode_text_with_encoding(content, target_encoding);
    if encoded_bytes.len() > MAX_LOCAL_WRITE_BYTES {
        return Err(format!(
            "文件内容超过 {} MB 写入上限",
            MAX_LOCAL_WRITE_BYTES / (1024 * 1024)
        ));
    }

    let cur_mtime = file_mtime_ms(&meta);
    if !force {
        if let Some(expected) = expected_mtime {
            if cur_mtime != expected {
                return Err(format!(
                    "{LOCAL_WRITE_CONFLICT_PREFIX}文件已被外部修改，请先重新加载或选择覆盖保存"
                ));
            }
        }
    }

    let existing_perms = meta.permissions();
    let parent_dir = canon
        .parent()
        .ok_or_else(|| "无法定位目标文件所在目录".to_string())?;
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent_dir.join(format!(
        ".herdr-pocket-tmp-{}-{}-{}.tmp",
        std::process::id(),
        seq,
        nanos
    ));

    let write_outcome: Result<(), String> = (|| {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            opts.mode(existing_perms.mode() & 0o777);
        }
        let mut fh = opts.open(&tmp_path).map_err(|e| match e.kind() {
            std::io::ErrorKind::PermissionDenied => "没有权限写入该文件所在目录".to_string(),
            _ => format!("创建临时保存文件失败：{e}"),
        })?;
        fh.write_all(&encoded_bytes)
            .map_err(|e| format!("写入文件内容失败：{e}"))?;
        let _ = fh.sync_all();
        drop(fh);

        #[cfg(unix)]
        {
            let _ = fs::set_permissions(&tmp_path, existing_perms);
        }

        #[cfg(windows)]
        {
            const RETRY_DELAYS_MS: &[u64] = &[5, 10, 20, 35, 50];
            let mut last_err = None;
            for attempt in 0..=RETRY_DELAYS_MS.len() {
                match fs::rename(&tmp_path, &canon) {
                    Ok(()) => {
                        last_err = None;
                        break;
                    }
                    Err(e) => {
                        let transient = matches!(e.kind(), std::io::ErrorKind::PermissionDenied);
                        last_err = Some(e);
                        if !transient || attempt >= RETRY_DELAYS_MS.len() {
                            break;
                        }
                        std::thread::sleep(std::time::Duration::from_millis(RETRY_DELAYS_MS[attempt]));
                    }
                }
            }
            if let Some(e) = last_err {
                return Err(match e.kind() {
                    std::io::ErrorKind::PermissionDenied => "没有权限写入这个文件".to_string(),
                    _ => format!("原子替换目标文件失败：{e}"),
                });
            }
        }
        #[cfg(not(windows))]
        {
            fs::rename(&tmp_path, &canon).map_err(|e| match e.kind() {
                std::io::ErrorKind::PermissionDenied => "没有权限写入这个文件".to_string(),
                _ => format!("原子替换目标文件失败：{e}"),
            })?;
        }

        Ok(())
    })();

    if let Err(err) = write_outcome {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    let after_meta = fs::metadata(&canon).map_err(|e| format!("保存后读取文件信息失败：{e}"))?;
    let display_path = format_local_display_path(&canon, real_cwd.as_deref());
    let resolved_path = canon.to_string_lossy().into_owned();
    Ok(LocalWriteResult {
        path: display_path,
        resolved_path,
        size: after_meta.len(),
        mtime: file_mtime_ms(&after_meta),
        encoding: Some(target_encoding.as_str().to_string()),
        bom: Some(target_encoding.has_bom()),
    })
}

pub(crate) fn write_local_file_sync_with_roots(
    cwd: Option<&str>,
    path: &str,
    content: &str,
    expected_mtime: Option<i64>,
    force: bool,
    cfg_dir: Option<&std::path::Path>,
    home_dir: Option<&std::path::Path>,
) -> Result<LocalWriteResult, String> {
    write_local_file_sync_with_roots_and_encoding(
        cwd,
        path,
        content,
        None,
        expected_mtime,
        force,
        cfg_dir,
        home_dir,
    )
}

pub(crate) fn write_local_file_sync_with_cfg_dir(
    cwd: Option<&str>,
    path: &str,
    content: &str,
    expected_mtime: Option<i64>,
    force: bool,
    cfg_dir: Option<&std::path::Path>,
) -> Result<LocalWriteResult, String> {
    let home = crate::home_dir();
    write_local_file_sync_with_roots_and_encoding(
        cwd,
        path,
        content,
        None,
        expected_mtime,
        force,
        cfg_dir,
        home.as_deref(),
    )
}

pub(crate) fn write_local_file_sync(
    cwd: Option<&str>,
    path: &str,
    content: &str,
    encoding: Option<&str>,
    expected_mtime: Option<i64>,
    force: bool,
) -> Result<LocalWriteResult, String> {
    let cfg_dir = crate::hostd_config_dir();
    let home = crate::home_dir();
    write_local_file_sync_with_roots_and_encoding(
        cwd,
        path,
        content,
        encoding,
        expected_mtime,
        force,
        cfg_dir.as_deref(),
        home.as_deref(),
    )
}

pub(crate) fn read_local_file_slice_sync(
    cwd: Option<&str>,
    path: &str,
    max_bytes: Option<usize>,
    offset: Option<u64>,
) -> Result<LocalFileSlice, String> {
    read_local_file_slice_with_encoding_sync(cwd, path, max_bytes, offset, None)
}

pub(crate) fn read_local_file_slice_with_encoding_sync(
    cwd: Option<&str>,
    path: &str,
    max_bytes: Option<usize>,
    offset: Option<u64>,
    encoding: Option<&str>,
) -> Result<LocalFileSlice, String> {
    use crate::file_encoding::{
        cut_encoded_chunk_boundary, decode_bytes_with_encoding, detect_file_encoding_with_size,
        normalize_file_encoding, FileEncoding, UTF16BE_BOM_BYTES, UTF16LE_BOM_BYTES,
        UTF8_BOM_BYTES,
    };
    use std::io::{Read, Seek, SeekFrom};

    let explicit_encoding: Option<FileEncoding> = match encoding {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Err("encoding 参数无效".into());
            }
            Some(
                normalize_file_encoding(trimmed)
                    .ok_or_else(|| format!("不支持的文件编码：{raw}"))?,
            )
        }
        None => None,
    };

    let cfg_dir = crate::hostd_config_dir();
    let (canon, cwd_expanded, meta) =
        resolve_safe_local_target_inner(cwd, path, cfg_dir.as_deref())?;
    if meta.is_dir() {
        return read_local_directory_slice_sync(
            &canon,
            cwd_expanded.as_deref(),
            &meta,
            cfg_dir.as_deref(),
        );
    }
    if !meta.is_file() {
        return Err("这不是普通文件".into());
    }

    let size = meta.len();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let name = canon
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = canon
        .extension()
        .map(|s| s.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    let language = local_language(&name, &ext).map(ToString::to_string);
    let display_path = format_local_display_path(&canon, cwd_expanded.as_deref());
    let resolved_path = Some(canon.to_string_lossy().into_owned());

    if let Some(mime) = local_image_mime(&ext) {
        if size > MAX_LOCAL_IMAGE_READ_BYTES {
            return Ok(LocalFileSlice {
                path: display_path,
                resolved_path,
                size,
                mtime,
                binary: true,
                kind: Some("image".into()),
                entries: None,
                truncated: true,
                offset: 0,
                bytes: 0,
                text: None,
                encoding: None,
                bom: None,
                base64: None,
                mime: Some(mime.into()),
                preview_html: None,
                language,
            });
        }
        let bytes = fs::read(&canon).map_err(|e| format!("读取图片失败：{e}"))?;
        let len = bytes.len();
        return Ok(LocalFileSlice {
            path: display_path,
            resolved_path,
            size,
            mtime,
            binary: true,
            kind: Some("image".into()),
            entries: None,
            truncated: false,
            offset: 0,
            bytes: len,
            text: None,
            encoding: None,
            bom: None,
            base64: Some(crate::local_term::base64_encode(&bytes)),
            mime: Some(mime.into()),
            preview_html: None,
            language,
        });
    }

    if let Some((mime, kind)) = local_media_mime(&ext) {
        if size > MAX_LOCAL_MEDIA_READ_BYTES {
            return Ok(LocalFileSlice {
                path: display_path,
                resolved_path,
                size,
                mtime,
                binary: true,
                kind: Some(kind.into()),
                entries: None,
                truncated: true,
                offset: 0,
                bytes: 0,
                text: None,
                encoding: None,
                bom: None,
                base64: None,
                mime: Some(mime.into()),
                preview_html: None,
                language,
            });
        }
        let bytes = fs::read(&canon).map_err(|e| format!("读取媒体文件失败：{e}"))?;
        let len = bytes.len();
        return Ok(LocalFileSlice {
            path: display_path,
            resolved_path,
            size,
            mtime,
            binary: true,
            kind: Some(kind.into()),
            entries: None,
            truncated: false,
            offset: 0,
            bytes: len,
            text: None,
            encoding: None,
            bom: None,
            base64: Some(crate::local_term::base64_encode(&bytes)),
            mime: Some(mime.into()),
            preview_html: None,
            language,
        });
    }

    if let Some((mime, kind)) = local_office_mime(&ext) {
        if size > MAX_LOCAL_OFFICE_READ_BYTES {
            return Ok(LocalFileSlice {
                path: display_path,
                resolved_path,
                size,
                mtime,
                binary: true,
                kind: Some(kind.into()),
                entries: None,
                truncated: true,
                offset: 0,
                bytes: 0,
                text: None,
                encoding: None,
                bom: None,
                base64: None,
                mime: Some(mime.into()),
                preview_html: None,
                language,
            });
        }
        let bytes = fs::read(&canon).map_err(|e| format!("读取文档失败：{e}"))?;
        let len = bytes.len();
        let sniff_len = len.min(SNIFF_LOCAL_BYTES);
        let text = if ext == "rtf" && !looks_binary_local(&bytes[..sniff_len]) {
            let cap = len.min(MAX_LOCAL_READ_BYTES);
            let valid = utf8_prefix_len(&bytes[..cap]);
            Some(String::from_utf8_lossy(&bytes[..valid]).into_owned())
        } else {
            None
        };
        let preview_html = if matches!(ext.as_str(), "doc" | "rtf" | "odt") {
            convert_doc_with_textutil(&canon)
        } else {
            None
        };
        return Ok(LocalFileSlice {
            path: display_path,
            resolved_path,
            size,
            mtime,
            binary: ext != "rtf" || text.is_none(),
            kind: Some(kind.into()),
            entries: None,
            truncated: false,
            offset: 0,
            bytes: len,
            text,
            encoding: None,
            bom: None,
            base64: Some(crate::local_term::base64_encode(&bytes)),
            mime: Some(mime.into()),
            preview_html,
            language,
        });
    }

    let mut file = fs::File::open(&canon).map_err(|e| format!("打不开文件：{e}"))?;
    let want_sniff = (size.min(SNIFF_LOCAL_BYTES as u64)) as usize;
    let mut sniff_buf = vec![0u8; want_sniff];
    if want_sniff > 0 {
        let mut read_total = 0;
        while read_total < want_sniff {
            let n = file
                .read(&mut sniff_buf[read_total..])
                .map_err(|e| format!("读取文件失败：{e}"))?;
            if n == 0 {
                break;
            }
            read_total += n;
        }
        sniff_buf.truncate(read_total);
    }

    let (active_encoding, has_bom) = if let Some(enc) = explicit_encoding {
        if !enc.is_utf16() && sniff_buf.contains(&0) {
            return Ok(LocalFileSlice {
                path: display_path,
                resolved_path,
                size,
                mtime,
                binary: true,
                kind: Some("binary".into()),
                entries: None,
                truncated: false,
                offset: 0,
                bytes: 0,
                text: None,
                encoding: None,
                bom: None,
                base64: None,
                mime: None,
                preview_html: None,
                language,
            });
        }
        let bom_present = match enc {
            FileEncoding::Utf8Bom => sniff_buf.starts_with(&UTF8_BOM_BYTES),
            FileEncoding::Utf16Le => sniff_buf.starts_with(&UTF16LE_BOM_BYTES),
            FileEncoding::Utf16Be => sniff_buf.starts_with(&UTF16BE_BOM_BYTES),
            _ => false,
        };
        (enc, bom_present)
    } else {
        let detected = detect_file_encoding_with_size(
            &sniff_buf,
            (sniff_buf.len() as u64) < size,
            Some(size),
        );
        if detected.binary {
            return Ok(LocalFileSlice {
                path: display_path,
                resolved_path,
                size,
                mtime,
                binary: true,
                kind: Some("binary".into()),
                entries: None,
                truncated: false,
                offset: 0,
                bytes: 0,
                text: None,
                encoding: None,
                bom: None,
                base64: None,
                mime: None,
                preview_html: None,
                language,
            });
        }
        (detected.encoding, detected.bom)
    };

    let bom_len = if has_bom { active_encoding.bom_len() } else { 0 };
    let limit = max_bytes
        .unwrap_or(DEFAULT_LOCAL_READ_BYTES)
        .clamp(4, MAX_LOCAL_READ_BYTES);
    let mut start_offset = offset.unwrap_or(0).min(size);
    if size == 0 || start_offset >= size {
        return Ok(LocalFileSlice {
            path: display_path,
            resolved_path,
            size,
            mtime,
            binary: false,
            kind: Some("text".into()),
            entries: None,
            truncated: false,
            offset: start_offset,
            bytes: 0,
            text: Some(String::new()),
            encoding: Some(active_encoding.as_str().to_string()),
            bom: Some(has_bom),
            base64: None,
            mime: None,
            preview_html: None,
            language,
        });
    }

    let extra_head = if start_offset == 0 { bom_len } else { 0 };
    let want = ((size - start_offset).min((limit.saturating_add(6).saturating_add(extra_head)) as u64)) as usize;
    let mut buf = Vec::with_capacity(want);
    if start_offset > 0 {
        file.seek(SeekFrom::Start(start_offset))
            .map_err(|e| format!("定位文件偏移失败：{e}"))?;
    } else if !sniff_buf.is_empty() {
        let take = sniff_buf.len().min(want);
        buf.extend_from_slice(&sniff_buf[..take]);
    }

    while buf.len() < want {
        let prev = buf.len();
        let remaining = want - prev;
        buf.resize(prev + remaining.min(64 * 1024), 0);
        let n = file
            .read(&mut buf[prev..])
            .map_err(|e| format!("读取文件失败：{e}"))?;
        buf.truncate(prev + n);
        if n == 0 {
            break;
        }
    }

    if start_offset == 0 && bom_len > 0 {
        let consumed_bom = buf.len().min(bom_len);
        let raw_payload = &buf[consumed_bom..];
        let cap = raw_payload.len().min(limit);
        let payload_bytes = if (consumed_bom as u64) + (cap as u64) < size {
            cut_encoded_chunk_boundary(raw_payload, cap, active_encoding)
        } else {
            cap
        };
        let bytes = consumed_bom + payload_bytes;
        let text = decode_bytes_with_encoding(&raw_payload[..payload_bytes], active_encoding, false);
        let truncated = (bytes as u64) < size;
        return Ok(LocalFileSlice {
            path: display_path,
            resolved_path,
            size,
            mtime,
            binary: false,
            kind: Some("text".into()),
            entries: None,
            truncated,
            offset: 0,
            bytes,
            text: Some(text),
            encoding: Some(active_encoding.as_str().to_string()),
            bom: Some(has_bom),
            base64: None,
            mime: None,
            preview_html: None,
            language,
        });
    }

    // Align mid-file offset onto a valid character boundary.
    let mut skip = 0usize;
    if start_offset < bom_len as u64 {
        skip = buf.len().min((bom_len as u64 - start_offset) as usize);
        start_offset += skip as u64;
    } else if start_offset > 0 {
        match active_encoding {
            FileEncoding::Utf8 | FileEncoding::Utf8Bom => {
                while skip < 3 && skip < buf.len() && (buf[skip] & 0xc0) == 0x80 {
                    skip += 1;
                }
                start_offset += skip as u64;
            }
            FileEncoding::Utf16Le | FileEncoding::Utf16Be => {
                if (start_offset - bom_len as u64) % 2 != 0 && !buf.is_empty() {
                    skip = 1;
                    start_offset += 1;
                }
                if skip + 2 <= buf.len() {
                    let unit = if active_encoding == FileEncoding::Utf16Le {
                        u16::from_le_bytes([buf[skip], buf[skip + 1]])
                    } else {
                        u16::from_be_bytes([buf[skip], buf[skip + 1]])
                    };
                    if (0xDC00..=0xDFFF).contains(&unit) {
                        skip += 2;
                        start_offset += 2;
                    }
                }
            }
            _ => {}
        }
    }

    let body = &buf[skip..];
    let capped = body.len().min(limit);
    let valid_len = if start_offset + (capped as u64) < size {
        cut_encoded_chunk_boundary(body, capped, active_encoding)
    } else {
        capped
    };
    let text = decode_bytes_with_encoding(&body[..valid_len], active_encoding, false);
    let truncated = start_offset + (valid_len as u64) < size;

    Ok(LocalFileSlice {
        path: display_path,
        resolved_path,
        size,
        mtime,
        binary: false,
        kind: Some("text".into()),
        entries: None,
        truncated,
        offset: start_offset,
        bytes: valid_len,
        text: Some(text),
        encoding: Some(active_encoding.as_str().to_string()),
        bom: Some(has_bom),
        base64: None,
        mime: None,
        preview_html: None,
        language,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSearchFileHit {
    pub rel_path: String,
    pub abs_path: String,
    pub name: String,
    pub score: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exact: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSearchContentHit {
    pub rel_path: String,
    pub abs_path: String,
    pub name: String,
    pub line: u64,
    pub column: usize,
    pub text: String,
    pub match_start: usize,
    pub match_end: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSearchResult {
    pub mode: String,
    pub root: String,
    pub engine: String,
    pub took_ms: u64,
    pub truncated: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_hits: Option<Vec<LocalSearchFileHit>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content_hits: Option<Vec<LocalSearchContentHit>>,
}

fn resolve_safe_search_root(
    root: &str,
    cfg_dir: Option<&std::path::Path>,
) -> Result<(std::path::PathBuf, Option<std::path::PathBuf>), String> {
    let expanded = expand_home_path(root)?;
    let canon = fs::canonicalize(&expanded).map_err(|_| "搜索目录不存在".to_string())?;
    let real_cfg = cfg_dir.map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.to_path_buf()));
    is_path_blocked_by_security(&canon, real_cfg.as_deref())?;
    let meta = fs::metadata(&canon).map_err(|e| format!("无法读取目录信息：{e}"))?;
    if !meta.is_dir() {
        return Err("搜索根目录不是文件夹".into());
    }
    Ok((canon, real_cfg))
}

fn utf16_len_of_str(s: &str) -> usize {
    s.encode_utf16().count()
}

fn trim_snippet_around_match(
    line_text: &str,
    match_byte_start: usize,
    match_byte_end: usize,
) -> (String, usize, usize, usize) {
    let safe_start = match_byte_start.min(line_text.len());
    let safe_end = match_byte_end.min(line_text.len()).max(safe_start);
    let col_1based = utf16_len_of_str(&line_text[..safe_start]) + 1;
    let total_chars = line_text.chars().count();
    if total_chars <= SEARCH_MAX_SNIPPET_CHARS {
        let ms = utf16_len_of_str(&line_text[..safe_start]);
        let me = utf16_len_of_str(&line_text[..safe_end]);
        return (line_text.to_string(), col_1based, ms, me);
    }

    let char_offsets: Vec<usize> = line_text
        .char_indices()
        .map(|(b, _)| b)
        .chain(std::iter::once(line_text.len()))
        .collect();
    let match_char_start = char_offsets
        .binary_search(&safe_start)
        .unwrap_or_else(|i| i.saturating_sub(1));
    let lead_budget = SEARCH_MAX_SNIPPET_CHARS / 3;
    let win_char_start = match_char_start.saturating_sub(lead_budget);
    let win_char_end = (win_char_start + SEARCH_MAX_SNIPPET_CHARS).min(total_chars);
    let byte_lo = char_offsets[win_char_start];
    let byte_hi = char_offsets[win_char_end];
    let slice = &line_text[byte_lo..byte_hi];

    let has_prefix = win_char_start > 0;
    let has_suffix = win_char_end < total_chars;
    let mut out = String::with_capacity(slice.len() + 6);
    if has_prefix {
        out.push('…');
    }
    out.push_str(slice);
    if has_suffix {
        out.push('…');
    }

    let prefix_utf16 = usize::from(has_prefix);
    let rel_start = safe_start.saturating_sub(byte_lo).min(slice.len());
    let rel_end = safe_end.saturating_sub(byte_lo).min(slice.len()).max(rel_start);
    let ms = prefix_utf16 + utf16_len_of_str(&slice[..rel_start]);
    let me = prefix_utf16 + utf16_len_of_str(&slice[..rel_end]);
    (out, col_1based, ms, me)
}

pub fn local_search_files_sync(
    root: &str,
    query: &str,
    limit: Option<usize>,
    include_hidden: Option<bool>,
) -> Result<LocalSearchResult, String> {
    use ignore::{WalkBuilder, WalkState};
    use nucleo_matcher::pattern::{CaseMatching, Normalization, Pattern};
    use nucleo_matcher::{Config, Matcher, Utf32Str};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    let started = std::time::Instant::now();
    let cfg_dir = crate::hostd_config_dir();
    let (real_root, real_cfg) = resolve_safe_search_root(root, cfg_dir.as_deref())?;
    let root_str = real_root.to_string_lossy().into_owned();

    let clean_query: String = query.trim().chars().take(SEARCH_MAX_QUERY_CHARS).collect();
    if clean_query.is_empty() {
        return Ok(LocalSearchResult {
            mode: "files".into(),
            root: root_str,
            engine: "rust-ignore".into(),
            took_ms: 0,
            truncated: false,
            file_hits: Some(Vec::new()),
            content_hits: None,
        });
    }

    let capped_limit = limit
        .unwrap_or(SEARCH_DEFAULT_LIMIT)
        .clamp(1, SEARCH_MAX_LIMIT);
    let show_hidden = include_hidden.unwrap_or(false);
    let query_lower = clean_query.to_lowercase();
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, SEARCH_THREADS_CAP))
        .unwrap_or(4);

    let pattern = Arc::new(Pattern::parse(
        &clean_query,
        CaseMatching::Smart,
        Normalization::Smart,
    ));
    let visited = Arc::new(AtomicUsize::new(0));
    let walk_truncated = Arc::new(AtomicBool::new(false));
    let all_hits: Arc<Mutex<Vec<LocalSearchFileHit>>> = Arc::new(Mutex::new(Vec::new()));

    let filter_cfg = real_cfg.clone();
    let mut builder = WalkBuilder::new(&real_root);
    builder
        .hidden(!show_hidden)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .max_depth(Some(SEARCH_MAX_WALK_DEPTH))
        .threads(threads)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if name == ".git" || name == "node_modules" || is_private_local_component(&name) {
                return false;
            }
            let p = entry.path();
            if is_private_agent_credentials_path(p) {
                return false;
            }
            if let Some(ref cfg) = filter_cfg {
                if p.starts_with(cfg) {
                    return false;
                }
            }
            true
        });

    struct ThreadHitsFlusher {
        local: Vec<LocalSearchFileHit>,
        shared: Arc<Mutex<Vec<LocalSearchFileHit>>>,
    }
    impl Drop for ThreadHitsFlusher {
        fn drop(&mut self) {
            if !self.local.is_empty() {
                if let Ok(mut guard) = self.shared.lock() {
                    guard.append(&mut self.local);
                }
            }
        }
    }

    let root_arc = Arc::new(real_root);
    let query_raw_arc = Arc::new(clean_query);
    let query_low_arc = Arc::new(query_lower);

    builder.build_parallel().run(|| {
        let pattern = Arc::clone(&pattern);
        let visited = Arc::clone(&visited);
        let walk_truncated = Arc::clone(&walk_truncated);
        let root_arc = Arc::clone(&root_arc);
        let query_raw_arc = Arc::clone(&query_raw_arc);
        let query_low_arc = Arc::clone(&query_low_arc);
        let mut matcher = Matcher::new(Config::DEFAULT.match_paths());
        let mut utf32_buf: Vec<char> = Vec::with_capacity(256);
        let mut flusher = ThreadHitsFlusher {
            local: Vec::new(),
            shared: Arc::clone(&all_hits),
        };

        Box::new(move |entry_res| {
            let Ok(entry) = entry_res else {
                return WalkState::Continue;
            };
            if entry.depth() == 0 {
                return WalkState::Continue;
            }
            let Some(ft) = entry.file_type() else {
                return WalkState::Continue;
            };
            if !ft.is_file() {
                return WalkState::Continue;
            }
            if visited.fetch_add(1, Ordering::Relaxed) >= SEARCH_MAX_FILE_WALK_ENTRIES {
                walk_truncated.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            let path = entry.path();
            let Ok(rel) = path.strip_prefix(root_arc.as_path()) else {
                return WalkState::Continue;
            };
            let rel_path = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if rel_path.is_empty() {
                return WalkState::Continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let name_lower = name.to_lowercase();

            let fuzzy_score = pattern
                .score(Utf32Str::new(&rel_path, &mut utf32_buf), &mut matcher)
                .unwrap_or(0);

            let (exact, score) = if name_lower == *query_low_arc {
                let exact_case_bonus = u32::from(name == *query_raw_arc) * 10_000;
                let depth_bonus = 5_000u32.saturating_sub((rel_path.len() as u32).min(5_000));
                (
                    Some(true),
                    EXACT_FILENAME_SCORE_BASE
                        .saturating_add(exact_case_bonus)
                        .saturating_add(depth_bonus)
                        .saturating_add(fuzzy_score),
                )
            } else if name_lower.starts_with(query_low_arc.as_str()) {
                let len_bonus = 5_000u32.saturating_sub((name.len() as u32).min(5_000));
                (
                    None,
                    PREFIX_FILENAME_SCORE_BASE
                        .saturating_add(len_bonus)
                        .saturating_add(fuzzy_score),
                )
            } else if name_lower.contains(query_low_arc.as_str()) {
                (
                    None,
                    SUBSTR_FILENAME_SCORE_BASE.saturating_add(fuzzy_score),
                )
            } else if fuzzy_score > 0 {
                (None, fuzzy_score)
            } else {
                return WalkState::Continue;
            };

            flusher.local.push(LocalSearchFileHit {
                rel_path,
                abs_path: path.to_string_lossy().into_owned(),
                name,
                score,
                exact,
            });
            if flusher.local.len() >= 128 {
                if let Ok(mut guard) = flusher.shared.lock() {
                    guard.append(&mut flusher.local);
                }
            }
            WalkState::Continue
        })
    });

    let mut hits = match Arc::try_unwrap(all_hits) {
        Ok(m) => m.into_inner().unwrap_or_default(),
        Err(arc) => arc.lock().map(|g| g.clone()).unwrap_or_default(),
    };
    hits.sort_by(|a, b| {
        b.exact
            .unwrap_or(false)
            .cmp(&a.exact.unwrap_or(false))
            .then_with(|| b.score.cmp(&a.score))
            .then_with(|| a.rel_path.len().cmp(&b.rel_path.len()))
            .then_with(|| a.rel_path.cmp(&b.rel_path))
    });
    let truncated = walk_truncated.load(Ordering::Relaxed) || hits.len() > capped_limit;
    hits.truncate(capped_limit);

    Ok(LocalSearchResult {
        mode: "files".into(),
        root: root_str,
        engine: "rust-ignore".into(),
        took_ms: started.elapsed().as_millis() as u64,
        truncated,
        file_hits: Some(hits),
        content_hits: None,
    })
}

pub fn local_search_content_sync(
    root: &str,
    query: &str,
    limit: Option<usize>,
    case_sensitive: Option<bool>,
    include_hidden: Option<bool>,
) -> Result<LocalSearchResult, String> {
    use grep_matcher::Matcher;
    use grep_regex::RegexMatcherBuilder;
    use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
    use ignore::{WalkBuilder, WalkState};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    let started = std::time::Instant::now();
    let cfg_dir = crate::hostd_config_dir();
    let (real_root, real_cfg) = resolve_safe_search_root(root, cfg_dir.as_deref())?;
    let root_str = real_root.to_string_lossy().into_owned();

    let clean_query: String = query.trim().chars().take(SEARCH_MAX_QUERY_CHARS).collect();
    if clean_query.is_empty() {
        return Ok(LocalSearchResult {
            mode: "content".into(),
            root: root_str,
            engine: "rust-ignore".into(),
            took_ms: 0,
            truncated: false,
            file_hits: None,
            content_hits: Some(Vec::new()),
        });
    }

    let capped_limit = limit
        .unwrap_or(SEARCH_DEFAULT_LIMIT)
        .clamp(1, SEARCH_MAX_LIMIT);
    let want_case_sensitive = case_sensitive.unwrap_or(false);
    let show_hidden = include_hidden.unwrap_or(false);
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, SEARCH_THREADS_CAP))
        .unwrap_or(4);

    let matcher = Arc::new(
        RegexMatcherBuilder::new()
            .fixed_strings(true)
            .case_insensitive(!want_case_sensitive)
            .build(&clean_query)
            .map_err(|e| format!("构建搜索模式失败：{e}"))?,
    );

    let total_hits = Arc::new(AtomicUsize::new(0));
    let truncated_flag = Arc::new(AtomicBool::new(false));
    let collected: Arc<Mutex<Vec<LocalSearchContentHit>>> = Arc::new(Mutex::new(Vec::new()));

    struct ContentSink<'a, M: Matcher> {
        matcher: &'a M,
        rel_path: String,
        abs_path: String,
        name: String,
        file_hits: usize,
        capped_limit: usize,
        total_hits: &'a AtomicUsize,
        truncated_flag: &'a AtomicBool,
        out: Vec<LocalSearchContentHit>,
    }

    impl<M: Matcher> Sink for ContentSink<'_, M> {
        type Error = std::io::Error;

        fn matched(
            &mut self,
            _searcher: &Searcher,
            mat: &SinkMatch<'_>,
        ) -> Result<bool, Self::Error> {
            let prev = self.total_hits.fetch_add(1, Ordering::Relaxed);
            if prev >= self.capped_limit {
                self.truncated_flag.store(true, Ordering::Relaxed);
                return Ok(false);
            }
            let raw_bytes = mat.bytes();
            let mut end_trim = raw_bytes.len();
            while end_trim > 0 && matches!(raw_bytes[end_trim - 1], b'\n' | b'\r') {
                end_trim -= 1;
            }
            let trimmed_bytes = &raw_bytes[..end_trim];
            let line_text = String::from_utf8_lossy(trimmed_bytes);
            let (b_start, b_end) = self
                .matcher
                .find(line_text.as_bytes())
                .ok()
                .flatten()
                .map(|m| (m.start(), m.end()))
                .unwrap_or((0, 0));
            let (snippet, column, match_start, match_end) =
                trim_snippet_around_match(&line_text, b_start, b_end);
            self.out.push(LocalSearchContentHit {
                rel_path: self.rel_path.clone(),
                abs_path: self.abs_path.clone(),
                name: self.name.clone(),
                line: mat.line_number().unwrap_or(1),
                column,
                text: snippet,
                match_start,
                match_end,
            });
            self.file_hits += 1;
            if self.file_hits >= SEARCH_MAX_MATCHES_PER_FILE {
                return Ok(false);
            }
            Ok(true)
        }
    }

    let filter_cfg = real_cfg.clone();
    let mut builder = WalkBuilder::new(&real_root);
    builder
        .hidden(!show_hidden)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .max_depth(Some(SEARCH_MAX_WALK_DEPTH))
        .threads(threads)
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            if name == ".git" || name == "node_modules" || is_private_local_component(&name) {
                return false;
            }
            let p = entry.path();
            if is_private_agent_credentials_path(p) {
                return false;
            }
            if let Some(ref cfg) = filter_cfg {
                if p.starts_with(cfg) {
                    return false;
                }
            }
            true
        });

    let root_arc = Arc::new(real_root);
    builder.build_parallel().run(|| {
        let matcher = Arc::clone(&matcher);
        let total_hits = Arc::clone(&total_hits);
        let truncated_flag = Arc::clone(&truncated_flag);
        let collected = Arc::clone(&collected);
        let root_arc = Arc::clone(&root_arc);
        let mut searcher = SearcherBuilder::new()
            .binary_detection(BinaryDetection::quit(b'\x00'))
            .line_number(true)
            .build();

        Box::new(move |entry_res| {
            if total_hits.load(Ordering::Relaxed) >= capped_limit {
                return WalkState::Quit;
            }
            let Ok(entry) = entry_res else {
                return WalkState::Continue;
            };
            if entry.depth() == 0 {
                return WalkState::Continue;
            }
            let Some(ft) = entry.file_type() else {
                return WalkState::Continue;
            };
            if !ft.is_file() {
                return WalkState::Continue;
            }
            let path = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.len() == 0 || meta.len() > SEARCH_MAX_CONTENT_FILE_BYTES {
                    return WalkState::Continue;
                }
            }
            let Ok(rel) = path.strip_prefix(root_arc.as_path()) else {
                return WalkState::Continue;
            };
            let rel_path = rel
                .components()
                .map(|c| c.as_os_str().to_string_lossy())
                .collect::<Vec<_>>()
                .join("/");
            if rel_path.is_empty() {
                return WalkState::Continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let mut sink = ContentSink {
                matcher: matcher.as_ref(),
                rel_path,
                abs_path: path.to_string_lossy().into_owned(),
                name,
                file_hits: 0,
                capped_limit,
                total_hits: total_hits.as_ref(),
                truncated_flag: truncated_flag.as_ref(),
                out: Vec::new(),
            };
            let _ = searcher.search_path(matcher.as_ref(), path, &mut sink);
            if !sink.out.is_empty() {
                if let Ok(mut guard) = collected.lock() {
                    guard.append(&mut sink.out);
                }
            }
            if total_hits.load(Ordering::Relaxed) >= capped_limit {
                WalkState::Quit
            } else {
                WalkState::Continue
            }
        })
    });

    let mut hits = match Arc::try_unwrap(collected) {
        Ok(m) => m.into_inner().unwrap_or_default(),
        Err(arc) => arc.lock().map(|g| g.clone()).unwrap_or_default(),
    };
    hits.sort_by(|a, b| {
        a.rel_path
            .cmp(&b.rel_path)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.column.cmp(&b.column))
    });
    let truncated = truncated_flag.load(Ordering::Relaxed) || hits.len() > capped_limit;
    hits.truncate(capped_limit);

    Ok(LocalSearchResult {
        mode: "content".into(),
        root: root_str,
        engine: "rust-ignore".into(),
        took_ms: started.elapsed().as_millis() as u64,
        truncated,
        file_hits: None,
        content_hits: Some(hits),
    })
}

const LOCAL_LIST_DEFAULT_LIMIT: usize = 500;
const LOCAL_LIST_MAX_LIMIT: usize = 2000;
const LOCAL_LIST_MAX_PATH_LEN: usize = 4096;

/// Exact parity with `FILES_IGNORED` in `packages/protocol/src/index.ts`.
fn is_files_list_ignored_name(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | ".hg"
            | ".svn"
            | "node_modules"
            | ".pnpm-store"
            | "bower_components"
            | ".venv"
            | "venv"
            | "__pycache__"
            | ".mypy_cache"
            | ".pytest_cache"
            | ".ruff_cache"
            | ".tox"
            | "target"
            | "dist"
            | "build"
            | ".next"
            | ".nuxt"
            | ".turbo"
            | ".cache"
            | ".gradle"
            | ".idea"
            | "Pods"
            | "DerivedData"
            | "coverage"
    )
}

/// Natural numeric case-insensitive filename comparison matching
/// `Intl.Collator("en", { numeric: true, sensitivity: "base" })` + code-point tie-breaker.
fn compare_file_names_natural(a: &str, b: &str) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    let mut ai = 0usize;
    let mut bi = 0usize;
    while ai < ab.len() && bi < bb.len() {
        if ab[ai].is_ascii_digit() && bb[bi].is_ascii_digit() {
            let a_start = ai;
            while ai < ab.len() && ab[ai].is_ascii_digit() {
                ai += 1;
            }
            let b_start = bi;
            while bi < bb.len() && bb[bi].is_ascii_digit() {
                bi += 1;
            }
            let a_digits = &ab[a_start..ai];
            let b_digits = &bb[b_start..bi];
            let a_trim = a_digits
                .iter()
                .position(|&c| c != b'0')
                .map(|i| &a_digits[i..])
                .unwrap_or(&b"0"[..]);
            let b_trim = b_digits
                .iter()
                .position(|&c| c != b'0')
                .map(|i| &b_digits[i..])
                .unwrap_or(&b"0"[..]);
            match a_trim.len().cmp(&b_trim.len()).then_with(|| a_trim.cmp(b_trim)) {
                Ordering::Equal => continue,
                non_eq => return non_eq,
            }
        }
        let ac = a[ai..].chars().next().unwrap();
        let bc = b[bi..].chars().next().unwrap();
        ai += ac.len_utf8();
        bi += bc.len_utf8();
        let cmp = ac.to_lowercase().cmp(bc.to_lowercase());
        if cmp != Ordering::Equal {
            return cmp;
        }
    }
    ab.len().cmp(&bb.len()).then_with(|| a.cmp(b))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileListEntry {
    pub name: String,
    pub path: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symlink: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ignored: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub private: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalFileListResult {
    pub root: String,
    pub path: String,
    pub entries: Vec<LocalFileListEntry>,
    pub truncated: bool,
}

pub(crate) fn local_list_files_sync_with_roots(
    cwd: Option<&str>,
    path: Option<&str>,
    hidden: Option<bool>,
    all: Option<bool>,
    limit: Option<usize>,
    cfg_dir: Option<&Path>,
    home_dir: Option<&Path>,
    extra_private_dirs: &[&Path],
) -> Result<LocalFileListResult, String> {
    let cwd_raw = cwd.map(str::trim).unwrap_or("");
    if cwd_raw.is_empty() {
        return Err("NOT_FOUND:这个 agent 没有工作目录".into());
    }
    let expanded_root = expand_home_path(cwd_raw).map_err(|e| format!("NOT_FOUND:{e}"))?;
    if !expanded_root.is_absolute() {
        return Err("NOT_FOUND:这个 agent 没有工作目录".into());
    }
    let real_root = fs::canonicalize(&expanded_root)
        .map_err(|_| "NOT_FOUND:agent 的工作目录已经不在了".to_string())?;

    let real_cfg = cfg_dir.map(|d| fs::canonicalize(d).unwrap_or_else(|_| d.to_path_buf()));
    let mut protected_dirs: Vec<PathBuf> = Vec::new();
    if let Some(home) = home_dir {
        for sub in [
            home.join(".agents").join("credentials"),
            home.join("Library").join("Keychains"),
        ] {
            protected_dirs.push(fs::canonicalize(&sub).unwrap_or(sub));
        }
    }
    for dir in extra_private_dirs {
        protected_dirs.push(fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf()));
    }

    let check_protected_target = |candidate: &Path| -> Result<(), String> {
        if is_private_agent_credentials_path(candidate) {
            return Err("FORBIDDEN:这个文件可能存有密钥，不在这里显示".into());
        }
        if let Some(ref cfg) = real_cfg {
            if candidate.starts_with(cfg) {
                return Err("FORBIDDEN:这是 herdr-pocket 自己的设置目录，不在这里显示".into());
            }
        }
        for pdir in &protected_dirs {
            if candidate.starts_with(pdir) {
                return Err("FORBIDDEN:这个文件可能存有密钥，不在这里显示".into());
            }
        }
        Ok(())
    };

    // Guard the workspace root itself against sensitive/protected directories.
    for comp in real_root.components() {
        if let Component::Normal(seg) = comp {
            if is_private_local_component(&seg.to_string_lossy()) {
                return Err("FORBIDDEN:这个文件可能存有密钥，不在这里显示".into());
            }
        }
    }
    check_protected_target(&real_root)?;

    let raw = path.unwrap_or("").replace('\\', "/");
    if raw.len() > LOCAL_LIST_MAX_PATH_LEN || raw.contains('\0') {
        return Err("BAD_REQUEST:路径不对".into());
    }
    let looks_abs_or_home = raw.starts_with('/')
        || raw == "~"
        || raw.starts_with("~/")
        || (raw.len() >= 2 && raw.as_bytes()[0].is_ascii_alphabetic() && raw.as_bytes()[1] == b':');
    if looks_abs_or_home {
        return Err("BAD_REQUEST:路径要相对于 agent 的工作目录".into());
    }

    let parts: Vec<&str> = raw
        .split('/')
        .filter(|p| !p.is_empty() && *p != ".")
        .collect();
    if parts.contains(&"..") {
        return Err("FORBIDDEN:不能看工作目录以外的文件".into());
    }
    if parts.iter().any(|p| is_private_local_component(p))
        || is_private_agent_credentials_path(&PathBuf::from(parts.join("/")))
    {
        return Err("FORBIDDEN:这个文件可能存有密钥，不在这里显示".into());
    }

    let target_joined = parts.iter().fold(real_root.clone(), |acc, p| acc.join(p));
    let real = fs::canonicalize(&target_joined)
        .map_err(|_| "NOT_FOUND:没有这个文件或目录".to_string())?;
    if !real.starts_with(&real_root) {
        return Err("FORBIDDEN:这个链接指向工作目录以外，不能打开".into());
    }
    if let Ok(rel_from_root) = real.strip_prefix(&real_root) {
        for comp in rel_from_root.components() {
            if let Component::Normal(seg) = comp {
                if is_private_local_component(&seg.to_string_lossy()) {
                    return Err("FORBIDDEN:这个文件可能存有密钥，不在这里显示".into());
                }
            }
        }
    }
    if real != real_root
        && real
            .file_name()
            .is_some_and(|n| is_private_local_component(&n.to_string_lossy()))
    {
        return Err("FORBIDDEN:这个文件可能存有密钥，不在这里显示".into());
    }
    check_protected_target(&real)?;

    let target_meta = fs::metadata(&real).map_err(|_| "NOT_FOUND:没有这个文件或目录".to_string())?;
    if !target_meta.is_dir() {
        return Err("BAD_REQUEST:这不是一个目录".into());
    }

    let rel = parts.join("/");
    let capped_limit = limit
        .unwrap_or(LOCAL_LIST_DEFAULT_LIMIT)
        .clamp(1, LOCAL_LIST_MAX_LIMIT);
    let show_hidden = hidden.unwrap_or(false);
    let show_all = all.unwrap_or(false);

    let rd = fs::read_dir(&real).map_err(|e| format!("FORBIDDEN:读不了这个目录（{e}）"))?;

    struct RawDirent {
        name: String,
        is_dir: bool,
        is_symlink: bool,
        ignored: bool,
        hidden: bool,
    }

    let mut shown: Vec<RawDirent> = Vec::new();
    for entry_res in rd {
        let Ok(entry) = entry_res else { continue };
        let Ok(ft) = entry.file_type() else { continue };
        if !(ft.is_file() || ft.is_dir() || ft.is_symlink()) {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let ignored = is_files_list_ignored_name(&name);
        let is_hidden = name.starts_with('.');
        // Heavy folders follow `all`, whatever their name; other dot files follow `hidden`.
        let keep = if ignored {
            show_all
        } else {
            !is_hidden || show_hidden
        };
        if !keep {
            continue;
        }
        shown.push(RawDirent {
            name,
            is_dir: ft.is_dir(),
            is_symlink: ft.is_symlink(),
            ignored,
            hidden: is_hidden,
        });
    }

    shown.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| compare_file_names_natural(&a.name, &b.name))
    });

    let truncated = shown.len() > capped_limit;
    let mut entries = Vec::with_capacity(shown.len().min(capped_limit));

    for item in shown.into_iter().take(capped_limit) {
        let entry_path = if rel.is_empty() {
            item.name.clone()
        } else {
            format!("{rel}/{}", item.name)
        };
        let full = real.join(&item.name);
        let is_private =
            is_private_local_component(&item.name) || is_private_agent_credentials_path(&full);

        let mut e = LocalFileListEntry {
            name: item.name,
            path: entry_path,
            kind: if item.is_dir { "dir" } else { "file" }.to_string(),
            size: None,
            mtime: None,
            symlink: None,
            hidden: if item.hidden { Some(true) } else { None },
            ignored: if item.ignored { Some(true) } else { None },
            private: if is_private { Some(true) } else { None },
        };

        if item.is_symlink {
            match fs::canonicalize(&full) {
                Ok(target) if target.starts_with(&real_root) => {
                    e.symlink = Some(true);
                }
                _ => {
                    e.kind = "link".to_string();
                    entries.push(e);
                    continue;
                }
            }
        }

        if let Ok(info) = fs::metadata(&full) {
            if info.is_dir() {
                e.kind = "dir".to_string();
            } else {
                e.kind = "file".to_string();
                e.size = Some(info.len());
            }
            e.mtime = Some(file_mtime_ms(&info));
        }

        entries.push(e);
    }

    Ok(LocalFileListResult {
        root: real_root.to_string_lossy().into_owned(),
        path: rel,
        entries,
        truncated,
    })
}

pub fn local_list_files_sync(
    cwd: Option<&str>,
    path: Option<&str>,
    hidden: Option<bool>,
    all: Option<bool>,
    limit: Option<usize>,
) -> Result<LocalFileListResult, String> {
    let cfg_dir = crate::hostd_config_dir();
    let home_dir = crate::home_dir();
    local_list_files_sync_with_roots(
        cwd,
        path,
        hidden,
        all,
        limit,
        cfg_dir.as_deref(),
        home_dir.as_deref(),
        &[],
    )
}

#[tauri::command]
pub async fn local_list_files(
    cwd: Option<String>,
    path: Option<String>,
    hidden: Option<bool>,
    all: Option<bool>,
    limit: Option<usize>,
) -> Result<LocalFileListResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        local_list_files_sync(cwd.as_deref(), path.as_deref(), hidden, all, limit)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_search_files(
    root: String,
    query: String,
    limit: Option<usize>,
    include_hidden: Option<bool>,
) -> Result<LocalSearchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        local_search_files_sync(&root, &query, limit, include_hidden)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_search_content(
    root: String,
    query: String,
    limit: Option<usize>,
    case_sensitive: Option<bool>,
    include_hidden: Option<bool>,
) -> Result<LocalSearchResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        local_search_content_sync(&root, &query, limit, case_sensitive, include_hidden)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_read_file(
    cwd: Option<String>,
    path: String,
    max_bytes: Option<usize>,
    offset: Option<u64>,
    encoding: Option<String>,
) -> Result<LocalFileSlice, String> {
    tauri::async_runtime::spawn_blocking(move || {
        read_local_file_slice_with_encoding_sync(
            cwd.as_deref(),
            &path,
            max_bytes,
            offset,
            encoding.as_deref(),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_write_file(
    cwd: Option<String>,
    path: String,
    content: String,
    encoding: Option<String>,
    expected_mtime: Option<i64>,
    force: Option<bool>,
) -> Result<LocalWriteResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        write_local_file_sync(
            cwd.as_deref(),
            &path,
            &content,
            encoding.as_deref(),
            expected_mtime,
            force.unwrap_or(false),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

fn opener_path_string(path: &std::path::Path) -> String {
    let raw = path.display().to_string();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    raw
}

#[tauri::command]
pub async fn local_reveal_in_folder(cwd: Option<String>, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let canon = resolve_safe_local_reveal_target(cwd.as_deref(), &path)?;
        if canon.is_dir() {
            return tauri_plugin_opener::open_path(opener_path_string(&canon), None::<&str>)
                .map_err(|e| format!("无法打开所在目录：{e}"));
        }
        if let Err(reveal_err) = tauri_plugin_opener::reveal_item_in_dir(&canon) {
            if let Some(parent) = canon.parent() {
                return tauri_plugin_opener::open_path(opener_path_string(parent), None::<&str>)
                    .map_err(|open_err| format!("无法打开所在目录：{open_err}"));
            }
            return Err(format!("无法在目录中显示文件：{reveal_err}"));
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("无法打开所在目录：{e}"))?
}

#[tauri::command]
pub async fn local_open_file(cwd: Option<String>, path: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let canon = resolve_safe_local_reveal_target(cwd.as_deref(), &path)?;
        tauri_plugin_opener::open_path(opener_path_string(&canon), None::<&str>)
            .map_err(|e| format!("无法用系统默认应用打开：{e}"))
    })
    .await
    .map_err(|e| format!("无法用系统默认应用打开：{e}"))?
}

#[tauri::command]
pub async fn local_agent_btw(
    req: crate::local_btw::LocalBtwRequest,
) -> Result<crate::local_btw::LocalBtwResponse, String> {
    crate::local_btw::run_local_agent_btw(req).await
}

#[tauri::command]
pub fn voice_ai_state() -> crate::voice_ai::VoiceAiState {
    crate::voice_ai::current_state()
}

#[tauri::command]
pub fn voice_ai_set_config(
    changes: crate::voice_ai::VoiceAiConfigPatch,
) -> Result<crate::voice_ai::VoiceAiState, String> {
    crate::voice_ai::set_config(changes)
}

#[tauri::command]
pub async fn voice_ai_download(
    app: AppHandle,
    tier: String,
) -> Result<crate::voice_ai::VoiceAiState, String> {
    crate::voice_ai::download_tier(&app, &tier).await
}

#[tauri::command]
pub fn voice_ai_cancel_download() -> bool {
    crate::voice_ai::cancel_download()
}

#[tauri::command]
pub async fn voice_ai_benchmark() -> Result<crate::voice_ai::VoiceAiBenchmarkResult, String> {
    tauri::async_runtime::spawn_blocking(crate::voice_ai::benchmark_device)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn voice_ai_start_enroll(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::voice_ai::start_enroll(app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn voice_ai_finish_enroll() -> Result<crate::voice_ai::VoiceAiEnrollResult, String> {
    tauri::async_runtime::spawn_blocking(crate::voice_ai::finish_enroll)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn voice_ai_cancel_enroll() -> bool {
    crate::voice_ai::cancel_enroll()
}

#[tauri::command]
pub fn voice_ai_clear_voiceprint() -> Result<crate::voice_ai::VoiceAiState, String> {
    crate::voice_ai::clear_voiceprint()
}

#[tauri::command]
pub fn voice_ai_export_voiceprint() -> Result<Option<serde_json::Value>, String> {
    crate::voice_ai::export_voiceprint()
}

#[tauri::command]
pub fn voice_ai_import_voiceprint(
    payload: serde_json::Value,
) -> Result<crate::voice_ai::VoiceAiState, String> {
    crate::voice_ai::import_voiceprint(payload)
}

#[tauri::command]
pub async fn voice_ai_enroll_from_pcm(
    pcm_base64: String,
) -> Result<crate::voice_ai::VoiceAiEnrollResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = crate::local_term::base64_decode(pcm_base64.as_bytes())
            .ok_or_else(|| "音频数据编码无效".to_string())?;
        crate::voice_ai::enroll_from_pcm_bytes(&bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn voice_ai_start_test(
    app: AppHandle,
    threshold: Option<f32>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::voice_ai::start_test(app, threshold))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn voice_ai_preview_process(
    pcm_base64: String,
) -> Result<crate::voice_ai::VoiceAiPreviewResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = crate::local_term::base64_decode(pcm_base64.as_bytes())
            .ok_or_else(|| "音频数据编码无效".to_string())?;
        crate::voice_ai::preview_process_pcm_bytes(&bytes)
    })
    .await
    .map_err(|e| e.to_string())?
}

struct PreviewLiveSession {
    proc: crate::voice_ai::LiveCallProcessor,
    rem: Vec<i16>,
}

static PREVIEW_DSP_PROC: std::sync::OnceLock<std::sync::Mutex<Option<PreviewLiveSession>>> =
    std::sync::OnceLock::new();
static PREVIEW_DSP_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn preview_dsp_cell() -> &'static std::sync::Mutex<Option<PreviewLiveSession>> {
    PREVIEW_DSP_PROC.get_or_init(|| std::sync::Mutex::new(None))
}

pub(crate) fn close_voice_preview_dsp_sync() {
    PREVIEW_DSP_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let prev = preview_dsp_cell().lock().ok().and_then(|mut g| g.take());
    drop(prev);
}

#[tauri::command]
pub async fn voice_ai_preview_live_open() -> crate::voice_ai::VoiceAiPreviewLiveInfo {
    let gen = PREVIEW_DSP_GEN
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        .wrapping_add(1);
    let prev = preview_dsp_cell().lock().ok().and_then(|mut g| g.take());
    let (proc, info) = tauri::async_runtime::spawn_blocking(move || {
        drop(prev);
        crate::voice_ai::preview_live_open_processor()
    })
    .await
    .unwrap_or_else(|_| crate::voice_ai::preview_live_open_processor());

    if PREVIEW_DSP_GEN.load(std::sync::atomic::Ordering::SeqCst) != gen {
        std::thread::spawn(move || drop(proc));
        return crate::voice_ai::VoiceAiPreviewLiveInfo {
            active: false,
            used_dpdf: false,
            used_tse: false,
            sv_active: false,
            engine_label: String::new(),
        };
    }

    if let Ok(mut guard) = preview_dsp_cell().lock() {
        *guard = Some(PreviewLiveSession {
            proc,
            rem: Vec::with_capacity(640),
        });
    } else {
        std::thread::spawn(move || drop(proc));
    }
    info
}

#[tauri::command]
pub async fn voice_ai_preview_live_process(
    pcm_base64: String,
) -> Result<crate::voice_ai::VoiceAiPreviewLiveChunk, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = crate::local_term::base64_decode(pcm_base64.as_bytes())
            .ok_or_else(|| "音频数据编码无效".to_string())?;
        let usable_bytes = bytes.len().min(MAX_DSP_INPUT_BYTES) & !1;
        if usable_bytes == 0 {
            return Ok(crate::voice_ai::VoiceAiPreviewLiveChunk {
                pcm_base64: String::new(),
                level: 0.0,
                suppressed: false,
            });
        }
        let mut guard = preview_dsp_cell()
            .lock()
            .map_err(|_| "试听 DSP 处理器忙".to_string())?;
        let Some(sess) = guard.as_mut() else {
            return Ok(crate::voice_ai::VoiceAiPreviewLiveChunk {
                pcm_base64: String::new(),
                level: 0.0,
                suppressed: false,
            });
        };
        for chunk in bytes[..usable_bytes].chunks_exact(2) {
            sess.rem.push(i16::from_le_bytes([chunk[0], chunk[1]]));
        }
        let full_frames = sess.rem.len() / 320;
        if full_frames == 0 {
            return Ok(crate::voice_ai::VoiceAiPreviewLiveChunk {
                pcm_base64: String::new(),
                level: 0.0,
                suppressed: sess.proc.is_suppressing(),
            });
        }
        let consume = full_frames * 320;
        let mut out_bytes = Vec::with_capacity(consume * 2);
        let mut sq_sum = 0.0f64;
        let mut suppressed = false;
        for frame in sess.rem[..consume].chunks_exact(320) {
            let (out_frame, _lvl) = sess.proc.process_frame_320(frame);
            if sess.proc.is_suppressing() {
                suppressed = true;
            }
            for &s in &out_frame {
                let f = f64::from(s) / 32768.0;
                sq_sum += f * f;
                out_bytes.extend_from_slice(&s.to_le_bytes());
            }
        }
        sess.rem.drain(..consume);
        let raw_lvl = ((sq_sum / (consume as f64)).sqrt() as f32) * 4.0;
        let level = if raw_lvl.is_finite() {
            raw_lvl.clamp(0.0, 1.0)
        } else {
            0.0
        };
        Ok(crate::voice_ai::VoiceAiPreviewLiveChunk {
            pcm_base64: crate::local_term::base64_encode(&out_bytes),
            level,
            suppressed,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn voice_ai_preview_live_close() {
    PREVIEW_DSP_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let prev = preview_dsp_cell().lock().ok().and_then(|mut g| g.take());
    if let Some(p) = prev {
        let _ = tauri::async_runtime::spawn_blocking(move || drop(p)).await;
    }
}

#[tauri::command]
pub fn voice_ai_stop_test() -> bool {
    crate::voice_ai::stop_test()
}

#[tauri::command]
pub async fn voice_call_mic_start(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::voice::start_live_call_mic(&app))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn voice_call_mic_stop(app: AppHandle) {
    let _ = tauri::async_runtime::spawn_blocking(move || {
        crate::voice::stop_live_call_mic();
        if !crate::voice::is_call_active() {
            crate::mainwin::set_voice_call_active(&app, false);
        }
    })
    .await;
}

#[tauri::command]
pub fn voice_call_mic_set_muted(app: AppHandle, muted: bool) {
    crate::voice::set_live_call_mic_muted(&app, muted);
}

#[tauri::command]
pub fn voice_hud_sync(app: AppHandle, state: Value) {
    crate::voice::sync_call_hud(&app, state);
}

#[tauri::command]
pub fn voice_hud_hide(app: AppHandle) {
    crate::voice::hide_call_hud(&app);
}

#[tauri::command]
pub fn window_start_dragging(app: AppHandle) {
    crate::mainwin::start_dragging(&app);
}

#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) {
    crate::mainwin::toggle_maximize(&app);
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCallDspInfo {
    pub active: bool,
    pub badge: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceCallDspChunk {
    pub pcm_base64: String,
    pub level: f32,
}

const MAX_DSP_INPUT_BYTES: usize = 320_000;

static CALL_DSP_PROC: std::sync::OnceLock<
    std::sync::Mutex<Option<crate::voice_ai::LiveCallProcessor>>,
> = std::sync::OnceLock::new();
static CALL_DSP_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn call_dsp_cell() -> &'static std::sync::Mutex<Option<crate::voice_ai::LiveCallProcessor>> {
    CALL_DSP_PROC.get_or_init(|| std::sync::Mutex::new(None))
}

pub(crate) fn close_voice_call_dsp_sync() {
    CALL_DSP_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let prev = call_dsp_cell().lock().ok().and_then(|mut g| g.take());
    drop(prev);
}

pub(crate) fn close_voice_call_dsp_bg() {
    CALL_DSP_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let prev = call_dsp_cell().lock().ok().and_then(|mut g| g.take());
    if let Some(p) = prev {
        std::thread::spawn(move || drop(p));
    }
}

fn process_pcm_bytes_with_processor(
    proc: Option<&mut crate::voice_ai::LiveCallProcessor>,
    bytes: &[u8],
) -> VoiceCallDspChunk {
    let usable_bytes = bytes.len().min(MAX_DSP_INPUT_BYTES) & !1;
    if usable_bytes == 0 {
        return VoiceCallDspChunk {
            pcm_base64: String::new(),
            level: 0.0,
        };
    }
    let samples: Vec<i16> = bytes[..usable_bytes]
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]))
        .collect();

    let out_samples: Vec<i16> = if let Some(p) = proc {
        let mut out = Vec::with_capacity(samples.len());
        let mut idx = 0usize;
        while idx + 320 <= samples.len() {
            let (frame, _lvl) = p.process_frame_320(&samples[idx..idx + 320]);
            out.extend_from_slice(&frame);
            idx += 320;
        }
        if idx < samples.len() {
            let rem = samples.len() - idx;
            let mut padded = [0i16; 320];
            padded[..rem].copy_from_slice(&samples[idx..]);
            let (frame, _lvl) = p.process_frame_320(&padded);
            out.extend_from_slice(&frame[..rem]);
        }
        out
    } else {
        samples
    };

    let mut sq_sum = 0.0f64;
    let mut out_bytes = Vec::with_capacity(out_samples.len() * 2);
    for &s in &out_samples {
        let f = f64::from(s) / 32768.0;
        sq_sum += f * f;
        out_bytes.extend_from_slice(&s.to_le_bytes());
    }
    let raw_lvl = if out_samples.is_empty() {
        0.0
    } else {
        ((sq_sum / (out_samples.len() as f64)).sqrt() as f32) * 4.0
    };
    let level = if raw_lvl.is_finite() {
        raw_lvl.clamp(0.0, 1.0)
    } else {
        0.0
    };
    VoiceCallDspChunk {
        pcm_base64: crate::local_term::base64_encode(&out_bytes),
        level,
    }
}

#[tauri::command]
pub async fn voice_call_dsp_open() -> VoiceCallDspInfo {
    let gen = CALL_DSP_GEN
        .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        .wrapping_add(1);
    let prev = call_dsp_cell().lock().ok().and_then(|mut g| g.take());
    let (active, proc_opt, badge) = tauri::async_runtime::spawn_blocking(move || {
        drop(prev);
        crate::voice_ai::voice_call_dsp_open_processor()
    })
    .await
    .unwrap_or((false, None, None));

    if CALL_DSP_GEN.load(std::sync::atomic::Ordering::SeqCst) != gen {
        if let Some(p) = proc_opt {
            std::thread::spawn(move || drop(p));
        }
        return VoiceCallDspInfo {
            active: false,
            badge: None,
        };
    }

    if let Ok(mut guard) = call_dsp_cell().lock() {
        *guard = proc_opt;
    } else if let Some(p) = proc_opt {
        std::thread::spawn(move || drop(p));
    }
    VoiceCallDspInfo { active, badge }
}

#[tauri::command]
pub async fn voice_call_dsp_process(pcm_base64: String) -> Result<VoiceCallDspChunk, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = crate::local_term::base64_decode(pcm_base64.as_bytes())
            .ok_or_else(|| "音频数据编码无效".to_string())?;
        let mut guard = call_dsp_cell()
            .lock()
            .map_err(|_| "语音 DSP 处理器忙".to_string())?;
        Ok(process_pcm_bytes_with_processor(guard.as_mut(), &bytes))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn voice_call_dsp_close() {
    CALL_DSP_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let prev = call_dsp_cell().lock().ok().and_then(|mut g| g.take());
    if let Some(p) = prev {
        let _ = tauri::async_runtime::spawn_blocking(move || drop(p)).await;
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OsModifierState {
    pub supported: bool,
    pub meta: bool,
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
}

#[tauri::command]
pub fn query_traffic_light_metrics(app: AppHandle) -> crate::mainwin::TrafficLightMetrics {
    crate::mainwin::query_traffic_light_metrics(&app)
}

#[cfg(any(target_os = "macos", test))]
fn resolve_macos_modifier_state<F>(
    ns_meta: bool,
    ns_ctrl: bool,
    ns_alt: bool,
    ns_shift: bool,
    hid_flags: u64,
    mut hid_key_down: F,
) -> OsModifierState
where
    F: FnMut(u16) -> bool,
{
    const HID_FLAG_SHIFT: u64 = 0x0002_0000;
    const HID_FLAG_CTRL: u64 = 0x0004_0000;
    const HID_FLAG_ALT: u64 = 0x0008_0000;
    const HID_FLAG_CMD: u64 = 0x0010_0000;
    // Combine hardware HID driver modifier flags (supports remapped CapsLock/Option->Cmd without Input Monitoring)
    // with hardware HID key codes (`HIDSystemState`), strictly rejecting synthetic session-only events
    // (e.g. Chatterfly / WeType voice paste via CombinedSessionState).
    let meta = ns_meta && ((hid_flags & HID_FLAG_CMD) != 0 || hid_key_down(55) || hid_key_down(54));
    let ctrl = ns_ctrl && ((hid_flags & HID_FLAG_CTRL) != 0 || hid_key_down(59) || hid_key_down(62));
    let alt = ns_alt && ((hid_flags & HID_FLAG_ALT) != 0 || hid_key_down(58) || hid_key_down(61));
    let shift = ns_shift && ((hid_flags & HID_FLAG_SHIFT) != 0 || hid_key_down(56) || hid_key_down(60));
    OsModifierState {
        supported: true,
        meta,
        ctrl,
        alt,
        shift,
    }
}

#[tauri::command]
pub fn query_os_modifiers() -> OsModifierState {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSEvent, NSEventModifierFlags};
        #[link(name = "CoreGraphics", kind = "framework")]
        extern "C" {
            fn CGEventSourceKeyState(state_id: i32, key: u16) -> bool;
            fn CGEventSourceFlagsState(state_id: i32) -> u64;
        }
        const HID_SYSTEM_STATE: i32 = 1; // kCGEventSourceStateHIDSystemState
        let ns_flags = NSEvent::modifierFlags_class();
        let hid_flags = unsafe { CGEventSourceFlagsState(HID_SYSTEM_STATE) };
        let hid_down = |k: u16| unsafe { CGEventSourceKeyState(HID_SYSTEM_STATE, k) };
        return resolve_macos_modifier_state(
            ns_flags.contains(NSEventModifierFlags::Command),
            ns_flags.contains(NSEventModifierFlags::Control),
            ns_flags.contains(NSEventModifierFlags::Option),
            ns_flags.contains(NSEventModifierFlags::Shift),
            hid_flags,
            hid_down,
        );
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
            GetAsyncKeyState, VK_CONTROL, VK_LWIN, VK_MENU, VK_RWIN, VK_SHIFT,
        };
        let down = |vk: u16| (unsafe { GetAsyncKeyState(i32::from(vk)) } as u16 & 0x8000) != 0;
        return OsModifierState {
            supported: true,
            meta: down(VK_LWIN) || down(VK_RWIN),
            ctrl: down(VK_CONTROL),
            alt: down(VK_MENU),
            shift: down(VK_SHIFT),
        };
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        OsModifierState {
            supported: false,
            meta: false,
            ctrl: false,
            alt: false,
            shift: false,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectTunnelInfo {
    pub local_port: u16,
    pub remote_addr: String,
}

type TunnelSlot = std::sync::Arc<Mutex<Option<std::net::TcpStream>>>;
type TunnelEntry = (u16, TunnelSlot);

fn direct_tunnels() -> &'static Mutex<HashMap<(std::net::IpAddr, u16), TunnelEntry>> {
    static MAP: OnceLock<Mutex<HashMap<(std::net::IpAddr, u16), TunnelEntry>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pipe_bidirectional(client: std::net::TcpStream, upstream: std::net::TcpStream) {
    use std::net::Shutdown;
    let Ok(mut c_in) = client.try_clone() else {
        return;
    };
    let Ok(mut u_out) = upstream.try_clone() else {
        return;
    };
    let mut u_in = upstream;
    let mut c_out = client;
    let t1 = std::thread::spawn(move || {
        let _ = std::io::copy(&mut c_in, &mut u_out);
        let _ = u_out.shutdown(Shutdown::Write);
    });
    let _ = std::io::copy(&mut u_in, &mut c_out);
    let _ = c_out.shutdown(Shutdown::Write);
    let _ = t1.join();
}

fn ensure_tunnel_listener(
    ip: std::net::IpAddr,
    port: u16,
    prewarmed: std::net::TcpStream,
) -> Result<u16, String> {
    use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
    use std::sync::Arc;
    use std::time::Duration;

    let mut map = direct_tunnels()
        .lock()
        .map_err(|_| "direct tunnel map poisoned".to_string())?;
    if let Some((local_port, slot)) = map.get(&(ip, port)) {
        if let Ok(mut guard) = slot.lock() {
            *guard = Some(prewarmed);
        }
        return Ok(*local_port);
    }

    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| format!("bind local tunnel failed: {e}"))?;
    let local_port = listener
        .local_addr()
        .map_err(|e| format!("read tunnel port failed: {e}"))?
        .port();
    let slot: TunnelSlot = Arc::new(Mutex::new(Some(prewarmed)));
    let slot_bg = Arc::clone(&slot);
    let remote = SocketAddr::new(ip, port);

    std::thread::spawn(move || {
        for conn in listener.incoming() {
            let Ok(client) = conn else { continue };
            let _ = client.set_nodelay(true);
            let ready = slot_bg.lock().ok().and_then(|mut g| g.take());
            std::thread::spawn(move || {
                let upstream = match ready {
                    Some(s) => s,
                    None => match TcpStream::connect_timeout(&remote, Duration::from_millis(2500)) {
                        Ok(s) => {
                            let _ = s.set_nodelay(true);
                            s
                        }
                        Err(_) => {
                            let _ = client.shutdown(Shutdown::Both);
                            return;
                        }
                    },
                };
                pipe_bidirectional(client, upstream);
            });
        }
    });

    map.insert((ip, port), (local_port, slot));
    Ok(local_port)
}

fn probe_direct_http_host(
    sa: &std::net::SocketAddr,
    expected_host_id: Option<&str>,
) -> Result<(), String> {
    use std::io::{ErrorKind, Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;

    let mut probe =
        TcpStream::connect_timeout(sa, Duration::from_millis(1800)).map_err(|e| format!("{sa}: {e}"))?;
    let _ = probe.set_nodelay(true);
    let _ = probe.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = probe.set_write_timeout(Some(Duration::from_millis(1200)));
    probe
        .write_all(b"GET /v1/direct-ping HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .map_err(|e| format!("{sa} probe write: {e}"))?;

    let mut buf = [0u8; 512];
    let mut len = 0usize;
    loop {
        match probe.read(&mut buf[len..]) {
            Ok(0) => break,
            Ok(n) => {
                len += n;
                if len == buf.len() || buf[..len].windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::TimedOut => break,
            Err(e) => return Err(format!("{sa} probe read: {e}")),
        }
    }

    let text = String::from_utf8_lossy(&buf[..len]);
    if !text.starts_with("HTTP/1.") {
        return Err(format!("{sa}: not a direct HTTP responder"));
    }
    if let Some(want) = expected_host_id.map(str::trim).filter(|s| !s.is_empty()) {
        for line in text.lines().skip(1) {
            let trimmed = line.trim_end_matches('\r');
            if trimmed.is_empty() {
                break;
            }
            if let Some((k, v)) = trimmed.split_once(':') {
                if k.trim().eq_ignore_ascii_case("x-pocket-host") {
                    let got = v.trim();
                    if got != want {
                        return Err(format!("{sa}: host mismatch (expected {want}, got {got})"));
                    }
                    break;
                }
            }
        }
    }
    Ok(())
}

pub fn open_direct_tunnel_blocking(
    addrs: Vec<String>,
    port: u16,
    expected_host_id: Option<String>,
) -> Result<DirectTunnelInfo, String> {
    use std::net::{IpAddr, SocketAddr, TcpStream};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    if port == 0 {
        return Err("invalid direct port".into());
    }
    let mut ips: Vec<IpAddr> = Vec::new();
    for raw in addrs {
        if let Ok(ip) = raw.trim().parse::<IpAddr>() {
            if !ips.contains(&ip) {
                ips.push(ip);
                if ips.len() >= 8 {
                    break;
                }
            }
        }
    }
    if ips.is_empty() {
        return Err("no valid direct IP candidates".into());
    }

    let (tx, rx) = mpsc::channel::<Result<(IpAddr, TcpStream), String>>();
    let total = ips.len();
    for ip in ips {
        let tx_i = tx.clone();
        let want_host = expected_host_id.clone();
        std::thread::spawn(move || {
            let sa = SocketAddr::new(ip, port);
            let res = probe_direct_http_host(&sa, want_host.as_deref()).and_then(|()| {
                TcpStream::connect_timeout(&sa, Duration::from_millis(1500))
                    .map(|s| {
                        let _ = s.set_nodelay(true);
                        (ip, s)
                    })
                    .map_err(|e| format!("{ip}: {e}"))
            });
            let _ = tx_i.send(res);
        });
    }
    drop(tx);

    let deadline = Instant::now() + Duration::from_millis(3200);
    let mut last_err = String::from("direct HTTP probe timed out");
    for _ in 0..total {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            break;
        }
        match rx.recv_timeout(rem) {
            Ok(Ok((ip, stream))) => {
                let local_port = ensure_tunnel_listener(ip, port, stream)?;
                return Ok(DirectTunnelInfo {
                    local_port,
                    remote_addr: ip.to_string(),
                });
            }
            Ok(Err(e)) => {
                last_err = e;
            }
            Err(_) => break,
        }
    }
    Err(last_err)
}

#[tauri::command]
pub async fn open_direct_tunnel(
    addrs: Vec<String>,
    port: u16,
    expected_host_id: Option<String>,
) -> Result<DirectTunnelInfo, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = tx.send(open_direct_tunnel_blocking(addrs, port, expected_host_id));
    });
    rx.await
        .map_err(|_| "direct tunnel worker aborted".to_string())?
}

/// What the desktop needs to open a loopback direct link to this computer's hostd without the relay.
/// The token never leaves this process except back to our own webview; it is never logged.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalDirectBootstrap {
    host_id: String,
    port: u16,
    token: String,
}

/// Parses `hostd-direct.json` (`{ hostId, port, token, pid, updatedAt }`, written 0600 by hostd).
/// Rejects anything malformed: a 64-hex-char token, a non-zero port and a sane host id are required.
pub(crate) fn parse_local_direct_bootstrap(raw: &str) -> Option<LocalDirectBootstrap> {
    let v: Value = serde_json::from_str(raw).ok()?;
    let host_id = v.get("hostId").and_then(Value::as_str)?.trim().to_string();
    if host_id.is_empty()
        || host_id.len() > 128
        || !host_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | ':'))
    {
        return None;
    }
    let port = v.get("port").and_then(Value::as_u64)?;
    if port == 0 || port > u64::from(u16::MAX) {
        return None;
    }
    let token = v.get("token").and_then(Value::as_str)?.to_string();
    if token.len() != 64 || !token.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    Some(LocalDirectBootstrap {
        host_id,
        port: port as u16,
        token,
    })
}

pub(crate) fn read_local_direct_bootstrap(dir: &Path) -> Option<LocalDirectBootstrap> {
    let path = dir.join("hostd-direct.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // Only trust a file other users cannot have written or read (same model as hostd-browser.json).
        let meta = fs::metadata(&path).ok()?;
        if meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return None;
        }
    }
    let raw = fs::read_to_string(&path).ok()?;
    parse_local_direct_bootstrap(&raw)
}

/// Reads `~/.config/herdr-pocket/hostd-direct.json` so the webview can dial `127.0.0.1` directly.
#[tauri::command]
pub fn local_direct_bootstrap() -> Option<LocalDirectBootstrap> {
    let dir = crate::hostd_config_dir()?;
    read_local_direct_bootstrap(&dir)
}

#[cfg(test)]
mod tests {
    use super::{
        is_sums_url, issue_local_preview_url, issue_mem_html_preview_url,
        open_direct_tunnel_blocking, parse_local_direct_bootstrap,
        process_pcm_bytes_with_processor, query_os_modifiers, read_local_direct_bootstrap,
        read_local_file_slice_sync, read_local_file_sync, resolve_macos_modifier_state,
        resolve_safe_local_file, resolve_safe_local_reveal_target,
        resolve_safe_local_reveal_target_with_cfg_dir,
    };

    #[test]
    fn query_os_modifiers_reports_platform_support() {
        let st = query_os_modifiers();
        #[cfg(any(target_os = "macos", windows))]
        assert!(st.supported);
        #[cfg(not(any(target_os = "macos", windows)))]
        assert!(!st.supported);
    }

    #[test]
    fn resolve_macos_modifier_state_rejects_synthetic_session_command_without_hid() {
        // Synthetic Chatterfly / WeType voice paste sets NSEvent::Command in session state
        // while hardware HID flags and HID key states are all released -> MUST report meta=false.
        let synthetic = resolve_macos_modifier_state(true, false, false, false, 0, |_| false);
        assert!(synthetic.supported);
        assert!(!synthetic.meta);
        assert!(!synthetic.ctrl);
        assert!(!synthetic.alt);
        assert!(!synthetic.shift);

        // Physical left Command keycode (55) on HIDSystemState -> meta=true.
        let phys_left = resolve_macos_modifier_state(true, false, false, false, 0, |k| k == 55);
        assert!(phys_left.meta);

        // Physical right Command keycode (54) on HIDSystemState -> meta=true.
        let phys_right = resolve_macos_modifier_state(true, false, false, false, 0, |k| k == 54);
        assert!(phys_right.meta);

        // Remapped CapsLock/Option -> Command reports HID driver flag bit 0x0010_0000 -> meta=true.
        let remapped =
            resolve_macos_modifier_state(true, false, false, false, 0x0010_0000, |_| false);
        assert!(remapped.meta);

        // All modifiers require both NSEvent active and HID hardware confirmation.
        let all_hid =
            resolve_macos_modifier_state(true, true, true, true, 0x001E_0000, |_| false);
        assert!(all_hid.meta && all_hid.ctrl && all_hid.alt && all_hid.shift);
        let stale_hid_only =
            resolve_macos_modifier_state(false, false, false, false, 0x001E_0000, |_| true);
        assert!(
            !stale_hid_only.meta
                && !stale_hid_only.ctrl
                && !stale_hid_only.alt
                && !stale_hid_only.shift
        );
    }

    #[test]
    fn resolve_safe_local_reveal_target_accepts_files_and_dirs_and_blocks_private_paths() {
        let base = std::env::temp_dir().join(format!("hp-cmd-reveal-{}", std::process::id()));
        let cfg_dir =
            std::env::temp_dir().join(format!("hp-cmd-reveal-cfg-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&cfg_dir);
        std::fs::create_dir_all(base.join("dist")).unwrap();
        std::fs::create_dir_all(base.join("src")).unwrap();
        std::fs::create_dir_all(base.join(".ssh")).unwrap();
        std::fs::create_dir_all(&cfg_dir).unwrap();

        std::fs::write(base.join("dist/app.ipa"), b"PK\x03\x04").unwrap();
        std::fs::write(base.join("dist/installer.dmg"), b"koly").unwrap();
        std::fs::write(base.join("src/hello.ts"), "export const ok = true;\n").unwrap();
        std::fs::write(base.join(".env"), "SECRET=1\n").unwrap();
        std::fs::write(base.join(".env.local"), "SECRET=2\n").unwrap();
        std::fs::write(base.join(".ssh/id_rsa"), "PRIVATE").unwrap();
        std::fs::write(base.join(".ssh/config"), "Host *").unwrap();
        std::fs::write(cfg_dir.join("hostd.json"), "{}").unwrap();

        let cwd = base.to_string_lossy().into_owned();

        let ipa = resolve_safe_local_reveal_target(Some(&cwd), "dist/app.ipa").unwrap();
        assert_eq!(ipa, std::fs::canonicalize(base.join("dist/app.ipa")).unwrap());

        let dmg = resolve_safe_local_reveal_target(Some(&cwd), "dist/installer.dmg").unwrap();
        assert_eq!(
            dmg,
            std::fs::canonicalize(base.join("dist/installer.dmg")).unwrap()
        );

        let ts = resolve_safe_local_reveal_target(Some(&cwd), "src/hello.ts").unwrap();
        assert_eq!(ts, std::fs::canonicalize(base.join("src/hello.ts")).unwrap());

        let dir = resolve_safe_local_reveal_target(Some(&cwd), "dist").unwrap();
        assert_eq!(dir, std::fs::canonicalize(base.join("dist")).unwrap());
        assert!(resolve_safe_local_file(Some(&cwd), "dist").is_err());

        let abs_ipa =
            resolve_safe_local_reveal_target(None, &base.join("dist/app.ipa").to_string_lossy())
                .unwrap();
        assert_eq!(abs_ipa, ipa);

        assert!(resolve_safe_local_reveal_target(Some(&cwd), ".env").is_err());
        assert!(resolve_safe_local_reveal_target(Some(&cwd), ".env.local").is_err());
        assert!(resolve_safe_local_reveal_target(Some(&cwd), ".ssh/id_rsa").is_err());
        assert!(resolve_safe_local_reveal_target(Some(&cwd), ".ssh/config").is_err());
        assert!(resolve_safe_local_reveal_target(Some(&cwd), ".ssh").is_err());
        assert!(resolve_safe_local_reveal_target(Some(&cwd), "dist/missing.ipa").is_err());

        let cfg_dir_err = resolve_safe_local_reveal_target_with_cfg_dir(
            None,
            &cfg_dir.to_string_lossy(),
            Some(&cfg_dir),
        )
        .unwrap_err();
        assert!(cfg_dir_err.contains("设置目录"), "{cfg_dir_err}");

        let cfg_file_err = resolve_safe_local_reveal_target_with_cfg_dir(
            None,
            &cfg_dir.join("hostd.json").to_string_lossy(),
            Some(&cfg_dir),
        )
        .unwrap_err();
        assert!(cfg_file_err.contains("设置目录"), "{cfg_file_err}");

        if let Some(real_cfg) = crate::hostd_config_dir().filter(|p| p.exists()) {
            let err =
                resolve_safe_local_reveal_target(None, &real_cfg.to_string_lossy()).unwrap_err();
            assert!(err.contains("设置目录"), "{err}");
        }

        let _ = std::fs::remove_dir_all(&base);
        let _ = std::fs::remove_dir_all(&cfg_dir);
    }

    #[test]
    fn reads_local_text_image_and_blocks_private_files() {
        let dir = std::env::temp_dir().join(format!("hp-cmd-read-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::write(dir.join("src/hello.ts"), "export const n = 1;\n").unwrap();
        std::fs::write(dir.join(".env"), "SECRET=1").unwrap();
        std::fs::write(
            dir.join("pic.png"),
            [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
        )
        .unwrap();

        let txt = read_local_file_sync(Some(&dir.to_string_lossy()), "src/hello.ts", None).unwrap();
        assert_eq!(txt.path, "src/hello.ts");
        assert_eq!(txt.language.as_deref(), Some("ts"));
        assert_eq!(txt.text.as_deref(), Some("export const n = 1;\n"));
        assert!(!txt.binary);

        let img = read_local_file_sync(None, &dir.join("pic.png").to_string_lossy(), None).unwrap();
        assert_eq!(img.mime.as_deref(), Some("image/png"));
        assert!(img.binary);
        assert!(img.base64.is_some());

        assert!(read_local_file_sync(Some(&dir.to_string_lossy()), ".env", None).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolves_bare_filename_into_workspace_subdirectory_and_excludes_ignored_and_private() {
        let dir = std::env::temp_dir().join(format!("hp-cmd-bare-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("docs")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(dir.join("secrets")).unwrap();

        std::fs::write(
            dir.join("docs/external-delivery-sequence.html"),
            "<!doctype html><html><body>ok</body></html>",
        )
        .unwrap();
        std::fs::write(dir.join("node_modules/pkg/secret.html"), "<html>ignore</html>").unwrap();
        std::fs::write(dir.join("secrets/.env"), "KEY=123").unwrap();

        let cwd = dir.to_string_lossy().into_owned();
        let rel_hit = read_local_file_sync(Some(&cwd), "external-delivery-sequence.html", None).unwrap();
        assert_eq!(rel_hit.path, "docs/external-delivery-sequence.html");
        assert!(rel_hit.text.as_deref().unwrap_or("").contains("ok"));

        let synth_abs = dir
            .join("external-delivery-sequence.html")
            .to_string_lossy()
            .into_owned();
        let abs_hit = read_local_file_sync(Some(&cwd), &synth_abs, None).unwrap();
        assert_eq!(abs_hit.path, "docs/external-delivery-sequence.html");

        assert!(read_local_file_sync(Some(&cwd), "secret.html", None).is_err());
        assert!(read_local_file_sync(Some(&cwd), ".env", None).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_the_release_listing_is_fetched() {
        let gh = "https://github.com/owner/repo/releases/latest/download/SHA256SUMS";
        let tagged = "https://github.com/owner/repo/releases/download/v0.2.4/SHA256SUMS";
        let notes_latest = "https://github.com/owner/repo/releases/latest/download/RELEASE-NOTES.md";
        let notes_tagged = "https://github.com/owner/repo/releases/download/v0.2.8/RELEASE-NOTES.md";
        let manifest_latest =
            "https://github.com/owner/repo/releases/latest/download/RELEASE-MANIFEST.json";
        let manifest_tagged =
            "https://github.com/owner/repo/releases/download/v0.2.28/RELEASE-MANIFEST.json";
        assert!(is_sums_url(gh));
        assert!(is_sums_url(tagged));
        assert!(is_sums_url(notes_latest));
        assert!(is_sums_url(notes_tagged));
        assert!(is_sums_url(manifest_latest));
        assert!(is_sums_url(manifest_tagged));
        assert!(is_sums_url(&format!("https://mirror.example.com/{gh}")));
        assert!(is_sums_url(&format!("https://mirror.example.com/{tagged}")));
        assert!(is_sums_url(&format!("https://mirror.example.com/{notes_latest}")));
        assert!(is_sums_url(&format!("https://mirror.example.com/{notes_tagged}")));
        assert!(is_sums_url(&format!("https://mirror.example.com/{manifest_latest}")));
        assert!(is_sums_url(&format!("https://mirror.example.com/{manifest_tagged}")));
        assert!(is_sums_url(&format!("http://localhost:8080/{gh}")));
        assert!(
            !is_sums_url(&format!("http://mirror.example.com/{gh}")),
            "plain http only on this machine"
        );
        assert!(!is_sums_url(
            "https://example.com/releases/latest/download/SHA256SUMS"
        ));
        assert!(!is_sums_url(
            "https://github.com/owner/repo/releases/latest/download/app.dmg"
        ));
        assert!(!is_sums_url(&format!("{gh}?x=1")));
        assert!(!is_sums_url(
            "file:///etc/releases/latest/download/SHA256SUMS"
        ));
    }

    #[test]
    fn voice_call_dsp_process_handles_multiples_and_remainders_cleanly() {
        let _ort = crate::voice_ai::ReleaseOrtModelsOnDrop;
        let empty = process_pcm_bytes_with_processor(None, &[]);
        assert!(empty.pcm_base64.is_empty());
        assert_eq!(empty.level, 0.0);

        let mut samples = Vec::with_capacity(960 + 80);
        for i in 0..1040 {
            let s = ((0.25 * (2.0 * std::f64::consts::PI * 600.0 * (i as f64) / 16000.0).sin())
                * 32767.0) as i16;
            samples.push(s);
        }
        let mut raw_bytes = Vec::with_capacity(samples.len() * 2 + 1);
        for s in &samples {
            raw_bytes.extend_from_slice(&s.to_le_bytes());
        }
        // Trailing odd byte should be cleanly ignored without panicking.
        raw_bytes.push(0x7f);

        let mut proc = crate::voice_ai::LiveCallProcessor::with_config(
            crate::voice_ai::VoiceAiConfig {
                denoise: true,
                enhance_vocal: false,
                filter: false,
                first_speaker: false,
                ..Default::default()
            },
        );
        let chunk = process_pcm_bytes_with_processor(Some(&mut proc), &raw_bytes);
        let decoded = crate::local_term::base64_decode(chunk.pcm_base64.as_bytes()).unwrap();
        assert_eq!(decoded.len(), samples.len() * 2);
        assert!(chunk.level > 0.0 && chunk.level <= 1.0);
    }

    #[test]
    fn issue_local_preview_url_reuses_token_for_same_html_file() {
        let dir = std::env::temp_dir().join(format!("hp-cap-reuse-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let html_file = dir.join("preview.html");
        std::fs::write(&html_file, "<h1>hi</h1>").unwrap();
        let u1 = issue_local_preview_url(
            Some(dir.to_str().unwrap()),
            "preview.html",
        )
        .unwrap();
        let u2 = issue_local_preview_url(
            None,
            html_file.to_str().unwrap(),
        )
        .unwrap();
        assert_eq!(u1, u2);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn open_direct_tunnel_blocking_verifies_http_probe_ignores_silent_syn_and_bridges_streams() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        // Bind a silent TCP acceptor on IPv6 loopback (simulates TUN fake SYN-ACK that accepts TCP and never speaks HTTP).
        let silent_v6 = TcpListener::bind("[::1]:0").ok();
        let port = if let Some(ref s6) = silent_v6 {
            s6.local_addr().unwrap().port()
        } else {
            0
        };
        let real_srv = TcpListener::bind(("127.0.0.1", port)).unwrap();
        let port = real_srv.local_addr().unwrap().port();

        if let Some(s6) = silent_v6 {
            std::thread::spawn(move || {
                for conn in s6.incoming().take(4) {
                    if let Ok(sock) = conn {
                        std::thread::spawn(move || {
                            std::thread::sleep(std::time::Duration::from_millis(2000));
                            drop(sock);
                        });
                    }
                }
            });
        }

        std::thread::spawn(move || {
            for conn in real_srv.incoming().take(4) {
                if let Ok(mut sock) = conn {
                    std::thread::spawn(move || {
                        let mut buf = [0u8; 256];
                        if let Ok(n) = sock.read(&mut buf) {
                            let req = String::from_utf8_lossy(&buf[..n]);
                            if req.starts_with("GET /v1/direct-ping") {
                                let _ = sock.write_all(
                                    b"HTTP/1.1 200 OK\r\nX-Pocket-Host: host-expected\r\nContent-Length: 2\r\n\r\nok",
                                );
                            } else {
                                let _ = sock.write_all(&buf[..n]);
                            }
                        }
                    });
                }
            }
        });

        // Wrong expected host ID must be rejected cleanly.
        assert!(open_direct_tunnel_blocking(
            vec!["127.0.0.1".to_string()],
            port,
            Some("other-host".to_string()),
        )
        .is_err());

        // Matching host ID must beat silent [::1] SYN acceptor and bridge streams.
        let info = open_direct_tunnel_blocking(
            vec!["::1".to_string(), "127.0.0.1".to_string()],
            port,
            Some("host-expected".to_string()),
        )
        .unwrap();
        assert_eq!(info.remote_addr, "127.0.0.1");

        for payload in [b"hello-1".as_slice(), b"hello-2".as_slice()] {
            let mut cli = std::net::TcpStream::connect(("127.0.0.1", info.local_port)).unwrap();
            cli.write_all(payload).unwrap();
            let mut got = [0u8; 7];
            cli.read_exact(&mut got).unwrap();
            assert_eq!(&got, payload);
        }
    }

    #[test]
    fn local_direct_bootstrap_parses_valid_file_and_rejects_malformed() {
        let token = "a".repeat(64);
        let ok = format!(
            r#"{{"hostId":"host-1","port":7421,"token":"{token}","pid":42,"updatedAt":1}}"#
        );
        let b = parse_local_direct_bootstrap(&ok).expect("valid bootstrap");
        assert_eq!(b.port, 7421);
        assert_eq!(b.host_id, "host-1");
        let json = serde_json::to_value(&b).unwrap();
        assert_eq!(json["hostId"], "host-1");
        assert_eq!(json["token"], token.as_str());
        assert!(json.get("pid").is_none());

        assert!(parse_local_direct_bootstrap("not json").is_none());
        assert!(parse_local_direct_bootstrap(&ok.replace("7421", "0")).is_none());
        assert!(parse_local_direct_bootstrap(&ok.replace("7421", "70000")).is_none());
        assert!(parse_local_direct_bootstrap(&ok.replace(&token, "short")).is_none());
        assert!(parse_local_direct_bootstrap(&ok.replace(&token, &"z".repeat(64))).is_none());
        assert!(parse_local_direct_bootstrap(&ok.replace("host-1", "bad host/../x")).is_none());
        assert!(parse_local_direct_bootstrap(&ok.replace("host-1", "")).is_none());
    }

    #[test]
    fn local_direct_bootstrap_reads_only_private_files() {
        let dir = std::env::temp_dir().join(format!("hp-direct-boot-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert!(read_local_direct_bootstrap(&dir).is_none());
        let path = dir.join("hostd-direct.json");
        let body = format!(
            r#"{{"hostId":"h","port":7421,"token":"{}","pid":1,"updatedAt":1}}"#,
            "0f".repeat(32)
        );
        std::fs::write(&path, body).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(
                read_local_direct_bootstrap(&dir).is_none(),
                "group/world-readable bootstrap must be ignored"
            );
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
        let b = read_local_direct_bootstrap(&dir).expect("0600 bootstrap readable");
        assert_eq!(b.port, 7421);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_local_file_slice_supports_multi_mb_and_utf8_safe_offsets() {
        let dir = std::env::temp_dir().join(format!("hp-cmd-full-load-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let one_mib: usize = 1024 * 1024;
        let target_bytes: usize = 3429 * 1024;
        let mut content = String::with_capacity(target_bytes + 64);
        content.push_str("<!doctype html><html><body><!--");
        while content.len() < one_mib - 1 {
            content.push('a');
        }
        content.push_str("汉边界一");
        while content.len() < 2 * one_mib - 2 {
            content.push('b');
        }
        content.push_str("字边界二");
        while content.len() < 3 * one_mib - 4 {
            content.push('c');
        }
        content.push_str("\u{20000}界三");
        let tail = "--><script>window.__FULL__=1;</script></body></html>";
        while content.len() + tail.len() < target_bytes {
            content.push('d');
        }
        content.push_str(tail);
        assert_eq!(content.len(), target_bytes);

        let html_path = dir.join("design-preview-v5.html");
        std::fs::write(&html_path, &content).unwrap();
        let cwd = dir.to_string_lossy().into_owned();

        // 1. Single full read up to 32 MiB succeeds without truncation
        let single = read_local_file_slice_sync(
            Some(&cwd),
            "design-preview-v5.html",
            Some(32 * one_mib),
            Some(0),
        )
        .unwrap();
        assert!(!single.binary);
        assert!(!single.truncated);
        assert_eq!(single.offset, 0);
        assert_eq!(single.bytes, target_bytes);
        assert_eq!(single.text.as_deref(), Some(content.as_str()));

        // 2. Chunked 1 MiB reads via `offset` reassemble byte-for-byte with zero U+FFFD
        let mut assembled = String::with_capacity(target_bytes);
        let mut cursor = 0u64;
        let mut chunks = 0usize;
        loop {
            let slice = read_local_file_slice_sync(
                Some(&cwd),
                "design-preview-v5.html",
                Some(one_mib),
                Some(cursor),
            )
            .unwrap();
            assert_eq!(slice.offset, cursor);
            assert!(slice.bytes > 0);
            let txt = slice.text.as_deref().unwrap_or("");
            assert!(!txt.contains('\u{FFFD}'));
            assembled.push_str(txt);
            cursor = slice.offset + slice.bytes as u64;
            chunks += 1;
            if !slice.truncated {
                break;
            }
        }
        assert_eq!(chunks, 4);
        assert_eq!(cursor as usize, target_bytes);
        assert_eq!(assembled, content);

        // 3. Seeking directly onto a UTF-8 continuation byte skips cleanly to next char boundary
        let mid_char = read_local_file_slice_sync(
            Some(&cwd),
            "design-preview-v5.html",
            Some(64),
            Some(one_mib as u64), // byte 1 of 3-byte `汉` starting at `one_mib - 1`
        )
        .unwrap();
        assert_eq!(mid_char.offset, (one_mib + 2) as u64);
        assert!(mid_char.truncated);
        let mid_txt = mid_char.text.as_deref().unwrap_or("");
        assert!(!mid_txt.contains('\u{FFFD}'));
        assert!(mid_txt.starts_with("边界一"));

        // 4. In-memory HTML preview accepts > 8 MiB documents (up to 32 MiB)
        let nine_mb_html = format!("<!doctype html><html><body>{}</body></html>", "x".repeat(9 * one_mib));
        assert!(issue_mem_html_preview_url("large-preview.html", &nine_mb_html).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn issue_mem_html_preview_url_strips_control_chars_from_multiline_titles() {
        let html = "<!doctype html><html><head><title>Delivery\nReport</title></head><body>ok</body></html>";
        let url = issue_mem_html_preview_url("  Herdr\r\n\tDelivery\x00Report.html  \n", html)
            .expect("sanitized multiline title must issue valid capability URL");
        if cfg!(target_os = "windows") {
            assert!(url.starts_with("http://pocket-local.localhost/cap/mem-"));
        } else {
            assert!(url.starts_with("pocket-local://localhost/cap/mem-"));
        }
        assert!(
            !url.chars().any(|c| c.is_control()),
            "issued capability URL must not contain raw control chars: {url}"
        );
        let lower = url.to_ascii_lowercase();
        assert!(!lower.contains("%0a"), "must strip LF: {url}");
        assert!(!lower.contains("%0d"), "must strip CR: {url}");
        assert!(!lower.contains("%09"), "must strip TAB: {url}");
        assert!(!lower.contains("%00"), "must strip NUL: {url}");
        assert!(
            url.ends_with("/Herdr%20Delivery%20Report.html"),
            "unexpected sanitized segment in URL: {url}"
        );

        let only_ctrl = issue_mem_html_preview_url("\r\n\t\x00\x1f", html)
            .expect("all-control-char filename must fall back cleanly");
        assert!(
            only_ctrl.ends_with("/preview.html"),
            "all-control-char title must fall back to preview.html: {only_ctrl}"
        );
    }

    #[test]
    fn local_search_files_ranks_exact_first_respects_gitignore_and_blocks_secrets() {
        let dir = std::env::temp_dir().join(format!(
            "hp-cmd-search-files-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join("apps/desktop/src")).unwrap();
        std::fs::create_dir_all(dir.join("docs/releases")).unwrap();
        std::fs::create_dir_all(dir.join("ignored_dir")).unwrap();
        std::fs::create_dir_all(dir.join(".ssh")).unwrap();
        std::fs::create_dir_all(dir.join(".agents/demo/credentials")).unwrap();

        std::fs::write(dir.join(".gitignore"), "ignored_dir/\n*.log\n").unwrap();
        std::fs::write(dir.join("apps/desktop/src/WorkbenchView.tsx"), "export {};\n").unwrap();
        std::fs::write(dir.join("apps/desktop/src/WorkbenchViewHelper.tsx"), "export {};\n").unwrap();
        std::fs::write(dir.join("docs/releases/README.md"), "# releases\n").unwrap();
        std::fs::write(dir.join("README.md"), "# root\n").unwrap();
        std::fs::write(dir.join("ignored_dir/README.md"), "ignored\n").unwrap();
        std::fs::write(dir.join("debug.log"), "ignored log\n").unwrap();
        std::fs::write(dir.join(".env"), "SECRET=1\n").unwrap();
        std::fs::write(dir.join(".ssh/id_ed25519"), "PRIVATE\n").unwrap();
        std::fs::write(dir.join(".agents/demo/credentials/vault.json"), "{}\n").unwrap();

        let res = super::local_search_files_sync(
            &dir.to_string_lossy(),
            "WorkbenchView.tsx",
            Some(20),
            Some(true),
        )
        .unwrap();
        assert_eq!(res.mode, "files");
        assert_eq!(res.engine, "rust-ignore");
        let hits = res.file_hits.unwrap();
        assert!(!hits.is_empty());
        assert_eq!(hits[0].name, "WorkbenchView.tsx");
        assert_eq!(hits[0].exact, Some(true));

        let readme = super::local_search_files_sync(
            &dir.to_string_lossy(),
            "README.md",
            Some(20),
            Some(true),
        )
        .unwrap();
        let readme_hits = readme.file_hits.unwrap();
        assert_eq!(readme_hits[0].rel_path, "README.md");
        assert!(readme_hits.iter().all(|h| !h.rel_path.contains("ignored_dir")));

        // Security boundaries: .env, .ssh, .agents/**/credentials MUST NEVER appear even with include_hidden=true
        for secret_q in [".env", "id_ed25519", "vault.json"] {
            let sec = super::local_search_files_sync(
                &dir.to_string_lossy(),
                secret_q,
                Some(20),
                Some(true),
            )
            .unwrap();
            assert!(
                sec.file_hits.unwrap().is_empty(),
                "secret query {secret_q} must return 0 hits"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_search_content_returns_exact_lines_utf16_columns_and_skips_binary_large_and_secrets() {
        let dir = std::env::temp_dir().join(format!(
            "hp-cmd-search-content-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::create_dir_all(dir.join("src")).unwrap();
        std::fs::create_dir_all(dir.join(".agents/profile/credentials")).unwrap();

        std::fs::write(
            dir.join("src/demo.ts"),
            "const a = 1;\n// 中文前缀 NeedleToken 后缀\nconst b = 'needletoken';\n",
        )
        .unwrap();
        // Binary file with NUL bytes containing the same token must be skipped
        std::fs::write(dir.join("src/bin.dat"), b"\x00\x01NeedleToken\x00").unwrap();
        // >2 MiB file must be skipped
        let mut huge = vec![b'a'; 2 * 1024 * 1024 + 128];
        huge.extend_from_slice(b"\nNeedleToken\n");
        std::fs::write(dir.join("src/huge.txt"), &huge).unwrap();
        // Secret files must be skipped
        std::fs::write(dir.join(".env"), "KEY=NeedleToken\n").unwrap();
        std::fs::write(
            dir.join(".agents/profile/credentials/tok.json"),
            "{\"k\":\"NeedleToken\"}\n",
        )
        .unwrap();

        let ci = super::local_search_content_sync(
            &dir.to_string_lossy(),
            "NeedleToken",
            Some(20),
            Some(false),
            Some(true),
        )
        .unwrap();
        assert_eq!(ci.mode, "content");
        assert_eq!(ci.engine, "rust-ignore");
        let hits = ci.content_hits.unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].rel_path, "src/demo.ts");
        assert_eq!(hits[0].line, 2);
        // "// 中文前缀 " = 8 UTF-16 code units -> 1-based column 9
        assert_eq!(hits[0].column, 9);
        assert_eq!(hits[0].match_start, 8);
        assert_eq!(hits[0].match_end, 8 + "NeedleToken".len());
        assert_eq!(hits[1].line, 3);

        let cs = super::local_search_content_sync(
            &dir.to_string_lossy(),
            "NeedleToken",
            Some(20),
            Some(true),
            Some(true),
        )
        .unwrap();
        assert_eq!(cs.content_hits.unwrap().len(), 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn hardens_file_jump_worktrees_artifacts_secondary_output_dirs_and_directory_view() {
        use std::time::{Duration, SystemTime};

        let root = std::env::temp_dir().join(format!(
            "hp-cmd-hardened-jump-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let main_repo = root.join("main-repo");
        let sibling_wt = root.join("wt-sibling");
        let worktree_meta = main_repo.join(".git/worktrees/wt-sibling");
        std::fs::create_dir_all(main_repo.join("src")).unwrap();
        std::fs::create_dir_all(main_repo.join(".works/demo")).unwrap();
        std::fs::create_dir_all(&worktree_meta).unwrap();
        std::fs::create_dir_all(sibling_wt.join("docs/releases")).unwrap();

        std::fs::write(
            worktree_meta.join("gitdir"),
            format!("{}\n", sibling_wt.join(".git").display()),
        )
        .unwrap();
        std::fs::write(
            sibling_wt.join(".git"),
            format!("gitdir: {}\n", worktree_meta.display()),
        )
        .unwrap();
        std::fs::write(
            sibling_wt.join("docs/releases/v0.3.36-beta.5.md"),
            "# Beta 5\n",
        )
        .unwrap();
        std::fs::write(main_repo.join(".works/demo/preview.html"), "<h1>works</h1>").unwrap();
        std::fs::write(main_repo.join("src/index.ts"), "export const ok = true;\n").unwrap();

        let main_cwd = main_repo.to_string_lossy().into_owned();
        let wt_cwd = sibling_wt.to_string_lossy().into_owned();

        // 1. Sibling git worktree lookup (zero subprocess)
        let wt_hit = read_local_file_sync(Some(&main_cwd), "v0.3.36-beta.5.md", None).unwrap();
        assert!(wt_hit.text.as_deref().unwrap_or("").contains("Beta 5"));
        assert!(wt_hit.resolved_path.is_some());

        // 2. Secondary `.works` pass when primary pass misses
        let works_hit = read_local_file_sync(Some(&main_cwd), "preview.html", None).unwrap();
        assert!(works_hit.text.as_deref().unwrap_or("").contains("works"));

        // 3. Path normalization: file://Users/..., #anchor, :line-endLine, trailing CJK punct
        let abs_idx = main_repo.join("src/index.ts").to_string_lossy().into_owned();
        let two_slash = format!("file://{}#overview", abs_idx.trim_start_matches('/'));
        let n1 = read_local_file_sync(Some(&main_cwd), &two_slash, None).unwrap();
        assert!(n1.text.as_deref().unwrap_or("").contains("ok = true"));
        let n2 = read_local_file_sync(Some(&main_cwd), "src/index.ts:1-2。", None).unwrap();
        assert!(n2.text.as_deref().unwrap_or("").contains("ok = true"));

        // 4. Directory read returns structured kind="dir" with sorted entries
        let dir_slice = read_local_file_sync(Some(&main_cwd), "src", None).unwrap();
        assert_eq!(dir_slice.kind.as_deref(), Some("dir"));
        assert!(!dir_slice.binary);
        let entries = dir_slice.entries.unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "index.ts");
        assert_eq!(entries[0].kind, "file");
        // While resolve_safe_local_file still rejects dirs
        assert!(resolve_safe_local_file(Some(&main_cwd), "src").is_err());

        // 5. Reverse worktree lookup (from sibling worktree back into main repo)
        let main_from_wt = read_local_file_sync(Some(&wt_cwd), "src/index.ts", None).unwrap();
        assert!(main_from_wt.text.as_deref().unwrap_or("").contains("ok = true"));

        // 6. Artifact brain/ lookup: depth-6 + 80 sibling UUID dirs sorted by mtime DESC
        let brain = root.join("brain");
        std::fs::create_dir_all(&brain).unwrap();
        for idx in 0..80usize {
            let sub = brain.join(format!("uuid-{idx:03}"));
            std::fs::create_dir_all(&sub).unwrap();
        }
        // Make uuid-079 newest and place target at depth 4 inside it
        let target_dir = brain.join("uuid-079/scratch/accept_media/h5");
        std::fs::create_dir_all(&target_dir).unwrap();
        let clip_path = target_dir.join("clip.mp4");
        std::fs::write(&clip_path, b"ftypmp42").unwrap();
        let _ = filetime_touch_newer(&brain.join("uuid-079"), SystemTime::now() + Duration::from_secs(60));
        let art_hit = super::find_artifact_file_in_roots(
            std::path::Path::new("scratch/accept_media/h5/clip.mp4"),
            std::slice::from_ref(&brain),
            None,
        );
        assert!(art_hit.is_some());
        assert_eq!(
            art_hit.unwrap().file_name().and_then(|s| s.to_str()),
            Some("clip.mp4")
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    fn filetime_touch_newer(dir: &std::path::Path, _t: std::time::SystemTime) -> std::io::Result<()> {
        // Touching a child entry bumps directory mtime on all platforms without external crates.
        let marker = dir.join(".mtime-bump");
        std::fs::write(&marker, b"1")?;
        let _ = std::fs::remove_file(&marker);
        Ok(())
    }

    #[test]
    fn local_write_file_atomic_preserves_perms_detects_mtime_conflicts_and_blocks_adversarial_targets() {
        use super::{
            write_local_file_sync_with_cfg_dir, LOCAL_WRITE_CONFLICT_PREFIX, MAX_LOCAL_WRITE_BYTES,
        };
        let root = std::env::temp_dir().join(format!(
            "hp-cmd-local-write-{}",
            std::process::id()
        ));
        let cfg_dir = std::env::temp_dir().join(format!(
            "hp-cmd-local-write-cfg-{}",
            std::process::id()
        ));
        let outside = std::env::temp_dir().join(format!(
            "hp-cmd-local-write-outside-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&cfg_dir);
        let _ = std::fs::remove_dir_all(&outside);
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
        std::fs::create_dir_all(root.join(".ssh")).unwrap();
        std::fs::create_dir_all(&cfg_dir).unwrap();
        std::fs::create_dir_all(&outside).unwrap();

        let code_file = root.join("src/hello.ts");
        let exec_file = root.join("src/run.sh");
        let env_file = root.join(".env");
        let git_hook = root.join(".git/hooks/pre-commit");
        let ssh_key = root.join(".ssh/id_rsa");
        let hostd_json = root.join("hostd.json");
        let db_key = root.join("relay.db.key");
        let cfg_file = cfg_dir.join("settings.json");
        let outside_file = outside.join("secret.txt");

        std::fs::write(&code_file, "export const v = 1;\n").unwrap();
        std::fs::write(&exec_file, "#!/bin/sh\necho ok\n").unwrap();
        std::fs::write(&env_file, "SECRET=1\n").unwrap();
        std::fs::write(&git_hook, "#!/bin/sh\n").unwrap();
        std::fs::write(&ssh_key, "PRIVATE").unwrap();
        std::fs::write(&hostd_json, "{}").unwrap();
        std::fs::write(&db_key, "KEY").unwrap();
        std::fs::write(&cfg_file, "{}").unwrap();
        std::fs::write(&outside_file, "outside").unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&exec_file, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let cwd = root.to_string_lossy().into_owned();

        // 1. Direct write via file:// URI (agent={undefined}, cwd=None) with mtime check
        let initial_slice = read_local_file_sync(None, &code_file.to_string_lossy(), None).unwrap();
        let uri_target = format!("file://{}", code_file.to_string_lossy());
        let saved = write_local_file_sync_with_cfg_dir(
            None,
            &uri_target,
            "export const v = 2; // 中文\n",
            Some(initial_slice.mtime),
            false,
            Some(&cfg_dir),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(&code_file).unwrap(),
            "export const v = 2; // 中文\n"
        );
        assert_eq!(saved.size as usize, "export const v = 2; // 中文\n".len());
        // Verify zero leftover temp files in directory
        let leftovers: Vec<_> = std::fs::read_dir(root.join("src"))
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".herdr-pocket-tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "leftover temp files found: {leftovers:?}");

        // 2. Stale expected_mtime must return CONFLICT: prefix; force=true overwrites cleanly
        let stale_err = write_local_file_sync_with_cfg_dir(
            Some(&cwd),
            "src/hello.ts",
            "export const v = 3;\n",
            Some(saved.mtime.saturating_sub(12345)),
            false,
            Some(&cfg_dir),
        )
        .unwrap_err();
        assert!(
            stale_err.starts_with(LOCAL_WRITE_CONFLICT_PREFIX),
            "expected CONFLICT prefix, got: {stale_err}"
        );
        assert_eq!(
            std::fs::read_to_string(&code_file).unwrap(),
            "export const v = 2; // 中文\n"
        );

        let forced = write_local_file_sync_with_cfg_dir(
            Some(&cwd),
            "src/hello.ts",
            "export const v = 3;\n",
            Some(saved.mtime.saturating_sub(12345)),
            true,
            Some(&cfg_dir),
        )
        .unwrap();
        assert_eq!(std::fs::read_to_string(&code_file).unwrap(), "export const v = 3;\n");
        assert_eq!(forced.path, "src/hello.ts");

        // 3. Preserves Unix permissions across atomic temp+rename
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = write_local_file_sync_with_cfg_dir(
                Some(&cwd),
                "src/run.sh",
                "#!/bin/sh\necho updated\n",
                None,
                true,
                Some(&cfg_dir),
            )
            .unwrap();
            let mode = std::fs::metadata(&exec_file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755, "expected executable mode 0o755 preserved, got {mode:o}");
        }

        // 4. Adversarial security rejections
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), "", "x", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), "src/a\0b.ts", "x", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), "src/does-not-exist.ts", "x", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(None, "src/hello.ts", "x", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), "../escape.ts", "x", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), "src", "x", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), ".env", "LEAK=1", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), ".git/hooks/pre-commit", "bad", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), ".ssh/id_rsa", "bad", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), "hostd.json", "bad", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(Some(&cwd), "relay.db.key", "bad", None, true, Some(&cfg_dir)).is_err());
        assert!(write_local_file_sync_with_cfg_dir(None, &cfg_file.to_string_lossy(), "bad", None, true, Some(&cfg_dir)).is_err());

        // Oversized payload (> 5 MiB) rejected without modifying disk
        let oversized = "a".repeat(MAX_LOCAL_WRITE_BYTES + 1);
        let size_err = write_local_file_sync_with_cfg_dir(
            Some(&cwd),
            "src/hello.ts",
            &oversized,
            None,
            true,
            Some(&cfg_dir),
        )
        .unwrap_err();
        assert!(size_err.contains("上限"), "expected size cap error, got: {size_err}");

        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            // Protected OS system path blocked
            if std::path::Path::new("/etc/hosts").exists() {
                assert!(write_local_file_sync_with_cfg_dir(None, "/etc/hosts", "bad", None, true, Some(&cfg_dir)).is_err());
            }

            // Symlink inside cwd escaping to outside dir blocked
            let esc_link = root.join("src/escape-link.txt");
            symlink(&outside_file, &esc_link).unwrap();
            assert!(
                write_local_file_sync_with_cfg_dir(Some(&cwd), "src/escape-link.txt", "pwn", None, true, Some(&cfg_dir))
                    .is_err()
            );
            assert_eq!(std::fs::read_to_string(&outside_file).unwrap(), "outside");

            // Dangling symlink blocked
            let dangling = root.join("src/dangling-link.txt");
            symlink(root.join("src/nonexistent-target.txt"), &dangling).unwrap();
            assert!(
                write_local_file_sync_with_cfg_dir(Some(&cwd), "src/dangling-link.txt", "pwn", None, true, Some(&cfg_dir))
                    .is_err()
            );

            // FIFO / named pipe blocked
            let fifo_path = root.join("src/test.fifo");
            let mkfifo_ok = std::process::Command::new("mkfifo")
                .arg(&fifo_path)
                .status()
                .is_ok_and(|s| s.success());
            if mkfifo_ok {
                let fifo_err = write_local_file_sync_with_cfg_dir(
                    Some(&cwd),
                    "src/test.fifo",
                    "pwn",
                    None,
                    true,
                    Some(&cfg_dir),
                )
                .unwrap_err();
                assert!(fifo_err.contains("普通文件"), "expected non-regular file error, got: {fifo_err}");
            }
        }

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&cfg_dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn local_write_file_blocks_relay_db_nul_content_binary_targets_autostart_dirs_and_candidate_symlinks() {
        use super::write_local_file_sync_with_roots;

        let root = std::env::temp_dir().join(format!(
            "hp-cmd-local-write-p1-{}",
            std::process::id()
        ));
        let fake_home = root.join("home");
        let cfg_dir = root.join("pocket-cfg");
        let work = root.join("work");
        let _ = std::fs::remove_dir_all(&root);

        std::fs::create_dir_all(work.join("data")).unwrap();
        std::fs::create_dir_all(work.join(".agents/profile/credentials")).unwrap();
        std::fs::create_dir_all(fake_home.join("Library/LaunchAgents")).unwrap();
        std::fs::create_dir_all(fake_home.join("Library/LaunchDaemons")).unwrap();
        std::fs::create_dir_all(fake_home.join(".config/autostart")).unwrap();
        std::fs::create_dir_all(&cfg_dir).unwrap();

        // 1. relay.db / relay.db-wal / relay.db-shm in ANY directory must be blocked
        let relay_db = work.join("data/relay.db");
        let relay_wal = work.join("data/relay.db-wal");
        let relay_shm = work.join("data/relay.db-shm");
        std::fs::write(&relay_db, "plain-text-decoy").unwrap();
        std::fs::write(&relay_wal, "plain-text-decoy").unwrap();
        std::fs::write(&relay_shm, "plain-text-decoy").unwrap();

        let cwd = work.to_string_lossy().into_owned();
        for rel in ["data/relay.db", "data/relay.db-wal", "data/relay.db-shm"] {
            let err = write_local_file_sync_with_roots(
                Some(&cwd),
                rel,
                "pwn",
                None,
                true,
                Some(&cfg_dir),
                Some(&fake_home),
            )
            .unwrap_err();
            assert!(err.contains("禁止写入"), "expected blocked error for {rel}, got: {err}");
        }

        // 2. Content containing NUL byte (\0) must be rejected without modifying file
        let plain_file = work.join("data/note.txt");
        std::fs::write(&plain_file, "safe-text\n").unwrap();
        let nul_err = write_local_file_sync_with_roots(
            Some(&cwd),
            "data/note.txt",
            "hello\0world",
            None,
            true,
            Some(&cfg_dir),
            Some(&fake_home),
        )
        .unwrap_err();
        assert!(nul_err.contains("空字节"), "expected NUL content rejection, got: {nul_err}");
        assert_eq!(std::fs::read_to_string(&plain_file).unwrap(), "safe-text\n");

        // 3. Existing binary / SQLite / PNG file must be refused via looks_binary_local without clobbering
        let png_bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D];
        let sqlite_bytes: &[u8] = b"SQLite format 3\0\x10\x00\x01\x01\x00\x40\x20\x20";
        let bin_png = work.join("data/icon.png");
        let bin_db = work.join("data/app.sqlite");
        std::fs::write(&bin_png, png_bytes).unwrap();
        std::fs::write(&bin_db, sqlite_bytes).unwrap();

        for (rel, orig) in [("data/icon.png", png_bytes), ("data/app.sqlite", sqlite_bytes)] {
            let bin_err = write_local_file_sync_with_roots(
                Some(&cwd),
                rel,
                "overwritten-as-text",
                None,
                true,
                Some(&cfg_dir),
                Some(&fake_home),
            )
            .unwrap_err();
            assert!(bin_err.contains("二进制"), "expected binary rejection for {rel}, got: {bin_err}");
            assert_eq!(std::fs::read(work.join(rel)).unwrap(), orig);
        }

        // 4. User persistence startup dirs (~/Library/LaunchAgents, ~/Library/LaunchDaemons, ~/.config/autostart)
        let launch_agent = fake_home.join("Library/LaunchAgents/com.demo.plist");
        let launch_daemon = fake_home.join("Library/LaunchDaemons/com.demo.plist");
        let xdg_autostart = fake_home.join(".config/autostart/demo.desktop");
        std::fs::write(&launch_agent, "<plist/>").unwrap();
        std::fs::write(&launch_daemon, "<plist/>").unwrap();
        std::fs::write(&xdg_autostart, "[Desktop Entry]\n").unwrap();

        for target in [&launch_agent, &launch_daemon, &xdg_autostart] {
            let err = write_local_file_sync_with_roots(
                None,
                &target.to_string_lossy(),
                "pwn",
                None,
                true,
                Some(&cfg_dir),
                Some(&fake_home),
            )
            .unwrap_err();
            assert!(
                err.contains("禁止"),
                "expected persistence dir rejection for {}, got: {err}",
                target.display()
            );
        }

        // 5. Uncanonicalized candidate inside .agents/*/credentials or cfg_dir pointing to harmless file must be blocked
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;

            let cred_symlink = work.join(".agents/profile/credentials/token-link.txt");
            symlink(&plain_file, &cred_symlink).unwrap();
            assert!(write_local_file_sync_with_roots(
                Some(&cwd),
                ".agents/profile/credentials/token-link.txt",
                "pwn",
                None,
                true,
                Some(&cfg_dir),
                Some(&fake_home),
            )
            .is_err());

            let cfg_symlink = cfg_dir.join("linked-note.txt");
            symlink(&plain_file, &cfg_symlink).unwrap();
            assert!(write_local_file_sync_with_roots(
                None,
                &cfg_symlink.to_string_lossy(),
                "pwn",
                None,
                true,
                Some(&cfg_dir),
                Some(&fake_home),
            )
            .is_err());
            assert_eq!(std::fs::read_to_string(&plain_file).unwrap(), "safe-text\n");
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn local_read_and_write_file_supports_multibyte_encoding_detect_utf16_bom_roundtrip_and_guards() {
        use super::{
            looks_binary_local, read_local_file_slice_with_encoding_sync,
            write_local_file_sync_with_roots_and_encoding, MAX_LOCAL_WRITE_BYTES,
        };
        use crate::file_encoding::{
            encode_text_with_encoding, FileEncoding, UTF16BE_BOM_BYTES, UTF16LE_BOM_BYTES,
            UTF8_BOM_BYTES,
        };

        let root = std::env::temp_dir().join(format!(
            "hp-cmd-local-encoding-{}",
            std::process::id()
        ));
        let fake_home = root.join("home");
        let cfg_dir = root.join("pocket-cfg");
        let work = root.join("work");
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&work).unwrap();
        std::fs::create_dir_all(&fake_home).unwrap();
        std::fs::create_dir_all(&cfg_dir).unwrap();
        let cwd = work.to_string_lossy().into_owned();

        // 1. UTF-16LE & UTF-16BE BOM text MUST NOT be misclassified as binary by looks_binary_local
        let u16le_text = "UTF-16 LE 中文测试\r\n第二行 🚀\r\n";
        let u16le_bytes = encode_text_with_encoding(u16le_text, FileEncoding::Utf16Le);
        assert!(
            !looks_binary_local(&u16le_bytes),
            "valid UTF-16LE BOM text must not be flagged as binary"
        );
        let u16le_path = work.join("doc-u16le.txt");
        std::fs::write(&u16le_path, &u16le_bytes).unwrap();

        let u16le_slice = read_local_file_slice_with_encoding_sync(
            Some(&cwd),
            "doc-u16le.txt",
            None,
            None,
            None,
        )
        .unwrap();
        assert!(!u16le_slice.binary);
        assert_eq!(u16le_slice.encoding.as_deref(), Some("utf-16le"));
        assert_eq!(u16le_slice.bom, Some(true));
        assert_eq!(u16le_slice.text.as_deref(), Some(u16le_text));

        // Saving UTF-16LE without explicit encoding preserves UTF-16LE + BOM
        let u16le_edited = "UTF-16 LE 修改后内容\r\n保留 BOM\r\n";
        let u16le_saved = write_local_file_sync_with_roots_and_encoding(
            Some(&cwd),
            "doc-u16le.txt",
            u16le_edited,
            None,
            Some(u16le_slice.mtime),
            false,
            Some(&cfg_dir),
            Some(&fake_home),
        )
        .unwrap();
        assert_eq!(u16le_saved.encoding.as_deref(), Some("utf-16le"));
        assert_eq!(u16le_saved.bom, Some(true));
        let u16le_disk = std::fs::read(&u16le_path).unwrap();
        assert!(u16le_disk.starts_with(&UTF16LE_BOM_BYTES));
        assert_eq!(
            u16le_disk,
            encode_text_with_encoding(u16le_edited, FileEncoding::Utf16Le)
        );

        // 2. GB18030 / GBK auto-detect, preserve on write, and cross-encoding transcode to UTF-8 BOM & UTF-16BE
        let gbk_text = "// 简体中文 GB18030 测试\n你好世界，编辑后无损保存。\n";
        let gbk_path = work.join("cn-gbk.txt");
        std::fs::write(&gbk_path, encode_text_with_encoding(gbk_text, FileEncoding::Gb18030)).unwrap();

        let gbk_read = read_local_file_slice_with_encoding_sync(
            Some(&cwd),
            "cn-gbk.txt",
            None,
            None,
            None,
        )
        .unwrap();
        assert!(!gbk_read.binary);
        assert_eq!(gbk_read.encoding.as_deref(), Some("gb18030"));
        assert_eq!(gbk_read.bom, Some(false));
        assert_eq!(gbk_read.text.as_deref(), Some(gbk_text));

        // Explicit reopen via alias "gbk" & "latin1"
        let reopen_gbk = read_local_file_slice_with_encoding_sync(
            Some(&cwd),
            "cn-gbk.txt",
            None,
            None,
            Some("gbk"),
        )
        .unwrap();
        assert_eq!(reopen_gbk.encoding.as_deref(), Some("gb18030"));
        assert_eq!(reopen_gbk.text.as_deref(), Some(gbk_text));

        let reopen_latin = read_local_file_slice_with_encoding_sync(
            Some(&cwd),
            "cn-gbk.txt",
            None,
            None,
            Some("latin1"),
        )
        .unwrap();
        assert_eq!(reopen_latin.encoding.as_deref(), Some("iso-8859-1"));
        assert_ne!(reopen_latin.text.as_deref(), Some(gbk_text));

        // Transcode GB18030 -> UTF-8 with BOM
        let saved_bom = write_local_file_sync_with_roots_and_encoding(
            Some(&cwd),
            "cn-gbk.txt",
            gbk_text,
            Some("utf-8-bom"),
            None,
            true,
            Some(&cfg_dir),
            Some(&fake_home),
        )
        .unwrap();
        assert_eq!(saved_bom.encoding.as_deref(), Some("utf-8-bom"));
        assert_eq!(saved_bom.bom, Some(true));
        let bom_disk = std::fs::read(&gbk_path).unwrap();
        assert!(bom_disk.starts_with(&UTF8_BOM_BYTES));
        assert_eq!(&bom_disk[3..], gbk_text.as_bytes());

        // Transcode UTF-8 with BOM -> UTF-16BE
        let saved_be = write_local_file_sync_with_roots_and_encoding(
            Some(&cwd),
            "cn-gbk.txt",
            gbk_text,
            Some("utf-16be"),
            None,
            true,
            Some(&cfg_dir),
            Some(&fake_home),
        )
        .unwrap();
        assert_eq!(saved_be.encoding.as_deref(), Some("utf-16be"));
        assert_eq!(saved_be.bom, Some(true));
        let be_disk = std::fs::read(&gbk_path).unwrap();
        assert!(be_disk.starts_with(&UTF16BE_BOM_BYTES));
        let be_read = read_local_file_slice_with_encoding_sync(
            Some(&cwd),
            "cn-gbk.txt",
            None,
            None,
            None,
        )
        .unwrap();
        assert_eq!(be_read.encoding.as_deref(), Some("utf-16be"));
        assert_eq!(be_read.text.as_deref(), Some(gbk_text));

        // 3. Invalid encoding names rejected cleanly on both read & write
        for bad_enc in ["", "utf-32", "unknown-enc", "ebcdic"] {
            assert!(
                read_local_file_slice_with_encoding_sync(
                    Some(&cwd),
                    "cn-gbk.txt",
                    None,
                    None,
                    Some(bad_enc),
                )
                .is_err(),
                "read must reject invalid encoding {bad_enc:?}"
            );
            assert!(
                write_local_file_sync_with_roots_and_encoding(
                    Some(&cwd),
                    "cn-gbk.txt",
                    "hello",
                    Some(bad_enc),
                    None,
                    true,
                    Some(&cfg_dir),
                    Some(&fake_home),
                )
                .is_err(),
                "write must reject invalid encoding {bad_enc:?}"
            );
        }

        // 4. Encoded 5 MiB limit enforced even when UTF-8 length is < 5 MiB (3 MiB ASCII -> 6 MiB UTF-16LE)
        let big_ascii = "A".repeat((MAX_LOCAL_WRITE_BYTES * 3) / 5);
        let size_err = write_local_file_sync_with_roots_and_encoding(
            Some(&cwd),
            "cn-gbk.txt",
            &big_ascii,
            Some("utf-16le"),
            None,
            true,
            Some(&cfg_dir),
            Some(&fake_home),
        )
        .unwrap_err();
        assert!(size_err.contains("上限"), "expected 5 MiB encoded cap error, got: {size_err}");

        // 5. Security redline: existing PNG binary STILL rejected even when explicit encoding is provided
        let png_path = work.join("img.png");
        let png_bytes: &[u8] = &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D];
        std::fs::write(&png_path, png_bytes).unwrap();
        let bin_err = write_local_file_sync_with_roots_and_encoding(
            Some(&cwd),
            "img.png",
            "pwn",
            Some("utf-16le"),
            None,
            true,
            Some(&cfg_dir),
            Some(&fake_home),
        )
        .unwrap_err();
        assert!(bin_err.contains("二进制"), "expected binary rejection, got: {bin_err}");
        assert_eq!(std::fs::read(&png_path).unwrap(), png_bytes);

        // 6. P2-3: Saving empty string "" to existing UTF-16LE / UTF-16BE preserves 2-byte BOM without bricking
        for (fname, enc, bom) in [
            ("empty-le.txt", FileEncoding::Utf16Le, &UTF16LE_BOM_BYTES[..]),
            ("empty-be.txt", FileEncoding::Utf16Be, &UTF16BE_BOM_BYTES[..]),
        ] {
            let fp = work.join(fname);
            std::fs::write(&fp, encode_text_with_encoding("初始内容\n", enc)).unwrap();
            let cleared = write_local_file_sync_with_roots_and_encoding(
                Some(&cwd),
                fname,
                "",
                None,
                None,
                true,
                Some(&cfg_dir),
                Some(&fake_home),
            )
            .unwrap();
            assert_eq!(cleared.encoding.as_deref(), Some(enc.as_str()));
            assert_eq!(cleared.bom, Some(true));
            assert_eq!(std::fs::read(&fp).unwrap(), bom);

            let read_empty = read_local_file_slice_with_encoding_sync(
                Some(&cwd),
                fname,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(!read_empty.binary, "2-byte BOM empty {fname} must not brick to binary");
            assert_eq!(read_empty.encoding.as_deref(), Some(enc.as_str()));
            assert_eq!(read_empty.bom, Some(true));
            assert_eq!(read_empty.text.as_deref(), Some(""));

            let refilled = write_local_file_sync_with_roots_and_encoding(
                Some(&cwd),
                fname,
                "恢复写入中文\n",
                None,
                Some(read_empty.mtime),
                false,
                Some(&cfg_dir),
                Some(&fake_home),
            )
            .unwrap();
            assert_eq!(refilled.encoding.as_deref(), Some(enc.as_str()));
            assert_eq!(
                std::fs::read(&fp).unwrap(),
                encode_text_with_encoding("恢复写入中文\n", enc)
            );
        }

        // 7. P2-2: > 8 KiB odd-length UTF-16 BOM file and forged FF FE DE AD BE EF rejected as binary
        let mut odd_u16 = vec![0xFFu8, 0xFEu8];
        for _ in 0..4095 {
            odd_u16.extend_from_slice(&[b'A', 0x00]);
        }
        odd_u16.push(b'A'); // total 8193 bytes (odd!)
        std::fs::write(work.join("odd-8193.bin"), &odd_u16).unwrap();
        std::fs::write(work.join("forged-deadbeef.bin"), [0xFF, 0xFE, 0xDE, 0xAD, 0xBE, 0xEF]).unwrap();
        for bin_name in ["odd-8193.bin", "forged-deadbeef.bin"] {
            let r = read_local_file_slice_with_encoding_sync(
                Some(&cwd),
                bin_name,
                None,
                None,
                None,
            )
            .unwrap();
            assert!(r.binary, "{bin_name} must be detected as binary");
            assert!(write_local_file_sync_with_roots_and_encoding(
                Some(&cwd),
                bin_name,
                "overwrite",
                None,
                None,
                true,
                Some(&cfg_dir),
                Some(&fake_home),
            )
            .is_err());
        }

        // 8. P2-4: Random access offset > 0 landing on UTF-16 low surrogate skips cleanly with 0 U+FFFD
        let surr_file = work.join("utf16-surrogate.txt");
        std::fs::write(&surr_file, encode_text_with_encoding("🚀A", FileEncoding::Utf16Le)).unwrap();
        for start_off in [3u64, 4u64] {
            let slice = read_local_file_slice_with_encoding_sync(
                Some(&cwd),
                "utf16-surrogate.txt",
                Some(16),
                Some(start_off),
                None,
            )
            .unwrap();
            assert!(!slice.binary);
            assert_eq!(slice.offset, 6);
            assert_eq!(slice.text.as_deref(), Some("A"));
            assert!(!slice.text.as_deref().unwrap_or("").contains('\u{FFFD}'));
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn local_list_files_sync_matches_hostd_sorting_filtering_security_symlinks_and_speed() {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let outer = std::env::temp_dir().join(format!("herdr-pocket-local-list-{stamp}"));
        let ws = outer.join("project");
        let outside = outer.join("outside");
        let fake_cfg = ws.join("pocket-cfg");
        let fake_home = outer.join("fake-home");
        let creds_dir = ws.join(".agents").join("demo").join("credentials");
        let keychains_dir = fake_home.join("Library").join("Keychains");
        std::fs::create_dir_all(ws.join("src").join("deep")).unwrap();
        std::fs::create_dir_all(ws.join("node_modules").join("pkg")).unwrap();
        std::fs::create_dir_all(ws.join(".git")).unwrap();
        std::fs::create_dir_all(&fake_cfg).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&creds_dir).unwrap();
        std::fs::create_dir_all(&keychains_dir).unwrap();

        std::fs::write(ws.join("README.md"), "# hi\n").unwrap();
        std::fs::write(ws.join("b10.txt"), "ten").unwrap();
        std::fs::write(ws.join("b9.txt"), "nine").unwrap();
        std::fs::write(ws.join(".hidden"), "h").unwrap();
        std::fs::write(ws.join(".env"), "SECRET=1").unwrap();
        std::fs::write(ws.join(".env.example"), "SECRET=").unwrap();
        std::fs::write(ws.join("tls.pem"), "PEM").unwrap();
        std::fs::write(ws.join("src").join("a.ts"), "export const a = 1;\n").unwrap();
        std::fs::write(outside.join("secret.txt"), "outside").unwrap();
        std::fs::write(fake_cfg.join("hostd.json"), "{\"token\":\"hp_x\"}").unwrap();
        std::fs::write(creds_dir.join("vault.json"), "{\"k\":\"v\"}").unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, ws.join("out-link")).unwrap();
            std::os::unix::fs::symlink(ws.join("src"), ws.join("src-link")).unwrap();
            std::os::unix::fs::symlink(outer.join("nowhere"), ws.join("dangling")).unwrap();
        }

        let ws_str = ws.to_string_lossy().into_owned();
        let home_str = fake_home.to_string_lossy().into_owned();

        // 1. Default listing: folders first, natural numeric order (b9 < b10), hides dotfiles & FILES_IGNORED
        let def = super::local_list_files_sync_with_roots(
            Some(&ws_str),
            None,
            None,
            None,
            None,
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap();
        assert_eq!(def.path, "");
        assert!(!def.truncated);
        let names: Vec<&str> = def.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(&names[..2], &["pocket-cfg", "src"]);
        let idx_b9 = names.iter().position(|&n| n == "b9.txt").unwrap();
        let idx_b10 = names.iter().position(|&n| n == "b10.txt").unwrap();
        assert!(idx_b9 < idx_b10, "b9.txt must sort before b10.txt: {names:?}");
        assert!(!names.contains(&"node_modules"));
        assert!(!names.contains(&".git"));
        assert!(!names.contains(&".hidden"));
        assert!(!names.contains(&".env"));
        let readme = def.entries.iter().find(|e| e.name == "README.md").unwrap();
        assert_eq!(readme.kind, "file");
        assert_eq!(readme.size, Some(5));
        assert_eq!(readme.path, "README.md");
        assert!(readme.mtime.unwrap_or(0) > 0);
        let pem = def.entries.iter().find(|e| e.name == "tls.pem").unwrap();
        assert_eq!(pem.private, Some(true));

        // 2. hidden=true & all=true: flags hidden, ignored, and private entries accurately
        let full = super::local_list_files_sync_with_roots(
            Some(&ws_str),
            None,
            Some(true),
            Some(true),
            None,
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap();
        let nm = full.entries.iter().find(|e| e.name == "node_modules").unwrap();
        assert_eq!(nm.kind, "dir");
        assert_eq!(nm.ignored, Some(true));
        assert_eq!(
            full.entries.iter().find(|e| e.name == ".git").and_then(|e| e.ignored),
            Some(true)
        );
        assert_eq!(
            full.entries.iter().find(|e| e.name == ".hidden").and_then(|e| e.hidden),
            Some(true)
        );
        assert_eq!(
            full.entries.iter().find(|e| e.name == ".env").and_then(|e| e.private),
            Some(true)
        );
        assert_eq!(
            full.entries.iter().find(|e| e.name == ".env.example").and_then(|e| e.private),
            None
        );

        // 3. Subdirectory listing + limit truncation
        let sub = super::local_list_files_sync_with_roots(
            Some(&ws_str),
            Some("src"),
            None,
            None,
            None,
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap();
        assert_eq!(sub.path, "src");
        assert_eq!(sub.entries[0].path, "src/deep");
        assert_eq!(sub.entries[1].path, "src/a.ts");

        let limited = super::local_list_files_sync_with_roots(
            Some(&ws_str),
            None,
            None,
            None,
            Some(2),
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap();
        assert_eq!(limited.entries.len(), 2);
        assert!(limited.truncated);

        // 4. Security boundaries: `..` escape, absolute path, protected/config/credentials/keychains rejected
        for bad in ["../outside", "src/../../outside"] {
            let err = super::local_list_files_sync_with_roots(
                Some(&ws_str),
                Some(bad),
                None,
                None,
                None,
                Some(&fake_cfg),
                Some(&fake_home),
                &[],
            )
            .unwrap_err();
            assert!(err.starts_with("FORBIDDEN:"), "expected FORBIDDEN for {bad}, got {err}");
        }
        let abs_err = super::local_list_files_sync_with_roots(
            Some(&ws_str),
            Some("/etc"),
            None,
            None,
            None,
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap_err();
        assert!(abs_err.starts_with("BAD_REQUEST:"));

        let cfg_err = super::local_list_files_sync_with_roots(
            Some(&ws_str),
            Some("pocket-cfg"),
            None,
            None,
            None,
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap_err();
        assert!(cfg_err.starts_with("FORBIDDEN:"));

        let creds_err = super::local_list_files_sync_with_roots(
            Some(&ws_str),
            Some(".agents/demo/credentials"),
            None,
            None,
            None,
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap_err();
        assert!(creds_err.starts_with("FORBIDDEN:"));

        let kc_err = super::local_list_files_sync_with_roots(
            Some(&home_str),
            Some("Library/Keychains"),
            None,
            None,
            None,
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap_err();
        assert!(kc_err.starts_with("FORBIDDEN:"));

        // 5. Symlinks: escaping and dangling shown as `kind: "link"` (never followed), internal followed with `symlink: Some(true)`
        #[cfg(unix)]
        {
            let out_link = def.entries.iter().find(|e| e.name == "out-link").unwrap();
            assert_eq!(out_link.kind, "link");
            assert_eq!(out_link.symlink, None);

            let dangling = def.entries.iter().find(|e| e.name == "dangling").unwrap();
            assert_eq!(dangling.kind, "link");
            assert_eq!(dangling.symlink, None);

            let src_link = def.entries.iter().find(|e| e.name == "src-link").unwrap();
            assert_eq!(src_link.kind, "dir");
            assert_eq!(src_link.symlink, Some(true));

            let escape_err = super::local_list_files_sync_with_roots(
                Some(&ws_str),
                Some("out-link"),
                None,
                None,
                None,
                Some(&fake_cfg),
                Some(&fake_home),
                &[],
            )
            .unwrap_err();
            assert!(escape_err.starts_with("FORBIDDEN:"));
        }

        // 6. 250-file directory latency check: millisecond native listing without hostd/relay
        let big = outer.join("big-250");
        std::fs::create_dir_all(&big).unwrap();
        for i in 0..250 {
            std::fs::write(big.join(format!("item-{i:03}.txt")), "x").unwrap();
        }
        let big_str = big.to_string_lossy().into_owned();
        let t0 = std::time::Instant::now();
        let big_res = super::local_list_files_sync_with_roots(
            Some(&big_str),
            None,
            None,
            None,
            None,
            Some(&fake_cfg),
            Some(&fake_home),
            &[],
        )
        .unwrap();
        let elapsed_ms = t0.elapsed().as_millis();
        assert_eq!(big_res.entries.len(), 250);
        assert!(!big_res.truncated);
        assert!(
            elapsed_ms < 500,
            "250-file native local_list_files_sync should complete quickly, took {elapsed_ms}ms"
        );

        let _ = std::fs::remove_dir_all(&outer);
    }

    static DEEP_LINK_QUEUE_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn extract_deep_link_urls_enforces_scheme_allowlist_and_blocks_dangerous_inputs() {
        let inputs = [
            "herdrpocket://tea/invite/t_abc123456789#k=secretKey12345",
            "  HERDR://tea/invite/t_xyz987654321#k=otherKey67890  ",
            "herdrpocket://tea/invite/t_abc123456789#k=secretKey12345", // duplicate
            "javascript:alert(1)",
            "file:///etc/passwd",
            "http://pocket.example.com/tea/invite/t_abc123456789#k=secretKey12345",
            "https://pocket.example.com/tea/invite/t_abc123456789#k=secretKey12345",
            "data:text/html,<script>alert(1)</script>",
            "herdrpocket:missing-slashes",
            "herdr:missing-slashes",
            "herdrpocket://tea/invite/bad\r\ninject#k=12345678",
            "--flag",
            "/usr/local/bin/herdr-pocket",
            "",
        ];
        let extracted = super::extract_deep_link_urls(inputs);
        assert_eq!(
            extracted,
            vec![
                "herdrpocket://tea/invite/t_abc123456789#k=secretKey12345".to_string(),
                "HERDR://tea/invite/t_xyz987654321#k=otherKey67890".to_string(),
            ]
        );

        let oversized = format!(
            "herdrpocket://tea/invite/{}#k=secretKey12345",
            "a".repeat(super::MAX_DEEP_LINK_URL_BYTES + 64)
        );
        assert!(!super::is_allowed_deep_link_url(&oversized));
        assert!(super::extract_deep_link_urls([oversized.as_str()]).is_empty());
    }

    #[test]
    fn pending_open_urls_queue_is_single_consume_and_strictly_bounded() {
        let _guard = DEEP_LINK_QUEUE_TEST_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let _ = super::take_pending_open_urls();

        // Multi-URL atomic drain: all valid URLs preserved in order, second drain returns empty (0 replay).
        let accepted = super::enqueue_pending_open_urls([
            "javascript:alert(1)",
            "herdrpocket://tea/invite/t_first12345678#k=keyFirst12345",
            "herdr://tea/invite/t_second1234567#k=keySecond6789",
            "herdr://pair?server=https%3A%2F%2Fpocket.example.com&code=ABCD-1234",
            "herdrpocket://tea/invite/t_first12345678#k=keyFirst12345",
        ]);
        assert_eq!(accepted.len(), 3);

        let first_take = super::take_pending_open_urls();
        assert_eq!(first_take, accepted);
        let second_take = super::take_pending_open_urls();
        assert!(
            second_take.is_empty(),
            "take_pending_open_urls must consume queue atomically once with zero replay"
        );

        // Flood with 100 unique valid URLs: queue must stay strictly capped at MAX_PENDING_OPEN_URLS
        let flood: Vec<String> = (0..100)
            .map(|i| format!("herdrpocket://tea/invite/t_flood_{i:04}_abcdef#k=keyFlood_{i:04}"))
            .collect();
        let _ = super::enqueue_pending_open_urls(flood.iter().map(String::as_str));
        let bounded = super::take_pending_open_urls();
        assert_eq!(bounded.len(), super::MAX_PENDING_OPEN_URLS);
        assert_eq!(
            bounded.last().map(String::as_str),
            Some("herdrpocket://tea/invite/t_flood_0099_abcdef#k=keyFlood_0099")
        );
        assert!(super::take_pending_open_urls().is_empty());
    }
}
