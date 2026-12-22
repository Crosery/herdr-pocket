/**
 * Permanent P0 Cross-Package Compatibility & Watchdog Contract Suite (`TICK-B8-RENAME-TRIM`):
 * 1. Brand watchdog catches retired partner (`\u8336\u8bdd\u4f1a`) & connection (`\u793e\u4ea4\u8d26\u53f7`)
 *    wording across Desktop, Mobile, Relay Assistant, and Protocol sources while honoring minimal
 *    inbound compatibility hooks (mutation-gate verified!).
 * 2. Legacy deep links (`herdrpocket://tea/invite/...#k=...`, `https://.../tea/invite/...#k=...`,
 *    `?teaInvite=...#k=...`) remain 100% parseable and unchanged at the protocol layer.
 * 3. Inbound channel/surface aliases (`normalizeOriginChannel`, `normalizeOwnerActivitySurface`,
 *    `stripRedundantChannelPrefix`) accept both legacy and new terms while display labels emit `伙伴`.
 * 4. Existing SQLite `tea_*` encrypted vaults & invites survive reopen/upgrade intact.
 * 5. Live Relay `/tea/invite/:token/` public landing page renders `伙伴` copy with 0 retired residue
 *    while preserving `herdrpocket://tea/invite/<token>` universal deep-link handoff.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  TeaHouseEngine,
  buildTeaUniversalInviteUrl,
  channelDisplayLabel,
  computeTeaInviteHandshakeMac,
  generateTeaIdentityKeys,
  generateTeaVaultSyncKey,
  normalizeOriginChannel,
  normalizeOwnerActivitySurface,
  ownerActivitySurfaceLabel,
  parseTeaInviteLink,
  sealTeaDeviceVault,
  signTeaDeviceBindProof,
  stripRedundantChannelPrefix,
  type TeaTransport,
} from "../../packages/protocol/src/index.ts";
import { Relay } from "../../apps/relay/src/server.ts";
import { TeaStore } from "../../apps/relay/src/teaStore.ts";
import { scanBrandHygiene, scanBrandText } from "../../scripts/verify/brand-hygiene-watchdog.mjs";

const RETIRED_PARTNER = "\u8336\u8bdd\u4f1a";
const RETIRED_CONNECTION = "\u793e\u4ea4\u8d26\u53f7";
const RETIRED_FRIEND = "\u8336\u53cb";
const RETIRED_GROUP = "\u8336\u684c";

test("brand watchdog rejects retired partner and connection wording across product sources while honoring minimal inbound hooks", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-rename-watchdog-"));
  try {
    const sampleTargets = [
      "apps/desktop/src/sample.tsx",
      "apps/mobile/src/sample.tsx",
      "apps/relay/src/assistant/sample.ts",
      "packages/protocol/src/sample.ts",
    ];
    for (const rel of sampleTargets) {
      const abs = path.join(dir, rel);
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, `export const ok = "伙伴与连接";\n`);
    }
    assert.deepEqual(scanBrandHygiene(dir).findings, []);

    for (const rel of sampleTargets) {
      const abs = path.join(dir, rel);
      writeFileSync(abs, `export const label = "${RETIRED_PARTNER}";\n`);
      const partnerHits = scanBrandHygiene(dir).findings.filter((f) => f.file === rel);
      assert.equal(partnerHits.length, 1, `${rel} must flag retired partner word`);
      assert.equal(partnerHits[0]?.ruleId, "retired_partner_connection_copy");

      writeFileSync(abs, `export const label = "${RETIRED_CONNECTION}";\n`);
      const connHits = scanBrandHygiene(dir).findings.filter((f) => f.file === rel);
      assert.equal(connHits.length, 1, `${rel} must flag retired connection word`);
      assert.equal(connHits[0]?.ruleId, "retired_partner_connection_copy");

      writeFileSync(abs, `export const label = "${RETIRED_FRIEND} / ${RETIRED_GROUP}";\n`);
      const legacyHits = scanBrandHygiene(dir).findings.filter((f) => f.file === rel);
      assert.equal(legacyHits.length, 2, `${rel} must flag retired legacy sub-terms`);

      writeFileSync(abs, `export const ok = "伙伴与连接";\n`);
    }

    // Minimal technicalToken allowlist accepts exact inbound alias hook lines, never stray UI copy in same file
    assert.deepEqual(
      scanBrandText("packages/protocol/src/assistantTriage.ts", `  tea: ["伙伴", "${RETIRED_PARTNER}", "Tea"],`),
      [],
    );
    assert.deepEqual(
      scanBrandText(
        "packages/protocol/src/assistantTriage.ts",
        `  if (lower === "tea" || lower.includes("${RETIRED_PARTNER}")) return "tea";`,
      ),
      [],
    );
    assert.equal(
      scanBrandText("packages/protocol/src/assistantTriage.ts", `  tea: "${RETIRED_PARTNER}",`).length,
      1,
      "Display label table must NOT be exempted",
    );
    assert.deepEqual(
      scanBrandText(
        "apps/relay/src/assistant/scheduledDispatch.ts",
        `const SOCIAL_SUB_RE = /(?:订阅|连接|${RETIRED_CONNECTION}|微信)/i;`,
      ),
      [],
    );
    assert.equal(
      scanBrandText(
        "apps/relay/src/assistant/scheduledDispatch.ts",
        `const reason = "${RETIRED_CONNECTION}";`,
      ).length,
      1,
      "Stray display string in scheduledDispatch must NOT be exempted",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy deep links, universal invite URLs, and inbound channel aliases remain 100% backward-compatible", () => {
  const token = "t_compat_legacy_99887766";
  const key = "legacyHandshakeSecret_0123456789";

  for (const url of [
    `herdrpocket://tea/invite/${token}#k=${key}`,
    `herdr://tea/invite/${token}#k=${key}`,
    `https://pocket.example.com/tea/invite/${token}#k=${key}`,
    `https://pocket.example.com/tea/invite/${token}/#k=${key}`,
    buildTeaUniversalInviteUrl("https://pocket.example.com", token, key),
  ]) {
    const parsed = parseTeaInviteLink(url);
    assert.ok(parsed, `Failed to parse legacy invite URL: ${url}`);
    assert.equal(parsed.token, token);
    assert.equal(parsed.handshakeKey, key);
  }

  // Inbound normalization accepts legacy & new names alike
  assert.equal(normalizeOriginChannel(RETIRED_PARTNER), "tea");
  assert.equal(normalizeOriginChannel("\u8336\u4f1a"), "tea");
  assert.equal(normalizeOriginChannel("伙伴"), "tea");
  assert.equal(normalizeOriginChannel("tea"), "tea");
  assert.equal(normalizeOwnerActivitySurface(RETIRED_PARTNER), "tea");
  assert.equal(normalizeOwnerActivitySurface("伙伴"), "tea");

  // Outbound display labels consistently use 伙伴
  assert.equal(channelDisplayLabel("tea"), "伙伴");
  assert.equal(ownerActivitySurfaceLabel("tea"), "伙伴");

  // Prefix stripping cleans both historical [茶话会] and new [伙伴] messages
  assert.equal(stripRedundantChannelPrefix(`[${RETIRED_PARTNER}] 你好`, { channel: "tea" }), "你好");
  assert.equal(stripRedundantChannelPrefix("[伙伴] 你好", { channel: "tea" }), "你好");
});

test("SQLite tea_* encrypted vaults and invites remain 100% compatible across reopen", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-tea-sqlite-compat-"));
  const dbPath = path.join(dir, "relay.db");
  try {
    const keys = generateTeaIdentityKeys();
    const syncKey = generateTeaVaultSyncKey();
    const vaultPayload = await sealTeaDeviceVault(syncKey, "acc_compat_owner", keys);
    const proof = signTeaDeviceBindProof(keys, "dev_compat_1");
    const handshakeMac = computeTeaInviteHandshakeMac(generateTeaVaultSyncKey(), keys.identityId);

    // Phase 1: open DB, write identity + encrypted vault + invite
    const db1 = new DatabaseSync(dbPath);
    const store1 = new TeaStore(db1);
    const reg = store1.registerIdentityAndBindDevice({
      accountId: "acc_compat_owner",
      deviceId: "dev_compat_1",
      signPublicKey: keys.signPublicKey,
      dhPublicKey: keys.dhPublicKey,
      displayName: "测试伙伴",
      avatarId: "xiaoyang-color",
      proofSignature: proof,
    });
    assert.equal(reg.identity.identityId, keys.identityId);
    store1.putVault("dev_compat_1", {
      accountId: "acc_compat_owner",
      identityId: keys.identityId,
      version: vaultPayload.version,
      salt: vaultPayload.salt,
      iv: vaultPayload.iv,
      ciphertext: vaultPayload.ciphertext,
      aad: vaultPayload.aad,
      kdf: vaultPayload.kdf,
      kdfIterations: vaultPayload.kdfIterations,
    });
    const invite = store1.createInvite("dev_compat_1", { kind: "dm", handshakeMac });
    assert.ok(invite.token.length >= 12);
    db1.close();

    // Phase 2: reopen same SQLite file, verify tea_* schema & records remain intact without migration loss
    const db2 = new DatabaseSync(dbPath);
    const tables = (
      db2.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'tea_%' ORDER BY name").all() as Array<{ name: string }>
    ).map((r) => r.name);
    assert.ok(tables.includes("tea_identities"), "tea_identities table name must remain stable");
    assert.ok(tables.includes("tea_device_vault"), "tea_device_vault table name must remain stable");
    assert.ok(tables.includes("tea_invites"), "tea_invites table name must remain stable");

    const store2 = new TeaStore(db2);
    const loadedVault = store2.getVault("dev_compat_1", "acc_compat_owner");
    assert.ok(loadedVault.vault, "Encrypted vault must survive reopen intact");
    assert.equal(loadedVault.vault.ciphertext, vaultPayload.ciphertext);
    const preview = store2.previewInvite(invite.token);
    assert.equal(preview.creator.displayName, "测试伙伴");
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live Relay /tea/invite/:token/ landing page renders 伙伴 copy with 0 retired residue and preserves herdrpocket://tea/invite/ deep link", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-relay-landing-compat-"));
  const relay = new Relay({
    dbPath: path.join(dir, "relay.db"),
    adminToken: "admin-compat-token-1234",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const createdDev = relay.store.createDevice({ name: "Compat-Device", kind: "viewer", platform: "darwin" });
    const deviceId = createdDev.device.id;
    const token = createdDev.token;

    const transport: TeaTransport = {
      async request<T>(reqPath: string, opts?: { method?: string; body?: unknown }): Promise<T> {
        const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
        const res = await fetch(`${baseUrl}${reqPath}`, {
          method,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          ...(opts?.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
        });
        const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } } & T;
        if (!res.ok) throw new Error(json.error?.message || `HTTP ${res.status}`);
        return json;
      },
    };

    const engine = new TeaHouseEngine({
      transport,
      deviceId,
      accountId: "acc_landing_compat",
      displayName: "小羊",
      avatarId: "xiaoyang-color",
      pairSecret: "compat-landing-secret-9999",
      universalInviteBaseUrl: baseUrl,
    });
    await engine.init();
    const created = await engine.createInvite("dm");

    // Valid invite landing page
    const landingRes = await fetch(`${baseUrl}/tea/invite/${encodeURIComponent(created.invite.token)}/`);
    assert.equal(landingRes.status, 200);
    const html = await landingRes.text();
    assert.ok(html.includes("小羊 邀请你加入伙伴"), "Landing page must greet with 伙伴");
    assert.ok(html.includes("Herdr Pocket · 伙伴"), "Landing brand pill must say Herdr Pocket · 伙伴");
    assert.ok(
      html.includes(`herdrpocket://tea/invite/${encodeURIComponent(created.invite.token)}`),
      "Landing page must keep backward-compatible herdrpocket://tea/invite/ deep link",
    );
    for (const retired of [RETIRED_PARTNER, RETIRED_FRIEND, RETIRED_GROUP, RETIRED_CONNECTION]) {
      assert.equal(html.includes(retired), false, `Valid landing page must not contain ${retired}`);
    }

    // Expired / invalid invite landing page
    const badRes = await fetch(`${baseUrl}/tea/invite/t_nonexistent_expired_token/`);
    const badHtml = await badRes.text();
    assert.ok(badHtml.includes("Herdr Pocket 伙伴"), "Expired landing page title must say Herdr Pocket 伙伴");
    for (const retired of [RETIRED_PARTNER, RETIRED_FRIEND, RETIRED_GROUP, RETIRED_CONNECTION]) {
      assert.equal(badHtml.includes(retired), false, `Expired landing page must not contain ${retired}`);
    }
  } finally {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
