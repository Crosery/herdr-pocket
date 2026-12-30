import assert from "node:assert/strict";
import test from "node:test";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

installMobileTsxHooks({ namespace: "q24b-mobile-stash", stubs: {} });

const {
  bindRestoredMobileDraftTarget,
  canRestoreStashedMobileUnsentDraft,
  clearAllStashedMobileUnsentDrafts,
  clearRestoredMobileDraftTarget,
  getRestoredMobileDraftTarget,
  getStashedMobileUnsentDrafts,
  isStashedMobileDraftIdentityPending,
  popStashedMobileUnsentDraftForEdit,
  snapshotMobileDeliveryTarget,
  stashMobileUnsentDraftForEdit,
  verifyMobileLiveTarget,
} = await import("../src/lib/mobileDeliveryGuard.ts");

const AGENT_KEY = "dev/hc:demo";
const PICS = [{ id: "pic-b", name: "乙图.png" }, { id: "file-b", name: "乙文.txt" }];

test("Q24b Mobile: refuses restore while sessionKey is missing/blank or PID changed, allows restore when original session returns, and pins restored target", () => {
  clearAllStashedMobileUnsentDrafts();
  try {
    const stashed = stashMobileUnsentDraftForEdit(AGENT_KEY, "乙稿：整理标题", PICS, "first", 31);
    assert.ok(stashed);

    for (const pending of [
      { sessionKey: undefined, programPid: 31, exitedToShell: false },
      { sessionKey: undefined, programPid: 32, exitedToShell: false },
      { sessionKey: undefined, programPid: undefined, exitedToShell: false },
      { sessionKey: "  ", programPid: 32, exitedToShell: false },
      { sessionKey: "second", programPid: 32, exitedToShell: false },
      { sessionKey: undefined, programPid: 32, exitedToShell: true },
    ]) {
      assert.equal(canRestoreStashedMobileUnsentDraft(stashed, pending), false);
      assert.equal(
        popStashedMobileUnsentDraftForEdit(AGENT_KEY, {
          id: stashed.id,
          expectedSessionKey: pending.sessionKey,
          expectedProgramPid: pending.programPid,
          exitedToShell: pending.exitedToShell,
        }),
        null,
      );
    }
    assert.equal(isStashedMobileDraftIdentityPending(stashed, { sessionKey: undefined, programPid: 31 }), true);
    assert.equal(getStashedMobileUnsentDrafts(AGENT_KEY).length, 1);

    const liveFirst = { deviceId: "dev", harness: "codex", sessionKey: "first", programPid: 31, isShell: false, exitedToShell: false };
    assert.equal(canRestoreStashedMobileUnsentDraft(stashed, liveFirst), true);
    const restored = popStashedMobileUnsentDraftForEdit<(typeof PICS)[number]>(AGENT_KEY, {
      id: stashed.id,
      expectedSessionKey: "first",
      expectedProgramPid: 31,
      exitedToShell: false,
    });
    assert.ok(restored);
    assert.equal(restored.text, "乙稿：整理标题");
    assert.equal(restored.pictures.length, 2);

    const targetFirst = snapshotMobileDeliveryTarget(liveFirst);
    bindRestoredMobileDraftTarget(AGENT_KEY, targetFirst);
    assert.equal(verifyMobileLiveTarget(getRestoredMobileDraftTarget(AGENT_KEY), liveFirst, true, { requireOnline: false }).ok, true);
    assert.equal(
      verifyMobileLiveTarget(getRestoredMobileDraftTarget(AGENT_KEY), { ...liveFirst, sessionKey: "second", programPid: 32 }, true, { requireOnline: false }).ok,
      false,
    );
    clearRestoredMobileDraftTarget(AGENT_KEY);
    assert.equal(getRestoredMobileDraftTarget(AGENT_KEY), undefined);
  } finally {
    clearAllStashedMobileUnsentDrafts();
  }
});
