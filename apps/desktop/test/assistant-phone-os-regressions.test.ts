import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { SOCIAL_PHONE_ACTIVITY_WINDOW } from "@herdr-pocket/protocol";
import {
  applySocialPhoneLiveEvent as apply,
  assistantPhoneStore as store,
  clearAssistantPhonePreviewSeed,
  completeAssistantPhoneReceiptHold as settle,
  hydrateSocialPhoneSnapshot,
  makePhoneIsolationKey,
  setAssistantPhoneOpen as open,
  updateAssistantPhoneDraft,
  type AssistantPhoneLiveActivity,
  type AssistantPhoneWakeGuards,
} from "../src/lib/assistantPhoneState";
import { openPhone, phoneNavigationStore, resetPhoneNavigation, showAssistantPhone } from "../src/lib/phoneNavigation";
import { settingsStore } from "../src/lib/store";

const clear: AssistantPhoneWakeGuards = {
  bodyWidth: 1440,
  hasOpenModal: false,
  isComposingMain: false,
  isImeActive: false,
  isOwnerEditingApproval: false,
  isOwnerInTakeover: false,
  isOwnerViewingOtherThread: false,
  isOwnerViewingOtherAssistant: false,
  wouldShiftMainComposer: false,
};
function event(
  opId: string,
  seq = 1,
  stage: AssistantPhoneLiveActivity["stage"] = "reading",
): AssistantPhoneLiveActivity {
  return { opId, turnId: "turn:" + opId, seq, stage, assistantId: "main", statusText: "", updatedAt: seq };
}
const original = settingsStore.get();
afterEach(() => {
  settingsStore.set(() => original);
  clearAssistantPhonePreviewSeed();
  resetPhoneNavigation();
});

test("a manual collapse suppresses every concurrent turn, not only the foreground activity", () => {
  apply(event("a"), clear);
  apply(event("b"), clear);
  assert.equal(store.get().liveActivity?.extraActiveCount, 1);
  open(false);
  for (const id of ["a", "b"]) {
    apply(event(id, 2, "sending"), clear);
    apply(event(id, 3, "sent"), clear);
    assert.equal(store.get().open, false);
  }
  apply(event("new"), clear);
  assert.equal(store.get().presenceMode, "auto_preview");
});

test("a silent completion preserves parallel work; pinned receipts expire without closing the phone", () => {
  apply(event("a"), clear);
  apply(event("b"), clear);
  apply({ ...event("a", 2), settled: true }, clear);
  assert.equal(store.get().liveActivity?.opId, "b");
  assert.equal(store.get().presenceMode, "auto_preview");
  open(true);
  apply(event("b", 2, "failed"), clear);
  settle();
  assert.equal(store.get().presenceMode, "pinned");
  assert.equal(store.get().liveActivity, null);
  assert.equal(store.get().open, true);
});

test("replays are inert, receipts respect every interaction guard, deduplication stays bounded", () => {
  for (const key of Object.keys(clear).filter((k) => k !== "bodyWidth")) {
    const e = event(key);
    assert.equal(apply({ ...e, isReplay: true }, clear), false);
    assert.equal(apply(e, { ...clear, [key]: true }), true);
    assert.equal(apply(e, clear), false);
    assert.equal(store.get().open, false);
    apply({ ...event(key, 2), settled: true }, clear);
  }
  for (let i = 0; i <= SOCIAL_PHONE_ACTIVITY_WINDOW; i++) {
    apply({ ...event("op:" + i), settled: true }, clear);
  }
  assert.equal(Object.keys(store.get().seenOpSeqByOpId).length, SOCIAL_PHONE_ACTIVITY_WINDOW);
  assert.equal(store.get().open, false);
});

test("returning to an account roster restores both route and panel, without leaking across a replacement assistant", () => {
  const hydrate = (generationUid: string) =>
    hydrateSocialPhoneSnapshot({
      assistants: ["main", "other"].map((id) => ({
        id,
        name: id,
        roleLabel: id,
        generationUid: id === "main" ? generationUid : id,
        connectedChannels: [],
      })),
      accounts: [],
      threads: [],
      onlineChannelCount: 0,
    });
  hydrate("former");
  openPhone("accounts");
  open(false);
  showAssistantPhone("main");
  assert.equal(store.get().accountRosterOpen, true);
  showAssistantPhone("other");
  assert.equal(store.get().accountRosterOpen, false);
  showAssistantPhone("main");
  assert.equal(store.get().accountRosterOpen, true);
  showAssistantPhone("other");
  hydrate("replacement");
  showAssistantPhone("main");
  assert.equal(phoneNavigationStore.get().route, "messages");
  assert.equal(store.get().accountRosterOpen, false);
});

test("device changes invalidate phone snapshots, navigation, unsent drafts and live activity", () => {
  openPhone("sources");
  updateAssistantPhoneDraft("room", "仅此设备");
  apply(event("open"), clear);
  settingsStore.set({ deviceId: "next-device" });
  assert.equal(phoneNavigationStore.get().route, "messages");
  assert.deepEqual(store.get().draftsByKey, {});
  assert.equal(store.get().liveActivity, null);
  assert.equal(store.get().open, false);
});

test("opaque identifiers containing separators cannot collide with another workspace's draft", () => {
  const threadId = "same";
  const key = makePhoneIsolationKey({ workspaceId: "workspace::other", assistantId: "main", threadId });
  assert.notEqual(key, makePhoneIsolationKey({ workspaceId: "workspace", assistantId: "other::main", threadId }));
});
