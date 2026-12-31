/**
 * Permanent regression suite (`v0.3.46-beta.32`) for:
 * 1. Bug 1 Desktop UI: `CollabBotModelControls` & `AssistantUnifiedModelPopover` show the exact
 *    bucket quota for the currently selected model (e.g. Antigravity `Gemini Helium` -> `余 81%`,
 *    NEVER falsely flashing red `余 0%` from an unrelated `Claude/GPT` bucket), keep the harness
 *    overview pill at `余 81%`, and mark exhausted Claude/GPT rows individually with `余 0%`.
 * 2. Bug 2 Desktop Partner Invite flow:
 *    - Concurrent duplicate `acceptPendingTeaInvite()` clicks coalesce into a single `/accept` call.
 *    - Deep-link invite arriving while `vaultLocked === true` is preserved in `pendingIncomingInviteUrl`
 *      instead of dropped, and automatically replays into `confirmInvite` upon unlock.
 *    - Desktop Tea House engine omits hardcoded `?accountId=default` so non-default bound accounts
 *      never hit HTTP 403 `vault_account_mismatch`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";
import ts from "typescript";
import {
  botModelToChat,
  buildTeaUniversalInviteUrl,
  computeTeaFingerprint,
  computeTeaInviteHandshakeMac,
  deriveTeaIdentityId,
  generateTeaIdentityKeys,
  generateTeaInviteHandshakeKey,
  generateTeaVaultSyncKey,
  resolveModelRowQuotaBadge,
  sealTeaDeviceVault,
  type AcpHarnessInfoView,
  type AgentQuotaBar,
  type AssistantConfigView,
} from "@herdr-pocket/protocol";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", shortCircuit: true, source: "export default '';" };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(fs.readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const { AssistantUnifiedModelPopover } = await import("../src/components/AssistantUnifiedModelPopover.tsx");
const { buildCollabHarnessQuotaBadges, resolveCollabTopHostQuotaSummary } = await import(
  "../src/components/CollabBotModelControls.tsx"
);
const { assistantStore } = await import("../src/lib/assistant.ts");
const { settingsStore } = await import("../src/lib/store.ts");
const {
  acceptPendingTeaInvite,
  applyTeaVaultSyncKey,
  handleIncomingTeaInviteUrl,
  stopTeaHouse,
  teaHouseStore,
} = await import("../src/lib/teaHouse.ts");

const AGY_MIXED_QUOTAS: AgentQuotaBar[] = [
  { provider: "google", source: "agy", originProvider: "antigravity", focusTier: "primary", label: "5h · Gemini", usedPct: 19 },
  { provider: "google", source: "agy", originProvider: "antigravity", focusTier: "primary", label: "7d · Gemini", usedPct: 14 },
  { provider: "claude", source: "agy", originProvider: "antigravity", focusTier: "secondary", label: "5h · Claude/GPT", usedPct: 100 },
  { provider: "claude", source: "agy", originProvider: "antigravity", focusTier: "secondary", label: "7d · Claude/GPT", usedPct: 100 },
  { provider: "openai", source: "codex", label: "Codex 5h", usedPct: 10 },
];

const SAMPLE_CFG: AssistantConfigView = {
  executionMode: "acp",
  autoFailover: true,
  acp: { harness: "antigravity", model: "gemini-helium", deviceId: "dev-mac" },
  providers: [{ id: "gw", kind: "openai", label: "OpenAI", baseUrl: "https://api.example.com/v1", hasKey: true }],
  models: [{ provider: "gw", model: "gpt-5.4-mini" }],
};

const AGY_HARNESSES: AcpHarnessInfoView[] = [
  {
    id: "antigravity",
    label: "Antigravity",
    available: true,
    probed: true,
    version: "1.6.7",
    models: [
      { id: "gemini-helium", label: "Gemini Helium", detail: "Antigravity Gemini" },
      { id: "claude-opus-4-6", label: "Claude Opus 4.6", detail: "Third-party" },
      { id: "gpt-oss-120b", label: "GPT-OSS 120B", detail: "Third-party" },
    ],
  },
];

describe("b32 Desktop Bug 1: CollabBotModelControls & AssistantUnifiedModelPopover multi-bucket quota accuracy", () => {
  test("top summary badge follows selected Gemini Helium (81% ok) while marking exhausted Claude/GPT rows 0% danger", () => {
    const badges = buildCollabHarnessQuotaBadges(AGY_MIXED_QUOTAS);
    assert.deepEqual(badges.antigravity, { label: "余 81%", tone: "ok" });

    const followMainSummary = resolveCollabTopHostQuotaSummary(
      AGY_MIXED_QUOTAS,
      botModelToChat({ executionMode: "follow_main" }),
      SAMPLE_CFG,
    );
    assert.deepEqual(followMainSummary, { label: "余 81%", tone: "ok" });

    const claudeSelectedSummary = resolveCollabTopHostQuotaSummary(
      AGY_MIXED_QUOTAS,
      botModelToChat({ executionMode: "acp", acpDeviceId: "dev-mac", acpHarness: "antigravity", acpModel: "claude-opus-4-6" }),
      SAMPLE_CFG,
    );
    assert.deepEqual(claudeSelectedSummary, { label: "余 0%", tone: "danger" });

    const cloudSummary = resolveCollabTopHostQuotaSummary(
      AGY_MIXED_QUOTAS,
      botModelToChat({ executionMode: "cloud", providerId: "gw", model: "gpt-5.4-mini" }),
      SAMPLE_CFG,
    );
    assert.equal(cloudSummary, null);

    const html = render(
      h(AssistantUnifiedModelPopover, {
        cfg: SAMPLE_CFG,
        harnesses: AGY_HARNESSES,
        driverMode: "model",
        activeAgentKey: null,
        followMainActive: true,
        harnessQuotaBadges: badges,
        resolveModelQuotaBadge: (harnessId, modelId, modelLabel) =>
          resolveModelRowQuotaBadge(AGY_MIXED_QUOTAS, harnessId, modelId, modelLabel),
        onSelectAcp: () => {},
        onSelectHttpModel: () => {},
        testId: "b32-agy-popover",
      }),
    );

    assert.match(html, /class="cb-ump-quota-pill is-ok" data-testid="ump-quota-badge-antigravity">余 81%</);
    assert.match(html, /class="cb-ump-quota-pill is-ok" data-testid="ump-model-quota-antigravity-gemini-helium">余 81%</);
    assert.match(html, /class="cb-ump-quota-pill is-danger" data-testid="ump-model-quota-antigravity-claude-opus-4-6">余 0%</);
    assert.match(html, /class="cb-ump-quota-pill is-danger" data-testid="ump-model-quota-antigravity-gpt-oss-120b">余 0%</);
  });
});

describe("b32 Desktop Bug 2: Partner invite deep-link vaultLocked replay, auto-account vault fetch & duplicate accept coalescing", () => {
  test("preserves deep-link invite while vaultLocked, replays after unlock, omits hardcoded accountId=default, and deduplicates double accept", async () => {
    const origFetch = globalThis.fetch;
    const origWindow = (globalThis as { window?: unknown }).window;
    const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

    const mem = new Map<string, string>();
    const storageObj = {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
      clear: () => { mem.clear(); },
    };
    Object.defineProperty(globalThis, "localStorage", { value: storageObj, configurable: true, writable: true });
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { protocol: "https:", origin: "https://pocket.example.com", href: "https://pocket.example.com/" },
        history: { replaceState: () => {} },
        addEventListener: () => {},
        removeEventListener: () => {},
        localStorage: storageObj,
      },
      configurable: true,
      writable: true,
    });

    const boundAccountId = "acct_partner_desktop";
    const ownerKeys = generateTeaIdentityKeys();
    const realVaultSecret = generateTeaVaultSyncKey();
    const sealed = await sealTeaDeviceVault(realVaultSecret, boundAccountId, ownerKeys, 1);
    const ownerIdentity = {
      identityId: ownerKeys.identityId,
      accountId: boundAccountId,
      displayName: "测试小羊",
      avatarId: "xiaoyang-color",
      signPublicKey: ownerKeys.signPublicKey,
      dhPublicKey: ownerKeys.dhPublicKey,
      fingerprint: ownerKeys.fingerprint,
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    };

    const peerKeys = generateTeaIdentityKeys();
    const peerIdentity = {
      identityId: peerKeys.identityId,
      accountId: "acct_peer",
      displayName: "小狐狸",
      avatarId: "snow-fox",
      signPublicKey: peerKeys.signPublicKey,
      dhPublicKey: peerKeys.dhPublicKey,
      fingerprint: computeTeaFingerprint(peerKeys.signPublicKey, peerKeys.dhPublicKey),
      createdAt: Date.now() - 60_000,
      updatedAt: Date.now() - 60_000,
    };
    const token = "t_b32DesktopInvite_123456";
    const handshakeKey = generateTeaInviteHandshakeKey();
    const handshakeMac = computeTeaInviteHandshakeMac(handshakeKey, {
      identityId: peerIdentity.identityId,
      signPublicKey: peerIdentity.signPublicKey,
      dhPublicKey: peerIdentity.dhPublicKey,
      kind: "dm",
    });
    const inviteUrl = buildTeaUniversalInviteUrl("https://pocket.example.com", token, handshakeKey);

    const vaultGetUrls: string[] = [];
    let acceptCallCount = 0;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const okJson = (data: unknown) =>
        new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });

      if (url.includes("/v1/tea/vault") && method === "GET") {
        vaultGetUrls.push(url);
        return okJson({
          accountId: boundAccountId,
          vault: { ...sealed, accountId: boundAccountId, updatedAt: Date.now() },
          identity: ownerIdentity,
          hasSocialData: true,
          peerCount: 1,
          roomCount: 1,
          groupCount: 0,
          messageCount: 2,
          boundDeviceNames: ["Primary Mac"],
        });
      }
      if (url.includes("/v1/tea/device-grants/request") && method === "POST") {
        return okJson({
          requestId: "tdg_b32_desktop_test_01",
          expiresAt: Date.now() + 60_000,
          onlineBoundDeviceCount: 0,
          onlineBoundDeviceNames: [],
        });
      }
      if (url.includes("/v1/tea/identity") && method === "POST") {
        assert.equal(body.accountId, boundAccountId, "must bind using auto-resolved bound accountId");
        assert.equal(deriveTeaIdentityId(String(body.signPublicKey), String(body.dhPublicKey)), ownerKeys.identityId);
        return okJson({ identity: ownerIdentity, vault: { ...sealed, accountId: boundAccountId, updatedAt: Date.now() } });
      }
      if (url.includes("/v1/tea/bootstrap") && method === "GET") {
        return okJson({ identity: ownerIdentity, peers: [], rooms: [] });
      }
      if (url.includes("/v1/tea/federation/local-info") && method === "GET") {
        return okJson({
          federationSignPublicKey: "fed_pub_b32_test",
          publicBaseUrl: "https://pocket.example.com",
          isLocalOrPrivate: false,
          federationHubUrl: "",
        });
      }
      if (url.includes(`/v1/tea/invites/${token}/accept`) && method === "POST") {
        acceptCallCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return okJson({
          peer: peerIdentity,
          room: {
            id: "dm_b32_test_room",
            kind: "dm",
            title: peerIdentity.displayName,
            createdBy: peerIdentity.identityId,
            lastSeq: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            members: [
              { ...peerIdentity, role: "owner", joinedAt: Date.now(), leftAt: null, keyEpoch: 0 },
              { ...ownerIdentity, role: "member", joinedAt: Date.now(), leftAt: null, keyEpoch: 0 },
            ],
          },
        });
      }
      if (url.includes(`/v1/tea/invites/${token}`) && method === "GET") {
        return okJson({
          token,
          kind: "dm",
          handshakeMac,
          createdAt: Date.now() - 1000,
          expiresAt: Date.now() + 300_000,
          creator: peerIdentity,
        });
      }
      return okJson({});
    }) as typeof fetch;

    try {
      stopTeaHouse({ clearIncomingInvites: true });
      settingsStore.set((prev) => ({ ...prev, server: "https://pocket.example.com", deviceId: "desktop-b32-test" }));
      assistantStore.set((prev) => ({
        ...prev,
        settingsHydrated: true,
        settings: { ...prev.settings, teaHouseEnabled: true },
      }));

      // 1. Incoming invite deep link arrives while local device lacks the sync key -> enters vaultLocked
      await assert.rejects(() => handleIncomingTeaInviteUrl(inviteUrl), /同步加密钥匙/);
      assert.equal(teaHouseStore.get().vaultLocked, true);
      assert.equal(
        teaHouseStore.get().pendingIncomingInviteUrl,
        inviteUrl,
        "invite deep-link MUST be preserved while vaultLocked instead of dropped",
      );
      assert.ok(vaultGetUrls.length >= 1);
      assert.equal(
        vaultGetUrls.some((u) => u.includes("accountId=default")),
        false,
        "Desktop Tea House must NOT force ?accountId=default when fetching vault",
      );

      // 2. Unlock vault -> pending deep-link invite MUST replay automatically into confirmInvite
      await applyTeaVaultSyncKey(realVaultSecret);
      for (let i = 0; i < 40 && !teaHouseStore.get().confirmInvite; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(teaHouseStore.get().confirmInvite?.rawLink, inviteUrl);
      assert.equal(teaHouseStore.get().confirmInvite?.preview.creator.displayName, "小狐狸");

      // 3. Double-click concurrent acceptPendingTeaInvite() MUST coalesce into strictly ONE /accept request
      const [r1, r2] = await Promise.all([acceptPendingTeaInvite(true), acceptPendingTeaInvite(true)]);
      assert.equal(acceptCallCount, 1, "concurrent duplicate clicks must coalesce into 1 /accept call");
      assert.equal(r1.room.id, "dm_b32_test_room");
      assert.equal(r2.room.id, "dm_b32_test_room");
      assert.equal(teaHouseStore.get().confirmInvite, null);
    } finally {
      stopTeaHouse({ clearIncomingInvites: true });
      globalThis.fetch = origFetch;
      Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
      Object.defineProperty(globalThis, "localStorage", { value: origLocalStorage, configurable: true, writable: true });
    }
  });
});
