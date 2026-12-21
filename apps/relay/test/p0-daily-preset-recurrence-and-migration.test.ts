/**
 * Permanent P0 Regression Suite (Track 2 — Daily Preset Recurrence & Idempotent Legacy Migration):
 * 1. Enabling all 3 onboarding presets (`morning_briefing`, `rss_source_digest`, `daily_memory_digest`)
 *    attaches `{ kind: "daily", times: [HH:MM], tzOffsetMinutes }` + `triggerAssistant: true`, and
 *    continuously fires & wakes the assistant across 5 consecutive days with 0 duplicates, 0 stalls,
 *    and full trace preservation (even if one day suffers a transient error or empty LLM reply).
 * 2. Legacy dirty SQLite migration: 3 duplicate stale `2026-12-16` tasks (done + triggered + open,
 *    none with `recurrence`) idempotently converge on startup to 1 active daily recurring task per preset,
 *    advancing to today's upcoming wall-clock time (before slot) or tomorrow's matching time (after slot),
 *    while second restart & repeated `applyOnboardingPresets` calls perform 0 writes and create 0 duplicates.
 * 3. Preserves user customization (`paused: true`, custom scheduled time) and ordinary non-preset tasks.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { WorkspaceTask } from "@herdr-pocket/protocol";
import { ASSISTANT_ONBOARDING_PRESETS, Assistant } from "../src/assistant/assistant.ts";
import { Sealer } from "../src/assistant/configstore.ts";
import { Store } from "../src/store.ts";

const CONSECUTIVE_DAYS = 5;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const ONE_SECOND_MS = 1_000;
const REMINDER_TIMER_IDLE_MS = 600_000;
const EXPECTED_PRESET_COUNT = ASSISTANT_ONBOARDING_PRESETS.length;
const CLEANUP_MAX_RETRIES = 15;
const CLEANUP_RETRY_DELAY_MS = 100;

function cnTime(isoLocal: string): number {
  return Date.parse(`${isoLocal}:00+08:00`);
}

function makeStubHost(nowFn: () => number) {
  return {
    devices: () => [{ id: "dev-1", name: "Test Mac", kind: "host" as const, online: true, createdAt: nowFn(), lastSeenAt: nowFn() }],
    agents: () => [],
    call: async () => ({ ok: true }) as never,
    toViewers: () => {},
    log: () => {},
  };
}

describe("P0 Track 2: Daily Onboarding Preset Recurrence & Idempotent Self-Healing Migration", () => {
  it("runs all 3 daily presets across 5 consecutive days with daily assistant wakes, 0 duplicates, 0 stalls, and trace preservation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-p0-daily-preset-5days-"));
    try {
      let nowMs = cnTime("2026-12-21T08:00");
      const store = new Store(join(dir, "relay.db"));
      const sealer = new Sealer(join(dir, "relay.key"));
      const workspace = store.workspace(sealer);

      const wokeHistory: Array<{ dayIndex: number; text: string; at: number }> = [];
      let llmInvocation = 0;

      const assistant = new Assistant({
        store,
        workspace,
        now: () => nowMs,
        reminderTickMs: REMINDER_TIMER_IDLE_MS,
        llm: async (req) => {
          llmInvocation += 1;
          const lastMsg = req.messages[req.messages.length - 1];
          const promptText =
            typeof lastMsg?.content === "string"
              ? lastMsg.content
              : Array.isArray(lastMsg?.content)
                ? lastMsg.content.map((b) => ("text" in b ? b.text : "")).join("\n")
                : "";
          const dayIdx = Math.floor((nowMs - cnTime("2026-12-21T00:00")) / DAY_MS) + 1;
          wokeHistory.push({ dayIndex: dayIdx, text: promptText, at: nowMs });

          // Inject realistic transient fault on Day 3 for rss_source_digest (empty reply) to prove recurrence still advances to Day 4!
          if (dayIdx === 3 && promptText.includes("订阅源")) {
            return {
              model: "mock-daily",
              stopReason: "end_turn",
              content: [{ type: "text", text: "" }],
            };
          }
          return {
            model: "mock-daily",
            stopReason: "end_turn",
            content: [{ type: "text", text: `第 ${dayIdx} 天例行巡检完成（调用 #${llmInvocation}），核心事项一切正常。` }],
          };
        },
        host: makeStubHost(() => nowMs),
      });

      try {
        const allIds = ASSISTANT_ONBOARDING_PRESETS.map((p) => p.id);
        // Pass duplicated IDs to verify single-call deduplication as well.
        const seeded = assistant.applyOnboardingPresets([...allIds, ...allIds]);
        assert.equal(seeded.created.length, EXPECTED_PRESET_COUNT);
        assert.equal(seeded.existing.length, 0);

        const initialTasks = workspace.listTasks().map((e) => e.task);
        assert.equal(initialTasks.length, EXPECTED_PRESET_COUNT);
        for (const spec of ASSISTANT_ONBOARDING_PRESETS) {
          const found = initialTasks.find((t) => t.sourceRef === `preset:${spec.id}`);
          assert.ok(found, `expected task for preset:${spec.id}`);
          assert.equal(found.triggerAssistant, true);
          assert.equal(found.status, "todo");
          assert.equal(found.dateKey, "2026-12-21");
          assert.equal(found.scheduledTime, spec.scheduledTime);
          assert.equal(found.recurrence?.kind, "daily");
          assert.deepEqual(found.recurrence?.times, [spec.scheduledTime]);
          assert.equal(found.triggerAt, cnTime(`2026-12-21T${spec.scheduledTime}`));
        }

        // Advance clock across 5 full consecutive days and trigger every scheduled slot (09:30, 14:00, 22:30).
        const dailySlots = ["09:30", "14:00", "22:30"] as const;
        for (let dayOffset = 0; dayOffset < CONSECUTIVE_DAYS; dayOffset += 1) {
          const dayNum = 21 + dayOffset;
          const dateKey = `2026-12-${String(dayNum).padStart(2, "0")}`;
          const nextDateKey = `2026-12-${String(dayNum + 1).padStart(2, "0")}`;

          for (const slot of dailySlots) {
            nowMs = cnTime(`${dateKey}T${slot}`) + ONE_SECOND_MS;
            const jobs = assistant.tickCalendarTasks();
            assert.equal(jobs.length, 1, `Day ${dayOffset + 1} (${dateKey} ${slot}) must fire exactly 1 preset task`);
            await Promise.all(jobs);

            // Second tick immediately after must fire 0 jobs (deterministic idempotency watermark).
            const repeatJobs = assistant.tickCalendarTasks();
            assert.equal(repeatJobs.length, 0, `immediate re-tick on ${dateKey} ${slot} must not double-fire`);
          }

          // After all 3 slots of this day fired, every preset MUST have advanced cleanly to tomorrow and stayed `todo`.
          const afterDayTasks = workspace.listTasks().map((e) => e.task);
          assert.equal(afterDayTasks.length, EXPECTED_PRESET_COUNT, `Day ${dayOffset + 1} must retain strictly 3 tasks (0 duplicates)`);
          for (const spec of ASSISTANT_ONBOARDING_PRESETS) {
            const cur = afterDayTasks.find((t) => t.sourceRef === `preset:${spec.id}`)!;
            assert.equal(cur.status, "todo", `preset:${spec.id} must NEVER turn done after Day ${dayOffset + 1}`);
            assert.equal(cur.triggerAssistant, true);
            assert.equal(cur.recurrence?.kind, "daily");
            assert.equal(cur.dateKey, nextDateKey, `preset:${spec.id} must advance to ${nextDateKey}`);
            assert.equal(cur.scheduledTime, spec.scheduledTime);
            assert.equal(cur.triggerAt, cnTime(`${nextDateKey}T${spec.scheduledTime}`));
            assert.ok(
              (cur.trace?.messages?.length ?? 0) >= dayOffset + 1,
              `preset:${spec.id} trace history must be preserved across recurrence advances`,
            );
          }
        }

        // Verify all 5 days × 3 presets = 15 real assistant wakes occurred!
        assert.equal(wokeHistory.length, CONSECUTIVE_DAYS * EXPECTED_PRESET_COUNT);
        for (let d = 1; d <= CONSECUTIVE_DAYS; d += 1) {
          const dayWakes = wokeHistory.filter((w) => w.dayIndex === d);
          assert.equal(dayWakes.length, EXPECTED_PRESET_COUNT, `Day ${d} must wake assistant for all 3 presets`);
        }

        // Re-applying presets after 5 days creates 0 duplicates.
        const reApply = assistant.applyOnboardingPresets(allIds);
        assert.equal(reApply.created.length, 0);
        assert.equal(reApply.existing.length, EXPECTED_PRESET_COUNT);
        assert.equal(workspace.listTasks().length, EXPECTED_PRESET_COUNT);
      } finally {
        assistant.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    }
  });

  it("idempotently migrates dirty legacy SQLite with 3 stale 12-16 duplicate non-recurring presets to 1 active daily task (0 new rows on restart/re-apply)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-p0-preset-migration-"));
    const dbPath = join(dir, "relay.db");
    const keyPath = join(dir, "relay.key");
    try {
      const legacyTs = cnTime("2026-12-16T09:30");
      const store1 = new Store(dbPath);
      const sealer1 = new Sealer(keyPath);
      const workspace1 = store1.workspace(sealer1);

      // Seed dirty legacy SQLite state:
      // - 3 duplicate stale 12-16 `preset:morning_briefing` tasks (none with `recurrence`)
      // - 2 duplicate stale 12-16 `preset:daily_memory_digest` tasks (both stuck `done`, no `recurrence`)
      // - 1 ordinary user manual task (must remain untouched)
      const dirtyTasks: WorkspaceTask[] = [
        {
          id: "legacy-mb-done",
          title: "每日早间待办与项目速览",
          dateKey: "2026-12-16",
          scheduledTime: "09:30",
          triggerAt: legacyTs,
          triggerAssistant: false,
          lastTriggeredAt: legacyTs + ONE_SECOND_MS,
          status: "done",
          priority: "p2",
          source: "assistant",
          sourceRef: "preset:morning_briefing",
          trace: {
            messages: [{ id: "old-msg-1", role: "assistant", text: "12-16 早间速览已完成", ts: legacyTs + 5_000 }],
            executionResult: "12-16 早间速览摘要",
          },
          createdAt: legacyTs - 60_000,
          updatedAt: legacyTs + 5_000,
        },
        {
          id: "legacy-mb-triggered",
          title: "每日早间待办与项目速览",
          dateKey: "2026-12-16",
          scheduledTime: "09:30",
          triggerAt: legacyTs,
          triggerAssistant: true,
          lastTriggeredAt: legacyTs + 2_000,
          status: "todo",
          priority: "p2",
          source: "assistant",
          sourceRef: "preset:morning_briefing",
          createdAt: legacyTs - 30_000,
          updatedAt: legacyTs + 2_000,
        },
        {
          id: "legacy-mb-dup-newest",
          title: "每日早间待办与项目速览",
          dateKey: "2026-12-16",
          scheduledTime: "09:30",
          triggerAt: legacyTs,
          triggerAssistant: true,
          status: "todo",
          priority: "p2",
          source: "assistant",
          sourceRef: "preset:morning_briefing",
          createdAt: legacyTs - 10_000,
          updatedAt: legacyTs + 10_000,
        },
        {
          id: "legacy-dmd-done-1",
          title: "每日全盘复盘与记忆整理",
          dateKey: "2026-12-16",
          scheduledTime: "22:30",
          triggerAt: cnTime("2026-12-16T22:30"),
          triggerAssistant: false,
          status: "done",
          priority: "p2",
          source: "assistant",
          sourceRef: "preset:daily_memory_digest",
          createdAt: legacyTs,
          updatedAt: cnTime("2026-12-16T22:31"),
        },
        {
          id: "legacy-dmd-done-2",
          title: "每日全盘复盘与记忆整理",
          dateKey: "2026-12-16",
          scheduledTime: "22:30",
          triggerAt: cnTime("2026-12-16T22:30"),
          triggerAssistant: false,
          status: "done",
          priority: "p2",
          source: "assistant",
          sourceRef: "preset:daily_memory_digest",
          createdAt: legacyTs + 1000,
          updatedAt: cnTime("2026-12-16T22:35"),
        },
        {
          id: "user-manual-keep",
          title: "手工创建的版本回归清单",
          dateKey: "2026-12-16",
          status: "todo",
          priority: "p0",
          source: "manual",
          createdAt: legacyTs,
          updatedAt: legacyTs,
        },
      ];
      for (const t of dirtyTasks) workspace1.upsertTask(t);
      assert.equal(workspace1.listTasks().length, 6);

      // Boot #1 at 2026-12-21 10:15 (AFTER 09:30, BEFORE 22:30):
      // - morning_briefing MUST converge from 3 stale rows -> 1 active daily row scheduled for TOMORROW (2026-12-22 09:30)
      // - daily_memory_digest MUST converge from 2 done rows -> 1 active daily row scheduled for TODAY (2026-12-21 22:30)
      // - user-manual-keep MUST stay completely untouched
      const boot1Now = cnTime("2026-12-21T10:15");
      const asst1 = new Assistant({
        store: store1,
        workspace: workspace1,
        now: () => boot1Now,
        reminderTickMs: REMINDER_TIMER_IDLE_MS,
        host: makeStubHost(() => boot1Now),
      });

      try {
        const tasksAfterBoot1 = workspace1.listTasks().map((e) => e.task);
        assert.equal(tasksAfterBoot1.length, 3, "6 dirty rows must converge to 2 healed presets + 1 user task");

        const mbRows = tasksAfterBoot1.filter((t) => t.sourceRef === "preset:morning_briefing");
        assert.equal(mbRows.length, 1, "3 stale morning_briefing rows must converge to strictly 1");
        const mb = mbRows[0]!;
        assert.equal(mb.status, "todo");
        assert.equal(mb.triggerAssistant, true);
        assert.equal(mb.recurrence?.kind, "daily");
        assert.deepEqual(mb.recurrence?.times, ["09:30"]);
        assert.equal(mb.dateKey, "2026-12-22", "past 09:30 today -> next occurrence must advance to tomorrow 09:30");
        assert.equal(mb.scheduledTime, "09:30");
        assert.equal(mb.triggerAt, cnTime("2026-12-22T09:30"));
        assert.equal(mb.trace?.executionResult, "12-16 早间速览摘要", "merged trace executionResult must be preserved");
        assert.equal(mb.trace?.messages.some((m) => m.id === "old-msg-1"), true);

        const dmdRows = tasksAfterBoot1.filter((t) => t.sourceRef === "preset:daily_memory_digest");
        assert.equal(dmdRows.length, 1, "2 done daily_memory_digest rows must converge to strictly 1");
        const dmd = dmdRows[0]!;
        assert.equal(dmd.status, "todo");
        assert.equal(dmd.triggerAssistant, true);
        assert.equal(dmd.recurrence?.kind, "daily");
        assert.deepEqual(dmd.recurrence?.times, ["22:30"]);
        assert.equal(dmd.dateKey, "2026-12-21", "before 22:30 today -> next occurrence must schedule for today 22:30");
        assert.equal(dmd.scheduledTime, "22:30");
        assert.equal(dmd.triggerAt, cnTime("2026-12-21T22:30"));

        const manual = tasksAfterBoot1.find((t) => t.id === "user-manual-keep")!;
        assert.equal(manual.dateKey, "2026-12-16");
        assert.equal(manual.priority, "p0");

        // Re-applying already-present presets must create 0 new tasks
        const reApply1 = asst1.applyOnboardingPresets(["morning_briefing", "daily_memory_digest"]);
        assert.equal(reApply1.created.length, 0);
        assert.deepEqual(reApply1.existing.sort(), ["daily_memory_digest", "morning_briefing"]);
        assert.equal(workspace1.listTasks().length, 3);
      } finally {
        asst1.close();
        store1.close();
      }

      // Boot #2 on the SAME persisted SQLite DB (simulating 2nd Relay restart):
      // Must be a 100% zero-write idempotent no-op!
      const store2 = new Store(dbPath);
      const sealer2 = new Sealer(keyPath);
      const workspace2 = store2.workspace(sealer2);
      const tokenBeforeBoot2 = workspace2.changeToken();
      const boot2Now = cnTime("2026-12-21T10:16");
      const asst2 = new Assistant({
        store: store2,
        workspace: workspace2,
        now: () => boot2Now,
        reminderTickMs: REMINDER_TIMER_IDLE_MS,
        host: makeStubHost(() => boot2Now),
      });

      try {
        assert.equal(workspace2.changeToken(), tokenBeforeBoot2, "2nd restart on already-healed DB must write 0 rows");
        const healAgain = asst2.healOnboardingPresetTasks();
        assert.deepEqual(healAgain, { healed: 0, deduped: 0, revived: 0 });
        const reApply2 = asst2.applyOnboardingPresets(["morning_briefing", "daily_memory_digest"]);
        assert.equal(reApply2.created.length, 0);
        assert.equal(reApply2.existing.length, 2);
        assert.equal(workspace2.listTasks().length, 3);
      } finally {
        asst2.close();
        store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    }
  });

  it("respects user-paused daily preset and custom scheduled time during startup healing", () => {
    const dir = mkdtempSync(join(tmpdir(), "hp-p0-preset-paused-"));
    try {
      const nowMs = cnTime("2026-12-21T08:00");
      const store = new Store(join(dir, "relay.db"));
      const sealer = new Sealer(join(dir, "relay.key"));
      const workspace = store.workspace(sealer);

      workspace.upsertTask({
        id: "custom-paused-mb",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-22",
        scheduledTime: "08:15",
        triggerAt: cnTime("2026-12-22T08:15"),
        triggerAssistant: true,
        recurrence: { kind: "daily", times: ["08:15"], tzOffsetMinutes: 480, paused: true },
        status: "todo",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: nowMs - DAY_MS,
        updatedAt: nowMs - DAY_MS,
      });

      const tokenBefore = workspace.changeToken();
      const assistant = new Assistant({
        store,
        workspace,
        now: () => nowMs,
        reminderTickMs: REMINDER_TIMER_IDLE_MS,
        host: makeStubHost(() => nowMs),
      });

      try {
        assert.equal(workspace.changeToken(), tokenBefore, "paused preset with custom time must not be modified");
        const task = workspace.getTask("custom-paused-mb")?.task;
        assert.ok(task);
        assert.equal(task.recurrence?.paused, true);
        assert.deepEqual(task.recurrence?.times, ["08:15"]);
        assert.equal(task.scheduledTime, "08:15");
      } finally {
        assistant.close();
        store.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: CLEANUP_MAX_RETRIES, retryDelay: CLEANUP_RETRY_DELAY_MS });
    }
  });
});
