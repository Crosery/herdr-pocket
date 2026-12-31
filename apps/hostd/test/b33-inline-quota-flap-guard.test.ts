import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  InlineErrorNoteDedup,
  shouldPreserveInlineErrorOnRawSigDrift,
} from "../src/inlineQuotaGuard.ts";

describe("b33 inline quota error 3-minute flap & duplicate warning prevention", () => {
  test("shouldPreserveInlineErrorOnRawSigDrift keeps inline quota error sticky across status_ms ticks", () => {
    const prevSig = "hc:idle:1798720000000:42:::0";
    const driftedStatusMs = "hc:idle:1798720180000:42:::0";
    const driftedDoneSameTurn = "hc:done:1798720360000:42:::0";

    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, driftedStatusMs, { rawStatus: "idle", rawErrored: false }),
      true,
      "volatile status_ms tick on idle agent must not flap errored true -> false -> true",
    );
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, driftedDoneSameTurn, { rawStatus: "done", rawErrored: false }),
      true,
      "same-turn done status_ms drift must keep error sticky until screen scan confirms recovery",
    );
  });

  test("shouldPreserveInlineErrorOnRawSigDrift immediately clears on genuine working, turn advance, or exit transitions", () => {
    const prevSig = "hc:idle:1798720000000:42:::0";
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, "hc:working:1798720180000:42:::0", {
        rawStatus: "working",
        rawErrored: false,
      }),
      false,
      "starting a working turn must clear inline error immediately",
    );
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, "hc:idle:1798720180000:43:::0", {
        rawStatus: "idle",
        rawErrored: false,
      }),
      false,
      "advancing turn counter must clear stale inline error immediately",
    );
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift(prevSig, "hc:exited:1798720180000:42:::0", {
        rawStatus: "exited",
        rawErrored: false,
      }),
      false,
      "exited agent must clear inline error immediately",
    );
    assert.equal(
      shouldPreserveInlineErrorOnRawSigDrift("hc:blocked:1798720000000:42:::1", "hc:idle:1798720180000:42:::0", {
        rawStatus: "idle",
        rawErrored: false,
      }),
      false,
      "explicit raw hc errored 1 -> 0 transition must clear immediately",
    );
  });

  test("InlineErrorNoteDedup emits once per semantic (kind, statusNote) across 10+ rescans until genuinely cleared", () => {
    const dedup = new InlineErrorNoteDedup(4);
    const quotaErr = { kind: "quota" as const, statusNote: "Google AI Ultra 额度已耗尽 · 重置：9:26 PM" };

    assert.equal(dedup.shouldEmit("h1/hc:t602", quotaErr), true);
    for (let i = 0; i < 12; i += 1) {
      assert.equal(dedup.shouldEmit("h1/hc:t602", quotaErr), false, `poll ${i} must be suppressed`);
    }

    // Different reset time or different error note emits once cleanly
    const nextResetErr = { kind: "quota" as const, statusNote: "Google AI Ultra 额度已耗尽 · 重置：2:26 AM" };
    assert.equal(dedup.shouldEmit("h1/hc:t602", nextResetErr), true);
    assert.equal(dedup.shouldEmit("h1/hc:t602", nextResetErr), false);

    // After genuine clear (agent recovered), a subsequent occurrence emits once again
    dedup.clear("h1/hc:t602");
    assert.equal(dedup.shouldEmit("h1/hc:t602", nextResetErr), true);

    // Prune drops exited agents cleanly
    dedup.prune(new Set(["h1/hc:other"]));
    assert.equal(dedup.shouldEmit("h1/hc:t602", nextResetErr), true);
  });
});
