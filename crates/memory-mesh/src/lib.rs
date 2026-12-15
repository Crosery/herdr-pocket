//! Zero-dependency Rust associative memory mesh engine (`BM25` + HippoRAG `PPR` + Ebbinghaus decay).
//!
//! Designed for both native `cargo test` and stripped `wasm32-unknown-unknown` execution inside
//! `@herdr-pocket/relay` with deterministic, panic-free handling of arbitrary UTF-8 and malformed
//! binary payloads.

use std::alloc::{alloc as std_alloc, dealloc as std_dealloc, Layout};
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};

/// Wire ABI version verified by TypeScript hosts before calling into WASM.
pub const ABI_VERSION: u32 = 1;

// ---------------------------------------------------------------------------
// Documented Named Constants (mirrored 1:1 in TS fallback & protocol limits)
// ---------------------------------------------------------------------------

/// Okapi BM25 term-frequency saturation parameter.
pub const BM25_K1: f64 = 1.2;
/// Okapi BM25 document-length normalization parameter.
pub const BM25_B: f64 = 0.75;

/// Lexical field boosts matching memory importance hierarchy.
pub const FIELD_BOOST_CATEGORY: f64 = 1.5;
pub const FIELD_BOOST_TAGS: f64 = 1.5;
pub const FIELD_BOOST_FACT: f64 = 1.0;
pub const FIELD_BOOST_SUMMARY: f64 = 0.85;

/// Relative weights for CJK bigrams, CJK unigrams, ASCII tokens, and topic-cluster synonyms.
pub const CJK_BIGRAM_WEIGHT: f64 = 1.0;
pub const CJK_UNIGRAM_WEIGHT: f64 = 0.35;
pub const ASCII_TOKEN_WEIGHT: f64 = 1.0;
pub const SYNONYM_TERM_WEIGHT: f64 = 0.65;

/// HippoRAG Personalized PageRank (PPR) spreading-activation parameters.
pub const PPR_DAMPING: f64 = 0.85;
pub const PPR_MAX_ITERS: usize = 16;
pub const PPR_CONVERGENCE_EPS: f64 = 1e-4;
pub const PPR_SEED_TOP_K: usize = 12;

/// Ebbinghaus half-life (seconds) per temporal kind — mirrors `ASSISTANT_MEMORY_LIMITS.halfLifeSec`.
pub const HALF_LIFE_CURRENT_STATE_SEC: f64 = 6.0 * 3_600.0;
pub const HALF_LIFE_RECENT_PATTERN_SEC: f64 = 3.0 * 86_400.0;
pub const HALF_LIFE_COMMITMENT_SEC: f64 = 7.0 * 86_400.0;
pub const HALF_LIFE_EPISODIC_SEC: f64 = 14.0 * 86_400.0;
pub const HALF_LIFE_STABLE_PREFERENCE_SEC: f64 = 30.0 * 86_400.0;
pub const HALF_LIFE_UNDERSTANDING_SEC: f64 = 30.0 * 86_400.0;

/// ACT-R / Ebbinghaus attention weights and tier thresholds.
pub const ATTENTION_RECENCY_WEIGHT: f64 = 0.70;
pub const ATTENTION_LINK_WEIGHT: f64 = 0.30;
pub const ATTENTION_LINK_NORM_BASE: f64 = 9.0;
pub const TIER_HOT_MIN: f64 = 0.60;
pub const TIER_WARM_MIN: f64 = 0.25;
pub const TIER_COLD_MIN: f64 = 0.05;

/// Edge relation multipliers for weighted CSR adjacency & link mass.
pub const REL_MULT_RELATED: f64 = 1.0;
pub const REL_MULT_SUPPORT: f64 = 1.15;
pub const REL_MULT_CONTRADICT: f64 = 0.35;
pub const REL_MULT_SUPPLEMENT: f64 = 1.05;
pub const REL_MULT_CO_RECALLED: f64 = 0.90;
pub const REL_MULT_SUPERSEDES: f64 = 0.45;

/// Final retrieval score fusion weights and epistemic multipliers.
pub const SCORE_WEIGHT_LEXICAL: f64 = 0.52;
pub const SCORE_WEIGHT_GRAPH: f64 = 0.30;
pub const SCORE_WEIGHT_RECENCY: f64 = 0.14;
pub const SCORE_PIN_BONUS: f64 = 0.04;
pub const VALIDITY_MULT_CURRENT: f64 = 1.0;
pub const VALIDITY_MULT_NEEDS_REVIEW: f64 = 0.85;
pub const VALIDITY_MULT_DISPUTED: f64 = 0.60;
pub const VALIDITY_MULT_HISTORICAL: f64 = 0.45;
pub const AUTHORITY_MULT_OWNER: f64 = 1.08;
pub const AUTHORITY_MULT_ASSISTANT: f64 = 1.0;
pub const AUTHORITY_MULT_INFERRED: f64 = 0.94;
pub const CONFIDENCE_BASE_FACTOR: f64 = 0.85;
pub const CONFIDENCE_SPAN_FACTOR: f64 = 0.15;

/// Search & auto-link caps — mirrors `ASSISTANT_MEMORY_LIMITS`.
pub const DEFAULT_SEARCH_LIMIT: usize = 12;
pub const MAX_SEARCH_LIMIT: usize = 50;
pub const DEFAULT_AUTO_LINKS: usize = 6;
pub const MAX_AUTO_LINKS: usize = 16;
pub const MAX_MATCHED_TERMS: usize = 8;
pub const MAX_SHARED_TERMS: usize = 6;
/// Minimum smooth TF-IDF cosine when >= 2 strong tokens (CJK bigrams / ASCII words) overlap.
pub const AUTO_LINK_MIN_SCORE_MULTI_STRONG: f64 = 0.055;
/// Minimum smooth TF-IDF cosine when exactly 1 strong token overlaps (prevents long-sentence noise).
pub const AUTO_LINK_MIN_SCORE_SINGLE_STRONG: f64 = 0.12;
/// Minimum smooth TF-IDF cosine when only >= 2 non-stopword unigrams overlap.
pub const AUTO_LINK_MIN_SCORE_UNIGRAM_ONLY: f64 = 0.15;
/// Scale factor mapping bigram-space cosine onto [0, 1] before weighting into [0.35, 0.85].
pub const AUTO_LINK_COSINE_GAIN: f64 = 2.0;
pub const AUTO_LINK_WEIGHT_MIN: f64 = 0.35;
pub const AUTO_LINK_WEIGHT_SPAN: f64 = 0.50;
pub const AUTO_LINK_WEIGHT_MAX: f64 = 0.85;

/// Floating-point tie tolerance so 1-ULP libm/V8 differences fall through to deterministic tie-breakers.
const SCORE_TIE_EPS: f64 = 1e-12;

fn cmp_score_desc(a: f64, b: f64) -> std::cmp::Ordering {
    if (a - b).abs() <= SCORE_TIE_EPS {
        std::cmp::Ordering::Equal
    } else {
        b.total_cmp(&a)
    }
}

/// Hard decode guards to ensure malformed WASM inputs cannot trigger OOM panics.
const MAX_DECODE_NODES: usize = 50_000;
const MAX_DECODE_EDGES: usize = 200_000;
const MAX_DECODE_TAGS: usize = 64;
const MAX_DECODE_STRING_BYTES: usize = 1024 * 1024;

/// Internal prefix for canonical synonym/topic cluster tokens (never emitted in `matchedTerms`).
const CLUSTER_TOKEN_PREFIX: &str = "\u{0001}c:";

// ---------------------------------------------------------------------------
// Domain Enums (compact u8 wire codes)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum TemporalKind {
    CurrentState = 0,
    RecentPattern = 1,
    Commitment = 2,
    Episodic = 3,
    StablePreference = 4,
    Understanding = 5,
}

impl TemporalKind {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::CurrentState,
            1 => Self::RecentPattern,
            2 => Self::Commitment,
            3 => Self::Episodic,
            4 => Self::StablePreference,
            _ => Self::Understanding,
        }
    }

    pub const fn half_life_sec(self) -> f64 {
        match self {
            Self::CurrentState => HALF_LIFE_CURRENT_STATE_SEC,
            Self::RecentPattern => HALF_LIFE_RECENT_PATTERN_SEC,
            Self::Commitment => HALF_LIFE_COMMITMENT_SEC,
            Self::Episodic => HALF_LIFE_EPISODIC_SEC,
            Self::StablePreference => HALF_LIFE_STABLE_PREFERENCE_SEC,
            Self::Understanding => HALF_LIFE_UNDERSTANDING_SEC,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Authority {
    Owner = 0,
    Assistant = 1,
    Inferred = 2,
}

impl Authority {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Owner,
            1 => Self::Assistant,
            _ => Self::Inferred,
        }
    }

    pub const fn score_mult(self) -> f64 {
        match self {
            Self::Owner => AUTHORITY_MULT_OWNER,
            Self::Assistant => AUTHORITY_MULT_ASSISTANT,
            Self::Inferred => AUTHORITY_MULT_INFERRED,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Validity {
    Current = 0,
    NeedsReview = 1,
    Disputed = 2,
    Historical = 3,
}

impl Validity {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Current,
            1 => Self::NeedsReview,
            2 => Self::Disputed,
            _ => Self::Historical,
        }
    }

    pub const fn score_mult(self) -> f64 {
        match self {
            Self::Current => VALIDITY_MULT_CURRENT,
            Self::NeedsReview => VALIDITY_MULT_NEEDS_REVIEW,
            Self::Disputed => VALIDITY_MULT_DISPUTED,
            Self::Historical => VALIDITY_MULT_HISTORICAL,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum EdgeRelation {
    Related = 0,
    Support = 1,
    Contradict = 2,
    Supplement = 3,
    CoRecalled = 4,
    Supersedes = 5,
}

impl EdgeRelation {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Related,
            1 => Self::Support,
            2 => Self::Contradict,
            3 => Self::Supplement,
            4 => Self::CoRecalled,
            _ => Self::Supersedes,
        }
    }

    pub const fn weight_mult(self) -> f64 {
        match self {
            Self::Related => REL_MULT_RELATED,
            Self::Support => REL_MULT_SUPPORT,
            Self::Contradict => REL_MULT_CONTRADICT,
            Self::Supplement => REL_MULT_SUPPLEMENT,
            Self::CoRecalled => REL_MULT_CO_RECALLED,
            Self::Supersedes => REL_MULT_SUPERSEDES,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Tier {
    Hot = 0,
    Warm = 1,
    Cold = 2,
    Dormant = 3,
}

// ---------------------------------------------------------------------------
// Input / Output Data Structures
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct NodeInput {
    pub id: String,
    pub fact: String,
    pub summary: String,
    pub category: String,
    pub tags: Vec<String>,
    pub temporal_kind: TemporalKind,
    pub authority: Authority,
    pub validity: Validity,
    pub confidence: f64,
    pub pinned: bool,
    pub updated_at: f64,
    pub last_recalled_at: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct EdgeInput {
    pub id: String,
    pub source_id: String,
    pub target_id: String,
    pub relation: EdgeRelation,
    pub weight: f64,
}

#[derive(Debug, Clone, Copy)]
pub struct QueryOptions {
    pub limit: usize,
    pub now_ms: f64,
    pub include_dormant: bool,
    pub include_disputed: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RawHit {
    pub id: String,
    pub score: f64,
    pub lexical_score: f64,
    pub graph_score: f64,
    pub recency_score: f64,
    pub hop: u8,
    pub via_node_ids: Vec<String>,
    pub via_edge_ids: Vec<String>,
    pub matched_terms: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AttentionState {
    pub id: String,
    pub attention: f64,
    pub tier: Tier,
}

#[derive(Debug, Clone, PartialEq)]
pub struct AutoLinkSuggestion {
    pub target_id: String,
    pub weight: f64,
    pub shared_terms: Vec<String>,
}

// ---------------------------------------------------------------------------
// Tokenizer: CJK Bigram/Unigram + ASCII Alphanumeric + Stopwords + Clusters
// ---------------------------------------------------------------------------

fn is_cjk_ideograph(c: char) -> bool {
    matches!(c, '\u{4E00}'..='\u{9FFF}' | '\u{3400}'..='\u{4DBF}')
}

fn is_cjk_stopword(c: char) -> bool {
    matches!(
        c,
        '的' | '了'
            | '在'
            | '是'
            | '我'
            | '有'
            | '和'
            | '就'
            | '不'
            | '人'
            | '都'
            | '一'
            | '个'
            | '上'
            | '也'
            | '很'
            | '到'
            | '说'
            | '要'
            | '去'
            | '你'
            | '会'
            | '着'
            | '没'
            | '看'
            | '好'
            | '自'
            | '这'
            | '那'
            | '吗'
            | '呢'
            | '吧'
            | '啊'
            | '哦'
            | '嘛'
            | '呀'
            | '啦'
            | '呗'
            | '哈'
            | '嗯'
            | '把'
            | '被'
            | '让'
            | '给'
            | '从'
            | '对'
            | '与'
            | '及'
            | '或'
            | '而'
            | '但'
            | '且'
    )
}

fn is_ascii_stopword(s: &str) -> bool {
    matches!(
        s,
        "the"
            | "and"
            | "for"
            | "with"
            | "this"
            | "that"
            | "from"
            | "are"
            | "was"
            | "were"
            | "is"
            | "in"
            | "on"
            | "at"
            | "to"
            | "of"
            | "an"
            | "it"
            | "be"
            | "as"
            | "by"
            | "or"
            | "not"
            | "but"
            | "if"
            | "my"
            | "your"
            | "we"
            | "they"
            | "you"
    )
}

/// Synonym/topic cluster lexicon (exact surface tokens -> canonical cluster ID).
/// Intentionally focused on high-precision conversational clusters so unrelated topics never
/// collide lexically while natural paraphrases (e.g., 熬夜 <-> 失眠 <-> tired) align cleanly.
fn synonym_cluster_for_token(token: &str) -> Option<&'static str> {
    match token {
        "熬夜" | "失眠" | "睡眠" | "通宵" | "困倦" | "疲惫" | "疲倦" | "好累" | "很累"
        | "sleep" | "insomnia" | "tired" | "fatigue" | "exhausted" | "sleepy" => {
            Some("sleep_fatigue")
        }
        "日程" | "排期" | "会议" | "开会" | "提醒" | "待办" | "截止" | "闹钟" | "schedule"
        | "calendar" | "meeting" | "deadline" | "reminder" | "todo" => Some("schedule"),
        "喜欢" | "偏好" | "习惯" | "讨厌" | "忌口" | "过敏" | "prefer" | "preference"
        | "favorite" | "habit" | "dislike" | "allergy" => Some("preference"),
        "焦虑" | "压力" | "崩溃" | "烦躁" | "低落" | "紧张" | "anxious" | "anxiety"
        | "stress" | "stressed" | "burnout" => Some("mood_stress"),
        "跑步" | "健身" | "运动" | "锻炼" | "减肥" | "workout" | "fitness" | "running"
        | "exercise" => Some("health_fitness"),
        _ => None,
    }
}

fn is_cluster_token(token: &str) -> bool {
    token.starts_with(CLUSTER_TOKEN_PREFIX)
}

fn tokenize_field_into(text: &str, field_boost: f64, out: &mut HashMap<String, f64>) {
    if text.is_empty() || !field_boost.is_finite() || field_boost <= 0.0 {
        return;
    }
    let mut ascii_buf = String::new();
    let mut cjk_buf: Vec<char> = Vec::new();
    let mut clusters_seen: HashSet<&'static str> = HashSet::new();

    let mut emit = |tok: String, base_w: f64, out: &mut HashMap<String, f64>| {
        if let Some(cluster) = synonym_cluster_for_token(&tok) {
            if clusters_seen.insert(cluster) {
                let ctok = format!("{CLUSTER_TOKEN_PREFIX}{cluster}");
                *out.entry(ctok).or_insert(0.0) += SYNONYM_TERM_WEIGHT * field_boost;
            }
        }
        *out.entry(tok).or_insert(0.0) += base_w * field_boost;
    };

    let flush_ascii = |buf: &mut String, out: &mut HashMap<String, f64>, emit: &mut dyn FnMut(String, f64, &mut HashMap<String, f64>)| {
        if buf.len() >= 2 && !is_ascii_stopword(buf) {
            emit(std::mem::take(buf), ASCII_TOKEN_WEIGHT, out);
        } else {
            buf.clear();
        }
    };

    let flush_cjk = |buf: &mut Vec<char>, out: &mut HashMap<String, f64>, emit: &mut dyn FnMut(String, f64, &mut HashMap<String, f64>)| {
        if buf.is_empty() {
            return;
        }
        for pair in buf.windows(2) {
            let a = pair[0];
            let b = pair[1];
            if is_cjk_stopword(a) && is_cjk_stopword(b) {
                continue;
            }
            let mut bigram = String::with_capacity(a.len_utf8() + b.len_utf8());
            bigram.push(a);
            bigram.push(b);
            emit(bigram, CJK_BIGRAM_WEIGHT, out);
        }
        for &ch in buf.iter() {
            if !is_cjk_stopword(ch) {
                let mut uni = String::with_capacity(ch.len_utf8());
                uni.push(ch);
                emit(uni, CJK_UNIGRAM_WEIGHT, out);
            }
        }
        buf.clear();
    };

    for ch in text.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            flush_cjk(&mut cjk_buf, out, &mut emit);
            ascii_buf.push(ch.to_ascii_lowercase());
        } else if is_cjk_ideograph(ch) {
            flush_ascii(&mut ascii_buf, out, &mut emit);
            cjk_buf.push(ch);
        } else {
            flush_ascii(&mut ascii_buf, out, &mut emit);
            flush_cjk(&mut cjk_buf, out, &mut emit);
        }
    }
    flush_ascii(&mut ascii_buf, out, &mut emit);
    flush_cjk(&mut cjk_buf, out, &mut emit);
}

fn tokenize_node(node: &NodeInput) -> HashMap<String, f64> {
    let mut tf = HashMap::new();
    tokenize_field_into(&node.category, FIELD_BOOST_CATEGORY, &mut tf);
    for tag in &node.tags {
        tokenize_field_into(tag, FIELD_BOOST_TAGS, &mut tf);
    }
    tokenize_field_into(&node.fact, FIELD_BOOST_FACT, &mut tf);
    tokenize_field_into(&node.summary, FIELD_BOOST_SUMMARY, &mut tf);
    tf
}

fn tokenize_query(query: &str) -> HashMap<String, f64> {
    let mut tf = HashMap::new();
    tokenize_field_into(query, 1.0, &mut tf);
    tf
}

fn sanitize_unit(v: f64, fallback: f64) -> f64 {
    if v.is_finite() {
        v.clamp(0.0, 1.0)
    } else {
        fallback
    }
}

fn sanitize_ts(v: f64) -> f64 {
    if v.is_finite() {
        v
    } else {
        0.0
    }
}

// ---------------------------------------------------------------------------
// Core Index: Inverted BM25 + CSR Weighted Graph + HippoRAG PPR + Ebbinghaus
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct IndexedNode {
    id: String,
    temporal_kind: TemporalKind,
    authority: Authority,
    validity: Validity,
    confidence: f64,
    pinned: bool,
    updated_at: f64,
    last_recalled_at: Option<f64>,
    doc_len: f64,
    link_mass: f64,
    /// L2 norm of IDF-weighted term vector for fast O(postings) auto-link cosine similarity.
    idf_vec_norm: f64,
}

#[derive(Debug, Default)]
pub struct MemoryMeshIndex {
    nodes: Vec<IndexedNode>,
    id_to_idx: HashMap<String, usize>,
    /// Canonical edge ID table referenced by CSR `edge_orig_idx`.
    edge_ids: Vec<String>,
    /// CSR offsets (len = nodes.len() + 1).
    csr_row_ptr: Vec<usize>,
    /// CSR neighbor node index for each directed half-edge.
    csr_col_idx: Vec<usize>,
    /// Row-normalized transition probability `w(u->v) / out_deg_w[u]` for PPR.
    csr_norm_w: Vec<f64>,
    /// Unnormalized effective edge weight `clamp(weight, 0, 1) * relation_mult` for path strength.
    csr_raw_w: Vec<f64>,
    /// Strongest edge ID index into `edge_ids` for each CSR entry.
    csr_edge_idx: Vec<usize>,
    /// Interned vocabulary (`term_id -> term_str`).
    vocab: Vec<String>,
    term_to_id: HashMap<String, usize>,
    /// Posting list per `term_id`: `Vec<(node_idx, weighted_tf)>`.
    postings: Vec<Vec<(usize, f64)>>,
    /// Smooth BM25 IDF per `term_id`.
    idf: Vec<f64>,
    /// Smooth TF-IDF weight `1 + ln((N + 1) / (df + 1))` per `term_id` for auto-link cosine.
    link_idf: Vec<f64>,
    avg_doc_len: f64,
}

impl MemoryMeshIndex {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn node_count(&self) -> usize {
        self.nodes.len()
    }

    pub fn sync(&mut self, nodes_in: Vec<NodeInput>, edges_in: Vec<EdgeInput>) {
        // Deduplicate nodes by ID (last write wins while preserving deterministic ordering).
        let mut dedup_idx: HashMap<String, usize> = HashMap::with_capacity(nodes_in.len());
        let mut unique_nodes: Vec<NodeInput> = Vec::with_capacity(nodes_in.len());
        for node in nodes_in {
            if node.id.is_empty() {
                continue;
            }
            if let Some(&pos) = dedup_idx.get(&node.id) {
                unique_nodes[pos] = node;
            } else {
                let pos = unique_nodes.len();
                dedup_idx.insert(node.id.clone(), pos);
                unique_nodes.push(node);
            }
        }

        let n = unique_nodes.len();
        let mut indexed_nodes = Vec::with_capacity(n);
        let mut vocab: Vec<String> = Vec::new();
        let mut term_to_id: HashMap<String, usize> = HashMap::new();
        let mut postings: Vec<Vec<(usize, f64)>> = Vec::new();
        let mut per_doc_terms: Vec<Vec<(usize, f64)>> = Vec::with_capacity(n);
        let mut total_doc_len = 0.0;

        for (doc_idx, node) in unique_nodes.into_iter().enumerate() {
            let tf_map = tokenize_node(&node);
            let mut tf_entries: Vec<(String, f64)> = tf_map.into_iter().collect();
            tf_entries.sort_by(|a, b| a.0.cmp(&b.0));
            let mut doc_len = 0.0;
            let mut doc_terms = Vec::with_capacity(tf_entries.len());
            for (term, tf) in tf_entries {
                if tf <= 0.0 || !tf.is_finite() {
                    continue;
                }
                doc_len += tf;
                let tid = match term_to_id.get(&term) {
                    Some(&id) => id,
                    None => {
                        let id = vocab.len();
                        vocab.push(term.clone());
                        term_to_id.insert(term, id);
                        postings.push(Vec::new());
                        id
                    }
                };
                postings[tid].push((doc_idx, tf));
                doc_terms.push((tid, tf));
            }
            total_doc_len += doc_len;
            per_doc_terms.push(doc_terms);
            indexed_nodes.push(IndexedNode {
                id: node.id,
                temporal_kind: node.temporal_kind,
                authority: node.authority,
                validity: node.validity,
                confidence: sanitize_unit(node.confidence, 0.5),
                pinned: node.pinned,
                updated_at: sanitize_ts(node.updated_at),
                last_recalled_at: node.last_recalled_at.map(sanitize_ts),
                doc_len,
                link_mass: 0.0,
                idf_vec_norm: 0.0,
            });
        }

        let avg_doc_len = if n > 0 && total_doc_len > 0.0 {
            total_doc_len / (n as f64)
        } else {
            1.0
        };

        let n_f = n as f64;
        let mut idf = Vec::with_capacity(postings.len());
        let mut link_idf = Vec::with_capacity(postings.len());
        for pl in &postings {
            let df = pl.len() as f64;
            let val = (1.0 + (n_f - df + 0.5) / (df + 0.5)).ln().max(0.0);
            idf.push(val);
            let smooth = 1.0 + ((n_f + 1.0) / (df + 1.0)).ln().max(0.0);
            link_idf.push(smooth);
        }

        // Precompute L2 norm of smooth TF-IDF term vectors for O(postings) auto-link cosine similarity.
        for (doc_idx, doc_terms) in per_doc_terms.iter().enumerate() {
            let mut sq_sum = 0.0;
            for &(tid, tf) in doc_terms {
                let w = tf * link_idf[tid];
                sq_sum += w * w;
            }
            indexed_nodes[doc_idx].idf_vec_norm = sq_sum.sqrt();
        }

        // Build undirected weighted CSR adjacency from valid edges (ignoring self-loops & missing endpoints).
        // Parallel edges between the same pair (u, v) accumulate effective weight while preserving
        // the strongest edge ID for path attribution.
        let mut edge_ids: Vec<String> = Vec::with_capacity(edges_in.len());
        let mut adj_maps: Vec<HashMap<usize, (f64, f64, usize)>> = vec![HashMap::new(); n];

        for edge in edges_in {
            if edge.source_id == edge.target_id {
                continue;
            }
            let (Some(&u), Some(&v)) = (dedup_idx.get(&edge.source_id), dedup_idx.get(&edge.target_id))
            else {
                continue;
            };
            let base_w = sanitize_unit(edge.weight, 0.5);
            if base_w <= 0.0 {
                continue;
            }
            let eff_w = base_w * edge.relation.weight_mult();
            if eff_w <= 0.0 || !eff_w.is_finite() {
                continue;
            }
            let e_idx = edge_ids.len();
            edge_ids.push(edge.id);

            indexed_nodes[u].link_mass += eff_w;
            indexed_nodes[v].link_mass += eff_w;

            for (a, b) in [(u, v), (v, u)] {
                let entry = adj_maps[a].entry(b).or_insert((0.0, -1.0, e_idx));
                entry.0 += eff_w;
                if eff_w > entry.1
                    || ((eff_w - entry.1).abs() <= f64::EPSILON
                        && edge_ids[e_idx] < edge_ids[entry.2])
                {
                    entry.1 = eff_w;
                    entry.2 = e_idx;
                }
            }
        }

        let mut csr_row_ptr = Vec::with_capacity(n + 1);
        let mut csr_col_idx = Vec::new();
        let mut csr_norm_w = Vec::new();
        let mut csr_raw_w = Vec::new();
        let mut csr_edge_idx = Vec::new();

        csr_row_ptr.push(0);
        for mut nbrs in adj_maps {
            let mut items: Vec<(usize, (f64, f64, usize))> = nbrs.drain().collect();
            // Sort neighbors deterministically by node index for cache locality and exact tie-breaks.
            items.sort_unstable_by_key(|(nbr, _)| *nbr);
            let out_sum: f64 = items.iter().map(|(_, (w, _, _))| *w).sum();
            for (nbr, (w, _, best_edge)) in items {
                csr_col_idx.push(nbr);
                csr_raw_w.push(w);
                csr_norm_w.push(if out_sum > 0.0 { w / out_sum } else { 0.0 });
                csr_edge_idx.push(best_edge);
            }
            csr_row_ptr.push(csr_col_idx.len());
        }

        self.nodes = indexed_nodes;
        self.id_to_idx = dedup_idx;
        self.edge_ids = edge_ids;
        self.csr_row_ptr = csr_row_ptr;
        self.csr_col_idx = csr_col_idx;
        self.csr_norm_w = csr_norm_w;
        self.csr_raw_w = csr_raw_w;
        self.csr_edge_idx = csr_edge_idx;
        self.vocab = vocab;
        self.term_to_id = term_to_id;
        self.postings = postings;
        self.idf = idf;
        self.link_idf = link_idf;
        self.avg_doc_len = avg_doc_len;
    }

    fn node_recency(&self, node: &IndexedNode, now_ms: f64) -> f64 {
        let now = sanitize_ts(now_ms);
        let anchor = match node.last_recalled_at {
            Some(r) if r > node.updated_at => r,
            _ => node.updated_at,
        };
        let age_sec = ((now - anchor) / 1000.0).max(0.0);
        let half_life = node.temporal_kind.half_life_sec();
        let decay = 2.0_f64.powf(-(age_sec / half_life));
        if decay.is_finite() {
            decay.clamp(0.0, 1.0)
        } else {
            0.0
        }
    }

    fn node_attention_and_tier(&self, node: &IndexedNode, now_ms: f64) -> (f64, f64, Tier) {
        let recency = self.node_recency(node, now_ms);
        let link_term = (1.0 + node.link_mass.max(0.0)).ln() / ATTENTION_LINK_NORM_BASE.ln();
        let attention = (ATTENTION_RECENCY_WEIGHT * recency + ATTENTION_LINK_WEIGHT * link_term)
            .clamp(0.0, 1.0);
        let tier = if node.pinned || attention >= TIER_HOT_MIN {
            Tier::Hot
        } else if attention >= TIER_WARM_MIN {
            Tier::Warm
        } else if attention >= TIER_COLD_MIN {
            Tier::Cold
        } else {
            Tier::Dormant
        };
        (recency, attention, tier)
    }

    pub fn compute_attention(&self, now_ms: f64) -> Vec<AttentionState> {
        let mut out = Vec::with_capacity(self.nodes.len());
        for node in &self.nodes {
            let (_recency, attention, tier) = self.node_attention_and_tier(node, now_ms);
            out.push(AttentionState {
                id: node.id.clone(),
                attention,
                tier,
            });
        }
        out
    }

    pub fn search(&self, query: &str, opts: QueryOptions) -> Vec<RawHit> {
        let n = self.nodes.len();
        if n == 0 {
            return Vec::new();
        }
        let limit = opts.limit.clamp(1, MAX_SEARCH_LIMIT);
        let q_terms = tokenize_query(query);

        // Empty or punctuation-only query: return highest-attention/pinned memories cleanly.
        if q_terms.is_empty() {
            let mut hits = Vec::new();
            for node in &self.nodes {
                if !opts.include_disputed && node.validity == Validity::Disputed {
                    continue;
                }
                let (recency, attention, tier) = self.node_attention_and_tier(node, opts.now_ms);
                if !opts.include_dormant && tier == Tier::Dormant {
                    continue;
                }
                let pin_bonus = if node.pinned { SCORE_PIN_BONUS } else { 0.0 };
                let epistemic = node.validity.score_mult()
                    * node.authority.score_mult()
                    * (CONFIDENCE_BASE_FACTOR + CONFIDENCE_SPAN_FACTOR * node.confidence);
                let score = (attention + pin_bonus) * epistemic;
                hits.push((
                    score,
                    0u8,
                    node.updated_at,
                    RawHit {
                        id: node.id.clone(),
                        score,
                        lexical_score: 0.0,
                        graph_score: 0.0,
                        recency_score: recency,
                        hop: 0,
                        via_node_ids: Vec::new(),
                        via_edge_ids: Vec::new(),
                        matched_terms: Vec::new(),
                    },
                ));
            }
            hits.sort_by(|a, b| {
                cmp_score_desc(a.0, b.0)
                    .then_with(|| a.1.cmp(&b.1))
                    .then_with(|| b.2.total_cmp(&a.2))
                    .then_with(|| a.3.id.cmp(&b.3.id))
            });
            hits.truncate(limit);
            return hits.into_iter().map(|(_, _, _, h)| h).collect();
        }

        // 1. Okapi BM25 lexical scoring via inverted index postings.
        let mut raw_bm25 = vec![0.0_f64; n];
        let mut matched_surface_terms: Vec<Vec<(f64, usize)>> = vec![Vec::new(); n];
        let mut matched_docs: Vec<usize> = Vec::new();

        // Sort query terms deterministically by term string so floating-point accumulation
        // order is 100% deterministic across Rust and TypeScript.
        let mut sorted_q: Vec<(&String, f64)> = q_terms.iter().map(|(k, &v)| (k, v)).collect();
        sorted_q.sort_by(|a, b| a.0.cmp(b.0));

        for (term, q_w) in sorted_q {
            let Some(&tid) = self.term_to_id.get(term) else {
                continue;
            };
            let idf = self.idf[tid];
            if idf <= 0.0 {
                continue;
            }
            let is_surface = !is_cluster_token(term);
            for &(doc_idx, tf) in &self.postings[tid] {
                let doc_len = self.nodes[doc_idx].doc_len;
                let denom = tf + BM25_K1 * (1.0 - BM25_B + BM25_B * (doc_len / self.avg_doc_len));
                if denom <= 0.0 {
                    continue;
                }
                let contrib = q_w * idf * (tf * (BM25_K1 + 1.0)) / denom;
                if contrib <= 0.0 {
                    continue;
                }
                if raw_bm25[doc_idx] == 0.0 {
                    matched_docs.push(doc_idx);
                }
                raw_bm25[doc_idx] += contrib;
                if is_surface {
                    matched_surface_terms[doc_idx].push((contrib, tid));
                }
            }
        }

        if matched_docs.is_empty() {
            return Vec::new();
        }

        let max_bm25 = matched_docs
            .iter()
            .map(|&d| raw_bm25[d])
            .fold(0.0_f64, f64::max);
        if max_bm25 <= 0.0 {
            return Vec::new();
        }

        let mut lexical_norm = vec![0.0_f64; n];
        for &d in &matched_docs {
            lexical_norm[d] = (raw_bm25[d] / max_bm25).clamp(0.0, 1.0);
        }

        // Select top PPR_SEED_TOP_K lexical seeds for Personalized PageRank personalization vector.
        let mut seed_candidates = matched_docs.clone();
        seed_candidates.sort_by(|&a, &b| {
            cmp_score_desc(raw_bm25[a], raw_bm25[b])
                .then_with(|| self.nodes[a].id.cmp(&self.nodes[b].id))
        });
        seed_candidates.truncate(PPR_SEED_TOP_K);

        let seed_sum: f64 = seed_candidates.iter().map(|&d| raw_bm25[d]).sum();
        let mut p = vec![0.0_f64; n];
        if seed_sum > 0.0 {
            for &d in &seed_candidates {
                p[d] = raw_bm25[d] / seed_sum;
            }
        }

        // 2. HippoRAG Personalized PageRank power iteration over CSR graph.
        let mut r = p.clone();
        let mut next = vec![0.0_f64; n];
        for _ in 0..PPR_MAX_ITERS {
            let mut dangling_mass = 0.0;
            for i in 0..n {
                next[i] = (1.0 - PPR_DAMPING) * p[i];
                if self.csr_row_ptr[i] == self.csr_row_ptr[i + 1] {
                    dangling_mass += r[i];
                }
            }
            if dangling_mass > 0.0 {
                let d_mass = PPR_DAMPING * dangling_mass;
                for &s in &seed_candidates {
                    next[s] += d_mass * p[s];
                }
            }
            for u in 0..n {
                let ru = r[u];
                if ru == 0.0 {
                    continue;
                }
                let start = self.csr_row_ptr[u];
                let end = self.csr_row_ptr[u + 1];
                let scaled = PPR_DAMPING * ru;
                for k in start..end {
                    let v = self.csr_col_idx[k];
                    next[v] += scaled * self.csr_norm_w[k];
                }
            }
            let mut diff = 0.0;
            for i in 0..n {
                diff += (next[i] - r[i]).abs();
            }
            std::mem::swap(&mut r, &mut next);
            if diff < PPR_CONVERGENCE_EPS {
                break;
            }
        }

        // Subtract direct self-teleport baseline `(1 - d) * p[i]` so `graph_score` reflects true
        // associative propagation across edges.
        let mut prop = vec![0.0_f64; n];
        let mut max_prop = 0.0_f64;
        for i in 0..n {
            let v = (r[i] - (1.0 - PPR_DAMPING) * p[i]).max(0.0);
            prop[i] = v;
            if v > max_prop {
                max_prop = v;
            }
        }

        // 3. Deterministic hop & path attribution (hop 0 = lexical hit, hop 1 = 1-hop from seeds,
        //    hop 2 = 2-hop via best 1-hop node).
        let mut is_lexical = vec![false; n];
        for &d in &matched_docs {
            is_lexical[d] = true;
        }

        // Best 1-hop incoming path per node: (strength, seed_idx, edge_idx)
        let mut hop1: Vec<Option<(f64, usize, usize)>> = vec![None; n];
        let mut hop1_nodes: Vec<usize> = Vec::new();
        for &u in &seed_candidates {
            let u_lex = lexical_norm[u];
            let start = self.csr_row_ptr[u];
            let end = self.csr_row_ptr[u + 1];
            for k in start..end {
                let v = self.csr_col_idx[k];
                if is_lexical[v] {
                    continue;
                }
                let strength = u_lex * self.csr_raw_w[k];
                let e_idx = self.csr_edge_idx[k];
                let replace = match hop1[v] {
                    None => {
                        hop1_nodes.push(v);
                        true
                    }
                    Some((prev_s, prev_u, prev_e)) => {
                        strength > prev_s
                            || ((strength - prev_s).abs() <= f64::EPSILON
                                && (self.nodes[u].id < self.nodes[prev_u].id
                                    || (u == prev_u && self.edge_ids[e_idx] < self.edge_ids[prev_e])))
                    }
                };
                if replace {
                    hop1[v] = Some((strength, u, e_idx));
                }
            }
        }
        hop1_nodes.sort_unstable();

        // Best 2-hop incoming path per node: (strength, seed_idx, mid_idx, edge1_idx, edge2_idx)
        let mut hop2: Vec<Option<(f64, usize, usize, usize, usize)>> = vec![None; n];
        let mut hop2_nodes: Vec<usize> = Vec::new();
        for &v in &hop1_nodes {
            let Some((v_strength, seed_u, e1_idx)) = hop1[v] else {
                continue;
            };
            let start = self.csr_row_ptr[v];
            let end = self.csr_row_ptr[v + 1];
            for k in start..end {
                let w = self.csr_col_idx[k];
                if is_lexical[w] || hop1[w].is_some() {
                    continue;
                }
                let strength = v_strength * self.csr_raw_w[k];
                let e2_idx = self.csr_edge_idx[k];
                let replace = match hop2[w] {
                    None => {
                        hop2_nodes.push(w);
                        true
                    }
                    Some((prev_s, prev_u, prev_v, prev_e1, prev_e2)) => {
                        strength > prev_s
                            || ((strength - prev_s).abs() <= f64::EPSILON
                                && (&self.nodes[seed_u].id, &self.nodes[v].id, &self.edge_ids[e1_idx], &self.edge_ids[e2_idx])
                                    < (&self.nodes[prev_u].id, &self.nodes[prev_v].id, &self.edge_ids[prev_e1], &self.edge_ids[prev_e2]))
                    }
                };
                if replace {
                    hop2[w] = Some((strength, seed_u, v, e1_idx, e2_idx));
                }
            }
        }

        // 4. Collect candidate set (all hop 0, hop 1, hop 2 nodes), apply filters, and fuse scores.
        let mut candidates: Vec<usize> = Vec::with_capacity(matched_docs.len() + hop1_nodes.len() + hop2_nodes.len());
        candidates.extend_from_slice(&matched_docs);
        candidates.extend_from_slice(&hop1_nodes);
        candidates.extend_from_slice(&hop2_nodes);

        let mut scored: Vec<(f64, u8, f64, RawHit)> = Vec::with_capacity(candidates.len());
        for idx in candidates {
            let node = &self.nodes[idx];
            if !opts.include_disputed && node.validity == Validity::Disputed {
                continue;
            }
            let (recency, _attention, tier) = self.node_attention_and_tier(node, opts.now_ms);
            if !opts.include_dormant && tier == Tier::Dormant {
                continue;
            }

            let lex = lexical_norm[idx];
            let graph = if max_prop > 0.0 {
                (prop[idx] / max_prop).clamp(0.0, 1.0)
            } else {
                0.0
            };

            let (hop, via_node_ids, via_edge_ids) = if is_lexical[idx] {
                (0u8, Vec::new(), Vec::new())
            } else if let Some((_, u, e1)) = hop1[idx] {
                if graph <= 0.0 {
                    continue;
                }
                (1u8, vec![self.nodes[u].id.clone()], vec![self.edge_ids[e1].clone()])
            } else if let Some((_, u, v, e1, e2)) = hop2[idx] {
                if graph <= 0.0 {
                    continue;
                }
                (
                    2u8,
                    vec![self.nodes[u].id.clone(), self.nodes[v].id.clone()],
                    vec![self.edge_ids[e1].clone(), self.edge_ids[e2].clone()],
                )
            } else {
                continue;
            };

            let pin_bonus = if node.pinned { SCORE_PIN_BONUS } else { 0.0 };
            let base_score = SCORE_WEIGHT_LEXICAL * lex
                + SCORE_WEIGHT_GRAPH * graph
                + SCORE_WEIGHT_RECENCY * recency
                + pin_bonus;
            let epistemic = node.validity.score_mult()
                * node.authority.score_mult()
                * (CONFIDENCE_BASE_FACTOR + CONFIDENCE_SPAN_FACTOR * node.confidence);
            let final_score = base_score * epistemic;

            // Collect top human-readable matched surface terms deterministically.
            let mut terms_for_doc = matched_surface_terms[idx].clone();
            terms_for_doc.sort_by(|a, b| {
                b.0.total_cmp(&a.0)
                    .then_with(|| self.vocab[a.1].cmp(&self.vocab[b.1]))
            });
            let mut matched_terms = Vec::new();
            let mut seen_t = HashSet::new();
            for (_, tid) in terms_for_doc {
                if seen_t.insert(tid) {
                    matched_terms.push(self.vocab[tid].clone());
                    if matched_terms.len() >= MAX_MATCHED_TERMS {
                        break;
                    }
                }
            }

            scored.push((
                final_score,
                hop,
                node.updated_at,
                RawHit {
                    id: node.id.clone(),
                    score: final_score,
                    lexical_score: lex,
                    graph_score: graph,
                    recency_score: recency,
                    hop,
                    via_node_ids,
                    via_edge_ids,
                    matched_terms,
                },
            ));
        }

        scored.sort_by(|a, b| {
            cmp_score_desc(a.0, b.0)
                .then_with(|| a.1.cmp(&b.1))
                .then_with(|| b.2.total_cmp(&a.2))
                .then_with(|| a.3.id.cmp(&b.3.id))
        });
        scored.truncate(limit);
        scored.into_iter().map(|(_, _, _, h)| h).collect()
    }

    pub fn suggest_auto_links(
        &self,
        candidate: &NodeInput,
        max_links: usize,
    ) -> Vec<AutoLinkSuggestion> {
        let cap = max_links.clamp(1, MAX_AUTO_LINKS);
        if self.nodes.is_empty() {
            return Vec::new();
        }
        let cand_tf = tokenize_node(candidate);
        if cand_tf.is_empty() {
            return Vec::new();
        }

        // Compute candidate's full smooth TF-IDF L2 norm (capping unseen terms at df=1 smooth IDF
        // so small corpora never collapse shared terms and unseen terms never inflate norms).
        let n_f = self.nodes.len() as f64;
        let unseen_idf = 1.0 + ((n_f + 1.0) / 2.0).ln().max(0.0);
        let mut cand_terms: Vec<(usize, f64, bool)> = Vec::new();
        let mut cand_sq_norm = 0.0;
        let mut sorted_cand: Vec<(&String, f64)> = cand_tf.iter().map(|(k, &v)| (k, v)).collect();
        sorted_cand.sort_by(|a, b| a.0.cmp(b.0));

        for (term, tf) in sorted_cand {
            if let Some(&tid) = self.term_to_id.get(term) {
                let idf = self.link_idf[tid];
                if idf <= 0.0 {
                    continue;
                }
                let w = tf * idf;
                cand_sq_norm += w * w;
                cand_terms.push((tid, w, !is_cluster_token(term)));
            } else {
                let w = tf * unseen_idf;
                cand_sq_norm += w * w;
            }
        }
        let cand_norm = cand_sq_norm.sqrt();
        if cand_norm <= 0.0 || cand_terms.is_empty() {
            return Vec::new();
        }

        let mut dot_scores: HashMap<usize, f64> = HashMap::new();
        let mut shared_surface: HashMap<usize, Vec<(f64, usize)>> = HashMap::new();
        let mut strong_shared_count: HashMap<usize, usize> = HashMap::new();
        let mut unigram_shared_count: HashMap<usize, usize> = HashMap::new();

        for (tid, cand_w, is_surface) in cand_terms {
            let idf = self.link_idf[tid];
            let term_str = &self.vocab[tid];
            let is_strong = is_surface && term_str.chars().count() >= 2;
            for &(doc_idx, doc_tf) in &self.postings[tid] {
                let doc = &self.nodes[doc_idx];
                if doc.id == candidate.id || doc.validity == Validity::Historical {
                    continue;
                }
                let doc_w = doc_tf * idf;
                let contrib = cand_w * doc_w;
                *dot_scores.entry(doc_idx).or_insert(0.0) += contrib;
                if is_surface {
                    shared_surface
                        .entry(doc_idx)
                        .or_default()
                        .push((contrib, tid));
                    if is_strong {
                        *strong_shared_count.entry(doc_idx).or_insert(0) += 1;
                    } else {
                        *unigram_shared_count.entry(doc_idx).or_insert(0) += 1;
                    }
                }
            }
        }

        let mut suggestions: Vec<AutoLinkSuggestion> = Vec::new();
        for (doc_idx, dot) in dot_scores {
            let doc_norm = self.nodes[doc_idx].idf_vec_norm;
            if doc_norm <= 0.0 {
                continue;
            }
            let cosine = (dot / (cand_norm * doc_norm)).clamp(0.0, 1.0);
            let strong_hits = *strong_shared_count.get(&doc_idx).unwrap_or(&0);
            let uni_hits = *unigram_shared_count.get(&doc_idx).unwrap_or(&0);
            // Require meaningful lexical overlap (accounting for CJK sliding-window cross-boundary
            // bigrams while rejecting noisy single-term accidental matches).
            let passes_threshold = (strong_hits >= 2 && cosine >= AUTO_LINK_MIN_SCORE_MULTI_STRONG)
                || (strong_hits == 1 && cosine >= AUTO_LINK_MIN_SCORE_SINGLE_STRONG)
                || (strong_hits == 0 && uni_hits >= 2 && cosine >= AUTO_LINK_MIN_SCORE_UNIGRAM_ONLY);
            if !passes_threshold {
                continue;
            }

            let scaled = (cosine * AUTO_LINK_COSINE_GAIN).clamp(0.0, 1.0);
            let weight = (AUTO_LINK_WEIGHT_MIN + scaled * AUTO_LINK_WEIGHT_SPAN)
                .clamp(AUTO_LINK_WEIGHT_MIN, AUTO_LINK_WEIGHT_MAX);

            let mut terms = shared_surface.remove(&doc_idx).unwrap_or_default();
            terms.sort_by(|a, b| {
                b.0.total_cmp(&a.0)
                    .then_with(|| self.vocab[a.1].cmp(&self.vocab[b.1]))
            });
            let mut shared_terms = Vec::new();
            let mut seen = HashSet::new();
            for (_, tid) in terms {
                if seen.insert(tid) {
                    shared_terms.push(self.vocab[tid].clone());
                    if shared_terms.len() >= MAX_SHARED_TERMS {
                        break;
                    }
                }
            }

            suggestions.push(AutoLinkSuggestion {
                target_id: self.nodes[doc_idx].id.clone(),
                weight,
                shared_terms,
            });
        }

        suggestions.sort_by(|a, b| {
            b.weight
                .total_cmp(&a.weight)
                .then_with(|| a.target_id.cmp(&b.target_id))
        });
        suggestions.truncate(cap);
        suggestions
    }
}

// ---------------------------------------------------------------------------
// Bounds-Checked Binary Codec (zero external dependencies, panic-free)
// ---------------------------------------------------------------------------

struct BinReader<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> BinReader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_u8(&mut self) -> Result<u8, ()> {
        let b = *self.data.get(self.pos).ok_or(())?;
        self.pos += 1;
        Ok(b)
    }

    fn read_u32(&mut self) -> Result<u32, ()> {
        let end = self.pos.checked_add(4).ok_or(())?;
        let slice = self.data.get(self.pos..end).ok_or(())?;
        self.pos = end;
        Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
    }

    fn read_f64(&mut self) -> Result<f64, ()> {
        let end = self.pos.checked_add(8).ok_or(())?;
        let slice = self.data.get(self.pos..end).ok_or(())?;
        self.pos = end;
        Ok(f64::from_le_bytes([
            slice[0], slice[1], slice[2], slice[3], slice[4], slice[5], slice[6], slice[7],
        ]))
    }

    fn read_string(&mut self) -> Result<String, ()> {
        let len = self.read_u32()? as usize;
        if len > MAX_DECODE_STRING_BYTES {
            return Err(());
        }
        let end = self.pos.checked_add(len).ok_or(())?;
        let slice = self.data.get(self.pos..end).ok_or(())?;
        self.pos = end;
        // Lossy UTF-8 decoding ensures malformed byte sequences never crash WASM.
        Ok(String::from_utf8_lossy(slice).into_owned())
    }

    fn read_node(&mut self) -> Result<NodeInput, ()> {
        let id = self.read_string()?;
        let fact = self.read_string()?;
        let summary = self.read_string()?;
        let category = self.read_string()?;
        let tag_count = self.read_u32()? as usize;
        if tag_count > MAX_DECODE_TAGS {
            return Err(());
        }
        let mut tags = Vec::with_capacity(tag_count);
        for _ in 0..tag_count {
            tags.push(self.read_string()?);
        }
        let temporal_kind = TemporalKind::from_u8(self.read_u8()?);
        let authority = Authority::from_u8(self.read_u8()?);
        let validity = Validity::from_u8(self.read_u8()?);
        let pinned = self.read_u8()? != 0;
        let confidence = self.read_f64()?;
        let updated_at = self.read_f64()?;
        let has_recalled = self.read_u8()? != 0;
        let last_recalled_raw = self.read_f64()?;
        let last_recalled_at = if has_recalled {
            Some(last_recalled_raw)
        } else {
            None
        };
        Ok(NodeInput {
            id,
            fact,
            summary,
            category,
            tags,
            temporal_kind,
            authority,
            validity,
            confidence,
            pinned,
            updated_at,
            last_recalled_at,
        })
    }
}

struct BinWriter {
    buf: Vec<u8>,
}

impl BinWriter {
    fn with_capacity(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
        }
    }

    fn write_u8(&mut self, v: u8) {
        self.buf.push(v);
    }

    fn write_u32(&mut self, v: u32) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn write_f64(&mut self, v: f64) {
        self.buf.extend_from_slice(&v.to_le_bytes());
    }

    fn write_string(&mut self, s: &str) {
        let bytes = s.as_bytes();
        self.write_u32(bytes.len() as u32);
        self.buf.extend_from_slice(bytes);
    }

    fn write_string_slice(&mut self, items: &[String]) {
        self.write_u32(items.len() as u32);
        for s in items {
            self.write_string(s);
        }
    }

    fn finish(self) -> Vec<u8> {
        self.buf
    }
}

fn decode_sync_payload(data: &[u8]) -> Result<(Vec<NodeInput>, Vec<EdgeInput>), ()> {
    let mut r = BinReader::new(data);
    let node_count = r.read_u32()? as usize;
    if node_count > MAX_DECODE_NODES {
        return Err(());
    }
    let mut nodes = Vec::with_capacity(node_count);
    for _ in 0..node_count {
        nodes.push(r.read_node()?);
    }
    let edge_count = r.read_u32()? as usize;
    if edge_count > MAX_DECODE_EDGES {
        return Err(());
    }
    let mut edges = Vec::with_capacity(edge_count);
    for _ in 0..edge_count {
        let id = r.read_string()?;
        let source_id = r.read_string()?;
        let target_id = r.read_string()?;
        let relation = EdgeRelation::from_u8(r.read_u8()?);
        let weight = r.read_f64()?;
        edges.push(EdgeInput {
            id,
            source_id,
            target_id,
            relation,
            weight,
        });
    }
    Ok((nodes, edges))
}

fn decode_search_payload(data: &[u8]) -> Result<(String, QueryOptions), ()> {
    let mut r = BinReader::new(data);
    let query = r.read_string()?;
    let limit_raw = r.read_u32()? as usize;
    let now_ms = r.read_f64()?;
    let flags = r.read_u8()?;
    let limit = if limit_raw == 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        limit_raw.clamp(1, MAX_SEARCH_LIMIT)
    };
    Ok((
        query,
        QueryOptions {
            limit,
            now_ms,
            include_dormant: (flags & 0x01) != 0,
            include_disputed: (flags & 0x02) != 0,
        },
    ))
}

fn encode_hits(hits: &[RawHit]) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(4 + hits.len() * 96);
    w.write_u32(hits.len() as u32);
    for hit in hits {
        w.write_string(&hit.id);
        w.write_f64(hit.score);
        w.write_f64(hit.lexical_score);
        w.write_f64(hit.graph_score);
        w.write_f64(hit.recency_score);
        w.write_u8(hit.hop);
        w.write_string_slice(&hit.via_node_ids);
        w.write_string_slice(&hit.via_edge_ids);
        w.write_string_slice(&hit.matched_terms);
    }
    w.finish()
}

fn encode_attention(items: &[AttentionState]) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(4 + items.len() * 28);
    w.write_u32(items.len() as u32);
    for item in items {
        w.write_string(&item.id);
        w.write_f64(item.attention);
        w.write_u8(item.tier as u8);
    }
    w.finish()
}

fn decode_suggest_payload(data: &[u8]) -> Result<(NodeInput, usize), ()> {
    let mut r = BinReader::new(data);
    let max_raw = r.read_u32()? as usize;
    let max_links = if max_raw == 0 {
        DEFAULT_AUTO_LINKS
    } else {
        max_raw.clamp(1, MAX_AUTO_LINKS)
    };
    let candidate = r.read_node()?;
    Ok((candidate, max_links))
}

fn encode_suggestions(items: &[AutoLinkSuggestion]) -> Vec<u8> {
    let mut w = BinWriter::with_capacity(4 + items.len() * 64);
    w.write_u32(items.len() as u32);
    for item in items {
        w.write_string(&item.target_id);
        w.write_f64(item.weight);
        w.write_string_slice(&item.shared_terms);
    }
    w.finish()
}

// ---------------------------------------------------------------------------
// Global Per-Instance State & C/WASM ABI Exports
// ---------------------------------------------------------------------------

fn global_index() -> &'static Mutex<MemoryMeshIndex> {
    static INDEX: OnceLock<Mutex<MemoryMeshIndex>> = OnceLock::new();
    INDEX.get_or_init(|| Mutex::new(MemoryMeshIndex::new()))
}

fn pack_output(bytes: Vec<u8>) -> u64 {
    let len = bytes.len();
    if len == 0 {
        return 0;
    }
    let ptr = alloc(len);
    if ptr.is_null() {
        return 0;
    }
    // SAFETY: `alloc(len)` returned a valid non-null allocation of `len` bytes.
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, len);
    }
    ((ptr as usize as u64) << 32) | (len as u64)
}

unsafe fn slice_from_raw<'a>(ptr: *const u8, len: usize) -> Result<&'a [u8], ()> {
    if len == 0 {
        return Ok(&[]);
    }
    if ptr.is_null() {
        return Err(());
    }
    Ok(std::slice::from_raw_parts(ptr, len))
}

#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    ABI_VERSION
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let Ok(layout) = Layout::from_size_align(len, 1) else {
        return std::ptr::null_mut();
    };
    // SAFETY: `len > 0` and align = 1 is always a valid non-zero layout.
    unsafe { std_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    if let Ok(layout) = Layout::from_size_align(len, 1) {
        // SAFETY: callers pair `dealloc(ptr, len)` with `alloc(len)` or `pack_output`.
        unsafe { std_dealloc(ptr, layout) };
    }
}

#[no_mangle]
pub extern "C" fn sync_graph(ptr: *const u8, len: usize) -> i32 {
    let Ok(bytes) = (unsafe { slice_from_raw(ptr, len) }) else {
        return -1;
    };
    let Ok((nodes, edges)) = decode_sync_payload(bytes) else {
        return -2;
    };
    let Ok(mut guard) = global_index().lock() else {
        return -3;
    };
    guard.sync(nodes, edges);
    0
}

#[no_mangle]
pub extern "C" fn search_graph(ptr: *const u8, len: usize) -> u64 {
    let Ok(bytes) = (unsafe { slice_from_raw(ptr, len) }) else {
        return 0;
    };
    let Ok((query, opts)) = decode_search_payload(bytes) else {
        return 0;
    };
    let Ok(guard) = global_index().lock() else {
        return 0;
    };
    let hits = guard.search(&query, opts);
    pack_output(encode_hits(&hits))
}

#[no_mangle]
pub extern "C" fn compute_attention(now_ms: f64) -> u64 {
    let Ok(guard) = global_index().lock() else {
        return 0;
    };
    let states = guard.compute_attention(now_ms);
    pack_output(encode_attention(&states))
}

#[no_mangle]
pub extern "C" fn suggest_links(ptr: *const u8, len: usize) -> u64 {
    let Ok(bytes) = (unsafe { slice_from_raw(ptr, len) }) else {
        return 0;
    };
    let Ok((candidate, max_links)) = decode_suggest_payload(bytes) else {
        return 0;
    };
    let Ok(guard) = global_index().lock() else {
        return 0;
    };
    let links = guard.suggest_auto_links(&candidate, max_links);
    pack_output(encode_suggestions(&links))
}

// ---------------------------------------------------------------------------
// Comprehensive Native Rust Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    const BASE_NOW_MS: f64 = 1_797_000_000_000.0;

    fn mk_node(id: &str, fact: &str) -> NodeInput {
        NodeInput {
            id: id.into(),
            fact: fact.into(),
            summary: String::new(),
            category: String::new(),
            tags: Vec::new(),
            temporal_kind: TemporalKind::StablePreference,
            authority: Authority::Owner,
            validity: Validity::Current,
            confidence: 0.9,
            pinned: false,
            updated_at: BASE_NOW_MS,
            last_recalled_at: None,
        }
    }

    fn mk_edge(id: &str, src: &str, dst: &str, rel: EdgeRelation, weight: f64) -> EdgeInput {
        EdgeInput {
            id: id.into(),
            source_id: src.into(),
            target_id: dst.into(),
            relation: rel,
            weight,
        }
    }

    #[test]
    fn bm25_cjk_and_english_field_boosts_rank_tags_and_exact_phrases_first() {
        let mut idx = MemoryMeshIndex::new();
        let mut n1 = mk_node("n1", "平时写文档喜欢深色主题");
        n1.tags = vec!["咖啡".into(), "冰美式".into()];
        let mut n2 = mk_node("n2", "上午开会前通常会点一杯冰美式提神");
        n2.summary = "工作习惯".into();
        let n3 = mk_node("n3", "Rust compiler flags optimize wasm32 binary size");

        idx.sync(vec![n1, n2, n3], vec![]);

        let hits = idx.search(
            "冰美式",
            QueryOptions {
                limit: 10,
                now_ms: BASE_NOW_MS,
                include_dormant: false,
                include_disputed: false,
            },
        );
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].id, "n1", "1.5x tag boost should outrank body-only match");
        assert_eq!(hits[0].hop, 0);
        assert!(hits[0].matched_terms.iter().any(|t| t == "冰美" || t == "美式"));

        let eng_hits = idx.search(
            "wasm32 rust",
            QueryOptions {
                limit: 10,
                now_ms: BASE_NOW_MS,
                include_dormant: false,
                include_disputed: false,
            },
        );
        assert_eq!(eng_hits.len(), 1);
        assert_eq!(eng_hits[0].id, "n3");
        assert!(eng_hits[0].matched_terms.contains(&"wasm32".to_string()));
        assert!(eng_hits[0].matched_terms.contains(&"rust".to_string()));
    }

    #[test]
    fn hipporag_ppr_surfaces_1hop_and_2hop_associative_memories_with_zero_direct_keywords() {
        let mut idx = MemoryMeshIndex::new();
        // Zero overlapping CJK bigrams/unigrams or cluster terms across A -> B -> C -> D.
        let a = mk_node("a", "量子计算芯片发布排期");
        let b = mk_node("b", "周四飞往深圳南山参加路演");
        let c = mk_node("c", "记得带护照和备用充电宝");
        let d = mk_node("d", "三跳之外的远亲节点不应无故混入");

        let edges = vec![
            mk_edge("e1", "a", "b", EdgeRelation::Related, 0.9),
            mk_edge("e2", "b", "c", EdgeRelation::Support, 0.9),
            mk_edge("e3", "c", "d", EdgeRelation::Related, 0.9),
        ];
        idx.sync(vec![a, b, c, d], edges);

        let hits = idx.search(
            "量子计算",
            QueryOptions {
                limit: 10,
                now_ms: BASE_NOW_MS,
                include_dormant: false,
                include_disputed: false,
            },
        );

        let by_id: HashMap<&str, &RawHit> = hits.iter().map(|h| (h.id.as_str(), h)).collect();
        let ha = by_id.get("a").expect("direct hit a");
        let hb = by_id.get("b").expect("1-hop associative hit b");
        let hc = by_id.get("c").expect("2-hop associative hit c");
        assert!(by_id.get("d").is_none(), "3-hop node should stay outside hop 0..=2");

        assert_eq!(ha.hop, 0);
        assert!(ha.lexical_score > 0.99);

        assert_eq!(hb.hop, 1);
        assert_eq!(hb.lexical_score, 0.0);
        assert!(hb.graph_score > 0.0);
        assert_eq!(hb.via_node_ids, vec!["a"]);
        assert_eq!(hb.via_edge_ids, vec!["e1"]);

        assert_eq!(hc.hop, 2);
        assert_eq!(hc.lexical_score, 0.0);
        assert!(hc.graph_score > 0.0);
        assert_eq!(hc.via_node_ids, vec!["a", "b"]);
        assert_eq!(hc.via_edge_ids, vec!["e1", "e2"]);

        assert!(ha.score > hb.score && hb.score > hc.score);
    }

    #[test]
    fn ebbinghaus_decay_link_mass_tiers_and_clock_skew_safety() {
        let mut idx = MemoryMeshIndex::new();
        let mut fresh_state = mk_node("fresh", "刚喝完热茶");
        fresh_state.temporal_kind = TemporalKind::CurrentState; // 6h half-life

        let mut old_state = mk_node("old", "两天前头疼");
        old_state.temporal_kind = TemporalKind::CurrentState;
        old_state.updated_at = BASE_NOW_MS - 48.0 * 3_600.0 * 1000.0; // 8 half-lives -> ~0.0039

        let mut pinned_old = mk_node("pinned", "花生严重过敏");
        pinned_old.temporal_kind = TemporalKind::CurrentState;
        pinned_old.updated_at = BASE_NOW_MS - 365.0 * 86_400.0 * 1000.0; // -1y
        pinned_old.pinned = true;

        let mut future_skew = mk_node("future", "时钟回拨一年的记录");
        future_skew.updated_at = BASE_NOW_MS + 365.0 * 86_400.0 * 1000.0; // +1y ahead of now_ms

        idx.sync(vec![fresh_state, old_state, pinned_old, future_skew], vec![]);

        let states: HashMap<String, AttentionState> = idx
            .compute_attention(BASE_NOW_MS)
            .into_iter()
            .map(|s| (s.id.clone(), s))
            .collect();

        assert_eq!(states["fresh"].tier, Tier::Hot);
        assert!((states["fresh"].attention - 0.70).abs() < 1e-9);
        assert_eq!(states["old"].tier, Tier::Dormant);
        assert!(states["old"].attention < TIER_COLD_MIN);
        assert_eq!(states["pinned"].tier, Tier::Hot, "pinned memories stay hot even after 1y");
        assert!(
            states["future"].attention.is_finite() && (states["future"].attention - 0.70).abs() < 1e-9,
            "future timestamp / -1y clock skew must clamp age_sec=0 cleanly"
        );
    }

    #[test]
    fn cycles_self_loops_disputed_and_malformed_binary_inputs_never_panic() {
        let mut idx = MemoryMeshIndex::new();
        let mut disputed = mk_node("d", "推断的旧作息习惯");
        disputed.validity = Validity::Disputed;
        disputed.authority = Authority::Inferred;
        let a = mk_node("a", "周末早起爬山");
        let b = mk_node("b", "喜欢户外徒步路线");

        let edges = vec![
            mk_edge("self", "a", "a", EdgeRelation::Related, 1.0),
            mk_edge("ghost", "a", "missing", EdgeRelation::Related, 1.0),
            mk_edge("nan_w", "a", "b", EdgeRelation::Related, f64::NAN),
            mk_edge("cyc1", "a", "b", EdgeRelation::Support, 0.8),
            mk_edge("cyc2", "b", "a", EdgeRelation::Related, 0.6),
            mk_edge("cyc3", "b", "d", EdgeRelation::Contradict, 0.7),
        ];
        idx.sync(vec![a, b, disputed], edges);

        let hits_default = idx.search(
            "爬山",
            QueryOptions {
                limit: 10,
                now_ms: f64::NAN,
                include_dormant: true,
                include_disputed: false,
            },
        );
        assert!(hits_default.iter().all(|h| h.id != "d" && h.score.is_finite()));

        let hits_with_disputed = idx.search(
            "爬山",
            QueryOptions {
                limit: 10,
                now_ms: BASE_NOW_MS,
                include_dormant: true,
                include_disputed: true,
            },
        );
        assert!(hits_with_disputed.iter().any(|h| h.id == "d" && h.hop == 2));

        // Fuzz ABI decoders with truncated / garbage bytes: must return Err/0 without panicking.
        assert!(decode_sync_payload(&[]).is_err());
        assert!(decode_sync_payload(&[0xff, 0xff, 0xff, 0xff]).is_err());
        assert!(decode_search_payload(&[1, 0, 0]).is_err());
        assert!(decode_suggest_payload(&[0, 1, 2, 3, 4]).is_err());
        assert_eq!(sync_graph(std::ptr::null(), 16), -1);
        assert_eq!(search_graph(std::ptr::null(), 16), 0);
        assert_eq!(suggest_links(std::ptr::null(), 16), 0);
    }

    #[test]
    fn auto_link_discovery_ranks_high_idf_shared_topics_and_skips_self_and_historical() {
        let mut idx = MemoryMeshIndex::new();
        let n1 = mk_node("n1", "每周三晚上七点去奥森公园夜跑五公里");
        let n2 = mk_node("n2", "最近在准备十月北京半程马拉松夜跑训练");
        let mut hist = mk_node("hist", "三年前也在奥森夜跑");
        hist.validity = Validity::Historical;
        let unrelated = mk_node("u", "Rust WASM 编译器优化笔记");

        idx.sync(vec![n1.clone(), n2, hist, unrelated], vec![]);

        let candidate = mk_node("new", "想买一双适合奥森夜跑和半程马拉松的碳板跑鞋");
        let links = idx.suggest_auto_links(&candidate, 4);
        assert!(!links.is_empty());
        assert!(links.iter().any(|l| l.target_id == "n1"));
        assert!(links.iter().any(|l| l.target_id == "n2"));
        assert!(links.iter().all(|l| l.target_id != "hist" && l.target_id != "u"));
        for l in &links {
            assert!((AUTO_LINK_WEIGHT_MIN..=AUTO_LINK_WEIGHT_MAX).contains(&l.weight));
            assert!(!l.shared_terms.is_empty());
        }
    }

    #[test]
    fn scale_2000_nodes_12000_edges_sync_and_search_stay_fast_and_finite() {
        let mut nodes = Vec::with_capacity(2_000);
        let mut edges = Vec::with_capacity(12_000);
        let topics = [
            "深度学习推理优化",
            "北京周末徒步登山",
            "家庭装修智能家居",
            "飞书日程提醒整理",
            "咖啡豆手冲风味",
            "Rust内存能耗调优",
            "吉他编曲和弦练习",
            "健身减脂饮食记录",
        ];
        for i in 0..2_000usize {
            let mut n = mk_node(
                &format!("m{i}"),
                &format!("记录编号{i} 关于{}的详细经验总结与项目里程碑{}", topics[i % topics.len()], i % 37),
            );
            n.tags = vec![format!("topic{}", i % 16)];
            n.updated_at = BASE_NOW_MS - ((i % 90) as f64) * 86_400_000.0;
            nodes.push(n);
        }
        for i in 0..12_000usize {
            let src = i % 2_000;
            let dst = (src + 1 + (i / 2_000) * 7) % 2_000;
            edges.push(mk_edge(
                &format!("e{i}"),
                &format!("m{src}"),
                &format!("m{dst}"),
                EdgeRelation::from_u8((i % 6) as u8),
                0.4 + ((i % 5) as f64) * 0.1,
            ));
        }

        let mut idx = MemoryMeshIndex::new();
        idx.sync(nodes, edges);
        assert_eq!(idx.node_count(), 2_000);

        let hits = idx.search(
            "Rust 内存能耗 调优",
            QueryOptions {
                limit: 12,
                now_ms: BASE_NOW_MS,
                include_dormant: false,
                include_disputed: false,
            },
        );
        assert_eq!(hits.len(), 12);
        assert!(hits.iter().all(|h| h.score.is_finite() && h.score > 0.0));
    }
}
