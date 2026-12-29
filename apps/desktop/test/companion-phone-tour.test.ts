import assert from "node:assert/strict";
import test from "node:test";
import { companionTourSteps } from "../src/lib/assistantOnboardingFlow";
import { guardPhoneTourPress, snapshotPhoneTour } from "../src/lib/companionTourState";
import { assistantPhoneStore } from "../src/lib/assistantPhoneState";
import { phoneSkinStore } from "../src/lib/phoneSkinStore";
import {
  closeInteractiveTutorialReplay, openInteractiveTutorialReplay, openPhoneTutorialReplay, tutorialReplayStore,
} from "../src/lib/tutorialReplay";

test("phone tour: all availability combinations retain real entry, sources and dress; no synthetic social steps", () => {
  for (const teammate of [false, true]) for (const activity of [false, true]) for (const partner of [false, true]) {
    const route = companionTourSteps({ teammate, activity, partner });
    assert.equal(route.at(0), "open");
    assert.equal(route.at(-2), "sources");
    assert.equal(route.at(-1), "dress");
    assert.equal(route.includes("switch"), teammate);
    assert.equal(route.includes("receipt"), activity);
    assert.equal(route.includes("partner"), partner);
    assert.equal(new Set(route).size, route.length);
  }
});

test("phone tour: restore navigation and preview, never overwrite drafts, fresh events or approval decisions", () => {
  const state = assistantPhoneStore.get();
  const skin = phoneSkinStore.get();
  const original = {
    ...state, open: true, accountRosterOpen: true, accountSearchQuery: "工作群",
    editingApprovalId: "review", approvalEditText: "暂存",
    assistants: [{id: state.activeAssistantId, name:"助理", roleLabel:"主助理", generation:1, connectedChannels:[]}],
    draftsByKey: { conversation:"草稿" },
  };
  const preview = { ...skin, tryOnTargetAssistantId: original.activeAssistantId, tryOnDraft: { skinId: skin.globalSkinId } };
  const saved = snapshotPhoneTour(original, preview, null);
  const current = {
    ...original, open:false, accountRosterOpen:false, accountSearchQuery:"",
    settledApprovalIds:{ review:"rejected" as const }, draftsByKey: { conversation:"仍在编辑" },
    seenOpSeqByOpId: { inbound:1 },
  };
  const patch = saved.restore(current, null);
  assert.ok(patch);
  const next = { ...current, ...patch };
  assert.equal(next.open, true);
  assert.equal(next.accountSearchQuery, original.accountSearchQuery);
  assert.equal(next.editingApprovalId, null);
  assert.equal(next.approvalEditText, "");
  assert.equal(next.draftsByKey.conversation, current.draftsByKey.conversation);
  assert.deepEqual(next.seenOpSeqByOpId, current.seenOpSeqByOpId);
  assert.deepEqual(saved.tryOn.tryOnDraft, preview.tryOnDraft);
  assert.equal("globalSkinId" in saved.tryOn, false);
  assert.equal(saved.restore(current, "demo://local"), null);
  assert.equal(saved.restore({ ...current, previewActive: !original.previewActive }, null), null);
  assert.equal(saved.restore({ ...current, assistants: current.assistants.map(a => ({...a, generation:a.generation+1})) }, null), null);
});

test("phone tour: direct replay does not replace the next ordinary workspace tour", () => {
  openPhoneTutorialReplay();
  assert.deepEqual(tutorialReplayStore.get(), { open:true, phoneOnly:true });
  closeInteractiveTutorialReplay();
  assert.equal(tutorialReplayStore.get().open, false);
  openInteractiveTutorialReplay();
  assert.deepEqual(tutorialReplayStore.get(), { open:true, phoneOnly:false });
  closeInteractiveTutorialReplay();
});

test("phone tour: deferred outside dismissal must never receive a coach press, but phone controls remain clickable", () => {
  for (const onCoach of [true, false]) {
    const event = new Event("pointerdown", { cancelable:true, bubbles:true });
    guardPhoneTourPress(event, onCoach);
    assert.equal(event.cancelBubble, onCoach);
    assert.equal(event.defaultPrevented, onCoach);
  }
});
