import assert from "node:assert/strict";
import test from "node:test";
import type { ConvEvent } from "@herdr-pocket/protocol";
import { foldConvEvents, mergeConvEvents } from "../src/lib/chatFold.ts";
import * as layout from "../src/lib/chatLayoutTelemetry.ts";
import { sliceTailAtPosBoundary } from "../src/lib/sessionEventsCache.ts";

function denseHistory() {
  const events: ConvEvent[] = [];
  function add(body: Partial<ConvEvent>) {
    const pos = String(events.length + 1);
    events.push({ id: `e-${pos}`, session: "demo", ts: events.length + 1, pos, ...body } as ConvEvent);
  }
  for (let i = 0; i < 560; i++) add({ kind: "assistant_message", text: `History ${i}` });
  for (const count of [23, 13, 21, 17, 24, 6]) {
    for (let i = 0; i < count; i++) {
      const call_id = `c-${count}-${i}`;
      add({ kind: "tool_call", call_id, name: "read", input: {} });
      add({ kind: "tool_result", call_id, name: "read", output: "ok" });
    }
    if (count !== 6) add({ kind: "assistant_message", text: `Result ${count}` });
  }
  add({ kind: "usage", input: 1, output: 1 });
  add({ kind: "usage", input: 2, output: 2 });
  return events;
}
function groups(events: ConvEvent[]) {
  return foldConvEvents(events, "compact").flatMap((r) => (r.kind === "activity_group" ? [r.tools.length] : []));
}

test("replayed live and polled history cannot cut the first buffered work group or retrigger auto-fill", () => {
  const all = denseHistory();
  assert.equal(all.at(-180)?.kind, "tool_result");
  assert.deepEqual(groups(all.slice(-180)), [6, 13, 21, 17, 24, 6]);
  let tail = all.slice(-500);
  for (let i = 0; i < 50; i++) {
    const keep = layout.foregroundTailKeep(tail, 180, "559");
    tail = sliceTailAtPosBoundary(tail, keep);
    assert.deepEqual(groups(tail), [23, 13, 21, 17, 24, 6]);
    assert.equal(tail[0]?.pos, "559");
    assert.ok(tail.length <= 240);
    tail = mergeConvEvents(tail, all.slice(i % 2 ? -200 : -300));
  }
});

test("ordinary tails stay bounded, opaque shared positions are atomic and a dense streak cannot grow forever", () => {
  const all = denseHistory();
  assert.equal(layout.foregroundTailKeep(all, 180, "750"), 180);
  const huge = Array.from({ length: 20000 }, (_, i) => ({ ...all[0], pos: `p-${Math.floor(i / 3)}` }) as ConvEvent);
  assert.equal(layout.foregroundTailKeep(huge, 180, "p-0"), 4000);
  for (let n = 241; n < 1100; n++) {
    const batch = huge.slice(0, n);
    const keep = layout.foregroundTailKeep(batch, 180, batch[n - 211]!.pos);
    const kept = sliceTailAtPosBoundary(batch, keep);
    assert.ok(kept.length >= 211 && kept.length <= 213);
    assert.notEqual(batch[n - kept.length - 1]?.pos, kept[0]?.pos);
  }
});

test("stationary, bottom-pinned, programmatic and downward scroll do not page even within 64px of the top", () => {
  for (const top of [0, 1, 48, 63, 64, 179]) {
    assert.equal(layout.shouldPageHistory(top, top, false, true), false);
    assert.equal(layout.shouldPageHistory(top, top + 24, true, true), false);
    assert.equal(layout.shouldPageHistory(top, top + 24, false, false), false);
    assert.equal(layout.shouldPageHistory(top, top - 24, false, true), false);
    assert.equal(layout.shouldPageHistory(top, top + 24, false, true), true);
  }
});

function viewport() {
  const scroller = { scrollTop: 1782, clientHeight: 600, getBoundingClientRect: () => ({ top: 81 }) } as HTMLElement;
  const y = Array.from({ length: 38 }, (_, i) => i * 100);
  const children = y.map((_, i) => ({
    getBoundingClientRect: () => ({ top: 81 + y[i]! - scroller.scrollTop }),
    dataset: { chatPos: `p-${i}` },
  }));
  const column = {
    children,
    contains: (row: unknown) => children.includes(row as (typeof children)[number]),
  } as unknown as HTMLElement;
  return { scroller, column, children, y };
}

test("an image above the reader can grow 64→196 during a +24 wheel without moving the reading line", () => {
  for (const growth of [132, 0, -132, 34, 15000]) {
    const { scroller, column, children, y } = viewport();
    const anchor = layout.captureReadingAnchor(scroller, column);
    const before = children[20]!.getBoundingClientRect().top;
    scroller.scrollTop += 24;
    for (let i = 10; i < y.length; i++) y[i]! += growth;
    y[37]! += 500; // a simultaneous tail append must not be included in the correction
    layout.restoreReadingAnchor(scroller, column, anchor);
    assert.equal(children[20]!.getBoundingClientRect().top, before - 24);
    layout.restoreReadingAnchor(scroller, column, anchor);
    assert.equal(children[20]!.getBoundingClientRect().top, before - 24);
  }
});

test("WebKit historical row remeasurement across the last 48 boundary preserves twelve actual +86 steps", () => {
  const { scroller, column, children, y } = viewport();
  for (let i = 1; i <= 12; i++) {
    const anchor = layout.captureReadingAnchor(scroller, column);
    const row = children[20 + i]!;
    const before = row.getBoundingClientRect().top;
    scroller.scrollTop += 86;
    const delta = i === 2 ? -55.3 : i === 7 ? -24.1 : 0;
    for (let j = 3; j < y.length; j++) y[j]! += delta;
    layout.restoreReadingAnchor(scroller, column, anchor);
    assert.ok(Math.abs(before - row.getBoundingClientRect().top - 86) < 0.01);
  }
});

test("a replaced session or a detached anchor never supplies a previous session's offset", () => {
  const { scroller, column, y } = viewport();
  const anchor = layout.captureReadingAnchor(scroller, column);
  for (let j = 0; j < y.length; j++) y[j]! += 900;
  const other = viewport();
  layout.restoreReadingAnchor(other.scroller, other.column, anchor);
  assert.equal(other.scroller.scrollTop, 1782);
});

test("integral WebKit scrollTop carries fractional error across new anchors and 120 consecutive appends", () => {
  const { scroller, column, children, y } = viewport();
  let scroll = scroller.scrollTop;
  Object.defineProperty(scroller, "scrollTop", {
    get: () => scroll,
    set: (value: number) => {
      scroll = Math.trunc(value);
    },
  });
  let anchor = layout.captureReadingAnchor(scroller, column);
  const before = children[21]!.getBoundingClientRect().top;
  let wheel = 0;
  for (let i = 0; i < 120; i++) {
    const amount = i < 12 ? 0 : i % 2 ? 86 : -86;
    wheel += amount;
    scroller.scrollTop += amount;
    const dy = [-9.09375, -55.28125, -24.140625, 132, 9.09375, 55.28125, 24.140625, -132][i % 8]!;
    for (let j = 0; j < y.length; j++) y[j]! += dy;
    layout.restoreReadingAnchor(scroller, column, anchor);
    anchor = layout.captureReadingAnchor(scroller, column, anchor);
    const drift = children[21]!.getBoundingClientRect().top - before + wheel;
    assert.ok(Math.abs(drift) <= 0.5, `append ${i} shifted the row by ${drift}`);
  }
});

test("the buffered row is based on the final pinned viewport even while scroll-to-bottom is in progress", () => {
  const { scroller, column } = viewport();
  Object.defineProperty(scroller, "scrollHeight", { value: 3800 });
  for (const top of [0, 48, 1750, 3200]) {
    scroller.scrollTop = top;
    assert.equal(layout.bufferedChatPosition(scroller, column), "p-31");
  }
});

test("read mode seeds real tail heights once without measuring older offscreen rows or changing actual image size", () => {
  const writes: string[] = [];
  let reads = 0;
  const children = Array.from({ length: 300 }, (_, i) => ({
    classList: { contains: (token: string) => token === "bubble-row" },
    style: {
      set containIntrinsicHeight(value: string) {
        writes.push(value);
      },
    },
    getBoundingClientRect: () => {
      reads++;
      return { height: i === 252 ? 53.09375 : 68.140625 };
    },
  }));
  layout.rememberChatTailSizes({ children } as unknown as HTMLElement);
  assert.equal(reads, 48);
  assert.equal(writes.length, 48);
  assert.ok(writes.includes("auto 53.09375px"));
});
