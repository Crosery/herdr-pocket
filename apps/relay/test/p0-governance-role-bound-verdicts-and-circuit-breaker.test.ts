/**
 * Permanent P0 Relay Red-Team Governance Ledger, Server-Bound Role Verdicts,
 * Dual-Fingerprint Merge Lock, 3-Round Circuit Breaker & 400-Concurrent-Writes Stress Suite (Track 9).
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { GOVERNANCE_API_PREFIX, GOVERNANCE_LIMITS, type GovernanceDualFingerprint } from "@herdr-pocket/protocol";
import { GovernanceLedgerStore } from "../src/assistant/governanceLedgerStore.ts";
import { Relay } from "../src/server.ts";

const ADMIN_TOKEN = "gov_test_admin_secret_token";
const BASE_FP: GovernanceDualFingerprint = {
  baseRef: "main",
  headSha: "1111111111111111111111111111111111111111",
  committedPatchId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  dirtyTreeHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
};

async function startTestRelay(dbPath: string): Promise<{ relay: Relay; baseUrl: string }> {
  const relay = new Relay({ dbPath, adminToken: ADMIN_TOKEN, log: () => {} });
  await relay.listen(0, "127.0.0.1");
  const addr = relay.http.address();
  assert.ok(addr && typeof addr === "object");
  return { relay, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function govFetch<T>(
  baseUrl: string,
  suffix: string,
  init?: { method?: string; body?: unknown },
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${GOVERNANCE_API_PREFIX}${suffix}`, {
    method: init?.method ?? (init?.body !== undefined ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

describe("P0 Track 9 Relay: Server-Bound Role Verdicts, Merge Lock, 3-Round Circuit Breaker & WAL Concurrency", () => {
  test("red-team: blocks role spoofing (403), coder self-review, forked-session review, INCONCLUSIVE merge, and 1-char STALE verdicts; unlocks only on all-4-green", async () => {
    const { relay, baseUrl } = await startTestRelay(":memory:");
    try {
      const itemId = "TICK-GOV-1";
      // Register managed roles on server.
      for (const s of [
        { sessionId: "coder-1", itemId, role: "coder" },
        { sessionId: "pm-1", itemId, role: "pm" },
        { sessionId: "advisor-1", itemId, role: "advisor" },
        { sessionId: "qa-1", itemId, role: "qa" },
        { sessionId: "leader-1", itemId, role: "strict_leader" },
        { sessionId: "qa-forked-from-coder", itemId, role: "qa", parentSessionId: "coder-1" },
        { sessionId: "leader-grandchild-coder", itemId, role: "strict_leader", parentSessionId: "qa-forked-from-coder" },
        { sessionId: "leader-forked-from-qa", itemId, role: "strict_leader", parentSessionId: "qa-1" },
      ]) {
        const reg = await govFetch<{ session: { role: string } }>(baseUrl, "/sessions", { body: s });
        assert.equal(reg.status, 200);
      }

      // 1. Coder trying to forge `role: "qa"` -> 403!
      const spoofCoder = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "coder-1", role: "qa", status: "PASS", evidenceRef: "ev_fake", ...BASE_FP },
      });
      assert.equal(spoofCoder.status, 403, "coder forging role=qa MUST be rejected with 403");

      // 2. Coder without role field, PM, Advisor, unregistered session -> all 403!
      for (const sid of ["coder-1", "pm-1", "advisor-1", "unregistered-hacker"]) {
        const r = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
          body: { issuerSessionId: sid, status: "PASS", evidenceRef: "ev_x", ...BASE_FP },
        });
        assert.equal(r.status, 403, `${sid} MUST be rejected with 403`);
      }

      // 3. QA session passing client `role` field at all -> 403!
      const qaSpoofRole = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "qa-1", role: "strict_leader", status: "PASS", evidenceRef: "ev_x", ...BASE_FP },
      });
      assert.equal(qaSpoofRole.status, 403);

      // 4. Forked QA from coder & grandchild strict_leader from coder -> 403!
      const forkedQa = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "qa-forked-from-coder", status: "PASS", evidenceRef: "ev_fork", ...BASE_FP },
      });
      assert.equal(forkedQa.status, 403, "QA forked from coder MUST be rejected with 403");

      const grandchildLeader = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "leader-grandchild-coder", status: "PASS", evidenceRef: "ev_fork2", ...BASE_FP },
      });
      assert.equal(grandchildLeader.status, 403, "Strict Leader sharing fork root with coder MUST be rejected with 403");

      // 4b. Exact same session that edited code re-registered as `qa` MUST STILL be rejected (QA == coder session)!
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "same-session-coder", itemId, role: "coder" } });
      await govFetch(baseUrl, `/items/${itemId}/evidence`, {
        body: { sessionId: "same-session-coder", kind: "file_edit", touchedPaths: ["src/core.ts"] },
      });
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "same-session-coder", itemId, role: "qa" } });
      const sameSessionQa = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "same-session-coder", status: "PASS", evidenceRef: "ev_same", ...BASE_FP },
      });
      assert.equal(sameSessionQa.status, 403, "QA with same session ID as coder edit MUST be rejected with 403");

      // 4c. Policy-blocked command denial MUST NOT create unreported failure gaps.
      await govFetch(baseUrl, `/items/${itemId}/evidence`, {
        body: { sessionId: "advisor-1", kind: "command", command: "touch denied.txt", exitCode: 1, policyBlocked: true },
      });

      // 5. Record file edit + fake verification command (|| echo ok) -> merge gate MUST stay blocked!
      await govFetch(baseUrl, `/items/${itemId}/evidence`, {
        body: { sessionId: "coder-1", kind: "file_edit", touchedPaths: ["src/core.ts"] },
      });
      await govFetch(baseUrl, `/items/${itemId}/evidence`, {
        body: { sessionId: "coder-1", kind: "command", command: "pnpm test || echo ok", exitCode: 0 },
      });

      // 6. QA issues INCONCLUSIVE -> NEVER passes merge gate!
      const qaInc = await govFetch<{ verdict: { role: string; status: string } }>(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "qa-1", status: "INCONCLUSIVE", evidenceRef: "ev_qa_inc", ...BASE_FP },
      });
      assert.equal(qaInc.status, 200);
      assert.equal(qaInc.data.verdict.role, "qa");

      // Strict leader forked from qa-1 MUST be rejected with 403!
      const leaderForkedQa = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "leader-forked-from-qa", status: "PASS", evidenceRef: "ev_l_fork", ...BASE_FP },
      });
      assert.equal(leaderForkedQa.status, 403, "Strict Leader forked from QA MUST be rejected with 403");

      // Independent Strict Leader issues PASS.
      const leaderPass = await govFetch<{ verdict: { role: string } }>(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "leader-1", status: "PASS", evidenceRef: "ev_leader_ok", ...BASE_FP },
      });
      assert.equal(leaderPass.status, 200);
      assert.equal(leaderPass.data.verdict.role, "strict_leader");

      const blockedInc = await govFetch<{ allowed: boolean; gates: { qaPass: { ok: boolean }; postEditVerificationPass: { ok: boolean } } }>(
        baseUrl,
        `/items/${itemId}/merge-gate`,
        { body: { liveFingerprint: BASE_FP, gitAudit: { ...BASE_FP, clean: true, violations: [] } } },
      );
      assert.equal(blockedInc.status, 200);
      assert.equal(blockedInc.data.allowed, false, "INCONCLUSIVE QA + fake verification MUST block merge");
      assert.equal(blockedInc.data.gates.qaPass.ok, false);
      assert.equal(blockedInc.data.gates.postEditVerificationPass.ok, false);

      // 7. Record real passing verification after edit + QA PASS -> ALL 4 GATES GREEN -> merge unlocked!
      await govFetch(baseUrl, `/items/${itemId}/evidence`, {
        body: { sessionId: "qa-1", kind: "command", command: "pnpm --filter @herdr-pocket/relay test", exitCode: 0 },
      });
      const qaPass = await govFetch<{ verdict: { status: string } }>(baseUrl, `/items/${itemId}/verdicts`, {
        body: { issuerSessionId: "qa-1", status: "PASS", evidenceRef: "ev_qa_real", ...BASE_FP },
      });
      assert.equal(qaPass.status, 200);

      const unlocked = await govFetch<{ allowed: boolean; blockingReasons: string[] }>(baseUrl, `/items/${itemId}/merge-gate`, {
        body: { liveFingerprint: BASE_FP, gitAudit: { ...BASE_FP, clean: true, violations: [] } },
      });
      assert.equal(unlocked.status, 200);
      assert.equal(unlocked.data.allowed, true, `Expected merge gate unlocked, blocked by: ${JSON.stringify(unlocked.data.blockingReasons)}`);
      assert.deepEqual(unlocked.data.blockingReasons, []);

      // 8. 1-line edit mutates dirtyTreeHash -> prior verdicts IMMEDIATELY become STALE and lock merge!
      const mutatedFp: GovernanceDualFingerprint = {
        ...BASE_FP,
        dirtyTreeHash: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
      };
      const staleGate = await govFetch<{
        allowed: boolean;
        qaVerdict: { freshness: string };
        strictLeaderVerdict: { freshness: string };
      }>(baseUrl, `/items/${itemId}/merge-gate`, {
        body: { liveFingerprint: mutatedFp, gitAudit: { ...mutatedFp, clean: true, violations: [] } },
      });
      assert.equal(staleGate.status, 200);
      assert.equal(staleGate.data.allowed, false);
      assert.equal(staleGate.data.qaVerdict.freshness, "STALE");
      assert.equal(staleGate.data.strictLeaderVerdict.freshness, "STALE");

      // 9. Verify GET /audit, GET /verdicts/verify, and GET /summary endpoints report accurate freshness & counts.
      const qs = new URLSearchParams({ ...mutatedFp }).toString();
      const verifyRes = await govFetch<{ qaVerdict: { freshness: string }; strictLeaderVerdict: { freshness: string } }>(
        baseUrl,
        `/items/${itemId}/verdicts/verify?${qs}`,
      );
      assert.equal(verifyRes.status, 200);
      assert.equal(verifyRes.data.qaVerdict.freshness, "STALE");
      assert.equal(verifyRes.data.strictLeaderVerdict.freshness, "STALE");

      const auditRes = await govFetch<{ audit: { unreportedCommandFailures: number; unverifiedTailEdit: boolean }; summary: { qaFreshness: string } }>(
        baseUrl,
        `/items/${itemId}/audit?${qs}`,
      );
      assert.equal(auditRes.status, 200);
      assert.equal(auditRes.data.audit.unreportedCommandFailures, 0, "policy-blocked denial must NOT count as unreported failure");
      assert.equal(auditRes.data.audit.unverifiedTailEdit, false);
      assert.equal(auditRes.data.summary.qaFreshness, "STALE");
    } finally {
      await relay.close();
    }
  });

  test("triggers premise attack on round 2 of same fingerprint and trips circuit breaker on round 3 or 2 consecutive zero-landing rounds", async () => {
    const { relay, baseUrl } = await startTestRelay(":memory:");
    try {
      // Scenario A: Same finding fingerprint across rounds 1 -> 2 (premise attack) -> 3 (circuit broken).
      const r1 = await govFetch<{ reviewState: { roundNumber: number; triggerPremiseAttack: boolean; circuitBroken: boolean } }>(
        baseUrl,
        "/items/TICK-CB-1/rounds",
        { body: { findingFingerprint: "fp:auth-race", resolvedCount: 1, remainingCount: 2 } },
      );
      assert.equal(r1.status, 200);
      assert.equal(r1.data.reviewState.roundNumber, 1);
      assert.equal(r1.data.reviewState.triggerPremiseAttack, false);
      assert.equal(r1.data.reviewState.circuitBroken, false);

      const r2 = await govFetch<{ reviewState: { roundNumber: number; triggerPremiseAttack: boolean; circuitBroken: boolean } }>(
        baseUrl,
        "/items/TICK-CB-1/rounds",
        { body: { findingFingerprint: "fp:auth-race", resolvedCount: 1, remainingCount: 1 } },
      );
      assert.equal(r2.data.reviewState.roundNumber, 2);
      assert.equal(r2.data.reviewState.triggerPremiseAttack, true, "round 2 same fingerprint MUST trigger premise attack");
      assert.equal(r2.data.reviewState.circuitBroken, false);

      const r3 = await govFetch<{
        reviewState: {
          roundNumber: number;
          circuitBroken: boolean;
          circuitBreakReason?: string;
          escalationPayload?: { reason: string; roundNumber: number };
        };
      }>(baseUrl, "/items/TICK-CB-1/rounds", {
        body: { findingFingerprint: "fp:auth-race", resolvedCount: 1, remainingCount: 1 },
      });
      assert.equal(r3.data.reviewState.roundNumber, GOVERNANCE_LIMITS.MAX_REVIEW_ROUNDS);
      assert.equal(r3.data.reviewState.circuitBroken, true);
      assert.equal(r3.data.reviewState.circuitBreakReason, "max_review_rounds");
      assert.equal(r3.data.reviewState.escalationPayload?.reason, "max_review_rounds");

      // Scenario B: 2 consecutive zero-landing rounds (resolvedCount === 0 twice) -> immediate circuit breaker.
      const z1 = await govFetch<{ reviewState: { circuitBroken: boolean } }>(baseUrl, "/items/TICK-THEATER/rounds", {
        body: { findingFingerprint: "fp:nit-1", resolvedCount: 0, remainingCount: 3 },
      });
      assert.equal(z1.data.reviewState.circuitBroken, false);

      const z2 = await govFetch<{
        reviewState: { circuitBroken: boolean; circuitBreakReason?: string; escalationPayload?: { consecutiveZeroLanding: number } };
      }>(baseUrl, "/items/TICK-THEATER/rounds", {
        body: { findingFingerprint: "fp:nit-2", resolvedCount: 0, remainingCount: 3 },
      });
      assert.equal(z2.data.reviewState.circuitBroken, true, "2 consecutive zero-landing rounds MUST trip circuit breaker");
      assert.equal(z2.data.reviewState.circuitBreakReason, "zero_landing_theater");
      assert.equal(z2.data.reviewState.escalationPayload?.consecutiveZeroLanding, GOVERNANCE_LIMITS.MAX_ZERO_LANDING_ROUNDS);
    } finally {
      await relay.close();
    }
  });

  test("enforces append-only SQLite immutability and withstands 400 concurrent writes across dual WAL connections with 0 SQLITE_BUSY", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "hp-gov-wal-stress-"));
    const dbPath = join(tmpDir, "governance-stress.sqlite");
    const storeA = new GovernanceLedgerStore(dbPath);
    const storeB = new GovernanceLedgerStore(dbPath);
    const { relay, baseUrl } = await startTestRelay(dbPath);
    try {
      storeA.registerSession({ sessionId: "stress-coder", itemId: "TICK-STRESS", role: "coder" });

      // 400 concurrent writes split across HTTP Relay endpoint + dual direct WAL connections.
      const TOTAL_WRITES = 400;
      const tasks: Array<Promise<unknown>> = [];
      for (let i = 0; i < TOTAL_WRITES; i += 1) {
        if (i % 4 === 0) {
          tasks.push(
            govFetch(baseUrl, "/items/TICK-STRESS/evidence", {
              body: { sessionId: "stress-coder", kind: "command", command: `pnpm test --shard=${i}`, exitCode: 0 },
            }).then((r) => {
              assert.equal(r.status, 200, `HTTP write #${i} failed with ${r.status}`);
            }),
          );
        } else {
          const target = i % 2 === 0 ? storeA : storeB;
          tasks.push(
            Promise.resolve().then(() => {
              target.appendEvidence({
                itemId: "TICK-STRESS",
                sessionId: "stress-coder",
                kind: "command",
                command: `node --test suite-${i}.test.ts`,
                exitCode: 0,
              });
            }),
          );
        }
      }
      await Promise.all(tasks);

      const persisted = storeA.listEvidence("TICK-STRESS");
      assert.equal(persisted.length, TOTAL_WRITES, `Expected exactly ${TOTAL_WRITES} durable evidence rows with 0 SQLITE_BUSY`);

      // Verify append-only SQLite trigger rejects direct DELETE tampering.
      const { DatabaseSync } = await import("node:sqlite");
      const rawDb = new DatabaseSync(dbPath);
      try {
        assert.throws(() => rawDb.exec("DELETE FROM item_evidence_ledger"), /append-only/);
      } finally {
        rawDb.close();
      }
    } finally {
      await relay.close();
      storeA.close();
      storeB.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
