import * as SecureStore from "expo-secure-store";
import { clearMobileAssistantAttachmentCache } from "./assistantAttachments";

const KEY = "herdr-pocket.device-token";

/**
 * In-memory cache + single-flight loader so hot REST/applog paths do not incur
 * repeated native Keychain/Keystore IPC round-trips on every request.
 */
let cachedToken: string | null | undefined;
let inFlightTokenLoad: Promise<string | null> | null = null;
let cacheEpoch = 0;
export function getMobileTokenEpoch(): number { return cacheEpoch; }

export async function loadToken(): Promise<string | null> {
  if (cachedToken !== undefined) return cachedToken;
  if (inFlightTokenLoad) return inFlightTokenLoad;
  const startedEpoch = cacheEpoch;
  const req = SecureStore.getItemAsync(KEY)
    .then((val) => {
      const normalized = val ?? null;
      if (cacheEpoch === startedEpoch) {
        cachedToken = normalized;
      }
      return cacheEpoch === startedEpoch ? normalized : (cachedToken ?? null);
    })
    .catch(() => null)
    .finally(() => {
      if (inFlightTokenLoad === req) inFlightTokenLoad = null;
    });
  inFlightTokenLoad = req;
  return req;
}

export async function saveToken(token: string): Promise<void> {
  clearMobileAssistantAttachmentCache();
  await SecureStore.setItemAsync(KEY, token);
  cacheEpoch += 1;
  cachedToken = token;
  inFlightTokenLoad = null;
  clearMobileAssistantAttachmentCache();
}

export async function clearToken(): Promise<void> {
  clearMobileAssistantAttachmentCache();
  cacheEpoch += 1;
  cachedToken = null;
  inFlightTokenLoad = null;
  await SecureStore.deleteItemAsync(KEY).catch(() => undefined);
}

/** Resets the in-memory cache so tests can verify cold SecureStore reads cleanly. */
export function resetTokenCacheForTests(): void {
  cacheEpoch += 1;
  cachedToken = undefined;
  inFlightTokenLoad = null;
}
