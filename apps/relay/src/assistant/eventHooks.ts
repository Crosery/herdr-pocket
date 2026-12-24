/**
 * Layer 3C — Persistent Signed Inbound Webhooks & Edge-Triggered Condition Hooks.
 *
 * - Webhook signing secrets (256-bit) are AES-256-GCM sealed via `Sealer`; returned ONCE
 *   on creation and NEVER written to logs, chat history, list views, or LLM prompts.
 * - Inbound HTTP `POST /v1/assistant/webhooks/:hookId` verifies `X-Pocket-Signature-256`
 *   (`sha256=<hex>` HMAC-SHA256 + `crypto.timingSafeEqual`), optional `X-Pocket-Timestamp`
 *   replay window (`WEBHOOK_REPLAY_WINDOW_MS = 5 * 60_000`), and payload cap (`128 KiB`).
 * - Condition hooks persist `last_condition_met` in SQLite and edge-trigger strictly on
 *   `false -> true` transitions only.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import {
  ASSISTANT_FIVE_LAYER_LIMITS,
  WEBHOOK_REPLAY_WINDOW_MS,
  type AssistantConditionHookRecord,
  type AssistantConditionOperator,
  type AssistantWebhookRecord,
} from "@herdr-pocket/protocol";
import type { Sealer } from "./configstore.ts";
import { normalizeMailboxChannel, type MailboxEntry, type TurnMailbox } from "./turnMailbox.ts";

export { WEBHOOK_REPLAY_WINDOW_MS };

export const INBOUND_WEBHOOK_PATH_PREFIX = "/v1/assistant/webhooks/";
const HOOK_ID_RE = /^[a-z0-9][a-z0-9_-]{3,63}$/i;
const SIG_HEADER_RE = /^sha256=([0-9a-f]{64})$/i;
const VALID_OPERATORS = new Set<AssistantConditionOperator>(["gt", "gte", "lt", "lte", "eq", "neq", "contains", "matches"]);
const MAX_REGEX_PATTERN_CHARS = 160;
const MAX_PAYLOAD_PREVIEW_CHARS = 1_500;
const MAX_NAME_CHARS = 80;
const MAX_DESC_CHARS = 240;
const MAX_PROMPT_TEMPLATE_CHARS = 1_000;
const UNIX_SECONDS_EPOCH_BOUNDARY = 1e12;
const WEBHOOK_SECRET_BYTES = 32;

interface WebhookDbRow {
  hook_id: string; name: string; description: string | null; channel: string; enabled: number;
  sealed_secret: string; secret_hint: string; trigger_count: number;
  last_triggered_at: number | null; created_at: number; updated_at: number;
}
interface ConditionHookDbRow {
  hook_id: string; name: string; metric: string; operator: string; threshold_json: string;
  prompt_template: string; channel: string; enabled: number; last_condition_met: number;
  trigger_count: number; last_evaluated_at: number | null; last_triggered_at: number | null;
  created_at: number; updated_at: number;
}

export interface EventHooksStoreOptions {
  mailbox?: TurnMailbox;
  onWake?: (entry: MailboxEntry, source: "webhook" | "condition_hook", hookId: string) => void;
  now?: () => number;
}
export interface CreateWebhookInput { name: string; description?: string; channel?: string }
export interface CreateWebhookResult { webhook: AssistantWebhookRecord; secret: string }
export interface VerifyInboundWebhookInput {
  hookId: string; rawBody: Buffer; signatureHeader?: string; timestampHeader?: string; deliveryId?: string; contentType?: string;
}
export interface VerifyInboundWebhookResult {
  ok: boolean; status: number; code: string; message: string; hookId?: string; entryId?: string; deduplicated?: boolean;
}
export interface CreateConditionHookInput {
  name: string; metric: string; operator: AssistantConditionOperator;
  threshold: string | number | boolean; promptTemplate: string; channel?: string;
}
export interface ConditionEvaluationItem {
  hookId: string; name: string; metric: string; previousMet: boolean; currentMet: boolean; triggered: boolean; entryId?: string;
}

/** Computes canonical `X-Pocket-Signature-256` (`sha256=<hex>`) over raw body (bound to timestamp when supplied). */
export function signWebhookPayload(
  secret: string,
  body: string | Buffer,
  timestamp?: string | number,
): { signature: string; timestamp?: string } {
  const rawBuf = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const mac = createHmac("sha256", secret);
  if (timestamp !== undefined && String(timestamp).trim() !== "") {
    const tsStr = String(timestamp).trim();
    mac.update(`${tsStr}.`, "utf8");
    mac.update(rawBuf);
    return { signature: `sha256=${mac.digest("hex")}`, timestamp: tsStr };
  }
  mac.update(rawBuf);
  return { signature: `sha256=${mac.digest("hex")}` };
}

function parseTimestampMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{10,16}$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) return null;
  return num < UNIX_SECONDS_EPOCH_BOUNDARY ? num * 1000 : num;
}

function evaluateConditionPredicate(
  operator: AssistantConditionOperator,
  observed: string | number | boolean,
  threshold: string | number | boolean,
): boolean {
  switch (operator) {
    case "gt": return Number(observed) > Number(threshold);
    case "gte": return Number(observed) >= Number(threshold);
    case "lt": return Number(observed) < Number(threshold);
    case "lte": return Number(observed) <= Number(threshold);
    case "eq": return observed === threshold || String(observed) === String(threshold);
    case "neq": return observed !== threshold && String(observed) !== String(threshold);
    case "contains": return String(observed).toLowerCase().includes(String(threshold).toLowerCase());
    case "matches": {
      const pattern = String(threshold);
      if (!pattern || pattern.length > MAX_REGEX_PATTERN_CHARS) return false;
      try { return new RegExp(pattern, "i").test(String(observed)); } catch { return false; }
    }
    default: return false;
  }
}

function summarizeWebhookBody(rawBody: Buffer): string {
  const text = rawBody.toString("utf8").trim();
  if (!text) return "(空载荷)";
  try {
    const compact = JSON.stringify(JSON.parse(text) as unknown);
    return compact.length <= MAX_PAYLOAD_PREVIEW_CHARS ? compact : `${compact.slice(0, MAX_PAYLOAD_PREVIEW_CHARS - 1)}…`;
  } catch {
    return text.length <= MAX_PAYLOAD_PREVIEW_CHARS ? text : `${text.slice(0, MAX_PAYLOAD_PREVIEW_CHARS - 1)}…`;
  }
}

export class EventHooksStore {
  private readonly db: DatabaseSync;
  private readonly sealer: Sealer;
  private readonly mailbox?: TurnMailbox;
  private readonly onWake?: (entry: MailboxEntry, source: "webhook" | "condition_hook", hookId: string) => void;
  private readonly now: () => number;

  constructor(db: DatabaseSync, sealer: Sealer, opts: EventHooksStoreOptions = {}) {
    this.db = db;
    this.sealer = sealer;
    this.mailbox = opts.mailbox;
    this.onWake = opts.onWake;
    this.now = opts.now ?? (() => Date.now());
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS assistant_webhooks (
        hook_id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT, channel TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, sealed_secret TEXT NOT NULL, secret_hint TEXT NOT NULL,
        trigger_count INTEGER NOT NULL DEFAULT 0, last_triggered_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS assistant_condition_hooks (
        hook_id TEXT PRIMARY KEY, name TEXT NOT NULL, metric TEXT NOT NULL, operator TEXT NOT NULL,
        threshold_json TEXT NOT NULL, prompt_template TEXT NOT NULL, channel TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, last_condition_met INTEGER NOT NULL DEFAULT 0,
        trigger_count INTEGER NOT NULL DEFAULT 0, last_evaluated_at INTEGER, last_triggered_at INTEGER,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
    `);
  }

  private runImmediate<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = fn();
      this.db.exec("COMMIT");
      return res;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* ignore */ }
      throw err;
    }
  }

  private toWebhookRecord(row: WebhookDbRow): AssistantWebhookRecord {
    return {
      hookId: row.hook_id, name: row.name,
      ...(row.description ? { description: row.description } : {}),
      endpointPath: `${INBOUND_WEBHOOK_PATH_PREFIX}${row.hook_id}`,
      enabled: Boolean(row.enabled), channel: row.channel,
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      ...(typeof row.last_triggered_at === "number" ? { lastTriggeredAt: row.last_triggered_at } : {}),
      triggerCount: Number(row.trigger_count), secretHint: row.secret_hint,
    };
  }

  private toConditionRecord(row: ConditionHookDbRow): AssistantConditionHookRecord {
    let threshold: string | number | boolean = "";
    try { threshold = JSON.parse(row.threshold_json) as string | number | boolean; } catch { threshold = row.threshold_json; }
    return {
      hookId: row.hook_id, name: row.name, metric: row.metric,
      operator: row.operator as AssistantConditionOperator, threshold,
      promptTemplate: row.prompt_template, channel: row.channel, enabled: Boolean(row.enabled),
      lastConditionMet: Boolean(row.last_condition_met), triggerCount: Number(row.trigger_count),
      ...(typeof row.last_evaluated_at === "number" ? { lastEvaluatedAt: row.last_evaluated_at } : {}),
      ...(typeof row.last_triggered_at === "number" ? { lastTriggeredAt: row.last_triggered_at } : {}),
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    };
  }

  createWebhook(input: CreateWebhookInput): CreateWebhookResult {
    const name = typeof input?.name === "string" ? input.name.trim().slice(0, MAX_NAME_CHARS) : "";
    if (!name) throw new Error("Webhook 名称不能为空");
    const description = typeof input.description === "string" && input.description.trim() ? input.description.trim().slice(0, MAX_DESC_CHARS) : null;
    const channel = normalizeMailboxChannel(input.channel);
    const now = this.now();
    const hookId = `whk_${randomBytes(12).toString("hex")}`;
    const secret = `whsec_${randomBytes(WEBHOOK_SECRET_BYTES).toString("hex")}`;
    const sealedSecret = JSON.stringify(this.sealer.seal(secret));
    const secretHint = `...${secret.slice(-4)}`;

    const webhook = this.runImmediate(() => {
      const countRow = this.db.prepare("SELECT COUNT(*) AS n FROM assistant_webhooks").get() as { n: number };
      if (Number(countRow.n) >= ASSISTANT_FIVE_LAYER_LIMITS.maxWebhooks) {
        throw new Error(`入站 Webhook 数量已达上限（${ASSISTANT_FIVE_LAYER_LIMITS.maxWebhooks}）`);
      }
      this.db
        .prepare(
          `INSERT INTO assistant_webhooks
           (hook_id, name, description, channel, enabled, sealed_secret, secret_hint, trigger_count, last_triggered_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?, 0, NULL, ?, ?)`,
        )
        .run(hookId, name, description, channel, sealedSecret, secretHint, now, now);
      return this.toWebhookRecord(this.db.prepare("SELECT * FROM assistant_webhooks WHERE hook_id = ?").get(hookId) as unknown as WebhookDbRow);
    });
    return { webhook, secret };
  }

  listWebhooks(): AssistantWebhookRecord[] {
    const rows = this.db.prepare("SELECT * FROM assistant_webhooks ORDER BY created_at ASC").all() as unknown as WebhookDbRow[];
    return rows.map((r) => this.toWebhookRecord(r));
  }

  deleteWebhook(hookId: string): boolean {
    const id = typeof hookId === "string" ? hookId.trim() : "";
    if (!HOOK_ID_RE.test(id)) return false;
    return Number(this.db.prepare("DELETE FROM assistant_webhooks WHERE hook_id = ?").run(id).changes ?? 0) > 0;
  }

  verifyAndDispatchWebhook(input: VerifyInboundWebhookInput): VerifyInboundWebhookResult {
    const hookId = typeof input.hookId === "string" ? input.hookId.trim() : "";
    if (!HOOK_ID_RE.test(hookId)) return { ok: false, status: 404, code: "not_found", message: "未找到对应的入站 Webhook" };
    if (input.rawBody.byteLength > ASSISTANT_FIVE_LAYER_LIMITS.webhookMaxBodyBytes) {
      return { ok: false, status: 413, code: "payload_too_large", message: "Webhook 请求体超过体积上限" };
    }
    const sigHeader = typeof input.signatureHeader === "string" ? input.signatureHeader.trim() : "";
    const sigMatch = SIG_HEADER_RE.exec(sigHeader);
    if (!sigMatch) return { ok: false, status: 401, code: "missing_signature", message: "缺少或格式错误的 X-Pocket-Signature-256 签名头" };

    const row = this.db.prepare("SELECT * FROM assistant_webhooks WHERE hook_id = ?").get(hookId) as WebhookDbRow | undefined;
    if (!row) return { ok: false, status: 404, code: "not_found", message: "未找到对应的入站 Webhook" };
    if (!row.enabled) return { ok: false, status: 403, code: "hook_disabled", message: "该入站 Webhook 已停用" };

    let secret: string | undefined;
    try { secret = this.sealer.open(JSON.parse(row.sealed_secret) as { iv: string; tag: string; data: string }); } catch { secret = undefined; }
    if (!secret) return { ok: false, status: 403, code: "secret_unavailable", message: "Webhook 签名密钥无法解封" };

    const now = this.now();
    const rawTs = typeof input.timestampHeader === "string" && input.timestampHeader.trim() ? input.timestampHeader.trim() : undefined;
    if (rawTs !== undefined) {
      const tsMs = parseTimestampMs(rawTs);
      if (tsMs === null) return { ok: false, status: 401, code: "invalid_timestamp", message: "X-Pocket-Timestamp 格式无效" };
      if (Math.abs(now - tsMs) > WEBHOOK_REPLAY_WINDOW_MS) {
        return { ok: false, status: 403, code: "replay_rejected", message: "Webhook 请求时间戳超出防重放窗口，已拒收" };
      }
    }

    const expectedHex = signWebhookPayload(secret, input.rawBody, rawTs).signature.slice("sha256=".length);
    const providedBuf = Buffer.from(sigMatch[1]!.toLowerCase(), "hex");
    const expectedBuf = Buffer.from(expectedHex, "hex");
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      return { ok: false, status: 403, code: "invalid_signature", message: "Webhook HMAC-SHA256 签名校验失败" };
    }

    const nextCount = this.runImmediate(() => {
      const updated = Number(row.trigger_count) + 1;
      this.db.prepare("UPDATE assistant_webhooks SET trigger_count = ?, last_triggered_at = ?, updated_at = ? WHERE hook_id = ?").run(updated, now, now, hookId);
      return updated;
    });

    const text = `[入站 Webhook：${row.name}]（${hookId}）收到已验签事件：${summarizeWebhookBody(input.rawBody)}`;
    const saveHash = input.deliveryId?.trim()
      ? `webhook:${hookId}:${input.deliveryId.trim().slice(0, 64)}`
      : rawTs
        ? `webhook:${hookId}:${rawTs}:${expectedHex.slice(0, 24)}`
        : `webhook:${hookId}:seq:${nextCount}:${expectedHex.slice(0, 16)}`;

    let entryId: string | undefined;
    let deduplicated = false;
    if (this.mailbox) {
      const enq = this.mailbox.enqueue({
        channel: row.channel, text, saveHash,
        meta: { kind: "inbound_webhook", hookId, hookName: row.name, triggerCount: nextCount },
      });
      entryId = enq.entry.id;
      deduplicated = enq.deduplicated;
      if (!deduplicated) this.onWake?.(enq.entry, "webhook", hookId);
    }
    return { ok: true, status: 202, code: "accepted", message: "已验签接收并唤醒助理", hookId, entryId, deduplicated };
  }

  createConditionHook(input: CreateConditionHookInput): AssistantConditionHookRecord {
    const name = typeof input?.name === "string" ? input.name.trim().slice(0, MAX_NAME_CHARS) : "";
    const metric = typeof input?.metric === "string" ? input.metric.trim().slice(0, 80) : "";
    const promptTemplate = typeof input?.promptTemplate === "string" ? input.promptTemplate.trim().slice(0, MAX_PROMPT_TEMPLATE_CHARS) : "";
    if (!name || !metric || !promptTemplate) throw new Error("条件 Hook 需要提供 name、metric 和 promptTemplate");
    if (!VALID_OPERATORS.has(input.operator)) throw new Error(`不支持的条件比较符：${String(input.operator)}`);
    if (typeof input.threshold !== "string" && typeof input.threshold !== "number" && typeof input.threshold !== "boolean") {
      throw new Error("条件阈值必须是字符串、数字或布尔值");
    }
    const channel = normalizeMailboxChannel(input.channel);
    const now = this.now();
    const hookId = `chk_${randomBytes(10).toString("hex")}`;

    return this.runImmediate(() => {
      const countRow = this.db.prepare("SELECT COUNT(*) AS n FROM assistant_condition_hooks").get() as { n: number };
      if (Number(countRow.n) >= ASSISTANT_FIVE_LAYER_LIMITS.maxConditionHooks) {
        throw new Error(`条件触发 Hook 数量已达上限（${ASSISTANT_FIVE_LAYER_LIMITS.maxConditionHooks}）`);
      }
      this.db
        .prepare(
          `INSERT INTO assistant_condition_hooks
           (hook_id, name, metric, operator, threshold_json, prompt_template, channel, enabled, last_condition_met, trigger_count, last_evaluated_at, last_triggered_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 0, NULL, NULL, ?, ?)`,
        )
        .run(hookId, name, metric, input.operator, JSON.stringify(input.threshold), promptTemplate, channel, now, now);
      return this.toConditionRecord(this.db.prepare("SELECT * FROM assistant_condition_hooks WHERE hook_id = ?").get(hookId) as unknown as ConditionHookDbRow);
    });
  }

  listConditionHooks(): AssistantConditionHookRecord[] {
    const rows = this.db.prepare("SELECT * FROM assistant_condition_hooks ORDER BY created_at ASC").all() as unknown as ConditionHookDbRow[];
    return rows.map((r) => this.toConditionRecord(r));
  }

  deleteConditionHook(hookId: string): boolean {
    const id = typeof hookId === "string" ? hookId.trim() : "";
    if (!HOOK_ID_RE.test(id)) return false;
    return Number(this.db.prepare("DELETE FROM assistant_condition_hooks WHERE hook_id = ?").run(id).changes ?? 0) > 0;
  }

  /** Evaluates persisted condition hooks with strict rising-edge (`false -> true`) triggering. */
  evaluateConditionHooks(
    observations: Record<string, string | number | boolean>,
    opts: { hookId?: string; nowMs?: number } = {},
  ): ConditionEvaluationItem[] {
    const now = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : this.now();
    const rows = opts.hookId
      ? ([this.db.prepare("SELECT * FROM assistant_condition_hooks WHERE hook_id = ?").get(opts.hookId.trim())].filter(Boolean) as unknown as ConditionHookDbRow[])
      : (this.db.prepare("SELECT * FROM assistant_condition_hooks WHERE enabled = 1 ORDER BY created_at ASC").all() as unknown as ConditionHookDbRow[]);

    const results: ConditionEvaluationItem[] = [];
    const wakes: Array<{ hookId: string; channel: string; text: string; saveHash: string; itemIdx: number }> = [];

    this.runImmediate(() => {
      for (const row of rows) {
        if (!row.enabled || !Object.prototype.hasOwnProperty.call(observations, row.metric)) continue;
        const observed = observations[row.metric]!;
        const rec = this.toConditionRecord(row);
        const prevMet = rec.lastConditionMet;
        const currentMet = evaluateConditionPredicate(rec.operator, observed, rec.threshold);
        const edgeTriggered = !prevMet && currentMet;
        const nextCount = edgeTriggered ? rec.triggerCount + 1 : rec.triggerCount;
        const nextTriggeredAt = edgeTriggered ? now : rec.lastTriggeredAt ?? null;

        this.db
          .prepare("UPDATE assistant_condition_hooks SET last_condition_met = ?, trigger_count = ?, last_evaluated_at = ?, last_triggered_at = ?, updated_at = ? WHERE hook_id = ?")
          .run(currentMet ? 1 : 0, nextCount, now, nextTriggeredAt, now, rec.hookId);

        const itemIdx = results.length;
        results.push({ hookId: rec.hookId, name: rec.name, metric: rec.metric, previousMet: prevMet, currentMet, triggered: edgeTriggered });
        if (edgeTriggered) {
          const rendered = rec.promptTemplate
            .replace(/\{metric\}/g, rec.metric)
            .replace(/\{value\}/g, String(observed))
            .replace(/\{threshold\}/g, String(rec.threshold));
          wakes.push({ hookId: rec.hookId, channel: rec.channel, text: `[条件触发：${rec.name}] ${rendered}`, saveHash: `cond:${rec.hookId}:${nextCount}`, itemIdx });
        }
      }
    });

    for (const w of wakes) {
      if (this.mailbox) {
        const enq = this.mailbox.enqueue({ channel: w.channel, text: w.text, saveHash: w.saveHash, meta: { kind: "condition_hook", hookId: w.hookId } });
        results[w.itemIdx]!.entryId = enq.entry.id;
        if (!enq.deduplicated) this.onWake?.(enq.entry, "condition_hook", w.hookId);
      }
    }
    return results;
  }
}

/** HTTP handler helper mounted in `apps/relay/src/server.ts` for `POST /v1/assistant/webhooks/:hookId`. */
export async function handleInboundWebhookHttp(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  hooks: EventHooksStore,
  readBody: (req: IncomingMessage, maxBytes: number) => Promise<Buffer | null>,
): Promise<boolean> {
  if (!path.startsWith(INBOUND_WEBHOOK_PATH_PREFIX)) return false;
  const rawSuffix = path.slice(INBOUND_WEBHOOK_PATH_PREFIX.length);
  if (!rawSuffix || rawSuffix.includes("/")) return false;
  if (req.method !== "POST") {
    res.writeHead(405, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ code: "method_not_allowed", message: "仅支持 POST 请求" }));
    return true;
  }
  const rawBody = await readBody(req, ASSISTANT_FIVE_LAYER_LIMITS.webhookMaxBodyBytes);
  if (rawBody === null) {
    res.writeHead(413, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ code: "payload_too_large", message: "Webhook 请求体超过体积上限" }));
    return true;
  }
  const firstHdr = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
  const result = hooks.verifyAndDispatchWebhook({
    hookId: rawSuffix,
    rawBody,
    signatureHeader: firstHdr(req.headers[ASSISTANT_FIVE_LAYER_LIMITS.webhookSignatureHeader]),
    timestampHeader: firstHdr(req.headers[ASSISTANT_FIVE_LAYER_LIMITS.webhookTimestampHeader]),
    deliveryId: firstHdr(req.headers["x-pocket-delivery-id"]),
    contentType: firstHdr(req.headers["content-type"]),
  });
  res.writeHead(result.status, { "content-type": "application/json; charset=utf-8" });
  res.end(
    JSON.stringify(
      result.ok
        ? { accepted: true, hookId: result.hookId, entryId: result.entryId, deduplicated: result.deduplicated }
        : { code: result.code, message: result.message },
    ),
  );
  return true;
}
