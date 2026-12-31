use super::*;

const REPOSITORIES: [&str; 4] = ["atmamis/atmamis", "Crosery/herdr-pocket", "atmamis/Atmamis", "Crosery/atmamis"];
const PLATFORMS: [&str; 4] = [
    "macos-arm64.dmg",
    "macos-x64.dmg",
    "windows-x64-setup.exe",
    "linux-x64.AppImage",
];

#[test]
fn both_github_release_origins_accept_the_same_desktop_assets_and_mirror_prefixes() {
    for repo in REPOSITORIES {
        for version in ["0.3.45", "0.3.46-beta.25"] {
            for platform in PLATFORMS {
                let asset = format!("herdr-pocket-{version}-{platform}");
                let download =
                    format!("https://github.com/{repo}/releases/download/v{version}/{asset}");
                for prefix in [
                    "",
                    "https://ghfast.top/",
                    "https://pocket.example.com/mirror/",
                    "http://localhost/",
                ] {
                    let url = format!("{prefix}{download}");
                    assert!(is_allowed_release_asset_url(&url, &asset), "{url}");
                }
            }
        }
    }
}

#[test]
fn repository_aliases_must_match_exact_owner_repository_version_and_file() {
    let version = "0.3.46-beta.25";
    let asset = format!("herdr-pocket-{version}-macos-arm64.dmg");
    for repo in REPOSITORIES {
        let root = format!("https://github.com/{repo}/releases/download");
        let url = format!("{root}/v{version}/{asset}");
        for invalid in [
            url.replace(repo, "another/atmamis"),
            url.replace(repo, &format!("{repo}-themes")),
            url.replace("github.com/", "github.com.example.com/"),
            url.replace("https://", "http://"),
            format!("https://pocket.example.com/not-a-prefix-{url}"),
            format!("http://pocket.example.com/{url}"),
            format!("{url}?source=mirror"),
            format!("{url}#preview"),
            format!("{root}/v0.3.45/{asset}"),
            format!("{root}/v{version}/extra/{asset}"),
            format!("{root}/v{version}/../{asset}"),
            format!("{root}/v{version}/other-{asset}"),
        ] {
            assert!(!is_allowed_release_asset_url(&invalid, &asset), "{invalid}");
        }
        assert!(!is_allowed_release_asset_url(&url, "../invalid.dmg"));
    }
}

#[test]
fn staging_keeps_the_selected_version_bound_to_url_and_installer_on_every_source() {
    let version = "0.3.46-beta.25";
    let other = "0.3.45";
    let asset = format!("herdr-pocket-{version}-windows-x64-setup.exe");
    for route in [
        "https://github.com/atmamis/Atmamis/releases/download",
        "https://github.com/Crosery/herdr-pocket/releases/download",
        "https://gh-proxy.com/https://github.com/atmamis/Atmamis/releases/download",
        "https://pocket.example.com/pocket/v1/releases/download",
        "http://127.0.0.1/v1/releases/download",
    ] {
        let same = format!("{route}/v{version}/{asset}");
        let mixed = format!("{route}/v{other}/{asset}");
        assert!(for_version(&same, &asset, version));
        assert!(!for_version(&same, &asset, other));
        assert!(!for_version(&mixed, &asset, version));
        assert!(!for_version(&mixed, &asset, other));
    }
    for invalid in [
        format!("https://v1/releases/download/v{version}/{asset}"),
        format!("https://pocket.example.com/../v1/releases/download/v{version}/{asset}"),
        format!("https://pocket.example.com/%2E%2E/v1/releases/download/v{version}/{asset}"),
        format!("https://user@pocket.example.com/v1/releases/download/v{version}/{asset}"),
    ] {
        assert!(!for_version(&invalid, &asset, version), "{invalid}");
    }
}

#[test]
fn only_an_explicit_direct_github_candidate_gets_a_last_resort_alias() {
    let version = "0.3.45";
    let asset = format!("herdr-pocket-{version}-linux-x64.AppImage");
    let [old, new] = official_urls(&format!("v{version}"), &asset);
    let fallback = |urls: &[String]| direct_fallback(urls, version, &asset);
    assert_eq!(fallback(std::slice::from_ref(&old)), Some(new.clone()));
    assert_eq!(fallback(std::slice::from_ref(&new)), Some(old.clone()));
    assert!(fallback(&[old.clone(), new]).is_none());
    assert!(fallback(&[format!("https://ghfast.top/{old}")]).is_none());
    assert!(fallback(&[format!(
        "https://pocket.example.com/v1/releases/download/v{version}/{asset}"
    )])
    .is_none());
    assert!(fallback(&[]).is_none());
}

#[test]
fn cef_archive_and_official_sums_have_identical_coordinates_on_both_names() {
    let tag = "cef-v0.1.1";
    let package = "herdr-pocket-cef-0.1.1-macos-arm64.tar.gz";
    for (i, repo) in [CANONICAL_REPO, LEGACY_REPO].iter().enumerate() {
        let root = format!("https://github.com/{repo}/releases/download/{tag}");
        assert_eq!(
            official_urls(tag, "SHA256SUMS")[i],
            format!("{root}/SHA256SUMS")
        );
        assert_eq!(official_urls(tag, package)[i], format!("{root}/{package}"));
    }
}

#[test]
fn only_repository_hosted_voice_files_get_alternate_urls_without_rewriting_proxies() {
    for filename in ["dpdfnet_baseline.onnx", "silero_vad.onnx"] {
        let path = format!("apps/mobile/modules/pocket-native/ios/Resources/voice/{filename}");
        let github = format!("https://github.com/atmamis/atmamis/raw/main/{path}");
        let cdn = format!("https://cdn.jsdelivr.net/gh/atmamis/atmamis@main/{path}");
        let originals = vec![format!("https://ghfast.top/{github}"), github, cdn];
        let mut expected = originals.clone();
        expected.push(format!(
            "https://github.com/Crosery/herdr-pocket/raw/main/{path}"
        ));
        expected.push(format!(
            "https://cdn.jsdelivr.net/gh/Crosery/herdr-pocket@main/{path}"
        ));
        assert_eq!(voice_sources(originals, filename), expected);
        assert_eq!(voice_sources(expected.clone(), filename), expected);
        let unrelated = vec![format!(
            "https://github.com/Crosery/herdr-pocket-themes/raw/main/{path}"
        )];
        assert_eq!(voice_sources(unrelated.clone(), filename), unrelated);
    }
}

#[test]
fn api_assets_keep_the_authoritative_download_url_and_digest_on_both_names() {
    use super::super::{api_release_to_github_latest, ApiRelease};
    let version = "0.3.46-beta.25";
    let asset = format!("herdr-pocket-{version}-macos-arm64.dmg");
    let sha = "ab".repeat(32);
    for repo in REPOSITORIES {
        let url = format!("https://github.com/{repo}/releases/download/v{version}/{asset}");
        for digest in [format!("sha256:{sha}"), "sha256:incomplete".into()] {
            let parsed: ApiRelease = serde_json::from_value(serde_json::json!({
                "tag_name": format!("v{version}"),
                "assets":[{"name":asset, "digest":digest, "browser_download_url":url}]
            }))
            .unwrap();
            let latest = api_release_to_github_latest(parsed).unwrap();
            let actual = &latest.assets[0];
            assert_eq!(actual.browser_download_url, url);
            assert_eq!(actual.name, asset);
            assert_eq!(
                actual.sha256.as_deref(),
                (digest == format!("sha256:{sha}")).then_some(sha.as_str())
            );
            assert!(for_version(
                &actual.browser_download_url,
                &actual.name,
                &latest.version
            ));
        }
    }
}

#[test]
fn versions_used_in_cef_and_app_paths_are_single_semver_segments() {
    for valid in ["0.1.1", "0.3.46-beta.25"] {
        assert!(valid_path_version(valid));
    }
    for invalid in [
        "",
        "../0.1.1",
        "0.1.1/other",
        "0.1.1+../else",
        "0.1.1?other",
        "0.1.1#fragment",
    ] {
        assert!(!valid_path_version(invalid));
    }
}

#[test]
fn adaptive_brand_slugs_accept_future_brands_and_reject_unsafe_inputs() {
    for asset in [
        "nova-orbit-1.2.3-macos-arm64.dmg",
        "orbit2-1.2.3-beta.4-windows-x64-setup.exe",
        "a-0.9.0-linux-x64.AppImage",
        "atmamis-0.3.46-beta.32-macos-arm64.dmg",
        "herdr-pocket-0.3.46-beta.32-macos-arm64.dmg",
    ] {
        assert!(is_valid_asset_name(asset), "should accept {asset}");
    }
    assert_eq!(
        installer_version("nova-orbit-1.2.3-beta.7-macos-arm64.dmg"),
        Some("1.2.3-beta.7")
    );
    assert!(
        asset_brand_priority("atmamis-1.2.3-macos-arm64.dmg")
            < asset_brand_priority("nova-orbit-1.2.3-macos-arm64.dmg")
    );
    assert!(
        asset_brand_priority("nova-orbit-1.2.3-macos-arm64.dmg")
            < asset_brand_priority("herdr-pocket-1.2.3-macos-arm64.dmg")
    );

    // Adaptive official repositories & Relay proxy route accept arbitrary safe future brand slugs
    let future_asset = "nova-orbit-1.2.3-macos-arm64.dmg";
    for url in [
        format!("https://github.com/atmamis/atmamis/releases/download/v1.2.3/{future_asset}"),
        format!("https://github.com/Crosery/herdr-pocket/releases/download/v1.2.3/{future_asset}"),
        format!("https://github.com/Crosery/Atmamis/releases/download/v1.2.3/{future_asset}"),
        format!("https://ghfast.top/https://github.com/atmamis/atmamis/releases/download/v1.2.3/{future_asset}"),
        format!("https://pocket.example.com/v1/releases/download/v1.2.3/{future_asset}"),
    ] {
        assert!(for_version(&url, future_asset, "1.2.3"), "should allow {url}");
    }

    // Strict rejection of unsafe brand slugs, traversal, control chars, bad semver, unknown suffixes, and wrong repos/versions
    for bad in [
        "",
        "../nova-orbit-1.2.3-macos-arm64.dmg",
        "dir/nova-orbit-1.2.3-macos-arm64.dmg",
        "nova\\orbit-1.2.3-macos-arm64.dmg",
        "nova..orbit-1.2.3-macos-arm64.dmg",
        "Nova-Orbit-1.2.3-macos-arm64.dmg",
        "-nova-1.2.3-macos-arm64.dmg",
        "nova--1.2.3-macos-arm64.dmg",
        "nova_orbit-1.2.3-macos-arm64.dmg",
        "nova orbit-1.2.3-macos-arm64.dmg",
        "nova\n-1.2.3-macos-arm64.dmg",
        "nova-orbit-1.2.3-macos-arm64.zip",
        "nova-orbit-notsemver-macos-arm64.dmg",
        "nova-orbit-1.2.3-beta..1-macos-arm64.dmg",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-1.2.3-macos-arm64.dmg",
    ] {
        assert!(!is_valid_asset_name(bad), "must reject {bad:?}");
    }
    assert!(!for_version(
        &format!("https://github.com/evil/atmamis/releases/download/v1.2.3/{future_asset}"),
        future_asset,
        "1.2.3"
    ));
    assert!(!for_version(
        &format!("https://pocket.example.com/v1/releases/download/v1.2.4/{future_asset}"),
        future_asset,
        "1.2.3"
    ));

    // select_preferred_release_asset picks future brand slug over legacy herdr-pocket-* when no atmamis-* exists
    let future_gh = super::super::GithubReleaseAsset {
        name: future_asset.into(),
        size: 100,
        browser_download_url: format!(
            "https://github.com/atmamis/atmamis/releases/download/v1.2.3/{future_asset}"
        ),
        sha256: None,
    };
    let legacy_gh = super::super::GithubReleaseAsset {
        name: "herdr-pocket-1.2.3-macos-arm64.dmg".into(),
        size: 100,
        browser_download_url:
            "https://github.com/atmamis/atmamis/releases/download/v1.2.3/herdr-pocket-1.2.3-macos-arm64.dmg"
                .into(),
        sha256: None,
    };
    let candidates = [legacy_gh, future_gh];
    let picked = select_preferred_release_asset(&candidates, "1.2.3", "macos-arm64.dmg");
    assert_eq!(picked.map(|a| a.name.as_str()), Some(future_asset));
}
