//! Automatic pruning of stale installers, orphaned `.part` files, and abandoned
//! `stage-*` directories inside `~/.local/state/herdr-pocket/updates/`.

use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Age threshold after which an unprotected `.part` file is pruned even while a download runs.
pub const STALE_PART_AGE: Duration = Duration::from_secs(6 * 60 * 60);
/// Age threshold after which an unprotected `stage-*` directory is pruned outside startup.
pub const STALE_STAGE_AGE: Duration = Duration::from_secs(60 * 60);
/// Maximum number of unprotected completed installers retained (newest mtime kept).
pub const MAX_RETAINED_INSTALLERS: usize = 1;
const MAX_STAGE_PRUNE_DEPTH: usize = 32;

const INSTALLER_SUFFIXES: &[&str] = &[".tar.gz", ".appimage", ".dmg", ".exe", ".msi", ".deb", ".zip"];
const PRERELEASE_LABELS: &[&str] = &["alpha", "beta", "rc", "pre", "preview", "dev", "canary", "nightly", "next", "snapshot"];
const PLATFORM_TOKENS: &[&str] = &[
    "macos", "darwin", "osx", "mac", "win", "win32", "win64", "windows", "linux", "ubuntu",
    "debian", "x64", "x86", "x86_64", "amd64", "arm64", "aarch64", "universal", "intel",
    "setup", "installer", "portable", "signed", "notarized", "unsigned", "debug", "release",
];

#[derive(Debug, Clone)]
pub struct PruneUpdatesOptions {
    pub current_version: Option<String>,
    pub preserve_names: BTreeSet<String>,
    pub download_in_flight: bool,
    pub is_startup: bool,
    pub now: SystemTime,
}

impl Default for PruneUpdatesOptions {
    fn default() -> Self {
        Self { current_version: None, preserve_names: BTreeSet::new(), download_in_flight: false, is_startup: false, now: SystemTime::now() }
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
    if preserve_names.contains(name) { return true; }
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

fn parse_core_triplet(b: &[u8], start: usize) -> Option<usize> {
    let mut i = start;
    for comp in 0..3 {
        let s = i;
        while i < b.len() && b[i].is_ascii_digit() { i += 1; }
        if i == s || (comp < 2 && b.get(i) != Some(&b'.')) { return None; }
        if comp < 2 { i += 1; }
    }
    matches!(b.get(i), None | Some(b'-' | b'_' | b' ')).then_some(i)
}

pub fn extract_installer_version(file_name: &str) -> Option<String> {
    let stem = strip_installer_ext(file_name)?;
    let b = stem.as_bytes();
    for i in 0..b.len() {
        let valid_prefix = b[i].is_ascii_digit()
            && (i == 0 || matches!(b[i - 1], b'-' | b'_' | b' ')
                || (matches!(b[i - 1], b'v' | b'V') && (i == 1 || matches!(b[i - 2], b'-' | b'_' | b' '))));
        if !valid_prefix { continue; }
        let Some(end) = parse_core_triplet(b, i) else { continue; };
        let core = &stem[i..end];
        let candidate = if b.get(end) == Some(&b'-') {
            let mut seg_end = end + 1;
            while seg_end < b.len() && !matches!(b[seg_end], b'-' | b'_' | b' ') { seg_end += 1; }
            let seg = &stem[end + 1..seg_end];
            if is_prerelease_segment(seg) { format!("{core}-{seg}") } else { core.to_string() }
        } else { core.to_string() };
        if is_valid_semver_tag(&candidate) { return Some(candidate); }
    }
    None
}

fn remove_dir_no_follow(dir: &Path, depth: usize, report: &mut PruneReport) -> bool {
    if depth > MAX_STAGE_PRUNE_DEPTH { report.warnings += 1; return false; }
    let Ok(meta) = fs::symlink_metadata(dir) else { report.warnings += 1; return false; };
    if meta.file_type().is_symlink() { report.skipped_symlinks += 1; return false; }
    if !meta.file_type().is_dir() { report.warnings += 1; return false; }
    let Ok(entries) = fs::read_dir(dir) else { report.warnings += 1; return false; };
    let mut saw_skipped = false;
    for item in entries {
        let Ok(entry) = item else { report.warnings += 1; saw_skipped = true; continue; };
        let child = entry.path();
        let Ok(cm) = fs::symlink_metadata(&child) else { report.warnings += 1; saw_skipped = true; continue; };
        let ft = cm.file_type();
        if ft.is_symlink() { report.skipped_symlinks += 1; saw_skipped = true; }
        else if ft.is_dir() { if !remove_dir_no_follow(&child, depth + 1, report) { saw_skipped = true; } }
        else if ft.is_file() {
            if fs::remove_file(&child).is_ok() { report.freed_bytes = report.freed_bytes.saturating_add(cm.len()); }
            else { report.warnings += 1; saw_skipped = true; }
        } else { saw_skipped = true; }
    }
    if saw_skipped { return false; }
    if fs::remove_dir(dir).is_ok() { true } else { report.warnings += 1; false }
}

fn remove_file_best_effort(path: &Path, size: u64, report: &mut PruneReport) {
    if fs::remove_file(path).is_ok() {
        report.removed_files += 1;
        report.freed_bytes = report.freed_bytes.saturating_add(size);
    } else { report.warnings += 1; }
}

pub fn prune_updates_dir(dir: &Path, opts: PruneUpdatesOptions) -> PruneReport {
    let mut report = PruneReport::default();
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
                if !opts.download_in_flight || age >= STALE_PART_AGE { remove_file_best_effort(&path, meta.len(), &mut report); }
                else { report.preserved += 1; }
            } else if is_installer_file_name(&name) {
                let obsolete = current_ver.zip(extract_installer_version(&name))
                    .is_some_and(|(cur, ver)| compare_semver_str(&ver, cur) != Ordering::Greater);
                if obsolete { remove_file_best_effort(&path, meta.len(), &mut report); }
                else { retained.push((path, name, meta.len(), mtime)); }
            }
        } else if ft.is_dir() && name.starts_with("stage-") {
            if opts.is_startup || age >= STALE_STAGE_AGE {
                if remove_dir_no_follow(&path, 0, &mut report) { report.removed_dirs += 1; }
            } else { report.preserved += 1; }
        }
    }
    retained.sort_by(|a, b| b.3.cmp(&a.3).then_with(|| b.1.cmp(&a.1)));
    for (idx, (path, _, size, _)) in retained.into_iter().enumerate() {
        if idx < MAX_RETAINED_INSTALLERS { report.preserved += 1; }
        else { remove_file_best_effort(&path, size, &mut report); }
    }
    report
}

pub(crate) fn insert_running_exe_if_inside(dir: &Path, preserve: &mut BTreeSet<String>) {
    for p in [std::env::current_exe().ok(), std::env::var_os("APPIMAGE").filter(|v| !v.is_empty()).map(PathBuf::from)].into_iter().flatten() {
        if let Ok(rel) = p.strip_prefix(dir) {
            if let Some(first) = rel.components().next() { preserve.insert(first.as_os_str().to_string_lossy().into_owned()); }
        }
    }
}

pub fn prune_after_verified_download(dir: &Path, verified_asset: &str, downloaded_ver: &str, running_ver: &str) -> PruneReport {
    let mut preserve_names = BTreeSet::new();
    if !verified_asset.is_empty() { preserve_names.insert(verified_asset.to_string()); }
    insert_running_exe_if_inside(dir, &mut preserve_names);
    let effective_version = match (is_valid_semver_tag(running_ver), is_valid_semver_tag(downloaded_ver)) {
        (true, true) if compare_semver_str(downloaded_ver, running_ver) == Ordering::Greater => Some(downloaded_ver.to_string()),
        (true, _) => Some(running_ver.to_string()),
        (false, true) => Some(downloaded_ver.to_string()),
        (false, false) => None,
    };
    prune_updates_dir(dir, PruneUpdatesOptions { current_version: effective_version, preserve_names, download_in_flight: false, is_startup: false, now: SystemTime::now() })
}
