/**
 * Lossless Multi-Server Profile & Per-Server SecureStore Token Manager for Mobile.
 *
 * Ensures switching between a self-hosted Relay and the Atmamis Official Server (or another
 * self-hosted Relay) NEVER overwrites or loses the previous server's URL, device identity,
 * or auth token:
 * - Non-secret profile metadata (`server`, `deviceId`, `deviceName`, `kind`, `lastUsedAt`) is
 *   stored in AsyncStorage (`hp.mobile.server-profiles.v1`).
 * - Each server's device auth token is stored strictly in OS Keychain / Keystore (`SecureStore`)
 *   under a hashed per-server key (`herdr-pocket.srv-tok.<fnv1a64>`), NEVER in AsyncStorage or logs.
 *
 * Pure dependency-injectable core so Node tests verify lossless A -> B -> A switching directly.
 */
import { isSameOfficialRelayServer } from "@herdr-pocket/protocol";

export const MOBILE_SERVER_PROFILES_STORAGE_KEY = "hp.mobile.server-profiles.v1";
const SERVER_TOKEN_KEY_PREFIX = "herdr-pocket.srv-tok.";
const MAX_SAVED_SERVER_PROFILES = 8;

export interface SavedMobileServerProfile {
  server: string;
  deviceId: string;
  deviceName: string;
  kind: "official" | "self_hosted";
  lastUsedAt: number;
}

export interface MobileServerProfilesStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

export interface MobileServerTokenVault {
  getToken(key: string): Promise<string | null>;
  setToken(key: string, token: string): Promise<void>;
  deleteToken(key: string): Promise<void>;
}

export interface MobileServerSwitchRuntime {
  getCurrent: () => { server: string | null; deviceId: string | null; deviceName: string | null };
  loadActiveToken: () => Promise<string | null>;
  saveActiveToken: (token: string) => Promise<void>;
  stopLink: () => void;
  startLink: (server: string, token: string) => void;
  applySettings: (patch: { server: string; deviceId: string; deviceName: string; lastServer: string }) => void;
  getOfficialRelayUrl?: () => string;
}

function normalizeServerUrl(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed.toLowerCase().startsWith("mock://")) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** Deterministic non-secret SecureStore key per normalized server URL (uses only alphanumeric, `.`, `_`, `-`). */
export function serverTokenVaultKey(server: string): string {
  const norm = normalizeServerUrl(server).toLowerCase();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + ((i + 1) & 0xff)), 0x85ebca6b);
  }
  return `${SERVER_TOKEN_KEY_PREFIX}${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function sanitizeProfiles(raw: unknown): SavedMobileServerProfile[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: SavedMobileServerProfile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const server = normalizeServerUrl(typeof rec.server === "string" ? rec.server : "");
    const deviceId = typeof rec.deviceId === "string" ? rec.deviceId.trim() : "";
    const deviceName = typeof rec.deviceName === "string" ? rec.deviceName.trim() : "";
    if (!server || !deviceId || seen.has(server.toLowerCase())) continue;
    seen.add(server.toLowerCase());
    out.push({
      server,
      deviceId,
      deviceName: deviceName || "我的手机",
      kind: rec.kind === "official" ? "official" : "self_hosted",
      lastUsedAt: typeof rec.lastUsedAt === "number" && Number.isFinite(rec.lastUsedAt) ? rec.lastUsedAt : 0,
    });
  }
  return out.sort((a, b) => b.lastUsedAt - a.lastUsedAt).slice(0, MAX_SAVED_SERVER_PROFILES);
}

export function createMobileServerProfilesManager(deps: {
  storage: MobileServerProfilesStorage;
  vault: MobileServerTokenVault;
  runtime: MobileServerSwitchRuntime;
  now?: () => number;
}) {
  const nowFn = deps.now ?? (() => Date.now());
  const listeners = new Set<() => void>();
  const notify = () => { for (const fn of [...listeners]) { try { fn(); } catch { /* ignore */ } } };

  async function loadProfiles(): Promise<SavedMobileServerProfile[]> {
    const raw = await deps.storage.getItem(MOBILE_SERVER_PROFILES_STORAGE_KEY).catch(() => null);
    if (!raw) return [];
    try {
      return sanitizeProfiles(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  async function saveProfiles(list: SavedMobileServerProfile[]): Promise<void> {
    const clean = sanitizeProfiles(list);
    await deps.storage.setItem(MOBILE_SERVER_PROFILES_STORAGE_KEY, JSON.stringify(clean)).catch(() => undefined);
    notify();
  }

  async function archiveProfile(input: {
    server: string | null | undefined;
    deviceId: string | null | undefined;
    deviceName: string | null | undefined;
    token: string | null | undefined;
  }): Promise<SavedMobileServerProfile | null> {
    const server = normalizeServerUrl(input.server);
    const deviceId = typeof input.deviceId === "string" ? input.deviceId.trim() : "";
    const token = typeof input.token === "string" ? input.token.trim() : "";
    if (!server || !deviceId || !token) return null;
    const officialUrl = deps.runtime.getOfficialRelayUrl?.() ?? "";
    const kind: SavedMobileServerProfile["kind"] =
      officialUrl && isSameOfficialRelayServer(server, officialUrl) ? "official" : "self_hosted";
    const entry: SavedMobileServerProfile = {
      server,
      deviceId,
      deviceName: (typeof input.deviceName === "string" && input.deviceName.trim()) || "我的手机",
      kind,
      lastUsedAt: nowFn(),
    };
    await deps.vault.setToken(serverTokenVaultKey(server), token);
    const cur = await loadProfiles();
    const next = [entry, ...cur.filter((p) => p.server.toLowerCase() !== server.toLowerCase())];
    await saveProfiles(next);
    return entry;
  }

  async function archiveActiveProfile(): Promise<SavedMobileServerProfile | null> {
    const cur = deps.runtime.getCurrent();
    const server = normalizeServerUrl(cur.server);
    if (!server || !cur.deviceId) return null;
    const token = await deps.runtime.loadActiveToken().catch(() => null);
    if (!token) return null;
    return archiveProfile({ server, deviceId: cur.deviceId, deviceName: cur.deviceName, token });
  }

  async function switchToServer(
    targetServerInput: string,
  ): Promise<{ ok: true; profile: SavedMobileServerProfile } | { ok: false; reason: "not_found" | "missing_token" }> {
    const targetNorm = normalizeServerUrl(targetServerInput);
    if (!targetNorm) return { ok: false, reason: "not_found" };
    const profiles = await loadProfiles();
    const target = profiles.find((p) => p.server.toLowerCase() === targetNorm.toLowerCase());
    if (!target) return { ok: false, reason: "not_found" };
    const targetToken = await deps.vault.getToken(serverTokenVaultKey(target.server)).catch(() => null);
    if (!targetToken) return { ok: false, reason: "missing_token" };

    // Archive current real server + token FIRST so switching is 100% lossless and reversible.
    await archiveActiveProfile();

    deps.runtime.stopLink();
    await deps.runtime.saveActiveToken(targetToken);
    deps.runtime.applySettings({
      server: target.server,
      deviceId: target.deviceId,
      deviceName: target.deviceName,
      lastServer: target.server,
    });
    deps.runtime.startLink(target.server, targetToken);

    const updated: SavedMobileServerProfile = { ...target, lastUsedAt: nowFn() };
    const latest = await loadProfiles();
    await saveProfiles([updated, ...latest.filter((p) => p.server.toLowerCase() !== target.server.toLowerCase())]);
    return { ok: true, profile: updated };
  }

  async function removeProfile(targetServerInput: string, opts?: { allowActive?: boolean }): Promise<boolean> {
    const targetNorm = normalizeServerUrl(targetServerInput);
    if (!targetNorm) return false;
    const curNorm = normalizeServerUrl(deps.runtime.getCurrent().server);
    if (!opts?.allowActive && curNorm && curNorm.toLowerCase() === targetNorm.toLowerCase()) return false;
    const cur = await loadProfiles();
    const next = cur.filter((p) => p.server.toLowerCase() !== targetNorm.toLowerCase());
    await deps.vault.deleteToken(serverTokenVaultKey(targetNorm)).catch(() => undefined);
    await saveProfiles(next);
    return next.length !== cur.length;
  }

  return {
    loadProfiles,
    archiveProfile,
    archiveActiveProfile,
    switchToServer,
    removeProfile,
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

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
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { useSettings } = require("./store") as typeof import("./store");
        const s = useSettings.getState();
        return { server: s.server, deviceId: s.deviceId, deviceName: s.deviceName };
      },
      loadActiveToken: async () => (await import("./auth")).loadToken(),
      saveActiveToken: async (tok) => (await import("./auth")).saveToken(tok),
      stopLink: () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require("./relay") as typeof import("./relay")).stopLink();
      },
      startLink: (server, token) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require("./relay") as typeof import("./relay")).startLink(server, token);
      },
      applySettings: (patch) => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        (require("./store") as typeof import("./store")).useSettings.getState().set(patch);
      },
      getOfficialRelayUrl: () => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          return (require("./mobileOfficialRelay") as typeof import("./mobileOfficialRelay")).getMobileOfficialRelayUrl();
        } catch {
          return "";
        }
      },
    },
  });
  return singletonManager;
}
