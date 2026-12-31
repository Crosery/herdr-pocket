use flate2::write::GzEncoder;
use flate2::Compression;
use herdr_pocket_desktop_lib::local_session_events::{
    cache_stats, fetch_local_session_events_page, is_page_cached, is_visible_turn_event,
    percent_encode_path_segment, validate_loopback_base_url, LocalSessionEventsPageRequest,
    LRU_MAX_BYTES, LRU_MAX_ENTRIES, SOURCE_FALLBACK, SOURCE_LRU_CACHE, SOURCE_PREFETCH_HIT,
    SOURCE_UNIFLO_HTTP,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

struct RecordedRequest {
    path: String,
    query: HashMap<String, String>,
}

struct MockReply {
    status: u16,
    body: Vec<u8>,
    chunked: bool,
    gzip: bool,
    delay: Duration,
    location: Option<String>,
}

impl MockReply {
    fn json(value: Value) -> Self {
        Self {
            status: 200,
            body: serde_json::to_vec(&value).unwrap(),
            chunked: false,
            gzip: false,
            delay: Duration::ZERO,
            location: None,
        }
    }
}

struct MockUnifloServer {
    base_url: String,
    shutdown: Arc<AtomicBool>,
    hit_count: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
}

impl MockUnifloServer {
    fn start<F>(handler: F) -> Self
    where
        F: Fn(&RecordedRequest) -> MockReply + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback port");
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();

        let shutdown = Arc::new(AtomicBool::new(false));
        let hit_count = Arc::new(AtomicUsize::new(0));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let handler = Arc::new(handler);

        let sd = Arc::clone(&shutdown);
        let hc = Arc::clone(&hit_count);
        let reqs = Arc::clone(&requests);
        thread::spawn(move || {
            while !sd.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let sd_c = Arc::clone(&sd);
                        let hc_c = Arc::clone(&hc);
                        let reqs_c = Arc::clone(&reqs);
                        let h_c = Arc::clone(&handler);
                        thread::spawn(move || {
                            handle_connection(stream, sd_c, hc_c, reqs_c, h_c);
                        });
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            base_url: format!("http://127.0.0.1:{}", addr.port()),
            shutdown,
            hit_count,
            requests,
        }
    }

    fn hits(&self) -> usize {
        self.hit_count.load(Ordering::SeqCst)
    }

    fn hits_with_before(&self, cursor: &str) -> usize {
        self.requests
            .lock()
            .unwrap()
            .iter()
            .filter(|r| r.query.get("before").map(String::as_str) == Some(cursor))
            .count()
    }

    async fn wait_for_hits_async(&self, target: usize, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        while self.hits() < target {
            if Instant::now() >= deadline {
                return false;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        true
    }
}

impl Drop for MockUnifloServer {
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
    }
}

fn handle_connection<F>(
    stream: TcpStream,
    shutdown: Arc<AtomicBool>,
    hit_count: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<RecordedRequest>>>,
    handler: Arc<F>,
) where
    F: Fn(&RecordedRequest) -> MockReply + Send + Sync + 'static,
{
    let _ = stream.set_nonblocking(false);
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(3)));
    let Ok(mut writer) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(stream);

    loop {
        if shutdown.load(Ordering::Relaxed) {
            break;
        }
        let mut req_line = String::new();
        match reader.read_line(&mut req_line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = req_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut keep_alive = true;
        loop {
            let mut hdr = String::new();
            match reader.read_line(&mut hdr) {
                Ok(0) | Err(_) => return,
                Ok(_) => {
                    let h = hdr.trim();
                    if h.is_empty() {
                        break;
                    }
                    if let Some((k, v)) = h.split_once(':') {
                        if k.trim().eq_ignore_ascii_case("connection")
                            && v.trim().eq_ignore_ascii_case("close")
                        {
                            keep_alive = false;
                        }
                    }
                }
            }
        }

        let raw_target = trimmed.split_whitespace().nth(1).unwrap_or("/").to_string();
        let (path, query_str) = match raw_target.split_once('?') {
            Some((p, q)) => (p.to_string(), q),
            None => (raw_target.clone(), ""),
        };
        let mut query = HashMap::new();
        if !query_str.is_empty() {
            if let Ok(parsed) = url::Url::parse(&format!("http://127.0.0.1/?{query_str}")) {
                for (k, v) in parsed.query_pairs() {
                    query.insert(k.into_owned(), v.into_owned());
                }
            }
        }
        let rec = RecordedRequest { path, query };
        let reply = handler(&rec);
        requests.lock().unwrap().push(rec);
        hit_count.fetch_add(1, Ordering::SeqCst);

        if !reply.delay.is_zero() {
            thread::sleep(reply.delay);
        }

        let payload = if reply.gzip {
            let mut enc = GzEncoder::new(Vec::new(), Compression::default());
            enc.write_all(&reply.body).unwrap();
            enc.finish().unwrap()
        } else {
            reply.body
        };

        let reason = match reply.status {
            200 => "OK",
            302 => "Found",
            404 => "Not Found",
            500 => "Internal Server Error",
            _ => "Error",
        };
        let mut head = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: application/json\r\nConnection: {}\r\n",
            reply.status,
            reason,
            if keep_alive { "keep-alive" } else { "close" }
        );
        if let Some(ref loc) = reply.location {
            head.push_str(&format!("Location: {loc}\r\n"));
        }
        if reply.gzip {
            head.push_str("Content-Encoding: gzip\r\n");
        }
        if reply.chunked {
            head.push_str("Transfer-Encoding: chunked\r\n\r\n");
        } else {
            head.push_str(&format!("Content-Length: {}\r\n\r\n", payload.len()));
        }

        let write_ok = if reply.chunked {
            let mut ok = writer.write_all(head.as_bytes()).is_ok();
            if ok {
                for chunk in payload.chunks(64) {
                    let prefix = format!("{:x}\r\n", chunk.len());
                    if writer.write_all(prefix.as_bytes()).is_err()
                        || writer.write_all(chunk).is_err()
                        || writer.write_all(b"\r\n").is_err()
                    {
                        ok = false;
                        break;
                    }
                }
            }
            if ok {
                ok = writer.write_all(b"0\r\n\r\n").is_ok();
            }
            ok
        } else {
            writer.write_all(head.as_bytes()).is_ok() && writer.write_all(&payload).is_ok()
        };
        let _ = writer.flush();

        if !write_ok || !keep_alive {
            break;
        }
    }
}

fn make_event(session: &str, idx: usize, pos: usize, kind: &str, text: Option<&str>) -> Value {
    let mut obj = json!({
        "id": format!("ev-{idx}"),
        "session": session,
        "ts": 1_700_000_000_000u64 + idx as u64,
        "pos": pos,
        "kind": kind,
    });
    if let Some(t) = text {
        obj["text"] = json!(t);
    }
    obj
}

#[tokio::test]
async fn loopback_url_validation_allows_loopback_and_rejects_ssrf_targets() {
    assert_eq!(
        validate_loopback_base_url(Some("http://127.0.0.1:7311")).unwrap(),
        "http://127.0.0.1:7311"
    );
    assert_eq!(
        validate_loopback_base_url(Some("http://127.0.0.1:18080/")).unwrap(),
        "http://127.0.0.1:18080"
    );
    assert_eq!(
        validate_loopback_base_url(Some("http://localhost:7311")).unwrap(),
        "http://localhost:7311"
    );
    assert_eq!(
        validate_loopback_base_url(Some("http://[::1]:7311/")).unwrap(),
        "http://[::1]:7311"
    );

    for bad in [
        "http://example.com",
        "https://example.com:7311",
        "https://127.0.0.1:7311",
        "http://198.51.100.1:7311",
        "http://169.254.169.254/latest/meta-data",
        "http://0.0.0.0:7311",
        "http://localhost.evil.com:7311",
        "http://user:pass@127.0.0.1:7311",
        "http://127.0.0.1:7311/v1/other",
        "http://127.0.0.1:7311?x=1",
        "file:///etc/passwd",
        "not-a-url",
    ] {
        assert!(
            validate_loopback_base_url(Some(bad)).is_err(),
            "expected SSRF target to be rejected: {bad}"
        );
        let resp = fetch_local_session_events_page(LocalSessionEventsPageRequest {
            session_key: "antigravity:ssrf-check".to_string(),
            uniflo_base_url: Some(bad.to_string()),
            ..Default::default()
        })
        .await;
        assert!(!resp.ok, "bad URL must not succeed: {bad}");
        assert_eq!(resp.source, SOURCE_FALLBACK);
        assert!(resp.error.is_some());
        assert!(resp.events.is_empty());
    }
}

#[tokio::test]
async fn immutable_history_lru_cache_hit_and_tail_slicing_at_pos_boundary() {
    let session = "antigravity:lru-slice-test";
    let server = MockUnifloServer::start(move |_req| {
        // 300 events with numeric `pos` (like real Uniflo), including a 4-event shared-pos step
        // straddling the 120-event tail cut (indices 178..=181 all share pos=1780).
        let events: Vec<Value> = (0..300)
            .map(|i| {
                let pos = if (178..=181).contains(&i) { 1780 } else { i * 10 };
                make_event(session, i, pos, "assistant_message", Some(&format!("msg-{i}")))
            })
            .collect();
        MockReply::json(json!({
            "session": session,
            "events": events,
            "next_before": null
        }))
    });

    let first = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(300),
        before: Some("5000".to_string()),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(first.ok, "first page failed: {:?}", first.error);
    assert_eq!(first.source, SOURCE_UNIFLO_HTTP);
    assert_eq!(first.events.len(), 300);
    assert!(!first.has_more);
    // Numeric Uniflo `pos` must be normalized to string for ConvEvent compatibility.
    assert_eq!(first.events[0]["pos"], json!("0"));
    assert_eq!(server.hits(), 1);

    // Request 120 from cached 300: must hit LRU, keep shared-pos step intact (cut advances to idx 182),
    // and make zero upstream calls.
    let slice_120 = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(120),
        before: Some("5000".to_string()),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(slice_120.ok);
    assert_eq!(slice_120.source, SOURCE_LRU_CACHE);
    assert_eq!(slice_120.events.len(), 118); // indices 182..300 so pos=1780 is never split!
    assert!(slice_120.has_more);
    assert_eq!(slice_120.next_before.as_deref(), Some("1820"));
    assert_eq!(slice_120.events[0]["pos"], json!("1820"));
    assert_eq!(server.hits(), 1);

    // Request 60 from cached 300: clean cut at index 240, zero upstream calls.
    let slice_60 = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(60),
        before: Some("5000".to_string()),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(slice_60.ok);
    assert_eq!(slice_60.source, SOURCE_LRU_CACHE);
    assert_eq!(slice_60.events.len(), 60);
    assert!(slice_60.has_more);
    assert_eq!(slice_60.next_before.as_deref(), Some("2400"));
    assert_eq!(slice_60.events[0]["id"], json!("ev-240"));
    assert_eq!(server.hits(), 1);
}

#[tokio::test]
async fn concurrent_single_flight_deduplicates_five_requests_to_one_upstream() {
    let session = "antigravity:single-flight";
    let server = MockUnifloServer::start(move |_req| {
        let events: Vec<Value> = (0..200)
            .map(|i| make_event(session, i, 1000 + i, "tool_call", None))
            .collect();
        let mut reply = MockReply::json(json!({
            "session": session,
            "events": events,
            "next_before": null
        }));
        reply.delay = Duration::from_millis(80);
        reply
    });

    let mut handles = Vec::new();
    for _ in 0..5 {
        let base = server.base_url.clone();
        handles.push(tokio::spawn(async move {
            fetch_local_session_events_page(LocalSessionEventsPageRequest {
                session_key: session.to_string(),
                limit: Some(200),
                before: Some("9999".to_string()),
                uniflo_base_url: Some(base),
                ..Default::default()
            })
            .await
        }));
    }

    for h in handles {
        let res = h.await.unwrap();
        assert!(res.ok);
        assert_eq!(res.events.len(), 200);
        assert_eq!(res.events[0]["pos"], json!("1000"));
    }
    assert_eq!(
        server.hits(),
        1,
        "5 concurrent requests for identical (session_key, before) must coalesce into 1 upstream call"
    );
}

#[tokio::test]
async fn min_visible_turns_aggregates_noisy_pages_in_one_ipc_and_respects_caps() {
    let session = "antigravity:noisy-session";
    let server = MockUnifloServer::start(move |req| {
        let before = req.query.get("before").map(String::as_str);
        // 3 pages of 100 raw events each; 98% noise (tool_call/tool_result/usage/synthetic)
        // and only 2 real visible user/assistant turns per page => 6 total across 3 pages.
        let (start_idx, next_before): (usize, Option<usize>) = match before {
            None => (200, Some(200)),
            Some("200") => (100, Some(100)),
            Some("100") => (0, None),
            _ => (0, None),
        };
        let events: Vec<Value> = (start_idx..start_idx + 100)
            .map(|i| {
                if i == start_idx + 10 {
                    make_event(session, i, i, "user_message", Some(&format!("user-{i}")))
                } else if i == start_idx + 50 {
                    make_event(session, i, i, "assistant_message", Some(&format!("reply-{i}")))
                } else if i == start_idx + 20 {
                    let mut syn = make_event(session, i, i, "user_message", Some("injected"));
                    syn["synthetic"] = json!(true);
                    syn
                } else {
                    make_event(session, i, i, "tool_call", None)
                }
            })
            .collect();
        MockReply::json(json!({
            "session": session,
            "events": events,
            "next_before": next_before
        }))
    });

    let res = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(100),
        min_visible_turns: Some(6),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;

    assert!(res.ok);
    assert_eq!(res.source, SOURCE_UNIFLO_HTTP);
    assert_eq!(res.events.len(), 300);
    assert!(!res.has_more);
    assert_eq!(res.next_before, None);
    let visible = res
        .events
        .iter()
        .filter(|ev| is_visible_turn_event(ev))
        .count();
    assert_eq!(visible, 6);
    // Strict chronological oldest-to-newest ordering across aggregated pages.
    assert_eq!(res.events.first().unwrap()["pos"], json!("0"));
    assert_eq!(res.events.last().unwrap()["pos"], json!("299"));
    assert_eq!(server.hits(), 3);

    // `after` must NOT trigger backward min_visible_turns aggregation.
    let after_hits_before = server.hits();
    let after_res = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(100),
        after: Some("100".to_string()),
        min_visible_turns: Some(6),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(after_res.ok);
    assert_eq!(server.hits() - after_hits_before, 1);
}

#[tokio::test]
async fn background_prefetch_serves_next_page_under_5ms_without_upstream_call() {
    let session = "antigravity:prefetch-hit";
    let server = MockUnifloServer::start(move |req| {
        let before = req.query.get("before").map(String::as_str);
        let (start, nb): (usize, Option<usize>) = match before {
            None => (150, Some(150)),
            Some("150") => (100, Some(100)),
            Some("100") => (50, None),
            _ => (0, None),
        };
        let events: Vec<Value> = (start..start + 50)
            .map(|i| make_event(session, i, i, "assistant_message", Some(&format!("p-{i}"))))
            .collect();
        MockReply::json(json!({
            "session": session,
            "events": events,
            "next_before": nb
        }))
    });

    // Page 1 returns immediately and triggers background prefetch for before="150".
    let page1 = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(50),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(page1.ok);
    assert_eq!(page1.source, SOURCE_UNIFLO_HTTP);
    assert!(page1.has_more);
    assert_eq!(page1.next_before.as_deref(), Some("150"));

    // Wait asynchronously (never blocking the Tokio executor) until the background prefetch
    // of before="150" hits the mock server and settles into the LRU cache.
    assert!(
        server.wait_for_hits_async(2, Duration::from_secs(2)).await,
        "background prefetch should fetch before=150 promptly"
    );
    let settle_deadline = Instant::now() + Duration::from_secs(2);
    while !is_page_cached(&server.base_url, session, "150") {
        assert!(
            Instant::now() < settle_deadline,
            "prefetched page before=150 did not land in LRU cache"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let page2 = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(50),
        before: Some("150".to_string()),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(page2.ok);
    assert_eq!(page2.source, SOURCE_PREFETCH_HIT);
    assert!(
        page2.elapsed_ms < 5,
        "prefetched page 2 must return in < 5ms, got {}ms",
        page2.elapsed_ms
    );
    assert_eq!(page2.events.len(), 50);
    assert_eq!(page2.events[0]["pos"], json!("100"));
    assert_eq!(page2.next_before.as_deref(), Some("100"));
    assert_eq!(
        server.hits_with_before("150"),
        1,
        "foreground read of prefetched page 2 must NOT trigger a second upstream HTTP call"
    );

    // Repeat read of page 2 reports rust_lru_cache and still makes zero upstream calls.
    let page2_again = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(50),
        before: Some("150".to_string()),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(page2_again.ok);
    assert_eq!(page2_again.source, SOURCE_LRU_CACHE);
    assert!(page2_again.elapsed_ms < 5);
    assert_eq!(server.hits_with_before("150"), 1);
}

#[tokio::test]
async fn upstream_timeout_connection_refused_and_http_errors_cleanly_fallback() {
    // 1) Upstream timeout
    let slow_server = MockUnifloServer::start(|_req| {
        let mut reply = MockReply::json(json!({ "events": [] }));
        reply.delay = Duration::from_millis(1_500);
        reply
    });
    let t0 = Instant::now();
    let timed_out = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: "antigravity:timeout-case".to_string(),
        timeout_ms: Some(500),
        uniflo_base_url: Some(slow_server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(!timed_out.ok);
    assert_eq!(timed_out.source, SOURCE_FALLBACK);
    assert!(timed_out.error.is_some());
    assert!(
        t0.elapsed() < Duration::from_millis(1_200),
        "timeout must enforce hard deadline promptly (elapsed={:?})",
        t0.elapsed()
    );

    // 2) Connection refused (bind then immediately drop an ephemeral port)
    let unused_port = {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let refused = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: "antigravity:refused-case".to_string(),
        timeout_ms: Some(1_000),
        uniflo_base_url: Some(format!("http://127.0.0.1:{unused_port}")),
        ..Default::default()
    })
    .await;
    assert!(!refused.ok);
    assert_eq!(refused.source, SOURCE_FALLBACK);
    assert!(refused.error.is_some());

    // 3) HTTP 500 error does not panic or poison LRU cache
    let err_server = MockUnifloServer::start(|_req| MockReply {
        status: 500,
        body: b"internal failure".to_vec(),
        chunked: false,
        gzip: false,
        delay: Duration::ZERO,
        location: None,
    });
    let http_err = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: "antigravity:http-500".to_string(),
        before: Some("100".to_string()),
        uniflo_base_url: Some(err_server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(!http_err.ok);
    assert_eq!(http_err.source, SOURCE_FALLBACK);
    assert!(http_err.error.as_deref().unwrap_or("").contains("500"));

    // 4) Invalid JSON body safely degrades to fallback
    let bad_json_server = MockUnifloServer::start(|_req| MockReply {
        status: 200,
        body: b"{not valid json".to_vec(),
        chunked: false,
        gzip: false,
        delay: Duration::ZERO,
        location: None,
    });
    let bad_json = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: "antigravity:bad-json".to_string(),
        uniflo_base_url: Some(bad_json_server.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(!bad_json.ok);
    assert_eq!(bad_json.source, SOURCE_FALLBACK);
    assert!(bad_json.error.is_some());
}

#[tokio::test]
async fn http_302_redirect_is_never_followed_and_cleanly_falls_back() {
    // 1) Redirect pointing to another live listener must NEVER be followed.
    let target_server = MockUnifloServer::start(|_req| {
        MockReply::json(json!({
            "events": [make_event("antigravity:secret", 1, 1, "assistant_message", Some("leaked"))],
            "next_before": null
        }))
    });
    let target_url = format!("{}/v1/sessions/secret/events", target_server.base_url);
    let redirect_to_target = MockUnifloServer::start(move |_req| MockReply {
        status: 302,
        body: Vec::new(),
        chunked: false,
        gzip: false,
        delay: Duration::ZERO,
        location: Some(target_url.clone()),
    });

    let res_local = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: "antigravity:redir-local".to_string(),
        before: Some("500".to_string()),
        uniflo_base_url: Some(redirect_to_target.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(!res_local.ok);
    assert_eq!(res_local.source, SOURCE_FALLBACK);
    assert!(res_local.events.is_empty());
    assert!(
        res_local.error.as_deref().unwrap_or("").contains("302"),
        "expected HTTP 302 fallback error, got {:?}",
        res_local.error
    );
    assert_eq!(
        target_server.hits(),
        0,
        "redirect target must receive 0 requests when Policy::none() is enforced"
    );

    // 2) Redirect attempting to escape loopback to an external origin is likewise blocked.
    let redirect_external = MockUnifloServer::start(|_req| MockReply {
        status: 302,
        body: Vec::new(),
        chunked: false,
        gzip: false,
        delay: Duration::ZERO,
        location: Some("http://example.com/ssrf-escape".to_string()),
    });
    let res_ext = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: "antigravity:redir-ext".to_string(),
        uniflo_base_url: Some(redirect_external.base_url.clone()),
        ..Default::default()
    })
    .await;
    assert!(!res_ext.ok);
    assert_eq!(res_ext.source, SOURCE_FALLBACK);
    assert!(res_ext.error.as_deref().unwrap_or("").contains("302"));
    assert_eq!(redirect_external.hits(), 1);
}

#[tokio::test]
async fn chunked_gzip_url_encoding_and_camel_case_ipc_contract() {
    let raw_key = "antigravity:abc-123/sub?v=1";
    let expected_encoded = percent_encode_path_segment(raw_key);
    assert_eq!(expected_encoded, "antigravity%3Aabc-123%2Fsub%3Fv%3D1");

    let server = MockUnifloServer::start(move |req| {
        assert_eq!(
            req.path,
            format!("/v1/sessions/{expected_encoded}/events"),
            "session_key must be strictly percent-encoded in URL path"
        );
        assert_eq!(req.query.get("max_text").map(String::as_str), Some("24000"));
        let mut reply = MockReply::json(json!({
            "session": raw_key,
            "events": [
                make_event(raw_key, 1, 501, "user_message", Some("你好，本地极速通道"))
            ],
            "next_before": null,
            "next_after": "501",
            "total": 42
        }));
        reply.chunked = true;
        reply.gzip = true;
        reply
    });

    let resp = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: raw_key.to_string(),
        limit: Some(200),
        max_text: Some(24_000),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;

    assert!(resp.ok);
    assert_eq!(resp.source, SOURCE_UNIFLO_HTTP);
    assert_eq!(resp.events.len(), 1);
    assert_eq!(resp.events[0]["text"], json!("你好，本地极速通道"));
    assert_eq!(resp.events[0]["pos"], json!("501"));
    assert_eq!(resp.next_after.as_deref(), Some("501"));
    assert_eq!(resp.total, Some(42));

    // Verify exact camelCase JSON wire shape expected by frontend `localSessionFastPath.ts`.
    let wire = serde_json::to_value(&resp).unwrap();
    let obj = wire.as_object().unwrap();
    assert_eq!(obj.get("ok"), Some(&json!(true)));
    assert_eq!(obj.get("source"), Some(&json!(SOURCE_UNIFLO_HTTP)));
    assert!(obj.contains_key("elapsedMs"));
    assert!(obj.contains_key("events"));
    assert_eq!(obj.get("hasMore"), Some(&json!(false)));
    assert!(obj.contains_key("nextBefore"));
    assert_eq!(obj.get("nextAfter"), Some(&json!("501")));
    assert_eq!(obj.get("total"), Some(&json!(42)));
    assert!(!obj.contains_key("error"));
}

#[tokio::test]
async fn lru_cache_eviction_bounds_entries_and_estimated_bytes() {
    let session = "antigravity:lru-eviction";
    let server = MockUnifloServer::start(move |req| {
        let cursor = req.query.get("before").cloned().unwrap_or_default();
        MockReply::json(json!({
            "session": session,
            "events": [
                make_event(session, 1, 10, "assistant_message", Some(&format!("cursor-{cursor}")))
            ],
            "next_before": null
        }))
    });

    for idx in 0..(LRU_MAX_ENTRIES + 12) {
        let resp = fetch_local_session_events_page(LocalSessionEventsPageRequest {
            session_key: session.to_string(),
            limit: Some(50),
            before: Some(format!("cur-{idx}")),
            uniflo_base_url: Some(server.base_url.clone()),
            ..Default::default()
        })
        .await;
        assert!(resp.ok);
    }

    let stats = cache_stats();
    assert!(
        stats.entries <= LRU_MAX_ENTRIES,
        "LRU entries {} must stay <= {}",
        stats.entries,
        LRU_MAX_ENTRIES
    );
    assert!(
        stats.estimated_bytes <= LRU_MAX_BYTES,
        "LRU estimated bytes {} must stay <= {}",
        stats.estimated_bytes,
        LRU_MAX_BYTES
    );
}

#[tokio::test]
async fn min_visible_turns_stops_at_max_pages_and_raw_event_cap_under_pure_noise() {
    let session = "antigravity:pure-noise-cap";
    let server = MockUnifloServer::start(move |req| {
        let limit: usize = req
            .query
            .get("limit")
            .and_then(|s| s.parse().ok())
            .unwrap_or(200);
        let cur: usize = req
            .query
            .get("before")
            .and_then(|s| s.parse().ok())
            .unwrap_or(5000);
        let start = cur.saturating_sub(limit);
        let events: Vec<Value> = (start..cur)
            .map(|i| make_event(session, i, i, "tool_call", None))
            .collect();
        MockReply::json(json!({
            "session": session,
            "events": events,
            "next_before": start
        }))
    });

    // Limit 200 with 0 visible turns: page 1 (200) + page 2 (200) + page 3 (50) => 450 raw cap, 3 pages max!
    let res = fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key: session.to_string(),
        limit: Some(200),
        min_visible_turns: Some(6),
        uniflo_base_url: Some(server.base_url.clone()),
        ..Default::default()
    })
    .await;

    assert!(res.ok);
    assert_eq!(res.events.len(), 450);
    assert!(res.has_more);
    assert_eq!(res.next_before.as_deref(), Some("4550"));
    assert_eq!(res.events.first().unwrap()["pos"], json!("4550"));
    assert_eq!(res.events.last().unwrap()["pos"], json!("4999"));
}

#[tokio::test]
#[ignore = "opt-in read-only live benchmark against local 127.0.0.1:7311 Uniflo"]
async fn live_local_uniflo_readonly_benchmark() {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
        .unwrap();
    let Ok(resp) = client
        .get("http://127.0.0.1:7311/v1/sessions?limit=20")
        .send()
        .await
    else {
        eprintln!("[bench] local 127.0.0.1:7311 offline, skipping");
        return;
    };
    let Ok(sessions) = resp.json::<Vec<Value>>().await else {
        eprintln!("[bench] failed to decode sessions list, skipping");
        return;
    };
    let keys: Vec<String> = sessions
        .iter()
        .filter_map(|s| s.get("key").and_then(Value::as_str).map(ToString::to_string))
        .collect();
    if keys.is_empty() {
        eprintln!("[bench] no local sessions available, skipping");
        return;
    }

    // Pick the first local session with multiple pages (`has_more == true`) so we measure
    // real cold HTTP + background prefetch hit + LRU tail-slice timings end-to-end.
    let mut chosen: Option<(String, herdr_pocket_desktop_lib::local_session_events::LocalSessionEventsPageResponse)> = None;
    for key in keys.iter().take(15) {
        let head = fetch_local_session_events_page(LocalSessionEventsPageRequest {
            session_key: key.clone(),
            limit: Some(100),
            min_visible_turns: Some(6),
            ..Default::default()
        })
        .await;
        if head.ok && head.has_more && head.next_before.is_some() {
            chosen = Some((key.clone(), head));
            break;
        }
        if head.ok && chosen.is_none() {
            chosen = Some((key.clone(), head));
        }
    }
    let Some((session_key, head)) = chosen else {
        eprintln!("[bench] no readable local session, skipping");
        return;
    };
    assert!(head.ok, "head fetch failed: {:?}", head.error);
    eprintln!(
        "[bench] session={} head_cold_ms={} source={} events={} has_more={} next_before={:?}",
        session_key, head.elapsed_ms, head.source, head.events.len(), head.has_more, head.next_before
    );

    if let Some(nb) = head.next_before.clone() {
        let wait_deadline = Instant::now() + Duration::from_secs(4);
        while !is_page_cached("http://127.0.0.1:7311", &session_key, &nb)
            && Instant::now() < wait_deadline
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let t_pf = Instant::now();
        let p2 = fetch_local_session_events_page(LocalSessionEventsPageRequest {
            session_key: session_key.clone(),
            limit: Some(100),
            before: Some(nb.clone()),
            ..Default::default()
        })
        .await;
        let pf_us = t_pf.elapsed().as_micros();
        assert!(p2.ok);
        eprintln!(
            "[bench] page2_prefetch_hit={}us ({}ms) source={} events={} next_before={:?}",
            pf_us, p2.elapsed_ms, p2.source, p2.events.len(), p2.next_before
        );

        let t_lru = Instant::now();
        let p2_slice = fetch_local_session_events_page(LocalSessionEventsPageRequest {
            session_key: session_key.clone(),
            limit: Some(60),
            before: Some(nb.clone()),
            ..Default::default()
        })
        .await;
        let lru_us = t_lru.elapsed().as_micros();
        assert!(p2_slice.ok);
        eprintln!(
            "[bench] page2_lru_slice60={}us ({}ms) source={} events={}",
            lru_us, p2_slice.elapsed_ms, p2_slice.source, p2_slice.events.len()
        );

        // Also benchmark a second cold single-page HTTP call (warm Keep-Alive pool).
        if let Some(nb2) = p2.next_before.clone() {
            let t_warm_http = Instant::now();
            let p3 = fetch_local_session_events_page(LocalSessionEventsPageRequest {
                session_key: session_key.clone(),
                limit: Some(200),
                before: Some(nb2),
                ..Default::default()
            })
            .await;
            let warm_http_ms = t_warm_http.elapsed().as_millis();
            assert!(p3.ok);
            eprintln!(
                "[bench] page3_keepalive_http={}ms source={} events={}",
                warm_http_ms, p3.source, p3.events.len()
            );
        }
    }
}
