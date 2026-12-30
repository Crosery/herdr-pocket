/**
 * Reusable mobile recovery & date-divider UI primitives shared across Main Assistant,
 * Collaboration Direct/Group Rooms, and Agent Chat.
 *
 * Strictly obeys Pocket UI rules:
 * - Zero emojis, zero legacy hardcoded colors (uses `Palette` tokens exclusively).
 * - Zero native OS `<select>` or transparent fallback overlays.
 */
import { memo } from "react";
import * as ReactNative from "react-native";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { MobileModelSwitchChoice, MobileReplyOutcome } from "../lib/mobileChatRecoveryAndDate";
import { fonts, radius, space, type Palette } from "../theme/tokens";

function SafeSpinner({ size = "small", color }: { size?: "small" | "large" | number; color: string }) {
  const RNInd = (ReactNative as { ActivityIndicator?: React.ComponentType<{ size?: "small" | "large" | number; color?: string }> }).ActivityIndicator;
  if (RNInd) return <RNInd size={size} color={color} />;
  return <View style={{ width: 12, height: 12, borderRadius: 6, borderWidth: 1.5, borderColor: color }} />;
}

type FailureOutcome = Exclude<MobileReplyOutcome, { kind: "ok" }>;

/** Restrained cross-calendar-day divider (`今天` / `昨天` / `12月28日`). */
export const MobileDateDivider = memo(function MobileDateDivider({
  label,
  palette: p,
  testID,
}: {
  label: string;
  palette: Palette;
  testID?: string;
}) {
  return (
    <View
      testID={testID ?? `mobile-date-divider-${label}`}
      accessibilityRole="text"
      accessibilityLabel={`日期分隔：${label}`}
      style={styles.dateRow}
    >
      <View style={[styles.dateHairline, { backgroundColor: p.divider }]} />
      <View style={[styles.datePill, { backgroundColor: p.surface2, borderColor: p.divider }]}>
        <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.bodySemi, letterSpacing: 0.2 }}>
          {label}
        </Text>
      </View>
      <View style={[styles.dateHairline, { backgroundColor: p.divider }]} />
    </View>
  );
});

function outcomeVisual(kind: FailureOutcome["kind"], p: Palette): {
  icon: "alert-circle-outline" | "stop-circle-outline" | "timer-sand" | "help-circle-outline";
  bg: string;
  border: string;
  accent: string;
  badgeBg: string;
} {
  if (kind === "stopped") {
    return {
      icon: "stop-circle-outline",
      bg: p.surface2,
      border: p.divider,
      accent: p.warn,
      badgeBg: p.warnContainer,
    };
  }
  if (kind === "unverified") {
    return {
      icon: "help-circle-outline",
      bg: p.surface2,
      border: p.divider,
      accent: p.warn,
      badgeBg: p.warnContainer,
    };
  }
  if (kind === "rate_limited") {
    return {
      icon: "timer-sand",
      bg: p.errorContainer,
      border: p.errorBorder,
      accent: p.error,
      badgeBg: p.surface,
    };
  }
  return {
    icon: "alert-circle-outline",
    bg: p.errorContainer,
    border: p.errorBorder,
    accent: p.error,
    badgeBg: p.surface,
  };
}

/**
 * In-place failure / stopped / 429 / unverified receipt card with direct「重试」and「换模型重试」actions.
 * Replaces plain normal bubble presentation so failed turns are never shown with only Copy / Save-as-Task.
 */
export const MobileFailedReplyCard = memo(function MobileFailedReplyCard({
  outcome,
  palette: p,
  scale = 1,
  timeLabel,
  retrying = false,
  canRetry = true,
  canSwitchModel = true,
  copied = false,
  onRetry,
  onSwitchModelRetry,
  onCopy,
  testIDPrefix = "mobile-failed-reply",
}: {
  outcome: FailureOutcome;
  palette: Palette;
  scale?: number;
  timeLabel?: string | null;
  retrying?: boolean;
  canRetry?: boolean;
  canSwitchModel?: boolean;
  copied?: boolean;
  onRetry?: () => void;
  onSwitchModelRetry?: () => void;
  onCopy?: () => void;
  testIDPrefix?: string;
}) {
  const vis = outcomeVisual(outcome.kind, p);
  return (
    <View
      testID={`${testIDPrefix}-card`}
      accessibilityLiveRegion="polite"
      style={[
        styles.failCard,
        {
          backgroundColor: vis.bg,
          borderColor: vis.border,
        },
      ]}
    >
      <View style={styles.failHeader}>
        <View style={[styles.failBadge, { backgroundColor: vis.badgeBg, borderColor: vis.border }]}>
          <MaterialCommunityIcons name={vis.icon} size={13} color={vis.accent} />
          <Text style={{ color: vis.accent, fontSize: 11.5, fontFamily: fonts.bodyBold }}>
            {outcome.badgeLabel}
          </Text>
        </View>
        {timeLabel ? (
          <Text style={{ color: p.faint, fontSize: 11, fontFamily: fonts.mono }}>{timeLabel}</Text>
        ) : null}
      </View>

      <Text
        selectable
        style={{
          color: p.ink,
          fontSize: 14 * scale,
          lineHeight: 20.5 * scale,
          fontFamily: fonts.body,
        }}
      >
        {outcome.detail}
      </Text>

      <View style={styles.failActions}>
        {onRetry ? (
          <Pressable
            testID={`${testIDPrefix}-retry-btn`}
            accessibilityRole="button"
            accessibilityLabel="原地重试"
            disabled={!canRetry || retrying}
            onPress={onRetry}
            hitSlop={4}
            style={({ pressed }) => [
              styles.actionBtn,
              {
                backgroundColor: p.primary,
                opacity: !canRetry || retrying ? 0.55 : pressed ? 0.84 : 1,
              },
            ]}
          >
            {retrying ? (
              <SafeSpinner size={12} color={p.onPrimary} />
            ) : (
              <MaterialCommunityIcons name="refresh" size={14} color={p.onPrimary} />
            )}
            <Text style={{ color: p.onPrimary, fontSize: 12.5, fontFamily: fonts.bodyBold }}>
              {retrying ? "重试中…" : "重试"}
            </Text>
          </Pressable>
        ) : null}

        {onSwitchModelRetry && canSwitchModel ? (
          <Pressable
            testID={`${testIDPrefix}-switch-model-btn`}
            accessibilityRole="button"
            accessibilityLabel="换模型重试"
            disabled={!canRetry || retrying}
            onPress={onSwitchModelRetry}
            hitSlop={4}
            style={({ pressed }) => [
              styles.actionBtn,
              {
                backgroundColor: pressed ? p.surface3 : p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                opacity: !canRetry || retrying ? 0.55 : 1,
              },
            ]}
          >
            <MaterialCommunityIcons name="tune-variant" size={14} color={p.ink} />
            <Text style={{ color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>换模型重试</Text>
          </Pressable>
        ) : null}

        {onCopy ? (
          <Pressable
            testID={`${testIDPrefix}-copy-btn`}
            accessibilityRole="button"
            accessibilityLabel="复制故障说明"
            onPress={onCopy}
            hitSlop={6}
            style={({ pressed }) => [styles.copyBtn, { opacity: pressed ? 0.55 : 0.82 }]}
          >
            <MaterialCommunityIcons
              name={copied ? "check" : "content-copy"}
              size={12.5}
              color={copied ? p.accentText : p.muted}
            />
            <Text style={{ color: copied ? p.accentText : p.muted, fontSize: 11.5 }}>
              {copied ? "已复制" : "复制"}
            </Text>
          </Pressable>
        ) : null}
      </View>
    </View>
  );
});

/** Opaque bottom sheet for selecting a replacement model and immediately retrying the failed turn. */
export const MobileSwitchModelRetrySheet = memo(function MobileSwitchModelRetrySheet({
  visible,
  palette: p,
  title = "换模型重试",
  subtitle = "选择一个新的模型，切换后将立即复用原问题重新生成回复",
  choices,
  loading = false,
  submitting = false,
  onSelect,
  onOpenSettings,
  onDismiss,
}: {
  visible: boolean;
  palette: Palette;
  title?: string;
  subtitle?: string;
  choices: readonly MobileModelSwitchChoice[];
  loading?: boolean;
  submitting?: boolean;
  onSelect: (choice: MobileModelSwitchChoice) => void;
  onOpenSettings?: () => void;
  onDismiss: () => void;
}) {
  if (!visible) return null;
  const RNModal = (ReactNative as { Modal?: React.ComponentType<{ visible?: boolean; transparent?: boolean; animationType?: string; onRequestClose?: () => void; children?: React.ReactNode }> }).Modal;
  const content = (
    <View style={[styles.sheetBackdrop, { backgroundColor: p.scrim }]}>
      <Pressable accessibilityRole="button" accessibilityLabel="关闭换模型弹窗" style={StyleSheet.absoluteFill} onPress={onDismiss} />
      <View
        testID="mobile-switch-model-retry-sheet"
        style={[
          styles.sheetCard,
          {
            backgroundColor: p.surface,
            borderColor: p.divider,
          },
        ]}
      >
        <View style={styles.sheetHeader}>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text style={{ color: p.ink, fontSize: 16, fontFamily: fonts.bodyBold }}>{title}</Text>
            <Text style={{ color: p.muted, fontSize: 12, lineHeight: 17 }}>{subtitle}</Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭"
            onPress={onDismiss}
            hitSlop={8}
            style={({ pressed }) => [
              styles.closeCircle,
              { backgroundColor: pressed ? p.surface3 : p.surface2, borderColor: p.divider },
            ]}
          >
            <MaterialCommunityIcons name="close" size={16} color={p.muted} />
          </Pressable>
        </View>

        {loading ? (
          <View style={styles.sheetEmpty}>
            <SafeSpinner size="small" color={p.muted} />
            <Text style={{ color: p.muted, fontSize: 13 }}>正在加载可用模型…</Text>
          </View>
        ) : choices.length === 0 ? (
          <View style={styles.sheetEmpty}>
            <Text style={{ color: p.muted, fontSize: 13, textAlign: "center" }}>
              暂无可切换的备选模型。
            </Text>
            {onOpenSettings ? (
              <Pressable
                testID="mobile-switch-model-open-settings-btn"
                accessibilityRole="button"
                onPress={onOpenSettings}
                style={({ pressed }) => [
                  styles.actionBtn,
                  { backgroundColor: p.primary, opacity: pressed ? 0.84 : 1, marginTop: 6 },
                ]}
              >
                <Text style={{ color: p.onPrimary, fontSize: 13, fontFamily: fonts.bodyBold }}>去模型设置添加</Text>
              </Pressable>
            ) : null}
          </View>
        ) : (
          <ScrollView style={{ maxHeight: 320 }} contentContainerStyle={{ gap: 8, paddingBottom: 4 }}>
            {choices.map((choice) => (
              <Pressable
                key={choice.key}
                testID={`mobile-switch-model-option-${choice.key}`}
                accessibilityRole="button"
                disabled={submitting}
                onPress={() => onSelect(choice)}
                style={({ pressed }) => [
                  styles.choiceRow,
                  {
                    backgroundColor: choice.isCurrent ? p.accentContainer : pressed ? p.surface3 : p.surface2,
                    borderColor: choice.isCurrent ? p.accentBorder : p.divider,
                    opacity: submitting ? 0.6 : 1,
                  },
                ]}
              >
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={1} style={{ color: p.ink, fontSize: 14, fontFamily: fonts.bodySemi }}>
                    {choice.label}
                  </Text>
                  <Text numberOfLines={1} style={{ color: p.muted, fontSize: 11.5 }}>
                    {choice.subtitle}
                  </Text>
                </View>
                {choice.isCurrent ? (
                  <View style={[styles.curChip, { backgroundColor: p.surface, borderColor: p.divider }]}>
                    <Text style={{ color: p.accentText, fontSize: 11, fontFamily: fonts.bodySemi }}>当前</Text>
                  </View>
                ) : (
                  <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
                )}
              </Pressable>
            ))}
            {onOpenSettings ? (
              <Pressable
                testID="mobile-switch-model-open-settings-btn"
                accessibilityRole="button"
                onPress={onOpenSettings}
                style={({ pressed }) => [
                  styles.settingsFooterBtn,
                  { backgroundColor: pressed ? p.surface3 : "transparent", borderColor: p.divider },
                ]}
              >
                <MaterialCommunityIcons name="cog-outline" size={15} color={p.muted} />
                <Text style={{ color: p.muted, fontSize: 12.5, fontFamily: fonts.bodySemi }}>管理模型与服务商</Text>
              </Pressable>
            ) : null}
          </ScrollView>
        )}
      </View>
    </View>
  );
  if (RNModal) {
    return (
      <RNModal visible transparent animationType="fade" onRequestClose={onDismiss}>
        {content}
      </RNModal>
    );
  }
  return <View style={[StyleSheet.absoluteFill, { zIndex: 60 }]}>{content}</View>;
});

const styles = StyleSheet.create({
  dateRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingVertical: 4,
    paddingHorizontal: 2,
  },
  dateHairline: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  datePill: {
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  failCard: {
    alignSelf: "stretch",
    borderRadius: radius.md,
    borderWidth: 1,
    paddingHorizontal: space.md,
    paddingVertical: space.sm + 2,
    gap: 8,
  },
  failHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  failBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  failActions: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    paddingTop: 2,
  },
  actionBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: radius.pill,
  },
  copyBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginLeft: "auto",
    paddingHorizontal: 6,
    minHeight: 30,
  },
  sheetBackdrop: {
    flex: 1,
    justifyContent: "flex-end",
  },
  sheetCard: {
    borderTopLeftRadius: radius.xl,
    borderTopRightRadius: radius.xl,
    borderWidth: 1,
    borderBottomWidth: 0,
    padding: space.lg,
    gap: 12,
  },
  sheetHeader: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 10,
  },
  closeCircle: {
    width: 30,
    height: 30,
    borderRadius: 15,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  sheetEmpty: {
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingVertical: space.lg,
  },
  choiceRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radius.md,
    borderWidth: 1,
  },
  curChip: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.pill,
    borderWidth: StyleSheet.hairlineWidth,
  },
  settingsFooterBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    minHeight: 40,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: 2,
  },
});
