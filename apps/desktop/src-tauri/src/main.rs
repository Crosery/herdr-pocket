#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // On Linux/glibc, WebKit2GTK's WebKitWebProcess retains freed multi-megabyte buffers inside
    // its ptmalloc2 [heap] arena unless MALLOC_MMAP_THRESHOLD_ is bounded so multi-MB allocations
    // return directly to the OS via munmap (Issue #40). Raising the default from 64 KiB to 1 MiB
    // (1_048_576 bytes, Issue #98) lets 64 KiB–1 MiB WebKit2GTK Cairo frame/tile buffers reuse
    // the hot heap arena without 130k–140k minor page faults/sec. Respect explicit overrides and
    // ATMAMIS_DISABLE_LINUX_MALLOC_TUNE / HERDR_POCKET_DISABLE_LINUX_MALLOC_TUNE.
    #[cfg(target_os = "linux")]
    {
        use herdr_pocket_desktop_lib::brand::{brand_env, brand_env_os};
        use herdr_pocket_desktop_lib::linux_env::{
            collect_current_linux_webkit_env_warnings, resolve_linux_malloc_mmap_threshold,
            ENV_MALLOC_MMAP_THRESHOLD,
        };
        sanitize_appimage_gtk_environment();
        let existing_mmap = std::env::var(ENV_MALLOC_MMAP_THRESHOLD).ok();
        let disable_tune = brand_env("DISABLE_LINUX_MALLOC_TUNE");
        if let Some(threshold_bytes) = resolve_linux_malloc_mmap_threshold(
            existing_mmap.as_deref(),
            disable_tune.as_deref(),
        ) {
            std::env::set_var("MALLOC_MMAP_THRESHOLD_", threshold_bytes.to_string());
        }
        // Warn early on stderr when obsolete Issue #40 aggressive wrapper variables are present;
        // structured telemetry and Settings warnings are also emitted in `resources.rs`.
        for warning in collect_current_linux_webkit_env_warnings() {
            eprintln!(
                "[atmamis][linux-env][{}] {}={}: {}",
                warning.code,
                warning.env_var,
                warning.detected_value,
                warning.to_user_message()
            );
        }
        // AppImage's linuxdeploy-plugin-gtk hook forces `GTK_THEME=Adwaita:light` unconditionally
        // (exposing a bare `#F6F5F4` background during WebView init/reload). Allow an explicit
        // user override via `ATMAMIS_GTK_THEME`, legacy `HERDR_POCKET_GTK_THEME`, or
        // `APPIMAGE_GTK_THEME` before GTK initializes (#48).
        if let Some(theme_override) = brand_env_os("GTK_THEME")
            .or_else(|| std::env::var_os("APPIMAGE_GTK_THEME"))
            .filter(|v| !v.is_empty())
        {
            std::env::set_var("GTK_THEME", theme_override);
        }
    }
    herdr_pocket_desktop_lib::run()
}

/// linuxdeploy-plugin-gtk writes paths inside the AppImage into GTK's module
/// environment. Those paths contain only the bundled GTK modules, so an
/// inherited `GTK_IM_MODULE=fcitx` or `ibus` silently falls back to the basic
/// GTK input context. Remove only values owned by this AppImage and preserve
/// explicit host configuration.
#[cfg(target_os = "linux")]
fn sanitize_appimage_gtk_environment() {
    let Some(appdir) = std::env::var_os("APPDIR") else {
        return;
    };
    for key in ["GTK_EXE_PREFIX", "GTK_PATH", "GTK_IM_MODULE_FILE"] {
        let Some(value) = std::env::var_os(key) else {
            continue;
        };
        if appimage_owned_path(&appdir, &value) {
            std::env::remove_var(key);
        }
    }
}

#[cfg(target_os = "linux")]
fn appimage_owned_path(appdir: &std::ffi::OsStr, value: &std::ffi::OsStr) -> bool {
    let appdir = appdir.to_string_lossy();
    let value = value.to_string_lossy();
    value == appdir
        || value
            .strip_prefix(appdir.as_ref())
            .is_some_and(|suffix| suffix.starts_with('/'))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::appimage_owned_path;
    use std::ffi::OsStr;

    #[test]
    fn identifies_only_paths_inside_current_appimage() {
        assert!(appimage_owned_path(
            OsStr::new("/tmp/AppDir"),
            OsStr::new("/tmp/AppDir")
        ));
        assert!(appimage_owned_path(
            OsStr::new("/tmp/AppDir"),
            OsStr::new("/tmp/AppDir//usr/lib/gtk-3.0")
        ));
        assert!(appimage_owned_path(
            OsStr::new("/tmp/AppDir"),
            OsStr::new("/tmp/AppDir/usr/lib/gtk-3.0/3.0.0/immodules.cache")
        ));
    }

    #[test]
    fn preserves_host_paths_and_similar_directory_names() {
        assert!(!appimage_owned_path(
            OsStr::new("/tmp/AppDir"),
            OsStr::new("/usr/lib/gtk-3.0")
        ));
        assert!(!appimage_owned_path(
            OsStr::new("/tmp/AppDir"),
            OsStr::new("/tmp/AppDirectory/usr/lib/gtk-3.0")
        ));
        assert!(!appimage_owned_path(
            OsStr::new("/tmp/AppDir"),
            OsStr::new("/tmp/AppDirExtra")
        ));
    }
}
