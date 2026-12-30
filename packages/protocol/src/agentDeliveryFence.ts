/**
 * Single-source-of-truth delivery target & queue ACK verification helpers shared
 * across hostd, desktop, and mobile clients.
 *
 * Prevents cross-host attachment substitution, cross-host queueId ACK collisions,
 * and stale queued/retry/stop commands from landing on an exited shell or a
 * rotated session/PID after disconnect-reconnect or A->B switching.
 */

const SHELL_HARNESS_SET = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "csh",
  "tcsh",
  "ash",
  "pwsh",
  "powershell",
  "cmd",
  "shell",
]);

function normalizeHarnessTag(harness?: string): string {
  return (harness ?? "").trim().toLowerCase();
}

export function isShellHarnessTag(harness?: string): boolean {
  const norm = normalizeHarnessTag(harness);
  return Boolean(norm && SHELL_HARNESS_SET.has(norm));
}

/** Snapshot of the target Agent instance captured when a prompt/send/stop is created. */
export interface AgentDeliveryTargetFence {
  deviceId?: string;
  sessionKey?: string;
  programPid?: number;
  harness?: string;
  /** True when composed for an AI Agent (must never execute inside an exited/raw shell). */
  requireAgent?: boolean;
}

/** Current live observation of an Agent instance evaluated right before delivery/retry/stop. */
export interface AgentDeliveryTargetLive {
  deviceId?: string;
  sessionKey?: string;
  programPid?: number;
  harness?: string;
  isShell?: boolean;
  exitedToShell?: boolean;
  online?: boolean;
}

export type AgentDeliveryMismatchCode =
  | "missing"
  | "offline"
  | "identity_pending"
  | "device_mismatch"
  | "exited_to_shell"
  | "session_changed"
  | "pid_changed"
  | "harness_changed";

/** Explicit pause reason attached to legacy/unverified persisted queued prompts that lack original session/PID identity. */
export const LEGACY_UNVERIFIED_QUEUE_PAUSE_REASON =
  "旧版本或重启前的排队消息缺少可验证的原会话标识，已暂停自动续发并保留原稿，请核对当前会话后手动发送或编辑";

export function hasVerifiableDeliveryIdentity(target: AgentDeliveryTargetFence | undefined): boolean {
  if (!target) return false;
  return Boolean(
    (typeof target.sessionKey === "string" && target.sessionKey.trim()) ||
      (typeof target.programPid === "number" && Number.isFinite(target.programPid) && target.programPid > 0),
  );
}

export type AgentDeliveryTargetCheck =
  | { ok: true }
  | { ok: false; code: AgentDeliveryMismatchCode; reason: string };

/** Captures the binding identity of an Agent at compose / enqueue / send / stop time. */
export function captureAgentDeliveryTarget(
  agent: {
    deviceId?: string;
    sessionKey?: string;
    programPid?: number;
    harness?: string;
    isShell?: boolean;
    exitedToShell?: boolean;
  },
  opts?: { requireAgent?: boolean },
): AgentDeliveryTargetFence {
  const inferredRequireAgent =
    opts?.requireAgent !== undefined
      ? opts.requireAgent
      : Boolean(!agent.isShell && !agent.exitedToShell && !isShellHarnessTag(agent.harness));
  const sessionKey = typeof agent.sessionKey === "string" && agent.sessionKey.trim() ? agent.sessionKey.trim() : undefined;
  const programPid =
    typeof agent.programPid === "number" && Number.isFinite(agent.programPid) && agent.programPid > 0
      ? Math.trunc(agent.programPid)
      : undefined;
  const harness = typeof agent.harness === "string" && agent.harness.trim() ? agent.harness.trim() : undefined;
  const deviceId = typeof agent.deviceId === "string" && agent.deviceId.trim() ? agent.deviceId.trim() : undefined;
  return {
    ...(deviceId ? { deviceId } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    ...(programPid !== undefined ? { programPid } : {}),
    ...(harness ? { harness } : {}),
    ...(inferredRequireAgent ? { requireAgent: true } : {}),
  };
}

/**
 * Verifies that `live` is still the same Agent instance targeted by `expected`.
 * Used before draining queued prompts, retrying failed sends, resuming after interrupt,
 * and executing `terminal.send` / `terminal.interrupt` on hostd.
 */
export function checkAgentDeliveryTarget(
  expected: AgentDeliveryTargetFence | undefined,
  live: AgentDeliveryTargetLive | null | undefined,
  opts?: { requireOnline?: boolean; allowSessionBindFromUnbound?: boolean },
): AgentDeliveryTargetCheck {
  if (!live) {
    return { ok: false, code: "missing", reason: "目标会话已不存在，已暂停投递并保留原内容" };
  }
  if (opts?.requireOnline !== false && live.online === false) {
    return { ok: false, code: "offline", reason: "目标电脑已离线，已暂停投递并保留原内容" };
  }
  if (!expected) return { ok: true };

  if (expected.deviceId && live.deviceId && expected.deviceId !== live.deviceId) {
    return { ok: false, code: "device_mismatch", reason: "目标设备已变化，已阻止跨机投递并保留原内容" };
  }
  if (expected.requireAgent && (live.isShell || live.exitedToShell)) {
    return {
      ok: false,
      code: "exited_to_shell",
      reason: "原 Agent 已退出回终端命令行，已暂停投递避免误发到 Shell 并保留原内容",
    };
  }
  const expSess = expected.sessionKey?.trim();
  const liveSess = live.sessionKey?.trim();
  if (expSess && liveSess && expSess !== liveSess) {
    return { ok: false, code: "session_changed", reason: "原会话已切换为新会话，已暂停投递并保留原内容" };
  }
  const expPid = typeof expected.programPid === "number" && expected.programPid > 0 ? Math.trunc(expected.programPid) : undefined;
  const livePid = typeof live.programPid === "number" && live.programPid > 0 ? Math.trunc(live.programPid) : undefined;
  if (expPid !== undefined && livePid !== undefined && expPid !== livePid) {
    return { ok: false, code: "pid_changed", reason: "原会话进程已重启或更换，已暂停投递并保留原内容" };
  }
  if (expSess && !liveSess) {
    if (live.isShell || live.exitedToShell) {
      return {
        ok: false,
        code: "exited_to_shell",
        reason: "原会话已结束并退回命令行，已暂停投递并保留原内容",
      };
    }
    if (!opts?.allowSessionBindFromUnbound) {
      return {
        ok: false,
        code: "identity_pending",
        reason: "原会话身份正在重新同步，已暂缓投递并保留原内容",
      };
    }
  }
  if (!expSess && expPid !== undefined && livePid === undefined && !opts?.allowSessionBindFromUnbound) {
    return {
      ok: false,
      code: "identity_pending",
      reason: "原会话进程身份正在重新同步，已暂缓投递并保留原内容",
    };
  }
  const expHarness = normalizeHarnessTag(expected.harness);
  const liveHarness = normalizeHarnessTag(live.harness);
  if (expHarness && liveHarness && expHarness !== liveHarness) {
    return { ok: false, code: "harness_changed", reason: "原终端程序已变更，已暂停投递并保留原内容" };
  }
  return { ok: true };
}

/** Extracts the host deviceId prefix from a canonical `<deviceId>/<localId>` agentKey. */
export function extractHostIdFromAgentKey(agentKey?: string | null): string | null {
  const raw = (agentKey ?? "").trim();
  if (!raw) return null;
  const slash = raw.indexOf("/");
  if (slash <= 0) return null;
  return raw.slice(0, slash);
}

/** Returns true only when a workspace drag item originates from the same host as the drop target. */
export function isSameHostWorkspaceTarget(sourceHostId: string | undefined, targetHostId: string | undefined): boolean {
  const src = (sourceHostId ?? "").trim();
  const dst = (targetHostId ?? "").trim();
  return Boolean(src && dst && src === dst);
}

/**
 * Generates a host-scoped globally unique queueId so two independent computers
 * sharing the same clock millisecond and `queueSeq` never collide.
 */
export function buildHostScopedQueueId(
  deviceId: string,
  seq: number,
  nowMs: number = Date.now(),
  nonce?: string,
): string {
  const hostTag = deviceId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "host";
  const ts = Math.max(0, Math.trunc(nowMs)).toString(36);
  const seqStr = Math.max(0, Math.trunc(seq)).toString(36);
  const suffix = nonce ? nonce.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8) : "";
  return suffix ? `q:${hostTag}:${ts}:${seqStr}:${suffix}` : `q:${hostTag}:${ts}:${seqStr}`;
}

/** Scoped map key for buffering early queue stream events without cross-host/cross-agent bleed. */
export function buildQueueAckKey(agentKey: string, queueId: string, deviceId?: string): string {
  const dev = (deviceId ?? extractHostIdFromAgentKey(agentKey) ?? "").trim();
  return `${dev}\0${agentKey}\0${queueId}`;
}

export interface QueueAckExpected {
  queueId: string;
  deviceId?: string;
  agentKey?: string;
  sessionKey?: string;
}

export interface QueueAckEventMeta {
  queueId?: string;
  deviceId?: string;
  agentKey?: string;
  sessionKey?: string;
}

/**
 * Validates that a queue stream ACK belongs to the exact (deviceId, agentKey, sessionKey, queueId)
 * of the pending send. Legacy hosts that omit `deviceId`/`sessionKey` remain compatible while
 * explicit mismatches are strictly rejected.
 */
export function matchesQueueEventAck(expected: QueueAckExpected, ev: QueueAckEventMeta): boolean {
  if (!ev.queueId || ev.queueId !== expected.queueId) return false;
  const expDev = (expected.deviceId ?? extractHostIdFromAgentKey(expected.agentKey) ?? "").trim();
  const evDev = (ev.deviceId ?? extractHostIdFromAgentKey(ev.agentKey) ?? "").trim();
  if (expDev && evDev && expDev !== evDev) return false;
  if (expected.agentKey && ev.agentKey && expected.agentKey !== ev.agentKey) return false;
  const expSess = expected.sessionKey?.trim();
  const evSess = ev.sessionKey?.trim();
  if (expSess && evSess && expSess !== evSess) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Authoritative User Message Copy & Code-Fence-Safe Attachment Helpers (Q23)
// ---------------------------------------------------------------------------

const OS_ABSOLUTE_ROOT_PATH_RE =
  /^\/(?:Users|home|tmp|var|private|Volumes|opt|etc|mnt|srv|root|workspace|Applications|Library|System|usr|bin|sbin|lib|data)(?:\/|$)/;
const INLINE_IMAGE_TAG_AT_START_RE = /^\[Image #\d+(?:,\s*\d+\s*[x×]\s*\d+)?\]/i;
const TRAILING_IMAGE_BLOCKS_RE = /(?:\s*\[image\])+$/i;
const TAG_ONLY_LINE_RE = /^(?:(?:\[Image #\d+(?:,\s*\d+\s*[x×]\s*\d+)?\]\s*)+|(?:\[image\]\s*)+)$/i;

/** True when an absolute Unix path begins with a standard OS filesystem root rather than a web/API route like `/api/...`. */
export function isOsAbsoluteRootPath(p: string): boolean {
  return OS_ABSOLUTE_ROOT_PATH_RE.test(p);
}

/** Returns a per-line boolean mask indicating lines belonging to CommonMark fenced code blocks (` ``` ` / `~~~`). */
export function computeFencedLineMask(lines: readonly string[]): boolean[] {
  const mask = new Array<boolean>(lines.length).fill(false);
  let fenceChar = "";
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!fenceChar) {
      const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        const seq = open[1]!;
        if (seq[0] === "`" && line.slice(open[0].length).includes("`")) continue;
        fenceChar = seq[0]!;
        fenceLen = seq.length;
        mask[i] = true;
      }
    } else {
      mask[i] = true;
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  return mask;
}

/**
 * Strips `[Image #n]` / `[Image #n, WxH]` markers from a single non-fenced line while strictly
 * skipping inline backtick code spans, Markdown links (`[Image #1](url)` / `[Image #1][ref]`),
 * and preserving the line's leading indentation.
 */
export function stripNonCodeInlineImageTags(
  line: string,
  allowedLowerTags?: ReadonlySet<string>,
): { text: string; tags: string[] } {
  if (!line.includes("[")) return { text: line, tags: [] };
  const tags: string[] = [];
  let out = "";
  let i = 0;
  let codeTicks = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === "`") {
      let end = i;
      while (end < line.length && line[end] === "`") end++;
      const runLen = end - i;
      if (codeTicks === 0) codeTicks = runLen;
      else if (runLen === codeTicks) codeTicks = 0;
      out += line.slice(i, end);
      i = end;
      continue;
    }
    if (codeTicks === 0 && ch === "[") {
      const m = INLINE_IMAGE_TAG_AT_START_RE.exec(line.slice(i));
      if (m) {
        const tag = m[0];
        const nextCh = line[i + tag.length];
        const isMarkdownLink = nextCh === "(" || nextCh === "[";
        const allowed = !allowedLowerTags || allowedLowerTags.has(tag.toLowerCase());
        if (!isMarkdownLink && allowed) {
          tags.push(tag);
          i += tag.length;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  if (tags.length === 0) return { text: line, tags: [] };
  const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
  const body = out.slice(indent.length).replace(/[ \t]{2,}/g, " ").trim();
  return { text: body ? `${indent}${body}` : "", tags };
}

function normalizeAuthoritativeAttachmentLine(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("@")) s = s.slice(1).trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Resolves the exact text to place on the clipboard when copying a user message.
 * - Without authoritative attachment metadata, preserves `rawText` 100% verbatim (never strips
 *   `[Image #1]`, Markdown links/URLs, trailing paths, or code indentation).
 * - With authoritative attachment metadata, strips ONLY those exact authoritative trailing paths
 *   or attachment markers outside code fences and Markdown links, keeping user text & indentation intact.
 */
export function resolveUserMessageCopyText(
  rawText: string,
  authoritativeAttachments?: readonly string[],
): string {
  if (!rawText) return "";
  if (!authoritativeAttachments?.length) return rawText;
  const authPaths = new Set<string>();
  const authTags = new Set<string>();
  for (const item of authoritativeAttachments) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (TAG_ONLY_LINE_RE.test(trimmed)) {
      for (const tok of trimmed.match(/\[Image #\d+(?:,\s*\d+\s*[x×]\s*\d+)?\]|\[image\]/gi) ?? []) {
        authTags.add(tok.toLowerCase());
      }
    } else {
      authPaths.add(trimmed);
      authPaths.add(normalizeAuthoritativeAttachmentLine(trimmed));
    }
  }
  if (authPaths.size === 0 && authTags.size === 0) return rawText;

  const lines = rawText.split("\n");
  const fenceMask = computeFencedLineMask(lines);
  let poppedAny = false;
  while (lines.length > 0) {
    const idx = lines.length - 1;
    if (fenceMask[idx]) break;
    const trimmed = lines[idx]!.trim();
    if (!trimmed) {
      if (poppedAny) lines.pop();
      else break;
      continue;
    }
    const norm = normalizeAuthoritativeAttachmentLine(trimmed);
    const matchesPath = authPaths.has(trimmed) || authPaths.has(norm);
    const matchesTagLine =
      authTags.size > 0 &&
      TAG_ONLY_LINE_RE.test(trimmed) &&
      (trimmed.match(/\[Image #\d+(?:,\s*\d+\s*[x×]\s*\d+)?\]|\[image\]/gi) ?? []).every((t) =>
        authTags.has(t.toLowerCase()),
      );
    if (!matchesPath && !matchesTagLine) break;
    lines.pop();
    poppedAny = true;
  }

  let modified = poppedAny;
  const outLines: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (fenceMask[i] || authTags.size === 0) {
      outLines.push(line);
      continue;
    }
    if (i === lines.length - 1 && authTags.has("[image]")) {
      const trail = TRAILING_IMAGE_BLOCKS_RE.exec(line);
      if (trail) {
        modified = true;
        line = line.slice(0, trail.index).trimEnd();
        if (!line) continue;
      }
    }
    const stripped = stripNonCodeInlineImageTags(line, authTags);
    if (stripped.tags.length > 0) {
      modified = true;
      if (stripped.text) outLines.push(stripped.text);
    } else {
      outLines.push(line);
    }
  }
  if (!modified) return rawText;
  const joined = outLines.join("\n").replace(/(?:\n[ \t]*)+$/, "");
  return joined.trim() ? joined : rawText;
}
