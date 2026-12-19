import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { Agent, Device, RpcMethod, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { Assistant, formatUserFacingAssistantError } from "../src/assistant/assistant.ts";
import { ConfigStore, Sealer } from "../src/assistant/configstore.ts";
import type { Llm } from "../src/assistant/llm.ts";
import { SideAssistant } from "../src/assistant/sideAssistant.ts";
import { Store } from "../src/store.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

const hostDevice: Device = {
  id: "host-mac",
  name: "Work MacBook",
  kind: "host",
  online: true,
  createdAt: 1,
  lastSeenAt: 1,
};

function makeDoneAgent(key: string): Agent {
  return {
    key,
    deviceId: hostDevice.id,
    localId: "term-1",
    source: "hc",
    harness: "codex",
    title: "repo-fix",
    where: "/workspace/demo",
    status: "done",
    isShell: false,
    updatedAt: 1_766_000_000_000,
    sessionKey: "sess-demo-1",
  };
}

describe("ACP full parity with custom model mode, sub-assistant routing, cross-harness model clear & actionable errors", () => {
  test("pure ACP mode (zero custom HTTP llm/subLlm) executes text, call, woken, reminder, calendar_task, SideAssistant, and reflectConversationTurn on isolated ACP sessions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-full-parity-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    const memoryMesh = store.memoryMesh(sealer);
    let clock = 1_766_000_000_000;
    const acpCalls: Array<RpcParams<"acp.prompt">> = [];
    const agent = makeDoneAgent("host-mac:term-1");
    let asst: Assistant | undefined;
    let side: SideAssistant | undefined;

    try {
      asst = new Assistant({
        store,
        workspace,
        memoryMesh,
        now: () => clock,
        executionMode: "acp",
        acp: {
          deviceId: hostDevice.id,
          harness: "omp",
          model: "gemini-4-hydrogen",
          effort: "high",
          fallbackToModel: false,
          permissionMode: "auto",
        },
        // Intentionally NO `llm` and NO `subLlm` configured!
        host: {
          devices: () => [hostDevice],
          agents: () => [agent],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(_deviceId: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
            if (method === "session.events") {
              return {
                events: [
                  { id: "ev-1", role: "user", text: "Fix build failure", ts: clock - 5_000 },
                  { id: "ev-2", role: "assistant", text: "All tests pass now.", ts: clock - 1_000 },
                ],
              } as unknown as RpcResult<M>;
            }
            if (method === "acp.prompt") {
              const p = params as RpcParams<"acp.prompt">;
              acpCalls.push(p);
              if (p.sessionKey === "assistant:sub") {
                if (p.system?.includes("Sleep-Time Reflector")) {
                  return {
                    ok: true,
                    text: JSON.stringify({
                      ops: [
                        {
                          op: "ADD",
                          fact: "以后默认先跑完类型检查再提交",
                          category: "规则",
                          temporalKind: "stable_preference",
                          topicKey: "typecheck-before-commit",
                          reason: "用户明确要求",
                        },
                      ],
                    }),
                    usedHarness: "omp",
                    usedModel: "gemini-4-hydrogen",
                    steps: [],
                  } as RpcResult<M>;
                }
                return {
                  ok: true,
                  text: JSON.stringify({
                    memories: [
                      {
                        action: "upsert",
                        topicKey: "report-style",
                        fact: "汇报尽量用精简卡片和结论先行",
                        evidence: "记住以后汇报尽量用精简卡片和结论先行",
                        eventIndex: 0,
                      },
                    ],
                    calendarActions: [],
                    wakeMain: null,
                  }),
                  usedHarness: "omp",
                  usedModel: "gemini-4-hydrogen",
                  steps: [],
                } as RpcResult<M>;
              }
              if (p.sessionKey === "assistant:woken" || p.sessionKey === "assistant:reminder") {
                return {
                  ok: true,
                  text: "成了：repo-fix 已经跑通全部测试了。",
                  usedHarness: "omp",
                  usedModel: "gemini-4-hydrogen",
                  steps: [],
                } as RpcResult<M>;
              }
              return {
                ok: true,
                text: `已通过 ${p.sessionKey} 处理完成。`,
                usedHarness: "omp",
                usedModel: "gemini-4-hydrogen",
                steps: [],
              } as RpcResult<M>;
            }
            throw new Error(`unexpected rpc ${method}`);
          },
        },
      });

      // 1. Foreground text chat -> assistant:main
      asst.say("帮我看看今天的日历", { id: "v1", name: "MacBook" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      const lastChat = asst.state().items.filter((i) => i.role === "assistant").at(-1);
      assert.equal(lastChat?.error, undefined);
      assert.match(lastChat?.text ?? "", /assistant:main/);

      // 2. Voice delegate -> assistant:main
      const voiceRes = await asst.delegate("查一下今天安排", [], new AbortController().signal);
      assert.match(voiceRes.say, /assistant:main/);

      // 3. Proactive woken look() -> assistant:woken (isolated from assistant:main!)
      const woken = await (
        asst as unknown as {
          look: (material: string, tools: boolean, timeoutMs: number, sessionKey?: string) => Promise<{ verdict: string; say: string } | null>;
        }
      ).look("repo-fix finished", false, 5_000);
      assert.equal(woken?.verdict, "ok");
      assert.match(woken?.say ?? "", /repo-fix/);

      // 4. Watching reminder look() -> assistant:reminder (isolated!)
      const reminded = await (
        asst as unknown as {
          look: (material: string, tools: boolean, timeoutMs: number, sessionKey?: string) => Promise<{ verdict: string; say: string } | null>;
        }
      ).look("reminder triggered for repo-fix", false, 5_000, "assistant:reminder");
      assert.equal(reminded?.verdict, "ok");

      // 5. Scheduled calendar_task -> assistant:cal:<id>
      const taskId = "cal-task-parity-1";
      workspace.upsertTask({
        id: taskId,
        title: "检查线上日志",
        dateKey: "2025-12-17",
        scheduledTime: "10:00",
        triggerAt: clock - 1_000,
        triggerAssistant: true,
        priority: "p1",
        status: "todo",
        source: "manual",
        createdAt: clock - 10_000,
        updatedAt: clock - 10_000,
      });
      await (asst as unknown as { tickCalendarTasks: () => Promise<void> }).tickCalendarTasks();

      // 6. SideAssistant ("从助理") dynamically via getSubAssistantRuntime() -> assistant:sub with exact active harness+model+effort
      side = new SideAssistant({
        resolveLlm: () => ({ llm: asst!.getSubAssistantRuntime().llm }),
        memoryMesh,
        workspace,
        debounceMs: 0,
        now: () => clock,
      });
      const audit = await side.enqueue({
        sourceKind: "user_chat",
        speaker: "owner",
        text: "记住以后汇报尽量用精简卡片和结论先行",
        reply: "记住了",
        dedupKey: "sub-acp-1",
      });
      assert.equal(audit.skippedReason, undefined, `SideAssistant must run in pure ACP mode, got ${JSON.stringify(audit)}`);
      assert.equal(audit.memoryOps.length, 1);

      // 7. Sleep-Time Reflector (reflectConversationTurn) -> assistant:sub
      const reflection = await asst.reflectConversationTurn(
        "记住我以后默认先跑完类型检查再提交，这是硬规则",
        "明白，记下了。",
      );
      assert.equal(reflection.applied, 1, "reflectConversationTurn must succeed in pure ACP mode without custom HTTP llm");

      // Verify exact session isolation & exact main model/effort inheritance across all calls
      const seenSessions = new Set(acpCalls.map((c) => c.sessionKey));
      assert.ok(seenSessions.has("assistant:main"), "foreground text/call must use assistant:main");
      assert.ok(seenSessions.has("assistant:woken"), "proactive woken must use assistant:woken");
      assert.ok(seenSessions.has("assistant:reminder"), "watching reminder must use assistant:reminder");
      assert.ok(seenSessions.has(`assistant:cal:${taskId}`), "calendar_task must use assistant:cal:<id>");
      assert.ok(seenSessions.has("assistant:sub"), "SideAssistant & reflector must use assistant:sub");

      const subCalls = acpCalls.filter((c) => c.sessionKey === "assistant:sub");
      assert.ok(subCalls.length >= 2);
      for (const sc of subCalls) {
        assert.equal(sc.harness, "omp", "从助理 must inherit exact active main harness");
        assert.equal(sc.model, "gemini-4-hydrogen", "从助理 must inherit exact active main model");
        assert.equal(sc.effort, "high", "从助理 must inherit exact active main effort");
      }
    } finally {
      await side?.close();
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SideAssistant dynamically picks up runtime switch into ACP mode (zero restart) and honors dedicated subLlm first when configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-sub-dynamic-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const workspace = store.workspace(sealer);
    const memoryMesh = store.memoryMesh(sealer);
    let acpSubCalls = 0;
    let dedicatedSubCalls = 0;
    let asst: Assistant | undefined;
    let side: SideAssistant | undefined;

    try {
      // Boot with NO custom model and NOT in ACP mode yet
      asst = new Assistant({
        store,
        workspace,
        memoryMesh,
        executionMode: "model",
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(_d: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> => {
            if (method === "acp.prompt") {
              const p = params as RpcParams<"acp.prompt">;
              if (p.sessionKey === "assistant:sub") acpSubCalls += 1;
              return {
                ok: true,
                text: JSON.stringify({ memories: [], calendarActions: [], wakeMain: null }),
                usedHarness: p.harness,
                usedModel: p.model,
              } as RpcResult<M>;
            }
            throw new Error(`unexpected rpc ${method}`);
          },
        },
      });

      // Wire SideAssistant once at boot using dynamic resolveLlm (matches server.ts)
      side = new SideAssistant({
        resolveLlm: () => ({ llm: asst!.getSubAssistantRuntime().llm }),
        memoryMesh,
        workspace,
        debounceMs: 0,
      });

      assert.equal(asst.getSubAssistantRuntime().llm, undefined);

      // Now switch to ACP mode dynamically at runtime (NO restart of SideAssistant!)
      asst.useModels({
        name: "小羊",
        voice: false,
        executionMode: "acp",
        acp: { harness: "claude", model: "claude-sonnet-4-6", fallbackToModel: false, permissionMode: "auto" },
      });

      const a1 = await side.enqueue({
        sourceKind: "user_chat",
        speaker: "owner",
        text: "记住以后代码注释都写清楚原因",
        dedupKey: "dyn-1",
      });
      assert.equal(a1.skippedReason, undefined);
      assert.equal(acpSubCalls, 1, "switching into ACP mode must immediately enable SideAssistant on assistant:sub");

      // Now configure a dedicated subLlm — it MUST take precedence over ACP
      const dedicatedLlm: Llm = async () => {
        dedicatedSubCalls += 1;
        return {
          model: "dedicated-fast-sub",
          stopReason: "end_turn",
          content: [{ type: "text", text: JSON.stringify({ memories: [], calendarActions: [], wakeMain: null }) }],
        };
      };
      asst.useModels({
        name: "小羊",
        voice: false,
        subLlm: dedicatedLlm,
        executionMode: "acp",
        acp: { harness: "claude", model: "claude-sonnet-4-6", fallbackToModel: false, permissionMode: "auto" },
      });

      const a2 = await side.enqueue({
        sourceKind: "user_chat",
        speaker: "owner",
        text: "记住每周五下午复盘进度",
        dedupKey: "dyn-2",
      });
      assert.equal(a2.skippedReason, undefined);
      assert.equal(dedicatedSubCalls, 1, "dedicated subLlm must take priority when explicitly configured");
      assert.equal(acpSubCalls, 1, "ACP assistant:sub must not be called when dedicated subLlm succeeded");
    } finally {
      await side?.close();
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("ConfigStore clears stale model/effort whenever switching between ANY two ACP harnesses (prevents cross-harness model carry-over)", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-cfg-cross-harness-"));
    const store = new Store(join(dir, "relay.db"));
    const sealer = new Sealer(null);
    const cfgStore = new ConfigStore(store, sealer, { targets: [] });

    try {
      const applyAndView = (patch: Parameters<ConfigStore["apply"]>[0], actor = "test") => {
        cfgStore.apply(patch, actor);
        return cfgStore.effective().view;
      };

      // Exact live incident repro: opencode:openrouter/google/gemma-4-26b-a4b-it:free -> claude (model omitted)
      const v1 = applyAndView({
        rev: cfgStore.effective().view.rev,
        executionMode: "acp",
        acp: {
          harness: "opencode",
          model: "openrouter/google/gemma-4-26b-a4b-it:free",
          effort: "high",
          permissionMode: "auto",
        },
      });
      assert.equal(v1.acp?.harness, "opencode");
      assert.equal(v1.acp?.model, "openrouter/google/gemma-4-26b-a4b-it:free");

      // Switch to claude with omitted model -> MUST clear model & effort!
      const v2 = applyAndView({
        rev: v1.rev,
        executionMode: "acp",
        acp: { harness: "claude" },
      });
      assert.equal(v2.acp?.harness, "claude");
      assert.equal(v2.acp?.model, undefined, "switching harness with omitted model must NOT inherit previous harness model");
      assert.equal(v2.acp?.effort, undefined, "switching harness with omitted effort must NOT inherit previous harness effort");

      // Set explicit model on claude, then update effort on SAME harness -> MUST preserve model!
      const v3 = applyAndView({
        rev: v2.rev,
        acp: { harness: "claude", model: "claude-sonnet-4-6" },
      });
      const v4 = applyAndView({
        rev: v3.rev,
        acp: { harness: "claude", effort: "medium" },
      });
      assert.equal(v4.acp?.model, "claude-sonnet-4-6");
      assert.equal(v4.acp?.effort, "medium");

      // Explicit empty string model: "" on same harness -> MUST clear model to undefined!
      const v5 = applyAndView({
        rev: v4.rev,
        acp: { harness: "claude", model: "" },
      });
      assert.equal(v5.acp?.model, undefined);

      // PBT across arbitrary harness pairs
      const harnesses = ["omp", "claude", "codex", "opencode", "gemini", "antigravity", "pi", "kimi"];
      const models = ["openrouter/google/gemma-4-26b-a4b-it:free", "gpt-5.4", "claude-sonnet-4-6", "gemini-4-hydrogen"];
      const pairGen = makeGen((rng) => {
        const a = rng.pick(harnesses);
        let b = rng.pick(harnesses);
        if (b === a) b = harnesses[(harnesses.indexOf(a) + 1) % harnesses.length]!;
        return {
          value: { from: a, to: b, modelA: rng.pick(models), passEmpty: rng.bool() },
          children: () => [],
        };
      });
      assertProperty(
        pairGen,
        ({ from, to, modelA, passEmpty }) => {
          const cur = cfgStore.effective().view;
          const stepA = applyAndView(
            { rev: cur.rev, executionMode: "acp", acp: { harness: from, model: modelA, effort: "high" } },
            "pbt",
          );
          assert.equal(stepA.acp?.model, modelA);
          const stepB = applyAndView(
            {
              rev: stepA.rev,
              executionMode: "acp",
              acp: passEmpty ? { harness: to, model: "" } : { harness: to },
            },
            "pbt",
          );
          assert.equal(stepB.acp?.harness, to);
          assert.equal(stepB.acp?.model, undefined, `carry-over leaked ${modelA} from ${from} to ${to}`);
        },
        { name: "acp-cross-harness-model-reset-pbt", runs: 100 },
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("actionable ACP errors surface truthful safe Chinese diagnostics instead of generic model-failed copy", async () => {
    // 1. Direct formatter unit checks (and secret/URL leak guard)
    const permMsg = formatUserFacingAssistantError(
      new Error("本地智能体 omp 需要确认权限（rm -rf /），已暂停本轮执行（permission_required）"),
      { executionMode: "acp", harness: "omp" },
    );
    assert.match(permMsg, /权限/);
    assert.notEqual(permMsg, "你的消息收到了，但这次模型没能给出答复。");

    const authMsg = formatUserFacingAssistantError(
      new Error("本地智能体 codex 尚未登录，请先在终端完成登录后重试（auth_required）"),
      { executionMode: "acp", harness: "codex" },
    );
    assert.match(authMsg, /登录/);

    const offlineMsg = formatUserFacingAssistantError(
      new Error("当前没有在线的电脑可运行本地智能体"),
      { executionMode: "acp", harness: "omp" },
    );
    assert.match(offlineMsg, /在线的电脑/);

    const secretSafe = formatUserFacingAssistantError(
      new Error("本地智能体 omp 需要确认权限（curl https://secret.internal/api Bearer sk-1234567890），已暂停本轮执行（permission_required）"),
      { executionMode: "acp", harness: "omp" },
    );
    assert.ok(!secretSafe.includes("sk-1234567890"), "must never leak secret tokens to user bubble");
    assert.ok(!secretSafe.includes("https://secret.internal"), "must never leak internal URLs to user bubble");

    // 2. End-to-end Assistant.say() + askFromChannel() bubble checks
    const dir = mkdtempSync(join(tmpdir(), "hp-acp-err-bubble-"));
    const store = new Store(join(dir, "relay.db"));
    const workspace = store.workspace(new Sealer(null));
    let nextFailure: RpcResult<"acp.prompt"> = {
      ok: false,
      text: "",
      reason: "permission_required",
      permission: { toolCallId: "t1", kind: "execute", title: "Write /etc/hosts" },
      fallbackToModelMode: false,
      error: "permission_required",
    };
    let asst: Assistant | undefined;

    try {
      asst = new Assistant({
        store,
        workspace,
        executionMode: "acp",
        acp: { deviceId: hostDevice.id, harness: "omp", fallbackToModel: false, permissionMode: "auto" },
        host: {
          devices: () => [hostDevice],
          agents: () => [],
          toViewers: () => {},
          log: () => {},
          call: async <M extends RpcMethod>(_d: string, method: M): Promise<RpcResult<M>> => {
            if (method === "acp.prompt") return nextFailure as RpcResult<M>;
            throw new Error(`unexpected ${method}`);
          },
        },
      });

      asst.say("改一下 hosts", { id: "v1", name: "MacBook" });
      await (asst as unknown as { chain: Promise<unknown> }).chain;
      const permBubble = asst.state().items.filter((i) => i.role === "assistant").at(-1);
      assert.equal(permBubble?.error, true);
      assert.match(permBubble?.text ?? "", /权限/);
      assert.notEqual(permBubble?.text, "你的消息收到了，但这次模型没能给出答复。");

      nextFailure = {
        ok: false,
        text: "",
        reason: "auth_required",
        fallbackToModelMode: false,
        error: "auth_required",
      };
      const chanReply = await asst.askFromChannel({ channel: "飞书", text: "查日历" });
      assert.match(chanReply, /登录/);
      assert.notEqual(chanReply, "你的消息收到了，但这次模型没能给出答复。");
    } finally {
      asst?.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
