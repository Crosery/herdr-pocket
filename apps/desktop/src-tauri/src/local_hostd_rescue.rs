// Local hostd CLI discovery & post-upgrade user service supervision self-heal.
// Ensures legacy local installs (e.g. beta.16 with missing/stale/pinned LaunchAgent plist or
// systemd user unit) cleanly transition onto `<managed_root>/current` under OS supervision.
use serde_json::json;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const LAUNCHD_CANONICAL_LABEL: &str = "com.herdr-pocket.hostd";
const LAUNCHD_LEGACY_ALIAS_LABEL: &str = "com.atmamis.hostd";
#[cfg(any(target_os = "linux", test))]
const SYSTEMD_CANONICAL_UNIT: &str = "herdr-pocket-hostd.service";
#[cfg(any(target_os = "linux", test))]
const SYSTEMD_LEGACY_ALIAS_UNIT: &str = "atmamis-hostd.service";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum ServiceHealOutcome {
    Skipped(String),
    RepairedAndRestarted(String),
    Failed(String),
}

pub(crate) fn find_managed_local_hostd_cli_in_home(home: &Path) -> Option<PathBuf> {
    #[cfg(not(windows))]
    {
        for rel in [
            ".local/share/atmamis/current/apps/hostd/bin/atma",
            ".local/share/atmamis/current/apps/hostd/bin/atmamis",
            ".local/share/herdr-pocket/current/apps/hostd/bin/atma",
            ".local/share/herdr-pocket/current/apps/hostd/bin/atmamis",
            ".local/share/atmamis/current/apps/hostd/bin/hrp",
            ".local/share/atmamis/current/apps/hostd/bin/herdr-pocket",
            ".local/share/herdr-pocket/current/apps/hostd/bin/hrp",
            ".local/share/herdr-pocket/current/apps/hostd/bin/herdr-pocket",
        ] {
            let candidate = home.join(rel);
            if crate::is_program(&candidate) {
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
                "Programs/atmamis/current/apps/hostd/bin/atma.cmd",
                "Programs/atmamis/current/apps/hostd/bin/atma.exe",
                "Programs/herdr-pocket/current/apps/hostd/bin/atma.cmd",
                "Programs/herdr-pocket/current/apps/hostd/bin/atma.exe",
                "Programs/herdr-pocket/current/apps/hostd/bin/hrp.cmd",
                "Programs/herdr-pocket/current/apps/hostd/bin/herdr-pocket.cmd",
                "Programs/herdr-pocket/current/apps/hostd/bin/herdr-pocket.exe",
                "herdr-pocket/current/apps/hostd/bin/atma.cmd",
                "herdr-pocket/current/apps/hostd/bin/herdr-pocket.cmd",
                "herdr-pocket/current/apps/hostd/bin/herdr-pocket.exe",
            ] {
                let candidate = base.join(rel);
                if crate::is_program(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

pub(crate) fn find_local_hostd_cli_path() -> Option<PathBuf> {
    // Always prioritize the managed installation over PATH so a developer symlink in
    // `~/.local/bin/hrp` pointing at a Git checkout never shadows a real managed daemon install.
    if let Some(home) = crate::home_dir() {
        if let Some(managed) = find_managed_local_hostd_cli_in_home(&home) {
            return Some(managed);
        }
    }
    for name in ["atma", "atmamis", "hrp", "herdr-pocket"] {
        if let Some(found) = crate::find_program_path(name) {
            return Some(found);
        }
    }
    None
}

/// Resolves `<managed_root>` from a CLI binary path ONLY when the binary lives inside a verified,
/// user-owned managed release layout inside `home` with no `.git` source tree.
pub(crate) fn resolve_verified_managed_root_for_bin(bin: &Path, home: &Path) -> Option<PathBuf> {
    if crate::is_unmanaged_source_checkout_binary(bin) {
        return None;
    }
    // Expected shapes:
    //   <root>/current/apps/hostd/bin/<cli>
    //   <root>/current/apps/hostd/src/cli.ts
    let parent_dir = bin.parent()?;
    let parent_name = parent_dir.file_name()?.to_str()?;
    if parent_name != "bin" && parent_name != "src" {
        return None;
    }
    let hostd_dir = parent_dir.parent()?;
    if hostd_dir.file_name()?.to_str()? != "hostd" {
        return None;
    }
    let apps_dir = hostd_dir.parent()?;
    if apps_dir.file_name()?.to_str()? != "apps" {
        return None;
    }
    let current_dir = apps_dir.parent()?;
    if current_dir.file_name()?.to_str()? != "current" {
        return None;
    }
    let root = current_dir.parent()?.to_path_buf();
    let canon_home = fs::canonicalize(home).ok()?;
    let canon_root = fs::canonicalize(&root).ok()?;
    if !canon_root.starts_with(&canon_home) || canon_root == canon_home {
        return None;
    }
    if canon_root.join(".git").exists() {
        return None;
    }
    let cli_ts = root.join("current/apps/hostd/src/cli.ts");
    if !cli_ts.is_file() {
        return None;
    }
    Some(root)
}

pub(crate) fn upgrade_output_signals_restart_skipped(stdout: &str, stderr: &str) -> bool {
    let combined = format!("{stdout}\n{stderr}").to_lowercase();
    combined.contains("restart it yourself")
        || combined.contains("could not restart")
        || combined.contains("no com.herdr-pocket.hostd service")
        || combined.contains("no herdr-pocket-hostd.service")
}

fn xml_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub(crate) fn render_launchd_plist(
    label: &str,
    node_path: &Path,
    cli_path: &Path,
    home: &Path,
    path_env: &str,
    log_file: &Path,
) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- Managed by Atmamis local updater self-heal. -->
<plist version="1.0">
<dict>
  <key>Label</key><string>{label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{node}</string>
    <string>--no-warnings</string>
    <string>{cli}</string>
    <string>run</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key><string>{home}</string>
    <key>PATH</key><string>{path_env}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
        label = xml_escape(label),
        node = xml_escape(&node_path.to_string_lossy()),
        cli = xml_escape(&cli_path.to_string_lossy()),
        home = xml_escape(&home.to_string_lossy()),
        path_env = xml_escape(path_env),
        log = xml_escape(&log_file.to_string_lossy()),
    )
}

fn plist_key_value_tail<'a>(content: &'a str, key: &str) -> Option<&'a str> {
    let mut rest = content;
    while let Some(open) = rest.find("<key>") {
        let after_open = &rest[open + "<key>".len()..];
        let close = after_open.find("</key>")?;
        let key_name = after_open[..close].trim();
        let tail = &after_open[close + "</key>".len()..];
        if key_name == key {
            return Some(tail.trim_start());
        }
        rest = tail;
    }
    None
}

fn plist_key_is_true(content: &str, key: &str) -> bool {
    let Some(tail) = plist_key_value_tail(content, key) else {
        return false;
    };
    if let Some(after) = tail.strip_prefix("<true") {
        let trimmed = after.trim_start();
        return trimmed.starts_with("/>");
    }
    false
}

fn plist_key_has_nonempty_string(content: &str, key: &str) -> bool {
    let Some(tail) = plist_key_value_tail(content, key) else {
        return false;
    };
    let Some(after) = tail.strip_prefix("<string>") else {
        return false;
    };
    let Some(end) = after.find("</string>") else {
        return false;
    };
    !after[..end].trim().is_empty()
}

pub(crate) fn launchd_plist_is_healthy(content: &str, managed_root: &Path) -> bool {
    if !plist_key_is_true(content, "KeepAlive") || !plist_key_has_nonempty_string(content, "HOME") {
        return false;
    }
    let root_str = managed_root.to_string_lossy();
    let canon_root_str = fs::canonicalize(managed_root)
        .ok()
        .map(|p| p.to_string_lossy().to_string());
    let mut roots = vec![root_str.to_string()];
    if let Some(c) = canon_root_str {
        if c != root_str {
            roots.push(c);
        }
    }
    let suffixes = [
        "current/apps/hostd/src/cli.ts",
        "current/apps/hostd/bin/herdr-pocket",
        "current/apps/hostd/bin/hrp",
        "current/apps/hostd/bin/atma",
        "current/apps/hostd/bin/atmamis",
    ];
    roots.iter().any(|r| {
        suffixes.iter().any(|s| {
            let entry = format!("{r}/{s}");
            content.contains(&format!("<string>{}</string>", xml_escape(&entry)))
        })
    })
}

pub(crate) fn existing_service_belongs_to_managed_install(content: &str, managed_root: &Path) -> bool {
    let root_str = managed_root.to_string_lossy();
    if content.contains(root_str.as_ref()) {
        return true;
    }
    if let Ok(canon) = fs::canonicalize(managed_root) {
        if content.contains(canon.to_string_lossy().as_ref()) {
            return true;
        }
    }
    (content.contains("herdr-pocket") || content.contains("atmamis"))
        && content.contains("apps/hostd/")
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn render_systemd_unit(
    node_path: &Path,
    cli_path: &Path,
    home: &Path,
    path_env: &str,
) -> String {
    let quote_arg = |p: &Path| {
        let s = p.to_string_lossy();
        if s.chars().any(|c| c.is_whitespace() || c == '"' || c == '\'' || c == '\\') {
            format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
        } else {
            s.to_string()
        }
    };
    let esc_env = |s: &str| s.replace('\\', "\\\\").replace('"', "\\\"");
    format!(
        "# Managed by Atmamis local updater self-heal.\n[Unit]\nDescription=Atmamis host\nAfter=network-online.target\n\n[Service]\nExecStart={} --no-warnings {} run\nEnvironment=\"HOME={}\"\nEnvironment=\"PATH={}\"\nRestart=always\nRestartSec=5\n\n[Install]\nWantedBy=default.target\n",
        quote_arg(node_path),
        quote_arg(cli_path),
        esc_env(&home.to_string_lossy()),
        esc_env(path_env),
    )
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn systemd_unit_is_healthy(content: &str, managed_root: &Path) -> bool {
    let has_restart = content.lines().any(|l| l.trim() == "Restart=always");
    let has_home = content.lines().any(|l| l.trim_start().starts_with("Environment=") && l.contains("HOME="));
    if !has_restart || !has_home {
        return false;
    }
    let root_str = managed_root.to_string_lossy();
    let expected = format!("{root_str}/current/apps/hostd/");
    content
        .lines()
        .any(|l| l.trim_start().starts_with("ExecStart=") && l.contains(&expected) && l.contains(" run"))
}

pub(crate) fn write_service_file_atomic(target: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = target.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建服务目录失败: {e}"))?;
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = target.with_extension(format!("tmp-{}-{stamp}", std::process::id()));
    let mut opts = fs::OpenOptions::new();
    opts.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o644);
    }
    let write_res = (|| -> Result<(), String> {
        let mut f = opts.open(&tmp).map_err(|e| format!("创建临时服务文件失败: {e}"))?;
        use std::io::Write;
        f.write_all(content.as_bytes())
            .map_err(|e| format!("写入服务文件失败: {e}"))?;
        f.sync_all().ok();
        fs::rename(&tmp, target).map_err(|e| format!("替换服务文件失败: {e}"))?;
        Ok(())
    })();
    if write_res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_res
}

/// Repairs the canonical LaunchAgent plist in `home` and removes any redundant managed
/// `com.atmamis.hostd.plist` alias so macOS login/reboot never starts two competing daemons.
pub(crate) fn repair_launchd_plist_in_home(
    home: &Path,
    managed_root: &Path,
    node_path: &Path,
    path_env: &str,
) -> Result<(PathBuf, bool), String> {
    let agents_dir = home.join("Library/LaunchAgents");
    let plist_path = agents_dir.join(format!("{LAUNCHD_CANONICAL_LABEL}.plist"));
    let legacy_plist_path = agents_dir.join(format!("{LAUNCHD_LEGACY_ALIAS_LABEL}.plist"));
    let mut needs_write = true;
    if plist_path.exists() {
        let existing = fs::read_to_string(&plist_path)
            .map_err(|e| format!("读取 LaunchAgent 配置失败: {e}"))?;
        if launchd_plist_is_healthy(&existing, managed_root) {
            needs_write = false;
        } else if !existing_service_belongs_to_managed_install(&existing, managed_root) {
            return Err("现有 LaunchAgent 配置指向非托管目录，拒绝覆盖".to_string());
        }
    }
    if needs_write {
        let cli_path = managed_root.join("current/apps/hostd/src/cli.ts");
        let log_dir = home.join("Library/Logs/herdr-pocket");
        let _ = fs::create_dir_all(&log_dir);
        let content = render_launchd_plist(
            LAUNCHD_CANONICAL_LABEL,
            node_path,
            &cli_path,
            home,
            path_env,
            &log_dir.join("hostd.log"),
        );
        write_service_file_atomic(&plist_path, &content)?;
    }
    let mut removed_legacy = false;
    if legacy_plist_path.exists() {
        if let Ok(legacy_text) = fs::read_to_string(&legacy_plist_path) {
            if existing_service_belongs_to_managed_install(&legacy_text, managed_root) {
                fs::remove_file(&legacy_plist_path)
                    .map_err(|e| format!("清理冗余旧版 LaunchAgent 失败: {e}"))?;
                removed_legacy = true;
            }
        }
    }
    Ok((plist_path, needs_write || removed_legacy))
}

/// Repairs the canonical systemd user unit in `unit_dir` and removes any redundant managed
/// `atmamis-hostd.service` alias so login/reboot never starts two competing daemons.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn repair_systemd_unit_in_dir(
    unit_dir: &Path,
    managed_root: &Path,
    node_path: &Path,
    home: &Path,
    path_env: &str,
) -> Result<(PathBuf, bool), String> {
    let unit_path = unit_dir.join(SYSTEMD_CANONICAL_UNIT);
    let legacy_unit_path = unit_dir.join(SYSTEMD_LEGACY_ALIAS_UNIT);
    let mut needs_write = true;
    if unit_path.exists() {
        let existing = fs::read_to_string(&unit_path)
            .map_err(|e| format!("读取 systemd 用户服务失败: {e}"))?;
        if systemd_unit_is_healthy(&existing, managed_root) {
            needs_write = false;
        } else if !existing_service_belongs_to_managed_install(&existing, managed_root) {
            return Err("现有 systemd 服务指向非托管目录，拒绝覆盖".to_string());
        }
    }
    if needs_write {
        let cli_path = managed_root.join("current/apps/hostd/src/cli.ts");
        let content = render_systemd_unit(node_path, &cli_path, home, path_env);
        write_service_file_atomic(&unit_path, &content)?;
    }
    let mut removed_legacy = false;
    if legacy_unit_path.exists() {
        if let Ok(legacy_text) = fs::read_to_string(&legacy_unit_path) {
            if existing_service_belongs_to_managed_install(&legacy_text, managed_root) {
                fs::remove_file(&legacy_unit_path)
                    .map_err(|e| format!("清理冗余旧版 systemd 服务失败: {e}"))?;
                removed_legacy = true;
            }
        }
    }
    Ok((unit_path, needs_write || removed_legacy))
}

#[cfg(unix)]
fn find_node_in_path_env(path_env: &std::ffi::OsStr) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_env) {
        let cand = dir.join("node");
        if crate::is_program(&cand) {
            return Some(cand);
        }
    }
    None
}

#[cfg(unix)]
fn request_graceful_daemon_exit(config_dir: &Path, wait_budget: Duration) {
    use std::io::Write;
    use std::os::unix::net::UnixStream;
    let sock = config_dir.join("hostd.sock");
    if !sock.exists() {
        return;
    }
    if let Ok(mut stream) = UnixStream::connect(&sock) {
        let _ = stream.set_write_timeout(Some(Duration::from_millis(800)));
        let _ = stream.write_all(b"{\"op\":\"exit\"}\n");
        let _ = stream.flush();
    } else {
        return;
    }
    let deadline = Instant::now() + wait_budget;
    while Instant::now() < deadline {
        if UnixStream::connect(&sock).is_err() {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[cfg(target_os = "macos")]
fn launchd_service_running_current(uid: u32, managed_root: &Path) -> bool {
    let target = format!("gui/{uid}/{LAUNCHD_CANONICAL_LABEL}");
    let Ok(out) = std::process::Command::new("/bin/launchctl")
        .args(["print", &target])
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let root_str = managed_root.to_string_lossy();
    stdout.contains("state = running")
        && stdout.contains("keepalive")
        && stdout.contains(&format!("{root_str}/current/apps/hostd/"))
}

/// After `herdr-pocket update` succeeds on `[本机]`, verifies OS service supervision and repairs
/// missing/stale/pinned LaunchAgent or systemd user units so the upgraded daemon takes over cleanly.
pub(crate) fn heal_managed_service_after_upgrade(
    bin: &Path,
    upgrade_stdout: &str,
    upgrade_stderr: &str,
) -> ServiceHealOutcome {
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (bin, upgrade_stdout, upgrade_stderr);
        return ServiceHealOutcome::Skipped("platform uses native supervisor".to_string());
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        let Some(home) = crate::home_dir() else {
            return ServiceHealOutcome::Skipped("home dir unavailable".to_string());
        };
        let Some(managed_root) = resolve_verified_managed_root_for_bin(bin, &home) else {
            return ServiceHealOutcome::Skipped("binary not in verified managed user root".to_string());
        };
        let Some(path_os) = crate::build_local_hostd_upgrade_path_env(bin) else {
            return ServiceHealOutcome::Failed("无法构造守护服务 PATH 环境变量".to_string());
        };
        let path_env = path_os.to_string_lossy().to_string();
        let Some(node_path) = find_node_in_path_env(&path_os) else {
            return ServiceHealOutcome::Failed("未找到 node 可执行文件，无法修复守护服务配置".to_string());
        };
        let restart_skipped = upgrade_output_signals_restart_skipped(upgrade_stdout, upgrade_stderr);

        #[cfg(target_os = "macos")]
        {
            let uid = unsafe { libc::geteuid() };
            let already_running_current = launchd_service_running_current(uid, &managed_root);
            let (plist_path, repaired_file) =
                match repair_launchd_plist_in_home(&home, &managed_root, &node_path, &path_env) {
                    Ok(v) => v,
                    Err(e) => return ServiceHealOutcome::Failed(e),
                };
            if !repaired_file && !restart_skipped && already_running_current {
                return ServiceHealOutcome::Skipped("LaunchAgent already healthy and running current".to_string());
            }
            let domain = format!("gui/{uid}");
            let canonical_target = format!("{domain}/{LAUNCHD_CANONICAL_LABEL}");
            let legacy_target = format!("{domain}/{LAUNCHD_LEGACY_ALIAS_LABEL}");
            let _ = std::process::Command::new("/bin/launchctl")
                .args(["bootout", &legacy_target])
                .output();
            let _ = std::process::Command::new("/bin/launchctl")
                .args(["bootout", &canonical_target])
                .output();
            if let Some(cfg_dir) = crate::hostd_config_dir() {
                request_graceful_daemon_exit(&cfg_dir, Duration::from_millis(2_500));
            }
            let boot = std::process::Command::new("/bin/launchctl")
                .args(["bootstrap", &domain, &plist_path.to_string_lossy()])
                .output();
            let booted = boot.as_ref().map(|o| o.status.success()).unwrap_or(false);
            if !booted {
                let _ = std::process::Command::new("/bin/launchctl")
                    .args(["load", "-w", &plist_path.to_string_lossy()])
                    .output();
            }
            let kick = std::process::Command::new("/bin/launchctl")
                .args(["kickstart", "-k", &canonical_target])
                .output();
            if kick.map(|o| o.status.success()).unwrap_or(false) || booted {
                crate::logging::info(
                    "update.local_hostd",
                    "healed and reloaded local LaunchAgent after upgrade",
                    json!({ "repairedFile": repaired_file, "restartSkipped": restart_skipped }),
                );
                return ServiceHealOutcome::RepairedAndRestarted(
                    "已自动修复本机守护服务托管配置并重启后台，正在等待重新上线…".to_string(),
                );
            }
            return ServiceHealOutcome::Failed("修复 LaunchAgent 后重载失败，请运行 atma service install".to_string());
        }

        #[cfg(target_os = "linux")]
        {
            let xdg = std::env::var_os("XDG_CONFIG_HOME")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".config"));
            let unit_dir = xdg.join("systemd/user");
            let active = std::process::Command::new("systemctl")
                .args(["--user", "is-active", "--quiet", SYSTEMD_CANONICAL_UNIT])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            let (_unit_path, repaired_file) =
                match repair_systemd_unit_in_dir(&unit_dir, &managed_root, &node_path, &home, &path_env) {
                    Ok(v) => v,
                    Err(e) => return ServiceHealOutcome::Failed(e),
                };
            if !repaired_file && !restart_skipped && active {
                return ServiceHealOutcome::Skipped("systemd user unit already healthy".to_string());
            }
            let _ = std::process::Command::new("systemctl")
                .args(["--user", "disable", "--now", SYSTEMD_LEGACY_ALIAS_UNIT])
                .output();
            if let Some(cfg_dir) = crate::hostd_config_dir() {
                request_graceful_daemon_exit(&cfg_dir, Duration::from_millis(2_500));
            }
            let _ = std::process::Command::new("systemctl")
                .args(["--user", "daemon-reload"])
                .output();
            let _ = std::process::Command::new("systemctl")
                .args(["--user", "enable", SYSTEMD_CANONICAL_UNIT])
                .output();
            let restart = std::process::Command::new("systemctl")
                .args(["--user", "restart", SYSTEMD_CANONICAL_UNIT])
                .output();
            if restart.map(|o| o.status.success()).unwrap_or(false) {
                return ServiceHealOutcome::RepairedAndRestarted(
                    "已自动修复本机守护服务托管配置并重启后台，正在等待重新上线…".to_string(),
                );
            }
            return ServiceHealOutcome::Failed("修复 systemd 用户服务后重启失败".to_string());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn make_executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        if let Some(p) = path.parent() {
            fs::create_dir_all(p).unwrap();
        }
        fs::write(path, "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[cfg(unix)]
    fn setup_fake_managed_home(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let home = std::env::temp_dir().join(format!("herdr-rescue-{tag}-{stamp}"));
        let root = home.join(".local/share/herdr-pocket");
        let rel_dir = root.join("releases/0.3.46-beta.32/apps/hostd");
        fs::create_dir_all(rel_dir.join("src")).unwrap();
        fs::write(rel_dir.join("src/cli.ts"), "// stub\n").unwrap();
        let cli_bin = rel_dir.join("bin/atma");
        make_executable(&cli_bin);
        std::os::unix::fs::symlink(
            root.join("releases/0.3.46-beta.32"),
            root.join("current"),
        )
        .unwrap();
        let current_bin = root.join("current/apps/hostd/bin/atma");
        (home, root, current_bin)
    }

    #[cfg(unix)]
    #[test]
    fn finds_atma_alias_and_repairs_pinned_beta16_launchd_plist_safely() {
        let (home, root, cli_bin) = setup_fake_managed_home("pinned");
        assert_eq!(find_managed_local_hostd_cli_in_home(&home), Some(cli_bin.clone()));
        assert_eq!(resolve_verified_managed_root_for_bin(&cli_bin, &home), Some(root.clone()));

        let plist_path = home.join("Library/LaunchAgents/com.herdr-pocket.hostd.plist");
        fs::create_dir_all(plist_path.parent().unwrap()).unwrap();
        // Simulate beta.16 pinned plist pointing to releases/0.3.46-beta.16 without HOME
        let pinned_plist = format!(
            "<plist><dict><key>ProgramArguments</key><array><string>/usr/local/bin/node</string><string>{}/releases/0.3.46-beta.16/apps/hostd/src/cli.ts</string><string>run</string></array></dict></plist>",
            root.display()
        );
        fs::write(&plist_path, &pinned_plist).unwrap();
        assert!(!launchd_plist_is_healthy(&pinned_plist, &root));

        let node = Path::new("/usr/local/bin/node");
        let (written, repaired) = repair_launchd_plist_in_home(&home, &root, node, "/usr/local/bin:/usr/bin:/bin").unwrap();
        assert_eq!(written, plist_path);
        assert!(repaired);
        let updated = fs::read_to_string(&plist_path).unwrap();
        assert!(launchd_plist_is_healthy(&updated, &root));
        assert!(updated.contains("current/apps/hostd/src/cli.ts"));
        assert!(updated.contains("<key>KeepAlive</key><true/>"));
        assert!(updated.contains("<key>HOME</key>"));

        let (_, repaired_again) = repair_launchd_plist_in_home(&home, &root, node, "/usr/local/bin:/usr/bin:/bin").unwrap();
        assert!(!repaired_again);
        let _ = fs::remove_dir_all(&home);
    }

    #[cfg(unix)]
    #[test]
    fn refuses_git_checkout_outside_home_and_unrelated_custom_plist() {
        let (home, root, cli_bin) = setup_fake_managed_home("guards");
        let plist_path = home.join("Library/LaunchAgents/com.herdr-pocket.hostd.plist");
        fs::create_dir_all(plist_path.parent().unwrap()).unwrap();
        fs::write(&plist_path, "<plist><dict><key>ProgramArguments</key><array><string>/opt/custom-daemon/run</string></array></dict></plist>").unwrap();
        let err = repair_launchd_plist_in_home(&home, &root, Path::new("/usr/local/bin/node"), "/usr/bin:/bin").unwrap_err();
        assert!(err.contains("非托管目录"), "unexpected err: {err}");

        fs::create_dir_all(root.join(".git")).unwrap();
        assert_eq!(resolve_verified_managed_root_for_bin(&cli_bin, &home), None);
        assert_eq!(resolve_verified_managed_root_for_bin(&cli_bin, Path::new("/nonexistent-home-boundary")), None);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn detects_skipped_restart_output_and_validates_systemd_unit() {
        assert!(upgrade_output_signals_restart_skipped("installed 0.3.46-beta.32\nno com.herdr-pocket.hostd service runs /tmp/x; restart it yourself", ""));
        assert!(!upgrade_output_signals_restart_skipped("upgraded cleanly", ""));

        let root = Path::new("/tmp/pocket-demo/.local/share/herdr-pocket");
        let unit = render_systemd_unit(Path::new("/usr/bin/node"), &root.join("current/apps/hostd/src/cli.ts"), Path::new("/tmp/pocket-demo"), "/usr/bin:/bin");
        assert!(systemd_unit_is_healthy(&unit, root));
        assert!(!systemd_unit_is_healthy(&unit.replace("current/", "releases/0.3.46-beta.16/"), root));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_keepalive_false_and_eliminates_redundant_atmamis_dual_service_files() {
        let (home, root, _cli_bin) = setup_fake_managed_home("keepalive-and-dedup");
        let agents_dir = home.join("Library/LaunchAgents");
        fs::create_dir_all(&agents_dir).unwrap();
        let canonical = agents_dir.join(format!("{LAUNCHD_CANONICAL_LABEL}.plist"));
        let legacy = agents_dir.join(format!("{LAUNCHD_LEGACY_ALIAS_LABEL}.plist"));
        let node = Path::new("/usr/local/bin/node");

        let keepalive_false = format!(
            "<plist><dict>\n  <key>ProgramArguments</key><array><string>{}/current/apps/hostd/src/cli.ts</string><string>run</string></array>\n  <key>EnvironmentVariables</key><dict><key>HOME</key><string>{}</string></dict>\n  <key>RunAtLoad</key><true/>\n  <key>KeepAlive</key>\n  <false/>\n</dict></plist>",
            root.display(),
            home.display()
        );
        assert!(!launchd_plist_is_healthy(&keepalive_false, &root));
        fs::write(&canonical, &keepalive_false).unwrap();
        fs::write(&legacy, &keepalive_false).unwrap();

        let (_, repaired) = repair_launchd_plist_in_home(&home, &root, node, "/usr/local/bin:/usr/bin:/bin").unwrap();
        assert!(repaired);
        assert!(canonical.exists());
        assert!(!legacy.exists(), "redundant com.atmamis.hostd.plist must be removed");
        assert!(launchd_plist_is_healthy(&fs::read_to_string(&canonical).unwrap(), &root));

        let unit_dir = home.join(".config/systemd/user");
        fs::create_dir_all(&unit_dir).unwrap();
        let legacy_unit = unit_dir.join(SYSTEMD_LEGACY_ALIAS_UNIT);
        fs::write(&legacy_unit, format!("[Service]\nExecStart=/usr/bin/node {}/releases/0.3.46-beta.16/apps/hostd/src/cli.ts run\n", root.display())).unwrap();
        let (canonical_unit, unit_repaired) = repair_systemd_unit_in_dir(&unit_dir, &root, Path::new("/usr/bin/node"), &home, "/usr/bin:/bin").unwrap();
        assert!(unit_repaired);
        assert!(canonical_unit.exists());
        assert!(!legacy_unit.exists(), "redundant atmamis-hostd.service must be removed");

        fs::write(&legacy, "<plist><dict><string>/opt/unrelated/service</string></dict></plist>").unwrap();
        let (_, repaired_unrelated) = repair_launchd_plist_in_home(&home, &root, node, "/usr/local/bin:/usr/bin:/bin").unwrap();
        assert!(!repaired_unrelated);
        assert!(legacy.exists(), "unrelated plist must never be deleted");
        let _ = fs::remove_dir_all(&home);
    }
}
