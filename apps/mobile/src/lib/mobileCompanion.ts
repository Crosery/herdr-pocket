/**
 * Pure dynamic companion roster, 12-mood emotion & intent matcher (with negation
 * guards and background-notice isolation), and Android/iOS motion-playback gating
 * for Mobile (`MobileLivingCompanion`).
 *
 * Kept strictly free of React Native runtime imports so every helper is directly
 * unit-testable in Node.
 */

export type MobileCompanionMood =
  | "idle"
  | "greeting"
  | "happy"
  | "curious"
  | "listening"
  | "thinking"
  | "searching"
  | "coding"
  | "schedule"
  | "telemetry"
  | "alert"
  | "sleepy";

export const MOBILE_COMPANION_MOODS: readonly MobileCompanionMood[] = [
  "idle",
  "greeting",
  "happy",
  "curious",
  "listening",
  "thinking",
  "searching",
  "coding",
  "schedule",
  "telemetry",
  "alert",
  "sleepy",
] as const;

export interface MobileCompanionMoodMeta {
  mood: MobileCompanionMood;
  label: string;
  tagline: string;
  /** True when the mood represents an expressive/active state worth playing animated WebP motion. */
  expressive: boolean;
}

export const MOBILE_COMPANION_MOOD_META: Readonly<Record<MobileCompanionMood, MobileCompanionMoodMeta>> = {
  idle: { mood: "idle", label: "待机", tagline: "安静值守", expressive: false },
  greeting: { mood: "greeting", label: "打招呼", tagline: "挥手问好", expressive: true },
  happy: { mood: "happy", label: "开心", tagline: "欢呼点赞", expressive: true },
  curious: { mood: "curious", label: "好奇", tagline: "歪头探看", expressive: true },
  listening: { mood: "listening", label: "倾听", tagline: "专注看你输入", expressive: true },
  thinking: { mood: "thinking", label: "思考", tagline: "推演整理思路", expressive: true },
  searching: { mood: "searching", label: "查阅", tagline: "翻找资料", expressive: true },
  coding: { mood: "coding", label: "编码", tagline: "专注写码", expressive: true },
  schedule: { mood: "schedule", label: "排期", tagline: "梳理日程任务", expressive: true },
  telemetry: { mood: "telemetry", label: "巡检", tagline: "紧盯主机状态", expressive: true },
  alert: { mood: "alert", label: "提醒", tagline: "异常与待确认", expressive: true },
  sleepy: { mood: "sleepy", label: "犯困", tagline: "安静打盹值班", expressive: true },
} as const;

export const MOBILE_COMPANION_CHARACTER_IDS = [
  "xiaoyang-color",
  "xiaoyang-night",
  "kuro-cat",
  "shiba-dev",
  "fox-architect",
  "panda-ops",
] as const;

export type MobileCompanionCharacterId = (typeof MOBILE_COMPANION_CHARACTER_IDS)[number];

export interface MobileCompanionCharacter {
  id: MobileCompanionCharacterId;
  name: string;
  tagline: string;
  /** Unique static preview portrait path under `assets/companions/` (1-to-1 across all 6 full-color slots). */
  previewAsset: string;
  /** True when this companion uses crisp white framing in light/dark themes. */
  inkPlate: boolean;
  /** True when dedicated animated WebP clips are bundled for this character. */
  hasMotionClips: boolean;
}

export const DEFAULT_ASSISTANT_NAME = "小羊";
export const ASSISTANT_CUSTOM_NAME_MAX_LEN = 24;
export const ASSISTANT_THINKING_ELAPSED_SHOW_AFTER_SEC = 3;

const TERSE_THINKING_LABELS = new Set(["在想", "正在想", "正在思考"]);

/**
 * Normalizes the live thinking indicator phrase to match Desktop `AssistantThinkingOrb.tsx`:
 * empty / terse `"在想"` / `"正在想"` normalize to `"正在思考"`, while real phase labels
 * (e.g. `"在查 2 项"`, `"在整理"`) display directly without noisy ellipsis clutter.
 */
export function normalizeMobileThinkingLabel(label?: string | null): string {
  const clean = (label ?? "").trim().replace(/[…\.]+$/, "");
  if (!clean || TERSE_THINKING_LABELS.has(clean)) return "正在思考";
  return clean;
}

export const DEFAULT_MOBILE_LIVE_PLANNING_LABEL = "正在分析结果并规划下一步…";
export const DEFAULT_MOBILE_LIVE_FOOTER_LABEL = "正在思考并执行…";

/**
 * Formats elapsed active-turn time on Mobile (`0s`, `12s`, `1m 05s`).
 */
export function formatMobileLiveElapsed(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}m ${secs}s`;
}

/**
 * Normalizes the live planning / execution phase label shown on Mobile during active turns.
 */
export function normalizeMobileLivePhaseLabel(
  label?: string | null,
  fallback = DEFAULT_MOBILE_LIVE_PLANNING_LABEL,
): string {
  const clean = (label ?? "").trim();
  if (!clean || TERSE_THINKING_LABELS.has(clean.replace(/[…\.]+$/, ""))) {
    return fallback;
  }
  return clean;
}

/**
 * Determines whether a Mobile assistant chat item is actively in-flight (explicitly streaming
 * or the latest pending assistant message while `busy` is true).
 */
export function resolveMobileAssistantTurnActive(
  item: {
    role?: string;
    streaming?: boolean;
    error?: boolean;
    action?: unknown;
    notice?: unknown;
    via?: string;
  },
  opts?: { busy?: boolean; isLatestPending?: boolean },
): boolean {
  if (
    item.role !== "assistant" ||
    item.error ||
    item.action ||
    item.notice ||
    item.via === "voice"
  ) {
    return false;
  }
  return Boolean(item.streaming) || Boolean(opts?.busy && opts?.isLatestPending);
}

/**
 * Formats the collapsible compact execution stream header shown ABOVE an assistant reply.
 * NEVER renders past-tense `已执行` while `opts.isTurnActive === true`.
 */
export function formatMobileExecStepsSummary(
  steps: readonly string[],
  opts?: {
    isTurnActive?: boolean;
    runningTitle?: string | null;
    busyLabel?: string | null;
    totalCount?: number;
  },
): string {
  const count = opts?.totalCount ?? steps.length;
  if (count === 0) return "";
  if (opts?.runningTitle) {
    return `正在调用工具 · ${opts.runningTitle.trim()}`;
  }
  if (opts?.isTurnActive) {
    const planning = normalizeMobileLivePhaseLabel(opts.busyLabel, DEFAULT_MOBILE_LIVE_PLANNING_LABEL);
    return `已调用工具，正在思考下一步 · ${planning}`;
  }
  const latest = (steps[steps.length - 1] ?? "").trim();
  return latest ? `已执行 ${count} 步 · ${latest}` : `已执行 ${count} 步`;
}

/**
 * Formats the live bottom phase text for Mobile's compact execution stream viewport.
 */
export function formatMobileExecFooterPhase(opts: {
  isTurnActive: boolean;
  hasRunningStep: boolean;
  totalCount: number;
  elapsedMs?: number;
}): string {
  if (opts.isTurnActive) {
    const dur = formatMobileLiveElapsed(Math.max(1000, opts.elapsedMs ?? 1000));
    return opts.hasRunningStep ? `调用工具中，用时 ${dur} …` : `深度推演中，用时 ${dur} …`;
  }
  return `已完成，共 ${Math.max(1, opts.totalCount)} 步`;
}

export const MOBILE_THINKING_PREVIEW_MAX_CHARS = 96;

/**
 * Maximum character budget for an optional concise human-readable preview beside a tool
 * step title on a single 390dp phone row (full args/output stay in the expandable panel).
 */
export const MOBILE_TOOL_COMPACT_PREVIEW_MAX_CHARS = 48;

export interface MobileTraceStepInput {
  id: string;
  title: string;
  kind?: string;
  status: "running" | "done" | "error";
  detail?: string;
  content?: string;
  startedAt?: number;
  durationMs?: number;
}

export type MobileTraceToolIconName =
  | "head-lightbulb-outline"
  | "information-outline" | "timer-outline"
  | "console"
  | "magnify"
  | "web"
  | "camera-outline"
  | "cursor-default-click-outline"
  | "file-document-outline"
  | "file-edit-outline"
  | "robot-outline"
  | "wrench-outline";

const MOBILE_THINKING_PLACEHOLDERS = new Set(["思考过程", "思考中…", "思考中", "思考"]);
const TOOL_PARAM_LINE_RE = /^(?:参数|入参|params?|args?|arguments?|input|payload)\s*[:：]\s*/i;
const TOOL_INLINE_PARAM_SUFFIX_RE =
  /\s*(?:[·•|]\s*|\s+)(?:参数|入参|params?|args?|arguments?|input|payload)\s*[:：][\s\S]*$/i;
const TOOL_TRAILING_JSON_RE =
  /\s*(?:\{\s*"[^"\n]+"\s*:[\s\S]*|\[\s*(?:\{|"[^"\n]*"|-?\d|true\b|false\b|null\b)[\s\S]*)$/;
const TOOL_RESULT_PREFIX_RE = /^(?:结果|输出|result|output)\s*[:：]\s*/i;
const TOOL_NOISY_DUMP_RE = /^(?:搜索源\s*[:：]|url\s*[:：]|http\s+\d{3}\b|https?:\/\/)/i;
const TOOL_JSON_STRUCT_ONLY_RE = /^[\]}\s,;]+$/;
const TOOL_JSON_KEY_VALUE_RE =
  /^"[^"\n]+"\s*:|\{\s*"[^"\n]+"\s*:|\[\s*\{|"[^"\n]+"\s*:\s*(?:["\[{0-9-]|true\b|false\b|null\b)/;
const TOOL_JSON_ARRAY_LITERAL_RE =
  /^(?:"(?:[^"\\]|\\.)*"|-?\d+(?:\.\d+)?|true|false|null)\s*,?$/;
const TOOL_RAW_URL_RE = /https?:\/\/\S+/i;

function advanceJsonContainerDepth(line: string, startDepth: number): number {
  let depth = startDepth;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{" || ch === "[") {
      depth += 1;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1);
    }
  }
  return depth;
}

/**
 * Sanitizes a tool step title for compact mobile rows: strips any accidentally appended
 * raw `· 参数: {...}` / `参数: {...}` / trailing JSON object or array suffix and trims
 * awkward inner whitespace inside `「...」`.
 */
export function sanitizeMobileToolCompactTitle(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(TOOL_INLINE_PARAM_SUFFIX_RE, "")
    .replace(TOOL_TRAILING_JSON_RE, "")
    .replace(/「\s+/g, "「")
    .replace(/\s+」/g, "」")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || rawTitle.trim();
}

/**
 * Extracts ONLY a clean, human-readable compact preview from a tool trace `detail` string,
 * strictly suppressing single-line and multiline pretty-printed JSON blocks (tracking `{`/`[`
 * nesting depth), Chinese/Unicode JSON key-value fragments, standalone array literals, closing
 * brackets, `参数:` sections, and raw search/URL dumps on the collapsed row (full `detail`
 * stays accessible when tapped).
 */
export function formatMobileToolCompactPreview(rawDetail?: string | null, title?: string): string {
  const detail = (rawDetail ?? "").trim();
  if (!detail) return "";
  const cleanTitle = (title ?? "").trim();
  const lines = detail
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let jsonDepth = 0;
  for (const rawLine of lines) {
    // Explicit section headers (`参数:` / `结果:`) start a fresh top-level section even if
    // the preceding JSON block was truncated mid-object before its closing brace.
    if (TOOL_PARAM_LINE_RE.test(rawLine)) {
      const rest = rawLine.replace(TOOL_PARAM_LINE_RE, "");
      jsonDepth = advanceJsonContainerDepth(rest, 0);
      continue;
    }
    const startsResultSection = TOOL_RESULT_PREFIX_RE.test(rawLine);
    if (startsResultSection) {
      jsonDepth = 0;
    } else if (jsonDepth > 0) {
      jsonDepth = advanceJsonContainerDepth(rawLine, jsonDepth);
      continue;
    }

    const inlineParamMatch = TOOL_INLINE_PARAM_SUFFIX_RE.exec(rawLine);
    const withoutInlineParams = inlineParamMatch
      ? rawLine.slice(0, inlineParamMatch.index).trim()
      : rawLine;
    if (inlineParamMatch) {
      const tailDepth = advanceJsonContainerDepth(inlineParamMatch[0], 0);
      if (tailDepth > 0) jsonDepth = tailDepth;
    }
    if (!withoutInlineParams) continue;

    const candidate = withoutInlineParams.replace(TOOL_RESULT_PREFIX_RE, "").trim();
    if (!candidate) continue;
    if (/^\s*[\[{]/.test(candidate)) {
      jsonDepth = advanceJsonContainerDepth(candidate, 0);
      continue;
    }
    if (TOOL_JSON_STRUCT_ONLY_RE.test(candidate)) continue;
    if (TOOL_JSON_KEY_VALUE_RE.test(candidate)) continue;
    if (TOOL_JSON_ARRAY_LITERAL_RE.test(candidate)) continue;
    if (TOOL_NOISY_DUMP_RE.test(candidate)) continue;
    if (TOOL_RAW_URL_RE.test(candidate)) continue;
    if (cleanTitle && candidate === cleanTitle) continue;
    return clipMobilePreview(candidate, false, MOBILE_TOOL_COMPACT_PREVIEW_MAX_CHARS);
  }
  return "";
}

export interface MobileExecLivePresentation {
  /** Render elapsed timer inline on the active running thinking row (zero stacked footer). */
  readonly inlineElapsedOnRunningThinking: boolean;
  /** Render the bottom footer row (hidden when settledCollapsed OR active thinking row already shows live status + elapsed). */
  readonly showFooter: boolean;
  /** True ONLY when the footer itself should render an active spinner (never duplicating a spinner already shown inside the list). */
  readonly footerUsesSpinner: boolean;
}

/**
 * Pure presentation contract for Mobile `AssistantExecChain` ensuring at most ONE active
 * thinking status line and at most ONE spinning `<ActivityIndicator>` are visible at any time.
 */
export function resolveMobileExecLivePresentation(opts: {
  readonly isLive: boolean;
  readonly open: boolean;
  readonly settledCollapsed: boolean;
  readonly hasRunningThinking: boolean;
  readonly hasRunningTool: boolean;
}): MobileExecLivePresentation {
  const inlineElapsedOnRunningThinking = Boolean(opts.isLive && opts.open && opts.hasRunningThinking);
  const showFooter = !opts.settledCollapsed && !inlineElapsedOnRunningThinking;
  const footerUsesSpinner = Boolean(
    opts.isLive &&
      showFooter &&
      !opts.hasRunningTool &&
      !inlineElapsedOnRunningThinking,
  );
  return {
    inlineElapsedOnRunningThinking,
    showFooter,
    footerUsesSpinner,
  };
}

export function classifyMobileToolIconName(title: string, stepKind?: string): MobileTraceToolIconName {
  const kind = (stepKind ?? "").toLowerCase();
  if (kind === "thinking") return "head-lightbulb-outline";
  if (kind === "note" || /^(agent_message|协作消息)$/i.test(title)) return "information-outline";
  const signal = `${kind} ${title}`;
  if (kind === "wait" || /等待页面|等待加载|wait_for/i.test(signal)) return "timer-outline";
  if (/截取画面|截屏|screenshot|visual_diff|校验画面/i.test(signal)) return "camera-outline";
  if (/点击|拖拽|操控桌面|批量操作|行动链|click|drag|computer_act/i.test(signal)) return "cursor-default-click-outline";
  if (kind === "search" || /联网搜索|搜索|检索|grep|find/i.test(signal)) return "magnify";
  if (kind === "command" || /查看后台任务|manage_task|命令|终端|脚本|bash|shell|exec/i.test(signal)) return "console";
  if (kind === "edit" || /编辑|修改|写入|创建文件|edit|write|patch/i.test(signal)) return "file-edit-outline";
  if (kind === "read" || /读取文件|查看文件|查阅|read_file/i.test(signal)) return "file-document-outline";
  if (kind === "browser" || /浏览器|网页|页面|标签页|http|web/i.test(signal)) return "web";
  if (/子任务|智能体|agent|subagent|delegate/i.test(signal)) return "robot-outline";
  return "wrench-outline";
}

export interface MobileTraceTimelineEntry {
  id: string;
  kind: "thinking" | "tool";
  iconName?: MobileTraceToolIconName;
  title: string;
  preview: string;
  fullText: string;
  status: "running" | "done" | "error";
  expandable: boolean;
}

export interface MobileTraceTimelineSummary {
  entries: MobileTraceTimelineEntry[];
  hasInterleavedThinking: boolean;
  toolLabels: string[];
  toolCount: number;
  thinkingCount: number;
  runningToolTitle: string | null;
  hasRunningThinking: boolean;
  showTailPlanning: boolean;
}

function clipMobilePreview(raw: string, streaming = false, maxChars = MOBILE_THINKING_PREVIEW_MAX_CHARS): string {
  const stripped = raw
    .replace(/^\s*<signature>[\s\S]*?<\/signature>\s*/gi, "")
    .replace(/([^\s*])\*\*\*\*([^\s*])/g, "$1**\n**$2");
  const lines = stripped
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\*\*/g, "").replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim())
    .filter((l) => l.length > 0);
  const chosen = lines.length > 0 ? (streaming ? lines[lines.length - 1]! : lines[0]!) : "";
  const compact = chosen.replace(/\s+/g, " ").trim();
  if (!compact || MOBILE_THINKING_PLACEHOLDERS.has(compact)) return "";
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

/**
 * Returns true when `traceSteps` already includes chronological interleaved thinking segments.
 */
export function hasMobileInterleavedThinking(
  traceSteps?: readonly MobileTraceStepInput[] | null,
): boolean {
  return Boolean(traceSteps?.some((s) => s.kind === "thinking"));
}

/**
 * Builds the exact chronological interleaved thinking + tool timeline for Mobile's
 * compact execution trace viewport, suppressing the legacy squashed top `thinking` block
 * whenever `traceSteps` already carries interleaved `kind === "thinking"` segments.
 */
export function buildMobileInterleavedTraceTimeline(params: {
  steps: readonly string[];
  traceSteps?: readonly MobileTraceStepInput[];
  thinking?: string;
  isTurnActive?: boolean;
  formatStep?: (raw: string) => string;
}): MobileTraceTimelineSummary {
  const formatStep = params.formatStep ?? ((raw: string) => raw.trim());
  const traceSteps = params.traceSteps ?? [];
  const hasStructured = traceSteps.length > 0;
  const cleanThinking = (params.thinking ?? "").trim();
  const hasInterleavedThinking = hasMobileInterleavedThinking(traceSteps);
  const isTurnActive = Boolean(params.isTurnActive);

  const entries: MobileTraceTimelineEntry[] = [];
  const toolLabels: string[] = [];
  let thinkingCount = 0;
  let runningToolTitle: string | null = null;
  let hasRunningThinking = false;

  if (cleanThinking && !hasInterleavedThinking) {
    const runningNonThinking = traceSteps.some((s) => s.kind !== "thinking" && s.status === "running");
    const isThinkingRunning = Boolean(isTurnActive && !runningNonThinking && !hasStructured && params.steps.length === 0);
    thinkingCount += 1;
    if (isThinkingRunning) hasRunningThinking = true;
    entries.push({
      id: "legacy-thinking",
      kind: "thinking",
      iconName: "head-lightbulb-outline",
      title: isThinkingRunning ? "思考中…" : "思考过程",
      preview: clipMobilePreview(cleanThinking, isThinkingRunning),
      fullText: cleanThinking,
      status: isThinkingRunning ? "running" : "done",
      expandable: true,
    });
  }

  if (hasStructured) {
    for (const st of traceSteps) {
      if (st.kind === "thinking") {
        const rawBody = (st.content ?? st.detail ?? "").trim();
        const rawTitle = formatStep(st.title);
        const fullText = rawBody || (rawTitle && !MOBILE_THINKING_PLACEHOLDERS.has(rawTitle) ? rawTitle : "");
        const isRunning = st.status === "running";
        const preview = clipMobilePreview((st.detail ?? "").trim() || fullText, isRunning);
        thinkingCount += 1;
        if (isRunning) hasRunningThinking = true;
        entries.push({
          id: st.id,
          kind: "thinking",
          iconName: "head-lightbulb-outline",
          title: isRunning ? "思考中…" : "思考过程",
          preview,
          fullText,
          status: st.status,
          expandable: Boolean(fullText),
        });
      } else {
        const label = sanitizeMobileToolCompactTitle(formatStep(st.title));
        const detail = (st.detail ?? "").trim();
        const iconName = classifyMobileToolIconName(label, st.kind);
        if (iconName !== "information-outline") toolLabels.push(label);
        if (st.status === "running" && iconName !== "information-outline") runningToolTitle = label;
        entries.push({
          id: st.id,
          kind: "tool",
          iconName,
          title: label,
          preview: detail && detail !== label ? formatMobileToolCompactPreview(detail, label) : "",
          fullText: detail,
          status: st.status,
          expandable: Boolean(detail),
        });
      }
    }
  } else {
    const grouped: Array<{ label: string; count: number }> = [];
    for (const raw of params.steps) {
      const label = sanitizeMobileToolCompactTitle(formatStep(raw));
      toolLabels.push(label);
      const prev = grouped[grouped.length - 1];
      if (prev && prev.label === label) prev.count += 1;
      else grouped.push({ label, count: 1 });
    }
    grouped.forEach((g, idx) => {
      const title = g.count > 1 ? `${g.label} ×${g.count}` : g.label;
      entries.push({
        id: `legacy-${idx}:${g.label}`,
        kind: "tool",
        iconName: classifyMobileToolIconName(g.label),
        title,
        preview: "",
        fullText: "",
        status: "done",
        expandable: false,
      });
    });
  }

  const showTailPlanning = Boolean(isTurnActive && toolLabels.length > 0 && !runningToolTitle && !hasRunningThinking);

  return {
    entries,
    hasInterleavedThinking,
    toolLabels,
    toolCount: toolLabels.length,
    thinkingCount,
    runningToolTitle,
    hasRunningThinking,
    showTailPlanning,
  };
}

/**
 * Resolves the user-facing assistant display name: uses the trimmed custom nickname
 * when non-empty (grapheme/code-point bounded), otherwise defaults softly to `"小羊"`.
 */
export function resolveAssistantDisplayName(customName?: string | null): string {
  const trimmed = (customName ?? "").trim().replace(/\s+/g, " ");
  if (!trimmed) return DEFAULT_ASSISTANT_NAME;
  return [...trimmed].slice(0, ASSISTANT_CUSTOM_NAME_MAX_LEN).join("");
}

/**
 * Curated 6-portrait full-color mobile companion roster (soft default `"小羊"`,
 * ZERO retro monochrome ink avatars, ZERO third-party brand names).
 */
export const MOBILE_COMPANION_CHARACTERS: readonly MobileCompanionCharacter[] = [
  { id: "xiaoyang-color", name: "绵绵", tagline: "彩色小羊", previewAsset: "color-xiaoyang/default.webp", inkPlate: true, hasMotionClips: true },
  { id: "xiaoyang-night", name: "团子", tagline: "星夜小羊", previewAsset: "posters/xiaoyang-night.webp", inkPlate: true, hasMotionClips: true },
  { id: "kuro-cat", name: "小黑", tagline: "值守黑猫", previewAsset: "posters/kuro-cat.webp", inkPlate: true, hasMotionClips: true },
  { id: "shiba-dev", name: "柴宝", tagline: "元气柴犬", previewAsset: "posters/shiba-dev.webp", inkPlate: true, hasMotionClips: true },
  { id: "fox-architect", name: "小狐", tagline: "冷静智囊", previewAsset: "posters/fox-architect.webp", inkPlate: true, hasMotionClips: true },
  { id: "panda-ops", name: "滚滚", tagline: "稳重熊猫", previewAsset: "posters/panda-ops.webp", inkPlate: true, hasMotionClips: true },
] as const;

export const DEFAULT_MOBILE_COMPANION_ID: MobileCompanionCharacterId = "xiaoyang-color";

const CHARACTER_BY_ID = new Map<string, MobileCompanionCharacter>(
  MOBILE_COMPANION_CHARACTERS.map((c) => [c.id, c]),
);

/**
 * Normalizes any retired monochrome/retro avatar ID (`xiaoyang`, `xiaoyang-ink`, `xiaoyang-ink-*`,
 * `xiaoyang-pocket`) transparently to the 1st official full-color lamb (`xiaoyang-color`).
 */
export function normalizeMobileCompanionId(id?: string | null): MobileCompanionCharacterId {
  const clean = (id ?? "").trim();
  if (CHARACTER_BY_ID.has(clean)) return clean as MobileCompanionCharacterId;
  return DEFAULT_MOBILE_COMPANION_ID;
}

export function resolveMobileCompanionStaticPosterPath(id?: string | null): string {
  return resolveMobileCompanionPosterPath(normalizeMobileCompanionId(id), "idle");
}

export function resolveMobileCompanionCharacter(id?: string | null): MobileCompanionCharacter {
  const normalized = normalizeMobileCompanionId(id);
  return CHARACTER_BY_ID.get(normalized) ?? MOBILE_COMPANION_CHARACTERS[0]!;
}

/**
 * Pure static poster path resolver under `assets/companions/`.
 * Enforces strict per-character isolation across all 6 full-color official companions:
 * - Slot 1 (`xiaoyang-color`): `color-xiaoyang/*` ONLY.
 * - Slot 2 (`xiaoyang-night`): `posters/xiaoyang-night.webp` ONLY.
 * - Slots 3–6 (`kuro-cat`, `shiba-dev`, `fox-architect`, `panda-ops`): strictly their own portraits.
 */
export function resolveMobileCompanionPosterPath(
  characterId: MobileCompanionCharacterId | string,
  mood: MobileCompanionMood,
): string {
  const normalized = normalizeMobileCompanionId(characterId);
  switch (normalized) {
    case "xiaoyang-color":
      switch (mood) {
        case "greeting":
        case "curious":
          return "color-xiaoyang/hello.webp";
        case "happy":
          return "color-xiaoyang/yay.webp";
        case "thinking":
        case "searching":
        case "coding":
        case "telemetry":
          return "color-xiaoyang/working-still.webp";
        case "alert":
          return "color-xiaoyang/waiting.webp";
        case "sleepy":
          return "color-xiaoyang/sleepy.webp";
        default:
          return "color-xiaoyang/default.webp";
      }
    case "xiaoyang-night":
      return "posters/xiaoyang-night.webp";
    case "kuro-cat":
      return "posters/kuro-cat.webp";
    case "shiba-dev":
      return "posters/shiba-dev.webp";
    case "fox-architect":
      return "posters/fox-architect.webp";
    case "panda-ops":
      return "posters/panda-ops.webp";
  }
}

/**
 * Pure animated WebP motion path resolver under `assets/companions/`.
 * Enforces strict per-character motion namespace with ZERO cross-character leakage across all 6 official companions.
 */
export function resolveMobileCompanionMotionPath(
  characterId: MobileCompanionCharacterId | string,
  mood: MobileCompanionMood,
): string {
  const folder = normalizeMobileCompanionId(characterId);
  switch (mood) {
    case "happy":
    case "greeting":
      return `motion/${folder}/happy.webp`;
    case "thinking":
    case "searching":
    case "coding":
    case "schedule":
    case "telemetry":
    case "alert":
      return `motion/${folder}/thinking.webp`;
    default:
      return `motion/${folder}/idle.webp`;
  }
}

// ---------------------------------------------------------------------------
// Zero-compute local 12-mood emotion matcher (<0.05ms, negation-guarded)
// ---------------------------------------------------------------------------

const NEGATED_HAPPY_RE =
  /(?:没|没有|未|还没|还没有|并未|并不|不太|不够|不|无法|未能)\s*(?:完成|通过|全绿|搞定|成功|合并|发布|上线|满意|开心|喜欢|好用|好看|行|ok|ready)|(?:not|no|never|didn['’]?t|don['’]?t|doesn['’]?t|isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t|haven['’]?t|hasn['’]?t|won['’]?t|can['’]?t)\s+(?:yet\s+)?(?:done|fixed|pass(?:ed)?|green|merged|ready|success(?:ful)?|great|good|nice|awesome|happy|working|ok)/i;
const MOOD_GREETING_RE =
  /(?:^|[\s,，!！。])(?:你好|您好|嗨|哈喽|早安|早上好|下午好|晚上好|在吗|\b(?:hello|hi|hey|yo|good\s+morning|good\s+evening)\b)(?:$|[\s,，!！。呀啊呢嘛~～])/i;
const MOOD_ALERT_RE =
  /(报错|失败|异常|错误|阻塞|需要你|待确认|无法|超时|崩溃|卡死|卡顿|很卡|太卡|好卡|特别卡|非常卡|丑|bug|error|failed|crash|broken|blocked|warning|timeout|laggy)/i;
const MOOD_HAPPY_RE =
  /(谢谢|感谢|太棒|厉害|好看|喜欢|牛|赞|完成|通过|全绿|搞定|成功|已合并|已发布|上线|没问题|好的|哈哈|嘿嘿|nice|awesome|great|thanks|thank\s+you|done|passed|green|merged|ready|fixed|success)/i;
const MOOD_SCHEDULE_RE =
  /(日程|日历|任务列表|任务|待办|提醒|排期|明天|定时|闹钟|计划|schedule|calendar|task|todo|remind)/i;
const MOOD_TELEMETRY_RE =
  /(内存|cpu|占用|负载|监控|遥测|性能|主机|服务器|延迟|掉帧|唤醒|metrics|memory|ram|perf|telemetry|latency|host)/i;
const MOOD_CODING_RE =
  /(代码|重构|修复|测试|编译|提交|分支|合并|发版|工作台|终端|pr\b|commit|diff|git|build|test|refactor|fix|deploy|code)/i;
const MOOD_SEARCHING_RE =
  /(调研|搜索|查一下|帮我查|查查|看看|网页|浏览器|github|开源|项目|资料|文档|新闻|search|research|browse|check|lookup|trending)/i;
const MOOD_SLEEPY_RE =
  /(好困|困了|累了|下课|休息|睡觉|晚安|摸鱼|sleepy|tired|goodnight)/i;
const MOOD_CURIOUS_RE =
  /(吗[？?]?$|呢[？?]?$|怎么|为什么|啥|什么|哪里|哪个|是不是|有没有|能不能|[？?])/;

/**
 * Pure zero-compute message emotion & intent matcher.
 * Applies strict negation guards BEFORE positive cues so "还没完成" / "not done"
 * resolves to `"alert"` rather than false `"happy"`.
 */
export function matchMobileMessageEmotion(rawText?: string | null): MobileCompanionMood | null {
  const text = (rawText ?? "").trim();
  if (!text) return null;

  if (MOOD_ALERT_RE.test(text) || NEGATED_HAPPY_RE.test(text)) return "alert";
  if (MOOD_GREETING_RE.test(text)) return "greeting";
  if (MOOD_SLEEPY_RE.test(text)) return "sleepy";
  if (MOOD_HAPPY_RE.test(text)) return "happy";
  if (MOOD_SCHEDULE_RE.test(text)) return "schedule";
  if (MOOD_TELEMETRY_RE.test(text)) return "telemetry";
  if (MOOD_SEARCHING_RE.test(text)) return "searching";
  if (MOOD_CODING_RE.test(text)) return "coding";
  if (MOOD_CURIOUS_RE.test(text)) return "curious";
  return null;
}

export interface MobileCompanionMoodInput {
  busy: boolean;
  busyLabel?: string | null;
  userTyping?: boolean;
  draftText?: string | null;
  blockedCount?: number;
  hasError?: boolean;
  lastConversationRole?: "user" | "assistant" | null;
  lastConversationText?: string | null;
  lastNoticeText?: string | null;
}

/**
 * Unified 12-mood real-time companion mood resolver with strict notice isolation:
 * - Active busy phases map directly to searching/coding/schedule/telemetry/thinking.
 * - Live draft typing reacts immediately to intent or falls back to listening.
 * - A neutral real conversation turn stays `"idle"` (or `"alert"` if agents are blocked)
 *   and NEVER leaks stale background notice text into active chat.
 */
export function deriveMobileCompanionMood(input: MobileCompanionMoodInput): MobileCompanionMood {
  if (input.busy) {
    const lbl = (input.busyLabel ?? "").trim();
    if (/(遥测|主机|监控|巡检|内存|CPU|metrics|host)/i.test(lbl)) return "telemetry";
    if (/(日程|任务|提醒|排期|日历|calendar|task|schedule)/i.test(lbl)) return "schedule";
    if (/(查|搜|浏览|网页|读|看|找|检索|search|browse|read|fetch|look)/i.test(lbl)) return "searching";
    if (/(编|写|改|测试|单测|压测|构建|编译|修|code|build|test|fix|edit)/i.test(lbl)) return "coding";
    return "thinking";
  }

  if (input.userTyping) {
    const draftMood = matchMobileMessageEmotion(input.draftText);
    if (draftMood) return draftMood;
    return "listening";
  }

  if (input.hasError) return "alert";

  const convoText = (input.lastConversationText ?? "").trim();
  if (convoText) {
    const matched = matchMobileMessageEmotion(convoText);
    if (matched) return matched;
    if (input.lastConversationRole === "user") return "listening";
    return (input.blockedCount ?? 0) > 0 ? "alert" : "idle";
  }

  if ((input.blockedCount ?? 0) > 0) return "alert";

  const noticeText = (input.lastNoticeText ?? "").trim();
  if (noticeText) {
    if (MOOD_ALERT_RE.test(noticeText) || NEGATED_HAPPY_RE.test(noticeText)) return "alert";
    if (MOOD_HAPPY_RE.test(noticeText)) return "happy";
  }

  return "idle";
}

export interface CompanionConversationSlice {
  lastConversationRole: "user" | "assistant" | null;
  lastConversationText: string | null;
  lastNoticeText: string | null;
  hasError: boolean;
}

/**
 * Extracts latest real conversation turn and latest proactive notice separately
 * so background notices never drown out active chat emotion.
 */
export function extractCompanionConversationContext(
  items: readonly { role: string; text?: string; error?: boolean; notice?: { title?: string; body?: string }; action?: unknown }[],
): CompanionConversationSlice {
  let lastConversationRole: "user" | "assistant" | null = null;
  let lastConversationText: string | null = null;
  let lastNoticeText: string | null = null;
  let hasError = false;

  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i]!;
    if (!lastConversationText && (it.role === "user" || it.role === "assistant") && !it.action) {
      const txt = (it.text ?? "").trim();
      if (txt) {
        lastConversationRole = it.role;
        lastConversationText = txt;
        hasError = Boolean(it.error);
      }
    }
    if (!lastNoticeText && it.role === "notice" && it.notice) {
      const nTxt = [it.notice.title, it.notice.body].filter(Boolean).join(" ").trim();
      if (nTxt) lastNoticeText = nTxt;
    }
    if (lastConversationText && lastNoticeText) break;
  }

  return { lastConversationRole, lastConversationText, lastNoticeText, hasError };
}

export interface CompanionMotionGateInput {
  appActive: boolean;
  screenFocused: boolean;
  reducedMotion: boolean;
  hasMotionClip: boolean;
  mood: MobileCompanionMood;
  busy?: boolean;
  isTyping?: boolean;
  isScrolling?: boolean;
  /** True when user just tapped the companion or triggered an active burst. */
  tapped?: boolean;
  /** When true (default for Android frame-budget protection), rests on static poster during quiet idle. */
  pauseWhenIdle?: boolean;
}

/**
 * Pure playback gate ensuring animated WebP clips auto-pause cleanly to static posters on
 * app background, tab blur, reduced-motion, active scroll/typing, or quiet idle.
 */
export function shouldPlayCompanionMotion(input: CompanionMotionGateInput): boolean {
  if (!input.appActive || !input.screenFocused || input.reducedMotion || !input.hasMotionClip) {
    return false;
  }
  if (input.isScrolling || input.isTyping) return false;
  const pauseIdle = input.pauseWhenIdle !== false;
  if (pauseIdle && input.mood === "idle" && !input.busy && !input.tapped) {
    return false;
  }
  return true;
}
