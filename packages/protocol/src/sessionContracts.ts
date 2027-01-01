/**
 * Desktop herdr commands a computer accepts over rpc (`herdr.command`), with the
 * arguments each takes. `confirm`: it ends or starts programs, so the assistant
 * asks first; the others only change the layout and can be undone.
 * Ids come from `herdr.layout`. Nothing here takes a command line.
 */
export const HERDR_COMMANDS = {
  "space.rename": { confirm: false, args: ["id", "name"], about: "给空间改名；name 为空字符串时恢复成按文件夹自动命名" },
  "space.move": { confirm: false, args: ["id", "index"], about: "把空间移到第 index 位，1 是最前" },
  "space.select": { confirm: false, args: ["id"], about: "让桌面窗口显示这个空间" },
  "space.close": { confirm: true, args: ["id"], about: "关闭空间，并结束它里面的所有终端" },
  "tab.rename": { confirm: false, args: ["id", "name"], about: "给标签改名；name 为空字符串时恢复成序号" },
  "tab.move": { confirm: false, args: ["id", "index"], about: "把标签移到所在空间的第 index 位，1 是最前" },
  "tab.select": { confirm: false, args: ["id"], about: "让桌面窗口显示这个标签" },
  "tab.settle": { confirm: false, args: ["id"], about: "把标签收起来：不在列表里显示，但继续运行；里面的 agent 需要人时会自己回来" },
  "tab.unsettle": { confirm: false, args: ["id"], about: "把收起的标签放回列表" },
  "tab.close": { confirm: true, args: ["id"], about: "关闭标签，并结束它里面的终端" },
  "pane.split": { confirm: true, args: ["pane", "direction", "launcher"], about: "把一个窗格向 right 或 down 分开，新窗格里开一个程序（launcher 是 list_launchers 里的 id，不填是普通终端）" },
  "pane.close": { confirm: true, args: ["pane"], about: "关闭窗格，并结束它的终端" },
  "pane.zoom": { confirm: false, args: ["pane"], about: "只显示这个窗格，或恢复显示全部" },
  "pane.focus": { confirm: false, args: ["pane", "terminal"], about: "把焦点放到某个窗格，或显示某个终端的窗格" },
  "terminal.pin": { confirm: false, args: ["terminal", "pinned"], about: "把 agent 置顶（pinned=true）或取消置顶（false）" },
  "terminal.keep": { confirm: false, args: ["terminal", "place"], about: "给没有窗格的后台终端（比如子 agent）一个窗格：place 是 tab、right 或 down" },
  "terminal.park": { confirm: false, args: ["terminal"], about: "收走终端的窗格，它在后台继续运行" },
  "agent.focus": { confirm: false, args: ["terminal"], about: "在桌面窗口显示这个 agent" },
} as const satisfies Record<string, { confirm: boolean; args: readonly string[]; about: string }>;

export type HerdrCommand = keyof typeof HERDR_COMMANDS;

/** A subagent conversation spawned by an agent's session. */
export const SUBAGENT_STATUS = {
  working: "工作中", idle: "空闲", waiting: "等待中", approval: "待审批", review: "待审核", failed: "失败", done: "已完成",
} as const;
export type WorkerStatus = keyof typeof SUBAGENT_STATUS;

export function subagentState(raw: string): WorkerStatus {
  if (raw === "work") return "working";
  if (raw === "completed") return "done";
  if (raw === "blocked") return "waiting";
  return Object.hasOwn(SUBAGENT_STATUS, raw) ? raw as WorkerStatus : "idle";
}

export function prioritizeWorkers<T extends {status: WorkerStatus}>(rows: readonly T[]): T[] {
  const priority = {approval:0, review:0, failed:0, waiting:0, working:1, done:2, idle:2};
  return [...rows].sort((a,b) => priority[a.status] - priority[b.status]);
}

export type SubSessionKind = "swarm_worker" | "subagent";

export interface SubSession {
  key: string;
  /** Session key of the direct parent (an agent's session or another subagent). */
  parent: string;
  /** tool_call id in the parent that spawned it, links the tool card to this child. */
  parentCall?: string;
  harness: string;
  title?: string;
  /** First prompt it was given: what it was asked to do. */
  preview?: string;
  model?: string;
  status: WorkerStatus;
  statusSince?: number;
  startedAt?: number;
  updatedAt: number;
  costUsd?: number;
  /** Execution steps recorded for this subagent session. */
  steps?: number;
  /** Optional role/category extracted from parent tool call or harness metadata. */
  role?: string;
  /** Authoritative classification (`swarm_worker` vs regular `subagent`) when known by hostd. */
  kind?: SubSessionKind;
  /** Authoritative Swarm roster handle when `kind === "swarm_worker"`. */
  swarmRosterName?: string;
  /** Its own subagents. */
  children: number;
}

export interface RewindTurnSummary {
  eventId: string;
  session?: string;
  text: string;
  ts: number;
  /** 1-based chronological turn index among rewindable user messages. */
  turnIndex: number;
}
