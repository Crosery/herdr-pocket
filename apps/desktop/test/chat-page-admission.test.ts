import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ScriptTarget, transpile } from "typescript";
import { foldConvEvents, mergeConvEvents, reconcileSessionEventsBatch } from "../src/lib/chatFold.ts";

// Exercise the production callback without committing React state between a
// wheel event, a resolved local RPC and the scroll callback for that same wheel.
const view = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
const start = view.indexOf("const loadOlderEvents = useCallback(");
const end = view.indexOf("const loadOlderEventsRef =", start);
assert.ok(start > 0 && end > start);
const callback = transpile(view.slice(start, end), { target: ScriptTarget.ES2022 });

function paging() {
  const agent = { key: "agent", sessionKey: "session", deviceId: "device" };
  const owner = { agentKey: agent.key, sessionKey: agent.sessionKey };
  const calls: string[] = [];
  const jobs: Array<PromiseWithResolvers<unknown>> = [];
  const loading: boolean[] = [];
  const errors: string[] = [];
  let cursor: string | null = "first";
  const refs = {
    olderCursorRef: { current: cursor as string | null }, inFlightCursorRef: { current: null as string | null },
    stickRef: { current: false }, historyInputRef: { current: true }, chatScrollRef: { current: null },
    sessionEpochRef: { current: 1 }, eventsOwnerRef: { current: owner }, sessionTrackRef: { current: owner },
  };
  const noop = () => {};
  function render() {
    refs.olderCursorRef.current = cursor;
    const context = {
      ...refs, agent, olderCursor: cursor, chatDisplayMode: "compact", useCallback: (fn: unknown) => fn,
      foldConvEvents, mergeConvEvents, reconcileSessionEventsBatch, syncReadingPosition: noop,
      setAtBottom: noop, setLoadOlderError: noop, setHasLoadedOlder: noop, setEventsState: noop,
      setLoadingOlder: (value: boolean) => loading.push(value), toast: (error: string) => errors.push(error),
      setOlderCursor: (value: string | null) => { cursor = value; },
      rpcCall(_device: string, _method: string, params: { before: string }) {
        calls.push(params.before);
        const job = Promise.withResolvers<unknown>();
        jobs.push(job);
        return job.promise;
      },
    };
    return new Function(...Object.keys(context), callback + "\nreturn loadOlderEvents;")(...Object.values(context));
  }
  function resolvePage(nextBefore: string | null, sessionKey = agent.sessionKey) {
    const id = `event-${jobs.length}`;
    jobs.at(-1)!.resolve({
      sessionKey, more: Boolean(nextBefore), nextBefore,
      events: [{ id, ts: jobs.length, kind: "assistant_message", text: id, session: sessionKey }],
    });
  }
  return { render, resolvePage, jobs, calls, loading, errors, refs };
}

test("a completed history page is not replayed by the same wheel's scroll callback before React commits", async () => {
  for (const next of [null, "opaque#next"]) {
    const p = paging();
    const wheel = p.render();
    const first = wheel();
    p.resolvePage(next);
    await first;
    for (let i = 0; i < 1024; i++) void wheel();
    assert.deepEqual(p.calls, ["first"]);
    const fresh = p.render();
    void wheel(); // a queued callback belonging to the previous render
    assert.deepEqual(p.calls, ["first"]);
    const later = fresh();
    assert.deepEqual(p.calls, next ? ["first", next] : ["first"]);
    if (next) p.resolvePage(null);
    await later;
    assert.deepEqual(p.errors, []);
  }
});

test("a partially committed auto-fill burst owns its next cursor until the burst settles", async () => {
  const p = paging();
  const burst = p.render()({ autoFill: true });
  p.resolvePage("page-two");
  await Promise.resolve();
  assert.deepEqual(p.calls, ["first", "page-two"]);
  const scroll = p.render();
  for (let i = 0; i < 1024; i++) void scroll();
  assert.deepEqual(p.calls, ["first", "page-two"]);
  p.resolvePage(null);
  await burst;
  assert.deepEqual(p.loading, [true, false]);
  assert.deepEqual(p.errors, []);
});

test("failed and foreign history replies stay retryable while stale epochs cannot unlock a replacement", async () => {
  const p = paging();
  const read = p.render();
  const failed = read();
  p.jobs[0]!.reject(new Error("offline"));
  await failed;
  assert.deepEqual(p.errors, ["offline"]);
  const foreign = read();
  p.resolvePage(null, "foreign");
  await foreign;
  const retired = read();
  p.refs.sessionEpochRef.current++;
  p.refs.inFlightCursorRef.current = null;
  const replacement = p.render()();
  p.jobs[2]!.resolve({ sessionKey: "session", events: [], more: false });
  await retired;
  assert.equal(p.refs.inFlightCursorRef.current, "first");
  p.resolvePage(null);
  await replacement;
  assert.equal(p.refs.inFlightCursorRef.current, null);
  assert.deepEqual(p.calls, Array(4).fill("first"));
});
