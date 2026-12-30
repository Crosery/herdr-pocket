import { useMemo } from "react";
import { assistantConfigStore, loadAssistantConfig } from "../lib/assistant";
import { assistantPhoneStore } from "../lib/assistantPhoneState";
import { isMockServer } from "../lib/mock";
import { mainPhoneConnectors } from "../lib/phoneConnectionCatalog";
import { phoneSyncEpoch, phoneSyncStore } from "../lib/phoneSyncState";
import { liveStore, settingsStore } from "../lib/store";

export function usePhoneConnections(assistantId: string) {
  const config = assistantConfigStore.use(s => s.config);
  const accounts = assistantPhoneStore.use(s => s.accounts);
  const preview = assistantPhoneStore.use(s => s.previewActive);
  const server = settingsStore.use(s => s.server);
  const online = liveStore.use(s => s.link === "online");
  const phase = phoneSyncStore.use(s => s.phase);
  const demo = isMockServer(server);
  const canConfigure = !preview && (demo || Boolean(server && online));
  const connectors = useMemo(() => {
    if (assistantId !== "main" || preview) return [];
    const main = mainPhoneConnectors(config?.connectors, accounts);
    // A Feishu connector can belong to another assistant. For live sessions,
    // only the phone snapshot can disambiguate the config's owner-wide rows.
    if (!server || demo) return main;
    const owned = new Set(accounts.filter(a => a.assistantId === "main").map(a => a.connectorId || a.id));
    return main.filter(c => c.kind !== "feishu" || (phase === "ready" && owned.has(c.id)));
  }, [assistantId, preview, config, accounts, server, demo, phase]);
  const reason = preview ? "预览中，不能修改连接。" :
    !canConfigure ? "未连接到中继，恢复连接后再授权。" :
      demo ? "演示模式，不会连接外部账号。" : null;
  return { connectors, demo, canConfigure, reason };
}

/** Local config saves and actual phone bindings have independent snapshots. */
export function refreshPhoneConnections(reloadConfig = true) {
  const { server } = settingsStore.get();
  if (!server || assistantPhoneStore.get().previewActive) return;
  if (reloadConfig) void loadAssistantConfig();
  if (isMockServer(server)) return;
  const epoch = phoneSyncEpoch();
  return import("../lib/assistantPhoneClient").then(({ loadSocialPhoneState }) =>
    epoch === phoneSyncEpoch() && loadSocialPhoneState()
  ).catch(() => false);
}
