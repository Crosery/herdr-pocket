import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent, Device, RpcMethod, RpcParams, RpcResult, ServerFrame } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { DEFAULT_PLUGINS, executePluginTool } from "../src/assistant/plugins.ts";
import { Store } from "../src/store.ts";

function makeAssistantHarness(
  onLlm: (req: LlmRequest) => LlmResult,
  onRpc: (device: string, method: RpcMethod, params: unknown) => unknown,
) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-assistant-files-0328-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "relay.db.key"));
  const workspace = store.workspace(sealer);
  const broadcasts: ServerFrame[] = [];
  const now = Date.parse("2026-12-14T10:00:00+08:00");
  const devices: Device[] = [
    { id: "dev-mac", name: "MacBook Pro", kind: "host", online: true, createdAt: now, lastSeenAt: now, platform: "darwin" },
  ];
  const agents: Agent[] = [
    {
      key: "dev-mac/hc:a1",
      deviceId: "dev-mac",
      source: "hc",
      localId: "a1",
      harness: "codex",
      isShell: false,
      title: "排期会话",
      status: "idle",
      statusSince: now,
      updatedAt: now,
      cwd: "/tmp/demo-project",
      sessionKey: "codex:s1",
    },
  ];
  const rpcCalls: Array<{ device: string; method: RpcMethod; params: unknown }> = [];
  const host: AssistantHost = {
    agents: () => agents,
    devices: () => devices,
    call: async <M extends RpcMethod>(device: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
      rpcCalls.push({ device, method, params });
      return onRpc(device, method, params) as RpcResult<M>;
    },
    toViewers: (msg) => {
      broadcasts.push(msg);
    },
    log: () => {},
  };
  const llm: Llm = async (req) => onLlm(req);
  const assistant = new Assistant({
    store,
    workspace,
    host,
    llm,
    promptEpoch: 0,
    reminderTickMs: 600_000,
    now: () => now,
  });
  return {
    assistant,
    workspace,
    rpcCalls,
    broadcasts,
    cleanup: () => {
      assistant.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function runChatTurn(a: Assistant, text: string): Promise<string> {
  a.say(text, { id: "v1", name: "Mac" });
  await new Promise((r) => setTimeout(r, 20));
  while (a.state().busy) await new Promise((r) => setTimeout(r, 10));
  return a.state().items.filter((i) => i.role === "assistant").pop()?.text ?? "";
}

test("BUG-ASSISTANT-FILES-AND-BATCH-CALENDAR-01: assistant reads host files directly, paginates conversations, and batch-creates 40 calendar tasks in one tool round", async () => {
  let step = 0;
  const h = makeAssistantHarness(
    (req) => {
      step += 1;
      if (step === 1) {
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [
            { type: "tool_use", id: "c1", name: "read_agent", input: { agent: "排期会话", before: "cursor-10" } },
            { type: "tool_use", id: "c2", name: "list_files", input: { cwd: "/tmp/demo-project" } },
            { type: "tool_use", id: "c3", name: "read_file", input: { path: "/tmp/demo-project/tasks.md", offset: 0, max_bytes: 4096 } },
          ],
        };
      }
      if (step === 2) {
        const resultsText = JSON.stringify(req.messages);
        assert.match(resultsText, /before=cursor-20/, "read_agent must forward nextBefore pagination hint");
        assert.match(resultsText, /tasks\.md/, "list_files must list host files without requiring an agent");
        assert.match(resultsText, /传 offset=4096/, "read_file must expose next offset when truncated");
        const tasks = Array.from({ length: 40 }, (_, i) => ({
          title: `排期任务 #${i + 1}`,
          date_key: "2026-12-15",
          scheduled_time: `${String(9 + Math.floor(i / 6)).padStart(2, "0")}:${String((i % 6) * 10).padStart(2, "0")}`,
          priority: i < 5 ? "p0" : "p1",
          notes: "从 tasks.md 导入",
        }));
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [
            { type: "tool_use", id: "c4", name: "batch_create_calendar_tasks", input: { tasks } },
          ],
        };
      }
      return {
        stopReason: "end_turn",
        model: "test-model",
        content: [{ type: "text", text: "已经把 40 条任务全部记进日历啦。" }],
      };
    },
    (_device, method, params) => {
      if (method === "session.events") {
        const p = params as { before?: string };
        assert.equal(p.before, "cursor-10");
        return {
          events: [{ kind: "assistant_message", text: "详细排期写在 /tmp/demo-project/tasks.md 里。" }],
          more: true,
          nextBefore: "cursor-20",
        };
      }
      if (method === "files.list") {
        return {
          root: "/tmp/demo-project",
          path: "",
          entries: [{ name: "tasks.md", path: "tasks.md", kind: "file", size: 8192 }],
          truncated: false,
        };
      }
      if (method === "files.read") {
        return {
          path: "tasks.md",
          size: 8192,
          mtime: Date.now(),
          binary: false,
          truncated: true,
          offset: 0,
          bytes: 4096,
          text: "# 排期清单\n1. 修复移动端\n2. 修复复制卡顿",
        };
      }
      throw new Error(`unexpected rpc ${method}`);
    },
  );

  try {
    const reply = await runChatTurn(h.assistant, "帮我读会话里提到的 tasks.md，把里面的 40 条任务全部记进日历");
    assert.match(reply, /40 条/);

    const listCall = h.rpcCalls.find((c) => c.method === "files.list");
    assert.ok(listCall, "files.list must be called");
    assert.equal((listCall.params as Record<string, unknown>).cwd, "/tmp/demo-project");
    assert.equal((listCall.params as Record<string, unknown>).agent, undefined);

    const readCall = h.rpcCalls.find((c) => c.method === "files.read");
    assert.ok(readCall, "files.read must be called");
    assert.equal((readCall.params as Record<string, unknown>).path, "/tmp/demo-project/tasks.md");

    const stored = h.workspace.listTasks();
    assert.equal(stored.length, 40);
    const titles = new Set(stored.map((t) => t.task.title));
    assert.ok(titles.has("排期任务 #1"));
    assert.ok(titles.has("排期任务 #40"));
    const wsBroadcasts = h.broadcasts.filter((m) => m.type === "assistant_workspace");
    assert.equal(wsBroadcasts.length, 1, "batch_create_calendar_tasks should broadcast workspace version once");
  } finally {
    h.cleanup();
  }
});

test("BUG-ASSISTANT-FILES-02: inspect_workspace read_file forwards offset and exposes continuation offset", async () => {
  let seenParams: Record<string, unknown> | null = null;
  const res = await executePluginTool(
    "inspect_workspace",
    { action: "read_file", cwd: "/repo", path: "plan.md", offset: 2048, device: "dev-mac" },
    {
      plugins: { ...DEFAULT_PLUGINS, workspace: true },
      webhooks: [],
      resolveDevice: () => "dev-mac",
      deviceName: () => "MacBook Pro",
      requireConfirm: () => null,
      callHost: async <T = unknown>(_id: string, method: string, params: Record<string, unknown>): Promise<T> => {
        assert.equal(method, "files.read");
        seenParams = params;
        return { text: "segment-2", binary: false, truncated: true, bytes: 1024, size: 9000 } as T;
      },
    },
  );
  assert.ok(res, "inspect_workspace read_file should return a result");
  assert.equal((seenParams as Record<string, unknown> | null)?.offset, 2048);
  assert.match(res.out, /offset=3072/);
});

test("t4ks QA repro: UTF-8 mid-char offset=1 -> actual=3 advances nextOffset to 1027 (not 1025) in both Assistant read_file and inspect_workspace", async () => {
  // 1. Plugin inspect_workspace read_file
  const pluginRes = await executePluginTool(
    "inspect_workspace",
    { action: "read_file", cwd: "/repo", path: "zh.md", offset: 1, device: "dev-mac" },
    {
      plugins: { ...DEFAULT_PLUGINS, workspace: true },
      webhooks: [],
      resolveDevice: () => "dev-mac",
      deviceName: () => "MacBook Pro",
      requireConfirm: () => null,
      callHost: async <T = unknown>(): Promise<T> =>
        ({ text: "中文内容片段", binary: false, truncated: true, offset: 3, bytes: 1024, size: 3000 }) as T,
    },
  );
  assert.ok(pluginRes);
  assert.match(pluginRes.out, /offset=1027/, "must advance from actual UTF-8 start offset 3 + 1024 = 1027");
  assert.doesNotMatch(pluginRes.out, /offset=1025/);

  // 2. Core Assistant read_file
  let turnStep = 0;
  let observedToolResult = "";
  const h = makeAssistantHarness(
    (req) => {
      turnStep += 1;
      if (turnStep === 1) {
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [{ type: "tool_use", id: "r1", name: "read_file", input: { path: "/repo/zh.md", offset: 1, max_bytes: 1024 } }],
        };
      }
      observedToolResult = JSON.stringify(req.messages);
      return { stopReason: "end_turn", model: "test-model", content: [{ type: "text", text: "已读取" }] };
    },
    (_device, method) => {
      assert.equal(method, "files.read");
      return { path: "/repo/zh.md", size: 3000, mtime: 1, binary: false, truncated: true, offset: 3, bytes: 1024, text: "中文内容片段" };
    },
  );
  try {
    await runChatTurn(h.assistant, "读取 zh.md offset 1");
    assert.match(observedToolResult, /已读 3\.\.1027/);
    assert.match(observedToolResult, /offset=1027/);
    assert.doesNotMatch(observedToolResult, /offset=1025/);
  } finally {
    h.cleanup();
  }
});

test("t4ks QA repro: Assistant batch_create_calendar_tasks at 23:59:59.990 pins ONE todayKey across all 60 tasks (zero midnight split)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pocket-assistant-midnight-0328-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "relay.db.key"));
  const workspace = store.workspace(sealer);
  // 10ms before local midnight in the active runtime timezone (guaranteed to cross midnight if `now + i` is used for `dateKey`!).
  const localMidnight = new Date(2026, 11, 15, 0, 0, 0, 0).getTime();
  const nowBeforeMidnight = localMidnight - 10;
  let step = 0;
  const assistant = new Assistant({
    store,
    workspace,
    host: {
      agents: () => [],
      devices: () => [],
      call: async () => {
        throw new Error("unexpected rpc");
      },
      toViewers: () => {},
      log: () => {},
    },
    llm: async () => {
      step += 1;
      if (step === 1) {
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [
            {
              type: "tool_use",
              id: "b60",
              name: "batch_create_calendar_tasks",
              input: {
                tasks: Array.from({ length: 60 }, (_, i) => ({
                  title: `跨零点任务 #${i + 1}`,
                  date_key: "today",
                  priority: "p1",
                })),
              },
            },
          ],
        };
      }
      return { stopReason: "end_turn", model: "test-model", content: [{ type: "text", text: "已创建 60 条" }] };
    },
    promptEpoch: 0,
    reminderTickMs: 600_000,
    now: () => nowBeforeMidnight,
  });
  try {
    await runChatTurn(assistant, "批量建 60 条今天的任务");
    const all = workspace.listTasks();
    assert.equal(all.length, 60);
    const distinctDates = new Set(all.map((e) => e.task.dateKey));
    assert.equal(distinctDates.size, 1, `expected all 60 tasks on one calendar day, got ${[...distinctDates].join(", ")}`);
  } finally {
    assistant.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
