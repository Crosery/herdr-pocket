/**
 * Permanent P0 Regression Suite (Track 2 — Mobile Daily Presets, Idempotent Migration & Calendar Layering):
 * 1. Verifies `MOBILE_ONBOARDING_PRESETS` and `planMobilePresetSeedAndHeal` attach daily `recurrence`
 *    (`{ kind: "daily", times: [HH:MM], tzOffsetMinutes }`) + `triggerAssistant: true`, deduplicate
 *    stale `2026-12-16` duplicates, revive expired/done presets to today's upcoming slot or tomorrow,
 *    and stay 100% idempotent on repeat calls.
 * 2. Verifies Mobile calendar noise layering (`全部` / `我的待办` / `助理例行` / `群聊提炼`),
 *    `隐藏已完成`, `P0-P1 聚焦`, day partitioning into core todos vs daily routines, and dynamic
 *    semantic labels (`每天 09:30 · 自动执行`) with ZERO raw `preset:*` leakage.
 * 3. Verifies `MobileCalendarTab.tsx` structural contracts, zero direct raw `sourceRef` rendering,
 *    zero emojis, zero bright green indicators, and zero banned copy.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { WorkspaceTask } from "@herdr-pocket/protocol";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}
interface NodeFsApi {
  existsSync: (p: string) => boolean;
  readFileSync: (p: string | URL, enc: "utf8") => string;
}
interface NodeUrlApi {
  fileURLToPath: (u: string | URL) => string;
}

const HOOK_KEY = "__hpMobileTrack2CalendarHooksInstalled__";
const PROTO_URL = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

const modSpec = "node:module";
const fsSpec = "node:fs";
const urlSpec = "node:url";
const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
const { existsSync, readFileSync } = (await import(fsSpec)) as NodeFsApi;
const { fileURLToPath } = (await import(urlSpec)) as NodeUrlApi;

const globalState = globalThis as Record<string, unknown>;
if (!globalState[HOOK_KEY]) {
  globalState[HOOK_KEY] = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") {
        return { url: PROTO_URL, shortCircuit: true };
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const {
  DEFAULT_MOBILE_CALENDAR_FILTER,
  MOBILE_CALENDAR_CATEGORY_OPTIONS,
  MOBILE_ONBOARDING_PRESETS,
  classifyMobileTaskCategory,
  countMobileCalendarCategories,
  countMobileHiddenDoneTasks,
  filterMobileCalendarTasks,
  formatDateKeyInTimeZone,
  formatMobileRecurrenceBadge,
  formatMobileSourceLabel,
  partitionMobileDayTasks,
  planMobilePresetSeedAndHeal,
  resolveTimeZoneOffsetMinutes,
} = await import("../src/lib/mobileCalendarFilter.ts");
const { addDaysToDateKey, buildNewWorkspaceTask, applyWorkspaceTaskPatch } = await import(
  "../src/lib/mobileCalendar.ts"
);

const EMOJI_RE = /\p{Extended_Pictographic}/u;

const USER_ACTIVE_COUNT = 22;
const GROUP_ACTIVE_COUNT = 8;
const DONE_COUNT = 10;
const ROUTINE_COUNT = 3;
const SHANGHAI_TZ_OFFSET_MINUTES = 480;
const LOS_ANGELES_WINTER_TZ_OFFSET_MINUTES = -480;
const UTC_TZ_OFFSET_MINUTES = 0;

function cnTime(isoLocal: string): number {
  return Date.parse(`${isoLocal}:00+08:00`);
}

function buildMobileDataset(todayKey: string, nowTs: number): WorkspaceTask[] {
  const tasks: WorkspaceTask[] = [];
  for (const [idx, preset] of MOBILE_ONBOARDING_PRESETS.entries()) {
    tasks.push({
      id: `m-preset-${preset.id}`,
      title: preset.title,
      goal: preset.desc,
      dateKey: todayKey,
      scheduledTime: preset.scheduledTime,
      triggerAt: nowTs + (idx + 1) * 3_600_000,
      triggerAssistant: true,
      recurrence: { kind: "daily", times: [preset.scheduledTime], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      status: "todo",
      priority: preset.priority,
      source: "assistant",
      sourceRef: `preset:${preset.id}`,
      createdAt: nowTs - 600_000 + idx * 1_000,
      updatedAt: nowTs - 300_000 + idx * 1_000,
    });
  }

  for (let i = 0; i < USER_ACTIVE_COUNT; i += 1) {
    tasks.push({
      id: `m-user-${i + 1}`,
      title: `移动端核心任务 #${i + 1}`,
      dateKey: addDaysToDateKey(todayKey, i < 5 ? 0 : (i % 5) + 1),
      status: i === 0 ? "doing" : "todo",
      priority: i % 4 === 0 ? "p0" : i % 2 === 0 ? "p1" : "p2",
      source: i % 3 === 0 ? "hrp" : "manual",
      createdAt: nowTs - 500_000 + i * 1_000,
      updatedAt: nowTs - 100_000 + i * 1_000,
    });
  }

  for (let i = 0; i < GROUP_ACTIVE_COUNT; i += 1) {
    tasks.push({
      id: `side-mobile-group-${i + 1}`,
      title: `群聊提炼事项 #${i + 1}`,
      dateKey: addDaysToDateKey(todayKey, i < 2 ? 0 : (i % 3) + 1),
      status: "todo",
      priority: i % 2 === 0 ? "p0" : "p1",
      source: "assistant",
      sourceRef: i % 2 === 0 ? "从助理" : `feishu:产品群-${i + 1}`,
      createdAt: nowTs - 400_000 + i * 1_000,
      updatedAt: nowTs - 90_000 + i * 1_000,
    });
  }

  for (let i = 0; i < DONE_COUNT; i += 1) {
    tasks.push({
      id: `m-done-${i + 1}`,
      title: `已完成任务 #${i + 1}`,
      dateKey: addDaysToDateKey(todayKey, i < 4 ? 0 : -(i - 3)),
      status: "done",
      priority: i % 2 === 0 ? "p1" : "p2",
      source: "manual",
      createdAt: nowTs - 800_000 + i * 1_000,
      updatedAt: nowTs - 50_000 + i * 1_000,
    });
  }

  return tasks;
}

describe("P0 Track 2 Mobile: Daily Preset Recurrence, Idempotent Heal & Calendar Noise Layering", () => {
  test("planMobilePresetSeedAndHeal attaches daily recurrence, deduplicates stale 12-16 tasks, and stays 100% idempotent", () => {
    const allIds = MOBILE_ONBOARDING_PRESETS.map((p) => p.id);
    const morningNow = cnTime("2026-12-21T08:00");

    // 0. Cross-timezone helpers strictly follow explicit `timeZone` independent of host OS TZ
    assert.equal(formatDateKeyInTimeZone(morningNow, "Asia/Shanghai"), "2026-12-21");
    assert.equal(formatDateKeyInTimeZone(morningNow, "UTC"), "2026-12-21");
    assert.equal(formatDateKeyInTimeZone(morningNow, "America/Los_Angeles"), "2026-12-20");
    assert.equal(resolveTimeZoneOffsetMinutes(morningNow, "Asia/Shanghai"), SHANGHAI_TZ_OFFSET_MINUTES);
    assert.equal(resolveTimeZoneOffsetMinutes(morningNow, "UTC"), UTC_TZ_OFFSET_MINUTES);
    assert.equal(resolveTimeZoneOffsetMinutes(morningNow, "America/Los_Angeles"), LOS_ANGELES_WINTER_TZ_OFFSET_MINUTES);

    // 1. Fresh seed creates 3 daily recurring tasks for today's upcoming slots in Asia/Shanghai regardless of host TZ
    const freshPlan = planMobilePresetSeedAndHeal([], [...allIds, ...allIds], morningNow, "Asia/Shanghai");
    assert.equal(freshPlan.createdIds.length, ROUTINE_COUNT);
    assert.equal(freshPlan.deleteIds.length, 0);
    assert.equal(freshPlan.upserts.length, ROUTINE_COUNT);
    for (const spec of MOBILE_ONBOARDING_PRESETS) {
      const created = freshPlan.upserts.find((t) => t.sourceRef === `preset:${spec.id}`);
      assert.ok(created);
      assert.equal(created.triggerAssistant, true);
      assert.equal(created.status, "todo");
      assert.equal(created.dateKey, "2026-12-21");
      assert.equal(created.scheduledTime, spec.scheduledTime);
      assert.equal(created.recurrence?.kind, "daily");
      assert.deepEqual(created.recurrence?.times, [spec.scheduledTime]);
      assert.equal(created.recurrence?.tzOffsetMinutes, SHANGHAI_TZ_OFFSET_MINUTES);
    }

    // 2. Repeat call on healthy tasks produces 0 upserts, 0 deletes, 0 creations
    const repeatPlan = planMobilePresetSeedAndHeal(freshPlan.upserts, allIds, morningNow, "Asia/Shanghai");
    assert.equal(repeatPlan.createdIds.length, 0);
    assert.equal(repeatPlan.upserts.length, 0);
    assert.equal(repeatPlan.deleteIds.length, 0);
    assert.equal(repeatPlan.existingIds.length, ROUTINE_COUNT);

    // 3. Dirty 2026-12-16 duplicates (done + open with custom 08:15, no recurrence) after 09:30 -> dedupe & revive to tomorrow 08:15 preserving custom time
    const afterMorningNow = cnTime("2026-12-21T10:30");
    const dirtyLegacy: WorkspaceTask[] = [
      {
        id: "dup-1",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-16",
        scheduledTime: "09:30",
        status: "done",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: cnTime("2026-12-16T09:00"),
        updatedAt: cnTime("2026-12-16T09:35"),
      },
      {
        id: "dup-2",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-16",
        scheduledTime: "08:15",
        status: "todo",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: cnTime("2026-12-16T09:05"),
        updatedAt: cnTime("2026-12-16T09:40"),
      },
      {
        id: "dup-3",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-16",
        scheduledTime: "09:30",
        status: "done",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: cnTime("2026-12-16T09:06"),
        updatedAt: cnTime("2026-12-16T09:41"),
      },
    ];
    const healPlan = planMobilePresetSeedAndHeal(dirtyLegacy, ["morning_briefing"], afterMorningNow, "Asia/Shanghai");
    assert.equal(healPlan.deleteIds.length, 2, "must tombstone 2 duplicate rows");
    assert.equal(healPlan.upserts.length, 1);
    const healed = healPlan.upserts[0]!;
    assert.equal(healed.status, "todo");
    assert.equal(healed.triggerAssistant, true);
    assert.equal(healed.recurrence?.kind, "daily");
    assert.equal(healed.scheduledTime, "08:15", "healing must preserve custom 08:15 instead of overwriting with 09:30");
    assert.deepEqual(healed.recurrence?.times, ["08:15"]);
    assert.equal(healed.recurrence?.tzOffsetMinutes, SHANGHAI_TZ_OFFSET_MINUTES);
    assert.equal(healed.dateKey, "2026-12-22", "past 08:15 today -> advance to tomorrow 08:15");
    assert.equal(healed.triggerAt, cnTime("2026-12-22T08:15"));

    // 4. Paused preset is strictly respected (0 upserts, never forced to triggerAssistant: true or unpaused)
    const pausedLegacy: WorkspaceTask[] = [
      {
        id: "paused-mb",
        title: "每日早间待办与项目速览",
        dateKey: "2026-12-16",
        scheduledTime: "08:15",
        triggerAssistant: false,
        recurrence: { kind: "daily", times: ["08:15"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES, paused: true },
        status: "done",
        priority: "p2",
        source: "assistant",
        sourceRef: "preset:morning_briefing",
        createdAt: cnTime("2026-12-16T08:00"),
        updatedAt: cnTime("2026-12-16T08:20"),
      },
    ];
    const pausedPlan = planMobilePresetSeedAndHeal(pausedLegacy, ["morning_briefing"], afterMorningNow, "Asia/Shanghai");
    assert.equal(pausedPlan.upserts.length, 0, "paused preset must never be unpaused or rewritten");
    assert.equal(pausedPlan.createdIds.length, 0);
    assert.deepEqual(pausedPlan.existingIds, ["morning_briefing"]);

    // 5. P0-2: buildNewWorkspaceTask + applyWorkspaceTaskPatch sync recurrence.times on single-slot edit (09:30 -> 08:00)
    const built = buildNewWorkspaceTask({
      title: "自定义每日检查",
      dateKey: "2026-12-21",
      scheduledTime: "09:30",
      triggerAssistant: true,
      recurrence: { kind: "daily", times: ["09:30"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      source: "assistant",
      sourceRef: "preset:morning_briefing",
      now: morningNow,
      timeZone: "Asia/Shanghai",
    });
    assert.equal(built.recurrence?.kind, "daily");
    const patchedPriority = applyWorkspaceTaskPatch(built, { priority: "p1" }, morningNow + 1_000, "Asia/Shanghai");
    assert.deepEqual(patchedPriority.recurrence, built.recurrence);

    const patchedTime = applyWorkspaceTaskPatch(built, { scheduledTime: "08:00" }, morningNow + 2_000, "Asia/Shanghai");
    assert.equal(patchedTime.scheduledTime, "08:00");
    assert.deepEqual(patchedTime.recurrence?.times, ["08:00"], "editing scheduledTime must sync recurrence.times");
    assert.equal(formatMobileRecurrenceBadge(patchedTime), "每天 08:00 · 自动执行");

    const multiSlotBuilt = buildNewWorkspaceTask({
      title: "多时段看盘",
      dateKey: "2026-12-21",
      scheduledTime: "09:15",
      triggerAssistant: true,
      recurrence: { kind: "weekdays", times: ["09:15", "13:05", "14:35"], tzOffsetMinutes: SHANGHAI_TZ_OFFSET_MINUTES },
      now: morningNow,
      timeZone: "Asia/Shanghai",
    });
    const patchedMulti = applyWorkspaceTaskPatch(multiSlotBuilt, { scheduledTime: "09:20" }, morningNow + 3_000, "Asia/Shanghai");
    assert.deepEqual(patchedMulti.recurrence?.times, ["09:15", "13:05", "14:35"]);
  });

  test("mobile calendar filter, category partition, hideDone, P0-P1 focus, and dynamic semantic badges never expose preset:", () => {
    const todayKey = "2026-12-21";
    const dataset = buildMobileDataset(todayKey, cnTime("2026-12-21T08:00"));

    assert.equal(MOBILE_CALENDAR_CATEGORY_OPTIONS.length, 4);
    const countsAll = countMobileCalendarCategories(dataset, { hideDone: false, priority: "all", query: "" });
    assert.equal(countsAll.mine + countsAll.routine + countsAll.group, countsAll.all);
    assert.equal(countsAll.routine, ROUTINE_COUNT);
    assert.equal(countsAll.group, GROUP_ACTIVE_COUNT);
    assert.equal(countsAll.mine, USER_ACTIVE_COUNT + DONE_COUNT);

    const activeCounts = countMobileCalendarCategories(dataset, { hideDone: true, priority: "all", query: "" });
    assert.equal(activeCounts.all, USER_ACTIVE_COUNT + GROUP_ACTIVE_COUNT + ROUTINE_COUNT);
    assert.equal(countMobileHiddenDoneTasks(dataset, { category: "all", priority: "all", query: "" }), DONE_COUNT);

    const focusFiltered = filterMobileCalendarTasks(dataset, {
      ...DEFAULT_MOBILE_CALENDAR_FILTER,
      priority: "focus",
    });
    assert.ok(focusFiltered.length > 0 && focusFiltered.every((t) => t.priority === "p0" || t.priority === "p1"));

    const todayFiltered = filterMobileCalendarTasks(dataset, DEFAULT_MOBILE_CALENDAR_FILTER).filter(
      (t) => t.dateKey === todayKey,
    );
    const split = partitionMobileDayTasks(todayFiltered, "all");
    assert.equal(split.routines.length, ROUTINE_COUNT);
    assert.equal(split.primary.length, 7);
    assert.equal(split.primary.every((t) => classifyMobileTaskCategory(t) !== "routine"), true);

    for (const task of dataset) {
      const recBadge = formatMobileRecurrenceBadge(task);
      const srcLabel = formatMobileSourceLabel(task);
      assert.equal((recBadge ?? "").includes("preset:"), false, `raw preset: leaked in recurrence badge "${recBadge}"`);
      assert.equal(srcLabel.includes("preset:"), false, `raw preset: leaked in source label "${srcLabel}"`);
    }

    const mb = dataset.find((t) => t.sourceRef === "preset:morning_briefing")!;
    assert.equal(formatMobileRecurrenceBadge(mb), "每天 09:30 · 自动执行");
    assert.equal(formatMobileSourceLabel(mb), "助理例行");
  });

  test("MobileCalendarTab.tsx wires layered filtering, daily routine grouping, semantic badges, and zero raw sourceRef/emoji/banned copy", () => {
    const calSrc = readFileSync(new URL("../src/components/MobileCalendarTab.tsx", import.meta.url), "utf8");
    const filterSrc = readFileSync(new URL("../src/lib/mobileCalendarFilter.ts", import.meta.url), "utf8");

    assert.match(calSrc, /MOBILE_CALENDAR_CATEGORY_OPTIONS/);
    assert.match(calSrc, /filterMobileCalendarTasks/);
    assert.match(calSrc, /partitionMobileDayTasks/);
    assert.match(calSrc, /formatMobileRecurrenceBadge/);
    assert.match(calSrc, /formatMobileSourceLabel/);
    assert.match(calSrc, /隐藏已完成/);
    assert.match(calSrc, /P0-P1 聚焦/);
    assert.match(calSrc, /助理每日例行 · 自动执行/);
    assert.equal(calSrc.includes("task.sourceRef"), false, "MobileCalendarTab must never render raw task.sourceRef directly");

    const stripComments = (raw: string) =>
      raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
    for (const [name, src] of [
      ["MobileCalendarTab.tsx", stripComments(calSrc)],
      ["mobileCalendarFilter.ts", stripComments(filterSrc)],
    ] as const) {
      assert.equal(EMOJI_RE.test(src), false, `${name} must contain zero emojis`);
      assert.equal(/\bp\.mint\b/.test(src), false, `${name} must contain zero p.mint green indicators`);
      assert.equal(/连接器|工具箱|配置/.test(src), false, `${name} must not contain retired client copy`);
    }
  });
});
