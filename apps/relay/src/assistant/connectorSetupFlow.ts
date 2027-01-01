/**
 * Layer 3A Controller: In-Chat Inline Connector Setup Card + AES-256-GCM Vault
 * Direct Save + Deterministic Event-Driven Auto-Detection (`connector.ready`) &
 * Idempotent `TurnMailbox` Task Auto-Resume (zero polling / zero magic timeouts).
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  CONNECTOR_SETUP_TOOL_NAME, DYNAMIC_CONNECTOR_OWNED_TOOLS, connectorTemplateAllowsEndpoint,
  containsAnyPlaintextSecret, getConnectorQuickAuthMeta, getConnectorSetupTemplate, getUnlockedToolsForConnectorKind,
  hasUnsafeEndpointCredentials, isValidConnectorQuickAuthMode, isValidConnectorSetupId, maskSecretPreview, normalizeConnectorKind,
  redactSecretPatterns, resolveConnectorQrPlatform, resolveDefaultConnectorQuickAuthMode, sanitizeConnectorAuthScopesMode, sanitizeConnectorQrUrl,
  sanitizeConnectorSetupCard, sanitizeConnectorSetupFieldSpec,
  type AssistantConnectorConfig, type AssistantConnectorKind, type AssistantItem, type ConnectorReadyEvent,
  type ConnectorSetupCardPayload, type ConnectorSetupConfiguredVia, type ConnectorSetupFieldSpec,
  type ConnectorSetupQuickAuthMode, type ConnectorSetupSubmitPayload, type ConnectorSetupSubmitResult,
  type SocialProvisionAttemptView, type SocialQrPlatform,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import { ConfigError, type ConfigStore } from "./configstore.ts";
import { executeDynamicConnectorTool, type ImCredentialVerifyResult } from "./connectorDynamicExecutor.ts";
import { FEISHU_USER_DYNAMIC_TOOL_CATALOG, executeFeishuUserDynamicTool, type FeishuUserBridgeAdapter } from "./feishuUserIdentity.ts";
import type { ConnectorTester } from "./connectorTest.ts";
import type { ToolDef } from "./llmTypes.ts";
import type { LookupFn } from "./publicWeb.ts";
import type { TurnMailbox } from "./turnMailbox.ts";

export type { ImCredentialVerifyResult };

const SETUP_LEDGER_SETTING_KEY = "assistant.connector_setup_cards";
const MAX_PERSISTED_SETUP_RECORDS = 120;
const RESUME_HASH_PREFIX = "connector_resume:";
const QR_PREWARM_WAIT_MS = 3_500;
const IM_CONNECTOR_KINDS = new Set<AssistantConnectorKind>(["feishu", "wechat", "wecom", "dingtalk", "qq"]);

export interface PersistedConnectorSetupRecord {
  setupId: string; itemId: string; connectorKind: AssistantConnectorKind; connectorId?: string; resumeTask?: string;
  status: ConnectorSetupCardPayload["status"]; createdAt: number; updatedAt: number; connectedAt?: number;
  configuredVia?: ConnectorSetupConfiguredVia; resumedAt?: number; resumeMailboxId?: string;
}

export interface ConnectorSetupFlowDeps {
  store: Store; config: ConfigStore; connectorTester: ConnectorTester; turnMailbox: TurnMailbox; now?: () => number;
  getItemById: (id: string) => AssistantItem | undefined; upsertItem: (item: AssistantItem) => AssistantItem;
  broadcastConnectorReady: (event: ConnectorReadyEvent, item?: AssistantItem) => void;
  onConfigMutated: (by: string, reason: string) => void; onWakeMainMailbox: () => void;
  verifyImCredentials?: (kind: AssistantConnectorKind, values: Record<string, string>, secrets: Record<string, string>, existingConnectorId?: string) => Promise<ImCredentialVerifyResult | null>;
  prewarmQrProvision?: (platform: SocialQrPlatform, actor: string, waitMs: number) => Promise<SocialProvisionAttemptView | null>;
  cancelQrProvision?: (attemptId: string) => void;
  prewarmQuickAuth?: (kind: AssistantConnectorKind, actor: string, waitMs: number) => Promise<{ attemptId?: string; actionLabel?: string; url?: string; userCode?: string; expiresAt?: number } | null>;
  cancelQuickAuth?: (attemptId: string) => void;
  getFeishuBridge?: () => FeishuUserBridgeAdapter | null; dynamicFetch?: typeof fetch; dynamicLookup?: LookupFn;
}

const dynDef = (name: string, description: string, actions: readonly string[], extra: Record<string, unknown> = {}): ToolDef => ({
  name,
  description,
  input_schema: {
    type: "object",
    properties: { action: { type: "string", enum: [...actions] }, connectorId: { type: "string" }, ...extra },
    required: ["action"],
  },
});

const DYNAMIC_TOOL_CATALOG: Readonly<Record<string, ToolDef>> = {
  connector_github_api: dynDef(
    "connector_github_api",
    "使用保险库已加密的 GitHub 令牌执行只读仓库/Issue/PR 查询（凭据仅在中继运行时注入，永不回显明文）。",
    ["status", "list_issues", "list_prs", "get_repo"],
    { repo: { type: "string", description: "owner/repo 格式仓库名" }, state: { type: "string", enum: ["open", "closed", "all"] } },
  ),
  connector_email_bridge: dynDef(
    "connector_email_bridge",
    "查看已接入电子邮箱通道状态（暂不支持直接拉取正文或代发邮件）。",
    ["status", "check_inbox", "draft"],
    { query: { type: "string" } },
  ),
  connector_calendar_sync: dynDef(
    "connector_calendar_sync",
    "读取已接入外部日历通道状态或只读拉取外部日历日程。",
    ["status", "list_events"],
    { date: { type: "string" } },
  ),
  connector_webhook_dispatch: dynDef(
    "connector_webhook_dispatch",
    "查看已接入 Webhook 通道状态或向已配置目标发送受控 JSON Webhook 通知（敏感签名密钥仅在中继运行时使用）。",
    ["status", "describe", "send"],
    {
      text: { type: "string", description: "发送通知时的纯文本摘要" },
      event: { type: "string", description: "可选事件名，默认 assistant.message" },
      payload: { type: "object", description: "可选结构化 JSON 载荷" },
    },
  ),
  connector_rss_read: dynDef("connector_rss_read", "读取已接入 RSS 订阅源的最新条目。", ["status", "describe", "fetch"]),
  connector_custom_api: dynDef(
    "connector_custom_api",
    "查看已接入外部 API 通道状态并使用保险库加密凭据发起受控只读 GET 查询。",
    ["status", "describe", "get"],
    { path: { type: "string", description: "可选安全相对子路径，如 /summary" } },
  ),
  ...FEISHU_USER_DYNAMIC_TOOL_CATALOG,
};

export function isDynamicConnectorToolName(name: string): boolean {
  return DYNAMIC_CONNECTOR_OWNED_TOOLS.has(name);
}

export function resolveDynamicConnectorToolDefs(unlockedTools: ReadonlySet<string>): ToolDef[] {
  const out: ToolDef[] = [];
  for (const name of unlockedTools) {
    if (Object.hasOwn(DYNAMIC_TOOL_CATALOG, name)) out.push(DYNAMIC_TOOL_CATALOG[name]!);
  }
  return out;
}

export function isConnectorConfiguredAndConnected(conn: AssistantConnectorConfig, hasVaultSecret: boolean): boolean {
  if (!conn.enabled) return false;
  if (conn.lastTestOk === false && conn.liveState !== "connected") return false;
  if (conn.lastTestOk === true || conn.liveState === "connected") return true;
  if (hasVaultSecret) return true;
  return Boolean(conn.endpoint?.trim());
}

function normalizeStringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = Object.create(null);
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      const cleanKey = k.trim().slice(0, 48);
      if (cleanKey && cleanKey !== "__proto__" && cleanKey !== "constructor" && cleanKey !== "prototype") {
        out[cleanKey] = v.trim();
      }
    }
  }
  return out;
}

function buildSafeAccountHint(kind: AssistantConnectorKind, values: Record<string, string>, secrets: Record<string, string>): string | undefined {
  const plain = values.email || values.appId || values.botId || values.clientId || values.username || values.chatId || "";
  if (plain) return plain.slice(0, 120);
  if (values.endpoint) {
    try { return new URL(values.endpoint).host.slice(0, 120); } catch { /* ignore */ }
  }
  const masked = maskSecretPreview(Object.values(secrets).find((v) => v.length > 0));
  return masked ? `${kind} (${masked})` : undefined;
}

function buildSafeResumePrompt(opts: {
  resumeTask: string;
  connector: AssistantConnectorConfig;
  unlockedTools: readonly string[];
  configuredVia: ConnectorSetupConfiguredVia;
}): string {
  const viaLabel = opts.configuredVia === "inline_card" ? "对话内联卡片" : "设置页";
  const toolsSummary = opts.unlockedTools.length ? `，已解锁能力：${opts.unlockedTools.join("、")}` : "";
  return `[系统事件：外部连接已就绪（${opts.connector.label} / ${opts.connector.kind}，来源：${viaLabel}${toolsSummary}）]\n请直接继续并完成用户此前的原始请求，无需再要求用户重复说明：${opts.resumeTask}`;
}

export class ConnectorSetupFlow {
  private readonly deps: ConnectorSetupFlowDeps;
  private readonly now: () => number;
  private readonly inFlightInlineContext = new Map<string, { setupId: string; configuredVia: ConnectorSetupConfiguredVia; deferWake: boolean; pendingWake: boolean }>();
  private readonly inFlightSetupSubmits = new Set<string>();
  private readonly inFlightResumes = new Set<string>();
  private readonly emittedEventsBySetup = new Map<string, ConnectorReadyEvent>();
  private readonly activeExternalConnects = new Set<string>();
  private readonly prewarmedAttempts = new Map<string, string>();
  private readonly prewarmTimers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;
  private unsubscribeConfig?: () => void;

  constructor(deps: ConnectorSetupFlowDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.unsubscribeConfig = this.deps.config.onConnectorConnected((transitions) => {
      for (const t of transitions) {
        if (this.activeExternalConnects.has(t.connector.id)) continue;
        const inlineCtx = this.inFlightInlineContext.get(t.connector.id);
        this.emitConnectorReady({
          connector: t.connector,
          configuredVia: inlineCtx?.configuredVia ?? (t.by === "inline_card" ? "inline_card" : "other_device"),
          targetSetupId: inlineCtx?.setupId,
          deferWake: Boolean(inlineCtx?.deferWake),
          scheduleMicrotaskWake: !inlineCtx,
        });
      }
    });
  }

  beginExternalConnect(connectorId: string): void {
    this.activeExternalConnects.add(connectorId);
  }

  endExternalConnect(connectorId: string): void {
    this.activeExternalConnects.delete(connectorId);
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeConfig?.();
    this.unsubscribeConfig = undefined;
    for (const timer of this.prewarmTimers) clearTimeout(timer);
    this.prewarmTimers.clear();
    for (const attemptId of this.prewarmedAttempts.values()) {
      if (attemptId.startsWith("cqa_")) this.deps.cancelQuickAuth?.(attemptId);
      else this.deps.cancelQrProvision?.(attemptId);
    }
    this.prewarmedAttempts.clear();
  }

  private loadLedger(): Record<string, PersistedConnectorSetupRecord> {
    const raw = this.deps.store.getSetting<Record<string, PersistedConnectorSetupRecord>>(SETUP_LEDGER_SETTING_KEY);
    const out: Record<string, PersistedConnectorSetupRecord> = Object.create(null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
      if (isValidConnectorSetupId(k) && v && typeof v === "object") out[k] = v;
    }
    return out;
  }

  private saveLedger(ledger: Record<string, PersistedConnectorSetupRecord>): void {
    const entries = Object.entries(ledger).filter(([k]) => isValidConnectorSetupId(k));
    if (entries.length > MAX_PERSISTED_SETUP_RECORDS) {
      entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
      this.deps.store.putSetting(SETUP_LEDGER_SETTING_KEY, Object.fromEntries(entries.slice(0, MAX_PERSISTED_SETUP_RECORDS)));
      return;
    }
    this.deps.store.putSetting(SETUP_LEDGER_SETTING_KEY, Object.fromEntries(entries));
  }

  listSetupRecords(): PersistedConnectorSetupRecord[] {
    return Object.values(this.loadLedger()).sort((a, b) => a.createdAt - b.createdAt);
  }

  getUnlockedConnectorToolNames(): Set<string> {
    const out = new Set<string>();
    for (const conn of this.deps.config.effective().connectors) {
      if (!isConnectorConfiguredAndConnected(conn, this.deps.config.hasConnectorVaultSecret(conn.id))) continue;
      for (const tool of getUnlockedToolsForConnectorKind(conn.kind)) out.add(tool);
    }
    return out;
  }

  /** Executes `connector_request_setup`: persists & broadcasts an inline setup card (zero secrets), pre-warms IM QR URLs, and arms auto-resume. */
  requestSetup(rawInput: Record<string, unknown>, ctx: { fallbackResumeTask?: string } = {}): {
    alreadyConnected?: boolean;
    setupId?: string;
    item?: AssistantItem;
    card?: ConnectorSetupCardPayload;
    prewarmPromise?: Promise<ConnectorSetupCardPayload | undefined>;
    out: string;
    step: string;
  } {
    const kind = normalizeConnectorKind(rawInput.connectorKind ?? rawInput.kind ?? rawInput.connector_kind);
    if (!kind) {
      return {
        out: "不支持的连接类型，请使用 github、email、calendar、feishu、wecom、dingtalk、qq、wechat、webhook、rss 或 custom_api。",
        step: "检查外部连接类型",
      };
    }

    const template = getConnectorSetupTemplate(kind);
    const existingConnected = this.deps.config
      .effective()
      .connectors.find((c) => c.kind === kind && isConnectorConfiguredAndConnected(c, this.deps.config.hasConnectorVaultSecret(c.id)));
    if (existingConnected && rawInput.force !== true) {
      const unlocked = getUnlockedToolsForConnectorKind(kind);
      return {
        alreadyConnected: true,
        out: `「${existingConnected.label}」（${kind}）已连接可用，已解锁能力：${unlocked.join("、")}。请直接继续执行任务，无需重复下发接入卡片。`,
        step: `已就绪 · ${existingConnected.label}`,
      };
    }

    const now = this.now();
    const setupId = `csetup_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const itemId = `item-${setupId}`;
    const customFieldsRaw = Array.isArray(rawInput.fields) ? rawInput.fields : null;
    const fields: ConnectorSetupFieldSpec[] = customFieldsRaw?.length
      ? customFieldsRaw
          .filter((f): f is ConnectorSetupFieldSpec => Boolean(f && typeof f === "object"))
          .map((f) => sanitizeConnectorSetupFieldSpec(f))
          .filter((f) => f.key.length > 0 && f.label.length > 0)
      : template.fields.map((f) => ({ ...f, ...(f.options ? { options: f.options.map((o) => ({ ...o })) } : {}) }));
    const requiredPermissions = Array.isArray(rawInput.requiredPermissions)
      ? rawInput.requiredPermissions.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [...template.requiredPermissions];
    const quickAuthRaw = rawInput.quickAuthMode ?? rawInput.quick_auth_mode;
    const quickAuthMode: ConnectorSetupQuickAuthMode =
      isValidConnectorQuickAuthMode(quickAuthRaw) ? quickAuthRaw : resolveDefaultConnectorQuickAuthMode(kind);
    const qaMeta = getConnectorQuickAuthMeta(kind);
    const qrPlatform = resolveConnectorQrPlatform(rawInput.qrPlatform ?? rawInput.qr_platform ?? template.qrPlatform ?? (quickAuthMode === "qr" ? kind : undefined));
    const authScopesMode = sanitizeConnectorAuthScopesMode(rawInput.authScopesMode ?? rawInput.auth_scopes_mode) ?? template.authScopesMode;
    const resumeTaskRaw =
      (typeof rawInput.resumeTask === "string" && rawInput.resumeTask.trim()) ||
      (typeof rawInput.resume_task === "string" && rawInput.resume_task.trim()) ||
      (ctx.fallbackResumeTask ?? "").trim();

    const card = sanitizeConnectorSetupCard({
      setupId,
      connectorKind: kind,
      ...(typeof rawInput.connectorId === "string" && rawInput.connectorId.trim() ? { connectorId: rawInput.connectorId.trim() } : {}),
      title: typeof rawInput.title === "string" && rawInput.title.trim() ? rawInput.title.trim() : template.title,
      reason: typeof rawInput.reason === "string" && rawInput.reason.trim() ? rawInput.reason.trim() : template.defaultReason,
      requiredPermissions: requiredPermissions.length ? requiredPermissions : [...template.requiredPermissions],
      fields: fields.length ? fields : template.fields.map((f) => ({ ...f })),
      quickAuthMode,
      quickAuthActionLabel: typeof rawInput.quickAuthActionLabel === "string" && rawInput.quickAuthActionLabel.trim() ? rawInput.quickAuthActionLabel : qaMeta.quickAuthActionLabel,
      ...(typeof rawInput.quickAuthUrl === "string" ? { quickAuthUrl: rawInput.quickAuthUrl } : qaMeta.quickAuthUrl ? { quickAuthUrl: qaMeta.quickAuthUrl } : {}),
      ...(typeof rawInput.deviceUserCode === "string" ? { deviceUserCode: rawInput.deviceUserCode } : {}),
      ...(qaMeta.quickAuthPresets?.length ? { quickAuthPresets: qaMeta.quickAuthPresets } : {}),
      ...(typeof rawInput.quickAuthAttemptId === "string" ? { quickAuthAttemptId: rawInput.quickAuthAttemptId } : {}),
      ...(typeof rawInput.quickAuthExpiresAt === "number" ? { quickAuthExpiresAt: rawInput.quickAuthExpiresAt } : {}),
      ...(qrPlatform ? { qrPlatform } : {}),
      ...(typeof rawInput.provisionAttemptId === "string" ? { provisionAttemptId: rawInput.provisionAttemptId } : {}),
      ...(typeof rawInput.qrUrl === "string" ? { qrUrl: rawInput.qrUrl } : {}),
      ...(typeof rawInput.qrExpiresAt === "number" ? { qrExpiresAt: rawInput.qrExpiresAt } : {}),
      ...(authScopesMode ? { authScopesMode } : {}),
      ...(template.supportsUserOAuth ? { supportsUserOAuth: true } : {}),
      status: "pending",
      createdAt: now,
      ...(resumeTaskRaw ? { resumeTask: resumeTaskRaw } : {}),
    });

    const item = this.deps.upsertItem({ id: itemId, ts: now, role: "assistant", text: "", via: "text", connectorSetupCard: card });
    const ledger = this.loadLedger();
    ledger[setupId] = {
      setupId, itemId: item.id, connectorKind: kind, ...(card.connectorId ? { connectorId: card.connectorId } : {}),
      ...(card.resumeTask ? { resumeTask: card.resumeTask } : {}), status: "pending", createdAt: now, updatedAt: now,
    };
    this.saveLedger(ledger);
    const prewarmPromise =
      quickAuthMode === "qr" && qrPlatform && !card.qrUrl && this.deps.prewarmQrProvision
        ? this.prewarmCardQr(setupId, item.id, qrPlatform) : undefined;
    return {
      setupId, item, card, ...(prewarmPromise ? { prewarmPromise } : {}),
      out: quickAuthMode === "qr"
        ? `已在对话中向用户展示「${card.title}」一键授权与扫码接入卡片（setupId=${setupId}，status=pending）。用户点击授权或扫码确认后，系统会自动解锁能力并续跑原任务，请简短告知用户直接点卡片按钮或扫码完成即可。`
        : `已在对话中向用户展示「${card.title}」一键快捷接入卡片（setupId=${setupId}，status=pending）。用户点击按钮完成接入后，系统会自动解锁能力并续跑原任务，请简短告知用户直接在卡片中一键完成即可。`,
      step: `已发接入卡 · ${card.title}`,
    };
  }

  /** Awaits bounded QR or Quick-Auth pre-warming BEFORE broadcasting frame-0 so viewers immediately receive actionable 1-click metadata. */
  async requestSetupReady(rawInput: Record<string, unknown>, ctx: { fallbackResumeTask?: string } = {}) {
    const kind = normalizeConnectorKind(rawInput.connectorKind ?? rawInput.kind ?? rawInput.connector_kind);
    const tpl = kind ? getConnectorSetupTemplate(kind) : undefined;
    const quickAuthRaw = rawInput.quickAuthMode ?? rawInput.quick_auth_mode;
    const quickAuthMode: ConnectorSetupQuickAuthMode | undefined =
      isValidConnectorQuickAuthMode(quickAuthRaw) ? quickAuthRaw : (kind ? resolveDefaultConnectorQuickAuthMode(kind) : undefined);
    const qrPlatform = resolveConnectorQrPlatform(rawInput.qrPlatform ?? rawInput.qr_platform ?? tpl?.qrPlatform ?? (quickAuthMode === "qr" ? kind : undefined));
    const alreadyConnected = Boolean(kind && rawInput.force !== true && this.deps.config.effective().connectors.some((c) => c.kind === kind && isConnectorConfiguredAndConnected(c, this.deps.config.hasConnectorVaultSecret(c.id))));
    let prewarmedView: SocialProvisionAttemptView | null = null;
    let quickPrewarm: { attemptId?: string; actionLabel?: string; url?: string; userCode?: string; expiresAt?: number } | null = null;
    if (!this.disposed && !alreadyConnected && quickAuthMode === "qr" && qrPlatform && typeof rawInput.qrUrl !== "string" && this.deps.prewarmQrProvision) {
      prewarmedView = await this.racePrewarmQr(qrPlatform);
    } else if (!this.disposed && !alreadyConnected && kind && quickAuthMode === "device_flow" && typeof rawInput.quickAuthAttemptId !== "string" && this.deps.prewarmQuickAuth) {
      quickPrewarm = await this.deps.prewarmQuickAuth(kind, "connector_setup_card", QR_PREWARM_WAIT_MS).catch(() => null);
    }
    const safeQrUrl = prewarmedView?.id && qrPlatform ? sanitizeConnectorQrUrl(prewarmedView.qrUrl, qrPlatform) : undefined;
    const enrichedInput = prewarmedView?.id && safeQrUrl
      ? { ...rawInput, provisionAttemptId: prewarmedView.id, qrUrl: safeQrUrl, ...(typeof prewarmedView.expiresAt === "number" ? { qrExpiresAt: prewarmedView.expiresAt } : {}) }
      : quickPrewarm
        ? { ...rawInput, ...(quickPrewarm.actionLabel ? { quickAuthActionLabel: quickPrewarm.actionLabel } : {}), ...(quickPrewarm.url ? { quickAuthUrl: quickPrewarm.url } : {}), ...(quickPrewarm.userCode ? { deviceUserCode: quickPrewarm.userCode } : {}), ...(quickPrewarm.attemptId ? { quickAuthAttemptId: quickPrewarm.attemptId } : {}), ...(typeof quickPrewarm.expiresAt === "number" ? { quickAuthExpiresAt: quickPrewarm.expiresAt } : {}) }
        : rawInput;
    const res = this.requestSetup(enrichedInput, ctx);
    if (prewarmedView?.id && safeQrUrl) {
      if (res.setupId && !res.alreadyConnected && !this.disposed) this.prewarmedAttempts.set(res.setupId, prewarmedView.id);
      else this.deps.cancelQrProvision?.(prewarmedView.id);
    } else if (quickPrewarm?.attemptId) {
      if (res.setupId && !res.alreadyConnected && !this.disposed) this.prewarmedAttempts.set(res.setupId, quickPrewarm.attemptId);
      else this.deps.cancelQuickAuth?.(quickPrewarm.attemptId);
    } else if (res.prewarmPromise) {
      const updatedCard = await res.prewarmPromise;
      if (updatedCard && res.item) {
        const latest = this.deps.getItemById(res.item.id) ?? { ...res.item, connectorSetupCard: updatedCard };
        return { ...res, item: latest, card: latest.connectorSetupCard ?? updatedCard };
      }
    }
    return res;
  }

  private async racePrewarmQr(platform: SocialQrPlatform): Promise<SocialProvisionAttemptView | null> {
    if (this.disposed || !this.deps.prewarmQrProvision) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.deps.prewarmQrProvision(platform, "connector_setup_card", QR_PREWARM_WAIT_MS).catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), QR_PREWARM_WAIT_MS);
          timer.unref?.();
          this.prewarmTimers.add(timer);
        }),
      ]);
    } finally {
      if (timer) { clearTimeout(timer); this.prewarmTimers.delete(timer); }
    }
  }

  private async prewarmCardQr(setupId: string, itemId: string, platform: SocialQrPlatform): Promise<ConnectorSetupCardPayload | undefined> {
    const view = await this.racePrewarmQr(platform);
    if (this.disposed || !view?.id) return undefined;
    const safeQrUrl = sanitizeConnectorQrUrl(view.qrUrl, platform);
    const curItem = this.deps.getItemById(itemId);
    const curCard = curItem?.connectorSetupCard;
    if (!curItem || !curCard || curCard.status !== "pending") { this.deps.cancelQrProvision?.(view.id); return undefined; }
    if (!safeQrUrl) return undefined;
    const nextCard = sanitizeConnectorSetupCard({
      ...curCard, provisionAttemptId: view.id, qrUrl: safeQrUrl,
      ...(typeof view.expiresAt === "number" ? { qrExpiresAt: view.expiresAt } : {}),
    });
    this.prewarmedAttempts.set(setupId, view.id);
    this.deps.upsertItem({ ...curItem, connectorSetupCard: nextCard });
    return nextCard;
  }

  /** Deterministically marks matching pending setup cards ready after external QR / OAuth completion (strictly idempotent). */
  notifyExternalConnectorReady(
    kind: AssistantConnectorKind,
    connectorId: string,
    label?: string,
    opts: { configuredVia?: ConnectorSetupConfiguredVia; targetSetupId?: string; accountHint?: string; sourceAttemptId?: string; webhookUrl?: string } = {},
  ): ConnectorReadyEvent {
    const existing = this.deps.config.effective().connectors.find((c) => c.id === connectorId);
    const connector: AssistantConnectorConfig = existing ?? {
      id: connectorId, kind, role: IM_CONNECTOR_KINDS.has(kind) ? "im" : "subscription",
      label: label?.trim() || getConnectorSetupTemplate(kind).title.replace(/^接入\s*/, "") || kind,
      enabled: true, lastTestOk: true, ...(opts.accountHint ? { accountHint: opts.accountHint } : {}),
    };
    return this.emitConnectorReady({
      connector,
      configuredVia: opts.configuredVia ?? "inline_card",
      ...(opts.targetSetupId ? { targetSetupId: opts.targetSetupId } : {}),
      ...(opts.sourceAttemptId ? { sourceAttemptId: opts.sourceAttemptId } : {}),
      ...(opts.webhookUrl ? { webhookUrl: opts.webhookUrl } : {}),
    });
  }

  /** Handles `POST /v1/assistant/connectors/setup-card`: validates, verifies, atomically seals/saves, syncs, and resumes. */
  async submitSetupCard(raw: unknown, actor: string): Promise<ConnectorSetupSubmitResult> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, setupId: "", status: "failed", message: "请求体格式无效" };
    }
    const input = raw as Partial<ConnectorSetupSubmitPayload> & Record<string, unknown>;
    const rawSetupId = typeof input.setupId === "string" ? input.setupId.trim() : "";
    if (!isValidConnectorSetupId(rawSetupId)) {
      return { ok: false, setupId: "", status: "failed", message: "接入卡片标识格式无效" };
    }
    const setupId = rawSetupId;

    const ledger = this.loadLedger();
    const record = Object.hasOwn(ledger, setupId) ? ledger[setupId] : undefined;
    const existingItem = record ? this.deps.getItemById(record.itemId) : undefined;
    const existingCard = existingItem?.connectorSetupCard;
    const kind = record?.connectorKind ?? existingCard?.connectorKind ?? normalizeConnectorKind(input.connectorKind);
    if (!kind) return { ok: false, setupId, status: "failed", message: "未找到对应的接入卡片记录" };

    if (record?.status === "connected" && existingCard?.status === "connected") {
      const existingConn = record.connectorId ? this.deps.config.effective().connectors.find((c) => c.id === record.connectorId) : undefined;
      return {
        ok: true,
        setupId,
        status: "connected",
        message: existingCard.statusMessage || "已连接，正在继续之前的任务",
        ...(existingConn ? { connector: existingConn } : {}),
        card: existingCard,
        ...(this.emittedEventsBySetup.get(setupId) ? { readyEvent: this.emittedEventsBySetup.get(setupId) } : {}),
        resumed: Boolean(record.resumedAt),
      };
    }
    if (this.inFlightSetupSubmits.has(setupId)) {
      return { ok: false, setupId, status: "pending", message: "正在校验连接中，请稍候，无需重复提交", ...(existingCard ? { card: existingCard } : {}) };
    }

    this.inFlightSetupSubmits.add(setupId);
    const values = normalizeStringRecord(input.values);
    const secrets = normalizeStringRecord(input.secrets);
    const template = getConnectorSetupTemplate(kind);
    const fieldSpecs = existingCard?.fields?.length ? existingCard.fields : template.fields;

    for (const field of fieldSpecs) {
      if (field.secret && Object.hasOwn(values, field.key)) {
        if (!secrets[field.key] && values[field.key]) secrets[field.key] = values[field.key]!;
        delete values[field.key];
      }
    }
    const allPlainSecrets = Object.values(secrets).filter((s) => s.length > 0);

    const failCard = (rawMessage: string): ConnectorSetupSubmitResult => {
      const safeMessage = redactSecretPatterns(rawMessage, allPlainSecrets).trim() || "连通性校验未通过，请核对后重试";
      const qaMeta = getConnectorQuickAuthMeta(kind);
      const nextCard = sanitizeConnectorSetupCard(
        existingCard
          ? { ...existingCard, status: "failed", statusMessage: safeMessage }
          : {
              setupId, connectorKind: kind, title: template.title, reason: template.defaultReason,
              requiredPermissions: [...template.requiredPermissions], fields: template.fields.map((f) => ({ ...f })),
              quickAuthMode: resolveDefaultConnectorQuickAuthMode(kind), quickAuthActionLabel: qaMeta.quickAuthActionLabel,
              ...(qaMeta.quickAuthUrl ? { quickAuthUrl: qaMeta.quickAuthUrl } : {}),
              ...(qaMeta.quickAuthPresets?.length ? { quickAuthPresets: qaMeta.quickAuthPresets } : {}),
              status: "failed", statusMessage: safeMessage,
            },
        allPlainSecrets,
      );
      if (existingItem) this.deps.upsertItem({ ...existingItem, connectorSetupCard: nextCard });
      if (record) {
        const curLedger = this.loadLedger();
        if (Object.hasOwn(curLedger, setupId)) {
          curLedger[setupId] = { ...curLedger[setupId]!, status: "failed", updatedAt: this.now() };
          this.saveLedger(curLedger);
        }
      }
      return { ok: false, setupId, status: "failed", message: safeMessage, card: nextCard };
    };

    try {
      // 1. Validate required fields and reject unsafe/unauthorized endpoint injections.
      for (const field of fieldSpecs) {
        if (!field.required) continue;
        if (!(field.secret ? secrets[field.key] : values[field.key])) return failCard(`请先填写「${field.label}」`);
      }
      if (values.endpoint) {
        if (!connectorTemplateAllowsEndpoint(kind)) {
          delete values.endpoint;
        } else {
          const epCheck = hasUnsafeEndpointCredentials(values.endpoint);
          if (epCheck.unsafe) return failCard(epCheck.reason || "连接地址不能包含敏感凭据");
        }
      }

      const customLabel =
        typeof input.label === "string" && input.label.trim()
          ? input.label.trim().slice(0, 64)
          : template.title.replace(/^接入\s*/, "") || kind;
      const effPre = this.deps.config.effective();
      const existingConnectors = effPre.connectors ?? [];
      const reqConnId = (typeof input.connectorId === "string" && input.connectorId.trim()) || record?.connectorId || existingCard?.connectorId || "";
      const matchPreIdx = existingConnectors.findIndex(
        (c) => (reqConnId && c.id === reqConnId) || (c.kind === kind && (!values.endpoint || c.endpoint === values.endpoint)),
      );
      const preConnectorId = matchPreIdx >= 0 ? existingConnectors[matchPreIdx]!.id : undefined;

      // 2. Live non-destructive verification (5-IM bridges OR ConnectorTester).
      const imVerified = this.deps.verifyImCredentials
        ? await this.deps.verifyImCredentials(kind, values, secrets, preConnectorId)
        : null;
      let resolvedEndpoint = connectorTemplateAllowsEndpoint(kind) ? (values.endpoint || undefined) : undefined;
      let resolvedAccountHint = buildSafeAccountHint(kind, values, secrets);
      let resolvedLabel = customLabel;
      let testOk: boolean;
      let testMessage: string;

      if (imVerified) {
        testOk = imVerified.ok;
        testMessage = imVerified.message;
        resolvedEndpoint = imVerified.endpoint ?? resolvedEndpoint;
        resolvedAccountHint = imVerified.accountHint ?? resolvedAccountHint;
        resolvedLabel = imVerified.label ?? resolvedLabel;
      } else {
        const probeTarget = kind === "email" && !resolvedEndpoint && values.email ? values.email : resolvedEndpoint;
        const checkRes = await this.deps.connectorTester.check({
          kind, label: customLabel, ...(probeTarget ? { endpoint: probeTarget } : {}), values, secrets,
        });
        testOk = checkRes.ok;
        testMessage = checkRes.message;
      }
      if (!testOk) return failCard(testMessage || "连通性校验失败，请检查凭据或地址后重试");

      // 3. Atomically seal secrets in AES-256-GCM vault + save config with rollback on failure.
      const eff = this.deps.config.effective();
      const curConnectors = eff.connectors ?? [];
      const matchIdx = curConnectors.findIndex(
        (c) => (reqConnId && c.id === reqConnId) || (c.kind === kind && (!resolvedEndpoint || c.endpoint === resolvedEndpoint)),
      );
      const connectorId = (matchIdx >= 0 ? curConnectors[matchIdx]!.id : undefined) ?? `conn_${kind}_${randomBytes(4).toString("hex")}`;

      const prevImSecret = this.deps.config.getConnectorSecret(connectorId);
      const prevGenericSecret = this.deps.config.openGenericConnectorSecret(connectorId);
      let wroteImSecret = false;
      let wroteGenericSecret = false;

      const rollbackSecrets = () => {
        if (!wroteImSecret && !wroteGenericSecret) return;
        this.deps.config.deleteConnectorSecret(connectorId);
        if (prevImSecret) this.deps.config.setConnectorSecret(connectorId, prevImSecret, actor);
        if (prevGenericSecret) {
          this.deps.config.sealGenericConnectorSecret(connectorId, prevGenericSecret.kind, prevGenericSecret.secrets, actor);
        }
      };

      const now = this.now();
      const nextConnector: AssistantConnectorConfig = {
        id: connectorId,
        kind,
        role: IM_CONNECTOR_KINDS.has(kind) ? "im" : "subscription",
        label: resolvedLabel,
        enabled: true,
        ...(resolvedEndpoint ? { endpoint: resolvedEndpoint } : {}),
        ...(resolvedAccountHint ? { accountHint: redactSecretPatterns(resolvedAccountHint, allPlainSecrets).slice(0, 120) } : {}),
        ...(imVerified?.region ? { region: imVerified.region } : {}),
        ...(imVerified?.botName ? { botName: imVerified.botName } : {}),
        ...(imVerified?.ownerPaired !== undefined ? { ownerPaired: imVerified.ownerPaired } : {}),
        lastTestedAt: now,
        lastTestOk: true,
        lastTestMessage: redactSecretPatterns(testMessage, allPlainSecrets).trim().slice(0, 240) || "连通性校验通过",
      };
      const nextConnectors =
        matchIdx >= 0 ? curConnectors.map((c, idx) => (idx === matchIdx ? nextConnector : c)) : [...curConnectors, nextConnector];

      const inlineCtx = { setupId, configuredVia: "inline_card" as const, deferWake: true, pendingWake: false };
      this.inFlightInlineContext.set(connectorId, inlineCtx);
      let readyEvent: ConnectorReadyEvent | undefined;
      try {
        if (imVerified?.imSecret) {
          this.deps.config.setConnectorSecret(connectorId, imVerified.imSecret, actor);
          wroteImSecret = true;
        }
        if (allPlainSecrets.length > 0) {
          this.deps.config.sealGenericConnectorSecret(connectorId, kind, secrets, actor);
          wroteGenericSecret = true;
        }
        const said = this.deps.config.apply({ rev: eff.view.rev, connectors: nextConnectors }, actor);
        // Apply live reconfigure BEFORE waking TurnMailbox so eff/bridges/tools are 100% up-to-date.
        this.deps.onConfigMutated(actor, `inline setup card (${kind}): ${said}`);
        readyEvent =
          this.emittedEventsBySetup.get(setupId) ??
          this.emitConnectorReady({ connector: nextConnector, configuredVia: "inline_card", targetSetupId: setupId, deferWake: true });
      } catch (err) {
        rollbackSecrets();
        if (err instanceof ConfigError) return failCard(err.message);
        throw err;
      } finally {
        this.inFlightInlineContext.delete(connectorId);
      }

      if (inlineCtx.pendingWake) {
        this.deps.onWakeMainMailbox();
      }

      const updatedLedger = this.loadLedger();
      const updatedRec = Object.hasOwn(updatedLedger, setupId) ? updatedLedger[setupId] : undefined;
      const updatedItem = updatedRec ? this.deps.getItemById(updatedRec.itemId) : undefined;
      const updatedCard = updatedItem?.connectorSetupCard ? sanitizeConnectorSetupCard(updatedItem.connectorSetupCard, allPlainSecrets) : undefined;
      const response: ConnectorSetupSubmitResult = {
        ok: true,
        setupId,
        status: "connected",
        message: updatedCard?.statusMessage || "已连接，正在继续之前的任务",
        connector: nextConnector,
        ...(updatedCard ? { card: updatedCard } : {}),
        ...(readyEvent ? { readyEvent } : {}),
        resumed: Boolean(updatedRec?.resumedAt),
      };
      if (containsAnyPlaintextSecret(JSON.stringify(response), allPlainSecrets)) {
        throw new Error("security invariant violated: plaintext secret detected in setup-card response");
      }
      return response;
    } catch (err) {
      if (err instanceof ConfigError) return failCard(err.message);
      throw err;
    } finally {
      this.inFlightSetupSubmits.delete(setupId);
    }
  }

  /** Deterministic `connector.ready` emitter: updates matching cards, broadcasts, and idempotently wakes TurnMailbox. */
  emitConnectorReady(opts: {
    connector: AssistantConnectorConfig;
    configuredVia: ConnectorSetupConfiguredVia;
    targetSetupId?: string;
    sourceAttemptId?: string;
    webhookUrl?: string;
    deferWake?: boolean;
    scheduleMicrotaskWake?: boolean;
  }): ConnectorReadyEvent {
    const readyAt = this.now();
    const { connector, configuredVia, targetSetupId } = opts;
    const unlockedTools = getUnlockedToolsForConnectorKind(connector.kind);
    const ledger = this.loadLedger();
    const matchedSetupIds: string[] = [];
    let firstUpdatedItem: AssistantItem | undefined;
    let shouldWakeMailbox = false;
    let ledgerDirty = false;

    for (const rec of Object.values(ledger)) {
      const matchesTarget = Boolean(targetSetupId && rec.setupId === targetSetupId);
      const matchesKind = rec.connectorKind === connector.kind && (!rec.connectorId || rec.connectorId === connector.id);
      if (!matchesTarget && !matchesKind) continue;
      if (rec.status === "connected" && (!rec.resumeTask || rec.resumedAt)) continue;
      const prewarmId = this.prewarmedAttempts.get(rec.setupId);
      if (prewarmId) {
        this.prewarmedAttempts.delete(rec.setupId);
        if (prewarmId !== opts.sourceAttemptId) {
          if (prewarmId.startsWith("cqa_")) this.deps.cancelQuickAuth?.(prewarmId);
          else this.deps.cancelQrProvision?.(prewarmId);
        }
      }

      matchedSetupIds.push(rec.setupId);
      const statusMessage =
        configuredVia === "other_device"
          ? "已通过其他设备连接，正在继续之前的任务"
          : configuredVia === "settings"
            ? "已在设置中连接，正在继续之前的任务"
            : "已连接，正在继续之前的任务";

      const item = this.deps.getItemById(rec.itemId);
      if (item?.connectorSetupCard) {
        const nextCard = sanitizeConnectorSetupCard({
          ...item.connectorSetupCard,
          connectorId: connector.id,
          status: "connected",
          statusMessage,
          connectedAt: readyAt,
          configuredVia,
          unlockedTools,
          ...(connector.accountHint ? { accountHint: connector.accountHint } : {}),
          ...(opts.webhookUrl ? { webhookUrl: opts.webhookUrl } : connector.kind === "webhook" && connector.endpoint ? { webhookUrl: connector.endpoint } : {}),
        });
        const updatedItem = this.deps.upsertItem({ ...item, connectorSetupCard: nextCard });
        if (!firstUpdatedItem) firstUpdatedItem = updatedItem;
      }

      let resumeMailboxId = rec.resumeMailboxId;
      let resumedAt = rec.resumedAt;
      if (rec.resumeTask && !rec.resumedAt && !this.inFlightResumes.has(rec.setupId)) {
        this.inFlightResumes.add(rec.setupId);
        try {
          const enq = this.deps.turnMailbox.enqueue({
            channel: "main",
            saveHash: `${RESUME_HASH_PREFIX}${rec.setupId}`,
            text: buildSafeResumePrompt({ resumeTask: rec.resumeTask, connector, unlockedTools, configuredVia }),
            meta: { kind: "connector_ready_resume", setupId: rec.setupId, connectorId: connector.id, connectorKind: connector.kind, configuredVia },
          });
          resumeMailboxId = enq.entry.id;
          resumedAt = readyAt;
          if (!enq.deduplicated) shouldWakeMailbox = true;
        } finally {
          this.inFlightResumes.delete(rec.setupId);
        }
      }

      ledger[rec.setupId] = {
        ...rec,
        connectorId: connector.id,
        status: "connected",
        connectedAt: readyAt,
        configuredVia,
        updatedAt: readyAt,
        ...(resumedAt ? { resumedAt } : {}),
        ...(resumeMailboxId ? { resumeMailboxId } : {}),
      };
      ledgerDirty = true;
    }

    if (ledgerDirty) this.saveLedger(ledger);
    const event: ConnectorReadyEvent = {
      connectorId: connector.id,
      connectorKind: connector.kind,
      setupIds: matchedSetupIds,
      unlockedTools,
      configuredVia,
      readyAt,
      label: connector.label,
      ...(connector.accountHint ? { accountHint: connector.accountHint } : {}),
    };
    for (const sid of matchedSetupIds) this.emittedEventsBySetup.set(sid, event);
    this.deps.broadcastConnectorReady(event, firstUpdatedItem);
    if (shouldWakeMailbox) {
      const inlineCtx = this.inFlightInlineContext.get(connector.id);
      if (opts.deferWake && inlineCtx) inlineCtx.pendingWake = true;
      else if (opts.scheduleMicrotaskWake) queueMicrotask(() => this.deps.onWakeMainMailbox());
      else this.deps.onWakeMainMailbox();
    }
    return event;
  }

  /** Real async execution for dynamically unlocked connector tools (unseals vault internally, zero plaintext echo). */
  async executeDynamicTool(name: string, input: Record<string, unknown>): Promise<{ out: string; step: string }> {
    const feishuUserRes = await executeFeishuUserDynamicTool(name, input, this.deps.getFeishuBridge?.());
    if (feishuUserRes) return feishuUserRes;
    return executeDynamicConnectorTool({
      name,
      input,
      config: this.deps.config,
      isConnected: isConnectorConfiguredAndConnected,
      fetchImpl: this.deps.dynamicFetch,
      lookup: this.deps.dynamicLookup,
    });
  }
}
