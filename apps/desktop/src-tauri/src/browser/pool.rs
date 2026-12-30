//! Deterministic LRU panel pool, isolated HTML preview quota reservation, and
//! memory-pressure reclamation for native built-in browser child WebViews.
//!
//! Invariants:
//! 1. Normal browser panels share `MAX_PANELS` (24). When full, the least-recently-used
//!    hidden unpinned normal panel is evicted cleanly (closing its WKWebView/WebView2 to
//!    reclaim OS memory and emitting `browser://event` `kind: "hibernated"`) instead of
//!    hard-failing into a silent white pane.
//! 2. Isolated HTML previews (`html:*` / `html-preview*`) have `ISOLATED_PREVIEW_RESERVE_SLOTS`
//!    dedicated slots so opening 24 browser tabs never causes `isolated html native surface failed`.
//! 3. Under OS or telemetry memory pressure (`soft` / `hard`), hidden unpinned panels are
//!    reclaimed deterministically in LRU order while active/visible and pinned panels survive.

use super::{detach_guest_handler, emit, label_for, panels, remove_panel_state, MAX_PANELS, PREFIX};
use crate::logging;
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use tauri::{AppHandle, Manager};

/// Dedicated native panel slots reserved for isolated heavy HTML previews (`IsolatedHtmlPreviewStage`).
pub const ISOLATED_PREVIEW_RESERVE_SLOTS: usize = 4;
/// Maximum combined native panels across normal browser tabs and reserved isolated HTML previews.
#[allow(dead_code)]
pub const MAX_TOTAL_PANELS_WITH_PREVIEW_RESERVE: usize = MAX_PANELS + ISOLATED_PREVIEW_RESERVE_SLOTS;
/// Maximum hidden unpinned background browser panels retained during soft memory pressure.
pub const MEMORY_PRESSURE_SOFT_MAX_BACKGROUND_PANELS: usize = 4;
/// Maximum hidden unpinned background browser panels retained during hard/critical memory pressure.
pub const MEMORY_PRESSURE_HARD_MAX_BACKGROUND_PANELS: usize = 0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PanelKind {
    Normal,
    IsolatedPreview,
}

/// Classifies whether a browser panel id belongs to an isolated HTML preview surface.
pub fn classify_panel_kind(id: &str) -> PanelKind {
    if id.starts_with("html:") || id.starts_with("html-preview") {
        PanelKind::IsolatedPreview
    } else {
        PanelKind::Normal
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PoolEntry {
    pub id: String,
    pub kind: PanelKind,
    pub last_used_seq: u64,
    pub visible: bool,
    pub pinned: bool,
}

#[derive(Debug, Default)]
pub struct PanelPool {
    seq: u64,
    entries: HashMap<String, PoolEntry>,
}

impl PanelPool {
    pub fn new() -> Self {
        Self::default()
    }

    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.saturating_add(1);
        self.seq
    }

    pub fn record_open(&mut self, id: &str, visible: bool) {
        let seq = self.next_seq();
        let kind = classify_panel_kind(id);
        let entry = self.entries.entry(id.to_string()).or_insert_with(|| PoolEntry {
            id: id.to_string(),
            kind,
            last_used_seq: seq,
            visible,
            pinned: false,
        });
        entry.kind = kind;
        entry.last_used_seq = seq;
        entry.visible = visible;
    }

    pub fn touch(&mut self, id: &str, visible: Option<bool>) {
        let seq = self.next_seq();
        let kind = classify_panel_kind(id);
        let entry = self.entries.entry(id.to_string()).or_insert_with(|| PoolEntry {
            id: id.to_string(),
            kind,
            last_used_seq: seq,
            visible: visible.unwrap_or(true),
            pinned: false,
        });
        entry.last_used_seq = seq;
        if let Some(v) = visible {
            entry.visible = v;
        }
    }

    pub fn set_pinned(&mut self, id: &str, pinned: bool) {
        if let Some(entry) = self.entries.get_mut(id) {
            entry.pinned = pinned;
        }
    }

    pub fn remove(&mut self, id: &str) {
        self.entries.remove(id);
    }

    /// Reconciles pool entries with the actual live webview panel ids reported by Tauri.
    /// Any panel missing from `live_ids` is pruned; any untracked live panel is adopted as
    /// oldest hidden so it remains eligible for LRU eviction.
    pub fn reconcile_live_ids(&mut self, live_ids: &[String]) {
        let live_set: HashSet<&str> = live_ids.iter().map(|s| s.as_str()).collect();
        self.entries.retain(|k, _| live_set.contains(k.as_str()));
        for id in live_ids {
            self.entries.entry(id.clone()).or_insert_with(|| PoolEntry {
                id: id.clone(),
                kind: classify_panel_kind(id),
                last_used_seq: 0,
                visible: false,
                pinned: false,
            });
        }
    }

    #[allow(dead_code)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[allow(dead_code)]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    pub fn get(&self, id: &str) -> Option<&PoolEntry> {
        self.entries.get(id)
    }

    fn lru_candidates(&self, kind_filter: Option<PanelKind>, allow_pinned: bool) -> Vec<&PoolEntry> {
        let mut out: Vec<&PoolEntry> = self
            .entries
            .values()
            .filter(|e| {
                !e.visible
                    && (allow_pinned || !e.pinned)
                    && kind_filter.is_none_or(|k| e.kind == k)
            })
            .collect();
        out.sort_by(|a, b| a.last_used_seq.cmp(&b.last_used_seq).then_with(|| a.id.cmp(&b.id)));
        out
    }

    fn pick_one_victim(
        &self,
        kind_filter: Option<PanelKind>,
        exclude: &HashSet<String>,
    ) -> Option<String> {
        // Priority 1: hidden unpinned panel matching kind_filter
        if let Some(hit) = self
            .lru_candidates(kind_filter, false)
            .into_iter()
            .find(|e| !exclude.contains(&e.id))
        {
            return Some(hit.id.clone());
        }
        // Priority 2: hidden pinned panel matching kind_filter
        self.lru_candidates(kind_filter, true)
            .into_iter()
            .find(|e| !exclude.contains(&e.id))
            .map(|e| e.id.clone())
    }

    /// Computes the exact list of background panel ids to evict before admitting `target_id`.
    /// Never evicts visible panels; guarantees isolated HTML previews have dedicated slots
    /// and can also reclaim hidden normal panels rather than failing on a full 24-tab pool.
    pub fn plan_eviction_for_open(
        &self,
        target_id: &str,
        max_normal_panels: usize,
        preview_reserve_slots: usize,
    ) -> Result<Vec<String>, String> {
        if self.entries.contains_key(target_id) {
            return Ok(Vec::new());
        }
        let target_kind = classify_panel_kind(target_id);
        let max_total = max_normal_panels.saturating_add(preview_reserve_slots);
        let mut victims: Vec<String> = Vec::new();
        let mut excluded: HashSet<String> = HashSet::new();
        excluded.insert(target_id.to_string());

        let count_kind = |kind: PanelKind, excl: &HashSet<String>| -> usize {
            self.entries
                .values()
                .filter(|e| e.kind == kind && !excl.contains(&e.id))
                .count()
        };
        let count_total = |excl: &HashSet<String>| -> usize {
            self.entries
                .values()
                .filter(|e| !excl.contains(&e.id))
                .count()
        };

        match target_kind {
            PanelKind::Normal => {
                while count_kind(PanelKind::Normal, &excluded) >= max_normal_panels {
                    let Some(victim) = self.pick_one_victim(Some(PanelKind::Normal), &excluded) else {
                        return Err(format!("内置浏览器最多同时打开 {max_normal_panels} 个页面"));
                    };
                    excluded.insert(victim.clone());
                    victims.push(victim);
                }
                while count_total(&excluded) >= max_total {
                    let Some(victim) = self.pick_one_victim(Some(PanelKind::Normal), &excluded) else {
                        return Err(format!("内置浏览器最多同时打开 {max_normal_panels} 个页面"));
                    };
                    excluded.insert(victim.clone());
                    victims.push(victim);
                }
            }
            PanelKind::IsolatedPreview => {
                // Prefer evicting oldest hidden preview if preview reserve is full, else reclaim a hidden normal panel.
                while count_kind(PanelKind::IsolatedPreview, &excluded) >= preview_reserve_slots {
                    let Some(victim) = self.pick_one_victim(Some(PanelKind::IsolatedPreview), &excluded) else {
                        break;
                    };
                    excluded.insert(victim.clone());
                    victims.push(victim);
                }
                while count_total(&excluded) >= max_total {
                    let Some(victim) = self.pick_one_victim(Some(PanelKind::IsolatedPreview), &excluded)
                        .or_else(|| self.pick_one_victim(Some(PanelKind::Normal), &excluded))
                    else {
                        return Err(format!("内置浏览器最多同时打开 {max_normal_panels} 个页面"));
                    };
                    excluded.insert(victim.clone());
                    victims.push(victim);
                }
            }
        }
        Ok(victims)
    }

    /// Computes hidden unpinned panels to evict under memory pressure (`"soft"` or `"hard"`).
    /// Visible panels and pinned panels are strictly preserved.
    pub fn plan_memory_pressure_evictions(&self, level: &str) -> Vec<String> {
        let keep = if level == "hard" {
            MEMORY_PRESSURE_HARD_MAX_BACKGROUND_PANELS
        } else {
            MEMORY_PRESSURE_SOFT_MAX_BACKGROUND_PANELS
        };
        let candidates = self.lru_candidates(None, false);
        if candidates.len() <= keep {
            return Vec::new();
        }
        let evict_count = candidates.len() - keep;
        candidates
            .into_iter()
            .take(evict_count)
            .map(|e| e.id.clone())
            .collect()
    }
}

fn global_pool() -> &'static Mutex<PanelPool> {
    static POOL: OnceLock<Mutex<PanelPool>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(PanelPool::new()))
}

fn live_panel_ids(app: &AppHandle) -> Vec<String> {
    panels(app)
        .into_iter()
        .map(|w| w.label().trim_start_matches(PREFIX).to_string())
        .collect()
}

fn evict_panel_ids(app: &AppHandle, victims: &[String], reason: &str) -> usize {
    if victims.is_empty() {
        return 0;
    }
    let mut closed = 0usize;
    for id in victims {
        remove_panel_state(id);
        if let Ok(mut pool) = global_pool().lock() {
            pool.remove(id);
        }
        if let Ok(label) = label_for(id) {
            if let Some(w) = app.get_webview(&label) {
                detach_guest_handler(&w);
                if w.close().is_ok() {
                    closed += 1;
                }
            }
        }
        emit(
            app,
            id,
            "hibernated",
            json!({ "reason": reason }),
        );
    }
    if closed > 0 {
        crate::resources::refresh_macos_webview_pids(app);
        logging::info(
            "browser",
            "background panels hibernated",
            json!({
                "reason": reason,
                "evicted": closed,
                "remaining": panels(app).len(),
            }),
        );
    }
    closed
}

/// Ensures slot availability before creating a new native browser panel, evicting oldest
/// hidden background panels via deterministic LRU when necessary.
pub(super) fn prepare_open(app: &AppHandle, target_id: &str) -> Result<(), String> {
    let live = live_panel_ids(app);
    let victims = {
        let mut pool = global_pool().lock().unwrap_or_else(|e| e.into_inner());
        pool.reconcile_live_ids(&live);
        pool.plan_eviction_for_open(target_id, MAX_PANELS, ISOLATED_PREVIEW_RESERVE_SLOTS)?
    };
    evict_panel_ids(app, &victims, "lru_cap");
    Ok(())
}

pub(super) fn record_open(id: &str) {
    let mut pool = global_pool().lock().unwrap_or_else(|e| e.into_inner());
    pool.record_open(id, true);
}

pub(super) fn touch(id: &str, visible: Option<bool>) {
    let mut pool = global_pool().lock().unwrap_or_else(|e| e.into_inner());
    pool.touch(id, visible);
}

pub(super) fn remove(id: &str) {
    let mut pool = global_pool().lock().unwrap_or_else(|e| e.into_inner());
    pool.remove(id);
}

/// Actively reclaims hidden background browser panels when memory pressure fires.
pub fn reap_on_memory_pressure(app: &AppHandle, level: &str, source: &'static str) -> usize {
    let live = live_panel_ids(app);
    if live.is_empty() {
        return 0;
    }
    let victims = {
        let mut pool = global_pool().lock().unwrap_or_else(|e| e.into_inner());
        pool.reconcile_live_ids(&live);
        pool.plan_memory_pressure_evictions(level)
    };
    let reason = if level == "hard" {
        "memory_pressure_hard"
    } else {
        "memory_pressure_soft"
    };
    let evicted = evict_panel_ids(app, &victims, reason);
    if evicted > 0 {
        logging::info(
            "sys.energy",
            "reclaimed background browser panels under memory pressure",
            json!({
                "level": level,
                "source": source,
                "evicted": evicted,
            }),
        );
    }
    evicted
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_panel_open_at_24_cap_evicts_oldest_hidden_unpinned_panel() {
        let mut pool = PanelPool::new();
        for i in 1..=MAX_PANELS {
            let id = format!("tab-{i:02}");
            pool.record_open(&id, false);
        }
        // Make tab-01 visible (active) and tab-02 pinned so tab-03 is the oldest evictable candidate.
        pool.touch("tab-01", Some(true));
        pool.set_pinned("tab-02", true);

        let victims = pool
            .plan_eviction_for_open("tab-25", MAX_PANELS, ISOLATED_PREVIEW_RESERVE_SLOTS)
            .expect("must evict oldest hidden unpinned panel instead of failing");
        assert_eq!(victims, vec!["tab-03".to_string()]);
    }

    #[test]
    fn isolated_html_preview_succeeds_even_when_24_normal_tabs_are_open() {
        let mut pool = PanelPool::new();
        for i in 1..=MAX_PANELS {
            pool.record_open(&format!("tab-{i:02}"), true);
        }
        // Even with ALL 24 normal tabs visible, an isolated HTML preview uses its dedicated reserve!
        let victims = pool
            .plan_eviction_for_open(
                "html:1:abcdef012345",
                MAX_PANELS,
                ISOLATED_PREVIEW_RESERVE_SLOTS,
            )
            .expect("isolated preview must never fail due to 24 normal tabs");
        assert!(victims.is_empty(), "must use reserved preview quota without evicting normal tabs");
    }

    #[test]
    fn isolated_html_preview_evicts_oldest_hidden_preview_when_reserve_full() {
        let mut pool = PanelPool::new();
        for i in 1..=MAX_PANELS {
            pool.record_open(&format!("tab-{i:02}"), false);
        }
        for p in 1..=ISOLATED_PREVIEW_RESERVE_SLOTS {
            pool.record_open(&format!("html:{p}:00000000000{p}"), false);
        }
        // Touch preview 1 so preview 2 is oldest.
        pool.touch("html:1:000000000001", Some(false));
        let victims = pool
            .plan_eviction_for_open(
                "html:9:999999999999",
                MAX_PANELS,
                ISOLATED_PREVIEW_RESERVE_SLOTS,
            )
            .expect("5th isolated preview must evict oldest hidden preview");
        assert_eq!(victims, vec!["html:2:000000000002".to_string()]);
    }

    #[test]
    fn isolated_html_preview_reclaims_hidden_normal_panel_when_all_previews_visible() {
        let mut pool = PanelPool::new();
        for i in 1..=MAX_PANELS {
            pool.record_open(&format!("tab-{i:02}"), false);
        }
        for p in 1..=ISOLATED_PREVIEW_RESERVE_SLOTS {
            pool.record_open(&format!("html:{p}:00000000000{p}"), true);
        }
        let victims = pool
            .plan_eviction_for_open(
                "html:9:999999999999",
                MAX_PANELS,
                ISOLATED_PREVIEW_RESERVE_SLOTS,
            )
            .expect("isolated preview must reclaim hidden normal tab when reserve is visible");
        assert_eq!(victims, vec!["tab-01".to_string()]);
    }

    #[test]
    fn all_visible_normal_panels_return_clear_limit_error() {
        let mut pool = PanelPool::new();
        for i in 1..=MAX_PANELS {
            pool.record_open(&format!("tab-{i:02}"), true);
        }
        let err = pool
            .plan_eviction_for_open("tab-25", MAX_PANELS, ISOLATED_PREVIEW_RESERVE_SLOTS)
            .unwrap_err();
        assert!(err.contains("24"));
    }

    #[test]
    fn memory_pressure_evicts_oldest_hidden_unpinned_panels_only() {
        let mut pool = PanelPool::new();
        for i in 1..=10 {
            pool.record_open(&format!("tab-{i:02}"), false);
        }
        pool.touch("tab-01", Some(true)); // visible -> protected
        pool.set_pinned("tab-02", true); // pinned -> protected

        // Remaining hidden unpinned: tab-03..tab-10 (8 panels).
        // Soft pressure keeps 4 newest (tab-07..tab-10), evicts tab-03..tab-06.
        let soft = pool.plan_memory_pressure_evictions("soft");
        assert_eq!(
            soft,
            vec!["tab-03", "tab-04", "tab-05", "tab-06"]
                .into_iter()
                .map(String::from)
                .collect::<Vec<_>>()
        );

        // Hard pressure keeps 0 hidden unpinned -> evicts all 8 hidden unpinned, never visible or pinned.
        let hard = pool.plan_memory_pressure_evictions("hard");
        assert_eq!(hard.len(), 8);
        assert!(!hard.contains(&"tab-01".to_string()));
        assert!(!hard.contains(&"tab-02".to_string()));
    }

    #[test]
    fn reconcile_prunes_stale_entries_and_adopts_untracked_live_panels() {
        let mut pool = PanelPool::new();
        pool.record_open("stale-1", false);
        pool.record_open("keep-1", true);
        pool.reconcile_live_ids(&["keep-1".to_string(), "untracked-1".to_string()]);
        assert!(pool.get("stale-1").is_none());
        assert_eq!(pool.get("keep-1").unwrap().visible, true);
        let adopted = pool.get("untracked-1").unwrap();
        assert_eq!(adopted.visible, false);
        assert_eq!(adopted.last_used_seq, 0);
    }
}
