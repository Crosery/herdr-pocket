import { promptStatus } from "../lib/agentPromptEvidence";
import type { Agent, Device } from "@herdr-pocket/protocol";

/** Agent groups of the sidebar list, Herdr's "Working 5 / Idle 43" in our words. */
export type ListGroup = "blocked" | "working" | "done" | "idle" | "offline";

export const LIST_GROUPS: Array<{ key: ListGroup; title: string }> = [
  { key: "blocked", title: "需要你" },
  { key: "working", title: "运行中" },
  { key: "done", title: "已完成" },
  { key: "idle", title: "空闲" },
  { key: "offline", title: "离线" },
];

export const GROUP_RANK: Record<ListGroup, number> = { blocked: 0, working: 1, done: 2, idle: 3, offline: 4 };

export type AgentErrorKind = "quota" | "rate_limit" | "credits" | "network" | "auth" | "provider" | "error";

export interface AgentErrorMeta {
  errored: boolean;
  errorKind: AgentErrorKind | null;
  statusNote: string;
  subagentsFailed: number;
  warningNote: string;
}

const VALID_ERROR_KINDS = new Set<AgentErrorKind>([
  "quota",
  "rate_limit",
  "credits",
  "network",
  "auth",
  "provider",
  "error",
]);

/** Protocol-aligned fine-grained error kind classifier (safe before or after protocol upgrade). */
export function classifyDesktopErrorKind(text?: string | null, explicitKind?: string | null): AgentErrorKind {
  const exp = typeof explicitKind === "string" ? explicitKind.trim().toLowerCase() : "";
  // Honor specific explicit kinds immediately; when explicitKind is generic "error", still inspect `text` to refine.
  if (exp && exp !== "error" && VALID_ERROR_KINDS.has(exp as AgentErrorKind)) return exp as AgentErrorKind;
  const s = typeof text === "string" ? text.trim() : "";
  if (!s) return "error";
  if (/network\s+issue|tls\s+handshake|econn(?:reset|refused|aborted)|etimedout|fetch\s+failed|connection\s+(?:reset|refused|closed|lost)|err_network|socket\s+hang\s+up|网络(?:异常|连接|超时|错误)/i.test(s)) {
    return "network";
  }
  if (/\b(?:401|403)\b|unauthorized|forbidden|auth(?:entication)?\s*fail|invalid\s*api\s*key|login\s*expired|token\s*expired|鉴权|未授权|登录失效/i.test(s)) {
    return "auth";
  }
  if (/\b(?:500|502|503|504|529)\b|overloaded|model\s*unavailable|service\s*unavailable|bad\s*gateway|internal\s*server\s*error|模型.*不可用|服务异常/i.test(s)) {
    return "provider";
  }
  if (/credits?|insufficient\s*balance|billing|余额不足/i.test(s)) {
    return "credits";
  }
  if (/\b429\b|rate\s*limit|too\s*many\s*requests|限流/i.test(s)) {
    return "rate_limit";
  }
  if (/quota|limit\s*reached|exhausted|额度/i.test(s)) {
    return "quota";
  }
  return "error";
}

export function describeAgentErrorTitle(kind: AgentErrorKind | null): string {
  switch (kind) {
    case "quota":
      return "额度已耗尽";
    case "credits":
      return "余额不足，已暂停";
    case "rate_limit":
      return "触发限流，已暂停运行";
    case "network":
      return "网络异常已暂停";
    case "auth":
      return "登录/鉴权失效";
    case "provider":
      return "模型服务异常";
    default:
      return "运行出错已暂停";
  }
}

/** Type-safe reader for Agent error & Swarm-failure fields (`errored`, `statusNote`, `errorKind`, `subagentsFailed`, `warningNote`). */
export function readAgentErrorMeta(agent: Agent | null | undefined): AgentErrorMeta {
  if (!agent) {
    return { errored: false, errorKind: null, statusNote: "", subagentsFailed: 0, warningNote: "" };
  }
  const ext = agent as Agent & {
    subagentsFailed?: number;
    warningNote?: string;
    errorKind?: AgentErrorKind;
  };
  const errored = Boolean(agent.errored);
  const statusNote = typeof agent.statusNote === "string" ? agent.statusNote.trim() : "";
  const warningNote = typeof ext.warningNote === "string" ? ext.warningNote.trim() : "";
  const subagentsFailed =
    typeof ext.subagentsFailed === "number" && Number.isFinite(ext.subagentsFailed) && ext.subagentsFailed > 0
      ? Math.floor(ext.subagentsFailed)
      : 0;
  const errorKind = errored ? classifyDesktopErrorKind(statusNote, ext.errorKind) : null;
  return { errored, errorKind, statusNote, subagentsFailed, warningNote };
}

export function hasWorkingSubagents(a: Pick<Agent, "subagentsWorking">): boolean {
  return (a.subagentsWorking ?? 0) > 0;
}

export function isOnlySubagentsWorking(a: Pick<Agent, "status" | "subagentsWorking" | "errored">): boolean {
  return !a.errored && a.status !== "working" && promptStatus(a) !== "blocked" && hasWorkingSubagents(a);
}

export function listGroup(a: Agent, devices: Record<string, Device>): ListGroup {
  if (!devices[a.deviceId]?.online) return "offline";
  // An errored agent ALWAYS ranks in top-priority attention ("blocked"/出错) and is never dragged back to blue "working".
  if (a.errored) return "blocked";
  const status = promptStatus(a);
  if (status === "blocked") return "blocked";
  if (status === "working" || hasWorkingSubagents(a)) return "working";
  return status === "done" ? "done" : "idle";
}

export const lastChange = (a: Agent): number => a.statusSince ?? a.updatedAt;

/** Compact age for list rows: 刚刚, 4分钟, 3小时, 2天. */
export function shortAgo(ts: number, now = Date.now()): string {
  const min = Math.floor(Math.max(0, now - ts) / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min}分钟`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}小时`;
  return `${Math.floor(hr / 24)}天`;
}

/** A path with the home folder written as ~ (macOS, Linux and Windows homes). */
export function homeFolder(path: string | undefined): string {
  if (!path) return "";
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~").replace(/^[A-Za-z]:\\Users\\[^\\]+(?=\\|$)/, "~");
}

/** A stable colour slot (0-4) for a space's letter tile; same hash as the agents page. */
export function toneIndex(name: string): number {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return h % 5;
}

export {
  canUseChatUi, shouldAutoSwitchShellToChat, STARTUP_AUTO_CHAT_SETTLE_MS,
  isAgentReadyForAutoChatSwitch, shouldDeferChatToTermForStartupGate,
} from "../lib/chatEligibility";

/** First letter of a space name for its tile. */
export function tileLetter(name: string): string {
  return ([...name][0] ?? "?").toUpperCase();
}
