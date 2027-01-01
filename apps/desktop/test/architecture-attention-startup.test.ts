import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent } from "@herdr-pocket/protocol";
import { jumpToAttentionAgent, resetAttentionRuntimeForTest } from "../src/lib/attentionCenter.ts";
import { liveStore } from "../src/lib/store.ts";
import { currentWorkspace } from "../src/lib/workspaceAccess.ts";

test("a click during startup opens only the last current attention target after the workspace loads", async t => {
  assert.equal(currentWorkspace(), undefined);
  const agent = (localId: string): Agent => ({
    key: "host/hc:" + localId, deviceId: "host", localId,
    source: "hc", harness: "codex", status: "done", isShell: false, updatedAt: Date.now(),
  });
  const first = agent("first");
  const latest = agent("latest");
  const previous = liveStore.get();
  t.after(() => {
    resetAttentionRuntimeForTest();
    liveStore.set(previous);
  });
  liveStore.set({ agents: { host: [first, latest] } });
  assert.equal(jumpToAttentionAgent(first.key), true);
  assert.equal(jumpToAttentionAgent(latest.key), true);
  const { shellStore, tabLeaves } = await import("../src/shell/shellStore.ts");
  const { tabs, active } = shellStore.get();
  const agents = tabs.flatMap(tabLeaves).map(leaf => leaf.content).filter(c => c.kind === "agent");
  assert.deepEqual(agents.map(c => c.agentKey), [latest.key]);
  assert.equal(tabs.find(t => t.kind === "agent")?.id, active);
});
