/**
 * Swipe-Down Bottom Drawer Sheet & Quality/Sensitivity Panel extracted from `MobilePortalModal.tsx`
 * to keep `MobilePortalModal.tsx` cleanly below its file-size ratchet cap.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { Animated, Easing, Linking, Modal, PanResponder, Pressable, ScrollView, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { PortalComputerUseState, RemoteWindowInfo } from "@herdr-pocket/protocol";
import { DIRECT_REMOTE_DESKTOP_WINDOW_ID } from "../lib/hostMetricsFormat";
import {
  MOBILE_REMOTE_QUALITY_TIERS,
  MOBILE_TRACKPAD_SENSITIVITY_PRESETS,
  getStickyModifierStatus,
  type MobileRemoteQualityTierId,
  type StickyModifierKey,
  type StickyModifierState,
} from "../lib/mobileRemoteProControls";
import { PORTAL_ZOOM_MIN } from "../lib/portalGestures";
import type { MobilePortalControlMode } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketButton } from "./pocket";

const DRAWER_MODS: ReadonlyArray<{ id: StickyModifierKey; label: string }> = [
  { id: "meta", label: "Cmd" },
  { id: "ctrl", label: "Ctrl" },
  { id: "alt", label: "Opt" },
  { id: "shift", label: "Shift" },
];
const OPENCU_REPO_URL = "https://github.com/Daily-AC/opencu";

/** Swipe-down sheet dismiss thresholds (distance in dp or downward fling velocity). */
export const PORTAL_DRAWER_DISMISS_DISTANCE_PX = 96;
export const PORTAL_DRAWER_DISMISS_VELOCITY = 0.65;
const PORTAL_DRAWER_ANIM_MS = 180;
const PORTAL_DRAWER_OFFSCREEN_Y = 640;

export function shouldDismissPortalDrawer(dy: number, vy: number): boolean {
  return dy >= PORTAL_DRAWER_DISMISS_DISTANCE_PX || (dy > 16 && vy >= PORTAL_DRAWER_DISMISS_VELOCITY);
}

export function PortalDrawerSheet({
  visible,
  title,
  sub,
  onDismiss,
  children,
}: {
  visible: boolean;
  title: string;
  sub?: string;
  onDismiss: () => void;
  children: ReactNode;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const translateY = useRef(new Animated.Value(0)).current;
  const onDismissRef = useRef(onDismiss);
  useLayoutEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  useEffect(() => {
    if (visible) {
      translateY.setValue(0);
    }
  }, [translateY, visible]);

  const handlePan = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onStartShouldSetPanResponderCapture: () => false,
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dy) > 4,
        onMoveShouldSetPanResponderCapture: (_, g) => g.dy > 6 && g.dy > Math.abs(g.dx),
        onPanResponderTerminationRequest: () => false,
        onShouldBlockNativeResponder: () => true,
        onPanResponderGrant: () => {
          translateY.stopAnimation();
        },
        onPanResponderMove: (_, g) => {
          translateY.setValue(Math.max(0, g.dy));
        },
        onPanResponderRelease: (_, g) => {
          if (shouldDismissPortalDrawer(g.dy, g.vy)) {
            Animated.timing(translateY, {
              toValue: PORTAL_DRAWER_OFFSCREEN_Y,
              duration: PORTAL_DRAWER_ANIM_MS,
              easing: Easing.out(Easing.cubic),
              useNativeDriver: true,
            }).start(() => onDismissRef.current());
          } else {
            Animated.timing(translateY, {
              toValue: 0,
              duration: PORTAL_DRAWER_ANIM_MS,
              easing: Easing.out(Easing.cubic),
              useNativeDriver: true,
            }).start();
          }
        },
        onPanResponderTerminate: () => {
          Animated.timing(translateY, {
            toValue: 0,
            duration: PORTAL_DRAWER_ANIM_MS,
            easing: Easing.out(Easing.cubic),
            useNativeDriver: true,
          }).start();
        },
      }),
    [translateY],
  );

  if (!visible) return null;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onDismiss}>
      <View style={{ flex: 1, justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭面板"
          onPress={onDismiss}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            backgroundColor: p.scrim,
          }}
        />
        <Animated.View
          collapsable={false}
          accessibilityViewIsModal
          style={{
            maxHeight: "82%",
            backgroundColor: p.page,
            borderTopLeftRadius: radius.card,
            borderTopRightRadius: radius.card,
            borderTopWidth: 1,
            borderColor: p.divider,
            overflow: "hidden",
            transform: [{ translateY }],
          }}
        >
          <View collapsable={false} {...handlePan.panHandlers} style={{ backgroundColor: "transparent", paddingTop: space.sm, paddingBottom: space.xs }}>
            <View style={{ alignItems: "center", paddingBottom: space.sm }}>
              <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: p.sheetHandle }} />
            </View>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: space.lg,
                gap: space.md,
              }}
            >
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 17, color: p.ink }}>
                  {title}
                </Text>
                {sub ? (
                  <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted, marginTop: 2 }}>
                    {sub}
                  </Text>
                ) : null}
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭"
                onPress={onDismiss}
                style={({ pressed }) => ({
                  width: 34,
                  height: 34,
                  borderRadius: 17,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? p.surface3 : p.surface2,
                })}
              >
                <MaterialCommunityIcons name="close" size={18} color={p.ink} />
              </Pressable>
            </View>
          </View>
          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{
              paddingHorizontal: space.lg,
              paddingTop: space.sm,
              paddingBottom: Math.max(insets.bottom, space.md) + space.lg,
              gap: space.md,
            }}
          >
            {children}
          </ScrollView>
        </Animated.View>
      </View>
    </Modal>
  );
}

export function MobilePortalQualitySheetBody({
  qualityTierId,
  trackpadSensitivity,
  zoom,
  onSelectTier,
  onSelectSensitivity,
  onToggleQuickZoom,
  onEnterPortraitFullscreen,
  onOpenRemoteDirect,
}: {
  qualityTierId: MobileRemoteQualityTierId;
  trackpadSensitivity: number;
  zoom: number;
  onSelectTier: (id: MobileRemoteQualityTierId) => void;
  onSelectSensitivity: (val: number) => void;
  onToggleQuickZoom: () => void;
  onEnterPortraitFullscreen: () => void;
  onOpenRemoteDirect: () => void;
}) {
  const p = usePalette();
  return (
    <>
      <View style={{ gap: space.sm }}>
        {MOBILE_REMOTE_QUALITY_TIERS.map((tier) => {
          const selected = qualityTierId === tier.id;
          return (
            <Pressable
              key={tier.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected }}
              onPress={() => onSelectTier(tier.id)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: space.md,
                paddingVertical: space.md,
                borderRadius: radius.md,
                backgroundColor: selected ? p.accentContainer : pressed ? p.surface3 : p.surface,
                borderWidth: 1,
                borderColor: selected ? p.primary : p.divider,
                gap: space.sm,
              })}
            >
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: selected ? p.accentText : p.ink }}>
                  {tier.label}
                </Text>
                <Text style={{ fontSize: 12, color: p.muted }}>{tier.desc}</Text>
              </View>
              <MaterialCommunityIcons
                name={selected ? "check-circle" : "circle-outline"}
                size={20}
                color={selected ? p.accentText : p.faint}
              />
            </Pressable>
          );
        })}
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>触控板指针灵敏度</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          {MOBILE_TRACKPAD_SENSITIVITY_PRESETS.map((opt) => {
            const active = Math.abs(trackpadSensitivity - opt.value) < 0.08;
            return (
              <Pressable
                key={opt.shortLabel}
                accessibilityRole="radio"
                accessibilityLabel={`触控板灵敏度 ${opt.label}`}
                accessibilityState={{ checked: active }}
                onPress={() => onSelectSensitivity(opt.value)}
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 7,
                  borderRadius: radius.pill,
                  backgroundColor: active ? p.primary : p.surface,
                  borderWidth: 1,
                  borderColor: active ? p.primary : p.divider,
                }}
              >
                <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: active ? p.onPrimary : p.ink }}>
                  {opt.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      <View style={{ flexDirection: "row", gap: space.sm }}>
        <PocketButton grow size="sm" variant="ghost" icon="magnify-plus-outline" onPress={onToggleQuickZoom}>
          {zoom > PORTAL_ZOOM_MIN + 0.05 ? "恢复 1.0x" : "放大 2.0x"}
        </PocketButton>
        <PocketButton grow size="sm" variant="ghost" icon="fullscreen" onPress={onEnterPortraitFullscreen}>
          竖屏全屏
        </PocketButton>
      </View>

      <PocketButton size="sm" variant="soft" icon="lan-connect" onPress={onOpenRemoteDirect}>
        专业远程直连（Moonlight / RustDesk / VNC）
      </PocketButton>
    </>
  );
}

export function MobilePortalMoreSheetBody({
  readOnlySpace,
  cuOwnedByUser,
  isMissingInputComponent,
  cuInteractive,
  controlMode,
  effectiveControlMode,
  dragLocked,
  isRemoteMac,
  stickyMods,
  windows,
  activeWindowId,
  newUrlInput,
  busy,
  isDirect,
  hasDeviceId,
  hasActive,
  activeCu,
  onSelectControlMode,
  onQuickMouseClick,
  onToggleDragLock,
  onScrollWheel,
  onForceRefreshFrame,
  onSendQuickKey,
  onToggleMod,
  onLongPressMod,
  onPushClipboard,
  onPullClipboard,
  onOpenWindow,
  onChangeNewUrl,
  onOpenBrowserUrl,
  onReconnectDirect,
  onOpenRemoteDirect,
  onCloseCurrent,
  onCloseSheet,
}: {
  readOnlySpace: boolean;
  cuOwnedByUser: boolean;
  isMissingInputComponent: boolean;
  cuInteractive: boolean;
  controlMode: MobilePortalControlMode;
  effectiveControlMode: MobilePortalControlMode;
  dragLocked: boolean;
  isRemoteMac: boolean;
  stickyMods: StickyModifierState;
  windows: readonly RemoteWindowInfo[];
  activeWindowId?: string;
  newUrlInput: string;
  busy: boolean;
  isDirect: boolean;
  hasDeviceId: boolean;
  hasActive: boolean;
  activeCu: PortalComputerUseState | null;
  onSelectControlMode: (mode: MobilePortalControlMode) => void;
  onQuickMouseClick: (btn: "right" | "middle") => void;
  onToggleDragLock: () => void;
  onScrollWheel: (deltaY: number) => void;
  onForceRefreshFrame: () => void;
  onSendQuickKey: (key: string, fixedMods?: string[]) => void;
  onToggleMod: (mod: StickyModifierKey) => void;
  onLongPressMod: (mod: StickyModifierKey) => void;
  onPushClipboard: () => void;
  onPullClipboard: () => void;
  onOpenWindow: (windowId: string, title: string) => void;
  onChangeNewUrl: (url: string) => void;
  onOpenBrowserUrl: (url: string) => void;
  onReconnectDirect: () => void;
  onOpenRemoteDirect: () => void;
  onCloseCurrent: () => void;
  onCloseSheet: () => void;
}) {
  const p = usePalette();
  const primaryCopyMod = isRemoteMac ? ["meta"] : ["ctrl"];
  return (
    <>
      {!readOnlySpace && cuOwnedByUser && !isMissingInputComponent ? (
        <View style={{ gap: space.xs }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>远控交互模式</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            {(
              [
                { id: "trackpad", label: "触控板", icon: "gesture-tap-box" },
                { id: "touch", label: "直触", icon: "cursor-default-click-outline" },
                { id: "view", label: "仅查看", icon: "eye-outline" },
              ] as const
            ).map((opt) => (
              <PocketButton
                key={opt.id}
                size="sm"
                variant={controlMode === opt.id ? "primary" : "soft"}
                icon={opt.icon}
                onPress={() => {
                  onSelectControlMode(opt.id);
                  onCloseSheet();
                }}
              >
                {opt.label}
              </PocketButton>
            ))}
          </View>
        </View>
      ) : null}

      {effectiveControlMode !== "view" ? (
        <View style={{ gap: space.xs }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>鼠标与画面</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            <PocketButton size="sm" variant="soft" icon="cursor-default-click-outline" onPress={() => { onQuickMouseClick("right"); onCloseSheet(); }}>
              右键点击
            </PocketButton>
            <PocketButton size="sm" variant="ghost" icon="mouse" onPress={() => { onQuickMouseClick("middle"); onCloseSheet(); }}>
              中键点击
            </PocketButton>
            <PocketButton size="sm" variant={dragLocked ? "primary" : "ghost"} icon="drag" onPress={() => { onToggleDragLock(); onCloseSheet(); }}>
              {dragLocked ? "松开拖拽" : "拖拽锁定"}
            </PocketButton>
            <PocketButton size="sm" variant="ghost" icon="arrow-up" onPress={() => onScrollWheel(-180)}>
              向上滚动
            </PocketButton>
            <PocketButton size="sm" variant="ghost" icon="arrow-down" onPress={() => onScrollWheel(180)}>
              向下滚动
            </PocketButton>
            <PocketButton size="sm" variant="ghost" icon="refresh" onPress={() => { onForceRefreshFrame(); onCloseSheet(); }}>
              强制刷新画面
            </PocketButton>
          </View>
        </View>
      ) : null}

      {!readOnlySpace && cuInteractive ? (
        <View style={{ gap: space.xs }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>常用快捷键</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
            <PocketButton size="sm" variant="ghost" onPress={() => { onSendQuickKey("Escape"); onCloseSheet(); }}>Esc</PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={() => { onSendQuickKey("Tab"); onCloseSheet(); }}>Tab</PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={() => { onSendQuickKey("c", ["ctrl"]); onCloseSheet(); }}>Ctrl+C</PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={() => { onSendQuickKey("Tab", isRemoteMac ? ["meta"] : ["alt"]); onCloseSheet(); }}>
              {isRemoteMac ? "Cmd+Tab 切应用" : "Alt+Tab 切应用"}
            </PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={() => { onSendQuickKey("a", primaryCopyMod); onCloseSheet(); }}>全选</PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={() => { onSendQuickKey("c", primaryCopyMod); onCloseSheet(); }}>复制</PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={() => { onSendQuickKey("v", primaryCopyMod); onCloseSheet(); }}>粘贴</PocketButton>
            <PocketButton size="sm" variant="ghost" onPress={() => { onSendQuickKey("z", primaryCopyMod); onCloseSheet(); }}>撤销</PocketButton>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs, paddingTop: 4 }}>
            <Text style={{ fontSize: 11.5, color: p.faint }}>组合修饰键（双击/长按锁定）：</Text>
            {DRAWER_MODS.map((m) => {
              const status = getStickyModifierStatus(stickyMods, m.id);
              const sel = status !== "off";
              return (
                <Pressable
                  key={m.id}
                  onPress={() => onToggleMod(m.id)}
                  onLongPress={() => onLongPressMod(m.id)}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.pill,
                    backgroundColor: sel ? p.primary : p.surface,
                    borderWidth: 1,
                    borderColor: sel ? p.primary : p.divider,
                  }}
                >
                  <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: sel ? p.onPrimary : p.ink }}>
                    {status === "locked" ? `${m.label}·锁` : m.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      {!readOnlySpace && cuInteractive ? (
        <View style={{ gap: space.xs }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>剪贴板同步</Text>
          <View style={{ flexDirection: "row", gap: space.sm }}>
            <PocketButton grow size="sm" variant="soft" icon="clipboard-arrow-up-outline" onPress={onPushClipboard}>
              发送到电脑
            </PocketButton>
            <PocketButton grow size="sm" variant="ghost" icon="clipboard-arrow-down-outline" onPress={onPullClipboard}>
              拉取到手机
            </PocketButton>
          </View>
        </View>
      ) : null}

      {!readOnlySpace && windows.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>切换屏幕 / 窗口</Text>
          <View style={{ gap: space.xs }}>
            {windows.map((w) => {
              const selected = (activeWindowId || DIRECT_REMOTE_DESKTOP_WINDOW_ID) === w.id;
              return (
                <Pressable
                  key={w.id}
                  onPress={() => onOpenWindow(w.id, `${w.appName} · ${w.title}`)}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingHorizontal: space.md,
                    paddingVertical: 10,
                    borderRadius: radius.sm,
                    backgroundColor: selected ? p.accentContainer : pressed ? p.surface3 : p.surface,
                    borderWidth: 1,
                    borderColor: selected ? p.primary : p.divider,
                    gap: space.sm,
                  })}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      flex: 1,
                      fontSize: 13,
                      color: selected ? p.accentText : p.ink,
                      fontFamily: selected ? fonts.bodyBold : undefined,
                    }}
                  >
                    {`${w.appName} · ${w.title}`}
                  </Text>
                  {selected ? <MaterialCommunityIcons name="check" size={16} color={p.accentText} /> : null}
                </Pressable>
              );
            })}
          </View>
        </View>
      ) : null}

      <View style={{ gap: space.xs }}>
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>打开远端网页</Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <TextInput
            value={newUrlInput}
            onChangeText={onChangeNewUrl}
            placeholder="输入远端机 localhost 或内网 URL…"
            placeholderTextColor={p.faint}
            style={{
              flex: 1,
              height: 38,
              paddingHorizontal: 10,
              borderRadius: radius.sm,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              color: p.ink,
              fontSize: 13,
            }}
          />
          <PocketButton
            size="sm"
            loading={busy}
            onPress={() => {
              const u = newUrlInput.trim();
              if (u) onOpenBrowserUrl(u);
            }}
          >
            打开
          </PocketButton>
        </View>
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>连接与会话</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
          <PocketButton size="sm" variant="soft" icon="remote-desktop" onPress={() => { onCloseSheet(); onOpenRemoteDirect(); }}>
            专业远程直连
          </PocketButton>
          {!isDirect && hasDeviceId ? (
            <PocketButton size="sm" variant="soft" icon="lan-connect" onPress={() => { onReconnectDirect(); onCloseSheet(); }}>
              重连直连
            </PocketButton>
          ) : null}
          {hasActive ? (
            <PocketButton size="sm" variant="danger" icon="close-circle-outline" onPress={onCloseCurrent}>
              结束此远程会话
            </PocketButton>
          ) : null}
        </View>
        {activeCu ? (
          <Pressable
            accessibilityRole="link"
            accessibilityLabel="Powered by Daily-AC/opencu (MIT)"
            onPress={() => {
              const targetUrl =
                activeCu.upstreamRepoUrl && /^https:\/\//.test(activeCu.upstreamRepoUrl)
                  ? activeCu.upstreamRepoUrl
                  : OPENCU_REPO_URL;
              void Linking.openURL(targetUrl).catch(() => {});
            }}
            style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingTop: 4 }}
          >
            <MaterialCommunityIcons name="open-in-new" size={12} color={p.faint} />
            <Text style={{ fontSize: 11.5, color: p.faint }}>Powered by Daily-AC/opencu · MIT</Text>
          </Pressable>
        ) : null}
      </View>
    </>
  );
}
