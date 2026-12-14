import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readCodexRolloutRateLimits } from "../src/usage.ts";

const tailBytes = 128 * 1024;
const epoch = Date.UTC(2026, 11, 14);
const noise = "合成𠮷".repeat(20_000) + "\n";
function event(pct: number, accountId = "current", timestamp = epoch) {
  return JSON.stringify({ type: "token_count", timestamp, rate_limits: { accountId, primary: { used_percent: pct } } });
}

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "usage-io-"));
  const sessions = join(home, "sessions");
  mkdirSync(sessions);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = join(sessions, "rollout-active.jsonl");
  const read = async (opts: Parameters<typeof readCodexRolloutRateLimits>[1] = {}) =>
    (await readCodexRolloutRateLimits(home, { accountId: "current", requireAccountId: true, ...opts }))[0]?.usedPct;
  return { home, sessions, file, read };
}

async function watchReads(t: TestContext, file: string, maxRead = Infinity, afterFirst?: () => void) {
  const handle = await open(file, "r");
  const proto = Object.getPrototypeOf(handle);
  await handle.close();
  const original = proto.read;
  const io = { calls: 0, bytes: 0, backingBytes: 0, requested: 0, handles: new Set<FileHandle>() };
  t.mock.method(proto, "read", async function (this: FileHandle, buf: Buffer, offset: number, length: number, pos: number) {
    io.handles.add(this);
    io.backingBytes = Math.max(io.backingBytes, buf.buffer.byteLength);
    io.requested = Math.max(io.requested, length);
    const result = await original.call(this, buf, offset, Math.min(length, maxRead), pos);
    io.bytes += result.bytesRead;
    if (++io.calls === 1) afterFirst?.();
    return result;
  });
  return io;
}

test("a recent quota takes a small suffix on cold, warm, appended and rotated reads without caching old values", async t => {
  const { file, read } = setup(t);
  writeFileSync(file, noise + event(15));
  const io = await watchReads(t, file);
  assert.equal(await read(), 15);
  assert.equal(await read(), 15);
  appendFileSync(file, `\n${event(32)}\r\n{"rate_limits":`);
  assert.equal(await read(), 32);
  writeFileSync(file + ".next", noise + event(58));
  renameSync(file + ".next", file);
  assert.equal(await read(), 58);
  assert.ok(io.bytes < tailBytes, `four reads totalled ${io.bytes} bytes`);
  assert.equal(io.backingBytes, io.requested, "a single suffix should not occupy a larger pool slab");
});

test("partial positional reads recover complete UTF-8 lines, ignoring mismatched, older and incomplete records", async t => {
  const { file, read } = setup(t);
  const record = JSON.stringify({ type: "event_msg", payload: { ...JSON.parse(event(45)), text: "合成𠮷".repeat(1_400) } });
  writeFileSync(file, `${noise}${record}\r\n${event(55, "other")}\n${event(66, "current", epoch - 1)}\n{"rate_limits":`);
  const time = new Date(epoch + 1);
  utimesSync(file, time, time);
  const io = await watchReads(t, file, 997);
  assert.equal(await read({ minMtimeMs: epoch }), 45);
  assert.equal(io.bytes, tailBytes, "a split record must fit inside the original byte budget");
});

test("the exact byte cutoff discards the first partial record, except a window with no newline", async t => {
  const { file, read } = setup(t);
  const size = 1024;
  const line = event(39);
  const padded = line.padEnd(size - 1, " ") + "\n";
  writeFileSync(file, padded);
  assert.equal(await read({ tailBytes: size }), 39);
  writeFileSync(file, "\n" + padded);
  assert.equal(await read({ tailBytes: size }), undefined);
  writeFileSync(file, "𠮷\n" + line.padEnd(size - 3, " "));
  assert.equal(await read({ tailBytes: size }), 39);
  writeFileSync(file, "x" + line.padEnd(size, " "));
  assert.equal(await read({ tailBytes: size }), 39);
});

test("an unexpected EOF abandons that snapshot and does not parse a partially filled buffer", async t => {
  const { file, sessions, read } = setup(t);
  const fallback = join(sessions, "rollout-fallback.jsonl");
  writeFileSync(fallback, event(66));
  writeFileSync(file, noise + event(88));
  await watchReads(t, file, 997, () => writeFileSync(file, ""));
  assert.equal(await read({ sessionId: "active" }), 66);
});

for (const rotate of [false, true]) {
  test(`a mid-read ${rotate ? "replacement" : "append"} affects the next snapshot only`, async t => {
    const { file, sessions, read } = setup(t);
    const useJunction = rotate && process.platform === "win32";
    if (useJunction) {
      // Windows can refuse to replace an open file. Redirect the same path
      // through a junction so the first handle can keep reading the old file.
      const original = sessions + ".original";
      renameSync(sessions, original);
      symlinkSync(original, sessions, "junction");
    }
    writeFileSync(file, noise + event(25) + "\n" + "x".repeat(tailBytes / 2));
    const io = await watchReads(t, file, Infinity, () => {
      if (rotate) {
        if (useJunction) {
          unlinkSync(sessions);
          mkdirSync(sessions);
        }
        writeFileSync(file + ".next", noise + event(77));
        renameSync(file + ".next", file);
      } else appendFileSync(file, `\n${event(77)}`);
    });
    assert.equal(await read(), 25);
    assert.ok(io.calls >= 2, "the change must fall between the suffix and the older data");
    assert.equal(io.handles.size, 1, "both parts of the snapshot must use the original handle");
    assert.equal(io.bytes, tailBytes);
    assert.equal(await read(), 77);
  });
}

test("only the first 40 fallback paths compete by mtime, while a targeted session beyond that range still wins", async t => {
  const { sessions, read } = setup(t);
  function write(name: string, pct: number, offset: number) {
    const path = join(sessions, `rollout-${name}.jsonl`);
    writeFileSync(path, event(pct, "current", epoch + offset));
    const mtime = new Date(epoch + offset);
    utimesSync(path, mtime, mtime);
  }
  for (let i = 0; i < 40; i++) write(`z-${String(i).padStart(2, "0")}`, i, 100 - i);
  write("b-newest", 80, 200);
  write("a-target", 90, 0);
  assert.equal(await read(), 0);
  assert.equal(await read({ sessionId: "codex:a-target" }), 90);
  assert.equal(await read({ sessionId: "codex:a-target", minMtimeMs: epoch + 1 }), 0);
  assert.equal(await read({ minMtimeMs: epoch + 101 }), undefined);
});
