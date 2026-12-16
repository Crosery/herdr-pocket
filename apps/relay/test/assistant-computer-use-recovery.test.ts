import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

const host = { kind: "host", id: "host", label: "本机", online: true, supported: true };
const stopped = { agentKey: "__assistant__", target: "host", ownership: "stoppedByPerson" };

async function exercise(t: TestContext, name: string, input: Record<string, unknown>, reply: Record<string, unknown>, confirm = false) {
  const store = new Store(":memory:");
  const requests: LlmRequest[] = [];
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const assistant = new Assistant({
    store, promptEpoch: 0, confirm: confirm ? "always" : "never",
    host: {
      devices: () => [{ id: "local", name: "本机", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 }],
      agents: () => [], log() {}, toViewers() {},
      call: (async (_device: string, method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (method === "cu.status") return { enabled: true, installed: true, platform: "macos", sessions: [], ...reply };
        if (method === "cu.devices") return { host, android: [] };
        if (method === "cu.act") return {
          ok: false, sessionId: "session-test", platform: "macos", mode: "background", ownership: "agentWorking", ...reply,
        };
        throw new Error(`Unexpected method ${method}`);
      }) as AssistantHost["call"],
    },
    llm: async req => {
      requests.push(req);
      if (requests.length === 1) return {
        model: "test", stopReason: "tool_use", content: [{ type: "tool_use", name, input, id: "check" }],
      };
      return { model: "test", stopReason: "end_turn", content: [{ type: "text", text: "已检查。" }] };
    },
  });
  t.after(() => { assistant.close(); store.close(); });
  assistant.say("检查本机状态", { id: "viewer", name: "我" });
  await (assistant as unknown as { chain: Promise<void> }).chain;
  const content = requests[1]?.messages.at(-1)?.content;
  assert.ok(Array.isArray(content));
  const result = content.find(block => block.type === "tool_result");
  assert.ok(result && result.type === "tool_result");
  return { out: result.content, calls, schema: JSON.stringify(requests[0]?.tools.find(tool => tool.name === "computer_act")) };
}

test("the assistant lists only real desktop tools plus the supported URL shortcut", async t => {
  const { schema, calls } = await exercise(t, "computer_act", { tool: "list_apps" }, { ok: true });
  for (const name of ["list_apps", "get_app_state", "activate_app", "click", "drag", "type_text", "paste", "press_key",
    "scroll", "set_value", "select_text", "perform_secondary_action", "run_actions", "agent_desktop", "open_url"]) {
    assert.ok(schema.includes(name), name);
  }
  assert.doesNotMatch(schema, /launch_app|list_windows|ui_tree|get_windows|hotkey/);
  assert.deepEqual(calls, [{ method: "cu.act", params: { actor: "agent", agentKey: "__assistant__", tool: "list_apps" } }]);
});

test("a single status enumeration discloses only this assistant's stop, with a legacy fallback", async t => {
  const check = (session: object) => exercise(t, "computer_devices", {}, { devices: [host], sessions: [session] });
  const own = await check(stopped);
  assert.deepEqual(own.calls.map(c => c.method), ["cu.status"]);
  assert.match(own.out, /急停.*新会话/);
  const other = await check({ ...stopped, agentKey: "local/hc:other" });
  assert.doesNotMatch(other.out, /急停/);
  const legacy = await exercise(t, "computer_devices", {}, { desktopReady: false });
  assert.deepEqual(legacy.calls.map(c => c.method), ["cu.status", "cu.devices"]);
  assert.match(legacy.out, /desktopReady=no.*\n.*安装/);
});

test("stop is final, handoff is reversible, and permission failures point to the human setup flow", async t => {
  const check = async (reply: Record<string, unknown>, pattern: RegExp) => {
    const { out, calls } = await exercise(t, "computer_act", { tool: "list_apps" }, reply);
    assert.deepEqual(calls.map(c => c.method), ["cu.act"]);
    assert.match(out, pattern);
    assert.doesNotMatch(out, /session-test|launch_app|\bnot found\b/);
  };
  await check(stopped, /急停.*明确授权.*新会话/);
  await check({ errorCode: "USER_STOPPED" }, /急停.*新会话/);
  await check({ ownership: "user", errorCode: "USER_TAKEN_OVER" }, /交还 AI.*get_app_state/);
  await check({ errorCode: "SCREEN_LOCKED" }, /解锁/);
  await check({ errorCode: "PERMISSION_DENIED" }, /设置.*插件中心.*OpenCU.*一键/);
  await check({ errorCode: "MCP_ERROR", errorMessage: "Tool launch_app not found" }, /list_apps.*get_app_state/);
});

test("reading isolated desktop status is safe while starting it still requires confirmation", async t => {
  const run = (action: string) => exercise(t, "computer_act", { tool: "agent_desktop", args: { action } }, { ok: true }, true);
  const status = await run("status");
  assert.equal(status.calls.length, 1);
  for (const action of ["start", "stop"]) {
    const change = await run(action);
    assert.equal(change.calls.length, 0);
    assert.match(change.out, /先确认/);
  }
});
