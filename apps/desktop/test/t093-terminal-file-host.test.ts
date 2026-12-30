import assert from "node:assert/strict";
import { test } from "node:test";
import { localHostIdStore } from "../src/lib/fonts.ts";
import { sameFile, sameOpenFile } from "../src/shell/fileTabDedupe.ts";
import { openFileTab, shellStore } from "../src/shell/shellStore.ts";

// A selected workspace can contain tabs from more than one computer.
const spaceKey = "viewer\u0000shared";
const absPath = "/workspace/demo/preview.png";
const title = "preview.png";
const localAgent = "viewer/hc:project";
const remoteAgent = "source/hc:project";
const file = { kind: "file" as const, agentKey: "local", path: absPath, title, absPath, spaceKey };

test("identical paths under the local alias require a verified host, not the same workspace", () => {
  for (const localHostId of [null, "", "viewer"]) {
    const context = { spaceKey, localHostId };
    assert.equal(sameFile(file, remoteAgent, title, absPath, context), false);
    assert.equal(sameFile({ ...file, agentKey: remoteAgent }, "local", title, absPath, context), false);
    assert.equal(sameFile(file, localAgent, title, absPath, context), localHostId === "viewer");
  }
  assert.equal(sameFile(file, "local/hc:unconfirmed", title, absPath, { spaceKey }), false);
  assert.equal(sameFile(file, "local", title, absPath), true);
  assert.equal(sameFile({ ...file, agentKey: remoteAgent }, "source/hc:other", title, absPath), true);
});

test("a stale resolved alias never overrides the opening computer", () => {
  const stale = { ...file, resolvedFrom: [JSON.stringify([remoteAgent, title])] };
  assert.equal(sameOpenFile(stale, remoteAgent, title, absPath, { spaceKey, localHostId: "viewer" }), false);
});

test("openFileTab focuses the source computer in either order, reusing only confirmed local aliases", () => {
  const before = shellStore.get();
  const localId = localHostIdStore.get();
  try {
    for (const [host, agent, reuse] of [
      ["viewer", remoteAgent, false],
      [null, localAgent, false],
      ["viewer", localAgent, true],
    ] as const) {
      localHostIdStore.set(host);
      for (const [first, second] of [["local", agent], [agent, "local"]] as const) {
        shellStore.set({ tabs: [], active: null, selectedSpace: spaceKey });
        openFileTab(first, absPath, title, { absPath, spaceKey });
        const original = shellStore.get().active;
        assert.ok(original);
        openFileTab(second, absPath, title, { absPath, spaceKey });
        const { active, tabs } = shellStore.get();
        assert.equal(tabs.length, reuse ? 1 : 2);
        assert.equal(active === original, reuse);
        const selected = tabs.find(tab => tab.id === active);
        assert.ok(selected?.kind === "file");
        assert.equal(selected.agentKey, reuse ? first : second);
        openFileTab(first, absPath, title, { absPath, spaceKey });
        assert.equal(shellStore.get().active, original);
      }
    }
  } finally {
    localHostIdStore.set(localId);
    shellStore.set(before);
  }
});
