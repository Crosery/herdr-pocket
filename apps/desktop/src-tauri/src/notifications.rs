//! Cross-platform native OS notifications & selectable system notification sounds
//! (macOS, Windows, Linux).
//!
//! - **macOS**: uses `UNUserNotificationCenter` (with a `UNUserNotificationCenterDelegate` so
//!   foreground banners display cleanly and clicking a banner focuses the main window) when
//!   running inside an `.app` bundle, and falls back to `tauri-plugin-notification` in unpackaged
//!   dev runs. Enumerates `/System/Library/Sounds` + `~/Library/Sounds` and plays via `NSSound`
//!   (with per-play volume and instant cut-over on rapid preview clicks).
//! - **Windows**: uses `tauri-plugin-notification` (WinRT Toast), enumerates curated `.wav`
//!   files in `%SystemRoot%\Media` + Win32 system aliases, and plays via `PlaySoundW`
//!   (`SND_ASYNC | SND_NODEFAULT`, zero console window).
//! - **Linux**: uses `tauri-plugin-notification` (freedesktop D-Bus `org.freedesktop.Notifications`)
//!   with `notify-send` fallback, enumerates freedesktop/XDG sound theme files, and plays via
//!   `pw-play` / `paplay` / `canberra-gtk-play` / `aplay`.

use crate::logging;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::AppHandle;

#[cfg(not(target_os = "macos"))]
use tauri_plugin_notification::NotificationExt;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SystemSoundItem {
    /// Stable cross-call ID, e.g. `"system:Glass"`, `"system:Windows Notify Messaging"`,
    /// `"system:alias:SystemNotification"`, or `"system:message-new-instant"`.
    pub id: String,
    /// Raw stem / identifier without prefix.
    pub name: String,
    /// Friendly display label for the picker.
    pub label: String,
    /// `"macos" | "windows" | "linux"`.
    pub source: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoundCatalog {
    pub platform: &'static str,
    pub system_sounds: Vec<SystemSoundItem>,
    pub default_blocked: String,
    pub default_done: String,
    pub default_error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationStatus {
    pub platform: &'static str,
    /// `"granted" | "denied" | "notDetermined" | "provisional" | "unknown"`
    pub permission: &'static str,
    pub can_open_settings: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendNativeNotificationReq {
    pub title: String,
    pub body: String,
    #[serde(default)]
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    pub subtitle: Option<String>,
    /// `"default"` asks the OS notification itself to play its native default sound;
    /// `"none"` / `None` posts the OS banner silently so our chosen sound plays with zero double-ding.
    #[serde(default)]
    pub os_sound: Option<String>,
    /// Optional native sound ID (`"system:..."`) to play immediately when delivered.
    #[serde(default)]
    pub sound_id: Option<String>,
    /// Playback volume in `0.05..=1.0` (used on macOS / Linux).
    #[serde(default)]
    pub volume: Option<f32>,
    /// Reserved for callers requesting explicit foreground banner display (e.g. test button).
    #[serde(default)]
    pub force_foreground: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendNativeNotificationResult {
    pub delivered: bool,
    pub permission: &'static str,
    pub backend: &'static str,
    /// True when the native OS notification or native sound player actually played audio.
    pub sound_played: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

pub(crate) fn current_platform() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

/// Validates a sound stem / name from frontend input: blocks any path separator, traversal,
/// NUL byte, or control character so resolution is strictly confined to allowlisted directories.
pub(crate) fn sanitize_sound_stem(raw: &str) -> Option<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return None;
    }
    if trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed)
}

fn clamp_volume(v: Option<f32>) -> f32 {
    match v {
        Some(x) if x.is_finite() => x.clamp(0.05, 1.0),
        _ => 0.75,
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_sound_label(stem: &str) -> String {
    let zh = match stem {
        "Glass" => Some("清脆玻璃"),
        "Ping" => Some("轻脆提示"),
        "Pop" => Some("轻快气泡"),
        "Hero" => Some("明亮和弦"),
        "Submarine" => Some("声纳回响"),
        "Tink" => Some("轻敲铃音"),
        "Purr" => Some("柔和低鸣"),
        "Bottle" => Some("瓶口清音"),
        "Blow" => Some("柔和气鸣"),
        "Funk" => Some("节奏重音"),
        "Frog" => Some("轻促短音"),
        "Morse" => Some("电报短促"),
        "Sosumi" => Some("经典轻鸣"),
        "Basso" => Some("低沉警示"),
        _ => None,
    };
    match zh {
        Some(desc) => format!("{stem} · {desc}"),
        None => stem.to_string(),
    }
}

#[cfg_attr(not(windows), allow(dead_code))]
const WINDOWS_CURATED_WAVS: &[(&str, &str)] = &[
    ("Windows Notify System Generic", "系统通用通知"),
    ("Windows Notify Messaging", "即时消息"),
    ("Windows Notify Email", "邮件提示"),
    ("Windows Notify Calendar", "日程提醒"),
    ("Windows Notify", "经典通知"),
    ("Windows Ding", "清脆叮咚"),
    ("Windows Background", "轻柔提示"),
    ("Windows Exclamation", "警示提示"),
    ("Windows Foreground", "前台提示"),
    ("Windows Chord", "和弦提示"),
    ("Windows Critical Stop", "异常停止"),
    ("chimes", "Chimes · 风铃"),
    ("notify", "Notify · 轻脆提示"),
    ("tada", "Tada · 完成欢呼"),
];

#[cfg_attr(not(windows), allow(dead_code))]
const WINDOWS_SOUND_ALIASES: &[(&str, &str)] = &[
    ("SystemNotification", "Windows 通知提示音"),
    ("SystemAsterisk", "Windows 信息提示音"),
    ("SystemExclamation", "Windows 警示提示音"),
    ("SystemHand", "Windows 异常提示音"),
    ("SystemDefault", "Windows 默认提示音"),
];

#[cfg_attr(any(target_os = "macos", windows), allow(dead_code))]
const LINUX_CURATED_SOUNDS: &[(&str, &str)] = &[
    ("message-new-instant", "即时消息"),
    ("complete", "任务完成"),
    ("bell", "提示铃声"),
    ("dialog-information", "信息提示"),
    ("dialog-warning", "注意提醒"),
    ("dialog-error", "异常警报"),
    ("message", "系统消息"),
    ("service-login", "状态上线"),
    ("phone-incoming-call", "呼入提示"),
];

fn pick_default_id(items: &[SystemSoundItem], preferred: &[&str], fallback: &str) -> String {
    for want in preferred {
        if let Some(hit) = items.iter().find(|it| it.id == *want || it.name == *want) {
            return hit.id.clone();
        }
    }
    items
        .first()
        .map(|it| it.id.clone())
        .unwrap_or_else(|| fallback.to_string())
}

#[cfg_attr(all(unix, not(target_os = "macos")), allow(dead_code))]
fn scan_dir_audio_files(dir: &Path, exts: &[&str]) -> Vec<(String, PathBuf)> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in rd.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            continue;
        };
        if !exts.iter().any(|allowed| ext.eq_ignore_ascii_case(allowed)) {
            continue;
        }
        let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
            continue;
        };
        if sanitize_sound_stem(stem).is_some() {
            out.push((stem.to_string(), path));
        }
    }
    out.sort_by(|a, b| a.0.to_lowercase().cmp(&b.0.to_lowercase()));
    out
}

#[cfg(target_os = "macos")]
fn macos_sound_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![PathBuf::from("/System/Library/Sounds")];
    if let Some(home) = crate::home_dir() {
        dirs.push(home.join("Library").join("Sounds"));
    }
    dirs
}

#[cfg(target_os = "macos")]
fn resolve_macos_sound_file(stem: &str) -> Option<PathBuf> {
    let stem = sanitize_sound_stem(stem)?;
    let exts = ["aiff", "caf", "wav", "m4a"];
    for dir in macos_sound_dirs() {
        for ext in exts {
            let candidate = dir.join(format!("{stem}.{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        for (found_stem, path) in scan_dir_audio_files(&dir, &exts) {
            if found_stem.eq_ignore_ascii_case(stem) {
                return Some(path);
            }
        }
    }
    None
}

#[cfg(windows)]
fn windows_media_dir() -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .or_else(|| std::env::var_os("WINDIR"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join("Media")
}

#[cfg(windows)]
fn resolve_windows_wav(stem: &str) -> Option<PathBuf> {
    let stem = sanitize_sound_stem(stem)?;
    let dir = windows_media_dir();
    let exact = dir.join(format!("{stem}.wav"));
    if exact.is_file() {
        return Some(exact);
    }
    for (found_stem, path) in scan_dir_audio_files(&dir, &["wav"]) {
        if found_stem.eq_ignore_ascii_case(stem) {
            return Some(path);
        }
    }
    None
}

#[cfg(all(unix, not(target_os = "macos")))]
fn linux_sound_dirs() -> Vec<PathBuf> {
    let mut dirs = vec![
        PathBuf::from("/usr/share/sounds/freedesktop/stereo"),
        PathBuf::from("/usr/share/sounds/Yaru/stereo"),
        PathBuf::from("/usr/share/sounds/ubuntu/stereo"),
        PathBuf::from("/usr/share/sounds/ocean/stereo"),
        PathBuf::from("/usr/share/sounds/gnome/default/alerts"),
    ];
    if let Some(home) = crate::home_dir() {
        dirs.push(home.join(".local/share/sounds"));
    }
    dirs
}

#[cfg(all(unix, not(target_os = "macos")))]
fn resolve_linux_sound_file(stem: &str) -> Option<PathBuf> {
    let stem = sanitize_sound_stem(stem)?;
    let exts = ["oga", "ogg", "wav"];
    for dir in linux_sound_dirs() {
        for ext in exts {
            let candidate = dir.join(format!("{stem}.{ext}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn build_sound_catalog() -> SoundCatalog {
    #[cfg(target_os = "macos")]
    {
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        let priority = [
            "Glass",
            "Ping",
            "Pop",
            "Hero",
            "Submarine",
            "Tink",
            "Purr",
            "Bottle",
            "Blow",
            "Funk",
            "Frog",
            "Morse",
            "Sosumi",
            "Basso",
        ];
        let mut all_stems: Vec<String> = Vec::new();
        for dir in macos_sound_dirs() {
            for (stem, _) in scan_dir_audio_files(&dir, &["aiff", "caf", "wav", "m4a"]) {
                if seen.insert(stem.to_lowercase()) {
                    all_stems.push(stem);
                }
            }
        }
        // Order curated Apple standard sounds first, followed by any user-installed sounds.
        for name in priority {
            if let Some(pos) = all_stems.iter().position(|s| s.eq_ignore_ascii_case(name)) {
                let stem = all_stems.remove(pos);
                items.push(SystemSoundItem {
                    id: format!("system:{stem}"),
                    label: macos_sound_label(&stem),
                    name: stem,
                    source: "macos",
                });
            }
        }
        for stem in all_stems {
            items.push(SystemSoundItem {
                id: format!("system:{stem}"),
                label: macos_sound_label(&stem),
                name: stem,
                source: "macos",
            });
        }
        let default_blocked = pick_default_id(&items, &["Glass", "Ping"], "chime:bright");
        let default_done = pick_default_id(&items, &["Pop", "Hero", "Tink"], "chime:soft");
        let default_error = pick_default_id(&items, &["Basso", "Sosumi", "Funk"], "chime:alert");
        SoundCatalog {
            platform: "macos",
            system_sounds: items,
            default_blocked,
            default_done,
            default_error,
        }
    }

    #[cfg(windows)]
    {
        let media_dir = windows_media_dir();
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        for (stem, zh) in WINDOWS_CURATED_WAVS {
            let path = media_dir.join(format!("{stem}.wav"));
            if path.is_file() && seen.insert(stem.to_lowercase()) {
                items.push(SystemSoundItem {
                    id: format!("system:{stem}"),
                    name: (*stem).to_string(),
                    label: if zh.contains('·') {
                        (*zh).to_string()
                    } else {
                        format!("{stem} · {zh}")
                    },
                    source: "windows",
                });
            }
        }
        // Always offer Win32 system aliases as reliable fallbacks on minimal Windows SKUs.
        for (alias, zh) in WINDOWS_SOUND_ALIASES {
            if seen.insert(format!("alias:{alias}").to_lowercase()) {
                items.push(SystemSoundItem {
                    id: format!("system:alias:{alias}"),
                    name: (*alias).to_string(),
                    label: (*zh).to_string(),
                    source: "windows",
                });
            }
        }
        let default_blocked = pick_default_id(
            &items,
            &[
                "Windows Notify Messaging",
                "Windows Notify",
                "Windows Ding",
                "system:alias:SystemNotification",
            ],
            "chime:bright",
        );
        let default_done = pick_default_id(
            &items,
            &[
                "Windows Notify System Generic",
                "Windows Background",
                "chimes",
                "system:alias:SystemAsterisk",
            ],
            "chime:soft",
        );
        let default_error = pick_default_id(
            &items,
            &[
                "Windows Exclamation",
                "Windows Critical Stop",
                "system:alias:SystemExclamation",
            ],
            "chime:alert",
        );
        SoundCatalog {
            platform: "windows",
            system_sounds: items,
            default_blocked,
            default_done,
            default_error,
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        for (stem, zh) in LINUX_CURATED_SOUNDS {
            if resolve_linux_sound_file(stem).is_some() && seen.insert(stem.to_lowercase()) {
                items.push(SystemSoundItem {
                    id: format!("system:{stem}"),
                    name: (*stem).to_string(),
                    label: format!("{stem} · {zh}"),
                    source: "linux",
                });
            }
        }
        if items.is_empty() {
            // Expose standard freedesktop sound IDs even if files live in non-standard XDG paths
            // so `canberra-gtk-play -i <id>` can still play them.
            for (stem, zh) in LINUX_CURATED_SOUNDS.iter().take(6) {
                items.push(SystemSoundItem {
                    id: format!("system:{stem}"),
                    name: (*stem).to_string(),
                    label: format!("{stem} · {zh}"),
                    source: "linux",
                });
            }
        }
        let default_blocked = pick_default_id(
            &items,
            &["message-new-instant", "dialog-warning", "bell"],
            "chime:bright",
        );
        let default_done = pick_default_id(
            &items,
            &["complete", "dialog-information", "message"],
            "chime:soft",
        );
        let default_error = pick_default_id(
            &items,
            &["dialog-error", "dialog-warning", "bell"],
            "chime:alert",
        );
        SoundCatalog {
            platform: "linux",
            system_sounds: items,
            default_blocked,
            default_done,
            default_error,
        }
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject, Bool};
    use objc2::{define_class, msg_send, AnyThread};
    use objc2_app_kit::NSSound;
    use objc2_foundation::{NSObject, NSObjectProtocol, NSString};
    use std::cell::RefCell;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::OnceLock;
    use std::time::Duration;

    #[link(name = "UserNotifications", kind = "framework")]
    extern "C" {}

    static NOTIFICATION_APP: OnceLock<AppHandle> = OnceLock::new();
    static DELEGATE_INSTALLED: OnceLock<bool> = OnceLock::new();
    static NOTIF_SEQ: AtomicU64 = AtomicU64::new(1);

    thread_local! {
        static ACTIVE_SOUND: RefCell<Option<Retained<NSSound>>> = const { RefCell::new(None) };
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[name = "PocketNotificationDelegate"]
        struct PocketNotificationDelegate;

        unsafe impl NSObjectProtocol for PocketNotificationDelegate {}

        impl PocketNotificationDelegate {
            #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
            fn will_present(
                &self,
                _center: &AnyObject,
                _notification: &AnyObject,
                completion_handler: &block2::DynBlock<dyn Fn(usize)>,
            ) {
                // UNNotificationPresentationOptionSound (1<<1) | List (1<<3) | Banner (1<<4).
                const BANNER_LIST_SOUND: usize = (1 << 1) | (1 << 3) | (1 << 4);
                completion_handler.call((BANNER_LIST_SOUND,));
            }

            #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
            fn did_receive_response(
                &self,
                _center: &AnyObject,
                _response: &AnyObject,
                completion_handler: &block2::DynBlock<dyn Fn()>,
            ) {
                if let Some(app) = NOTIFICATION_APP.get() {
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        crate::mainwin::show_main(&handle, "notification");
                    });
                }
                completion_handler.call(());
            }
        }
    );

    impl PocketNotificationDelegate {
        fn new() -> Retained<Self> {
            let this = Self::alloc().set_ivars(());
            unsafe { msg_send![super(this), init] }
        }
    }

    fn is_running_inside_app_bundle() -> bool {
        let Some(bundle_cls) = AnyClass::get(c"NSBundle") else {
            return false;
        };
        let bundle: *mut AnyObject = unsafe { msg_send![bundle_cls, mainBundle] };
        if bundle.is_null() {
            return false;
        }
        let bid: *mut NSString = unsafe { msg_send![bundle, bundleIdentifier] };
        if bid.is_null() {
            return false;
        }
        let bpath: *mut NSString = unsafe { msg_send![bundle, bundlePath] };
        if bpath.is_null() {
            return false;
        }
        let path_str = unsafe { (*bpath).to_string() };
        path_str.ends_with(".app")
    }

    fn current_center() -> Option<*mut AnyObject> {
        if !is_running_inside_app_bundle() {
            return None;
        }
        let cls = AnyClass::get(c"UNUserNotificationCenter")?;
        let center: *mut AnyObject = unsafe { msg_send![cls, currentNotificationCenter] };
        if center.is_null() {
            None
        } else {
            Some(center)
        }
    }

    pub fn init_delegate(app: &AppHandle) {
        let _ = NOTIFICATION_APP.set(app.clone());
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let _ = DELEGATE_INSTALLED.get_or_init(|| {
                let Some(center) = current_center() else {
                    return false;
                };
                let delegate = PocketNotificationDelegate::new();
                let ptr: *const PocketNotificationDelegate = Retained::as_ptr(&delegate);
                unsafe {
                    let _: () = msg_send![center, setDelegate: ptr];
                }
                // UNUserNotificationCenter.delegate is weak; keep the singleton alive for process lifetime.
                std::mem::forget(delegate);
                logging::info(
                    "notify",
                    "macOS UNUserNotificationCenterDelegate installed",
                    json!({ "bundle": true }),
                );
                let _ = handle;
                true
            });
        });
    }

    fn query_un_status(center: *mut AnyObject) -> &'static str {
        let (tx, rx) = std::sync::mpsc::channel::<isize>();
        let block = block2::RcBlock::new(move |settings: *mut AnyObject| {
            let status: isize = if settings.is_null() {
                -1
            } else {
                unsafe { msg_send![settings, authorizationStatus] }
            };
            let _ = tx.send(status);
        });
        unsafe {
            let _: () = msg_send![center, getNotificationSettingsWithCompletionHandler: &*block];
        }
        match rx.recv_timeout(Duration::from_millis(1500)) {
            Ok(0) => "notDetermined",
            Ok(1) => "denied",
            Ok(2) | Ok(4) => "granted",
            Ok(3) => "provisional",
            _ => "unknown",
        }
    }

    fn request_un_authorization(center: *mut AnyObject) -> bool {
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        let block = block2::RcBlock::new(move |granted: Bool, _err: *mut AnyObject| {
            let _ = tx.send(granted.as_bool());
        });
        // UNAuthorizationOptionBadge (1<<0) | Sound (1<<1) | Alert (1<<2)
        const OPTS: usize = (1 << 0) | (1 << 1) | (1 << 2);
        unsafe {
            let _: () = msg_send![
                center,
                requestAuthorizationWithOptions: OPTS,
                completionHandler: &*block
            ];
        }
        rx.recv_timeout(Duration::from_secs(30)).unwrap_or(false)
    }

    pub fn permission_status() -> NotificationStatus {
        let Some(center) = current_center() else {
            return NotificationStatus {
                platform: "macos",
                permission: "unknown",
                can_open_settings: true,
                note: Some("当前以未打包开发模式运行，通知将走系统兼容通道".into()),
            };
        };
        let perm = query_un_status(center);
        let note = match perm {
            "denied" => Some("macOS 系统设置中已关闭 Herdr Pocket 的通知权限，请在系统设置中开启横幅通知".into()),
            "notDetermined" => Some("首次发送测试通知时，macOS 会弹出系统通知授权提示".into()),
            _ => None,
        };
        NotificationStatus {
            platform: "macos",
            permission: perm,
            can_open_settings: true,
            note,
        }
    }

    pub fn play_sound(app: &AppHandle, stem: &str, volume: f32) -> Result<bool, String> {
        use std::sync::{atomic::AtomicBool, Arc};

        let path = resolve_macos_sound_file(stem)
            .ok_or_else(|| format!("未找到系统提示音：{stem}"))?;
        let path_str = path.to_string_lossy().into_owned();
        let path_for_main = path_str.clone();
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_for_main = Arc::clone(&cancelled);
        let (tx, rx) = std::sync::mpsc::sync_channel::<bool>(1);
        let run_err = app.run_on_main_thread(move || {
            if cancelled_for_main.load(Ordering::Acquire) {
                return;
            }
            let ns_path = NSString::from_str(&path_for_main);
            let sound = NSSound::initWithContentsOfFile_byReference(
                NSSound::alloc(),
                &ns_path,
                true,
            );
            let ok = if let Some(snd) = sound {
                snd.setVolume(volume);
                let started = snd.play();
                ACTIVE_SOUND.with(|slot| {
                    if let Some(prev) = slot.borrow_mut().take() {
                        prev.stop();
                    }
                    if started {
                        *slot.borrow_mut() = Some(snd);
                    }
                });
                started
            } else {
                false
            };
            let _ = tx.send(ok);
        });
        if run_err.is_ok() && rx.recv_timeout(Duration::from_millis(800)).unwrap_or(false) {
            return Ok(true);
        }
        // Prevent a late main-thread closure from double-playing once we fall back to afplay.
        cancelled.store(true, Ordering::Release);
        let vol_arg = format!("{volume:.2}");
        let mut child = std::process::Command::new("/usr/bin/afplay")
            .args(["-v", &vol_arg, &path_str])
            .spawn()
            .map_err(|e| format!("播放系统提示音失败：{e}"))?;
        // Reap the fallback child process so it never lingers as a zombie.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(true)
    }

    pub fn send_native(
        app: &AppHandle,
        req: &SendNativeNotificationReq,
    ) -> SendNativeNotificationResult {
        use tauri_plugin_notification::NotificationExt;

        let os_default_sound = req.os_sound.as_deref() == Some("default");
        let Some(center) = current_center() else {
            // Unpackaged dev binary: deliver via tauri-plugin-notification without touching UNCenter.
            let mut b = app.notification().builder().title(&req.title).body(&req.body);
            if os_default_sound {
                b = b.sound("Glass");
            }
            return match b.show() {
                Ok(()) => SendNativeNotificationResult {
                    delivered: true,
                    permission: "unknown",
                    backend: "tauri-plugin",
                    sound_played: os_default_sound,
                    detail: None,
                },
                Err(e) => SendNativeNotificationResult {
                    delivered: false,
                    permission: "unknown",
                    backend: "tauri-plugin",
                    sound_played: false,
                    detail: Some(format!("发送系统通知失败：{e}")),
                },
            };
        };

        let mut perm = query_un_status(center);
        if perm == "notDetermined" {
            let granted = request_un_authorization(center);
            perm = if granted { "granted" } else { query_un_status(center) };
        }
        if perm == "denied" {
            return SendNativeNotificationResult {
                delivered: false,
                permission: "denied",
                backend: "macos-un",
                sound_played: false,
                detail: Some("macOS 系统设置中已关闭 Herdr Pocket 的通知权限，请先开启「允许通知」".into()),
            };
        }

        let Some(content_cls) = AnyClass::get(c"UNMutableNotificationContent") else {
            return SendNativeNotificationResult {
                delivered: false,
                permission: perm,
                backend: "macos-un",
                sound_played: false,
                detail: Some("macOS 通知框架不可用".into()),
            };
        };
        let Some(req_cls) = AnyClass::get(c"UNNotificationRequest") else {
            return SendNativeNotificationResult {
                delivered: false,
                permission: perm,
                backend: "macos-un",
                sound_played: false,
                detail: Some("macOS 通知请求类不可用".into()),
            };
        };

        let content: Retained<AnyObject> = unsafe { msg_send![content_cls, new] };
        let ns_title = NSString::from_str(&req.title);
        let ns_body = NSString::from_str(&req.body);
        unsafe {
            let _: () = msg_send![&*content, setTitle: &*ns_title];
            let _: () = msg_send![&*content, setBody: &*ns_body];
            if let Some(sub) = req.subtitle.as_deref().filter(|s| !s.is_empty()) {
                let ns_sub = NSString::from_str(sub);
                let _: () = msg_send![&*content, setSubtitle: &*ns_sub];
            }
            if os_default_sound {
                if let Some(sound_cls) = AnyClass::get(c"UNNotificationSound") {
                    let def_sound: *mut AnyObject = msg_send![sound_cls, defaultSound];
                    if !def_sound.is_null() {
                        let _: () = msg_send![&*content, setSound: def_sound];
                    }
                }
            }
        }

        let seq = NOTIF_SEQ.fetch_add(1, Ordering::Relaxed);
        let id = NSString::from_str(&format!("herdr-pocket-{seq}"));
        let null_trigger: *const AnyObject = std::ptr::null();
        let notif_req: *mut AnyObject = unsafe {
            msg_send![
                req_cls,
                requestWithIdentifier: &*id,
                content: &*content,
                trigger: null_trigger
            ]
        };
        if notif_req.is_null() {
            return SendNativeNotificationResult {
                delivered: false,
                permission: perm,
                backend: "macos-un",
                sound_played: false,
                detail: Some("无法构造 macOS 系统通知请求".into()),
            };
        }

        let (tx, rx) = std::sync::mpsc::channel::<Option<String>>();
        let block = block2::RcBlock::new(move |err: *mut AnyObject| {
            let msg = if err.is_null() {
                None
            } else {
                let desc: *mut NSString = unsafe { msg_send![err, localizedDescription] };
                if desc.is_null() {
                    Some("macOS 系统通知发送被拒绝".into())
                } else {
                    Some(unsafe { (*desc).to_string() })
                }
            };
            let _ = tx.send(msg);
        });
        unsafe {
            let _: () = msg_send![center, addNotificationRequest: notif_req, withCompletionHandler: &*block];
        }
        match rx.recv_timeout(Duration::from_secs(2)) {
            Ok(None) => SendNativeNotificationResult {
                delivered: true,
                permission: perm,
                backend: "macos-un",
                sound_played: os_default_sound,
                detail: None,
            },
            Ok(Some(err)) => SendNativeNotificationResult {
                delivered: false,
                permission: perm,
                backend: "macos-un",
                sound_played: false,
                detail: Some(err),
            },
            Err(_) => SendNativeNotificationResult {
                delivered: true,
                permission: perm,
                backend: "macos-un",
                sound_played: os_default_sound,
                detail: None,
            },
        }
    }

    pub fn open_settings() -> Result<(), String> {
        for url in [
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
            "x-apple.systempreferences:com.apple.preference.notifications",
        ] {
            if std::process::Command::new("/usr/bin/open")
                .arg(url)
                .status()
                .is_ok_and(|s| s.success())
            {
                return Ok(());
            }
        }
        Err("无法跳转到 macOS 通知设置，请手动打开「系统设置 → 通知」".into())
    }
}

#[cfg(windows)]
mod win {
    use super::*;
    use windows_sys::Win32::Media::Audio::{
        PlaySoundW, SND_ALIAS, SND_ASYNC, SND_FILENAME, SND_NODEFAULT,
    };

    fn to_wide(s: &str) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn play_sound(stem: &str) -> Result<bool, String> {
        if let Some(alias) = stem.strip_prefix("alias:") {
            let allowed = WINDOWS_SOUND_ALIASES.iter().any(|(a, _)| *a == alias);
            if !allowed {
                return Err(format!("不支持的 Windows 系统音效别名：{alias}"));
            }
            let wide = to_wide(alias);
            let ok = unsafe {
                PlaySoundW(
                    wide.as_ptr(),
                    std::ptr::null_mut(),
                    SND_ALIAS | SND_ASYNC | SND_NODEFAULT,
                )
            };
            return Ok(ok != 0);
        }
        let path = resolve_windows_wav(stem)
            .ok_or_else(|| format!("未找到 Windows 系统提示音：{stem}"))?;
        let wide = to_wide(&path.to_string_lossy());
        let ok = unsafe {
            PlaySoundW(
                wide.as_ptr(),
                std::ptr::null_mut(),
                SND_FILENAME | SND_ASYNC | SND_NODEFAULT,
            )
        };
        Ok(ok != 0)
    }

    pub fn play_default() -> Result<bool, String> {
        play_sound("alias:SystemNotification")
            .or_else(|_| play_sound("alias:SystemDefault"))
    }

    pub fn permission_status() -> NotificationStatus {
        NotificationStatus {
            platform: "windows",
            permission: "granted",
            can_open_settings: true,
            note: Some("若未看到右下角横幅，请确认 Windows「通知」与「专注助手 / 勿扰模式」未静音".into()),
        }
    }

    pub fn open_settings() -> Result<(), String> {
        tauri_plugin_opener::open_url("ms-settings:notifications", None::<&str>)
            .map_err(|e| format!("无法打开 Windows 通知设置：{e}"))
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod linux {
    use super::*;
    use std::process::{Child, Command, Stdio};
    use std::sync::Mutex;

    static LAST_PLAYER: Mutex<Option<Child>> = Mutex::new(None);

    fn spawn_player(mut cmd: Command) -> Result<bool, String> {
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cmd.spawn().map_err(|e| format!("播放系统提示音失败：{e}"))?;
        if let Ok(mut guard) = LAST_PLAYER.lock() {
            if let Some(mut prev) = guard.take() {
                let _ = prev.kill();
                let _ = prev.wait();
            }
            *guard = Some(child);
        }
        Ok(true)
    }

    fn has_cmd(name: &str) -> bool {
        let Some(paths) = std::env::var_os("PATH") else {
            return false;
        };
        std::env::split_paths(&paths).any(|dir| dir.join(name).is_file())
    }

    pub fn play_sound(stem: &str, volume: f32) -> Result<bool, String> {
        let stem = sanitize_sound_stem(stem).ok_or_else(|| "提示音名称无效".to_string())?;
        if let Some(path) = resolve_linux_sound_file(stem) {
            if has_cmd("pw-play") {
                let mut cmd = Command::new("pw-play");
                cmd.args(["--volume", &format!("{volume:.2}")]).arg(&path);
                if let Ok(true) = spawn_player(cmd) {
                    return Ok(true);
                }
            }
            if has_cmd("paplay") {
                let pa_vol = ((volume * 65536.0).round() as u32).clamp(3277, 65536);
                let mut cmd = Command::new("paplay");
                cmd.arg(format!("--volume={pa_vol}")).arg(&path);
                if let Ok(true) = spawn_player(cmd) {
                    return Ok(true);
                }
            }
            if has_cmd("canberra-gtk-play") {
                let mut cmd = Command::new("canberra-gtk-play");
                cmd.arg("-f").arg(&path);
                if let Ok(true) = spawn_player(cmd) {
                    return Ok(true);
                }
            }
            if has_cmd("aplay")
                && path
                    .extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| e.eq_ignore_ascii_case("wav"))
            {
                let mut cmd = Command::new("aplay");
                cmd.arg("-q").arg(&path);
                if let Ok(true) = spawn_player(cmd) {
                    return Ok(true);
                }
            }
        }
        if has_cmd("canberra-gtk-play") {
            let mut cmd = Command::new("canberra-gtk-play");
            cmd.args(["-i", stem]);
            return spawn_player(cmd);
        }
        Err("当前 Linux 环境未找到 pw-play / paplay / canberra-gtk-play，将自动改用内置铃声".into())
    }

    pub fn permission_status() -> NotificationStatus {
        let has_dbus = std::env::var_os("DBUS_SESSION_BUS_ADDRESS").is_some()
            || Path::new(&format!("/run/user/{}/bus", unsafe { libc::geteuid() })).exists();
        let has_notify_send = has_cmd("notify-send");
        let can_open = has_cmd("gnome-control-center")
            || has_cmd("systemsettings")
            || has_cmd("systemsettings5")
            || has_cmd("xfce4-notifyd-config");
        NotificationStatus {
            platform: "linux",
            permission: if has_dbus || has_notify_send {
                "granted"
            } else {
                "unknown"
            },
            can_open_settings: can_open,
            note: if has_dbus || has_notify_send {
                None
            } else {
                Some("未检测到桌面通知守护进程（org.freedesktop.Notifications / notify-send）".into())
            },
        }
    }

    pub fn open_settings() -> Result<(), String> {
        let candidates: &[(&str, &[&str])] = &[
            ("gnome-control-center", &["notifications"]),
            ("systemsettings", &["kcm_notifications"]),
            ("systemsettings5", &["kcm_notifications"]),
            ("xfce4-notifyd-config", &[]),
        ];
        for (bin, args) in candidates {
            if has_cmd(bin) {
                Command::new(bin)
                    .args(*args)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| format!("无法打开系统通知设置：{e}"))?;
                return Ok(());
            }
        }
        Err("未找到当前桌面环境的通知设置入口，请在系统设置中检查通知选项".into())
    }

    pub fn send_notify_send_fallback(title: &str, body: &str) -> Result<(), String> {
        if !has_cmd("notify-send") {
            return Err("未安装 notify-send 且 D-Bus 通知服务不可用".into());
        }
        let status = Command::new("notify-send")
            .args(["-a", "Herdr Pocket", "--", title, body])
            .status()
            .map_err(|e| format!("调用 notify-send 失败：{e}"))?;
        if status.success() {
            Ok(())
        } else {
            Err("notify-send 发送系统通知失败".into())
        }
    }
}

/// Called once during `on_setup` to register platform notification delegates.
pub fn init(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    mac::init_delegate(app);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

pub fn play_native_sound_id(app: &AppHandle, sound_id: &str, volume: f32) -> Result<bool, String> {
    let trimmed = sound_id.trim();
    if trimmed.is_empty() || trimmed == "none" || trimmed == "silent" {
        return Ok(true);
    }
    if trimmed == "system:default" {
        #[cfg(target_os = "macos")]
        return mac::play_sound(app, "Glass", volume);
        #[cfg(windows)]
        {
            let _ = (app, volume);
            return win::play_default();
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            let _ = app;
            return linux::play_sound("message-new-instant", volume);
        }
    }
    let Some(stem) = trimmed.strip_prefix("system:") else {
        return Ok(false);
    };
    #[cfg(target_os = "macos")]
    {
        mac::play_sound(app, stem, volume)
    }
    #[cfg(windows)]
    {
        let _ = (app, volume);
        win::play_sound(stem)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = app;
        linux::play_sound(stem, volume)
    }
}

#[tauri::command]
pub async fn notification_sound_catalog() -> SoundCatalog {
    tauri::async_runtime::spawn_blocking(build_sound_catalog)
        .await
        .unwrap_or_else(|_| build_sound_catalog())
}

#[tauri::command]
pub async fn notification_play_sound(
    app: AppHandle,
    sound_id: String,
    volume: Option<f32>,
) -> Result<bool, String> {
    let vol = clamp_volume(volume);
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || play_native_sound_id(&handle, &sound_id, vol))
        .await
        .map_err(|e| format!("播放任务异常：{e}"))?
}

#[tauri::command]
pub async fn notification_permission_status(_app: AppHandle) -> NotificationStatus {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "macos")]
        {
            mac::permission_status()
        }
        #[cfg(windows)]
        {
            win::permission_status()
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            linux::permission_status()
        }
    })
    .await
    .unwrap_or_else(|_| NotificationStatus {
        platform: current_platform(),
        permission: "unknown",
        can_open_settings: false,
        note: None,
    })
}

#[tauri::command]
pub async fn notification_open_settings() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        #[cfg(target_os = "macos")]
        {
            mac::open_settings()
        }
        #[cfg(windows)]
        {
            win::open_settings()
        }
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            linux::open_settings()
        }
    })
    .await
    .map_err(|e| format!("打开系统通知设置异常：{e}"))?
}

#[tauri::command]
pub async fn notification_send_native(
    app: AppHandle,
    req: SendNativeNotificationReq,
) -> SendNativeNotificationResult {
    let handle = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _ = req.force_foreground;
        let mut res = {
            #[cfg(target_os = "macos")]
            {
                mac::send_native(&handle, &req)
            }
            #[cfg(windows)]
            {
                let os_default = req.os_sound.as_deref() == Some("default");
                let mut builder = handle
                    .notification()
                    .builder()
                    .title(&req.title)
                    .body(&req.body);
                if os_default {
                    builder = builder.sound("Default");
                }
                match builder.show() {
                    Ok(()) => SendNativeNotificationResult {
                        delivered: true,
                        permission: "granted",
                        backend: "tauri-plugin",
                        sound_played: os_default,
                        detail: None,
                    },
                    Err(e) => SendNativeNotificationResult {
                        delivered: false,
                        permission: "unknown",
                        backend: "tauri-plugin",
                        sound_played: false,
                        detail: Some(format!("发送 Windows 系统通知失败：{e}")),
                    },
                }
            }
            #[cfg(all(unix, not(target_os = "macos")))]
            {
                let os_default = req.os_sound.as_deref() == Some("default");
                let mut builder = handle
                    .notification()
                    .builder()
                    .title(&req.title)
                    .body(&req.body);
                if os_default {
                    builder = builder.sound("message-new-instant");
                }
                match builder.show() {
                    Ok(()) => SendNativeNotificationResult {
                        delivered: true,
                        permission: "granted",
                        backend: "tauri-plugin",
                        sound_played: os_default,
                        detail: None,
                    },
                    Err(dbus_err) => match linux::send_notify_send_fallback(&req.title, &req.body) {
                        Ok(()) => SendNativeNotificationResult {
                            delivered: true,
                            permission: "granted",
                            backend: "linux-notify-send",
                            sound_played: false,
                            detail: None,
                        },
                        Err(fallback_err) => SendNativeNotificationResult {
                            delivered: false,
                            permission: "unknown",
                            backend: "none",
                            sound_played: false,
                            detail: Some(format!("{dbus_err}；{fallback_err}")),
                        },
                    },
                }
            }
        };

        if let Some(sound_id) = req.sound_id.as_deref() {
            if sound_id.starts_with("system:") && sound_id != "system:default" {
                let vol = clamp_volume(req.volume);
                match play_native_sound_id(&handle, sound_id, vol) {
                    Ok(true) => {
                        res.sound_played = true;
                    }
                    Ok(false) => {}
                    Err(err) => {
                        logging::warn(
                            "notify",
                            "native notification sound playback failed",
                            json!({ "soundId": sound_id, "error": err }),
                        );
                    }
                }
            }
        }
        res
    })
    .await
    .unwrap_or_else(|e| SendNativeNotificationResult {
        delivered: false,
        permission: "unknown",
        backend: "none",
        sound_played: false,
        detail: Some(format!("发送系统通知任务异常：{e}")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_sound_stem_rejects_traversal_and_control_chars() {
        assert_eq!(sanitize_sound_stem("Glass"), Some("Glass"));
        assert_eq!(
            sanitize_sound_stem("Windows Notify System Generic"),
            Some("Windows Notify System Generic")
        );
        assert_eq!(
            sanitize_sound_stem("message-new-instant"),
            Some("message-new-instant")
        );
        assert_eq!(sanitize_sound_stem(""), None);
        assert_eq!(sanitize_sound_stem("   "), None);
        assert_eq!(sanitize_sound_stem("../etc/passwd"), None);
        assert_eq!(sanitize_sound_stem("a/b"), None);
        assert_eq!(sanitize_sound_stem(r"a\b"), None);
        assert_eq!(sanitize_sound_stem("D:evil"), None);
        assert_eq!(sanitize_sound_stem("Glass\0.aiff"), None);
        assert_eq!(sanitize_sound_stem("Glass\nPing"), None);
    }

    #[test]
    fn build_sound_catalog_discovers_platform_sounds_and_valid_defaults() {
        let cat = build_sound_catalog();
        assert_eq!(cat.platform, current_platform());
        assert!(!cat.default_blocked.is_empty());
        assert!(!cat.default_done.is_empty());
        assert!(!cat.default_error.is_empty());
        #[cfg(target_os = "macos")]
        {
            assert!(
                cat.system_sounds.iter().any(|s| s.id == "system:Glass"),
                "expected Glass in macOS system sounds, got {:?}",
                cat.system_sounds
            );
            assert!(cat.system_sounds.iter().any(|s| s.id == "system:Pop"));
            assert!(cat.system_sounds.iter().any(|s| s.id == "system:Basso"));
            assert_eq!(cat.default_blocked, "system:Glass");
            assert_eq!(cat.default_done, "system:Pop");
            assert_eq!(cat.default_error, "system:Basso");
        }
    }

    #[test]
    fn clamp_volume_bounds_and_handles_non_finite() {
        assert_eq!(clamp_volume(None), 0.75);
        assert_eq!(clamp_volume(Some(f32::NAN)), 0.75);
        assert_eq!(clamp_volume(Some(f32::INFINITY)), 0.75);
        assert_eq!(clamp_volume(Some(-1.0)), 0.05);
        assert_eq!(clamp_volume(Some(2.5)), 1.0);
        assert_eq!(clamp_volume(Some(0.4)), 0.4);
    }
}
