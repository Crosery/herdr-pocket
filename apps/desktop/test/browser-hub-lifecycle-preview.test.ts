import assert from "node:assert/strict";
import { test } from "node:test";
import { browserSpacesStore, captureNativeSpacePreview, clearBrowserSpacePreviews } from "../src/lib/browserSpaces.ts";
import { native } from "../src/lib/native.ts";

function delayed<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { resolve, promise };
}

test("a native snapshot arriving after cleanup or navigation cannot resurrect the stale thumbnail", async (t) => {
  const prior = browserSpacesStore.get();
  t.after(() => { browserSpacesStore.set(prior); });
  t.mock.method(native, "browserSupported", () => true);
  let pending = delayed<string>();
  t.mock.method(native, "browserSnapshot", () => pending.promise);
  function setPage(url: string) {
    browserSpacesStore.set({ spaces: [{ id: "a", kind: "user", name: "demo", ownership: "user",
      tabs: [{ id: "p", url, title: "demo" }], activeTabId: "p" }], activeSpaceId: "a", bookmarks: [] });
  }
  for (const action of ["dismiss", "navigate"]) {
    pending = delayed<string>();
    setPage("https://first.invalid");
    const result = captureNativeSpacePreview("p");
    if (action === "dismiss") clearBrowserSpacePreviews();
    else setPage("https://second.invalid");
    pending.resolve("data:image/jpeg;base64,AA==");
    assert.equal(await result, null, action);
    assert.equal(browserSpacesStore.get().spaces[0]?.previewDataUrl, undefined, action);
  }
});

import { BrowserHubPreviewBudget } from "../src/lib/browserHubPreviewBudget.ts";
const tick = () => new Promise<void>((r) => setImmediate(r));

test("45 records: active AND visible only, max 2 snapshots, no overlap after foreground or dismiss", async () => {
  const ids = Array.from({ length: 45 }, (_, i) => String(i));
  const frames: { id: string; ready: () => void }[] = [];
  const published: string[] = [];
  let running = 0, peak = 0, lists = 0;
  const queue = new BrowserHubPreviewBudget(
    async () => { lists++; return new Set(ids.slice(0, 5)); },
    async (id, valid) => {
      peak = Math.max(++running, peak);
      const pending = delayed<void>();
      frames.push({ id, ready: () => pending.resolve() });
      await pending.promise;
      if (valid()) published.push(id);
      running--;
    },
  );
  queue.setVisible(["0", "2", "4", ...ids.slice(5)]);
  await Promise.all([queue.refresh(), queue.refresh()]);
  assert.equal(lists, 1);
  assert.deepEqual(frames.map(f => f.id), ["0", "2"]);
  await queue.refresh(); await queue.refresh();
  assert.equal(frames.length, 2);
  queue.setVisible(["2", "4", "44"]);
  frames[0]!.ready();
  await tick();
  assert.deepEqual(frames.map(f => f.id), ["0", "2", "4"]);
  assert.deepEqual(published, [], "late scroll left the viewport");
  frames[1]!.ready();
  await tick();
  queue.pause();
  frames[2]!.ready();
  await tick();
  assert.deepEqual(published, ["2"]);
  assert.equal(peak, 2);
  assert.equal(running, 0);
});

test("empty panel list makes no capture calls, detached renewals do not wake stale pages", async () => {
  const pending = delayed<Set<string>>();
  let first = true, calls = 0;
  const queue = new BrowserHubPreviewBudget(
    async () => { if (first) { first = false; return pending.promise; } return new Set<string>(); },
    async () => { calls++; },
  );
  queue.setVisible(["0", "1"]);
  const stale = queue.refresh();
  queue.pause();
  await queue.refresh();
  pending.resolve(new Set(["0","1"]));
  await stale;
  assert.equal(calls, 0);
});

test("success, exception and network overlap: every visible panel gets one attempt per round", async () => {
  const ids = Array.from({ length: 45 }, (_, i) => String(i));
  const samples = new Map<string, number>();
  const queue = new BrowserHubPreviewBudget(async () => new Set(ids), async (id) => {
    samples.set(id, (samples.get(id) ?? 0) + 1);
    if (id === "2") throw Error("panel just closed");
  });
  queue.setVisible(ids);
  await queue.refresh();
  await tick();
  assert.equal(samples.size, 45);
  queue.setVisible(ids);
  await tick();
  assert.ok([...samples.values()].every((v) => v === 1));
});
