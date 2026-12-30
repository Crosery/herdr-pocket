import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { sealE2eeEnvelope } from "@herdr-pocket/protocol";
import { OAuthAccountsService, computePkceS256Challenge } from "../src/oauthAccounts.ts";
import { OAuthStore } from "../src/oauthStore.ts";
import { MediaOffloadService } from "../src/mediaOffload.ts";
import { E2eeVaultStore } from "../src/e2eeVault.ts";
import { parseTenantId, type TenantContext } from "../src/tenantIsolation.ts";
import { computeSemanticOverlap, extractDistinctiveIdentifiers } from "../src/assistant/memoryPolicy.ts";
import { MemoryDismissals } from "../src/assistant/memoryDismissals.ts";
import { buildSplitUserMemoryPrompt } from "../src/assistant/promptCompiler.ts";
import { createDeltaBuffer } from "../src/assistant/deltaBuffer.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe("Batch 3 P1: OAuth SQLite State, S3 SigV4, E2EE Vault, Memory V3 & Streaming DeltaBuffer", () => {
  it("#9: OAuth client_redirect_uri persists across SQLite reopen and rejects query-param override", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-t077-oauth-state-"));
    const dbPath = join(dir, "oauth.db");
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const expectedChallenges = new Map<string, string>();
    const config = {
      allowedRedirectUris: [],
      allowLoopbackRedirect: true,
      sessionTtlSec: 3600,
      stateTtlMs: 600_000,
      github: {
        clientId: "gh-id",
        clientSecret: "gh-sec",
        authorizeUrl: "https://auth.example.com/authorize",
        tokenUrl: "https://auth.example.com/token",
        userUrl: "https://auth.example.com/user",
        emailsUrl: "https://auth.example.com/emails",
      },
    };
    const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = String(input);
      if (u.includes("access_token") || u.includes("/token")) {
        const rawBody = String(init?.body ?? "");
        let code = "";
        let verifier = "";
        if (rawBody.trim().startsWith("{")) {
          const parsed = JSON.parse(rawBody) as { code?: string; code_verifier?: string };
          code = parsed.code ?? "";
          verifier = parsed.code_verifier ?? "";
        } else {
          const params = new URLSearchParams(rawBody);
          code = params.get("code") ?? "";
          verifier = params.get("code_verifier") ?? "";
        }
        const exp = expectedChallenges.get(code);
        if (!exp || computePkceS256Challenge(verifier) !== exp) {
          return new Response(JSON.stringify({ error: "pkce_failed" }), { status: 400 });
        }
        return new Response(JSON.stringify({ access_token: "tok" }), { status: 200 });
      }
      if (u.includes("/emails")) {
        return new Response(JSON.stringify([{ email: "dev@example.com", primary: true, verified: true }]), { status: 200 });
      }
      return new Response(JSON.stringify({ id: 42, login: "dev", name: "Dev" }), { status: 200 });
    }) as typeof fetch;

    const db1 = new DatabaseSync(dbPath);
    const svc1 = new OAuthAccountsService({
      store: new OAuthStore(db1),
      config,
      getPublicUrl: () => "https://pocket.example.com",
      fetchImpl: mockFetch,
    });
    const started1 = svc1.startAuthorization("github", { clientRedirectUri: "atmamis://auth/callback" });
    const u1 = new URL(started1.authorizeUrl);
    const state1 = u1.searchParams.get("state")!;
    expectedChallenges.set("c1", u1.searchParams.get("code_challenge")!);
    db1.close();

    // Reopen fresh DB & service (simulates Relay restart between /start and /callback!)
    const db2 = new DatabaseSync(dbPath);
    cleanups.push(() => db2.close());
    const svc2 = new OAuthAccountsService({
      store: new OAuthStore(db2),
      config,
      getPublicUrl: () => "https://pocket.example.com",
      fetchImpl: mockFetch,
    });

    // Tampering with query clientRedirectUri when state bound atmamis://auth/callback MUST throw 400
    await assert.rejects(
      svc2.completeCallback("github", {
        code: "c1",
        state: state1,
        clientRedirectUriCheck: "http://127.0.0.1:43210/auth/callback",
      }),
      /redirect|mismatch|不一致/i,
    );

    // Legitimate callback without override completes using persisted SQLite target `atmamis://auth/callback`
    const started2 = svc2.startAuthorization("github", { clientRedirectUri: "atmamis://auth/callback" });
    const u2 = new URL(started2.authorizeUrl);
    const state2 = u2.searchParams.get("state")!;
    expectedChallenges.set("c2", u2.searchParams.get("code_challenge")!);
    const completed = await svc2.completeCallback("github", { code: "c2", state: state2 });
    assert.equal(completed.clientRedirectUri, "atmamis://auth/callback");
  });

  it("#10a + #10b: S3 SigV4 presigned PUT signs content-length & content-type; E2EE Vault handles conflict 409 and accurate quota on overwrite", () => {
    const media = new MediaOffloadService({
      provider: "s3",
      bucket: "pocket-media",
      s3Region: "us-east-1",
      accessKey: "AKIAEXAMPLE0001",
      secretKey: "secret-example-key-value",
      uploadEndpoint: "https://s3.example.com",
      publicCdnOrigin: "https://cdn.example.com",
      maxUploadBytes: 10 * 1024 * 1024,
      uploadTokenTtlSec: 300,
      privateDownloadTtlSec: 300,
      keyPrefix: "t077",
      tenantRateLimitPerMin: 60,
      tenantBandwidthBytesPerHour: 100 * 1024 * 1024,
    });
    const mediaCtx: TenantContext = {
      tenantId: parseTenantId("tenant-1"),
      principalId: "dev-1",
      principalKind: "device",
      authPlane: "control_plane",
      canDecryptE2eeContent: false,
    };
    const grant = media.issueUploadGrant(
      mediaCtx,
      {
        category: "attachments",
        filename: "img.bin",
        mimeType: "application/octet-stream",
        sizeBytes: 2048,
        ciphertextSha256: "a".repeat(64),
      },
    );
    const parsedUrl = new URL(grant.uploadUrl);
    assert.equal(parsedUrl.searchParams.get("X-Amz-SignedHeaders"), "content-length;content-type;host");
    assert.equal(grant.requiredHeaders["Content-Length"], "2048");
    assert.equal(grant.requiredHeaders["Content-Type"], "application/octet-stream");

    const dir = mkdtempSync(join(tmpdir(), "hp-t077-vault-"));
    const db = new DatabaseSync(join(dir, "vault.db"));
    cleanups.push(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const vault = new E2eeVaultStore(db, { maxTenantQuotaBytes: 600 });
    const ctx: TenantContext = {
      tenantId: parseTenantId("tenant-vault-1"),
      principalId: "dev-1",
      principalKind: "device",
      authPlane: "control_plane",
      canDecryptE2eeContent: false,
    };
    const masterKey = new Uint8Array(32).fill(7);

    const makeEnvelope = (resourceId: string, bytes: number) => ({
      envelope: sealE2eeEnvelope({
        masterKey,
        tenantId: ctx.tenantId,
        resourceKind: "memory",
        resourceId,
        keyVersion: 1,
        plaintext: new Uint8Array(bytes).fill(2),
      }),
    });

    // Put blob 1 (240 bytes -> sealed ~256 bytes, under 600B tenant quota)
    const put1 = vault.putBlob(ctx, makeEnvelope("note-1", 240), { blobId: "blob_alpha_01" });
    assert.equal(put1.id, "blob_alpha_01");

    // Overwriting same (tenantId, resourceKind, resourceId, blobId) with 260 bytes (240+260+overhead > 600 if double-counted!) must succeed!
    const put2 = vault.putBlob(ctx, makeEnvelope("note-1", 260), { blobId: "blob_alpha_01" });
    assert.equal(put2.id, "blob_alpha_01");
    assert.ok(put2.ciphertextBytes > 0);

    // Reusing blobId on a DIFFERENT resourceId must throw structured 409 conflict (not 500 SQLITE_CONSTRAINT)
    assert.throws(
      () => vault.putBlob(ctx, makeEnvelope("note-2", 16), { blobId: "blob_alpha_01" }),
      (err: unknown) => (err as { status?: number })?.status === 409,
    );
  });

  it("#11: Memory V3 preserves negation polarity & bare numbers, skips dismissal on supersede, and isolates promptCompiler cache & structured budget", () => {
    const ids = extractDistinctiveIdentifiers("本地网关跑在 8080 端口");
    assert.ok(ids.has("8080"), "bare port number 8080 must be extracted as distinctive identifier");
    const polarityOverlap = computeSemanticOverlap("不要使用 8080 端口", "请使用 8080 端口");
    assert.equal(polarityOverlap.jaccard, 0, "opposite polarity must not merge");
    assert.equal(polarityOverlap.conflictingIdentifiers, true);
    const portOverlap = computeSemanticOverlap("网关端口 8080", "网关端口 9090");
    assert.equal(portOverlap.jaccard, 0, "different bare numbers must not merge");
    assert.equal(portOverlap.conflictingIdentifiers, true);

    const dir = mkdtempSync(join(tmpdir(), "hp-t077-mem-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(join(dir, "relay.db.key"));
    cleanups.push(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const dismissals = new MemoryDismissals(store.database(), sealer);
    dismissals.remember("不要在周五晚上自动部署", "global", Date.now());
    // Opposite polarity fact MUST NOT be blocked by dismissal of the negated rule!
    assert.doesNotThrow(() => dismissals.admit("要在周五晚上自动部署", "global", false));
    assert.throws(() => dismissals.admit("不要在周五晚上自动部署", "global", false));

    // memoryStore.update() archiving/updating metadata on an existing node must NOT throw 409 on dismissal
    const mesh = store.memoryMesh(sealer, { now: () => Date.now() });
    const created = mesh.create({ fact: "测试环境使用 8081 端口", category: "rules", topicKey: "rule:port" });
    const superseded = mesh.update(created.node.id, { validity: "historical", summary: "已由新端口替代" });
    assert.equal(superseded.node.validity, "historical");

    // promptCompiler preserves structuredMemory + boundaryLine within budget and isolates non-global scope cache
    const structured = store.structuredMemory(sealer, { now: () => Date.now() });
    structured.upsertOwnerRule({ key: "no-drop-prod", content: "严格禁止在生产直接 drop table" });

    const nonGlobal = buildSplitUserMemoryPrompt({
      memoryMesh: mesh,
      nowMs: Date.now(),
      currentQuery: "端口",
      recordRecall: false,
      scopes: ["project:alpha"],
      structuredMemory: structured,
      onTelemetry: () => {},
    });
    assert.match(nonGlobal.stableCoreBlock, /严格禁止在生产直接 drop table/);

    // Non-global cache MUST NOT poison a subsequent global-scope call
    mesh.create({ fact: "全局偏好：回复使用简体中文", category: "preference", scope: "global", authority: "owner", pinned: true });
    const globalRes = buildSplitUserMemoryPrompt({
      memoryMesh: mesh,
      nowMs: Date.now(),
      currentQuery: "偏好",
      recordRecall: false,
      scopes: ["global"],
      cachedCore: nonGlobal.nextCache,
      structuredMemory: structured,
      onTelemetry: () => {},
    });
    assert.match(globalRes.stableCoreBlock, /简体中文/);
    assert.match(globalRes.stableCoreBlock, /严格禁止在生产直接 drop table/);
  });

  it("#12d: DeltaBuffer emits initial snapshot before delta when thinking arrives first and clean snapshot on resetRoundText", () => {
    const events: string[] = [];
    let nowMs = 1_000;
    const buf = createDeltaBuffer({
      itemId: "draft_t077",
      now: () => nowMs,
      onSnapshot: (snap) => events.push(`snap:text=${snap.text}:think=${snap.thinking ?? ""}`),
      onDelta: (d) => events.push(`delta:text=${d.textDelta ?? ""}:think=${d.thinkingDelta ?? ""}`),
    });

    // Thinking arrives BEFORE any visible text -> initial snapshot MUST precede delta!
    buf.pushThinking("先分析一下");
    assert.ok(events.length >= 2);
    assert.ok(events[0]!.startsWith("snap:"), `expected initial snapshot first, got ${events[0]}`);
    assert.ok(events[1]!.startsWith("delta:"), `expected delta second, got ${events[1]}`);

    buf.pushText("第一轮草稿");
    events.length = 0;

    // Multi-round resetRoundText -> next visible text emits clean snapshot replacing round 0 without concatenating
    buf.resetRoundText();
    nowMs += 500;
    buf.pushText("第二轮最终结论");
    assert.equal(events[0], "snap:text=第二轮最终结论:think=先分析一下");
    buf.dispose();
  });
});
