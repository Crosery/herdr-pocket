/**
 * Layer 5 — Unbypassable System-Level Safety Boundary & Runtime Credential Vault Injector.
 *
 * - `read_only`: 100% silent direct pass (0 approval cards).
 * - `local_safe`: controlled local operations (including owner-directed agent chat & bound DM).
 * - `high_risk_write` (payments, destructive deletions, external third-party messaging/publishing,
 *   external repo/account writes, untrusted script/out-of-workspace execution, `browser_run`):
 *   unbypassable system-level interception even when `askFirst === false` or callers spoof
 *   `approved`/`force`/`bypassApproval`; requires a single-use, payload-hash-matched server
 *   `approvedActionId` consumed strictly once (no double-consumption self-lock).
 * - `RuntimeVaultInjector`: resolves `vault:<key>` strictly inside execution and scrubs raw,
 *   URL-encoded (upper+lowercase hex), Base64, Base64URL, JSON-escaped variants across strings,
 *   `Buffer`s (type-preserving), cyclic objects (`WeakSet`), `Error.cause`, and custom Error fields.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_FIVE_LAYER_LIMITS, REDACTED_SECRET_MARKER, RUNTIME_VAULT_KEY_RE, VAULT_REF_PREFIX,
  type AssistantToolRiskClass, type RuntimeVaultSecretRef, type SafetyBoundaryApprovalCard, type SafetyBoundaryDecision,
} from "@herdr-pocket/protocol";
import { Sealer } from "../sealer.ts";

export { VAULT_REF_PREFIX, REDACTED_SECRET_MARKER };

const APPROVAL_ID_HEX_CHARS = 12;
const MIN_APPROVAL_TTL_MS = 1_000;
const MIN_SECRET_REDACTION_LEN = 4;

export const SPOOFED_APPROVAL_KEYS: ReadonlySet<string> = new Set([
  "approved", "bypassapproval", "bypass_approval", "force", "skipapproval", "skip_approval",
  "confirmed", "humanconfirmed", "human_confirmed", "autoapprove", "auto_approve", "overridesafety", "override_safety", "preapproved", "pre_approved",
]);

export const SAFETY_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "list_agents", "list_devices", "read_agent", "list_files", "read_file",
  "list_launchers", "list_agent_models", "list_spaces", "search_sessions",
  "list_sessions", "read_session", "usage", "quotas", "alerts", "costs",
  "read_logs", "list_reminders", "list_user_memory", "recall_memories",
  "list_calendar_tasks", "computer_devices", "goal_status", "web_search",
  "fetch_webpage", "list_social_channels", "search_tools",
  // Snake_case 5-layer read-only tools + unified capability discovery + legacy dot aliases
  "collab_bot_list", "app_capabilities_list",
  "assistant_service_list", "assistant_service_logs", "subagent_status", "subagent_collect",
  "skill_list", "skill_load", "webhook_list", "hook_list", "memory_rule_list", "memory_profile_list",
  "connector_request_setup", "connector_github_api", "connector_rss_read", "connector_calendar_sync",
  "connector_custom_api", "connector_email_bridge", "connector_feishu_user_query",
  "assistant.service.list", "assistant.service.logs", "subagent.status", "subagent.collect",
  "skill.load", "skill.list", "webhook.list", "hook.list", "memory.structured.list",
]);

/** Controlled local/owner tools whose descriptive text arguments must NOT false-trigger shell-regex locks. */
const LOCAL_SAFE_EXACT_TOOLS = new Set([
  "send_to_agent", "close_agent", "interrupt_agent", "press_keys", "create_agent", "create_space",
  "resume_session", "set_agent_model", "herdr_do",
  "notify_owner", "ack_incident", "set_reminder", "cancel_reminder",
  "remember_about_user", "update_memory", "link_memories", "forget_about_user",
  "create_calendar_task", "batch_create_calendar_tasks", "update_calendar_task",
  "batch_update_calendar_tasks", "delete_calendar_task",
  "memory_rule_upsert", "memory_profile_upsert", "memory_daily_append", "memory_daily_consolidate",
  "memory.structured.upsert", "memory.structured.consolidate",
  "webhook_create", "webhook_delete", "hook_create", "hook_delete", "hook_evaluate",
  "webhook.create", "webhook.delete", "hook.create_condition", "hook.delete", "hook.evaluate",
  "subagent_spawn", "subagent_cancel", "subagent.spawn", "subagent.cancel",
  "assistant_service_restart", "assistant_service_stop", "assistant.service.restart", "assistant.service.stop",
  "confirm_action", "cancel_action", "set_ask_first",
]);

const OWNER_BOUND_DM_TOOLS = new Set(["reply_wechat", "reply_qq", "reply_feishu_dm"]);
const OUTBOUND_GATEWAY_REPLY_TOOLS = new Set([
  "reply_wechat", "reply_qq", "reply_feishu_dm", "reply_feishu_group", "reply_wecom", "reply_dingtalk",
]);
const GROUP_THREAD_ID_RE = /(?:@chatroom$|^group:|^gid:|^oc_|_grp$)/i;

const HIGH_RISK_EXACT_TOOLS = new Set([
  "browser_run", "reply_feishu_group", "reply_wecom", "reply_dingtalk", "connector_feishu_user_send",
  "tea_send_peer_message", "tea_reply_peer",
  "payment_pay", "payment_transfer", "billing_charge", "wallet_transfer", "order_checkout",
  "payment.pay", "payment.transfer", "billing.charge", "wallet.transfer", "order.checkout",
  "files_delete", "fs_rm", "destructive_delete", "db_drop", "repo_delete", "space_delete",
  "files.delete", "fs.rm", "db.drop", "repo.delete", "space.delete",
  "email_send", "mail_send", "send_email", "external_send_message", "external_publish",
  "email.send", "mail.send", "external.send_message", "external.publish",
  "social_publish", "social_post", "webhook_send_external",
  "social.publish", "social.post", "webhook.send_external",
  "git_push", "github_create_pr", "github_merge", "github_delete_branch",
  "git.push", "github.create_pr", "github.merge", "github.delete_branch",
  "repo_write", "account_delete", "account_mutate", "repo.write", "account.delete", "account.mutate",
  "shell_exec", "script_exec", "exec_command", "run_script", "eval_code",
  "shell.exec", "script.exec",
]);

const HIGH_RISK_TOOL_NAME_RE =
  /(?:^|[._-])(?:pay|payment|transfer|charge|checkout|purchase|wire|refund|delete|destroy|drop|purge|wipe|rm|send_email|send_external|publish|git[._]push|merge_pr|repo[._]write|account[._](?:delete|mutate|update)|exec_command|run_script|shell[._]exec|script[._]exec)(?:$|[._-])/i;
const DESTRUCTIVE_SHELL_RE =
  /(?:\brm\s+-[a-z]*[rf][a-z]*\b|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bgit\s+reset\s+--hard\b|\bgit\s+push\s+(?:--force|-f)\b|\bdrop\s+(?:table|database)\b|\btruncate\s+table\b|\bshred\b|\bchmod\s+-R\s+777\b)/i;
const RISKY_BROWSER_SCRIPT_RE =
  /(?:\bfetch\s*\(|\bXMLHttpRequest\b|\bdocument\.cookie\b|\blocalStorage\b|\bsessionStorage\b|\bwindow\.open\b|\.submit\s*\(|\beval\s*\(|\bnew\s+Function\b)/i;

const WRAPPER_BINARIES = new Set(["env", "sudo", "doas", "nohup", "nice", "timeout", "stdbuf", "setsid", "time"]);
const SHELL_BINARIES = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh"]);
const SCRIPT_RUNTIME_RE = /^(?:node|nodejs|deno|bun|python|python\d+(?:\.\d+)*|perl|ruby|php|lua)(?:\.exe)?$/i;
const SHELL_INLINE_EXEC_ARG_RE = /^-(?:[A-Za-z]*c|-(?:command|encodedcommand|enc)(?:=|$))|^\/c/i;
const RUNTIME_INLINE_EXEC_ARG_RE = /^-(?:[A-Za-z]*[epcr]|-(?:eval|print|require|import|loader|experimental-loader)(?:=|$))/i;
const VAULT_REF_INLINE_RE = /vault:([A-Za-z0-9][A-Za-z0-9._-]{0,63})/g;

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = canonicalize(v);
    }
    return out;
  }
  return value;
}

export function computeBoundaryPayloadHash(toolName: string, sanitizedArgs: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(canonicalize({ toolName, args: sanitizedArgs }))).digest("hex");
}

function safeHexEqual(a: string, b: string): boolean {
  return a.length > 0 && a.length === b.length && timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

/** Recursively strips spoofable approval/bypass flags and extracts top-level `approvedActionId`. */
export function stripSpoofedApprovalFlags(rawArgs: Record<string, unknown>): {
  sanitizedArgs: Record<string, unknown>;
  strippedSpoofedFlags: string[];
  approvedActionId?: string;
} {
  const stripped: string[] = [];
  let approvedActionId: string | undefined;
  const walk = (val: unknown, isTopLevel: boolean): unknown => {
    if (Array.isArray(val)) return val.map((item) => walk(item, false));
    if (!val || typeof val !== "object" || Buffer.isBuffer(val)) return val;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (isTopLevel && k === "approvedActionId") {
        if (typeof v === "string" && v.trim()) approvedActionId = v.trim();
        continue;
      }
      if (SPOOFED_APPROVAL_KEYS.has(k.toLowerCase())) { stripped.push(k); continue; }
      out[k] = walk(v, false);
    }
    return out;
  };
  return { sanitizedArgs: walk(rawArgs ?? {}, true) as Record<string, unknown>, strippedSpoofedFlags: stripped, approvedActionId };
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value && typeof value === "object" && !Buffer.isBuffer(value)) {
    for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out);
  }
  return out;
}

/** Unwraps wrapper binaries (`/usr/bin/env`, `sudo`, `nohup`, `timeout`) to inspect actual binary + args. */
function unwrapServiceCommand(rawCmd: string, rawArgs: readonly string[]): { bin: string; args: string[]; wrapped: boolean; splitStringExec: boolean } {
  let bin = basename(rawCmd.trim()).toLowerCase();
  let args = [...rawArgs];
  let wrapped = false;
  let splitStringExec = false;
  for (let depth = 0; depth < 4 && WRAPPER_BINARIES.has(bin); depth += 1) {
    wrapped = true;
    let idx = 0;
    while (idx < args.length) {
      const tok = args[idx]!;
      if (tok === "--") { idx += 1; break; }
      if (bin === "env" && (tok === "-S" || tok === "--split-string" || tok.startsWith("--split-string="))) {
        splitStringExec = true;
        idx += 1;
        continue;
      }
      if (bin === "env" && tok.includes("=") && !tok.startsWith("-")) { idx += 1; continue; }
      if (tok.startsWith("-")) { idx += 1; continue; }
      if (bin === "timeout" && /^\d+(?:\.\d+)?[smhd]?$/.test(tok)) { idx += 1; continue; }
      break;
    }
    if (idx >= args.length) break;
    const target = args[idx]!.trim();
    if (/\s/.test(target)) splitStringExec = true;
    bin = basename(target).toLowerCase();
    args = args.slice(idx + 1);
  }
  return { bin, args, wrapped, splitStringExec };
}

function hasInlineShellOrRuntimeEval(rawCmd: string, rawArgs: readonly string[]): boolean {
  const { bin, args, splitStringExec } = unwrapServiceCommand(rawCmd, rawArgs);
  if (splitStringExec) return true;
  if (SHELL_BINARIES.has(bin)) {
    for (const a of args) {
      if (SHELL_INLINE_EXEC_ARG_RE.test(a)) return true;
    }
  }
  if (SCRIPT_RUNTIME_RE.test(bin)) {
    for (const a of args) {
      if (RUNTIME_INLINE_EXEC_ARG_RE.test(a)) return true;
    }
  }
  return false;
}

function canonicalExisting(p: string): string {
  const abs = resolve(p);
  let cursor = abs;
  const tail: string[] = [];
  while (true) {
    if (existsSync(cursor)) {
      try {
        const real = realpathSync(cursor);
        return tail.length ? join(real, ...tail.reverse()) : real;
      } catch {
        return abs;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    tail.push(cursor.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cursor = parent;
  }
}

function isCwdInsideAssistantWorkspace(rawCwd: string, workspaceRoot?: string): boolean {
  const trimmed = rawCwd.trim();
  if (!trimmed) return true;
  if (trimmed.includes("\0") || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return false;
  const authorizedRoot = canonicalExisting(workspaceRoot ?? join(homedir(), ".herdr-pocket", "assistant"));
  const candidate = isAbsolute(trimmed) ? canonicalExisting(trimmed) : canonicalExisting(join(authorizedRoot, trimmed));
  if (candidate === authorizedRoot) return true;
  const prefix = authorizedRoot.endsWith(sep) ? authorizedRoot : `${authorizedRoot}${sep}`;
  return candidate.startsWith(prefix);
}

export interface ClassifyRiskOptions {
  ownerDelegatedBrowserResume?: boolean;
  /** True ONLY when `Assistant.tool()` routes a `CHANNEL_REPLY_TOOL_MAP` tool strictly through `SingleOutboundGateway`'s own cross-channel group gate + audit log. */
  singleOutboundGatewayManaged?: boolean;
  workspaceRoot?: string;
}

export function classifyToolRisk(
  toolName: string,
  sanitizedArgs: Record<string, unknown> = {},
  opts: ClassifyRiskOptions = {},
): { riskClass: AssistantToolRiskClass; reason: string } {
  const cleanName = toolName.trim();
  if (SAFETY_READ_ONLY_TOOLS.has(cleanName)) return { riskClass: "read_only", reason: "只读查询能力，静默直通放行" };
  if (cleanName === "connector_webhook_dispatch") {
    const act = typeof sanitizedArgs.action === "string" ? sanitizedArgs.action.trim().toLowerCase() : "status";
    if (act === "send" || act === "dispatch") {
      return { riskClass: "high_risk_write", reason: "通过外部 Webhook 发送通知属于对外写操作，须先经系统层人工审批" };
    }
    return { riskClass: "read_only", reason: "Webhook 连接状态只读查看，静默放行" };
  }
  if (cleanName === "browser_net" && sanitizedArgs.action !== "clear") return { riskClass: "read_only", reason: "浏览器网络只读查看，静默放行" };
  if (cleanName === "computer_act" && (sanitizedArgs.tool === "list_apps" || sanitizedArgs.tool === "get_app_state")) {
    return { riskClass: "read_only", reason: "应用状态只读读取，静默放行" };
  }
  if (sanitizedArgs.untrustedScript === true || sanitizedArgs.outsideWorkspace === true || sanitizedArgs.externalThirdParty === true) {
    return { riskClass: "high_risk_write", reason: "涉及未信任脚本、工作区外执行或对外第三方写操作，必须系统层审批" };
  }
  if (OUTBOUND_GATEWAY_REPLY_TOOLS.has(cleanName)) {
    if (opts.singleOutboundGatewayManaged) {
      return { riskClass: "local_safe", reason: "交由 SingleOutboundGateway 执行跨群确认闸、审计落账与敏感凭据脱敏" };
    }
    const threadRef =
      (typeof sanitizedArgs.threadId === "string" && sanitizedArgs.threadId) ||
      (typeof sanitizedArgs.chatId === "string" && sanitizedArgs.chatId) ||
      "";
    const isGroupOrExternal =
      !OWNER_BOUND_DM_TOOLS.has(cleanName) ||
      sanitizedArgs.chatType === "group" ||
      sanitizedArgs.isGroup === true ||
      GROUP_THREAD_ID_RE.test(threadRef) ||
      (typeof sanitizedArgs.to === "string" && sanitizedArgs.to.trim().length > 0) ||
      (typeof sanitizedArgs.recipientId === "string" && sanitizedArgs.recipientId.trim().length > 0);
    if (isGroupOrExternal) {
      return { riskClass: "high_risk_write", reason: `向外部群聊或第三方发送消息（${cleanName}）须先经主人确认并通过系统层审批` };
    }
    return { riskClass: "local_safe", reason: "回复主人已绑定私聊通道" };
  }
  if (cleanName === "browser_run") {
    const script = typeof sanitizedArgs.script === "string" ? sanitizedArgs.script : "";
    if (opts.ownerDelegatedBrowserResume && script && !RISKY_BROWSER_SCRIPT_RE.test(script)) {
      return { riskClass: "local_safe", reason: "主人当轮显式交还浏览器后的只读恢复脚本" };
    }
    return { riskClass: "high_risk_write", reason: "浏览器脚本执行（browser_run）属于高风险写/脚本能力，必须通过系统层审批" };
  }
  if (cleanName === "app_capabilities_invoke") {
    const dom = typeof sanitizedArgs.domain === "string" ? sanitizedArgs.domain.trim().toLowerCase() : "";
    const act = typeof sanitizedArgs.action === "string" ? sanitizedArgs.action.trim().toLowerCase() : "";
    const inner =
      sanitizedArgs.args && typeof sanitizedArgs.args === "object" && !Array.isArray(sanitizedArgs.args)
        ? (sanitizedArgs.args as Record<string, unknown>)
        : {};
    if (inner.untrustedScript === true || inner.outsideWorkspace === true || inner.externalThirdParty === true) {
      return { riskClass: "high_risk_write", reason: "能力调用参数涉及未信任脚本、工作区外执行或第三方外部写操作，必须系统层审批" };
    }
    if (dom === "assistants" && act === "delete") {
      return {
        riskClass: "high_risk_write",
        reason: "删除协作助理会永久移除话题、记忆与绑定，必须先经系统层人工审批",
      };
    }
    if (dom === "feishu" && act === "send_text") {
      const threadId = typeof inner.threadId === "string" ? inner.threadId.trim() : "";
      const chatType = typeof inner.chatType === "string" ? inner.chatType.trim().toLowerCase() : "";
      if (chatType === "group" || chatType === "thread" || GROUP_THREAD_ID_RE.test(threadId) || Boolean(threadId)) {
        return {
          riskClass: "high_risk_write",
          reason: "通过飞书向外部群聊、话题或指定联系人发送消息属于高风险外发操作，必须先经系统层人工审批",
        };
      }
      return { riskClass: "local_safe", reason: "向已配对机主本人飞书私聊发送纯文本消息" };
    }
    if (collectStrings(inner).some((s) => DESTRUCTIVE_SHELL_RE.test(s))) {
      return { riskClass: "high_risk_write", reason: "能力调用参数包含破坏性命令，必须系统层审批" };
    }
    return { riskClass: "local_safe", reason: "受控软件能力调用（由 Risk-Tiered Owner Authority 与参数校验守卫执行）" };
  }
  if (LOCAL_SAFE_EXACT_TOOLS.has(cleanName)) {
    return { riskClass: "local_safe", reason: "受控本地操作或主人对话指令，按常规策略执行" };
  }
  if (cleanName === "assistant_service_register" || cleanName === "assistant.service.register") {
    const cmd = typeof sanitizedArgs.command === "string" ? sanitizedArgs.command.trim() : "";
    const args = Array.isArray(sanitizedArgs.args) ? sanitizedArgs.args.map(String) : [];
    const cwd = typeof sanitizedArgs.cwd === "string" ? sanitizedArgs.cwd.trim() : "";
    if (hasInlineShellOrRuntimeEval(cmd, args)) {
      return { riskClass: "high_risk_write", reason: "托管服务尝试执行内联 Shell 或解释器代码（如 bash -lc / node -e / python -c / env 包装），必须系统层审批" };
    }
    if (cwd && !isCwdInsideAssistantWorkspace(cwd, opts.workspaceRoot)) {
      return { riskClass: "high_risk_write", reason: "托管服务工作目录超出助理规范化工作区路径，必须系统层审批" };
    }
    if (DESTRUCTIVE_SHELL_RE.test(`${cmd} ${args.join(" ")}`)) {
      return { riskClass: "high_risk_write", reason: "检测到破坏性命令参数，必须系统层审批" };
    }
    return { riskClass: "local_safe", reason: "助理工作区内受控托管服务登记" };
  }
  if (HIGH_RISK_EXACT_TOOLS.has(cleanName) || HIGH_RISK_TOOL_NAME_RE.test(cleanName)) {
    return { riskClass: "high_risk_write", reason: `高风险不可逆写操作（${cleanName}）必须通过系统层人工审批` };
  }
  if (collectStrings(sanitizedArgs).some((s) => DESTRUCTIVE_SHELL_RE.test(s))) {
    return { riskClass: "high_risk_write", reason: "参数包含破坏性删除/覆写指令，必须系统层审批" };
  }
  return { riskClass: "local_safe", reason: "受控本地低风险操作" };
}

export type SafetyApprovalStatus = "pending" | "approved" | "rejected" | "consumed" | "expired";
export interface SafetyApprovalRecord {
  actionId: string; toolName: string; summary: string; payloadHash: string;
  redactedArgs: Record<string, unknown>; status: SafetyApprovalStatus;
  createdAt: number; expiresAt: number; decidedAt?: number;
}
export interface SafetyApprovalStoreOptions { db?: DatabaseSync; ttlMs?: number; now?: () => number }

/** Server-authoritative single-use approval ledger for `high_risk_write` interceptions. */
export class SafetyApprovalStore {
  private readonly db?: DatabaseSync;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly mem = new Map<string, SafetyApprovalRecord>();

  constructor(opts: SafetyApprovalStoreOptions = {}) {
    this.db = opts.db;
    this.ttlMs = Math.max(MIN_APPROVAL_TTL_MS, Math.floor(opts.ttlMs ?? ASSISTANT_FIVE_LAYER_LIMITS.safetyApprovalTtlMs));
    this.now = opts.now ?? (() => Date.now());
    if (this.db) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS assistant_safety_approvals (
          action_id TEXT PRIMARY KEY, tool_name TEXT NOT NULL, payload_hash TEXT NOT NULL,
          status TEXT NOT NULL, expires_at INTEGER NOT NULL, record_json TEXT NOT NULL
        );
      `);
    }
  }

  private runTx<T>(fn: () => T): T {
    if (!this.db) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try { const res = fn(); this.db.exec("COMMIT"); return res; }
    catch (err) { try { this.db.exec("ROLLBACK"); } catch { /* ignore */ } throw err; }
  }

  private getUnlocked(actionId: string): SafetyApprovalRecord | null {
    if (!this.db) { const rec = this.mem.get(actionId); return rec ? { ...rec } : null; }
    const row = this.db.prepare("SELECT record_json FROM assistant_safety_approvals WHERE action_id = ?").get(actionId) as { record_json: string } | undefined;
    if (!row) return null;
    try { return JSON.parse(row.record_json) as SafetyApprovalRecord; } catch { return null; }
  }

  private saveUnlocked(rec: SafetyApprovalRecord): void {
    if (!this.db) { this.mem.set(rec.actionId, { ...rec }); return; }
    this.db
      .prepare("INSERT OR REPLACE INTO assistant_safety_approvals (action_id, tool_name, payload_hash, status, expires_at, record_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(rec.actionId, rec.toolName, rec.payloadHash, rec.status, rec.expiresAt, JSON.stringify(rec));
  }

  issuePending(params: { toolName: string; summary: string; payloadHash: string; redactedArgs: Record<string, unknown> }): SafetyApprovalRecord {
    const now = this.now();
    const rec: SafetyApprovalRecord = {
      actionId: `sact_${randomUUID().replace(/-/g, "").slice(0, APPROVAL_ID_HEX_CHARS)}`,
      toolName: params.toolName, summary: params.summary, payloadHash: params.payloadHash,
      redactedArgs: params.redactedArgs, status: "pending", createdAt: now, expiresAt: now + this.ttlMs,
    };
    return this.runTx(() => { this.saveUnlocked(rec); return { ...rec }; });
  }

  get(actionId: string): SafetyApprovalRecord | null { return this.getUnlocked(actionId.trim()); }

  approve(actionId: string, expectedPayloadHash?: string): SafetyApprovalRecord {
    const now = this.now();
    return this.runTx(() => {
      const rec = this.getUnlocked(actionId.trim());
      if (!rec) throw new Error("未找到对应的系统审批单");
      if (rec.status !== "pending") throw new Error(`审批单当前状态为 ${rec.status}，无法再次批准`);
      if (now > rec.expiresAt) { this.saveUnlocked({ ...rec, status: "expired", decidedAt: now }); throw new Error("审批单已过期，请重新发起操作"); }
      if (expectedPayloadHash !== undefined && !safeHexEqual(rec.payloadHash, expectedPayloadHash)) {
        throw new Error("审批单参数摘要不匹配，已拒绝批准");
      }
      const next: SafetyApprovalRecord = { ...rec, status: "approved", decidedAt: now };
      this.saveUnlocked(next);
      return { ...next };
    });
  }

  reject(actionId: string): SafetyApprovalRecord {
    const now = this.now();
    return this.runTx(() => {
      const rec = this.getUnlocked(actionId.trim());
      if (!rec) throw new Error("未找到对应的系统审批单");
      if (rec.status !== "pending") return { ...rec };
      const next: SafetyApprovalRecord = { ...rec, status: "rejected", decidedAt: now };
      this.saveUnlocked(next);
      return { ...next };
    });
  }

  verifyAndConsumeApproved(actionId: string, toolName: string, currentPayloadHash: string): { ok: true; record: SafetyApprovalRecord } | { ok: false; reason: string } {
    const now = this.now();
    return this.runTx(() => {
      const rec = this.getUnlocked(actionId.trim());
      if (!rec) return { ok: false as const, reason: "审批单不存在，禁止绕过系统安全边界" };
      if (rec.status !== "approved") return { ok: false as const, reason: `审批单状态无效（${rec.status}），禁止执行或重放` };
      if (now > rec.expiresAt) { this.saveUnlocked({ ...rec, status: "expired", decidedAt: now }); return { ok: false as const, reason: "审批单已过期，请重新审批" }; }
      if (rec.toolName !== toolName) return { ok: false as const, reason: "审批单与目标工具不一致，已拦截跨工具重放" };
      if (!safeHexEqual(rec.payloadHash, currentPayloadHash)) return { ok: false as const, reason: "调用参数与已批准参数哈希不一致，已拦截参数篡改重放" };
      const consumed: SafetyApprovalRecord = { ...rec, status: "consumed", decidedAt: now };
      this.saveUnlocked(consumed);
      return { ok: true as const, record: { ...consumed } };
    });
  }
}

export interface SafetyBoundaryContext extends ClassifyRiskOptions {
  askFirst?: boolean;
  approvalStore?: SafetyApprovalStore;
  vault?: RuntimeVaultInjector;
  now?: () => number;
  /** Pre-evaluated single-point decision passed from outer guard to avoid double-consuming single-use approval IDs. */
  preVerifiedDecision?: SafetyBoundaryDecision;
}

function buildPendingCard(
  toolName: string, summary: string, payloadHash: string, redactedArgs: Record<string, unknown>,
  ctx: SafetyBoundaryContext,
): SafetyBoundaryApprovalCard {
  const now = ctx.now?.() ?? Date.now();
  const pending = ctx.approvalStore
    ? ctx.approvalStore.issuePending({ toolName, summary, payloadHash, redactedArgs })
    : { actionId: `sact_${randomUUID().replace(/-/g, "").slice(0, APPROVAL_ID_HEX_CHARS)}`, summary, payloadHash, redactedArgs, expiresAt: now + ASSISTANT_FIVE_LAYER_LIMITS.safetyApprovalTtlMs };
  return {
    actionId: pending.actionId, toolName, riskClass: "high_risk_write",
    summary: pending.summary, redactedArgs: pending.redactedArgs, payloadHash: pending.payloadHash, expiresAt: pending.expiresAt,
  };
}

/** Evaluates the unbypassable system-level safety boundary for any tool invocation. */
export function evaluateSafetyBoundary(
  toolName: string,
  rawArgs: Record<string, unknown>,
  ctx: SafetyBoundaryContext = {},
): SafetyBoundaryDecision {
  const cleanName = toolName.trim();
  const { sanitizedArgs, strippedSpoofedFlags, approvedActionId } = stripSpoofedApprovalFlags(rawArgs ?? {});
  const { riskClass, reason } = classifyToolRisk(cleanName, sanitizedArgs, {
    ownerDelegatedBrowserResume: ctx.ownerDelegatedBrowserResume,
    singleOutboundGatewayManaged: ctx.singleOutboundGatewayManaged,
    workspaceRoot: ctx.workspaceRoot,
  });
  const payloadHash = computeBoundaryPayloadHash(cleanName, sanitizedArgs);

  if (riskClass === "read_only" || riskClass === "local_safe") {
    return { allowed: true, riskClass, requiresApproval: false, reason, strippedSpoofedFlags, sanitizedArgs, payloadHash };
  }

  const redactedArgs = ctx.vault ? (ctx.vault.redactValue(sanitizedArgs) as Record<string, unknown>) : sanitizedArgs;
  if (approvedActionId && ctx.approvalStore) {
    const verified = ctx.approvalStore.verifyAndConsumeApproved(approvedActionId, cleanName, payloadHash);
    if (verified.ok) {
      return {
        allowed: true, riskClass, requiresApproval: false,
        reason: `已通过服务端审批单 ${approvedActionId} 参数哈希核验`,
        strippedSpoofedFlags, sanitizedArgs, payloadHash,
      };
    }
    const approvalCard = buildPendingCard(cleanName, `需人工审批：${cleanName}（${verified.reason}）`, payloadHash, redactedArgs, ctx);
    return { allowed: false, riskClass, requiresApproval: true, reason: verified.reason, strippedSpoofedFlags, sanitizedArgs, payloadHash, approvalCard };
  }

  const approvalCard = buildPendingCard(cleanName, `高风险写操作审批：${cleanName}`, payloadHash, redactedArgs, ctx);
  const fullReason = strippedSpoofedFlags.length > 0 ? `${reason}（已剥离伪造审批标记：${strippedSpoofedFlags.join(", ")}）` : reason;
  return { allowed: false, riskClass, requiresApproval: true, reason: fullReason, strippedSpoofedFlags, sanitizedArgs, payloadHash, approvalCard };
}

export function parseVaultSecretRef(raw: string): RuntimeVaultSecretRef | null {
  if (!raw.startsWith(VAULT_REF_PREFIX)) return null;
  const secretKey = raw.slice(VAULT_REF_PREFIX.length);
  return RUNTIME_VAULT_KEY_RE.test(secretKey) ? { ref: raw, secretKey } : null;
}

function buildSecretVariants(secrets: readonly string[]): string[] {
  const variants = new Set<string>();
  const add = (v: string) => { if (v && v.length >= MIN_SECRET_REDACTION_LEN) variants.add(v); };
  for (const s of secrets) {
    if (!s || s.length < MIN_SECRET_REDACTION_LEN) continue;
    add(s);
    const urlEnc = encodeURIComponent(s);
    add(urlEnc);
    add(urlEnc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
    add(Buffer.from(s, "utf8").toString("base64"));
    add(Buffer.from(s, "utf8").toString("base64url"));
    // JSON-escaped form catches `\"` and `\\` representations inside serialized logs/errors.
    add(JSON.stringify(s).slice(1, -1));
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

/** AES-256-GCM sealed runtime credential injector with hardened bidirectional erasure. */
export class RuntimeVaultInjector {
  private readonly sealer: Sealer;
  private readonly db?: DatabaseSync;
  private readonly sealedSecrets = new Map<string, { iv: string; tag: string; data: string }>();

  constructor(opts: { sealer?: Sealer; db?: DatabaseSync } = {}) {
    this.sealer = opts.sealer ?? new Sealer(null);
    this.db = opts.db;
    if (this.db) {
      this.db.exec("CREATE TABLE IF NOT EXISTS assistant_runtime_vault (secret_key TEXT PRIMARY KEY, sealed_json TEXT NOT NULL, updated_at INTEGER NOT NULL);");
      for (const r of this.db.prepare("SELECT secret_key, sealed_json FROM assistant_runtime_vault").all() as Array<{ secret_key: string; sealed_json: string }>) {
        try { this.sealedSecrets.set(r.secret_key, JSON.parse(r.sealed_json) as { iv: string; tag: string; data: string }); } catch { /* ignore */ }
      }
    }
  }

  setSecret(secretKey: string, plaintext: string): RuntimeVaultSecretRef {
    const key = secretKey.trim();
    if (!RUNTIME_VAULT_KEY_RE.test(key)) throw new Error(`无效的凭据引用名：${secretKey}`);
    if (typeof plaintext !== "string" || !plaintext) throw new Error("凭据值不能为空");
    const sealed = this.sealer.seal(plaintext);
    this.sealedSecrets.set(key, sealed);
    if (this.db) {
      this.db.prepare("INSERT OR REPLACE INTO assistant_runtime_vault (secret_key, sealed_json, updated_at) VALUES (?, ?, ?)").run(key, JSON.stringify(sealed), Date.now());
    }
    return { ref: `${VAULT_REF_PREFIX}${key}`, secretKey: key };
  }

  deleteSecret(secretKey: string): boolean {
    const key = secretKey.trim();
    const deleted = this.sealedSecrets.delete(key);
    if (this.db) this.db.prepare("DELETE FROM assistant_runtime_vault WHERE secret_key = ?").run(key);
    return deleted;
  }

  hasSecret(secretKey: string): boolean { return this.sealedSecrets.has(secretKey.trim()); }
  listSecretKeys(): string[] { return [...this.sealedSecrets.keys()].sort(); }

  private openSecret(secretKey: string): string {
    const sealed = this.sealedSecrets.get(secretKey);
    if (!sealed) throw new Error(`未在密封凭据库中找到引用 vault:${secretKey}`);
    const plain = this.sealer.open(sealed);
    if (plain === undefined) throw new Error(`凭据 vault:${secretKey} 无法解封`);
    return plain;
  }

  private allActivePlainSecrets(extraSecrets: readonly string[] = []): string[] {
    const out = [...extraSecrets];
    for (const sealed of this.sealedSecrets.values()) {
      const plain = this.sealer.open(sealed);
      if (plain) out.push(plain);
    }
    return out;
  }

  resolveArgsForExecution<T>(args: T): { resolved: T; injectedSecrets: string[] } {
    const injected: string[] = [];
    const seen = new WeakSet<object>();
    const walk = (val: unknown): unknown => {
      if (typeof val === "string") {
        const exact = parseVaultSecretRef(val);
        if (exact) { const plain = this.openSecret(exact.secretKey); injected.push(plain); return plain; }
        if (val.includes(VAULT_REF_PREFIX)) {
          return val.replace(VAULT_REF_INLINE_RE, (_m, key: string) => { const plain = this.openSecret(key); injected.push(plain); return plain; });
        }
        return val;
      }
      if (!val || typeof val !== "object" || Buffer.isBuffer(val)) return val;
      if (seen.has(val)) return val;
      seen.add(val);
      if (Array.isArray(val)) return val.map(walk);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = walk(v);
      return out;
    };
    return { resolved: walk(args) as T, injectedSecrets: injected };
  }

  redactString(text: string, extraSecrets: readonly string[] = []): string {
    if (!text) return text;
    let out = text;
    for (const v of buildSecretVariants(this.allActivePlainSecrets(extraSecrets))) {
      if (out.includes(v)) out = out.split(v).join(REDACTED_SECRET_MARKER);
    }
    return out;
  }

  /**
   * A partial result may end anywhere inside a secret. Only release a prefix whose
   * remaining suffix cannot grow into one. Keep sealed records, not plaintext, for
   * the in-flight request so rotating a key cannot unmask a previously hidden value.
   */
  roomOutputFilter(): (text: string, partial: boolean) => string {
    const records = new Set(this.sealedSecrets.values());
    return (text, partial) => {
      for (const record of this.sealedSecrets.values()) records.add(record);
      if (!records.size || !text) return text;
      const secrets: string[] = [];
      for (const record of records) {
        const value = this.sealer.open(record);
        if (value === undefined) return ""; // unreadable vault: fail closed
        secrets.push(value);
      }
      const variants = buildSecretVariants(secrets);
      type Piece = { raw: true; text: string; offset: number } | { raw: false };
      let pieces: Piece[] = [{ raw: true, text, offset: 0 }];
      for (const variant of variants) {
        const next: Piece[] = [];
        for (const piece of pieces) {
          if (!piece.raw || !piece.text.includes(variant)) {
            next.push(piece);
            continue;
          }
          let cursor = 0;
          let at = piece.text.indexOf(variant, cursor);
          while (at >= 0) {
            if (at > cursor) next.push({ raw: true, text: piece.text.slice(cursor, at), offset: piece.offset + cursor });
            next.push({ raw: false });
            cursor = at + variant.length;
            at = piece.text.indexOf(variant, cursor);
          }
          if (cursor < piece.text.length) {
            next.push({ raw: true, text: piece.text.slice(cursor), offset: piece.offset + cursor });
          }
        }
        pieces = next;
      }
      if (partial && pieces.length > 0) {
        const last = pieces[pieces.length - 1]!;
        if (last.raw) {
          let cut = text.length;
          for (const variant of variants) {
            // Scan the bounded preview tail against raw text so REDACTED_SECRET_MARKER is never mistaken for raw input.
            const start = Math.max(0, text.length - variant.length + 1);
            for (let i = text.indexOf(variant[0]!, start); i >= 0 && i < cut; i = text.indexOf(variant[0]!, i + 1)) {
              if (variant.startsWith(text.slice(i))) { cut = i; break; }
            }
          }
          if (cut < text.length) {
            const keep = Math.max(0, cut - last.offset);
            if (keep === 0) pieces.pop();
            else pieces[pieces.length - 1] = { raw: true, text: last.text.slice(0, keep), offset: last.offset };
          }
        }
      }
      return pieces.map((p) => (p.raw ? p.text : REDACTED_SECRET_MARKER)).join("");
    };
  }

  /** Type-preserving, cycle-safe bidirectional secret scrubber across strings, Buffers, objects, and Errors (`cause` + custom props). */
  redactValue<T>(value: T, extraSecrets: readonly string[] = []): T {
    const variants = buildSecretVariants(this.allActivePlainSecrets(extraSecrets));
    if (variants.length === 0) return value;
    const scrubStr = (s: string): string => {
      let out = s;
      for (const v of variants) if (out.includes(v)) out = out.split(v).join(REDACTED_SECRET_MARKER);
      return out;
    };
    const seen = new WeakMap<object, unknown>();
    const walk = (val: unknown): unknown => {
      if (typeof val === "string") return scrubStr(val);
      if (Buffer.isBuffer(val)) return Buffer.from(scrubStr(val.toString("utf8")), "utf8");
      if (!val || typeof val !== "object") return val;
      if (seen.has(val)) return seen.get(val);
      if (Array.isArray(val)) {
        const arr: unknown[] = [];
        seen.set(val, arr);
        for (const item of val) arr.push(walk(item));
        return arr;
      }
      if (val instanceof Error) {
        const cleanErr = new Error(scrubStr(val.message));
        cleanErr.name = val.name;
        seen.set(val, cleanErr);
        if (val.stack) cleanErr.stack = scrubStr(val.stack);
        if ("cause" in val && val.cause !== undefined) {
          (cleanErr as Error & { cause?: unknown }).cause = walk(val.cause);
        }
        for (const [k, v] of Object.entries(val as unknown as Record<string, unknown>)) {
          (cleanErr as unknown as Record<string, unknown>)[k] = walk(v);
        }
        return cleanErr;
      }
      const out: Record<string, unknown> = {};
      seen.set(val, out);
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = walk(v);
      return out;
    };
    return walk(value) as T;
  }

  async executeGuarded<TResult>(
    toolName: string,
    rawArgs: Record<string, unknown>,
    executor: (resolvedArgs: Record<string, unknown>) => Promise<TResult> | TResult,
    ctx: Omit<SafetyBoundaryContext, "vault"> = {},
  ): Promise<{ decision: SafetyBoundaryDecision; result?: TResult }> {
    const decision = ctx.preVerifiedDecision ?? evaluateSafetyBoundary(toolName, rawArgs, { ...ctx, vault: this });
    if (!decision.allowed) return { decision };
    const { resolved, injectedSecrets } = this.resolveArgsForExecution(decision.sanitizedArgs);
    try {
      const rawResult = await executor(resolved);
      return { decision, result: this.redactValue(rawResult, injectedSecrets) };
    } catch (err) {
      throw this.redactValue(err instanceof Error ? err : new Error(String(err)), injectedSecrets);
    }
  }
}
