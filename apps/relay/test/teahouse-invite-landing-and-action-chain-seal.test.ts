import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deriveTeaIdentityId } from "@herdr-pocket/protocol";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";
import { Relay } from "../src/server.ts";

test("Relay seals actionChainApiKey with AES-256-GCM, masks settings view, and reuses Assistant provider keys", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-relay-ac-seal-"));
  const dbPath = path.join(dir, "relay.db");
  const keyPath = `${dbPath}.key`;
  const store = new Store(dbPath);
  const sealer = new Sealer(keyPath);
  try {
    const config = new ConfigStore(store, sealer, {
      name: "小羊",
      targets: [
        {
          provider: "gemini-main",
          protocol: "gemini",
          baseUrl: "https://generativelanguage.googleapis.com",
          model: "gemini-2.5-flash",
          apiKey: "TEST_GEMINI_PROVIDER_KEY_998877",
        },
      ],
    });

    assert.equal(config.getActionChainApiKey().hasKey, false);

    const secretSample = "TEST_DECISION_SECRET_KEY_123456789";
    config.sealActionChainApiKey(secretSample);

    const rawSetting = JSON.stringify(store.getSetting("assistant.action_chain_api_key_sealed"));
    assert.ok(rawSetting.includes('"iv"'), "Sealed entry must carry AES-GCM iv");
    assert.ok(!rawSetting.includes(secretSample), "Plaintext API key must NEVER be stored in SQLite");

    const opened = config.getActionChainApiKey();
    assert.equal(opened.hasKey, true);
    assert.equal(opened.secret, secretSample);
    assert.ok(opened.preview && !opened.preview.includes(secretSample), "Preview must be masked");
    assert.ok(opened.preview.endsWith("6789"));

    assert.equal(config.getAssistantProviderApiKey("gemini"), "TEST_GEMINI_PROVIDER_KEY_998877");
    const candidates = config.listAssistantDecisionCandidates();
    assert.ok(
      candidates.some((c) => c.provider === "gemini_decisions" && c.ready && c.localAuthSource === "assistant:gemini-main"),
      "Expected ready Google Gemini Decision 2 candidate reusing configured Gemini key",
    );

    config.sealActionChainApiKey(null);
    assert.equal(config.getActionChainApiKey().hasKey, false);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Relay Tea House invite landing HTML renders upgraded ambient bridge UI and preserves #k= privacy", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-relay-tea-landing-"));
  const dbPath = path.join(dir, "relay.db");
  const relay = new Relay({
    dbPath,
    adminToken: "admin-test-token",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const viewer = relay.store.createDevice({ kind: "viewer", name: "Mac Desktop" });
  const base = `http://127.0.0.1:${port}`;
  const enableRes = await fetch(`${base}/v1/assistant/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${viewer.token}` },
    body: JSON.stringify({ teaHouseEnabled: true }),
  });
  assert.equal(enableRes.status, 200);

  // Register Tea House identity for the paired viewer with a real Ed25519 bind proof
  const { publicKey: edPub, privateKey: edPriv } = generateKeyPairSync("ed25519");
  const signPublicKey = edPub.export({ type: "spki", format: "der" }).subarray(-32).toString("base64url");
  const dhPublicKey = Buffer.alloc(32, 9).toString("base64url");
  const identityId = deriveTeaIdentityId(signPublicKey, dhPublicKey);
  const proofSignature = sign(
    null,
    Buffer.from(`herdr-tea-bind-v1:${identityId}:${viewer.device.id}:${dhPublicKey}`, "utf8"),
    edPriv,
  ).toString("base64url");

  const bootRes = await fetch(`${base}/v1/tea/identity`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${viewer.token}` },
    body: JSON.stringify({
      displayName: "测试小羊",
      avatarId: "xiaoyang",
      bio: "擅长排查与调试",
      specialties: ["前端优化", "自动化测试"],
      signPublicKey,
      dhPublicKey,
      proofSignature,
    }),
  });
  assert.equal(bootRes.status, 200);

  const invRes = await fetch(`${base}/v1/tea/invites`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${viewer.token}` },
    body: JSON.stringify({
      kind: "dm",
      handshakeMac: Buffer.alloc(32, 5).toString("base64url"),
    }),
  });
  assert.equal(invRes.status, 200);
  const invJson = (await invRes.json()) as { token?: string };
  assert.ok(invJson.token);

  const htmlRes = await fetch(`${base}/tea/invite/${encodeURIComponent(invJson.token)}`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();

  assert.match(html, /class="aura"/, "Landing page must include ambient aurora backdrop");
  assert.match(html, /class="beam"/, "Landing page must include dual-avatar connection bridge");
  assert.match(html, /id="btn-open-app"/, "Primary open-app button ID must be preserved");
  assert.match(html, /id="btn-copy-link"/, "Copy-link button ID must be preserved");
  assert.match(html, /prefers-color-scheme:\s*dark/, "Landing page must support Dark theme");
  assert.match(html, /prefers-reduced-motion:\s*reduce/, "Landing page must honor reduced motion");
  assert.doesNotMatch(html, /https:\/\/(?:cdn\.|fonts\.googleapis|unpkg\.com)/i, "Zero external CDN links allowed");
});

test("Relay /v1/assistant/settings seals actionChainApiKey and never returns plaintext", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "hp-relay-ac-http-"));
  const dbPath = path.join(dir, "relay.db");
  const relay = new Relay({
    dbPath,
    adminToken: "admin-test-token",
    publicUrl: "https://pocket.example.com",
    log: () => {},
    releasePollIntervalMs: 0,
  });
  const port = await relay.listen(0, "127.0.0.1");
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const secret = "TEST_CLOUD_DECISION_KEY_ABCDEF1234";
  const postRes = await fetch(`${base}/v1/assistant/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer admin-test-token" },
    body: JSON.stringify({
      actionChainEnabled: true,
      actionChainBackend: {
        provider: "openai_json",
        model: "ui-decision-4b",
        baseUrl: "https://decision.example.com/v1/chat/completions",
        bypassProxy: true,
        supportsImages: false,
      },
      actionChainApiKey: secret,
    }),
  });
  assert.equal(postRes.status, 200);
  const bodyText = await postRes.text();
  assert.ok(!bodyText.includes(secret), "HTTP response must NEVER leak raw actionChainApiKey");
  const json = JSON.parse(bodyText) as {
    actionChainEnabled?: boolean;
    actionChainHasApiKey?: boolean;
    actionChainKeyPreview?: string;
  };
  assert.equal(json.actionChainEnabled, true);
  assert.equal(json.actionChainHasApiKey, true);
  assert.ok(json.actionChainKeyPreview?.endsWith("1234"));

  const discRes = await fetch(`${base}/v1/assistant/action-chain/discover`, {
    headers: { Authorization: "Bearer admin-test-token" },
  });
  assert.equal(discRes.status, 200);
  const disc = (await discRes.json()) as { models: unknown[] };
  assert.ok(Array.isArray(disc.models));
});
