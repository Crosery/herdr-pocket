import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTask } from "node:timers/promises";
import type { ConvEvent, SubSession } from "@herdr-pocket/protocol";
import type { SubagentStreamFrame, SubagentStreamState } from "../src/lib/useSubagentSessionStream";
import { startInlineSubagentStream } from "../src/lib/inlineSubagentStream";

function message(id: string, ts: number): ConvEvent {
  return { kind: "assistant_message", id, ts, text: id, session: "child" };
}

function mount() {
  let events: ConvEvent[] = [];
  let children: SubSession[] = [];
  let cancelled = 0;
  let disconnected = false;
  const pages: ReturnType<typeof Promise.withResolvers<{events: ConvEvent[]; cooldown?: boolean}>>[] = [];
  const lists: ReturnType<typeof Promise.withResolvers<{sessions: SubSession[]}>>[] = [];
  const notices: boolean[] = [];
  let frame!: (ev: SubagentStreamFrame) => void;
  let state!: (st: SubagentStreamState) => void;
  const stream = startInlineSubagentStream({
    deviceId: "viewer", agentKey: "root", subKey: "child",
    fetchEvents() {
      const page = Promise.withResolvers<{events: ConvEvent[]; cooldown?: boolean}>();
      pages.push(page);
      return page.promise;
    },
    fetchChildren() {
      const list = Promise.withResolvers<{sessions: SubSession[]}>();
      lists.push(list);
      return list.promise;
    },
    subscribe(accept, update) {
      frame = accept;
      state = update;
      return () => { disconnected = true; };
    },
    onEventsChange(next) { events = next(events); },
    onChildrenChange(next) { children = next; },
    onStatus(error) { notices.push(Boolean(error?.isCooldown)); },
    invalidateRetry() { cancelled++; },
  });
  return { frame, state, stream, pages, lists, notices,
    read: () => ({events, children, cancelled, disconnected}) };
}

test("inline stream repairs a brief disconnect before any timer; no duplicate foreground recovery while live", async t => {
  const {stream, state, pages, read, notices} = mount();
  t.after(stream.dispose);
  pages[0].resolve({events: [], cooldown: true});
  await nextTask();
  assert.deepEqual(notices, [true]);
  state({kind:"live"});
  await stream.recover();
  assert.equal(pages.length, 1);
  state({kind:"stale"});
  state({kind:"live"});
  assert.equal(pages.length, 2);
  const missed = message("missed", 1);
  pages[1].resolve({events:[missed]});
  await nextTask();
  assert.deepEqual(notices, [true, false]);
  assert.deepEqual(read().events, [missed]);
});

test("control frames invalidate pending inline retry, children, foreground fetch and cooldown", async () => {
  const {frame, stream, pages, lists, notices, read} = mount();
  const foreground = stream.recover();
  const fresh = message("new", 2);
  frame({kind:"session_replace", events:[fresh], sessionKey:"child"});
  pages[0].resolve({events:[], cooldown:true});
  pages[1].resolve({events:[message("old", 1)]});
  const child: SubSession = {key:"grandchild",parent:"child",harness:"test",status:"idle",updatedAt:1,children:0};
  lists[0].resolve({sessions:[child]});
  await foreground;
  assert.deepEqual(read(), {events:[fresh], children:[], cancelled:1, disconnected:false});
  assert.deepEqual(notices, [false]);
  const late = stream.recover();
  frame({kind:"session_cleared"});
  lists[1].resolve({sessions:[child]});
  pages[2].reject(new Error("old error"));
  await late;
  assert.deepEqual(read(), {events:[], children:[], cancelled:2, disconnected:false});
  assert.deepEqual(notices, [false, false]);
  stream.dispose();
  frame({kind:"session_replace",events:[fresh]});
  assert.deepEqual(read(), {events:[], children:[], cancelled:2, disconnected:true});
});
