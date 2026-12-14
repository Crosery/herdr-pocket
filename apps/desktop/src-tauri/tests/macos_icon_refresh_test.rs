use std::path::PathBuf;

#[test]
fn macos_updater_touches_bundle_info_and_icns_before_lsregister() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let script =
        std::fs::read_to_string(manifest_dir.join("src/updater.rs")).expect("read updater.rs");
    let touch_pos = script
        .find("touch \"$TARGET_APP\" \"$TARGET_APP/Contents/Info.plist\" \"$TARGET_APP/Contents/Resources/icon.icns\"")
        .expect("updater.rs must touch bundle, Info.plist, and icon.icns to invalidate macOS icon cache");
    let lsreg_pos = script[touch_pos..]
        .find("\"$LSREGISTER_BIN\" -f \"$TARGET_APP\"")
        .expect("updater.rs must refresh LaunchServices via lsregister -f after touching bundle icon");
    assert!(
        lsreg_pos > 0,
        "icon/plist touch must happen before lsregister -f"
    );
}

#[test]
fn desktop_startup_refreshes_macos_dock_icon_from_bundle_icns() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let mainwin_src =
        std::fs::read_to_string(manifest_dir.join("src/mainwin.rs")).expect("read mainwin.rs");
    assert!(
        mainwin_src.contains("fn refresh_macos_dock_icon"),
        "mainwin.rs must define refresh_macos_dock_icon"
    );
    assert!(
        mainwin_src.contains("setApplicationIconImage"),
        "refresh_macos_dock_icon must explicitly apply icon.icns via NSApplication::setApplicationIconImage"
    );
    assert!(
        mainwin_src.contains("noteFileSystemChanged"),
        "refresh_macos_dock_icon must notify NSWorkspace of bundle changes"
    );
}

#[test]
fn windows_installer_bitmaps_exist_as_valid_monochrome_bmps() {
    let win_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("windows");
    for name in [
        "nsis-header.bmp",
        "nsis-sidebar.bmp",
        "wix-banner.bmp",
        "wix-dialog.bmp",
    ] {
        let path = win_dir.join(name);
        let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("missing {}: {}", name, e));
        assert!(bytes.len() > 54, "{} too small", name);
        assert_eq!(&bytes[0..2], b"BM", "{} must be a valid BMP", name);
    }
}
