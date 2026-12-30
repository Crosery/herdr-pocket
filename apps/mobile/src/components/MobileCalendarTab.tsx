/**
 * Interactive Mobile `日历` tab + `+ 新建任务` swipe-down sheet + Rich Task Detail
 * swipe-down sheet, synced bidirectionally with Desktop & Relay via `useAssistantWorkspace`.
 *
 * Design rules:
 * - Zero emojis, zero bright-green dots (`p.mint`), crisp monochrome + warm-ink editorial craft.
 * - All sheets use `PocketSheet` (finger-following swipe-down-to-dismiss).
 * - Destructive delete confirmation uses `PocketDialog` (never native alert/confirm).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import {
  formatProjectedTaskOccurrenceBadge,
  summarizeAssistantScheduleMix,
  type Agent,
  type Device,
  type Reminder,
  type WorkspaceTask,
} from "@herdr-pocket/protocol";
import { cancelReminder } from "../lib/assistant";
import {
  syncAssistantWorkspace,
  updateWorkspaceItem,
  useAssistantWorkspace,
} from "../lib/assistantWorkspace";
import {
  CALENDAR_WEEKDAYS_ZH,
  TASK_PRIORITY_OPTIONS,
  TASK_SOURCE_LABELS,
  TASK_STATUS_OPTIONS,
  addDaysToDateKey,
  applyWorkspaceTaskPatch,
  buildNewWorkspaceTask,
  computeProjectedCalendarDayStats,
  extractWorkspaceTasks,
  formatCalendarMonthTitle,
  formatDateKey,
  formatSelectedDayHeading,
  getMonthGridCells,
  getProjectedTasksForDate,
  getRemindersForDate,
  getUnscheduledTasks,
  getWeekStripCells,
  parseDateKey,
  shiftCalendarMonth,
  taskPriorityLabel,
  taskPriorityShort,
  taskStatusLabel,
  toggleTaskDoneStatus,
  type MobileCalendarViewMode,
} from "../lib/mobileCalendar";
import {
  DEFAULT_MOBILE_CALENDAR_FILTER,
  MOBILE_CALENDAR_CATEGORY_OPTIONS,
  countMobileCalendarCategories,
  countMobileHiddenDoneTasks,
  filterMobileCalendarTasks,
  formatMobileRecurrenceBadge,
  formatMobileSourceLabel,
  formatTaskDisplayTitle,
  isMobileGroupTask,
  partitionMobileDayTasks,
  resolveTaskExecutor,
  type MobileCalendarCategory,
  type MobilePriorityFilter,
} from "../lib/mobileCalendarFilter";
import {
  applyExecutorToEditDraft,
  applyTriggerToggleToEditDraft,
  buildPatchFromTaskEditDraft,
  clearRetainedTaskDraft,
  createSingleFlightLock,
  createTaskEditDraft,
  detectRemoteTaskDrift,
  formatFullTimestamp,
  getRawWorkspaceTaskEntry,
  getRetainedTaskDraft,
  getWorkspaceTaskEntryVersion,
  isRedundantMobileReceiptText,
  isTaskEditDraftDirty,
  saveRetainedTaskDraft,
  stripWorkspaceTaskForPersistence,
  type RetainedTaskDraftRecord,
  type TaskEditDraft,
} from "../lib/mobileCalendarMutation.ts";
import { NewCalendarTaskSheet } from "./MobileNewCalendarTaskSheet";
import { agentTitle, dueTime, relTime } from "../lib/format";
import { usePalette } from "../theme/theme";
import { agentStatusLabel, fonts, radius, space } from "../theme/tokens";
import { openAgent } from "./agents";
import { PocketButton, PocketDialog, PocketInput, PocketSheet } from "./pocket";
import { Toggle } from "./rows";
import { HarnessAvatar } from "./ui";

const CALENDAR_DAY_CELL_CIRCLE_SIZE = 34;
const CALENDAR_INDICATOR_MIN_HEIGHT = 16;
const CALENDAR_INDICATOR_DOT_SIZE = 5;
const CALENDAR_INDICATOR_FONT_SIZE = 10;
const CALENDAR_INDICATOR_LINE_HEIGHT = 14;
const CALENDAR_INDICATOR_MAX_FONT_SCALE = 1.2;
const CALENDAR_CELL_PADDING_VERTICAL = 5;
const CALENDAR_TOP_PILL_MIN_HEIGHT = 32;
const CALENDAR_TOP_PILL_LINE_HEIGHT = 16;
const CALENDAR_DAY_NUM_FONT_SIZE = 13.5;
const CALENDAR_DAY_NUM_LINE_HEIGHT = 18;
const CALENDAR_WEEKDAY_FONT_SIZE = 11;
const CALENDAR_WEEKDAY_LINE_HEIGHT = 15;

export const MobileCalendarTab = memo(function MobileCalendarTab({
  reminders,
  agentByKey,
  devices,
  now,
  padLeft,
  padRight,
  bottomPad,
  refreshing,
  onRefresh,
  onOpenRemindersSheet,
  onError,
  demoMode,
}: {
  reminders: Reminder[];
  agentByKey: Map<string, Agent>;
  devices: Record<string, Device>;
  now: number;
  padLeft: number;
  padRight: number;
  bottomPad: number;
  refreshing: boolean;
  onRefresh: () => void;
  onOpenRemindersSheet: () => void;
  onError: (msg: string) => void;
  demoMode?: boolean;
}) {
  const p = usePalette();
  const entries = useAssistantWorkspace((s) => s.entries);
  const pendingSync = useAssistantWorkspace((s) => s.pending);
  const syncError = useAssistantWorkspace((s) => s.error);
  const storeDemoMode = useAssistantWorkspace((s) => Boolean(s?.demoMode));
  const isDemoMode = demoMode ?? storeDemoMode;

  const todayKey = useMemo(() => formatDateKey(now), [now]);
  const [selectedDateKey, setSelectedDateKey] = useState<string>(() => formatDateKey());
  const [viewMode, setViewMode] = useState<MobileCalendarViewMode>("week");
  const [monthCursor, setMonthCursor] = useState<{ year: number; monthIndex0: number }>(() => {
    const d = new Date();
    return { year: d.getFullYear(), monthIndex0: d.getMonth() };
  });
  const [createOpen, setCreateOpen] = useState(false);
  const [detailTaskId, setDetailTaskId] = useState<string | null>(null);
  const [detailTaskSnapshot, setDetailTaskSnapshot] = useState<WorkspaceTask | null>(null);
  const toggleLocksRef = useRef<Map<string, ReturnType<typeof createSingleFlightLock>>>(new Map());
  const [backlogOpen, setBacklogOpen] = useState(false);
  const [routineGroupOpen, setRoutineGroupOpen] = useState(true);
  const [filterCategory, setFilterCategory] = useState<MobileCalendarCategory>(
    DEFAULT_MOBILE_CALENDAR_FILTER.category,
  );
  const [hideDone, setHideDone] = useState<boolean>(DEFAULT_MOBILE_CALENDAR_FILTER.hideDone);
  const [priorityFilter, setPriorityFilter] = useState<MobilePriorityFilter>(
    DEFAULT_MOBILE_CALENDAR_FILTER.priority,
  );
  const [cancellingReminderId, setCancellingReminderId] = useState<string | null>(null);

  // Sync workspace tasks bidirectionally on mount.
  useEffect(() => {
    void syncAssistantWorkspace();
  }, []);

  const allTasks = useMemo(() => extractWorkspaceTasks(entries), [entries]);
  const categoryCounts = useMemo(
    () => countMobileCalendarCategories(allTasks, { hideDone, priority: priorityFilter, query: "" }),
    [allTasks, hideDone, priorityFilter],
  );
  const hiddenDoneCount = useMemo(
    () => countMobileHiddenDoneTasks(allTasks, { category: filterCategory, priority: priorityFilter, query: "" }),
    [allTasks, filterCategory, priorityFilter],
  );
  const filteredTasks = useMemo(
    () =>
      filterMobileCalendarTasks(allTasks, {
        category: filterCategory,
        hideDone,
        priority: priorityFilter,
        query: "",
      }),
    [allTasks, filterCategory, hideDone, priorityFilter],
  );
  const calendarCells = useMemo(
    () =>
      viewMode === "week"
        ? getWeekStripCells(selectedDateKey, todayKey)
        : getMonthGridCells(monthCursor.year, monthCursor.monthIndex0, todayKey),
    [monthCursor.monthIndex0, monthCursor.year, selectedDateKey, todayKey, viewMode],
  );
  const dayStats = useMemo(
    () =>
      computeProjectedCalendarDayStats(
        filteredTasks,
        calendarCells.map((c) => c.dateKey),
        todayKey,
      ),
    [filteredTasks, calendarCells, todayKey],
  );
  const selectedTasks = useMemo(
    () => getProjectedTasksForDate(filteredTasks, selectedDateKey, todayKey),
    [filteredTasks, selectedDateKey, todayKey],
  );
  const selectedDaySplit = useMemo(
    () => partitionMobileDayTasks(selectedTasks, filterCategory),
    [selectedTasks, filterCategory],
  );
  const selectedRoutineMix = useMemo(
    () =>
      summarizeAssistantScheduleMix(
        filterCategory === "routine" ? selectedDaySplit.primary : selectedDaySplit.routines,
      ),
    [filterCategory, selectedDaySplit],
  );
  const unscheduledTasks = useMemo(() => getUnscheduledTasks(filteredTasks), [filteredTasks]);
  const hasActiveFilter =
    filterCategory !== "all" || priorityFilter !== "all" || (hideDone && hiddenDoneCount > 0);
  const resetFilters = useCallback(() => {
    setFilterCategory("all");
    setPriorityFilter("all");
    setHideDone(false);
  }, []);
  const dayReminders = useMemo(
    () => getRemindersForDate(reminders, selectedDateKey, todayKey),
    [reminders, selectedDateKey, todayKey],
  );
  const detailTask = useMemo(
    () => (detailTaskId ? allTasks.find((t) => t.id === detailTaskId) ?? null : null),
    [allTasks, detailTaskId],
  );
  useEffect(() => {
    if (detailTask) setDetailTaskSnapshot(detailTask);
  }, [detailTask]);
  const effectiveDetailTask = detailTask ?? detailTaskSnapshot;
  const detailRemoteDeleted = Boolean(detailTaskId && !detailTask && detailTaskSnapshot);

  const openTaskDetail = useCallback(
    (task: WorkspaceTask) => {
      const raw = getRawWorkspaceTaskEntry(entries, task.id)?.task ?? stripWorkspaceTaskForPersistence(task);
      setDetailTaskId(raw.id);
      setDetailTaskSnapshot(raw);
    },
    [entries],
  );

  const monthTitle = useMemo(() => {
    if (viewMode === "month") {
      return formatCalendarMonthTitle(monthCursor.year, monthCursor.monthIndex0);
    }
    const d = parseDateKey(selectedDateKey) ?? new Date();
    return formatCalendarMonthTitle(d.getFullYear(), d.getMonth());
  }, [monthCursor.monthIndex0, monthCursor.year, selectedDateKey, viewMode]);

  const selectDate = useCallback((dk: string) => {
    Haptics.selectionAsync().catch(() => undefined);
    setSelectedDateKey(dk);
    const parsed = parseDateKey(dk);
    if (parsed) {
      setMonthCursor({ year: parsed.getFullYear(), monthIndex0: parsed.getMonth() });
    }
  }, []);

  const jumpToday = useCallback(() => {
    selectDate(todayKey);
  }, [selectDate, todayKey]);

  const stepPeriod = useCallback(
    (delta: -1 | 1) => {
      Haptics.selectionAsync().catch(() => undefined);
      if (viewMode === "week") {
        const nextDk = addDaysToDateKey(selectedDateKey, delta * 7);
        selectDate(nextDk);
      } else {
        setMonthCursor((cur) => shiftCalendarMonth(cur.year, cur.monthIndex0, delta));
      }
    },
    [selectDate, selectedDateKey, viewMode],
  );

  const handleRefreshAll = useCallback(() => {
    void syncAssistantWorkspace();
    onRefresh();
  }, [onRefresh]);

  const handleToggleDone = useCallback(
    async (taskId: string, renderedBaseVersion: number | undefined, fallbackTask: WorkspaceTask) => {
      let lock = toggleLocksRef.current.get(taskId);
      if (!lock) {
        lock = createSingleFlightLock();
        toggleLocksRef.current.set(taskId, lock);
      }
      if (!lock.tryAcquire()) return;
      Haptics.selectionAsync().catch(() => undefined);
      try {
        const liveEntries = useAssistantWorkspace.getState?.()?.entries ?? entries;
        const rawEntry = getRawWorkspaceTaskEntry(liveEntries, taskId);
        if (!rawEntry) {
          if (renderedBaseVersion !== undefined) {
            onError("该任务已被其他端删除，无法更新状态");
            return;
          }
          const updated = applyWorkspaceTaskPatch(fallbackTask, { status: toggleTaskDoneStatus(fallbackTask.status) });
          await updateWorkspaceItem(fallbackTask.id, { kind: "task", value: updated });
          return;
        }
        const updated = applyWorkspaceTaskPatch(rawEntry.task, { status: toggleTaskDoneStatus(rawEntry.task.status) });
        await updateWorkspaceItem(
          rawEntry.task.id,
          { kind: "task", value: updated },
          { expectedBase: renderedBaseVersion, requireExisting: true, strict: true },
        );
      } catch (err) {
        onError((err as Error).message || "更新任务状态失败");
      } finally {
        lock.release();
      }
    },
    [entries, onError],
  );

  const handleCancelReminder = useCallback(
    async (id: string) => {
      if (cancellingReminderId) return;
      setCancellingReminderId(id);
      try {
        await cancelReminder(id);
      } catch (e) {
        onError((e as Error).message || "取消提醒失败");
      } finally {
        setCancellingReminderId(null);
      }
    },
    [cancellingReminderId, onError],
  );

  const pendingOnDay = selectedTasks.filter((t) => t.status !== "done").length;
  const doneOnDay = selectedTasks.length - pendingOnDay;
  const selectedHumanCount = filterCategory === "routine" ? 0 : selectedDaySplit.primary.length;
  const selectedAssistantCount =
    filterCategory === "routine" ? selectedDaySplit.primary.length : selectedDaySplit.routines.length;
  const overdueHumanCount = useMemo(
    () =>
      allTasks.filter(
        (t) =>
          t.dateKey !== "backlog" &&
          t.dateKey < todayKey &&
          t.status !== "done" &&
          resolveTaskExecutor(t) === "human",
      ).length,
    [allTasks, todayKey],
  );

  return (
    <>
      <ScrollView
        style={{ flex: 1 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefreshAll} colors={[p.primary]} />}
        contentContainerStyle={{
          paddingLeft: padLeft,
          paddingRight: padRight,
          paddingTop: space.md,
          paddingBottom: Math.max(bottomPad, space.xxl),
          gap: space.md,
        }}
      >
        {/* Top bar: Month title + Week/Month switch + Today jump + New Task */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 21, letterSpacing: -0.3, color: p.ink }}>
              {monthTitle}
            </Text>
            {pendingSync > 0 ? <ActivityIndicator size="small" color={p.muted} /> : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {selectedDateKey !== todayKey ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="回到今天"
                onPress={jumpToday}
                style={({ pressed }) => ({
                  minHeight: CALENDAR_TOP_PILL_MIN_HEIGHT,
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: radius.pill,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.divider,
                })}
              >
                <Text
                  maxFontSizeMultiplier={CALENDAR_INDICATOR_MAX_FONT_SCALE}
                  style={{
                    fontFamily: fonts.bodySemi,
                    fontSize: 12,
                    lineHeight: CALENDAR_TOP_PILL_LINE_HEIGHT,
                    includeFontPadding: false,
                    textAlignVertical: "center",
                    color: p.ink,
                  }}
                >
                  今天
                </Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={viewMode === "week" ? "展开月视图" : "收起为周视图"}
              onPress={() => setViewMode((m) => (m === "week" ? "month" : "week"))}
              style={({ pressed }) => ({
                minHeight: CALENDAR_TOP_PILL_MIN_HEIGHT,
                paddingHorizontal: 10,
                paddingVertical: 4,
                borderRadius: radius.pill,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: pressed ? p.surface3 : p.surface2,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name={viewMode === "week" ? "calendar-month-outline" : "calendar-week"} size={14} color={p.muted} />
              <Text
                maxFontSizeMultiplier={CALENDAR_INDICATOR_MAX_FONT_SCALE}
                style={{
                  fontFamily: fonts.bodySemi,
                  fontSize: 12,
                  lineHeight: CALENDAR_TOP_PILL_LINE_HEIGHT,
                  includeFontPadding: false,
                  textAlignVertical: "center",
                  color: p.muted,
                }}
              >
                {viewMode === "week" ? "月历" : "周历"}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="新建任务"
              onPress={() => setCreateOpen(true)}
              style={({ pressed }) => ({
                minHeight: CALENDAR_TOP_PILL_MIN_HEIGHT,
                paddingHorizontal: 11,
                paddingVertical: 4,
                borderRadius: radius.pill,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: pressed ? p.primaryPressed : p.primary,
              })}
            >
              <MaterialCommunityIcons name="plus" size={15} color={p.onPrimary} />
              <Text
                maxFontSizeMultiplier={CALENDAR_INDICATOR_MAX_FONT_SCALE}
                style={{
                  fontFamily: fonts.bodyBold,
                  fontSize: 12,
                  lineHeight: CALENDAR_TOP_PILL_LINE_HEIGHT,
                  includeFontPadding: false,
                  textAlignVertical: "center",
                  color: p.onPrimary,
                }}
              >
                新建任务
              </Text>
            </Pressable>
          </View>
        </View>

        {syncError ? (
          <View
            style={{
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              borderRadius: radius.md,
              backgroundColor: p.errorContainer,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.errorBorder,
            }}
          >
            <Text style={{ fontSize: 12.5, color: p.error }}>任务同步异常：{syncError}</Text>
          </View>
        ) : null}

        {/* Interactive Week / Month Calendar Card */}
        <View
          style={{
            backgroundColor: p.surface,
            borderRadius: radius.md,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
            paddingHorizontal: space.sm,
            paddingTop: space.sm,
            paddingBottom: space.md,
            gap: 6,
          }}
        >
          {/* Period navigation + weekday labels */}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 4 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={viewMode === "week" ? "上一周" : "上一月"}
              onPress={() => stepPeriod(-1)}
              hitSlop={8}
              style={({ pressed }) => ({
                width: 28,
                height: 28,
                borderRadius: 14,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : "transparent",
              })}
            >
              <MaterialCommunityIcons name="chevron-left" size={18} color={p.muted} />
            </Pressable>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
              {viewMode === "week" ? "点按日期切换排期" : `${monthTitle} · 共 ${filteredTasks.length} 项任务`}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={viewMode === "week" ? "下一周" : "下一月"}
              onPress={() => stepPeriod(1)}
              hitSlop={8}
              style={({ pressed }) => ({
                width: 28,
                height: 28,
                borderRadius: 14,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : "transparent",
              })}
            >
              <MaterialCommunityIcons name="chevron-right" size={18} color={p.muted} />
            </Pressable>
          </View>

          <View style={{ flexDirection: "row" }}>
            {CALENDAR_WEEKDAYS_ZH.map((wd) => (
              <View key={wd} style={{ flex: 1, alignItems: "center", paddingVertical: 2 }}>
                <Text
                  maxFontSizeMultiplier={CALENDAR_INDICATOR_MAX_FONT_SCALE}
                  style={{
                    fontFamily: fonts.bodySemi,
                    fontSize: CALENDAR_WEEKDAY_FONT_SIZE,
                    lineHeight: CALENDAR_WEEKDAY_LINE_HEIGHT,
                    includeFontPadding: false,
                    textAlignVertical: "center",
                    color: p.faint,
                  }}
                >
                  {wd}
                </Text>
              </View>
            ))}
          </View>

          {/* Day grid (7 columns) */}
          <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
            {calendarCells.map((cell) => {
              const selected = cell.dateKey === selectedDateKey;
              const stats = dayStats.get(cell.dateKey);
              const dotColor = stats
                ? stats.urgent > 0
                  ? p.almaDotBlocked
                  : stats.pending > 0
                    ? p.primary
                    : p.faint
                : null;
              return (
                <Pressable
                  key={cell.dateKey}
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  accessibilityLabel={`${cell.dateKey}${stats ? `，${stats.total} 项任务` : ""}`}
                  onPress={() => selectDate(cell.dateKey)}
                  style={{
                    width: "14.2857%",
                    alignItems: "center",
                    paddingVertical: CALENDAR_CELL_PADDING_VERTICAL,
                  }}
                >
                  <View
                    style={{
                      width: CALENDAR_DAY_CELL_CIRCLE_SIZE,
                      height: CALENDAR_DAY_CELL_CIRCLE_SIZE,
                      borderRadius: CALENDAR_DAY_CELL_CIRCLE_SIZE / 2,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: selected ? p.primary : "transparent",
                      borderWidth: !selected && cell.isToday ? 1.5 : 0,
                      borderColor: p.primary,
                    }}
                  >
                    <Text
                      maxFontSizeMultiplier={CALENDAR_INDICATOR_MAX_FONT_SCALE}
                      style={{
                        fontFamily: selected || cell.isToday ? fonts.bodyBold : fonts.bodySemi,
                        fontSize: CALENDAR_DAY_NUM_FONT_SIZE,
                        lineHeight: CALENDAR_DAY_NUM_LINE_HEIGHT,
                        includeFontPadding: false,
                        textAlignVertical: "center",
                        color: selected
                          ? p.onPrimary
                          : !cell.inMonth && viewMode === "month"
                            ? p.faint
                            : p.ink,
                      }}
                    >
                      {cell.day}
                    </Text>
                  </View>
                  <View
                    style={{
                      minHeight: CALENDAR_INDICATOR_MIN_HEIGHT,
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 3,
                      marginTop: 3,
                    }}
                  >
                    {stats && dotColor ? (
                      <>
                        <View
                          style={{
                            width: CALENDAR_INDICATOR_DOT_SIZE,
                            height: CALENDAR_INDICATOR_DOT_SIZE,
                            borderRadius: CALENDAR_INDICATOR_DOT_SIZE / 2,
                            backgroundColor: dotColor,
                          }}
                        />
                        {stats.total > 1 ? (
                          <Text
                            numberOfLines={1}
                            maxFontSizeMultiplier={CALENDAR_INDICATOR_MAX_FONT_SCALE}
                            style={{
                              fontFamily: fonts.mono,
                              fontSize: CALENDAR_INDICATOR_FONT_SIZE,
                              lineHeight: CALENDAR_INDICATOR_LINE_HEIGHT,
                              includeFontPadding: false,
                              textAlignVertical: "center",
                              color: selected ? p.ink : p.muted,
                            }}
                          >
                            {stats.total}
                          </Text>
                        ) : null}
                      </>
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Layered Category Underline Tabs + Flat Noise Control Toggles */}
        <View style={{ gap: 8 }}>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              gap: 16,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: p.divider,
            }}
          >
            {MOBILE_CALENDAR_CATEGORY_OPTIONS.map((opt) => {
              const active = filterCategory === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  accessibilityRole="button"
                  accessibilityState={{ selected: active }}
                  accessibilityLabel={`按${opt.label}筛选`}
                  onPress={() => {
                    Haptics.selectionAsync().catch(() => undefined);
                    setFilterCategory(opt.value);
                  }}
                  style={({ pressed }) => ({
                    minHeight: 34,
                    paddingHorizontal: 2,
                    paddingVertical: 6,
                    marginBottom: -StyleSheet.hairlineWidth,
                    borderRadius: 0,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    backgroundColor: "transparent",
                    borderBottomWidth: 2,
                    borderBottomColor: active ? p.ink : "transparent",
                    opacity: pressed ? 0.72 : 1,
                  })}
                >
                  <Text
                    style={{
                      fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
                      fontSize: 12.5,
                      color: active ? p.ink : p.muted,
                    }}
                  >
                    {opt.label}
                  </Text>
                  <Text
                    style={{
                      fontFamily: fonts.mono,
                      fontSize: 11,
                      color: active ? p.muted : p.faint,
                    }}
                  >
                    {categoryCounts[opt.value]}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: hideDone }}
              accessibilityLabel="切换隐藏已完成任务"
              onPress={() => {
                Haptics.selectionAsync().catch(() => undefined);
                setHideDone((v) => !v);
              }}
              style={({ pressed }) => ({
                minHeight: 28,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: radius.xs,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: hideDone ? p.accentContainer : pressed ? p.surface3 : "transparent",
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: hideDone ? p.accentBorder : p.divider,
              })}
            >
              <MaterialCommunityIcons
                name="eye-off-outline"
                size={13}
                color={hideDone ? p.accentText : p.muted}
              />
              <Text
                style={{
                  fontFamily: hideDone ? fonts.bodyBold : fonts.bodySemi,
                  fontSize: 11.5,
                  color: hideDone ? p.accentText : p.muted,
                }}
              >
                隐藏已完成{hiddenDoneCount > 0 ? ` (${hiddenDoneCount})` : ""}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: priorityFilter === "focus" }}
              accessibilityLabel="仅查看 P0 与 P1 优先任务"
              onPress={() => {
                Haptics.selectionAsync().catch(() => undefined);
                setPriorityFilter((cur) => (cur === "focus" ? "all" : "focus"));
              }}
              style={({ pressed }) => ({
                minHeight: 28,
                paddingHorizontal: 9,
                paddingVertical: 4,
                borderRadius: radius.xs,
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                backgroundColor: priorityFilter === "focus" ? p.accentContainer : pressed ? p.surface3 : "transparent",
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: priorityFilter === "focus" ? p.accentBorder : p.divider,
              })}
            >
              <MaterialCommunityIcons
                name="fire"
                size={13}
                color={priorityFilter === "focus" ? p.accentText : p.muted}
              />
              <Text
                style={{
                  fontFamily: priorityFilter === "focus" ? fonts.bodyBold : fonts.bodySemi,
                  fontSize: 11.5,
                  color: priorityFilter === "focus" ? p.accentText : p.muted,
                }}
              >
                P0-P1 聚焦
              </Text>
            </Pressable>
          </View>
        </View>

        {/* Today Focus Summary Strip */}
        <View
          testID="mobile-calendar-focus-strip"
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
            borderRadius: radius.md,
            backgroundColor: p.surface,
            borderWidth: StyleSheet.hairlineWidth,
            borderColor: p.divider,
          }}
        >
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
              {selectedDateKey === todayKey ? `今天我要做 ${selectedHumanCount} 项` : `当日我来做 ${selectedHumanCount} 项`}
            </Text>
            <Text style={{ fontSize: 12, color: p.faint }}>·</Text>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.accentText }}>
              助理定时 {selectedAssistantCount} 项
            </Text>
          </View>
          {selectedDateKey === todayKey && overdueHumanCount > 0 ? (
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: radius.pill,
                backgroundColor: p.warnContainer,
              }}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.almaBlockedText }}>
                过期未完 {overdueHumanCount} 项
              </Text>
            </View>
          ) : null}
        </View>

        {/* Selected Day Task List Header */}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            rowGap: 4,
            columnGap: 8,
            paddingHorizontal: 2,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink }}>
              {formatSelectedDayHeading(selectedDateKey, todayKey)}
            </Text>
            {selectedTasks.length > 0 ? (
              <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>
                {pendingOnDay > 0 ? `${pendingOnDay} 待完成` : `${doneOnDay} 全部完成`}
              </Text>
            ) : null}
          </View>
          {reminders.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              onPress={onOpenRemindersSheet}
              hitSlop={6}
              style={{ flexDirection: "row", alignItems: "center", gap: 4 }}
            >
              <MaterialCommunityIcons name="bell-outline" size={14} color={p.muted} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>全部提醒 ({reminders.length})</Text>
            </Pressable>
          ) : null}
        </View>

        {/* Tasks on Selected Day */}
        {selectedTasks.length > 0 ? (
          <View style={{ gap: space.sm }}>
            {selectedDaySplit.primary.length > 0 ? (
              <View style={{ gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: filterCategory === "routine" ? p.accentText : p.ink }}>
                    {filterCategory === "routine"
                      ? `${selectedDateKey === todayKey ? "助理今日定时" : "助理定时"} · ${selectedRoutineMix.headerLabel}`
                      : selectedDateKey === todayKey
                        ? "今天我要做"
                        : "我来做"}
                  </Text>
                  <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint }}>
                    {selectedDaySplit.primary.length}
                  </Text>
                </View>
                <View
                  style={{
                    backgroundColor: p.surface,
                    borderRadius: radius.md,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                    overflow: "hidden",
                  }}
                >
                  {selectedDaySplit.primary.map((task, idx) => {
                    const done = task.status === "done";
                    const isAssistant = resolveTaskExecutor(task) === "assistant";
                    const isGroup = isMobileGroupTask(task);
                    const displayTitle = formatTaskDisplayTitle(task);
                    const recurrenceBadge = isAssistant ? formatMobileRecurrenceBadge(task) : null;
                    const occurrenceBadge = isAssistant
                      ? formatProjectedTaskOccurrenceBadge(task, selectedDateKey, todayKey, task.occurrenceState)
                      : null;
                    const isProjectedCopy = task.occurrenceState !== "scheduled";
                    const isCompletedToday = task.occurrenceState === "completed_today";
                    const sourceLabel = formatMobileSourceLabel(task, TASK_SOURCE_LABELS);
                    const renderedVersion = getWorkspaceTaskEntryVersion(entries, task.id);
                    return (
                      <Pressable
                        key={task.id}
                        accessibilityRole="button"
                        accessibilityLabel={`查看任务详情：${displayTitle}`}
                        onPress={() => openTaskDetail(task)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "flex-start",
                          gap: 11,
                          paddingHorizontal: 13,
                          paddingVertical: 12,
                          borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                          borderTopColor: p.divider,
                          backgroundColor: pressed
                            ? p.surface2
                            : isAssistant
                              ? p.lavenderContainer
                              : "transparent",
                        })}
                      >
                        {isProjectedCopy ? (
                          <Pressable
                            testID={`mobile-projected-indicator-${task.id}`}
                            accessibilityRole="button"
                            accessibilityLabel={
                              isCompletedToday ? `今日已执行，查看「${displayTitle}」详情` : `循环投影排期，查看「${displayTitle}」详情`
                            }
                            onPress={(e) => {
                              e.stopPropagation();
                              openTaskDetail(task);
                            }}
                            hitSlop={10}
                            style={{
                              width: 22,
                              height: 22,
                              marginTop: 1,
                              borderRadius: 11,
                              alignItems: "center",
                              justifyContent: "center",
                              backgroundColor: isCompletedToday ? p.accentContainer : p.lavenderContainer,
                              borderWidth: 1.25,
                              borderColor: isCompletedToday ? p.accentBorder : p.lavender,
                            }}
                          >
                            <MaterialCommunityIcons
                              name={isCompletedToday ? "check" : "repeat"}
                              size={13}
                              color={isCompletedToday ? p.accentText : p.dusk}
                            />
                          </Pressable>
                        ) : (
                          <Pressable
                            accessibilityRole="checkbox"
                            accessibilityState={{ checked: done }}
                            accessibilityLabel={done ? `标记「${displayTitle}」为待办` : `完成「${displayTitle}」`}
                            onPress={(e) => {
                              e.stopPropagation();
                              void handleToggleDone(task.id, renderedVersion, task);
                            }}
                            hitSlop={10}
                            style={{
                              width: 22,
                              height: 22,
                              marginTop: 1,
                              borderRadius: isAssistant ? 11 : 6,
                              alignItems: "center",
                              justifyContent: "center",
                              backgroundColor: done
                                ? isAssistant
                                  ? p.accentContainer
                                  : p.primary
                                : isAssistant
                                  ? p.lavenderContainer
                                  : "transparent",
                              borderWidth: done && !isAssistant ? 0 : 1.5,
                              borderColor: done
                                ? p.accentBorder
                                : task.priority === "p0" && !isAssistant
                                  ? p.almaDotBlocked
                                  : isAssistant
                                    ? p.lavender
                                    : p.faint,
                            }}
                          >
                            {done ? (
                              <MaterialCommunityIcons
                                name="check"
                                size={13.5}
                                color={isAssistant ? p.accentText : p.onPrimary}
                              />
                            ) : isAssistant ? (
                              <MaterialCommunityIcons
                                name={recurrenceBadge ? "repeat" : "clock-outline"}
                                size={12.5}
                                color={p.dusk}
                              />
                            ) : null}
                          </Pressable>
                        )}

                        <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                          <Text
                            numberOfLines={2}
                            style={{
                              fontFamily: fonts.bodyBold,
                              fontSize: 14.5,
                              lineHeight: 20,
                              color: done ? p.muted : p.ink,
                              textDecorationLine: done ? "line-through" : "none",
                            }}
                          >
                            {displayTitle}
                          </Text>
                          {task.goal ? (
                            <Text numberOfLines={1} style={{ fontSize: 12.5, color: p.muted }}>
                              {task.goal}
                            </Text>
                          ) : null}
                          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                            {isAssistant ? (
                              <>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                                  <MaterialCommunityIcons name="robot-outline" size={11.5} color={p.dusk} />
                                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.dusk }}>
                                    助理定时
                                  </Text>
                                </View>
                                {recurrenceBadge ? (
                                  <>
                                    <Text style={{ fontSize: 11, color: p.faint }}>·</Text>
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                                      <MaterialCommunityIcons name="repeat" size={11.5} color={p.muted} />
                                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.muted }}>
                                        {recurrenceBadge}
                                      </Text>
                                    </View>
                                    {occurrenceBadge ? (
                                      <>
                                        <Text style={{ fontSize: 11, color: p.faint }}>·</Text>
                                        <View
                                          testID={`mobile-task-occurrence-${task.id}`}
                                          style={{ flexDirection: "row", alignItems: "center", gap: 3 }}
                                        >
                                          <Text
                                            style={{
                                              fontFamily: fonts.bodySemi,
                                              fontSize: 11,
                                              color:
                                                occurrenceBadge.state === "completed_today"
                                                  ? p.accentText
                                                  : p.dusk,
                                            }}
                                          >
                                            {occurrenceBadge.label}
                                          </Text>
                                        </View>
                                      </>
                                    ) : null}
                                  </>
                                ) : (
                                  <>
                                    <Text style={{ fontSize: 11, color: p.faint }}>·</Text>
                                    <View
                                      testID={`mobile-task-occurrence-${task.id}`}
                                      style={{ flexDirection: "row", alignItems: "center", gap: 3 }}
                                    >
                                      <MaterialCommunityIcons name="clock-outline" size={11.5} color={p.accentText} />
                                      <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.accentText }}>
                                        {occurrenceBadge?.label ?? `仅此一次 · ${task.scheduledTime || "定时"} 自动执行`}
                                      </Text>
                                    </View>
                                  </>
                                )}
                              </>
                            ) : task.scheduledTime ? (
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                                <MaterialCommunityIcons name="clock-outline" size={11.5} color={p.muted} />
                                <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>{task.scheduledTime}</Text>
                              </View>
                            ) : null}
                            {isAssistant || task.scheduledTime ? (
                              <Text style={{ fontSize: 11, color: p.faint }}>·</Text>
                            ) : null}
                            <Text
                              style={{
                                fontFamily: fonts.monoBold,
                                fontSize: 11,
                                color: task.priority === "p0" && !done ? p.almaBlockedText : p.faint,
                              }}
                            >
                              {taskPriorityShort(task.priority)}
                            </Text>
                            {task.status !== "todo" && task.status !== "done" ? (
                              <>
                                <Text style={{ fontSize: 11, color: p.faint }}>·</Text>
                                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: p.almaWorkingText }}>
                                  {taskStatusLabel(task.status)}
                                </Text>
                              </>
                            ) : null}
                            {!isAssistant && (isGroup || task.source === "upstream") ? (
                              <>
                                <Text style={{ fontSize: 11, color: p.faint }}>·</Text>
                                <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                                  {sourceLabel}
                                </Text>
                              </>
                            ) : null}
                            {task.trace?.executionResult || (task.trace?.messages?.length ?? 0) > 0 ? (
                              <>
                                <Text style={{ fontSize: 11, color: p.faint }}>·</Text>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                                  <MaterialCommunityIcons name="timeline-text-outline" size={12} color={p.muted} />
                                  <Text style={{ fontSize: 11, color: p.muted }}>有执行记录</Text>
                                </View>
                              </>
                            ) : null}
                          </View>
                        </View>

                        <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} style={{ marginTop: 2 }} />
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {/* Dedicated Collapsible Group for Assistant Scheduled Tasks */}
            {selectedDaySplit.routines.length > 0 ? (
              <View
                testID="mobile-calendar-assistant-group"
                style={{
                  backgroundColor: p.lavenderContainer,
                  borderRadius: radius.md,
                  borderWidth: StyleSheet.hairlineWidth,
                  borderColor: p.accentBorder,
                  overflow: "hidden",
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: routineGroupOpen }}
                  onPress={() => setRoutineGroupOpen((v) => !v)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingHorizontal: 13,
                    paddingVertical: 10,
                    backgroundColor: pressed ? p.surface3 : "transparent",
                  })}
                >
                  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                    <MaterialCommunityIcons name="robot-outline" size={15} color={p.accentText} />
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.accentText }}>
                      {selectedDateKey === todayKey ? "助理今日定时" : "助理定时"} · 自动执行 ({selectedDaySplit.routines.length})
                    </Text>
                    <View
                      testID="mobile-calendar-assistant-mix"
                      style={{
                        paddingHorizontal: 7,
                        paddingVertical: 1.5,
                        borderRadius: radius.pill,
                        backgroundColor: p.surface,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: p.accentBorder,
                      }}
                    >
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.accentText }}>
                        {selectedRoutineMix.headerLabel}
                      </Text>
                    </View>
                  </View>
                  <MaterialCommunityIcons
                    name={routineGroupOpen ? "chevron-up" : "chevron-down"}
                    size={18}
                    color={p.accentText}
                  />
                </Pressable>
                {routineGroupOpen
                  ? selectedDaySplit.routines.map((task) => {
                      const recBadge = formatMobileRecurrenceBadge(task);
                      const occurrenceBadge = formatProjectedTaskOccurrenceBadge(
                        task,
                        selectedDateKey,
                        todayKey,
                        task.occurrenceState,
                      );
                      const isRoutineCompleted =
                        task.status === "done" || occurrenceBadge?.state === "completed_today";
                      const displayTitle = formatTaskDisplayTitle(task);
                      return (
                        <Pressable
                          key={task.id}
                          accessibilityRole="button"
                          accessibilityLabel={`查看助理定时任务：${displayTitle}`}
                          onPress={() => openTaskDetail(task)}
                          style={({ pressed }) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 10,
                            paddingHorizontal: 13,
                            paddingVertical: 10,
                            borderTopWidth: StyleSheet.hairlineWidth,
                            borderTopColor: p.divider,
                            backgroundColor: pressed ? p.surface3 : p.surface,
                          })}
                        >
                          <View
                            style={{
                              width: 22,
                              height: 22,
                              borderRadius: 11,
                              alignItems: "center",
                              justifyContent: "center",
                              backgroundColor: isRoutineCompleted ? p.accentContainer : p.lavenderContainer,
                              borderWidth: 1.25,
                              borderColor: isRoutineCompleted ? p.accentBorder : p.lavender,
                            }}
                          >
                            <MaterialCommunityIcons
                              name={isRoutineCompleted ? "check" : recBadge ? "repeat" : "clock-outline"}
                              size={12.5}
                              color={isRoutineCompleted ? p.accentText : p.dusk}
                            />
                          </View>
                          <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                            <Text numberOfLines={1} style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>
                              {displayTitle}
                            </Text>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                                <MaterialCommunityIcons name="robot-outline" size={11} color={p.dusk} />
                                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.dusk }}>
                                  助理定时
                                </Text>
                              </View>
                              {recBadge ? (
                                <>
                                  <Text style={{ fontSize: 10.5, color: p.faint }}>·</Text>
                                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.muted }}>
                                    {recBadge}
                                  </Text>
                                </>
                              ) : null}
                              {occurrenceBadge ? (
                                <>
                                  <Text style={{ fontSize: 10.5, color: p.faint }}>·</Text>
                                  <View testID={`mobile-task-occurrence-${task.id}`}>
                                    <Text
                                      style={{
                                        fontFamily: fonts.bodySemi,
                                        fontSize: 11,
                                        color:
                                          occurrenceBadge.state === "completed_today"
                                            ? p.accentText
                                            : p.dusk,
                                      }}
                                    >
                                      {occurrenceBadge.label}
                                    </Text>
                                  </View>
                                </>
                              ) : !recBadge ? (
                                <>
                                  <Text style={{ fontSize: 10.5, color: p.faint }}>·</Text>
                                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.accentText }}>
                                    {`仅此一次 · ${task.scheduledTime || "定时"} 自动执行`}
                                  </Text>
                                </>
                              ) : null}
                            </View>
                          </View>
                          <MaterialCommunityIcons name="chevron-right" size={16} color={p.faint} />
                        </Pressable>
                      );
                    })
                  : null}
              </View>
            ) : null}
          </View>
        ) : (
          <View
            style={{
              paddingVertical: space.lg,
              paddingHorizontal: space.lg,
              borderRadius: radius.md,
              backgroundColor: p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              alignItems: "center",
              gap: space.sm,
            }}
          >
            <MaterialCommunityIcons name="calendar-blank-outline" size={26} color={p.faint} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.ink }}>
              {hasActiveFilter ? "当前筛选条件下暂无任务" : "这一天还没有安排任务"}
            </Text>
            <Text style={{ fontSize: 12.5, color: p.muted, textAlign: "center" }}>
              {hasActiveFilter
                ? "可一键重置筛选或显示已完成任务，查看当日其余排期。"
                : isDemoMode
                  ? "本地演示日程，仅在本机体验；连接真实服务器后才会与电脑端跨设备同步。"
                  : "点下方按钮创建排期，任务会自动与电脑端日历双向同步。"}
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {hasActiveFilter ? (
                <PocketButton size="sm" variant="ghost" onPress={resetFilters}>
                  重置筛选
                </PocketButton>
              ) : null}
              <PocketButton size="sm" variant="primary" icon="plus" onPress={() => setCreateOpen(true)}>
                新建任务
              </PocketButton>
            </View>
          </View>
        )}

        {/* Scheduled Reminders on Selected Day */}
        {dayReminders.length > 0 ? (
          <View style={{ gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 2 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>当日提醒与值守</Text>
              <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>{dayReminders.length}</Text>
            </View>
            <View
              style={{
                backgroundColor: p.surface,
                borderRadius: radius.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                overflow: "hidden",
              }}
            >
              {dayReminders.map((r, idx) => {
                const when = r.dueAt ? dueTime(r.dueAt, now) : null;
                const watch = r.agent ? (r.until === "blocked" ? "等它需要你" : "等它停下来") : null;
                const linkedAgent = r.agent ? agentByKey.get(r.agent) : undefined;
                const busyCancel = cancellingReminderId === r.id;
                return (
                  <View
                    key={r.id}
                    style={{
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 10,
                      paddingHorizontal: 13,
                      paddingVertical: 11,
                      borderTopWidth: idx === 0 ? 0 : StyleSheet.hairlineWidth,
                      borderTopColor: p.divider,
                    }}
                  >
                    <View
                      style={{
                        width: 30,
                        height: 30,
                        borderRadius: 15,
                        backgroundColor: p.surface2,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: p.divider,
                        alignItems: "center",
                        justifyContent: "center",
                        marginTop: 1,
                      }}
                    >
                      <MaterialCommunityIcons
                        name={when ? "clock-outline" : "eye-outline"}
                        size={15}
                        color={when ? p.ink : p.almaDotWorking}
                      />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <Text numberOfLines={3} style={{ fontFamily: fonts.bodySemi, fontSize: 14, lineHeight: 19, color: p.ink }}>
                        {r.text}
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                        {when ? (
                          <Text style={{ fontSize: 12, color: p.muted }}>
                            <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>{when.rel}</Text>
                            {" · "}
                            {when.abs}
                          </Text>
                        ) : null}
                        {watch ? (
                          <Text style={{ fontSize: 12, fontFamily: fonts.bodySemi, color: p.almaWorkingText }}>{watch}</Text>
                        ) : null}
                      </View>
                      {linkedAgent ? (
                        <Pressable
                          accessibilityRole="button"
                          onPress={() => openAgent(linkedAgent.key)}
                          style={({ pressed }) => ({
                            alignSelf: "flex-start",
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 5,
                            paddingHorizontal: 8,
                            paddingVertical: 3,
                            borderRadius: radius.pill,
                            backgroundColor: pressed ? p.surface3 : p.surface2,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: p.divider,
                          })}
                        >
                          <HarnessAvatar harness={linkedAgent.harness} isShell={linkedAgent.isShell} size={16} />
                          <Text numberOfLines={1} style={{ maxWidth: 160, fontSize: 11.5, fontFamily: fonts.bodySemi, color: p.ink }}>
                            {agentTitle(linkedAgent)}
                          </Text>
                          <Text style={{ fontSize: 11, color: p.faint }}>
                            {devices[linkedAgent.deviceId]?.name ?? agentStatusLabel(linkedAgent)}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`取消提醒：${r.text.slice(0, 20)}`}
                      disabled={busyCancel}
                      onPress={() => void handleCancelReminder(r.id)}
                      hitSlop={6}
                      style={({ pressed }) => ({
                        width: 32,
                        height: 32,
                        borderRadius: 16,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? p.surface3 : "transparent",
                      })}
                    >
                      {busyCancel ? (
                        <ActivityIndicator size="small" color={p.muted} />
                      ) : (
                        <MaterialCommunityIcons name="close" size={16} color={p.faint} />
                      )}
                    </Pressable>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Collapsible Unscheduled Backlog */}
        {unscheduledTasks.length > 0 ? (
          <View
            style={{
              backgroundColor: p.surface2,
              borderRadius: radius.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              overflow: "hidden",
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ expanded: backlogOpen }}
              onPress={() => setBacklogOpen((v) => !v)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 14,
                paddingVertical: 11,
                backgroundColor: pressed ? p.surface3 : "transparent",
              })}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>
                待排期任务 ({unscheduledTasks.length})
              </Text>
              <MaterialCommunityIcons name={backlogOpen ? "chevron-up" : "chevron-down"} size={18} color={p.faint} />
            </Pressable>
            {backlogOpen
              ? unscheduledTasks.map((task) => (
                  <Pressable
                    key={task.id}
                    accessibilityRole="button"
                    onPress={() => openTaskDetail(task)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      borderTopWidth: StyleSheet.hairlineWidth,
                      borderTopColor: p.divider,
                      backgroundColor: pressed ? p.surface3 : p.surface,
                    })}
                  >
                    <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>
                      {task.title}
                    </Text>
                    <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
                      {taskPriorityShort(task.priority)}
                    </Text>
                    <MaterialCommunityIcons name="chevron-right" size={15} color={p.faint} />
                  </Pressable>
                ))
              : null}
          </View>
        ) : null}
      </ScrollView>

      {/* New Task Swipe-Down Sheet */}
      {createOpen ? (
        <NewCalendarTaskSheet
          visible
          defaultDateKey={selectedDateKey}
          todayKey={todayKey}
          demoMode={isDemoMode}
          palette={p}
          saveTask={(task) => updateWorkspaceItem(task.id, { kind: "task", value: task }, { expectedBase: 0, strict: true })}
          ui={{ PocketButton, PocketInput, PocketSheet, Toggle }}
          onDismiss={() => setCreateOpen(false)}
          onCreated={(created) => {
            setCreateOpen(false);
            if (created.dateKey) selectDate(created.dateKey);
          }}
          onError={onError}
        />
      ) : null}

      {/* Rich Task Detail Swipe-Down Sheet */}
      {effectiveDetailTask ? (
        <TaskDetailSheet
          key={effectiveDetailTask.id}
          visible
          task={effectiveDetailTask}
          remoteDeleted={detailRemoteDeleted}
          demoMode={isDemoMode}
          todayKey={todayKey}
          onDismiss={() => {
            setDetailTaskId(null);
            setDetailTaskSnapshot(null);
          }}
          onDeleted={() => {
            setDetailTaskId(null);
            setDetailTaskSnapshot(null);
          }}
          onError={onError}
        />
      ) : null}
    </>
  );
});

export function MobileTaskCompletionReceiptCard({
  task,
}: {
  task: Pick<WorkspaceTask, "status" | "trace">;
}) {
  const p = usePalette();
  const receipt = task.status === "done" ? task.trace?.completionReceipt : undefined;
  if (!receipt) return null;
  const originLabel =
    [receipt.deviceName, receipt.sessionTitle].filter(Boolean).join(" / ") || "在线会话";
  return (
    <View
      testID="mobile-task-completion-receipt"
      style={{
        padding: space.sm,
        borderRadius: radius.sm,
        backgroundColor: p.surface2,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: p.divider,
        gap: 3,
      }}
    >
      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
        自动核销回执 · {originLabel} · {formatFullTimestamp(receipt.completedAt)}
      </Text>
      <Text selectable style={{ fontSize: 13, lineHeight: 19, color: p.ink }}>
        {receipt.summary}
      </Text>
    </View>
  );
}

/**
 * Rich, spacious Task Detail swipe-down `PocketSheet`:
 * - Full readable title, goal, notes, status & priority pills, schedule & auto-wake switch.
 * - AI execution trace timeline when present.
 * - Instant edit mode + safe `PocketDialog` delete confirmation.
 */
export function TaskDetailSheet({
  visible,
  task,
  remoteDeleted = false,
  demoMode,
  todayKey,
  onDismiss,
  onDeleted,
  onError,
}: {
  visible: boolean;
  task: WorkspaceTask;
  remoteDeleted?: boolean;
  demoMode?: boolean;
  todayKey: string;
  onDismiss: () => void;
  onDeleted: () => void;
  onError: (msg: string) => void;
}) {
  const p = usePalette();
  const liveEntry = useAssistantWorkspace((s) => s?.entries?.[`task:${task.id}`]);
  const storeDemoMode = useAssistantWorkspace((s) => Boolean(s?.demoMode));
  const isDemoMode = demoMode ?? storeDemoMode;
  const currentEntryVersion = typeof liveEntry?.version === "number" ? liveEntry.version : undefined;
  const liveRemoteTask = liveEntry && liveEntry.kind === "task" ? liveEntry.value : undefined;
  const isRemoteDeleted = Boolean(remoteDeleted || (liveEntry && liveEntry.value === null));
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState<TaskEditDraft>(() => createTaskEditDraft(task));
  const [retainedDraft, setRetainedDraft] = useState<RetainedTaskDraftRecord | null>(() => getRetainedTaskDraft(task.id));
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [editBaseVersion, setEditBaseVersion] = useState<number | undefined>(undefined);
  const editBaseVersionRef = useRef<number | undefined>(undefined);
  const deleteBaseVersionRef = useRef<number | undefined>(undefined);
  const submitLockRef = useRef(createSingleFlightLock());
  const draftEpochRef = useRef(0);
  const editDrift = editing
    ? isRemoteDeleted
      ? "deleted"
      : detectRemoteTaskDrift(liveEntry ? { [`task:${task.id}`]: liveEntry } : undefined, task.id, editBaseVersion)
    : "none";

  const patchEditDraft = useCallback((updater: (prev: TaskEditDraft) => TaskEditDraft) => {
    draftEpochRef.current += 1;
    setEditDraft(updater);
  }, []);

  const resetEditDraft = useCallback((source: WorkspaceTask = task) => {
    draftEpochRef.current += 1;
    setEditDraft(createTaskEditDraft(source));
  }, [task]);

  const exitEditingClean = useCallback(() => {
    editBaseVersionRef.current = undefined;
    setEditBaseVersion(undefined);
    setFormErr(null);
    clearRetainedTaskDraft(task.id);
    setRetainedDraft(null);
    setEditing(false);
  }, [task.id]);

  const handleDismissSheet = useCallback(() => {
    if (editing && (isTaskEditDraftDirty(task, editDraft) || editDrift !== "none" || isRemoteDeleted || Boolean(formErr))) {
      const saved: RetainedTaskDraftRecord = {
        taskId: task.id,
        baseVersion: editBaseVersionRef.current,
        draft: editDraft,
        reason: isRemoteDeleted || editDrift === "deleted" ? "deleted" : editDrift === "updated" ? "conflict" : "unsaved",
        savedAt: Date.now(),
      };
      saveRetainedTaskDraft(saved);
      setRetainedDraft(saved);
    }
    setEditing(false);
    onDismiss();
  }, [editDraft, editDrift, editing, formErr, isRemoteDeleted, onDismiss, task]);

  const applyQuickPatch = useCallback(
    async (patch: Parameters<typeof applyWorkspaceTaskPatch>[1]) => {
      if (!submitLockRef.current.tryAcquire()) return;
      setFormErr(null);
      setSaving(true);
      try {
        const next = applyWorkspaceTaskPatch(task, patch);
        await updateWorkspaceItem(
          task.id,
          { kind: "task", value: next },
          { expectedBase: currentEntryVersion, requireExisting: true, strict: true },
        );
      } catch (e) {
        const msg = (e as Error).message || "保存失败";
        setFormErr(msg);
        onError(msg);
      } finally {
        setSaving(false);
        submitLockRef.current.release();
      }
    },
    [currentEntryVersion, onError, task],
  );

  const handleSaveEdit = useCallback(async () => {
    if (!submitLockRef.current.tryAcquire()) return;
    setFormErr(null);
    let next: WorkspaceTask;
    try {
      next = applyWorkspaceTaskPatch(task, buildPatchFromTaskEditDraft(editDraft));
    } catch (e) {
      setFormErr((e as Error).message);
      submitLockRef.current.release();
      return;
    }
    const submittedEpoch = draftEpochRef.current;
    setSaving(true);
    try {
      await updateWorkspaceItem(
        task.id,
        { kind: "task", value: next },
        { expectedBase: editBaseVersionRef.current, requireExisting: true, strict: true },
      );
      clearRetainedTaskDraft(task.id);
      setRetainedDraft(null);
      if (draftEpochRef.current === submittedEpoch) {
        editBaseVersionRef.current = undefined;
        setEditBaseVersion(undefined);
        setEditing(false);
      } else {
        const latestV = getWorkspaceTaskEntryVersion(useAssistantWorkspace.getState?.()?.entries, task.id);
        editBaseVersionRef.current = latestV;
        setEditBaseVersion(latestV);
      }
    } catch (e) {
      const msg = (e as Error).message || "更新任务失败";
      setFormErr(msg);
      onError(msg);
    } finally {
      setSaving(false);
      submitLockRef.current.release();
    }
  }, [editDraft, onError, task]);

  const handleSaveAsNewTask = useCallback(async () => {
    if (!submitLockRef.current.tryAcquire()) return;
    setFormErr(null);
    let fresh: WorkspaceTask;
    try {
      fresh = buildNewWorkspaceTask({
        title: editDraft.title,
        goal: editDraft.goal,
        notes: editDraft.notes,
        dateKey: editDraft.dateKey,
        scheduledTime: editDraft.scheduledTime,
        status: editDraft.status,
        priority: editDraft.priority,
        executor: editDraft.executor,
        triggerAssistant: editDraft.executor === "assistant" && editDraft.triggerAssistant,
      });
    } catch (e) {
      setFormErr((e as Error).message);
      submitLockRef.current.release();
      return;
    }
    setSaving(true);
    try {
      await updateWorkspaceItem(fresh.id, { kind: "task", value: fresh }, { expectedBase: 0, strict: true });
      exitEditingClean();
      onDismiss();
    } catch (e) {
      const msg = (e as Error).message || "另存为新任务失败";
      setFormErr(msg);
      onError(msg);
    } finally {
      setSaving(false);
      submitLockRef.current.release();
    }
  }, [editDraft, exitEditingClean, onDismiss, onError]);

  const handleDelete = useCallback(async () => {
    if (!submitLockRef.current.tryAcquire()) return;
    setConfirmDelete(false);
    setFormErr(null);
    setSaving(true);
    try {
      await updateWorkspaceItem(
        task.id,
        { kind: "task", value: null },
        { expectedBase: deleteBaseVersionRef.current, requireExisting: true, strict: true },
      );
      deleteBaseVersionRef.current = undefined;
      clearRetainedTaskDraft(task.id);
      onDeleted();
    } catch (e) {
      const msg = (e as Error).message || "删除任务失败";
      setFormErr(msg);
      onError(msg);
    } finally {
      setSaving(false);
      submitLockRef.current.release();
    }
  }, [onDeleted, onError, task.id]);

  const trace = task.trace;
  const visibleCompletionReceipt = task.status === "done" ? trace?.completionReceipt : undefined;
  const visibleExecutionResult =
    trace?.executionResult && !isRedundantMobileReceiptText(trace.executionResult, visibleCompletionReceipt)
      ? trace.executionResult
      : undefined;
  const visibleTraceMessages = (trace?.messages ?? []).filter(
    (msg) => !isRedundantMobileReceiptText(msg.text, visibleCompletionReceipt),
  );
  const hasTrace = Boolean(
    visibleExecutionResult ||
      trace?.sessionSnapshot ||
      visibleCompletionReceipt ||
      visibleTraceMessages.length > 0,
  );
  const detailExecutor = resolveTaskExecutor(task);
  const activeStatus = editing ? editDraft.status : task.status;
  const activePriority = editing ? editDraft.priority : task.priority;
  const activeExecutor = editing ? editDraft.executor : detailExecutor;
  const activeDateKey = editing ? editDraft.dateKey : task.dateKey;
  const activeScheduledTime = editing ? editDraft.scheduledTime : task.scheduledTime;
  const activeTriggerAssistant = editing ? editDraft.triggerAssistant : Boolean(task.triggerAssistant);
  const remoteComparisonTask = liveRemoteTask ?? task;
  const detailDisplayTitle = formatTaskDisplayTitle(task);
  const detailRecurrenceBadge = detailExecutor === "assistant" ? formatMobileRecurrenceBadge(task) : null;
  const detailSourceLabel = formatMobileSourceLabel(task, TASK_SOURCE_LABELS);

  return (
    <>
      <PocketSheet
        visible={visible && !confirmDelete}
        onDismiss={handleDismissSheet}
        title="任务详情"
        sub={`${detailSourceLabel}${detailRecurrenceBadge ? ` · ${detailRecurrenceBadge}` : ""} · ${taskStatusLabel(activeStatus)}`}
        maxHeight="92%"
        headerRight={
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={editing ? "取消编辑" : "编辑任务"}
            disabled={saving}
            onPress={() => {
              setFormErr(null);
              if (!editing) {
                const lockedV = currentEntryVersion ?? getWorkspaceTaskEntryVersion(useAssistantWorkspace.getState?.()?.entries, task.id);
                editBaseVersionRef.current = lockedV;
                setEditBaseVersion(lockedV);
                resetEditDraft(task);
                setEditing(true);
              } else {
                exitEditingClean();
              }
            }}
            style={({ pressed }) => ({
              paddingHorizontal: 11,
              paddingVertical: 6,
              borderRadius: radius.pill,
              backgroundColor: pressed ? p.surface3 : editing ? p.surface2 : p.accentContainer,
            })}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: editing ? p.muted : p.accentText }}>
              {editing ? "取消编辑" : "编辑"}
            </Text>
          </Pressable>
        }
        footer={
          editing ? (
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton grow variant="ghost" disabled={saving} onPress={exitEditingClean}>
                放弃
              </PocketButton>
              <PocketButton grow variant="primary" icon="check" loading={saving} disabled={!editDraft.title.trim()} onPress={() => void handleSaveEdit()}>
                保存修改
              </PocketButton>
            </View>
          ) : (
            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton
                grow
                variant="danger"
                icon="trash-can-outline"
                disabled={saving || isRemoteDeleted}
                onPress={() => {
                  deleteBaseVersionRef.current = currentEntryVersion ?? getWorkspaceTaskEntryVersion(useAssistantWorkspace.getState?.()?.entries, task.id);
                  setConfirmDelete(true);
                }}
              >
                删除任务
              </PocketButton>
              <PocketButton
                grow
                variant="primary"
                icon={task.status === "done" ? "undo" : "check"}
                loading={saving}
                disabled={isRemoteDeleted}
                onPress={() => void applyQuickPatch({ status: toggleTaskDoneStatus(task.status) })}
              >
                {task.status === "done" ? "重新打开" : "标记完成"}
              </PocketButton>
            </View>
          )
        }
      >
        <View style={{ gap: space.md }}>
          {!editing && retainedDraft ? (
            <View style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: p.warnContainer, borderWidth: StyleSheet.hairlineWidth, borderColor: p.divider, gap: 6 }}>
              <Text style={{ fontSize: 12.5, color: p.ink }}>
                检测到上次未保存草稿（「{retainedDraft.draft.title || task.title}」），可恢复继续编辑或丢弃。
              </Text>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <PocketButton
                  size="sm"
                  variant="primary"
                  onPress={() => {
                    editBaseVersionRef.current = retainedDraft.baseVersion;
                    setEditBaseVersion(retainedDraft.baseVersion);
                    draftEpochRef.current += 1;
                    setEditDraft({ ...retainedDraft.draft });
                    setRetainedDraft(null);
                    setEditing(true);
                  }}
                >
                  恢复未保存草稿
                </PocketButton>
                <PocketButton
                  size="sm"
                  variant="ghost"
                  onPress={() => {
                    clearRetainedTaskDraft(task.id);
                    setRetainedDraft(null);
                  }}
                >
                  丢弃草稿
                </PocketButton>
              </View>
            </View>
          ) : null}
          {isRemoteDeleted || editDrift !== "none" ? (
            <View style={{ padding: space.sm, borderRadius: radius.sm, backgroundColor: p.errorContainer, borderWidth: StyleSheet.hairlineWidth, borderColor: p.errorBorder, gap: 6 }}>
              <Text style={{ fontSize: 12.5, color: p.error }}>
                {isRemoteDeleted || editDrift === "deleted"
                  ? "该任务已被其他端删除，你的编辑草稿已保留（不会自动覆盖旧记录）。"
                  : "该任务已被其他端更新（版本冲突），未覆盖对方修改；你的编辑草稿已保留。"}
              </Text>
              {editing && editDrift === "updated" ? (
                <Text style={{ fontSize: 12, color: p.ink }}>
                  远端最新：{remoteComparisonTask.title} · {taskStatusLabel(remoteComparisonTask.status)} · {taskPriorityShort(remoteComparisonTask.priority)}
                  {remoteComparisonTask.notes ? ` · 备注：${remoteComparisonTask.notes}` : ""}
                </Text>
              ) : null}
              {editing ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                  <PocketButton size="sm" variant="primary" loading={saving} disabled={!editDraft.title.trim()} onPress={() => void handleSaveAsNewTask()}>
                    另存为新任务
                  </PocketButton>
                  {editDrift === "updated" ? (
                    <PocketButton size="sm" variant="ghost" disabled={saving} onPress={exitEditingClean}>
                      采用远端最新
                    </PocketButton>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}
          {/* Title block */}
          {editing ? (
            <View style={{ gap: 6 }}>
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>标题</Text>
              <PocketInput value={editDraft.title} onChangeText={(v) => patchEditDraft((d) => ({ ...d, title: v }))} editable={!saving} placeholder="任务标题" />
            </View>
          ) : (
            <Text selectable style={{ fontFamily: fonts.bodyBold, fontSize: 19, lineHeight: 26, color: p.ink }}>
              {detailDisplayTitle}
            </Text>
          )}

          {/* Status pill selector */}
          <View style={{ gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>状态</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {TASK_STATUS_OPTIONS.map((st) => {
                const on = activeStatus === st.value;
                return (
                  <Pressable
                    key={st.value}
                    disabled={saving || (!editing && isRemoteDeleted)}
                    onPress={() => {
                      if (editing) patchEditDraft((d) => ({ ...d, status: st.value }));
                      else void applyQuickPatch({ status: st.value });
                    }}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 7,
                      borderRadius: radius.pill,
                      backgroundColor: on ? p.primary : p.surface2,
                      borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                      borderColor: p.divider,
                    }}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: on ? p.onPrimary : p.ink }}>
                      {st.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Priority pill selector */}
          <View style={{ gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>优先级</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {TASK_PRIORITY_OPTIONS.map((pr) => {
                const on = activePriority === pr.value;
                return (
                  <Pressable
                    key={pr.value}
                    disabled={saving || (!editing && isRemoteDeleted)}
                    onPress={() => {
                      if (editing) patchEditDraft((d) => ({ ...d, priority: pr.value }));
                      else void applyQuickPatch({ priority: pr.value });
                    }}
                    style={{
                      flex: 1,
                      minHeight: 36,
                      borderRadius: radius.pill,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: on ? p.primary : p.surface2,
                      borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                      borderColor: p.divider,
                    }}
                  >
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: on ? p.onPrimary : p.ink }}>
                      {pr.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Executor pill selector (unified with triggerAssistant — zero dual-switch conflict) */}
          <View style={{ gap: 6 }}>
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>执行方</Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {[
                { value: "human" as const, label: "我来做" },
                { value: "assistant" as const, label: "助理自动做" },
              ].map((opt) => {
                const on = activeExecutor === opt.value;
                return (
                  <Pressable
                    key={opt.value}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    accessibilityLabel={`任务执行方：${opt.label}`}
                    disabled={saving || (!editing && isRemoteDeleted)}
                    onPress={() => {
                      if (editing) {
                        patchEditDraft((d) => applyExecutorToEditDraft(d, opt.value));
                        return;
                      }
                      if (opt.value === "human") {
                        void applyQuickPatch({ executor: "human", triggerAssistant: false });
                      } else if (task.dateKey !== "backlog") {
                        void applyQuickPatch({
                          executor: "assistant",
                          scheduledTime: task.scheduledTime || "09:30",
                          triggerAssistant: true,
                        });
                      } else {
                        void applyQuickPatch({ executor: "assistant" });
                      }
                    }}
                    style={{
                      flex: 1,
                      minHeight: 36,
                      borderRadius: radius.pill,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: on ? (opt.value === "assistant" ? p.accentContainer : p.primary) : p.surface2,
                      borderWidth: on ? (opt.value === "assistant" ? 1 : 0) : StyleSheet.hairlineWidth,
                      borderColor: on && opt.value === "assistant" ? p.accentBorder : p.divider,
                    }}
                  >
                    <Text
                      style={{
                        fontFamily: fonts.bodyBold,
                        fontSize: 12.5,
                        color: on ? (opt.value === "assistant" ? p.accentText : p.onPrimary) : p.ink,
                      }}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Schedule & Auto-Wake Card */}
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              padding: space.md,
              gap: space.sm,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <MaterialCommunityIcons name="calendar-clock-outline" size={16} color={p.ink} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>排期与自动唤醒</Text>
              </View>
              <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: p.muted }}>
                {activeDateKey || "待排期"}{activeScheduledTime ? ` · ${activeScheduledTime}` : ""}
              </Text>
            </View>

            {editing ? (
              <View style={{ gap: 8 }}>
                <PocketInput icon="calendar-outline" mono value={editDraft.dateKey} onChangeText={(v) => patchEditDraft((d) => ({ ...d, dateKey: v }))} editable={!saving} placeholder="YYYY-MM-DD" />
                <PocketInput icon="clock-outline" mono value={editDraft.scheduledTime} onChangeText={(v) => patchEditDraft((d) => ({ ...d, scheduledTime: v }))} editable={!saving} placeholder="HH:MM 或 HH:MM-HH:MM" />
              </View>
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {[
                  { label: "移至今天", dk: todayKey },
                  { label: "移至明天", dk: addDaysToDateKey(todayKey, 1) },
                  { label: "+3 天", dk: addDaysToDateKey(todayKey, 3) },
                  { label: "下周", dk: addDaysToDateKey(todayKey, 7) },
                ].map((q) => {
                  const active = task.dateKey === q.dk;
                  return (
                    <Pressable
                      key={q.label}
                      disabled={saving || active || isRemoteDeleted}
                      onPress={() => void applyQuickPatch({ dateKey: q.dk })}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: radius.pill,
                        backgroundColor: active ? p.primary : p.surface2,
                        borderWidth: active ? 0 : StyleSheet.hairlineWidth,
                        borderColor: p.divider,
                      }}
                    >
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: active ? p.onPrimary : p.ink }}>
                        {q.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            )}

            {activeExecutor === "assistant" ? (() => {
              const isBacklogTask = !activeDateKey || activeDateKey === "backlog";
              return (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: space.sm,
                    paddingTop: space.xs,
                    borderTopWidth: StyleSheet.hairlineWidth,
                    borderTopColor: p.divider,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>到点自动唤醒助理</Text>
                    <Text style={{ fontSize: 11.5, color: p.muted }}>
                      {isBacklogTask
                        ? "待排期任务需先指定具体日期和时间，才能开启到点自动执行"
                        : !editing && task.lastTriggeredAt
                          ? `上次唤醒：${formatFullTimestamp(task.lastTriggeredAt)}`
                          : activeTriggerAssistant
                            ? !editing && typeof task.triggerAt === "number"
                              ? `将于 ${formatFullTimestamp(task.triggerAt)} 唤醒助理`
                              : activeScheduledTime
                                ? `将于 ${activeDateKey} ${activeScheduledTime} 唤醒助理`
                                : "请补充具体时间（HH:MM）以触发定时唤醒"
                            : "开启后将按设定日期与时间自动检查并汇报"}
                    </Text>
                  </View>
                  <Toggle
                    label="到点自动唤醒助理"
                    value={activeTriggerAssistant && !isBacklogTask}
                    disabled={saving || isBacklogTask || (!editing && isRemoteDeleted)}
                    onChange={(v) => {
                      if (editing) {
                        patchEditDraft((d) => applyTriggerToggleToEditDraft(d, v));
                        return;
                      }
                      void applyQuickPatch(
                        v
                          ? {
                              executor: "assistant",
                              ...(task.dateKey !== "backlog" && !task.scheduledTime ? { scheduledTime: "09:30" } : {}),
                              triggerAssistant: true,
                            }
                          : { executor: "human", triggerAssistant: false },
                      );
                    }}
                  />
                </View>
              );
            })() : (
              <View
                style={{
                  paddingTop: space.xs,
                  borderTopWidth: StyleSheet.hairlineWidth,
                  borderTopColor: p.divider,
                }}
              >
                <Text style={{ fontSize: 11.5, color: p.muted }}>
                  当前由「我来做」执行，时段仅作日程提醒；在上方切为「助理自动做」即可到点自动执行。
                </Text>
              </View>
            )}
          </View>

          {/* Goal & Notes */}
          <View
            style={{
              backgroundColor: p.surface,
              borderRadius: radius.md,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
              padding: space.md,
              gap: space.sm,
            }}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>目标与详细说明</Text>
            {editing ? (
              <View style={{ gap: 10 }}>
                <PocketInput value={editDraft.goal} onChangeText={(v) => patchEditDraft((d) => ({ ...d, goal: v }))} editable={!saving} placeholder="任务目标" multiline />
                <TextInput
                  value={editDraft.notes}
                  onChangeText={(v) => patchEditDraft((d) => ({ ...d, notes: v }))}
                  editable={!saving}
                  placeholder="详细备注、清单或上下文"
                  placeholderTextColor={p.faint}
                  multiline
                  textAlignVertical="top"
                  style={{
                    minHeight: 110,
                    padding: space.md,
                    borderRadius: radius.md,
                    backgroundColor: p.surface2,
                    borderWidth: 1,
                    borderColor: p.divider,
                    color: p.ink,
                    fontFamily: fonts.body,
                    fontSize: 14.5,
                    lineHeight: 22,
                  }}
                />
              </View>
            ) : (
              <View style={{ gap: 10 }}>
                <View style={{ gap: 3 }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.faint }}>目标</Text>
                  <Text selectable style={{ fontSize: 14, lineHeight: 21, color: task.goal ? p.ink : p.faint }}>
                    {task.goal || "暂未填写目标，点右上角「编辑」补充。"}
                  </Text>
                </View>
                <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: p.divider }} />
                <View style={{ gap: 3 }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.faint }}>备注</Text>
                  <Text selectable style={{ fontSize: 14, lineHeight: 22, color: task.notes ? p.ink : p.faint }}>
                    {task.notes || "暂无详细备注。"}
                  </Text>
                </View>
              </View>
            )}
          </View>

          {/* AI Execution Trace Timeline */}
          {hasTrace ? (
            <View
              style={{
                backgroundColor: p.surface,
                borderRadius: radius.md,
                borderWidth: StyleSheet.hairlineWidth,
                borderColor: p.divider,
                padding: space.md,
                gap: space.sm,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <MaterialCommunityIcons name="timeline-text-outline" size={16} color={p.ink} />
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>AI 执行记录</Text>
              </View>
              {trace?.sessionSnapshot ? (
                <Text style={{ fontSize: 12, color: p.muted }}>
                  关联会话：{trace.sessionSnapshot.title}
                  {trace.sessionSnapshot.deviceName ? ` · ${trace.sessionSnapshot.deviceName}` : ""}
                  {trace.sessionSnapshot.spaceName ? ` / ${trace.sessionSnapshot.spaceName}` : ""}
                </Text>
              ) : null}
              <MobileTaskCompletionReceiptCard task={task} />
              {visibleExecutionResult ? (
                <View
                  style={{
                    padding: space.sm,
                    borderRadius: radius.sm,
                    backgroundColor: p.surface2,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  }}
                >
                  <Text selectable style={{ fontSize: 13.5, lineHeight: 20, color: p.ink }}>
                    {visibleExecutionResult}
                  </Text>
                </View>
              ) : null}
              {visibleTraceMessages.map((msg) => (
                <View
                  key={msg.id}
                  style={{
                    paddingLeft: 10,
                    borderLeftWidth: 2,
                    borderLeftColor: p.divider,
                    gap: 2,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: p.muted }}>
                      {msg.role === "assistant" ? "助理" : msg.role === "user" ? "我" : msg.role === "result" ? "结果" : "HRP"}
                    </Text>
                    <Text style={{ fontFamily: fonts.mono, fontSize: 10.5, color: p.faint }}>
                      {formatFullTimestamp(msg.ts)}
                    </Text>
                  </View>
                  <Text selectable style={{ fontSize: 13, lineHeight: 19, color: p.ink }}>
                    {msg.text}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}

          {formErr ? <Text style={{ color: p.error, fontSize: 13 }}>{formErr}</Text> : null}

          {/* Metadata Footer */}
          <View style={{ paddingHorizontal: 2, gap: 2 }}>
            <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
              优先级 {taskPriorityLabel(task.priority)} · 更新于 {relTime(task.updatedAt)}
            </Text>
            <Text style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}>
              创建于 {formatFullTimestamp(task.createdAt)} · ID {task.id}
            </Text>
          </View>
        </View>
      </PocketSheet>

      <PocketDialog
        visible={confirmDelete}
        onDismiss={() => setConfirmDelete(false)}
        title="删除这条任务？"
        body={
          isDemoMode
            ? `「${task.title}」将从本地演示日历移除，不会影响真实电脑。`
            : `「${task.title}」将从本机与电脑端日历同步删除，无法恢复。`
        }
        actions={[
          { label: "取消", tone: "ghost", onPress: () => setConfirmDelete(false) },
          { label: "删除", tone: "danger", onPress: () => void handleDelete() },
        ]}
      />
    </>
  );
}
