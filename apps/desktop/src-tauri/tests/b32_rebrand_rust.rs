use herdr_pocket_desktop_lib::brand::{
    brand_env, brand_env_os, brand_env_os_from, resolve_config_dir_with,
    resolve_or_migrate_config_dir, resolve_state_dir_with, set_brand_env_on_command,
    LEGACY_APP_BUNDLE_NAME, NEW_APP_BUNDLE_NAME,
};
use herdr_pocket_desktop_lib::linux_env::{
    collect_current_linux_webkit_env_snapshot, ENV_ATMAMIS_DISABLE_LINUX_MALLOC_TUNE,
    ENV_DISABLE_LINUX_MALLOC_TUNE,
};
use herdr_pocket_desktop_lib::updater::{
    asset_brand_priority, is_allowed_release_asset_url, is_valid_asset_name,
    linux_apply_update_script, macos_apply_update_script, pick_dmg_app_bundle,
    resolve_macos_update_targets, select_preferred_release_asset, GithubReleaseAsset,
};
use herdr_pocket_desktop_lib::updater_prune::{
    extract_installer_version, prune_updates_dir, PruneUpdatesOptions,
};
use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

static ENV_LOCK: Mutex<()> = Mutex::new(());

struct TempDir(PathBuf);

impl TempDir {
    fn new(tag: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "atmamis-b32-rebrand-{tag}-{}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp test dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o755));
        }
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct EnvGuard {
    saved: Vec<(String, Option<OsString>)>,
}

impl EnvGuard {
    fn new(keys: &[&str]) -> Self {
        let saved = keys
            .iter()
            .map(|&k| (k.to_string(), std::env::var_os(k)))
            .collect();
        for &k in keys {
            std::env::remove_var(k);
        }
        Self { saved }
    }
}

impl Drop for EnvGuard {
    fn drop(&mut self) {
        for (k, v) in self.saved.drain(..) {
            match v {
                Some(old) => std::env::set_var(k, old),
                None => std::env::remove_var(k),
            }
        }
    }
}

fn env_lookup(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
    let map: HashMap<String, OsString> = pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), OsString::from(v)))
        .collect();
    move |k: &str| map.get(k).cloned()
}

#[test]
fn brand_env_prefers_atmamis_falls_back_to_herdr_pocket_and_ignores_blank() {
    assert_eq!(
        brand_env_os_from(
            "MIRROR",
            env_lookup(&[("ATMAMIS_MIRROR", "cn"), ("HERDR_POCKET_MIRROR", "global")])
        ),
        Some(OsString::from("cn"))
    );
    assert_eq!(
        brand_env_os_from(
            "MIRROR",
            env_lookup(&[("ATMAMIS_MIRROR", ""), ("HERDR_POCKET_MIRROR", "global")])
        ),
        Some(OsString::from("global"))
    );
    assert_eq!(
        brand_env_os_from(
            "MIRROR",
            env_lookup(&[("ATMAMIS_MIRROR", "   "), ("HERDR_POCKET_MIRROR", "cn")])
        ),
        Some(OsString::from("cn"))
    );
    assert_eq!(
        brand_env_os_from("MIRROR", env_lookup(&[("HERDR_POCKET_MIRROR", "global")])),
        Some(OsString::from("global"))
    );
    assert_eq!(brand_env_os_from("MIRROR", env_lookup(&[])), None);

    // Live process env dual-read (serialized via ENV_LOCK).
    let _serial = ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let _guard = EnvGuard::new(&[
        "ATMAMIS_B32_TEST_VAR",
        "HERDR_POCKET_B32_TEST_VAR",
        ENV_ATMAMIS_DISABLE_LINUX_MALLOC_TUNE,
        ENV_DISABLE_LINUX_MALLOC_TUNE,
    ]);
    assert_eq!(brand_env("B32_TEST_VAR"), None);
    std::env::set_var("HERDR_POCKET_B32_TEST_VAR", "legacy-val");
    assert_eq!(brand_env("B32_TEST_VAR").as_deref(), Some("legacy-val"));
    assert_eq!(brand_env_os("B32_TEST_VAR"), Some(OsString::from("legacy-val")));

    std::env::set_var("ATMAMIS_B32_TEST_VAR", "   ");
    assert_eq!(brand_env("B32_TEST_VAR").as_deref(), Some("legacy-val"));

    std::env::set_var("ATMAMIS_B32_TEST_VAR", "new-val");
    assert_eq!(brand_env("B32_TEST_VAR").as_deref(), Some("new-val"));

    // Verify linux_env live snapshot dual-reads ATMAMIS_DISABLE_LINUX_MALLOC_TUNE.
    assert!(!collect_current_linux_webkit_env_snapshot().malloc_tune_disabled);
    std::env::set_var(ENV_DISABLE_LINUX_MALLOC_TUNE, "1");
    assert!(collect_current_linux_webkit_env_snapshot().malloc_tune_disabled);
    std::env::remove_var(ENV_DISABLE_LINUX_MALLOC_TUNE);
    std::env::set_var(ENV_ATMAMIS_DISABLE_LINUX_MALLOC_TUNE, "1");
    assert!(collect_current_linux_webkit_env_snapshot().malloc_tune_disabled);
}

#[cfg(unix)]
#[test]
fn set_brand_env_on_command_exports_both_new_and_legacy_names() {
    let mut cmd = Command::new("/bin/sh");
    cmd.args([
        "-c",
        "printf '%s|%s' \"$ATMAMIS_HOME\" \"$HERDR_POCKET_HOME\"",
    ]);
    set_brand_env_on_command(&mut cmd, "HOME", "/workspace/demo-home");
    let out = cmd.output().expect("spawn sh to inspect dual env");
    assert!(out.status.success());
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "/workspace/demo-home|/workspace/demo-home"
    );
}

#[test]
fn config_dir_env_priority_beats_filesystem_and_does_not_migrate() {
    let tmp = TempDir::new("cfg-env");
    let home = tmp.path().join("home");
    let legacy = home.join(".config").join("herdr-pocket");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(legacy.join("hostd.json"), r#"{"token":"legacy"}"#).unwrap();

    assert_eq!(
        resolve_config_dir_with(
            env_lookup(&[
                ("ATMAMIS_HOME", "/workspace/atmamis"),
                ("ATMA_HOME", "/workspace/atma"),
                ("HERDR_POCKET_HOME", "/workspace/legacy"),
            ]),
            Some(home.clone()),
            false,
        ),
        Some(PathBuf::from("/workspace/atmamis"))
    );
    assert_eq!(
        resolve_config_dir_with(
            env_lookup(&[
                ("ATMAMIS_HOME", ""),
                ("ATMA_HOME", "/workspace/atma"),
                ("HERDR_POCKET_HOME", "/workspace/legacy"),
            ]),
            Some(home.clone()),
            false,
        ),
        Some(PathBuf::from("/workspace/atma"))
    );
    assert_eq!(
        resolve_config_dir_with(
            env_lookup(&[("HERDR_POCKET_HOME", "/workspace/legacy")]),
            Some(home.clone()),
            false,
        ),
        Some(PathBuf::from("/workspace/legacy"))
    );
    assert!(
        !home.join(".config").join("atmamis").exists(),
        "explicit env override must not trigger migration"
    );
}

#[test]
fn config_dir_migrates_once_preserving_legacy_and_permissions() {
    let tmp = TempDir::new("cfg-migrate");
    let home = tmp.path().join("home");
    let legacy = home.join(".config").join("herdr-pocket");
    let new_dir = home.join(".config").join("atmamis");
    fs::create_dir_all(legacy.join("nested")).unwrap();
    fs::write(legacy.join("hostd.json"), r#"{"server":"https://pocket.example.com"}"#).unwrap();
    fs::write(legacy.join("nested").join("note.txt"), "hello-atmamis").unwrap();

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(legacy.join("hostd.json"), fs::Permissions::from_mode(0o600)).unwrap();
    }

    let resolved = resolve_config_dir_with(env_lookup(&[]), Some(home.clone()), false).unwrap();
    assert_eq!(resolved, new_dir);
    assert!(new_dir.is_dir(), "new config dir must exist after migration");
    assert!(legacy.is_dir(), "legacy config dir must NEVER be deleted");
    assert_eq!(
        fs::read_to_string(new_dir.join("hostd.json")).unwrap(),
        r#"{"server":"https://pocket.example.com"}"#
    );
    assert_eq!(
        fs::read_to_string(new_dir.join("nested").join("note.txt")).unwrap(),
        "hello-atmamis"
    );
    assert_eq!(
        fs::read_to_string(legacy.join("hostd.json")).unwrap(),
        r#"{"server":"https://pocket.example.com"}"#
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(new_dir.join("hostd.json")).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "secret file mode 0600 must be preserved during migration");
    }

    // No leftover sibling temp directories.
    let leftovers: Vec<String> = fs::read_dir(home.join(".config"))
        .unwrap()
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(".atmamis-migrate-"))
        .collect();
    assert!(leftovers.is_empty(), "no temp migrate dir should remain: {leftovers:?}");

    // Modify new dir and mutate legacy dir: subsequent resolution must reuse new dir without overwriting.
    fs::write(new_dir.join("hostd.json"), r#"{"server":"https://new.example.com"}"#).unwrap();
    fs::write(legacy.join("hostd.json"), r#"{"server":"https://stale.example.com"}"#).unwrap();
    let second = resolve_config_dir_with(env_lookup(&[]), Some(home.clone()), false).unwrap();
    assert_eq!(second, new_dir);
    assert_eq!(
        fs::read_to_string(new_dir.join("hostd.json")).unwrap(),
        r#"{"server":"https://new.example.com"}"#
    );
}

#[test]
fn config_dir_uses_new_when_neither_exists_and_windows_paths_and_falls_back_on_error() {
    let tmp = TempDir::new("cfg-edge");
    let empty_home = tmp.path().join("fresh");
    let resolved = resolve_config_dir_with(env_lookup(&[]), Some(empty_home.clone()), false);
    assert_eq!(resolved, Some(empty_home.join(".config").join("atmamis")));
    assert!(!empty_home.join(".config").join("atmamis").exists());

    // Windows APPDATA layout (no copy when neither exists; migrates when legacy exists).
    let win_appdata = tmp.path().join("appdata");
    let win_legacy = win_appdata.join("herdr-pocket");
    fs::create_dir_all(&win_legacy).unwrap();
    fs::write(win_legacy.join("config.json"), "{}").unwrap();
    let win_resolved = resolve_config_dir_with(
        env_lookup(&[("APPDATA", win_appdata.to_str().unwrap())]),
        Some(tmp.path().join("winhome")),
        true,
    );
    assert_eq!(win_resolved, Some(win_appdata.join("atmamis")));
    assert!(win_appdata.join("atmamis").join("config.json").is_file());
    assert!(win_legacy.join("config.json").is_file());

    // Migration failure fallback: parent dir is not writable (non-root Unix).
    #[cfg(unix)]
    if unsafe { libc::geteuid() } != 0 {
        use std::os::unix::fs::PermissionsExt;
        let ro_parent = tmp.path().join("ro-config");
        let ro_legacy = ro_parent.join("herdr-pocket");
        let ro_new = ro_parent.join("atmamis");
        fs::create_dir_all(&ro_legacy).unwrap();
        fs::write(ro_legacy.join("hostd.json"), r#"{"ok":true}"#).unwrap();
        fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o555)).unwrap();

        let fallback = resolve_or_migrate_config_dir(&ro_new, &ro_legacy);
        fs::set_permissions(&ro_parent, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(fallback, ro_legacy, "failed migration must fall back to legacy dir");
        assert!(!ro_new.exists());
    }
}

#[test]
fn state_dir_env_priority_and_legacy_fallback_without_copying() {
    let tmp = TempDir::new("state-dir");
    let home = tmp.path().join("home");
    let legacy_state = home.join(".local").join("state").join("herdr-pocket");
    let new_state = home.join(".local").join("state").join("atmamis");

    // 1. Neither exists -> new dir.
    assert_eq!(
        resolve_state_dir_with(env_lookup(&[]), Some(home.clone()), false),
        Some(new_state.clone())
    );

    // 2. Only legacy exists -> returns legacy and MUST NOT copy/create new dir.
    fs::create_dir_all(&legacy_state).unwrap();
    fs::write(legacy_state.join("sources.json"), "{}").unwrap();
    assert_eq!(
        resolve_state_dir_with(env_lookup(&[]), Some(home.clone()), false),
        Some(legacy_state.clone())
    );
    assert!(!new_state.exists(), "state dir fallback must NEVER copy into new dir");

    // 3. New exists -> prefers new dir.
    fs::create_dir_all(&new_state).unwrap();
    assert_eq!(
        resolve_state_dir_with(env_lookup(&[]), Some(home.clone()), false),
        Some(new_state.clone())
    );

    // 4. Explicit env precedence: ATMAMIS_STATE > ATMA_STATE > HERDR_POCKET_STATE.
    assert_eq!(
        resolve_state_dir_with(
            env_lookup(&[
                ("ATMAMIS_STATE", "/workspace/st-atmamis"),
                ("ATMA_STATE", "/workspace/st-atma"),
                ("HERDR_POCKET_STATE", "/workspace/st-legacy"),
            ]),
            Some(home.clone()),
            false,
        ),
        Some(PathBuf::from("/workspace/st-atmamis"))
    );
    assert_eq!(
        resolve_state_dir_with(
            env_lookup(&[
                ("ATMAMIS_STATE", " "),
                ("ATMA_STATE", "/workspace/st-atma"),
                ("HERDR_POCKET_STATE", "/workspace/st-legacy"),
            ]),
            Some(home.clone()),
            false,
        ),
        Some(PathBuf::from("/workspace/st-atma"))
    );
    assert_eq!(
        resolve_state_dir_with(
            env_lookup(&[("HERDR_POCKET_STATE", "/workspace/st-legacy")]),
            Some(home.clone()),
            false,
        ),
        Some(PathBuf::from("/workspace/st-legacy"))
    );

    // 5. Windows LOCALAPPDATA fallback without copying.
    let win_local = tmp.path().join("localappdata");
    let win_legacy = win_local.join("herdr-pocket");
    fs::create_dir_all(&win_legacy).unwrap();
    assert_eq!(
        resolve_state_dir_with(
            env_lookup(&[("LOCALAPPDATA", win_local.to_str().unwrap())]),
            Some(tmp.path().join("winhome")),
            true,
        ),
        Some(win_legacy)
    );
    assert!(!win_local.join("atmamis").exists());
}

#[test]
fn updater_assets_accept_both_atmamis_and_legacy_and_prefer_atmamis() {
    let suffixes = [
        "macos-arm64.dmg",
        "macos-x64.dmg",
        "windows-x64-setup.exe",
        "windows-x64.msi",
        "linux-x64.AppImage",
        "linux-x64.deb",
    ];
    for version in ["0.3.46", "0.3.46-beta.32"] {
        for suffix in suffixes {
            let new_name = format!("atmamis-{version}-{suffix}");
            let old_name = format!("herdr-pocket-{version}-{suffix}");
            assert!(is_valid_asset_name(&new_name), "{new_name}");
            assert!(is_valid_asset_name(&old_name), "{old_name}");
            assert!(asset_brand_priority(&new_name) < asset_brand_priority(&old_name));

            for repo in ["atmamis/atmamis", "atmamis/Atmamis", "Crosery/herdr-pocket"] {
                for asset in [&new_name, &old_name] {
                    let url = format!(
                        "https://github.com/{repo}/releases/download/v{version}/{asset}"
                    );
                    assert!(is_allowed_release_asset_url(&url, asset), "{url}");
                    let mirrored = format!("https://ghfast.top/{url}");
                    assert!(is_allowed_release_asset_url(&mirrored, asset), "{mirrored}");
                }
            }
            assert!(!is_allowed_release_asset_url(
                &format!("https://github.com/atmamis/atmamis-evil/releases/download/v{version}/{new_name}"),
                &new_name
            ));
            let relay_url = format!(
                "https://pocket.example.com/v1/releases/download/v{version}/{new_name}"
            );
            assert!(is_allowed_release_asset_url(&relay_url, &new_name));
            assert_eq!(extract_installer_version(&new_name).as_deref(), Some(version));
        }
    }

    assert!(is_valid_asset_name("other-app-0.3.46-macos-arm64.dmg"));
    assert!(!is_valid_asset_name("UPPER-APP-0.3.46-macos-arm64.dmg"));
    assert!(!is_valid_asset_name("bad_slug-0.3.46-macos-arm64.dmg"));
    assert!(!is_valid_asset_name("atmamis-0.3.46-macos-arm64.zip"));
    assert!(!is_valid_asset_name("../atmamis-0.3.46-macos-arm64.dmg"));

    // Preference when both new & legacy assets exist in the same release.
    let old_asset = GithubReleaseAsset {
        name: "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg".into(),
        size: 100,
        browser_download_url: "https://github.com/Crosery/herdr-pocket/releases/download/v0.3.46-beta.32/herdr-pocket-0.3.46-beta.32-macos-arm64.dmg".into(),
        sha256: None,
    };
    let new_asset = GithubReleaseAsset {
        name: "atmamis-0.3.46-beta.32-macos-arm64.dmg".into(),
        size: 100,
        browser_download_url: "https://github.com/atmamis/Atmamis/releases/download/v0.3.46-beta.32/atmamis-0.3.46-beta.32-macos-arm64.dmg".into(),
        sha256: None,
    };
    let both = vec![old_asset.clone(), new_asset.clone()];
    assert_eq!(
        select_preferred_release_asset(&both, "0.3.46-beta.32", "macos-arm64.dmg")
            .map(|a| a.name.as_str()),
        Some("atmamis-0.3.46-beta.32-macos-arm64.dmg")
    );
    let legacy_only = vec![old_asset];
    assert_eq!(
        select_preferred_release_asset(&legacy_only, "0.3.46-beta.32", "macos-arm64.dmg")
            .map(|a| a.name.as_str()),
        Some("herdr-pocket-0.3.46-beta.32-macos-arm64.dmg")
    );

    // Pruner handles mixed legacy + new installers cleanly.
    let tmp = TempDir::new("prune-mixed");
    fs::write(tmp.path().join("herdr-pocket-0.3.45-macos-arm64.dmg"), b"old").unwrap();
    fs::write(tmp.path().join("atmamis-0.3.46-macos-arm64.dmg"), b"new").unwrap();
    let report = prune_updates_dir(
        tmp.path(),
        PruneUpdatesOptions {
            current_version: Some("0.3.46".into()),
            now: SystemTime::now(),
            ..Default::default()
        },
    );
    assert_eq!(report.removed_files, 2);
}

#[test]
fn macos_bundle_picker_and_target_resolution_handle_rename_migration() {
    let tmp = TempDir::new("dmg-pick");
    let mnt_both = tmp.path().join("both");
    fs::create_dir_all(mnt_both.join(LEGACY_APP_BUNDLE_NAME)).unwrap();
    fs::create_dir_all(mnt_both.join(NEW_APP_BUNDLE_NAME)).unwrap();
    assert_eq!(
        pick_dmg_app_bundle(&mnt_both),
        Some(mnt_both.join(NEW_APP_BUNDLE_NAME))
    );

    let mnt_legacy = tmp.path().join("legacy");
    fs::create_dir_all(mnt_legacy.join(LEGACY_APP_BUNDLE_NAME)).unwrap();
    assert_eq!(
        pick_dmg_app_bundle(&mnt_legacy),
        Some(mnt_legacy.join(LEGACY_APP_BUNDLE_NAME))
    );

    // Running Herdr Pocket.app + staged Atmamis.app -> target sibling Atmamis.app & remove legacy.
    let (target, legacy) = resolve_macos_update_targets(
        Some(Path::new("/Applications/Herdr Pocket.app")),
        Path::new("/tmp/staged/Atmamis.app"),
    );
    assert_eq!(target, PathBuf::from("/Applications/Atmamis.app"));
    assert_eq!(legacy, Some(PathBuf::from("/Applications/Herdr Pocket.app")));

    // Already running Atmamis.app -> replace in place, no legacy to remove.
    let (target2, legacy2) = resolve_macos_update_targets(
        Some(Path::new("/Applications/Atmamis.app")),
        Path::new("/tmp/staged/Atmamis.app"),
    );
    assert_eq!(target2, PathBuf::from("/Applications/Atmamis.app"));
    assert_eq!(legacy2, None);

    // Custom user-renamed bundle -> preserve user's custom bundle path.
    let (target3, legacy3) = resolve_macos_update_targets(
        Some(Path::new("/Applications/MyCustom.app")),
        Path::new("/tmp/staged/Atmamis.app"),
    );
    assert_eq!(target3, PathBuf::from("/Applications/MyCustom.app"));
    assert_eq!(legacy3, None);
}

#[cfg(any(target_os = "macos", test))]
#[test]
fn codesign_identity_prefers_atmamis_local_signer_and_accepts_legacy_signer() {
    use herdr_pocket_desktop_lib::updater::pick_preferred_codesign_identity;
    let new_sha = "1111111111111111111111111111111111111111";
    let legacy_sha = "2222222222222222222222222222222222222222";
    let dev_sha = "3333333333333333333333333333333333333333";

    let both = format!(
        "  1) {dev_sha} \"Developer ID Application: Example Corp (TEAM1)\"\n  2) {legacy_sha} \"Herdr Pocket Local Signer\"\n  3) {new_sha} \"Atmamis Local Signer\"\n  3 valid identities found\n"
    );
    assert_eq!(pick_preferred_codesign_identity(&both).as_deref(), Some(new_sha));

    let legacy_only = format!(
        "  1) {dev_sha} \"Developer ID Application: Example Corp (TEAM1)\"\n  2) {legacy_sha} \"Herdr Pocket Local Signer\"\n  2 valid identities found\n"
    );
    assert_eq!(
        pick_preferred_codesign_identity(&legacy_only).as_deref(),
        Some(legacy_sha)
    );
}

#[cfg(unix)]
mod unix_script_tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn write_exec(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, content).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn make_mock_app(bundle: &Path, version: &str) {
        let macos = bundle.join("Contents/MacOS");
        fs::create_dir_all(&macos).unwrap();
        fs::write(
            bundle.join("Contents/Info.plist"),
            format!("<plist><string>{version}</string></plist>"),
        )
        .unwrap();
        write_exec(
            &macos.join("mock-app"),
            &format!("#!/bin/sh\ntrap '' TERM\nwhile true; do sleep 1; done\n# {version}\n"),
        );
    }

    #[test]
    fn macos_apply_update_script_migrates_herdr_pocket_app_to_atmamis_app_without_duplicates() {
        let tmp = TempDir::new("mac-rename-ok");
        let apps_dir = tmp.path().join("Applications");
        let legacy_app = apps_dir.join(LEGACY_APP_BUNDLE_NAME);
        let target_app = apps_dir.join(NEW_APP_BUNDLE_NAME);
        let staged_app = tmp.path().join("staged").join(NEW_APP_BUNDLE_NAME);
        let dmg_path = tmp.path().join("atmamis-0.3.46-beta.32-macos-arm64.dmg");
        let script_path = tmp.path().join("apply-update.sh");
        let log_path = tmp.path().join("apply-update.log");
        let lock_dir = tmp.path().join("apply-update.lock");
        let events_log = tmp.path().join("events.log");

        make_mock_app(&legacy_app, "0.3.46-beta.31");
        make_mock_app(&staged_app, "0.3.46-beta.32");
        fs::write(&dmg_path, b"fake-dmg").unwrap();
        write_exec(&script_path, macos_apply_update_script());

        let mock_ditto = tmp.path().join("mock-ditto.sh");
        write_exec(&mock_ditto, "#!/bin/sh\nset -e\ncp -R \"$1\" \"$2\"\n");

        let mock_lsreg = tmp.path().join("mock-lsreg.sh");
        write_exec(
            &mock_lsreg,
            &format!("#!/bin/sh\necho \"LSREG $*\" >> \"{}\"\n", events_log.display()),
        );

        let mock_open = tmp.path().join("mock-open.sh");
        write_exec(
            &mock_open,
            &format!(
                "#!/bin/sh\n[ -e \"{leg}\" ] && echo \"ERR_LEGACY_STILL_EXISTS\" >> \"{ev}\"\necho \"OPEN $*\" >> \"{ev}\"\n",
                leg = legacy_app.display(),
                ev = events_log.display()
            ),
        );

        // Spawn a lingering process running out of the LEGACY Herdr Pocket.app bundle and wait
        // deterministically for its ready marker (avoids sleep-race flakes under heavy host load).
        let ready_marker = tmp.path().join("legacy-proc.ready");
        write_exec(
            &legacy_app.join("Contents/MacOS/mock-app"),
            &format!(
                "#!/bin/sh\ntrap '' TERM\necho ready > \"{}\"\nwhile true; do sleep 1; done\n",
                ready_marker.display()
            ),
        );
        let mut legacy_proc = Command::new(legacy_app.join("Contents/MacOS/mock-app"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn legacy bundle process");
        let legacy_pid = legacy_proc.id();
        let ready_deadline = Instant::now() + Duration::from_secs(30);
        while !ready_marker.exists() && Instant::now() < ready_deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(ready_marker.exists(), "legacy mock-app failed to start in time");
        let reaper = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(30);
            while Instant::now() < deadline {
                if matches!(legacy_proc.try_wait(), Ok(Some(_))) {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            let _ = legacy_proc.kill();
            let _ = legacy_proc.wait();
            false
        });

        let status = Command::new("/bin/sh")
            .arg(&script_path)
            .arg("999998")
            .arg(&staged_app)
            .arg(&target_app)
            .arg(&dmg_path)
            .arg(&log_path)
            .arg(&lock_dir)
            .arg(&legacy_app)
            .env("ATMAMIS_UPDATE_OPEN_BIN", &mock_open)
            .env("ATMAMIS_UPDATE_LSREGISTER_BIN", &mock_lsreg)
            .env("ATMAMIS_UPDATE_DITTO_BIN", &mock_ditto)
            .env("ATMAMIS_UPDATE_GRACE_TICKS", "2")
            .env("ATMAMIS_UPDATE_TERM_TICKS", "3")
            .env("ATMAMIS_UPDATE_KILL_TICKS", "20")
            .env("ATMAMIS_UPDATE_SETTLE_SECS", "0.02")
            .env("ATMAMIS_UPDATE_SKIP_ADMIN_PROMPT", "1")
            .status()
            .expect("run apply-update.sh");

        let log_body = fs::read_to_string(&log_path).unwrap_or_default();
        assert!(status.success(), "apply-update.sh failed:\n{log_body}");
        assert!(
            reaper.join().unwrap(),
            "lingering process inside legacy Herdr Pocket.app (pid={legacy_pid}) must be terminated"
        );
        assert!(target_app.is_dir(), "Atmamis.app must be installed");
        assert!(!legacy_app.exists(), "legacy Herdr Pocket.app must be removed");
        assert!(!staged_app.exists(), "staged bundle must be removed");
        assert!(!dmg_path.exists(), "dmg must be removed");
        assert!(fs::read_to_string(target_app.join("Contents/Info.plist"))
            .unwrap()
            .contains("0.3.46-beta.32"));

        let events = fs::read_to_string(&events_log).unwrap_or_default();
        assert!(!events.contains("ERR_"), "unexpected errors:\n{events}");
        assert!(events.contains(&format!("LSREG -u {}", legacy_app.display())));
        assert!(events.contains(&format!("LSREG -f {}", target_app.display())));
        assert!(events.contains(&format!("OPEN {}", target_app.display())));
    }

    #[test]
    fn macos_apply_update_script_keeps_legacy_bundle_intact_on_swap_failure() {
        let tmp = TempDir::new("mac-rename-fail");
        let apps_dir = tmp.path().join("Applications");
        let legacy_app = apps_dir.join(LEGACY_APP_BUNDLE_NAME);
        let target_app = apps_dir.join(NEW_APP_BUNDLE_NAME);
        let staged_app = tmp.path().join("staged").join(NEW_APP_BUNDLE_NAME);
        let script_path = tmp.path().join("apply-update.sh");
        let log_path = tmp.path().join("apply-update.log");
        let lock_dir = tmp.path().join("apply-update.lock");
        let open_log = tmp.path().join("open.log");

        make_mock_app(&legacy_app, "0.3.46-beta.31");
        make_mock_app(&staged_app, "0.3.46-beta.32");
        write_exec(&script_path, macos_apply_update_script());

        let failing_ditto = tmp.path().join("failing-ditto.sh");
        write_exec(&failing_ditto, "#!/bin/sh\nexit 1\n");
        let mock_open = tmp.path().join("mock-open.sh");
        write_exec(
            &mock_open,
            &format!("#!/bin/sh\necho OPEN >> \"{}\"\n", open_log.display()),
        );

        let status = Command::new("/bin/sh")
            .arg(&script_path)
            .arg("999997")
            .arg(&staged_app)
            .arg(&target_app)
            .arg("")
            .arg(&log_path)
            .arg(&lock_dir)
            .arg(&legacy_app)
            .env("ATMAMIS_UPDATE_OPEN_BIN", &mock_open)
            .env("ATMAMIS_UPDATE_DITTO_BIN", &failing_ditto)
            .env("ATMAMIS_UPDATE_SETTLE_SECS", "0.02")
            .env("ATMAMIS_UPDATE_SKIP_ADMIN_PROMPT", "1")
            .status()
            .expect("run apply-update.sh");

        assert!(!status.success());
        assert!(legacy_app.is_dir(), "legacy Herdr Pocket.app must remain intact on failure");
        assert!(!target_app.exists(), "Atmamis.app must not be created on failure");
        assert!(staged_app.is_dir(), "staged bundle must remain preserved on failure");
        assert!(!open_log.exists(), "must not relaunch on failure");
    }

    #[test]
    fn linux_apply_update_script_prefers_atmamis_env_and_exports_both_launcher_vars() {
        let tmp = TempDir::new("linux-dual-env");
        let script = tmp.path().join("apply-update-linux.sh");
        let log = tmp.path().join("apply-update-linux.log");
        let lock = tmp.path().join("apply-update-linux.lock");
        let child_log = tmp.path().join("custom-child.log");
        let new_img = tmp.path().join("atmamis-0.3.46-beta.32-linux-x64.AppImage");
        let new_launcher = tmp.path().join("atmamis-launcher.sh");
        let old_launcher = tmp.path().join("legacy-launcher.sh");
        let seen = tmp.path().join("seen.log");

        write_exec(&script, linux_apply_update_script());
        write_exec(&new_img, "#!/bin/sh\nexit 0\n");
        write_exec(&old_launcher, "#!/bin/sh\necho WRONG_LEGACY\nexit 1\n");
        write_exec(
            &new_launcher,
            &format!(
                "#!/bin/sh\nprintf 'ARG=%s NEW=%s OLD=%s\\n' \"$1\" \"$ATMAMIS_DESKTOP_LAUNCHER\" \"$HERDR_POCKET_DESKTOP_LAUNCHER\" > \"{}\"\nexit 0\n",
                seen.display()
            ),
        );

        let status = Command::new("/bin/sh")
            .arg(&script)
            .arg("999999")
            .arg(&new_img)
            .arg("")
            .arg(&log)
            .arg(&lock)
            .env("ATMAMIS_DESKTOP_LAUNCHER", &new_launcher)
            .env("HERDR_POCKET_DESKTOP_LAUNCHER", &old_launcher)
            .env("ATMAMIS_CHILD_LOG", &child_log)
            .env("ATMAMIS_LAUNCH_PROBE_TICKS", "2")
            .env("ATMAMIS_UPDATE_SETTLE_SECS", "0.02")
            .status()
            .expect("run linux updater script");

        let log_body = fs::read_to_string(&log).unwrap_or_default();
        assert!(status.success(), "linux updater failed:\n{log_body}");
        let seen_body = fs::read_to_string(&seen).unwrap_or_default();
        assert_eq!(
            seen_body.trim(),
            format!(
                "ARG={} NEW={} OLD={}",
                new_img.display(),
                new_launcher.display(),
                new_launcher.display()
            )
        );
        assert!(child_log.exists(), "ATMAMIS_CHILD_LOG should be used");
    }

    #[test]
    fn macos_osascript_elevation_rolls_back_target_when_legacy_removal_fails() {
        let script = macos_apply_update_script();
        // Verify the embedded AppleScript keeps HAD_TARGET & bakApp until after legApp removal
        // and rolls back dstApp + restores bakApp on failure before exiting non-zero.
        let apple_start = script.find("<<'APPLESCRIPT'").expect("osascript block");
        let apple_end = script[apple_start..].find("\nAPPLESCRIPT").expect("end of osascript block");
        let apple = &script[apple_start..apple_start + apple_end];
        assert!(apple.contains("HAD_TARGET=0;"), "must track HAD_TARGET in elevated swap");
        assert!(apple.contains("HAD_TARGET=1;"), "must mark HAD_TARGET=1 when dstApp pre-exists");
        assert!(
            apple.contains("if mv \" & quoted form of legApp & \" \" & quoted form of legBak & \"; then rm -rf \" & quoted form of legBak & \"; else rm -rf \" & quoted form of dstApp & \" || true; [ \\\"$HAD_TARGET\\\" -eq 1 ] && mv \" & quoted form of bakApp & \" \" & quoted form of dstApp & \" || true; exit 1; fi"),
            "elevated swap must roll back dstApp and restore bakApp if removing legApp fails"
        );
        assert!(
            apple.contains("[ \\\"$HAD_TARGET\\\" -eq 1 ] && rm -rf \" & quoted form of bakApp & \" || true"),
            "bakApp cleanup must happen only after legApp removal succeeds"
        );

        // Execute the exact rollback shell logic against a real directory layout where moving legApp fails,
        // proving both fresh migration (HAD_TARGET=0) and existing-target upgrade (HAD_TARGET=1) leave zero dual-app residue.
        let tmp = TempDir::new("macos-osa-rollback");
        let apps = tmp.path().join("Applications");
        let staged = tmp.path().join("staged/Atmamis.app");
        let dst = apps.join("Atmamis.app");
        let leg = apps.join("Herdr Pocket.app");
        fs::create_dir_all(staged.join("Contents")).unwrap();
        fs::write(staged.join("Contents/version.txt"), "new-b32").unwrap();
        fs::create_dir_all(leg.join("Contents")).unwrap();
        fs::write(leg.join("Contents/version.txt"), "legacy-b31").unwrap();

        // Case 1: HAD_TARGET=0 (fresh migration from Herdr Pocket.app -> Atmamis.app) with failing legApp move
        let case1_sh = format!(
            "set -e; HAD_TARGET=0; TMP='{dst}.updating-1'; BAK='{dst}.backup-1'; LEG='{leg}'; DST='{dst}'; \
             cp -R '{src}' \"$TMP\"; \
             if [ -e \"$DST\" ]; then HAD_TARGET=1; mv \"$DST\" \"$BAK\"; mv \"$TMP\" \"$DST\"; else mv \"$TMP\" \"$DST\"; fi; \
             if [ -e \"$LEG\" ]; then if false; then :; else rm -rf \"$DST\" || true; [ \"$HAD_TARGET\" -eq 1 ] && mv \"$BAK\" \"$DST\" || true; exit 1; fi; fi",
            dst = dst.display(),
            leg = leg.display(),
            src = staged.display(),
        );
        let st1 = Command::new("/bin/sh").arg("-c").arg(&case1_sh).status().unwrap();
        assert!(!st1.success(), "case 1 must fail when legacy removal fails");
        assert!(!dst.exists(), "case 1 must roll back Atmamis.app so no dual app remains");
        assert_eq!(fs::read_to_string(leg.join("Contents/version.txt")).unwrap(), "legacy-b31");

        // Case 2: HAD_TARGET=1 (both pre-exist) with failing legApp move restores original Atmamis.app from bakApp
        fs::create_dir_all(dst.join("Contents")).unwrap();
        fs::write(dst.join("Contents/version.txt"), "old-atmamis").unwrap();
        let st2 = Command::new("/bin/sh").arg("-c").arg(&case1_sh).status().unwrap();
        assert!(!st2.success(), "case 2 must fail when legacy removal fails");
        assert_eq!(
            fs::read_to_string(dst.join("Contents/version.txt")).unwrap(),
            "old-atmamis",
            "case 2 must restore original Atmamis.app from bakApp"
        );
        assert_eq!(fs::read_to_string(leg.join("Contents/version.txt")).unwrap(), "legacy-b31");
    }
}
