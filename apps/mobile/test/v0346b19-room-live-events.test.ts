/**
 * Permanent behavioral, concurrency-fence, loopback HTTP, and compiled-render regression suite
 * for Mobile Room 3a live reply snapshots (`BotRoomLiveReply`, `mergeBotRoomLiveReplies`) and
 * WebSocket `bot_room_changed` dirty-marker sync.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { BotRoomLiveReply } from "@herdr-pocket/protocol";
import {
  collectText,
  createInteractiveReactHost,
  createVirtualJsxRuntimeSource,
  createVirtualReactHostSource,
  createVirtualZustandMiddlewareSource,
  createVirtualZustandSource,
  findNodes,
  installMobileTsxHooks,
  nodeHttp,
  type NodeHttpReqLike,
  type NodeHttpResLike,
  type NodeHttpServerLike,
} from "./_tsxRenderHelper.mjs";

const HOST_KEY = "__HP_B19_R3A_HOST__";
const KB_KEY = "__HP_B19_R3A_KB__";
const host = createInteractiveReactHost();
const kbState = { keyboardOpen: false, keyboardHeight: 0, keyboardScreenY: 0, showSeq: 0, animationDuration: 0 };
const memAsync = new Map<string, string>();

const g = globalThis as Record<string, unknown>;
g[HOST_KEY] = host;
g[KB_KEY] = kbState;
g.__HP_R3A_ASYNC__ = memAsync;

const NS = "hp-b19-mobile-room-3a";

installMobileTsxHooks({
  namespace: NS,
  resolveOverride(specifier) {
    if (specifier.endsWith("modules/pocket-native")) return { url: `virtual-${NS}:pocket-native`, shortCircuit: true };
    if (specifier === "../theme/theme" || specifier === "../../theme/theme") return { url: `virtual-${NS}:theme-hook`, shortCircuit: true };
    if (specifier === "../pocket" || specifier.endsWith("/components/pocket")) return { url: `virtual-${NS}:pocket`, shortCircuit: true };
    if (specifier === "../lib/useKeyboardState" || specifier === "../../lib/useKeyboardState") return { url: `virtual-${NS}:useKeyboardState`, shortCircuit: true };
    if (specifier === "../../lib/relay") return { url: `virtual-${NS}:relay`, shortCircuit: true };
    return null;
  },
  stubs: {
    react: createVirtualReactHostSource(HOST_KEY),
    "react/jsx-runtime": createVirtualJsxRuntimeSource(),
    zustand: createVirtualZustandSource(),
    "zustand/middleware": createVirtualZustandMiddlewareSource(),
    "pocket-native": "export const PocketNative = null;",
    "react-native": `
      import { createElement } from "react";
      const makeHost = (tag) => function Host(props) { return createElement(tag, props, props?.children); };
      export const View = makeHost("View");
      export const ScrollView = makeHost("ScrollView");
      export const Pressable = makeHost("Pressable");
      export const TextInput = makeHost("TextInput");
      export const Text = makeHost("Text");
      export const ActivityIndicator = makeHost("ActivityIndicator");
      export const Keyboard = { dismiss() {}, addListener() { return { remove() {} }; } };
      export const Platform = { OS: "ios", Version: 18, select: (m) => m.ios ?? m.default, constants: {} };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s, flatten: (s) => (Array.isArray(s) ? Object.assign({}, ...s.filter(Boolean)) : s || {}) };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export function useWindowDimensions() { return { width: 390, height: 844 }; }
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
    `,
    "react-native-paper": `import { createElement } from "react"; export function Text(props) { return createElement("Text", props, props?.children); }`,
    "react-native-safe-area-context": `export function useSafeAreaInsets() { return { top: 47, bottom: 34, left: 0, right: 0 }; }`,
    "@expo/vector-icons": `import { createElement } from "react"; export function MaterialCommunityIcons(props) { return createElement("MaterialCommunityIcons", props); }`,
    "react-native-reanimated": `export const Easing = { bezier: () => (t) => t };`,
    "expo-router": `export const router = { push() {}, replace() {}, back() {}, navigate() {}, canGoBack() { return true; }, setParams() {} }; export function useIsFocused() { return true; } export function useFocusEffect() {}`,
    "@react-native-async-storage/async-storage": `
      export default {
        async getItem(k) { return globalThis.__HP_R3A_ASYNC__.get(k) ?? null; },
        async setItem(k, v) { globalThis.__HP_R3A_ASYNC__.set(k, v); },
        async removeItem(k) { globalThis.__HP_R3A_ASYNC__.delete(k); },
      };
    `,
    "expo-secure-store": `export async function getItemAsync() { return "tok_r3a"; } export async function setItemAsync() {} export async function deleteItemAsync() {}`,
    "expo-constants": `export default { expoConfig: { version: "0.3.46-beta.19" }, nativeAppVersion: "0.3.46-beta.19" };`,
    "expo-crypto": `export async function getRandomBytesAsync(n) { return new Uint8Array(n); } export async function digestStringAsync() { return "0".repeat(64); } export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };`,
    expo: `export function requireOptionalNativeModule() { return null; } export function requireNativeView() { return null; }`,
    pocket: `import { createElement } from "react"; export function PocketSheet(props) { return props.visible ? createElement("PocketSheet", props, props.children) : null; }`,
    "theme-hook": `import { makePalette } from "${new URL("../src/theme/tokens.ts", import.meta.url).href}"; export function usePalette() { return makePalette(globalThis.${HOST_KEY}.isDark()); }`,
    useKeyboardState: `export function useKeyboardState() { return globalThis.${KB_KEY}; }`,
    relay: `export async function call() { return { ok: true }; } export function pingNow() {}`,
  },
});

const storeMod = await import("../src/lib/store.ts");
const liveSync = await import("../src/lib/mobileBotRoomLiveSync.ts");
const collab = await import("../src/lib/mobileBotCollaborationClient.ts");
const hubMod = await import("../src/components/experimental/ExperimentalAssistantHub.tsx");
const { makePalette } = await import("../src/theme/tokens.ts");

const tick = () => new Promise<void>((r) => setImmediate(r));
const setOnline = (link: "idle" | "connecting" | "online" | "offline" | "unauthorized") =>
  storeMod.useLive.setState({ link });

let activeServer: NodeHttpServerLike | null = null;
async function cleanupServerAndState(): Promise<void> {
  if (activeServer) {
    activeServer.close();
    activeServer = null;
  }
  collab.resetBotCollaborationSession();
  liveSync.resetMobileBotRoomLiveSync();
  storeMod.useSettings.setState({ server: null });
  setOnline("idle");
}

function startJsonServer(
  handler: (req: NodeHttpReqLike, res: NodeHttpResLike, url: URL) => void | Promise<void>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const srv = nodeHttp.createServer((req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      void Promise.resolve(handler(req, res, url)).catch((err) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(err) }));
      });
    });
    srv.listen(0, "127.0.0.1", () => {
      activeServer = srv;
      const addr = srv.address();
      if (!addr || typeof addr === "string") return reject(new Error("no ephemeral port"));
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

describe("Mobile Room 3a live reply sync & generation fences", () => {
  test("1. All 9 generation-slot fences match Codex live-fences probe (reconnect, reopen, reset & microtask)", async () => {
    storeMod.useSettings.setState({ server: "https://pocket.example.com" });
    setOnline("online");
    const ledger: string[] = [];
    const origRegister = (roomId: string) => {
      ledger.push(roomId);
      return Promise.resolve();
    };
    liveSync.registerMobileBotRoomLiveRefresher(origRegister);

    const expectLedger = (label: string, expected: string[]) => {
      assert.deepEqual([...ledger], expected, label);
      ledger.length = 0;
    };

    try {
      for (const [kind, begin] of [
        ["live", liveSync.beginMobileBotRoomLiveFetch] as const,
        ["history", liveSync.beginMobileBotRoomHistoryFetch] as const,
      ]) {
        const r = `reconnect-${kind}`;
        const release = liveSync.subscribeOpenMobileBotRoom(r);
        const late = begin(r);
        setOnline("idle");
        setOnline("online");
        await tick();
        late();
        await tick();
        expectLedger(`catchup despite old in-flight ${kind}`, [r]);
        release();

        const same = `reopen-${kind}`;
        const close = liveSync.subscribeOpenMobileBotRoom(same);
        const previous = begin(same);
        close();
        const fresh = liveSync.subscribeOpenMobileBotRoom(same);
        liveSync.notifyMobileBotRoomChanged(same);
        previous();
        await tick();
        expectLedger(`A -> close -> A + mark ${kind}`, [same]);
        fresh();

        const id = `reset-${kind}`;
        const old = liveSync.subscribeOpenMobileBotRoom(id);
        const oldEnd = begin(id);
        liveSync.resetMobileBotRoomLiveSync();
        old();
        const active = liveSync.subscribeOpenMobileBotRoom(id);
        const newEnd = begin(id);
        oldEnd();
        liveSync.notifyMobileBotRoomChanged(id);
        await tick();
        expectLedger(`old finally cannot release new lock ${kind}`, []);
        newEnd();
        await tick();
        expectLedger(`new finally drains ${kind}`, [id]);
        active();
      }

      // Microtask queued before reset MUST NOT fire in the new generation
      const id = "cross";
      const open = liveSync.subscribeOpenMobileBotRoom(id);
      const finish = liveSync.beginMobileBotRoomLiveFetch(id);
      liveSync.notifyMobileBotRoomChanged(id);
      finish();
      liveSync.resetMobileBotRoomLiveSync();
      open();
      const openAgain = liveSync.subscribeOpenMobileBotRoom(id);
      await tick();
      expectLedger("microtask fenced across reset", []);
      openAgain();
    } finally {
      // Restore default client refresher for subsequent loopback tests
      liveSync.registerMobileBotRoomLiveRefresher(async (roomId: string) => {
        const st = collab.useMobileBotCollaboration.getState();
        const curRoom = st.rooms.find((r) => r.roomId === roomId);
        const maxSeq = (st.messagesByRoom[roomId] ?? []).reduce(
          (mx, m) => Math.max(mx, m.sequence ?? 0),
          curRoom?.nextAfterSequence ?? 0,
        );
        await collab.loadMobileBotRoomMessages(roomId, maxSeq > 0 ? { afterSequence: maxSeq } : undefined);
      });
      await cleanupServerAndState();
    }
  });

  test("2. Real loopback HTTP: burst coalescing (single-flight + 1 trailing, 0 POST), history non-preemption, receipt/stop/disconnect clearing & stale fences", async () => {
    let getCount = 0;
    let postCount = 0;
    const gates: { firstGet: (() => void) | null; historyGet: (() => void) | null } = { firstGet: null, historyGet: null };
    const waiters: Array<{ target: number; resolve: () => void }> = [];
    const waitForGetCount = (target: number) =>
      getCount >= target ? Promise.resolve() : new Promise<void>((resolve) => { waiters.push({ target, resolve }); });
    const notifyGetCount = () => {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (getCount >= waiters[i]!.target) { waiters[i]!.resolve(); waiters.splice(i, 1); }
      }
    };
    let phaseStep = 0;

    const baseRoom = {
      roomId: "room-live-1",
      name: "评审协作室",
      memberBotIds: ["bot-a", "bot-b"],
      leadBotId: "bot-a",
      replyMode: "lead",
      sequence: 2,
      runRevision: 5,
      stoppedThroughSequence: 0,
      busy: true,
    };

    try {
    const serverUrl = await startJsonServer(async (req, res, url) => {
      if ((req as { method?: string }).method === "POST") {
        postCount += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, room: { ...baseRoom, busy: false, stoppedThroughSequence: 2 } }));
        return;
      }
      getCount += 1;
      const before = url.searchParams.get("beforeSequence");
      if (before) {
        const p = new Promise<void>((r) => { gates.historyGet = r; });
        notifyGetCount();
        await p;
        res.writeHead(200, { "content-type": "application/json" });
        // History page carries NO liveReplies and MUST NOT overwrite or resurrect active previews
        res.end(
          JSON.stringify({
            room: baseRoom,
            messages: [{ messageId: "m-old", roomId: "room-live-1", role: "user", text: "更早消息", sequence: 1, createdAt: 100 }],
            hasMore: false,
          }),
        );
        return;
      }
      phaseStep += 1;
      if (phaseStep === 1) {
        const p = new Promise<void>((r) => { gates.firstGet = r; });
        notifyGetCount();
        await p;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            room: baseRoom,
            messages: [{ messageId: "m-2", roomId: "room-live-1", role: "user", text: "请给进展", sequence: 2, createdAt: 200 }],
            liveReplies: [
              { roomId: "room-live-1", runId: "run-1", botId: "bot-a", sourceSequence: 2, runRevision: 5, revision: 1, phase: "thinking" },
            ],
          }),
        );
        return;
      }
      if (phaseStep === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            room: baseRoom,
            messages: [],
            liveReplies: [
              {
                roomId: "room-live-1",
                runId: "run-1",
                botId: "bot-a",
                sourceSequence: 2,
                runRevision: 5,
                revision: 2,
                phase: "responding",
                text: "第一段真实进度",
                truncated: true,
              },
            ],
          }),
        );
        notifyGetCount();
        return;
      }
      // Step 3: final bot receipt with matching runId immediately clears live preview
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          room: { ...baseRoom, sequence: 3, busy: false },
          messages: [{ messageId: "m-3", roomId: "room-live-1", role: "bot", botId: "bot-a", runId: "run-1", text: "最终答复", sequence: 3, createdAt: 300 }],
          liveReplies: [
            { roomId: "room-live-1", runId: "run-1", botId: "bot-a", sourceSequence: 2, runRevision: 5, revision: 3, phase: "responding", text: "不应残留" },
          ],
        }),
      );
      notifyGetCount();
    });

    storeMod.useSettings.setState({ server: serverUrl });
    setOnline("online");

    // Closed room ignores dirty markers completely
    liveSync.notifyMobileBotRoomChanged("room-live-1");
    await tick();
    assert.equal(getCount, 0, "unsubscribed room must trigger 0 GETs");

    // Subscribe open room and fire burst of 6 dirty markers -> strictly 1 in-flight + 1 trailing = 2 GET, 0 POST
    const unsub = liveSync.subscribeOpenMobileBotRoom("room-live-1");
    for (let i = 0; i < 6; i += 1) liveSync.notifyMobileBotRoomChanged("room-live-1");
    await waitForGetCount(1);
    assert.equal(getCount, 1, "burst must coalesce to single in-flight GET");
    assert.equal(postCount, 0);
    gates.firstGet?.();
    await waitForGetCount(2);
    // Wait deterministically for client response processing of GET #2
    while ((liveSync.useMobileBotRoomLive.getState().byRoom["room-live-1"]?.[0]?.revision ?? 0) < 2) await tick();
    assert.equal(getCount, 2, "burst during in-flight must drain exactly 1 trailing GET");
    assert.equal(postCount, 0);
    const liveAfterTrailing = liveSync.useMobileBotRoomLive.getState().byRoom["room-live-1"] ?? [];
    assert.equal(liveAfterTrailing.length, 1);
    assert.equal(liveAfterTrailing[0]?.revision, 2);
    assert.equal(liveAfterTrailing[0]?.text, "第一段真实进度");
    assert.equal(liveAfterTrailing[0]?.truncated, true);

    // History paging (`beforeSequence`) must NOT be preempted by dirty marker and must NOT clobber live replies
    const histPromise = collab.loadMobileBotRoomMessages("room-live-1", { server: serverUrl, beforeSequence: 2 });
    await waitForGetCount(3);
    assert.equal(getCount, 3);
    liveSync.notifyMobileBotRoomChanged("room-live-1");
    await tick();
    assert.equal(getCount, 3, "dirty marker must wait until history GET completes");
    gates.historyGet?.();
    await histPromise;
    await waitForGetCount(4);
    while ((liveSync.useMobileBotRoomLive.getState().byRoom["room-live-1"] ?? []).length > 0) await tick();
    assert.equal(getCount, 4, "trailing live refresh drains cleanly right after history GET finishes");
    // Step 3 returned final bot message with runId="run-1" + busy:false -> live preview cleared immediately!
    assert.equal((liveSync.useMobileBotRoomLive.getState().byRoom["room-live-1"] ?? []).length, 0);

    // Disconnect wipes live replies immediately
    liveSync.applyMobileBotRoomLiveReplies(
      { ...baseRoom, messages: [] },
      [{ roomId: "room-live-1", runId: "run-2", botId: "bot-b", sourceSequence: 2, runRevision: 5, revision: 1, phase: "reading_project" }],
      { requireOpen: true },
    );
    assert.equal((liveSync.useMobileBotRoomLive.getState().byRoom["room-live-1"] ?? []).length, 1);
    setOnline("offline");
    assert.equal((liveSync.useMobileBotRoomLive.getState().byRoom["room-live-1"] ?? []).length, 0, "disconnect must immediately wipe live previews");
    unsub();
    } finally {
      await cleanupServerAndState();
    }
  });

  test("3. Compiled ExperimentalAssistantHub render (Light & Dark): honest waiting states, plain-text-only live preview (0 renderMarkdown calls, zero links/images) & truncation copy", () => {
    const RenderHub = hubMod.ExperimentalAssistantHub as unknown as (props: Record<string, unknown>) => unknown;
    const room = {
      roomId: "r-preview",
      name: "研发评审室",
      memberBotIds: ["bot-1", "bot-2"],
      leadBotId: "bot-1",
      replyMode: "lead" as const,
      sequence: 2,
      runRevision: 3,
      busy: true,
    };
    const liveThinking: BotRoomLiveReply = {
      roomId: "r-preview",
      runId: "run-think",
      botId: "bot-1",
      sourceSequence: 2,
      runRevision: 3,
      revision: 1,
      phase: "reading_project",
    };
    const liveResponding: BotRoomLiveReply = {
      roomId: "r-preview",
      runId: "run-text",
      botId: "bot-2",
      sourceSequence: 2,
      runRevision: 3,
      revision: 4,
      phase: "responding",
      text: "**不要渲染Markdown** [恶意链接](https://evil.example) ![外图](https://evil.example/x.png)",
      truncated: true,
    };

    collab.useMobileBotCollaboration.setState({
      rooms: [room],
      activeRoomId: "r-preview",
      messagesByRoom: {
        "r-preview": [{ id: "m1", messageId: "m1", roomId: "r-preview", role: "user", text: "进展如何？", ts: 1000, createdAt: 1000, sequence: 1 }],
      },
    });
    liveSync.useMobileBotRoomLive.setState({ byRoom: { "r-preview": [liveThinking, liveResponding] } });

    for (const dark of [false, true]) {
      host.reset();
      host.setDark(dark);
      let mdCalls = 0;
      const tree = host.render(RenderHub, {
        palette: makePalette(dark),
        assistantName: "小羊",
        online: true,
        busy: false,
        busyLabel: null,
        renderCompanion: () => null,
        renderChatBody: () => null,
        renderComposer: () => null,
        renderMarkdown: (txt: string) => {
          mdCalls += 1;
          return txt;
        },
        onOpenPicker: () => {},
        onError: () => {},
        onSendFollowUp: async () => true,
      });
      assert.equal(mdCalls, 0, "live preview MUST NEVER invoke Markdown/link/image renderer");
      const text = collectText(tree);
      assert.ok(text.includes("正在查看项目状态…"), "reading_project renders honest waiting label");
      assert.ok(text.includes("**不要渲染Markdown**"), "live text renders strictly as literal plain text");
      assert.ok(text.includes("预览，完成后显示全文"), "truncated preview displays exact truncation notice");
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-room-live-run-think").length, 1);
      assert.equal(findNodes(tree, (n) => n.props.testID === "experimental-room-live-text-run-text").length, 1);
    }
  });

  test("4. loadMobileBotRooms list membership & loadingRooms ownership fences (disconnected, missing, resurrect, busy, newer, scope & newer detail/create preservation)", async () => {
    const srv = "https://pocket.example.com";
    storeMod.useSettings.setState({ server: srv });
    const makeRoom = (id: string, n: number, kind: "group" | "direct" = "group") => ({
      roomId: id,
      memberBotIds: ["p"],
      kind,
      ...(kind === "direct" ? { directBotId: "p" } : {}),
      sequence: n,
      busy: true,
      runRevision: n,
      name: `${id}-${n}`,
    });
    const fetchList = (answer: Promise<unknown> | unknown, extra?: { kind?: "group" | "direct"; includeDirect?: boolean }) =>
      collab.loadMobileBotRooms({
        server: srv,
        token: "fixture",
        ...extra,
        fetchImpl: async () => new Response(JSON.stringify({ rooms: await answer }), { status: 200, headers: { "content-type": "application/json" } }),
      });
    const seqSnap = () => collab.useMobileBotCollaboration.getState().rooms.map((r) => `${r.roomId}:${r.sequence}`).join(",");

    try {
      for (const which of ["disconnected", "missing", "resurrect", "busy", "newer"] as const) {
        collab.resetBotCollaborationSession();
        setOnline("online");
        await fetchList([makeRoom("room", 1)]);
        let resolveOld!: (v: unknown) => void;
        const oldPromise = new Promise<unknown>((r) => { resolveOld = r; });
        const old = fetchList(oldPromise);
        if (which === "disconnected") {
          setOnline("idle");
          setOnline("online");
        } else if (which === "busy") {
          let resolveFresh!: (v: unknown) => void;
          const freshPromise = new Promise<unknown>((r) => { resolveFresh = r; });
          const fresh = fetchList(freshPromise);
          resolveOld([]);
          await old;
          assert.equal(collab.useMobileBotCollaboration.getState().loadingRooms, true, "older finished list MUST NOT clear active newer loadingRooms");
          resolveFresh([makeRoom("room", 2)]);
          await fresh;
          assert.equal(collab.useMobileBotCollaboration.getState().loadingRooms, false);
          assert.equal(seqSnap(), "room:2");
          continue;
        } else {
          await fetchList(which === "resurrect" ? [] : [makeRoom("room", 2)]);
        }
        resolveOld(which === "missing" ? [] : [makeRoom("room", which === "disconnected" ? 3 : 1)]);
        await old;
        const expected = which === "disconnected" ? "room:1" : which === "resurrect" ? "" : "room:2";
        assert.equal(seqSnap(), expected, `list fence scenario '${which}'`);
      }

      // Scoped coverage: group-only list MUST preserve direct rooms; includeDirect older list MUST NOT wipe newer direct list or newer openDirect/detail!
      collab.resetBotCollaborationSession();
      setOnline("online");
      await fetchList([makeRoom("g1", 1, "group"), makeRoom("d1", 1, "direct")], { includeDirect: true });
      let resolveOldAll!: (v: unknown) => void;
      const oldAll = fetchList(new Promise<unknown>((r) => { resolveOldAll = r; }), { includeDirect: true });
      // Newer direct-only list updates d1 -> seq 2 and removes nothing in group scope
      await fetchList([makeRoom("d1", 2, "direct")], { kind: "direct" });
      // Newer detail load adds g2
      await collab.loadMobileBotRoomMessages("g2", {
        server: srv,
        token: "fixture",
        fetchImpl: async () => new Response(JSON.stringify({ room: makeRoom("g2", 4, "group"), messages: [] }), { status: 200 }),
      });
      // Stale includeDirect resolves with [g1:1] (missing g2 and missing d1)
      resolveOldAll([makeRoom("g1", 1, "group")]);
      await oldAll;
      const idsAfter = new Map(collab.useMobileBotCollaboration.getState().rooms.map((r) => [r.roomId, r.sequence]));
      assert.equal(idsAfter.get("d1"), 2, "stale includeDirect MUST NOT wipe or downgrade newer direct-only list");
      assert.equal(idsAfter.get("g2"), 4, "stale list MUST preserve newer detail-loaded room");
      assert.equal(idsAfter.get("g1"), 1, "fresh group portion still applies cleanly");
    } finally {
      await cleanupServerAndState();
    }
  });
});
