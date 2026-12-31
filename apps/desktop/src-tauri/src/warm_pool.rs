//! Bounded Warm Standby PTY Pool policy, preattach alignment plan, and POSIX-safe shell helpers.
//!
//! Pre-warms idle bare shells (`pocket.standby=1`) targeted at the active workspace `(cwd, cols, rows)`
//! so `Cmd+T` / `Cmd+D` can claim a ready interactive shell in milliseconds with zero `cd`, zero
//! `clear`, zero Starship/p10k re-execution, and zero `PROMPT_SP` `%` wrap artifacts.

use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

/// Phase A memory-slimming cap: keep at most 3 warm standby shells (trimmed from 10 -> 3)
/// and expire idle standby shells after 5 minutes to minimize background process overhead.
pub const WARM_POOL_TARGET: usize = 3;
pub const WARM_POOL_MAX_AGE: Duration = Duration::from_secs(300);
pub const STANDBY_LABEL_KEY: &str = "pocket.standby";
pub const STANDBY_LABEL_VAL: &str = "1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreattachAdoptPlan {
    pub ret_cols: u16,
    pub ret_rows: u16,
    pub send_resize_now: bool,
}

/// Decides what `(cols, rows)` `local_term_attach` should report to xterm.js and whether to
/// transmit `KIND_RESIZE` immediately when adopting a pre-attached channel.
///
/// When `has_early_frames` is true, `early_frames` were produced at `(pre_cols, pre_rows)` —
/// including zsh's `PROMPT_SP` (`%` + `pre_cols - 1` spaces + `\r \r`). Reporting a smaller
/// `req_cols` causes xterm.js to wrap `pre_cols - 1` spaces onto Row 1, stranding `%` on Row 0.
/// Returning `(pre_cols, pre_rows)` with `send_resize_now = false` lets `TerminalSurface` replay
/// the initial bytes cleanly at recorded width first and then reclaim viewport dimensions.
pub fn resolve_preattached_adopt_plan(
    pre_cols: u16,
    pre_rows: u16,
    req_cols: u16,
    req_rows: u16,
    has_early_frames: bool,
) -> PreattachAdoptPlan {
    if has_early_frames {
        return PreattachAdoptPlan {
            ret_cols: pre_cols,
            ret_rows: pre_rows,
            send_resize_now: false,
        };
    }
    if (req_cols, req_rows) != (pre_cols, pre_rows) {
        PreattachAdoptPlan {
            ret_cols: req_cols,
            ret_rows: req_rows,
            send_resize_now: true,
        }
    } else {
        PreattachAdoptPlan {
            ret_cols: pre_cols,
            ret_rows: pre_rows,
            send_resize_now: false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WarmHint {
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
}

impl WarmHint {
    pub fn new(cwd: String, cols: u16, rows: u16) -> Self {
        Self {
            cwd,
            cols: cols.clamp(20, 500),
            rows: rows.clamp(5, 200),
        }
    }
}

#[derive(Debug, Clone)]
pub struct WarmShellEntry {
    pub terminal: String,
    pub channel: u32,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    pub automatic_input: bool,
    pub created_at: Instant,
}

#[derive(Debug)]
pub struct WarmShellPool {
    target: usize,
    max_age: Duration,
    entries: VecDeque<WarmShellEntry>,
}

impl Default for WarmShellPool {
    fn default() -> Self {
        Self::new(WARM_POOL_TARGET, WARM_POOL_MAX_AGE)
    }
}

impl WarmShellPool {
    pub fn new(target: usize, max_age: Duration) -> Self {
        Self {
            target,
            max_age,
            entries: VecDeque::with_capacity(target + 1),
        }
    }

    pub fn target(&self) -> usize {
        self.target
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn needs_refill(&self, now: Instant) -> bool {
        let fresh = self
            .entries
            .iter()
            .filter(|e| now.saturating_duration_since(e.created_at) < self.max_age)
            .count();
        fresh < self.target
    }

    /// True when at least one non-expired standby shell is already sitting in `cwd`.
    pub fn has_fresh_for_cwd(&self, cwd: &str, now: Instant) -> bool {
        !cwd.is_empty()
            && self
                .entries
                .iter()
                .any(|e| e.cwd == cwd && now.saturating_duration_since(e.created_at) < self.max_age)
    }

    /// Inserts a newly warmed shell. If capacity (`target`) is exceeded, evicts and returns
    /// the oldest standby entry so the caller can close/kill it without leaking terminals.
    pub fn push(&mut self, entry: WarmShellEntry) -> Option<WarmShellEntry> {
        if self.target == 0 {
            return Some(entry);
        }
        self.entries.push_back(entry);
        if self.entries.len() > self.target {
            self.entries.pop_front()
        } else {
            None
        }
    }

    /// Removes and returns any expired standby entries for deterministic cleanup.
    pub fn prune_expired(&mut self, now: Instant) -> Vec<WarmShellEntry> {
        let mut expired = Vec::new();
        let mut kept = VecDeque::with_capacity(self.entries.len());
        while let Some(entry) = self.entries.pop_front() {
            if now.saturating_duration_since(entry.created_at) >= self.max_age {
                expired.push(entry);
            } else {
                kept.push_back(entry);
            }
        }
        self.entries = kept;
        expired
    }

    /// Claims the oldest still-fresh warm shell (so the shell that has had the most time to finish
    /// `.zshrc` / prompt initialization is handed out first).
    pub fn claim(&mut self, now: Instant) -> Option<WarmShellEntry> {
        while let Some(entry) = self.entries.pop_front() {
            if now.saturating_duration_since(entry.created_at) < self.max_age {
                return Some(entry);
            }
        }
        None
    }

    /// Claims a fresh warm shell AND returns any expired entries skipped along the way.
    pub fn claim_with_expired(&mut self, now: Instant) -> (Option<WarmShellEntry>, Vec<WarmShellEntry>) {
        let expired = self.prune_expired(now);
        let claimed = self.entries.pop_front();
        (claimed, expired)
    }

    /// Claims a fresh warm shell prioritizing an exact `target_cwd` match (zero `cd`, zero `clear`,
    /// zero prompt re-evaluation), falling back to the oldest fresh standby entry.
    pub fn claim_for_cwd(
        &mut self,
        target_cwd: &str,
        now: Instant,
    ) -> (Option<WarmShellEntry>, Vec<WarmShellEntry>) {
        let expired = self.prune_expired(now);
        if !target_cwd.is_empty() {
            if let Some(idx) = self.entries.iter().position(|e| e.cwd == target_cwd) {
                return (self.entries.remove(idx), expired);
            }
        }
        let claimed = self.entries.pop_front();
        (claimed, expired)
    }

    /// Removes an entry whose backing channel closed unexpectedly while idle.
    pub fn remove_by_channel(&mut self, channel: u32) -> Option<WarmShellEntry> {
        let idx = self.entries.iter().position(|e| e.channel == channel)?;
        self.entries.remove(idx)
    }

    pub fn has_channel(&self, channel: u32) -> bool {
        self.entries.iter().any(|e| e.channel == channel)
    }

    /// Drains all unclaimed entries (called on app shutdown / hc disconnect).
    pub fn drain_all(&mut self) -> Vec<WarmShellEntry> {
        self.entries.drain(..).collect()
    }
}

/// Only bare interactive shells (no custom `argv`) can claim from the warm standby pool.
pub fn should_use_warm_pool(argv: Option<&[String]>) -> bool {
    match argv {
        None => true,
        Some(args) => args.is_empty(),
    }
}

/// Builds a POSIX single-quoted `cd` + `clear` command for transitioning a warm standby shell
/// to `target_cwd`. Returns `None` when already in `target_cwd` OR when `target_cwd` contains
/// unsafe control characters (newlines/NUL), signaling caller to skip warm claim and cold-spawn.
pub fn build_standby_cd_command(standby_cwd: &str, target_cwd: &str) -> Option<String> {
    if target_cwd.is_empty() || standby_cwd == target_cwd {
        return None;
    }
    if target_cwd.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    let escaped = target_cwd.replace('\'', "'\\''");
    // Leading space prevents polluting zsh/bash history under HIST_IGNORE_SPACE / ignorespace.
    Some(format!(" cd '{escaped}' && clear\r"))
}

/// Builds the `terminal.label` map applied when claiming a standby shell:
/// always clears `pocket.standby` (`""`) and attaches optional space/tab metadata.
pub fn build_claim_labels(
    space_name: Option<&str>,
    space_id: Option<&str>,
    tab_id: Option<&str>,
) -> HashMap<String, String> {
    let mut labels = HashMap::new();
    labels.insert(STANDBY_LABEL_KEY.to_string(), String::new());
    if let Some(sp) = space_name.map(str::trim).filter(|s| !s.is_empty()) {
        labels.insert("where".to_string(), sp.to_string());
    }
    if let Some(sid) = space_id.map(str::trim).filter(|s| !s.is_empty()) {
        labels.insert("herdr.space".to_string(), sid.to_string());
    }
    if let Some(tid) = tab_id.map(str::trim).filter(|s| !s.is_empty()) {
        labels.insert("herdr.tab".to_string(), tid.to_string());
    }
    labels
}
