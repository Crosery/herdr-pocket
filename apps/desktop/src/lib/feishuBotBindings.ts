/** Desktop client types, pure helpers, demo simulation, and REST transport for T-072 Feishu Bot bindings. */
import { resolveRelaySubpathUrl, sanitizeConnectorQrUrl, type SocialProvisionAttemptView } from "@herdr-pocket/protocol";
import { isMockServer } from "./mock";
import { getActiveToken } from "./relay";
import { settingsStore } from "./store";

export const FEISHU_SCENARIO_MODES = ["owner_dm", "work_group_oncall", "multi_bot_war_room", "quiet_observer"] as const;
export type FeishuScenarioMode = (typeof FEISHU_SCENARIO_MODES)[number];
export const FEISHU_IDENTITY_SYNC_STATES = ["in_sync", "name_drift", "avatar_drift", "scope_missing", "unknown"] as const;
export type FeishuIdentitySyncState = (typeof FEISHU_IDENTITY_SYNC_STATES)[number];
export const FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH = 4;
export const FEISHU_BOT_CHAIN_DEPTH_MIN = 1;
export const FEISHU_BOT_CHAIN_DEPTH_MAX = 8;
export const FEISHU_GROUP_DEFAULT_ARBITER_DEADLINE_MS = 3_500;
export const FEISHU_GROUP_CONTEXT_MAX_MESSAGES = 20;
export const FEISHU_GROUP_CONTEXT_WINDOW_MS = 15 * 60_000;
export type FeishuBotRegion = "feishu" | "lark";
export type FeishuTargetKind = "main" | "project";

export interface FeishuBotIdentityView {
  connectorId: string; bindingId: string; bindingVersion: number; targetKind: FeishuTargetKind;
  botId?: string; botGeneration?: number; region: FeishuBotRegion; appIdHint?: string; botOpenId?: string;
  feishuName?: string; feishuAvatarUrl?: string; assistantName: string; assistantAvatarId?: string;
  syncStates: FeishuIdentitySyncState[]; consoleUrl?: string;
  groupMsgCapability: "full" | "mention_only" | "include_bot" | "unknown";
  defaultScenario: FeishuScenarioMode; allowPeerDm?: boolean; pureLlmReplyEnabled: boolean; botToBotThreadEnabled: boolean;
  maxBotChainDepth: number; lastProbedAt?: number; status: "active" | "pending" | "revoked" | "error";
}
export interface FeishuRoomPolicyView {
  bindingId: string; roomId: string; roomName?: string; scenario: FeishuScenarioMode;
  pureLlmEnabled: boolean; allowBotToBotInThread: boolean; allowInternalConsult: boolean;
  maxBotChainDepth: number; cooldownMs: number; hourlyMax: number;
  quietStartHour?: number; quietEndHour?: number; enabled: boolean; updatedAt: number;
}
export interface FeishuGroupSummary { chatId: string; name: string; memberCount?: number }
export type FeishuBotProvisionAttemptView = SocialProvisionAttemptView & { targetKind?: FeishuTargetKind; targetBotId?: string };
export interface FeishuBindingsResponse { ok: true; bindings: FeishuBotIdentityView[]; roomPolicies: FeishuRoomPolicyView[] }
export interface FeishuBeginProvisionParams { targetKind: FeishuTargetKind; botId?: string; region?: FeishuBotRegion; name?: string; desc?: string; scenario?: FeishuScenarioMode; allowPeerDm?: boolean }
export interface FeishuBindingPatch { defaultScenario?: FeishuScenarioMode; allowPeerDm?: boolean; pureLlmReplyEnabled?: boolean; botToBotThreadEnabled?: boolean; maxBotChainDepth?: number }
export interface FeishuRoomPolicyInput {
  bindingId: string; roomName?: string; scenario: FeishuScenarioMode; pureLlmEnabled: boolean;
  allowBotToBotInThread: boolean; allowInternalConsult?: boolean; maxBotChainDepth?: number;
  cooldownMs?: number; hourlyMax?: number; enabled?: boolean;
}
export interface FeishuBindingClientOptions { fetchImpl?: typeof fetch; serverOverride?: string; tokenOverride?: string; signal?: AbortSignal; demoMode?: boolean }
export interface FeishuSyncDriftSummary {
  tone: "mint" | "warn" | "neutral"; label: string;
  badges: Array<{ state: FeishuIdentitySyncState; label: string; tone: "mint" | "warn" | "neutral" }>;
  hasDrift: boolean; hasNameDrift: boolean; hasAvatarDrift: boolean; hasScopeMissing: boolean;
}

export const FEISHU_SCENARIO_OPTIONS: ReadonlyArray<{ value: FeishuScenarioMode; label: string; hint: string }> = [
  { value: "owner_dm", label: "主人私聊", hint: "仅响应你的飞书私聊消息" },
  { value: "work_group_oncall", label: "工作群值守", hint: "在工作群内按上下文值守与回复" },
  { value: "multi_bot_war_room", label: "多助理项目群", hint: "支持多位助理在项目群话题内接力协作" },
  { value: "quiet_observer", label: "安静观察", hint: "静默关注群内动态，仅在必要时提醒" },
];
const SCENARIO_LABELS: Readonly<Record<FeishuScenarioMode, string>> = {
  owner_dm: "主人私聊", work_group_oncall: "工作群值守", multi_bot_war_room: "多助理项目群", quiet_observer: "安静观察",
};
const DRIFT_META: Readonly<Record<FeishuIdentitySyncState, { label: string; tone: "mint" | "warn" | "neutral" }>> = {
  in_sync: { label: "已同步", tone: "mint" }, name_drift: { label: "名称有差异", tone: "warn" },
  avatar_drift: { label: "头像有差异", tone: "warn" }, scope_missing: { label: "缺少群权限", tone: "warn" },
  unknown: { label: "待核对资料", tone: "neutral" },
};
const CAP_LABELS: Readonly<Record<FeishuBotIdentityView["groupMsgCapability"], string>> = {
  full: "全群消息", include_bot: "含 Bot 接力", mention_only: "仅 @ 触发", unknown: "群权限待检测",
};

export function formatFeishuScenarioLabel(mode: FeishuScenarioMode): string { return SCENARIO_LABELS[mode] ?? "主人私聊"; }
export function formatFeishuGroupCapabilityLabel(cap: FeishuBotIdentityView["groupMsgCapability"]): string { return CAP_LABELS[cap] ?? "群权限待检测"; }
export function clampFeishuBotChainDepth(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH;
  return Math.max(FEISHU_BOT_CHAIN_DEPTH_MIN, Math.min(FEISHU_BOT_CHAIN_DEPTH_MAX, Math.round(value)));
}
export function describeFeishuSyncDrift(syncStates: readonly FeishuIdentitySyncState[] | undefined): FeishuSyncDriftSummary {
  const unique = Array.from(new Set(syncStates?.length ? syncStates : (["unknown"] as const)));
  const hasNameDrift = unique.includes("name_drift");
  const hasAvatarDrift = unique.includes("avatar_drift");
  const hasScopeMissing = unique.includes("scope_missing");
  const hasDrift = hasNameDrift || hasAvatarDrift || hasScopeMissing;
  const badges = (hasDrift ? unique.filter((s) => s !== "in_sync") : unique).map((state) => ({ state, ...(DRIFT_META[state] ?? DRIFT_META.unknown) }));
  const primary = badges[0] ?? { state: "unknown" as const, ...DRIFT_META.unknown };
  return { tone: hasDrift ? "warn" : primary.tone, label: primary.label, badges, hasDrift, hasNameDrift, hasAvatarDrift, hasScopeMissing };
}
export function findFeishuBindingForAssistant(bindings: readonly FeishuBotIdentityView[], targetKind: FeishuTargetKind, botId?: string): FeishuBotIdentityView | undefined {
  return bindings.find((b) => b.status !== "revoked" && b.targetKind === targetKind && (targetKind === "main" || b.botId === botId));
}
export function resolveFeishuConsoleUrl(binding: Pick<FeishuBotIdentityView, "consoleUrl" | "region">): string {
  const safe = binding.consoleUrl?.trim() ? sanitizeConnectorQrUrl(binding.consoleUrl.trim(), "feishu") : undefined;
  return safe ?? (binding.region === "lark" ? "https://open.larksuite.com/app" : "https://open.feishu.cn/app");
}

const DEMO_TTL_MS = 5 * 60_000, REQUEST_TIMEOUT_MS = 15_000, BASE_PATH = "/v1/assistant/feishu", SOCIAL_PROVISION_PATH = "/v1/assistant/social/provision";
let demoSeq = 1, demoBindings: FeishuBotIdentityView[] = [], demoRoomPolicies: FeishuRoomPolicyView[] = [];
const demoAttempts = new Map<string, { attempt: FeishuBotProvisionAttemptView; params: FeishuBeginProvisionParams }>();
const demoGroups: FeishuGroupSummary[] = [{ chatId: "oc_demo_warroom", name: "产品研发项目群", memberCount: 8 }, { chatId: "oc_demo_oncall", name: "日常值守通知群", memberCount: 5 }];
export function isDemoMode(opts?: FeishuBindingClientOptions): boolean {
  return typeof opts?.demoMode === "boolean" ? opts.demoMode : Boolean((opts?.serverOverride ?? settingsStore.get().server) && isMockServer(opts?.serverOverride ?? settingsStore.get().server));
}
export function resetDemoFeishuBindingsState(): void { demoSeq = 1; demoBindings = []; demoRoomPolicies = []; demoAttempts.clear(); }
export function seedDemoFeishuBindings(bindings: FeishuBotIdentityView[], roomPolicies: FeishuRoomPolicyView[] = []): void {
  demoBindings = bindings.map((b) => ({ ...b, syncStates: [...b.syncStates] }));
  demoRoomPolicies = roomPolicies.map((p) => ({ ...p }));
}

function demoProvisionComplete(rec: { attempt: FeishuBotProvisionAttemptView; params: FeishuBeginProvisionParams }): FeishuBotProvisionAttemptView {
  const { params, attempt } = rec, baseName = params.name?.trim() || (params.targetKind === "main" ? "小羊" : "协作助理");
  const region: FeishuBotRegion = params.region === "lark" ? "lark" : "feishu", bindingId = `fb_demo_${demoSeq++}`, connectorId = `conn_demo_${bindingId}`;
  const appIdHint = `cli_demo_${String(demoSeq).padStart(4, "0")}`, feishuName = `${baseName}（飞书）`;
  const binding: FeishuBotIdentityView = {
    connectorId, bindingId, bindingVersion: 1, targetKind: params.targetKind,
    ...(params.targetKind === "project" && params.botId ? { botId: params.botId, botGeneration: 1 } : {}),
    region, appIdHint, botOpenId: `ou_demo_${bindingId}`, feishuName, assistantName: baseName, syncStates: ["name_drift"],
    consoleUrl: `https://${region === "lark" ? "open.larksuite.com" : "open.feishu.cn"}/app/${appIdHint}/baseinfo`,
    groupMsgCapability: "include_bot", defaultScenario: params.scenario ?? (params.targetKind === "project" ? "multi_bot_war_room" : "owner_dm"),
    allowPeerDm: params.allowPeerDm === true,
    pureLlmReplyEnabled: true, botToBotThreadEnabled: params.targetKind === "project", maxBotChainDepth: FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH, lastProbedAt: Date.now(), status: "active",
  };
  demoBindings = [...demoBindings.filter((b) => !(b.targetKind === binding.targetKind && (binding.targetKind === "main" || b.botId === binding.botId))), binding];
  const done: FeishuBotProvisionAttemptView = { ...attempt, status: "connected", statusText: "已完成飞书机器人绑定", connectorId, connectorLabel: feishuName };
  demoAttempts.set(attempt.id, { attempt: done, params });
  return done;
}

async function requestFeishuJson<T>(path: string, method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", body?: unknown, opts: FeishuBindingClientOptions = {}): Promise<T> {
  const server = opts.serverOverride ?? settingsStore.get().server;
  const url = server ? resolveRelaySubpathUrl(server, path) : null;
  if (!url) throw new Error("尚未连接到中继服务，请稍后重试");
  const token = opts.tokenOverride ?? getActiveToken() ?? undefined;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (opts.signal) { if (opts.signal.aborted) controller.abort(); else opts.signal.addEventListener("abort", onAbort, { once: true }); }
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await (opts.fetchImpl ?? globalThis.fetch)(url, {
      method, signal: controller.signal,
      headers: { accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const data = (await res.json().catch(() => null)) as (T & { ok?: unknown; error?: { message?: string } | string; message?: string }) | null;
    if (!res.ok || !data || data.ok === false) {
      const msg = (typeof data?.error === "object" && data.error?.message) || (typeof data?.error === "string" && data.error) || (typeof data?.message === "string" && data.message.trim()) || `请求失败（HTTP ${res.status}）`;
      throw new Error(msg);
    }
    return data;
  } finally { clearTimeout(timer); opts.signal?.removeEventListener("abort", onAbort); }
}

export async function fetchFeishuBindings(opts: FeishuBindingClientOptions = {}): Promise<FeishuBindingsResponse> {
  if (isDemoMode(opts)) return { ok: true, bindings: demoBindings.map((b) => ({ ...b, syncStates: [...b.syncStates] })), roomPolicies: demoRoomPolicies.map((p) => ({ ...p })) };
  return requestFeishuJson(`${BASE_PATH}/bindings`, "GET", undefined, opts);
}
export async function beginFeishuBotProvision(params: FeishuBeginProvisionParams, opts: FeishuBindingClientOptions = {}): Promise<{ ok: true; attempt: FeishuBotProvisionAttemptView }> {
  if (isDemoMode(opts)) {
    const now = Date.now();
    const id = `sp_feishu_demo_${demoSeq++}`;
    const host = params.region === "lark" ? "open.larksuite.com" : "open.feishu.cn";
    const attempt: FeishuBotProvisionAttemptView = {
      id, platform: "feishu", status: "pending", qrUrl: `https://${host}/page/launcher?demo_attempt=${encodeURIComponent(id)}`,
      instruction: "演示模式：扫码或点击模拟完成即可体验绑定", statusText: "等待飞书扫码确认…", createdAt: now, expiresAt: now + DEMO_TTL_MS,
      targetKind: params.targetKind, ...(params.botId ? { targetBotId: params.botId } : {}),
    };
    demoAttempts.set(id, { attempt, params });
    return { ok: true, attempt };
  }
  return requestFeishuJson(`${BASE_PATH}/provision/begin`, "POST", params, opts);
}
export async function pollFeishuBotProvision(attemptId: string, opts: FeishuBindingClientOptions = {}): Promise<FeishuBotProvisionAttemptView> {
  if (isDemoMode(opts)) {
    const rec = demoAttempts.get(attemptId);
    if (!rec) throw new Error("授权链接已过期，请刷新重试");
    return rec.attempt.status === "connected" ? rec.attempt : demoProvisionComplete(rec);
  }
  return requestFeishuJson(`${SOCIAL_PROVISION_PATH}/${encodeURIComponent(attemptId)}`, "GET", undefined, opts);
}
export async function cancelFeishuBotProvision(attemptId: string, opts: FeishuBindingClientOptions = {}): Promise<void> {
  if (isDemoMode(opts)) { demoAttempts.delete(attemptId); return; }
  await requestFeishuJson(`${SOCIAL_PROVISION_PATH}/${encodeURIComponent(attemptId)}/cancel`, "POST", {}, opts).catch(() => {});
}
export async function syncFeishuBotIdentity(bindingId: string, direction: "probe" | "pull_to_assistant", opts: FeishuBindingClientOptions = {}): Promise<{ ok: true; binding: FeishuBotIdentityView; updatedAssistant?: { name?: string } }> {
  if (isDemoMode(opts)) {
    const cur = demoBindings.find((b) => b.bindingId === bindingId && b.status !== "revoked");
    if (!cur) throw new Error("未找到该飞书机器人绑定");
    const now = Date.now();
    if (direction === "pull_to_assistant") {
      const remoteName = cur.feishuName?.trim();
      if (!remoteName) throw new Error("飞书侧未返回机器人名称，无法覆写本地名称");
      const rest = cur.syncStates.filter((s) => s !== "name_drift");
      const updated: FeishuBotIdentityView = { ...cur, assistantName: remoteName, syncStates: rest.length ? rest : ["in_sync"], lastProbedAt: now, bindingVersion: cur.bindingVersion + 1 };
      demoBindings = demoBindings.map((b) => (b.bindingId === bindingId ? updated : b));
      return { ok: true, binding: { ...updated, syncStates: [...updated.syncStates] }, updatedAssistant: { name: remoteName } };
    }
    const remoteName = cur.feishuName?.trim();
    const states: FeishuIdentitySyncState[] = !remoteName ? ["unknown"] : remoteName !== cur.assistantName ? ["name_drift"] : ["in_sync"];
    const probed: FeishuBotIdentityView = { ...cur, syncStates: states, lastProbedAt: now };
    demoBindings = demoBindings.map((b) => (b.bindingId === bindingId ? probed : b));
    return { ok: true, binding: { ...probed, syncStates: [...probed.syncStates] } };
  }
  return requestFeishuJson(`${BASE_PATH}/bindings/${encodeURIComponent(bindingId)}/sync`, "POST", { direction }, opts);
}
export async function updateFeishuBotBinding(bindingId: string, patch: FeishuBindingPatch, opts: FeishuBindingClientOptions = {}): Promise<{ ok: true; binding: FeishuBotIdentityView }> {
  const clean: FeishuBindingPatch = { ...patch, ...(patch.maxBotChainDepth !== undefined ? { maxBotChainDepth: clampFeishuBotChainDepth(patch.maxBotChainDepth) } : {}) };
  if (isDemoMode(opts)) {
    const cur = demoBindings.find((b) => b.bindingId === bindingId && b.status !== "revoked");
    if (!cur) throw new Error("未找到该飞书机器人绑定");
    const updated: FeishuBotIdentityView = { ...cur, ...clean, bindingVersion: cur.bindingVersion + 1 };
    demoBindings = demoBindings.map((b) => (b.bindingId === bindingId ? updated : b));
    return { ok: true, binding: { ...updated, syncStates: [...updated.syncStates] } };
  }
  return requestFeishuJson(`${BASE_PATH}/bindings/${encodeURIComponent(bindingId)}`, "PATCH", clean, opts);
}
export async function revokeFeishuBotBinding(bindingId: string, opts: FeishuBindingClientOptions = {}): Promise<{ ok: true; revoked: true }> {
  if (isDemoMode(opts)) {
    demoBindings = demoBindings.filter((b) => b.bindingId !== bindingId);
    demoRoomPolicies = demoRoomPolicies.filter((p) => p.bindingId !== bindingId);
    return { ok: true, revoked: true };
  }
  return requestFeishuJson(`${BASE_PATH}/bindings/${encodeURIComponent(bindingId)}`, "DELETE", undefined, opts);
}
export type FeishuReadBackCheck =
  | { ok: true; binding: FeishuBotIdentityView; roomPolicies: FeishuRoomPolicyView[] }
  | { ok: false; revoked: boolean; error: string };

export function readFeishuClientError(err: unknown, fallback: string): string {
  const msg = err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
    ? (err as { message: string }).message.trim()
    : "";
  return msg || fallback;
}

export function validateFeishuBindingReadBack(readBack: unknown, bindingId: string): FeishuReadBackCheck {
  const rec = readBack && typeof readBack === "object" ? (readBack as Omit<Partial<FeishuBindingsResponse>, "ok"> & { ok?: unknown; error?: unknown }) : null;
  if (!rec || rec.ok === false || !Array.isArray(rec.bindings) || !Array.isArray(rec.roomPolicies)) {
    const detail = typeof rec?.error === "string" && rec.error.trim() ? `（${rec.error.trim()}）` : "";
    return { ok: false, revoked: false, error: `回读飞书绑定与群策略数据不完整${detail}，请刷新确认` };
  }
  const found = rec.bindings.find((b) => b.bindingId === bindingId) ?? null;
  if (!found) {
    return { ok: false, revoked: false, error: "回读未找到当前飞书机器人绑定，请刷新确认" };
  }
  if (found.status === "revoked") {
    return { ok: false, revoked: true, error: "当前飞书机器人绑定已解除，操作未生效，请刷新或重新绑定" };
  }
  return { ok: true, binding: found, roomPolicies: rec.roomPolicies.filter((p) => p.bindingId === bindingId) };
}

export function formatFeishuRoomStatusLabel(
  binding: Pick<FeishuBotIdentityView, "defaultScenario">,
  policy: FeishuRoomPolicyView | undefined,
): string {
  if (policy) {
    if (!policy.enabled) return "已单独停用（仅主人私聊）";
    return `已单独开启（${formatFeishuScenarioLabel(policy.scenario)}${policy.pureLlmEnabled ? " · 自主判断" : " · 仅 @ 回复"}）`;
  }
  return binding.defaultScenario === "owner_dm"
    ? "跟随默认（仅主人私聊，未开放群友 @）"
    : `跟随默认（${formatFeishuScenarioLabel(binding.defaultScenario)} · 仅 @ 回复）`;
}

export function buildFeishuGroupPermissionSummary(
  binding: Pick<FeishuBotIdentityView, "defaultScenario" | "groupMsgCapability">,
  roomPolicies: readonly FeishuRoomPolicyView[],
): { title: string; detail: string; toggleLabel: string } {
  const enabledCount = roomPolicies.filter((p) => p.enabled).length;
  const disabledCount = roomPolicies.filter((p) => !p.enabled).length;
  const capLabel = formatFeishuGroupCapabilityLabel(binding.groupMsgCapability);
  if (binding.defaultScenario === "owner_dm") {
    return {
      title: enabledCount > 0
        ? `已绑定 · 默认仅你私聊（另有 ${enabledCount} 个群已单独开启）`
        : "已绑定 · 当前仅响应你的私聊（群友 @ 默认不回复）",
      detail: `现在只有你私聊时会回复；群里别人 @ 助理默认不会回复，如需在某个群里答复，请在下方点「开启本群」。当前群权限：${capLabel}。`,
      toggleLabel: "开启群聊响应",
    };
  }
  const modeLabel = formatFeishuScenarioLabel(binding.defaultScenario);
  return {
    title: disabledCount > 0
      ? `已绑定 · 默认群聊响应（${modeLabel}，已停用 ${disabledCount} 个群）`
      : `已绑定 · 默认群聊响应（${modeLabel}）`,
    detail: `已加入的群里，大家 @ 助理就会收到回复（群里不会翻看或说出你的私人记忆和私密信息）；不想在某个群回复，可在下方点「停用本群」。当前群权限：${capLabel}。`,
    toggleLabel: "切回仅私聊",
  };
}

export function buildFeishuRoomPolicyPayload(
  binding: Pick<FeishuBotIdentityView, "bindingId" | "defaultScenario" | "pureLlmReplyEnabled" | "botToBotThreadEnabled" | "maxBotChainDepth">,
  mode: "enable" | "disable" | "apply_current",
  roomName?: string,
): FeishuRoomPolicyInput {
  const shouldDisable = mode === "disable" || (mode === "apply_current" && binding.defaultScenario === "owner_dm");
  if (shouldDisable) {
    return {
      bindingId: binding.bindingId,
      ...(roomName ? { roomName } : {}),
      scenario: "owner_dm",
      pureLlmEnabled: false,
      allowBotToBotInThread: false,
      maxBotChainDepth: clampFeishuBotChainDepth(binding.maxBotChainDepth),
      enabled: false,
    };
  }
  const scenario: FeishuScenarioMode = binding.defaultScenario === "owner_dm" ? "work_group_oncall" : binding.defaultScenario;
  return {
    bindingId: binding.bindingId,
    ...(roomName ? { roomName } : {}),
    scenario,
    pureLlmEnabled: binding.defaultScenario === "owner_dm" ? false : binding.pureLlmReplyEnabled,
    allowBotToBotInThread: binding.botToBotThreadEnabled && scenario === "multi_bot_war_room",
    maxBotChainDepth: clampFeishuBotChainDepth(binding.maxBotChainDepth),
    enabled: true,
  };
}

export async function upsertFeishuRoomPolicy(roomId: string, body: FeishuRoomPolicyInput, opts: FeishuBindingClientOptions = {}): Promise<{ ok: true; policy: FeishuRoomPolicyView }> {
  const isPrivateOnly = body.scenario === "owner_dm";
  const payload = {
    ...body,
    ...(isPrivateOnly ? { enabled: false, pureLlmEnabled: false, allowBotToBotInThread: false } : {}),
    ...(body.maxBotChainDepth !== undefined ? { maxBotChainDepth: clampFeishuBotChainDepth(body.maxBotChainDepth) } : {}),
  };
  if (isDemoMode(opts)) {
    const policy: FeishuRoomPolicyView = {
      bindingId: payload.bindingId, roomId, ...(payload.roomName ? { roomName: payload.roomName } : {}),
      scenario: payload.scenario, pureLlmEnabled: payload.pureLlmEnabled, allowBotToBotInThread: payload.allowBotToBotInThread,
      allowInternalConsult: payload.allowInternalConsult ?? true, maxBotChainDepth: clampFeishuBotChainDepth(payload.maxBotChainDepth),
      cooldownMs: payload.cooldownMs ?? 3_000, hourlyMax: payload.hourlyMax ?? 60, enabled: payload.enabled ?? true, updatedAt: Date.now(),
    };
    demoRoomPolicies = [...demoRoomPolicies.filter((p) => !(p.roomId === roomId && p.bindingId === payload.bindingId)), policy];
    return { ok: true, policy };
  }
  return requestFeishuJson(`${BASE_PATH}/rooms/${encodeURIComponent(roomId)}/policy`, "PUT", payload, opts);
}
export async function deleteFeishuRoomPolicy(roomId: string, bindingId: string, opts: FeishuBindingClientOptions = {}): Promise<{ ok: true; deleted: boolean }> {
  if (isDemoMode(opts)) {
    const before = demoRoomPolicies.length;
    demoRoomPolicies = demoRoomPolicies.filter((p) => !(p.roomId === roomId && p.bindingId === bindingId));
    return { ok: true, deleted: demoRoomPolicies.length < before };
  }
  return requestFeishuJson(`${BASE_PATH}/rooms/${encodeURIComponent(roomId)}/policy?bindingId=${encodeURIComponent(bindingId)}`, "DELETE", undefined, opts);
}
export async function listFeishuGroups(bindingId?: string, opts: FeishuBindingClientOptions = {}): Promise<{ ok: true; groups: FeishuGroupSummary[] }> {
  if (isDemoMode(opts)) return { ok: true, groups: demoGroups.map((g) => ({ ...g })) };
  return requestFeishuJson(`${BASE_PATH}/groups${bindingId ? `?bindingId=${encodeURIComponent(bindingId)}` : ""}`, "GET", undefined, opts);
}
export async function inviteFeishuBotsToGroup(chatId: string, bindingIds: string[], opts: FeishuBindingClientOptions = {}): Promise<{ ok: true; invited: string[]; failed: Array<{ bindingId: string; error: string }> }> {
  if (isDemoMode(opts)) {
    const active = new Set(demoBindings.filter((b) => b.status === "active").map((b) => b.bindingId));
    const invited: string[] = [];
    const failed: Array<{ bindingId: string; error: string }> = [];
    for (const id of bindingIds) { if (active.has(id)) invited.push(id); else failed.push({ bindingId: id, error: "机器人未绑定或已停用" }); }
    return { ok: true, invited, failed };
  }
  return requestFeishuJson(`${BASE_PATH}/groups/${encodeURIComponent(chatId)}/invite-bots`, "POST", { bindingIds }, opts);
}
