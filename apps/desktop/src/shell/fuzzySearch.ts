import type { AgentSearchHit } from "@herdr-pocket/protocol";
/**
 * Fast, allocation-lean fzf-v2-grade fuzzy scorer, multi-token field ranker,
 * UTF-16 surrogate-safe highlight/snippet extractor, and <2ms in-memory
 * cached conversation search for the desktop Cmd+K Quick-Jump Palette.
 */

// ---------------------------------------------------------------------------
// Centralized scoring, windowing, and timing constants (zero bare magic nums)
// ---------------------------------------------------------------------------

export const FZF_SCORE_WEIGHTS = {
  /** Base score per matched character (aligned with fzf v2). */
  MATCH: 16,
  /** Penalty for starting a gap between two matched characters. */
  GAP_START: -3,
  /** Penalty for each additional skipped character in a gap. */
  GAP_EXTENSION: -1,
  /** Boundary bonus right after a path separator (`/` or `\`). */
  BOUNDARY_PATH: 9,
  /** Boundary bonus at index 0 or right after whitespace/punctuation delimiters. */
  BOUNDARY_WORD: 8,
  /** Boundary bonus on CamelCase, digit transition, or ASCII<->CJK boundary. */
  BOUNDARY_CAMEL: 7,
  /** Minimum bonus for consecutive matched characters (runs inherit higher boundary bonus). */
  CONSECUTIVE: 4,
  /** Multiplier for the boundary bonus on the first matched pattern character. */
  FIRST_CHAR_MULTIPLIER: 2,
  /** Tie-breaker bonus when original character case matches exactly. */
  EXACT_CASE: 1,
  /** Strong bonus when the entire field equals the pattern (case-insensitive). */
  EXACT_MATCH: 40,
  /** Strong bonus when the match is a contiguous prefix starting at index 0. */
  PREFIX_MATCH: 20,
  /** Bonus when all matched positions form a single contiguous substring. */
  CONTIGUOUS_SUBSTRING: 12,
  /** Maximum length tie-break penalty favoring shorter targets on equal matches. */
  SHORT_TEXT_BIAS_MAX: 6,
  /** Excess character step per 1-point short-text tie-breaker. */
  SHORT_TEXT_LENGTH_STEP: 8,
  /** Score multiplier when matching via CJK Pinyin initials fallback. */
  PINYIN_INITIAL_FACTOR: 0.82,
  /** Bonus when multiple tokens hit the same highest-weighted field. */
  MULTI_TOKEN_COHESION_BONUS: 6,
} as const;

export const FZF_LIMITS = {
  /** Maximum pattern length handled by the O(M*W) Smith-Waterman-lite DP table. */
  MAX_DP_PATTERN_LEN: 64,
  /** Maximum match window width handled by the pre-allocated DP scratch buffers. */
  MAX_DP_TEXT_LEN: 512,
  /** Maximum substring occurrences inspected in the greedy long-text fallback. */
  MAX_SUBSTRING_PROBES: 16,
  /** Lower bound sentinel for unreachable DP states (safe from 32-bit int underflow). */
  NEG_INF: -1_000_000_000,
} as const;

export const SNIPPET_CONFIG = {
  /** Default maximum UTF-16 length of an extracted conversation snippet. */
  DEFAULT_MAX_CHARS: 140,
  /** Minimum allowed snippet budget so ellipsis + match stay legible. */
  MIN_MAX_CHARS: 16,
  /** Preferred leading context characters before the first matched span. */
  LEADING_CONTEXT_CHARS: 28,
  /** Maximum characters to nudge a snippet boundary to align on whitespace. */
  WORD_SNAP_CHARS: 10,
  /** Ellipsis character inserted when clipping leading/trailing text. */
  ELLIPSIS: "…",
} as const;

export const CACHE_SEARCH_CONFIG = {
  /** Default max conversation hits returned from synchronous in-memory cache search. */
  DEFAULT_LIMIT: 20,
  /** Cap hits per session so one chatty session cannot crowd out other sessions. */
  MAX_HITS_PER_SESSION: 2,
  /** Maximum characters scanned per event for fuzzy word-level fallback. */
  MAX_EVENT_FUZZY_SCAN_CHARS: 2048,
  /** Maximum characters serialized when searching structured tool_call input. */
  MAX_TOOL_INPUT_CHARS: 1024,
  /** Maximum single word length considered for tight in-prose fuzzy matching. */
  MAX_PROSE_WORD_LEN: 80,
  /** Maximum ratio of word length to token length for tight in-prose fuzzy matching. */
  MAX_PROSE_FUZZY_EXPANSION: 4,
  /** Minimum token length eligible for non-contiguous word-level fuzzy matching in prose. */
  MIN_PROSE_FUZZY_TOKEN_LEN: 2,
  /** Relative score multipliers per conversation event kind. */
  EVENT_KIND_WEIGHT: {
    user_message: 1.25,
    assistant_message: 1.15,
    tool_call: 0.95,
    tool_result: 0.85,
    reasoning: 0.8,
    system: 0.75,
    other: 0.7,
  },
} as const;

export const PALETTE_SEARCH_TIMINGS = {
  /** Debounce delay (ms) before firing async hostd/fd/fzf/Uniflo deep search. */
  DEEP_SEARCH_DEBOUNCE_MS: 90,
  /** Minimum ASCII query length to auto-trigger deep search in `all` scope. */
  MIN_DEEP_SEARCH_ASCII_CHARS: 2,
  /** Minimum query length when the query contains CJK characters or user picked content/files scope. */
  MIN_DEEP_SEARCH_CJK_CHARS: 1,
} as const;

// ---------------------------------------------------------------------------
// Character classification & UTF-16 surrogate safety helpers
// ---------------------------------------------------------------------------

const ASCII_UPPER_START = 65; // 'A'
const ASCII_UPPER_END = 90; // 'Z'
const ASCII_LOWER_START = 97; // 'a'
const ASCII_LOWER_END = 122; // 'z'
const ASCII_DIGIT_START = 48; // '0'
const ASCII_DIGIT_END = 57; // '9'
const ASCII_CASE_DELTA = 32;

const HIGH_SURROGATE_START = 0xd800;
const HIGH_SURROGATE_END = 0xdbff;
const LOW_SURROGATE_START = 0xdc00;
const LOW_SURROGATE_END = 0xdfff;

const CJK_UNIFIED_START = 0x4e00;
const CJK_UNIFIED_END = 0x9fff;
const CJK_EXT_A_START = 0x3400;
const CJK_EXT_A_END = 0x4dbf;

const CHAR_CLASS_DELIM = 0;
const CHAR_CLASS_PATH = 1;
const CHAR_CLASS_LOWER = 2;
const CHAR_CLASS_UPPER = 3;
const CHAR_CLASS_DIGIT = 4;
const CHAR_CLASS_CJK = 5;

function isHighSurrogate(code: number): boolean {
  return code >= HIGH_SURROGATE_START && code <= HIGH_SURROGATE_END;
}

function isLowSurrogate(code: number): boolean {
  return code >= LOW_SURROGATE_START && code <= LOW_SURROGATE_END;
}

export function isCjkCharCode(code: number): boolean {
  return (
    (code >= CJK_UNIFIED_START && code <= CJK_UNIFIED_END) ||
    (code >= CJK_EXT_A_START && code <= CJK_EXT_A_END)
  );
}

export function hasCjkChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (isCjkCharCode(text.charCodeAt(i))) return true;
  }
  return false;
}

function classifyChar(code: number): number {
  if (code === 47 || code === 92) return CHAR_CLASS_PATH; // '/' or '\'
  if (code >= ASCII_LOWER_START && code <= ASCII_LOWER_END) return CHAR_CLASS_LOWER;
  if (code >= ASCII_UPPER_START && code <= ASCII_UPPER_END) return CHAR_CLASS_UPPER;
  if (code >= ASCII_DIGIT_START && code <= ASCII_DIGIT_END) return CHAR_CLASS_DIGIT;
  if (isCjkCharCode(code)) return CHAR_CLASS_CJK;
  // Common ASCII whitespace and delimiter punctuation
  if (
    code <= 32 ||
    code === 45 || // '-'
    code === 46 || // '.'
    code === 58 || // ':'
    code === 59 || // ';'
    code === 44 || // ','
    code === 95 || // '_'
    code === 40 || // '('
    code === 41 || // ')'
    code === 91 || // '['
    code === 93 || // ']'
    code === 123 || // '{'
    code === 125 || // '}'
    code === 124 || // '|'
    code === 64 || // '@'
    code === 35 || // '#'
    code === 183 || // '·'
    code === 0x3000 || // full-width space
    code === 0xff0c || // '，'
    code === 0x3002 || // '。'
    code === 0xff1a || // '：'
    code === 0x3001 // '、'
  ) {
    return CHAR_CLASS_DELIM;
  }
  return CHAR_CLASS_LOWER;
}

function boundaryBonusAt(text: string, idx: number): number {
  if (idx === 0) return FZF_SCORE_WEIGHTS.BOUNDARY_WORD;
  const prevClass = classifyChar(text.charCodeAt(idx - 1));
  if (prevClass === CHAR_CLASS_PATH) return FZF_SCORE_WEIGHTS.BOUNDARY_PATH;
  if (prevClass === CHAR_CLASS_DELIM) return FZF_SCORE_WEIGHTS.BOUNDARY_WORD;
  const currClass = classifyChar(text.charCodeAt(idx));
  if (currClass === CHAR_CLASS_UPPER && prevClass === CHAR_CLASS_LOWER) {
    return FZF_SCORE_WEIGHTS.BOUNDARY_CAMEL;
  }
  if (currClass === CHAR_CLASS_DIGIT && prevClass !== CHAR_CLASS_DIGIT) {
    return FZF_SCORE_WEIGHTS.BOUNDARY_CAMEL;
  }
  if (
    (currClass === CHAR_CLASS_CJK && prevClass !== CHAR_CLASS_CJK) ||
    (prevClass === CHAR_CLASS_CJK && currClass !== CHAR_CLASS_CJK && currClass !== CHAR_CLASS_DELIM && currClass !== CHAR_CLASS_PATH)
  ) {
    return FZF_SCORE_WEIGHTS.BOUNDARY_CAMEL;
  }
  return 0;
}

/**
 * Index-preserving lowercase conversion: guards against rare Unicode characters
 * (e.g. Turkish `İ` U+0130) whose `.toLowerCase()` expands to multiple UTF-16 units.
 */
function lowerPreserveLength(input: string): string {
  const lowered = input.toLowerCase();
  if (lowered.length === input.length) return lowered;
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code >= ASCII_UPPER_START && code <= ASCII_UPPER_END) {
      out += String.fromCharCode(code + ASCII_CASE_DELTA);
    } else {
      const ch = input[i]!;
      const lc = ch.toLowerCase();
      out += lc.length === 1 ? lc : ch;
    }
  }
  return out;
}

function isPureAsciiLetters(s: string): boolean {
  if (s.length === 0) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (!(c >= ASCII_LOWER_START && c <= ASCII_LOWER_END)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Zero-dependency cached ICU CJK Pinyin initial resolver (for e.g. jgxm -> 酒馆项目)
// ---------------------------------------------------------------------------

const PINYIN_ICU_BOUNDARIES: ReadonlyArray<readonly [string, string]> = [
  ["a", "阿"],
  ["b", "八"],
  ["c", "嚓"],
  ["d", "哒"],
  ["e", "妸"],
  ["f", "发"],
  ["g", "旮"],
  ["h", "哈"],
  ["j", "讥"],
  ["k", "咔"],
  ["l", "垃"],
  ["m", "妈"],
  ["n", "拿"],
  ["o", "喔"],
  ["p", "妑"],
  ["q", "七"],
  ["r", "呥"],
  ["s", "撒"],
  ["t", "他"],
  ["w", "屲"],
  ["x", "夕"],
  ["y", "丫"],
  ["z", "帀"],
];

let pinyinCollator: Intl.Collator | null | undefined;
const pinyinInitialCache = new Map<number, string>();
const MAX_PINYIN_CACHE_SIZE = 8192;

function getPinyinCollator(): Intl.Collator | null {
  if (pinyinCollator !== undefined) return pinyinCollator;
  try {
    const collator = new Intl.Collator("zh-Hans-CN-u-co-pinyin");
    // Verify ICU pinyin collation is genuinely active in this runtime.
    if (collator.compare("阿", "八") < 0 && collator.compare("八", "嚓") < 0 && collator.compare("夕", "丫") < 0) {
      pinyinCollator = collator;
    } else {
      pinyinCollator = null;
    }
  } catch {
    pinyinCollator = null;
  }
  return pinyinCollator;
}

function cjkPinyinInitial(code: number): string {
  const cached = pinyinInitialCache.get(code);
  if (cached !== undefined) return cached;
  const collator = getPinyinCollator();
  if (!collator) return "";
  const ch = String.fromCharCode(code);
  let ans = "";
  if (collator.compare(ch, PINYIN_ICU_BOUNDARIES[0]![1]) >= 0) {
    let lo = 0;
    let hi = PINYIN_ICU_BOUNDARIES.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (collator.compare(ch, PINYIN_ICU_BOUNDARIES[mid]![1]) >= 0) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    ans = PINYIN_ICU_BOUNDARIES[best]![0];
  }
  if (pinyinInitialCache.size >= MAX_PINYIN_CACHE_SIZE) {
    pinyinInitialCache.clear();
  }
  pinyinInitialCache.set(code, ans);
  return ans;
}

// ---------------------------------------------------------------------------
// Pre-allocated DP scratch buffers (zero per-call GC pressure in hot loops)
// ---------------------------------------------------------------------------

const dpPrevM = new Int32Array(FZF_LIMITS.MAX_DP_TEXT_LEN);
const dpCurrM = new Int32Array(FZF_LIMITS.MAX_DP_TEXT_LEN);
const dpPrevRun = new Int32Array(FZF_LIMITS.MAX_DP_TEXT_LEN);
const dpCurrRun = new Int32Array(FZF_LIMITS.MAX_DP_TEXT_LEN);
const dpPrevG = new Int32Array(FZF_LIMITS.MAX_DP_TEXT_LEN);
const dpPrevGArg = new Int16Array(FZF_LIMITS.MAX_DP_TEXT_LEN);
const dpBonuses = new Int16Array(FZF_LIMITS.MAX_DP_TEXT_LEN);
const dpBack = new Int16Array(FZF_LIMITS.MAX_DP_PATTERN_LEN * FZF_LIMITS.MAX_DP_TEXT_LEN);

// ---------------------------------------------------------------------------
// Core fzf-v2 fuzzy scorer
// ---------------------------------------------------------------------------

export interface FuzzyMatch {
  score: number;
  positions: number[];
}

function finalizeScore(rawScore: number, positions: readonly number[], patternLen: number, textLen: number): number {
  let score = rawScore;
  if (patternLen > 0 && positions.length === patternLen) {
    const start = positions[0]!;
    const end = positions[patternLen - 1]!;
    const isContiguous = end - start === patternLen - 1;
    const isPrefix = isContiguous && start === 0;
    const isExact = isPrefix && patternLen === textLen;
    if (isExact) {
      score += FZF_SCORE_WEIGHTS.EXACT_MATCH;
    } else if (isPrefix) {
      score += FZF_SCORE_WEIGHTS.PREFIX_MATCH;
    } else if (isContiguous) {
      score += FZF_SCORE_WEIGHTS.CONTIGUOUS_SUBSTRING;
    }
  }
  const lengthPenalty = Math.min(
    FZF_SCORE_WEIGHTS.SHORT_TEXT_BIAS_MAX,
    Math.floor(Math.max(0, textLen - patternLen) / FZF_SCORE_WEIGHTS.SHORT_TEXT_LENGTH_STEP),
  );
  return Math.max(1, score - lengthPenalty);
}

function scorePositionsDirect(pattern: string, text: string, positions: readonly number[]): number {
  const m = positions.length;
  let score = 0;
  let prevPos = -2;
  let runBonus = 0;
  for (let i = 0; i < m; i++) {
    const pos = positions[i]!;
    const bonus = boundaryBonusAt(text, pos);
    const caseBonus = text.charCodeAt(pos) === pattern.charCodeAt(i) ? FZF_SCORE_WEIGHTS.EXACT_CASE : 0;
    if (i === 0) {
      score += FZF_SCORE_WEIGHTS.MATCH + bonus * FZF_SCORE_WEIGHTS.FIRST_CHAR_MULTIPLIER + caseBonus;
      runBonus = bonus;
    } else if (pos === prevPos + 1) {
      const inherited = Math.max(FZF_SCORE_WEIGHTS.CONSECUTIVE, runBonus, bonus);
      score += FZF_SCORE_WEIGHTS.MATCH + inherited + caseBonus;
      runBonus = inherited;
    } else {
      const gapLen = pos - prevPos - 1;
      score += FZF_SCORE_WEIGHTS.GAP_START + (gapLen - 1) * FZF_SCORE_WEIGHTS.GAP_EXTENSION;
      score += FZF_SCORE_WEIGHTS.MATCH + bonus + caseBonus;
      runBonus = bonus;
    }
    prevPos = pos;
  }
  return finalizeScore(score, positions, pattern.length, text.length);
}

/** O(N) fallback when pattern or window exceeds the pre-allocated DP matrix bounds. */
function fzfScoreGreedyFallback(
  pattern: string,
  pLower: string,
  text: string,
  tLower: string,
  firstIdx: number,
): FuzzyMatch {
  const m = pLower.length;
  const n = tLower.length;

  // Prefer contiguous substring occurrences at the strongest boundary if present.
  let bestSubPos = -1;
  let bestSubScore: number = FZF_LIMITS.NEG_INF;
  let probe = tLower.indexOf(pLower, firstIdx);
  let probes = 0;
  while (probe !== -1 && probes < FZF_LIMITS.MAX_SUBSTRING_PROBES) {
    const positions = new Array<number>(m);
    for (let i = 0; i < m; i++) positions[i] = probe + i;
    const sc = scorePositionsDirect(pattern, text, positions);
    if (sc > bestSubScore) {
      bestSubScore = sc;
      bestSubPos = probe;
    }
    probe = tLower.indexOf(pLower, probe + 1);
    probes++;
  }
  if (bestSubPos !== -1) {
    const positions = new Array<number>(m);
    for (let i = 0; i < m; i++) positions[i] = bestSubPos + i;
    return { score: bestSubScore, positions };
  }

  // Forward scan to find first full match end, then tighten backward (fzf v1).
  let pi = 0;
  let matchEnd = firstIdx;
  for (let ti = firstIdx; ti < n; ti++) {
    if (tLower.charCodeAt(ti) === pLower.charCodeAt(pi)) {
      pi++;
      if (pi === m) {
        matchEnd = ti;
        break;
      }
    }
  }
  const positions = new Array<number>(m);
  let bi = m - 1;
  for (let ti = matchEnd; ti >= firstIdx && bi >= 0; ti--) {
    if (tLower.charCodeAt(ti) === pLower.charCodeAt(bi)) {
      positions[bi] = ti;
      bi--;
    }
  }
  return { score: scorePositionsDirect(pattern, text, positions), positions };
}

/** Secondary pass: matches ASCII initial patterns (e.g. `jgxm` -> `酒馆项目`, `jgp` -> `酒馆Project`). */
function fzfScorePinyinInitials(pLower: string, text: string, tLower: string): FuzzyMatch | null {
  if (!isPureAsciiLetters(pLower)) return null;
  const initials: string[] = [];
  const origIdx: number[] = [];
  const isCjkFlag: boolean[] = [];

  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isCjkCharCode(code)) {
      const py = cjkPinyinInitial(code);
      if (py) {
        initials.push(py);
        origIdx.push(i);
        isCjkFlag.push(true);
      }
    } else if (boundaryBonusAt(text, i) >= FZF_SCORE_WEIGHTS.BOUNDARY_CAMEL) {
      const lc = tLower.charCodeAt(i);
      if (lc >= ASCII_LOWER_START && lc <= ASCII_LOWER_END) {
        initials.push(tLower[i]!);
        origIdx.push(i);
        isCjkFlag.push(false);
      }
    }
  }

  if (initials.length < pLower.length) return null;
  const initialStr = initials.join("");
  const inner = fzfScoreDirect(pLower, pLower, initialStr, initialStr);
  if (!inner) return null;

  let matchedCjk = 0;
  const positions = new Array<number>(inner.positions.length);
  for (let i = 0; i < inner.positions.length; i++) {
    const slot = inner.positions[i]!;
    if (isCjkFlag[slot]) matchedCjk++;
    positions[i] = origIdx[slot]!;
  }
  if (matchedCjk === 0) return null;

  return {
    score: Math.max(1, Math.round(inner.score * FZF_SCORE_WEIGHTS.PINYIN_INITIAL_FACTOR)),
    positions,
  };
}

function fzfScoreDirect(pattern: string, pLower: string, text: string, tLower: string): FuzzyMatch | null {
  const m = pLower.length;
  const n = tLower.length;
  if (m === 0) return { score: 0, positions: [] };
  if (m > n) return null;

  // Step 1: O(N) subsequence existence pre-check (zero heap allocations on miss).
  let pi = 0;
  let firstIdx = -1;
  let targetCode = pLower.charCodeAt(0);
  for (let ti = 0; ti < n; ti++) {
    if (tLower.charCodeAt(ti) === targetCode) {
      if (firstIdx === -1) firstIdx = ti;
      pi++;
      if (pi === m) break;
      targetCode = pLower.charCodeAt(pi);
    }
  }
  if (pi < m) return null;

  // Step 2: Single-character fast path (pick highest boundary match, earliest on tie).
  if (m === 1) {
    const pc = pLower.charCodeAt(0);
    const origPc = pattern.charCodeAt(0);
    let bestIdx = firstIdx;
    let bestScore: number = FZF_LIMITS.NEG_INF;
    for (let ti = firstIdx; ti < n; ti++) {
      if (tLower.charCodeAt(ti) !== pc) continue;
      const bonus = boundaryBonusAt(text, ti);
      const caseBonus = text.charCodeAt(ti) === origPc ? FZF_SCORE_WEIGHTS.EXACT_CASE : 0;
      const raw = FZF_SCORE_WEIGHTS.MATCH + bonus * FZF_SCORE_WEIGHTS.FIRST_CHAR_MULTIPLIER + caseBonus;
      const sc = finalizeScore(raw, [ti], 1, n);
      if (sc > bestScore) {
        bestScore = sc;
        bestIdx = ti;
      }
    }
    return { score: bestScore, positions: [bestIdx] };
  }

  // Step 3: Tighten rightmost match bound to shrink DP width W.
  let lastEnd = n - 1;
  const lastPatCode = pLower.charCodeAt(m - 1);
  while (lastEnd >= firstIdx && tLower.charCodeAt(lastEnd) !== lastPatCode) {
    lastEnd--;
  }
  const width = lastEnd - firstIdx + 1;

  if (m > FZF_LIMITS.MAX_DP_PATTERN_LEN || width > FZF_LIMITS.MAX_DP_TEXT_LEN) {
    return fzfScoreGreedyFallback(pattern, pLower, text, tLower, firstIdx);
  }

  // Step 4: Precompute character boundary bonuses for window [firstIdx .. lastEnd].
  for (let j = 0; j < width; j++) {
    dpBonuses[j] = boundaryBonusAt(text, firstIdx + j);
  }

  const NEG_INF = FZF_LIMITS.NEG_INF;
  const MATCH = FZF_SCORE_WEIGHTS.MATCH;
  const GAP_START = FZF_SCORE_WEIGHTS.GAP_START;
  const GAP_EXT = FZF_SCORE_WEIGHTS.GAP_EXTENSION;
  const CONSEC = FZF_SCORE_WEIGHTS.CONSECUTIVE;
  const FIRST_MULT = FZF_SCORE_WEIGHTS.FIRST_CHAR_MULTIPLIER;
  const EXACT_CASE = FZF_SCORE_WEIGHTS.EXACT_CASE;

  // Row 0: match pattern[0]
  const p0Lower = pLower.charCodeAt(0);
  const p0Orig = pattern.charCodeAt(0);
  for (let j = 0; j < width; j++) {
    const ti = firstIdx + j;
    if (tLower.charCodeAt(ti) === p0Lower) {
      const b = dpBonuses[j]!;
      const cb = text.charCodeAt(ti) === p0Orig ? EXACT_CASE : 0;
      dpPrevM[j] = MATCH + b * FIRST_MULT + cb;
      dpPrevRun[j] = b;
      dpBack[j] = -1;
    } else {
      dpPrevM[j] = NEG_INF;
      dpPrevRun[j] = 0;
      dpBack[j] = -1;
    }
  }

  // Rows 1 .. m - 1: Gotoh affine-gap + fzf consecutive-run inheritance
  for (let i = 1; i < m; i++) {
    // Build G[i-1][j] = max_{k < j} (M[i-1][k] + GAP_START + (j - 1 - k) * GAP_EXT)
    dpPrevG[0] = NEG_INF;
    dpPrevGArg[0] = -1;
    for (let j = 1; j < width; j++) {
      const fromMatch = dpPrevM[j - 1]! > NEG_INF ? dpPrevM[j - 1]! + GAP_START : NEG_INF;
      const fromExtend = dpPrevG[j - 1]! > NEG_INF ? dpPrevG[j - 1]! + GAP_EXT : NEG_INF;
      if (fromMatch >= fromExtend) {
        dpPrevG[j] = fromMatch;
        dpPrevGArg[j] = fromMatch > NEG_INF ? j - 1 : -1;
      } else {
        dpPrevG[j] = fromExtend;
        dpPrevGArg[j] = dpPrevGArg[j - 1]!;
      }
    }

    const piLower = pLower.charCodeAt(i);
    const piOrig = pattern.charCodeAt(i);
    const rowOffset = i * width;

    for (let j = 0; j < i; j++) {
      dpCurrM[j] = NEG_INF;
      dpCurrRun[j] = 0;
      dpBack[rowOffset + j] = -1;
    }

    for (let j = i; j < width; j++) {
      const ti = firstIdx + j;
      if (tLower.charCodeAt(ti) !== piLower) {
        dpCurrM[j] = NEG_INF;
        dpCurrRun[j] = 0;
        dpBack[rowOffset + j] = -1;
        continue;
      }

      const b = dpBonuses[j]!;
      const cb = text.charCodeAt(ti) === piOrig ? EXACT_CASE : 0;

      // Option 1: consecutive match from (i - 1, j - 1)
      let diagScore = NEG_INF;
      let diagRun = 0;
      if (dpPrevM[j - 1]! > NEG_INF) {
        const inherited = Math.max(CONSEC, dpPrevRun[j - 1]!, b);
        diagScore = dpPrevM[j - 1]! + MATCH + inherited + cb;
        diagRun = inherited;
      }

      // Option 2: match after a gap ending at j - 1
      let gapScore = NEG_INF;
      let gapBack = -1;
      if (j >= 2 && dpPrevG[j - 1]! > NEG_INF) {
        gapScore = dpPrevG[j - 1]! + MATCH + b + cb;
        gapBack = dpPrevGArg[j - 1]!;
      }

      if (diagScore >= gapScore && diagScore > NEG_INF) {
        dpCurrM[j] = diagScore;
        dpCurrRun[j] = diagRun;
        dpBack[rowOffset + j] = j - 1;
      } else if (gapScore > NEG_INF) {
        dpCurrM[j] = gapScore;
        dpCurrRun[j] = b;
        dpBack[rowOffset + j] = gapBack;
      } else {
        dpCurrM[j] = NEG_INF;
        dpCurrRun[j] = 0;
        dpBack[rowOffset + j] = -1;
      }
    }

    // Swap current row into previous row
    for (let j = 0; j < width; j++) {
      dpPrevM[j] = dpCurrM[j]!;
      dpPrevRun[j] = dpCurrRun[j]!;
    }
  }

  // Pick optimal ending column (earliest wins ties)
  let bestJ = -1;
  let bestRaw: number = NEG_INF;
  for (let j = m - 1; j < width; j++) {
    const s = dpPrevM[j]!;
    if (s > bestRaw) {
      bestRaw = s;
      bestJ = j;
    }
  }
  if (bestJ === -1) return null;

  // Backtrack positions
  const positions = new Array<number>(m);
  let col = bestJ;
  for (let i = m - 1; i >= 0; i--) {
    positions[i] = firstIdx + col;
    col = dpBack[i * width + col]!;
  }

  return {
    score: finalizeScore(bestRaw, positions, m, n),
    positions,
  };
}

/**
 * fzf-v2-grade fuzzy matcher returning `{ score, positions }` or `null`.
 * Supports exact/prefix/contiguous bonuses, CamelCase and path-delimiter
 * boundaries, CJK literal matching, and CJK Pinyin-initial fallback.
 */
export function fzfScore(pattern: string, text: string): FuzzyMatch | null {
  if (!pattern) return { score: 0, positions: [] };
  if (!text || pattern.length > text.length) return null;

  const pLower = lowerPreserveLength(pattern);
  const tLower = lowerPreserveLength(text);

  const direct = fzfScoreDirect(pattern, pLower, text, tLower);
  if (direct) return direct;

  if (hasCjkChars(text)) {
    return fzfScorePinyinInitials(pLower, text, tLower);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Multi-token weighted field scorer + inline filters (`path:`, `chat:`, `agent:`, `host:`)
// ---------------------------------------------------------------------------

export type PaletteQueryFilter = "path" | "chat" | "agent" | "host";

export interface ParsedQueryToken {
  raw: string;
  filter: PaletteQueryFilter | null;
  pattern: string;
}

export interface FuzzyField {
  text: string;
  weight: number;
  /** Optional semantic tag used to scope `path:`, `chat:`, `agent:`, `host:` inline filters. */
  tag?: PaletteQueryFilter | "title" | "meta";
}

export interface MultiTokenFuzzyMatch {
  score: number;
  bestFieldIdx: number;
  positionsByField: Map<number, number[]>;
}

const INLINE_FILTER_RE = /^(path|chat|agent|host):(.*)$/i;

export function parsePaletteQuery(query: string): ParsedQueryToken[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const rawTokens = trimmed.split(/\s+/);
  const out: ParsedQueryToken[] = [];
  for (const raw of rawTokens) {
    if (!raw) continue;
    const m = INLINE_FILTER_RE.exec(raw);
    if (m) {
      const filter = m[1]!.toLowerCase() as PaletteQueryFilter;
      const pattern = m[2]!;
      out.push({ raw, filter, pattern });
    } else {
      out.push({ raw, filter: null, pattern: raw });
    }
  }
  return out;
}

/** Strips inline filter prefixes (`path:`, `chat:`, `agent:`, `host:`) into plain searchable words. */
export function stripQueryFilterPrefixes(query: string): string[] {
  return parsePaletteQuery(query)
    .map((t) => t.pattern)
    .filter((p) => p.length > 0);
}

function mergeSortedUniquePositions(existing: number[] | undefined, incoming: readonly number[]): number[] {
  if (!existing || existing.length === 0) return incoming.slice();
  if (incoming.length === 0) return existing;
  const set = new Set<number>(existing);
  for (let i = 0; i < incoming.length; i++) set.add(incoming[i]!);
  return [...set].sort((a, b) => a - b);
}

/**
 * Multi-token AND fuzzy scorer across weighted fields.
 * Supports plain multi-word queries (`本机 ime`, `codex panic`) and inline
 * filters (`path:shell`, `host:buildbox`, `agent:codex`, `chat:panic`).
 */
export function fzfScoreMultiToken(
  query: string | readonly ParsedQueryToken[],
  fields: ReadonlyArray<FuzzyField>,
): MultiTokenFuzzyMatch | null {
  const tokens = typeof query === "string" ? parsePaletteQuery(query) : query;
  if (tokens.length === 0) {
    return { score: 0, bestFieldIdx: 0, positionsByField: new Map() };
  }
  const fieldCount = fields.length;
  if (fieldCount === 0) return null;

  let anyFieldHasTag = false;
  for (let i = 0; i < fieldCount; i++) {
    if (fields[i]!.tag !== undefined) {
      anyFieldHasTag = true;
      break;
    }
  }

  // Fast allocation-lean path for single-token queries (most common while typing!)
  if (tokens.length === 1) {
    const tok = tokens[0]!;
    if (tok.pattern.length === 0) {
      if (tok.filter && anyFieldHasTag) {
        const hasTag = fields.some((f) => f.tag === tok.filter && f.text.length > 0);
        if (!hasTag) return null;
      }
      return { score: 0, bestFieldIdx: 0, positionsByField: new Map() };
    }

    let bestWeighted = -1;
    let bestIdx = -1;
    let positionsByField: Map<number, number[]> | null = null;

    for (let fi = 0; fi < fieldCount; fi++) {
      const field = fields[fi]!;
      if (!field.text) continue;
      if (tok.filter && anyFieldHasTag && field.tag !== tok.filter) continue;

      const match = fzfScore(tok.pattern, field.text);
      if (!match) continue;

      const weighted = match.score * field.weight;
      if (weighted > bestWeighted) {
        bestWeighted = weighted;
        bestIdx = fi;
      }
      if (match.positions.length > 0) {
        if (!positionsByField) positionsByField = new Map();
        positionsByField.set(fi, match.positions);
      }
    }

    if (bestIdx === -1) return null;
    return {
      score: Math.round(bestWeighted * 100) / 100,
      bestFieldIdx: bestIdx,
      positionsByField: positionsByField ?? new Map(),
    };
  }

  let totalScore = 0;
  let fieldTotals: Float64Array | null = null;
  let fieldHits: Uint16Array | null = null;
  let positionsByField: Map<number, number[]> | null = null;

  for (let ti = 0; ti < tokens.length; ti++) {
    const tok = tokens[ti]!;
    // Empty filter value like bare `path:` acts as a hint while typing; verify a matching field exists if tagged.
    if (tok.pattern.length === 0) {
      if (tok.filter && anyFieldHasTag) {
        const hasTag = fields.some((f) => f.tag === tok.filter && f.text.length > 0);
        if (!hasTag) return null;
      }
      continue;
    }

    let bestWeighted = -1;
    let bestIdx = -1;

    for (let fi = 0; fi < fieldCount; fi++) {
      const field = fields[fi]!;
      if (!field.text) continue;
      if (tok.filter && anyFieldHasTag && field.tag !== tok.filter) continue;

      const match = fzfScore(tok.pattern, field.text);
      if (!match) continue;

      const weighted = match.score * field.weight;
      if (weighted > bestWeighted) {
        bestWeighted = weighted;
        bestIdx = fi;
      }
      if (match.positions.length > 0) {
        if (!positionsByField) positionsByField = new Map();
        positionsByField.set(fi, mergeSortedUniquePositions(positionsByField.get(fi), match.positions));
      }
    }

    if (bestIdx === -1) return null;

    if (!fieldTotals) {
      fieldTotals = new Float64Array(fieldCount);
      fieldHits = new Uint16Array(fieldCount);
    }
    totalScore += bestWeighted;
    fieldTotals[bestIdx] = fieldTotals[bestIdx]! + bestWeighted;
    fieldHits![bestIdx] = fieldHits![bestIdx]! + 1;
  }

  let bestFieldIdx = 0;
  let bestFieldScore = -1;
  if (fieldTotals && fieldHits) {
    for (let fi = 0; fi < fieldCount; fi++) {
      if (fieldHits[fi]! > 1) {
        totalScore += (fieldHits[fi]! - 1) * FZF_SCORE_WEIGHTS.MULTI_TOKEN_COHESION_BONUS;
      }
      if (fieldTotals[fi]! > bestFieldScore) {
        bestFieldScore = fieldTotals[fi]!;
        bestFieldIdx = fi;
      }
    }
  }

  return {
    score: Math.round(totalScore * 100) / 100,
    bestFieldIdx,
    positionsByField: positionsByField ?? new Map(),
  };
}

// ---------------------------------------------------------------------------
// Surrogate-safe highlight segment splitter
// ---------------------------------------------------------------------------

export interface HighlightSegment {
  text: string;
  match: boolean;
}

/**
 * Splits `text` into alternating plain / highlighted runs based on `positions`.
 * Strictly bounds-safe and UTF-16 surrogate-pair safe: never splits a surrogate
 * pair across a `<mark>` boundary and guarantees concatenation equals `text`.
 */
export function splitHighlightSegments(text: string, positions: readonly number[] | undefined): HighlightSegment[] {
  if (!text) return [];
  if (!positions || positions.length === 0) return [{ text, match: false }];

  const len = text.length;
  const flags = new Uint8Array(len);
  let hasAny = false;

  for (let i = 0; i < positions.length; i++) {
    const idx = positions[i]!;
    if (!Number.isInteger(idx) || idx < 0 || idx >= len) continue;
    flags[idx] = 1;
    hasAny = true;
    const code = text.charCodeAt(idx);
    if (isHighSurrogate(code) && idx + 1 < len && isLowSurrogate(text.charCodeAt(idx + 1))) {
      flags[idx + 1] = 1;
    } else if (isLowSurrogate(code) && idx - 1 >= 0 && isHighSurrogate(text.charCodeAt(idx - 1))) {
      flags[idx - 1] = 1;
    }
  }

  if (!hasAny) return [{ text, match: false }];

  const segments: HighlightSegment[] = [];
  let segStart = 0;
  let currMatch = flags[0] === 1;
  for (let i = 1; i < len; i++) {
    const isMatch = flags[i] === 1;
    if (isMatch !== currMatch) {
      segments.push({ text: text.slice(segStart, i), match: currMatch });
      segStart = i;
      currMatch = isMatch;
    }
  }
  segments.push({ text: text.slice(segStart), match: currMatch });
  return segments;
}

// ---------------------------------------------------------------------------
// Compact highlighted conversation snippet extraction (surrogate-safe)
// ---------------------------------------------------------------------------

export interface MatchedSnippet {
  snippet: string;
  positions: number[];
  snippetOrigin?: number;
}

function snapStartSafe(text: string, index: number): number {
  let pos = Math.max(0, Math.min(index, text.length));
  if (pos > 0 && pos < text.length && isLowSurrogate(text.charCodeAt(pos)) && isHighSurrogate(text.charCodeAt(pos - 1))) {
    pos -= 1;
  }
  return pos;
}

function snapEndSafe(text: string, index: number): number {
  let pos = Math.max(0, Math.min(index, text.length));
  if (pos > 0 && pos < text.length && isHighSurrogate(text.charCodeAt(pos - 1)) && isLowSurrogate(text.charCodeAt(pos))) {
    pos -= 1;
  }
  return pos;
}

/**
 * Tight match for a single token inside prose/conversation text:
 * 1. Case-insensitive contiguous substring match (picking occurrence nearest `nearIdx` when given).
 * 2. Tight word-level fuzzy match (so `tmi` matches `TerminalIme.ts`, without scattered prose false positives).
 */
function matchTokenInProse(
  token: string,
  text: string,
  tLower: string,
  nearIdx = -1,
  skipSubstringCheck = false,
): { start: number; end: number; positions: number[]; score: number } | null {
  const pLower = lowerPreserveLength(token);
  const pLen = pLower.length;
  if (pLen === 0) return null;

  // 1. Contiguous substring fast path (V8 SIMD indexOf)
  if (!skipSubstringCheck) {
    let bestIdx = -1;
    let bestDist = Infinity;
    let idx = tLower.indexOf(pLower);
    let probes = 0;
    while (idx !== -1 && probes < FZF_LIMITS.MAX_SUBSTRING_PROBES) {
      if (nearIdx < 0) {
        bestIdx = idx;
        break;
      }
      const dist = Math.abs(idx - nearIdx);
      if (dist < bestDist) {
        bestDist = dist;
        bestIdx = idx;
      }
      idx = tLower.indexOf(pLower, idx + 1);
      probes++;
    }
    if (bestIdx !== -1) {
      const positions = new Array<number>(pLen);
      for (let i = 0; i < pLen; i++) positions[i] = bestIdx + i;
      const score = scorePositionsDirect(token, text, positions);
      return { start: bestIdx, end: bestIdx + pLen, positions, score };
    }
  }

  // 2. Tight single-word fuzzy match (prevents matching e.g. `panic` across 5 unrelated sentences)
  if (pLen < CACHE_SEARCH_CONFIG.MIN_PROSE_FUZZY_TOKEN_LEN) return null;
  const scanLimit = Math.min(text.length, CACHE_SEARCH_CONFIG.MAX_EVENT_FUZZY_SCAN_CHARS);
  const maxWordLen = Math.min(CACHE_SEARCH_CONFIG.MAX_PROSE_WORD_LEN, pLen * CACHE_SEARCH_CONFIG.MAX_PROSE_FUZZY_EXPANSION);
  const firstPatCode = pLower.charCodeAt(0);
  const pureAsciiPat = isPureAsciiLetters(pLower);

  // Fast SIMD pre-rejection: if neither the first pattern char nor any CJK char exists in the scan window, skip word walk.
  if (tLower.indexOf(pLower[0]!) === -1) {
    if (!pureAsciiPat) return null;
    let anyCjk = false;
    for (let i = 0; i < scanLimit; i++) {
      const c = text.charCodeAt(i);
      if (c >= CJK_EXT_A_START && isCjkCharCode(c)) {
        anyCjk = true;
        break;
      }
    }
    if (!anyCjk) return null;
  }

  let bestWordMatch: { start: number; end: number; positions: number[]; score: number } | null = null;
  let cursor = 0;
  while (cursor < scanLimit) {
    while (cursor < scanLimit && text.charCodeAt(cursor) <= 32) cursor++;
    const wordStart = cursor;
    let wordHasCjk = false;
    while (cursor < scanLimit) {
      const c = text.charCodeAt(cursor);
      if (c <= 32) break;
      if (c >= CJK_EXT_A_START && isCjkCharCode(c)) wordHasCjk = true;
      cursor++;
    }
    const wordLen = cursor - wordStart;
    if (wordLen < pLen || wordLen > maxWordLen) continue;

    // Zero-allocation subsequence precheck before slicing the word string.
    let pi = 0;
    let targetCode = firstPatCode;
    for (let wi = wordStart; wi < cursor; wi++) {
      if (tLower.charCodeAt(wi) === targetCode) {
        pi++;
        if (pi === pLen) break;
        targetCode = pLower.charCodeAt(pi);
      }
    }
    if (pi < pLen && !(pureAsciiPat && wordHasCjk)) continue;

    const word = text.slice(wordStart, cursor);
    const fm = fzfScore(token, word);
    if (!fm) continue;
    if (!bestWordMatch || fm.score > bestWordMatch.score) {
      const shifted = fm.positions.map((p) => wordStart + p);
      bestWordMatch = {
        start: shifted[0]!,
        end: shifted[shifted.length - 1]! + 1,
        positions: shifted,
        score: fm.score,
      };
    }
  }
  return bestWordMatch;
}

/**
 * Extracts a compact, UTF-16 surrogate-safe snippet centered around the query match,
 * with highlight `positions` mapped into the returned `snippet` string.
 */
export function extractMatchedSnippet(
  text: string,
  query: string,
  maxChars = SNIPPET_CONFIG.DEFAULT_MAX_CHARS,
): MatchedSnippet | null {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;

  const tokens = stripQueryFilterPrefixes(query);
  if (tokens.length === 0) return null;

  const budget = Math.max(SNIPPET_CONFIG.MIN_MAX_CHARS, Math.floor(maxChars));
  const tLower = lowerPreserveLength(cleaned);

  const tokenMatches: Array<{ start: number; end: number; positions: number[]; score: number }> = [];
  let anchorIdx = -1;
  for (let i = 0; i < tokens.length; i++) {
    const m = matchTokenInProse(tokens[i]!, cleaned, tLower, anchorIdx);
    if (!m) return null;
    if (anchorIdx < 0) anchorIdx = m.start;
    tokenMatches.push(m);
  }

  // Primary focus is the first matched token, expanding to cover other matched tokens if they fit cleanly.
  let focusStart = tokenMatches[0]!.start;
  let focusEnd = tokenMatches[0]!.end;
  for (let i = 1; i < tokenMatches.length; i++) {
    const candStart = Math.min(focusStart, tokenMatches[i]!.start);
    const candEnd = Math.max(focusEnd, tokenMatches[i]!.end);
    if (candEnd - candStart <= budget - 2) {
      focusStart = candStart;
      focusEnd = candEnd;
    }
  }

  let winStart = 0;
  let winEnd = cleaned.length;

  if (cleaned.length > budget) {
    const focusLen = focusEnd - focusStart;
    const lead = Math.min(SNIPPET_CONFIG.LEADING_CONTEXT_CHARS, Math.max(0, Math.floor((budget - focusLen) / 3)));
    const provisionalStart = Math.max(0, focusStart - lead);
    const hasLeadingEllipsis = provisionalStart > 0;
    const reserveLead = hasLeadingEllipsis ? SNIPPET_CONFIG.ELLIPSIS.length : 0;
    const provisionalEnd = Math.min(cleaned.length, provisionalStart + budget - reserveLead);
    const hasTrailingEllipsis = provisionalEnd < cleaned.length;
    const reserveTrail = hasTrailingEllipsis ? SNIPPET_CONFIG.ELLIPSIS.length : 0;
    const bodyBudget = Math.max(1, budget - reserveLead - reserveTrail);

    winStart = provisionalStart;
    winEnd = Math.min(cleaned.length, winStart + bodyBudget);
    if (winEnd - winStart < bodyBudget && winEnd === cleaned.length) {
      winStart = Math.max(0, winEnd - bodyBudget);
    }

    // Gently nudge boundaries to whitespace without clipping any highlighted focus character.
    if (winStart > 0) {
      const searchEnd = Math.min(focusStart, winStart + SNIPPET_CONFIG.WORD_SNAP_CHARS);
      const spaceIdx = cleaned.indexOf(" ", winStart);
      if (spaceIdx !== -1 && spaceIdx < searchEnd) {
        winStart = spaceIdx + 1;
      }
    }
    if (winEnd < cleaned.length) {
      const minEnd = Math.max(focusEnd, winEnd - SNIPPET_CONFIG.WORD_SNAP_CHARS);
      const spaceIdx = cleaned.lastIndexOf(" ", winEnd);
      if (spaceIdx > minEnd) {
        winEnd = spaceIdx;
      }
    }

    winStart = snapStartSafe(cleaned, winStart);
    winEnd = snapEndSafe(cleaned, Math.min(winEnd, cleaned.length, winStart + bodyBudget));
    if (winEnd < winStart) winEnd = winStart;
  }

  const prefix = winStart > 0 ? SNIPPET_CONFIG.ELLIPSIS : "";
  const suffix = winEnd < cleaned.length ? SNIPPET_CONFIG.ELLIPSIS : "";
  const body = cleaned.slice(winStart, winEnd);
  const snippet = `${prefix}${body}${suffix}`;

  const posSet = new Set<number>();
  for (let ti = 0; ti < tokenMatches.length; ti++) {
    const positions = tokenMatches[ti]!.positions;
    let anyInWindow = false;
    for (let pi = 0; pi < positions.length; pi++) {
      const p = positions[pi]!;
      if (p >= winStart && p < winEnd) {
        posSet.add(prefix.length + (p - winStart));
        anyInWindow = true;
      }
    }
    // If a secondary token matched outside the clipped window, check if it also appears inside `body`.
    if (!anyInWindow && body.length > 0) {
      const inside = matchTokenInProse(tokens[ti]!, body, lowerPreserveLength(body));
      if (inside) {
        for (let pi = 0; pi < inside.positions.length; pi++) {
          posSet.add(prefix.length + inside.positions[pi]!);
        }
      }
    }
  }
  const mappedPositions = [...posSet]
    .filter((p) => p >= 0 && p < snippet.length)
    .sort((a, b) => a - b);
  return { snippet, positions: mappedPositions, snippetOrigin: winStart - prefix.length };
}

/**
 * Computes highlight positions of `query` tokens within a single display string
 * (such as a remote snippet or workspace file path), honoring optional inline filters.
 */
export function highlightPositionsForQuery(
  text: string,
  query: string,
  opts: { allowedFilters?: readonly PaletteQueryFilter[]; proseMode?: boolean } = {},
): number[] {
  if (!text) return [];
  const parsed = parsePaletteQuery(query);
  if (parsed.length === 0) return [];

  const allowed = opts.allowedFilters ? new Set<PaletteQueryFilter>(opts.allowedFilters) : null;
  const tLower = lowerPreserveLength(text);
  const posSet = new Set<number>();

  for (let i = 0; i < parsed.length; i++) {
    const tok = parsed[i]!;
    if (!tok.pattern) continue;
    if (tok.filter && allowed && !allowed.has(tok.filter)) continue;

    if (opts.proseMode) {
      const m = matchTokenInProse(tok.pattern, text, tLower);
      if (m) {
        for (let pi = 0; pi < m.positions.length; pi++) posSet.add(m.positions[pi]!);
      }
    } else {
      const m = fzfScore(tok.pattern, text);
      if (m) {
        for (let pi = 0; pi < m.positions.length; pi++) posSet.add(m.positions[pi]!);
      }
    }
  }

  return [...posSet].filter((p) => p >= 0 && p < text.length).sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Ultra-fast (<2ms) synchronous search over in-memory cached ChatUI sessions
// ---------------------------------------------------------------------------

export interface CachedSessionEventLike {
  id?: string;
  kind: string;
  ts?: number;
  text?: string;
  summary?: string;
  name?: string;
  output?: unknown;
  input?: unknown;
}

export interface CachedSessionSearchEntry {
  agentKey?: string;
  deviceId: string;
  deviceLabel: string;
  isLocal: boolean;
  sessionKey: string;
  harness: string;
  title: string;
  spaceName?: string | null;
  cwd?: string;
  events: readonly CachedSessionEventLike[];
}

export interface CachedConversationHit extends AgentSearchHit {
  id: string;
  deviceLabel: string;
  isLocal: boolean;
  harness: string;
  title: string;
  spaceName?: string | null;
  cwd?: string;
  snippetPositions: number[];
  ts?: number;
  score: number;
  source: "cache";
}

function eventKindWeight(kind: string): number {
  switch (kind) {
    case "user_message":
      return CACHE_SEARCH_CONFIG.EVENT_KIND_WEIGHT.user_message;
    case "assistant_message":
      return CACHE_SEARCH_CONFIG.EVENT_KIND_WEIGHT.assistant_message;
    case "tool_call":
      return CACHE_SEARCH_CONFIG.EVENT_KIND_WEIGHT.tool_call;
    case "tool_result":
      return CACHE_SEARCH_CONFIG.EVENT_KIND_WEIGHT.tool_result;
    case "reasoning":
      return CACHE_SEARCH_CONFIG.EVENT_KIND_WEIGHT.reasoning;
    case "system":
      return CACHE_SEARCH_CONFIG.EVENT_KIND_WEIGHT.system;
    default:
      return CACHE_SEARCH_CONFIG.EVENT_KIND_WEIGHT.other;
  }
}

function extractEventSearchText(ev: CachedSessionEventLike): string {
  switch (ev.kind) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return typeof ev.text === "string" ? ev.text : "";
    case "system":
      return typeof ev.text === "string" && ev.text
        ? ev.text
        : typeof ev.summary === "string"
          ? ev.summary
          : "";
    case "tool_result": {
      const out = typeof ev.output === "string" ? ev.output : "";
      const name = typeof ev.name === "string" ? ev.name : "";
      if (!out && !name) return "";
      return name ? `${name}: ${out}` : out;
    }
    case "tool_call": {
      const name = typeof ev.name === "string" ? ev.name : "";
      let inputText = "";
      if (typeof ev.input === "string") {
        inputText = ev.input.slice(0, CACHE_SEARCH_CONFIG.MAX_TOOL_INPUT_CHARS);
      } else if (ev.input && typeof ev.input === "object") {
        try {
          inputText = JSON.stringify(ev.input).slice(0, CACHE_SEARCH_CONFIG.MAX_TOOL_INPUT_CHARS);
        } catch {
          inputText = "";
        }
      }
      if (!name && !inputText) return "";
      return inputText ? `${name} ${inputText}` : name;
    }
    default:
      return "";
  }
}

/**
 * Searches already-loaded in-memory ChatUI session events synchronously (<2ms, 0 RPC).
 * Respects inline filters (`host:`, `agent:`, `path:`, `chat:`) and caps hits per session.
 */
export function searchCachedConversations(
  query: string,
  entries: ReadonlyArray<CachedSessionSearchEntry>,
  limit: number = CACHE_SEARCH_CONFIG.DEFAULT_LIMIT,
): CachedConversationHit[] {
  const parsed = parsePaletteQuery(query);
  if (parsed.length === 0 || entries.length === 0 || limit <= 0) return [];

  const hostFilters: string[] = [];
  const agentFilters: string[] = [];
  const pathFilters: string[] = [];
  const contentTokens: string[] = [];

  for (let i = 0; i < parsed.length; i++) {
    const tok = parsed[i]!;
    if (!tok.pattern) continue;
    if (tok.filter === "host") hostFilters.push(tok.pattern);
    else if (tok.filter === "agent") agentFilters.push(tok.pattern);
    else if (tok.filter === "path") pathFilters.push(tok.pattern);
    else contentTokens.push(tok.pattern);
  }

  // If the query consists purely of metadata filters (e.g. `host:local`), require at least one content token.
  if (contentTokens.length === 0) return [];

  const contentQuery = contentTokens.join(" ");
  const contentLowers = contentTokens.map((t) => lowerPreserveLength(t));
  const results: CachedConversationHit[] = [];

  for (let ei = 0; ei < entries.length; ei++) {
    const entry = entries[ei]!;
    if (!entry.events.length) continue;

    // Apply entry-level metadata filters early
    if (hostFilters.length > 0 && !hostFilters.every((f) => fzfScore(f, entry.deviceLabel) !== null)) {
      continue;
    }
    if (
      agentFilters.length > 0 &&
      !agentFilters.every(
        (f) =>
          fzfScore(f, entry.title) !== null ||
          fzfScore(f, entry.harness) !== null ||
          (entry.spaceName ? fzfScore(f, entry.spaceName) !== null : false),
      )
    ) {
      continue;
    }
    if (pathFilters.length > 0 && !pathFilters.every((f) => (entry.cwd ? fzfScore(f, entry.cwd) !== null : false))) {
      continue;
    }

    let sessionHitCount = 0;
    // Scan newest events first for best recency and early per-session cap
    for (let idx = entry.events.length - 1; idx >= 0; idx--) {
      const ev = entry.events[idx]!;
      const rawText = extractEventSearchText(ev);
      if (!rawText) continue;

      const rawLower = lowerPreserveLength(rawText);
      // Fast rejection: at least one token must exist either as substring or tight fuzzy word
      let totalTokenScore = 0;
      let allMatched = true;
      for (let ti = 0; ti < contentTokens.length; ti++) {
        const tok = contentTokens[ti]!;
        const tokLow = contentLowers[ti]!;
        const subIdx = rawLower.indexOf(tokLow);
        if (subIdx !== -1) {
          const bonus = boundaryBonusAt(rawText, subIdx);
          totalTokenScore +=
            FZF_SCORE_WEIGHTS.MATCH * tok.length +
            FZF_SCORE_WEIGHTS.CONTIGUOUS_SUBSTRING +
            bonus * FZF_SCORE_WEIGHTS.FIRST_CHAR_MULTIPLIER;
        } else {
          const proseMatch = matchTokenInProse(tok, rawText, rawLower, -1, true);
          if (!proseMatch) {
            allMatched = false;
            break;
          }
          totalTokenScore += proseMatch.score;
        }
      }
      if (!allMatched) continue;

      const extracted = extractMatchedSnippet(rawText, contentQuery, SNIPPET_CONFIG.DEFAULT_MAX_CHARS);
      if (!extracted) continue;

      const weightedScore = Math.round(totalTokenScore * eventKindWeight(ev.kind) * 100) / 100;
      const eventId = ev.id && ev.id.trim() ? ev.id.trim() : undefined;
      results.push({
        id: `cache:${entry.deviceId}:${entry.sessionKey}:${eventId ?? idx}`,
        agentKey: entry.agentKey,
        deviceId: entry.deviceId,
        deviceLabel: entry.deviceLabel,
        isLocal: entry.isLocal,
        sessionKey: entry.sessionKey,
        harness: entry.harness,
        title: entry.title,
        spaceName: entry.spaceName ?? null,
        cwd: entry.cwd,
        eventId,
        eventKind: ev.kind,
        snippet: extracted.snippet,
        snippetPositions: extracted.positions,
        snippetOrigin: extracted.snippetOrigin,
        ts: ev.ts,
        score: weightedScore,
        source: "cache",
      });

      sessionHitCount++;
      if (sessionHitCount >= CACHE_SEARCH_CONFIG.MAX_HITS_PER_SESSION) break;
    }
  }

  results.sort((a, b) => b.score - a.score || (b.ts ?? 0) - (a.ts ?? 0) || a.id.localeCompare(b.id));
  return results.slice(0, limit);
}
