import { useRef, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View, type GestureResponderEvent } from "react-native";
import * as Motion from "react-native-reanimated";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  dragSlot, movePhoneTab, PHONE_LABELS, PHONE_TABS, phoneBadge, PINNED_SLOTS, type PhoneBadges, type PhoneTab,
} from "../../lib/phoneNavigation";
import { triggerCommitHaptic, useReducedMotionFlag } from "../../theme/pocketMotion";
import { usePalette } from "../../theme/theme";
import { fonts, radius } from "../../theme/tokens";
import { assistantDestinations, type AssistantDestination } from "../../lib/mobileAssistantDestinations";
import { PocketSheet } from "../pocket";
import { PhoneBadge, PhoneIcon, PhoneTabStrip } from "./PhoneTabStrip";

// A 44pt handle with breathing room above and below. Also the snap interval of the list.
const ROW_HEIGHT = 56;

interface Drag {
  startY: number;
  from: number;
  to: number;
}
type MoreAction = PhoneTab | AssistantDestination | "settings" | "handoff";

// Keep the transform bound after release: detaching the animated style can leave a
// stale native offset on the moved row on Android, even after its layout reorders.
function SortableRow({ moving, shift, translation, children }: {
  moving: boolean;
  shift: number;
  translation: Motion.SharedValue<number>;
  children: ReactNode;
}) {
  const p = usePalette();
  const placement = Motion.useAnimatedStyle(() => ({
    transform: [{ translateY: moving ? translation.value : shift }],
  }));
  return (
    <Motion.default.View style={[
      styles.row, { zIndex: moving ? 1 : 0, backgroundColor: moving ? p.accentContainer : p.surface }, placement,
    ]}>
      {children}
    </Motion.default.View>
  );
}

export function ExperimentalMoreSheet({ order, active, counts, height, canHandoff, partnersEnabled, onCommit, onSelect, onDismiss }: {
  order: PhoneTab[];
  active: string;
  counts: PhoneBadges;
  height: number;
  canHandoff: boolean;
  partnersEnabled?: boolean;
  onCommit: (order: PhoneTab[]) => void;
  onSelect: (id: MoreAction) => void;
  onDismiss: () => void;
}) {
  const p = usePalette();
  const reduced = useReducedMotionFlag();
  const gesture = useRef<Drag | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const translation = Motion.useSharedValue(0);
  const preview = drag ? movePhoneTab(order, drag.from, drag.to) : order;
  const changed = order.some((id, i) => id !== PHONE_TABS[i]);

  function move(from: number, to: number) {
    if (gesture.current || from === to || !order[to]) return;
    triggerCommitHaptic(reduced);
    onCommit(movePhoneTab(order, from, to));
  }
  function start(event: GestureResponderEvent, from: number) {
    translation.value = 0;
    gesture.current = { startY: event.nativeEvent.pageY, from, to: from };
    setDrag(gesture.current);
  }
  function update(event: GestureResponderEvent) {
    const g = gesture.current;
    if (!g) return;
    const dy = event.nativeEvent.pageY - g.startY;
    const to = dragSlot(g.from, dy, ROW_HEIGHT, order.length);
    translation.value = reduced ? (to - g.from) * ROW_HEIGHT
      : Math.max(-g.from * ROW_HEIGHT, Math.min((order.length - 1 - g.from) * ROW_HEIGHT, dy));
    if (to === g.to) return;
    gesture.current = { ...g, to };
    setDrag(gesture.current);
    triggerCommitHaptic(reduced);
  }
  function stop(commit: boolean) {
    const g = gesture.current;
    gesture.current = null;
    setDrag(null);
    translation.value = 0;
    if (commit && g && g.from !== g.to) onCommit(movePhoneTab(order, g.from, g.to));
  }

  return (
    <PocketSheet
      visible title="更多" sub={`前 ${PINNED_SLOTS} 项显示在底栏，拖动右侧手柄调整顺序`}
      onDismiss={onDismiss}
      headerRight={changed ? (
        <Pressable
          accessibilityRole="button" accessibilityLabel="恢复默认顺序" testID="phone-order-reset"
          style={styles.touch}
          onPress={() => { triggerCommitHaptic(reduced); onCommit([...PHONE_TABS]); }}
        ><Text style={{ fontFamily: fonts.bodySemi, color: p.accentText }}>恢复默认</Text></Pressable>
      ) : null}
      footer={
        <View style={{ backgroundColor: p.surface, borderRadius: radius.md }}>
          <PhoneTabStrip order={preview} active={active} counts={counts} height={height} />
        </View>
      }
    >
      <View style={{ borderRadius: radius.card, backgroundColor: p.surface }}>
        {order.map((id, index) => {
          const slot = preview.indexOf(id);
          const moving = drag?.from === index;
          const label = PHONE_LABELS[id];
          const shift = (slot - index) * ROW_HEIGHT;
          return (
            <SortableRow key={id} moving={moving} shift={shift} translation={translation}>
              <Pressable
                testID={`phone-more-${id}`} accessibilityRole="button" accessibilityLabel={label}
                style={styles.destination} onPress={() => onSelect(id)}
              >
                <PhoneIcon id={id} color={id === active ? p.accentText : p.muted} />
                <Text numberOfLines={1} style={[styles.label, { color: p.ink }]}>{label}</Text>
                <PhoneBadge count={phoneBadge(id, counts)} />
                <Text style={{ fontFamily: fonts.bodySemi, color: slot < PINNED_SLOTS ? p.accentText : p.muted, fontSize: 12 }}>
                  {slot < PINNED_SLOTS ? `底栏 ${slot + 1}` : "更多"}
                </Text>
              </Pressable>
              {([-1, 1] as const).map(dir => (
                <View key={dir} style={styles.touch}>
                  {preview[slot + dir] ? (
                    <Pressable
                      accessibilityRole="button" accessibilityLabel={`${dir < 0 ? "上移" : "下移"}${label}`}
                      onPress={() => move(index, index + dir)} style={styles.touch}
                    >
                      <MaterialCommunityIcons name={dir < 0 ? "chevron-up" : "chevron-down"} size={20} color={p.muted} />
                    </Pressable>
                  ) : null}
                </View>
              ))}
              <View
                testID={`phone-drag-${id}`} accessible accessibilityRole="adjustable"
                accessibilityLabel={`调整${label}顺序`}
                accessibilityValue={{ min: 1, max: order.length, now: slot + 1 }}
                accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
                onAccessibilityAction={e => move(index, index + (e.nativeEvent.actionName === "increment" ? 1 : -1))}
                style={styles.touch}
                onStartShouldSetResponder={() => true}
                onResponderTerminationRequest={() => false}
                onResponderGrant={e => start(e, index)} onResponderMove={update}
                onResponderRelease={() => stop(true)} onResponderTerminate={() => stop(false)}
              ><MaterialCommunityIcons name="drag-horizontal-variant" size={23} color={moving ? p.accentText : p.muted} /></View>
            </SortableRow>
          );
        })}
      </View>
      <View style={{ backgroundColor: p.surface, borderRadius: radius.card }}>
        {(["today", "teahouse"] as const).map((id) => {
          if (id === "teahouse" && !partnersEnabled) return null;
          const { title, icon } = assistantDestinations[id];
          return (
            <Pressable key={id} testID={`phone-more-${id}`} accessibilityRole="button"
              accessibilityLabel={title} style={styles.action} onPress={() => onSelect(id)}>
              <MaterialCommunityIcons name={icon} size={22} color={p.muted} />
              <Text style={[styles.label, { color: p.ink }]}>{title}</Text>
              <MaterialCommunityIcons name="chevron-right" size={19} color={p.faint} />
            </Pressable>
          );
        })}
        {canHandoff ? (
          <Pressable testID="phone-handoff" accessibilityRole="button" accessibilityLabel="接续电脑会话" style={styles.action} onPress={() => onSelect("handoff")}>
            <MaterialCommunityIcons name="monitor-arrow-down-variant" size={22} color={p.muted} />
            <Text style={[styles.label, { color: p.ink }]}>接续电脑会话</Text>
            <MaterialCommunityIcons name="chevron-right" size={19} color={p.faint} />
          </Pressable>
        ) : null}
        <Pressable testID="phone-more-settings" accessibilityRole="button" accessibilityLabel="设置" style={styles.action} onPress={() => onSelect("settings")}>
          <MaterialCommunityIcons name="cog-outline" size={22} color={p.muted} />
          <Text style={[styles.label, { color: p.ink }]}>设置</Text>
          <MaterialCommunityIcons name="chevron-right" size={19} color={p.faint} />
        </Pressable>
      </View>
    </PocketSheet>
  );
}

const styles = StyleSheet.create({
  row: { height: ROW_HEIGHT, alignItems: "center", flexDirection: "row", borderRadius: radius.md },
  touch: { minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" },
  label: { fontSize: 15, flex: 1, minWidth: 0, fontFamily: fonts.bodySemi },
  destination: { flex: 1, minWidth: 0, height: "100%", paddingLeft: 14, flexDirection: "row", alignItems: "center", gap: 8 },
  action: { minHeight: ROW_HEIGHT, paddingHorizontal: 16, flexDirection: "row", alignItems: "center", gap: 12 },
});
