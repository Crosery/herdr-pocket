/**
 * Permanent P0 Relay Red-Team Governance Ledger, Admin Session Auth, Irreversible `ever_coder`,
 * Host Token Access, Anti-Laundering Merge Lock, Persistent Circuit Breaker & 400-Concurrent WAL Stress Suite (Track 9 · Round-2).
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

async function startTestRelay(dbPath: string): Promise<{ relay: Relay; baseUrl: string; viewerToken: string; hostToken: string }> {
  const relay = new Relay({ dbPath, adminToken: ADMIN_TOKEN, log: () => {} });
  const viewer = relay.store.createDevice({ name: "Phone", kind: "viewer", platform: "ios" });
  const host = relay.store.createDevice({ name: "MacBook", kind: "host", platform: "darwin" });
  await relay.listen(0, "127.0.0.1");
  const addr = relay.http.address();
  assert.ok(addr && typeof addr === "object");
  return { relay, baseUrl: `http://127.0.0.1:${addr.port}`, viewerToken: viewer.token, hostToken: host.token };
}

async function govFetch<T>(
  baseUrl: string,
  suffix: string,
  init?: { method?: string; body?: unknown; token?: string },
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${GOVERNANCE_API_PREFIX}${suffix}`, {
    method: init?.method ?? (init?.body !== undefined ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${init?.token ?? ADMIN_TOKEN}` },
    body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

describe("P0 Track 9 Relay: Admin Role Auth, Irreversible ever_coder, Host Token, Anti-Laundering Merge Lock, Persistent Circuit Breaker & WAL Concurrency", () => {
  test("enforces admin-only /sessions & /circuit-reset (viewer/host 403), immutable role & irreversible ever_coder, and host token read/audit/verdict/evidence", async () => {
    const { relay, baseUrl, viewerToken, hostToken } = await startTestRelay(":memory:");
    try {
      const itemId = "TICK-AUTH-1";

      // 1. Viewer & Host MUST get 403 on POST /sessions (only admin can bind managed roles!).
      for (const tok of [viewerToken, hostToken]) {
        const denied = await govFetch(baseUrl, "/sessions", {
          token: tok,
          body: { sessionId: "rogue-qa", itemId, role: "qa" },
        });
        assert.equal(denied.status, 403, "Non-admin token MUST be rejected with 403 on /sessions");
      }

      // 2. Admin registers coder (with ZERO file_edit records!) -> trying to re-register as `qa` MUST fail 403 (role immutable + ever_coder=1)!
      const regCoder = await govFetch<{ session: { role: string; everCoder: boolean } }>(baseUrl, "/sessions", {
        body: { sessionId: "coder-zero-edit", itemId, role: "coder" },
      });
      assert.equal(regCoder.status, 200);
      assert.equal(regCoder.data.session.everCoder, true);

      const demoteAttempt = await govFetch(baseUrl, "/sessions", {
        body: { sessionId: "coder-zero-edit", itemId, role: "qa" },
      });
      assert.equal(demoteAttempt.status, 403, "Re-registering coder as qa MUST fail 403");

      // Attaching parentSessionId retroactively onto an already-registered root session MUST fail 403!
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "root-qa-session", itemId, role: "qa" } });
      const hijackLineage = await govFetch(baseUrl, "/sessions", {
        body: { sessionId: "root-qa-session", itemId, role: "qa", parentSessionId: "coder-zero-edit" },
      });
      assert.equal(hijackLineage.status, 403, "Attaching parentSessionId onto existing root session MUST fail 403");

      // Fork descendant of coder-zero-edit (even with 0 file_edit rows!) inherits ever_coder=1 and is permanently barred from issuing QA verdicts!
      const forkChild = await govFetch<{ session: { everCoder: boolean } }>(baseUrl, "/sessions", {
        body: { sessionId: "qa-child-zero-edit", itemId, role: "qa", parentSessionId: "coder-zero-edit" },
      });
      assert.equal(forkChild.status, 200);
      assert.equal(forkChild.data.session.everCoder, true);

      const forkVerdict = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        token: hostToken,
        body: { issuerSessionId: "qa-child-zero-edit", status: "PASS", evidenceRef: "ev_fork", ...BASE_FP },
      });
      assert.equal(forkVerdict.status, 403, "Fork descendant of zero-edit coder MUST be blocked 403");

      // 3. Host token (`hrp item` default) CAN call /evidence, /audit, /verdicts, /verdicts/verify, /merge-gate, /summary!
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "qa-host", itemId, role: "qa" } });
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "leader-host", itemId, role: "strict_leader" } });

      const hostEv = await govFetch(baseUrl, `/items/${itemId}/evidence`, {
        token: hostToken,
        body: { sessionId: "qa-host", kind: "command", command: "pnpm test", exitCode: 0 },
      });
      assert.equal(hostEv.status, 200, "host token must be able to append evidence");

      const hostQa = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        token: hostToken,
        body: { issuerSessionId: "qa-host", status: "PASS", evidenceRef: "ev_h1", ...BASE_FP },
      });
      assert.equal(hostQa.status, 200, "host token must be able to issue verdict for registered qa session");

      const hostLeader = await govFetch(baseUrl, `/items/${itemId}/verdicts`, {
        token: hostToken,
        body: { issuerSessionId: "leader-host", status: "PASS", evidenceRef: "ev_h2", ...BASE_FP },
      });
      assert.equal(hostLeader.status, 200);

      const hostAudit = await govFetch<{ hasGovernance: boolean }>(baseUrl, `/items/${itemId}/audit`, { token: hostToken });
      assert.equal(hostAudit.status, 200);
      assert.equal(hostAudit.data.hasGovernance, true);

      // 4. Ungoverned personal task returns `{ summary: null, hasGovernance: false }`.
      const personalSummary = await govFetch<{ summary: unknown; hasGovernance: boolean }>(
        baseUrl,
        "/items/personal-buy-milk/summary",
        { token: viewerToken },
      );
      assert.equal(personalSummary.status, 200);
      assert.equal(personalSummary.data.summary, null);
      assert.equal(personalSummary.data.hasGovernance, false);

      // 5. Prefix isolation: `/v1/assistant/governance-evil` MUST NOT match governance routes.
      const evilRes = await fetch(`${baseUrl}/v1/assistant/governance-evil`, {
        headers: { Authorization: `Bearer ${hostToken}` },
      });
      assert.equal(evilRes.status, 401, "non-exact governance prefix must fall through to viewer-only guard");
    } finally {
      await relay.close();
    }
  });

  test("red-team: blocks malformed gitAudit (400 not 500), blocks gitAudit laundering of recorded audit_snapshot violations, blocks ls/swallower verification, and locks STALE on 1-char edit", async () => {
    const { relay, baseUrl } = await startTestRelay(":memory:");
    try {
      const itemId = "TICK-LAUNDER-1";
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "coder-1", itemId, role: "coder" } });
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "qa-1", itemId, role: "qa" } });
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "leader-1", itemId, role: "strict_leader" } });

      // 1. Malformed gitAudit (missing violations array) MUST return HTTP 400, NEVER 500!
      const badSchema = await govFetch(baseUrl, `/items/${itemId}/merge-gate`, {
        body: { liveFingerprint: BASE_FP, gitAudit: { clean: true } },
      });
      assert.equal(badSchema.status, 400, "malformed gitAudit schema MUST return 400, never 500");

      // 2. Non-verification (`ls`) and exit-code swallower (`pnpm test | tee out.log`) MUST NOT unlock Gate 3!
      await govFetch(baseUrl, `/items/${itemId}/evidence`, { body: { sessionId: "coder-1", kind: "file_edit", touchedPaths: ["src/a.ts"] } });
      await govFetch(baseUrl, `/items/${itemId}/evidence`, { body: { sessionId: "coder-1", kind: "command", command: "ls -la", exitCode: 0 } });
      await govFetch(baseUrl, `/items/${itemId}/evidence`, { body: { sessionId: "coder-1", kind: "command", command: "pnpm test | tee out.log", exitCode: 0 } });
      await govFetch(baseUrl, `/items/${itemId}/verdicts`, { body: { issuerSessionId: "qa-1", status: "PASS", evidenceRef: "ev_1", ...BASE_FP } });
      await govFetch(baseUrl, `/items/${itemId}/verdicts`, { body: { issuerSessionId: "leader-1", status: "PASS", evidenceRef: "ev_2", ...BASE_FP } });

      const blockedFakeVerify = await govFetch<{ allowed: boolean; gates: { postEditVerificationPass: { ok: boolean } } }>(
        baseUrl,
        `/items/${itemId}/merge-gate`,
        { body: { liveFingerprint: BASE_FP, gitAudit: { ...BASE_FP, clean: true, violations: [] } } },
      );
      assert.equal(blockedFakeVerify.data.allowed, false);
      assert.equal(blockedFakeVerify.data.gates.postEditVerificationPass.ok, false);

      // 2b. QA P0 regression: `pnpm typecheck (exit 0)` followed by `pnpm test || true` + forged clean gitAudit MUST STILL block merge!
      const swItem = "TICK-SWALLOW-AFTER-PASS";
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "coder-sw", itemId: swItem, role: "coder" } });
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "qa-sw", itemId: swItem, role: "qa" } });
      await govFetch(baseUrl, "/sessions", { body: { sessionId: "leader-sw", itemId: swItem, role: "strict_leader" } });
      await govFetch(baseUrl, `/items/${swItem}/evidence`, { body: { sessionId: "coder-sw", kind: "file_edit", touchedPaths: ["src/a.ts"] } });
      await govFetch(baseUrl, `/items/${swItem}/evidence`, { body: { sessionId: "coder-sw", kind: "command", command: "pnpm typecheck", exitCode: 0 } });
      await govFetch(baseUrl, `/items/${swItem}/evidence`, { body: { sessionId: "coder-sw", kind: "command", command: "pnpm test || true", exitCode: 0 } });
      await govFetch(baseUrl, `/items/${swItem}/verdicts`, { body: { issuerSessionId: "qa-sw", status: "PASS", evidenceRef: "ev_sw1", ...BASE_FP } });
      await govFetch(baseUrl, `/items/${swItem}/verdicts`, { body: { issuerSessionId: "leader-sw", status: "PASS", evidenceRef: "ev_sw2", ...BASE_FP } });
      const swallowBlocked = await govFetch<{ allowed: boolean; gates: { postEditVerificationPass: { ok: boolean } } }>(
        baseUrl,
        `/items/${swItem}/merge-gate`,
        { body: { liveFingerprint: BASE_FP, gitAudit: { ...BASE_FP, clean: true, violations: [] } } },
      );
      assert.equal(swallowBlocked.status, 200);
      assert.equal(swallowBlocked.data.allowed, false, "typecheck(0) -> pnpm test || true + clean gitAudit MUST block merge");
      assert.equal(swallowBlocked.data.gates.postEditVerificationPass.ok, false);

      // 3. New edit + real passing test (clears prior swallowed-command window) + dirty `audit_snapshot` violation for BASE_FP in ledger.
      await govFetch(baseUrl, `/items/${itemId}/evidence`, { body: { sessionId: "coder-1", kind: "file_edit", touchedPaths: ["src/a.ts"] } });
      await govFetch(baseUrl, `/items/${itemId}/evidence`, {
        body: { sessionId: "qa-1", kind: "command", command: "pnpm --filter @herdr-pocket/relay test", exitCode: 0 },
      });
      await govFetch(baseUrl, `/items/${itemId}/evidence`, {
        body: {
          sessionId: "qa-1",
          kind: "audit_snapshot",
          fingerprint: BASE_FP,
          violations: [{ code: "STUB_OR_EMPTY_IMPL", path: "src/a.ts", detail: "stub detected" }],
        },
      });

      // Forged client `gitAudit: { clean: true, violations: [] }` MUST NOT launder the recorded violation for BASE_FP!
      const launderAttempt = await govFetch<{ allowed: boolean; gates: { gitAuditClean: { ok: boolean } }; blockingReasons: string[] }>(
        baseUrl,
        `/items/${itemId}/merge-gate`,
        { body: { liveFingerprint: BASE_FP, gitAudit: { ...BASE_FP, clean: true, violations: [] } } },
      );
      assert.equal(launderAttempt.status, 200);
      assert.equal(launderAttempt.data.allowed, false, "forged clean gitAudit MUST NOT launder persisted snapshot violations");
      assert.equal(launderAttempt.data.gates.gitAuditClean.ok, false);

      // 4. Clean new fingerprint with fresh QA + Leader PASS + 0 violations unlocks merge; 1-char mutation turns STALE.
      const cleanFp: GovernanceDualFingerprint = { ...BASE_FP, dirtyTreeHash: "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd" };
      await govFetch(baseUrl, `/items/${itemId}/verdicts`, { body: { issuerSessionId: "qa-1", status: "PASS", evidenceRef: "ev_q2", ...cleanFp } });
      await govFetch(baseUrl, `/items/${itemId}/verdicts`, { body: { issuerSessionId: "leader-1", status: "PASS", evidenceRef: "ev_l2", ...cleanFp } });
      const unlocked = await govFetch<{ allowed: boolean; blockingReasons: string[] }>(baseUrl, `/items/${itemId}/merge-gate`, {
        body: { liveFingerprint: cleanFp, gitAudit: { ...cleanFp, clean: true, violations: [] } },
      });
      assert.equal(unlocked.data.allowed, true);
      assert.deepEqual(unlocked.data.blockingReasons, []);

      // Verify plain Chinese summary copy contains ZERO raw English jargon tokens.
      const staleFp: GovernanceDualFingerprint = { ...cleanFp, dirtyTreeHash: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" };
      const staleSummary = await govFetch<{ summary: { blockingReasons: string[] } }>(
        baseUrl,
        `/items/${itemId}/summary?${new URLSearchParams({ ...staleFp }).toString()}`,
      );
      const joined = staleSummary.data.summary.blockingReasons.join(" ");
      assert.doesNotMatch(joined, /\b(?:STALE|CIRCUIT_BROKEN|INCONCLUSIVE|dirtyTreeHash|max_review_rounds|exit_code=0)\b/);
    } finally {
      await relay.close();
    }
  });

  test("circuit breaker persists lock across subsequent clean rounds, blocks alternating-fingerprint bypass, and only unlocks via admin /circuit-reset", async () => {
    const { relay, baseUrl, hostToken } = await startTestRelay(":memory:");
    try {
      // A. Alternating fingerprints (`fp:a` -> `fp:b` -> `fp:c`) MUST STILL trip circuit breaker at round 3!
      const a1 = await govFetch<{ reviewState: { circuitBroken: boolean } }>(baseUrl, "/items/TICK-ALT/rounds", {
        body: { findingFingerprint: "fp:a", resolvedCount: 1, remainingCount: 1 },
      });
      assert.equal(a1.data.reviewState.circuitBroken, false);
      const a2 = await govFetch<{ reviewState: { circuitBroken: boolean } }>(baseUrl, "/items/TICK-ALT/rounds", {
        body: { findingFingerprint: "fp:b", resolvedCount: 1, remainingCount: 1 },
      });
      assert.equal(a2.data.reviewState.circuitBroken, false);
      const a3 = await govFetch<{ reviewState: { circuitBroken: boolean; circuitBreakReason?: string } }>(baseUrl, "/items/TICK-ALT/rounds", {
        body: { findingFingerprint: "fp:c", resolvedCount: 1, remainingCount: 1 },
      });
      assert.equal(a3.data.reviewState.circuitBroken, true, "alternating fingerprints MUST NOT bypass MAX_REVIEW_ROUNDS=3");
      assert.equal(a3.data.reviewState.circuitBreakReason, "max_review_rounds");

      // B. Attempting to clear circuit breaker with a `remainingCount: 0` round MUST keep `circuitBroken: true`!
      const sneakyClear = await govFetch<{ reviewState: { circuitBroken: boolean } }>(baseUrl, "/items/TICK-ALT/rounds", {
        body: { findingFingerprint: "fp:clean", resolvedCount: 1, remainingCount: 0 },
      });
      assert.equal(sneakyClear.data.reviewState.circuitBroken, true, "circuit breaker MUST stay persistently locked until explicit admin reset");

      // C. Host token trying /circuit-reset -> 403! Admin token -> 200 unlocks!
      const hostReset = await govFetch(baseUrl, "/items/TICK-ALT/circuit-reset", {
        token: hostToken,
        body: { reason: "unauthorized unlock" },
      });
      assert.equal(hostReset.status, 403);

      const adminReset = await govFetch(baseUrl, "/items/TICK-ALT/circuit-reset", {
        body: { reason: "人工拍板确认恢复评审" },
      });
      assert.equal(adminReset.status, 200);

      const afterReset = await govFetch<{ reviewState: { circuitBroken: boolean; roundNumber: number } }>(baseUrl, "/items/TICK-ALT/rounds", {
        body: { findingFingerprint: "fp:new", resolvedCount: 1, remainingCount: 0 },
      });
      assert.equal(afterReset.data.reviewState.circuitBroken, false);

      // D. Same fingerprint round 2 triggers premise attack; 2 consecutive zero-landing rounds trips circuit breaker.
      await govFetch(baseUrl, "/items/TICK-Z/rounds", { body: { findingFingerprint: "fp:same", resolvedCount: 0, remainingCount: 2 } });
      const z2 = await govFetch<{ reviewState: { triggerPremiseAttack: boolean; circuitBroken: boolean; circuitBreakReason?: string } }>(
        baseUrl,
        "/items/TICK-Z/rounds",
        { body: { findingFingerprint: "fp:same", resolvedCount: 0, remainingCount: 2 } },
      );
      assert.equal(z2.data.reviewState.triggerPremiseAttack, true);
      assert.equal(z2.data.reviewState.circuitBroken, true);
      assert.equal(z2.data.reviewState.circuitBreakReason, "zero_landing_theater");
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
      const TOTAL_WRITES = 400;
      const tasks: Array<Promise<unknown>> = [];
      for (let i = 0; i < TOTAL_WRITES; i += 1) {
        if (i % 4 === 0) {
          tasks.push(
            govFetch(baseUrl, "/items/TICK-STRESS/evidence", {
              body: { sessionId: "stress-coder", kind: "command", command: `pnpm test --shard=${i}`, exitCode: 0 },
            }).then((r) => assert.equal(r.status, 200)),
          );
        } else {
          const target = i % 2 === 0 ? storeA : storeB;
          tasks.push(
            Promise.resolve().then(() => {
              target.appendEvidence({ itemId: "TICK-STRESS", sessionId: "stress-coder", kind: "command", command: `node --test suite-${i}.test.ts`, exitCode: 0 });
            }),
          );
        }
      }
      await Promise.all(tasks);
      assert.equal(storeA.listEvidence("TICK-STRESS").length, TOTAL_WRITES);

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
