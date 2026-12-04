import assert from "node:assert/strict";
import test from "node:test";
import { seeded } from "../../../tests/_seed.ts";
import {
  shellStore,
  tabLeaves,
  tabRootNode,
  openFileTab,
  splitTabPane,
  closeTab,
  closeTabPane,
  focusTabPane,
  toggleZoomTabPane,
  swapTabPanes,
  mergeTabIntoSplit,
  detachPaneToTab,
  unsplitTabToTabs,
  resizeTabSplit,
  reconcileHostHerdrDoc,
} from "../src/shell/shellStore.ts";
import type { SplitNode } from "../src/shell/splitTree.ts";
const file = (id: string) => ({
  kind: "file" as const,
  agentKey: "example/hc:term",
  path: id,
  title: id,
  spaceKey: "example\0space",
});

test("replaying a split with an already allocated pane ID does not insert another leaf", () => {
  const before = shellStore.get();
  try {
    shellStore.set({ tabs: [], active: null, selectedSpace: null });
    openFileTab("example/hc:term", "base", "base");
    const tab = shellStore.get().tabs[0]!;
    const origin = tabLeaves(tab)[0]!.id;
    splitTabPane(tab.id, origin, "right", file("split"), { newPaneId: "new" });
    splitTabPane(tab.id, origin, "right", file("split"), { newPaneId: "new" });
    assert.deepEqual(
      tabLeaves(shellStore.get().tabs[0]!).map((p) => p.id),
      [origin, "new"]
    );
  } finally {
    shellStore.set(before);
  }
});

test("shell operation histories conserve file ownership, leaf contents and valid active/focus/zoom references", () => {
  const before = shellStore.get();
  try {
    for (let run = 0; run < 64; run++) {
      const pick = seeded(28943 + run),
        expected = new Set<string>();
      shellStore.set({ tabs: [], active: null, selectedSpace: null, activeBySpace: {}, navHistoryBySpace: {} });
      for (let i = 0; i < 80; i++) {
        const state = shellStore.get(),
          locals = state.tabs.filter((t) => !t.docHostId),
          t = locals[pick(locals.length)];
        const leaves = t ? tabLeaves(t) : [],
          l = leaves[pick(leaves.length)],
          other = locals.filter((x) => x !== t)[0];
        const id = `file-${i}`,
          op = pick(12),
          dir = pick(2) ? "right" : "down";
        if (!t || op === 0) {
          openFileTab("example/hc:term", id, id, { spaceKey: "example\0space" });
          expected.add(id);
        } else if (op === 1 || op === 2) {
          splitTabPane(t.id, l!.id, dir, file(id), { newPaneId: `pane-${i}` });
          expected.add(id);
        } else if (op === 3) {
          for (const v of leaves) if (v.content.kind === "file") expected.delete(v.content.path);
          closeTab(t.id);
        } else if (op === 4) {
          if (l!.content.kind === "file") expected.delete(l!.content.path);
          closeTabPane(t.id, l!.id);
        } else if (op === 5) detachPaneToTab(t.id, l!.id);
        else if (op === 6 && other) mergeTabIntoSplit(t.id, other.id, tabLeaves(other)[0]!.id, dir);
        else if (op === 7) unsplitTabToTabs(t.id);
        else if (op === 8) {
          focusTabPane(t.id, l!.id);
          toggleZoomTabPane(t.id, l!.id);
        } else if (op === 9) swapTabPanes(t.id, l!.id, leaves[pick(leaves.length)]!.id);
        else if (op === 10) {
          const root = tabRootNode(t);
          if (root.type === "split") {
            const sum = (n: SplitNode) => (n.type === "split" ? n.children.reduce((a, c) => a + c.weight, 0) : 0);
            resizeTabSplit(t.id, root.id, 0, (pick(100) - 50) / 100);
            assert.ok(
              Math.abs(sum(tabRootNode(shellStore.get().tabs.find((v) => v.id === t.id)!)) - sum(root)) < 1e-8
            );
          }
        } else {
          const host = `remote-${pick(2)}`,
            sp = `s-${pick(3)}`;
          reconcileHostHerdrDoc(host, {
            spaces: pick(4)
              ? [
                  {
                    id: sp,
                    name: sp,
                    folder: "example",
                    tabs: [
                      {
                        id: "remote-tab",
                        name: "remote",
                        root: { type: "block", id: `${host}-block`, content: { terminal: "term" } },
                      },
                    ],
                  },
                ]
              : [],
          });
        }
        const next = shellStore.get(),
          ids = next.tabs.flatMap((t) => tabLeaves(t).map((l) => l.id));
        assert.ok(!next.active || next.tabs.some((t) => t.id === next.active));
        assert.equal(new Set(ids).size, ids.length, `duplicate leaf: trace ${run}, step ${i}`);
        const files: string[] = [];
        for (const tab of next.tabs) {
          const leaves = tabLeaves(tab);
          assert.ok(leaves.length);
          if (tab.split) {
            assert.ok(leaves.some((x) => x.id === tab.split!.focusedPaneId));
            assert.ok(!tab.split.zoomedPaneId || leaves.some((x) => x.id === tab.split!.zoomedPaneId));
          }
          for (const { content: c } of leaves) {
            if (c.kind === "file") {
              assert.equal(c.spaceKey, "example\0space");
              files.push(c.path);
            } else {
              assert.equal(c.kind, "agent");
              if (c.kind === "agent") assert.equal(c.agentKey, `${tab.docHostId}/hc:term`);
            }
          }
        }
        assert.deepEqual(files.sort(), [...expected].sort(), `trace ${run}, step ${i}`);
      }
    }
  } finally {
    shellStore.set(before);
  }
});

test("independent hosts may allocate the same Herdr block id without suppressing a split", () => {
  const before = shellStore.get();
  try {
    shellStore.set({ tabs: [], active: null, selectedSpace: null });
    for (const host of ["east", "west"]) {
      reconcileHostHerdrDoc(host, {
        spaces: [
          {
            id: "s",
            name: "space",
            folder: "space",
            tabs: [
              {
                id: "t",
                name: "tab",
                root: { type: "block", id: "base", content: { terminal: "term" } },
              },
            ],
          },
        ],
      });
      const tab = shellStore.get().tabs.find((t) => t.docHostId === host)!;
      assert.equal(
        splitTabPane(
          tab.id,
          "base",
          "right",
          { kind: "agent", agentKey: `${host}/hc:other` },
          { newPaneId: "p2", dedupeOtherTabs: true }
        ),
        "p2"
      );
      assert.deepEqual(
        tabLeaves(shellStore.get().tabs.find((t) => t.id === tab.id)!).map((l) => l.id),
        ["base", "p2"]
      );
    }
  } finally {
    shellStore.set(before);
  }
});
