/**
 * Permanent regression & end-to-end verification suite for Mobile Tea House
 * (Experimental Multi-Device E2EE Social Network):
 * - Default OFF (`teaHouseEnabled: false`), Zero Footprint when OFF
 * - Relay sync via `GET /v1/assistant`, `GET /v1/assistant/settings`, `POST /v1/assistant/settings`, and WS `assistant_settings`
 * - Top segment gating (`对话 | 今日 | 日历` -> + `茶会`) and immediate fallback to `"chat"`
 * - `useTeaHouse` E2EE engine lifecycle, real X25519/Ed25519/AES-256-GCM DM & Group round-trips
 * - Ephemeral 15-minute invite link creation (`#k=` fragment), `星野 · 团子` demo incoming invite preview + single-use accept
 * - Pinned friends strip self-exclusion, WS reconnect `sinceSeq` catch-up, and Brand Hygiene Watchdog cleanliness
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type {
  AssistantState,
  ServerFrame,
  TeaPeerView,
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
interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readdirSync: (p: string, opts: { withFileTypes: true }) => Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const pathSpec = "node:path";
const urlSpec = "node:url";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
const nodePath = (await import(pathSpec)) as {
  join: (...parts: string[]) => string;
  relative: (from: string, to: string) => string;
  extname: (p: string) => string;
};
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

function readMobileText(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const secureStoreMem = new Map<string, string>();
let secureStoreWriteCount = 0;

(globalThis as Record<string, unknown>).__teaTestSecureStore = {
  mem: secureStoreMem,
  bumpWrite: () => {
    secureStoreWriteCount += 1;
  },
};

const virtualModules = new Map<string, string>([
  [
    "react-native",
    `
      export const Platform = { OS: "ios", select: (m) => m.ios ?? m.default };
      export const AppState = { currentState: "active", addEventListener: () => ({ remove() {} }) };
      export const AccessibilityInfo = { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) };
      export const StyleSheet = { hairlineWidth: 0.5, create: (s) => s };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
    `,
  ],
  [
    "@react-native-async-storage/async-storage",
    `
      const mem = new Map();
      export default {
        getItem: async (k) => mem.get(k) ?? null,
        setItem: async (k, v) => { mem.set(k, v); },
        removeItem: async (k) => { mem.delete(k); },
      };
    `,
  ],
  [
    "expo-secure-store",
    `
      const store = globalThis.__teaTestSecureStore;
      export async function getItemAsync(k) {
        if (k === "herdr-pocket.device-token") return "tok_tea_mobile";
        return store.mem.get(k) ?? null;
      }
      export async function setItemAsync(k, v) {
        store.bumpWrite();
        store.mem.set(k, v);
      }
      export async function deleteItemAsync(k) {
        store.mem.delete(k);
      }
    `,
  ],
  ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
  ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
  ["expo-constants", `export default { expoConfig: { version: "0.3.41" } };`],
  [
    "expo-crypto",
    `
      export async function getRandomBytesAsync(n) { return new Uint8Array(n); }
      export async function digestStringAsync() { return "0".repeat(64); }
      export const CryptoDigestAlgorithm = { SHA256: "SHA-256" };
    `,
  ],
  [
    "expo",
    `
      export function requireOptionalNativeModule() { return null; }
      export function requireNativeViewManager() { return null; }
    `,
  ],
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
        return typeof initializer === "function" ? createImpl(initializer) : (fn) => createImpl(fn);
      }
    `,
  ],
  [
    "zustand/middleware",
    `
      export function createJSONStorage(fn) { return fn(); }
      export function persist(initializer) {
        return (set, get, api) => initializer(set, get, api);
      }
    `,
  ],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: protoUrl, shortCircuit: true };
    }
    if (virtualModules.has(specifier)) {
      return { url: `virtual-tea:${encodeURIComponent(specifier)}`, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const base = new URL(specifier, context.parentURL);
      const candidates = [
        base.href,
        `${base.href}.ts`,
        `${base.href}.tsx`,
        `${base.href}/index.ts`,
        `${base.href}/index.tsx`,
      ];
      for (const candidate of candidates) {
        try {
          if (nodeFs.existsSync(fileURLToPath(new URL(candidate)))) {
            return { url: candidate, shortCircuit: true };
          }
        } catch {
          // try next candidate
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-tea:")) {
      const key = decodeURIComponent(url.slice("virtual-tea:".length));
      return { format: "module", source: virtualModules.get(key) ?? "", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const protoMod = await import("@herdr-pocket/protocol");
const { TEA_INVITE_TTL_MS, parseTeaInviteLink } = protoMod;
const storeMod = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const almaMod = await import("../src/lib/almaMobile.ts");
const teaHelpers = await import("../src/lib/teaHouseHelpers.ts");
const teaHouseMod = await import("../src/lib/teaHouse.ts");
const watchdogUrl = new URL("../../../scripts/verify/brand-hygiene-watchdog.mjs", import.meta.url).href;
const watchdogMod = (await import(watchdogUrl)) as {
  scanBrandText: (
    file: string,
    source: string,
  ) => Array<{ file: string; line: number; ruleId: string; label: string; match: string }>;
};

const { useLive, useSettings } = storeMod;
const {
  applyAssistantState,
  loadAssistant,
  loadAssistantSettings,
  notifyTeaReconnect,
  onAssistantFrame,
  resetAssistantThreadFences,
  setTeaHouseEnabled,
  useAssistant,
} = assistantMod;
const { useTeaHouse } = teaHouseMod;

describe("Tea House Mobile: Flag, Zero Footprint, E2EE Store, UI & Hygiene", () => {
  test("1. teaHouseEnabled defaults OFF, keeps 3 default segments, adds 4th 茶会 segment when ON, and falls back to chat", () => {
    useTeaHouse.getState().reset();
    useSettings.getState().set({ server: "mock://demo", deviceId: "dev_mobile_flag" });
    resetAssistantThreadFences("server-switch");

    // Default OFF
    assert.equal(useAssistant.getState().teaHouseEnabled, false);

    // Default 3 segments strictly preserved
    assert.deepEqual(
      almaMod.ASSISTANT_SEGMENTS.map((s) => s.label),
      ["对话", "今日", "日历"],
    );
    assert.deepEqual(
      almaMod.getVisibleAssistantSegments(false).map((s) => s.key),
      ["chat", "today", "calendar"],
    );

    // 4th segment appended when ON
    assert.deepEqual(
      almaMod.getVisibleAssistantSegments(true).map((s) => ({ key: s.key, label: s.label })),
      [
        { key: "chat", label: "对话" },
        { key: "today", label: "今日" },
        { key: "calendar", label: "日历" },
        { key: "teahouse", label: "茶会" },
      ],
    );

    // Immediate fallback to "chat" when flipped OFF while viewing "teahouse"
    assert.equal(almaMod.resolveActiveAssistantSegment("teahouse", true), "teahouse");
    assert.equal(almaMod.resolveActiveAssistantSegment("teahouse", false), "chat");
    assert.equal(almaMod.resolveActiveAssistantSegment("today", false), "today");
  });

  test("2. Zero Footprint when OFF: no crypto, no SecureStore writes, no /v1/tea/* HTTP, and tea_* WS frames ignored", async () => {
    const origFetch = globalThis.fetch;
    const calledUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      useTeaHouse.getState().reset();
      useSettings.getState().set({ server: "https://relay.example.com", deviceId: "dev_off" });
      resetAssistantThreadFences("server-switch");
      assert.equal(useAssistant.getState().teaHouseEnabled, false);

      const writesBefore = secureStoreWriteCount;
      const initialized = await useTeaHouse.getState().ensureInitialized();
      assert.equal(initialized, false);
      assert.equal(useTeaHouse.getState().ready, false);
      assert.equal(useTeaHouse.getState().identity, null);
      assert.equal(secureStoreWriteCount, writesBefore);

      // Incoming tea_* WS frames MUST be ignored when OFF
      const teaFrame: ServerFrame = {
        type: "tea_event",
        event: { kind: "peer_updated", peerIdentityId: "id_peer", pinned: true },
      };
      assert.equal(onAssistantFrame(teaFrame), false);

      // Reconnect notification MUST NOT hit /v1/tea/* when OFF
      notifyTeaReconnect();

      // Queued deep link MUST be ignored when OFF
      useTeaHouse.getState().queueInviteLink("herdr://tea/invite/t_1234567890abcdef#k=secret999999");
      assert.equal(useTeaHouse.getState().queuedInviteLink, null);

      assert.equal(calledUrls.filter((u) => u.includes("/v1/tea")).length, 0);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("3. teaHouseEnabled hydrates from GET /v1/assistant, GET /v1/assistant/settings, WS assistant_settings, and persists via POST", async () => {
    const origFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    let remoteTeaEnabled = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, body: parsedBody });

      if (url.endsWith("/v1/assistant") && method === "GET") {
        const state: AssistantState = {
          items: [{ id: "u1", ts: 1000, role: "user", text: "你好" }],
          busy: false,
          ready: true,
          voice: false,
          reminders: [],
          settings: { confirm: "never", teaHouseEnabled: remoteTeaEnabled },
        };
        return new Response(JSON.stringify(state), { status: 200 });
      }
      if (url.endsWith("/v1/assistant/settings") && method === "GET") {
        return new Response(JSON.stringify({ confirm: "never", teaHouseEnabled: remoteTeaEnabled }), { status: 200 });
      }
      if (url.endsWith("/v1/assistant/settings") && method === "POST") {
        if (typeof parsedBody?.teaHouseEnabled === "boolean") {
          remoteTeaEnabled = parsedBody.teaHouseEnabled;
        }
        return new Response(JSON.stringify({ confirm: "never", teaHouseEnabled: remoteTeaEnabled }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      useTeaHouse.getState().reset();
      useSettings.getState().set({ server: "https://sync.example.com", deviceId: "dev_sync_1" });
      resetAssistantThreadFences("server-switch");

      // Hydrate from GET /v1/assistant (OFF)
      remoteTeaEnabled = false;
      await loadAssistant();
      assert.equal(useAssistant.getState().teaHouseEnabled, false);
      assert.equal(useAssistant.getState().items.length, 1);

      // Hydrate from GET /v1/assistant/settings (ON from another device)
      remoteTeaEnabled = true;
      await loadAssistantSettings();
      assert.equal(useAssistant.getState().teaHouseEnabled, true);

      // WS assistant_settings frame flips back to OFF WITHOUT clearing chat items
      const handled = onAssistantFrame({
        type: "assistant_settings",
        settings: { confirm: "never", teaHouseEnabled: false },
      });
      assert.equal(handled, true);
      assert.equal(useAssistant.getState().teaHouseEnabled, false);
      assert.equal(useAssistant.getState().items.length, 1);

      // POST /v1/assistant/settings via setTeaHouseEnabled(true)
      const res = await setTeaHouseEnabled(true);
      assert.equal(res, true);
      assert.equal(useAssistant.getState().teaHouseEnabled, true);
      assert.equal(remoteTeaEnabled, true);
      const postCall = calls.find((c) => c.url.endsWith("/v1/assistant/settings") && c.method === "POST");
      assert.deepEqual(postCall?.body, { teaHouseEnabled: true });

      // Turn back OFF cleanly
      await setTeaHouseEnabled(false);
      assert.equal(useAssistant.getState().teaHouseEnabled, false);

      // Legacy relay omitting teaHouseEnabled defaults strictly to false
      applyAssistantState({
        items: [],
        busy: false,
        ready: true,
        voice: false,
        reminders: [],
        settings: { confirm: "never" },
      });
      assert.equal(useAssistant.getState().teaHouseEnabled, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("4. Demo E2EE store: init, DM message round-trip + live reply, group creation, 15m invite & single-use 星野 · 团子 accept, teardown on OFF", async () => {
    useTeaHouse.getState().reset();
    useSettings.getState().set({ server: "mock://demo", deviceId: "dev_demo_mobile", deviceName: "测试手机" });
    resetAssistantThreadFences("server-switch");

    // Verify SecureStore key sanitization & masked client-only vault sync key display (ZERO serverUrl-derived vault keys!)
    assert.equal("deriveDefaultPairSecret" in teaHelpers, false);
    assert.ok(teaHelpers.maskTeaVaultSyncKey("A1B2C3D4E5F6G7H8I9J0K1L2M3N4").includes("••••••"));
    const safeKey = teaHelpers.toSafeSecureStoreKey("https://relay.example.com:8443/v1?x=1::herdr.tea.keys.v1.default");
    assert.match(safeKey, /^[A-Za-z0-9._-]+$/);

    // Enable experimental Tea House in mock mode
    await setTeaHouseEnabled(true);
    assert.equal(useAssistant.getState().teaHouseEnabled, true);

    const ok = await useTeaHouse.getState().ensureInitialized();
    assert.equal(ok, true);

    const snap = useTeaHouse.getState();
    assert.equal(snap.ready, true);
    assert.equal(snap.isDemo, true);
    assert.ok(snap.vaultSyncKey && snap.vaultSyncKey.length >= 40);
    assert.equal(/^herdr-tea-vault-default::/i.test(snap.vaultSyncKey), false);
    await assert.rejects(
      () => useTeaHouse.getState().setCustomPairSecret("herdr-tea-vault-default::https://relay.example.com"),
      /禁止使用/,
    );
    assert.ok(snap.identity?.fingerprint);
    assert.ok(snap.peers.length >= 3);
    assert.ok(snap.rooms.some((r) => r.kind === "dm"));
    assert.ok(snap.rooms.some((r) => r.kind === "group"));

    // Pinned strip strictly excludes self even if a bogus self peer exists
    const fakeWithSelf: TeaPeerView[] = [
      ...snap.peers,
      {
        peerIdentityId: snap.identity!.identityId,
        displayName: snap.identity!.displayName,
        signPublicKey: snap.identity!.signPublicKey,
        dhPublicKey: snap.identity!.dhPublicKey,
        fingerprint: snap.identity!.fingerprint,
        pinned: true,
        status: "self",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ];
    const pinnedOnly = teaHelpers.filterPinnedPeersExcludingSelf(fakeWithSelf, snap.identity!.identityId);
    assert.ok(pinnedOnly.length >= 1);
    assert.equal(
      pinnedOnly.some((p) => p.peerIdentityId === snap.identity!.identityId),
      false,
    );

    // 1v1 DM E2EE round-trip + live demo peer reply
    const dmRoom = snap.rooms.find((r) => r.kind === "dm")!;
    useTeaHouse.getState().setActiveRoom(dmRoom.id);
    const beforeCount = (useTeaHouse.getState().messagesByRoom[dmRoom.id] ?? []).length;
    const sent = await useTeaHouse.getState().sendMessage(dmRoom.id, "手机端端到端密文联通测试");
    assert.equal(sent.verified, true);
    assert.equal(sent.text, "手机端端到端密文联通测试");

    // Wait for real E2EE reply pushed by createDemoTeaTransport (350ms timer)
    let gotReply = false;
    for (let i = 0; i < 30; i += 1) {
      const msgs = useTeaHouse.getState().messagesByRoom[dmRoom.id] ?? [];
      if (msgs.length >= beforeCount + 2) {
        const reply = msgs[msgs.length - 1]!;
        assert.equal(reply.verified, true);
        assert.notEqual(reply.senderIdentityId, snap.identity!.identityId);
        assert.ok(reply.text.length > 0);
        gotReply = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(gotReply, true, "expected live E2EE reply from demo peer");

    // Create E2EE Group room, send encrypted group message, then leave
    const peerIds = snap.peers.slice(0, 2).map((p) => p.peerIdentityId);
    const createdGroup = await useTeaHouse.getState().createGroup("移动加密茶桌", peerIds);
    assert.equal(createdGroup.kind, "group");
    assert.equal(createdGroup.title, "移动加密茶桌");
    assert.equal(useTeaHouse.getState().activeRoomId, createdGroup.id);

    const groupMsg = await useTeaHouse.getState().sendMessage(createdGroup.id, "群发送者密钥测试");
    assert.equal(groupMsg.verified, true);
    assert.equal(groupMsg.text, "群发送者密钥测试");

    await useTeaHouse.getState().leaveRoom(createdGroup.id);
    assert.equal(
      useTeaHouse.getState().rooms.some((r) => r.id === createdGroup.id),
      false,
    );

    // Ephemeral 15-minute invite link creation (strictly `#k=` in fragment)
    const createdInvite = await useTeaHouse.getState().createInvite("dm");
    assert.equal(createdInvite.invite.ttlMs, TEA_INVITE_TTL_MS);
    assert.match(createdInvite.url, /^herdr:\/\/tea\/invite\/[A-Za-z0-9_-]+#k=[A-Za-z0-9_-]+$/);
    const parsedInvite = parseTeaInviteLink(createdInvite.url);
    assert.equal(parsedInvite?.token, createdInvite.invite.token);
    assert.equal(parsedInvite?.handshakeKey, createdInvite.handshakeKey);

    // Deep link normalization (`herdrpocket://` -> `herdr://`)
    const normalizedDeepLink = teaHelpers.normalizeMobileTeaInviteUrl(
      `herdrpocket://tea/invite/${createdInvite.invite.token}#k=${createdInvite.handshakeKey}`,
    );
    assert.equal(normalizedDeepLink, createdInvite.url);
    useTeaHouse.getState().queueInviteLink(normalizedDeepLink);
    assert.equal(useTeaHouse.getState().queuedInviteLink, createdInvite.url);

    // Preview & accept single-use incoming demo invite from 星野 · 团子
    const incomingPreview = await useTeaHouse.getState().previewDemoIncomingInvite();
    assert.equal(incomingPreview.preview.creator.displayName, "星野 · 团子");
    assert.ok(incomingPreview.pairwiseFingerprint.length >= 8);
    assert.ok(useTeaHouse.getState().pendingInvitePreview);

    const accepted = await useTeaHouse.getState().acceptPendingInvite();
    assert.equal(accepted.peer.displayName, "星野 · 团子");
    assert.equal(useTeaHouse.getState().pendingInvitePreview, null);
    assert.equal(useTeaHouse.getState().activeRoomId, accepted.room.id);

    // Single-use invite replay MUST fail
    await assert.rejects(
      () => useTeaHouse.getState().previewInvite(incomingPreview.rawLink),
      /作废|使用|无效|过期/,
    );

    // Flipping teaHouseEnabled OFF tears down Tea House state immediately
    await setTeaHouseEnabled(false);
    assert.equal(useAssistant.getState().teaHouseEnabled, false);
    assert.equal(useTeaHouse.getState().ready, false);
    assert.equal(useTeaHouse.getState().identity, null);
    assert.equal(useTeaHouse.getState().rooms.length, 0);
    assert.equal(useTeaHouse.getState().peers.length, 0);
    assert.equal(useTeaHouse.getState().totalUnread, 0);
  });

  test("5. WS reconnect (`online`) triggers deterministic syncAll catch-up ONLY when teaHouseEnabled === true", async () => {
    const origFetch = globalThis.fetch;
    let bootstrapCount = 0;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/tea/vault")) {
        return new Response(JSON.stringify({ vault: null, identity: null }), { status: 200 });
      }
      if (url.includes("/v1/tea/identity")) {
        return new Response(
          JSON.stringify({
            identity: {
              identityId: "id_mobile_reconn",
              accountId: "default",
              displayName: "测试手机",
              signPublicKey: "A".repeat(43),
              dhPublicKey: "B".repeat(43),
              fingerprint: "1111-2222-3333-4444",
              createdAt: 1000,
              updatedAt: 1000,
            },
            vault: {
              accountId: "default",
              identityId: "id_mobile_reconn",
              version: 1,
              salt: "s",
              iv: "i",
              ciphertext: "c",
              aad: "a",
              updatedAt: 1000,
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/tea/bootstrap")) {
        bootstrapCount += 1;
        return new Response(JSON.stringify({ identity: null, peers: [], rooms: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      useTeaHouse.getState().reset();
      useSettings.getState().set({ server: "https://reconn.example.com", deviceId: "dev_reconn" });
      resetAssistantThreadFences("server-switch");
      useLive.setState({ link: "offline" });
      useAssistant.setState({ teaHouseEnabled: true });

      const ok = await useTeaHouse.getState().ensureInitialized();
      assert.equal(ok, true);
      const afterInit = bootstrapCount;
      assert.ok(afterInit >= 1);

      // Reconnecting WS (`offline -> online`) triggers syncAll catch-up
      useLive.setState({ link: "online" });
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(bootstrapCount > afterInit, "expected link=online transition to trigger syncAll catch-up");

      const beforeNotify = bootstrapCount;
      notifyTeaReconnect();
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(bootstrapCount > beforeNotify, "expected notifyTeaReconnect to trigger syncAll catch-up");
    } finally {
      useAssistant.setState({ teaHouseEnabled: false });
      useTeaHouse.getState().reset();
      globalThis.fetch = origFetch;
    }
  });

  test("6. Mobile UI wiring, zero emojis, zero raw native controls, and brand-hygiene-watchdog cleanliness on apps/mobile/src", () => {
    const settingsSrc = stripComments(readMobileText("src/app/(tabs)/settings.tsx"));
    const indexSrc = stripComments(readMobileText("src/app/(tabs)/index.tsx"));
    const teaViewSrc = stripComments(readMobileText("src/components/MobileTeaHouseView.tsx"));
    const teaStoreSrc = readMobileText("src/lib/teaHouse.ts");
    const teaHelpersSrc = readMobileText("src/lib/teaHouseHelpers.ts");

    // Settings experimental toggle wiring
    assert.match(settingsSrc, /茶会（实验性）/);
    assert.match(settingsSrc, /setTeaHouseEnabled/);
    assert.match(settingsSrc, /多端同步的端到端加密好友私聊与茶桌群聊（默认关闭，开启后在助理顶部显示茶会栏目）/);

    // Index segment gating + deep link + fallback
    assert.match(indexSrc, /MobileTeaHouseView/);
    assert.match(indexSrc, /getVisibleAssistantSegments/);
    assert.match(indexSrc, /resolveActiveAssistantSegment/);
    assert.match(indexSrc, /parseTeaInviteLink/);
    assert.match(indexSrc, /Linking\.addEventListener/);

    // MobileTeaHouseView required features & Pocket primitives
    assert.match(teaViewSrc, /PocketSheet/);
    assert.match(teaViewSrc, /PocketDialog/);
    assert.match(teaViewSrc, /PocketButton/);
    assert.match(teaViewSrc, /PocketInput/);
    assert.match(teaViewSrc, /SendPill/);
    assert.match(teaViewSrc, /安全核验/);
    assert.match(teaViewSrc, /新建茶桌群聊/);
    assert.match(teaViewSrc, /确认添加茶友/);
    assert.match(teaViewSrc, /确认加入群聊/);
    assert.match(teaViewSrc, /星野 · 团子/);
    assert.match(teaViewSrc, /filterPinnedPeersExcludingSelf/);
    assert.equal(/<(?:select|option|dialog)\b/i.test(teaViewSrc), false);
    assert.equal(/window\.(?:confirm|alert|prompt)/.test(teaViewSrc), false);

    // Zero emojis across all Tea House mobile files
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    for (const [label, content] of [
      ["MobileTeaHouseView.tsx", teaViewSrc],
      ["teaHouse.ts", teaStoreSrc],
      ["teaHouseHelpers.ts", teaHelpersSrc],
      ["settings.tsx", settingsSrc],
      ["index.tsx", indexSrc],
    ] as const) {
      assert.equal(EMOJI_RE.test(content), false, `${label} must contain ZERO emojis`);
    }

    // Full brand-hygiene-watchdog scan across apps/mobile/src
    const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
    const mobileSrcDir = nodePath.join(repoRoot, "apps/mobile/src");
    const findings: Array<{ file: string; line: number; ruleId: string; match: string }> = [];
    const exts = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"]);

    const walk = (dir: string) => {
      for (const entry of nodeFs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = nodePath.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && exts.has(nodePath.extname(entry.name).toLowerCase())) {
          const rel = nodePath.relative(repoRoot, full).replace(/\\/g, "/");
          const src = nodeFs.readFileSync(full, "utf8");
          findings.push(...watchdogMod.scanBrandText(rel, src));
        }
      }
    };
    walk(mobileSrcDir);
    assert.deepEqual(findings, [], `Expected 0 brand-hygiene findings in apps/mobile/src, got: ${JSON.stringify(findings)}`);
  });
});
