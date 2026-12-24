/**
 * Desktop native persistent key storage bridge (`~/.config/herdr-pocket/tea-keys.json` via Tauri IPC)
 * with transparent `localStorage` fallback for browser / H5 / Node test environments.
 */
import { generateTeaVaultSyncKey, type TeaKeyStorage } from "@herdr-pocket/protocol";
import { isTauri } from "./bridge";

const VAULT_SYNC_KEY_PREFIX = "herdr.tea.vaultSyncKey.v1.";
const PUBLIC_RELAY_DEFAULT_SECRET_RE = /^herdr-tea-vault-default::/i;

function normalizeServerTag(serverUrl: string): string {
  return serverUrl.trim().replace(/\/+$/, "").toLowerCase() || "default";
}

export function desktopVaultSyncStorageKey(serverUrl: string): string {
  return `${VAULT_SYNC_KEY_PREFIX}${normalizeServerTag(serverUrl)}`;
}

async function tauriInvoke<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  const mod = await import("@tauri-apps/api/core");
  return mod.invoke<T>(cmd, args);
}

export async function readNativeTeaKey(key: string): Promise<string | null> {
  if (!isTauri()) return null;
  try {
    const val = await tauriInvoke<string | null>("tea_keys_read", { key });
    return typeof val === "string" && val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

export async function writeNativeTeaKey(key: string, value: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await tauriInvoke("tea_keys_write", { key, value });
  } catch {
    // Non-fatal fallback: localStorage still mirrors the value.
  }
}

export async function removeNativeTeaKey(key: string): Promise<void> {
  if (!isTauri()) return;
  try {
    await tauriInvoke("tea_keys_remove", { key });
  } catch {
    // Ignore cleanup errors.
  }
}

function readLocalStorageItem(key: string): string | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem(key) : null;
  } catch {
    return null;
  }
}

function writeLocalStorageItem(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value);
  } catch {
    // Ignore quota / privacy mode errors.
  }
}

function removeLocalStorageItem(key: string): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(key);
  } catch {
    // Ignore.
  }
}

/** Creates a server-scoped `TeaKeyStorage` backed by Tauri `tea-keys.json` (`0600`) + `localStorage` fallback. */
export function createDesktopTeaKeyStorage(serverUrl: string): TeaKeyStorage {
  const serverTag = normalizeServerTag(serverUrl);
  const nativeKeyFor = (key: string) => `id::${serverTag}::${key}`;
  return {
    async getItem(key) {
      const nativeKey = nativeKeyFor(key);
      const fromNative = await readNativeTeaKey(nativeKey);
      if (fromNative) {
        writeLocalStorageItem(key, fromNative);
        return fromNative;
      }
      const fromWeb = readLocalStorageItem(key);
      if (fromWeb) {
        void writeNativeTeaKey(nativeKey, fromWeb);
      }
      return fromWeb;
    },
    async setItem(key, value) {
      writeLocalStorageItem(key, value);
      await writeNativeTeaKey(nativeKeyFor(key), value);
    },
    async removeItem(key) {
      removeLocalStorageItem(key);
      await removeNativeTeaKey(nativeKeyFor(key));
    },
  };
}

const hydrateVaultKeyInFlight = new Map<string, Promise<string>>();

/** Loads persisted `vaultSyncKey` from Tauri `tea-keys.json` first (single-flight per server). */
export async function hydrateDesktopTeaVaultSyncKey(serverUrl: string): Promise<string> {
  const tag = normalizeServerTag(serverUrl);
  const existingFlight = hydrateVaultKeyInFlight.get(tag);
  if (existingFlight) return existingFlight;
  const run = (async (): Promise<string> => {
    const lsKey = desktopVaultSyncStorageKey(serverUrl);
    const nativeKey = `vault::${tag}`;
    const valid = (raw: string | null): string | null => {
      const s = raw?.trim() ?? "";
      return s.length >= 8 && !PUBLIC_RELAY_DEFAULT_SECRET_RE.test(s) ? s : null;
    };
    const fromNative = valid(await readNativeTeaKey(nativeKey));
    if (fromNative) {
      writeLocalStorageItem(lsKey, fromNative);
      return fromNative;
    }
    const fromWeb = valid(readLocalStorageItem(lsKey));
    if (fromWeb) {
      await writeNativeTeaKey(nativeKey, fromWeb);
      return fromWeb;
    }
    const generated = generateTeaVaultSyncKey();
    writeLocalStorageItem(lsKey, generated);
    await writeNativeTeaKey(nativeKey, generated);
    return generated;
  })();
  hydrateVaultKeyInFlight.set(tag, run);
  try {
    return await run;
  } finally {
    if (hydrateVaultKeyInFlight.get(tag) === run) hydrateVaultKeyInFlight.delete(tag);
  }
}

/** Persists a newly granted, generated, or manually imported `vaultSyncKey` to BOTH native file & `localStorage`. */
export async function persistDesktopTeaVaultSyncKey(serverUrl: string, secret: string): Promise<void> {
  const clean = secret.trim();
  if (clean.length < 8 || PUBLIC_RELAY_DEFAULT_SECRET_RE.test(clean)) return;
  writeLocalStorageItem(desktopVaultSyncStorageKey(serverUrl), clean);
  await writeNativeTeaKey(`vault::${normalizeServerTag(serverUrl)}`, clean);
}
