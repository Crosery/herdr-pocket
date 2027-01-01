import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import {
  aes256GcmDecryptSync,
  base64UrlToBytes,
  bytesToBase64Url,
  ed25519GetPublicKey,
  signShareCapabilityTicket,
  teaUtf8Decode,
  teaUtf8Encode,
  unwrapNodeDekEnvelope,
  x25519GetPublicKey,
  type AssetUri,
  type ShareGrant,
  type SharePrincipalUri,
} from "@herdr-pocket/protocol";
import {
  HostShareStore,
  NodeDekKeyring,
  buildHostGrantCedarPolicy,
  encryptDualTrackSnapshot,
  redactAssetPayload,
  verifyIncomingShareTicket,
} from "../src/shareAuthz/index.ts";

const execFileAsync = promisify(execFile);
const CLI_ENTRY = resolve(import.meta.dirname, "../src/cli.ts");

describe("Hostd ShareAuthz Cryptography, Redaction & CLI", () => {
  it("uses independent random per-node DEKs so excluded children are never wrapped or derivable", () => {
    const devUri = "asset://srv_local/default/dev_studio" as AssetUri;
    const workUri = "asset://srv_local/default/dev_studio/space_work" as AssetUri;
    const secretUri = "asset://srv_local/default/dev_studio/space_secrets" as AssetUri;
    const bob = "srv_official:acct_bob" as SharePrincipalUri;
    const now = Date.UTC(2027, 0, 1, 12, 0, 0);

    const granterSeed = new Uint8Array(randomBytes(32));
    const granterPub = bytesToBase64Url(ed25519GetPublicKey(granterSeed));
    const bobDhPriv = new Uint8Array(randomBytes(32));
    const bobDhPub = x25519GetPublicKey(bobDhPriv);

    const keyring = new NodeDekKeyring();
    const devDek = keyring.getOrCreate(devUri);
    const workDek = keyring.getOrCreate(workUri);
    const secretDek = keyring.getOrCreate(secretUri);

    // Every node DEK is cryptographically distinct (never equal / never HKDF chain exposed).
    assert.notDeepEqual(devDek.dek, workDek.dek);
    assert.notDeepEqual(devDek.dek, secretDek.dek);
    assert.notDeepEqual(workDek.dek, secretDek.dek);

    const grants: ShareGrant[] = [
      {
        grantId: "shg_allow_dev",
        ownerPrincipal: "srv_local:default" as SharePrincipalUri,
        granteePrincipal: bob,
        effect: "permit",
        resourceUri: devUri,
        actions: ["asset.view", "agent.observe"],
        role: "observe",
        redactionProfile: "masked_secrets",
        minRevocationEpoch: 1,
        expiresAtMs: now + 3_600_000,
        cedarPolicyText: buildHostGrantCedarPolicy({
          grantId: "shg_allow_dev",
          granteePrincipal: bob,
          effect: "permit",
          resourceUri: devUri,
          actions: ["asset.view", "agent.observe"],
          minRevocationEpoch: 1,
          expiresAtMs: now + 3_600_000,
        }),
        createdAtMs: now,
        revokedAtMs: null,
      },
      {
        grantId: "shf_deny_secret",
        ownerPrincipal: "srv_local:default" as SharePrincipalUri,
        granteePrincipal: bob,
        effect: "forbid",
        resourceUri: secretUri,
        actions: ["asset.view", "agent.observe"],
        redactionProfile: "metadata_only",
        minRevocationEpoch: 1,
        expiresAtMs: null,
        cedarPolicyText: buildHostGrantCedarPolicy({
          grantId: "shf_deny_secret",
          granteePrincipal: bob,
          effect: "forbid",
          resourceUri: secretUri,
          actions: ["asset.view", "agent.observe"],
          minRevocationEpoch: 1,
          expiresAtMs: null,
        }),
        createdAtMs: now,
        revokedAtMs: null,
      },
    ];

    const wrapped = keyring.wrapAllowedNodes({
      grantId: "shg_allow_dev",
      granteePrincipal: bob,
      granteeDeviceId: "dev_bob_phone",
      granteeDhPublicKey32: bobDhPub,
      granterSignSeed32: granterSeed,
      candidateUris: [devUri, workUri, secretUri],
      grants,
      currentRevocationEpoch: 1,
      nowMs: now,
    });

    assert.deepEqual(wrapped.skippedDeniedUris, [secretUri]);
    assert.equal(wrapped.envelopes.length, 2);
    assert.ok(wrapped.envelopes.every((e) => e.resourceUri !== secretUri));

    const workEnv = wrapped.envelopes.find((e) => e.resourceUri === workUri)!;
    const unwrappedWork = unwrapNodeDekEnvelope(workEnv, {
      granteeDeviceId: "dev_bob_phone",
      granteeDhPrivateKey32: bobDhPriv,
      expectedGranterSignPublicKey: granterPub,
      expectedResourceUri: workUri,
      expectedKeyEpoch: 1,
    });
    assert.deepEqual(unwrappedWork, workDek.dek);

    // Key rotation bumps keyEpoch and produces a brand-new random DEK.
    const rotated = keyring.rotate(workUri);
    assert.equal(rotated.keyEpoch, 2);
    assert.notDeepEqual(rotated.dek, workDek.dek);
  });

  it("applies 4-tier source redaction pipeline and dual-track encryption before leaving hostd", () => {
    // Ephemeral fixture only: exercise an actual multi-line PKCS#8 value, not a
    // checked-in key or a fragment assembled to evade the secret scanner.
    const pem = generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const privateContent = pem.split("\n")[1]!;
    assert.ok(privateContent);
    const sample = {
      id: "ag_1",
      uri: "asset://srv_local/default/dev_studio/space_work/ag_1",
      kind: "agent",
      name: "Builder",
      status: "running",
      online: true,
      updatedAt: 123,
      summary: "Called API with Bearer eyJhbGciOiJIUzI1NiJ9.abcdefgh.ijklmnop in /workspace/demo/app",
      lastEvent: "OPENAI_API_KEY=sk-testsecret999999999",
      messages: [{ role: "user", text: "token sk-ant-secret12345678" }, { role: "user", text: `before\n${pem}after` }],
      terminalRaw: "export GITHUB_TOKEN=ghp_1234567890abcdef",
      cwd: join(tmpdir(), "private-repo"),
      env: { SECRET_KEY: "super-secret" },
      apiKeys: { openai: "sk-live-do-not-leak" },
      tokens: ["hp_secret_token_999"],
      privateKeys: [pem],
      fileContents: { "a.env": "DB_PASSWORD=topsecret" },
    };

    const meta = redactAssetPayload(sample, "metadata_only");
    assert.equal(meta.name, "Builder");
    assert.equal(meta.summary, undefined);
    assert.equal(meta.messages, undefined);
    assert.equal(meta.apiKeys, undefined);

    const summary = redactAssetPayload(sample, "summary_only");
    assert.ok(typeof summary.summary === "string");
    assert.equal((summary.summary as string).includes("eyJhbGci"), false);
    assert.equal((summary.lastEvent as string).includes("sk-testsecret"), false);
    assert.equal(summary.messages, undefined);

    const masked = redactAssetPayload(sample, "masked_secrets");
    assert.equal(masked.env, undefined);
    assert.equal(masked.apiKeys, undefined);
    assert.equal(masked.tokens, undefined);
    assert.equal(masked.privateKeys, undefined);
    assert.equal((masked.terminalRaw as string).includes("ghp_1234567890"), false);
    assert.equal(JSON.stringify(masked.fileContents).includes("topsecret"), false);
    assert.equal(JSON.stringify(masked.messages).includes("sk-ant-secret"), false);
    assert.equal(JSON.stringify(masked.messages).includes(privateContent), false);
    const redacted = (masked.messages as {text:string}[])[1]!.text;
    assert.ok(redacted.startsWith("before") && redacted.endsWith("after"));

    const full = redactAssetPayload(sample, "full");
    assert.equal(full.cwd, sample.cwd);
    assert.ok(JSON.stringify(full.messages).includes(privateContent));
    assert.equal(full.env, undefined); // env/apiKeys remain excluded unless explicitly modeled

    // Dual-track AES-256-GCM snapshot seals private and shared tracks under independent keys.
    const privKey = new Uint8Array(randomBytes(32));
    const shareKey = new Uint8Array(randomBytes(32));
    const dual = encryptDualTrackSnapshot({
      payload: sample,
      sharedProfile: "masked_secrets",
      privateDek32: privKey,
      sharedDek32: shareKey,
      privateKeyEpoch: 1,
      sharedKeyEpoch: 2,
    });

    const openedShared = aes256GcmDecryptSync(
      shareKey,
      base64UrlToBytes(dual.vaultShared.nonce),
      base64UrlToBytes(dual.vaultShared.ciphertext),
      teaUtf8Encode(dual.vaultShared.aad),
    );
    assert.ok(openedShared);
    const parsedShared = JSON.parse(teaUtf8Decode(openedShared)) as Record<string, unknown>;
    assert.equal(parsedShared.apiKeys, undefined);
    assert.equal(JSON.stringify(parsedShared).includes(privateContent), false);
    assert.equal(JSON.stringify(parsedShared).includes("sk-live-do-not-leak"), false);

    // Private key MUST fail to decrypt shared track and vice versa.
    assert.equal(
      aes256GcmDecryptSync(
        privKey,
        base64UrlToBytes(dual.vaultShared.nonce),
        base64UrlToBytes(dual.vaultShared.ciphertext),
        teaUtf8Encode(dual.vaultShared.aad),
      ),
      null,
    );
  });

  it("verifies short-lived Ed25519 capability tickets offline with epoch & TTL enforcement", () => {
    const seed = new Uint8Array(randomBytes(32));
    const pub = bytesToBase64Url(ed25519GetPublicKey(seed));
    const now = Date.UTC(2027, 0, 1, 12, 0, 0);
    const ticket = signShareCapabilityTicket(
      {
        ticketId: "sht_1",
        grantId: "shg_1",
        ownerPrincipal: "srv_local:default" as SharePrincipalUri,
        granteePrincipal: "srv_official:acct_bob" as SharePrincipalUri,
        resourceUri: "asset://srv_local/default/dev_studio" as AssetUri,
        actions: ["asset.view", "agent.observe"],
        redactionProfile: "masked_secrets",
        revocationEpoch: 3,
        cedarPolicyHash: "abc123",
        issuedAtMs: now,
        expiresAtMs: now + 60_000,
      },
      seed,
    );

    assert.equal(
      verifyIncomingShareTicket({ ticket, expectedIssuerPublicKey: pub, currentRevocationEpoch: 3, requiredAction: "agent.observe", nowMs: now + 1000 }).ok,
      true,
    );
    assert.equal(
      verifyIncomingShareTicket({ ticket, expectedIssuerPublicKey: pub, currentRevocationEpoch: 4, requiredAction: "agent.observe", nowMs: now + 1000 }).ok,
      false,
    );
    assert.equal(
      verifyIncomingShareTicket({ ticket, expectedIssuerPublicKey: pub, currentRevocationEpoch: 3, requiredAction: "agent.operate", nowMs: now + 1000 }).ok,
      false,
    );
    assert.equal(
      verifyIncomingShareTicket({ ticket, expectedIssuerPublicKey: pub, currentRevocationEpoch: 3, requiredAction: "agent.observe", nowMs: now + 61_000 }).ok,
      false,
    );
  });

  it("runs `atma share <tree|grant|deny|list|explain|revoke|audit> --json` cleanly end-to-end", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atmamis-share-cli-"));
    const dbPath = join(dir, "share.sqlite");
    try {
      const dryRun = await execFileAsync(process.execPath, [
        CLI_ENTRY, "share", "grant",
        "asset://srv_local/default/dev_studio",
        "--to", "srv_official:acct_bob",
        "--role", "collaborate",
        "--redact", "masked",
        "--ttl", "24h",
        "--exclude", "asset://srv_local/default/dev_studio/space_secrets",
        "--dry-run", "--json", "--db", dbPath,
      ]);
      const dryEnv = JSON.parse(dryRun.stdout) as { ok: boolean; data: { dryRun: boolean } };
      assert.equal(dryEnv.ok, true);
      assert.equal(dryEnv.data.dryRun, true);

      const grantRun = await execFileAsync(process.execPath, [
        CLI_ENTRY, "share", "grant",
        "asset://srv_local/default/dev_studio",
        "--to", "srv_official:acct_bob",
        "--role", "collaborate",
        "--redact", "masked",
        "--ttl", "24h",
        "--exclude", "asset://srv_local/default/dev_studio/space_secrets",
        "--json", "--db", dbPath,
      ]);
      const grantEnv = JSON.parse(grantRun.stdout) as { ok: boolean; data: { grant: { grantId: string } } };
      assert.equal(grantEnv.ok, true);
      const grantId = grantEnv.data.grant.grantId;

      const explainSecret = await execFileAsync(process.execPath, [
        CLI_ENTRY, "share", "explain",
        "asset://srv_local/default/dev_studio/space_secrets/ag_ops",
        "--as", "srv_official:acct_bob",
        "--action", "agent.observe",
        "--json", "--db", dbPath,
      ]);
      const expEnv = JSON.parse(explainSecret.stdout) as { ok: boolean; data: { decision: string } };
      assert.equal(expEnv.data.decision, "DENY");

      const listRun = await execFileAsync(process.execPath, [CLI_ENTRY, "share", "list", "--json", "--db", dbPath]);
      const listEnv = JSON.parse(listRun.stdout) as { ok: boolean; data: { count: number } };
      assert.equal(listEnv.data.count, 2);

      const treeRun = await execFileAsync(process.execPath, [CLI_ENTRY, "share", "tree", "--effective", "--json", "--db", dbPath]);
      const treeEnv = JSON.parse(treeRun.stdout) as { ok: boolean; data: { nodes: unknown[] } };
      assert.equal(treeEnv.data.nodes.length, 2);

      const revokeRun = await execFileAsync(process.execPath, [CLI_ENTRY, "share", "revoke", grantId, "--rotate-keys", "--json", "--db", dbPath]);
      const revEnv = JSON.parse(revokeRun.stdout) as { ok: boolean; data: { revocationEpoch: number } };
      assert.equal(revEnv.data.revocationEpoch, 2);

      const auditRun = await execFileAsync(process.execPath, [CLI_ENTRY, "share", "audit", "--json", "--db", dbPath]);
      const audEnv = JSON.parse(auditRun.stdout) as { ok: boolean; data: { count: number } };
      assert.ok(audEnv.data.count >= 3);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("supports HostShareStore deny rotating epoch and invalidating subtree envelopes", () => {
    const store = new HostShareStore(":memory:");
    const out = store.createGrant({
      ownerPrincipal: "srv_local:default",
      granteePrincipal: "srv_official:acct_bob",
      resourceUri: "asset://srv_local/default/dev_studio",
      role: "observe",
      redactionProfile: "masked_secrets",
    });
    assert.equal(out.revocationEpoch, 1);
    const deny = store.createDeny({
      ownerPrincipal: "srv_local:default",
      granteePrincipal: "srv_official:acct_bob",
      resourceUri: "asset://srv_local/default/dev_studio/space_secrets",
      rotateKeys: true,
    });
    assert.equal(deny.revocationEpoch, 2);
    store.close();
  });
});
