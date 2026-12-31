import {
  BOT_PRESET_TEMPLATES, BOT_ROLE_KINDS, BOT_SPECIALTY_MAX_CHARS, PROJECT_BOT_LIMITS, PROJECT_ID_RE,
  BOT_ALLOWED_TOOLS, BOT_EXECUTION_KEYS, botModelToChat, isBotAvatarId,
  normalizeCollabBotLinkedSpaces, validateCollabBotLinkedSpaces,
  type BotCollaborationFields, type BotExecutionFields,
} from "@herdr-pocket/protocol";

/** Common request, page and completed-answer envelope for collaboration transports. */
export const MAX_PROJECT_BOT_BODY_BYTES = 256 * 1024;

export class ProjectBotStoreError extends Error {
  readonly status: number;
  readonly code: "bad_request" | "forbidden" | "not_found" | "conflict";
  readonly details?: Record<string, unknown>;
  constructor(status: number, code: "bad_request" | "forbidden" | "not_found" | "conflict", message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function invalid(message: string): never { throw new ProjectBotStoreError(400, "bad_request", message); }
export function conflict(message: string): never { throw new ProjectBotStoreError(409, "conflict", message); }
export function forbidden(message: string): never { throw new ProjectBotStoreError(403, "forbidden", message); }
export function missing(message: string): never { throw new ProjectBotStoreError(404, "not_found", message); }

export function required(value: unknown, limit = Number(PROJECT_BOT_LIMITS.maxFieldChars)): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > limit || value.includes("\0")) invalid("内容不能为空或超出长度限制");
  return value.trim();
}

export function botId(value: unknown): string {
  if (typeof value !== "string" || !PROJECT_ID_RE.test(value)) invalid("无效的成员标识");
  return value;
}

export function botIds(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > PROJECT_BOT_LIMITS.maxBots) invalid("请提供有效的成员列表");
  return [...new Set(value.map(botId))];
}

const PROFILE_KEYS = ["avatarId", "templateId", "deviceId", "spaceId", "spaceName", "linkedSpaces", "boundAgentKey", "roleKind", "skills", "specialty", "handoffGrants"] as const;
function profileFields(raw: Record<string, unknown>): BotCollaborationFields {
  return Object.fromEntries(PROFILE_KEYS.filter(k => raw[k] !== undefined).map(k => [k, raw[k]]));
}

export function profilePatch(raw: Record<string, unknown>): BotCollaborationFields {
  if (Object.hasOwn(raw, "avatarUrl") || Object.hasOwn(raw, "avatarAssetId")) invalid("请选择内置头像");
  const execution = Object.fromEntries(BOT_EXECUTION_KEYS.filter(k => raw[k] !== undefined).map(k => [k, raw[k]]));
  return { ...profileFields(raw), ...execution };
}

/** Unknown legacy fields are not image sources and must not escape in read models. */
export function storedProfile(raw: BotCollaborationFields): BotCollaborationFields {
  return { ...storedBase(raw), ...mergeBotExecution(raw, {}) };
}

function storedBase(raw: BotCollaborationFields): BotCollaborationFields {
  const out = profileFields({ ...raw });
  if (!isBotAvatarId(out.avatarId)) delete out.avatarId;
  if (raw.linkedSpaces !== undefined) {
    if (Array.isArray(raw.linkedSpaces)) out.linkedSpaces = normalizeCollabBotLinkedSpaces(raw.linkedSpaces);
    else delete out.linkedSpaces;
  }
  return out;
}

/** Explicit values override preset defaults. Never accept caller-supplied system fields. */
export function mergeBotProfile(id: string, patch: BotCollaborationFields, previous: BotCollaborationFields = {}): BotCollaborationFields {
  const out = storedBase(previous);
  if (patch.avatarId !== undefined) {
    if (!isBotAvatarId(patch.avatarId)) invalid("请选择内置头像");
    out.avatarId = patch.avatarId;
  }
  if (patch.templateId !== undefined) {
    const preset = BOT_PRESET_TEMPLATES.find(p => p.id === patch.templateId);
    if (!preset) invalid("未知的角色模板");
    Object.assign(out, { templateId: preset.id, roleKind: preset.roleKind, specialty: preset.specialty, skills: [...preset.skills] });
  }
  for (const key of ["deviceId", "spaceId", "spaceName", "boundAgentKey", "specialty"] as const) {
    const raw = patch[key];
    if (raw === undefined) continue;
    if (raw === null || raw === "") delete out[key];
    else out[key] = required(raw, key === "specialty" ? BOT_SPECIALTY_MAX_CHARS : PROJECT_BOT_LIMITS.maxFieldChars);
  }
  if (patch.roleKind !== undefined) {
    if (!BOT_ROLE_KINDS.includes(patch.roleKind)) invalid("无效的角色");
    out.roleKind = patch.roleKind;
  }
  if (patch.skills !== undefined) {
    if (!Array.isArray(patch.skills) || patch.skills.length > PROJECT_BOT_LIMITS.maxBots) invalid("请提供有效的技能列表");
    out.skills = [...new Set(patch.skills.map(skill => required(skill, PROJECT_BOT_LIMITS.maxNameChars)))];
  }
  if (patch.handoffGrants !== undefined) {
    out.handoffGrants = botIds(patch.handoffGrants);
    if (out.handoffGrants.includes(id)) invalid("不能转交给自己");
  }
  if (patch.linkedSpaces !== undefined) {
    if (patch.linkedSpaces === null) {
      out.linkedSpaces = [];
    } else {
      const checked = validateCollabBotLinkedSpaces(patch.linkedSpaces);
      if (!checked.ok) invalid(checked.error);
      out.linkedSpaces = checked.spaces;
    }
  }
  if (out.deviceId && out.boundAgentKey?.includes("/") && !out.boundAgentKey.startsWith(out.deviceId + "/")) {
    forbidden("绑定会话不属于这台设备");
  }
  return { ...out, ...mergeBotExecution(previous, patch) };
}

// Match the configured provider's model field; never silently truncate a different model id.
const CONFIG_MODEL_LENGTH = 120;
const transportKeys = ["providerId", "model", "acpDeviceId", "acpHarness", "acpModel"] as const;

/** Validate only external references. Keep model names opaque (including slashes and colons). */
export function mergeBotExecution(previous: BotExecutionFields, patch: BotExecutionFields): BotExecutionFields {
  const next: BotExecutionFields = {};
  const mode = patch.executionMode === undefined ? previous.executionMode : patch.executionMode;
  const same = mode === previous.executionMode;
  if (mode !== undefined) next.executionMode = mode;
  for (const key of transportKeys) {
    const value = patch[key] === undefined && same ? previous[key] : patch[key];
    if (value === undefined || value === "") continue;
    if (mode !== (key.startsWith("acp") ? "acp" : "cloud")) invalid("模型字段与执行方式不匹配");
    const id = required(value, key === "model" ? CONFIG_MODEL_LENGTH : PROJECT_BOT_LIMITS.maxFieldChars);
    if (/[\p{Cc}\p{Cf}]/u.test(id)) invalid("无效的模型或设备标识");
    next[key] = id;
  }
  const option = <K extends keyof BotExecutionFields>(k: K) => patch[k] === undefined ? previous[k] : patch[k];
  const enabled = option("enabled");
  if (enabled !== undefined) {
    if (typeof enabled !== "boolean") invalid("请指定助理是否启用");
    next.enabled = enabled;
  }
  const limit = option("dailyTurnLimit");
  if (limit !== undefined) {
    if (!Number.isSafeInteger(limit) || limit < 0) invalid("每日轮数须为非负整数");
    next.dailyTurnLimit = limit;
  }
  const tools = option("allowedTools");
  if (tools !== undefined) {
    if (!Array.isArray(tools) || tools.some(t => !BOT_ALLOWED_TOOLS.includes(t))) invalid("该工具不在允许范围内");
    next.allowedTools = [...new Set(tools)];
  }
  const effort = option("thinkingEffort");
  if (effort !== undefined) {
    if (typeof effort !== "string") invalid("请选择推理强度");
    next.thinkingEffort = effort;
  }
  try { botModelToChat(next); }
  catch (e) { invalid((e as Error).message); }
  return next;
}

export function executionChanged(a: BotExecutionFields, b: BotExecutionFields): boolean {
  return BOT_EXECUTION_KEYS.some(k => JSON.stringify(a[k]) !== JSON.stringify(b[k]));
}
