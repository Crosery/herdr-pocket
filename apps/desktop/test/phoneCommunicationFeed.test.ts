import assert from "node:assert/strict";
import { test } from "node:test";
import type { AssistantItem, PhoneTeamContact, PhoneTeamMessage, PhoneTeamSummary, TeaDecryptedMessage } from "@herdr-pocket/protocol";
import { communicationEvents, type CommunicationInput } from "../src/lib/phoneCommunicationFeed";
import {
  deriveLivePhoneThreadsFromItems, type AssistantPhoneAccount, type AssistantPhoneLiveActivity,
  type AssistantPhoneMessage, type AssistantPhoneThread,
} from "../src/lib/assistantPhoneTypes";
import type { PartnerInbox } from "../src/lib/phoneInbox";
import { rememberTeamPage, restrictTeamHistory } from "../src/lib/phoneTeamState";
import { PROJECT_BOT_LIMITS } from "@herdr-pocket/protocol";

const main: PhoneTeamContact = { id: "main", name: "主助理", enabled: true };
const peer: PhoneTeamContact = { id: "reviewer", name: "小夏", generationUid: "first", enabled: true };
const account: AssistantPhoneAccount = {
  id: "account", assistantId: main.id, bindingId: "binding", connectorId: "connector", channel: "feishu",
  channelLabel: "飞书", enabled: true, liveState: "connected", displayName: "项目账号", unreadCount: 1, pendingCount: 0,
};
const attachment: AssistantPhoneMessage = {
  id: "same", senderKind: "external", senderName: "联络人", text: "", timeLabel: "23:59", createdAt: 100,
  attachments: [{ id: "f", kind: "file", name: "排期表", url: "https://private.example/file" }],
};
const reply: AssistantPhoneMessage = {
  id: "reply", senderKind: "owner_takeover", senderName: "你", text: "机主答复", timeLabel: "00:01", createdAt: 300,
  deliveryState: "unverified",
};
const thread: AssistantPhoneThread = {
  id: "same", assistantId: main.id, channel: "feishu", channelLabel: "飞书", title: "项目群", chatType: "thread",
  bindingId: account.bindingId, connectorId: account.connectorId, roomId: "room", externalThreadId: "topic",
  avatarInitial: "群", timeLabel: "00:01", senderSummary: "", snippet: "摘要不是另一条消息", unreadCount: 1,
  status: "taken_over", takenOver: true, lastMessageAt: 300, messages: [attachment, reply],
};
const room: PhoneTeamSummary = {
  roomId: "same", kind: "dm", name: peer.name, members: [main, peer], updatedAt: 400, sequence: 2,
  preview: "最新摘要", unread: 1,
};
const question: PhoneTeamMessage = {
  id: "same", roomId: room.roomId, sequence: 1, sender: main, origin: "assistant", createdAt: 200, text: "请内部核对",
};
const answer: PhoneTeamMessage = {
  ...question, id: "answer", sequence: 2, sender: peer, text: "已核对，完整答复" + "。".repeat(90), createdAt: 400,
};
const open: TeaDecryptedMessage = {
  roomId: "same", roomSeq: 1, msgId: "same", senderIdentityId: "partner", senderDeviceId: "viewer",
  senderDisplayName: "小杨", kind: "group", keyEpoch: 2, text: "解密的伙伴消息", verified: true, createdAt: 500,
};
const partners: PartnerInbox = {
  rooms: [{ id: "same", kind: "group", title: "伙伴群", createdAt: 1, updatedAt: 800, createdBy: "person", lastSeq: 2,
    members: ["person", "partner"].map(identityId => ({
      identityId, displayName: "伙伴", role: "member", signPublicKey: "", dhPublicKey: "", fingerprint: "",
      leftAt: null, joinedAt: 1, keyEpoch: 2,
    })) }],
  ready: true, vaultLocked: false, identity: { identityId: "person" }, unreadByRoom: { same: 1 },
  messagesByRoom: { same: [open, { ...open, roomSeq: 2, msgId: "other", senderIdentityId: "person", text: "伙伴回复", createdAt: 600 }] },
};
const trace: AssistantPhoneLiveActivity = {
  assistantId: main.id, threadId: thread.id, opId: "same", seq: 4, stage: "failed", statusText: "", channel: "feishu", updatedAt: 700,
};
const input: CommunicationInput = {
  self: main, rooms: [room], messagesByRoom: new Map([[room.roomId, [question, answer]]]),
  threads: [thread], partners, traces: [trace], items: [], ownerName: main.name, accounts: [account],
};

test("one event per authoritative message, not per room; actions have independent ids, stable destinations and no side effects", () => {
  const snapshot = structuredClone(input);
  const events = communicationEvents(input);
  assert.deepEqual(events.map(e => e.at), [700, 600, 500, 400, 300, 200, 100]);
  assert.equal(new Set(events.map(e => e.id)).size, events.length);
  assert.deepEqual(events.map(e => e.target?.kind), ["social", "partners", "partners", "team", "social", "team", "social"]);
  assert.ok(events.every(e => e.target?.id === "same"));
  assert.equal(events[0]?.attention, true);
  assert.match(events[0]!.detail, /发送失败/);
  assert.match(events[1]!.source, /发出/);
  assert.match(events[4]!.source, /代发.*待核实/);
  assert.equal(events[4]?.attention, true);
  assert.equal(events[3]?.detail, answer.text);
  assert.match(events.at(-1)!.detail, /排期表/);
  assert.doesNotMatch(JSON.stringify(events), /private\.example|最新摘要|另一条消息/);
  assert.deepEqual(input, snapshot);
});

test("a cached older team page does not hide the latest known summary; opening it upgrades the same event, not a duplicate", () => {
  const teamOnly = { ...input, threads: [], partners: null };
  const before = communicationEvents({ ...teamOnly, messagesByRoom: new Map([["same", [question, question]]]) });
  assert.deepEqual(before.map(e => e.detail), [room.preview, question.text]);
  assert.match(before[0]!.source, /摘要/);
  const after = communicationEvents(teamOnly);
  assert.equal(before[0]?.id, after[0]?.id);
  assert.equal(after[0]?.detail, answer.text);
  assert.equal(communicationEvents({ ...teamOnly, rooms: [{ ...room, sequence: 0, preview: "" }] }).length, 0);
  const group = { ...room, kind: "group" as const, name: "小组" };
  const groupFeed = communicationEvents({ ...teamOnly, self: peer, rooms: [group] });
  assert.match(groupFeed[0]!.source, /群聊.*发出/);
  assert.match(groupFeed[1]!.source, /收到/);
  assert.equal(groupFeed[0]?.title, group.name);
  assert.notEqual(groupFeed[0]?.id, after[0]?.id);
});

test("generation, active binding, exact topic, scoped cache and partner membership are hard read boundaries", () => {
  const stale = { ...peer, generationUid: "second" };
  const oldThread = { ...thread, assistantId: peer.id, assistantGeneration: peer.generationUid };
  assert.deepEqual(communicationEvents({ ...input, self: stale, threads: [oldThread],
    accounts: [{ ...account, assistantId: peer.id }], traces: [{ ...trace, assistantId: peer.id }] }), []);
  for (const accounts of [[], [{ ...account, enabled: false }], [{ ...account, bindingId: "rebound" }]]) {
    assert.deepEqual(communicationEvents({ ...input, accounts, rooms: [], partners: null }), []);
  }
  assert.deepEqual(communicationEvents({ ...input, rooms: [], partners: null,
    threads: [thread, { ...thread, externalThreadId: "elsewhere" }] }), []);
  assert.deepEqual(communicationEvents({ ...input, partners: null, rooms: [], threads: [] }), []);
  for (const hidden of [
    { ...partners, ready: false }, { ...partners, vaultLocked: true }, { ...partners, identity: { identityId: "other" } },
    { ...partners, messagesByRoom: { same: [{ ...open, verified: false }, { ...open, decryptError: "private" }, { ...open, roomId: "other" }] } },
  ]) assert.deepEqual(communicationEvents({ ...input, partners: hidden, rooms: [], threads: [] }), []);
});

test("legacy mirror timestamps only enrich corresponding authorized messages, never owner chat, private steps or stale connectors", () => {
  const legacy = (id: string, ts: number): AssistantItem => ({
    id, ts, role: "user", text: "来自外部 " + id,
    origin: { channel: "feishu", chatType: "group", connectorId: "connector", threadId: "group" },
  });
  const items: AssistantItem[] = [legacy("one", 60), legacy("two", 61), { id: "ordinary", ts: 200, role: "user", text: "私人" },
    { id: "private", ts: 201, role: "assistant", text: "机主答复不能引用", thinking: "私密" },
    { ...legacy("unavailable", 80), origin: { ...legacy("unavailable", 80).origin!, connectorId: "other" } }];
  const [allowed] = deriveLivePhoneThreadsFromItems(items.slice(0, 2), "main", "主助理");
  const old = { ...allowed!, messages: allowed!.messages.map(m => ({ ...m, createdAt: undefined })) };
  const result = communicationEvents({ ...input, threads: [old], items, partners: null, rooms: [],
    accounts: [{ ...account, bindingId: undefined }] });
  assert.deepEqual(result.map(e => [e.at, e.detail]), [[61, "来自外部 two"], [60, "来自外部 one"]]);
});

test("untimed messages sort after real source times; duplicate ids and superseded receipt phases cannot double count", () => {
  const noDate = { ...reply, createdAt: undefined };
  const duplicate = { ...attachment, externalMessageId: "external-1" };
  const entries = communicationEvents({ ...input, rooms: [], partners: null,
    threads: [{ ...thread, messages: [duplicate, { ...duplicate, id: "same-copy" }, noDate], lastMessageAt: undefined }],
    traces: [trace, { ...trace, seq: 1, stage: "reading", updatedAt: 800 }, { ...trace, channel: "qq" }] });
  assert.deepEqual(entries.map(e => e.at), [700, 100, undefined]);
  assert.equal(entries[0]?.attention, true);
  assert.match(entries[0]!.detail, /发送失败/);
});

test("a reused specialist id or a revoked binding cannot unlock a previous generation's social message or activity", () => {
  const assigned = { ...account, assistantId: peer.id };
  const source = { ...thread, assistantId: peer.id, assistantGeneration: peer.generationUid };
  const options = { ...input, self: peer, accounts: [assigned], rooms: [], traces: [{ ...trace, assistantId: peer.id }] };
  for (const generation of [undefined, "yesterday", 1]) {
    const stale = { ...source, assistantGeneration: generation };
    assert.deepEqual(communicationEvents({ ...options, threads: [stale] }), []);
  }
  const bound = { ...options, threads: [source] };
  assert.deepEqual(communicationEvents(bound).map(e => e.at), [700, 300, 100]);
  assert.deepEqual(communicationEvents({ ...bound, accounts: [{ ...assigned, bindingId: undefined }] }), []);
  assert.deepEqual(communicationEvents({ ...bound, accounts: [{ ...assigned, liveState: "needs_pairing" }] }), []);
  assert.deepEqual(communicationEvents({ ...bound, accounts: [{ ...assigned, assistantId: "main" }] }), []);
  assert.deepEqual(communicationEvents({ ...bound, self: { ...peer, generationUid: "replacement" } }), []);
});

test("bounded page cache keeps overlapping receipts once and immediately drops inaccessible or reset rooms", () => {
  const previous = rememberTeamPage(undefined, { room, messages: [question] });
  const current = rememberTeamPage(previous, { room, messages: [question, answer] });
  assert.deepEqual(previous.get(room.roomId), [question]);
  assert.deepEqual(current.get(room.roomId), [question, answer]);
  assert.equal(restrictTeamHistory(current, [room]), current);
  assert.equal(restrictTeamHistory(current, [])?.size, 0);
  assert.equal(restrictTeamHistory(current, [{ ...room, sequence: 1 }])?.size, 0);
  const body = Array.from({ length: PROJECT_BOT_LIMITS.maxItemsPerProject }, (_, i) =>
    ({ ...question, id: String(i), sequence: i + 1, roomId: "another" }));
  const full = rememberTeamPage(current, { room: { ...room, roomId: "another", sequence: body.length }, messages: body });
  assert.equal(full.get("another")?.length, body.length);
  assert.ok(!full.has(room.roomId));
});
