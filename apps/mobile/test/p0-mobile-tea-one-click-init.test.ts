/**
 * Permanent P0 Regression Suite for Mobile Tea House One-Click Init & Populated Vault Confirmation (`v0.3.46` Track D):
 * - Captures `vaultMeta` (`hasSocialData`, `peerCount`, `roomCount`, `groupCount`, `messageCount`, `boundDeviceNames`)
 *   when `GET /v1/tea/vault` returns a locked cloud vault
 * - Empty-shell vault (`hasSocialData: false`): `formatTeaVaultSummary` marks `isEmptyShell: true`,
 *   and `useTeaHouse.getState().resetAndReinitialize()` atomically calls `POST /v1/tea/identity/reset` (`{ confirmReset: true }`),
 *   generates a fresh local client-only 256-bit sync key, registers a brand-new Ed25519+X25519 identity, uploads an
 *   encrypted vault, and immediately unlocks `createInvite("dm")`
 * - Populated vault (`hasSocialData: true`) & legacy relay (`vaultMeta: null`): fail-safe `isEmptyShell: false`,
 *   requiring explicit confirmation before calling `resetAndReinitialize()`, and supporting sync-key unlock via `setCustomPairSecret`
 * - MobileTeaHouseView UI parity, zero jargon, zero emojis, zero raw native controls
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { TeaDeviceVaultRecord, TeaPublicIdentity } from "@herdr-pocket/protocol";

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

const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const secureStoreMem = new Map<string, string>();
(globalThis as Record<string, unknown>).__teaP0InitSecureStore = secureStoreMem;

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
      const store = globalThis.__teaP0InitSecureStore;
      export async function getItemAsync(k) {
        if (k === "herdr-pocket.device-token") return "tok_mobile_p0_init";
        return store.get(k) ?? null;
      }
      export async function setItemAsync(k, v) { store.set(k, v); }
      export async function deleteItemAsync(k) { store.delete(k); }
    `,
  ],
  ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
  ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
  ["expo-constants", `export default { expoConfig: { version: "0.3.46" } };`],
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
      return { url: `virtual-p0-mobile:${encodeURIComponent(specifier)}`, shortCircuit: true };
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
          // continue
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("virtual-p0-mobile:")) {
      const key = decodeURIComponent(url.slice("virtual-p0-mobile:".length));
      return { format: "module", source: virtualModules.get(key) ?? "", shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const protoMod = await import("@herdr-pocket/protocol");
const {
  TEA_DEFAULT_ACCOUNT_ID,
  computeTeaFingerprint,
  deriveTeaIdentityId,
  formatTeaVaultSummary,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  sealTeaDeviceVault,
} = protoMod;
const { useSettings } = await import("../src/lib/store.ts");
const { onAssistantFrame, resetAssistantThreadFences, useAssistant } = await import("../src/lib/assistant.ts");
const { useTeaHouse } = await import("../src/lib/teaHouse.ts");

function readMobileFile(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

describe("P0 Track D Mobile: Vault Meta Awareness, Empty-Shell One-Click Init & Populated Vault Dual Choice", () => {
  test("1. Empty-shell locked vault -> one-click resetAndReinitialize -> client-side fresh keys + invite works", async () => {
    const origFetch = globalThis.fetch;
    const oldKeys = generateTeaIdentityKeys();
    const oldSyncKey = generateTeaVaultSyncKey();
    const sealedOld = await sealTeaDeviceVault(oldSyncKey, TEA_DEFAULT_ACCOUNT_ID, oldKeys, 1);

    let cloudVault: TeaDeviceVaultRecord | null = {
      accountId: TEA_DEFAULT_ACCOUNT_ID,
      ...sealedOld,
      updatedAt: Date.now(),
    };
    let cloudIdentity: TeaPublicIdentity | null = {
      identityId: oldKeys.identityId,
      accountId: TEA_DEFAULT_ACCOUNT_ID,
      displayName: "我的 Mac 2",
      signPublicKey: oldKeys.signPublicKey,
      dhPublicKey: oldKeys.dhPublicKey,
      fingerprint: oldKeys.fingerprint,
      createdAt: 1000,
      updatedAt: 1000,
    };
    let boundDevices = ["我的 Mac 2"];
    const resetBodies: Array<Record<string, unknown>> = [];
    const putVaultBodies: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

      if (url.includes("/v1/tea/vault") && method === "GET") {
        return new Response(
          JSON.stringify({
            vault: cloudVault,
            identity: cloudIdentity,
            hasSocialData: false,
            peerCount: 0,
            roomCount: 0,
            groupCount: 0,
            messageCount: 0,
            boundDeviceNames: boundDevices,
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/tea/identity/reset") && method === "POST") {
        resetBodies.push(body);
        if (body.confirmReset !== true) {
          return new Response(JSON.stringify({ error: { code: "confirm_reset_required", message: "need confirm" } }), { status: 400 });
        }
        cloudVault = null;
        cloudIdentity = null;
        boundDevices = [];
        return new Response(
          JSON.stringify({
            ok: true,
            accountId: TEA_DEFAULT_ACCOUNT_ID,
            cleared: { identities: 1, vaults: 1, bindings: 1, peers: 0, rooms: 0, roomMembers: 0, messages: 0, invites: 0, consults: 0 },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/tea/identity") && method === "POST") {
        const signPublicKey = String(body.signPublicKey);
        const dhPublicKey = String(body.dhPublicKey);
        cloudIdentity = {
          identityId: deriveTeaIdentityId(signPublicKey, dhPublicKey),
          accountId: TEA_DEFAULT_ACCOUNT_ID,
          displayName: "测试手机",
          signPublicKey,
          dhPublicKey,
          fingerprint: computeTeaFingerprint(signPublicKey, dhPublicKey),
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        boundDevices = ["测试手机"];
        return new Response(JSON.stringify({ identity: cloudIdentity, vault: cloudVault }), { status: 200 });
      }
      if (url.includes("/v1/tea/vault") && method === "PUT") {
        putVaultBodies.push(body);
        cloudVault = {
          accountId: TEA_DEFAULT_ACCOUNT_ID,
          identityId: String(body.identityId),
          version: Number(body.version ?? 1),
          salt: String(body.salt),
          iv: String(body.iv),
          ciphertext: String(body.ciphertext),
          aad: String(body.aad),
          kdf: "pbkdf2-sha256",
          kdfIterations: Number(body.kdfIterations ?? 100_000),
          updatedAt: Date.now(),
        };
        return new Response(JSON.stringify({ vault: cloudVault }), { status: 200 });
      }
      if (url.includes("/v1/tea/bootstrap") && method === "GET") {
        return new Response(JSON.stringify({ identity: cloudIdentity, peers: [], rooms: [] }), { status: 200 });
      }
      if (url.includes("/v1/tea/invites") && method === "POST") {
        return new Response(
          JSON.stringify({
            token: "t_mobile_fresh_invite_1234",
            kind: "dm",
            handshakeMac: String(body.handshakeMac),
            createdAt: Date.now(),
            expiresAt: Date.now() + 900_000,
            ttlMs: 900_000,
            creator: cloudIdentity,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      secureStoreMem.clear();
      useTeaHouse.getState().reset();
      resetAssistantThreadFences("server-switch");
      useSettings.getState().set({
        server: "https://relay-mobile-init.example.com",
        deviceId: "dev_mobile_p0_1",
        deviceName: "测试手机",
      });
      useAssistant.setState({ teaHouseEnabled: true });

      // 1. Initial boot hits locked empty-shell cloud vault
      const ok1 = await useTeaHouse.getState().ensureInitialized();
      assert.equal(ok1, false);
      const lockedState = useTeaHouse.getState();
      assert.equal(lockedState.vaultLocked, true);
      assert.deepEqual(lockedState.vaultMeta, {
        hasSocialData: false,
        peerCount: 0,
        roomCount: 0,
        groupCount: 0,
        messageCount: 0,
        boundDeviceNames: ["我的 Mac 2"],
      });
      const summary = formatTeaVaultSummary(lockedState.vaultMeta);
      assert.equal(summary.isEmptyShell, true);
      assert.ok(summary.summaryLine.includes("我的 Mac 2"));

      // 2. One-click resetAndReinitialize -> sends confirmReset:true, generates new local keys & encrypted vault!
      const ok2 = await useTeaHouse.getState().resetAndReinitialize();
      assert.equal(ok2, true);
      assert.equal(resetBodies.length, 1);
      assert.equal(resetBodies[0]?.confirmReset, true);
      assert.equal(putVaultBodies.length, 1);

      const readyState = useTeaHouse.getState();
      assert.equal(readyState.ready, true);
      assert.equal(readyState.vaultLocked, false);
      assert.ok(readyState.identity);
      assert.notEqual(readyState.identity.identityId, oldKeys.identityId);
      assert.ok(readyState.vaultSyncKey && readyState.vaultSyncKey.length >= 40);
      // Sync key MUST NEVER be uploaded in PUT /v1/tea/vault
      assert.equal(JSON.stringify(putVaultBodies[0]).includes(readyState.vaultSyncKey), false);

      // 3. Immediately create invite link -> succeeds cleanly!
      const inv = await useTeaHouse.getState().createInvite("dm");
      assert.ok(inv.url.includes("#k="));
      assert.ok(inv.url.includes("t_mobile_fresh_invite_1234"));
    } finally {
      useAssistant.setState({ teaHouseEnabled: false });
      useTeaHouse.getState().reset();
      globalThis.fetch = origFetch;
    }
  });

  test("2. Populated vault & legacy relay metadata fail-safe + sync-key unlock path", async () => {
    // Populated vault summary
    const richSummary = formatTeaVaultSummary({
      hasSocialData: true,
      peerCount: 2,
      roomCount: 3,
      groupCount: 1,
      messageCount: 9,
      boundDeviceNames: ["我的 Mac 2"],
    });
    assert.equal(richSummary.isEmptyShell, false);
    assert.ok(richSummary.summaryLine.includes("我的 Mac 2"));
    assert.ok(richSummary.summaryLine.includes("2 位好友"));
    assert.ok(richSummary.summaryLine.includes("1 个群聊"));
    assert.ok(richSummary.summaryLine.includes("9 条聊天记录"));

    // Legacy relay omitting metadata (vaultMeta = null) MUST fail safe to isEmptyShell = false
    const legacySummary = formatTeaVaultSummary(null);
    assert.equal(legacySummary.isEmptyShell, false);

    // Sync-key unlock on populated vault preserves original identity without calling reset
    const origFetch = globalThis.fetch;
    const oldKeys = generateTeaIdentityKeys();
    const realSyncKey = generateTeaVaultSyncKey();
    const sealed = await sealTeaDeviceVault(realSyncKey, TEA_DEFAULT_ACCOUNT_ID, oldKeys, 1);
    let resetCalls = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/v1/tea/identity/reset")) {
        resetCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.includes("/v1/tea/vault") && method === "GET") {
        return new Response(
          JSON.stringify({
            vault: { accountId: TEA_DEFAULT_ACCOUNT_ID, ...sealed, updatedAt: 1000 },
            identity: {
              identityId: oldKeys.identityId,
              accountId: TEA_DEFAULT_ACCOUNT_ID,
              displayName: "原设备名片",
              signPublicKey: oldKeys.signPublicKey,
              dhPublicKey: oldKeys.dhPublicKey,
              fingerprint: oldKeys.fingerprint,
              createdAt: 1000,
              updatedAt: 1000,
            },
            hasSocialData: true,
            peerCount: 2,
            roomCount: 3,
            groupCount: 1,
            messageCount: 9,
            boundDeviceNames: ["我的 Mac 2"],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/tea/identity") && method === "POST") {
        return new Response(
          JSON.stringify({
            identity: {
              identityId: oldKeys.identityId,
              accountId: TEA_DEFAULT_ACCOUNT_ID,
              displayName: "原设备名片",
              signPublicKey: oldKeys.signPublicKey,
              dhPublicKey: oldKeys.dhPublicKey,
              fingerprint: oldKeys.fingerprint,
              createdAt: 1000,
              updatedAt: 1000,
            },
            vault: { accountId: TEA_DEFAULT_ACCOUNT_ID, ...sealed, updatedAt: 1000 },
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
      secureStoreMem.clear();
      useTeaHouse.getState().reset();
      resetAssistantThreadFences("server-switch");
      useSettings.getState().set({
        server: "https://relay-mobile-rich.example.com",
        deviceId: "dev_mobile_p0_2",
      });
      useAssistant.setState({ teaHouseEnabled: true });

      assert.equal(await useTeaHouse.getState().ensureInitialized(), false);
      assert.equal(useTeaHouse.getState().vaultLocked, true);
      assert.equal(useTeaHouse.getState().vaultMeta?.hasSocialData, true);

      // Unlocking via sync key restores the exact identity with zero reset calls
      const unlocked = await useTeaHouse.getState().setCustomPairSecret(realSyncKey);
      assert.equal(unlocked, true);
      assert.equal(useTeaHouse.getState().vaultLocked, false);
      assert.equal(useTeaHouse.getState().identity?.identityId, oldKeys.identityId);
      assert.equal(resetCalls, 0);
    } finally {
      useAssistant.setState({ teaHouseEnabled: false });
      useTeaHouse.getState().reset();
      globalThis.fetch = origFetch;
    }
  });

  test("3. MobileTeaHouseView exposes calm automatic sync waiting state + secondary safety settings with zero one-click init & zero emojis", () => {
    const viewSrc = readMobileFile("src/components/MobileTeaHouseView.tsx");
    for (const marker of [
      "tea-mobile-vault-guide",
      "tea-mobile-sync-waiting-card",
      "tea-mobile-vault-meta-summary",
      "tea-mobile-open-sync-settings-btn",
      "正在自动同步加密钥匙…",
      "同步与安全设置",
      "清空旧记录并重置身份",
      "确认清空旧记录并重置身份？",
      "确认清空并重置身份",
      "复制同步密钥",
      "resetAndReinitialize",
    ]) {
      assert.ok(viewSrc.includes(marker), `MobileTeaHouseView.tsx missing required zero-init marker: ${marker}`);
    }
    assert.equal(viewSrc.includes("一键初始化伙伴"), false, "Removed 一键初始化伙伴 CTA must not exist");
    assert.equal(/\p{Extended_Pictographic}/u.test(viewSrc), false, "MobileTeaHouseView.tsx must have zero emojis");
    assert.equal(/window\.(?:confirm|alert|prompt)|<select\b/.test(viewSrc), false, "No raw native controls");
  });

  test("4. [P0-1] Locked & Cold Mobile receiving WS identity_reset NEVER races ensureInitialized() or hijacks Desktop one-click init", async () => {
    const origFetch = globalThis.fetch;
    const oldKeys = generateTeaIdentityKeys();
    const oldSyncKey = generateTeaVaultSyncKey();
    const sealedOld = await sealTeaDeviceVault(oldSyncKey, TEA_DEFAULT_ACCOUNT_ID, oldKeys, 1);

    let phase: "locked-old" | "mid-reset-empty" | "desktop-reinitialized" = "locked-old";
    const mobileFetchLog: Array<{ method: string; url: string }> = [];
    const desktopKeys = generateTeaIdentityKeys();
    const desktopSyncKey = generateTeaVaultSyncKey();
    const sealedDesktop = await sealTeaDeviceVault(desktopSyncKey, TEA_DEFAULT_ACCOUNT_ID, desktopKeys, 1);

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      mobileFetchLog.push({ method, url });
      if (url.includes("/v1/tea/vault") && method === "GET") {
        if (phase === "locked-old") {
          return new Response(
            JSON.stringify({
              vault: { accountId: TEA_DEFAULT_ACCOUNT_ID, ...sealedOld, updatedAt: 1000 },
              identity: {
                identityId: oldKeys.identityId,
                accountId: TEA_DEFAULT_ACCOUNT_ID,
                displayName: "旧 Mac",
                signPublicKey: oldKeys.signPublicKey,
                dhPublicKey: oldKeys.dhPublicKey,
                fingerprint: oldKeys.fingerprint,
                createdAt: 1000,
                updatedAt: 1000,
              },
              hasSocialData: false,
              peerCount: 0,
              roomCount: 0,
              groupCount: 0,
              messageCount: 0,
              boundDeviceNames: ["旧 Mac"],
            }),
            { status: 200 },
          );
        }
        if (phase === "mid-reset-empty") {
          return new Response(
            JSON.stringify({
              vault: null,
              identity: null,
              hasSocialData: false,
              peerCount: 0,
              roomCount: 0,
              groupCount: 0,
              messageCount: 0,
              boundDeviceNames: [],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            vault: { accountId: TEA_DEFAULT_ACCOUNT_ID, ...sealedDesktop, updatedAt: 2000 },
            identity: {
              identityId: desktopKeys.identityId,
              accountId: TEA_DEFAULT_ACCOUNT_ID,
              displayName: "桌面新 Mac",
              signPublicKey: desktopKeys.signPublicKey,
              dhPublicKey: desktopKeys.dhPublicKey,
              fingerprint: desktopKeys.fingerprint,
              createdAt: 2000,
              updatedAt: 2000,
            },
            hasSocialData: false,
            peerCount: 0,
            roomCount: 0,
            groupCount: 0,
            messageCount: 0,
            boundDeviceNames: ["桌面新 Mac"],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      // --- Case A: Locked mobile (activeEngine exists, vaultLocked=true, ready=false) ---
      secureStoreMem.clear();
      useTeaHouse.getState().reset();
      resetAssistantThreadFences("server-switch");
      useSettings.getState().set({
        server: "https://relay-p0-race.example.com",
        deviceId: "dev_mobile_locked",
      });
      useAssistant.setState({ teaHouseEnabled: true });

      assert.equal(await useTeaHouse.getState().ensureInitialized(), false);
      assert.equal(useTeaHouse.getState().vaultLocked, true);

      // Desktop starts reset -> Relay deletes vault (mid-reset-empty) and broadcasts identity_reset
      phase = "mid-reset-empty";
      const fetchCountBeforeReset = mobileFetchLog.length;
      onAssistantFrame({
        type: "tea_event",
        event: {
          kind: "identity_reset",
          accountId: TEA_DEFAULT_ACCOUNT_ID,
          byDeviceId: "dev_desktop_initiator",
          resetAt: Date.now(),
        },
      });
      await new Promise((r) => setTimeout(r, 40));

      // Mobile MUST NOT make ANY /v1/tea/* HTTP requests on identity_reset (zero race / zero vault hijack!)
      assert.equal(
        mobileFetchLog.length,
        fetchCountBeforeReset,
        `Locked mobile must make 0 HTTP calls on identity_reset, saw: ${JSON.stringify(mobileFetchLog.slice(fetchCountBeforeReset))}`,
      );
      assert.equal(useTeaHouse.getState().vaultLocked, true);

      // Desktop finishes uploading new vault -> Relay broadcasts vault_updated -> Mobile refreshes cleanly
      phase = "desktop-reinitialized";
      onAssistantFrame({
        type: "tea_event",
        event: {
          kind: "vault_updated",
          accountId: TEA_DEFAULT_ACCOUNT_ID,
          identityId: desktopKeys.identityId,
          version: 1,
          byDeviceId: "dev_desktop_initiator",
        },
      });
      for (let i = 0; i < 40; i += 1) {
        if (useTeaHouse.getState().vaultMeta?.boundDeviceNames.includes("桌面新 Mac")) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(useTeaHouse.getState().vaultMeta?.boundDeviceNames, ["桌面新 Mac"]);
      assert.equal(
        mobileFetchLog.some((e) => e.url.includes("/v1/tea/identity") || (e.url.includes("/v1/tea/vault") && e.method === "PUT")),
        false,
        "Locked mobile must NEVER upload a competing identity or vault",
      );

      // --- Case B: Cold mobile (no activeEngine yet) receiving identity_reset ---
      mobileFetchLog.length = 0;
      useTeaHouse.getState().reset();
      useSettings.getState().set({
        server: "https://relay-p0-race.example.com",
        deviceId: "dev_mobile_cold",
      });
      phase = "mid-reset-empty";
      onAssistantFrame({
        type: "tea_event",
        event: {
          kind: "identity_reset",
          accountId: TEA_DEFAULT_ACCOUNT_ID,
          byDeviceId: "dev_desktop_initiator",
          resetAt: Date.now(),
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        mobileFetchLog.length,
        0,
        `Cold mobile must make 0 HTTP calls on identity_reset, saw: ${JSON.stringify(mobileFetchLog)}`,
      );
      assert.equal(useTeaHouse.getState().vaultLocked, true);
      assert.equal(useTeaHouse.getState().ready, false);
    } finally {
      useAssistant.setState({ teaHouseEnabled: false });
      useTeaHouse.getState().reset();
      globalThis.fetch = origFetch;
    }
  });

  test("5. [P1-1] Failed POST /v1/tea/identity/reset (404/500/network) preserves existing local vaultSyncKey in store & SecureStore", async () => {
    const origFetch = globalThis.fetch;
    const oldKeys = generateTeaIdentityKeys();
    const sealed = await sealTeaDeviceVault(generateTeaVaultSyncKey(), TEA_DEFAULT_ACCOUNT_ID, oldKeys, 1);

    let failMode: "404" | "500" | "network" = "404";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      if (url.includes("/v1/tea/vault") && method === "GET") {
        return new Response(
          JSON.stringify({
            vault: { accountId: TEA_DEFAULT_ACCOUNT_ID, ...sealed, updatedAt: 1000 },
            identity: {
              identityId: oldKeys.identityId,
              accountId: TEA_DEFAULT_ACCOUNT_ID,
              displayName: "原设备",
              signPublicKey: oldKeys.signPublicKey,
              dhPublicKey: oldKeys.dhPublicKey,
              fingerprint: oldKeys.fingerprint,
              createdAt: 1000,
              updatedAt: 1000,
            },
            hasSocialData: false,
            peerCount: 0,
            roomCount: 0,
            groupCount: 0,
            messageCount: 0,
            boundDeviceNames: ["原设备"],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/v1/tea/identity/reset") && method === "POST") {
        if (failMode === "network") throw new Error("network unreachable");
        const status = failMode === "404" ? 404 : 500;
        return new Response(JSON.stringify({ error: { code: "reset_failed", message: "reset failed" } }), { status });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch;

    try {
      secureStoreMem.clear();
      useTeaHouse.getState().reset();
      resetAssistantThreadFences("server-switch");
      useSettings.getState().set({
        server: "https://relay-fail-preserve.example.com",
        deviceId: "dev_mobile_preserve",
      });
      useAssistant.setState({ teaHouseEnabled: true });

      assert.equal(await useTeaHouse.getState().ensureInitialized(), false);
      const originalSyncKey = useTeaHouse.getState().vaultSyncKey;
      assert.ok(originalSyncKey && originalSyncKey.length >= 40);
      const secureSnapshotBefore = new Map(secureStoreMem);

      for (const mode of ["404", "500", "network"] as const) {
        failMode = mode;
        const ok = await useTeaHouse.getState().resetAndReinitialize();
        assert.equal(ok, false, `resetAndReinitialize must fail on ${mode}`);
        assert.equal(
          useTeaHouse.getState().vaultSyncKey,
          originalSyncKey,
          `Store vaultSyncKey must be preserved verbatim on ${mode}`,
        );
        assert.deepEqual(
          [...secureStoreMem.entries()],
          [...secureSnapshotBefore.entries()],
          `SecureStore must NOT be overwritten when reset fails (${mode})`,
        );
      }
    } finally {
      useAssistant.setState({ teaHouseEnabled: false });
      useTeaHouse.getState().reset();
      globalThis.fetch = origFetch;
    }
  });
});
