/**
 * Hostd AI Browser incremental word-level Myers snapshot diffing, same-generation
 * `referenceFloor` validation, and safety-gated tool-input repair.
 *
 * Invariants:
 * - Word-level Myers O((N+M)D) diff emits bounded `{ added, changed, removed, textChanges }`
 *   capped at `MAX_SNAPSHOT_DIFF_ENTRIES = 600` and automatically falls back to full snapshot
 *   on first capture, option/generation change, explicit `diff: false`, or when diff >= full.
 * - `referenceFloor` allows same-generation refs when `suppliedSeq >= referenceFloorSeq` AND
 *   the target `@eN` exists in the live DOM ref table, strictly preserving `s<seq>:g<gen>`
 *   syntax and returning `STALE_REF` across `documentGeneration` bumps.
 * - `repairBrowserToolInput()` repairs benign model slips (`e12 -> @e12`, `ref`/`selector` -> `target`)
 *   while hard-disabling all repairs on login/auth/password/credential/payment/checkout/transfer/takeover.
 */

export const MAX_SNAPSHOT_DIFF_ENTRIES = 600;
const MAX_MYERS_WORD_TOKENS = 512;
const MAX_MYERS_WORD_DISTANCE = 192;
const MAX_MYERS_LINE_COUNT = 800;
const MAX_MYERS_LINE_DISTANCE = 320;
const MIN_PROSE_PAIR_OVERLAP = 0.25;
const MAX_UNCHANGED_CONTEXT_CHARS = 48;

const REF_TARGET_RE = /^(?:@e?\d+|ref=\d+)$/i;
const REPAIRABLE_REF_RE = /^(?:@?e(\d+)|ref[:=]e?(\d+))$/i;
const SNAPSHOT_ID_RE = /^s(\d+):g(\d+)$/;
const SNAPSHOT_LINE_REF_RE = /^(@e\d+)\s/;
const WORD_TOKEN_RE = /[A-Za-z0-9_@#.:/-]+|[\u3400-\u9fff]|[^\sA-Za-z0-9_@#.:/-\u3400-\u9fff]+|\s+/g;

const SENSITIVE_AUTH_RE =
  /\b(?:login|log[-_ ]?in|sign[-_ ]?in|signin|sign[-_ ]?on|auth|authenticate|oauth|sso|saml|mfa|2fa|totp|otp|passkey|webauthn|captcha|turnstile|recaptcha|hcaptcha|geetest)\b|登录|登陆|身份认证|授权登录|验证码|短信码|动态码|双因素|二次验证|人机验证/i;
const SENSITIVE_CREDENTIAL_RE =
  /\b(?:password|passwd|pwd|passcode|pin[-_ ]?code|secret|credential|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|bearer|private[-_ ]?key|seed[-_ ]?phrase|mnemonic|cvv|cvc|security[-_ ]?code)\b|密码|口令|凭据|凭证|私钥|助记词|安全码|卡密/i;
const SENSITIVE_PAYMENT_RE =
  /\b(?:pay|payment|checkout|check[-_ ]?out|billing|purchase|buy[-_ ]?now|place[-_ ]?order|transfer|wire|withdraw|deposit|remit|wallet|credit[-_ ]?card|debit[-_ ]?card|bank[-_ ]?account|alipay|wechat[-_ ]?pay|stripe|paypal)\b|支付|付款|结账|结算|确认下单|转账|汇款|提现|充值|银行卡|信用卡|钱包扣款|余额支付/i;
const SENSITIVE_TAKEOVER_RE =
  /\b(?:takeover|take[-_ ]?over|handoff|hand[-_ ]?off|manual[-_ ]?intervention|human[-_ ]?confirm|human[-_ ]?verify)\b|人工接管|手动接管|接管|人工介入|手动登录|人工确认/i;
const SENSITIVE_BROWSER_OPS = new Set(["handoff", "resume", "cookies", "import_cookies"]);
const SENSITIVE_PROBE_KEYS = [
  "url", "target", "ref", "selector", "element", "elementRef", "targetRef", "label", "reason", "name", "field", "purpose",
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
  fallbackReason?: SnapshotFallbackReason;
}

export interface ComputeSnapshotDiffInput {
  prevLines?: string[];
  nextLines: string[];
  fullText: string;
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
}

export interface ReferenceFloorValidationResult {
  ok: boolean;
  stale: boolean;
  needsLiveDomVerify: boolean;
  normalizedRef?: string;
  reason?: string;
}

export interface BrowserInputRepairContext {
  pageUrl?: string;
  pageTitle?: string;
  authBlackout?: boolean;
  ownership?: string;
  handoffReason?: string;
  targetLabel?: string;
}

export interface BrowserInputRepairResult<T extends Record<string, unknown> = Record<string, unknown>> {
  input: T;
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

export function extractSnapshotRefIds(lines: readonly string[]): Set<string> {
  const refs = new Set<string>();
  for (const line of lines) {
    const m = SNAPSHOT_LINE_REF_RE.exec(line);
    if (m?.[1]) refs.add(m[1].toLowerCase());
  }
  return refs;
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

/**
 * Validates a supplied `snapshotId` against `documentGeneration`, `referenceFloorSeq`, and `liveRefIds`.
 * Cross-`documentGeneration` and pre-floor refs strictly return `stale: true` (`STALE_REF`).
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
    ok: false,
    stale: true,
    needsLiveDomVerify: false,
    normalizedRef: normRef,
    reason,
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
  return { ok: true, stale: false, needsLiveDomVerify: pg.snapshotId !== supplied, normalizedRef: normRef };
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

function tokenizeWords(line: string): string[] {
  return line.match(WORD_TOKEN_RE) ?? [];
}

/** Computes a true word-level Myers diff between two single-line strings. */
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
        if (idx === 0) return `…${sp.text.slice(-half)}`;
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

function wordOverlapScore(a: string, b: string): number {
  const sa = new Set(tokenizeWords(a).map((t) => t.trim().toLowerCase()).filter(Boolean));
  const sb = new Set(tokenizeWords(b).map((t) => t.trim().toLowerCase()).filter(Boolean));
  if (sa.size === 0 || sb.size === 0) return 0;
  let shared = 0;
  for (const w of sa) if (sb.has(w)) shared += 1;
  return shared / Math.max(sa.size, sb.size);
}

function makeFullResult(
  fullText: string,
  fallbackReason: SnapshotFallbackReason,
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
    fallbackReason,
  };
}

/** Computes a bounded word-level Myers snapshot diff with automatic full-snapshot fallback. */
export function computeSnapshotDiff(input: ComputeSnapshotDiffInput): SnapshotDiffResult {
  const { prevLines, nextLines, fullText, diffFlag, autoDiff = true, optionsMatched, generationMatched } = input;
  const maxEntries = Math.max(1, Math.min(MAX_SNAPSHOT_DIFF_ENTRIES, Math.floor(input.maxEntries ?? MAX_SNAPSHOT_DIFF_ENTRIES)));
  const shouldDiff = diffFlag === false ? false : diffFlag === true ? true : autoDiff;
  if (!shouldDiff) return makeFullResult(fullText, "explicit_full");
  if (!generationMatched) return makeFullResult(fullText, "generation_changed");
  if (!optionsMatched) return makeFullResult(fullText, "options_changed");
  if (!prevLines) return makeFullResult(fullText, "first_capture");
  if (prevLines.length === 0) return makeFullResult(fullText, "empty_prev");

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
    if (!dels.length && !ins.length) return;
    const usedDel = new Set<number>();
    const usedIns = new Set<number>();
    const delByRef = new Map<string, number>();
    for (let i = 0; i < dels.length; i += 1) {
      const ref = SNAPSHOT_LINE_REF_RE.exec(dels[i]!)?.[1]?.toLowerCase();
      if (ref && !delByRef.has(ref)) delByRef.set(ref, i);
    }
    for (let j = 0; j < ins.length; j += 1) {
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
    for (let j = 0; j < ins.length; j += 1) {
      if (usedIns.has(j)) continue;
      const after = ins[j]!;
      let bestIdx = -1;
      let bestScore = MIN_PROSE_PAIR_OVERLAP;
      for (let i = 0; i < dels.length; i += 1) {
        if (usedDel.has(i) || isReadableLine(dels[i]!) !== isReadableLine(after)) continue;
        const score = wordOverlapScore(dels[i]!, after);
        if (score >= bestScore) { bestScore = score; bestIdx = i; }
      }
      if (bestIdx >= 0) {
        usedDel.add(bestIdx);
        usedIns.add(j);
        if (take()) {
          const wd = myersWordDiff(dels[bestIdx]!, after);
          const ref = SNAPSHOT_LINE_REF_RE.exec(after)?.[1]?.toLowerCase();
          const entry: SnapshotChangedLine = { before: dels[bestIdx]!, after, ...(ref ? { ref } : {}), wordDiff: wd.formatted, spans: wd.spans };
          if (isReadableLine(after)) textChanges.push(entry);
          else changed.push(entry);
        }
      }
    }
    for (let i = 0; i < dels.length; i += 1) if (!usedDel.has(i) && take()) removed.push(dels[i]!);
    for (let j = 0; j < ins.length; j += 1) if (!usedIns.has(j) && take()) added.push(ins[j]!);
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
  const diffLines: string[] = [...(nextSplit.header.length ? nextSplit.header : nextLines.slice(0, 2))];
  if (totalChanges === 0) {
    diffLines.push("--- diff (unchanged, 0 changes) ---");
  } else {
    diffLines.push(`--- diff (+${added.length} / ~${changed.length} / -${removed.length} / ~text:${textChanges.length}) ---`);
    for (const line of removed) diffLines.push(`- ${line}`);
    for (const entry of changed) diffLines.push(`~ ${entry.wordDiff}`);
    for (const entry of textChanges) diffLines.push(`~T ${entry.wordDiff}`);
    for (const line of added) diffLines.push(`+ ${line}`);
    if (capped) diffLines.push(`[diff capped at ${maxEntries} entries]`);
  }

  const diffText = diffLines.join("\n");
  const fullBytes = Buffer.byteLength(fullText, "utf8");
  const diffBytes = Buffer.byteLength(diffText, "utf8");
  if (diffBytes >= fullBytes) {
    return makeFullResult(fullText, "diff_not_smaller", { added, changed, removed, textChanges, capped });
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
  };
}

export function diffSnapshotLines(prev: string[] | undefined, next: string[]): string {
  return computeSnapshotDiff({
    prevLines: prev,
    nextLines: next,
    fullText: next.join("\n"),
    diffFlag: true,
    optionsMatched: true,
    generationMatched: true,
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
  if (ctx) { pushStr(ctx.pageUrl); pushStr(ctx.pageTitle); pushStr(ctx.handoffReason); pushStr(ctx.targetLabel); }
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
 * Repairs benign model slips (`e12 -> @e12`, `ref`/`selector` -> `target`, `text` -> `value`)
 * while hard-disabling all repairs on login, auth, password, credential, payment, checkout,
 * transfer, or human-takeover contexts.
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
    if (fixed) {
      copy().target = fixed;
      repairs.push(`ref:${curTarget}->${fixed}`);
    }
  }

  if ((op === "fill" || op === "type") && rawInput.value === undefined && typeof rawInput.text === "string") {
    const out = copy();
    out.value = rawInput.text;
    delete out.text;
    repairs.push("alias:text->value");
  }

  if ((op === "open" || op === "navigate") && typeof rawInput.url === "string") {
    const trimmed = rawInput.url.trim().replace(/^<(.+)>$/, "$1").trim();
    if (trimmed && trimmed !== rawInput.url) {
      copy().url = trimmed;
      repairs.push("trim:url");
    }
  }

  return { input: next ?? rawInput, repaired: repairs.length > 0, repairs, blockedForSafety: false };
}
