import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";
import {
  buildAssetUri,
  isAssetUriDescendantOrEqual,
  parseAssetUri,
  parseShareTtlMs,
  type AssetUri,
  type SharePrincipalUri,
} from "@herdr-pocket/protocol";
import {
  ShareAuthzError,
  ShareAuthzStore,
  compileCaslRules,
  evaluateCedarDecision,
  validateCedarPolicies,
} from "../src/shareAuthz/index.ts";

describe("Relay Cedar WASM ShareAuthz", () => {
  it("validates 5-tier AssetUri parsing and descendant hierarchy", () => {
    const dev = buildAssetUri({ serverId: "srv_local", accountId: "default", deviceId: "dev_studio" });
    const space = buildAssetUri({ serverId: "srv_local", accountId: "default", deviceId: "dev_studio", spaceId: "space_secrets" });
    const agent = buildAssetUri({ serverId: "srv_local", accountId: "default", deviceId: "dev_studio", spaceId: "space_secrets", agentId: "ag_ops" });
    const asst = buildAssetUri({ serverId: "srv_local", accountId: "default", assistantId: "main" });

    assert.equal(parseAssetUri(dev).kind, "device");
    assert.equal(parseAssetUri(space).kind, "space");
    assert.equal(parseAssetUri(agent).kind, "agent");
    assert.equal(parseAssetUri(asst).kind, "assistant");
    assert.equal(isAssetUriDescendantOrEqual(agent, dev), true);
    assert.equal(isAssetUriDescendantOrEqual(agent, space), true);
    assert.equal(isAssetUriDescendantOrEqual(dev, space), false);
    assert.throws(() => parseAssetUri("asset://srv_local/../evil"));
  });

  it("enforces forbid-always-wins even when permit is created AFTER forbid", () => {
    const db = new DatabaseSync(":memory:");
    const store = new ShareAuthzStore(db);
    const devUri = "asset://srv_local/default/dev_studio" as AssetUri;
    const workAgent = "asset://srv_local/default/dev_studio/space_work/ag_builder" as AssetUri;
    const secretSpace = "asset://srv_local/default/dev_studio/space_secrets" as AssetUri;
    const secretAgent = "asset://srv_local/default/dev_studio/space_secrets/ag_ops" as AssetUri;
    const bob = "srv_official:acct_bob";
    const now = Date.UTC(2027, 0, 1, 12, 0, 0);

    // Deliberately insert forbid FIRST, then broad parent permit AFTER.
    const denyOut = store.createDeny({
      ownerPrincipal: "srv_local:default",
      granteePrincipal: bob,
      resourceUri: secretSpace,
      reason: "confidential",
      nowMs: now,
    });
    const grantOut = store.createGrant({
      ownerPrincipal: "srv_local:default",
      granteePrincipal: bob,
      resourceUri: devUri,
      role: "collaborate",
      redactionProfile: "masked_secrets",
      expiresAtMs: now + 24 * 3_600_000,
      nowMs: now,
    });

    const allowRes = store.explain({ resourceUri: workAgent, principal: bob, action: "agent.chat", nowMs: now + 1000 });
    assert.equal(allowRes.decision, "ALLOW");
    assert.equal(allowRes.redactionProfile, "masked_secrets");
    assert.ok(allowRes.matchedPolicyIds.includes(grantOut.grant.grantId));
    assert.ok(allowRes.deniedFields.includes("apiKeys"));
    assert.ok(allowRes.caslRules.some((r) => r.inverted === true && r.fields?.includes("apiKeys")));

    const denyRes = store.explain({ resourceUri: secretAgent, principal: bob, action: "agent.observe", nowMs: now + 1000 });
    assert.equal(denyRes.decision, "DENY");
    assert.equal(denyRes.blockedByUri, secretSpace);
    assert.ok(denyRes.matchedPolicyIds.includes(denyOut.denyGrant.grantId));
    assert.ok(denyRes.caslRules.some((r) => r.inverted === true && !r.fields));

    // Action outside role (`operate` on `collaborate` grant) is denied.
    const opRes = store.explain({ resourceUri: workAgent, principal: bob, action: "agent.operate", nowMs: now + 1000 });
    assert.equal(opRes.decision, "DENY");
    db.close();
  });

  it("blocks access after Cedar datetime TTL expiry", () => {
    const db = new DatabaseSync(":memory:");
    const store = new ShareAuthzStore(db);
    const now = Date.UTC(2027, 0, 1, 0, 0, 0);
    const expiresAtMs = parseShareTtlMs("1h", now)!;

    store.createGrant({
      ownerPrincipal: "srv_local:default",
      granteePrincipal: "srv_official:acct_bob",
      resourceUri: "asset://srv_local/default/dev_studio",
      role: "observe",
      redactionProfile: "summary_only",
      expiresAtMs,
      nowMs: now,
    });

    const before = store.explain({
      resourceUri: "asset://srv_local/default/dev_studio/space_work",
      principal: "srv_official:acct_bob",
      action: "agent.observe",
      nowMs: expiresAtMs - 1000,
    });
    assert.equal(before.decision, "ALLOW");
    assert.equal(before.redactionProfile, "summary_only");

    const after = store.explain({
      resourceUri: "asset://srv_local/default/dev_studio/space_work",
      principal: "srv_official:acct_bob",
      action: "agent.observe",
      nowMs: expiresAtMs + 1000,
    });
    assert.equal(after.decision, "DENY");
    db.close();
  });

  it("performs atomic revocation with epoch increment, envelope cleanup, and audit log", () => {
    const db = new DatabaseSync(":memory:");
    const store = new ShareAuthzStore(db);
    const now = Date.UTC(2027, 0, 1, 0, 0, 0);
    const devUri = "asset://srv_local/default/dev_studio" as AssetUri;
    const { grant, revocationEpoch: ep1 } = store.createGrant({
      ownerPrincipal: "srv_local:default",
      granteePrincipal: "srv_official:acct_bob",
      resourceUri: devUri,
      role: "observe",
      redactionProfile: "masked_secrets",
      nowMs: now,
    });

    // Reject plaintext key fields at zero-knowledge boundary.
    assert.throws(
      () =>
        store.storeKeyEnvelope({
          version: 1,
          grantId: grant.grantId,
          resourceUri: devUri,
          keyEpoch: 1,
          granteeDeviceId: "dev_bob",
          granteeDhPublicKey: "pub",
          granterSignPublicKey: "sigpub",
          ephemeralDhPublicKey: "eph",
          nonce: "n",
          ciphertext: "ct",
          aad: "aad",
          signature: "sig",
          nodeDek: "PLAINTEXT_MUST_BE_REJECTED",
        }),
      (err: unknown) => err instanceof ShareAuthzError && err.code === "forbidden_plaintext_key",
    );

    store.storeKeyEnvelope({
      version: 1,
      grantId: grant.grantId,
      resourceUri: devUri,
      keyEpoch: 1,
      granteeDeviceId: "dev_bob",
      granteeDhPublicKey: "pub",
      granterSignPublicKey: "sigpub",
      ephemeralDhPublicKey: "eph",
      nonce: "n",
      ciphertext: "ct",
      aad: "aad",
      signature: "sig",
    });

    const rev = store.revokeGrant({
      grantId: grant.grantId,
      actorPrincipal: "srv_local:default",
      rotateKeys: true,
      nowMs: now + 5000,
    });
    assert.equal(rev.revocationEpoch, ep1 + 1);
    assert.equal(rev.deletedEnvelopes, 1);
    assert.ok(rev.rotatedResources.includes(devUri));
    assert.equal(store.listEnvelopesForDevice("dev_bob").length, 0);

    const explainAfter = store.explain({
      resourceUri: devUri,
      principal: "srv_official:acct_bob",
      action: "asset.view",
      nowMs: now + 6000,
    });
    assert.equal(explainAfter.decision, "DENY");

    const audit = store.queryAudit({ grantId: grant.grantId });
    assert.ok(audit.some((a) => a.eventKind === "grant"));
    assert.ok(audit.some((a) => a.eventKind === "revoke"));
    assert.ok(audit.some((a) => a.eventKind === "rotate_keys"));
    db.close();
  });

  it("rejects invalid Cedar policies via strict schema validation & compiles batch CASL snapshots", () => {
    const bad = validateCedarPolicies({ bad_1: `permit(principal == Atmamis::UnknownType::"x", action, resource);` });
    assert.equal(bad.ok, false);

    const outcome = evaluateCedarDecision({
      grants: [],
      principal: "srv_official:acct_bob" as SharePrincipalUri,
      action: "agent.observe",
      resourceUri: "asset://srv_local/default/dev_studio" as AssetUri,
      currentRevocationEpoch: 1,
    });
    const rules = compileCaslRules([
      { resourceUri: "asset://srv_local/default/dev_studio" as AssetUri, action: "agent.observe", outcome },
    ]);
    assert.equal(rules[0]?.inverted, true);
  });
});
