//! Standalone CEF 158 Native Browser Engine plugin for Herdr Pocket (`herdr-pocket-cef`).

mod engine;
mod ipc;
#[cfg(target_os = "macos")]
mod mac;
mod shm;

use cef::{args::Args, *};
use engine::{EngineConfig, EngineState, PocketCefApp};
use std::net::TcpListener;
use std::path::PathBuf;
use std::time::Duration;

fn default_base_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("herdr-pocket");
        }
    }
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("herdr-pocket");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".local/share/herdr-pocket");
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("herdr-pocket");
    }
    std::env::temp_dir().join("herdr-pocket")
}

fn default_config_dir() -> PathBuf {
    if let Ok(custom) = std::env::var("HERDR_POCKET_HOME") {
        if !custom.trim().is_empty() {
            return PathBuf::from(custom);
        }
    }
    #[cfg(windows)]
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.trim().is_empty() {
            return PathBuf::from(appdata).join("herdr-pocket");
        }
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg).join("herdr-pocket");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        return PathBuf::from(home).join(".config/herdr-pocket");
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata).join("herdr-pocket");
    }
    std::env::temp_dir().join("herdr-pocket")
}

/// The user's Downloads folder (`%USERPROFILE%\Downloads` on Windows, `~/Downloads` elsewhere).
fn default_download_dir() -> PathBuf {
    #[cfg(windows)]
    if let Ok(profile) = std::env::var("USERPROFILE") {
        if !profile.trim().is_empty() {
            return PathBuf::from(profile).join("Downloads");
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join("Downloads");
        }
    }
    std::env::temp_dir()
}

fn parse_arg(flag: &str) -> Option<String> {
    let prefix = format!("{flag}=");
    let mut iter = std::env::args().skip(1);
    while let Some(arg) = iter.next() {
        if let Some(val) = arg.strip_prefix(&prefix) {
            return Some(val.to_string());
        }
        if arg == flag {
            return iter.next();
        }
    }
    None
}

fn cleanup_stale_shm_dir(dir: &PathBuf) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) == Some("bin") {
            let _ = std::fs::remove_file(p);
        }
    }
}

#[cfg(unix)]
fn start_parent_watchdog(parent_pid: u32) {
    if parent_pid <= 1 {
        return;
    }
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(1));
        let alive = unsafe { libc::kill(parent_pid as libc::pid_t, 0) == 0 };
        if !alive {
            let errno = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
            // EPERM means process exists under another UID; ESRCH means it exited.
            if errno != libc::EPERM {
                eprintln!("[herdr-pocket-cef] parent pid {parent_pid} exited, shutting down");
                engine::request_graceful_shutdown();
                return;
            }
        }
    });
}

#[cfg(not(unix))]
fn start_parent_watchdog(_parent_pid: u32) {}

fn main() {
    #[cfg(target_os = "macos")]
    let _loader = {
        let loader = library_loader::LibraryLoader::new(&std::env::current_exe().unwrap(), false);
        assert!(
            loader.load(),
            "failed to load Chromium Embedded Framework.framework"
        );
        loader
    };

    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);

    #[cfg(target_os = "macos")]
    mac::setup_application();

    let args = Args::new();
    let Some(cmd_line) = args.as_cmd_line() else {
        eprintln!("[herdr-pocket-cef] failed to parse command line");
        std::process::exit(1);
    };

    let type_switch = CefString::from("type");
    let is_browser_process = cmd_line.has_switch(Some(&type_switch)) == 0;

    let mut app_for_sub = PocketCefApp::new(0);
    let ret = execute_process(
        Some(args.as_main_args()),
        Some(&mut app_for_sub),
        std::ptr::null_mut(),
    );
    if !is_browser_process {
        std::process::exit(ret.max(0));
    }
    if ret >= 0 {
        std::process::exit(ret);
    }

    let base_dir = parse_arg("--data-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_base_dir);
    let cfg_dir = parse_arg("--config-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_config_dir);

    let profile_dir = parse_arg("--profile-dir")
        .map(PathBuf::from)
        .unwrap_or_else(|| base_dir.join("cef-profile"));
    let shm_dir = parse_arg("--shm-dir")
        .map(PathBuf::from)
        .unwrap_or_else(|| base_dir.join("cef-shm"));
    let bridge_file = parse_arg("--bridge-file")
        .map(PathBuf::from)
        .unwrap_or_else(|| cfg_dir.join("cef-bridge.json"));
    let download_dir = parse_arg("--download-dir")
        .map(PathBuf::from)
        .unwrap_or_else(default_download_dir);
    let cdp_port = parse_arg("--cdp-port")
        .and_then(|s| s.parse::<u16>().ok())
        .filter(|&p| p > 0)
        .unwrap_or_else(|| ipc::pick_free_port().expect("pick free CDP port"));

    if let Some(ppid) = parse_arg("--parent-pid").and_then(|s| s.parse::<u32>().ok()) {
        start_parent_watchdog(ppid);
    }

    let _ = std::fs::create_dir_all(&profile_dir);
    let _ = std::fs::create_dir_all(&shm_dir);
    cleanup_stale_shm_dir(&shm_dir);

    let listener = TcpListener::bind("127.0.0.1:0").expect("bind CEF control HTTP server");
    let control_port = listener.local_addr().expect("control local_addr").port();
    let token = ipc::random_hex_token();

    let config = EngineConfig {
        profile_dir: profile_dir.clone(),
        shm_dir: shm_dir.clone(),
        bridge_file: bridge_file.clone(),
        download_dir,
        cdp_port,
        control_port,
        token,
    };
    let state = EngineState::init(config);
    ipc::start_server(listener, state.clone());

    let mut app = PocketCefApp::new(cdp_port);
    let profile_str = profile_dir.to_string_lossy().into_owned();
    let mut settings = Settings::default();
    settings.no_sandbox = !cfg!(feature = "sandbox") as i32;
    settings.windowless_rendering_enabled = 1;
    settings.remote_debugging_port = cdp_port as i32;
    settings.root_cache_path = CefString::from(profile_str.as_str());
    settings.cache_path = CefString::from(profile_str.as_str());
    settings.persist_session_cookies = 1;
    settings.log_severity = LogSeverity::WARNING;

    let init_ok = initialize(
        Some(args.as_main_args()),
        Some(&settings),
        Some(&mut app),
        std::ptr::null_mut(),
    );
    if init_ok == 0 {
        ipc::remove_bridge_file(&bridge_file);
        eprintln!("[herdr-pocket-cef] cef::initialize failed");
        std::process::exit(1);
    }

    run_message_loop();

    ipc::remove_bridge_file(&bridge_file);
    cleanup_stale_shm_dir(&shm_dir);
    shutdown();
}
