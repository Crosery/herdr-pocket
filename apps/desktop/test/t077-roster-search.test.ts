import assert from "node:assert/strict";
import test from "node:test";
import { filterRosterBySearch } from "../src/lib/botRosterSearch.ts";

const person = (projectId: string, name: string, specialty = "", skills: string[] = []) => ({
  entry: { projectId, bot: { projectId, name, specialty, skills }, taskLine: "不参与搜索的对话预览" },
  status: "idle", statusLabel: "空闲",
});
const room = (directBotId: string, roomId: string, topicName?: string) => ({
  roomId, directBotId, topicName, kind: "direct" as const,
  get messages(): never { throw Error("Search must not inspect message history"); },
});
const writer = person("writer", "小林", "写作与润色", ["文案校对"]);
const analyst = person("review", "小林", "数据分析", ["SQL"]);
const roster = Object.freeze([writer, analyst]);

test("empty search restores the original people; name, specialty and skills preserve roster order", () => {
  const rooms = [room("writer", "check", "校对")];
  const all = filterRosterBySearch(roster, rooms, "　 ");
  assert.deepEqual(all, roster);
  assert.equal(all[0], writer);
  assert.deepEqual(filterRosterBySearch(roster, rooms, " 小林 "), roster);
  assert.deepEqual(filterRosterBySearch(roster, rooms, "分析"), [analyst]);
  assert.deepEqual(filterRosterBySearch(roster, rooms, " sQl "), [analyst]);
  const matches = filterRosterBySearch(roster, rooms, "校对");
  assert.equal(matches[0], writer);
  assert.equal(matches[1]?.searchRoomId, "check");
  assert.equal(matches[1]?.statusLabel, writer.statusLabel);
  assert.equal(matches[1]?.entry, writer.entry);
  assert.ok(!("searchRoomId" in writer));
});

test("all matching same-name direct topics stay independently addressable under the right person", () => {
  const rooms = Object.freeze([
    room("review", "audit", "春季 QA"), room("writer", "first", "春季 QA"),
    room("writer", "second", "春季 QA"), room("writer", "first", "春季 QA"),
    room("absent", "outside", "春季 QA"), room("review", "main"),
  ]);
  const hits = filterRosterBySearch(roster, rooms, "  春季 qa  ");
  assert.deepEqual(hits.map(h=>[h.entry.projectId,h.searchRoomId,h.searchTopic]),[
    ["writer","first","春季 QA"], ["writer","second","春季 QA"], ["review","audit","春季 QA"],
  ]);
  assert.deepEqual(filterRosterBySearch(roster, rooms, "默认话题").map(h=>h.searchRoomId),["main"]);
  assert.deepEqual(filterRosterBySearch(roster, [], "默认话题"),[]);
});

test("group metadata, chat previews, room ids, stale profiles and ambiguous bindings never match", () => {
  const rooms = [
    {kind:"group" as const,roomId:"shared",directBotId:"writer",topicName:"群聊标签"},
    room("writer","conflict","冲突甲"),room("review","conflict","冲突乙"),
    room("review","renamed","旧标题"),room("review","renamed","新标题"),
    room("writer","private-id","正常话题"),
  ];
  for (const query of ["群聊标签","对话预览","private-id","writer","冲突","标题"]) {
    assert.deepEqual(filterRosterBySearch(roster,rooms,query),[],query);
    assert.deepEqual(filterRosterBySearch(roster,[...rooms].reverse(),query),[],query);
  }
  const stale = {entry:{projectId:writer.entry.projectId,bot:analyst.entry.bot}};
  assert.deepEqual(filterRosterBySearch([stale],rooms,"正常话题"),[]);
});

test("search runs against the complete team, including the last person outside the preview", () => {
  // The large-team journey seeds 64 members, but the compact roster only previews three.
  const team = Array.from({length:64},(_,index)=>person("p-"+index,"助理 "+index));
  const last = team.at(-1)!;
  last.entry.bot.specialty = "天文观测";
  assert.deepEqual(filterRosterBySearch(team,[],"天文"),[last]);
});
