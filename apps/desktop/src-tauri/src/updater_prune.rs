//! Automatic pruning of stale installers, orphaned `.part` files, abandoned
//! staging directories (`staged`, `stage-*`), and macOS dead-PID `mnt-<pid>` mountpoints
//! inside `~/.local/state/atmamis/updates/` (or legacy `~/.local/state/herdr-pocket/updates/`).

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

/// Age threshold after which an unprotected `.part` file is pruned even while a download runs.
pub const STALE_PART_AGE: Duration = Duration::from_secs(6 * 60 * 60);
/// Age threshold after which an unprotected staging directory is pruned outside startup.
pub const STALE_STAGE_AGE: Duration = Duration::from_secs(60 * 60);
/// Maximum number of unprotected completed installers retained (newest mtime kept).
pub const MAX_RETAINED_INSTALLERS: usize = 1;
const MAX_STAGE_PRUNE_DEPTH: usize = 32;

const INSTALLER_SUFFIXES: &[&str] = &[".app.tar.gz", ".tar.gz", ".appimage", ".dmg", ".exe", ".msi", ".deb", ".zip"];
const PRERELEASE_LABELS: &[&str] = &["alpha", "beta", "rc", "pre", "preview", "dev", "canary", "nightly", "next", "snapshot"];
const PLATFORM_TOKENS: &[&str] = &[
    "macos", "darwin", "osx", "mac", "win", "win32", "win64", "windows", "linux", "ubuntu",
    "debian", "x64", "x86", "x86_64", "amd64", "arm64", "aarch64", "universal", "intel",
    "setup", "installer", "portable", "signed", "notarized", "unsigned", "debug", "release", "app",
];

pub type AbortCheck = Arc<dyn Fn() -> bool + Send + Sync>;

#[derive(Clone)]
pub struct PruneUpdatesOptions {
    pub current_version: Option<String>,
    pub preserve_names: BTreeSet<String>,
    pub download_in_flight: bool,
    pub is_startup: bool,
    pub now: SystemTime,
    pub should_abort: Option<AbortCheck>,
}

impl fmt::Debug for PruneUpdatesOptions {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PruneUpdatesOptions")
            .field("current_version", &self.current_version).field("preserve_names", &self.preserve_names)
            .field("download_in_flight", &self.download_in_flight).field("is_startup", &self.is_startup)
            .field("now", &self.now).field("has_should_abort", &self.should_abort.is_some()).finish()
    }
}

impl Default for PruneUpdatesOptions {
    fn default() -> Self {
        Self { current_version: None, preserve_names: BTreeSet::new(), download_in_flight: false, is_startup: false, now: SystemTime::now(), should_abort: None }
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PruneReport {
    pub removed_files: usize,
    pub removed_dirs: usize,
    pub freed_bytes: u64,
    pub skipped_symlinks: usize,
    pub preserved: usize,
    pub warnings: usize,
    pub aborted: bool,
}

pub fn is_valid_semver_tag(v: &str) -> bool {
    let mut parts = v.split('+').next().unwrap_or("").splitn(2, '-');
    let nums: Vec<&str> = parts.next().unwrap_or("").split('.').collect();
    if nums.len() != 3 || nums.iter().any(|n| n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit())) {
        return false;
    }
    parts.next().map_or(true, |pre| {
        !pre.is_empty() && pre.split('.').all(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    })
}

fn split_semver(raw: &str) -> (Vec<u64>, Option<&str>) {
    let mut it = raw.trim().trim_start_matches(['v', 'V']).split('+').next().unwrap_or("").splitn(2, '-');
    let nums = it.next().unwrap_or("").split('.').map(|n| n.parse::<u64>().unwrap_or(0)).collect();
    (nums, it.next().filter(|p| !p.is_empty()))
}

pub fn compare_semver_str(a: &str, b: &str) -> Ordering {
    let ((an, ap), (bn, bp)) = (split_semver(a), split_semver(b));
    for i in 0..an.len().max(bn.len()) {
        let ord = an.get(i).copied().unwrap_or(0).cmp(&bn.get(i).copied().unwrap_or(0));
        if ord != Ordering::Equal { return ord; }
    }
    match (ap, bp) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(x), Some(y)) => {
            let (xa, ya): (Vec<&str>, Vec<&str>) = (x.split('.').collect(), y.split('.').collect());
            for (xi, yi) in xa.iter().zip(ya.iter()) {
                if xi == yi { continue; }
                let x_num = !xi.is_empty() && xi.bytes().all(|b| b.is_ascii_digit());
                let y_num = !yi.is_empty() && yi.bytes().all(|b| b.is_ascii_digit());
                match (x_num, y_num) {
                    (true, true) => match xi.parse::<u64>().unwrap_or(0).cmp(&yi.parse::<u64>().unwrap_or(0)) {
                        Ordering::Equal => {}
                        ord => return ord,
                    },
                    (true, false) => return Ordering::Less,
                    (false, true) => return Ordering::Greater,
                    (false, false) => return xi.cmp(yi),
                }
            }
            xa.len().cmp(&ya.len())
        }
    }
}

pub fn is_protected_entry_name(name: &str, preserve_names: &BTreeSet<String>) -> bool {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let preserved = preserve_names.iter().any(|p| p.eq_ignore_ascii_case(name));
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let preserved = preserve_names.contains(name);
    if preserved { return true; }
    let lower = name.to_ascii_lowercase();
    lower == "relaunch.sh" || lower.starts_with("apply-update") || lower.ends_with(".lock") || lower.ends_with(".log")
}

fn strip_installer_ext(name: &str) -> Option<&str> {
    let lower = name.to_ascii_lowercase();
    INSTALLER_SUFFIXES.iter().find(|&&ext| lower.ends_with(ext)).map(|ext| &name[..name.len() - ext.len()])
}

pub fn is_installer_file_name(name: &str) -> bool {
    strip_installer_ext(name).is_some()
}

fn trim_trailing_platform_dot_tokens(mut seg: &str) -> &str {
    while let Some((head, tail)) = seg.rsplit_once('.') {
        if !head.is_empty() && PLATFORM_TOKENS.contains(&tail.to_ascii_lowercase().as_str()) { seg = head; }
        else { break; }
    }
    seg
}

fn is_prerelease_segment(seg: &str) -> bool {
    if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.') { return false; }
    let lower = seg.to_ascii_lowercase();
    let non_empty_parts = || lower.split('.').all(|p| !p.is_empty());
    if PRERELEASE_LABELS.iter().any(|&lbl| {
        lower == lbl || lower.starts_with(&format!("{lbl}."))
            || lower.strip_prefix(lbl).is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_digit()))
    }) {
        return non_empty_parts();
    }
    lower.contains('.') && non_empty_parts() && !PLATFORM_TOKENS.contains(&lower.split('.').next().unwrap_or(""))
}

fn is_version_boundary_before(b: &[u8], idx: usize) -> bool {
    if idx == 0 { return true; }
    match b[idx - 1] {
        b'-' | b'_' | b' ' => true,
        b'.' => idx == 1 || !b[idx - 2].is_ascii_digit(),
        _ => false,
    }
}

fn parse_core_triplet(b: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    for comp in 0..3 {
        let s = i;
        while i < b.len() && b[i].is_ascii_digit() { i += 1; }
        if i == s || (comp < 2 && b.get(i) != Some(&b'.')) { return None; }
        if comp < 2 { i += 1; }
    }
    match b.get(i) {
        None | Some(b'-' | b'_' | b' ') => Some(i),
        Some(b'.') if b.get(i + 1).is_some_and(|c| !c.is_ascii_digit()) => Some(i),
        _ => None,
    }
}

pub fn extract_installer_version(file_name: &str) -> Option<String> {
    let stem = strip_installer_ext(file_name)?;
    let b = stem.as_bytes();
    for i in 0..b.len() {
        let valid_prefix = b[i].is_ascii_digit()
            && (is_version_boundary_before(b, i)
                || (i >= 1 && matches!(b[i - 1], b'v' | b'V') && is_version_boundary_before(b, i - 1)));
        if !valid_prefix { continue; }
        let Some(end) = parse_core_triplet(b, i) else { continue; };
        let core = &stem[i..end];
        let candidate = if b.get(end) == Some(&b'-') {
            let mut seg_end = end + 1;
            while seg_end < b.len() && !matches!(b[seg_end], b'-' | b'_' | b' ') { seg_end += 1; }
            let raw_seg = &stem[end + 1..seg_end];
            let seg = trim_trailing_platform_dot_tokens(raw_seg);
            if !seg.contains('.')
                && PRERELEASE_LABELS.contains(&seg.to_ascii_lowercase().as_str())
                && b.get(seg_end) == Some(&b'-')
            {
                let num_start = seg_end + 1;
                let mut num_end = num_start;
                while num_end < b.len() && b[num_end].is_ascii_digit() { num_end += 1; }
                let num_boundary_ok = matches!(b.get(num_end), None | Some(b'-' | b'_' | b' ' | b'.'));
                if num_end > num_start && num_boundary_ok {
                    format!("{core}-{seg}.{}", &stem[num_start..num_end])
                } else {
                    format!("{core}-{seg}")
                }
            } else if is_prerelease_segment(seg) {
                format!("{core}-{seg}")
            } else {
                core.to_string()
            }
        } else {
            core.to_string()
        };
        if is_valid_semver_tag(&candidate) { return Some(candidate); }
    }
    None
}

fn check_abort(abort: &Option<AbortCheck>, report: &mut PruneReport) -> bool {
    if abort.as_ref().is_some_and(|f| f()) { report.aborted = true; true } else { false }
}

fn remove_dir_no_follow(dir: &Path, depth: usize, abort: &Option<AbortCheck>, report: &mut PruneReport) -> bool {
    if check_abort(abort, report) { return false; }
    if depth > MAX_STAGE_PRUNE_DEPTH { report.warnings += 1; return false; }
    let Ok(meta) = fs::symlink_metadata(dir) else { report.warnings += 1; return false; };
    if meta.file_type().is_symlink() { report.skipped_symlinks += 1; return false; }
    if !meta.file_type().is_dir() { report.warnings += 1; return false; }
    let Ok(entries) = fs::read_dir(dir) else { report.warnings += 1; return false; };
    let mut saw_skipped = false;
    for item in entries {
        if check_abort(abort, report) { return false; }
        let Ok(entry) = item else { report.warnings += 1; saw_skipped = true; continue; };
        let child = entry.path();
        let Ok(cm) = fs::symlink_metadata(&child) else { report.warnings += 1; saw_skipped = true; continue; };
        let ft = cm.file_type();
        if ft.is_symlink() { report.skipped_symlinks += 1; saw_skipped = true; }
        else if ft.is_dir() { if !remove_dir_no_follow(&child, depth + 1, abort, report) { saw_skipped = true; } }
        else if ft.is_file() {
            if check_abort(abort, report) { return false; }
            if fs::remove_file(&child).is_ok() { report.freed_bytes = report.freed_bytes.saturating_add(cm.len()); }
            else { report.warnings += 1; saw_skipped = true; }
        } else { saw_skipped = true; }
    }
    if saw_skipped || check_abort(abort, report) { return false; }
    if fs::remove_dir(dir).is_ok() { true } else { report.warnings += 1; false }
}

fn remove_file_best_effort(path: &Path, size: u64, report: &mut PruneReport) {
    if fs::remove_file(path).is_ok() {
        report.removed_files += 1;
        report.freed_bytes = report.freed_bytes.saturating_add(size);
    } else { report.warnings += 1; }
}

#[cfg(target_os = "macos")]
fn is_macos_pid_dead(pid: u32) -> bool {
    if pid == 0 || pid == std::process::id() || pid > i32::MAX as u32 { return false; }
    // SAFETY: `kill(pid, 0)` only queries process existence without sending a signal.
    let rc = unsafe { libc::kill(pid as libc::pid_t, 0) };
    rc != 0 && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
}

#[cfg(target_os = "macos")]
fn prune_dead_macos_mountpoint(path: &Path, name: &str, abort: &Option<AbortCheck>, report: &mut PruneReport) {
    use std::process::{Command, Stdio};
    let Some(pid_str) = name.strip_prefix("mnt-") else { return; };
    if pid_str.is_empty() || !pid_str.bytes().all(|b| b.is_ascii_digit()) { return; }
    let Ok(pid) = pid_str.parse::<u32>() else { return; };
    if !is_macos_pid_dead(pid) { report.preserved += 1; return; }
    if check_abort(abort, report) { return; }
    let _ = Command::new("hdiutil")
        .args(["detach", &path.to_string_lossy(), "-force"])
        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status();
    if check_abort(abort, report) { return; }
    // Strictly non-recursive: if detach failed or mountpoint still contains entries, never recurse.
    if fs::remove_dir(path).is_ok() { report.removed_dirs += 1; } else { report.warnings += 1; }
}

pub fn prune_updates_dir(dir: &Path, opts: PruneUpdatesOptions) -> PruneReport {
    let mut report = PruneReport::default();
    if check_abort(&opts.should_abort, &mut report) { return report; }
    let root_meta = match fs::symlink_metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return report,
        Err(_) => { report.warnings += 1; return report; }
    };
    if root_meta.file_type().is_symlink() { report.skipped_symlinks += 1; return report; }
    if !root_meta.file_type().is_dir() { return report; }
    let Ok(entries) = fs::read_dir(dir) else { report.warnings += 1; return report; };
    let current_ver = opts.current_version.as_deref()
        .map(|v| v.trim().trim_start_matches(['v', 'V'])).filter(|v| is_valid_semver_tag(v));
    let mut retained: Vec<(PathBuf, String, u64, SystemTime)> = Vec::new();
    for item in entries {
        if check_abort(&opts.should_abort, &mut report) { return report; }
        let Ok(entry) = item else { report.warnings += 1; continue; };
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { report.warnings += 1; continue; };
        let ft = meta.file_type();
        if ft.is_symlink() { report.skipped_symlinks += 1; continue; }
        let name = entry.file_name().to_string_lossy().into_owned();
        if is_protected_entry_name(&name, &opts.preserve_names) { report.preserved += 1; continue; }
        let mtime = meta.modified().unwrap_or(opts.now);
        let age = opts.now.duration_since(mtime).unwrap_or(Duration::ZERO);
        if ft.is_file() {
            if name.to_ascii_lowercase().ends_with(".part") {
                if !opts.download_in_flight || age >= STALE_PART_AGE {
                    if check_abort(&opts.should_abort, &mut report) { return report; }
                    remove_file_best_effort(&path, meta.len(), &mut report);
                } else { report.preserved += 1; }
            } else if is_installer_file_name(&name) {
                let obsolete = current_ver.zip(extract_installer_version(&name))
                    .is_some_and(|(cur, ver)| compare_semver_str(&ver, cur) != Ordering::Greater);
                if obsolete {
                    if check_abort(&opts.should_abort, &mut report) { return report; }
                    remove_file_best_effort(&path, meta.len(), &mut report);
                } else { retained.push((path, name, meta.len(), mtime)); }
            }
        } else if ft.is_dir() && (name == "staged" || name.starts_with("stage-")) {
            if opts.is_startup || age >= STALE_STAGE_AGE {
                if remove_dir_no_follow(&path, 0, &opts.should_abort, &mut report) { report.removed_dirs += 1; }
                if report.aborted { return report; }
            } else { report.preserved += 1; }
        } else {
            #[cfg(target_os = "macos")]
            if ft.is_dir() && opts.is_startup && name.starts_with("mnt-") {
                prune_dead_macos_mountpoint(&path, &name, &opts.should_abort, &mut report);
                if report.aborted { return report; }
            }
        }
    }
    retained.sort_by(|a, b| b.3.cmp(&a.3).then_with(|| b.1.cmp(&a.1)));
    for (idx, (path, _, size, _)) in retained.into_iter().enumerate() {
        if idx < MAX_RETAINED_INSTALLERS { report.preserved += 1; }
        else {
            if check_abort(&opts.should_abort, &mut report) { return report; }
            remove_file_best_effort(&path, size, &mut report);
        }
    }
    report
}

pub(crate) fn top_entry_name_under(dir: &Path, path: &Path) -> Option<String> {
    path.strip_prefix(dir).ok().and_then(|r| r.components().next()).map(|c| c.as_os_str().to_string_lossy().into_owned())
}

pub(crate) fn insert_running_exe_if_inside(dir: &Path, preserve: &mut BTreeSet<String>) {
    for p in [std::env::current_exe().ok(), std::env::var_os("APPIMAGE").filter(|v| !v.is_empty()).map(PathBuf::from)].into_iter().flatten() {
        if let Some(name) = top_entry_name_under(dir, &p) { preserve.insert(name); }
    }
}

pub fn prune_after_verified_download(dir: &Path, verified_asset: &str, staged_preserve: Option<&str>, downloaded_ver: &str, running_ver: &str, should_abort: Option<AbortCheck>) -> PruneReport {
    let mut preserve_names = BTreeSet::new();
    if !verified_asset.is_empty() { preserve_names.insert(verified_asset.to_string()); }
    if let Some(staged) = staged_preserve.filter(|s| !s.is_empty()) { preserve_names.insert(staged.to_string()); }
    insert_running_exe_if_inside(dir, &mut preserve_names);
    let effective_version = match (is_valid_semver_tag(running_ver), is_valid_semver_tag(downloaded_ver)) {
        (true, true) if compare_semver_str(downloaded_ver, running_ver) == Ordering::Greater => Some(downloaded_ver.to_string()),
        (true, _) => Some(running_ver.to_string()),
        (false, true) => Some(downloaded_ver.to_string()),
        (false, false) => None,
    };
    prune_updates_dir(dir, PruneUpdatesOptions { current_version: effective_version, preserve_names, download_in_flight: false, is_startup: false, now: SystemTime::now(), should_abort })
}
