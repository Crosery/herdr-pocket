//! The shared client config file (`config.json` next to hostd.json), desktop side.
//!
//! Schema and validation live in packages/protocol (`CLIENT_CONFIG_KEYS`,
//! `parseClientConfig`, `withConfigValue`); docs/config.md documents every key.
//! This module only reads and writes the file safely: one key at a time is
//! changed on a fresh read, unknown keys and sections are kept, `version` is
//! always written, the write is atomic (temp file + rename) and the file is
//! 0600 on Unix. A file that is not valid JSON is never overwritten.
//!
//! The native side also keeps a typed copy of the keys it acts on (logging,
//! voice input, browser, resources) and notices edits made by the CLI or by
//! hand within a few seconds.

use crate::logging::{self, Level};
use regex::Regex;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

pub const FILE_NAME: &str = "config.json";
pub const VERSION: u64 = 1;
pub const CHANGED_EVENT: &str = "config://changed";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigFile {
    pub path: String,
    pub exists: bool,
    /// The file's object as it is (unknown keys included); `{}` when missing or unreadable.
    pub raw: Value,
    /// Last change, epoch ms.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mtime: Option<i64>,
    /// Why the file could not be read (not valid JSON, not an object, permission).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The keys the native side acts on, with the protocol's defaults.
#[derive(Debug, Clone, PartialEq)]
pub struct Native {
    pub log_level: Level,
    pub log_upload: bool,
    pub log_keep_days: u32,
    pub voice_enabled: bool,
    pub voice_hotkey: String,
    pub voice_mode: String,
    pub voice_language: String,
    pub voice_insert: String,
    pub voice_max_seconds: u32,
    pub voice_sounds: bool,
    pub browser_cookie_import: String,
    pub browser_auto_import_cookies: bool,
    pub browser_auto_import_source: String,
    pub browser_clear_on_exit: bool,
    pub plugin_ai_browser: bool,
    pub low_power: String,
    pub memory_warn_mb: u64,
    pub disk_warn_gb: u64,
    /// `general.theme`: system, light or dark (the title bar follows it).
    pub theme: String,
    pub close_to_tray: bool,
    pub launch_at_login: bool,
    /// `general.launchAtLogin` is in the file: only then is the OS login item made to match.
    pub launch_at_login_set: bool,
}

impl Default for Native {
    fn default() -> Self {
        Native {
            log_level: Level::Info,
            log_upload: true,
            log_keep_days: 7,
            voice_enabled: true,
            voice_hotkey: "CommandOrControl+Shift+Space".into(),
            voice_mode: "hold".into(),
            voice_language: "auto".into(),
            voice_insert: "paste".into(),
            voice_max_seconds: 60,
            voice_sounds: true,
            browser_cookie_import: "ask".into(),
            browser_auto_import_cookies: true,
            browser_auto_import_source: "auto".into(),
            browser_clear_on_exit: false,
            plugin_ai_browser: false,
            low_power: "auto".into(),
            memory_warn_mb: 1024,
            disk_warn_gb: 5,
            theme: "system".into(),
            // Approved 2026-11-20: both off unless the person turns them on.
            close_to_tray: false,
            launch_at_login: false,
            launch_at_login_set: false,
        }
    }
}

fn get<'a>(raw: &'a Value, key: &str) -> Option<&'a Value> {
    let (section, name) = key.split_once('.')?;
    raw.get(section)?.get(name)
}

fn get_bool(raw: &Value, key: &str, default: bool) -> bool {
    get(raw, key).and_then(Value::as_bool).unwrap_or(default)
}

fn get_int(raw: &Value, key: &str, min: u64, max: u64, default: u64) -> u64 {
    get(raw, key)
        .and_then(Value::as_u64)
        .filter(|v| (min..=max).contains(v))
        .unwrap_or(default)
}

fn get_enum(raw: &Value, key: &str, values: &[&str], default: &str) -> String {
    get(raw, key)
        .and_then(Value::as_str)
        .filter(|v| values.contains(v))
        .unwrap_or(default)
        .to_string()
}

fn get_str(raw: &Value, key: &str, default: &str) -> String {
    get(raw, key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 100)
        .unwrap_or(default)
        .to_string()
}

impl Native {
    pub fn from_raw(raw: &Value) -> Native {
        let d = Native::default();
        Native {
            log_level: get(raw, "logging.level")
                .and_then(Value::as_str)
                .and_then(Level::parse)
                .unwrap_or(d.log_level),
            log_upload: get_bool(raw, "logging.upload", d.log_upload),
            log_keep_days: get_int(raw, "logging.keepDays", 1, 90, 7) as u32,
            voice_enabled: get_bool(raw, "voiceInput.enabled", d.voice_enabled),
            voice_hotkey: get_str(raw, "voiceInput.hotkey", &d.voice_hotkey),
            voice_mode: get_enum(raw, "voiceInput.mode", &["hold", "toggle"], &d.voice_mode),
            voice_language: get_str(raw, "voiceInput.language", &d.voice_language),
            voice_insert: get_enum(
                raw,
                "voiceInput.insert",
                &["paste", "type", "clipboard"],
                &d.voice_insert,
            ),
            voice_max_seconds: get_int(raw, "voiceInput.maxSeconds", 5, 300, 60) as u32,
            voice_sounds: get_bool(raw, "voiceInput.sounds", d.voice_sounds),
            browser_cookie_import: get_enum(
                raw,
                "browser.cookieImport",
                &["ask", "off"],
                &d.browser_cookie_import,
            ),
            browser_auto_import_cookies: get_bool(
                raw,
                "browser.autoImportCookies",
                d.browser_auto_import_cookies,
            ),
            browser_auto_import_source: get_str(
                raw,
                "browser.autoImportSource",
                &d.browser_auto_import_source,
            ),
            browser_clear_on_exit: get_bool(raw, "browser.clearOnExit", d.browser_clear_on_exit),
            plugin_ai_browser: get_bool(raw, "plugins.aiBrowser", d.plugin_ai_browser),
            low_power: get_enum(
                raw,
                "resources.lowPower",
                &["auto", "on", "off"],
                &d.low_power,
            ),
            memory_warn_mb: get_int(raw, "resources.memoryWarnMb", 256, 16384, 1024),
            disk_warn_gb: get_int(raw, "resources.diskWarnGb", 1, 1000, 5),
            theme: get_enum(raw, "general.theme", &["system", "light", "dark"], &d.theme),
            close_to_tray: get_bool(raw, "general.closeToTray", d.close_to_tray),
            launch_at_login: get_bool(raw, "general.launchAtLogin", d.launch_at_login),
            launch_at_login_set: get(raw, "general.launchAtLogin").is_some_and(Value::is_boolean),
        }
    }
}

/// High-resolution file identity stamp (nanosecond timestamps, byte length, and Unix `(dev, ino)`
/// when available) so rapid same-millisecond, same-length, or atomic-rename edits never collide.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    mtime_ns: i128,
    ctime_ns: i128,
    len: u64,
    dev_ino: Option<(u64, u64)>,
}

struct State {
    native: RwLock<Native>,
    /// Serialises read-modify-write within this process.
    write: Mutex<()>,
    /// High-resolution stamp of the file as last seen, to notice outside edits.
    seen: Mutex<Option<FileStamp>>,
}

fn state() -> &'static State {
    static S: OnceLock<State> = OnceLock::new();
    S.get_or_init(|| State {
        native: RwLock::new(Native::default()),
        write: Mutex::new(()),
        seen: Mutex::new(None),
    })
}

pub fn native() -> Native {
    state().native.read().map(|n| n.clone()).unwrap_or_default()
}

pub fn path() -> Option<PathBuf> {
    crate::hostd_config_dir().map(|d| d.join(FILE_NAME))
}

fn mtime_ms(meta: &fs::Metadata) -> Option<i64> {
    meta.modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

fn stamp(p: &Path) -> Option<FileStamp> {
    let meta = fs::metadata(p).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let mtime_ns = (meta.mtime() as i128) * 1_000_000_000 + (meta.mtime_nsec() as i128);
        let ctime_ns = (meta.ctime() as i128) * 1_000_000_000 + (meta.ctime_nsec() as i128);
        Some(FileStamp {
            mtime_ns,
            ctime_ns,
            len: meta.len(),
            dev_ino: Some((meta.dev(), meta.ino())),
        })
    }
    #[cfg(not(unix))]
    {
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos() as i128)
            .unwrap_or(0);
        Some(FileStamp {
            mtime_ns,
            ctime_ns: 0,
            len: meta.len(),
            dev_ino: None,
        })
    }
}

/// The file now. Never fails: problems are in `error`.
pub fn read() -> ConfigFile {
    let Some(p) = path() else {
        return ConfigFile {
            path: String::new(),
            exists: false,
            raw: json!({}),
            mtime: None,
            error: Some("找不到配置文件夹（没有 HOME / APPDATA）".into()),
        };
    };
    read_at(&p)
}

pub fn read_at(p: &Path) -> ConfigFile {
    let display = p.display().to_string();
    let meta = match fs::metadata(p) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return ConfigFile {
                path: display,
                exists: false,
                raw: json!({}),
                mtime: None,
                error: None,
            }
        }
        Err(e) => {
            return ConfigFile {
                path: display,
                exists: true,
                raw: json!({}),
                mtime: None,
                error: Some(format!("无法读取：{e}")),
            }
        }
    };
    let mtime = mtime_ms(&meta);
    let text = match fs::read_to_string(p) {
        Ok(t) => t,
        Err(e) => {
            return ConfigFile {
                path: display,
                exists: true,
                raw: json!({}),
                mtime,
                error: Some(format!("无法读取：{e}")),
            }
        }
    };
    if text.trim().is_empty() {
        return ConfigFile {
            path: display,
            exists: true,
            raw: json!({}),
            mtime,
            error: None,
        };
    }
    match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
        Ok(v @ Value::Object(_)) => ConfigFile {
            path: display,
            exists: true,
            raw: v,
            mtime,
            error: None,
        },
        Ok(_) => ConfigFile {
            path: display,
            exists: true,
            raw: json!({}),
            mtime,
            error: Some("config.json 不是一个 JSON 对象，暂用默认设置".into()),
        },
        Err(e) => ConfigFile {
            path: display,
            exists: true,
            raw: json!({}),
            mtime,
            error: Some(format!(
                "config.json 不是有效的 JSON（第 {} 行），暂用默认设置",
                e.line()
            )),
        },
    }
}

fn key_shape() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"^[a-z][A-Za-z]{0,30}\.[a-z][A-Za-z0-9]{0,40}$").expect("valid key pattern")
    })
}

fn secret_name() -> &'static Regex {
    static R: OnceLock<Regex> = OnceLock::new();
    R.get_or_init(|| {
        Regex::new(r"(?i)token|secret|password|passwd|api[-_]?key|private[-_]?key|credential")
            .expect("valid pattern")
    })
}

/// Shape checks only; the protocol's `configValueError` checks each key's type and range.
pub fn check_change(key: &str, value: &Value) -> Result<(), String> {
    if !key_shape().is_match(key) {
        return Err(format!("配置项名称不对：{key}"));
    }
    if secret_name().is_match(key) {
        return Err("令牌和密钥不能写进 config.json".into());
    }
    let ok = match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => true,
        Value::String(s) => s.len() <= 500,
        Value::Array(items) => {
            items.len() <= 20
                && items
                    .iter()
                    .all(|i| i.as_str().is_some_and(|s| s.len() <= 500))
        }
        Value::Object(_) => false,
    };
    if ok {
        Ok(())
    } else {
        Err(format!("{key} 的值类型不对"))
    }
}

/// `raw` with each change applied (null removes the key); same rules as the protocol's `withConfigValue`.
pub fn apply(raw: &Value, changes: &Map<String, Value>) -> Value {
    let file = raw.as_object().cloned().unwrap_or_default();
    let version = file
        .get("version")
        .and_then(Value::as_u64)
        .filter(|v| *v > VERSION)
        .unwrap_or(VERSION);
    let mut out = Map::new();
    out.insert("version".into(), json!(version));
    for (k, v) in file {
        if k != "version" {
            out.insert(k, v);
        }
    }
    for (key, value) in changes {
        let Some((section, name)) = key.split_once('.') else {
            continue;
        };
        let mut sec = out
            .get(section)
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        if value.is_null() {
            sec.remove(name);
        } else {
            sec.insert(name.to_string(), value.clone());
        }
        if sec.is_empty() {
            out.remove(section);
        } else {
            out.insert(section.to_string(), Value::Object(sec));
        }
    }
    Value::Object(out)
}

/// Temp file in the same folder, flushed, then renamed over the old file.
pub fn write_atomic(p: &Path, data: &[u8]) -> std::io::Result<()> {
    let dir = p
        .parent()
        .ok_or_else(|| std::io::Error::other("no parent folder"))?;
    if !dir.exists() {
        fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(".{}.{}-{nanos}.tmp", FILE_NAME, std::process::id()));
    let result = (|| {
        use std::io::Write;
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, p)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Changes keys in the file (null: back to the default) and returns the file as written.
pub fn set(app: Option<&AppHandle>, changes: Map<String, Value>) -> Result<ConfigFile, String> {
    for (k, v) in &changes {
        check_change(k, v)?;
    }
    let p = path().ok_or_else(|| "找不到配置文件夹".to_string())?;
    let st = state();
    let _guard = st.write.lock().map_err(|_| "配置写入被占用".to_string())?;
    let current = read_at(&p);
    if current.exists && current.error.is_some() {
        return Err(format!(
            "{}。为了不覆盖你的内容，请先修好或删除 {}",
            current.error.unwrap_or_default(),
            current.path
        ));
    }
    let next = apply(&current.raw, &changes);
    let mut text = serde_json::to_string_pretty(&next).map_err(|e| e.to_string())?;
    text.push('\n');
    write_atomic(&p, text.as_bytes()).map_err(|e| format!("无法保存 config.json：{e}"))?;
    let keys: Vec<&String> = changes.keys().collect();
    logging::info("config", "config.json updated", json!({ "keys": keys }));
    let written = read_at(&p);
    if let Ok(mut seen) = st.seen.lock() {
        *seen = stamp(&p);
    }
    adopt(app, &written, false);
    Ok(written)
}

/// Takes the native keys from `file`; `notify` tells the UI the file changed outside the app.
fn adopt(app: Option<&AppHandle>, file: &ConfigFile, notify: bool) {
    let next = Native::from_raw(&file.raw);
    let changed = {
        let mut cur = match state().native.write() {
            Ok(g) => g,
            Err(_) => return,
        };
        let changed = *cur != next;
        *cur = next.clone();
        changed
    };
    logging::set_min_level(if cfg!(debug_assertions) {
        Level::Debug.min(next.log_level)
    } else {
        next.log_level
    });
    logging::set_upload(next.log_upload);
    if let Some(app) = app {
        if changed {
            crate::voice::config_changed(app);
            crate::mainwin::config_changed(app);
            crate::browser::config_changed(app);
        }
        if notify {
            let _ = app.emit(CHANGED_EVENT, file);
        }
    }
}

/// Reads the file at startup and applies it.
pub fn load_at_startup() -> ConfigFile {
    let file = read();
    if let Some(p) = path() {
        if let Ok(mut seen) = state().seen.lock() {
            *seen = stamp(&p);
        }
    }
    if let Some(err) = &file.error {
        logging::warn(
            "config",
            "config.json unreadable, using defaults",
            json!({ "error": err }),
        );
    }
    adopt(None, &file, false);
    file
}

/// Fallback polling interval (seconds) on non-kqueue platforms while the main window is visible.
const CONFIG_POLL_VISIBLE_SECS: u64 = 15;
/// Fallback polling interval (seconds) on non-kqueue platforms while the main window is hidden.
const CONFIG_POLL_HIDDEN_SECS: u64 = 120;
/// Maximum consecutive re-read passes if `config.json` changes mid-read.
const CONFIG_ADOPT_CONVERGENCE_PASSES: usize = 4;

fn check_and_adopt_external_change(app: &AppHandle, p: &Path) {
    for _ in 0..CONFIG_ADOPT_CONVERGENCE_PASSES {
        let before = stamp(p);
        let changed = match state().seen.lock() {
            Ok(mut seen) if *seen != before => {
                *seen = before;
                true
            }
            _ => false,
        };
        if !changed {
            break;
        }
        let file = read_at(p);
        logging::info(
            "config",
            "config.json changed outside the app",
            json!({ "exists": file.exists }),
        );
        adopt(Some(app), &file, true);
        if stamp(p) == before {
            break;
        }
    }
}

/// Watches `config.json` via macOS `kqueue(EVFILT_VNODE)` on both its parent directory and the
/// current live inode so atomic renames, deletes, recreations, and in-place writes are noticed
/// immediately with **0 polling wakeups/s** when idle.
///
/// Key concurrency invariant: whenever `file_fd` is bound (at startup or after any directory/file
/// event), we compare `fstat(fd)` against `stat(file_path)` *after* `EV_ADD` completes, retrying
/// until the watched fd's `(dev, ino)` matches the live path on disk. Dropping the watcher wakes
/// `kevent()` cleanly via `EVFILT_USER`, joins the thread, and closes every descriptor without leaks.
#[cfg(target_os = "macos")]
pub struct MacosConfigWatcher {
    kq: libc::c_int,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

#[cfg(target_os = "macos")]
const KQUEUE_STOP_IDENT: libc::uintptr_t = 1;
#[cfg(target_os = "macos")]
const KQUEUE_REBIND_MAX_ATTEMPTS: usize = 16;
/// Single-shot convergence timeout (ms) used ONLY when 16 consecutive rebind attempts raced with
/// an ongoing atomic-rename storm; steady-state idle always blocks with `timeout = NULL` (0 wakes/s).
#[cfg(target_os = "macos")]
const KQUEUE_UNSTABLE_RETRY_MS: i64 = 25;

#[cfg(target_os = "macos")]
impl MacosConfigWatcher {
    fn stat_dev_ino(path: &Path) -> Option<(u64, u64)> {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::metadata(path).ok()?;
        Some((meta.dev(), meta.ino()))
    }

    fn fstat_dev_ino(fd: libc::c_int) -> Option<(u64, u64)> {
        if fd < 0 {
            return None;
        }
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut st) } != 0 {
            return None;
        }
        Some((st.st_dev as u64, st.st_ino as u64))
    }

    fn register_vnode(kq: libc::c_int, fd: libc::c_int) -> bool {
        let ev = libc::kevent {
            ident: fd as libc::uintptr_t,
            filter: libc::EVFILT_VNODE,
            flags: libc::EV_ADD | libc::EV_CLEAR | libc::EV_ENABLE,
            fflags: libc::NOTE_WRITE
                | libc::NOTE_RENAME
                | libc::NOTE_DELETE
                | libc::NOTE_ATTRIB
                | libc::NOTE_EXTEND
                | libc::NOTE_LINK
                | libc::NOTE_REVOKE,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        unsafe { libc::kevent(kq, &ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) >= 0 }
    }

    fn register_stop_event(kq: libc::c_int) -> bool {
        let ev = libc::kevent {
            ident: KQUEUE_STOP_IDENT,
            filter: libc::EVFILT_USER,
            flags: libc::EV_ADD | libc::EV_CLEAR,
            fflags: 0,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        unsafe { libc::kevent(kq, &ev, 1, std::ptr::null_mut(), 0, std::ptr::null()) >= 0 }
    }

    fn sync_dir_watch(
        kq: libc::c_int,
        dir_path: &Path,
        dir_fd: &mut libc::c_int,
        dir_id: &mut Option<(u64, u64)>,
        force_rebind: bool,
    ) -> bool {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let disk_id = Self::stat_dev_ino(dir_path);
        if !force_rebind && *dir_id == disk_id && *dir_fd >= 0 {
            return true;
        }
        let Ok(cstr) = CString::new(dir_path.as_os_str().as_bytes()) else {
            return false;
        };
        let fd = unsafe { libc::open(cstr.as_ptr(), libc::O_EVTONLY | libc::O_CLOEXEC) };
        if fd < 0 {
            return false;
        }
        let opened_id = Self::fstat_dev_ino(fd);
        if !Self::register_vnode(kq, fd) {
            unsafe { libc::close(fd) };
            return false;
        }
        if *dir_fd >= 0 {
            unsafe { libc::close(*dir_fd) };
        }
        *dir_fd = fd;
        *dir_id = opened_id;
        true
    }

    /// Synchronizes `file_fd` with the live `(dev, ino)` currently at `file_path`.
    /// Returns `true` when `file_fd` is verified against `stat(file_path)` after `EV_ADD`
    /// (or the file is absent), or `false` if concurrent atomic renames raced past the retry cap.
    fn sync_file_watch(
        kq: libc::c_int,
        file_path: &Path,
        file_fd: &mut libc::c_int,
        file_id: &mut Option<(u64, u64)>,
        force_rebind: bool,
    ) -> bool {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let disk_id = Self::stat_dev_ino(file_path);
        if !force_rebind && *file_id == disk_id && (disk_id.is_none() || *file_fd >= 0) {
            return true;
        }
        for _ in 0..KQUEUE_REBIND_MAX_ATTEMPTS {
            if *file_fd >= 0 {
                unsafe { libc::close(*file_fd) };
                *file_fd = -1;
                *file_id = None;
            }
            if Self::stat_dev_ino(file_path).is_none() {
                return true;
            }
            let Ok(cstr) = CString::new(file_path.as_os_str().as_bytes()) else {
                return true;
            };
            let fd = unsafe { libc::open(cstr.as_ptr(), libc::O_EVTONLY | libc::O_CLOEXEC) };
            if fd < 0 {
                if Self::stat_dev_ino(file_path).is_none() {
                    return true;
                }
                continue;
            }
            let Some(opened_id) = Self::fstat_dev_ino(fd) else {
                unsafe { libc::close(fd) };
                continue;
            };
            if !Self::register_vnode(kq, fd) {
                unsafe { libc::close(fd) };
                return false;
            }
            // Re-verify path inode AFTER registering EVFILT_VNODE so a concurrent atomic rename
            // between `open()` and `kevent(EV_ADD)` can NEVER strand `file_fd` on an unlinked inode.
            if Self::stat_dev_ino(file_path) == Some(opened_id) {
                *file_fd = fd;
                *file_id = Some(opened_id);
                return true;
            }
            unsafe { libc::close(fd) };
        }
        false
    }

    pub fn start_with_callback<F>(file_path: PathBuf, mut on_change: F) -> Option<Self>
    where
        F: FnMut(&Path) + Send + 'static,
    {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;

        let dir_path = file_path.parent()?.to_path_buf();
        let _ = fs::create_dir_all(&dir_path);

        let kq = unsafe { libc::kqueue() };
        if kq < 0 {
            return None;
        }
        if !Self::register_stop_event(kq) {
            unsafe { libc::close(kq) };
            return None;
        }

        let mut dir_fd: libc::c_int = -1;
        let mut dir_id: Option<(u64, u64)> = None;
        if !Self::sync_dir_watch(kq, &dir_path, &mut dir_fd, &mut dir_id, true) {
            unsafe { libc::close(kq) };
            return None;
        }

        let mut file_fd: libc::c_int = -1;
        let mut file_id: Option<(u64, u64)> = None;
        let initial_file_stable =
            Self::sync_file_watch(kq, &file_path, &mut file_fd, &mut file_id, true);

        let stop = Arc::new(AtomicBool::new(false));
        let stop_worker = Arc::clone(&stop);

        let spawned = std::thread::Builder::new()
            .name("pocket-cfg-watch".into())
            .spawn(move || {
                let _ = crate::qos::set_current_thread_qos(crate::qos::QosClass::Background);
                let mut rebind_unstable = !initial_file_stable;
                let mut events = [libc::kevent {
                    ident: 0,
                    filter: 0,
                    flags: 0,
                    fflags: 0,
                    data: 0,
                    udata: std::ptr::null_mut(),
                }; 8];

                loop {
                    if stop_worker.load(Ordering::Acquire) {
                        break;
                    }
                    let timeout_spec = libc::timespec {
                        tv_sec: 0,
                        tv_nsec: KQUEUE_UNSTABLE_RETRY_MS * 1_000_000,
                    };
                    let timeout_ptr = if rebind_unstable {
                        &timeout_spec as *const libc::timespec
                    } else {
                        std::ptr::null()
                    };
                    let n = unsafe {
                        libc::kevent(
                            kq,
                            std::ptr::null(),
                            0,
                            events.as_mut_ptr(),
                            events.len() as libc::c_int,
                            timeout_ptr,
                        )
                    };
                    if n < 0 {
                        let err = std::io::Error::last_os_error();
                        if err.kind() == std::io::ErrorKind::Interrupted {
                            continue;
                        }
                        break;
                    }

                    let mut should_stop = stop_worker.load(Ordering::Acquire);
                    let mut dir_force_rebind = false;
                    let mut file_force_rebind = false;
                    for ev in &events[..(n as usize)] {
                        if ev.filter == libc::EVFILT_USER && ev.ident == KQUEUE_STOP_IDENT {
                            should_stop = true;
                            break;
                        }
                        let evicted = (ev.fflags
                            & (libc::NOTE_DELETE | libc::NOTE_RENAME | libc::NOTE_REVOKE))
                            != 0;
                        if evicted && dir_fd >= 0 && ev.ident == dir_fd as libc::uintptr_t {
                            dir_force_rebind = true;
                        }
                        if evicted && file_fd >= 0 && ev.ident == file_fd as libc::uintptr_t {
                            file_force_rebind = true;
                        }
                    }
                    if should_stop {
                        break;
                    }

                    let dir_ok = Self::sync_dir_watch(
                        kq,
                        &dir_path,
                        &mut dir_fd,
                        &mut dir_id,
                        dir_force_rebind,
                    );
                    let file_ok = Self::sync_file_watch(
                        kq,
                        &file_path,
                        &mut file_fd,
                        &mut file_id,
                        file_force_rebind,
                    );
                    rebind_unstable = !dir_ok || !file_ok;

                    // Invoke change adoption AFTER the live inode watch is armed so any write
                    // during or after `on_change` posts a fresh kevent on the live fd.
                    on_change(&file_path);
                }

                if file_fd >= 0 {
                    unsafe { libc::close(file_fd) };
                }
                if dir_fd >= 0 {
                    unsafe { libc::close(dir_fd) };
                }
            });

        match spawned {
            Ok(handle) => Some(Self {
                kq,
                stop,
                thread: Some(handle),
            }),
            Err(_) => {
                if file_fd >= 0 {
                    unsafe { libc::close(file_fd) };
                }
                if dir_fd >= 0 {
                    unsafe { libc::close(dir_fd) };
                }
                unsafe { libc::close(kq) };
                None
            }
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for MacosConfigWatcher {
    fn drop(&mut self) {
        use std::sync::atomic::Ordering;

        self.stop.store(true, Ordering::Release);
        let wake_ev = libc::kevent {
            ident: KQUEUE_STOP_IDENT,
            filter: libc::EVFILT_USER,
            flags: 0,
            fflags: libc::NOTE_TRIGGER,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        unsafe {
            let _ = libc::kevent(
                self.kq,
                &wake_ev,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            );
        }
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
        unsafe { libc::close(self.kq) };
    }
}

#[cfg(target_os = "macos")]
fn start_macos_kqueue_watch(app: AppHandle, file_path: PathBuf) -> bool {
    static WATCHER: OnceLock<MacosConfigWatcher> = OnceLock::new();
    if WATCHER.get().is_some() {
        return true;
    }
    let Some(watcher) = MacosConfigWatcher::start_with_callback(file_path, move |p| {
        check_and_adopt_external_change(&app, p);
    }) else {
        return false;
    };
    let _ = WATCHER.set(watcher);
    true
}

/// Notices edits by the CLI or by hand: event-driven `kqueue(EVFILT_VNODE)` on macOS
/// (0 polling wakeups/s), falling back to a coarse visibility-aware timer elsewhere.
pub fn start_watch(app: AppHandle) {
    #[cfg(target_os = "macos")]
    if let Some(p) = path() {
        if start_macos_kqueue_watch(app.clone(), p) {
            return;
        }
    }
    tauri::async_runtime::spawn(async move {
        loop {
            let every = if crate::resources::window_visible() {
                CONFIG_POLL_VISIBLE_SECS
            } else {
                CONFIG_POLL_HIDDEN_SECS
            };
            tokio::time::sleep(Duration::from_secs(every)).await;
            let Some(p) = path() else { continue };
            check_and_adopt_external_change(&app, &p);
        }
    });
}

/// For the diagnostics bundle: where the file is and what it holds (it never holds secrets).
pub fn diagnostics() -> Value {
    let f = read();
    json!({ "path": f.path, "exists": f.exists, "error": f.error, "content": f.raw })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apply_keeps_unknown_and_sets_version() {
        let raw = json!({ "version": 1, "future": { "x": 1 }, "general": { "theme": "dark", "zzz": true } });
        let mut ch = Map::new();
        ch.insert("general.theme".into(), json!("light"));
        ch.insert("voiceInput.mode".into(), json!("toggle"));
        let out = apply(&raw, &ch);
        assert_eq!(out["future"]["x"], 1);
        assert_eq!(out["general"]["zzz"], true);
        assert_eq!(out["general"]["theme"], "light");
        assert_eq!(out["voiceInput"]["mode"], "toggle");
        assert_eq!(out["version"], 1);
    }

    #[test]
    fn apply_null_removes_and_drops_empty_sections() {
        let raw = json!({ "version": 3, "voiceInput": { "mode": "toggle" } });
        let mut ch = Map::new();
        ch.insert("voiceInput.mode".into(), Value::Null);
        let out = apply(&raw, &ch);
        assert!(out.get("voiceInput").is_none());
        assert_eq!(out["version"], 3, "a newer version number is kept");
    }

    #[test]
    fn rejects_secrets_and_bad_shapes() {
        assert!(check_change("general.apiKey", &json!("x")).is_err());
        assert!(check_change("logging.token", &json!("x")).is_err());
        assert!(check_change("general", &json!(true)).is_err());
        assert!(check_change("general.theme", &json!({ "a": 1 })).is_err());
        assert!(check_change("update.mirrors", &json!(["https://m.example.com/"])).is_ok());
    }

    #[test]
    fn native_defaults_and_ranges() {
        let n = Native::from_raw(
            &json!({ "voiceInput": { "maxSeconds": 9999, "mode": "toggle", "hotkey": "RightOption" }, "logging": { "level": "warn" } }),
        );
        assert_eq!(n.voice_max_seconds, 60);
        assert_eq!(n.voice_mode, "toggle");
        assert_eq!(n.voice_hotkey, "RightOption");
        assert_eq!(n.log_level, Level::Warn);
        assert_eq!(n.browser_cookie_import, "ask");
        assert!(n.browser_auto_import_cookies);
        assert_eq!(n.browser_auto_import_source, "auto");
        assert_eq!(Native::from_raw(&json!({})), Native::default());

        let auto_custom = Native::from_raw(&json!({
            "browser": {
                "cookieImport": "off",
                "autoImportCookies": false,
                "autoImportSource": "chrome:Profile 1"
            }
        }));
        assert_eq!(auto_custom.browser_cookie_import, "off");
        assert!(!auto_custom.browser_auto_import_cookies);
        assert_eq!(auto_custom.browser_auto_import_source, "chrome:Profile 1");
    }

    #[test]
    fn atomic_write_replaces_and_is_private() {
        let dir = std::env::temp_dir().join(format!("hp-config-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let p = dir.join("sub").join(FILE_NAME);
        write_atomic(&p, b"{\"version\":1}\n").unwrap();
        write_atomic(&p, b"{\"version\":1,\"general\":{}}\n").unwrap();
        assert_eq!(
            fs::read_to_string(&p).unwrap(),
            "{\"version\":1,\"general\":{}}\n"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&p).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let leftovers = fs::read_dir(p.parent().unwrap()).unwrap().count();
        assert_eq!(leftovers, 1, "no temp files left behind");
        let f = read_at(&p);
        assert!(f.exists && f.error.is_none());
        fs::write(&p, "{ not json").unwrap();
        assert!(read_at(&p).error.is_some());
        let _ = fs::remove_dir_all(&dir);
    }
}
