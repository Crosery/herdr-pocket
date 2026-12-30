//! Energy, memory and disk: what this app uses, so Settings can show it and the
//! app can slow down on battery. Also tracks whether the main window is
//! visible, which background loops use to back off.

use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};

static VISIBLE: AtomicBool = AtomicBool::new(true);

pub fn set_window_visible(v: bool) {
    VISIBLE.store(v, Ordering::Relaxed);
}

/// The main window is shown, not minimised and (macOS) not fully covered, hidden with the app
/// or on another Space.
pub fn window_visible() -> bool {
    VISIBLE.load(Ordering::Relaxed)
}

/// Re-reads visibility from the main window (window events; macOS occlusion changes).
/// `get_window`, not `get_webview_window`: once the browser panel adds a child
/// webview, "main" is no longer a single-webview window and the latter returns None.
pub fn refresh_visibility(app: &AppHandle) {
    if let Some(w) = app.get_window("main") {
        let shown =
            w.is_visible().unwrap_or(true) && !w.is_minimized().unwrap_or(false) && on_screen(&w);
        set_window_visible(shown);
    }
    #[cfg(target_os = "macos")]
    if macos_webview_pids_is_empty() {
        refresh_macos_webview_pids(app);
    }
}

/// macOS: whether any part of the window can be seen (AppKit's occlusion state). Only read on
/// the main thread; elsewhere the window counts as on screen.
#[cfg(target_os = "macos")]
fn on_screen(w: &tauri::Window) -> bool {
    if objc2::MainThreadMarker::new().is_none() {
        return true;
    }
    match w.ns_window() {
        Ok(p) if !p.is_null() => {
            // SAFETY: tauri's NSWindow pointer, read on the main thread while the window exists.
            let ns = unsafe { &*(p as *const objc2_app_kit::NSWindow) };
            ns.occlusionState().0 & (1 << 1) != 0 // NSWindowOcclusionStateVisible
        }
        _ => true,
    }
}

#[cfg(not(target_os = "macos"))]
fn on_screen(_w: &tauri::Window) -> bool {
    true
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessUsage {
    /// Resident memory of this process.
    pub rss_bytes: u64,
    /// What Activity Monitor calls "Memory" (macOS) / private bytes (Windows).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub footprint_bytes: Option<u64>,
    /// User + system CPU time since start.
    pub cpu_seconds: f64,
    /// Package idle wake-ups since start (macOS; a large part of "energy impact").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wakeups: Option<u64>,
    /// Memory of the WebView helper processes (WebView2 on Windows, WebKit2GTK descendants on
    /// Linux, tracked `WKWebView` WebContent/GPU helpers on macOS).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub webview_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub process: ProcessUsage,
    /// CPU use since the previous call, percent of one core.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cpu_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wakeups_per_sec: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_free_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_total_bytes: Option<u64>,
    /// None when the OS does not say (desktops without a battery report false).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_battery: Option<bool>,
    /// macOS Low Power Mode / Windows battery saver.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub system_low_power: Option<bool>,
    /// `resources.lowPower` applied: on, off, or auto (on battery or system low power).
    pub low_power: bool,
    pub log_bytes: u64,
    pub cache_bytes: u64,
    pub browser_data_bytes: u64,
    pub window_visible: bool,
    /// Chinese, for Settings: memory over `resources.memoryWarnMb`, free disk under `resources.diskWarnGb`,
    /// and any obsolete Linux WebKit2GTK / glibc wrapper env var warnings (#98).
    pub warnings: Vec<String>,
    /// Structured Linux WebKit2GTK / glibc legacy wrapper env var diagnostics (#98).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub linux_env_warnings: Vec<crate::linux_env::LegacyLinuxWebKitEnvWarning>,
}

/// Appends formatted Chinese guidance for any detected legacy Linux WebKit2GTK / glibc env vars
/// into `warnings` so Settings and diagnostic snapshots surface actionable remediation.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn append_linux_env_warnings(
    warnings: &mut Vec<String>,
    env_warnings: &[crate::linux_env::LegacyLinuxWebKitEnvWarning],
) {
    for w in env_warnings {
        warnings.push(w.to_user_message());
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const NANOS_PER_SEC: f64 = 1_000_000_000.0;

/// Selects physical memory footprint when available, falling back to resident size.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn accumulate_rusage_footprint(phys_footprint: u64, resident_size: u64) -> u64 {
    if phys_footprint > 0 {
        phys_footprint
    } else {
        resident_size
    }
}

/// Converts Mach absolute time ticks to seconds using the host `(numer, denom)` timebase.
/// Uses `u128` intermediate math so long-running processes cannot overflow `u64`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn mach_ticks_to_seconds(ticks: u64, numer: u32, denom: u32) -> f64 {
    if ticks == 0 || numer == 0 || denom == 0 {
        return 0.0;
    }
    let nanos = (u128::from(ticks).saturating_mul(u128::from(numer))) / u128::from(denom);
    nanos as f64 / NANOS_PER_SEC
}

#[cfg(target_os = "macos")]
const MAX_MACOS_WEBVIEW_PIDS: usize = 64;
#[cfg(target_os = "macos")]
const MACOS_WEBVIEW_PID_REFRESH_TIMEOUT_MS: u64 = 250;

#[cfg(target_os = "macos")]
#[repr(C)]
struct MachTimebaseInfo {
    numer: u32,
    denom: u32,
}

#[cfg(target_os = "macos")]
extern "C" {
    fn mach_timebase_info(info: *mut MachTimebaseInfo) -> libc::c_int;
}

#[cfg(target_os = "macos")]
fn macos_mach_timebase() -> (u32, u32) {
    static TIMEBASE: OnceLock<(u32, u32)> = OnceLock::new();
    *TIMEBASE.get_or_init(|| {
        let mut info = MachTimebaseInfo { numer: 0, denom: 0 };
        // SAFETY: `mach_timebase_info` writes two `u32` fields in `libSystem.B.dylib`.
        let rc = unsafe { mach_timebase_info(&mut info) };
        if rc == 0 && info.numer > 0 && info.denom > 0 {
            (info.numer, info.denom)
        } else {
            (1, 1)
        }
    })
}

/// Converts macOS `rusage_info_v2` `(ri_user_time, ri_system_time)` Mach absolute time ticks
/// into combined CPU seconds using `mach_timebase_info`.
#[cfg(target_os = "macos")]
pub(crate) fn rusage_cpu_seconds(user_ticks: u64, sys_ticks: u64) -> f64 {
    let (numer, denom) = macos_mach_timebase();
    mach_ticks_to_seconds(user_ticks.saturating_add(sys_ticks), numer, denom)
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct MacosPidRusage {
    pub memory_bytes: u64,
    pub cpu_seconds: f64,
    pub wakeups: u64,
}

#[cfg(target_os = "macos")]
pub(crate) fn read_macos_pid_rusage(pid: libc::pid_t) -> Result<MacosPidRusage, i32> {
    if pid <= 0 {
        return Err(libc::EINVAL);
    }
    let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
    let ptr = &mut info as *mut libc::rusage_info_v2 as *mut libc::rusage_info_t;
    let rc = unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, ptr) };
    if rc != 0 {
        let err = std::io::Error::last_os_error()
            .raw_os_error()
            .unwrap_or(libc::ESRCH);
        return Err(err);
    }
    Ok(MacosPidRusage {
        memory_bytes: accumulate_rusage_footprint(info.ri_phys_footprint, info.ri_resident_size),
        cpu_seconds: rusage_cpu_seconds(info.ri_user_time, info.ri_system_time),
        wakeups: info
            .ri_pkg_idle_wkups
            .saturating_add(info.ri_interrupt_wkups),
    })
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct MacosWebviewPidStore {
    last_replace_gen: u64,
    pids: Vec<libc::pid_t>,
}

#[cfg(target_os = "macos")]
fn push_valid_pid(pids: &mut Vec<libc::pid_t>, pid: libc::pid_t, self_pid: libc::pid_t) {
    if pid > 0
        && pid != self_pid
        && pids.len() < MAX_MACOS_WEBVIEW_PIDS
        && !pids.contains(&pid)
    {
        pids.push(pid);
    }
}

#[cfg(target_os = "macos")]
fn merge_macos_webview_pids(
    target: &mut Vec<libc::pid_t>,
    incoming: &[libc::pid_t],
    self_pid: libc::pid_t,
) {
    for &pid in incoming {
        push_valid_pid(target, pid, self_pid);
    }
}

#[cfg(target_os = "macos")]
fn replace_macos_webview_pids(
    target: &mut Vec<libc::pid_t>,
    incoming: &[libc::pid_t],
    self_pid: libc::pid_t,
) {
    target.clear();
    merge_macos_webview_pids(target, incoming, self_pid);
}

#[cfg(target_os = "macos")]
impl MacosWebviewPidStore {
    fn commit_sweep(
        &mut self,
        gen: u64,
        complete_all: bool,
        collected: &[libc::pid_t],
        self_pid: libc::pid_t,
    ) {
        if complete_all && gen >= self.last_replace_gen {
            self.last_replace_gen = gen;
            replace_macos_webview_pids(&mut self.pids, collected, self_pid);
        } else {
            merge_macos_webview_pids(&mut self.pids, collected, self_pid);
        }
    }

    fn prune(&mut self, dead: &[libc::pid_t]) {
        if !dead.is_empty() {
            self.pids.retain(|pid| !dead.contains(pid));
        }
    }
}

#[cfg(target_os = "macos")]
fn macos_webview_pid_store() -> &'static Mutex<MacosWebviewPidStore> {
    static STORE: OnceLock<Mutex<MacosWebviewPidStore>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(MacosWebviewPidStore::default()))
}

#[cfg(target_os = "macos")]
fn macos_webview_pids_is_empty() -> bool {
    macos_webview_pid_store()
        .lock()
        .map(|g| g.pids.is_empty())
        .unwrap_or(true)
}

#[cfg(target_os = "macos")]
fn snapshot_macos_webview_pids() -> Vec<libc::pid_t> {
    macos_webview_pid_store()
        .lock()
        .map(|g| g.pids.clone())
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn commit_macos_webview_pid_sweep(
    gen: u64,
    complete_all: bool,
    collected: &[libc::pid_t],
    self_pid: libc::pid_t,
) {
    if let Ok(mut guard) = macos_webview_pid_store().lock() {
        guard.commit_sweep(gen, complete_all, collected, self_pid);
    }
}

#[cfg(target_os = "macos")]
fn prune_macos_webview_pids(dead: &[libc::pid_t]) {
    if dead.is_empty() {
        return;
    }
    if let Ok(mut guard) = macos_webview_pid_store().lock() {
        guard.prune(dead);
    }
}

#[cfg(target_os = "macos")]
fn extract_macos_wkwebview_pids(
    wk: &objc2_web_kit::WKWebView,
    self_pid: libc::pid_t,
) -> Vec<libc::pid_t> {
    use objc2::runtime::NSObjectProtocol;
    use objc2::{msg_send, sel};

    let mut out = Vec::with_capacity(2);
    // SAFETY: `wk` is a live `WKWebView` accessed on the macOS main thread inside
    // `with_webview`. Both selectors are guarded by `respondsToSelector:` and return
    // `pid_t` (`i16@0:8`). Do NOT call `_networkProcessIdentifier`: WebKit traps with
    // SIGTRAP if no network process has been launched yet.
    if wk.respondsToSelector(sel!(_webProcessIdentifier)) {
        let pid: libc::pid_t = unsafe { msg_send![wk, _webProcessIdentifier] };
        push_valid_pid(&mut out, pid, self_pid);
    }
    if wk.respondsToSelector(sel!(_gpuProcessIdentifier)) {
        let pid: libc::pid_t = unsafe { msg_send![wk, _gpuProcessIdentifier] };
        push_valid_pid(&mut out, pid, self_pid);
    }
    out
}

#[cfg(target_os = "macos")]
fn dispatch_macos_webview_pid_sweep(
    app: &AppHandle,
    done_tx: Option<tokio::sync::oneshot::Sender<()>>,
) -> bool {
    use std::sync::atomic::{AtomicU64, AtomicUsize};
    use std::sync::Arc;

    static SWEEP_GEN: AtomicU64 = AtomicU64::new(1);

    let gen = SWEEP_GEN.fetch_add(1, Ordering::AcqRel);
    let self_pid = std::process::id() as libc::pid_t;
    let webviews: Vec<tauri::Webview> = app.webviews().into_values().collect();
    if webviews.is_empty() {
        commit_macos_webview_pid_sweep(gen, true, &[], self_pid);
        if let Some(tx) = done_tx {
            let _ = tx.send(());
        }
        return false;
    }

    struct SweepState {
        gen: u64,
        self_pid: libc::pid_t,
        collected: Mutex<Vec<libc::pid_t>>,
        pending: AtomicUsize,
        complete_all: AtomicBool,
        done_tx: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    }

    impl SweepState {
        fn finish_one(&self, ran: bool) {
            if !ran {
                self.complete_all.store(false, Ordering::Release);
            }
            if self.pending.fetch_sub(1, Ordering::AcqRel) == 1 {
                let collected = self
                    .collected
                    .lock()
                    .map(|g| g.clone())
                    .unwrap_or_default();
                let is_complete = self.complete_all.load(Ordering::Acquire);
                commit_macos_webview_pid_sweep(self.gen, is_complete, &collected, self.self_pid);
                if let Some(tx) = self.done_tx.lock().ok().and_then(|mut g| g.take()) {
                    let _ = tx.send(());
                }
            }
        }
    }

    struct SweepTicket {
        state: Arc<SweepState>,
        ran: bool,
    }

    impl SweepTicket {
        fn mark_ran(&mut self) {
            self.ran = true;
        }
    }

    impl Drop for SweepTicket {
        fn drop(&mut self) {
            self.state.finish_one(self.ran);
        }
    }

    let state = Arc::new(SweepState {
        gen,
        self_pid,
        collected: Mutex::new(Vec::new()),
        // Start with a registration sentinel so early completions cannot commit before
        // every webview has been queued.
        pending: AtomicUsize::new(1),
        complete_all: AtomicBool::new(true),
        done_tx: Mutex::new(done_tx),
    });

    let mut dispatched = 0usize;
    for webview in webviews {
        state.pending.fetch_add(1, Ordering::AcqRel);
        let mut ticket = SweepTicket {
            state: Arc::clone(&state),
            ran: false,
        };
        let res = webview.with_webview(move |platform| {
            let p = platform.inner();
            if p.is_null() || objc2::MainThreadMarker::new().is_none() {
                return;
            }
            // SAFETY: wry's WKWebView pointer on the macOS main thread.
            let wk = unsafe { &*(p as *const objc2_web_kit::WKWebView) };
            let pids = extract_macos_wkwebview_pids(wk, ticket.state.self_pid);
            if let Ok(mut guard) = ticket.state.collected.lock() {
                merge_macos_webview_pids(&mut guard, &pids, ticket.state.self_pid);
            }
            ticket.mark_ran();
        });
        if res.is_ok() {
            dispatched += 1;
        }
    }

    // Release registration sentinel. If zero dispatches succeeded, mark incomplete so we
    // never wipe valid cached PIDs on transient dispatch failure.
    state.finish_one(dispatched > 0);
    dispatched > 0
}

#[cfg(target_os = "macos")]
async fn refresh_macos_webview_pids_async(app: &AppHandle) {
    let (tx, rx) = tokio::sync::oneshot::channel();
    if dispatch_macos_webview_pid_sweep(app, Some(tx)) {
        let _ = tokio::time::timeout(
            std::time::Duration::from_millis(MACOS_WEBVIEW_PID_REFRESH_TIMEOUT_MS),
            rx,
        )
        .await;
    }
}

/// Triggers a non-blocking refresh of tracked macOS `WKWebView` helper process PIDs
/// (`WebKit.WebContent` and `WebKit.GPU`) via the main thread. No-op on other OSes.
pub fn refresh_macos_webview_pids(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let _ = dispatch_macos_webview_pid_sweep(app, None);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

#[cfg(target_os = "macos")]
fn process_usage() -> ProcessUsage {
    let mut out = ProcessUsage::default();
    let self_pid = unsafe { libc::getpid() };
    unsafe {
        let mut ru: libc::rusage = std::mem::zeroed();
        if libc::getrusage(libc::RUSAGE_SELF, &mut ru) == 0 {
            let t = |tv: libc::timeval| tv.tv_sec as f64 + tv.tv_usec as f64 / 1e6;
            out.cpu_seconds = t(ru.ru_utime) + t(ru.ru_stime);
        }
        let mut info: libc::rusage_info_v2 = std::mem::zeroed();
        let ptr = &mut info as *mut libc::rusage_info_v2 as *mut libc::rusage_info_t;
        if libc::proc_pid_rusage(self_pid, libc::RUSAGE_INFO_V2, ptr) == 0 {
            out.rss_bytes = info.ri_resident_size;
            out.footprint_bytes = Some(info.ri_phys_footprint);
            out.wakeups = Some(
                info.ri_pkg_idle_wkups
                    .saturating_add(info.ri_interrupt_wkups),
            );
        }
    }

    let tracked_pids = snapshot_macos_webview_pids();
    if !tracked_pids.is_empty() {
        let mut wv_bytes = 0u64;
        let mut wv_cpu_seconds = 0.0f64;
        let mut wv_wakeups = 0u64;
        let mut found_any = false;
        let mut dead_pids = Vec::new();
        for pid in tracked_pids {
            if pid <= 0 || pid == self_pid {
                dead_pids.push(pid);
                continue;
            }
            match read_macos_pid_rusage(pid) {
                Ok(sample) => {
                    found_any = true;
                    wv_bytes = wv_bytes.saturating_add(sample.memory_bytes);
                    wv_cpu_seconds += sample.cpu_seconds;
                    wv_wakeups = wv_wakeups.saturating_add(sample.wakeups);
                }
                Err(err) => {
                    if err != libc::EINTR {
                        dead_pids.push(pid);
                    }
                }
            }
        }
        prune_macos_webview_pids(&dead_pids);
        if found_any {
            out.webview_bytes = Some(wv_bytes);
            out.cpu_seconds += wv_cpu_seconds;
            out.wakeups = Some(out.wakeups.unwrap_or(0).saturating_add(wv_wakeups));
        }
    }
    out
}

#[cfg(windows)]
fn process_usage() -> ProcessUsage {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, GetProcessTimes, OpenProcess,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    fn memory(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<(u64, u64)> {
        unsafe {
            let mut pmc: PROCESS_MEMORY_COUNTERS_EX = std::mem::zeroed();
            pmc.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
            let ok = K32GetProcessMemoryInfo(handle, &mut pmc as *mut _ as *mut _, pmc.cb);
            (ok != 0).then_some((pmc.WorkingSetSize as u64, pmc.PrivateUsage as u64))
        }
    }

    let mut out = ProcessUsage::default();
    unsafe {
        let me = GetCurrentProcess();
        if let Some((ws, private)) = memory(me) {
            out.rss_bytes = ws;
            out.footprint_bytes = Some(private);
        }
        let mut c: FILETIME = std::mem::zeroed();
        let mut e: FILETIME = std::mem::zeroed();
        let mut k: FILETIME = std::mem::zeroed();
        let mut u: FILETIME = std::mem::zeroed();
        if GetProcessTimes(me, &mut c, &mut e, &mut k, &mut u) != 0 {
            let secs = |f: FILETIME| {
                ((u64::from(f.dwHighDateTime) << 32) | u64::from(f.dwLowDateTime)) as f64 / 1e7
            };
            out.cpu_seconds = secs(k) + secs(u);
        }
        // WebView2 runs in msedgewebview2.exe processes below ours.
        let snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if snap != INVALID_HANDLE_VALUE {
            let mut procs: Vec<(u32, u32)> = Vec::new();
            let mut entry: PROCESSENTRY32W = std::mem::zeroed();
            entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
            if Process32FirstW(snap, &mut entry) != 0 {
                loop {
                    procs.push((entry.th32ProcessID, entry.th32ParentProcessID));
                    if Process32NextW(snap, &mut entry) == 0 {
                        break;
                    }
                }
            }
            CloseHandle(snap);
            let mut ours = vec![GetCurrentProcessId()];
            let mut i = 0;
            while i < ours.len() && ours.len() < 64 {
                let parent = ours[i];
                for (pid, ppid) in &procs {
                    if *ppid == parent && *pid != parent && !ours.contains(pid) {
                        ours.push(*pid);
                    }
                }
                i += 1;
            }
            let mut total = 0u64;
            for pid in ours.iter().skip(1) {
                let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, *pid);
                if !h.is_null() {
                    if let Some((ws, _)) = memory(h) {
                        total += ws;
                    }
                    CloseHandle(h);
                }
            }
            out.webview_bytes = Some(total);
        }
    }
    out
}

/// Soft memory-pressure threshold (MiB) for WebView RSS or process footprint that prompts
/// gentle frontend idle-cache trimming (`pocket:memory-pressure`, `level: "soft"`).
const WEBVIEW_MEMORY_SOFT_PRESSURE_MB: u64 = 500;
/// Hard memory-pressure threshold (MiB) for WebView RSS or process footprint that triggers
/// aggressive frontend background-tab & idle-cache eviction (`pocket:memory-pressure`, `level: "hard"`).
const WEBVIEW_MEMORY_PRESSURE_MB: u64 = 700;
/// Hysteresis recovery threshold (MiB): once pressure has fired, emit
/// `pocket:memory-pressure-clear` only after peak memory drops strictly below this level.
const WEBVIEW_MEMORY_RECOVER_MB: u64 = 420;
#[cfg_attr(any(target_os = "macos", windows), allow(dead_code))]
const MAX_LINUX_PROC_DESCENDANTS: usize = 128;

/// Classifies dual-tier memory pressure from WebView and host process footprint (MiB).
pub(crate) fn classify_memory_pressure(
    wv_mb: Option<u64>,
    footprint_mb: u64,
) -> Option<&'static str> {
    let peak = wv_mb.unwrap_or(0).max(footprint_mb);
    if peak >= WEBVIEW_MEMORY_PRESSURE_MB {
        Some("hard")
    } else if peak >= WEBVIEW_MEMORY_SOFT_PRESSURE_MB {
        Some("soft")
    } else {
        None
    }
}

pub(crate) fn memory_pressure_threshold_mb(level: &str) -> u64 {
    if level == "hard" {
        WEBVIEW_MEMORY_PRESSURE_MB
    } else {
        WEBVIEW_MEMORY_SOFT_PRESSURE_MB
    }
}

/// Hysteresis recovery predicate: clears an active memory-pressure state only when peak memory
/// drops strictly below `WEBVIEW_MEMORY_RECOVER_MB`.
pub(crate) fn should_clear_memory_pressure(
    was_pressured: bool,
    wv_mb: Option<u64>,
    footprint_mb: u64,
) -> bool {
    let peak = wv_mb.unwrap_or(0).max(footprint_mb);
    was_pressured && peak < WEBVIEW_MEMORY_RECOVER_MB
}

#[cfg_attr(any(target_os = "macos", windows), allow(dead_code))]
pub(crate) fn parse_proc_statm_rss_bytes(statm: &str, page_size: u64) -> u64 {
    let pages: u64 = statm
        .split_whitespace()
        .nth(1)
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    pages.saturating_mul(page_size)
}

/// Parses `(ppid, utime + stime ticks, comm)` from a Linux `/proc/<pid>/stat` line.
/// Uses `rfind(')')` so process names containing spaces or parentheses never shift field indices.
#[cfg_attr(any(target_os = "macos", windows), allow(dead_code))]
pub(crate) fn parse_proc_stat_fields(stat: &str) -> Option<(u32, u64, String)> {
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if close <= open {
        return None;
    }
    let comm = stat[open + 1..close].to_string();
    let rest: Vec<&str> = stat[close + 1..].split_whitespace().collect();
    // After `)`, fields are: [0]=state, [1]=ppid, ..., [11]=utime, [12]=stime.
    if rest.len() <= 12 {
        return None;
    }
    let ppid = rest[1].parse::<u32>().ok()?;
    let utime = rest[11].parse::<u64>().unwrap_or(0);
    let stime = rest[12].parse::<u64>().unwrap_or(0);
    Some((ppid, utime.saturating_add(stime), comm))
}

#[cfg_attr(any(target_os = "macos", windows), allow(dead_code))]
pub(crate) fn is_linux_webview_comm(comm: &str) -> bool {
    let low = comm.to_ascii_lowercase();
    low.contains("webkit") || low.contains("wpe") || low.contains("bwrap")
}

/// Walks descendant PIDs of `root_pid` (breadth-first, cycle-safe) and sums
/// `(webview_rss_bytes, descendant_cpu_ticks)` across Linux WebKit2GTK child processes.
#[cfg_attr(any(target_os = "macos", windows), allow(dead_code))]
pub(crate) fn sum_linux_descendant_webview_usage(
    root_pid: u32,
    procs: &[(u32, u32, String, u64, u64)],
) -> (u64, u64) {
    let mut visited = vec![root_pid];
    let mut idx = 0usize;
    let mut webview_rss = 0u64;
    let mut webview_ticks = 0u64;
    while idx < visited.len() && visited.len() < MAX_LINUX_PROC_DESCENDANTS {
        let parent = visited[idx];
        idx += 1;
        for (pid, ppid, comm, rss_bytes, ticks) in procs {
            if *ppid == parent && *pid != parent && !visited.contains(pid) {
                if visited.len() >= MAX_LINUX_PROC_DESCENDANTS {
                    break;
                }
                visited.push(*pid);
                if is_linux_webview_comm(comm) {
                    webview_rss = webview_rss.saturating_add(*rss_bytes);
                    webview_ticks = webview_ticks.saturating_add(*ticks);
                }
            }
        }
    }
    (webview_rss, webview_ticks)
}

#[cfg(all(not(target_os = "macos"), not(windows)))]
fn process_usage() -> ProcessUsage {
    let mut out = ProcessUsage::default();
    let page_size = unsafe {
        let sz = libc::sysconf(libc::_SC_PAGESIZE);
        if sz > 0 { sz as u64 } else { 4096 }
    };
    let clk_tck = unsafe {
        let tck = libc::sysconf(libc::_SC_CLK_TCK);
        if tck > 0 { tck as f64 } else { 100.0 }
    };
    if let Ok(s) = std::fs::read_to_string("/proc/self/statm") {
        out.rss_bytes = parse_proc_statm_rss_bytes(&s, page_size);
    }
    let self_ticks = std::fs::read_to_string("/proc/self/stat")
        .ok()
        .and_then(|s| parse_proc_stat_fields(&s))
        .map(|(_, ticks, _)| ticks)
        .unwrap_or(0);

    let mut procs: Vec<(u32, u32, String, u64, u64)> = Vec::new();
    if let Ok(entries) = std::fs::read_dir("/proc") {
        for entry in entries.flatten() {
            let Some(pid) = entry
                .file_name()
                .to_str()
                .and_then(|name| name.parse::<u32>().ok())
            else {
                continue;
            };
            let stat_path = entry.path().join("stat");
            let Ok(stat_raw) = std::fs::read_to_string(&stat_path) else {
                continue;
            };
            let Some((ppid, ticks, comm)) = parse_proc_stat_fields(&stat_raw) else {
                continue;
            };
            let rss_bytes = if is_linux_webview_comm(&comm) {
                std::fs::read_to_string(entry.path().join("statm"))
                    .map(|m| parse_proc_statm_rss_bytes(&m, page_size))
                    .unwrap_or(0)
            } else {
                0
            };
            procs.push((pid, ppid, comm, rss_bytes, ticks));
        }
    }
    let (wv_rss, wv_ticks) = sum_linux_descendant_webview_usage(std::process::id(), &procs);
    out.webview_bytes = Some(wv_rss);
    out.cpu_seconds = (self_ticks.saturating_add(wv_ticks)) as f64 / clk_tck;
    out
}

/// (free, total) bytes of the volume holding `p`.
#[cfg(unix)]
fn disk_space(p: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(p.as_os_str().as_bytes()).ok()?;
    unsafe {
        let mut st: libc::statvfs = std::mem::zeroed();
        if libc::statvfs(c.as_ptr(), &mut st) != 0 {
            return None;
        }
        let frsize = st.f_frsize as u64;
        Some((st.f_bavail as u64 * frsize, st.f_blocks as u64 * frsize))
    }
}

#[cfg(windows)]
fn disk_space(p: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = p
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut free = 0u64;
    let mut total = 0u64;
    let ok =
        unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, &mut total, std::ptr::null_mut()) };
    (ok != 0).then_some((free, total))
}

#[cfg(target_os = "macos")]
mod power {
    use core_foundation::base::{CFType, CFTypeRef, TCFType};
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "IOKit", kind = "framework")]
    extern "C" {
        fn IOPSCopyPowerSourcesInfo() -> CFTypeRef;
        fn IOPSGetProvidingPowerSourceType(snapshot: CFTypeRef) -> CFStringRef;
    }

    pub fn on_battery() -> Option<bool> {
        unsafe {
            let snap = IOPSCopyPowerSourcesInfo();
            if snap.is_null() {
                return None;
            }
            let snap = CFType::wrap_under_create_rule(snap);
            let kind = IOPSGetProvidingPowerSourceType(snap.as_CFTypeRef());
            if kind.is_null() {
                return None;
            }
            let kind = CFString::wrap_under_get_rule(kind).to_string();
            Some(kind == "Battery Power")
        }
    }

    pub fn system_low_power() -> Option<bool> {
        let info = objc2_foundation::NSProcessInfo::processInfo();
        Some(info.isLowPowerModeEnabled())
    }
}

#[cfg(windows)]
mod power {
    use windows_sys::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};

    fn status() -> Option<SYSTEM_POWER_STATUS> {
        unsafe {
            let mut s: SYSTEM_POWER_STATUS = std::mem::zeroed();
            (GetSystemPowerStatus(&mut s) != 0).then_some(s)
        }
    }

    pub fn on_battery() -> Option<bool> {
        // ACLineStatus: 0 offline (battery), 1 online, 255 unknown.
        status().and_then(|s| match s.ACLineStatus {
            0 => Some(true),
            1 => Some(false),
            _ => None,
        })
    }

    pub fn system_low_power() -> Option<bool> {
        // SystemStatusFlag 1: battery saver is on.
        status().map(|s| s.SystemStatusFlag == 1)
    }
}

#[cfg(all(not(target_os = "macos"), not(windows)))]
mod power {
    pub fn on_battery() -> Option<bool> {
        None
    }
    pub fn system_low_power() -> Option<bool> {
        None
    }
}

/// Size of everything under `dir`, stopping after `limit` entries so a huge cache never stalls.
pub fn dir_size(dir: &Path, limit: usize) -> u64 {
    let mut total = 0u64;
    let mut seen = 0usize;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for entry in rd.flatten() {
            seen += 1;
            if seen > limit {
                return total;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(entry.path());
            } else {
                total += meta.len();
            }
        }
    }
    total
}

struct Last {
    at: Instant,
    cpu: f64,
    wakeups: Option<u64>,
}

fn last() -> &'static Mutex<Option<Last>> {
    static L: OnceLock<Mutex<Option<Last>>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(None))
}

/// Separate delta tracker for the 60s background telemetry pulse so UI `resource_usage` polls
/// (e.g. Settings Resources pane) never corrupt background CPU/wakeup rate windows.
fn telemetry_last() -> &'static Mutex<Option<Last>> {
    static TL: OnceLock<Mutex<Option<Last>>> = OnceLock::new();
    TL.get_or_init(|| Mutex::new(None))
}

#[derive(Clone, Copy)]
struct CachedDirSizes {
    at: Instant,
    log_bytes: u64,
    cache_bytes: u64,
    browser_data_bytes: u64,
}

fn dir_size_cache() -> &'static Mutex<Option<CachedDirSizes>> {
    static C: OnceLock<Mutex<Option<CachedDirSizes>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(None))
}

/// Clears the cached Settings directory-size scan (called after `clear_caches`).
pub fn invalidate_dir_size_cache() {
    if let Ok(mut g) = dir_size_cache().lock() {
        *g = None;
    }
}

fn read_dir_sizes_cached(app: &AppHandle) -> (u64, u64, u64) {
    let ttl = std::time::Duration::from_secs(crate::energy::RESOURCE_DIR_SIZE_CACHE_TTL_SECS);
    if let Ok(g) = dir_size_cache().lock() {
        if let Some(entry) = *g {
            if entry.at.elapsed() < ttl {
                return (entry.log_bytes, entry.cache_bytes, entry.browser_data_bytes);
            }
        }
    }
    let (cache, browser) = data_dirs(app);
    let log_bytes = crate::logging::log_dir()
        .map(|d| dir_size(&d, 100))
        .unwrap_or(0);
    let cache_bytes = cache.map(|d| dir_size(&d, 20_000)).unwrap_or(0);
    let browser_data_bytes = browser.map(|d| dir_size(&d, 20_000)).unwrap_or(0);
    if let Ok(mut g) = dir_size_cache().lock() {
        *g = Some(CachedDirSizes {
            at: Instant::now(),
            log_bytes,
            cache_bytes,
            browser_data_bytes,
        });
    }
    (log_bytes, cache_bytes, browser_data_bytes)
}

/// Lightweight zero-disk-I/O power & visibility snapshot for frontend energy gating.
pub fn power_state() -> crate::energy::PowerState {
    let cfg = crate::config::native();
    let on_battery = power::on_battery();
    let system_low_power = power::system_low_power();
    crate::energy::PowerState {
        on_battery,
        system_low_power,
        low_power: low_power_active(&cfg.low_power, on_battery, system_low_power),
        window_visible: window_visible(),
        window_focused: crate::energy::window_focused(),
    }
}

pub fn low_power_active(setting: &str, on_battery: Option<bool>, system_low: Option<bool>) -> bool {
    match setting {
        "on" => true,
        "off" => false,
        _ => on_battery == Some(true) || system_low == Some(true),
    }
}

fn data_dirs(app: &AppHandle) -> (Option<PathBuf>, Option<PathBuf>) {
    (
        app.path().app_cache_dir().ok(),
        crate::browser::data_dir(app),
    )
}

pub fn usage(app: &AppHandle) -> Usage {
    usage_inner(app, true, true, last())
}

/// Slim telemetry snapshot used by the 60s background pulse: skips `dir_size` filesystem
/// traversals (0 disk walks) and uses its own dedicated CPU/wakeup delta window.
pub(crate) fn pulse_usage(app: &AppHandle) -> Usage {
    usage_inner(app, false, false, telemetry_last())
}

fn usage_inner(
    app: &AppHandle,
    trigger_pid_refresh: bool,
    include_dir_sizes: bool,
    delta_slot: &Mutex<Option<Last>>,
) -> Usage {
    #[cfg(target_os = "macos")]
    if trigger_pid_refresh {
        refresh_macos_webview_pids(app);
    }
    #[cfg(not(target_os = "macos"))]
    let _ = trigger_pid_refresh;
    let process = process_usage();
    let now = Instant::now();
    let (cpu_percent, wakeups_per_sec) = {
        let mut guard = delta_slot.lock().ok();
        let prev = guard.as_mut().and_then(|g| g.take());
        let out = match prev {
            Some(p) => {
                let dt = now.duration_since(p.at).as_secs_f64();
                if dt > 0.2 {
                    let cpu = ((process.cpu_seconds - p.cpu) / dt * 100.0).max(0.0);
                    let wk = match (process.wakeups, p.wakeups) {
                        (Some(a), Some(b)) => Some(a.saturating_sub(b) as f64 / dt),
                        _ => None,
                    };
                    (
                        Some((cpu * 10.0).round() / 10.0),
                        wk.map(|w| (w * 10.0).round() / 10.0),
                    )
                } else {
                    (None, None)
                }
            }
            None => (None, None),
        };
        if let Some(g) = guard.as_mut() {
            **g = Some(Last {
                at: now,
                cpu: process.cpu_seconds,
                wakeups: process.wakeups,
            });
        }
        out
    };
    let cfg = crate::config::native();
    let disk = if include_dir_sizes {
        let base = app
            .path()
            .app_data_dir()
            .ok()
            .or_else(|| app.path().app_cache_dir().ok());
        base.as_deref().and_then(|p| {
            let mut probe = p.to_path_buf();
            while !probe.exists() {
                if !probe.pop() {
                    break;
                }
            }
            disk_space(&probe)
        })
    } else {
        None
    };
    let on_battery = power::on_battery();
    let system_low_power = power::system_low_power();
    let mut warnings = Vec::new();
    let mem =
        process.footprint_bytes.unwrap_or(process.rss_bytes) + process.webview_bytes.unwrap_or(0);
    if mem > cfg.memory_warn_mb * 1024 * 1024 {
        warnings.push(format!(
            "Herdr Pocket 占用内存约 {} MB，超过了你设的 {} MB",
            mem / 1024 / 1024,
            cfg.memory_warn_mb
        ));
    }
    if let Some((free, _)) = disk {
        if free < cfg.disk_warn_gb * 1024 * 1024 * 1024 {
            warnings.push(format!(
                "磁盘剩余空间约 {:.1} GB，低于 {} GB",
                free as f64 / 1e9,
                cfg.disk_warn_gb
            ));
        }
    }
    let linux_env_warnings = {
        #[cfg(target_os = "linux")]
        {
            let found = crate::linux_env::collect_current_linux_webkit_env_warnings();
            append_linux_env_warnings(&mut warnings, &found);
            found
        }
        #[cfg(not(target_os = "linux"))]
        {
            Vec::new()
        }
    };
    let (log_bytes, cache_bytes, browser_data_bytes) = if include_dir_sizes {
        read_dir_sizes_cached(app)
    } else {
        (0, 0, 0)
    };
    Usage {
        process,
        cpu_percent,
        wakeups_per_sec,
        disk_free_bytes: disk.map(|d| d.0),
        disk_total_bytes: disk.map(|d| d.1),
        on_battery,
        system_low_power,
        low_power: low_power_active(&cfg.low_power, on_battery, system_low_power),
        log_bytes,
        cache_bytes,
        browser_data_bytes,
        window_visible: window_visible(),
        warnings,
        linux_env_warnings,
    }
}

pub fn snapshot_value(app: &AppHandle) -> Value {
    serde_json::to_value(usage(app)).unwrap_or(Value::Null)
}

const TELEMETRY_INTERVAL_SECS: u64 = 60;
const BYTES_PER_MIB: u64 = 1024 * 1024;

pub fn start_telemetry(app: AppHandle) {
    #[cfg(target_os = "linux")]
    {
        let env_snap = crate::linux_env::collect_current_linux_webkit_env_snapshot();
        if !env_snap.warnings.is_empty() {
            crate::logging::warn(
                "sys.resources",
                &format!(
                    "detected {} legacy Linux WebKit2GTK/glibc env var(s) causing high CPU or minor page faults",
                    env_snap.warnings.len()
                ),
                serde_json::json!({
                    "linuxWebkitEnv": env_snap,
                    "nvidiaX11Recommendation": crate::linux_env::LINUX_NVIDIA_X11_DMABUF_ADVICE,
                }),
            );
        }
    }
    tauri::async_runtime::spawn(async move {
        #[cfg(target_os = "macos")]
        refresh_macos_webview_pids_async(&app).await;

        let mut tick =
            tokio::time::interval(std::time::Duration::from_secs(TELEMETRY_INTERVAL_SECS));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        tick.tick().await;
        let mut was_pressured = false;
        let mut last_power_sig: Option<(Option<bool>, Option<bool>, bool)> = None;
        loop {
            tick.tick().await;
            #[cfg(target_os = "macos")]
            refresh_macos_webview_pids_async(&app).await;
            let app_clone = app.clone();
            let Ok(u) = tokio::task::spawn_blocking(move || pulse_usage(&app_clone)).await
            else {
                continue;
            };
            let power_sig = (u.on_battery, u.system_low_power, u.low_power);
            if last_power_sig != Some(power_sig) {
                last_power_sig = Some(power_sig);
                crate::energy::emit_power_state(
                    &app,
                    crate::energy::PowerState {
                        on_battery: u.on_battery,
                        system_low_power: u.system_low_power,
                        low_power: u.low_power,
                        window_visible: u.window_visible,
                        window_focused: crate::energy::window_focused(),
                    },
                );
                #[cfg(target_os = "macos")]
                crate::mainwin::apply_frame_rate_policy(&app);
            }
            let rss_mb = u.process.rss_bytes / BYTES_PER_MIB;
            let footprint_mb = u
                .process
                .footprint_bytes
                .map(|b| b / BYTES_PER_MIB)
                .unwrap_or(rss_mb);
            let wv_mb = u.process.webview_bytes.map(|b| b / BYTES_PER_MIB);
            let mut pulse_payload = serde_json::json!({
                "rssMb": rss_mb,
                "footprintMb": footprint_mb,
                "wvRssMb": wv_mb,
                "cpuPct": u.cpu_percent,
                "wakeupsPerSec": u.wakeups_per_sec,
                "lowPower": u.low_power,
                "windowVisible": u.window_visible,
            });
            if !u.linux_env_warnings.is_empty() {
                if let Some(obj) = pulse_payload.as_object_mut() {
                    obj.insert(
                        "linuxEnvWarnings".into(),
                        serde_json::to_value(&u.linux_env_warnings).unwrap_or(Value::Null),
                    );
                }
            }
            crate::logging::info(
                "sys.resources",
                &format!("desktop pulse mem={}MB visible={}", footprint_mb, u.window_visible),
                pulse_payload,
            );
            if let Some(level) = classify_memory_pressure(wv_mb, footprint_mb) {
                was_pressured = true;
                if level == "hard" { crate::mainwin::clear_linux_webkit_cache(&app); }
                crate::browser::reap_background_panels_on_pressure(&app, level, "telemetry");
                crate::energy::handle_memory_pressure(&app, level, "telemetry");
                let _ = app.emit(
                    "pocket:memory-pressure",
                    serde_json::json!({
                        "level": level,
                        "rssMb": rss_mb,
                        "footprintMb": footprint_mb,
                        "wvRssMb": wv_mb,
                        "thresholdMb": memory_pressure_threshold_mb(level),
                    }),
                );
            } else if should_clear_memory_pressure(was_pressured, wv_mb, footprint_mb) {
                was_pressured = false;
                crate::energy::handle_memory_pressure_clear();
                let _ = app.emit(
                    "pocket:memory-pressure-clear",
                    serde_json::json!({
                        "rssMb": rss_mb,
                        "footprintMb": footprint_mb,
                        "wvRssMb": wv_mb,
                        "recoverMb": WEBVIEW_MEMORY_RECOVER_MB,
                    }),
                );
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_linux_env_warnings_formats_actionable_chinese_messages_and_noop_when_clean() {
        let mut warnings = Vec::new();
        let clean = crate::linux_env::detect_legacy_linux_webkit_env_warnings(
            None,
            None,
            None,
            Some("1048576"),
            Some("1"),
        );
        append_linux_env_warnings(&mut warnings, &clean);
        assert!(warnings.is_empty());

        let legacy = crate::linux_env::detect_legacy_linux_webkit_env_warnings(
            Some("1"),
            Some("65536"),
            Some("/tmp/libautotrim.so"),
            Some("65536"),
            None,
        );
        append_linux_env_warnings(&mut warnings, &legacy);
        assert_eq!(warnings.len(), 4);
        assert!(warnings[0].contains("WEBKIT_DISABLE_DMABUF_RENDERER=1"));
        assert!(warnings[3].contains("1048576"));
    }

    #[test]
    fn low_power_rules() {
        assert!(low_power_active("on", Some(false), None));
        assert!(!low_power_active("off", Some(true), Some(true)));
        assert!(low_power_active("auto", Some(true), None));
        assert!(low_power_active("auto", None, Some(true)));
        assert!(!low_power_active("auto", None, None));
    }

    #[test]
    fn process_usage_reads_something() {
        let u = process_usage();
        assert!(u.rss_bytes > 0);
    }

    #[test]
    fn linux_proc_statm_and_stat_parsers_handle_spaces_and_parens() {
        assert_eq!(parse_proc_statm_rss_bytes("10000 4096 1024 0 0 0 0", 4096), 4096 * 4096);
        assert_eq!(parse_proc_statm_rss_bytes("malformed", 4096), 0);

        let line = "4242 (WebKitWeb (GPU)) S 1001 4242 1001 0 -1 4194304 1 0 0 0 120 35 0 0 20 0 4 0 999";
        let (ppid, ticks, comm) = parse_proc_stat_fields(line).expect("valid /proc/stat line");
        assert_eq!(ppid, 1001);
        assert_eq!(ticks, 155);
        assert_eq!(comm, "WebKitWeb (GPU)");
        assert!(is_linux_webview_comm(&comm));
        assert!(is_linux_webview_comm("WebKitNetworkProcess"));
        assert!(!is_linux_webview_comm("bash"));
    }

    #[test]
    fn linux_descendant_webview_usage_sums_tree_ignores_unrelated_and_survives_cycles() {
        let procs = vec![
            (100, 1, "herdr-pocket".to_string(), 100_000, 10),
            (200, 100, "WebKitWebProcess".to_string(), 512_000_000, 300),
            (201, 100, "WebKitNetworkProcess".to_string(), 64_000_000, 50),
            // Grandchild under bubblewrap sandbox
            (202, 100, "bwrap".to_string(), 4_000_000, 5),
            (203, 202, "WebKitWebProcess".to_string(), 256_000_000, 120),
            // Non-webview helper child (must not count toward webview_rss)
            (204, 100, "hc".to_string(), 12_000_000, 20),
            // Unrelated WebKit process owned by another app
            (999, 1, "WebKitWebProcess".to_string(), 900_000_000, 999),
            // Adversarial cycle between two descendants
            (300, 301, "WebKitWebProcess".to_string(), 10_000, 1),
            (301, 300, "WebKitWebProcess".to_string(), 10_000, 1),
        ];
        let (rss, ticks) = sum_linux_descendant_webview_usage(100, &procs);
        assert_eq!(rss, 512_000_000 + 64_000_000 + 4_000_000 + 256_000_000);
        assert_eq!(ticks, 300 + 50 + 5 + 120);
    }

    #[test]
    fn classify_memory_pressure_and_recovery_hysteresis_boundaries() {
        assert_eq!(classify_memory_pressure(None, 0), None);
        assert_eq!(classify_memory_pressure(Some(419), 55), None);
        assert_eq!(classify_memory_pressure(Some(499), 499), None);

        assert_eq!(classify_memory_pressure(Some(500), 55), Some("soft"));
        assert_eq!(classify_memory_pressure(Some(55), 500), Some("soft"));
        assert_eq!(classify_memory_pressure(None, 699), Some("soft"));
        assert_eq!(classify_memory_pressure(Some(699), 699), Some("soft"));
        assert_eq!(memory_pressure_threshold_mb("soft"), WEBVIEW_MEMORY_SOFT_PRESSURE_MB);

        assert_eq!(classify_memory_pressure(Some(700), 55), Some("hard"));
        assert_eq!(classify_memory_pressure(Some(55), 700), Some("hard"));
        assert_eq!(classify_memory_pressure(Some(1250), 55), Some("hard"));
        assert_eq!(classify_memory_pressure(None, 700), Some("hard"));
        assert_eq!(memory_pressure_threshold_mb("hard"), WEBVIEW_MEMORY_PRESSURE_MB);

        assert!(!should_clear_memory_pressure(false, Some(100), 50));
        assert!(!should_clear_memory_pressure(true, Some(499), 50));
        assert!(!should_clear_memory_pressure(true, Some(420), 50));
        assert!(!should_clear_memory_pressure(true, Some(100), 420));
        assert!(should_clear_memory_pressure(true, Some(419), 55));
        assert!(should_clear_memory_pressure(true, None, 419));
    }

    #[test]
    fn accumulate_rusage_footprint_prefers_phys_footprint_with_rss_fallback() {
        assert_eq!(accumulate_rusage_footprint(256_000_000, 400_000_000), 256_000_000);
        assert_eq!(accumulate_rusage_footprint(512_000_000, 128_000_000), 512_000_000);
        assert_eq!(accumulate_rusage_footprint(0, 320_000_000), 320_000_000);
        assert_eq!(accumulate_rusage_footprint(0, 0), 0);
    }

    #[test]
    fn mach_ticks_to_seconds_handles_apple_silicon_intel_zero_and_large_ticks() {
        // Apple Silicon 24 MHz clock: numer = 125, denom = 3 -> 24_000_000 ticks == 1.0 s.
        assert!((mach_ticks_to_seconds(24_000_000, 125, 3) - 1.0).abs() < 1e-9);
        // Intel 1 GHz clock: numer = 1, denom = 1 -> 1_000_000_000 ticks == 1.0 s.
        assert!((mach_ticks_to_seconds(1_000_000_000, 1, 1) - 1.0).abs() < 1e-9);
        assert_eq!(mach_ticks_to_seconds(0, 125, 3), 0.0);
        assert_eq!(mach_ticks_to_seconds(1_000, 0, 3), 0.0);
        assert_eq!(mach_ticks_to_seconds(1_000, 125, 0), 0.0);

        let huge = mach_ticks_to_seconds(u64::MAX / 2, 125, 3);
        assert!(huge.is_finite() && huge > 1e11);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_webview_pid_store_dedups_caps_replaces_and_prunes() {
        let self_pid: libc::pid_t = 1000;
        let mut store = MacosWebviewPidStore::default();

        // Full sweep deduplicates, drops <= 0 and self_pid, and caps at MAX_MACOS_WEBVIEW_PIDS.
        let mut incoming = vec![-1, 0, self_pid, 2001, 2002, 2001];
        for extra in 3000..(3000 + MAX_MACOS_WEBVIEW_PIDS as libc::pid_t + 10) {
            incoming.push(extra);
        }
        store.commit_sweep(2, true, &incoming, self_pid);
        assert_eq!(store.pids.len(), MAX_MACOS_WEBVIEW_PIDS);
        assert!(!store.pids.contains(&0));
        assert!(!store.pids.contains(&-1));
        assert!(!store.pids.contains(&self_pid));
        assert_eq!(store.pids[0], 2001);
        assert_eq!(store.pids[1], 2002);

        // Newer full sweep replaces stale closed-tab PIDs.
        store.commit_sweep(3, true, &[2001, 2003], self_pid);
        assert_eq!(store.pids, vec![2001, 2003]);

        // Older out-of-order full sweep cannot clobber newer state (merges only).
        store.commit_sweep(1, true, &[2004], self_pid);
        assert_eq!(store.pids, vec![2001, 2003, 2004]);

        // Incomplete sweep merges without wiping existing healthy PIDs.
        store.commit_sweep(4, false, &[2005], self_pid);
        assert_eq!(store.pids, vec![2001, 2003, 2004, 2005]);

        // Prune removes dead PIDs returned by ESRCH.
        store.prune(&[2003, 2004]);
        assert_eq!(store.pids, vec![2001, 2005]);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_rusage_cpu_matches_getrusage_and_reads_nonzero_self_memory() {
        // Burn a small amount of deterministic user CPU so both counters are clearly non-zero.
        let mut acc: u64 = 0;
        for i in 1..=2_000_000u64 {
            acc = acc.wrapping_add(i.wrapping_mul(31));
        }
        std::hint::black_box(acc);

        let self_pid = unsafe { libc::getpid() };
        let sample = read_macos_pid_rusage(self_pid).expect("proc_pid_rusage on self succeeds");
        assert!(sample.memory_bytes > 0, "expected non-zero self memory");

        let mut ru: libc::rusage = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut ru) }, 0);
        let getrusage_secs = (ru.ru_utime.tv_sec as f64 + ru.ru_utime.tv_usec as f64 / 1e6)
            + (ru.ru_stime.tv_sec as f64 + ru.ru_stime.tv_usec as f64 / 1e6);

        let mut info: libc::rusage_info_v2 = unsafe { std::mem::zeroed() };
        let ptr = &mut info as *mut libc::rusage_info_v2 as *mut libc::rusage_info_t;
        assert_eq!(
            unsafe { libc::proc_pid_rusage(self_pid, libc::RUSAGE_INFO_V2, ptr) },
            0
        );
        let (numer, denom) = macos_mach_timebase();
        let converted_secs =
            mach_ticks_to_seconds(info.ri_user_time.saturating_add(info.ri_system_time), numer, denom);
        let diff = (converted_secs - getrusage_secs).abs();
        let tolerance = (getrusage_secs * 0.25).max(0.05);
        assert!(
            diff <= tolerance,
            "mach_ticks_to_seconds ({converted_secs:.6}s, timebase={numer}/{denom}) diverged from getrusage ({getrusage_secs:.6}s) by {diff:.6}s"
        );
        assert!(sample.cpu_seconds > 0.0);

        // Invalid / non-existent PIDs fail cleanly so caller can prune stale entries.
        assert_eq!(read_macos_pid_rusage(0), Err(libc::EINVAL));
        assert_eq!(read_macos_pid_rusage(-5), Err(libc::EINVAL));
        assert!(read_macos_pid_rusage(i32::MAX).is_err());
    }

    #[test]
    fn dual_tier_memory_pressure_hysteresis_lifecycle_never_flaps() {
        let samples: &[(Option<u64>, u64)] = &[
            (Some(120), 55),
            (Some(499), 55),
            (Some(500), 55),  // soft
            (Some(620), 55),  // soft
            (Some(450), 55),  // hysteresis hold (no clear)
            (Some(700), 55),  // hard
            (Some(1250), 55), // hard
            (Some(680), 55),  // soft
            (Some(420), 55),  // exact recover boundary (no clear)
            (Some(419), 55),  // clear!
            (Some(380), 55),  // already clear (no duplicate clear)
            (Some(510), 55),  // soft again
            (Some(200), 55),  // clear again!
        ];
        let mut was_pressured = false;
        let mut events: Vec<&'static str> = Vec::new();
        for &(wv_mb, footprint_mb) in samples {
            if let Some(level) = classify_memory_pressure(wv_mb, footprint_mb) {
                was_pressured = true;
                events.push(level);
            } else if should_clear_memory_pressure(was_pressured, wv_mb, footprint_mb) {
                was_pressured = false;
                events.push("clear");
            }
        }
        assert_eq!(
            events,
            vec!["soft", "soft", "hard", "hard", "soft", "clear", "soft", "clear"]
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_webview_pid_store_survives_concurrent_sweep_and_prune_storm() {
        use std::sync::Arc;

        let self_pid: libc::pid_t = 4242;
        let store = Arc::new(Mutex::new(MacosWebviewPidStore::default()));
        let mut handles = Vec::new();
        for tid in 0..16u64 {
            let store = Arc::clone(&store);
            handles.push(std::thread::spawn(move || {
                for step in 0..200u64 {
                    let gen = tid * 200 + step;
                    let base = ((tid * 17 + step) % 90) as libc::pid_t;
                    let batch = [
                        -1,
                        0,
                        self_pid,
                        10_000 + base,
                        10_000 + base + 1,
                        10_000 + base,
                    ];
                    let mut guard = store.lock().expect("lock not poisoned");
                    guard.commit_sweep(gen, step % 3 != 0, &batch, self_pid);
                    if step % 5 == 0 {
                        guard.prune(&[10_000 + base]);
                    }
                    assert!(guard.pids.len() <= MAX_MACOS_WEBVIEW_PIDS);
                    assert!(!guard.pids.contains(&0));
                    assert!(!guard.pids.contains(&-1));
                    assert!(!guard.pids.contains(&self_pid));
                    let mut sorted = guard.pids.clone();
                    sorted.sort_unstable();
                    sorted.dedup();
                    assert_eq!(sorted.len(), guard.pids.len(), "duplicate PIDs detected");
                }
            }));
        }
        for h in handles {
            h.join().expect("worker thread completed without panic");
        }
    }
}
