/**
 * Shaping what the assistant says: length limits, filler filters, the
 * "line / notes" hand-over to the voice and the wake-up verdict. No model, no
 * state. Design: docs/design/assistant-persona-harness.md (4.2, 4.6, 4.7).
 */
import { clipCodePoints as clip, stripEmojiText, stripModelToolCallMarkup, type AssistantMemoryTemporalKind, type NoticeVerdict } from "@herdr-pocket/protocol";
import { timeZone, zonedParts } from "./timezone.ts";

export const MAX_SAY = 90;
export const MAX_KEEP = 600;
export const MAX_WAKE_SAY = 60;
export const MAX_EXTERNAL_IM_WAKE_CHARS = 180;
export const MAX_WAKE_DETAILS = 300;
export const MAX_WAKE_MEMORY_ENTRIES = 2;

const WAKE_DECISION_CLAUSE_RE =
  /(?:[?？]|是否|要不要|能不能|必须本人|需本人|请(?:先)?(?:确认|决定|拍板|批准|审批|回复)|等你(?:确认|决定|拍板|批准)|批准|放行|回滚|删掉|删除)/;

export interface ParsedWakeMemory {
  fact: string;
  summary?: string;
  category?: string;
  temporalKind?: AssistantMemoryTemporalKind;
  topicKey?: string;
  taskId?: string;
  tags?: string[];
}

const VALID_WAKE_TEMPORAL_KINDS: Record<AssistantMemoryTemporalKind, true> = {
  current_state: true,
  recent_pattern: true,
  stable_preference: true,
  episodic: true,
  commitment: true,
  understanding: true,
};

function isWakeTemporalKind(raw: string): raw is AssistantMemoryTemporalKind {
  return Object.hasOwn(VALID_WAKE_TEMPORAL_KINDS, raw);
}

const WAKE_MEMORY_MARKER_RE = /(?:^|\n)\s*---\s*(?:memory|记忆)\s*(?:\n|$)/i;
const WAKE_TASK_DONE_MARKER_RE = /(?:^|\n)\s*---\s*(?:task[-_ ]?done|完成任务)\s*(?:\n|$)/i;

function parseWakeTaskDoneBlock(rawBlock: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const line of rawBlock.replace(/\r/g, "").split("\n")) {
    const cleaned = line
      .trim()
      .replace(/^[-*•·]\s+/, "")
      .split("|")[0]!
      .trim();
    if (!cleaned || /^(?:none|无|没有|略|skip)$/i.test(cleaned)) continue;
    if (!seen.has(cleaned) && ids.length < 8) {
      seen.add(cleaned);
      ids.push(cleaned);
    }
  }
  return ids;
}

function parseWakeMemoryBlock(rawBlock: string): ParsedWakeMemory[] {
  const out: ParsedWakeMemory[] = [];
  const lines = rawBlock
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    if (out.length >= MAX_WAKE_MEMORY_ENTRIES) break;
    if (/^(?:none|无|没有|略|skip)$/i.test(line)) continue;
    const stripped = line.replace(/^[-*•·]\s+/, "").trim();
    if (!stripped) continue;
    if (stripped.startsWith("{") && stripped.endsWith("}")) {
      try {
        const obj = JSON.parse(stripped) as Record<string, unknown>;
        const fact = typeof obj.fact === "string" ? noEmoji(obj.fact).trim() : "";
        if (!fact) continue;
        const rawKind = typeof obj.temporalKind === "string"
          ? obj.temporalKind
          : typeof obj.temporal_kind === "string"
            ? obj.temporal_kind
            : typeof obj.kind === "string"
              ? obj.kind
              : "";
        const temporalKind = isWakeTemporalKind(rawKind) ? rawKind : undefined;
        const summary = typeof obj.summary === "string" && obj.summary.trim() ? noEmoji(obj.summary).trim() : undefined;
        const category = typeof obj.category === "string" && obj.category.trim() ? noEmoji(obj.category).trim() : undefined;
        const topicKey = typeof obj.topicKey === "string"
          ? obj.topicKey.trim()
          : typeof obj.topic_key === "string"
            ? obj.topic_key.trim()
            : undefined;
        const taskId = typeof obj.taskId === "string"
          ? obj.taskId.trim()
          : typeof obj.task_id === "string"
            ? obj.task_id.trim()
            : undefined;
        const tags = Array.isArray(obj.tags)
          ? obj.tags.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => noEmoji(x).trim())
          : undefined;
        out.push({
          fact,
          ...(summary ? { summary } : {}),
          ...(category ? { category } : {}),
          ...(temporalKind ? { temporalKind } : {}),
          ...(topicKey ? { topicKey } : {}),
          ...(taskId ? { taskId } : {}),
          ...(tags?.length ? { tags } : {}),
        });
        continue;
      } catch {
        // Fall through to pipe-delimited parsing if JSON was malformed.
      }
    }
    const parts = stripped.split("|").map((p) => p.trim());
    const fact = noEmoji(parts[0] ?? "").trim();
    if (!fact) continue;
    const category = parts[1] ? noEmoji(parts[1]).trim() : undefined;
    const rawKind = parts[2] ?? "";
    const temporalKind = isWakeTemporalKind(rawKind) ? rawKind : undefined;
    const topicKey = parts[3] ? parts[3].trim() : undefined;
    const taskId = parts[4] ? parts[4].trim() : undefined;
    out.push({
      fact,
      ...(category ? { category } : {}),
      ...(temporalKind ? { temporalKind } : {}),
      ...(topicKey ? { topicKey } : {}),
      ...(taskId ? { taskId } : {}),
    });
  }
  return out;
}

export function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export { clip };

/**
 * The "正在查" chip's text. The voice hands a task over as "我：<my words>。正在说的是：<what we
 * talk about>"; the chip shows only the request, not the speaker label or the context.
 */
export function taskTitle(objective: string): string {
  const all = oneLine(objective);
  let s = all.replace(/^(?:我|用户)\s*[：:]\s*/, "");
  const ctx = s.search(/[。．.，,；;\s]*[（(]?正在说的是/);
  if (ctx > 0) s = s.slice(0, ctx);
  s = s.replace(/[。．.，,；;\s]+$/, "");
  return clip(s || all, 40);
}

/** The app speaks without emoji; models sometimes add them anyway. */
export function noEmoji(s: string): string {
  return stripEmojiText(s);
}

export function stripMd(s: string): string {
  return stripModelToolCallMarkup(s).replace(/```[\s\S]*?```/g, " ").replace(/[*_`#>|]/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

const OPENER = /^(好的|好嘞|收到|没问题|明白了?|了解了?)[，,！!。]\s*/;
const CLOSERS = [/还有(什么|其他|别的)[^。？]{0,12}吗？?$/, /随时(叫|找|喊|告诉)我[^。]{0,6}。?$/, /希望[^。]{0,12}(帮助|有用)。?$/];
const SENTENCE_END = "。！？!?";

/**
 * Drops an opening acknowledgement word and a closing service sentence. The
 * list is short on purpose: anything that could hit real content stays out.
 */
export function filterTalk(text: string): string {
  const original = text.trim();
  let t = original.replace(OPENER, "");
  for (let i = 0; i < 2; i++) {
    const body = t.trimEnd();
    let cut = -1;
    // The last sentence starts after the previous sentence end or line break.
    for (let k = body.length - 2; k >= 0; k--) {
      if (SENTENCE_END.includes(body[k]!) || body[k] === "\n") {
        cut = k;
        break;
      }
    }
    const last = body.slice(cut + 1).trim();
    const hit = CLOSERS.map((r) => r.exec(last)).find((m) => m !== null);
    if (!last || !hit) break;
    if (cut >= 0) {
      t = body.slice(0, cut + 1).trimEnd();
      continue;
    }
    // A single sentence: only a service clause after a comma goes ("改好了，希望对你有帮助。").
    const before = last.slice(0, hit.index).trimEnd();
    if (before.length > 1 && /[，,]$/.test(before)) t = `${before.slice(0, -1)}。`;
    break;
  }
  return t.trim() || original;
}

/** One spoken line: no markdown marks, no emoji, no line breaks. */
export function speakable(s: string): string {
  return oneLine(noEmoji(stripMd(s).replace(/^\s*[-•·]\s+/gm, "")));
}

/**
 * Cuts at the last complete sentence end within `max` characters; the rest is returned, not dropped.
 * Prefers full sentence endings (`。！？!?`) over clause separators (`；;，,`), and replaces a
 * trailing clause separator with `。` so callers never receive a dangling semicolon half-sentence.
 */
export function cutAtSentence(s: string, max: number): [string, string] {
  const chars = Array.from(s);
  if (chars.length <= max) return [s, ""];
  const head = chars.slice(0, max);
  let at = -1;
  for (let i = head.length - 1; i > 0; i--) {
    if (SENTENCE_END.includes(head[i]!)) {
      at = i;
      break;
    }
  }
  if (at < 0) {
    for (let i = head.length - 1; i > 0; i--) {
      if (head[i] === "；" || head[i] === ";") {
        at = i;
        break;
      }
    }
  }
  if (at < 0) {
    for (let i = head.length - 1; i > 0; i--) {
      if (head[i] === "，" || head[i] === ",") {
        at = i;
        break;
      }
    }
  }
  if (at < 0) return [`${head.join("")}…`, chars.slice(max).join("").trim()];
  const rawHead = chars.slice(0, at + 1).join("").trim();
  const cleanHead = /[;；,，]$/.test(rawHead) ? `${rawHead.slice(0, -1)}。` : rawHead;
  return [cleanHead, chars.slice(at + 1).join("").trim()];
}

/**
 * Separates wake rendering into:
 * - `spokenText`: TTS-safe short line (`<= MAX_WAKE_SAY`), elevating the concrete decision
 *   clause when `verdict === "decide"` so voice & short cards never lose the question.
 * - `externalImText`: complete, concise, non-private external IM summary built strictly from
 *   the top summary sentence (NEVER mixing in private `---` details) with zero dangling `;`/`；`.
 * - `overflowForDetails`: remainder of the top summary sentence moved into local `details`.
 */
export function renderWakeChannelTexts(
  verdict: WakeVerdict,
  topSentence: string,
): { spokenText: string; externalImText: string; overflowForDetails: string } {
  const clean = filterTalk(speakable(topSentence));
  if (!clean) return { spokenText: "", externalImText: "", overflowForDetails: "" };

  const [extHead] = cutAtSentence(clean, MAX_EXTERNAL_IM_WAKE_CHARS);
  const externalImText = /[;；,，]$/.test(extHead) ? `${extHead.slice(0, -1)}。` : extHead;

  const [head, over] = cutAtSentence(clean, MAX_WAKE_SAY);
  if (
    verdict === "decide" &&
    over &&
    !WAKE_DECISION_CLAUSE_RE.test(head) &&
    WAKE_DECISION_CLAUSE_RE.test(over)
  ) {
    const [decisionSpoken, decisionTail] = cutAtSentence(over, MAX_WAKE_SAY);
    const overflowForDetails = [head, decisionTail].filter((x) => x.trim()).join("\n");
    return { spokenText: decisionSpoken, externalImText, overflowForDetails };
  }
  return { spokenText: head, externalImText, overflowForDetails: over };
}

function capBlock(s: string, max: number): string {
  const t = s
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim())
    .join("\n");
  return clip(noEmoji(t), max);
}

/** Splits at the first line that is exactly `---`. */
function atSeparator(raw: string): [string, string] {
  const lines = raw.replace(/\r/g, "").split("\n");
  const i = lines.findIndex((l) => l.trim() === "---");
  return i < 0 ? [raw, ""] : [lines.slice(0, i).join("\n"), lines.slice(i + 1).join("\n")];
}

/**
 * The backend's answer during a call: `say` is spoken as is, `keep` goes to the
 * voice silently so it can answer follow-ups without another round.
 */
export function splitScript(raw: string, maxSay = MAX_SAY, maxKeep = MAX_KEEP): { say: string; keep: string } {
  let [line, notes] = atSeparator(stripModelToolCallMarkup(raw));
  if (!line.trim() && notes.trim()) {
    const rest = notes.split("\n").filter((l) => l.trim());
    line = rest.shift() ?? "";
    notes = rest.join("\n");
  }
  const [say, over] = cutAtSentence(filterTalk(speakable(line)), maxSay);
  const keep = capBlock([over, notes].filter((x) => x.trim()).join("\n"), maxKeep);
  return { say, keep };
}

export type WakeVerdict = NoticeVerdict | "skip";

const VERDICTS: Record<string, WakeVerdict> = {
  成了: "ok",
  做完了: "ok",
  跑完了: "ok",
  还在跑: "running",
  运行中: "running",
  构建中: "running",
  有进展: "progress",
  阶段完成: "progress",
  推进中: "progress",
  要你定: "decide",
  等你: "decide",
  等恢复: "paused",
  暂歇: "paused",
  额度用完: "paused",
  停下了: "stopped",
  停了: "stopped",
  已停下: "stopped",
  没成: "failed",
  没跑成: "failed",
  出错了: "failed",
  受阻: "failed",
  不用说: "skip",
};
const VERDICT_PREFIX_RE = new RegExp(
  `^(${Object.keys(VERDICTS)
    .sort((a, b) => b.length - a.length)
    .join("|")})(?:[：:。，,\\s]+(.*))?$`,
);

/**
 * What the assistant reported after looking at a stopped agent:
 * verdict line, one sentence, `---`, details. An unknown first line is taken as
 * the sentence itself (`stopped`).
 */
export interface ParsedWakeResult {
  verdict: WakeVerdict;
  say: string;
  details: string;
}

export interface ParsedWakeWithMemories extends ParsedWakeResult {
  /** Short TTS-ready line (<= MAX_WAKE_SAY, zero dangling semicolons). */
  spokenText: string;
  /** Complete, concise external IM line rendered strictly from top summary (never includes `---` details). */
  externalImText: string;
  memories: ParsedWakeMemory[];
  taskDoneIds?: string[];
}

export function parseWakeWithMemories(raw: string): ParsedWakeWithMemories {
  const normalizedRaw = noEmoji(stripModelToolCallMarkup(raw)).replace(/\r/g, "");
  const markers: Array<{ kind: "memory" | "task"; index: number; len: number }> = [];
  const memMatch = WAKE_MEMORY_MARKER_RE.exec(normalizedRaw);
  if (memMatch) markers.push({ kind: "memory", index: memMatch.index, len: memMatch[0].length });
  const taskMatch = WAKE_TASK_DONE_MARKER_RE.exec(normalizedRaw);
  if (taskMatch) markers.push({ kind: "task", index: taskMatch.index, len: taskMatch[0].length });
  markers.sort((a, b) => a.index - b.index);

  const mainBody = markers.length > 0 ? normalizedRaw.slice(0, markers[0]!.index) : normalizedRaw;
  let memBlock = "";
  let taskBlock = "";
  for (let i = 0; i < markers.length; i += 1) {
    const cur = markers[i]!;
    const end = i + 1 < markers.length ? markers[i + 1]!.index : normalizedRaw.length;
    const slice = normalizedRaw.slice(cur.index + cur.len, end);
    if (cur.kind === "memory") memBlock = slice;
    else taskBlock = slice;
  }
  const memories = memBlock ? parseWakeMemoryBlock(memBlock) : [];
  const taskDoneIds = taskBlock ? parseWakeTaskDoneBlock(taskBlock) : [];

  const cleaned = mainBody
    .replace(/(?:^|\n)\s*【?\s*结论\s*】?\s*[：:]?\s*/g, "\n")
    .replace(/\s*【\s*一句话\s*】\s*[：:]?\s*/g, "\n")
    .replace(/(?:^|\n)\s*一句话\s*[：:]\s*/g, "\n")
    .replace(/(?:^|\n)\s*【?\s*细节\s*】?\s*[：:]?\s*/g, "\n---\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const [top, below] = atSeparator(cleaned);
  const lines = top
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const firstRaw = lines[0] ?? "";
  const firstNorm = firstRaw.replace(/[\s\p{P}\p{S}]/gu, "");
  let known: WakeVerdict | undefined = Object.hasOwn(VERDICTS, firstNorm) ? VERDICTS[firstNorm] : undefined;
  let sentenceLines = known ? lines.slice(1) : lines;
  if (!known && firstRaw) {
    const m = VERDICT_PREFIX_RE.exec(firstRaw.replace(/^[【\[]\s*|\s*[】\]]$/g, ""));
    if (m && Object.hasOwn(VERDICTS, m[1]!)) {
      known = VERDICTS[m[1]!];
      sentenceLines = [m[2]?.trim() ?? "", ...lines.slice(1)].filter(Boolean);
    }
  }
  if (known === "skip") {
    return { verdict: "skip", say: "", spokenText: "", externalImText: "", details: "", memories: [], taskDoneIds: [] };
  }
  const resolvedVerdict: WakeVerdict = known ?? "stopped";
  const rendered = renderWakeChannelTexts(resolvedVerdict, sentenceLines.join(" "));
  const detailLines = [rendered.overflowForDetails, ...below.split("\n")]
    .map((l) => l.trim())
    .filter((l) => l && l !== "---")
    .slice(0, 5);
  return {
    verdict: resolvedVerdict,
    say: rendered.spokenText,
    spokenText: rendered.spokenText,
    externalImText: rendered.externalImText,
    details: clip(detailLines.join("\n"), MAX_WAKE_DETAILS),
    memories,
    taskDoneIds,
  };
}

export function parseWake(raw: string): ParsedWakeResult {
  const { verdict, say, details } = parseWakeWithMemories(raw);
  return { verdict, say, details };
}

const DIGITS = "零一二三四五六七八九";

/** 0–99 the way it is said: 两 for a lone 2, 十二, 二十, 三十五. */
export function cnNumber(n: number): string {
  const v = Math.max(0, Math.round(n));
  if (v > 99) return String(v);
  if (v === 2) return "两";
  if (v < 10) return DIGITS[v]!;
  const tens = Math.floor(v / 10);
  const ones = v % 10;
  return `${tens === 1 ? "" : DIGITS[tens]}十${ones ? DIGITS[ones] : ""}`;
}

/** A rough duration for the ear: 六分钟, 一个半小时, 两天. */
export function spokenFor(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "不到一分钟";
  if (m < 60) return `${cnNumber(m)}分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 >= 30 ? `${cnNumber(h)}个半小时` : `${cnNumber(h)}个小时`;
  return `${cnNumber(Math.floor(h / 24))}天`;
}

const WEEKDAYS = "日一二三四五六";

/** 周五晚上八点二十, in the relay's time zone (POCKET_TIMEZONE) unless another is given. */
export function spokenTime(ts: number, zone = timeZone()): string {
  const { day, hour, minute } = zonedParts(ts, zone);
  const part = hour < 6 ? "凌晨" : hour < 9 ? "早上" : hour < 12 ? "上午" : hour === 12 ? "中午" : hour < 18 ? "下午" : "晚上";
  const h12 = hour % 12 || 12;
  const min = minute === 0 ? "" : minute === 30 ? "半" : minute < 10 ? `零${DIGITS[minute]}` : cnNumber(minute);
  return `周${WEEKDAYS[day]}${part}${cnNumber(h12)}点${min}`;
}

/** 周五 20:21, in the relay's time zone unless another is given. */
export function clockTime(ts: number, zone = timeZone()): string {
  const { day, hour, minute } = zonedParts(ts, zone);
  return `周${WEEKDAYS[day]} ${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

const CN_DIGIT: Record<string, string> = { 零: "0", 一: "1", 二: "2", 两: "2", 三: "3", 四: "4", 五: "5", 六: "6", 七: "7", 八: "8", 九: "9" };

/** Names as speech recognition may write them: case, spaces, symbols and 中文数字 folded away. */
export function normName(s: string): string {
  return s
    .toLowerCase()
    .replace(/[零一二两三四五六七八九]/g, (c) => CN_DIGIT[c]!)
    .replace(/[\s\p{P}\p{S}]/gu, "");
}
