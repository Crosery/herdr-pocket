import assert from "node:assert/strict";
import test from "node:test";
import { createMobileNavGuard, type AgentOpenRouter } from "../src/lib/mobileNavGuard.ts";
import { buildAgentSearchTarget, createAgentSearchPager } from "../../../packages/protocol/src/agentSearchTarget.ts";
import { resolveSearchTicket, findMobileSearchRow, mobileSearchLineCenter, mobileSearchOffset } from "../src/lib/mobileAgentSearch.ts";

const owner = { key: "host/b", deviceId: "host", sessionKey: "s1" };
const hit = { ...owner, agentKey: owner.key, eventId: "old", eventKind: "user_message", snippet: "…地点", snippetPositions: [1, 2], snippetOrigin: 406 };

test("same agent, different hits have distinct chat routes and carry no snippet or session text in the URL", () => {
  const routes: Parameters<AgentOpenRouter["push"]>[0][] = [];
  const router: AgentOpenRouter = { push(route) { routes.push(route); } };
  let now = Date.now();
  const guard = createMobileNavGuard(() => now);
  const jump = buildAgentSearchTarget(hit)!;
  const target = { key: owner.key, tab: "terminal" as const, search: jump };
  assert.equal(guard.openAgent(router, target), true);
  assert.equal(guard.openAgent(router, target), false);
  now += 230;
  assert.equal(guard.openAgent(router, { ...target, search: { ...jump, eventId: "new" } }), true);
  assert.notEqual(routes[0]?.params.jump, routes[1]?.params.jump);
  for (const route of routes) {
    assert.equal(route.params.tab, "chat");
    assert.doesNotMatch(JSON.stringify(route), /地点|s1|old|new/);
  }
  assert.deepEqual(resolveSearchTicket(routes[0]?.params.jump, owner.key, now), jump);
  assert.equal(resolveSearchTicket(routes[0]?.params.jump, "host/a", now), undefined);
  assert.equal(resolveSearchTicket(routes[0]?.params.jump, owner.key, now + 300_000), undefined);
});

test("inverted list resolves reconciled sends and grouped tools by event, not snippet or position", () => {
  const rows = [
    { type: "user", id: "new", text: "地点", ts: 3 },
    { type: "user", id: "tmp", eventId: "old", text: "地点", ts: 1 },
  ] as const;
  assert.equal(findMobileSearchRow(rows, "old"), 1);
  assert.equal(findMobileSearchRow(rows.slice(0, 1), "old"), -1);
  assert.equal(findMobileSearchRow([{ type: "tools", id: "group", items: [{ id: "call", result: { id: "tool-result" } }] }], "tool-result"), 0);
});

test("actual UTF-16 line and inverted scroll geometry place the second hit at viewport center", () => {
  const text = "地点 [甲]\n" + "中间内容\n".repeat(80) + "地点 [乙]";
  const start = text.lastIndexOf("地点");
  const lines = text.split("\n").map((line, i) => ({ text: line, y: i * 24, height: 24 }));
  const center = mobileSearchLineCenter(text, lines, start)!;
  assert.equal(center, 81 * 24 + 12);
  const offset = mobileSearchOffset({ y: 121, height: 2010 }, 10, 360, center);
  assert.equal(offset, Math.max(0, 121 + 10 + 2010 - center - 180));
  assert.equal(mobileSearchOffset({ y: 121, height: 2010 }, 10, 360, 12) - offset, 81 * 24);
});

test("cursor exhaustion, A→B→A loops and paging budget end in a visible reason", () => {
  const next = createAgentSearchPager(2);
  assert.equal(next("A"), undefined);
  assert.equal(next("B"), undefined);
  assert.match(next("A")!, /未前进/);
  assert.match(next("C")!, /上限/);
  assert.match(next(null)!, /未找到/);
});
