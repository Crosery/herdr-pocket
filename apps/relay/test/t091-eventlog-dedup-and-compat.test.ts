/**
 * T-091 Permanent behavioral regressions for Relay `EventLog.ingest` idempotent retry deduplication
 * (`_run` + `_seq`) and legacy client compatibility.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Device } from "@herdr-pocket/protocol";
import { EventLog } from "../src/eventlog.ts";
import { Store } from "../src/store.ts";

describe("T-091 Relay EventLog retry deduplication and legacy compatibility", () => {
  test("deduplicates retried (_run, _seq) entries after lost ACK while preserving legacy untagged uploads", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-eventlog-t091-"));
    const store = new Store(join(dir, "relay.sqlite"));
    const eventLog = new EventLog(store);
    const device: Device = {
      id: "viewer-dev-1",
      name: "Test Phone",
      kind: "viewer",
      platform: "ios",
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      online: true,
    };

    try {
      const batch = [
        { ts: Date.now(), level: "info", kind: "ui.trace", msg: "state", data: { _run: "r_abc", _seq: 1, nextState: false } },
        { ts: Date.now(), level: "info", kind: "ui.trace", msg: "state", data: { _run: "r_abc", _seq: 2, nextState: true } },
      ];
      assert.equal(eventLog.ingest(device, batch), 2);
      // Lost-ACK retry of exact same batch + 1 new entry -> acknowledges all 3, stores only 1 new row (total 3).
      const retryBatch = [
        ...batch,
        { ts: Date.now(), level: "info", kind: "ui.trace", msg: "state", data: { _run: "r_abc", _seq: 3, nextState: false } },
      ];
      assert.equal(eventLog.ingest(device, retryBatch), 3);

      // Legacy client without _run/_seq still ingests normally.
      assert.equal(
        eventLog.ingest(device, [{ ts: Date.now(), level: "info", kind: "legacy", msg: "old client line" }]),
        1,
      );

      const stored = eventLog.query({ device: device.id, limit: 20 });
      assert.equal(stored.length, 4, "SQLite must contain 3 unique sequenced rows + 1 legacy row (0 duplicates)");
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persists (_run, _seq) deduplication across SQLite restarts and rolls back atomically on commit failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-eventlog-t091-restart-"));
    const dbPath = join(dir, "relay.sqlite");
    const device: Device = {
      id: "viewer-dev-restart",
      name: "Test Phone",
      kind: "viewer",
      platform: "ios",
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      online: true,
    };
    const entry = {
      ts: Date.now(),
      level: "info",
      kind: "ui.trace",
      msg: "state",
      data: { _run: "r_persist", _seq: 1 },
    };

    try {
      // 1. Simulate SQLite write refusal via BEFORE INSERT trigger: ingest must throw and NOT poison dedup.
      const s1 = new Store(dbPath);
      const e1 = new EventLog(s1);
      s1.database().exec(`
        CREATE TRIGGER block_events_insert BEFORE INSERT ON events
        BEGIN SELECT RAISE(ABORT, 'synthetic_disk_full'); END;
      `);
      assert.throws(() => e1.ingest(device, [entry]), /synthetic_disk_full/);
      assert.equal(e1.query({ device: device.id, limit: 10 }).length, 0);
      assert.equal(s1.hasEventDedup(device.id, "r_persist:1"), false, "rollback must revert event_dedup row");

      // 2. Drop failure trigger -> retry commits cleanly once.
      s1.database().exec("DROP TRIGGER block_events_insert;");
      assert.equal(e1.ingest(device, [entry]), 1);
      assert.equal(e1.query({ device: device.id, limit: 10 }).length, 1);
      s1.close();

      // 3. Reopen SQLite in fresh Store + EventLog (simulated relay restart) -> retry must NOT duplicate!
      const s2 = new Store(dbPath);
      const e2 = new EventLog(s2);
      assert.equal(e2.ingest(device, [entry]), 1, "idempotent ACK after restart");
      assert.equal(e2.query({ device: device.id, limit: 10 }).length, 1, "0 duplicate rows after restart");
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
