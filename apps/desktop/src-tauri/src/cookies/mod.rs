//! Cookie import from the person's installed Chromium browsers into the
//! built-in browser panel, so sites they are signed in to stay signed in.
//!
//! Only on request, per browser profile and per domain. The Cookies database
//! is copied to a private temp folder and read there; values are decrypted in
//! memory and handed straight to the panel's webview (`set_cookie`). Names and
//! values are never logged, stored elsewhere or sent anywhere; logs carry
//! counts only.
//!
//! macOS: AES-128-CBC with a key derived from the browser's Keychain item
//! ("Chrome Safe Storage" etc.); macOS asks the person to allow that access.
//! Windows: AES-256-GCM with the DPAPI-protected key in "Local State" (v10/v11).
//! Values with Chrome's app-bound encryption ("v20", Chrome 127+ on Windows) can
//! only be unwrapped by the browser's own SYSTEM service; they are skipped and
//! counted.

#[cfg(any(target_os = "macos", windows))]
mod sqlite;

use crate::logging;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// Folder name (`Default`, `Profile 1`): what `cookie_domains` / `cookie_import` take.
    pub id: String,
    /// The name the browser shows.
    pub name: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub id: &'static str,
    pub name: &'static str,
    pub profiles: Vec<Profile>,
    /// Import can work at all for this browser here.
    pub importable: bool,
    /// Chinese, shown next to the browser (prompts, limits).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainCount {
    pub domain: String,
    pub count: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub imported: usize,
    pub expired: usize,
    /// Session cookies (no expiry), skipped unless asked for.
    pub session: usize,
    /// Windows app-bound encryption (v20): cannot be read by other programs.
    pub app_bound: usize,
    pub failed: usize,
    pub domains: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieSourceFingerprint {
    pub source_id: String,
    pub browser: String,
    pub profile: String,
    pub label: String,
    pub fingerprint: String,
    pub latest_mtime_ms: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieAutoSyncRequest {
    pub target: String,
    #[serde(default, alias = "space_id")]
    pub space_id: Option<String>,
    #[serde(default, alias = "preferred_source", alias = "preferred")]
    pub preferred_source: Option<String>,
    #[serde(default, alias = "last_fingerprint")]
    pub last_fingerprint: Option<String>,
    #[serde(default)]
    pub interactive: Option<bool>,
    #[serde(default)]
    pub force: Option<bool>,
    #[serde(default, alias = "reload_panels")]
    pub reload_panels: Option<bool>,
    #[serde(default, alias = "target_url", alias = "url")]
    pub target_url: Option<String>,
}

/// Returns `true` when `url` is a local preview, loopback, blank, blob, or data URL that never
/// requires importing cookies from the user's system browser (avoiding 120–260ms Chrome DB/Keychain work).
pub fn should_skip_auto_cookie_sync_for_url(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("pocket-local://")
        || lower.starts_with("file://")
        || lower.starts_with("about:")
        || lower.starts_with("blob:")
        || lower.starts_with("data:")
    {
        return true;
    }
    if lower.starts_with("http://") || lower.starts_with("https://") {
        let Ok(parsed) = url::Url::parse(trimmed) else {
            return false;
        };
        return match parsed.host() {
            Some(url::Host::Domain(d)) => {
                matches!(
                    d.to_ascii_lowercase().as_str(),
                    "localhost" | "pocket-local.localhost"
                )
            }
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        };
    }
    false
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CookieAutoSyncResult {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domains: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unchanged: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chunks: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

impl CookieAutoSyncResult {
    fn status_only(status: &'static str, reason: Option<String>) -> Self {
        Self {
            status,
            source_id: None,
            source_label: None,
            fingerprint: None,
            imported: None,
            domains: None,
            skipped: None,
            unchanged: None,
            duration_ms: None,
            chunks: None,
            reason: reason.map(|r| crate::redact::line(&r, 240)),
        }
    }
}

/// Maximum number of `NSHTTPCookie` writes dispatched in a single AppKit main-thread slice.
/// Keeping each slice <= 32 cookies caps main-thread work to ~1-2ms so 120Hz rendering never stalls.
pub const MAC_COOKIE_WRITE_CHUNK_SIZE: usize = 32;
/// Off-main-thread pacing yield between consecutive `WKHTTPCookieStore` chunks (ms).
pub const MAC_COOKIE_WRITE_CHUNK_YIELD_MS: u64 = 10;

/// Partitions `total` cookie writes into bounded `[start..end)` chunk ranges.
pub fn plan_cookie_write_chunks(total: usize, chunk_size: usize) -> Vec<std::ops::Range<usize>> {
    if total == 0 {
        return Vec::new();
    }
    let step = chunk_size.max(1);
    let mut out = Vec::with_capacity(total.div_ceil(step));
    let mut start = 0;
    while start < total {
        let end = (start + step).min(total);
        out.push(start..end);
        start = end;
    }
    out
}

/// Content-hash incremental diff cache keyed by `(target_key, source_id)`.
/// Stores ONLY SHA-256 digests of cookie payloads — never plaintext cookie values.
#[derive(Debug, Default)]
pub struct CookieSyncDiffCache {
    by_target: HashMap<String, (String, HashMap<(String, String, String), [u8; 32]>)>,
}

pub struct CookieDiffPlan {
    pub changed: Vec<Plain>,
    pub unchanged_count: usize,
    pub next_hashes: HashMap<(String, String, String), [u8; 32]>,
}

impl CookieSyncDiffCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn cookie_identity(p: &Plain) -> (String, String, String) {
        (
            p.host_key.to_ascii_lowercase(),
            p.path.clone(),
            p.name.clone(),
        )
    }

    pub fn cookie_content_hash(p: &Plain) -> [u8; 32] {
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        h.update(p.host_key.as_bytes());
        h.update(b"\0");
        h.update(p.path.as_bytes());
        h.update(b"\0");
        h.update(p.name.as_bytes());
        h.update(b"\0");
        h.update(p.value.as_bytes());
        h.update(b"\0");
        h.update(p.expires.unwrap_or(-1).to_le_bytes());
        h.update([u8::from(p.secure), u8::from(p.http_only)]);
        h.update(p.same_site.to_le_bytes());
        if let Some(pk) = &p.partition_key {
            h.update(pk.top_level_site.as_bytes());
            h.update([u8::from(pk.has_cross_site_ancestor)]);
        }
        h.finalize().into()
    }

    /// Filters `plains` to ONLY cookies whose content digest changed since the last committed sync
    /// for `(target_key, source_id)`. Never mutates the cache until `commit()` is called after a
    /// successful write.
    pub fn diff_for_target(
        &self,
        target_key: &str,
        source_id: &str,
        plains: Vec<Plain>,
        force_full: bool,
    ) -> CookieDiffPlan {
        let prev_map = if force_full {
            None
        } else {
            self.by_target
                .get(target_key)
                .filter(|(sid, _)| sid == source_id)
                .map(|(_, m)| m)
        };
        let mut next_hashes = HashMap::with_capacity(plains.len());
        let mut changed = Vec::new();
        let mut unchanged_count = 0usize;
        for p in plains {
            let key = Self::cookie_identity(&p);
            let digest = Self::cookie_content_hash(&p);
            let same = prev_map
                .and_then(|m| m.get(&key))
                .is_some_and(|prev| prev == &digest);
            next_hashes.insert(key, digest);
            if same {
                unchanged_count += 1;
            } else {
                changed.push(p);
            }
        }
        CookieDiffPlan {
            changed,
            unchanged_count,
            next_hashes,
        }
    }

    pub fn commit(
        &mut self,
        target_key: &str,
        source_id: &str,
        hashes: HashMap<(String, String, String), [u8; 32]>,
    ) {
        self.by_target
            .insert(target_key.to_string(), (source_id.to_string(), hashes));
    }

    pub fn cached_count(&self, target_key: &str, source_id: &str) -> usize {
        self.by_target
            .get(target_key)
            .filter(|(sid, _)| sid == source_id)
            .map(|(_, m)| m.len())
            .unwrap_or(0)
    }

    pub fn invalidate_prefix(&mut self, prefix: &str) {
        self.by_target
            .retain(|k, _| k != prefix && !k.starts_with(&format!("{prefix}:")));
    }
}

fn sync_diff_cache() -> &'static Mutex<CookieSyncDiffCache> {
    static CACHE: OnceLock<Mutex<CookieSyncDiffCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(CookieSyncDiffCache::new()))
}

pub fn invalidate_sync_cache(target_prefix: &str) {
    if let Ok(mut guard) = sync_diff_cache().lock() {
        guard.invalidate_prefix(target_prefix);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum CookieReadError {
    PermissionDenied(String),
    SourceLocked(String),
    NoSource(String),
    Other(String),
}

impl CookieReadError {
    pub(crate) fn message(&self) -> &str {
        match self {
            Self::PermissionDenied(m)
            | Self::SourceLocked(m)
            | Self::NoSource(m)
            | Self::Other(m) => m,
        }
    }

    #[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
    pub(crate) fn into_message(self) -> String {
        match self {
            Self::PermissionDenied(m)
            | Self::SourceLocked(m)
            | Self::NoSource(m)
            | Self::Other(m) => m,
        }
    }
}

#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum CachedKeyState {
    Derived(Vec<u8>),
    Denied {
        #[allow(dead_code)]
        code: i32,
        reason: String,
    },
    Missing {
        reason: String,
    },
}

#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum CachedKeyFetchErr {
    Denied { code: i32, reason: String },
    Missing { reason: String },
    Other(String),
}

#[cfg_attr(not(any(target_os = "macos", windows)), allow(dead_code))]
fn key_cache() -> &'static Mutex<HashMap<&'static str, CachedKeyState>> {
    static CACHE: OnceLock<Mutex<HashMap<&'static str, CachedKeyState>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

#[cfg_attr(not(any(target_os = "macos", windows, test)), allow(dead_code))]
fn resolve_cached_key_in(
    cache: &Mutex<HashMap<&'static str, CachedKeyState>>,
    cache_key: &'static str,
    interactive: bool,
    fetch: impl FnOnce() -> Result<Vec<u8>, CachedKeyFetchErr>,
) -> Result<Vec<u8>, CookieReadError> {
    if let Ok(mut map) = cache.lock() {
        if let Some(entry) = map.get(cache_key) {
            match entry {
                CachedKeyState::Derived(bytes) => return Ok(bytes.clone()),
                CachedKeyState::Denied { reason, .. } => {
                    if !interactive {
                        return Err(CookieReadError::PermissionDenied(reason.clone()));
                    }
                    // Explicit interactive retry clears the session denial latch and re-attempts once.
                    map.remove(cache_key);
                }
                CachedKeyState::Missing { reason } => {
                    if !interactive {
                        return Err(CookieReadError::NoSource(reason.clone()));
                    }
                    map.remove(cache_key);
                }
            }
        }
    }

    match fetch() {
        Ok(bytes) => {
            if let Ok(mut map) = cache.lock() {
                map.insert(cache_key, CachedKeyState::Derived(bytes.clone()));
            }
            Ok(bytes)
        }
        Err(CachedKeyFetchErr::Denied { code, reason }) => {
            if let Ok(mut map) = cache.lock() {
                map.insert(
                    cache_key,
                    CachedKeyState::Denied {
                        code,
                        reason: reason.clone(),
                    },
                );
            }
            Err(CookieReadError::PermissionDenied(reason))
        }
        Err(CachedKeyFetchErr::Missing { reason }) => {
            if let Ok(mut map) = cache.lock() {
                map.insert(
                    cache_key,
                    CachedKeyState::Missing {
                        reason: reason.clone(),
                    },
                );
            }
            Err(CookieReadError::NoSource(reason))
        }
        Err(CachedKeyFetchErr::Other(reason)) => Err(CookieReadError::Other(reason)),
    }
}

struct Browser {
    id: &'static str,
    name: &'static str,
    /// User-data folder, relative to ~/Library/Application Support (macOS) or %LOCALAPPDATA% (Windows).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    mac_dir: &'static str,
    #[cfg_attr(not(windows), allow(dead_code))]
    win_dir: &'static str,
    /// Keychain service and account (macOS).
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    keychain: (&'static str, &'static str),
}

const BROWSERS: &[Browser] = &[
    Browser {
        id: "chrome",
        name: "Google Chrome",
        mac_dir: "Google/Chrome",
        win_dir: r"Google\Chrome\User Data",
        keychain: ("Chrome Safe Storage", "Chrome"),
    },
    Browser {
        id: "edge",
        name: "Microsoft Edge",
        mac_dir: "Microsoft Edge",
        win_dir: r"Microsoft\Edge\User Data",
        keychain: ("Microsoft Edge Safe Storage", "Microsoft Edge"),
    },
    Browser {
        id: "brave",
        name: "Brave",
        mac_dir: "BraveSoftware/Brave-Browser",
        win_dir: r"BraveSoftware\Brave-Browser\User Data",
        keychain: ("Brave Safe Storage", "Brave"),
    },
    Browser {
        id: "arc",
        name: "Arc",
        mac_dir: "Arc/User Data",
        win_dir: "",
        keychain: ("Arc Safe Storage", "Arc"),
    },
    Browser {
        id: "chromium",
        name: "Chromium",
        mac_dir: "Chromium",
        win_dir: r"Chromium\User Data",
        keychain: ("Chromium Safe Storage", "Chromium"),
    },
    Browser {
        id: "vivaldi",
        name: "Vivaldi",
        mac_dir: "Vivaldi",
        win_dir: r"Vivaldi\User Data",
        keychain: ("Vivaldi Safe Storage", "Vivaldi"),
    },
    Browser {
        id: "chrome-canary",
        name: "Chrome Canary",
        mac_dir: "Google/Chrome Canary",
        win_dir: r"Google\Chrome SxS\User Data",
        keychain: ("Chrome Safe Storage", "Chrome"),
    },
    Browser {
        id: "comet",
        name: "Comet",
        mac_dir: "Comet",
        win_dir: r"Perplexity\Comet\User Data",
        keychain: ("Comet Safe Storage", "Comet"),
    },
    Browser {
        id: "helium",
        name: "Helium",
        mac_dir: "net.imput.helium",
        win_dir: "",
        keychain: ("Helium Storage Key", "Helium"),
    },
    Browser {
        id: "dia",
        name: "Dia",
        mac_dir: "Dia/User Data",
        win_dir: "",
        keychain: ("Dia Safe Storage", "Dia"),
    },
    Browser {
        id: "tabbit",
        name: "Tabbit",
        mac_dir: "Tabbit",
        win_dir: "",
        keychain: ("Tabbit Safe Storage", "Tabbit"),
    },
];

fn firefox_profiles_dir() -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        return home()
            .map(|h| h.join("Library/Application Support/Firefox/Profiles"))
            .filter(|p| p.is_dir());
    }
    #[cfg(windows)]
    {
        return std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .map(|d| d.join(r"Mozilla\Firefox\Profiles"))
            .filter(|p| p.is_dir());
    }
    #[allow(unreachable_code)]
    None
}

fn firefox_profiles() -> Vec<(Profile, PathBuf)> {
    let Some(dir) = firefox_profiles_dir() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let path = e.path();
            let db = path.join("cookies.sqlite");
            if path.is_dir() && db.is_file() {
                let id = e.file_name().to_string_lossy().into_owned();
                let name = id.split_once('.').map(|(_, n)| n.to_string()).unwrap_or_else(|| id.clone());
                out.push((Profile { id, name }, db));
            }
        }
    }
    out.sort_by(|a, b| a.0.name.cmp(&b.0.name).then_with(|| a.0.id.cmp(&b.0.id)));
    out
}

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn user_data_dir(b: &Browser) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        return home()
            .map(|h| h.join("Library/Application Support").join(b.mac_dir))
            .filter(|p| p.is_dir());
    }
    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from)?;
        if b.id == "arc" {
            // Arc for Windows is an MSIX package: %LOCALAPPDATA%\Packages\TheBrowserCompany.Arc_<hash>\LocalCache\Local\Arc\User Data
            let packages = local.join("Packages");
            return std::fs::read_dir(packages).ok()?.flatten().find_map(|e| {
                let name = e.file_name().to_string_lossy().into_owned();
                let p = e.path().join(r"LocalCache\Local\Arc\User Data");
                (name.starts_with("TheBrowserCompany.Arc") && p.is_dir()).then_some(p)
            });
        }
        return Some(local.join(b.win_dir)).filter(|p| p.is_dir());
    }
    #[allow(unreachable_code)]
    {
        let _ = (b, home());
        None
    }
}

/// Where a profile keeps its cookies (Chrome 96+ moved them under Network/).
fn cookies_file(profile_dir: &Path) -> Option<PathBuf> {
    [
        profile_dir.join("Network").join("Cookies"),
        profile_dir.join("Cookies"),
    ]
    .into_iter()
    .find(|p| p.is_file())
}

fn profiles(user_data: &Path) -> Vec<Profile> {
    let mut known_dirs = std::collections::BTreeSet::new();
    let mut names: BTreeMap<String, String> = BTreeMap::new();
    if let Some(info_cache) = std::fs::read_to_string(user_data.join("Local State"))
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| {
            v.pointer("/profile/info_cache")
                .and_then(|c| c.as_object())
                .cloned()
        })
    {
        for (dir, info) in info_cache {
            if dir.is_empty() || dir.contains(['/', '\\']) || dir.contains("..") {
                continue;
            }
            known_dirs.insert(dir.clone());
            if let Some(display) = info
                .get("name")
                .and_then(|n| n.as_str())
                .or_else(|| info.get("shortcut_name").and_then(|n| n.as_str()))
                .filter(|n| !n.trim().is_empty())
            {
                names.insert(dir, display.to_string());
            }
        }
    }
    let mut out: Vec<Profile> = std::fs::read_dir(user_data)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| {
                    let path = e.path();
                    if !path.is_dir() {
                        return None;
                    }
                    let id = e.file_name().to_string_lossy().into_owned();
                    let matches_profile =
                        known_dirs.contains(&id) || id == "Default" || id.starts_with("Profile ");
                    (matches_profile && cookies_file(&path).is_some()).then(|| Profile {
                        name: names.get(&id).cloned().unwrap_or_else(|| id.clone()),
                        id,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    out.sort_by(|a, b| (a.id != "Default", &a.id).cmp(&(b.id != "Default", &b.id)));
    out
}

fn file_len_and_mtime_ns(path: &Path) -> Option<(u64, u128)> {
    let meta = std::fs::metadata(path).ok()?;
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    Some((meta.len(), mtime_ns))
}

/// Cheap 3-`stat()` fingerprint over `Cookies`, `Cookies-wal`, and `Cookies-journal`.
/// Never copies the database, never opens SQLite, and never touches OS Keychain/DPAPI.
fn compute_db_fingerprint(db_path: &Path) -> Option<(String, u64)> {
    let (db_len, db_ns) = file_len_and_mtime_ns(db_path)?;
    let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
    let journal_path = PathBuf::from(format!("{}-journal", db_path.display()));
    let (wal_len, wal_ns) = file_len_and_mtime_ns(&wal_path).unwrap_or((0, 0));
    let (journal_len, journal_ns) = file_len_and_mtime_ns(&journal_path).unwrap_or((0, 0));
    let latest_ns = db_ns.max(wal_ns).max(journal_ns);
    let latest_mtime_ms = (latest_ns / 1_000_000) as u64;
    let fingerprint = format!("{db_len}:{db_ns}|{wal_len}:{wal_ns}|{journal_len}:{journal_ns}");
    Some((fingerprint, latest_mtime_ms))
}

/// Reads Chromium `<user_data_dir>/Local State` `/profile/last_used`, rejecting traversal names.
fn local_state_last_used(user_data: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(user_data.join("Local State")).ok()?;
    let val: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let last_used = val
        .pointer("/profile/last_used")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.contains(['/', '\\']) && !s.contains(".."))?;
    Some(last_used.to_string())
}

fn db_and_wal_latest_mtime_ns(db_path: &Path) -> u128 {
    let db_ns = file_len_and_mtime_ns(db_path).map(|(_, ns)| ns).unwrap_or(0);
    let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
    let wal_ns = file_len_and_mtime_ns(&wal_path).map(|(_, ns)| ns).unwrap_or(0);
    db_ns.max(wal_ns)
}

/// Ranks a Chromium browser's profiles for auto-sync:
/// 1. `Local State` `/profile/last_used`
/// 2. Newest `max(Cookies.mtime, Cookies-wal.mtime)`
/// 3. Tie-break `Default`
/// 4. Deterministic profile id order
fn rank_chromium_profiles(user_data: &Path) -> Vec<(Profile, PathBuf)> {
    let last_used = local_state_last_used(user_data);
    let mut ranked: Vec<(bool, u128, bool, Profile, PathBuf)> = profiles(user_data)
        .into_iter()
        .filter_map(|profile| {
            let db_path = cookies_file(&user_data.join(&profile.id))?;
            let is_last_used = last_used.as_deref() == Some(profile.id.as_str());
            let latest_ns = db_and_wal_latest_mtime_ns(&db_path);
            let is_default = profile.id == "Default";
            Some((is_last_used, latest_ns, is_default, profile, db_path))
        })
        .collect();
    ranked.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| b.1.cmp(&a.1))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.3.id.cmp(&b.3.id))
    });
    ranked
        .into_iter()
        .map(|(_, _, _, profile, db_path)| (profile, db_path))
        .collect()
}

#[derive(Debug, Clone)]
struct ResolvedCookieSource {
    source_id: String,
    browser: String,
    profile: String,
    label: String,
    db_path: PathBuf,
}

fn format_source_label(browser_name: &str, profile_name: &str, total_profiles: usize) -> String {
    if total_profiles > 1 {
        format!("{browser_name} · {profile_name}")
    } else {
        browser_name.to_string()
    }
}

fn resolve_chromium_browser(b: &Browser, exact_profile: Option<&str>) -> Option<ResolvedCookieSource> {
    let ud = user_data_dir(b)?;
    let ranked = rank_chromium_profiles(&ud);
    if ranked.is_empty() {
        return None;
    }
    let total = ranked.len();
    let (profile, db_path) = match exact_profile {
        Some(target_id) => {
            if target_id.is_empty() || target_id.contains(['/', '\\']) || target_id.contains("..") {
                return None;
            }
            ranked
                .into_iter()
                .find(|(p, _)| p.id == target_id)
                .or_else(|| {
                    let db = cookies_file(&ud.join(target_id))?;
                    Some((
                        Profile {
                            id: target_id.to_string(),
                            name: target_id.to_string(),
                        },
                        db,
                    ))
                })?
        }
        None => ranked.into_iter().next()?,
    };
    Some(ResolvedCookieSource {
        source_id: format!("{}:{}", b.id, profile.id),
        browser: b.id.to_string(),
        profile: profile.id,
        label: format_source_label(b.name, &profile.name, total),
        db_path,
    })
}

fn resolve_firefox_source(exact_profile: Option<&str>) -> Option<ResolvedCookieSource> {
    let mut ff = firefox_profiles();
    if ff.is_empty() {
        return None;
    }
    let total = ff.len();
    let (profile, db_path) = match exact_profile {
        Some(target_id) => {
            if target_id.is_empty() || target_id.contains(['/', '\\']) || target_id.contains("..") {
                return None;
            }
            ff.into_iter().find(|(p, _)| p.id == target_id)?
        }
        None => {
            ff.sort_by(|a, b| {
                db_and_wal_latest_mtime_ns(&b.1)
                    .cmp(&db_and_wal_latest_mtime_ns(&a.1))
                    .then_with(|| a.0.id.cmp(&b.0.id))
            });
            ff.into_iter().next()?
        }
    };
    Some(ResolvedCookieSource {
        source_id: format!("firefox:{}", profile.id),
        browser: "firefox".to_string(),
        profile: profile.id,
        label: format_source_label("Firefox", &profile.name, total),
        db_path,
    })
}

fn resolve_safari_source() -> Option<ResolvedCookieSource> {
    #[cfg(target_os = "macos")]
    {
        let path = safari_cookies_path()?;
        if std::fs::File::open(&path).is_ok() {
            return Some(ResolvedCookieSource {
                source_id: "safari:Default".to_string(),
                browser: "safari".to_string(),
                profile: "Default".to_string(),
                label: "Safari".to_string(),
                db_path: path,
            });
        }
    }
    None
}

fn resolve_auto_source(preferred: Option<&str>) -> Option<ResolvedCookieSource> {
    if !cfg!(any(target_os = "macos", windows)) {
        return None;
    }
    let pref = preferred
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("auto");

    if let Some((browser_id, profile_id)) = pref.split_once(':') {
        let browser_id = browser_id.trim();
        let profile_id = profile_id.trim();
        if browser_id == "firefox" {
            return resolve_firefox_source(Some(profile_id));
        }
        if browser_id == "safari" {
            return (profile_id.is_empty() || profile_id == "Default")
                .then(resolve_safari_source)
                .flatten();
        }
        let b = BROWSERS.iter().find(|b| b.id == browser_id)?;
        return resolve_chromium_browser(b, Some(profile_id));
    }

    if pref == "chrome" {
        let chrome = BROWSERS.iter().find(|b| b.id == "chrome")?;
        return resolve_chromium_browser(chrome, None);
    }

    if pref == "firefox" {
        return resolve_firefox_source(None);
    }

    if pref == "safari" {
        return resolve_safari_source();
    }

    if pref != "auto" {
        if let Some(b) = BROWSERS.iter().find(|b| b.id == pref) {
            return resolve_chromium_browser(b, None);
        }
        return None;
    }

    // "auto": Chrome first (Local State last_used -> newest Cookies/WAL mtime -> Default),
    // then remaining Chromium-family browsers, then Firefox, then readable Safari.
    for b in BROWSERS {
        if let Some(found) = resolve_chromium_browser(b, None) {
            return Some(found);
        }
    }
    if let Some(found) = resolve_firefox_source(None) {
        return Some(found);
    }
    resolve_safari_source()
}

pub fn source_fingerprint(preferred: Option<&str>) -> Option<CookieSourceFingerprint> {
    let resolved = resolve_auto_source(preferred)?;
    let (fingerprint, latest_mtime_ms) = compute_db_fingerprint(&resolved.db_path)?;
    Some(CookieSourceFingerprint {
        source_id: resolved.source_id,
        browser: resolved.browser,
        profile: resolved.profile,
        label: resolved.label,
        fingerprint,
        latest_mtime_ms,
    })
}

#[cfg(target_os = "macos")]
fn safari_cookies_path() -> Option<PathBuf> {
    let h = home()?;
    let candidates = [
        h.join("Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies"),
        h.join("Library/Cookies/Cookies.binarycookies"),
    ];
    candidates
        .iter()
        .find(|p| p.exists())
        .cloned()
        .or_else(|| candidates.into_iter().next())
}

#[cfg(target_os = "macos")]
fn is_permission_denied(err: &std::io::Error) -> bool {
    err.kind() == std::io::ErrorKind::PermissionDenied
        || err.raw_os_error() == Some(libc::EPERM)
        || err.raw_os_error() == Some(libc::EACCES)
}

pub fn sources() -> Vec<Source> {
    let mut out = Vec::new();
    for b in BROWSERS {
        let Some(dir) = user_data_dir(b) else {
            continue;
        };
        let profiles = profiles(&dir);
        if profiles.is_empty() {
            continue;
        }
        let note = if cfg!(target_os = "macos") {
            Some(format!(
                "导入时 macOS 会询问是否允许访问「{}」钥匙串项目，请点「允许」",
                b.keychain.0
            ))
        } else if matches!(b.id, "chrome" | "brave" | "edge") {
            Some("导入前请先完全退出这个浏览器。新版 Chrome 等在 Windows 上使用「应用绑定加密」，这类 Cookie 无法导入，请在内置浏览器里直接登录".into())
        } else {
            Some("导入前请先完全退出这个浏览器".into())
        };
        out.push(Source {
            id: b.id,
            name: b.name,
            profiles,
            importable: cfg!(any(target_os = "macos", windows)),
            note,
        });
    }
    let ff = firefox_profiles();
    if !ff.is_empty() {
        out.push(Source {
            id: "firefox",
            name: "Firefox",
            profiles: ff.into_iter().map(|(p, _)| p).collect(),
            importable: cfg!(any(target_os = "macos", windows)),
            note: Some("Firefox 的 Cookie 可直接导入，无需解锁钥匙串".into()),
        });
    }
    #[cfg(target_os = "macos")]
    if home().is_some_and(|h| h.join("Library/Containers/com.apple.Safari").exists()) {
        let safari_readable = safari_cookies_path()
            .and_then(|p| std::fs::File::open(p).ok())
            .is_some();
        if safari_readable {
            out.push(Source {
                id: "safari",
                name: "Safari",
                profiles: vec![Profile {
                    id: "Default".into(),
                    name: "Safari".into(),
                }],
                importable: true,
                note: Some("可直接读取 Safari 的 Cookies.binarycookies 进行全量导入".into()),
            });
        } else {
            out.push(Source {
                id: "safari",
                name: "Safari",
                profiles: Vec::new(),
                importable: false,
                note: Some(
                    "读取 Safari 的 Cookies.binarycookies 需要先授予「完全磁盘访问权限」".into(),
                ),
            });
        }
    }
    out
}

fn browser(id: &str) -> Result<&'static Browser, String> {
    BROWSERS
        .iter()
        .find(|b| b.id == id)
        .ok_or_else(|| format!("不支持从 {id} 导入"))
}

/// `.github.com` and `github.com` count as the same site.
pub fn base_domain(host_key: &str) -> String {
    host_key.trim_start_matches('.').to_ascii_lowercase()
}

/// The cookie belongs to one of the `wanted` sites: the same host, a host below it
/// (`api.github.com` for `github.com`), or a domain cookie the site receives
/// (`.github.com` for `www.github.com`). `*` takes every cookie.
pub fn domain_matches(host_key: &str, wanted: &[String]) -> bool {
    let h = base_domain(host_key);
    let domain_cookie = host_key.starts_with('.');
    wanted.iter().any(|w| {
        if w == "*" {
            return true;
        }
        let w = base_domain(w);
        !w.is_empty()
            && (h == w
                || h.ends_with(&format!(".{w}"))
                || (domain_cookie && h.contains('.') && w.ends_with(&format!(".{h}"))))
    })
}

/// Chromium's `expires_utc`: microseconds since 1601-01-01; 0 means a session cookie.
pub fn chrome_time_to_unix(us: i64) -> Option<i64> {
    if us <= 0 {
        return None;
    }
    Some(us / 1_000_000 - 11_644_473_600)
}

/// Removes the SHA-256(host) prefix Chromium adds to plaintexts since cookie DB version 24.
pub fn strip_host_hash(plain: Vec<u8>, host_key: &str, db_version: i64) -> Vec<u8> {
    use sha2::{Digest, Sha256};
    if db_version >= 24 && plain.len() >= 32 {
        if plain[..32] == Sha256::digest(host_key.as_bytes())[..] {
            return plain[32..].to_vec();
        }
        if std::str::from_utf8(&plain).is_err() && std::str::from_utf8(&plain[32..]).is_ok() {
            return plain[32..].to_vec();
        }
    }
    plain
}

/// Google TLS-bound cookies (`SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC`) break or get
/// rejected when copied into Apple WKWebView (`target == "native"` / Safari/WebKit), which uses a
/// different TLS stack than Chromium. Chromium targets (`cdp` and `cef`) share the same TLS stack
/// and require these cookies to maintain Google/Gemini login sessions.
pub fn is_tls_bound_cookie(name: &str) -> bool {
    matches!(name, "SIDCC" | "__Secure-1PSIDCC" | "__Secure-3PSIDCC")
}

/// Returns `true` only for non-Chromium native/WebKit targets (`"native"`, `"wkwebview"`,
/// `"webkit"`, `"safari"`). Chromium targets (`"cdp"`, `"cef"`) preserve TLS-bound Google cookies.
pub fn target_skips_tls_bound_cookies(target: &str) -> bool {
    matches!(
        target.trim().to_ascii_lowercase().as_str(),
        "native" | "wkwebview" | "webkit" | "safari"
    )
}

/// Returns `true` iff `name` is a Google TLS-bound cookie AND `target` is WKWebView/Safari/WebKit.
pub fn should_skip_tls_bound_cookie(name: &str, target: &str) -> bool {
    is_tls_bound_cookie(name) && target_skips_tls_bound_cookies(target)
}

/// macOS: AES-128-CBC, IV of 16 spaces, key = PBKDF2-HMAC-SHA1(password, "saltysalt", 1003).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn mac_key(password: &[u8]) -> [u8; 16] {
    let mut key = [0u8; 16];
    pbkdf2::pbkdf2_hmac::<sha1::Sha1>(password, b"saltysalt", 1003, &mut key);
    key
}

pub fn decrypt_cbc(key: &[u8; 16], value: &[u8]) -> Option<Vec<u8>> {
    use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
    let body = value
        .strip_prefix(b"v10")
        .or_else(|| value.strip_prefix(b"v11"))?;
    let iv = [b' '; 16];
    cbc::Decryptor::<aes::Aes128>::new(key.into(), &iv.into())
        .decrypt_padded_vec_mut::<Pkcs7>(body)
        .ok()
}

/// Windows v10/v11: 12-byte nonce, then ciphertext and the 16-byte tag.
pub fn decrypt_gcm(key: &[u8; 32], value: &[u8]) -> Option<Vec<u8>> {
    use aes_gcm::aead::{Aead, KeyInit};
    let body = value
        .strip_prefix(b"v10")
        .or_else(|| value.strip_prefix(b"v11"))?;
    if body.len() < 12 + 16 {
        return None;
    }
    let (nonce, ct) = body.split_at(12);
    let cipher = aes_gcm::Aes256Gcm::new(key.into());
    cipher.decrypt(aes_gcm::Nonce::from_slice(nonce), ct).ok()
}

/// Standard base64 (for "Local State"); small enough not to need a crate.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut buf = 0u32;
    let mut bits = 0u32;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b'\r' | b'\n' | b' ' => continue,
            _ => return None,
        };
        buf = (buf << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
            buf &= (1 << bits) - 1;
        }
    }
    Some(out)
}

/// CHIPS partition key metadata (`top_frame_site_key`, `has_cross_site_ancestor`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartitionKey {
    pub top_level_site: String,
    pub has_cross_site_ancestor: bool,
}

/// One decrypted cookie, ready for the webview or CDP/CEF cookie store.
pub struct Plain {
    pub host_key: String,
    pub name: String,
    pub value: String,
    pub path: String,
    pub expires: Option<i64>,
    pub secure: bool,
    pub http_only: bool,
    /// -1 unspecified, 0 none, 1 lax, 2 strict (Chromium's values).
    pub same_site: i64,
    pub partition_key: Option<PartitionKey>,
}

const SAFARI_CORE_DATA_EPOCH_OFFSET: f64 = 978_307_200.0;

fn read_be_u32(data: &[u8], off: usize) -> Option<u32> {
    let slice = data.get(off..off + 4)?;
    Some(u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_le_u32(data: &[u8], off: usize) -> Option<u32> {
    let slice = data.get(off..off + 4)?;
    Some(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_le_f64(data: &[u8], off: usize) -> Option<f64> {
    let slice = data.get(off..off + 8)?;
    Some(f64::from_le_bytes([
        slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
    ]))
}

fn read_cstr(data: &[u8], off: usize) -> Option<String> {
    let tail = data.get(off..)?;
    let nul = tail.iter().position(|&b| b == 0)?;
    Some(String::from_utf8_lossy(&tail[..nul]).into_owned())
}

/// Parses Apple's `Cookies.binarycookies` format into normalized `Plain` cookies.
pub fn parse_safari_binary_cookies(
    bytes: &[u8],
    wanted: &[String],
    include_session: bool,
    now: i64,
    result: &mut ImportResult,
) -> Result<Vec<Plain>, String> {
    parse_safari_binary_cookies_with_policy(bytes, wanted, include_session, now, true, result)
}

pub fn parse_safari_binary_cookies_with_policy(
    bytes: &[u8],
    wanted: &[String],
    include_session: bool,
    now: i64,
    skip_tls_bound: bool,
    result: &mut ImportResult,
) -> Result<Vec<Plain>, String> {
    if bytes.len() < 8 || &bytes[0..4] != b"cook" {
        return Err("Safari Cookies.binarycookies 格式无效".into());
    }
    let num_pages = read_be_u32(bytes, 4).unwrap_or(0) as usize;
    let mut header_off = 8usize;
    let mut page_sizes = Vec::with_capacity(num_pages.min(4096));
    for _ in 0..num_pages {
        let Some(sz) = read_be_u32(bytes, header_off) else {
            return Err("Safari Cookies.binarycookies 页头截断".into());
        };
        page_sizes.push(sz as usize);
        header_off += 4;
    }

    let mut page_off = header_off;
    let mut out = Vec::new();
    for page_size in page_sizes {
        let Some(page) = bytes.get(page_off..page_off.saturating_add(page_size)) else {
            break;
        };
        page_off = page_off.saturating_add(page_size);
        if page.len() < 8 || read_be_u32(page, 0) != Some(0x0000_0100) {
            continue;
        }
        let num_cookies = read_le_u32(page, 4).unwrap_or(0) as usize;
        for idx in 0..num_cookies {
            let Some(cookie_off) = read_le_u32(page, 8 + idx * 4) else {
                break;
            };
            let start = cookie_off as usize;
            let Some(rec_size) = read_le_u32(page, start) else {
                continue;
            };
            let Some(rec) = page.get(start..start.saturating_add(rec_size as usize)) else {
                continue;
            };
            if rec.len() < 56 {
                continue;
            }
            let flags = read_le_u32(rec, 8).unwrap_or(0);
            let url_off = read_le_u32(rec, 16).unwrap_or(0) as usize;
            let name_off = read_le_u32(rec, 20).unwrap_or(0) as usize;
            let path_off = read_le_u32(rec, 24).unwrap_or(0) as usize;
            let value_off = read_le_u32(rec, 28).unwrap_or(0) as usize;
            let exp_raw = read_le_f64(rec, 40).unwrap_or(0.0);

            let Some(host) = read_cstr(rec, url_off) else {
                continue;
            };
            let Some(name) = read_cstr(rec, name_off) else {
                continue;
            };
            let path = read_cstr(rec, path_off).unwrap_or_else(|| "/".to_string());
            let value = read_cstr(rec, value_off).unwrap_or_default();

            if host.is_empty()
                || name.is_empty()
                || !domain_matches(&host, wanted)
                || (skip_tls_bound && is_tls_bound_cookie(&name))
            {
                continue;
            }

            let expires = if exp_raw.is_finite() && exp_raw > 0.0 {
                Some((exp_raw + SAFARI_CORE_DATA_EPOCH_OFFSET).floor() as i64)
            } else {
                None
            };
            if let Some(t) = expires {
                if t <= now {
                    result.expired += 1;
                    continue;
                }
            } else if !include_session {
                result.session += 1;
                continue;
            }

            out.push(Plain {
                host_key: host,
                name,
                value,
                path: if path.is_empty() { "/".into() } else { path },
                expires,
                secure: (flags & 0x1) != 0,
                http_only: (flags & 0x4) != 0,
                same_site: -1,
                partition_key: None,
            });
        }
    }
    Ok(out)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn safari_domains_from_bytes(bytes: &[u8]) -> Result<Vec<DomainCount>, String> {
    let mut ignored = ImportResult::default();
    let plains = parse_safari_binary_cookies(bytes, &["*".to_string()], true, 0, &mut ignored)?;
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for p in plains {
        *counts.entry(base_domain(&p.host_key)).or_default() += 1;
    }
    let mut out: Vec<DomainCount> = counts
        .into_iter()
        .map(|(domain, count)| DomainCount { domain, count })
        .collect();
    out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.domain.cmp(&b.domain)));
    Ok(out)
}

/// Parses a JSON cookie array (`[...]` or `{ "cookies": [...] }`) exported from browsers or tools.
pub fn parse_json_cookie_file(
    raw: &str,
    include_session: bool,
    now: i64,
    result: &mut ImportResult,
) -> Result<Vec<Plain>, String> {
    parse_json_cookie_file_for_target(raw, include_session, now, "cdp", result)
}

/// Parses a JSON cookie array for a specific sync target (`"native"`, `"cdp"`, `"cef"`).
/// Google TLS-bound cookies (`SIDCC`, `__Secure-1PSIDCC`, `__Secure-3PSIDCC`) are skipped only for
/// native WKWebView/WebKit targets and preserved for Chromium (`cdp` / `cef`).
pub fn parse_json_cookie_file_for_target(
    raw: &str,
    include_session: bool,
    now: i64,
    target: &str,
    result: &mut ImportResult,
) -> Result<Vec<Plain>, String> {
    let skip_tls_bound = target_skips_tls_bound_cookies(target);
    let parsed: serde_json::Value =
        serde_json::from_str(raw).map_err(|_| "Cookie JSON 文件格式无效".to_string())?;
    let items = parsed
        .as_array()
        .or_else(|| parsed.get("cookies").and_then(|v| v.as_array()))
        .ok_or_else(|| "Cookie JSON 文件应为数组或包含 cookies 数组的对象".to_string())?;

    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(obj) = item.as_object() else {
            result.failed += 1;
            continue;
        };
        let name = obj
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if name.is_empty() {
            result.failed += 1;
            continue;
        }
        if skip_tls_bound && is_tls_bound_cookie(&name) {
            continue;
        }
        let value = obj
            .get("value")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let raw_domain = obj
            .get("domain")
            .or_else(|| obj.get("hostKey"))
            .or_else(|| obj.get("host"))
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let raw_url = obj
            .get("url")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let host_only_flag = obj
            .get("hostOnly")
            .or_else(|| obj.get("host_only"))
            .and_then(|v| v.as_bool());

        let mut host_key = if let Some(d) = raw_domain {
            d
        } else if let Some(u) = raw_url.and_then(|u| url::Url::parse(u).ok()) {
            u.host_str().unwrap_or("").to_string()
        } else {
            result.failed += 1;
            continue;
        };
        if host_key.trim_start_matches('.').is_empty() {
            result.failed += 1;
            continue;
        }
        if let Some(host_only) = host_only_flag {
            if host_only {
                host_key = host_key.trim_start_matches('.').to_string();
            } else if !host_key.starts_with('.') {
                host_key = format!(".{host_key}");
            }
        }

        let raw_path = obj
            .get("path")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("/");
        let path = if raw_path.starts_with('/') {
            raw_path.to_string()
        } else {
            format!("/{raw_path}")
        };
        let secure = obj
            .get("secure")
            .or_else(|| obj.get("isSecure"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let http_only = obj
            .get("httpOnly")
            .or_else(|| obj.get("http_only"))
            .or_else(|| obj.get("isHttpOnly"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let same_site = match obj.get("sameSite").or_else(|| obj.get("same_site")) {
            Some(serde_json::Value::Number(n)) => n.as_i64().unwrap_or(-1),
            Some(serde_json::Value::String(s)) => match s.trim().to_ascii_lowercase().as_str() {
                "none" | "no_restriction" => 0,
                "lax" => 1,
                "strict" => 2,
                _ => -1,
            },
            _ => -1,
        };
        let is_session = obj
            .get("session")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);
        let exp_num = if is_session {
            None
        } else {
            obj.get("expires")
                .or_else(|| obj.get("expirationDate"))
                .or_else(|| obj.get("expiry"))
                .and_then(|v| v.as_f64())
                .filter(|&v| v.is_finite() && v > 0.0)
                .map(|v| {
                    let secs = if v > 1e11 { v / 1000.0 } else { v };
                    secs.floor() as i64
                })
        };
        if let Some(t) = exp_num {
            if t <= now {
                result.expired += 1;
                continue;
            }
        } else if !include_session {
            result.session += 1;
            continue;
        }
        let partition_key = obj
            .get("partitionKey")
            .or_else(|| obj.get("partition_key"))
            .and_then(|pk| {
                if let Some(s) = pk.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(PartitionKey {
                        top_level_site: s.to_string(),
                        has_cross_site_ancestor: false,
                    })
                } else {
                    let top = pk
                        .get("topLevelSite")
                        .or_else(|| pk.get("top_level_site"))
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())?;
                    let cross = pk
                        .get("hasCrossSiteAncestor")
                        .or_else(|| pk.get("has_cross_site_ancestor"))
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);
                    Some(PartitionKey {
                        top_level_site: top.to_string(),
                        has_cross_site_ancestor: cross,
                    })
                }
            });

        out.push(Plain {
            host_key,
            name,
            value,
            path,
            expires: exp_num,
            secure,
            http_only,
            same_site,
            partition_key,
        });
    }
    Ok(out)
}

#[cfg(any(target_os = "macos", windows))]
mod read {
    use super::*;

    /// Copies Cookies (+ -wal / -journal) into a fresh temp folder that is removed on drop.
    pub struct Copy {
        pub dir: PathBuf,
        pub db: PathBuf,
    }

    impl Drop for Copy {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn file_stamp(path: &Path) -> Option<(u64, std::time::SystemTime)> {
        let meta = std::fs::metadata(path).ok()?;
        let modified = meta.modified().ok()?;
        Some((meta.len(), modified))
    }

    pub fn copy_db(src: &Path, browser_name: &str) -> Result<Copy, CookieReadError> {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "herdr-pocket-cookies-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).map_err(|e| CookieReadError::Other(e.to_string()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
        let copy = Copy {
            db: dir.join("Cookies"),
            dir,
        };
        let wal_src = PathBuf::from(format!("{}-wal", src.display()));
        let journal_src = PathBuf::from(format!("{}-journal", src.display()));
        let max_attempts = 3usize;
        for attempt in 0..max_attempts {
            let before = (
                file_stamp(src),
                file_stamp(&wal_src),
                file_stamp(&journal_src),
            );
            for ext in ["-wal", "-shm", "-journal"] {
                let _ = std::fs::remove_file(copy.dir.join(format!("Cookies{ext}")));
            }
            if let Err(e) = std::fs::copy(src, &copy.db) {
                // Windows: ERROR_SHARING_VIOLATION while the browser has the file open.
                return Err(if e.raw_os_error() == Some(32) {
                    CookieReadError::SourceLocked(format!(
                        "{browser_name} 正在运行，请先完全退出它（包括后台），再导入"
                    ))
                } else {
                    CookieReadError::Other(format!("无法读取 {browser_name} 的 Cookie：{e}"))
                });
            }
            for ext in ["-wal", "-shm", "-journal"] {
                let side = PathBuf::from(format!("{}{ext}", src.display()));
                if side.is_file() {
                    let _ = std::fs::copy(&side, copy.dir.join(format!("Cookies{ext}")));
                }
            }
            let after = (
                file_stamp(src),
                file_stamp(&wal_src),
                file_stamp(&journal_src),
            );
            if before == after || attempt + 1 == max_attempts {
                return Ok(copy);
            }
            // Retry briefly when the running browser writes or checkpoints WAL mid-copy.
            std::thread::sleep(std::time::Duration::from_millis(25 * (attempt as u64 + 1)));
        }
        Ok(copy)
    }

    pub fn open_firefox(profile: &str) -> Result<Copy, CookieReadError> {
        if profile.contains(['/', '\\']) || profile.contains("..") {
            return Err(CookieReadError::Other("配置文件名称不对".into()));
        }
        let (_, db_path) = firefox_profiles()
            .into_iter()
            .find(|(p, _)| p.id == profile)
            .ok_or_else(|| CookieReadError::NoSource(format!("Firefox 的「{profile}」里没有 Cookie")))?;
        copy_db(&db_path, "Firefox")
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn query_firefox(
        db_path: &Path,
        wanted: &[String],
        include_session: bool,
        now: i64,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, String> {
        query_firefox_with_policy(db_path, wanted, include_session, now, true, result)
    }

    pub fn query_firefox_with_policy(
        db_path: &Path,
        wanted: &[String],
        include_session: bool,
        now: i64,
        skip_tls_bound: bool,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, String> {
        let db = sqlite::Db::open(db_path)?;
        let mut out = Vec::new();
        db.prepare("SELECT host, name, value, path, expiry, isSecure, isHttpOnly, sameSite FROM moz_cookies")?
            .each(|r| {
                let host = r.text(0);
                let name = r.text(1);
                if !domain_matches(&host, wanted) || (skip_tls_bound && is_tls_bound_cookie(&name)) {
                    return;
                }
                let exp = r.int(4);
                let expires = (exp > 0).then_some(exp);
                if let Some(t) = expires {
                    if t <= now {
                        result.expired += 1;
                        return;
                    }
                } else if !include_session {
                    result.session += 1;
                    return;
                }
                out.push(Plain {
                    host_key: host,
                    name,
                    value: r.text(2),
                    path: r.text(3),
                    expires,
                    secure: r.int(5) != 0,
                    http_only: r.int(6) != 0,
                    same_site: r.int(7),
                    partition_key: None,
                });
            })?;
        Ok(out)
    }

    #[cfg(target_os = "macos")]
    fn read_safari_bytes() -> Result<Vec<u8>, CookieReadError> {
        let path = safari_cookies_path().ok_or_else(|| {
            CookieReadError::NoSource("没有找到 Safari 的 Cookies.binarycookies 文件".to_string())
        })?;
        std::fs::read(&path).map_err(|e| {
            if is_permission_denied(&e) {
                CookieReadError::PermissionDenied("无法读取 Safari 的 Cookies.binarycookies：请先在「系统设置 › 隐私与安全性 › 完全磁盘访问权限」中允许 Herdr Pocket 后重试".to_string())
            } else if e.kind() == std::io::ErrorKind::NotFound {
                CookieReadError::NoSource("没有找到 Safari 的 Cookies.binarycookies 文件".to_string())
            } else {
                CookieReadError::Other(format!("无法读取 Safari 的 Cookies.binarycookies：{e}"))
            }
        })
    }

    pub fn open(
        browser_id: &str,
        profile: &str,
    ) -> Result<(&'static Browser, PathBuf, Copy), CookieReadError> {
        let b = browser(browser_id).map_err(CookieReadError::NoSource)?;
        let ud = user_data_dir(b)
            .ok_or_else(|| CookieReadError::NoSource(format!("没有找到 {}", b.name)))?;
        if profile.contains(['/', '\\']) || profile.contains("..") {
            return Err(CookieReadError::Other("配置文件名称不对".into()));
        }
        let file = cookies_file(&ud.join(profile)).ok_or_else(|| {
            CookieReadError::NoSource(format!("{} 的「{profile}」里没有 Cookie", b.name))
        })?;
        let copy = copy_db(&file, b.name)?;
        Ok((b, ud, copy))
    }

    pub fn domains(browser_id: &str, profile: &str) -> Result<Vec<DomainCount>, String> {
        #[cfg(target_os = "macos")]
        if browser_id == "safari" {
            let bytes = read_safari_bytes().map_err(CookieReadError::into_message)?;
            return safari_domains_from_bytes(&bytes);
        }
        if browser_id == "firefox" {
            let copy = open_firefox(profile).map_err(CookieReadError::into_message)?;
            let db = sqlite::Db::open(&copy.db)?;
            let mut counts: BTreeMap<String, usize> = BTreeMap::new();
            db.prepare("SELECT host FROM moz_cookies")?.each(|r| {
                *counts.entry(base_domain(&r.text(0))).or_default() += 1;
            })?;
            let mut out: Vec<DomainCount> = counts
                .into_iter()
                .map(|(domain, count)| DomainCount { domain, count })
                .collect();
            out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.domain.cmp(&b.domain)));
            return Ok(out);
        }
        let (_, _, copy) = open(browser_id, profile).map_err(CookieReadError::into_message)?;
        let db = sqlite::Db::open(&copy.db)?;
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        db.prepare("SELECT host_key FROM cookies")?.each(|r| {
            *counts.entry(base_domain(&r.text(0))).or_default() += 1;
        })?;
        let mut out: Vec<DomainCount> = counts
            .into_iter()
            .map(|(domain, count)| DomainCount { domain, count })
            .collect();
        out.sort_by(|a, b| b.count.cmp(&a.count).then_with(|| a.domain.cmp(&b.domain)));
        Ok(out)
    }

    fn db_version(db: &sqlite::Db) -> i64 {
        let mut v = 0;
        if let Ok(mut st) = db.prepare("SELECT value FROM meta WHERE key = 'version'") {
            let _ = st.each(|r| v = r.text(0).parse().unwrap_or(0));
        }
        v
    }

    #[cfg(target_os = "macos")]
    fn key_for(b: &Browser, _user_data: &Path, interactive: bool) -> Result<Key, CookieReadError> {
        let bytes = resolve_cached_key_in(key_cache(), b.keychain.0, interactive, || {
            match security_framework::passwords::get_generic_password(b.keychain.0, b.keychain.1) {
                Ok(pw) => Ok(mac_key(&pw).to_vec()),
                Err(e) => match e.code() {
                    -128 | -25293 | -25308 => Err(CachedKeyFetchErr::Denied {
                        code: e.code(),
                        reason: if e.code() == -25308 {
                            "系统钥匙串当前已锁定或不允许后台访问，请手动授权后重试".to_string()
                        } else {
                            "你在钥匙串弹窗里没有允许访问，导入已取消".to_string()
                        },
                    }),
                    -25300 => Err(CachedKeyFetchErr::Missing {
                        reason: format!(
                            "钥匙串里没有「{}」，请先打开一次 {} 再试",
                            b.keychain.0, b.name
                        ),
                    }),
                    code => Err(CachedKeyFetchErr::Other(format!("无法读取钥匙串（{code}）"))),
                },
            }
        })?;
        let arr: [u8; 16] = bytes
            .try_into()
            .map_err(|_| CookieReadError::Other("密钥长度不对".to_string()))?;
        Ok(Key::Cbc(arr))
    }

    #[cfg(windows)]
    fn key_for(b: &Browser, user_data: &Path, interactive: bool) -> Result<Key, CookieReadError> {
        let bytes = resolve_cached_key_in(key_cache(), b.id, interactive, || {
            let state = std::fs::read_to_string(user_data.join("Local State")).map_err(|e| {
                CachedKeyFetchErr::Other(format!("无法读取 {} 的 Local State：{e}", b.name))
            })?;
            let v: serde_json::Value = serde_json::from_str(&state)
                .map_err(|_| CachedKeyFetchErr::Other("Local State 格式不对".to_string()))?;
            let enc = v
                .pointer("/os_crypt/encrypted_key")
                .and_then(|k| k.as_str())
                .ok_or_else(|| CachedKeyFetchErr::Missing {
                    reason: "Local State 里没有密钥".to_string(),
                })?;
            let raw = base64_decode(enc)
                .ok_or_else(|| CachedKeyFetchErr::Other("密钥格式不对".to_string()))?;
            let body = raw
                .strip_prefix(b"DPAPI")
                .ok_or_else(|| CachedKeyFetchErr::Other("密钥格式不对".to_string()))?;
            let key = dpapi_unprotect(body).ok_or_else(|| CachedKeyFetchErr::Denied {
                code: -1,
                reason: "Windows 无法解开浏览器密钥".to_string(),
            })?;
            if key.len() != 32 {
                return Err(CachedKeyFetchErr::Other("密钥长度不对".to_string()));
            }
            Ok(key)
        })?;
        let arr: [u8; 32] = bytes
            .try_into()
            .map_err(|_| CookieReadError::Other("密钥长度不对".to_string()))?;
        Ok(Key::Gcm(arr))
    }

    #[cfg(windows)]
    pub fn dpapi_unprotect(data: &[u8]) -> Option<Vec<u8>> {
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{CryptUnprotectData, CRYPT_INTEGER_BLOB};
        unsafe {
            let input = CRYPT_INTEGER_BLOB {
                cbData: data.len() as u32,
                pbData: data.as_ptr() as *mut u8,
            };
            let mut output = CRYPT_INTEGER_BLOB {
                cbData: 0,
                pbData: std::ptr::null_mut(),
            };
            let ok = CryptUnprotectData(
                &input,
                std::ptr::null_mut(),
                std::ptr::null(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                &mut output,
            );
            if ok == 0 || output.pbData.is_null() {
                return None;
            }
            let out = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
            LocalFree(output.pbData as _);
            Some(out)
        }
    }

    pub enum Key {
        #[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
        Cbc([u8; 16]),
        #[cfg_attr(not(any(windows, test)), allow(dead_code))]
        Gcm([u8; 32]),
    }

    /// One row of Chromium's `cookies` table, still encrypted.
    pub struct Raw {
        host: String,
        name: String,
        value: String,
        enc: Vec<u8>,
        path: String,
        expires_utc: i64,
        secure: bool,
        http_only: bool,
        same_site: i64,
        top_frame_site_key: String,
        has_cross_site_ancestor: bool,
    }

    fn cookie_table_columns(db: &sqlite::Db) -> (bool, bool) {
        let mut has_top_frame = false;
        let mut has_cross_site = false;
        if let Ok(mut st) = db.prepare("PRAGMA table_info(cookies)") {
            let _ = st.each(|r| {
                let col = r.text(1);
                if col == "top_frame_site_key" {
                    has_top_frame = true;
                } else if col == "has_cross_site_ancestor" {
                    has_cross_site = true;
                }
            });
        }
        (has_top_frame, has_cross_site)
    }

    /// The rows of a (copied) Cookies database for `wanted`, and its schema version.
    pub fn query(db_path: &Path, wanted: &[String]) -> Result<(i64, Vec<Raw>), String> {
        let db = sqlite::Db::open(db_path)?;
        let version = db_version(&db);
        let (has_top_frame, has_cross_site) = cookie_table_columns(&db);
        let sql = match (has_top_frame, has_cross_site) {
            (true, true) => {
                "SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, top_frame_site_key, has_cross_site_ancestor FROM cookies"
            }
            (true, false) => {
                "SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, top_frame_site_key, 0 FROM cookies"
            }
            (false, _) => {
                "SELECT host_key, name, value, encrypted_value, path, expires_utc, is_secure, is_httponly, samesite, '', 0 FROM cookies"
            }
        };
        let mut rows = Vec::new();
        db.prepare(sql)?.each(|r| {
            let host = r.text(0);
            if domain_matches(&host, wanted) {
                rows.push(Raw {
                    host,
                    name: r.text(1),
                    value: r.text(2),
                    enc: r.blob(3),
                    path: r.text(4),
                    expires_utc: r.int(5),
                    secure: r.int(6) != 0,
                    http_only: r.int(7) != 0,
                    same_site: r.int(8),
                    top_frame_site_key: r.text(9),
                    has_cross_site_ancestor: r.int(10) != 0,
                });
            }
        })?;
        Ok((version, rows))
    }

    /// Reads and decrypts the profile's cookies for `wanted` domains with structured errors,
    /// interactive/non-interactive Keychain denial latch control, and target-aware TLS-bound
    /// cookie filtering (`native`/WebKit skips `SIDCC`/`__Secure-*PSIDCC`; `cdp`/`cef` keep them).
    pub fn read_structured_for_target(
        browser_id: &str,
        profile: &str,
        wanted: &[String],
        include_session: bool,
        interactive: bool,
        target: &str,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, CookieReadError> {
        let skip_tls_bound = target_skips_tls_bound_cookies(target);
        #[cfg(target_os = "macos")]
        if browser_id == "safari" {
            let bytes = read_safari_bytes()?;
            let now = chrono::Utc::now().timestamp();
            return parse_safari_binary_cookies_with_policy(
                &bytes,
                wanted,
                include_session,
                now,
                skip_tls_bound,
                result,
            )
            .map_err(CookieReadError::Other);
        }
        if browser_id == "firefox" {
            let copy = open_firefox(profile)?;
            let now = chrono::Utc::now().timestamp();
            return query_firefox_with_policy(
                &copy.db,
                wanted,
                include_session,
                now,
                skip_tls_bound,
                result,
            )
            .map_err(CookieReadError::Other);
        }
        let (b, user_data, copy) = open(browser_id, profile)?;
        let (version, rows) = query(&copy.db, wanted).map_err(CookieReadError::Other)?;
        // The copy goes before the Keychain prompt, which can wait on the person.
        drop(copy);
        let now = chrono::Utc::now().timestamp();
        decrypt_with_err(
            rows,
            version,
            include_session,
            now,
            skip_tls_bound,
            || key_for(b, &user_data, interactive),
            result,
        )
    }

    /// Reads and decrypts the profile's cookies for `wanted` domains (defaults to `"native"` target).
    #[allow(dead_code)]
    pub fn read_structured(
        browser_id: &str,
        profile: &str,
        wanted: &[String],
        include_session: bool,
        interactive: bool,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, CookieReadError> {
        read_structured_for_target(
            browser_id,
            profile,
            wanted,
            include_session,
            interactive,
            "native",
            result,
        )
    }

    /// Reads and decrypts the profile's cookies for a specific target (`"native"`, `"cdp"`, `"cef"`).
    pub fn read_for_target(
        browser_id: &str,
        profile: &str,
        wanted: &[String],
        include_session: bool,
        target: &str,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, String> {
        read_structured_for_target(
            browser_id,
            profile,
            wanted,
            include_session,
            true,
            target,
            result,
        )
        .map_err(CookieReadError::into_message)
    }

    /// Reads and decrypts the profile's cookies for `wanted` domains (manual/interactive, `"native"`).
    #[allow(dead_code)]
    pub fn read(
        browser_id: &str,
        profile: &str,
        wanted: &[String],
        include_session: bool,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, String> {
        read_for_target(browser_id, profile, wanted, include_session, "native", result)
    }

    /// Skips expired (and, unless asked, session) cookies, then decrypts the rest.
    /// `key` is only called when some value is encrypted.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn decrypt(
        rows: Vec<Raw>,
        version: i64,
        include_session: bool,
        now: i64,
        key: impl FnOnce() -> Result<Key, String>,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, String> {
        decrypt_for_target(rows, version, include_session, now, "cdp", key, result)
    }

    /// Target-aware decrypt: skips `SIDCC`/`__Secure-1PSIDCC`/`__Secure-3PSIDCC` only for WKWebView
    /// (`native`/Safari/WebKit), preserving them for Chromium targets (`cdp` and `cef`).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn decrypt_for_target(
        rows: Vec<Raw>,
        version: i64,
        include_session: bool,
        now: i64,
        target: &str,
        key: impl FnOnce() -> Result<Key, String>,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, String> {
        decrypt_with_err(
            rows,
            version,
            include_session,
            now,
            target_skips_tls_bound_cookies(target),
            key,
            result,
        )
    }

    fn decrypt_with_err<E>(
        rows: Vec<Raw>,
        version: i64,
        include_session: bool,
        now: i64,
        skip_tls_bound: bool,
        key: impl FnOnce() -> Result<Key, E>,
        result: &mut ImportResult,
    ) -> Result<Vec<Plain>, E> {
        let mut keep = Vec::new();
        for r in rows {
            if skip_tls_bound && is_tls_bound_cookie(&r.name) {
                continue;
            }
            match chrome_time_to_unix(r.expires_utc) {
                Some(t) if t <= now => result.expired += 1,
                None if !include_session => result.session += 1,
                _ => keep.push(r),
            }
        }
        if keep.is_empty() {
            return Ok(Vec::new());
        }
        let needs_key = keep
            .iter()
            .any(|r| r.value.is_empty() && !r.enc.is_empty() && !r.enc.starts_with(b"v20"));
        let key = if needs_key { Some(key()?) } else { None };
        let mut out = Vec::new();
        for r in keep {
            let Raw {
                host,
                name,
                value,
                enc,
                path,
                expires_utc,
                secure,
                http_only,
                same_site,
                top_frame_site_key,
                has_cross_site_ancestor,
            } = r;
            let expires = chrome_time_to_unix(expires_utc);
            let value = if !value.is_empty() || enc.is_empty() {
                value
            } else if enc.starts_with(b"v20") {
                result.app_bound += 1;
                continue;
            } else {
                let plain = match &key {
                    Some(Key::Cbc(k)) => decrypt_cbc(k, &enc),
                    Some(Key::Gcm(k)) => decrypt_gcm(k, &enc),
                    None => None,
                };
                #[cfg(windows)]
                let plain = plain.or_else(|| {
                    (!enc.starts_with(b"v1"))
                        .then(|| dpapi_unprotect(&enc))
                        .flatten()
                });
                match plain
                    .map(|p| strip_host_hash(p, &host, version))
                    .and_then(|p| String::from_utf8(p).ok())
                {
                    Some(v) => v,
                    None => {
                        result.failed += 1;
                        continue;
                    }
                }
            };
            let top_site = top_frame_site_key.trim();
            let partition_key = (!top_site.is_empty()).then(|| PartitionKey {
                top_level_site: top_site.to_string(),
                has_cross_site_ancestor,
            });
            out.push(Plain {
                host_key: host,
                name,
                value,
                path,
                expires,
                secure,
                http_only,
                same_site,
                partition_key,
            });
        }
        Ok(out)
    }
}

pub fn domains(browser_id: &str, profile: &str) -> Result<Vec<DomainCount>, String> {
    #[cfg(any(target_os = "macos", windows))]
    {
        read::domains(browser_id, profile)
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let _ = (browser_id, profile);
        Err("这个系统暂不支持导入 Cookie".into())
    }
}

fn to_cookie(p: Plain) -> tauri::webview::Cookie<'static> {
    let mut b = cookie::Cookie::build((p.name, p.value))
        .domain(p.host_key)
        .path(if p.path.is_empty() {
            "/".to_string()
        } else {
            p.path
        })
        .secure(p.secure)
        .http_only(p.http_only);
    b = match p.same_site {
        0 => b.same_site(cookie::SameSite::None),
        1 => b.same_site(cookie::SameSite::Lax),
        2 => b.same_site(cookie::SameSite::Strict),
        _ => b,
    };
    if let Some(t) = p
        .expires
        .and_then(|t| cookie::time::OffsetDateTime::from_unix_timestamp(t).ok())
    {
        b = b.expires(t);
    }
    b.build()
}

#[cfg(target_os = "macos")]
fn build_ns_http_cookie(p: Plain) -> Option<objc2::rc::Retained<objc2_foundation::NSHTTPCookie>> {
    use objc2::rc::Retained;
    use objc2::runtime::AnyObject;
    use objc2_foundation::{
        ns_string, NSDate, NSHTTPCookie, NSHTTPCookieDomain, NSHTTPCookieExpires, NSHTTPCookieName,
        NSHTTPCookieOriginURL, NSHTTPCookiePath, NSHTTPCookiePropertyKey, NSHTTPCookieSameSiteLax,
        NSHTTPCookieSameSitePolicy, NSHTTPCookieSameSiteStrict, NSHTTPCookieSecure,
        NSHTTPCookieValue, NSHTTPCookieVersion, NSMutableDictionary, NSString, NSURL,
    };

    let name_s = p.name;
    let val_s = p.value;
    let bare_host = p.host_key.trim_start_matches('.');
    if name_s.is_empty() || bare_host.is_empty() {
        return None;
    }
    let is_host_prefix = name_s.starts_with("__Host-");
    let is_secure_prefix = name_s.starts_with("__Secure-");
    let effective_secure = is_host_prefix || is_secure_prefix || p.secure;
    let path_s = if is_host_prefix || p.path.is_empty() {
        "/"
    } else {
        p.path.as_str()
    };
    let name = NSString::from_str(&name_s);
    let value = NSString::from_str(&val_s);
    let path = NSString::from_str(path_s);

    let props: Retained<NSMutableDictionary<NSHTTPCookiePropertyKey, AnyObject>> = unsafe {
        NSMutableDictionary::from_slices(
            &[NSHTTPCookieName, NSHTTPCookieValue, NSHTTPCookiePath],
            &[&name, &value, &path],
        )
    };

    let host_only = is_host_prefix || !p.host_key.starts_with('.');
    let mut set_origin = false;
    if host_only {
        let scheme = if effective_secure { "https" } else { "http" };
        let origin_str = format!(
            "{scheme}://{bare_host}{}",
            if path_s.starts_with('/') { path_s } else { "/" }
        );
        if let Some(url) = NSURL::URLWithString(&NSString::from_str(&origin_str)) {
            props.insert(unsafe { NSHTTPCookieOriginURL }, &*url);
            set_origin = true;
        }
    }
    if !set_origin {
        let dom = NSString::from_str(&p.host_key);
        props.insert(unsafe { NSHTTPCookieDomain }, &*dom);
    }

    if effective_secure {
        props.insert(unsafe { NSHTTPCookieSecure }, ns_string!("TRUE"));
    }

    if p.http_only {
        props.insert(ns_string!("HttpOnly"), ns_string!("TRUE"));
    }

    match p.same_site {
        1 => {
            props.insert(
                unsafe { NSHTTPCookieSameSitePolicy },
                unsafe { NSHTTPCookieSameSiteLax },
            );
        }
        2 => {
            props.insert(
                unsafe { NSHTTPCookieSameSitePolicy },
                unsafe { NSHTTPCookieSameSiteStrict },
            );
        }
        _ => {
            // NSHTTPCookie treats nil SameSitePolicy as cross-site allowed (SameSite=None / Unspecified).
        }
    }

    if let Some(t) = p.expires {
        let dt = NSDate::dateWithTimeIntervalSince1970(t as f64);
        props.insert(unsafe { NSHTTPCookieExpires }, &*dt);
        props.insert(unsafe { NSHTTPCookieVersion }, ns_string!("0"));
    }

    unsafe { NSHTTPCookie::cookieWithProperties(&props) }
}

/// Writes cookies to the macOS persistent `WKWebsiteDataStore` in paced small chunks
/// (`MAC_COOKIE_WRITE_CHUNK_SIZE`) with off-main-thread yields between chunks so high-Hz
/// rendering and user typing NEVER experience a 200-570ms main-thread freeze.
#[cfg(target_os = "macos")]
fn write_macos_persistent_cookies(
    app: &tauri::AppHandle,
    plains: Vec<Plain>,
) -> Result<(usize, usize, usize), String> {
    use objc2::rc::Retained;
    use objc2::sel;
    use objc2_foundation::{NSArray, NSHTTPCookie, NSObjectProtocol, NSUUID};

    if plains.is_empty() {
        return Ok((0, 0, 0));
    }
    let ranges = plan_cookie_write_chunks(plains.len(), MAC_COOKIE_WRITE_CHUNK_SIZE);
    let chunk_count = ranges.len();
    let mut iter = plains.into_iter();
    let mut total_imported = 0usize;
    let mut total_failed = 0usize;

    for (idx, range) in ranges.into_iter().enumerate() {
        let len = range.end - range.start;
        let chunk: Vec<Plain> = iter.by_ref().take(len).collect();
        if chunk.is_empty() {
            continue;
        }
        let (tx, rx) = std::sync::mpsc::channel::<Result<(usize, usize), String>>();
        app.run_on_main_thread(move || {
            let Some(mtm) = objc2::MainThreadMarker::new() else {
                let _ = tx.send(Err("无法切换到主线程写入 Cookie".into()));
                return;
            };
            let store_id = NSUUID::from_bytes(crate::browser::DATA_STORE_ID);
            let data_store = unsafe {
                objc2_web_kit::WKWebsiteDataStore::dataStoreForIdentifier(&store_id, mtm)
            };
            let cookie_store = unsafe { data_store.httpCookieStore() };

            let mut built: Vec<Retained<NSHTTPCookie>> = Vec::with_capacity(chunk.len());
            let mut failed = 0usize;

            for p in chunk {
                if let Some(cookie) = build_ns_http_cookie(p) {
                    built.push(cookie);
                } else {
                    failed += 1;
                }
            }

            if built.is_empty() {
                let _ = tx.send(Ok((0, failed)));
                return;
            }
            let imported = built.len();
            // `setCookies:completionHandler:` was added on macOS 26 WebKit; macOS 14/15 only expose
            // singular `setCookie:completionHandler:`, so probe before sending the plural selector.
            if cookie_store.respondsToSelector(sel!(setCookies:completionHandler:)) {
                let arr = NSArray::from_retained_slice(&built);
                let tx_done = std::sync::Mutex::new(Some(tx));
                let keep_data_store = data_store.clone();
                let keep_cookie_store = cookie_store.clone();
                let done = block2::RcBlock::new(move || {
                    // Retain WKWebsiteDataStore and WKHTTPCookieStore until WebKit finishes flushing
                    // even when no WKWebView panel is open yet (startup sync on macOS 14+).
                    let _keep = (&keep_data_store, &keep_cookie_store);
                    if let Some(tx) = tx_done.lock().ok().and_then(|mut g| g.take()) {
                        let _ = tx.send(Ok((imported, failed)));
                    }
                });
                unsafe {
                    cookie_store.setCookies_completionHandler(&arr, Some(&done));
                }
            } else {
                let remaining = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(imported));
                let tx_done = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
                let keep_data_store = data_store.clone();
                let keep_cookie_store = cookie_store.clone();
                let done = block2::RcBlock::new({
                    let remaining = remaining.clone();
                    let tx_done = tx_done.clone();
                    move || {
                        let _keep = (&keep_data_store, &keep_cookie_store);
                        if remaining.fetch_sub(1, std::sync::atomic::Ordering::AcqRel) == 1 {
                            if let Some(tx) = tx_done.lock().ok().and_then(|mut g| g.take()) {
                                let _ = tx.send(Ok((imported, failed)));
                            }
                        }
                    }
                });
                for cookie in &built {
                    unsafe {
                        cookie_store.setCookie_completionHandler(cookie, Some(&done));
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;

        let (imp, fail) = rx
            .recv_timeout(std::time::Duration::from_secs(15))
            .map_err(|_| "写入内置浏览器 Cookie 超时".to_string())??;
        total_imported += imp;
        total_failed += fail;

        if idx + 1 < chunk_count {
            std::thread::sleep(std::time::Duration::from_millis(
                MAC_COOKIE_WRITE_CHUNK_YIELD_MS,
            ));
        }
    }
    Ok((total_imported, total_failed, chunk_count))
}

fn write_plains_to_webview(
    app: &tauri::AppHandle,
    plains: Vec<Plain>,
    wanted: &[String],
    result: &mut ImportResult,
    reload_panels: bool,
) -> Result<usize, String> {
    // Defense-in-depth: WKWebView / native WebView never receives Chromium TLS-bound Google cookies.
    let plains: Vec<Plain> = plains
        .into_iter()
        .filter(|p| !is_tls_bound_cookie(&p.name))
        .collect();
    #[cfg(target_os = "macos")]
    let use_persistent_mac_store = crate::browser::macos_major() >= 14;
    #[cfg(not(target_os = "macos"))]
    let use_persistent_mac_store = false;

    let webview = if use_persistent_mac_store {
        None
    } else {
        Some(crate::browser::webview(app).ok_or_else(|| "请先打开内置浏览器".to_string())?)
    };

    let mut distinct_domains = std::collections::BTreeSet::new();
    for p in &plains {
        let dom = base_domain(&p.host_key);
        if !dom.is_empty() {
            distinct_domains.insert(dom);
        }
    }
    if !distinct_domains.is_empty() || wanted.iter().any(|w| w == "*") {
        result.domains = distinct_domains.len();
    }

    let mut chunks_written = 0usize;
    #[cfg(target_os = "macos")]
    if use_persistent_mac_store {
        let (imported, failed, chunks) = write_macos_persistent_cookies(app, plains)?;
        result.imported += imported;
        result.failed += failed;
        chunks_written = chunks;
    } else if let Some(wv) = webview {
        chunks_written = usize::from(!plains.is_empty());
        for p in plains {
            match wv.set_cookie(to_cookie(p)) {
                Ok(()) => result.imported += 1,
                Err(_) => result.failed += 1,
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(wv) = webview {
        chunks_written = usize::from(!plains.is_empty());
        for p in plains {
            match wv.set_cookie(to_cookie(p)) {
                Ok(()) => result.imported += 1,
                Err(_) => result.failed += 1,
            }
        }
    }
    if reload_panels && result.imported > 0 {
        crate::browser::reload_matching_panels(app, wanted);
    }
    Ok(chunks_written)
}

/// Reads, decrypts and puts the cookies into the browser panel. Blocking: run off the main thread.
pub fn import(
    app: &tauri::AppHandle,
    browser_id: &str,
    profile: &str,
    wanted: Vec<String>,
    include_session: bool,
) -> Result<ImportResult, String> {
    if crate::config::native().browser_cookie_import == "off" {
        return Err("设置里关闭了从其他浏览器导入 Cookie".into());
    }
    let mut wanted: Vec<String> = wanted
        .into_iter()
        .map(|w| {
            if w.trim() == "*" {
                "*".to_string()
            } else {
                base_domain(w.trim())
            }
        })
        .filter(|w| !w.is_empty())
        .collect();
    if wanted.is_empty() {
        wanted.push("*".to_string());
    }
    #[cfg(target_os = "macos")]
    let use_persistent_mac_store = crate::browser::macos_major() >= 14;
    #[cfg(not(target_os = "macos"))]
    let use_persistent_mac_store = false;

    if !use_persistent_mac_store && crate::browser::webview(app).is_none() {
        return Err("请先打开内置浏览器".to_string());
    }

    let mut result = ImportResult {
        domains: if wanted.iter().any(|w| w == "*") { 0 } else { wanted.len() },
        ..Default::default()
    };
    logging::info(
        "cookie",
        "cookie import started",
        json!({ "browser": browser_id, "domains": wanted.len(), "all": wanted.iter().any(|w| w == "*"), "includeSession": include_session }),
    );
    #[cfg(any(target_os = "macos", windows))]
    let plains = read::read_for_target(
        browser_id,
        profile,
        &wanted,
        include_session,
        "native",
        &mut result,
    );
    #[cfg(not(any(target_os = "macos", windows)))]
    let plains: Result<Vec<Plain>, String> = {
        let _ = (profile, include_session);
        Err("这个系统暂不支持导入 Cookie".into())
    };
    let plains = match plains {
        Ok(p) => p,
        Err(e) => {
            logging::warn(
                "cookie",
                "cookie import failed",
                json!({ "browser": browser_id, "error": e }),
            );
            return Err(e);
        }
    };
    write_plains_to_webview(app, plains, &wanted, &mut result, true)?;
    if result.app_bound > 0 {
        result.note = Some(format!("有 {} 个 Cookie 使用了浏览器的应用绑定加密，无法导入；这些网站请在内置浏览器里重新登录", result.app_bound));
    } else if result.imported == 0 && result.failed == 0 {
        result.note = Some("所选网站在这个浏览器里没有有效的 Cookie".into());
    }
    logging::info(
        "cookie",
        "cookie import done",
        json!({ "browser": browser_id, "imported": result.imported, "expired": result.expired, "session": result.session, "appBound": result.app_bound, "failed": result.failed, "domains": result.domains }),
    );
    Ok(result)
}

#[tauri::command]
pub async fn cookie_sources() -> Vec<Source> {
    if crate::trial_isolation::is_trial_isolated() { return Vec::new(); }
    tauri::async_runtime::spawn_blocking(sources).await.unwrap_or_default()
}

#[tauri::command]
pub async fn cookie_domains(browser: String, profile: String) -> Result<Vec<DomainCount>, String> {
    if crate::trial_isolation::is_trial_isolated() { return Err("本地隔离试用包已禁用本机浏览器登录态导入".into()); }
    tauri::async_runtime::spawn_blocking(move || domains(&browser, &profile)).await.map_err(|e| e.to_string())?
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CdpCookiePartitionKey {
    pub top_level_site: String,
    pub has_cross_site_ancestor: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CdpCookiePayload {
    pub name: String,
    pub value: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub path: String,
    pub secure: bool,
    pub http_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub same_site: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partition_key: Option<CdpCookiePartitionKey>,
}

#[derive(Debug, Deserialize)]
struct HostdBrowserBridgeInfo {
    port: u16,
    token: String,
}

#[derive(Debug, Deserialize)]
struct LocalCookieImportReply {
    #[serde(default)]
    applied: Option<usize>,
    #[serde(default)]
    rejected: Option<usize>,
    #[serde(default)]
    error: Option<String>,
}

fn read_local_browser_bridge() -> Result<HostdBrowserBridgeInfo, String> {
    let dir = crate::hostd_config_dir()
        .ok_or_else(|| "无法定位本机 herdr-pocket 配置目录".to_string())?;
    let path = dir.join("hostd-browser.json");
    let raw = std::fs::read_to_string(&path).map_err(|_| {
        "未找到本机 AI 浏览器桥接信息（请确认本机 hostd 正在运行且已开启 AI 浏览器引擎）"
            .to_string()
    })?;
    let info: HostdBrowserBridgeInfo = serde_json::from_str(&raw)
        .map_err(|_| "本机 AI 浏览器桥接配置损坏，请重启 hostd".to_string())?;
    if info.port == 0 || info.token.trim().is_empty() {
        return Err("本机 AI 浏览器桥接端口或令牌无效".to_string());
    }
    Ok(info)
}

pub(crate) fn build_cookie_batches<T: Serialize>(
    items: &[T],
    max_items: usize,
    max_bytes: usize,
) -> Vec<&[T]> {
    if items.is_empty() {
        return Vec::new();
    }
    let cap_items = max_items.max(1);
    let cap_bytes = max_bytes.max(4096);
    let mut batches = Vec::new();
    let mut start = 0usize;
    let mut cur_bytes = 0usize;
    for (idx, item) in items.iter().enumerate() {
        let item_bytes = serde_json::to_vec(item).map(|v| v.len() + 2).unwrap_or(512);
        let count = idx - start;
        if count > 0 && (count >= cap_items || cur_bytes.saturating_add(item_bytes) > cap_bytes) {
            batches.push(&items[start..idx]);
            start = idx;
            cur_bytes = 0;
        }
        cur_bytes = cur_bytes.saturating_add(item_bytes);
    }
    if start < items.len() {
        batches.push(&items[start..]);
    }
    batches
}

pub(crate) fn build_cdp_payloads_from_plains(
    plains: Vec<Plain>,
    result: &mut ImportResult,
) -> Vec<CdpCookiePayload> {
    let mut domain_set = std::collections::BTreeSet::new();
    let mut cookies = Vec::with_capacity(plains.len());
    for p in plains {
        if p.name.is_empty() || p.host_key.is_empty() {
            result.failed += 1;
            continue;
        }
        let host_clean = p.host_key.trim();
        let bare_host = host_clean.trim_start_matches('.');
        if bare_host.is_empty() {
            result.failed += 1;
            continue;
        }
        domain_set.insert(base_domain(host_clean));

        let is_host_prefix = p.name.starts_with("__Host-");
        let is_secure_prefix = p.name.starts_with("__Secure-");
        let secure = if is_host_prefix || is_secure_prefix {
            true
        } else {
            p.secure
        };
        let path = if is_host_prefix || p.path.is_empty() {
            "/".to_string()
        } else if p.path.starts_with('/') {
            p.path
        } else {
            format!("/{}", p.path)
        };
        // CDP rejects `SameSite=None` without `Secure`; omit `sameSite` in that case.
        let same_site = match p.same_site {
            0 if secure => Some("None"),
            0 => None,
            1 => Some("Lax"),
            2 => Some("Strict"),
            _ => None,
        };
        // Preserve host-only semantics and `__Host-` prefix rules:
        // domain cookies have a leading dot; host-only and `__Host-` cookies must pass `url` without `domain`.
        let (domain, url) = if is_host_prefix {
            (None, Some(format!("https://{bare_host}/")))
        } else if host_clean.starts_with('.') {
            (Some(host_clean.to_string()), None)
        } else {
            let scheme = if secure { "https" } else { "http" };
            (None, Some(format!("{scheme}://{bare_host}{path}")))
        };

        let partition_key = p.partition_key.map(|pk| CdpCookiePartitionKey {
            top_level_site: pk.top_level_site,
            has_cross_site_ancestor: pk.has_cross_site_ancestor,
        });

        cookies.push(CdpCookiePayload {
            name: p.name,
            value: p.value,
            domain,
            url,
            path,
            secure,
            http_only: p.http_only,
            same_site,
            expires: p.expires,
            partition_key,
        });
    }
    if result.domains == 0 || !domain_set.is_empty() {
        result.domains = domain_set.len();
    }
    cookies
}

#[cfg(any(target_os = "macos", windows))]
pub(crate) fn build_cdp_cookies_for_injection(
    browser_id: &str,
    profile: &str,
    domains: Vec<String>,
    include_session: bool,
) -> Result<(Vec<CdpCookiePayload>, ImportResult), String> {
    let mut wanted: Vec<String> = domains
        .into_iter()
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty())
        .collect();
    if wanted.is_empty() {
        wanted.push("*".to_string());
    }
    let mut result = ImportResult {
        domains: if wanted.iter().any(|w| w == "*") { 0 } else { wanted.len() },
        ..ImportResult::default()
    };
    logging::info(
        "cookie",
        "local cdp cookie inject started",
        json!({ "browser": browser_id, "domains": wanted.len(), "all": wanted.iter().any(|w| w == "*"), "includeSession": include_session }),
    );
    let plains =
        read::read_for_target(browser_id, profile, &wanted, include_session, "cdp", &mut result)?;
    let cookies = build_cdp_payloads_from_plains(plains, &mut result);
    Ok((cookies, result))
}

#[cfg(not(any(target_os = "macos", windows)))]
pub(crate) fn build_cdp_cookies_for_injection(
    _browser_id: &str,
    _profile: &str,
    _domains: Vec<String>,
    _include_session: bool,
) -> Result<(Vec<CdpCookiePayload>, ImportResult), String> {
    Err("这个系统暂不支持导入 Cookie".into())
}

async fn post_cdp_cookie_batches(
    space_id: &str,
    source_label: Option<&str>,
    cookies: &[CdpCookiePayload],
) -> Result<(usize, usize), String> {
    const CDP_COOKIE_BATCH_SIZE: usize = 400;
    const CDP_COOKIE_BATCH_MAX_BYTES: usize = 768 * 1024;

    let bridge = read_local_browser_bridge()?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| format!("无法创建本机回环连接：{e}"))?;
    let endpoint = format!(
        "http://127.0.0.1:{}/v1/browser/local-import-cookies",
        bridge.port
    );

    let mut total_applied = 0usize;
    let mut total_rejected = 0usize;
    for batch in build_cookie_batches(cookies, CDP_COOKIE_BATCH_SIZE, CDP_COOKIE_BATCH_MAX_BYTES) {
        let payload = json!({
            "spaceId": space_id,
            "cookies": batch,
            "sourceLabel": source_label,
        });
        let resp = client
            .post(&endpoint)
            .bearer_auth(&bridge.token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("无法连接本机 AI 浏览器引擎（127.0.0.1:{}）：{e}", bridge.port))?;
        let status = resp.status();
        let reply: LocalCookieImportReply = resp
            .json()
            .await
            .unwrap_or(LocalCookieImportReply {
                applied: None,
                rejected: None,
                error: None,
            });
        if !status.is_success() {
            return Err(reply
                .error
                .unwrap_or_else(|| format!("本机 AI 浏览器引擎拒绝导入（HTTP {status}）")));
        }
        total_applied += reply.applied.unwrap_or(batch.len());
        total_rejected += reply.rejected.unwrap_or(0);
    }
    Ok((total_applied, total_rejected))
}

/// Reads and decrypts browser cookies strictly inside Rust and injects them directly into the
/// local hostd AI Chromium space over `127.0.0.1` loopback (`no_proxy`). Plaintext cookie values
/// never enter the WebView JS heap and never traverse the relay.
#[tauri::command]
pub async fn cookie_inject_cdp(
    browser: String,
    profile: String,
    domains: Vec<String>,
    include_session: Option<bool>,
    space_id: String,
    source_label: Option<String>,
) -> Result<ImportResult, String> {
    if crate::trial_isolation::is_trial_isolated() { return Err("本地隔离试用包已禁用本机浏览器登录态导入".into()); }
    if crate::config::native().browser_cookie_import == "off" { return Err("设置里关闭了从其他浏览器导入 Cookie".into()); }
    let space_id = space_id.trim().to_string();
    if space_id.is_empty() { return Err("缺少目标浏览器空间 ID".into()); }
    let include_session = include_session.unwrap_or(true);
    let browser_for_log = browser.clone();
    let (cookies, mut result) = tauri::async_runtime::spawn_blocking(move || {
        build_cdp_cookies_for_injection(&browser, &profile, domains, include_session)
    })
    .await
    .map_err(|e| e.to_string())??;

    if cookies.is_empty() {
        if result.app_bound > 0 {
            result.note = Some(format!(
                "有 {} 个 Cookie 使用了浏览器的应用绑定加密，无法导入；这些网站请在页面内直接登录",
                result.app_bound
            ));
        } else if result.note.is_none() {
            result.note = Some("所选网站在这个浏览器里没有有效的 Cookie".into());
        }
        return Ok(result);
    }

    // Send chunked batches so large multi-domain jars never hit HTTP payload limits or timeouts.
    let (applied, rejected) =
        post_cdp_cookie_batches(&space_id, source_label.as_deref(), &cookies).await?;
    result.imported = applied;
    result.failed += rejected;
    if result.app_bound > 0 {
        result.note = Some(format!(
            "有 {} 个 Cookie 使用了浏览器的应用绑定加密，无法导入；这些网站请在页面内直接登录",
            result.app_bound
        ));
    } else if result.imported == 0 && result.failed == 0 && result.note.is_none() {
        result.note = Some("所选网站在这个浏览器里没有有效的 Cookie".into());
    }
    logging::info(
        "cookie",
        "local cdp cookie inject done",
        json!({ "browser": browser_for_log, "imported": result.imported, "expired": result.expired, "session": result.session, "appBound": result.app_bound, "failed": result.failed, "domains": result.domains }),
    );
    Ok(result)
}

/// Imports cookies from a local JSON file (`[...]` or `{ "cookies": [...] }`) into the built-in
/// browser, standalone CEF CookieManager, or a local AI Chromium CDP space.
#[tauri::command]
pub async fn cookie_import_file(
    app: tauri::AppHandle,
    path: Option<String>,
    include_session: Option<bool>,
    space_id: Option<String>,
    use_cef_direct: Option<bool>,
) -> Result<ImportResult, String> {
    if crate::trial_isolation::is_trial_isolated() { return Err("本地隔离试用包已禁用本机浏览器登录态导入".into()); }
    if crate::config::native().browser_cookie_import == "off" { return Err("设置里关闭了从其他浏览器导入 Cookie".into()); }
    let chosen = match path.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        Some(p) => p,
        None => crate::commands::pick_file(app.clone(), None).await?.ok_or_else(|| "已取消选择文件".to_string())?,
    };
    let include_session = include_session.unwrap_or(true);
    let import_target = if use_cef_direct == Some(true) {
        "cef"
    } else if space_id
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty())
    {
        "cdp"
    } else {
        "native"
    };
    let (plains, mut result) = tauri::async_runtime::spawn_blocking(move || {
        const MAX_JSON_FILE_BYTES: u64 = 32 * 1024 * 1024;
        let meta = std::fs::metadata(&chosen).map_err(|e| format!("无法读取 Cookie 文件：{e}"))?;
        if meta.len() > MAX_JSON_FILE_BYTES {
            return Err("Cookie JSON 文件过大（上限 32 MB）".into());
        }
        let raw =
            std::fs::read_to_string(&chosen).map_err(|e| format!("无法读取 Cookie 文件：{e}"))?;
        let mut r = ImportResult::default();
        let now = chrono::Utc::now().timestamp();
        let plains =
            parse_json_cookie_file_for_target(&raw, include_session, now, import_target, &mut r)?;
        Ok::<(Vec<Plain>, ImportResult), String>((plains, r))
    })
    .await
    .map_err(|e| e.to_string())??;

    if use_cef_direct == Some(true) {
        let payloads = build_cdp_payloads_from_plains(plains, &mut result);
        return crate::cef_host::import_cdp_payloads_to_cef(payloads, result, space_id.as_deref())
            .await;
    }
    if let Some(sid) = space_id.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
        let payloads = build_cdp_payloads_from_plains(plains, &mut result);
        if payloads.is_empty() {
            if result.note.is_none() {
                result.note = Some("文件里没有有效的 Cookie".into());
            }
            return Ok(result);
        }
        let (applied, rejected) =
            post_cdp_cookie_batches(&sid, Some("JSON 文件"), &payloads).await?;
        result.imported = applied;
        result.failed += rejected;
        return Ok(result);
    }

    let app_clone = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let all = vec!["*".to_string()];
        write_plains_to_webview(&app_clone, plains, &all, &mut result, true)?;
        if result.imported == 0 && result.failed == 0 && result.note.is_none() {
            result.note = Some("文件里没有有效的 Cookie".into());
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Must stay async: set_cookie deadlocks in a synchronous command on Windows (wry#583).
/// `domains`: the sites to bring over (`*` for all); session cookies only with `includeSession`.
#[tauri::command]
pub async fn cookie_import(
    app: tauri::AppHandle,
    browser: String,
    profile: String,
    domains: Vec<String>,
    include_session: Option<bool>,
) -> Result<ImportResult, String> {
    if crate::trial_isolation::is_trial_isolated() { return Err("本地隔离试用包已禁用本机浏览器登录态导入".into()); }
    if crate::config::native().browser_cookie_import == "off" { return Err("设置里关闭了从其他浏览器导入 Cookie".into()); }
    let include_session = include_session.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || import(&app, &browser, &profile, domains, include_session)).await.map_err(|e| e.to_string())?
}

/// Cheap 3-file metadata fingerprint (`Cookies`, `-wal`, `-journal`) for the auto-sync source.
/// Performs zero database copies and zero OS Keychain / DPAPI access.
#[tauri::command]
pub async fn cookie_source_fingerprint(
    preferred: Option<String>,
    preferred_source: Option<String>,
) -> Result<Option<CookieSourceFingerprint>, String> {
    if crate::config::native().browser_cookie_import == "off" {
        return Ok(None);
    }
    let pref = preferred.or(preferred_source);
    tauri::async_runtime::spawn_blocking(move || Ok(source_fingerprint(pref.as_deref())))
        .await
        .map_err(|e| crate::redact::line(&e.to_string(), 240))?
}

/// Unified automatic full-profile cookie sync across Native (`WKWebView`/WebView2),
/// standalone CEF (`herdr-pocket-cef`, persistent or ephemeral `space_id`), and local hostd CDP.
/// Enforces `browser.cookieImport == "off"`, skips unchanged fingerprints with 0 DB copies and
/// 0 Keychain reads, defaults `reload_panels = false` for non-disruptive background sync, and
/// scrubs all error reasons through `crate::redact`.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn cookie_auto_sync(
    app: tauri::AppHandle,
    req: Option<CookieAutoSyncRequest>,
    target: Option<String>,
    space_id: Option<String>,
    preferred_source: Option<String>,
    last_fingerprint: Option<String>,
    interactive: Option<bool>,
    force: Option<bool>,
    reload_panels: Option<bool>,
    target_url: Option<String>,
) -> Result<CookieAutoSyncResult, String> {
    let (
        target,
        space_id,
        preferred_source,
        last_fingerprint,
        interactive,
        force,
        reload_panels,
        target_url,
    ) = if let Some(r) = req {
        (
            r.target,
            r.space_id,
            r.preferred_source,
            r.last_fingerprint,
            r.interactive.unwrap_or(false),
            r.force.unwrap_or(false),
            r.reload_panels.unwrap_or(false),
            r.target_url,
        )
    } else {
        (
            target.unwrap_or_else(|| "native".to_string()),
            space_id,
            preferred_source,
            last_fingerprint,
            interactive.unwrap_or(false),
            force.unwrap_or(false),
            reload_panels.unwrap_or(false),
            target_url,
        )
    };

    if !interactive
        && target_url
            .as_deref()
            .is_some_and(should_skip_auto_cookie_sync_for_url)
    {
        return Ok(CookieAutoSyncResult::status_only(
            "unchanged",
            Some("本地或预览地址无需同步浏览器 Cookie".into()),
        ));
    }

    let cfg = crate::config::native();
    if cfg.browser_cookie_import == "off" {
        return Ok(CookieAutoSyncResult::status_only(
            "disabled",
            Some("设置里关闭了从其他浏览器导入 Cookie".into()),
        ));
    }
    if !interactive && !cfg.browser_auto_import_cookies {
        return Ok(CookieAutoSyncResult::status_only(
            "disabled",
            Some("已关闭自动同步本机浏览器登录态".into()),
        ));
    }

    let target = target.trim().to_ascii_lowercase();
    if !matches!(target.as_str(), "native" | "cef" | "cdp") {
        return Ok(CookieAutoSyncResult::status_only(
            "error",
            Some(format!("不支持的自动同步目标：{target}")),
        ));
    }
    let space_id = space_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if target == "cdp" && space_id.is_none() {
        return Ok(CookieAutoSyncResult::status_only(
            "error",
            Some("缺少目标浏览器空间 ID".into()),
        ));
    }

    let effective_preferred = preferred_source
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(cfg.browser_auto_import_source.as_str())
        .to_string();

    let resolved = tauri::async_runtime::spawn_blocking(move || {
        let src = resolve_auto_source(Some(&effective_preferred))?;
        let (fp, _latest_mtime_ms) = compute_db_fingerprint(&src.db_path)?;
        Some((src, fp))
    })
    .await
    .map_err(|e| crate::redact::line(&e.to_string(), 240))?;

    let Some((src, fingerprint)) = resolved else {
        return Ok(CookieAutoSyncResult::status_only(
            "no_source",
            Some("未检测到可导入的本机浏览器配置".into()),
        ));
    };

    let sync_started_at = std::time::Instant::now();
    let target_key = match (target.as_str(), space_id.as_deref()) {
        ("native", _) => "native".to_string(),
        (t, Some(sid)) => format!("{t}:{sid}"),
        (t, None) => t.to_string(),
    };

    if last_fingerprint
        .as_deref()
        .map(str::trim)
        .is_some_and(|prev| !prev.is_empty() && prev == fingerprint)
    {
        let cached_unchanged = sync_diff_cache()
            .lock()
            .map(|guard| guard.cached_count(&target_key, &src.source_id))
            .unwrap_or(0);
        return Ok(CookieAutoSyncResult {
            status: "unchanged",
            source_id: Some(src.source_id),
            source_label: Some(src.label),
            fingerprint: Some(fingerprint),
            imported: Some(0),
            domains: Some(0),
            skipped: Some(0),
            unchanged: Some(cached_unchanged),
            duration_ms: Some(sync_started_at.elapsed().as_millis() as u64),
            chunks: Some(0),
            reason: None,
        });
    }

    if target == "native" {
        #[cfg(target_os = "macos")]
        let use_persistent_mac_store = crate::browser::macos_major() >= 14;
        #[cfg(not(target_os = "macos"))]
        let use_persistent_mac_store = false;

        if !use_persistent_mac_store && crate::browser::webview(&app).is_none() {
            return Ok(CookieAutoSyncResult {
                status: "needs_panel",
                source_id: Some(src.source_id),
                source_label: Some(src.label),
                fingerprint: Some(fingerprint),
                imported: None,
                domains: None,
                skipped: None,
                unchanged: None,
                duration_ms: Some(sync_started_at.elapsed().as_millis() as u64),
                chunks: None,
                reason: Some("请先打开内置浏览器".into()),
            });
        }
    }

    let browser_id = src.browser.clone();
    let profile_id = src.profile.clone();
    logging::info(
        "cookie",
        "auto cookie sync started",
        json!({
            "target": target,
            "targetKey": target_key,
            "browser": browser_id,
            "interactive": interactive,
            "reloadPanels": reload_panels,
            "hasSpaceId": space_id.is_some(),
        }),
    );

    // Only bypass the incremental content-hash diff cache on explicit interactive or forced syncs.
    // On a cold first sync where `sync_diff_cache` has no entry for `target_key`, `diff_for_target`
    // naturally sends all cookies; on subsequent syncs (even if `last_fingerprint` changed due to
    // Chrome WAL mtime churn or was omitted), unchanged cookies stay skipped (`chunks === 0`).
    let force_full = interactive || force;

    let diff_target_key = target_key.clone();
    let diff_source_id = src.source_id.clone();
    let read_target = target.clone();
    let read_outcome = tauri::async_runtime::spawn_blocking(move || {
        let wanted = vec!["*".to_string()];
        let mut result = ImportResult::default();
        #[cfg(any(target_os = "macos", windows))]
        let res = read::read_structured_for_target(
            &browser_id,
            &profile_id,
            &wanted,
            true,
            interactive,
            &read_target,
            &mut result,
        );
        #[cfg(not(any(target_os = "macos", windows)))]
        let res: Result<Vec<Plain>, CookieReadError> = {
            let _ = (&browser_id, &profile_id, &wanted, interactive, &read_target);
            Err(CookieReadError::NoSource(
                "这个系统暂不支持导入 Cookie".into(),
            ))
        };
        res.map(|plains| {
            let total_read = plains.len();
            let diff_plan = sync_diff_cache()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .diff_for_target(&diff_target_key, &diff_source_id, plains, force_full);
            (total_read, diff_plan, result)
        })
    })
    .await
    .map_err(|e| crate::redact::line(&e.to_string(), 240))?;

    let (total_read, diff_plan, mut result) = match read_outcome {
        Ok(triple) => triple,
        Err(err) => {
            let status = match &err {
                CookieReadError::PermissionDenied(_) => "permission_denied",
                CookieReadError::SourceLocked(_) => "source_locked",
                CookieReadError::NoSource(_) => "no_source",
                CookieReadError::Other(_) => "error",
            };
            let safe_reason = crate::redact::line(err.message(), 240);
            logging::warn(
                "cookie",
                "auto cookie sync stopped",
                json!({
                    "target": target,
                    "browser": src.browser,
                    "status": status,
                    "reason": safe_reason,
                    "durationMs": sync_started_at.elapsed().as_millis() as u64,
                }),
            );
            return Ok(CookieAutoSyncResult {
                status,
                source_id: Some(src.source_id),
                source_label: Some(src.label),
                fingerprint: Some(fingerprint),
                imported: None,
                domains: None,
                skipped: None,
                unchanged: None,
                duration_ms: Some(sync_started_at.elapsed().as_millis() as u64),
                chunks: None,
                reason: Some(safe_reason),
            });
        }
    };

    let unchanged_count = diff_plan.unchanged_count;
    let changed_count = diff_plan.changed.len();
    let next_hashes = diff_plan.next_hashes;
    let plains = diff_plan.changed;

    // Content-hash diff short-circuit: Chrome WAL mtime changed, yet 0 actual cookie values changed.
    // Still commit `next_hashes` so any deleted cookies are pruned from the diff cache, while
    // performing ZERO WKHTTPCookieStore / CEF / CDP writes and ZERO main-thread dispatches!
    if plains.is_empty() && total_read > 0 && !force_full {
        if let Ok(mut guard) = sync_diff_cache().lock() {
            guard.commit(&target_key, &src.source_id, next_hashes);
        }
        let elapsed_ms = sync_started_at.elapsed().as_millis() as u64;
        let skipped = result.expired + result.session + result.app_bound + result.failed;
        logging::info(
            "cookie",
            "auto cookie sync unchanged (content diff)",
            json!({
                "target": target,
                "targetKey": target_key,
                "browser": src.browser,
                "totalRead": total_read,
                "changed": 0,
                "unchanged": unchanged_count,
                "skipped": skipped,
                "chunks": 0,
                "durationMs": elapsed_ms,
            }),
        );
        return Ok(CookieAutoSyncResult {
            status: "unchanged",
            source_id: Some(src.source_id),
            source_label: Some(src.label),
            fingerprint: Some(fingerprint),
            imported: Some(0),
            domains: Some(0),
            skipped: Some(skipped),
            unchanged: Some(unchanged_count),
            duration_ms: Some(elapsed_ms),
            chunks: Some(0),
            reason: None,
        });
    }

    let mut chunks_written = 0usize;
    match target.as_str() {
        "native" => {
            let app_clone = app.clone();
            let write_res = tauri::async_runtime::spawn_blocking(move || {
                let all = vec!["*".to_string()];
                let chunks =
                    write_plains_to_webview(&app_clone, plains, &all, &mut result, reload_panels)?;
                Ok::<(ImportResult, usize), String>((result, chunks))
            })
            .await
            .map_err(|e| crate::redact::line(&e.to_string(), 240))?;
            match write_res {
                Ok((r, chunks)) => {
                    result = r;
                    chunks_written = chunks;
                }
                Err(e) => {
                    let status = if e.contains("请先打开内置浏览器") {
                        "needs_panel"
                    } else {
                        "error"
                    };
                    let safe_reason = crate::redact::line(&e, 240);
                    logging::warn(
                        "cookie",
                        "auto cookie sync native write failed",
                        json!({
                            "browser": src.browser,
                            "status": status,
                            "reason": safe_reason,
                            "durationMs": sync_started_at.elapsed().as_millis() as u64,
                        }),
                    );
                    return Ok(CookieAutoSyncResult {
                        status,
                        source_id: Some(src.source_id),
                        source_label: Some(src.label),
                        fingerprint: Some(fingerprint),
                        imported: None,
                        domains: None,
                        skipped: None,
                        unchanged: Some(unchanged_count),
                        duration_ms: Some(sync_started_at.elapsed().as_millis() as u64),
                        chunks: Some(0),
                        reason: Some(safe_reason),
                    });
                }
            }
        }
        "cef" => {
            let payloads = build_cdp_payloads_from_plains(plains, &mut result);
            chunks_written = usize::from(!payloads.is_empty());
            match crate::cef_host::import_cdp_payloads_to_cef(payloads, result, space_id.as_deref())
                .await
            {
                Ok(r) => result = r,
                Err(e) => {
                    let safe_reason = crate::redact::line(&e, 240);
                    logging::warn(
                        "cookie",
                        "auto cookie sync cef write failed",
                        json!({
                            "browser": src.browser,
                            "reason": safe_reason,
                            "durationMs": sync_started_at.elapsed().as_millis() as u64,
                        }),
                    );
                    return Ok(CookieAutoSyncResult {
                        status: "error",
                        source_id: Some(src.source_id),
                        source_label: Some(src.label),
                        fingerprint: Some(fingerprint),
                        imported: None,
                        domains: None,
                        skipped: None,
                        unchanged: Some(unchanged_count),
                        duration_ms: Some(sync_started_at.elapsed().as_millis() as u64),
                        chunks: Some(0),
                        reason: Some(safe_reason),
                    });
                }
            }
        }
        "cdp" => {
            let sid = space_id.as_deref().unwrap_or("");
            let payloads = build_cdp_payloads_from_plains(plains, &mut result);
            if !payloads.is_empty() {
                chunks_written = payloads.len().div_ceil(200);
                match post_cdp_cookie_batches(sid, Some(&src.label), &payloads).await {
                    Ok((applied, rejected)) => {
                        result.imported = applied;
                        result.failed += rejected;
                    }
                    Err(e) => {
                        let safe_reason = crate::redact::line(&e, 240);
                        logging::warn(
                            "cookie",
                            "auto cookie sync cdp write failed",
                            json!({
                                "browser": src.browser,
                                "reason": safe_reason,
                                "durationMs": sync_started_at.elapsed().as_millis() as u64,
                            }),
                        );
                        return Ok(CookieAutoSyncResult {
                            status: "error",
                            source_id: Some(src.source_id),
                            source_label: Some(src.label),
                            fingerprint: Some(fingerprint),
                            imported: None,
                            domains: None,
                            skipped: None,
                            unchanged: Some(unchanged_count),
                            duration_ms: Some(sync_started_at.elapsed().as_millis() as u64),
                            chunks: Some(0),
                            reason: Some(safe_reason),
                        });
                    }
                }
            }
        }
        _ => unreachable!(),
    }

    // Commit per-cookie content hashes ONLY after the target write succeeded.
    if let Ok(mut guard) = sync_diff_cache().lock() {
        guard.commit(&target_key, &src.source_id, next_hashes);
    }

    let elapsed_ms = sync_started_at.elapsed().as_millis() as u64;
    let skipped = result.expired + result.session + result.app_bound + result.failed;
    logging::info(
        "cookie",
        "auto cookie sync done",
        json!({
            "target": target,
            "targetKey": target_key,
            "browser": src.browser,
            "totalRead": total_read,
            "changed": changed_count,
            "unchanged": unchanged_count,
            "imported": result.imported,
            "domains": result.domains,
            "skipped": skipped,
            "chunks": chunks_written,
            "durationMs": elapsed_ms,
        }),
    );

    Ok(CookieAutoSyncResult {
        status: "synced",
        source_id: Some(src.source_id),
        source_label: Some(src.label),
        fingerprint: Some(fingerprint),
        imported: Some(result.imported),
        domains: Some(result.domains),
        skipped: Some(skipped),
        unchanged: Some(unchanged_count),
        duration_ms: Some(elapsed_ms),
        chunks: Some(chunks_written),
        reason: result.note.map(|n| crate::redact::line(&n, 240)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mac_cbc_round_trip_with_host_hash() {
        use aes::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
        use sha2::{Digest, Sha256};
        let key = mac_key(b"peanuts");
        let host = ".example.com";
        let mut plain = Sha256::digest(host.as_bytes()).to_vec();
        plain.extend_from_slice(b"session-value");
        let ct = cbc::Encryptor::<aes::Aes128>::new((&key).into(), &[b' '; 16].into())
            .encrypt_padded_vec_mut::<Pkcs7>(&plain);
        let mut enc = b"v10".to_vec();
        enc.extend_from_slice(&ct);
        let out = decrypt_cbc(&key, &enc).unwrap();
        assert_eq!(strip_host_hash(out.clone(), host, 24), b"session-value");
        // Non-UTF-8 32-byte digest prefix with unknown host still strips cleanly.
        let mut alt_digest = vec![0xffu8; 32];
        alt_digest.extend_from_slice(b"v11-cookie");
        assert_eq!(strip_host_hash(alt_digest, ".other.com", 24), b"v11-cookie");
        // Older databases have no prefix: nothing is stripped.
        assert_eq!(strip_host_hash(out, host, 23).len(), 32 + 13);
        let mut enc11 = b"v11".to_vec();
        enc11.extend_from_slice(&ct);
        assert!(decrypt_cbc(&key, &enc11).is_some());
        assert!(decrypt_cbc(&key, b"v11abc").is_none());
        assert!(is_tls_bound_cookie("SIDCC"));
        assert!(!is_tls_bound_cookie("SESSDATA"));
    }

    #[test]
    fn known_pbkdf2_key() {
        // Reference: Python hashlib.pbkdf2_hmac("sha1", b"peanuts", b"saltysalt", 1003, 16).
        // (Chromium on Linux uses 1 iteration, giving the better-known fd621fe5…; macOS uses 1003.)
        assert_eq!(
            mac_key(b"peanuts"),
            [
                0xd9, 0xa0, 0x9d, 0x49, 0x9b, 0x4e, 0x1b, 0x74, 0x61, 0xf2, 0x8e, 0x67, 0x97, 0x2c,
                0x6d, 0xbd
            ]
        );
    }

    #[test]
    fn windows_gcm_round_trip() {
        use aes_gcm::aead::{Aead, KeyInit};
        let key = [7u8; 32];
        let nonce = [9u8; 12];
        let ct = aes_gcm::Aes256Gcm::new((&key).into())
            .encrypt(aes_gcm::Nonce::from_slice(&nonce), b"abc".as_ref())
            .unwrap();
        let mut enc = b"v10".to_vec();
        enc.extend_from_slice(&nonce);
        enc.extend_from_slice(&ct);
        assert_eq!(decrypt_gcm(&key, &enc).unwrap(), b"abc");
        enc[20] ^= 1;
        assert!(
            decrypt_gcm(&key, &enc).is_none(),
            "tampered data fails the tag"
        );
        assert!(decrypt_gcm(&key, b"v20xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx").is_none());
    }

    #[test]
    fn domain_rules() {
        let w = vec!["github.com".to_string()];
        assert!(domain_matches(".github.com", &w));
        assert!(domain_matches("api.github.com", &w));
        assert!(!domain_matches("notgithub.com", &w));
        assert!(!domain_matches("github.com.evil.io", &w));
        assert_eq!(base_domain(".GitHub.com"), "github.com");
        // The site open in the panel is often www.: domain cookies of its parent apply to it.
        let www = vec!["www.github.com".to_string()];
        assert!(domain_matches(".github.com", &www));
        assert!(
            !domain_matches("github.com", &www),
            "a host-only cookie is not sent to www."
        );
        assert!(!domain_matches(".com", &www));
        assert!(domain_matches("anything.example", &["*".to_string()]));
    }

    #[cfg(any(target_os = "macos", windows))]
    mod fixtures {
        use super::super::read::{self, Key};
        use super::super::*;

        fn hex(b: &[u8]) -> String {
            b.iter().map(|x| format!("{x:02x}")).collect()
        }

        fn chrome_time(unix: i64) -> i64 {
            (unix + 11_644_473_600) * 1_000_000
        }

        fn temp(name: &str) -> PathBuf {
            let d = std::env::temp_dir().join(format!("hp-cookies-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&d);
            std::fs::create_dir_all(&d).unwrap();
            d
        }

        /// A Cookies database shaped like Chromium's (only the columns the reader uses).
        fn make_db(path: &Path, version: i64, rows: &[(&str, &str, &str, Vec<u8>, i64)]) {
            let mut sql = format!(
                "CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES('version','{version}');
                 CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
                   expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);"
            );
            for (host, name, value, enc, exp) in rows {
                sql.push_str(&format!(
                    "INSERT INTO cookies VALUES('{host}','{name}','{value}',x'{}','/',{exp},1,1,1);",
                    hex(enc)
                ));
            }
            super::super::sqlite::Db::create(path, &sql).unwrap();
        }

        fn cbc(key: &[u8; 16], plain: &[u8]) -> Vec<u8> {
            use aes::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
            let mut out = b"v10".to_vec();
            out.extend(
                cbc::Encryptor::<aes::Aes128>::new(key.into(), &[b' '; 16].into())
                    .encrypt_padded_vec_mut::<Pkcs7>(plain),
            );
            out
        }

        fn gcm(prefix: &[u8], key: &[u8; 32], nonce: [u8; 12], plain: &[u8]) -> Vec<u8> {
            use aes_gcm::aead::{Aead, KeyInit};
            let mut out = prefix.to_vec();
            out.extend_from_slice(&nonce);
            out.extend(
                aes_gcm::Aes256Gcm::new(key.into())
                    .encrypt(aes_gcm::Nonce::from_slice(&nonce), plain)
                    .unwrap(),
            );
            out
        }

        fn hashed(host: &str, value: &[u8]) -> Vec<u8> {
            use sha2::{Digest, Sha256};
            let mut p = Sha256::digest(host.as_bytes()).to_vec();
            p.extend_from_slice(value);
            p
        }

        #[test]
        fn mac_style_database() {
            let dir = temp("cbc");
            let db = dir.join("Cookies");
            let now = 1_800_000_000;
            let later = chrome_time(now + 86_400);
            let key = mac_key(b"fixture-password");
            make_db(
                &db,
                24,
                &[
                    (
                        ".example.com",
                        "sid",
                        "",
                        cbc(&key, &hashed(".example.com", b"one")),
                        later,
                    ),
                    ("www.example.com", "plain", "two", Vec::new(), later),
                    (
                        ".example.com",
                        "old",
                        "",
                        cbc(&key, b"x"),
                        chrome_time(now - 10),
                    ),
                    (
                        ".example.com",
                        "sess",
                        "",
                        cbc(&key, &hashed(".example.com", b"three")),
                        0,
                    ),
                    (".other.test", "no", "", cbc(&key, b"x"), later),
                ],
            );
            let wanted = vec!["example.com".to_string()];
            let (version, rows) = read::query(&db, &wanted).unwrap();
            assert_eq!((version, rows.len()), (24, 4));
            let mut r = ImportResult::default();
            let out =
                read::decrypt(rows, version, false, now, || Ok(Key::Cbc(key)), &mut r).unwrap();
            let mut got: Vec<(String, String)> =
                out.into_iter().map(|p| (p.name, p.value)).collect();
            got.sort();
            assert_eq!(
                got,
                vec![("plain".into(), "two".into()), ("sid".into(), "one".into())]
            );
            assert_eq!((r.expired, r.session, r.failed), (1, 1, 0));

            // Session cookies only on request.
            let (version, rows) = read::query(&db, &wanted).unwrap();
            let mut r = ImportResult::default();
            let out =
                read::decrypt(rows, version, true, now, || Ok(Key::Cbc(key)), &mut r).unwrap();
            assert!(out
                .iter()
                .any(|p| p.name == "sess" && p.value == "three" && p.expires.is_none()));
            assert_eq!(r.session, 0);

            // Plaintext values never ask for the key (no Keychain prompt).
            let plain_db = dir.join("Plain");
            make_db(
                &plain_db,
                24,
                &[("www.example.com", "plain", "two", Vec::new(), later)],
            );
            let (version, rows) = read::query(&plain_db, &wanted).unwrap();
            let mut r = ImportResult::default();
            let out = read::decrypt(
                rows,
                version,
                false,
                now,
                || Err("key asked".into()),
                &mut r,
            )
            .unwrap();
            assert_eq!(out.len(), 1);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn windows_style_database() {
            let dir = temp("gcm");
            let db = dir.join("Cookies");
            let now = 1_800_000_000;
            let later = chrome_time(now + 86_400);
            let key = [3u8; 32];
            make_db(
                &db,
                23,
                &[
                    (
                        "a.example.com",
                        "v10",
                        "",
                        gcm(b"v10", &key, [1; 12], b"ten"),
                        later,
                    ),
                    (
                        "a.example.com",
                        "v11",
                        "",
                        gcm(b"v11", &key, [2; 12], b"eleven"),
                        later,
                    ),
                    (
                        "a.example.com",
                        "bound",
                        "",
                        gcm(b"v20", &key, [3; 12], b"locked"),
                        later,
                    ),
                    ("a.example.com", "bad", "", b"v10short".to_vec(), later),
                ],
            );
            let (version, rows) = read::query(&db, &["example.com".to_string()]).unwrap();
            let mut r = ImportResult::default();
            let out =
                read::decrypt(rows, version, false, now, || Ok(Key::Gcm(key)), &mut r).unwrap();
            let mut got: Vec<(String, String)> =
                out.into_iter().map(|p| (p.name, p.value)).collect();
            got.sort();
            assert_eq!(
                got,
                vec![
                    ("v10".into(), "ten".into()),
                    ("v11".into(), "eleven".into())
                ]
            );
            assert_eq!((r.app_bound, r.failed), (1, 1));

            // Only app-bound values: nothing to decrypt, so no key is asked for.
            let only_v20 = dir.join("Only");
            make_db(
                &only_v20,
                23,
                &[(
                    "a.example.com",
                    "bound",
                    "",
                    gcm(b"v20", &key, [3; 12], b"x"),
                    later,
                )],
            );
            let (version, rows) = read::query(&only_v20, &["example.com".to_string()]).unwrap();
            let mut r = ImportResult::default();
            let out = read::decrypt(
                rows,
                version,
                false,
                now,
                || Err("key asked".into()),
                &mut r,
            )
            .unwrap();
            assert!(out.is_empty());
            assert_eq!(r.app_bound, 1);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn copies_the_database_with_its_wal() {
            let dir = temp("copy");
            let src = dir.join("Cookies");
            std::fs::write(&src, b"db").unwrap();
            std::fs::write(dir.join("Cookies-wal"), b"wal").unwrap();
            let copy = read::copy_db(&src, "Fixture").unwrap();
            assert_eq!(std::fs::read(&copy.db).unwrap(), b"db");
            assert_eq!(std::fs::read(copy.dir.join("Cookies-wal")).unwrap(), b"wal");
            assert!(!copy.dir.join("Cookies-journal").exists());
            let tmp = copy.dir.clone();
            drop(copy);
            assert!(!tmp.exists(), "the private copy is removed");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn firefox_style_database() {
            let dir = temp("firefox");
            let db = dir.join("cookies.sqlite");
            let now = 1_800_000_000i64;
            let sql = format!(
                "CREATE TABLE moz_cookies(host TEXT, name TEXT, value TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER);
                 INSERT INTO moz_cookies VALUES('.example.com','auth','ff-tok','/',{},1,1,1);
                 INSERT INTO moz_cookies VALUES('.example.com','sess','ff-sess','/',0,1,1,1);
                 INSERT INTO moz_cookies VALUES('.example.com','expired','gone','/',{},1,1,1);
                 INSERT INTO moz_cookies VALUES('.example.com','SIDCC','skip-tls','/',{},1,1,1);",
                now + 3600,
                now - 10,
                now + 3600
            );
            super::super::sqlite::Db::create(&db, &sql).unwrap();
            let mut r = ImportResult::default();
            let out = read::query_firefox(&db, &["example.com".into()], true, now, &mut r).unwrap();
            let names: Vec<String> = out.into_iter().map(|p| p.name).collect();
            assert_eq!(names, vec!["auth".to_string(), "sess".to_string()]);
            assert_eq!(r.expired, 1);
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn chrome_epoch() {
        assert_eq!(chrome_time_to_unix(0), None);
        // 2024-01-01T00:00:00Z
        assert_eq!(
            chrome_time_to_unix(13_348_540_800_000_000),
            Some(1_704_067_200)
        );
    }

    #[test]
    fn base64() {
        assert_eq!(base64_decode("RFBBUEk=").unwrap(), b"DPAPI");
        assert_eq!(base64_decode("aGVsbG8gd29ybGQ").unwrap(), b"hello world");
        assert!(base64_decode("!!").is_none());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn mac_http_cookie_builder_and_selector_check() {
        use objc2::ClassType;

        let host_only = build_ns_http_cookie(Plain {
            host_key: "example.com".into(),
            name: "sid".into(),
            value: "abc".into(),
            path: "/app".into(),
            expires: None,
            secure: true,
            http_only: true,
            same_site: 1,
            partition_key: None,
        })
        .expect("host-only cookie should build");
        assert_eq!(host_only.domain().to_string(), "example.com");
        assert_eq!(host_only.path().to_string(), "/app");
        assert!(host_only.isSecure());
        assert!(host_only.isHTTPOnly());
        assert!(host_only.expiresDate().is_none());
        assert_eq!(
            host_only
                .sameSitePolicy()
                .map(|s| s.to_string().to_ascii_lowercase()),
            Some("lax".to_string())
        );

        let domain_cookie = build_ns_http_cookie(Plain {
            host_key: ".example.com".into(),
            name: "pref".into(),
            value: "pink".into(),
            path: "/".into(),
            expires: Some(1_900_000_000),
            secure: false,
            http_only: false,
            same_site: -1,
            partition_key: None,
        })
        .expect("domain cookie should build");
        assert_eq!(domain_cookie.domain().to_string(), ".example.com");
        assert!(!domain_cookie.isSecure());
        assert!(!domain_cookie.isHTTPOnly());
        assert!(domain_cookie.expiresDate().is_some());
        assert!(domain_cookie.sameSitePolicy().is_none());

        let host_prefix = build_ns_http_cookie(Plain {
            host_key: ".example.com".into(),
            name: "__Host-csrf".into(),
            value: "tok".into(),
            path: "/sub".into(),
            expires: None,
            secure: false,
            http_only: true,
            same_site: 2,
            partition_key: None,
        })
        .expect("__Host- cookie should coerce path=/ and secure=true");
        assert_eq!(host_prefix.path().to_string(), "/");
        assert!(host_prefix.isSecure());
        assert_eq!(
            host_prefix
                .sameSitePolicy()
                .map(|s| s.to_string().to_ascii_lowercase()),
            Some("strict".to_string())
        );

        // Singular setCookie:completionHandler: is available since macOS 10.13 on WKHTTPCookieStore,
        // whereas plural setCookies:completionHandler: only exists on macOS 26+.
        assert!(objc2_web_kit::WKHTTPCookieStore::class()
            .instance_method(objc2::sel!(setCookie:completionHandler:))
            .is_some());
    }

    #[test]
    fn safari_binarycookies_parser_round_trip() {
        fn build_cookie_rec(
            domain: &str,
            name: &str,
            path: &str,
            value: &str,
            flags: u32,
            exp_core_data: f64,
        ) -> Vec<u8> {
            let mut body = Vec::new();
            let header_len = 56u32;
            let url_off = header_len;
            body.extend_from_slice(domain.as_bytes());
            body.push(0);
            let name_off = header_len + body.len() as u32;
            body.extend_from_slice(name.as_bytes());
            body.push(0);
            let path_off = header_len + body.len() as u32;
            body.extend_from_slice(path.as_bytes());
            body.push(0);
            let value_off = header_len + body.len() as u32;
            body.extend_from_slice(value.as_bytes());
            body.push(0);

            let total_size = header_len + body.len() as u32;
            let mut rec = Vec::with_capacity(total_size as usize);
            rec.extend_from_slice(&total_size.to_le_bytes());
            rec.extend_from_slice(&0u32.to_le_bytes()); // version
            rec.extend_from_slice(&flags.to_le_bytes());
            rec.extend_from_slice(&0u32.to_le_bytes()); // has_port
            rec.extend_from_slice(&url_off.to_le_bytes());
            rec.extend_from_slice(&name_off.to_le_bytes());
            rec.extend_from_slice(&path_off.to_le_bytes());
            rec.extend_from_slice(&value_off.to_le_bytes());
            rec.extend_from_slice(&0u64.to_le_bytes()); // comment
            rec.extend_from_slice(&exp_core_data.to_le_bytes());
            rec.extend_from_slice(&0.0f64.to_le_bytes()); // creation
            rec.extend_from_slice(&body);
            rec
        }

        let now = 1_800_000_000i64;
        let future_cd = (now + 3600) as f64 - SAFARI_CORE_DATA_EPOCH_OFFSET;
        let past_cd = (now - 3600) as f64 - SAFARI_CORE_DATA_EPOCH_OFFSET;
        let rec1 = build_cookie_rec(".example.test", "sid", "/", "safari-val", 0x5, future_cd);
        let rec2 = build_cookie_rec("app.example.test", "old", "/", "expired-val", 0x1, past_cd);

        let mut page = Vec::new();
        page.extend_from_slice(&0x0000_0100u32.to_be_bytes());
        page.extend_from_slice(&2u32.to_le_bytes());
        let off1 = 8u32 + 2 * 4 + 4;
        let off2 = off1 + rec1.len() as u32;
        page.extend_from_slice(&off1.to_le_bytes());
        page.extend_from_slice(&off2.to_le_bytes());
        page.extend_from_slice(&0u32.to_le_bytes());
        page.extend_from_slice(&rec1);
        page.extend_from_slice(&rec2);

        let mut blob = Vec::new();
        blob.extend_from_slice(b"cook");
        blob.extend_from_slice(&1u32.to_be_bytes());
        blob.extend_from_slice(&(page.len() as u32).to_be_bytes());
        blob.extend_from_slice(&page);

        let mut res = ImportResult::default();
        let parsed =
            parse_safari_binary_cookies(&blob, &["*".to_string()], true, now, &mut res).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(res.expired, 1);
        assert_eq!(parsed[0].host_key, ".example.test");
        assert_eq!(parsed[0].name, "sid");
        assert_eq!(parsed[0].value, "safari-val");
        assert!(parsed[0].secure);
        assert!(parsed[0].http_only);
    }

    #[test]
    fn json_cookie_file_parser_and_batching() {
        let now = 1_800_000_000i64;
        let raw = format!(
            r#"[
              {{"name":"tok","value":"placeholder-1","domain":".example.test","path":"/","secure":true,"httpOnly":true,"sameSite":"Strict","expires":{},"partitionKey":{{"topLevelSite":"https://top.example.test","hasCrossSiteAncestor":true}}}},
              {{"name":"sess","value":"placeholder-2","url":"https://localhost:3000/app","path":"/app","sameSite":"Lax","expires":0}},
              {{"name":"expired","value":"gone","domain":".example.test","expires":{}}}
            ]"#,
            now + 7200,
            now - 100
        );
        let mut res = ImportResult::default();
        let plains = parse_json_cookie_file(&raw, true, now, &mut res).unwrap();
        assert_eq!(plains.len(), 2);
        assert_eq!(res.expired, 1);
        assert_eq!(
            plains[0].partition_key,
            Some(PartitionKey {
                top_level_site: "https://top.example.test".into(),
                has_cross_site_ancestor: true,
            })
        );
        let payloads = build_cdp_payloads_from_plains(plains, &mut res);
        assert_eq!(payloads.len(), 2);
        assert_eq!(res.domains, 2);
        let batches = build_cookie_batches(&payloads, 1, 64 * 1024);
        assert_eq!(batches.len(), 2);
    }

    #[test]
    fn custom_local_state_profiles_discovery() {
        let dir = std::env::temp_dir().join(format!("hp-profiles-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Default/Network")).unwrap();
        std::fs::create_dir_all(dir.join("WorkSpace/Network")).unwrap();
        std::fs::write(dir.join("Default/Network/Cookies"), b"").unwrap();
        std::fs::write(dir.join("WorkSpace/Network/Cookies"), b"").unwrap();
        std::fs::write(
            dir.join("Local State"),
            r#"{"profile":{"info_cache":{"Default":{"name":"Personal"},"WorkSpace":{"name":"Work Profile"}}}}"#,
        )
        .unwrap();

        let found = profiles(&dir);
        let pairs: Vec<(String, String)> = found.into_iter().map(|p| (p.id, p.name)).collect();
        assert_eq!(
            pairs,
            vec![
                ("Default".into(), "Personal".into()),
                ("WorkSpace".into(), "Work Profile".into())
            ]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn key_cache_hit_denial_latch_and_interactive_recovery() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let cache: Mutex<HashMap<&'static str, CachedKeyState>> = Mutex::new(HashMap::new());
        let fetches = AtomicUsize::new(0);

        // 1. Initial fetch derives and caches key; repeated reads never re-fetch.
        let k1 = resolve_cached_key_in(&cache, "Chrome Safe Storage", false, || {
            fetches.fetch_add(1, Ordering::SeqCst);
            Ok(vec![1u8; 16])
        })
        .unwrap();
        let k2 = resolve_cached_key_in(&cache, "Chrome Safe Storage", false, || {
            fetches.fetch_add(1, Ordering::SeqCst);
            Ok(vec![2u8; 16])
        })
        .unwrap();
        let k3 = resolve_cached_key_in(&cache, "Chrome Safe Storage", true, || {
            fetches.fetch_add(1, Ordering::SeqCst);
            Ok(vec![3u8; 16])
        })
        .unwrap();
        assert_eq!(k1, vec![1u8; 16]);
        assert_eq!(k2, vec![1u8; 16]);
        assert_eq!(k3, vec![1u8; 16]);
        assert_eq!(fetches.load(Ordering::SeqCst), 1, "cached key must avoid repeated Keychain calls");

        // 2. Denied (-128 / -25293 / -25308) latches non-interactive retries (0 extra fetches).
        let deny_fetches = AtomicUsize::new(0);
        let err1 = resolve_cached_key_in(&cache, "Arc Safe Storage", false, || {
            deny_fetches.fetch_add(1, Ordering::SeqCst);
            Err(CachedKeyFetchErr::Denied {
                code: -25308,
                reason: "denied".into(),
            })
        })
        .unwrap_err();
        assert_eq!(err1, CookieReadError::PermissionDenied("denied".into()));
        assert_eq!(deny_fetches.load(Ordering::SeqCst), 1);

        for _ in 0..3 {
            let latched = resolve_cached_key_in(&cache, "Arc Safe Storage", false, || {
                deny_fetches.fetch_add(1, Ordering::SeqCst);
                Ok(vec![9u8; 16])
            })
            .unwrap_err();
            assert_eq!(latched, CookieReadError::PermissionDenied("denied".into()));
        }
        assert_eq!(
            deny_fetches.load(Ordering::SeqCst),
            1,
            "non-interactive retries after denial must never re-prompt Keychain"
        );

        // 3. Explicit interactive retry clears denial latch, re-attempts once, and caches derived key.
        let recovered = resolve_cached_key_in(&cache, "Arc Safe Storage", true, || {
            deny_fetches.fetch_add(1, Ordering::SeqCst);
            Ok(vec![7u8; 16])
        })
        .unwrap();
        assert_eq!(recovered, vec![7u8; 16]);
        assert_eq!(deny_fetches.load(Ordering::SeqCst), 2);

        let after_recovery = resolve_cached_key_in(&cache, "Arc Safe Storage", false, || {
            deny_fetches.fetch_add(1, Ordering::SeqCst);
            Err(CachedKeyFetchErr::Other("should hit cache".into()))
        })
        .unwrap();
        assert_eq!(after_recovery, vec![7u8; 16]);
        assert_eq!(deny_fetches.load(Ordering::SeqCst), 2);

        // 4. Missing (-25300) caches until explicit interactive retry.
        let miss_fetches = AtomicUsize::new(0);
        let m1 = resolve_cached_key_in(&cache, "Brave Safe Storage", false, || {
            miss_fetches.fetch_add(1, Ordering::SeqCst);
            Err(CachedKeyFetchErr::Missing {
                reason: "missing".into(),
            })
        })
        .unwrap_err();
        assert_eq!(m1, CookieReadError::NoSource("missing".into()));
        let m2 = resolve_cached_key_in(&cache, "Brave Safe Storage", false, || {
            miss_fetches.fetch_add(1, Ordering::SeqCst);
            Ok(vec![5u8; 16])
        })
        .unwrap_err();
        assert_eq!(m2, CookieReadError::NoSource("missing".into()));
        assert_eq!(miss_fetches.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn three_file_wal_fingerprint_detects_wal_and_journal_writes() {
        let dir = std::env::temp_dir().join(format!("hp-cookie-fp-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let db = dir.join("Cookies");
        let wal = dir.join("Cookies-wal");
        let journal = dir.join("Cookies-journal");
        assert!(compute_db_fingerprint(&db).is_none());

        std::fs::write(&db, b"sqlite-main").unwrap();
        let (fp1, ms1) = compute_db_fingerprint(&db).unwrap();
        assert!(fp1.ends_with("|0:0|0:0"));
        assert!(ms1 > 0);
        // Unchanged database produces the exact same fingerprint.
        assert_eq!(compute_db_fingerprint(&db).unwrap().0, fp1);

        // WAL-only write (main Cookies file untouched) must change fingerprint!
        std::fs::write(&wal, b"wal-frame-1").unwrap();
        let (fp2, ms2) = compute_db_fingerprint(&db).unwrap();
        assert_ne!(fp2, fp1, "WAL-only write must invalidate fingerprint");
        assert!(ms2 >= ms1);

        // Journal write must also change fingerprint.
        std::fs::write(&journal, b"journal-1").unwrap();
        let (fp3, _) = compute_db_fingerprint(&db).unwrap();
        assert_ne!(fp3, fp2, "journal write must invalidate fingerprint");

        // Removing WAL sidecar changes fingerprint again.
        std::fs::remove_file(&wal).unwrap();
        let (fp4, _) = compute_db_fingerprint(&db).unwrap();
        assert_ne!(fp4, fp3);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn chrome_profile_ranking_uses_local_state_last_used_wal_mtime_and_default_tiebreak() {
        let dir = std::env::temp_dir().join(format!("hp-profile-rank-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("Default/Network")).unwrap();
        std::fs::create_dir_all(dir.join("Profile 1/Network")).unwrap();
        std::fs::create_dir_all(dir.join("Profile 2/Network")).unwrap();
        std::fs::write(dir.join("Default/Network/Cookies"), b"db0").unwrap();
        std::fs::write(dir.join("Profile 1/Network/Cookies"), b"db1").unwrap();
        std::fs::write(dir.join("Profile 2/Network/Cookies"), b"db2").unwrap();

        // 1. Explicit Local State /profile/last_used wins over Default and other profiles.
        std::fs::write(
            dir.join("Local State"),
            r#"{"profile":{"last_used":"Profile 2","info_cache":{"Default":{"name":"Personal"},"Profile 1":{"name":"Work"},"Profile 2":{"name":"Active"}}}}"#,
        )
        .unwrap();
        assert_eq!(local_state_last_used(&dir).as_deref(), Some("Profile 2"));
        let ranked = rank_chromium_profiles(&dir);
        assert_eq!(ranked[0].0.id, "Profile 2");
        assert_eq!(ranked[0].0.name, "Active");

        // 2. Traversal/missing last_used is ignored; newest Cookies-wal mtime ranks first.
        std::fs::write(
            dir.join("Local State"),
            r#"{"profile":{"last_used":"../evil","info_cache":{"Default":{"name":"Personal"},"Profile 1":{"name":"Work"}}}}"#,
        )
        .unwrap();
        assert!(local_state_last_used(&dir).is_none());

        // Advance Profile 1's Cookies-wal mtime strictly past Default's Cookies mtime.
        std::thread::sleep(std::time::Duration::from_millis(25));
        std::fs::write(dir.join("Profile 1/Network/Cookies-wal"), b"newer-wal-write").unwrap();
        let ranked_wal = rank_chromium_profiles(&dir);
        assert_eq!(
            ranked_wal[0].0.id, "Profile 1",
            "profile with newest Cookies-wal mtime must rank first when last_used is absent"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn json_cookie_file_normalizes_millis_expiry_and_relative_paths() {
        let now = 1_800_000_000i64;
        let future_millis = (now + 3600) * 1_000;
        let expired_millis = (now - 60) * 1_000;
        let raw = format!(
            r#"[
              {{"name":"ms_future","value":"val1","domain":".example.test","path":"app/dashboard","expires":{future_millis}}},
              {{"name":"ms_expired","value":"val2","domain":".example.test","path":"stale","expires":{expired_millis}}},
              {{"name":"sec_future","value":"val3","domain":".example.test","path":"/keep","expires":{}}}
            ]"#,
            now + 7200
        );
        let mut res = ImportResult::default();
        let plains = parse_json_cookie_file(&raw, true, now, &mut res).unwrap();
        assert_eq!(plains.len(), 2);
        assert_eq!(
            res.expired, 1,
            "expired millisecond timestamp must be normalized to seconds and rejected"
        );
        assert_eq!(plains[0].name, "ms_future");
        assert_eq!(plains[0].expires, Some(now + 3600));
        assert_eq!(plains[0].path, "/app/dashboard");
        assert_eq!(plains[1].name, "sec_future");
        assert_eq!(plains[1].expires, Some(now + 7200));
        assert_eq!(plains[1].path, "/keep");
    }

    #[test]
    fn google_tls_bound_cookies_preserved_for_cdp_and_cef_skipped_for_native() {
        for name in ["SIDCC", "__Secure-1PSIDCC", "__Secure-3PSIDCC"] {
            assert!(is_tls_bound_cookie(name));
            assert!(
                should_skip_tls_bound_cookie(name, "native"),
                "{name} must be skipped for native WKWebView"
            );
            assert!(
                should_skip_tls_bound_cookie(name, "safari"),
                "{name} must be skipped for safari/WebKit"
            );
            assert!(
                !should_skip_tls_bound_cookie(name, "cdp"),
                "{name} must be preserved for Chromium CDP target"
            );
            assert!(
                !should_skip_tls_bound_cookie(name, "cef"),
                "{name} must be preserved for Chromium CEF target"
            );
        }
        assert!(!should_skip_tls_bound_cookie("SAPISID", "native"));
        assert!(!should_skip_tls_bound_cookie("SAPISID", "cdp"));

        let now = 1_800_000_000i64;
        let raw = format!(
            r#"[
              {{"name":"SIDCC","value":"v1","domain":".google.com","path":"/","secure":true,"expires":{0}}},
              {{"name":"__Secure-1PSIDCC","value":"v2","domain":".google.com","path":"/","secure":true,"expires":{0}}},
              {{"name":"__Secure-3PSIDCC","value":"v3","domain":".google.com","path":"/","secure":true,"expires":{0}}},
              {{"name":"SAPISID","value":"v4","domain":".google.com","path":"/","secure":true,"expires":{0}}}
            ]"#,
            now + 7200
        );
        for target in ["cdp", "cef"] {
            let mut r = ImportResult::default();
            let plains =
                parse_json_cookie_file_for_target(&raw, true, now, target, &mut r).unwrap();
            let mut names: Vec<String> = plains.into_iter().map(|p| p.name).collect();
            names.sort();
            assert_eq!(
                names,
                vec!["SAPISID", "SIDCC", "__Secure-1PSIDCC", "__Secure-3PSIDCC"],
                "target={target} must preserve Google SIDCC cookies"
            );
        }
        let mut r_native = ImportResult::default();
        let native_plains =
            parse_json_cookie_file_for_target(&raw, true, now, "native", &mut r_native).unwrap();
        let native_names: Vec<String> = native_plains.into_iter().map(|p| p.name).collect();
        assert_eq!(
            native_names,
            vec!["SAPISID"],
            "target=native must skip Google TLS-bound SIDCC cookies"
        );
    }

    #[cfg(any(target_os = "macos", windows))]
    #[test]
    fn chromium_decrypt_preserves_google_sidcc_for_cdp_and_cef_skips_for_native() {
        let dir = std::env::temp_dir().join(format!("hp-cookies-sidcc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("Cookies");
        let now = 1_800_000_000i64;
        let later = (now + 86_400 + 11_644_473_600) * 1_000_000;
        let sql = format!(
            "CREATE TABLE meta(key TEXT, value TEXT); INSERT INTO meta VALUES('version','24');
             CREATE TABLE cookies(host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT,
               expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);
             INSERT INTO cookies VALUES('.google.com','SIDCC','tok1',x'','/',{later},1,1,1);
             INSERT INTO cookies VALUES('.google.com','__Secure-1PSIDCC','tok2',x'','/',{later},1,1,1);
             INSERT INTO cookies VALUES('.google.com','__Secure-3PSIDCC','tok3',x'','/',{later},1,1,1);
             INSERT INTO cookies VALUES('.google.com','SAPISID','tok4',x'','/',{later},1,1,1);"
        );
        sqlite::Db::create(&db, &sql).unwrap();

        let wanted = vec!["google.com".to_string()];
        for target in ["cdp", "cef"] {
            let (version, rows) = read::query(&db, &wanted).unwrap();
            let mut r = ImportResult::default();
            let out = read::decrypt_for_target(
                rows,
                version,
                true,
                now,
                target,
                || Err("no key needed".into()),
                &mut r,
            )
            .unwrap();
            let mut names: Vec<String> = out.into_iter().map(|p| p.name).collect();
            names.sort();
            assert_eq!(
                names,
                vec!["SAPISID", "SIDCC", "__Secure-1PSIDCC", "__Secure-3PSIDCC"],
                "Chromium decrypt for target={target} must preserve SIDCC/__Secure-1PSIDCC/__Secure-3PSIDCC"
            );
        }

        let (version, rows) = read::query(&db, &wanted).unwrap();
        let mut r_native = ImportResult::default();
        let out_native = read::decrypt_for_target(
            rows,
            version,
            true,
            now,
            "native",
            || Err("no key needed".into()),
            &mut r_native,
        )
        .unwrap();
        let native_names: Vec<String> = out_native.into_iter().map(|p| p.name).collect();
        assert_eq!(
            native_names,
            vec!["SAPISID"],
            "Chromium decrypt for target=native (WKWebView) must skip SIDCC/__Secure-*PSIDCC"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_skip_auto_cookie_sync_for_local_and_preview_urls() {
        for skip_url in [
            "pocket-local://localhost/cap/abc123/report.html",
            "POCKET-LOCAL://localhost/cap/xyz/index.html",
            "file:///tmp/demo/report.html",
            "http://127.0.0.1:7420/preview/abc/document",
            "https://127.0.0.1:8443/app",
            "http://localhost:5173/",
            "http://[::1]:3000/page",
            "http://pocket-local.localhost/cap/123/index.html",
            "about:blank",
            "blob:https://pocket.example.com/uuid-1",
            "data:text/html,<h1>hi</h1>",
        ] {
            assert!(
                should_skip_auto_cookie_sync_for_url(skip_url),
                "Expected local/preview URL to skip auto cookie sync: {skip_url}"
            );
        }

        for sync_url in [
            "",
            "https://github.com/Crosery/herdr-pocket",
            "https://x.com/home",
            "http://example.com:8080/dashboard",
            "https://localhost.example.com/login",
            "http://evil.com\\@localhost/steal",
            "http://[::1]evil.com/steal",
            "http://127.0.0.1.evil.com/steal",
        ] {
            assert!(
                !should_skip_auto_cookie_sync_for_url(sync_url),
                "Expected remote/empty URL NOT to skip auto cookie sync: {sync_url}"
            );
        }
    }

    #[test]
    fn cookie_sync_diff_cache_skips_unchanged_second_sync_and_reports_cached_count() {
        let mut cache = CookieSyncDiffCache::new();
        let make_plain = |name: &str, value: &str| Plain {
            host_key: ".pocket.example.com".to_string(),
            name: name.to_string(),
            value: value.to_string(),
            path: "/".to_string(),
            expires: Some(1_900_000_000),
            secure: true,
            http_only: true,
            same_site: 1,
            partition_key: None,
        };

        // Pass 1: cold cache transmits all cookies even when force_full=false
        let p1 = vec![make_plain("sid", "v1"), make_plain("csrf", "t1")];
        let plan1 = cache.diff_for_target("cdp:ai-1", "chrome:Default", p1, false);
        assert_eq!(plan1.changed.len(), 2);
        assert_eq!(plan1.unchanged_count, 0);
        cache.commit("cdp:ai-1", "chrome:Default", plan1.next_hashes);
        assert_eq!(cache.cached_count("cdp:ai-1", "chrome:Default"), 2);

        // Pass 2: identical cookie set skips all writes (changed=0, unchanged=2)
        let p2 = vec![make_plain("sid", "v1"), make_plain("csrf", "t1")];
        let plan2 = cache.diff_for_target("cdp:ai-1", "chrome:Default", p2, false);
        assert!(plan2.changed.is_empty());
        assert_eq!(plan2.unchanged_count, 2);

        // Pass 3: mutating 1 cookie transmits only that delta
        let p3 = vec![make_plain("sid", "v2"), make_plain("csrf", "t1")];
        let plan3 = cache.diff_for_target("cdp:ai-1", "chrome:Default", p3, false);
        assert_eq!(plan3.changed.len(), 1);
        assert_eq!(plan3.changed[0].name, "sid");
        assert_eq!(plan3.unchanged_count, 1);
    }
}
