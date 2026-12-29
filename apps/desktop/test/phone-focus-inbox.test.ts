import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assistantPhoneStore, deriveLivePhoneThreadsFromItems, openAssistantPhoneThread, updateAssistantPhoneDraft,
  resetAssistantPhoneSession, type AssistantPhoneAccount,
} from "../src/lib/assistantPhoneState";
import { briefKey, mergePhoneInbox, threadAccount, type PartnerInbox } from "../src/lib/phoneInbox";
import {
  backInPhone, filterInbox, launchPhoneSection, openPartnerPage, openPhone, openPhoneBrief,
  phoneNavigationStore, resetPhoneNavigation,
} from "../src/lib/phoneNavigation";

const accounts = ["one", "two"].map((name): AssistantPhoneAccount => ({
  id: "opaque-" + name, displayName: name, bindingId: name, connectorId: "shared", assistantId: "main",
  channel: "qq", channelLabel: "应用", enabled: true, liveState: "connected", unreadCount: 0, pendingCount: 0,
}));
const midnight = new Date(0).setHours(0, 0, 0, 0);
const threads = deriveLivePhoneThreadsFromItems(accounts.map(({bindingId}, i) => ({
  id: String(i), text: "同名群 " + bindingId, ts: midnight + (i ? 1 : -1), role: "user",
  origin: { channel: "qq", chatType: "group", connectorId: bindingId, threadId: "same" },
})), "main", "助理");
const briefs = ["feed:a", "feed"].map((name, i) => ({
  source: { id: name, name }, item: { feedId: name, id: "same", title: name, publishedAt: i ? undefined : midnight },
}));
const room = { id: "same", kind: "group" as const, title: "伙伴群", lastSeq: 1,
  createdAt: midnight, updatedAt: midnight, members: [], createdBy: "other" };
const last = {
  roomId: room.id, roomSeq: 1, msgId: "new", senderIdentityId: "other", senderDeviceId: "sender",
  senderDisplayName: "伙伴", kind: "group" as const, keyEpoch: 1, text: "只在解锁后可见", verified: true,
  createdAt: midnight + 2,
};
const partners: PartnerInbox = {
  ready: true, vaultLocked: false, identity: { identityId: "owner" }, unreadByRoom: { same: 1 },
  rooms: [room], messagesByRoom: { same: [last] },
};

test("a shared room name, channel or connector never merges account histories", () => {
  assert.equal(threads.length, accounts.length);
  assert.equal(new Set(threads.map(t => t.id)).size, accounts.length);
  for (const account of accounts) {
    const found = threads.filter(t => threadAccount(t, accounts) === account);
    assert.equal(found.length, 1);
    assert.deepEqual(found[0].messages.map(m => m.text), ["同名群 " + account.bindingId]);
  }
  const [thread] = threads;
  const old = accounts.map(a => ({...a, bindingId: undefined}));
  assert.equal(threadAccount({...thread, bindingId: undefined}, accounts), undefined);
  assert.equal(threadAccount({...thread, connectorId: "shared"}, old), undefined);
  assert.equal(threadAccount({...thread, connectorId: "shared"}, old.slice(0,1)), old[0]);
  assert.equal(threadAccount({...thread, assistantId: "elsewhere"}, accounts), undefined);
  assert.equal(threadAccount({...thread, connectorId:"shared", bindingId:"revoked"}, accounts), undefined);
});

test("the inbox sorts across midnight by source event time, with stable untimed entries and disjoint filters", () => {
  const all = mergePhoneInbox("all", threads, partners, briefs);
  assert.deepEqual(all.map(entry => entry.kind), ["partners","social","updates","social","updates"]);
  assert.equal(new Set(all.map(entry => entry.key)).size, all.length);
  for (const filter of ["partners", "social", "updates"] as const) {
    assert.deepEqual(mergePhoneInbox(filter, threads, partners, briefs), all.filter(r => r.kind === filter));
  }
  for (const unavailable of [null, {ready:false}, {vaultLocked:true}, {identity:null}]) {
    const state = unavailable && {...partners, ...unavailable};
    assert.deepEqual(mergePhoneInbox("all", threads, state, briefs), all.filter(r => r.kind !== "partners"));
  }
  for (const invalid of [{verified:false}, {decryptError:"unavailable"}]) {
    const state = {...partners, messagesByRoom:{same:[{...last, ...invalid}]}};
    const [entry] = mergePhoneInbox("partners", threads, state, briefs);
    assert.ok(entry.kind === "partners");
    assert.equal(entry.preview, "消息待核验");
    assert.equal(entry.unread, 1);
  }
});

test("palette and shortcut return restore the exact account, draft, brief or group, without stacking tabs", t => {
  t.after(() => {resetPhoneNavigation(); resetAssistantPhoneSession();});
  const nav = phoneNavigationStore.get;
  openPhone("messages");
  filterInbox("social", accounts[0].id);
  openAssistantPhoneThread("conversation");
  updateAssistantPhoneDraft("conversation","原稿");
  launchPhoneSection("subscriptions");
  openPhone("dress");
  assert.ok(backInPhone());
  assert.equal(nav().sourceFocus,"subscriptions");
  assert.ok(backInPhone());
  assert.equal(nav().filter,"social");
  assert.equal(assistantPhoneStore.get().activeAccountId, accounts[0].id);
  assert.equal(assistantPhoneStore.get().activeThreadId, "conversation");
  assert.equal(assistantPhoneStore.get().draftsByKey.conversation, "原稿");
  openAssistantPhoneThread(null);
  openPhone("sources");
  assert.equal(assistantPhoneStore.get().activeAccountId, accounts[0].id);
  filterInbox("updates");
  assert.equal(assistantPhoneStore.get().activeAccountId, null);
  openPhoneBrief(briefKey(briefs[0]));
  openPhone("dress");
  assert.ok(backInPhone());
  assert.equal(nav().briefKey,briefKey(briefs[0]));
  assert.ok(backInPhone());
  assert.equal(nav().filter,"updates");
  assert.equal(backInPhone(),false);
  filterInbox("partners");
  openPartnerPage({kind:"room",id:room.id,from:"messages"});
  openPhone("dress");
  assert.ok(backInPhone());
  assert.equal(nav().page?.kind,"room");
  assert.ok(backInPhone());
  assert.equal(nav().filter, "partners");
  openPhone("messages");
  assert.equal(nav().filter,"all");
  assert.equal(backInPhone(),false);
});
