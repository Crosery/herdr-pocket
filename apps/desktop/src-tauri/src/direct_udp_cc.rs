//! Pure congestion control, RFC 6298 SRTT/RTO estimation, 256-packet anti-replay window,
//! and duplicate-ACK fast-retransmit state for the desktop `native-udp-p2p` bridge.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

pub(crate) const UDP_INIT_RTO_MS: u64 = 200;
pub(crate) const UDP_MIN_RTO_MS: u64 = 100;
pub(crate) const UDP_MAX_RTO_MS: u64 = 2_000;
pub(crate) const UDP_FAST_RTX_MIN_COOLDOWN_MS: u64 = 40;
pub(crate) const UDP_DUP_ACK_THRESHOLD: u32 = 2;
pub(crate) const UDP_MAX_RTX_PER_TICK: usize = 4;
pub(crate) const UDP_MIN_CWND_CHUNKS: usize = 8;
pub(crate) const UDP_INIT_CWND_CHUNKS: usize = 24;
/// Strictly below hostd's `UDP_MAX_REORDER_CHUNKS` (64) so viewer bursts never overflow hostd's reorder queue.
pub(crate) const UDP_MAX_INFLIGHT_CHUNKS: usize = 56;
pub(crate) const UDP_REPLAY_WINDOW_SIZE: u64 = 256;

pub(crate) fn seq_lt(a: u32, b: u32) -> bool {
    (a.wrapping_sub(b) as i32) < 0
}

pub(crate) fn seq_diff(a: u32, b: u32) -> i32 {
    a.wrapping_sub(b) as i32
}

/// 256-packet sliding anti-replay bitmap tolerating WAN reordering & retransmit bursts without dropping valid packets.
pub(crate) struct ReplayWindow {
    highest: u64,
    bitmap: [u64; 4],
}

impl ReplayWindow {
    pub(crate) fn new() -> Self {
        Self { highest: 0, bitmap: [0; 4] }
    }

    pub(crate) fn check(&self, c: u64) -> bool {
        if c == 0 {
            return false;
        }
        if c > self.highest {
            return true;
        }
        let d = self.highest - c;
        if d >= UDP_REPLAY_WINDOW_SIZE {
            return false;
        }
        ((self.bitmap[(d / 64) as usize] >> (d % 64)) & 1) == 0
    }

    pub(crate) fn accept(&mut self, c: u64) {
        if c == 0 {
            return;
        }
        if c > self.highest {
            let shift = c - self.highest;
            if shift >= UDP_REPLAY_WINDOW_SIZE {
                self.bitmap = [1, 0, 0, 0];
            } else {
                let word_shift = (shift / 64) as usize;
                let bit_shift = (shift % 64) as u32;
                let mut next = [0u64; 4];
                for i in (0..4).rev() {
                    if i >= word_shift {
                        let src = i - word_shift;
                        next[i] |= self.bitmap[src] << bit_shift;
                        if bit_shift > 0 && src > 0 {
                            next[i] |= self.bitmap[src - 1] >> (64 - bit_shift);
                        }
                    }
                }
                next[0] |= 1;
                self.bitmap = next;
            }
            self.highest = c;
        } else {
            let d = self.highest - c;
            if d < UDP_REPLAY_WINDOW_SIZE {
                self.bitmap[(d / 64) as usize] |= 1u64 << (d % 64);
            }
        }
    }
}

/// RFC 6298 SRTT/RTTVAR/RTO estimator preventing premature 120ms Go-Back-N retransmit storms on WAN links.
#[derive(Debug, Clone)]
pub(crate) struct UdpRttEstimator {
    srtt_ms: Option<f64>,
    rttvar_ms: f64,
    rto_ms: u64,
}

impl UdpRttEstimator {
    pub(crate) fn new() -> Self {
        Self { srtt_ms: None, rttvar_ms: (UDP_INIT_RTO_MS / 2) as f64, rto_ms: UDP_INIT_RTO_MS }
    }

    pub(crate) fn record_sample(&mut self, sample_ms: u64) {
        let s = sample_ms.clamp(1, 5_000) as f64;
        match self.srtt_ms {
            None => {
                self.srtt_ms = Some(s);
                self.rttvar_ms = s * 0.5;
            }
            Some(prev) => {
                self.rttvar_ms = 0.75 * self.rttvar_ms + 0.25 * (prev - s).abs();
                self.srtt_ms = Some(0.875 * prev + 0.125 * s);
            }
        }
        let srtt = self.srtt_ms.unwrap_or(s);
        let raw = (srtt + (4.0 * self.rttvar_ms).max(25.0)).round() as u64;
        self.rto_ms = raw.clamp(UDP_MIN_RTO_MS, UDP_MAX_RTO_MS);
    }

    #[cfg(test)]
    pub(crate) fn rto_ms(&self) -> u64 {
        self.rto_ms
    }

    pub(crate) fn backed_off_rto_ms(&self, retries: u32) -> u64 {
        let mult = 1u64.checked_shl(retries.min(4)).unwrap_or(16);
        self.rto_ms.saturating_mul(mult).clamp(UDP_MIN_RTO_MS, UDP_MAX_RTO_MS)
    }

    pub(crate) fn fast_rtx_cooldown_ms(&self) -> u64 {
        (self.rto_ms / 2).max(UDP_FAST_RTX_MIN_COOLDOWN_MS)
    }
}

pub(crate) struct InflightChunk {
    pub(crate) body: Vec<u8>,
    pub(crate) first_sent_at: Instant,
    pub(crate) last_sent_at: Instant,
    pub(crate) retries: u32,
}

/// Congestion & retransmission state machine for the viewer->host reliable UDP stream.
pub(crate) struct UdpSendState {
    pub(crate) inflight: BTreeMap<u32, InflightChunk>,
    pub(crate) rtt: UdpRttEstimator,
    pub(crate) cwnd: usize,
    acked_since_grow: usize,
    last_ack_seq: Option<u32>,
    dup_ack_count: u32,
}

impl UdpSendState {
    pub(crate) fn new() -> Self {
        Self {
            inflight: BTreeMap::new(),
            rtt: UdpRttEstimator::new(),
            cwnd: UDP_INIT_CWND_CHUNKS,
            acked_since_grow: 0,
            last_ack_seq: Some(0),
            dup_ack_count: 0,
        }
    }

    pub(crate) fn available_window(&self) -> usize {
        self.cwnd.saturating_sub(self.inflight.len())
    }

    pub(crate) fn insert_sent(&mut self, seq: u32, body: Vec<u8>, now: Instant) {
        self.inflight.insert(seq, InflightChunk { body, first_sent_at: now, last_sent_at: now, retries: 0 });
    }

    /// Processes a cumulative ACK; returns `Some(body)` when 3 dup-ACKs trigger immediate fast retransmit.
    pub(crate) fn on_ack(&mut self, ack: u32, now: Instant) -> Option<Vec<u8>> {
        let acked_seqs: Vec<u32> = self.inflight.keys().copied().filter(|&s| seq_lt(s, ack)).collect();
        let mut removed = 0usize;
        for s in acked_seqs {
            if let Some(chunk) = self.inflight.remove(&s) {
                removed += 1;
                if chunk.retries == 0 {
                    let sample_ms = now.duration_since(chunk.first_sent_at).as_millis() as u64;
                    self.rtt.record_sample(sample_ms.max(1));
                }
            }
        }
        if removed > 0 {
            self.last_ack_seq = Some(ack);
            self.dup_ack_count = 0;
            self.acked_since_grow += removed;
            if self.acked_since_grow >= self.cwnd {
                self.cwnd = (self.cwnd + 2).min(UDP_MAX_INFLIGHT_CHUNKS);
                self.acked_since_grow = 0;
            }
            return None;
        }
        if self.last_ack_seq == Some(ack) && self.inflight.contains_key(&ack) {
            self.dup_ack_count = self.dup_ack_count.saturating_add(1);
            if self.dup_ack_count >= UDP_DUP_ACK_THRESHOLD {
                let cooldown = Duration::from_millis(self.rtt.fast_rtx_cooldown_ms());
                if let Some(entry) = self.inflight.get_mut(&ack) {
                    // First fast-retransmit (`retries == 0`) fires immediately on 3rd dup-ACK; cooldown guards repeat bursts.
                    if entry.retries == 0 || now.duration_since(entry.last_sent_at) >= cooldown {
                        entry.last_sent_at = now;
                        entry.retries = entry.retries.saturating_add(1);
                        self.dup_ack_count = 0;
                        self.cwnd = ((self.cwnd * 3) / 4).max(UDP_MIN_CWND_CHUNKS);
                        self.acked_since_grow = 0;
                        return Some(entry.body.clone());
                    }
                }
            }
        } else {
            self.last_ack_seq = Some(ack);
            self.dup_ack_count = 0;
        }
        None
    }

    /// Scans inflight chunks oldest-first (wraparound-safe), returning `(due_bodies, next_wait_ms, stalled)`.
    pub(crate) fn collect_due_retransmits(
        &mut self,
        now: Instant,
        stall_timeout_ms: u64,
        max_wait_ms: u64,
    ) -> (Vec<Vec<u8>>, u64, bool) {
        if self.inflight.is_empty() {
            return (Vec::new(), max_wait_ms, false);
        }
        let mut seqs: Vec<u32> = self.inflight.keys().copied().collect();
        seqs.sort_by(|&a, &b| seq_diff(a, b).cmp(&0));
        let mut out = Vec::new();
        let mut next_wait = max_wait_ms;
        for seq in seqs {
            let Some(entry) = self.inflight.get_mut(&seq) else {
                continue;
            };
            if now.duration_since(entry.first_sent_at) >= Duration::from_millis(stall_timeout_ms) {
                return (out, 1, true);
            }
            let due_ms = self.rtt.backed_off_rto_ms(entry.retries);
            let elapsed_ms = now.duration_since(entry.last_sent_at).as_millis() as u64;
            if elapsed_ms >= due_ms {
                if out.len() < UDP_MAX_RTX_PER_TICK {
                    if out.is_empty() {
                        self.cwnd = (self.cwnd / 2).max(UDP_MIN_CWND_CHUNKS);
                        self.acked_since_grow = 0;
                    }
                    entry.last_sent_at = now;
                    entry.retries = entry.retries.saturating_add(1);
                    out.push(entry.body.clone());
                } else {
                    next_wait = 1;
                    break;
                }
            } else {
                next_wait = next_wait.min((due_ms - elapsed_ms).max(1));
            }
        }
        (out, next_wait, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replay_window_handles_256_packet_reordering_and_rejects_duplicates() {
        let mut rw = ReplayWindow::new();
        assert!(!rw.check(0));
        rw.accept(200);
        assert!(!rw.check(200));
        assert!(rw.check(50));
        rw.accept(50);
        assert!(!rw.check(50));
        rw.accept(300);
        assert!(!rw.check(1));
        assert!(rw.check(101));
        rw.accept(101);
        assert!(!rw.check(101));
    }

    #[test]
    fn adaptive_rto_scales_above_wan_rtt_and_backs_off_exponentially() {
        let mut est = UdpRttEstimator::new();
        assert_eq!(est.rto_ms(), UDP_INIT_RTO_MS);
        for _ in 0..8 {
            est.record_sample(140);
        }
        assert!(est.rto_ms() >= 160, "RTO must stay above 140ms WAN RTT, got {}", est.rto_ms());
        assert!(est.backed_off_rto_ms(1) >= est.rto_ms() * 2 || est.backed_off_rto_ms(1) == UDP_MAX_RTO_MS);
        assert!(est.backed_off_rto_ms(5) <= UDP_MAX_RTO_MS);
    }

    #[test]
    fn dup_ack_fast_retransmit_fires_immediately_on_first_loss_and_paces_rto_bursts() {
        let mut st = UdpSendState::new();
        let t0 = Instant::now() - Duration::from_millis(25);
        for seq in 0u32..10 {
            let mut body = Vec::with_capacity(12);
            body.extend_from_slice(&seq.to_be_bytes());
            body.extend_from_slice(&0u32.to_be_bytes());
            body.extend_from_slice(b"test");
            st.insert_sent(seq, body, t0);
        }
        let now = Instant::now();
        // Initial last_ack_seq is Some(0); 1st dup ACK sets count=1, 2nd triggers immediate fast retransmit even at 25ms (< 100ms cooldown).
        assert!(st.on_ack(0, now).is_none());
        let rtx = st.on_ack(0, now).expect("2nd dup ACK must trigger immediate fast retransmit");
        assert_eq!(u32::from_be_bytes(rtx[0..4].try_into().unwrap()), 0);
        assert_eq!(st.inflight[&0].retries, 1);
        assert_eq!(st.inflight[&1].retries, 0);

        // Paced RTO scan caps burst to UDP_MAX_RTX_PER_TICK (4), never blasting all 10 chunks at once.
        let expired = now + Duration::from_millis(500);
        let (due, _, stalled) = st.collect_due_retransmits(expired, 10_000, 25);
        assert!(!stalled);
        assert_eq!(due.len(), UDP_MAX_RTX_PER_TICK);

        // Unacked chunk past stall_timeout_ms flags stalled=true so bridge closes promptly instead of hanging 35s.
        let stalled_at = t0 + Duration::from_millis(10_050);
        let (_, _, is_stalled) = st.collect_due_retransmits(stalled_at, 10_000, 25);
        assert!(is_stalled, "unacked chunk past stall timeout must trigger clean bridge teardown");
    }
}
