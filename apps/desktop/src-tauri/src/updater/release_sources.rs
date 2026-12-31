//! Repository-name transition only. Keep the legacy package names, API defaults,
//! mirror ordering and checksum checks. Do not rewrite a configured relay or mirror.
use crate::updater_prune::is_valid_semver_tag;

pub(crate) const CANONICAL_REPO: &str = "atmamis/atmamis";
pub(crate) const LEGACY_REPO: &str = "Crosery/herdr-pocket";
const GITHUB: &str = "https://github.com/";
const GITHUB_API: &str = "https://api.github.com/repos/";

pub(crate) fn valid_path_version(version: &str) -> bool {
    !version.contains('+') && is_valid_semver_tag(version)
}

pub(crate) fn official_urls(tag: &str, filename: &str) -> [String; 2] {
    [CANONICAL_REPO, LEGACY_REPO]
        .map(|repo| format!("{GITHUB}{repo}/releases/download/{tag}/{filename}"))
}

pub(crate) fn github_api_urls(is_beta: bool) -> [String; 2] {
    let suffix = if is_beta {
        "releases?per_page=15"
    } else {
        "releases/latest"
    };
    [CANONICAL_REPO, LEGACY_REPO].map(|repo| format!("{GITHUB_API}{repo}/{suffix}"))
}

fn strip_allowed_repo_prefix(github_path: &str) -> Option<&str> {
    let (owner, rest) = github_path.split_once('/')?;
    let (repo, tail) = rest.split_once('/')?;
    if (owner.eq_ignore_ascii_case("atmamis") && repo.eq_ignore_ascii_case("atmamis"))
        || (owner.eq_ignore_ascii_case("crosery")
            && (repo.eq_ignore_ascii_case("atmamis") || repo.eq_ignore_ascii_case("herdr-pocket")))
    {
        Some(tail)
    } else {
        None
    }
}

const ASSET_PREFIX_NEW: &str = "atmamis-";
const ASSET_PREFIX_LEGACY: &str = "herdr-pocket-";

const INSTALLER_PLATFORM_SUFFIXES: &[&str] = &[
    "-macos-arm64.dmg",
    "-macos-x64.dmg",
    "-macos-universal.dmg",
    "-windows-x64-setup.exe",
    "-windows-arm64-setup.exe",
    "-windows-x64.msi",
    "-windows-arm64.msi",
    "-linux-x64.AppImage",
    "-linux-arm64.AppImage",
    "-linux-x64.deb",
    "-linux-amd64.deb",
    "-linux-arm64.deb",
];

fn is_valid_brand_slug(slug: &str) -> bool {
    let bytes = slug.as_bytes();
    if bytes.is_empty() || bytes.len() > 40 {
        return false;
    }
    let is_alnum = |b: u8| b.is_ascii_lowercase() || b.is_ascii_digit();
    if !is_alnum(bytes[0]) || !is_alnum(bytes[bytes.len() - 1]) {
        return false;
    }
    bytes.iter().all(|&b| is_alnum(b) || b == b'-')
}

/// Adaptively parses `<brand-slug>-<semver><known-platform-suffix>` into `(brand_slug, version, suffix)`.
/// Rejects path separators, `..`, control chars, whitespace, non-ASCII, invalid slugs, and invalid SemVer.
pub(crate) fn parse_installer_asset(name: &str) -> Option<(&str, &str, &str)> {
    if name.is_empty()
        || name.len() > 200
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || name
            .bytes()
            .any(|b| !b.is_ascii() || b.is_ascii_control() || b.is_ascii_whitespace())
    {
        return None;
    }
    for &suffix in INSTALLER_PLATFORM_SUFFIXES {
        let Some(stem) = name.strip_suffix(suffix) else {
            continue;
        };
        for (idx, _) in stem.match_indices('-') {
            if idx == 0 {
                continue;
            }
            let brand_slug = &stem[..idx];
            let version = &stem[idx + 1..];
            if is_valid_brand_slug(brand_slug) && valid_path_version(version) {
                return Some((brand_slug, version, suffix));
            }
        }
    }
    None
}

/// Lower number = higher priority when a single release contains multiple brand assets.
/// Order: canonical `atmamis-*` (0) < other valid adaptive brand slugs (1) < legacy `herdr-pocket-*` (2) < invalid (3).
pub fn asset_brand_priority(asset_name: &str) -> u8 {
    match parse_installer_asset(asset_name) {
        Some((slug, _, _)) if format!("{slug}-") == ASSET_PREFIX_NEW => 0,
        Some((slug, _, _)) if format!("{slug}-") == ASSET_PREFIX_LEGACY => 2,
        Some(_) => 1,
        None => 3,
    }
}

/// Picks the preferred desktop release asset for `(version, platform_suffix)` from a release's
/// asset list: `atmamis-*` wins first, then any other valid adaptive brand slug, then legacy `herdr-pocket-*`.
pub fn select_preferred_release_asset<'a>(
    assets: &'a [super::GithubReleaseAsset],
    version: &str,
    platform_suffix: &str,
) -> Option<&'a super::GithubReleaseAsset> {
    let clean_ver = version.trim().trim_start_matches(['v', 'V']);
    let want_suffix = if platform_suffix.starts_with('-') {
        platform_suffix.to_string()
    } else {
        format!("-{platform_suffix}")
    };
    assets
        .iter()
        .filter_map(|a| {
            let (_, asset_ver, suffix) = parse_installer_asset(&a.name)?;
            (asset_ver == clean_ver && suffix == want_suffix)
                .then_some((asset_brand_priority(&a.name), a))
        })
        .min_by_key(|(prio, _)| *prio)
        .map(|(_, asset)| asset)
}

pub fn is_valid_asset_name(asset_name: &str) -> bool {
    parse_installer_asset(asset_name).is_some()
}

// Exact suffixes of platformDownloadAsset, including prerelease versions containing '-'.
fn installer_version(name: &str) -> Option<&str> {
    parse_installer_asset(name).map(|(_, ver, _)| ver)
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
        let path = strip_allowed_repo_prefix(github_path)?
            .strip_prefix("releases/download/v")?;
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
    let [canonical, legacy] = official_urls(&format!("v{version}"), asset_name);
    let has_canonical = urls.iter().any(|u| u.eq_ignore_ascii_case(&canonical));
    let has_legacy = urls.iter().any(|u| u.eq_ignore_ascii_case(&legacy));
    let fallback = match (has_canonical, has_legacy) {
        (true, false) => legacy,
        (false, true) => canonical,
        _ => return None,
    };
    for_version(&fallback, asset_name, version).then_some(fallback)
}

/// Only the bundled DPDF/VAD files reside in this repository. Preserve the selected
/// sources and their regional ordering; do not touch other projects or proxy prefixes.
pub(crate) fn voice_sources(mut urls: Vec<String>, filename: &str) -> Vec<String> {
    if matches!(filename, "dpdfnet_baseline.onnx" | "silero_vad.onnx") {
        let path = format!("apps/mobile/modules/pocket-native/ios/Resources/voice/{filename}");
        for (from, to) in [(CANONICAL_REPO, LEGACY_REPO), (LEGACY_REPO, CANONICAL_REPO)] {
            for candidate in [
                format!("{GITHUB}{from}/raw/main/{path}"),
                format!("https://cdn.jsdelivr.net/gh/{from}@main/{path}"),
            ] {
                let alt = candidate.replacen(from, to, 1);
                if urls.iter().any(|u| u == &candidate)
                    && !urls.iter().any(|u| u.eq_ignore_ascii_case(&alt))
                {
                    urls.push(alt);
                }
            }
        }
    }
    urls
}

#[cfg(test)]
mod tests;
