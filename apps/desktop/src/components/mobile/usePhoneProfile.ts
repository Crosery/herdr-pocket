import { useEffect, useSyncExternalStore } from "react";
import {
  createProfileDraft, readPreferences, type ProfileDraft,
} from "../../../../mobile/src/lib/phoneAssistantProfile";
import {
  assistantConfigStore, loadAssistantConfig, saveAssistantConfig, saveAssistantPrompt, updateAssistantSettings,
} from "../../lib/assistant";
import { assistantAvatarStore } from "../../lib/assistantAvatarStore";
import { settingsStore } from "../../lib/store";

// An editor can be dismissed during a save, then immediately reopened from the other surface.
// Keep one writer for the current pairing; switching A -> B -> A invalidates the first writer.
let draft: ProfileDraft | undefined;
let server = settingsStore.get().server;
let device = settingsStore.get().deviceId;
settingsStore.subscribe(() => {
  const next = settingsStore.get();
  if (next.server === server && next.deviceId === device) return;
  server = next.server;
  device = next.deviceId;
  draft?.invalidate();
  draft = undefined;
});

function writer(): ProfileDraft {
  if (draft) return draft;
  const instance = createProfileDraft({
    current: () => instance === draft,
    async rename(name) {
      const cfg = assistantConfigStore.get().config;
      if (!cfg) throw new Error("尚未读到助理设置");
      if (cfg.name !== name) {
        try {
          await saveAssistantConfig({ rev: cfg.rev, name });
        } catch (error) {
          if (instance === draft) await loadAssistantConfig();
          throw error;
        }
      }
      if (instance === draft) await updateAssistantSettings({ customName: name });
    },
    async choose(avatarId) {
      await updateAssistantSettings({ avatarId });
    },
    async latestBase() {
      if (!await loadAssistantConfig()) throw new Error("未能刷新偏好，请检查连接");
      return assistantConfigStore.get().prompts.find(p => p.id === "base");
    },
    async writeBase(change) {
      await saveAssistantPrompt("base", change);
    },
  });
  draft = instance;
  return instance;
}

export function usePhoneProfile() {
  const serverId = settingsStore.use(s => s.server);
  const deviceId = settingsStore.use(s => s.deviceId);
  const cfg = assistantConfigStore.use(s => s.config);
  const prompts = assistantConfigStore.use(s => s.prompts);
  const loading = assistantConfigStore.use(s => s.loading);
  const avatar = assistantAvatarStore.use(s => s.avatarId);
  const nickname = assistantAvatarStore.use(s => s.customName);
  const journal = writer();
  const state = useSyncExternalStore(journal.subscribe, journal.getSnapshot, journal.getSnapshot);
  useEffect(() => {
    if (!assistantConfigStore.get().loading) void loadAssistantConfig();
    return () => journal.dismiss();
  }, [journal, serverId, deviceId]);

  const base = prompts.find(p => p.id === "base");
  const prefs = readPreferences(base?.text ?? "");
  return {
    journal, state, cfg, prompts, loading,
    unavailable: prefs.error || (!base ? (loading ? "正在读取偏好…" : "尚未读到偏好") : ""),
    values: { name: nickname || cfg?.name || "", avatar, ...prefs, ...state.draft },
  };
}

export type PhoneProfile = ReturnType<typeof usePhoneProfile>;
