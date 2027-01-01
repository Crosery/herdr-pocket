/**
 * Honest, state-grounded demo mode logic for Desktop (`apps/desktop/src/lib/mock.ts`):
 * 1. Structured intent replies for demo Assistant chat (zero broad substring regex traps,
 *    explicit negation/refusal priority, real taskBoardStore calendar read/write, truthful
 *    offline image-attachment disclosure, and live agent/file grounding).
 * 2. Deterministic `terminal.keys` / `terminal.send` settlement for blocked prompts, direct
 *    choice keys (`1`/`2`/`y`/`n`), refusals, `esc` cancel, and `ctrl+c` stop (never stuck in
 *    `working`, never reversing a rejection into approval).
 * 3. Explicitly labeled demo-only pairing preview payload (zero fake `pocket.example.com` URLs).
 */
import type {
  Agent,
  AssistantItem,
  AssistantItemAttachment,
  ConvEvent,
  DeviceKind,
  PairCode,
  TaskPriority,
} from "@herdr-pocket/protocol";
import { parseQuickTaskInput } from "./quickTaskCommand";
import {
  classifyDemoNonActionableIntent,
  hasDemoCalendarAddIntent,
  parseDemoScheduleRequest,
} from "../../../../packages/protocol/src/public/demo.ts";

export interface DemoTaskRecord {
  readonly id: string;
  readonly title: string;
  readonly dateKey: string;
  readonly scheduledTime?: string;
  readonly priority: TaskPriority;
  readonly status: string;
}

export interface DemoTaskBridge {
  listTasks: () => readonly DemoTaskRecord[];
  createTask: (
    title: string,
    opts?: { notes?: string; dateKey?: string; scheduledTime?: string; priority?: TaskPriority },
  ) => DemoTaskRecord;
  formatDateKey: (date?: Date) => string;
  addDaysToDateKey: (dateKey: string, deltaDays: number) => string;
}

export interface DemoReminderLike {
  readonly id: string;
  readonly text: string;
  readonly dueAt?: number;
}

export interface DemoFileLike {
  readonly dir: string;
  readonly name: string;
  readonly kind: "file" | "dir";
  readonly private?: boolean;
  readonly ignored?: boolean;
  readonly hidden?: boolean;
}

let boundTaskBridge: DemoTaskBridge | null = null;
let fallbackDemoTasks: DemoTaskRecord[] = [];
let fallbackTaskSeq = 0;

export function formatLocalIsoDateKey(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function addDaysToIsoDateKey(dateKey: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return dateKey;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return `${String(dt.getUTCFullYear()).padStart(4, "0")}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

export function bindDemoTaskBridge(bridge: DemoTaskBridge | null): void {
  boundTaskBridge = bridge;
  if (bridge && fallbackDemoTasks.length > 0) {
    const pending = fallbackDemoTasks.splice(0, fallbackDemoTasks.length);
    for (const item of pending) {
      bridge.createTask(item.title, {
        dateKey: item.dateKey,
        ...(item.scheduledTime ? { scheduledTime: item.scheduledTime } : {}),
        priority: item.priority,
      });
    }
  }
}

export function resetDemoFallbackTasksForTest(): void {
  fallbackDemoTasks = [];
  fallbackTaskSeq = 0;
}

function getEffectiveTaskBridge(override?: DemoTaskBridge): DemoTaskBridge {
  if (override) return override;
  if (boundTaskBridge) return boundTaskBridge;
  return {
    listTasks: () => fallbackDemoTasks,
    createTask: (title, opts) => {
      const record: DemoTaskRecord = {
        id: `demo-task-${++fallbackTaskSeq}`,
        title,
        dateKey: opts?.dateKey ?? formatLocalIsoDateKey(),
        ...(opts?.scheduledTime ? { scheduledTime: opts.scheduledTime } : {}),
        priority: opts?.priority ?? "p1",
        status: "todo",
      };
      fallbackDemoTasks = [record, ...fallbackDemoTasks];
      return record;
    },
    formatDateKey: formatLocalIsoDateKey,
    addDaysToDateKey: addDaysToIsoDateKey,
  };
}

const CALENDAR_QUERY_RE =
  /(?:看看待办|看下待办|看一眼待办|有哪些待办|有什么待办|有什么任务|有哪些任务|看看任务|看看日程|有什么日程|有哪些日程|待办清单|任务列表)/;
const FILES_QUERY_RE = /(?:整理.{0,8}文件|目录里有哪些文件|当前目录.{0,6}文件|列出.{0,6}文件|查看.{0,6}文件列表)/;
const PROGRESS_QUERY_RE = /(?:接着上次|继续上次|现在.*(?:进展|状态|在干嘛|怎么样)|查看(?:所有)?(?:电脑|会话|进展|状态)|巡检)/;

function resolveEffectiveDemoNowMs(nowTs: number, todayKey: string): number {
  const ref = new Date(nowTs);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayKey);
  if (!m || formatLocalIsoDateKey(ref) === todayKey) return nowTs;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), ref.getHours(), ref.getMinutes(), 0, 0).getTime();
}

export function buildDemoAssistantReply(opts: {
  text: string;
  nowTs: number;
  attachments?: readonly AssistantItemAttachment[];
  agents: readonly Agent[];
  reminders: readonly DemoReminderLike[];
  files: readonly DemoFileLike[];
  taskBridge?: DemoTaskBridge;
}): { reply: AssistantItem; busy: boolean } {
  const { text, nowTs, attachments, agents, reminders, files } = opts;
  const trimmed = text.trim();
  const bridge = getEffectiveTaskBridge(opts.taskBridge);
  const todayKey = bridge.formatDateKey();

  // Preserve protected stop-button test hook.
  if (trimmed.includes("实时巡检家里的电脑与当前浏览器页面")) {
    return {
      busy: true,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: "",
        thinking: "先查看在线电脑列表确认家里的 Mac 在线状态，接着读取当前活跃的浏览器标签页与终端会话进展…",
        thinkingStreaming: true,
        streaming: true,
        steps: ["查看在线电脑"],
        traceSteps: [
          { id: "demo_st_1", title: "查看在线电脑", kind: "read", status: "done", durationMs: 38 },
          { id: "demo_st_2", title: "操作浏览器（家里的 Mac）", kind: "browser", status: "running" },
        ],
      },
    };
  }

  // Honest offline image disclosure (never claims to have inspected pixels in demo mode).
  if (attachments && attachments.length > 0) {
    const names = attachments.map((a) => a.name).join("、");
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: `已收到你附上的 ${attachments.length} 张图片（${names}）。当前处于本地离线演示环境，尚未连接真实视觉模型，因此无法识别图片里的具体文字或画面内容；连接真实中转与视觉模型后即可直接看图分析。`,
        thinking: `收到 ${attachments.length} 张图片附件（${names}），当前为本地演示环境，不虚构识图结论。`,
        thinkingStreaming: false,
        streaming: false,
        steps: [`记录 ${attachments.length} 张演示图片附件`],
        traceSteps: [
          { id: `demo_img_${nowTs}`, title: `记录 ${attachments.length} 张演示图片附件`, kind: "read", status: "done", durationMs: 18 },
        ],
      },
    };
  }

  // 1. Non-actionable guard FIRST: word-boundary negation/cancel, meta-text quote transforms, and pure how-to questions.
  const nonAction = classifyDemoNonActionableIntent(trimmed);
  if (nonAction === "negation") {
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: "好的，按你说的先保留现状，不会执行发送、删除或写入日程。等你需要处理时再告诉我即可。",
        thinking: "识别到明确的否定、取消或预览意图，不触发任何写入或外部动作。",
        thinkingStreaming: false,
        streaming: false,
        steps: ["确认保留现状，未执行改动"],
        traceSteps: [
          { id: `demo_neg_${nowTs}`, title: "确认保留现状，未执行改动", kind: "read", status: "done", durationMs: 12 },
        ],
      },
    };
  }
  if (nonAction === "meta_text") {
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: "收到，这是对引用语句的润色或翻译请求，不会写入日历或触发外部动作。当前处于本地演示模式，连接真实模型后即可直接完成翻译与润色。",
        thinking: "识别为文本润色/翻译请求，未执行任何日程写入或动作。",
        thinkingStreaming: false,
        streaming: false,
        steps: ["识别为文本处理请求，未写入日程"],
        traceSteps: [
          { id: `demo_meta_${nowTs}`, title: "识别为文本处理请求，未写入日程", kind: "read", status: "done", durationMs: 11 },
        ],
      },
    };
  }
  if (nonAction === "question" && !CALENDAR_QUERY_RE.test(trimmed) && !FILES_QUERY_RE.test(trimmed) && !PROGRESS_QUERY_RE.test(trimmed)) {
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: "你可以直接说具体日期、时间和事项（例如「帮我把明天上午 10 点的发版加到日历」或使用 `/task`），我就会自动写入任务/日历视图；当前只作说明，尚未创建日程。",
        thinking: "识别为功能使用询问，仅回复操作说明而不写入日程。",
        thinkingStreaming: false,
        streaming: false,
        steps: ["回答日程功能用法，未执行写入"],
        traceSteps: [
          { id: `demo_how_${nowTs}`, title: "回答日程功能用法，未执行写入", kind: "read", status: "done", durationMs: 10 },
        ],
      },
    };
  }

  // 2. Explicit `/task` / `记明天任务：` or shared natural Chinese calendar add -> write real taskBoardStore record with structured scheduledTime.
  const quickCmd = parseQuickTaskInput(trimmed, { todayKey, addDays: bridge.addDaysToDateKey });
  if (quickCmd.kind === "invalid_date") {
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: quickCmd.message,
        thinking: `检测到无效日历日期 ${quickCmd.rawDate}，拒绝写入任务。`,
        thinkingStreaming: false,
        streaming: false,
        steps: ["校验日期失败，未写入任务"],
        traceSteps: [
          { id: `demo_cal_bad_${nowTs}`, title: "校验日期失败，未写入任务", kind: "read", status: "done", durationMs: 10 },
        ],
      },
    };
  }
  if (quickCmd.kind === "empty_title") {
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: quickCmd.message,
        thinking: "任务标题为空，提示补充内容。",
        thinkingStreaming: false,
        streaming: false,
      },
    };
  }

  let validatedCal: { title: string; dateKey: string; scheduledTime?: string; priority: TaskPriority } | null = null;
  if (quickCmd.kind === "task") {
    validatedCal = { title: quickCmd.title, dateKey: quickCmd.dateKey, priority: quickCmd.priority };
  } else if (hasDemoCalendarAddIntent(trimmed)) {
    const parsed = parseDemoScheduleRequest(trimmed, resolveEffectiveDemoNowMs(nowTs, todayKey));
    if (!parsed.ok) {
      const errText =
        parsed.kind === "invalid_date"
          ? `日期 ${parsed.raw ?? ""} 在日历中不存在，尚未写入日程，请修正日期后再试。`
          : parsed.kind === "invalid_time"
            ? `时间「${parsed.raw ?? ""}」超出有效时刻范围（00:00–23:59），尚未写入日程，请修正后再试。`
            : parsed.kind === "invalid_duration"
              ? `时长「${parsed.raw ?? ""}」无效，尚未写入日程，请修正后再试。`
              : "请告诉我具体要把哪件事加到日历（例如「帮我把明天上午 10 点的发版加到日历」），当前尚未写入。";
      return {
        busy: false,
        reply: {
          id: `a-${nowTs + 1}`,
          ts: nowTs + 1,
          role: "assistant",
          text: errText,
          thinking: `日程校验未通过（${parsed.kind}），未执行写入。`,
          thinkingStreaming: false,
          streaming: false,
          steps: ["校验日程参数失败，未写入日程"],
          traceSteps: [
            { id: `demo_cal_inv_${nowTs}`, title: "校验日程参数失败，未写入日程", kind: "read", status: "done", durationMs: 11 },
          ],
        },
      };
    }
    validatedCal = {
      title: parsed.spec.title,
      dateKey: parsed.spec.dateKey,
      ...(parsed.spec.scheduledTime ? { scheduledTime: parsed.spec.scheduledTime } : {}),
      priority: parsed.spec.priority,
    };
  }

  if (validatedCal) {
    const created = bridge.createTask(validatedCal.title, {
      dateKey: validatedCal.dateKey,
      ...(validatedCal.scheduledTime ? { scheduledTime: validatedCal.scheduledTime } : {}),
      priority: validatedCal.priority,
    });
    const whenDisplay = `${created.dateKey}${created.scheduledTime ? ` ${created.scheduledTime}` : ""}`;
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: `已经帮你记到日历了：**${created.title}**（日期：${whenDisplay}，优先级：${created.priority.toUpperCase()}）。切到任务/日历视图就能直接看到。`,
        thinking: `解析日程请求并写入本地演示任务板：${whenDisplay} · ${created.title}。`,
        thinkingStreaming: false,
        streaming: false,
        steps: [`写入日程 · ${whenDisplay}`],
        traceSteps: [
          { id: `demo_cal_add_${nowTs}`, title: `写入日程 · ${whenDisplay}`, kind: "write", status: "done", durationMs: 16 },
        ],
      },
    };
  }

  // 3. Built-in starter「看看待办」& calendar/task queries -> read REAL taskBoardStore + reminders.
  if (CALENDAR_QUERY_RE.test(trimmed)) {
    const wantsTomorrow = /明天|明日/.test(trimmed);
    const wantsDayAfter = /后天|后日/.test(trimmed);
    const wantsTodayOnly = /今天|今日/.test(trimmed) && !wantsTomorrow && !wantsDayAfter;
    const filterDate = wantsTomorrow
      ? bridge.addDaysToDateKey(todayKey, 1)
      : wantsDayAfter
        ? bridge.addDaysToDateKey(todayKey, 2)
        : wantsTodayOnly
          ? todayKey
          : null;
    const openTasks = bridge.listTasks().filter((t) => t.status !== "done");
    const matched = filterDate ? openTasks.filter((t) => t.dateKey === filterDate) : openTasks;
    const lines: string[] = [];
    if (matched.length > 0) {
      lines.push(
        `${filterDate ? `${filterDate} ` : ""}当前有 ${matched.length} 条待办任务：`,
        ...matched.slice(0, 8).map((t) => `- [${t.priority.toUpperCase()}] ${t.title}（${t.dateKey}${t.scheduledTime ? ` ${t.scheduledTime}` : ""}）`),
      );
    } else if (openTasks.length > 0 && filterDate) {
      lines.push(
        `${filterDate} 暂无待办任务，另外还有 ${openTasks.length} 条其他日期的待办：`,
        ...openTasks.slice(0, 5).map((t) => `- [${t.priority.toUpperCase()}] ${t.title}（${t.dateKey}${t.scheduledTime ? ` ${t.scheduledTime}` : ""}）`),
      );
    } else {
      lines.push(`${filterDate ? `${filterDate} ` : ""}当前任务板里还没有待办任务，你可以直接说“把明天上午 10 点的发版加到日历”或输入 \`/task\` 添加。`);
    }
    if (reminders.length > 0) {
      lines.push(`提醒事项：${reminders.map((r) => r.text).join("；")}`);
    }
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: lines.join("\n"),
        thinking: "读取当前任务板与提醒事项列表并按日期汇总。",
        thinkingStreaming: false,
        streaming: false,
        steps: ["读取当前待办与日程"],
        traceSteps: [
          { id: `demo_todo_${nowTs}`, title: "读取当前待办与日程", kind: "read", status: "done", durationMs: 14 },
        ],
      },
    };
  }

  // 4. Built-in starter「整理文件」-> read real visible DEMO_FILES (excluding private/ignored files).
  if (FILES_QUERY_RE.test(trimmed)) {
    const visible = files.filter((f) => !f.private && !f.ignored && !f.hidden);
    const dirs = visible.filter((f) => f.kind === "dir").map((f) => `${f.dir ? `${f.dir}/` : ""}${f.name}/`);
    const topFiles = visible.filter((f) => f.kind === "file").slice(0, 8).map((f) => `${f.dir ? `${f.dir}/` : ""}${f.name}`);
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: [
          `已查看演示工作区目录（共 ${visible.length} 个可见条目，已跳过隐藏与敏感文件）：`,
          dirs.length ? `- 目录：${dirs.join("、")}` : null,
          topFiles.length ? `- 文件：${topFiles.join("、")}` : null,
          "演示模式不会擅自移动或删除文件；如需按类型归类或重命名，请告诉我具体规则。",
        ]
          .filter(Boolean)
          .join("\n"),
        thinking: "列出演示工作区中的可见目录与文件，不执行未授权的文件改动。",
        thinkingStreaming: false,
        streaming: false,
        steps: ["查看演示目录文件结构"],
        traceSteps: [
          { id: `demo_files_${nowTs}`, title: "查看演示目录文件结构", kind: "read", status: "done", durationMs: 19 },
        ],
      },
    };
  }

  // 5. Built-in starter「接着上次」& progress summary -> read LIVE DEMO_AGENTS state truthfully.
  if (PROGRESS_QUERY_RE.test(trimmed)) {
    const nonShell = agents.filter((a) => !a.isShell);
    const blocked = nonShell.filter((a) => a.status === "blocked");
    const working = nonShell.filter((a) => a.status === "working");
    const done = nonShell.filter((a) => a.status === "done");
    const parts: string[] = [];
    if (blocked.length > 0) {
      parts.push(`需要你确认（${blocked.length}）：${blocked.map((a) => `「${a.title}」`).join("、")}`);
    }
    if (working.length > 0) {
      parts.push(`运行中（${working.length}）：${working.map((a) => `「${a.title}」`).join("、")}`);
    }
    if (done.length > 0) {
      parts.push(`已完成（${done.length}）：${done.map((a) => `「${a.title}」`).join("、")}`);
    }
    const summary = parts.length > 0
      ? `刚核对过当前演示会话的实时状态：\n${parts.map((p) => `- ${p}`).join("\n")}\n需要我展开看哪一个的详情？`
      : "当前演示环境里所有会话都处于空闲状态，没有待确认或运行中的任务。";
    return {
      busy: false,
      reply: {
        id: `a-${nowTs + 1}`,
        ts: nowTs + 1,
        role: "assistant",
        text: summary,
        thinking: "读取当前各演示会话的实时状态并汇总。",
        thinkingStreaming: false,
        streaming: false,
        steps: [`查看 ${nonShell.length} 个演示会话实时状态`],
        traceSteps: [
          { id: `demo_prog_${nowTs}`, title: `查看 ${nonShell.length} 个演示会话实时状态`, kind: "read", status: "done", durationMs: 22 },
        ],
      },
    };
  }

  // 6. General conversational fallback: honest demo response (no fake execution or unrelated agent claim).
  return {
    busy: false,
    reply: {
      id: `a-${nowTs + 1}`,
      ts: nowTs + 1,
      role: "assistant",
      text: `当前处于本地演示模式，已收到你的消息：“${trimmed}”。你可以体验“看看待办”、把日程加到日历（如“帮我把明天上午 10 点的发版加到日历”）、“整理文件”或“接着上次”查看实时演示会话状态；连接真实中转与模型后即可完整执行。`,
      thinking: "本地演示模式下如实响应普通对话，不伪造未执行的外部操作。",
      thinkingStreaming: false,
      streaming: false,
      steps: ["本地演示模式响应"],
      traceSteps: [
        { id: `demo_gen_${nowTs}`, title: "本地演示模式响应", kind: "read", status: "done", durationMs: 12 },
      ],
    },
  };
}

// Keep Chinese and ASCII word boundaries separate: `\b` never matches CJK characters (`\W`).
const SEND_REFUSAL_ZH_RE =
  /^(?:否|不要|不行|不用|不必|拒绝|取消|算了|先保留|保留现状|别|不(?:$|[\s，,。！？!?;；]|(?:了|执行|改|发|删|做|动|跑|继续|同意|允许)))/;
const SEND_REFUSAL_EN_RE = /^(?:no|nope|cancel|reject|deny|abort)\b/i;

// Match the decision, not a verb in its object ("校验并拒绝旧令牌").
// Both shortcut lookup and the final receipt must agree on the same choice.
function isRefusalChoice(label: string) {
  const action = label.trim().replace(/^(?:(?:这次|本次|请|我|还是)\s*)+/, "");
  return SEND_REFUSAL_ZH_RE.test(action) || SEND_REFUSAL_EN_RE.test(action) ||
    /^(?:暂不|先不|跳过|decline\b)/i.test(action);
}
const INTERRUPT_KEY_SET = new Set(["esc", "escape", "ctrl+c", "c-c"]);
const REJECT_KEY_SET = new Set(["n", "no", "reject", "deny", "cancel"]);

export interface DemoTerminalKeyOutcome {
  readonly nextAgent: Agent;
  readonly appendedEvents: readonly ConvEvent[];
  readonly terminalLines: readonly string[];
  readonly rawOutput: string;
}

/**
 * Resolves `terminal.keys` on a demo agent deterministically:
 * - `esc`/`ctrl+c` cancels a blocked prompt or stops a working agent cleanly into `idle`;
 * - Direct choice keys (`1`/`2`/`y`/`n`) and arrow+enter select the exact matching option;
 * - Rejections (`n`/refusal label) settle to `idle` and NEVER flip into approval or stuck `working`.
 */
export function applyDemoTerminalKeys(opts: {
  agent: Agent;
  keys: readonly string[];
  choiceReply?: (agent: Agent, key: string) => string | undefined;
  events: readonly ConvEvent[];
  nowTs: number;
}): DemoTerminalKeyOutcome | null {
  const { agent, keys, events, nowTs } = opts;
  const normalized = keys.map((k) => String(k).trim().toLowerCase()).filter(Boolean);
  if (normalized.length === 0) return null;

  const hasInterrupt = normalized.some((k) => INTERRUPT_KEY_SET.has(k));
  const prompt = agent.interaction;

  // 1) Explicit cancel/interrupt (`esc` / `ctrl+c`) on blocked or working agent -> settle cleanly to `idle`.
  if (hasInterrupt) {
    if (agent.status === "blocked") {
      const text = "已取消当前待确认操作（演示模式），未执行改动。";
      const ev: ConvEvent = {
        id: `cancel-${nowTs}`,
        session: agent.sessionKey ?? agent.key,
        ts: nowTs,
        kind: "assistant_message",
        text,
      };
      return {
        nextAgent: {
          ...agent,
          status: "idle",
          statusSince: nowTs,
          updatedAt: nowTs,
          statusNote: text,
          statusKind: undefined,
          interaction: undefined,
        },
        appendedEvents: [ev],
        terminalLines: [text],
        rawOutput: `\r\n${text}\r\n`,
      };
    }
    if (agent.status === "working") {
      const text = "已按请求停止当前演示任务。";
      const ev: ConvEvent = {
        id: `stop-${nowTs}`,
        session: agent.sessionKey ?? agent.key,
        ts: nowTs,
        kind: "assistant_message",
        text,
      };
      return {
        nextAgent: {
          ...agent,
          status: "idle",
          statusSince: nowTs,
          updatedAt: nowTs,
          statusNote: text,
          statusKind: undefined,
          queued: 0,
          queuedText: undefined,
          queuedItems: undefined,
          queuedSince: undefined,
        },
        appendedEvents: [ev],
        terminalLines: [text],
        rawOutput: `\r\n^C\r\n${text}\r\n`,
      };
    }
    return null;
  }

  // 2) Blocked interaction prompt with choices (question / permission / confirmation).
  if (agent.status === "blocked" && prompt?.choices?.length) {
    const choices = prompt.choices;
    let index = Math.max(0, choices.findIndex((c) => c.selected));
    let confirmed = false;
    let explicitlyRejectedWithoutOption = false;

    for (const k of normalized) {
      if (k === "up") {
        index = Math.max(0, index - 1);
        continue;
      }
      if (k === "down") {
        index = Math.min(choices.length - 1, index + 1);
        continue;
      }
      if (k === "enter" || k === "return") {
        confirmed = true;
        break;
      }
      const directIdx = choices.findIndex((c) => c.key.toLowerCase() === k);
      if (directIdx >= 0 && !REJECT_KEY_SET.has(k)) {
        index = directIdx;
        confirmed = true;
        continue;
      }
      if (REJECT_KEY_SET.has(k)) {
        const rejectIdx = directIdx >= 0 ? directIdx : choices.findIndex((c) =>
          REJECT_KEY_SET.has(c.key.toLowerCase()) || isRefusalChoice(c.label));
        if (rejectIdx >= 0) {
          index = rejectIdx;
          confirmed = true;
        } else {
          explicitlyRejectedWithoutOption = true;
          confirmed = true;
        }
        break;
      }
    }

    if (explicitlyRejectedWithoutOption) {
      const text = "演示已拒绝该操作，保留现状未改动。";
      const ev: ConvEvent = {
        id: `reject-${nowTs}`,
        session: agent.sessionKey ?? agent.key,
        ts: nowTs,
        kind: "assistant_message",
        text,
      };
      return {
        nextAgent: {
          ...agent,
          status: "idle",
          statusSince: nowTs,
          updatedAt: nowTs,
          statusNote: text,
          statusKind: undefined,
          interaction: undefined,
        },
        appendedEvents: [ev],
        terminalLines: [text],
        rawOutput: `\r\n${text}\r\n`,
      };
    }

    const updatedChoices = choices.map((c, i) => ({ ...c, selected: i === index }));
    if (!confirmed) {
      return {
        nextAgent: { ...agent, interaction: { ...prompt, choices: updatedChoices } },
        appendedEvents: [],
        terminalLines: [],
        rawOutput: "",
      };
    }

    const chosen = choices[index]!;
    const cleanLabel = chosen.label.replace(/\s*\(Recommended\)$/, "");
    const isRefusal = REJECT_KEY_SET.has(chosen.key.toLowerCase()) || isRefusalChoice(cleanLabel);
    const text = isRefusal
      ? `演示已选择保留现状 · ${cleanLabel}（未执行改动）`
      : opts.choiceReply?.(agent, chosen.key) ?? `演示已选择 · ${cleanLabel}`;
    const ask = events.at(-1);
    const session = ask?.session ?? agent.sessionKey ?? agent.key;
    const appendedEvents: ConvEvent[] =
      ask?.kind === "tool_call" && ask.name === "ask_question"
        ? [
            { id: `${ask.id}-result`, session, ts: nowTs, kind: "tool_result", name: ask.name, call_id: ask.call_id, output: text, is_error: false },
            { id: `${ask.id}-done`, session, ts: nowTs, kind: "assistant_message", text },
          ]
        : [{ id: `choice-${nowTs}`, session, ts: nowTs, kind: "assistant_message", text }];

    return {
      nextAgent: {
        ...agent,
        status: isRefusal ? "idle" : "done",
        statusSince: nowTs,
        updatedAt: nowTs,
        statusNote: text,
        statusKind: undefined,
        interaction: undefined,
      },
      appendedEvents,
      terminalLines: [text],
      rawOutput: `\r\n${text}\r\n`,
    };
  }

  return null;
}

export function resolveDemoTerminalSendReply(opts: {
  agent: Agent | undefined;
  text: string;
  modelSwitched?: string | null;
  nowTs: number;
}): { replyText: string; nextAgent?: Agent } {
  const { agent, text, modelSwitched, nowTs } = opts;
  if (modelSwitched) {
    return {
      replyText: `（演示模式已切换模型为 \`${modelSwitched}\`）`,
      ...(agent ? { nextAgent: { ...agent, model: modelSwitched, updatedAt: nowTs } } : {}),
    };
  }
  const trimmed = text.trim();
  if (agent?.status === "blocked") {
    const isRefusal = isRefusalChoice(trimmed);
    const replyText = isRefusal
      ? `（演示模式：已按要求保留现状，未执行改动：${trimmed}）`
      : `（演示模式已收到确认回复：${trimmed}）`;
    return {
      replyText,
      nextAgent: {
        ...agent,
        status: isRefusal ? "idle" : "done",
        statusSince: nowTs,
        updatedAt: nowTs,
        statusNote: replyText,
        statusKind: undefined,
        interaction: undefined,
      },
    };
  }
  if (agent?.status === "working") {
    const replyText = `（演示模式已收到追加消息并完成当前步骤：${trimmed}）`;
    return {
      replyText,
      nextAgent: {
        ...agent,
        status: "done",
        statusSince: nowTs,
        updatedAt: nowTs,
        statusNote: replyText,
        queued: 0,
        queuedText: undefined,
        queuedItems: undefined,
        queuedSince: undefined,
      },
    };
  }
  return {
    replyText: `（演示模式已收到：${trimmed}）`,
  };
}

/**
 * Returns an explicitly labeled non-pairable preview payload for demo mode so users never
 * mistake a fake `pocket.example.com` URL or real-looking code for a live relay invitation.
 */
export function buildDemoPairCode(kind?: DeviceKind, nowMs = Date.now()): PairCode {
  const roleLabel = kind === "host" ? "电脑" : "手机";
  const note = encodeURIComponent(`本地演示模式仅预览，连接真实中转服务器后可配对${roleLabel}`);
  return {
    code: "演示模拟（不可配对）",
    invitationId: `demo-preview-${kind ?? "viewer"}`,
    expiresAt: nowMs + 10 * 60_000,
    link: `demo://local/preview-only?kind=${kind ?? "viewer"}&note=${note}`,
  };
}
