import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatRow } from "../src/lib/chatFold.ts";
import { CHAT_MEASURED_TAIL_ROWS } from "../src/lib/chatLayoutTelemetry.ts";
import type { ThreadSegment } from "../src/lib/chatThreadLedger.ts";
import { centerChatPage, chatPageSize, extendForSelection, indexThread, locateChatPage, matchChatSlot, paintWindow } from "../src/lib/chatWindow.ts";

const user = (id: string) => ({ kind: "user" as const, id, ts: 0, text: id, attachedLines: [], attachedCount: 0 });

test("random pages slice visible rows (not turn markers), retain segment keys and cover every receipt once", () => {
  const size = chatPageSize(0);
  assert.equal(size, CHAT_MEASURED_TAIL_ROWS);
  const segments: ThreadSegment[] = [];
  const keys: string[] = [], users = new Map<string, string>();
  const userKey = (id: string, key: string) => { keys.push(key); users.set(key, id); };
  // Seeded xorshift32. Exercise cuts on either side of every segment boundary.
  let seed = 0x9e3779b9;
  const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0; };
  for (let s = 0; s < size; ++s) {
    const rows: ChatRow[] = [], id = "rows-" + s;
    for (let i = next() % size; i > 0; i--) {
      const key = id + "-" + i;
      rows.push(user(key), { kind: "assistant", id: key + "-a", ts: i, text: key }, { kind:"turn_end", id:key + "-end", ts:i });
      userKey(key, "row:" + key);
      keys.push("row:" + key + "-a");
    }
    segments.push({ kind: "rows", rows, id }, { kind: "receipt", sendKey: id, row: user("echo-" + id) });
    userKey("echo-" + id, "send:" + id);
  }
  const index = indexThread(segments);
  assert.deepEqual(index.slots.map(row => row.key), keys);
  assert.deepEqual(paintWindow(indexThread([]), 0, size).segments, []);
  for (let n = 0; n < keys.length; n++) {
    const first = centerChatPage(n, keys.length, size);
    const page = paintWindow(index, first, size);
    const { slots } = indexThread(page.segments);
    assert.deepEqual(slots.map(row => row.key), keys.slice(first, first + size));
    assert.equal(page.tail, page.end === keys.length);
    const prev = keys[first - 1], prev2 = keys[first - 2];
    assert.equal(page.preceding, users.get(prev!) ?? users.get(prev2!) ?? null);
    const target = index.slots[n]!;
    if (target.turn) assert.equal(matchChatSlot(index, target.turn), n);
    const last = keys.length - 1;
    const retained = extendForSelection(index, first, size, {first:keys[last - size]!,last:keys[last]!});
    assert.equal(retained.end, keys.length);
    assert.ok(retained.first <= n && retained.first <= last - size);
  }
});

test("both edges overlap the reading band while a scrollbar drag skips unmounted pages in one hop", () => {
  const size = chatPageSize(0);
  const count = size ** 2;
  const index = indexThread([{ kind:"rows", id:"thread", rows:Array.from({length:count}, (_,i) => user(String(i))) }]);
  const page = paintWindow(index, count / 2, size);
  const viewport = { top:0, height:640, bottom:640 } as DOMRect;
  const up = locateChatPage(page, index, size, viewport, {bottom:-1} as DOMRect);
  const down = locateChatPage(page, index, size, viewport, undefined, {top:viewport.bottom+1} as DOMRect);
  assert.ok(up > page.first - size && up < page.first);
  assert.ok(down > page.first && down < page.end);
  assert.equal(locateChatPage(page, index, size, viewport, { bottom:page.before } as DOMRect), 0);
  assert.equal(locateChatPage(page, index, size, viewport, undefined, {top:viewport.bottom - page.after} as DOMRect), count-size);
  const key = size.toString();
  const slots = indexThread([{kind:"rows",id:"part",rows:[user(key+":segment")]}]);
  assert.equal(matchChatSlot(slots, key), 0);
  assert.equal(matchChatSlot(slots, "missing"), -1);
});
