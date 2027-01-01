import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AssistantItem } from "@herdr-pocket/protocol";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

async function onboarding(t: TestContext, previous?: AssistantItem) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-first-greeting-"));
  const dbPath = join(dir, "relay.db");
  if (previous) {
    const store = new Store(dbPath);
    try {
      store.putAssistantItem(previous.id, previous.ts, previous);
    } finally {
      store.close();
    }
  }
  const relay = new Relay({ dbPath, log: () => {}, releasePollIntervalMs: 0 });
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const port = await relay.listen(0, "127.0.0.1");
  const endpoint = `http://127.0.0.1:${port}/v1/assistant`;
  const viewer = relay.store.createDevice({ kind: "viewer", name: "Viewer" });
  const headers = { authorization: `Bearer ${viewer.token}`, "content-type": "application/json" };
  return {
    async apply(name: string, triggerGreeting: boolean) {
      const res = await fetch(`${endpoint}/onboarding/apply`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name, executionMode: "acp", triggerGreeting }),
      });
      assert.equal(res.status, 200);
      return ((await res.json()) as { greetingCreated: boolean }).greetingCreated;
    },
    async items(): Promise<AssistantItem[]> {
      const res = await fetch(endpoint, { headers });
      assert.equal(res.status, 200);
      return ((await res.json()) as { items: AssistantItem[] }).items;
    },
  };
}

test("首次完成引导只主动问候一次，使用自定义名字，不播报引擎或电脑状态", async (t) => {
  const api = await onboarding(t);
  assert.equal(await api.apply("  小雨  ", true), true);
  const items = await api.items();
  assert.equal(items.length, 1);
  const [greeting] = items;
  assert.ok(greeting);
  assert.equal(greeting.id, "onboarding-greeting-v1");
  assert.equal(greeting.role, "assistant");
  assert.equal(greeting.text, "你好，我是小雨。你想让我先帮你做什么？");
  assert.equal(await api.apply("阿柚", true), false);
  assert.deepEqual(await api.items(), items);
});

test("已有普通会话时完成引导不插入问候，也不修改原消息", async (t) => {
  const previous: AssistantItem = { id: "user-request", ts: Date.now(), role: "user", text: "整理一下今天的安排。" };
  const api = await onboarding(t, previous);
  assert.equal(await api.apply("小雨", true), false);
  assert.deepEqual(await api.items(), [previous]);
});

test("不请求问候的引导不会向空会话写消息", async (t) => {
  const api = await onboarding(t);
  assert.equal(await api.apply("小雨", false), false);
  assert.deepEqual(await api.items(), []);
});
