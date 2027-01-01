import { SUBAGENT_STATUS, type SubSession, type WorkerStatus } from "@herdr-pocket/protocol";

// Transport adapters can encode an already-quoted scalar as a JSON string.
// Only unwrap string literals, never execute, interpret or change the payload.
export function displayScalar(value: unknown): string {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const decoded: unknown = JSON.parse(raw);
      if (typeof decoded === "string") return decoded.trim();
    } catch { /* a streaming value may not be closed yet */ }
  }
  return raw;
}

// A quoted assignment is not a task title. Use the worker handle from
// the assignment envelope only; a normal sentence is not an identity.
function assignedName(raw: string): string {
  return /^(?:you are|you're)\s+[\x60"']@?([\p{L}\p{N}._/-]+)[\x60"'](?:\s|[.,:;]|$)/iu.exec(raw.replace(/^["']+/, ""))?.[1] ?? "";
}

type WorkerIdentity = Pick<SubSession, "title" | "preview" | "swarmRosterName">;
function assignedWorker(sub: WorkerIdentity): string {
  const title = displayScalar(sub.title);
  const fromTitle = assignedName(title);
  const roster = displayScalar(sub.swarmRosterName);
  if (fromTitle || !title || title === roster || /^@?[\w.-]+$/.test(title)) {
    return roster || fromTitle || assignedName(displayScalar(sub.preview));
  }
  return "";
}

const operations = new Map([
  ["add", "创建"], ["spawn", "启动"], ["kill", "停止"], ["stop", "停止"],
  ["cancel", "取消"], ["remove", "移除"], ["list", "查看列表"], ["send", "发消息"],
]);

/** Plain list summaries never echo the raw task brief or a serialized tool envelope.
 * Full arguments still live in the disclosure's I/O view. */
export function argumentCaption(input: Record<string, unknown>): string {
  for (const key of ["command", "CommandLine", "cmd", "Command", "pattern", "Pattern", "query", "Query", "url", "Url", "uri", "description", "toolSummary", "Role"]) {
    const value = displayScalar(input[key]);
    if (value) return value;
  }
  const prompt = displayScalar(input.prompt ?? input.Prompt);
  const label = displayScalar(input.name) || displayScalar(input.agent_name) ||
    assignedName(displayScalar(input.brief)) || assignedName(prompt);
  const action = operations.get(displayScalar(input.action).toLowerCase());
  if (label) return action ? action + " · " + label : label;
  if (action) return action;
  if (prompt) return prompt;
  if (input.brief != null) return "任务说明";
  if (input.since != null && Object.keys(input).length === 1) return "查看增量";
  const message = displayScalar(input.text);
  if (message) {
    const to = /^@([\p{L}\p{N}._-]+)/u.exec(message)?.[1];
    return to ? "发给 " + to : "消息内容";
  }
  return "";
}

export function uniqueSubtasks(sessions: readonly SubSession[]) {
  const byKey = new Map<string, SubSession>();
  for (const sub of sessions) {
    const old = byKey.get(sub.key);
    if (!old || sub.updatedAt >= old.updatedAt) byKey.set(sub.key, sub);
  }
  return Array.from(byKey.values());
}

const order: readonly WorkerStatus[] = ["failed", "approval", "review", "waiting", "working", "idle", "done"];

export function statusText(status: WorkerStatus) {
  return status === "working" ? "运行中" : SUBAGENT_STATUS[status] ?? "状态未知";
}

export function subtaskSummary(sessions: readonly SubSession[]) {
  const counts = new Map<WorkerStatus, number>();
  for (const sub of sessions) counts.set(sub.status, (counts.get(sub.status) ?? 0) + 1);
  return order.filter(state => counts.has(state)).map(state => ({
    state, count: counts.get(state)!, label: statusText(state),
  }));
}

const ROLE_LABELS: Record<string, { label: string; tone: "lav" | "sky" | "mint" | "pink" | "warn" }> = {
  research: { label: "调研", tone: "lav" },
  researcher: { label: "调研", tone: "lav" },
  explore: { label: "探索", tone: "sky" },
  explorer: { label: "探索", tone: "sky" },
  review: { label: "审核", tone: "warn" },
  reviewer: { label: "审核", tone: "warn" },
  code: { label: "编码", tone: "mint" },
  coder: { label: "编码", tone: "mint" },
  worker: { label: "执行", tone: "mint" },
  task: { label: "任务", tone: "mint" },
  test: { label: "测试", tone: "sky" },
  tester: { label: "测试", tone: "sky" },
  qa: { label: "质检", tone: "warn" },
  pm: { label: "产品", tone: "lav" },
  advisor: { label: "顾问", tone: "sky" },
  "strict-leader": { label: "监督", tone: "warn" },
  plan: { label: "规划", tone: "lav" },
  planner: { label: "规划", tone: "lav" },
  "image-generator": { label: "生图", tone: "pink" },
  self: { label: "子会话", tone: "pink" },
  subagent: { label: "子会话", tone: "pink" },
  general: { label: "通用", tone: "lav" },
};

function cleanPreviewHeadline(raw?: string): string {
  if (!raw) return "";
  let text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) return "";
  // Strip system-injected message wrappers like `[Message] timestamp=... content=...` or `<SYSTEM_MESSAGE>`
  text = text
    .replace(/<\/?SYSTEM_MESSAGE>/gi, " ")
    .replace(/^\[Message\][^\n]*?\bcontent=/i, "")
    .replace(/^#+\s*/gm, "");
  const firstLine = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l && !/^timestamp=|^sender=|^priority=/i.test(l));
  if (!firstLine) return "";
  const cleaned = firstLine.replace(/\s+/g, " ").trim();
  return cleaned.length > 56 ? `${cleaned.slice(0, 55)}…` : cleaned;
}

export interface SubagentDisplayInfo {
  headline: string;
  roleLabel?: string;
  roleTone: "lav" | "sky" | "mint" | "pink" | "warn";
  secondary?: string;
}

/**
 * Separates generic subagent role slugs (`research`, `explore`, `self`, etc.) into a
 * semantic role badge while promoting the real task prompt / preview into the row headline.
 */
export function parseSubagentDisplay(
  s: Pick<SubSession, "key" | "title" | "preview" | "role" | "harness" | "swarmRosterName">,
): SubagentDisplayInfo {
  const rawTitle = displayScalar(s.title);
  const rawRole = s.role?.trim() ?? "";
  const titleSlug = rawTitle.toLowerCase();
  const roleSlug = rawRole.toLowerCase();

  const matchedRole = ROLE_LABELS[roleSlug] ?? ROLE_LABELS[titleSlug];
  const identity = assignedWorker(s);
  if (identity) return { headline: identity, roleLabel: matchedRole?.label, roleTone: matchedRole?.tone ?? "lav" };
  const isGenericTitle = !rawTitle || Boolean(ROLE_LABELS[titleSlug]) || /^[a-z0-9_-]{2,20}$/.test(rawTitle) && rawTitle === titleSlug;
  const previewLine = cleanPreviewHeadline(s.preview);

  if (isGenericTitle) {
    const headline = previewLine || rawTitle || s.key;
    const roleLabel = matchedRole?.label ?? (rawRole || (rawTitle && rawTitle !== headline ? rawTitle : undefined));
    return {
      headline,
      ...(roleLabel ? { roleLabel } : {}),
      roleTone: matchedRole?.tone ?? "lav",
      secondary: rawTitle && rawTitle !== headline && !matchedRole ? rawTitle : undefined,
    };
  }

  return {
    headline: rawTitle.length > 56 ? `${rawTitle.slice(0, 55)}…` : rawTitle,
    ...(matchedRole ? { roleLabel: matchedRole.label } : rawRole ? { roleLabel: rawRole } : {}),
    roleTone: matchedRole?.tone ?? "pink",
    secondary: previewLine && previewLine !== rawTitle ? previewLine : undefined,
  };
}

export function subLabel(s: Pick<SubSession, "key" | "title" | "preview" | "role" | "harness" | "swarmRosterName">): string {
  return parseSubagentDisplay(s).headline;
}
