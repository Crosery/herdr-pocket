import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as immediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import {
  BOT_AVATAR_IDS,
  computeFeishuIdentitySyncStates,
  type FeishuBotIdentityView,
} from "@herdr-pocket/protocol";
import {
  FEISHU_REQUIRED_EVENTS,
  FeishuBridgeManager,
  decodeFeishuFrame,
  encodeFeishuFrame,
  parseFeishuMessageText,
} from "../src/assistant/feishuBridge.ts";
import type { FeishuConnectorSecret } from "../src/assistant/configstore.ts";
import { parseFeishuInboundContent } from "../src/assistant/feishuRecallAndContent.ts";
import {
  SOCIAL_PHONE_RECALLED_PLACEHOLDER,
  SOCIAL_PHONE_RECALLED_STATUS_TAG,
} from "../src/assistant/feishuRecallLedger.ts";
import { createRelayFeishuScenario } from "../src/assistant/feishuScenarioRoutes.ts";
import { handleSocialProvisionAndFeishuOAuthRoutes } from "../src/assistant/feishuUserOAuthRoutes.ts";
import { ProjectBotStore } from "../src/assistant/projectBotStore.ts";
import { SocialPhoneService } from "../src/assistant/socialPhoneService.ts";
import { SocialProvisioner, buildFeishuQrAddons, FEISHU_QR_ADDONS } from "../src/assistant/socialProvision.ts";

const MOCK_BASE = "https://pocket.example.com";
const OWNER_ID = "ou_owner_fixture";
const PEER_ID = "ou_member_fixture";
const ROOM_ID = "oc_group_fixture";
const DM_ID = "oc_dm_fixture";

function makeReceiveEvent(
  id: string,
  opts: {
    chat?: string;
    from?: string;
    targets?: string[];
    text?: string;
    thread?: string;
    type?: string;
    content?: unknown;
  } = {},
) {
  const chat = opts.chat ?? ROOM_ID;
  const targets = opts.targets ?? ["project"];
  const type = opts.type ?? "text";
  const content =
    opts.content !== undefined
      ? opts.content
      : { text: [...targets.map((_, i) => `@_user_${i + 1}`), opts.text ?? "进展怎样？"].join(" ") };
  return {
    sender: { sender_type: "user", sender_id: { open_id: opts.from ?? OWNER_ID } },
    message: {
      message_id: `om_${id}`,
      chat_id: chat,
      chat_type: chat === DM_ID ? "p2p" : "group",
      message_type: type,
      ...(opts.thread ? { thread_id: opts.thread } : {}),
      mentions: targets.map((b, i) => ({
        id: { open_id: `ou_bot_${b}` },
        key: `@_user_${i + 1}`,
        name: `Bot-${b}`,
      })),
      content: JSON.stringify(content),
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function createFeishuLifeFixture(t: TestContext, ids: string[] = ["project"]) {
  const db = new DatabaseSync(":memory:");
  let logicalTime = Date.UTC(2030, 0, 1);
  const now = () => ++logicalTime;
  const ready = new Map(ids.map((id) => [id, deferred<EventEmitter>()]));
  const acks = new Map<bigint, ReturnType<typeof deferred<ReturnType<typeof decodeFeishuFrame>>>>();
  const sockets = new Map<string, EventEmitter>();
  const answers: Array<{ src: string; to: string; text: string; thread: boolean; id: string }> = [];
  const envelopes: unknown[] = [];
  const approvals: string[] = [];
  const calls: string[] = [];
  let serial = 0;

  const control: {
    arbiter: boolean;
    outcome: Record<string, unknown>;
    gate?: ReturnType<typeof deferred<void>>;
    onAsk?: (idx: number) => Promise<Record<string, unknown>>;
  } = {
    arbiter: false,
    outcome: { outcome: "draft", text: "项目回复" },
  };

  const secrets = new Map<string, FeishuConnectorSecret>(
    ids.map((id) => [
      `conn_${id}`,
      {
        kind: "feishu" as const,
        region: "feishu" as const,
        appId: `cli_fixture_${id.padEnd(4, "0").slice(0, 4)}000000000001`,
        appSecret: "mock-secret",
        botOpenId: `ou_bot_${id}`,
        botName: `Bot-${id}`,
        ownerOpenId: OWNER_ID,
        allowedOpenIds: [PEER_ID],
      },
    ]),
  );
  const appIdOf = (id: string) => secrets.get(`conn_${id}`)!.appId;
  const connectors = ids.map((id) => ({
    id: `conn_${id}`,
    enabled: true,
    kind: "feishu" as const,
    role: "im" as const,
    label: `Bot-${id}`,
    region: "feishu" as const,
  }));
  const projects = ids
    .filter((id) => id !== "main")
    .map((id) => ({ projectId: id, name: `Bot-${id}`, enabled: true, skills: [] as string[] }));

  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    const parsed = new URL(String(url));
    assert.equal(parsed.origin, MOCK_BASE, "must never fetch external URLs");
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const authHeader = (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
    const src = ids.find((id) => [body.AppID, body.app_id, bearer].includes(appIdOf(id)));
    assert.ok(src, `unknown mock app for ${parsed.pathname}`);
    if (parsed.pathname === "/callback/ws/endpoint") {
      return Response.json({ code: 0, data: { URL: `${MOCK_BASE.replace(/^https:/, "wss:")}/${src}` } });
    }
    if (parsed.pathname.endsWith("/tenant_access_token/internal")) {
      return Response.json({ code: 0, tenant_access_token: appIdOf(src) });
    }
    if (parsed.pathname.endsWith("/bot/v3/info")) {
      return Response.json({ code: 0, bot: { open_id: `ou_bot_${src}`, app_name: `Bot-${src}` } });
    }
    if (parsed.pathname.includes("/reactions")) {
      return Response.json({ code: 0, data: { reaction_id: "rx_ok" } });
    }
    if (parsed.pathname.endsWith("/reply") || parsed.pathname.endsWith("/messages")) {
      const to = parsed.pathname.endsWith("/reply") ? parsed.pathname.split("/").at(-2)! : String(body.receive_id ?? "");
      const text = String((JSON.parse(String(body.content ?? "{}")) as { text?: string }).text ?? "");
      const out = { src, to, text, thread: body.reply_in_thread === true, id: `om_out_${answers.length + 1}` };
      answers.push(out);
      return Response.json({ code: 0, msg: "success", data: { message_id: out.id, chat_id: ROOM_ID } });
    }
    throw new Error(`unhandled mock path ${parsed.pathname}`);
  }) as unknown as typeof fetch;

  const webSocketFactory = (url: string) => {
    const socket = new EventEmitter() as EventEmitter & { readyState: number; send: (d: Buffer) => void; terminate: () => void };
    const id = new URL(url).pathname.slice(1);
    socket.readyState = 1;
    socket.send = (data: Buffer) => {
      const frame = decodeFeishuFrame(data);
      if (frame.method === 1) acks.get(frame.seqId)?.resolve(frame);
    };
    socket.terminate = () => { socket.readyState = 3; };
    queueMicrotask(() => {
      socket.emit("open");
      ready.get(id)?.resolve(socket);
    });
    return socket as never;
  };

  const arbiterLlm = async (req: { messages: Array<{ content: string }> }) => {
    const env = JSON.parse(req.messages[0]!.content.split("\n").at(-1)!) as {
      candidates: Array<{ candidateId: string; mentionedDirectly: boolean }>;
    };
    const selected = env.candidates.find((c) => c.mentionedDirectly) ?? env.candidates[0]!;
    return {
      model: "mock",
      stopReason: "end_turn",
      content: [{ type: "text" as const, text: JSON.stringify({ action: "reply", speakerCandidateId: selected.candidateId, confidence: 1 }) }],
    };
  };
  const executorLlm = async (req: { messages: Array<{ content: string }> }) => {
    const env = JSON.parse(req.messages[0]!.content.split("\n").at(-1)!) as { speaker: { displayName: string } };
    calls.push(env.speaker.displayName);
    envelopes.push(env);
    const out = control.onAsk ? await control.onAsk(calls.length) : control.outcome;
    return { model: "mock", stopReason: "end_turn", content: [{ type: "text" as const, text: JSON.stringify(out) }] };
  };

  const assistant = {
    settings: () => ({ customName: "Bot-main" }),
    projectBots: {
      store: {
        getBot: (id: string) => projects.find((p) => p.projectId === id) ?? null,
        listBots: () => projects,
        collaboration: { generation: (id: string) => `gen_${id}` },
      },
      resolveBotLlm: () => executorLlm,
    },
    ingestChannelMessage: async () => {
      calls.push("Bot-main");
      const out = control.onAsk ? await control.onAsk(calls.length) : { text: "主助理回复" };
      return { reply: String(out.text ?? "") };
    },
  };

  let coordinator!: ReturnType<typeof createRelayFeishuScenario>;
  let phone!: SocialPhoneService;
  const bridge = new FeishuBridgeManager({
    getSecret: (id) => secrets.get(id) ?? null,
    saveSecret: (id, s) => { secrets.set(id, { ...s }); },
    webSocketFactory,
    baseUrlOverride: MOCK_BASE,
    fetchImpl: mockFetch,
    interceptInboundEvent: (ctx) => coordinator.handleBridgeInbound(ctx),
    askAssistant: async () => "",
  });

  coordinator = createRelayFeishuScenario({
    store: db as never,
    config: {
      effective: () => ({ view: { connectors: [] }, name: "Bot-main" }),
      getConnectorSecret: (id: string) => secrets.get(id) ?? null,
      setConnectorSecret: (id: string, s: unknown) => { secrets.set(id, s as never); },
    } as never,
    assistant: assistant as never,
    feishuBridge: bridge,
    fetchImpl: mockFetch,
    now,
    socialProvisioner: { cancelByTarget: () => {} } as never,
    getSocialPhone: () => phone,
    resolveArbiterLlm: () => (control.arbiter ? (arbiterLlm as never) : null),
    resolveExecutorLlm: () => executorLlm as never,
    onSocialEscalation: (info) => {
      if (info.approvalId) approvals.push(info.approvalId);
      phone.onFeishuEscalation(info);
    },
  });

  phone = new SocialPhoneService({
    db,
    now,
    getAssistant: () => assistant as never,
    getMainAssistantName: () => "Bot-main",
    getEnrichedConnectors: () => connectors.map((c) => bridge.enrichConnector(c)),
    getFeishuScenario: () => coordinator,
    getBridges: () => ({ feishu: bridge }),
    toViewers: () => {},
  });

  const bindings = Object.fromEntries(
    ids.map((id) => [
      id,
      coordinator.completeProvisionedBinding(`conn_${id}`, {
        kind: "feishu",
        label: `Bot-${id}`,
        note: "",
        credentials: secrets.get(`conn_${id}`)!,
        requestedScopes: ["im:message.group_msg"],
        target:
          id === "main"
            ? { targetKind: "main", scenario: "work_group_oncall" }
            : { targetKind: "project", targetBotId: id, botGenerationUid: `gen_${id}`, scenario: "work_group_oncall" },
      })!,
    ]),
  );

  bridge.sync(connectors);
  for (const id of ids) sockets.set(id, await ready.get(id)!.promise);

  const send = async (id: string, ev: Record<string, unknown>, eventType = "im.message.receive_v1") => {
    const socket = sockets.get(id)!;
    const seqId = BigInt(++serial);
    const payload = Buffer.from(
      JSON.stringify({ schema: "2.0", header: { app_id: appIdOf(id), event_type: eventType, event_id: `evt_${serial}` }, event: ev }),
    );
    const ack = deferred<ReturnType<typeof decodeFeishuFrame>>();
    acks.set(seqId, ack);
    const msgId = String((ev.message as { message_id?: string } | undefined)?.message_id ?? ev.message_id ?? "");
    socket.emit(
      "message",
      encodeFeishuFrame({
        seqId,
        logId: seqId,
        service: 0,
        method: 1,
        headers: [{ key: "type", value: "event" }, { key: "message_id", value: msgId }],
        payloadEncoding: "utf-8",
        payloadType: "json",
        payload,
      }),
    );
    const frame = await ack.promise;
    acks.delete(seqId);
    assert.equal(JSON.parse(frame.payload!.toString()).code, 200);
  };

  const flush = async () => {
    await immediate();
    await coordinator.waitIdle();
    await immediate();
  };

  t.after(async () => {
    control.gate?.resolve();
    await flush();
    coordinator.close();
    bridge.close();
    for (const s of sockets.values()) (s as unknown as { terminate: () => void }).terminate();
    db.close();
  });

  return { db, coordinator, phone, bindings, answers, envelopes, approvals, calls, control, send, flush };
}

test("Feishu required events and QR addons always include im.message.recalled_v1 across all scenarios", () => {
  assert.ok(FEISHU_REQUIRED_EVENTS.includes("im.message.receive_v1"));
  assert.ok(FEISHU_REQUIRED_EVENTS.includes("im.message.recalled_v1"));
  assert.ok(FEISHU_QR_ADDONS.events.items.tenant.includes("im.message.recalled_v1"));
  for (const scenario of ["owner_dm", "work_group_oncall", "multi_bot_war_room", "quiet_observer"] as const) {
    const addons = buildFeishuQrAddons({ scenario });
    assert.ok(addons.events.items.tenant.includes("im.message.recalled_v1"), `missing recall event for ${scenario}`);
  }
});

test("post rich-text link URL preservation (plain & zh_cn) and visible non-text inbox content parsing without fetching", () => {
  const link = "https://pocket.example.com/guide";
  const body = {
    title: "整理材料",
    content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "text", text: "请看  " }, { tag: "a", text: "产品说明", href: link }]],
  };
  for (const payload of [body, { zh_cn: body }]) {
    const parsed = parseFeishuMessageText("post", JSON.stringify(payload), "ou_bot_p", [{ key: "@_user_1", id: { open_id: "ou_bot_p" } }]);
    assert.ok(parsed.text?.includes("产品说明"));
    assert.ok(parsed.text?.includes(link));
  }

  const img = parseFeishuInboundContent("image", JSON.stringify({ image_key: "img_k1" }), "ou_bot_p");
  assert.equal(img.attachments.length, 1);
  assert.equal(img.attachments[0]?.fileKey, "img_k1");
  assert.ok(img.displayText.includes("图片"));
  assert.ok(img.modelText.includes("暂未直接读取"));

  const file = parseFeishuInboundContent("file", JSON.stringify({ file_key: "file_k1", file_name: "需求草案.pdf" }));
  assert.equal(file.attachments.length, 1);
  assert.equal(file.attachments[0]?.name, "需求草案.pdf");
  assert.ok(file.displayText.includes("需求草案.pdf"));

  const postImg = parseFeishuInboundContent("post", JSON.stringify({ content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "img", image_key: "img_k2" }]] }));
  assert.equal(postImg.attachments.length, 1);
  assert.ok(postImg.displayText.length > 0);

  const card = parseFeishuInboundContent("interactive", JSON.stringify({ title: "确认单", elements: [[{ tag: "text", text: "确认交付" }]] }));
  assert.ok(card.displayText.includes("确认单"));
  assert.ok(card.displayText.includes("确认交付"));
});

test("recall during generation aborts outbound send across direct/unconfigured/thread/main/policy paths while preserving unrelated room control", async (t) => {
  const secretText = "这是原始未校对材料";
  const cases: Array<{ target: "project" | "main"; mode: string; group: boolean; thread?: string; policy?: boolean; unrelated?: boolean }> = [
    { target: "project", mode: "unconfigured", group: true },
    { target: "project", mode: "direct", group: false },
    { target: "main", mode: "main-dm", group: false },
    { target: "main", mode: "main-group", group: true },
    { target: "project", mode: "thread", group: true, thread: "omt_disc" },
    { target: "project", mode: "policy", group: true, policy: true },
    { target: "project", mode: "scope-control", group: true, unrelated: true },
  ];

  for (const c of cases) {
    const f = await createFeishuLifeFixture(t, [c.target]);
    if (c.policy) {
      f.coordinator.store.upsertRoomPolicy({
        bindingId: f.bindings[c.target]!.bindingId,
        roomId: ROOM_ID,
        scenario: "work_group_oncall",
        enabled: true,
        pureLlmEnabled: true,
        allowBotToBotInThread: false,
        cooldownMs: 0,
      });
      f.control.arbiter = true;
    }
    const chat = c.group ? ROOM_ID : DM_ID;
    const ev = makeReceiveEvent("req", { chat, targets: c.group ? [c.target] : [], text: secretText, thread: c.thread });
    f.control.gate = deferred<void>();
    f.control.onAsk = async (idx) => {
      if (idx === 1) await f.control.gate!.promise;
      return { outcome: "draft", text: idx === 1 ? "对原始材料的反馈" : "收到新的问题" };
    };
    await f.send(c.target, ev);
    for (let i = 0; i < 24 && f.calls.length === 0; i += 1) await immediate();
    assert.equal(f.calls.length, 1, `${c.mode}: generation must have started`);

    await f.send(
      c.target,
      { message_id: "om_req", chat_id: c.unrelated ? "oc_other_room" : chat, recall_time: String(Date.now()), recall_type: "message_owner" },
      "im.message.recalled_v1",
    );
    await immediate();
    f.control.gate.resolve();
    await f.flush();

    assert.equal(f.answers.length, c.unrelated ? 1 : 0, `${c.mode}: unexpected outbound count`);
    const visible = JSON.stringify(f.phone.getState().threads).includes(secretText);
    assert.equal(visible, Boolean(c.unrelated), `${c.mode}: recalled original text visibility mismatch`);

    // Redelivery must never trigger a second reply or resurrect redacted content.
    await f.send(c.target, ev);
    await f.flush();
    assert.equal(f.answers.length, c.unrelated ? 1 : 0, `${c.mode}: redelivery must not send`);

    // Subsequent unrelated message still works without stale recalled context.
    await f.send(c.target, makeReceiveEvent("next", { chat, targets: c.group ? [c.target] : [], thread: c.thread, text: "请只处理新版材料" }));
    await f.flush();
    assert.ok(f.answers.some((a) => a.to === "om_next" || a.text === "收到新的问题"), `${c.mode}: next message should reply`);
    if (!c.unrelated && f.envelopes[1]) {
      assert.equal(JSON.stringify(f.envelopes[1]).includes(secretText), false, `${c.mode}: stale recalled text leaked into next envelope`);
    }
  }
});

test("recall-before, recall-after (preserving sent reply), approval-after-recall, links & non-text visible inbox end-to-end", async (t) => {
  const secretText = "待撤回原文";
  // 1) recall-before: out-of-order recall arrives first -> original arrival stays silent & never exposes text.
  {
    const f = await createFeishuLifeFixture(t, ["project"]);
    const ev = makeReceiveEvent("early", { text: secretText });
    await f.send("project", { message_id: "om_early", chat_id: ROOM_ID, recall_type: "message_owner" }, "im.message.recalled_v1");
    await f.flush();
    await f.send("project", ev);
    await f.flush();
    assert.equal(f.answers.length, 0);
    assert.equal(JSON.stringify(f.phone.getState().threads).includes(secretText), false);
    // Redelivery still 0
    await f.send("project", ev);
    await f.flush();
    assert.equal(f.answers.length, 0);
  }

  // 2) recall-after: sent historical reply stays honestly `sent`, while original inbound is redacted.
  {
    const f = await createFeishuLifeFixture(t, ["project"]);
    await f.send("project", makeReceiveEvent("late", { text: secretText }));
    await f.flush();
    assert.equal(f.answers.length, 1);
    await f.send("project", { message_id: "om_late", chat_id: ROOM_ID, recall_type: "message_owner" }, "im.message.recalled_v1");
    await f.flush();
    const threads = f.phone.getState().threads;
    assert.equal(JSON.stringify(threads).includes(secretText), false);
    const msgs = threads[0]!.messages;
    assert.equal(msgs.find((m) => m.senderKind === "external")?.text, SOCIAL_PHONE_RECALLED_PLACEHOLDER);
    assert.equal(msgs.find((m) => m.senderKind === "external")?.statusTag, SOCIAL_PHONE_RECALLED_STATUS_TAG);
    assert.equal(msgs.find((m) => m.senderKind === "assistant")?.deliveryState, "sent");
  }

  // 3) approval-after-recall: pending approval disappears from unresolved list and approving rejects with 0 sends.
  {
    const f = await createFeishuLifeFixture(t, ["project"]);
    f.coordinator.store.upsertRoomPolicy({
      bindingId: f.bindings.project!.bindingId,
      roomId: ROOM_ID,
      scenario: "work_group_oncall",
      enabled: true,
      pureLlmEnabled: true,
      allowBotToBotInThread: false,
      cooldownMs: 0,
    });
    f.control.arbiter = true;
    f.control.outcome = { outcome: "needs_approval", text: "外部承诺草稿", approvalReason: "need_owner_confirmation" };
    await f.send("project", makeReceiveEvent("apr", { text: secretText }));
    await f.flush();
    assert.equal(f.approvals.length, 1);
    await f.send("project", { message_id: "om_apr", chat_id: ROOM_ID, recall_type: "message_owner" }, "im.message.recalled_v1");
    await f.flush();
    assert.equal(f.phone.getState().approvals.filter((a) => !a.resolved).length, 0);
    await assert.rejects(() => f.phone.resolveApproval({ approvalId: f.approvals[0]!, action: "approve" }), /已撤回/);
    assert.equal(f.answers.length, 0);
  }

  // 4) Non-text inbox visibility (image, file, img-only post, interactive) + link preservation end-to-end.
  {
    const f = await createFeishuLifeFixture(t, ["project"]);
    const link = "https://pocket.example.com/guide";
    await f.send("project", makeReceiveEvent("l1", { type: "post", content: { zh_cn: { title: "说明", content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "a", text: "产品说明", href: link }]] } } }));
    await f.send("project", makeReceiveEvent("i1", { type: "image", content: { image_key: "img_1" } }));
    await f.send("project", makeReceiveEvent("f1", { type: "file", content: { file_key: "file_1", file_name: "需求草案.pdf" } }));
    await f.send("project", makeReceiveEvent("p1", { type: "post", content: { content: [[{ tag: "at", user_id: "@_user_1" }, { tag: "img", image_key: "img_2" }]] } }));
    await f.send("project", makeReceiveEvent("c1", { type: "interactive", content: { title: "确认单", elements: [[{ tag: "text", text: "确认交付" }]] } }));
    await f.flush();
    const extMsgs = f.phone.getState().threads.flatMap((th) => th.messages).filter((m) => m.senderKind === "external");
    assert.equal(extMsgs.length, 5);
    assert.ok(extMsgs[0]!.text.includes(link));
    assert.equal(extMsgs[1]!.attachments?.length, 1);
    assert.equal(extMsgs[2]!.attachments?.[0]?.name, "需求草案.pdf");
    assert.equal(extMsgs[3]!.attachments?.length, 1);
    assert.ok(extMsgs[4]!.text.includes("确认交付"));
  }
});

test("T-29 backend identity lifecycle: revoke tombstone blocks resurrection, deleted/reborn project bot revokes stale binding, avatar drift & fetch-fail & absent remote name & single-main generic QR", async (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  let clock = Date.UTC(2030, 0, 1);
  const now = () => ++clock;
  const projects = new ProjectBotStore(db, { now });
  const alpha = projects.createBot({ projectId: "alpha", name: "伙伴alpha", avatarId: BOT_AVATAR_IDS[1], repoPath: "/workspace/alpha" });
  const settings = { customName: "主助理星云", avatarId: BOT_AVATAR_IDS[0] };
  const connectors: Array<{ id: string; enabled: boolean; kind: "feishu"; label: string; botName: string }> = [];
  const secrets = new Map<string, { kind: "feishu"; region: "feishu"; appId: string; appSecret: string; botName?: string }>();
  const remoteProfiles = new Map<string, { app_name?: string; avatar_url?: string }>();
  const imageCache = new Map<string, string>();
  const disconnected: string[] = [];

  const mockFetch = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url);
    if (u.includes("/oauth/v1/app/registration")) {
      assert.equal(new URLSearchParams(String(init?.body ?? "")).get("action"), "begin");
      return Response.json({ device_code: `dc_${now()}`, verification_uri_complete: "https://open.feishu.cn/fixture" });
    }
    const body = imageCache.get(u);
    return { ok: body !== undefined, arrayBuffer: async () => Buffer.from(body ?? "") };
  }) as unknown as typeof fetch;

  const provisioner = new SocialProvisioner({ now, onConnected: async () => { throw new Error("no live login"); }, fetchImpl: mockFetch });
  t.after(() => provisioner.close());

  const feishuBridge = {
    disconnectConnector: (cid: string) => { disconnected.push(cid); },
    getApiClient: (cid: string) => {
      const p = remoteProfiles.get(cid);
      if (!p) return null;
      return {
        getBotInfo: async () => ({
          openId: `ou_${cid}`,
          appName: p.app_name ?? "",
          activateStatus: 2,
          ...(p.avatar_url ? { avatarUrl: p.avatar_url } : {}),
        }),
      };
    },
  };

  const makeCoordinator = () =>
    createRelayFeishuScenario({
      store: db as never,
      config: {
        effective: () => ({ name: "默认名称", view: { name: "默认名称", connectors } }),
        getConnectorSecret: (id: string) => secrets.get(id) ?? null,
        setConnectorSecret: (id: string, s: unknown) => { secrets.set(id, s as never); },
      } as never,
      assistant: {
        settings: () => settings,
        updateSettings: (patch: Partial<typeof settings>) => Object.assign(settings, patch),
        projectBots: { store: projects },
      } as never,
      feishuBridge: feishuBridge as never,
      socialProvisioner: provisioner,
      resolveArbiterLlm: () => null,
      fetchImpl: mockFetch,
      now,
    });

  let coord = makeCoordinator();
  t.after(() => coord.close());

  // 1) Generic /v1/assistant/social/provision/start with `{ platform: "feishu" }` uses real main assistant name AND shares single-main pending scope.
  let genericAttempt: { id: string; qrUrl?: string; status: string } | null = null;
  await handleSocialProvisionAndFeishuOAuthRoutes({
    req: { method: "POST" } as never,
    res: {} as never,
    path: "/v1/assistant/social/provision/start",
    actorName: "owner",
    socialProvisioner: provisioner,
    feishuUserOAuth: {} as never,
    feishuScenario: coord,
    readJson: async () => ({ platform: "feishu" }),
    sendJson: (_res, status, body) => { assert.equal(status, 200); genericAttempt = body as never; },
    sendError: () => assert.fail("unexpected error"),
  });
  assert.equal(new URL(genericAttempt!.qrUrl!).searchParams.get("name"), "主助理星云");
  const dedicated = await coord.beginProvision({ targetKind: "main" });
  assert.notEqual(provisioner.poll(genericAttempt!.id)?.status, "pending", "dedicated main scan must supersede generic main scan");
  assert.equal(provisioner.poll(dedicated.id)?.status, "pending");
  provisioner.cancel(dedicated.id);

  // 2) Install main + alpha bindings with initial avatar URLs.
  const mainUrl1 = `${MOCK_BASE}/img/main-1`;
  const alphaUrl1 = `${MOCK_BASE}/img/alpha-1`;
  imageCache.set(mainUrl1, "main-bytes-v1");
  imageCache.set(alphaUrl1, "alpha-bytes-v1");
  remoteProfiles.set("conn_main", { app_name: settings.customName, avatar_url: mainUrl1 });
  remoteProfiles.set("conn_alpha", { app_name: alpha.name, avatar_url: alphaUrl1 });
  secrets.set("conn_main", { kind: "feishu", region: "feishu", appId: "cli_main_000000000001", appSecret: "s", botName: settings.customName });
  secrets.set("conn_alpha", { kind: "feishu", region: "feishu", appId: "cli_alpha000000000001", appSecret: "s", botName: alpha.name });
  connectors.push(
    { id: "conn_main", enabled: true, kind: "feishu", label: settings.customName, botName: settings.customName },
    { id: "conn_alpha", enabled: true, kind: "feishu", label: alpha.name, botName: alpha.name },
  );

  const mainBind = coord.completeProvisionedBinding("conn_main", {
    kind: "feishu", label: settings.customName, note: "", credentials: secrets.get("conn_main")!, feishuAvatarUrl: mainUrl1,
    target: { targetKind: "main", scenario: "owner_dm" },
  })!;
  const alphaBind = coord.completeProvisionedBinding("conn_alpha", {
    kind: "feishu", label: alpha.name, note: "", credentials: secrets.get("conn_alpha")!, feishuAvatarUrl: alphaUrl1,
    target: { targetKind: "project", targetBotId: "alpha", botGenerationUid: projects.collaboration.generation("alpha")!, scenario: "owner_dm" },
  })!;

  // First probe captures baseline avatar & fingerprint.
  const firstAlpha = (await coord.syncBinding(alphaBind.bindingId, "probe", "owner")).binding;
  assert.equal(firstAlpha.assistantAvatarId, BOT_AVATAR_IDS[1]);
  assert.ok(coord.store.getBinding(alphaBind.bindingId)?.feishuAvatarFingerprint);

  // Local avatar change -> avatar_drift (never in_sync).
  projects.updateBot("alpha", { avatarId: BOT_AVATAR_IDS[3] });
  const afterLocal = coord.listBindingsAndPolicies().bindings.find((b) => b.bindingId === alphaBind.bindingId)!;
  assert.equal(afterLocal.assistantAvatarId, BOT_AVATAR_IDS[3]);
  assert.ok(afterLocal.syncStates.includes("avatar_drift"));
  assert.ok(!afterLocal.syncStates.includes("in_sync"));

  // Remote image change on main (without local change!) -> avatar_drift.
  await coord.syncBinding(mainBind.bindingId, "probe", "owner");
  const mainUrl2 = `${MOCK_BASE}/img/main-2`;
  imageCache.set(mainUrl2, "main-bytes-v2-different");
  remoteProfiles.set("conn_main", { app_name: settings.customName, avatar_url: mainUrl2 });
  const afterRemote = (await coord.syncBinding(mainBind.bindingId, "probe", "owner")).binding;
  assert.ok(afterRemote.syncStates.includes("avatar_drift"));

  // Avatar fetch failure -> clears old fingerprint and reports `unknown` (never in_sync).
  remoteProfiles.set("conn_main", { app_name: settings.customName, avatar_url: `${MOCK_BASE}/img/unavailable` });
  const afterFail = (await coord.syncBinding(mainBind.bindingId, "probe", "owner")).binding;
  assert.equal(coord.store.getBinding(mainBind.bindingId)?.feishuAvatarFingerprint, undefined);
  assert.ok(afterFail.syncStates.includes("unknown"));

  // Absent remote `app_name` -> never overwrites local name with cached name and never claims `in_sync`.
  projects.updateBot("alpha", { name: "本地最新名字" });
  remoteProfiles.set("conn_alpha", { avatar_url: alphaUrl1 });
  const absentRes = await coord.syncBinding(alphaBind.bindingId, "pull_to_assistant", "owner");
  assert.equal(projects.getBot("alpha")?.name, "本地最新名字");
  assert.equal(absentRes.updatedAssistant, undefined);
  assert.ok(!absentRes.binding.syncStates.includes("in_sync"));

  // Reboot persists avatar unknown/drift honestly.
  coord.close();
  coord = makeCoordinator();
  assert.ok(coord.listBindingsAndPolicies().bindings.every((b: FeishuBotIdentityView) => !b.syncStates.includes("in_sync")));

  // 3) Revoking alpha never resurrects it as a duplicate `main` on re-read or restart!
  coord.revokeBinding(alphaBind.bindingId);
  assert.ok(disconnected.includes("conn_alpha"));
  assert.equal(coord.listBindingsAndPolicies().bindings.filter((b) => b.connectorId === "conn_alpha").length, 0);
  coord.close();
  coord = makeCoordinator();
  const afterReboot = coord.listBindingsAndPolicies().bindings;
  assert.equal(afterReboot.filter((b) => b.connectorId === "conn_alpha").length, 0);
  assert.equal(afterReboot.filter((b) => b.targetKind === "main").length, 1);

  // 4) Deleting a project bot auto-revokes its binding, and recreating with same explicit projectId never inherits it!
  const beta = projects.createBot({ projectId: "beta", name: "设计评审", repoPath: "/workspace/beta" });
  const gen1 = projects.collaboration.generation(beta.projectId)!;
  secrets.set("conn_beta", { kind: "feishu", region: "feishu", appId: "cli_beta_000000000001", appSecret: "s", botName: "设计评审" });
  connectors.push({ id: "conn_beta", enabled: true, kind: "feishu", label: "设计评审", botName: "设计评审" });
  const betaBind = coord.completeProvisionedBinding("conn_beta", {
    kind: "feishu", label: "设计评审", note: "", credentials: secrets.get("conn_beta")!,
    target: { targetKind: "project", targetBotId: "beta", botGenerationUid: gen1, scenario: "owner_dm" },
  })!;
  assert.ok(projects.deleteBot("beta"));
  assert.equal(coord.listBindingsAndPolicies().bindings.some((b) => b.bindingId === betaBind.bindingId), false);
  projects.createBot({ projectId: "beta", name: "新建的设计助理", repoPath: "/workspace/beta2" });
  coord.close();
  coord = makeCoordinator();
  assert.equal(coord.listBindingsAndPolicies().bindings.some((b) => b.botId === "beta"), false);
  assert.equal(projects.getBot("beta")?.name, "新建的设计助理");

  // Direct protocol unit check for baseline avatar drift comparison.
  assert.ok(
    computeFeishuIdentitySyncStates({
      assistantName: "伙伴",
      feishuName: "伙伴",
      assistantAvatarId: "shiba-dev",
      baselineAssistantAvatarId: "xiaoyang-color",
      feishuAvatarUrl: mainUrl1,
      feishuAvatarFingerprint: "fp1",
      baselineFeishuAvatarFingerprint: "fp1",
      groupMsgCapability: "full",
      defaultScenario: "owner_dm",
      pureLlmReplyEnabled: false,
      botToBotThreadEnabled: false,
      lastProbedAt: 1,
    }).includes("avatar_drift"),
  );
});
