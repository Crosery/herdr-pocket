import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  isValidCalendarDateKey,
  resolveCalendarWallClockToEpochMs,
} from "../src/assistantWorkspace.ts";

describe("Shared Calendar Wall-Clock Resolver (Protocol SSOT)", () => {
  test("isValidCalendarDateKey rejects nonexistent calendar dates and accepts leap day only in leap years", () => {
    assert.equal(isValidCalendarDateKey("2026-02-30"), false);
    assert.equal(isValidCalendarDateKey("2026-02-29"), false);
    assert.equal(isValidCalendarDateKey("2025-02-29"), false);
    assert.equal(isValidCalendarDateKey("2026-04-31"), false);
    assert.equal(isValidCalendarDateKey("2026-13-01"), false);
    assert.equal(isValidCalendarDateKey("2026-00-10"), false);
    assert.equal(isValidCalendarDateKey("backlog"), false);

    assert.equal(isValidCalendarDateKey("2024-02-29"), true);
    assert.equal(isValidCalendarDateKey("2028-02-29"), true);
    assert.equal(isValidCalendarDateKey("2026-12-14"), true);
  });

  test("rejects spring-forward nonexistent DST gaps and invalid dates deterministically", () => {
    // New York springs forward 01:59 -> 03:00 on 2026-03-08
    assert.equal(resolveCalendarWallClockToEpochMs("2026-03-08", "02:30", "America/New_York"), null);
    assert.equal(resolveCalendarWallClockToEpochMs("2026-03-08", "02:00-02:45", "America/New_York"), null);
    // Berlin springs forward 01:59 -> 03:00 on 2026-03-29
    assert.equal(resolveCalendarWallClockToEpochMs("2026-03-29", "02:15", "Europe/Berlin"), null);
    // Lord Howe springs forward 01:59 -> 02:30 (+30 min) on 2026-10-04
    assert.equal(resolveCalendarWallClockToEpochMs("2026-10-04", "02:15", "Australia/Lord_Howe"), null);
    // Nonexistent calendar dates never roll over into next month
    assert.equal(resolveCalendarWallClockToEpochMs("2026-02-30", "09:00", "Asia/Shanghai"), null);
    assert.equal(resolveCalendarWallClockToEpochMs("2026-02-30", "09:00", "UTC"), null);
    // Invalid timezone rejected cleanly
    assert.equal(resolveCalendarWallClockToEpochMs("2026-12-14", "09:00", "Mars/Olympus"), null);
  });

  test("picks the FIRST valid instant deterministically across 60-min and 30-min fall-back DST overlaps", () => {
    // Europe/Berlin 2026-10-25 02:30 occurs twice: +02:00 (00:30Z) and +01:00 (01:30Z)
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-10-25", "02:30", "Europe/Berlin"),
      Date.parse("2026-10-25T02:30:00+02:00"),
    );
    // Australia/Lord_Howe 2026-04-05 01:45 occurs twice: +11:00 (2026-04-04T14:45Z) and +10:30 (15:15Z)
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-04-05", "01:45", "Australia/Lord_Howe"),
      Date.parse("2026-04-05T01:45:00+11:00"),
    );
    // America/New_York 2026-11-01 01:30 occurs twice: -04:00 (05:30Z) and -05:00 (06:30Z)
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-11-01", "01:30", "America/New_York"),
      Date.parse("2026-11-01T01:30:00-04:00"),
    );
  });

  test("preserves exact ordinary and transition-adjacent wall-clock times across diverse IANA zones", () => {
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-03-08", "01:30", "America/New_York"),
      Date.parse("2026-03-08T01:30:00-05:00"),
    );
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-03-08", "03:30", "America/New_York"),
      Date.parse("2026-03-08T03:30:00-04:00"),
    );
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-10-25", "01:30", "Europe/Berlin"),
      Date.parse("2026-10-25T01:30:00+02:00"),
    );
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-10-25", "03:30", "Europe/Berlin"),
      Date.parse("2026-10-25T03:30:00+01:00"),
    );
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-12-14", "09:30-10:30", "Asia/Shanghai"),
      Date.parse("2026-12-14T09:30:00+08:00"),
    );
    // Pacific/Chatham (+13:45 in summer)
    assert.equal(
      resolveCalendarWallClockToEpochMs("2026-12-14", "09:30", "Pacific/Chatham"),
      Date.parse("2026-12-14T09:30:00+13:45"),
    );
  });
});
