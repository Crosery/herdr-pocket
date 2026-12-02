//! Authenticated loopback HTTP/1.1 control server & `cef-bridge.json` management.

use crate::engine::{
    self, CookieInput, CreateTabRequest, DevToolsRequest, EngineConfig, EngineState,
    EvalTabRequest, InputEvent, NavigateTabRequest, ResizeTabRequest, ResolvePromptRequest,
    VisibilityRequest, ZoomTabRequest, CEF_VERSION_STR, CHROMIUM_VERSION_STR, ENGINE_VERSION,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_REQ_BYTES: usize = MAX_HEADER_BYTES + MAX_BODY_BYTES;
const MAX_CONCURRENT_CONNECTIONS: usize = 64;

pub fn random_hex_token() -> String {
    let mut seed = Vec::with_capacity(64);
    #[cfg(unix)]
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        let mut buf = [0u8; 32];
        if f.read_exact(&mut buf).is_ok() {
            seed.extend_from_slice(&buf);
        }
    }
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    seed.extend_from_slice(&nanos.to_le_bytes());
    seed.extend_from_slice(&std::process::id().to_le_bytes());
    let digest = Sha256::digest(&seed);
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn pick_free_port() -> Result<u16, String> {
    let listener =
        TcpListener::bind("127.0.0.1:0").map_err(|e| format!("bind ephemeral port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("local_addr: {e}"))?
        .port();
    drop(listener);
    Ok(port)
}

pub fn discover_cdp_ws_url(cdp_port: u16, profile_dir: &Path) -> Option<String> {
    let active_port_file = profile_dir.join("DevToolsActivePort");
    for _ in 0..40 {
        if let Ok(text) = fs::read_to_string(&active_port_file) {
            let mut lines = text.lines();
            let port_line = lines.next().unwrap_or("").trim();
            let path_line = lines.next().unwrap_or("").trim();
            if !port_line.is_empty() && path_line.starts_with('/') {
                return Some(format!("ws://127.0.0.1:{port_line}{path_line}"));
            }
        }
        if let Ok(addr) = format!("127.0.0.1:{cdp_port}").parse() {
            if let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(200)) {
                let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
                let req = format!(
                    "GET /json/version HTTP/1.1\r\nHost: 127.0.0.1:{cdp_port}\r\nConnection: close\r\n\r\n"
                );
                if stream.write_all(req.as_bytes()).is_ok() {
                    let mut raw = Vec::new();
                    let mut buf = [0u8; 2048];
                    loop {
                        match stream.read(&mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                raw.extend_from_slice(&buf[..n]);
                                if raw.len() > 65_536 {
                                    break;
                                }
                            }
                            Err(_) => break,
                        }
                    }
                    let resp = String::from_utf8_lossy(&raw);
                    if let Some((_, body)) = resp.split_once("\r\n\r\n") {
                        if let Ok(v) = serde_json::from_str::<Value>(body.trim()) {
                            if let Some(ws) = v.get("webSocketDebuggerUrl").and_then(|s| s.as_str())
                            {
                                return Some(ws.to_string());
                            }
                        }
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    None
}

pub fn write_bridge_file(config: &EngineConfig, cdp_ws_url: &str) -> Result<(), String> {
    if let Some(parent) = config.bridge_file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("create bridge dir: {e}"))?;
    }
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let payload = json!({
        "version": ENGINE_VERSION,
        "cefVersion": CEF_VERSION_STR,
        "chromiumVersion": CHROMIUM_VERSION_STR,
        "pid": std::process::id(),
        "controlPort": config.control_port,
        "cdpPort": config.cdp_port,
        "cdpWsUrl": cdp_ws_url,
        "token": config.token,
        "profileDir": config.profile_dir.to_string_lossy(),
        "updatedAt": now_ms,
    });
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&payload).unwrap_or_default()
    );
    write_private_file(&config.bridge_file, text.as_bytes())
}

pub fn remove_bridge_file(path: &Path) {
    let _ = fs::remove_file(path);
}

fn write_private_file(path: &Path, data: &[u8]) -> Result<(), String> {
    let tmp = path.with_extension("json.tmp");
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("open bridge tmp: {e}"))?;
        f.write_all(data)
            .map_err(|e| format!("write bridge: {e}"))?;
        f.sync_all().map_err(|e| format!("sync bridge: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(&tmp, data).map_err(|e| format!("write bridge: {e}"))?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("rename bridge: {e}"))
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

struct ConnectionLimiter {
    active: AtomicUsize,
    max: usize,
}

struct ConnectionPermit {
    limiter: Arc<ConnectionLimiter>,
}

impl Drop for ConnectionPermit {
    fn drop(&mut self) {
        self.limiter.active.fetch_sub(1, Ordering::AcqRel);
    }
}

impl ConnectionLimiter {
    fn with_limit(max: usize) -> Arc<Self> {
        Arc::new(Self {
            active: AtomicUsize::new(0),
            max,
        })
    }

    fn try_acquire_permit(self: &Arc<Self>) -> Option<ConnectionPermit> {
        self.active
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
                (cur < self.max).then_some(cur + 1)
            })
            .ok()
            .map(|_| ConnectionPermit {
                limiter: Arc::clone(self),
            })
    }

    #[cfg(test)]
    fn active_count(&self) -> usize {
        self.active.load(Ordering::Acquire)
    }
}

fn parse_content_length_header(head: &str) -> Result<usize, (u16, &'static str, &'static str)> {
    let mut parsed: Option<usize> = None;
    for line in head.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                let raw = v.trim();
                if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
                    return Err((400, "Bad Request", "invalid content-length"));
                }
                let val = raw
                    .parse::<usize>()
                    .map_err(|_| (413, "Payload Too Large", "request body too large"))?;
                if let Some(prev) = parsed {
                    if prev != val {
                        return Err((400, "Bad Request", "conflicting content-length"));
                    }
                }
                parsed = Some(val);
            }
        }
    }
    Ok(parsed.unwrap_or(0))
}

fn validate_content_length(
    header_end: usize,
    content_len: usize,
) -> Result<usize, (u16, &'static str, &'static str)> {
    if content_len > MAX_BODY_BYTES {
        return Err((413, "Payload Too Large", "request body too large"));
    }
    let total_len = header_end
        .checked_add(content_len)
        .ok_or((413, "Payload Too Large", "content-length overflow"))?;
    if total_len > MAX_REQ_BYTES {
        return Err((413, "Payload Too Large", "request too large"));
    }
    Ok(total_len)
}

fn read_http_request(
    stream: &mut TcpStream,
) -> Result<Option<(Vec<u8>, usize, usize)>, (u16, &'static str, &'static str)> {
    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut expected_total: Option<usize> = None;

    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        let he = pos + 4;
                        if he > MAX_HEADER_BYTES {
                            return Err((413, "Payload Too Large", "request headers too large"));
                        }
                        let head = String::from_utf8_lossy(&buf[..pos]);
                        let content_len = parse_content_length_header(&head)?;
                        let total_len = validate_content_length(he, content_len)?;
                        header_end = Some(he);
                        expected_total = Some(total_len);
                    } else if buf.len() > MAX_HEADER_BYTES {
                        return Err((413, "Payload Too Large", "request headers too large"));
                    }
                }
                if let Some(total_len) = expected_total {
                    if buf.len() >= total_len {
                        break;
                    }
                }
                if buf.len() > MAX_REQ_BYTES {
                    return Err((413, "Payload Too Large", "request too large"));
                }
            }
            Err(_) => return Ok(None),
        }
    }

    match (header_end, expected_total) {
        (Some(he), Some(total_len)) => Ok(Some((buf, he, total_len))),
        _ => Ok(None),
    }
}

pub fn start_server(listener: TcpListener, state: Arc<EngineState>) {
    let limiter = ConnectionLimiter::with_limit(MAX_CONCURRENT_CONNECTIONS);
    std::thread::spawn(move || {
        for incoming in listener.incoming() {
            let Ok(mut stream) = incoming else { continue };
            let Some(permit) = limiter.try_acquire_permit() else {
                let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                send_json(
                    &mut stream,
                    503,
                    "Service Unavailable",
                    json!({ "error": "too many concurrent connections" }),
                );
                continue;
            };
            let st = state.clone();
            let _ = std::thread::Builder::new()
                .name("cef-ipc-conn".into())
                .spawn(move || {
                    let _permit = permit;
                    handle_connection(stream, &st);
                });
        }
    });
}

fn handle_connection(mut stream: TcpStream, state: &EngineState) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));

    let (buf, he, total_len) = match read_http_request(&mut stream) {
        Ok(Some(req)) => req,
        Ok(None) => return,
        Err((code, reason, msg)) => {
            send_json(&mut stream, code, reason, json!({ "error": msg }));
            return;
        }
    };

    let head = String::from_utf8_lossy(&buf[..he - 4]);
    let mut lines = head.lines();
    let Some(req_line) = lines.next() else { return };
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let raw_target = parts.next().unwrap_or("/");
    let path = raw_target.split('?').next().unwrap_or(raw_target);

    let mut auth = "";
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("authorization") {
                auth = v.trim();
            }
        }
    }
    let bearer = auth
        .strip_prefix("Bearer ")
        .or_else(|| auth.strip_prefix("bearer "))
        .unwrap_or("");
    if !constant_time_eq(bearer.trim(), &state.config.token) {
        send_json(
            &mut stream,
            401,
            "Unauthorized",
            json!({ "error": "invalid token" }),
        );
        return;
    }

    let body = &buf[he..buf.len().min(total_len)];

    match (method, path) {
        ("GET", "/v1/health") => {
            send_json(&mut stream, 200, "OK", json!(state.health()));
        }
        ("GET", "/v1/tabs") => {
            send_json(&mut stream, 200, "OK", json!({ "tabs": state.list_tabs() }));
        }
        ("POST", "/v1/tabs/create") => {
            let req: CreateTabRequest = if body.is_empty() {
                CreateTabRequest {
                    tab_id: None,
                    space_id: None,
                    url: None,
                    width: None,
                    height: None,
                    dpr: None,
                    windowed: None,
                    ephemeral: None,
                }
            } else {
                match serde_json::from_slice(body) {
                    Ok(r) => r,
                    Err(e) => {
                        send_json(
                            &mut stream,
                            400,
                            "Bad Request",
                            json!({ "error": format!("invalid json: {e}") }),
                        );
                        return;
                    }
                }
            };
            match engine::create_tab(req) {
                Ok(tab) => send_json(&mut stream, 200, "OK", json!({ "ok": true, "tab": tab })),
                Err(e) => send_json(&mut stream, 400, "Bad Request", json!({ "error": e })),
            }
        }
        ("POST", "/v1/cookies/import") => {
            #[derive(serde::Deserialize)]
            struct Req {
                cookies: Vec<CookieInput>,
                #[serde(default, alias = "spaceId")]
                space_id: Option<String>,
            }
            let req: Req = match serde_json::from_slice(body) {
                Ok(r) => r,
                Err(_) => {
                    send_json(
                        &mut stream,
                        400,
                        "Bad Request",
                        json!({ "error": "invalid cookie import payload" }),
                    );
                    return;
                }
            };
            match engine::import_cookies(req.cookies, req.space_id) {
                Ok((imported, rejected)) => send_json(
                    &mut stream,
                    200,
                    "OK",
                    json!({ "ok": true, "imported": imported, "rejected": rejected }),
                ),
                Err(e) => send_json(&mut stream, 400, "Bad Request", json!({ "error": e })),
            }
        }
        ("POST", "/v1/shutdown") => {
            send_json(&mut stream, 200, "OK", json!({ "ok": true }));
            engine::request_graceful_shutdown();
        }
        _ => {
            if let Some(rest) = path.strip_prefix("/v1/tabs/") {
                if let Some((tab_id, action)) = rest.split_once('/') {
                    match (method, action) {
                        ("POST", "navigate") => {
                            let req: NavigateTabRequest = match serde_json::from_slice(body) {
                                Ok(r) => r,
                                Err(e) => {
                                    send_json(
                                        &mut stream,
                                        400,
                                        "Bad Request",
                                        json!({ "error": format!("invalid json: {e}") }),
                                    );
                                    return;
                                }
                            };
                            match engine::navigate_tab(tab_id, req) {
                                Ok(tab) => send_json(
                                    &mut stream,
                                    200,
                                    "OK",
                                    json!({ "ok": true, "tab": tab }),
                                ),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "error": e }),
                                ),
                            }
                            return;
                        }
                        ("POST", "resize") => {
                            let req: ResizeTabRequest = match serde_json::from_slice(body) {
                                Ok(r) => r,
                                Err(e) => {
                                    send_json(
                                        &mut stream,
                                        400,
                                        "Bad Request",
                                        json!({ "error": format!("invalid json: {e}") }),
                                    );
                                    return;
                                }
                            };
                            match engine::resize_tab(tab_id, req) {
                                Ok(tab) => send_json(
                                    &mut stream,
                                    200,
                                    "OK",
                                    json!({ "ok": true, "tab": tab }),
                                ),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "error": e }),
                                ),
                            }
                            return;
                        }
                        ("POST", "input") => {
                            let ev: InputEvent = match serde_json::from_slice(body) {
                                Ok(r) => r,
                                Err(e) => {
                                    send_json(
                                        &mut stream,
                                        400,
                                        "Bad Request",
                                        json!({ "error": format!("invalid json: {e}") }),
                                    );
                                    return;
                                }
                            };
                            match engine::send_input(tab_id, ev) {
                                Ok(()) => send_json(&mut stream, 200, "OK", json!({ "ok": true })),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "error": e }),
                                ),
                            }
                            return;
                        }
                        ("POST", "visibility") => {
                            let req: VisibilityRequest = match serde_json::from_slice(body) {
                                Ok(r) => r,
                                Err(e) => {
                                    send_json(
                                        &mut stream,
                                        400,
                                        "Bad Request",
                                        json!({ "error": format!("invalid json: {e}") }),
                                    );
                                    return;
                                }
                            };
                            match engine::set_tab_visibility(tab_id, req.hidden) {
                                Ok(()) => send_json(&mut stream, 200, "OK", json!({ "ok": true })),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "error": e }),
                                ),
                            }
                            return;
                        }
                        ("POST", "popout") => {
                            match engine::popout_tab(tab_id) {
                                Ok(tab) => send_json(
                                    &mut stream,
                                    200,
                                    "OK",
                                    json!({ "ok": true, "tab": tab }),
                                ),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "error": e }),
                                ),
                            }
                            return;
                        }
                        ("POST", "close") => {
                            match engine::close_tab(tab_id) {
                                Ok(()) => send_json(&mut stream, 200, "OK", json!({ "ok": true })),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "error": e }),
                                ),
                            }
                            return;
                        }
                        ("GET", "ui") => {
                            let claim = raw_target
                                .split_once('?')
                                .map(|(_, q)| q.split('&').any(|kv| kv == "claim=1"))
                                .unwrap_or(false);
                            match state.ui_state(tab_id, claim) {
                                Ok(v) => send_json(&mut stream, 200, "OK", v),
                                Err(e) => {
                                    send_json(&mut stream, 404, "Not Found", json!({ "error": e }))
                                }
                            }
                            return;
                        }
                        ("POST", "ui/resolve") => {
                            let req: ResolvePromptRequest = match serde_json::from_slice(body) {
                                Ok(r) => r,
                                Err(e) => {
                                    send_json(
                                        &mut stream,
                                        400,
                                        "Bad Request",
                                        json!({ "error": format!("invalid json: {e}") }),
                                    );
                                    return;
                                }
                            };
                            match engine::resolve_prompt(tab_id, req) {
                                Ok(()) => send_json(&mut stream, 200, "OK", json!({ "ok": true })),
                                Err(e) => {
                                    send_json(&mut stream, 409, "Conflict", json!({ "error": e }))
                                }
                            }
                            return;
                        }
                        ("POST", "devtools") => {
                            let req: DevToolsRequest = if body.is_empty() {
                                DevToolsRequest { x: None, y: None }
                            } else {
                                match serde_json::from_slice(body) {
                                    Ok(r) => r,
                                    Err(e) => {
                                        send_json(
                                            &mut stream,
                                            400,
                                            "Bad Request",
                                            json!({ "error": format!("invalid json: {e}") }),
                                        );
                                        return;
                                    }
                                }
                            };
                            match engine::show_devtools(tab_id, req) {
                                Ok(()) => send_json(&mut stream, 200, "OK", json!({ "ok": true })),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "error": e }),
                                ),
                            }
                            return;
                        }
                        ("POST", "eval") => {
                            let req: EvalTabRequest = match serde_json::from_slice(body) {
                                Ok(r) => r,
                                Err(e) => {
                                    send_json(
                                        &mut stream,
                                        400,
                                        "Bad Request",
                                        json!({ "ok": false, "error": format!("invalid json: {e}") }),
                                    );
                                    return;
                                }
                            };
                            match engine::eval_tab(tab_id, req) {
                                Ok(result) => send_json(
                                    &mut stream,
                                    200,
                                    "OK",
                                    json!({ "ok": true, "result": result }),
                                ),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "ok": false, "error": e }),
                                ),
                            }
                            return;
                        }
                        ("POST", "zoom") => {
                            let req: ZoomTabRequest = match serde_json::from_slice(body) {
                                Ok(r) => r,
                                Err(e) => {
                                    send_json(
                                        &mut stream,
                                        400,
                                        "Bad Request",
                                        json!({ "ok": false, "error": format!("invalid json: {e}") }),
                                    );
                                    return;
                                }
                            };
                            match engine::set_tab_zoom(tab_id, req.factor) {
                                Ok(level) => send_json(
                                    &mut stream,
                                    200,
                                    "OK",
                                    json!({ "ok": true, "level": level }),
                                ),
                                Err(e) => send_json(
                                    &mut stream,
                                    400,
                                    "Bad Request",
                                    json!({ "ok": false, "error": e }),
                                ),
                            }
                            return;
                        }
                        ("GET", "frame.png") => {
                            match state.encode_tab_png(tab_id) {
                                Ok(png) => send_bytes(&mut stream, 200, "OK", "image/png", &png),
                                Err(e) => {
                                    send_json(&mut stream, 404, "Not Found", json!({ "error": e }))
                                }
                            }
                            return;
                        }
                        _ => {}
                    }
                }
            }
            send_json(
                &mut stream,
                404,
                "Not Found",
                json!({ "error": "not found" }),
            );
        }
    }
}

fn send_json(stream: &mut TcpStream, code: u16, reason: &str, body: Value) {
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    send_bytes(
        stream,
        code,
        reason,
        "application/json; charset=utf-8",
        &bytes,
    );
}

fn send_bytes(stream: &mut TcpStream, code: u16, reason: &str, content_type: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {code} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
    let _ = stream.shutdown(Shutdown::Both);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_length_validation_rejects_overflow_and_oversized_bodies() {
        // Overflowing header_end + usize::MAX must never panic or wrap; rejects with 413.
        assert_eq!(
            validate_content_length(128, usize::MAX).unwrap_err().0,
            413
        );
        // Body exceeding MAX_BODY_BYTES rejects with 413.
        assert_eq!(
            validate_content_length(64, MAX_BODY_BYTES + 1).unwrap_err().0,
            413
        );
        // Total exceeding MAX_REQ_BYTES rejects with 413.
        assert_eq!(
            validate_content_length(MAX_HEADER_BYTES + 1, MAX_BODY_BYTES)
                .unwrap_err()
                .0,
            413
        );
        // Valid Content-Length succeeds with exact total length.
        assert_eq!(validate_content_length(120, 42).unwrap(), 162);

        // Header parser rejects malformed, negative, conflicting, and overflowing values.
        assert_eq!(
            parse_content_length_header("POST /v1/tabs/create HTTP/1.1\r\nContent-Length: abc")
                .unwrap_err()
                .0,
            400
        );
        assert_eq!(
            parse_content_length_header("POST /v1/tabs/create HTTP/1.1\r\nContent-Length: -5")
                .unwrap_err()
                .0,
            400
        );
        assert_eq!(
            parse_content_length_header(
                "POST /v1/tabs/create HTTP/1.1\r\nContent-Length: 10\r\nContent-Length: 20"
            )
            .unwrap_err()
            .0,
            400
        );
        assert_eq!(
            parse_content_length_header(
                "POST /v1/tabs/create HTTP/1.1\r\nContent-Length: 999999999999999999999999999999"
            )
            .unwrap_err()
            .0,
            413
        );
        assert_eq!(
            parse_content_length_header("POST /v1/tabs/create HTTP/1.1\r\nContent-Length: 128")
                .unwrap(),
            128
        );
    }

    #[test]
    fn read_http_request_over_loopback_rejects_usize_max_content_length_with_413() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();

        let client_handle = std::thread::spawn(move || {
            let mut client = TcpStream::connect(addr).unwrap();
            let req = format!(
                "POST /v1/tabs/create HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: {}\r\n\r\n",
                usize::MAX
            );
            client.write_all(req.as_bytes()).unwrap();
            let _ = client.flush();
        });

        let (mut server_stream, _) = listener.accept().unwrap();
        let err = read_http_request(&mut server_stream).unwrap_err();
        assert_eq!(err.0, 413);
        client_handle.join().unwrap();
    }

    #[test]
    fn connection_limiter_enforces_max_concurrent_connections_and_releases_permits() {
        let limiter = ConnectionLimiter::with_limit(3);
        assert_eq!(limiter.active_count(), 0);

        let p1 = limiter.try_acquire_permit().expect("permit 1");
        let p2 = limiter.try_acquire_permit().expect("permit 2");
        let p3 = limiter.try_acquire_permit().expect("permit 3");
        assert_eq!(limiter.active_count(), 3);
        assert!(
            limiter.try_acquire_permit().is_none(),
            "connections past MAX_CONCURRENT_CONNECTIONS must be rejected with 503"
        );

        drop(p2);
        assert_eq!(limiter.active_count(), 2);
        let p4 = limiter
            .try_acquire_permit()
            .expect("slot freed after drop");
        assert_eq!(limiter.active_count(), 3);
        assert!(limiter.try_acquire_permit().is_none());

        drop(p1);
        drop(p3);
        drop(p4);
        assert_eq!(limiter.active_count(), 0);
        assert!(MAX_CONCURRENT_CONNECTIONS > 0);
    }
}
