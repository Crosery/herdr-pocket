use std::fs::{self, File};
use std::io::Write;
use std::path::PathBuf;

use herdr_pocket_desktop_lib::serve_pocket_local_for_method;

fn make_temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "herdr-pocket-file-uri-media-test-{}-{}",
        label,
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp test dir");
    dir
}

fn encode_uri_component(raw: &str) -> String {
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

fn encode_file_uri_path(path: &std::path::Path) -> String {
    let raw = path.to_string_lossy();
    let mut out = String::with_capacity(raw.len() * 3);
    for b in raw.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' => {
                out.push(*b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[test]
fn pocket_local_serves_percent_encoded_file_uri_cjk_video_and_plus_sign() {
    let dir = make_temp_dir("cjk");
    let video_path = dir.join("弹唱Link-大屏+演示 1.mp4");
    {
        let mut f = File::create(&video_path).expect("create CJK mp4");
        let mut buf = vec![0x11u8; 4096];
        buf[0..12].copy_from_slice(b"\x00\x00\x00\x18ftypmp42");
        f.write_all(&buf).expect("write mp4");
    }

    // 1. Standard file:// URI with percent-encoded UTF-8 CJK + spaces + literal '+'
    let file_uri = format!("file://{}", encode_file_uri_path(&video_path));
    let req_uri = format!(
        "pocket-local://localhost/file?path={}",
        encode_uri_component(&file_uri)
    );
    let res = serve_pocket_local_for_method(&req_uri, None, false);
    assert_eq!(
        res.status().as_u16(),
        200,
        "percent-encoded file:// CJK video must return 200 instead of 404 (uri={req_uri})"
    );
    assert_eq!(
        res.headers().get("content-type").and_then(|v| v.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(res.body().len(), 4096);

    // 2. Uppercase FILE://localhost/... URI also resolves cleanly
    let localhost_uri = format!("FILE://localhost{}", encode_file_uri_path(&video_path));
    let req_local = format!(
        "pocket-local://localhost/file?path={}",
        encode_uri_component(&localhost_uri)
    );
    let res_local = serve_pocket_local_for_method(&req_local, None, true);
    assert_eq!(res_local.status().as_u16(), 200);

    // 3. Pre-stripped percent-encoded path without file:// scheme resolves via fallback
    let stripped_encoded = encode_file_uri_path(&video_path);
    let req_stripped = format!(
        "pocket-local://localhost/file?path={}",
        encode_uri_component(&stripped_encoded)
    );
    let res_stripped = serve_pocket_local_for_method(&req_stripped, None, true);
    assert_eq!(res_stripped.status().as_u16(), 200);

    // 4. Literal filename containing `%20` on disk still opens directly without false decoding
    let literal_pct_path = dir.join("100%20literal.mp4");
    fs::write(&literal_pct_path, b"\x00\x00\x00\x18ftypmp42data").expect("write literal %20 mp4");
    let req_lit = format!(
        "pocket-local://localhost/file?path={}",
        encode_uri_component(&literal_pct_path.to_string_lossy())
    );
    let res_lit = serve_pocket_local_for_method(&req_lit, None, false);
    assert_eq!(res_lit.status().as_u16(), 200);

    let _ = fs::remove_dir_all(&dir);
}
