/**
 * H5 / Mobile Web Quick Session Resume store and pure selector.
 * Persists per-server recent (<= 8) and pinned (<= 6) agent keys in localStorage
 * with graceful in-memory fallback on QuotaExceededError or restricted storage,
 * and composes the top <= 5 one-tap resume pills (desktop focus > pinned > recent).
 */
import { useEffect, useState } from "react";
import type { Agent, Device } from "@herdr-pocket/protocol";
import { promptStatus } from "../lib/agentPromptEvidence";
import { settingsStore } from "../lib/store";

/** Maximum recently opened sessions retained per Relay server. */
export const MAX_WEB_RECENT_AGENTS = 8;
/** Maximum pinned sessions retained per Relay server. */
export const MAX_WEB_PINNED_AGENTS = 6;
/** Maximum compact quick-resume pills displayed in the single-row strip. */
export const MAX_WEB_QUICK_SESSION_PILLS = 5;
/** LocalStorage prefix scoped by normalized Relay server address. */
export const WEB_QUICK_SESSIONS_STORAGE_PREFIX = "herdr-pocket-h5-quick-sessions:v1:";

export type WebQuickSessionOrigin = "desktop" | "pinned" | "recent";
export type WebQuickSessionStatus = "blocked" | "working" | "done" | "idle" | "offline";

export interface WebQuickSessionBucket {
  readonly recentAgentKeys: readonly string[];
  readonly pinnedAgentKeys: readonly string[];
}

export interface WebQuickSessionItem {
  readonly agent: Agent;
  readonly origin: WebQuickSessionOrigin;
  readonly originLabel: "电脑" | "置顶" | "最近";
  readonly pinned: boolean;
  readonly status: WebQuickSessionStatus;
}

export interface SelectWebQuickSessionsInput {
  readonly agents: readonly Agent[];
  readonly devices: Record<string, Device>;
  readonly pendingRemoteFocusKey?: string | null;
  readonly pinnedKeys: readonly string[];
  readonly recentKeys: readonly string[];
  readonly maxItems?: number;
}

const EMPTY_BUCKET: WebQuickSessionBucket = Object.freeze({
  recentAgentKeys: Object.freeze([]),
  pinnedAgentKeys: Object.freeze([]),
});
const memoryBuckets = new Map<string, WebQuickSessionBucket>();
const hydratedScopes = new Set<string>();
const listeners = new Set<() => void>();

const notify = () => {
  for (const fn of listeners) fn();
};

export function normalizeWebQuickSessionScope(serverOverride?: string | null): string {
  const raw = serverOverride !== undefined ? serverOverride ?? "" : settingsStore.get()?.server ?? "";
  return raw.trim().replace(/\/+$/, "") || "default";
}

const storageKeyFor = (scope: string) => `${WEB_QUICK_SESSIONS_STORAGE_PREFIX}${scope}`;

function sanitizeKeyList(value: unknown, limit: number): readonly string[] {
  if (!Array.isArray(value)) return EMPTY_BUCKET.recentAgentKeys;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const key = entry.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= limit) break;
  }
  return out;
}

function readBucketFromStorage(scope: string): WebQuickSessionBucket {
  try {
    if (typeof localStorage === "undefined") return EMPTY_BUCKET;
    const raw = localStorage.getItem(storageKeyFor(scope));
    if (!raw) return EMPTY_BUCKET;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return EMPTY_BUCKET;
    const rec = parsed as Record<string, unknown>;
    return {
      recentAgentKeys: sanitizeKeyList(rec.recentAgentKeys, MAX_WEB_RECENT_AGENTS),
      pinnedAgentKeys: sanitizeKeyList(rec.pinnedAgentKeys, MAX_WEB_PINNED_AGENTS),
    };
  } catch {
    return EMPTY_BUCKET;
  }
}

function ensureBucket(scope: string): WebQuickSessionBucket {
  if (!hydratedScopes.has(scope)) {
    hydratedScopes.add(scope);
    const loaded = readBucketFromStorage(scope);
    if (loaded.recentAgentKeys.length > 0 || loaded.pinnedAgentKeys.length > 0) {
      memoryBuckets.set(scope, loaded);
    }
  }
  return memoryBuckets.get(scope) ?? EMPTY_BUCKET;
}

function persistBucket(scope: string, next: WebQuickSessionBucket): void {
  hydratedScopes.add(scope);
  memoryBuckets.set(scope, next);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(storageKeyFor(scope), JSON.stringify(next));
    }
  } catch {
    // Gracefully fall back to in-memory state on QuotaExceededError or disabled storage.
  }
  notify();
}

export function getWebQuickSessionBucket(serverOverride?: string | null): WebQuickSessionBucket {
  return ensureBucket(normalizeWebQuickSessionScope(serverOverride));
}

export function recordWebRecentAgentKey(key: string, serverOverride?: string | null): void {
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (!trimmed) return;
  const scope = normalizeWebQuickSessionScope(serverOverride);
  const prev = ensureBucket(scope);
  if (prev.recentAgentKeys[0] === trimmed) return;
  const nextRecent = [trimmed, ...prev.recentAgentKeys.filter((k) => k !== trimmed)].slice(0, MAX_WEB_RECENT_AGENTS);
  persistBucket(scope, { ...prev, recentAgentKeys: nextRecent });
}

export function toggleWebPinnedAgentKey(key: string, serverOverride?: string | null): boolean {
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (!trimmed) return false;
  const scope = normalizeWebQuickSessionScope(serverOverride);
  const prev = ensureBucket(scope);
  const exists = prev.pinnedAgentKeys.includes(trimmed);
  const nextPinned = exists
    ? prev.pinnedAgentKeys.filter((k) => k !== trimmed)
    : [trimmed, ...prev.pinnedAgentKeys].slice(0, MAX_WEB_PINNED_AGENTS);
  persistBucket(scope, { ...prev, pinnedAgentKeys: nextPinned });
  return !exists;
}

export function isWebPinnedAgentKey(key: string, serverOverride?: string | null): boolean {
  const trimmed = typeof key === "string" ? key.trim() : "";
  return Boolean(trimmed) && ensureBucket(normalizeWebQuickSessionScope(serverOverride)).pinnedAgentKeys.includes(trimmed);
}

export function subscribeWebQuickSessions(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useWebQuickSessionBucket(serverOverride?: string | null): WebQuickSessionBucket {
  const scope = normalizeWebQuickSessionScope(serverOverride);
  const [bucket, setBucket] = useState<WebQuickSessionBucket>(() => ensureBucket(scope));
  useEffect(() => {
    setBucket(ensureBucket(scope));
    const unsub = subscribeWebQuickSessions(() => setBucket(ensureBucket(scope)));
    const onStorage = (ev: StorageEvent) => {
      if (ev.key && ev.key !== storageKeyFor(scope)) return;
      hydratedScopes.delete(scope);
      memoryBuckets.delete(scope);
      setBucket(ensureBucket(scope));
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("storage", onStorage);
      return () => {
        unsub();
        window.removeEventListener("storage", onStorage);
      };
    }
    return unsub;
  }, [scope]);
  return bucket;
}

export function resetWebQuickSessionMemoryForTests(): void {
  memoryBuckets.clear();
  hydratedScopes.clear();
  notify();
}

export function isEligibleWebQuickSessionAgent(agent: Agent | null | undefined): agent is Agent {
  return Boolean(agent && !agent.dormant && !agent.isShell && !agent.exitedToShell);
}

function resolveQuickSessionStatus(agent: Agent, devices: Record<string, Device>): WebQuickSessionStatus {
  if (!devices[agent.deviceId]?.online) return "offline";
  const status = promptStatus(agent);
  if (status === "blocked") return "blocked";
  if (status === "working" || (agent.subagentsWorking ?? 0) > 0) return "working";
  return status === "done" ? "done" : "idle";
}

export function selectWebQuickSessions(input: SelectWebQuickSessionsInput): WebQuickSessionItem[] {
  const limit = Math.max(0, input.maxItems ?? MAX_WEB_QUICK_SESSION_PILLS);
  if (limit === 0 || input.agents.length === 0) return [];
  const byKey = new Map<string, Agent>();
  for (const agent of input.agents) {
    if (isEligibleWebQuickSessionAgent(agent)) byKey.set(agent.key, agent);
  }
  if (byKey.size === 0) return [];
  const pinnedSet = new Set(input.pinnedKeys);
  const seen = new Set<string>();
  const out: WebQuickSessionItem[] = [];
  const push = (key: string | null | undefined, origin: WebQuickSessionOrigin, originLabel: "电脑" | "置顶" | "最近") => {
    if (!key || seen.has(key) || out.length >= limit) return;
    const agent = byKey.get(key);
    if (!agent) return;
    seen.add(key);
    out.push({ agent, origin, originLabel, pinned: pinnedSet.has(key), status: resolveQuickSessionStatus(agent, input.devices) });
  };
  push(input.pendingRemoteFocusKey, "desktop", "电脑");
  for (const key of input.pinnedKeys) push(key, "pinned", "置顶");
  for (const key of input.recentKeys) push(key, "recent", "最近");
  return out;
}
