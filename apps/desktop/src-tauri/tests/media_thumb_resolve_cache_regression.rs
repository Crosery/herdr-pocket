use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Instant;

use herdr_pocket_desktop_lib::{
    local_media, resolve_safe_local_file, serve_pocket_local_for_method,
};

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "herdr-pocket-media-thumb-cache-{}-{}",
        label,
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn encode_query_component(raw: &str) -> String {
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

/// Writes a valid uncompressed 24-bit BMP image (`width x height`) to `path`.
fn write_bmp(path: &std::path::Path, width: u32, height: u32) -> usize {
    let row_stride = ((width * 3 + 3) / 4) * 4;
    let pixel_bytes = (row_stride * height) as usize;
    let header_bytes = 54usize;
    let total_bytes = header_bytes + pixel_bytes;

    let mut hdr = [0u8; 54];
    hdr[0..2].copy_from_slice(b"BM");
    hdr[2..6].copy_from_slice(&(total_bytes as u32).to_le_bytes());
    hdr[10..14].copy_from_slice(&(header_bytes as u32).to_le_bytes());
    hdr[14..18].copy_from_slice(&40u32.to_le_bytes());
    hdr[18..22].copy_from_slice(&(width as i32).to_le_bytes());
    hdr[22..26].copy_from_slice(&(height as i32).to_le_bytes());
    hdr[26..28].copy_from_slice(&1u16.to_le_bytes());
    hdr[28..30].copy_from_slice(&24u16.to_le_bytes());
    hdr[34..38].copy_from_slice(&(pixel_bytes as u32).to_le_bytes());

    let mut f = File::create(path).expect("create bmp");
    f.write_all(&hdr).expect("write bmp header");
    let row = vec![0x7au8; row_stride as usize];
    for _ in 0..height {
        f.write_all(&row).expect("write bmp row");
    }
    total_bytes
}

fn parse_http_response(reader: &mut BufReader<TcpStream>) -> (u16, Vec<(String, String)>, Vec<u8>) {
    let mut status_line = String::new();
    let n = reader.read_line(&mut status_line).expect("read status line");
    assert!(n > 0, "unexpected EOF waiting for HTTP response status line");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .expect("status code")
        .parse()
        .expect("numeric status");

    let mut headers = Vec::new();
    let mut content_length = 0usize;
    loop {
        let mut line = String::new();
        let read = reader.read_line(&mut line).expect("read header line");
        if read == 0 || line == "\r\n" || line == "\n" {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim().to_string();
            if key == "content-length" {
                content_length = val.parse().unwrap_or(0);
            }
            headers.push((key, val));
        }
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        reader.read_exact(&mut body).expect("read response body");
    }
    (status, headers, body)
}

#[test]
fn pocket_local_thumb_query_downscales_caches_and_preserves_full_res() {
    let dir = make_temp_dir("thumb");
    let bmp_path = dir.join("retina-shot.bmp");
    let orig_len = write_bmp(&bmp_path, 1600, 1200);
    assert!(orig_len > 5 * 1024 * 1024);

    let enc = encode_query_component(&bmp_path.to_string_lossy());
    let thumb_uri = format!("pocket-local://localhost/file?path={enc}&thumb=480");
    let full_uri = format!("pocket-local://localhost/file?path={enc}");

    // 1. Thumbnail request returns compact JPEG with x-pocket-thumb: 1 on macOS (or compact fallback).
    let res1 = serve_pocket_local_for_method(&thumb_uri, None, false);
    assert_eq!(res1.status().as_u16(), 200);
    #[cfg(target_os = "macos")]
    {
        assert_eq!(
            res1.headers().get("x-pocket-thumb").and_then(|v| v.to_str().ok()),
            Some("1"),
            "pocket-local ?thumb=480 must serve a downscaled thumbnail on macOS"
        );
        assert_eq!(
            res1.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("image/jpeg")
        );
        assert!(
            res1.body().len() > 100 && res1.body().len() < 200 * 1024,
            "thumbnail should be drastically smaller than 5.7MB source, got {} bytes",
            res1.body().len()
        );
    }

    // 2. 24-thread concurrent thumbnail storm hits single-flight + LRU cache with identical bytes.
    let expected_body = Arc::new(res1.body().clone());
    let mut handles = Vec::new();
    for _ in 0..24 {
        let uri = thumb_uri.clone();
        let want = Arc::clone(&expected_body);
        handles.push(thread::spawn(move || {
            let r = serve_pocket_local_for_method(&uri, None, false);
            assert_eq!(r.status().as_u16(), 200);
            assert_eq!(r.body(), want.as_ref());
        }));
    }
    for h in handles {
        h.join().expect("thumb storm thread");
    }

    // 3. Full-res request WITHOUT ?thumb= still returns the exact original full-resolution BMP.
    let full = serve_pocket_local_for_method(&full_uri, None, false);
    assert_eq!(full.status().as_u16(), 200);
    assert_eq!(
        full.headers().get("content-type").and_then(|v| v.to_str().ok()),
        Some("image/bmp")
    );
    assert_eq!(full.body().len(), orig_len);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn resolve_safe_local_file_caches_misses_under_concurrent_storm_and_recovers_when_file_appears() {
    let dir = make_temp_dir("resolve-cache");
    // Build 150 nested subdirectories with files so an uncached BFS has measurable FS cost.
    for d in 0..150 {
        let sub = dir.join(format!("pkg-{d:03}/nested"));
        fs::create_dir_all(&sub).expect("create subdir");
        fs::write(sub.join("placeholder.txt"), b"x").expect("write placeholder");
    }
    let cwd = dir.to_string_lossy().into_owned();

    // First miss warms the negative cache.
    let first = resolve_safe_local_file(Some(&cwd), "missing/nonexistent_preview_404.png");
    assert!(first.is_err());

    // 32 repeated + concurrent misses must complete very fast (hitting negative cache, not 32 BFS scans).
    let t0 = Instant::now();
    let cwd_arc = Arc::new(cwd.clone());
    let mut handles = Vec::new();
    for _ in 0..8 {
        let c = Arc::clone(&cwd_arc);
        handles.push(thread::spawn(move || {
            for _ in 0..4 {
                assert!(resolve_safe_local_file(Some(c.as_str()), "missing/nonexistent_preview_404.png").is_err());
            }
        }));
    }
    for h in handles {
        h.join().expect("miss storm thread");
    }
    let elapsed_ms = t0.elapsed().as_millis();
    assert!(
        elapsed_ms < 500,
        "32 cached negative resolves should finish rapidly without BFS storm, took {elapsed_ms}ms"
    );

    // Direct path creation MUST immediately resolve without being stuck behind a stale negative cache!
    let newly_created = dir.join("missing/nonexistent_preview_404.png");
    fs::create_dir_all(newly_created.parent().unwrap()).expect("create missing parent");
    fs::write(&newly_created, b"PNG_NOW_EXISTS").expect("create file");

    let hit = resolve_safe_local_file(Some(&cwd), "missing/nonexistent_preview_404.png")
        .expect("newly created direct file must bypass stale miss cache immediately");
    assert_eq!(hit.size, 14);

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn local_media_loopback_supports_http11_keep_alive_and_concurrent_range_stress() {
    let dir = make_temp_dir("keepalive");
    let video_path = dir.join("loopback-keepalive.mp4");
    let total_len: usize = 2 * 1024 * 1024;
    let mut payload = vec![0u8; total_len];
    for (i, b) in payload.iter_mut().enumerate() {
        *b = ((i.wrapping_mul(31) ^ (i >> 8)) & 0xff) as u8;
    }
    fs::write(&video_path, &payload).expect("write video");

    let url = local_media::register_local_file_url(None, &video_path.to_string_lossy())
        .expect("register loopback url");
    let parsed = url::Url::parse(&url).expect("parse loopback url");
    let host_port = format!(
        "{}:{}",
        parsed.host_str().unwrap(),
        parsed.port().unwrap()
    );
    let req_path = parsed.path().to_string();

    // 1. Single persistent TCP connection executing 5 sequential Range requests + final close.
    let stream = TcpStream::connect(&host_port).expect("connect loopback");
    let mut writer = stream.try_clone().expect("clone stream");
    let mut reader = BufReader::new(stream);

    let ranges = [
        (0usize, 4095usize),
        (4096, 8191),
        (512 * 1024, 512 * 1024 + 16383),
        (1024 * 1024, 1024 * 1024 + 32767),
        (total_len - 1024, total_len - 1),
    ];
    for (idx, (start, end)) in ranges.iter().enumerate() {
        let is_last = idx + 1 == ranges.len();
        let conn_hdr = if is_last { "close" } else { "keep-alive" };
        let req = format!(
            "GET {req_path} HTTP/1.1\r\nHost: {host_port}\r\nRange: bytes={start}-{end}\r\nConnection: {conn_hdr}\r\n\r\n"
        );
        writer.write_all(req.as_bytes()).expect("send keep-alive range");
        writer.flush().expect("flush");

        let (status, headers, body) = parse_http_response(&mut reader);
        assert_eq!(status, 206, "range request #{idx} must return 206");
        let conn = headers
            .iter()
            .find(|(k, _)| k == "connection")
            .map(|(_, v)| v.to_ascii_lowercase());
        if !is_last {
            assert_eq!(
                conn.as_deref(),
                Some("keep-alive"),
                "loopback Range response #{idx} must honor HTTP/1.1 Keep-Alive"
            );
        }
        assert_eq!(body.as_slice(), &payload[*start..=*end], "byte mismatch on range #{idx}");
    }

    // 2. 16-thread concurrent Keep-Alive Range stress (64 total requests across 16 persistent sockets).
    let expected = Arc::new(payload);
    let mut handles = Vec::new();
    for tid in 0..16usize {
        let hp = host_port.clone();
        let rp = req_path.clone();
        let exp = Arc::clone(&expected);
        handles.push(thread::spawn(move || {
            let s = TcpStream::connect(&hp).expect("connect stress");
            let mut w = s.try_clone().expect("clone stress");
            let mut r = BufReader::new(s);
            for step in 0..4usize {
                let start = ((tid * 4 + step) * 16384) % (exp.len() - 8192);
                let end = start + 8191;
                let conn_hdr = if step == 3 { "close" } else { "keep-alive" };
                let req = format!(
                    "GET {rp} HTTP/1.1\r\nHost: {hp}\r\nRange: bytes={start}-{end}\r\nConnection: {conn_hdr}\r\n\r\n"
                );
                w.write_all(req.as_bytes()).expect("write stress");
                w.flush().expect("flush stress");
                let (status, _, body) = parse_http_response(&mut r);
                assert_eq!(status, 206);
                assert_eq!(body.as_slice(), &exp[start..=end]);
            }
        }));
    }
    for h in handles {
        h.join().expect("stress thread");
    }

    let _ = fs::remove_dir_all(&dir);
}
