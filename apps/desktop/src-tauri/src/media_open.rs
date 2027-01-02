//! Materializes remote or in-memory media bytes into a bounded local temporary cache
//! directory and opens them in the OS default application or reveals them in Finder / Explorer.

use std::collections::hash_map::DefaultHasher;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// Hard ceiling for single-shot IPC media materialization (64 MiB).
pub const MAX_MATERIALIZE_MEDIA_BYTES: usize = 64 * 1024 * 1024;
const MEDIA_CACHE_DIR_NAME: &str = "atmamis-media-open";
const MEDIA_CACHE_TTL: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_SANITIZED_NAME_CHARS: usize = 120;

fn opener_path_string(path: &Path) -> String {
    let raw = path.display().to_string();
    #[cfg(windows)]
    {
        if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{unc}");
        }
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    raw
}

/// Sanitizes an untrusted filename into a single safe basename with no path separators or traversal.
pub fn sanitize_media_filename(raw: &str) -> String {
    let base = raw
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return "media-file".to_string();
    }
    if trimmed.chars().count() <= MAX_SANITIZED_NAME_CHARS {
        return trimmed.to_string();
    }
    // Preserve extension when truncating long filenames so OS default app detection stays intact.
    if let Some(dot) = trimmed.rfind('.') {
        let ext = &trimmed[dot..];
        let ext_chars = ext.chars().count();
        if ext_chars > 1 && ext_chars <= 16 {
            let stem_budget = MAX_SANITIZED_NAME_CHARS.saturating_sub(ext_chars);
            let stem: String = trimmed[..dot].chars().take(stem_budget).collect();
            let stem = stem.trim_end_matches('.');
            if !stem.is_empty() {
                return format!("{stem}{ext}");
            }
        }
    }
    trimmed.chars().take(MAX_SANITIZED_NAME_CHARS).collect()
}

fn short_content_hash(file_name: &str, bytes: &[u8]) -> String {
    let mut hasher = DefaultHasher::new();
    file_name.hash(&mut hasher);
    bytes.len().hash(&mut hasher);
    // Sample prefix, middle, and suffix for fast deterministic dedup across up to 64 MiB payloads.
    const SAMPLE: usize = 64 * 1024;
    if bytes.len() <= SAMPLE * 2 {
        bytes.hash(&mut hasher);
    } else {
        bytes[..SAMPLE].hash(&mut hasher);
        let mid = bytes.len() / 2;
        bytes[mid.saturating_sub(SAMPLE / 2)..(mid + SAMPLE / 2).min(bytes.len())].hash(&mut hasher);
        bytes[bytes.len() - SAMPLE..].hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

fn prune_stale_cache_entries(dir: &Path) {
    let now = SystemTime::now();
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now.duration_since(modified).unwrap_or_default() > MEDIA_CACHE_TTL {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Atomically writes `bytes` into `dir/<hash>-<sanitized_name>` and returns the cached path.
pub fn materialize_media_bytes_to_dir(
    dir: &Path,
    file_name: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    if bytes.is_empty() {
        return Err("文件内容为空，无法打开".to_string());
    }
    if bytes.len() > MAX_MATERIALIZE_MEDIA_BYTES {
        return Err("文件超过 64 MB 缓存上限，请先下载到本地目录后再打开".to_string());
    }
    fs::create_dir_all(dir).map_err(|e| format!("无法创建临时媒体目录：{e}"))?;
    prune_stale_cache_entries(dir);

    let safe_name = sanitize_media_filename(file_name);
    let hash = short_content_hash(&safe_name, bytes);
    let dest = dir.join(format!("{}-{safe_name}", &hash[..12]));
    if fs::metadata(&dest).is_ok_and(|m| m.is_file() && m.len() as usize == bytes.len()) {
        return Ok(dest);
    }

    let tmp = dir.join(format!(".tmp-{}-{}-{}", &hash[..12], std::process::id(), safe_name));
    fs::write(&tmp, bytes).map_err(|e| format!("写入本地缓存文件失败：{e}"))?;
    if let Err(err) = fs::rename(&tmp, &dest) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("保存本地缓存文件失败：{err}"));
    }
    Ok(dest)
}

#[tauri::command]
pub async fn local_materialize_and_open(
    file_name: String,
    bytes_base64: String,
    reveal_only: Option<bool>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let decoded = crate::local_term::base64_decode(bytes_base64.as_bytes())
            .ok_or_else(|| "无效的媒体数据编码".to_string())?;
        let dir = std::env::temp_dir().join(MEDIA_CACHE_DIR_NAME);
        let dest = materialize_media_bytes_to_dir(&dir, &file_name, &decoded)?;
        let shown = opener_path_string(&dest);
        if reveal_only.unwrap_or(false) {
            if let Err(reveal_err) = tauri_plugin_opener::reveal_item_in_dir(&dest) {
                if let Some(parent) = dest.parent() {
                    tauri_plugin_opener::open_path(opener_path_string(parent), None::<&str>)
                        .map_err(|open_err| format!("无法打开所在目录：{open_err}"))?;
                } else {
                    return Err(format!("无法在访达中显示文件：{reveal_err}"));
                }
            }
        } else {
            tauri_plugin_opener::open_path(&shown, None::<&str>)
                .map_err(|e| format!("无法用系统默认应用打开：{e}"))?;
        }
        Ok(shown)
    })
    .await
    .map_err(|e| format!("打开本地缓存媒体失败：{e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_traversal_and_preserves_extension() {
        assert_eq!(sanitize_media_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_media_filename(r"C:\secret\clip:1?.mp4"), "clip1.mp4");
        assert_eq!(sanitize_media_filename("   "), "media-file");
        let long = format!("{}.mkv", "a".repeat(200));
        let sanitized = sanitize_media_filename(&long);
        assert!(sanitized.ends_with(".mkv"));
        assert!(sanitized.chars().count() <= MAX_SANITIZED_NAME_CHARS);
    }

    #[test]
    fn materialize_writes_dedupes_and_enforces_bounds() {
        let dir = std::env::temp_dir().join(format!("hp-media-open-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let data = b"fake-mp4-payload-bytes";
        let first = materialize_media_bytes_to_dir(&dir, "demo/clip.mp4", data).unwrap();
        assert!(first.exists());
        assert_eq!(fs::read(&first).unwrap(), data);
        let second = materialize_media_bytes_to_dir(&dir, "demo/clip.mp4", data).unwrap();
        assert_eq!(first, second);
        assert!(materialize_media_bytes_to_dir(&dir, "empty.mp4", b"").is_err());
        let _ = fs::remove_dir_all(&dir);
    }
}
