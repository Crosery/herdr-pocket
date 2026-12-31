//! macOS `.app` bundle discovery and rename-migration helpers (`Herdr Pocket.app` -> `Atmamis.app`).

use crate::brand::{LEGACY_APP_BUNDLE_NAME, NEW_APP_BUNDLE_NAME};
use std::fs;
use std::path::{Path, PathBuf};

/// Selects the `.app` bundle inside a mounted macOS DMG, preferring `Atmamis.app`,
/// then `Herdr Pocket.app`, and finally the first `*.app` directory.
pub fn pick_dmg_app_bundle(mount_dir: &Path) -> Option<PathBuf> {
    for name in [NEW_APP_BUNDLE_NAME, LEGACY_APP_BUNDLE_NAME] {
        let candidate = mount_dir.join(name);
        if candidate.is_dir() {
            return Some(candidate);
        }
    }
    let mut bundles: Vec<PathBuf> = fs::read_dir(mount_dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir() && p.extension().and_then(|x| x.to_str()) == Some("app"))
        .collect();
    bundles.sort();
    bundles.into_iter().next()
}

/// Computes `(target_app, legacy_app_to_remove)` for macOS in-place update.
///
/// When upgrading an existing `Herdr Pocket.app` installation with a staged `Atmamis.app`,
/// the target becomes sibling `Atmamis.app` and `Herdr Pocket.app` is returned as the
/// legacy bundle to remove atomically after swap so the user never ends up with two apps.
pub fn resolve_macos_update_targets(
    current_app: Option<&Path>,
    staged_app: &Path,
) -> (PathBuf, Option<PathBuf>) {
    let staged_name = staged_app
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(NEW_APP_BUNDLE_NAME);
    let staged_is_atmamis = staged_name.eq_ignore_ascii_case(NEW_APP_BUNDLE_NAME);

    match current_app {
        Some(cur) => {
            let cur_name = cur.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if staged_is_atmamis && cur_name.eq_ignore_ascii_case(LEGACY_APP_BUNDLE_NAME) {
                let target = cur
                    .parent()
                    .map(|p| p.join(NEW_APP_BUNDLE_NAME))
                    .unwrap_or_else(|| PathBuf::from("/Applications").join(NEW_APP_BUNDLE_NAME));
                return (target, Some(cur.to_path_buf()));
            }
            (cur.to_path_buf(), None)
        }
        None => {
            let apps = Path::new("/Applications");
            if staged_is_atmamis {
                let target = apps.join(NEW_APP_BUNDLE_NAME);
                let legacy = apps.join(LEGACY_APP_BUNDLE_NAME);
                let legacy_opt = legacy.exists().then_some(legacy);
                (target, legacy_opt)
            } else {
                (apps.join(staged_name), None)
            }
        }
    }
}
