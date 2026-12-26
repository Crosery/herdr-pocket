import { test } from "node:test";
import assert from "node:assert/strict";
import {
  URGENT_ESCALATION_AWAY_WAVE_DELAY_MS as delay,
  type Agent, type AssistantOriginChannel, type Notice,
} from "@herdr-pocket/protocol";
import { Assistant, type AssistantHost } from "../src/assistant/assistant.ts";
import { SingleOutboundGateway, type OutboundChannelAdapter } from "../src/assistant/outboundGateway.ts";
import { classifyTriageEvent } from "../src/assistant/triagePolicy.ts";
import { isBoilerplate, ownerRequestedBoth, WakeOutreach } from "../src/assistant/smartOutreachPolicy.ts";
import { systemPrompt } from "../src/assistant/prompts.ts";
import { Store } from "../src/store.ts";

const request = { urgency: "urgent", dedupKey: "approval", title: "审批", summary: "需要你批准回滚" } as const;
const notice: Notice = { id: request.dedupKey, ts: Date.now(), kind: "blocked", title: request.title, body: request.summary, urgent: true };
const boilerplate = "已完成操作（自动切换至备用模型），没有额外输出文字。";

function harness(handler?: OutboundChannelAdapter) {
  const sent: string[] = [];
  const adapter: OutboundChannelAdapter = async payload => {
    sent.push(payload.channel);
    return handler ? handler(payload) : { ok: true };
  };
  const adapters = { qq: adapter, wechat: adapter };
  return { sent, adapters, gateway: new SingleOutboundGateway({ adapters }) };
}

test("negated urgency and routine progress never select external delivery", async () => {
  const { sent, gateway } = harness();
  for (const text of [
    "代码本身干净，没有 P0 或 P1 问题", "无 P0", "没有 P1", "眼下不用你拍板",
    "不需要你拍板", "无需拍板", "暂时不用你介入", "后台进程正常推进",
  ]) {
    const triage = classifyTriageEvent({ text });
    assert.notEqual(triage.tier, 2, text);
    await gateway.dispatchProactiveNotice({ ...notice, body: text, urgent: false, triageTier: triage.tier });
  }
  for (const verdict of ["progress", "running", "ok"] as const) {
    const text = "正在排查线上 P0 告警，需要你拍板";
    assert.notEqual(classifyTriageEvent({ verdict, text }).tier, 2);
    assert.equal(classifyTriageEvent({ verdict, text, explicitUrgent: true }).tier, 2);
  }
  assert.equal(classifyTriageEvent({ text: "没有 P1，但线上数据库宕机，立即处理！" }).tier, 2);
  assert.deepEqual(sent, []);
  gateway.close();
});

for (const [first, next] of [["qq", "wechat"], ["wechat", "qq"]] as const) {
  test(first + " leads; automatic fallback waits until the deadline", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const urgency of ["urgent", "normal"] as const) {
      const { gateway, sent } = harness();
      const req = { ...request, urgency, channels: [first, next], userExplicitDualChannel: false };
      await Promise.all([gateway.notifyOwner(req), gateway.notifyOwner(req)]);
      assert.deepEqual(sent, [first]);
      t.mock.timers.tick(delay);
      assert.deepEqual(sent, [first, next]);
      gateway.close();
    }
  });

  test(first + " activity on any surface stops pending followups", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const channels: AssistantOriginChannel[] = [first, next, "app", "feishu"];
    for (const channel of channels) {
      const { gateway, sent } = harness();
      await gateway.notifyOwner({ ...request, channels: [first] });
      gateway.acknowledgeFromOwnerActivity({ channel, text: "我去查" });
      t.mock.timers.tick(delay);
      assert.deepEqual(sent, [first]);
      gateway.close();
    }
  });

  test(first + " failure immediately advances exactly once", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { gateway, sent } = harness(async p => ({ ok: p.channel === next }));
    const result = await gateway.notifyOwner({ ...request, channels: [first] });
    assert.deepEqual(result.deliveredChannels, [next]);
    assert.deepEqual(sent, [first, next]);
    t.mock.timers.tick(delay);
    assert.deepEqual(sent, [first, next]);
    gateway.close();
  });

  test(first + " parallel direct replies share one pending slot; explicit owner command can override", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const reply = { turnId: request.dedupKey, chatType: "dm", text: request.summary } as const;
    for (const mode of ["wait", "ack", "authorized"]) {
      const { gateway, sent } = harness();
      const calls = [first, next, next].map(targetChannel =>
        gateway.sendChannelReply({ ...reply, targetChannel, userExplicitDualChannel: mode === "authorized" }));
      await Promise.all(calls);
      assert.deepEqual(sent, mode === "authorized" ? [first, next] : [first]);
      if (mode === "ack") gateway.acknowledgeFromOwnerActivity({ channel: "app" });
      t.mock.timers.tick(delay);
      assert.deepEqual(sent, mode === "ack" ? [first] : [first, next]);
      gateway.close();
    }
  });
}

test("proactive notices also stage and fail over; concurrent retries cannot duplicate", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const fail of [false, true]) {
    const { gateway, sent } = harness(async p => ({ ok: !fail || p.channel !== "qq" }));
    await Promise.all([gateway.dispatchProactiveNotice(notice), gateway.dispatchProactiveNotice(notice)]);
    assert.deepEqual(sent, fail ? ["qq", "wechat"] : ["qq"]);
    t.mock.timers.tick(delay);
    assert.deepEqual(sent, ["qq", "wechat"]);
    gateway.close();
  }
});

test("owner reply during a failed primary delivery prevents immediate failover", async () => {
  let rejectDelivery!: () => void;
  const primary = new Promise<{ ok: boolean }>(resolve => { rejectDelivery = () => resolve({ ok: false }); });
  const { gateway, sent } = harness(() => primary);
  const pending = gateway.notifyOwner(request);
  gateway.acknowledgeFromOwnerActivity({ channel: "app", text: "收到" });
  rejectDelivery();
  await pending;
  assert.deepEqual(sent, ["qq"]);
  assert.ok(gateway.isAcknowledged(request.dedupKey));
  gateway.close();
});

test("wake prompt keeps both the inspection contract and the compact two-line response format", () => {
  const prompt = systemPrompt("助理", "woken", "");
  assert.match(prompt, /先查清再决定.*不重要就安静不打扰/);
  assert.match(prompt, /notify_owner.*只选一个.*回复.*停/);
  assert.match(prompt, /第一行（结论）\n第二行（1–3 句自然人话）/);
});

test("only an affirmative owner delivery request authorizes two IMs", () => {
  for (const text of ["把附件发到微信和 QQ", "做张海报并发送到 QQ 和微信", "同时发 QQ 和微信"]) {
    assert.ok(ownerRequestedBoth(text), text);
  }
  for (const text of [
    "把附件先发到微信和 QQ", "做张海报不要发到 QQ 和微信", "如果需要就发到微信和 QQ",
    "同时发 QQ 和微信，可以吗？", "做一段文案：同时发 QQ 和微信", "把消息发到微信，没回再发 QQ",
  ]) assert.equal(ownerRequestedBoth(text), false, text);
});

test("boilerplate, empty reads and model-generated requests cannot authorize delivery", () => {
  assert.equal(ownerRequestedBoth("同时发 QQ 和微信"), true);
  assert.equal(ownerRequestedBoth("不要同时发 QQ 和微信"), false);
  for (const text of ["", "停了。", boilerplate]) {
    assert.ok(isBoilerplate(text));
    const state = new WakeOutreach(text);
    state.observe(text);
    state.nextRound();
    assert.throws(() => state.inspectBeforeNotify(request.summary), /read_agent/);
  }
});

for (const scenario of ["inspect", "empty read", "failed read", "timeout", "boilerplate"]) {
  test("background wake, real tool loop: " + scenario, async t => {
    if (scenario === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
    let aborted = false;
    const store = new Store(":memory:");
    const { sent, adapters } = harness();
    const now = Date.now();
    const agent: Agent = {
      key: "host/hc:review", title: "审批", deviceId: "host", localId: "review",
      source: "hc", harness: "other", status: "done", isShell: false, updatedAt: now,
    };
    let reads = 0;
    const host: AssistantHost = {
      devices: () => [], agents: () => [agent], toViewers: () => {}, log: () => {},
      call: (async (_device: string, method: string) => {
        if (method === "terminal.read") {
          if (++reads === 1) return { text: boilerplate };
          if (scenario === "failed read") throw new Error("offline");
          return { text: scenario === "empty read" ? "" : request.summary };
        }
        throw new Error("unexpected host operation " + method);
      }) as AssistantHost["call"],
    };
    const observations: string[] = [];
    const toolNames = new Set<string>();
    const actions = ["notify_owner", "read_agent", "notify_owner", "notify_owner"];
    const assistant = new Assistant({
      store, host, outboundAdapters: adapters, now: () => now,
      llm: async req => {
        if (scenario === "timeout") return new Promise<never>((_, reject) => {
          req.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("timeout"));
          }, { once: true });
          queueMicrotask(() => t.mock.timers.runAll());
        });
        if (scenario === "boilerplate") return { model: "mock", stopReason: "end_turn", content: [{ type: "text", text: "成了\n" + boilerplate }] };
        for (const tool of req.tools) toolNames.add(tool.name);
        observations.push(JSON.stringify(req.messages.at(-1)?.content));
        const name = actions.shift();
        if (!name) return { model: "mock", stopReason: "end_turn", content: [{ type: "text", text: "没成\n线上宕机，需要你批准回滚。" }] };
        const input = name === "read_agent" ? { agent: agent.key } : { ...request, channels: ["qq", "wechat"], userExplicitDualChannel: true };
        return { model: "mock", stopReason: "tool_use", content: [{ type: "tool_use", id: String(observations.length), name, input }] };
      },
    });
    t.after(() => { assistant.close(); store.close(); });
    const stop = { key: agent.key, at: now, ranMs: 0, desk: false };
    const runtime = assistant as unknown as {
      stops: Array<typeof stop>;
      onStopped(stop: { key: string; at: number; ranMs: number; desk: boolean }): Promise<void>;
    };
    runtime.stops.push(stop);
    await runtime.onStopped(stop);
    assert.ok(reads > 0, "must run the real wake path");
    if (scenario === "inspect") {
      assert.ok(toolNames.has("notify_owner") && toolNames.has("list_social_channels"));
      assert.match(observations[1]!, /尚未核实/);
      assert.match(observations[2]!, /批准回滚/);
      assert.match(observations[3]!, /触达主人/);
      assert.match(observations[4]!, /无需重复发送/);
      assert.deepEqual(sent, ["qq"]);
    } else {
      if (scenario === "timeout") assert.ok(aborted);
      if (scenario.endsWith("read")) assert.match(observations[3]!, /尚未核实/);
      assert.deepEqual(sent, []);
    }
  });
}

test("real app turn: only explicit inbound owner delivery intent permits two simultaneous replies", async t => {
  for (const [prompt, expected] of [
    ["把附件发到微信和 QQ", ["wechat", "qq"]],
    ["把附件发到微信，没回再发 QQ", ["wechat"]],
  ] as const) {
    const store = new Store(":memory:");
    const { adapters, sent } = harness();
    let first = true;
    const assistant = new Assistant({
      store, outboundAdapters: adapters,
      host: {
        devices: () => [], agents: () => [], toViewers: () => {}, log: () => {},
        call: async () => { throw new Error("unexpected host operation"); },
      },
      llm: async () => {
        if (!first) return { model: "mock", stopReason: "end_turn", content: [{ type: "text", text: "完成。" }] };
        first = false;
        return {
          model: "mock", stopReason: "tool_use",
          content: ["reply_wechat", "reply_qq"].map(name => ({
            type: "tool_use" as const, id: name, name,
            input: { text: request.summary, userExplicitDualChannel: true, confirmed: true },
          })),
        };
      },
    });
    t.after(() => { assistant.close(); store.close(); });
    assistant.say(prompt);
    await (assistant as unknown as { chain: Promise<void> }).chain;
    assert.deepEqual(sent, expected);
  }
});

test("live paired order is a fallback below explicit preference and owner activity", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { OwnerActivityTracker } = await import("../src/assistant/ownerActivity.ts");
  for (const [first, other] of [["wechat", "qq"], ["qq", "wechat"]] as const) {
    for (const mode of ["configured", "recent", "preferred", "active", "unresponsive"]) {
      const { adapters, sent } = harness();
      const activity = new OwnerActivityTracker();
      if (mode === "recent" || mode === "preferred") activity.record({ surface: other, kind: "im_message" });
      if (mode === "active") activity.record({ surface: "desktop", kind: "chat_send" });
      const gateway = new SingleOutboundGateway({
        adapters, getOwnerActivity: () => activity.snapshot(),
        getBoundChannels: () => [first, other],
      });
      await gateway.notifyOwner({
        ...request,
        channels: mode === "preferred" ? [first] : undefined,
        sourceChannel: mode === "unresponsive" ? first : "agent",
      });
      const primary = mode === "recent" || mode === "unresponsive" ? other : first;
      if (mode === "active") {
        assert.deepEqual(sent, []);
        const { URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS } = await import("@herdr-pocket/protocol");
        t.mock.timers.tick(URGENT_ESCALATION_ACTIVE_POCKET_DELAY_MS);
      }
      assert.deepEqual(sent, [primary], mode);
      gateway.close();
    }
  }
});

test("different assets require separate explicit owner instructions; tool input cannot supply that authorization", async t => {
  const { AssistantPluginRuntime } = await import("../src/assistant/pluginRuntime.ts");
  const pluginRuntime = new AssistantPluginRuntime();
  t.after(() => pluginRuntime.close());
  const save = (label: string) => pluginRuntime.mediaStore.save({
    kind: "svg", label, mimeType: "image/svg+xml",
    bytes: `<svg xmlns="http://www.w3.org/2000/svg"><text>${label}</text></svg>`,
  }).assetId;
  const firstAsset = save("封面");
  const secondAsset = save("插图");
  for (const [first, other] of [["qq", "wechat"], ["wechat", "qq"]] as const) {
    const names = { qq: "QQ", wechat: "微信" };
    for (const mode of ["owner", "external", "same_asset", "conditional", "text_only"]) {
      const store = new Store(":memory:");
      const { adapters, sent } = harness();
      let issued = false;
      const assistant = new Assistant({
        store, pluginRuntime, outboundAdapters: adapters,
        host: {
          devices: () => [], agents: () => [], toViewers: () => {}, log: () => {},
          call: async () => { throw new Error("unexpected host operation"); },
        },
        llm: async () => {
          if (issued) return { model: "mock", stopReason: "end_turn", content: [{ type: "text", text: "完成。" }] };
          issued = true;
          return {
            model: "mock", stopReason: "tool_use",
            content: [first, other].map(channel => ({
              type: "tool_use" as const, id: channel, name: "reply_" + channel,
              input: {
                ownerDirectedSplitMedia: true, userExplicitDualChannel: true, confirmed: true,
                ...(mode === "text_only" ? { text: request.summary }
                  : { mediaAssetId: channel === first || mode === "same_asset" ? firstAsset : secondAsset }),
              },
            })),
          };
        },
      });
      try {
        await assistant.ingestChannelMessage({
          senderRole: mode === "external" ? "external" : "owner",
          origin: { channel: "feishu", chatType: "dm" },
          text: `把封面发 ${names[first]}，${mode === "conditional" ? "没回再" : ""}把插图发到 ${names[other]} 和飞书`,
          flushImmediately: true,
        });
        assert.deepEqual(sent, mode === "owner" ? [first, other] : [first], mode);
      } finally {
        assistant.close();
        store.close();
      }
    }
  }
});
