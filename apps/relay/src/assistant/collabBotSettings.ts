import {
  BOT_EXECUTION_KEYS, botModelToChat, PROJECT_BOT_LIMITS, type CollabBotProfilePatch, type CollabBotSettings,
} from "@herdr-pocket/protocol";
import { conflict, invalid, missing, required } from "./botCollaborationProfile.ts";
import type { ProjectBotRuntime } from "./projectBotRuntime.ts";

const publicKeys = [...BOT_EXECUTION_KEYS, "avatarId", "name", "specialty", "skills", "linkedSpaces"] as const;
const privateKeys = ["revision", "confirmForget", "soul", "memory", "notes", "routines"] as const;
function select(raw: object, keys: readonly string[]) {
  return Object.fromEntries(Object.entries(raw).filter(([key]) => keys.includes(key)));
}

export function readCollabSettings(runtime: ProjectBotRuntime, projectId: string): CollabBotSettings {
  const bot = runtime.getBot(projectId);
  if (!bot) missing("未找到协作助理");
  return {
    bot: { projectId, name: bot.name, ...select(bot, publicKeys) },
    chatModel: botModelToChat(bot),
    profile: runtime.store.collaboration.archives.read(projectId),
  };
}

export function saveCollabSettings(runtime: ProjectBotRuntime, projectId: string, body: Record<string, unknown>) {
  const patch = select(body, publicKeys);
  const profile = select(body, privateKeys);
  if (Object.keys(patch).length + Object.keys(profile).length !== Object.keys(body).length) invalid("不支持的档案字段");
  if (patch.name !== undefined) patch.name = required(patch.name, PROJECT_BOT_LIMITS.maxNameChars);
  runtime.updateCollabBot(projectId, patch, profile as CollabBotProfilePatch);
  return readCollabSettings(runtime, projectId);
}

export function deleteCollabBot(runtime: ProjectBotRuntime, id: string, body: Record<string, unknown>) {
  const store = runtime.store.collaboration;
  return store.atomic(() => {
    const { profile, bot } = readCollabSettings(runtime, id);
    if (body.confirmName !== bot.name || body.revision !== profile.revision) conflict("请核对当前助理后再次确认删除");
    return { deleted: runtime.deleteBot(id) };
  });
}
