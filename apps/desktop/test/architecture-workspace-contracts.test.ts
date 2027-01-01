import assert from "node:assert/strict";
import { test } from "node:test";
import { openAgentFileTarget } from "../src/lib/openFileTarget.ts";
import { currentWorkspace } from "../src/lib/workspaceAccess.ts";
import { terminalGridInMotion } from "../src/lib/terminalGridLease.ts";

test("file links stay independent of shell initialization and navigate the installed workspace", async () => {
  assert.equal(currentWorkspace(), undefined);
  const { shellStore } = await import("../src/shell/shellStore.ts");
  assert.equal(currentWorkspace()?.store, shellStore);
  const previous = shellStore.get();
  const agent = { key: "host/hc:docs", cwd: "/workspace/demo" };
  try {
    shellStore.set({ tabs: [], active: null });
    assert.ok(openAgentFileTarget(agent, "README.md#L1"));
    const { tabs, active } = shellStore.get();
    const tab = tabs.find(t => t.id === active);
    assert.ok(tab?.kind === "file");
    assert.equal(tab.absPath, agent.cwd + "/README.md");
    assert.equal(tab.agentKey, agent.key);
    assert.equal(tab.line, 1);
  } finally {
    shellStore.set(previous);
  }
});

test("terminal grid reads the same resize fence as the split controller", async () => {
  const { setInteractiveResizeActive } = await import("../src/shell/splitMotion.ts");
  const host = { closest: () => null } as unknown as HTMLElement;
  assert.equal(terminalGridInMotion(host), false);
  try {
    setInteractiveResizeActive(true);
    assert.equal(terminalGridInMotion(host), true);
  } finally {
    setInteractiveResizeActive(false);
  }
  assert.equal(terminalGridInMotion(host), false);
});
