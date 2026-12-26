import {
  BOT_PRESET_TEMPLATES, BOT_ROLE_KINDS, BOT_SPECIALTY_MAX_CHARS, PROJECT_BOT_LIMITS, PROJECT_ID_RE,
  isBotAvatarId, type BotCollaborationFields,
} from "@herdr-pocket/protocol";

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

const PROFILE_KEYS = ["avatarId", "templateId", "deviceId", "spaceId", "spaceName", "boundAgentKey", "roleKind", "skills", "specialty", "handoffGrants"] as const;
function profileFields(raw: Record<string, unknown>): BotCollaborationFields {
  return Object.fromEntries(PROFILE_KEYS.filter(k => raw[k] !== undefined).map(k => [k, raw[k]]));
}

export function profilePatch(raw: Record<string, unknown>): BotCollaborationFields {
  if (Object.hasOwn(raw, "avatarUrl") || Object.hasOwn(raw, "avatarAssetId")) invalid("请选择内置头像");
  return profileFields(raw);
}

/** Unknown legacy fields are not image sources and must not escape in read models. */
export function storedProfile(raw: BotCollaborationFields): BotCollaborationFields {
  const out = profileFields({ ...raw });
  if (!isBotAvatarId(out.avatarId)) delete out.avatarId;
  return out;
}

/** Explicit values override preset defaults. Never accept caller-supplied system fields. */
export function mergeBotProfile(id: string, patch: BotCollaborationFields, previous: BotCollaborationFields = {}): BotCollaborationFields {
  const out = storedProfile(previous);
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
  if (out.deviceId && out.boundAgentKey?.includes("/") && !out.boundAgentKey.startsWith(out.deviceId + "/")) {
    forbidden("绑定会话不属于这台设备");
  }
  return out;
}
