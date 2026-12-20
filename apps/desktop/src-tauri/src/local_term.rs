//! Direct framed `hc connect` bridge for terminals running on this computer.
//!
//! When the user views a local `hc` terminal on the desktop app, going straight
//! through `hc connect` (same binary frame wire protocol as `apps/hostd/src/hcscreen.ts`)
//! eliminates the round-trip through the remote relay and keeps keystrokes & PTY paints local.

use crate::qos::{set_current_thread_qos, QosClass};
use crate::warm_pool::{
    build_claim_labels, build_standby_cd_command, resolve_preattached_adopt_plan,
    should_use_warm_pool, WarmHint, WarmShellEntry, WarmShellPool, STANDBY_LABEL_KEY,
    STANDBY_LABEL_VAL, WARM_POOL_TARGET,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter};

pub const KIND_DATA: u8 = 0;
pub const KIND_CREDIT: u8 = 1;
pub const KIND_CLOSE: u8 = 2;
pub const KIND_RESIZE: u8 = 3;
pub const KIND_FOCUS: u8 = 4;
pub const KIND_FACTS: u8 = 5;
pub const KIND_AUTOMATIC_INPUT: u8 = 6;
pub const HEADER_LEN: usize = 9;

const INITIAL_CREDIT_BYTES: u32 = 16 * 1024 * 1024;
const CREDIT_ACK_STEP: usize = 4 * 1024 * 1024;
const MAX_EARLY_FRAMES: usize = 4096;
const MAX_EARLY_BYTES: usize = 4 * 1024 * 1024;

pub const PTY_READER_BUF_CAPACITY: usize = 256 * 1024;
pub const PTY_WRITER_BUF_CAPACITY: usize = 64 * 1024;
pub const PTY_COALESCE_CAP_BYTES: usize = 256 * 1024;
pub const MAX_HELLO_LINE_BYTES: usize = 64 * 1024;
const MAX_FRAMED_PAYLOAD_BYTES: usize = 64 * 1024 * 1024;
pub const HELLO_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
/// Minimum interval between forwarding consecutive pure OSC-0/1/2 title-only spinner chunks.
pub(crate) const OSC_ONLY_TITLE_MIN_INTERVAL: Duration = Duration::from_millis(1_000);
/// Bounded scrollback history requested when preattaching a freshly spawned shell or warm-pool PTY.
pub(crate) const PREATTACH_HISTORY_LINES: u32 = 600;
/// Upper bound on caller-supplied scrollback history lines in `local_term_attach`.
pub(crate) const MAX_ATTACH_HISTORY_LINES: u32 = 4_000;

/// Returns true iff `chunk` is non-empty and consists strictly of complete OSC 0/1/2 terminal
/// title sequences (`ESC ] 0|1|2 ; ... (BEL | ESC \)`) with zero visible text, CSI/SGR codes,
/// or unterminated escapes. Matches `apps/hostd/src/host.ts::isPureOscTitleChunk`.
pub(crate) fn is_pure_osc_title_chunk(chunk: &[u8]) -> bool {
    let len = chunk.len();
    if len < 5 {
        return false;
    }
    let mut i = 0usize;
    let mut sequences = 0usize;
    while i < len {
        if i + 4 >= len {
            return false;
        }
        if chunk[i] != 0x1b || chunk[i + 1] != 0x5d {
            return false;
        }
        let code = chunk[i + 2];
        if code != b'0' && code != b'1' && code != b'2' {
            return false;
        }
        if chunk[i + 3] != b';' {
            return false;
        }
        i += 4;
        let mut closed = false;
        while i < len {
            let b = chunk[i];
            if b == 0x07 {
                i += 1;
                closed = true;
                break;
            }
            if b == 0x1b {
                if i + 1 < len && chunk[i + 1] == b'\\' {
                    i += 2;
                    closed = true;
                    break;
                }
                return false;
            }
            i += 1;
        }
        if !closed {
            return false;
        }
        sequences += 1;
    }
    sequences > 0
}

/// Per-channel state throttling consecutive pure OSC-0/1/2 title-only chunks to at most once
/// per `OSC_ONLY_TITLE_MIN_INTERVAL` unless terminal dimensions changed, while buffering the
/// latest suppressed pure-OSC title for trailing-edge delivery so final titles (e.g. `✓ Done`)
/// are never dropped when output goes idle, transitions to non-OSC bytes, or closes.
#[derive(Debug, Default, Clone)]
pub(crate) struct OscTitleThrottleState {
    last_osc_emit_at: Option<Instant>,
    last_dims: Option<(u16, u16)>,
    pending_osc_title: Option<Vec<u8>>,
}

impl OscTitleThrottleState {
    /// Filters an outgoing PTY payload through leading+trailing pure-OSC title throttling.
    ///
    /// - Pure OSC-0/1/2 chunk inside `min_interval` (unchanged dims): suppressed for now and
    ///   buffered in `pending_osc_title` (superseding any earlier suppressed spinner title).
    /// - Pure OSC-0/1/2 chunk after `min_interval` or on dimension change: emitted immediately
    ///   and clears any superseded `pending_osc_title`.
    /// - Non-OSC chunk (visible text, CSI, mixed OSC + text): emitted immediately; any buffered
    ///   `pending_osc_title` is prepended right before `chunk` to preserve exact VT byte order.
    /// - Empty chunk: returned untouched without disturbing `pending_osc_title`.
    pub(crate) fn process_chunk(
        &mut self,
        chunk: Vec<u8>,
        dims: Option<(u16, u16)>,
        now: Instant,
        min_interval: Duration,
    ) -> Option<Vec<u8>> {
        if chunk.is_empty() {
            if dims.is_some() {
                self.last_dims = dims;
            }
            return Some(chunk);
        }
        let dims_changed = dims.is_some() && dims != self.last_dims;
        if is_pure_osc_title_chunk(&chunk) {
            if !dims_changed {
                if let Some(last) = self.last_osc_emit_at {
                    if now.saturating_duration_since(last) < min_interval {
                        self.pending_osc_title = Some(chunk);
                        return None;
                    }
                }
            }
            self.pending_osc_title = None;
            self.last_osc_emit_at = Some(now);
            if dims.is_some() {
                self.last_dims = dims;
            }
            return Some(chunk);
        }
        if dims.is_some() {
            self.last_dims = dims;
        }
        if let Some(mut pending) = self.pending_osc_title.take() {
            pending.extend_from_slice(&chunk);
            self.last_osc_emit_at = Some(self.last_osc_emit_at.map_or(now, |prev| prev.max(now)));
            return Some(pending);
        }
        Some(chunk)
    }

    #[cfg(test)]
    pub(crate) fn should_emit(
        &mut self,
        chunk: &[u8],
        dims: Option<(u16, u16)>,
        now: Instant,
        min_interval: Duration,
    ) -> bool {
        self.process_chunk(chunk.to_vec(), dims, now, min_interval)
            .is_some()
    }

    pub(crate) fn has_pending(&self) -> bool {
        self.pending_osc_title.is_some()
    }

    pub(crate) fn next_flush_deadline(&self, min_interval: Duration) -> Option<Instant> {
        self.pending_osc_title.as_ref()?;
        match self.last_osc_emit_at {
            Some(last) => last.checked_add(min_interval),
            None => Some(Instant::now()),
        }
    }

    pub(crate) fn flush_if_due(&mut self, now: Instant, min_interval: Duration) -> Option<Vec<u8>> {
        self.pending_osc_title.as_ref()?;
        let is_due = match self.last_osc_emit_at {
            None => true,
            Some(last) => now.saturating_duration_since(last) >= min_interval,
        };
        if is_due {
            self.last_osc_emit_at = Some(now);
            self.pending_osc_title.take()
        } else {
            None
        }
    }

    pub(crate) fn take_pending(&mut self) -> Option<Vec<u8>> {
        self.pending_osc_title.take()
    }
}

/// Multi-channel manager for pure OSC-0/1/2 title throttling with O(1) idle checks and
/// trailing-edge deadline tracking across all active PTY channels.
#[derive(Debug, Default)]
pub(crate) struct OscTitleThrottleBook {
    by_channel: HashMap<u32, OscTitleThrottleState>,
    pending_channels: usize,
}

impl OscTitleThrottleBook {
    pub(crate) fn has_pending(&self) -> bool {
        self.pending_channels > 0
    }

    pub(crate) fn process_chunk(
        &mut self,
        channel: u32,
        chunk: Vec<u8>,
        dims: Option<(u16, u16)>,
        now: Instant,
        min_interval: Duration,
    ) -> Option<Vec<u8>> {
        let entry = self.by_channel.entry(channel).or_default();
        let was_pending = entry.has_pending();
        let out = entry.process_chunk(chunk, dims, now, min_interval);
        let is_pending = entry.has_pending();
        if !was_pending && is_pending {
            self.pending_channels += 1;
        } else if was_pending && !is_pending {
            self.pending_channels = self.pending_channels.saturating_sub(1);
        }
        out
    }

    /// Flushes all channels whose buffered `pending_osc_title` is due by `now` and returns
    /// `(due_flushes, earliest_remaining_deadline)`.
    pub(crate) fn flush_due_and_next_deadline(
        &mut self,
        now: Instant,
        min_interval: Duration,
    ) -> (Vec<(u32, Vec<u8>)>, Option<Instant>) {
        if self.pending_channels == 0 {
            return (Vec::new(), None);
        }
        let mut due = Vec::new();
        let mut earliest: Option<Instant> = None;
        for (&ch, state) in self.by_channel.iter_mut() {
            if !state.has_pending() {
                continue;
            }
            if let Some(bytes) = state.flush_if_due(now, min_interval) {
                self.pending_channels = self.pending_channels.saturating_sub(1);
                due.push((ch, bytes));
            } else if let Some(dl) = state.next_flush_deadline(min_interval) {
                earliest = Some(earliest.map_or(dl, |cur| cur.min(dl)));
            }
        }
        (due, earliest)
    }

    pub(crate) fn remove_channel(&mut self, channel: u32) -> Option<Vec<u8>> {
        let mut state = self.by_channel.remove(&channel)?;
        let pending = state.take_pending();
        if pending.is_some() {
            self.pending_channels = self.pending_channels.saturating_sub(1);
        }
        pending
    }

    pub(crate) fn drain_all_pending(&mut self) -> Vec<(u32, Vec<u8>)> {
        self.pending_channels = 0;
        let mut out = Vec::new();
        for (ch, mut state) in self.by_channel.drain() {
            if let Some(bytes) = state.take_pending() {
                out.push((ch, bytes));
            }
        }
        out
    }
}

/// Receives the next framed item from `rx`, flushing any due trailing-edge pure-OSC titles
/// before blocking and on idle `recv_timeout` expiry. Returns `None` once `rx` disconnects
/// (after all queued items are drained) or if `on_due` returns `false`.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn recv_next_with_osc_flush<T, F>(
    rx: &mpsc::Receiver<T>,
    osc_throttles: &mut OscTitleThrottleBook,
    min_interval: Duration,
    mut on_due: F,
) -> Option<T>
where
    F: FnMut(Vec<(u32, Vec<u8>)>, &mut OscTitleThrottleBook) -> bool,
{
    loop {
        let next_deadline = if osc_throttles.has_pending() {
            let (due, next_dl) =
                osc_throttles.flush_due_and_next_deadline(Instant::now(), min_interval);
            if !due.is_empty() && !on_due(due, osc_throttles) {
                return None;
            }
            next_dl
        } else {
            None
        };

        match next_deadline {
            Some(deadline) => {
                let wait = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(wait) {
                    Ok(item) => return Some(item),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return None,
                }
            }
            None => return rx.recv().ok(),
        }
    }
}

/// Receives the next framed item from `rx`, flushing both due trailing-edge pure-OSC titles
/// and due coalesced `local-term://` metadata notifications before blocking and on timeout.
fn recv_next_with_osc_and_event_flush<T, F, E>(
    rx: &mpsc::Receiver<T>,
    osc_throttles: &mut OscTitleThrottleBook,
    osc_min_interval: Duration,
    event_coalescer: &mut crate::energy::LocalTermEventCoalescer,
    mut on_osc_due: F,
    mut on_events_due: E,
) -> Option<T>
where
    F: FnMut(Vec<(u32, Vec<u8>)>, &mut OscTitleThrottleBook) -> bool,
    E: FnMut(crate::energy::LocalTermCoalescedEmit),
{
    loop {
        let now = Instant::now();
        let osc_deadline = if osc_throttles.has_pending() {
            let (due, next_dl) = osc_throttles.flush_due_and_next_deadline(now, osc_min_interval);
            if !due.is_empty() && !on_osc_due(due, osc_throttles) {
                if let Some(emit) = event_coalescer.flush_now(now) {
                    on_events_due(emit);
                }
                return None;
            }
            next_dl
        } else {
            None
        };

        let event_interval = crate::energy::LocalTermEventCoalescer::interval_for_visibility(
            crate::resources::window_visible(),
        );
        if let Some(emit) = event_coalescer.flush_if_due(now, event_interval) {
            on_events_due(emit);
        }
        let event_deadline = event_coalescer.next_flush_deadline(event_interval);

        let next_deadline = match (osc_deadline, event_deadline) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };

        match next_deadline {
            Some(deadline) => {
                let wait = deadline.saturating_duration_since(Instant::now());
                match rx.recv_timeout(wait) {
                    Ok(item) => return Some(item),
                    Err(mpsc::RecvTimeoutError::Timeout) => continue,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        if let Some(emit) = event_coalescer.flush_now(Instant::now()) {
                            on_events_due(emit);
                        }
                        return None;
                    }
                }
            }
            None => match rx.recv() {
                Ok(item) => return Some(item),
                Err(_) => {
                    if let Some(emit) = event_coalescer.flush_now(Instant::now()) {
                        on_events_due(emit);
                    }
                    return None;
                }
            },
        }
    }
}

fn emit_coalesced_local_term_events(app: &AppHandle, emit: crate::energy::LocalTermCoalescedEmit) {
    if emit.doc_changed {
        let _ = app.emit("local-term://doc-changed", json!({}));
    }
    if emit.terminals_changed {
        let _ = app.emit("local-term://terminals-changed", json!({}));
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAttachResult {
    pub channel: u32,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCreateShellResult {
    pub terminal: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DataEvent {
    id: String,
    data: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CloseEvent {
    id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SizeEvent {
    terminal: String,
    cols: u16,
    rows: u16,
}

pub fn encode_frame(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER_LEN + payload.len());
    out.extend_from_slice(&channel.to_le_bytes());
    out.push(kind);
    out.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn decode_header(buf: &[u8; HEADER_LEN]) -> (u32, u8, usize) {
    let channel = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]);
    let kind = buf[4];
    let len = u32::from_le_bytes([buf[5], buf[6], buf[7], buf[8]]) as usize;
    (channel, kind, len)
}

pub fn encode_resize_payload(cols: u16, rows: u16) -> [u8; 4] {
    let mut buf = [0u8; 4];
    buf[0..2].copy_from_slice(&cols.to_le_bytes());
    buf[2..4].copy_from_slice(&rows.to_le_bytes());
    buf
}

fn clamp_cols(v: u16) -> u16 {
    v.clamp(20, 500)
}

fn clamp_rows(v: u16) -> u16 {
    v.clamp(5, 200)
}

fn is_hex_color(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 7 && b[0] == b'#' && b[1..].iter().all(|c| c.is_ascii_hexdigit())
}

fn sanitize_display(d: Option<&Value>) -> Option<Value> {
    let obj = d?.as_object()?;
    let mut out = serde_json::Map::new();
    for key in ["fg", "bg", "cursor"] {
        if let Some(v) = obj.get(key).and_then(Value::as_str) {
            if is_hex_color(v) {
                out.insert(key.into(), json!(v));
            }
        }
    }
    if let Some(cell) = obj.get("cell").and_then(Value::as_array) {
        if cell.len() == 2 {
            if let (Some(w), Some(h)) = (cell[0].as_u64(), cell[1].as_u64()) {
                let cw = w.clamp(1, 200);
                let ch = h.clamp(1, 200);
                out.insert("cell".into(), json!([cw, ch]));
            }
        }
    }
    if out.is_empty() {
        None
    } else {
        Some(Value::Object(out))
    }
}

pub fn base64_encode(input: &[u8]) -> String {
    prefixed_base64("", input)
}

/// Build the URI and its encoded payload in one allocation instead of formatting a second String.
pub fn prefixed_base64(prefix: &str, input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::with_capacity(prefix.len() + input.len().div_ceil(3) * 4);
    out.extend_from_slice(prefix.as_bytes());
    let mut triples = input.chunks_exact(3);
    for triple in &mut triples {
        let n = u32::from_be_bytes([0, triple[0], triple[1], triple[2]]);
        out.extend_from_slice(&[
            TABLE[(n >> 18) as usize], TABLE[((n >> 12) & 63) as usize],
            TABLE[((n >> 6) & 63) as usize], TABLE[(n & 63) as usize],
        ]);
    }
    let input = triples.remainder();
    match input.len() {
        1 => {
            let n = (input[0] as u32) << 16;
            out.push(TABLE[((n >> 18) & 63) as usize]);
            out.push(TABLE[((n >> 12) & 63) as usize]);
            out.push(b'=');
            out.push(b'=');
        }
        2 => {
            let n = ((input[0] as u32) << 16) | ((input[1] as u32) << 8);
            out.push(TABLE[((n >> 18) & 63) as usize]);
            out.push(TABLE[((n >> 12) & 63) as usize]);
            out.push(TABLE[((n >> 6) & 63) as usize]);
            out.push(b'=');
        }
        _ => {}
    }
    String::from_utf8(out).expect("prefix and encoded bytes are valid UTF-8")
}

struct RpcErr {
    kind: Option<String>,
    message: String,
}

enum ReplyTarget {
    Channel0(mpsc::Sender<Result<Value, RpcErr>>),
}

pub struct AttachmentEntry<S> {
    pub terminal: String,
    pub channel: u32,
    pub consumed: usize,
    pub automatic_input: bool,
    pub sink: S,
}

type Attachment = AttachmentEntry<Option<Channel<InvokeResponseBody>>>;

pub struct AttachmentBook<S> {
    pub by_channel: HashMap<u32, String>,
    pub by_id: HashMap<String, AttachmentEntry<S>>,
}

impl<S> Default for AttachmentBook<S> {
    fn default() -> Self {
        Self {
            by_channel: HashMap::new(),
            by_id: HashMap::new(),
        }
    }
}

#[derive(Debug)]
pub struct RegisteredAttachment {
    pub early_frames: Vec<(u8, Vec<u8>)>,
    pub early_raw_bytes: usize,
    pub replaced_channel: Option<u32>,
}

impl<S> AttachmentBook<S> {
    /// Registers `id -> entry` ONLY after `before_commit` (e.g., initial `KIND_CREDIT` write)
    /// succeeds, preventing leaked map entries on write failure. If `id` already owned an older
    /// channel, removes the stale `by_channel` & `early` mappings and returns `Some(old_channel)`
    /// so the caller can send `KIND_CLOSE`.
    pub fn register_with_credit<F>(
        &mut self,
        id: String,
        entry: AttachmentEntry<S>,
        early: &mut HashMap<u32, EarlyBuffer>,
        before_commit: F,
    ) -> Result<RegisteredAttachment, String>
    where
        F: FnOnce(u32) -> Result<(), String>,
    {
        let channel = entry.channel;
        if let Err(err) = before_commit(channel) {
            early.remove(&channel);
            return Err(err);
        }

        let replaced_channel = if let Some(prev) = self.by_id.remove(&id) {
            if prev.channel != channel {
                self.by_channel.remove(&prev.channel);
                early.remove(&prev.channel);
                Some(prev.channel)
            } else {
                None
            }
        } else {
            None
        };

        if let Some(prev_id) = self.by_channel.insert(channel, id.clone()) {
            if prev_id != id
                && self
                    .by_id
                    .get(&prev_id)
                    .is_some_and(|a| a.channel == channel)
            {
                self.by_id.remove(&prev_id);
            }
        }

        self.by_id.insert(id, entry);
        let (early_frames, early_raw_bytes) = early
            .remove(&channel)
            .map(|b| (b.frames, b.raw_bytes))
            .unwrap_or_default();
        Ok(RegisteredAttachment {
            early_frames,
            early_raw_bytes,
            replaced_channel,
        })
    }

    /// Removes `channel` from `by_channel` and removes the matching `by_id` entry ONLY if
    /// `by_id[id].channel == channel`, preventing a late close on a superseded channel from
    /// tearing down a newer attachment that reused `id`.
    pub fn close_channel(&mut self, channel: u32) -> Option<(String, AttachmentEntry<S>)> {
        let att_id = self.by_channel.remove(&channel)?;
        if self
            .by_id
            .get(&att_id)
            .is_some_and(|a| a.channel == channel)
        {
            self.by_id.remove(&att_id).map(|att| (att_id, att))
        } else {
            None
        }
    }

    pub fn remove_if_channel(&mut self, id: &str, channel: u32) -> Option<AttachmentEntry<S>> {
        if self.by_channel.get(&channel).is_some_and(|cur| cur == id) {
            self.by_channel.remove(&channel);
        }
        if self.by_id.get(id).is_some_and(|a| a.channel == channel) {
            self.by_id.remove(id)
        } else {
            None
        }
    }

    pub fn detach_by_id(&mut self, id: &str) -> Option<AttachmentEntry<S>> {
        let att = self.by_id.remove(id)?;
        if self.by_channel.get(&att.channel).is_some_and(|cur| cur == id) {
            self.by_channel.remove(&att.channel);
        }
        Some(att)
    }

    pub fn clear_and_drain(&mut self) -> Vec<(String, S)> {
        self.by_channel.clear();
        self.by_id
            .drain()
            .map(|(id, att)| (id, att.sink))
            .collect()
    }
}

struct PreattachedChannel {
    channel: u32,
    cols: u16,
    rows: u16,
    automatic_input: bool,
    created_at: Instant,
}

#[derive(Default)]
pub struct EarlyBuffer {
    pub bytes: usize,
    pub raw_bytes: usize,
    pub frames: Vec<(u8, Vec<u8>)>,
}

fn push_early_frame(buf: &mut EarlyBuffer, kind: u8, payload: Vec<u8>, raw_len: usize) {
    if kind == KIND_DATA {
        buf.raw_bytes += raw_len;
    }
    if kind == KIND_CLOSE
        || (buf.frames.len() < MAX_EARLY_FRAMES
            && buf.bytes.saturating_add(payload.len()) <= MAX_EARLY_BYTES)
    {
        if kind == KIND_CLOSE && buf.frames.iter().any(|(k, _)| *k == KIND_CLOSE) {
            return;
        }
        buf.bytes = buf.bytes.saturating_add(payload.len());
        buf.frames.push((kind, payload));
    }
}

/// Coalesces consecutive early `KIND_DATA` frames into bounded chunks (<= `max_chunk_bytes`)
/// while preserving exact byte order and any `KIND_CLOSE` signal.
pub fn coalesce_early_frames(
    frames: Vec<(u8, Vec<u8>)>,
    max_chunk_bytes: usize,
) -> (Vec<Vec<u8>>, bool) {
    let cap = max_chunk_bytes.max(1);
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    let mut acc: Vec<u8> = Vec::new();
    let mut closed = false;

    for (kind, payload) in frames {
        match kind {
            KIND_DATA if !payload.is_empty() => {
                if !acc.is_empty() && payload.len() > cap - acc.len() {
                    chunks.push(std::mem::take(&mut acc));
                }
                if payload.len() > cap {
                    chunks.extend(payload.chunks(cap).map(<[u8]>::to_vec));
                } else if acc.is_empty() {
                    acc = payload;
                } else {
                    acc.extend_from_slice(&payload);
                }
            }
            KIND_CLOSE => {
                closed = true;
            }
            _ => {}
        }
    }
    if !acc.is_empty() {
        chunks.push(acc);
    }
    (chunks, closed)
}

/// Coalesces consecutive complete `KIND_DATA` frames already buffered in `reader` on `channel`
/// without blocking, up to `cap_bytes`. Returns the number of extra frames merged.
pub fn coalesce_buffered_data_frames<R: Read>(
    reader: &mut BufReader<R>,
    channel: u32,
    payload: &mut Vec<u8>,
    cap_bytes: usize,
) -> usize {
    let mut merged = 0usize;
    while payload.len() < cap_bytes {
        let buf = reader.buffer();
        if buf.len() < HEADER_LEN {
            break;
        }
        let next_hdr: [u8; HEADER_LEN] = buf[..HEADER_LEN].try_into().unwrap();
        let (next_ch, next_kind, next_len) = decode_header(&next_hdr);
        let Some(new_total) = payload.len().checked_add(next_len) else {
            break;
        };
        let Some(frame_total) = HEADER_LEN.checked_add(next_len) else {
            break;
        };
        if next_ch != channel
            || next_kind != KIND_DATA
            || next_len > cap_bytes
            || new_total > cap_bytes
            || buf.len() < frame_total
        {
            break;
        }
        payload.extend_from_slice(&buf[HEADER_LEN..frame_total]);
        reader.consume(frame_total);
        merged += 1;
    }
    merged
}

/// Kills a child process and reaps its exit status without holding any locks,
/// preventing `<defunct>` zombie accumulation across reconnects and teardown.
pub fn kill_and_reap_child(mut child: Child) {
    let _ = child.kill();
    for _ in 0..20 {
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => thread::sleep(Duration::from_millis(5)),
        }
    }
    let pending = Arc::new(Mutex::new(Some(child)));
    let thread_pending = Arc::clone(&pending);
    if thread::Builder::new()
        .name("hc-child-reap".into())
        .spawn(move || {
            if let Some(mut c) = thread_pending.lock().ok().and_then(|mut g| g.take()) {
                let _ = c.wait();
            }
        })
        .is_err()
    {
        if let Some(mut c) = pending.lock().ok().and_then(|mut g| g.take()) {
            let _ = c.wait();
        }
    }
}

struct SpawnChildGuard(Option<Child>);

impl SpawnChildGuard {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn kill_now(&mut self) {
        if let Some(child) = self.0.take() {
            kill_and_reap_child(child);
        }
    }

    fn disarm(&mut self) -> Child {
        self.0.take().expect("spawn child already disarmed")
    }
}

impl Drop for SpawnChildGuard {
    fn drop(&mut self) {
        self.kill_now();
    }
}

/// Reads a single `\n`-terminated UTF-8 line from `reader` with a hard byte cap,
/// preserving any subsequent bytes already buffered in `reader`.
pub fn read_line_bounded<R: BufRead>(reader: &mut R, max_bytes: usize) -> Result<String, String> {
    let mut buf = Vec::with_capacity(256);
    loop {
        let available = reader
            .fill_buf()
            .map_err(|e| format!("hc hello 读取失败: {e}"))?;
        if available.is_empty() {
            if buf.is_empty() {
                return Err("hc hello 连接提前关闭（EOF）".into());
            }
            break;
        }
        if let Some(nl) = available.iter().position(|&b| b == b'\n') {
            let take = nl + 1;
            if buf.len().saturating_add(take) > max_bytes {
                return Err(format!("hc hello 响应行超过最大长度限制 ({max_bytes} bytes)"));
            }
            buf.extend_from_slice(&available[..take]);
            reader.consume(take);
            break;
        }
        if buf.len().saturating_add(available.len()) > max_bytes {
            return Err(format!("hc hello 响应行超过最大长度限制 ({max_bytes} bytes)"));
        }
        let len = available.len();
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    String::from_utf8(buf).map_err(|e| format!("hc hello 返回非 UTF-8: {e}"))
}

/// Runs the framed `hc connect` hello handshake with a strict timeout, bounded line length,
/// 256 KiB `BufReader` capacity, and guaranteed child kill+reap on any error or timeout.
pub fn perform_hello_handshake<W: Write, R: Read + Send + 'static>(
    mut stdin: W,
    stdout: R,
    child: Child,
    timeout: Duration,
    max_line_bytes: usize,
) -> Result<(W, BufReader<R>, Child, Value), String> {
    let mut guard = SpawnChildGuard::new(child);
    let hello = "{\"jsonrpc\":\"2.0\",\"id\":0,\"method\":\"hello\",\"params\":{\"framed\":true}}\n";
    stdin
        .write_all(hello.as_bytes())
        .map_err(|e| format!("hc hello 写入失败: {e}"))?;
    stdin
        .flush()
        .map_err(|e| format!("hc hello flush 失败: {e}"))?;

    let mut reader = BufReader::with_capacity(PTY_READER_BUF_CAPACITY, stdout);
    let (tx, rx) = mpsc::channel();
    thread::Builder::new()
        .name("hc-hello-read".into())
        .spawn(move || {
            let res = read_line_bounded(&mut reader, max_line_bytes);
            let _ = tx.send((reader, res));
        })
        .map_err(|e| format!("无法创建 hc hello 读取线程: {e}"))?;

    let (reader, line) = match rx.recv_timeout(timeout) {
        Ok((reader, Ok(line))) => (reader, line),
        Ok((_reader, Err(e))) => {
            drop(stdin);
            guard.kill_now();
            return Err(e);
        }
        Err(mpsc::RecvTimeoutError::Timeout) => {
            drop(stdin);
            guard.kill_now();
            return Err("hc hello 握手超时".into());
        }
        Err(mpsc::RecvTimeoutError::Disconnected) => {
            drop(stdin);
            guard.kill_now();
            return Err("hc hello 读取线程意外退出".into());
        }
    };

    let parsed: Value =
        serde_json::from_str(&line).map_err(|e| format!("hc hello 返回无效 JSON: {e}"))?;
    if let Some(err_msg) = parsed.pointer("/error/message").and_then(Value::as_str) {
        drop(stdin);
        guard.kill_now();
        return Err(err_msg.to_string());
    }

    Ok((stdin, reader, guard.disarm(), parsed))
}

fn handle_events_channel_close(
    events_channel: &mut Option<u32>,
    channel: u32,
    events_buf: &mut Vec<u8>,
    events_consumed: &mut usize,
) -> bool {
    if *events_channel != Some(channel) {
        return false;
    }
    *events_channel = None;
    events_buf.clear();
    *events_consumed = 0;
    true
}

struct SharedState {
    writer: mpsc::Sender<Vec<u8>>,
    child: Option<Child>,
    next_id: u64,
    replies: HashMap<u64, ReplyTarget>,
    events_channel: Option<u32>,
    events_channel_atomic: Arc<AtomicU32>,
    attachments: AttachmentBook<Option<Channel<InvokeResponseBody>>>,
    channel_dims: HashMap<u32, (u16, u16)>,
    preattached: HashMap<String, PreattachedChannel>,
    early: HashMap<u32, EarlyBuffer>,
    warm_pool: WarmShellPool,
    warm_hint: Option<WarmHint>,
    warm_refilling: bool,
    supports_automatic_input: bool,
    alive: bool,
}

impl Drop for SharedState {
    fn drop(&mut self) {
        if let Some(child) = self.child.take() {
            kill_and_reap_child(child);
        }
    }
}

impl SharedState {
    fn write_frame(&self, channel: u32, kind: u8, payload: &[u8]) -> Result<(), String> {
        if !self.alive {
            return Err("hc connect 已退出".into());
        }
        let bytes = encode_frame(channel, kind, payload);
        self.writer
            .send(bytes)
            .map_err(|_| "hc 写入线程已关闭".to_string())
    }
}

fn parse_size_event(msg: &Value) -> Option<SizeEvent> {
    if msg.get("method").and_then(Value::as_str) != Some("event") {
        return None;
    }
    if msg.pointer("/params/type").and_then(Value::as_str) != Some("size") {
        return None;
    }
    let terminal = msg
        .pointer("/params/terminal")
        .and_then(Value::as_str)?
        .trim();
    if terminal.is_empty() {
        return None;
    }
    let cols = msg
        .pointer("/params/data/cols")
        .and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
        .filter(|&c| c > 0)?;
    let rows = msg
        .pointer("/params/data/rows")
        .and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
        .filter(|&r| r > 0)?;
    Some(SizeEvent {
        terminal: terminal.to_string(),
        cols,
        rows,
    })
}

fn parse_event_lines_raw(buf: &mut Vec<u8>, bytes: &[u8]) -> (bool, bool, Vec<SizeEvent>) {
    buf.extend_from_slice(bytes);
    let mut consumed = 0usize;
    let mut emit_doc = false;
    let mut emit_terms = false;
    let mut size_events: Vec<SizeEvent> = Vec::new();
    for (i, b) in buf.iter().enumerate() {
        if *b != b'\n' {
            continue;
        }
        if let Ok(msg) = serde_json::from_slice::<Value>(&buf[consumed..i]) {
            match msg.get("method").and_then(Value::as_str) {
                Some("missed") => {
                    emit_doc = true;
                    emit_terms = true;
                }
                Some("event") => {
                    match msg.pointer("/params/type").and_then(Value::as_str) {
                        Some("doc") => emit_doc = true,
                        Some("size") => {
                            if let Some(ev) = parse_size_event(&msg) {
                                size_events.push(ev);
                            }
                        }
                        Some("created" | "restarted" | "finished" | "lost" | "removed" | "status" | "turn" | "labels") => {
                            emit_terms = true;
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        consumed = i + 1;
    }
    if consumed > 0 {
        buf.drain(..consumed);
    }
    if buf.len() > 2 * 1024 * 1024 {
        buf.clear();
    }
    (emit_doc, emit_terms, size_events)
}

fn process_event_lines(buf: &mut Vec<u8>, bytes: &[u8], app: &AppHandle) -> Vec<SizeEvent> {
    let (emit_doc, emit_terms, size_events) = parse_event_lines_raw(buf, bytes);
    emit_coalesced_local_term_events(
        app,
        crate::energy::LocalTermCoalescedEmit {
            doc_changed: emit_doc,
            terminals_changed: emit_terms,
        },
    );
    for ev in &size_events {
        let _ = app.emit("local-term://size", ev.clone());
    }
    size_events
}

fn process_event_lines_coalesced(
    buf: &mut Vec<u8>,
    bytes: &[u8],
    app: &AppHandle,
    coalescer: &mut crate::energy::LocalTermEventCoalescer,
) -> Vec<SizeEvent> {
    let (emit_doc, emit_terms, size_events) = parse_event_lines_raw(buf, bytes);
    let interval = crate::energy::LocalTermEventCoalescer::interval_for_visibility(
        crate::resources::window_visible(),
    );
    if let Some(emit) = coalescer.record(emit_doc, emit_terms, Instant::now(), interval) {
        emit_coalesced_local_term_events(app, emit);
    }
    for ev in &size_events {
        let _ = app.emit("local-term://size", ev.clone());
    }
    size_events
}

struct ClientHandle {
    state: Arc<Mutex<SharedState>>,
    app: AppHandle,
}

static SHUTDOWN_EPOCH: AtomicU64 = AtomicU64::new(0);

fn global_client() -> &'static Mutex<Option<Arc<ClientHandle>>> {
    static CLIENT: OnceLock<Mutex<Option<Arc<ClientHandle>>>> = OnceLock::new();
    CLIENT.get_or_init(|| Mutex::new(None))
}

fn spawn_mutex() -> &'static Mutex<()> {
    static SPAWN_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    SPAWN_LOCK.get_or_init(|| Mutex::new(()))
}

fn teardown_client_state(state: &Mutex<SharedState>) {
    let child = state.lock().ok().and_then(|mut s| {
        s.alive = false;
        s.events_channel = None;
        s.events_channel_atomic.store(0, Ordering::Release);
        s.child.take()
    });
    if let Some(c) = child {
        kill_and_reap_child(c);
    }
}

/// Ensures a live client exists in `slot` without EVER holding `slot`'s mutex across
/// `create_fn` (which spawns a subprocess and runs a handshake). Concurrent cold starts
/// serialize on `spawn_lock`, while readers/writers of `slot` never deadlock.
pub fn ensure_slot_without_holding_lock<T, F, A, D>(
    slot: &Mutex<Option<Arc<T>>>,
    spawn_lock: &Mutex<()>,
    shutdown_epoch: &AtomicU64,
    is_alive: A,
    create_fn: F,
    on_discard: D,
) -> Result<Arc<T>, String>
where
    A: Fn(&T) -> bool,
    F: FnOnce() -> Result<Arc<T>, String>,
    D: Fn(&T),
{
    {
        let mut guard = slot
            .lock()
            .map_err(|_| "local_term lock poisoned".to_string())?;
        if let Some(existing) = guard.as_ref() {
            if is_alive(existing) {
                return Ok(Arc::clone(existing));
            }
            *guard = None;
        }
    }

    let _spawn_guard = spawn_lock
        .lock()
        .map_err(|_| "local_term spawn lock poisoned".to_string())?;

    {
        let mut guard = slot
            .lock()
            .map_err(|_| "local_term lock poisoned".to_string())?;
        if let Some(existing) = guard.as_ref() {
            if is_alive(existing) {
                return Ok(Arc::clone(existing));
            }
            *guard = None;
        }
    }

    let epoch_before = shutdown_epoch.load(Ordering::Acquire);
    let created = create_fn()?;

    let mut guard = slot
        .lock()
        .map_err(|_| "local_term lock poisoned".to_string())?;
    if shutdown_epoch.load(Ordering::Acquire) != epoch_before {
        drop(guard);
        on_discard(&created);
        return Err("local_term 已关闭".into());
    }
    if let Some(existing) = guard.as_ref() {
        if is_alive(existing) {
            let winner = Arc::clone(existing);
            drop(guard);
            on_discard(&created);
            return Ok(winner);
        }
    }
    *guard = Some(Arc::clone(&created));
    Ok(created)
}

fn spawn_events_subscriber(sub_handle: Arc<ClientHandle>, delay: Option<Duration>) {
    let _ = thread::Builder::new()
        .name("hc-events-sub".into())
        .spawn(move || {
            let _ = set_current_thread_qos(QosClass::Utility);
            if let Some(wait) = delay {
                thread::sleep(wait);
            }
            let should_subscribe = sub_handle
                .state
                .lock()
                .ok()
                .is_some_and(|s| s.alive && s.events_channel.is_none());
            if !should_subscribe {
                return;
            }
            let Ok(res) = call_channel0(&sub_handle, "events.subscribe", json!({})) else {
                return;
            };
            let Some(ch) = res
                .get("channel")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .filter(|&c| c != 0)
            else {
                return;
            };
            let early = if let Ok(mut s) = sub_handle.state.lock() {
                if !s.alive {
                    return;
                }
                s.events_channel = Some(ch);
                s.events_channel_atomic.store(ch, Ordering::Release);
                let drained = s.early.remove(&ch).map(|b| b.frames).unwrap_or_default();
                let _ = s.write_frame(ch, KIND_CREDIT, &(1024u32 * 1024u32).to_le_bytes());
                drained
            } else {
                Vec::new()
            };
            if !early.is_empty() {
                let mut early_buf = Vec::new();
                let mut early_closed = false;
                for (k, bytes) in early {
                    if k == KIND_DATA {
                        let _ = process_event_lines(&mut early_buf, &bytes, &sub_handle.app);
                    } else if k == KIND_CLOSE {
                        early_closed = true;
                    }
                }
                if early_closed {
                    if let Ok(mut s) = sub_handle.state.lock() {
                        let mut dummy_consumed = 0usize;
                        if handle_events_channel_close(
                            &mut s.events_channel,
                            ch,
                            &mut early_buf,
                            &mut dummy_consumed,
                        ) {
                            s.events_channel_atomic.store(0, Ordering::Release);
                        }
                    }
                    let _ = sub_handle.app.emit("local-term://doc-changed", json!({}));
                    let _ = sub_handle
                        .app
                        .emit("local-term://terminals-changed", json!({}));
                }
            }
        });
}

fn emit_local_term_data(
    app: &AppHandle,
    id: String,
    bytes: Vec<u8>,
    sink: Option<Channel<InvokeResponseBody>>,
) {
    if bytes.is_empty() {
        return;
    }
    if let Some(ch) = sink {
        let _ = ch.send(InvokeResponseBody::Raw(bytes));
    } else {
        let _ = app.emit(
            "local-term://data",
            DataEvent {
                id,
                data: base64_encode(&bytes),
            },
        );
    }
}

fn spawn_client(app: &AppHandle) -> Result<Arc<ClientHandle>, String> {
    let hc_bin = crate::find_program_path("hc")
        .ok_or_else(|| "这台电脑没有安装 hc（herdr-core）".to_string())?;
    let mut cmd = Command::new(&hc_bin);
    cmd.arg("connect")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("无法启动 {} connect: {e}", hc_bin.display()))?;

    let stdin = match child.stdin.take() {
        Some(s) => s,
        None => {
            kill_and_reap_child(child);
            return Err("hc connect 没有 stdin".to_string());
        }
    };
    let stdout = match child.stdout.take() {
        Some(s) => s,
        None => {
            drop(stdin);
            kill_and_reap_child(child);
            return Err("hc connect 没有 stdout".to_string());
        }
    };

    let (stdin, mut reader, child, parsed) = perform_hello_handshake(
        stdin,
        stdout,
        child,
        HELLO_HANDSHAKE_TIMEOUT,
        MAX_HELLO_LINE_BYTES,
    )?;

    let supports_automatic_input = parsed
        .pointer("/result/features")
        .and_then(Value::as_array)
        .is_some_and(|features| {
            features
                .iter()
                .any(|f| f.as_str() == Some("automatic_input"))
        });

    let events_channel_atomic = Arc::new(AtomicU32::new(0));
    let (writer_tx, writer_rx) = mpsc::channel::<Vec<u8>>();
    let state = Arc::new(Mutex::new(SharedState {
        writer: writer_tx,
        child: Some(child),
        next_id: 1,
        replies: HashMap::new(),
        events_channel: None,
        events_channel_atomic: Arc::clone(&events_channel_atomic),
        attachments: AttachmentBook::default(),
        channel_dims: HashMap::new(),
        preattached: HashMap::new(),
        early: HashMap::new(),
        warm_pool: WarmShellPool::default(),
        warm_hint: None,
        warm_refilling: false,
        supports_automatic_input,
        alive: true,
    }));

    let writer_state = Arc::clone(&state);
    thread::Builder::new()
        .name("hc-framed-writer".into())
        .spawn(move || {
            let _ = set_current_thread_qos(QosClass::UserInteractive);
            let mut stdin = BufWriter::with_capacity(PTY_WRITER_BUF_CAPACITY, stdin);
            while let Ok(first) = writer_rx.recv() {
                if stdin.write_all(&first).is_err()
                    || writer_rx.try_iter().any(|more| stdin.write_all(&more).is_err())
                    || stdin.flush().is_err()
                {
                    if let Ok(mut s) = writer_state.lock() {
                        s.alive = false;
                    }
                    teardown_client_state(&writer_state);
                    break;
                }
            }
        })
        .map_err(|e| {
            teardown_client_state(&state);
            format!("无法创建 hc 写入线程: {e}")
        })?;
    let handle = Arc::new(ClientHandle {
        state: Arc::clone(&state),
        app: app.clone(),
    });

    let (frame_tx, frame_rx) = mpsc::channel::<(u32, u8, Vec<u8>)>();
    let app_clone = app.clone();
    let weak_handle = Arc::downgrade(&handle);
    let dispatch_state = Arc::clone(&state);
    thread::Builder::new()
        .name("hc-framed-dispatch".into())
        .spawn(move || {
            let state = dispatch_state;
            let _ = set_current_thread_qos(QosClass::UserInteractive);
            let mut apc_parsers: HashMap<u32, ChannelApcStream> = HashMap::new();
            let mut osc_throttles = OscTitleThrottleBook::default();
            let mut event_coalescer = crate::energy::LocalTermEventCoalescer::default();
            let mut events_buf: Vec<u8> = Vec::new();
            let mut events_consumed: usize = 0;
            while let Some((channel, kind, payload)) = recv_next_with_osc_and_event_flush(
                &frame_rx,
                &mut osc_throttles,
                OSC_ONLY_TITLE_MIN_INTERVAL,
                &mut event_coalescer,
                |due, throttles| {
                    let to_emit: Vec<(String, Vec<u8>, Option<Channel<InvokeResponseBody>>)> = {
                        let Ok(s) = state.lock() else {
                            return false;
                        };
                        let mut items = Vec::with_capacity(due.len());
                        for (ch, bytes) in due {
                            if let Some(att_id) = s.attachments.by_channel.get(&ch).cloned() {
                                let sink = s
                                    .attachments
                                    .by_id
                                    .get(&att_id)
                                    .and_then(|att| att.sink.clone());
                                items.push((att_id, bytes, sink));
                            } else {
                                // Channel was detached or replaced before its trailing OSC flush fired.
                                throttles.remove_channel(ch);
                            }
                        }
                        items
                    };
                    for (id, bytes, sink) in to_emit {
                        emit_local_term_data(&app_clone, id, bytes, sink);
                    }
                    true
                },
                |emit| emit_coalesced_local_term_events(&app_clone, emit),
            ) {
                if channel == 0 {
                    if kind == KIND_DATA {
                        if let Ok(msg) = serde_json::from_slice::<Value>(&payload) {
                            if let Some(id) = msg.get("id").and_then(Value::as_u64) {
                                let target = state.lock().ok().and_then(|mut s| s.replies.remove(&id));
                                if let Some(ReplyTarget::Channel0(tx)) = target {
                                    if let Some(err_obj) = msg.get("error").filter(|v| !v.is_null()) {
                                        let message = err_obj
                                            .get("message")
                                            .and_then(Value::as_str)
                                            .unwrap_or("core call failed")
                                            .to_string();
                                        let kind = err_obj
                                            .pointer("/data/kind")
                                            .and_then(Value::as_str)
                                            .map(ToString::to_string);
                                        let _ = tx.send(Err(RpcErr { kind, message }));
                                    } else {
                                        let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                                    }
                                }
                            }
                        }
                    }
                    continue;
                }

                // Lock-free events channel check (0 = none; channel != 0 here).
                let is_events = events_channel_atomic.load(Ordering::Acquire) == channel;
                if is_events {
                    if kind == KIND_CLOSE {
                        let closed = state.lock().ok().is_some_and(|mut s| {
                            let ok = handle_events_channel_close(
                                &mut s.events_channel,
                                channel,
                                &mut events_buf,
                                &mut events_consumed,
                            );
                            if ok {
                                s.events_channel_atomic.store(0, Ordering::Release);
                            }
                            ok
                        });
                        if closed {
                            let _ = event_coalescer.flush_now(Instant::now());
                            let _ = app_clone.emit("local-term://doc-changed", json!({}));
                            let _ = app_clone.emit("local-term://terminals-changed", json!({}));
                            if let Some(strong) = weak_handle.upgrade() {
                                spawn_events_subscriber(strong, Some(Duration::from_millis(250)));
                            }
                        }
                    } else if kind == KIND_DATA {
                        events_consumed += payload.len();
                        if events_consumed >= 256 * 1024 {
                            let ack = events_consumed as u32;
                            events_consumed = 0;
                            if let Ok(s) = state.lock() {
                                let _ = s.write_frame(channel, KIND_CREDIT, &ack.to_le_bytes());
                            }
                        }
                        let size_events = process_event_lines_coalesced(
                            &mut events_buf,
                            &payload,
                            &app_clone,
                            &mut event_coalescer,
                        );
                        if !size_events.is_empty() {
                            if let Ok(mut s) = state.lock() {
                                for ev in &size_events {
                                    let matching: Vec<u32> = s
                                        .attachments
                                        .by_id
                                        .values()
                                        .filter(|att| att.terminal == ev.terminal)
                                        .map(|att| att.channel)
                                        .collect();
                                    for ch in matching {
                                        s.channel_dims.insert(ch, (ev.cols, ev.rows));
                                    }
                                }
                            }
                        }
                    }
                    continue;
                }

                let raw_len = payload.len();
                let mut pending_close_osc: Option<Vec<u8>> = None;
                let (out_payload, auto_replies) = if kind == KIND_DATA {
                    let parser = apc_parsers.entry(channel).or_default();
                    let res = parser.push_owned(payload);
                    (res.out_bytes, res.auto_replies)
                } else {
                    if kind == KIND_CLOSE {
                        apc_parsers.remove(&channel);
                        pending_close_osc = osc_throttles.remove_channel(channel);
                    }
                    (payload, Vec::new())
                };

                enum Action {
                    EmitData(String, Vec<u8>, Option<Channel<InvokeResponseBody>>),
                    EmitClose(String, Option<Vec<u8>>, Option<Channel<InvokeResponseBody>>),
                    None,
                }
                // Single mutex acquisition per PTY frame (auto-replies, attachment lookup,
                // credit ack write, and early buffering all happen under one lock).
                let action = {
                    let Ok(mut s) = state.lock() else { break };
                    if !auto_replies.is_empty() {
                        let use_auto = s
                            .attachments
                            .by_channel
                            .get(&channel)
                            .and_then(|id| s.attachments.by_id.get(id))
                            .map(|a| a.automatic_input)
                            .unwrap_or_else(|| {
                                s.preattached
                                    .values()
                                    .find(|p| p.channel == channel)
                                    .is_some_and(|p| p.automatic_input)
                            });
                        let reply_kind = if use_auto {
                            KIND_AUTOMATIC_INPUT
                        } else {
                            KIND_DATA
                        };
                        for reply in &auto_replies {
                            let _ = s.write_frame(channel, reply_kind, reply);
                        }
                    }
                    if let Some(att_id) = s.attachments.by_channel.get(&channel).cloned() {
                        match kind {
                            KIND_DATA => {
                                let (credit_ack, sink) = s
                                    .attachments
                                    .by_id
                                    .get_mut(&att_id)
                                    .map(|att| {
                                        att.consumed += raw_len;
                                        let ack = if att.consumed >= CREDIT_ACK_STEP {
                                            let a = att.consumed;
                                            att.consumed = 0;
                                            Some(a)
                                        } else {
                                            None
                                        };
                                        (ack, att.sink.clone())
                                    })
                                    .unwrap_or((None, None));
                                if let Some(ack) = credit_ack {
                                    let _ = s.write_frame(
                                        channel,
                                        KIND_CREDIT,
                                        &(ack as u32).to_le_bytes(),
                                    );
                                }
                                if out_payload.is_empty() {
                                    Action::None
                                } else {
                                    let cur_dims = s.channel_dims.get(&channel).copied();
                                    match osc_throttles.process_chunk(
                                        channel,
                                        out_payload,
                                        cur_dims,
                                        Instant::now(),
                                        OSC_ONLY_TITLE_MIN_INTERVAL,
                                    ) {
                                        Some(bytes) => Action::EmitData(att_id, bytes, sink),
                                        None => Action::None,
                                    }
                                }
                            }
                            KIND_CLOSE => {
                                s.channel_dims.remove(&channel);
                                if let Some((closed_id, att)) = s.attachments.close_channel(channel) {
                                    Action::EmitClose(closed_id, pending_close_osc, att.sink)
                                } else {
                                    Action::None
                                }
                            }
                            _ => Action::None,
                        }
                    } else {
                        if kind == KIND_CLOSE {
                            s.channel_dims.remove(&channel);
                        }
                        if kind == KIND_CLOSE && s.warm_pool.remove_by_channel(channel).is_some() {
                            s.early.remove(&channel);
                            Action::None
                        } else {
                            let buf = s.early.entry(channel).or_default();
                            push_early_frame(buf, kind, out_payload, raw_len);
                            Action::None
                        }
                    }
                };

                match action {
                    Action::EmitData(id, bytes, sink) => {
                        emit_local_term_data(&app_clone, id, bytes, sink);
                    }
                    Action::EmitClose(id, pending_osc, sink) => {
                        if let Some(bytes) = pending_osc {
                            emit_local_term_data(&app_clone, id.clone(), bytes, sink.clone());
                        }
                        if let Some(ch) = sink {
                            let _ = ch.send(InvokeResponseBody::Raw(Vec::new()));
                        }
                        let _ = app_clone.emit("local-term://close", CloseEvent { id });
                    }
                    Action::None => {}
                }
            }

            if let Some(emit) = event_coalescer.flush_now(Instant::now()) {
                emit_coalesced_local_term_events(&app_clone, emit);
            }
            let pending_on_exit = osc_throttles.drain_all_pending();
            let (final_osc_emits, closed_entries, child_to_reap) = {
                if let Ok(mut s) = state.lock() {
                    s.alive = false;
                    let mut final_emits = Vec::with_capacity(pending_on_exit.len());
                    for (ch, bytes) in pending_on_exit {
                        if let Some(att_id) = s.attachments.by_channel.get(&ch).cloned() {
                            let sink = s
                                .attachments
                                .by_id
                                .get(&att_id)
                                .and_then(|att| att.sink.clone());
                            final_emits.push((att_id, bytes, sink));
                        }
                    }
                    for (_, target) in s.replies.drain() {
                        let ReplyTarget::Channel0(tx) = target;
                        let _ = tx.send(Err(RpcErr {
                            kind: None,
                            message: "hc connect 已断开".into(),
                        }));
                    }
                    s.events_channel = None;
                    s.events_channel_atomic.store(0, Ordering::Release);
                    s.preattached.clear();
                    s.early.clear();
                    s.channel_dims.clear();
                    let _ = s.warm_pool.drain_all();
                    s.warm_refilling = false;
                    (final_emits, s.attachments.clear_and_drain(), s.child.take())
                } else {
                    (Vec::new(), Vec::new(), None)
                }
            };
            for (id, bytes, sink) in final_osc_emits {
                emit_local_term_data(&app_clone, id, bytes, sink);
            }
            for (id, sink) in closed_entries {
                if let Some(ch) = sink {
                    let _ = ch.send(InvokeResponseBody::Raw(Vec::new()));
                }
                let _ = app_clone.emit("local-term://close", CloseEvent { id });
            }
            if let Some(strong) = weak_handle.upgrade() {
                if let Ok(mut slot) = global_client().lock() {
                    if slot.as_ref().is_some_and(|c| Arc::ptr_eq(c, &strong)) {
                        *slot = None;
                    }
                }
            }
            if let Some(c) = child_to_reap {
                kill_and_reap_child(c);
            }
        })
        .map_err(|e| {
            teardown_client_state(&state);
            format!("无法创建 hc 分发线程: {e}")
        })?;

    thread::Builder::new()
        .name("hc-framed-reader".into())
        .spawn(move || {
            let _ = set_current_thread_qos(QosClass::UserInteractive);
            let mut hdr = [0u8; HEADER_LEN];
            loop {
                if reader.read_exact(&mut hdr).is_err() {
                    break;
                }
                let (channel, kind, len) = decode_header(&hdr);
                if len > MAX_FRAMED_PAYLOAD_BYTES {
                    break;
                }
                let mut payload = vec![0u8; len];
                if len > 0 && reader.read_exact(&mut payload).is_err() {
                    break;
                }
                if kind == KIND_DATA && channel != 0 {
                    // Coalesce consecutive complete DATA frames already sitting in the 256 KiB BufReader
                    // on the same channel without blocking, reducing Tauri IPC & base64 chatter.
                    coalesce_buffered_data_frames(
                        &mut reader,
                        channel,
                        &mut payload,
                        PTY_COALESCE_CAP_BYTES,
                    );
                }
                if frame_tx.send((channel, kind, payload)).is_err() {
                    break;
                }
            }
        })
        .map_err(|e| {
            teardown_client_state(&state);
            format!("无法创建 hc 读取线程: {e}")
        })?;

    spawn_events_subscriber(Arc::clone(&handle), None);

    Ok(handle)
}

fn ensure_client(app: &AppHandle) -> Result<Arc<ClientHandle>, String> {
    ensure_slot_without_holding_lock(
        global_client(),
        spawn_mutex(),
        &SHUTDOWN_EPOCH,
        |existing| existing.state.lock().map(|s| s.alive).unwrap_or(false),
        || spawn_client(app),
        |discarded| teardown_client_state(&discarded.state),
    )
}

fn kill_standby_entry(client: &ClientHandle, entry: WarmShellEntry) {
    if let Ok(mut s) = client.state.lock() {
        s.early.remove(&entry.channel);
        let _ = s.write_frame(entry.channel, KIND_CLOSE, &[]);
    }
    let _ = call_channel0(
        client,
        "terminal.kill",
        json!({ "terminal": entry.terminal }),
    );
}

fn spawn_one_warm_shell(client: &ClientHandle) -> Option<WarmShellEntry> {
    let hint = client.state.lock().ok().and_then(|s| s.warm_hint.clone());
    let (cwd, cols, rows) = match hint {
        Some(h) if !h.cwd.is_empty() && Path::new(&h.cwd).is_dir() => (h.cwd, h.cols, h.rows),
        _ => (expand_local_cwd(None).ok()?, 120u16, 36u16),
    };
    let mut labels = serde_json::Map::new();
    labels.insert(STANDBY_LABEL_KEY.into(), json!(STANDBY_LABEL_VAL));
    let mut params = serde_json::Map::new();
    params.insert("cwd".into(), json!(cwd));
    params.insert("size".into(), json!({ "cols": cols, "rows": rows }));
    params.insert("keep".into(), json!(false));
    params.insert("no_parent".into(), json!(true));
    params.insert("no_notify".into(), json!(true));
    params.insert("labels".into(), Value::Object(labels));
    let shell = std::env::var("SHELL").unwrap_or_default();
    if let Some(shell_env) = crate::pty_termios::build_bare_zsh_ttyctl_env(&shell) {
        params.insert("env".into(), json!(shell_env));
    }
    let res = call_channel0(client, "terminal.run", Value::Object(params)).ok()?;
    let terminal = res
        .get("address")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?
        .to_string();
    let ret_cwd = res
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or(cwd);
    let ret_cols = res
        .get("cols")
        .and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
        .unwrap_or(cols);
    let ret_rows = res
        .get("rows")
        .and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok())
        .unwrap_or(rows);

    let att_res = match call_channel0(
        client,
        "terminal.attach",
        json!({
            "terminal": terminal,
            "cols": ret_cols,
            "rows": ret_rows,
            "history": PREATTACH_HISTORY_LINES,
            "observe": false,
        }),
    ) {
        Ok(v) => v,
        Err(_) => {
            let _ = call_channel0(client, "terminal.kill", json!({ "terminal": terminal }));
            return None;
        }
    };
    let Some(channel) = att_res
        .get("channel")
        .and_then(Value::as_u64)
        .and_then(|v| u32::try_from(v).ok())
    else {
        let _ = call_channel0(client, "terminal.kill", json!({ "terminal": terminal }));
        return None;
    };
    let att_auto_input = att_res
        .get("automatic_input")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let automatic_input = {
        let Ok(s) = client.state.lock() else {
            let _ = call_channel0(client, "terminal.kill", json!({ "terminal": terminal }));
            return None;
        };
        if !s.alive {
            return None;
        }
        let _ = s.write_frame(channel, KIND_CREDIT, &INITIAL_CREDIT_BYTES.to_le_bytes());
        s.supports_automatic_input && att_auto_input
    };
    Some(WarmShellEntry {
        terminal,
        channel,
        cwd: ret_cwd,
        cols: ret_cols,
        rows: ret_rows,
        automatic_input,
        created_at: Instant::now(),
    })
}

fn spawn_warm_pool_refill(client: Arc<ClientHandle>) {
    if !crate::energy::should_allow_warm_pool_refill(
        crate::resources::window_visible(),
        crate::energy::is_memory_pressured(),
    ) {
        return;
    }
    let should_start = {
        let Ok(mut s) = client.state.lock() else {
            return;
        };
        let now = Instant::now();
        let needs_hint_cwd = s
            .warm_hint
            .as_ref()
            .is_some_and(|h| !h.cwd.is_empty() && !s.warm_pool.has_fresh_for_cwd(&h.cwd, now));
        if !s.alive || s.warm_refilling || (!s.warm_pool.needs_refill(now) && !needs_hint_cwd) {
            return;
        }
        s.warm_refilling = true;
        true
    };
    if !should_start {
        return;
    }
    let _ = thread::Builder::new()
        .name("hc-warm-pool".into())
        .spawn(move || {
            // Utility QoS keeps warm shell refills fast on Apple Silicon without competing with UserInteractive UI.
            let _ = set_current_thread_qos(QosClass::Utility);
            const MAX_REFILL_PASSES: usize = 2;
            for _pass in 0..MAX_REFILL_PASSES {
                for _ in 0..WARM_POOL_TARGET {
                    let (alive, expired, need_more) = {
                        let Ok(mut s) = client.state.lock() else {
                            break;
                        };
                        let now = Instant::now();
                        let expired = s.warm_pool.prune_expired(now);
                        let needs_hint_cwd = s
                            .warm_hint
                            .as_ref()
                            .is_some_and(|h| !h.cwd.is_empty() && !s.warm_pool.has_fresh_for_cwd(&h.cwd, now));
                        let need = s.alive && (s.warm_pool.needs_refill(now) || needs_hint_cwd);
                        (s.alive, expired, need)
                    };
                    for old in expired {
                        kill_standby_entry(&client, old);
                    }
                    if !alive || !need_more {
                        break;
                    }
                    let Some(entry) = spawn_one_warm_shell(&client) else {
                        break;
                    };
                    let overflow = {
                        let Ok(mut s) = client.state.lock() else {
                            kill_standby_entry(&client, entry);
                            break;
                        };
                        if !s.alive {
                            Some(entry)
                        } else {
                            s.warm_pool.push(entry)
                        }
                    };
                    if let Some(evicted) = overflow {
                        kill_standby_entry(&client, evicted);
                    }
                }
                // Re-check once if warm_hint changed mid-refill so a newly selected workspace CWD is never missed.
                let needs_another_pass = {
                    let Ok(mut s) = client.state.lock() else {
                        break;
                    };
                    let now = Instant::now();
                    let still_needs_hint = s
                        .warm_hint
                        .as_ref()
                        .is_some_and(|h| !h.cwd.is_empty() && !s.warm_pool.has_fresh_for_cwd(&h.cwd, now));
                    if s.alive && (s.warm_pool.needs_refill(now) || still_needs_hint) {
                        true
                    } else {
                        s.warm_refilling = false;
                        false
                    }
                };
                if !needs_another_pass {
                    return;
                }
            }
            if let Ok(mut s) = client.state.lock() {
                s.warm_refilling = false;
            }
        });
}

pub fn warmup(app: &AppHandle) {
    let app = app.clone();
    let _ = thread::Builder::new()
        .name("hc-warmup".into())
        .spawn(move || {
            let _ = set_current_thread_qos(QosClass::Utility);
            if let Ok(client) = ensure_client(&app) {
                spawn_warm_pool_refill(client);
            }
        });
}

#[tauri::command]
pub async fn local_term_set_warm_hint(
    app: AppHandle,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let c = clamp_cols(cols);
    let r = clamp_rows(rows);
    tauri::async_runtime::spawn_blocking(move || {
        let Ok(resolved_cwd) = expand_local_cwd(cwd.as_deref()) else {
            return Ok(());
        };
        let Ok(client) = ensure_client(&app) else {
            return Ok(());
        };
        let next_hint = WarmHint::new(resolved_cwd, c, r);
        let should_refill = if let Ok(mut s) = client.state.lock() {
            let changed = s.warm_hint.as_ref() != Some(&next_hint);
            s.warm_hint = Some(next_hint.clone());
            changed || !s.warm_pool.has_fresh_for_cwd(&next_hint.cwd, Instant::now())
        } else {
            false
        };
        if should_refill {
            spawn_warm_pool_refill(client);
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

fn expand_local_cwd(raw: Option<&str>) -> Result<String, String> {
    let trimmed = raw.map(str::trim).unwrap_or("");
    let path = if trimmed.is_empty() {
        crate::home_dir().ok_or_else(|| "无法确定本机主目录".to_string())?
    } else if trimmed == "~" {
        crate::home_dir().ok_or_else(|| "无法确定本机主目录".to_string())?
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| {
        if cfg!(windows) {
            trimmed.strip_prefix("~\\")
        } else {
            None
        }
    }) {
        crate::home_dir()
            .ok_or_else(|| "无法确定本机主目录".to_string())?
            .join(rest)
    } else {
        PathBuf::from(trimmed)
    };
    let canon = std::fs::canonicalize(&path).map_err(|_| format!("本地文件夹不存在: {}", path.display()))?;
    if !canon.is_dir() {
        return Err(format!("目标不是文件夹: {}", canon.display()));
    }
    Ok(canon.to_string_lossy().into_owned())
}

fn call_channel0_rpc(client: &ClientHandle, method: &str, params: Value) -> Result<Value, RpcErr> {
    let (tx, rx) = mpsc::channel();
    let req_id = {
        let mut s = client
            .state
            .lock()
            .map_err(|_| RpcErr {
                kind: None,
                message: "hc state lock poisoned".to_string(),
            })?;
        if !s.alive {
            return Err(RpcErr {
                kind: None,
                message: "hc connect 已退出".into(),
            });
        }
        let id = s.next_id;
        s.next_id += 1;
        s.replies.insert(id, ReplyTarget::Channel0(tx));
        let payload = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .map_err(|e| RpcErr {
            kind: None,
            message: e.to_string(),
        })?;
        if let Err(err) = s.write_frame(0, KIND_DATA, &payload) {
            s.replies.remove(&id);
            return Err(RpcErr {
                kind: None,
                message: err,
            });
        }
        id
    };
    match rx.recv_timeout(std::time::Duration::from_secs(8)) {
        Ok(res) => res,
        Err(_) => {
            if let Ok(mut s) = client.state.lock() {
                s.replies.remove(&req_id);
            }
            Err(RpcErr {
                kind: None,
                message: format!("{method}: 等待 hc 响应超时"),
            })
        }
    }
}

fn call_channel0(client: &ClientHandle, method: &str, params: Value) -> Result<Value, String> {
    call_channel0_rpc(client, method, params).map_err(|e| e.message)
}

#[tauri::command]
pub async fn local_term_create_shell(
    app: AppHandle,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    display: Option<Value>,
    space_name: Option<String>,
    space_id: Option<String>,
    tab_id: Option<String>,
    argv: Option<Vec<String>>,
) -> Result<LocalCreateShellResult, String> {
    let c = clamp_cols(cols);
    let r = clamp_rows(rows);
    let sanitized_display = sanitize_display(display.as_ref());
    tauri::async_runtime::spawn_blocking(move || {
        let resolved_cwd = expand_local_cwd(cwd.as_deref())?;
        let client = ensure_client(&app)?;

        // Fast path: claim a pre-warmed idle shell from the Warm Standby PTY Pool (<5ms).
        if should_use_warm_pool(argv.as_deref()) {
            let (claimed_opt, expired) = {
                let mut s = client
                    .state
                    .lock()
                    .map_err(|_| "hc state lock poisoned".to_string())?;
                s.warm_hint = Some(WarmHint::new(resolved_cwd.clone(), c, r));
                s.warm_pool.claim_for_cwd(&resolved_cwd, Instant::now())
            };
            if !expired.is_empty() {
                let cleanup_client = Arc::clone(&client);
                let _ = thread::Builder::new()
                    .name("hc-warm-prune".into())
                    .spawn(move || {
                        let _ = set_current_thread_qos(QosClass::Background);
                        for old in expired {
                            kill_standby_entry(&cleanup_client, old);
                        }
                    });
            }
            if let Some(warm) = claimed_opt {
                let needs_cd = warm.cwd != resolved_cwd;
                let cd_cmd = if needs_cd {
                    build_standby_cd_command(&warm.cwd, &resolved_cwd)
                } else {
                    None
                };
                if !needs_cd || cd_cmd.is_some() {
                    let claim_labels = build_claim_labels(
                        space_name.as_deref(),
                        space_id.as_deref(),
                        tab_id.as_deref(),
                    );
                    if call_channel0(
                        &client,
                        "terminal.label",
                        json!({
                            "terminal": warm.terminal,
                            "labels": claim_labels,
                        }),
                    )
                    .is_ok()
                    {
                        // Enable crash/reboot recovery asynchronously so Cmd+T returns after 1 single local RTT.
                        let keep_client = Arc::clone(&client);
                        let keep_term = warm.terminal.clone();
                        let _ = thread::Builder::new()
                            .name("hc-warm-keep".into())
                            .spawn(move || {
                                let _ = set_current_thread_qos(QosClass::Background);
                                let _ = call_channel0(
                                    &keep_client,
                                    "terminal.keep",
                                    json!({ "terminal": keep_term, "keep": true }),
                                );
                            });
                        let mut pre_cols = warm.cols;
                        let mut pre_rows = warm.rows;
                        if let Ok(mut s) = client.state.lock() {
                            if let Some(ref d) = sanitized_display {
                                if let Ok(bytes) = serde_json::to_vec(d) {
                                    let _ = s.write_frame(warm.channel, KIND_FACTS, &bytes);
                                }
                            }
                            if let Some(ref cmd) = cd_cmd {
                                // Drop stale home-dir prompt frames buffered before cd && clear,
                                // and resize BEFORE running cd && clear so the fresh prompt renders at (c, r).
                                s.early.remove(&warm.channel);
                                if (c, r) != (warm.cols, warm.rows) {
                                    let size = encode_resize_payload(c, r);
                                    let _ = s.write_frame(warm.channel, KIND_RESIZE, &size);
                                    pre_cols = c;
                                    pre_rows = r;
                                }
                                let _ = s.write_frame(warm.channel, KIND_DATA, cmd.as_bytes());
                            } else if (c, r) != (warm.cols, warm.rows)
                                && s.early.get(&warm.channel).is_none_or(|b| b.frames.is_empty())
                            {
                                let size = encode_resize_payload(c, r);
                                let _ = s.write_frame(warm.channel, KIND_RESIZE, &size);
                                pre_cols = c;
                                pre_rows = r;
                            }
                            s.preattached.insert(
                                warm.terminal.clone(),
                                PreattachedChannel {
                                    channel: warm.channel,
                                    cols: pre_cols,
                                    rows: pre_rows,
                                    automatic_input: warm.automatic_input,
                                    created_at: Instant::now(),
                                },
                            );
                        }
                        spawn_warm_pool_refill(Arc::clone(&client));
                        return Ok(LocalCreateShellResult {
                            terminal: warm.terminal,
                            cwd: resolved_cwd,
                            cols: pre_cols,
                            rows: pre_rows,
                        });
                    }
                    // Label claim failed (standby shell may have exited): clean it up and fall through to cold spawn.
                    kill_standby_entry(&client, warm);
                } else {
                    // Unsafe control chars in cwd prevented standby cd; return entry to pool and cold-spawn.
                    let overflow = client
                        .state
                        .lock()
                        .ok()
                        .and_then(|mut s| s.warm_pool.push(warm));
                    if let Some(evicted) = overflow {
                        kill_standby_entry(&client, evicted);
                    }
                }
            }
            // Refill pool in background after miss or fallback so subsequent Cmd+T/Cmd+D hits fast path.
            spawn_warm_pool_refill(Arc::clone(&client));
        }

        let mut params = serde_json::Map::new();
        params.insert("cwd".into(), json!(resolved_cwd));
        params.insert("size".into(), json!({ "cols": c, "rows": r }));
        params.insert("keep".into(), json!(true));
        params.insert("no_parent".into(), json!(true));
        let mut labels = serde_json::Map::new();
        let shell = std::env::var("SHELL").unwrap_or_default();
        if let Some(args) = argv.filter(|v| !v.is_empty()) {
            labels.insert("pocket.launcher".into(), json!(args[0]));
            let launch = crate::agent_pty::wrap_interactive(args, cfg!(windows), &shell)?;
            params.insert("argv".into(), json!(launch));
        }
        if let Some(shell_env) = crate::pty_termios::build_bare_zsh_ttyctl_env(&shell) {
            params.insert("env".into(), json!(shell_env));
        }
        if let Some(sp) = space_name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            labels.insert("where".into(), json!(sp));
        }
        if let Some(sid) = space_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            labels.insert("herdr.space".into(), json!(sid));
        }
        if let Some(tid) = tab_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            labels.insert("herdr.tab".into(), json!(tid));
        }
        if !labels.is_empty() {
            params.insert("labels".into(), Value::Object(labels));
        }
        if let Some(ref d) = sanitized_display {
            params.insert("display".into(), d.clone());
        }

        let res = call_channel0(&client, "terminal.run", Value::Object(params))?;
        let terminal = res
            .get("address")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| "hc terminal.run 缺少 address".to_string())?
            .to_string();
        let ret_cwd = res
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
            .unwrap_or(resolved_cwd);
        let ret_cols = res
            .get("cols")
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .unwrap_or(c);
        let ret_rows = res
            .get("rows")
            .and_then(Value::as_u64)
            .and_then(|v| u16::try_from(v).ok())
            .unwrap_or(r);

        // Immediately attach before startup shells/fastfetch emit Kitty APC sequences or prompt bytes.
        let mut attach_params = serde_json::Map::new();
        attach_params.insert("terminal".into(), json!(terminal));
        attach_params.insert("cols".into(), json!(ret_cols));
        attach_params.insert("rows".into(), json!(ret_rows));
        attach_params.insert("history".into(), json!(PREATTACH_HISTORY_LINES));
        attach_params.insert("observe".into(), json!(false));
        if let Some(d) = sanitized_display {
            attach_params.insert("display".into(), d);
        }
        if let Ok(att_res) = call_channel0(&client, "terminal.attach", Value::Object(attach_params)) {
            if let Some(ch) = att_res
                .get("channel")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
            {
                let att_cols = att_res
                    .pointer("/terminal/cols")
                    .and_then(Value::as_u64)
                    .and_then(|v| u16::try_from(v).ok())
                    .unwrap_or(ret_cols);
                let att_rows = att_res
                    .pointer("/terminal/rows")
                    .and_then(Value::as_u64)
                    .and_then(|v| u16::try_from(v).ok())
                    .unwrap_or(ret_rows);
                let att_auto_input = att_res
                    .get("automatic_input")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if let Ok(mut s) = client.state.lock() {
                    let automatic_input = s.supports_automatic_input && att_auto_input;
                    let stale_keys: Vec<String> = s
                        .preattached
                        .iter()
                        .filter(|(_, p)| p.created_at.elapsed() >= Duration::from_secs(30))
                        .map(|(k, _)| k.clone())
                        .collect();
                    for k in stale_keys {
                        if let Some(old) = s.preattached.remove(&k) {
                            s.early.remove(&old.channel);
                            let _ = s.write_frame(old.channel, KIND_CLOSE, &[]);
                        }
                    }
                    if let Some(old) = s.preattached.insert(
                        terminal.clone(),
                        PreattachedChannel {
                            channel: ch,
                            cols: att_cols,
                            rows: att_rows,
                            automatic_input,
                            created_at: Instant::now(),
                        },
                    ) {
                        s.early.remove(&old.channel);
                        let _ = s.write_frame(old.channel, KIND_CLOSE, &[]);
                    }
                    let _ = s.write_frame(ch, KIND_CREDIT, &INITIAL_CREDIT_BYTES.to_le_bytes());
                }
            }
        }

        Ok(LocalCreateShellResult {
            terminal,
            cwd: ret_cwd,
            cols: ret_cols,
            rows: ret_rows,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_term_attach(
    app: AppHandle,
    id: String,
    terminal: String,
    cols: u16,
    rows: u16,
    history: u32,
    focused: Option<bool>,
    display: Option<Value>,
    on_data: Channel<InvokeResponseBody>,
) -> Result<LocalAttachResult, String> {
    let c = clamp_cols(cols);
    let r = clamp_rows(rows);
    let initial_focus = u8::from(focused.unwrap_or(true));
    let sanitized_display = sanitize_display(display.as_ref());
    let sink_for_live = Some(on_data.clone());
    let sink_for_early = Some(on_data);
    tauri::async_runtime::spawn_blocking(move || {
        let client = ensure_client(&app)?;

        let adopted = {
            let mut s = client
                .state
                .lock()
                .map_err(|_| "hc state lock poisoned".to_string())?;
            if let Some(pre) = s.preattached.remove(&terminal) {
                if pre.created_at.elapsed() < Duration::from_secs(30) {
                    if !s.alive {
                        s.early.remove(&pre.channel);
                        return Err("hc connect 已退出".into());
                    }
                    let pre_raw_bytes = s
                        .early
                        .get(&pre.channel)
                        .map(|b| b.raw_bytes)
                        .unwrap_or(0);
                    let ack_now = (pre_raw_bytes >= CREDIT_ACK_STEP).then_some(pre_raw_bytes);
                    let consumed = if ack_now.is_some() { 0 } else { pre_raw_bytes };
                    let writer = s.writer.clone();
                    let alive = s.alive;
                    let write_credit = |ch: u32| -> Result<(), String> {
                        if !alive {
                            return Err("hc connect 已退出".into());
                        }
                        if let Some(ack) = ack_now {
                            writer
                                .send(encode_frame(ch, KIND_CREDIT, &(ack as u32).to_le_bytes()))
                                .map_err(|_| "hc 写入线程已关闭".to_string())?;
                        }
                        Ok(())
                    };
                    let state_ref = &mut *s;
                    let registered = state_ref.attachments.register_with_credit(
                        id.clone(),
                        Attachment {
                            terminal: terminal.clone(),
                            channel: pre.channel,
                            consumed,
                            automatic_input: pre.automatic_input,
                            sink: sink_for_live.clone(),
                        },
                        &mut state_ref.early,
                        write_credit,
                    )?;
                    let drained = registered.early_frames;
                    if let Some(old_ch) = registered.replaced_channel {
                        s.channel_dims.remove(&old_ch);
                        let _ = s.write_frame(old_ch, KIND_CLOSE, &[]);
                    }
                    if let Some(ref d) = sanitized_display {
                        if let Ok(bytes) = serde_json::to_vec(d) {
                            let _ = s.write_frame(pre.channel, KIND_FACTS, &bytes);
                        }
                    }
                    let plan = resolve_preattached_adopt_plan(
                        pre.cols,
                        pre.rows,
                        c,
                        r,
                        !drained.is_empty(),
                    );
                    if plan.send_resize_now {
                        let size = encode_resize_payload(plan.ret_cols, plan.ret_rows);
                        let _ = s.write_frame(pre.channel, KIND_RESIZE, &size);
                    }
                    let (ret_cols, ret_rows) = (plan.ret_cols, plan.ret_rows);
                    s.channel_dims.insert(pre.channel, (ret_cols, ret_rows));
                    let _ = s.write_frame(pre.channel, KIND_FOCUS, &[initial_focus]);
                    Some((pre.channel, ret_cols, ret_rows, drained))
                } else {
                    s.early.remove(&pre.channel);
                    let _ = s.write_frame(pre.channel, KIND_CLOSE, &[]);
                    None
                }
            } else {
                None
            }
        };

        let (channel, ret_cols, ret_rows, early_frames) = if let Some(hit) = adopted {
            hit
        } else {
            let mut params = serde_json::Map::new();
            params.insert("terminal".into(), json!(terminal));
            params.insert("cols".into(), json!(c));
            params.insert("rows".into(), json!(r));
            params.insert("history".into(), json!(history.min(MAX_ATTACH_HISTORY_LINES)));
            params.insert("observe".into(), json!(false));
            if let Some(d) = sanitized_display {
                params.insert("display".into(), d);
            }

            let res = call_channel0(&client, "terminal.attach", Value::Object(params))?;
            let channel = res
                .get("channel")
                .and_then(Value::as_u64)
                .and_then(|v| u32::try_from(v).ok())
                .ok_or_else(|| "hc terminal.attach 缺少 channel".to_string())?;
            let ret_cols = res
                .pointer("/terminal/cols")
                .and_then(Value::as_u64)
                .and_then(|v| u16::try_from(v).ok())
                .unwrap_or(c);
            let ret_rows = res
                .pointer("/terminal/rows")
                .and_then(Value::as_u64)
                .and_then(|v| u16::try_from(v).ok())
                .unwrap_or(r);
            let att_auto_input = res
                .get("automatic_input")
                .and_then(Value::as_bool)
                .unwrap_or(false);

            let early_frames = {
                let mut s = client
                    .state
                    .lock()
                    .map_err(|_| "hc state lock poisoned".to_string())?;
                let automatic_input = s.supports_automatic_input && att_auto_input;
                let writer = s.writer.clone();
                let alive = s.alive;
                let write_credit = |ch: u32| -> Result<(), String> {
                    if !alive {
                        return Err("hc connect 已退出".into());
                    }
                    writer
                        .send(encode_frame(
                            ch,
                            KIND_CREDIT,
                            &INITIAL_CREDIT_BYTES.to_le_bytes(),
                        ))
                        .map_err(|_| "hc 写入线程已关闭".to_string())
                };
                let state_ref = &mut *s;
                let registered = state_ref.attachments.register_with_credit(
                    id.clone(),
                    Attachment {
                        terminal: terminal.clone(),
                        channel,
                        consumed: 0,
                        automatic_input,
                        sink: sink_for_live,
                    },
                    &mut state_ref.early,
                    write_credit,
                )?;
                let drained = registered.early_frames;
                if let Some(old_ch) = registered.replaced_channel {
                    s.channel_dims.remove(&old_ch);
                    let _ = s.write_frame(old_ch, KIND_CLOSE, &[]);
                }
                s.channel_dims.insert(channel, (ret_cols, ret_rows));
                let _ = s.write_frame(channel, KIND_FOCUS, &[initial_focus]);
                drained
            };
            (channel, ret_cols, ret_rows, early_frames)
        };

        let (coalesced_chunks, closed) =
            coalesce_early_frames(early_frames, PTY_COALESCE_CAP_BYTES);
        for payload in coalesced_chunks {
            if let Some(ref ch) = sink_for_early {
                let _ = ch.send(InvokeResponseBody::Raw(payload));
            } else {
                let _ = client.app.emit(
                    "local-term://data",
                    DataEvent {
                        id: id.clone(),
                        data: base64_encode(&payload),
                    },
                );
            }
        }
        if closed {
            let removed = client
                .state
                .lock()
                .ok()
                .is_some_and(|mut s| s.attachments.remove_if_channel(&id, channel).is_some());
            if removed {
                if let Some(ref ch) = sink_for_early {
                    let _ = ch.send(InvokeResponseBody::Raw(Vec::new()));
                }
                let _ = client.app.emit("local-term://close", CloseEvent { id });
            }
        }

        Ok(LocalAttachResult {
            channel,
            cols: ret_cols,
            rows: ret_rows,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_term_input(id: String, data: String) -> Result<(), String> {
    if data.is_empty() {
        return Ok(());
    }
    let client = {
        let guard = global_client()
            .lock()
            .map_err(|_| "local_term lock poisoned".to_string())?;
        guard
            .as_ref()
            .cloned()
            .ok_or_else(|| "本地终端未连接".to_string())?
    };
    let s = client
        .state
        .lock()
        .map_err(|_| "hc state lock poisoned".to_string())?;
    let ch = s
        .attachments
        .by_id
        .get(&id)
        .map(|a| a.channel)
        .ok_or_else(|| "本地终端通道已关闭".to_string())?;
    s.write_frame(ch, KIND_DATA, data.as_bytes())
}

#[tauri::command]
pub async fn local_term_resize(
    id: String,
    cols: u16,
    rows: u16,
    display: Option<Value>,
) -> Result<(), String> {
    let c = clamp_cols(cols);
    let r = clamp_rows(rows);
    let sanitized_display = sanitize_display(display.as_ref());
    let client = {
        let guard = global_client()
            .lock()
            .map_err(|_| "local_term lock poisoned".to_string())?;
        guard
            .as_ref()
            .cloned()
            .ok_or_else(|| "本地终端未连接".to_string())?
    };
    let mut s = client
        .state
        .lock()
        .map_err(|_| "hc state lock poisoned".to_string())?;
    let Some(ch) = s.attachments.by_id.get(&id).map(|a| a.channel) else {
        return Ok(());
    };
    if let Some(d) = sanitized_display {
        if let Ok(bytes) = serde_json::to_vec(&d) {
            s.write_frame(ch, KIND_FACTS, &bytes)?;
        }
    }
    s.channel_dims.insert(ch, (c, r));
    let size = encode_resize_payload(c, r);
    s.write_frame(ch, KIND_RESIZE, &size)
}

#[tauri::command]
pub async fn local_term_focus(id: String, focused: bool) -> Result<(), String> {
    let client = {
        let Ok(guard) = global_client().lock() else {
            return Ok(());
        };
        match guard.as_ref().cloned() {
            Some(c) => c,
            None => return Ok(()),
        }
    };
    let s = client
        .state
        .lock()
        .map_err(|_| "hc state lock poisoned".to_string())?;
    let Some(ch) = s.attachments.by_id.get(&id).map(|a| a.channel) else {
        return Ok(());
    };
    s.write_frame(ch, KIND_FOCUS, &[u8::from(focused)])
}

#[tauri::command]
pub async fn local_term_auto_input(id: String, data: String) -> Result<(), String> {
    if data.is_empty() {
        return Ok(());
    }
    let client = {
        let guard = global_client()
            .lock()
            .map_err(|_| "local_term lock poisoned".to_string())?;
        guard
            .as_ref()
            .cloned()
            .ok_or_else(|| "本地终端未连接".to_string())?
    };
    let s = client
        .state
        .lock()
        .map_err(|_| "hc state lock poisoned".to_string())?;
    let att = s
        .attachments
        .by_id
        .get(&id)
        .ok_or_else(|| "本地终端通道已关闭".to_string())?;
    let ch = att.channel;
    let kind = if att.automatic_input {
        KIND_AUTOMATIC_INPUT
    } else {
        KIND_DATA
    };
    s.write_frame(ch, kind, data.as_bytes())
}

fn normalize_hc_key_alias(key: &str) -> Option<String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return None;
    }
    let low = trimmed.to_ascii_lowercase();
    let alias = match low.as_str() {
        "enter" | "return" => "enter",
        "esc" | "escape" => "esc",
        "up" => "up",
        "down" => "down",
        "left" => "left",
        "right" => "right",
        "tab" => "tab",
        "shift+tab" => "shift+tab",
        "shift+enter" => "shift+enter",
        "backspace" => "backspace",
        "space" => "space",
        "ctrl+c" => "ctrl+c",
        "ctrl+d" => "ctrl+d",
        "ctrl+l" => "ctrl+l",
        "ctrl+o" => "ctrl+o",
        "ctrl+t" => "ctrl+t",
        "f2" => "f2",
        "shift+f2" => "shift+f2",
        "alt+m" => "alt+m",
        "alt+enter" => "alt+enter",
        _ if key.chars().count() == 1 => return Some(key.to_string()),
        _ => return None,
    };
    Some(alias.to_string())
}

fn encode_key_alias_bytes(key: &str) -> Option<Vec<u8>> {
    let low = key.trim().to_ascii_lowercase();
    let seq: &[u8] = match low.as_str() {
        "enter" | "return" => b"\r",
        "esc" | "escape" => b"\x1b",
        "up" => b"\x1b[A",
        "down" => b"\x1b[B",
        "right" => b"\x1b[C",
        "left" => b"\x1b[D",
        "tab" => b"\t",
        "shift+tab" => b"\x1b[Z",
        "shift+enter" | "alt+enter" => b"\x1b\r",
        "backspace" => b"\x7f",
        "space" => b" ",
        "ctrl+c" => b"\x03",
        "ctrl+d" => b"\x04",
        "ctrl+l" => b"\x0c",
        "ctrl+o" => b"\x0f",
        "ctrl+t" => b"\x14",
        "q" => b"q",
        "f2" => b"\x1bOQ",
        "shift+f2" => b"\x1b[1;2Q",
        "alt+m" => b"\x1bm",
        _ if key.chars().count() == 1 => return Some(key.as_bytes().to_vec()),
        _ => return None,
    };
    Some(seq.to_vec())
}

#[tauri::command]
pub async fn local_term_keys(terminal: String, keys: Vec<String>) -> Result<(), String> {
    let target = terminal.trim().to_string();
    if target.is_empty() || keys.is_empty() || keys.len() > 32 {
        return Err("terminal 与 keys 参数不合法".into());
    }

    let mut raw_bytes: Vec<u8> = Vec::new();
    let mut mapped_aliases: Vec<String> = Vec::with_capacity(keys.len());
    for k in &keys {
        let alias = normalize_hc_key_alias(k)
            .ok_or_else(|| format!("不支持的按键：{k}"))?;
        let bytes = encode_key_alias_bytes(&alias)
            .ok_or_else(|| format!("不支持的按键：{k}"))?;
        mapped_aliases.push(alias);
        raw_bytes.extend_from_slice(&bytes);
    }

    // Fast path: write raw VT bytes directly onto an active/preattached channel (<0.2ms, zero CLI fork).
    let client_opt = global_client()
        .lock()
        .ok()
        .and_then(|g| g.as_ref().cloned());
    if let Some(client) = client_opt {
        if let Ok(s) = client.state.lock() {
            if let Some(att) = s.attachments.by_id.values().find(|a| a.terminal == target) {
                if s.write_frame(att.channel, KIND_DATA, &raw_bytes).is_ok() {
                    return Ok(());
                }
            } else if let Some(pre) = s.preattached.get(&target) {
                if s.write_frame(pre.channel, KIND_DATA, &raw_bytes).is_ok() {
                    return Ok(());
                }
            }
        }
    }

    // Fallback when terminal has no local stream attachment open yet: invoke local `hc keys`.
    tauri::async_runtime::spawn_blocking(move || {
        let hc_bin = crate::find_program_path("hc")
            .ok_or_else(|| "这台电脑没有安装 hc（herdr-core）".to_string())?;
        let mut cmd = Command::new(&hc_bin);
        cmd.arg("keys").arg(&target).args(&mapped_aliases);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd.output().map_err(|e| format!("hc keys 执行失败: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "hc keys 返回非零状态".into()
            } else {
                err
            });
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_term_interrupt(terminal: String) -> Result<String, String> {
    let target = terminal.trim().to_string();
    if target.is_empty() {
        return Err("terminal 不能为空".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let hc_bin = crate::find_program_path("hc")
            .ok_or_else(|| "这台电脑没有安装 hc（herdr-core）".to_string())?;
        let mut cmd = Command::new(&hc_bin);
        cmd.args(["interrupt", &target, "--json", "--timeout", "1"]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let out = cmd
            .output()
            .map_err(|e| format!("hc interrupt 执行失败: {e}"))?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "hc interrupt 失败".into()
            } else {
                err
            });
        }
        let stdout = String::from_utf8_lossy(&out.stdout);
        if let Ok(v) = serde_json::from_str::<Value>(stdout.trim()) {
            for k in ["outcome", "result", "message", "status", "state"] {
                if let Some(s) = v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()) {
                    return Ok(s.to_string());
                }
            }
        }
        Ok(stdout.trim().chars().take(300).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_term_sanitize_shell_termios(
    app: AppHandle,
    terminal: String,
    manual_reset: Option<bool>,
) -> Result<Value, String> {
    let target = terminal.trim().to_string();
    if target.is_empty() {
        return Err("terminal 不能为空".into());
    }
    let allow_manual_reseed = manual_reset.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let client = ensure_client(&app)?;
        let info = call_channel0(&client, "terminal.get", json!({ "terminal": target }))?;
        if info.get("state").and_then(Value::as_str) == Some("finished") {
            return Ok(json!({ "status": "skipped_no_tty" }));
        }
        let Some(root_pid) = info
            .get("pid")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok())
            .filter(|&p| p > 1)
        else {
            return Ok(json!({ "status": "skipped_no_tty" }));
        };
        let fg_pid = info
            .pointer("/foreground/pid")
            .and_then(Value::as_u64)
            .and_then(|v| u32::try_from(v).ok());
        let fg_argv0 = info
            .pointer("/foreground/argv/0")
            .and_then(Value::as_str)
            .unwrap_or("");
        let fg_argv1 = info.pointer("/foreground/argv/1").and_then(Value::as_str);

        // Hard guard: NEVER touch termios unless hc confirms the bare interactive shell itself
        // (and not a child TUI or intermediate `/bin/sh -ic`) is currently in the foreground.
        let confirmed_bare_shell = fg_pid == Some(root_pid)
            && crate::pty_termios::is_shell_program_name(fg_argv0)
            && fg_argv1 != Some("-ic");
        if !confirmed_bare_shell {
            return Ok(json!({ "status": "skipped_foreground_busy" }));
        }

        let res = crate::pty_termios::sanitize_pty_termios_for_shell_pid(root_pid);
        let mut shell_reseeded = false;
        // Explicit user-initiated "Reset Terminal" ONLY (automatic path strictly injects 0 bytes):
        // reseed legacy pre-upgrade shells without `ttyctl -f` so ZLE's cached `shttyinfo` never
        // flips `OPOST` back to 0 on the next command. Send leading `\x03` first (after `ISIG=1`
        // is restored) with a brief settle window so any unsent prompt draft or `dquote>` continuation
        // is cleanly aborted without executing and without kernel `TCIFLUSH` dropping the reseed line.
        const MANUAL_RESEED_INTR_SETTLE_MS: u64 = 35;
        if allow_manual_reseed
            && matches!(
                res,
                crate::pty_termios::TermiosSanitizeResult::Restored { .. }
                    | crate::pty_termios::TermiosSanitizeResult::AlreadyHealthy { .. }
            )
        {
            if let Some(reseed_cmd) =
                crate::pty_termios::build_manual_shell_tty_reseed_command(fg_argv0)
            {
                let write_to_target = |bytes: &[u8]| -> bool {
                    if let Ok(s) = client.state.lock() {
                        if let Some(att) = s.attachments.by_id.values().find(|a| a.terminal == target)
                        {
                            return s.write_frame(att.channel, KIND_DATA, bytes).is_ok();
                        } else if let Some(pre) = s.preattached.get(&target) {
                            return s.write_frame(pre.channel, KIND_DATA, bytes).is_ok();
                        }
                    }
                    false
                };
                if crate::pty_termios::is_shell_foreground_pgrp_live(root_pid) {
                    let raw = reseed_cmd.as_bytes();
                    if raw.first() == Some(&0x03) {
                        if write_to_target(&raw[..1]) {
                            thread::sleep(Duration::from_millis(MANUAL_RESEED_INTR_SETTLE_MS));
                            if crate::pty_termios::is_shell_foreground_pgrp_live(root_pid)
                                && write_to_target(&raw[1..])
                            {
                                shell_reseeded = true;
                            }
                        }
                    } else if write_to_target(raw) {
                        shell_reseeded = true;
                    }
                }
            }
        }
        let mut val = serde_json::to_value(res).map_err(|e| e.to_string())?;
        if let Some(obj) = val.as_object_mut() {
            obj.insert("shell_reseeded".into(), json!(shell_reseeded));
        }
        Ok(val)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_term_kill(app: AppHandle, terminal: String) -> Result<(), String> {
    let target = terminal.trim().to_string();
    if target.is_empty() {
        return Err("terminal 不能为空".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let client = ensure_client(&app)?;
        call_channel0(&client, "terminal.kill", json!({ "terminal": target }))?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_herdr_doc_get(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let client = ensure_client(&app)?;
        let res = call_channel0(&client, "doc.get", json!({ "name": "herdr-app" }))?;
        Ok(json!({
            "value": res.get("value").cloned().unwrap_or(Value::Null),
            "version": res.get("version").and_then(Value::as_u64).unwrap_or(0),
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_herdr_doc_set(app: AppHandle, value: Value, version: u64) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let client = ensure_client(&app)?;
        match call_channel0_rpc(
            &client,
            "doc.set",
            json!({ "name": "herdr-app", "value": value, "version": version }),
        ) {
            Ok(res) => Ok(json!({
                "ok": true,
                "version": res.get("version").and_then(Value::as_u64).unwrap_or(version + 1),
            })),
            Err(err)
                if err.kind.as_deref() == Some("conflict")
                    || err.message.to_ascii_lowercase().contains("conflict") =>
            {
                let fresh = call_channel0(&client, "doc.get", json!({ "name": "herdr-app" }))
                    .unwrap_or_else(|_| json!({ "value": Value::Null, "version": 0 }));
                Ok(json!({
                    "ok": false,
                    "conflict": true,
                    "value": fresh.get("value").cloned().unwrap_or(Value::Null),
                    "version": fresh.get("version").and_then(Value::as_u64).unwrap_or(0),
                }))
            }
            Err(err) => Err(err.message),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn local_term_detach(id: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let client = {
            let Ok(guard) = global_client().lock() else {
                return;
            };
            guard.as_ref().cloned()
        };
        let Some(client) = client else { return };
        if let Ok(mut s) = client.state.lock() {
            if let Some(att) = s.attachments.detach_by_id(&id) {
                s.channel_dims.remove(&att.channel);
                let _ = s.write_frame(att.channel, KIND_CLOSE, &[]);
            }
        };
    })
    .await
    .map_err(|e| e.to_string())
}

/// Reclaims idle standby shells and trims large in-memory terminal images under hard memory
/// pressure so background shells and cached Kitty/iTerm2 frames do not pin RAM.
pub fn drain_warm_pool_on_pressure() {
    let drained_entries = global_client()
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .and_then(|client| {
            client.state.lock().ok().map(|mut s| {
                let drained = s.warm_pool.drain_all();
                for entry in &drained {
                    s.early.remove(&entry.channel);
                }
                (client.clone(), drained)
            })
        });
    if let Some((client, drained)) = drained_entries {
        if !drained.is_empty() {
            let _ = thread::Builder::new()
                .name("hc-warm-drain".into())
                .spawn(move || {
                    let _ = set_current_thread_qos(QosClass::Background);
                    for entry in drained {
                        kill_standby_entry(&client, entry);
                    }
                });
        }
    }
    let _ = trim_mem_term_images(MEM_TERM_IMAGE_PRESSURE_MAX_BYTES);
}

pub fn shutdown() {
    SHUTDOWN_EPOCH.fetch_add(1, Ordering::AcqRel);
    let client = global_client()
        .lock()
        .ok()
        .and_then(|mut g| g.take());
    if let Some(client) = client {
        let had_standby = client
            .state
            .lock()
            .ok()
            .map(|mut s| {
                let drained = s.warm_pool.drain_all();
                for entry in &drained {
                    s.early.remove(&entry.channel);
                    let _ = s.write_frame(entry.channel, KIND_CLOSE, &[]);
                    let id = s.next_id;
                    s.next_id += 1;
                    if let Ok(payload) = serde_json::to_vec(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "method": "terminal.kill",
                        "params": { "terminal": entry.terminal },
                    })) {
                        let _ = s.write_frame(0, KIND_DATA, &payload);
                    }
                }
                !drained.is_empty()
            })
            .unwrap_or(false);
        if had_standby {
            // Best-effort flush window for fire-and-forget kill frames without blocking
            // shutdown for 8s per standby shell if hc is slow or unresponsive.
            thread::sleep(Duration::from_millis(40));
        }
        teardown_client_state(&client.state);
    }
}

const BLOCKED_IMAGE_COMPONENTS: [&str; 5] = [".ssh", ".gnupg", ".aws", ".kube", "keychains"];
const MAX_LOCAL_IMAGE_BYTES: u64 = 128 * 1024 * 1024;
const IMAGE_STAGE_DIR_NAME: &str = "herdr-pocket-term-img";
const MAX_MEM_TERM_IMAGES: usize = 64;
const MAX_MEM_TERM_BYTES: usize = 128 * 1024 * 1024;
const MEM_TERM_IMAGE_PRESSURE_MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_SINGLE_APC_BYTES: usize = 96 * 1024 * 1024;

struct MemTermImage {
    mime: &'static str,
    data: Arc<Vec<u8>>,
    last_used: u64,
}

#[derive(Default)]
struct MemTermImageCache {
    entries: HashMap<u64, MemTermImage>,
    total_bytes: usize,
    tick: u64,
}

fn mem_image_cache() -> &'static Mutex<MemTermImageCache> {
    static CACHE: OnceLock<Mutex<MemTermImageCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(MemTermImageCache::default()))
}

#[cfg(test)]
pub(crate) static MEM_IMAGE_TEST_LOCK: Mutex<()> = Mutex::new(());

static NEXT_MEM_IMAGE_ID: AtomicU64 = AtomicU64::new(1);

pub fn insert_mem_image(mime: &'static str, data: Vec<u8>) -> Option<u64> {
    if data.is_empty() || data.len() > MAX_MEM_TERM_BYTES {
        return None;
    }
    let len = data.len();
    let mut cache = mem_image_cache().lock().ok()?;
    while cache.entries.len() >= MAX_MEM_TERM_IMAGES || cache.total_bytes + len > MAX_MEM_TERM_BYTES {
        let Some((&lru_id, _)) = cache.entries.iter().min_by_key(|(_, v)| v.last_used) else {
            break;
        };
        if let Some(removed) = cache.entries.remove(&lru_id) {
            cache.total_bytes = cache.total_bytes.saturating_sub(removed.data.len());
        }
    }
    cache.tick = cache.tick.wrapping_add(1);
    let last_used = cache.tick;
    let id = NEXT_MEM_IMAGE_ID.fetch_add(1, Ordering::Relaxed);
    cache.total_bytes += len;
    cache.entries.insert(
        id,
        MemTermImage {
            mime,
            data: Arc::new(data),
            last_used,
        },
    );
    Some(id)
}

pub fn get_mem_image(id: u64) -> Option<(&'static str, Arc<Vec<u8>>)> {
    let mut cache = mem_image_cache().lock().ok()?;
    cache.tick = cache.tick.wrapping_add(1);
    let tick = cache.tick;
    let entry = cache.entries.get_mut(&id)?;
    entry.last_used = tick;
    Some((entry.mime, Arc::clone(&entry.data)))
}

/// Evicts oldest LRU in-memory terminal images until `total_bytes <= max_bytes`.
pub fn trim_mem_term_images(max_bytes: usize) -> usize {
    let Ok(mut cache) = mem_image_cache().lock() else {
        return 0;
    };
    let mut reclaimed = 0usize;
    while cache.total_bytes > max_bytes {
        let Some((&lru_id, _)) = cache.entries.iter().min_by_key(|(_, v)| v.last_used) else {
            break;
        };
        if let Some(removed) = cache.entries.remove(&lru_id) {
            let len = removed.data.len();
            cache.total_bytes = cache.total_bytes.saturating_sub(len);
            reclaimed = reclaimed.saturating_add(len);
        }
    }
    reclaimed
}

const fn make_b64_decode_table() -> [u8; 256] {
    let mut t = [0xffu8; 256];
    let mut i = b'A';
    while i <= b'Z' {
        t[i as usize] = i - b'A';
        i += 1;
    }
    let mut i = b'a';
    while i <= b'z' {
        t[i as usize] = 26 + (i - b'a');
        i += 1;
    }
    let mut i = b'0';
    while i <= b'9' {
        t[i as usize] = 52 + (i - b'0');
        i += 1;
    }
    t[b'+' as usize] = 62;
    t[b'/' as usize] = 63;
    t[b'=' as usize] = 0xfd;
    t[b' ' as usize] = 0xfe;
    t[b'\t' as usize] = 0xfe;
    t[b'\r' as usize] = 0xfe;
    t[b'\n' as usize] = 0xfe;
    t
}

static B64_DECODE_TABLE: [u8; 256] = make_b64_decode_table();

pub fn base64_decode(input: &[u8]) -> Option<Vec<u8>> {
    if input.is_empty() {
        return Some(Vec::new());
    }
    let mut out = Vec::with_capacity((input.len() / 4) * 3 + 3);
    let mut i = 0usize;
    while i + 4 <= input.len() {
        let a = B64_DECODE_TABLE[input[i] as usize];
        let b = B64_DECODE_TABLE[input[i + 1] as usize];
        let c = B64_DECODE_TABLE[input[i + 2] as usize];
        let d = B64_DECODE_TABLE[input[i + 3] as usize];
        if (a | b | c | d) < 64 {
            let v = ((a as u32) << 18) | ((b as u32) << 12) | ((c as u32) << 6) | (d as u32);
            out.push((v >> 16) as u8);
            out.push((v >> 8) as u8);
            out.push(v as u8);
            i += 4;
        } else {
            break;
        }
    }
    let mut buf = [0u8; 4];
    let mut count = 0usize;
    let mut saw_pad = false;
    while i < input.len() {
        let code = B64_DECODE_TABLE[input[i] as usize];
        i += 1;
        if code == 0xfe {
            continue;
        }
        if code == 0xff {
            return None;
        }
        if code == 0xfd {
            saw_pad = true;
            if count == 0 || count == 1 {
                return None;
            }
            if count == 2 {
                let mut rest_pads = 1usize;
                while i < input.len() {
                    let c = B64_DECODE_TABLE[input[i] as usize];
                    i += 1;
                    if c == 0xfe {
                        continue;
                    }
                    if c == 0xfd && rest_pads < 2 {
                        rest_pads += 1;
                    } else {
                        return None;
                    }
                }
                if rest_pads != 2 {
                    return None;
                }
                out.push((buf[0] << 2) | (buf[1] >> 4));
                return Some(out);
            }
            if count == 3 {
                while i < input.len() {
                    let c = B64_DECODE_TABLE[input[i] as usize];
                    i += 1;
                    if c != 0xfe {
                        return None;
                    }
                }
                out.push((buf[0] << 2) | (buf[1] >> 4));
                out.push((buf[1] << 4) | (buf[2] >> 2));
                return Some(out);
            }
            continue;
        }
        if saw_pad {
            return None;
        }
        buf[count] = code;
        count += 1;
        if count == 4 {
            let v = ((buf[0] as u32) << 18)
                | ((buf[1] as u32) << 12)
                | ((buf[2] as u32) << 6)
                | (buf[3] as u32);
            out.push((v >> 16) as u8);
            out.push((v >> 8) as u8);
            out.push(v as u8);
            count = 0;
        }
    }
    match count {
        0 => Some(out),
        1 => None,
        2 => {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            Some(out)
        }
        3 => {
            out.push((buf[0] << 2) | (buf[1] >> 4));
            out.push((buf[1] << 4) | (buf[2] >> 2));
            Some(out)
        }
        _ => unreachable!(),
    }
}

/// Wraps raw Kitty `f=32` (RGBA) or `f=24` (RGB) pixels into a 122-byte
/// `BITMAPV4HEADER` top-down 32-bit `BI_BITFIELDS` RGBA BMP with zero compression cost.
pub fn build_bmp_v4_from_pixels(
    width: u32,
    height: u32,
    format: u32,
    pixels: &[u8],
) -> Option<Vec<u8>> {
    if width == 0 || height == 0 || width > 16384 || height > 16384 {
        return None;
    }
    let pixel_count = (width as usize).checked_mul(height as usize)?;
    let bmp_data_len = pixel_count.checked_mul(4)?;
    let total_len = 122usize.checked_add(bmp_data_len)?;
    if total_len > MAX_MEM_TERM_BYTES {
        return None;
    }
    let total_u32 = u32::try_from(total_len).ok()?;
    let data_u32 = u32::try_from(bmp_data_len).ok()?;
    let width_i32 = i32::try_from(width).ok()?;
    let neg_height_i32 = i32::try_from(height).ok()?.checked_neg()?;

    match format {
        32 => {
            if pixels.len() < bmp_data_len {
                return None;
            }
        }
        24 => {
            let rgb_len = pixel_count.checked_mul(3)?;
            if pixels.len() < rgb_len {
                return None;
            }
        }
        _ => return None,
    }

    let mut out = vec![0u8; 122];
    out[0] = b'B';
    out[1] = b'M';
    out[2..6].copy_from_slice(&total_u32.to_le_bytes());
    out[10..14].copy_from_slice(&122u32.to_le_bytes());
    out[14..18].copy_from_slice(&108u32.to_le_bytes());
    out[18..22].copy_from_slice(&width_i32.to_le_bytes());
    out[22..26].copy_from_slice(&neg_height_i32.to_le_bytes());
    out[26..28].copy_from_slice(&1u16.to_le_bytes());
    out[28..30].copy_from_slice(&32u16.to_le_bytes());
    out[30..34].copy_from_slice(&3u32.to_le_bytes());
    out[34..38].copy_from_slice(&data_u32.to_le_bytes());
    out[38..42].copy_from_slice(&2835i32.to_le_bytes());
    out[42..46].copy_from_slice(&2835i32.to_le_bytes());
    out[54..58].copy_from_slice(&0x0000_00ffu32.to_le_bytes());
    out[58..62].copy_from_slice(&0x0000_ff00u32.to_le_bytes());
    out[62..66].copy_from_slice(&0x00ff_0000u32.to_le_bytes());
    out[66..70].copy_from_slice(&0xff00_0000u32.to_le_bytes());
    // Bytes 70..122 stay 0 (LCS_CALIBRATED_RGB = 0) so macOS ImageIO, WebKit, and Chromium all preserve alpha.

    out.reserve(bmp_data_len);
    if format == 32 {
        out.extend_from_slice(&pixels[..bmp_data_len]);
    } else {
        let rgb_len = pixel_count * 3;
        for px in pixels[..rgb_len].chunks_exact(3) {
            out.extend_from_slice(&[px[0], px[1], px[2], 255]);
        }
    }
    Some(out)
}

fn has_blocked_component(path: &Path) -> bool {
    path.components().any(|comp| {
        let name = comp.as_os_str().to_string_lossy().to_lowercase();
        BLOCKED_IMAGE_COMPONENTS.contains(&name.as_str())
    })
}

fn canonical_temp_roots() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![std::env::temp_dir()];
    #[cfg(unix)]
    {
        candidates.push(PathBuf::from("/tmp"));
        candidates.push(PathBuf::from("/private/tmp"));
        candidates.push(PathBuf::from("/var/folders"));
        candidates.push(PathBuf::from("/private/var/folders"));
    }
    let mut roots: Vec<PathBuf> = Vec::with_capacity(candidates.len());
    for cand in candidates {
        let resolved = std::fs::canonicalize(&cand).unwrap_or(cand);
        if !roots.iter().any(|r| r == &resolved) {
            roots.push(resolved);
        }
    }
    roots
}

fn is_inside_or_equal_any_root(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|r| path.starts_with(r))
}

fn is_strictly_inside_any_root(path: &Path, roots: &[PathBuf]) -> bool {
    roots.iter().any(|r| path != r && path.starts_with(r))
}

fn has_kitty_temp_marker(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|name| name.contains("tty-graphics-protocol"))
}

pub fn is_temp_path(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    if path.as_os_str().to_string_lossy().contains('\0') {
        return false;
    }
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    if path.file_name().is_none() || has_blocked_component(path) {
        return false;
    }

    let roots = canonical_temp_roots();
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return false;
            }
            let Some(parent) = path.parent() else {
                return false;
            };
            let Ok(canon_parent) = std::fs::canonicalize(parent) else {
                return false;
            };
            if has_blocked_component(&canon_parent)
                || !is_inside_or_equal_any_root(&canon_parent, &roots)
            {
                return false;
            }
            let Ok(canon) = std::fs::canonicalize(path) else {
                return false;
            };
            !has_blocked_component(&canon) && is_strictly_inside_any_root(&canon, &roots)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // Walk up to the deepest existing ancestor to ensure no symlinked parent
            // redirects outside the allowed canonical temp roots.
            let mut cursor = path.parent();
            while let Some(ancestor) = cursor {
                match std::fs::canonicalize(ancestor) {
                    Ok(canon_ancestor) => {
                        return !has_blocked_component(&canon_ancestor)
                            && is_inside_or_equal_any_root(&canon_ancestor, &roots);
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        cursor = ancestor.parent();
                    }
                    Err(_) => return false,
                }
            }
            false
        }
        Err(_) => false,
    }
}

enum TempUnlinkTarget {
    Remove(PathBuf),
    AlreadyGone,
    Rejected,
}

fn resolve_kitty_temp_unlink_target(raw_path: &Path) -> TempUnlinkTarget {
    if !is_temp_path(raw_path) || !has_kitty_temp_marker(raw_path) {
        return TempUnlinkTarget::Rejected;
    }
    let (Some(parent), Some(file_name)) = (raw_path.parent(), raw_path.file_name()) else {
        return TempUnlinkTarget::Rejected;
    };
    let roots = canonical_temp_roots();
    let canon_parent = match std::fs::canonicalize(parent) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return TempUnlinkTarget::AlreadyGone;
        }
        Err(_) => return TempUnlinkTarget::Rejected,
    };
    if has_blocked_component(&canon_parent)
        || !is_inside_or_equal_any_root(&canon_parent, &roots)
    {
        return TempUnlinkTarget::Rejected;
    }
    let target = canon_parent.join(file_name);
    match std::fs::symlink_metadata(&target) {
        Ok(meta) if !meta.file_type().is_symlink() && meta.is_file() => {
            let Ok(canon_target) = std::fs::canonicalize(&target) else {
                return TempUnlinkTarget::Rejected;
            };
            if canon_target == target
                && !has_blocked_component(&canon_target)
                && is_strictly_inside_any_root(&canon_target, &roots)
            {
                TempUnlinkTarget::Remove(target)
            } else {
                TempUnlinkTarget::Rejected
            }
        }
        Ok(_) => TempUnlinkTarget::Rejected,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => TempUnlinkTarget::AlreadyGone,
        Err(_) => TempUnlinkTarget::Rejected,
    }
}

#[derive(Debug, Default)]
pub struct ApcProcessResult {
    pub out_bytes: Vec<u8>,
    pub auto_replies: Vec<Vec<u8>>,
}

struct ParsedKittyHeader<'a> {
    action: Option<&'a str>,
    format: Option<u32>,
    medium: Option<&'a str>,
    compression: Option<&'a str>,
    more: bool,
    width: Option<u32>,
    height: Option<u32>,
    id: Option<u32>,
    image_number: Option<u32>,
    data_size: Option<usize>,
    data_offset: Option<usize>,
    quiet: u8,
}

fn parse_kitty_header(raw_header: &[u8]) -> ParsedKittyHeader<'_> {
    let mut parsed = ParsedKittyHeader {
        action: None,
        format: None,
        medium: None,
        compression: None,
        more: false,
        width: None,
        height: None,
        id: None,
        image_number: None,
        data_size: None,
        data_offset: None,
        quiet: 0,
    };
    let Ok(header_str) = std::str::from_utf8(raw_header) else {
        return parsed;
    };
    for part in header_str.split(',') {
        if part.is_empty() {
            continue;
        }
        let Some((k, v)) = part.split_once('=') else {
            continue;
        };
        match k {
            "a" => parsed.action = Some(v),
            "f" => parsed.format = v.parse::<u32>().ok(),
            "t" => parsed.medium = Some(v),
            "o" => parsed.compression = Some(v),
            "m" => parsed.more = v == "1",
            "s" => parsed.width = v.parse::<u32>().ok(),
            "v" => parsed.height = v.parse::<u32>().ok(),
            "i" => parsed.id = v.parse::<u32>().ok(),
            "I" => parsed.image_number = v.parse::<u32>().ok(),
            "S" => parsed.data_size = v.parse::<usize>().ok(),
            "O" => parsed.data_offset = v.parse::<usize>().ok(),
            "q" => parsed.quiet = match v { "1" => 1, "2" => 2, _ => 0 },
            _ => {}
        }
    }
    parsed
}

struct ActiveChunkUpload {
    action: String,
    id: Option<u32>,
    image_number: Option<u32>,
    first_header: Vec<u8>,
    format: Option<u32>,
    medium: Option<String>,
    compression: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    data_size: Option<usize>,
    data_offset: Option<usize>,
    quiet: u8,
    passthrough: bool,
    raw_chunks: Vec<Vec<u8>>,
    payload_parts: Vec<Vec<u8>>,
    total_raw_bytes: usize,
}

fn format_kitty_reply(id: Option<u32>, image_number: Option<u32>, status: &str) -> Option<Vec<u8>> {
    match (id, image_number) {
        (Some(i), Some(n)) => Some(format!("\x1b_Gi={i},I={n};{status}\x1b\\").into_bytes()),
        (Some(i), None) => Some(format!("\x1b_Gi={i};{status}\x1b\\").into_bytes()),
        (None, Some(n)) => Some(format!("\x1b_GI={n};{status}\x1b\\").into_bytes()),
        (None, None) => None,
    }
}

fn slice_payload_range(
    mut bytes: Vec<u8>,
    data_offset: Option<usize>,
    data_size: Option<usize>,
) -> Option<Vec<u8>> {
    let offset = data_offset.unwrap_or(0);
    if offset > bytes.len() {
        return None;
    }
    let avail = bytes.len() - offset;
    let take_len = data_size.unwrap_or(avail).min(avail);
    if take_len == 0 || take_len > MAX_MEM_TERM_BYTES {
        return None;
    }
    if offset == 0 && take_len == bytes.len() {
        return Some(bytes);
    }
    let end = offset + take_len;
    bytes.copy_within(offset..end, 0);
    bytes.truncate(take_len);
    Some(bytes)
}

fn decompress_kitty_zlib(bytes: &[u8]) -> Option<Vec<u8>> {
    let cap = (MAX_MEM_TERM_BYTES + 1) as u64;
    let mut out = Vec::new();
    let mut z = flate2::read::ZlibDecoder::new(bytes).take(cap);
    if z.read_to_end(&mut out).is_ok() && !out.is_empty() && out.len() <= MAX_MEM_TERM_BYTES {
        return Some(out);
    }
    out.clear();
    let mut raw_deflate = flate2::read::DeflateDecoder::new(bytes).take(cap);
    if raw_deflate.read_to_end(&mut out).is_ok() && !out.is_empty() && out.len() <= MAX_MEM_TERM_BYTES {
        return Some(out);
    }
    None
}

#[cfg(unix)]
fn normalize_shm_cstr(raw: &str) -> Option<std::ffi::CString> {
    let trimmed = raw.trim_end_matches('\0').trim();
    let bare = trimmed.strip_prefix('/').unwrap_or(trimmed);
    if bare.is_empty() || bare.len() > 255 || bare.contains('/') || bare.contains('\0') {
        return None;
    }
    std::ffi::CString::new(format!("/{bare}")).ok()
}

#[cfg(unix)]
fn probe_and_unlink_shm(raw: &str) -> bool {
    let Some(cstr) = normalize_shm_cstr(raw) else {
        return false;
    };
    let fd = unsafe { libc::shm_open(cstr.as_ptr(), libc::O_RDONLY, 0) };
    if fd < 0 {
        return false;
    }
    unsafe {
        libc::close(fd);
        libc::shm_unlink(cstr.as_ptr());
    }
    true
}

#[cfg(unix)]
fn read_and_unlink_shm(
    raw: &str,
    data_offset: Option<usize>,
    data_size: Option<usize>,
) -> Option<Vec<u8>> {
    let cstr = normalize_shm_cstr(raw)?;
    let fd = unsafe { libc::shm_open(cstr.as_ptr(), libc::O_RDONLY, 0) };
    if fd < 0 {
        return None;
    }
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    let stat_ok = unsafe { libc::fstat(fd, &mut st) } == 0;
    let file_len = if stat_ok {
        usize::try_from(st.st_size).ok()
    } else {
        None
    };
    let Some(file_len) = file_len.filter(|&n| n > 0 && n <= MAX_MEM_TERM_BYTES) else {
        unsafe {
            libc::close(fd);
            libc::shm_unlink(cstr.as_ptr());
        }
        return None;
    };
    let offset = data_offset.unwrap_or(0);
    if offset >= file_len {
        unsafe {
            libc::close(fd);
            libc::shm_unlink(cstr.as_ptr());
        }
        return None;
    }
    let avail = file_len - offset;
    let take_len = data_size.unwrap_or(avail).min(avail);
    if take_len == 0 || take_len > MAX_MEM_TERM_BYTES {
        unsafe {
            libc::close(fd);
            libc::shm_unlink(cstr.as_ptr());
        }
        return None;
    }
    let ptr = unsafe {
        libc::mmap(
            std::ptr::null_mut(),
            file_len,
            libc::PROT_READ,
            libc::MAP_SHARED,
            fd,
            0,
        )
    };
    let out = if ptr != libc::MAP_FAILED {
        let mapped = unsafe { std::slice::from_raw_parts(ptr as *const u8, file_len) };
        let copied = mapped[offset..offset + take_len].to_vec();
        unsafe {
            libc::munmap(ptr, file_len);
        }
        Some(copied)
    } else {
        None
    };
    unsafe {
        libc::close(fd);
        libc::shm_unlink(cstr.as_ptr());
    }
    out
}

#[derive(Default)]
pub struct ChannelApcStream {
    pending_prefix: Vec<u8>,
    utf8_rem: u8,
    in_apc: bool,
    apc_prefix: Vec<u8>,
    apc_buf: Vec<u8>,
    apc_passthrough: bool,
    chunked: Option<ActiveChunkUpload>,
}

fn trailing_utf8_remaining(bytes: &[u8]) -> u8 {
    let n = bytes.len();
    let mut back = 0usize;
    while back < 3 && back < n {
        let b = bytes[n - 1 - back];
        if b < 0x80 {
            return 0;
        }
        if (0xc2..=0xf4).contains(&b) {
            let expected_cont = if b < 0xe0 {
                1
            } else if b < 0xf0 {
                2
            } else {
                3
            };
            return (expected_cont as usize).saturating_sub(back) as u8;
        }
        if !(0x80..=0xbf).contains(&b) {
            return 0;
        }
        back += 1;
    }
    0
}

fn is_utf8_continuation_before(slice: &[u8], min_idx: usize, pos: usize, prior_emitted: &[u8]) -> bool {
    let get_back = |offset: usize| -> Option<u8> {
        if pos >= min_idx + offset {
            Some(slice[pos - offset])
        } else {
            let rem = offset - (pos - min_idx);
            if rem <= prior_emitted.len() {
                Some(prior_emitted[prior_emitted.len() - rem])
            } else {
                None
            }
        }
    };
    match get_back(1) {
        Some(0xc3..=0xf4) => return true,
        Some(0xc2) => return false, // 0xc2 0x9f is U+009F C1 APC!
        Some(0x80..=0xbf) => {}
        _ => return false,
    }
    match get_back(2) {
        Some(0xe0..=0xf4) => return true,
        Some(0x80..=0xbf) => {}
        _ => return false,
    }
    matches!(get_back(3), Some(0xf0..=0xf4))
}

fn build_synthetic_apc(
    orig_header: &[u8],
    default_action: &str,
    mem_id: u64,
    width: u32,
    height: u32,
    force_quiet2: bool,
) -> Vec<u8> {
    let mut hdr = String::with_capacity(orig_header.len() + 32);
    let mut has_action = false;
    let mut saw_quiet = false;
    if let Ok(s) = std::str::from_utf8(orig_header) {
        for part in s.split(',') {
            if part.is_empty() {
                continue;
            }
            let Some((k, _)) = part.split_once('=') else {
                continue;
            };
            if k == "a" {
                has_action = true;
            }
            if matches!(
                k,
                "a" | "i"
                    | "I"
                    | "p"
                    | "c"
                    | "r"
                    | "x"
                    | "y"
                    | "w"
                    | "h"
                    | "X"
                    | "Y"
                    | "C"
                    | "U"
                    | "z"
                    | "q"
                    | "f"
            ) {
                if !hdr.is_empty() {
                    hdr.push(',');
                }
                if k == "q" && force_quiet2 {
                    saw_quiet = true;
                    hdr.push_str("q=2");
                } else {
                    if k == "q" {
                        saw_quiet = true;
                    }
                    hdr.push_str(part);
                }
            }
        }
    }
    if force_quiet2 && !saw_quiet {
        if !hdr.is_empty() {
            hdr.push(',');
        }
        hdr.push_str("q=2");
    }
    if !has_action {
        if !hdr.is_empty() {
            hdr = format!("a={default_action},{hdr}");
        } else {
            hdr = format!("a={default_action}");
        }
    }
    if !hdr.is_empty() {
        hdr.push(',');
    }
    hdr.push_str("t=d,m=0");
    if width > 0 && height > 0 {
        use std::fmt::Write as _;
        let _ = write!(hdr, ",s={width},v={height}");
    }
    format!("\x1b_G{hdr};pocket-mem:{mem_id}/{width}x{height}\x1b\\").into_bytes()
}

fn decode_chunk_payloads(parts: &[Vec<u8>]) -> Option<Vec<u8>> {
    if parts.len() == 1 {
        return base64_decode(&parts[0]);
    }
    let has_mid_pad = parts
        .iter()
        .take(parts.len().saturating_sub(1))
        .any(|p| p.contains(&b'='));
    if !has_mid_pad {
        let total: usize = parts.iter().map(|p| p.len()).sum();
        let mut combined = Vec::with_capacity(total);
        for p in parts {
            combined.extend_from_slice(p);
        }
        return base64_decode(&combined);
    }
    let mut out = Vec::new();
    for p in parts {
        out.extend_from_slice(&base64_decode(p)?);
    }
    Some(out)
}

#[allow(clippy::too_many_arguments)]
fn try_ingest_kitty_image(
    hdr_bytes: &[u8],
    default_action: &str,
    format: Option<u32>,
    medium: Option<&str>,
    compression: Option<&str>,
    hdr_width: Option<u32>,
    hdr_height: Option<u32>,
    data_offset: Option<usize>,
    data_size: Option<usize>,
    force_quiet2: bool,
    payload_parts: &[Vec<u8>],
) -> Option<Vec<u8>> {
    let med = medium.unwrap_or("d");
    let mut unlink_after: Option<PathBuf> = None;
    let mut file_name = String::new();
    let encoded_bytes = match med {
        "d" => {
            let bytes = decode_chunk_payloads(payload_parts)?;
            slice_payload_range(bytes, data_offset, data_size)?
        }
        "f" | "t" => {
            let path_bytes = decode_chunk_payloads(payload_parts)?;
            let path_str = std::str::from_utf8(&path_bytes)
                .ok()?
                .trim_end_matches('\0')
                .trim();
            if path_str.is_empty() {
                return None;
            }
            let raw_path = PathBuf::from(path_str);
            let (canon, _) = validate_local_image_path(path_str).ok()?;
            file_name = canon
                .file_name()
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_default();
            let bytes = std::fs::read(&canon).ok()?;
            if med == "t" {
                if let TempUnlinkTarget::Remove(safe_target) =
                    resolve_kitty_temp_unlink_target(&raw_path)
                {
                    if safe_target == canon {
                        unlink_after = Some(safe_target);
                    }
                }
            }
            slice_payload_range(bytes, data_offset, data_size)?
        }
        #[cfg(unix)]
        "s" => {
            let name_bytes = decode_chunk_payloads(payload_parts)?;
            let name_str = std::str::from_utf8(&name_bytes).ok()?;
            read_and_unlink_shm(name_str, data_offset, data_size)?
        }
        _ => return None,
    };

    let raw_bytes = match compression {
        None => encoded_bytes,
        Some("z") => {
            let decompressed = decompress_kitty_zlib(&encoded_bytes)?;
            if decompressed.is_empty() || decompressed.len() > MAX_MEM_TERM_BYTES {
                return None;
            }
            decompressed
        }
        Some(_) => return None,
    };

    let (mime, final_bytes, w, h) = match format {
        Some(100) => {
            let sniff_slice = &raw_bytes[..raw_bytes.len().min(65536)];
            let (mime, _, sw, sh) = sniff_image_header_64(sniff_slice, &file_name)?;
            let w = if sw > 0 { sw } else { hdr_width.unwrap_or(0) };
            let h = if sh > 0 { sh } else { hdr_height.unwrap_or(0) };
            (mime, raw_bytes, w, h)
        }
        Some(32) => {
            let w = hdr_width.filter(|&x| x > 0)?;
            let h = hdr_height.filter(|&y| y > 0)?;
            let bmp = build_bmp_v4_from_pixels(w, h, 32, &raw_bytes)?;
            ("image/bmp", bmp, w, h)
        }
        Some(24) => {
            let w = hdr_width.filter(|&x| x > 0)?;
            let h = hdr_height.filter(|&y| y > 0)?;
            let bmp = build_bmp_v4_from_pixels(w, h, 24, &raw_bytes)?;
            ("image/bmp", bmp, w, h)
        }
        None => {
            let sniff_slice = &raw_bytes[..raw_bytes.len().min(65536)];
            if let Some((mime, _, sw, sh)) = sniff_image_header_64(sniff_slice, &file_name) {
                let w = if sw > 0 { sw } else { hdr_width.unwrap_or(0) };
                let h = if sh > 0 { sh } else { hdr_height.unwrap_or(0) };
                (mime, raw_bytes, w, h)
            } else if let (Some(w), Some(h)) = (hdr_width.filter(|&x| x > 0), hdr_height.filter(|&y| y > 0)) {
                let bmp = build_bmp_v4_from_pixels(w, h, 32, &raw_bytes)?;
                ("image/bmp", bmp, w, h)
            } else {
                return None;
            }
        }
        _ => return None,
    };

    let mem_id = insert_mem_image(mime, final_bytes)?;
    if let Some(temp_path) = unlink_after {
        let _ = std::fs::remove_file(temp_path);
    }
    Some(build_synthetic_apc(
        hdr_bytes,
        default_action,
        mem_id,
        w,
        h,
        force_quiet2,
    ))
}

#[inline(always)]
fn word_has_apc_trigger(word: u64) -> bool {
    const LO: u64 = 0x0101_0101_0101_0101;
    const HI: u64 = 0x8080_8080_8080_8080;
    const ESC_MASK: u64 = 0x1b1b_1b1b_1b1b_1b1b;
    const C1_MASK: u64 = 0x9f9f_9f9f_9f9f_9f9f;
    const C2_MASK: u64 = 0xc2c2_c2c2_c2c2_c2c2;

    let e = word ^ ESC_MASK;
    let c1 = word ^ C1_MASK;
    let c2 = word ^ C2_MASK;
    (((e.wrapping_sub(LO) & !e) | (c1.wrapping_sub(LO) & !c1) | (c2.wrapping_sub(LO) & !c2)) & HI)
        != 0
}

#[inline(always)]
fn word_has_apc_term(word: u64) -> bool {
    const LO: u64 = 0x0101_0101_0101_0101;
    const HI: u64 = 0x8080_8080_8080_8080;
    const BEL_MASK: u64 = 0x0707_0707_0707_0707;
    const ESC_MASK: u64 = 0x1b1b_1b1b_1b1b_1b1b;
    const ST_MASK: u64 = 0x9c9c_9c9c_9c9c_9c9c;

    let b0 = word ^ BEL_MASK;
    let b1 = word ^ ESC_MASK;
    let b2 = word ^ ST_MASK;
    (((b0.wrapping_sub(LO) & !b0) | (b1.wrapping_sub(LO) & !b1) | (b2.wrapping_sub(LO) & !b2)) & HI)
        != 0
}

/// SWAR word-at-a-time scan for APC terminator bytes (`0x07`, `0x1b`, `0x9c`).
#[inline]
fn find_apc_term_byte(slice: &[u8]) -> Option<usize> {
    let len = slice.len();
    let mut i = 0usize;
    while i + 8 <= len {
        let word = u64::from_ne_bytes([
            slice[i],
            slice[i + 1],
            slice[i + 2],
            slice[i + 3],
            slice[i + 4],
            slice[i + 5],
            slice[i + 6],
            slice[i + 7],
        ]);
        if word_has_apc_term(word) {
            break;
        }
        i += 8;
    }
    while i < len {
        let b = slice[i];
        if b == 0x07 || b == 0x1b || b == 0x9c {
            return Some(i);
        }
        i += 1;
    }
    None
}

enum GroundStop {
    CleanAll,
    TrailingPrefix {
        emit_end: usize,
        prefix_len: usize,
    },
    ApcStart {
        emit_end: usize,
        apc_prefix: &'static [u8],
        body_start: usize,
    },
}

/// Scans ground-state PTY bytes read-only, fast-skipping non-APC ANSI CSI/OSC/SGR escapes
/// and valid UTF-8 continuation bytes so normal TUI output avoids per-escape slice splitting.
fn scan_ground_slice(bytes: &[u8], start: usize, prior_emitted: &[u8]) -> GroundStop {
    let len = bytes.len();
    let mut scan = start;
    while scan < len {
        let mut b = bytes[scan];
        if b != 0x1b && b != 0x9f && b != 0xc2 {
            scan += 1;
            while scan + 8 <= len {
                let word = u64::from_ne_bytes([
                    bytes[scan],
                    bytes[scan + 1],
                    bytes[scan + 2],
                    bytes[scan + 3],
                    bytes[scan + 4],
                    bytes[scan + 5],
                    bytes[scan + 6],
                    bytes[scan + 7],
                ]);
                if word_has_apc_trigger(word) {
                    break;
                }
                scan += 8;
            }
            while scan < len {
                b = bytes[scan];
                if b == 0x1b || b == 0x9f || b == 0xc2 {
                    break;
                }
                scan += 1;
            }
            if scan >= len {
                return GroundStop::CleanAll;
            }
        }
        let pos = scan;
        if b == 0x1b {
            if pos + 1 == len {
                return GroundStop::TrailingPrefix {
                    emit_end: pos,
                    prefix_len: 1,
                };
            }
            let next = bytes[pos + 1];
            if next == b'[' {
                // Fast-skip CSI/SGR sequences (`\x1b[38;2;...m`) whose parameter and final
                // bytes are strictly ASCII `0x20..=0x7e` and can never be `0x1b`/`0x9f`/`0xc2`.
                let mut k = pos + 2;
                while k < len && bytes[k] >= 0x20 && bytes[k] <= 0x3f {
                    k += 1;
                }
                if k < len && bytes[k] >= 0x40 && bytes[k] <= 0x7e {
                    k += 1;
                }
                scan = k;
            } else if next == b'_' {
                if pos + 2 == len {
                    return GroundStop::TrailingPrefix {
                        emit_end: pos,
                        prefix_len: 2,
                    };
                }
                if bytes[pos + 2] == b'G' {
                    return GroundStop::ApcStart {
                        emit_end: pos,
                        apc_prefix: b"\x1b_G",
                        body_start: pos + 3,
                    };
                }
                scan = pos + 2;
            } else if (0x20..=0x7e).contains(&next) {
                // Non-APC ESC introducers (`\x1b]`, `\x1b(`, `\x1b=`, etc.): `next` is printable ASCII.
                scan = pos + 2;
            } else {
                // Keep `bytes[pos + 1]` visible to the scanner (e.g. `\x1b\x1b_G`, `\x1b\x9fG`).
                scan = pos + 1;
            }
        } else if b == 0xc2 {
            if pos + 1 == len {
                return GroundStop::TrailingPrefix {
                    emit_end: pos,
                    prefix_len: 1,
                };
            }
            let next = bytes[pos + 1];
            if next == 0x9f {
                if pos + 2 == len {
                    return GroundStop::TrailingPrefix {
                        emit_end: pos,
                        prefix_len: 2,
                    };
                }
                if bytes[pos + 2] == b'G' {
                    return GroundStop::ApcStart {
                        emit_end: pos,
                        apc_prefix: b"\xc2\x9fG",
                        body_start: pos + 3,
                    };
                }
                scan = pos + 2;
            } else if (0x80..=0xbf).contains(&next) {
                scan = pos + 2;
            } else {
                scan = pos + 1;
            }
        } else {
            // b == 0x9f
            let is_utf8_cont = if pos >= start + 3 {
                let p1 = bytes[pos - 1];
                (0xc3..=0xf4).contains(&p1)
                    || ((0x80..=0xbf).contains(&p1) && {
                        let p2 = bytes[pos - 2];
                        (0xe0..=0xf4).contains(&p2)
                            || ((0x80..=0xbf).contains(&p2)
                                && (0xf0..=0xf4).contains(&bytes[pos - 3]))
                    })
            } else {
                is_utf8_continuation_before(bytes, start, pos, prior_emitted)
            };
            if is_utf8_cont {
                scan = pos + 1;
                continue;
            }
            if pos + 1 == len {
                return GroundStop::TrailingPrefix {
                    emit_end: pos,
                    prefix_len: 1,
                };
            }
            if bytes[pos + 1] == b'G' {
                return GroundStop::ApcStart {
                    emit_end: pos,
                    apc_prefix: b"\x9fG",
                    body_start: pos + 2,
                };
            }
            scan = pos + 1;
        }
    }
    GroundStop::CleanAll
}

impl ChannelApcStream {
    /// Zero-copy fast-path entry point for owned PTY frame buffers: moves `bytes` straight
    /// through without allocating or copying whenever no Kitty APC is present.
    pub fn push_owned(&mut self, mut bytes: Vec<u8>) -> ApcProcessResult {
        if bytes.is_empty() {
            return ApcProcessResult::default();
        }
        if !self.in_apc && self.pending_prefix.is_empty() {
            let mut i = 0usize;
            while i < bytes.len() && self.utf8_rem > 0 && (0x80..=0xbf).contains(&bytes[i]) {
                i += 1;
                self.utf8_rem -= 1;
            }
            if i < bytes.len() && self.utf8_rem > 0 {
                self.utf8_rem = 0;
            }
            if i >= bytes.len() {
                return ApcProcessResult {
                    out_bytes: bytes,
                    auto_replies: Vec::new(),
                };
            }
            match scan_ground_slice(&bytes, i, &[]) {
                GroundStop::CleanAll => {
                    self.utf8_rem = trailing_utf8_remaining(&bytes[i..]);
                    return ApcProcessResult {
                        out_bytes: bytes,
                        auto_replies: Vec::new(),
                    };
                }
                GroundStop::TrailingPrefix {
                    emit_end,
                    prefix_len,
                } => {
                    self.pending_prefix
                        .extend_from_slice(&bytes[emit_end..emit_end + prefix_len]);
                    bytes.truncate(emit_end);
                    self.utf8_rem = 0;
                    return ApcProcessResult {
                        out_bytes: bytes,
                        auto_replies: Vec::new(),
                    };
                }
                GroundStop::ApcStart {
                    emit_end,
                    apc_prefix,
                    body_start,
                } => {
                    let mut res = ApcProcessResult {
                        out_bytes: Vec::with_capacity(emit_end + 64),
                        auto_replies: Vec::new(),
                    };
                    res.out_bytes.extend_from_slice(&bytes[..emit_end]);
                    self.in_apc = true;
                    self.apc_prefix.clear();
                    self.apc_prefix.extend_from_slice(apc_prefix);
                    self.apc_buf.clear();
                    self.apc_passthrough = false;
                    self.utf8_rem = 0;
                    self.push_from(&bytes, body_start, &mut res);
                    return res;
                }
            }
        }
        self.push(&bytes)
    }

    pub fn push(&mut self, bytes: &[u8]) -> ApcProcessResult {
        if bytes.is_empty() {
            return ApcProcessResult::default();
        }
        if !self.in_apc && self.pending_prefix.is_empty() {
            let mut i = 0usize;
            while i < bytes.len() && self.utf8_rem > 0 && (0x80..=0xbf).contains(&bytes[i]) {
                i += 1;
                self.utf8_rem -= 1;
            }
            if i < bytes.len() && self.utf8_rem > 0 {
                self.utf8_rem = 0;
            }
            if i >= bytes.len() {
                return ApcProcessResult {
                    out_bytes: bytes.to_vec(),
                    auto_replies: Vec::new(),
                };
            }
            match scan_ground_slice(bytes, i, &[]) {
                GroundStop::CleanAll => {
                    self.utf8_rem = trailing_utf8_remaining(&bytes[i..]);
                    return ApcProcessResult {
                        out_bytes: bytes.to_vec(),
                        auto_replies: Vec::new(),
                    };
                }
                GroundStop::TrailingPrefix {
                    emit_end,
                    prefix_len,
                } => {
                    self.pending_prefix
                        .extend_from_slice(&bytes[emit_end..emit_end + prefix_len]);
                    self.utf8_rem = 0;
                    return ApcProcessResult {
                        out_bytes: bytes[..emit_end].to_vec(),
                        auto_replies: Vec::new(),
                    };
                }
                GroundStop::ApcStart {
                    emit_end,
                    apc_prefix,
                    body_start,
                } => {
                    let mut res = ApcProcessResult {
                        out_bytes: Vec::with_capacity(emit_end + 64),
                        auto_replies: Vec::new(),
                    };
                    res.out_bytes.extend_from_slice(&bytes[..emit_end]);
                    self.in_apc = true;
                    self.apc_prefix.clear();
                    self.apc_prefix.extend_from_slice(apc_prefix);
                    self.apc_buf.clear();
                    self.apc_passthrough = false;
                    self.utf8_rem = 0;
                    self.push_from(bytes, body_start, &mut res);
                    return res;
                }
            }
        }

        let mut res = ApcProcessResult {
            out_bytes: Vec::with_capacity(bytes.len()),
            auto_replies: Vec::new(),
        };

        let mut i = 0usize;
        if !self.in_apc && !self.pending_prefix.is_empty() {
            let mut joined = Vec::with_capacity(self.pending_prefix.len() + 3);
            joined.extend_from_slice(&self.pending_prefix);
            let take = bytes.len().min(3);
            joined.extend_from_slice(&bytes[..take]);
            if joined.starts_with(b"\x1b_G") {
                let need = 3 - self.pending_prefix.len();
                self.pending_prefix.clear();
                self.in_apc = true;
                self.apc_prefix.clear();
                self.apc_prefix.extend_from_slice(b"\x1b_G");
                self.apc_buf.clear();
                self.apc_passthrough = false;
                i = need;
            } else if joined.starts_with(b"\x9fG") {
                let need = 2 - self.pending_prefix.len();
                self.pending_prefix.clear();
                self.in_apc = true;
                self.apc_prefix.clear();
                self.apc_prefix.extend_from_slice(b"\x9fG");
                self.apc_buf.clear();
                self.apc_passthrough = false;
                i = need;
            } else if joined.starts_with(b"\xc2\x9fG") {
                let need = 3 - self.pending_prefix.len();
                self.pending_prefix.clear();
                self.in_apc = true;
                self.apc_prefix.clear();
                self.apc_prefix.extend_from_slice(b"\xc2\x9fG");
                self.apc_buf.clear();
                self.apc_passthrough = false;
                i = need;
            } else if joined == b"\x1b_" || joined == b"\xc2\x9f" {
                self.pending_prefix = joined;
                return res;
            } else {
                res.out_bytes.extend_from_slice(&self.pending_prefix);
                self.utf8_rem = trailing_utf8_remaining(&self.pending_prefix);
                self.pending_prefix.clear();
            }
        }

        self.push_from(bytes, i, &mut res);
        res
    }

    fn push_from(&mut self, bytes: &[u8], mut i: usize, res: &mut ApcProcessResult) {
        while i < bytes.len() {
            if self.in_apc {
                if self.apc_passthrough {
                    if self.apc_buf.last() == Some(&b'\x1b') && bytes[i] == b'\\' {
                        res.out_bytes.extend_from_slice(b"\x1b\\");
                        self.apc_buf.clear();
                        self.in_apc = false;
                        self.apc_passthrough = false;
                        i += 1;
                        continue;
                    }
                    if self.apc_buf.last() == Some(&0xc2) && bytes[i] == 0x9c {
                        res.out_bytes.extend_from_slice(&[0xc2, 0x9c]);
                        self.apc_buf.clear();
                        self.in_apc = false;
                        self.apc_passthrough = false;
                        i += 1;
                        continue;
                    }
                    if !self.apc_buf.is_empty() {
                        res.out_bytes.extend_from_slice(&self.apc_buf);
                        self.apc_buf.clear();
                    }
                    if let Some(rel) = find_apc_term_byte(&bytes[i..]) {
                        let pos = i + rel;
                        let b = bytes[pos];
                        if b == 0x07 || b == 0x9c {
                            res.out_bytes.extend_from_slice(&bytes[i..=pos]);
                            self.in_apc = false;
                            self.apc_passthrough = false;
                            i = pos + 1;
                        } else if pos + 1 < bytes.len() && bytes[pos + 1] == b'\\' {
                            res.out_bytes.extend_from_slice(&bytes[i..=pos + 1]);
                            self.in_apc = false;
                            self.apc_passthrough = false;
                            i = pos + 2;
                        } else if pos + 1 == bytes.len() {
                            res.out_bytes.extend_from_slice(&bytes[i..pos]);
                            self.apc_buf.push(0x1b);
                            i = bytes.len();
                        } else {
                            res.out_bytes.extend_from_slice(&bytes[i..=pos]);
                            i = pos + 1;
                        }
                    } else if bytes.ends_with(&[0xc2]) {
                        res.out_bytes.extend_from_slice(&bytes[i..bytes.len() - 1]);
                        self.apc_buf.push(0xc2);
                        i = bytes.len();
                    } else {
                        res.out_bytes.extend_from_slice(&bytes[i..]);
                        i = bytes.len();
                    }
                    continue;
                }

                // Check split terminator across frame boundary.
                if self.apc_buf.last() == Some(&b'\x1b') && bytes[i] == b'\\' {
                    self.apc_buf.pop();
                    let content = std::mem::take(&mut self.apc_buf);
                    let prefix = std::mem::take(&mut self.apc_prefix);
                    self.in_apc = false;
                    self.finish_apc(&prefix, &content, b"\x1b\\", res);
                    i += 1;
                    continue;
                }
                if self.apc_buf.last() == Some(&0xc2) && bytes[i] == 0x9c {
                    self.apc_buf.pop();
                    let content = std::mem::take(&mut self.apc_buf);
                    let prefix = std::mem::take(&mut self.apc_prefix);
                    self.in_apc = false;
                    self.finish_apc(&prefix, &content, &[0xc2, 0x9c], res);
                    i += 1;
                    continue;
                }

                if let Some(rel) = find_apc_term_byte(&bytes[i..]) {
                    let pos = i + rel;
                    let b = bytes[pos];
                    if b == 0x07 {
                        self.apc_buf.extend_from_slice(&bytes[i..pos]);
                        let content = std::mem::take(&mut self.apc_buf);
                        let prefix = std::mem::take(&mut self.apc_prefix);
                        self.in_apc = false;
                        self.finish_apc(&prefix, &content, b"\x07", res);
                        i = pos + 1;
                    } else if b == 0x9c {
                        self.apc_buf.extend_from_slice(&bytes[i..pos]);
                        let suffix: &[u8] = if self.apc_buf.last() == Some(&0xc2) {
                            self.apc_buf.pop();
                            &[0xc2, 0x9c]
                        } else {
                            &[0x9c]
                        };
                        let content = std::mem::take(&mut self.apc_buf);
                        let prefix = std::mem::take(&mut self.apc_prefix);
                        self.in_apc = false;
                        self.finish_apc(&prefix, &content, suffix, res);
                        i = pos + 1;
                    } else if pos + 1 < bytes.len() && bytes[pos + 1] == b'\\' {
                        self.apc_buf.extend_from_slice(&bytes[i..pos]);
                        let content = std::mem::take(&mut self.apc_buf);
                        let prefix = std::mem::take(&mut self.apc_prefix);
                        self.in_apc = false;
                        self.finish_apc(&prefix, &content, b"\x1b\\", res);
                        i = pos + 2;
                    } else {
                        self.apc_buf.extend_from_slice(&bytes[i..=pos]);
                        i = pos + 1;
                    }
                } else {
                    self.apc_buf.extend_from_slice(&bytes[i..]);
                    i = bytes.len();
                }

                if self.in_apc && self.apc_buf.len() > MAX_SINGLE_APC_BYTES {
                    self.flush_active_chunked(res);
                    res.out_bytes.extend_from_slice(&self.apc_prefix);
                    res.out_bytes.extend_from_slice(&self.apc_buf);
                    self.apc_prefix.clear();
                    self.apc_buf.clear();
                    self.apc_passthrough = true;
                }
                continue;
            }

            // Ground state: pass non-APC VT bytes straight through in single bulk spans.
            while i < bytes.len() && self.utf8_rem > 0 && (0x80..=0xbf).contains(&bytes[i]) {
                res.out_bytes.push(bytes[i]);
                i += 1;
                self.utf8_rem -= 1;
            }
            if i < bytes.len() && self.utf8_rem > 0 {
                self.utf8_rem = 0;
            }
            if i >= bytes.len() {
                break;
            }

            match scan_ground_slice(bytes, i, &res.out_bytes) {
                GroundStop::CleanAll => {
                    res.out_bytes.extend_from_slice(&bytes[i..]);
                    self.utf8_rem = trailing_utf8_remaining(&bytes[i..]);
                    break;
                }
                GroundStop::TrailingPrefix {
                    emit_end,
                    prefix_len,
                } => {
                    res.out_bytes.extend_from_slice(&bytes[i..emit_end]);
                    self.pending_prefix
                        .extend_from_slice(&bytes[emit_end..emit_end + prefix_len]);
                    self.utf8_rem = 0;
                    break;
                }
                GroundStop::ApcStart {
                    emit_end,
                    apc_prefix,
                    body_start,
                } => {
                    res.out_bytes.extend_from_slice(&bytes[i..emit_end]);
                    self.in_apc = true;
                    self.apc_prefix.clear();
                    self.apc_prefix.extend_from_slice(apc_prefix);
                    self.apc_buf.clear();
                    self.apc_passthrough = false;
                    self.utf8_rem = 0;
                    i = body_start;
                }
            }
        }
    }

    fn flush_active_chunked(&mut self, res: &mut ApcProcessResult) {
        if let Some(active) = self.chunked.take() {
            if !active.passthrough {
                for chunk in active.raw_chunks {
                    res.out_bytes.extend_from_slice(&chunk);
                }
            }
        }
    }

    fn finish_apc(
        &mut self,
        prefix: &[u8],
        content: &[u8],
        suffix: &[u8],
        res: &mut ApcProcessResult,
    ) {
        let semi = content.iter().position(|&b| b == b';');
        let (hdr_bytes, payload_bytes) = match semi {
            Some(idx) => (&content[..idx], &content[idx + 1..]),
            None => (content, &[][..]),
        };
        let hdr = parse_kitty_header(hdr_bytes);

        let emit_raw = |out: &mut Vec<u8>| {
            out.extend_from_slice(prefix);
            out.extend_from_slice(content);
            out.extend_from_slice(suffix);
        };

        if let Some(mut active) = self.chunked.take() {
            let is_cont = hdr.action.is_none()
                || (hdr.action == Some(active.action.as_str())
                    && ((active.id.is_some() && hdr.id == active.id)
                        || (active.id.is_none()
                            && active.image_number.is_some()
                            && hdr.image_number == active.image_number)));
            if is_cont {
                if active.passthrough {
                    emit_raw(&mut res.out_bytes);
                    if hdr.more {
                        self.chunked = Some(active);
                    }
                    return;
                }
                let chunk_raw_len = prefix.len() + content.len() + suffix.len();
                if active.total_raw_bytes + chunk_raw_len > MAX_SINGLE_APC_BYTES {
                    for chunk in active.raw_chunks.drain(..) {
                        res.out_bytes.extend_from_slice(&chunk);
                    }
                    emit_raw(&mut res.out_bytes);
                    if hdr.more {
                        active.passthrough = true;
                        active.payload_parts.clear();
                        self.chunked = Some(active);
                    }
                    return;
                }
                let mut raw = Vec::with_capacity(chunk_raw_len);
                raw.extend_from_slice(prefix);
                raw.extend_from_slice(content);
                raw.extend_from_slice(suffix);
                active.total_raw_bytes += raw.len();
                active.raw_chunks.push(raw);
                active.payload_parts.push(payload_bytes.to_vec());

                if hdr.more {
                    self.chunked = Some(active);
                    return;
                }

                let want_auto_reply =
                    active.quiet == 0 && (active.id.is_some() || active.image_number.is_some());
                if let Some(synthetic) = try_ingest_kitty_image(
                    &active.first_header,
                    &active.action,
                    active.format,
                    active.medium.as_deref(),
                    active.compression.as_deref(),
                    active.width,
                    active.height,
                    active.data_offset,
                    active.data_size,
                    want_auto_reply,
                    &active.payload_parts,
                ) {
                    if want_auto_reply {
                        if let Some(reply) = format_kitty_reply(active.id, active.image_number, "OK") {
                            res.auto_replies.push(reply);
                        }
                    }
                    res.out_bytes.extend_from_slice(&synthetic);
                } else {
                    for chunk in active.raw_chunks {
                        res.out_bytes.extend_from_slice(&chunk);
                    }
                }
                return;
            }
            if !active.passthrough {
                for chunk in active.raw_chunks {
                    res.out_bytes.extend_from_slice(&chunk);
                }
            }
        }

        // Instant Rust-side capability query responder (`a=q`): beats herdr-core's 100ms
        // HC_IMAGE_ANSWER_MS deadline even on background/preattached sessions and cleans `t=t` / `t=s`.
        if hdr.action == Some("q") && !hdr.more {
            let fmt_ok = matches!(hdr.format, None | Some(24 | 32 | 100))
                && matches!(hdr.compression, None | Some("z"));
            let reply_status: Option<&'static str> = match hdr.medium {
                None | Some("d") => {
                    if fmt_ok && base64_decode(payload_bytes).is_some() {
                        Some("OK")
                    } else {
                        Some("ENOTSUP:unsupported")
                    }
                }
                Some("f") => {
                    let ok = fmt_ok
                        && base64_decode(payload_bytes)
                            .and_then(|b| std::str::from_utf8(&b).ok().map(|s| s.trim_end_matches('\0').trim().to_string()))
                            .is_some_and(|p| !p.is_empty() && validate_local_image_path(&p).is_ok());
                    if ok {
                        Some("OK")
                    } else {
                        Some("ENOENT:unable to open file")
                    }
                }
                Some("t") => {
                    let unlinked = base64_decode(payload_bytes)
                        .and_then(|b| {
                            std::str::from_utf8(&b)
                                .ok()
                                .map(|s| s.trim_end_matches('\0').trim().to_string())
                        })
                        .filter(|s| !s.is_empty())
                        .is_some_and(|trimmed| {
                            match resolve_kitty_temp_unlink_target(Path::new(&trimmed)) {
                                TempUnlinkTarget::Remove(safe_target) => {
                                    std::fs::remove_file(&safe_target).is_ok()
                                }
                                TempUnlinkTarget::AlreadyGone => true,
                                TempUnlinkTarget::Rejected => false,
                            }
                        });
                    if unlinked && fmt_ok {
                        Some("OK")
                    } else if !fmt_ok {
                        Some("ENOTSUP:unsupported")
                    } else {
                        Some("ENOENT:unable to open file")
                    }
                }
                #[cfg(unix)]
                Some("s") => {
                    let ok = fmt_ok
                        && base64_decode(payload_bytes)
                            .and_then(|b| std::str::from_utf8(&b).ok().map(str::to_string))
                            .is_some_and(|name| probe_and_unlink_shm(&name));
                    if ok {
                        Some("OK")
                    } else if !fmt_ok {
                        Some("ENOTSUP:unsupported")
                    } else {
                        Some("ENOENT:unable to open shm")
                    }
                }
                #[cfg(not(unix))]
                Some("s") => Some("ENOTSUP:unsupported"),
                _ => Some("ENOTSUP:unsupported"),
            };

            if let Some(status) = reply_status {
                let should_reply = if status == "OK" {
                    hdr.quiet == 0
                } else {
                    hdr.quiet < 2
                };
                if should_reply {
                    if let Some(reply) = format_kitty_reply(hdr.id, hdr.image_number, status) {
                        res.auto_replies.push(reply);
                    }
                }
                return;
            }
            emit_raw(&mut res.out_bytes);
            return;
        }

        let is_upload_action = match hdr.action {
            Some("t") | Some("T") => true,
            None => {
                !payload_bytes.is_empty()
                    && (hdr.format.is_some()
                        || hdr.medium.is_some()
                        || (hdr.width.is_some() && hdr.height.is_some()))
            }
            Some(_) => false,
        };
        #[cfg(unix)]
        let eligible_medium = matches!(hdr.medium, None | Some("d") | Some("f") | Some("t") | Some("s"));
        #[cfg(not(unix))]
        let eligible_medium = matches!(hdr.medium, None | Some("d") | Some("f") | Some("t"));
        let eligible_format = matches!(hdr.format, None | Some(100) | Some(32) | Some(24));
        let eligible_comp = matches!(hdr.compression, None | Some("z"));

        if !is_upload_action || !eligible_medium || !eligible_format || !eligible_comp {
            emit_raw(&mut res.out_bytes);
            if hdr.more {
                self.chunked = Some(ActiveChunkUpload {
                    action: hdr.action.unwrap_or("t").to_string(),
                    id: hdr.id,
                    image_number: hdr.image_number,
                    first_header: Vec::new(),
                    format: hdr.format,
                    medium: hdr.medium.map(str::to_string),
                    compression: hdr.compression.map(str::to_string),
                    width: hdr.width,
                    height: hdr.height,
                    data_size: hdr.data_size,
                    data_offset: hdr.data_offset,
                    quiet: hdr.quiet,
                    passthrough: true,
                    raw_chunks: Vec::new(),
                    payload_parts: Vec::new(),
                    total_raw_bytes: 0,
                });
            }
            return;
        }

        let action_str = hdr.action.unwrap_or("t");
        if hdr.more {
            let dim_too_big = matches!(hdr.format, Some(24) | Some(32))
                && hdr
                    .width
                    .zip(hdr.height)
                    .and_then(|(w, h)| (w as usize).checked_mul(h as usize)?.checked_mul(4))
                    .is_some_and(|n| n + 122 > MAX_MEM_TERM_BYTES);
            if dim_too_big {
                emit_raw(&mut res.out_bytes);
                self.chunked = Some(ActiveChunkUpload {
                    action: action_str.to_string(),
                    id: hdr.id,
                    image_number: hdr.image_number,
                    first_header: Vec::new(),
                    format: hdr.format,
                    medium: hdr.medium.map(str::to_string),
                    compression: hdr.compression.map(str::to_string),
                    width: hdr.width,
                    height: hdr.height,
                    data_size: hdr.data_size,
                    data_offset: hdr.data_offset,
                    quiet: hdr.quiet,
                    passthrough: true,
                    raw_chunks: Vec::new(),
                    payload_parts: Vec::new(),
                    total_raw_bytes: 0,
                });
                return;
            }
            let raw_len = prefix.len() + content.len() + suffix.len();
            let mut raw = Vec::with_capacity(raw_len);
            raw.extend_from_slice(prefix);
            raw.extend_from_slice(content);
            raw.extend_from_slice(suffix);
            self.chunked = Some(ActiveChunkUpload {
                action: action_str.to_string(),
                id: hdr.id,
                image_number: hdr.image_number,
                first_header: hdr_bytes.to_vec(),
                format: hdr.format,
                medium: hdr.medium.map(str::to_string),
                compression: hdr.compression.map(str::to_string),
                width: hdr.width,
                height: hdr.height,
                data_size: hdr.data_size,
                data_offset: hdr.data_offset,
                quiet: hdr.quiet,
                passthrough: false,
                raw_chunks: vec![raw],
                payload_parts: vec![payload_bytes.to_vec()],
                total_raw_bytes: raw_len,
            });
            return;
        }

        let want_auto_reply =
            hdr.quiet == 0 && (hdr.id.is_some() || hdr.image_number.is_some());
        let single_part = [payload_bytes.to_vec()];
        if let Some(synthetic) = try_ingest_kitty_image(
            hdr_bytes,
            action_str,
            hdr.format,
            hdr.medium,
            hdr.compression,
            hdr.width,
            hdr.height,
            hdr.data_offset,
            hdr.data_size,
            want_auto_reply,
            &single_part,
        ) {
            if want_auto_reply {
                if let Some(reply) = format_kitty_reply(hdr.id, hdr.image_number, "OK") {
                    res.auto_replies.push(reply);
                }
            }
            res.out_bytes.extend_from_slice(&synthetic);
        } else {
            emit_raw(&mut res.out_bytes);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalImageStat {
    pub url_path: String,
    pub width: u32,
    pub height: u32,
    pub mime: String,
}

fn validate_local_image_path(path: &str) -> Result<(PathBuf, std::fs::Metadata), String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("图片路径为空".into());
    }
    let canon = std::fs::canonicalize(trimmed).map_err(|e| format!("无法访问图片路径: {e}"))?;
    for comp in canon.components() {
        let name = comp.as_os_str().to_string_lossy().to_lowercase();
        if BLOCKED_IMAGE_COMPONENTS.contains(&name.as_str()) {
            return Err("拒绝读取受保护目录".into());
        }
    }
    let meta = std::fs::metadata(&canon).map_err(|e| format!("无法读取图片信息: {e}"))?;
    if !meta.is_file() {
        return Err("目标不是常规文件".into());
    }
    if meta.len() == 0 || meta.len() > MAX_LOCAL_IMAGE_BYTES {
        return Err("图片大小超出限制".into());
    }
    Ok((canon, meta))
}

fn sniff_jpeg_dimensions_64(head: &[u8]) -> (u32, u32) {
    let mut i = 2;
    while i + 1 < head.len() {
        if head[i] != 0xff {
            i += 1;
            continue;
        }
        while i < head.len() && head[i] == 0xff {
            i += 1;
        }
        if i >= head.len() {
            break;
        }
        let marker = head[i];
        i += 1;
        // Standalone markers (TEM, RST0..RST7, SOI, EOI) carry no length field.
        if matches!(marker, 0x00 | 0x01 | 0xd0..=0xd9) {
            continue;
        }
        if matches!(
            marker,
            0xc0 | 0xc1 | 0xc2 | 0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
        ) {
            if i + 7 <= head.len() {
                let h = u16::from_be_bytes([head[i + 3], head[i + 4]]) as u32;
                let w = u16::from_be_bytes([head[i + 5], head[i + 6]]) as u32;
                return (w, h);
            }
            break;
        }
        if i + 2 <= head.len() {
            let seg_len = u16::from_be_bytes([head[i], head[i + 1]]) as usize;
            if seg_len < 2 {
                break;
            }
            i += seg_len;
        } else {
            break;
        }
    }
    (0, 0)
}

fn sniff_image_header_64(
    head: &[u8],
    file_name: &str,
) -> Option<(&'static str, &'static str, u32, u32)> {
    if head.starts_with(&[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) {
        let (w, h) = if head.len() >= 24 && &head[12..16] == b"IHDR" {
            (
                u32::from_be_bytes([head[16], head[17], head[18], head[19]]),
                u32::from_be_bytes([head[20], head[21], head[22], head[23]]),
            )
        } else {
            (0, 0)
        };
        return Some(("image/png", "png", w, h));
    }
    if head.starts_with(&[0xff, 0xd8, 0xff]) {
        let (w, h) = sniff_jpeg_dimensions_64(head);
        return Some(("image/jpeg", "jpg", w, h));
    }
    if head.len() >= 10 && (head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a")) {
        let w = u16::from_le_bytes([head[6], head[7]]) as u32;
        let h = u16::from_le_bytes([head[8], head[9]]) as u32;
        return Some(("image/gif", "gif", w, h));
    }
    if head.len() >= 12 && &head[0..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        let (w, h) = if head.len() >= 30
            && &head[12..16] == b"VP8 "
            && head[23] == 0x9d
            && head[24] == 0x01
            && head[25] == 0x2a
        {
            (
                (u16::from_le_bytes([head[26], head[27]]) & 0x3fff) as u32,
                (u16::from_le_bytes([head[28], head[29]]) & 0x3fff) as u32,
            )
        } else if head.len() >= 25 && &head[12..16] == b"VP8L" && head[20] == 0x2f {
            let bits = u32::from_le_bytes([head[21], head[22], head[23], head[24]]);
            ((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1)
        } else if head.len() >= 30 && &head[12..16] == b"VP8X" {
            let w = 1 + (head[24] as u32 | ((head[25] as u32) << 8) | ((head[26] as u32) << 16));
            let h = 1 + (head[27] as u32 | ((head[28] as u32) << 8) | ((head[29] as u32) << 16));
            (w, h)
        } else {
            (0, 0)
        };
        return Some(("image/webp", "webp", w, h));
    }
    if file_name.contains("tty-graphics-protocol") {
        return Some(("image/png", "png", 0, 0));
    }
    None
}

fn is_allowed_image_bytes(bytes: &[u8], file_name: &str) -> bool {
    sniff_image_header_64(bytes, file_name).is_some()
}

fn stage_temp_image(file: &mut std::fs::File, ext: &str) -> Result<PathBuf, String> {
    use std::io::{Seek, SeekFrom};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT_STAGE_ID: AtomicU64 = AtomicU64::new(1);

    let stage_dir = std::env::temp_dir().join(IMAGE_STAGE_DIR_NAME);
    std::fs::create_dir_all(&stage_dir).map_err(|e| format!("无法创建临时图片目录: {e}"))?;

    let seq = NEXT_STAGE_ID.fetch_add(1, Ordering::Relaxed);
    if seq % 32 == 0 {
        if let Ok(entries) = std::fs::read_dir(&stage_dir) {
            for entry in entries.flatten() {
                if let Ok(meta) = entry.metadata() {
                    if let Ok(modified) = meta.modified() {
                        if modified.elapsed().is_ok_and(|age| age > Duration::from_secs(3600)) {
                            let _ = std::fs::remove_file(entry.path());
                        }
                    }
                }
            }
        }
    }

    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let staged_path = stage_dir.join(format!("img-{}-{ts}-{seq}.{ext}", std::process::id()));
    file.seek(SeekFrom::Start(0))
        .map_err(|e| format!("无法重置图片读取偏移: {e}"))?;
    let mut dst = std::fs::File::create(&staged_path)
        .map_err(|e| format!("无法创建缓存图片: {e}"))?;
    std::io::copy(file, &mut dst).map_err(|e| format!("缓存临时图片失败: {e}"))?;
    Ok(staged_path)
}

fn read_local_image_bytes(path: &str) -> Result<Vec<u8>, String> {
    let (canon, _) = validate_local_image_path(path)?;
    let bytes = std::fs::read(&canon).map_err(|e| format!("读取图片失败: {e}"))?;
    let file_name = canon
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    if !is_allowed_image_bytes(&bytes, &file_name) {
        return Err("不支持的图片格式".into());
    }
    Ok(bytes)
}

#[tauri::command]
pub fn local_term_read_image(path: String) -> Result<tauri::ipc::Response, String> {
    Ok(tauri::ipc::Response::new(read_local_image_bytes(&path)?))
}

#[tauri::command]
pub fn local_term_stat_image(
    path: String,
    delete_after: Option<bool>,
) -> Result<LocalImageStat, String> {
    let (canon, _) = validate_local_image_path(&path)?;
    let mut file = std::fs::File::open(&canon).map_err(|e| format!("无法打开图片: {e}"))?;
    let mut head = [0u8; 64];
    let mut read_total = 0;
    while read_total < head.len() {
        let n = file
            .read(&mut head[read_total..])
            .map_err(|e| format!("读取图片头失败: {e}"))?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    let file_name = canon
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let (mime, ext, width, height) = sniff_image_header_64(&head[..read_total], &file_name)
        .ok_or_else(|| "不支持的图片格式".to_string())?;

    let url_path = if delete_after == Some(true) {
        stage_temp_image(&mut file, ext)?
            .to_string_lossy()
            .into_owned()
    } else {
        canon.to_string_lossy().into_owned()
    };

    Ok(LocalImageStat {
        url_path,
        width,
        height,
        mime: mime.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::{
        base64_encode, decode_header, encode_frame, encode_key_alias_bytes, encode_resize_payload,
        local_term_stat_image, normalize_hc_key_alias, read_local_image_bytes, sanitize_display,
        IMAGE_STAGE_DIR_NAME,
    };
    use serde_json::json;

    #[test]
    fn frame_round_trip() {
        let frame = encode_frame(7, 3, b"abcd");
        assert_eq!(frame.len(), 13);
        let hdr: [u8; 9] = frame[0..9].try_into().unwrap();
        let (ch, kind, len) = decode_header(&hdr);
        assert_eq!((ch, kind, len), (7, 3, 4));
        assert_eq!(&frame[9..], b"abcd");
    }

    #[test]
    fn resize_payload_is_little_endian() {
        assert_eq!(encode_resize_payload(120, 40), [120, 0, 40, 0]);
    }

    #[test]
    fn sanitize_display_keeps_valid_fields() {
        let v = json!({ "fg": "#f4eef8", "bg": "bad", "cell": [500, 0] });
        let out = sanitize_display(Some(&v)).unwrap();
        assert_eq!(out["fg"], "#f4eef8");
        assert!(out.get("bg").is_none());
        assert_eq!(out["cell"], json!([200, 1]));
    }

    #[test]
    fn base64_encode_matches_standard() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"hello world"), "aGVsbG8gd29ybGQ=");
    }

    #[test]
    fn local_image_reader_validates_format_and_blocked_dirs() {
        let dir = std::env::temp_dir().join(format!("herdr-pocket-img-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".ssh")).unwrap();

        let png = dir.join("avatar.png");
        let mut png_bytes = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        png_bytes.extend_from_slice(b"\x00\x00\x00\x0dIHDR");
        std::fs::write(&png, &png_bytes).unwrap();
        assert_eq!(read_local_image_bytes(&png.to_string_lossy()).unwrap(), png_bytes);

        let txt = dir.join("note.txt");
        std::fs::write(&txt, b"hello plain text").unwrap();
        assert!(read_local_image_bytes(&txt.to_string_lossy()).is_err());

        let blocked = dir.join(".ssh").join("secret.png");
        std::fs::write(&blocked, &png_bytes).unwrap();
        assert!(read_local_image_bytes(&blocked.to_string_lossy()).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn local_term_stat_image_sniffs_headers_and_stages_temp_files() {
        let dir = std::env::temp_dir().join(format!("herdr-pocket-stat-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join(".ssh")).unwrap();

        // PNG 320x240
        let png_path = dir.join("shot.png");
        let mut png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&320u32.to_be_bytes());
        png.extend_from_slice(&240u32.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0]);
        std::fs::write(&png_path, &png).unwrap();

        let stat_png = local_term_stat_image(png_path.to_string_lossy().into_owned(), None).unwrap();
        assert_eq!(stat_png.width, 320);
        assert_eq!(stat_png.height, 240);
        assert_eq!(stat_png.mime, "image/png");
        assert_eq!(
            std::path::Path::new(&stat_png.url_path),
            std::fs::canonicalize(&png_path).unwrap()
        );

        // Staging delete_after = Some(true)
        let stat_staged =
            local_term_stat_image(png_path.to_string_lossy().into_owned(), Some(true)).unwrap();
        assert_eq!(stat_staged.width, 320);
        assert_eq!(stat_staged.height, 240);
        assert_eq!(stat_staged.mime, "image/png");
        assert!(stat_staged.url_path.contains(IMAGE_STAGE_DIR_NAME));
        assert!(stat_staged.url_path.ends_with(".png"));
        assert_eq!(std::fs::read(&stat_staged.url_path).unwrap(), png);
        let _ = std::fs::remove_file(&stat_staged.url_path);

        // GIF 640x480
        let gif_path = dir.join("anim.gif");
        let mut gif = b"GIF89a".to_vec();
        gif.extend_from_slice(&640u16.to_le_bytes());
        gif.extend_from_slice(&480u16.to_le_bytes());
        gif.extend_from_slice(&[0u8; 6]);
        std::fs::write(&gif_path, &gif).unwrap();
        let stat_gif = local_term_stat_image(gif_path.to_string_lossy().into_owned(), None).unwrap();
        assert_eq!((stat_gif.width, stat_gif.height, stat_gif.mime.as_str()), (640, 480, "image/gif"));

        // JPEG SOF0 1024x768 within 64 bytes
        let jpg_path = dir.join("photo.jpg");
        let mut jpg = vec![0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08];
        jpg.extend_from_slice(&768u16.to_be_bytes());
        jpg.extend_from_slice(&1024u16.to_be_bytes());
        jpg.extend_from_slice(&[3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]);
        std::fs::write(&jpg_path, &jpg).unwrap();
        let stat_jpg = local_term_stat_image(jpg_path.to_string_lossy().into_owned(), None).unwrap();
        assert_eq!((stat_jpg.width, stat_jpg.height, stat_jpg.mime.as_str()), (1024, 768, "image/jpeg"));

        // WebP VP8 lossy 800x600
        let webp_path = dir.join("pic.webp");
        let mut webp = b"RIFF".to_vec();
        webp.extend_from_slice(&26u32.to_le_bytes());
        webp.extend_from_slice(b"WEBPVP8 ");
        webp.extend_from_slice(&14u32.to_le_bytes());
        webp.extend_from_slice(&[0, 0, 0, 0x9d, 0x01, 0x2a]);
        webp.extend_from_slice(&800u16.to_le_bytes());
        webp.extend_from_slice(&600u16.to_le_bytes());
        std::fs::write(&webp_path, &webp).unwrap();
        let stat_webp = local_term_stat_image(webp_path.to_string_lossy().into_owned(), None).unwrap();
        assert_eq!((stat_webp.width, stat_webp.height, stat_webp.mime.as_str()), (800, 600, "image/webp"));

        // Rejects blocked dirs and non-images
        let blocked = dir.join(".ssh").join("secret.png");
        std::fs::write(&blocked, &png).unwrap();
        assert!(local_term_stat_image(blocked.to_string_lossy().into_owned(), None).is_err());

        let txt = dir.join("plain.txt");
        std::fs::write(&txt, b"not an image").unwrap();
        assert!(local_term_stat_image(txt.to_string_lossy().into_owned(), None).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn base64_decode_handles_fast_path_padding_and_whitespace() {
        use super::base64_decode;
        assert_eq!(base64_decode(b"").unwrap(), b"");
        assert_eq!(base64_decode(b"Zg==").unwrap(), b"f");
        assert_eq!(base64_decode(b"Zm8=").unwrap(), b"fo");
        assert_eq!(base64_decode(b"aGVsbG8gd29ybGQ=").unwrap(), b"hello world");
        assert_eq!(base64_decode(b"aGVs\nbG8g\r\nd29y\tbGQ=").unwrap(), b"hello world");
        let raw: Vec<u8> = (0u8..=255).cycle().take(1000).collect();
        let enc = base64_encode(&raw);
        assert_eq!(base64_decode(enc.as_bytes()).unwrap(), raw);
        assert!(base64_decode(b"!!!").is_none());
        assert!(base64_decode(b"A").is_none());
    }

    #[test]
    fn bmp_v4_encoder_writes_122_byte_header_and_top_down_rgba_pixels() {
        use super::build_bmp_v4_from_pixels;

        let rgba = [255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 10, 20, 30, 0];
        let bmp = build_bmp_v4_from_pixels(2, 2, 32, &rgba).unwrap();
        assert_eq!(bmp.len(), 122 + 16);
        assert_eq!(&bmp[0..2], b"BM");
        assert_eq!(u32::from_le_bytes(bmp[2..6].try_into().unwrap()), 138);
        assert_eq!(u32::from_le_bytes(bmp[10..14].try_into().unwrap()), 122);
        assert_eq!(u32::from_le_bytes(bmp[14..18].try_into().unwrap()), 108);
        assert_eq!(i32::from_le_bytes(bmp[18..22].try_into().unwrap()), 2);
        assert_eq!(i32::from_le_bytes(bmp[22..26].try_into().unwrap()), -2);
        assert_eq!(u16::from_le_bytes(bmp[28..30].try_into().unwrap()), 32);
        assert_eq!(u32::from_le_bytes(bmp[30..34].try_into().unwrap()), 3);
        assert_eq!(u32::from_le_bytes(bmp[54..58].try_into().unwrap()), 0x0000_00ff);
        assert_eq!(u32::from_le_bytes(bmp[58..62].try_into().unwrap()), 0x0000_ff00);
        assert_eq!(u32::from_le_bytes(bmp[62..66].try_into().unwrap()), 0x00ff_0000);
        assert_eq!(u32::from_le_bytes(bmp[66..70].try_into().unwrap()), 0xff00_0000);
        assert_eq!(&bmp[122..], &rgba);

        let rgb = [10, 20, 30, 40, 50, 60];
        let bmp24 = build_bmp_v4_from_pixels(2, 1, 24, &rgb).unwrap();
        assert_eq!(bmp24.len(), 122 + 8);
        assert_eq!(i32::from_le_bytes(bmp24[22..26].try_into().unwrap()), -1);
        assert_eq!(&bmp24[122..], &[10, 20, 30, 255, 40, 50, 60, 255]);
    }

    #[test]
    fn apc_stream_intercepts_chunked_f32_and_f100_across_frame_boundaries() {
        let _guard = super::MEM_IMAGE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use super::{get_mem_image, ChannelApcStream};

        let rgba = vec![
            255, 10, 20, 255, 30, 40, 50, 200,
            60, 70, 80, 100, 90, 100, 110, 0,
        ];
        let b64 = base64_encode(&rgba);
        let split_at = b64.len() / 2;
        let stream_bytes = format!(
            "hello \x1b_Ga=T,f=32,s=2,v=2,i=42,p=7,c=2,r=1,x=1,y=1,w=2,h=2,X=2,Y=3,C=1,U=0,z=-1,q=2,m=1;{}\x1b\\\
             \x1b_Gm=0;{}\x1b\\ world",
            &b64[..split_at],
            &b64[split_at..],
        );

        // Feed 1 byte at a time to exercise every prefix, suffix, and frame split.
        let mut parser = ChannelApcStream::default();
        let mut out = Vec::new();
        for b in stream_bytes.as_bytes().chunks(1) {
            let res = parser.push(b);
            assert!(res.auto_replies.is_empty());
            out.extend_from_slice(&res.out_bytes);
        }
        let out_str = String::from_utf8(out).unwrap();
        assert!(out_str.starts_with("hello \x1b_G"), "{out_str}");
        assert!(out_str.ends_with(" world"), "{out_str}");
        assert!(out_str.contains(";pocket-mem:"), "{out_str}");
        assert!(out_str.contains("/2x2\x1b\\"), "{out_str}");
        assert!(out_str.contains("a=T"));
        assert!(out_str.contains("i=42"));
        assert!(out_str.contains("p=7"));
        assert!(out_str.contains("c=2,r=1"));
        assert!(out_str.contains("X=2,Y=3"));
        assert!(out_str.contains("C=1,U=0,z=-1,q=2"));
        assert!(out_str.contains("t=d,m=0,s=2,v=2"));

        let mem_part = out_str.split(";pocket-mem:").nth(1).unwrap();
        let mem_id: u64 = mem_part.split('/').next().unwrap().parse().unwrap();
        let (mime, cached) = get_mem_image(mem_id).unwrap();
        assert_eq!(mime, "image/bmp");
        assert_eq!(&cached[122..], rgba.as_slice());

        // f=100 PNG via C1 \x9fG...\x9c and BEL \x1b_G...\x07
        let mut png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&64u32.to_be_bytes());
        png.extend_from_slice(&32u32.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0]);
        let png_b64 = base64_encode(&png);
        let mut c1_stream = Vec::new();
        c1_stream.extend_from_slice(b"pre");
        c1_stream.extend_from_slice(format!("\x1b_Ga=t,f=100,i=8;{png_b64}\x07").as_bytes());
        c1_stream.extend_from_slice(&[0x9f, b'G']);
        c1_stream.extend_from_slice(format!("a=T,f=100,i=9;{png_b64}").as_bytes());
        c1_stream.push(0x9c);
        c1_stream.extend_from_slice(b"post");

        let mut parser2 = ChannelApcStream::default();
        let mut out2 = Vec::new();
        for chunk in c1_stream.chunks(3) {
            out2.extend_from_slice(&parser2.push(chunk).out_bytes);
        }
        let out2_str = String::from_utf8(out2).unwrap();
        assert!(out2_str.starts_with("pre\x1b_G"));
        assert!(out2_str.contains("/64x32\x1b\\"));
        assert!(out2_str.ends_with("post"));
        let ids: Vec<u64> = out2_str
            .split(";pocket-mem:")
            .skip(1)
            .map(|s| s.split('/').next().unwrap().parse::<u64>().unwrap())
            .collect();
        assert_eq!(ids.len(), 2);
        for id in ids {
            let (m, bytes) = get_mem_image(id).unwrap();
            assert_eq!(m, "image/png");
            assert_eq!(bytes.as_slice(), png.as_slice());
        }
    }

    #[test]
    fn apc_stream_unlinks_probes_and_t_files_safely_and_preserves_utf8() {
        let _guard = super::MEM_IMAGE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use super::{get_mem_image, ChannelApcStream};

        let dir = std::env::temp_dir().join(format!("herdr-apc-probe-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // 1. Probe with q=2 (herdr FileTransport style): unlink + strip + no reply
        let probe_q2 = dir.join("tty-graphics-protocol-probe-q2");
        std::fs::write(&probe_q2, [0, 0, 0, 0]).unwrap();
        let probe_q2_b64 = base64_encode(probe_q2.to_string_lossy().as_bytes());
        let mut parser = ChannelApcStream::default();
        let r1 = parser.push(format!("A\x1b_Ga=q,t=t,f=32,s=1,v=1,i=1,q=2;{probe_q2_b64}\x1b\\B").as_bytes());
        assert_eq!(r1.out_bytes, b"AB");
        assert!(r1.auto_replies.is_empty());
        assert!(!probe_q2.exists());

        // 2. Probe with q=0: unlink + strip + OK reply
        let probe_q0 = dir.join("tty-graphics-protocol-probe-q0");
        std::fs::write(&probe_q0, [0, 0, 0, 0]).unwrap();
        let probe_q0_b64 = base64_encode(probe_q0.to_string_lossy().as_bytes());
        let r2 = parser.push(format!("\x1b_Ga=q,t=t,f=32,s=1,v=1,i=55,q=0;{probe_q0_b64}\x1b\\").as_bytes());
        assert!(r2.out_bytes.is_empty());
        assert_eq!(r2.auto_replies, vec![b"\x1b_Gi=55;OK\x1b\\".to_vec()]);
        assert!(!probe_q0.exists());

        // 3. t=t temp image read into memory THEN unlinked; t=f kept on disk
        let temp_rgba = dir.join("tty-graphics-protocol-1");
        std::fs::write(&temp_rgba, [1, 2, 3, 255]).unwrap();
        let temp_b64 = base64_encode(temp_rgba.to_string_lossy().as_bytes());
        let r3 = parser.push(format!("\x1b_Ga=T,t=t,f=32,s=1,v=1,i=77,q=2;{temp_b64}\x1b\\").as_bytes());
        assert!(!temp_rgba.exists(), "t=t file must be unlinked after ingest");
        let r3_str = String::from_utf8(r3.out_bytes).unwrap();
        let id3: u64 = r3_str.split(";pocket-mem:").nth(1).unwrap().split('/').next().unwrap().parse().unwrap();
        assert_eq!(&get_mem_image(id3).unwrap().1[122..], &[1, 2, 3, 255]);

        let perm_png = dir.join("keep.png");
        let mut png = vec![0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&12u32.to_be_bytes());
        png.extend_from_slice(&16u32.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0]);
        std::fs::write(&perm_png, &png).unwrap();
        let perm_b64 = base64_encode(perm_png.to_string_lossy().as_bytes());
        let r4 = parser.push(format!("\x1b_Ga=T,t=f,f=100,i=78;{perm_b64}\x1b\\").as_bytes());
        assert!(perm_png.exists(), "t=f file must stay on disk");
        assert!(String::from_utf8(r4.out_bytes).unwrap().contains("/12x16\x1b\\"));

        // 4. UTF-8 multi-byte sequences containing 0x9f (e.g. `ßG`, `🚀G`) and o=z / a=p / a=d pass untouched
        let passthrough = "ßG 🚀G \x1b_Ga=T,o=z,f=32,s=1,v=1;eJw=\x1b\\ \x1b_Ga=p,i=77\x1b\\ \x1b_Ga=d,d=a\x1b\\";
        let mut out_pt = Vec::new();
        for ch in passthrough.as_bytes().chunks(1) {
            out_pt.extend_from_slice(&parser.push(ch).out_bytes);
        }
        assert_eq!(out_pt, passthrough.as_bytes());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mem_image_cache_enforces_64_entry_lru_bound() {
        let _guard = super::MEM_IMAGE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use super::{get_mem_image, insert_mem_image};

        let first = insert_mem_image("image/png", vec![1, 2, 3]).unwrap();
        let mut ids = vec![first];
        for i in 1..64 {
            ids.push(insert_mem_image("image/png", vec![i as u8; 4]).unwrap());
        }
        // Touch `first` so it becomes MRU and `ids[1]` becomes LRU.
        assert!(get_mem_image(first).is_some());
        let extra = insert_mem_image("image/png", vec![99; 4]).unwrap();
        assert!(get_mem_image(extra).is_some());
        assert!(get_mem_image(first).is_some(), "MRU entry must survive eviction");
        assert!(get_mem_image(ids[1]).is_none(), "LRU entry must be evicted at cap");
    }

    #[test]
    fn parse_size_event_extracts_valid_terminal_dimensions() {
        use super::parse_size_event;
        use serde_json::json;

        let valid = json!({
            "jsonrpc": "2.0",
            "method": "event",
            "params": { "type": "size", "terminal": "t1bf", "data": { "cols": 120, "rows": 40 } }
        });
        let parsed = parse_size_event(&valid).expect("valid size event should parse");
        assert_eq!(parsed.terminal, "t1bf");
        assert_eq!(parsed.cols, 120);
        assert_eq!(parsed.rows, 40);

        let zero_rows = json!({
            "method": "event",
            "params": { "type": "size", "terminal": "t1bf", "data": { "cols": 120, "rows": 0 } }
        });
        assert!(parse_size_event(&zero_rows).is_none());

        let other_type = json!({
            "method": "event",
            "params": { "type": "doc", "terminal": "t1bf", "data": { "cols": 120, "rows": 40 } }
        });
        assert!(parse_size_event(&other_type).is_none());
    }

    #[test]
    fn apc_stream_answers_direct_query_and_ingests_zlib_immediately() {
        let _guard = super::MEM_IMAGE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use super::{base64_encode, get_mem_image, ChannelApcStream};
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write;

        let mut parser = ChannelApcStream::default();

        // Exact yazi probe under TERM_PROGRAM=herdr: must reply OK immediately in Rust
        let probe = b"hdr\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\tail";
        let pr = parser.push(probe);
        assert_eq!(pr.out_bytes, b"hdrtail");
        assert_eq!(pr.auto_replies, vec![b"\x1b_Gi=31;OK\x1b\\".to_vec()]);

        // Valid o=z zlib-compressed f=32 RGBA image must decompress and store into pocket-mem:
        let rgba = [12u8, 34, 56, 255, 78, 90, 123, 200];
        let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(&rgba).unwrap();
        let compressed = enc.finish().unwrap();
        let z_b64 = base64_encode(&compressed);
        let zr = parser.push(
            format!("\x1b_Ga=T,o=z,f=32,s=2,v=1,i=88;{z_b64}\x1b\\").as_bytes(),
        );
        assert_eq!(zr.auto_replies, vec![b"\x1b_Gi=88;OK\x1b\\".to_vec()]);
        let out_s = String::from_utf8(zr.out_bytes).unwrap();
        assert!(out_s.contains("q=2"), "{out_s}");
        assert!(out_s.contains("/2x1\x1b\\"), "{out_s}");
        let mem_id: u64 = out_s
            .split(";pocket-mem:")
            .nth(1)
            .unwrap()
            .split('/')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        let (mime, cached) = get_mem_image(mem_id).unwrap();
        assert_eq!(mime, "image/bmp");
        assert_eq!(&cached[122..], &rgba);
    }

    #[cfg(unix)]
    #[test]
    fn apc_stream_supports_posix_shm_query_and_upload_without_leading_slash() {
        let _guard = super::MEM_IMAGE_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use super::{base64_encode, get_mem_image, ChannelApcStream};

        let raw_name = format!("hp_shm_{}", std::process::id());
        let cname = std::ffi::CString::new(format!("/{raw_name}")).unwrap();
        let rgba = [200u8, 100, 50, 255, 10, 20, 30, 128];

        // Helper to create & populate POSIX shm object on macOS/Unix (unlink first if leftover).
        let create_shm = |data: &[u8]| unsafe {
            libc::shm_unlink(cname.as_ptr());
            let fd = libc::shm_open(
                cname.as_ptr(),
                libc::O_CREAT | libc::O_RDWR,
                0o600 as libc::c_uint,
            );
            assert!(fd >= 0, "shm_open failed");
            assert_eq!(libc::ftruncate(fd, data.len() as libc::off_t), 0);
            let ptr = libc::mmap(
                std::ptr::null_mut(),
                data.len(),
                libc::PROT_WRITE,
                libc::MAP_SHARED,
                fd,
                0,
            );
            assert_ne!(ptr, libc::MAP_FAILED);
            std::ptr::copy_nonoverlapping(data.as_ptr(), ptr as *mut u8, data.len());
            libc::munmap(ptr, data.len());
            libc::close(fd);
        };

        let mut parser = ChannelApcStream::default();
        let name_b64 = base64_encode(raw_name.as_bytes());

        // 1. a=q,t=s probe (without leading slash, matching kitten icat)
        create_shm(&[0, 0, 0]);
        let qr = parser.push(format!("\x1b_Gi=3,f=24,t=s,s=1,v=1,a=q;{name_b64}\x1b\\").as_bytes());
        assert!(qr.out_bytes.is_empty());
        assert_eq!(qr.auto_replies, vec![b"\x1b_Gi=3;OK\x1b\\".to_vec()]);
        unsafe {
            assert!(libc::shm_open(cname.as_ptr(), libc::O_RDONLY, 0) < 0);
        }

        // 2. a=T,t=s image upload
        create_shm(&rgba);
        let ur = parser.push(
            format!("\x1b_Ga=T,t=s,f=32,s=2,v=1,i=4,I=9;{name_b64}\x1b\\").as_bytes(),
        );
        assert_eq!(ur.auto_replies, vec![b"\x1b_Gi=4,I=9;OK\x1b\\".to_vec()]);
        let out_s = String::from_utf8(ur.out_bytes).unwrap();
        let mem_id: u64 = out_s
            .split(";pocket-mem:")
            .nth(1)
            .unwrap()
            .split('/')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(&get_mem_image(mem_id).unwrap().1[122..], &rgba);
        unsafe {
            assert!(libc::shm_open(cname.as_ptr(), libc::O_RDONLY, 0) < 0);
        }
    }

    #[test]
    fn key_aliases_and_vt_sequences_match_hc() {
        assert_eq!(normalize_hc_key_alias("Return").as_deref(), Some("enter"));
        assert_eq!(normalize_hc_key_alias("Escape").as_deref(), Some("esc"));
        assert_eq!(normalize_hc_key_alias("1").as_deref(), Some("1"));
        assert_eq!(normalize_hc_key_alias("unknown-key"), None);

        assert_eq!(encode_key_alias_bytes("enter").as_deref(), Some(&b"\r"[..]));
        assert_eq!(encode_key_alias_bytes("esc").as_deref(), Some(&b"\x1b"[..]));
        assert_eq!(encode_key_alias_bytes("shift+tab").as_deref(), Some(&b"\x1b[Z"[..]));
        assert_eq!(encode_key_alias_bytes("ctrl+c").as_deref(), Some(&b"\x03"[..]));
        assert_eq!(encode_key_alias_bytes("5").as_deref(), Some(&b"5"[..]));
    }

    #[test]
    fn early_buffer_preserves_close_frame_at_frame_and_byte_caps() {
        use super::{
            push_early_frame, EarlyBuffer, KIND_CLOSE, KIND_DATA, MAX_EARLY_BYTES,
            MAX_EARLY_FRAMES,
        };
        // 1. Saturate by byte cap (4 MiB): extra DATA is dropped, KIND_CLOSE is preserved.
        let mut by_bytes = EarlyBuffer::default();
        push_early_frame(&mut by_bytes, KIND_DATA, vec![b'a'; MAX_EARLY_BYTES], MAX_EARLY_BYTES);
        assert_eq!(by_bytes.frames.len(), 1);
        push_early_frame(&mut by_bytes, KIND_DATA, vec![b'b'; 64], 64);
        assert_eq!(by_bytes.frames.len(), 1, "DATA past MAX_EARLY_BYTES must be dropped");
        push_early_frame(&mut by_bytes, KIND_CLOSE, Vec::new(), 0);
        push_early_frame(&mut by_bytes, KIND_CLOSE, Vec::new(), 0);
        assert_eq!(by_bytes.frames.len(), 2, "KIND_CLOSE must be preserved once past byte cap");
        assert_eq!(by_bytes.frames.last().map(|(k, _)| *k), Some(KIND_CLOSE));

        // 2. Saturate by frame count cap (MAX_EARLY_FRAMES): extra DATA is dropped, KIND_CLOSE is preserved.
        let mut by_frames = EarlyBuffer::default();
        for _ in 0..MAX_EARLY_FRAMES {
            push_early_frame(&mut by_frames, KIND_DATA, vec![b'x'], 1);
        }
        assert_eq!(by_frames.frames.len(), MAX_EARLY_FRAMES);
        push_early_frame(&mut by_frames, KIND_DATA, vec![b'y'], 1);
        assert_eq!(
            by_frames.frames.len(),
            MAX_EARLY_FRAMES,
            "DATA past MAX_EARLY_FRAMES must be dropped"
        );
        push_early_frame(&mut by_frames, KIND_CLOSE, Vec::new(), 0);
        assert_eq!(
            by_frames.frames.len(),
            MAX_EARLY_FRAMES + 1,
            "KIND_CLOSE must be preserved even when MAX_EARLY_FRAMES is reached"
        );
        assert_eq!(by_frames.frames.last().map(|(k, _)| *k), Some(KIND_CLOSE));
    }

    #[test]
    fn events_channel_close_clears_channel_and_resets_buffers() {
        use super::handle_events_channel_close;
        let mut events_channel = Some(7u32);
        let mut events_buf = b"partial-line".to_vec();
        let mut events_consumed = 12_345usize;

        assert!(!handle_events_channel_close(
            &mut events_channel,
            99,
            &mut events_buf,
            &mut events_consumed
        ));
        assert_eq!(events_channel, Some(7));
        assert_eq!(events_buf, b"partial-line");
        assert_eq!(events_consumed, 12_345);

        assert!(handle_events_channel_close(
            &mut events_channel,
            7,
            &mut events_buf,
            &mut events_consumed
        ));
        assert_eq!(events_channel, None);
        assert!(events_buf.is_empty());
        assert_eq!(events_consumed, 0);
    }

    #[test]
    fn pure_osc_title_chunk_scanner_matches_hostd_contract() {
        use super::is_pure_osc_title_chunk;

        // Valid pure OSC 0/1/2 title sequences (BEL and ST terminators, multi-sequence, empty title).
        assert!(is_pure_osc_title_chunk("\x1b]0;⠋ working\x07".as_bytes()));
        assert!(is_pure_osc_title_chunk(b"\x1b]1;tab title\x07"));
        assert!(is_pure_osc_title_chunk(b"\x1b]2;title\x1b\\"));
        assert!(is_pure_osc_title_chunk(
            "\x1b]0;⠋ step 1\x07\x1b]2;step 2\x1b\\".as_bytes()
        ));
        assert!(is_pure_osc_title_chunk(b"\x1b]0;\x07"));
        assert!(is_pure_osc_title_chunk(b"\x1b]2;\x1b\\"));

        // Non-title output, mixed payloads, CSI, non-0/1/2 OSC, malformed/unterminated escapes.
        assert!(!is_pure_osc_title_chunk(b""));
        assert!(!is_pure_osc_title_chunk(b"\x1b]0;"));
        assert!(!is_pure_osc_title_chunk(b"hello world\r\n"));
        assert!(!is_pure_osc_title_chunk(
            "\x1b]0;⠋ working\x07real output".as_bytes()
        ));
        assert!(!is_pure_osc_title_chunk(
            "prefix\x1b]0;⠋ working\x07".as_bytes()
        ));
        assert!(!is_pure_osc_title_chunk(b"\x1b[2J\x1b[H"));
        assert!(!is_pure_osc_title_chunk(
            "\x1b]0;⠋ working\x07\x1b[32mok\x1b[0m".as_bytes()
        ));
        assert!(!is_pure_osc_title_chunk(
            b"\x1b]8;;https://example.com\x07"
        ));
        assert!(!is_pure_osc_title_chunk(b"\x1b]52;c;YWJj\x07"));
        assert!(!is_pure_osc_title_chunk(b"\x1b]0;unterminated title"));
        assert!(!is_pure_osc_title_chunk(b"\x1b]0;bad\x1b[31m\x07"));
        assert!(!is_pure_osc_title_chunk(b"\x1b]0;ok\x07\x1b]"));
    }

    #[test]
    fn osc_title_throttle_caps_12hz_spinner_burst_without_delaying_output_or_resizes() {
        use super::{
            OscTitleThrottleState, MAX_ATTACH_HISTORY_LINES, OSC_ONLY_TITLE_MIN_INTERVAL,
            PREATTACH_HISTORY_LINES,
        };
        use std::time::{Duration, Instant};

        assert_eq!(OSC_ONLY_TITLE_MIN_INTERVAL, Duration::from_millis(1_000));
        assert!(PREATTACH_HISTORY_LINES <= 1_000 && PREATTACH_HISTORY_LINES > 0);
        assert!(MAX_ATTACH_HISTORY_LINES <= 4_000 && MAX_ATTACH_HISTORY_LINES >= PREATTACH_HISTORY_LINES);

        let mut throttle = OscTitleThrottleState::default();
        let t0 = Instant::now();
        let dims = Some((120u16, 36u16));
        let osc = "\x1b]0;⠋ working\x07".as_bytes();

        // Simulate 12.5 Hz (every 80ms) pure OSC spinner flood for 1 second -> only 1st emits!
        let mut emitted = 0usize;
        for step in 0..12 {
            let now = t0 + Duration::from_millis(step * 80);
            if throttle.should_emit(osc, dims, now, OSC_ONLY_TITLE_MIN_INTERVAL) {
                emitted += 1;
            }
        }
        assert_eq!(emitted, 1, "12.5 Hz pure OSC burst within 1s must emit exactly once");

        // Real output inside the throttle window MUST pass immediately.
        assert!(throttle.should_emit(
            b"real terminal output\r\n",
            dims,
            t0 + Duration::from_millis(200),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        ));
        // Mixed title + visible text MUST pass immediately.
        assert!(throttle.should_emit(
            "\x1b]0;⠋\x07visible".as_bytes(),
            dims,
            t0 + Duration::from_millis(240),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        ));
        // Another pure OSC title inside the same 1s window is still throttled.
        assert!(!throttle.should_emit(
            osc,
            dims,
            t0 + Duration::from_millis(500),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        ));
        // Dimension change bypasses the throttle window immediately.
        let resized = Some((140u16, 40u16));
        assert!(throttle.should_emit(
            osc,
            resized,
            t0 + Duration::from_millis(550),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        ));
        // Subsequent pure OSC at new dims within 1s is throttled again, then allowed at +1000ms.
        assert!(!throttle.should_emit(
            osc,
            resized,
            t0 + Duration::from_millis(1_500),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        ));
        assert!(throttle.should_emit(
            osc,
            resized,
            t0 + Duration::from_millis(1_550),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        ));
    }

    #[test]
    fn osc_title_throttle_trailing_edge_flushes_final_done_title_after_burst() {
        use super::{OscTitleThrottleState, OSC_ONLY_TITLE_MIN_INTERVAL};
        use std::time::{Duration, Instant};

        let mut throttle = OscTitleThrottleState::default();
        let t0 = Instant::now();
        let dims = Some((120u16, 36u16));
        let spinners = [
            "\x1b]0;⠋ step 1\x07",
            "\x1b]0;⠙ step 2\x07",
            "\x1b]0;⠹ step 3\x07",
            "\x1b]0;⠸ step 4\x07",
            "\x1b]0;⠼ step 5\x07",
            "\x1b]0;✓ Done\x07",
        ];

        let mut emitted: Vec<Vec<u8>> = Vec::new();
        for (idx, frame) in spinners.iter().enumerate() {
            let now = t0 + Duration::from_millis((idx as u64) * 80);
            if let Some(bytes) = throttle.process_chunk(
                frame.as_bytes().to_vec(),
                dims,
                now,
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ) {
                emitted.push(bytes);
            }
        }

        // Only the leading spinner emitted immediately; the final `✓ Done` is buffered.
        assert_eq!(emitted, vec![spinners[0].as_bytes().to_vec()]);
        assert!(throttle.has_pending());
        assert_eq!(
            throttle.next_flush_deadline(OSC_ONLY_TITLE_MIN_INTERVAL),
            Some(t0 + OSC_ONLY_TITLE_MIN_INTERVAL)
        );

        // 1ms before window expiry: still buffered, not emitted early.
        assert_eq!(
            throttle.flush_if_due(
                t0 + OSC_ONLY_TITLE_MIN_INTERVAL - Duration::from_millis(1),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None
        );
        assert!(throttle.has_pending());

        // Exactly at trailing edge (+1000ms): final suppressed `✓ Done` MUST be delivered.
        let flushed = throttle.flush_if_due(
            t0 + OSC_ONLY_TITLE_MIN_INTERVAL,
            OSC_ONLY_TITLE_MIN_INTERVAL,
        );
        assert_eq!(flushed, Some("\x1b]0;✓ Done\x07".as_bytes().to_vec()));
        assert!(!throttle.has_pending());
        assert_eq!(
            throttle.next_flush_deadline(OSC_ONLY_TITLE_MIN_INTERVAL),
            None
        );

        // No duplicate delivery on subsequent ticks.
        assert_eq!(
            throttle.flush_if_due(
                t0 + Duration::from_millis(1_500),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None
        );

        // A new pure OSC title arriving 200ms after the trailing flush starts a fresh 1s window.
        assert_eq!(
            throttle.process_chunk(
                "\x1b]2;next task\x1b\\".as_bytes().to_vec(),
                dims,
                t0 + Duration::from_millis(1_200),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None
        );
        assert_eq!(
            throttle.flush_if_due(
                t0 + Duration::from_millis(1_999),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None
        );
        assert_eq!(
            throttle.flush_if_due(
                t0 + Duration::from_millis(2_000),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            Some("\x1b]2;next task\x1b\\".as_bytes().to_vec())
        );
    }

    #[test]
    fn osc_title_throttle_flushes_pending_before_non_osc_and_resets_cleanly() {
        use super::{OscTitleThrottleState, OSC_ONLY_TITLE_MIN_INTERVAL};
        use std::time::{Duration, Instant};

        let mut throttle = OscTitleThrottleState::default();
        let t0 = Instant::now();
        let dims = Some((100u16, 30u16));

        // 1. Emit leading spinner, then suppress intermediate + final `✓ Done`.
        assert_eq!(
            throttle.process_chunk(
                "\x1b]0;⠋ working\x07".as_bytes().to_vec(),
                dims,
                t0,
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            Some("\x1b]0;⠋ working\x07".as_bytes().to_vec())
        );
        assert_eq!(
            throttle.process_chunk(
                "\x1b]0;⠙ working\x07".as_bytes().to_vec(),
                dims,
                t0 + Duration::from_millis(80),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None
        );
        assert_eq!(
            throttle.process_chunk(
                "\x1b]0;✓ Done\x07".as_bytes().to_vec(),
                dims,
                t0 + Duration::from_millis(160),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None
        );
        assert!(throttle.has_pending());

        // 2. Empty payload must not disturb or prematurely drop pending title.
        assert_eq!(
            throttle.process_chunk(
                Vec::new(),
                dims,
                t0 + Duration::from_millis(180),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            Some(Vec::new())
        );
        assert!(throttle.has_pending());

        // 3. Subsequent non-OSC output MUST flush pending `✓ Done` right BEFORE the output bytes.
        let combined = throttle.process_chunk(
            b"All tests passed\r\n".to_vec(),
            dims,
            t0 + Duration::from_millis(200),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        );
        assert_eq!(
            combined,
            Some("\x1b]0;✓ Done\x07All tests passed\r\n".as_bytes().to_vec())
        );
        assert!(!throttle.has_pending());
        assert_eq!(
            throttle.flush_if_due(
                t0 + Duration::from_secs(5),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None,
            "pending title already flushed with non-OSC chunk must not emit twice"
        );

        // 4. Subsequent pure non-OSC passes through untouched without duplicate OSC bytes.
        assert_eq!(
            throttle.process_chunk(
                b"$ ".to_vec(),
                dims,
                t0 + Duration::from_millis(250),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            Some(b"$ ".to_vec())
        );

        // 5. Mixed OSC + visible output after a buffered pure OSC preserves exact VT order.
        assert_eq!(
            throttle.process_chunk(
                "\x1b]0;✓ Done\x07".as_bytes().to_vec(),
                dims,
                t0 + Duration::from_millis(300),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None
        );
        assert_eq!(
            throttle.process_chunk(
                "\x1b]0;zsh\x07prompt$ ".as_bytes().to_vec(),
                dims,
                t0 + Duration::from_millis(350),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            Some("\x1b]0;✓ Done\x07\x1b]0;zsh\x07prompt$ ".as_bytes().to_vec())
        );
        assert!(!throttle.has_pending());

        // 6. Dimension change supersedes any buffered stale spinner title immediately.
        assert_eq!(
            throttle.process_chunk(
                "\x1b]0;⠹ stale\x07".as_bytes().to_vec(),
                dims,
                t0 + Duration::from_millis(400),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            None
        );
        assert!(throttle.has_pending());
        let resized = Some((140u16, 42u16));
        assert_eq!(
            throttle.process_chunk(
                "\x1b]0;✓ Resized\x07".as_bytes().to_vec(),
                resized,
                t0 + Duration::from_millis(450),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            ),
            Some("\x1b]0;✓ Resized\x07".as_bytes().to_vec())
        );
        assert!(!throttle.has_pending());
    }

    #[test]
    fn osc_title_throttle_book_flushes_on_due_channel_close_and_reader_exit() {
        use super::{OscTitleThrottleBook, OSC_ONLY_TITLE_MIN_INTERVAL};
        use std::time::{Duration, Instant};

        let mut book = OscTitleThrottleBook::default();
        let t0 = Instant::now();
        let dims = Some((120u16, 36u16));

        // Channel 1: emits leading at t0, buffers `✓ Done 1` at t0+100ms -> due at t0+1000ms.
        assert!(book
            .process_chunk(1, "\x1b]0;⠋ 1\x07".into(), dims, t0, OSC_ONLY_TITLE_MIN_INTERVAL)
            .is_some());
        assert!(book
            .process_chunk(
                1,
                "\x1b]0;✓ Done 1\x07".into(),
                dims,
                t0 + Duration::from_millis(100),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            )
            .is_none());

        // Channel 2: emits leading at t0+400ms, buffers `✓ Done 2` at t0+500ms -> due at t0+1400ms.
        assert!(book
            .process_chunk(
                2,
                "\x1b]0;⠋ 2\x07".into(),
                dims,
                t0 + Duration::from_millis(400),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            )
            .is_some());
        assert!(book
            .process_chunk(
                2,
                "\x1b]0;✓ Done 2\x07".into(),
                dims,
                t0 + Duration::from_millis(500),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            )
            .is_none());

        // Channel 3: emits leading at t0+600ms, buffers `✓ Done 3` at t0+650ms.
        assert!(book
            .process_chunk(
                3,
                "\x1b]0;⠋ 3\x07".into(),
                dims,
                t0 + Duration::from_millis(600),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            )
            .is_some());
        assert!(book
            .process_chunk(
                3,
                "\x1b]0;✓ Done 3\x07".into(),
                dims,
                t0 + Duration::from_millis(650),
                OSC_ONLY_TITLE_MIN_INTERVAL,
            )
            .is_none());
        assert!(book.has_pending());

        // Channel 3 closes early -> remove_channel MUST return its buffered final title!
        assert_eq!(
            book.remove_channel(3),
            Some("\x1b]0;✓ Done 3\x07".as_bytes().to_vec())
        );

        // At t0+1000ms: Channel 1 flushes; Channel 2 remains scheduled for t0+1400ms.
        let (due_1, next_dl_1) = book.flush_due_and_next_deadline(
            t0 + Duration::from_millis(1_000),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        );
        assert_eq!(due_1, vec![(1, "\x1b]0;✓ Done 1\x07".as_bytes().to_vec())]);
        assert_eq!(next_dl_1, Some(t0 + Duration::from_millis(1_400)));
        assert!(book.has_pending());

        // Simulate PTY reader EOF before t0+1400ms -> drain_all_pending flushes Channel 2!
        let drained = book.drain_all_pending();
        assert_eq!(drained, vec![(2, "\x1b]0;✓ Done 2\x07".as_bytes().to_vec())]);
        assert!(!book.has_pending());
        let (due_empty, next_empty) = book.flush_due_and_next_deadline(
            t0 + Duration::from_secs(10),
            OSC_ONLY_TITLE_MIN_INTERVAL,
        );
        assert!(due_empty.is_empty());
        assert_eq!(next_empty, None);
    }

    #[test]
    fn recv_next_with_osc_flush_delivers_final_title_on_idle_timeout_flood_and_eof() {
        use super::{recv_next_with_osc_flush, OscTitleThrottleBook};
        use std::sync::mpsc;
        use std::thread;
        use std::time::{Duration, Instant};

        let test_interval = Duration::from_millis(45);

        // Scenario A: idle pipe — command finishes within window and sends NO more bytes.
        {
            let (tx, rx) = mpsc::channel::<(u32, Vec<u8>)>();
            let (done_tx, done_rx) = mpsc::channel::<Vec<u8>>();
            let producer = thread::spawn(move || {
                tx.send((1, "\x1b]0;⠋ compiling\x07".into())).unwrap();
                tx.send((1, "\x1b]0;⠙ compiling\x07".into())).unwrap();
                tx.send((1, "\x1b]0;✓ Done\x07".into())).unwrap();
                // Stay completely silent while holding `tx` open until consumer flushes!
                let flushed = done_rx.recv_timeout(Duration::from_secs(2));
                assert_eq!(flushed.ok(), Some("\x1b]0;✓ Done\x07".as_bytes().to_vec()));
                drop(tx);
            });

            let mut book = OscTitleThrottleBook::default();
            let mut delivered: Vec<Vec<u8>> = Vec::new();
            while let Some((ch, payload)) =
                recv_next_with_osc_flush(&rx, &mut book, test_interval, |due, _| {
                    for (_ch, bytes) in due {
                        let _ = done_tx.send(bytes.clone());
                        delivered.push(bytes);
                    }
                    true
                })
            {
                if let Some(bytes) = book.process_chunk(
                    ch,
                    payload,
                    Some((120, 36)),
                    Instant::now(),
                    test_interval,
                ) {
                    delivered.push(bytes);
                }
            }
            producer.join().unwrap();
            assert_eq!(
                delivered,
                vec![
                    "\x1b]0;⠋ compiling\x07".as_bytes().to_vec(),
                    "\x1b]0;✓ Done\x07".as_bytes().to_vec(),
                ]
            );
        }

        // Scenario B: cross-channel flood — Channel 2 streams continuously while Channel 1 is idle.
        {
            let (tx, rx) = mpsc::channel::<(u32, Vec<u8>)>();
            let producer = thread::spawn(move || {
                tx.send((1, "\x1b]0;⠋ tab1\x07".into())).unwrap();
                tx.send((1, "\x1b]0;✓ Tab1 Done\x07".into())).unwrap();
                let start = Instant::now();
                let mut seq = 0u32;
                while start.elapsed() < Duration::from_millis(120) {
                    tx.send((2, format!("log-{seq}\n").into_bytes())).unwrap();
                    seq += 1;
                    thread::sleep(Duration::from_millis(2));
                }
            });

            let mut book = OscTitleThrottleBook::default();
            let mut ch1_emits: Vec<Vec<u8>> = Vec::new();
            let mut ch2_count = 0usize;
            while let Some((ch, payload)) =
                recv_next_with_osc_flush(&rx, &mut book, test_interval, |due, _| {
                    for (due_ch, bytes) in due {
                        if due_ch == 1 {
                            ch1_emits.push(bytes);
                        }
                    }
                    true
                })
            {
                if let Some(bytes) = book.process_chunk(
                    ch,
                    payload,
                    Some((120, 36)),
                    Instant::now(),
                    test_interval,
                ) {
                    if ch == 1 {
                        ch1_emits.push(bytes);
                    } else if ch == 2 {
                        ch2_count += 1;
                    }
                }
            }
            producer.join().unwrap();
            // Channel 1 MUST have flushed DURING the flood without needing EOF drain!
            assert!(!book.has_pending(), "Channel 1 must flush during active flood without starvation");
            assert_eq!(
                ch1_emits,
                vec![
                    "\x1b]0;⠋ tab1\x07".as_bytes().to_vec(),
                    "\x1b]0;✓ Tab1 Done\x07".as_bytes().to_vec(),
                ]
            );
            assert!(ch2_count >= 10, "Channel 2 flood frames must all be delivered");
        }

        // Scenario C: immediate disconnect/EOF before throttle window elapses.
        {
            let (tx, rx) = mpsc::channel::<(u32, Vec<u8>)>();
            tx.send((7, "\x1b]0;⠋ quick\x07".into())).unwrap();
            tx.send((7, "\x1b]0;✓ Quick Done\x07".into())).unwrap();
            drop(tx);

            let long_interval = Duration::from_secs(5);
            let started = Instant::now();
            let mut book = OscTitleThrottleBook::default();
            let mut emitted: Vec<Vec<u8>> = Vec::new();
            while let Some((ch, payload)) =
                recv_next_with_osc_flush(&rx, &mut book, long_interval, |due, _| {
                    for (_ch, bytes) in due {
                        emitted.push(bytes);
                    }
                    true
                })
            {
                if let Some(bytes) = book.process_chunk(
                    ch,
                    payload,
                    Some((80, 24)),
                    Instant::now(),
                    long_interval,
                ) {
                    emitted.push(bytes);
                }
            }
            for (_ch, bytes) in book.drain_all_pending() {
                emitted.push(bytes);
            }
            assert!(
                started.elapsed() < Duration::from_secs(1),
                "EOF disconnect must not stall waiting for the 5s throttle window"
            );
            assert_eq!(
                emitted,
                vec![
                    "\x1b]0;⠋ quick\x07".as_bytes().to_vec(),
                    "\x1b]0;✓ Quick Done\x07".as_bytes().to_vec(),
                ]
            );
        }
    }

    #[test]
    fn osc_title_throttle_book_survives_high_frequency_multichannel_burst_stress() {
        use super::{OscTitleThrottleBook, OSC_ONLY_TITLE_MIN_INTERVAL};
        use std::collections::HashMap;
        use std::time::{Duration, Instant};

        const CHANNELS: u32 = 16;
        const FRAMES_PER_CHANNEL: u64 = 1_000;
        let mut book = OscTitleThrottleBook::default();
        let t0 = Instant::now();
        let dims = Some((120u16, 36u16));
        let mut emitted_by_ch: HashMap<u32, Vec<Vec<u8>>> = HashMap::new();
        let mut expected_non_osc: HashMap<u32, Vec<u8>> = HashMap::new();
        let mut total_emits = 0usize;

        // 16 channels × 1,000 rapid frames (every 5ms = 200Hz per channel = 5s simulated)
        // with interleaved non-OSC markers and a unique final `✓ Done #{ch}` title on every channel.
        for step in 0..FRAMES_PER_CHANNEL {
            let now = t0 + Duration::from_millis(step * 5);
            let (due, _) = book.flush_due_and_next_deadline(now, OSC_ONLY_TITLE_MIN_INTERVAL);
            for (ch, bytes) in due {
                emitted_by_ch.entry(ch).or_default().push(bytes);
                total_emits += 1;
            }
            for ch in 1..=CHANNELS {
                let payload = if step == FRAMES_PER_CHANNEL - 1 {
                    if ch % 2 == 0 {
                        format!("\x1b]2;✓ Done #{ch}\x1b\\").into_bytes()
                    } else {
                        format!("\x1b]0;✓ Done #{ch}\x07").into_bytes()
                    }
                } else if step % 250 == 125 {
                    let marker = format!("DATA:{ch}:{step}\n").into_bytes();
                    expected_non_osc
                        .entry(ch)
                        .or_default()
                        .extend_from_slice(&marker);
                    marker
                } else {
                    format!("\x1b]0;⠋ ch{ch}-{step}\x07").into_bytes()
                };

                if let Some(out) =
                    book.process_chunk(ch, payload, dims, now, OSC_ONLY_TITLE_MIN_INTERVAL)
                {
                    emitted_by_ch.entry(ch).or_default().push(out);
                    total_emits += 1;
                }
            }
        }

        // Advance past the final throttle window so all remaining trailing titles flush.
        let final_now = t0 + Duration::from_millis(FRAMES_PER_CHANNEL * 5) + OSC_ONLY_TITLE_MIN_INTERVAL;
        let (due_final, next_dl) =
            book.flush_due_and_next_deadline(final_now, OSC_ONLY_TITLE_MIN_INTERVAL);
        for (ch, bytes) in due_final {
            emitted_by_ch.entry(ch).or_default().push(bytes);
            total_emits += 1;
        }
        assert!(!book.has_pending());
        assert_eq!(next_dl, None);

        // Coalescing ratio: 16,000 input frames MUST collapse to a tiny fraction (< 500 emits).
        assert!(
            total_emits < 500,
            "expected aggressive spinner coalescing across 16,000 frames, got {total_emits} emits"
        );

        // Every single channel MUST end on its exact final `✓ Done #{ch}` title and retain all non-OSC bytes.
        for ch in 1..=CHANNELS {
            let chunks = emitted_by_ch
                .get(&ch)
                .expect("every channel must emit at least once");
            let expected_final = if ch % 2 == 0 {
                format!("\x1b]2;✓ Done #{ch}\x1b\\").into_bytes()
            } else {
                format!("\x1b]0;✓ Done #{ch}\x07").into_bytes()
            };
            let last_chunk = chunks.last().unwrap();
            assert!(
                last_chunk.ends_with(&expected_final),
                "channel {ch} final title lost; last chunk was {:?}",
                String::from_utf8_lossy(last_chunk)
            );

            let stream: Vec<u8> = chunks.iter().flat_map(|c| c.iter().copied()).collect();
            let stream_str = String::from_utf8_lossy(&stream);
            let non_osc_only: String = stream_str
                .lines()
                .filter_map(|line| line.find("DATA:").map(|idx| format!("{}\n", &line[idx..])))
                .collect();
            let expected_str = String::from_utf8(expected_non_osc.remove(&ch).unwrap()).unwrap();
            assert_eq!(
                non_osc_only, expected_str,
                "channel {ch} dropped or reordered non-OSC bytes"
            );
        }
    }

    #[test]
    fn recv_next_with_osc_and_event_flush_flushes_pending_terminals_changed_on_eof() {
        use super::{
            recv_next_with_osc_and_event_flush, OscTitleThrottleBook, OSC_ONLY_TITLE_MIN_INTERVAL,
        };
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        let (tx, rx) = mpsc::channel::<()>();
        let mut osc_throttles = OscTitleThrottleBook::default();
        let mut coalescer = crate::energy::LocalTermEventCoalescer::default();
        let interval = Duration::from_millis(crate::energy::LOCAL_TERM_EVENT_COALESCE_VISIBLE_MS);
        let t0 = Instant::now();

        // Leading-edge `doc` emits immediately; trailing `status`/`size` stays buffered.
        assert_eq!(
            coalescer.record(true, false, t0, interval),
            Some(crate::energy::LocalTermCoalescedEmit {
                doc_changed: true,
                terminals_changed: false,
            })
        );
        assert_eq!(
            coalescer.record(false, true, t0 + Duration::from_millis(1), interval),
            None
        );

        // Sender drops immediately (EOF) BEFORE the 120ms coalescing deadline elapses.
        drop(tx);

        let mut flushed = Vec::new();
        let next = recv_next_with_osc_and_event_flush(
            &rx,
            &mut osc_throttles,
            OSC_ONLY_TITLE_MIN_INTERVAL,
            &mut coalescer,
            |_, _| true,
            |emit| flushed.push(emit),
        );
        assert!(next.is_none(), "disconnected receiver must return None");
        assert_eq!(
            flushed,
            vec![crate::energy::LocalTermCoalescedEmit {
                doc_changed: false,
                terminals_changed: true,
            }],
            "pending terminals_changed MUST flush on EOF before dispatcher exits"
        );
        assert_eq!(coalescer.flush_now(Instant::now()), None);
    }
}
