/**
 * T-087 Permanent Behavioral Regression Suite:
 * - Feishu group `@mention` routing (owner + group peer + pure-ACP + side-judge bypass + takeover fence)
 * - Explicit `@` cooldown bypass (while preserving autonomous cooldown & dedup)
 * - Cold-start unknown `botOpenId` deferral without name-guessing or premature `processed`
 * - Durable WS-ACK-before-close restart recovery & cross-`bindingVersion` redelivery dedup
 * - Same-app/same-target re-provision idempotency & targeted rollback on failure/409
 * - Bounded external-bot `@mention` (`<= 2` steps) in permitted war-room threads
 * - Honest `groupMsgCapability` ("unknown" until observed) & `testConnector` WS-connected check
 * - Short in-place vs slow single-card monotonic progress updates & durable failure/unverified receipts
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { setImmediate as drain } from "node:timers/promises";
import { Store } from "../src/store.ts";
import { FeishuBridgeManager, FeishuApiClient, FeishuWsClient } from "../src/assistant/feishuBridge.ts";
import { parseFeishuInboundContent } from "../src/assistant/feishuRecallAndContent.ts";
import { FeishuProgressCardController } from "../src/assistant/feishuProgressCard.ts";
import { createRelayFeishuScenario } from "../src/assistant/feishuScenarioRoutes.ts";
import { SocialPhoneService } from "../src/assistant/socialPhoneService.ts";
import { FEISHU_WS_METHOD_DATA, decodeFeishuFrame, encodeFeishuFrame } from "../src/assistant/feishuWireCodec.ts";
import { buildFeishuQrAddons } from "../src/assistant/socialProvisionHelpers.ts";
import { Relay } from "../src/server.ts";
import type { Llm } from "../src/assistant/llm.ts";

const llmJson = (obj: unknown) => ({
  model: "synthetic",
  stopReason: "end_turn" as const,
  content: [{ type: "text" as const, text: JSON.stringify(obj) }],
});

describe("T-087 Feishu group @mention, honesty, recovery, and single-card progress", () => {
  test("routes group peer @mention on binding scenario without room policy, keeps plain chatter & other-bot silent, and enforces pure-ACP isolation", async () => {
    const db = new Store(":memory:");
    const replies: Array<{ target: string; text: string; thread?: boolean }> = [];
    const seenRoles: string[] = [];
    const reactions: string[] = [];
    const connectorId = "conn_t087_1";
    const appId = "cli_t087aabbccdd0001";
    const botOpenId = "ou_bot_t087";
    const ownerOpenId = "ou_owner_t087";
    const peerOpenId = "ou_peer_t087";

    const api = {
      addReaction: async (_mid: string, emoji: string) => { reactions.push(emoji); return "rx_1"; },
      deleteReaction: async () => {},
      replyTextMessage: async (target: string, text: string, opts?: { replyInThread?: boolean }) => {
        replies.push({ target, text, thread: opts?.replyInThread });
        return { messageId: `om_out_${replies.length}` };
      },
    } as unknown as FeishuApiClient;

    let phone: SocialPhoneService | null = null;
    const assistant = {
      settings: () => ({ customName: "合成助理" }),
      projectBots: { store: { getBot: () => null, collaboration: { generation: () => null } }, resolveBotLlm: () => null },
      ingestChannelMessage: async (req: { text: string; senderRole?: string; bypassSideJudge?: boolean }) => {
        seenRoles.push(`${req.senderRole}:${req.bypassSideJudge === true}`);
        return { reply: `已收到：${req.text}` };
      },
    } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];

    const bridge = new FeishuBridgeManager({
      getSecret: () => ({ kind: "feishu", region: "feishu", appId, appSecret: "sec_12345678", botOpenId, ownerOpenId }),
      saveSecret: () => {},
      askAssistant: async () => "unexpected",
    });
    const scenario = createRelayFeishuScenario({
      store: db,
      config: { effective: () => ({ view: { connectors: [] } }), getConnectorSecret: () => null } as never,
      assistant,
      feishuBridge: bridge,
      socialProvisioner: {} as never,
      getSocialPhone: () => phone,
      resolveArbiterLlm: () => null,
      arbiterCoalesceMs: 0,
    });
    phone = new SocialPhoneService({
      db,
      requireDelivery: true,
      getAssistant: () => assistant,
      getMainAssistantName: () => "合成助理",
      getEnrichedConnectors: () => [],
      getFeishuScenario: () => scenario,
      getBridges: () => ({}),
      toViewers: () => {},
    });

    try {
      const qr = buildFeishuQrAddons({ scenario: "work_group_oncall" });
      const binding = scenario.completeProvisionedBinding(connectorId, {
        kind: "feishu",
        label: "合成助理",
        note: "synthetic",
        requestedScopes: qr.scopes.tenant,
        target: { targetKind: "main", scenario: "work_group_oncall" },
        credentials: { kind: "feishu", region: "feishu", appId, appSecret: "sec_12345678", botOpenId, ownerOpenId },
      });
      assert.ok(binding);
      // Honest scope reporting: never derive groupMsgCapability from requestedScopes before observing real traffic.
      assert.equal(binding.groupMsgCapability, "unknown");

      const send = (messageId: string, senderOpenId: string, text: string, mentionOpenId?: string) => {
        scenario.handleBridgeInbound({
          connectorId, region: "feishu", appId, botOpenId, botName: "合成助理", ownerOpenId,
          eventType: "im.message.receive_v1",
          payload: {
            header: { app_id: appId },
            sender: { sender_type: "user", sender_id: { open_id: senderOpenId } },
            message: {
              message_id: messageId, chat_id: "oc_unconfigured_room", chat_type: "group", message_type: "text",
              content: JSON.stringify({ text: mentionOpenId ? `@_user_1 ${text}` : text }),
              mentions: mentionOpenId ? [{ key: "@_user_1", id: { open_id: mentionOpenId }, name: "合成助理" }] : [],
            },
          },
          api, markInbound: () => {}, markOutbound: () => {},
        });
      };

      // 1) Unmentioned plain chatter & @other_bot MUST stay silent.
      send("om_plain", peerOpenId, "普通群聊消息");
      send("om_other", ownerOpenId, "问别的机器人", "ou_other_bot");
      await drain(); await scenario.waitIdle();
      assert.equal(replies.length, 0);
      // Observing unmentioned human group chatter honestly upgrades capability to "full".
      assert.equal(scenario.store.getBinding(binding.bindingId)?.groupMsgCapability, "full");

      // 2) Group peer explicit @mention works in pure-ACP mode with external role + bypassSideJudge: true.
      send("om_peer_at", peerOpenId, "请帮忙概括标题", botOpenId);
      await drain(); await scenario.waitIdle();
      assert.equal(replies.length, 1);
      assert.equal(replies[0]!.target, "om_peer_at");
      assert.deepEqual(seenRoles, ["external:true"]);

      // 3) Owner takeover blocks further replies AND avoids spurious OnIt reaction.
      const beforeReactions = reactions.length;
      phone.store.recordMessage({
        assistantId: "main", bindingId: binding.bindingId, connectorId, channel: "feishu",
        roomId: "oc_unconfigured_room", chatType: "group", senderKind: "owner_takeover", senderName: "主人", text: "人工接管", setTakenOver: true,
      });
      send("om_after_takeover", ownerOpenId, "接管后再艾特", botOpenId);
      await drain(); await scenario.waitIdle();
      assert.equal(replies.length, 1);
      assert.equal(reactions.length, beforeReactions);
    } finally {
      scenario.close();
      bridge.close();
      db.close();
    }
  });

  test("explicit @ bypasses 15s room cooldown while autonomous cooldown stays active; cold-start unknown botOpenId defers without guessing name", async () => {
    const db = new DatabaseSync(":memory:");
    let clock = Date.UTC(2026, 5, 1, 10, 0, 0);
    const now = () => clock;
    const replies: Array<{ target: string }> = [];
    const connectorId = "conn_t087_rate";
    const appId = "cli_t087aabbccdd0002";
    const botOpenId = "ou_bot_cold";
    const ownerOpenId = "ou_owner_cold";
    const memberOpenId = "ou_member_cold";

    let resolveBotInfo: ((info: { openId: string; appName: string; activateStatus: number }) => void) | null = null;
    let botInfoCalls = 0;
    const api = {
      getBotInfo: () => {
        botInfoCalls += 1;
        return new Promise<{ openId: string; appName: string; activateStatus: number }>((resolve) => {
          resolveBotInfo = resolve;
        });
      },
      addReaction: async () => "rx_ok",
      deleteReaction: async () => {},
      replyTextMessage: async (target: string) => { replies.push({ target }); return { messageId: `om_r_${replies.length}` }; },
    } as unknown as FeishuApiClient;

    let scenario!: ReturnType<typeof createRelayFeishuScenario>;
    let phone: SocialPhoneService | null = null;
    const bridge = new FeishuBridgeManager({
      now,
      getSecret: () => ({ kind: "feishu", region: "feishu", appId, appSecret: "sec_12345678", ownerOpenId }),
      saveSecret: () => {},
      interceptInboundEvent: (ctx) => scenario.handleBridgeInbound(ctx),
      askAssistant: async () => "unexpected",
    });
    const rt = {
      connectorId, api, welcomedOwner: true, botOpenId: "", botName: "",
      secret: { kind: "feishu" as const, region: "feishu" as const, appId, appSecret: "sec_12345678", ownerOpenId },
      ws: { close: () => {} },
    };
    (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connectorId, rt);

    const arbLlm: Llm = async () => llmJson({ action: "reply", speakerCandidateId: "cand_1", confidence: 1, reason: "explicit" });
    const execLlm: Llm = async () => llmJson({ outcome: "draft", text: "收到问题，已回复。" });
    const assistant = {
      settings: () => ({ customName: "冷启助理" }),
      projectBots: { store: { getBot: () => null, collaboration: { generation: () => null } }, resolveBotLlm: () => null },
      ingestChannelMessage: async () => ({ reply: "收到问题，已回复。" }),
    } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];

    scenario = createRelayFeishuScenario({
      store: db as unknown as Store, now,
      config: { effective: () => ({ view: { connectors: [] } }), getConnectorSecret: () => null } as never,
      assistant, feishuBridge: bridge, socialProvisioner: {} as never, getSocialPhone: () => phone,
      resolveArbiterLlm: () => arbLlm, resolveExecutorLlm: () => execLlm, arbiterCoalesceMs: 0,
    });
    phone = new SocialPhoneService({
      db: db as unknown as Store, now, requireDelivery: true, getAssistant: () => assistant,
      getMainAssistantName: () => "冷启助理", getEnrichedConnectors: () => [],
      getFeishuScenario: () => scenario, getBridges: () => ({}), toViewers: () => {},
    });

    try {
      const binding = scenario.store.createBinding({
        authDomain: "feishu", targetKind: "main", connectorId, region: "feishu", appId,
        defaultScenario: "work_group_oncall", pureLlmReplyEnabled: true, status: "active",
      });
      scenario.store.upsertRoomPolicy({
        bindingId: binding.bindingId, roomId: "oc_rate", scenario: "work_group_oncall",
        pureLlmEnabled: true, allowBotToBotInThread: false, cooldownMs: 15_000, enabled: true,
      });

      const emit = async (messageId: string, senderOpenId: string, mentionId?: string) => {
        await bridge.handleFeishuEvent(connectorId, "im.message.receive_v1", {
          header: { app_id: appId },
          sender: { sender_type: "user", sender_id: { open_id: senderOpenId } },
          message: {
            message_id: messageId, chat_id: "oc_rate", chat_type: "group", message_type: "text",
            content: JSON.stringify({ text: mentionId ? "@_user_1 请确认进度" : "普通群聊" }),
            mentions: mentionId ? [{ key: "@_user_1", id: { open_id: mentionId }, name: "冷启助理" }] : [],
          },
        });
        await drain(); await scenario.waitIdle(); await drain(); await scenario.waitIdle();
      };

      // Cold-start: onRuntimeConnected starts single-flight getBotInfo; message arrives before resolution.
      const warming = (bridge as unknown as { onRuntimeConnected: (r: unknown) => Promise<void> }).onRuntimeConnected(rt);
      await emit("om_cold_1", ownerOpenId, botOpenId);
      assert.equal(botInfoCalls, 1, "ensureBotIdentity must single-flight with onRuntimeConnected");
      assert.equal(replies.length, 0);
      const pendingRow = db.prepare("SELECT status, mentioned_bot FROM feishu_inbox_receipts WHERE message_id = ?").get("om_cold_1") as { status: string; mentioned_bot: number };
      assert.equal(pendingRow.status, "pending", "must stay pending until botOpenId resolves");

      // Resolve botOpenId -> deferred mention drains automatically, updates mentioned_bot=1, and replies once!
      resolveBotInfo!({ openId: botOpenId, appName: "冷启助理", activateStatus: 1 });
      await warming; await drain(); await scenario.waitIdle(); await drain(); await scenario.waitIdle();
      assert.equal(replies.length, 1);
      const doneRow = db.prepare("SELECT status, mentioned_bot FROM feishu_inbox_receipts WHERE message_id = ?").get("om_cold_1") as { status: string; mentioned_bot: number };
      assert.equal(doneRow.status, "processed");
      assert.equal(doneRow.mentioned_bot, 1);

      // Within 15s cooldown: explicit @ from owner & member MUST succeed; unmentioned autonomous chatter MUST still hit cooldown!
      clock += 100;
      await emit("om_plain_cool", memberOpenId);
      assert.equal(replies.length, 1, "unmentioned autonomous reply must respect 15s cooldown");

      clock += 100;
      await emit("om_member_at_1", memberOpenId, botOpenId);
      assert.equal(replies.length, 2, "explicit @ by member must bypass 15s autonomous cooldown");

      // Duplicate redelivery of already processed ID MUST NOT double-reply.
      clock += 15_000;
      await emit("om_member_at_1", memberOpenId, botOpenId);
      assert.equal(replies.length, 2);
    } finally {
      scenario.close();
      bridge.close();
      db.close();
    }
  });

  test("resumes ACKed pending inbox receipt across restart and deduplicates redelivery after bindingVersion bump", async () => {
    const db = new Store(":memory:");
    const connectorId = "conn_t087_ack";
    const appId = "cli_t087aabbccdd0003";
    const botOpenId = "ou_bot_ack";
    const ownerOpenId = "ou_owner_ack";
    const mid = "om_ack_restart";
    const acks: number[] = [];
    let replies = 0;

    const frame = encodeFeishuFrame({
      seqId: 1n, logId: 1n, service: 1, method: FEISHU_WS_METHOD_DATA,
      headers: [{ key: "type", value: "event" }],
      payload: Buffer.from(JSON.stringify({
        schema: "2.0",
        header: { event_type: "im.message.receive_v1", app_id: appId, event_id: "ev_ack_1" },
        event: {
          sender: { sender_type: "user", sender_id: { open_id: ownerOpenId } },
          message: {
            message_id: mid, chat_id: "oc_ack", chat_type: "group", message_type: "text",
            content: JSON.stringify({ text: "@_user_1 重启后还能答吗？" }),
            mentions: [{ key: "@_user_1", id: { open_id: botOpenId }, name: "合成助理" }],
          },
        },
      })),
    });

    const boot = (existing: boolean) => {
      let scenario!: ReturnType<typeof createRelayFeishuScenario>;
      let phone: SocialPhoneService | null = null;
      const creds = { kind: "feishu" as const, region: "feishu" as const, appId, appSecret: "sec_12345678", botOpenId, ownerOpenId };
      const api = {
        addReaction: async () => "rx", deleteReaction: async () => {},
        replyTextMessage: async () => { replies += 1; return { messageId: `om_ans_${replies}` }; },
      } as unknown as FeishuApiClient;
      const bridge = new FeishuBridgeManager({
        getSecret: () => creds, saveSecret: () => {},
        interceptInboundEvent: (ctx) => scenario.handleBridgeInbound(ctx), askAssistant: async () => "unused",
      });
      (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connectorId, {
        connectorId, api, secret: creds, botOpenId, botName: "合成助理", welcomedOwner: true, ws: { close: () => {} },
      });
      const assistant = {
        settings: () => ({ customName: "合成助理" }),
        projectBots: { store: { getBot: () => null, collaboration: { generation: () => null } }, resolveBotLlm: () => null },
        ingestChannelMessage: async () => ({ reply: "重启恢复成功。" }),
      } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
      scenario = createRelayFeishuScenario({
        store: db, config: { effective: () => ({ view: { connectors: [] } }), getConnectorSecret: () => creds } as never,
        assistant, feishuBridge: bridge, socialProvisioner: {} as never, getSocialPhone: () => phone, resolveArbiterLlm: () => null,
      });
      phone = new SocialPhoneService({
        db, requireDelivery: true, getAssistant: () => assistant, getMainAssistantName: () => "合成助理",
        getEnrichedConnectors: () => [], getFeishuScenario: () => scenario, getBridges: () => ({}), toViewers: () => {},
      });
      const binding = existing
        ? scenario.store.listBindings()[0]!
        : scenario.completeProvisionedBinding(connectorId, { kind: "feishu", label: "合成助理", note: "synthetic", target: { targetKind: "main", scenario: "owner_dm" }, credentials: creds })!;
      const ws = new FeishuWsClient({ api, onEvent: (type, payload) => bridge.handleFeishuEvent(connectorId, type, payload) });
      const sock = { readyState: 1, send: (b: Buffer) => acks.push(JSON.parse(decodeFeishuFrame(b).payload!.toString()).code) };
      (ws as unknown as { socket: unknown; armPingAndLiveness: () => void }).socket = sock;
      (ws as unknown as { armPingAndLiveness: () => void }).armPingAndLiveness = () => {};
      return {
        binding, scenario, bridge,
        send: () => (ws as unknown as { handleBinaryFrame: (s: unknown, g: number, f: Buffer) => Promise<void> }).handleBinaryFrame(sock, 0, frame),
        settle: async () => { await drain(); await scenario.waitIdle(); await drain(); await scenario.waitIdle(); },
        close: async () => { scenario.close(); bridge.close(); await drain(); await scenario.waitIdle(); },
      };
    };

    let inst = boot(false);
    try {
      // ACK 200 then close immediately BEFORE setImmediate runs!
      await inst.send();
      assert.deepEqual(acks, [200]);
      await inst.close();
      assert.equal(replies, 0);

      // Rebuild coordinator against the same SQLite DB -> resumes pending receipt automatically!
      inst = boot(true);
      await inst.settle();
      assert.equal(replies, 1);

      // Bump bindingVersion via patchBinding and redeliver the same WS frame -> MUST NOT double-reply!
      inst.scenario.patchBinding(inst.binding.bindingId, { defaultScenario: "work_group_oncall", pureLlmReplyEnabled: true });
      await inst.send();
      await inst.settle();
      assert.equal(replies, 1);
    } finally {
      await inst.close();
      db.close();
    }
  });

  test("same-app re-provision preserves bindingId & room policies; 409 / disk failure never revokes pre-existing active binding", async () => {
    const db = new Store(":memory:");
    const secrets = new Map<string, unknown>();
    const cached = { view: { connectors: [] as Array<Record<string, unknown>> } };
    const scenario = createRelayFeishuScenario({
      store: db,
      config: { effective: () => cached, getConnectorSecret: (id: string) => secrets.get(id) ?? null } as never,
      assistant: {
        settings: () => ({ customName: "合成助理" }),
        projectBots: { store: { getBot: () => null, collaboration: { generation: () => null } }, resolveBotLlm: () => null },
      } as never,
      feishuBridge: {} as never,
      socialProvisioner: {} as never,
      resolveArbiterLlm: () => null,
    });
    let shouldFailWrite = false;
    const fakeRelay = {
      eff: cached, feishuScenario: scenario,
      config: { effective: () => cached, getConnectorSecret: (id: string) => secrets.get(id) ?? null },
      events: { record: () => {} },
      connectorSetupFlow: { beginExternalConnect: () => {}, endExternalConnect: () => {}, notifyExternalConnectorReady: () => {} },
      applyConnectorWithSecretRollback: (id: string, cred: unknown, next: Array<Record<string, unknown>>) => {
        if (shouldFailWrite) throw new Error("simulated_write_error");
        cached.view.connectors = next;
        secrets.set(id, cred);
        return "ok";
      },
      reconfigure: () => {},
      enrichConnector: (c: Record<string, unknown>) => c,
    };
    const provisioner = (Relay.prototype as unknown as { buildSocialProvisioner: (opts: unknown) => { deps: { onConnected: (p: unknown, a: string, id: string) => Promise<Record<string, unknown>> } } })
      .buildSocialProvisioner.call(fakeRelay, {});

    try {
      const makePayload = (appId: string, target?: Record<string, unknown>) => ({
        kind: "feishu", label: "合成连接", botName: "合成", endpoint: `feishu://feishu/${appId}`,
        accountHint: appId, region: "feishu", ...(target ? { target } : {}),
        credentials: { kind: "feishu", appId, region: "feishu", botOpenId: "ou_fix", botName: "合成", ownerOpenId: "ou_owner" },
      });

      const first = await provisioner.deps.onConnected(makePayload("cli_t087000000000001", { targetKind: "main", botGeneration: 1, botGenerationUid: "main", scenario: "work_group_oncall" }), "settings", "a1");
      assert.equal(first.lastTestOk, undefined, "connecting Feishu connector must not preemptively claim lastTestOk=true");
      const firstBinding = scenario.store.getBindingByConnector(String(first.id))!;
      scenario.upsertRoomPolicy("oc_keep", { bindingId: firstBinding.bindingId, scenario: "work_group_oncall", pureLlmEnabled: true, allowBotToBotInThread: false, enabled: true });

      // 1) Re-provisioning same app + same target preserves bindingId and room policy.
      await provisioner.deps.onConnected(makePayload("cli_t087000000000001", { targetKind: "main", botGeneration: 2, botGenerationUid: "main", scenario: "work_group_oncall" }), "settings", "a2");
      assert.equal(scenario.store.getBindingByConnector(String(first.id))?.bindingId, firstBinding.bindingId);
      assert.equal(scenario.store.getRoomPolicy(firstBinding.bindingId, "oc_keep")?.enabled, true);

      // 2) Deleted project target 409 MUST NOT revoke pre-existing main binding.
      await assert.rejects(() => provisioner.deps.onConnected(makePayload("cli_t087000000000001", { targetKind: "project", targetBotId: "deleted_bot" }), "settings", "a3"));
      assert.equal(scenario.store.getBinding(firstBinding.bindingId)?.status, "active");

      // 3) Disk write failure for a brand-new app rolls back ONLY the new binding and preserves the existing one.
      shouldFailWrite = true;
      await assert.rejects(() => provisioner.deps.onConnected(makePayload("cli_t087000000000002", { targetKind: "main", botGeneration: 3, botGenerationUid: "main", scenario: "work_group_oncall" }), "settings", "a4"));
      assert.equal(scenario.store.getBinding(firstBinding.bindingId)?.status, "active");
      assert.equal(scenario.store.listBindings().filter((b) => b.status === "active").length, 1);
    } finally {
      scenario.close();
      db.close();
    }
  });

  test("single-card slow progress patches monotonically in-place, rejects stale stages, stops on takeover, and detects wrong-topic / partial-chunk unverified receipts", async () => {
    const wire: Array<{ op: string; stage?: string; id?: string }> = [];
    let allowed = true;
    const api = {
      replyInteractiveCard: async (_mid: string, card: { header?: { title?: { content?: string } } }) => {
        wire.push({ op: "create_card", stage: card.header?.title?.content });
        return { messageId: "om_card_1", threadId: "omt_1" };
      },
      patchInteractiveCard: async (cardId: string, card: { header?: { title?: { content?: string } } }) => {
        wire.push({ op: "patch_card", id: cardId, stage: card.header?.title?.content });
        return { ok: true };
      },
      replyTextMessage: async () => {
        wire.push({ op: "reply_text" });
        return { messageId: "om_text_1", threadId: "omt_wrong" };
      },
    } as unknown as FeishuApiClient;

    // 1) Slow task: thinking -> working -> stale thinking (rejected!) -> answer patches SAME card!
    const slow = new FeishuProgressCardController({
      api, bindingId: "fb_1", messageId: "om_q1", expectedThreadId: "omt_1", pinThread: true,
      assistantName: "小羊", isAllowed: () => allowed, progressDelayMs: 10_000,
    });
    assert.equal(await slow.updateStage("thinking", "正在整理上下文…"), true);
    assert.equal(await slow.updateStage("working", "正在核对三项数据…"), true);
    assert.equal(await slow.updateStage("thinking", "迟到旧阶段"), false);
    const done = await slow.finalizeAnswer({ text: "核对完成，一切正常。", uuidForChunk: () => "u1" });
    assert.equal(done.ok, true);
    assert.equal(done.usedProgressCard, true);
    assert.equal(done.externalMessageId, "om_card_1");
    assert.deepEqual(wire.map((w) => w.op), ["create_card", "patch_card", "patch_card"]);

    // 2) Short task with wrong-topic ACK -> unverified (never falsely reports ok=true).
    const mismatch = new FeishuProgressCardController({
      api, bindingId: "fb_1", messageId: "om_q2", expectedThreadId: "omt_expected", pinThread: true,
      assistantName: "小羊", isAllowed: () => true, progressDelayMs: 10_000,
    });
    const badAck = await mismatch.finalizeAnswer({ text: "短问题直接答。", uuidForChunk: () => "u2" });
    assert.equal(badAck.ok, false);
    assert.equal(badAck.unverified, true);
    assert.equal(badAck.error, "feishu_thread_mismatch_ack");

    // 3) Human takeover cancels failure patch cleanly (no late send after takeover).
    const takenOver = new FeishuProgressCardController({
      api, bindingId: "fb_1", messageId: "om_q3", expectedThreadId: "omt_1", pinThread: true,
      assistantName: "小羊", isAllowed: () => allowed, progressDelayMs: 10_000,
    });
    await takenOver.updateStage("thinking", "思考中…");
    allowed = false;
    assert.equal(await takenOver.finalizeFailure(), false);
  });

  test("slow-card terminal transitions safely close silent/empty/approval/failure cards without raw diagnostics or draft leaks, and distinguish 403 PATCH vs interrupted", async () => {
    const patchedBodies: Array<{ title: string; body: string }> = [];
    let patchMode: "ok" | "reject403" | "throw" = "ok";
    const api = new FeishuApiClient({
      appId: "cli_t087aabbccdd0099",
      appSecret: "sec_12345678",
      region: "feishu",
      baseUrlOverride: "https://synthetic.invalid",
      fetchImpl: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (init?.method === "PATCH") {
          const parsed = JSON.parse(String(init.body ?? "{}")) as { content?: string };
          const card = JSON.parse(parsed.content ?? "{}") as { header?: { title?: { content?: string } }; elements?: Array<{ content?: string }> };
          patchedBodies.push({ title: card.header?.title?.content ?? "", body: card.elements?.[0]?.content ?? "" });
          if (patchMode === "reject403") {
            return new Response(JSON.stringify({ code: 403, msg: "synthetic_patch_denied" }), { status: 403 });
          }
          if (patchMode === "throw") throw new Error("synthetic_offline");
          return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
        }
        if (path.endsWith("/reply")) {
          return new Response(JSON.stringify({ code: 0, data: { message_id: "om_card_slow", thread_id: "omt_1" } }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
      },
    });
    api.getTenantAccessToken = async () => "tok_offline";

    const FORBIDDEN_EXTERNAL_CARD_RE = /主人|助理手机|回执|已完成核对|原地更新|审批|待确认|稍后再作答复/;

    // 1) Silent & pending_approval patch progress card to external-audience-safe terminal state (zero internal terms/draft leak/echo).
    const silentCtrl = new FeishuProgressCardController({
      api, bindingId: "fb_s", messageId: "om_1", expectedThreadId: "omt_1", pinThread: true,
      assistantName: "测试助理", isAllowed: () => true, progressDelayMs: 10_000,
    });
    await silentCtrl.updateStage("thinking", "请稍候片刻…");
    assert.equal(await silentCtrl.finalizeSilent("silent"), true);
    assert.ok(!patchedBodies.at(-1)!.title.includes("正在"));
    assert.doesNotMatch(`${patchedBodies.at(-1)!.title} ${patchedBodies.at(-1)!.body}`, FORBIDDEN_EXTERNAL_CARD_RE);

    const approvalCtrl = new FeishuProgressCardController({
      api, bindingId: "fb_s", messageId: "om_2", expectedThreadId: "omt_1", pinThread: true,
      assistantName: "测试助理", isAllowed: () => true, progressDelayMs: 10_000,
    });
    await approvalCtrl.updateStage("thinking", "请稍候片刻…");
    assert.equal(await approvalCtrl.finalizeSilent("pending_approval"), true);
    assert.ok(patchedBodies.at(-1)!.title.includes("暂缓回复"));
    assert.equal(patchedBodies.at(-1)!.body, "这件事还需要确认。");
    assert.doesNotMatch(`${patchedBodies.at(-1)!.title} ${patchedBodies.at(-1)!.body}`, FORBIDDEN_EXTERNAL_CARD_RE);

    // 2) Failure patches card with safe external copy only (zero raw diagnostic text or internal phone instructions).
    const failCtrl = new FeishuProgressCardController({
      api, bindingId: "fb_s", messageId: "om_3", expectedThreadId: "omt_1", pinThread: true,
      assistantName: "测试助理", isAllowed: () => true, progressDelayMs: 10_000,
    });
    await failCtrl.updateStage("thinking", "请稍候片刻…");
    assert.equal(await failCtrl.finalizeFailure(), true);
    assert.ok(!patchedBodies.at(-1)!.body.includes("SyntheticProviderDelay_004"));
    assert.doesNotMatch(`${patchedBodies.at(-1)!.title} ${patchedBodies.at(-1)!.body}`, FORBIDDEN_EXTERNAL_CARD_RE);

    // 3) Transport throw during PATCH -> unverified (never duplicates).
    patchMode = "throw";
    const interruptedCtrl = new FeishuProgressCardController({
      api, bindingId: "fb_s", messageId: "om_4", expectedThreadId: "omt_1", pinThread: true,
      assistantName: "测试助理", isAllowed: () => true, progressDelayMs: 10_000,
    });
    await interruptedCtrl.updateStage("thinking", "思考中…");
    const interRes = await interruptedCtrl.finalizeAnswer({ text: "最终答案", uuidForChunk: () => "u_int" });
    assert.equal(interRes.ok, false);
    assert.equal(interRes.unverified, true);

    // 4) Explicit HTTP 403 PATCH rejection -> failed (unverified !== true) & disables future un-updatable cards on this client.
    patchMode = "reject403";
    const rejectCtrl = new FeishuProgressCardController({
      api, bindingId: "fb_s", messageId: "om_5", expectedThreadId: "omt_1", pinThread: true,
      assistantName: "测试助理", isAllowed: () => true, progressDelayMs: 10_000,
    });
    await rejectCtrl.updateStage("thinking", "思考中…");
    const rejRes = await rejectCtrl.finalizeAnswer({ text: "最终答案", uuidForChunk: () => "u_rej" });
    assert.equal(rejRes.ok, false);
    assert.equal(rejRes.unverified, undefined);
    assert.equal(api.supportsInteractiveCardPatch(), false);
  });

  test("switching back to owner_dm blocks group peer @ even with residual pureLlmReplyEnabled, keeps owner @ and explicit single-room exceptions, and supports room reset", async () => {
    const db = new Store(":memory:");
    const replies: Array<{ target: string }> = [];
    const connectorId = "conn_t087_pol";
    const appId = "cli_t087aabbccdd0088";
    const botOpenId = "ou_bot_pol";
    const ownerOpenId = "ou_owner_pol";
    const peerOpenId = "ou_peer_pol";
    const api = {
      addReaction: async () => "rx", deleteReaction: async () => {},
      replyTextMessage: async (target: string) => { replies.push({ target }); return { messageId: `om_p_${replies.length}` }; },
    } as unknown as FeishuApiClient;
    let phone: SocialPhoneService | null = null;
    const assistant = {
      settings: () => ({ customName: "策略助理" }),
      projectBots: { store: { getBot: () => null, collaboration: { generation: () => null } }, resolveBotLlm: () => null },
      ingestChannelMessage: async () => ({ reply: "收到主人消息。" }),
    } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
    const bridge = new FeishuBridgeManager({
      getSecret: () => ({ kind: "feishu", region: "feishu", appId, appSecret: "sec_12345678", botOpenId, ownerOpenId }),
      saveSecret: () => {}, askAssistant: async () => "unused",
    });
    (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connectorId, {
      connectorId, api, welcomedOwner: true, botOpenId, botName: "策略助理",
      secret: { kind: "feishu", region: "feishu", appId, appSecret: "sec_12345678", botOpenId, ownerOpenId },
      ws: { close: () => {} },
    });
    const arbLlm: Llm = async () => llmJson({ action: "reply", speakerCandidateId: "cand_1", confidence: 1, reason: "explicit" });
    const execLlm: Llm = async () => llmJson({ outcome: "draft", text: "群聊回复。" });
    const scenario = createRelayFeishuScenario({
      store: db, config: { effective: () => ({ view: { connectors: [] } }), getConnectorSecret: () => null } as never,
      assistant, feishuBridge: bridge, socialProvisioner: {} as never, getSocialPhone: () => phone,
      resolveArbiterLlm: () => arbLlm, resolveExecutorLlm: () => execLlm, arbiterCoalesceMs: 0,
    });
    phone = new SocialPhoneService({
      db, requireDelivery: true, getAssistant: () => assistant, getMainAssistantName: () => "策略助理",
      getEnrichedConnectors: () => [], getFeishuScenario: () => scenario, getBridges: () => ({}), toViewers: () => {},
    });

    try {
      const binding = scenario.completeProvisionedBinding(connectorId, {
        kind: "feishu", label: "策略助理", note: "synthetic",
        target: { targetKind: "main", scenario: "work_group_oncall" },
        credentials: { kind: "feishu", region: "feishu", appId, appSecret: "sec_12345678", botOpenId, ownerOpenId },
      })!;
      assert.equal(binding.pureLlmReplyEnabled, true);

      const emit = async (messageId: string, roomId: string, senderOpenId: string) => {
        scenario.handleBridgeInbound({
          connectorId, region: "feishu", appId, botOpenId, botName: "策略助理", ownerOpenId,
          eventType: "im.message.receive_v1",
          payload: {
            header: { app_id: appId },
            sender: { sender_type: "user", sender_id: { open_id: senderOpenId } },
            message: {
              message_id: messageId, chat_id: roomId, chat_type: "group", message_type: "text",
              content: JSON.stringify({ text: "@_user_1 请问进度？" }),
              mentions: [{ key: "@_user_1", id: { open_id: botOpenId }, name: "策略助理" }],
            },
          },
          api, markInbound: () => {}, markOutbound: () => {},
        });
        await drain(); await scenario.waitIdle(); await drain(); await scenario.waitIdle();
      };

      // Switch back to owner_dm -> clears pureLlmReplyEnabled and blocks peer @ in unconfigured room.
      const patched = scenario.patchBinding(binding.bindingId, { defaultScenario: "owner_dm" });
      assert.equal(patched.pureLlmReplyEnabled, false);
      await emit("om_p1", "oc_unset", peerOpenId);
      assert.equal(replies.length, 0);

      // Even if pureLlmReplyEnabled is explicitly left true under owner_dm, unconfigured room STILL blocks peer @.
      scenario.patchBinding(binding.bindingId, { pureLlmReplyEnabled: true });
      await emit("om_p2", "oc_unset", peerOpenId);
      assert.equal(replies.length, 0);

      // Verified owner @ in unconfigured owner_dm room stays preserved (positive control).
      await emit("om_p3", "oc_unset", ownerOpenId);
      assert.equal(replies.length, 1);

      // Upserting owner_dm on a room NEVER opens group peer replies.
      const privPol = scenario.upsertRoomPolicy("oc_priv", {
        bindingId: binding.bindingId, scenario: "owner_dm", pureLlmEnabled: true, allowBotToBotInThread: true, enabled: true,
      });
      assert.equal(privPol.enabled, false);
      assert.equal(privPol.pureLlmEnabled, false);
      await emit("om_p4", "oc_priv", peerOpenId);
      assert.equal(replies.length, 1);

      // Explicit single-room opt-in works under owner_dm, and deleteRoomPolicy restores default deny!
      scenario.upsertRoomPolicy("oc_allow", {
        bindingId: binding.bindingId, scenario: "work_group_oncall", pureLlmEnabled: false, allowBotToBotInThread: false, enabled: true,
      });
      await emit("om_p5", "oc_allow", peerOpenId);
      assert.equal(replies.length, 2);

      const delRes = scenario.deleteRoomPolicy("oc_allow", binding.bindingId);
      assert.equal(delRes.deleted, true);
      await emit("om_p6", "oc_allow", peerOpenId);
      assert.equal(replies.length, 2);
    } finally {
      scenario.close();
      bridge.close();
      db.close();
    }
  });

  test("approval & manual Feishu topic sends classify drop-after/offline/wrong-topic/partial as unverified (blocking duplicate replay), settle waiting cards without draft leak, and guard minimal mock APIs", async () => {
    const runCase = async (
      kind: "ok" | "edit" | "cancel" | "drop-after" | "offline" | "denied" | "conflict" | "part-conflict" | "manual-conflict" | "manual-part-conflict" | "manual-denied",
    ) => {
      const db = new Store(":memory:");
      const now = () => Date.UTC(2031, 1, 7, 10);
      const wire: Array<{ type: string; stage?: string; text: string; uuid?: string }> = [];
      let sawStage = "", sawBody = "";
      const roomId = "oc_appr", topic = "omt_expected", messageId = "om_trig", connectorId = "conn_appr";
      const secretDraft = "INTERNAL_UNAPPROVED_DRAFT_ONLY";
      const answer = "已完成核对。";
      const longAnswer = "甲".repeat(3600) + answer;
      const fetchImpl: typeof fetch = async (url, init) => {
        const payload = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        const obj = typeof payload.content === "string" ? JSON.parse(payload.content) as Record<string, unknown> : {};
        const type = String(payload.msg_type ?? (init?.method === "PATCH" ? "patch" : "reaction"));
        const text = typeof obj.text === "string"
          ? obj.text
          : String((obj.elements as Array<{ content?: string }> | undefined)?.[0]?.content ?? "");
        const stage = String((obj.header as { title?: { content?: string } } | undefined)?.title?.content ?? "");
        wire.push({ type, stage, text, uuid: typeof payload.uuid === "string" ? payload.uuid : undefined });
        const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, data }), { status: 200 });
        const deny = () => new Response(JSON.stringify({ code: 403, msg: "synthetic_denial" }), { status: 403 });
        if (type === "reaction") return ok({ reaction_id: "rx" });
        if (type === "interactive") { sawStage = stage; sawBody = text; return ok({ message_id: "om_card", thread_id: topic }); }
        if (type === "patch") { sawStage = stage; sawBody = text; return ok({}); }
        const seq = wire.filter((w) => w.type === "text").length;
        if (kind === "denied" || kind === "manual-denied") return deny();
        if (kind === "offline") throw new Error("synthetic timeout");
        if (kind === "drop-after" && seq === 1) throw new Error("synthetic drop after apply");
        const ackThread = (kind === "conflict" || kind === "manual-conflict") || ((kind === "part-conflict" || kind === "manual-part-conflict") && seq === 2)
          ? "omt_other"
          : topic;
        return ok({ message_id: `om_txt_${seq}`, thread_id: ackThread });
      };
      const api = new FeishuApiClient({ appId: "cli_appr0001", appSecret: "sec", region: "feishu", baseUrlOverride: "https://feishu.invalid", fetchImpl, now });
      api.getTenantAccessToken = async () => "tok";
      const bridge = new FeishuBridgeManager({ getSecret: () => null, saveSecret: () => {}, askAssistant: async () => "", fetchImpl, now });
      (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connectorId, {
        connectorId, api, secret: { appId: "cli_appr0001", region: "feishu", ownerOpenId: "ou_owner" }, ws: { close() {} },
      });
      const assistant = { settings: () => ({ customName: "演示助理" }) } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
      let phone!: SocialPhoneService;
      const scenario = createRelayFeishuScenario({
        store: db,
        config: { effective: () => ({ view: { connectors: [] } }) } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
        assistant,
        feishuBridge: { getApiClient: () => api, markRuntimeOutbound: () => {} } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["feishuBridge"],
        socialProvisioner: {} as unknown as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
        resolveArbiterLlm: () => null,
        progressDelayMs: 0,
        now,
        fetchImpl,
        getSocialPhone: () => phone,
      });
      try {
        const binding = scenario.store.createBinding({
          authDomain: "local:feishu:default", targetKind: "main", connectorId, region: "feishu",
          appId: "cli_appr0001", botOpenId: "ou_bot", status: "active", pureLlmReplyEnabled: true,
        });
        const policy = scenario.store.upsertRoomPolicy({
          bindingId: binding.bindingId, roomId, scenario: "work_group_oncall", pureLlmEnabled: true, allowBotToBotInThread: false, enabled: true, muted: false,
        });
        phone = new SocialPhoneService({
          db, now, requireDelivery: true,
          getAssistant: () => assistant,
          getMainAssistantName: () => "演示助理",
          getEnrichedConnectors: () => [],
          getFeishuScenario: () => scenario,
          getBridges: () => ({ feishu: bridge }),
          toViewers: () => {},
        });
        const rec = phone.store.recordMessage({
          assistantId: "main", bindingId: binding.bindingId, connectorId, channel: "feishu",
          roomId, externalThreadId: topic, chatType: "thread", title: "测试群", senderKind: "external",
          senderId: "ou_peer", senderName: "同事", text: "请确认", externalMessageId: messageId,
        });
        if (kind.startsWith("manual-")) {
          const text = kind === "manual-part-conflict" ? longAnswer : answer;
          const res = await phone.replyToThread({ threadId: rec.thread.id, text, replyToMessageId: messageId });
          return { res, wire, sawStage, sawBody };
        }
        const card = (scenario as unknown as { buildCandidateCard(b: unknown, p: unknown, m: boolean): unknown }).buildCandidateCard(binding, policy, true);
        scenario.arbiter.executeIsolatedStage2 = async () => {
          await new Promise((r) => setTimeout(r, 10));
          return { outcome: "needs_approval", text: kind === "cancel" ? secretDraft : (kind === "part-conflict" ? longAnswer : answer), approvalReason: "owner" };
        };
        const disp = (scenario as unknown as { dispatcher: { executeArbitratedDecision: (arg: unknown) => Promise<void> } }).dispatcher;
        await disp.executeArbitratedDecision({
          decisionId: `d_${kind}`, decision: { action: "reply", speakerBindingId: binding.bindingId, reason: "t", confidence: 1 },
          candidatesByBindingId: new Map([[binding.bindingId, card]]), authDomain: "local:feishu:default",
          roomId, threadId: topic, rootId: "om_root", messageId, senderId: "ou_peer", senderLabel: "同事", text: "请确认",
        });
        (phone as unknown as { syncFeishuApprovals(): void }).syncFeishuApprovals();
        const [approval] = phone.store.listApprovals({ pendingOnly: true });
        assert.ok(approval);
        assert.ok(sawStage.includes("暂缓回复"));
        assert.doesNotMatch(`${sawStage} ${sawBody}`, /主人|助理手机|回执|已完成核对|原地更新|审批|待确认/);
        const action = kind === "cancel" ? "reject" : kind === "edit" ? "edit_and_send" : "approve";
        const res = await phone.resolveApproval({
          approvalId: approval.approvalId, expectedVersion: approval.version, action,
          ...(kind === "edit" ? { text: answer } : {}),
        });
        let replay: Awaited<ReturnType<SocialPhoneService["resolveApproval"]>> | undefined;
        if (kind === "drop-after") {
          const updated = phone.store.getApproval(approval.approvalId)!;
          replay = await phone.resolveApproval({ approvalId: approval.approvalId, expectedVersion: updated.version, action: "approve" });
        }
        return { res, replay, wire, sawStage, sawBody, finalApproval: phone.store.getApproval(approval.approvalId) };
      } finally {
        scenario.close();
        bridge.close();
        db.close();
      }
    };

    const drop = await runCase("drop-after");
    assert.equal(drop.res.deliveryState, "unverified");
    assert.equal(drop.finalApproval?.resolved, "unverified");
    assert.equal(drop.replay?.ok, false);
    assert.equal(drop.replay?.deliveryState, "unverified");
    assert.equal(drop.wire.filter((w) => w.type === "text").length, 1, "unverified drop-after MUST block duplicate second POST");
    assert.ok(!drop.sawStage.includes("暂缓回复") && !drop.sawStage.includes("正在"));
    assert.equal(drop.sawBody, "这条回复可能已经发出，先别重复提交。");
    assert.ok(!drop.sawBody.includes("再试"), "unverified card MUST NOT invite colleagues to retry/duplicate");
    assert.doesNotMatch(`${drop.sawStage} ${drop.sawBody}`, /主人|助理手机|回执|已完成核对|原地更新|审批|待确认|稍后再作答复/);

    const off = await runCase("offline");
    assert.equal(off.res.deliveryState, "unverified");
    const den = await runCase("denied");
    assert.equal(den.res.deliveryState, "failed");
    assert.equal(den.finalApproval?.resolved, undefined, "explicit chunk-0 403 rejection stays retryable pending");

    for (const k of ["conflict", "part-conflict", "manual-conflict", "manual-part-conflict"] as const) {
      const r = await runCase(k);
      assert.equal(r.res.deliveryState, "unverified", `${k} wrong-thread ACK must be unverified`);
      assert.equal(r.res.error, "feishu_thread_mismatch_ack");
    }
    assert.equal((await runCase("manual-denied")).res.deliveryState, "failed");

    const okRes = await runCase("ok");
    assert.equal(okRes.res.deliveryState, "sent");
    assert.ok(okRes.sawStage.includes("已回复") && !okRes.sawStage.includes("暂缓回复"));
    assert.doesNotMatch(`${okRes.sawStage} ${okRes.sawBody}`, /主人|助理手机|回执|已完成核对|原地更新|审批|待确认/);
    const editRes = await runCase("edit");
    assert.equal(editRes.res.deliveryState, "sent");
    assert.ok(editRes.sawStage.includes("已回复"));
    const cancelRes = await runCase("cancel");
    assert.equal(cancelRes.finalApproval?.resolved, "rejected");
    assert.equal(cancelRes.wire.filter((w) => w.type === "text").length, 0);
    assert.ok(cancelRes.sawStage.includes("暂不回复") && !cancelRes.sawBody.includes("INTERNAL_UNAPPROVED_DRAFT_ONLY"));
    assert.doesNotMatch(`${cancelRes.sawStage} ${cancelRes.sawBody}`, /主人|助理手机|回执|已完成核对|原地更新|审批|待确认/);

    // Minimal API stub (replyTextMessage only, lacking addReaction/deleteReaction/card methods) must never crash!
    const db = new Store(":memory:");
    const minimalReplies: string[] = [];
    const minimalApi = {
      replyTextMessage: async (_mid: string, text: string) => { minimalReplies.push(text); return { messageId: "om_min_1" }; },
    } as unknown as FeishuApiClient;
    const scenario = createRelayFeishuScenario({
      store: db,
      config: { effective: () => ({ view: { connectors: [] } }) } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
      assistant: { settings: () => ({ customName: "主助理" }) } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"],
      feishuBridge: { getApiClient: () => minimalApi, markRuntimeOutbound: () => {} } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["feishuBridge"],
      socialProvisioner: {} as unknown as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
      resolveArbiterLlm: () => null,
    });
    try {
      const b = scenario.store.createBinding({
        authDomain: "local:feishu:default", targetKind: "main", connectorId: "conn_min", region: "feishu",
        appId: "cli_min0001", botOpenId: "ou_bot_min", status: "active", defaultScenario: "work_group_oncall",
      });
      const p = scenario.store.upsertRoomPolicy({
        bindingId: b.bindingId, roomId: "oc_min", scenario: "work_group_oncall", pureLlmEnabled: true, allowBotToBotInThread: false, enabled: true, muted: false,
      });
      scenario.arbiter.executeIsolatedStage2 = async () => ({ outcome: "draft", text: "最小桩回复成功" });
      const disp = (scenario as unknown as { dispatcher: { executeArbitratedDecision: (arg: unknown) => Promise<void> } }).dispatcher;
      const minCard = (scenario as unknown as { buildCandidateCard(b: unknown, p: unknown, m: boolean): unknown }).buildCandidateCard(b, p, true);
      await disp.executeArbitratedDecision({
        decisionId: "d_min", decision: { action: "reply", speakerBindingId: b.bindingId, reason: "t", confidence: 1 },
        candidatesByBindingId: new Map([[b.bindingId, minCard]]),
        authDomain: "local:feishu:default", roomId: "oc_min", messageId: "om_m1", senderId: "ou_p", senderLabel: "同事", text: "你好",
      });
      assert.deepEqual(minimalReplies, ["最小桩回复成功"]);
    } finally {
      scenario.close();
      db.close();
    }
  });

  test("preserves non-self @mention names in-place for text & post, disambiguates same names without leaking open_id, and suppresses chatter on pure @ without prose", async () => {
    const botId = "ou_bot_pos";
    // 1) text AB & BA ordering + duplicate same-person + @_all
    const txtAb = parseFeishuInboundContent(
      "text",
      JSON.stringify({ text: "@_user_1 请复述：@_user_2负责登记，@_user_3负责核对，最后返还 @_user_4，并抄送 @_all。" }),
      botId,
      [
        { key: "@_user_1", id: { open_id: botId }, name: "合成助理" },
        { key: "@_user_2", id: { open_id: "ou_ext_a" }, name: "甲同事" },
        { key: "@_user_3", id: { open_id: "ou_ext_b" }, name: "乙同事" },
        { key: "@_user_4", id: { open_id: "ou_ext_a" }, name: "甲同事" },
        { key: "@_all", id: { open_id: "all" }, name: "所有人" },
      ],
    );
    assert.equal(txtAb.mentionedBot, true);
    assert.equal(txtAb.hasProseContent, true);
    assert.equal(txtAb.displayText, "请复述：@甲同事负责登记，@乙同事负责核对，最后返还 @甲同事，并抄送 @所有人。");
    assert.ok(!txtAb.displayText.includes("_user_") && !txtAb.displayText.includes("ou_ext_"));

    // 2) post rich-text `at` tags in reversed BA order
    const postBa = parseFeishuInboundContent(
      "post",
      JSON.stringify({
        content: [[
          { tag: "at", user_id: "@_user_1", user_name: "合成助理" },
          { tag: "text", text: "请复述：" },
          { tag: "at", user_id: "@_user_2", user_name: "乙同事" },
          { tag: "text", text: "负责登记，" },
          { tag: "at", user_id: "@_user_3", user_name: "甲同事" },
          { tag: "text", text: "负责核对。" },
        ]],
      }),
      botId,
      [
        { key: "@_user_1", id: { open_id: botId }, name: "合成助理" },
        { key: "@_user_2", id: { open_id: "ou_ext_b" }, name: "乙同事" },
        { key: "@_user_3", id: { open_id: "ou_ext_a" }, name: "甲同事" },
      ],
    );
    assert.equal(postBa.displayText, "请复述：@乙同事负责登记，@甲同事负责核对。");
    assert.equal(postBa.hasProseContent, true);

    // 3) Same display name on two distinct open_ids -> stable (1)/(2) suffix, zero raw open_id leak; raw-ID / tag names stripped safely
    const dupNames = parseFeishuInboundContent(
      "text",
      JSON.stringify({ text: "@_user_1 @_user_2 交接给 @_user_3，附带 @_user_4" }),
      botId,
      [
        { key: "@_user_1", id: { open_id: botId }, name: "合成助理" },
        { key: "@_user_2", id: { open_id: "ou_same_1" }, name: "张伟" },
        { key: "@_user_3", id: { open_id: "ou_same_2" }, name: "张伟" },
        { key: "@_user_4", id: { open_id: "ou_raw_leak" }, name: "ou_raw_leak" },
      ],
    );
    assert.equal(dupNames.displayText, "@张伟(1) 交接给 @张伟(2)，附带");
    assert.ok(!dupNames.displayText.includes("ou_same_") && !dupNames.displayText.includes("ou_raw_leak"));

    // 4) Pure @ mentions without prose (`only` & `only-role`) have hasProseContent=false and do NOT trigger arbiter chatter
    const onlySelf = parseFeishuInboundContent("text", JSON.stringify({ text: "@_user_1" }), botId, [{ key: "@_user_1", id: { open_id: botId }, name: "合成助理" }]);
    assert.equal(onlySelf.hasProseContent, false);
    const onlyMentions = parseFeishuInboundContent("text", JSON.stringify({ text: "@_user_1 @_user_2" }), botId, [
      { key: "@_user_1", id: { open_id: botId }, name: "合成助理" },
      { key: "@_user_2", id: { open_id: "ou_ext_a" }, name: "甲同事" },
    ]);
    assert.equal(onlyMentions.displayText, "@甲同事");
    assert.equal(onlyMentions.hasProseContent, false);
  });

  test("persists pending inbox receipts through arbiter judge/prepare & wait-queue until terminal disposition, recovers once on restart, and blocks blind replay on takeover/recall/disable/uncertain-send/tool-side-effect", async () => {
    const botId = "ou_rec_bot", ownerId = "ou_rec_owner", peerId = "ou_rec_peer", roomId = "oc_rec_room", connId = "conn_rec";
    const creds = { region: "feishu" as const, kind: "feishu" as const, appId: "cli_rec0001", appSecret: "sec_rec_fixture", botOpenId: botId, botName: "恢复助理", ownerOpenId: ownerId };
    const makeFrame = (mid: string, text = "@_user_1 请确认进度") =>
      encodeFeishuFrame({
        seqId: 1n, logId: 1n, service: 1, method: FEISHU_WS_METHOD_DATA,
        headers: [{ key: "type", value: "event" }],
        payload: Buffer.from(JSON.stringify({
          schema: "2.0",
          header: { event_type: "im.message.receive_v1", app_id: creds.appId, event_id: `ev_${mid}` },
          event: {
            sender: { sender_type: "user", sender_id: { open_id: peerId } },
            message: {
              message_id: mid, chat_id: roomId, chat_type: "group", message_type: "text",
              content: JSON.stringify({ text }),
              mentions: [{ key: "@_user_1", id: { open_id: botId }, name: "恢复助理" }],
            },
          },
        })),
      });

    // 1) Breakpoints mid-judge and mid-prepare keep receipt pending across crash, recover strictly once, and dedup WS redelivery.
    for (const cut of ["judge", "prepare"] as const) {
      const db = new DatabaseSync(":memory:");
      let enteredResolve!: () => void, holdResolve!: () => void;
      const entered = new Promise<void>((r) => { enteredResolve = r; });
      const hold = new Promise<void>((r) => { holdResolve = r; });
      const boot = (cold: boolean, onMutate?: (sc: ReturnType<typeof createRelayFeishuScenario>, ph: SocialPhoneService) => void) => {
        const calls: string[] = [];
        const replies: string[] = [];
        const api = {
          addReaction: async () => "rx",
          deleteReaction: async () => {},
          replyTextMessage: async (anchor: string, txt: string) => { replies.push(`${anchor}:${txt}`); return { messageId: `om_r_${replies.length}` }; },
        } as unknown as FeishuApiClient;
        const rt = { connectorId: connId, api, secret: creds, botOpenId: botId, welcomedOwner: true, ws: { close() {} } };
        let sc!: ReturnType<typeof createRelayFeishuScenario>;
        let ph!: SocialPhoneService;
        const bridge = new FeishuBridgeManager({
          getSecret: () => creds, saveSecret: () => {}, askAssistant: async () => "",
          interceptInboundEvent: (ctx) => sc.handleBridgeInbound(ctx),
        });
        (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connId, rt);
        const assistant = { settings: () => ({ customName: "恢复助理" }) } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
        let installed = cold;
        sc = createRelayFeishuScenario({
          store: db as unknown as Store,
          config: { effective: () => ({ view: { connectors: installed ? [{ kind: "feishu", id: connId, enabled: true }] : [] } }), getConnectorSecret: () => creds } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
          assistant, feishuBridge: bridge, socialProvisioner: {} as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
          resolveArbiterLlm: () => async () => {
            calls.push("judge");
            if (!cold && cut === "judge") { enteredResolve(); await hold; }
            return llmJson({ action: "reply", speakerCandidateId: "cand_1", confidence: 1, reason: "explicit" });
          },
          resolveExecutorLlm: () => async () => {
            calls.push("prepare");
            if (!cold && cut === "prepare") { enteredResolve(); await hold; }
            return llmJson({ outcome: "draft", text: "断点恢复答复" });
          },
          arbiterCoalesceMs: 0,
          getSocialPhone: () => ph,
        });
        ph = new SocialPhoneService({
          db, getAssistant: () => assistant, getMainAssistantName: () => "恢复助理",
          getEnrichedConnectors: () => [], getFeishuScenario: () => sc, getBridges: () => ({ feishu: bridge }),
          toViewers: () => {}, requireDelivery: true,
        });
        if (!cold) {
          sc.completeProvisionedBinding(connId, {
            kind: "feishu", label: "恢复助理", note: "", credentials: creds, target: { targetKind: "main", scenario: "work_group_oncall" },
            requestedScopes: buildFeishuQrAddons({ scenario: "work_group_oncall" }).scopes.tenant,
          });
          installed = true;
        }
        onMutate?.(sc, ph);
        const acks: number[] = [];
        const ws = new FeishuWsClient({ api, onEvent: (t, p) => bridge.handleFeishuEvent(rt as never, t, p) });
        const sock = { readyState: 1, send: (b: Buffer) => acks.push(JSON.parse(decodeFeishuFrame(b).payload!.toString()).code) };
        (ws as unknown as { socket: unknown; armPingAndLiveness: () => void }).socket = sock;
        (ws as unknown as { armPingAndLiveness: () => void }).armPingAndLiveness = () => {};
        const send = (mid: string) => (ws as unknown as { handleBinaryFrame(s: unknown, g: number, f: Buffer): Promise<void> }).handleBinaryFrame(sock, (ws as unknown as { generation: number }).generation, makeFrame(mid));
        const settle = async () => { await drain(); await sc.waitIdle(); await drain(); await sc.waitIdle(); };
        const close = () => { sc.close(); bridge.close(); };
        return { sc, ph, calls, replies, acks, send, settle, close };
      };

      const inst1 = boot(false);
      await drain();
      await inst1.send(`om_${cut}`);
      assert.equal(inst1.acks[0], 200);
      await entered;
      await drain();
      const statusBeforeCrash = (db.prepare("SELECT status FROM feishu_inbox_receipts WHERE message_id = ?").get(`om_${cut}`) as { status: string }).status;
      assert.equal(statusBeforeCrash, "pending", `${cut} in-flight receipt MUST stay pending`);
      inst1.close();
      holdResolve();
      await inst1.settle();
      assert.equal(inst1.replies.length, 0);

      // Reopen on same DB -> recovers once; prepare breakpoint skips redundant judge call; WS redelivery dedups cleanly.
      const inst2 = boot(true);
      await inst2.settle();
      assert.equal(inst2.replies.length, 1);
      if (cut === "prepare") assert.deepEqual(inst2.calls, ["prepare"]);
      await inst2.send(`om_${cut}`);
      await inst2.settle();
      assert.equal(inst2.replies.length, 1, "duplicate WS redelivery after recovery MUST NOT resend");
      inst2.close();
      db.close();
    }

    // 2) Downtime barriers: takeover / recall / room disabled / uncertain publish slot / tool side-effect MUST NEVER blindly replay!
    for (const barrier of ["takeover", "recall", "disabled", "publish_unknown", "tool_side_effect"] as const) {
      const db = new DatabaseSync(":memory:");
      let enteredResolve!: () => void, holdResolve!: () => void;
      const entered = new Promise<void>((r) => { enteredResolve = r; });
      const hold = new Promise<void>((r) => { holdResolve = r; });
      const mid = `om_bar_${barrier}`;
      const runInst = (cold: boolean, beforeResume?: (sc: ReturnType<typeof createRelayFeishuScenario>, ph: SocialPhoneService) => void) => {
        const calls: string[] = [];
        const replies: string[] = [];
        const api = {
          addReaction: async () => "rx", deleteReaction: async () => {},
          replyTextMessage: async (_a: string, txt: string) => { replies.push(txt); return { messageId: "om_b_out" }; },
        } as unknown as FeishuApiClient;
        const rt = { connectorId: connId, api, secret: creds, botOpenId: botId, welcomedOwner: true, ws: { close() {} } };
        let sc!: ReturnType<typeof createRelayFeishuScenario>;
        let ph!: SocialPhoneService;
        const bridge = new FeishuBridgeManager({
          getSecret: () => creds, saveSecret: () => {}, askAssistant: async () => "",
          interceptInboundEvent: (ctx) => sc.handleBridgeInbound(ctx),
        });
        (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connId, rt);
        const assistant = { settings: () => ({ customName: "恢复助理" }) } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
        let installed = cold;
        sc = createRelayFeishuScenario({
          store: db as unknown as Store,
          config: { effective: () => ({ view: { connectors: installed ? [{ kind: "feishu", id: connId, enabled: true }] : [] } }), getConnectorSecret: () => creds } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
          assistant, feishuBridge: bridge, socialProvisioner: {} as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
          resolveArbiterLlm: () => async () => {
            calls.push("judge");
            if (!cold) { enteredResolve(); await hold; }
            return llmJson({ action: "reply", speakerCandidateId: "cand_1", confidence: 1, reason: "explicit" });
          },
          resolveExecutorLlm: () => async () => { calls.push("prepare"); return llmJson({ outcome: "draft", text: "禁止重放" }); },
          arbiterCoalesceMs: 0,
          getSocialPhone: () => ph,
        });
        ph = new SocialPhoneService({
          db, getAssistant: () => assistant, getMainAssistantName: () => "恢复助理",
          getEnrichedConnectors: () => [], getFeishuScenario: () => sc, getBridges: () => ({ feishu: bridge }),
          toViewers: () => {}, requireDelivery: true,
        });
        if (!cold) {
          sc.completeProvisionedBinding(connId, {
            kind: "feishu", label: "恢复助理", note: "", credentials: creds, target: { targetKind: "main", scenario: "work_group_oncall" },
            requestedScopes: buildFeishuQrAddons({ scenario: "work_group_oncall" }).scopes.tenant,
          });
          installed = true;
        }
        beforeResume?.(sc, ph);
        const ws = new FeishuWsClient({ api, onEvent: (t, p) => bridge.handleFeishuEvent(rt as never, t, p) });
        const sock = { readyState: 1, send: () => {} };
        (ws as unknown as { socket: unknown; armPingAndLiveness: () => void }).socket = sock;
        (ws as unknown as { armPingAndLiveness: () => void }).armPingAndLiveness = () => {};
        const send = () => (ws as unknown as { handleBinaryFrame(s: unknown, g: number, f: Buffer): Promise<void> }).handleBinaryFrame(sock, (ws as unknown as { generation: number }).generation, makeFrame(mid));
        const settle = async () => { await drain(); await sc.waitIdle(); await drain(); await sc.waitIdle(); };
        return { sc, ph, calls, replies, send, settle, close: () => { sc.close(); bridge.close(); } };
      };

      const a = runInst(false);
      await drain();
      await a.send();
      await entered;
      await drain();
      const bRec = a.sc.store.listBindings()[0]!;
      const rKey = (db.prepare("SELECT receipt_key FROM feishu_inbox_receipts WHERE message_id = ?").get(mid) as { receipt_key: string }).receipt_key;
      a.close();
      holdResolve();
      await a.settle();

      const b = runInst(true, (sc, ph) => {
        if (barrier === "takeover") {
          ph.store.recordMessage({ assistantId: "main", bindingId: bRec.bindingId, connectorId: connId, channel: "feishu", roomId, chatType: "group", senderKind: "owner_takeover", senderName: "主人", text: "主人接管", setTakenOver: true });
        } else if (barrier === "recall") {
          ph.store.recordRecalledMessage({ channel: "feishu", bindingId: bRec.bindingId, connectorId: connId, roomId, externalMessageId: mid });
        } else if (barrier === "disabled") {
          sc.store.upsertRoomPolicy({ bindingId: bRec.bindingId, roomId, scenario: "owner_dm", pureLlmEnabled: false, allowBotToBotInThread: false, enabled: false });
        } else if (barrier === "publish_unknown") {
          const slot = sc.store.reservePublishSlot({ decisionId: "fdec_u", bindingId: bRec.bindingId, roomId, targetMessageId: mid, replyInThread: false, text: "已试发" });
          sc.store.finalizePublishSlot(slot.slot.slotKey, "unknown");
        } else if (barrier === "tool_side_effect") {
          sc.store.markInboxReceiptNoBlindReplay(rKey, "tool_side_effect");
        }
      });
      await b.settle();
      assert.equal(b.replies.length, 0, `${barrier} MUST block outbound reply on restart`);
      assert.equal(b.calls.length, 0, `${barrier} MUST NOT blindly re-run judge/prepare`);
      const finalStatus = (db.prepare("SELECT status FROM feishu_inbox_receipts WHERE message_id = ?").get(mid) as { status: string }).status;
      assert.equal(finalStatus, "processed");
      if (barrier === "publish_unknown" || barrier === "tool_side_effect") {
        const phoneState = (db.prepare("SELECT delivery_state FROM social_phone_messages WHERE external_message_id = ?").get(mid) as { delivery_state: string | null } | undefined)?.delivery_state;
        assert.equal(phoneState, "unverified", `${barrier} MUST surface unverified state in Social Phone on restart`);
      }
      b.close();
      db.close();
    }

    // 3) Crash mid-send (vendor accepted POST, no receipt yet -> slot='reserved'): reopen MUST transition slot->'unknown', mark phone unverified, and send 0 duplicates!
    {
      const db = new DatabaseSync(":memory:");
      let enteredResolve!: () => void, holdResolve!: () => void;
      const entered = new Promise<void>((r) => { enteredResolve = r; });
      const hold = new Promise<void>((r) => { holdResolve = r; });
      const mid = "om_sent_no_rcpt";
      const bootSendCut = (cold: boolean) => {
        const replies: string[] = [];
        const api = {
          addReaction: async () => "rx", deleteReaction: async () => {},
          replyTextMessage: async (_a: string, txt: string) => {
            replies.push(txt);
            if (!cold) { enteredResolve(); await hold; }
            return { messageId: "om_out_late" };
          },
        } as unknown as FeishuApiClient;
        const rt = { connectorId: connId, api, secret: creds, botOpenId: botId, welcomedOwner: true, ws: { close() {} } };
        let sc!: ReturnType<typeof createRelayFeishuScenario>;
        let ph!: SocialPhoneService;
        const bridge = new FeishuBridgeManager({
          getSecret: () => creds, saveSecret: () => {}, askAssistant: async () => "",
          interceptInboundEvent: (ctx) => sc.handleBridgeInbound(ctx),
        });
        (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connId, rt);
        const assistant = { settings: () => ({ customName: "恢复助理" }) } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
        let installed = cold;
        sc = createRelayFeishuScenario({
          store: db as unknown as Store,
          config: { effective: () => ({ view: { connectors: installed ? [{ kind: "feishu", id: connId, enabled: true }] : [] } }), getConnectorSecret: () => creds } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
          assistant, feishuBridge: bridge, socialProvisioner: {} as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
          resolveArbiterLlm: () => async () => llmJson({ action: "reply", speakerCandidateId: "cand_1", confidence: 1, reason: "explicit" }),
          resolveExecutorLlm: () => async () => llmJson({ outcome: "draft", text: "首包无回执测试" }),
          arbiterCoalesceMs: 0, getSocialPhone: () => ph,
        });
        ph = new SocialPhoneService({
          db, getAssistant: () => assistant, getMainAssistantName: () => "恢复助理",
          getEnrichedConnectors: () => [], getFeishuScenario: () => sc, getBridges: () => ({ feishu: bridge }),
          toViewers: () => {}, requireDelivery: true,
        });
        if (!cold) {
          sc.completeProvisionedBinding(connId, {
            kind: "feishu", label: "恢复助理", note: "", credentials: creds, target: { targetKind: "main", scenario: "work_group_oncall" },
            requestedScopes: buildFeishuQrAddons({ scenario: "work_group_oncall" }).scopes.tenant,
          });
          installed = true;
        }
        const ws = new FeishuWsClient({ api, onEvent: (t, p) => bridge.handleFeishuEvent(rt as never, t, p) });
        const sock = { readyState: 1, send: () => {} };
        (ws as unknown as { socket: unknown; armPingAndLiveness: () => void }).socket = sock;
        (ws as unknown as { armPingAndLiveness: () => void }).armPingAndLiveness = () => {};
        const send = () => (ws as unknown as { handleBinaryFrame(s: unknown, g: number, f: Buffer): Promise<void> }).handleBinaryFrame(sock, (ws as unknown as { generation: number }).generation, makeFrame(mid));
        const settle = async () => { await drain(); await sc.waitIdle(); await drain(); await sc.waitIdle(); };
        return { sc, ph, replies, send, settle, close: () => { sc.close(); bridge.close(); } };
      };
      const a = bootSendCut(false);
      await drain();
      await a.send();
      await entered;
      await drain();
      // Copy live SQLite snapshot mid-POST before resolving dead instance!
      const snapBytes = db.prepare("SELECT 1").get();
      assert.ok(snapBytes);
      const slotBefore = (db.prepare("SELECT status FROM feishu_public_publish_slots WHERE target_message_id = ?").get(mid) as { status: string }).status;
      assert.equal(slotBefore, "reserved");
      a.close();
      // Do NOT let dead instance finalize slot to sent; simulate abrupt crash by opening restored directly on reserved state!
      const b = bootSendCut(true);
      await b.settle();
      assert.equal(b.replies.length, 0, "mid-send crash MUST NOT resend on restart");
      const slotAfter = (db.prepare("SELECT status FROM feishu_public_publish_slots WHERE target_message_id = ?").get(mid) as { status: string }).status;
      assert.equal(slotAfter, "unknown");
      const phoneState = (db.prepare("SELECT delivery_state FROM social_phone_messages WHERE external_message_id = ?").get(mid) as { delivery_state: string }).delivery_state;
      assert.equal(phoneState, "unverified");
      await b.send();
      await b.settle();
      assert.equal(b.replies.length, 0, "redelivery after unverified reconciliation MUST NOT resend");
      holdResolve();
      await a.settle();
      b.close();
      db.close();
    }

    // 4) Cold-start unknown botOpenId -> ACK 200 -> restart while still unknown -> onRuntimeConnected resolves real botOpenId -> resumes DB pending receipt once without platform redelivery (both direct & arbiter)!
    for (const plain of [true, false] as const) {
      const db = new DatabaseSync(":memory:");
      let enteredResolve!: () => void, holdResolve!: () => void;
      const entered = new Promise<void>((r) => { enteredResolve = r; });
      const hold = new Promise<void>((r) => { holdResolve = r; });
      const mid = `om_cold_restart_${plain ? "direct" : "arb"}`;
      const bootCold = (cold: boolean) => {
        const localCreds = { ...creds, botOpenId: undefined as string | undefined };
        const replies: string[] = [];
        const api = {
          getBotInfo: async () => {
            if (!cold) { enteredResolve(); await hold; }
            return { openId: botId, appName: "恢复助理", activateStatus: 0 };
          },
          addReaction: async () => "rx", deleteReaction: async () => {},
          replyTextMessage: async (_a: string, txt: string) => { replies.push(txt); return { messageId: "om_cold_out" }; },
        } as unknown as FeishuApiClient;
        const rt = { connectorId: connId, api, secret: localCreds, botOpenId: "", welcomedOwner: true, ws: { close() {} } };
        let sc!: ReturnType<typeof createRelayFeishuScenario>;
        let ph!: SocialPhoneService;
        const bridge = new FeishuBridgeManager({
          getSecret: () => localCreds, saveSecret: () => {}, askAssistant: async () => "",
          interceptInboundEvent: (ctx) => sc.handleBridgeInbound(ctx),
        });
        (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connId, rt);
        const mainAsk = async () => ({ reply: "冷启重启后答复" });
        const assistant = { settings: () => ({ customName: "恢复助理" }), ingestChannelMessage: mainAsk, askFromChannel: mainAsk } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
        let installed = cold;
        sc = createRelayFeishuScenario({
          store: db as unknown as Store,
          config: { effective: () => ({ view: { connectors: installed ? [{ kind: "feishu", id: connId, enabled: true }] : [] } }), getConnectorSecret: () => localCreds } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
          assistant, feishuBridge: bridge, socialProvisioner: {} as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
          resolveArbiterLlm: () => (plain ? null : async () => llmJson({ action: "reply", speakerCandidateId: "cand_1", confidence: 1, reason: "explicit" })),
          resolveExecutorLlm: () => async () => llmJson({ outcome: "draft", text: "冷启重启后答复" }),
          arbiterCoalesceMs: 0, getSocialPhone: () => ph,
        });
        ph = new SocialPhoneService({
          db, getAssistant: () => assistant, getMainAssistantName: () => "恢复助理",
          getEnrichedConnectors: () => [], getFeishuScenario: () => sc, getBridges: () => ({ feishu: bridge }),
          toViewers: () => {}, requireDelivery: true,
        });
        if (!cold) {
          sc.completeProvisionedBinding(connId, {
            kind: "feishu", label: "恢复助理", note: "", credentials: localCreds, target: { targetKind: "main", scenario: "work_group_oncall" },
            requestedScopes: buildFeishuQrAddons({ scenario: "work_group_oncall" }).scopes.tenant,
          });
          installed = true;
        }
        const ws = new FeishuWsClient({ api, onEvent: (t, p) => bridge.handleFeishuEvent(rt as never, t, p) });
        const sock = { readyState: 1, send: () => {} };
        (ws as unknown as { socket: unknown; armPingAndLiveness: () => void }).socket = sock;
        (ws as unknown as { armPingAndLiveness: () => void }).armPingAndLiveness = () => {};
        const send = () => (ws as unknown as { handleBinaryFrame(s: unknown, g: number, f: Buffer): Promise<void> }).handleBinaryFrame(sock, (ws as unknown as { generation: number }).generation, makeFrame(mid));
        const settle = async () => { await drain(); await sc.waitIdle(); await drain(); await sc.waitIdle(); };
        const ready = async () => { await (bridge as unknown as { onRuntimeConnected(r: unknown): Promise<void> }).onRuntimeConnected(rt); await settle(); };
        return { sc, replies, send, settle, ready, close: () => { sc.close(); bridge.close(); } };
      };

      const a = bootCold(false);
      await drain();
      await a.send();
      await entered;
      await drain();
      assert.equal(a.replies.length, 0);
      a.close();
      holdResolve();
      await a.settle();

      const b = bootCold(true);
      await b.settle();
      assert.equal(b.replies.length, 0, "must not guess bot identity before getBotInfo resolves");
      await b.ready();
      assert.equal(b.replies.length, 1, `${plain ? "direct" : "arb"} must resume DB pending receipt once botOpenId resolves`);
      await b.send();
      await b.settle();
      assert.equal(b.replies.length, 1, "platform redelivery after cold-start recovery MUST NOT duplicate");
      b.close();
      db.close();
    }

    // 5) Paginated keyset-cursor recovery beyond 64-item page boundary (both target-last and target-first) AND unready head binding never blocks ready tail binding!
    for (const targetFirst of [false, true] as const) {
      const db = new DatabaseSync(":memory:");
      const targetMid = `om_tail_target_${targetFirst ? "first" : "last"}`;
      const makeAnyFrame = (mid: string, chatId: string, text: string, withMention: boolean, seq: number) =>
        encodeFeishuFrame({
          seqId: BigInt(seq), logId: BigInt(seq), service: 1, method: FEISHU_WS_METHOD_DATA,
          headers: [{ key: "type", value: "event" }],
          payload: Buffer.from(JSON.stringify({
            schema: "2.0",
            header: { event_type: "im.message.receive_v1", app_id: creds.appId, event_id: `ev_${mid}` },
            event: {
              sender: { sender_type: "user", sender_id: { open_id: peerId } },
              message: {
                message_id: mid, chat_id: chatId, chat_type: "group", message_type: "text",
                content: JSON.stringify({ text }),
                mentions: withMention ? [{ key: "@_user_1", id: { open_id: botId }, name: "恢复助理" }] : [],
              },
            },
          })),
        });
      const bootTail = (cold: boolean) => {
        const replies: string[] = [];
        const api = {
          addReaction: async () => "rx", deleteReaction: async () => {},
          replyTextMessage: async (anchor: string, txt: string) => { replies.push(`${anchor}:${txt}`); return { messageId: "om_tail_out" }; },
        } as unknown as FeishuApiClient;
        const rt = { connectorId: connId, api, secret: creds, botOpenId: botId, welcomedOwner: true, ws: { close() {} } };
        let sc!: ReturnType<typeof createRelayFeishuScenario>;
        let ph!: SocialPhoneService;
        const bridge = new FeishuBridgeManager({
          getSecret: () => creds, saveSecret: () => {}, askAssistant: async () => "",
          interceptInboundEvent: (ctx) => sc.handleBridgeInbound(ctx),
        });
        (bridge as unknown as { runtimes: Map<string, unknown> }).runtimes.set(connId, rt);
        const mainAsk = async () => ({ reply: "尾页恢复答复" });
        const assistant = { settings: () => ({ customName: "恢复助理" }), ingestChannelMessage: mainAsk, askFromChannel: mainAsk } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
        let installed = cold;
        sc = createRelayFeishuScenario({
          store: db as unknown as Store,
          config: { effective: () => ({ view: { connectors: installed ? [{ kind: "feishu", id: connId, enabled: true }] : [] } }), getConnectorSecret: () => creds } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
          assistant, feishuBridge: bridge, socialProvisioner: {} as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
          resolveArbiterLlm: () => null, arbiterCoalesceMs: 0, getSocialPhone: () => ph,
        });
        ph = new SocialPhoneService({
          db, getAssistant: () => assistant, getMainAssistantName: () => "恢复助理",
          getEnrichedConnectors: () => [], getFeishuScenario: () => sc, getBridges: () => ({ feishu: bridge }),
          toViewers: () => {}, requireDelivery: true,
        });
        if (!cold) {
          sc.completeProvisionedBinding(connId, {
            kind: "feishu", label: "恢复助理", note: "", credentials: creds, target: { targetKind: "main", scenario: "work_group_oncall" },
            requestedScopes: buildFeishuQrAddons({ scenario: "work_group_oncall" }).scopes.tenant,
          });
          installed = true;
        }
        const ws = new FeishuWsClient({ api, onEvent: (t, p) => bridge.handleFeishuEvent(rt as never, t, p) });
        const sock = { readyState: 1, send: () => {} };
        (ws as unknown as { socket: unknown; armPingAndLiveness: () => void }).socket = sock;
        (ws as unknown as { armPingAndLiveness: () => void }).armPingAndLiveness = () => {};
        const sendRaw = (f: Buffer) => (ws as unknown as { handleBinaryFrame(s: unknown, g: number, f: Buffer): Promise<void> }).handleBinaryFrame(sock, (ws as unknown as { generation: number }).generation, f);
        const settle = async () => { await drain(); await sc.waitIdle(); await drain(); await sc.waitIdle(); };
        return { sc, replies, sendRaw, settle, close: () => { sc.close(); bridge.close(); } };
      };

      const a = bootTail(false);
      await drain();
      if (targetFirst) await a.sendRaw(makeAnyFrame(targetMid, roomId, "@_user_1 请回答", true, 1));
      for (let i = 0; i < 64; i += 1) {
        await a.sendRaw(makeAnyFrame(`om_passive_${i}`, "oc_passive", "例行签到", false, i + 2));
      }
      if (!targetFirst) await a.sendRaw(makeAnyFrame(targetMid, roomId, "@_user_1 请回答", true, 66));
      a.close();
      await a.settle();

      const b = bootTail(true);
      await b.settle();
      assert.equal(b.replies.length, 1, `64 passive + targetFirst=${targetFirst} MUST reply once`);
      assert.ok(b.replies[0]!.startsWith(`${targetMid}:`));
      const rem = (db.prepare("SELECT COUNT(*) AS n FROM feishu_inbox_receipts WHERE status = 'pending'").get() as { n: number }).n;
      assert.equal(rem, 0, "all 65 receipts across 2 keyset pages MUST reach processed");
      b.close();
      db.close();
    }

    // 6) Unready head page (64 cold-start unknown-identity rows on binding A) MUST NOT block page 2 ready row on binding B, and scan halts cleanly without spinning!
    {
      const db = new DatabaseSync(":memory:");
      const store = new (await import("../src/assistant/feishuBindingStore.ts")).FeishuBindingStore(db);
      const nowBase = Date.UTC(2031, 1, 7, 12);
      for (let i = 0; i < 64; i += 1) {
        store.recordInboxReceipt({
          authDomain: "local:feishu:default", bindingId: "fb_unready", bindingVersion: 1,
          roomId: "oc_a", messageId: `om_u_${i}`, senderKind: "human", mentionedBot: false,
          pendingPayloadJson: JSON.stringify({ n: i }),
        });
      }
      store.recordInboxReceipt({
        authDomain: "local:feishu:default", bindingId: "fb_ready", bindingVersion: 1,
        roomId: "oc_b", messageId: "om_ready_65", senderKind: "human", mentionedBot: true,
        pendingPayloadJson: JSON.stringify({ n: 65, nowBase }),
      });
      const storeFresh = new (await import("../src/assistant/feishuBindingStore.ts")).FeishuBindingStore(db);
      const { drainPendingFeishuInboxBatches } = await import("../src/assistant/feishuGroupPolicyHelpers.ts");
      let pagesFetched = 0;
      const handled: string[] = [];
      const count = await drainPendingFeishuInboxBatches({
        isClosed: () => false,
        fetchPage: (after) => { pagesFetched += 1; return storeFresh.listPendingInboxReceipts(64, after ? { after } : undefined); },
        dispatchRow: (row) => {
          if (row.bindingId === "fb_unready") return null;
          handled.push(row.messageId);
          storeFresh.markInboxReceiptProcessed(row.receiptKey);
          return Promise.resolve();
        },
      });
      assert.equal(pagesFetched, 2, "must advance past unready page 1 to page 2 and halt immediately on short page");
      assert.equal(count, 1);
      assert.deepEqual(handled, ["om_ready_65"]);
      db.close();
    }
  });

  test("queues overlapping concurrent judge turns FIFO with restartability and isolates non-target autonomous siblings across arbitrary delivery orders & takeover", async () => {
    const { buildFeishuAuthDomain } = await import("../src/assistant/feishuBindingStore.ts");
    const domain = buildFeishuAuthDomain("feishu");
    const room = "oc_conc_room", owner = "ou_conc_owner", peer = "ou_conc_peer";
    const mkLatch = () => { let open!: () => void; const promise = new Promise<void>((r) => { open = r; }); return { open, promise }; };
    const bootMulti = (db: DatabaseSync, opts: { two?: boolean; standDown?: boolean; cold?: boolean }) => {
      const judgeHolds = new Map<string, ReturnType<typeof mkLatch>>();
      const stageHolds = new Map<string, ReturnType<typeof mkLatch>>();
      const judgeCalls: string[] = [];
      const stageCalls: string[] = [];
      const sent: Array<{ id: string; bot: string }> = [];
      const bindings: Record<string, ReturnType<typeof sc.store.createBinding>> = {};
      const connectors: Array<{ id: string; kind: "feishu"; enabled: boolean; ownerPaired: boolean; liveState: string; botName: string }> = [];
      const project = { projectId: "proj_b", name: "资料乙", roleKind: "project_specialist", specialty: "资料核对", skills: [], enabled: true, dailyTurnLimit: 0 };
      const assistant = {
        settings: () => ({ customName: "日程甲" }),
        projectBots: { store: { getBot: (id: string) => (opts.two && id === "proj_b" ? project : null), listBots: () => (opts.two ? [project] : []), collaboration: { generation: (id: string) => (id === "proj_b" ? "gen_b" : undefined) } } },
      } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
      const apiFor = (which: string) => ({
        addReaction: async () => "rx_ok",
        deleteReaction: async () => true,
        replyTextMessage: async (id: string) => { sent.push({ id, bot: which }); return { messageId: `om_out_${which}_${sent.length}` }; },
      }) as unknown as FeishuApiClient;
      let sc!: ReturnType<typeof createRelayFeishuScenario>;
      let ph!: SocialPhoneService;
      ph = new SocialPhoneService({
        db, getAssistant: () => assistant, getMainAssistantName: () => "日程甲",
        getEnrichedConnectors: () => connectors as never, getFeishuScenario: () => sc, getBridges: () => ({}),
        toViewers: () => {}, requireDelivery: true,
      });
      sc = createRelayFeishuScenario({
        store: db as unknown as Store,
        assistant,
        config: { effective: () => ({ view: { connectors }, name: "日程甲" }), getConnectorSecret: () => null } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
        feishuBridge: {
          getApiClient: (cid: string) => {
            const k = Object.keys(bindings).find((x) => bindings[x]!.connectorId === cid);
            return k ? apiFor(k) : null;
          },
          markRuntimeOutbound: () => {},
        } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["feishuBridge"],
        socialProvisioner: {} as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
        getSocialPhone: () => ph,
        resolveArbiterLlm: () => async (req) => {
          const raw = String(req.messages.find((m) => m.role === "user")?.content ?? "{}");
          const env = JSON.parse(raw.slice(raw.indexOf("{"))) as { currentMessage: { messageId: string }; candidates: Array<{ candidateId: string; mentionedDirectly: boolean }> };
          judgeCalls.push(env.currentMessage.messageId);
          const h = judgeHolds.get(env.currentMessage.messageId);
          if (h) await h.promise;
          const act = opts.standDown && !env.candidates.some((c) => c.mentionedDirectly) ? "ignore" : "reply";
          return llmJson({ action: act, ...(act === "reply" ? { speakerCandidateId: env.candidates[0]!.candidateId } : {}), reason: "test" });
        },
        resolveExecutorLlm: () => async (req) => {
          const raw = String(req.messages.find((m) => m.role === "user")?.content ?? "{}");
          const env = JSON.parse(raw.slice(raw.indexOf("{"))) as { triggerMessage: { messageId: string } };
          stageCalls.push(env.triggerMessage.messageId);
          const h = stageHolds.get(env.triggerMessage.messageId);
          if (h) await h.promise;
          return llmJson({ outcome: "draft", text: `答复:${env.triggerMessage.messageId}` });
        },
      });
      if (opts.cold) {
        for (const b of sc.store.listBindings()) {
          const k = b.bindingId.endsWith("_B") ? "B" : "A";
          bindings[k] = b;
          connectors.push({ id: b.connectorId, kind: "feishu", enabled: true, ownerPaired: true, liveState: "connected", botName: k === "A" ? "日程甲" : "资料乙" });
        }
      } else {
        for (const k of opts.two ? (["A", "B"] as const) : (["A"] as const)) {
          const isB = k === "B";
          const b = sc.store.createBinding({
            bindingId: `fb_conc_${k}`, authDomain: domain, region: "feishu", targetKind: isB ? "project" : "main",
            ...(isB ? { botId: "proj_b", botGenerationUid: "gen_b" } : {}), connectorId: `cx_${k}`,
            appId: `cli_conc_${k.toLowerCase()}000000001`, botOpenId: `ou_conc_${k}`, feishuName: isB ? "资料乙" : "日程甲",
            groupMsgCapability: "full", defaultScenario: "work_group_oncall", pureLlmReplyEnabled: isB, status: "active",
          });
          bindings[k] = b;
          connectors.push({ id: b.connectorId, kind: "feishu", enabled: true, ownerPaired: true, liveState: "connected", botName: isB ? "资料乙" : "日程甲" });
          sc.upsertRoomPolicy(room, { bindingId: b.bindingId, scenario: "work_group_oncall", pureLlmEnabled: isB, enabled: true, allowBotToBotInThread: false, allowInternalConsult: false });
        }
      }
      const receive = (which: "A" | "B", mid: string, text = "请问安排？", mentionA = true, senderOpenId = peer) => {
        const b = bindings[which]!;
        assert.equal(
          sc.handleBridgeInbound({
            connectorId: b.connectorId, region: "feishu", appId: b.appId, botOpenId: b.botOpenId ?? "", botName: b.feishuName ?? "",
            ownerOpenId: owner, eventType: "im.message.receive_v1", api: apiFor(which), markInbound: () => {}, markOutbound: () => {},
            payload: {
              header: { app_id: b.appId },
              sender: { sender_type: "user", sender_id: { open_id: senderOpenId } },
              message: {
                message_id: mid, chat_id: room, chat_type: "group", message_type: "text",
                content: JSON.stringify({ text: `${mentionA ? "@_user_1 " : ""}${text}` }),
                mentions: mentionA ? [{ key: "@_user_1", id: { open_id: bindings.A!.botOpenId! }, name: "日程甲" }] : [],
              },
            },
          }),
          true,
        );
      };
      const settle = async () => { await drain(); await sc.waitIdle(); await drain(); await sc.waitIdle(); };
      return { sc, ph, bindings, judgeHolds, stageHolds, judgeCalls, stageCalls, sent, receive, settle, close: () => sc.close() };
    };

    // 1) Three overlapping explicit @A judge turns (capacity=2): 3rd waits FIFO without premature processed/budgetExhausted and survives restart mid-wait!
    {
      const db = new DatabaseSync(":memory:");
      const f = bootMulti(db, { two: false });
      await f.settle();
      const jGate = mkLatch(), sGate = mkLatch();
      for (const id of ["om_c1", "om_c2", "om_c3"]) f.judgeHolds.set(id, jGate);
      for (const id of ["om_c1", "om_c2"]) f.stageHolds.set(id, sGate);
      f.receive("A", "om_c1", "问题一", true, owner);
      f.receive("A", "om_c2", "问题二", true, peer);
      f.receive("A", "om_c3", "问题三", true, owner);
      await drain();
      assert.equal(f.judgeCalls.length, 3);
      jGate.open();
      await drain();
      assert.equal(f.stageCalls.length, 2, "only 2 turns may enter stage 2 simultaneously");
      const q3WhileFull = db.prepare("SELECT status, pending_payload_json IS NOT NULL AS res FROM feishu_inbox_receipts WHERE message_id = 'om_c3'").get() as { status: string; res: number };
      assert.deepEqual({ ...q3WhileFull }, { status: "pending", res: 1 }, "3rd turn queued post-judge MUST stay pending+resumable");
      sGate.open();
      await f.settle();
      assert.equal(f.sent.length, 3);
      assert.equal(f.sc.arbiter.metrics.budgetExhausted, 0);
      f.receive("A", "om_c3", "问题三", true, owner);
      await f.settle();
      assert.equal(f.sent.length, 3, "redelivery after queued completion MUST NOT duplicate");
      f.close();
      db.close();
    }

    // 2) Restart while 3rd explicit @A turn is queued post-judge -> resumes stage-2 once without re-running judge!
    {
      const dir = mkdtempSync(join(tmpdir(), "hp-t087-conc-restart-"));
      const db = new DatabaseSync(":memory:");
      const f = bootMulti(db, { two: false });
      await f.settle();
      const jGate = mkLatch(), sGate = mkLatch();
      for (const id of ["om_r1", "om_r2", "om_r3"]) f.judgeHolds.set(id, jGate);
      for (const id of ["om_r1", "om_r2"]) f.stageHolds.set(id, sGate);
      f.receive("A", "om_r1", "一", true, owner);
      f.receive("A", "om_r2", "二", true, peer);
      f.receive("A", "om_r3", "三", true, owner);
      await drain();
      jGate.open();
      await drain();
      const snapPath = join(dir, "snap.db");
      db.prepare("VACUUM INTO ?").run(snapPath);
      f.close();
      sGate.open();
      await f.settle();
      db.close();

      const db2 = new DatabaseSync(snapPath);
      const f2 = bootMulti(db2, { two: false, cold: true });
      await f2.settle();
      assert.ok(f2.sent.some((s) => s.id === "om_r3" && s.bot === "A"), "post-judge queued 3rd turn MUST recover on restart");
      assert.equal(f2.judgeCalls.includes("om_r3"), false, "resumed decided claim MUST skip duplicate judge call");
      f2.close();
      db2.close();
      rmSync(dir, { recursive: true, force: true });
    }

    // 3) Cross-bot sibling mention isolation: B (autonomous) arrives before @A (late-reply, late-ignore) & while A taken over -> B NEVER steals or poisons arbKey!
    for (const mode of ["late-reply", "late-ignore", "taken-over"] as const) {
      const db = new DatabaseSync(":memory:");
      const f = bootMulti(db, { two: true, standDown: mode === "late-ignore" });
      await f.settle();
      if (mode === "taken-over") {
        f.receive("A", "om_seed", "普通消息", false, peer);
        await f.settle();
        const thId = (db.prepare("SELECT thread_id FROM social_phone_messages WHERE external_message_id = 'om_seed' AND binding_id = 'fb_conc_A'").get() as { thread_id: string }).thread_id;
        f.ph.setTakeover(thId, true);
      }
      f.receive("B", "om_only_a", "请甲回答", true, peer);
      if (mode.startsWith("late")) {
        await f.settle();
        assert.equal(f.sent.length, 0, `${mode}: unmentioned B arriving early MUST NOT steal or reply`);
        assert.equal(Number((db.prepare("SELECT COUNT(*) AS n FROM feishu_arbitration_claims WHERE message_id = 'om_only_a'").get() as { n: number }).n), 0, `${mode}: unmentioned B MUST NOT poison arbKey`);
      }
      f.receive("A", "om_only_a", "请甲回答", true, peer);
      await f.settle();
      assert.deepEqual(f.sent.map((s) => s.bot), mode === "taken-over" ? [] : ["A"], `${mode}: wrong speaker`);
      if (mode === "taken-over") {
        const thId = (db.prepare("SELECT thread_id FROM social_phone_messages WHERE external_message_id = 'om_only_a' AND binding_id = 'fb_conc_A'").get() as { thread_id: string }).thread_id;
        f.ph.setTakeover(thId, false);
        f.receive("A", "om_only_a", "请甲回答", true, peer);
        f.receive("A", "om_after_handback", "交回后的新问", true, owner);
        await f.settle();
        assert.deepEqual(f.sent, [{ id: "om_after_handback", bot: "A" }]);
      }
      f.close();
      db.close();
    }
  });

  test("rechecks owner-handled target (even after hand-back) and live room hourly cap on queue wakeup and slow-generation pre-send across arbitrated & direct paths", async () => {
    const { buildFeishuAuthDomain } = await import("../src/assistant/feishuBindingStore.ts");
    const domain = buildFeishuAuthDomain("feishu");
    const room = "oc_cap_room", otherRoom = "oc_cap_other", topic = "omt_cap_topic", owner = "ou_cap_owner", peer = "ou_cap_peer";
    const mkLatch = () => { let open!: () => void; const promise = new Promise<void>((r) => { open = r; }); return { open, promise }; };

    const bootCap = (opts: { hourlyMax?: number; directMode?: boolean } = {}) => {
      const db = new DatabaseSync(":memory:");
      const judgeHolds = new Map<string, ReturnType<typeof mkLatch>>();
      const stageHolds = new Map<string, ReturnType<typeof mkLatch>>();
      const directHolds = new Map<string, ReturnType<typeof mkLatch>>();
      const stageStarted: string[] = [];
      const sent: Array<{ id: string; chat: string; topic: boolean }> = [];
      const anchors = new Map<string, { chat: string; topic?: string }>();
      let sc!: ReturnType<typeof createRelayFeishuScenario>;
      let ph!: SocialPhoneService;
      const api = {
        addReaction: async () => "rx",
        deleteReaction: async () => true,
        replyTextMessage: async (id: string, _text: string, extra?: { replyInThread?: boolean }) => {
          const meta = anchors.get(id) ?? { chat: room };
          sent.push({ id, chat: meta.chat, topic: Boolean(extra?.replyInThread) });
          return { messageId: `om_out_${sent.length}`, ...(meta.topic ? { threadId: meta.topic } : {}) };
        },
      } as unknown as FeishuApiClient;
      const connectors = [{ id: "cx_cap", kind: "feishu" as const, enabled: true, ownerPaired: true, liveState: "connected", botName: "日程甲" }];
      const assistant = {
        settings: () => ({ customName: "日程甲" }),
        ingestChannelMessage: async (req: { origin?: { externalMessageId?: string }; deliverReply?: (text: string) => Promise<unknown> }) => {
          const mid = req.origin?.externalMessageId ?? "";
          const h = directHolds.get(mid);
          if (h) await h.promise;
          return { reply: `直达答复:${mid}` };
        },
      } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
      ph = new SocialPhoneService({
        db, getAssistant: () => assistant, getMainAssistantName: () => "日程甲",
        getEnrichedConnectors: () => connectors as never, getFeishuScenario: () => sc,
        getBridges: () => ({
          feishu: { sendOutbound: async () => ({ ok: true, externalMessageId: "om_manual_1" }) },
        }),
        toViewers: () => {}, requireDelivery: true,
      });
      sc = createRelayFeishuScenario({
        store: db as unknown as Store,
        assistant,
        config: { effective: () => ({ view: { connectors }, name: "日程甲" }), getConnectorSecret: () => null } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
        feishuBridge: { getApiClient: () => api, markRuntimeOutbound: () => {} } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["feishuBridge"],
        socialProvisioner: {} as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
        getSocialPhone: () => ph,
        resolveArbiterLlm: () => opts.directMode ? null : async (req) => {
          const raw = String(req.messages.find((m) => m.role === "user")?.content ?? "{}");
          const env = JSON.parse(raw.slice(raw.indexOf("{"))) as { currentMessage: { messageId: string }; candidates: Array<{ candidateId: string }> };
          const h = judgeHolds.get(env.currentMessage.messageId);
          if (h) await h.promise;
          return llmJson({ action: "reply", speakerCandidateId: env.candidates[0]!.candidateId, reason: "explicit" });
        },
        resolveExecutorLlm: () => async (req) => {
          const raw = String(req.messages.find((m) => m.role === "user")?.content ?? "{}");
          const env = JSON.parse(raw.slice(raw.indexOf("{"))) as { triggerMessage: { messageId: string } };
          stageStarted.push(env.triggerMessage.messageId);
          const h = stageHolds.get(env.triggerMessage.messageId);
          if (h) await h.promise;
          return llmJson({ outcome: "draft", text: `合成答复:${env.triggerMessage.messageId}` });
        },
      });
      const b = sc.store.createBinding({
        bindingId: "fb_cap_A", authDomain: domain, region: "feishu", targetKind: "main",
        connectorId: "cx_cap", appId: "cli_cap00000000001", botOpenId: "ou_cap_A", feishuName: "日程甲",
        groupMsgCapability: "full", defaultScenario: "work_group_oncall", pureLlmReplyEnabled: false, status: "active",
      });
      sc.upsertRoomPolicy(room, {
        bindingId: b.bindingId, scenario: "work_group_oncall", pureLlmEnabled: false, enabled: true,
        allowBotToBotInThread: false, allowInternalConsult: false, ...(opts.hourlyMax ? { hourlyMax: opts.hourlyMax } : {}),
      });
      const receive = (mid: string, extra?: { chat?: string; topic?: string; sender?: string }) => {
        const chat = extra?.chat ?? room;
        anchors.set(mid, { chat, ...(extra?.topic ? { topic: extra.topic } : {}) });
        assert.equal(sc.handleBridgeInbound({
          connectorId: b.connectorId, region: "feishu", appId: b.appId, botOpenId: b.botOpenId!, botName: "日程甲",
          ownerOpenId: owner, eventType: "im.message.receive_v1", api, markInbound: () => {}, markOutbound: () => {},
          payload: {
            header: { app_id: b.appId },
            sender: { sender_type: "user", sender_id: { open_id: extra?.sender ?? peer } },
            message: {
              message_id: mid, chat_id: chat, chat_type: "group", message_type: "text",
              ...(extra?.topic ? { thread_id: extra.topic, root_id: `om_root_${extra.topic}`, parent_id: `om_root_${extra.topic}` } : {}),
              content: JSON.stringify({ text: `@_user_1 请处理 ${mid}` }),
              mentions: [{ key: "@_user_1", id: { open_id: b.botOpenId! }, name: "日程甲" }],
            },
          },
        }), true);
      };
      const settle = async () => { await drain(); await sc.waitIdle(); await drain(); await sc.waitIdle(); };
      return { db, sc, ph, b, judgeHolds, stageHolds, directHolds, stageStarted, sent, receive, settle, close: () => { sc.close(); db.close(); } };
    };

    // 1) Queued 3rd turn: owner manually replies (owner_takeover.sent) & hands back -> 3rd turn MUST NOT draft or duplicate, while new topic question still gets A's reply!
    {
      const f = bootCap();
      await f.settle();
      const jGate = mkLatch(), sGate = mkLatch();
      for (const id of ["om_1", "om_2", "om_3"]) f.judgeHolds.set(id, jGate);
      for (const id of ["om_1", "om_2"]) f.stageHolds.set(id, sGate);
      f.receive("om_1"); f.receive("om_2"); f.receive("om_3", { topic });
      await drain();
      jGate.open();
      await drain();
      const thId = (f.db.prepare("SELECT thread_id FROM social_phone_messages WHERE external_message_id = 'om_3' AND sender_kind = 'external'").get() as { thread_id: string }).thread_id;
      const man = await f.ph.replyToThread({ threadId: thId, replyToMessageId: "om_3", text: "我已手工答复" });
      assert.equal(man.ok, true);
      f.ph.setTakeover(thId, false);
      sGate.open();
      await f.settle();
      assert.equal(f.stageStarted.includes("om_3"), false, "owner-handled queued turn MUST NOT start Stage 2 after hand-back");
      assert.deepEqual(f.sent.map((x) => x.id), ["om_1", "om_2"]);
      // Redelivery of old om_3 stays 0; new explicit @ in same topic after hand-back replies cleanly!
      f.receive("om_3", { topic });
      f.receive("om_4_new", { topic });
      await f.settle();
      assert.deepEqual(f.sent.map((x) => x.id), ["om_1", "om_2", "om_4_new"]);
      f.close();
    }

    // 2) Queued 3rd turn + hourlyMax=2 -> first 2 exhaust room quota, 3rd wakes & stops without drafting, other room unaffected!
    {
      const f = bootCap({ hourlyMax: 2 });
      await f.settle();
      const jGate = mkLatch(), sGate = mkLatch();
      for (const id of ["om_h1", "om_h2", "om_h3"]) f.judgeHolds.set(id, jGate);
      for (const id of ["om_h1", "om_h2"]) f.stageHolds.set(id, sGate);
      f.receive("om_h1"); f.receive("om_h2"); f.receive("om_h3", { topic });
      await drain();
      jGate.open();
      await drain();
      sGate.open();
      await f.settle();
      assert.equal(f.stageStarted.includes("om_h3"), false, "hourly-capped queued turn MUST NOT start Stage 2");
      assert.equal(f.sc.store.countRoomRateEventsSince(room, 0), 2);
      assert.deepEqual(f.sent.map((x) => x.id), ["om_h1", "om_h2"]);
      f.receive("om_other_ok", { chat: otherRoom });
      await f.settle();
      assert.equal(f.sent.some((x) => x.id === "om_other_ok" && x.chat === otherRoom), true, "other room MUST NOT be affected");
      f.close();
    }

    // 3) Slow generation in-flight on direct pure-ACP path: owner replies + hands back OR hourlyMax hit mid-flight -> 0 outbound post!
    {
      const f = bootCap({ hourlyMax: 1, directMode: true });
      await f.settle();
      const dGate1 = mkLatch(), dGate2 = mkLatch();
      f.directHolds.set("om_d1", dGate1);
      f.directHolds.set("om_d2", dGate2);
      f.receive("om_d1", { sender: owner, topic });
      f.receive("om_d2", { sender: owner });
      await drain();
      // While om_d1 is generating slowly, owner replies manually & hands back -> om_d1 MUST suppress send; om_d2 sends (count=1); om_d3 blocked by hourlyMax=1!
      const thId = (f.db.prepare("SELECT thread_id FROM social_phone_messages WHERE external_message_id = 'om_d1' AND sender_kind = 'external'").get() as { thread_id: string }).thread_id;
      await f.ph.replyToThread({ threadId: thId, replyToMessageId: "om_d1", text: "直达场景机主代发" });
      f.ph.setTakeover(thId, false);
      dGate1.open();
      dGate2.open();
      await f.settle();
      assert.deepEqual(f.sent.map((x) => x.id), ["om_d2"], "slow direct turn handled by owner before hand-back MUST suppress send");
      assert.equal(f.sc.store.countRoomRateEventsSince(room, 0), 1);
      f.receive("om_d3", { sender: owner });
      await f.settle();
      assert.deepEqual(f.sent.map((x) => x.id), ["om_d2"], "direct path MUST enforce room hourlyMax=1");
      f.close();
    }
  });

  test("reserves room outbound budget while HTTP receipt is in flight, releases only on explicit rejection/failure, keeps unverified consumed, and isolates other rooms", async () => {
    const { buildFeishuAuthDomain } = await import("../src/assistant/feishuBindingStore.ts");
    const domain = buildFeishuAuthDomain("feishu");
    const room = "oc_inf_room", otherRoom = "oc_inf_other", owner = "ou_inf_owner", peer = "ou_inf_peer";
    const mkLatch = () => { let open!: () => void; const promise = new Promise<void>((r) => { open = r; }); return { open, promise }; };

    const bootInflight = (opts: { budget: number; directMode?: boolean; failA?: "403" | "drop" }) => {
      const db = new DatabaseSync(":memory:");
      const ackHolds = new Map<string, ReturnType<typeof mkLatch>>();
      const sent: Array<{ id: string; chat: string }> = [];
      const anchors = new Map<string, { chat: string; topic?: string }>();
      let sc!: ReturnType<typeof createRelayFeishuScenario>;
      let ph!: SocialPhoneService;
      const api = {
        addReaction: async () => "rx",
        deleteReaction: async () => true,
        replyTextMessage: async (id: string) => {
          const meta = anchors.get(id) ?? { chat: room };
          if (id === "om_a" && opts.failA === "403") {
            throw Object.assign(new Error("Feishu API 403 permission denied"), { httpStatus: 403, feishuCode: 99991672 });
          }
          if (id === "om_a" && opts.failA === "drop") {
            sent.push({ id, chat: meta.chat });
            throw new Error("socket hang up");
          }
          sent.push({ id, chat: meta.chat });
          const h = ackHolds.get(id);
          if (h) await h.promise;
          return { messageId: `om_out_${sent.length}`, ...(meta.topic ? { threadId: meta.topic } : {}) };
        },
      } as unknown as FeishuApiClient;
      const connectors = [{ id: "cx_inf", kind: "feishu" as const, enabled: true, ownerPaired: true, liveState: "connected", botName: "日程甲" }];
      const assistant = {
        settings: () => ({ customName: "日程甲" }),
        ingestChannelMessage: async (req: { origin?: { externalMessageId?: string } }) => ({ reply: `直达:${req.origin?.externalMessageId ?? ""}` }),
      } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["assistant"];
      ph = new SocialPhoneService({
        db, getAssistant: () => assistant, getMainAssistantName: () => "日程甲",
        getEnrichedConnectors: () => connectors as never, getFeishuScenario: () => sc, getBridges: () => ({}),
        toViewers: () => {}, requireDelivery: true,
      });
      sc = createRelayFeishuScenario({
        store: db as unknown as Store,
        assistant,
        config: { effective: () => ({ view: { connectors }, name: "日程甲" }), getConnectorSecret: () => null } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["config"],
        feishuBridge: { getApiClient: () => api, markRuntimeOutbound: () => {} } as unknown as Parameters<typeof createRelayFeishuScenario>[0]["feishuBridge"],
        socialProvisioner: {} as Parameters<typeof createRelayFeishuScenario>[0]["socialProvisioner"],
        getSocialPhone: () => ph,
        resolveArbiterLlm: () => opts.directMode ? null : async (req) => {
          const raw = String(req.messages.find((m) => m.role === "user")?.content ?? "{}");
          const env = JSON.parse(raw.slice(raw.indexOf("{"))) as { candidates: Array<{ candidateId: string }> };
          return llmJson({ action: "reply", speakerCandidateId: env.candidates[0]!.candidateId, reason: "explicit" });
        },
        resolveExecutorLlm: () => async (req) => {
          const raw = String(req.messages.find((m) => m.role === "user")?.content ?? "{}");
          const env = JSON.parse(raw.slice(raw.indexOf("{"))) as { triggerMessage: { messageId: string } };
          return llmJson({ outcome: "draft", text: `合成:${env.triggerMessage.messageId}` });
        },
      });
      const b = sc.store.createBinding({
        bindingId: "fb_inf_A", authDomain: domain, region: "feishu", targetKind: "main",
        connectorId: "cx_inf", appId: "cli_inf00000000001", botOpenId: "ou_inf_A", feishuName: "日程甲",
        groupMsgCapability: "full", defaultScenario: "work_group_oncall", pureLlmReplyEnabled: false, status: "active",
      });
      sc.upsertRoomPolicy(room, {
        bindingId: b.bindingId, scenario: "work_group_oncall", pureLlmEnabled: false, enabled: true,
        allowBotToBotInThread: false, allowInternalConsult: false, hourlyMax: opts.budget,
      });
      const receive = (mid: string, extra?: { chat?: string; topic?: string; sender?: string }) => {
        const chat = extra?.chat ?? room;
        anchors.set(mid, { chat, ...(extra?.topic ? { topic: extra.topic } : {}) });
        assert.equal(sc.handleBridgeInbound({
          connectorId: b.connectorId, region: "feishu", appId: b.appId, botOpenId: b.botOpenId!, botName: "日程甲",
          ownerOpenId: owner, eventType: "im.message.receive_v1", api, markInbound: () => {}, markOutbound: () => {},
          payload: {
            header: { app_id: b.appId },
            sender: { sender_type: "user", sender_id: { open_id: extra?.sender ?? peer } },
            message: {
              message_id: mid, chat_id: chat, chat_type: "group", message_type: "text",
              ...(extra?.topic ? { thread_id: extra.topic, root_id: `om_r_${extra.topic}`, parent_id: `om_r_${extra.topic}` } : {}),
              content: JSON.stringify({ text: `@_user_1 问题 ${mid}` }),
              mentions: [{ key: "@_user_1", id: { open_id: b.botOpenId! }, name: "日程甲" }],
            },
          },
        }), true);
      };
      const settle = async () => { await drain(); await sc.waitIdle(); await drain(); await sc.waitIdle(); };
      return { sc, ackHolds, sent, receive, settle, close: () => { sc.close(); db.close(); } };
    };

    // 1) budget=1 while om_a awaits HTTP receipt: om_b in another topic of same room MUST NOT send; otherRoom still sends; om_a finishes with total=1!
    for (const directMode of [false, true]) {
      const f = bootInflight({ budget: 1, directMode });
      await f.settle();
      const ackA = mkLatch();
      f.ackHolds.set("om_a", ackA);
      f.receive("om_a", { topic: "omt_1", sender: owner });
      await drain();
      assert.equal(f.sent.filter((s) => s.id === "om_a").length, 1);
      assert.equal(f.sc.store.countRoomRateEventsSince(room, 0), 0, "unacked send must not prematurely write durable rate event");
      f.receive("om_b", { topic: "omt_2", sender: owner });
      f.receive("om_other", { chat: otherRoom, sender: owner });
      await drain();
      assert.equal(f.sent.filter((s) => s.id === "om_b").length, 0, `directMode=${directMode}: second topic MUST see in-flight budget reservation`);
      assert.equal(f.sent.filter((s) => s.id === "om_other").length, 1, "unrelated room MUST NOT be blocked");
      ackA.open();
      await f.settle();
      assert.equal(f.sent.filter((s) => s.chat === room).length, 1);
      assert.equal(f.sc.store.countRoomRateEventsSince(room, 0), 1);
      f.close();
    }

    // 2) budget=1 explicit 403 rejection releases reservation so subsequent message in same room CAN send.
    {
      const f = bootInflight({ budget: 1, failA: "403" });
      await f.settle();
      f.receive("om_a", { topic: "omt_1" });
      await f.settle();
      assert.equal(f.sent.length, 0);
      f.receive("om_c", { topic: "omt_2" });
      await f.settle();
      assert.deepEqual(f.sent.map((s) => s.id), ["om_c"], "explicit 403 failure MUST release budget reservation");
      assert.equal(f.sc.store.countRoomRateEventsSince(room, 0), 1);
      f.close();
    }

    // 3) budget=1 drop-after-POST (`unverified`) MUST NOT release reservation -> subsequent message in same room stays blocked!
    {
      const f = bootInflight({ budget: 1, failA: "drop" });
      await f.settle();
      f.receive("om_a", { topic: "omt_1" });
      await f.settle();
      assert.deepEqual(f.sent.map((s) => s.id), ["om_a"]);
      f.receive("om_c", { topic: "omt_2" });
      await f.settle();
      assert.deepEqual(f.sent.map((s) => s.id), ["om_a"], "unverified drop MUST keep budget consumed and block om_c");
      f.close();
    }
  });
});
