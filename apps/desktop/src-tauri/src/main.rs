#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // On Linux/glibc, WebKit2GTK's WebKitWebProcess retains freed multi-megabyte buffers inside
    // its ptmalloc2 [heap] arena unless MALLOC_MMAP_THRESHOLD_ is lowered so large allocations
    // return directly to the OS via munmap (Issue #40). Respect any explicit user override.
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("MALLOC_MMAP_THRESHOLD_").is_none()
            && std::env::var_os("HERDR_POCKET_DISABLE_LINUX_MALLOC_TUNE").is_none()
        {
            std::env::set_var("MALLOC_MMAP_THRESHOLD_", "65536");
        }
        // AppImage's linuxdeploy-plugin-gtk hook forces `GTK_THEME=Adwaita:light` unconditionally
        // (exposing a bare `#F6F5F4` background during WebView init/reload). Allow an explicit
        // user override via `HERDR_POCKET_GTK_THEME` or `APPIMAGE_GTK_THEME` before GTK initializes (#48).
        if let Some(theme_override) = std::env::var_os("HERDR_POCKET_GTK_THEME")
            .or_else(|| std::env::var_os("APPIMAGE_GTK_THEME"))
            .filter(|v| !v.is_empty())
        {
            std::env::set_var("GTK_THEME", theme_override);
        }
    }
    herdr_pocket_desktop_lib::run()
}
