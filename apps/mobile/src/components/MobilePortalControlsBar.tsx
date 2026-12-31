/**
 * Mobile Remote Desktop Controls & Local Chinese Text Input Bar.
 *
 * Receives `palette` cleanly from parent (`MobilePortalModal`) and NEVER imports `expo-system-ui`,
 * `../theme/theme`, or `./pocket` so headless/mobile unit tests stay lightweight and zero-regression.
 *
 * Provides:
 * - `适应 / 填充 / 1:1` zoom mode toggle
 * - Local Chinese input send bar with「发送」&「发送并回车」
 * - Hide-remote-cursor toggle (eliminates double cursor)
 * - 「文字锐利优先」sharpness preset toggle
 * - Pure-Chinese `DirectRoutePreference` selector（「自动选路 / 仅中继 / 优先虚拟组网 / 跳过虚拟组网」）
 * - Optional gentle freeze recovery banner with 1-tap rebuild
 */
import React from "react";
import { Pressable, ScrollView, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import {
  DIRECT_ROUTE_PREFERENCE_OPTIONS,
  PORTAL_MOBILE_ZOOM_LABELS,
  PORTAL_SHARP_HOLD_PRESET,
  type DirectRoutePreference,
  type PortalMobileZoomMode,
} from "@herdr-pocket/protocol";
import type { MobileFreezeBannerState } from "../lib/portalFreezeWatch";

export interface MobilePortalControlsPalette {
  surface: string;
  surface2: string;
  surface3: string;
  glass: string;
  divider: string;
  ink: string;
  muted: string;
  faint: string;
  primary: string;
  onPrimary: string;
  accentContainer: string;
  accentText: string;
}

export interface MobilePortalControlsBarProps {
  palette: MobilePortalControlsPalette;
  insideFullscreen: boolean;
  readOnlySpace: boolean;
  cuInteractive: boolean;
  keyboardOpen: boolean;
  textInput: string;
  onChangeText: (next: string) => void;
  onSendText: (appendEnter: boolean) => void;
  onSendQuickKey: (key: string) => void;
  zoomMode: PortalMobileZoomMode;
  onSelectZoomMode: (mode: PortalMobileZoomMode) => void;
  hideRemoteCursor: boolean;
  onToggleHideRemoteCursor: () => void;
  sharpHoldActive: boolean;
  onToggleSharpHold: () => void;
  routePreference: DirectRoutePreference;
  onSelectRoutePreference: (pref: DirectRoutePreference) => void;
  freezeBanner?: MobileFreezeBannerState | null;
  onManualRebuild?: () => void;
  onForceRefreshFrame?: () => void;
  controlMode?: "trackpad" | "touch" | "view";
  onToggleControlMode?: () => void;
  trackpadSensitivityLabel?: string;
  onCycleTrackpadSensitivity?: () => void;
  qualityTierLabel?: string;
  onCycleQualityTier?: () => void;
  onOpenRemoteDirect?: () => void;
  remoteDirectReadyCount?: number;
  zoomScale?: number;
  onResetZoom?: () => void;
  isAndroidTarget?: boolean;
  cuSummary?: string | null;
  cuOwnership?: "agentWorking" | "agentHandoff" | "user" | "stoppedByPerson" | null;
  cuHandoffReason?: string | null;
  cuActionBusy?: "takeover" | "resume" | "stop" | null;
  onCuTakeover?: () => void;
  onCuResume?: () => void;
  onCuStop?: () => void;
}

const ZOOM_MODES: readonly PortalMobileZoomMode[] = ["fit", "fill", "native"];

export function MobilePortalControlsBar(props: MobilePortalControlsBarProps) {
  const {
    palette: p,
    insideFullscreen,
    readOnlySpace,
    cuInteractive,
    keyboardOpen,
    textInput,
    onChangeText,
    onSendText,
    onSendQuickKey,
    zoomMode,
    onSelectZoomMode,
    hideRemoteCursor,
    onToggleHideRemoteCursor,
    sharpHoldActive,
    onToggleSharpHold,
    routePreference,
    onSelectRoutePreference,
    freezeBanner,
    onManualRebuild,
    onForceRefreshFrame,
    controlMode,
    onToggleControlMode,
    trackpadSensitivityLabel,
    onCycleTrackpadSensitivity,
    qualityTierLabel,
    onCycleQualityTier,
    onOpenRemoteDirect,
    remoteDirectReadyCount = 0,
    zoomScale,
    onResetZoom,
    isAndroidTarget,
    cuSummary,
    cuOwnership,
    cuHandoffReason,
    cuActionBusy,
    onCuTakeover,
    onCuResume,
    onCuStop,
  } = props;

  return (
    <View
      style={{
        gap: 6,
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: insideFullscreen ? 12 : 0,
        backgroundColor: insideFullscreen ? p.glass : p.surface,
        borderTopWidth: 1,
        borderWidth: insideFullscreen ? 1 : 0,
        borderColor: p.divider,
      }}
    >
      {insideFullscreen && cuOwnership ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 6,
            paddingHorizontal: 8,
            paddingVertical: 5,
            borderRadius: 8,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <View style={{ flex: 1, minWidth: 100 }}>
            <Text numberOfLines={1} style={{ fontSize: 11.5, fontWeight: "700", color: p.ink }}>
              {cuSummary || "桌面操控"}
            </Text>
            {cuHandoffReason ? (
              <Text numberOfLines={1} style={{ fontSize: 10.5, color: p.muted }}>
                {cuHandoffReason}
              </Text>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {(cuOwnership === "agentWorking" || cuOwnership === "agentHandoff") && onCuTakeover ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="接管控制权"
                disabled={cuActionBusy !== null}
                onPress={onCuTakeover}
                style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: p.primary, opacity: cuActionBusy ? 0.5 : 1 }}
              >
                <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.onPrimary }}>接管</Text>
              </Pressable>
            ) : null}
            {(cuOwnership === "user" || cuOwnership === "agentHandoff") && onCuResume ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={cuOwnership === "agentHandoff" ? "继续执行" : "交还 AI"}
                disabled={cuActionBusy !== null}
                onPress={onCuResume}
                style={{ paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: p.accentContainer, borderWidth: 1, borderColor: p.primary, opacity: cuActionBusy ? 0.5 : 1 }}
              >
                <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.accentText }}>
                  {cuOwnership === "agentHandoff" ? "继续执行" : "交还 AI"}
                </Text>
              </Pressable>
            ) : null}
            {cuOwnership !== "stoppedByPerson" && onCuStop ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="紧急停止"
                disabled={cuActionBusy !== null}
                onPress={onCuStop}
                style={{ paddingHorizontal: 9, paddingVertical: 5, borderRadius: 999, backgroundColor: p.surface3, borderWidth: 1, borderColor: p.divider, opacity: cuActionBusy ? 0.5 : 1 }}
              >
                <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.ink }}>停止</Text>
              </Pressable>
            ) : (
              <Text style={{ fontSize: 11, fontWeight: "600", color: p.muted }}>已人工急停，需重新发起</Text>
            )}
          </View>
        </View>
      ) : null}
      {freezeBanner ? (
        <View
          accessibilityRole="alert"
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: 10,
            backgroundColor: p.accentContainer,
            borderWidth: 1,
            borderColor: p.divider,
            gap: 8,
          }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 12, fontWeight: "700", color: p.accentText }}>
              {freezeBanner.title}
            </Text>
            <Text numberOfLines={1} style={{ fontSize: 11, color: p.muted }}>
              {freezeBanner.detail}
            </Text>
          </View>
          {onManualRebuild ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="立即重建画面"
              onPress={onManualRebuild}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                backgroundColor: p.primary,
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.onPrimary }}>重连画面</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}
      >
        {!readOnlySpace && controlMode && onToggleControlMode ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={controlMode === "trackpad" ? "切换为直触模式" : "切换为触控板模式"}
            accessibilityState={{ selected: controlMode === "trackpad", disabled: !cuInteractive }}
            disabled={!cuInteractive}
            onPress={onToggleControlMode}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: controlMode === "trackpad" ? p.accentContainer : p.surface2,
              borderWidth: 1,
              borderColor: controlMode === "trackpad" ? p.primary : p.divider,
              opacity: cuInteractive ? 1 : 0.45,
            }}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "700", color: controlMode === "trackpad" ? p.accentText : p.ink }}>
              {controlMode === "trackpad" ? "触控板" : "直触"}
            </Text>
          </Pressable>
        ) : null}

        {!readOnlySpace && controlMode === "trackpad" && trackpadSensitivityLabel && onCycleTrackpadSensitivity ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`调节触控板灵敏度 ${trackpadSensitivityLabel}`}
            disabled={!cuInteractive}
            onPress={onCycleTrackpadSensitivity}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              opacity: cuInteractive ? 1 : 0.45,
            }}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>
              {`灵敏度 ${trackpadSensitivityLabel}`}
            </Text>
          </Pressable>
        ) : null}

        {qualityTierLabel && onCycleQualityTier ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`画质档位 ${qualityTierLabel}`}
            onPress={onCycleQualityTier}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: qualityTierLabel === "低延迟" ? p.accentContainer : p.surface2,
              borderWidth: 1,
              borderColor: qualityTierLabel === "低延迟" ? p.primary : p.divider,
            }}
          >
            <Text
              style={{
                fontSize: 11.5,
                fontWeight: "600",
                color: qualityTierLabel === "低延迟" ? p.accentText : p.ink,
              }}
            >
              {`画质 · ${qualityTierLabel}`}
            </Text>
          </Pressable>
        ) : null}

        {onOpenRemoteDirect ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开专业远程直连"
            onPress={onOpenRemoteDirect}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: remoteDirectReadyCount > 0 ? p.accentContainer : p.surface2,
              borderWidth: 1,
              borderColor: remoteDirectReadyCount > 0 ? p.primary : p.divider,
            }}
          >
            <Text
              style={{
                fontSize: 11.5,
                fontWeight: "700",
                color: remoteDirectReadyCount > 0 ? p.accentText : p.ink,
              }}
            >
              {remoteDirectReadyCount > 0 ? `专业直连 · ${remoteDirectReadyCount}` : "专业直连"}
            </Text>
          </Pressable>
        ) : null}

        {ZOOM_MODES.map((mode) => {
          const active = zoomMode === mode;
          return (
            <Pressable
              key={mode}
              accessibilityRole="button"
              accessibilityLabel={`缩放模式 ${PORTAL_MOBILE_ZOOM_LABELS[mode]}`}
              accessibilityState={{ selected: active }}
              onPress={() => onSelectZoomMode(mode)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                backgroundColor: active ? p.primary : p.surface2,
                borderWidth: 1,
                borderColor: active ? p.primary : p.divider,
              }}
            >
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: "600",
                  color: active ? p.onPrimary : p.ink,
                }}
              >
                {PORTAL_MOBILE_ZOOM_LABELS[mode]}
              </Text>
            </Pressable>
          );
        })}

        {onResetZoom && typeof zoomScale === "number" && zoomScale > 1.05 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重置缩放"
            onPress={onResetZoom}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: p.accentContainer,
              borderWidth: 1,
              borderColor: p.primary,
            }}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.accentText }}>
              {`重置 ${zoomScale.toFixed(1)}x`}
            </Text>
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={PORTAL_SHARP_HOLD_PRESET.label}
          accessibilityState={{ selected: sharpHoldActive }}
          onPress={onToggleSharpHold}
          style={{
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: 999,
            backgroundColor: sharpHoldActive ? p.accentContainer : p.surface2,
            borderWidth: 1,
            borderColor: sharpHoldActive ? p.primary : p.divider,
          }}
        >
          <Text
            style={{
              fontSize: 11.5,
              fontWeight: "600",
              color: sharpHoldActive ? p.accentText : p.ink,
            }}
          >
            {PORTAL_SHARP_HOLD_PRESET.label}
          </Text>
        </Pressable>

        {!readOnlySpace ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={hideRemoteCursor ? "显示远端光标" : "隐藏远端光标"}
            accessibilityState={{ selected: hideRemoteCursor }}
            onPress={onToggleHideRemoteCursor}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: hideRemoteCursor ? p.accentContainer : p.surface2,
              borderWidth: 1,
              borderColor: hideRemoteCursor ? p.primary : p.divider,
            }}
          >
            <Text
              style={{
                fontSize: 11.5,
                fontWeight: "600",
                color: hideRemoteCursor ? p.accentText : p.ink,
              }}
            >
              {hideRemoteCursor ? "已隐藏远端光标" : "隐藏远端光标"}
            </Text>
          </Pressable>
        ) : null}

        {onForceRefreshFrame ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="强制刷新画面"
            onPress={onForceRefreshFrame}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: 999,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
            }}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>强制刷新画面</Text>
          </Pressable>
        ) : null}

        {DIRECT_ROUTE_PREFERENCE_OPTIONS.map((opt) => {
          const active = routePreference === opt.value;
          return (
            <Pressable
              key={opt.value}
              accessibilityRole="button"
              accessibilityLabel={`链路策略 ${opt.label}`}
              accessibilityState={{ selected: active }}
              onPress={() => onSelectRoutePreference(opt.value)}
              style={{
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: 999,
                backgroundColor: active ? p.accentContainer : p.surface2,
                borderWidth: 1,
                borderColor: active ? p.primary : p.divider,
              }}
            >
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: "600",
                  color: active ? p.accentText : p.muted,
                }}
              >
                {opt.label}
              </Text>
            </Pressable>
          );
        })}
      </ScrollView>

      {keyboardOpen && !readOnlySpace ? (
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <TextInput
              value={textInput}
              onChangeText={onChangeText}
              editable={cuInteractive}
              autoFocus={!insideFullscreen}
              returnKeyType="send"
              onSubmitEditing={() => onSendText(false)}
              placeholder={cuInteractive ? "本地输入中文后发送到远端…" : "请先点击「接管」后再输入"}
              placeholderTextColor={p.faint}
              style={{
                flex: 1,
                height: 38,
                paddingHorizontal: 12,
                borderRadius: 8,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
                color: p.ink,
                fontSize: 13.5,
              }}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送文字"
              disabled={!cuInteractive || !textInput}
              onPress={() => onSendText(false)}
              style={{
                paddingHorizontal: 10,
                height: 36,
                borderRadius: 8,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: p.primary,
                opacity: cuInteractive && textInput ? 1 : 0.45,
              }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: "700", color: p.onPrimary }}>发送</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送并回车"
              disabled={!cuInteractive || !textInput}
              onPress={() => onSendText(true)}
              style={{
                paddingHorizontal: 10,
                height: 36,
                borderRadius: 8,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: p.accentContainer,
                borderWidth: 1,
                borderColor: p.primary,
                opacity: cuInteractive && textInput ? 1 : 0.45,
              }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: "700", color: p.accentText }}>发送并回车</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="退格"
              disabled={!cuInteractive}
              onPress={() => onSendQuickKey("Backspace")}
              style={{
                paddingHorizontal: 9,
                height: 36,
                borderRadius: 8,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
                opacity: cuInteractive ? 1 : 0.45,
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: "600", color: p.ink }}>退格</Text>
            </Pressable>
          </View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {(
              [
                { key: "Enter", label: "回车" },
                { key: "Delete", label: "Delete" },
                { key: "ArrowLeft", label: "左" },
                { key: "ArrowUp", label: "上" },
                { key: "ArrowDown", label: "下" },
                { key: "ArrowRight", label: "右" },
                ...(isAndroidTarget
                  ? [
                      { key: "Back", label: "返回" },
                      { key: "Home", label: "主页" },
                    ]
                  : []),
              ] as const
            ).map((btn) => (
              <Pressable
                key={btn.key}
                accessibilityRole="button"
                accessibilityLabel={`发送按键 ${btn.label}`}
                disabled={!cuInteractive}
                onPress={() => onSendQuickKey(btn.key)}
                style={{
                  paddingHorizontal: 9,
                  height: 30,
                  borderRadius: 8,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                  opacity: cuInteractive ? 1 : 0.45,
                }}
              >
                <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>{btn.label}</Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}
