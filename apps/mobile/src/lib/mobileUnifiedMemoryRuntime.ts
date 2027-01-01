// Wire the projection only when a memory surface is opened. Register invalidations
// synchronously so that frames cannot race a pending module import.
import {
  createMemory, deleteMemory, loadMemories, onMobileMemoryInvalidated, updateMemory, useAssistantConfig,
} from "./assistantConfig";
import { onMobileFullSync } from "./mobileReconnectSync";
import { createMobileUnifiedMemoryClient } from "./mobileUnifiedMemories";

let defaultClient: ReturnType<typeof createMobileUnifiedMemoryClient> | null = null;

/** Lazily initialized app singleton wired to mobile auth, settings, legacy assistantConfig, and reconnect sync. */
export function getMobileUnifiedMemoryClient(): ReturnType<typeof createMobileUnifiedMemoryClient> {
  if (defaultClient) return defaultClient;
  const client = createMobileUnifiedMemoryClient({
    getAuth: async () => {
      const [{ useSettings }, { loadToken }, { isMockServer }] = await Promise.all([
        import("./store"),
        import("./auth"),
        import("./mockFlag"),
      ]);
      const server = useSettings.getState().server;
      if (!server) return { server: null, token: null };
      if (isMockServer(server)) return { server, token: null, isMock: true };
      const token = await loadToken();
      return { server, token, isMock: false };
    },
    legacy: {
      getLegacyNodes: () => useAssistantConfig.getState().memories ?? [],
      loadLegacy: async () => { await loadMemories(); },
      createLegacy: async (input) => (await createMemory(input)).node,
      updateLegacy: async (id, patch) => (await updateMemory(id, patch)).node,
      deleteLegacy: async (id) => { await deleteMemory(id); },
    },
  });
  defaultClient = client;
  onMobileMemoryInvalidated(() => {
    const st = client.useStore.getState();
    if (st.serverBacked) void client.load(st.assistantId);
  });
  onMobileFullSync(() => {
    const st = client.useStore.getState();
    if (st.items.length > 0 || st.serverBacked) void client.load(st.assistantId);
  });
  return client;
}
