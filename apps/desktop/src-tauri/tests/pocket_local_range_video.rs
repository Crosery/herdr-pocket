use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;

use herdr_pocket_desktop_lib::{
    parse_byte_range_clamped, serve_pocket_local_for_method, stage_local_attachment_to_dir,
    MAX_LOCAL_RANGE_CHUNK,
};

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "herdr-pocket-local-video-test-{}-{}",
        label,
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

fn encode_query_path(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy();
    let mut out = String::with_capacity(raw.len() * 3);
    for b in raw.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[test]
fn pocket_local_streams_video_ranges_clamped_and_handles_head_and_416() {
    let dir = make_temp_dir("range");
    // Build a deterministic 5 MB synthetic MP4 with identifiable header & moov tail bytes.
    let total_len: usize = 5 * 1024 * 1024;
    let video_path = dir.join("screen recording.mp4");
    {
        let mut f = File::create(&video_path).expect("create mp4");
        let mut buf = vec![0x42u8; total_len];
        buf[0..12].copy_from_slice(b"\x00\x00\x00\x18ftypmp42");
        buf[total_len - 8..total_len].copy_from_slice(b"moovtail");
        f.write_all(&buf).expect("write mp4");
    }

    let uri = format!(
        "pocket-local://localhost/file?path={}",
        encode_query_path(&video_path)
    );

    // 1. HEAD returns 200 + video/mp4 + Accept-Ranges: bytes + full Content-Length + empty body
    let head = serve_pocket_local_for_method(&uri, None, true);
    assert_eq!(head.status().as_u16(), 200);
    assert_eq!(
        head.headers().get("content-type").and_then(|v| v.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(
        head.headers().get("accept-ranges").and_then(|v| v.to_str().ok()),
        Some("bytes")
    );
    assert_eq!(
        head.headers().get("content-length").and_then(|v| v.to_str().ok()),
        Some(total_len.to_string().as_str())
    );
    assert!(head.body().is_empty(), "HEAD must return empty body");

    // 2. WKWebView initial probe: Range: bytes=0-1 -> exact 2 bytes (206 Partial Content)
    let probe = serve_pocket_local_for_method(&uri, Some("bytes=0-1"), false);
    assert_eq!(probe.status().as_u16(), 206);
    assert_eq!(probe.body().len(), 2);
    assert_eq!(
        probe.headers().get("content-range").and_then(|v| v.to_str().ok()),
        Some(format!("bytes 0-1/{total_len}").as_str())
    );

    // 3. Wide range request (`bytes=0-159311881`) MUST clamp to MAX_LOCAL_RANGE_CHUNK (2 MB)
    // so 152 MB recordings NEVER allocate 152 MB in RAM.
    let wide = serve_pocket_local_for_method(&uri, Some("bytes=0-159311881"), false);
    assert_eq!(wide.status().as_u16(), 206);
    assert_eq!(wide.body().len() as u64, MAX_LOCAL_RANGE_CHUNK);
    assert_eq!(&wide.body()[0..12], b"\x00\x00\x00\x18ftypmp42");
    assert_eq!(
        wide.headers().get("content-range").and_then(|v| v.to_str().ok()),
        Some(format!("bytes 0-{}/{total_len}", MAX_LOCAL_RANGE_CHUNK - 1).as_str())
    );

    // 4. Case-insensitive `BYTES=` tail seek for MP4 moov atom
    let tail_start = total_len - 8;
    let tail_hdr = format!("BYTES={tail_start}-{}", total_len - 1);
    let tail = serve_pocket_local_for_method(&uri, Some(&tail_hdr), false);
    assert_eq!(tail.status().as_u16(), 206);
    assert_eq!(tail.body().as_slice(), b"moovtail");

    // 5. Out-of-bounds range returns 416 Range Not Satisfiable
    let oob = serve_pocket_local_for_method(&uri, Some(&format!("bytes={total_len}-")), false);
    assert_eq!(oob.status().as_u16(), 416);

    // 6. Clamping math holds for 152 MB (159,311,882 byte) video files
    let large_total: u64 = 159_311_882;
    assert_eq!(
        parse_byte_range_clamped("bytes=0-", large_total),
        Some(Ok((0, MAX_LOCAL_RANGE_CHUNK - 1)))
    );
    assert_eq!(
        parse_byte_range_clamped("bytes=0-159311881", large_total),
        Some(Ok((0, MAX_LOCAL_RANGE_CHUNK - 1)))
    );

    // 7. QuickTime (.mov), WebM (.webm), and M4V (.m4v) return proper video MIME types
    for (ext, expected_mime) in [
        ("mov", "video/quicktime"),
        ("webm", "video/webm"),
        ("m4v", "video/mp4"),
    ] {
        let p = dir.join(format!("sample.{ext}"));
        fs::write(&p, b"0123456789abcdef").expect("write media");
        let u = format!("pocket-local://localhost/file?path={}", encode_query_path(&p));
        let resp = serve_pocket_local_for_method(&u, Some("bytes=0-3"), false);
        assert_eq!(resp.status().as_u16(), 206);
        assert_eq!(
            resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some(expected_mime)
        );
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn stage_local_attachment_sanitizes_names_dedups_and_is_servable_by_pocket_local() {
    let dir = make_temp_dir("stage");
    let payload = b"\x00\x00\x00\x18ftypmp42-staged-clip-bytes";

    // Path traversal components are stripped safely inside staging dir
    let first = stage_local_attachment_to_dir(&dir, "../../evil/demo clip.mp4", Some("video/mp4"), payload)
        .expect("stage first attachment");
    assert_eq!(first.is_dir, false);
    assert_eq!(first.size, payload.len() as u64);
    assert!(first.path.starts_with(dir.to_string_lossy().as_ref()));
    assert!(first.path.ends_with(".mp4"));
    assert!(!first.name.contains(".."));
    assert!(!first.name.contains('/'));

    // Second write with same filename creates a distinct path without clobbering the first
    let second = stage_local_attachment_to_dir(&dir, "demo clip.mp4", Some("video/mp4"), b"second-payload")
        .expect("stage second attachment");
    assert_ne!(first.path, second.path);
    assert_eq!(fs::read(&first.path).expect("read first"), payload);
    assert_eq!(fs::read(&second.path).expect("read second"), b"second-payload");

    // Staged file MUST be servable via pocket-local:// (never 403 config-dir blocked)
    let uri = format!(
        "pocket-local://localhost/file?path={}",
        encode_query_path(std::path::Path::new(&first.path))
    );
    let resp = serve_pocket_local_for_method(&uri, Some("bytes=0-11"), false);
    assert_eq!(resp.status().as_u16(), 206);
    assert_eq!(
        resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(resp.body().as_slice(), b"\x00\x00\x00\x18ftypmp42");

    // Empty attachments are rejected cleanly
    assert!(stage_local_attachment_to_dir(&dir, "empty.mp4", Some("video/mp4"), &[]).is_err());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&first.path).expect("meta").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "staged local attachment must be owner-only 0600");
    }

    let _ = fs::remove_dir_all(&dir);
}
