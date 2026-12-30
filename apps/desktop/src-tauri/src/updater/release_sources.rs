//! Repository-name transition only. Keep the legacy package names, API defaults,
//! mirror ordering and checksum checks. Do not rewrite a configured relay or mirror.
use crate::updater_prune::is_valid_semver_tag;

const ORIGINAL: &str = "Crosery/herdr-pocket";
const RENAMED: &str = "Crosery/Atmamis";
const GITHUB: &str = "https://github.com/";

pub(crate) fn valid_path_version(version: &str) -> bool {
    !version.contains('+') && is_valid_semver_tag(version)
}

pub(crate) fn official_urls(tag: &str, filename: &str) -> [String; 2] {
    [ORIGINAL, RENAMED].map(|repo| format!("{GITHUB}{repo}/releases/download/{tag}/{filename}"))
}

pub fn is_valid_asset_name(asset_name: &str) -> bool {
    if asset_name.is_empty()
        || asset_name.contains('/')
        || asset_name.contains('\\')
        || asset_name.contains("..")
    {
        return false;
    }
    let Some(rest) = asset_name.strip_prefix("herdr-pocket-") else {
        return false;
    };
    let valid_ext =
        rest.ends_with(".dmg") || rest.ends_with("-setup.exe") || rest.ends_with(".AppImage");
    valid_ext
        && rest
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_' || b == b'-')
}

// Exact suffixes of platformDownloadAsset, including prerelease versions containing '-'.
fn installer_version(name: &str) -> Option<&str> {
    let stem = name.strip_prefix("herdr-pocket-")?;
    [
        "-macos-arm64.dmg",
        "-macos-x64.dmg",
        "-windows-x64-setup.exe",
        "-linux-x64.AppImage",
    ]
    .into_iter()
    .find_map(|suffix| stem.strip_suffix(suffix))
}

fn checked_download_version<'a>(raw: &'a str, asset_name: &str) -> Option<&'a str> {
    if !is_valid_asset_name(asset_name)
        || raw.contains('\\')
        || raw.chars().any(char::is_whitespace)
    {
        return None;
    }
    // URL parsers normalize dot segments before exposing the path. Refuse aliases
    // that normalize into an otherwise valid release path.
    if raw.split('/').any(|component| {
        matches!(component, "." | "..")
            || (component.contains('%')
                && matches!(
                    component.replace("%2e", ".").replace("%2E", ".").as_str(),
                    "." | ".."
                ))
    }) {
        return None;
    }
    let parsed = url::Url::parse(raw).ok()?;
    let local = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1"));
    if !(parsed.scheme() == "https" || (parsed.scheme() == "http" && local))
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }

    let tag = if let Some((prefix, github_path)) = raw.split_once(GITHUB) {
        // The protocol permits user-configured HTTPS mirrors with a path prefix,
        // or a local HTTP mirror. Only a complete terminal GitHub URL is an asset.
        if !prefix.is_empty()
            && (!prefix.ends_with('/')
                || !parsed.path().contains("/https://github.com/")
                || prefix.split_once("://")?.1.contains("://"))
        {
            return None;
        }
        let path = [ORIGINAL, RENAMED]
            .into_iter()
            .find_map(|repo| github_path.strip_prefix(repo))?
            .strip_prefix("/releases/download/v")?;
        let (version, file) = path.split_once('/')?;
        if file != asset_name || installer_version(asset_name)? != version {
            return None;
        }
        version
    } else {
        // Existing self-hosted relay route, potentially under a path prefix.
        if parsed.path().contains("://") || !parsed.path().contains("/v1/releases/download/v") {
            return None;
        }
        let (_, path) = raw.split_once("/v1/releases/download/v")?;
        let (version, file) = path.split_once('/')?;
        if file != asset_name {
            return None;
        }
        version
    };
    valid_path_version(tag).then_some(tag)
}

pub fn is_allowed_release_asset_url(url: &str, asset_name: &str) -> bool {
    checked_download_version(url, asset_name).is_some()
}

/// Unlike the standalone URL check, the actual staging request has a selected release.
/// Never combine the URL of one version with the installer or digest of another.
pub(super) fn for_version(url: &str, asset_name: &str, selected: &str) -> bool {
    installer_version(asset_name) == Some(selected)
        && checked_download_version(url, asset_name) == Some(selected)
}

/// Only add a final direct fallback when the caller already supplied direct GitHub.
/// Mirror-only and relay-only settings never opt the user into a different route.
pub(super) fn direct_fallback(urls: &[String], version: &str, asset_name: &str) -> Option<String> {
    let [old, new] = official_urls(&format!("v{version}"), asset_name);
    let fallback = match (urls.contains(&old), urls.contains(&new)) {
        (true, false) => new,
        (false, true) => old,
        _ => return None,
    };
    for_version(&fallback, asset_name, version).then_some(fallback)
}

/// Only the bundled DPDF/VAD files reside in this repository. Preserve the selected
/// sources and their regional ordering; do not touch other projects or proxy prefixes.
pub(crate) fn voice_sources(mut urls: Vec<String>, filename: &str) -> Vec<String> {
    if matches!(filename, "dpdfnet_baseline.onnx" | "silero_vad.onnx") {
        let path = format!("apps/mobile/modules/pocket-native/ios/Resources/voice/{filename}");
        for original in [
            format!("{GITHUB}{ORIGINAL}/raw/main/{path}"),
            format!("https://cdn.jsdelivr.net/gh/{ORIGINAL}@main/{path}"),
        ] {
            let renamed = original.replacen(ORIGINAL, RENAMED, 1);
            if urls.contains(&original) && !urls.contains(&renamed) {
                urls.push(renamed);
            }
        }
    }
    urls
}

#[cfg(test)]
mod tests;
