/**
 * Mobile Phone OS Tab 4 — 「装扮」 (Borderless Dynamic Live Framing Stage + Physical Specimen
 * Slice Carousel Dress-Up Studio).
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Image, Pressable, ScrollView, StyleSheet, View, type ImageSourcePropType } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { MOBILE_LIVE_AVATAR_ASSETS } from "../lib/liveAvatarPresets";
import {
  MOBILE_PHONE_CHARMS,
  MOBILE_PHONE_FINISHES,
  MOBILE_PHONE_SIGNALS,
  MOBILE_PHONE_SKINS,
  MOBILE_PHONE_WALLPAPERS,
  STANDARD_MOBILE_PHONE_SKIN_ID,
  resolveMobilePhoneAppearance,
  resolveMobilePhoneEffectivePalette,
  useMobilePhoneSkins,
  type MobilePhoneCharm,
  type MobilePhoneCharmId,
  type MobilePhoneFinish,
  type MobilePhoneFrameFinish,
  type MobilePhoneSkin,
  type MobilePhoneSkinPalette,
  type MobilePhoneWallpaper,
  type MobilePhoneWallpaperId,
} from "../lib/mobilePhoneSkins";
import { useSettings } from "../lib/store";
import { resolveMobileSyncedTeaSelfAvatar } from "../lib/teaHouseHelpers";
import { resolveTactilePressScale, triggerCommitHaptic } from "../theme/pocketMotion";
import { fonts } from "../theme/tokens";
import { resolveMobileCompanionStaticPoster } from "./MobileLivingCompanion";

type DressUpModuleTab = "suit" | "wallpaper" | "finish" | "charm";

export interface MobilePhoneSkinShowcaseProps {
  assistantId: string;
  assistantName: string;
  isDark: boolean;
  reducedMotion: boolean;
  onStatusToast?: (msg: string) => void;
}

export function MobilePhoneWallpaperBackdrop({
  wallpaper,
  skin,
  subtle = false,
}: {
  wallpaper: MobilePhoneWallpaper;
  skin: MobilePhoneSkinPalette;
  subtle?: boolean;
}) {
  if (wallpaper.patternKind === "clean-matte") {
    return subtle ? null : (
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: "hidden" }]}>
        <View style={[styles.matteGlint, { backgroundColor: skin.sheen }]} />
      </View>
    );
  }
  const opacityScale = subtle ? 0.52 : 1;
  if (wallpaper.patternKind === "corner-frame") {
    return (
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: subtle ? 0.45 : 0.92 }]}>
        <View style={[styles.cornerMark, { top: subtle ? 44 : 8, left: 8, borderColor: skin.accentRing }]} />
        <View style={[styles.cornerMark, { top: subtle ? 44 : 8, right: 8, borderColor: skin.accentRing, transform: [{ rotate: "90deg" }] }]} />
        <View style={[styles.cornerMark, { bottom: subtle ? 62 : 8, left: 8, borderColor: skin.accentRing, transform: [{ rotate: "-90deg" }] }]} />
        <View style={[styles.cornerMark, { bottom: subtle ? 62 : 8, right: 8, borderColor: skin.accentRing, transform: [{ rotate: "180deg" }] }]} />
      </View>
    );
  }
  if (wallpaper.patternKind === "diagonal-stripe") {
    return (
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { overflow: "hidden", opacity: 0.2 * opacityScale }]}>
        {[0, 1, 2, 3, 4].map((i) => (
          <View key={i} style={{ position: "absolute", top: (subtle ? 36 : -14) + i * (subtle ? 96 : 30), left: -36, right: -36, height: subtle ? 10 : 7, backgroundColor: skin.accentRing, transform: [{ rotate: "-20deg" }] }} />
        ))}
      </View>
    );
  }
  if (wallpaper.patternKind === "star-dots") {
    const pts = [
      { top: subtle ? 88 : 16, left: 16 },
      { top: subtle ? 148 : 34, right: 18 },
      { top: subtle ? 216 : 64, left: 42 },
      { top: subtle ? 284 : 86, right: 32 },
      { bottom: subtle ? 110 : 28, left: 22 },
      { bottom: subtle ? 78 : 14, right: 44 },
    ];
    return (
      <View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: 0.38 * opacityScale }]}>
        {pts.map((pos, idx) => (
          <View key={idx} style={[{ position: "absolute", width: idx % 2 === 0 ? 5 : 3.5, height: idx % 2 === 0 ? 5 : 3.5, borderRadius: 1, backgroundColor: skin.accentRing, transform: [{ rotate: "45deg" }] }, pos]} />
        ))}
      </View>
    );
  }
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: 0.18 * opacityScale }]}>
      {(subtle ? [96, 180, 264, 348, 432] : [20, 44, 68, 92, 116]).map((y) => (
        <View key={`h${y}`} style={{ position: "absolute", left: 0, right: 0, top: y, height: 1, backgroundColor: skin.accentRing }} />
      ))}
      {(subtle ? [76, 152, 228, 304] : [24, 52, 80, 108]).map((x) => (
        <View key={`v${x}`} style={{ position: "absolute", top: subtle ? 42 : 0, bottom: subtle ? 58 : 0, left: x, width: 1, backgroundColor: skin.accentRing }} />
      ))}
    </View>
  );
}

function SpecimenCard({
  testID,
  selected,
  committed = false,
  code,
  name,
  subtitle,
  badgeText,
  badgeColor,
  pal,
  reducedMotion,
  onPress,
  visual,
}: {
  testID: string;
  selected: boolean;
  committed?: boolean;
  code: string;
  name: string;
  subtitle: string;
  badgeText?: string;
  badgeColor?: string;
  pal: MobilePhoneSkinPalette;
  reducedMotion: boolean;
  onPress: () => void;
  visual: ReactNode;
}) {
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      style={({ pressed }) => [
        styles.specimenCard,
        {
          backgroundColor: selected ? pal.screen : pal.surfaceSoft,
          borderColor: selected ? pal.online : pal.line,
          borderWidth: selected ? 1.5 : 1,
          transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, 0.96) }],
        },
      ]}
    >
      {visual}
      <View style={styles.specimenMeta}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          {code ? <Text style={{ fontFamily: fonts.monoBold, fontSize: 9.5, color: pal.muted }}>{code}</Text> : <View />}
          {badgeText ? <Text style={{ fontFamily: fonts.bodyBold, fontSize: 9.5, color: badgeColor ?? pal.muted }}>{badgeText}</Text> : null}
        </View>
        <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: pal.ink }}>{name}</Text>
        <Text numberOfLines={1} style={{ fontSize: 10, color: pal.muted }}>{subtitle}</Text>
      </View>
      {committed ? (
        <View testID={`${testID}-committed-seal`} style={[styles.activeSeal, { backgroundColor: pal.online, borderColor: pal.screen }]}>
          <MaterialCommunityIcons name="check" size={11} color="#FFFFFF" />
        </View>
      ) : selected ? (
        <View testID={`${testID}-preview-pill`} style={[styles.previewPill, { backgroundColor: pal.surfaceSoft, borderColor: pal.line }]}>
          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 9, color: pal.ink }}>预览中</Text>
        </View>
      ) : null}
    </Pressable>
  );
}

function MiniPhoneModel({
  skinDef,
  finish,
  isFactoryDefault = false,
  dark,
  wallpaper,
  charm,
  assistantName,
  portraitSource,
  pingActive,
  compact = false,
}: {
  skinDef: MobilePhoneSkin;
  finish: MobilePhoneFinish;
  isFactoryDefault?: boolean;
  dark: boolean;
  wallpaper: MobilePhoneWallpaper;
  charm: MobilePhoneCharm;
  assistantName: string;
  portraitSource: ImageSourcePropType | null;
  pingActive: boolean;
  compact?: boolean;
}) {
  const pal = resolveMobilePhoneEffectivePalette({ skin: skinDef, finish, isFactoryDefault }, dark);
  return (
    <View style={[styles.miniShell, { width: compact ? 98 : 134, height: compact ? 148 : 186, backgroundColor: pal.shell, borderColor: pal.bezel, borderBottomColor: pal.hardShadow, borderRightColor: pal.hardShadow }]}>
      <View style={[styles.miniScreen, { backgroundColor: pal.screen, borderColor: pal.line }]}>
        <MobilePhoneWallpaperBackdrop wallpaper={wallpaper} skin={pal} />
        <View style={[styles.miniIsland, { backgroundColor: pal.islandBg, width: pingActive && !compact ? 96 : compact ? 32 : 50, paddingHorizontal: pingActive && !compact ? 6 : 0 }]}>
          {pingActive && !compact ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: MOBILE_PHONE_SIGNALS.lime }} />
              <Text numberOfLines={1} style={{ fontSize: 8, fontFamily: fonts.bodyBold, color: "#FFFFFF" }}>电台新来信 · 刚刚</Text>
            </View>
          ) : null}
        </View>
        <View style={[styles.miniHeader, { borderBottomColor: pal.line }]}>
          <View style={[styles.miniAvatar, { borderColor: pal.frameBorder, backgroundColor: "#FFFFFF" }]}>
            {portraitSource ? <Image source={portraitSource} resizeMode="cover" fadeDuration={0} style={{ width: 16, height: 16, borderRadius: 5 }} /> : <Text style={{ fontSize: 9, fontFamily: fonts.bodyBold, color: pal.online }}>{assistantName.slice(0, 1)}</Text>}
          </View>
          <Text numberOfLines={1} style={{ flex: 1, fontSize: compact ? 8 : 9.5, fontFamily: fonts.bodyBold, color: pal.ink }}>{assistantName}</Text>
          <View style={{ width: 6, height: 6, borderRadius: 1, backgroundColor: pal.online }} />
        </View>
        <View style={{ flex: 1, padding: 6, gap: 5, justifyContent: "center" }}>
          <View style={[styles.miniBubble, { alignSelf: "flex-start", backgroundColor: pal.bubbleExt, borderColor: pal.line }]}>
            <Text numberOfLines={1} style={{ fontSize: compact ? 7 : 8.5, color: pal.ink }}>新版本已就绪</Text>
          </View>
          <View style={[styles.miniBubble, { alignSelf: "flex-end", backgroundColor: pal.bubbleAsst, borderColor: pal.frameBorder }]}>
            <Text numberOfLines={1} style={{ fontSize: compact ? 7 : 8.5, fontFamily: fonts.bodyBold, color: pal.bubbleAsstInk }}>收到，立刻同步</Text>
          </View>
          {!compact ? (
            <View style={[styles.miniBubble, { alignSelf: "flex-end", backgroundColor: pal.bubbleOwner, borderColor: pal.frameBorder }]}>
              <Text numberOfLines={1} style={{ fontSize: 8, color: pal.bubbleOwnerInk }}>保持实时联络</Text>
            </View>
          ) : null}
        </View>
        <View style={[styles.miniHomeBar, { backgroundColor: pal.muted }]} />
      </View>
      {!compact && charm.id !== "none" ? (
        <View style={[styles.charmTag, { backgroundColor: MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
          <MaterialCommunityIcons name={charm.icon} size={11} color={MOBILE_PHONE_SIGNALS.limeInk} />
        </View>
      ) : null}
    </View>
  );
}

export const MobilePhoneSkinShowcase = memo(function MobilePhoneSkinShowcase({
  assistantId,
  assistantName,
  isDark,
  reducedMotion,
  onStatusToast,
}: MobilePhoneSkinShowcaseProps) {
  const skinState = useMobilePhoneSkins((s) => s);
  const companionId = useSettings((s) => s.companionId);
  const lastBuiltInCompanionId = useSettings((s) => s.lastBuiltInCompanionId);
  const liveAvatarDiyEnabled = useSettings((s) => s.liveAvatarDiyEnabled);
  const liveAvatarRig = useSettings((s) => s.liveAvatarRig);

  const [moduleTab, setModuleTab] = useState<DressUpModuleTab>("suit");
  const [previewDark, setPreviewDark] = useState(isDark);
  const [pingActive, setPingActive] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const pingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => { setPreviewDark(isDark); }, [isDark]);
  useEffect(() => () => {
    if (pingTimerRef.current) clearTimeout(pingTimerRef.current);
    useMobilePhoneSkins.getState().cancelTryOn();
  }, []);

  const appearance = useMemo(() => resolveMobilePhoneAppearance(assistantId, skinState), [assistantId, skinState]);
  const committedAppearance = useMemo(
    () => resolveMobilePhoneAppearance(assistantId, { ...skinState, tryOnTargetAssistantId: null }),
    [assistantId, skinState],
  );
  const activePal = useMemo(() => resolveMobilePhoneEffectivePalette(appearance, isDark), [appearance, isDark]);
  const stagePal = useMemo(() => resolveMobilePhoneEffectivePalette(appearance, previewDark), [appearance, previewDark]);
  const det = (pressed: boolean, scale = 0.96) => ({ transform: [{ scale: resolveTactilePressScale(pressed, reducedMotion, scale) }] });

  const portraitSource = useMemo<ImageSourcePropType | null>(() => {
    if (assistantId !== "main") return null;
    const synced = resolveMobileSyncedTeaSelfAvatar({ companionId, lastBuiltInCompanionId, liveAvatarDiyEnabled, liveAvatarRig });
    if (synced.sourceKind === "custom" && synced.customDataUrl) return { uri: synced.customDataUrl };
    if (synced.sourceKind === "live-diy" && synced.liveAssetPath) return MOBILE_LIVE_AVATAR_ASSETS[synced.liveAssetPath] ?? resolveMobileCompanionStaticPoster(synced.builtInId, "idle");
    return resolveMobileCompanionStaticPoster(synced.builtInId, "idle");
  }, [assistantId, companionId, lastBuiltInCompanionId, liveAvatarDiyEnabled, liveAvatarRig]);

  const emitFeedback = (msg: string) => { setFeedback(msg); onStatusToast?.(msg); };
  const triggerSimulatedPing = () => {
    triggerCommitHaptic(reducedMotion);
    setPingActive(true);
    if (pingTimerRef.current) clearTimeout(pingTimerRef.current);
    pingTimerRef.current = setTimeout(() => setPingActive(false), 3000);
  };
  const applyPatch = (patch: { skinId?: string; wallpaperId?: MobilePhoneWallpaperId; finishId?: MobilePhoneFrameFinish; charmId?: MobilePhoneCharmId }) => {
    triggerCommitHaptic(reducedMotion);
    if (skinState.tryOnTargetAssistantId === assistantId) skinState.updateTryOn(patch);
    else skinState.startTryOn(assistantId, patch);
  };
  const ensureTryOnThenCommit = async (scope: "assistant" | "global") => {
    triggerCommitHaptic(reducedMotion);
    const cur = useMobilePhoneSkins.getState();
    if (cur.tryOnTargetAssistantId !== assistantId) {
      if (appearance.isFactoryDefault) {
        emitFeedback("当前为原生默认外观，请先选择一套外观再应用");
        return;
      }
      emitFeedback("当前外观未变更");
      return;
    }
    const chosenName = appearance.isFactoryDefault ? "原生默认" : appearance.skin.name;
    const saved = await useMobilePhoneSkins.getState().commitTryOn(scope);
    emitFeedback(
      saved
        ? (scope === "assistant" ? `已为「${assistantName}」应用「${chosenName}」` : `已将「${chosenName}」设为默认外观`)
        : "仅本次生效，本地存储写入失败，重启后将恢复原外观",
    );
  };

  const stageHeading = appearance.isFactoryDefault
    ? "原生默认"
    : moduleTab === "suit"
      ? `${appearance.skin.name} · ${appearance.finish.name}`
      : moduleTab === "wallpaper"
        ? `${appearance.wallpaper.name} · 底纹`
        : moduleTab === "finish"
          ? `${appearance.finish.name} · 机壳`
          : `${appearance.charm.name} · 挂件`;

  return (
    <ScrollView testID="phone-dressup-studio" style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 10, gap: 9 }}>
      <View style={[styles.liveStage, { backgroundColor: stagePal.surfaceSoft, borderBottomColor: activePal.line }]}>
        <View style={styles.stageTop}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: stagePal.ink }}>{stageHeading}</Text>
            <Text numberOfLines={1} style={{ fontSize: 10.5, color: stagePal.muted }}>
              {appearance.isHoldingOriginal ? "按住对比原外观中" : appearance.isTryingOn ? `预览中 · 仅作用于 ${assistantName}` : appearance.isFactoryDefault ? "简洁通透的系统默认外观，点选下方样式才预览" : appearance.skin.tagline}
            </Text>
          </View>
        </View>

        {moduleTab === "suit" ? (
          <View style={styles.dualStagePhones}>
            <Pressable testID="phone-dressup-flip-theme-btn" accessibilityRole="button" accessibilityLabel="点击翻转明暗预览视角" onPress={() => { triggerCommitHaptic(reducedMotion); setPreviewDark((v) => !v); }} style={styles.backPhoneWrap}>
              <MiniPhoneModel skinDef={appearance.skin} finish={appearance.finish} isFactoryDefault={appearance.isFactoryDefault} dark={!previewDark} wallpaper={appearance.wallpaper} charm={appearance.charm} assistantName={assistantName} portraitSource={portraitSource} pingActive={false} compact />
            </Pressable>
            <View style={styles.frontPhoneWrap}>
              <MiniPhoneModel skinDef={appearance.skin} finish={appearance.finish} isFactoryDefault={appearance.isFactoryDefault} dark={previewDark} wallpaper={appearance.wallpaper} charm={appearance.charm} assistantName={assistantName} portraitSource={portraitSource} pingActive={pingActive} />
            </View>
          </View>
        ) : moduleTab === "wallpaper" ? (
          <View style={[styles.macroCanvas, { backgroundColor: stagePal.screen, borderColor: stagePal.line }]}>
            {!appearance.isFactoryDefault ? <MobilePhoneWallpaperBackdrop wallpaper={appearance.wallpaper} skin={stagePal} /> : null}
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: stagePal.muted, alignSelf: "flex-start" }}>{appearance.isFactoryDefault ? "原生默认" : appearance.wallpaper.name}</Text>
            <View style={{ flex: 1, justifyContent: "center", gap: 8, width: "100%" }}>
              <View style={[styles.macroBubble, { alignSelf: "flex-start", backgroundColor: stagePal.bubbleExt, borderColor: stagePal.line }]}>
                <Text style={{ fontSize: 11.5, color: stagePal.ink }}>底纹低噪排布，确保消息对比清晰可读</Text>
              </View>
              <View style={[styles.macroBubble, { alignSelf: "flex-end", backgroundColor: stagePal.bubbleAsst, borderColor: stagePal.frameBorder }]}>
                <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: stagePal.bubbleAsstInk }}>
                  {pingActive ? "收到模拟电台回执 · 状态良好" : `${assistantName}：这个壁纸很舒服`}
                </Text>
              </View>
            </View>
          </View>
        ) : moduleTab === "finish" ? (
          <View style={[styles.macroCanvas, { backgroundColor: stagePal.screen, borderColor: stagePal.line, alignItems: "flex-start", justifyContent: "center" }]}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: stagePal.muted }}>{appearance.finish.name}</Text>
            <View style={styles.bevelStageWrap}>
              <View style={[styles.bevelCornerOuter, { backgroundColor: previewDark ? appearance.finish.darkShell : appearance.finish.lightShell, borderColor: previewDark ? appearance.finish.darkBezel : appearance.finish.lightBezel }]}>
                <View style={[styles.bevelSheenSlash, { backgroundColor: previewDark ? appearance.finish.darkSheen : appearance.finish.lightSheen }]} />
                <View style={[styles.bevelSideKey, { backgroundColor: previewDark ? appearance.finish.darkBezel : appearance.finish.lightBezel }]} />
                <View style={[styles.bevelScreenLip, { backgroundColor: stagePal.screen, borderColor: stagePal.line }]}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: stagePal.ink }}>{appearance.finish.name}</Text>
                  <Text style={{ fontSize: 10.5, color: stagePal.muted }}>{appearance.finish.tagline}</Text>
                </View>
              </View>
            </View>
          </View>
        ) : (
          <View style={[styles.macroCanvas, { backgroundColor: stagePal.screen, borderColor: stagePal.line, alignItems: "center", justifyContent: "center" }]}>
            <View style={styles.charmMacroCenter}>
              <View style={[styles.charmLugRing, { borderColor: stagePal.line, backgroundColor: stagePal.surfaceSoft }]} />
              <View style={[styles.charmMacroPlate, { backgroundColor: stagePal.surfaceSoft, borderColor: stagePal.line }]}>
                <MaterialCommunityIcons name={appearance.charm.icon} size={28} color={appearance.charm.id === "none" ? stagePal.muted : stagePal.online} />
              </View>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: stagePal.ink }}>{appearance.charm.name}</Text>
              <Text style={{ fontSize: 10.5, color: stagePal.muted }}>{appearance.charm.tagline}</Text>
            </View>
          </View>
        )}

        <View style={styles.stageControls}>
          <Pressable onPress={() => { triggerCommitHaptic(reducedMotion); setPreviewDark((v) => !v); }} style={({ pressed }) => [styles.ctrlBlade, { backgroundColor: activePal.screen, borderColor: activePal.line }, det(pressed)]}>
            <MaterialCommunityIcons name="theme-light-dark" size={13} color={activePal.ink} />
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: activePal.ink }}>明/暗</Text>
          </Pressable>
          <Pressable testID="phone-dressup-hold-original-btn" disabled={!appearance.isTryingOn} onPressIn={() => skinState.setTryOnHoldOriginal(true)} onPressOut={() => skinState.setTryOnHoldOriginal(false)} style={[styles.ctrlBlade, { backgroundColor: appearance.isHoldingOriginal ? activePal.onlineSoft : activePal.screen, borderColor: activePal.line, opacity: appearance.isTryingOn ? 1 : 0.45 }]}>
            <MaterialCommunityIcons name="compare-horizontal" size={13} color={activePal.ink} />
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: activePal.ink }}>按住看原样</Text>
          </Pressable>
          <Pressable testID="phone-dressup-sim-ping-btn" onPress={triggerSimulatedPing} style={({ pressed }) => [styles.ctrlBlade, { backgroundColor: pingActive ? activePal.onlineSoft : activePal.screen, borderColor: activePal.line }, det(pressed)]}>
            <MaterialCommunityIcons name="bell-ring-outline" size={13} color={activePal.ink} />
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: activePal.ink }}>模拟来信</Text>
          </Pressable>
        </View>
      </View>

      <View style={{ paddingHorizontal: 10, gap: 9 }}>
        {/* 4-Module Bar: 套装 | 壁纸 | 材质 | 挂件 */}
        <View style={[styles.segTrack, { backgroundColor: activePal.surfaceSoft, borderColor: activePal.line }]}>
          {(
            [
              { id: "suit", label: "套装", icon: "cellphone-cog" },
              { id: "wallpaper", label: "壁纸", icon: "grid" },
              { id: "finish", label: "材质", icon: "layers-outline" },
              { id: "charm", label: "挂件", icon: "star-four-points-outline" },
            ] as const
          ).map((tab) => {
            const active = moduleTab === tab.id;
            return (
              <Pressable key={tab.id} testID={`phone-dressup-tab-${tab.id}`} onPress={() => { triggerCommitHaptic(reducedMotion); setModuleTab(tab.id); }} style={({ pressed }) => [styles.segBlade, { backgroundColor: active ? activePal.screen : "transparent", borderColor: active ? activePal.line : "transparent" }, det(pressed)]}>
                <MaterialCommunityIcons name={tab.icon} size={13} color={active ? activePal.ink : activePal.muted} />
                <Text style={{ fontFamily: active ? fonts.bodyBold : fonts.bodySemi, fontSize: 11.5, color: active ? activePal.ink : activePal.muted }}>{tab.label}</Text>
              </Pressable>
            );
          })}
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.carouselInner}>
          {moduleTab === "suit"
            ? [
                <SpecimenCard
                  key="standard"
                  testID="phone-dressup-skin-standard"
                  selected={appearance.isFactoryDefault}
                  committed={committedAppearance.isFactoryDefault}
                  code=""
                  name="原生默认"
                  subtitle="系统原生样式"
                  badgeText={committedAppearance.isFactoryDefault ? "当前" : (skinState.perAssistantSkinId[assistantId] === STANDARD_MOBILE_PHONE_SKIN_ID ? "此助理" : (!skinState.globalSkinChosen ? "默认" : undefined))}
                  badgeColor={activePal.muted}
                  pal={activePal}
                  reducedMotion={reducedMotion}
                  onPress={() => applyPatch({ skinId: STANDARD_MOBILE_PHONE_SKIN_ID })}
                  visual={
                    <View style={[styles.specimenVisual, { backgroundColor: previewDark ? "#1C1C1F" : "#FFFFFF", borderColor: previewDark ? "#3F3F46" : "#E4E4E7" }]}>
                      <View style={[styles.specimenMiniScreen, { backgroundColor: previewDark ? "#141417" : "#FAFAFB", borderColor: previewDark ? "#27272A" : "#E4E4E7" }]} />
                    </View>
                  }
                />,
                ...MOBILE_PHONE_SKINS.map((s) => {
                  const pPreview = previewDark ? s.dark : s.light;
                  const isOverride = skinState.perAssistantSkinId[assistantId] === s.id;
                  const isGlobal = skinState.globalSkinChosen && skinState.globalSkinId === s.id;
                  const isCommitted = !committedAppearance.isFactoryDefault && committedAppearance.skin.id === s.id;
                  return (
                    <SpecimenCard
                      key={s.id}
                      testID={`phone-dressup-skin-${s.id}`}
                      selected={!appearance.isFactoryDefault && appearance.skin.id === s.id}
                      committed={isCommitted}
                      code=""
                      name={s.name}
                      subtitle={s.frameFinishLabel}
                      badgeText={isCommitted ? "当前" : isOverride ? "此助理" : isGlobal ? "默认" : undefined}
                      badgeColor={isCommitted ? activePal.online : activePal.muted}
                      pal={activePal}
                      reducedMotion={reducedMotion}
                      onPress={() => applyPatch({ skinId: s.id })}
                      visual={
                        <View style={[styles.specimenVisual, { backgroundColor: pPreview.shell, borderColor: pPreview.bezel }]}>
                          <View style={[styles.specimenMiniScreen, { backgroundColor: pPreview.screen, borderColor: pPreview.line }]} />
                        </View>
                      }
                    />
                  );
                }),
              ]
            : moduleTab === "wallpaper"
              ? MOBILE_PHONE_WALLPAPERS.map((wp) => (
                  <SpecimenCard
                    key={wp.id}
                    testID={`phone-dressup-wallpaper-${wp.id}`}
                    selected={appearance.wallpaper.id === wp.id}
                    code={wp.code}
                    name={wp.name}
                    subtitle={wp.tagline}
                    pal={activePal}
                    reducedMotion={reducedMotion}
                    onPress={() => applyPatch({ wallpaperId: wp.id })}
                    visual={
                      <View style={[styles.specimenVisual, { backgroundColor: stagePal.screen, borderColor: stagePal.line }]}>
                        <MobilePhoneWallpaperBackdrop wallpaper={wp} skin={stagePal} />
                        <Text pointerEvents="none" style={[styles.specimenSerial, { color: stagePal.watermark }]}>{wp.code}</Text>
                      </View>
                    }
                  />
                ))
              : moduleTab === "finish"
                ? MOBILE_PHONE_FINISHES.map((fm) => {
                    const shell = previewDark ? fm.darkShell : fm.lightShell;
                    const bezel = previewDark ? fm.darkBezel : fm.lightBezel;
                    const sheen = previewDark ? fm.darkSheen : fm.lightSheen;
                    return (
                      <SpecimenCard
                        key={fm.id}
                        testID={`phone-dressup-finish-${fm.id}`}
                        selected={appearance.finish.id === fm.id}
                        code={fm.code}
                        name={fm.name}
                        subtitle={fm.tagline}
                        pal={activePal}
                        reducedMotion={reducedMotion}
                        onPress={() => applyPatch({ finishId: fm.id })}
                        visual={
                          <View style={[styles.specimenVisual, { backgroundColor: shell, borderColor: bezel, borderWidth: 2 }]}>
                            <View style={[styles.finishSheenStrip, { backgroundColor: sheen }]} />
                            <View style={[styles.finishRimDot, { backgroundColor: bezel }]} />
                            <Text pointerEvents="none" style={[styles.specimenSerial, { color: previewDark ? "rgba(241,246,237,0.16)" : "rgba(16,38,41,0.14)" }]}>{fm.code}</Text>
                          </View>
                        }
                      />
                    );
                  })
                : MOBILE_PHONE_CHARMS.map((ch) => (
                    <SpecimenCard
                      key={ch.id}
                      testID={`phone-dressup-charm-${ch.id}`}
                      selected={appearance.charm.id === ch.id}
                      code={ch.code}
                      name={ch.name}
                      subtitle={ch.tagline}
                      pal={activePal}
                      reducedMotion={reducedMotion}
                      onPress={() => applyPatch({ charmId: ch.id })}
                      visual={
                        <View style={[styles.specimenVisual, { backgroundColor: stagePal.surfaceSoft, borderColor: stagePal.line, alignItems: "center", justifyContent: "center" }]}>
                          <View style={[styles.charmGlyphPlate, { backgroundColor: ch.id === "none" ? stagePal.screen : MOBILE_PHONE_SIGNALS.lime, borderColor: MOBILE_PHONE_SIGNALS.petrolInk }]}>
                            <MaterialCommunityIcons name={ch.icon} size={20} color={ch.id === "none" ? stagePal.muted : MOBILE_PHONE_SIGNALS.limeInk} />
                          </View>
                          <Text pointerEvents="none" style={[styles.specimenSerial, { color: stagePal.watermark }]}>{ch.code}</Text>
                        </View>
                      }
                    />
                  ))}
        </ScrollView>

        {feedback ? (
          <View style={[styles.feedbackBar, { backgroundColor: activePal.onlineSoft, borderColor: activePal.frameBorder }]}>
            <Text style={{ fontSize: 11, fontFamily: fonts.bodyBold, color: activePal.online }}>{feedback}</Text>
          </View>
        ) : null}

        {/* Single-Row Commit Footer */}
        <View style={styles.commitFooter}>
          {appearance.isTryingOn ? (
            <Pressable testID="phone-dressup-cancel-tryon" onPress={() => { triggerCommitHaptic(reducedMotion); skinState.cancelTryOn(); emitFeedback("已取消试穿预览"); }} style={[styles.footerBtn, { backgroundColor: activePal.screen, borderColor: activePal.line }]}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: activePal.muted }}>取消</Text>
            </Pressable>
          ) : null}
          {appearance.hasOverride ? (
            <Pressable testID="phone-dressup-reset-follow" onPress={async () => { triggerCommitHaptic(reducedMotion); const saved = await skinState.clearAssistantSkin(assistantId); emitFeedback(saved ? `已恢复「${assistantName}」跟随默认` : "仅本次生效，本地存储写入失败，重启后将恢复原设置"); }} style={[styles.footerBtn, { backgroundColor: activePal.surfaceSoft, borderColor: activePal.frameBorder }]}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: activePal.ink }}>恢复跟随</Text>
            </Pressable>
          ) : null}
          <Pressable testID="phone-dressup-commit-assistant" onPress={() => void ensureTryOnThenCommit("assistant")} style={({ pressed }) => [styles.footerPrimary, { backgroundColor: activePal.online, borderColor: activePal.online }, det(pressed)]}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: "#FFFFFF" }}>仅此助理</Text>
          </Pressable>
          <Pressable testID="phone-dressup-commit-global" onPress={() => void ensureTryOnThenCommit("global")} style={({ pressed }) => [styles.footerBtn, { backgroundColor: activePal.screen, borderColor: activePal.line }, det(pressed)]}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: activePal.ink }}>设为默认</Text>
          </Pressable>
        </View>
      </View>
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  liveStage: { paddingHorizontal: 10, paddingTop: 10, paddingBottom: 10, borderBottomWidth: 1, gap: 9, overflow: "hidden", position: "relative" },
  reticleCorner: { position: "absolute", width: 10, height: 10, borderTopWidth: 2, borderLeftWidth: 2 },
  stageWatermark: { position: "absolute", right: 10, bottom: 34, fontFamily: fonts.monoBold, fontSize: 46, lineHeight: 48 },
  stageTop: { flexDirection: "row", alignItems: "center", gap: 8 },
  codeBadge: { paddingHorizontal: 7, paddingVertical: 2.5, borderRadius: 6, borderWidth: 1.5 },
  dualStagePhones: { height: 196, alignItems: "center", justifyContent: "center", flexDirection: "row" },
  backPhoneWrap: { position: "absolute", right: 16, top: 22, transform: [{ rotate: "8deg" }] },
  frontPhoneWrap: { transform: [{ translateX: -20 }, { rotate: "-2deg" }], zIndex: 2 },
  miniShell: { borderRadius: 18, borderWidth: 2, borderBottomWidth: 4, borderRightWidth: 3.5, padding: 4, overflow: "visible" },
  miniScreen: { flex: 1, borderRadius: 13, borderWidth: 1, overflow: "hidden", alignItems: "center" },
  miniIsland: { height: 13, borderRadius: 6.5, marginTop: 4, alignItems: "center", justifyContent: "center" },
  miniHeader: { width: "100%", flexDirection: "row", alignItems: "center", gap: 5, paddingHorizontal: 6, paddingVertical: 4, borderBottomWidth: 1 },
  miniAvatar: { width: 18, height: 18, borderRadius: 6, borderWidth: 1.5, alignItems: "center", justifyContent: "center", overflow: "hidden" },
  miniBubble: { maxWidth: "88%", paddingHorizontal: 6, paddingVertical: 3.5, borderRadius: 6, borderWidth: 1 },
  miniHomeBar: { width: 32, height: 3, borderRadius: 2, marginBottom: 4, opacity: 0.45 },
  charmTag: { position: "absolute", right: -8, top: 26, width: 22, height: 22, borderRadius: 6, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  cornerMark: { position: "absolute", width: 9, height: 9, borderTopWidth: 1.5, borderLeftWidth: 1.5 },
  matteGlint: { position: "absolute", top: -20, left: -10, width: "130%", height: 26, transform: [{ rotate: "-18deg" }], opacity: 0.45 },
  macroCanvas: { height: 196, borderRadius: 12, borderWidth: 1.5, padding: 12, overflow: "hidden", position: "relative" },
  macroBubble: { maxWidth: "86%", paddingHorizontal: 10, paddingVertical: 7, borderRadius: 9, borderWidth: 1.5 },
  bevelStageWrap: { flex: 1, width: "100%", alignItems: "center", justifyContent: "center" },
  bevelCornerOuter: { width: 204, height: 126, borderRadius: 24, borderWidth: 3.5, padding: 10, overflow: "hidden", position: "relative" },
  bevelSheenSlash: { position: "absolute", top: -18, left: 26, width: 42, height: 180, transform: [{ rotate: "24deg" }] },
  bevelSideKey: { position: "absolute", right: -2, top: 28, width: 5, height: 34, borderRadius: 2 },
  bevelScreenLip: { flex: 1, borderRadius: 14, borderWidth: 1.5, padding: 10, justifyContent: "center", gap: 4 },
  reticleH: { position: "absolute", left: 16, right: 16, height: 1, opacity: 0.6 },
  reticleV: { position: "absolute", top: 16, bottom: 16, width: 1, opacity: 0.6 },
  reticleCircle: { position: "absolute", width: 112, height: 112, borderRadius: 56, borderWidth: 1.5, borderStyle: "dashed" },
  charmMacroCenter: { alignItems: "center", gap: 6 },
  charmLugRing: { width: 18, height: 12, borderRadius: 6, borderWidth: 2, marginBottom: -8, zIndex: 2 },
  charmMacroPlate: { width: 54, height: 54, borderRadius: 14, borderWidth: 2, borderBottomWidth: 4, borderRightWidth: 4, alignItems: "center", justifyContent: "center" },
  stageControls: { flexDirection: "row", gap: 6, justifyContent: "center" },
  ctrlBlade: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 10, paddingVertical: 5.5, borderRadius: 8, borderWidth: 1 },
  segTrack: { flexDirection: "row", padding: 3, borderRadius: 11, borderWidth: 1, gap: 4 },
  segBlade: { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, paddingVertical: 6.5, borderRadius: 8, borderWidth: 1 },
  carouselInner: { gap: 8, paddingVertical: 2, paddingRight: 4 },
  specimenCard: { width: 114, borderRadius: 12, borderWidth: 1, overflow: "hidden", position: "relative" },
  specimenVisual: { height: 64, padding: 6, borderBottomWidth: 1, overflow: "hidden", position: "relative" },
  specimenMiniScreen: { flex: 1, borderRadius: 7, borderWidth: 1, padding: 5, justifyContent: "center", gap: 3 },
  specimenSerial: { position: "absolute", right: 4, bottom: -2, fontFamily: fonts.monoBold, fontSize: 18 },
  specimenMeta: { padding: 7, gap: 1.5 },
  finishSheenStrip: { position: "absolute", top: -10, left: 20, width: 22, height: 90, transform: [{ rotate: "24deg" }] },
  finishRimDot: { position: "absolute", right: 6, top: 8, width: 8, height: 18, borderRadius: 3 },
  charmGlyphPlate: { width: 34, height: 34, borderRadius: 9, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  activeSeal: { position: "absolute", top: 5, right: 5, width: 18, height: 18, borderRadius: 9, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  previewPill: { position: "absolute", top: 5, right: 5, paddingHorizontal: 5, paddingVertical: 1.5, borderRadius: 6, borderWidth: 1 },
  feedbackBar: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, borderWidth: 1 },
  commitFooter: { flexDirection: "row", alignItems: "center", gap: 6 },
  footerPrimary: { flex: 1.25, paddingHorizontal: 8, paddingVertical: 9, borderRadius: 10, borderWidth: 1, alignItems: "center" },
  footerBtn: { flex: 1, paddingHorizontal: 6, paddingVertical: 9, borderRadius: 10, borderWidth: 1, alignItems: "center" },
});
