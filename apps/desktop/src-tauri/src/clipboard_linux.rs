//! Linux WebKitGTK clipboard attachment reader for screenshots, copied images, and file URIs.
//!
//! WebKitGTK often leaves `ClipboardEvent.clipboardData.files` empty when the user copies a
//! screenshot or copies files in Nautilus/Dolphin/Thunar. This module queries the GTK3 system
//! clipboard on the main thread (`text/uri-list`, `GdkPixbuf` image, pure `file://` text lines)
//! and falls back off the main thread to `wl-paste` (Wayland) and `xclip` (X11).

use serde::Serialize;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

#[allow(dead_code)]
const MAX_CLIPBOARD_BASE64_BYTES: u64 = 16 * 1024 * 1024;
#[allow(dead_code)]
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardAttachment {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base64: Option<String>,
}

/// Resolves the owner-only local attachments staging directory (`~/.local/state/herdr-pocket/attachments`).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn local_attachments_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("HERDR_POCKET_STATE").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir).join("attachments");
    }
    #[cfg(windows)]
    {
        if let Some(base) = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .or_else(|| crate::home_dir().map(|h| h.join("AppData").join("Local")))
        {
            return base.join("herdr-pocket").join("attachments");
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = crate::home_dir() {
            return home.join(".local/state/herdr-pocket/attachments");
        }
    }
    std::env::temp_dir().join("herdr-pocket-attachments")
}

/// Percent-decodes RFC 3986 `%HH` UTF-8 bytes without turning literal `+` into space.
/// Falls back to the original string if the decoded bytes are not valid UTF-8.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub(crate) fn decode_file_uri_percent(raw: &str) -> String {
    if !raw.contains('%') {
        return raw.to_string();
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (
                (bytes[i + 1] as char).to_digit(16),
                (bytes[i + 2] as char).to_digit(16),
            ) {
                out.push(((hi << 4) | lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_string())
}

/// Decodes a `file://` URI (supporting `file:///...` and `file://localhost/...`, UTF-8, and spaces)
/// into an absolute `PathBuf`. Returns `None` for non-`file://` URIs, remote hosts, or plain text.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn decode_clipboard_file_uri(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim().trim_end_matches('\0').trim();
    if !trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("file://"))
    {
        return None;
    }
    let mut rest = trimmed.get(7..)?;
    if rest
        .get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("localhost/"))
    {
        rest = rest.get(9..)?;
    } else if !rest.starts_with('/') {
        // Reject remote-host URIs (e.g. file://server/share) or malformed relative paths.
        return None;
    }
    let decoded = decode_file_uri_percent(rest);
    if decoded.is_empty() || decoded.contains('\0') {
        return None;
    }
    let win_fixed = if cfg!(windows)
        && decoded.as_bytes().first() == Some(&b'/')
        && decoded.as_bytes().get(1).is_some_and(u8::is_ascii_alphabetic)
        && decoded.as_bytes().get(2) == Some(&b':')
        && (decoded.len() == 3 || matches!(decoded.as_bytes().get(3), Some(b'/' | b'\\')))
    {
        decoded.strip_prefix('/')?.to_string()
    } else {
        decoded
    };
    let path = PathBuf::from(&win_fixed);
    if path.is_absolute() {
        Some(path)
    } else {
        None
    }
}

/// Parses clipboard `text/uri-list` or `x-special/gnome-copied-files` text into local paths.
///
/// Supports optional Nautilus/Nemo `copy` / `cut` header line and RFC 2483 `#` comment lines.
/// Returns an empty `Vec` if any non-empty, non-comment payload line is not a valid `file://` URI
/// so normal copied text is never hijacked as file attachments.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn parse_clipboard_file_uri_lines(raw: &str) -> Vec<PathBuf> {
    let lines: Vec<&str> = raw
        .lines()
        .map(|l| l.trim().trim_end_matches('\0'))
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .collect();
    if lines.is_empty() {
        return Vec::new();
    }
    let uri_lines = if lines[0].eq_ignore_ascii_case("copy") || lines[0].eq_ignore_ascii_case("cut") {
        &lines[1..]
    } else {
        &lines[..]
    };
    if uri_lines.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(uri_lines.len());
    for line in uri_lines {
        match decode_clipboard_file_uri(line) {
            Some(p) => out.push(p),
            None => return Vec::new(),
        }
    }
    out
}

#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn guess_mime_from_path(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" | "jfif" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "avif" => "image/avif",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "pdf" => "application/pdf",
        "md" | "markdown" => "text/markdown",
        "txt" | "log" => "text/plain",
        "json" => "application/json",
        "csv" => "text/csv",
        "zip" => "application/zip",
        _ => return None,
    };
    Some(mime.to_string())
}

/// Filters decoded clipboard paths down to deduplicated, existing regular files.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn collect_existing_clipboard_files(
    paths: impl IntoIterator<Item = PathBuf>,
    include_base64: bool,
) -> Vec<ClipboardAttachment> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for path in paths {
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let path_str = path.to_string_lossy().into_owned();
        if path_str.is_empty() || !seen.insert(path_str.clone()) {
            continue;
        }
        let name = path
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| path_str.clone());
        let mime = guess_mime_from_path(&path);
        let base64 = if include_base64 && meta.len() > 0 && meta.len() <= MAX_CLIPBOARD_BASE64_BYTES {
            std::fs::read(&path)
                .ok()
                .map(|bytes| crate::local_term::base64_encode(&bytes))
        } else {
            None
        };
        out.push(ClipboardAttachment {
            path: path_str,
            name,
            is_dir: false,
            size: meta.len(),
            mime: mime.or_else(|| base64.as_ref().map(|_| "application/octet-stream".to_string())),
            base64,
        });
    }
    out
}

/// Stages raw PNG bytes from the clipboard into `dir` with owner-only `0600` permissions.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn stage_clipboard_png_bytes_to_dir(
    dir: &Path,
    png_bytes: &[u8],
    include_base64: bool,
) -> Result<ClipboardAttachment, String> {
    let staged = crate::stage_local_attachment_to_dir(
        dir,
        "clipboard-image.png",
        Some("image/png"),
        png_bytes,
    )?;
    let base64 = if include_base64 && (png_bytes.len() as u64) <= MAX_CLIPBOARD_BASE64_BYTES {
        Some(crate::local_term::base64_encode(png_bytes))
    } else {
        None
    };
    Ok(ClipboardAttachment {
        path: staged.path,
        name: staged.name,
        is_dir: false,
        size: staged.size,
        mime: Some("image/png".to_string()),
        base64,
    })
}

#[cfg(target_os = "linux")]
mod linux_impl {
    use super::*;
    use std::io::Read;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const GTK_CLIPBOARD_TIMEOUT: Duration = Duration::from_secs(3);
    const CLI_CLIPBOARD_TIMEOUT: Duration = Duration::from_millis(1800);
    const MAX_CLI_CLIPBOARD_BYTES: u64 = 64 * 1024 * 1024;

    enum GtkClipPayload {
        Paths(Vec<PathBuf>),
        PngBytes(Vec<u8>),
        Empty,
    }

    fn run_command_with_timeout(program: &str, args: &[&str], timeout: Duration) -> Option<Vec<u8>> {
        let mut child = Command::new(program)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;

        let stdout = child.stdout.take()?;
        let reader_handle = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stdout.take(MAX_CLI_CLIPBOARD_BYTES + 1).read_to_end(&mut buf);
            buf
        });

        let deadline = Instant::now() + timeout;
        let status = loop {
            match child.try_wait() {
                Ok(Some(st)) => break Some(st),
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(15));
                }
                Err(_) => break None,
            }
        };

        let status = status?;
        let bytes = reader_handle.join().ok()?;
        if !status.success() || (bytes.len() as u64) > MAX_CLI_CLIPBOARD_BYTES {
            return None;
        }
        Some(bytes)
    }

    fn read_cli_uri_list(program: &str, args: &[&str], want_b64: bool) -> Vec<ClipboardAttachment> {
        let Some(bytes) = run_command_with_timeout(program, args, CLI_CLIPBOARD_TIMEOUT) else {
            return Vec::new();
        };
        let raw = String::from_utf8_lossy(&bytes);
        let paths = parse_clipboard_file_uri_lines(&raw);
        if paths.is_empty() {
            return Vec::new();
        }
        collect_existing_clipboard_files(paths, want_b64)
    }

    fn read_cli_png(program: &str, args: &[&str], want_b64: bool) -> Vec<ClipboardAttachment> {
        let Some(bytes) = run_command_with_timeout(program, args, CLI_CLIPBOARD_TIMEOUT) else {
            return Vec::new();
        };
        if !bytes.starts_with(&PNG_MAGIC) {
            return Vec::new();
        }
        let dir = local_attachments_dir();
        match stage_clipboard_png_bytes_to_dir(&dir, &bytes, want_b64) {
            Ok(att) => vec![att],
            Err(_) => Vec::new(),
        }
    }

    fn read_clipboard_via_wl_paste(want_b64: bool) -> Vec<ClipboardAttachment> {
        if !std::env::var_os("WAYLAND_DISPLAY").is_some_and(|v| !v.is_empty()) {
            return Vec::new();
        }
        let Some(types_bytes) =
            run_command_with_timeout("wl-paste", &["--list-types"], CLI_CLIPBOARD_TIMEOUT)
        else {
            return Vec::new();
        };
        let types_raw = String::from_utf8_lossy(&types_bytes);
        let types: Vec<String> = types_raw
            .lines()
            .map(|l| l.trim().to_ascii_lowercase())
            .filter(|l| !l.is_empty())
            .collect();

        for mime in ["text/uri-list", "x-special/gnome-copied-files"] {
            if types.iter().any(|t| t == mime) {
                let items = read_cli_uri_list(
                    "wl-paste",
                    &["--no-newline", "--type", mime],
                    want_b64,
                );
                if !items.is_empty() {
                    return items;
                }
            }
        }
        if types.iter().any(|t| t == "image/png") {
            let items = read_cli_png("wl-paste", &["--type", "image/png"], want_b64);
            if !items.is_empty() {
                return items;
            }
        }
        Vec::new()
    }

    fn read_clipboard_via_xclip(want_b64: bool) -> Vec<ClipboardAttachment> {
        if !std::env::var_os("DISPLAY").is_some_and(|v| !v.is_empty()) {
            return Vec::new();
        }
        let Some(targets_bytes) = run_command_with_timeout(
            "xclip",
            &["-selection", "clipboard", "-t", "TARGETS", "-o"],
            CLI_CLIPBOARD_TIMEOUT,
        ) else {
            return Vec::new();
        };
        let targets_raw = String::from_utf8_lossy(&targets_bytes);
        let targets: Vec<String> = targets_raw
            .lines()
            .map(|l| l.trim().to_ascii_lowercase())
            .filter(|l| !l.is_empty())
            .collect();

        for target in ["text/uri-list", "x-special/gnome-copied-files"] {
            if targets.iter().any(|t| t == target) {
                let items = read_cli_uri_list(
                    "xclip",
                    &["-selection", "clipboard", "-t", target, "-o"],
                    want_b64,
                );
                if !items.is_empty() {
                    return items;
                }
            }
        }
        if targets.iter().any(|t| t == "image/png") {
            let items = read_cli_png(
                "xclip",
                &["-selection", "clipboard", "-t", "image/png", "-o"],
                want_b64,
            );
            if !items.is_empty() {
                return items;
            }
        }
        Vec::new()
    }

    fn read_clipboard_via_cli(want_b64: bool) -> Vec<ClipboardAttachment> {
        let wl = read_clipboard_via_wl_paste(want_b64);
        if !wl.is_empty() {
            return wl;
        }
        read_clipboard_via_xclip(want_b64)
    }

    fn read_gtk_clipboard_on_main_thread() -> GtkClipPayload {
        if !gtk::is_initialized_main_thread() {
            return GtkClipPayload::Empty;
        }
        let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);

        if clipboard.wait_is_uris_available() {
            let paths: Vec<PathBuf> = clipboard
                .wait_for_uris()
                .into_iter()
                .filter_map(|u| decode_clipboard_file_uri(u.as_str()))
                .filter(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file()))
                .collect();
            if !paths.is_empty() {
                return GtkClipPayload::Paths(paths);
            }
        }

        if clipboard.wait_is_image_available() {
            if let Some(pixbuf) = clipboard.wait_for_image() {
                if let Ok(png_bytes) = pixbuf.save_to_bufferv("png", &[]) {
                    if !png_bytes.is_empty() {
                        return GtkClipPayload::PngBytes(png_bytes);
                    }
                }
            }
        }

        if clipboard.wait_is_text_available() {
            if let Some(text) = clipboard.wait_for_text() {
                let paths: Vec<PathBuf> = parse_clipboard_file_uri_lines(text.as_str())
                    .into_iter()
                    .filter(|p| std::fs::metadata(p).is_ok_and(|m| m.is_file()))
                    .collect();
                if !paths.is_empty() {
                    return GtkClipPayload::Paths(paths);
                }
            }
        }

        GtkClipPayload::Empty
    }

    pub async fn read_clipboard_attachments_impl(
        app: tauri::AppHandle,
        want_b64: bool,
    ) -> Result<Vec<ClipboardAttachment>, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<GtkClipPayload>();
        let scheduled = app.run_on_main_thread(move || {
            let payload = read_gtk_clipboard_on_main_thread();
            let _ = tx.send(payload);
        });

        let payload = if scheduled.is_ok() {
            match tokio::time::timeout(GTK_CLIPBOARD_TIMEOUT, rx).await {
                Ok(Ok(p)) => p,
                _ => GtkClipPayload::Empty,
            }
        } else {
            GtkClipPayload::Empty
        };

        match payload {
            GtkClipPayload::Paths(paths) => {
                let items = tokio::task::spawn_blocking(move || {
                    collect_existing_clipboard_files(paths, want_b64)
                })
                .await
                .map_err(|e| e.to_string())?;
                if !items.is_empty() {
                    return Ok(items);
                }
            }
            GtkClipPayload::PngBytes(bytes) => {
                let item = tokio::task::spawn_blocking(move || {
                    let dir = local_attachments_dir();
                    stage_clipboard_png_bytes_to_dir(&dir, &bytes, want_b64)
                })
                .await
                .map_err(|e| e.to_string())??;
                return Ok(vec![item]);
            }
            GtkClipPayload::Empty => {}
        }

        tokio::task::spawn_blocking(move || read_clipboard_via_cli(want_b64))
            .await
            .map_err(|e| e.to_string())
    }
}

/// Reads clipboard attachments (screenshots / copied images / file URIs) natively on Linux WebKitGTK.
/// Outside Linux returns an empty list cleanly.
#[tauri::command]
pub async fn read_clipboard_attachments(
    app: tauri::AppHandle,
    include_base64: Option<bool>,
) -> Result<Vec<ClipboardAttachment>, String> {
    let want_b64 = include_base64.unwrap_or(false);
    #[cfg(target_os = "linux")]
    {
        linux_impl::read_clipboard_attachments_impl(app, want_b64).await
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (&app, want_b64);
        Ok(Vec::new())
    }
}

#[cfg(test)]
mod tests {
    use super::{
        collect_existing_clipboard_files, decode_clipboard_file_uri,
        parse_clipboard_file_uri_lines, stage_clipboard_png_bytes_to_dir, PNG_MAGIC,
    };
    use std::path::PathBuf;

    #[test]
    fn parses_linux_clipboard_file_uris_and_ignores_plain_text() {
        assert_eq!(
            parse_clipboard_file_uri_lines("file:///home/alice/my%20docs/%E4%B8%AD%E6%96%87%20shot.png"),
            vec![PathBuf::from("/home/alice/my docs/中文 shot.png")]
        );

        assert_eq!(
            parse_clipboard_file_uri_lines(
                "file:///home/alice/a+b.txt\n# comment line\nfile://localhost/tmp/c%20d.png\n"
            ),
            vec![
                PathBuf::from("/home/alice/a+b.txt"),
                PathBuf::from("/tmp/c d.png"),
            ]
        );

        // Nautilus / Nemo `x-special/gnome-copied-files` format
        assert_eq!(
            parse_clipboard_file_uri_lines(
                "copy\nfile:///home/alice/Pictures/%E6%88%AA%E5%9B%BE%201.png\nfile:///home/alice/notes.md"
            ),
            vec![
                PathBuf::from("/home/alice/Pictures/截图 1.png"),
                PathBuf::from("/home/alice/notes.md"),
            ]
        );
        assert_eq!(
            parse_clipboard_file_uri_lines("cut\nfile:///tmp/moved%20file.txt"),
            vec![PathBuf::from("/tmp/moved file.txt")]
        );

        // Normal plain text & mixed non-URI lines must be ignored
        assert!(parse_clipboard_file_uri_lines("hello world").is_empty());
        assert!(parse_clipboard_file_uri_lines("copy").is_empty());
        assert!(parse_clipboard_file_uri_lines("copy\nhello world").is_empty());
        assert!(parse_clipboard_file_uri_lines("file:///tmp/a.png\nnot a uri").is_empty());
        assert!(parse_clipboard_file_uri_lines("https://example.com/shot.png").is_empty());
        assert!(parse_clipboard_file_uri_lines("   \n  ").is_empty());

        // Remote host file:// URIs must be rejected
        assert_eq!(decode_clipboard_file_uri("file://remotehost/share/a.png"), None);

        // Multi-byte UTF-8 / emoji strings crossing byte 7 and byte 10 must never panic
        assert_eq!(decode_clipboard_file_uri("你好骑行啊"), None);
        assert_eq!(decode_clipboard_file_uri("🎉🎉🎉"), None);
        assert_eq!(decode_clipboard_file_uri("file://骑行骑行骑行"), None);
        assert_eq!(decode_clipboard_file_uri("file://🎉🎉🎉/a.png"), None);
        assert!(parse_clipboard_file_uri_lines("你好骑行啊").is_empty());
        assert!(parse_clipboard_file_uri_lines("copy\n你好骑行啊").is_empty());
        assert!(parse_clipboard_file_uri_lines("🎉🎉🎉").is_empty());
        assert!(parse_clipboard_file_uri_lines("file://骑行骑行骑行").is_empty());
    }

    #[test]
    fn collects_regular_existing_files_and_stages_png_with_owner_only_perms() {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base = std::env::temp_dir().join(format!("herdr-pocket-linux-clip-{nanos}"));
        let sub = base.join("folder");
        std::fs::create_dir_all(&sub).unwrap();
        let f1 = base.join("中文 截图.png");
        let f2 = sub.join("report.md");
        std::fs::write(&f1, &PNG_MAGIC).unwrap();
        std::fs::write(&f2, b"# hello").unwrap();

        let uri_payload = format!(
            "copy\nfile://{}\nfile://{}\nfile://{}\nfile://{}\n",
            f1.to_string_lossy().replace(' ', "%20"),
            sub.to_string_lossy(),
            base.join("missing.txt").to_string_lossy(),
            f2.to_string_lossy(),
        );
        let parsed = parse_clipboard_file_uri_lines(&uri_payload);
        assert_eq!(parsed.len(), 4);

        let collected = collect_existing_clipboard_files(parsed, false);
        assert_eq!(collected.len(), 2);
        assert_eq!(collected[0].name, "中文 截图.png");
        assert_eq!(collected[0].size, PNG_MAGIC.len() as u64);
        assert!(!collected[0].is_dir);
        assert_eq!(collected[0].base64, None);
        assert_eq!(collected[1].name, "report.md");

        let with_b64 = collect_existing_clipboard_files([f2.clone()], true);
        assert_eq!(with_b64.len(), 1);
        assert_eq!(
            with_b64[0].base64.as_deref(),
            Some(crate::local_term::base64_encode(b"# hello").as_str())
        );

        let stage_dir = base.join("staged");
        let staged = stage_clipboard_png_bytes_to_dir(&stage_dir, &PNG_MAGIC, true).unwrap();
        assert_eq!(staged.name, "clipboard-image.png");
        assert_eq!(staged.mime.as_deref(), Some("image/png"));
        assert_eq!(staged.size, PNG_MAGIC.len() as u64);
        assert!(!staged.is_dir);
        assert_eq!(
            staged.base64.as_deref(),
            Some(crate::local_term::base64_encode(&PNG_MAGIC).as_str())
        );
        assert_eq!(std::fs::read(&staged.path).unwrap(), PNG_MAGIC);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&staged.path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let staged_no_b64 = stage_clipboard_png_bytes_to_dir(&stage_dir, &PNG_MAGIC, false).unwrap();
        assert_eq!(staged_no_b64.base64, None);

        let _ = std::fs::remove_dir_all(&base);
    }
}
