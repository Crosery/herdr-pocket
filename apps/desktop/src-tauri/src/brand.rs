//! Brand identity constants, dual-read environment helpers, and config/state directory
//! resolution for the Herdr Pocket -> Atmamis transition.
//!
//! Resolution precedence:
//! - Generic env vars (`brand_env("FOO")`): `ATMAMIS_FOO` -> `HERDR_POCKET_FOO` (non-empty).
//! - Config dir: `ATMAMIS_HOME` > `ATMA_HOME` > `HERDR_POCKET_HOME` -> `~/.config/atmamis`
//!   (`%APPDATA%\atmamis`) if present -> one-time atomic copy migration from legacy
//!   `~/.config/herdr-pocket` (`%APPDATA%\herdr-pocket`) without deleting the legacy dir ->
//!   otherwise `~/.config/atmamis` (`%APPDATA%\atmamis`).
//! - State dir: `ATMAMIS_STATE` > `ATMA_STATE` > `HERDR_POCKET_STATE` -> `~/.local/state/atmamis`
//!   (`%LOCALAPPDATA%\atmamis`) if present -> legacy `~/.local/state/herdr-pocket`
//!   (`%LOCALAPPDATA%\herdr-pocket`) if present (no copy) -> otherwise `~/.local/state/atmamis`.

use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const BRAND_DISPLAY_NAME: &str = "Atmamis";
pub const NEW_APP_BUNDLE_NAME: &str = "Atmamis.app";
pub const LEGACY_APP_BUNDLE_NAME: &str = "Herdr Pocket.app";
pub const NEW_DIR_NAME: &str = "atmamis";
pub const LEGACY_DIR_NAME: &str = "herdr-pocket";
pub const NEW_ENV_PREFIX: &str = "ATMAMIS_";
pub const LEGACY_ENV_PREFIX: &str = "HERDR_POCKET_";

const CONFIG_DIR_ENV_KEYS: &[&str] = &["ATMAMIS_HOME", "ATMA_HOME", "HERDR_POCKET_HOME"];
const STATE_DIR_ENV_KEYS: &[&str] = &["ATMAMIS_STATE", "ATMA_STATE", "HERDR_POCKET_STATE"];
const MAX_MIGRATE_DEPTH: usize = 32;

fn is_non_blank_os(v: &OsStr) -> bool {
    !v.is_empty() && !v.to_string_lossy().trim().is_empty()
}

/// Reads the first non-blank value among `names` using a custom env lookup function.
pub fn brand_env_aliases_os_from(
    names: &[&str],
    get: impl Fn(&str) -> Option<OsString>,
) -> Option<OsString> {
    names
        .iter()
        .find_map(|name| get(name).filter(|v| is_non_blank_os(v)))
}

/// Reads the first non-blank value among `names` from the current process environment.
pub fn brand_env_aliases_os(names: &[&str]) -> Option<OsString> {
    brand_env_aliases_os_from(names, |k| std::env::var_os(k))
}

/// Dual-reads `ATMAMIS_{suffix}` then `HERDR_POCKET_{suffix}` using a custom lookup function.
pub fn brand_env_os_from(
    suffix: &str,
    get: impl Fn(&str) -> Option<OsString>,
) -> Option<OsString> {
    let primary = format!("{NEW_ENV_PREFIX}{suffix}");
    if let Some(v) = get(&primary).filter(|v| is_non_blank_os(v)) {
        return Some(v);
    }
    let legacy = format!("{LEGACY_ENV_PREFIX}{suffix}");
    get(&legacy).filter(|v| is_non_blank_os(v))
}

/// Dual-reads `ATMAMIS_{suffix}` then `HERDR_POCKET_{suffix}` as `OsString` (non-blank only).
pub fn brand_env_os(suffix: &str) -> Option<OsString> {
    brand_env_os_from(suffix, |k| std::env::var_os(k))
}

/// Dual-reads `ATMAMIS_{suffix}` then `HERDR_POCKET_{suffix}` as UTF-8 `String` (non-blank only).
pub fn brand_env(suffix: &str) -> Option<String> {
    let primary = format!("{NEW_ENV_PREFIX}{suffix}");
    if let Ok(v) = std::env::var(&primary) {
        if !v.trim().is_empty() {
            return Some(v);
        }
    }
    let legacy = format!("{LEGACY_ENV_PREFIX}{suffix}");
    if let Ok(v) = std::env::var(&legacy) {
        if !v.trim().is_empty() {
            return Some(v);
        }
    }
    None
}

/// Sets BOTH `ATMAMIS_{suffix}` and `HERDR_POCKET_{suffix}` on a child process `Command`.
pub fn set_brand_env_on_command(cmd: &mut Command, suffix: &str, value: impl AsRef<OsStr>) {
    let val = value.as_ref();
    cmd.env(format!("{NEW_ENV_PREFIX}{suffix}"), val)
        .env(format!("{LEGACY_ENV_PREFIX}{suffix}"), val);
}

/// Returns explicit config dir env override (`ATMAMIS_HOME` > `ATMA_HOME` > `HERDR_POCKET_HOME`).
pub fn explicit_config_dir_env() -> Option<PathBuf> {
    brand_env_aliases_os(CONFIG_DIR_ENV_KEYS).map(PathBuf::from)
}

/// Returns explicit state dir env override (`ATMAMIS_STATE` > `ATMA_STATE` > `HERDR_POCKET_STATE`).
pub fn explicit_state_dir_env() -> Option<PathBuf> {
    brand_env_aliases_os(STATE_DIR_ENV_KEYS).map(PathBuf::from)
}

fn copy_file_preserving_mode(src: &Path, dst: &Path, meta: &fs::Metadata) -> io::Result<()> {
    let mut reader = File::open(src)?;
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let m = meta.permissions().mode() & 0o777;
        opts.mode(m);
        m
    };
    #[cfg(not(unix))]
    let _ = meta;

    let mut writer = opts.open(dst)?;
    io::copy(&mut reader, &mut writer)?;
    writer.sync_all().ok();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dst, fs::Permissions::from_mode(mode));
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path, depth: usize) -> io::Result<()> {
    if depth > MAX_MIGRATE_DEPTH {
        return Err(io::Error::other("config migration directory depth exceeded"));
    }
    let src_meta = fs::symlink_metadata(src)?;
    if !src_meta.file_type().is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "migration source is not a directory",
        ));
    }
    fs::create_dir_all(dst)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Keep temp directory owner-writable while populating even if source was restrictive.
        let _ = fs::set_permissions(dst, fs::Permissions::from_mode(0o700));
    }

    for entry_res in fs::read_dir(src)? {
        let entry = entry_res?;
        let child_src = entry.path();
        let child_dst = dst.join(entry.file_name());
        let child_meta = fs::symlink_metadata(&child_src)?;
        let ft = child_meta.file_type();
        if ft.is_symlink() {
            continue;
        }
        if ft.is_dir() {
            copy_dir_recursive(&child_src, &child_dst, depth + 1)?;
        } else if ft.is_file() {
            copy_file_preserving_mode(&child_src, &child_dst, &child_meta)?;
        }
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = src_meta.permissions().mode() & 0o777;
        let _ = fs::set_permissions(dst, fs::Permissions::from_mode(mode));
    }
    Ok(())
}

/// Resolves config directory between `new_dir` and `legacy_dir`, performing a one-time atomic
/// copy migration (`legacy_dir` -> sibling temp dir -> rename to `new_dir`) when `new_dir` does
/// not exist and `legacy_dir` exists. Never deletes `legacy_dir`; falls back to `legacy_dir` if
/// migration fails.
pub fn resolve_or_migrate_config_dir(new_dir: &Path, legacy_dir: &Path) -> PathBuf {
    if fs::symlink_metadata(new_dir).is_ok() {
        return new_dir.to_path_buf();
    }
    if !legacy_dir.is_dir() {
        return new_dir.to_path_buf();
    }
    let Some(parent) = new_dir.parent() else {
        return legacy_dir.to_path_buf();
    };
    if fs::create_dir_all(parent).is_err() {
        return legacy_dir.to_path_buf();
    }

    static MIGRATE_SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = MIGRATE_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_dir = parent.join(format!(
        ".atmamis-migrate-{}-{}-{}",
        std::process::id(),
        nanos,
        seq
    ));

    if copy_dir_recursive(legacy_dir, &tmp_dir, 0).is_err() {
        let _ = fs::remove_dir_all(&tmp_dir);
        return legacy_dir.to_path_buf();
    }

    // Re-check right before rename so a concurrent migrator's empty/new dir is never replaced.
    if fs::symlink_metadata(new_dir).is_ok() {
        let _ = fs::remove_dir_all(&tmp_dir);
        return new_dir.to_path_buf();
    }

    match fs::rename(&tmp_dir, new_dir) {
        Ok(()) => new_dir.to_path_buf(),
        Err(_) => {
            let _ = fs::remove_dir_all(&tmp_dir);
            if fs::symlink_metadata(new_dir).is_ok() {
                new_dir.to_path_buf()
            } else {
                legacy_dir.to_path_buf()
            }
        }
    }
}

/// Returns `new_dir` if it exists, else `legacy_dir` if it exists (no copy), else `new_dir`.
pub fn resolve_existing_or_new_dir(new_dir: PathBuf, legacy_dir: PathBuf) -> PathBuf {
    if fs::symlink_metadata(&new_dir).is_ok() {
        new_dir
    } else if fs::symlink_metadata(&legacy_dir).is_ok() {
        legacy_dir
    } else {
        new_dir
    }
}

fn config_base_dir_with(
    get_env: &impl Fn(&str) -> Option<OsString>,
    home: Option<PathBuf>,
    is_windows: bool,
) -> Option<PathBuf> {
    if is_windows {
        get_env("APPDATA")
            .filter(|v| is_non_blank_os(v))
            .map(PathBuf::from)
            .or_else(|| home.map(|h| h.join("AppData").join("Roaming")))
    } else {
        home.map(|h| h.join(".config"))
    }
}

fn state_base_dir_with(
    get_env: &impl Fn(&str) -> Option<OsString>,
    home: Option<PathBuf>,
    is_windows: bool,
) -> Option<PathBuf> {
    if is_windows {
        get_env("LOCALAPPDATA")
            .filter(|v| is_non_blank_os(v))
            .map(PathBuf::from)
            .or_else(|| home.map(|h| h.join("AppData").join("Local")))
    } else {
        home.map(|h| h.join(".local").join("state"))
    }
}

/// Pure, cross-platform testable config directory resolver.
pub fn resolve_config_dir_with(
    get_env: impl Fn(&str) -> Option<OsString>,
    home: Option<PathBuf>,
    is_windows: bool,
) -> Option<PathBuf> {
    if let Some(explicit) = brand_env_aliases_os_from(CONFIG_DIR_ENV_KEYS, &get_env) {
        return Some(PathBuf::from(explicit));
    }
    let base = config_base_dir_with(&get_env, home, is_windows)?;
    let new_dir = base.join(NEW_DIR_NAME);
    let legacy_dir = base.join(LEGACY_DIR_NAME);
    Some(resolve_or_migrate_config_dir(&new_dir, &legacy_dir))
}

/// Pure, cross-platform testable state directory resolver (never copies).
pub fn resolve_state_dir_with(
    get_env: impl Fn(&str) -> Option<OsString>,
    home: Option<PathBuf>,
    is_windows: bool,
) -> Option<PathBuf> {
    if let Some(explicit) = brand_env_aliases_os_from(STATE_DIR_ENV_KEYS, &get_env) {
        return Some(PathBuf::from(explicit));
    }
    let base = state_base_dir_with(&get_env, home, is_windows)?;
    Some(resolve_existing_or_new_dir(
        base.join(NEW_DIR_NAME),
        base.join(LEGACY_DIR_NAME),
    ))
}

/// Resolves the live Atmamis config directory (with one-time copy migration from legacy).
pub fn config_dir() -> Option<PathBuf> {
    resolve_config_dir_with(|k| std::env::var_os(k), crate::home_dir(), cfg!(windows))
}

/// Returns the default legacy config directory path (`~/.config/herdr-pocket` or
/// `%APPDATA%\herdr-pocket`) so security guards still protect untouched legacy secrets.
pub fn legacy_config_dir() -> Option<PathBuf> {
    let base = config_base_dir_with(&|k| std::env::var_os(k), crate::home_dir(), cfg!(windows))?;
    Some(base.join(LEGACY_DIR_NAME))
}

/// Resolves the live Atmamis state directory (no copy; falls back to legacy if present).
pub fn state_dir() -> Option<PathBuf> {
    resolve_state_dir_with(|k| std::env::var_os(k), crate::home_dir(), cfg!(windows))
}
