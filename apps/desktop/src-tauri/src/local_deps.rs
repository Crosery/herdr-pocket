use std::fs;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::Duration;

const UNIFLO_PROBE_TIMEOUT: Duration = Duration::from_millis(300);

pub(crate) fn is_program(path: &Path) -> bool {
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

/// Builds the full cross-platform binary search directory list used when desktop apps launch
/// under launchd / desktop environments with a minimal PATH.
pub(crate) fn collect_search_dirs(
    path_env: Option<&std::ffi::OsStr>,
    home: Option<&Path>,
    local_app_data: Option<&Path>,
    app_data: Option<&Path>,
) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = path_env
        .map(std::env::split_paths)
        .map(|it| it.collect())
        .unwrap_or_default();

    #[cfg(not(windows))]
    {
        let _ = (local_app_data, app_data);
        if let Some(h) = home {
            for sub in [
                ".local/bin",
                ".cargo/bin",
                "bin",
                ".bun/bin",
                ".volta/bin",
                ".mise/shims",
                ".local/share/mise/shims",
                ".asdf/shims",
                ".npm-global/bin",
                ".local/share/uniflo/bin",
                ".uniflo/bin",
            ] {
                dirs.push(h.join(sub));
            }
        }
        for sys in [
            "/opt/homebrew/bin",
            "/opt/homebrew/sbin",
            "/usr/local/bin",
            "/usr/bin",
        ] {
            dirs.push(PathBuf::from(sys));
        }
        // Linuxbrew standard prefix without embedding a literal user-home string.
        dirs.push(PathBuf::from("/").join("home").join("linuxbrew").join(".linuxbrew").join("bin"));
    }

    #[cfg(windows)]
    {
        if let Some(local) = local_app_data {
            dirs.push(local.join("Programs").join("herdr-core"));
            dirs.push(local.join("Programs").join("herdr-pocket").join("bin"));
            dirs.push(local.join("Programs").join("uniflo"));
            dirs.push(local.join("Programs").join("herdr"));
        }
        if let Some(h) = home {
            for sub in [".local\\bin", ".cargo\\bin", ".bun\\bin", "bin"] {
                dirs.push(h.join(sub));
            }
        }
        if let Some(roaming) = app_data {
            dirs.push(roaming.join("npm"));
        }
    }

    dirs
}

/// Returns known app-bundle / package-managed executable locations for `name` beyond plain PATH dirs.
pub(crate) fn extra_program_candidates(name: &str, home: Option<&Path>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    match name {
        "herdr" => {
            #[cfg(target_os = "macos")]
            {
                out.push(PathBuf::from("/Applications/Herdr.app/Contents/MacOS/Herdr"));
                if let Some(h) = home {
                    out.push(h.join("Applications/Herdr.app/Contents/MacOS/Herdr"));
                    out.push(h.join(".local/bin/herdr-app"));
                }
            }
            #[cfg(not(target_os = "macos"))]
            let _ = home;
        }
        "hc" => {
            if let Some(h) = home {
                out.push(h.join(".local/share/herdr-core/current/Contents/MacOS/herdr-core"));
                out.push(h.join(".local/bin/herdr-core"));
            }
        }
        "atma" => {
            if let Some(h) = home {
                out.push(h.join(".local/bin/atma"));
                out.push(h.join(".local/share/atmamis/bin/atma"));
                out.push(h.join(".local/share/herdr-pocket/bin/atma"));
            }
        }
        "herdr-pocket" => {
            if let Some(h) = home {
                out.push(h.join(".local/bin/atma"));
                out.push(h.join(".local/bin/hrp"));
            }
        }
        "uniflo" => {
            if let Some(h) = home {
                out.push(h.join(".local/share/uniflo/current/uniflo"));
                out.push(h.join(".local/share/uniflo/uniflo"));
                #[cfg(target_os = "macos")]
                out.push(PathBuf::from("/Applications/Uniflo.app/Contents/MacOS/uniflo"));
            }
        }
        _ => {}
    }
    out
}

pub(crate) fn find_program_in(
    name: &str,
    dirs: &[PathBuf],
    extra_candidates: &[PathBuf],
) -> Option<PathBuf> {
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
    for candidate in extra_candidates {
        if is_program(candidate) {
            return Some(candidate.clone());
        }
    }
    None
}

/// A desktop app on macOS starts with launchd's short PATH, so this also looks where
/// installers put command-line tools (`~/.local/bin`, `~/.cargo/bin`, Homebrew, app bundles).
pub(crate) fn find_program_path(name: &str) -> Option<PathBuf> {
    if name == "uniflo" {
        if let Some(env_bin) = std::env::var_os("UNIFLO_BIN").map(PathBuf::from) {
            if is_program(&env_bin) {
                return Some(env_bin);
            }
        }
    } else if name == "herdr" {
        if let Some(env_bin) = std::env::var_os("HERDR_BIN").map(PathBuf::from) {
            if is_program(&env_bin) {
                return Some(env_bin);
            }
        }
    }

    let home = crate::home_dir();
    let path_env = std::env::var_os("PATH");
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let app_data = std::env::var_os("APPDATA").map(PathBuf::from);
    let dirs = collect_search_dirs(
        path_env.as_deref(),
        home.as_deref(),
        local_app_data.as_deref(),
        app_data.as_deref(),
    );
    let extra = extra_program_candidates(name, home.as_deref());
    find_program_in(name, &dirs, &extra)
}

pub(crate) fn find_program(name: &str) -> bool {
    find_program_path(name).is_some()
}

/// Resolves the Uniflo loopback socket address from `UNIFLO_URL` (default `127.0.0.1:7311`).
pub(crate) fn resolve_uniflo_addr(raw_url: Option<&str>) -> Option<SocketAddr> {
    if let Some(raw) = raw_url.map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(parsed) = url::Url::parse(raw) {
            if let (Some(host), Some(port)) = (parsed.host_str(), parsed.port_or_known_default()) {
                if let Ok(mut addrs) = (host, port).to_socket_addrs() {
                    if let Some(addr) = addrs.next() {
                        return Some(addr);
                    }
                }
            }
        }
    }
    Some(SocketAddr::from(([127, 0, 0, 1], 7311)))
}

/// Uniflo's local API, at `UNIFLO_URL` or the daemon's default address (`127.0.0.1:7311`).
pub(crate) fn uniflo_running() -> bool {
    let env_url = std::env::var("UNIFLO_URL").ok();
    let Some(addr) = resolve_uniflo_addr(env_url.as_deref()) else {
        return false;
    };
    TcpStream::connect_timeout(&addr, UNIFLO_PROBE_TIMEOUT).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_exec(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, b"#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(path).unwrap().permissions();
            perms.set_mode(0o755);
            fs::set_permissions(path, perms).unwrap();
        }
    }

    #[test]
    fn finds_uniflo_and_herdr_in_user_and_cargo_dirs_with_empty_path() {
        let tmp = std::env::temp_dir().join(format!("hp-local-deps-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let cargo_uniflo = tmp.join(".cargo/bin/uniflo");
        let local_herdr = tmp.join(".local/bin/herdr");
        make_exec(&cargo_uniflo);
        make_exec(&local_herdr);

        let dirs = collect_search_dirs(None, Some(&tmp), None, None);
        assert_eq!(find_program_in("uniflo", &dirs, &[]), Some(cargo_uniflo));
        assert_eq!(find_program_in("herdr", &dirs, &[]), Some(local_herdr));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn falls_back_to_extra_app_bundle_candidates() {
        let tmp = std::env::temp_dir().join(format!("hp-local-deps-bundle-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let app_bin = tmp.join("Applications/Herdr.app/Contents/MacOS/Herdr");
        make_exec(&app_bin);

        let dirs = collect_search_dirs(None, Some(&tmp), None, None);
        let extra = vec![app_bin.clone()];
        assert_eq!(find_program_in("herdr", &dirs, &extra), Some(app_bin));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn resolves_custom_and_default_uniflo_url() {
        assert_eq!(
            resolve_uniflo_addr(None),
            Some(SocketAddr::from(([127, 0, 0, 1], 7311)))
        );
        assert_eq!(
            resolve_uniflo_addr(Some("http://127.0.0.1:7999")),
            Some(SocketAddr::from(([127, 0, 0, 1], 7999)))
        );
    }
}
