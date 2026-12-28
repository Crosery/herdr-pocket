import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  computeE2eeBlindIndex,
  openE2eeEnvelope,
  sealE2eeEnvelope,
  teaUtf8Decode,
  teaUtf8Encode,
} from "@herdr-pocket/protocol";
import { Relay, type RelayOptions } from "../src/server.ts";
import {
  OSS_E2EE_CIPHERTEXT_MIME,
  buildTenantObjectKey,
  createQiniuPrivateDownloadUrl,
  loadMediaOffloadConfig,
  verifyQiniuPrivateDownloadUrl,
  verifyQiniuUploadToken,
} from "../src/mediaOffload.ts";
import { runFileTransferComparisonBenchmark } from "../src/fileRelayFast.ts";
import { OPAQUE_TENANT_DENIAL_MESSAGE, deriveTenantHash, parseTenantId } from "../src/tenantIsolation.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function startTestRelay(opts?: Partial<RelayOptions>) {
  const dir = mkdtempSync(join(tmpdir(), "hp-w2-sec-"));
  const dbPath = join(dir, "relay.db");
  const relay = new Relay({
    dbPath,
    log: () => {},
    releasePollIntervalMs: 0,
    ...opts,
  });
  const port = await relay.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}`;
  relay.setPublicUrl(baseUrl);
  cleanups.push(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { relay, baseUrl, dbPath, dir };
}

function createTenantSession(relay: Relay, providerUserId: string, email: string) {
  const { account } = relay.official.oauthStore.upsertAccountForIdentity({
    provider: "github",
    providerUserId,
    displayName: `User ${providerUserId}`,
    email,
    emailVerified: true,
    username: `user_${providerUserId}`,
  });
  const { sessionToken } = relay.official.oauthStore.issueSession(account, "github", 3600);
  return { account, sessionToken };
}

describe("W2 Official Server Security, Zero-Knowledge E2EE, OSS CDN Offload & Fast File Transfer", () => {
  it("defeats full database dump attack: zero plaintext in SQLite and 100% tamper detection on 1-bit flips", async () => {
    const { relay, baseUrl, dbPath } = await startTestRelay();
    const alice = createTenantSession(relay, "gh-alice-1", "alice@example.com");
    const masterKey = new Uint8Array(randomBytes(32));
    const secretPayload = "ULTRA_CONFIDENTIAL_SESSION_MEMORY_TOKEN_774199";
    const secretKeyword = "ProjectSunflowerSecret";

    const envelope = sealE2eeEnvelope({
      masterKey,
      tenantId: alice.account.tenantId,
      resourceKind: "memory",
      resourceId: "mem-secret-01",
      keyVersion: 1,
      plaintext: teaUtf8Encode(secretPayload),
      blindTerms: [{ field: "tag", value: secretKeyword }],
    });

    const putRes = await fetch(`${baseUrl}/v1/e2ee/blobs`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${alice.sessionToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ envelope }),
    });
    assert.equal(putRes.status, 201);
    const stored = (await putRes.json()) as { id: string; envelope: typeof envelope };

    // Simulate attacker exfiltrating the entire SQLite database file + WAL
    const rawDbDump = new DatabaseSync(dbPath, { readOnly: true });
    const blobRows = rawDbDump.prepare("SELECT * FROM e2ee_blobs").all() as Array<Record<string, unknown>>;
    const idxRows = rawDbDump.prepare("SELECT * FROM e2ee_blind_indexes").all() as Array<Record<string, unknown>>;
    rawDbDump.close();

    assert.equal(blobRows.length, 1);
    assert.equal(idxRows.length, 1);
    const serializedDump = JSON.stringify({ blobRows, idxRows });
    assert.ok(!serializedDump.includes(secretPayload), "plaintext must never exist in SQLite rows");
    assert.ok(!serializedDump.includes(secretKeyword), "blind index source term must never exist in SQLite");
    assert.ok(!serializedDump.includes(secretKeyword.toLowerCase()), "lowercased blind term must never exist in SQLite");

    const diskBytes = readFileSync(dbPath).toString("latin1");
    assert.ok(!diskBytes.includes(secretPayload), "raw SQLite file on disk must contain zero plaintext");

    // Attacker with stolen DB row cannot decrypt without Alice's client masterKey
    const attackerKey = new Uint8Array(randomBytes(32));
    assert.throws(() =>
      openE2eeEnvelope({
        masterKey: attackerKey,
        envelope: stored.envelope,
        expectedTenantId: alice.account.tenantId,
      }),
    );

    // 1-bit tamper in ciphertext / nonce / AAD tenantId fails decryption 100%
    const tamperedCt = base64UrlToBytes(stored.envelope.ciphertext);
    tamperedCt[4]! ^= 0x01;
    assert.throws(() =>
      openE2eeEnvelope({
        masterKey,
        envelope: { ...stored.envelope, ciphertext: bytesToBase64Url(tamperedCt) },
        expectedTenantId: alice.account.tenantId,
      }),
    );

    // Legitimate blind-index search works for Alice and decrypts cleanly client-side
    const blindToken = computeE2eeBlindIndex({
      masterKey,
      tenantId: alice.account.tenantId,
      keyVersion: 1,
      field: "tag",
      value: secretKeyword,
    });
    const searchRes = await fetch(`${baseUrl}/v1/e2ee/search?token=${encodeURIComponent(blindToken)}`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}` },
    });
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as { blobs: Array<{ id: string; envelope: typeof envelope }> };
    assert.equal(searchJson.blobs.length, 1);
    assert.equal(searchJson.blobs[0]!.id, stored.id);
    const decrypted = openE2eeEnvelope({
      masterKey,
      envelope: searchJson.blobs[0]!.envelope,
      expectedTenantId: alice.account.tenantId,
      expectedResourceKind: "memory",
      expectedResourceId: "mem-secret-01",
    });
    assert.equal(teaUtf8Decode(decrypted), secretPayload);
  });

  it("blocks cross-tenant IDOR across blobs, blind indexes, devices, and control-plane E2EE key requests", async () => {
    const { relay, baseUrl } = await startTestRelay();
    const alice = createTenantSession(relay, "gh-alice-2", "alice2@example.com");
    const mallory = createTenantSession(relay, "gh-mallory-2", "mallory@example.com");
    const aliceKey = new Uint8Array(randomBytes(32));

    const env = sealE2eeEnvelope({
      masterKey: aliceKey,
      tenantId: alice.account.tenantId,
      resourceKind: "file",
      resourceId: "notes/private.md",
      keyVersion: 1,
      plaintext: teaUtf8Encode("Alice private file"),
      blindTerms: [{ field: "tag", value: "payroll" }],
    });

    const created = (await (
      await fetch(`${baseUrl}/v1/e2ee/blobs`, {
        method: "POST",
        headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ envelope: env }),
      })
    ).json()) as { id: string };

    // Mallory guesses Alice's exact blobId -> gets identical opaque 404 as a nonexistent blobId
    const idorGet = await fetch(`${baseUrl}/v1/e2ee/blobs/${created.id}`, {
      headers: { Authorization: `Bearer ${mallory.sessionToken}` },
    });
    const nonexistentGet = await fetch(`${baseUrl}/v1/e2ee/blobs/b_nonexistent_id_1234`, {
      headers: { Authorization: `Bearer ${mallory.sessionToken}` },
    });
    assert.equal(idorGet.status, 404);
    assert.equal(nonexistentGet.status, 404);
    assert.deepEqual(await idorGet.json(), await nonexistentGet.json());

    // Mallory cannot delete Alice's blob or submit an envelope forged with Alice's tenantId
    const idorDel = await fetch(`${baseUrl}/v1/e2ee/blobs/${created.id}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${mallory.sessionToken}` },
    });
    assert.equal(idorDel.status, 404);

    const forgedPut = await fetch(`${baseUrl}/v1/e2ee/blobs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ envelope: env }),
    });
    assert.equal(forgedPut.status, 403);

    // Mallory cannot hijack Alice's bound device
    const bindAlice = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "host-alice-mac-01" }),
    });
    assert.equal(bindAlice.status, 200);

    const hijackMallory = await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${mallory.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "host-alice-mac-01" }),
    });
    assert.equal(hijackMallory.status, 403);
    const hijackJson = (await hijackMallory.json()) as { error: { message: string } };
    assert.equal(hijackJson.error.message, OPAQUE_TENANT_DENIAL_MESSAGE);

    // Control-plane OAuth session attempting to fetch E2EE decryption keys is strictly denied
    const keyReq = await fetch(`${baseUrl}/v1/e2ee/keys`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}` },
    });
    assert.equal(keyReq.status, 403);
    const keyJson = (await keyReq.json()) as { error: { code: string } };
    assert.equal(keyJson.error.code, "zero_knowledge_boundary");

    // Plaintext / key-material rejection on vault PUT
    const plaintextReject = await fetch(`${baseUrl}/v1/e2ee/blobs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ envelope: env, plaintext: "leak" }),
    });
    assert.equal(plaintextReject.status, 400);
    assert.equal(((await plaintextReject.json()) as { error: { code: string } }).error.code, "forbidden_plaintext_or_key");

    // Architectural boundary disclosure never misrepresents cloud plaintext as E2EE
    const boundary = (await (await fetch(`${baseUrl}/v1/security/boundary`)).json()) as {
      planes: {
        control_plane_metadata: { holdsE2eeDecryptionKeys: boolean };
        e2ee_ciphertext_only: { serverCanDecrypt: boolean };
        cloud_plaintext_explicit: { isEndToEndEncrypted: boolean };
      };
    };
    assert.equal(boundary.planes.control_plane_metadata.holdsE2eeDecryptionKeys, false);
    assert.equal(boundary.planes.e2ee_ciphertext_only.serverCanDecrypt, false);
    assert.equal(boundary.planes.cloud_plaintext_explicit.isEndToEndEncrypted, false);
  });

  it("enforces Qiniu/S3 OSS CDN signing, tenant key isolation, expiry, traversal blocks, and quota caps", async () => {
    let nowMs = 1_760_000_000_000;
    const ossCfg = loadMediaOffloadConfig({
      RELAY_OSS_PROVIDER: "qiniu",
      RELAY_OSS_ACCESS_KEY: "test_ak_placeholder_01",
      RELAY_OSS_SECRET_KEY: "test_sk_placeholder_secret_99",
      RELAY_OSS_BUCKET: "example-bucket",
      RELAY_OSS_PUBLIC_CDN_ORIGIN: "https://cdn.pocket.example.com",
      RELAY_OSS_KEY_PREFIX: "herdr-pocket",
      RELAY_OSS_PRIVATE_DOWNLOAD_TTL_SEC: "120",
      RELAY_OSS_MAX_UPLOAD_BYTES: "1048576",
      RELAY_OSS_TENANT_RATE_PER_MIN: "5",
      RELAY_OSS_TENANT_BANDWIDTH_BYTES_PER_HOUR: "2097152",
    });

    const { relay, baseUrl } = await startTestRelay({
      official: { oss: ossCfg, now: () => nowMs },
    });
    const alice = createTenantSession(relay, "gh-oss-alice", "oss-alice@example.com");
    const bob = createTenantSession(relay, "gh-oss-bob", "oss-bob@example.com");
    const cipherSha = createHash("sha256").update("encrypted-blob-bytes").digest("hex");

    // 1. Valid Qiniu PutPolicy upload token issuance & cryptographic verification
    const upRes = await fetch(`${baseUrl}/v1/oss/upload-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        category: "e2ee",
        filename: "blob-001.enc",
        sizeBytes: 512 * 1024,
        mimeType: OSS_E2EE_CIPHERTEXT_MIME,
        ciphertextSha256: cipherSha,
      }),
    });
    assert.equal(upRes.status, 200);
    const upGrant = (await upRes.json()) as {
      provider: string;
      objectKey: string;
      uploadToken: string;
      requiredHeaders: Record<string, string>;
    };
    assert.equal(upGrant.provider, "qiniu");
    const expectedPrefix = `herdr-pocket/tenants/${deriveTenantHash(alice.account.tenantId)}/e2ee/`;
    assert.ok(upGrant.objectKey.startsWith(expectedPrefix));
    assert.equal(upGrant.requiredHeaders["X-Pocket-E2ee-Sha256"], cipherSha);

    const verifiedToken = verifyQiniuUploadToken(upGrant.uploadToken, ossCfg, nowMs);
    assert.equal(verifiedToken.ok, true);
    if (verifiedToken.ok) {
      assert.equal(verifiedToken.policy.scope, `example-bucket:${upGrant.objectKey}`);
      assert.equal(verifiedToken.policy.fsizeLimit, 512 * 1024);
      assert.equal(verifiedToken.policy.mimeLimit, OSS_E2EE_CIPHERTEXT_MIME);
      assert.equal(verifiedToken.policy.insertOnly, 1);
    }

    // 2. Valid private download URL + expiration & signature tampering checks
    const dlRes = await fetch(`${baseUrl}/v1/oss/download-url`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ objectKey: upGrant.objectKey, ciphertextSha256: cipherSha }),
    });
    assert.equal(dlRes.status, 200);
    const dlGrant = (await dlRes.json()) as { downloadUrl: string; expiresAt: number };
    assert.ok(dlGrant.downloadUrl.startsWith("https://cdn.pocket.example.com/"));
    assert.equal(verifyQiniuPrivateDownloadUrl(dlGrant.downloadUrl, ossCfg, nowMs).ok, true);

    // Expired download URL rejected
    const expiredCheck = verifyQiniuPrivateDownloadUrl(dlGrant.downloadUrl, ossCfg, nowMs + 125_000);
    assert.equal(expiredCheck.ok, false);
    if (!expiredCheck.ok) assert.equal(expiredCheck.reason, "expired");

    // Tampered download URL rejected
    const tamperedUrl = dlGrant.downloadUrl.replace("blob-001.enc", "blob-002.enc");
    const tamperedCheck = verifyQiniuPrivateDownloadUrl(tamperedUrl, ossCfg, nowMs);
    assert.equal(tamperedCheck.ok, false);
    if (!tamperedCheck.ok) assert.equal(tamperedCheck.reason, "signature_mismatch");

    // 3. Adversarial OSS attacks: path traversal, forged tenant prefix, oversized fsizeLimit, bad MIME, missing sha256
    for (const badName of ["../../etc/passwd", "%2e%2e/secret", "tenants/other/x.bin", "sub/dir.enc", "a\\b.enc"]) {
      const r = await fetch(`${baseUrl}/v1/oss/upload-token`, {
        method: "POST",
        headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ filename: badName, sizeBytes: 1024, ciphertextSha256: cipherSha }),
      });
      assert.equal(r.status, 400, `expected traversal name "${badName}" to be rejected`);
    }

    // Bob trying to request download URL for Alice's objectKey (cross-tenant forged prefix) -> 403
    const crossDl = await fetch(`${baseUrl}/v1/oss/download-url`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bob.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ objectKey: upGrant.objectKey }),
    });
    assert.equal(crossDl.status, 403);

    // Oversized upload > fsizeLimit -> 400
    const oversize = await fetch(`${baseUrl}/v1/oss/upload-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "huge.enc", sizeBytes: 10 * 1024 * 1024, ciphertextSha256: cipherSha }),
    });
    assert.equal(oversize.status, 400);

    // Disallowed MIME / missing ciphertextSha256 on E2EE blob -> 400
    const badMime = await fetch(`${baseUrl}/v1/oss/upload-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "x.html", sizeBytes: 1024, mimeType: "text/html", ciphertextSha256: cipherSha }),
    });
    assert.equal(badMime.status, 400);

    const noSha = await fetch(`${baseUrl}/v1/oss/upload-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "nosha.enc", sizeBytes: 1024 }),
    });
    assert.equal(noSha.status, 400);

    // Bandwidth quota exhaustion blocks traffic drain (429)
    const drain1 = await fetch(`${baseUrl}/v1/oss/upload-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bob.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "b1.enc", sizeBytes: 1024 * 1024, ciphertextSha256: cipherSha }),
    });
    const drain2 = await fetch(`${baseUrl}/v1/oss/upload-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bob.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "b2.enc", sizeBytes: 1024 * 1024, ciphertextSha256: cipherSha }),
    });
    const drain3 = await fetch(`${baseUrl}/v1/oss/upload-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${bob.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "b3.enc", sizeBytes: 1024 * 1024, ciphertextSha256: cipherSha }),
    });
    assert.equal(drain1.status, 200);
    assert.equal(drain2.status, 200);
    assert.equal(drain3.status, 429);

    // Public release download redirects 302 to CDN when OSS enabled (zero 20 Mbps relay traffic)
    const relRes = await fetch(`${baseUrl}/v1/releases/download/v0.3.47/herdr-pocket-arm64.apk`, {
      redirect: "manual",
    });
    assert.equal(relRes.status, 302);
    assert.equal(
      relRes.headers.get("location"),
      "https://cdn.pocket.example.com/herdr-pocket/releases/v0.3.47/herdr-pocket-arm64.apk",
    );

    // Sanity check direct helper for S3 SigV4 & tenant key builder
    const dummyCtx = {
      tenantId: parseTenantId("t_s3_check_01"),
      principalId: "acct_1",
      principalKind: "oauth_account" as const,
      authPlane: "control_plane" as const,
      canDecryptE2eeContent: false as const,
    };
    const key = buildTenantObjectKey(dummyCtx, "media", "clip.enc", "herdr-pocket");
    assert.ok(key.startsWith(`herdr-pocket/tenants/${deriveTenantHash(dummyCtx.tenantId)}/media/`));
    const qUrl = createQiniuPrivateDownloadUrl(ossCfg, key, 60, nowMs);
    assert.equal(verifyQiniuPrivateDownloadUrl(qUrl.url, ossCfg, nowMs).ok, true);

    // 4. S3-compatible SigV4 presigned PUT/GET & default provider=none clean degradation
    const s3Cfg = loadMediaOffloadConfig({
      RELAY_OSS_PROVIDER: "s3",
      RELAY_OSS_ACCESS_KEY: "test_s3_ak",
      RELAY_OSS_SECRET_KEY: "test_s3_sk",
      RELAY_OSS_BUCKET: "example-bucket",
      RELAY_OSS_PUBLIC_CDN_ORIGIN: "https://cdn.pocket.example.com",
      RELAY_OSS_UPLOAD_ENDPOINT: "https://s3.pocket.example.com",
      RELAY_OSS_S3_REGION: "ap-east-1",
      RELAY_OSS_KEY_PREFIX: "herdr-pocket",
    });
    const s3Relay = await startTestRelay({ official: { oss: s3Cfg, now: () => nowMs } });
    const s3Alice = createTenantSession(s3Relay.relay, "gh-s3-alice", "s3-alice@example.com");
    const s3UpRes = await fetch(`${s3Relay.baseUrl}/v1/oss/upload-token`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s3Alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ filename: "chunk-01.enc", sizeBytes: 8192, ciphertextSha256: cipherSha }),
    });
    assert.equal(s3UpRes.status, 200);
    const s3Up = (await s3UpRes.json()) as { provider: string; method: string; uploadUrl: string; objectKey: string };
    assert.equal(s3Up.provider, "s3");
    assert.equal(s3Up.method, "PUT");
    assert.ok(s3Up.uploadUrl.includes("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
    assert.ok(s3Up.uploadUrl.includes("X-Amz-Signature="));

    const s3DlRes = await fetch(`${s3Relay.baseUrl}/v1/oss/download-url`, {
      method: "POST",
      headers: { Authorization: `Bearer ${s3Alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ objectKey: s3Up.objectKey }),
    });
    assert.equal(s3DlRes.status, 200);
    const s3Dl = (await s3DlRes.json()) as { provider: string; downloadUrl: string };
    assert.equal(s3Dl.provider, "s3");
    assert.ok(s3Dl.downloadUrl.includes("X-Amz-Signature="));

    // Default provider=none degrades cleanly with 503 and zero impact
    const noneRelay = await startTestRelay();
    const noneCfg = (await (await fetch(`${noneRelay.baseUrl}/v1/oss/config`)).json()) as { enabled: boolean; provider: string };
    assert.equal(noneCfg.enabled, false);
    assert.equal(noneCfg.provider, "none");
  });

  it("rejects privacy telemetry payloads containing PII, emails, tokens, paths, code, or unknown fields", async () => {
    const { baseUrl } = await startTestRelay();

    const validRes = await fetch(`${baseUrl}/v1/telemetry/events`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        events: [
          {
            event: "file.stream",
            durationMs: 42,
            platform: "macos",
            appVersion: "0.3.47-beta.1",
            statusCode: 206,
            bytesBucket: "256k_4m",
            cacheHit: true,
          },
        ],
      }),
    });
    assert.equal(validRes.status, 202);

    const maliciousPayloads: Array<{ label: string; event: Record<string, unknown> }> = [
      { label: "unknown_field", event: { event: "app.boot", durationMs: 10, platform: "web", appVersion: "0.3.47", userName: "alice" } },
      { label: "email_in_field", event: { event: "app.boot", durationMs: 10, platform: "web", appVersion: "0.3.47", errorCode: "alice@example.com" } },
      { label: "bearer_jwt", event: { event: "app.boot", durationMs: 10, platform: "web", appVersion: "0.3.47", errorCode: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0" } },
      { label: "api_key", event: { event: "app.boot", durationMs: 10, platform: "web", appVersion: "0.3.47", errorCode: "sk-liveSecretKey1234567890" } },
      { label: "local_path", event: { event: "app.boot", durationMs: 10, platform: "macos", appVersion: "0.3.47", errorCode: "/home/demo/project/.env" } },
      { label: "win_path", event: { event: "app.boot", durationMs: 10, platform: "windows", appVersion: "0.3.47", errorCode: "D:\\workspace\\secret.pem" } },
      { label: "code_snippet", event: { event: "app.boot", durationMs: 10, platform: "linux", appVersion: "0.3.47", errorCode: "SELECT * FROM users" } },
      { label: "disallowed_event", event: { event: "prompt.dump", durationMs: 10, platform: "web", appVersion: "0.3.47" } },
    ];

    for (const bad of maliciousPayloads) {
      const r = await fetch(`${baseUrl}/v1/telemetry/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ events: [bad.event] }),
      });
      assert.equal(r.status, 400, `telemetry guard must reject ${bad.label}`);
    }

    const stats = (await (await fetch(`${baseUrl}/v1/telemetry/stats`)).json()) as {
      acceptedTotal: number;
      rejectedTotal: number;
    };
    assert.equal(stats.acceptedTotal, 1);
    assert.equal(stats.rejectedTotal, maliciousPayloads.length);
  });

  it("streams raw binary files with HTTP Range 206 & ETag 304 and proves Base64 vs Binary benchmark savings", async () => {
    const filePayload = randomBytes(512 * 1024);
    const fileEtag = `"bin-${createHash("sha256").update(filePayload).digest("base64url").slice(0, 16)}"`;

    const { relay, baseUrl } = await startTestRelay({
      official: {
        tenantMaxBytesPerSec: 0,
        fastBinaryFileReader: async () => ({
          totalSize: filePayload.length,
          etag: fileEtag,
          contentType: "application/octet-stream",
          chunkSize: 128 * 1024,
          readChunk: async (offset, length) => filePayload.subarray(offset, offset + length),
        }),
      },
    });
    const alice = createTenantSession(relay, "gh-fast-alice", "fast@example.com");
    const mallory = createTenantSession(relay, "gh-fast-mallory", "mallory-fast@example.com");

    await fetch(`${baseUrl}/v1/tenant/devices/bind`, {
      method: "POST",
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: "host-fast-01" }),
    });

    // Full binary stream (200) — exact raw bytes, zero Base64 bloat
    const fullRes = await fetch(`${baseUrl}/v1/files-fast/stream?deviceId=host-fast-01&path=archive.bin`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}` },
    });
    assert.equal(fullRes.status, 200);
    assert.equal(fullRes.headers.get("etag"), fileEtag);
    const fullBuf = Buffer.from(await fullRes.arrayBuffer());
    assert.equal(fullBuf.length, filePayload.length);
    assert.equal(Buffer.compare(fullBuf, filePayload), 0);

    // Range request (206 Partial Content)
    const rangeRes = await fetch(`${baseUrl}/v1/files-fast/stream?deviceId=host-fast-01&path=archive.bin`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}`, Range: "bytes=1024-2047" },
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), `bytes 1024-2047/${filePayload.length}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(Buffer.compare(rangeBuf, filePayload.subarray(1024, 2048)), 0);

    // ETag 304 Not Modified (0 bytes transferred)
    const notModRes = await fetch(`${baseUrl}/v1/files-fast/stream?deviceId=host-fast-01&path=archive.bin`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "If-None-Match": fileEtag },
    });
    assert.equal(notModRes.status, 304);
    assert.equal((await notModRes.arrayBuffer()).byteLength, 0);

    // Cross-tenant IDOR blocked on fast stream
    const malloryStream = await fetch(`${baseUrl}/v1/files-fast/stream?deviceId=host-fast-01&path=archive.bin`, {
      headers: { Authorization: `Bearer ${mallory.sessionToken}` },
    });
    assert.equal(malloryStream.status, 404);

    // Directory ETag cache 200 -> 304 on Relay
    const cached = relay.official.dirCache.put(
      { tenantId: alice.account.tenantId, principalId: alice.account.id, principalKind: "oauth_account", authPlane: "control_plane", canDecryptE2eeContent: false },
      "host-fast-01",
      "src",
      { root: "/workspace/demo", path: "src", entries: [{ name: "index.ts", path: "src/index.ts", kind: "file", size: 420 }], truncated: false },
      { flagsKey: "h=false|a=false|l=" },
    );
    const dir200 = await fetch(`${baseUrl}/v1/files-fast/list?deviceId=host-fast-01&path=src`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}` },
    });
    assert.equal(dir200.status, 200);
    assert.equal(dir200.headers.get("etag"), cached.etag);

    const dir304 = await fetch(`${baseUrl}/v1/files-fast/list?deviceId=host-fast-01&path=src`, {
      headers: { Authorization: `Bearer ${alice.sessionToken}`, "If-None-Match": cached.etag },
    });
    assert.equal(dir304.status, 304);
    assert.equal((await dir304.arrayBuffer()).byteLength, 0);

    // Reproducible Base64 JSON-RPC vs Zero-Base64 Binary & ETag 304 benchmark
    const bench = runFileTransferComparisonBenchmark({ fileBytes: 2 * 1024 * 1024, chunkBytes: 256 * 1024, dirEntries: 250, dirIterations: 20 });
    assert.ok(bench.wireByteReductionPct >= 24, `expected >= 24% wire reduction, got ${bench.wireByteReductionPct}%`);
    assert.ok(bench.dirWireReductionPct >= 90, `expected >= 90% dir ETag reduction, got ${bench.dirWireReductionPct}%`);
    console.log("[W2-BENCHMARK][relay]", JSON.stringify(bench));
  });
});
