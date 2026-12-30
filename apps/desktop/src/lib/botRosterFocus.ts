import { BOT_ALLOWED_TOOLS, type ProjectBotOverviewEntry, type ProjectItemRecord } from "@herdr-pocket/protocol";
import { inspectDirectTopicAttention, summarizeBotDirectTopics } from "./botLifecycle";
import { describeAssistantBusyStatus } from "./assistantExecProgress";
import type { CompanionTeamSortableEntry } from "./assistantStageState";
import { isBotRoomStopped, type BotRoomMessage, type BotRoomRecord, type NeedsYouItem } from "./botRoomGuards";
import type { ExtendedProjectBotRecord } from "./projectBotClient";

type Focus = "needs" | "working" | "failed" | "stopped" | "unverified" | "message" | "idle";
export interface RosterMemberItem extends CompanionTeamSortableEntry {
  bot: ExtendedProjectBotRecord;
  focus: Focus;
  targetRoomId?: string;
  failedRooms: readonly string[];
}

// Only generated status labels and standalone tool identifiers are metadata.
// Don't rewrite an ordinary message that happens to mention a tool.
function preview(raw?: string): string {
  const label = raw?.trim() ?? "";
  if (!label || /^停了[。.!！…]*$/u.test(label)) return "";
  if (BOT_ALLOWED_TOOLS.some(tool => label === tool)) return "核对项目进度";
  return describeAssistantBusyStatus(label)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(`+|\*+|~+)/g, "")
    .replace(/(^|\s)#+\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

// The room list is not ordered by activity and can include more than one
// direct topic. A group or another member's receipt must never label this row.
function directActivity(id: string, rooms: readonly BotRoomRecord[]) {
  let latest: BotRoomMessage | undefined;

  let stopped = false;
  for (const room of rooms) {
    if (room.kind !== "direct" || room.directBotId !== id) continue;
    for (let i = (room.messages?.length ?? 0) - 1; i >= 0; i--) {
      const message = room.messages[i]!;
      if (message.roomId !== room.roomId || (message.botId && message.botId !== id)) continue;
      if (!latest || message.createdAt > latest.createdAt) {
        latest = message;
        stopped = isBotRoomStopped(room);
      }
      break;
    }
  }
  return { latest, stopped };
}

export function rosterMember(
  entry: ProjectBotOverviewEntry,
  items: readonly ProjectItemRecord[],
  needs: readonly NeedsYouItem[],
  rooms: readonly BotRoomRecord[],
): RosterMemberItem {
  const bot = entry.bot;
  const id = bot.projectId;
  const urgent = needs.filter(n => n.botId === id && n.urgency === "now");
  const needsCount = Math.max(entry.counts?.needs_you ?? 0, urgent.length);
  const workingCount = entry.counts?.working ?? 0;
  const summary = summarizeBotDirectTopics(id, rooms);
  const directBusy = summary.anyBusy;
  const failedRooms = summary.hasFailure ? rooms.filter(room =>
    room.kind === "direct" && room.directBotId === id && inspectDirectTopicAttention(room, id).hasFailure
  ).map(room => room.roomId) : [];
  const { latest, stopped } = directActivity(id, rooms);
  const member = {
    projectId: id, name: bot.name, bot, needsCount, workingCount, directBusy,
    failedRooms,
    latestUpdatedAt: Math.max(entry.latestUpdatedAt ?? 0, latest?.createdAt ?? 0, bot.updatedAt ?? 0, summary.latestUpdatedAt),
  };
  const line = (focus: Focus, taskLine: string, roomId?: string | null): RosterMemberItem =>
    ({ ...member, focus, taskLine, ...(roomId ? { targetRoomId: roomId } : {}) });
  // The cache can be partial or stale. Only use its title when the current
  // overview independently confirms an active item of that kind.
  const task = (status: ProjectItemRecord["status"]) => items.reduce<ProjectItemRecord | undefined>(
    (best, row) => row.projectId === id && row.status === status && (!best || row.updatedAt > best.updatedAt)
      ? row : best, undefined);
  if (needsCount) {
    const pending = entry.latestNeedsYouItem;
    const title = preview(pending?.projectId === id && pending.status === "needs_you" ? pending.title : "")
      || preview(urgent[0]?.title) || (entry.counts?.needs_you ? preview(task("needs_you")?.title) : "");
    return line("needs", title ? "待处理 · " + title : "有事项等你处理");
  }
  if (directBusy) return line("working", "正在回复", summary.busyRoomId);
  if (summary.failedRoomId) {
    const uncertain = summary.failureCode === "unverified" ||
      (latest?.roomId === summary.failedRoomId && latest.runStatus === "unverified");
    return uncertain ? line("unverified", "回复结果待确认", summary.failedRoomId)
      : line("failed", "上次回复失败", summary.failedRoomId);
  }
  // Never show a system message, failureReason or execution payload as prose.
  if (latest?.role === "system") {
    if (latest.runStatus === "stopped") return line("stopped", "上次回复已停止", latest?.roomId);
  }
  if (stopped) return line("stopped", "上次回复已停止", latest?.roomId);
  if (workingCount) {
    const title = preview(task("working")?.title);
    return line("working", title ? "进行中 · " + title : "正在处理任务");
  }
  if (latest && latest.role !== "system") {
    const message = preview(latest.text) || (latest.attachments?.length ? "发送了附件" : "");
    if (message) return line("message", latest.role === "user" ? "你：" + message : message);
  }
  return line("idle", "暂无动态");
}
