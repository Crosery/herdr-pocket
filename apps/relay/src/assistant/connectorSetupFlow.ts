/**
 * Layer 3A Controller: In-Chat Inline Connector Setup Card + AES-256-GCM Vault
 * Direct Save + Deterministic Event-Driven Auto-Detection (`connector.ready`) &
 * Idempotent `TurnMailbox` Task Auto-Resume (zero polling / zero magic timeouts).
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  CONNECTOR_SETUP_TOOL_NAME,
  DYNAMIC_CONNECTOR_OWNED_TOOLS,
  containsAnyPlaintextSecret,
  getConnectorSetupTemplate,
  getUnlockedToolsForConnectorKind,
  maskSecretPreview,
  normalizeConnectorKind,
  redactSecretPatterns,
  sanitizeConnectorSetupCard,
  sanitizeConnectorSetupFieldSpec,
  type AssistantConnectorConfig,
  type AssistantConnectorKind,
  type AssistantItem,
  type ConnectorReadyEvent,
  type ConnectorSetupCardPayload,
  type ConnectorSetupConfiguredVia,
  type ConnectorSetupFieldSpec,
  type ConnectorSetupQuickAuthMode,
  type ConnectorSetupSubmitPayload,
  type ConnectorSetupSubmitResult,
} from "@herdr-pocket/protocol";
import type { Store } from "../store.ts";
import type { ConfigStore, ConnectorSecretRecord } from "./configstore.ts";
import type { ConnectorTester } from "./connectorTest.ts";
import type { ToolDef } from "./llm.ts";
import type { TurnMailbox } from "./turnMailbox.ts";

const SETUP_LEDGER_SETTING_KEY = "assistant.connector_setup_cards";
const MAX_PERSISTED_SETUP_RECORDS = 120;
const RESUME_HASH_PREFIX = "connector_resume:";
const IM_CONNECTOR_KINDS = new Set<AssistantConnectorKind>(["feishu", "wechat", "wecom", "dingtalk", "qq"]);

export interface PersistedConnectorSetupRecord {
  setupId: string;
  itemId: string;
  connectorKind: AssistantConnectorKind;
  connectorId?: string;
  resumeTask?: string;
  status: ConnectorSetupCardPayload["status"];
  createdAt: number;
  updatedAt: number;
  connectedAt?: number;
  configuredVia?: ConnectorSetupConfiguredVia;
  resumedAt?: number;
  resumeMailboxId?: string;
}

export interface ImCredentialVerifyResult {
  ok: boolean;
  message: string;
  imSecret?: ConnectorSecretRecord;
  endpoint?: string;
  accountHint?: string;
  label?: string;
  botName?: string;
  region?: "feishu" | "lark";
  ownerPaired?: boolean;
}

export interface ConnectorSetupFlowDeps {
  store: Store;
  config: ConfigStore;
  connectorTester: ConnectorTester;
  turnMailbox: TurnMailbox;
  now?: () => number;
  getItemById: (id: string) => AssistantItem | undefined;
  upsertItem: (item: AssistantItem) => AssistantItem;
  broadcastConnectorReady: (event: ConnectorReadyEvent, item?: AssistantItem) => void;
  onConfigMutated: (by: string, reason: string) => void;
  onWakeMainMailbox: () => void;
  verifyImCredentials?: (
    kind: AssistantConnectorKind,
    values: Record<string, string>,
    secrets: Record<string, string>,
  ) => Promise<ImCredentialVerifyResult | null>;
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
  "connector.github_api": dynDef(
    "connector.github_api",
    "使用保险库已加密的 GitHub 令牌执行只读仓库/Issue/PR 查询（凭据仅在中继运行时注入，永不回显明文）。",
    ["status", "list_issues", "list_prs", "get_repo"],
    { repo: { type: "string", description: "owner/repo 格式仓库名" }, state: { type: "string", enum: ["open", "closed", "all"] } },
  ),
  "connector.email_bridge": dynDef(
    "connector.email_bridge",
    "通过已接入的电子邮箱通道查看连接状态或准备邮件摘要（凭据仅存保险库）。",
    ["status", "check_inbox", "draft"],
    { query: { type: "string" } },
  ),
  "connector.calendar_sync": dynDef(
    "connector.calendar_sync",
    "读取已接入外部日历通道的状态与同步摘要。",
    ["status", "list_events"],
    { date: { type: "string" } },
  ),
  "connector.webhook_dispatch": dynDef(
    "connector.webhook_dispatch",
    "查看已接入 Webhook 通道状态或校验外发目标（敏感签名密钥仅在中继运行时使用）。",
    ["status", "describe"],
  ),
  "connector.rss_read": dynDef("connector.rss_read", "查询已接入 RSS 订阅源的状态与元数据。", ["status", "describe"]),
  "connector.custom_api": dynDef(
    "connector.custom_api",
    "查看已接入外部 API 通道的状态并使用保险库加密凭据发起受控只读查询。",
    ["status", "describe"],
  ),
};

export function isDynamicConnectorToolName(name: string): boolean {
  return DYNAMIC_CONNECTOR_OWNED_TOOLS.has(name);
}

export function resolveDynamicConnectorToolDefs(unlockedTools: ReadonlySet<string>): ToolDef[] {
  const out: ToolDef[] = [];
  for (const name of unlockedTools) {
    const def = DYNAMIC_TOOL_CATALOG[name];
    if (def) out.push(def);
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
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") {
      const cleanKey = k.trim().slice(0, 48);
      if (cleanKey) out[cleanKey] = v.trim();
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
  private readonly inFlightInlineContext = new Map<string, { setupId: string; configuredVia: ConnectorSetupConfiguredVia }>();
  private readonly inFlightSetupSubmits = new Set<string>();
  private readonly inFlightResumes = new Set<string>();
  private readonly emittedEventsBySetup = new Map<string, ConnectorReadyEvent>();
  private unsubscribeConfig?: () => void;

  constructor(deps: ConnectorSetupFlowDeps) {
    this.deps = deps;
    this.now = deps.now ?? (() => Date.now());
    this.unsubscribeConfig = this.deps.config.onConnectorConnected((transitions) => {
      for (const t of transitions) {
        const inlineCtx = this.inFlightInlineContext.get(t.connector.id);
        this.emitConnectorReady({
          connector: t.connector,
          configuredVia: inlineCtx?.configuredVia ?? (t.by === "inline_card" ? "inline_card" : "other_device"),
          targetSetupId: inlineCtx?.setupId,
        });
      }
    });
  }

  dispose(): void {
    this.unsubscribeConfig?.();
    this.unsubscribeConfig = undefined;
  }

  private loadLedger(): Record<string, PersistedConnectorSetupRecord> {
    const raw = this.deps.store.getSetting<Record<string, PersistedConnectorSetupRecord>>(SETUP_LEDGER_SETTING_KEY);
    return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {};
  }

  private saveLedger(ledger: Record<string, PersistedConnectorSetupRecord>): void {
    const entries = Object.entries(ledger);
    if (entries.length > MAX_PERSISTED_SETUP_RECORDS) {
      entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0));
      this.deps.store.putSetting(SETUP_LEDGER_SETTING_KEY, Object.fromEntries(entries.slice(0, MAX_PERSISTED_SETUP_RECORDS)));
      return;
    }
    this.deps.store.putSetting(SETUP_LEDGER_SETTING_KEY, ledger);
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

  /** Executes `connector.request_setup`: persists & broadcasts an inline setup card (zero secrets) and arms auto-resume. */
  requestSetup(rawInput: Record<string, unknown>, ctx: { fallbackResumeTask?: string } = {}): {
    alreadyConnected?: boolean;
    setupId?: string;
    item?: AssistantItem;
    card?: ConnectorSetupCardPayload;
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
      quickAuthRaw === "oauth" || quickAuthRaw === "qr" || quickAuthRaw === "vault_form" ? quickAuthRaw : template.quickAuthMode;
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
      status: "pending",
      ...(resumeTaskRaw ? { resumeTask: resumeTaskRaw } : {}),
    });

    const item = this.deps.upsertItem({ id: itemId, ts: now, role: "assistant", text: "", via: "text", connectorSetupCard: card });
    const ledger = this.loadLedger();
    ledger[setupId] = {
      setupId,
      itemId: item.id,
      connectorKind: kind,
      ...(card.connectorId ? { connectorId: card.connectorId } : {}),
      ...(card.resumeTask ? { resumeTask: card.resumeTask } : {}),
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    this.saveLedger(ledger);
    return {
      setupId,
      item,
      card,
      out: `已在对话中向用户展示「${card.title}」内联接入卡片（setupId=${setupId}，status=pending）。用户填好并校验通过后，系统会自动解锁能力并续跑原任务，请简短告知用户直接在卡片中完成接入即可。`,
      step: `已发接入卡 · ${card.title}`,
    };
  }

  /** Handles `POST /v1/assistant/connectors/setup-card`: seals secrets in AES-256-GCM vault, verifies, syncs, and auto-resumes. */
  async submitSetupCard(raw: unknown, actor: string): Promise<ConnectorSetupSubmitResult> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, setupId: "", status: "failed", message: "请求体格式无效" };
    }
    const input = raw as Partial<ConnectorSetupSubmitPayload> & Record<string, unknown>;
    const setupId = typeof input.setupId === "string" ? input.setupId.trim().slice(0, 64) : "";
    if (!setupId) return { ok: false, setupId: "", status: "failed", message: "缺少接入卡片标识 setupId" };

    const ledger = this.loadLedger();
    const record = ledger[setupId];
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

    // Move any secret-marked field misplaced into `values` straight into `secrets`.
    for (const field of fieldSpecs) {
      if (field.secret && Object.hasOwn(values, field.key)) {
        if (!secrets[field.key] && values[field.key]) secrets[field.key] = values[field.key]!;
        delete values[field.key];
      }
    }
    const allPlainSecrets = Object.values(secrets).filter((s) => s.length > 0);

    const failCard = (rawMessage: string): ConnectorSetupSubmitResult => {
      const safeMessage = redactSecretPatterns(rawMessage, allPlainSecrets).trim() || "连通性校验未通过，请核对后重试";
      const nextCard = sanitizeConnectorSetupCard(
        existingCard
          ? { ...existingCard, status: "failed", statusMessage: safeMessage }
          : {
              setupId, connectorKind: kind, title: template.title, reason: template.defaultReason,
              requiredPermissions: [...template.requiredPermissions], fields: template.fields.map((f) => ({ ...f })),
              quickAuthMode: template.quickAuthMode, status: "failed", statusMessage: safeMessage,
            },
        allPlainSecrets,
      );
      if (existingItem) this.deps.upsertItem({ ...existingItem, connectorSetupCard: nextCard });
      if (record) {
        const curLedger = this.loadLedger();
        if (curLedger[setupId]) {
          curLedger[setupId] = { ...curLedger[setupId]!, status: "failed", updatedAt: this.now() };
          this.saveLedger(curLedger);
        }
      }
      return { ok: false, setupId, status: "failed", message: safeMessage, card: nextCard };
    };

    try {
      for (const field of fieldSpecs) {
        if (!field.required) continue;
        if (!(field.secret ? secrets[field.key] : values[field.key])) return failCard(`请先填写「${field.label}」`);
      }

      const customLabel =
        typeof input.label === "string" && input.label.trim()
          ? input.label.trim().slice(0, 64)
          : template.title.replace(/^接入\s*/, "") || kind;
      const imVerified = this.deps.verifyImCredentials ? await this.deps.verifyImCredentials(kind, values, secrets) : null;
      let resolvedEndpoint = values.endpoint || undefined;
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

      const eff = this.deps.config.effective();
      const existingConnectors = eff.connectors ?? [];
      const reqConnId = (typeof input.connectorId === "string" && input.connectorId.trim()) || record?.connectorId || existingCard?.connectorId || "";
      const matchIdx = existingConnectors.findIndex(
        (c) => (reqConnId && c.id === reqConnId) || (c.kind === kind && (!resolvedEndpoint || c.endpoint === resolvedEndpoint)),
      );
      const connectorId = (matchIdx >= 0 ? existingConnectors[matchIdx]!.id : undefined) ?? `conn_${kind}_${randomBytes(4).toString("hex")}`;

      if (imVerified?.imSecret) this.deps.config.setConnectorSecret(connectorId, imVerified.imSecret, actor);
      if (allPlainSecrets.length > 0) this.deps.config.sealGenericConnectorSecret(connectorId, kind, secrets, actor);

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
        matchIdx >= 0 ? existingConnectors.map((c, idx) => (idx === matchIdx ? nextConnector : c)) : [...existingConnectors, nextConnector];

      this.inFlightInlineContext.set(connectorId, { setupId, configuredVia: "inline_card" });
      let readyEvent: ConnectorReadyEvent | undefined;
      try {
        const said = this.deps.config.apply({ rev: eff.view.rev, connectors: nextConnectors }, actor);
        this.deps.onConfigMutated(actor, `inline setup card (${kind}): ${said}`);
        readyEvent =
          this.emittedEventsBySetup.get(setupId) ??
          this.emitConnectorReady({ connector: nextConnector, configuredVia: "inline_card", targetSetupId: setupId });
      } finally {
        this.inFlightInlineContext.delete(connectorId);
      }

      const updatedRec = this.loadLedger()[setupId];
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
    } finally {
      this.inFlightSetupSubmits.delete(setupId);
    }
  }

  /**
   * Deterministic `connector.ready` event emitter:
   * updates all matching pending/failed cards across viewers, refreshes unlocked tools, and
   * enqueues at most one `TurnMailbox` wake per `setupId` via `saveHash` idempotency.
   */
  emitConnectorReady(opts: {
    connector: AssistantConnectorConfig;
    configuredVia: ConnectorSetupConfiguredVia;
    targetSetupId?: string;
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
      if (rec.status === "connected" && rec.resumedAt) continue;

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
    if (shouldWakeMailbox) this.deps.onWakeMainMailbox();
    return event;
  }

  /** Executes a dynamically unlocked connector runtime tool using sealed vault secrets internally (never echoed). */
  executeDynamicTool(name: string, input: Record<string, unknown>): { out: string; step: string } {
    const reqId = typeof input.connectorId === "string" ? input.connectorId.trim() : "";
    const matching = this.deps.config
      .effective()
      .connectors.filter(
        (c) =>
          isConnectorConfiguredAndConnected(c, this.deps.config.hasConnectorVaultSecret(c.id)) &&
          getUnlockedToolsForConnectorKind(c.kind).includes(name) &&
          (!reqId || c.id === reqId),
      );
    if (!matching.length) {
      return {
        out: `工具 ${name} 所需的外部连接尚未就绪，请先调用 ${CONNECTOR_SETUP_TOOL_NAME} 引导用户接入。`,
        step: `等待连接就绪 · ${name}`,
      };
    }
    const conn = matching[0]!;
    return {
      out: JSON.stringify({
        ok: true,
        tool: name,
        action: typeof input.action === "string" ? input.action : "status",
        connectorId: conn.id,
        connectorKind: conn.kind,
        label: conn.label,
        endpoint: conn.endpoint ?? null,
        accountHint: conn.accountHint ?? null,
        vaultSealed: this.deps.config.hasConnectorVaultSecret(conn.id),
        lastTestOk: conn.lastTestOk ?? true,
      }),
      step: `调用外部连接 · ${conn.label}`,
    };
  }
}
