import { useCallback, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import type { TaskExecutor, TaskPriority, WorkspaceTask } from "@herdr-pocket/protocol";
import {
  QUICK_TIME_PRESETS,
  TASK_PRIORITY_OPTIONS,
  addDaysToDateKey,
  buildNewWorkspaceTask,
} from "../lib/mobileCalendar";
import { createSingleFlightLock } from "../lib/mobileCalendarMutation.ts";
import type { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import type { PocketButton as PocketButtonComponent, PocketInput as PocketInputComponent, PocketSheet as PocketSheetComponent } from "./pocket";
import type { Toggle as ToggleComponent } from "./rows";

export interface NewCalendarTaskSheetUi {
  PocketButton: typeof PocketButtonComponent;
  PocketInput: typeof PocketInputComponent;
  PocketSheet: typeof PocketSheetComponent;
  Toggle: typeof ToggleComponent;
}

export function NewCalendarTaskSheet({
  visible,
  defaultDateKey,
  todayKey,
  demoMode = false,
  palette: p,
  saveTask,
  ui,
  onDismiss,
  onCreated,
  onError,
}: {
  visible: boolean;
  defaultDateKey: string;
  todayKey: string;
  demoMode?: boolean;
  palette: ReturnType<typeof usePalette>;
  saveTask: (task: WorkspaceTask) => Promise<unknown>;
  ui: NewCalendarTaskSheetUi;
  onDismiss: () => void;
  onCreated: (task: WorkspaceTask) => void;
  onError: (msg: string) => void;
}) {
  const { PocketButton, PocketInput, PocketSheet, Toggle } = ui;
  const [title, setTitle] = useState("");
  const [dateKey, setDateKey] = useState(defaultDateKey);
  const [scheduledTime, setScheduledTime] = useState("");
  const [priority, setPriority] = useState<TaskPriority>("p1");
  const [executor, setExecutor] = useState<TaskExecutor>("human");
  const [triggerAssistant, setTriggerAssistant] = useState(false);
  const [goal, setGoal] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);
  const submitLockRef = useRef(createSingleFlightLock());
  const draftTaskIdRef = useRef<string | undefined>(undefined);
  const draftEpochRef = useRef(0);
  const bumpDraft = useCallback(<T,>(setter: (v: T) => void) => (v: T) => {
    draftEpochRef.current += 1;
    setter(v);
  }, []);

  const quickDates = useMemo(
    () => [
      { label: "今天", value: todayKey },
      { label: "明天", value: addDaysToDateKey(todayKey, 1) },
      { label: "后天", value: addDaysToDateKey(todayKey, 2) },
    ],
    [todayKey],
  );

  const handleCreate = useCallback(async () => {
    if (!submitLockRef.current.tryAcquire()) return;
    setFormErr(null);
    let task: WorkspaceTask;
    try {
      task = buildNewWorkspaceTask({
        id: draftTaskIdRef.current,
        title,
        dateKey,
        scheduledTime,
        priority,
        executor,
        triggerAssistant: executor === "assistant" && triggerAssistant,
        goal,
        notes,
      });
      draftTaskIdRef.current = task.id;
    } catch (e) {
      setFormErr((e as Error).message);
      submitLockRef.current.release();
      return;
    }
    const submittedEpoch = draftEpochRef.current;
    setSaving(true);
    try {
      await saveTask(task);
      draftTaskIdRef.current = undefined;
      if (draftEpochRef.current === submittedEpoch) {
        onCreated(task);
      }
    } catch (e) {
      const msg = (e as Error).message || "创建任务失败";
      setFormErr(msg);
      onError(msg);
    } finally {
      setSaving(false);
      submitLockRef.current.release();
    }
  }, [dateKey, executor, goal, notes, onCreated, onError, priority, saveTask, scheduledTime, title, triggerAssistant]);

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title="新建任务"
      sub={demoMode ? "本地演示体验，不会同步到真实电脑 · 向下滑动关闭" : "同步至电脑端与云端任务日历 · 向下滑动关闭"}
      maxHeight="90%"
      footer={
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <PocketButton grow variant="ghost" onPress={onDismiss} disabled={saving}>
            取消
          </PocketButton>
          <PocketButton grow variant="primary" icon="check" loading={saving} disabled={!title.trim()} onPress={() => void handleCreate()}>
            创建任务
          </PocketButton>
        </View>
      }
    >
      <View style={{ gap: space.md }}>
        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>任务标题</Text>
          <PocketInput
            value={title}
            onChangeText={bumpDraft(setTitle)}
            editable={!saving}
            placeholder="例如：审查 PR 并验证移动端日历同步"
            autoFocus
          />
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>排期日期</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {quickDates.map((d) => {
              const on = dateKey === d.value;
              return (
                <Pressable
                  key={d.value}
                  disabled={saving}
                  onPress={() => bumpDraft(setDateKey)(d.value)}
                  style={{
                    paddingHorizontal: 11,
                    paddingVertical: 6,
                    borderRadius: radius.pill,
                    backgroundColor: on ? p.primary : p.surface2,
                    borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  }}
                >
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: on ? p.onPrimary : p.ink }}>
                    {d.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <PocketInput
            icon="calendar-outline"
            mono
            value={dateKey}
            onChangeText={bumpDraft(setDateKey)}
            editable={!saving}
            placeholder="YYYY-MM-DD"
          />
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>时间段（可选）</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {QUICK_TIME_PRESETS.map((preset) => {
              const on = scheduledTime === preset;
              return (
                <Pressable
                  key={preset}
                  disabled={saving}
                  onPress={() => bumpDraft(setScheduledTime)(on ? "" : preset)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.pill,
                    backgroundColor: on ? p.primary : p.surface2,
                    borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  }}
                >
                  <Text style={{ fontFamily: fonts.mono, fontSize: 12, color: on ? p.onPrimary : p.ink }}>
                    {preset}
                  </Text>
                </Pressable>
              );
            })}
          </View>
          <PocketInput
            icon="clock-outline"
            mono
            value={scheduledTime}
            onChangeText={bumpDraft(setScheduledTime)}
            editable={!saving}
            placeholder="09:30 或 14:00-15:00"
          />
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>优先级</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {TASK_PRIORITY_OPTIONS.map((opt) => {
              const on = priority === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  disabled={saving}
                  onPress={() => bumpDraft(setPriority)(opt.value)}
                  style={{
                    flex: 1,
                    minHeight: 38,
                    borderRadius: radius.pill,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: on ? p.primary : p.surface2,
                    borderWidth: on ? 0 : StyleSheet.hairlineWidth,
                    borderColor: p.divider,
                  }}
                >
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: on ? p.onPrimary : p.ink }}>
                    {opt.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>执行方</Text>
          <View style={{ flexDirection: "row", gap: 8 }}>
            {[
              { value: "human" as const, label: "我来做" },
              { value: "assistant" as const, label: "助理自动做" },
            ].map((opt) => {
              const on = executor === opt.value;
              return (
                <Pressable
                  key={opt.value}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  accessibilityLabel={`执行方：${opt.label}`}
                  disabled={saving}
                  onPress={() => {
                    draftEpochRef.current += 1;
                    setExecutor(opt.value);
                    if (opt.value === "human") {
                      setTriggerAssistant(false);
                    } else {
                      if (!scheduledTime.trim()) setScheduledTime("09:30");
                      setTriggerAssistant(true);
                    }
                  }}
                  style={{
                    flex: 1,
                    minHeight: 38,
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

        {executor === "assistant" ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: space.md,
              padding: space.md,
              borderRadius: radius.md,
              backgroundColor: p.lavenderContainer,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.accentBorder,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.accentText }}>到点自动唤醒助理</Text>
              <Text style={{ fontSize: 12, color: p.muted }}>
                设置日期与时间后，到点将由助理自动巡检并汇报
              </Text>
            </View>
            <Toggle
              label="到点自动唤醒助理"
              value={triggerAssistant}
              disabled={saving}
              onChange={(v) => {
                draftEpochRef.current += 1;
                setTriggerAssistant(v);
                if (!v) setExecutor("human");
              }}
            />
          </View>
        ) : (
          <View
            style={{
              padding: space.sm,
              borderRadius: radius.md,
              backgroundColor: p.surface2,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <Text style={{ fontSize: 12, color: p.muted }}>
              当前为「我来做」，时间段仅作日程提醒，不触发助理自动执行。
            </Text>
          </View>
        )}

        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>目标（可选）</Text>
          <PocketInput value={goal} onChangeText={bumpDraft(setGoal)} editable={!saving} placeholder="希望达成的结果或验收标准" multiline />
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.muted }}>详细备注（可选）</Text>
          <TextInput
            value={notes}
            onChangeText={bumpDraft(setNotes)}
            editable={!saving}
            placeholder="补充上下文、步骤清单或关键链接"
            placeholderTextColor={p.faint}
            multiline
            textAlignVertical="top"
            style={{
              minHeight: 88,
              padding: space.md,
              borderRadius: radius.md,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              color: p.ink,
              fontFamily: fonts.body,
              fontSize: 14.5,
              lineHeight: 21,
            }}
          />
        </View>

        {formErr ? <Text style={{ color: p.error, fontSize: 13 }}>{formErr}</Text> : null}
      </View>
    </PocketSheet>
  );
}
