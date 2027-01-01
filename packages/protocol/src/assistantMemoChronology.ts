/**
 * Clause-level fact chronology and surrogate-safe bounded preview helpers for Companion Phone Memos.
 *
 * Keeps AI fact recency bound strictly to the clauses relevant to the query:
 * - Checklist toggles/additions/edits, blank lines, line reordering, and metadata-only touches
 *   NEVER inflate the fact timestamp of untouched clauses in an older note.
 * - Genuine edits or manual reverts of a fact clause advance that clause's timestamp cleanly.
 * - Surrogate-safe slicing and boundary-aware ASCII code lookup guarantee well-formed UTF-16 previews
 *   and prevent partial code distractors (e.g. L-190 / B36A / LK8 / 9007) from hijacking excerpts.
 */
import type { AssistantMemoRecord } from "./assistantMemoContracts.ts";

const CHECKLIST_LINE_RE = /^[-*]\s*\[[ xX]\]/;
const CHECKLIST_PREFIX_RE = /^\s*[-*]\s*\[[ xX]\]\s*/;
const ASCII_CODE_TOKEN_RE = /^[a-z0-9][a-z0-9_-]*$/i;
const ASCII_ALNUM_RE = /[a-z0-9]/i;
const SENTENCE_SPLIT_RE = /[。！？!?;；]+/;
const SUPERSEDED_MARKER_RE = /^\[已失效·/;
const GENERIC_QUERY_BIGRAM_RE =
  /^(?:什么|怎么|如何|哪里|哪儿|哪个|哪些|应该|可以|需要|请问|一下|现在|目前|最新|还是|或者|是否|有没有|多少|为什|干嘛|关于|那个|这个)$/;

const FACT_FACET_RULES: ReadonlyArray<{ query: RegExp; clause: RegExp }> = [
  {
    query: /(?:几点|何时|什么时候|几时|时间|几号|哪天|星期几|周几|日期|截止|开始|\b(?:when|what\s+time|schedule|deadline)\b)/i,
    clause: /(?:时间|日期|截止|开始|集合|日程|上午|下午|晚上|中午|凌晨|明早|明天|后天|下周|本周|(?:每)?周[一二三四五六日天]|星期[一二三四五六日天]|[0-9零一二三四五六七八九十两半]+[点时分号日月年]|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}:\d{2}|\d{1,2}\s*(?:am|pm))\b)/i,
  },
  {
    query: /(?:在哪|哪儿|哪里|去哪|地点|地址|场地|会场|位置|房间|楼层|入口|门口|\b(?:where|location|venue|address|room|hall|gate|entrance)\b)/i,
    clause: /(?:地点|地址|会场|场地|位置|大厅|会议室|教室|楼|层|室|厅|馆|阁|院|门|口|路|号|区|座|中心|广场|\b(?:room|hall|venue|address|location|building|floor|gate|entrance)\b)/i,
  },
  {
    query: /(?:找谁|联系谁|谁负责|联系人|负责人|电话|邮箱|\b(?:who|contact|phone|email)\b)/i,
    clause: /(?:联系人|负责人|对接人|主办|讲师|老师|电话|手机|邮箱|微信|\b(?:contact|owner|lead|phone|email)\b)/i,
  },
  {
    query: /(?:多少钱|费用|预算|价格|人数|几个|密码|编号|口令|链接|\b(?:how\s+much|how\s+many|cost|budget|price|code|password|pin|url|link)\b)/i,
    clause: /(?:费用|预算|价格|元|块|人数|密码|编号|口令|链接|https?:\/\/|\b(?:usd|cny|rmb|code|pin|password)\b)/i,
  },
];

/** Slices a UTF-16 string without splitting astral surrogate pairs at either start or end. */
export function sliceWellFormed(s: string, start: number, end?: number): string {
  let a = Math.max(0, Math.min(start, s.length));
  let b = end === undefined ? s.length : Math.max(a, Math.min(end, s.length));
  if (a > 0 && a < s.length) {
    const code = s.charCodeAt(a);
    if (code >= 0xdc00 && code <= 0xdfff) a += 1;
  }
  if (b > a && b < s.length) {
    const code = s.charCodeAt(b - 1);
    if (code >= 0xd800 && code <= 0xdbff) b -= 1;
  }
  return s.slice(a, b);
}

/** Finds the first index of `needle` in lowercase `haystack`, enforcing alnum boundaries for ASCII codes. */
export function findBoundedTokenIndex(haystackLower: string, needleLower: string): number {
  if (!needleLower) return -1;
  if (!ASCII_CODE_TOKEN_RE.test(needleLower)) return haystackLower.indexOf(needleLower);
  let from = 0;
  while (from <= haystackLower.length - needleLower.length) {
    const idx = haystackLower.indexOf(needleLower, from);
    if (idx < 0) return -1;
    const beforeOk = idx === 0 || !ASCII_ALNUM_RE.test(haystackLower[idx - 1]!);
    const afterIdx = idx + needleLower.length;
    const afterOk = afterIdx >= haystackLower.length || !ASCII_ALNUM_RE.test(haystackLower[afterIdx]!);
    if (beforeOk && afterOk) return idx;
    from = idx + 1;
  }
  return -1;
}

/** Authoritative content-fact timestamp for AI chronology (ignores metadata-only pin/restore/auth/expiry touches; falls back cleanly for legacy records). */
export function resolveAssistantMemoContentTime(
  m: Pick<AssistantMemoRecord, "contentUpdatedAt" | "updatedAt" | "createdAt">,
): number {
  if (typeof m.contentUpdatedAt === "number" && Number.isFinite(m.contentUpdatedAt) && m.contentUpdatedAt > 0) {
    return m.contentUpdatedAt;
  }
  if (typeof m.updatedAt === "number" && Number.isFinite(m.updatedAt) && m.updatedAt > 0) return m.updatedAt;
  return typeof m.createdAt === "number" && Number.isFinite(m.createdAt) && m.createdAt > 0 ? m.createdAt : 0;
}

/** Formats an unambiguous ISO-8601 UTC timestamp with seconds precision so sub-minute content edits stay cleanly sortable. */
export function formatAssistantMemoContentTime(ms: number): string {
  return Number.isFinite(ms) && ms > 0 ? `${new Date(ms).toISOString().slice(0, 19)}Z` : "";
}

interface ParsedMemoClause {
  /** Normalized fact identity key (leading markdown checkbox state stripped, trailing sentence punctuation removed). */
  key: string;
  text: string;
  isChecklist: boolean;
  isPureTitle: boolean;
  lineIndex: number;
}

function parseMemoClauses(content: string): ParsedMemoClause[] {
  const rawLines = content.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rawLines.length === 0) return [];
  const out: ParsedMemoClause[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    const isChecklist = CHECKLIST_LINE_RE.test(line);
    const stripped = isChecklist ? line.replace(CHECKLIST_PREFIX_RE, "").trim() : line;
    if (!stripped) continue;
    const isPureTitle = i === 0 && !isChecklist && rawLines.length > 1 && !/[:：]/.test(line) && !SENTENCE_SPLIT_RE.test(line);
    const parts = stripped.split(SENTENCE_SPLIT_RE).map((p) => p.trim()).filter((p) => Boolean(p) && !SUPERSEDED_MARKER_RE.test(p));
    for (const part of parts) {
      out.push({ key: part, text: part, isChecklist, isPureTitle, lineIndex: i });
    }
  }
  return out;
}

function extractClauseKeySet(content: string): Set<string> {
  return new Set(parseMemoClauses(content).map((c) => c.key));
}

/** Extracts deduplicated fact-clause identity keys (immune to checkbox toggles, blank lines, and reordering). */
export function extractAssistantMemoClauseKeys(content: string): string[] {
  return [...extractClauseKeySet(content)];
}

/** Initializes durable clause-level fact timestamps on memo creation. */
export function initAssistantMemoClauseTimes(content: string, atMs: number): Record<string, number> {
  const out: Record<string, number> = {};
  if (!Number.isFinite(atMs) || atMs <= 0) return out;
  for (const key of extractClauseKeySet(content)) out[key] = atMs;
  return out;
}

/**
 * Advances durable clause-level fact timestamps across a content edit:
 * - Untouched fact clauses (including checkbox-only toggles `[ ]` <-> `[x]`, line reorder,
 *   blank lines, or >12 edits to unrelated clauses) preserve their original timestamp forever.
 * - Newly added, genuinely modified, or manually reverted clauses advance cleanly to `nowMs`.
 */
export function advanceAssistantMemoClauseTimes(
  prevContent: string,
  nextContent: string,
  prevClauseTimes: Readonly<Record<string, number>> | undefined,
  nowMs: number,
  fallbackPrevAt: number,
): Record<string, number> {
  const base: Record<string, number> = {};
  if (prevClauseTimes) {
    for (const [k, v] of Object.entries(prevClauseTimes)) {
      if (typeof v === "number" && Number.isFinite(v) && v > 0) base[k] = v;
    }
  }
  if (Object.keys(base).length === 0) {
    const prevAt = Number.isFinite(fallbackPrevAt) && fallbackPrevAt > 0 ? fallbackPrevAt : nowMs;
    for (const key of extractClauseKeySet(prevContent)) base[key] = prevAt;
  }
  const next: Record<string, number> = {};
  for (const key of extractClauseKeySet(nextContent)) {
    const kept = base[key];
    next[key] = typeof kept === "number" && Number.isFinite(kept) && kept > 0 ? kept : nowMs;
  }
  return next;
}

/** Reconstructs clause timestamps for legacy records that predate durable `clauseUpdatedAt` storage. */
export function deriveAssistantMemoClauseTimesMap(
  memo: Pick<AssistantMemoRecord, "content" | "previousVersions" | "clauseUpdatedAt" | "contentUpdatedAt" | "updatedAt" | "createdAt">,
): Record<string, number> {
  const contentAt = resolveAssistantMemoContentTime(memo);
  const latestClauses = parseMemoClauses(memo.content);
  if (latestClauses.length === 0) return {};

  const stored = memo.clauseUpdatedAt;
  const prev = memo.previousVersions;
  let snaps: Array<{ keys: Set<string>; at: number }> | null = null;
  const resolveLegacyAt = (key: string): number => {
    if (!Array.isArray(prev) || prev.length === 0) return contentAt;
    if (!snaps) {
      const sortedPrev = [...prev].sort((a, b) => a.version - b.version);
      snaps = [];
      for (const rev of sortedPrev) {
        const at =
          rev.version === 1 && Number.isFinite(memo.createdAt) && memo.createdAt > 0
            ? memo.createdAt
            : Number.isFinite(rev.savedAt) && rev.savedAt > 0
              ? rev.savedAt
              : memo.createdAt;
        snaps.push({ keys: extractClauseKeySet(rev.content), at });
      }
      snaps.push({ keys: new Set(latestClauses.map((c) => c.key)), at: contentAt });
    }
    let idx = snaps.length - 1;
    while (idx > 0 && snaps[idx - 1]!.keys.has(key)) idx -= 1;
    return snaps[idx]!.at;
  };

  const out: Record<string, number> = {};
  for (const c of latestClauses) {
    const persisted = stored?.[c.key];
    out[c.key] = typeof persisted === "number" && Number.isFinite(persisted) && persisted > 0 ? persisted : resolveLegacyAt(c.key);
  }
  return out;
}

const GENERIC_ATTRIBUTE_HEAD_RE =
  /^(?:上课|集合|活动|会议|办公|联系|取件|出发|签到|开会|见面|报到)?(?:时间|日期|地点|地址|场地|会场|位置|房间|入口|联系人|负责人|电话|邮箱|费用|预算|价格|密码|编号|口令|链接|time|date|location|venue|address|contact|phone|email|cost|budget|code|link)$/i;

function extractInlineSubjectPrefix(clauses: readonly ParsedMemoClause[]): string {
  const first = clauses.find((c) => c.lineIndex === 0 && !c.isPureTitle && !c.isChecklist);
  if (!first) return "";
  const m = first.text.match(/^([^\s:：]{2,14})\s*[:：]/);
  if (!m) return "";
  const head = m[1]!.trim();
  if (GENERIC_ATTRIBUTE_HEAD_RE.test(head)) return "";
  return head.toLowerCase();
}

function extractQueryTerms(query: string, excludeLower: string, dropGenericBigrams: boolean): string[] {
  const clean = query.trim().toLowerCase();
  if (!clean) return [];
  const rawTerms: string[] = [];
  for (const m of clean.match(/[a-z0-9][a-z0-9_-]{1,}/g) ?? []) rawTerms.push(m);
  for (const run of clean.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    if (run.length <= 4) rawTerms.push(run);
    for (let i = 0; i + 1 < run.length; i++) rawTerms.push(run.slice(i, i + 2));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of rawTerms) {
    if (seen.has(t)) continue;
    if (excludeLower && excludeLower.includes(t)) continue;
    if (dropGenericBigrams && GENERIC_QUERY_BIGRAM_RE.test(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

function clauseMatchesAnyTerm(clauseLower: string, terms: readonly string[]): boolean {
  for (const term of terms) {
    if (findBoundedTokenIndex(clauseLower, term) >= 0) return true;
  }
  return false;
}

/**
 * Resolves the effective fact timestamp of `memo` for a given `query` using durable per-clause
 * timestamps (with `previousVersions` fallback for legacy records):
 * - Untouched fact clauses keep their original timestamp even past `ASSISTANT_MEMO_MAX_REVISIONS`
 *   edits, checkbox toggles (`[ ]` <-> `[x]`), blank lines, line reorderings, or side-line edits.
 * - Matches query-relevant clauses by lexical aspect overlap first, then universal question-domain
 *   facets (time/location/contact/quantity), never letting pure titles or unrelated lines hijack time.
 * - Genuine edits or manual reverts of a fact clause advance that clause's timestamp cleanly.
 */
export function resolveAssistantMemoFactTime(
  memo: Pick<AssistantMemoRecord, "content" | "previousVersions" | "clauseUpdatedAt" | "contentUpdatedAt" | "updatedAt" | "createdAt">,
  query?: string,
): number {
  const contentAt = resolveAssistantMemoContentTime(memo);
  const latestClauses = parseMemoClauses(memo.content);
  if (latestClauses.length === 0) return contentAt;

  const hasStored = Boolean(memo.clauseUpdatedAt && Object.keys(memo.clauseUpdatedAt).length > 0);
  const hasPrev = Array.isArray(memo.previousVersions) && memo.previousVersions.length > 0;
  if (!hasStored && !hasPrev) return contentAt;

  const timeMap = deriveAssistantMemoClauseTimesMap(memo);
  const timed = latestClauses.map((c) => ({ ...c, sinceAt: timeMap[c.key] ?? contentAt }));
  const bodyClauses = timed.filter((c) => !c.isPureTitle);
  const candidates = bodyClauses.length > 0 ? bodyClauses : timed;

  const cleanQuery = (query ?? "").trim();
  if (cleanQuery) {
    const pureTitleLower = timed.filter((c) => c.isPureTitle).map((c) => c.text.toLowerCase()).join(" ");
    const inlineSubject = extractInlineSubjectPrefix(timed);
    const subjectExclusions = [pureTitleLower, inlineSubject].filter(Boolean).join(" ");

    const aspectTerms = extractQueryTerms(cleanQuery, subjectExclusions, true);
    if (aspectTerms.length > 0) {
      const matchedAspect = candidates.filter((c) => clauseMatchesAnyTerm(c.text.toLowerCase(), aspectTerms));
      if (matchedAspect.length > 0) {
        return Math.max(...matchedAspect.map((c) => c.sinceAt));
      }
    }

    const activeFacets = FACT_FACET_RULES.filter((r) => r.query.test(cleanQuery));
    if (activeFacets.length > 0) {
      const matchedFacet = candidates.filter((c) => activeFacets.some((r) => r.clause.test(c.text)));
      if (matchedFacet.length > 0) {
        return Math.max(...matchedFacet.map((c) => c.sinceAt));
      }
    }

    if (inlineSubject) {
      const fullTerms = extractQueryTerms(cleanQuery, pureTitleLower, true);
      if (fullTerms.length > 0) {
        const matchedInline = candidates.filter((c) => clauseMatchesAnyTerm(c.text.toLowerCase(), fullTerms));
        if (matchedInline.length > 0 && matchedInline.length < candidates.length) {
          return Math.max(...matchedInline.map((c) => c.sinceAt));
        }
      }
    }
  }

  const bodyNonChecklist = candidates.filter((c) => !c.isChecklist);
  if (bodyNonChecklist.length > 0) return Math.max(...bodyNonChecklist.map((c) => c.sinceAt));
  return Math.max(...candidates.map((c) => c.sinceAt));
}
