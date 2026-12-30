import { useMemo } from "react";
import { assistantConfigStore } from "../lib/assistant";
import { resolveSidebarAssistantAvatarSrc, assistantAvatarStore } from "../lib/assistantAvatarStore";
import { extractConnectedSocialChannels, type AssistantPhoneIdentityOption, type AssistantPhoneState } from "../lib/assistantPhoneState";
import { projectBotStore } from "../lib/projectBotClient";
import { defaultBotAvatarIdForRole, getBotAvatarOption } from "../lib/botAvatars";
import { assetUrl } from "../lib/bridge";
import { useAssistantDisplayName } from "./AssistantInlineWorkspace";

/**
 * A new project may appear in the roster before its phone snapshot arrives.
 * A provisional portrait is fine, borrowing the main assistant's inbox isn't.
 * A valid generation and accounts come only from the authoritative phone.
 */
export function usePhoneIdentities(phone: AssistantPhoneState) {
  const displayName = useAssistantDisplayName();
  const avatarSnap = assistantAvatarStore.use(s => s);
  const connectors = assistantConfigStore.use(s => s.config?.connectors);
  const projects = projectBotStore.use(s => s.overview?.projects);
  const mainAvatarSrc = useMemo(() => resolveSidebarAssistantAvatarSrc(avatarSnap.avatarId, assetUrl)
    || assetUrl("companions/color-xiaoyang/default.webp"), [avatarSnap.avatarId]);
  const assistantOptions = useMemo(() => {
    const snapshots = phone.serverBacked || phone.previewActive ? phone.assistants : [];
    const main = snapshots.find(a => a.id === "main");
    const list: AssistantPhoneIdentityOption[] = [{
      id: "main", name: displayName || "小羊", roleLabel: "主助理", roleColor: "#6552a0",
      generation: main ? main.generation : 1, connectedChannels: extractConnectedSocialChannels(connectors), ...main,
      avatarSrc: main?.avatarSrc || mainAvatarSrc,
    }];
    const ids = new Set(["main"]);
    for (const a of snapshots) {
      if (!a.id || ids.has(a.id)) continue;
      ids.add(a.id);
      list.push(a);
    }
    if (!phone.previewActive) for (const { bot } of projects ?? []) {
      if (!bot?.projectId || ids.has(bot.projectId)) continue;
      ids.add(bot.projectId);
      const face = getBotAvatarOption(bot.avatarId || defaultBotAvatarIdForRole(bot.roleKind, bot.templateId));
      list.push({
        id: bot.projectId, name: bot.name || bot.projectId, roleLabel: bot.specialty?.trim() || "专项助理",
        avatarSrc: assetUrl(face.asset), avatarPlate: face.plate, roleColor: bot.color,
        generation: bot.createdAt, connectedChannels: [],
      });
    }
    return list;
  }, [phone.serverBacked, phone.previewActive, phone.assistants, mainAvatarSrc, displayName, connectors, projects]);
  const currentAssistant = useMemo<AssistantPhoneIdentityOption>(
    () => assistantOptions.find(a => a.id === phone.activeAssistantId) ?? {
      id: phone.activeAssistantId, name: "正在同步", roleLabel: "专项助理", connectedChannels: [],
    }, [phone.activeAssistantId, assistantOptions],
  );
  return { currentAssistant, assistantOptions, avatarSnap, mainAvatarSrc, connectors };
}
