import assert from "node:assert/strict";
import { test } from "node:test";
import { phoneTeamIdentity, samePhoneTeamIdentity, type PhoneTeamContact, type PhoneTeamPage } from "@herdr-pocket/protocol";
import { PhoneTeamDemo } from "../src/lib/phoneTeamDemo";
import { checkedTeamOverview, checkedTeamPage, mergeTeamPages, teamKey, teamName, teamSummary, TeamDrafts } from "../src/lib/phoneTeamState";

const chief: PhoneTeamContact = { id: "main", name: "主助理", enabled: true };
const analyst: PhoneTeamContact = { id: "analyst", generationUid: "first", name: "同名", enabled: true };
const reviewer: PhoneTeamContact = { id: "reviewer", generationUid: "second", name: "同名", enabled: true };
const renewed = { ...analyst, generationUid: "new" };
function setup() {
  const demo = new PhoneTeamDemo();
  demo.setRoster([chief, analyst, reviewer]);
  const dm = demo.command(chief, { action: "direct", peer: phoneTeamIdentity(analyst) }).room;
  return { demo, dm };
}

test("one room changes sides, not author or delivery proof; no mock model answers or external contacts", () => {
  const { demo, dm } = setup();
  assert.deepEqual(demo.overview(analyst).contacts, [chief]);
  assert.deepEqual(demo.overview(chief).contacts, [analyst, reviewer]);
  const reverse = demo.command(analyst, { action: "direct", peer: chief });
  assert.equal(reverse.room.roomId, dm.roomId);
  assert.deepEqual(reverse.messages, []);
  const input = { action: "takeover" as const, text: "排期请核对", roomId: dm.roomId, requestId: "first" };
  const from = demo.command(chief, input);
  assert.deepEqual(demo.command(chief, input), from);
  assert.throws(() => demo.command(chief, { ...input, text: "不可替换" }));
  assert.equal(demo.overview(analyst).rooms[0]?.unread, 1);
  assert.equal(demo.overview(chief).unreadById.analyst, 1);
  const to = demo.page(analyst, dm.roomId);
  assert.deepEqual(from.messages, to.messages);
  assert.match(to.room.preview, /机主代发/);
  assert.equal(from.messages.length, 1);
  assert.equal(from.messages[0]?.origin, "owner_takeover");
  assert.equal(samePhoneTeamIdentity(from.messages[0]!.sender, chief), true);
  assert.equal(samePhoneTeamIdentity(to.messages[0]!.sender, analyst), false);
  assert.throws(() => demo.page(reviewer, dm.roomId));
  assert.throws(() => demo.command(analyst, { action: "direct", peer: reviewer }));
  assert.throws(() => demo.command(analyst, { action: "direct", peer: { id: "external-room" } }));
});

test("identity, generation and workspace isolate pages, unread and drafts, including a late response after editing", () => {
  const { demo, dm } = setup();
  const drafts = new TeamDrafts();
  const keys = [
    teamKey("workspace", chief, dm.roomId), teamKey("workspace", analyst, dm.roomId),
    teamKey("workspace", renewed, dm.roomId), teamKey("workspace", analyst, "other-room"),
    teamKey("other-workspace", analyst, dm.roomId),
  ];
  assert.equal(new Set(keys).size, keys.length);
  const first = keys[1]!;
  drafts.change(first, "第一稿");
  const original = drafts.read(first)!;
  drafts.change(first, "第一稿");
  assert.equal(drafts.read(first), original);
  drafts.change(first, "第二稿");
  assert.equal(drafts.confirm(first, original), false);
  assert.equal(drafts.read(first)?.text, "第二稿");
  for (const key of keys.filter(k => k !== first)) assert.equal(drafts.read(key), undefined);
  const old = demo.overview(analyst);
  const page = demo.page(analyst, dm.roomId);
  demo.setRoster([chief, renewed, reviewer]);
  assert.deepEqual(demo.overview(renewed).rooms, []);
  assert.throws(() => checkedTeamOverview(renewed, old));
  assert.throws(() => checkedTeamPage(renewed, page));
  assert.throws(() => checkedTeamPage(analyst, page, "other-room"));
  assert.throws(() => demo.command(chief, { action: "direct", peer: analyst }));
  assert.notEqual(demo.command(chief, { action: "direct", peer: renewed }).room.roomId, dm.roomId);
  assert.equal(drafts.confirm(first, drafts.read(first)!), true);
  assert.equal(drafts.read(first), undefined);
});

test("seeded group traffic: each member reads independently; old pages cannot roll back new receipts", () => {
  const { demo } = setup();
  const members = [chief, analyst, reviewer];
  const group = { action: "group" as const, name: "内部讨论", members: [analyst, reviewer], requestId: "new-group" };
  const { room } = demo.command(chief, group);
  const roomId = room.roomId;
  assert.equal(demo.command(chief, group).room.roomId, roomId);
  assert.throws(() => demo.command(chief, { ...group, members: [analyst, analyst] }));
  assert.throws(() => demo.command(chief, { ...group, name: "重复" }));
  const by: string[] = [];
  const seen = new Map<string, number>();
  let seed = 0x30219;
  const random = (range: number) => { seed = Math.imul(48271, seed) >>> 0; return seed % range; };
  for (let step = 0; step < 180; step++) {
    const actor = members[random(members.length)]!;
    if (random(3)) {
      const request = { action: "takeover" as const, roomId, text: "核对：" + step, requestId: String(step) };
      demo.command(actor, request);
      demo.command(actor, request);
      by.push(actor.id);
    } else {
      const through = random(by.length + 1);
      demo.command(actor, { action: "read", roomId, through });
      seen.set(actor.id, Math.max(through, seen.get(actor.id) ?? 0));
    }
    for (const member of members) {
      const { messages, room } = demo.page(member, roomId);
      assert.equal(room.unread, by.slice(seen.get(member.id) ?? 0).filter(id => id !== member.id).length);
      assert.equal(messages.length, by.length);
    }
  }
  const newest = demo.page(chief, roomId);
  assert.ok(newest.messages.length > 10);
  const last: PhoneTeamPage = { ...newest, messages: newest.messages.slice(-5) };
  const previous: PhoneTeamPage = { ...newest, messages: newest.messages.slice(-10, -4),
    room: { ...newest.room, sequence: newest.room.sequence - 4 } };
  const merged = mergeTeamPages(last, previous);
  assert.equal(merged.room.sequence, newest.room.sequence);
  assert.deepEqual(merged.messages, newest.messages.slice(-10));
  assert.equal(merged.before, merged.messages[0]?.sequence);
  assert.deepEqual(mergeTeamPages({ ...previous, messages: previous.messages.slice(0, 1) }, last).messages, last.messages);
  assert.throws(() => checkedTeamPage(chief, { ...last, messages: [{ ...last.messages[0]!, roomId: "foreign" }] }));
});

test("same-name phones remain distinguishable, folded badge results contain no private bodies", () => {
  const { demo, dm } = setup();
  const roster = [chief, analyst, reviewer];
  const shown = teamSummary(chief, dm, chief.name, roster);
  assert.equal(shown.name, teamName(analyst, roster, chief.name));
  assert.notEqual(shown.name, teamName(reviewer, roster, chief.name));
  assert.ok(shown.name.includes(analyst.id));
  demo.command(chief, { action: "takeover", roomId: dm.roomId, requestId: "single", text: "折叠时不应拉取正文" });
  const badge = demo.badges(analyst);
  assert.deepEqual(Object.keys(badge).sort(), ["self", "unreadById"]);
  assert.equal(badge.unreadById.analyst, 1);
  const group = demo.command(chief, { action: "group", requestId: "group", members: [analyst, reviewer], name: "协作组" });
  demo.command(analyst, { action: "takeover", roomId: group.room.roomId, requestId: "old", text: "仅旧代成员" });
  demo.setRoster([chief, renewed, reviewer]);
  assert.equal(demo.badges(renewed).unreadById.analyst, undefined);
  assert.throws(() => demo.page(renewed, group.room.roomId));
  assert.equal(demo.overview(renewed).rooms.length, 0);
  const oldSender = demo.page(chief, group.room.roomId).messages[0]!.sender;
  assert.equal(samePhoneTeamIdentity(renewed, oldSender), false);
});
