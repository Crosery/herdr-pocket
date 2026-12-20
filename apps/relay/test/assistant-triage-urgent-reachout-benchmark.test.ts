import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  CHANNEL_COALESCE_WINDOW_MS,
  OUTBOUND_LEDGER_MAX_ENTRIES,
  OUTBOUND_MAX_PER_WINDOW_NORMAL,
  URGENT_REACHOUT_SLA_MS,
  type AssistantOrigin,
  type Notice,
} from "@herdr-pocket/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { ChannelIngressCoalescer } from "../src/assistant/channelCoalescer.ts";
import { resolveLazyChannelToolDefs, searchLazyChannelTools } from "../src/assistant/channelTools.ts";
import { SingleOutboundGateway, type OutboundAdapterPayload } from "../src/assistant/outboundGateway.ts";
import { classifyTriageEvent } from "../src/assistant/triagePolicy.ts";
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
    const clock = { ms: new Date(2026, 11, 20, 2, 15, 0).getTime() };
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

      // Advance clock outside quiet hours (10:00) and flood distinct Tier 1 items to trip sliding-window rate limit
      clock.ms = new Date(2026, 11, 20, 10, 0, 0).getTime();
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

  test("Seeded PBT (180 ops): SingleOutboundGateway preserves Ack-Stop, deterministic state-delta dedup across +1y jumps, and bounded audit ledger", async () => {
    const rng = makeMulberry32(PBT_SEED);
    const clock = { ms: 1_797_760_000_000 };
    const lastSentFpByIncident = new Map<string, string>();
    const ackedIncidents = new Set<string>();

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
          ackedIncidents.add(inc);
        } else {
          const stateFp = statePool[Math.floor(rng() * statePool.length)]!;
          const prevFp = lastSentFpByIncident.get(inc);
          const res = await gw.notifyOwner({
            urgency: "urgent",
            sourceChannel: "wechat",
            dedupKey: inc,
            stateFingerprint: stateFp,
            title: `事件 ${inc}`,
            summary: `状态 ${stateFp}`,
          });
          if (ackedIncidents.has(inc)) {
            assert.equal(
              res.status,
              "suppressed_acked",
              `step ${step}: acknowledged incident ${inc} must NEVER re-notify`,
            );
          } else if (prevFp === stateFp) {
            assert.equal(
              res.status,
              "suppressed_dedup",
              `step ${step}: unchanged fingerprint ${inc}::${stateFp} must NEVER send twice`,
            );
          } else if (res.status === "sent") {
            lastSentFpByIncident.set(inc, stateFp);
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
      stateFingerprint: "new-state-after-ack",
      title: "酒馆微信急找：1号酒头断网",
      summary: "再次提醒",
    });
    assert.equal(suppressed.status, "suppressed_acked", "HTTP Ack-Stop must suppress any subsequent escalation");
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
});
