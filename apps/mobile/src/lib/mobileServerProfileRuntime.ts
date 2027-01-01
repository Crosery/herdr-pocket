// Composition root: the profile domain does not load native storage or start a relay.
import { getMobileOfficialRelayUrl } from "./mobileOfficialRelay";
import { createMobileServerProfilesManager } from "./mobileServerProfiles";
import { startLink, stopLink } from "./relay";
import { useSettings } from "./store";

let singletonManager: ReturnType<typeof createMobileServerProfilesManager> | null = null;

/** App singleton wired to AsyncStorage, Expo SecureStore, useSettings, and Relay link lifecycle. */
export function getMobileServerProfilesManager(): ReturnType<typeof createMobileServerProfilesManager> {
  if (singletonManager) return singletonManager;
  singletonManager = createMobileServerProfilesManager({
    storage: {
      getItem: async (k) => (await import("@react-native-async-storage/async-storage")).default.getItem(k),
      setItem: async (k, v) => (await import("@react-native-async-storage/async-storage")).default.setItem(k, v),
    },
    vault: {
      getToken: async (k) => (await import("expo-secure-store")).getItemAsync(k),
      setToken: async (k, v) => (await import("expo-secure-store")).setItemAsync(k, v),
      deleteToken: async (k) => (await import("expo-secure-store")).deleteItemAsync(k),
    },
    runtime: {
      getCurrent: () => {
        const s = useSettings.getState();
        return { server: s.server, deviceId: s.deviceId, deviceName: s.deviceName };
      },
      loadActiveToken: async () => (await import("./auth")).loadToken(),
      saveActiveToken: async (tok) => (await import("./auth")).saveToken(tok),
      stopLink,
      startLink,
      applySettings: (patch) => useSettings.getState().set(patch),
      getOfficialRelayUrl: getMobileOfficialRelayUrl,
    },
  });
  return singletonManager;
}
