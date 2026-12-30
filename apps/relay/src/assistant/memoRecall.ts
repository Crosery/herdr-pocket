/**
 * Bounded, permission-checked owner memo recall & reference-eligibility helpers for
 * `recall_memories`, `forget_about_user`, and `remember_about_user`.
 *
 * Enforces the exact same authorization boundary as prompt injection:
 * - Only active when the turn has owner scopes (`global` or `project:*`); external groups / external
 *   speakers NEVER read or alter owner memos.
 * - Strictly separates the user's original memo text from AI reference eligibility (`aiReferenceEnabled`):
 *   forgetting or superseding NEVER deletes or edits the user's notebook content, NEVER bulk-disables
 *   ambiguous keyword matches, NEVER blanket-disables multi-fact memos, and fences every update against
 *   the memo version first observed in this turn (`seenMemoVersions`) so concurrent edits are never overwritten.
 */
import {
  buildBudgetedMemoExcerpt,
  clipCodePoints,
  deriveMemoTitleAndExcerpt,
  formatAssistantMemoContentTime,
  resolveAssistantMemoFactTime,
  searchAssistantMemos,
  selectAssistantReferenceableMemos,
  type AssistantMemoRecord,
} from "@herdr-pocket/protocol";
import { MemoStoreError, type AssistantMemoStore } from "./memoStore.ts";
import { parseOwnerOutreachConstraints } from "./ownerOutreachConstraints.ts";

const MEMO_ID_RE = /(?:^|[\s:：,，(（「"'])memo:([A-Za-z0-9_-]+)/i;
const DIRECT_LOOKUP_MAX_CHARS = 3_200;
const TOPIC_LOOKUP_MAX_CHARS = 1_200;

const KEEP_OLD_MEMO_RE =
  /(?:之前(?:那条|的)?(?:也)?(?:保留|继续|照旧)|旧(?:笔记|备忘录|记录)?(?:继续|保留)(?:参考)?|继续参考|保留参考|不要停用|(?:地点|地址|会场|场地|入口|见面地点)(?:照旧|不变|没改|未改|不改)|(?:entrance|location|venue|address)\s+(?:is\s+)?(?:unchanged|the\s+same)|keep\s+(?:the\s+)?(?:old|previous)\s+(?:note|memo|reference))/i;
const NEGATED_CHANGE_RE =
  /(?:不要|别|勿|不可|没|没有|未|并未|不)(?:改(?:到|为|成|在)?|换(?:成|到|为)?|搬(?:到|去|至)?|变更|作废|更正|修正|停用)|(?:don't|do\s+not|never|not)\s+(?:change|move|replace|update|alter)/gi;
const AFFIRMATIVE_SUPERSESSION_RE =
  /(?:作废|废止|不再(?:使用|有效|去|在|参考)|旧(?:址|版|地址|场地|会场|地点|时间|方案|规则)|之前(?:的)?(?:地点|地址|场地|会场|时间|方案|规则)?(?:已)?(?:作废|不用|取消|失效|不算)|搬(?:到|去|至)|换(?:成|到|为)|改(?:到|为|成|在)|变更(?:为|到)?|以此为准|替代|取代|\bmoved\s+to\b|\bchanged\s+to\b|\breplaced\s+by\b|\bsuperseded\b)/i;
const GENERIC_OVERLAP_STOP_RE =
  /^(?:请记住|记住|我们|你们|他们|这个|那个|这里|那里|现在|之前|以后|已经|需要|可以|不要|不是|还是|或者|但是|因为|所以|如果|虽然|并且|以及|关于|对于|目前|今天|明天|昨天|一下|大家|地方|时候|见面|地点)$/;

const PARKING_FACET_RE = /(?:停车|车位|用车|停在|车库|泊车|\bparking\b)/i;
const LOCATION_FACET_RE =
  /(?:见面地|地点|地址|会场|场地|位置|大厅|会议室|厅(?:[。，,、；;\s]|$)|楼(?:[。，,、；;\s]|$)|室(?:[。，,、；;\s]|$)|[东西南北]门|入口|中心|阁|馆|位于|搬到|改在|\b(?:gate|entrance|room|hall|venue|address|location|building)\b)/i;
const TIME_FACET_RE =
  /(?:上午|下午|晚上|中午|明早|明天|后天|下周|今天|本周|(?:每)?周[一二三四五六日天]|星期[一二三四五六日天]|[0-9一二三四五六七八九十两]+[点时分:：]|几点|开始|截止|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(?:am|pm)\b)/i;
const PREP_DOC_FACET_RE = /(?:带纸笔|纸笔|纸质材料|材料|签字页|签到|邀请函|职务|纪要|纯文本|邮件|周报|报销|素食|晚餐|带伞|雨伞|入场|蓝卡|证件|工牌|须带|务必带|携带|必带)/i;

const WEEKDAY_PATTERNS: ReadonlyArray<[RegExp, number]> = [
  [/(?:周|星期)一|\bmonday\b/i, 1],
  [/(?:周|星期)二|\btuesday\b/i, 2],
  [/(?:周|星期)三|\bwednesday\b/i, 3],
  [/(?:周|星期)四|\bthursday\b/i, 4],
  [/(?:周|星期)五|\bfriday\b/i, 5],
  [/(?:周|星期)六|\bsaturday\b/i, 6],
  [/(?:周|星期)[日天]|\bsunday\b/i, 7],
];

const SUBJECT_VALUE_SPLIT_RE =
  /(?:见面地为|见面地在|地点为|地点在|地址为|地址在|会场为|会场在|改为|改到|改在|搬到|搬去|搬至|换到|换成|位于|在|为|是|\buse\b|\bwill\s+be\b|\bmoved\s+to\b)/i;

function isOwnerMemoryTurn(scopes?: readonly string[], isExternalGroup?: boolean): boolean {
  if (isExternalGroup) return false;
  return !scopes || scopes.some((s) => s === "global" || s.startsWith("project:"));
}

function resolveProjectScope(scopes?: readonly string[]): string | null {
  return scopes?.find((s) => s.startsWith("project:"))?.slice("project:".length) ?? null;
}

function memoInOwnerScope(memo: AssistantMemoRecord, assistantId: string, projectScope: string | null): boolean {
  if (memo.deletedAt != null) return false;
  if (memo.aiScope === "global") return memo.assistantId === "main" || memo.assistantId === assistantId;
  if (memo.aiScope === "project") {
    if (!projectScope) return false;
    return memo.projectId === projectScope || memo.assistantId === projectScope;
  }
  return memo.assistantId === assistantId;
}

function extractExplicitMemoId(raw: string): string | null {
  const m = MEMO_ID_RE.exec(raw);
  if (m?.[1]) return m[1];
  const trimmed = raw.trim();
  if (/^memo_[A-Za-z0-9_-]{6,}$/.test(trimmed)) return trimmed;
  return null;
}

function normalizeCompactForMatch(text: string): string {
  return text.toLowerCase().replace(/[\s,，。、;；:：?!？！/|+()（）《》「」"'`~\-—_]+/g, "");
}

function longestCommonSubstringLen(a: string, b: string): { len: number; sub: string } {
  if (!a || !b) return { len: 0, sub: "" };
  const s1 = a.slice(0, 240);
  const s2 = b.slice(0, 400);
  const prev = new Uint16Array(s2.length + 1);
  let bestLen = 0;
  let bestEnd = 0;
  for (let i = 1; i <= s1.length; i += 1) {
    let diag = 0;
    const c1 = s1.charCodeAt(i - 1);
    for (let j = 1; j <= s2.length; j += 1) {
      const saved = prev[j]!;
      if (c1 === s2.charCodeAt(j - 1)) {
        const next = diag + 1;
        prev[j] = next;
        if (next > bestLen) {
          bestLen = next;
          bestEnd = i;
        }
      } else {
        prev[j] = 0;
      }
      diag = saved;
    }
  }
  return { len: bestLen, sub: bestLen > 0 ? s1.slice(bestEnd - bestLen, bestEnd) : "" };
}

interface FactFacets {
  parking: boolean;
  location: boolean;
  time: boolean;
  prepDoc: boolean;
}

function classifyFactFacets(text: string): FactFacets {
  const parking = PARKING_FACET_RE.test(text);
  const location = LOCATION_FACET_RE.test(text);
  const time = TIME_FACET_RE.test(text);
  const prepDoc = PREP_DOC_FACET_RE.test(text);
  return { parking, location, time, prepDoc };
}

function facetsConflictCompatible(memoF: FactFacets, factF: FactFacets): boolean {
  if (memoF.parking && !factF.parking) return false;
  if (factF.parking && !memoF.parking) return false;
  if (memoF.location && !memoF.time && !factF.location) return false;
  if (memoF.time && !memoF.location && !factF.time) return false;
  if (memoF.prepDoc && !memoF.location && !memoF.time && !factF.prepDoc) return false;
  if (factF.prepDoc && !factF.location && !factF.time && !memoF.prepDoc) return false;
  return true;
}

function extractWeekdayQualifiers(text: string): Set<number> {
  const out = new Set<number>();
  for (const [re, day] of WEEKDAY_PATTERNS) {
    if (re.test(text)) out.add(day);
  }
  return out;
}

function hasDisjointWeekdayScope(memoText: string, factText: string): boolean {
  const mDays = extractWeekdayQualifiers(memoText);
  const fDays = extractWeekdayQualifiers(factText);
  if (mDays.size === 0 || fDays.size === 0) return false;
  for (const d of mDays) {
    if (fDays.has(d)) return false;
  }
  return true;
}

function splitSubjectAndValue(fact: string): { subject: string; value: string } {
  const trimmed = fact.trim();
  const match = SUBJECT_VALUE_SPLIT_RE.exec(trimmed);
  if (!match || match.index === undefined) return { subject: trimmed, value: "" };
  const subject = trimmed.slice(0, match.index).trim();
  const value = trimmed.slice(match.index + match[0].length).replace(/[。！？!?]+$/g, "").trim();
  return { subject, value };
}

function memoContainsOutreachRule(memoContent: string): boolean {
  return parseOwnerOutreachConstraints({
    id: "memo-guard",
    source: "assistant_memo",
    content: memoContent,
    updatedAt: 0,
  }).length > 0;
}

function splitMemoIntoIndependentClauses(memoContent: string): string[] {
  const sentences = memoContent
    .split(/[。！？!?;；\r\n]+/)
    .map((s) => s.trim())
    .filter((s) => normalizeCompactForMatch(s).length >= 2);
  const out: string[] = [];
  for (const sentence of sentences) {
    const subParts = sentence
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter((s) => normalizeCompactForMatch(s).length >= 2);
    if (subParts.length >= 2) out.push(...subParts);
    else out.push(sentence);
  }
  return out;
}

function findMatchingSupersededClause(
  clauses: readonly string[],
  factNorm: string,
  subjectNorm: string,
  valueNorm: string,
  factFacets: FactFacets,
): string | null {
  let best: { clause: string; score: number } | null = null;
  for (const clause of clauses) {
    if (memoContainsOutreachRule(clause)) continue;
    if (/^\s*[-*]\s*\[[ xX]\]/.test(clause)) continue;
    const clauseNorm = normalizeCompactForMatch(clause);
    if (!clauseNorm || clauseNorm === factNorm) continue;
    if (!facetsConflictCompatible(classifyFactFacets(clause), factFacets)) continue;
    if (valueNorm.length >= 2 && clauseNorm.includes(valueNorm)) continue;
    const anchorSource = subjectNorm.length >= 3 ? subjectNorm : factNorm;
    const { len, sub } = longestCommonSubstringLen(anchorSource, clauseNorm);
    const minLen = /^[a-z0-9]+$/i.test(sub) ? 5 : 4;
    if (len < minLen || GENERIC_OVERLAP_STOP_RE.test(sub)) continue;
    if (!best || len > best.score) best = { clause, score: len };
  }
  return best?.clause ?? null;
}

function inspectMultiFactSupersession(
  memoContent: string,
  factNorm: string,
  subjectNorm: string,
  valueNorm: string,
  factFacets: FactFacets,
): { preserveWholeMemo: boolean; supersededClause: string | null } {
  const clauses = splitMemoIntoIndependentClauses(memoContent);
  const hasDnd = memoContainsOutreachRule(memoContent);
  const matchedClause = findMatchingSupersededClause(clauses, factNorm, subjectNorm, valueNorm, factFacets);
  if (hasDnd) {
    return { preserveWholeMemo: true, supersededClause: matchedClause };
  }
  if (clauses.length < 2) {
    return { preserveWholeMemo: false, supersededClause: matchedClause };
  }
  const hasOtherClause = clauses.some((c) => c !== matchedClause);
  if (hasOtherClause) {
    return { preserveWholeMemo: true, supersededClause: matchedClause };
  }
  return { preserveWholeMemo: false, supersededClause: matchedClause };
}

function hasAffirmativeSupersessionIntent(userQuery: string | undefined, evolutionReason: string | undefined, fact: string): boolean {
  const ask = (userQuery ?? "").trim();
  if (ask && KEEP_OLD_MEMO_RE.test(ask)) return false;
  const scrubbed = `${ask} ${evolutionReason ?? ""} ${fact}`.replace(NEGATED_CHANGE_RE, " ");
  return AFFIRMATIVE_SUPERSESSION_RE.test(scrubbed);
}

type DisableMemoOutcome =
  | { kind: "disabled"; item: { id: string; title: string; version: number } }
  | { kind: "conflict"; id: string; expectedVersion: number; actualVersion: number }
  | { kind: "skipped" };

function disableMemoReferenceFenced(
  memoStore: AssistantMemoStore,
  memo: AssistantMemoRecord,
  seenMemoVersions?: ReadonlyMap<string, number>,
): DisableMemoOutcome {
  const seenVersion = seenMemoVersions?.get(memo.id);
  if (seenVersion !== undefined && seenVersion !== memo.version) {
    return { kind: "conflict", id: memo.id, expectedVersion: seenVersion, actualVersion: memo.version };
  }
  const expectedVersion = seenVersion ?? memo.version;
  try {
    const updated = memoStore.update(
      memo.id,
      { expectedVersion, aiReferenceEnabled: false },
      "assistant",
    );
    return {
      kind: "disabled",
      item: {
        id: updated.memo.id,
        title: deriveMemoTitleAndExcerpt(updated.memo.content).title,
        version: updated.memo.version,
      },
    };
  } catch (err) {
    if (err instanceof MemoStoreError && err.status === 409) {
      const latest = memoStore.get(memo.id);
      return {
        kind: "conflict",
        id: memo.id,
        expectedVersion,
        actualVersion: latest?.version ?? memo.version,
      };
    }
    if (err instanceof MemoStoreError && err.status === 404) return { kind: "skipped" };
    throw err;
  }
}

export interface MemoReferenceActionResult {
  disabled: Array<{ id: string; title: string; version: number }>;
  alreadyDisabledId?: string;
  ambiguous: Array<{ id: string; title: string }>;
  conflicts: Array<{ id: string; expectedVersion: number; actualVersion: number }>;
  multiFactPreserved: Array<{ id: string; title: string }>;
}

function emptyMemoActionResult(): MemoReferenceActionResult {
  return { disabled: [], ambiguous: [], conflicts: [], multiFactPreserved: [] };
}

/**
 * Stops AI reference on a uniquely identified owner memo during `forget_about_user`
 * WITHOUT deleting or altering the user's notebook content.
 * - Explicit `memo:<id>`: enforces first-seen version fencing (`seenMemoVersions`), disables that
 *   single owned, scope-matched memo, or honestly reports concurrent edit conflict / already disabled.
 * - Keyword/topic: matches ONLY currently authorized memos by exact substring / all-term match;
 *   disables ONLY if there is a single unambiguous match, and reports candidates honestly if >1 match.
 */
export function revokeMemoReferenceForForget(opts: {
  memoStore: AssistantMemoStore;
  key: string;
  scopes?: readonly string[];
  assistantId?: string;
  isExternalGroup?: boolean;
  nowMs: number;
  seenMemoVersions?: ReadonlyMap<string, number>;
}): MemoReferenceActionResult {
  const res = emptyMemoActionResult();
  if (!isOwnerMemoryTurn(opts.scopes, opts.isExternalGroup)) return res;
  const rawKey = opts.key.trim();
  if (!rawKey) return res;
  const assistantId = (opts.assistantId || "main").trim();
  const projectScope = resolveProjectScope(opts.scopes);

  const explicitId = extractExplicitMemoId(rawKey);
  if (explicitId) {
    const direct = opts.memoStore.get(explicitId);
    if (!direct || !memoInOwnerScope(direct, assistantId, projectScope)) return res;
    if (direct.aiReferenceEnabled !== true) {
      res.alreadyDisabledId = direct.id;
      return res;
    }
    const outcome = disableMemoReferenceFenced(opts.memoStore, direct, opts.seenMemoVersions);
    if (outcome.kind === "disabled") res.disabled.push(outcome.item);
    else if (outcome.kind === "conflict") {
      res.conflicts.push({ id: outcome.id, expectedVersion: outcome.expectedVersion, actualVersion: outcome.actualVersion });
    }
    return res;
  }

  const authorized = opts.memoStore.listReferenceableForAssistant({
    assistantId,
    projectId: projectScope,
    nowMs: opts.nowMs,
    isExternalGroup: false,
    speakerRole: "owner",
    limit: 100_000,
  });
  if (authorized.length === 0) return res;

  const cleanLower = rawKey.toLowerCase();
  const terms = cleanLower.split(/[\s,，。、;；/|]+/).filter((t) => t.length >= 2);
  const strongMatches = authorized.filter((m) => {
    const lower = m.content.toLowerCase();
    if (lower.includes(cleanLower)) return true;
    return terms.length > 1 && terms.every((t) => lower.includes(t));
  });
  if (strongMatches.length === 0) return res;
  if (strongMatches.length > 1) {
    res.ambiguous.push(
      ...strongMatches.slice(0, 5).map((m) => ({
        id: m.id,
        title: deriveMemoTitleAndExcerpt(m.content).title,
      })),
    );
    return res;
  }
  const outcome = disableMemoReferenceFenced(opts.memoStore, strongMatches[0]!, opts.seenMemoVersions);
  if (outcome.kind === "disabled") res.disabled.push(outcome.item);
  else if (outcome.kind === "conflict") {
    res.conflicts.push({ id: outcome.id, expectedVersion: outcome.expectedVersion, actualVersion: outcome.actualVersion });
  }
  return res;
}

/**
 * During `remember_about_user`, conservatively retires AI reference (`aiReferenceEnabled: false`)
 * ONLY when ALL 6 safety gates hold:
 * 1. Owner scope & first-seen version match (never disables a memo concurrently updated to a newer version).
 * 2. Explicit un-negated supersession/replacement intent (`related_to` or mentioning `memo:id` alone is NOT retirement).
 * 3. Compatible attribute domain (e.g., time/prep/doc updates never retire location/parking memos).
 * 4. Compatible schedule/weekday scope (e.g., Wednesday change never retires Friday's standing note).
 * 5. Same subject entity with genuinely conflicting value (identical text or same-location supplements never retire).
 * 6. Single-fact, single-candidate scope (never blanket-disables multi-fact notes or ambiguous multi-memo matches).
 */
export function retireSupersededMemoForRemember(opts: {
  memoStore: AssistantMemoStore;
  fact: string;
  userQuery?: string;
  evolutionReason?: string;
  relatedTo?: readonly string[];
  scopes?: readonly string[];
  assistantId?: string;
  isExternalGroup?: boolean;
  nowMs: number;
  seenMemoVersions?: ReadonlyMap<string, number>;
}): MemoReferenceActionResult {
  const res = emptyMemoActionResult();
  if (!isOwnerMemoryTurn(opts.scopes, opts.isExternalGroup)) return res;
  if (!hasAffirmativeSupersessionIntent(opts.userQuery, opts.evolutionReason, opts.fact)) return res;

  const assistantId = (opts.assistantId || "main").trim();
  const projectScope = resolveProjectScope(opts.scopes);
  const authorized = opts.memoStore.listReferenceableForAssistant({
    assistantId,
    projectId: projectScope,
    nowMs: opts.nowMs,
    isExternalGroup: false,
    speakerRole: "owner",
    limit: 100_000,
  });
  if (authorized.length === 0) return res;

  const factNorm = normalizeCompactForMatch(opts.fact);
  if (factNorm.length < 4) return res;
  const factFacets = classifyFactFacets(opts.fact);
  const { subject: factSubject, value: factValue } = splitSubjectAndValue(opts.fact);
  const subjectNorm = normalizeCompactForMatch(factSubject || opts.fact);
  const valueNorm = normalizeCompactForMatch(factValue);

  // Explicit `memo:<id>` in `related_to` or userQuery narrows candidate scope,
  // but STILL obeys version fencing and supersession/facet/keep-old guards.
  const explicitIds = new Set<string>();
  for (const rel of opts.relatedTo ?? []) {
    const id = extractExplicitMemoId(rel);
    if (id) explicitIds.add(id);
  }
  if (opts.userQuery) {
    const id = extractExplicitMemoId(opts.userQuery);
    if (id) explicitIds.add(id);
  }
  if (explicitIds.size === 1) {
    const targetId = [...explicitIds][0]!;
    const target = authorized.find((m) => m.id === targetId);
    if (!target) return res;
    const seenVersion = opts.seenMemoVersions?.get(target.id);
    if (seenVersion !== undefined && seenVersion !== target.version) {
      res.conflicts.push({ id: target.id, expectedVersion: seenVersion, actualVersion: target.version });
      return res;
    }
    const targetNorm = normalizeCompactForMatch(target.content);
    if (!targetNorm || targetNorm === factNorm) return res;
    if (!facetsConflictCompatible(classifyFactFacets(target.content), factFacets)) return res;
    if (hasDisjointWeekdayScope(target.content, opts.fact)) return res;
    const mf = inspectMultiFactSupersession(target.content, factNorm, subjectNorm, valueNorm, factFacets);
    if (mf.preserveWholeMemo) {
      if (mf.supersededClause) opts.memoStore.recordSupersededClause(target, mf.supersededClause, opts.fact);
      res.multiFactPreserved.push({ id: target.id, title: deriveMemoTitleAndExcerpt(target.content).title });
      return res;
    }
    const outcome = disableMemoReferenceFenced(opts.memoStore, target, opts.seenMemoVersions);
    if (outcome.kind === "disabled") res.disabled.push(outcome.item);
    else if (outcome.kind === "conflict") {
      res.conflicts.push({ id: outcome.id, expectedVersion: outcome.expectedVersion, actualVersion: outcome.actualVersion });
    }
    return res;
  }

  const candidates: Array<{ memo: AssistantMemoRecord; lcsLen: number; sub: string }> = [];
  for (const memo of authorized) {
    const memoNorm = normalizeCompactForMatch(memo.content);
    if (!memoNorm || memoNorm === factNorm) continue;
    if (!facetsConflictCompatible(classifyFactFacets(memo.content), factFacets)) continue;
    if (hasDisjointWeekdayScope(memo.content, opts.fact)) continue;
    if (valueNorm.length >= 2 && memoNorm.includes(valueNorm)) continue;
    // Require substantive overlap against the subject (not just a shared place value).
    const anchorSource = subjectNorm.length >= 3 ? subjectNorm : factNorm;
    const { len, sub } = longestCommonSubstringLen(anchorSource, memoNorm);
    const minLen = /^[a-z0-9]+$/i.test(sub) ? 5 : 4;
    if (len < minLen || GENERIC_OVERLAP_STOP_RE.test(sub)) continue;
    candidates.push({ memo, lcsLen: len, sub });
  }
  if (candidates.length === 0) return res;
  candidates.sort((a, b) => b.lcsLen - a.lcsLen || b.memo.updatedAt - a.memo.updatedAt);

  if (candidates.length > 1) {
    const [top, second] = candidates;
    const strictlyUniqueSubject = Boolean(top && second && top.lcsLen >= 8 && second.lcsLen <= top.lcsLen - 3);
    if (!strictlyUniqueSubject) {
      res.ambiguous.push(
        ...candidates.slice(0, 5).map((c) => ({
          id: c.memo.id,
          title: deriveMemoTitleAndExcerpt(c.memo.content).title,
        })),
      );
      return res;
    }
  }

  const winner = candidates[0]!.memo;
  const mf = inspectMultiFactSupersession(winner.content, factNorm, subjectNorm, valueNorm, factFacets);
  if (mf.preserveWholeMemo) {
    if (mf.supersededClause) opts.memoStore.recordSupersededClause(winner, mf.supersededClause, opts.fact);
    res.multiFactPreserved.push({ id: winner.id, title: deriveMemoTitleAndExcerpt(winner.content).title });
    return res;
  }
  const outcome = disableMemoReferenceFenced(opts.memoStore, winner, opts.seenMemoVersions);
  if (outcome.kind === "disabled") res.disabled.push(outcome.item);
  else if (outcome.kind === "conflict") {
    res.conflicts.push({ id: outcome.id, expectedVersion: outcome.expectedVersion, actualVersion: outcome.actualVersion });
  }
  return res;
}

export function formatRememberUserFactOutput(opts: {
  id: string;
  fact: string;
  replaced: boolean;
  autoLinked: number;
  memoRes: MemoReferenceActionResult;
}): string {
  const linkNote = opts.autoLinked > 0 ? `（已建立 ${opts.autoLinked} 条网状关联）` : "";
  const base = opts.replaced
    ? `已更新记忆（${opts.id}）：${opts.fact}${linkNote}`
    : `记下来了（${opts.id}）：${opts.fact}${linkNote}`;
  if (opts.memoRes.disabled.length > 0) {
    const ids = opts.memoRes.disabled.map((d) => `memo:${d.id}`).join("、");
    return `${base}（已记入助理记忆，未删改原笔记；已停止参考旧备忘录 ${ids}）`;
  }
  if (opts.memoRes.conflicts.length > 0) {
    const c = opts.memoRes.conflicts[0]!;
    return `${base}（已记入助理记忆，未写入手机备忘录；备忘录 memo:${c.id} 期间已更新为 v${c.actualVersion}，未停用参考，请核对最新内容）`;
  }
  if (opts.memoRes.multiFactPreserved.length > 0) {
    const m = opts.memoRes.multiFactPreserved[0]!;
    return `${base}（已记入助理记忆；备忘录 memo:${m.id} 还包含其他独立内容，未整条关闭参考，回答时以新事实覆盖对应条款并保留其余条款）`;
  }
  if (opts.memoRes.ambiguous.length > 0) {
    const list = opts.memoRes.ambiguous.map((a) => `memo:${a.id}「${a.title}」`).join("、");
    return `${base}（已记入助理记忆，未写入手机备忘录；发现 ${opts.memoRes.ambiguous.length} 条可能冲突的备忘录，未自动停用，请确认是否停用参考：${list}）`;
  }
  return `${base}（已记入助理记忆，未写入手机备忘录）`;
}

export function formatForgetUserFactOutput(removedMeshCount: number, memoRes: MemoReferenceActionResult): {
  out: string;
  step?: string;
} {
  const disabledIds = memoRes.disabled.map((d) => `memo:${d.id}`).join("、");
  const ambList = memoRes.ambiguous.map((a) => `memo:${a.id}「${a.title}」`).join("、");
  if (memoRes.conflicts.length > 0 && memoRes.disabled.length === 0) {
    const c = memoRes.conflicts[0]!;
    const prefix = removedMeshCount > 0 ? `已忘掉 ${removedMeshCount} 条相关记忆；但` : "";
    return {
      out: `${prefix}备忘录（memo:${c.id}）在本轮期间已更新为 v${c.actualVersion}（早先看到 v${c.expectedVersion}），未停用参考，请重新核对最新内容`,
      ...(removedMeshCount > 0 ? { step: "清理了一条记忆" } : {}),
    };
  }
  if (removedMeshCount > 0 && memoRes.disabled.length > 0) {
    return {
      out: `已忘掉 ${removedMeshCount} 条相关记忆，并已停止参考 ${memoRes.disabled.length} 条备忘录（${disabledIds}，原文仍保留在备忘录中）`,
      step: "清理了一条记忆并停用了备忘录参考",
    };
  }
  if (removedMeshCount > 0 && memoRes.ambiguous.length > 0) {
    return {
      out: `已忘掉 ${removedMeshCount} 条相关记忆；另有 ${memoRes.ambiguous.length} 条匹配备忘录因存在歧义未批量停用，请指定条目：${ambList}`,
      step: "清理了一条记忆",
    };
  }
  if (removedMeshCount > 0) {
    return { out: `已忘掉 ${removedMeshCount} 条相关记忆`, step: "清理了一条记忆" };
  }
  if (memoRes.disabled.length > 0) {
    return {
      out: `已停止参考 ${memoRes.disabled.length} 条备忘录（${disabledIds}，原文仍保留在备忘录中）`,
      step: "停用了备忘录参考",
    };
  }
  if (memoRes.alreadyDisabledId) {
    return {
      out: `备忘录（memo:${memoRes.alreadyDisabledId}）已处于未授权参考状态，原文保留未动`,
    };
  }
  if (memoRes.ambiguous.length > 0) {
    return {
      out: `找到 ${memoRes.ambiguous.length} 条相关备忘录，未按关键词批量停用；请指定具体条目（原文均不会删除）：${ambList}`,
    };
  }
  return { out: "没找到对应的记忆条目" };
}

/** Projects authorized memos for AI prompt consumption with inline superseded-clause markers (never mutating stored user notes). */
export function projectMemosForAiPrompt(memoStore: AssistantMemoStore, memos: readonly AssistantMemoRecord[]): AssistantMemoRecord[] {
  return memos.map((m) => {
    const projected = memoStore.projectContentForAi(m);
    return projected === m.content ? m : { ...m, content: projected };
  });
}

function formatMemoRecallLine(memoStore: AssistantMemoStore, memo: AssistantMemoRecord, query: string, maxChars: number): string {
  const projected = memoStore.projectContentForAi(memo);
  const { text, truncated } = buildBudgetedMemoExcerpt(projected, query, maxChars);
  const contentTag = formatAssistantMemoContentTime(resolveAssistantMemoFactTime(memo, query));
  const timePart = contentTag ? ` 正文更新:${contentTag}` : "";
  const tag = memo.pinned ? " [置顶]" : "";
  const suffix = truncated ? `（已按预算节选，全文 ${memo.content.length} 字）` : "";
  return `- memo:${memo.id} | [备忘录 v${memo.version}${timePart}]${tag} | ${text}${suffix}`;
}

export interface RecallToolMemoEntry {
  memoId: string;
  version: number;
  maxChars: number;
  line: string;
}

export interface RecallToolProjection {
  query: string;
  assistantId: string;
  scopes?: readonly string[];
  isExternalGroup?: boolean;
  headerStatsSuffix: string;
  meshLines: readonly string[];
  memoEntries: readonly RecallToolMemoEntry[];
}

export function recordAndFormatRecallToolOutput(opts: {
  toolUseId?: string;
  ledger?: Map<string, RecallToolProjection>;
  query: string;
  assistantId: string;
  scopes?: readonly string[];
  isExternalGroup?: boolean;
  headerStatsSuffix: string;
  meshLines: readonly string[];
  memoRecalled: { lines: readonly string[]; entries: readonly RecallToolMemoEntry[] };
}): { out: string; step: string } {
  if (opts.toolUseId && opts.memoRecalled.entries.length > 0) {
    opts.ledger?.set(opts.toolUseId, {
      query: opts.query, assistantId: opts.assistantId, scopes: opts.scopes,
      isExternalGroup: opts.isExternalGroup, headerStatsSuffix: opts.headerStatsSuffix,
      meshLines: opts.meshLines, memoEntries: opts.memoRecalled.entries,
    });
  }
  const lines = [...opts.meshLines, ...opts.memoRecalled.lines];
  return { out: `联想到 ${lines.length} 条记忆（${opts.headerStatsSuffix}）：\n${lines.join("\n")}`, step: "联想回忆了相关记忆" };
}

export function recallAuthorizedMemosForTurn(opts: {
  memoStore: AssistantMemoStore;
  query: string;
  scopes?: readonly string[];
  assistantId?: string;
  isExternalGroup?: boolean;
  nowMs: number;
  limit: number;
  seenMemoVersions?: Map<string, number>;
}): { lines: string[]; entries: RecallToolMemoEntry[]; firstFact?: string } {
  if (!isOwnerMemoryTurn(opts.scopes, opts.isExternalGroup)) return { lines: [], entries: [] };

  const assistantId = (opts.assistantId || "main").trim();
  const projectScope = resolveProjectScope(opts.scopes);
  const authorized = opts.memoStore.listReferenceableForAssistant({
    assistantId,
    projectId: projectScope,
    nowMs: opts.nowMs,
    isExternalGroup: false,
    speakerRole: "owner",
    limit: 100_000,
  });
  if (authorized.length === 0) return { lines: [], entries: [] };

  const q = opts.query.trim();
  if (!q) return { lines: [], entries: [] };

  const recordSeen = (m: AssistantMemoRecord) => {
    if (opts.seenMemoVersions && !opts.seenMemoVersions.has(m.id)) {
      opts.seenMemoVersions.set(m.id, m.version);
    }
  };

  const explicitId = extractExplicitMemoId(q) ?? (authorized.some((m) => m.id === q) ? q : null);
  if (explicitId) {
    const target = authorized.find((m) => m.id === explicitId);
    if (!target) return { lines: [], entries: [] };
    recordSeen(target);
    const cleanQuery = q.replace(MEMO_ID_RE, "").trim();
    const line = formatMemoRecallLine(opts.memoStore, target, cleanQuery, DIRECT_LOOKUP_MAX_CHARS);
    return {
      lines: [line],
      entries: [{ memoId: target.id, version: target.version, maxChars: DIRECT_LOOKUP_MAX_CHARS, line }],
      firstFact: opts.memoStore.projectContentForAi(target),
    };
  }

  const matched = selectAssistantReferenceableMemos(authorized, {
    assistantId,
    projectId: projectScope,
    nowMs: opts.nowMs,
    isExternalGroup: false,
    speakerRole: "owner",
    query: q,
    limit: Math.max(1, Math.min(opts.limit, 10)),
    strictQueryMatch: true,
  });
  const ranked = matched.length > 0
    ? matched
    : searchAssistantMemos(authorized, q, { assistantId, deletedOnly: false })
        .sort((a, b) => b.score - a.score || resolveAssistantMemoFactTime(b.memo, q) - resolveAssistantMemoFactTime(a.memo, q))
        .map((h) => h.memo);

  const capped = ranked.slice(0, Math.max(1, Math.min(opts.limit, 10)));
  if (capped.length === 0) return { lines: [], entries: [] };
  for (const m of capped) recordSeen(m);
  const entries: RecallToolMemoEntry[] = capped.map((m) => ({
    memoId: m.id,
    version: m.version,
    maxChars: TOPIC_LOOKUP_MAX_CHARS,
    line: formatMemoRecallLine(opts.memoStore, m, q, TOPIC_LOOKUP_MAX_CHARS),
  }));
  return {
    lines: entries.map((e) => e.line),
    entries,
    firstFact: capped[0] ? opts.memoStore.projectContentForAi(capped[0]) : undefined,
  };
}

/**
 * Re-projects recorded `recall_memories` `tool_result` blocks in `messages` by `(tool_use_id, memoId, version)`
 * immediately before subsequent model calls or context compaction:
 * - Edited memos re-project to their live version (never repeating superseded text).
 * - Disabled / deleted / expired / out-of-scope memos are dropped cleanly (never re-sent).
 * - Untouched memos, non-memo mesh lines, user messages, assistant messages, and write-tool results remain intact.
 */
export function reprojectRecallToolMessages<TMessage extends { role: string; content: unknown }>(
  messages: TMessage[],
  ledger: ReadonlyMap<string, RecallToolProjection>,
  memoStore: AssistantMemoStore,
  nowMs: number,
): TMessage[] {
  if (ledger.size === 0 || messages.length === 0) return messages;
  const authCache = new Map<string, Map<string, AssistantMemoRecord>>();
  const getAuthById = (proj: RecallToolProjection): Map<string, AssistantMemoRecord> => {
    const scopeKey = `${proj.assistantId}\0${resolveProjectScope(proj.scopes) ?? ""}\0${proj.isExternalGroup ? "1" : "0"}`;
    const cached = authCache.get(scopeKey);
    if (cached) return cached;
    const map = new Map<string, AssistantMemoRecord>();
    if (isOwnerMemoryTurn(proj.scopes, proj.isExternalGroup)) {
      const list = memoStore.listReferenceableForAssistant({
        assistantId: proj.assistantId,
        projectId: resolveProjectScope(proj.scopes),
        nowMs,
        isExternalGroup: false,
        speakerRole: "owner",
        limit: 100_000,
      });
      for (const m of list) map.set(m.id, m);
    }
    authCache.set(scopeKey, map);
    return map;
  };

  let changedAnyMsg = false;
  const nextMessages = messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    let changedMsg = false;
    const nextBlocks = (msg.content as Array<Record<string, unknown>>).map((block) => {
      if (!block || block.type !== "tool_result" || typeof block.tool_use_id !== "string" || typeof block.content !== "string") {
        return block;
      }
      const proj = ledger.get(block.tool_use_id);
      if (!proj || proj.memoEntries.length === 0) return block;
      const authById = getAuthById(proj);
      const nextMemoLines: string[] = [];
      for (const entry of proj.memoEntries) {
        const live = authById.get(entry.memoId);
        if (!live) continue;
        const cleanQuery = entry.maxChars === DIRECT_LOOKUP_MAX_CHARS ? proj.query.replace(MEMO_ID_RE, "").trim() : proj.query;
        nextMemoLines.push(formatMemoRecallLine(memoStore, live, cleanQuery, entry.maxChars));
      }
      const allLines = [...proj.meshLines, ...nextMemoLines];
      const rawNext = allLines.length === 0
        ? "此前联想到的备忘录已更新、停用、删除或过期，当前无有效条目可继续引用。"
        : `联想到 ${allLines.length} 条记忆（${proj.headerStatsSuffix}）：\n${allLines.join("\n")}`;
      const clipped = clipCodePoints(rawNext, 6000);
      if (clipped === block.content) return block;
      changedMsg = true;
      return { ...block, content: clipped };
    });
    if (!changedMsg) return msg;
    changedAnyMsg = true;
    return { ...msg, content: nextBlocks };
  });
  return changedAnyMsg ? nextMessages : messages;
}
