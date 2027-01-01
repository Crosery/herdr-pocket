import { planningAfterActions } from "../../../../packages/protocol/src/public/conversation.ts";
import { type MobileTraceTimelineEntry, type MobileTraceTimelineSummary, formatMobileToolCompactPreview } from "./mobileCompanion.ts";
import { classifyMobileSemanticHeaderIcon, type MobileExecHeaderIconName } from "./mobileTapPerf.ts";

type Glyph = MobileExecHeaderIconName | "tab" | "lan" | "alert-circle-outline";
type Action = Pick<MobileTraceTimelineEntry, "iconName" | "title" | "status">;

// All pairs are on the assistant's plain conversation background, never inside a chat bubble.
const tones = {
  command: ["#294c9a", "#edf2ff", "#abc5ff", "#232f4b"],
  wait: ["#a94c0a", "#fff2e2", "#ffcb8c", "#422e1d"],
  assistant: ["#5742bd", "#f0edff", "#c8baff", "#332b53"],
  read: ["#475569", "#eff2f7", "#cbd5e1", "#303845"],
  web: ["#05648a", "#e9f6fc", "#85d9ff", "#1e3346"],
  attention: ["#b32c47", "#fff0f1", "#ffabbc", "#472731"],
  personal: ["#a13371", "#fcecf5", "#f9b4da", "#41293e"],
  info: ["#696577", "transparent", "#b8b4c5", "transparent"],
} as const;

function actionGlyph(step: Action): Glyph {
  if (step.status === "error") return "alert-circle-outline";
  if (step.iconName === "information-outline" || step.iconName === "timer-outline") return step.iconName;
  if (/标签页|选项卡/.test(step.title)) return "tab";
  if (/网络请求|检查网络|连接状态/.test(step.title)) return "lan";
  return classifyMobileSemanticHeaderIcon(step.title, step.iconName);
}

function toneFor(icon: Glyph): keyof typeof tones {
  switch (icon) {
    case "alert-circle-outline": case "close-circle-outline": return "attention";
    case "information-outline": return "info";
    case "console": case "keyboard-return": return "command";
    case "file-edit-outline": case "timer-outline": return "wait";
    case "calendar-check-outline": case "book-open-variant": case "message-text-outline": return "personal";
    case "folder-outline": case "file-document-outline": return "read";
    case "robot-outline": case "tab": case "wrench-outline": return "assistant";
    default: return "web";
  }
}

const actionAliases: Record<string, string> = {
  agent_message: "协作消息", exec_command: "运行命令", spawn_agent: "调度子任务",
  send_message: "发送消息", wait_agent: "等待子任务", wait: "等待页面就绪",
};

// A value in a wait request is a bound, not an elapsed measurement. Never
// stringify a caller-provided object, command payload or inter-agent message.
function waitSummary(detail: string): string {
  const maxInputSize = 4096;
  if (!detail || detail.length > maxInputSize) return "";
  try {
    const spec = JSON.parse(detail.replace(/^(?:参数|输入|args|input)\s*[:：]\s*/i, ""));
    const ms = spec?.yield_time_ms ?? spec?.timeout_ms;
    if (typeof ms === "number" && Number.isSafeInteger(ms) && ms > 0) {
      return ms < 1000 ? `最长等待 ${ms} 毫秒` : `最长等待 ${ms / 1000} 秒`;
    }
  } catch { /* No structured hint. */ }
  return "";
}

function actionTitle(entry: MobileTraceTimelineEntry): string {
  const name = entry.title.trim();
  return Object.hasOwn(actionAliases, name) ? actionAliases[name]! : name || "使用工具";
}

export function assistantTraceBadge(entry: MobileTraceTimelineEntry, dark: boolean) {
  const icon = actionGlyph(entry);
  const tone = tones[toneFor(icon)];
  const title = actionTitle(entry);
  const clean = formatMobileToolCompactPreview(entry.preview, title);
  const preview = clean || (icon === "timer-outline" ? waitSummary(entry.fullText) : "");
  return {
    icon, title, preview,
    foreground: tone[dark ? 2 : 0], background: tone[dark ? 3 : 1],
  };
}

export function activeTraceEntry(timeline: MobileTraceTimelineSummary, live: boolean) {
  if (live) for (let i = timeline.entries.length - 1; i >= 0; i--) {
    const entry = timeline.entries[i]!;
    if (entry.status === "running" && entry.iconName !== "information-outline") return entry;
  }
  return undefined;
}

export function assistantTraceHeading(timeline: MobileTraceTimelineSummary, live: boolean): string {
  const current = activeTraceEntry(timeline, live);
  if (current?.kind === "tool") {
    const title = actionTitle(current);
    return /^(?:正|在|等待)/.test(title) ? title : `正在${title}`;
  }
  let command = false;
  let other = false;
  let notes = false;
  let failed: MobileTraceTimelineEntry | undefined;
  for (const entry of timeline.entries) {
    if (entry.kind !== "tool") continue;
    if (entry.status === "error") failed = entry;
    else if (entry.iconName === "information-outline") notes = true;
    else if (entry.iconName === "console") command = true;
    else other = true;
  }
  if (live) return planningAfterActions(command, other);
  if (failed) return `${actionTitle(failed)}未成功`;
  if (command) return other ? "已执行命令并调用工具" : "已执行命令";
  if (other) return timeline.toolLabels.length === 1
    ? actionTitle(timeline.entries.find(e => e.kind === "tool" && e.iconName !== "information-outline")!)
    : "已调用工具";
  return notes ? "协作记录" : "思考过程";
}

/** Match the desktop reader's tolerance of about one line. */
export function shouldFollowTraceEnd(content: number, window: number, offset: number, dragging: boolean) {
  return !dragging && content - window - offset <= 24;
}
