/**
 * Skippable companion-phone discovery card for Mobile assistant onboarding completion
 * plus a tiny one-shot launch handoff into `ExperimentalAssistantHub`.
 *
 * Extracted into its own module (<= 800 lines) so `MobileAssistantOnboardingModal.tsx`
 * strictly respects its Single-File Line-Count Ratchet cap.
 */
import { memo, useMemo } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as pocketMotion from "../theme/pocketMotion";
import { fonts, type Palette } from "../theme/tokens";
import {
  resolveMobileHudTokens,
  type MobilePhoneLaunchTab,
} from "./experimental/MobileAssistantPartyRail";

export interface PendingMobilePhoneLaunch {
  tab: MobilePhoneLaunchTab;
  assistantId?: string;
}

let pendingMobilePhoneLaunch: PendingMobilePhoneLaunch | null = null;

/** Schedules one-shot companion phone open after onboarding finishes. */
export function requestPendingMobilePhoneLaunch(req: PendingMobilePhoneLaunch): void {
  pendingMobilePhoneLaunch = { ...req };
}

/** Consumes any pending one-shot companion phone launch request. */
export function consumePendingMobilePhoneLaunch(): PendingMobilePhoneLaunch | null {
  const next = pendingMobilePhoneLaunch;
  pendingMobilePhoneLaunch = null;
  return next;
}

const PHONE_CAPABILITY_CHIPS: ReadonlyArray<{
  id: MobilePhoneLaunchTab;
  icon: "cellphone-message" | "account-multiple-outline" | "palette-outline";
  label: string;
  tone: "sky" | "jade" | "amber";
}> = [
  { id: "messages", icon: "cellphone-message", label: "外部消息", tone: "sky" },
  { id: "partners", icon: "account-multiple-outline", label: "协作伙伴", tone: "jade" },
  { id: "dressup", icon: "palette-outline", label: "手机装扮", tone: "amber" },
];

export interface MobileOnboardingPhoneCardProps {
  palette: Palette;
  assistantName: string;
  disabled?: boolean;
  onOpenPhone: () => void;
  onDismiss: () => void;
}

function cardPressScale(pressed: boolean, reducedMotion: boolean, pressedScale = 0.96): number {
  if (typeof pocketMotion.resolveTactilePressScale === "function") {
    return pocketMotion.resolveTactilePressScale(pressed, reducedMotion, pressedScale);
  }
  return pressed && !reducedMotion ? pressedScale : 1;
}

export const MobileOnboardingPhoneCard = memo(function MobileOnboardingPhoneCard({
  palette: p,
  assistantName,
  disabled = false,
  onOpenPhone,
  onDismiss,
}: MobileOnboardingPhoneCardProps) {
  const reducedMotion = pocketMotion.useReducedMotionFlag();
  const hud = useMemo(() => resolveMobileHudTokens(p), [p]);
  const cleanName = assistantName.trim() || "助理";

  return (
    <View
      testID="mobile-onboarding-phone-card"
      style={[
        styles.card,
        {
          backgroundColor: hud.cardBg,
          borderColor: hud.frameBorder,
        },
      ]}
    >
      <View style={[styles.specularRim, { backgroundColor: hud.specularInner }]} pointerEvents="none" />

      <View style={styles.headerRow}>
        <View style={[styles.phoneGlyph, { backgroundColor: hud.cardElevated, borderColor: hud.frameBorder }]}>
          <MaterialCommunityIcons name="cellphone-message" size={16} color={hud.accentInk} />
          <View style={[styles.liveDot, { backgroundColor: hud.jade, borderColor: hud.cardElevated }]} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <View style={styles.tagLine}>
            <View style={[styles.codeTag, { backgroundColor: hud.telemetryBg, borderColor: hud.frameBorder }]}>
              <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: hud.telemetryInk }}>
                01 · LIVE
              </Text>
            </View>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: hud.accentInk, flexShrink: 1 }}>
              看看它的手机
            </Text>
          </View>
          <Text style={{ fontFamily: fonts.body, fontSize: 11.5, lineHeight: 16.5, color: hud.mutedInk }}>
            {cleanName}有独立专属手机，收纳外部消息、联动伙伴，还能随时换壳装扮。
          </Text>
        </View>
      </View>

      <View style={styles.chipRow}>
        {PHONE_CAPABILITY_CHIPS.map((chip) => {
          const dotColor = chip.tone === "sky" ? hud.sky : chip.tone === "jade" ? hud.jade : hud.amber;
          return (
            <View
              key={chip.id}
              style={[
                styles.capChip,
                { backgroundColor: hud.cardElevated, borderColor: hud.frameBorder },
              ]}
            >
              <View style={[styles.chipDot, { backgroundColor: dotColor }]} />
              <MaterialCommunityIcons name={chip.icon} size={12.5} color={hud.mutedInk} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: hud.accentInk }}>
                {chip.label}
              </Text>
            </View>
          );
        })}
      </View>

      <View style={styles.actionRow}>
        <Pressable
          testID="mobile-onboarding-phone-open"
          accessibilityRole="button"
          accessibilityLabel={`看看${cleanName}的手机`}
          disabled={disabled}
          onPress={() => {
            pocketMotion.triggerCommitHaptic?.(reducedMotion);
            onOpenPhone();
          }}
          style={({ pressed }) => [
            styles.primaryBtn,
            {
              backgroundColor: p.primary,
              opacity: disabled ? 0.55 : 1,
              transform: [{ scale: cardPressScale(pressed, reducedMotion, 0.96) }],
            },
          ]}
        >
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.onPrimary }}>
            看看它的手机
          </Text>
          <MaterialCommunityIcons name="arrow-top-right" size={13} color={p.onPrimary} />
        </Pressable>

        <Pressable
          testID="mobile-onboarding-phone-dismiss"
          accessibilityRole="button"
          accessibilityLabel="稍后再看"
          disabled={disabled}
          onPress={() => {
            pocketMotion.triggerCommitHaptic?.(reducedMotion);
            onDismiss();
          }}
          style={({ pressed }) => [
            styles.dismissBtn,
            {
              backgroundColor: pressed ? hud.chipPressed : hud.cardElevated,
              borderColor: hud.frameBorder,
              transform: [{ scale: cardPressScale(pressed, reducedMotion, 0.97) }],
            },
          ]}
        >
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: hud.mutedInk }}>
            稍后再看
          </Text>
        </Pressable>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: 14,
    borderWidth: 1,
    padding: 12,
    gap: 10,
    overflow: "hidden",
  },
  specularRim: { position: "absolute", top: 0, left: 10, right: 10, height: 1 },
  headerRow: { flexDirection: "row", alignItems: "flex-start", gap: 10 },
  phoneGlyph: {
    width: 34,
    height: 34,
    borderRadius: 10,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  liveDot: {
    position: "absolute",
    right: -2,
    top: -2,
    width: 8,
    height: 8,
    borderRadius: 4,
    borderWidth: 1.5,
  },
  tagLine: { flexDirection: "row", alignItems: "center", gap: 6 },
  codeTag: {
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
  },
  chipRow: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  capChip: {
    height: 26,
    paddingHorizontal: 8,
    borderRadius: 8,
    borderWidth: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  chipDot: { width: 5.5, height: 5.5, borderRadius: 3 },
  actionRow: { flexDirection: "row", alignItems: "center", gap: 8 },
  primaryBtn: {
    height: 32,
    paddingHorizontal: 12,
    borderRadius: 9,
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  dismissBtn: {
    height: 32,
    paddingHorizontal: 11,
    borderRadius: 9,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
});
