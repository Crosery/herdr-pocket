import React, { useState } from "react";
import { Ionicons } from "@expo/vector-icons";
import { Pressable, StyleSheet, Text, View } from "react-native";

export type MobileOnboardingStepId = "connect" | "workspace" | "phone";

export interface MobileEmptyStateChip {
  id: string;
  label: string;
  onPress: () => void;
}

export interface MobileUnifiedOnboardingProps {
  initialStep?: MobileOnboardingStepId;
  completedSteps?: readonly MobileOnboardingStepId[];
  onCompleteStep?: (step: MobileOnboardingStepId) => void;
  onConnectHost?: () => void;
  onStartBlankChat?: () => void;
  onFinish?: () => void;
  onLater?: () => void;
}

const STEPS: readonly {
  id: MobileOnboardingStepId;
  num: number;
  chip: string;
  title: string;
  subtitle: string;
}[] = [
  {
    id: "connect",
    num: 1,
    chip: "连接电脑",
    title: "先连上一台电脑",
    subtitle: "扫码或填入配对码，随时遥控你的工作台。",
  },
  {
    id: "workspace",
    num: 2,
    chip: "开启空间",
    title: "打开首个对话",
    subtitle: "直接开启空白对话，或查看最近在线项目。",
  },
  {
    id: "phone",
    num: 3,
    chip: "开始使用",
    title: "通知与快捷入口",
    subtitle: "任务完成时第一时间提醒你；稍后再配也可以。",
  },
];

const PINK = "#E2558D";
const PINK_DARK = "#BE185D";
const PINK_SOFT = "rgba(226, 85, 141, 0.12)";
const SURFACE = "#FFFFFF";
const SURFACE_ALT = "#F8F9FA";
const BORDER = "#E5E7EB";
const INK = "#111827";
const MUTED = "#52525B";

/**
 * Touch-friendly 3-step skippable & reversible onboarding flow for Mobile parity.
 * Zero emoji, Pocket pink accent, every step skippable straight into workbench.
 */
export function MobileUnifiedOnboarding({
  initialStep = "connect",
  completedSteps = [],
  onCompleteStep,
  onConnectHost,
  onStartBlankChat,
  onFinish,
  onLater,
}: MobileUnifiedOnboardingProps) {
  const [step, setStep] = useState<MobileOnboardingStepId>(initialStep);
  const idx = STEPS.findIndex((s) => s.id === step);
  const active = STEPS[idx] ?? STEPS[0]!;

  const goNext = () => {
    if (idx < STEPS.length - 1) {
      setStep(STEPS[idx + 1]!.id);
    } else {
      onFinish?.();
    }
  };

  const goBack = () => {
    if (idx > 0) setStep(STEPS[idx - 1]!.id);
  };

  return (
    <View style={styles.root} testID="mobile-unified-onboarding">
      <View style={styles.stepper}>
        {STEPS.map((item) => {
          const isActive = item.id === step;
          const isDone = completedSteps.includes(item.id);
          return (
            <Pressable
              key={item.id}
              onPress={() => setStep(item.id)}
              style={[
                styles.stepPill,
                isActive && styles.stepPillActive,
                isDone && !isActive && styles.stepPillDone,
              ]}
              accessibilityRole="tab"
              accessibilityState={{ selected: isActive }}
              testID={`mobile-uof-step-${item.id}`}
            >
              <Text
                style={[
                  styles.stepText,
                  isActive && styles.stepTextActive,
                ]}
                numberOfLines={1}
              >
                {item.num}. {item.chip}
              </Text>
            </Pressable>
          );
        })}
      </View>

      <View style={styles.card}>
        <Text style={styles.title}>{active.title}</Text>
        <Text style={styles.subtitle}>{active.subtitle}</Text>

        {step === "connect" ? (
          <Pressable
            onPress={() => {
              onCompleteStep?.("connect");
              onConnectHost?.();
              goNext();
            }}
            style={styles.actionCard}
            testID="mobile-uof-connect-btn"
          >
            <View style={styles.actionIcon}>
              <Ionicons name="laptop-outline" size={20} color={PINK_DARK} />
            </View>
            <View style={styles.actionBody}>
              <Text style={styles.actionTitle}>连接我的电脑</Text>
              <Text style={styles.actionSub}>扫码或输入配对码，秒速同步对话</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={MUTED} />
          </Pressable>
        ) : null}

        {step === "workspace" ? (
          <Pressable
            onPress={() => {
              onCompleteStep?.("workspace");
              onStartBlankChat?.();
              goNext();
            }}
            style={styles.actionCard}
            testID="mobile-uof-workspace-btn"
          >
            <View style={styles.actionIcon}>
              <Ionicons name="chatbubbles-outline" size={20} color={PINK_DARK} />
            </View>
            <View style={styles.actionBody}>
              <Text style={styles.actionTitle}>一键开启空白对话</Text>
              <Text style={styles.actionSub}>不用先选目录，随时随地直接开聊</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={MUTED} />
          </Pressable>
        ) : null}

        {step === "phone" ? (
          <View style={styles.actionCard}>
            <View style={styles.actionIcon}>
              <Ionicons name="notifications-outline" size={20} color={PINK_DARK} />
            </View>
            <View style={styles.actionBody}>
              <Text style={styles.actionTitle}>随时接收完成提醒</Text>
              <Text style={styles.actionSub}>稍后可在「设置 - 通知」中开启或关闭</Text>
            </View>
          </View>
        ) : null}
      </View>

      <View style={styles.footer}>
        {idx > 0 ? (
          <Pressable onPress={goBack} style={styles.ghostBtn} testID="mobile-uof-back-btn">
            <Ionicons name="arrow-back" size={16} color={INK} />
            <Text style={styles.ghostBtnText}>上一步</Text>
          </Pressable>
        ) : (
          <View />
        )}
        <View style={styles.footerRight}>
          <Pressable
            onPress={() => (step === "phone" ? (onLater ?? onFinish)?.() : goNext())}
            style={styles.linkBtn}
            testID="mobile-uof-skip-btn"
          >
            <Text style={styles.linkBtnText}>{step === "phone" ? "稍后再说" : "跳过"}</Text>
          </Pressable>
          <Pressable onPress={goNext} style={styles.primaryBtn} testID="mobile-uof-next-btn">
            <Text style={styles.primaryBtnText}>{step === "phone" ? "进入工作台" : "下一步"}</Text>
            <Ionicons name="arrow-forward" size={16} color="#FFFFFF" />
          </Pressable>
        </View>
      </View>
    </View>
  );
}

export interface MobileEmptyStateCardProps {
  title: string;
  description?: string;
  primaryLabel: string;
  onPrimaryPress: () => void;
  secondaryChips?: readonly MobileEmptyStateChip[];
}

/** Action-first mobile empty state: 1 headline + 1 primary pink CTA + max 2 chips. */
export function MobileEmptyStateCard({
  title,
  description,
  primaryLabel,
  onPrimaryPress,
  secondaryChips = [],
}: MobileEmptyStateCardProps) {
  const chips = secondaryChips.slice(0, 2);
  return (
    <View style={styles.emptyCard} testID="mobile-empty-state-card">
      <View style={styles.emptyIcon}>
        <Ionicons name="sparkles-outline" size={22} color={PINK_DARK} />
      </View>
      <Text style={styles.emptyTitle}>{title}</Text>
      {description ? <Text style={styles.emptyDesc}>{description}</Text> : null}
      <Pressable onPress={onPrimaryPress} style={styles.primaryBtn} testID="mobile-empty-primary-btn">
        <Text style={styles.primaryBtnText}>{primaryLabel}</Text>
      </Pressable>
      {chips.length > 0 ? (
        <View style={styles.chipRow}>
          {chips.map((chip) => (
            <Pressable
              key={chip.id}
              onPress={chip.onPress}
              style={styles.chip}
              testID={`mobile-empty-chip-${chip.id}`}
            >
              <Text style={styles.chipText}>{chip.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    width: "100%",
    gap: 14,
  },
  stepper: {
    flexDirection: "row",
    gap: 8,
  },
  stepPill: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: BORDER,
    backgroundColor: SURFACE_ALT,
    alignItems: "center",
    justifyContent: "center",
  },
  stepPillActive: {
    borderColor: PINK,
    backgroundColor: PINK_SOFT,
  },
  stepPillDone: {
    borderColor: "#15803D",
    backgroundColor: "#DCFCE7",
  },
  stepText: {
    fontSize: 12,
    fontWeight: "700",
    color: MUTED,
  },
  stepTextActive: {
    color: PINK_DARK,
  },
  card: {
    borderRadius: 16,
    borderWidth: 1,
    borderColor: BORDER,
    backgroundColor: SURFACE,
    padding: 16,
    gap: 12,
  },
  title: {
    fontSize: 17,
    fontWeight: "800",
    color: INK,
  },
  subtitle: {
    fontSize: 13,
    lineHeight: 19,
    color: MUTED,
  },
  actionCard: {
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "rgba(226, 85, 141, 0.35)",
    backgroundColor: SURFACE_ALT,
  },
  actionIcon: {
    width: 38,
    height: 38,
    borderRadius: 12,
    backgroundColor: PINK_SOFT,
    alignItems: "center",
    justifyContent: "center",
  },
  actionBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  actionTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: INK,
  },
  actionSub: {
    fontSize: 12,
    color: MUTED,
  },
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  footerRight: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  ghostBtn: {
    minHeight: 40,
    paddingHorizontal: 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: BORDER,
    backgroundColor: SURFACE,
  },
  ghostBtnText: {
    fontSize: 13,
    fontWeight: "600",
    color: INK,
  },
  linkBtn: {
    minHeight: 40,
    paddingHorizontal: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  linkBtnText: {
    fontSize: 13,
    fontWeight: "600",
    color: MUTED,
  },
  primaryBtn: {
    minHeight: 40,
    paddingHorizontal: 18,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 999,
    backgroundColor: PINK,
  },
  primaryBtnText: {
    fontSize: 14,
    fontWeight: "700",
    color: "#FFFFFF",
  },
  emptyCard: {
    width: "100%",
    padding: 24,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: BORDER,
    backgroundColor: SURFACE,
    alignItems: "center",
    gap: 12,
  },
  emptyIcon: {
    width: 46,
    height: 46,
    borderRadius: 14,
    backgroundColor: PINK_SOFT,
    alignItems: "center",
    justifyContent: "center",
  },
  emptyTitle: {
    fontSize: 16,
    fontWeight: "800",
    color: INK,
    textAlign: "center",
  },
  emptyDesc: {
    fontSize: 13,
    lineHeight: 19,
    color: MUTED,
    textAlign: "center",
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    gap: 8,
  },
  chip: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: BORDER,
    backgroundColor: SURFACE_ALT,
    alignItems: "center",
    justifyContent: "center",
  },
  chipText: {
    fontSize: 12,
    fontWeight: "600",
    color: INK,
  },
});
