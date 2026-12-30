/**
 * T-091 Mobile Execution Trace & Thinking Collapse Persistence + Anonymous Telemetry Regression Suite.
 *
 * Verifies:
 * 1. `useMobilePersistentTraceOpen` persists manual collapse/expand across FlashList cell recycling
 *    (`groupId` / `blockId` changes and returns), screen unmount/remount (lightbox, tab switch),
 *    continued streaming, scope hydration (`agent::` -> `agent::sess-1`), and web/HarmonyOS reload.
 * 2. Untouched cards and subsequent turns retain exact default behavior (`autoOpenTarget` + `auto_stream`
 *    collapse on `hasFollowingAssistant`), and expanding one historical card never affects siblings.
 * 3. Standalone `ThinkingPill` manual toggle propagates cleanly when promoted into `ToolGroup` (`g-<id>`),
 *    while inline `ThinkingPill` toggles stay isolated from the enclosing group.
 * 4. Storage and telemetry (`setMobileTraceToggleTelemetrySink` / default log sink) carry ONLY
 *    anonymous opaque `corrId` (`tr_<12hex>`) and enum/boolean fields — zero commands, prose, paths, or raw IDs.
 * 5. `apps/mobile/src/components/chat.tsx` wires `ThinkingPill` & `ToolGroup` with immutable `blockId`
 *    (never live-only `streamKey` that drifts on settle) and `SubCtx.traceScopeKey`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import React from "react";
import {
  clearMobileTraceCollapseStateForTest,
  isMobileTraceScopeHydration,
  MAX_MOBILE_TRACE_COLLAPSE_ENTRIES,
  MOBILE_TRACE_COLLAPSE_STORAGE_KEY,
  readMobileTraceCollapseChoice,
  registerDefaultMobileTraceLogSink,
  resetMobileTraceCollapseMemoryForTest,
  resolveMobileTraceInitialOpen,
  resolveMobileTraceNextOpen,
  setMobileTraceToggleTelemetrySink,
  useMobilePersistentTraceOpen,
  writeMobileTraceCollapseChoice,
  type MobileTraceToggleTelemetryEvent,
  type UseMobilePersistentTraceOpenOptions,
} from "../src/lib/mobileTraceCollapseState.ts";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.has(k) ? map.get(k)! : null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, String(v)); },
  };
}

function withSessionStorage<T>(fn: (storage: Storage) => T): T {
  const prev = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const storage = createMemoryStorage();
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true, writable: true });
  clearMobileTraceCollapseStateForTest();
  registerDefaultMobileTraceLogSink(null);
  try {
    return fn(storage);
  } finally {
    clearMobileTraceCollapseStateForTest();
    registerDefaultMobileTraceLogSink(null);
    if (prev) Object.defineProperty(globalThis, "sessionStorage", prev);
    else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
  }
}

function createHookHarness<Props, Result>(hookFn: (props: Props) => Result) {
  type Slot =
    | { kind: "state"; value: unknown }
    | { kind: "ref"; current: unknown }
    | { kind: "effect"; deps?: readonly unknown[]; fn?: () => void | (() => void); cleanup?: () => void }
    | { kind: "callback"; fn: unknown; deps?: readonly unknown[] };
  const slots: Slot[] = [];
  let cursor = 0;
  let pendingEffects: number[] = [];
  let latestProps!: Props;
  let latestResult!: Result;

  const sameDeps = (a?: readonly unknown[], b?: readonly unknown[]) =>
    Boolean(a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i])));

  const dispatcher = {
    useState<T>(init: T | (() => T)) {
      const idx = cursor++;
      if (!slots[idx]) slots[idx] = { kind: "state", value: typeof init === "function" ? (init as () => T)() : init };
      const slot = slots[idx] as Extract<Slot, { kind: "state" }>;
      return [slot.value as T, (next: T | ((p: T) => T)) => {
        slot.value = typeof next === "function" ? (next as (p: T) => T)(slot.value as T) : next;
      }] as const;
    },
    useRef<T>(init: T) {
      const idx = cursor++;
      if (!slots[idx]) slots[idx] = { kind: "ref", current: init };
      return slots[idx] as { current: T };
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as Extract<Slot, { kind: "effect" }> | undefined;
      if (!prev || !sameDeps(prev.deps, deps)) {
        slots[idx] = { kind: "effect", deps, fn, cleanup: prev?.cleanup };
        pendingEffects.push(idx);
      }
    },
    useCallback<T>(fn: T, deps?: readonly unknown[]) {
      const idx = cursor++;
      const prev = slots[idx] as Extract<Slot, { kind: "callback" }> | undefined;
      if (!prev || !sameDeps(prev.deps, deps)) slots[idx] = { kind: "callback", fn, deps };
      return (slots[idx] as Extract<Slot, { kind: "callback" }>).fn as T;
    },
  };

  const internals = (React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown };
  }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE!;

  const render = (props: Props): Result => {
    latestProps = props;
    for (let pass = 0; pass < 4; pass += 1) {
      cursor = 0;
      pendingEffects = [];
      const prevH = internals.H;
      internals.H = dispatcher;
      try {
        latestResult = hookFn(props);
      } finally {
        internals.H = prevH;
      }
      const before = slots.map((s) => (s.kind === "state" ? s.value : null));
      for (const idx of pendingEffects) {
        const slot = slots[idx] as Extract<Slot, { kind: "effect" }>;
        slot.cleanup?.();
        const cleanup = slot.fn?.();
        slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
      if (!slots.some((s, i) => s.kind === "state" && !Object.is(s.value, before[i]))) break;
    }
    return latestResult;
  };

  return {
    render,
    rerender: (p: Props = latestProps) => render(p),
    unmount: () => {
      for (const s of slots) if (s?.kind === "effect") s.cleanup?.();
      slots.length = 0;
    },
    get current() { return latestResult; },
  };
}

describe("T-091 Mobile trace collapse persistence & anonymous telemetry", () => {
  test("ToolGroup manual collapse survives FlashList cell recycle, screen remount, continued streaming, and reload without affecting next turn", () =>
    withSessionStorage((storage) => {
      const events: MobileTraceToggleTelemetryEvent[] = [];
      setMobileTraceToggleTelemetrySink((ev) => events.push(ev));

      const scope = "host-m/hc:a1::sess-7";
      const makeOpts = (groupId: string, autoOpenTarget: boolean): UseMobilePersistentTraceOpenOptions => ({
        scopeKey: scope,
        blockKind: "activity_group",
        blockId: groupId,
        surface: "mobile_agent_chat",
        mode: "grouped",
        autoOpenTarget,
      });

      // 1) Mount live group g-tc-1 (autoOpen=true), user taps collapse
      const cell = createHookHarness(useMobilePersistentTraceOpen);
      assert.equal(cell.render(makeOpts("g-tc-1", true)).open, true);
      cell.current.toggle("user_click");
      cell.rerender();
      assert.equal(cell.current.open, false);
      assert.equal(events.at(-1)?.trigger, "user_click");
      assert.equal(events.at(-1)?.outcome, "collapsed");

      // 2) FlashList recycles cell to untouched live group g-tc-2 -> must open (zero state leak from g-tc-1!)
      assert.equal(cell.rerender(makeOpts("g-tc-2", true)).open, true);
      assert.equal(cell.current.userToggled, false);

      // 3) FlashList recycles back to g-tc-1 -> restores collapsed + emits remount_restore!
      assert.equal(cell.rerender(makeOpts("g-tc-1", true)).open, false);
      assert.equal(cell.current.userToggled, true);
      assert.equal(events.at(-1)?.trigger, "remount_restore");
      assert.equal(events.at(-1)?.outcome, "restored_collapsed");

      // 4) Continued streaming & settling on g-tc-1 keeps it collapsed
      assert.equal(cell.rerender(makeOpts("g-tc-1", false)).open, false);
      assert.equal(cell.rerender(makeOpts("g-tc-1", true)).open, false);

      // 5) Full unmount + simulated web/HarmonyOS reload (sessionStorage intact) restores collapsed
      cell.unmount();
      resetMobileTraceCollapseMemoryForTest();
      const afterReload = createHookHarness(useMobilePersistentTraceOpen);
      assert.equal(afterReload.render(makeOpts("g-tc-1", true)).open, false);

      // 6) Untouched g-tc-2 auto-collapses via auto_stream when assistant finishes
      assert.equal(afterReload.rerender(makeOpts("g-tc-2", true)).open, true);
      assert.equal(afterReload.rerender(makeOpts("g-tc-2", false)).open, false);
      assert.equal(events.at(-1)?.trigger, "auto_stream");
      assert.equal(events.at(-1)?.outcome, "auto_collapsed");
      afterReload.unmount();

      // 7) Zero PII / raw ID leakage in storage or telemetry
      const rawStorage = storage.getItem(MOBILE_TRACE_COLLAPSE_STORAGE_KEY) ?? "";
      assert.ok(rawStorage.includes("tr_"));
      for (const secret of ["host-m/hc:a1", "sess-7", "g-tc-1", "g-tc-2"]) {
        assert.equal(rawStorage.includes(secret), false);
        assert.equal(JSON.stringify(events).includes(secret), false);
      }
      for (const ev of events) {
        assert.match(ev.corrId, /^tr_[0-9a-f]{12}$/);
        assert.deepEqual(Object.keys(ev).sort(), ["blockKind", "corrId", "mode", "nextOpen", "outcome", "prevOpen", "surface", "trigger"]);
      }
    }));

  test("standalone ThinkingPill promotion to ToolGroup, scope hydration, LRU eviction, default log sink, and chat.tsx immutable blockId wiring", () =>
    withSessionStorage(() => {
      const scope = "host-m/hc:a2::sess-11";
      // Standalone thinking collapsed -> promoted ToolGroup `g-th-9` inherits collapsed
      writeMobileTraceCollapseChoice(scope, "thinking", "th-9", false);
      assert.equal(
        readMobileTraceCollapseChoice(scope, "activity_group", "g-th-9", { blockKind: "thinking", blockIds: ["th-9"] }),
        false,
      );
      // Inline thinking toggle stays isolated from enclosing ToolGroup
      writeMobileTraceCollapseChoice(scope, "activity_group", "g-th-10", true);
      writeMobileTraceCollapseChoice(scope, "inline_thinking", "th-10", false);
      assert.equal(readMobileTraceCollapseChoice(scope, "activity_group", "g-th-10"), true);
      assert.equal(readMobileTraceCollapseChoice(scope, "inline_thinking", "th-10"), false);

      // Cold-start scope hydration preserves collapse
      assert.equal(isMobileTraceScopeHydration("host-m/hc:a2::", "host-m/hc:a2::sess-11"), true);
      const h = createHookHarness(useMobilePersistentTraceOpen);
      h.render({
        scopeKey: "host-m/hc:a2::",
        blockKind: "activity_group",
        blockId: "g-hydr-1",
        surface: "mobile_agent_chat",
        mode: "grouped",
        autoOpenTarget: true,
      });
      h.current.toggle("user_click");
      const afterHydrate = h.rerender({
        scopeKey: "host-m/hc:a2::sess-11",
        blockKind: "activity_group",
        blockId: "g-hydr-1",
        surface: "mobile_agent_chat",
        mode: "grouped",
        autoOpenTarget: true,
      });
      assert.equal(afterHydrate.open, false);
      assert.equal(readMobileTraceCollapseChoice("host-m/hc:a2::sess-11", "activity_group", "g-hydr-1"), false);
      h.unmount();

      // Default log sink fires when no custom sink overrides it
      const logged: MobileTraceToggleTelemetryEvent[] = [];
      registerDefaultMobileTraceLogSink((ev) => logged.push(ev));
      assert.equal(resolveMobileTraceInitialOpen(true, false), false);
      assert.equal(resolveMobileTraceNextOpen(false, true, true), false);
      const h2 = createHookHarness(useMobilePersistentTraceOpen);
      h2.render({
        scopeKey: scope,
        blockKind: "thinking",
        blockId: "th-log-1",
        surface: "mobile_agent_chat",
        mode: "thinking",
        autoOpenTarget: false,
      });
      h2.current.toggle("user_click");
      assert.equal(logged.length, 1);
      assert.equal(logged[0]!.outcome, "expanded");
      h2.unmount();

      // Bounded LRU eviction
      for (let i = 0; i < MAX_MOBILE_TRACE_COLLAPSE_ENTRIES + 20; i += 1) {
        writeMobileTraceCollapseChoice(scope, "activity_group", `g-evict-${i}`, true);
      }
      assert.equal(readMobileTraceCollapseChoice(scope, "activity_group", "g-evict-0"), undefined);
      assert.equal(readMobileTraceCollapseChoice(scope, "activity_group", `g-evict-${MAX_MOBILE_TRACE_COLLAPSE_ENTRIES + 19}`), true);

      // Verify chat.tsx binds ThinkingPill to immutable `item.id` / `entry.id` (not live-only streamKey) and threads traceScopeKey
      const chatSrc = readFileSync(new URL("../src/components/chat.tsx", import.meta.url), "utf8");
      assert.match(chatSrc, /blockId=\{item\.id\}/, "standalone ThinkingPill must bind to immutable item.id");
      assert.match(chatSrc, /blockId=\{entry\.id\}/, "inline ThinkingPill must bind to immutable entry.id");
      assert.match(chatSrc, /traceScopeKey\?:\s*string/, "SubCtx must carry traceScopeKey");
      assert.match(chatSrc, /registerDefaultMobileTraceLogSink/);
    }));
});
