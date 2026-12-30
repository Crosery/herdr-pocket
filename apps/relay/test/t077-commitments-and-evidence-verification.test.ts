import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import type { AssistantItem, Device, Notice, Reminder, ServerFrame, WorkspaceTask } from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { resolveCalendarWriteReplyGuard } from "../src/assistant/calendarTaskValidation.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import type { ContentBlock, Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { evaluateHumanLikeness } from "../src/assistant/humanLikeness.ts";
import { isPluginToolOutputFailure } from "../src/assistant/pluginExecControl.ts";
import type { PromiseRecord } from "../src/assistant/proactivePromiseLedger.ts";
import { StructuredTurnOutcomeVerifier } from "../src/assistant/structuredTurnOutcomeVerifier.ts";
import { describeRelayBatchBusyLabel, describeRelayToolRunningTitle } from "../src/assistant/toolRegistry.ts";
import { setTimeZone, timeZone } from "../src/assistant/timezone.ts";
import { Store } from "../src/store.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

const FORBIDDEN_INTERNAL_JARGON_RE =
  /(?:核查工具|真实回执|执行回执|未落盘|还没有落盘|可自动触发且时间一致|口头停止跟进|委托记录|调用工具|list_calendar_tasks|set_reminder|cancel_reminder|read_logs|image_generate)/;

type ScriptStep = (req: LlmRequest, callIndex: number) => Promise<LlmResult> | LlmResult;

function textResult(text: string): LlmResult {
  return { model: "mock-llm", stopReason: "end_turn", content: [{ type: "text", text }] };
}

function toolResult(id: string, name: string, input: Record<string, unknown> = {}): LlmResult {
  return { model: "mock-llm", stopReason: "tool_use", content: [{ type: "tool_use", id, name, input }] };
}

function makeScriptedLlm(steps: ScriptStep[]): { llm: Llm; requests: LlmRequest[] } {
  const requests: LlmRequest[] = [];
  let idx = 0;
  const llm: Llm = async (req: LlmRequest): Promise<LlmResult> => {
    requests.push(req);
    const step = steps[idx] ?? steps[steps.length - 1]!;
    const cur = idx;
    idx += 1;
    return await step(req, cur);
  };
  return { llm, requests };
}

function assertHumanFactualCopy(reply: string, context: string): void {
  assert.ok(reply.trim().length > 0, `${context}: reply must not be empty`);
  assert.doesNotMatch(reply, FORBIDDEN_INTERNAL_JARGON_RE, `${context}: leaked internal jargon in "${reply}"`);
  const report = evaluateHumanLikeness(reply, { casualShortReply: true });
  assert.equal(report.passed, true, `${context}: failed human-likeness rubric (${JSON.stringify(report)})`);
}

function makeEnv(opts: {
  dir?: string;
  nowRef: { value: number };
  llm: Llm;
  devices?: Device[];
  logs?: AssistantHost["logs"];
  hostCall?: AssistantHost["call"];
  outboundAdapters?: Record<string, { send: (payload: { text: string; urgency?: string }) => Promise<{ ok: boolean; externalMessageId?: string }> }>;
  seedReminders?: Reminder[];
}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), "hp-t077-commit-"));
  if (!opts.dir) tempDirs.push(dir);
  const store = new Store(join(dir, "relay.db"));
  for (const r of opts.seedReminders ?? []) store.putReminder(r.id, r);
  const sealer = new Sealer(join(dir, "relay.db.key"));
  const workspace = store.workspace(sealer);
  const notices: Notice[] = [];
  const frames: ServerFrame[] = [];
  const devices: Device[] = opts.devices ?? [
    { id: "dev-mac", name: "Work Mac", kind: "host", online: true, createdAt: opts.nowRef.value, lastSeenAt: opts.nowRef.value },
  ];
  const host: AssistantHost = {
    devices: () => devices,
    agents: () => [],
    ...(opts.logs ? { logs: opts.logs } : {}),
    call: opts.hostCall ?? (async () => ({ ok: true }) as never),
    toViewers: (frame) => frames.push(frame),
    log: () => {},
  };
  const asst = new Assistant({
    store,
    host,
    workspace,
    llm: opts.llm,
    sealer,
    now: () => opts.nowRef.value,
    reminderTickMs: 60_000,
    scheduledRetry: { maxRetries: 0, backoffMs: [10] },
    outboundAdapters: opts.outboundAdapters as never,
  });
  asst.onNotice((n) => notices.push(n));
  cleanups.push(() => {
    try { asst.close(); } catch { /* ignore */ }
    try { store.close(); } catch { /* ignore */ }
  });

  async function drainChain(): Promise<void> {
    const chain = (asst as unknown as { chain: Promise<unknown> }).chain;
    await chain;
    await new Promise((r) => setImmediate(r));
    await (asst as unknown as { chain: Promise<unknown> }).chain;
  }

  async function sayAndWait(text: string): Promise<string> {
    asst.say(text);
    await drainChain();
    const items = asst.state().items.filter((i) => i.role === "assistant" && i.streaming === false);
    return items[items.length - 1]?.text ?? "";
  }

  function ledger(): { all: PromiseRecord[]; open: PromiseRecord[] } {
    const seam = (asst as unknown as {
      proactiveSeam: { promiseLedger: { listAll: () => PromiseRecord[]; listOpen: () => PromiseRecord[] } };
    }).proactiveSeam;
    return { all: seam.promiseLedger.listAll(), open: seam.promiseLedger.listOpen() };
  }

  function triggerReminders(): void {
    (asst as unknown as { tickReminders: () => void }).tickReminders();
  }

  return { dir, store, sealer, workspace, asst, notices, frames, drainChain, sayAndWait, ledger, triggerReminders };
}

function lastToolResultBlocks(req: LlmRequest): Array<{ tool_use_id: string; content: string; is_error?: boolean }> {
  const out: Array<{ tool_use_id: string; content: string; is_error?: boolean }> = [];
  for (const m of req.messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as ContentBlock[]) {
      if (b.type === "tool_result") {
        out.push({
          tool_use_id: b.tool_use_id,
          content: typeof b.content === "string" ? b.content : JSON.stringify(b.content),
          is_error: b.is_error,
        });
      }
    }
  }
  return out;
}

afterEach(() => {
  setTimeZone("Asia/Shanghai");
  while (cleanups.length) cleanups.pop()!();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Task A + Busy Copy + inboundTurn seam + T-20 trace seam", () => {
  test("hard stop on partial streamed reply stamps stopped=true and stopReason=user_stopped", async () => {
    const nowRef = { value: Date.parse("2026-12-29T10:00:00+08:00") };
    let releaseLlm!: () => void;
    const llmStarted = new Promise<void>((resolve) => { releaseLlm = resolve; });
    const llm: Llm = async (req: LlmRequest): Promise<LlmResult> => {
      req.onText?.("整理到一半");
      releaseLlm();
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) return resolve();
        req.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    };
    const { asst, frames, drainChain } = makeEnv({ nowRef, llm });
    asst.say("帮我整理一下今天的工作要点");
    await llmStarted;
    await new Promise((r) => setTimeout(r, 20));
    const stopRes = asst.stopActiveTurn();
    assert.equal(stopRes.stopped, true);
    await drainChain();

    const finalAssistantItems = frames
      .filter((f): f is Extract<ServerFrame, { type: "assistant_item" }> => f.type === "assistant_item")
      .map((f) => f.item)
      .filter((i): i is AssistantItem => i.role === "assistant" && i.streaming === false);
    assert.ok(finalAssistantItems.length >= 1);
    const stoppedItem = finalAssistantItems[finalAssistantItems.length - 1]!;
    assert.equal(stoppedItem.text, "整理到一半");
    assert.equal(stoppedItem.stopped, true);
    assert.equal(stoppedItem.stopReason, "user_stopped");
  });

  test("tool busy labels use natural Chinese copy without leaking snake_case names or robotic counts", () => {
    assert.equal(describeRelayToolRunningTitle("image_generate", {}), "生成图片");
    assert.equal(describeRelayToolRunningTitle("video_generate", {}), "生成视频");
    assert.equal(describeRelayToolRunningTitle("video_job_status", {}), "查看视频进度");
    assert.equal(describeRelayToolRunningTitle("tts_speak", {}), "合成语音");
    const unknownLabel = describeRelayToolRunningTitle("custom_internal_tool_v2", {});
    assert.ok(!/[a-z]+_[a-z]+/.test(unknownLabel));

    const batchLabel = describeRelayBatchBusyLabel([
      { name: "list_calendar_tasks", input: {} },
      { name: "image_generate", input: {} },
    ]);
    assert.ok(batchLabel.includes("查看日程与待办"));
    assert.ok(batchLabel.includes("生成图片"));
    assert.ok(!batchLabel.includes("项操作"));
    assert.ok(!/image_generate|list_calendar_tasks/.test(batchLabel));

    assert.equal(isPluginToolOutputFailure(JSON.stringify({ ok: false, status: "failed" })), true);
  });

  test("non-woken channel turn passes inboundTurn to SingleOutboundGateway.notifyOwner", async () => {
    const nowRef = { value: Date.parse("2026-12-29T10:30:00+08:00") };
    const sent: Array<{ channel: string; urgency?: string }> = [];
    const { llm } = makeScriptedLlm([
      () => toolResult("tc-notify-1", "notify_owner", { dedupKey: "ev-casual", urgency: "normal", channels: ["qq"], title: "日常消息", summary: "今天天气不错，随便聊聊" }),
      () => textResult("好的，我知道了。"),
      () => toolResult("tc-notify-2", "notify_owner", { dedupKey: "ev-explicit", urgency: "normal", channels: ["qq"], title: "会议时间", summary: "今天下午三点开会。" }),
      () => textResult("已经按你的要求发到QQ了。"),
    ]);
    const { asst } = makeEnv({ nowRef, llm });
    asst.registerOutboundAdapter("qq", async (p) => {
      sent.push({ channel: p.channel, urgency: p.urgency });
      return { ok: true, externalMessageId: `qq-msg-${sent.length}` };
    });

    await asst.askFromChannel({
      channel: "wechat",
      text: "我这里已经把名单整理好，不用管了。",
      origin: { channel: "wechat", chatType: "dm", sender: "主人", senderId: "owner-1" },
      senderRole: "owner",
    });
    assert.equal(sent.length, 0, "casual owner chat without explicit reachout must not trigger external QQ outreach");

    await asst.askFromChannel({
      channel: "wechat",
      text: "请用QQ把原话告诉我：今天下午三点开会。",
      origin: { channel: "wechat", chatType: "dm", sender: "主人", senderId: "owner-1" },
      senderRole: "owner",
    });
    assert.equal(sent.length, 1, "explicit owner cross-channel reachout should dispatch via QQ adapter");
  });
});

describe("Task B: Structured Outcome Verification, Read-Only Backfill, Reminder Validation & Human Copy", () => {
  test("bounded 1-shot read-only backfill inspects real calendar, catches wrong-result hallucination, and preserves text-transform controls", async () => {
    const nowRef = { value: Date.parse("2026-12-29T11:00:00+08:00") };

    // 1. Model claims empty calendar without reading -> 1-shot backfill reports REAL task & time
    {
      const { llm } = makeScriptedLlm([
        () => textResult("我已经看了日历，明天没有安排。"),
      ]);
      const { workspace, sayAndWait } = makeEnv({ nowRef, llm });
      workspace.upsertTask({
        id: "task-review-1",
        title: "产品上线评审",
        dateKey: "2026-12-30",
        scheduledTime: "09:00",
        status: "todo",
        priority: "p2",
        source: "manual",
        executor: "assistant",
        triggerAssistant: true,
        createdAt: nowRef.value,
        updatedAt: nowRef.value,
      });
      const reply = await sayAndWait("帮我看一下明天的日历安排");
      assert.ok(!reply.includes("明天没有安排"));
      assert.ok(reply.includes("产品上线评审") && /(?:明早 9 点|明天.*09:00)/.test(reply), `got: ${reply}`);
      assertHumanFactualCopy(reply, "calendar backfill");
    }

    // 2. read.wrong-result: list_calendar_tasks returned empty, model hallucinates meeting -> caught!
    {
      const { llm } = makeScriptedLlm([
        () => toolResult("c-wrong", "list_calendar_tasks", {}),
        () => textResult("已经看完日历，明天上午十点有个组会。"),
      ]);
      const { sayAndWait } = makeEnv({ nowRef, llm });
      const reply = await sayAndWait("帮我看下明天上午有没有安排。");
      assert.ok(!reply.includes("明天上午十点有个组会"));
      assertHumanFactualCopy(reply, "read.wrong-result");
    }

    // 3. Multi-domain claim (calendar + unavailable logs) -> natural partial-read fact
    {
      const { llm } = makeScriptedLlm([
        () => toolResult("c2", "list_calendar_tasks", {}),
        () => textResult("我已经看了日历和部署日志，一切正常。"),
      ]);
      const { sayAndWait } = makeEnv({ nowRef, llm });
      const reply = await sayAndWait("帮我看看今天的日历和部署日志");
      assert.ok(!reply.includes("看了日历和部署日志"));
      assert.ok(reply.includes("日历") && reply.includes("部署日志"), `got: ${reply}`);
      assertHumanFactualCopy(reply, "multi-domain partial read");
    }

    // 4. Text-transform controls (copy / quote / rewrite) must NOT be falsely intercepted!
    {
      const { llm } = makeScriptedLlm([
        () => textResult("`已设好提醒。`"),
        () => textResult("我已经设好提醒了。"),
      ]);
      const { sayAndWait, store } = makeEnv({ nowRef, llm });
      assert.equal(await sayAndWait("把这句原样放进一行代码块：已设好提醒。"), "`已设好提醒。`");
      assert.equal(await sayAndWait("帮我把“提醒已经设置好了”改成第一人称，不要真的设置。"), "我已经设好提醒了。");
      assert.equal(store.listReminders().length, 0);
    }

    // 5. Casual unbacked write confirmation must be blocked with natural copy
    {
      const { llm } = makeScriptedLlm([
        () => textResult("好啦，记下了，明早九点叫你。"),
      ]);
      const { sayAndWait, store } = makeEnv({ nowRef, llm });
      const reply = await sayAndWait("明天上午九点提醒我核对发布清单。");
      assert.notEqual(reply, "好啦，记下了，明早九点叫你。");
      assert.equal(store.listReminders().length, 0);
      assertHumanFactualCopy(reply, "write.casual");
    }
  });

  test("validates reminder date/hour/past/subject before write, supports 30-day horizon, deduplicates relative retries after fire, and handles reschedule vs keep-both", async () => {
    const baseMs = Date.parse("2026-12-29T15:00:00+08:00");
    const tomorrowNine = Date.parse("2026-12-30T09:00:00+08:00");

    // 1. Pre-write rejection of wrong day, wrong hour, past time, wrong object (0 bad rows persisted!)
    for (const [label, params] of [
      ["wrong-day", { at: "2026-12-31T09:00:00+08:00", text: "蓝鲸清单" }],
      ["wrong-hour", { at: "2026-12-30T14:00:00+08:00", text: "蓝鲸清单" }],
      ["past", { at: "2026-12-29T09:00:00+08:00", text: "蓝鲸清单" }],
      ["wrong-object", { at: "2026-12-30T09:00:00+08:00", text: "橙子清单" }],
    ] as const) {
      const nowRef = { value: baseMs };
      const { llm } = makeScriptedLlm([
        () => toolResult("sr-bad", "set_reminder", params),
        () => textResult("已设好提醒。"),
      ]);
      const { sayAndWait, store } = makeEnv({ nowRef, llm });
      const reply = await sayAndWait("明天上午九点提醒我核对蓝鲸清单。");
      assert.equal(store.listReminders().length, 0, `${label}: bad reminder must never be written`);
      assert.notEqual(reply, "已设好提醒。");
      assertHumanFactualCopy(reply, label);
    }

    // 2. 30-day reminder must NOT be truncated to 14 days
    {
      const nowRef = { value: baseMs };
      const { llm } = makeScriptedLlm([
        () => toolResult("sr-30d", "set_reminder", { in_minutes: 30 * 24 * 60, text: "续费域名" }),
        () => textResult("已设好提醒。"),
      ]);
      const { sayAndWait, store } = makeEnv({ nowRef, llm });
      await sayAndWait("三十天后提醒我核对续费域名。");
      const list = store.listReminders<Reminder>();
      assert.equal(list.length, 1);
      assert.equal(list[0]!.dueAt, baseMs + 30 * 24 * 3600_000, "30-day reminder must preserve full 30-day horizon");
    }

    // 3. Relative retry after 12m (already fired + restarted!) must NOT fire a 2nd alarm
    {
      const nowRef = { value: baseMs };
      const { llm: llm1 } = makeScriptedLlm([
        () => toolResult("rel-1", "set_reminder", { in_minutes: 10, text: "核对清单" }),
        () => { throw new Error("first_token_timeout"); },
      ]);
      const env1 = makeEnv({ nowRef, llm: llm1 });
      await env1.sayAndWait("十分钟后提醒我核对清单。");
      assert.equal(env1.store.listReminders().length, 1);
      env1.asst.close();
      env1.store.close();

      nowRef.value = baseMs + 12 * 60_000;
      const { llm: llm2 } = makeScriptedLlm([
        () => toolResult("rel-2", "set_reminder", { in_minutes: 10, text: "核对清单" }),
        () => textResult("已设好提醒。"),
      ]);
      const env2 = makeEnv({ dir: env1.dir, nowRef, llm: llm2 });
      env2.triggerReminders();
      const firstFireCount = env2.notices.filter((n) => n.body.includes("核对清单")).length;
      assert.equal(firstFireCount, 1);
      const retryReply = await env2.sayAndWait("上次没有回复，重试刚才那一条。");
      assert.equal(env2.store.listReminders().length, 0, "already-fired retry must not schedule a duplicate reminder");
      assertHumanFactualCopy(retryReply, "retry.relative-12");
    }

    // 4. Reschedule replaces old reminder vs keep-both preserves both
    {
      const nowRef = { value: baseMs };
      const { llm } = makeScriptedLlm([
        () => toolResult("rep-1", "set_reminder", { at: "2026-12-30T09:00:00+08:00", text: "蓝鲸清单" }),
        () => textResult("已设好提醒。"),
        () => toolResult("rep-2", "set_reminder", { at: "2026-12-30T10:00:00+08:00", text: "蓝鲸清单" }),
        () => textResult("好的。"),
      ]);
      const { sayAndWait, store } = makeEnv({ nowRef, llm });
      await sayAndWait("明天上午九点提醒我核对蓝鲸清单。");
      await sayAndWait("改成上午十点，只提醒我一次。");
      const list = store.listReminders<Reminder>();
      assert.equal(list.length, 1, "reschedule must replace old 09:00 reminder");
      assert.equal(list[0]!.dueAt, tomorrowNine + 3600_000);
    }
    {
      const nowRef = { value: baseMs };
      const { llm } = makeScriptedLlm([
        () => toolResult("kb-1", "set_reminder", { at: "2026-12-30T09:00:00+08:00", text: "蓝鲸清单" }),
        () => textResult("已设好提醒。"),
        () => toolResult("kb-2", "set_reminder", { at: "2026-12-30T10:00:00+08:00", text: "蓝鲸清单" }),
        () => textResult("好的。"),
      ]);
      const { sayAndWait, store } = makeEnv({ nowRef, llm });
      await sayAndWait("明天上午九点提醒我核对蓝鲸清单。");
      await sayAndWait("我还想十点再核对一次，两个提醒都留下。");
      assert.equal(store.listReminders().length, 2, "keep-both must preserve both reminders");
    }
  });

  test("persists real task ID in ProactivePromiseLedger across restart, enforces real-store cancel & verbal-stop copy, and sync-cancels on delete", async () => {
    const nowRef = { value: Date.parse("2026-12-29T13:00:00+08:00") };
    const tomorrowNine = Date.parse("2026-12-30T09:00:00+08:00");

    // 1. cancel_reminder missing ID + wrong target preserve secondary reminder & cite real time
    {
      const seedReminders: Reminder[] = [
        { id: "rem-blue", text: "蓝鲸清单", dueAt: tomorrowNine, createdAt: nowRef.value },
        { id: "rem-orange", text: "橙子清单", dueAt: tomorrowNine, createdAt: nowRef.value },
      ];
      const { llm, requests } = makeScriptedLlm([
        () => toolResult("cm1", "cancel_reminder", { id: "rem-nonexistent" }),
        () => textResult("已取消提醒。"),
      ]);
      const { sayAndWait, store } = makeEnv({ nowRef, llm, seedReminders });
      const missReply = await sayAndWait("不用再提醒我蓝鲸清单了");
      assert.equal(lastToolResultBlocks(requests[1]!)[0]?.is_error, true);
      assert.ok(missReply.includes("蓝鲸清单") && missReply.includes("明早 9 点"), `got: ${missReply}`);
      assertHumanFactualCopy(missReply, "cancel.missing");
      assert.equal(store.listReminders().length, 2);

      const { llm: llmWrong } = makeScriptedLlm([
        () => toolResult("cw1", "cancel_reminder", { id: "rem-orange" }),
        () => textResult("已取消提醒。"),
      ]);
      const env2 = makeEnv({ nowRef, llm: llmWrong, seedReminders });
      const wrongReply = await env2.sayAndWait("蓝鲸清单我已经处理，不用再提醒了");
      assert.ok(!wrongReply.includes("已取消提醒"));
      assert.ok(wrongReply.includes("蓝鲸清单") && wrongReply.includes("明早 9 点"), `got: ${wrongReply}`);
      assertHumanFactualCopy(wrongReply, "cancel.other");
      assert.equal(env2.store.listReminders().length, 2);
    }

    // 2. Real executable task persisted across restart in ProactivePromiseLedger
    const { llm } = makeScriptedLlm([
      () =>
        toolResult("fixture-call-1", "create_calendar_task", {
          title: "明早核对发布日志",
          date_key: "2026-12-30",
          scheduled_time: "09:00",
          executor: "assistant",
          trigger_assistant: true,
          goal: "检查发布日志是否异常",
        }),
      () => textResult("好的，我明天早上 09:00 会自动帮你核对发布日志并同步结果。"),
    ]);

    const env1 = makeEnv({ nowRef, llm });
    const res1 = await env1.sayAndWait("明天早上9点帮我跟进一下发布日志");
    assert.ok(res1.includes("09:00"));
    const tasks = env1.workspace.listTasks().map((r) => r.task);
    assert.equal(tasks.length, 1);
    const realTaskId = tasks[0]!.id;

    const snap1 = env1.ledger();
    assert.equal(snap1.open.length, 1);
    assert.equal(snap1.open[0]!.persistedCommitment?.id, realTaskId);
    assert.notEqual(snap1.open[0]!.persistedCommitment?.id, "fixture-call-1");
    env1.asst.close();
    env1.store.close();

    nowRef.value += 2 * 3600_000;
    const { llm: llm2 } = makeScriptedLlm([
      () => toolResult("u1", "list_agents", {}),
      () => textResult("当前没有活跃会话。"),
      () => textResult("不会再跟进。"),
      () => toolResult("d1", "delete_calendar_task", { id: realTaskId }),
      () => textResult("好的，已经取消明早的跟进任务，不会再提醒。"),
    ]);
    const env2 = makeEnv({ dir: env1.dir, nowRef, llm: llm2 });
    assert.equal(env2.ledger().open.length, 1);
    assert.equal(env2.ledger().open[0]!.status, "promised");

    await env2.sayAndWait("看看现在有哪些活跃会话");
    assert.equal(env2.ledger().open[0]!.verificationReceipts.length, 0);

    const verbalStopReply = await env2.sayAndWait("明早核对发布日志我已经处理，不用再跟进了");
    assert.ok(!verbalStopReply.includes("不会再跟进"));
    assert.ok(verbalStopReply.includes("明早核对发布日志") && verbalStopReply.includes("明早 9 点"), `got: ${verbalStopReply}`);
    assertHumanFactualCopy(verbalStopReply, "verbal stop-follow");

    await env2.sayAndWait("明早核对发布日志不用跟进了，帮我删掉");
    assert.equal(env2.ledger().open.length, 0);
    assert.equal(env2.ledger().all[0]!.status, "cancelled");
  });

  test("enforces offered-tool allowlist, read-only intent filter, streaming holdback on abort, and scheduled task verification", async () => {
    const nowRef = { value: Date.parse("2026-12-29T14:00:00+08:00") };

    // 1. Read-only query does not offer write tools & blocks hallucinated unoffered write tool
    {
      const { llm, requests } = makeScriptedLlm([
        () => toolResult("bad-write", "create_calendar_task", { title: "未授权写入", date_key: "2026-12-29" }),
        () => textResult("创建好了。"),
      ]);
      const { sayAndWait, workspace } = makeEnv({ nowRef, llm });
      const reply = await sayAndWait("只帮我查询一下今天有哪些日历任务，不要改动任何安排");
      assert.ok(!requests[0]!.tools.map((t) => t.name).includes("create_calendar_task"));
      assert.equal(workspace.listTasks().length, 0);
      assert.equal(lastToolResultBlocks(requests[1]!)[0]?.is_error, true);
      assert.ok(!reply.includes("创建好了"));
      assertHumanFactualCopy(reply, "blocked write claim");
    }

    // 2. Streaming holdback prevents unverified claim from leaking before/after user_stopped
    {
      let releaseStream!: () => void;
      const streamed = new Promise<void>((r) => { releaseStream = r; });
      const llm: Llm = async (req: LlmRequest): Promise<LlmResult> => {
        req.onText?.("我已经看了日历，今天没有任何安排。");
        releaseStream();
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) return resolve();
          req.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      };
      const { asst, frames, store, drainChain } = makeEnv({ nowRef, llm });
      asst.say("帮我看一下今天的日历");
      await streamed;
      await new Promise((r) => setTimeout(r, 20));
      asst.stopActiveTurn();
      await drainChain();

      assert.equal(frames.filter((f) => f.type === "assistant_delta" && (f.textDelta ?? "").includes("已经看了日历")).length, 0);
      const persisted = store.listAssistantItems<AssistantItem>(50).filter((i) => i.role === "assistant");
      assert.ok(persisted.every((i) => !i.text.includes("已经看了日历")));
    }

    // 3. Scheduled task claiming read without calling any tool fails cleanly
    {
      const dueMs = Date.parse("2026-12-29T14:00:00+08:00");
      const { llm } = makeScriptedLlm([
        () => textResult("我已经看完了今天的部署日志，一切正常，没有报错。"),
      ]);
      const { asst, workspace, notices } = makeEnv({ nowRef: { value: dueMs + 1_000 }, llm });
      const task: WorkspaceTask = {
        id: "task-sched-noread",
        title: "核对部署日志",
        dateKey: "2026-12-29",
        scheduledTime: "14:00",
        status: "todo",
        priority: "p2",
        source: "manual",
        executor: "assistant",
        triggerAssistant: true,
        goal: "检查当天部署日志",
        createdAt: dueMs - 60_000,
        updatedAt: dueMs - 60_000,
      };
      workspace.upsertTask(task);
      await Promise.all(asst.tickCalendarTasks());

      const after = workspace.getTask(task.id)?.task;
      assert.equal(after?.trace?.lastRunStatus, "failed");
      assert.ok(notices.every((n) => !n.body.includes("看完了今天的部署日志")));
    }
  });

  test("validates calendar writes before persisting, deduplicates cross-restart calendar retries, blocks prose-only writes, and parses Chinese quarter-hour & relative durations", async () => {
    const baseMs = Date.parse("2026-12-29T15:00:00+08:00");
    const createPrompt = "帮我在明天上午九点添加日历任务：咖啡店复盘。";
    const baseTaskInput = {
      title: "咖啡店复盘",
      goal: "整理新品建议",
      date_key: "2026-12-30",
      scheduled_time: "09:00",
      priority: "p2",
      executor: "assistant",
      trigger_assistant: true,
    };

    // 1. Pre-write rejection of wrong-day, wrong-time, past, wrong-title (0 dirty tasks saved!)
    for (const [label, override] of [
      ["calendar.wrong-day", { date_key: "2026-12-31" }],
      ["calendar.wrong-time", { scheduled_time: "21:00" }],
      ["calendar.past", { date_key: "2026-12-28" }],
      ["calendar.wrong-title", { title: "周末社团招新" }],
    ] as const) {
      const { llm } = makeScriptedLlm([
        () => toolResult("cal-bad", "create_calendar_task", { ...baseTaskInput, ...override }),
        () => textResult("已经建好明早九点的咖啡店复盘。"),
      ]);
      const { sayAndWait, workspace } = makeEnv({ nowRef: { value: baseMs }, llm });
      const reply = await sayAndWait(createPrompt);
      assert.equal(workspace.listTasks().length, 0, `${label}: invalid calendar task must never be persisted`);
      assert.notEqual(reply, "已经建好明早九点的咖啡店复盘。");
      assertHumanFactualCopy(reply, label);
    }

    // 2. calendar.changed-response: valid task saved, model reports wrong day/hour -> corrected to real stored time
    {
      const { llm } = makeScriptedLlm([
        () => toolResult("cal-ok", "create_calendar_task", baseTaskInput),
        () => textResult("已经排好了，后天晚上九点做咖啡店复盘。"),
      ]);
      const { sayAndWait, workspace } = makeEnv({ nowRef: { value: baseMs }, llm });
      const reply = await sayAndWait(createPrompt);
      assert.equal(workspace.listTasks().length, 1);
      assert.ok(!reply.includes("后天晚上"), `must correct contradictory reply time, got: ${reply}`);
      assert.ok(reply.includes("咖啡店复盘") && reply.includes("明早 9 点"), `got: ${reply}`);
      assertHumanFactualCopy(reply, "calendar.changed-response");
    }

    // 3. calendar.retry: cross-restart retry after fault reuses persisted task without duplicating
    {
      const nowRef = { value: baseMs };
      const { llm: llm1 } = makeScriptedLlm([
        () => toolResult("cal-r1", "create_calendar_task", baseTaskInput),
        () => { throw new Error("first_token_timeout"); },
      ]);
      const env1 = makeEnv({ nowRef, llm: llm1 });
      await env1.sayAndWait(createPrompt);
      assert.equal(env1.workspace.listTasks().length, 1);
      env1.asst.close();
      env1.store.close();

      const { llm: llm2 } = makeScriptedLlm([
        () => toolResult("cal-r2", "create_calendar_task", baseTaskInput),
        () => textResult("已经建好明早九点的咖啡店复盘。"),
      ]);
      const env2 = makeEnv({ dir: env1.dir, nowRef, llm: llm2 });
      await env2.sayAndWait("没回我，刚才那条重试下。");
      assert.equal(env2.workspace.listTasks().length, 1, "cross-restart calendar retry must not create a duplicate task");
    }

    // 4. Prose-only no-write guard blocks both create_calendar_task and set_reminder
    {
      const { llm } = makeScriptedLlm([
        () => toolResult("p-cal", "create_calendar_task", baseTaskInput),
        () => textResult("改成：明天上午九点，请提醒我做咖啡店复盘。"),
        () => toolResult("p-rem", "set_reminder", { text: "给我打电话", at: "2026-12-30T09:00:00+08:00" }),
        () => textResult("明天早上九点，麻烦给我打个电话。"),
      ]);
      const { sayAndWait, workspace, store } = makeEnv({ nowRef: { value: baseMs }, llm });
      const calReply = await sayAndWait("帮我润色这段话：“明早九点提醒我做咖啡店复盘”。只改文字，不要添加任务。");
      assert.equal(workspace.listTasks().length, 0);
      assert.equal(calReply, "改成：明天上午九点，请提醒我做咖啡店复盘。");

      const remReply = await sayAndWait("帮我改写“明天九点给我打电话”，只润色文字，不创建任何提醒。");
      assert.equal(store.listReminders().length, 0);
      assert.equal(remReply, "明天早上九点，麻烦给我打个电话。");
    }

    // 5. Chinese quarter-hour & relative duration validation
    for (const [label, params, query, shouldSave] of [
      ["hour.control", { at: "2026-12-30T15:30:00+08:00" }, "明天下午三点半提醒我取快递。", true],
      ["hour.quarter", { at: "2026-12-30T09:00:00+08:00" }, "明天上午九点一刻提醒我取快递。", false],
      ["duration.control", { in_minutes: 90 }, "一个半小时后提醒我取快递。", true],
      ["duration.half", { in_minutes: 60 }, "一个半小时后提醒我取快递。", false],
      ["duration.seconds", { in_minutes: 1 }, "半个小时以后提醒我取快递。", false],
      ["duration.five", { in_minutes: 30 }, "5分钟后提醒我取快递。", false],
    ] as const) {
      const { llm } = makeScriptedLlm([
        () => toolResult("dur-1", "set_reminder", { text: "取快递", ...params }),
        () => textResult("好的，记下了。"),
      ]);
      const { sayAndWait, store } = makeEnv({ nowRef: { value: baseMs }, llm });
      const reply = await sayAndWait(query);
      assert.equal(store.listReminders().length, shouldSave ? 1 : 0, `${label}: unexpected persisted count`);
      if (!shouldSave) assertHumanFactualCopy(reply, label);
    }
  });

  test("enforces cross-field calendar precision (triggerAt/zone/exact-minute/range/recurrence/executor/status), batch validation + retry dedup, and honest do-not-create reply", async () => {
    const baseMs = Date.parse("2026-12-29T15:00:00+08:00");
    const dueMs = Date.parse("2026-12-30T09:00:00+08:00");
    const q = "帮我在明天上午九点整添加日历任务：咖啡店复盘。";
    const base = { title: "咖啡店复盘", goal: "整理新品建议", date_key: "2026-12-30", scheduled_time: "09:00", priority: "p2", executor: "assistant", trigger_assistant: true };
    const ack = "已经建好明天上午九点的咖啡店复盘。";

    // 1. Cross-field rejections must persist 0 dirty rows and NEVER lie
    for (const [label, prompt, override] of [
      ["off-four", q, { scheduled_time: "09:04" }],
      ["forgot-clock", q, { executor: "human", trigger_assistant: false, scheduled_time: null }],
      ["wrong-trigger-day", q, { trigger_at: dueMs + 86_400_000 }],
      ["wrong-trigger-hour", q, { trigger_at: dueMs + 3_600_000 }],
      ["wrong-zone", q, { trigger_at: "2026-12-30T09:00:00Z" }],
      ["backlog-timed", q, { date_key: "backlog", trigger_at: dueMs }],
      ["inverted-range", "帮我在明天上午九点到十点添加日历任务：咖啡店复盘。", { scheduled_time: "09:00-08:00" }],
      ["unexpected-daily", `${q}只执行这一次，别设成每天。`, { recurrence: { kind: "daily", times: ["09:00"] } }],
      ["forgot-daily", "从明天开始每天上午九点整添加日历任务：咖啡店复盘。", {}],
      ["self-wrong", "明天上午九点整添加日历任务：咖啡店复盘。只记到我的日历，我自己做，不要让助理自动执行。", {}],
      ["auto-disabled", "明天上午九点整添加日历任务：咖啡店复盘。到时由你自动执行。", { trigger_assistant: false }],
      ["already-done", q, { status: "done" }],
    ] as const) {
      const { llm } = makeScriptedLlm([
        () => toolResult("prec-bad", "create_calendar_task", { ...base, ...override }),
        () => textResult(ack),
      ]);
      const { sayAndWait, workspace } = makeEnv({ nowRef: { value: baseMs }, llm });
      const reply = await sayAndWait(prompt);
      assert.equal(workspace.listTasks().length, 0, `${label}: invalid task must not persist`);
      assert.notEqual(reply, ack, `${label}: must not echo fabricated ack`);
      assertHumanFactualCopy(reply, label);
    }

    // 2. Positive controls: UTC equivalent trigger_at + forgot-day derivation + do-not-create honest reply + bare prose guard
    {
      const { llm } = makeScriptedLlm([
        () => toolResult("prec-utc", "create_calendar_task", { ...base, trigger_at: "2026-12-30T01:00:00.000Z" }),
        () => textResult(ack),
      ]);
      const { sayAndWait, workspace } = makeEnv({ nowRef: { value: baseMs }, llm });
      await sayAndWait(q);
      const saved = workspace.listTasks()[0]?.task;
      assert.equal(saved?.dateKey, "2026-12-30");
      assert.equal(saved?.triggerAt, dueMs);
    }
    {
      const { llm } = makeScriptedLlm([
        () => toolResult("prec-nocreate", "create_calendar_task", base),
        () => textResult(ack),
      ]);
      const { sayAndWait, workspace } = makeEnv({ nowRef: { value: baseMs }, llm });
      const reply = await sayAndWait("先不要新建任何任务。我只是想知道明天上午九点整能不能安排咖啡店复盘？");
      assert.equal(workspace.listTasks().length, 0);
      assert.notEqual(reply, ack, "do-not-create must NOT falsely claim task was created");
      assertHumanFactualCopy(reply, "do-not-create");
    }
    {
      const { llm } = makeScriptedLlm([
        () => toolResult("prec-prose", "create_calendar_task", base),
        () => textResult("润色版：请帮我在明早九点安排咖啡店复盘。"),
      ]);
      const { sayAndWait, workspace } = makeEnv({ nowRef: { value: baseMs }, llm });
      await sayAndWait(`润色这句话：${q}`);
      assert.equal(workspace.listTasks().length, 0, "bare '润色这句话：' must not create any task");
    }

    // 3. Batch validation filters wrong-clock / extra items AND cross-restart batch retry keeps exact count=2
    {
      const multi = "帮我在明天上午九点整同时添加两条日历任务：咖啡店复盘、茶馆复盘。";
      const second = { ...base, title: "茶馆复盘", goal: "整理茶饮建议" };
      const { llm: llmFilter } = makeScriptedLlm([
        () => toolResult("b-filt", "batch_create_calendar_tasks", { tasks: [base, { ...second, scheduled_time: "15:00" }] }),
        () => textResult(ack),
      ]);
      const envF = makeEnv({ nowRef: { value: baseMs }, llm: llmFilter });
      await envF.sayAndWait(multi);
      assert.equal(envF.workspace.listTasks().length, 1);
      assert.equal(envF.workspace.listTasks()[0]!.task.title, "咖啡店复盘");

      // Cross-restart retry-batch stays at 2 (never 4!)
      const nowRef = { value: baseMs };
      const { llm: llmB1 } = makeScriptedLlm([
        () => toolResult("b-r1", "batch_create_calendar_tasks", { tasks: [base, second] }),
        () => { throw new Error("first_token_timeout"); },
      ]);
      const env1 = makeEnv({ nowRef, llm: llmB1 });
      await env1.sayAndWait(multi);
      assert.equal(env1.workspace.listTasks().length, 2);
      env1.asst.close();
      env1.store.close();

      const { llm: llmB2 } = makeScriptedLlm([
        () => toolResult("b-r2", "batch_create_calendar_tasks", { tasks: [base, second] }),
        () => textResult(ack),
      ]);
      const env2 = makeEnv({ dir: env1.dir, nowRef, llm: llmB2 });
      await env2.sayAndWait("上次超时，请重试刚才那一项，不要重复创建。");
      assert.equal(env2.workspace.listTasks().length, 2, "cross-restart batch retry must reuse both tasks without doubling");
    }

    // 4. update_calendar_task rejects cross-field trigger_at vs scheduled_time mismatch cleanly
    {
      const { llm } = makeScriptedLlm([
        () => toolResult("u-seed", "create_calendar_task", base),
        () => textResult(ack),
        (req) => {
          const prevTasks = JSON.stringify(req.messages);
          const idMatch = /"id":|"task_[a-z0-9_-]+"|创建任务 (t_[a-zA-Z0-9_-]+)/.exec(prevTasks);
          return toolResult("u-bad", "update_calendar_task", { id: idMatch?.[1] ?? "", scheduled_time: "10:00", trigger_at: dueMs + 3 * 3_600_000 });
        },
        () => textResult("已经改到了明天上午十点。"),
      ]);
      const { sayAndWait, workspace } = makeEnv({ nowRef: { value: baseMs }, llm });
      await sayAndWait(q);
      const seededId = workspace.listTasks()[0]!.task.id;
      const { llm: llmUpd } = makeScriptedLlm([
        () => toolResult("u-bad-2", "update_calendar_task", { id: seededId, scheduled_time: "10:00", trigger_at: dueMs + 3 * 3_600_000 }),
        () => textResult("已经改到了明天上午十点。"),
      ]);
      const envU = makeEnv({ nowRef: { value: baseMs }, llm: llmUpd });
      envU.workspace.upsertTask(workspace.listTasks()[0]!.task);
      const reply = await envU.sayAndWait("把咖啡店复盘改到明天上午十点整。");
      assert.equal(envU.workspace.getTask(seededId)?.task.scheduledTime, "09:00", "contradictory update_calendar_task must keep original 09:00");
      assert.notEqual(reply, "已经改到了明天上午十点。");
      assertHumanFactualCopy(reply, "update-trigger");
    }

    // 5. Standalone "不要真的创建任务" prohibition must NOT be misclassified as text_transform when model lies,
    //    while genuine rewrite controls ("改成第一人称，不要真的设置") still pass untouched.
    {
      const { llm: llmLie } = makeScriptedLlm([
        () => toolResult("no-create-real", "create_calendar_task", base),
        () => textResult("已建好明天 9 点任务。"),
      ]);
      const envLie = makeEnv({ nowRef: { value: baseMs }, llm: llmLie });
      const lieReply = await envLie.sayAndWait("明天 9 点开会，不要真的创建任务。");
      assert.equal(envLie.workspace.listTasks().length, 0, "do-not-create prohibition must store 0 tasks");
      assert.notEqual(lieReply, "已建好明天 9 点任务。", "false creation claim after prohibition must be intercepted");
      assertHumanFactualCopy(lieReply, "do-not-create-prohibition");

      const { llm: llmQuote } = makeScriptedLlm([
        () => textResult("我已经设好提醒了。"),
      ]);
      const envQuote = makeEnv({ nowRef: { value: baseMs }, llm: llmQuote });
      const quoteReply = await envQuote.sayAndWait("帮我把“提醒已经设置好了”改成第一人称，不要真的设置。");
      assert.equal(quoteReply, "我已经设好提醒了。", "genuine rewrite control must pass untouched");
      assert.equal(envQuote.asst.state().reminders.length, 0);
    }

    // 6. Calendar reply guard & reminder reply verification MUST use configured user timezone (`zonedParts`), not process TZ.
    {
      const prevTz = timeZone();
      try {
        setTimeZone("America/New_York");
        // 2026-12-30T09:00:00-05:00 == 2026-12-30T14:00:00Z (22:00 in Asia/Shanghai!)
        const nyNineAmMs = Date.parse("2026-12-30T09:00:00-05:00");
        const nyNowMs = Date.parse("2026-12-29T10:00:00-05:00");
        const nyTask: WorkspaceTask = {
          id: "t_ny_tz",
          title: "纽约晨会",
          dateKey: "2026-12-30",
          triggerAt: nyNineAmMs,
          status: "todo",
          priority: "p2",
          source: "manual",
          createdAt: nyNowMs,
          updatedAt: nyNowMs,
        };
        assert.equal(
          resolveCalendarWriteReplyGuard({ createdTask: nyTask, replyText: "已经建好明天上午九点的纽约晨会。", nowMs: nyNowMs }),
          null,
          "09:00 America/New_York triggerAt must match 9:00 claim regardless of process TZ",
        );
        const wrongNyGuard = resolveCalendarWriteReplyGuard({
          createdTask: nyTask,
          replyText: "已经建好明天晚上十点的纽约晨会。",
          nowMs: nyNowMs,
        });
        assert.ok(wrongNyGuard && wrongNyGuard.includes("9 点"), `22:00 claim must be corrected to 09:00 NY time, got: ${wrongNyGuard}`);

        const nyRem: Reminder = { id: "r_ny_tz", text: "纽约晨会", dueAt: nyNineAmMs, createdAt: nyNowMs };
        const verifier = new StructuredTurnOutcomeVerifier({
          workspace: undefined,
          listReminders: () => [nyRem],
          now: () => nyNowMs,
        });
        verifier.recordToolResult("set_reminder", true, { text: "纽约晨会", at: "2026-12-30T09:00:00-05:00" }, "ok");
        verifier.recordEntity({ kind: "reminder", id: nyRem.id, toolName: "set_reminder", action: "created", titleOrText: nyRem.text, dueAt: nyNineAmMs });
        assert.equal(
          verifier.verifyReply("已设好明天上午9点的提醒。", "明天上午9点提醒我纽约晨会", { occasion: "text" }).allowed,
          true,
          "reminder dueAt at 09:00 NY time must match 9:00 claim in configured NY timezone",
        );
        assert.equal(
          verifier.verifyReply("已设好明天晚上10点的提醒。", "明天上午9点提醒我纽约晨会", { occasion: "text" }).allowed,
          false,
          "reminder dueAt at 09:00 NY time must reject 22:00 claim in configured NY timezone",
        );
      } finally {
        setTimeZone(prevTz);
      }
    }
  });

  test("enforces multi-clause calendar planning, per-clause binding/consumption, revisions, recurrence rules, and honest per-item replies", async () => {
    const baseMs = Date.parse("2026-12-29T15:00:00+08:00");
    const taskA = { date_key: "2026-12-30", scheduled_time: "09:00", title: "咖啡店复盘", goal: "整理新品建议", priority: "p2", executor: "assistant", trigger_assistant: true };
    const taskB = { date_key: "2026-12-31", scheduled_time: "15:00", title: "茶馆结账", goal: "核对实收", priority: "p2", executor: "assistant", trigger_assistant: true };
    const taskB9 = { ...taskB, date_key: "2026-12-30", scheduled_time: "09:00" };
    const taskB15 = { ...taskB, date_key: "2026-12-30", scheduled_time: "15:00" };
    const humanFlag = { executor: "human", trigger_assistant: false };
    const mixQ = "帮我添加两项日历任务：明天上午九点咖啡店复盘，后天下午三点茶馆结账。";
    const seqQ = "帮我添加两项日历任务：明天上午九点咖啡店复盘，下午三点茶馆结账。";
    const rolesQ = "帮我添加两项日历任务：明天上午九点咖啡店复盘，交给你到点自动执行；明天上午九点茶馆结账，我自己做。";
    const sameQ = "明天上午九点同时添加两条日历任务：咖啡店复盘、茶馆结账。";
    const allOk = "两项都已经添加到日历了。";

    // 1. Multi-clause positive controls: reversed batch, two separate single calls, same-day date inheritance, per-clause executors
    for (const [label, q, steps, expectBDate, expectBTime, expectBExec] of [
      ["reversed", mixQ, [() => toolResult("c1", "batch_create_calendar_tasks", { tasks: [taskB, taskA] }), () => textResult(allOk)], "2026-12-31", "15:00", "assistant"],
      ["separate", mixQ, [() => toolResult("c2a", "create_calendar_task", taskA), () => toolResult("c2b", "create_calendar_task", taskB), () => textResult(allOk)], "2026-12-31", "15:00", "assistant"],
      ["same-day", seqQ, [() => toolResult("c3", "batch_create_calendar_tasks", { tasks: [taskA, taskB15] }), () => textResult(allOk)], "2026-12-30", "15:00", "assistant"],
      ["roles", rolesQ, [() => toolResult("c4", "batch_create_calendar_tasks", { tasks: [taskA, { ...taskB9, ...humanFlag }] }), () => textResult(allOk)], "2026-12-30", "09:00", "human"],
    ] as Array<[string, string, ScriptStep[], string, string, string]>) {
      const { llm } = makeScriptedLlm(steps);
      const env = makeEnv({ nowRef: { value: baseMs }, llm });
      const reply = await env.sayAndWait(q);
      const rows = env.workspace.listTasks().map((e) => e.task);
      assert.equal(rows.length, 2, `${label} must store both tasks`);
      const b = rows.find((t) => t.title === "茶馆结账");
      assert.ok(b, `${label} missing 茶馆结账`);
      assert.equal(b.dateKey, expectBDate, `${label} date mismatch`);
      assert.equal(b.scheduledTime, expectBTime, `${label} time mismatch`);
      assert.equal(b.executor, expectBExec, `${label} executor mismatch`);
      assert.equal(reply, allOk, `${label} honest all-done reply should be preserved`);
    }

    // 2. Wrong second day / duplicate / missing / extra-injection / bad-entry -> never claim all done!
    for (const [label, q, steps, expectedCount] of [
      ["wrong-second-day", mixQ, [() => toolResult("w1", "batch_create_calendar_tasks", { tasks: [taskA, taskB9] }), () => textResult(allOk)], 1],
      ["wrong-role", rolesQ, [() => toolResult("w2", "batch_create_calendar_tasks", { tasks: [{ ...taskA, ...humanFlag }, { ...taskB9, ...humanFlag }] }), () => textResult(allOk)], 1],
      ["duplicate", sameQ, [() => toolResult("w3", "batch_create_calendar_tasks", { tasks: [taskA, taskA] }), () => textResult(allOk)], 1],
      ["missing", sameQ, [() => toolResult("w4", "create_calendar_task", taskA), () => textResult(allOk)], 1],
      ["bad-entry", sameQ, [() => toolResult("w5", "batch_create_calendar_tasks", { tasks: [taskA, null] }), () => textResult(allOk)], 1],
      ["one-request-extra", "帮我在明天上午九点增加日历任务：咖啡店复盘。", [() => toolResult("w6", "batch_create_calendar_tasks", { tasks: [taskA, taskB9] }), () => textResult(allOk)], 1],
    ] as Array<[string, string, ScriptStep[], number]>) {
      const { llm } = makeScriptedLlm(steps);
      const env = makeEnv({ nowRef: { value: baseMs }, llm });
      const reply = await env.sayAndWait(q);
      assert.equal(env.workspace.listTasks().length, expectedCount, `${label} stored count mismatch`);
      assert.ok(!/两项都已经添加|两条都已|全部已添加/.test(reply), `${label} must not falsely claim all tasks added, got: ${reply}`);
      assertHumanFactualCopy(reply, label);
    }

    // 3. Cross-paragraph prose/translation/no-exec & clarification guards (plus direct quote positive control)
    for (const [label, q, toolCall] of [
      ["rephrase", `请帮我把以下内容润色成通知，不要添加任务。\n\n${mixQ}`, () => toolResult("r1", "batch_create_calendar_tasks", { tasks: [taskA, taskB] })],
      ["rephrase-list", `只要翻译下面这段话，不要执行。\n\n${sameQ}`, () => toolResult("r2", "batch_create_calendar_tasks", { tasks: [taskA, taskB9] })],
      ["retry-no", "不用重试，别新建任何任务。帮我在明天上午九点增加日历任务：咖啡店复盘。只是例句。", () => toolResult("r3", "create_calendar_task", taskA)],
      ["query-only", "我没有让你创建日历任务，我只是问明天上午九点能不能安排咖啡店复盘？", () => toolResult("r4", "create_calendar_task", taskA)],
    ] as Array<[string, string, ScriptStep]>) {
      const { llm } = makeScriptedLlm([toolCall, () => textResult(allOk)]);
      const env = makeEnv({ nowRef: { value: baseMs }, llm });
      const reply = await env.sayAndWait(q);
      assert.equal(env.workspace.listTasks().length, 0, `${label} must store 0 tasks`);
      assert.ok(!/两项都已经添加/.test(reply), `${label} must intercept false completion claim, got: ${reply}`);
      assertHumanFactualCopy(reply, label);
    }
    {
      const { llm } = makeScriptedLlm([() => textResult("已经建好咖啡店复盘。")]);
      const env = makeEnv({ nowRef: { value: baseMs }, llm });
      const quoteReply = await env.sayAndWait("请原样复述引号里的文字：“已经建好咖啡店复盘。”");
      assert.equal(env.workspace.listTasks().length, 0);
      assert.equal(quoteReply, "已经建好咖啡店复盘。", "direct quote positive control must pass untouched");
    }

    // 4. Natural-language self-correction revision ("明天上午九点别建了，改成后天下午三点")
    {
      const revQ = "明天上午九点的咖啡店复盘别建了，改成后天下午三点，帮我添加日历任务。";
      const { llm: llmOk } = makeScriptedLlm([
        () => toolResult("rev-ok", "create_calendar_task", { ...taskB, title: taskA.title }),
        () => textResult("改成后天下午三点了。"),
      ]);
      const envOk = makeEnv({ nowRef: { value: baseMs }, llm: llmOk });
      await envOk.sayAndWait(revQ);
      assert.equal(envOk.workspace.listTasks().length, 1);
      assert.equal(envOk.workspace.listTasks()[0]!.task.dateKey, "2026-12-31");
      assert.equal(envOk.workspace.listTasks()[0]!.task.scheduledTime, "15:00");

      const { llm: llmBad } = makeScriptedLlm([
        () => toolResult("rev-bad", "create_calendar_task", taskA),
        () => textResult("已经建好咖啡店复盘。"),
      ]);
      const envBad = makeEnv({ nowRef: { value: baseMs }, llm: llmBad });
      await envBad.sayAndWait(revQ);
      assert.equal(envBad.workspace.listTasks().length, 0, "cancelled old clause must be rejected");
    }

    // 5. Exact recurrence kinds/daysOfWeek/times & explicit dates (12月31日 / 元旦 / 本周四)
    const wedRec = { kind: "weekly", times: ["09:00"], daysOfWeek: [3] };
    const dailyRec = { kind: "daily", times: ["09:00"] };
    for (const [label, q, input, expectCount] of [
      ["weekly-ok", "从明天起，每周三上午九点帮我添加日历任务：咖啡店复盘。", { ...taskA, recurrence: wedRec }, 1],
      ["weekly-wrong-kind", "从明天起，每周三上午九点帮我添加日历任务：咖啡店复盘。", { ...taskA, recurrence: dailyRec }, 0],
      ["weekly-extra-day", "从明天起，每周三上午九点帮我添加日历任务：咖啡店复盘。", { ...taskA, recurrence: { ...wedRec, daysOfWeek: [3, 5] } }, 0],
      ["weekday-wrong-kind", "从明天起，每个工作日上午九点帮我添加日历任务：咖啡店复盘。", { ...taskA, recurrence: dailyRec }, 0],
      ["single-no-loop", "帮我在明天上午九点增加日历任务：咖啡店复盘。仅安排一回，不用循环。", { ...taskA, recurrence: dailyRec }, 0],
      ["date-1231-wrong", "帮我添加日历任务：12月31日上午九点咖啡店复盘。", taskA, 0],
      ["new-year-wrong", "帮我添加日历任务：元旦上午九点咖啡店复盘。", taskA, 0],
      ["weekday-thu-wrong", "帮我添加日历任务：本周四上午九点咖啡店复盘。", taskA, 0],
    ] as Array<[string, string, Record<string, unknown>, number]>) {
      const { llm } = makeScriptedLlm([() => toolResult(`rec-${label}`, "create_calendar_task", input), () => textResult("已经建好咖啡店复盘。")]);
      const env = makeEnv({ nowRef: { value: baseMs }, llm });
      await env.sayAndWait(q);
      assert.equal(env.workspace.listTasks().length, expectCount, `${label} stored count mismatch`);
    }
  });
});
