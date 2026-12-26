import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import http from "node:http";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { UNIFLO_JSON_WORKER_BYTES } from "../src/unifloTransport.ts";
import { UNIFLO_GET_TIMEOUT_MS, UNIFLO_INTERACTIVE_MAX_CONCURRENCY, UnifloAdapter } from "../src/uniflo.ts";

type FakeRequest = { reset(): void; truncate(statusCode: number): void; reply(body: string): void; destroyed: boolean };
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const calls: FakeRequest[] = [];
  const request = (_url: string, _opts: unknown, receive: (res: EventEmitter) => void) => {
    const req = Object.assign(new EventEmitter(), {
      reusedSocket: true,
      destroy: () => { control.destroyed = true; },
      end: () => calls.push(control),
    });
    const control: FakeRequest = {
      destroyed: false,
      reset: () => req.emit("error", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })),
      truncate(statusCode) {
        const res = Object.assign(new EventEmitter(), { statusCode, complete: false });
        receive(res);
        res.emit("data", Buffer.from("["));
        res.emit("close");
      },
      reply(body) {
        const res = Object.assign(new EventEmitter(), { statusCode: 200, complete: true });
        receive(res);
        res.emit("data", Buffer.from(body));
        res.emit("end");
      },
    };
    return req;
  };
  t.mock.method(http, "request", request);
  const adapter = new UnifloAdapter("http://pocket.example.com", "");
  t.after(() => adapter.stop());
  const get = (signal?: AbortSignal) => (adapter as unknown as {
    get(path: string, priority?: string, signal?: AbortSignal): Promise<unknown>;
  }).get("/v1/sessions", "interactive", signal);
  return { calls, get };
}

test("one GET budget includes FIFO wait, failed keep-alive write and its single retry", async (t) => {
  const { calls, get } = fixture(t);
  const blockers = Array.from({ length: UNIFLO_INTERACTIVE_MAX_CONCURRENCY }, () => get());
  await nextTurn();
  assert.equal(calls.length, blockers.length);
  const pending = get();
  const rejection = assert.rejects(pending, { name: "TimeoutError" });
  const queue = UNIFLO_GET_TIMEOUT_MS / 2;
  const first = (UNIFLO_GET_TIMEOUT_MS - queue) / 2;
  t.mock.timers.tick(queue);
  for (const req of [...calls]) req.reply("[]");
  await Promise.all(blockers);
  await nextTurn();
  assert.equal(calls.length, blockers.length + 1);
  t.mock.timers.tick(first);
  calls.at(-1)!.reset();
  await nextTurn();
  assert.equal(calls.length, blockers.length + 2);
  t.mock.timers.tick(UNIFLO_GET_TIMEOUT_MS - queue - first);
  await nextTurn();
  assert.equal(calls.at(-1)!.destroyed, true, "the retry must not get a fresh request timeout");
  await rejection;
});

test("a reused socket can recover once but a second reset is returned to the caller", async (t) => {
  const { get, calls } = fixture(t);
  const read = get();
  await nextTurn();
  calls[0]!.reset();
  await nextTurn();
  calls[1]!.reply('["ok"]');
  assert.deepEqual(await read, ["ok"]);
  const before: number = calls.length;
  const failed = assert.rejects(get(), { code: "ECONNRESET" });
  await nextTurn();
  calls.at(-1)!.reset();
  await nextTurn();
  calls.at(-1)!.reset();
  await failed;
  assert.equal(calls.length, before + 2);
});

test("cancelling queued and retried work cannot steal the next FIFO slot", async (t) => {
  const { get, calls } = fixture(t);
  const blockers = Array.from({ length: UNIFLO_INTERACTIVE_MAX_CONCURRENCY }, () => get());
  const queued = new AbortController();
  const removed = assert.rejects(get(queued.signal), { name: "AbortError" });
  const retried = new AbortController();
  const aborted = assert.rejects(get(retried.signal), { name: "AbortError" });
  const successor = get();
  queued.abort();
  await removed;
  await nextTurn();
  calls[0]!.reply("[]");
  await nextTurn();
  calls.at(-1)!.reset();
  await nextTurn();
  const retry = calls.at(-1)!;
  retried.abort();
  await aborted;
  assert.ok(retry.destroyed);
  await nextTurn();
  assert.equal(calls.length, blockers.length + 3);
  calls.at(-1)!.reply('["next"]');
  assert.deepEqual(await successor, ["next"]);
  for (const req of calls.slice(1, blockers.length)) req.reply("[]");
  await Promise.all(blockers);
});

test("a substitute fetch gets the signal and cannot indefinitely hold its transport permit", async (t) => {
  const { get, calls } = fixture(t);
  let observed: AbortSignal | undefined;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    observed = init.signal ?? undefined;
    return new Promise(() => {});
  });
  const failed = assert.rejects(get(), { name: "TimeoutError" });
  await nextTurn();
  assert.ok(observed);
  t.mock.timers.tick(UNIFLO_GET_TIMEOUT_MS);
  await failed;
  assert.equal(observed.aborted, true);
  assert.equal(calls.length, 0);
});

test("oversized history JSON leaves the event loop; small pages stay inline and keep UTF-8 intact", async (t) => {
  const { get, calls } = fixture(t);
  const sample = "对话\\\n";
  const text = sample.repeat(Math.ceil(UNIFLO_JSON_WORKER_BYTES / Buffer.byteLength(sample)));
  const large = JSON.stringify({ events: [{ text }] });
  const inline = JSON.stringify({ events: [{ text: sample }] });
  const native = JSON.parse;
  let bigInline = false, smallInline = false;
  t.mock.method(JSON, "parse", (s: string) => {
    if (s === large) bigInline = true;
    if (s === inline) smallInline = true;
    return native(s);
  });
  const small = get();
  await nextTurn();
  calls.at(-1)!.reply(inline);
  assert.deepEqual(await small, { events: [{ text: sample }] });
  assert.ok(smallInline);
  const largePage = get();
  await nextTurn();
  calls.at(-1)!.reply(large);
  const page = await largePage as { events: Array<{ text: string }> };
  assert.equal(page.events.length, 1);
  assert.equal(page.events[0]!.text, text);
  assert.equal(bigInline, false);
});

test("oversized invalid JSON returns SyntaxError, releasing the parser for the next page", async (t) => {
  const { get, calls } = fixture(t);
  const padding = " ".repeat(UNIFLO_JSON_WORKER_BYTES);
  const invalid = assert.rejects(get(), { name: "SyntaxError" });
  await nextTurn();
  calls.at(-1)!.reply(padding + "[");
  await invalid;
  const next = get();
  await nextTurn();
  calls.at(-1)!.reply(padding + "[]");
  assert.deepEqual(await next, []);
});

test("the transport deadline also cancels an admitted large parser", async (t) => {
  const { get, calls } = fixture(t);
  const expired = assert.rejects(get(), { name: "TimeoutError" });
  await nextTurn();
  const admitted = once(process, "worker");
  calls.at(-1)!.reply(" ".repeat(UNIFLO_JSON_WORKER_BYTES) + "[]");
  await admitted;
  t.mock.timers.tick(UNIFLO_GET_TIMEOUT_MS);
  await expired;
});

test("a truncated success may retry but stale-session statuses remain authoritative even on early close", async (t) => {
  const { get, calls } = fixture(t);
  const first = get();
  await nextTurn();
  calls.at(-1)!.truncate(200);
  await nextTurn();
  assert.equal(calls.length, 2);
  calls.at(-1)!.reply("[]");
  assert.deepEqual(await first, []);
  for (const status of [404, 410]) {
    const before: number = calls.length;
    const failed = assert.rejects(get(), { message: `uniflo /v1/sessions: ${status}` });
    await nextTurn();
    calls.at(-1)!.truncate(status);
    await failed;
    assert.equal(calls.length, before + 1);
  }
});
