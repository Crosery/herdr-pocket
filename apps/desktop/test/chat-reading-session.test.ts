import test from "node:test";
import assert from "node:assert/strict";
import { ChatReadingSession, chatReadingOwner } from "../src/lib/chatReadingSession.ts";
import { restoreReadingAnchor } from "../src/lib/chatLayoutTelemetry.ts";

const agent = {
  key: "host/hc:a", deviceId: "host", sessionKey: "instance-a", programPid: 1,
  harness: "codex", isShell: false, sessionClearedAt: 123,
};
function owner(changes = {}, sub?: string) {
  return chatReadingOwner("demo://local", "viewer", { ...agent, ...changes }, agent.sessionKey, sub);
}

function pane(count = 12, stride = 248) {
  let top = 1040, reads = 0;
  let selected: Element | null = null;
  const rows: HTMLElement[] = [];
  const col = {
    children: rows, contains: (node: Element) => rows.includes(node as HTMLElement),
    ownerDocument: { getSelection: () => ({ isCollapsed: !selected, anchorNode: selected }) },
  } as unknown as HTMLElement;
  const el = {
    get scrollTop() { return top; },
    set scrollTop(t: number) { top = Math.max(0, Math.min(t, this.scrollHeight - this.clientHeight)); },
    clientHeight: 560, scrollHeight: count * stride,
    getBoundingClientRect: () => ({ top: 48 }),
  } as HTMLElement;
  const load = (first = 0, n = count, h = stride) => {
    rows.length = 0;
    Object.assign(el, { scrollHeight: n * h });
    for (let i = 0; i < n; i++) rows.push({
      nodeType: 1, parentNode: col, dataset: { turnRowId: "r" + (first + i) },
      getBoundingClientRect: () => {
        reads++;
        const y = 48 + i * h - top;
        return { top: y, bottom: y + h, height: h };
      },
    } as unknown as HTMLElement);
    return rows.map(r => ({ id: r.dataset.turnRowId!, kind: "user" }));
  };
  const list = load();
  return {
    col, el, rows, load, list, reads: () => reads,
    select: (n: number) => { selected = rows[n]!; },
    y: (i: number) => rows[i]!.getBoundingClientRect().top - 48,
  };
}

test("H5 remount: retain the event, relative Y and two unseen changes; a deliberate jump retires the bookmark", () => {
  const old = pane(), a = new ChatReadingSession(owner());
  a.observeTail("79", true);
  a.capture(old.el, old.col);
  assert.equal(a.observeTail("80", false), 1);
  assert.equal(a.observeTail("81", false), 2);
  assert.equal(a.observeTail("81", false), 2);
  for (const key of [
    owner({ key: "host/hc:b" }), owner({ programPid: 2 }), owner({ sessionClearedAt: 124 }),
    owner({ deviceId: "other" }), owner({}, "sub"), owner({ harness: "other" }),
    chatReadingOwner("demo://other", "viewer", agent, agent.sessionKey),
    chatReadingOwner("demo://local", "other", agent, agent.sessionKey),
    chatReadingOwner("demo://local", "viewer", { ...agent, sessionKey: "new" }, "new"),
  ]) {
    const other = new ChatReadingSession(key);
    assert.equal(other.windowTarget, undefined);
    assert.equal(other.unreadCount, 0);
  }
  const back = new ChatReadingSession(owner()), fresh = pane();
  fresh.el.scrollTop = 0;
  assert.equal(back.plan(fresh.list, true)?.target, "r4");
  assert.equal(back.restore(fresh.el, fresh.col)?.row, fresh.rows[4]);
  assert.equal(fresh.y(4), old.y(4));
  assert.equal(back.observeTail("81", false), 2);
  assert.equal(back.observeTail("82", false), 3);
  assert.equal(back.observeTail("82", true), 0);
  assert.equal(new ChatReadingSession(owner()).windowTarget, undefined);
});

test("unbound, shell and stale loads cannot publish positions; ordinary heartbeat and title changes are not a new instance", () => {
  for (const key of [owner({ isShell: true }), owner({ exitedToShell: true }), owner({ sessionKey: "new" }),
    chatReadingOwner(null, "viewer", agent, agent.sessionKey), chatReadingOwner("s", null, agent, agent.sessionKey)]) {
    assert.equal(key, null);
  }
  assert.equal(owner({ title: "renamed", turn: 43 }), owner());
  const p = pane();
  new ChatReadingSession(null).capture(p.el, p.col);
  assert.equal(new ChatReadingSession(null).windowTarget, undefined);
});

test("display-mode remount: follow a selected event, otherwise the first visible event, not the old pixel or a row index", () => {
  for (const selected of [false, true]) {
    const p = pane(), reader = new ChatReadingSession(null);
    if (selected) p.select(5);
    const index = selected ? 5 : 4;
    const anchor = reader.capture(p.el, p.col);
    const y = p.y(index);
    assert.equal(anchor?.row, p.rows[index]);
    const resized = p.load(-1, 13, 210);
    assert.equal(reader.plan(resized, true)?.target, "r" + index);
    assert.equal(reader.restore(p.el, p.col, anchor)?.row, p.rows[index + 1]);
    assert.equal(p.y(index + 1), y);
  }
});

test("unmounted window seeks an exact id; a vanished tool falls through to the next visible neighbour", () => {
  const p = pane(), a = new ChatReadingSession(null);
  delete p.rows[4]!.dataset.turnRowId;
  p.rows[4]!.dataset.eventId = "group:folded-tool";
  const y = p.y(5);
  a.capture(p.el, p.col);
  const changed = p.load(5, 80, 211);
  // More rows precede the remaining message than fit in the initial tail.
  changed.unshift(...Array.from({ length: 120 }, (_, i) => ({ id: "older" + i, kind: "assistant" })));
  assert.equal(a.plan(changed, true)?.target, "r5");
  p.load(1, 31, 211);
  assert.equal(a.restore(p.el, p.col)?.row, p.rows[4]);
  assert.equal(p.y(4), y);
});

test("trimmed warm tail: retain the badge and try manual older history once; never hijack a later user scroll", () => {
  for (const moved of [false, true]) {
    const p = pane(), reader = new ChatReadingSession(null);
    reader.observeTail("before", true);
    reader.capture(p.el, p.col);
    reader.observeTail("after", false);
    const warm = p.load(7, 12);
    const plan = reader.plan(warm, true)!;
    assert.equal(plan.missing, true);
    assert.equal(plan.target, "r7");
    assert.equal(reader.restore(p.el, p.col), null);
    reader.defer(plan.head);
    p.el.scrollTop = 0;
    reader.capture(p.el, p.col);
    assert.equal(reader.unreadCount, 1);
    assert.equal(reader.windowTarget, "r4");
    assert.equal(reader.plan(warm, false), undefined);
    if (moved) {
      reader.moved();
      p.el.scrollTop = 380;
      reader.capture(p.el, p.col);
    }
    const more = p.load(0, 19);
    if (moved) {
      assert.equal(reader.plan(more, false), undefined);
      assert.equal(reader.windowTarget, "r8");
    } else {
      assert.equal(reader.plan(more, false)?.target, "r4");
      assert.equal(reader.restore(p.el, p.col)?.row, p.rows[4]);
      assert.equal(reader.awaitingOlder, false);
      assert.equal(p.y(4), -48);
    }
    assert.equal(reader.unreadCount, 1);
  }
});

test("split panes are independent; a stale background instance cannot erase a newer bookmark", () => {
  const left = pane(), right = pane();
  const a = new ChatReadingSession("split"), b = new ChatReadingSession("split");
  a.capture(left.el, left.col);
  right.el.scrollTop = 1530;
  b.capture(right.el, right.col);
  assert.equal(a.windowTarget, "r4");
  assert.equal(b.windowTarget, "r6");
  a.forget();
  const fresh = new ChatReadingSession("split");
  assert.equal(fresh.windowTarget, "r6");
  right.el.scrollTop = 0;
  assert.equal(fresh.restore(right.el, right.col)?.row, right.rows[6]);
  assert.equal(right.el.scrollTop, 1530);
});

test("asynchronous resize above the viewport preserves outstanding wheel delta on both live and replaced DOM", () => {
  for (const replaced of [false, true]) {
    const p = pane(), a = new ChatReadingSession(null);
    const anchor = a.capture(p.el, p.col)!;
    const oldY = p.y(4);
    p.el.scrollTop += 17;
    if (replaced) {
      p.load(-1, 13);
      a.restore(p.el, p.col, anchor);
      assert.equal(p.y(5), oldY - 17);
    } else {
      const y = p.rows[4]!.getBoundingClientRect;
      p.rows[4]!.getBoundingClientRect = () => ({ ...y(), top: y().top + 248 }) as DOMRect;
      assert.equal(restoreReadingAnchor(p.el, p.col, anchor), 248);
      assert.equal(p.y(4), oldY - 17);
    }
  }
});

test("regular streaming and scrolling never scan the complete history; bounded LRU never retains DOM", () => {
  const p = pane(16_384, 80);
  p.el.scrollTop = 864_001;
  const reader = new ChatReadingSession("old");
  reader.capture(p.el, p.col);
  assert.ok(p.reads() <= 20, "logarithmic geometry budget");
  const unopened = new Proxy(p.list, { get() { throw new Error("unexpected scan"); } });
  for (let i = 0; i < 200; i++) {
    assert.equal(reader.plan(unopened, false), undefined);
    reader.observeTail("change" + i, false);
  }
  assert.equal(reader.unreadCount, 99);
  for (let i = 0; i < 100; i++) new ChatReadingSession("owner:" + i).capture(p.el, p.col);
  assert.equal(new ChatReadingSession("old").windowTarget, undefined);
});
