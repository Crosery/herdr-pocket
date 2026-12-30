import type {
  Agent,
  AssistantConfirm,
  AssistantItemAttachment,
  Device,
  Reminder,
  WorkspaceTask,
} from "@herdr-pocket/protocol";
import {
  classifyDemoNonActionableIntent,
  formatDemoIntentLocalDateKey,
  hasDemoCalendarAddIntent,
  hasDemoReminderIntent,
  parseDemoScheduleRequest,
  resolveDemoAgentDispatch,
} from "../../../../packages/protocol/src/demoAssistantIntent.ts";

export interface DemoAssistantTurnInput {
  text: string;
  attachments?: readonly AssistantItemAttachment[];
  agents: readonly Agent[];
  devices: readonly Device[];
  confirm: AssistantConfirm;
  nowMs: number;
  makeId: (prefix: string) => string;
}

export type DemoAssistantPlan =
  | {
      kind: "reply";
      replyText: string;
      steps: string[];
    }
  | {
      kind: "calendar_task";
      task: WorkspaceTask;
      replyText: string;
      steps: string[];
    }
  | {
      kind: "reminder";
      reminder: Reminder;
      replyText: string;
      steps: string[];
    }
  | {
      kind: "agent_send";
      target: Agent;
      targetName: string;
      deviceName?: string;
      messageText: string;
      askFirst: boolean;
      replyText: string;
      steps: string[];
    };

/** Formats local wall-clock calendar date (`YYYY-MM-DD`, never UTC `toISOString()`). */
export function formatDemoLocalDateKey(date: Date): string {
  return formatDemoIntentLocalDateKey(date);
}

export interface ParsedScheduleSpec {
  dateKey: string;
  dateLabel: string;
  scheduledTime?: string;
  dueAtMs: number;
  title: string;
}

export type ParseDemoScheduleResult =
  | { ok: true; spec: ParsedScheduleSpec }
  | { ok: false; invalidDate: string; reason?: "invalid_date" | "invalid_time" | "invalid_duration" | "empty_title" | "missing_time" };

/** Parses natural Chinese date/time/title for demo calendar and reminder creation without silent clamping. */
export function parseDemoScheduleText(text: string, nowMs: number): ParseDemoScheduleResult {
  const res = parseDemoScheduleRequest(text, nowMs);
  if (!res.ok) {
    return { ok: false, invalidDate: res.raw ?? "", reason: res.kind };
  }
  return {
    ok: true,
    spec: {
      dateKey: res.spec.dateKey,
      dateLabel: res.spec.dateLabel,
      ...(res.spec.scheduledTime ? { scheduledTime: res.spec.scheduledTime } : {}),
      dueAtMs: res.spec.dueAtMs,
      title: res.spec.title,
    },
  };
}

const QUERY_BLOCKED_RE = /(?:谁在等|等我|需要我|谁卡住|待确认|待处理|要我拍板)/;
const QUERY_DONE_RE = /(?:谁跑完|跑完了|完成了|结果怎么样|刚完成|哪些完成)/;
const QUERY_BUSY_RE = /(?:都在忙|在忙什么|大家.*忙|进展怎么样|现在.*状态|汇总一下)/;

function formatDemoWhenPhrase(dateLabel: string, scheduledTime?: string): { text: string; padBefore: string; padAfter: string } {
  const text = scheduledTime
    ? dateLabel.endsWith("）")
      ? `${dateLabel}${scheduledTime}`
      : `${dateLabel} ${scheduledTime}`
    : dateLabel;
  return {
    text,
    padBefore: /^[0-9A-Za-z]/.test(text) ? " " : "",
    padAfter: /[0-9A-Za-z]$/.test(text) ? " " : "",
  };
}

function deviceNameOf(devices: readonly Device[], deviceId: string): string {
  return devices.find((d) => d.id === deviceId)?.name ?? "电脑";
}

function formatScheduleRejectReply(
  kind: "invalid_date" | "invalid_time" | "invalid_duration" | "empty_title" | "missing_time",
  raw: string | undefined,
  surface: "日历" | "提醒",
): { replyText: string; step: string } {
  if (kind === "invalid_date") {
    const label = raw || "所填日期";
    return {
      replyText: `日期「${label}」不是有效的公历日期，未${surface === "日历" ? "写入演示日历" : "创建演示提醒"}。请确认正确的年月日后再告诉我。`,
      step: `校验日期失败：${label} 无效`,
    };
  }
  if (kind === "invalid_time") {
    const label = raw || "所填时间";
    return {
      replyText: `时间「${label}」超出有效时刻范围（00:00–23:59），未${surface === "日历" ? "写入演示日历" : "创建演示提醒"}。请修正时间后再试。`,
      step: `校验时间失败：${label} 无效`,
    };
  }
  if (kind === "invalid_duration") {
    const label = raw || "所填时长";
    return {
      replyText: `时长「${label}」无效，未${surface === "日历" ? "写入演示日历" : "创建演示提醒"}。请给出合理的相对时长后再试。`,
      step: `校验时长失败：${label} 无效`,
    };
  }
  if (kind === "missing_time") {
    return {
      replyText: "请告诉我具体什么时候提醒你（例如「15分钟后」「半小时后」或「明天上午9点」），当前未创建演示提醒。",
      step: "提醒缺少明确时间，等待补充",
    };
  }
  return {
    replyText:
      surface === "日历"
        ? "请告诉我具体要把哪件事加到日历（例如「帮我把明天上午 10 点的发版加到日历」），当前未写入。"
        : "请告诉我需要提醒什么具体事项，当前未创建演示提醒。",
    step: `${surface}内容为空，未执行写入`,
  };
}

/**
 * Deterministic, intent-accurate demo assistant planner backed by the shared protocol parser:
 * - Intercepts quotes/translation/polishing, how-to questions, and word-boundary negations/cancellations.
 * - Rejects invalid dates/times/durations/empty titles without silent clamping.
 * - Never blindly picks `blocked[0]` when target Agent is missing or ambiguous.
 * - Handles all 4 official built-in suggestions faithfully against live demo state.
 */
export function planDemoAssistantTurn(input: DemoAssistantTurnInput): DemoAssistantPlan {
  const { text, attachments, agents, devices, confirm, nowMs, makeId } = input;
  const trimmed = text.trim();
  const nonShell = agents.filter((a) => !a.isShell);
  const blocked = nonShell.filter((a) => a.status === "blocked");
  const working = nonShell.filter((a) => a.status === "working");
  const done = nonShell.filter((a) => a.status === "done");

  // 1. Image attachment honesty: never falsely claim local vision inspection in demo mode.
  if (attachments?.length) {
    const names = attachments.map((a) => a.name).join("、");
    return {
      kind: "reply",
      replyText: `收到你发来的 ${attachments.length} 张图片（${names}）。当前为本地演示模式，不会上传或识别真实图片画面；连接真实服务器后我就能结合图片内容帮你分析处理。`,
      steps: [`已接收 ${attachments.length} 张图片附件（演示模式未做视觉识别）`],
    };
  }

  // 2. Pre-intercept meta text transforms, negations/cancellations, and pure how-to questions.
  const nonAction = classifyDemoNonActionableIntent(trimmed);
  if (nonAction === "meta_text") {
    return {
      kind: "reply",
      replyText:
        "收到，这是针对引用文字的润色或翻译请求，演示模式不会把它当作写入日历、创建提醒或发送指令来执行。连接真实模型后可直接帮你完成翻译与润色。",
      steps: ["识别为文本润色/翻译请求，未执行任何写入或发送"],
    };
  }
  if (nonAction === "negation") {
    return {
      kind: "reply",
      replyText:
        "明白，已按你的要求暂不执行，不会替任何 Agent 发送同意、重启或删除指令，也不会写入日历或提醒。如需直接在会话里选择拒绝，点进对应 Agent 卡片操作即可。",
      steps: ["确认暂不执行操作"],
    };
  }
  if (nonAction === "question" && !QUERY_BLOCKED_RE.test(trimmed) && !QUERY_DONE_RE.test(trimmed) && !QUERY_BUSY_RE.test(trimmed)) {
    return {
      kind: "reply",
      replyText:
        "可以直接对我说具体日期、时间和事项，例如「帮我把明天上午 10 点的发版加到日历」或「15分钟后提醒我检查合同」，我就会写入演示日历或提醒；当前只是使用说明，尚未创建任何日程。",
      steps: ["回答使用方式说明，未执行写入"],
    };
  }

  // 3. Calendar scheduling intent (shared strict date/time/title parser, zero silent clamping).
  if (hasDemoCalendarAddIntent(trimmed)) {
    const parsed = parseDemoScheduleRequest(trimmed, nowMs);
    if (!parsed.ok) {
      const rej = formatScheduleRejectReply(parsed.kind, parsed.raw, "日历");
      return { kind: "reply", replyText: rej.replyText, steps: [rej.step] };
    }
    const { spec } = parsed;
    const task: WorkspaceTask = {
      id: makeId("task-demo-"),
      title: spec.title,
      dateKey: spec.dateKey,
      ...(spec.scheduledTime ? { scheduledTime: spec.scheduledTime } : {}),
      status: "todo",
      priority: spec.priority,
      executor: "human",
      source: "assistant",
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    const when = formatDemoWhenPhrase(spec.dateLabel, spec.scheduledTime);
    return {
      kind: "calendar_task",
      task,
      replyText: `好，已把${when.padBefore}${when.text}${when.padAfter}的「${spec.title}」加进演示日历了。`,
      steps: [`写入演示日历：${spec.title}`],
    };
  }

  // 4. Reminder creation intent (requires explicit time/duration, zero silent clamping).
  if (hasDemoReminderIntent(trimmed)) {
    const parsed = parseDemoScheduleRequest(trimmed, nowMs, { requireExplicitTime: true });
    if (!parsed.ok) {
      const rej = formatScheduleRejectReply(parsed.kind, parsed.raw, "提醒");
      return { kind: "reply", replyText: rej.replyText, steps: [rej.step] };
    }
    const { spec } = parsed;
    const reminder: Reminder = {
      id: makeId("r-demo-"),
      text: spec.title,
      createdAt: nowMs,
      dueAt: spec.dueAtMs,
    };
    const when = formatDemoWhenPhrase(spec.dateLabel, spec.scheduledTime);
    return {
      kind: "reminder",
      reminder,
      replyText: `好，已记下演示提醒「${spec.title}」，${when.text}${when.padAfter}提醒你。`,
      steps: [`新增提醒：${spec.title}`],
    };
  }

  // 5. Built-in suggestion #1: "谁在等我？"
  if (QUERY_BLOCKED_RE.test(trimmed)) {
    if (blocked.length === 0) {
      return {
        kind: "reply",
        replyText: "现在没有 Agent 在等你处理，所有待确认事项都已经处理完了。",
        steps: [`查看了 ${nonShell.length} 个 Agent 状态`],
      };
    }
    const lines = blocked.map((a) => {
      const dev = deviceNameOf(devices, a.deviceId);
      const note = a.errored ? "（接口报错待重试）" : "（等待你的选择）";
      return `- 「${a.title}」· ${dev}${note}`;
    });
    return {
      kind: "reply",
      replyText: `目前有 ${blocked.length} 个 Agent 在等你：\n${lines.join("\n")}\n\n你可以点进「Agents」页直接点选方案，或告诉我具体要怎么处理。`,
      steps: [`查看了 ${nonShell.length} 个 Agent，发现 ${blocked.length} 个待处理`],
    };
  }

  // 6. Built-in suggestion #3: "最近谁跑完了，结果怎么样？"
  if (QUERY_DONE_RE.test(trimmed)) {
    if (done.length === 0) {
      return {
        kind: "reply",
        replyText: `最近还没有已完成的 Agent 任务。当前有 ${working.length} 个进行中、${blocked.length} 个等你处理。`,
        steps: [`查看了 ${nonShell.length} 个 Agent 的完成记录`],
      };
    }
    const lines = done.map((a) => {
      const dev = deviceNameOf(devices, a.deviceId);
      const label = a.title ?? a.localId;
      const extra =
        label.includes("notes-cli")
          ? "测试全过（42/42），改动在独立分支待合并"
          : label.includes("Nginx")
            ? "续期脚本与定时任务已核对完成"
            : "已正常收口，无待处理异常";
      return `- 「${label}」· ${dev}：${extra}`;
    });
    return {
      kind: "reply",
      replyText: `最近有 ${done.length} 个任务跑完了：\n${lines.join("\n")}`,
      steps: [`汇总了 ${done.length} 个已完成任务的结果`],
    };
  }

  // 7. Built-in suggestion #2: "大家都在忙什么？"
  if (QUERY_BUSY_RE.test(trimmed)) {
    const workingLines = working.map((a) => `- 「${a.title}」· ${deviceNameOf(devices, a.deviceId)}`);
    const workingSummary = workingLines.length
      ? `正在推进的有 ${working.length} 个：\n${workingLines.join("\n")}`
      : "目前没有正在运行的 Agent。";
    const tail = `另外有 ${blocked.length} 个在等你确认，${done.length} 个已经跑完。`;
    return {
      kind: "reply",
      replyText: `${workingSummary}\n\n${tail}`,
      steps: [`查看了 ${nonShell.length} 个 Agent 的实时状态`],
    };
  }

  // 8. Strict explicit agent dispatch (ONLY when uniquely targeting an existing agent; clarify otherwise).
  const dispatch = resolveDemoAgentDispatch(trimmed, agents);
  if (dispatch.kind === "matched") {
    const askFirst = confirm === "always";
    const devName = devices.find((d) => d.id === dispatch.target.deviceId)?.name;
    return {
      kind: "agent_send",
      target: dispatch.target,
      targetName: dispatch.targetName,
      ...(devName ? { deviceName: devName } : {}),
      messageText: trimmed,
      askFirst,
      replyText: askFirst
        ? `已为你准备好发给「${dispatch.targetName}」的演示指令，点确认后再执行。`
        : `已在演示模式向「${dispatch.targetName}」模拟发送，不会触碰任何真实电脑。`,
      steps: askFirst ? [`准备发给「${dispatch.targetName}」的确认卡`] : [`模拟发送给「${dispatch.targetName}」`],
    };
  }
  if (dispatch.kind === "ambiguous" || dispatch.kind === "not_found") {
    return {
      kind: "reply",
      replyText: dispatch.replyText,
      steps: [dispatch.kind === "ambiguous" ? "目标指代不明，等待用户明确对象" : "未找到指定目标，未发送消息"],
    };
  }

  // 9. Honest general fallback: never hallucinates actions or pops unrelated notices.
  return {
    kind: "reply",
    replyText: `现在演示环境里有 ${working.length} 个在进行中、${blocked.length} 个在等你、${done.length} 个已跑完。你可以问我「谁在等我？」「大家都在忙什么？」「最近谁跑完了，结果怎么样？」，或者让我帮你把具体日程加到日历。`,
    steps: [`查看了 ${nonShell.length} 个演示 Agent 状态`],
  };
}
