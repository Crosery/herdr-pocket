import { useSyncExternalStore } from "react";
import { planningAfterActions } from "../../../../packages/protocol/src/public/conversation.ts";
import {
  extractInlineEditDiff,
  toolInputFilePath,
  type ChatRow,
  type ToolCategory,
  type ToolStep,
  type TurnEntry,
} from "./chatFold";
import { extractThinkingPreview } from "./smoothStream";

export type CompactTraceStyle = "deepseek" | "t3" | "detailed";

export const DEFAULT_COMPACT_TRACE_STYLE: CompactTraceStyle = "detailed";
export const COMPACT_TRACE_STYLE_STORAGE_KEY = "herdr-pocket-compact-trace-style-v2";

export const COMPACT_TRACE_VIEWPORT_MAX_HEIGHT_PX = 276;
export const COMPACT_TRACE_AUTO_FOLLOW_THRESHOLD_PX = 24;
export const COMPACT_TRACE_ELAPSED_TICK_MS = 1000;
export const COMPACT_TRACE_SNIPPET_MAX_CHARS = 96;
export const COMPACT_TRACE_MAX_T3_FILE_PILLS = 3;

export interface CompactTraceStyleOption {
  value: CompactTraceStyle;
  label: string;
  shortLabel: string;
  note: string;
}

export const COMPACT_TRACE_STYLE_OPTIONS: readonly CompactTraceStyleOption[] = Object.freeze([
  {
    value: "deepseek",
    label: "精简流",
    shortLabel: "精简流",
    note: "固定高度可滚动步骤流 + 顶部实时摘要与底部阶段计时",
  },
  {
    value: "t3",
    label: "极简",
    shortLabel: "极简",
    note: "极简单行状态条 + 文件变更胶囊，点击展开分步卡片",
  },
  {
    value: "detailed",
    label: "完整",
    shortLabel: "完整",
    note: "保留原有完整分组折叠与逐条展开视图",
  },
]);

export function normalizeCompactTraceStyle(raw: unknown): CompactTraceStyle {
  if (raw === "deepseek" || raw === "t3" || raw === "detailed") return raw;
  return DEFAULT_COMPACT_TRACE_STYLE;
}

type HarmonyPrefBridge = {
  PocketHarmony?: {
    getPref?: (key: string) => string | null | undefined;
    setPref?: (key: string, value: string) => void;
  };
};

function readPersistedStyle(): CompactTraceStyle {
  try {
    const bridge = typeof window !== "undefined" ? (window as unknown as HarmonyPrefBridge).PocketHarmony : undefined;
    const fromHarmony = bridge?.getPref?.(COMPACT_TRACE_STYLE_STORAGE_KEY);
    if (fromHarmony) return normalizeCompactTraceStyle(fromHarmony);
    if (typeof localStorage !== "undefined") {
      const fromLocal = localStorage.getItem(COMPACT_TRACE_STYLE_STORAGE_KEY);
      if (fromLocal) return normalizeCompactTraceStyle(fromLocal);
    }
  } catch {
    // storage unavailable (SSR / restricted context)
  }
  return DEFAULT_COMPACT_TRACE_STYLE;
}

function persistStyle(next: CompactTraceStyle): void {
  try {
    const bridge = typeof window !== "undefined" ? (window as unknown as HarmonyPrefBridge).PocketHarmony : undefined;
    bridge?.setPref?.(COMPACT_TRACE_STYLE_STORAGE_KEY, next);
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(COMPACT_TRACE_STYLE_STORAGE_KEY, next);
    }
  } catch {
    // ignore persistence errors in private/SSR contexts
  }
}

let currentStyle: CompactTraceStyle = readPersistedStyle();
const listeners = new Set<() => void>();

export function getCompactTraceStyle(): CompactTraceStyle {
  return currentStyle;
}

export function setCompactTraceStyle(next: CompactTraceStyle): void {
  const normalized = normalizeCompactTraceStyle(next);
  if (normalized === currentStyle) return;
  currentStyle = normalized;
  persistStyle(normalized);
  for (const listener of listeners) listener();
}

export function resetCompactTraceStyleForTest(style: CompactTraceStyle = DEFAULT_COMPACT_TRACE_STYLE): void {
  currentStyle = normalizeCompactTraceStyle(style);
  for (const listener of listeners) listener();
}

export function subscribeCompactTraceStyle(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useCompactTraceStyle(): CompactTraceStyle {
  return useSyncExternalStore(subscribeCompactTraceStyle, getCompactTraceStyle, getCompactTraceStyle);
}

// ---------------------------------------------------------------------------
// Trace step classification, compact header/footer synthesis, and grouped pills
// ---------------------------------------------------------------------------

export type TraceActionIconKind =
  | "shell"
  | "thinking"
  | "read"
  | "edit"
  | "search"
  | "cancel"
  | "web"
  | "screenshot"
  | "click"
  | "wait"
  | "input"
  | "scroll"
  | "inspect"
  | "tabs"
  | "network"
  | "memory"
  | "schedule"
  | "social"
  | "subagent"
  | "tool"
  | "note";

export interface ClassifiedTraceEntry {
  id: string;
  kind: TurnEntry["kind"];
  iconKind: TraceActionIconKind;
  verb: string;
  summary: string;
  running: boolean;
  isError: boolean;
  ts: number;
}

const CANCEL_TOOL_NAME_RE = /(?:cancel|kill|stop|abort|terminate)/i;
const ACTION_CHAIN_TOOL_NAME_RE = /^(?:run_action_chain|action_chain|actionChain(?:\.run)?)$/i;
const SHELL_TOOL_NAME_RE = /(?:^|[_-])(?:bash|shell|exec|run_command|command|terminal|cmd|sh|zsh|powershell)(?:$|[_-])/i;
const READ_TOOL_NAME_RE = /(?:^|[_-])(?:read|view|cat|open|list_dir|ls|stat)(?:$|[_-])/i;
const EDIT_TOOL_NAME_RE = /(?:^|[_-])(?:edit|write|patch|replace|multi_replace|create_file|save|apply)(?:$|[_-])/i;
const SEARCH_TOOL_NAME_RE = /(?:^|[_-])(?:grep|find|glob|search|ripgrep|rg|locate|symbol)(?:$|[_-])/i;
const WEB_TOOL_NAME_RE = /(?:^|[_-])(?:web|fetch|http|curl|browser|search_web|read_url)(?:$|[_-])/i;
const SUBAGENT_TOOL_NAME_RE = /(?:^|[_-])(?:subagent|agent|swarm|spawn|delegate|invoke_subagent)(?:$|[_-])/i;

const SCREENSHOT_STEP_RE = /(?:截取画面|截屏|屏幕截图|screenshot|capture_screen|visual_diff|视觉校验|校验画面)/i;
const CLICK_STEP_RE = /(?:点击元素|点击坐标|双击|右键|拖拽|悬停|移动鼠标|操作桌面|桌面操控|批量操作|click|dblclick|hover|drag|mouse|opencu_click|computer_act|\bbatch\b)/i;
const WAIT_STEP_RE = /(?:等待页面|等待就绪|等待加载|等待稳定|等待\s*\d|wait_for|browser_wait|\bwait\b|sleep)/i;
const INPUT_STEP_RE = /(?:输入文本|输入文字|填写输入|填写表单|发送按键|按键|按住按键|松开按键|快捷键|粘贴|选择下拉|fill|type_text|\btype\b|press|hotkey|key_down|key_up|select_option|paste)/i;
const SCROLL_STEP_RE = /(?:滚动页面|向上滚|向下滚|滚轮|scroll|wheel)/i;
const INSPECT_STEP_RE = /(?:读取页面|页面快照|页面结构|视觉地标|定位元素|检查元素|snapshot|visual_tags|dom_inspect|inspect|a11y|ax_tree)/i;
const TABS_STEP_RE = /(?:标签页|切换标签|新建标签|关闭标签|窗口列表|\btabs\b|new_tab|switch_tab|close_tab)/i;
const NETWORK_STEP_RE = /(?:网络抓包|抓包|网络请求|接口请求|browser_net|\bnetwork\b|fetch_webpage|web_fetch|\bfetch\b|\bhttp\b|\bcurl\b)/i;
const MEMORY_STEP_RE = /(?:记忆|回忆|memory_|recall|remember)/i;
const SCHEDULE_STEP_RE = /(?:日程|日历|提醒|待办|定时任务|calendar|reminder|schedule|task_)/i;
const SOCIAL_STEP_RE = /(?:伙伴|茶会|好友请教|请教好友|tea_ask_peer|tea_list_peers|tea_)/i;
const WEB_SEARCH_STEP_RE = /(?:联网搜索|联网检索|网络搜索|网页搜索|搜索了|web_search|search_web)/i;

const GENERIC_THINKING_PLACEHOLDERS = new Set(["思考过程", "思考中…", "思考中", "思考"]);

const VERB_SYNONYM_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  运行命令: ["运行命令", "执行命令", "运行终端命令", "执行终端命令", "执行终端", "运行脚本", "执行脚本", "终端执行", "执行了命令"],
  读取文件: ["读取文件", "读取了文件", "查看文件", "查看了文件", "查阅文件", "查阅代码", "打开文件", "阅读文件"],
  编辑文件: ["编辑文件", "编辑了文件", "修改文件", "修改了文件", "修改代码", "编辑代码", "写入文件", "创建文件", "更新文件"],
  搜索代码: ["搜索代码", "搜索文件", "检索代码", "查找代码", "查找文件"],
  查阅网页: ["查阅网页", "浏览网页", "打开网页", "访问网页"],
  打开网页: ["打开网页", "访问网页", "浏览网页", "浏览器 open", "浏览器 goto"],
  读取页面: ["读取页面", "页面快照", "浏览器 snapshot"],
  截取画面: ["截取画面", "屏幕截图", "截屏", "浏览器 screenshot"],
  点击元素: ["点击元素", "点击坐标", "浏览器 click"],
  滚动页面: ["滚动页面", "浏览器 scroll"],
  输入文字: ["输入文字", "输入文本", "填写输入", "填写表单", "浏览器 fill", "浏览器 type"],
  等待页面就绪: ["等待页面就绪", "等待页面", "等待加载", "浏览器 wait"],
  查看标签页: ["查看标签页", "标签页", "浏览器 tabs"],
  网络请求: ["网络请求", "网络抓包", "浏览器 network"],
  批量操作: ["批量操作浏览器", "批量操作"],
  联网搜索: ["联网搜索", "联网检索", "网络搜索", "网页搜索"],
  操控桌面: ["操控桌面", "桌面操控", "操作桌面"],
  行动链执行: ["行动链执行", "执行行动链", "行动链快决策"],
  调度子任务: ["调度子任务", "子任务", "后台从助理"],
  查阅记忆: ["查阅记忆", "记忆", "回忆"],
  处理日程: ["处理日程", "日程", "提醒"],
  伙伴协作: ["伙伴协作", "伙伴", "茶会协作", "茶会"],
  取消后台任务: ["取消后台任务", "取消任务"],
};

function stripInlineMarkdownNoise(text: string): string {
  return text
    .replace(/\*\*/g, "")
    .replace(/__/g, "")
    .replace(/^#+\s*/, "")
    .replace(/^[-*]\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncateInline(raw: string, maxChars = COMPACT_TRACE_SNIPPET_MAX_CHARS): string {
  const singleLine = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => stripInlineMarkdownNoise(line))
    .find((line) => line.length > 0);
  const compact = singleLine ?? stripInlineMarkdownNoise(raw);
  if (!compact) return "";
  return compact.length > maxChars ? `${compact.slice(0, maxChars - 1)}…` : compact;
}

const INTERNAL_CHANNEL_PROMPT_PREFIX_RES: readonly RegExp[] = [
  /^(?:Private\s+direct\s+message|Direct\s+message|Group\s+message|Channel\s+message|Incoming\s+message)\s+received\s+from\s+[^\n.。!！…]*[.。!！…]*\s*/i,
  /^(?:Direct\s+natural\s+langua[^\n.。!！…]*|Reply\s+directly\s+in\s+natural\s+langua[^\n.。!！…]*|Respond\s+directly\s+in\s+natural\s+langua[^\n.。!！…]*|Do\s+not\s+expose\s+internal[^\n.。!！…]*)[.。!！…]*\s*/i,
  /^\[(?:internal|system|channel)\s+context\][^\n]*\s*/i,
];

/**
 * Strips internal English channel-routing wrapper boilerplate (e.g.
 * `"Private direct message received from QQ. Direct natural language..."`)
 * from user-visible thinking preview snippets while preserving real Chinese/English reasoning.
 */
export function sanitizeThinkingPreviewText(raw: string): string {
  if (!raw) return "";
  const lines = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\r\n?/g, "\n")
    .split("\n");
  for (const rawLine of lines) {
    let cleaned = stripInlineMarkdownNoise(rawLine);
    if (!cleaned) continue;
    let changed = true;
    while (changed && cleaned) {
      changed = false;
      for (const re of INTERNAL_CHANNEL_PROMPT_PREFIX_RES) {
        const next = cleaned.replace(re, "").trim();
        if (next !== cleaned) {
          cleaned = next;
          changed = true;
        }
      }
    }
    if (cleaned && !GENERIC_THINKING_PLACEHOLDERS.has(cleaned)) {
      return cleaned;
    }
  }
  return "";
}

function extractCleanThinkingSummary(raw: string, streaming: boolean): string {
  const preview = extractThinkingPreview(raw, streaming);
  const sanitized = sanitizeThinkingPreviewText(preview) || sanitizeThinkingPreviewText(raw);
  const compact = truncateInline(sanitized);
  if (!compact || GENERIC_THINKING_PLACEHOLDERS.has(compact)) return "";
  return compact;
}

const COORD_PAIR_RE = /^\(\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*\)$/;

function unwrapBalancedOuterParens(raw: string): string {
  const s = raw.trim();
  if (s.length < 3 || COORD_PAIR_RE.test(s)) return s;
  const open = s[0];
  const close = s[s.length - 1];
  const isParenPair = (open === "(" && close === ")") || (open === "（" && close === "）") || (open === "（" && close === ")") || (open === "(" && close === "）");
  if (!isParenPair) return s;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "(" || ch === "（") depth += 1;
    else if (ch === ")" || ch === "）") depth -= 1;
    if (depth === 0 && i < s.length - 1) return s;
  }
  return depth === 0 ? s.slice(1, -1).trim() : s;
}

function stripRedundantVerbPrefix(verb: string, rawSummary: string): string {
  let clean = truncateInline(rawSummary);
  if (!clean) return "";
  const candidates = VERB_SYNONYM_PREFIXES[verb] ?? [verb];
  // Run up to 2 passes so chains like "操作浏览器 · https://..." or "桌面操控（家里的 Mac）" collapse cleanly.
  for (let pass = 0; pass < 2 && clean; pass += 1) {
    let stripped = false;
    if (verb === "查阅网页" || verb === "打开网页") {
      const browserUrlMatch = /^(?:操作浏览器|浏览器)\s*(?:[·•:：—-]\s*|\s+)(?=(?:https?:\/\/|www\.|打开网页|浏览网页|访问网页))/i.exec(clean);
      if (browserUrlMatch) {
        clean = clean.slice(browserUrlMatch[0].length).trim();
        stripped = true;
      }
    }
    if (stripped) continue;
    for (const prefix of candidates) {
      if (clean === prefix) return "";
      const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const parenMatch = new RegExp(`^${escaped}\\s*([（(][^()（）]+[)）])(?:\\s*(?:[·•:：—-]\\s*|\\s+)(.*))?$`).exec(clean);
      if (parenMatch) {
        const inner = unwrapBalancedOuterParens(parenMatch[1] ?? "");
        const rest = (parenMatch[2] ?? "").trim();
        clean = rest ? `${inner} · ${rest}` : inner;
        stripped = true;
        break;
      }
      const prefixed = new RegExp(`^${escaped}\\s*(?:[·•:：—-]\\s*|\\s+)`).exec(clean);
      if (prefixed) {
        clean = unwrapBalancedOuterParens(clean.slice(prefixed[0].length).trim());
        stripped = true;
        break;
      }
    }
    if (!stripped) break;
  }
  return clean;
}

// Some tools serialize the argument object and its individual values separately.
// Decode only the payload and the top-level Action, never task IDs, stdin or summaries.
function unwrapTaskArgument(value: unknown): unknown {
  for (let depth = 0; depth < 3 && typeof value === "string"; depth++) {
    const raw = value.trim();
    try { value = JSON.parse(raw); }
    catch {
      const unescaped = raw.replace(/\\"/g, '"');
      if (unescaped === raw) return raw;
      value = unescaped;
    }
  }
  return value;
}

function taskAction(input: unknown) {
  const args = unwrapTaskArgument(input);
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const value = unwrapTaskArgument(Object.entries(args).find(([k]) => k.toLowerCase() === "action")?.[1]);
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function mapCategoryToIconAndVerb(cat: ToolCategory): { iconKind: TraceActionIconKind; verb: string } {
  switch (cat) {
    case "run":
      return { iconKind: "shell", verb: "运行命令" };
    case "read":
      return { iconKind: "read", verb: "读取文件" };
    case "edit":
      return { iconKind: "edit", verb: "编辑文件" };
    case "search":
      return { iconKind: "search", verb: "搜索代码" };
    case "web":
      return { iconKind: "web", verb: "查阅网页" };
    case "agent":
      return { iconKind: "subagent", verb: "调度子任务" };
    default:
      return { iconKind: "tool", verb: "调用工具" };
  }
}

export function isManagedTask(name: string): boolean {
  return /(?:^|[._:/-])manage_task$/i.test(name.trim());
}

export function classifyToolStepAction(step: ToolStep): { iconKind: TraceActionIconKind; verb: string } {
  const name = step.name.trim();
  if (isManagedTask(name)) {
    switch (taskAction(step.input)) {
      case "kill": return { iconKind: "cancel", verb: "取消后台任务" };
      case "send_input": return { iconKind: "input", verb: "向后台任务输入" };
      case "status":
      case "list": return { iconKind: "inspect", verb: "查看后台任务" };
      default: return { iconKind: "tool", verb: "管理后台任务" };
    }
  }
  if (CANCEL_TOOL_NAME_RE.test(name)) return { iconKind: "cancel", verb: "取消后台任务" };
  const summary = (step.summary ?? "").trim();
  const signal = `${name} ${summary}`;

  // Capability denial & app-capability management steps must NEVER fall into file-read verbs.
  if (name === "capability_denied" || /^拒绝未授权能力/.test(summary)) {
    return { iconKind: "cancel", verb: "权限受限" };
  }
  if (
    name === "app_capability" ||
    /^(?:app_capabilities_(?:list|invoke)|collab_bot_(?:list|create|update|delete))$/i.test(name)
  ) {
    if (/协作助理|collab_bot_/i.test(signal)) {
      const isMutation = /创建|删除|调整|修改|停用|启用|collab_bot_(?:create|update|delete)/i.test(signal);
      return { iconKind: "social", verb: isMutation ? "管理助理" : "查询助理" };
    }
    if (/主助理设置|软件与主助理设置|软件设置/i.test(signal)) {
      return { iconKind: "inspect", verb: /修改|更新|切换/.test(summary) ? "修改设置" : "读取设置" };
    }
    if (/插件与技能/.test(summary)) return { iconKind: "inspect", verb: "查看能力" };
    return { iconKind: "tool", verb: "软件能力" };
  }

  // Classify "行动链执行" strictly by structured tool name so shell/search command arguments
  // (e.g. `grep -rl "run_action_chain"`) are NEVER misclassified as action-chain execution.
  if (ACTION_CHAIN_TOOL_NAME_RE.test(name)) {
    return { iconKind: "click", verb: "行动链执行" };
  }
  // Explicit shell/code-search tools must never be hijacked by keywords inside command arguments
  // (e.g. `grep -rl "computer_act"` or `rg "OpenCU"` must stay `运行命令`, never `操控桌面`).
  if (SHELL_TOOL_NAME_RE.test(name)) {
    return { iconKind: "shell", verb: "运行命令" };
  }
  if (SEARCH_TOOL_NAME_RE.test(name) && !/^(?:web_search|search_web|internet_search|google_search)$/i.test(name)) {
    return { iconKind: "search", verb: "搜索代码" };
  }

  // Fine-grained semantic icons so browser, desktop, memory, schedule, and social steps
  // each display their own distinct visual cue rather than collapsing into one generic icon.
  if (SOCIAL_STEP_RE.test(signal)) return { iconKind: "social", verb: "伙伴协作" };
  if (MEMORY_STEP_RE.test(signal)) return { iconKind: "memory", verb: "查阅记忆" };
  if (SCHEDULE_STEP_RE.test(signal)) return { iconKind: "schedule", verb: "处理日程" };
  if (WEB_SEARCH_STEP_RE.test(signal)) return { iconKind: "search", verb: "联网搜索" };
  if (SCREENSHOT_STEP_RE.test(signal)) {
    return { iconKind: "screenshot", verb: /视觉校验|校验画面|visual_diff/i.test(signal) ? "校验画面" : "截取画面" };
  }
  if (CLICK_STEP_RE.test(signal)) {
    if (/批量操作|\bbatch\b/i.test(signal)) return { iconKind: "click", verb: "批量操作" };
    if (
      /^(?:computer_act|computer|desktop_act)$/i.test(name) ||
      (!SHELL_TOOL_NAME_RE.test(name) && /操作桌面|桌面操控|computer_act/i.test(signal))
    ) {
      return { iconKind: "click", verb: "操控桌面" };
    }
    if (/拖拽|drag/i.test(signal)) return { iconKind: "click", verb: "拖拽元素" };
    return { iconKind: "click", verb: "点击元素" };
  }
  if (WAIT_STEP_RE.test(signal)) return { iconKind: "wait", verb: "等待页面就绪" };
  if (INPUT_STEP_RE.test(signal)) {
    return { iconKind: "input", verb: /按键|快捷键|press|hotkey|key_/i.test(signal) ? "发送按键" : "输入文字" };
  }
  if (SCROLL_STEP_RE.test(signal)) return { iconKind: "scroll", verb: "滚动页面" };
  if (TABS_STEP_RE.test(signal)) return { iconKind: "tabs", verb: "查看标签页" };
  if (NETWORK_STEP_RE.test(signal)) return { iconKind: "network", verb: "网络请求" };
  if (INSPECT_STEP_RE.test(signal)) {
    return { iconKind: "inspect", verb: /视觉地标|visual_tags/i.test(signal) ? "视觉地标" : "读取页面" };
  }
  if (/打开网页|goto|navigate/i.test(signal)) return { iconKind: "web", verb: "打开网页" };

  if (SHELL_TOOL_NAME_RE.test(name)) return { iconKind: "shell", verb: "运行命令" };
  if (EDIT_TOOL_NAME_RE.test(name)) return { iconKind: "edit", verb: "编辑文件" };
  if (READ_TOOL_NAME_RE.test(name)) return { iconKind: "read", verb: "读取文件" };
  if (SEARCH_TOOL_NAME_RE.test(name)) return { iconKind: "search", verb: "搜索代码" };
  if (WEB_TOOL_NAME_RE.test(name)) return { iconKind: "web", verb: "查阅网页" };
  if (SUBAGENT_TOOL_NAME_RE.test(name)) return { iconKind: "subagent", verb: "调度子任务" };
  return mapCategoryToIconAndVerb(step.category);
}

export function classifyTraceEntry(entry: TurnEntry): ClassifiedTraceEntry {
  if (entry.kind === "thinking") {
    return {
      id: entry.id,
      kind: "thinking",
      iconKind: "thinking",
      verb: "思考",
      summary: extractCleanThinkingSummary(entry.text, Boolean(entry.streaming)),
      running: Boolean(entry.streaming),
      isError: false,
      ts: entry.ts,
    };
  }
  if (entry.kind === "note") {
    return {
      id: entry.id,
      kind: "note",
      iconKind: "note",
      verb: "记录",
      summary: truncateInline(entry.summary || entry.text) || "系统状态更新",
      running: false,
      isError: false,
      ts: entry.ts,
    };
  }
  const { iconKind, verb } = classifyToolStepAction(entry.step);
  const rawSummary = entry.step.summary || toolInputFilePath(entry.step.input) || entry.step.name;
  return {
    id: entry.id,
    kind: "tool",
    iconKind,
    verb,
    summary: stripRedundantVerbPrefix(verb, rawSummary),
    running: Boolean(entry.step.running),
    isError: Boolean(entry.step.isError),
    ts: entry.ts,
  };
}

export function formatCompactDuration(totalSeconds: number): string {
  const safeSec = Math.max(0, Math.floor(Number.isFinite(totalSeconds) ? totalSeconds : 0));
  if (safeSec < 60) return `${Math.max(1, safeSec)} 秒`;
  const mins = Math.floor(safeSec / 60);
  const remSec = safeSec % 60;
  if (mins < 60) {
    return remSec > 0 ? `${mins} 分 ${remSec} 秒` : `${mins} 分`;
  }
  const hrs = Math.floor(mins / 60);
  const remMin = mins % 60;
  return remMin > 0 ? `${hrs} 时 ${remMin} 分` : `${hrs} 时`;
}

export type ActivityGroupRow = Extract<ChatRow, { kind: "activity_group" }>;

export interface DeepSeekHeaderSummary {
  leadText: string;
  snippet: string;
}

export function buildDeepSeekHeaderSummary(
  row: ActivityGroupRow,
  classified: readonly ClassifiedTraceEntry[],
  groupActive: boolean,
): DeepSeekHeaderSummary {
  const hasShell = classified.some((c) => c.iconKind === "shell");
  const hasOtherTool = classified.some(
    (c) => c.kind === "tool" && c.iconKind !== "shell",
  );
  const hasAnyTool = row.tools.length > 0 || classified.some((c) => c.kind === "tool");
  const hasOnlyNotes = !hasAnyTool && classified.length > 0 && classified.every((c) => c.kind === "note");
  const lastEntry = classified.length > 0 ? classified[classified.length - 1] : undefined;

  let leadText: string;
  let activeHeaderVerb: string | null = null;
  let activeActionVerb: string | null = null;
  if (groupActive) {
    if (row.activeStep) {
      const activeAction = classifyToolStepAction(row.activeStep);
      const headerVerb =
        row.activeStep.category === "web" &&
        (activeAction.iconKind === "inspect" || activeAction.iconKind === "web")
          ? "查阅网页"
          : activeAction.verb;
      activeHeaderVerb = headerVerb;
      activeActionVerb = activeAction.verb;
      leadText = `正在${headerVerb}`;
    } else {
      leadText = planningAfterActions(hasShell, hasShell ? hasOtherTool : hasAnyTool);
    }
  } else {
    if (hasShell && hasOtherTool) {
      leadText = "已执行命令并调用工具";
    } else if (hasShell) {
      leadText = "已执行命令并完成推演";
    } else if (hasAnyTool) {
      leadText = row.headline || `已调用 ${row.tools.length} 个工具`;
    } else if (hasOnlyNotes) {
      leadText = lastEntry?.summary || row.headline || "状态记录";
    } else {
      leadText = "思考过程";
    }
  }

  const latestThoughtSnippet = row.latestThought ? extractCleanThinkingSummary(row.latestThought, groupActive) : "";
  const rawActiveSnippet = row.activeStep ? truncateInline(row.activeStep.summary || row.activeStep.name) : "";
  const activeSnippet = row.activeStep
    ? stripRedundantVerbPrefix(
        activeHeaderVerb ?? "",
        stripRedundantVerbPrefix(activeActionVerb ?? "", rawActiveSnippet),
      )
    : "";
  const fallbackDetail = truncateInline(sanitizeThinkingPreviewText(row.detailLine || "") || "");
  const cleanFallbackDetail = GENERIC_THINKING_PLACEHOLDERS.has(fallbackDetail) ? "" : fallbackDetail;
  const snippet = row.activeStep
    ? activeSnippet
    : lastEntry?.kind === "thinking"
      ? lastEntry.summary
      : latestThoughtSnippet || lastEntry?.summary || cleanFallbackDetail;

  return { leadText, snippet };
}

export interface DeepSeekFooterPhase {
  text: string;
  phaseKind: "thinking" | "shell" | "read" | "edit" | "tool" | "done" | "error";
}

export function buildDeepSeekFooterPhase(
  row: ActivityGroupRow,
  groupActive: boolean,
  elapsedSeconds: number,
): DeepSeekFooterPhase {
  const stepCount = Math.max(
    row.entries?.length ?? 0,
    (row.tools?.length ?? 0) + (row.thoughts?.length ?? 0) + (row.notes?.length ?? 0),
  );

  if (groupActive) {
    const dur = formatCompactDuration(Math.max(1, elapsedSeconds));
    if (row.activeStep) {
      const action = classifyToolStepAction(row.activeStep);
      if (action.iconKind === "shell") return { phaseKind: "shell", text: `执行命令中，用时 ${dur} …` };
      if (action.iconKind === "edit") return { phaseKind: "edit", text: `修改代码中，用时 ${dur} …` };
      if (
        action.iconKind === "read" ||
        action.iconKind === "search" ||
        action.iconKind === "web" ||
        action.iconKind === "inspect" ||
        action.iconKind === "screenshot" ||
        action.iconKind === "network" ||
        action.iconKind === "memory"
      ) {
        return { phaseKind: "read", text: `检索分析中，用时 ${dur} …` };
      }
      return { phaseKind: "tool", text: `调用工具中，用时 ${dur} …` };
    }
    return { phaseKind: "thinking", text: `深度推演中，用时 ${dur} …` };
  }

  const settledSeconds =
    row.endTs > 0 && row.ts > 0 && row.endTs > row.ts ? Math.round((row.endTs - row.ts) / 1000) : 0;
  const durPart = settledSeconds >= 1 ? ` · 用时 ${formatCompactDuration(settledSeconds)}` : "";
  const errPart = row.failedCount > 0 ? ` · ${row.failedCount} 处异常` : "";
  return {
    phaseKind: row.failedCount > 0 ? "error" : "done",
    text: `已完成，共 ${Math.max(1, stepCount)} 步${durPart}${errPart}`,
  };
}

export interface T3FileDiffPill {
  fileName: string;
  fullPath: string;
  added: number;
  removed: number;
  edited: boolean;
}

function fileBasename(rawPath: string): string {
  const clean = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function countTextLines(val: unknown): number {
  if (typeof val !== "string" || val.length === 0) return 0;
  const trimmed = val.endsWith("\n") ? val.slice(0, -1) : val;
  return trimmed.length === 0 ? 1 : trimmed.split(/\r?\n/).length;
}

function countUnifiedPatchLines(patch: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}

function parseRawObject(val: unknown): Record<string, unknown> | null {
  let cur: unknown = val;
  for (let depth = 0; depth < 2 && typeof cur === "string"; depth += 1) {
    const t = cur.trim();
    if (!t || (t[0] !== "{" && t[0] !== '"')) return null;
    try { cur = JSON.parse(t); } catch { return null; }
  }
  return cur && typeof cur === "object" && !Array.isArray(cur) ? (cur as Record<string, unknown>) : null;
}

function countStepLineDiff(step: ToolStep): { added: number; removed: number } {
  const raw = parseRawObject(step.input);
  let added = 0;
  let removed = 0;
  const countPair = (oldText: unknown, newText: unknown) => {
    removed += countTextLines(oldText);
    added += countTextLines(newText);
  };
  if (raw) {
    if (typeof raw.old_string === "string" || typeof raw.new_string === "string") countPair(raw.old_string, raw.new_string);
    if (typeof raw.TargetContent === "string" || typeof raw.ReplacementContent === "string") countPair(raw.TargetContent, raw.ReplacementContent);
    if (typeof raw.Target === "string" || typeof raw.Replacement === "string") countPair(raw.Target, raw.Replacement);
    if (typeof raw.old_text === "string" || typeof raw.new_text === "string") countPair(raw.old_text, raw.new_text);
    if (typeof raw.oldText === "string" || typeof raw.newText === "string") countPair(raw.oldText, raw.newText);
    for (const arr of [raw.edits, raw.Edits, raw.ReplacementChunks]) {
      const list = Array.isArray(arr) ? arr : typeof arr === "string" ? (() => { try { const p = JSON.parse(arr); return Array.isArray(p) ? p : null; } catch { return null; } })() : null;
      if (!list) continue;
      for (const item of list) {
        const rec = parseRawObject(item);
        if (!rec) continue;
        countPair(rec.old_string ?? rec.TargetContent ?? rec.Target ?? rec.old_text ?? rec.oldText, rec.new_string ?? rec.ReplacementContent ?? rec.Replacement ?? rec.new_text ?? rec.newText);
      }
    }
    if (added === 0 && removed === 0) {
      const patchText = typeof raw.patch === "string" ? raw.patch : typeof raw.diff === "string" ? raw.diff : typeof raw.input === "string" && /^\*\*\* (?:Begin|Update|Add) /m.test(raw.input) ? raw.input : null;
      if (patchText) {
        const p = countUnifiedPatchLines(patchText);
        added += p.added;
        removed += p.removed;
      }
    }
    if (added === 0 && removed === 0) {
      const writeBody = raw.Content ?? raw.content ?? raw.CodeContent ?? raw.file_text;
      added += countTextLines(writeBody);
    }
  } else if (typeof step.input === "string" && /(?:^\*\*\* (?:Begin|Update|Add) |^@@ )/m.test(step.input)) {
    const p = countUnifiedPatchLines(step.input);
    added += p.added;
    removed += p.removed;
  }
  if (added > 0 || removed > 0) return { added, removed };
  const diff = extractInlineEditDiff(step);
  for (const line of diff) {
    if (line.kind === "add") added += 1;
    else if (line.kind === "del") removed += 1;
  }
  return { added, removed };
}

function extractPatchFilePath(input: unknown): string {
  const raw = parseRawObject(input);
  const text = typeof input === "string" ? input : typeof raw?.patch === "string" ? raw.patch : typeof raw?.diff === "string" ? raw.diff : typeof raw?.input === "string" ? raw.input : "";
  if (!text) return "";
  const m = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/m.exec(text) ?? /^\+\+\+\s+(?:b\/)?([^\s]+)$/m.exec(text);
  return m?.[1]?.trim() ?? "";
}

export function extractT3FileDiffPills(
  tools: readonly ToolStep[],
  maxPills = COMPACT_TRACE_MAX_T3_FILE_PILLS,
): T3FileDiffPill[] {
  const byPath = new Map<string, T3FileDiffPill>();
  for (const step of tools) {
    if (step.category !== "edit" && step.category !== "read") continue;
    const rawPath = toolInputFilePath(step.input) || (step.category === "edit" ? extractPatchFilePath(step.input) : "") || "";
    if (!rawPath) continue;
    const { added, removed } = step.category === "edit" ? countStepLineDiff(step) : { added: 0, removed: 0 };
    const existing = byPath.get(rawPath);
    if (existing) {
      existing.added += added;
      existing.removed += removed;
      if (step.category === "edit") existing.edited = true;
    } else {
      byPath.set(rawPath, {
        fileName: fileBasename(rawPath),
        fullPath: rawPath,
        added,
        removed,
        edited: step.category === "edit",
      });
    }
  }
  const all = [...byPath.values()];
  // Prefer edited files with diff stats first, then read files
  all.sort((a, b) => Number(b.edited) - Number(a.edited) || (b.added + b.removed) - (a.added + a.removed));
  return all.slice(0, Math.max(0, maxPills));
}

/**
 * Smart auto-follow scroll detector: returns true when viewport is near the bottom so new streamed
 * steps smoothly auto-follow without ever hijacking the user when they scroll up to inspect earlier steps.
 */
export function shouldAutoFollowTraceScroll(metrics: {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}): boolean {
  const remaining = metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight;
  return remaining <= COMPACT_TRACE_AUTO_FOLLOW_THRESHOLD_PX;
}

/**
 * Zero-background-CPU timer gate: elapsed timer only ticks while the trace is actively running
 * AND the tab/pane/window is actually visible and focused.
 */
export function shouldTickTraceElapsed(input: {
  groupActive: boolean;
  isVisible: boolean;
  documentHidden: boolean;
  windowFocused: boolean;
}): boolean {
  if (!input.groupActive) return false;
  if (!input.isVisible) return false;
  if (input.documentHidden) return false;
  if (!input.windowFocused) return false;
  return true;
}
