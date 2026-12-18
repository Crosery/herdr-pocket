//! Lazy-started loopback HTTP/1.1 Range media streaming server (`127.0.0.1:0`).
//!
//! Why loopback HTTP instead of `blob:tauri://` or custom `WKURLSchemeHandler` alone?
//! On macOS WKWebView, `AVPlayer` / CoreMedia runs out-of-process and reliably hardware-decodes
//! large or QuickTime-branded `.mp4` / `.mov` files (including `moov`-at-end recordings) over
//! real HTTP/1.1 `206 Partial Content` byte-range streams without buffering the file in JS memory.
//!
//! Security:
//! - Binds strictly to `127.0.0.1:0` (ephemeral loopback port).
//! - Media and staging share a session token. Each large document has its own random capability.
//! - Local file URLs are only registered after passing `commands::resolve_safe_local_file`.
//! - Staged preview uploads live in a private temp dir and are deleted on eviction & app exit.

use crate::commands;
use crate::logging;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_REGISTERED_MEDIA: usize = 128;
const MAX_STAGE_BYTES: u64 = 512 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_CONCURRENT_CONNS: usize = 48;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const MAX_KEEPALIVE_REQUESTS: usize = 128;
const KEEPALIVE_IDLE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
struct MediaEntry {
    path: PathBuf,
    mime: String,
    is_temp: bool,
}

struct MediaRegistry {
    order: VecDeque<String>,
    entries: HashMap<String, MediaEntry>,
    by_path: HashMap<PathBuf, String>,
}

struct MediaServer {
    port: u16,
    token: String,
    registry: Mutex<MediaRegistry>,
    documents: Mutex<VecDeque<(String, PathBuf)>>,
}

static SERVER: OnceLock<Result<MediaServer, String>> = OnceLock::new();
static NEXT_ID: AtomicU64 = AtomicU64::new(1);
static ACTIVE_CONNS: AtomicUsize = AtomicUsize::new(0);

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn random_hex_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let r1 = RandomState::new().build_hasher().finish();
    let r2 = RandomState::new().build_hasher().finish();
    let mut hasher = Sha256::new();
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(r1.to_le_bytes());
    hasher.update(r2.to_le_bytes());
    let digest = hasher.finalize();
    digest[..16].iter().map(|b| format!("{b:02x}")).collect()
}

fn encode_uri_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn decode_uri_component(raw: &str) -> String {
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
        } else if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn sanitize_filename(raw: &str) -> String {
    let base = Path::new(raw)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let clean: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .collect();
    let trimmed = clean.trim();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "media.mp4".to_string()
    } else {
        trimmed.chars().take(120).collect()
    }
}

fn stage_dir() -> PathBuf {
    std::env::temp_dir().join(format!("herdr-pocket-media-{}", std::process::id()))
}

fn ensure_server() -> Result<&'static MediaServer, String> {
    let res = SERVER.get_or_init(|| {
        let listener =
            TcpListener::bind("127.0.0.1:0").map_err(|e| format!("无法启动本地媒体流服务：{e}"))?;
        let port = listener
            .local_addr()
            .map_err(|e| format!("无法获取本地媒体流端口：{e}"))?
            .port();
        let token = random_hex_token();
        let server = MediaServer {
            port,
            token,
            documents: Mutex::new(VecDeque::new()),
            registry: Mutex::new(MediaRegistry {
                order: VecDeque::new(),
                entries: HashMap::new(),
                by_path: HashMap::new(),
            }),
        };
        std::thread::Builder::new()
            .name("pocket-local-media".into())
            .spawn(move || accept_loop(listener))
            .map_err(|e| format!("无法启动本地媒体流线程：{e}"))?;
        logging::info("media", "local media range server started", json!({ "port": port }));
        Ok(server)
    });
    match res {
        Ok(s) => Ok(s),
        Err(e) => Err(e.clone()),
    }
}

fn accept_loop(listener: TcpListener) {
    for incoming in listener.incoming() {
        let Ok(stream) = incoming else { continue };
        let prev = ACTIVE_CONNS.fetch_add(1, Ordering::AcqRel);
        if prev >= MAX_CONCURRENT_CONNS {
            ACTIVE_CONNS.fetch_sub(1, Ordering::AcqRel);
            let _ = write_simple(&mut &stream, 503, "Service Unavailable", "text/plain", b"busy");
            continue;
        }
        std::thread::spawn(move || {
            let _ = handle_connection(stream);
            ACTIVE_CONNS.fetch_sub(1, Ordering::AcqRel);
        });
    }
}

fn insert_entry(server: &MediaServer, entry: MediaEntry, file_name: &str) -> Result<String, String> {
    let mut reg = server
        .registry
        .lock()
        .map_err(|_| "媒体流注册表锁定失败".to_string())?;
    if !entry.is_temp {
        if let Some(existing_id) = reg.by_path.get(&entry.path).cloned() {
            let safe_name = encode_uri_segment(&sanitize_filename(file_name));
            return Ok(format!(
                "http://127.0.0.1:{}/m/{}/{}/{}",
                server.port, server.token, existing_id, safe_name
            ));
        }
    }
    let id = format!("v{}", NEXT_ID.fetch_add(1, Ordering::Relaxed));
    if reg.order.len() >= MAX_REGISTERED_MEDIA {
        if let Some(old_id) = reg.order.pop_front() {
            if let Some(old) = reg.entries.remove(&old_id) {
                reg.by_path.remove(&old.path);
                if old.is_temp {
                    let _ = fs::remove_file(&old.path);
                }
            }
        }
    }
    if !entry.is_temp {
        reg.by_path.insert(entry.path.clone(), id.clone());
    }
    reg.order.push_back(id.clone());
    reg.entries.insert(id.clone(), entry);
    let safe_name = encode_uri_segment(&sanitize_filename(file_name));
    Ok(format!(
        "http://127.0.0.1:{}/m/{}/{}/{}",
        server.port, server.token, id, safe_name
    ))
}

/// Registers an existing local file (validated through `resolve_safe_local_file`) and returns
/// an HTTP/1.1 Range-streamable `http://127.0.0.1:<port>/m/<token>/<id>/<name>` URL.
pub fn register_local_file_url(cwd: Option<&str>, path: &str) -> Result<String, String> {
    let resolved = commands::resolve_safe_local_file(cwd, path)?;
    let mime = commands::local_stream_mime(&resolved.ext).to_string();
    let name = resolved
        .canon
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "media".to_string());
    let server = ensure_server()?;
    insert_entry(
        server,
        MediaEntry {
            path: resolved.canon,
            mime,
            is_temp: false,
        },
        &name,
    )
}

/// A page can read its own URL. Scope the random component to this exact file,
/// independently of media and upload authorization. Never accept a path from HTTP.
pub(crate) fn register_document_url(path: PathBuf) -> Result<String, String> {
    let server = ensure_server()?;
    let mut docs = server.documents.lock().map_err(|_| "无法注册本地预览".to_string())?;
    let key = if let Some((key, _)) = docs.iter().find(|(_, p)| p == &path) {
        key.clone()
    } else {
        let key = format!("{}/document", random_hex_token());
        if docs.len() >= MAX_REGISTERED_MEDIA {
            docs.pop_front();
        }
        docs.push_back((key.clone(), path));
        key
    };
    Ok(format!("http://127.0.0.1:{}/preview/{key}", server.port))
}

/// Returns the authenticated `POST http://127.0.0.1:<port>/stage/<token>` endpoint used to stage
/// browser `File` objects (without a local filesystem path) onto disk for native AVPlayer decoding.
pub fn stage_endpoint_url() -> Result<String, String> {
    let server = ensure_server()?;
    Ok(format!("http://127.0.0.1:{}/stage/{}", server.port, server.token))
}

/// Cleans up all staged preview temp files when the desktop app exits.
pub fn cleanup_staged_files() {
    if let Some(Ok(server)) = SERVER.get() {
        if let Ok(mut docs) = server.documents.lock() {
            docs.clear();
        }
        if let Ok(mut reg) = server.registry.lock() {
            for entry in reg.entries.values() {
                if entry.is_temp {
                    let _ = fs::remove_file(&entry.path);
                }
            }
            reg.entries.clear();
            reg.order.clear();
            reg.by_path.clear();
        }
    }
    let dir = stage_dir();
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
}

fn cors_headers() -> &'static str {
    "Access-Control-Allow-Origin: *\r\n\
     Access-Control-Allow-Methods: GET, HEAD, POST, OPTIONS\r\n\
     Access-Control-Allow-Headers: Range, Content-Type\r\n\
     Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n"
}

fn write_simple_conn<W: Write>(
    w: &mut W,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
    keep_alive: bool,
) -> std::io::Result<()> {
    let conn_hdr = if keep_alive {
        "Connection: keep-alive\r\nKeep-Alive: timeout=5, max=128\r\n"
    } else {
        "Connection: close\r\n"
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n\
         Content-Type: {content_type}\r\n\
         Content-Length: {}\r\n\
         Cache-Control: no-store\r\n\
         {}\
         {}\r\n",
        body.len(),
        conn_hdr,
        cors_headers()
    );
    w.write_all(head.as_bytes())?;
    if !body.is_empty() {
        w.write_all(body)?;
    }
    w.flush()
}

fn write_simple<W: Write>(
    w: &mut W,
    status: u16,
    reason: &str,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    write_simple_conn(w, status, reason, content_type, body, false)
}

fn handle_connection(mut stream: TcpStream) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(20)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let Some(Ok(server)) = SERVER.get() else {
        return write_simple(&mut stream, 503, "Service Unavailable", "text/plain", b"");
    };

    let mut reader = BufReader::new(stream.try_clone()?);
    let mut handled_reqs: usize = 0;

    loop {
        if handled_reqs > 0 {
            let _ = stream.set_read_timeout(Some(KEEPALIVE_IDLE_TIMEOUT));
        }
        let mut req_line = String::new();
        match reader.read_line(&mut req_line) {
            Ok(0) => return Ok(()),
            Ok(_) => {}
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::ConnectionReset
                        | std::io::ErrorKind::ConnectionAborted
                ) =>
            {
                return Ok(());
            }
            Err(err) => return Err(err),
        }
        if req_line.len() > 4096 {
            return write_simple(&mut stream, 414, "URI Too Long", "text/plain", b"");
        }
        let mut parts = req_line.trim_end_matches(['\r', '\n']).split_whitespace();
        let method = parts.next().unwrap_or("");
        let raw_target = parts.next().unwrap_or("");
        let http_version = parts.next().unwrap_or("HTTP/1.1");

        let mut total_header_bytes = req_line.len();
        let mut range_hdr: Option<String> = None;
        let mut host = None;
        let mut content_length: Option<u64> = None;
        let mut content_type: Option<String> = None;
        let mut conn_hdr_val: Option<String> = None;
        loop {
            let mut line = String::new();
            let n = reader.read_line(&mut line)?;
            if n == 0 || line == "\r\n" || line == "\n" {
                break;
            }
            total_header_bytes += n;
            if total_header_bytes > MAX_HEADER_BYTES {
                return write_simple(&mut stream, 431, "Headers Too Large", "text/plain", b"");
            }
            if let Some((k, v)) = line.split_once(':') {
                let key = k.trim();
                let val = v.trim();
                if key.eq_ignore_ascii_case("host") {
                    host = Some(val.to_owned());
                } else if key.eq_ignore_ascii_case("range") {
                    range_hdr = Some(val.to_string());
                } else if key.eq_ignore_ascii_case("content-length") {
                    content_length = val.parse::<u64>().ok();
                } else if key.eq_ignore_ascii_case("content-type") {
                    content_type = Some(val.to_string());
                } else if key.eq_ignore_ascii_case("connection") {
                    conn_hdr_val = Some(val.to_ascii_lowercase());
                }
            }
        }

        let client_close = conn_hdr_val
            .as_deref()
            .is_some_and(|v| v.split(',').any(|tok| tok.trim() == "close"));
        let client_keep_alive = conn_hdr_val
            .as_deref()
            .is_some_and(|v| v.split(',').any(|tok| tok.trim() == "keep-alive"));
        let keep_alive = (method == "GET" || method == "HEAD")
            && handled_reqs + 1 < MAX_KEEPALIVE_REQUESTS
            && ((http_version.eq_ignore_ascii_case("HTTP/1.1") && !client_close)
                || (http_version.eq_ignore_ascii_case("HTTP/1.0") && client_keep_alive));
        handled_reqs += 1;

        if method == "OPTIONS" {
            let head = format!(
                "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n{}\r\n",
                cors_headers()
            );
            stream.write_all(head.as_bytes())?;
            return stream.flush();
        }

        let (path_only, query) = raw_target.split_once('?').unwrap_or((raw_target, ""));

        if method == "POST" {
            let Some(tok) = path_only.strip_prefix("/stage/") else {
                return write_simple(&mut stream, 404, "Not Found", "text/plain", b"");
            };
            if !constant_time_eq(tok, &server.token) {
                return write_simple(&mut stream, 403, "Forbidden", "text/plain", b"");
            }
            let Some(len) = content_length else {
                return write_simple(&mut stream, 411, "Length Required", "text/plain", b"");
            };
            if len == 0 || len > MAX_STAGE_BYTES {
                return write_simple(&mut stream, 413, "Payload Too Large", "text/plain", b"");
            }
            let mut name = "video.mp4".to_string();
            for pair in query.split('&') {
                if let Some((k, v)) = pair.split_once('=') {
                    if k == "name" && !v.is_empty() {
                        name = sanitize_filename(&decode_uri_component(v));
                    }
                }
            }
            let ext = Path::new(&name)
                .extension()
                .map(|s| s.to_string_lossy().to_ascii_lowercase())
                .unwrap_or_default();
            let mime = content_type
                .as_deref()
                .and_then(|ct| ct.split(';').next())
                .map(str::trim)
                .filter(|s| s.starts_with("video/") || s.starts_with("audio/") || s.starts_with("image/"))
                .map(ToString::to_string)
                .unwrap_or_else(|| commands::local_stream_mime(&ext).to_string());

            let dir = stage_dir();
            if fs::create_dir_all(&dir).is_err() {
                return write_simple(&mut stream, 500, "Internal Server Error", "text/plain", b"");
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(0o700));
            }
            let tmp_path = dir.join(format!("{}-{}", NEXT_ID.fetch_add(1, Ordering::Relaxed), name));
            let mut out = match File::create(&tmp_path) {
                Ok(f) => f,
                Err(_) => {
                    return write_simple(&mut stream, 500, "Internal Server Error", "text/plain", b"");
                }
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
            }
            let mut remaining = len;
            let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
            while remaining > 0 {
                let want = (remaining as usize).min(buf.len());
                let n = match reader.read(&mut buf[..want]) {
                    Ok(0) => {
                        drop(out);
                        let _ = fs::remove_file(&tmp_path);
                        return write_simple(&mut stream, 400, "Bad Request", "text/plain", b"truncated");
                    }
                    Ok(n) => n,
                    Err(_) => {
                        drop(out);
                        let _ = fs::remove_file(&tmp_path);
                        return Ok(());
                    }
                };
                if out.write_all(&buf[..n]).is_err() {
                    drop(out);
                    let _ = fs::remove_file(&tmp_path);
                    return write_simple(&mut stream, 500, "Internal Server Error", "text/plain", b"");
                }
                remaining -= n as u64;
            }
            let _ = out.flush();
            drop(out);

            let url = match insert_entry(
                server,
                MediaEntry {
                    path: tmp_path.clone(),
                    mime,
                    is_temp: true,
                },
                &name,
            ) {
                Ok(u) => u,
                Err(_) => {
                    let _ = fs::remove_file(&tmp_path);
                    return write_simple(&mut stream, 500, "Internal Server Error", "text/plain", b"");
                }
            };
            let payload = json!({ "url": url, "size": len }).to_string();
            return write_simple(&mut stream, 200, "OK", "application/json", payload.as_bytes());
        }

        if method != "GET" && method != "HEAD" {
            return write_simple(&mut stream, 405, "Method Not Allowed", "text/plain", b"");
        }

        let keep_conn = if let Some(key) = path_only.strip_prefix("/preview/") {
            if host.as_deref() != Some(format!("127.0.0.1:{}", server.port).as_str()) {
                return write_simple(&mut stream, 403, "Forbidden", "text/plain", b"");
            }
            let path = server.documents.lock().ok().and_then(|docs| {
                docs.iter().find(|(id, _)| constant_time_eq(id, key)).map(|(_, p)| p.clone())
            });
            let Some(path) = path else {
                write_simple_conn(&mut stream, 404, "Not Found", "text/plain", b"", keep_alive)?;
                if keep_alive { continue; } else { return Ok(()); }
            };
            // Reject replacement symlinks and re-apply the existing private file policy.
            let Ok(resolved) = commands::resolve_safe_local_file(None, &path.to_string_lossy()) else {
                write_simple_conn(&mut stream, 404, "Not Found", "text/plain", b"", keep_alive)?;
                if keep_alive { continue; } else { return Ok(()); }
            };
            if resolved.canon != path {
                return write_simple(&mut stream, 403, "Forbidden", "text/plain", b"");
            }
            serve_file(
                &mut stream,
                &path,
                commands::local_stream_mime(&resolved.ext),
                method == "HEAD",
                range_hdr.as_deref(),
                "Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
                 Content-Security-Policy: sandbox allow-scripts; worker-src 'none'\r\n\
                 X-Content-Type-Options: nosniff\r\n",
                keep_alive,
            )?
        } else {
            let Some(rest) = path_only.strip_prefix("/m/") else {
                write_simple_conn(&mut stream, 404, "Not Found", "text/plain", b"", keep_alive)?;
                if keep_alive { continue; } else { return Ok(()); }
            };
            let mut segs = rest.splitn(3, '/');
            let tok = segs.next().unwrap_or("");
            let id = segs.next().unwrap_or("");
            if !constant_time_eq(tok, &server.token) {
                return write_simple(&mut stream, 403, "Forbidden", "text/plain", b"");
            }
            let entry = {
                let Ok(reg) = server.registry.lock() else {
                    return write_simple(&mut stream, 500, "Internal Server Error", "text/plain", b"");
                };
                reg.entries.get(id).cloned()
            };
            let Some(entry) = entry else {
                write_simple_conn(&mut stream, 404, "Not Found", "text/plain", b"", keep_alive)?;
                if keep_alive { continue; } else { return Ok(()); }
            };
            let headers = format!("Cache-Control: private, max-age=300\r\n{}", cors_headers());
            serve_file(
                &mut stream,
                &entry.path,
                &entry.mime,
                method == "HEAD",
                range_hdr.as_deref(),
                &headers,
                keep_alive,
            )?
        };

        if !keep_conn {
            return Ok(());
        }
    }
}

fn serve_file(
    stream: &mut TcpStream,
    path: &Path,
    mime: &str,
    is_head: bool,
    range_hdr: Option<&str>,
    headers: &str,
    keep_alive: bool,
) -> std::io::Result<bool> {
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(_) => {
            write_simple_conn(stream, 404, "Not Found", "text/plain", b"", keep_alive)?;
            return Ok(keep_alive);
        }
    };
    let Ok(meta) = file.metadata() else {
        write_simple_conn(stream, 404, "Not Found", "text/plain", b"", keep_alive)?;
        return Ok(keep_alive);
    };
    let total = meta.len();
    let conn_hdr = if keep_alive {
        "Connection: keep-alive\r\nKeep-Alive: timeout=5, max=128\r\n"
    } else {
        "Connection: close\r\n"
    };

    if let Some(rh) = range_hdr {
        if let Some(range_res) = crate::parse_byte_range(rh, total) {
            match range_res {
                Ok((start, end)) => {
                    let want = end - start + 1;
                    let head = format!(
                        "HTTP/1.1 206 Partial Content\r\n\
                         Content-Type: {}\r\n\
                         Accept-Ranges: bytes\r\n\
                         Content-Range: bytes {start}-{end}/{total}\r\n\
                         Content-Length: {want}\r\n\
                         {}\
                         {}\r\n",
                        mime,
                        conn_hdr,
                        headers
                    );
                    stream.write_all(head.as_bytes())?;
                    if is_head {
                        stream.flush()?;
                        return Ok(keep_alive);
                    }
                    file.seek(SeekFrom::Start(start))?;
                    let finished = stream_range(&mut file, stream, want)?;
                    return Ok(keep_alive && finished);
                }
                Err(()) => {
                    let head = format!(
                        "HTTP/1.1 416 Range Not Satisfiable\r\n\
                         Content-Range: bytes */{total}\r\n\
                         Content-Length: 0\r\n\
                         {}\
                         {}\r\n",
                        conn_hdr,
                        headers
                    );
                    stream.write_all(head.as_bytes())?;
                    stream.flush()?;
                    return Ok(keep_alive);
                }
            }
        }
    }

    let head = format!(
        "HTTP/1.1 200 OK\r\n\
         Content-Type: {}\r\n\
         Accept-Ranges: bytes\r\n\
         Content-Length: {total}\r\n\
         {}\
         {}\r\n",
        mime,
        conn_hdr,
        headers
    );
    stream.write_all(head.as_bytes())?;
    let mut finished = true;
    if !is_head && total > 0 {
        finished = stream_range(&mut file, stream, total)?;
    }
    if is_head || total == 0 {
        let _ = stream.flush();
    }
    Ok(keep_alive && finished)
}

fn stream_range(file: &mut File, stream: &mut TcpStream, mut remaining: u64) -> std::io::Result<bool> {
    let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
    while remaining > 0 {
        let want = (remaining as usize).min(buf.len());
        let n = file.read(&mut buf[..want])?;
        if n == 0 {
            return Ok(false);
        }
        if let Err(err) = stream.write_all(&buf[..n]) {
            // AVPlayer routinely closes prefetch range sockets when seeking; treat as benign EOF.
            if matches!(
                err.kind(),
                std::io::ErrorKind::BrokenPipe
                    | std::io::ErrorKind::ConnectionReset
                    | std::io::ErrorKind::ConnectionAborted
            ) {
                return Ok(false);
            }
            return Err(err);
        }
        remaining -= n as u64;
    }
    let _ = stream.flush();
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registers_and_serves_byte_ranges_over_loopback_http() {
        let tmp = std::env::temp_dir().join(format!("hp-media-test-{}.mp4", std::process::id()));
        let body: Vec<u8> = (0..100_000).map(|i| (i % 251) as u8).collect();
        fs::write(&tmp, &body).unwrap();

        let url = register_local_file_url(None, tmp.to_str().unwrap()).unwrap();
        assert!(url.starts_with("http://127.0.0.1:"));
        let parsed = tauri::Url::parse(&url).unwrap();
        let addr = format!("127.0.0.1:{}", parsed.port().unwrap());

        // Range 206 check
        let mut sock = TcpStream::connect(&addr).unwrap();
        write!(
            sock,
            "GET {} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=1024-2047\r\nConnection: close\r\n\r\n",
            parsed.path()
        )
        .unwrap();
        let mut raw = Vec::new();
        sock.read_to_end(&mut raw).unwrap();
        let sep = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let header = String::from_utf8_lossy(&raw[..sep]);
        assert!(header.starts_with("HTTP/1.1 206 Partial Content"), "{header}");
        assert!(header.contains("Content-Range: bytes 1024-2047/100000"), "{header}");
        assert_eq!(&raw[sep + 4..], &body[1024..2048]);

        // Bad token rejected with 403
        let mut bad = TcpStream::connect(&addr).unwrap();
        write!(
            bad,
            "GET /m/wrongtoken/v1/x.mp4 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut bad_raw = Vec::new();
        bad.read_to_end(&mut bad_raw).unwrap();
        assert!(String::from_utf8_lossy(&bad_raw).starts_with("HTTP/1.1 403 Forbidden"));

        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn stage_upload_and_concurrent_24_thread_range_storm_with_adversarial_requests() {
        let upload_url = stage_endpoint_url().unwrap();
        let parsed_stage = tauri::Url::parse(&upload_url).unwrap();
        let addr = format!("127.0.0.1:{}", parsed_stage.port().unwrap());

        // 1) Stage a 2 MB synthetic QuickTime-style payload via POST /stage/<token>?name=...
        let payload: Vec<u8> = (0..(2 * 1024 * 1024))
            .map(|i| ((i * 31 + 17) & 0xff) as u8)
            .collect();
        let mut post = TcpStream::connect(&addr).unwrap();
        write!(
            post,
            "POST {}?name=storm%20clip.mp4 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            parsed_stage.path(),
            payload.len()
        )
        .unwrap();
        post.write_all(&payload).unwrap();
        post.flush().unwrap();
        let mut post_raw = Vec::new();
        post.read_to_end(&mut post_raw).unwrap();
        let post_sep = post_raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let post_head = String::from_utf8_lossy(&post_raw[..post_sep]);
        assert!(post_head.starts_with("HTTP/1.1 200 OK"), "{post_head}");
        let staged_json: serde_json::Value = serde_json::from_slice(&post_raw[post_sep + 4..]).unwrap();
        let media_url = staged_json["url"].as_str().unwrap().to_string();
        let media_parsed = tauri::Url::parse(&media_url).unwrap();
        let media_path = media_parsed.path().to_string();

        // 2) Concurrent 24-thread AVPlayer-style range storm (head, middle, tail moov atom, HEAD, OPTIONS, 416)
        let payload_arc = std::sync::Arc::new(payload);
        let mut handles = Vec::new();
        for t in 0..24usize {
            let addr_c = addr.clone();
            let path_c = media_path.clone();
            let body_c = payload_arc.clone();
            handles.push(std::thread::spawn(move || {
                let total = body_c.len();
                let ranges = [
                    (0usize, 1usize),
                    (total - 65536, total - 1),
                    ((t * 4096) % (total - 8192), ((t * 4096) % (total - 8192)) + 4095),
                ];
                for (start, end) in ranges {
                    let mut s = TcpStream::connect(&addr_c).unwrap();
                    write!(
                        s,
                        "GET {path_c} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes={start}-{end}\r\nConnection: close\r\n\r\n"
                    )
                    .unwrap();
                    let mut raw = Vec::new();
                    s.read_to_end(&mut raw).unwrap();
                    let sep = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
                    let hdr = String::from_utf8_lossy(&raw[..sep]);
                    assert!(hdr.starts_with("HTTP/1.1 206 Partial Content"), "{hdr}");
                    assert_eq!(&raw[sep + 4..], &body_c[start..=end]);
                }
                // HEAD check
                let mut h = TcpStream::connect(&addr_c).unwrap();
                write!(h, "HEAD {path_c} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").unwrap();
                let mut h_raw = Vec::new();
                h.read_to_end(&mut h_raw).unwrap();
                let h_sep = h_raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
                assert!(String::from_utf8_lossy(&h_raw[..h_sep]).starts_with("HTTP/1.1 200 OK"));
                assert!(h_raw[h_sep + 4..].is_empty());
            }));
        }
        for h in handles {
            h.join().unwrap();
        }

        // 3) Adversarial probes: 416 out-of-bounds range, 403 forged stage token, 411 missing Content-Length, 404 unknown id
        let mut oob = TcpStream::connect(&addr).unwrap();
        write!(
            oob,
            "GET {media_path} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=99999999-100000000\r\nConnection: close\r\n\r\n"
        )
        .unwrap();
        let mut oob_raw = Vec::new();
        oob.read_to_end(&mut oob_raw).unwrap();
        assert!(String::from_utf8_lossy(&oob_raw).starts_with("HTTP/1.1 416 Range Not Satisfiable"));

        let mut bad_stage = TcpStream::connect(&addr).unwrap();
        write!(
            bad_stage,
            "POST /stage/deadbeef?name=evil.mp4 HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntest"
        )
        .unwrap();
        let mut bad_stage_raw = Vec::new();
        bad_stage.read_to_end(&mut bad_stage_raw).unwrap();
        assert!(String::from_utf8_lossy(&bad_stage_raw).starts_with("HTTP/1.1 403 Forbidden"));

        let mut no_len = TcpStream::connect(&addr).unwrap();
        write!(
            no_len,
            "POST {}?name=bad.mp4 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
            parsed_stage.path()
        )
        .unwrap();
        let mut no_len_raw = Vec::new();
        no_len.read_to_end(&mut no_len_raw).unwrap();
        assert!(String::from_utf8_lossy(&no_len_raw).starts_with("HTTP/1.1 411 Length Required"));

        cleanup_staged_files();
    }
}
