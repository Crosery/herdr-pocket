/**
 * Mobile Experimental Dynamic Avatar DIY Studio Sheet (`PocketSheet`).
 * Only reachable when `useSettings(s => s.liveAvatarDiyEnabled)` is true.
 * Shares `LiveAvatarRigConfigV1` with Desktop & HarmonyOS via Relay sync.
 */
import { useEffect, useState } from "react";
import { Image, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import * as Haptics from "expo-haptics";
import {
  LIVE_AVATAR_ACCESSORY_IDS,
  LIVE_AVATAR_EXPRESSIONS,
  createDefaultLiveAvatarRig,
  type LiveAvatarAccessoryId,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarExpressionId,
  type LiveAvatarRigConfigV1,
} from "@herdr-pocket/protocol";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { pushGlobalAppearanceSettings } from "../lib/assistant";
import {
  MOBILE_LIVE_AVATAR_ASSETS,
  MOBILE_LIVE_AVATAR_PRESET_LIST,
  resolveMobileLiveAvatarPreset,
} from "../lib/liveAvatarPresets";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { LiveDynamicAvatar } from "./LiveDynamicAvatar";
import { PocketSheet } from "./pocket";

const ACCESSORY_LABELS: Record<LiveAvatarAccessoryId, string> = {
  glasses: "金丝圆镜",
  halo_stars: "星光环",
  beret: "贝雷帽",
  headphones: "头戴耳机",
};

const EXPRESSION_LABELS: Record<LiveAvatarExpressionId, string> = {
  idle: "自然微笑",
  happy: "开心",
  wink: "眨眼",
  starry: "星星眼",
  focused: "专注",
};

const IRIS_SWATCHES: readonly { label: string; hex: string | null }[] = [
  { label: "原画", hex: null },
  { label: "星云紫", hex: "#9A6CE8" },
  { label: "冰晶蓝", hex: "#4D9BF0" },
  { label: "琥珀金", hex: "#E59D3C" },
  { label: "蔷薇粉", hex: "#E66F9D" },
  { label: "翡翠绿", hex: "#42B88C" },
];

export function LiveAvatarDiySheet({
  visible,
  onDismiss,
}: {
  visible: boolean;
  onDismiss: () => void;
}) {
  const p = usePalette();
  const savedRig = useSettings((s) => s.liveAvatarRig);
  const setSettings = useSettings((s) => s.set);

  const [draft, setDraft] = useState<LiveAvatarRigConfigV1>(() =>
    savedRig ? { ...savedRig } : createDefaultLiveAvatarRig("cloud-lamb"),
  );

  useEffect(() => {
    if (visible) {
      setDraft(savedRig ? { ...savedRig } : createDefaultLiveAvatarRig("cloud-lamb"));
    }
  }, [savedRig, visible]);

  const toggleAccessory = (acc: LiveAvatarAccessoryId) => {
    Haptics.selectionAsync().catch(() => undefined);
    setDraft((prev) => {
      const has = prev.appearance.accessories.includes(acc);
      return {
        ...prev,
        appearance: {
          ...prev.appearance,
          accessories: has
            ? prev.appearance.accessories.filter((a) => a !== acc)
            : [...prev.appearance.accessories, acc],
        },
        updatedAt: Date.now(),
      };
    });
  };

  const handleSave = () => {
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => undefined);
    const nextRig: LiveAvatarRigConfigV1 = { ...draft, updatedAt: Date.now() };
    setSettings({ liveAvatarRig: nextRig, companionId: nextRig.id });
    void pushGlobalAppearanceSettings({ avatarId: nextRig.id, liveAvatarRig: nextRig });
    onDismiss();
  };

  return (
    <PocketSheet
      visible={visible}
      onDismiss={onDismiss}
      title="动态形象工坊（实验性）"
      sub="纯白底 2.5D 实时动态形象 · 跨端自动同步"
      maxHeight="86%"
    >
      <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={{ gap: space.md, paddingBottom: space.lg }}>
        {/* Live pure-white interactive stage */}
        <View style={{ alignItems: "center", paddingVertical: space.sm }}>
          <LiveDynamicAvatar rig={draft} size={172} shape="rounded" interactive />
          <Text style={{ marginTop: 6, fontFamily: fonts.body, fontSize: 12, color: p.faint }}>
            滑动屏幕看视线跟随 · 轻点触发弹性轻跳 · #FFFFFF 纯白底
          </Text>
        </View>

        {/* 3 built-in pure-white presets */}
        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted }}>纯白底动态底盘</Text>
          <View style={{ flexDirection: "row", gap: space.sm }}>
            {MOBILE_LIVE_AVATAR_PRESET_LIST.map((preset) => {
              const selected = draft.presetId === preset.id;
              return (
                <Pressable
                  key={preset.id}
                  onPress={() => {
                    Haptics.selectionAsync().catch(() => undefined);
                    setDraft((prev) => ({
                      ...prev,
                      id: `live-rig:${preset.id}`,
                      presetId: preset.id as LiveAvatarBuiltinPresetId,
                      updatedAt: Date.now(),
                    }));
                  }}
                  style={{
                    flex: 1,
                    alignItems: "center",
                    padding: 8,
                    borderRadius: radius.card,
                    backgroundColor: selected ? p.accentContainer : p.surface2,
                    borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                    borderColor: selected ? p.primary : p.divider,
                  }}
                >
                  <View
                    style={{
                      width: 56,
                      height: 56,
                      borderRadius: 12,
                      overflow: "hidden",
                      backgroundColor: "#FFFFFF",
                      borderWidth: StyleSheet.hairlineWidth,
                      borderColor: p.divider,
                    }}
                  >
                    <Image
                      source={MOBILE_LIVE_AVATAR_ASSETS[preset.previewAsset]}
                      style={{ width: 56, height: 56 }}
                      resizeMode="cover"
                    />
                  </View>
                  <Text style={{ marginTop: 4, fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}>
                    {preset.name}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Iris tint */}
        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted }}>瞳色染色</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {IRIS_SWATCHES.map((sw) => {
              const active = (draft.appearance.irisTintHex ?? null) === sw.hex;
              return (
                <Pressable
                  key={sw.label}
                  onPress={() =>
                    setDraft((prev) => ({
                      ...prev,
                      appearance: { ...prev.appearance, irisTintHex: sw.hex },
                      updatedAt: Date.now(),
                    }))
                  }
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: radius.pill,
                    backgroundColor: active ? p.accentContainer : p.surface2,
                    borderWidth: 1,
                    borderColor: active ? p.primary : p.divider,
                  }}
                >
                  <View
                    style={{
                      width: 12,
                      height: 12,
                      borderRadius: 6,
                      backgroundColor: sw.hex ?? "#E5DEF8",
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  />
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>{sw.label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Accessories */}
        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted }}>头部配饰</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {LIVE_AVATAR_ACCESSORY_IDS.map((acc) => {
              const active = draft.appearance.accessories.includes(acc);
              return (
                <Pressable
                  key={acc}
                  onPress={() => toggleAccessory(acc)}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: radius.pill,
                    backgroundColor: active ? p.primary : p.surface2,
                    borderWidth: 1,
                    borderColor: active ? p.primary : p.divider,
                  }}
                >
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: active ? p.onPrimary : p.ink }}>
                    {ACCESSORY_LABELS[acc]}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Default Expression */}
        <View style={{ gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.muted }}>默认神态</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {LIVE_AVATAR_EXPRESSIONS.map((expr) => {
              const active = draft.appearance.defaultExpression === expr;
              return (
                <Pressable
                  key={expr}
                  onPress={() =>
                    setDraft((prev) => ({
                      ...prev,
                      appearance: { ...prev.appearance, defaultExpression: expr },
                      updatedAt: Date.now(),
                    }))
                  }
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: radius.pill,
                    backgroundColor: active ? p.primary : p.surface2,
                    borderWidth: 1,
                    borderColor: active ? p.primary : p.divider,
                  }}
                >
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: active ? p.onPrimary : p.ink }}>
                    {EXPRESSION_LABELS[expr]}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        {/* Save button */}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="保存并应用动态形象"
          onPress={handleSave}
          style={{
            marginTop: space.xs,
            height: 44,
            borderRadius: radius.md,
            backgroundColor: p.primary,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: p.onPrimary }}>
            保存并应用动态形象
          </Text>
        </Pressable>
      </ScrollView>
    </PocketSheet>
  );
}

/**
 * Experimental live-avatar entry section rendered inside CompanionPickerSheet
 * ONLY when `liveAvatarDiyEnabled === true`.
 */
export function LiveAvatarPickerSection({
  liveAvatarRig,
  selected,
  onSelectLiveRig,
  onOpenStudio,
}: {
  liveAvatarRig: LiveAvatarRigConfigV1 | null;
  selected: boolean;
  onSelectLiveRig: (rigId: string) => void;
  onOpenStudio: () => void;
}) {
  const p = usePalette();
  return (
    <View style={{ gap: space.sm }}>
      {liveAvatarRig ? (
        <Pressable
          accessibilityRole="radio"
          accessibilityState={{ selected }}
          accessibilityLabel="选择纯白底动态形象"
          onPress={() => onSelectLiveRig(liveAvatarRig.id)}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            padding: space.sm,
            borderRadius: radius.card,
            backgroundColor: selected ? p.accentContainer : p.surface2,
            borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
            borderColor: selected ? p.primary : p.divider,
          }}
        >
          <View
            style={{
              width: 44,
              height: 44,
              borderRadius: 22,
              backgroundColor: "#FFFFFF",
              overflow: "hidden",
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <Image
              source={
                MOBILE_LIVE_AVATAR_ASSETS[
                  resolveMobileLiveAvatarPreset(liveAvatarRig.presetId).previewAsset
                ]
              }
              style={{ width: 44, height: 44 }}
              resizeMode="cover"
            />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
              {resolveMobileLiveAvatarPreset(liveAvatarRig.presetId).name}（动态）
            </Text>
            <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>
              纯白底 2.5D 实时动态形象
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="编辑动态形象"
            onPress={onOpenStudio}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: radius.pill,
              backgroundColor: p.surface,
              borderWidth: StyleSheet.hairlineWidth,
              borderColor: p.divider,
            }}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.primary }}>编辑</Text>
          </Pressable>
        </Pressable>
      ) : null}

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="打开动态形象工坊"
        onPress={onOpenStudio}
        style={{
          height: 40,
          borderRadius: radius.md,
          borderWidth: 1,
          borderStyle: "dashed",
          borderColor: p.primary,
          backgroundColor: p.accentContainer,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
        }}
      >
        <MaterialCommunityIcons name="auto-fix" size={16} color={p.primary} />
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.primary }}>
          {liveAvatarRig ? "编辑动态形象（实验性）" : "创建动态形象（实验性）"}
        </Text>
      </Pressable>
    </View>
  );
}
