/**
 * Layer 5 — Unbypassable System-Level Safety Boundary & Runtime Credential Vault Injector.
 *
 * - `read_only`: 100% silent direct pass (0 approval cards).
 * - `local_safe`: controlled local low-risk operations.
 * - `high_risk_write` (payments, destructive deletion, external third-party messaging/publishing,
 *   external repo/account writes, untrusted script/out-of-workspace execution): unbypassable
 *   system-level interception even when `askFirst === false` or callers spoof `approved`/`force`
 *   /`bypassApproval`; requires a valid, single-use, payload-hash-matched server `approvedActionId`.
 * - `RuntimeVaultInjector`: resolves `vault:<key>` strictly inside runtime execution and scrubs
 *   plaintext, URL-encoded, Base64, and Base64URL variants from all outputs and error messages.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_FIVE_LAYER_LIMITS, REDACTED_SECRET_MARKER, RUNTIME_VAULT_KEY_RE, VAULT_REF_PREFIX,
  type AssistantToolRiskClass, type RuntimeVaultSecretRef, type SafetyBoundaryApprovalCard, type SafetyBoundaryDecision,
} from "@herdr-pocket/protocol";
import { Sealer } from "./configstore.ts";

export { VAULT_REF_PREFIX, REDACTED_SECRET_MARKER };

export const SPOOFED_APPROVAL_KEYS: ReadonlySet<string> = new Set([
  "approved", "bypassapproval", "bypass_approval", "force", "skipapproval", "skip_approval",
  "confirmed", "autoapprove", "auto_approve", "overridesafety", "override_safety", "preapproved", "pre_approved",
]);

export const SAFETY_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "list_agents", "list_devices", "read_agent", "list_files", "read_file",
  "list_launchers", "list_agent_models", "list_spaces", "search_sessions",
  "list_sessions", "read_session", "usage", "quotas", "alerts", "costs",
  "read_logs", "list_reminders", "list_user_memory", "recall_memories",
  "list_calendar_tasks", "computer_devices", "goal_status", "web_search",
  "fetch_webpage", "list_social_channels", "search_tools",
  "assistant.service.list", "assistant.service.logs", "subagent.status", "subagent.collect",
  "skill.load", "skill.list", "webhook.list", "hook.list", "memory.structured.list",
]);

const HIGH_RISK_EXACT_TOOLS = new Set([
  "payment.pay", "payment.transfer", "billing.charge", "wallet.transfer", "order.checkout",
  "files.delete", "fs.rm", "destructive_delete", "db.drop", "repo.delete", "space.delete",
  "email.send", "mail.send", "send_email", "external.send_message", "external.publish",
  "social.publish", "social.post", "webhook.send_external",
  "git.push", "github.create_pr", "github.merge", "github.delete_branch",
  "repo.write", "account.delete", "account.mutate",
  "shell.exec", "script.exec", "exec_command", "run_script", "eval_code",
]);

const HIGH_RISK_TOOL_NAME_RE =
  /(?:^|[._-])(?:pay|payment|transfer|charge|checkout|purchase|wire|refund|delete|destroy|drop|purge|wipe|rm|send_email|send_external|publish|git\.push|merge_pr|repo\.write|account\.(?:delete|mutate|update)|exec_command|run_script|shell\.exec|script\.exec)(?:$|[._-])/i;
const DESTRUCTIVE_SHELL_RE =
  /(?:\brm\s+-[a-z]*[rf][a-z]*\b|\bmkfs(?:\.[a-z0-9]+)?\b|\bdd\s+if=|\bgit\s+reset\s+--hard\b|\bgit\s+push\s+(?:--force|-f)\b|\bdrop\s+(?:table|database)\b|\btruncate\s+table\b|\bshred\b|\bchmod\s+-R\s+777\b)/i;
const SHELL_INTERPRETER_RE = /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|zsh|dash|fish|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh)$/i;
const VAULT_REF_INLINE_RE = /vault:([A-Za-z0-9][A-Za-z0-9._-]{0,63})/g;
const MIN_SECRET_REDACTION_LEN = 4;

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
    if (!val || typeof val !== "object") return val;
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
  else if (value && typeof value === "object") for (const v of Object.values(value as Record<string, unknown>)) collectStrings(v, out);
  return out;
}

const LOCAL_SAFE_EXACT_TOOLS = new Set([
  "notify_owner", "ack_incident", "set_reminder", "cancel_reminder",
  "remember_about_user", "update_memory", "link_memories", "forget_about_user",
  "create_calendar_task", "batch_create_calendar_tasks", "update_calendar_task",
  "batch_update_calendar_tasks", "delete_calendar_task",
  "memory.structured.upsert", "memory.structured.consolidate",
  "webhook.create", "webhook.delete", "hook.create_condition", "hook.delete", "hook.evaluate",
  "subagent.spawn", "subagent.cancel", "confirm_action", "cancel_action", "set_ask_first",
]);

export function classifyToolRisk(
  toolName: string,
  sanitizedArgs: Record<string, unknown> = {},
): { riskClass: AssistantToolRiskClass; reason: string } {
  const cleanName = toolName.trim();
  if (SAFETY_READ_ONLY_TOOLS.has(cleanName)) return { riskClass: "read_only", reason: "只读查询能力，静默直通放行" };
  if (cleanName === "browser_net" && sanitizedArgs.action !== "clear") return { riskClass: "read_only", reason: "浏览器网络只读查看，静默放行" };
  if (cleanName === "computer_act" && (sanitizedArgs.tool === "list_apps" || sanitizedArgs.tool === "get_app_state")) {
    return { riskClass: "read_only", reason: "应用状态只读读取，静默放行" };
  }
  if (sanitizedArgs.untrustedScript === true || sanitizedArgs.outsideWorkspace === true || sanitizedArgs.externalThirdParty === true) {
    return { riskClass: "high_risk_write", reason: "涉及未信任脚本、工作区外执行或对外第三方写操作，必须系统层审批" };
  }
  if (LOCAL_SAFE_EXACT_TOOLS.has(cleanName)) {
    return { riskClass: "local_safe", reason: "受控本地记录或通知主人操作，按常规策略执行" };
  }
  if (HIGH_RISK_EXACT_TOOLS.has(cleanName) || HIGH_RISK_TOOL_NAME_RE.test(cleanName)) {
    return { riskClass: "high_risk_write", reason: `高风险不可逆写操作（${cleanName}）必须通过系统层人工审批` };
  }
  if (cleanName === "assistant.service.register") {
    const cmd = typeof sanitizedArgs.command === "string" ? sanitizedArgs.command.trim() : "";
    const args = Array.isArray(sanitizedArgs.args) ? sanitizedArgs.args.map(String) : [];
    const cwd = typeof sanitizedArgs.cwd === "string" ? sanitizedArgs.cwd.trim() : "";
    if (SHELL_INTERPRETER_RE.test(cmd) && args.some((a) => a === "-c" || a === "/c" || a === "-Command")) {
      return { riskClass: "high_risk_write", reason: "托管服务尝试执行内联 Shell 脚本，必须系统层审批" };
    }
    if (cwd.includes("..") || (cwd.startsWith("/") && !cwd.includes(".herdr-pocket/assistant"))) {
      return { riskClass: "high_risk_write", reason: "托管服务工作目录位于助理工作区之外，必须系统层审批" };
    }
    if (DESTRUCTIVE_SHELL_RE.test(`${cmd} ${args.join(" ")}`)) {
      return { riskClass: "high_risk_write", reason: "检测到破坏性命令参数，必须系统层审批" };
    }
    return { riskClass: "local_safe", reason: "助理工作区内受控托管服务登记" };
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
    this.ttlMs = Math.max(1_000, Math.floor(opts.ttlMs ?? ASSISTANT_FIVE_LAYER_LIMITS.safetyApprovalTtlMs));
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
      actionId: `sact_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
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

export interface SafetyBoundaryContext {
  askFirst?: boolean;
  approvalStore?: SafetyApprovalStore;
  vault?: RuntimeVaultInjector;
  now?: () => number;
}

function buildPendingCard(
  toolName: string, summary: string, payloadHash: string, redactedArgs: Record<string, unknown>,
  ctx: SafetyBoundaryContext,
): SafetyBoundaryApprovalCard {
  const now = ctx.now?.() ?? Date.now();
  const pending = ctx.approvalStore
    ? ctx.approvalStore.issuePending({ toolName, summary, payloadHash, redactedArgs })
    : { actionId: `sact_${randomUUID().replace(/-/g, "").slice(0, 12)}`, summary, payloadHash, redactedArgs, expiresAt: now + ASSISTANT_FIVE_LAYER_LIMITS.safetyApprovalTtlMs };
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
  const { riskClass, reason } = classifyToolRisk(cleanName, sanitizedArgs);
  const payloadHash = computeBoundaryPayloadHash(cleanName, sanitizedArgs);

  if (riskClass === "read_only" || riskClass === "local_safe") {
    return { allowed: true, riskClass, requiresApproval: false, reason, strippedSpoofedFlags, sanitizedArgs, payloadHash };
  }

  // `high_risk_write`: unconditionally ignores `ctx.askFirst === false` and any spoofed approval flags.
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
  for (const s of secrets) {
    if (!s || s.length < MIN_SECRET_REDACTION_LEN) continue;
    variants.add(s);
    const urlEnc = encodeURIComponent(s);
    if (urlEnc.length >= MIN_SECRET_REDACTION_LEN) variants.add(urlEnc);
    const b64 = Buffer.from(s, "utf8").toString("base64");
    if (b64.length >= MIN_SECRET_REDACTION_LEN) variants.add(b64);
    const b64url = Buffer.from(s, "utf8").toString("base64url");
    if (b64url.length >= MIN_SECRET_REDACTION_LEN) variants.add(b64url);
  }
  return [...variants].sort((a, b) => b.length - a.length);
}

/** AES-256-GCM sealed runtime credential injector with bidirectional secret erasure on outputs & errors. */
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
    const walk = (val: unknown): unknown => {
      if (typeof val === "string") {
        const exact = parseVaultSecretRef(val);
        if (exact) { const plain = this.openSecret(exact.secretKey); injected.push(plain); return plain; }
        if (val.includes(VAULT_REF_PREFIX)) {
          return val.replace(VAULT_REF_INLINE_RE, (_m, key: string) => { const plain = this.openSecret(key); injected.push(plain); return plain; });
        }
        return val;
      }
      if (Array.isArray(val)) return val.map(walk);
      if (val && typeof val === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = walk(v);
        return out;
      }
      return val;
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

  redactValue<T>(value: T, extraSecrets: readonly string[] = []): T {
    const variants = buildSecretVariants(this.allActivePlainSecrets(extraSecrets));
    if (variants.length === 0) return value;
    const scrubStr = (s: string): string => {
      let out = s;
      for (const v of variants) if (out.includes(v)) out = out.split(v).join(REDACTED_SECRET_MARKER);
      return out;
    };
    const walk = (val: unknown): unknown => {
      if (typeof val === "string") return scrubStr(val);
      if (Array.isArray(val)) return val.map(walk);
      if (val instanceof Error) {
        const cleanErr = new Error(scrubStr(val.message));
        cleanErr.name = val.name;
        if (val.stack) cleanErr.stack = scrubStr(val.stack);
        return cleanErr;
      }
      if (val && typeof val === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) out[k] = walk(v);
        return out;
      }
      return val;
    };
    return walk(value) as T;
  }

  async executeGuarded<TResult>(
    toolName: string,
    rawArgs: Record<string, unknown>,
    executor: (resolvedArgs: Record<string, unknown>) => Promise<TResult> | TResult,
    ctx: Omit<SafetyBoundaryContext, "vault"> = {},
  ): Promise<{ decision: SafetyBoundaryDecision; result?: TResult }> {
    const decision = evaluateSafetyBoundary(toolName, rawArgs, { ...ctx, vault: this });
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
