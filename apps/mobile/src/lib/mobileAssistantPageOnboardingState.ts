/**
 * Independent first-entry seen state for the Native Mobile Assistant page onboarding.
 * Strictly decoupled from global pairing/workbench tutorial state; never opens the companion phone.
 */
import { useEffect, useState } from "react";
import AsyncStorage from "@react-native-async-storage/async-storage";

const STORAGE_KEY = "herdr_pocket_mobile_assistant_page_onboarding_seen_v1";

const memCache = new Map<string, "completed" | "dismissed">();
const listeners = new Set<() => void>();
let hydrated = false;
let hydratePromise: Promise<void> | null = null;

function notify(): void {
  for (const fn of listeners) fn();
}

function normalizeScope(server?: string | null): string {
  const s = (server ?? "").trim().replace(/\/+$/, "").toLowerCase();
  return s || "local";
}

export async function hydrateMobileAssistantPageOnboardingSeen(): Promise<void> {
  if (hydrated) return;
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
            if (k && (v === "completed" || v === "dismissed")) memCache.set(k, v);
          }
        }
      }
    } catch {
      // ignore storage failures
    } finally {
      hydrated = true;
      hydratePromise = null;
      notify();
    }
  })();
  return hydratePromise;
}

export function isMobileAssistantPageOnboardingSeen(server?: string | null): boolean {
  return memCache.has(normalizeScope(server));
}

export async function markMobileAssistantPageOnboardingSeen(
  server: string | null | undefined,
  outcome: "completed" | "dismissed",
): Promise<void> {
  const key = normalizeScope(server);
  memCache.set(key, outcome);
  notify();
  try {
    const obj: Record<string, "completed" | "dismissed"> = {};
    for (const [k, v] of memCache.entries()) obj[k] = v;
    await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(obj));
  } catch {
    // ignore storage failures
  }
}

export function useMobileAssistantPageOnboardingReady(server?: string | null): { ready: boolean; seen: boolean } {
  const [, setTick] = useState(0);
  useEffect(() => {
    const onChange = () => setTick((n) => n + 1);
    listeners.add(onChange);
    void hydrateMobileAssistantPageOnboardingSeen();
    return () => { listeners.delete(onChange); };
  }, []);
  return { ready: hydrated, seen: isMobileAssistantPageOnboardingSeen(server) };
}
