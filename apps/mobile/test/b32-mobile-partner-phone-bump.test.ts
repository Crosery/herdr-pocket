import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  MOBILE_BUMP_APPROACH_MS,
  MOBILE_BUMP_GLOW_END_MS,
  MOBILE_BUMP_REDUCED_SETTLE_MS,
  MOBILE_BUMP_SETTLE_END_MS,
  MobilePartnerBumpController,
  resolveMobilePartnerBumpMeta,
  type MobilePartnerBumpPhase,
} from "../src/lib/mobilePartnerPhoneBumpModel.ts";

const EMOJI_RE = /\p{Extended_Pictographic}/u;
const FORBIDDEN_EXTERNAL_RE = new RegExp(
  `\\b(?:${"App"}${"le"}|${"iPh"}${"one"}|${"Air"}${"Drop"}|${"Name"}${"Drop"}|${"Al"}${"ma"}|${"Or"}${"ca"})\\b`,
  "i",
);

describe("Mobile b32 partner phone bump stage state machine", () => {
  test("drives all 3 GPU stages in order, cancels cleanly on rapid replay, and honors reduced motion", () => {
    let now = 0;
    let seq = 1;
    const timers = new Map<number, { fn: () => void; at: number }>();
    const setTimer = (fn: () => void, ms: number) => {
      const id = seq++;
      timers.set(id, { fn, at: now + ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    };
    const clearTimer = (handle: ReturnType<typeof setTimeout>) => {
      timers.delete(handle as unknown as number);
    };
    const advanceTo = (ms: number) => {
      now = ms;
      while (true) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, item] = due[0]!;
        timers.delete(id);
        item.fn();
      }
    };

    const history: Array<{ phase: MobilePartnerBumpPhase; runId: number }> = [];
    let reduced = false;
    const ctrl = new MobilePartnerBumpController({
      reducedMotion: () => reduced,
      setTimer,
      clearTimer,
      onPhaseChange: (phase, runId) => history.push({ phase, runId }),
    });

    const r1 = ctrl.trigger();
    assert.equal(ctrl.currentPhase, "approaching");
    advanceTo(MOBILE_BUMP_APPROACH_MS);
    assert.equal(ctrl.currentPhase, "kiss_glow");
    advanceTo(MOBILE_BUMP_GLOW_END_MS);
    assert.equal(ctrl.currentPhase, "card_transfer");
    advanceTo(MOBILE_BUMP_SETTLE_END_MS);
    assert.equal(ctrl.currentPhase, "connected");
    assert.deepEqual(
      history.filter((x) => x.runId === r1).map((x) => x.phase),
      ["approaching", "kiss_glow", "card_transfer", "connected"],
    );

    // Rapid replay mid-flight cancels prior run cleanly without stale callbacks.
    now = 3_000;
    const r2 = ctrl.trigger();
    advanceTo(3_120);
    const r3 = ctrl.trigger();
    advanceTo(3_120 + MOBILE_BUMP_SETTLE_END_MS);
    assert.equal(history.filter((x) => x.runId === r2).length, 1);
    assert.deepEqual(
      history.filter((x) => x.runId === r3).map((x) => x.phase),
      ["approaching", "kiss_glow", "card_transfer", "connected"],
    );

    // Reduced motion fast settle.
    reduced = true;
    now = 6_000;
    const r4 = ctrl.trigger();
    assert.equal(ctrl.currentPhase, "card_transfer");
    advanceTo(6_000 + MOBILE_BUMP_REDUCED_SETTLE_MS);
    assert.equal(ctrl.currentPhase, "connected");
    assert.deepEqual(
      history.filter((x) => x.runId === r4).map((x) => x.phase),
      ["card_transfer", "connected"],
    );

    ctrl.dispose();
    assert.equal(ctrl.pendingTimerCount, 0);
    assert.equal(timers.size, 0);
  });

  test("copy across all phases has zero emoji and zero external brand names", () => {
    const phases: MobilePartnerBumpPhase[] = ["idle", "approaching", "kiss_glow", "card_transfer", "connected"];
    for (const phase of phases) {
      for (const hasInvite of [false, true]) {
        const meta = resolveMobilePartnerBumpMeta({ phase, hasInvite, peerName: "苏安" });
        const joined = `${meta.statusLabel} ${meta.actionLabel} ${meta.peerBadgeText}`;
        assert.equal(EMOJI_RE.test(joined), false);
        assert.equal(FORBIDDEN_EXTERNAL_RE.test(joined), false);
      }
    }
  });
});
