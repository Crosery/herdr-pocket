/**
 * Persistent per-block collapse/expand state + anonymous structured telemetry seam for execution
 * trace blocks (`CompactTraceViewport`, `ActivityGroupItem`, `ThinkingRowItem`, `InlineThinkingEntry`).
 *
 * Invariants:
 * 1. User's explicit collapse/expand choice is bound to a single `(scope, blockKind, blockId)` and
 *    survives component unmount/remount (image viewer, tab/page switch, virtualization) AND session
 *    reloads via bounded LRU memory + `sessionStorage`.
 * 2. Untouched blocks keep their exact default behavior; toggling one block never mutates other
 *    turns, future turns, or global defaults.
 * 3. Zero PII / content leakage: both `sessionStorage` keys and `ui.trace.state` telemetry fields
 *    store ONLY non-reversible opaque hashes (`tr_<12hex>`) and enum/boolean values — never raw
 *    commands, prose, titles, file paths, or real session/agent/event IDs.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { logger } from "./log";

export type TraceCollapseSurface = "agent_chat" | "assistant" | "collab_bot" | "unknown";
export type TraceCollapseMode = "deepseek" | "t3" | "detailed" | "thinking";
export type TraceCollapseBlockKind = "activity_group" | "single_thinking" | "thinking" | "inline_thinking";
export type TraceCollapseTrigger = "user_click" | "user_key" | "auto_stream" | "remount_restore";
export type TraceCollapseOutcome =
  | "expanded"
  | "collapsed"
  | "restored_open"
  | "restored_collapsed"
  | "auto_expanded"
  | "auto_collapsed";

export interface TraceToggleTelemetryEvent {
  surface: TraceCollapseSurface;
  mode: TraceCollapseMode;
  blockKind: TraceCollapseBlockKind;
  prevOpen: boolean;
  nextOpen: boolean;
  trigger: TraceCollapseTrigger;
  outcome: TraceCollapseOutcome;
  corrId: string;
}

export type TraceToggleTelemetrySink = (event: TraceToggleTelemetryEvent) => void;

export const MAX_TRACE_COLLAPSE_ENTRIES = 300;
export const TRACE_COLLAPSE_STORAGE_KEY = "hp.trace.collapse.v1";

const memoryCache = new Map<string, boolean>();
let hydratedFromStorage = false;
let customTelemetrySink: TraceToggleTelemetrySink | null = null;

/** Deterministic dual-32-bit FNV-1a producing a 12-hex opaque token (`tr_<12hex>`). */
export function hashTraceOpaque(raw: string): string {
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

export function buildTraceStorageKey(
  scopeKey: string | undefined,
  blockKind: TraceCollapseBlockKind,
  blockId: string,
): string {
  return hashTraceOpaque(`${scopeKey ?? ""}\u0000${blockKind}\u0000${blockId}`);
}

export function buildTraceCorrId(
  scopeKey: string | undefined,
  blockKind: TraceCollapseBlockKind,
  blockId: string,
): string {
  return buildTraceStorageKey(scopeKey, blockKind, blockId);
}

function getSessionStorageSafe(): Storage | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    return sessionStorage;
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
    const raw = storage.getItem(TRACE_COLLAPSE_STORAGE_KEY);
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
    while (memoryCache.size > MAX_TRACE_COLLAPSE_ENTRIES) {
      const oldest = memoryCache.keys().next().value;
      if (oldest === undefined) break;
      memoryCache.delete(oldest);
    }
  } catch {
    // Corrupt or restricted storage must never break trace rendering.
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
    storage.setItem(TRACE_COLLAPSE_STORAGE_KEY, JSON.stringify({ v: 1, e: entries }));
  } catch {
    // Ignore quota or private-mode errors; in-memory cache still holds state.
  }
}

export interface TraceFallbackLookup {
  blockKind: TraceCollapseBlockKind;
  blockIds: readonly string[];
}

export function readTraceCollapseChoice(
  scopeKey: string | undefined,
  blockKind: TraceCollapseBlockKind,
  blockId: string | undefined,
  fallback?: TraceFallbackLookup,
): boolean | undefined {
  ensureHydrated();
  if (blockId) {
    const key = buildTraceStorageKey(scopeKey, blockKind, blockId);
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
      const fkey = buildTraceStorageKey(scopeKey, fallback.blockKind, fid);
      const fhit = memoryCache.get(fkey);
      if (fhit !== undefined) return fhit;
    }
  }
  return undefined;
}

export function writeTraceCollapseChoice(
  scopeKey: string | undefined,
  blockKind: TraceCollapseBlockKind,
  blockId: string | undefined,
  open: boolean,
): void {
  if (!blockId) return;
  ensureHydrated();
  const key = buildTraceStorageKey(scopeKey, blockKind, blockId);
  if (memoryCache.has(key)) {
    memoryCache.delete(key);
  } else if (memoryCache.size >= MAX_TRACE_COLLAPSE_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, open);
  flushToStorage();
}

/** True when a scope key merely gained its trailing session ID while the same block stayed mounted. */
export function isTraceScopeHydration(prevScope: string, nextScope: string): boolean {
  return Boolean(
    prevScope &&
      nextScope &&
      prevScope !== nextScope &&
      prevScope.endsWith(":") &&
      nextScope.startsWith(prevScope),
  );
}

/** Registers an external telemetry sink (e.g., `recordTraceToggleEvent` from actionTelemetry). */
export function setTraceToggleTelemetrySink(sink: TraceToggleTelemetrySink | null): void {
  customTelemetrySink = sink;
}

export function emitTraceToggleTelemetry(event: TraceToggleTelemetryEvent): void {
  const safePayload: TraceToggleTelemetryEvent = {
    surface: event.surface,
    mode: event.mode,
    blockKind: event.blockKind,
    prevOpen: Boolean(event.prevOpen),
    nextOpen: Boolean(event.nextOpen),
    trigger: event.trigger,
    outcome: event.outcome,
    corrId: /^tr_[0-9a-f]{12}$/.test(event.corrId) ? event.corrId : hashTraceOpaque(event.corrId),
  };
  if (customTelemetrySink) {
    try {
      customTelemetrySink(safePayload);
      return;
    } catch {
      // Never allow telemetry failure to disrupt UI toggle.
    }
  }
  logger.info("ui.trace.state", "trace.toggle", {
    surface: safePayload.surface,
    mode: safePayload.mode,
    blockKind: safePayload.blockKind,
    prevOpen: safePayload.prevOpen,
    nextOpen: safePayload.nextOpen,
    trigger: safePayload.trigger,
    outcome: safePayload.outcome,
    corrId: safePayload.corrId,
  });
}

export function resolveDomToggleTrigger(
  event?: { detail?: number; nativeEvent?: { detail?: number; pointerType?: string } },
  keyActivated = false,
): "user_click" | "user_key" {
  if (keyActivated) return "user_key";
  const detail = typeof event?.detail === "number" ? event.detail : event?.nativeEvent?.detail;
  const pointerType = event?.nativeEvent?.pointerType;
  if (detail === 0 && pointerType !== "mouse" && pointerType !== "touch" && pointerType !== "pen") {
    return "user_key";
  }
  return "user_click";
}

export interface UsePersistentTraceOpenOptions {
  scopeKey?: string;
  blockKind: TraceCollapseBlockKind;
  blockId?: string;
  fallbackLookup?: TraceFallbackLookup;
  surface: TraceCollapseSurface;
  mode: TraceCollapseMode;
  defaultInitialOpen: boolean;
  resolveAutoNext: (prevOpen: boolean, userToggled: boolean) => boolean;
  controlledOpen?: boolean;
  onControlledOpenChange?: (nextOpen: boolean, trigger: "user_click" | "user_key") => void;
  mirrorOnManualToggle?: (nextOpen: boolean) => Array<{ blockKind: TraceCollapseBlockKind; blockId: string; open: boolean }>;
  /** When false, suppresses passive remount/auto telemetry (e.g. inactive branch of a dual-mode wrapper). */
  active?: boolean;
}

interface InternalTraceState {
  identity: string;
  scopeKey: string;
  blockId: string;
  open: boolean;
  userToggled: boolean;
  restoredFromDefault: boolean | null;
}

export interface PersistentTraceOpenHandle {
  open: boolean;
  userToggled: boolean;
  toggle: (event?: { detail?: number; nativeEvent?: { detail?: number; pointerType?: string } }) => boolean;
  onKeyDown: (event: { key?: string }) => void;
  setManualOpen: (nextOpen: boolean) => void;
}

function buildInitialState(opts: UsePersistentTraceOpenOptions): InternalTraceState {
  const scope = opts.scopeKey ?? "";
  const id = opts.blockId ?? "";
  const identity = `${scope}\u0000${opts.blockKind}\u0000${id}`;
  const persisted = readTraceCollapseChoice(scope, opts.blockKind, id, opts.fallbackLookup);
  if (persisted !== undefined) {
    return {
      identity,
      scopeKey: scope,
      blockId: id,
      open: persisted,
      userToggled: true,
      restoredFromDefault: opts.defaultInitialOpen,
    };
  }
  return {
    identity,
    scopeKey: scope,
    blockId: id,
    open: opts.defaultInitialOpen,
    userToggled: false,
    restoredFromDefault: null,
  };
}

export function usePersistentTraceOpen(opts: UsePersistentTraceOpenOptions): PersistentTraceOpenHandle {
  const scope = opts.scopeKey ?? "";
  const id = opts.blockId ?? "";
  const identity = `${scope}\u0000${opts.blockKind}\u0000${id}`;
  const [state, setState] = useState<InternalTraceState>(() => buildInitialState(opts));
  const keyActivatedRef = useRef(false);
  const loggedRestoreRef = useRef<string | null>(null);
  const hydratedWriteRef = useRef<string | null>(null);

  let current = state;
  if (state.identity !== identity) {
    if (state.blockId === id && state.userToggled && isTraceScopeHydration(state.scopeKey, scope)) {
      current = { ...state, identity, scopeKey: scope, restoredFromDefault: null };
      setState(current);
    } else {
      current = buildInitialState(opts);
      setState(current);
    }
  }

  // Persist migrated choice after scope hydration (e.g., cold start sessionKey populated).
  useEffect(() => {
    if (current.userToggled && current.blockId && hydratedWriteRef.current !== current.identity) {
      const existing = readTraceCollapseChoice(current.scopeKey, opts.blockKind, current.blockId);
      if (existing === undefined) {
        writeTraceCollapseChoice(current.scopeKey, opts.blockKind, current.blockId, current.open);
      }
      hydratedWriteRef.current = current.identity;
    }
  }, [current.blockId, current.identity, current.open, current.scopeKey, current.userToggled, opts.blockKind]);

  const isActive = opts.active !== false;
  // Emit `remount_restore` once when mounting/recycling into an uncontrolled block with a saved user override.
  useEffect(() => {
    if (!isActive || opts.controlledOpen !== undefined || current.restoredFromDefault === null || loggedRestoreRef.current === current.identity) return;
    loggedRestoreRef.current = current.identity;
    emitTraceToggleTelemetry({
      surface: opts.surface,
      mode: opts.mode,
      blockKind: opts.blockKind,
      prevOpen: current.restoredFromDefault,
      nextOpen: current.open,
      trigger: "remount_restore",
      outcome: current.open ? "restored_open" : "restored_collapsed",
      corrId: buildTraceCorrId(current.scopeKey, opts.blockKind, current.blockId),
    });
  }, [current.blockId, current.identity, current.open, current.restoredFromDefault, current.scopeKey, isActive, opts.blockKind, opts.controlledOpen, opts.mode, opts.surface]);

  // Apply reactive auto transitions ONLY when uncontrolled and untouched by user.
  const autoNext = opts.controlledOpen === undefined ? opts.resolveAutoNext(current.open, current.userToggled) : opts.controlledOpen;
  useEffect(() => {
    if (!isActive || opts.controlledOpen !== undefined || current.userToggled || autoNext === current.open) return;
    const prevOpen = current.open;
    emitTraceToggleTelemetry({
      surface: opts.surface,
      mode: opts.mode,
      blockKind: opts.blockKind,
      prevOpen,
      nextOpen: autoNext,
      trigger: "auto_stream",
      outcome: autoNext ? "auto_expanded" : "auto_collapsed",
      corrId: buildTraceCorrId(current.scopeKey, opts.blockKind, current.blockId),
    });
    setState((prev) => (prev.identity !== identity || prev.userToggled || prev.open === autoNext ? prev : { ...prev, open: autoNext }));
  }, [autoNext, current.blockId, current.open, current.scopeKey, current.userToggled, identity, isActive, opts.blockKind, opts.controlledOpen, opts.mode, opts.surface]);

  const effectiveOpen = opts.controlledOpen !== undefined ? opts.controlledOpen : current.open;
  const latestRef = useRef({ opts, effectiveOpen, scope, id, identity });
  latestRef.current = { opts, effectiveOpen, scope, id, identity };

  const onKeyDown = useCallback((event: { key?: string }) => {
    if (event.key === "Enter" || event.key === " ") {
      keyActivatedRef.current = true;
    }
  }, []);

  const setManualOpen = useCallback((nextOpen: boolean) => {
    const { opts: curOpts, scope: curScope, id: curId, identity: curIdentity } = latestRef.current;
    writeTraceCollapseChoice(curScope, curOpts.blockKind, curId, nextOpen);
    setState((prev) => ({
      ...prev,
      identity: curIdentity,
      scopeKey: curScope,
      blockId: curId,
      open: nextOpen,
      userToggled: true,
      restoredFromDefault: null,
    }));
  }, []);

  const toggle = useCallback((event?: { detail?: number; nativeEvent?: { detail?: number; pointerType?: string } }) => {
    const { opts: curOpts, effectiveOpen: prevOpen, scope: curScope, id: curId, identity: curIdentity } = latestRef.current;
    const trigger = resolveDomToggleTrigger(event, keyActivatedRef.current);
    keyActivatedRef.current = false;
    const nextOpen = !prevOpen;
    writeTraceCollapseChoice(curScope, curOpts.blockKind, curId, nextOpen);
    if (curOpts.mirrorOnManualToggle) {
      for (const m of curOpts.mirrorOnManualToggle(nextOpen)) {
        writeTraceCollapseChoice(curScope, m.blockKind, m.blockId, m.open);
      }
    }
    emitTraceToggleTelemetry({
      surface: curOpts.surface,
      mode: curOpts.mode,
      blockKind: curOpts.blockKind,
      prevOpen,
      nextOpen,
      trigger,
      outcome: nextOpen ? "expanded" : "collapsed",
      corrId: buildTraceCorrId(curScope, curOpts.blockKind, curId),
    });
    if (curOpts.controlledOpen !== undefined) {
      curOpts.onControlledOpenChange?.(nextOpen, trigger);
    } else {
      setState({
        identity: curIdentity,
        scopeKey: curScope,
        blockId: curId,
        open: nextOpen,
        userToggled: true,
        restoredFromDefault: null,
      });
    }
    return nextOpen;
  }, []);

  return { open: effectiveOpen, userToggled: current.userToggled, toggle, onKeyDown, setManualOpen };
}

/** Simulates a page reload in tests: clears in-memory LRU while keeping `sessionStorage` intact. */
export function resetTraceCollapseMemoryForTest(): void {
  memoryCache.clear();
  hydratedFromStorage = false;
}

/** Full test cleanup: clears memory cache, `sessionStorage`, and any registered telemetry sink. */
export function clearTraceCollapseStateForTest(): void {
  memoryCache.clear();
  hydratedFromStorage = false;
  customTelemetrySink = null;
  const storage = getSessionStorageSafe();
  if (storage) {
    try {
      storage.removeItem(TRACE_COLLAPSE_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}
