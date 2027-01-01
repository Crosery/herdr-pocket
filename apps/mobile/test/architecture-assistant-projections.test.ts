import assert from "node:assert/strict";
import { it } from "node:test";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

installMobileTsxHooks({
  namespace: "architecture-assistant-projections",
  stubs: {
    "expo-router": "export function useFocusEffect() {}",
    "./store": `
      import { create } from "zustand";
      export const useSettings = create(() => ({ server: "mock://demo", deviceId: "viewer" }));
      export const useLive = create(() => ({ devices: {} }));
    `,
    "./auth": "export function loadToken() { throw new Error('local only'); }",
    "./assistant": "export function assistantRequest() { throw new Error('local only'); }",
  },
});

const workspace = await import("../src/lib/assistantWorkspace.ts");
const actions = await import("../src/lib/mobileWorkspaceActions.ts");
const { MOBILE_ONBOARDING_PRESETS } = await import("../src/lib/mobileCalendarFilter.ts");

it("onboarding writes through the board's own replica, preserving one queue and no duplicate tasks", async () => {
  const preset = MOBILE_ONBOARDING_PRESETS[0];
  assert.ok(preset);
  assert.equal(actions.activeMobileWorkspace().useAssistantWorkspace, workspace.useAssistantWorkspace);
  const first = await actions.applyMobileOnboardingPresets([preset.id]);
  assert.equal(first.seededTasks, 1);
  const board = workspace.useAssistantWorkspace.getState();
  assert.equal(board.pending, 0);
  assert.ok(Object.values(board.entries).some((entry) => entry.kind === "task" && entry.value?.title === preset.title));
  const again = await actions.applyMobileOnboardingPresets([preset.id]);
  assert.equal(again.seededTasks, 0);
});

it("memory frames refresh only a server-backed projection and target its current assistant", async (t) => {
  const { getMobileUnifiedMemoryClient } = await import("../src/lib/mobileUnifiedMemoryRuntime.ts");
  const client = getMobileUnifiedMemoryClient();
  const original = client.load;
  const loads: string[] = [];
  client.load = async (id) => { if (id) loads.push(id); return null; };
  t.after(() => { client.load = original; client.reset(); });
  const { onAssistantMemoriesFrame } = await import("../src/lib/assistantConfig.ts");
  client.useStore.setState({ assistantId: "demo", serverBacked: false });
  onAssistantMemoriesFrame({ type: "assistant_memories", revision: 1 });
  assert.deepEqual(loads, []);
  client.useStore.setState({ assistantId: "other", serverBacked: true });
  assert.equal(getMobileUnifiedMemoryClient(), client);
  onAssistantMemoriesFrame({ type: "assistant_memories", revision: 2 });
  assert.deepEqual(loads, ["other"]);
});
