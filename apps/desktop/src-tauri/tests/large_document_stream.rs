//! Large, self-contained local documents must be streamed, never copied into a Tauri response.
use herdr_pocket_desktop_lib::{issue_local_preview_url, serve_pocket_local_for_method};
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    net::TcpStream,
    time::{SystemTime, UNIX_EPOCH},
};

fn request(url: &str, method: &str, extra: &str) -> (String, BufReader<TcpStream>) {
    let (addr, path) = url
        .strip_prefix("http://")
        .expect("stream URL")
        .split_once('/')
        .unwrap();
    assert!(addr.starts_with("127.0.0.1:"));
    let mut socket = TcpStream::connect(addr).unwrap();
    write!(
        socket,
        "{method} /{path} HTTP/1.1\r\nHost: {addr}\r\n{extra}\r\n"
    )
    .unwrap();
    let mut reader = BufReader::new(socket);
    let mut header = String::new();
    while reader.read_line(&mut header).unwrap() > 2 {}
    (header.to_lowercase(), reader)
}

#[test]
fn oversized_local_preview_streams_the_exact_document_and_keeps_the_unranged_limit() {
    let dir = std::env::temp_dir().join(format!(
        "pocket-preview-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir_all(&dir).unwrap();
    let doc = dir.join("长报告 1.htm");
    let path = doc.to_str().unwrap();
    let mut file = File::create(&doc).unwrap();
    file.write_all(b"<html><!--").unwrap();
    let small = issue_local_preview_url(None, path).unwrap();
    assert_eq!(
        serve_pocket_local_for_method(&small, None, false).status(),
        200
    );
    let limit = 128 * 1024 * 1024;
    file.seek(SeekFrom::Start(limit)).unwrap();
    file.write_all(b"-->complete</html>").unwrap();
    drop(file);
    let total = fs::metadata(&doc).unwrap().len();
    let old = serve_pocket_local_for_method(&small, None, false);
    assert_eq!(old.status(), 413);
    assert!(old.body().is_empty());
    let url = issue_local_preview_url(None, path).unwrap();
    assert!(
        url.starts_with("http://127.0.0.1:"),
        "large HTML must not use the capped in-memory handler"
    );
    assert_eq!(url, issue_local_preview_url(None, path).unwrap());
    let (headers, mut body) = request(&url, "HEAD", "");
    assert!(headers.starts_with("http/1.1 200"));
    assert!(headers.contains("content-type: text/html"));
    assert!(headers.contains(&format!("content-length: {total}\r\n")));
    assert!(headers.contains("referrer-policy: no-referrer"));
    assert!(headers.contains("cache-control: no-store"));
    assert!(headers.contains("content-security-policy: sandbox allow-scripts"));
    assert_eq!(body.read(&mut [0; 1]).unwrap(), 0);
    let (headers, mut body) = request(&url, "GET", "");
    assert!(headers.starts_with("http/1.1 200"));
    let mut prefix = [0; 6];
    body.read_exact(&mut prefix).unwrap();
    assert_eq!(&prefix, b"<html>");
    assert_eq!(
        std::io::copy(&mut body, &mut std::io::sink()).unwrap(),
        total - 6
    );
    let (headers, mut body) = request(&url, "GET", &format!("Range: bytes={limit}-\r\n"));
    assert!(headers.starts_with("http/1.1 206"));
    let mut end = String::new();
    body.read_to_string(&mut end).unwrap();
    assert_eq!(end, "-->complete</html>");
    fs::write(dir.join("other.html"), b"other").unwrap();
    let sibling = format!("{}/other.html", url.rsplit_once('/').unwrap().0);
    assert!(request(&sibling, "GET", "").0.starts_with("http/1.1 40"));
    let mut parts: Vec<_> = url.split('/').collect();
    parts[4] = "unregistered";
    assert!(request(&parts.join("/"), "GET", "")
        .0
        .starts_with("http/1.1 40"));
    fs::remove_file(&doc).unwrap();
    assert!(request(&url, "GET", "").0.starts_with("http/1.1 40"));
    fs::remove_dir_all(dir).unwrap();
}
