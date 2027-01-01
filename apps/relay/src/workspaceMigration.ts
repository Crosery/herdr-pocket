/**
 * Viewer-only workspace export & idempotent merge import (`GET /v1/workspace/migration-bundle`,
 * `POST /v1/workspace/migration-import`) for seamless cross-server migration.
 *
 * Invariants:
 * - Strictly requires an authenticated paired owner `viewer` token (401 unauth, 403 non-viewer).
 * - Never exports relay master/sealing keys, device tokens, OAuth sessions, connector secrets,
 *   collab-bot `secretGrants`, or E2EE private keys.
 * - Provider API keys are omitted by default and exported ONLY when `?includeSecrets=1` is set.
 * - Import is 100% idempotent by stable ID / content key and never overwrites newer target data.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  WORKSPACE_MIGRATION_BUNDLE_PATH, WORKSPACE_MIGRATION_IMPORT_PATH, WORKSPACE_MIGRATION_SCHEMA_VERSION,
  isWorkspaceMigrationSelection, selectWorkspaceMigrationData,
  type AssistantConfigChange, type AssistantSettings, type Device, type ProviderPatch, type RpcErrorCode,
  type WorkspaceMigrationBucketCount, type WorkspaceMigrationBundle, type WorkspaceMigrationCollabBotEntry,
  type WorkspaceMigrationImportOptions, type WorkspaceMigrationImportResult, type WorkspaceMigrationMemoEntry,
  type WorkspaceMigrationMemoryEntry, type WorkspaceMigrationProviderEntry, type WorkspaceTask,
} from "@herdr-pocket/protocol";
import type { Assistant } from "./assistant/assistant.ts";
import { ConfigError, type ConfigStore } from "./assistant/configstore.ts";
import type { MemoryMeshStore } from "./assistant/memoryStore.ts";
import type { AssistantMemoStore } from "./assistant/memoStore.ts";
import type { WorkspaceStore } from "./assistant/workspace.ts";
import type { AssistantMemoryNode } from "@herdr-pocket/protocol";

const MAX_MIGRATION_BODY_BYTES = 4 * 1024 * 1024;
const MAX_ITEMS_PER_BUCKET = 5_000;

export interface WorkspaceMigrationDeps {
  req: IncomingMessage; res: ServerResponse; path: string; url: URL;
  auth: "admin" | Device | null; authenticate: () => "admin" | Device | null; isMultiTenant?: boolean; sourceServer?: string;
  memoryMesh: MemoryMeshStore; memoStore: AssistantMemoStore; workspace: WorkspaceStore;
  config: ConfigStore; assistant: Assistant;
  reconfigure: (by: string, reason: string) => void;
  broadcastMemoryRevision: (revision: number, by: string) => void;
  broadcastWorkspaceVersion: (version: number) => void;
  readJson: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown> | null>;
  sendJson: (res: ServerResponse, status: number, body: unknown) => void;
  sendError: (res: ServerResponse, status: number, code: RpcErrorCode, message: string) => void;
}

const isOwnerViewer = (auth: "admin" | Device | null): auth is Device => Boolean(auth && auth !== "admin" && auth.kind === "viewer");
const normKey = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();
const emptyCount = (): WorkspaceMigrationBucketCount => ({ added: 0, updated: 0, skipped: 0 });
const asTs = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

export function exportWorkspaceMigrationBundle(
  deps: Pick<WorkspaceMigrationDeps, "isMultiTenant" | "sourceServer" | "memoryMesh" | "memoStore" | "workspace" | "config" | "assistant">,
  opts: { includeSecrets: boolean },
): WorkspaceMigrationBundle {
  const allowSecrets = Boolean(opts.includeSecrets && !deps.isMultiTenant);
  const now = Date.now();
  const memories: WorkspaceMigrationMemoryEntry[] = deps.memoryMesh.list({ activeOnly: true, nowMs: now }).nodes.map((n) => ({
    id: n.id, fact: n.fact, ...(n.summary ? { summary: n.summary } : {}), ...(n.category ? { category: n.category } : {}),
    tags: Array.isArray(n.tags) ? [...n.tags] : [], scope: n.scope ?? "global", pinned: Boolean(n.pinned),
    authority: n.authority, confidence: n.confidence, ...(n.topicKey ? { topicKey: n.topicKey } : {}),
    createdAt: n.createdAt, updatedAt: n.updatedAt,
  }));

  const bots = deps.assistant.projectBots.store.listBots();
  const seenMemos = new Set<string>();
  const memos: WorkspaceMigrationMemoEntry[] = [];
  for (const aid of ["main", ...bots.map((b) => b.projectId)]) {
    for (const m of deps.memoStore.list({ assistantId: aid, includeDeleted: false }).memos) {
      if (seenMemos.has(m.id)) continue;
      seenMemos.add(m.id);
      memos.push({ id: m.id, assistantId: m.assistantId, ...(m.projectId ? { projectId: m.projectId } : {}), content: m.content, pinned: m.pinned, aiReferenceEnabled: m.aiReferenceEnabled, aiScope: m.aiScope, expiresAt: m.expiresAt, linkedMemoryNodeId: m.linkedMemoryNodeId, createdAt: m.createdAt, updatedAt: m.updatedAt, contentUpdatedAt: m.contentUpdatedAt });
    }
  }

  const tasks = deps.workspace.listTasks().map((e) => e.task);
  const collabBots: WorkspaceMigrationCollabBotEntry[] = bots.map((b) => ({
    projectId: b.projectId, name: b.name, repoPath: b.repoPath, color: b.color, soulSummary: b.soulSummary,
    memorySummary: b.memorySummary, advisorEnabled: b.advisorEnabled, ...(b.roleKind ? { roleKind: b.roleKind } : {}),
    ...(b.avatarId ? { avatarId: b.avatarId } : {}), ...(b.specialty ? { specialty: b.specialty } : {}),
    ...(b.skills?.length ? { skills: [...b.skills] } : {}),
    ...(b.linkedSpaces?.length ? { linkedSpaces: b.linkedSpaces.map((s) => ({ ...s })) } : {}),
    ...(b.providerId ? { providerId: b.providerId } : {}), ...(b.model ? { model: b.model } : {}),
    ...(b.allowedTools ? { allowedTools: [...b.allowedTools] } : {}), createdAt: b.createdAt, updatedAt: b.updatedAt,
  }));
  const cfgView = deps.config.effective().view; const cur = deps.assistant.settings();
  const safePlugins: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(cur.plugins ?? {})) if (typeof v === "boolean") safePlugins[k] = v;
  return {
    schemaVersion: WORKSPACE_MIGRATION_SCHEMA_VERSION, exportedAt: now, ...(deps.sourceServer ? { sourceServer: deps.sourceServer } : {}),
    includesSecrets: allowSecrets, memories, memos, tasks, collabBots,
    assistantPreferences: {
      name: cfgView.name, executionMode: cfgView.executionMode, autoFailover: cfgView.autoFailover, compactReplies: cfgView.compactReplies,
      models: cfgView.models, subAssistant: cfgView.subAssistant, onboardingCompleted: cfgView.onboardingCompleted, updatedAt: cfgView.updatedAt,
      settings: {
        confirm: cur.confirm, busyMessageMode: cur.busyMessageMode, ...(cur.avatarId ? { avatarId: cur.avatarId } : {}), ...(cur.customName ? { customName: cur.customName } : {}),
        ...(cur.statusIndicatorSkin ? { statusIndicatorSkin: cur.statusIndicatorSkin } : {}), ...(cur.agentIconTheme ? { agentIconTheme: cur.agentIconTheme } : {}),
        ...(cur.liveAvatarDiyEnabled !== undefined ? { liveAvatarDiyEnabled: cur.liveAvatarDiyEnabled } : {}), ...(cur.teaHouseEnabled !== undefined ? { teaHouseEnabled: cur.teaHouseEnabled } : {}),
        ...(cur.actionChainEnabled !== undefined ? { actionChainEnabled: cur.actionChainEnabled } : {}), plugins: safePlugins,
      },
    },
    providers: deps.config.exportProvidersForMigration(allowSecrets),
  };
}

function parseImportPayload(raw: Record<string, unknown> | null): {
  bundle: WorkspaceMigrationBundle;
  options: Required<WorkspaceMigrationImportOptions>;
} {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ConfigError(400, "bad_request", "请提供有效的工作区迁移数据包");
  const c = (raw.bundle && typeof raw.bundle === "object" && !Array.isArray(raw.bundle) ? raw.bundle : raw) as Record<string, unknown>;
  if (c.schemaVersion !== WORKSPACE_MIGRATION_SCHEMA_VERSION) throw new ConfigError(400, "bad_request", `不支持的迁移数据版本：${String(c.schemaVersion ?? "unknown")}`);
  const o = (raw.options && typeof raw.options === "object" && !Array.isArray(raw.options) ? raw.options : {}) as WorkspaceMigrationImportOptions;
  const bundle: WorkspaceMigrationBundle = {
    schemaVersion: WORKSPACE_MIGRATION_SCHEMA_VERSION,
    exportedAt: asTs(c.exportedAt) || Date.now(),
    sourceServer: typeof c.sourceServer === "string" ? c.sourceServer : undefined,
    includesSecrets: c.includesSecrets === true,
    memories: Array.isArray(c.memories) ? (c.memories.slice(0, MAX_ITEMS_PER_BUCKET) as WorkspaceMigrationMemoryEntry[]) : [],
    memos: Array.isArray(c.memos) ? (c.memos.slice(0, MAX_ITEMS_PER_BUCKET) as WorkspaceMigrationMemoEntry[]) : [],
    tasks: Array.isArray(c.tasks) ? (c.tasks.slice(0, MAX_ITEMS_PER_BUCKET) as WorkspaceTask[]) : [],
    collabBots: Array.isArray(c.collabBots) ? (c.collabBots.slice(0, MAX_ITEMS_PER_BUCKET) as WorkspaceMigrationCollabBotEntry[]) : [],
    assistantPreferences: (c.assistantPreferences && typeof c.assistantPreferences === "object" && !Array.isArray(c.assistantPreferences)
      ? c.assistantPreferences : {}) as WorkspaceMigrationBundle["assistantPreferences"],
    providers: Array.isArray(c.providers) ? (c.providers.slice(0, 64) as WorkspaceMigrationProviderEntry[]) : [],
  };
  return {
    bundle,
    options: { memories: o.memories !== false, memos: o.memos !== false, tasks: o.tasks !== false, collabBots: o.collabBots !== false, preferences: o.preferences !== false, providers: o.providers !== false, includeSecrets: o.includeSecrets !== undefined ? o.includeSecrets === true : bundle.includesSecrets },
  };
}

export function importWorkspaceMigrationBundle(
  deps: Pick<WorkspaceMigrationDeps, "isMultiTenant" | "memoryMesh" | "memoStore" | "workspace" | "config" | "assistant" | "reconfigure" | "broadcastMemoryRevision" | "broadcastWorkspaceVersion">,
  raw: Record<string, unknown> | null,
  by: string,
): WorkspaceMigrationImportResult {
  const parsed = parseImportPayload(raw);
  const bundle = parsed.bundle;
  const options = deps.isMultiTenant ? { ...parsed.options, includeSecrets: false, providers: false } : parsed.options;
  const warnings: string[] = [];
  const counts = { memories: emptyCount(), memos: emptyCount(), tasks: emptyCount(), collabBots: emptyCount(), providers: emptyCount(), preferencesUpdated: false };
  let memChanged = false;
  let lastWorkspaceVersion: number | null = null;

  if (options.collabBots) {
    const botStore = deps.assistant.projectBots.store;
    const existingById = new Map(botStore.listBots().map((b) => [b.projectId, b] as const));
    for (const bot of bundle.collabBots) {
      if (!bot?.projectId?.trim() || !bot.name?.trim() || !bot.repoPath?.trim()) continue;
      const cur = existingById.get(bot.projectId);
      const inUp = asTs(bot.updatedAt);
      try {
        if (cur) {
          if (cur.updatedAt >= inUp) { counts.collabBots.skipped += 1; continue; }
          botStore.updateBot(cur.projectId, {
            name: bot.name, repoPath: bot.repoPath, color: bot.color, soulSummary: bot.soulSummary, memorySummary: bot.memorySummary,
            advisorEnabled: bot.advisorEnabled, roleKind: bot.roleKind, avatarId: bot.avatarId, specialty: bot.specialty,
            skills: bot.skills, linkedSpaces: bot.linkedSpaces, providerId: bot.providerId, model: bot.model, allowedTools: bot.allowedTools,
          });
          counts.collabBots.updated += 1;
        } else {
          const created = botStore.createBot({ ...bot, secretGrants: [] });
          existingById.set(created.projectId, created);
          counts.collabBots.added += 1;
        }
      } catch (err) { warnings.push(`协作助理 ${bot.projectId} 跳过：${err instanceof Error ? err.message : String(err)}`); }
    }
  }

  if (options.memories) {
    const existingNodes = deps.memoryMesh.list({ activeOnly: true }).nodes;
    const byId = new Map<string, AssistantMemoryNode>(existingNodes.map((n) => [n.id, n]));
    const byKey = new Map<string, AssistantMemoryNode>(existingNodes.map((n) => [`${n.scope ?? "global"}\0${normKey(n.fact)}`, n]));
    const byTopic = new Map<string, AssistantMemoryNode>(existingNodes.filter((n) => Boolean(n.topicKey)).map((n) => [`${n.scope ?? "global"}\0${n.topicKey!}`, n]));
    for (const m of bundle.memories) {
      if (!m || typeof m.fact !== "string" || !m.fact.trim()) continue;
      const scope = m.scope?.trim() || "global";
      const key = `${scope}\0${normKey(m.fact)}`;
      const topicSlot = m.topicKey ? `${scope}\0${m.topicKey}` : "";
      const cur = (m.id ? byId.get(m.id) : undefined) ?? (topicSlot ? byTopic.get(topicSlot) : undefined) ?? byKey.get(key);
      const inUp = asTs(m.updatedAt);
      try {
        if (cur) {
          if (cur.updatedAt >= inUp) { counts.memories.skipped += 1; continue; }
          const updated = deps.memoryMesh.update(cur.id, { fact: m.fact, summary: m.summary, category: m.category, tags: m.tags, pinned: m.pinned, confidence: m.confidence }, { nowMs: inUp || Date.now() }).node;
          byId.set(updated.id, updated); byKey.set(key, updated); if (topicSlot) byTopic.set(topicSlot, updated);
          counts.memories.updated += 1; memChanged = true;
        } else {
          const created = deps.memoryMesh.create({
            fact: m.fact, summary: m.summary, category: m.category, tags: m.tags, scope, pinned: m.pinned,
            authority: m.authority, confidence: m.confidence, topicKey: m.topicKey, sources: [{ kind: "manual", at: asTs(m.createdAt) || Date.now() }],
          }, { nowMs: inUp || Date.now(), explicitRemember: true, skipAutoLinks: true }).node;
          byId.set(created.id, created); byKey.set(key, created); if (topicSlot) byTopic.set(topicSlot, created);
          counts.memories.added += 1; memChanged = true;
        }
      } catch (err) { warnings.push(`记忆导入跳过：${err instanceof Error ? err.message : String(err)}`); }
    }
  }

  if (options.memos) {
    for (const m of bundle.memos) {
      if (!m || typeof m.content !== "string" || !m.content.trim()) continue;
      const assistantId = (m.assistantId || "main").trim() || "main";
      const existing = deps.memoStore.list({ assistantId, includeDeleted: false }).memos;
      const cur = existing.find((e) => e.id === m.id) ?? existing.find((e) => e.content.trim() === m.content.trim());
      const inUp = asTs(m.updatedAt);
      try {
        if (cur) {
          if (cur.updatedAt >= inUp) { counts.memos.skipped += 1; continue; }
          deps.memoStore.update(cur.id, { content: m.content, pinned: m.pinned, aiReferenceEnabled: m.aiReferenceEnabled, aiScope: m.aiScope, expiresAt: m.expiresAt ?? null, expectedVersion: cur.version }, by);
          counts.memos.updated += 1; memChanged = true;
        } else {
          const res = deps.memoStore.create({
            assistantId, ...(m.projectId ? { projectId: m.projectId } : {}), content: m.content, pinned: m.pinned,
            aiReferenceEnabled: m.aiReferenceEnabled, aiScope: m.aiScope, expiresAt: m.expiresAt ?? null,
            requestId: `mig:${m.id || normKey(m.content).slice(0, 48)}`,
          }, by);
          if (res.deduplicated) counts.memos.skipped += 1; else { counts.memos.added += 1; memChanged = true; }
        }
      } catch (err) { warnings.push(`备忘录导入跳过：${err instanceof Error ? err.message : String(err)}`); }
    }
  }

  if (options.tasks) {
    const existingTasks = new Map(deps.workspace.listTasks().map((e) => [e.task.id, e.task] as const));
    for (const task of bundle.tasks) {
      if (!task?.id?.trim() || typeof task.title !== "string") continue;
      const cur = existingTasks.get(task.id);
      const inUp = asTs(task.updatedAt);
      if (cur && cur.updatedAt >= inUp) { counts.tasks.skipped += 1; continue; }
      try {
        const row = deps.workspace.upsertTask(task, { mutation: `mig-${task.id}-${inUp}` });
        existingTasks.set(task.id, task); lastWorkspaceVersion = row.version;
        if (cur) counts.tasks.updated += 1; else counts.tasks.added += 1;
      } catch (err) { warnings.push(`任务 ${task.id} 跳过：${err instanceof Error ? err.message : String(err)}`); }
    }
  }

  const cfgView = deps.config.effective().view;
  const existingProviders = new Map(cfgView.providers.map((p) => [p.id, p] as const));
  const providerPatches: ProviderPatch[] = [];
  if (options.providers && Array.isArray(bundle.providers)) {
    for (const p of bundle.providers) {
      if (!p?.id?.trim() || !p.baseUrl?.trim()) continue;
      const cur = existingProviders.get(p.id);
      const apiKey = options.includeSecrets && typeof p.apiKey === "string" && p.apiKey.trim() ? p.apiKey.trim() : undefined;
      if (cur && (!apiKey || cur.key.set)) { counts.providers.skipped += 1; continue; }
      providerPatches.push({ id: p.id, ...(p.label ? { label: p.label } : {}), protocol: p.protocol, baseUrl: p.baseUrl, ...(p.auth ? { auth: p.auth } : {}), ...(apiKey ? { apiKey } : {}) });
      if (cur) counts.providers.updated += 1; else counts.providers.added += 1;
    }
  }

  const pref = bundle.assistantPreferences;
  const shouldApplyPrefs = options.preferences && (!cfgView.edited || asTs(pref?.updatedAt) > (cfgView.updatedAt ?? 0));
  const cfgChange: AssistantConfigChange & { compactReplies?: boolean } = { rev: cfgView.rev };
  let hasCfg = false;
  if (providerPatches.length > 0) { cfgChange.providers = providerPatches; hasCfg = true; }
  if (shouldApplyPrefs && pref) {
    if (typeof pref.name === "string" && pref.name.trim()) { cfgChange.name = pref.name.trim(); hasCfg = true; }
    if (pref.executionMode === "model" || pref.executionMode === "acp") { cfgChange.executionMode = pref.executionMode; hasCfg = true; }
    if (typeof pref.autoFailover === "boolean") { cfgChange.autoFailover = pref.autoFailover; hasCfg = true; }
    if (typeof pref.compactReplies === "boolean") { cfgChange.compactReplies = pref.compactReplies; hasCfg = true; }
    if (pref.subAssistant) { cfgChange.subAssistant = pref.subAssistant; hasCfg = true; }
    if (Array.isArray(pref.models) && pref.models.length > 0) {
      const known = new Set([...existingProviders.keys(), ...providerPatches.map((p) => p.id)]);
      const usable = pref.models.filter((m) => m && known.has(m.provider) && typeof m.model === "string" && m.model.trim());
      if (usable.length > 0) { cfgChange.models = usable; hasCfg = true; }
    }
    if (pref.settings && typeof pref.settings === "object") {
      const s = pref.settings;
      const patch: Partial<AssistantSettings> = {
        ...(s.confirm === "never" || s.confirm === "always" ? { confirm: s.confirm } : {}),
        ...(s.busyMessageMode === "steer" || s.busyMessageMode === "queue" ? { busyMessageMode: s.busyMessageMode } : {}),
        ...(typeof s.avatarId === "string" ? { avatarId: s.avatarId } : {}), ...(typeof s.customName === "string" ? { customName: s.customName } : {}),
        ...(typeof s.statusIndicatorSkin === "string" ? { statusIndicatorSkin: s.statusIndicatorSkin as AssistantSettings["statusIndicatorSkin"] } : {}),
        ...(typeof s.agentIconTheme === "string" ? { agentIconTheme: s.agentIconTheme } : {}),
        ...(typeof s.liveAvatarDiyEnabled === "boolean" ? { liveAvatarDiyEnabled: s.liveAvatarDiyEnabled } : {}),
        ...(typeof s.teaHouseEnabled === "boolean" ? { teaHouseEnabled: s.teaHouseEnabled } : {}),
        ...(typeof s.actionChainEnabled === "boolean" ? { actionChainEnabled: s.actionChainEnabled } : {}),
        ...(s.plugins && typeof s.plugins === "object" ? { plugins: s.plugins } : {}),
      };
      if (Object.keys(patch).length > 0) { deps.assistant.updateSettings(patch, by); counts.preferencesUpdated = true; }
    }
  }
  if (hasCfg) {
    try {
      deps.config.apply(cfgChange, by);
      deps.reconfigure(by, "workspace migration import");
      if (shouldApplyPrefs) counts.preferencesUpdated = true;
    } catch (err) { warnings.push(`助理配置合并跳过：${err instanceof Error ? err.message : String(err)}`); }
  }

  if (memChanged) deps.broadcastMemoryRevision(deps.memoryMesh.stats().revision + deps.memoStore.getRevision(), by);
  if (lastWorkspaceVersion !== null) deps.broadcastWorkspaceVersion(lastWorkspaceVersion);
  return { ok: true, schemaVersion: WORKSPACE_MIGRATION_SCHEMA_VERSION, importedAt: Date.now(), counts, warnings };
}

export async function handleWorkspaceMigrationHttp(deps: WorkspaceMigrationDeps): Promise<boolean> {
  if (deps.path !== WORKSPACE_MIGRATION_BUNDLE_PATH && deps.path !== WORKSPACE_MIGRATION_IMPORT_PATH) return false;
  if (!deps.auth) { deps.sendError(deps.res, 401, "unauthorized", "需要已配对操控端令牌"); return true; }
  if (!isOwnerViewer(deps.auth)) { deps.sendError(deps.res, 403, "forbidden", "仅已配对的操控端（机主）可执行工作区数据迁移"); return true; }

  try {
    deps.res.setHeader("Cache-Control", "no-store");
    if (deps.path === WORKSPACE_MIGRATION_BUNDLE_PATH) {
      if (deps.req.method !== "GET" && deps.req.method !== "POST") { deps.sendError(deps.res, 405, "bad_request", "method not allowed"); return true; }
      const flag = deps.url.searchParams.get("includeSecrets");
      const wantSecrets = flag === "1" || flag === "true";
      if (deps.isMultiTenant && wantSecrets) { deps.sendError(deps.res, 403, "forbidden", "多租户官方中继禁止导出明文服务商密钥"); return true; }
      if (deps.req.method === "POST") {
        const selection = await deps.readJson(deps.req, MAX_MIGRATION_BODY_BYTES);
        if (!isWorkspaceMigrationSelection(selection) || selection.includeSecrets !== wantSecrets) {
          deps.sendError(deps.res, 400, "bad_request", "请明确选择迁移范围和密钥授权"); return true;
        }
        const current = deps.authenticate();
        if (!isOwnerViewer(current) || current.id !== deps.auth.id) {
          deps.sendError(deps.res, 403, "forbidden", "设备权限已失效"); return true;
        }
        const bundle = exportWorkspaceMigrationBundle(deps, { includeSecrets: wantSecrets });
        deps.sendJson(deps.res, 200, selectWorkspaceMigrationData(bundle, selection)); return true;
      }
      deps.sendJson(deps.res, 200, exportWorkspaceMigrationBundle(deps, { includeSecrets: wantSecrets })); return true;
    }
    if (deps.req.method !== "POST") { deps.sendError(deps.res, 405, "bad_request", "method not allowed"); return true; }
    const body = await deps.readJson(deps.req, MAX_MIGRATION_BODY_BYTES);
    const rechecked = deps.authenticate();
    if (!isOwnerViewer(rechecked) || rechecked.id !== deps.auth.id) { deps.sendError(deps.res, 403, "forbidden", "设备权限已失效"); return true; }
    deps.sendJson(deps.res, 200, importWorkspaceMigrationBundle(deps, body, deps.auth.name)); return true;
  } catch (err) {
    if (err instanceof ConfigError) deps.sendError(deps.res, err.status, err.code, err.message);
    else deps.sendError(deps.res, 500, "internal", err instanceof Error ? err.message : "工作区迁移失败");
    return true;
  }
}
