/**
 * Wave 7 Track 2 regression & parity suite for Mobile Tea House:
 * - Real user profile decoupled from AI assistant name/avatar (before & after init)
 * - `updateMobileTeaProfile(patch)` via demo transport and mocked real relay (`PATCH /v1/tea/identity`)
 * - Pure helpers: `TEA_PROFILE_AVATAR_OPTIONS`, `buildTeaProfilePatch`, `resolveTeaPeerStatusLine`,
 *   `resolveTeaGroupKeyEpoch`, `splitTeaRoomsByKind`
 * - Four TYPE cards (`我的账号`, `茶友私聊`, `茶桌群聊`, `临时邀请与添加好友`) labels & testIDs
 * - Zero emojis, zero hardcoded countdown magic numbers, zero timers while OFF
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { TeaPublicIdentity, TeaRoomSummary } from "@herdr-pocket/protocol";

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
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const modSpec = "node:module";
const urlSpec = "node:url";
const nodeFs = (await import(fsSpec)) as NodeFsApi;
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
(globalThis as Record<string, unknown>).__teaProfileTestSecureStore = secureStoreMem;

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
      const store = globalThis.__teaProfileTestSecureStore;
      export async function getItemAsync(k) {
        if (k === "herdr-pocket.device-token") return "tok_tea_profile_mobile";
        return store.get(k) ?? null;
      }
      export async function setItemAsync(k, v) { store.set(k, v); }
      export async function deleteItemAsync(k) { store.delete(k); }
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
      return { url: `virtual-tea-profile:${encodeURIComponent(specifier)}`, shortCircuit: true };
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
    if (url.startsWith("virtual-tea-profile:")) {
      const key = decodeURIComponent(url.slice("virtual-tea-profile:".length));
      return { format: "module", source: virtualModules.get(key) ?? "", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const protoMod = await import("@herdr-pocket/protocol");
const {
  TEA_FALLBACK_DISPLAY_NAME,
  TEA_INVITE_TTL_MS,
  TEA_MAX_STATUS_LEN,
  TEA_PROFILE_AVATAR_IDS,
  TEA_STATUS_PRESETS,
} = protoMod;
const storeMod = await import("../src/lib/store.ts");
const assistantMod = await import("../src/lib/assistant.ts");
const companionMod = await import("../src/lib/mobileCompanion.ts");
const teaHelpers = await import("../src/lib/teaHouseHelpers.ts");
const teaHouseMod = await import("../src/lib/teaHouse.ts");

const { useSettings } = storeMod;
const { resetAssistantThreadFences, setTeaHouseEnabled, useAssistant } = assistantMod;
const { MOBILE_COMPANION_CHARACTERS } = companionMod;
const { updateMobileTeaProfile, useTeaHouse } = teaHouseMod;

describe("Tea House Mobile Wave 7 Track 2: Real User Profile & TYPE Cards", () => {
  test("1. Assistant name & avatar are strictly decoupled from Tea House identity (demo & real relay)", async () => {
    useTeaHouse.getState().reset();
    resetAssistantThreadFences("server-switch");
    useSettings.getState().set({
      server: "mock://demo",
      deviceId: "dev_profile_decouple",
      deviceName: "测试手机",
      assistantCustomName: "定制助理小羊",
      companionId: "kuro-cat",
    });

    await setTeaHouseEnabled(true);
    const ok = await useTeaHouse.getState().ensureInitialized();
    assert.equal(ok, true);

    const initialIdentity = useTeaHouse.getState().identity;
    assert.ok(initialIdentity, "expected Tea House identity to initialize");
    assert.equal(initialIdentity.displayName, TEA_FALLBACK_DISPLAY_NAME);
    assert.notEqual(initialIdentity.displayName, "定制助理小羊");
    assert.notEqual(initialIdentity.displayName, "小羊");
    assert.notEqual(initialIdentity.avatarId, "kuro-cat");

    // Mutating assistant name/avatar after init MUST NOT touch Tea House identity
    useSettings.getState().set({
      assistantCustomName: "改名后的助理",
      companionId: "panda-ops",
    });
    assert.equal(useTeaHouse.getState().identity?.displayName, TEA_FALLBACK_DISPLAY_NAME);
    assert.notEqual(useTeaHouse.getState().identity?.avatarId, "panda-ops");

    // Verify real relay POST /v1/tea/identity omits assistant displayName and avatarId
    const origFetch = globalThis.fetch;
    const postedIdentityBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/v1/tea/vault") && method === "GET") {
        return new Response(JSON.stringify({ vault: null, identity: null }), { status: 200 });
      }
      if (url.includes("/v1/tea/vault") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ vault: { ...body, updatedAt: Date.now() } }), { status: 200 });
      }
      if (url.includes("/v1/tea/identity") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        postedIdentityBodies.push(body);
        return new Response(
          JSON.stringify({
            identity: {
              identityId: "id_real_relay_user",
              accountId: "default",
              displayName: "真实茶友名称",
              statusText: "在线 · 专注开发中",
              avatarId: "fox-architect",
              signPublicKey: String(body.signPublicKey),
              dhPublicKey: String(body.dhPublicKey),
              fingerprint: "AAAA-BBBB-CCCC-DDDD",
              createdAt: 1000,
              updatedAt: 1000,
            },
            vault: null,
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/tea/bootstrap")) {
        return new Response(JSON.stringify({ identity: null, peers: [], rooms: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      useTeaHouse.getState().reset();
      useSettings.getState().set({
        server: "https://relay-profile.example.com",
        deviceId: "dev_real_profile",
        assistantCustomName: "绝不注入的助理名",
        companionId: "shiba-dev",
      });
      useAssistant.setState({ teaHouseEnabled: true });

      const realOk = await useTeaHouse.getState().ensureInitialized();
      assert.equal(realOk, true);
      assert.equal(postedIdentityBodies.length, 1);
      assert.equal("displayName" in postedIdentityBodies[0]!, false);
      assert.equal("avatarId" in postedIdentityBodies[0]!, false);
      assert.equal(useTeaHouse.getState().identity?.displayName, "真实茶友名称");
      assert.equal(useTeaHouse.getState().identity?.statusText, "在线 · 专注开发中");
      assert.equal(useTeaHouse.getState().identity?.avatarId, "fox-architect");
    } finally {
      useAssistant.setState({ teaHouseEnabled: false });
      useTeaHouse.getState().reset();
      globalThis.fetch = origFetch;
    }

    // Static source check: teaHouse.ts never references assistant identity helpers or syncProfile
    const storeSrc = stripComments(readMobileText("src/lib/teaHouse.ts"));
    assert.equal(/resolveCurrentDisplayName|resolveAssistantDisplayName|assistantCustomName|companionId|syncProfile/.test(storeSrc), false);
  });

  test("2. updateMobileTeaProfile updates displayName, statusText, avatarId via demo transport & enforces OFF guard", async () => {
    useTeaHouse.getState().reset();
    resetAssistantThreadFences("server-switch");
    useSettings.getState().set({
      server: "mock://demo",
      deviceId: "dev_profile_edit",
    });

    // Strict Zero Footprint when teaHouseEnabled is OFF
    assert.equal(useAssistant.getState().teaHouseEnabled, false);
    await assert.rejects(
      () => updateMobileTeaProfile({ displayName: "不应成功" }),
      /茶会功能未开启/,
    );
    assert.equal(useTeaHouse.getState().ready, false);

    // Enable in demo mode
    await setTeaHouseEnabled(true);
    const ok = await useTeaHouse.getState().ensureInitialized();
    assert.equal(ok, true);

    const chosenStatus = TEA_STATUS_PRESETS[0];
    const chosenAvatar = TEA_PROFILE_AVATAR_IDS[3];
    const updated = await updateMobileTeaProfile({
      displayName: "林远 · 移动端",
      statusText: chosenStatus,
      avatarId: chosenAvatar,
    });

    assert.equal(updated.displayName, "林远 · 移动端");
    assert.equal(updated.statusText, chosenStatus);
    assert.equal(updated.avatarId, chosenAvatar);
    assert.equal(useTeaHouse.getState().identity?.displayName, "林远 · 移动端");
    assert.equal(useTeaHouse.getState().identity?.statusText, chosenStatus);
    assert.equal(useTeaHouse.getState().identity?.avatarId, chosenAvatar);

    // Clearing statusText removes the status line while keeping displayName + avatarId
    const cleared = await useTeaHouse.getState().updateMobileTeaProfile({ statusText: "" });
    assert.equal(cleared.statusText, undefined);
    assert.equal(cleared.displayName, "林远 · 移动端");
    assert.equal(cleared.avatarId, chosenAvatar);

    // Long statusText is clamped to TEA_MAX_STATUS_LEN
    const overlong = "状".repeat(TEA_MAX_STATUS_LEN + 25);
    const clamped = await updateMobileTeaProfile({ statusText: overlong });
    assert.equal(clamped.statusText?.length, TEA_MAX_STATUS_LEN);

    // Invalid patches (blank name / non-allowlisted avatar) are rejected cleanly
    await assert.rejects(() => updateMobileTeaProfile({ displayName: "   " }), /有效/);
    await assert.rejects(() => updateMobileTeaProfile({ avatarId: "untrusted-custom-url" }), /有效/);

    await setTeaHouseEnabled(false);
    useTeaHouse.getState().reset();
  });

  test("3. Pure mobile Tea House helpers: avatar allowlist mapping, profile patch diff, peer statusText & group keyEpoch", () => {
    // Avatar allowlist maps 1-to-1 to MOBILE_COMPANION_CHARACTERS
    assert.deepEqual(
      teaHelpers.TEA_PROFILE_AVATAR_OPTIONS.map((o) => o.id),
      [...TEA_PROFILE_AVATAR_IDS],
    );
    const companionIds = new Set(MOBILE_COMPANION_CHARACTERS.map((c) => c.id));
    for (const opt of teaHelpers.TEA_PROFILE_AVATAR_OPTIONS) {
      assert.equal(companionIds.has(opt.id), true, `expected ${opt.id} in MOBILE_COMPANION_CHARACTERS`);
      assert.ok(opt.previewAsset.endsWith(".webp"));
    }
    assert.equal(teaHelpers.resolveTeaProfileAvatarId("xiaoyang-pocket"), null);
    assert.equal(teaHelpers.resolveTeaProfileAvatarId("fox-architect"), "fox-architect");

    // buildTeaProfilePatch minimal diffing
    const baseIdentity: Pick<TeaPublicIdentity, "displayName" | "statusText" | "avatarId"> = {
      displayName: "茶友甲",
      statusText: "在线 · 专注开发中",
      avatarId: "xiaoyang-color",
    };
    assert.equal(
      teaHelpers.buildTeaProfilePatch(baseIdentity, {
        displayName: "茶友甲",
        statusText: "在线 · 专注开发中",
        avatarId: "xiaoyang-color",
      }),
      null,
    );
    assert.deepEqual(
      teaHelpers.buildTeaProfilePatch(baseIdentity, {
        displayName: "茶友甲",
        statusText: "",
        avatarId: "xiaoyang-color",
      }),
      { statusText: "" },
    );
    assert.deepEqual(
      teaHelpers.buildTeaProfilePatch(baseIdentity, {
        displayName: "茶友乙",
        statusText: "空闲可聊",
        avatarId: "shiba-dev",
      }),
      { displayName: "茶友乙", statusText: "空闲可聊", avatarId: "shiba-dev" },
    );

    // Peer statusText preference
    assert.equal(
      teaHelpers.resolveTeaPeerStatusLine({ statusText: "空闲可聊", status: "在线" }),
      "空闲可聊",
    );
    assert.equal(
      teaHelpers.resolveTeaPeerStatusLine({ statusText: "   ", status: "在线" }),
      "在线",
    );

    // Group keyEpoch resolution & room kind split
    const sampleRooms: TeaRoomSummary[] = [
      {
        id: "dm_a__b",
        kind: "dm",
        title: "茶友B",
        createdBy: "id_a",
        lastSeq: 1,
        createdAt: 100,
        updatedAt: 200,
        members: [],
      },
      {
        id: "grp_1",
        kind: "group",
        title: "研发茶桌",
        createdBy: "id_a",
        lastSeq: 3,
        createdAt: 100,
        updatedAt: 300,
        members: [
          {
            identityId: "id_a",
            displayName: "甲",
            signPublicKey: "s1",
            dhPublicKey: "d1",
            fingerprint: "f1",
            role: "owner",
            joinedAt: 100,
            leftAt: null,
            keyEpoch: 2,
          },
          {
            identityId: "id_b",
            displayName: "乙",
            signPublicKey: "s2",
            dhPublicKey: "d2",
            fingerprint: "f2",
            role: "member",
            joinedAt: 100,
            leftAt: null,
            keyEpoch: 5,
          },
        ],
      },
    ];
    assert.equal(teaHelpers.resolveTeaGroupKeyEpoch(sampleRooms[1]!), 5);
    const { dmRooms, groupRooms } = teaHelpers.splitTeaRoomsByKind(sampleRooms);
    assert.deepEqual(dmRooms.map((r) => r.id), ["dm_a__b"]);
    assert.deepEqual(groupRooms.map((r) => r.id), ["grp_1"]);

    // Protocol-derived invite TTL constants
    assert.equal(teaHelpers.TEA_INVITE_TTL_MINUTES, 15);
    assert.equal(teaHelpers.formatInviteCountdownMmSs(TEA_INVITE_TTL_MS), "15:00");
  });

  test("4. MobileTeaHouseView TYPE cards, testIDs, protocol constants, timer hygiene, and ZERO emojis", () => {
    const viewSrc = stripComments(readMobileText("src/components/MobileTeaHouseView.tsx"));
    const storeSrc = readMobileText("src/lib/teaHouse.ts");
    const helpersSrc = readMobileText("src/lib/teaHouseHelpers.ts");
    const thisTestSrc = readMobileText("test/tea-house-mobile-profile.test.ts");

    // Four TYPE card testIDs (defined in helpers & wired in view) and Chinese card titles
    assert.equal(teaHelpers.TEA_CARD_TEST_IDS.account, "tea-card-account");
    assert.equal(teaHelpers.TEA_CARD_TEST_IDS.dm, "tea-card-dm");
    assert.equal(teaHelpers.TEA_CARD_TEST_IDS.group, "tea-card-group");
    assert.equal(teaHelpers.TEA_CARD_TEST_IDS.invite, "tea-card-invite");

    for (const requiredToken of [
      "TEA_CARD_TEST_IDS.account",
      "TEA_CARD_TEST_IDS.dm",
      "TEA_CARD_TEST_IDS.group",
      "TEA_CARD_TEST_IDS.invite",
      "我的账号",
      "茶友私聊",
      "茶桌群聊",
      "临时邀请与添加好友",
      "我的显示名称",
      "我的个人状态/签名",
      "Ed25519+X25519",
      "多端同步密钥",
      "+ 新建茶桌群",
      "tea-account-avatar-picker",
      "tea-account-display-name-input",
      "tea-account-status-input",
      "tea-account-save-btn",
      "tea-account-fingerprint",
      "tea-account-vault-panel",
      "tea-dm-empty",
      "tea-group-create-btn",
      "tea-group-epoch-",
      "tea-invite-countdown",
      "tea-invite-generate-btn",
      "tea-invite-copy-btn",
      "tea-invite-paste-input",
      "tea-invite-verify-btn",
      "TEA_STATUS_PRESETS",
      "TEA_MAX_STATUS_LEN",
      "TEA_MAX_TITLE_LEN",
      "TEA_PROFILE_AVATAR_OPTIONS",
      "updateMobileTeaProfile",
      "resolveTeaPeerStatusLine",
      "resolveTeaGroupKeyEpoch",
      "TEA_INVITE_COUNTDOWN_TICK_MS",
    ]) {
      assert.ok(viewSrc.includes(requiredToken), `MobileTeaHouseView.tsx must include ${requiredToken}`);
    }

    // Countdown interval must be gated on teaHouseEnabled + visible activeInvite and never hardcode 1000ms
    assert.match(viewSrc, /teaHouseEnabled\s*&&\s*activeInvite/);
    assert.equal(/setInterval\([^)]*,\s*1_?000\s*\)/.test(viewSrc), false);

    // Zero raw native controls
    assert.equal(/<(?:select|option|dialog)\b/i.test(viewSrc), false);
    assert.equal(/window\.(?:confirm|alert|prompt)/.test(viewSrc), false);

    // Zero emojis across all owned Tea House files and this test file
    const EMOJI_RE = /\p{Extended_Pictographic}/u;
    for (const [label, content] of [
      ["MobileTeaHouseView.tsx", viewSrc],
      ["teaHouse.ts", storeSrc],
      ["teaHouseHelpers.ts", helpersSrc],
      ["tea-house-mobile-profile.test.ts", thisTestSrc],
    ] as const) {
      assert.equal(EMOJI_RE.test(content), false, `${label} must contain ZERO emojis`);
    }
  });
});
