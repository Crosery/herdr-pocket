import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  Agent,
  Device,
  HostMetrics,
  HostQuotasResult,
  LogEntry,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
} from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

interface HarnessOpts {
  devices?: Device[];
  agents?: Agent[];
  logs?: LogEntry[];
  now?: number;
  confirm?: "always" | "never";
  onLlm: (req: LlmRequest) => LlmResult;
  onRpc: (device: string, method: RpcMethod, params: unknown) => unknown;
}

function makeHarness(opts: HarnessOpts) {
  const dir = mkdtempSync(join(tmpdir(), "pocket-assistant-quotas-alerts-0329-"));
  const store = new Store(join(dir, "relay.db"));
  const sealer = new Sealer(join(dir, "relay.db.key"));
  const workspace = store.workspace(sealer);
  const now = opts.now ?? Date.parse("2026-12-15T10:00:00+08:00");
  const devices: Device[] = opts.devices ?? [
    { id: "dev-mac", name: "MacBook Pro", kind: "host", online: true, createdAt: now - 86_400_000, lastSeenAt: now, platform: "darwin" },
  ];
  const agents: Agent[] = opts.agents ?? [];
  const broadcasts: ServerFrame[] = [];
  const rpcCalls: Array<{ device: string; method: RpcMethod; params: unknown }> = [];
  const llmReqs: LlmRequest[] = [];

  const host: AssistantHost = {
    agents: () => agents,
    devices: () => devices,
    call: async <M extends RpcMethod>(device: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
      rpcCalls.push({ device, method, params });
      return opts.onRpc(device, method, params) as RpcResult<M>;
    },
    toViewers: (frame) => broadcasts.push(frame),
    log: () => {},
    logs: (q) => {
      const list = opts.logs ?? [];
      return list
        .filter((e) => {
          if (q.since && e.ts < q.since) return false;
          if (q.device && e.device !== q.device) return false;
          if (q.levels && !q.levels.includes(e.level)) return false;
          return true;
        })
        .slice(0, q.limit ?? 40);
    },
  };

  const llm: Llm = async (req) => {
    llmReqs.push(req);
    return opts.onLlm(req);
  };

  const assistant = new Assistant({
    store,
    workspace,
    host,
    llm,
    confirm: opts.confirm ?? "never",
    promptEpoch: 0,
    reminderTickMs: 600_000,
    now: () => now,
  });

  return {
    assistant,
    store,
    workspace,
    now,
    rpcCalls,
    llmReqs,
    broadcasts,
    cleanup: () => {
      assistant.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function runChatTurn(a: Assistant, text: string): Promise<{ text: string; steps: string[] }> {
  a.say(text, { id: "v1", name: "iPhone" });
  await new Promise((r) => setTimeout(r, 20));
  while (a.state().busy) await new Promise((r) => setTimeout(r, 10));
  const last = a.state().items.filter((i) => i.role === "assistant").pop();
  return { text: last?.text ?? "", steps: last?.steps ?? [] };
}

test("quotas tool queries host.quotas across multi-host, deduplicates shared accounts, flags low/exhausted/expired quotas, and tolerates partial host failure", async () => {
  const now = Date.parse("2026-12-15T10:00:00+08:00");
  let round = 0;
  let capturedToolOut = "";

  const h = makeHarness({
    now,
    devices: [
      { id: "dev-mac", name: "MacBook Pro", kind: "host", online: true, createdAt: now, lastSeenAt: now, platform: "darwin" },
      { id: "dev-studio", name: "Mac Studio", kind: "host", online: true, createdAt: now, lastSeenAt: now, platform: "darwin" },
      { id: "dev-old", name: "Old Mini", kind: "host", online: true, createdAt: now, lastSeenAt: now, platform: "darwin" },
    ],
    onLlm: (req) => {
      round += 1;
      if (round === 1) {
        const names = req.tools.map((t) => t.name);
        assert.ok(names.includes("quotas"), "quotas tool must be exposed by default");
        assert.ok(names.includes("alerts"), "alerts tool must be exposed by default");
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [
            { type: "tool_use", id: "q1", name: "quotas", input: { force_refresh: true } },
            { type: "tool_use", id: "u1", name: "usage", input: { since: "1d" } },
          ],
        };
      }
      capturedToolOut = JSON.stringify(req.messages);
      return {
        stopReason: "end_turn",
        model: "test-model",
        content: [{ type: "text", text: "已经查到实时订阅额度和今日花费啦。" }],
      };
    },
    onRpc: (device, method, params) => {
      if (method === "host.quotas") {
        assert.deepEqual(params, { forceRefresh: true });
        if (device === "dev-old") throw new Error("unknown method: host.quotas");
        if (device === "dev-mac") {
          const res: HostQuotasResult = {
            updatedAt: now - 10_000,
            sources: ["claude", "codex", "agy"],
            accounts: [
              { id: "acc-c", provider: "Claude", source: "claude", account: "alex@example.com", plan: "Max", status: "ok", quotaCount: 2, hostName: "MacBook Pro" },
              { id: "acc-x", provider: "Codex", source: "codex", account: "alex@example.com", plan: "Plus", status: "ok", quotaCount: 1, hostName: "MacBook Pro" },
              { id: "acc-g", provider: "Gemini", source: "gemini", account: "old@example.com", status: "expired", statusNote: "OAuth token expired", quotaCount: 0, hostName: "MacBook Pro" },
            ],
            quotas: [
              { provider: "Claude", source: "claude", account: "alex@example.com", label: "5h 窗口", usedPct: 35, resetAt: now + 2 * 3_600_000, windowMinutes: 300, hostName: "MacBook Pro" },
              { provider: "Claude", source: "claude", account: "alex@example.com", label: "周窗口", usedPct: 86, resetAt: now + 3 * 86_400_000, windowMinutes: 10080, hostName: "MacBook Pro" },
              { provider: "Codex", source: "codex", account: "alex@example.com", label: "5h", usedPct: 100, resetAt: now + 3_600_000, windowMinutes: 300, hostName: "MacBook Pro" },
            ],
          };
          return res;
        }
        // dev-studio reports the SAME Claude account (with stale older reading) — must deduplicate cleanly!
        const studioRes: HostQuotasResult = {
          updatedAt: now - 120_000,
          sources: ["claude"],
          accounts: [
            { id: "acc-c", provider: "Claude", source: "claude", account: "alex@example.com", plan: "Max", status: "ok", stale: true, quotaCount: 1, hostName: "Mac Studio" },
          ],
          quotas: [
            { provider: "Claude", source: "claude", account: "alex@example.com", label: "5h 窗口", usedPct: 50, stale: true, resetAt: now + 2 * 3_600_000, windowMinutes: 300, hostName: "Mac Studio" },
          ],
        };
        return studioRes;
      }
      if (method === "sessions.usage") {
        return {
          total: { key: "total", label: "total", sessions: 4, steps: 20, prompts: 9, input: 10_000, output: 4_000, cacheRead: 0, cacheWrite: 0, costUsd: 3.45, unpricedSteps: 0 },
          rows: [],
        };
      }
      return {};
    },
  });

  try {
    const turn = await runChatTurn(h.assistant, "目前我的用量和额度怎么样？");
    assert.ok(turn.steps.includes("查了订阅额度"), `expected distinct step label '查了订阅额度', got ${JSON.stringify(turn.steps)}`);
    assert.ok(turn.steps.includes("看了花费"), `expected parallel usage step '看了花费', got ${JSON.stringify(turn.steps)}`);
    assert.equal(h.rpcCalls.filter((c) => c.method === "host.quotas").length, 3);

    // Fresh non-stale reading (remaining 65% / used 35%) wins over stale 50% on Mac Studio and merges both hosts.
    assert.match(capturedToolOut, /Claude \(Max\) · alex@example\.com \[MacBook Pro、Mac Studio\]/);
    assert.match(capturedToolOut, /5h 窗口：剩余 65%（已用 35%）/);
    assert.doesNotMatch(capturedToolOut, /5h 窗口：剩余 50%/, "stale duplicate bar must not overwrite fresh reading");
    // Weekly <= 20% remaining -> 偏低告警; Codex 0% remaining -> 已耗尽/紧急告警; Gemini expired -> 认证过期告警.
    assert.match(capturedToolOut, /周窗口（MacBook Pro）：剩余 14%（已用 86%）.*\[偏低告警\]/);
    assert.match(capturedToolOut, /5h：剩余 0%（已用 100%）.*\[已耗尽\/紧急告警\]/);
    assert.match(capturedToolOut, /Gemini · old@example\.com.*\[认证过期告警：OAuth token expired\]/);
    // Partial host failure reported cleanly without failing the whole call.
    assert.match(capturedToolOut, /未查成：Old Mini/);
    // usage output points caller to quotas + alerts.
    assert.match(capturedToolOut, /请调用 quotas 工具/);
  } finally {
    h.cleanup();
  }
});

test("alerts tool unifies blocked/errored agents, low quotas, reminders, pending actions, calendar triggers, recent notices, offline hosts, warn/error logs, and optional host.metrics", async () => {
  const now = Date.parse("2026-12-15T10:00:00+08:00");
  let round = 0;
  let capturedAlertOut = "";
  let capturedSystemPrompt = "";

  const h = makeHarness({
    now,
    confirm: "always",
    devices: [
      { id: "dev-mac", name: "MacBook Pro", kind: "host", online: true, createdAt: now - 86_400_000, lastSeenAt: now, platform: "darwin" },
      { id: "dev-home", name: "Home Mac", kind: "host", online: false, createdAt: now - 86_400_000, lastSeenAt: now - 25 * 60_000, platform: "darwin" },
    ],
    agents: [
      {
        key: "dev-mac/hc:a1",
        deviceId: "dev-mac",
        source: "hc",
        localId: "a1",
        harness: "claude-code",
        isShell: false,
        title: "支付迁移",
        where: "核心服务 / 主窗",
        status: "blocked",
        statusKind: "permission",
        statusSince: now - 6 * 60_000,
        statusNote: "等待批准 rm -rf dist",
        updatedAt: now,
      },
      {
        key: "dev-mac/hc:a2",
        deviceId: "dev-mac",
        source: "hc",
        localId: "a2",
        harness: "codex",
        isShell: false,
        title: "接口回归",
        where: "测试空间 / 窗2",
        status: "blocked",
        errored: true,
        statusSince: now - 3 * 60_000,
        statusNote: "429 quota exceeded",
        updatedAt: now,
      },
    ],
    logs: [
      { id: 1, ts: now - 5 * 60_000, level: "error", source: "relay", device: "dev-mac", deviceName: "MacBook Pro", kind: "rpc", msg: "host timeout on session.events" },
      { id: 2, ts: now - 2 * 60_000, level: "warn", source: "host", device: "dev-mac", deviceName: "MacBook Pro", kind: "link", msg: "reconnect backoff 5s" },
    ],
    onLlm: (req) => {
      round += 1;
      capturedSystemPrompt = String(req.system);
      if (round === 1) {
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [
            { type: "tool_use", id: "r1", name: "set_reminder", input: { text: "检查首店构建", in_minutes: 30 } },
          ],
        };
      }
      if (round === 2) {
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [
            { type: "tool_use", id: "a1", name: "alerts", input: { include_quotas: true, include_metrics: true } },
          ],
        };
      }
      capturedAlertOut = JSON.stringify(req.messages);
      return {
        stopReason: "end_turn",
        model: "test-model",
        content: [{ type: "text", text: "已为你巡检完所有告警和提醒状态。" }],
      };
    },
    onRpc: (device, method) => {
      if (method === "host.quotas" && device === "dev-mac") {
        const res: HostQuotasResult = {
          updatedAt: now,
          sources: ["claude", "codex"],
          accounts: [
            { id: "acc-c", provider: "Claude", source: "claude", account: "dev@example.com", plan: "Pro", status: "ok", quotaCount: 1 },
            { id: "acc-o", provider: "Codex", source: "codex", account: "dev@example.com", status: "error", statusNote: "429 rate limited", quotaCount: 0 },
          ],
          quotas: [
            { provider: "Claude", source: "claude", account: "dev@example.com", label: "5h", usedPct: 85, resetAt: now + 1_800_000, windowMinutes: 300 },
          ],
        };
        return res;
      }
      if (method === "host.metrics" && device === "dev-mac") {
        const m: HostMetrics = {
          sampledAt: now,
          uptimeSec: 3600,
          cpu: { cores: 10, usagePct: 94 },
          memory: { totalBytes: 32_000_000_000, usedBytes: 30_400_000_000, availableBytes: 1_600_000_000 },
          disks: [{ mount: "/", totalBytes: 500_000_000_000, usedBytes: 465_000_000_000, availableBytes: 35_000_000_000, usagePct: 93 }],
          temperatures: [],
          gpus: [],
          batteryPct: 12,
          thermalState: "serious",
        };
        return m;
      }
      return {};
    },
  });

  try {
    // Seed an imminent auto-wake calendar task and a recent blocked notice.
    h.workspace.upsertTask({
      id: "task-imminent",
      title: "十点半巡检上线",
      dateKey: "2026-12-15",
      scheduledTime: "10:30",
      triggerAt: now + 30 * 60_000,
      triggerAssistant: true,
      priority: "p0",
      status: "todo",
      source: "assistant",
      createdAt: now - 60_000,
      updatedAt: now - 60_000,
    });
    h.store.putNotice("n-recent", now - 4 * 60_000, {
      id: "n-recent",
      ts: now - 4 * 60_000,
      kind: "blocked",
      title: "支付迁移 · 要你定",
      body: "正在等批准删除构建产物",
      verdict: "decide",
      agent: "dev-mac/hc:a1",
    });

    const turn = await runChatTurn(h.assistant, "帮我看看现在有什么告警和提醒？");
    assert.ok(turn.steps.includes("查了告警提醒"), `expected step '查了告警提醒', got ${JSON.stringify(turn.steps)}`);

    // Snapshot mentions offline device and alerts tool guidance.
    assert.match(capturedSystemPrompt, /告警与提醒：.*离线电脑 1 台.*alerts/);

    // Verify all 5 unified sources are present in the alerts tool output.
    assert.match(capturedAlertOut, /待确认 \/ 异常 Agent（2）/);
    assert.match(capturedAlertOut, /支付迁移.*等权限确认.*等待批准 rm -rf dist/);
    assert.match(capturedAlertOut, /接口回归.*报错异常.*429 quota exceeded/);
    assert.match(capturedAlertOut, /订阅额度告警（2）/);
    assert.match(capturedAlertOut, /Claude \(Pro\).*剩余 15%（已用 85%）\[偏低告警\]/);
    assert.match(capturedAlertOut, /Codex.*额度查询异常（429 rate limited）/);
    assert.match(capturedAlertOut, /\[定时提醒\] 检查首店构建/);
    assert.match(capturedAlertOut, /\[日历定时唤醒\] 十点半巡检上线/);
    assert.match(capturedAlertOut, /\[近期告警通知.*支付迁移 · 要你定/);
    assert.match(capturedAlertOut, /\[离线设备\] Home Mac（已离线 25 分钟）/);
    assert.match(capturedAlertOut, /\[ERROR 日志.*host timeout on session\.events/);
    assert.match(capturedAlertOut, /主机资源健康告警（5）/);
    assert.match(capturedAlertOut, /CPU 占用偏高（94%）/);
    assert.match(capturedAlertOut, /内存占用偏高（95%）/);
    assert.match(capturedAlertOut, /磁盘 \/ 占用偏高（93%）/);
    assert.match(capturedAlertOut, /电量偏低（12%）/);
    assert.match(capturedAlertOut, /温度告警（serious）/);
  } finally {
    h.cleanup();
  }
});

test("alerts tool returns clean all-clear when healthy and degrades gracefully when all hosts are offline", async () => {
  const now = Date.parse("2026-12-15T10:00:00+08:00");

  // 1. Completely healthy state -> clean all-clear.
  let healthyOut = "";
  let round1 = 0;
  const h1 = makeHarness({
    now,
    onLlm: (req) => {
      round1 += 1;
      if (round1 === 1) {
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [{ type: "tool_use", id: "a1", name: "alerts", input: {} }],
        };
      }
      healthyOut = JSON.stringify(req.messages);
      return { stopReason: "end_turn", model: "test-model", content: [{ type: "text", text: "目前一切正常，没有告警。" }] };
    },
    onRpc: (_dev, method) => {
      if (method === "host.quotas") {
        return {
          updatedAt: now,
          sources: ["claude"],
          accounts: [{ id: "ok1", provider: "Claude", source: "claude", account: "ok@example.com", status: "ok", quotaCount: 1 }],
          quotas: [{ provider: "Claude", source: "claude", account: "ok@example.com", label: "5h", usedPct: 18, resetAt: now + 3_600_000 }],
        } satisfies HostQuotasResult;
      }
      return {};
    },
  });
  try {
    await runChatTurn(h1.assistant, "现在有告警吗");
    assert.match(healthyOut, /当前无告警（已检查：agent 状态、订阅额度、定时提醒与待确认操作、设备在线状态、近 30 分钟 warn\/error 日志，均正常）。/);
  } finally {
    h1.cleanup();
  }

  // 2. All hosts offline -> must NOT crash with "现在没有电脑在线"; reports offline host cleanly.
  let offlineOut = "";
  let round2 = 0;
  const h2 = makeHarness({
    now,
    devices: [
      { id: "dev-off", name: "Studio Off", kind: "host", online: false, createdAt: now - 86_400_000, lastSeenAt: now - 12 * 60_000, platform: "darwin" },
    ],
    onLlm: (req) => {
      round2 += 1;
      if (round2 === 1) {
        return {
          stopReason: "tool_use",
          model: "test-model",
          content: [{ type: "tool_use", id: "a2", name: "alerts", input: {} }],
        };
      }
      offlineOut = JSON.stringify(req.messages);
      return { stopReason: "end_turn", model: "test-model", content: [{ type: "text", text: "Studio Off 离线 12 分钟了。" }] };
    },
    onRpc: () => {
      throw new Error("should not call RPC on offline host");
    },
  });
  try {
    await runChatTurn(h2.assistant, "检查告警");
    assert.equal(h2.rpcCalls.length, 0);
    assert.match(offlineOut, /\[离线设备\] Studio Off（已离线 12 分钟）/);
    assert.match(offlineOut, /当前无在线电脑，跳过实时订阅额度告警检查/);
  } finally {
    h2.cleanup();
  }
});

test("prompts/base.md explicitly documents quotas and alerts and forbids claiming quotas cannot be queried", () => {
  const basePrompt = readFileSync(new URL("../src/assistant/prompts/base.md", import.meta.url), "utf8");
  assert.match(basePrompt, /`quotas`/);
  assert.match(basePrompt, /`alerts`/);
  assert.match(basePrompt, /绝不要说“剩余额度查不到”/);
  assert.match(basePrompt, /告警和提醒本身就是一等状态与来源/);
  assert.doesNotMatch(basePrompt, /剩余额度.*查不到(?!”)/);
});
