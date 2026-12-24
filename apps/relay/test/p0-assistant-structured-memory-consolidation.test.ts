import test from "node:test";
import assert from "node:assert/strict";
import { Sealer } from "../src/assistant/configstore.ts";
import {
  createNightlyConsolidationScheduler,
  shouldRunNightlyMemoryConsolidation,
} from "../src/assistant/scheduledDispatch.ts";
import { DAILY_NOTE_RETENTION_DAYS } from "../src/assistant/structuredMemory.ts";
import { Store } from "../src/store.ts";

test("Layer 4: three-tier structured memory persists sealed entries with priority & entity dedup merge", () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mem = store.structuredMemory(sealer);

  // Tier 1: owner_rules priority & key dedup merge
  const r1 = mem.upsertOwnerRule({
    key: "reply-style",
    content: "直接用自然正文回复，不要折叠。",
    priority: 60,
    tags: ["style"],
  });
  const r2 = mem.upsertOwnerRule({
    key: "reply-style",
    content: "直接用自然正文回复，结论放第一句。",
    priority: 90,
    tags: ["concise"],
  });
  assert.equal(r1.id, r2.id, "same key in owner_rules must merge in-place");
  assert.equal(r2.priority, 90);
  assert.equal(r2.mentionCount, 2);
  assert.deepEqual(r2.tags.sort(), ["concise", "style"]);

  // Tier 2: profiles entity merge
  const p1 = mem.upsertProfile({
    key: "person:alice",
    content: "负责 Relay 核心网关",
    tags: ["backend"],
  });
  const p2 = mem.upsertProfile({
    key: "person:alice",
    content: "兼管 CI 门禁与发布脚本",
    tags: ["release"],
  });
  assert.equal(p1.id, p2.id);
  assert.ok(p2.content.includes("负责 Relay 核心网关"));
  assert.ok(p2.content.includes("兼管 CI 门禁与发布脚本"));

  // Tier 3: daily_notes
  mem.appendDailyNote({
    key: "note-1",
    dateKey: "2026-12-20",
    content: "完成五层核心架构评审。",
    tags: ["milestone"],
  });

  // Re-open on same SQLite DB to verify durable persistence
  const reloaded = store.structuredMemory(sealer);
  assert.equal(reloaded.list({ tier: "owner_rules" }).length, 1);
  assert.equal(reloaded.list({ tier: "profiles" }).length, 1);
  assert.equal(reloaded.list({ tier: "daily_notes" }).length, 1);
});

test("Layer 4: nightly silent self-consolidation distills daily_notes -> owner_rules/profiles, prunes stale noise, is same-day idempotent, and sends 0 notifications", () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mem = store.structuredMemory(sealer);

  // Recent rule-like daily note -> should promote to owner_rules
  mem.appendDailyNote({
    key: "prefer-direct-diff",
    dateKey: "2026-12-22",
    content: "偏好：每次发布前必须先给出文件级 diff 摘要。",
    tags: ["preference"],
    confidence: 0.9,
  });

  // Recent profile-like daily note -> should merge into profiles
  mem.appendDailyNote({
    key: "project:pocket-relay",
    dateKey: "2026-12-22",
    content: "项目：pocket-relay 负责消息中继与安全审批闸门。",
    tags: ["project"],
    confidence: 0.9,
  });

  // Low-value temporary noise note (older than 1 day) -> should be pruned
  mem.appendDailyNote({
    key: "temp-noise",
    dateKey: "2026-12-21",
    content: "临时测试打印 ping ok",
    tags: ["noise"],
    confidence: 0.2,
  });

  // Expired daily note (> DAILY_NOTE_RETENTION_DAYS = 14 days old) -> should be pruned
  mem.appendDailyNote({
    key: "ancient-note",
    dateKey: "2026-12-01",
    content: "三周前的临时调试记录",
    tags: ["debug"],
    confidence: 0.7,
  });

  // Fresh non-noise note within retention window -> kept
  mem.appendDailyNote({
    key: "recent-standup",
    dateKey: "2026-12-23",
    content: "今天完成了 Layer 4 验收。",
    tags: ["log"],
    confidence: 0.8,
  });

  assert.equal(DAILY_NOTE_RETENTION_DAYS, 14);

  const firstRun = mem.runNightlyMemoryConsolidation({ dateKey: "2026-12-23" });
  assert.equal(firstRun.skipped, false);
  assert.equal(firstRun.notificationsSent, 0, "nightly consolidation MUST be strictly silent (0 notifications)");
  assert.equal(firstRun.promotedRules, 1);
  assert.equal(firstRun.updatedProfiles, 1);
  assert.equal(firstRun.prunedNotes, 2, "must prune both expired (>14d) and aged low-value noise notes");

  const rules = mem.list({ tier: "owner_rules" });
  assert.equal(rules.length, 1);
  assert.ok(rules[0]!.content.includes("文件级 diff 摘要"));

  const profiles = mem.list({ tier: "profiles" });
  assert.equal(profiles.length, 1);
  assert.equal(profiles[0]!.key, "project:pocket-relay");

  const remainingNotes = mem.list({ tier: "daily_notes" });
  assert.ok(!remainingNotes.some((n) => n.key === "ancient-note"));
  assert.ok(!remainingNotes.some((n) => n.key === "temp-noise"));
  assert.ok(remainingNotes.some((n) => n.key === "recent-standup"));

  // Same-day idempotency watermark: second run on same dateKey skips with zero duplicate merges
  const secondRun = mem.runNightlyMemoryConsolidation({ dateKey: "2026-12-23" });
  assert.equal(secondRun.skipped, true);
  assert.equal(secondRun.promotedRules, 0);
  assert.equal(secondRun.updatedProfiles, 0);
  assert.equal(secondRun.prunedNotes, 0);
  assert.equal(secondRun.notificationsSent, 0);
  assert.equal(mem.list({ tier: "owner_rules" }).length, 1);
  assert.equal(mem.list({ tier: "owner_rules" })[0]!.mentionCount, 1);
});

test("Layer 4 scheduler hook: fires silently once per day at/after 03:00 local time", () => {
  const store = new Store(":memory:");
  const sealer = new Sealer(null);
  const mem = store.structuredMemory(sealer);
  let invocations = 0;

  const scheduler = createNightlyConsolidationScheduler(
    ({ nowMs, dateKey }) => {
      invocations += 1;
      return mem.runNightlyMemoryConsolidation({ nowMs, dateKey });
    },
    { getLastRunDateKey: () => mem.getLastConsolidationDateKey(), tzOffsetMinutes: 480 },
  );

  // 02:30 Asia/Shanghai -> before 03:00 target hour
  const t0230 = Date.parse("2026-12-23T02:30:00+08:00");
  assert.equal(shouldRunNightlyMemoryConsolidation({ nowMs: t0230, lastRunDateKey: null, tzOffsetMinutes: 480 }).shouldRun, false);
  assert.equal(scheduler.tick(t0230), null);
  assert.equal(invocations, 0);

  // 03:05 Asia/Shanghai -> triggers once silently
  const t0305 = Date.parse("2026-12-23T03:05:00+08:00");
  const r1 = scheduler.tick(t0305);
  assert.ok(r1 && r1.skipped === false && r1.notificationsSent === 0);
  assert.equal(invocations, 1);

  // 04:00 same day -> already ran today, no-op
  const t0400 = Date.parse("2026-12-23T04:00:00+08:00");
  assert.equal(scheduler.tick(t0400), null);
  assert.equal(invocations, 1);

  // Next day 03:10 -> runs once for new day
  const tNextDay = Date.parse("2026-12-24T03:10:00+08:00");
  const r2 = scheduler.tick(tNextDay);
  assert.ok(r2 && r2.dateKey === "2026-12-24" && r2.notificationsSent === 0);
  assert.equal(invocations, 2);
});
