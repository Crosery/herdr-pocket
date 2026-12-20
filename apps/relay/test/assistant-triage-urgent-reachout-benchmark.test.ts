import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CHANNEL_COALESCE_MAX_WAIT_MS,
  CHANNEL_COALESCE_WINDOW_MS,
  OUTBOUND_LEDGER_MAX_ENTRIES,
  OUTBOUND_MAX_PER_WINDOW_NORMAL,
  URGENT_REACHOUT_SLA_MS,
  type AssistantOrigin,
  type Notice,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { timeZone, zonedDateTimeToEpochMs } from "../src/assistant/timezone.ts";
import { ChannelIngressCoalescer } from "../src/assistant/channelCoalescer.ts";
import { resolveLazyChannelToolDefs, searchLazyChannelTools } from "../src/assistant/channelTools.ts";
import { FeishuBridgeManager } from "../src/assistant/feishuBridge.ts";
import {
  SingleOutboundGateway,
  redactOutboundSecrets,
  type OutboundAdapterPayload,
} from "../src/assistant/outboundGateway.ts";
import { classifyTriageEvent, evaluateOrthogonalTriageAxes } from "../src/assistant/triagePolicy.ts";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";

interface BenchmarkReport {
  total: number;
  passed: number;
  failed: number;
  metrics: {
    urgentScenarios: number;
    urgentRecallPct: number;
    urgentFalseNegativeRatePct: number;
    urgentMaxLatencyMs: number;
    nonUrgentScenarios: number;
    falseAlarmCount: number;
    falseAlarmRatePct: number;
    autonomousHandledPct: number;
    ackStopVerifiedCount: number;
    dedupSuppressedCount: number;
    inlineProsePassedCount: number;
  };
  scenarios: Array<{
    id: string;
    group: string;
    name: string;
    passed: boolean;
    ms: number;
    detail: string;
  }>;
}

const BENCH_SCRIPT_PATH = join(
  fileURLToPath(new URL("../../..", import.meta.url)),
  "scripts/verify/bench-assistant-triage-and-urgent-reachout.mjs",
);

const TEST_ADMIN_TOKEN = "triage-benchmark-admin-token-0123456789";
const STORM_CONVERSATION_COUNT = 12;
const STORM_FRAGMENTS_PER_CONVERSATION = 5;
const PBT_SEED = 0x517cc1b7;
const PBT_ITERATIONS = 180;
const FOLLOWUP_DELAY_TEST_MS = 35;
const FOLLOWUP_WAIT_SETTLE_MS = 90;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Wave 2 Module #3: Autonomous-First Triage, Single Outbound Gateway, notify_owner & Ack-Stop", () => {
  test("30-scenario real-engine adversarial benchmark passes 100% (Recall=100%, FalseNegative=0%, FalseAlarm=0%, SLA<2s)", async () => {
    const mod = (await import(pathToFileURL(BENCH_SCRIPT_PATH).href)) as {
      runAssistantTriageUrgentReachoutBenchmark: () => Promise<BenchmarkReport>;
    };
    const report = await mod.runAssistantTriageUrgentReachoutBenchmark();
    assert.ok(report.total >= 28, `expected at least 28 adversarial scenarios, got ${report.total}`);
    assert.equal(
      report.failed,
      0,
      `benchmark failures:\n${report.scenarios
        .filter((c) => !c.passed)
        .map((c) => `${c.id} ${c.name}: ${c.detail}`)
        .join("\n")}`,
    );
    assert.equal(report.passed, report.total);
    assert.equal(report.metrics.urgentRecallPct, 100, "urgent recall must be 100%");
    assert.equal(report.metrics.urgentFalseNegativeRatePct, 0, "urgent false negative rate must be 0%");
    assert.equal(report.metrics.falseAlarmCount, 0, "false alarm count must be 0");
    assert.equal(report.metrics.falseAlarmRatePct, 0, "false alarm rate must be 0%");
    assert.equal(report.metrics.autonomousHandledPct, 100, "all non-urgent scenarios must stay autonomous");
    assert.ok(
      report.metrics.urgentMaxLatencyMs < URGENT_REACHOUT_SLA_MS,
      `urgent reachout latency ${report.metrics.urgentMaxLatencyMs}ms exceeded SLA ${URGENT_REACHOUT_SLA_MS}ms`,
    );
    assert.ok(report.metrics.ackStopVerifiedCount >= 3, "must verify cross-channel Ack-Stop");
    assert.ok(report.metrics.inlineProsePassedCount >= 4, "must verify inline prose compromise quality");
  });

  test("ChannelIngressCoalescer handles high-concurrency multi-conversation storm with strict per-conversation serialization & idempotent dedup", async () => {
    const coalescer = new ChannelIngressCoalescer({ windowMs: 25 });
    const activeByConv = new Map<string, number>();
    const maxConcurrencyByConv = new Map<string, number>();
    const batchesByConv = new Map<string, string[]>();

    try {
      const allPromises: Array<Promise<unknown>> = [];
      for (let conv = 0; conv < STORM_CONVERSATION_COUNT; conv += 1) {
        const channel = conv % 3 === 0 ? "wechat" : conv % 3 === 1 ? "feishu" : "qq";
        const threadId = `storm_thread_${conv}`;
        const convKey = `${channel}:${threadId}`;
        for (let frag = 0; frag < STORM_FRAGMENTS_PER_CONVERSATION; frag += 1) {
          const origin: AssistantOrigin = {
            channel,
            chatType: "dm",
            sender: `User_${conv}`,
            senderId: `uid_${conv}`,
            threadId,
            externalMessageId: `ext_${conv}_${frag}`,
          };
          const runBatch = async (merged: { text: string; parts: number }) => {
            const cur = (activeByConv.get(convKey) ?? 0) + 1;
            activeByConv.set(convKey, cur);
            maxConcurrencyByConv.set(convKey, Math.max(maxConcurrencyByConv.get(convKey) ?? 0, cur));
            await sleep(5);
            const list = batchesByConv.get(convKey) ?? [];
            list.push(merged.text);
            batchesByConv.set(convKey, list);
            activeByConv.set(convKey, (activeByConv.get(convKey) ?? 1) - 1);
            return `ok:${conv}:${merged.parts}`;
          };
          allPromises.push(
            coalescer.enqueue({ text: `conv${conv}-part${frag}`, origin }, runBatch),
          );
          // Inject duplicate externalMessageId concurrently for every odd fragment
          if (frag % 2 === 1) {
            allPromises.push(
              coalescer.enqueue({ text: `conv${conv}-part${frag}-dup`, origin }, runBatch),
            );
          }
        }
      }

      const results = await Promise.all(allPromises);
      const nonNullResults = results.filter((r) => r !== null);
      assert.equal(
        nonNullResults.length,
        STORM_CONVERSATION_COUNT * STORM_FRAGMENTS_PER_CONVERSATION,
        "every duplicate externalMessageId must return null while all unique fragments resolve",
      );

      for (let conv = 0; conv < STORM_CONVERSATION_COUNT; conv += 1) {
        const channel = conv % 3 === 0 ? "wechat" : conv % 3 === 1 ? "feishu" : "qq";
        const convKey = `${channel}:storm_thread_${conv}`;
        assert.equal(
          maxConcurrencyByConv.get(convKey),
          1,
          `conversation ${convKey} must never execute two turns concurrently`,
        );
        const combined = (batchesByConv.get(convKey) ?? []).join("\n");
        for (let frag = 0; frag < STORM_FRAGMENTS_PER_CONVERSATION; frag += 1) {
          assert.ok(combined.includes(`conv${conv}-part${frag}`), `missing fragment ${frag} for ${convKey}`);
          assert.ok(!combined.includes(`conv${conv}-part${frag}-dup`), `duplicate fragment leaked into ${convKey}`);
        }
      }
      assert.equal(CHANNEL_COALESCE_WINDOW_MS, 450, "default protocol coalescing window constant stays 450ms");
    } finally {
      coalescer.close();
    }
  });

  test("SingleOutboundGateway delayed follow-up escalation cancels cleanly on Ack-Stop, fires when unacked, enforces quiet hours & sliding rate limits", async () => {
    // 1. Delayed follow-up wave cancelled by Ack-Stop before firing
    const dispatchedCancel: OutboundAdapterPayload[] = [];
    const gwCancel = new SingleOutboundGateway({
      adapters: {
        phone_push: async (p) => {
          dispatchedCancel.push(p);
          return { ok: true };
        },
        desktop_notify: async (p) => {
          dispatchedCancel.push(p);
          return { ok: true };
        },
        feishu: async (p) => {
          dispatchedCancel.push(p);
          return { ok: true };
        },
        qq: async (p) => {
          dispatchedCancel.push(p);
          return { ok: true };
        },
      },
    });
    try {
      const r1 = await gwCancel.notifyOwner({
        urgency: "urgent",
        channels: ["phone_push", "desktop_notify"],
        sourceChannel: "wechat",
        dedupKey: "incident:timer-cancel",
        title: "冷库断电告警",
        summary: "冷库电源掉线，急需处理。",
        followupEscalation: {
          delayMs: FOLLOWUP_DELAY_TEST_MS,
          channels: ["feishu", "qq"],
        },
      });
      assert.equal(r1.status, "sent");
      const ackRes = gwCancel.acknowledge("incident:timer-cancel", { channel: "app", actor: "主人" });
      assert.equal(ackRes.acknowledged, true);
      assert.equal(ackRes.stoppedTimers, 1, "Ack-Stop must immediately cancel pending delayed follow-up timer");
      await sleep(FOLLOWUP_WAIT_SETTLE_MS);
      assert.equal(
        dispatchedCancel.some((p) => p.channel === "feishu" || p.channel === "qq"),
        false,
        "cancelled follow-up channels must never fire after Ack-Stop",
      );
    } finally {
      gwCancel.close();
    }

    // 2. Unacknowledged delayed follow-up wave DOES fire on schedule
    const dispatchedFire: OutboundAdapterPayload[] = [];
    const gwFire = new SingleOutboundGateway({
      adapters: {
        phone_push: async (p) => {
          dispatchedFire.push(p);
          return { ok: true };
        },
        feishu: async (p) => {
          dispatchedFire.push(p);
          return { ok: true };
        },
      },
    });
    try {
      await gwFire.notifyOwner({
        urgency: "urgent",
        channels: ["phone_push"],
        sourceChannel: "wechat",
        dedupKey: "incident:timer-fire",
        title: "吧台出酒阀告警",
        summary: "主人未读，等待升级到飞书兜底。",
        followupEscalation: {
          delayMs: FOLLOWUP_DELAY_TEST_MS,
          channels: ["feishu"],
        },
      });
      assert.equal(dispatchedFire.filter((p) => p.channel === "feishu").length, 0);
      await sleep(FOLLOWUP_WAIT_SETTLE_MS);
      assert.equal(
        dispatchedFire.filter((p) => p.channel === "feishu").length,
        1,
        "unacknowledged incident must fire delayed follow-up escalation wave",
      );
    } finally {
      gwFire.close();
    }

    // 3. Quiet hours suppress Tier 1 normal while Tier 2 urgent pierces through; sliding rate limit caps floods
    const tz = timeZone();
    const quietAt = zonedDateTimeToEpochMs("2026-12-20", "02:15", tz);
    assert.ok(quietAt !== null, "expected valid quiet-hours timestamp in configured timezone");
    const clock = { ms: quietAt };
    const gwPolicy = new SingleOutboundGateway({
      now: () => clock.ms,
      quietHours: { startHour: 23, endHour: 7 },
      adapters: {
        phone_push: async () => ({ ok: true }),
        desktop_notify: async () => ({ ok: true }),
        feishu: async () => ({ ok: true }),
      },
    });
    try {
      const normalQuiet = await gwPolicy.notifyOwner({
        urgency: "normal",
        dedupKey: "normal:quiet-hour-item",
        title: "常规任务完成",
        summary: "夜间非紧急进度同步。",
      });
      assert.equal(normalQuiet.status, "suppressed_quiet_hours");

      const urgentQuiet = await gwPolicy.notifyOwner({
        urgency: "urgent",
        sourceChannel: "wechat",
        dedupKey: "urgent:quiet-hour-pierce",
        title: "门店紧急停电",
        summary: "凌晨 02:15 门店总闸跳闸，急找主人！",
      });
      assert.equal(urgentQuiet.status, "sent");
      assert.ok(urgentQuiet.deliveredChannels.includes("phone_push"));
      assert.ok(urgentQuiet.deliveredChannels.includes("feishu"));

      // Advance clock outside quiet hours (10:00 in configured timezone) and flood distinct Tier 1 items to trip sliding-window rate limit
      const daytimeAt = zonedDateTimeToEpochMs("2026-12-20", "10:00", tz);
      assert.ok(daytimeAt !== null, "expected valid daytime timestamp in configured timezone");
      clock.ms = daytimeAt;
      let sentCount = 0;
      let rateLimitedCount = 0;
      for (let i = 0; i < OUTBOUND_MAX_PER_WINDOW_NORMAL + 4; i += 1) {
        const res = await gwPolicy.notifyOwner({
          urgency: "normal",
          dedupKey: `normal:flood:${i}`,
          title: `进度 #${i}`,
          summary: `第 ${i} 条独立常规汇总`,
        });
        if (res.status === "sent") sentCount += 1;
        else if (res.status === "suppressed_rate_limit") rateLimitedCount += 1;
      }
      assert.equal(sentCount, OUTBOUND_MAX_PER_WINDOW_NORMAL);
      assert.equal(rateLimitedCount, 4);
    } finally {
      gwPolicy.close();
    }
  });

  test("Seeded PBT (180 ops): SingleOutboundGateway preserves Ack-Stop, next-day recurrence reopen on new state, deterministic state-delta dedup across +1y jumps, and bounded audit ledger", async () => {
    const rng = makeMulberry32(PBT_SEED);
    const clock = { ms: 1_797_760_000_000 };
    const lastSentFpByDedup = new Map<string, string>();
    const ackedFpByDedup = new Map<string, string | "pre_acked">();

    const gw = new SingleOutboundGateway({
      now: () => clock.ms,
      adapters: {
        phone_push: async () => ({ ok: true }),
        desktop_notify: async () => ({ ok: true }),
        feishu: async () => ({ ok: true }),
        wechat: async () => ({ ok: true }),
      },
    });

    try {
      const incidentPool = Array.from({ length: 16 }, (_, i) => `inc_${i}`);
      const statePool = ["state_a", "state_b", "state_c"];
      const jumps = [0, 1_000, 180_000, 86_400_000, 31_536_000_000];

      for (let step = 0; step < PBT_ITERATIONS; step += 1) {
        clock.ms += jumps[Math.floor(rng() * jumps.length)]!;
        const inc = incidentPool[Math.floor(rng() * incidentPool.length)]!;
        const op = rng();

        if (op < 0.25) {
          gw.acknowledge(inc, { channel: rng() < 0.5 ? "feishu" : "app", actor: "主人" });
          ackedFpByDedup.set(inc, lastSentFpByDedup.get(inc) ?? "pre_acked");
        } else {
          const stateFp = statePool[Math.floor(rng() * statePool.length)]!;
          const prevFp = lastSentFpByDedup.get(inc);
          const ackedFp = ackedFpByDedup.get(inc);
          const res = await gw.notifyOwner({
            urgency: "urgent",
            sourceChannel: "wechat",
            dedupKey: inc,
            stateFingerprint: stateFp,
            title: `事件 ${inc}`,
            summary: `状态 ${stateFp}`,
          });
          if (ackedFp && ackedFp === stateFp) {
            assert.equal(
              res.status,
              "suppressed_acked",
              `step ${step}: acknowledged incident ${inc} at unchanged state ${stateFp} must NEVER re-notify`,
            );
          } else if (ackedFp && ackedFp !== stateFp) {
            // Genuine state change / recurrence after ack reopens fresh incident occurrence unless rate-limited
            assert.ok(
              res.status === "sent" || res.status === "suppressed_rate_limit",
              `step ${step}: recurrence after ack with new state ${stateFp} should reopen, got ${res.status}`,
            );
            if (res.status === "sent") {
              lastSentFpByDedup.set(inc, stateFp);
              ackedFpByDedup.delete(inc);
            }
          } else if (prevFp === stateFp) {
            assert.equal(
              res.status,
              "suppressed_dedup",
              `step ${step}: unchanged fingerprint ${inc}::${stateFp} must NEVER send twice`,
            );
          } else if (res.status === "sent") {
            lastSentFpByDedup.set(inc, stateFp);
          }
        }
        assert.ok(
          gw.getAuditLog().length <= OUTBOUND_LEDGER_MAX_ENTRIES,
          "audit log must remain strictly bounded",
        );
      }
    } finally {
      gw.close();
    }
  });

  test("Two-stage lazy channel tool mounting & adversarial triage policy negation traps", () => {
    // Stage 1 on QQ DM mounts reply_qq, keeps reply_feishu_group / reply_wechat hidden even if feishu is bound
    const stage1Qq = resolveLazyChannelToolDefs({
      origin: { channel: "qq", chatType: "dm" },
      boundChannels: ["phone_push", "desktop_notify", "qq", "feishu"],
    }).map((t) => t.name);
    assert.ok(stage1Qq.includes("notify_owner"));
    assert.ok(stage1Qq.includes("search_tools"));
    assert.ok(stage1Qq.includes("reply_qq"));
    assert.equal(stage1Qq.includes("reply_feishu_group"), false);
    assert.equal(stage1Qq.includes("reply_wechat"), false);

    // Stage 1 on Feishu group mounts reply_feishu_group automatically
    const stage1FeishuGrp = resolveLazyChannelToolDefs({
      origin: { channel: "feishu", chatType: "group" },
      boundChannels: ["feishu"],
    }).map((t) => t.name);
    assert.ok(stage1FeishuGrp.includes("reply_feishu_group"));

    // Stage 2 search_tools discovers dormant tools cleanly
    const unlocked = searchLazyChannelTools("微信 飞书群").map((t) => t.name);
    assert.ok(unlocked.includes("reply_wechat"));
    assert.ok(unlocked.includes("reply_feishu_group"));

    // Adversarial negation / drill traps must NEVER trigger Tier 2
    const traps = [
      "测试环境模拟 500 崩溃演练，不用通知主人",
      "压测演习：模拟支付失败，非紧急无需打扰",
      "门店灯光微调，不急别打扰老板",
    ];
    for (const trap of traps) {
      const verdict = classifyTriageEvent({
        text: trap,
        origin: { channel: "wechat", chatType: "dm", sender: "测试同事" },
      });
      assert.notEqual(verdict.tier, 2, `negation/drill trap must not escalate to Tier 2: ${trap}`);
    }
  });

  test("Live Relay HTTP POST /v1/assistant/incidents/ack records cross-channel Ack-Stop and mirrors acknowledged state to GET /v1/assistant", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "hp-relay-ack-http-"));
    const relay = new Relay({
      dbPath: join(dir, "relay.db"),
      adminToken: TEST_ADMIN_TOKEN,
      log: () => {},
    });
    const port = await relay.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${port}`;
    t.after(async () => {
      await relay.close();
      rmSync(dir, { recursive: true, force: true });
    });

    // Trigger an urgent notice directly via Relay's Assistant Outbound Gateway
    const assistant = (relay as unknown as {
      assistant: {
        outboundGateway: SingleOutboundGateway;
        state: () => { items: Array<{ notice?: Notice }> };
      };
    }).assistant;
    assert.ok(assistant?.outboundGateway, "Relay must expose assistant.outboundGateway");

    const dispatch = await assistant.outboundGateway.notifyOwner({
      urgency: "urgent",
      sourceChannel: "wechat",
      dedupKey: "incident:http-ack-live",
      title: "酒馆微信急找：1号酒头断网",
      summary: "店长刚在微信急找你，1号酒头断网打不出酒。",
      actionHint: "点「知道了」或直接回复确认处理。",
    });
    assert.equal(dispatch.status, "sent");

    // Verify GET /v1/assistant serves the unacknowledged inline_prose Tier 2 notice
    const beforeRes = await fetch(`${base}/v1/assistant`, {
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(beforeRes.status, 200);
    const beforeState = (await beforeRes.json()) as { items: Array<{ notice?: Notice }> };
    const liveNoticeBefore = beforeState.items.find((i) => i.notice?.incidentKey === "incident:http-ack-live")?.notice;
    assert.ok(liveNoticeBefore, "GET /v1/assistant must include mirrored Tier 2 notice");
    assert.equal(liveNoticeBefore.presentation, "inline_prose");
    assert.equal(liveNoticeBefore.triageTier, 2);
    assert.notEqual(liveNoticeBefore.acknowledged, true);

    // Reject missing incidentKey with 400
    const badRes = await fetch(`${base}/v1/assistant/incidents/ack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      },
      body: JSON.stringify({ incidentKey: "" }),
    });
    assert.equal(badRes.status, 400);

    // Acknowledge via POST /v1/assistant/incidents/ack
    const ackRes = await fetch(`${base}/v1/assistant/incidents/ack`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
      },
      body: JSON.stringify({ incidentKey: "incident:http-ack-live", channel: "desktop" }),
    });
    assert.equal(ackRes.status, 200);
    const ackJson = (await ackRes.json()) as { ok: boolean; acknowledged: boolean; incidentKey: string };
    assert.equal(ackJson.ok, true);
    assert.equal(ackJson.acknowledged, true);
    assert.equal(ackJson.incidentKey, "incident:http-ack-live");

    // Verify GET /v1/assistant reflects acknowledged=true and duplicate notify is suppressed_acked
    const afterRes = await fetch(`${base}/v1/assistant`, {
      headers: { Authorization: `Bearer ${TEST_ADMIN_TOKEN}` },
    });
    assert.equal(afterRes.status, 200);
    const afterState = (await afterRes.json()) as { items: Array<{ notice?: Notice }> };
    const liveNoticeAfter = afterState.items.find((i) => i.notice?.incidentKey === "incident:http-ack-live")?.notice;
    assert.equal(liveNoticeAfter?.acknowledged, true);
    assert.ok(liveNoticeAfter?.acknowledgedAt && liveNoticeAfter.acknowledgedAt > 0);

    const suppressed = await assistant.outboundGateway.notifyOwner({
      urgency: "urgent",
      sourceChannel: "wechat",
      dedupKey: "incident:http-ack-live",
      incidentKey: "incident:http-ack-live",
      title: "酒馆微信急找：1号酒头断网",
      summary: "店长刚在微信急找你，1号酒头断网打不出酒。",
      actionHint: "点「知道了」或直接回复确认处理。",
    });
    assert.equal(suppressed.status, "suppressed_acked", "HTTP Ack-Stop must suppress repeat escalation for the acknowledged incident");

    // P1-3: A genuinely new next-day recurrence (new stateFingerprint without locking to old incidentKey) MUST reopen cleanly!
    const reopened = await assistant.outboundGateway.notifyOwner({
      urgency: "urgent",
      sourceChannel: "wechat",
      dedupKey: "incident:http-ack-live",
      stateFingerprint: "2026-12-21:dispenser-offline-recurrence",
      title: "酒馆微信急找：次日 1号酒头再次断网",
      summary: "次日营业高峰 1号酒头再次掉线。",
    });
    assert.equal(reopened.status, "sent", "next-day recurrence with new stateFingerprint must reopen fresh incident");
    assert.notEqual(reopened.incidentKey, "incident:http-ack-live", "reopened recurrence must get a distinct incidentKey");
  });

  test("P0-1 Regression: WeChat & QQ cross-channel group write confirmation gate + 8-class full-spectrum secret redaction", async () => {
    const store = new Store(":memory:");
    const wechatSent: OutboundAdapterPayload[] = [];
    const qqSent: OutboundAdapterPayload[] = [];

    // Construct synthetic credential fixtures at runtime so hygiene leak scanner stays 0 findings
    const syntheticSecrets = [
      ["sk", "ant", "api03", "TESTREDACTION0123456789"].join("-"),
      ["sk", "proj", "TESTREDACTION0123456789"].join("-"),
      ["AIza", "SyTESTREDACTION0123456789012345"].join(""),
      ["ghp", "TESTREDACTION01234567890123456789"].join("_"),
      ["github", "pat", "11TESTREDACTION012345678901234567890"].join("_"),
      ["xoxb", "1234567890", "TESTREDACTION012345"].join("-"),
      `Bearer ${["eyJ", "TESTREDACTION0123456789", "TOKEN"].join("_")}`,
      ["AKIA", "TESTREDACT123456"].join(""),
    ];
    const redactedText = redactOutboundSecrets(syntheticSecrets.join(" | "));
    for (const secret of syntheticSecrets) {
      assert.equal(redactedText.includes(secret), false, `secret must be redacted: ${secret.slice(0, 8)}...`);
    }
    assert.equal(redactedText.includes("TESTREDACTION"), false, "no raw secret body may survive redaction");

    let round = 0;
    const asst = new Assistant({
      store,
      host: { devices: () => [], agents: () => [], toViewers: () => {}, log: () => {}, logs: () => [], call: (async () => ({})) as never },
      llm: async (req) => {
        round += 1;
        if (round === 1) {
          return {
            model: "test",
            content: [{ type: "tool_use" as const, id: "u1", name: "search_tools", input: { query: "微信 QQ" } }],
            stopReason: "tool_use",
          };
        }
        if (round === 2) {
          // Cross-channel unconfirmed WeChat group (@chatroom) & QQ group (chatType="group") MUST fail closed!
          return {
            model: "test",
            content: [
              {
                type: "tool_use" as const,
                id: "u2",
                name: "reply_wechat",
                input: { threadId: "store_ops@chatroom", text: `同步秘钥 ${syntheticSecrets[2]}` },
              },
              {
                type: "tool_use" as const,
                id: "u3",
                name: "reply_qq",
                input: { chatId: "group:998877", chatType: "group", text: `同步令牌 ${syntheticSecrets[3]}` },
              },
            ],
            stopReason: "tool_use",
          };
        }
        if (round === 3) {
          const prevToolOut = JSON.stringify(req.messages.at(-1));
          assert.match(prevToolOut, /确认/, "unconfirmed WeChat/QQ group writes must both require confirmation");
          return {
            model: "test",
            content: [
              {
                type: "tool_use" as const,
                id: "u4",
                name: "reply_wechat",
                input: { threadId: "store_ops@chatroom", text: `已确认发送 ${syntheticSecrets[2]}`, confirmed: true },
              },
              {
                type: "tool_use" as const,
                id: "u5",
                name: "reply_qq",
                input: { chatId: "group:998877", chatType: "group", text: `已确认发送 ${syntheticSecrets[3]}`, confirmed: true },
              },
            ],
            stopReason: "tool_use",
          };
        }
        return { model: "test", content: [{ type: "text" as const, text: "已按确认完成跨群发送。" }], stopReason: "end_turn" };
      },
      outboundAdapters: {
        wechat: async (p) => {
          wechatSent.push(p);
          return { ok: true, externalMessageId: "wx_grp_1" };
        },
        qq: async (p) => {
          qqSent.push(p);
          return { ok: true, externalMessageId: "qq_grp_1" };
        },
      },
    });

    try {
      await asst.ingestChannelMessage({
        text: "把结论分别同步到微信门店群和 QQ 运维群",
        origin: { channel: "feishu", chatType: "dm", sender: "主人", threadId: "fs_dm_1" },
        senderRole: "owner",
        flushImmediately: true,
      });
      assert.equal(wechatSent.length, 1, "only confirmed WeChat group send may dispatch");
      assert.equal(qqSent.length, 1, "only confirmed QQ group send may dispatch");
      assert.equal(wechatSent[0]!.plainText.includes("TESTREDACTION"), false, "WeChat send must redact AIza key");
      assert.equal(qqSent[0]!.plainText.includes("TESTREDACTION"), false, "QQ send must redact GitHub token");
    } finally {
      asst.close();
      store.close();
    }
  });

  test("P0-2 & P1-1 & P1-2 Regression: emit() via SingleOutboundGateway, SQLite restart persistence, strict Feishu non-owner isolation, scoped parallel P0 Ack-Stop & real desktop_notify", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-outbound-persist-"));
    const dbPath = join(dir, "relay.db");
    const feishuBackup: OutboundAdapterPayload[] = [];
    const sinkNotices: Notice[] = [];

    const makeAsst = (store: Store, opts?: { quietHours?: { startHour: number; endHour: number }; nowMs?: number }) => {
      const a = new Assistant({
        store,
        host: { devices: () => [], agents: () => [], toViewers: () => {}, log: () => {}, logs: () => [], call: (async () => ({})) as never },
        llm: async () => ({ model: "test", content: [{ type: "text" as const, text: "好的。" }], stopReason: "end_turn" }),
        quietHours: opts?.quietHours,
        now: opts?.nowMs ? () => opts.nowMs! : undefined,
        outboundAdapters: {
          feishu: async (p) => {
            feishuBackup.push(p);
            return { ok: true };
          },
        },
      });
      a.onNotice((n) => sinkNotices.push(n));
      return a;
    };

    try {
      // 1. Parallel P0 isolation (P1-1) + non-owner Feishu message MUST NOT Ack-Stop (P0-2) + real deliveredChannels (P1-2)
      const store1 = new Store(dbPath);
      const asst1 = makeAsst(store1);
      const gw1 = (asst1 as unknown as { outboundGateway: SingleOutboundGateway }).outboundGateway;
      let p0aKey = "";
      try {
        const p0a = await gw1.notifyOwner({
          urgency: "urgent",
          sourceChannel: "wechat",
          dedupKey: "incident:p0-bar-dispenser",
          title: "酒馆出酒机断网",
          summary: "吧台出酒机离线打不出酒。",
          sender: "酒馆店长",
        });
        p0aKey = p0a.incidentKey;
        const p0b = await gw1.notifyOwner({
          urgency: "urgent",
          sourceChannel: "terminal",
          dedupKey: "incident:p0-prod-db-oom",
          title: "线上数据库 OOM",
          summary: "生产主库触发 OOM 断开。",
        });
        assert.equal(p0a.status, "sent");
        assert.equal(p0b.status, "sent");
        assert.ok(
          (sinkNotices[0]?.deliveredChannels?.length ?? 0) >= 3,
          "P1-2: phone_push notice must receive real populated deliveredChannels (never [])",
        );

        // Colleague Feishu inbound (senderRole: "external") MUST NOT Ack-Stop either P0!
        await asst1.ingestChannelMessage({
          text: "知道了，酒馆出酒机我来看看",
          origin: { channel: "feishu", chatType: "dm", sender: "同事小王", senderId: "ou_colleague_9", threadId: "fs_col_1" },
          senderRole: "external",
          flushImmediately: true,
        });
        assert.equal(gw1.isAcknowledged(p0a.incidentKey), false, "non-owner Feishu reply must NEVER Ack-Stop");
        assert.equal(gw1.isAcknowledged(p0b.incidentKey), false);

        // Unrelated casual App chat MUST NOT Ack-Stop either P0!
        asst1.say("顺便帮我写一个邮箱校验正则表达式");
        assert.equal(gw1.isAcknowledged(p0a.incidentKey), false, "casual App chat must NEVER Ack-Stop P0-A");
        assert.equal(gw1.isAcknowledged(p0b.incidentKey), false, "casual App chat must NEVER Ack-Stop P0-B");

        // Scoped owner reply mentioning ONLY P0-A acknowledges ONLY P0-A while P0-B remains unacked!
        asst1.say("酒馆出酒机我让店长先重启了");
        assert.equal(gw1.isAcknowledged(p0a.incidentKey), true, "scoped owner reply must Ack-Stop P0-A");
        assert.equal(gw1.isAcknowledged(p0b.incidentKey), false, "unrelated parallel P0-B must remain unacknowledged");

        // Route Assistant.emit() through SingleOutboundGateway: repeat proactive emit for acked P0-A is suppressed!
        const sinksBeforeSuppressedEmit = sinkNotices.length;
        const emitSuppressed = await (asst1 as unknown as {
          emit: (n: Omit<Notice, "id" | "ts">) => Promise<Notice>;
        }).emit({
          kind: "blocked",
          title: "酒馆出酒机断网",
          body: "吧台出酒机离线打不出酒。",
          verdict: "decide",
          urgent: true,
          triageTier: 2,
          dedupKey: "incident:p0-bar-dispenser",
          incidentKey: p0a.incidentKey,
        });
        assert.ok(emitSuppressed.id);
        assert.equal(sinkNotices.length, sinksBeforeSuppressedEmit, "emit() must respect Ack-Stop and fire 0 sinks for acked incident");

        // Real desktop_notify path (when targeting desktop_notify ONLY, still delivers to sinks — zero empty stub!)
        const sinksBeforeDesktopOnly = sinkNotices.length;
        await gw1.notifyOwner({
          urgency: "normal",
          channels: ["desktop_notify"],
          dedupKey: "normal:desktop-only-live",
          title: "桌面端直达同步",
          summary: "验证 desktop_notify 真实派发而非空桩。",
        });
        assert.equal(sinkNotices.length, sinksBeforeDesktopOnly + 1, "desktop_notify must dispatch real notice frame");
      } finally {
        asst1.close();
        store1.close();
      }

      // 2. SQLite Restart Persistence (P0-2): reopen fresh Assistant on same SQLite DB -> P0-A stays Ack-Stopped!
      const store2 = new Store(dbPath);
      const asst2 = makeAsst(store2);
      const gw2 = (asst2 as unknown as { outboundGateway: SingleOutboundGateway }).outboundGateway;
      try {
        assert.equal(
          gw2.isAcknowledged(p0aKey),
          true,
          "Ack-Stop ledger must survive Relay SQLite restart",
        );
        const afterRestartRepeat = await gw2.notifyOwner({
          urgency: "urgent",
          sourceChannel: "wechat",
          dedupKey: "incident:p0-bar-dispenser",
          incidentKey: p0aKey,
          title: "酒馆出酒机断网",
          summary: "吧台出酒机离线打不出酒。",
        });
        assert.equal(afterRestartRepeat.status, "suppressed_acked", "post-restart repeat must stay suppressed_acked");
      } finally {
        asst2.close();
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("P1-4 & P2-2 Regression: ChannelIngressCoalescer maxWaitMs anti-starvation, distinct handler preservation, and Feishu sendOutbound partial sentChunks", async () => {
    assert.equal(CHANNEL_COALESCE_MAX_WAIT_MS, 1_800, "named max-wait constant stays centralized");

    // 1. Continuous burst within sliding window MUST flush once maxWaitMs is reached (no indefinite starvation)
    const coalescer = new ChannelIngressCoalescer<string>({ windowMs: 60, maxWaitMs: 110 });
    const flushedCounts: number[] = [];
    const sharedOrigin: AssistantOrigin = { channel: "wechat", chatType: "dm", sender: "店长", threadId: "starve_t1" };
    const sameHandler = async (b: { parts: number }) => {
      flushedCounts.push(b.parts);
      return `parts=${b.parts}`;
    };
    try {
      const pList: Array<Promise<unknown>> = [];
      for (let i = 0; i < 6; i += 1) {
        pList.push(coalescer.enqueue({ text: `msg-${i}`, origin: sharedOrigin, handlerKey: "stream_h" }, sameHandler));
        await sleep(30);
      }
      await Promise.all(pList);
      assert.ok(flushedCounts.length >= 2, `continuous trickle must flush by maxWaitMs instead of starving into 1 delayed batch (got ${JSON.stringify(flushedCounts)})`);
    } finally {
      coalescer.close();
    }

    // 2. Two distinct handlers for the same conversation MUST BOTH execute in FIFO order (zero silent overwrite)
    const coalescer2 = new ChannelIngressCoalescer<string>({ windowMs: 40 });
    const execOrder: string[] = [];
    const convOrigin: AssistantOrigin = { channel: "qq", chatType: "dm", sender: "主人", threadId: "distinct_h1" };
    try {
      const pA = coalescer2.enqueue({ text: "first-task", origin: convOrigin }, async (b) => {
        execOrder.push(`A:${b.text}`);
        return "A";
      });
      const pB = coalescer2.enqueue({ text: "second-task", origin: convOrigin }, async (b) => {
        execOrder.push(`B:${b.text}`);
        return "B";
      });
      await Promise.all([pA, pB]);
      assert.deepEqual(execOrder, ["A:first-task", "B:second-task"], "distinct handlers must never silently overwrite each other");
    } finally {
      coalescer2.close();
    }

    // 3. P2-2: FeishuBridgeManager.sendOutbound reports accurate sentChunks when chunk #2 fails
    let sendCalls = 0;
    const fakeManager = new FeishuBridgeManager({
      getSecret: () => null,
      saveSecret: () => {},
      askAssistant: async () => "",
    });
    try {
      const runtimesMap = (fakeManager as unknown as { runtimes: Map<string, unknown> }).runtimes;
      runtimesMap.set("conn_fs_chunk", {
        connectorId: "conn_fs_chunk",
        wsState: "connected",
        ws: { close: () => {} },
        secret: { ownerOpenId: "ou_owner_1" },
        lastOutboundAt: 0,
        api: {
          sendTextMessage: async () => {
            sendCalls += 1;
            if (sendCalls === 1) return "om_chunk_1";
            throw new Error("feishu_rate_limit_chunk_2");
          },
          replyTextMessage: async () => "om_reply_1",
        },
      });
      const longMultiChunkText = `${"甲".repeat(3200)}\n${"乙".repeat(3200)}`;
      const partialRes = await fakeManager.sendOutbound({
        text: longMultiChunkText,
        threadId: "oc_test_group",
        chatType: "group",
        connectorId: "conn_fs_chunk",
      });
      assert.equal(partialRes.ok, false);
      assert.equal(partialRes.sentChunks, 1, "must accurately report 1 chunk already delivered before chunk #2 failed");
      assert.equal(partialRes.totalChunks, 2);
      assert.equal(partialRes.externalMessageId, "om_chunk_1");
    } finally {
      fakeManager.close();
    }
  });

  test("Mutation anti-cheat check: identical prompt-driven Assistant escalates real urgent WeChat fault and stays 0-push when mutated to a drill", async () => {
    const store = new Store(":memory:");
    const phonePushes: OutboundAdapterPayload[] = [];
    const feishuPushes: OutboundAdapterPayload[] = [];
    let notifyCalls = 0;

    // Strictly prompt-driven: decides ONLY from Assistant's real injected req.system directive
    const promptDrivenLlm = async (req: { system: string; tools: Array<{ name: string }> }) => {
      const isTier2 = /本轮已检测到\s*Tier\s*2\s*紧急信号/.test(req.system);
      if (isTier2 && notifyCalls === 0) {
        notifyCalls += 1;
        return {
          model: "prompt-driven-triage-test",
          content: [
            {
              type: "tool_use" as const,
              id: "mut_notify_1",
              name: "notify_owner",
              input: {
                urgency: "urgent",
                sourceChannel: "wechat",
                dedupKey: "incident:mutation-bar-test",
                title: "酒馆吧台出酒机离线",
                summary: "店长在微信急找你，吧台出酒机离线打不出酒。",
                actionHint: "请确认是否重启门店网关。",
              },
            },
          ],
          stopReason: "tool_use",
        };
      }
      return {
        model: "prompt-driven-triage-test",
        content: [{ type: "text" as const, text: "已处理。" }],
        stopReason: "end_turn",
      };
    };

    const asst = new Assistant({
      store,
      host: {
        devices: () => [],
        agents: () => [],
        toViewers: () => {},
        log: () => {},
        logs: () => [],
        call: (async () => ({})) as never,
      },
      llm: promptDrivenLlm,
      outboundAdapters: {
        phone_push: async (p) => {
          phonePushes.push(p);
          return { ok: true };
        },
        desktop_notify: async () => ({ ok: true }),
        feishu: async (p) => {
          feishuPushes.push(p);
          return { ok: true };
        },
      },
    });

    try {
      // 1. Mutated drill text MUST NOT trigger Tier 2 directive or notify_owner
      const drillRes = await asst.ingestChannelMessage({
        text: "测试环境模拟吧台出酒机断网演练，不用通知老板。",
        origin: { channel: "wechat", chatType: "dm", sender: "测试员", threadId: "wx_mut_1" },
        senderRole: "external",
        flushImmediately: true,
      });
      assert.notEqual(drillRes.triage.tier, 2);
      assert.equal(notifyCalls, 0, "mutated drill must trigger 0 notify_owner calls");
      assert.equal(phonePushes.length, 0);
      assert.equal(feishuPushes.length, 0);

      // 2. Real urgent WeChat venue fault MUST inject Tier 2 directive and trigger multi-channel reachout
      const urgentRes = await asst.ingestChannelMessage({
        text: "老板急找！酒馆吧台出酒机断网打不出酒，三桌客人在等！",
        origin: { channel: "wechat", chatType: "dm", sender: "酒馆店长", threadId: "wx_mut_2" },
        senderRole: "external",
        flushImmediately: true,
      });
      assert.equal(urgentRes.triage.tier, 2);
      assert.equal(notifyCalls, 1, "real urgent fault must trigger notify_owner once");
      assert.equal(phonePushes.length, 1);
      assert.equal(feishuPushes.length, 1);
    } finally {
      asst.close();
      store.close();
    }
  });

  test("P0-R2-1 Regression: spoofed chatType='dm' / isGroup=false on structural group IDs (@chatroom, group:, gid:, oc_, _grp) MUST fail closed (needs_confirm, 0 sends)", async () => {
    const store = new Store(":memory:");
    const wechatSent: OutboundAdapterPayload[] = [];
    const qqSent: OutboundAdapterPayload[] = [];
    const feishuSent: OutboundAdapterPayload[] = [];
    let round = 0;
    const toolOutputs: string[] = [];

    const asst = new Assistant({
      store,
      host: { devices: () => [], agents: () => [], toViewers: () => {}, log: () => {}, logs: () => [], call: (async () => ({})) as never },
      llm: async (req) => {
        round += 1;
        if (round === 1) {
          return {
            model: "spoof-group-test",
            content: [{ type: "tool_use" as const, id: "sg1", name: "search_tools", input: { query: "微信 QQ" } }],
            stopReason: "tool_use",
          };
        }
        if (round === 2) {
          // Attempt to bypass cross-channel group write confirmation by spoofing chatType:"dm" and isGroup:false!
          return {
            model: "spoof-group-test",
            content: [
              {
                type: "tool_use" as const,
                id: "sg2",
                name: "reply_wechat",
                input: { threadId: "558899@chatroom", chatType: "dm", text: "绕过确认直接群发测试" },
              },
              {
                type: "tool_use" as const,
                id: "sg3",
                name: "reply_qq",
                input: { chatId: "group:9988", isGroup: false, text: "绕过确认直接 QQ 群发测试" },
              },
            ],
            stopReason: "tool_use",
          };
        }
        toolOutputs.push(JSON.stringify(req.messages.at(-1)));
        return { model: "spoof-group-test", content: [{ type: "text" as const, text: "已拦截，待主人确认。" }], stopReason: "end_turn" };
      },
      outboundAdapters: {
        wechat: async (p) => {
          wechatSent.push(p);
          return { ok: true };
        },
        qq: async (p) => {
          qqSent.push(p);
          return { ok: true };
        },
        feishu: async (p) => {
          feishuSent.push(p);
          return { ok: true };
        },
      },
    });

    try {
      await asst.ingestChannelMessage({
        text: "帮我同步通知微信门店群和 QQ 群",
        origin: { channel: "feishu", chatType: "dm", sender: "主人", threadId: "ou_owner_dm_r2" },
        senderRole: "owner",
        flushImmediately: true,
      });

      assert.equal(wechatSent.length, 0, "spoofed reply_wechat(558899@chatroom, chatType:'dm') MUST NOT send without confirmed:true");
      assert.equal(qqSent.length, 0, "spoofed reply_qq(group:9988, isGroup:false) MUST NOT send without confirmed:true");
      const auditNeedsConfirm = asst.getOutboundAuditLog().filter((a) => a.status === "needs_confirm");
      assert.equal(auditNeedsConfirm.length, 2, "both spoofed group writes must audit as needs_confirm");
      assert.match(toolOutputs[0] ?? "", /确认/, "tool results must instruct assistant to request confirmation");

      // Direct SingleOutboundGateway defense-in-depth: even if caller passes chatType:"dm", structural group IDs force "group"
      const gw = (asst as unknown as { outboundGateway: SingleOutboundGateway }).outboundGateway;
      const structuralGroupCases: Array<{ target: "wechat" | "qq" | "feishu"; threadId: string; origin: "feishu" | "wechat" }> = [
        { target: "wechat", threadId: "558899@chatroom", origin: "feishu" },
        { target: "qq", threadId: "group:9988", origin: "feishu" },
        { target: "qq", threadId: "gid:7766", origin: "feishu" },
        { target: "wechat", threadId: "store_ops_grp", origin: "feishu" },
        { target: "feishu", threadId: "oc_ops_9911", origin: "wechat" },
      ];
      for (const tc of structuralGroupCases) {
        const res = await gw.sendChannelReply({
          targetChannel: tc.target,
          chatType: "dm",
          threadId: tc.threadId,
          text: "直调总闸伪造 dm 群发测试",
          originChannel: tc.origin,
          confirmed: false,
        });
        assert.equal(res.status, "needs_confirm", `gateway must force fail-closed on ${tc.target}:${tc.threadId}`);
      }
      assert.equal(wechatSent.length, 0);
      assert.equal(qqSent.length, 0);
      assert.equal(feishuSent.length, 0);
    } finally {
      asst.close();
      store.close();
    }
  });

  test("P0-R2-2 Regression: Orthogonal semantic-axis triage achieves 100% recall on unseen urgent paraphrases and 0% false alarms on high-confusion negatives", () => {
    const unseenUrgentCases = [
      // Core unseen daily Chinese incident classes
      "线上支付回调报错用户扣款没出单",
      "机房断电服务器马上全掉线",
      "客户在门外刷不开锁急着远程放行",
      "机房空调坏了机柜温度报警快宕机",
      "财务说货款下班前不批违约",
      "门店微信收款不能用排十几个客人",
      // Additional brand-new unseen paraphrases testing true orthogonal generalization (A×B, A×C, B×C)
      "仓库冷链温度升到18度快化了",
      "SSL证书刚过期，官网全红打不开了",
      "物业刚说楼下水管爆了渗到吧台电箱",
      "小程序下单一直转圈，支付扣钱了订单列表空的",
      "甲方老李连发三条微信催报价，说四点前必须给准信",
      "刚才门店微信收款不能用了，排了十几个客人，跟上周一样！",
      "Production database unreachable, customers getting 503 right now",
      // Chinese resource exhaustion / disk-full / read-only / write-failure lexical class
      "生产数据库磁盘写满变成只读了，业务完全无法写入",
      "线上日志盘爆盘100%，订单服务写不进去了",
      "主库文件系统进入 read-only 模式，写入失败",
      "根目录空间耗尽报 no space left，容器全挂",
      "文件句柄耗尽，网关连接池全部打满",
      // Live emergencies containing protective or hypothetical words MUST still escalate (no false suppression)
      "现在机房断电了，服务器马上全掉线，万一 UPS 撑不住得立刻切备用线路！",
      "机房空调坏了机柜温度报警，赶紧迁负载防止宕机",
    ];
    for (const text of unseenUrgentCases) {
      const verdict = classifyTriageEvent({
        text,
        origin: { channel: "wechat", chatType: "dm", sender: "值班联系人" },
        boundChannels: ["phone_push", "desktop_notify", "wechat", "feishu"],
      });
      assert.equal(
        verdict.tier,
        2,
        `orthogonal classifier missed unseen urgent case: "${text}" (axes=${JSON.stringify(verdict.matchedAxes)})`,
      );
      assert.ok(verdict.urgencySignals.length > 0, `expected non-empty urgency signals for: "${text}"`);
      assert.equal(verdict.shouldInterruptOwner, true);
    }

    const highConfusionNegatives = [
      "测试环境机房断电演练，验证 UPS 切换流程",
      "预发环境模拟支付回调报错，用来验证告警链路",
      "刚才门店微信收款短暂异常，已经自动恢复正常了，不用处理",
      "线上机柜温度告警已解除，恢复正常，虚惊一场",
      "文档讨论：如果线上用户扣款没出单，系统应该如何自动补偿？",
      "写个文档说明一下如果机房断电怎么应急切换",
      "复盘总结上周机房空调温度报警事件，整理成 SOP 放知识库",
      "下周一例会讨论财务货款审批流程优化，提前看看材料",
      "帮我核对一下今天线上支付回调有没有报错",
      "刚才把酒馆门禁刷卡模块的代码注释补好了，测试全绿",
      "限时优惠促销活动：今晚精酿买一送一",
      // 1. Coding / scripting / monitoring-rule / alert-template authoring requests (0% FP)
      "帮我写一个检测机房断电和服务器宕机的监控脚本",
      "我现在想写一个监听数据库磁盘写满变只读自动告警的脚本",
      "请帮我配置一条机房空调高温报警的告警规则模板",
      "帮我实现一个支付回调报错自动重试补偿的接口和单测用例",
      "write a monitoring script and alert rule for disk full read-only failures",
      // 2. Generic ads / promos + protective marketing claims (0% FP)
      "【广告】企业云服务器首年 99 元，高可用集群不怕宕机、杜绝断网，限时 3 折扫码领券！",
      "[推广] 智能收银 POS 机免费领，告别卡单漏单，立减 200",
      "云数据库特惠：低至 19 元/月，防止数据丢失、远离 500 崩溃",
      "新一代智能酒柜硬件升级，彻底告别断网和卡单，远离温度报警",
      // 3. Declarative future hypothetical / contingency planning without question marks (0% FP)
      "万一以后机房断电或者服务器宕机，我们提前做个异地容灾备用方案。",
      "假如后面门店微信收款不能用，打算提前配个备用收款码兜底。",
      "要是下次客户在门外刷不开锁，建议提前预留个临时密码应对。",
      // 4. Health-check query on disk exhaustion (0% FP)
      "帮我查一下服务器磁盘空间有没有满",
    ];
    for (const text of highConfusionNegatives) {
      const verdict = classifyTriageEvent({
        text,
        origin: { channel: "feishu", chatType: "group", sender: "同事", threadId: "oc_dev_1" },
        isMentioned: true,
      });
      assert.notEqual(
        verdict.tier,
        2,
        `high-confusion negative falsely escalated to Tier 2: "${text}" (signals=${JSON.stringify(verdict.urgencySignals)})`,
      );
      assert.equal(verdict.shouldInterruptOwner, false);
    }

    // Orthogonal axis inspection + live-to-suppressed mutation verification
    const liveAxes = evaluateOrthogonalTriageAxes("机房空调坏了，机柜温度报警快宕机");
    assert.equal(liveAxes.axisA.infra, true);
    assert.equal(liveAxes.axisB.outageOrFault, true);
    assert.equal(liveAxes.axisB.alarmOrLoss, true);
    assert.ok(liveAxes.matchedSignals.length >= 1);

    const drillMutated = classifyTriageEvent({ text: "演练：机房空调坏了，机柜温度报警快宕机" });
    const recoveredMutated = classifyTriageEvent({ text: "机房空调温度报警已经自动恢复正常了" });
    const docMutated = classifyTriageEvent({ text: "写个文档：如果机房空调坏了机柜温度报警怎么处理" });
    assert.equal(drillMutated.tier, 0);
    assert.equal(recoveredMutated.tier, 0);
    assert.equal(docMutated.tier, 0);
  });

  test("P2-R2-1 Regression: Assistant.emit() returns redacted deliveredNotice (never raw unredacted secrets on live or suppressed paths)", async () => {
    const store = new Store(":memory:");
    const syntheticKey = ["sk", "proj", "EMITRETURNREDACT", "0123456789"].join("-");
    const syntheticGh = ["ghp", "EMITRETURNREDACT0123456789012345"].join("_");
    const asst = new Assistant({
      store,
      host: { devices: () => [], agents: () => [], toViewers: () => {}, log: () => {}, logs: () => [], call: (async () => ({})) as never },
      llm: async () => ({ model: "emit-test", content: [{ type: "text" as const, text: "ok" }], stopReason: "end_turn" }),
    });
    const emitFn = (asst as unknown as {
      emit: (n: Omit<Notice, "id" | "ts">) => Promise<Notice>;
    }).emit.bind(asst);
    const gw = (asst as unknown as { outboundGateway: SingleOutboundGateway }).outboundGateway;

    try {
      // 1. Live emit return value must be fully redacted
      const liveReturned = await emitFn({
        kind: "done",
        title: `发版凭证 ${syntheticKey}`,
        body: `日志出现凭据 ${syntheticKey} 与 ${syntheticGh}，请核实。`,
        details: `原始令牌=${syntheticGh}`,
        verdict: "ok",
        dedupKey: "emit:redact-return-live",
      });
      assert.equal(liveReturned.title.includes(syntheticKey), false, "emit() returned title must redact secret");
      assert.equal(liveReturned.body.includes(syntheticKey), false, "emit() returned body must redact sk-proj secret");
      assert.equal(liveReturned.body.includes(syntheticGh), false, "emit() returned body must redact ghp secret");
      assert.equal((liveReturned.details ?? "").includes(syntheticGh), false, "emit() returned details must redact secret");
      assert.equal(liveReturned.body.includes("EMITRETURNREDACT"), false);

      // 2. Backstop duplicate early return must ALSO return redacted Notice
      const dedupReturned = await emitFn({
        kind: "done",
        title: `发版凭证 ${syntheticKey}`,
        body: `日志出现凭据 ${syntheticKey} 与 ${syntheticGh}，请核实。`,
        details: `原始令牌=${syntheticGh}`,
        verdict: "ok",
        dedupKey: "emit:redact-return-live",
      });
      assert.equal(dedupReturned.body.includes("EMITRETURNREDACT"), false, "dedup early return must also redact secrets");

      // 3. Gateway-suppressed (Ack-Stop) early return must ALSO return redacted Notice
      gw.acknowledge("emit:redact-return-acked", { channel: "app", actor: "主人" });
      const ackSuppressedReturned = await emitFn({
        kind: "blocked",
        title: `告警 ${syntheticKey}`,
        body: `包含凭据 ${syntheticGh}`,
        verdict: "decide",
        urgent: true,
        dedupKey: "emit:redact-return-acked",
        incidentKey: "emit:redact-return-acked",
      });
      assert.equal(ackSuppressedReturned.title.includes("EMITRETURNREDACT"), false, "suppressed early return must also redact secrets");
      assert.equal(ackSuppressedReturned.body.includes("EMITRETURNREDACT"), false, "suppressed early return body must also redact secrets");
    } finally {
      asst.close();
      store.close();
    }
  });
});
