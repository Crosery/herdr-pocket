/**
 * Hostd AI Browser incremental word-level Myers snapshot diffing, same-generation
 * `referenceFloor` + element-identity validation, and safety-gated tool-input repair.
 *
 * Invariants:
 * - Lossless word-level Myers O((N+M)D) diff emits bounded `{ added, changed, removed, textChanges }`
 *   capped at `MAX_SNAPSHOT_DIFF_ENTRIES = 600`, never truncates leading `@eN` refs, includes
 *   baseline `snapshotId` + `diff:false` guidance, enforces O(1) pair-budget guardrails against
 *   quadratic DoS, and automatically falls back to full snapshot when diff >= full.
 * - `referenceFloor` allows same-generation refs only when `suppliedSeq >= referenceFloorSeq`,
 *   the `@eN` element identity signature matches across snapshots, and live DOM confirms it is
 *   connected; strictly preserves `s<seq>:g<gen>` and returns `STALE_REF` on element shift or
 *   cross-`documentGeneration` transitions.
 * - `repairBrowserToolInput()` repairs benign model slips (`e12 -> @e12`, field aliases, and
 *   benign `batch.actions[]`) while hard-disabling repair on all auth, credential, payment,
 *   confirmation, and human-takeover contexts (including nested `batch.actions[]`).
 */

export const MAX_SNAPSHOT_DIFF_ENTRIES = 600;
const MAX_MYERS_WORD_TOKENS = 512;
const MAX_MYERS_WORD_DISTANCE = 192;
const MAX_MYERS_LINE_COUNT = 800;
const MAX_MYERS_LINE_DISTANCE = 320;
const MAX_HUNK_PAIR_BUDGET = 12_000;
const MIN_PROSE_PAIR_OVERLAP = 0.25;
const MAX_UNCHANGED_CONTEXT_CHARS = 48;
const MAX_RETAINED_SNAPSHOT_SEQ_MAPS = 16;

const REF_TARGET_RE = /^(?:@e?\d+|ref=\d+)$/i;
const REPAIRABLE_REF_RE = /^(?:@?e(\d+)|ref[:=]e?(\d+))$/i;
const SNAPSHOT_ID_RE = /^s(\d+):g(\d+)$/;
const SNAPSHOT_LINE_REF_RE = /^(@e\d+)\s/;
/** Lossless word/symbol/CJK tokenizer: `-` sits at end of classes so no character range is formed. */
const WORD_TOKEN_RE = /[A-Za-z0-9_@#.:/-]+|[\u3400-\u9fff]|[^\sA-Za-z0-9_@#.:/\u3400-\u9fff-]|\s+/g;

const SENSITIVE_AUTH_RE =
  /(?:login|log[-_ ]?in|sign[-_ ]?in|signin|sign[-_ ]?on|oauth|sso|saml|mfa|2fa|totp|otp|passkey|webauthn|captcha|turnstile|recaptcha|hcaptcha|geetest|(?<![a-z])auth(?!or\b))|登录|登陆|认证|授权|验证码|短信码|动态码|双因素|二次验证|人机验证/i;
const SENSITIVE_CREDENTIAL_RE =
  /(?:password|passwd|pwd|passcode|userpass|(?<![a-z])pass(?![a-z])|pin[-_ ]?code|secret|credential|api[-_ ]?key|token|bearer|private[-_ ]?key|seed[-_ ]?phrase|mnemonic|(?<![a-z])cv[vc](?![a-z])|security[-_ ]?code)|密码|口令|凭据|凭证|私钥|助记词|安全码|卡密/i;
const SENSITIVE_PAYMENT_RE =
  /(?:paynow|payment|checkout|check[-_ ]?out|billing|purchase|buy[-_ ]?now|place[-_ ]?order|transfer|withdraw|deposit|remit|wallet|credit[-_ ]?card|debit[-_ ]?card|bank[-_ ]?account|alipay|wechat[-_ ]?pay|stripe|paypal|(?<![a-z])pay(?!load\b)[a-z0-9]*|(?<![a-z])wire(?![a-z])|confirm)|支付|付款|结账|结算|确认下单|提交订单|立即购买|确认购买|收银台|扣款|转账|汇款|提现|充值|银行卡|信用卡|钱包/i;
const SENSITIVE_TAKEOVER_RE =
  /(?:takeover|take[-_ ]?over|handoff|hand[-_ ]?off|manual[-_ ]?intervention|human[-_ ]?confirm|human[-_ ]?verify)|人工接管|手动接管|接管|人工介入|手动登录|人工确认/i;
const SENSITIVE_BROWSER_OPS = new Set(["handoff", "resume", "takeover", "cookies", "import_cookies"]);
const ELEMENT_INTERACTION_OPS = new Set(["click", "dblclick", "hover", "fill", "type", "press"]);
const TARGET_ALIAS_KEYS = ["target", "ref", "selector", "element", "elementRef", "targetRef"] as const;
const SENSITIVE_PROBE_KEYS = [
  "url", ...TARGET_ALIAS_KEYS, "label", "reason", "name", "field", "purpose", "text", "value", "placeholder", "ariaLabel",
] as const;

export interface WordDiffSpan { op: "equal" | "del" | "ins"; text: string }
export interface SnapshotChangedLine { before: string; after: string; ref?: string; wordDiff: string; spans: WordDiffSpan[] }
export type SnapshotFallbackReason =
  | "first_capture"
  | "options_changed"
  | "generation_changed"
  | "explicit_full"
  | "diff_not_smaller"
  | "empty_prev";

export interface SnapshotDiffResult {
  mode: "diff" | "full";
  text: string;
  added: string[];
  changed: SnapshotChangedLine[];
  removed: string[];
  textChanges: SnapshotChangedLine[];
  totalChanges: number;
  capped: boolean;
  fullBytes: number;
  outputBytes: number;
  bytesSaved: number;
  reductionRatio: number;
  baselineSnapshotId?: string;
  fallbackReason?: SnapshotFallbackReason;
}

export interface ComputeSnapshotDiffInput {
  prevLines?: string[];
  nextLines: string[];
  fullText: string;
  baselineSnapshotId?: string;
  diffFlag?: boolean;
  autoDiff?: boolean;
  optionsMatched: boolean;
  generationMatched: boolean;
  maxEntries?: number;
}

export interface ParsedSnapshotId { seq: number; gen: number }

export interface ReferenceFloorPageState {
  snapshotId?: string;
  snapshotSeq: number;
  documentGeneration: number;
  referenceFloorSeq: number;
  liveRefIds?: ReadonlySet<string>;
  liveRefSignatures?: ReadonlyMap<string, string>;
  refSignaturesBySeq?: ReadonlyMap<number, ReadonlyMap<string, string>>;
}

export interface ReferenceFloorValidationResult {
  ok: boolean;
  stale: boolean;
  needsLiveDomVerify: boolean;
  normalizedRef?: string;
  expectedSignature?: string;
  reason?: string;
}

export interface BrowserInputRepairContext {
  pageUrl?: string;
  pageTitle?: string;
  authBlackout?: boolean;
  ownership?: string;
  handoffReason?: string;
  targetLabel?: string;
  snapshotLines?: readonly string[];
}

export interface BrowserInputRepairResult {
  input: Record<string, unknown>;
  repaired: boolean;
  repairs: string[];
  blockedForSafety: boolean;
  safetyReason?: string;
}

export function isRefTarget(target?: string): boolean {
  return Boolean(target && REF_TARGET_RE.test(target.trim()));
}

export function normalizeCanonicalRef(target?: string): string | undefined {
  if (!target) return undefined;
  const trimmed = target.trim();
  const atMatch = /^@e?(\d+)$/i.exec(trimmed);
  if (atMatch) return `@e${atMatch[1]}`;
  const refMatch = /^ref=(\d+)$/i.exec(trimmed);
  return refMatch ? `@e${refMatch[1]}` : undefined;
}

export function parseSnapshotId(raw?: string): ParsedSnapshotId | null {
  if (!raw) return null;
  const match = SNAPSHOT_ID_RE.exec(raw.trim());
  if (!match) return null;
  const seq = Number(match[1]);
  const gen = Number(match[2]);
  return Number.isSafeInteger(seq) && Number.isSafeInteger(gen) && seq >= 0 && gen >= 1 ? { seq, gen } : null;
}

/** Canonicalizes a snapshot `@eN ...` line into a stable element identity signature (excluding coords/live value). */
export function snapshotLineIdentitySignature(line: string): string | undefined {
  const m = /^@e\d+\s+(.+)$/.exec(line.trim());
  if (!m?.[1]) return undefined;
  return m[1]
    .replace(/\s+\[-?\d+,-?\d+\]$/, "")
    .replace(/\s+value="(?:[^"\\]|\\.)*"/g, "")
    .trim();
}

export function extractSnapshotRefSignatures(lines: readonly string[]): Map<string, string> {
  const sigs = new Map<string, string>();
  for (const line of lines) {
    const m = SNAPSHOT_LINE_REF_RE.exec(line);
    if (!m?.[1]) continue;
    const sig = snapshotLineIdentitySignature(line);
    if (sig) sigs.set(m[1].toLowerCase(), sig);
  }
  return sigs;
}

export function extractSnapshotRefIds(lines: readonly string[]): Set<string> {
  return new Set(extractSnapshotRefSignatures(lines).keys());
}

/** Records a snapshot's `@eN -> identity signature` map in bounded per-generation history on the page. */
export function recordSnapshotRefState(
  pg: {
    liveRefIds?: Set<string>;
    liveRefSignatures?: Map<string, string>;
    refSignaturesBySeq?: Map<number, Map<string, string>>;
  },
  seq: number,
  lines: readonly string[],
): void {
  const sigs = extractSnapshotRefSignatures(lines);
  pg.liveRefSignatures = sigs;
  pg.liveRefIds = new Set(sigs.keys());
  const bySeq = (pg.refSignaturesBySeq ??= new Map());
  bySeq.set(seq, sigs);
  while (bySeq.size > MAX_RETAINED_SNAPSHOT_SEQ_MAPS) {
    const oldest = bySeq.keys().next().value;
    if (oldest === undefined) break;
    bySeq.delete(oldest);
  }
}

/** Extracts the first non-empty target/alias string across all target alias keys (skipping `""`). */
export function extractCandidateRefValue(input: Record<string, unknown>): string | undefined {
  for (const key of TARGET_ALIAS_KEYS) {
    const val = input[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

/** Looks up the last snapshot description line for a candidate `@eN` / `eN` ref to enrich safety gating. */
export function findSnapshotLineForRef(lines: readonly string[] | undefined, rawRef: unknown): string | undefined {
  if (!lines?.length || typeof rawRef !== "string") return undefined;
  const match = REPAIRABLE_REF_RE.exec(rawRef.trim());
  const num = match?.[1] ?? match?.[2];
  if (!num) return undefined;
  const prefix = `@e${num} `;
  return lines.find((line) => line.startsWith(prefix));
}

/** Verifies whether a live `describeTarget` result still matches a snapshot identity signature `[role] "name"`. */
export function liveTargetMatchesSignature(
  desc: { found?: boolean; role?: string; name?: string } | null | undefined,
  expectedSignature: string | undefined,
): boolean {
  if (!desc?.found) return false;
  if (!expectedSignature) return true;
  const m = /^\[([^\]]+)\]\s+"((?:[^"\\]|\\.)*)"/.exec(expectedSignature);
  if (!m) return true;
  const expRole = m[1]!.toLowerCase();
  let expName = m[2]!;
  try { expName = JSON.parse(`"${expName}"`) as string; } catch { /* keep raw */ }
  const liveRole = String(desc.role ?? "").toLowerCase();
  const liveName = String(desc.name ?? "");
  return liveRole === expRole && liveName === expName;
}

/**
 * Validates `snapshotId` against `documentGeneration`, `referenceFloorSeq`, live ref table,
 * and per-snapshot element identity signatures to prevent same-generation element-shift mis-clicks.
 */
export function validateSnapshotReference(
  pg: ReferenceFloorPageState,
  suppliedSnapshotId: string | undefined,
  target: string | undefined,
): ReferenceFloorValidationResult {
  if (!suppliedSnapshotId || !isRefTarget(target)) {
    return { ok: true, stale: false, needsLiveDomVerify: false };
  }
  const supplied = suppliedSnapshotId.trim();
  const normRef = normalizeCanonicalRef(target);
  const parsed = parseSnapshotId(supplied);
  const stale = (reason: string): ReferenceFloorValidationResult => ({
    ok: false, stale: true, needsLiveDomVerify: false, normalizedRef: normRef, reason,
  });

  if (!parsed) {
    const genMatch = /:g(\d+)$/.exec(supplied);
    const suppliedGen = genMatch ? Number(genMatch[1]) : null;
    if ((suppliedGen !== null && suppliedGen !== pg.documentGeneration) || pg.snapshotId !== supplied) {
      return stale(`快照代次已过期（传入 ${supplied}，当前 ${pg.snapshotId ?? `g${pg.documentGeneration}`}），请先重新 snapshot 再操作`);
    }
    return { ok: true, stale: false, needsLiveDomVerify: false, normalizedRef: normRef };
  }
  if (parsed.gen !== pg.documentGeneration) {
    return stale(`快照代次已过期（传入 ${supplied}，当前 ${pg.snapshotId ?? `g${pg.documentGeneration}`}），请先重新 snapshot 再操作`);
  }
  if (parsed.seq < pg.referenceFloorSeq || parsed.seq > pg.snapshotSeq) {
    return stale(`快照引用已低于有效下限（传入 ${supplied}，当前下限 s${pg.referenceFloorSeq}:g${pg.documentGeneration}），请先重新 snapshot 再操作`);
  }
  if (normRef && pg.liveRefIds && !pg.liveRefIds.has(normRef)) {
    return stale(`引用 ${normRef} 已不在当前存活 DOM 表中（传入 ${supplied}，当前 ${pg.snapshotId ?? `g${pg.documentGeneration}`}），请先重新 snapshot 再操作`);
  }

  const isExactCurrent = pg.snapshotId === supplied;
  const curSig = normRef ? pg.liveRefSignatures?.get(normRef) : undefined;
  if (!isExactCurrent && normRef && pg.refSignaturesBySeq) {
    const prevSig = pg.refSignaturesBySeq.get(parsed.seq)?.get(normRef);
    if (!prevSig || !curSig || prevSig !== curSig) {
      return stale(`引用 ${normRef} 对应元素已在同代次页面中发生位移或变更（传入 ${supplied}，当前 ${pg.snapshotId ?? `g${pg.documentGeneration}`}），请先重新 snapshot 再操作`);
    }
  }
  return { ok: true, stale: false, needsLiveDomVerify: !isExactCurrent, normalizedRef: normRef, expectedSignature: curSig };
}

// ---------------------------------------------------------------------------
// Eugene Myers O((N+M)D) Shortest Edit Script (Tokens & Lines)
// ---------------------------------------------------------------------------

interface MyersOp<T> { op: "equal" | "del" | "ins"; item: T }

function myersDiffSequence<T>(a: readonly T[], b: readonly T[], maxD: number): MyersOp<T>[] | null {
  const n = a.length;
  const m = b.length;
  if (n === 0) return b.map((item) => ({ op: "ins", item }));
  if (m === 0) return a.map((item) => ({ op: "del", item }));
  const maxLimit = Math.min(n + m, maxD);
  const offset = maxLimit;
  const v = new Int32Array(2 * maxLimit + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= maxLimit; d += 1) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
        ? v[offset + k + 1]!
        : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrackMyers(a, b, trace, offset, d);
    }
  }
  return null;
}

function backtrackMyers<T>(a: readonly T[], b: readonly T[], trace: Int32Array[], offset: number, finalD: number): MyersOp<T>[] {
  const ops: MyersOp<T>[] = [];
  let x = a.length;
  let y = b.length;
  for (let d = finalD; d > 0; d -= 1) {
    const v = trace[d]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? k + 1 : k - 1;
    const prevX = v[offset + prevK]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { ops.push({ op: "equal", item: a[--x]! }); y -= 1; }
    if (x === prevX) ops.push({ op: "ins", item: b[--y]! });
    else ops.push({ op: "del", item: a[--x]! });
  }
  while (x > 0 && y > 0) { ops.push({ op: "equal", item: a[--x]! }); y -= 1; }
  while (x > 0) ops.push({ op: "del", item: a[--x]! });
  while (y > 0) ops.push({ op: "ins", item: b[--y]! });
  return ops.reverse();
}

export function tokenizeWords(line: string): string[] {
  return line.match(WORD_TOKEN_RE) ?? [];
}

/** Computes a lossless word-level Myers diff, preserving leading `@eN ` refs from abbreviation. */
export function myersWordDiff(before: string, after: string): { spans: WordDiffSpan[]; formatted: string } {
  if (before === after) return { spans: [{ op: "equal", text: before }], formatted: before };
  const aTokens = tokenizeWords(before);
  const bTokens = tokenizeWords(after);
  const rawOps =
    aTokens.length <= MAX_MYERS_WORD_TOKENS && bTokens.length <= MAX_MYERS_WORD_TOKENS
      ? myersDiffSequence(aTokens, bTokens, MAX_MYERS_WORD_DISTANCE)
      : null;
  const spans: WordDiffSpan[] = [];
  if (!rawOps) {
    if (before) spans.push({ op: "del", text: before });
    if (after) spans.push({ op: "ins", text: after });
  } else {
    for (const step of rawOps) {
      const last = spans[spans.length - 1];
      if (last && last.op === step.op) last.text += step.item;
      else spans.push({ op: step.op, text: step.item });
    }
  }
  const formatted = spans
    .map((sp, idx) => {
      if (sp.op === "del") return `[-${sp.text}-]`;
      if (sp.op === "ins") return `{+${sp.text}+}`;
      if (sp.text.length > MAX_UNCHANGED_CONTEXT_CHARS) {
        const half = Math.floor(MAX_UNCHANGED_CONTEXT_CHARS / 2);
        if (idx === 0) {
          const refPrefix = SNAPSHOT_LINE_REF_RE.exec(sp.text)?.[0] ?? "";
          if (refPrefix) {
            const tailBudget = Math.max(8, half - refPrefix.length);
            return `${refPrefix}…${sp.text.slice(-tailBudget)}`;
          }
          return `…${sp.text.slice(-half)}`;
        }
        if (idx === spans.length - 1) return `${sp.text.slice(0, half)}…`;
        const edge = Math.floor(MAX_UNCHANGED_CONTEXT_CHARS / 3);
        return `${sp.text.slice(0, edge)}…${sp.text.slice(-edge)}`;
      }
      return sp.text;
    })
    .join("");
  return { spans, formatted };
}

function splitHeaderAndBody(lines: readonly string[]): { header: string[]; body: string[] } {
  const header: string[] = [];
  let idx = 0;
  while (idx < lines.length && idx < 3) {
    const line = lines[idx]!;
    if (line.startsWith("Title: ") || line.startsWith("URL: ") || line.startsWith("Notice: ")) {
      header.push(line);
      idx += 1;
    } else break;
  }
  return { header, body: lines.slice(idx) };
}

function isReadableLine(line: string): boolean {
  return line.startsWith("- ") && !SNAPSHOT_LINE_REF_RE.test(line);
}

function buildTokenSet(line: string): Set<string> {
  const set = new Set<string>();
  for (const tok of tokenizeWords(line)) {
    const clean = tok.trim().toLowerCase();
    if (clean) set.add(clean);
  }
  return set;
}

function tokenSetOverlap(sa: Set<string>, sb: Set<string>): number {
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  const [small, large] = sa.size <= sb.size ? [sa, sb] : [sb, sa];
  for (const w of small) if (large.has(w)) shared += 1;
  return shared / Math.max(sa.size, sb.size);
}

function makeFullResult(
  fullText: string,
  fallbackReason: SnapshotFallbackReason,
  baselineSnapshotId?: string,
  counts?: { added: string[]; changed: SnapshotChangedLine[]; removed: string[]; textChanges: SnapshotChangedLine[]; capped: boolean },
): SnapshotDiffResult {
  const fullBytes = Buffer.byteLength(fullText, "utf8");
  const added = counts?.added ?? [];
  const changed = counts?.changed ?? [];
  const removed = counts?.removed ?? [];
  const textChanges = counts?.textChanges ?? [];
  return {
    mode: "full",
    text: fullText,
    added,
    changed,
    removed,
    textChanges,
    totalChanges: added.length + changed.length + removed.length + textChanges.length,
    capped: counts?.capped ?? false,
    fullBytes,
    outputBytes: fullBytes,
    bytesSaved: 0,
    reductionRatio: 0,
    ...(baselineSnapshotId ? { baselineSnapshotId } : {}),
    fallbackReason,
  };
}

/** Computes a bounded word-level Myers snapshot diff with O(1) pair-budget guardrails and automatic full fallback. */
export function computeSnapshotDiff(input: ComputeSnapshotDiffInput): SnapshotDiffResult {
  const { prevLines, nextLines, fullText, baselineSnapshotId, diffFlag, autoDiff = true, optionsMatched, generationMatched } = input;
  const maxEntries = Math.max(1, Math.min(MAX_SNAPSHOT_DIFF_ENTRIES, Math.floor(input.maxEntries ?? MAX_SNAPSHOT_DIFF_ENTRIES)));
  const shouldDiff = diffFlag === false ? false : diffFlag === true ? true : autoDiff;
  if (!shouldDiff) return makeFullResult(fullText, "explicit_full", baselineSnapshotId);
  if (!generationMatched) return makeFullResult(fullText, "generation_changed", baselineSnapshotId);
  if (!optionsMatched) return makeFullResult(fullText, "options_changed", baselineSnapshotId);
  if (!prevLines) return makeFullResult(fullText, "first_capture", baselineSnapshotId);
  if (prevLines.length === 0) return makeFullResult(fullText, "empty_prev", baselineSnapshotId);

  const prevSplit = splitHeaderAndBody(prevLines);
  const nextSplit = splitHeaderAndBody(nextLines);
  const added: string[] = [];
  const changed: SnapshotChangedLine[] = [];
  const removed: string[] = [];
  const textChanges: SnapshotChangedLine[] = [];
  let remaining = maxEntries;
  let capped = false;
  const take = (): boolean => (remaining > 0 ? ((remaining -= 1), true) : ((capped = true), false));

  const prevTitle = prevSplit.header.find((l) => l.startsWith("Title: "));
  const nextTitle = nextSplit.header.find((l) => l.startsWith("Title: "));
  if (prevTitle && nextTitle && prevTitle !== nextTitle && take()) {
    const wd = myersWordDiff(prevTitle, nextTitle);
    textChanges.push({ before: prevTitle, after: nextTitle, wordDiff: wd.formatted, spans: wd.spans });
  }

  const processHunk = (dels: string[], ins: string[]) => {
    if ((!dels.length && !ins.length) || remaining <= 0) {
      if (dels.length || ins.length) capped = true;
      return;
    }
    const usedDel = new Set<number>();
    const usedIns = new Set<number>();
    const delByRef = new Map<string, number>();
    for (let i = 0; i < dels.length; i += 1) {
      const ref = SNAPSHOT_LINE_REF_RE.exec(dels[i]!)?.[1]?.toLowerCase();
      if (ref && !delByRef.has(ref)) delByRef.set(ref, i);
    }
    for (let j = 0; j < ins.length; j += 1) {
      if (remaining <= 0) { capped = true; break; }
      const ref = SNAPSHOT_LINE_REF_RE.exec(ins[j]!)?.[1]?.toLowerCase();
      const di = ref ? delByRef.get(ref) : undefined;
      if (ref && di !== undefined && !usedDel.has(di)) {
        usedDel.add(di);
        usedIns.add(j);
        if (take()) {
          const wd = myersWordDiff(dels[di]!, ins[j]!);
          changed.push({ before: dels[di]!, after: ins[j]!, ref, wordDiff: wd.formatted, spans: wd.spans });
        }
      }
    }

    // Pass 2: pre-cached token sets within strict O(MAX_HUNK_PAIR_BUDGET) pair guardrail (eliminates O(N^2*W) DoS).
    if (remaining > 0) {
      const remDels: number[] = [];
      const remIns: number[] = [];
      for (let i = 0; i < dels.length; i += 1) if (!usedDel.has(i)) remDels.push(i);
      for (let j = 0; j < ins.length; j += 1) if (!usedIns.has(j)) remIns.push(j);
      if (remDels.length > 0 && remIns.length > 0 && remDels.length * remIns.length <= MAX_HUNK_PAIR_BUDGET) {
        const delSets = new Map<number, Set<string>>();
        const delReadable = new Map<number, boolean>();
        for (const i of remDels) {
          delSets.set(i, buildTokenSet(dels[i]!));
          delReadable.set(i, isReadableLine(dels[i]!));
        }
        for (const j of remIns) {
          if (remaining <= 0) { capped = true; break; }
          const after = ins[j]!;
          const afterReadable = isReadableLine(after);
          const insSet = buildTokenSet(after);
          let bestIdx = -1;
          let bestScore = MIN_PROSE_PAIR_OVERLAP;
          for (const i of remDels) {
            if (usedDel.has(i) || delReadable.get(i) !== afterReadable) continue;
            const score = tokenSetOverlap(delSets.get(i)!, insSet);
            if (score >= bestScore) { bestScore = score; bestIdx = i; }
          }
          if (bestIdx >= 0) {
            usedDel.add(bestIdx);
            usedIns.add(j);
            if (take()) {
              const wd = myersWordDiff(dels[bestIdx]!, after);
              const ref = SNAPSHOT_LINE_REF_RE.exec(after)?.[1]?.toLowerCase();
              const entry: SnapshotChangedLine = { before: dels[bestIdx]!, after, ...(ref ? { ref } : {}), wordDiff: wd.formatted, spans: wd.spans };
              if (afterReadable) textChanges.push(entry);
              else changed.push(entry);
            }
          }
        }
      }
    }

    for (let i = 0; i < dels.length; i += 1) {
      if (usedDel.has(i)) continue;
      if (!take()) break;
      removed.push(dels[i]!);
    }
    for (let j = 0; j < ins.length; j += 1) {
      if (usedIns.has(j)) continue;
      if (!take()) break;
      added.push(ins[j]!);
    }
  };

  const lineOps =
    prevSplit.body.length <= MAX_MYERS_LINE_COUNT && nextSplit.body.length <= MAX_MYERS_LINE_COUNT
      ? myersDiffSequence(prevSplit.body, nextSplit.body, MAX_MYERS_LINE_DISTANCE)
      : null;

  if (lineOps) {
    let delBuf: string[] = [];
    let insBuf: string[] = [];
    for (const step of lineOps) {
      if (step.op === "equal") {
        if (delBuf.length || insBuf.length) { processHunk(delBuf, insBuf); delBuf = []; insBuf = []; }
      } else if (step.op === "del") delBuf.push(step.item);
      else insBuf.push(step.item);
    }
    if (delBuf.length || insBuf.length) processHunk(delBuf, insBuf);
  } else {
    const subtract = (src: string[], other: string[]): string[] => {
      const counts = new Map<string, number>();
      for (const l of other) counts.set(l, (counts.get(l) ?? 0) + 1);
      const only: string[] = [];
      for (const l of src) {
        const c = counts.get(l) ?? 0;
        if (c > 0) counts.set(l, c - 1);
        else only.push(l);
      }
      return only;
    };
    processHunk(subtract(prevSplit.body, nextSplit.body), subtract(nextSplit.body, prevSplit.body));
  }

  const totalChanges = added.length + changed.length + removed.length + textChanges.length;
  const baseLabel = baselineSnapshotId ?? "prev";
  const diffLines: string[] = [...(nextSplit.header.length ? nextSplit.header : nextLines.slice(0, 2))];
  if (totalChanges === 0) {
    diffLines.push(`--- diff vs ${baseLabel} (unchanged, 0 changes; unlisted @e refs remain valid; pass diff:false for full snapshot) ---`);
  } else {
    const capNote = capped ? `, capped at ${maxEntries}` : "";
    diffLines.push(`--- diff vs ${baseLabel} (+${added.length} / ~${changed.length} / -${removed.length} / ~text:${textChanges.length}${capNote}; unlisted @e refs remain valid; pass diff:false for full snapshot) ---`);
    for (const line of removed) diffLines.push(`- ${line}`);
    for (const entry of changed) diffLines.push(`~ ${entry.wordDiff}`);
    for (const entry of textChanges) diffLines.push(`~T ${entry.wordDiff}`);
    for (const line of added) diffLines.push(`+ ${line}`);
    if (capped) diffLines.push(`[diff capped at ${maxEntries} entries; pass diff:false for full snapshot]`);
  }

  const diffText = diffLines.join("\n");
  const fullBytes = Buffer.byteLength(fullText, "utf8");
  const diffBytes = Buffer.byteLength(diffText, "utf8");
  if (diffBytes >= fullBytes) {
    return makeFullResult(fullText, "diff_not_smaller", baselineSnapshotId, { added, changed, removed, textChanges, capped });
  }
  const bytesSaved = fullBytes - diffBytes;
  return {
    mode: "diff",
    text: diffText,
    added,
    changed,
    removed,
    textChanges,
    totalChanges,
    capped,
    fullBytes,
    outputBytes: diffBytes,
    bytesSaved,
    reductionRatio: fullBytes > 0 ? bytesSaved / fullBytes : 0,
    ...(baselineSnapshotId ? { baselineSnapshotId } : {}),
  };
}

export function diffSnapshotLines(prev: string[] | undefined, next: string[]): string {
  return computeSnapshotDiff({
    prevLines: prev, nextLines: next, fullText: next.join("\n"), diffFlag: true, optionsMatched: true, generationMatched: true,
  }).text;
}

// ---------------------------------------------------------------------------
// Safety-Gated Tool Input Repair
// ---------------------------------------------------------------------------

function splitCamelAndSeparators(raw: string): string {
  return raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
}

function classifySensitiveText(text: string): string | null {
  if (SENSITIVE_TAKEOVER_RE.test(text)) return "sensitive_takeover";
  if (SENSITIVE_CREDENTIAL_RE.test(text)) return "sensitive_credential";
  if (SENSITIVE_PAYMENT_RE.test(text)) return "sensitive_payment";
  if (SENSITIVE_AUTH_RE.test(text)) return "sensitive_auth";
  return null;
}

function detectSensitiveContext(input: Record<string, unknown>, ctx?: BrowserInputRepairContext): string | null {
  const op = typeof input.op === "string" ? input.op.trim().toLowerCase() : "";
  if (SENSITIVE_BROWSER_OPS.has(op)) return `sensitive_op:${op}`;
  if (op === "wait" && input.waitKind === "human") return "sensitive_op:wait_human";
  if (input.privateAuth === true || input.ownerDelegatedResume === true || input.auth === "required") {
    return "sensitive_flag:auth_or_takeover";
  }
  if (ctx?.authBlackout === true) return "sensitive_context:auth_blackout";
  if (ctx?.ownership === "agentHandoff" || ctx?.ownership === "user") return `sensitive_context:ownership_${ctx.ownership}`;

  for (const key of Object.keys(input)) {
    if (input[key] === undefined || (key === "auth" && input[key] === "optional")) continue;
    if (classifySensitiveText(splitCamelAndSeparators(key))) return `sensitive_field:${key}`;
  }
  const probes: string[] = [];
  const pushStr = (v: unknown) => { if (typeof v === "string" && v.trim()) probes.push(splitCamelAndSeparators(v)); };
  for (const key of SENSITIVE_PROBE_KEYS) pushStr(input[key]);
  if (ctx) {
    pushStr(ctx.pageUrl);
    pushStr(ctx.pageTitle);
    pushStr(ctx.handoffReason);
    pushStr(ctx.targetLabel);
    if (!ctx.targetLabel && ctx.snapshotLines?.length) {
      pushStr(findSnapshotLineForRef(ctx.snapshotLines, extractCandidateRefValue(input)));
    }
  }
  for (const text of probes) {
    const reason = classifySensitiveText(text);
    if (reason) return reason;
  }
  return null;
}

function repairBareElementRef(raw: string): string | null {
  const match = REPAIRABLE_REF_RE.exec(raw.trim());
  const num = match?.[1] ?? match?.[2];
  if (!num) return null;
  const canonical = `@e${num}`;
  return canonical === raw ? null : canonical;
}

/**
 * Repairs benign model slips (`e12 -> @e12`, target aliases, `text -> value`, benign `batch.actions[]`)
 * while hard-disabling all repairs on login, auth, password, credential, payment, confirmation,
 * checkout, transfer, or human-takeover contexts (recursively across `batch.actions[]`).
 */
export function repairBrowserToolInput(
  rawInput: Record<string, unknown>,
  ctx?: BrowserInputRepairContext,
): BrowserInputRepairResult {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return { input: rawInput, repaired: false, repairs: [], blockedForSafety: false };
  }
  const safetyReason = detectSensitiveContext(rawInput, ctx);
  if (safetyReason) {
    return { input: rawInput, repaired: false, repairs: [], blockedForSafety: true, safetyReason };
  }

  const op = typeof rawInput.op === "string" ? rawInput.op.trim().toLowerCase() : "";
  const repairs: string[] = [];
  let next: Record<string, unknown> | null = null;
  const copy = () => (next ??= { ...rawInput });

  if (op === "batch" && Array.isArray(rawInput.actions)) {
    const repairedChildren: unknown[] = [];
    let anyChildRepaired = false;
    for (let i = 0; i < rawInput.actions.length; i += 1) {
      const child = rawInput.actions[i];
      if (!child || typeof child !== "object" || Array.isArray(child)) { repairedChildren.push(child); continue; }
      const childRec = child as Record<string, unknown>;
      const mergedChild: Record<string, unknown> = {
        ...(rawInput.privateAuth === true ? { privateAuth: true } : {}),
        ...(rawInput.auth !== undefined ? { auth: rawInput.auth } : {}),
        ...(rawInput.ownerDelegatedResume === true ? { ownerDelegatedResume: true } : {}),
        ...(childRec.label === undefined && typeof rawInput.label === "string" ? { label: rawInput.label } : {}),
        ...childRec,
      };
      const childRes = repairBrowserToolInput(mergedChild, { ...ctx, targetLabel: findSnapshotLineForRef(ctx?.snapshotLines, extractCandidateRefValue(childRec)) });
      if (childRes.blockedForSafety) {
        return { input: rawInput, repaired: false, repairs: [], blockedForSafety: true, safetyReason: `batch[${i}]:${childRes.safetyReason}` };
      }
      if (childRes.repaired) {
        anyChildRepaired = true;
        repairs.push(...childRes.repairs.map((r) => `batch[${i}]:${r}`));
        const cleaned: Record<string, unknown> = { ...childRes.input };
        for (const k of ["privateAuth", "auth", "ownerDelegatedResume", "label"] as const) if (childRec[k] === undefined) delete cleaned[k];
        repairedChildren.push(cleaned);
      } else repairedChildren.push(child);
    }
    if (anyChildRepaired) copy().actions = repairedChildren;
    return { input: next ?? rawInput, repaired: repairs.length > 0, repairs, blockedForSafety: false };
  }

  if (!(typeof rawInput.target === "string" && rawInput.target.trim().length > 0)) {
    for (const alias of ["ref", "selector", "element", "elementRef", "targetRef"] as const) {
      const candidate = rawInput[alias];
      if (typeof candidate !== "string" || !candidate.trim()) continue;
      const trimmed = candidate.trim();
      const fixedRef = repairBareElementRef(trimmed);
      if (alias !== "ref" && alias !== "selector" && fixedRef === null && !isRefTarget(trimmed)) continue;
      const out = copy();
      out.target = fixedRef ?? trimmed;
      delete out[alias];
      repairs.push(`alias:${alias}->target(${String(out.target)})`);
      break;
    }
  }

  const curTarget = (next ?? rawInput).target;
  if (typeof curTarget === "string" && curTarget.trim()) {
    const fixed = repairBareElementRef(curTarget);
    if (fixed) { copy().target = fixed; repairs.push(`ref:${curTarget}->${fixed}`); }
  }
  if ((op === "fill" || op === "type") && rawInput.value === undefined && typeof rawInput.text === "string") {
    const out = copy(); out.value = rawInput.text; delete out.text; repairs.push("alias:text->value");
  }

  if (op === "open" || op === "navigate") {
    if (typeof rawInput.url === "string") {
      const trimmed = rawInput.url.trim().replace(/^<(.+)>$/, "$1").trim();
      if (trimmed && trimmed !== rawInput.url) { copy().url = trimmed; repairs.push("trim:url"); }
    }
  }
  return { input: next ?? rawInput, repaired: repairs.length > 0, repairs, blockedForSafety: false };
}

function hasBlockedEmptyTargetAlias(rec: Record<string, unknown>): boolean {
  const op = typeof rec.op === "string" ? rec.op.trim().toLowerCase() : "";
  if (op === "batch" && Array.isArray(rec.actions)) {
    return rec.actions.some((a) => Boolean(a && typeof a === "object" && !Array.isArray(a) && hasBlockedEmptyTargetAlias(a as Record<string, unknown>)));
  }
  if (!ELEMENT_INTERACTION_OPS.has(op)) return false;
  if (typeof rec.target === "string" && rec.target.trim().length > 0) return false;
  if (typeof rec.x === "number" && Number.isFinite(rec.x) && typeof rec.y === "number" && Number.isFinite(rec.y)) return false;
  return Boolean(extractCandidateRefValue(rec));
}

/** Binds live page state into `repairBrowserToolInput` and fails closed if blocked repair leaves an empty target alias. */
export function repairActParamsWithLivePage<T>(
  rawParams: T,
  sp: { authBlackout?: boolean; ownership?: string; handoffReason?: string } | undefined,
  pg: { url?: string; title?: string; lastSnapshotLines?: string[] } | undefined,
  sess: { url?: string; title?: string } | undefined,
): T {
  const rawRec = rawParams as unknown as Record<string, unknown>;
  const res = repairBrowserToolInput(rawRec, {
    pageUrl: sess?.url || pg?.url, pageTitle: sess?.title || pg?.title,
    authBlackout: sp?.authBlackout, ownership: sp?.ownership, handoffReason: sp?.handoffReason,
    snapshotLines: pg?.lastSnapshotLines, targetLabel: findSnapshotLineForRef(pg?.lastSnapshotLines, extractCandidateRefValue(rawRec)),
  });
  if (res.blockedForSafety && hasBlockedEmptyTargetAlias(rawRec)) {
    const err = new Error(`敏感操作已禁止自动修复目标别名（${res.safetyReason ?? "safety"}），请显式提供合法的 target 后重试`) as Error & { code: string };
    err.code = "bad_request";
    throw err;
  }
  return res.input as unknown as T;
}
