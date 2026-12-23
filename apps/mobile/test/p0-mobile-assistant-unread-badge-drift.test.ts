/**
 * Permanent P0 Mobile Regression Suite (`TICK-B12-UNREAD-BADGE`):
 * End-to-end verification of `apps/mobile/src/lib/assistant.ts` unread badge integrity:
 * - Booting from `applyAssistantState` (120 items) followed by 83 out-of-window historical
 *   `acknowledged: true` replays (and cap-evicted old unacked replays) keeps `unread === 0`.
 * - Actionable Tier-1 notice increments unread to `1`, and remote cross-device ack decrements to `0`
 *   (covering BOTH nested `notice.acknowledged: true` AND top-level-only `acknowledged: true` without
 *   a `.notice` payload so `isSameAssistantItem` can never silently drop an ack update).
 * - Tier-0 non-urgent notices stay at `0`; Tier-0 `urgent: true`, Tier-2, and legacy `triageTier === undefined`
 *   notices increment cleanly.
 * - `reset-clear`, `remote-reset` (`assistant_reset`), and `server-switch` all clear `unread === 0`.
 * - Direct protected-test `useAssistant.setState({ unread: 0 })` reset compatibility works cleanly.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  AssistantItem,
  AssistantState,
  AssistantTriageTier,
  Notice,
  NoticeKind,
  NoticeVerdict,
  ServerFrame,
} from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileUnreadBadgeDriftShimsInstalled__";
const HISTORICAL_REPLAY_BURST = 83;
const CANONICAL_HISTORY_CAP = 200;
const BASE_TS = 1_700_200_000_000;

async function ensureShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

  const virtualModules = new Map<string, string>([
    [
      "@react-native-async-storage/async-storage",
      `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    ],
    [
      "react-native",
      `
        export const Platform = { OS: "ios", Version: 18, constants: {} };
        export const AppState = { currentState: "active", addEventListener() { return { remove() {} }; } };
        export const InteractionManager = { runAfterInteractions(cb) { cb(); return { cancel() {} }; } };
        export const Linking = { openURL: async () => true, canOpenURL: async () => true };
        export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
      `,
    ],
    ["expo-constants", `export default { expoConfig: { version: "0.3.46" }, nativeAppVersion: "0.3.46" };`],
    [
      "expo-secure-store",
      `export async function getItemAsync() { return "mobile-test-token"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    ],
    ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
    [
      "zustand",
      `
        function createImpl(initializer) {
          let state;
          const listeners = new Set();
          const getState = () => state;
          const setState = (partial, replace) => {
            const next = typeof partial === "function" ? partial(state) : partial;
            if (next === state) return;
            const prev = state;
            state = replace ? next : Object.assign({}, state, next);
            for (const l of listeners) l(state, prev);
          };
          const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
          const api = { getState, setState, subscribe };
          state = initializer(setState, getState, api);
          const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
          Object.assign(useStore, api);
          return useStore;
        }
        export function create(initializer) {
          return typeof initializer === "function" ? createImpl(initializer) : createImpl;
        }
      `,
    ],
    [
      "zustand/middleware",
      `
        export function createJSONStorage(getStorage) {
          return {
            getItem: async (n) => { const r = await getStorage().getItem(n); return r ? JSON.parse(r) : null; },
            setItem: async (n, v) => { await getStorage().setItem(n, JSON.stringify(v)); },
            removeItem: async (n) => { await getStorage().removeItem(n); },
          };
        }
        export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }
      `,
    ],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: protoUrl, shortCircuit: true };
      }
      if (specifier.endsWith("modules/pocket-native")) {
        return { url: "virtual-unread:pocket-native", shortCircuit: true };
      }
      if (virtualModules.has(specifier)) {
        return { url: `virtual-unread:${specifier}`, shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        for (const ext of [".ts", ".tsx"]) {
          try {
            return nextResolve(`${specifier}${ext}`, context);
          } catch {
            // Try next extension
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === "virtual-unread:pocket-native") {
        return { format: "module", source: "export const PocketNative = null;", shortCircuit: true };
      }
      if (url.startsWith("virtual-unread:")) {
        return {
          format: "module",
          source: virtualModules.get(url.slice("virtual-unread:".length))!,
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
}

await ensureShims();

const { ASSISTANT_INITIAL_SYNC_LIMIT, isActionableUnreadNotice } = await import("@herdr-pocket/protocol");
const { useSettings } = (await import("../src/lib/store.ts")) as typeof import("../src/lib/store.ts");
const {
  ackIncident,
  applyAssistantState,
  onAssistantFrame,
  resetAssistantThreadFences,
  setAssistantWatching,
  upsertItem,
  useAssistant,
} = (await import("../src/lib/assistant.ts")) as typeof import("../src/lib/assistant.ts");

function makeNotice(
  id: string,
  ts: number,
  opts: {
    kind?: NoticeKind;
    verdict?: NoticeVerdict;
    triageTier?: AssistantTriageTier;
    noticeTier?: AssistantTriageTier;
    urgent?: boolean;
    acknowledged?: boolean;
    noticeAcknowledged?: boolean;
    incidentKey?: string;
    includeNotice?: boolean;
  } = {},
): AssistantItem {
  const notice: Notice | undefined =
    opts.includeNotice === false
      ? undefined
      : {
          id: `nt-${id}`,
          kind: opts.kind ?? "done",
          title: `Notice ${id}`,
          body: `Body ${id}`,
          ts,
          ...(opts.verdict !== undefined ? { verdict: opts.verdict } : {}),
          ...(opts.noticeTier !== undefined ? { triageTier: opts.noticeTier } : {}),
          ...(opts.urgent !== undefined ? { urgent: opts.urgent } : {}),
          ...(opts.noticeAcknowledged !== undefined ? { acknowledged: opts.noticeAcknowledged } : {}),
          ...(opts.incidentKey ? { incidentKey: opts.incidentKey } : {}),
        };
  return {
    id,
    ts,
    role: "notice",
    text: `Notice ${id}`,
    ...(opts.triageTier !== undefined ? { triageTier: opts.triageTier } : {}),
    ...(opts.acknowledged !== undefined ? { acknowledged: opts.acknowledged } : {}),
    ...(opts.incidentKey ? { incidentKey: opts.incidentKey } : {}),
    ...(notice ? { notice } : {}),
  };
}

function makeState(items: AssistantItem[]): AssistantState {
  return {
    items,
    busy: false,
    ready: true,
    voice: false,
    model: "test-model",
    reminders: [],
  };
}

function assertMobileInvariant(label: string): void {
  const s = useAssistant.getState();
  assert.equal(s.unread, s.unreadNoticeIds.length, `${label}: unread must equal unreadNoticeIds.length`);
  const visibleActionable = s.items.filter(isActionableUnreadNotice).length;
  assert.ok(
    s.unread <= visibleActionable,
    `${label}: unread (${s.unread}) must never exceed visible actionable notices (${visibleActionable})`,
  );
}

describe("P0 Mobile: Assistant unread badge zero-drift & cross-device Ack-Stop reconciliation", () => {
  test("120-item boot + 83 historical acknowledged replays + cap-evicted old unacked replay keep unread === 0", () => {
    const prevServer = useSettings.getState().server;
    try {
      useSettings.getState().set({ server: null });
      setAssistantWatching(false);
      resetAssistantThreadFences("server-switch");

      const initial120: AssistantItem[] = Array.from({ length: ASSISTANT_INITIAL_SYNC_LIMIT }, (_, idx) =>
        makeNotice(`m-boot-${idx}`, BASE_TS + idx * 1_000, {
          triageTier: idx % 2 === 0 ? 0 : 1,
          acknowledged: idx % 3 === 0,
          noticeAcknowledged: idx % 3 === 0,
        }),
      );
      applyAssistantState(makeState(initial120));
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);

      for (let i = 0; i < HISTORICAL_REPLAY_BURST; i += 1) {
        const replay = makeNotice(`m-hist-ack-${i}`, BASE_TS - (HISTORICAL_REPLAY_BURST - i) * 1_000, {
          triageTier: 1,
          acknowledged: true,
          noticeAcknowledged: true,
        });
        onAssistantFrame({ type: "assistant_item", item: replay } as ServerFrame);
        assert.equal(useAssistant.getState().unread, 0, `historical replay #${i} must keep unread === 0`);
        assertMobileInvariant(`mobile-hist-${i}`);
      }

      const fullWindow: AssistantItem[] = Array.from({ length: CANONICAL_HISTORY_CAP }, (_, idx) => ({
        id: `m-recent-${idx}`,
        ts: BASE_TS + 500_000 + idx * 1_000,
        role: "assistant",
        text: `Recent ${idx}`,
      }));
      applyAssistantState(makeState(fullWindow));
      upsertItem(makeNotice("m-ancient-unacked", BASE_TS - 999_000, { triageTier: 2, urgent: true }));
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);
      assertMobileInvariant("mobile-cap-evicted-unacked");
    } finally {
      resetAssistantThreadFences("reset-clear");
      useSettings.getState().set({ server: prevServer });
    }
  });

  test("Tier-1 arrival -> remote ack (with and without nested notice) clears unread; Tier-0 silent skipped; Tier-0 urgent / Tier-2 / legacy undefined increment", () => {
    const prevServer = useSettings.getState().server;
    try {
      useSettings.getState().set({ server: null });
      setAssistantWatching(false);
      resetAssistantThreadFences("server-switch");
      applyAssistantState(makeState([]));

      // 1. Tier-1 notice with nested notice -> remote ack clears unread
      const n1 = makeNotice("m-t1", BASE_TS + 1_000, { triageTier: 1, incidentKey: "m-inc-1" });
      onAssistantFrame({ type: "assistant_item", item: n1 } as ServerFrame);
      assert.equal(useAssistant.getState().unread, 1);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, ["m-t1"]);

      onAssistantFrame({
        type: "assistant_item",
        item: makeNotice("m-t1", BASE_TS + 1_000, {
          triageTier: 1,
          incidentKey: "m-inc-1",
          acknowledged: true,
          noticeAcknowledged: true,
        }),
      } as ServerFrame);
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);

      // 2. Top-level-only notice (no `.notice` sub-object) -> remote top-level `acknowledged: true`
      //    MUST NOT be swallowed by `isSameAssistantItem`!
      const bareNotice = makeNotice("m-bare", BASE_TS + 1_500, { triageTier: 1, includeNotice: false });
      upsertItem(bareNotice);
      assert.equal(useAssistant.getState().unread, 1);
      upsertItem({ ...bareNotice, acknowledged: true });
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);

      // 3. Tier-0 non-urgent silent/running/paused notices stay 0
      upsertItem(makeNotice("m-t0-a", BASE_TS + 2_000, { triageTier: 0 }));
      upsertItem(makeNotice("m-t0-b", BASE_TS + 2_100, { noticeTier: 0, urgent: false }));
      upsertItem(makeNotice("m-t0-done-ok", BASE_TS + 2_200, { triageTier: 0, kind: "done", verdict: "ok" }));
      upsertItem(makeNotice("m-t0-done-stopped", BASE_TS + 2_300, { triageTier: 0, kind: "done", verdict: "stopped" }));
      upsertItem(makeNotice("m-t0-done-running", BASE_TS + 2_400, { triageTier: 0, kind: "done", verdict: "running" }));
      upsertItem(makeNotice("m-t0-done-paused", BASE_TS + 2_500, { triageTier: 0, kind: "done", verdict: "paused" }));
      upsertItem(makeNotice("m-t0-blocked-paused", BASE_TS + 2_600, { triageTier: 0, kind: "blocked", verdict: "paused" }));
      upsertItem(makeNotice("m-t0-reminder-running", BASE_TS + 2_700, { triageTier: 0, kind: "reminder", verdict: "running" }));
      assert.equal(useAssistant.getState().unread, 0);

      // 3b. Product P0: Tier-0 reminders, blocked approvals/decisions, and failures MUST increment
      upsertItem(makeNotice("m-t0-reminder", BASE_TS + 2_800, { triageTier: 0, kind: "reminder" }));
      assert.equal(useAssistant.getState().unread, 1);
      upsertItem(makeNotice("m-t0-decide", BASE_TS + 2_850, { triageTier: 0, kind: "blocked", verdict: "decide" }));
      assert.equal(useAssistant.getState().unread, 2);
      upsertItem(makeNotice("m-t0-failed", BASE_TS + 2_900, { triageTier: 0, kind: "done", verdict: "failed" }));
      assert.equal(useAssistant.getState().unread, 3);
      resetAssistantThreadFences("reset-clear");

      // 4. Tier-0 urgent, Tier-2, and legacy undefined increment cleanly
      upsertItem(makeNotice("m-t0-urgent", BASE_TS + 3_000, { triageTier: 0, urgent: true }));
      assert.equal(useAssistant.getState().unread, 1);
      upsertItem(makeNotice("m-t2", BASE_TS + 4_000, { triageTier: 2, urgent: true }));
      assert.equal(useAssistant.getState().unread, 2);
      upsertItem(makeNotice("m-legacy", BASE_TS + 5_000, { includeNotice: false }));
      assert.equal(useAssistant.getState().unread, 3);
      assertMobileInvariant("mobile-tier-filtering");

      // Watching clears both unread and unreadNoticeIds
      setAssistantWatching(true);
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);
      setAssistantWatching(false);
    } finally {
      setAssistantWatching(false);
      resetAssistantThreadFences("reset-clear");
      useSettings.getState().set({ server: prevServer });
    }
  });

  test("reset-clear, remote-reset, server-switch, protected-test setState({ unread: 0 }), cap eviction, snapshot ack, and ackIncident rollback", async () => {
    const prevServer = useSettings.getState().server;
    const origFetch = globalThis.fetch;
    try {
      useSettings.getState().set({ server: null });
      setAssistantWatching(false);
      resetAssistantThreadFences("server-switch");

      // reset-clear clears unread
      upsertItem(makeNotice("mr-1", BASE_TS + 1_000, { triageTier: 1 }));
      assert.equal(useAssistant.getState().unread, 1);
      resetAssistantThreadFences("reset-clear");
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);

      // remote-reset via WS frame clears unread
      upsertItem(makeNotice("mr-2", BASE_TS + 2_000, { triageTier: 1 }));
      assert.equal(useAssistant.getState().unread, 1);
      onAssistantFrame({ type: "assistant_reset" } as ServerFrame);
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);

      // Protected-test direct `setState({ unread: 0 })` reset compatibility
      upsertItem(makeNotice("m-compat-1", BASE_TS + 3_000, { triageTier: 1 }));
      assert.equal(useAssistant.getState().unread, 1);
      useAssistant.setState({ unread: 0 });
      upsertItem(makeNotice("m-compat-2", BASE_TS + 4_000, { triageTier: 1 }));
      assert.equal(useAssistant.getState().unread, 1);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, ["m-compat-2"]);

      // Snapshot ack clears unread to 0
      applyAssistantState(
        makeState([
          makeNotice("m-compat-2", BASE_TS + 4_000, { triageTier: 1, acknowledged: true, noticeAcknowledged: true }),
        ]),
      );
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);

      // Cap-200 eviction drops evicted unread notice
      upsertItem(makeNotice("m-evict", BASE_TS + 5_000, { triageTier: 1 }));
      assert.equal(useAssistant.getState().unread, 1);
      for (let i = 0; i < CANONICAL_HISTORY_CAP; i += 1) {
        upsertItem({
          id: `m-push-${i}`,
          ts: BASE_TS + 10_000 + i * 100,
          role: "user",
          text: `msg ${i}`,
        });
      }
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);
      assertMobileInvariant("mobile-after-cap-eviction");

      // Optimistic ackIncident clears unread while unwatched and restores on HTTP 500 rollback
      useSettings.getState().set({ server: "https://pocket.example.com" });
      resetAssistantThreadFences("reset-clear");
      upsertItem(makeNotice("m-ack-local", BASE_TS + 50_000, { triageTier: 2, incidentKey: "m-inc-local" }));
      assert.equal(useAssistant.getState().unread, 1);

      globalThis.fetch = (async () => new Response("err", { status: 500 })) as typeof fetch;
      const failed = await ackIncident("m-inc-local", "app");
      assert.equal(failed.ok, false);
      assert.equal(useAssistant.getState().unread, 1);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, ["m-ack-local"]);

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch;
      const ok = await ackIncident("m-inc-local", "app");
      assert.equal(ok.ok, true);
      assert.equal(useAssistant.getState().unread, 0);
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);

      // QA P1-1 Case 1: in-flight ack failure after watching true -> false MUST NOT revive n1 or n2
      resetAssistantThreadFences("reset-clear");
      upsertItem(makeNotice("m-race-n1", BASE_TS + 60_000, { triageTier: 1, incidentKey: "m-inc-race-1" }));
      upsertItem(makeNotice("m-race-n2", BASE_TS + 61_000, { triageTier: 1, incidentKey: "m-inc-race-2" }));
      assert.equal(useAssistant.getState().unread, 2);
      let resolveFetch1!: (res: Response) => void;
      let markFetch1Started!: () => void;
      const fetch1Started = new Promise<void>((resolve) => { markFetch1Started = resolve; });
      globalThis.fetch = (() => {
        markFetch1Started();
        return new Promise<Response>((resolve) => { resolveFetch1 = resolve; });
      }) as typeof fetch;
      const pending1 = ackIncident("m-inc-race-1", "app");
      assert.equal(useAssistant.getState().unread, 1);
      await fetch1Started;
      setAssistantWatching(true);
      assert.equal(useAssistant.getState().unread, 0);
      setAssistantWatching(false);
      resolveFetch1(new Response("err", { status: 500 }));
      const failRace1 = await pending1;
      assert.equal(failRace1.ok, false);
      assert.equal(useAssistant.getState().unread, 0, "rollback after watch-clear must never revive n1 or n2");
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, []);

      // QA P1-1 Case 2: in-flight ack(inc-1) failure while remote device acks n2 restores ONLY n1, never n2
      resetAssistantThreadFences("reset-clear");
      upsertItem(makeNotice("m-race2-n1", BASE_TS + 70_000, { triageTier: 1, incidentKey: "m-inc-race2-1" }));
      upsertItem(makeNotice("m-race2-n2", BASE_TS + 71_000, { triageTier: 1, incidentKey: "m-inc-race2-2" }));
      assert.equal(useAssistant.getState().unread, 2);
      let resolveFetch2!: (res: Response) => void;
      let markFetch2Started!: () => void;
      const fetch2Started = new Promise<void>((resolve) => { markFetch2Started = resolve; });
      globalThis.fetch = (() => {
        markFetch2Started();
        return new Promise<Response>((resolve) => { resolveFetch2 = resolve; });
      }) as typeof fetch;
      const pending2 = ackIncident("m-inc-race2-1", "app");
      assert.equal(useAssistant.getState().unread, 1);
      await fetch2Started;
      onAssistantFrame({
        type: "assistant_item",
        item: makeNotice("m-race2-n2", BASE_TS + 71_000, {
          triageTier: 1,
          incidentKey: "m-inc-race2-2",
          acknowledged: true,
          noticeAcknowledged: true,
        }),
      } as ServerFrame);
      assert.equal(useAssistant.getState().unread, 0);
      resolveFetch2(new Response("err", { status: 500 }));
      const failRace2 = await pending2;
      assert.equal(failRace2.ok, false);
      assert.equal(useAssistant.getState().unread, 1, "rollback must restore ONLY n1, never cross-device-acked n2");
      assert.deepEqual(useAssistant.getState().unreadNoticeIds, ["m-race2-n1"]);
    } finally {
      globalThis.fetch = origFetch;
      setAssistantWatching(false);
      resetAssistantThreadFences("reset-clear");
      useSettings.getState().set({ server: prevServer });
    }
  });
});
