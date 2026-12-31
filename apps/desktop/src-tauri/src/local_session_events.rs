//! Tauri Rust local fast path for `session.events`:
//! - Layer 0: immutable `(base_url, session_key, before)` LRU cache (128 pages / ~24 MiB)
//!   with `pos`-boundary tail-slicing, single-flight coalescing, and 1-page silent background
//!   lookahead prefetch (`< 1ms` on cache/prefetch hits).
//! - Layer 1: process-global Keep-Alive HTTP client directly targeting loopback Uniflo
//!   (`http://127.0.0.1:7311`, `.no_proxy()`, chunked + gzip/deflate decoding, hard deadline,
//!   strict loopback SSRF validation, and single-IPC `minVisibleTurns` page aggregation).
//! - Safe degradation: any validation, timeout, connection, HTTP, or parse error returns
//!   `ok: false, source: "fallback"` without panicking so the frontend falls back seamlessly.

use flate2::read::{DeflateDecoder, GzDecoder, ZlibDecoder};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Read;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tokio::sync::{watch, Semaphore};

// Protocol, clamping, cache, and loopback transport constants.
pub const DEFAULT_UNIFLO_BASE_URL: &str = "http://127.0.0.1:7311";
pub const DEFAULT_LIMIT: usize = 200;
pub const MIN_LIMIT: usize = 1;
pub const MAX_LIMIT: usize = 500;
pub const MAX_MIN_VISIBLE_TURNS: usize = 20;
pub const AGGREGATE_MAX_PAGES: usize = 3;
pub const AGGREGATE_MAX_RAW_EVENTS: usize = 450;
pub const DEFAULT_MAX_TEXT: usize = 24_000;
const MIN_MAX_TEXT: usize = 512;
const MAX_MAX_TEXT: usize = 512 * 1024;
pub const DEFAULT_TIMEOUT_MS: u64 = 4_000;
pub const MIN_TIMEOUT_MS: u64 = 500;
pub const MAX_TIMEOUT_MS: u64 = 15_000;
const PREFETCH_TIMEOUT_MS: u64 = 3_500;
const PREFETCH_MAX_CONCURRENCY: usize = 2;
const CONNECT_TIMEOUT_MS: u64 = 1_500;
const POOL_IDLE_TIMEOUT_SECS: u64 = 60;
const POOL_MAX_IDLE_PER_HOST: usize = 8;
pub const LRU_MAX_ENTRIES: usize = 128;
pub const LRU_MAX_BYTES: usize = 24 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const MAX_SESSION_KEY_BYTES: usize = 512;
const VALUE_ESTIMATE_MULTIPLIER: usize = 2;

pub const SOURCE_LRU_CACHE: &str = "rust_lru_cache";
pub const SOURCE_PREFETCH_HIT: &str = "rust_prefetch_hit";
pub const SOURCE_UNIFLO_HTTP: &str = "rust_uniflo_http";
pub const SOURCE_FALLBACK: &str = "fallback";

#[derive(Debug, Clone, Default)]
pub struct LocalSessionEventsPageRequest {
    pub session_key: String,
    pub limit: Option<usize>,
    pub before: Option<String>,
    pub after: Option<String>,
    pub min_visible_turns: Option<usize>,
    pub max_text: Option<usize>,
    pub timeout_ms: Option<u64>,
    pub uniflo_base_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalSessionEventsPageResponse {
    pub ok: bool,
    pub source: String,
    pub elapsed_ms: u64,
    pub events: Vec<Value>,
    pub has_more: bool,
    pub next_before: Option<String>,
    pub next_after: Option<String>,
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CacheStats {
    pub entries: usize,
    pub estimated_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct HistoryCacheKey {
    base_url: String,
    session_key: String,
    before: String,
}

#[derive(Debug, Clone)]
struct CachedPage {
    events: Arc<Vec<Value>>,
    has_more: bool,
    next_before: Option<String>,
    next_after: Option<String>,
    total: Option<u64>,
    fetched_limit: usize,
    max_text: usize,
    estimated_bytes: usize,
    was_prefetch: bool,
}

impl CachedPage {
    fn satisfies(&self, req_limit: usize, req_max_text: usize) -> bool {
        self.max_text >= req_max_text
            && (!self.has_more || self.events.len() >= req_limit || self.fetched_limit >= req_limit)
    }
}

struct HistoryLruCache {
    order: VecDeque<HistoryCacheKey>,
    entries: HashMap<HistoryCacheKey, CachedPage>,
    total_bytes: usize,
}

impl HistoryLruCache {
    fn new() -> Self {
        Self { order: VecDeque::new(), entries: HashMap::new(), total_bytes: 0 }
    }

    fn get_for_read(&mut self, key: &HistoryCacheKey, limit: usize, max_text: usize) -> Option<(CachedPage, bool)> {
        if !self.entries.get(key).is_some_and(|e| e.satisfies(limit, max_text)) {
            return None;
        }
        let was_prefetch = {
            let entry = self.entries.get_mut(key)?;
            std::mem::replace(&mut entry.was_prefetch, false)
        };
        self.order.retain(|k| k != key);
        self.order.push_back(key.clone());
        Some((self.entries.get(key)?.clone(), was_prefetch))
    }

    fn contains_sufficient(&self, key: &HistoryCacheKey, limit: usize, max_text: usize) -> bool {
        self.entries.get(key).is_some_and(|e| e.satisfies(limit, max_text))
    }

    fn insert(&mut self, key: HistoryCacheKey, page: CachedPage) {
        let bytes = page.estimated_bytes;
        if bytes == 0 || bytes > LRU_MAX_BYTES / 2 { return; }
        if let Some(ex) = self.entries.get(&key) {
            let dominates = ex.max_text >= page.max_text
                && (!ex.has_more || ex.fetched_limit > page.fetched_limit
                    || (ex.fetched_limit == page.fetched_limit && ex.events.len() >= page.events.len() && !ex.was_prefetch));
            if dominates { return; }
        }
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.estimated_bytes);
            self.order.retain(|k| k != &key);
        }
        while self.entries.len() >= LRU_MAX_ENTRIES
            || (!self.entries.is_empty() && self.total_bytes + bytes > LRU_MAX_BYTES)
        {
            let Some(oldest) = self.order.pop_front() else { break };
            if let Some(evicted) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.estimated_bytes);
            }
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, page);
        self.total_bytes += bytes;
    }

    fn clear(&mut self) {
        self.order.clear();
        self.entries.clear();
        self.total_bytes = 0;
    }

    fn stats(&self) -> CacheStats {
        CacheStats { entries: self.entries.len(), estimated_bytes: self.total_bytes }
    }
}

type InflightResult = Result<Arc<CachedPage>, String>;

struct InflightEntry {
    flight_id: u64,
    fetched_limit: usize,
    max_text: usize,
    is_prefetch: bool,
    tx: watch::Sender<Option<InflightResult>>,
}

struct InflightGuard {
    key: HistoryCacheKey,
    flight_id: u64,
    tx: watch::Sender<Option<InflightResult>>,
    finished: bool,
}

impl InflightGuard {
    fn finish(mut self, result: InflightResult) {
        self.finished = true;
        remove_inflight(&self.key, self.flight_id);
        let _ = self.tx.send(Some(result));
    }
}

impl Drop for InflightGuard {
    fn drop(&mut self) {
        if !self.finished {
            remove_inflight(&self.key, self.flight_id);
            let _ = self.tx.send(Some(Err("in-flight request cancelled".to_string())));
        }
    }
}

static HISTORY_CACHE: OnceLock<Mutex<HistoryLruCache>> = OnceLock::new();
static HISTORY_INFLIGHT: OnceLock<Mutex<HashMap<HistoryCacheKey, InflightEntry>>> = OnceLock::new();
static FLIGHT_SEQ: AtomicU64 = AtomicU64::new(1);
static PREFETCH_SEM: OnceLock<Arc<Semaphore>> = OnceLock::new();

fn history_cache() -> &'static Mutex<HistoryLruCache> {
    HISTORY_CACHE.get_or_init(|| Mutex::new(HistoryLruCache::new()))
}

fn history_inflight() -> &'static Mutex<HashMap<HistoryCacheKey, InflightEntry>> {
    HISTORY_INFLIGHT.get_or_init(|| Mutex::new(HashMap::new()))
}

fn prefetch_semaphore() -> &'static Arc<Semaphore> {
    PREFETCH_SEM.get_or_init(|| Arc::new(Semaphore::new(PREFETCH_MAX_CONCURRENCY)))
}

fn remove_inflight(key: &HistoryCacheKey, flight_id: u64) {
    let mut map = history_inflight().lock().unwrap_or_else(|e| e.into_inner());
    if map.get(key).is_some_and(|e| e.flight_id == flight_id) {
        map.remove(key);
    }
}

/// Dedicated loopback Keep-Alive HTTP client (`no_proxy` + `Policy::none()` prevent proxy
/// interception and 3xx redirects escaping loopback).
fn uniflo_http_client() -> Result<&'static reqwest::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    CLIENT
        .get_or_init(|| {
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .tcp_nodelay(true)
                .user_agent(concat!("herdr-pocket-desktop/", env!("CARGO_PKG_VERSION")))
                .connect_timeout(Duration::from_millis(CONNECT_TIMEOUT_MS))
                .pool_idle_timeout(Duration::from_secs(POOL_IDLE_TIMEOUT_SECS))
                .pool_max_idle_per_host(POOL_MAX_IDLE_PER_HOST)
                .build()
                .map_err(|e| format!("failed to build loopback HTTP client: {e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

pub fn clear_cache() {
    history_cache().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

pub fn cache_stats() -> CacheStats {
    history_cache().lock().unwrap_or_else(|e| e.into_inner()).stats()
}

pub fn is_page_cached(base_url: &str, session_key: &str, before: &str) -> bool {
    let key = HistoryCacheKey { base_url: base_url.to_string(), session_key: session_key.to_string(), before: before.to_string() };
    history_cache().lock().unwrap_or_else(|e| e.into_inner()).entries.contains_key(&key)
}

/// Strictly validates that `raw` is an `http://` loopback origin (`127.0.0.1`, `localhost`, `::1`)
/// without credentials, custom path, query, or fragment (SSRF protection).
pub fn validate_loopback_base_url(raw: Option<&str>) -> Result<String, String> {
    let env_fallback;
    let candidate = match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s,
        None => {
            env_fallback = std::env::var("UNIFLO_URL").ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
            env_fallback.as_deref().unwrap_or(DEFAULT_UNIFLO_BASE_URL)
        }
    };
    let parsed = url::Url::parse(candidate).map_err(|_| "invalid unifloBaseUrl: expected loopback http URL".to_string())?;
    if parsed.scheme() != "http" { return Err("rejected non-http unifloBaseUrl".to_string()); }
    if !parsed.username().is_empty() || parsed.password().is_some() { return Err("rejected unifloBaseUrl with credentials".to_string()); }
    if parsed.query().is_some() || parsed.fragment().is_some() { return Err("rejected unifloBaseUrl with query or fragment".to_string()); }
    if !parsed.path().is_empty() && parsed.path() != "/" { return Err("rejected unifloBaseUrl with non-root path".to_string()); }
    let host_repr = match parsed.host() {
        Some(url::Host::Ipv4(ip)) if ip == Ipv4Addr::LOCALHOST => ip.to_string(),
        Some(url::Host::Ipv6(ip)) if ip == Ipv6Addr::LOCALHOST => "[::1]".to_string(),
        Some(url::Host::Domain(d)) if d.eq_ignore_ascii_case("localhost") => "localhost".to_string(),
        _ => return Err("rejected non-loopback unifloBaseUrl".to_string()),
    };
    Ok(match parsed.port() {
        Some(port) => format!("http://{host_repr}:{port}"),
        None => format!("http://{host_repr}"),
    })
}

/// RFC 3986 path-segment percent-encoding (e.g. `antigravity:abc` -> `antigravity%3Aabc`).
pub fn percent_encode_path_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn sanitize_session_key(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SESSION_KEY_BYTES
        || matches!(trimmed, "." | "..") || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return Err("invalid sessionKey".to_string());
    }
    Ok(trimmed.to_string())
}

fn normalize_cursor(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim).filter(|s| !s.is_empty() && !s.bytes().any(|b| b < 0x20 || b == 0x7f)).map(ToString::to_string)
}

fn json_cursor_to_string(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::String(s)) => (!s.trim().is_empty()).then(|| s.trim().to_string()),
        Some(Value::Number(n)) => Some(n.to_string()),
        _ => None,
    }
}

fn event_pos_str(ev: &Value) -> Option<&str> {
    ev.get("pos").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

fn normalize_uniflo_events(events: Vec<Value>) -> Vec<Value> {
    events.into_iter().map(|mut ev| {
        if let Some(obj) = ev.as_object_mut() {
            match obj.get("pos") {
                Some(Value::Number(n)) => { obj.insert("pos".to_string(), Value::String(n.to_string())); }
                Some(Value::Null) => { obj.remove("pos"); }
                _ => {}
            }
        }
        ev
    }).collect()
}

/// Counts visible user/assistant dialogue turns (excluding synthetic harness injections).
pub fn is_visible_turn_event(ev: &Value) -> bool {
    let Some(kind) = ev.get("kind").and_then(Value::as_str) else { return false };
    if (kind != "user_message" && kind != "assistant_message")
        || ev.get("synthetic").and_then(Value::as_bool) == Some(true)
    {
        return false;
    }
    match ev.get("text").and_then(Value::as_str) {
        Some(text) => !text.trim().is_empty(),
        None => ev.get("images").is_some() || ev.get("attachments").is_some(),
    }
}

/// Slices the tail of `events` to `target_limit` without splitting a shared-`pos` step.
fn slice_events_tail_at_pos_boundary(events: &[Value], target_limit: usize) -> Option<(Vec<Value>, String)> {
    if events.len() <= target_limit { return None; }
    let mut start = events.len().saturating_sub(target_limit);
    if start == 0 { return None; }
    if let Some(bpos) = event_pos_str(&events[start]) {
        if event_pos_str(&events[start - 1]) == Some(bpos) {
            let mut fwd = start;
            while fwd < events.len() && event_pos_str(&events[fwd]) == Some(bpos) { fwd += 1; }
            if fwd < events.len() {
                start = fwd;
            } else {
                let mut bwd = start;
                while bwd > 0 && event_pos_str(&events[bwd - 1]) == Some(bpos) { bwd -= 1; }
                start = bwd;
            }
        }
    }
    if start == 0 { return None; }
    Some((events[start..].to_vec(), event_pos_str(&events[start])?.to_string()))
}

fn build_events_url(base: &str, key: &str, limit: usize, max_text: usize, before: Option<&str>, after: Option<&str>) -> Result<String, String> {
    let mut url = url::Url::parse(&format!("{base}/v1/sessions/{}/events", percent_encode_path_segment(key)))
        .map_err(|e| format!("failed to construct events URL: {e}"))?;
    {
        let mut q = url.query_pairs_mut();
        q.append_pair("limit", &limit.to_string());
        q.append_pair("max_text", &max_text.to_string());
        if let Some(b) = before { q.append_pair("before", b); }
        if let Some(a) = after { q.append_pair("after", a); }
    }
    Ok(url.into())
}

fn decode_body_bytes(raw: Vec<u8>, content_encoding: Option<&str>) -> Result<Vec<u8>, String> {
    let Some(enc) = content_encoding.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty() && s != "identity") else {
        return Ok(raw);
    };
    let cap = (MAX_RESPONSE_BYTES + 1) as u64;
    let mut out = Vec::new();
    if enc.contains("gzip") {
        GzDecoder::new(raw.as_slice()).take(cap).read_to_end(&mut out)
            .map_err(|e| format!("failed to gunzip response: {e}"))?;
    } else if enc.contains("deflate") {
        if ZlibDecoder::new(raw.as_slice()).take(cap).read_to_end(&mut out).is_err() {
            out.clear();
            DeflateDecoder::new(raw.as_slice()).take(cap).read_to_end(&mut out)
                .map_err(|e| format!("failed to inflate response: {e}"))?;
        }
    } else {
        return Err(format!("unsupported content-encoding: {enc}"));
    }
    if out.len() > MAX_RESPONSE_BYTES { return Err("decompressed response exceeded size limit".to_string()); }
    Ok(out)
}

#[allow(clippy::too_many_arguments)]
async fn fetch_uniflo_http_page(
    base_url: &str, session_key: &str, limit: usize, max_text: usize,
    before: Option<&str>, after: Option<&str>, deadline: Instant, was_prefetch: bool,
) -> Result<CachedPage, String> {
    let now = Instant::now();
    if now >= deadline { return Err("request timed out before dispatch".to_string()); }
    let url = build_events_url(base_url, session_key, limit, max_text, before, after)?;
    let mut req = uniflo_http_client()?.get(&url).timeout(deadline.saturating_duration_since(now));
    if let Ok(token) = std::env::var("UNIFLO_TOKEN") {
        let trimmed = token.trim();
        if !trimmed.is_empty() {
            req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {trimmed}"));
        }
    }

    let tokio_deadline = tokio::time::Instant::from_std(deadline);
    let mut resp = tokio::time::timeout_at(tokio_deadline, req.send()).await
        .map_err(|_| "upstream request timed out".to_string())?
        .map_err(|e| format!("upstream request failed: {e}"))?;
    if !resp.status().is_success() { return Err(format!("upstream HTTP {}", resp.status().as_u16())); }
    if resp.content_length().is_some_and(|cl| cl > MAX_RESPONSE_BYTES as u64) {
        return Err("upstream response exceeded size limit".to_string());
    }
    let content_encoding = resp.headers().get(reqwest::header::CONTENT_ENCODING)
        .and_then(|v| v.to_str().ok()).map(ToString::to_string);

    let mut raw_bytes = Vec::with_capacity(resp.content_length().map(|n| (n as usize).min(256 * 1024)).unwrap_or(16 * 1024));
    while let Some(chunk) = tokio::time::timeout_at(tokio_deadline, resp.chunk()).await
        .map_err(|_| "upstream body timed out".to_string())?
        .map_err(|e| format!("upstream body read failed: {e}"))?
    {
        if raw_bytes.len().saturating_add(chunk.len()) > MAX_RESPONSE_BYTES {
            return Err("upstream response exceeded size limit".to_string());
        }
        raw_bytes.extend_from_slice(&chunk);
    }

    let json_bytes = decode_body_bytes(raw_bytes, content_encoding.as_deref())?;
    let body_len = json_bytes.len();
    let parsed: Value = serde_json::from_slice(&json_bytes).map_err(|e| format!("invalid JSON from upstream: {e}"))?;
    let raw_events = parsed.get("events").and_then(Value::as_array).cloned()
        .ok_or_else(|| "upstream response missing events array".to_string())?;
    let next_before = json_cursor_to_string(parsed.get("next_before").or_else(|| parsed.get("nextBefore")));
    let next_after = json_cursor_to_string(parsed.get("next_after").or_else(|| parsed.get("nextAfter")));
    let explicit_more = parsed.get("has_more").or_else(|| parsed.get("hasMore")).or_else(|| parsed.get("more")).and_then(Value::as_bool);
    let has_more = explicit_more.unwrap_or_else(|| next_before.is_some() || (after.is_some() && next_after.is_some()));

    Ok(CachedPage {
        events: Arc::new(normalize_uniflo_events(raw_events)),
        has_more,
        next_before,
        next_after,
        total: parsed.get("total").and_then(Value::as_u64),
        fetched_limit: limit,
        max_text,
        estimated_bytes: body_len.saturating_mul(VALUE_ESTIMATE_MULTIPLIER).max(1024),
        was_prefetch,
    })
}

struct PageFetchOutcome {
    events: Vec<Value>,
    has_more: bool,
    next_before: Option<String>,
    next_after: Option<String>,
    total: Option<u64>,
    source: &'static str,
    was_cache: bool,
    was_sliced_lru: bool,
}

fn materialize_cached_page(page: &CachedPage, req_limit: usize, source: &'static str, was_cache: bool) -> PageFetchOutcome {
    if req_limit < page.fetched_limit && req_limit < page.events.len() {
        if let Some((sliced, new_next_before)) = slice_events_tail_at_pos_boundary(&page.events, req_limit) {
            return PageFetchOutcome {
                events: sliced, has_more: true, next_before: Some(new_next_before),
                next_after: page.next_after.clone(), total: page.total, source, was_cache, was_sliced_lru: was_cache,
            };
        }
    }
    PageFetchOutcome {
        events: (*page.events).clone(), has_more: page.has_more, next_before: page.next_before.clone(),
        next_after: page.next_after.clone(), total: page.total, source, was_cache, was_sliced_lru: false,
    }
}

enum FlightAction {
    Follow { rx: watch::Receiver<Option<InflightResult>>, from_prefetch: bool },
    Lead(InflightGuard),
    Direct,
}

fn enter_history_flight(key: &HistoryCacheKey, limit: usize, max_text: usize, is_prefetch: bool) -> FlightAction {
    let mut map = history_inflight().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(existing) = map.get(key) {
        if existing.fetched_limit >= limit && existing.max_text >= max_text {
            return FlightAction::Follow { rx: existing.tx.subscribe(), from_prefetch: existing.is_prefetch };
        }
        return FlightAction::Direct;
    }
    let flight_id = FLIGHT_SEQ.fetch_add(1, Ordering::Relaxed);
    let (tx, _rx) = watch::channel(None);
    let guard = InflightGuard { key: key.clone(), flight_id, tx: tx.clone(), finished: false };
    map.insert(key.clone(), InflightEntry { flight_id, fetched_limit: limit, max_text, is_prefetch, tx });
    FlightAction::Lead(guard)
}

async fn fetch_immutable_history_page(
    base_url: &str, session_key: &str, before: &str, limit: usize, max_text: usize, deadline: Instant, is_prefetch: bool,
) -> Result<PageFetchOutcome, String> {
    let key = HistoryCacheKey { base_url: base_url.to_string(), session_key: session_key.to_string(), before: before.to_string() };
    for attempt in 0..2 {
        if !is_prefetch {
            let hit = history_cache().lock().unwrap_or_else(|e| e.into_inner()).get_for_read(&key, limit, max_text);
            if let Some((page, was_pf)) = hit {
                return Ok(materialize_cached_page(&page, limit, if was_pf { SOURCE_PREFETCH_HIT } else { SOURCE_LRU_CACHE }, true));
            }
        } else if history_cache().lock().unwrap_or_else(|e| e.into_inner()).contains_sufficient(&key, limit, max_text) {
            return Err("already cached".to_string());
        }

        match enter_history_flight(&key, limit, max_text, is_prefetch) {
            FlightAction::Follow { mut rx, from_prefetch } => {
                let waited = tokio::time::timeout_at(tokio::time::Instant::from_std(deadline), rx.wait_for(|v| v.is_some()))
                    .await.map_err(|_| "in-flight wait timed out".to_string())?;
                match waited {
                    Ok(guard) => match guard.as_ref() {
                        Some(Ok(page)) => {
                            if from_prefetch {
                                let mut c = history_cache().lock().unwrap_or_else(|e| e.into_inner());
                                if let Some(entry) = c.entries.get_mut(&key) { entry.was_prefetch = false; }
                            }
                            let src = if from_prefetch { SOURCE_PREFETCH_HIT } else { SOURCE_UNIFLO_HTTP };
                            return Ok(materialize_cached_page(page, limit, src, from_prefetch));
                        }
                        Some(Err(e)) if attempt == 0 && e == "in-flight request cancelled" && Instant::now() < deadline => continue,
                        Some(Err(e)) => return Err(e.clone()),
                        None => return Err("in-flight result missing".to_string()),
                    },
                    Err(_) if attempt == 0 && Instant::now() < deadline => continue,
                    Err(_) => return Err("in-flight sender dropped".to_string()),
                }
            }
            FlightAction::Lead(guard) => {
                match fetch_uniflo_http_page(base_url, session_key, limit, max_text, Some(before), None, deadline, is_prefetch).await {
                    Ok(page) => {
                        let cacheable = page.next_before.as_deref() != Some(before);
                        let arc_page = Arc::new(page);
                        if cacheable { history_cache().lock().unwrap_or_else(|e| e.into_inner()).insert(key, (*arc_page).clone()); }
                        guard.finish(Ok(Arc::clone(&arc_page)));
                        return Ok(materialize_cached_page(&arc_page, limit, SOURCE_UNIFLO_HTTP, false));
                    }
                    Err(err) => { guard.finish(Err(err.clone())); return Err(err); }
                }
            }
            FlightAction::Direct => {
                let page = fetch_uniflo_http_page(base_url, session_key, limit, max_text, Some(before), None, deadline, is_prefetch).await?;
                let cacheable = page.next_before.as_deref() != Some(before);
                let out = materialize_cached_page(&page, limit, SOURCE_UNIFLO_HTTP, false);
                if cacheable { history_cache().lock().unwrap_or_else(|e| e.into_inner()).insert(key, page); }
                return Ok(out);
            }
        }
    }
    Err("failed to resolve immutable history page".to_string())
}

fn maybe_spawn_next_page_prefetch(base_url: String, session_key: String, next_before: String, limit: usize, max_text: usize) {
    let key = HistoryCacheKey { base_url: base_url.clone(), session_key: session_key.clone(), before: next_before.clone() };
    if history_cache().lock().unwrap_or_else(|e| e.into_inner()).contains_sufficient(&key, limit, max_text) { return; }
    if history_inflight().lock().unwrap_or_else(|e| e.into_inner()).get(&key)
        .is_some_and(|e| e.fetched_limit >= limit && e.max_text >= max_text) { return; }
    let Ok(permit) = Arc::clone(prefetch_semaphore()).try_acquire_owned() else { return };
    let Ok(handle) = tokio::runtime::Handle::try_current() else { drop(permit); return };
    handle.spawn(async move {
        let _permit = permit;
        let deadline = Instant::now() + Duration::from_millis(PREFETCH_TIMEOUT_MS);
        let _ = fetch_immutable_history_page(&base_url, &session_key, &next_before, limit, max_text, deadline, true).await;
    });
}

fn fallback_response(started: Instant, error: impl Into<String>) -> LocalSessionEventsPageResponse {
    LocalSessionEventsPageResponse {
        ok: false, source: SOURCE_FALLBACK.to_string(), elapsed_ms: started.elapsed().as_millis() as u64,
        events: Vec::new(), has_more: false, next_before: None, next_after: None, total: None,
        error: Some(crate::redact::text(&error.into()).into_owned()),
    }
}

fn merge_pages_chronologically(pages_newest_first: Vec<PageFetchOutcome>) -> Vec<Value> {
    if pages_newest_first.len() == 1 { return pages_newest_first.into_iter().next().unwrap().events; }
    let total_len: usize = pages_newest_first.iter().map(|p| p.events.len()).sum();
    let mut seen_ids: HashSet<String> = HashSet::new();
    let mut filtered: Vec<Vec<Value>> = Vec::with_capacity(pages_newest_first.len());
    for page in pages_newest_first {
        let mut kept = Vec::with_capacity(page.events.len());
        for ev in page.events {
            if let Some(id) = ev.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                if !seen_ids.insert(id.to_string()) { continue; }
            }
            kept.push(ev);
        }
        filtered.push(kept);
    }
    let mut merged = Vec::with_capacity(total_len);
    for page_events in filtered.into_iter().rev() { merged.extend(page_events); }
    merged
}

/// Core async fast-path executor shared by the Tauri command and Rust integration tests.
pub async fn fetch_local_session_events_page(req: LocalSessionEventsPageRequest) -> LocalSessionEventsPageResponse {
    let started = Instant::now();
    let session_key = match sanitize_session_key(&req.session_key) { Ok(k) => k, Err(e) => return fallback_response(started, e) };
    let base_url = match validate_loopback_base_url(req.uniflo_base_url.as_deref()) { Ok(u) => u, Err(e) => return fallback_response(started, e) };
    let limit = req.limit.unwrap_or(DEFAULT_LIMIT).clamp(MIN_LIMIT, MAX_LIMIT);
    let max_text = req.max_text.unwrap_or(DEFAULT_MAX_TEXT).clamp(MIN_MAX_TEXT, MAX_MAX_TEXT);
    let timeout_ms = req.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
    let before = normalize_cursor(req.before.as_deref());
    let after = normalize_cursor(req.after.as_deref());
    let min_visible_turns = req.min_visible_turns.unwrap_or(0).clamp(0, MAX_MIN_VISIBLE_TURNS);
    let deadline = started + Duration::from_millis(timeout_ms);

    let first_res = match (&before, &after) {
        (Some(b), None) => fetch_immutable_history_page(&base_url, &session_key, b, limit, max_text, deadline, false).await,
        _ => fetch_uniflo_http_page(&base_url, &session_key, limit, max_text, before.as_deref(), after.as_deref(), deadline, false)
            .await.map(|p| materialize_cached_page(&p, limit, SOURCE_UNIFLO_HTTP, false)),
    };
    let first_page = match first_res { Ok(p) => p, Err(e) => return fallback_response(started, e) };

    let mut pages = vec![first_page];
    if min_visible_turns > 0 && after.is_none() {
        let mut visible_count = pages[0].events.iter().filter(|ev| is_visible_turn_event(ev)).count();
        let mut raw_count = pages[0].events.len();
        let mut visited: HashSet<String> = before.iter().cloned().collect();
        while pages.len() < AGGREGATE_MAX_PAGES && visible_count < min_visible_turns
            && raw_count < AGGREGATE_MAX_RAW_EVENTS && Instant::now() < deadline
        {
            let Some((true, Some(cursor))) = pages.last().map(|p| (p.has_more, p.next_before.clone())) else { break };
            if !visited.insert(cursor.clone()) { break; }
            let next_limit = limit.min(AGGREGATE_MAX_RAW_EVENTS.saturating_sub(raw_count)).max(MIN_LIMIT);
            match fetch_immutable_history_page(&base_url, &session_key, &cursor, next_limit, max_text, deadline, false).await {
                Ok(next_page) => {
                    visible_count += next_page.events.iter().filter(|ev| is_visible_turn_event(ev)).count();
                    raw_count += next_page.events.len();
                    let advanced = next_page.next_before.as_deref() != Some(cursor.as_str());
                    pages.push(next_page);
                    if !advanced { break; }
                }
                Err(_) => break,
            }
        }
    }

    let source = if pages.iter().all(|p| p.was_cache) { pages[0].source } else { SOURCE_UNIFLO_HTTP };
    let was_sliced_lru = pages.len() == 1 && pages[0].was_sliced_lru;
    let has_more = pages.last().is_some_and(|p| p.has_more);
    let next_before = pages.last().and_then(|p| p.next_before.clone());
    let next_after = pages.first().and_then(|p| p.next_after.clone());
    let total = pages.iter().find_map(|p| p.total);
    let events = merge_pages_chronologically(pages);

    if after.is_none() && has_more && !was_sliced_lru {
        if let Some(ref nb) = next_before {
            if Some(nb.as_str()) != before.as_deref() {
                maybe_spawn_next_page_prefetch(base_url, session_key, nb.clone(), limit, max_text);
            }
        }
    }

    LocalSessionEventsPageResponse {
        ok: true, source: source.to_string(), elapsed_ms: started.elapsed().as_millis() as u64,
        events, has_more, next_before, next_after, total, error: None,
    }
}

/// Tauri IPC command: fast local `session.events` reader bypassing Node `hostd`.
#[tauri::command(rename_all = "camelCase")]
#[allow(clippy::too_many_arguments)]
pub async fn local_session_events_page(
    session_key: String,
    limit: Option<usize>,
    before: Option<String>,
    after: Option<String>,
    min_visible_turns: Option<usize>,
    max_text: Option<usize>,
    timeout_ms: Option<u64>,
    uniflo_base_url: Option<String>,
) -> LocalSessionEventsPageResponse {
    fetch_local_session_events_page(LocalSessionEventsPageRequest {
        session_key, limit, before, after, min_visible_turns, max_text, timeout_ms, uniflo_base_url,
    })
    .await
}
