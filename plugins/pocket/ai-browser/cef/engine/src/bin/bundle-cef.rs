//! Cross-platform CEF plugin bundler (`cargo run --bin bundle-cef -- [--release] [output-dir]`).

use std::path::PathBuf;

fn main() {
    let mut release = false;
    let mut out_dir: Option<PathBuf> = None;
    for arg in std::env::args().skip(1) {
        if arg == "--release" {
            release = true;
        } else if !arg.starts_with('-') {
            out_dir = Some(PathBuf::from(arg));
        }
    }
    let output = out_dir.unwrap_or_else(|| PathBuf::from("target/bundle"));
    let _ = std::fs::create_dir_all(&output);

    #[cfg(target_os = "macos")]
    {
        let _ = release;
        let version = semver::Version::parse(env!("CARGO_PKG_VERSION"))
            .unwrap_or_else(|_| semver::Version::new(0, 1, 0));
        let info = cef::build_util::mac::BundleInfo {
            name: "herdr-pocket-cef".into(),
            identifier: "dev.crosery.herdrpocket.cef".into(),
            display_name: "Herdr Pocket CEF".into(),
            development_region: "English".into(),
            version,
        };
        let path = cef::build_util::mac::build_bundle(&output, "herdr-pocket-cef", info)
            .expect("macOS bundle_cef failed");
        // Mark as background UI element so macOS does not display a duplicate Dock icon
        // when running off-screen tabs embedded inside Herdr Pocket.
        let plist = path.join("Contents").join("Info.plist");
        if plist.is_file() {
            let plist_s = plist.to_string_lossy().to_string();
            let set_status = std::process::Command::new("/usr/libexec/PlistBuddy")
                .args(["-c", "Set :LSUIElement true", &plist_s])
                .status();
            if !matches!(set_status, Ok(s) if s.success()) {
                let _ = std::process::Command::new("/usr/libexec/PlistBuddy")
                    .args(["-c", "Add :LSUIElement bool true", &plist_s])
                    .status();
            }
        }
        println!("BUNDLED={}", path.display());
    }

    #[cfg(target_os = "linux")]
    {
        let path = cef::build_util::linux::build_bundle(&output, "herdr-pocket-cef", release)
            .expect("Linux bundle_cef failed");
        println!("BUNDLED={}", path.display());
    }

    #[cfg(target_os = "windows")]
    {
        let path = cef::build_util::win::build_bundle(&output, "herdr-pocket-cef", release)
            .expect("Windows bundle_cef failed");
        println!("BUNDLED={}", path.display());
    }
}
