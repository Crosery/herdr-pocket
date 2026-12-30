/**
 * Skippable companion-phone discovery card for Mobile assistant onboarding completion
 * plus a tiny one-shot launch handoff into `ExperimentalAssistantHub`.
 *
 * Extracted into its own module (<= 800 lines) so `MobileAssistantOnboardingModal.tsx`
 * strictly respects its Single-File Line-Count Ratchet cap.
 */
import { memo, useEffect, useMemo, useState, type ComponentType } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useAssistantConfig } from "../lib/assistantConfig";
import { resolveAssistantDisplayName } from "../lib/mobileCompanion";
import { MOBILE_PHONE_SIGNALS, type MobilePhoneTabId } from "../lib/mobilePhoneSkins";
import { resolveMobileSinglePhoneEntrySpec } from "../lib/mobilePhoneSources";
import { useSettings } from "../lib/store";
import * as pocketMotion from "../theme/pocketMotion";
import { fonts, makePalette, type Palette } from "../theme/tokens";
import type { MobileAssistantPhoneSheetProps } from "./MobileAssistantPhoneSheet";
import { resolveRadioHudPalette } from "./experimental/MobileHudChrome";

export type MobilePhoneLaunchTab = MobilePhoneTabId;

export interface PendingMobilePhoneLaunch {
  tab: MobilePhoneLaunchTab;
  assistantId?: string;
}

type PendingMobilePhoneLaunchListener = (req: PendingMobilePhoneLaunch) => void;

let pendingMobilePhoneLaunch: PendingMobilePhoneLaunch | null = null;
const pendingMobilePhoneLaunchListeners = new Set<PendingMobilePhoneLaunchListener>();

/** Schedules one-shot companion phone open after onboarding finishes and notifies live subscribers immediately. */
export function requestPendingMobilePhoneLaunch(req: PendingMobilePhoneLaunch): void {
  const next: PendingMobilePhoneLaunch = { ...req };
  pendingMobilePhoneLaunch = next;
  for (const listener of Array.from(pendingMobilePhoneLaunchListeners)) {
    try {
      listener(next);
    } catch {
      // isolate subscriber errors
    }
  }
}

/** Subscribes to live companion-phone launch requests (fires even when `/` is already focused). */
export function subscribePendingMobilePhoneLaunch(listener: PendingMobilePhoneLaunchListener): () => void {
  pendingMobilePhoneLaunchListeners.add(listener);
  return () => {
    pendingMobilePhoneLaunchListeners.delete(listener);
  };
}

/** Non-destructive peek at any pending companion-phone launch request. */
export function peekPendingMobilePhoneLaunch(): PendingMobilePhoneLaunch | null {
  return pendingMobilePhoneLaunch ? { ...pendingMobilePhoneLaunch } : null;
}

/** Consumes any pending one-shot companion phone launch request. */
export function consumePendingMobilePhoneLaunch(): PendingMobilePhoneLaunch | null {
  const next = pendingMobilePhoneLaunch;
  pendingMobilePhoneLaunch = null;
  return next;
}

const FALLBACK_PALETTE: Palette = makePalette(false);

/**
 * Reactive fallback host mounted alongside `MobileAssistantOnboardingModal`.
 * If an active hub (e.g. `ExperimentalAssistantHub`) consumes the pending launch synchronously
 * inside its subscriber, this host yields silently with zero duplicate modal; otherwise it
 * lazily opens `MobileAssistantPhoneSheet` immediately even when `/` is already focused.
 */
export const MobileOnboardingPhoneLaunchHost = memo(function MobileOnboardingPhoneLaunchHost({
  palette,
}: {
  palette?: Palette;
} = {}) {
  const p = palette ?? FALLBACK_PALETTE;
  const customName = useSettings((s) => s.assistantCustomName);
  const cfgName = useAssistantConfig((s) => s.config?.name);
  const [activeLaunch, setActiveLaunch] = useState<PendingMobilePhoneLaunch | null>(null);
  const [SheetComp, setSheetComp] = useState<ComponentType<MobileAssistantPhoneSheetProps> | null>(null);

  useEffect(() => {
    let alive = true;
    const scheduleFallbackCheck = () => {
      const timer = setTimeout(() => {
        if (!alive) return;
        const unconsumed = consumePendingMobilePhoneLaunch();
        if (unconsumed) setActiveLaunch(unconsumed);
      }, 0);
      return timer;
    };
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    if (peekPendingMobilePhoneLaunch()) {
      timers.push(scheduleFallbackCheck());
    }
    const unsub = subscribePendingMobilePhoneLaunch(() => {
      timers.push(scheduleFallbackCheck());
    });
    return () => {
      alive = false;
      unsub();
      for (const t of timers) clearTimeout(t);
    };
  }, []);

  useEffect(() => {
    if (!activeLaunch || SheetComp) return;
    let alive = true;
    void import("./MobileAssistantPhoneSheet")
      .then((m) => {
        if (alive) setSheetComp(() => m.MobileAssistantPhoneSheet);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [activeLaunch, SheetComp]);

  if (!activeLaunch || !SheetComp) return null;
  const assistantName = resolveAssistantDisplayName(customName || cfgName || "");
  return (
    <SheetComp
      visible
      palette={p}
      assistantName={assistantName}
      initialTab={activeLaunch.tab}
      initialAssistantId={activeLaunch.assistantId}
      onDismiss={() => setActiveLaunch(null)}
    />
  );
});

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

function resolveOnboardingCardHud(palette: Pick<Palette, "dark">) {
  const radio = resolveRadioHudPalette(Boolean(palette.dark));
  return {
    cardBg: radio.surface,
    cardElevated: radio.plate,
    chipPressed: radio.platePressed,
    frameBorder: radio.border,
    specularInner: radio.specularTop,
    accentInk: radio.ink,
    mutedInk: radio.mutedInk,
    telemetryBg: radio.recessed,
    telemetryInk: radio.telemetryInk,
    amber: radio.amber,
    sky: radio.signalCyanText,
    jade: radio.signalCyan,
  };
}

export const MobileOnboardingPhoneCard = memo(function MobileOnboardingPhoneCard({
  palette: p,
  assistantName,
  disabled = false,
  onOpenPhone,
  onDismiss,
}: MobileOnboardingPhoneCardProps) {
  const reducedMotion = pocketMotion.useReducedMotionFlag();
  const hud = useMemo(() => resolveOnboardingCardHud(p), [p]);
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
              手机在哪
            </Text>
          </View>
          <Text style={{ fontFamily: fonts.body, fontSize: 11.5, lineHeight: 16.5, color: hud.mutedInk }}>
            想看看它的手机？随时点击首页顶栏手机图标即可打开，收纳{cleanName}的外部消息、联动伙伴与换壳装扮。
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
          accessibilityLabel={`知道了，去顶栏点${cleanName}的手机图标`}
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
            知道了，去顶栏点手机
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

export interface MobileSinglePhoneEntryButtonProps {
  palette: Palette;
  assistantName: string;
  assistantCount?: number;
  unreadCount?: number;
  onPress: () => void;
}

/**
 * T-05 single companion-phone entry trigger: always renders strictly ONE entry button regardless of
 * assistant count (never a stacked multi-avatar side rail); opening the phone preserves chat draft/scroll.
 */
export const MobileSinglePhoneEntryButton = memo(function MobileSinglePhoneEntryButton({
  palette: p,
  assistantName,
  assistantCount = 1,
  unreadCount = 0,
  onPress,
}: MobileSinglePhoneEntryButtonProps) {
  const reducedMotion = pocketMotion.useReducedMotionFlag();
  const spec = useMemo(
    () => resolveMobileSinglePhoneEntrySpec({ assistantName, assistantCount, unreadCount }),
    [assistantName, assistantCount, unreadCount],
  );
  return (
    <Pressable
      testID="mobile-single-phone-entry-btn"
      accessibilityRole="button"
      accessibilityLabel={spec.accessibilityLabel}
      onPress={() => {
        pocketMotion.triggerCommitHaptic?.(reducedMotion);
        onPress();
      }}
      style={({ pressed }) => [
        styles.singleEntryBtn,
        {
          backgroundColor: p.surface,
          borderColor: p.divider,
          transform: [{ scale: cardPressScale(pressed, reducedMotion, 0.96) }],
        },
      ]}
    >
      <MaterialCommunityIcons name="cellphone-message" size={16} color={p.accentText} />
      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
        {spec.label}
      </Text>
      {spec.unreadBadge ? (
        <View style={[styles.singleEntryBadge, { backgroundColor: MOBILE_PHONE_SIGNALS.orange, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
          <Text style={{ fontSize: 9, fontFamily: fonts.monoBold, color: MOBILE_PHONE_SIGNALS.orangeInk }}>{spec.unreadBadge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  singleEntryBtn: { flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 11, paddingVertical: 7, borderRadius: 999, borderWidth: 1 },
  singleEntryBadge: { minWidth: 17, height: 16, borderRadius: 5, borderWidth: 1.5, paddingHorizontal: 3.5, alignItems: "center", justifyContent: "center" },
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
