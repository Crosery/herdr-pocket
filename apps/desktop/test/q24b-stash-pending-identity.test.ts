import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  bindRestoredComposerDraftTarget,
  canRestoreStashedUnsentDraft,
  clearAllStashedUnsentDrafts,
  clearRestoredComposerDraftTarget,
  getRestoredComposerDraftTarget,
  getStashedUnsentDrafts,
  isStashedDraftIdentityPending,
  popStashedUnsentDraftForEdit,
  snapshotDesktopDeliveryTarget,
  stashUnsentDraftForEdit,
  verifyDesktopLiveTarget,
} from "../src/lib/agentDeliveryGuard.ts";
import type { StagedAttachment } from "../src/lib/dropPreview.ts";

const AGENT_KEY = "demo/hc:1";
const ATT: StagedAttachment = {
  id: "att-1",
  name: "layout.png",
  kind: "image",
  hostRef: "/workspace/demo/layout.png",
  sourceHostId: "demo",
  size: 128,
  mime: "image/png",
};

afterEach(() => {
  clearAllStashedUnsentDrafts();
});

describe("Q24b Desktop stashed draft pending-identity & restored target fence", () => {
  test("blocks restore while sessionKey is missing/blank or PID rotated, preserves stash, allows restore only when A returns, and pins restored target through manual send", () => {
    const stashed = stashUnsentDraftForEdit(AGENT_KEY, "乙稿，请保留示意图。", [ATT], "claude:A", 101);
    assert.ok(stashed);

    // 1. Missing sessionKey on same PID -> pending, restore disabled & pop refused, stash preserved
    const gapSamePid = { sessionKey: undefined, programPid: 101, isShell: false, exitedToShell: false };
    assert.equal(isStashedDraftIdentityPending(stashed, gapSamePid), true);
    assert.equal(canRestoreStashedUnsentDraft(stashed, gapSamePid), false);
    assert.equal(
      popStashedUnsentDraftForEdit(AGENT_KEY, { id: stashed.id, expectedSessionKey: undefined, expectedProgramPid: 101, exitedToShell: false }),
      null,
    );
    assert.equal(getStashedUnsentDrafts(AGENT_KEY).length, 1);

    // 2. Missing/blank sessionKey on new PID -> mismatch & pending, hidden from live banner & pop refused
    for (const bad of [
      { sessionKey: undefined, programPid: 202, exitedToShell: false },
      { sessionKey: "   ", programPid: 202, exitedToShell: false },
      { sessionKey: undefined, programPid: undefined, exitedToShell: false },
      { sessionKey: "claude:B", programPid: 202, exitedToShell: false },
      { sessionKey: undefined, programPid: 202, exitedToShell: true },
    ]) {
      assert.equal(canRestoreStashedUnsentDraft(stashed, bad), false);
      assert.equal(
        popStashedUnsentDraftForEdit(AGENT_KEY, {
          id: stashed.id,
          expectedSessionKey: bad.sessionKey,
          expectedProgramPid: bad.programPid,
          exitedToShell: bad.exitedToShell,
        }),
        null,
      );
    }
    assert.equal(getStashedUnsentDrafts(AGENT_KEY).length, 1);

    // 3. Original session A returns -> restore succeeds with full text + attachment
    const liveA = { deviceId: "demo", harness: "claude", sessionKey: "claude:A", programPid: 101, isShell: false, exitedToShell: false };
    assert.equal(canRestoreStashedUnsentDraft(stashed, liveA), true);
    const restored = popStashedUnsentDraftForEdit(AGENT_KEY, {
      id: stashed.id,
      expectedSessionKey: liveA.sessionKey,
      expectedProgramPid: liveA.programPid,
      exitedToShell: false,
    });
    assert.ok(restored);
    assert.equal(restored.text, "乙稿，请保留示意图。");
    assert.equal(restored.attachments[0]?.id, ATT.id);

    // 4. Pin restored target -> send to A passes, send after silent swap to B fails
    const targetA = snapshotDesktopDeliveryTarget(liveA);
    bindRestoredComposerDraftTarget(AGENT_KEY, targetA);
    assert.equal(verifyDesktopLiveTarget(getRestoredComposerDraftTarget(AGENT_KEY), liveA, true, { requireOnline: false }).ok, true);
    const liveB = { ...liveA, sessionKey: "claude:B", programPid: 202 };
    assert.equal(verifyDesktopLiveTarget(getRestoredComposerDraftTarget(AGENT_KEY), liveB, true, { requireOnline: false }).ok, false);
    clearRestoredComposerDraftTarget(AGENT_KEY);
    assert.equal(getRestoredComposerDraftTarget(AGENT_KEY), undefined);
  });
});
