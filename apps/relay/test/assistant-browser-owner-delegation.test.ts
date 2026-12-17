import assert from "node:assert/strict";
import test from "node:test";
import { executePluginTool, isOwnerExplicitBrowserDelegation, normalizePlugins } from "../src/assistant/plugins.ts";

test("Relay Scenario: detects explicit owner browser delegation from real user chat and rejects hands-off/unrelated messages", () => {
  const positives = [
    "你这边去操作点击就行了，不需要我来帮你，只需要点击对应的几个按钮就行",
    "不用我接管，你直接点同意就行",
    "交给你来操作吧",
    "交还给你继续操作",
    "你帮我点一下确定按钮",
    "不需要我操作，你继续处理",
    "You click the button and continue",
    "resume browser and click accept",
  ];
  for (const text of positives) {
    assert.equal(isOwnerExplicitBrowserDelegation(text), true, `expected delegation=true for: ${text}`);
  }

  const negatives = [
    "",
    "帮我看下今天天气怎么样",
    "停下，我自己来操作",
    "不要动，我自己来点",
    "别点那个按钮，等我看一下",
    "急停",
    "stop now, don't click anything",
    "看看我的任务列表",
  ];
  for (const text of negatives) {
    assert.equal(isOwnerExplicitBrowserDelegation(text), false, `expected delegation=false for: ${text}`);
  }
});

test("Relay Scenario: forwards ownerDelegatedResume to host browser.act ONLY when server-verified from owner chat turn", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const baseDeps = {
    plugins: normalizePlugins({ browser: true }),
    webhooks: [],
    resolveDevice: () => "host-mac",
    deviceName: () => "Home Mac",
    callHost: async <T = unknown>(_id: string, _method: string, params: Record<string, unknown>) => {
      calls.push(params);
      return {
        ok: true,
        spaceId: "ai-1",
        page: "p1",
        ownership: "agentWorking",
      } as T;
    },
    requireConfirm: () => null,
  };

  // LLM trying to forge ownerDelegatedResume inside tool input MUST be ignored when deps.ownerDelegatedBrowserResume is false.
  await executePluginTool(
    "browser_act",
    { op: "click", target: "text=同意", ownerDelegatedResume: true },
    { ...baseDeps, ownerDelegatedBrowserResume: false },
  );
  assert.equal(calls.length, 1);
  assert.equal("ownerDelegatedResume" in calls[0]!, false, "LLM input must never forge ownerDelegatedResume");

  // Server-verified owner delegation forwards ownerDelegatedResume: true cleanly.
  await executePluginTool(
    "browser_act",
    { op: "click", target: "text=同意" },
    { ...baseDeps, ownerDelegatedBrowserResume: true },
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.ownerDelegatedResume, true);
});
