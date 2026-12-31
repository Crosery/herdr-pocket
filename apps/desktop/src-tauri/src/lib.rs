use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;
use tauri::Manager;

mod agent_pty;
pub mod browser;
pub mod browser_ai;
pub mod cef_host;
mod clipboard_linux;
mod plain_clipboard;
mod commands;
mod config;
pub mod cookies;
pub mod diagnostics; pub mod direct_net; pub mod direct_udp;
mod drag_paths;
pub mod energy;
pub mod file_encoding;
mod fonts;
pub mod freeze_watchdog;
pub mod linux_env;
mod local_btw;
pub mod local_media;
mod local_models;
pub mod local_session_events;
pub mod local_term;
mod logging;
mod mainwin;
mod net;
mod notifications;
mod perm_companion;
mod perms;
mod portal_bridge;
pub mod pty_termios;
pub mod qos;
mod redact;
mod relaylog;
mod resources;
mod tea_keys; mod traffic_lights; pub(crate) mod trial_isolation;
pub mod updater;
pub mod updater_prune;
mod voice;
mod voice_ai;
pub mod warm_pool;
mod webdiag;
mod workspace_state;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedSession {
    pub server: String,
    pub token: String,
    pub device_id: String,
    pub device_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_server: Option<String>,
}

/// A program this computer needs before its agents show up in Herdr Pocket.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDep {
    pub id: &'static str,
    pub found: bool,
    /// Agents still show up without it (Uniflo only adds conversation history).
    pub optional: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostdLocalStatus {
    pub installed: bool,
    pub configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    /// Whether the daemon answers on its control socket; absent where that cannot be checked (Windows).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running: Option<bool>,
    pub deps: Vec<LocalDep>,
}

/// A one-time viewer pairing code from the relay this computer's herdr-pocket is logged in
/// to. The daemon's device token that asked for it stays in this process.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPairCode {
    /// The relay, normalised like the app stores it.
    pub server: String,
    pub code: String,
    pub expires_at: i64,
    pub link: String,
}

/// A command error the UI can branch on: `{ code, message }` (message in Chinese).
#[derive(Debug, Clone, Serialize)]
pub struct CmdError {
    pub code: String,
    pub message: String,
}

impl CmdError {
    /// The message goes on screen: credentials in it (also in a relay's own words) are masked.
    fn new(code: &str, message: impl Into<String>) -> CmdError {
        let message: String = message.into();
        CmdError {
            code: code.into(),
            message: redact::text(&message).into_owned(),
        }
    }
}

/// "Cannot reach" text for the local login's relay: only host[:port] of its address.
fn offline_message(server: &str) -> String {
    let host = net::host_port(server).unwrap_or_else(|| "中转服务".into());
    format!("连不上 {host}：检查地址是否写对、服务器是否在运行；公司网络可能需要代理")
}

fn auth_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("session.json"))
}

/// The paired session (relay + device token) as the app saved it; used by the log upload and dictation.
pub(crate) fn read_session(app: &tauri::AppHandle) -> Option<SavedSession> {
    let path = auth_path(app).ok()?;
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str::<SavedSession>(&raw)
        .ok()
        .filter(|s| !s.server.is_empty() && !s.token.is_empty())
}

#[tauri::command]
fn load_auth(app: tauri::AppHandle) -> Option<SavedSession> {
    let path = auth_path(&app).ok()?;
    let raw = fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

#[tauri::command]
fn save_auth(app: tauri::AppHandle, session: SavedSession) -> Result<(), String> {
    let path = auth_path(&app)?;
    let data = serde_json::to_string_pretty(&session).map_err(|e| e.to_string())?;
    // Atomic and 0600 from the first byte (the token never sits in a world-readable file).
    config::write_atomic(&path, data.as_bytes()).map_err(|e| e.to_string())?;
    logging::info(
        "pair",
        "session saved",
        json!({ "server": net::origin(&session.server), "device": session.device_name }),
    );
    relaylog::upload_soon();
    Ok(())
}

#[tauri::command]
fn clear_auth(app: tauri::AppHandle) -> Result<(), String> {
    let path = auth_path(&app)?;
    if path.exists() {
        // Lines queued under the old token go out first.
        relaylog::upload_blocking(&app, Duration::from_secs(3));
        fs::remove_file(path).map_err(|e| e.to_string())?;
        logging::info(
            "pair",
            "session cleared (signed out)",
            serde_json::Value::Null,
        );
    }
    Ok(())
}

/// Same folder as the daemon's `configDir()` in apps/hostd/src/platform.ts.
pub(crate) fn hostd_config_dir() -> Option<PathBuf> {
    if trial_isolation::is_trial_isolated() { return None; }
    if let Some(custom) = std::env::var_os("HERDR_POCKET_HOME").filter(|v| !v.is_empty()) { return Some(PathBuf::from(custom)); }
    #[cfg(windows)]
    {
        let base = std::env::var_os("APPDATA").filter(|v| !v.is_empty()).map(PathBuf::from)
            .or_else(|| home_dir().map(|h| h.join("AppData").join("Roaming")));
        return base.map(|dir| dir.join("herdr-pocket"));
    }
    #[cfg(not(windows))]
    {
        home_dir().map(|h| h.join(".config").join("herdr-pocket"))
    }
}

#[cfg(unix)]
fn unix_passwd_home() -> Option<PathBuf> {
    use std::ffi::CStr;
    let uid = unsafe { libc::geteuid() };
    let mut pwd = unsafe { std::mem::zeroed::<libc::passwd>() };
    let mut buf = vec![0u8; 4096];
    let mut result: *mut libc::passwd = std::ptr::null_mut();
    let rc = unsafe {
        libc::getpwuid_r(
            uid,
            &mut pwd,
            buf.as_mut_ptr() as *mut libc::c_char,
            buf.len(),
            &mut result,
        )
    };
    if rc == 0 && !result.is_null() && !pwd.pw_dir.is_null() {
        let dir = unsafe { CStr::from_ptr(pwd.pw_dir) }
            .to_str()
            .ok()
            .filter(|s| !s.is_empty())?;
        return Some(PathBuf::from(dir));
    }
    None
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    if let Some(h) = std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()))
    {
        return Some(PathBuf::from(h));
    }
    #[cfg(unix)]
    {
        unix_passwd_home()
    }
    #[cfg(not(unix))]
    {
        None
    }
}

fn read_hostd_config(dir: &Path) -> Option<serde_json::Value> {
    let raw = fs::read_to_string(dir.join("hostd.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

fn config_str(cfg: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|k| cfg.get(*k).and_then(|v| v.as_str()))
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

fn is_program(path: &Path) -> bool {
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                meta.permissions().mode() & 0o111 != 0
            }
            #[cfg(not(unix))]
            {
                true
            }
        }
        _ => false,
    }
}

/// A desktop app on macOS starts with launchd's short PATH, so this also looks where
/// installers put command-line tools (`~/.local/bin` is where herdr and herdr-pocket go).
pub(crate) fn find_program_path(name: &str) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    #[cfg(not(windows))]
    {
        if let Some(home) = home_dir() {
            dirs.extend([".local/bin", ".cargo/bin", "bin"].map(|sub| home.join(sub)));
        }
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
    }
    #[cfg(windows)]
    {
        if let Some(local) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            dirs.push(local.join("Programs").join("herdr-core"));
            dirs.push(local.join("Programs").join("herdr-pocket").join("bin"));
        }
    }
    #[cfg(windows)]
    let names: Vec<String> = ["exe", "cmd", "bat"]
        .iter()
        .map(|ext| format!("{name}.{ext}"))
        .collect();
    #[cfg(not(windows))]
    let names: Vec<String> = vec![name.to_string()];
    for dir in dirs {
        for n in &names {
            let candidate = dir.join(n);
            if is_program(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn find_program(name: &str) -> bool {
    find_program_path(name).is_some()
}

/// The daemon's control pipe on Windows, as apps/hostd/src/platform.ts `controlAddress` names
/// it: the first 16 hex digits of sha256(config folder, lowercased). `dir` must be the exact
/// string the daemon's `configDir()` returns.
#[cfg_attr(not(windows), allow(dead_code))]
fn hostd_pipe_name(dir: &str) -> String {
    use sha2::{Digest, Sha256};
    let id: String = Sha256::digest(dir.to_lowercase().as_bytes())
        .iter()
        .take(8)
        .map(|b| format!("{b:02x}"))
        .collect();
    format!(r"\\.\pipe\herdr-pocket-hostd-{id}")
}

/// Whether the daemon answers on its control socket (Unix) or pipe (Windows). Blocking.
fn daemon_running(dir: &Path) -> Option<bool> {
    #[cfg(unix)]
    {
        // Connects and hangs up: the daemon ignores an empty connection.
        Some(std::os::unix::net::UnixStream::connect(dir.join("hostd.sock")).is_ok())
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{GetLastError, ERROR_PIPE_BUSY, ERROR_SEM_TIMEOUT};
        use windows_sys::Win32::System::Pipes::WaitNamedPipeW;
        let name: Vec<u16> = hostd_pipe_name(&dir.to_string_lossy())
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        // Waits up to 1 ms for a free instance without connecting; a missing pipe fails at once
        // with ERROR_FILE_NOT_FOUND, a daemon busy with every instance with a timeout.
        if unsafe { WaitNamedPipeW(name.as_ptr(), 1) } != 0 {
            return Some(true);
        }
        let err = unsafe { GetLastError() };
        Some(matches!(err, ERROR_SEM_TIMEOUT | ERROR_PIPE_BUSY))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = dir;
        None
    }
}

/// Uniflo's local API, at the daemon's default address (apps/hostd/src/uniflo.ts).
fn uniflo_running() -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], 7311));
    std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(300)).is_ok()
}

#[tauri::command]
fn runtime_arch() -> &'static str {
    std::env::consts::ARCH
}

/// Reads this computer's hostd `deviceId` directly without blocking on socket/TCP probes.
#[tauri::command]
fn local_host_device_id() -> Option<String> {
    let dir = hostd_config_dir()?;
    let cfg = read_hostd_config(&dir)?;
    config_str(&cfg, &["deviceId", "device_id"])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalHostdUpgradeResult {
    ok: bool,
    exit_code: Option<i32>,
    binary: String,
    stdout: String,
    stderr: String,
    message: String,
}

const LOCAL_HOSTD_UPGRADE_TIMEOUT_SECS: u64 = 120;
const LOCAL_HOSTD_UPGRADE_OUTPUT_CAP_BYTES: usize = 4096;
static LOCAL_HOSTD_UPGRADE_IN_FLIGHT: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn is_valid_hostd_semver(raw: &str) -> bool {
    if raw.is_empty() || raw.len() > 48 || !raw.is_ascii() {
        return false;
    }
    let (core, pre) = match raw.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (raw, None),
    };
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 || parts.iter().any(|p| p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    if let Some(p) = pre {
        if p.is_empty()
            || p.starts_with('.')
            || p.ends_with('.')
            || p.contains("..")
            || !p.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
        {
            return false;
        }
    }
    true
}

fn build_local_hostd_upgrade_args(
    channel: Option<&str>,
    target_version: Option<&str>,
) -> Result<Vec<String>, String> {
    let mut args = vec!["update".to_string()];
    if let Some(ch_raw) = channel {
        let ch = ch_raw.trim();
        if !ch.is_empty() {
            if ch != "stable" && ch != "beta" {
                return Err(format!("不支持的更新通道: {ch}"));
            }
            args.push("--channel".to_string());
            args.push(ch.to_string());
        }
    }
    if let Some(ver_raw) = target_version {
        let ver = ver_raw.trim().trim_start_matches(['v', 'V']);
        if !ver.is_empty() {
            if !is_valid_hostd_semver(ver) {
                return Err(format!("目标版本号格式无效: {ver_raw}"));
            }
            args.push("--version".to_string());
            args.push(ver.to_string());
        }
    }
    Ok(args)
}

fn parse_node_version_dir_semver(name: &str) -> (u64, u64, u64) {
    let trimmed = name.trim().trim_start_matches(['v', 'V']);
    let mut parts = trimmed.split(['.', '-', '+']);
    let major = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch)
}

fn find_managed_local_hostd_cli_in_home(home: &std::path::Path) -> Option<PathBuf> {
    #[cfg(not(windows))]
    {
        for rel in [
            ".local/share/herdr-pocket/current/apps/hostd/bin/herdr-pocket",
            ".local/share/herdr-pocket/current/apps/hostd/bin/hrp",
        ] {
            let candidate = home.join(rel);
            if is_program(&candidate) {
                return Some(candidate);
            }
        }
    }
    #[cfg(windows)]
    {
        let bases: Vec<PathBuf> = [
            std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
            Some(home.join("AppData/Local")),
        ]
        .into_iter()
        .flatten()
        .collect();
        for base in bases {
            for rel in [
                "Programs/herdr-pocket/current/apps/hostd/bin/herdr-pocket.cmd",
                "Programs/herdr-pocket/current/apps/hostd/bin/herdr-pocket.exe",
                "Programs/herdr-pocket/current/apps/hostd/bin/hrp.cmd",
                "herdr-pocket/current/apps/hostd/bin/herdr-pocket.cmd",
                "herdr-pocket/current/apps/hostd/bin/herdr-pocket.exe",
            ] {
                let candidate = base.join(rel);
                if is_program(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

fn find_local_hostd_cli_path() -> Option<PathBuf> {
    // Always prioritize the managed installation over PATH so a developer symlink in
    // `~/.local/bin/hrp` pointing at a Git checkout never shadows a real managed daemon install.
    if let Some(home) = home_dir() {
        if let Some(managed) = find_managed_local_hostd_cli_in_home(&home) {
            return Some(managed);
        }
    }
    find_program_path("herdr-pocket").or_else(|| find_program_path("hrp"))
}

/// Detects when a resolved CLI binary lives inside a Git working tree (unmanaged source checkout)
/// so one-click local upgrades never clobber a developer's source directory.
fn is_unmanaged_source_checkout_binary(bin: &std::path::Path) -> bool {
    let resolved = std::fs::canonicalize(bin).unwrap_or_else(|_| bin.to_path_buf());
    let mut cur = resolved.parent();
    while let Some(dir) = cur {
        if dir.join(".git").exists() {
            return true;
        }
        cur = dir.parent();
    }
    false
}

fn build_local_hostd_upgrade_path_env(bin: &std::path::Path) -> Option<std::ffi::OsString> {
    let mut path_entries: Vec<PathBuf> = Vec::new();
    let mut seen: std::collections::HashSet<PathBuf> = std::collections::HashSet::new();
    let mut push_unique = |p: PathBuf| {
        if !p.as_os_str().is_empty() && seen.insert(p.clone()) {
            path_entries.push(p);
        }
    };
    if let Some(parent) = bin.parent() {
        push_unique(parent.to_path_buf());
    }
    if let Ok(canon) = std::fs::canonicalize(bin) {
        if let Some(parent) = canon.parent() {
            push_unique(parent.to_path_buf());
        }
    }
    // Preserve the user's existing PATH (asdf, mise, nodenv, custom Node) BEFORE system fallbacks
    // so `/usr/bin` never shadows newer user-managed runtimes.
    if let Some(existing) = std::env::var_os("PATH") {
        for entry in std::env::split_paths(&existing) {
            push_unique(entry);
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = home_dir() {
            push_unique(home.join(".local/bin"));
            push_unique(home.join(".volta/bin"));
            push_unique(home.join(".fnm/current/bin"));
            push_unique(home.join(".asdf/shims"));
            push_unique(home.join(".local/share/mise/shims"));
            push_unique(home.join(".nodenv/shims"));
            push_unique(home.join(".bun/bin"));
            push_unique(home.join(".cargo/bin"));
            // Include the numerically highest-versioned nvm node bin (GUI apps miss shell rc PATH).
            let nvm_versions = home.join(".nvm/versions/node");
            if let Ok(rd) = std::fs::read_dir(&nvm_versions) {
                let mut bins: Vec<((u64, u64, u64), PathBuf)> = rd
                    .flatten()
                    .filter_map(|e| {
                        let bin_dir = e.path().join("bin");
                        if !bin_dir.is_dir() {
                            return None;
                        }
                        let ver = parse_node_version_dir_semver(&e.file_name().to_string_lossy());
                        Some((ver, bin_dir))
                    })
                    .collect();
                bins.sort_by_key(|(ver, _)| *ver);
                if let Some((_, latest)) = bins.pop() {
                    push_unique(latest);
                }
            }
        }
        push_unique(PathBuf::from("/opt/homebrew/bin"));
        push_unique(PathBuf::from("/usr/local/bin"));
        push_unique(PathBuf::from("/usr/bin"));
        push_unique(PathBuf::from("/bin"));
        push_unique(PathBuf::from("/usr/sbin"));
        push_unique(PathBuf::from("/sbin"));
    }
    std::env::join_paths(path_entries).ok()
}

fn read_capped_output_file(path: &std::path::Path) -> String {
    let Ok(mut f) = std::fs::File::open(path) else {
        return String::new();
    };
    let mut buf = vec![0u8; LOCAL_HOSTD_UPGRADE_OUTPUT_CAP_BYTES + 1];
    let mut total = 0usize;
    while total < buf.len() {
        match std::io::Read::read(&mut f, &mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(_) => break,
        }
    }
    buf.truncate(total);
    trim_cli_output(buf)
}

fn trim_cli_output(bytes: Vec<u8>) -> String {
    let s = String::from_utf8_lossy(&bytes);
    let trimmed = s.trim();
    if trimmed.len() <= LOCAL_HOSTD_UPGRADE_OUTPUT_CAP_BYTES {
        return trimmed.to_string();
    }
    let mut end = LOCAL_HOSTD_UPGRADE_OUTPUT_CAP_BYTES;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &trimmed[..end])
}

fn run_local_hostd_upgrade_with_bin(
    bin: &std::path::Path,
    args: &[String],
    timeout: Duration,
) -> Result<LocalHostdUpgradeResult, String> {
    if is_unmanaged_source_checkout_binary(bin) {
        return Err("当前本机后台 CLI 位于源码仓库目录，不支持自动直连升级，请在该仓库手动更新".to_string());
    }
    if LOCAL_HOSTD_UPGRADE_IN_FLIGHT
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .is_err()
    {
        return Err("本机后台直连升级正在进行中，请稍候".to_string());
    }
    struct ResetGuard;
    impl Drop for ResetGuard {
        fn drop(&mut self) {
            LOCAL_HOSTD_UPGRADE_IN_FLIGHT.store(false, std::sync::atomic::Ordering::SeqCst);
        }
    }
    let _guard = ResetGuard;

    // Capture stdout/stderr into private temp files instead of OS pipes so restarted daemon
    // grandchildren that inherit FDs can never cause a pipe EOF hang after `hrp update` exits.
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();
    let out_path = std::env::temp_dir().join(format!("herdr-pocket-local-upgrade-{pid}-{stamp}.out"));
    let err_path = std::env::temp_dir().join(format!("herdr-pocket-local-upgrade-{pid}-{stamp}.err"));
    struct TempFileCleanup(PathBuf, PathBuf);
    impl Drop for TempFileCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
            let _ = std::fs::remove_file(&self.1);
        }
    }
    let _cleanup = TempFileCleanup(out_path.clone(), err_path.clone());

    let mut out_opts = std::fs::OpenOptions::new();
    out_opts.create_new(true).write(true);
    let mut err_opts = std::fs::OpenOptions::new();
    err_opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        out_opts.mode(0o600);
        err_opts.mode(0o600);
    }
    let out_file = out_opts
        .open(&out_path)
        .map_err(|e| format!("创建升级输出暂存文件失败: {e}"))?;
    let err_file = err_opts
        .open(&err_path)
        .map_err(|e| format!("创建升级错误暂存文件失败: {e}"))?;

    let mut cmd = std::process::Command::new(bin);
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(out_file))
        .stderr(std::process::Stdio::from(err_file));
    if let Some(joined) = build_local_hostd_upgrade_path_env(bin) {
        cmd.env("PATH", joined);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动本机升级命令失败: {e}"))?;

    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err(format!("本机升级执行超过 {} 秒已超时", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => break Err(format!("等待本机升级进程失败: {e}")),
        }
    };
    let stdout = read_capped_output_file(&out_path);
    let stderr = read_capped_output_file(&err_path);
    let exit_status = status?;
    let ok = exit_status.success();
    let exit_code = exit_status.code();
    let bin_str = bin.display().to_string();
    let message = if ok {
        "本机 CLI 已完成更新，正在等待后台重新上线…".to_string()
    } else if !stderr.is_empty() {
        stderr.lines().last().unwrap_or(&stderr).trim().to_string()
    } else if !stdout.is_empty() {
        stdout.lines().last().unwrap_or(&stdout).trim().to_string()
    } else {
        format!("本机升级命令退出异常（code={:?}）", exit_code)
    };
    if ok {
        logging::info(
            "update.local_hostd",
            "local hostd CLI upgrade succeeded",
            json!({ "args": args, "exitCode": exit_code }),
        );
    } else {
        logging::warn(
            "update.local_hostd",
            "local hostd CLI upgrade failed",
            json!({ "args": args, "exitCode": exit_code, "stderr": stderr }),
        );
    }
    Ok(LocalHostdUpgradeResult {
        ok,
        exit_code,
        binary: bin_str,
        stdout,
        stderr,
        message,
    })
}

fn run_local_hostd_upgrade_blocking(
    channel: Option<String>,
    target_version: Option<String>,
) -> Result<LocalHostdUpgradeResult, String> {
    let args = build_local_hostd_upgrade_args(channel.as_deref(), target_version.as_deref())?;
    let bin = find_local_hostd_cli_path()
        .ok_or_else(|| "未在本机找到 herdr-pocket / hrp 命令行，请先完成本机后台安装".to_string())?;
    run_local_hostd_upgrade_with_bin(
        &bin,
        &args,
        Duration::from_secs(LOCAL_HOSTD_UPGRADE_TIMEOUT_SECS),
    )
}

/// Runs the local `herdr-pocket update` CLI directly on this machine (whitelisted binary + strict
/// channel/semver args, zero shell) so legacy local hostd instances (e.g. v0.3.32) that falsely
/// reject remote RPC upgrades can upgrade in one click from Desktop Settings.
#[tauri::command]
async fn upgrade_local_hostd(
    channel: Option<String>,
    target_version: Option<String>,
) -> Result<LocalHostdUpgradeResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        run_local_hostd_upgrade_blocking(channel, target_version)
    })
    .await
    .map_err(|e| format!("本机升级任务异常中止: {e}"))?
}

/// The socket probes block (up to 300 ms for Uniflo): they run on the blocking pool.
#[tauri::command]
async fn hostd_status() -> HostdLocalStatus {
    let status = tauri::async_runtime::spawn_blocking(hostd_status_now)
        .await
        .unwrap_or_else(|_| hostd_status_now());
    log_hostd_change(&status);
    status
}

/// Logs what the local herdr-pocket looks like when it differs from the last look.
fn log_hostd_change(s: &HostdLocalStatus) {
    static LAST: Mutex<Option<String>> = Mutex::new(None);
    let missing: Vec<&str> = s.deps.iter().filter(|d| !d.found).map(|d| d.id).collect();
    let key = format!(
        "{}{}{:?}{:?}{:?}",
        s.installed, s.configured, s.running, s.server, missing
    );
    let Ok(mut last) = LAST.lock() else { return };
    if last.as_deref() == Some(key.as_str()) {
        return;
    }
    *last = Some(key);
    logging::info(
        "config.local",
        "local herdr-pocket detected",
        json!({
            "installed": s.installed,
            "configured": s.configured,
            "running": s.running,
            "server": s.server.as_deref().map(net::origin),
            "missing": missing,
        }),
    );
}

pub(crate) fn hostd_status_now() -> HostdLocalStatus {
    let dir = hostd_config_dir();
    let cfg = dir.as_deref().and_then(read_hostd_config);
    // The page shows and pre-fills this: never with a token or pair code from the file's URL.
    let server = cfg
        .as_ref()
        .and_then(|c| config_str(c, &["server"]))
        .map(|s| net::safe_server(&s))
        .filter(|s| !s.is_empty());
    let token = cfg.as_ref().and_then(|c| config_str(c, &["token"]));
    let device_id = cfg.as_ref().and_then(|c| config_str(c, &["deviceId"]));
    let device_name = cfg
        .as_ref()
        .and_then(|c| config_str(c, &["name", "deviceName"]));
    let running = dir.as_deref().and_then(daemon_running);
    let deps = vec![
        LocalDep {
            id: "herdr",
            found: find_program("herdr"),
            optional: false,
        },
        LocalDep {
            id: "hc",
            found: find_program("hc"),
            optional: false,
        },
        LocalDep {
            id: "herdr-pocket",
            found: running == Some(true) || find_program("herdr-pocket"),
            optional: false,
        },
        LocalDep {
            id: "uniflo",
            found: uniflo_running() || find_program("uniflo"),
            optional: true,
        },
    ];
    HostdLocalStatus {
        installed: cfg.is_some(),
        // Same rule as the daemon's loadConfig(): it needs both to log in.
        configured: server.is_some() && token.is_some(),
        server,
        device_id,
        device_name,
        running,
        deps,
    }
}

/// Pairs through this computer's own herdr-pocket login: the daemon's device token asks the
/// relay that issued it for a one-time viewer code (POST /v1/pair/codes), and only the code
/// comes back. The token never reaches the webview.
#[tauri::command]
async fn hostd_local_pair_code() -> Result<LocalPairCode, CmdError> {
    let cfg = tauri::async_runtime::spawn_blocking(|| {
        hostd_config_dir().as_deref().and_then(read_hostd_config)
    })
    .await
    .ok()
    .flatten()
    .ok_or_else(|| CmdError::new("not_logged_in", "这台电脑还没有登录 herdr-pocket"))?;
    let (Some(server), Some(token)) = (config_str(&cfg, &["server"]), config_str(&cfg, &["token"]))
    else {
        logging::warn(
            "pair.local",
            "hostd.json lacks server or token",
            serde_json::Value::Null,
        );
        return Err(CmdError::new(
            "not_logged_in",
            "本机 hostd.json 缺少服务器地址或令牌，请先运行 herdr-pocket up",
        ));
    };
    let server = net::safe_server(&server);
    let res = net::client()
        .post(format!("{server}/v1/pair/codes"))
        .bearer_auth(&token)
        .json(&json!({ "kind": "viewer" }))
        .timeout(Duration::from_secs(12))
        .send()
        .await
        .map_err(|e| {
            logging::warn(
                "pair.local",
                "relay unreachable for local login",
                json!({ "server": net::origin(&server), "timeout": e.is_timeout() }),
            );
            CmdError::new("offline", offline_message(&server))
        })?;
    let status = res.status().as_u16();
    let body: serde_json::Value = res.json().await.unwrap_or(serde_json::Value::Null);
    if !(200..300).contains(&status) {
        let code = body.pointer("/error/code").and_then(|v| v.as_str());
        let msg = body.pointer("/error/message").and_then(|v| v.as_str());
        logging::warn(
            "pair.local",
            "relay refused the local login",
            json!({ "server": net::origin(&server), "status": status, "code": code }),
        );
        if status == 401 || code == Some("unauthorized") {
            return Err(CmdError::new(
                "unauthorized",
                "这台电脑的 herdr-pocket 登录已失效：在终端运行 herdr-pocket up 重新登录，或在下面手动连接",
            ));
        }
        return Err(CmdError::new(
            code.unwrap_or("internal"),
            msg.map(str::to_string)
                .unwrap_or_else(|| format!("中转服务返回 HTTP {status}")),
        ));
    }
    let field = |k: &str| {
        body.get(k)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    let out = LocalPairCode {
        code: field("code"),
        link: field("link"),
        expires_at: body.get("expiresAt").and_then(|v| v.as_i64()).unwrap_or(0),
        server,
    };
    if out.code.is_empty() {
        return Err(CmdError::new("internal", "中转服务没有返回配对码"));
    }
    logging::info(
        "pair.local",
        "viewer pair code made with the local login",
        json!({ "server": net::origin(&out.server) }),
    );
    Ok(out)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RelayHttpRequest {
    server: String,
    path: String,
    method: Option<String>,
    token: Option<String>,
    body: Option<String>,
    timeout_ms: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RelayHttpResponse {
    status: u16,
    body_text: String,
}

const RELAY_HTTP_MIN_TIMEOUT_MS: u64 = 1_000;
const RELAY_HTTP_DEFAULT_TIMEOUT_MS: u64 = 12_000;
const RELAY_HTTP_MAX_TIMEOUT_MS: u64 = 60_000;
const RELAY_HTTP_MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;

pub(crate) fn validate_relay_http_target(server: &str, path: &str) -> Result<String, CmdError> {
    let base = net::safe_server(server);
    let parsed_base = url::Url::parse(&base).map_err(|_| {
        CmdError::new("bad_request", "无效的服务器地址")
    })?;
    match parsed_base.scheme() {
        "http" | "https" if parsed_base.has_host() => {}
        _ => return Err(CmdError::new("bad_request", "仅支持 http:// 或 https:// 服务器地址")),
    }
    let clean_path = path.trim();
    if !(clean_path.starts_with("/v1/") || clean_path.starts_with("/p/"))
        || clean_path.starts_with("//")
        || clean_path.contains('\r')
        || clean_path.contains('\n')
    {
        return Err(CmdError::new("bad_request", "不支持的中转接口路径"));
    }
    let path_without_query = clean_path.split('?').next().unwrap_or(clean_path);
    if path_without_query.contains('@') || path_without_query.contains("..") {
        return Err(CmdError::new("bad_request", "中转接口路径包含非法字符"));
    }
    Ok(format!("{base}{clean_path}"))
}

/// Native HTTP relay fallback using OS TLS/HTTP (`reqwest`), bypassing macOS WKWebView ATS
/// restrictions on plain `http://` self-hosted relays without ever logging bearer tokens.
#[tauri::command]
async fn relay_http_request(req: RelayHttpRequest) -> Result<RelayHttpResponse, CmdError> {
    let url = validate_relay_http_target(&req.server, &req.path)?;
    let method_str = req.method.as_deref().unwrap_or("GET").trim().to_ascii_uppercase();
    let method = match method_str.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        _ => return Err(CmdError::new("bad_request", "不支持的 HTTP 方法")),
    };
    let timeout_ms = req
        .timeout_ms
        .unwrap_or(RELAY_HTTP_DEFAULT_TIMEOUT_MS)
        .clamp(RELAY_HTTP_MIN_TIMEOUT_MS, RELAY_HTTP_MAX_TIMEOUT_MS);
    let mut builder = net::client()
        .request(method, &url)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .timeout(Duration::from_millis(timeout_ms));
    if let Some(token) = req.token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        builder = builder.bearer_auth(token);
    }
    if let Some(body) = req.body {
        builder = builder.body(body);
    }
    let res = builder.send().await.map_err(|e| {
        logging::warn(
            "relay.http",
            "native relay HTTP fallback failed",
            json!({
                "server": net::origin(&req.server),
                "method": method_str,
                "timeout": e.is_timeout(),
            }),
        );
        CmdError::new("offline", offline_message(&req.server))
    })?;
    let status = res.status().as_u16();
    let bytes = res.bytes().await.map_err(|_| {
        CmdError::new("offline", offline_message(&req.server))
    })?;
    if bytes.len() > RELAY_HTTP_MAX_RESPONSE_BYTES {
        return Err(CmdError::new("internal", "中转服务响应体积超出限制"));
    }
    let body_text = String::from_utf8_lossy(&bytes).into_owned();
    Ok(RelayHttpResponse { status, body_text })
}

fn on_setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();
    let cfg_file = config::load_at_startup();
    let cfg = config::native();
    match app.path().app_log_dir() {
        Ok(dir) => logging::init(dir, cfg.log_keep_days),
        Err(e) => eprintln!("[log] no log folder: {e}"),
    }
    let pkg = app.package_info();
    // Capture any cold-start `herdrpocket://` / `herdr://` deep-link arguments (Windows/Linux/CLI launch)
    // into the bounded process-wide queue so the frontend drains them once mounted.
    let cold_open_urls = commands::enqueue_pending_open_urls(std::env::args().skip(1));
    logging::info(
        "app",
        "app started",
        json!({
            "version": pkg.version.to_string(),
            "build": if cfg!(debug_assertions) { "debug" } else { "release" },
            "os": diagnostics::os_version(),
            "arch": std::env::consts::ARCH,
            "pid": std::process::id(),
            "coldDeepLinkCount": cold_open_urls.len(),
            "config": { "exists": cfg_file.exists, "error": cfg_file.error, "logLevel": cfg.log_level.as_str(), "upload": cfg.log_upload },
        }),
    );
    relaylog::start(handle.clone());
    updater::spawn_startup_prune(pkg.version.to_string());
    // Offload disk/TCC startup probes from the AppKit main thread so `applicationDidFinishLaunching`
    // checks in with LaunchServices immediately even after an app bundle update.
    let boot_handle = handle.clone();
    let _ = std::thread::Builder::new()
        .name("pocket-boot-diag".into())
        .spawn(move || {
            let _ = qos::set_current_thread_qos(qos::QosClass::Utility);
            diagnostics::log_startup_profile(&boot_handle);
            diagnostics::report_previous_crash_if_any(&boot_handle);
            perms::log_states("startup");
        });
    resources::start_telemetry(handle.clone());
    freeze_watchdog::start(handle.clone());
    energy::start_os_monitors(&handle);
    config::start_watch(handle.clone());
    portal_bridge::start(&handle);
    voice::init(&handle);
    browser_ai::init(&handle);
    notifications::init(&handle);
    mainwin::init(&handle);
    #[cfg(all(target_os = "macos", not(debug_assertions)))]
    if let Some(main_w) = app.get_webview_window("main") {
        // `devtools` Cargo feature is enabled so browser child panels can open Web Inspector
        // in release builds; keep the main app window non-inspectable in release.
        let _ = main_w.with_webview(|platform| {
            use objc2::runtime::AnyObject;
            use objc2_foundation::{NSNumber, NSString};
            let wk = unsafe { &*(platform.inner() as *const objc2_web_kit::WKWebView) };
            let prefs = unsafe { wk.configuration().preferences() };
            let key = NSString::from_str("developerExtrasEnabled");
            let val = NSNumber::new_bool(false);
            let _: () = unsafe {
                objc2::msg_send![&*prefs, setValue: val.as_ref() as &AnyObject, forKey: &*key]
            };
        });
    }
    resources::refresh_macos_webview_pids(&handle);
    local_term::warmup(&handle);
    Ok(())
}

static FORCE_EXIT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Marks the process as undergoing an explicit update/relaunch shutdown so close-to-tray
/// interception can never keep the old process alive during an app bundle swap.
pub fn mark_force_exit() {
    FORCE_EXIT.store(true, std::sync::atomic::Ordering::SeqCst);
}

pub fn is_force_exit() -> bool {
    FORCE_EXIT.load(std::sync::atomic::Ordering::SeqCst)
}

pub fn reset_force_exit_for_test() {
    FORCE_EXIT.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// Pure decision helper: `CloseRequested` only hides to tray when `close_to_tray` is enabled
/// AND the process is not in an update/relaunch force-exit transition.
pub fn should_prevent_close(close_to_tray: bool, force_exit: bool) -> bool {
    close_to_tray && !force_exit
}

fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() != "main" {
        return;
    }
    match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            if should_prevent_close(mainwin::close_to_tray(), is_force_exit()) {
                api.prevent_close();
                mainwin::hide_to_tray(window.app_handle());
            } else {
                // Closing the window quits, also while the hidden dictation HUD window exists
                // (otherwise "main" is not the last window and the app would linger unseen).
                window.app_handle().exit(0);
            }
        }
        tauri::WindowEvent::Moved(_) => {
            mainwin::record_window_geometry_change(window.app_handle());
        }
        tauri::WindowEvent::Focused(focused) => {
            mainwin::focus_changed(window.app_handle(), *focused);
            mainwin::visibility_changed(window.app_handle());
            if *focused {
                mainwin::sync_traffic_light_metrics_force(window.app_handle());
                mainwin::wake(window.app_handle(), "focus");
            }
        }
        tauri::WindowEvent::Resized(_) => {
            mainwin::record_window_geometry_change(window.app_handle());
            mainwin::sync_traffic_light_metrics(window.app_handle());
            mainwin::visibility_changed(window.app_handle());
        }
        _ => {}
    }
}

pub(crate) fn prepare_relaunch(handle: &tauri::AppHandle) {
    logging::info("app", "app relaunch requested", json!({ "via": "permission" }));
    mainwin::flush_window_state(handle);
    perm_companion::close(handle);
    portal_bridge::shutdown();
    local_term::shutdown();
    commands::close_voice_preview_dsp_sync();
    voice_ai::shutdown();
    voice::shutdown(handle);
    cef_host::on_exit(handle);
    browser::on_exit(handle);
    local_media::cleanup_staged_files();
    logging::flush(Duration::from_millis(300));
}

/// Everything the app does on its way out, once, whichever quit path runs first. Bounded so
/// quitting never hangs: normal quit uploads up to 1.5 s and flushes 1 s; update-initiated quit
/// skips remote log upload wait and flushes local disk logs within 300 ms so the updater helper
/// can swap and relaunch cleanly.
pub(crate) fn on_quit(handle: &tauri::AppHandle, via: &str) {
    static DONE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    if DONE.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return;
    }
    logging::info("app", "app quitting", json!({ "via": via }));
    mainwin::flush_window_state(handle);
    perm_companion::close(handle);
    portal_bridge::shutdown();
    local_term::shutdown();
    commands::close_voice_preview_dsp_sync();
    voice_ai::shutdown();
    voice::shutdown(handle);
    cef_host::on_exit(handle);
    browser::on_exit(handle);
    freeze_watchdog::shutdown();
    local_media::cleanup_staged_files();
    if via == "update" { logging::flush(Duration::from_millis(300)); } else {
        relaylog::upload_blocking(handle, Duration::from_millis(1500));
        logging::flush(Duration::from_secs(1));
    }
}

fn webview_permission_response(
    label: &str,
    kind: tauri::webview::PermissionKind,
) -> tauri::webview::PermissionResponse {
    if label == "main" && matches!(kind, tauri::webview::PermissionKind::Microphone) {
        tauri::webview::PermissionResponse::Allow
    } else {
        tauri::webview::PermissionResponse::Default
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Cap Tokio worker threads (2..=4 with Apple Silicon Utility QoS) BEFORE Tauri creates
    // its default runtime (which otherwise spawns one worker per logical core, e.g. 14 on M4 Pro).
    static BOUNDED_TOKIO_RT: std::sync::OnceLock<tokio::runtime::Runtime> =
        std::sync::OnceLock::new();
    if let Ok(rt) = energy::build_bounded_tokio_runtime() {
        let rt_ref = BOUNDED_TOKIO_RT.get_or_init(|| rt);
        tauri::async_runtime::set(rt_ref.handle().clone());
    }
    let context = tauri::generate_context!();
    let version = context.package_info().version.to_string();
    let local_host_id = local_host_device_id();
    let builder = tauri::Builder::default().on_permission_request(|webview, kind| {
        webview_permission_response(webview.label(), kind)
    });
    // macOS only: Windows and Linux windows have no menu bar.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(mainwin::app_menu);
    let builder = builder.register_asynchronous_uri_scheme_protocol(
        "pocket-local",
        |ctx, req, responder| {
            let uri_str = req.uri().to_string();
            let label = ctx.webview_label();
            let parsed_uri = tauri::Url::parse(&uri_str).ok();
            let is_cap = parsed_uri
                .as_ref()
                .map(|u| u.path().starts_with("/cap/"))
                .unwrap_or(false);
            let is_mem_term_img = parsed_uri
                .as_ref()
                .map(|u| u.path().starts_with("/term-img/") || u.host_str() == Some("term-img"))
                .unwrap_or(false);
            let allowed = label == "main" || (is_cap && label.starts_with("browser-"));
            if !allowed {
                let res = tauri::http::Response::builder()
                    .status(403)
                    .body(Vec::new())
                    .unwrap();
                responder.respond(res);
                return;
            }
            let range_hdr = req
                .headers()
                .get("range")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);
            let is_head = req.method() == tauri::http::Method::HEAD;
            if is_mem_term_img {
                responder.respond(serve_pocket_local_for_method(
                    &uri_str,
                    range_hdr.as_deref(),
                    is_head,
                ));
                return;
            }
            tauri::async_runtime::spawn_blocking(move || {
                let res = serve_pocket_local_for_method(&uri_str, range_hdr.as_deref(), is_head);
                responder.respond(res);
            });
        },
    );
    let app = builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(voice::hotkey::plugin())
        .plugin(webdiag::plugin(&version, local_host_id.as_deref()))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(on_setup)
        .on_window_event(on_window_event)
        .invoke_handler(tauri::generate_handler![
            load_auth,
            save_auth,
            clear_auth,
            hostd_status,
            upgrade_local_hostd,
            hostd_local_pair_code,
            relay_http_request,
            local_host_device_id,
            commands::local_direct_bootstrap,
            commands::take_pending_open_urls,
            runtime_arch,
            commands::log_write, commands::log_info, commands::log_open_folder,
            commands::log_export_diagnostics, commands::log_upload_now,
            freeze_watchdog::webview_heartbeat,
            commands::config_load,
            commands::config_set,
            commands::config_reveal,
            commands::config_open,
            commands::permissions_status,
            commands::permission_request,
            commands::permission_open_settings,
            commands::permission_reveal_app_bundle,
            commands::permission_drag_app_bundle,
            commands::reset_mac_permission,
            commands::relaunch_app,
            commands::resource_usage,
            energy::get_power_state,
            commands::clear_caches,
            commands::update_env,
            commands::update_fetch_sums,
            commands::update_source_cache_read,
            commands::update_source_cache_write,
            voice::voice_status,
            voice::voice_check_hotkey,
            voice::voice_reload,
            voice::voice_set_recording_hotkey,
            commands::voice_call_mic_start,
            commands::voice_call_mic_stop,
            commands::voice_call_mic_set_muted,
            commands::voice_call_dsp_open,
            commands::voice_call_dsp_process,
            commands::voice_call_dsp_close,
            commands::voice_hud_sync,
            commands::voice_hud_hide,
            commands::window_start_dragging,
            commands::window_toggle_maximize,
            commands::voice_ai_state,
            commands::voice_ai_set_config,
            commands::voice_ai_download,
            commands::voice_ai_cancel_download,
            commands::voice_ai_benchmark,
            commands::voice_ai_start_enroll,
            commands::voice_ai_finish_enroll,
            commands::voice_ai_cancel_enroll,
            commands::voice_ai_clear_voiceprint,
            commands::voice_ai_export_voiceprint,
            commands::voice_ai_import_voiceprint,
            commands::voice_ai_enroll_from_pcm,
            commands::voice_ai_start_test,
            commands::voice_ai_stop_test,
            commands::voice_ai_preview_process,
            commands::voice_ai_preview_live_open,
            commands::voice_ai_preview_live_process,
            commands::voice_ai_preview_live_close,
            browser::browser_open,
            browser::browser_set_bounds,
            browser::browser_navigate,
            browser::browser_set_visible,
            browser::browser_close,
            browser::browser_list,
            browser::browser_clear_data,
            browser::browser_store_kind,
            browser::browser_snapshot,
            browser::browser_capture_screenshot,
            browser::browser_eval,
            browser::browser_grab_set_mode,
            browser::browser_pins_sync,
            browser::browser_set_zoom,
            browser::browser_find,
            browser::browser_set_color_scheme,
            browser::browser_open_devtools,
            browser::browser_display_refresh_rate,
            browser_ai::browser_ai_state,
            browser_ai::browser_sync_spaces,
            browser_ai::browser_ai_control,
            cef_host::cef_engine_status,
            cef_host::cef_engine_start,
            cef_host::cef_engine_stop,
            cef_host::cef_engine_install,
            cef_host::cef_engine_cancel_install,
            cef_host::cef_engine_uninstall,
            cef_host::cef_tab_list,
            cef_host::cef_tab_create,
            cef_host::cef_tab_navigate,
            cef_host::cef_tab_resize,
            cef_host::cef_tab_input,
            cef_host::cef_tab_popout,
            cef_host::cef_tab_close,
            cef_host::cef_tab_frame_png,
            cef_host::cef_tab_ui,
            cef_host::cef_tab_ui_resolve,
            cef_host::cef_tab_devtools,
            cef_host::cef_tab_eval,
            cef_host::cef_tab_set_zoom,
            cef_host::cef_surface_attach,
            cef_host::cef_surface_set_bounds,
            cef_host::cef_surface_set_visible,
            cef_host::cef_surface_detach,
            cef_host::cef_cookies_import,
            cookies::cookie_sources,
            cookies::cookie_domains,
            cookies::cookie_import,
            cookies::cookie_import_file,
            cookies::cookie_inject_cdp,
            cookies::cookie_source_fingerprint,
            cookies::cookie_auto_sync,
            local_term::local_term_create_shell,
            local_term::local_term_set_warm_hint,
            local_term::local_term_attach,
            local_term::local_term_input,
            local_term::local_term_auto_input,
            local_term::local_term_focus,
            local_term::local_term_resize,
            local_term::local_term_detach,
            local_term::local_term_kill,
            local_term::local_term_keys,
            local_term::local_term_interrupt,
            local_term::local_term_sanitize_shell_termios,
            local_term::local_herdr_doc_get,
            local_term::local_herdr_doc_set,
            local_term::local_term_read_image,
            local_term::local_term_stat_image,
            drag_paths::read_os_drag_paths,
            clipboard_linux::read_clipboard_attachments,
            plain_clipboard::write_plain_clipboard,
            local_models::local_agent_models,
            local_models::local_set_omp_role_model,
            local_session_events::local_session_events_page,
            fonts::terminal_list_fonts,
            fonts::terminal_font_faces,
            fonts::terminal_font_bytes,
            commands::pick_folder,
            commands::pick_file,
            commands::pick_files,
            commands::stage_local_attachment,
            commands::local_list_files,
            commands::local_read_file,
            commands::local_write_file,
            commands::local_search_files,
            commands::local_search_content,
            commands::register_local_preview_token,
            commands::register_mem_html_preview,
            commands::register_local_media_url,
            commands::local_media_stage_endpoint,
            commands::hrp_cli_status,
            commands::hrp_skill_action,
            commands::local_reveal_in_folder,
            commands::local_open_file,
            commands::local_agent_btw,
            commands::query_os_modifiers,
            commands::query_traffic_light_metrics,
            commands::open_direct_tunnel, direct_net::probe_physical_stun, direct_udp::open_p2p_udp_tunnel,
            updater::update_fetch_github_latest,
            updater::update_download_and_stage,
            updater::update_cancel_download,
            updater::update_restart_and_apply,
            workspace_state::workspace_state_load,
            workspace_state::workspace_state_save,
            portal_bridge::local_portal_capture_frame,
            notifications::notification_sound_catalog, notifications::notification_play_sound,
            notifications::notification_permission_status, notifications::notification_open_settings,
            notifications::notification_send_native,
            tea_keys::tea_keys_read, tea_keys::tea_keys_write, tea_keys::tea_keys_remove,
        ])
        .build(context)
        .expect("error while building Herdr Pocket desktop application");
    app.run(|handle, event| match event {
        tauri::RunEvent::ExitRequested { .. } => on_quit(handle, "exit requested"),
        // macOS's terminate: path (Cmd+Q, Dock > Quit, logout, another app asking it to quit)
        // skips ExitRequested and only ends here.
        tauri::RunEvent::Exit => on_quit(handle, "exit"),
        // macOS: the Dock icon brings back a window closed to the tray.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows: false,
            ..
        } => mainwin::show_main(handle, "dock"),
        // macOS / iOS custom URL scheme open (`herdrpocket://...`, `herdr://...`).
        // Single source of truth: enqueue into the bounded Rust queue ONLY, bring the main window
        // to front, and ask the frontend to atomically drain via `take_pending_open_urls` (no
        // double-delivery, no single-string overwrite on multi-URL opens, and zero replay on reload).
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        tauri::RunEvent::Opened { urls } => {
            let accepted =
                commands::enqueue_pending_open_urls(urls.iter().map(|u| u.as_str()));
            if !accepted.is_empty() {
                logging::info(
                    "app.deeplink",
                    "deep-link URLs received via OS Opened event",
                    json!({ "count": accepted.len() }),
                );
                mainwin::show_main(handle, "open-url");
                if let Some(main_win) = handle.get_webview_window("main") {
                    let _ = main_win.eval("window.__POCKET_DRAIN_OPEN_URLS__?.()");
                }
            }
        }
        _ => {}
    });
}

pub use commands::{
    issue_local_preview_url, issue_mem_html_preview_url, local_list_files_sync,
    local_search_content_sync, local_search_files_sync, mem_html_preview_stats,
    read_local_file_sync, resolve_safe_local_file, resolve_safe_local_reveal_target,
    stage_local_attachment_to_dir, trim_mem_html_previews, LocalDirEntry, LocalFileListEntry,
    LocalFileListResult, LocalFileSlice, LocalSearchContentHit, LocalSearchFileHit,
    LocalSearchResult, ResolvedLocalFile, MEM_HTML_PRESSURE_MAX_BYTES, MEM_HTML_TOTAL_MAX_BYTES,
};
#[cfg(target_os = "macos")]
pub use config::MacosConfigWatcher;
pub use config::write_atomic as write_config_atomic;
pub use drag_paths::DraggedOsItem;

pub(crate) const MAX_UNRANGED_LOCAL_GET_BYTES: u64 = 128 * 1024 * 1024;
pub const MAX_LOCAL_RANGE_CHUNK: u64 = 2 * 1024 * 1024;

pub fn parse_byte_range_clamped(header: &str, total: u64) -> Option<Result<(u64, u64), ()>> {
    parse_byte_range(header, total)
}

pub(crate) fn parse_byte_range(header: &str, total: u64) -> Option<Result<(u64, u64), ()>> {
    let (unit, spec) = header.trim().split_once('=')?;
    if !unit.trim().eq_ignore_ascii_case("bytes") {
        return None;
    }
    let spec = spec.trim();
    if spec.contains(',') || total == 0 {
        return Some(Err(()));
    }
    let (start_s, end_s) = spec.split_once('-')?;
    let start_s = start_s.trim();
    let end_s = end_s.trim();
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return Some(Err(()));
        }
        let clamped_suffix = suffix.min(MAX_LOCAL_RANGE_CHUNK);
        let start = total.saturating_sub(clamped_suffix);
        return Some(Ok((start, total - 1)));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total {
        return Some(Err(()));
    }
    let max_end = start.saturating_add(MAX_LOCAL_RANGE_CHUNK - 1).min(total - 1);
    let end = if end_s.is_empty() {
        max_end
    } else {
        let parsed: u64 = end_s.parse().ok()?;
        if parsed < start {
            return Some(Err(()));
        }
        // Bound explicit wide ranges (e.g. `bytes=0-524288000` on 500MB videos) to MAX_LOCAL_RANGE_CHUNK
        // while returning exact small probes like `bytes=0-1` unmodified.
        parsed.min(max_end)
    };
    Some(Ok((start, end)))
}

#[cfg(test)]
fn serve_pocket_local(uri_str: &str, range_hdr: Option<&str>) -> tauri::http::Response<Vec<u8>> {
    serve_pocket_local_for_method(uri_str, range_hdr, false)
}

const LOCAL_THUMB_MIN_PX: u32 = 64;
const LOCAL_THUMB_MAX_PX: u32 = 1024;
const LOCAL_THUMB_PASSTHROUGH_BYTES: u64 = 48 * 1024;
const LOCAL_THUMB_SOURCE_MAX_BYTES: u64 = 256 * 1024 * 1024;
const LOCAL_THUMB_CACHE_MAX_ENTRIES: usize = 256;
const LOCAL_THUMB_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;
const LOCAL_THUMB_CONCURRENCY: usize = 4;

struct LocalThumbCache {
    order: std::collections::VecDeque<String>,
    entries: std::collections::HashMap<String, std::sync::Arc<Vec<u8>>>,
    total_bytes: usize,
}

impl LocalThumbCache {
    fn new() -> Self {
        Self {
            order: std::collections::VecDeque::new(),
            entries: std::collections::HashMap::new(),
            total_bytes: 0,
        }
    }

    fn get(&mut self, key: &str) -> Option<std::sync::Arc<Vec<u8>>> {
        let hit = self.entries.get(key).cloned()?;
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_string());
        Some(hit)
    }

    fn insert(&mut self, key: String, bytes: std::sync::Arc<Vec<u8>>) {
        let len = bytes.len();
        if len == 0 || len > LOCAL_THUMB_CACHE_MAX_BYTES {
            return;
        }
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
            self.order.retain(|k| k != &key);
        }
        while self.entries.len() >= LOCAL_THUMB_CACHE_MAX_ENTRIES
            || (!self.entries.is_empty() && self.total_bytes + len > LOCAL_THUMB_CACHE_MAX_BYTES)
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(evicted) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.len());
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, bytes);
        self.total_bytes += len;
    }
}

type LocalThumbInflightCell =
    std::sync::Arc<(Mutex<Option<Option<std::sync::Arc<Vec<u8>>>>>, std::sync::Condvar)>;

static LOCAL_THUMB_CACHE: std::sync::OnceLock<Mutex<LocalThumbCache>> = std::sync::OnceLock::new();
static LOCAL_THUMB_INFLIGHT: std::sync::OnceLock<
    Mutex<std::collections::HashMap<String, LocalThumbInflightCell>>,
> = std::sync::OnceLock::new();
static LOCAL_THUMB_SLOTS: std::sync::OnceLock<(Mutex<usize>, std::sync::Condvar)> =
    std::sync::OnceLock::new();
static LOCAL_THUMB_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

fn is_raster_thumb_ext(ext: &str) -> bool {
    matches!(
        ext,
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" | "avif" | "heic" | "heif" | "tif" | "tiff"
    )
}

fn acquire_local_thumb_slot() {
    let pair = LOCAL_THUMB_SLOTS.get_or_init(|| (Mutex::new(0usize), std::sync::Condvar::new()));
    let mut active = pair.0.lock().unwrap_or_else(|e| e.into_inner());
    while *active >= LOCAL_THUMB_CONCURRENCY {
        active = pair.1.wait(active).unwrap_or_else(|e| e.into_inner());
    }
    *active += 1;
}

fn release_local_thumb_slot() {
    if let Some(pair) = LOCAL_THUMB_SLOTS.get() {
        let mut active = pair.0.lock().unwrap_or_else(|e| e.into_inner());
        *active = active.saturating_sub(1);
        pair.1.notify_one();
    }
}

struct LocalThumbSlotGuard;
impl Drop for LocalThumbSlotGuard {
    fn drop(&mut self) {
        release_local_thumb_slot();
    }
}

struct LocalThumbFlightGuard {
    key: String,
    cell: LocalThumbInflightCell,
    done: bool,
}

impl LocalThumbFlightGuard {
    fn finish(mut self, value: Option<std::sync::Arc<Vec<u8>>>) {
        self.done = true;
        if let Some(map) = LOCAL_THUMB_INFLIGHT.get() {
            if let Ok(mut g) = map.lock() {
                g.remove(&self.key);
            }
        }
        if let Ok(mut slot) = self.cell.0.lock() {
            *slot = Some(value);
            self.cell.1.notify_all();
        }
    }
}

impl Drop for LocalThumbFlightGuard {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        if let Some(map) = LOCAL_THUMB_INFLIGHT.get() {
            if let Ok(mut g) = map.lock() {
                g.remove(&self.key);
            }
        }
        if let Ok(mut slot) = self.cell.0.lock() {
            if slot.is_none() {
                *slot = Some(None);
                self.cell.1.notify_all();
            }
        }
    }
}

fn encode_local_jpeg_thumb(canon: &Path, orig_size: u64, max_px: u32) -> Option<Vec<u8>> {
    let seq = LOCAL_THUMB_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp_out = std::env::temp_dir().join(format!(
        "hp-local-thumb-{}-{}.jpg",
        std::process::id(),
        seq
    ));

    let try_read_and_cleanup = |out_path: &Path| -> Option<Vec<u8>> {
        let bytes = fs::read(out_path).ok();
        let _ = fs::remove_file(out_path);
        bytes.filter(|b| !b.is_empty() && (b.len() as u64) < orig_size)
    };

    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/sips")
            .args([
                "-Z",
                &max_px.to_string(),
                "-s",
                "format",
                "jpeg",
                "-s",
                "formatOptions",
                "78",
            ])
            .arg(canon)
            .arg("--out")
            .arg(&tmp_out)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        if status.is_ok_and(|s| s.success()) {
            if let Some(bytes) = try_read_and_cleanup(&tmp_out) {
                return Some(bytes);
            }
        } else {
            let _ = fs::remove_file(&tmp_out);
        }
    }

    let scale_filter = format!(
        "scale='min(iw,{max_px})':'min(ih,{max_px})':force_original_aspect_ratio=decrease"
    );
    let ff_status = std::process::Command::new("ffmpeg")
        .args(["-y", "-v", "error", "-i"])
        .arg(canon)
        .args(["-vf", &scale_filter, "-frames:v", "1", "-q:v", "5"])
        .arg(&tmp_out)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    if ff_status.is_ok_and(|s| s.success()) {
        return try_read_and_cleanup(&tmp_out);
    }
    let _ = fs::remove_file(&tmp_out);
    None
}

fn get_or_generate_local_thumb(
    canon: &Path,
    size: u64,
    mtime: i64,
    max_px: u32,
) -> Option<std::sync::Arc<Vec<u8>>> {
    let key = format!("{}:{}:{}:{}", canon.to_string_lossy(), size, mtime, max_px);
    {
        let cache = LOCAL_THUMB_CACHE.get_or_init(|| Mutex::new(LocalThumbCache::new()));
        if let Ok(mut g) = cache.lock() {
            if let Some(hit) = g.get(&key) {
                return Some(hit);
            }
        }
    }

    enum Role {
        Leader(LocalThumbFlightGuard),
        Follower(LocalThumbInflightCell),
    }
    let role = {
        let map = LOCAL_THUMB_INFLIGHT
            .get_or_init(|| Mutex::new(std::collections::HashMap::new()));
        let mut g = map.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = g.get(&key) {
            Role::Follower(std::sync::Arc::clone(existing))
        } else {
            let cell = std::sync::Arc::new((Mutex::new(None), std::sync::Condvar::new()));
            g.insert(key.clone(), std::sync::Arc::clone(&cell));
            Role::Leader(LocalThumbFlightGuard {
                key: key.clone(),
                cell,
                done: false,
            })
        }
    };

    match role {
        Role::Follower(cell) => {
            let mut guard = cell.0.lock().unwrap_or_else(|e| e.into_inner());
            while guard.is_none() {
                guard = cell.1.wait(guard).unwrap_or_else(|e| e.into_inner());
            }
            guard.clone().flatten()
        }
        Role::Leader(flight_guard) => {
            acquire_local_thumb_slot();
            let _slot_guard = LocalThumbSlotGuard;
            let encoded = encode_local_jpeg_thumb(canon, size, max_px).map(std::sync::Arc::new);
            if let Some(ref arc) = encoded {
                let cache = LOCAL_THUMB_CACHE.get_or_init(|| Mutex::new(LocalThumbCache::new()));
                if let Ok(mut g) = cache.lock() {
                    g.insert(key.clone(), std::sync::Arc::clone(arc));
                }
            }
            flight_guard.finish(encoded.clone());
            encoded
        }
    }
}

pub fn serve_pocket_local_for_method(
    uri_str: &str,
    range_hdr: Option<&str>,
    is_head: bool,
) -> tauri::http::Response<Vec<u8>> {
    use std::io::{Read, Seek, SeekFrom};

    let empty_err = |status: u16| {
        tauri::http::Response::builder()
            .status(status)
            .header("cache-control", "no-store")
            .header("access-control-allow-origin", "*")
            .body(Vec::new())
            .unwrap()
    };

    let parsed = tauri::Url::parse(uri_str)
        .or_else(|_| tauri::Url::parse(&format!("pocket-local://localhost{uri_str}")));
    let Ok(url) = parsed else {
        return empty_err(400);
    };

    let term_img_id: Option<Option<u64>> = if url.host_str() == Some("term-img") {
        let trimmed = url.path().trim_matches('/');
        let raw = trimmed.strip_prefix("term-img/").unwrap_or(trimmed);
        Some((!raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()))
            .then(|| raw.parse::<u64>().ok())
            .flatten())
    } else if let Some(rest) = url.path().strip_prefix("/term-img/") {
        let raw = rest.trim_matches('/');
        Some((!raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()))
            .then(|| raw.parse::<u64>().ok())
            .flatten())
    } else {
        None
    };

    if let Some(id_opt) = term_img_id {
        let Some(id) = id_opt else {
            return empty_err(404);
        };
        let Some((mime, bytes)) = local_term::get_mem_image(id) else {
            return empty_err(404);
        };
        return tauri::http::Response::builder()
            .status(200)
            .header("content-type", mime)
            .header("content-length", bytes.len().to_string())
            .header("cache-control", "public, max-age=3600, immutable")
            .body(if is_head { Vec::new() } else { (*bytes).clone() })
            .unwrap();
    }

    if let Some(rest) = url.path().strip_prefix("/cap/") {
        let (token, rel) = match rest.split_once('/') {
            Some((t, r)) => (t, r),
            None => (rest, ""),
        };
        if token.starts_with("mem-") {
            let Some(bytes) = commands::get_mem_html_preview(token, rel) else {
                return empty_err(404);
            };
            let len = bytes.len();
            return tauri::http::Response::builder()
                .status(200)
                .header("content-type", "text/html; charset=utf-8")
                .header("content-length", len.to_string())
                .header("cache-control", "no-store")
                .header("access-control-allow-origin", "*")
                .body(if is_head { Vec::new() } else { (*bytes).clone() })
                .unwrap();
        }
    }

    let mut thumb_max_px: Option<u32> = None;
    let resolved = if let Some(rest) = url.path().strip_prefix("/cap/") {
        let (token, rel) = match rest.split_once('/') {
            Some((t, r)) => (t, r),
            None => (rest, ""),
        };
        match commands::resolve_cap_preview_file(token, rel) {
            Ok(r) => r,
            Err(status) => {
                if status == 403 || status == 404 {
                    log::warn!(
                        "pocket-local capability miss status={status} rel={rel}"
                    );
                }
                return empty_err(status);
            }
        }
    } else {
        let mut path_param: Option<String> = None;
        let mut cwd_param: Option<String> = None;
        for (k, v) in url.query_pairs() {
            if k == "path" {
                path_param = Some(v.into_owned());
            } else if k == "cwd" {
                cwd_param = Some(v.into_owned());
            } else if k == "thumb" {
                if let Ok(px) = v.parse::<u32>() {
                    thumb_max_px = Some(px.clamp(LOCAL_THUMB_MIN_PX, LOCAL_THUMB_MAX_PX));
                }
            }
        }
        let Some(ref raw_path) = path_param else {
            return empty_err(400);
        };

        match commands::resolve_safe_local_file(cwd_param.as_deref(), raw_path) {
            Ok(r) => r,
            Err(msg) => {
                let status = if msg.contains("密钥") || msg.contains("设置目录") {
                    403
                } else {
                    404
                };
                log::warn!(
                    "pocket-local resolve miss status={status} path={raw_path} reason={msg}"
                );
                return empty_err(status);
            }
        }
    };

    let mime = commands::local_stream_mime(&resolved.ext);
    let total = resolved.size;

    if let Some(max_px) = thumb_max_px {
        if !is_head
            && range_hdr.is_none()
            && is_raster_thumb_ext(&resolved.ext)
            && total > LOCAL_THUMB_PASSTHROUGH_BYTES
            && total <= LOCAL_THUMB_SOURCE_MAX_BYTES
        {
            if let Some(thumb) =
                get_or_generate_local_thumb(&resolved.canon, total, resolved.mtime, max_px)
            {
                return tauri::http::Response::builder()
                    .status(200)
                    .header("content-type", "image/jpeg")
                    .header("x-pocket-thumb", "1")
                    .header("content-length", thumb.len().to_string())
                    .header("cache-control", "private, max-age=300")
                    .header("access-control-allow-origin", "*")
                    .header(
                        "access-control-expose-headers",
                        "content-length, content-type, x-pocket-thumb",
                    )
                    .body((*thumb).clone())
                    .unwrap();
            }
        }
    }
    if is_head {
        if let Some(rh) = range_hdr {
            if let Some(range_res) = parse_byte_range(rh, total) {
                return match range_res {
                    Ok((start, end)) => tauri::http::Response::builder()
                        .status(206)
                        .header("content-type", mime)
                        .header("accept-ranges", "bytes")
                        .header("content-range", format!("bytes {start}-{end}/{total}"))
                        .header("content-length", (end - start + 1).to_string())
                        .header("cache-control", "private, max-age=60")
                        .header("access-control-allow-origin", "*")
                        .header(
                            "access-control-expose-headers",
                            "content-length, content-range, accept-ranges, content-type",
                        )
                        .body(Vec::new())
                        .unwrap(),
                    Err(()) => tauri::http::Response::builder()
                        .status(416)
                        .header("content-range", format!("bytes */{total}"))
                        .header("access-control-allow-origin", "*")
                        .body(Vec::new())
                        .unwrap(),
                };
            }
        }
        return tauri::http::Response::builder()
            .status(200)
            .header("content-type", mime)
            .header("accept-ranges", "bytes")
            .header("content-length", total.to_string())
            .header("cache-control", "private, max-age=60")
            .header("access-control-allow-origin", "*")
            .header(
                "access-control-expose-headers",
                "content-length, content-range, accept-ranges, content-type",
            )
            .body(Vec::new())
            .unwrap();
    }
    if let Some(rh) = range_hdr {
        if let Some(range_res) = parse_byte_range(rh, total) {
            match range_res {
                Ok((start, end)) => {
                    let mut file = match fs::File::open(&resolved.canon) {
                        Ok(f) => f,
                        Err(_) => return empty_err(404),
                    };
                    if file.seek(SeekFrom::Start(start)).is_err() {
                        return empty_err(500);
                    }
                    let want = end - start + 1;
                    let mut buf = Vec::with_capacity((want as usize).min(4 * 1024 * 1024));
                    if file.take(want).read_to_end(&mut buf).is_err() {
                        return empty_err(500);
                    }
                    return tauri::http::Response::builder()
                        .status(206)
                        .header("content-type", mime)
                        .header("accept-ranges", "bytes")
                        .header("content-range", format!("bytes {start}-{end}/{total}"))
                        .header("content-length", buf.len().to_string())
                        .header("cache-control", "private, max-age=60")
                        .header("access-control-allow-origin", "*")
                        .header(
                            "access-control-expose-headers",
                            "content-length, content-range, accept-ranges, content-type",
                        )
                        .body(buf)
                        .unwrap();
                }
                Err(()) => {
                    return tauri::http::Response::builder()
                        .status(416)
                        .header("content-range", format!("bytes */{total}"))
                        .header("access-control-allow-origin", "*")
                        .body(Vec::new())
                        .unwrap();
                }
            }
        }
    }

    if total == 0 {
        return tauri::http::Response::builder()
            .status(200)
            .header("content-type", mime)
            .header("accept-ranges", "bytes")
            .header("content-length", "0")
            .header("cache-control", "private, max-age=60")
            .header("access-control-allow-origin", "*")
            .header(
                "access-control-expose-headers",
                "content-length, content-range, accept-ranges, content-type",
            )
            .body(Vec::new())
            .unwrap();
    }

    // Cap unranged full-file reads so multi-GB local files without a `Range:` header
    // cannot OOM the desktop process, while PDF/Office documents up to 128 MB still
    // load intact as `200 OK` (larger files must use `Range:` / `206 Partial Content`).
    if total > MAX_UNRANGED_LOCAL_GET_BYTES {
        return tauri::http::Response::builder()
            .status(413)
            .header("accept-ranges", "bytes")
            .header("content-length", "0")
            .header("access-control-allow-origin", "*")
            .header(
                "access-control-expose-headers",
                "content-length, content-range, accept-ranges, content-type",
            )
            .body(Vec::new())
            .unwrap();
    }

    let Ok(bytes) = fs::read(&resolved.canon) else {
        return empty_err(404);
    };
    tauri::http::Response::builder()
        .status(200)
        .header("content-type", mime)
        .header("accept-ranges", "bytes")
        .header("content-length", bytes.len().to_string())
        .header("cache-control", "private, max-age=60")
        .header("access-control-allow-origin", "*")
        .header(
            "access-control-expose-headers",
            "content-length, content-range, accept-ranges, content-type",
        )
        .body(bytes)
        .unwrap()
}

#[cfg(test)]
mod tests {
    use super::{hostd_pipe_name, offline_message, parse_byte_range, CmdError};

    #[test]
    fn local_login_errors_show_no_secrets() {
        // A hostd.json server with a pair-link path, a pair code and a token in the query.
        let raw = "https://127.0.0.1:7499/p/ABCD-2345?token=s3cr3t-tok&pc=ABCD-2345&x=1";
        let server = crate::net::clean_base(&crate::net::normalize_server(raw));
        let e = CmdError::new("offline", offline_message(&server));
        assert!(
            e.message.starts_with("连不上 127.0.0.1:7499："),
            "{}",
            e.message
        );
        for leak in ["s3cr3t", "ABCD-2345", "/p/", "token", "?"] {
            assert!(!e.message.contains(leak), "{leak} in {}", e.message);
        }
        // Without a scheme the address still reduces to host[:port].
        let e = CmdError::new(
            "offline",
            offline_message(&crate::net::normalize_server(
                "pocket.example.com/p/x?token=y",
            )),
        );
        assert!(
            e.message.starts_with("连不上 pocket.example.com："),
            "{}",
            e.message
        );
        // A relay's own words are masked too.
        let e = CmdError::new("internal", "bad request: token=s3cr3t-tok");
        assert!(!e.message.contains("s3cr3t"), "{}", e.message);
    }

    #[test]
    fn pipe_name_matches_hostd() {
        // Reference values from apps/hostd/src/platform.ts `controlAddress` (Node's sha256).
        assert_eq!(
            hostd_pipe_name(r"C:\Users\Alice\AppData\Roaming\herdr-pocket"),
            r"\\.\pipe\herdr-pocket-hostd-ffa03030cd691aeb"
        );
        assert_eq!(
            hostd_pipe_name(r"D:\Pocket Home"),
            r"\\.\pipe\herdr-pocket-hostd-7b2f6d134de49fff"
        );
    }

    #[test]
    fn byte_range_parser_handles_open_suffix_and_invalid() {
        assert_eq!(parse_byte_range("bytes=0-99", 500), Some(Ok((0, 99))));
        assert_eq!(parse_byte_range("bytes=450-", 500), Some(Ok((450, 499))));
        assert_eq!(parse_byte_range("bytes=-64", 500), Some(Ok((436, 499))));
        assert_eq!(parse_byte_range("bytes=500-510", 500), Some(Err(())));
        assert_eq!(parse_byte_range("bytes=10-5", 500), Some(Err(())));
    }

    #[test]
    fn serve_pocket_local_serves_term_img_from_memory_cache() {
        let _guard = crate::local_term::MEM_IMAGE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4];
        let id = crate::local_term::insert_mem_image("image/png", png.clone()).unwrap();

        for uri in [
            format!("pocket-local://localhost/term-img/{id}"),
            format!("http://pocket-local.localhost/term-img/{id}"),
            format!("pocket-local://term-img/{id}"),
        ] {
            let resp = super::serve_pocket_local(&uri, None);
            assert_eq!(resp.status().as_u16(), 200, "uri={uri}");
            assert_eq!(
                resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
                Some("image/png")
            );
            assert_eq!(
                resp.headers().get("content-length").and_then(|v| v.to_str().ok()),
                Some("12")
            );
            assert_eq!(
                resp.headers().get("cache-control").and_then(|v| v.to_str().ok()),
                Some("public, max-age=3600, immutable")
            );
            assert_eq!(resp.body(), &png);
        }

        let miss = super::serve_pocket_local("pocket-local://localhost/term-img/99999999", None);
        assert_eq!(miss.status().as_u16(), 404);
        let bad = super::serve_pocket_local("pocket-local://localhost/term-img/not-an-id", None);
        assert_eq!(bad.status().as_u16(), 404);
    }

    #[test]
    fn serve_pocket_local_serves_capability_and_blocks_escape_or_private() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("herdr-pocket-cap-{nanos}"));
        let sub = dir.join("assets");
        std::fs::create_dir_all(&sub).unwrap();
        let html = dir.join("preview.html");
        let img = sub.join("shot.png");
        let env_file = dir.join(".env");
        let png = [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        std::fs::write(&html, b"<html><img src='./assets/shot.png'></html>").unwrap();
        std::fs::write(&img, png).unwrap();
        std::fs::write(&env_file, b"SECRET=1").unwrap();

        let cap_url = crate::commands::issue_local_preview_url(None, &html.to_string_lossy()).unwrap();
        assert!(cap_url.contains("/cap/"));
        let token = cap_url.split("/cap/").nth(1).unwrap().split('/').next().unwrap();

        let html_resp = super::serve_pocket_local(&cap_url, None);
        assert_eq!(html_resp.status().as_u16(), 200);
        assert_eq!(
            html_resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );

        let asset_uri = format!("pocket-local://localhost/cap/{token}/assets/shot.png");
        let img_resp = super::serve_pocket_local(&asset_uri, None);
        assert_eq!(img_resp.status().as_u16(), 200);
        assert_eq!(img_resp.body(), &png);
        assert_eq!(
            img_resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("image/png")
        );

        let norm_escape_uri = format!("pocket-local://localhost/cap/{token}/../etc/passwd");
        let norm_escape_status = super::serve_pocket_local(&norm_escape_uri, None).status().as_u16();
        assert!(norm_escape_status == 403 || norm_escape_status == 404);
        assert_eq!(crate::commands::resolve_cap_preview_file(token, "../etc/passwd").err(), Some(403));
        assert_eq!(crate::commands::resolve_cap_preview_file(token, "%2e%2e/etc/passwd").err(), Some(403));

        let env_uri = format!("pocket-local://localhost/cap/{token}/.env");
        assert_eq!(super::serve_pocket_local(&env_uri, None).status().as_u16(), 403);

        assert_eq!(
            super::serve_pocket_local("pocket-local://localhost/cap/deadbeef/index.html", None)
                .status()
                .as_u16(),
            404
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn serve_pocket_local_serves_mem_html_preview_and_blocks_mismatch() {
        let html = "<!doctype html><html><body><script>window.__ok=1</script></body></html>";
        let url = crate::commands::issue_mem_html_preview_url("架构关系图.html", html).unwrap();
        assert!(url.contains("/cap/mem-"));

        let resp = super::serve_pocket_local(&url, None);
        assert_eq!(resp.status().as_u16(), 200);
        assert_eq!(
            resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(resp.body(), html.as_bytes());

        let token = url.split("/cap/").nth(1).unwrap().split('/').next().unwrap();
        let bad = format!("pocket-local://localhost/cap/{token}/other.html");
        assert_eq!(super::serve_pocket_local(&bad, None).status().as_u16(), 404);
    }

    #[test]
    fn main_webview_microphone_permission_is_allowed_and_others_default() {
        use tauri::webview::{PermissionKind, PermissionResponse};
        assert!(matches!(
            super::webview_permission_response("main", PermissionKind::Microphone),
            PermissionResponse::Allow
        ));
        assert!(matches!(
            super::webview_permission_response("main", PermissionKind::Camera),
            PermissionResponse::Default
        ));
        assert!(matches!(
            super::webview_permission_response("browser-1", PermissionKind::Microphone),
            PermissionResponse::Default
        ));
    }

    #[test]
    fn validate_relay_http_target_allows_http_v1_and_blocks_ssrf_paths() {
        assert_eq!(
            super::validate_relay_http_target("http://198.51.100.19/", "/v1/pair/codes").unwrap(),
            "http://198.51.100.19/v1/pair/codes"
        );
        assert_eq!(
            super::validate_relay_http_target("https://pocket.example.com/relay/", "/v1/devices?limit=10").unwrap(),
            "https://pocket.example.com/relay/v1/devices?limit=10"
        );
        assert!(super::validate_relay_http_target("demo://local", "/v1/pair/codes").is_err());
        assert!(super::validate_relay_http_target("http://198.51.100.19", "/admin/secret").is_err());
        assert!(super::validate_relay_http_target("http://198.51.100.19", "//evil.example/v1/pair").is_err());
        assert!(super::validate_relay_http_target("http://198.51.100.19", "/v1/../etc/passwd").is_err());
        assert!(super::validate_relay_http_target("http://198.51.100.19", "/v1/pair\r\nX-Inject: 1").is_err());
    }

    #[test]
    fn build_local_hostd_upgrade_args_validates_strict_channel_and_semver() {
        assert_eq!(
            super::build_local_hostd_upgrade_args(None, None).unwrap(),
            vec!["update"]
        );
        assert_eq!(
            super::build_local_hostd_upgrade_args(Some("beta"), Some("v0.3.45-beta.2")).unwrap(),
            vec!["update", "--channel", "beta", "--version", "0.3.45-beta.2"]
        );
        assert_eq!(
            super::build_local_hostd_upgrade_args(Some("stable"), Some("0.3.45")).unwrap(),
            vec!["update", "--channel", "stable", "--version", "0.3.45"]
        );
        // Strict rejection of shell metacharacters, unknown channels, and traversal payloads
        assert!(super::build_local_hostd_upgrade_args(Some("nightly"), None).is_err());
        assert!(super::build_local_hostd_upgrade_args(Some("beta; rm -rf /"), None).is_err());
        assert!(super::build_local_hostd_upgrade_args(None, Some("0.3.45; id")).is_err());
        assert!(super::build_local_hostd_upgrade_args(None, Some("--from=evil")).is_err());
        assert!(super::build_local_hostd_upgrade_args(None, Some("0.3.45..1")).is_err());
        assert!(super::build_local_hostd_upgrade_args(None, Some("0.3.45\n--force")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn run_local_hostd_upgrade_handles_grandchild_fd_inheritance_timeout_lock_and_source_guard() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("herdr-pocket-local-upg-test-{nanos}"));
        std::fs::create_dir_all(&root).unwrap();

        // 1) Mock CLI that spawns a background grandchild keeping stdout/stderr FDs open:
        // must return immediately once parent exits instead of hanging on pipe EOF.
        let mock_ok = root.join("mock-hrp-ok");
        std::fs::write(
            &mock_ok,
            "#!/bin/sh\necho \"args:$*\"\n(sleep 5) &\nexit 0\n",
        )
        .unwrap();
        std::fs::set_permissions(&mock_ok, std::fs::Permissions::from_mode(0o755)).unwrap();

        let started = std::time::Instant::now();
        let args = vec![
            "update".to_string(),
            "--channel".to_string(),
            "beta".to_string(),
            "--version".to_string(),
            "0.3.45-beta.2".to_string(),
        ];
        let res = super::run_local_hostd_upgrade_with_bin(&mock_ok, &args, Duration::from_secs(3))
            .expect("grandchild FD inheritance must not block or fail");
        assert!(res.ok);
        assert_eq!(res.exit_code, Some(0));
        assert!(res.stdout.contains("args:update --channel beta --version 0.3.45-beta.2"));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "should exit immediately without waiting 5s for grandchild FD close (elapsed={:?})",
            started.elapsed()
        );

        // 2) Single-flight lock rejects concurrent invocation
        let mock_slow = root.join("mock-hrp-slow");
        std::fs::write(&mock_slow, "#!/bin/sh\nsleep 2\n").unwrap();
        std::fs::set_permissions(&mock_slow, std::fs::Permissions::from_mode(0o755)).unwrap();
        let slow_path = mock_slow.clone();
        let t = std::thread::spawn(move || {
            super::run_local_hostd_upgrade_with_bin(
                &slow_path,
                &["update".to_string()],
                Duration::from_millis(450),
            )
        });
        std::thread::sleep(Duration::from_millis(120));
        let concurrent = super::run_local_hostd_upgrade_with_bin(
            &mock_ok,
            &["update".to_string()],
            Duration::from_secs(1),
        );
        assert!(concurrent.is_err());
        assert!(concurrent.err().unwrap().contains("正在进行中"));
        // 3) Timeout cleanly kills hung upgrade process and releases lock
        let timed_out = t.join().unwrap();
        assert!(timed_out.is_err());
        assert!(timed_out.err().unwrap().contains("超时"));

        // 4) Unmanaged source checkout (.git ancestor) is strictly refused
        let repo_dir = root.join("source-checkout");
        let bin_dir = repo_dir.join("apps/hostd/bin");
        std::fs::create_dir_all(repo_dir.join(".git")).unwrap();
        std::fs::create_dir_all(&bin_dir).unwrap();
        let src_bin = bin_dir.join("herdr-pocket");
        std::fs::write(&src_bin, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&src_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let src_res = super::run_local_hostd_upgrade_with_bin(
            &src_bin,
            &["update".to_string()],
            Duration::from_secs(1),
        );
        assert!(src_res.is_err());
        assert!(src_res.err().unwrap().contains("源码仓库目录"));

        // 5) Numeric semver sorting for nvm directories (v22.x > v9.x)
        assert!(
            super::parse_node_version_dir_semver("v22.14.0")
                > super::parse_node_version_dir_semver("v9.11.2")
        );
        assert!(
            super::parse_node_version_dir_semver("v20.10.1")
                > super::parse_node_version_dir_semver("v20.9.9")
        );

        // 6) Managed home install is found prior to PATH fallback
        let fake_home = root.join("fake-home");
        let managed_bin = fake_home.join(".local/share/herdr-pocket/current/apps/hostd/bin/herdr-pocket");
        std::fs::create_dir_all(managed_bin.parent().unwrap()).unwrap();
        std::fs::write(&managed_bin, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&managed_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            super::find_managed_local_hostd_cli_in_home(&fake_home),
            Some(managed_bin)
        );

        // 7) Existing user PATH entries precede `/usr/bin` so system Node never shadows asdf/mise/nodenv
        let joined = super::build_local_hostd_upgrade_path_env(&mock_ok).unwrap();
        let entries: Vec<std::path::PathBuf> = std::env::split_paths(&joined).collect();
        if let Some(existing) = std::env::var_os("PATH") {
            if let Some(first_existing) = std::env::split_paths(&existing)
                .find(|p| p != std::path::Path::new("/usr/bin") && p != std::path::Path::new("/bin"))
            {
                let idx_existing = entries.iter().position(|p| p == &first_existing);
                let idx_usr_bin = entries.iter().position(|p| p == std::path::Path::new("/usr/bin"));
                if let (Some(ie), Some(iu)) = (idx_existing, idx_usr_bin) {
                    assert!(
                        ie < iu,
                        "existing PATH entry {:?} (idx={ie}) must precede /usr/bin (idx={iu})",
                        first_existing
                    );
                }
            }
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
