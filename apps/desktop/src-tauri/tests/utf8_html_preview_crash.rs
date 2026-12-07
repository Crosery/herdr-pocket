//! Regression suite for the v0.3.7..v0.3.11 production UTF-8 panic (`app.panic`)
//! in `expand_home_path` (`63ac30d0`) and end-to-end local/in-memory HTML preview resolution.
//!
//! Ensures clicking or previewing relative, absolute, `file://`, `file://localhost/`, and
//! percent-encoded `.html` paths with multi-byte UTF-8 characters at any byte offset (`1..=16`)
//! NEVER panics and resolves/serves cleanly via `pocket-local://localhost/cap/...`.

use herdr_pocket_desktop_lib::{
    issue_local_preview_url, issue_mem_html_preview_url, read_local_file_sync,
    resolve_safe_local_file, resolve_safe_local_reveal_target, serve_pocket_local_for_method,
};
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

fn make_temp_dir(label: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "herdr-pocket-utf8-html-{label}-{}-{nanos}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

fn percent_encode_path_bytes(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 3);
    for b in raw.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

#[test]
fn production_cjk_byte7_and_byte10_html_preview_never_panics_and_serves_ok() {
    let dir = make_temp_dir("prod-cjk");
    let sub = dir.join("docs");
    fs::create_dir_all(&sub).expect("create docs subdir");

    let html_root = "<!doctype html><html><head><meta charset=\"utf-8\"><title>骑行预览 🎉</title></head><body><h1>测试骑行</h1><img src=\"./截图 #1.png\"></body></html>";
    let html_nested = "<!doctype html><html><body>nested-cjk-preview</body></html>";

    // '测' (0..3), '试' (3..6), '骑' (6..9): byte index 7 is directly inside '骑'.
    let root_name = "测试骑行-20261207.html";
    // '设' (0..3), '计' (3..6), '稿' (6..9), '件' (9..12): hits both byte 7 (relative) and byte 10 (after file://).
    let design_name = "设计稿件-交互设计稿.html";
    let special_name = "测试 #1 (50%) 🎉.html";
    let nested_name = "嵌套骑行-20261207.html";
    let img_name = "截图 #1.png";
    let png_bytes = [0x89u8, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

    fs::write(dir.join(root_name), html_root).expect("write root html");
    fs::write(dir.join(design_name), html_root).expect("write design html");
    fs::write(dir.join(special_name), html_root).expect("write special html");
    fs::write(dir.join(img_name), png_bytes).expect("write png asset");
    fs::write(sub.join(nested_name), html_nested).expect("write nested html");

    let cwd = dir.to_string_lossy().into_owned();

    // 1. Direct relative & bare nested filenames crossing byte 7 / byte 10
    for rel in [root_name, design_name, special_name, nested_name] {
        let resolved = resolve_safe_local_file(Some(&cwd), rel).expect("resolve relative CJK html");
        assert_eq!(resolved.ext, "html");
        let revealed =
            resolve_safe_local_reveal_target(Some(&cwd), rel).expect("reveal relative CJK html");
        assert!(revealed.is_file());
        let slice = read_local_file_sync(Some(&cwd), rel, None).expect("read relative CJK html");
        assert!(!slice.binary);
        assert!(slice.text.as_deref().unwrap_or("").contains("<html"));

        let cap_url = issue_local_preview_url(Some(&cwd), rel).expect("issue cap preview URL");
        assert!(
            cap_url.contains("/cap/") && !cap_url.contains('#') && !cap_url.contains(' '),
            "capability URL must percent-encode special chars/UTF-8 cleanly: {cap_url}"
        );

        let get_res = serve_pocket_local_for_method(&cap_url, None, false);
        assert_eq!(get_res.status().as_u16(), 200, "GET {cap_url}");
        assert_eq!(
            get_res.headers().get("content-type").and_then(|v| v.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        let expected_body = if rel == nested_name { html_nested } else { html_root };
        assert_eq!(get_res.body(), expected_body.as_bytes());

        let head_res = serve_pocket_local_for_method(&cap_url, None, true);
        assert_eq!(head_res.status().as_u16(), 200, "HEAD {cap_url}");
        assert!(head_res.body().is_empty());
    }

    // 2. Sibling asset inside same capability directory with CJK + space + '#'
    let root_cap_url = issue_local_preview_url(Some(&cwd), root_name).unwrap();
    let token = root_cap_url
        .split("/cap/")
        .nth(1)
        .unwrap()
        .split('/')
        .next()
        .unwrap();
    let asset_url = format!(
        "pocket-local://localhost/cap/{token}/{}",
        percent_encode_path_bytes(img_name)
    );
    let asset_res = serve_pocket_local_for_method(&asset_url, None, false);
    assert_eq!(asset_res.status().as_u16(), 200);
    assert_eq!(asset_res.body(), &png_bytes);

    // 3. file://, FILE://, file://localhost/, percent-encoded %E9%AA%91, and malformed %zz
    let abs_root = dir.join(root_name);
    let abs_str = abs_root.to_string_lossy().into_owned();
    let encoded_abs = percent_encode_path_bytes(&abs_str);
    for input in [
        abs_str.clone(),
        format!("file://{abs_str}"),
        format!("FILE://{abs_str}"),
        format!("file://localhost{abs_str}"),
        format!("FILE://LOCALHOST{abs_str}"),
        format!("file://{encoded_abs}"),
        format!("file://localhost{encoded_abs}"),
        encoded_abs,
    ] {
        let cap = issue_local_preview_url(Some(&cwd), &input)
            .unwrap_or_else(|e| panic!("failed on {input}: {e}"));
        let res = serve_pocket_local_for_method(&cap, None, false);
        assert_eq!(res.status().as_u16(), 200, "input={input}");
    }

    // Malformed %zz or unanchored file:// CJK strings must return Err cleanly, NEVER panic.
    for bad in [
        "file://不存在测试骑行-20261207.html",
        "file://不存在设计稿件-交互设计稿.html",
        "file://localhost/不存在的骑行.html",
        "file:///tmp/测试骑行%zz.html",
        "测试骑行%zz.html",
        "file://🎉🎊🚀.html",
    ] {
        assert!(resolve_safe_local_file(Some(&cwd), bad).is_err());
        assert!(resolve_safe_local_reveal_target(Some(&cwd), bad).is_err());
        assert!(read_local_file_sync(Some(&cwd), bad, None).is_err());
        assert!(issue_local_preview_url(Some(&cwd), bad).is_err());
    }
    // Unanchored file:// pointing at existing relative CJK filenames must never panic either.
    for existing_unanchored in ["file://测试骑行-20261207.html", "file://设计稿件-交互设计稿.html"] {
        let _ = resolve_safe_local_file(Some(&cwd), existing_unanchored);
        let _ = resolve_safe_local_reveal_target(Some(&cwd), existing_unanchored);
        let _ = read_local_file_sync(Some(&cwd), existing_unanchored, None);
        let _ = issue_local_preview_url(Some(&cwd), existing_unanchored);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn utf8_boundary_sweep_every_byte_offset_1_to_16_never_panics() {
    let dir = make_temp_dir("sweep");
    let cwd = dir.to_string_lossy().into_owned();

    let mut candidate_names: Vec<String> = Vec::new();
    // Sweep 1-byte ASCII prefixes 0..=16 before 2-byte, 3-byte, 4-byte, and ZWJ sequences
    for pad_len in 0..=16 {
        let pad = "a".repeat(pad_len);
        candidate_names.push(format!("{pad}é.html"));
        candidate_names.push(format!("{pad}骑.html"));
        candidate_names.push(format!("{pad}🎉.html"));
        candidate_names.push(format!("{pad}👩\u{200D}💻.html"));
    }
    // Pure multi-byte runs covering all alignments across bytes 1..=20
    for count in 1..=8 {
        candidate_names.push(format!("{}.html", "é".repeat(count)));
        candidate_names.push(format!("{}.html", "骑".repeat(count)));
        candidate_names.push(format!("{}.html", "🎉".repeat(count)));
    }
    candidate_names.push("%E9%AA%91-literal.html".to_string());
    candidate_names.push("100%zz-literal.html".to_string());

    for (idx, name) in candidate_names.iter().enumerate() {
        let file_path = dir.join(name);
        let body = format!("<!doctype html><html><body>case-{idx}:{name}</body></html>");
        fs::write(&file_path, &body).expect("write sweep html");

        // Relative
        let cap = issue_local_preview_url(Some(&cwd), name)
            .unwrap_or_else(|e| panic!("relative issue failed for {name}: {e}"));
        let resp = serve_pocket_local_for_method(&cap, None, false);
        assert_eq!(resp.status().as_u16(), 200);
        assert_eq!(resp.body(), body.as_bytes());

        assert!(resolve_safe_local_file(Some(&cwd), name).is_ok());
        assert!(resolve_safe_local_reveal_target(Some(&cwd), name).is_ok());
        assert!(read_local_file_sync(Some(&cwd), name, None).is_ok());

        // file:// + file://localhost/ + raw percent variants
        let abs = file_path.to_string_lossy().into_owned();
        for variant in [
            format!("file://{abs}"),
            format!("file://localhost{abs}"),
            format!("file://{name}"),
            format!("file://localhost/{name}"),
            format!("FILE://{name}"),
        ] {
            let _ = resolve_safe_local_file(Some(&cwd), &variant);
            let _ = resolve_safe_local_reveal_target(Some(&cwd), &variant);
            let _ = read_local_file_sync(Some(&cwd), &variant, None);
            let _ = issue_local_preview_url(Some(&cwd), &variant);
        }

        // In-memory HTML preview for every boundary name
        let mem_url = issue_mem_html_preview_url(name, &body)
            .unwrap_or_else(|e| panic!("mem html preview failed for {name}: {e}"));
        let mem_resp = serve_pocket_local_for_method(&mem_url, None, false);
        assert_eq!(mem_resp.status().as_u16(), 200);
        assert_eq!(mem_resp.body(), body.as_bytes());
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn mem_html_preview_handles_large_utf8_emoji_special_chars_and_bounds() {
    let payload_body = "<div>测试骑行 🎉</div>".repeat(60_000); // > 1.3 MB UTF-8
    let large_html = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><style>body{{color:#ff4d94}}</style></head>\
         <body>{payload_body}<script>window.__READY__=\"骑行🎉\";</script></body></html>"
    );
    assert!(large_html.len() > 1_024 * 1024);

    let title = "设计稿件 #1 (100%) 🎉?v=2.html";
    let mem_url = issue_mem_html_preview_url(title, &large_html).expect("issue >1MB mem html");
    assert!(mem_url.contains("/cap/mem-"));
    assert!(!mem_url.contains('#') && !mem_url.contains('?') && !mem_url.contains(' '));

    let head = serve_pocket_local_for_method(&mem_url, None, true);
    assert_eq!(head.status().as_u16(), 200);
    assert!(head.body().is_empty());
    assert_eq!(
        head.headers().get("content-length").and_then(|v| v.to_str().ok()),
        Some(large_html.len().to_string()).as_deref()
    );

    let get = serve_pocket_local_for_method(&mem_url, None, false);
    assert_eq!(get.status().as_u16(), 200);
    assert_eq!(get.body(), large_html.as_bytes());

    let token = mem_url.split("/cap/").nth(1).unwrap().split('/').next().unwrap();
    let mismatch = format!("pocket-local://localhost/cap/{token}/wrong.html");
    assert_eq!(serve_pocket_local_for_method(&mismatch, None, false).status().as_u16(), 404);

    // > 32 MB must return Err cleanly without panic
    let oversized = "x".repeat(32 * 1024 * 1024 + 1);
    assert!(issue_mem_html_preview_url("测试骑行-超大.html", &oversized).is_err());
}
