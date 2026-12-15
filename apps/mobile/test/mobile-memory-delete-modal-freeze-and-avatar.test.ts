import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { createIosModalCoordinator } from "../src/lib/iosModalCoordinator.ts";

interface NodeFsApi {
  readFileSync: (p: string | URL, enc: "utf8") => string;
}

const fsSpec = "node:fs";
const nodeFs = (await import(fsSpec)) as NodeFsApi;

function readMobileFile(relPath: string): string {
  return nodeFs.readFileSync(new URL(`../${relPath}`, import.meta.url), "utf8");
}

describe("Mobile iOS single-slot Modal coordinator (zero stacked-modal touch freeze)", () => {
  test("strictly grants at most one modal at a time and hands off to queued dialog after settle", () => {
    const timers: Array<{ id: number; fn: () => void; ms: number; cancelled: boolean }> = [];
    let nextTimerId = 1;
    const coord = createIosModalCoordinator({
      settleMs: 180,
      schedule: (fn, ms) => {
        const handle = { id: nextTimerId++, fn, ms, cancelled: false };
        timers.push(handle);
        return handle as unknown as ReturnType<typeof setTimeout>;
      },
      cancel: (raw) => {
        const handle = raw as unknown as { cancelled: boolean };
        handle.cancelled = true;
      },
    });

    const events: string[] = [];
    // 1. MemoryDetailSheet opens
    coord.request(1, () => events.push("sheet:open"));
    assert.deepEqual(events, ["sheet:open"]);
    assert.equal(coord.getActiveId(), 1);

    // 2. Delete PocketDialog requests while MemoryDetailSheet is still active -> queued, never stacked!
    coord.request(2, () => events.push("dialog:open"));
    assert.deepEqual(events, ["sheet:open"]);
    assert.equal(coord.getActiveId(), 1);
    assert.equal(coord.getPendingCount(), 1);

    // 3. MemoryDetailSheet unmounts -> enters 180ms UIKit settle before granting dialog
    coord.release(1, false);
    assert.equal(coord.getActiveId(), null);
    assert.deepEqual(events, ["sheet:open"]);
    assert.equal(timers.length, 1);
    assert.equal(timers[0]?.ms, 180);

    // 4. Settle finishes -> Delete PocketDialog presents cleanly!
    timers[0]!.fn();
    assert.deepEqual(events, ["sheet:open", "dialog:open"]);
    assert.equal(coord.getActiveId(), 2);
    assert.equal(coord.getPendingCount(), 0);

    // 5. Native onDismiss releases immediately when next modal waits
    coord.request(3, () => events.push("editor:open"));
    coord.release(2, true);
    assert.deepEqual(events, ["sheet:open", "dialog:open", "editor:open"]);
    assert.equal(coord.getActiveId(), 3);
    coord.release(3, true);
    assert.equal(coord.getActiveId(), null);
  });

  test("500-step rapid modal churn chaos maintains invariant activeCount <= 1 and zero leaked slots", () => {
    const pendingTimers: Array<{ fn: () => void; cancelled: boolean }> = [];
    const coord = createIosModalCoordinator({
      settleMs: 50,
      schedule: (fn) => {
        const entry = { fn, cancelled: false };
        pendingTimers.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      cancel: (raw) => {
        (raw as unknown as { cancelled: boolean }).cancelled = true;
      },
    });

    let activeCount = 0;
    const activeSet = new Set<number>();
    let seed = 0x5eed1234;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    for (let i = 0; i < 500; i += 1) {
      const slot = 1 + Math.floor(nextRand() * 6);
      const op = nextRand();
      if (op < 0.45) {
        coord.request(slot, () => {
          if (!activeSet.has(slot)) {
            activeSet.add(slot);
            activeCount += 1;
          }
          assert.ok(activeCount <= 1, `at most 1 modal may be active on iOS (got ${activeCount})`);
        });
      } else if (op < 0.85) {
        if (activeSet.delete(slot)) activeCount -= 1;
        coord.release(slot, nextRand() < 0.3);
      } else {
        while (pendingTimers.length > 0) {
          const t = pendingTimers.shift()!;
          if (!t.cancelled) t.fn();
        }
      }
    }

    for (let s = 1; s <= 6; s += 1) {
      if (activeSet.delete(s)) activeCount -= 1;
      coord.release(s, true);
    }
    while (pendingTimers.length > 0) {
      const t = pendingTimers.shift()!;
      if (!t.cancelled) t.fn();
    }
    assert.equal(coord.getActiveId(), null);
    assert.equal(coord.getPendingCount(), 0);
  });
});

describe("Mobile memory delete non-stacking, PocketDialog/PocketSheet freeze guards & Settings living avatar parity", () => {
  test("PocketSheet and PocketDialog use serialized iOS modal slot, unmount when hidden, and arm dismiss safety guard", () => {
    const pocketSrc = readMobileFile("src/components/pocket.tsx");
    assert.match(pocketSrc, /useSerializedModalVisible/);
    assert.match(pocketSrc, /if \(!modalVisible\) return null;/);
    assert.match(pocketSrc, /dismissGuardTimerRef/);
    assert.match(pocketSrc, /onDismiss=\{onNativeDismiss\}/);
  });

  test("memories.tsx and MobileCalendarTab.tsx yield MemoryDetailSheet/TaskDetailSheet before presenting PocketDialog delete confirm", () => {
    const memSrc = readMobileFile("src/app/assistant-config/memories.tsx");
    assert.match(memSrc, /node=\{!editorMode && !linkSheetSource && !confirmDelete \? selectedNode : null\}/);
    const calSrc = readMobileFile("src/components/MobileCalendarTab.tsx");
    assert.match(calSrc, /visible=\{visible && !confirmDelete\}/);
  });

  test("settings.tsx top-left device avatar follows assistant's MobileLivingCompanion instead of hardcoded PORTRAIT/Mascot", () => {
    const settingsSrc = readMobileFile("src/app/(tabs)/settings.tsx");
    assert.match(settingsSrc, /import \{ MobileLivingCompanion \} from "\.\.\/\.\.\/components\/MobileLivingCompanion"/);
    assert.match(settingsSrc, /<MobileLivingCompanion\s+mood=\{link === "online" \|\| demo \? "idle" : "sleepy"\}/);
    assert.equal(settingsSrc.includes("const PORTRAIT ="), false, "hardcoded static PORTRAIT must be removed");
  });
});
