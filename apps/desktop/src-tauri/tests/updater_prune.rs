use herdr_pocket_desktop_lib::updater_prune::{
    compare_semver_str, extract_installer_version, is_installer_file_name,
    is_protected_entry_name, prune_after_verified_download, prune_updates_dir,
    PruneUpdatesOptions, MAX_RETAINED_INSTALLERS, STALE_PART_AGE, STALE_STAGE_AGE,
};
use std::cmp::Ordering;
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering as AtomicOrdering};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

struct TempDirGuard(PathBuf);

impl TempDirGuard {
    fn new(tag: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(1);
        let id = SEQ.fetch_add(1, AtomicOrdering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "hp-updater-prune-{tag}-{}-{id}",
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

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn write_file_with_mtime(path: &Path, bytes: &[u8], mtime: SystemTime) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("create parent dirs");
    }
    let mut f = File::create(path).expect("create fixture file");
    f.write_all(bytes).expect("write fixture bytes");
    f.sync_data().ok();
    f.set_modified(mtime).expect("set file mtime");
}

#[test]
fn startup_prune_clears_17_legacy_artifacts_while_preserving_helpers_locks_logs_and_preserved_names()
{
    let tmp = TempDirGuard::new("legacy-17");
    let updates = tmp.path().join("updates");
    fs::create_dir_all(&updates).unwrap();

    let now = SystemTime::now();
    let old_mtime = now - Duration::from_secs(7200);
    let mut expected_freed = 0u64;

    // 11 legacy .dmg files covering numeric prerelease ordering (beta.1 .. beta.11, incl. beta.2 & beta.10).
    let mut legacy_files: Vec<String> = (1..=11)
        .map(|n| format!("herdr-pocket-0.3.46-beta.{n}-macos-arm64.dmg"))
        .collect();
    // 4 orphaned .part files.
    for n in [3, 7, 9, 10] {
        legacy_files.push(format!("herdr-pocket-0.3.46-beta.{n}-macos-arm64.dmg.part"));
    }
    for (idx, name) in legacy_files.iter().enumerate() {
        let payload = vec![b'x'; 256 + idx * 17];
        expected_freed += payload.len() as u64;
        write_file_with_mtime(&updates.join(name), &payload, old_mtime);
    }

    // 2 orphaned stage-* directories (11 + 4 + 2 = 17 legacy artifacts total).
    let stage1_payload = b"staged-binary-one";
    let stage2_payload = b"staged-binary-two-bytes";
    expected_freed += (stage1_payload.len() + stage2_payload.len()) as u64;
    write_file_with_mtime(
        &updates.join("stage-0.3.46-beta.8/Herdr Pocket.app/Contents/MacOS/bin"),
        stage1_payload,
        old_mtime,
    );
    write_file_with_mtime(
        &updates.join("stage-0.3.46-beta.9/payload.bin"),
        stage2_payload,
        old_mtime,
    );

    // Protected files & explicitly preserved entries.
    let protected_files = [
        "relaunch.sh",
        "apply-update.sh",
        "apply-update.log",
        "apply-update-linux.log",
        "update.lock",
        "apply-update.lock",
        "herdr-pocket-0.3.46-beta.11-macos-x64.dmg",
    ];
    for name in protected_files {
        write_file_with_mtime(&updates.join(name), b"keep-me", old_mtime);
    }
    write_file_with_mtime(
        &updates.join("stage-preserved-active/marker.txt"),
        b"active-stage",
        old_mtime,
    );

    let mut preserve_names = BTreeSet::new();
    preserve_names.insert("herdr-pocket-0.3.46-beta.11-macos-x64.dmg".to_string());
    preserve_names.insert("stage-preserved-active".to_string());

    let report = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            preserve_names,
            download_in_flight: false,
            is_startup: true,
            now,
            should_abort: None,
        },
    );

    assert_eq!(report.removed_files, 15);
    assert_eq!(report.removed_dirs, 2);
    assert_eq!(report.freed_bytes, expected_freed);
    assert_eq!(report.warnings, 0);

    for name in &legacy_files {
        assert!(!updates.join(name).exists(), "expected {name} to be pruned");
    }
    assert!(!updates.join("stage-0.3.46-beta.8").exists());
    assert!(!updates.join("stage-0.3.46-beta.9").exists());

    for name in protected_files {
        assert!(
            updates.join(name).is_file(),
            "protected entry {name} must survive startup prune"
        );
    }
    assert!(updates.join("stage-preserved-active/marker.txt").is_file());
}

#[test]
fn in_flight_download_preserves_active_and_recent_parts_but_prunes_stale_6h_orphans() {
    let tmp = TempDirGuard::new("in-flight-parts");
    let updates = tmp.path().join("updates");
    fs::create_dir_all(&updates).unwrap();

    let now = SystemTime::now();
    let ancient = now - Duration::from_secs(24 * 60 * 60);
    let exact_stale = now - STALE_PART_AGE;
    let recent = now - (STALE_PART_AGE - Duration::from_secs(60));
    let future_skew = now + Duration::from_secs(600);

    let active_dmg = "herdr-pocket-0.3.46-beta.12-macos-arm64.dmg";
    let active_part = "herdr-pocket-0.3.46-beta.12-macos-arm64.dmg.part";
    let recent_orphan = "herdr-pocket-0.3.46-beta.10-macos-arm64.dmg.part";
    let future_orphan = "herdr-pocket-0.3.46-beta.11-macos-arm64.dmg.part";
    let boundary_orphan = "herdr-pocket-0.3.46-beta.8-macos-arm64.dmg.part";
    let ancient_orphan = "herdr-pocket-0.3.46-beta.7-macos-arm64.dmg.part";

    // Even if active files have old mtimes, preserve_names must protect them unconditionally.
    write_file_with_mtime(&updates.join(active_dmg), b"active-dmg", ancient);
    write_file_with_mtime(&updates.join(active_part), b"active-part", ancient);
    write_file_with_mtime(&updates.join(recent_orphan), b"recent-part", recent);
    write_file_with_mtime(&updates.join(future_orphan), b"future-part", future_skew);
    write_file_with_mtime(&updates.join(boundary_orphan), b"boundary-part", exact_stale);
    write_file_with_mtime(&updates.join(ancient_orphan), b"ancient-part", ancient);

    let mut preserve_names = BTreeSet::new();
    preserve_names.insert(active_dmg.to_string());
    preserve_names.insert(active_part.to_string());

    let report_inflight = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            preserve_names: preserve_names.clone(),
            download_in_flight: true,
            is_startup: false,
            now,
            should_abort: None,
        },
    );

    assert_eq!(report_inflight.removed_files, 2);
    assert_eq!(report_inflight.warnings, 0);
    assert!(updates.join(active_dmg).is_file());
    assert!(updates.join(active_part).is_file());
    assert!(updates.join(recent_orphan).is_file());
    assert!(updates.join(future_orphan).is_file());
    assert!(!updates.join(boundary_orphan).exists());
    assert!(!updates.join(ancient_orphan).exists());

    // Once download_in_flight == false, unprotected recent/future .part files are cleaned immediately,
    // while preserve_names entries still survive.
    let report_idle = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            preserve_names,
            download_in_flight: false,
            is_startup: false,
            now,
            should_abort: None,
        },
    );
    assert_eq!(report_idle.removed_files, 2);
    assert!(!updates.join(recent_orphan).exists());
    assert!(!updates.join(future_orphan).exists());
    assert!(updates.join(active_dmg).is_file());
    assert!(updates.join(active_part).is_file());
}

#[cfg(unix)]
#[test]
fn symlinks_inside_updates_and_stage_dirs_never_follow_or_delete_external_targets() {
    use std::os::unix::fs::symlink;

    let tmp = TempDirGuard::new("symlink-safety");
    let updates = tmp.path().join("updates");
    let external_dir = tmp.path().join("external-important-dir");
    let external_nested = external_dir.join("nested");
    let external_file = tmp.path().join("external-important.dmg");
    fs::create_dir_all(&updates).unwrap();
    fs::create_dir_all(&external_nested).unwrap();

    let now = SystemTime::now();
    let old = now - Duration::from_secs(10 * 60 * 60);
    write_file_with_mtime(&external_file, b"external-installer-bytes", old);
    write_file_with_mtime(&external_dir.join("precious.txt"), b"do-not-delete", old);
    write_file_with_mtime(&external_nested.join("keep.bin"), b"intact", old);

    // Top-level symlinks mimicking legacy installer, stale .part, and stage-* dir.
    symlink(
        &external_file,
        updates.join("herdr-pocket-0.3.46-beta.1-macos-arm64.dmg"),
    )
    .expect("create file symlink");
    symlink(&external_file, updates.join("stale-link.dmg.part")).expect("create part symlink");
    symlink(&external_dir, updates.join("stage-symlink-escape")).expect("create dir symlink");

    // Real stage-* directory containing both a regular file and nested symlinks pointing outside.
    let stage_nested = updates.join("stage-nested-link");
    fs::create_dir_all(&stage_nested).unwrap();
    write_file_with_mtime(&stage_nested.join("scratch.tmp"), b"temp", old);
    symlink(&external_dir, stage_nested.join("escape-dir")).expect("create nested dir symlink");
    symlink(&external_file, stage_nested.join("escape-file")).expect("create nested file symlink");

    let report = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            preserve_names: BTreeSet::new(),
            download_in_flight: false,
            is_startup: true,
            now,
            should_abort: None,
        },
    );

    assert!(
        report.skipped_symlinks >= 5,
        "expected >= 5 skipped symlinks, got {}",
        report.skipped_symlinks
    );
    assert_eq!(
        fs::read(&external_file).unwrap(),
        b"external-installer-bytes"
    );
    assert_eq!(
        fs::read(external_dir.join("precious.txt")).unwrap(),
        b"do-not-delete"
    );
    assert_eq!(fs::read(external_nested.join("keep.bin")).unwrap(), b"intact");

    // Even if `updates` root path itself is a symlink to external_dir, prune must skip it cleanly.
    let root_symlink = tmp.path().join("updates-root-symlink");
    symlink(&external_dir, &root_symlink).expect("create root symlink");
    let root_report = prune_updates_dir(
        &root_symlink,
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            is_startup: true,
            now,
            ..Default::default()
        },
    );
    assert_eq!(root_report.skipped_symlinks, 1);
    assert_eq!(root_report.removed_files, 0);
    assert_eq!(root_report.removed_dirs, 0);
    assert!(external_dir.join("precious.txt").is_file());
}

#[test]
fn semver_ordering_prunes_obsolete_versions_and_retains_only_newest_single_newer_installer() {
    assert_eq!(MAX_RETAINED_INSTALLERS, 1);
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta.2-macos-arm64.dmg").as_deref(),
        Some("0.3.46-beta.2")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta.10-macos-arm64.dmg").as_deref(),
        Some("0.3.46-beta.10")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-macos-arm64.dmg").as_deref(),
        Some("0.3.46")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-windows-x64-setup.exe").as_deref(),
        Some("0.3.46")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta.12-linux-x86_64.AppImage").as_deref(),
        Some("0.3.46-beta.12")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket_0.3.46-rc.1_amd64.deb").as_deref(),
        Some("0.3.46-rc.1")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-v0.3.46.tar.gz").as_deref(),
        Some("0.3.46")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-x64.msi").as_deref(),
        Some("0.3.46")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta.11.zip").as_deref(),
        Some("0.3.46-beta.11")
    );
    assert!(is_installer_file_name("herdr-pocket-0.3.46.tar.gz"));
    assert!(!is_installer_file_name("herdr-pocket-0.3.46.dmg.part"));

    // Verify numeric prerelease ordering: beta.2 < beta.10 < beta.11 < 0.3.46 (NOT lexicographic).
    assert_eq!(
        compare_semver_str("0.3.46-beta.2", "0.3.46-beta.10"),
        Ordering::Less
    );
    assert_eq!(
        compare_semver_str("0.3.46-beta.10", "0.3.46-beta.11"),
        Ordering::Less
    );
    assert_eq!(
        compare_semver_str("0.3.46-beta.11", "0.3.46"),
        Ordering::Less
    );

    // Case A: running 0.3.46-beta.11 with obsolete versions + 3 newer installers -> keep ONLY newest mtime.
    let tmp_a = TempDirGuard::new("semver-beta11");
    let now = SystemTime::now();
    let old_beta2 = "herdr-pocket-0.3.46-beta.2-macos-arm64.dmg";
    let old_beta10 = "herdr-pocket-0.3.46-beta.10-macos-arm64.dmg";
    let old_beta11 = "herdr-pocket-0.3.46-beta.11-windows-x64-setup.exe";
    let newer_1 = "herdr-pocket-0.3.46-beta.12-macos-arm64.dmg";
    let newer_2 = "herdr-pocket-0.3.46-macos-arm64.dmg";
    let newer_3_newest_mtime = "herdr-pocket-0.3.46-beta.13-linux-x86_64.AppImage";

    write_file_with_mtime(&tmp_a.path().join(old_beta2), b"b2", now - Duration::from_secs(500));
    write_file_with_mtime(&tmp_a.path().join(old_beta10), b"b10", now - Duration::from_secs(400));
    write_file_with_mtime(&tmp_a.path().join(old_beta11), b"b11", now - Duration::from_secs(10));
    write_file_with_mtime(&tmp_a.path().join(newer_1), b"n1", now - Duration::from_secs(300));
    write_file_with_mtime(&tmp_a.path().join(newer_2), b"n2", now - Duration::from_secs(200));
    write_file_with_mtime(
        &tmp_a.path().join(newer_3_newest_mtime),
        b"n3-newest",
        now - Duration::from_secs(30),
    );

    let report_a = prune_updates_dir(
        tmp_a.path(),
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            now,
            ..Default::default()
        },
    );
    assert_eq!(report_a.removed_files, 5);
    assert!(!tmp_a.path().join(old_beta2).exists());
    assert!(!tmp_a.path().join(old_beta10).exists());
    assert!(!tmp_a.path().join(old_beta11).exists());
    assert!(!tmp_a.path().join(newer_1).exists());
    assert!(!tmp_a.path().join(newer_2).exists());
    assert!(tmp_a.path().join(newer_3_newest_mtime).is_file());

    // Case B: running stable 0.3.46 removes beta.11 and all 0.3.46 formats while keeping 0.3.47.
    let tmp_b = TempDirGuard::new("semver-stable");
    let obsolete_all = [
        "herdr-pocket-0.3.46-beta.11-macos-arm64.dmg",
        "herdr-pocket-0.3.46-macos-arm64.dmg",
        "herdr-pocket-0.3.46-x64.msi",
        "herdr-pocket_0.3.46_amd64.deb",
        "herdr-pocket-0.3.46.zip",
        "herdr-pocket-0.3.46.tar.gz",
    ];
    for name in obsolete_all {
        write_file_with_mtime(&tmp_b.path().join(name), b"obs", now - Duration::from_secs(60));
    }
    let next_release = "herdr-pocket-0.3.47-macos-arm64.dmg";
    write_file_with_mtime(&tmp_b.path().join(next_release), b"next", now - Duration::from_secs(30));

    let report_b = prune_updates_dir(
        tmp_b.path(),
        PruneUpdatesOptions {
            current_version: Some("0.3.46".to_string()),
            now,
            ..Default::default()
        },
    );
    assert_eq!(report_b.removed_files, obsolete_all.len());
    for name in obsolete_all {
        assert!(!tmp_b.path().join(name).exists(), "{name} should be pruned");
    }
    assert!(tmp_b.path().join(next_release).is_file());
}

#[test]
fn post_verify_prune_keeps_verified_final_path_and_stage_age_threshold_is_enforced() {
    let tmp = TempDirGuard::new("post-verify-and-stage");
    let updates = tmp.path().join("updates");
    fs::create_dir_all(&updates).unwrap();

    let now = SystemTime::now();
    let old = now - Duration::from_secs(3600);
    let verified = "herdr-pocket-0.3.46-beta.13-macos-arm64.dmg";
    let older_beta12 = "herdr-pocket-0.3.46-beta.12-macos-arm64.dmg";
    let older_beta11 = "herdr-pocket-0.3.46-beta.11-macos-arm64.dmg";
    let leftover_part = "herdr-pocket-0.3.46-beta.12-macos-arm64.dmg.part";

    write_file_with_mtime(&updates.join(verified), b"verified-installer", now);
    write_file_with_mtime(&updates.join(older_beta12), b"old-b12", old);
    write_file_with_mtime(&updates.join(older_beta11), b"old-b11", old);
    write_file_with_mtime(&updates.join(leftover_part), b"stale-part", now);
    write_file_with_mtime(&updates.join("relaunch.sh"), b"#!/bin/sh", old);
    write_file_with_mtime(&updates.join("apply-update.log"), b"log", old);
    write_file_with_mtime(
        &updates.join("staged/Herdr Pocket.app/Contents/Info.plist"),
        b"active-staged",
        old,
    );

    let post_report = prune_after_verified_download(
        &updates,
        verified,
        Some("staged"),
        "0.3.46-beta.13",
        "0.3.46-beta.11",
        None,
    );
    assert_eq!(post_report.removed_files, 3);
    assert_eq!(post_report.removed_dirs, 0);
    assert_eq!(post_report.warnings, 0);
    assert!(updates.join(verified).is_file());
    assert!(updates.join("staged/Herdr Pocket.app/Contents/Info.plist").is_file());
    assert!(updates.join("relaunch.sh").is_file());
    assert!(updates.join("apply-update.log").is_file());
    assert!(!updates.join(older_beta12).exists());
    assert!(!updates.join(older_beta11).exists());
    assert!(!updates.join(leftover_part).exists());

    // Deterministic stage-* and `staged` threshold test via injected clock (no sleeps).
    let stage_dir = updates.join("stage-live");
    fs::create_dir_all(&stage_dir).unwrap();
    fs::write(stage_dir.join("app.bin"), b"staging-bytes").unwrap();
    let stage_mtime = fs::symlink_metadata(&stage_dir)
        .unwrap()
        .modified()
        .unwrap();

    // Remove the earlier old `staged` first via startup prune (when not preserved) and confirm cleanup.
    let clean_staged = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            preserve_names: [verified.to_string(), "stage-live".to_string()].into_iter().collect(),
            is_startup: true,
            now: stage_mtime,
            ..Default::default()
        },
    );
    assert_eq!(clean_staged.removed_dirs, 1);
    assert!(!updates.join("staged").exists());
    assert!(stage_dir.is_dir());

    // Non-startup, 1s under STALE_STAGE_AGE (1h) -> retained.
    let before_threshold = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            is_startup: false,
            now: stage_mtime + (STALE_STAGE_AGE - Duration::from_secs(1)),
            ..Default::default()
        },
    );
    assert_eq!(before_threshold.removed_dirs, 0);
    assert!(stage_dir.is_dir());

    // Non-startup, at STALE_STAGE_AGE (1h) -> removed.
    let at_threshold = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            is_startup: false,
            now: stage_mtime + STALE_STAGE_AGE,
            ..Default::default()
        },
    );
    assert_eq!(at_threshold.removed_dirs, 1);
    assert!(!stage_dir.exists());

    // Startup mode clears a brand-new stage-* dir (age 0s) immediately unless in preserve_names.
    let startup_stage = updates.join("stage-fresh-startup");
    fs::create_dir_all(&startup_stage).unwrap();
    fs::write(startup_stage.join("file.tmp"), b"123").unwrap();
    let startup_mtime = fs::symlink_metadata(&startup_stage)
        .unwrap()
        .modified()
        .unwrap();
    let startup_report = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            is_startup: true,
            now: startup_mtime,
            ..Default::default()
        },
    );
    assert_eq!(startup_report.removed_dirs, 1);
    assert!(!startup_stage.exists());

    // Missing updates/ directory is a clean zero-warning no-op.
    let missing_report = prune_updates_dir(&tmp.path().join("does-not-exist"), PruneUpdatesOptions::default());
    assert_eq!(missing_report.removed_files, 0);
    assert_eq!(missing_report.removed_dirs, 0);
    assert_eq!(missing_report.warnings, 0);
}

#[test]
fn numeric_prerelease_and_platform_suffix_and_unversioned_and_unexpected_files_behave_strictly() {
    let tmp = TempDirGuard::new("edge-semver-and-misc");
    let now = SystemTime::now();

    // Numeric prerelease guard: running beta.3 must DELETE beta.2 but KEEP beta.10 (would fail under lexicographic cmp).
    let b2 = "herdr-pocket-0.3.46-beta.2-macos-arm64.dmg";
    let b10 = "herdr-pocket-0.3.46-beta.10-macos-arm64.dmg";
    write_file_with_mtime(&tmp.path().join(b2), b"b2", now - Duration::from_secs(60));
    write_file_with_mtime(&tmp.path().join(b10), b"b10", now - Duration::from_secs(60));
    // Non-installer unexpected file & unrelated subdir must never be touched; unprotected `staged/` IS pruned.
    write_file_with_mtime(&tmp.path().join("notes.txt"), b"keep-notes", now - Duration::from_secs(60));
    write_file_with_mtime(&tmp.path().join("custom-meta/info.json"), b"{}", now - Duration::from_secs(60));
    write_file_with_mtime(&tmp.path().join("staged/Herdr Pocket.app/Info.plist"), b"plist", now - Duration::from_secs(60));

    let rep1 = prune_updates_dir(
        tmp.path(),
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.3".to_string()),
            is_startup: true,
            now,
            ..Default::default()
        },
    );
    assert_eq!(rep1.removed_files, 1);
    assert_eq!(rep1.removed_dirs, 1);
    assert!(!tmp.path().join(b2).exists());
    assert!(tmp.path().join(b10).is_file());
    assert!(tmp.path().join("notes.txt").is_file());
    assert!(tmp.path().join("custom-meta/info.json").is_file());
    assert!(!tmp.path().join("staged").exists());

    // Stable release with `-macos-arm64` suffix must NOT be misparsed as prerelease `0.3.46-macos-arm64` (< 0.3.46-rc.1).
    let tmp_rc = TempDirGuard::new("rc-vs-stable");
    let stable_dmg = "herdr-pocket-0.3.46-macos-arm64.dmg";
    write_file_with_mtime(&tmp_rc.path().join(stable_dmg), b"stable", now - Duration::from_secs(60));
    let rep_rc = prune_updates_dir(
        tmp_rc.path(),
        PruneUpdatesOptions {
            current_version: Some("0.3.46-rc.1".to_string()),
            now,
            ..Default::default()
        },
    );
    assert_eq!(rep_rc.removed_files, 0);
    assert!(tmp_rc.path().join(stable_dmg).is_file());

    // Unversioned installers (and 4-part non-semver numbers) obey MAX_RETAINED_INSTALLERS = 1 by mtime.
    assert_eq!(extract_installer_version("herdr-pocket-1.2.3.4-macos.dmg"), None);
    let tmp_unver = TempDirGuard::new("unversioned-cap");
    write_file_with_mtime(&tmp_unver.path().join("a.dmg"), b"a", now - Duration::from_secs(300));
    write_file_with_mtime(&tmp_unver.path().join("b.dmg"), b"b", now - Duration::from_secs(10));
    write_file_with_mtime(&tmp_unver.path().join("c.dmg"), b"c", now - Duration::from_secs(200));
    let rep_unver = prune_updates_dir(
        tmp_unver.path(),
        PruneUpdatesOptions {
            current_version: Some("0.3.46".to_string()),
            now,
            ..Default::default()
        },
    );
    assert_eq!(rep_unver.removed_files, 2);
    assert!(!tmp_unver.path().join("a.dmg").exists());
    assert!(tmp_unver.path().join("b.dmg").is_file());
    assert!(!tmp_unver.path().join("c.dmg").exists());
}

#[cfg(unix)]
#[test]
fn best_effort_records_warning_on_unreadable_stage_dir_without_blocking_other_prunes() {
    use std::os::unix::fs::PermissionsExt;

    let tmp = TempDirGuard::new("best-effort-perm");
    let updates = tmp.path().join("updates");
    let locked_stage = updates.join("stage-locked");
    fs::create_dir_all(&locked_stage).unwrap();
    fs::write(locked_stage.join("file.bin"), b"locked").unwrap();

    let now = SystemTime::now();
    let old = now - Duration::from_secs(7200);
    let removable = updates.join("herdr-pocket-0.3.46-beta.5-macos-arm64.dmg");
    write_file_with_mtime(&removable, b"removable-dmg", old);

    // Make stage-locked unreadable/unwritable so pruning it hits permission error on non-root users.
    fs::set_permissions(&locked_stage, fs::Permissions::from_mode(0o000)).unwrap();

    let report = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            is_startup: true,
            now,
            ..Default::default()
        },
    );

    // Always restore permissions so TempDirGuard cleanup succeeds.
    fs::set_permissions(&locked_stage, fs::Permissions::from_mode(0o755)).unwrap();

    assert!(!removable.exists(), "other removable installers must still be pruned");
    assert_eq!(report.removed_files, 1);
    let is_root = unsafe { libc::geteuid() == 0 };
    if !is_root {
        assert!(
            report.warnings >= 1,
            "permission error on locked stage dir must be counted in warnings"
        );
    }
}

#[test]
fn should_abort_callback_immediately_halts_remaining_deletions_without_toctou_race() {
    let tmp = TempDirGuard::new("abort-callback");
    let updates = tmp.path().join("updates");
    fs::create_dir_all(&updates).unwrap();
    let now = SystemTime::now();
    let old = now - Duration::from_secs(7200);

    for n in 1..=6 {
        write_file_with_mtime(
            &updates.join(format!("herdr-pocket-0.3.46-beta.{n}-macos-arm64.dmg")),
            b"payload",
            old,
        );
    }

    // (1) Pre-armed abort stops before deleting a single file.
    let pre_aborted = Arc::new(AtomicBool::new(true));
    let pre_flag = Arc::clone(&pre_aborted);
    let rep_pre = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            is_startup: true,
            now,
            should_abort: Some(Arc::new(move || pre_flag.load(AtomicOrdering::SeqCst))),
            ..Default::default()
        },
    );
    assert!(rep_pre.aborted);
    assert_eq!(rep_pre.removed_files, 0);
    assert_eq!(fs::read_dir(&updates).unwrap().count(), 6);

    // (2) Mid-flight abort triggered right after the 1st file is deleted blocks the remaining 5.
    let dir_watch = updates.clone();
    let rep_mid = prune_updates_dir(
        &updates,
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            is_startup: true,
            now,
            should_abort: Some(Arc::new(move || {
                fs::read_dir(&dir_watch).map(|rd| rd.count() < 6).unwrap_or(true)
            })),
            ..Default::default()
        },
    );
    assert!(rep_mid.aborted);
    assert_eq!(rep_mid.removed_files, 1);
    assert_eq!(fs::read_dir(&updates).unwrap().count(), 5);
}

#[test]
fn extract_installer_version_handles_app_tar_gz_dot_boundaries_and_hyphen_prereleases() {
    // (1) .app.tar.gz must NOT leak `.app` into the prerelease tag.
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta.11.app.tar.gz").as_deref(),
        Some("0.3.46-beta.11")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46.app.tar.gz").as_deref(),
        Some("0.3.46")
    );

    // (2) Non-digit `.` boundaries around version while strictly rejecting 4-part numbers.
    assert_eq!(
        extract_installer_version("Herdr.Pocket.0.3.46-beta.11.dmg").as_deref(),
        Some("0.3.46-beta.11")
    );
    assert_eq!(
        extract_installer_version("Herdr.Pocket.v0.3.46.dmg").as_deref(),
        Some("0.3.46")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46.x64.msi").as_deref(),
        Some("0.3.46")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta.11.x64.msi").as_deref(),
        Some("0.3.46-beta.11")
    );
    assert_eq!(extract_installer_version("herdr-pocket-1.2.3.4-macos.dmg"), None);
    assert_eq!(extract_installer_version("foo.1.2.3.4.dmg"), None);
    assert_eq!(extract_installer_version("foo-0.1.2.3.dmg"), None);

    // (3) Hyphenated numeric prerelease (`-beta-11-macos-arm64`) normalizes without swallowing platform.
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta-11-macos-arm64.dmg").as_deref(),
        Some("0.3.46-beta.11")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta-2-macos-arm64.dmg").as_deref(),
        Some("0.3.46-beta.2")
    );
    assert_eq!(
        extract_installer_version("herdr-pocket-0.3.46-beta-10-macos-arm64.dmg").as_deref(),
        Some("0.3.46-beta.10")
    );

    // End-to-end prune verification across all 3 filename edge cases.
    let tmp = TempDirGuard::new("filename-boundaries");
    let now = SystemTime::now();
    let old = now - Duration::from_secs(600);
    let obsolete_files = [
        "herdr-pocket-0.3.46-beta.11.app.tar.gz",
        "Herdr.Pocket.0.3.46-beta.11.dmg",
        "herdr-pocket-0.3.46-beta.10.x64.msi",
        "herdr-pocket-0.3.46-beta-11-macos-arm64.dmg",
        "herdr-pocket-0.3.46-beta-2-macos-arm64.dmg",
    ];
    for name in obsolete_files {
        write_file_with_mtime(&tmp.path().join(name), b"obs", old);
    }
    let newer = "herdr-pocket-0.3.46-beta-12-macos-arm64.dmg";
    write_file_with_mtime(&tmp.path().join(newer), b"newer", now - Duration::from_secs(30));

    let rep = prune_updates_dir(
        tmp.path(),
        PruneUpdatesOptions {
            current_version: Some("0.3.46-beta.11".to_string()),
            is_startup: true,
            now,
            ..Default::default()
        },
    );
    assert_eq!(rep.removed_files, obsolete_files.len());
    for name in obsolete_files {
        assert!(!tmp.path().join(name).exists(), "{name} must be pruned");
    }
    assert!(tmp.path().join(newer).is_file());
}

#[test]
fn preserve_names_matches_platform_case_sensitivity_rules() {
    let mut preserve = BTreeSet::new();
    preserve.insert("HERDR-POCKET-0.3.46-BETA.11-MACOS-ARM64.DMG".to_string());
    let lower_name = "herdr-pocket-0.3.46-beta.11-macos-arm64.dmg";

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        assert!(is_protected_entry_name(lower_name, &preserve));
        let tmp = TempDirGuard::new("case-insensitive-preserve");
        let now = SystemTime::now();
        write_file_with_mtime(&tmp.path().join(lower_name), b"keep", now - Duration::from_secs(600));
        let rep = prune_updates_dir(
            tmp.path(),
            PruneUpdatesOptions {
                current_version: Some("0.3.46-beta.11".to_string()),
                preserve_names: preserve,
                is_startup: true,
                now,
                ..Default::default()
            },
        );
        assert_eq!(rep.removed_files, 0);
        assert!(tmp.path().join(lower_name).is_file());
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        assert!(!is_protected_entry_name(lower_name, &preserve));
    }
}

#[cfg(target_os = "macos")]
#[test]
fn macos_startup_prune_cleans_only_empty_dead_pid_mountpoints_and_never_recurses() {
    use std::os::unix::fs::symlink;
    use std::process::Command;

    let spawn_reaped_pid = || -> u32 {
        let mut child = Command::new("/usr/bin/true").spawn().expect("spawn /usr/bin/true");
        let pid = child.id();
        let _ = child.wait();
        pid
    };

    let tmp = TempDirGuard::new("macos-mnt-prune");
    let updates = tmp.path().join("updates");
    let external = tmp.path().join("external-dir");
    fs::create_dir_all(&updates).unwrap();
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("keep.txt"), b"external").unwrap();

    let dead_empty_pid = spawn_reaped_pid();
    let dead_nonempty_pid = spawn_reaped_pid();
    let dead_symlink_pid = spawn_reaped_pid();
    let live_pid = std::process::id();

    let mnt_live = updates.join(format!("mnt-{live_pid}"));
    let mnt_dead_empty = updates.join(format!("mnt-{dead_empty_pid}"));
    let mnt_dead_nonempty = updates.join(format!("mnt-{dead_nonempty_pid}"));
    let mnt_bad_suffix = updates.join("mnt-notapid");
    let mnt_symlink = updates.join(format!("mnt-{dead_symlink_pid}"));

    fs::create_dir_all(&mnt_live).unwrap();
    fs::create_dir_all(&mnt_dead_empty).unwrap();
    fs::create_dir_all(&mnt_dead_nonempty).unwrap();
    fs::write(mnt_dead_nonempty.join("still-mounted.txt"), b"do-not-delete").unwrap();
    fs::create_dir_all(&mnt_bad_suffix).unwrap();
    symlink(&external, &mnt_symlink).unwrap();

    let now = SystemTime::now();

    // Non-startup mode must NOT touch mnt-* at all.
    let rep_non_startup = prune_updates_dir(
        &updates,
        PruneUpdatesOptions { is_startup: false, now, ..Default::default() },
    );
    assert_eq!(rep_non_startup.removed_dirs, 0);
    assert!(mnt_dead_empty.is_dir());

    // Startup mode: removes ONLY empty dead-PID mnt-*, preserves live PID & bad suffix, skips symlink,
    // and refuses to recursively delete non-empty dead-PID mnt-* (recording a warning).
    let rep_startup = prune_updates_dir(
        &updates,
        PruneUpdatesOptions { is_startup: true, now, ..Default::default() },
    );
    assert_eq!(rep_startup.removed_dirs, 1);
    assert!(!mnt_dead_empty.exists(), "empty dead-PID mnt-* should be removed");
    assert!(mnt_live.is_dir(), "current-process mnt-<pid> must never be touched");
    assert!(mnt_bad_suffix.is_dir(), "non-numeric mnt-* must be skipped");
    assert!(
        mnt_dead_nonempty.join("still-mounted.txt").is_file(),
        "non-empty dead-PID mnt-* must NEVER be recursively deleted"
    );
    assert!(rep_startup.warnings >= 1);
    assert!(rep_startup.skipped_symlinks >= 1);
    assert!(external.join("keep.txt").is_file());
}
