/**
 * Unit & Contract Tests for T-072 Feishu Multi-Assistant Scenarios, Binding Store,
 * Dual-Schema Sender Decoding, Rolling Group Context, 5-Layer Loop Guard,
 * Pure-LLM Arbiter Isolation/Fail-Closed, and Parallel Per-Bot QR Provisioning.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  FEISHU_GROUP_CONTEXT_MAX_MESSAGES,
  FEISHU_GROUP_CONTEXT_WINDOW_MS,
  FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH,
  FEISHU_GROUP_SHARED_QPS_LIMIT,
  FEISHU_ROOM_MAX_CONCURRENT_TURNS,
  buildFeishuConsoleUrl,
  clampFeishuBotChainDepth,
  computeFeishuIdentitySyncStates,
  maskFeishuAppId,
} from "@herdr-pocket/protocol";
import {
  FeishuBindingStore,
  FeishuBindingStoreError,
  buildFeishuAuthDomain,
} from "../src/assistant/feishuBindingStore.ts";
import {
  FeishuGroupContextStore,
  decodeFeishuEventSender,
  decodeFeishuRestMessageSender,
  validateFeishuEventReceiverHeader,
} from "../src/assistant/feishuGroupContext.ts";
import { FeishuLoopGuard } from "../src/assistant/feishuLoopGuard.ts";
import {
  FeishuReplyArbiter,
  probeArbiterModelCapability,
  type ArbiterCandidatePublicCard,
} from "../src/assistant/feishuReplyArbiter.ts";
import type { Llm } from "../src/assistant/llm.ts";
import { SocialProvisioner } from "../src/assistant/socialProvision.ts";

function makeTempDb(): { dir: string; dbPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(os.tmpdir(), "herdr-t072-unit-"));
  return {
    dir,
    dbPath: join(dir, "feishu.db"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("T-072 Feishu Scenario Architecture — Unit & Edge-Case Contracts", () => {
  it("computes honest coexisting identity sync states, console URLs, and chain depth clamps", () => {
    assert.deepEqual(
      computeFeishuIdentitySyncStates({
        assistantName: "研发助手",
        groupMsgCapability: "unknown",
        defaultScenario: "owner_dm",
        pureLlmReplyEnabled: false,
        botToBotThreadEnabled: false,
      }),
      ["unknown"],
    );

    assert.deepEqual(
      computeFeishuIdentitySyncStates({
        assistantName: "研发助手",
        feishuName: "研发助手",
        assistantAvatarFingerprint: "fp_same",
        feishuAvatarUrl: "https://s1.feishu.cn/avatar.png",
        feishuAvatarFingerprint: "fp_same",
        groupMsgCapability: "include_bot",
        defaultScenario: "multi_bot_war_room",
        pureLlmReplyEnabled: true,
        botToBotThreadEnabled: true,
        lastProbedAt: 1_700_000_000_000,
      }),
      ["in_sync"],
    );

    // Coexisting drift: name mismatch + unverifiable avatar URL (unknown) + missing include_bot scope.
    const coexisting = computeFeishuIdentitySyncStates({
      assistantName: "研发助手",
      feishuName: "旧名字机器人",
      feishuAvatarUrl: "https://s1.feishu.cn/changed-url.png",
      groupMsgCapability: "full",
      defaultScenario: "multi_bot_war_room",
      pureLlmReplyEnabled: true,
      botToBotThreadEnabled: true,
      lastProbedAt: 1_700_000_000_000,
    });
    assert.ok(coexisting.includes("name_drift"));
    assert.ok(coexisting.includes("unknown"));
    assert.ok(coexisting.includes("scope_missing"));
    assert.ok(!coexisting.includes("in_sync"));

    const avatarDrift = computeFeishuIdentitySyncStates({
      assistantName: "研发助手",
      feishuName: "研发助手",
      assistantAvatarFingerprint: "fp_local_1",
      feishuAvatarUrl: "https://s1.feishu.cn/avatar.png",
      feishuAvatarFingerprint: "fp_remote_2",
      groupMsgCapability: "full",
      defaultScenario: "work_group_oncall",
      pureLlmReplyEnabled: true,
      botToBotThreadEnabled: false,
      lastProbedAt: 1_700_000_000_000,
    });
    assert.deepEqual(avatarDrift, ["avatar_drift"]);

    assert.equal(buildFeishuConsoleUrl("feishu", "cli_a1b2c3d4e5f60001"), "https://open.feishu.cn/app/cli_a1b2c3d4e5f60001/baseinfo");
    assert.equal(buildFeishuConsoleUrl("lark", "cli_a1b2c3d4e5f60001"), "https://open.larksuite.com/app/cli_a1b2c3d4e5f60001/baseinfo");
    assert.equal(maskFeishuAppId("cli_a1b2c3d4e5f60001"), "cli_a1b2...0001");
    assert.equal(clampFeishuBotChainDepth(99), FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH);
    assert.equal(clampFeishuBotChainDepth(-5), 0);
  });

  it("decodes both WS receive_v1 (`user|bot`) and REST (`user|app`) senders and isolates header.app_id as receiver only", () => {
    const wsHuman = decodeFeishuEventSender({ sender_type: "user", sender_id: { open_id: "ou_human_1" } });
    assert.equal(wsHuman.kind, "human");
    assert.equal(wsHuman.openId, "ou_human_1");

    const wsBot = decodeFeishuEventSender({ sender_type: "bot", sender_id: { open_id: "ou_bot_2" } });
    assert.equal(wsBot.kind, "bot");
    assert.equal(wsBot.openId, "ou_bot_2");

    const wsUnknown = decodeFeishuEventSender({ sender_type: "anonymous", sender_id: {} });
    assert.equal(wsUnknown.kind, "unknown");

    const restHuman = decodeFeishuRestMessageSender({ sender_type: "user", id_type: "open_id", id: "ou_rest_1" });
    assert.equal(restHuman.kind, "human");
    assert.equal(restHuman.openId, "ou_rest_1");

    const restAppBot = decodeFeishuRestMessageSender({ sender_type: "app", id_type: "app_id", id: "cli_1111222233334444" });
    assert.equal(restAppBot.kind, "bot");
    assert.equal(restAppBot.idType, "app_id");
    assert.equal(restAppBot.appId, "cli_1111222233334444");

    // header.app_id identifies receiving application only; mismatch must be rejected.
    const okHdr = validateFeishuEventReceiverHeader(
      { header: { app_id: "cli_recv_1", tenant_key: "t_demo" } },
      "cli_recv_1",
    );
    assert.equal(okHdr.ok, true);
    assert.equal(okHdr.tenantKey, "t_demo");

    const badHdr = validateFeishuEventReceiverHeader(
      { header: { app_id: "cli_other_9" } },
      "cli_recv_1",
    );
    assert.equal(badHdr.ok, false);
  });

  it("enforces rolling group context bounds (20 msgs / 15 min), visibility intersection, thread isolation, and recall redaction", () => {
    let now = 1_700_000_000_000;
    const ctx = new FeishuGroupContextStore({ now: () => now });
    const domain = buildFeishuAuthDomain("feishu", "tenant_a");

    // Push 25 messages visible to both A and B.
    for (let i = 0; i < 25; i += 1) {
      now += 1_000;
      ctx.recordMessage({
        authDomain: domain, roomId: "oc_room_1", messageId: `om_${i}`,
        senderKind: "human", senderId: "ou_u1", text: `msg-${i}`, visibleToBindingId: "fb_a",
      });
      ctx.recordMessage({
        authDomain: domain, roomId: "oc_room_1", messageId: `om_${i}`,
        senderKind: "human", senderId: "ou_u1", text: `msg-${i}`, visibleToBindingId: "fb_b",
      });
    }
    // Add one message visible ONLY to A (never to B).
    now += 1_000;
    ctx.recordMessage({
      authDomain: domain, roomId: "oc_room_1", messageId: "om_only_a",
      senderKind: "human", senderId: "ou_u1", text: "only-a-saw-this", visibleToBindingId: "fb_a",
    });
    // Add one message in a separate thread bucket.
    ctx.recordMessage({
      authDomain: domain, roomId: "oc_room_1", threadId: "omt_thread_1", messageId: "om_thread_only",
      senderKind: "human", senderId: "ou_u1", text: "inside-thread", visibleToBindingId: "fb_a",
    });

    const shared = ctx.getSharedVisibleHistory({
      authDomain: domain, roomId: "oc_room_1", eligibleBindingIds: ["fb_a", "fb_b"], now,
    });
    assert.equal(shared.length, FEISHU_GROUP_CONTEXT_MAX_MESSAGES);
    assert.ok(!shared.some((m) => m.messageId === "om_only_a"), "visibility intersection must exclude A-only messages");
    assert.ok(!shared.some((m) => m.messageId === "om_thread_only"), "thread bucket must stay isolated from room bucket");

    // Recall invalidation immediately removes & redacts message.
    ctx.markMessageRecalled(domain, "oc_room_1", "om_24");
    assert.equal(ctx.isMessageRecalled(domain, "oc_room_1", "om_24"), true);
    const afterRecall = ctx.getSharedVisibleHistory({
      authDomain: domain, roomId: "oc_room_1", eligibleBindingIds: ["fb_a", "fb_b"], now,
    });
    assert.ok(!afterRecall.some((m) => m.messageId === "om_24"));

    // Advancing clock beyond 15-minute window expires all older messages.
    now += FEISHU_GROUP_CONTEXT_WINDOW_MS + 1_000;
    const expired = ctx.getSharedVisibleHistory({
      authDomain: domain, roomId: "oc_room_1", eligibleBindingIds: ["fb_a", "fb_b"], now,
    });
    assert.equal(expired.length, 0);
  });

  it("enforces binding conflict rejection, generation mismatch, deny-by-default room policy, and 3-layer idempotency", () => {
    const tmp = makeTempDb();
    let now = 1_700_000_000_000;
    const store = new FeishuBindingStore(tmp.dbPath, { now: () => now });
    try {
      const domain = buildFeishuAuthDomain("feishu");
      const b1 = store.createBinding({
        authDomain: domain, targetKind: "project", botId: "bot_alpha", botGeneration: 1, botGenerationUid: "gen_u1",
        connectorId: "conn_1", region: "feishu", appId: "cli_1111111111111111", botOpenId: "ou_b1", status: "pending",
      });

      // Stale generation UID cannot activate pending binding.
      assert.throws(() => store.activateBinding(b1.bindingId, b1.bindingVersion, "gen_stale"), FeishuBindingStoreError);
      const active1 = store.activateBinding(b1.bindingId, b1.bindingVersion, "gen_u1");
      assert.equal(active1.status, "active");

      // Hijack attempt: another assistant trying to bind same `(region, appId)` MUST fail 409 conflict.
      assert.throws(
        () =>
          store.createBinding({
            authDomain: domain, targetKind: "project", botId: "bot_beta", botGeneration: 1, botGenerationUid: "gen_b1",
            connectorId: "conn_2", region: "feishu", appId: "cli_1111111111111111", status: "active",
          }),
        (err: unknown) => err instanceof FeishuBindingStoreError && err.status === 409,
      );

      // Same assistant generation cannot hold two active bindings.
      assert.throws(
        () =>
          store.createBinding({
            authDomain: domain, targetKind: "project", botId: "bot_alpha", botGeneration: 1, botGenerationUid: "gen_u1",
            connectorId: "conn_3", region: "feishu", appId: "cli_2222222222222222", status: "active",
          }),
        (err: unknown) => err instanceof FeishuBindingStoreError && err.status === 409,
      );

      // Deny-by-default room policy.
      assert.equal(store.getRoomPolicy(active1.bindingId, "oc_unconfigured"), null);

      // 3-layer uniqueness: inbox receipt -> shared arbitration claim (lease-fenced) -> publish slot UUID dedup.
      const r1 = store.recordInboxReceipt({
        authDomain: domain, bindingId: active1.bindingId, bindingVersion: active1.bindingVersion,
        roomId: "oc_g1", messageId: "om_m1", senderKind: "human", senderId: "ou_h1", mentionedBot: false,
      });
      const r2 = store.recordInboxReceipt({
        authDomain: domain, bindingId: active1.bindingId, bindingVersion: active1.bindingVersion,
        roomId: "oc_g1", messageId: "om_m1", senderKind: "human", senderId: "ou_h1", mentionedBot: false,
      });
      assert.equal(r1.inserted, true);
      assert.equal(r2.inserted, false);

      const c1 = store.tryClaimArbitration({ authDomain: domain, roomId: "oc_g1", messageId: "om_m1", candidateBindingIds: [active1.bindingId] });
      const c2 = store.tryClaimArbitration({ authDomain: domain, roomId: "oc_g1", messageId: "om_m1", candidateBindingIds: [active1.bindingId] });
      assert.equal(c1.claimed, true);
      assert.equal(c2.claimed, false);
      assert.equal(store.commitArbitrationDecision(c1.arbKey, "wrong-lease", { action: "ignore", reason: "x", confidence: 1 }), false);
      assert.equal(store.commitArbitrationDecision(c1.arbKey, c1.leaseToken, { action: "ignore", reason: "ok", confidence: 0.9 }), true);

      const slot1 = store.reservePublishSlot({
        decisionId: c1.decisionId, bindingId: active1.bindingId, roomId: "oc_g1", targetMessageId: "om_m1", replyInThread: true, text: "hello",
      });
      assert.equal(slot1.reserved, true);
      // Retry within 1h for identical content reuses same requestUuid.
      const slotRetry = store.reservePublishSlot({
        decisionId: c1.decisionId, bindingId: active1.bindingId, roomId: "oc_g1", targetMessageId: "om_m1", replyInThread: true, text: "hello",
      });
      assert.equal(slotRetry.reserved, false);
      assert.equal(slotRetry.reusedUuid, true);
      assert.equal(slotRetry.slot.requestUuid, slot1.slot.requestUuid);
      // Once finalized sent, no duplicate resend is permitted.
      store.finalizePublishSlot(slot1.slot.slotKey, "sent", "om_sent_1", "omt_1");
      const slotAfterSent = store.reservePublishSlot({
        decisionId: c1.decisionId, bindingId: active1.bindingId, roomId: "oc_g1", targetMessageId: "om_m1", replyInThread: true, text: "hello",
      });
      assert.equal(slotAfterSent.reusedUuid, false);

      // Revoking frees `(region, appId)` for clean migration.
      store.revokeBinding(active1.bindingId);
      const migrated = store.createBinding({
        authDomain: domain, targetKind: "project", botId: "bot_beta", botGeneration: 1, botGenerationUid: "gen_b1",
        connectorId: "conn_2", region: "feishu", appId: "cli_1111111111111111", status: "active",
      });
      assert.equal(migrated.status, "active");
    } finally {
      store.close();
      tmp.cleanup();
    }
  });

  it("enforces all 5 loop-prevention layers (self-filter, 4-step chain without passerby reset, single-claim, rate/QPS, pre-send recheck)", () => {
    const tmp = makeTempDb();
    let now = new Date("2026-06-01T14:00:00Z").getTime();
    let liveGenA: string | null = "gen_uid_a";
    const store = new FeishuBindingStore(tmp.dbPath, { now: () => now });
    const ctx = new FeishuGroupContextStore({ now: () => now });
    const guard = new FeishuLoopGuard({
      store,
      contextStore: ctx,
      getLiveProjectBotGenerationUid: (id) => (id === "bot_a" ? liveGenA : "gen_uid_b"),
      getBindingDailyTurnLimit: () => 50,
      now: () => now,
    });
    try {
      const domain = buildFeishuAuthDomain("feishu");
      const botA = store.createBinding({
        authDomain: domain, targetKind: "project", botId: "bot_a", botGeneration: 1, botGenerationUid: "gen_uid_a",
        connectorId: "conn_a", region: "feishu", appId: "cli_aaaa000000000001", botOpenId: "ou_bot_a",
        defaultScenario: "multi_bot_war_room", pureLlmReplyEnabled: true, botToBotThreadEnabled: true, maxBotChainDepth: 4, status: "active",
      });
      const botB = store.createBinding({
        authDomain: domain, targetKind: "project", botId: "bot_b", botGeneration: 1, botGenerationUid: "gen_uid_b",
        connectorId: "conn_b", region: "feishu", appId: "cli_bbbb000000000002", botOpenId: "ou_bot_b",
        defaultScenario: "multi_bot_war_room", pureLlmReplyEnabled: true, botToBotThreadEnabled: true, maxBotChainDepth: 4, status: "active",
      });
      const policyA = store.upsertRoomPolicy({
        bindingId: botA.bindingId, roomId: "oc_war", scenario: "multi_bot_war_room",
        pureLlmEnabled: true, allowBotToBotInThread: true, maxBotChainDepth: 4, cooldownMs: 5_000, hourlyMax: 10, enabled: true,
      });
      const policyB = store.upsertRoomPolicy({
        bindingId: botB.bindingId, roomId: "oc_war", scenario: "multi_bot_war_room",
        pureLlmEnabled: true, allowBotToBotInThread: true, maxBotChainDepth: 4, cooldownMs: 5_000, hourlyMax: 10, enabled: true,
      });

      // Layer 1: self-filter drops self only, allows partner bot.
      assert.equal(guard.checkSelfFilter(botA, { kind: "bot", rawSenderType: "bot", idType: "open_id", senderId: "ou_bot_a", openId: "ou_bot_a" }).allowed, false);
      assert.equal(guard.checkSelfFilter(botA, { kind: "bot", rawSenderType: "bot", idType: "open_id", senderId: "ou_bot_b", openId: "ou_bot_b" }).allowed, true);

      // Layer 2 & 3: atomic single-claim + 4-step depth cap; passerby does NOT reset chain.
      const chain = store.ensureCausalChain({
        authDomain: domain, roomId: "oc_war", rootMessageId: "om_root_1", threadId: "omt_war_1", authorizedHumanId: "ou_owner", maxSteps: 4,
      });
      for (let step = 1; step <= FEISHU_GROUP_MAX_BOT_CHAIN_DEPTH; step += 1) {
        const rec = store.registerHandoff({
          handoffId: `ho_step_${step}`, chainId: chain.chainId, rootMessageId: "om_root_1", roomId: "oc_war",
          threadId: "omt_war_1", fromBindingId: step % 2 === 1 ? botA.bindingId : botB.bindingId,
          recipientBindingId: step % 2 === 1 ? botB.bindingId : botA.bindingId,
          step, inputVersion: 1, source: "internal_handoff", taskSummary: `step ${step}`,
        });
        const recipient = step % 2 === 1 ? botB : botA;
        const recipientPolicy = step % 2 === 1 ? policyB : policyA;
        const firstClaim = guard.claimHandoffSingleUse({
          handoffId: rec.handoffId, recipientBinding: recipient, policy: recipientPolicy, step, inputVersion: 1, source: "native_bot_event",
        });
        assert.equal(firstClaim.allowed, true, `step ${step} first claim must succeed`);
        // Racing Path B on same `(handoffId, recipient, step, inputVersion)` MUST be blocked!
        const dupClaim = guard.claimHandoffSingleUse({
          handoffId: rec.handoffId, recipientBinding: recipient, policy: recipientPolicy, step, inputVersion: 1, source: "internal_handoff",
        });
        assert.equal(dupClaim.allowed, false);
        assert.equal(dupClaim.reason, "already_claimed");
      }
      // Calling ensureCausalChain again on the same root (e.g., passerby chimed in) MUST NOT reset stepsUsed!
      const stillExhausted = store.ensureCausalChain({
        authDomain: domain, roomId: "oc_war", rootMessageId: "om_root_1", threadId: "omt_war_1", authorizedHumanId: "ou_passerby", maxSteps: 4,
      });
      assert.equal(stillExhausted.stepsUsed, 4);
      const step5 = store.registerHandoff({
        handoffId: "ho_step_5", chainId: chain.chainId, rootMessageId: "om_root_1", roomId: "oc_war",
        threadId: "omt_war_1", fromBindingId: botA.bindingId, recipientBindingId: botB.bindingId,
        step: 5, inputVersion: 1, source: "internal_handoff", taskSummary: "step 5 must stop",
      });
      const step5Claim = guard.claimHandoffSingleUse({
        handoffId: step5.handoffId, recipientBinding: botB, policy: policyB, step: 5, inputVersion: 1, source: "internal_handoff",
      });
      assert.equal(step5Claim.allowed, false);
      assert.equal(step5Claim.layer, 2);
      assert.equal(step5Claim.reason, "chain_exhausted");

      // Layer 4: cooldown, room concurrency, and shared 5 QPS throttle.
      store.recordRateEvent(botA.bindingId, "oc_war", "reply", now);
      assert.equal(guard.checkRateAndBudget(botA, policyA, "oc_war", { now: now + 1_000 }).reason, "binding_room_cooldown");
      assert.equal(guard.checkRateAndBudget(botA, policyA, "oc_war", { now: now + 6_000 }).allowed, true);
      for (let i = 0; i < FEISHU_ROOM_MAX_CONCURRENT_TURNS; i += 1) assert.equal(guard.acquireRoomConcurrency("oc_war"), true);
      assert.equal(guard.acquireRoomConcurrency("oc_war"), false);
      for (let i = 0; i < FEISHU_ROOM_MAX_CONCURRENT_TURNS; i += 1) guard.releaseRoomConcurrency("oc_war");
      for (let q = 0; q < FEISHU_GROUP_SHARED_QPS_LIMIT; q += 1) assert.equal(guard.checkAndReserveSharedRoomQps("oc_war", now).allowed, true);
      assert.equal(guard.checkAndReserveSharedRoomQps("oc_war", now).allowed, false);

      // Layer 5: pre-send live recheck catches recall, quiet hours, kill-switch, and project-bot recreation!
      assert.equal(guard.preSendRecheck({ bindingId: botA.bindingId, expectedBindingVersion: botA.bindingVersion, roomId: "oc_war", rootMessageId: "om_root_1", partnerBindingId: botB.bindingId, requireBotToBot: true, now }).allowed, true);
      ctx.markMessageRecalled(domain, "oc_war", "om_root_1");
      assert.equal(guard.preSendRecheck({ bindingId: botA.bindingId, expectedBindingVersion: botA.bindingVersion, roomId: "oc_war", rootMessageId: "om_root_1", now }).reason, "root_message_recalled");
      store.upsertRoomPolicy({ bindingId: botA.bindingId, roomId: "oc_war", scenario: "multi_bot_war_room", pureLlmEnabled: true, allowBotToBotInThread: true, quietStartHour: 13, quietEndHour: 16, timeZone: "UTC", enabled: true });
      assert.equal(guard.preSendRecheck({ bindingId: botA.bindingId, expectedBindingVersion: botA.bindingVersion, roomId: "oc_war", now }).reason, "room_quiet_hours_dnd");
      store.upsertRoomPolicy({ bindingId: botA.bindingId, roomId: "oc_war", scenario: "multi_bot_war_room", pureLlmEnabled: true, allowBotToBotInThread: true, quietStartHour: 22, quietEndHour: 23, timeZone: "UTC", enabled: true });
      liveGenA = "gen_uid_recreated";
      assert.equal(guard.preSendRecheck({ bindingId: botA.bindingId, expectedBindingVersion: botA.bindingVersion, roomId: "oc_war", now }).reason, "project_bot_generation_stale");
      liveGenA = "gen_uid_a";
      store.setKillSwitch("global", true, "emergency_stop");
      assert.equal(guard.preSendRecheck({ bindingId: botA.bindingId, expectedBindingVersion: botA.bindingVersion, roomId: "oc_war", now }).reason, "emergency_stop");
    } finally {
      store.close();
      tmp.cleanup();
    }
  });

  it("enforces local-model preflight isolation and fail-closed timeout/error metrics without regex degradation", async () => {
    assert.equal(
      probeArbiterModelCapability({
        isLocalModel: true, supportsIsolatedSession: false, supportsToolFreeMode: true,
        supportsHistoryFreeMode: true, supportsCancellation: true, supportsStructuredOutput: true,
      }).available,
      false,
    );
    assert.equal(
      probeArbiterModelCapability({
        isLocalModel: true, supportsIsolatedSession: true, supportsToolFreeMode: true,
        supportsHistoryFreeMode: true, supportsCancellation: true, supportsStructuredOutput: true,
      }).available,
      true,
    );

    const tmp = makeTempDb();
    const store = new FeishuBindingStore(tmp.dbPath);
    const ctx = new FeishuGroupContextStore();
    try {
      const domain = buildFeishuAuthDomain("feishu");
      const binding = store.createBinding({
        authDomain: domain, targetKind: "main", connectorId: "conn_m", region: "feishu",
        appId: "cli_cccc000000000001", botOpenId: "ou_m", defaultScenario: "work_group_oncall",
        pureLlmReplyEnabled: true, status: "active",
      });
      const policy = store.upsertRoomPolicy({
        bindingId: binding.bindingId, roomId: "oc_slow", scenario: "work_group_oncall",
        pureLlmEnabled: true, allowBotToBotInThread: false, enabled: true,
      });
      const card: ArbiterCandidatePublicCard = {
        binding, policy, displayName: "主助理", role: "main", specialty: "通用", skills: [], mentionedDirectly: false,
      };

      // Hanging LLM triggers deadline timeout -> fail-closed silent, increments `timedOut` (NEVER `modelIgnored`).
      let resolvedCount = 0;
      const slowLlm: Llm = async (req) => {
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 400);
          req.signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
        });
        return { content: [{ type: "text", text: JSON.stringify({ action: "reply", speakerCandidateId: "cand_1", reason: "late", confidence: 0.9 }) }], stopReason: "end_turn", model: "local-slow" };
      };
      const arbiter = new FeishuReplyArbiter({
        store, contextStore: ctx, resolveArbiterLlm: () => slowLlm, deadlineMs: 60, coalesceWindowMs: 5,
      });
      arbiter.submitGroupMessage({
        authDomain: domain, roomId: "oc_slow", messageId: "om_hang", senderKind: "human",
        senderId: "ou_h1", senderLabel: "同事", text: "帮看下日志", mentions: [],
        candidate: card, expectedEligibleCount: 1, receivedAt: Date.now(),
        onResolved: () => { resolvedCount += 1; },
      });
      await arbiter.waitIdle();
      assert.equal(resolvedCount, 0, "timed-out arbiter must fail closed with zero replies");
      assert.equal(arbiter.metrics.timedOut, 1);
      assert.equal(arbiter.metrics.modelIgnored, 0, "timeout must NEVER be counted as intentional model ignore");

      // Hallucinated speakerCandidateId -> fail-closed silent + modelError counter.
      const hallucinatingArbiter = new FeishuReplyArbiter({
        store, contextStore: ctx,
        resolveArbiterLlm: () => async () => ({
          content: [{ type: "text", text: JSON.stringify({ action: "reply", speakerCandidateId: "conn_evil_injected", reason: "inject", confidence: 1 }) }],
          stopReason: "end_turn", model: "mock",
        }),
        deadlineMs: 500, coalesceWindowMs: 5,
      });
      hallucinatingArbiter.submitGroupMessage({
        authDomain: domain, roomId: "oc_slow", messageId: "om_inject", senderKind: "human",
        senderId: "ou_h1", senderLabel: "同事", text: "hi", mentions: [],
        candidate: card, expectedEligibleCount: 1, receivedAt: Date.now(),
        onResolved: () => { resolvedCount += 1; },
      });
      await hallucinatingArbiter.waitIdle();
      assert.equal(resolvedCount, 0);
      assert.equal(hallucinatingArbiter.metrics.modelError, 1);
      arbiter.close();
      hallucinatingArbiter.close();
    } finally {
      store.close();
      tmp.cleanup();
    }
  });

  it("runs parallel per-bot Feishu QR provisioning without cross-cancellation and embeds 32-char name & war-room scopes", async () => {
    const prov = new SocialProvisioner({
      pollIntervalOverrideMs: 100,
      onConnected: async (p) => ({ id: "c1", kind: p.kind, role: "im", label: p.label, enabled: true }),
      fetchImpl: async (_input, init) => {
        const body = String(init?.body ?? "");
        if (body.includes("action=begin")) {
          return jsonResp({
            device_code: `dc_${Math.random().toString(36).slice(2, 8)}`,
            verification_uri_complete: "https://accounts.feishu.cn/oauth/verify?code=multi",
            expires_in: 300,
            interval: 2,
          });
        }
        return jsonResp({ error: "authorization_pending" }, 400);
      },
    });
    try {
      const longName = "这是一个超过三十二个字符限制的超长飞书项目助理名字测试截断边界验证";
      const [a, b] = await Promise.all([
        prov.beginReady("feishu", "owner", 2_000, {
          targetKind: "project", targetBotId: "bot_a", botGeneration: 1, name: longName, desc: "负责后端排障", scenario: "multi_bot_war_room",
        }),
        prov.beginReady("feishu", "owner", 2_000, {
          targetKind: "project", targetBotId: "bot_b", botGeneration: 1, name: "测试助理B", desc: "负责回归验证", scenario: "work_group_oncall",
        }),
      ]);
      // Neither attempt cancelled the other!
      assert.equal(prov.poll(a.id)?.status, "pending");
      assert.equal(prov.poll(b.id)?.status, "pending");
      assert.equal(a.targetKind, "project");
      assert.equal(a.targetBotId, "bot_a");
      assert.equal(b.targetBotId, "bot_b");

      const urlA = new URL(a.qrUrl!);
      assert.equal(Array.from(urlA.searchParams.get("name")!).length, 32);
      assert.equal(urlA.searchParams.get("desc"), "负责后端排障");
      const addonsA = JSON.parse(gunzipSync(Buffer.from(urlA.searchParams.get("addons")!, "base64url")).toString("utf8")) as {
        scopes: { tenant: string[] };
      };
      assert.ok(addonsA.scopes.tenant.includes("im:message.group_msg"));
      assert.ok(addonsA.scopes.tenant.includes("im:message.group_msg.include_bot:read"));
      assert.ok(addonsA.scopes.tenant.includes("im:message.group_at_msg.include_bot:readonly"));

      const urlB = new URL(b.qrUrl!);
      const addonsB = JSON.parse(gunzipSync(Buffer.from(urlB.searchParams.get("addons")!, "base64url")).toString("utf8")) as {
        scopes: { tenant: string[] };
      };
      assert.ok(addonsB.scopes.tenant.includes("im:message.group_msg"));
      assert.ok(!addonsB.scopes.tenant.includes("im:message.group_msg.include_bot:read"), "work_group_oncall must follow least-privilege without include_bot");
    } finally {
      prov.close();
    }
  });
});
