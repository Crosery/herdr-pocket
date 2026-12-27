import * as SecureStore from "expo-secure-store";
import { clearMobileAssistantAttachmentCache } from "./assistantAttachments";

const KEY = "herdr-pocket.device-token";

export async function loadToken(): Promise<string | null> {
  try {
    return await SecureStore.getItemAsync(KEY);
  } catch {
    return null;
  }
}

export async function saveToken(token: string): Promise<void> {
  clearMobileAssistantAttachmentCache();
  await SecureStore.setItemAsync(KEY, token);
  clearMobileAssistantAttachmentCache();
}

export async function clearToken(): Promise<void> {
  clearMobileAssistantAttachmentCache();
  await SecureStore.deleteItemAsync(KEY).catch(() => undefined);
}
