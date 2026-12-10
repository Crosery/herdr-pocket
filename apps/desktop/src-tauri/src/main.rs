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
    }
    herdr_pocket_desktop_lib::run()
}
