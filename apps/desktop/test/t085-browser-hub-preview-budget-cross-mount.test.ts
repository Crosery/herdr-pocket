import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserHubPreviewBudget } from "../src/lib/browserHubPreviewBudget.ts";
import { browserSpacesStore, captureNativeSpacePreview, clearBrowserSpacePreviews } from "../src/lib/browserSpaces.ts";
import { native } from "../src/lib/native.ts";

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const tick = () => new Promise<void>((r) => setImmediate(r));

test("Browser Hub K: cross-mount cap <= 2, same-panel in-flight dedupe, zero stale commit on close/reopen, and zero reopen starvation", async () => {
  const allIds = Array.from({ length: 12 }, (_, i) => `tab-${i}`);
  let active = 0;
  let peak = 0;
  const activeById = new Map<string, number>();
  let maxSamePanelConcurrent = 0;
  const pending: Array<{ id: string; tag: number; wanted: () => boolean; d: ReturnType<typeof deferred<void>> }> = [];
  const committed: Array<{ id: string; tag: number }> = [];
  let seq = 0;

  const sharedCapture = async (id: string, wanted: () => boolean) => {
    const tag = ++seq;
    active += 1;
    peak = Math.max(peak, active);
    const sameCount = (activeById.get(id) ?? 0) + 1;
    activeById.set(id, sameCount);
    maxSamePanelConcurrent = Math.max(maxSamePanelConcurrent, sameCount);
    const d = deferred<void>();
    pending.push({ id, tag, wanted, d });
    try {
      await d.promise;
      if (wanted()) committed.push({ id, tag });
    } finally {
      active -= 1;
      activeById.set(id, (activeById.get(id) ?? 1) - 1);
    }
  };
  const listPanels = async () => new Set(allIds);

  // 1. Rapid 6x unmount/remount on same visible cards while native bridge is held: peak <= 2, same-panel concurrent === 1
  for (let round = 0; round < 6; round += 1) {
    const mount = new BrowserHubPreviewBudget(listPanels, sharedCapture);
    mount.setVisible(["tab-0", "tab-1", "tab-2"]);
    await mount.refresh();
    mount.pause();
  }
  assert.equal(peak, 2, "cross-mount peak must stay <= 2");
  assert.equal(pending.length, 2, "closed mounts must not spawn duplicate in-flight captures");
  assert.equal(maxSamePanelConcurrent, 1, "same native panel must never have duplicate concurrent captures");

  // 2. Reopen on SAME panel (tab-0) plus NEW panels (tab-9, tab-10) while pre-close tab-0 & tab-1 are still in-flight:
  //    must NOT exceed peak 2, must NOT commit stale mount-1 captures, and must wake & capture fresh tab-0/9/10 without starving!
  const reopened = new BrowserHubPreviewBudget(listPanels, sharedCapture);
  reopened.setVisible(["tab-0", "tab-9", "tab-10"]);
  await reopened.refresh();
  assert.equal(peak, 2, "reopen while 2 bridge slots are busy must wait, never spike to 4");
  assert.equal(pending.length, 2);

  // Settle pre-close tab-0 & tab-1 -> stale captures rejected, reopened immediately wakes and captures fresh tab-0 & tab-9
  for (const job of pending.splice(0, 2)) job.d.resolve();
  await tick();
  assert.equal(committed.length, 0, "pre-close stale captures must NEVER commit into reopened mount");
  assert.equal(peak, 2);
  assert.deepEqual(pending.map((j) => j.id), ["tab-0", "tab-9"]);

  // Settle tab-0 & tab-9 -> commits both and wakes tab-10
  for (const job of pending.splice(0, 2)) job.d.resolve();
  await tick();
  assert.deepEqual(pending.map((j) => j.id), ["tab-10"]);
  for (const job of pending.splice(0, 1)) job.d.resolve();
  await tick();

  assert.deepEqual(committed.map((c) => c.id), ["tab-0", "tab-9", "tab-10"]);
  assert.ok(committed.every((c) => c.tag > 2), "reopened mount must only receive post-reopen fresh captures");
  assert.equal(peak, 2);
  assert.equal(maxSamePanelConcurrent, 1);
  assert.equal(active, 0);
  reopened.pause();
});

test("Browser Hub K: identity switch / URL change / close via captureNativeSpacePreview rejects old image and captures fresh on reopen", async (t) => {
  const prior = browserSpacesStore.get();
  t.after(() => { browserSpacesStore.set(prior); });
  t.mock.method(native, "browserSupported", () => true);

  let active = 0;
  let peak = 0;
  const calls: Array<{ id: string; d: ReturnType<typeof deferred<string>> }> = [];
  t.mock.method(native, "browserSnapshot", async (id: string) => {
    active += 1;
    peak = Math.max(peak, active);
    const d = deferred<string>();
    calls.push({ id, d });
    try {
      return await d.promise;
    } finally {
      active -= 1;
    }
  });

  const setIdentity = (url: string) => {
    browserSpacesStore.set({
      spaces: [{ id: "sp-1", kind: "user", name: "work", ownership: "user", tabs: [{ id: "p-1", url, title: "work" }], activeTabId: "p-1" }],
      activeSpaceId: "sp-1",
      bookmarks: [],
    });
  };

  setIdentity("https://identity-a.invalid");
  const mountA = new BrowserHubPreviewBudget(async () => new Set(["p-1"]), captureNativeSpacePreview);
  mountA.setVisible(["p-1"]);
  await mountA.refresh();
  assert.equal(calls.length, 1);

  // Dismiss mount A & switch identity to B before slow bridge settles
  mountA.pause();
  clearBrowserSpacePreviews();
  setIdentity("https://identity-b.invalid");

  const mountB = new BrowserHubPreviewBudget(async () => new Set(["p-1"]), captureNativeSpacePreview);
  mountB.setVisible(["p-1"]);
  await mountB.refresh();
  assert.equal(calls.length, 1, "same native panel p-1 in-flight must be deduplicated across identity switch");

  // Old bridge returns identity-A screenshot -> MUST be discarded; mount B then wakes and captures fresh identity-B screenshot
  calls[0]!.d.resolve("data:image/png;base64,OLD_A");
  await tick();
  assert.equal(browserSpacesStore.get().spaces[0]?.previewDataUrl, undefined, "identity-A screenshot must NOT leak into identity-B");
  assert.equal(calls.length, 2, "mount B must wake after stale capture settles and request fresh snapshot");

  calls[1]!.d.resolve("data:image/png;base64,NEW_B");
  await tick();
  assert.equal(browserSpacesStore.get().spaces[0]?.previewDataUrl, "data:image/png;base64,NEW_B");
  assert.equal(peak, 1);
  assert.equal(active, 0);
  mountB.pause();
});
