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
        .filter(|n| n.ends_with(".app") && !n.contains('/') && !n.contains(".."))
        .unwrap_or(NEW_APP_BUNDLE_NAME);
    let staged_is_atmamis = staged_name.eq_ignore_ascii_case(NEW_APP_BUNDLE_NAME);

    match current_app {
        Some(cur) => {
            let cur_name = cur.file_name().and_then(|n| n.to_str()).unwrap_or("");
            let cur_is_known_brand = cur_name.eq_ignore_ascii_case(LEGACY_APP_BUNDLE_NAME)
                || cur_name.eq_ignore_ascii_case(NEW_APP_BUNDLE_NAME);
            if cur_is_known_brand && !cur_name.eq_ignore_ascii_case(staged_name) {
                let target = cur
                    .parent()
                    .map(|p| p.join(staged_name))
                    .unwrap_or_else(|| PathBuf::from("/Applications").join(staged_name));
                return (target, Some(cur.to_path_buf()));
            }
            (cur.to_path_buf(), None)
        }
        None => {
            let apps = Path::new("/Applications");
            if staged_is_atmamis || !staged_name.eq_ignore_ascii_case(LEGACY_APP_BUNDLE_NAME) {
                let target = apps.join(staged_name);
                let legacy = apps.join(LEGACY_APP_BUNDLE_NAME);
                let legacy_opt = legacy.exists().then_some(legacy);
                (target, legacy_opt)
            } else {
                (apps.join(staged_name), None)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_macos_update_targets_cleans_up_legacy_and_supports_future_brand_rename() {
        let (t1, l1) = resolve_macos_update_targets(
            Some(Path::new("/Applications/Herdr Pocket.app")),
            Path::new("/tmp/stage/Atmamis.app"),
        );
        assert_eq!(t1, PathBuf::from("/Applications/Atmamis.app"));
        assert_eq!(l1, Some(PathBuf::from("/Applications/Herdr Pocket.app")));

        let (t2, l2) = resolve_macos_update_targets(
            Some(Path::new("/Applications/Atmamis.app")),
            Path::new("/tmp/stage/NovaOrbit.app"),
        );
        assert_eq!(t2, PathBuf::from("/Applications/NovaOrbit.app"));
        assert_eq!(l2, Some(PathBuf::from("/Applications/Atmamis.app")));

        let (t3, l3) = resolve_macos_update_targets(
            Some(Path::new("/Applications/MyCustomName.app")),
            Path::new("/tmp/stage/Atmamis.app"),
        );
        assert_eq!(t3, PathBuf::from("/Applications/MyCustomName.app"));
        assert_eq!(l3, None);
    }
}
