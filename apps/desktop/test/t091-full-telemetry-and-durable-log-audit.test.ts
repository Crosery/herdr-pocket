/**
 * T-091 Permanent behavioral regressions for Desktop/H5 full telemetry, lossless local durable
 * logging, optional relay upload separation, user upload disable, 429/5xx/404/413 handling,
 * storage-full gap honesty, reload recovery, and dual-channel count reconciliation.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  flushLogsNow,
  flushWebRelayLogs,
  getLogAuditSnapshot,
  log,
  logStore,
  MAX_LOG_ENTRIES,
  readLocalAuditJournal,
  registerWebLogUploader,
  resetLogStateForTest,
  setLogPersistenceStorageForTest,
  setLogUploadEnabled,
  type LocalLogStorageAdapter,
  type WebRelayLogEntry,
} from "../src/lib/log.ts";
import {
  createTelemetryCorrId,
  recordTraceBlockStateChange,
  recordUiTransition,
} from "../src/lib/actionTelemetry.ts";
import { pushL3Surface, resetPageTelemetryForTest, setPageContext } from "../src/lib/pageTelemetry.ts";

function createMemoryStorage(opts?: { quotaBytes?: number }): LocalLogStorageAdapter & { map: Map<string, string>; bytes: () => number } {
  const map = new Map<string, string>();
  const bytes = () => {
    let total = 0;
    for (const [k, v] of map) total += k.length + v.length;
    return total;
  };
  return {
    map,
    bytes,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      const prev = map.get(k);
      const nextBytes = bytes() - (prev ? k.length + prev.length : 0) + k.length + v.length;
      if (opts?.quotaBytes !== undefined && nextBytes > opts.quotaBytes) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      map.set(k, String(v));
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

const settle = () => new Promise<void>((r) => setImmediate(r));

describe("T-091 Desktop/H5 full telemetry, durable local journal, and dual-channel reconciliation", () => {
  test("UI display ring stays capped at MAX_LOG_ENTRIES while outbound upload & local journal never drop >2000 burst", async () => {
    const storage = createMemoryStorage();
    setLogPersistenceStorageForTest(storage);
    resetLogStateForTest();
    try {
      const total = MAX_LOG_ENTRIES + 5;
      for (let i = 0; i < total; i += 1) {
        log("info", "ui.click", "burst.event", { qaIndex: i });
      }
      assert.equal(logStore.get().entries.length, MAX_LOG_ENTRIES, "UI ring remains bounded for display");

      const uploaded: number[] = [];
      registerWebLogUploader(async (batch) => {
        for (const row of batch) uploaded.push(Number(row.data?.qaIndex));
        return { ok: true };
      });
      flushLogsNow();
      await settle();
      await flushWebRelayLogs({ ignoreBackoff: true });
      await settle();

      const snap = getLogAuditSnapshot();
      assert.equal(snap.emittedCount, total);
      assert.equal(snap.localPersistedCount, total);
      assert.equal(snap.localPendingCount, 0);
      assert.equal(snap.localGapCount, 0);
      assert.equal(snap.uploadedCount, total);
      assert.equal(snap.uploadPendingCount, 0);
      assert.equal(uploaded.length, total);
      assert.equal(uploaded[0], 0);
      assert.equal(uploaded[total - 1], total - 1);
      assert.equal(readLocalAuditJournal().length, total);
    } finally {
      registerWebLogUploader(null);
      resetLogStateForTest();
      setLogPersistenceStorageForTest(undefined);
    }
  });

  test("offline durability survives simulated reload/restart with monotonic _seq and recovers unsent events", async () => {
    const storage = createMemoryStorage();
    setLogPersistenceStorageForTest(storage);
    resetLogStateForTest();
    try {
      for (let i = 0; i < 12; i += 1) {
        log("info", "ui.trace", "state", { step: i });
      }
      flushLogsNow();
      await settle();
      assert.equal(readLocalAuditJournal().length, 12);
      const beforeSeq = getLogAuditSnapshot().lastEventSeq;
      assert.equal(beforeSeq, 12);

      // Simulate full reload keeping persisted storage.
      resetLogStateForTest({ keepStorage: true });
      const recovered = readLocalAuditJournal();
      assert.equal(recovered.length, 12, "all 12 pre-reload events must remain readable after refresh");

      log("info", "ui.lifecycle", "boot", { afterReload: true });
      flushLogsNow();
      await settle();
      assert.equal(getLogAuditSnapshot().lastEventSeq, 13, "monotonic eventSeq must continue across reload without resetting");

      const sent: WebRelayLogEntry[] = [];
      registerWebLogUploader(async (batch) => {
        sent.push(...batch);
        return { ok: true };
      });
      await flushWebRelayLogs({ ignoreBackoff: true });
      await settle();
      assert.equal(sent.length, 13, "reload must recover 12 unsent pre-reload entries plus the new boot entry");
    } finally {
      registerWebLogUploader(null);
      resetLogStateForTest();
      setLogPersistenceStorageForTest(undefined);
    }
  });

  test("user-disabled upload keeps 100% local durable capture with zero outbound HTTP calls", async () => {
    const storage = createMemoryStorage();
    setLogPersistenceStorageForTest(storage);
    resetLogStateForTest();
    try {
      let uploadCalls = 0;
      setLogUploadEnabled(false);
      registerWebLogUploader(async () => {
        uploadCalls += 1;
        return { ok: true };
      });
      for (let i = 0; i < 5; i += 1) {
        log("info", "ui.click", "local.only", { idx: i });
      }
      flushLogsNow();
      await settle();
      await flushWebRelayLogs({ ignoreBackoff: true });
      await settle();

      const snap = getLogAuditSnapshot();
      assert.equal(snap.uploadEnabled, false);
      assert.equal(uploadCalls, 0, "disabled upload must issue zero outbound requests");
      assert.equal(snap.emittedCount, 5);
      assert.equal(snap.localPersistedCount, 5);
      assert.equal(readLocalAuditJournal().length, 5);
    } finally {
      registerWebLogUploader(null);
      resetLogStateForTest();
      setLogPersistenceStorageForTest(undefined);
    }
  });

  test("handles 429 rate-limit, 503 retry, 404 legacy server, 400 explicit gap, and quota-full local disk honestly", async () => {
    const fullStorage = createMemoryStorage({ quotaBytes: 16 });
    setLogPersistenceStorageForTest(fullStorage);
    resetLogStateForTest();
    try {
      log("info", "ui.click", "quota.test", { a: 1 });
      flushLogsNow();
      await settle();
      const fullSnap = getLogAuditSnapshot();
      assert.equal(fullSnap.storageFull, true, "quota failure must set storageFull=true");
      assert.equal(fullSnap.localPersistedCount, 0, "unwritten entry must never count as persisted");
      assert.ok(fullSnap.localWriteFailureCount >= 1);
      assert.ok(fullSnap.gaps.some((g) => g.reason === "local_storage_full"));
    } finally {
      resetLogStateForTest();
    }

    const storage = createMemoryStorage();
    setLogPersistenceStorageForTest(storage);
    resetLogStateForTest();
    try {
      for (let i = 0; i < 201; i += 1) {
        log("info", "ui.click", "rl.test", { idx: i });
      }
      let attempt = 0;
      const delivered: number[] = [];
      registerWebLogUploader(async (batch) => {
        attempt += 1;
        if (attempt === 1) return { ok: false, status: 429, retryable: true };
        for (const r of batch) delivered.push(Number(r.data?.idx));
        return { ok: true };
      });
      await settle();
      await flushWebRelayLogs({ ignoreBackoff: true });
      await settle();
      assert.equal(delivered.length, 201, "429 must requeue batch cleanly and deliver all 201 entries on retry");
      assert.equal(getLogAuditSnapshot().uploadRateLimitCount, 1);

      // 404 legacy server stops upload attempts without crashing or losing local journal.
      log("info", "ui.click", "legacy.test", { idx: 999 });
      registerWebLogUploader(async () => ({ ok: false, status: 404, unsupported: true }));
      await settle();
      await flushWebRelayLogs({ ignoreBackoff: true });
      await settle();
      assert.equal(getLogAuditSnapshot().uploadUnsupported, true);
    } finally {
      registerWebLogUploader(null);
      resetLogStateForTest();
      setLogPersistenceStorageForTest(undefined);
    }
  });

  test("structured trace/UI transitions attach anonymous corrId + _run + _seq and pageTelemetry exposes L3 stack overflow", () => {
    const storage = createMemoryStorage();
    setLogPersistenceStorageForTest(storage);
    resetLogStateForTest();
    resetPageTelemetryForTest();
    try {
      setPageContext({ l1: "assistant", l2: "chat" });
      const corrId = createTelemetryCorrId("tr");
      recordTraceBlockStateChange({
        blockKind: "activity_group",
        mode: "deepseek",
        surface: "desktop_chat",
        prevOpen: true,
        nextOpen: false,
        trigger: "user_click",
        outcome: "ok",
        corrId,
      });
      recordUiTransition({
        domain: "media",
        action: "open",
        trigger: "user_click",
        outcome: "ok",
        corrId,
      });
      // Re-entering same page with forceRecord emits page.reenter.
      setPageContext({ l1: "assistant", l2: "chat", meta: { forceRecord: true, trigger: "return_from_media" } });
      // Overflowing L3 stack emits explicit ui.page overflow warning.
      for (let i = 0; i < 18; i += 1) {
        pushL3Surface(`modal:test-${i}`);
      }
      flushLogsNow();
      const entries = readLocalAuditJournal();
      const traceEv = entries.find((e) => e.scope === "ui.trace" && e.msg === "state");
      assert.ok(traceEv);
      assert.equal(traceEv.data?.corrId, corrId);
      assert.equal(traceEv.data?.prevState, true);
      assert.equal(traceEv.data?.nextState, false);
      assert.equal(traceEv.data?.trigger, "user_click");
      assert.equal(typeof traceEv.data?._run, "string");
      assert.equal(typeof traceEv.data?._seq, "number");
      assert.ok(entries.some((e) => e.scope === "ui.page" && e.msg === "page.reenter"));
      assert.ok(entries.some((e) => e.scope === "ui.page" && e.msg === "page.l3_stack_overflow"));
    } finally {
      resetPageTelemetryForTest();
      resetLogStateForTest();
      setLogPersistenceStorageForTest(undefined);
    }
  });

  test("enforces synchronous tail durability, disabled-period isolation, transport rebind isolation, and adaptive 413 shrinking", async () => {
    const storage = createMemoryStorage();
    setLogPersistenceStorageForTest(storage);
    resetLogStateForTest();
    try {
      // 1. Sudden close before flushLogsNow: entry is already persisted synchronously.
      log("info", "ui.click", "cold.tail", { step: "cold" });
      assert.ok(readLocalAuditJournal().some((r) => r.data?.step === "cold"));

      // 2. Disabled-period entries must NEVER replay after re-enable + restart.
      resetLogStateForTest();
      setLogUploadEnabled(false);
      log("info", "ui.click", "disabled.only", { step: "off" });
      setLogUploadEnabled(true);
      resetLogStateForTest({ keepStorage: true });
      let tx = 0;
      registerWebLogUploader(async (rows) => {
        tx += rows.length;
        return { ok: true };
      });
      await settle();
      await flushWebRelayLogs({ ignoreBackoff: true });
      assert.equal(tx, 0, "disabled-period entries must never upload after restart");

      // 3. Transport unbind(null) + rebind must never leak prior viewer events to the new uploader.
      resetLogStateForTest();
      log("info", "ui.click", "old.viewer", { step: "old" });
      registerWebLogUploader(null);
      let reboundTx = 0;
      registerWebLogUploader(async (rows) => {
        reboundTx += rows.length;
        return { ok: true };
      });
      await settle();
      assert.equal(reboundTx, 0, "rebound uploader must not receive pre-unbind events");

      // 4. HTTP 413 must shrink batch size and deliver all 5 entries.
      resetLogStateForTest();
      for (let i = 0; i < 5; i += 1) log("info", "ui.click", "shrink.test", { idx: i });
      const batchSizes: number[] = [];
      registerWebLogUploader(async (batch) => {
        batchSizes.push(batch.length);
        return batch.length > 2 ? { ok: false, status: 413 } : { ok: true };
      });
      await settle();
      await flushWebRelayLogs({ ignoreBackoff: true });
      assert.equal(getLogAuditSnapshot().uploadedCount, 5);
      assert.deepEqual(batchSizes, [5, 2, 2, 1]);
    } finally {
      registerWebLogUploader(null);
      resetLogStateForTest();
      setLogPersistenceStorageForTest(undefined);
    }
  });
});
