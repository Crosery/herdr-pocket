import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent } from "@herdr-pocket/protocol";
import {
  chatQueueStore,
  drainAgentQueueIfReady,
  enqueuePrompt,
  resetChatQueueForTest,
  schedulePendingModelSwitch,
} from "../src/lib/chatQueue.ts";
import { DEMO_URL, mockApi } from "../src/lib/mock.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";
import { setComposerDraftText, getComposerDraft } from "../src/lib/composerDrafts.ts";

const model = "demo/gpt-6.3-astra";
const agent: Agent = {
  key: "demo/hc:t1",
  deviceId: "demo",
  localId: "t1",
  source: "hc",
  harness: "codex",
  status: "idle",
  sessionKey: "codex:test",
  model,
  thinkingLevel: "xhigh",
  programPid: 7,
  updatedAt: 0,
  isShell: false,
};
const key = agent.key;
const state = () => chatQueueStore.get().pendingSwitchByAgent[key];
const schedule = (thinkingLevel: string) => schedulePendingModelSwitch(agent, { thinkingLevel });
function fixture(t: test.TestContext) {
  const live = liveStore.get();
  const settings = settingsStore.get();
  const orig = mockApi.call;
  const calls: string[] = [];
  let release!: (result: unknown) => void;
  settingsStore.set({ ...settings, server: DEMO_URL });
  const setAgent = (a: Agent) =>
    liveStore.set({
      ...live,
      devices: { demo: { id: "demo", name: "fixture", kind: "host", platform: "darwin", online: true } },
      agents: { demo: [a] },
    });
  setAgent(agent);
  setComposerDraftText(key, "keep me");
  mockApi.call = (async (_to: string, method: string) => {
    calls.push(method);
    if (method === "agent.setModel")
      return new Promise((r) => {
        release = r;
      });
    return {};
  }) as typeof mockApi.call;
  t.after(() => {
    mockApi.call = orig;
    settingsStore.set(settings);
    liveStore.set(live);
    resetChatQueueForTest();
    setComposerDraftText(key, "");
  });
  return {
    calls,
    setAgent,
    done: async (application = "observed", currentThinking = "persistent") => {
      release({ ok: true, application, currentModel: model, currentThinking });
      await setImmediate();
    },
  };
}

test("keep the switch, message and draft during acknowledgement and on an unconfirmed reply", async (t) => {
  const f = fixture(t);
  schedule("persistent");
  enqueuePrompt(agent, "wait for persistent", []);
  drainAgentQueueIfReady(agent);
  const applying = state()?.applying;
  await f.done("submitted");
  assert.equal(applying, true);
  assert.ok(state()?.failure);
  assert.deepEqual(f.calls, ["agent.setModel", "agent.models"]);
  drainAgentQueueIfReady(agent);
  assert.equal(chatQueueStore.get().queuedByAgent[key]?.length, 1);
  assert.equal(getComposerDraft(key).text, "keep me");
});

test("late success does not clear a newer choice or write the middle choice", async (t) => {
  const f = fixture(t);
  schedule("persistent");
  drainAgentQueueIfReady(agent);
  schedule("low");
  schedule("ultra");
  await f.done();
  assert.equal(state()?.thinkingLevel, "ultra");
  assert.deepEqual(f.calls, ["agent.setModel"]);
});

test("a replacement thread never receives the previous effort or its dependent message", async (t) => {
  const f = fixture(t);
  schedule("persistent");
  enqueuePrompt(agent, "do not move", []);
  const other = { ...agent, sessionKey: "codex:replacement" };
  f.setAgent(other);
  drainAgentQueueIfReady(other);
  assert.deepEqual(f.calls, []);
  assert.ok(state()?.failure);
  assert.equal(chatQueueStore.get().queuedByAgent[key]?.length, 1);
});

test("a receipt for the original thread cannot release text to the new one, even on cancellation", async (t) => {
  const f = fixture(t);
  schedule("persistent");
  drainAgentQueueIfReady(agent);
  enqueuePrompt(agent, "hold", []);
  const other = { ...agent, programPid: 19, sessionKey: "codex:new" };
  f.setAgent(other);
  await f.done();
  assert.match(state()?.failure ?? "", /会话/);
  const { cancelPendingModelSwitch } = await import("../src/lib/chatQueue.ts");
  cancelPendingModelSwitch(key);
  drainAgentQueueIfReady(other);
  assert.equal(chatQueueStore.get().queuedByAgent[key]?.[0]?.text, "hold");
  assert.deepEqual(f.calls, ["agent.setModel"]);
});
