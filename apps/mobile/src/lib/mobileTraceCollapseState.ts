/**
 * Persistent per-block collapse/expand state + anonymous structured telemetry seam for Mobile
 * execution trace & thinking cards (`ToolGroup`, `ThinkingPill`).
 *
 * Invariants:
 * 1. User's explicit collapse/expand choice is scoped per `(scope, blockKind, blockId)` and
 *    survives FlashList cell recycling, lightbox/modal navigation, tab/screen switches, AND
 *    web/HarmonyOS reloads via bounded LRU memory + optional `sessionStorage`.
 * 2. Untouched cards keep their exact default behavior; toggling one block never mutates other
 *    turns, future turns, or global defaults.
 * 3. Zero PII / content leakage: storage keys and telemetry events carry ONLY non-reversible
 *    opaque hashes (`tr_<12hex>`) and enum/boolean fields — never raw commands, prose, titles,
 *    file paths, or real session/agent/event IDs.
 */
import { useCallback, useEffect, useRef, useState } from "react";

export type MobileTraceCollapseSurface = "mobile_agent_chat" | "mobile_assistant" | "unknown";
export type MobileTraceCollapseMode = "grouped" | "thinking";
export type MobileTraceCollapseBlockKind = "activity_group" | "thinking" | "inline_thinking";
export type MobileTraceCollapseTrigger = "user_click" | "user_key" | "auto_stream" | "remount_restore";
export type MobileTraceCollapseOutcome =
  | "expanded"
  | "collapsed"
  | "restored_open"
  | "restored_collapsed"
  | "auto_expanded"
  | "auto_collapsed";

export interface MobileTraceToggleTelemetryEvent {
  surface: MobileTraceCollapseSurface;
  mode: MobileTraceCollapseMode;
  blockKind: MobileTraceCollapseBlockKind;
  prevOpen: boolean;
  nextOpen: boolean;
  trigger: MobileTraceCollapseTrigger;
  outcome: MobileTraceCollapseOutcome;
  corrId: string;
}

export type MobileTraceToggleTelemetrySink = (event: MobileTraceToggleTelemetryEvent) => void;

export const MAX_MOBILE_TRACE_COLLAPSE_ENTRIES = 300;
export const MOBILE_TRACE_COLLAPSE_STORAGE_KEY = "hp.mobile.trace.collapse.v1";

const memoryCache = new Map<string, boolean>();
let hydratedFromStorage = false;
let customTelemetrySink: MobileTraceToggleTelemetrySink | null = null;
let defaultLogSink: MobileTraceToggleTelemetrySink | null = null;

/** Deterministic dual-32-bit FNV-1a producing a 12-hex opaque token (`tr_<12hex>`). */
export function hashMobileTraceOpaque(raw: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + ((i + 1) & 0xff)), 0x85ebca6b);
  }
  const p1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const p2 = (h2 >>> 0).toString(16).padStart(8, "0").slice(0, 4);
  return `tr_${p1}${p2}`;
}

export function buildMobileTraceStorageKey(
  scopeKey: string | undefined,
  blockKind: MobileTraceCollapseBlockKind,
  blockId: string,
): string {
  return hashMobileTraceOpaque(`${scopeKey ?? ""}\u0000${blockKind}\u0000${blockId}`);
}

export function buildMobileTraceCorrId(
  scopeKey: string | undefined,
  blockKind: MobileTraceCollapseBlockKind,
  blockId: string,
): string {
  return buildMobileTraceStorageKey(scopeKey, blockKind, blockId);
}

function getSessionStorageSafe(): Storage | null {
  try {
    const s = (globalThis as { sessionStorage?: Storage }).sessionStorage;
    return s && typeof s.getItem === "function" && typeof s.setItem === "function" ? s : null;
  } catch {
    return null;
  }
}

function ensureHydrated(): void {
  if (hydratedFromStorage) return;
  hydratedFromStorage = true;
  const storage = getSessionStorageSafe();
  if (!storage) return;
  try {
    const raw = storage.getItem(MOBILE_TRACE_COLLAPSE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { v?: unknown; e?: unknown };
    if (parsed?.v !== 1 || !Array.isArray(parsed.e)) return;
    for (const item of parsed.e) {
      if (!Array.isArray(item) || item.length !== 2) continue;
      const [k, v] = item;
      if (typeof k === "string" && /^tr_[0-9a-f]{12}$/.test(k) && (v === 0 || v === 1)) {
        memoryCache.set(k, v === 1);
      }
    }
    while (memoryCache.size > MAX_MOBILE_TRACE_COLLAPSE_ENTRIES) {
      const oldest = memoryCache.keys().next().value;
      if (oldest === undefined) break;
      memoryCache.delete(oldest);
    }
  } catch {
    // Ignore storage errors; memory cache stays authoritative.
  }
}

function flushToStorage(): void {
  const storage = getSessionStorageSafe();
  if (!storage) return;
  try {
    const entries: Array<[string, 0 | 1]> = [];
    for (const [k, v] of memoryCache) {
      entries.push([k, v ? 1 : 0]);
    }
    storage.setItem(MOBILE_TRACE_COLLAPSE_STORAGE_KEY, JSON.stringify({ v: 1, e: entries }));
  } catch {
    // Ignore quota/private-mode failures.
  }
}

export interface MobileTraceFallbackLookup {
  blockKind: MobileTraceCollapseBlockKind;
  blockIds: readonly string[];
}

export function readMobileTraceCollapseChoice(
  scopeKey: string | undefined,
  blockKind: MobileTraceCollapseBlockKind,
  blockId: string | undefined,
  fallback?: MobileTraceFallbackLookup,
): boolean | undefined {
  ensureHydrated();
  if (blockId) {
    const key = buildMobileTraceStorageKey(scopeKey, blockKind, blockId);
    const hit = memoryCache.get(key);
    if (hit !== undefined) {
      memoryCache.delete(key);
      memoryCache.set(key, hit);
      return hit;
    }
  }
  if (fallback && fallback.blockIds.length > 0) {
    for (const fid of fallback.blockIds) {
      if (!fid) continue;
      const fkey = buildMobileTraceStorageKey(scopeKey, fallback.blockKind, fid);
      const fhit = memoryCache.get(fkey);
      if (fhit !== undefined) return fhit;
    }
  }
  return undefined;
}

export function writeMobileTraceCollapseChoice(
  scopeKey: string | undefined,
  blockKind: MobileTraceCollapseBlockKind,
  blockId: string | undefined,
  open: boolean,
): void {
  if (!blockId) return;
  ensureHydrated();
  const key = buildMobileTraceStorageKey(scopeKey, blockKind, blockId);
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  } else if (memoryCache.size >= MAX_MOBILE_TRACE_COLLAPSE_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, open);
  flushToStorage();
}

export function isMobileTraceScopeHydration(prevScope: string, nextScope: string): boolean {
  return Boolean(
    prevScope &&
      nextScope &&
      prevScope !== nextScope &&
      prevScope.endsWith(":") &&
      nextScope.startsWith(prevScope),
  );
}

export function resolveMobileTraceInitialOpen(defaultOpen: boolean, persistedOpen?: boolean): boolean {
  return persistedOpen !== undefined ? persistedOpen : Boolean(defaultOpen);
}

export function resolveMobileTraceNextOpen(prevOpen: boolean, userToggled: boolean, autoOpenTarget: boolean): boolean {
  return userToggled ? prevOpen : Boolean(autoOpenTarget);
}

/** Registers the default RN runtime log adapter (`applog`), overridable by `setMobileTraceToggleTelemetrySink`. */
export function registerDefaultMobileTraceLogSink(sink: MobileTraceToggleTelemetrySink | null): void {
  defaultLogSink = sink;
}

/** Registers an external telemetry sink (e.g., `recordTraceToggleEvent`). */
export function setMobileTraceToggleTelemetrySink(sink: MobileTraceToggleTelemetrySink | null): void {
  customTelemetrySink = sink;
}

export function emitMobileTraceToggleTelemetry(event: MobileTraceToggleTelemetryEvent): void {
  const safePayload: MobileTraceToggleTelemetryEvent = {
    surface: event.surface,
    mode: event.mode,
    blockKind: event.blockKind,
    prevOpen: Boolean(event.prevOpen),
    nextOpen: Boolean(event.nextOpen),
    trigger: event.trigger,
    outcome: event.outcome,
    corrId: /^tr_[0-9a-f]{12}$/.test(event.corrId) ? event.corrId : hashMobileTraceOpaque(event.corrId),
  };
  const sink = customTelemetrySink ?? defaultLogSink;
  if (!sink) return;
  try {
    sink(safePayload);
  } catch {
    // Telemetry must never break card interaction.
  }
}

export interface UseMobilePersistentTraceOpenOptions {
  scopeKey?: string;
  blockKind: MobileTraceCollapseBlockKind;
  blockId?: string;
  fallbackLookup?: MobileTraceFallbackLookup;
  surface: MobileTraceCollapseSurface;
  mode: MobileTraceCollapseMode;
  autoOpenTarget: boolean;
}

interface InternalMobileTraceState {
  identity: string;
  scopeKey: string;
  blockId: string;
  open: boolean;
  userToggled: boolean;
  restoredFromDefault: boolean | null;
}

function buildInitialMobileState(opts: UseMobilePersistentTraceOpenOptions): InternalMobileTraceState {
  const scope = opts.scopeKey ?? "";
  const id = opts.blockId ?? "";
  const identity = `${scope}\u0000${opts.blockKind}\u0000${id}`;
  const persisted = readMobileTraceCollapseChoice(scope, opts.blockKind, id, opts.fallbackLookup);
  if (persisted !== undefined) {
    return {
      identity,
      scopeKey: scope,
      blockId: id,
      open: persisted,
      userToggled: true,
      restoredFromDefault: Boolean(opts.autoOpenTarget),
    };
  }
  return {
    identity,
    scopeKey: scope,
    blockId: id,
    open: Boolean(opts.autoOpenTarget),
    userToggled: false,
    restoredFromDefault: null,
  };
}

export function useMobilePersistentTraceOpen(opts: UseMobilePersistentTraceOpenOptions): {
  open: boolean;
  userToggled: boolean;
  toggle: (trigger?: "user_click" | "user_key") => boolean;
} {
  const scope = opts.scopeKey ?? "";
  const id = opts.blockId ?? "";
  const identity = `${scope}\u0000${opts.blockKind}\u0000${id}`;
  const [state, setState] = useState<InternalMobileTraceState>(() => buildInitialMobileState(opts));
  const loggedRestoreRef = useRef<string | null>(null);
  const hydratedWriteRef = useRef<string | null>(null);

  let current = state;
  if (state.identity !== identity) {
    if (state.blockId === id && state.userToggled && isMobileTraceScopeHydration(state.scopeKey, scope)) {
      current = { ...state, identity, scopeKey: scope, restoredFromDefault: null };
      setState(current);
    } else {
      current = buildInitialMobileState(opts);
      setState(current);
    }
  }

  useEffect(() => {
    if (current.userToggled && current.blockId && hydratedWriteRef.current !== current.identity) {
      const existing = readMobileTraceCollapseChoice(current.scopeKey, opts.blockKind, current.blockId);
      if (existing === undefined) {
        writeMobileTraceCollapseChoice(current.scopeKey, opts.blockKind, current.blockId, current.open);
      }
      hydratedWriteRef.current = current.identity;
    }
  }, [current.blockId, current.identity, current.open, current.scopeKey, current.userToggled, opts.blockKind]);

  useEffect(() => {
    if (current.restoredFromDefault === null || loggedRestoreRef.current === current.identity) return;
    loggedRestoreRef.current = current.identity;
    emitMobileTraceToggleTelemetry({
      surface: opts.surface,
      mode: opts.mode,
      blockKind: opts.blockKind,
      prevOpen: current.restoredFromDefault,
      nextOpen: current.open,
      trigger: "remount_restore",
      outcome: current.open ? "restored_open" : "restored_collapsed",
      corrId: buildMobileTraceCorrId(current.scopeKey, opts.blockKind, current.blockId),
    });
  }, [current.blockId, current.identity, current.open, current.restoredFromDefault, current.scopeKey, opts.blockKind, opts.mode, opts.surface]);

  const autoNext = resolveMobileTraceNextOpen(current.open, current.userToggled, opts.autoOpenTarget);
  useEffect(() => {
    if (current.userToggled || autoNext === current.open) return;
    const prevOpen = current.open;
    emitMobileTraceToggleTelemetry({
      surface: opts.surface,
      mode: opts.mode,
      blockKind: opts.blockKind,
      prevOpen,
      nextOpen: autoNext,
      trigger: "auto_stream",
      outcome: autoNext ? "auto_expanded" : "auto_collapsed",
      corrId: buildMobileTraceCorrId(current.scopeKey, opts.blockKind, current.blockId),
    });
    setState((prev) => (prev.identity !== identity || prev.userToggled || prev.open === autoNext ? prev : { ...prev, open: autoNext }));
  }, [autoNext, current.blockId, current.open, current.scopeKey, current.userToggled, identity, opts.blockKind, opts.mode, opts.surface]);

  const latestRef = useRef({ opts, open: current.open, scope, id, identity });
  latestRef.current = { opts, open: current.open, scope, id, identity };

  const toggle = useCallback((trigger: "user_click" | "user_key" = "user_click") => {
    const { opts: curOpts, open: prevOpen, scope: curScope, id: curId, identity: curIdentity } = latestRef.current;
    const nextOpen = !prevOpen;
    writeMobileTraceCollapseChoice(curScope, curOpts.blockKind, curId, nextOpen);
    emitMobileTraceToggleTelemetry({
      surface: curOpts.surface,
      mode: curOpts.mode,
      blockKind: curOpts.blockKind,
      prevOpen,
      nextOpen,
      trigger,
      outcome: nextOpen ? "expanded" : "collapsed",
      corrId: buildMobileTraceCorrId(curScope, curOpts.blockKind, curId),
    });
    setState({
      identity: curIdentity,
      scopeKey: curScope,
      blockId: curId,
      open: nextOpen,
      userToggled: true,
      restoredFromDefault: null,
    });
    return nextOpen;
  }, []);

  return { open: current.open, userToggled: current.userToggled, toggle };
}

/** Simulates a reload in tests: clears in-memory LRU while keeping `sessionStorage` intact. */
export function resetMobileTraceCollapseMemoryForTest(): void {
  memoryCache.clear();
  hydratedFromStorage = false;
}

/** Full test cleanup: clears memory cache, `sessionStorage`, and custom sink. */
export function clearMobileTraceCollapseStateForTest(): void {
  memoryCache.clear();
  hydratedFromStorage = false;
  customTelemetrySink = null;
  const storage = getSessionStorageSafe();
  if (storage) {
    try {
      storage.removeItem(MOBILE_TRACE_COLLAPSE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}
