import assert from "node:assert/strict";
import test from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import { resizeSplitPair, type SplitNode } from "../src/shell/splitTree.ts";
import { createHerdrDocSyncController } from "../src/shell/herdrDocSync.ts";
import { renameShellTab, shellStore } from "../src/shell/shellStore.ts";
import {
  clearSessionEventsCache,
  getCachedSessionEvents,
  setCachedSessionEvents,
  invalidateCachedSession,
  createSessionPrefetcher,
} from "../src/lib/sessionEventsCache.ts";
import { reconcileOutgoingSends } from "../src/lib/chatQueueLogic.ts";
import type { HerdrDoc } from "@herdr-pocket/protocol";

const example = (): HerdrDoc => ({
  spaces: [
    {
      id: "space",
      name: "space",
      folder: "example",
      tabs: [{ id: "tab", name: "initial", root: { id: "pane", type: "block", content: { terminal: "term" } } }],
    },
  ],
});

test("CAS retries the current unsent edit after transient writes without pretending it was acknowledged", async () => {
  const pick = seeded(455);
  let version = 1,
    remote = example(),
    failures = 0;
  const ctrl = createHerdrDocSyncController(
    {
      async getDoc() {
        return { version, value: remote };
      },
      async setDoc(_, value, base) {
        assert.equal(base, version);
        if (failures > 0) {
          failures--;
          throw new Error("temporarily offline");
        }
        remote = value;
        return { ok: true, version: ++version };
      },
      getAgents: () => ({}),
      getSpaces: () => ({}),
      getDevices: () => ({}),
    },
    60000
  );
  try {
    await ctrl.syncHost("host");
    for (let i = 0; i < 40; i++) {
      failures = 1 + pick(4);
      const name = `edit-${i}`;
      renameShellTab(shellStore.get().tabs[0]!.id, name);
      ctrl.handleShellChange();
      while (failures) {
        await ctrl.flushHost("host");
        assert.equal(ctrl.getSlotSnapshot("host")!.dirty, true);
      }
      await ctrl.syncHost("host");
      assert.equal(remote.spaces[0]!.tabs[0]!.name, name);
      assert.equal(ctrl.getSlotSnapshot("host")!.dirty, false);
    }
  } finally {
    ctrl.reset();
    shellStore.set({ tabs: [] });
  }
});

test("split resize preserves pair sum, leaf identity/order and untouched siblings", () => {
  const pick = seeded(12);
  for (let i = 0; i < 1000; i++) {
    const branch: SplitNode = {
      id: "root",
      type: "split",
      axis: "row",
      weight: 1,
      children: Array.from({ length: 3 + pick(7) }, (_, j) => ({
        id: `leaf-${j}`,
        type: "leaf",
        weight: 0.08 + pick(1900) / 100,
        content: { kind: "agent", agentKey: `host/hc:${j}`, mode: "term" },
      })),
    };
    const j = pick(branch.children.length - 1),
      next = resizeSplitPair(branch, "root", j, (pick(300) - 150) / 100);
    assert.ok(next.type === "split");
    for (let k = 0; k < next.children.length; k++) {
      const leaf = next.children[k]!;
      assert.equal(leaf.id, branch.children[k]!.id);
      assert.ok(leaf.weight >= 0.08 - 1e-9 && leaf.weight <= 20 + 1e-9);
      if (k !== j && k !== j + 1) assert.equal(leaf, branch.children[k]);
    }
    assert.ok(
      Math.abs(
        next.children[j]!.weight +
          next.children[j + 1]!.weight -
          branch.children[j]!.weight -
          branch.children[j + 1]!.weight
      ) < 1e-9
    );
  }
});

test("an in-flight SWR response cannot resurrect an invalidated entry or overwrite a live update", async () => {
  const pick = seeded(744);
  try {
    for (let i = 0; i < 200; i++) {
      clearSessionEventsCache();
      let finish!: () => void;
      const event = (id: string) => ({ id, session: "session", ts: 1, kind: "reasoning" as const, text: id });
      const prefetcher = createSessionPrefetcher(async () => {
        await new Promise<void>((r) => {
          finish = r;
        });
        return { events: [event("stale")], sessionKey: "session" };
      });
      const pending = prefetcher.prefetch("host", "agent", "session");
      assert.equal(prefetcher.prefetch("host", "agent", "session"), pending);
      let expected: string | undefined;
      for (let j = 1 + pick(5); j > 0; j--) {
        switch (pick(4)) {
          case 0:
            clearSessionEventsCache();
            expected = undefined;
            break;
          case 1:
            invalidateCachedSession("agent");
            expected = undefined;
            break;
          case 2:
            invalidateCachedSession("agent", "session");
            expected = undefined;
            break;
          default:
            expected = `live-${j}`;
            setCachedSessionEvents("agent", "session", [event(expected)]);
        }
      }
      finish();
      await pending;
      assert.equal(getCachedSessionEvents("agent", "session")?.events[0]?.id, expected);
    }
  } finally {
    clearSessionEventsCache();
  }
});

test("outbox never matches a watermark row; failed sends are retained even if the server echoes their text", () => {
  const pick = seeded(556);
  for (let i = 0; i < 350; i++) {
    const ts = 1_000_000 + pick(3000),
      failed = pick(2) === 0,
      seen = pick(2) === 0;
    const send = {
      id: "outgoing",
      text: `message-${i}`,
      state: failed ? ("failed" as const) : ("sent" as const),
      attachedCount: 0,
      ts,
      seenUserRowIds: seen ? ["persisted"] : [],
    };
    const res = reconcileOutgoingSends(
      [send],
      [{ id: "persisted", text: send.text, kind: "user", attachedCount: 0, attachedLines: [], ts }],
      "idle",
      ts + 100
    );
    assert.deepEqual(res.matchedIds, failed || seen ? [] : [send.id]);
  }
});

test("reverting a layout while its previous edit is awaiting CAS still persists the latest intent", async () => {
  let remote = example(),
    version = 1,
    finish!: () => void;
  const ctrl = createHerdrDocSyncController(
    {
      async getDoc() {
        return { version, value: remote };
      },
      async setDoc(_, value, base) {
        if (base === 2)
          await new Promise<void>((r) => {
            finish = r;
          });
        remote = value;
        return { ok: true, version: ++version };
      },
      getAgents: () => ({}),
      getSpaces: () => ({}),
      getDevices: () => ({}),
    },
    60000
  );
  try {
    await ctrl.syncHost("host");
    const id = shellStore.get().tabs[0]!.id;
    renameShellTab(id, "published");
    ctrl.handleShellChange();
    await ctrl.flushHost("host");
    renameShellTab(id, "edited");
    ctrl.handleShellChange();
    const pending = ctrl.flushHost("host");
    renameShellTab(id, "published");
    ctrl.handleShellChange();
    finish();
    await pending;
    assert.equal(remote.spaces[0]!.tabs[0]!.name, "published");
  } finally {
    ctrl.reset();
    shellStore.set({ tabs: [] });
  }
});

test("reset detaches outstanding reads; an old controller slot cannot repaint the new shell", async () => {
  let finish!: () => void;
  const ctrl = createHerdrDocSyncController({
    async getDoc() {
      await new Promise<void>((r) => {
        finish = r;
      });
      return { value: example(), version: 1 };
    },
    async setDoc() {
      throw Error("no writes expected");
    },
    getAgents: () => ({}),
    getSpaces: () => ({}),
    getDevices: () => ({}),
  });
  try {
    const pending = ctrl.syncHost("host");
    ctrl.reset();
    finish();
    await pending;
    assert.deepEqual(shellStore.get().tabs, []);
  } finally {
    ctrl.reset();
    shellStore.set({ tabs: [] });
  }
});
