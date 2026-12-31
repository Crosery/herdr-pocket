/**
 * Compact, collapsible, non-occluding floating quick-keys toolbar for Mobile Remote Desktop.
 *
 * Receives `palette` cleanly from parent (`MobilePortalModal`) and NEVER imports `expo-system-ui`,
 * `../theme/theme`, or `./pocket` so headless/mobile unit tests can render it directly across
 * Light & Dark themes.
 */
import React from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import type { MobilePortalControlsPalette } from "./MobilePortalControlsBar";

export interface MobilePortalFloatingQuickBarProps {
  palette: MobilePortalControlsPalette;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  readOnlySpace: boolean;
  cuInteractive: boolean;
  controlMode: "trackpad" | "touch" | "view";
  onToggleControlMode: () => void;
  isRemoteMac: boolean;
  latchedMods: readonly string[];
  lockedMods?: readonly string[];
  onToggleMod: (mod: string) => void;
  onLongPressMod?: (mod: string) => void;
  onSendQuickKey: (key: string, fixedMods?: string[]) => void;
  onMouseClick?: (button: "right" | "middle") => void;
  keyboardOpen: boolean;
  onToggleKeyboard: () => void;
  zoomScale: number;
  onResetZoom: () => void;
  rotatedLandscape: boolean;
  onToggleRotate: () => void;
  onEnterFullscreen?: () => void;
  onExitFullscreen?: () => void;
  qualityTierLabel?: string;
  onCycleQualityTier?: () => void;
  onOpenRemoteDirect?: () => void;
  appSwitchLabel?: string;
  ctrlCLabel?: string;
  exitFullscreenLabel?: string;
}

export function MobilePortalFloatingQuickBar(props: MobilePortalFloatingQuickBarProps) {
  const {
    palette: p,
    collapsed,
    onToggleCollapsed,
    readOnlySpace,
    cuInteractive,
    controlMode,
    onToggleControlMode,
    isRemoteMac,
    latchedMods,
    lockedMods = [],
    onToggleMod,
    onLongPressMod,
    onSendQuickKey,
    onMouseClick,
    keyboardOpen,
    onToggleKeyboard,
    zoomScale,
    onResetZoom,
    rotatedLandscape,
    onToggleRotate,
    onEnterFullscreen,
    onExitFullscreen,
    qualityTierLabel,
    onCycleQualityTier,
    onOpenRemoteDirect,
    appSwitchLabel = isRemoteMac ? "Cmd+Tab" : "Alt+Tab",
    ctrlCLabel = "Ctrl+C",
    exitFullscreenLabel = "退出全屏",
  } = props;

  const isModActive = (id: string) => latchedMods.includes(id) || lockedMods.includes(id);
  const isModLocked = (id: string) => lockedMods.includes(id);
  const modChipText = (id: string, base: string) => (isModLocked(id) ? `${base}·锁` : base);
  const modeLabel = !cuInteractive ? "只读" : controlMode === "trackpad" ? "触控板" : "直触";
  const zoomed = zoomScale > 1.05;

  if (collapsed) {
    return (
      <View style={{ alignItems: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="展开快捷操控栏"
          onPress={onToggleCollapsed}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            paddingHorizontal: 12,
            paddingVertical: 7,
            borderRadius: 999,
            backgroundColor: p.glass,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.accentText }}>{modeLabel}</Text>
          {zoomed ? (
            <Text style={{ fontSize: 11, fontWeight: "600", color: p.muted }}>{`${zoomScale.toFixed(1)}x`}</Text>
          ) : null}
          <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>展开键栏</Text>
        </Pressable>
      </View>
    );
  }

  const chipStyle = (active: boolean, disabled = false) => ({
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: active ? p.primary : p.surface,
    borderWidth: 1,
    borderColor: active ? p.primary : p.divider,
    opacity: disabled ? 0.42 : 1,
  });

  const softChipStyle = (active: boolean, disabled = false) => ({
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: active ? p.accentContainer : p.surface,
    borderWidth: 1,
    borderColor: active ? p.primary : p.divider,
    opacity: disabled ? 0.42 : 1,
  });

  return (
    <View
      style={{
        borderRadius: 999,
        backgroundColor: p.glass,
        borderWidth: 1,
        borderColor: p.divider,
        paddingHorizontal: 8,
        paddingVertical: 6,
      }}
    >
      <ScrollView
        horizontal
        keyboardShouldPersistTaps="handled"
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6 }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="收起快捷操控栏"
          onPress={onToggleCollapsed}
          style={softChipStyle(false)}
        >
          <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.muted }}>收起</Text>
        </Pressable>

        {!readOnlySpace ? (
          <>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={controlMode === "trackpad" ? "切换为直触模式" : "切换为触控板模式"}
              accessibilityState={{ selected: controlMode === "touch", disabled: !cuInteractive }}
              disabled={!cuInteractive}
              onPress={onToggleControlMode}
              style={softChipStyle(cuInteractive && controlMode === "trackpad", !cuInteractive)}
            >
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: "700",
                  color: cuInteractive && controlMode === "trackpad" ? p.accentText : p.ink,
                }}
              >
                {modeLabel}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送 Esc"
              disabled={!cuInteractive}
              onPress={() => onSendQuickKey("Escape")}
              style={chipStyle(false, !cuInteractive)}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>Esc</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="发送 Tab"
              disabled={!cuInteractive}
              onPress={() => onSendQuickKey("Tab")}
              style={chipStyle(false, !cuInteractive)}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>Tab</Text>
            </Pressable>

            {isRemoteMac ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="修饰键 Cmd"
                accessibilityState={{ selected: isModActive("meta"), disabled: !cuInteractive }}
                disabled={!cuInteractive}
                onPress={() => onToggleMod("meta")}
                onLongPress={onLongPressMod ? () => onLongPressMod("meta") : undefined}
                style={chipStyle(isModActive("meta"), !cuInteractive)}
              >
                <Text
                  style={{
                    fontSize: 11.5,
                    fontWeight: "700",
                    color: isModActive("meta") ? p.onPrimary : p.ink,
                  }}
                >
                  {modChipText("meta", "Cmd")}
                </Text>
              </Pressable>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="修饰键 Ctrl"
              accessibilityState={{ selected: isModActive("ctrl"), disabled: !cuInteractive }}
              disabled={!cuInteractive}
              onPress={() => onToggleMod("ctrl")}
              onLongPress={onLongPressMod ? () => onLongPressMod("ctrl") : undefined}
              style={chipStyle(isModActive("ctrl"), !cuInteractive)}
            >
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: "700",
                  color: isModActive("ctrl") ? p.onPrimary : p.ink,
                }}
              >
                {modChipText("ctrl", "Ctrl")}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="修饰键 Alt"
              accessibilityState={{ selected: isModActive("alt"), disabled: !cuInteractive }}
              disabled={!cuInteractive}
              onPress={() => onToggleMod("alt")}
              onLongPress={onLongPressMod ? () => onLongPressMod("alt") : undefined}
              style={chipStyle(isModActive("alt"), !cuInteractive)}
            >
              <Text
                style={{
                  fontSize: 11.5,
                  fontWeight: "700",
                  color: isModActive("alt") ? p.onPrimary : p.ink,
                }}
              >
                {modChipText("alt", "Alt")}
              </Text>
            </Pressable>

            {(
              [
                { key: "ArrowLeft", glyph: "←", label: "方向键左" },
                { key: "ArrowUp", glyph: "↑", label: "方向键上" },
                { key: "ArrowDown", glyph: "↓", label: "方向键下" },
                { key: "ArrowRight", glyph: "→", label: "方向键右" },
              ] as const
            ).map((arrow) => (
              <Pressable
                key={arrow.key}
                accessibilityRole="button"
                accessibilityLabel={arrow.label}
                disabled={!cuInteractive}
                onPress={() => onSendQuickKey(arrow.key)}
                style={chipStyle(false, !cuInteractive)}
              >
                <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.ink }}>{arrow.glyph}</Text>
              </Pressable>
            ))}

            {onMouseClick ? (
              <>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="鼠标右键"
                  disabled={!cuInteractive}
                  onPress={() => onMouseClick("right")}
                  style={softChipStyle(false, !cuInteractive)}
                >
                  <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>右键</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="鼠标中键"
                  disabled={!cuInteractive}
                  onPress={() => onMouseClick("middle")}
                  style={softChipStyle(false, !cuInteractive)}
                >
                  <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>中键</Text>
                </Pressable>
              </>
            ) : null}

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`发送 ${ctrlCLabel}`}
              disabled={!cuInteractive}
              onPress={() => onSendQuickKey("c", ["ctrl"])}
              style={chipStyle(false, !cuInteractive)}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>{ctrlCLabel}</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`发送 ${appSwitchLabel}`}
              disabled={!cuInteractive}
              onPress={() => onSendQuickKey("Tab", isRemoteMac ? ["meta"] : ["alt"])}
              style={chipStyle(false, !cuInteractive)}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: p.ink }}>{appSwitchLabel}</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="切换键盘输入"
              accessibilityState={{ selected: keyboardOpen, disabled: !cuInteractive }}
              disabled={!cuInteractive}
              onPress={onToggleKeyboard}
              style={chipStyle(keyboardOpen, !cuInteractive)}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "700", color: keyboardOpen ? p.onPrimary : p.ink }}>
                键盘
              </Text>
            </Pressable>
          </>
        ) : null}

        {qualityTierLabel && onCycleQualityTier ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`切换画质档位 ${qualityTierLabel}`}
            onPress={onCycleQualityTier}
            style={softChipStyle(qualityTierLabel === "低延迟")}
          >
            <Text
              style={{
                fontSize: 11.5,
                fontWeight: "700",
                color: qualityTierLabel === "低延迟" ? p.accentText : p.ink,
              }}
            >
              {qualityTierLabel}
            </Text>
          </Pressable>
        ) : null}

        {onOpenRemoteDirect ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="打开专业远程直连"
            onPress={onOpenRemoteDirect}
            style={softChipStyle(false)}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.accentText }}>专业直连</Text>
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel={rotatedLandscape ? "切回竖屏" : "旋转横屏"}
          accessibilityState={{ selected: rotatedLandscape }}
          onPress={onToggleRotate}
          style={softChipStyle(rotatedLandscape)}
        >
          <Text style={{ fontSize: 11.5, fontWeight: "700", color: rotatedLandscape ? p.accentText : p.ink }}>
            {rotatedLandscape ? "竖屏" : "旋转"}
          </Text>
        </Pressable>

        {!onExitFullscreen && onEnterFullscreen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="进入全屏"
            onPress={onEnterFullscreen}
            style={softChipStyle(false)}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.ink }}>全屏</Text>
          </Pressable>
        ) : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重置缩放"
          onPress={onResetZoom}
          style={softChipStyle(zoomed)}
        >
          <Text style={{ fontSize: 11.5, fontWeight: "700", color: zoomed ? p.accentText : p.ink }}>
            {zoomed ? `重置 ${zoomScale.toFixed(1)}x` : "重置缩放"}
          </Text>
        </Pressable>

        {onExitFullscreen ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={exitFullscreenLabel}
            onPress={onExitFullscreen}
            style={softChipStyle(true)}
          >
            <Text style={{ fontSize: 11.5, fontWeight: "700", color: p.accentText }}>{exitFullscreenLabel}</Text>
          </Pressable>
        ) : null}
      </ScrollView>
    </View>
  );
}
