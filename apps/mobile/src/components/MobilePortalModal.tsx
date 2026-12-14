import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, Easing, Image, Linking, Modal, PanResponder, Pressable, ScrollView, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import Svg, { Path } from "react-native-svg";
import {
  DIRECT_PORTAL_FS_PREFIX,
  PortalFrameProgress,
  type Agent,
  type BrowserCursorOverlay,
  type ComputerUseOwnership,
  type FileEntry,
  type HostPortalCapabilities,
  type PortalComputerUseState,
  type PortalFramePayload,
  type PortalHeartbeatPayload,
  type PortalInputAction,
  type PortalItem,
  type PortalStreamEvent,
  type RemoteWindowInfo,
} from "@herdr-pocket/protocol";
import { HTML_SNIPPET_BYTES, mobileHtmlSummary } from "../lib/portalHtml";
import { isAbortError, loadFileFull } from "../lib/fileFullLoad";
import { call, ensureDirectLinkNow, getDirectEndpoint, getDirectTransportInfo, subscribe } from "../lib/relay";
import { friendlyError } from "../lib/session";
import { useLive, useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { PocketButton, PocketSpinner } from "./pocket";
import { Card, PageBackground } from "./ui";

const MOBILE_PRESETS: Array<{ id: string; label: string; fps: number; maxWidth: number; quality: number }> = [
  { id: "smooth", label: "流畅 60帧", fps: 60, maxWidth: 1080, quality: 54 },
  { id: "hd30", label: "高清 30帧", fps: 30, maxWidth: 1280, quality: 68 },
  { id: "hd60", label: "超清 60帧", fps: 60, maxWidth: 1600, quality: 66 },
];

const MOBILE_MODS: Array<{ id: string; label: string }> = [
  { id: "meta", label: "Cmd" },
  { id: "ctrl", label: "Ctrl" },
  { id: "alt", label: "Opt" },
  { id: "shift", label: "Shift" },
];

const AI_CURSOR_STALE_MS = 5_500;
const OPENCU_DEFAULT_REPO_URL = "https://github.com/Daily-AC/opencu";

function portalItemIcon(
  item: Pick<PortalItem, "kind" | "egoSpace" | "computerUse">,
): "cellphone" | "compass-outline" | "web" | "monitor" | "folder-open-outline" | "file-document-outline" {
  if (item.computerUse) return item.computerUse.platform === "android" ? "cellphone" : "monitor";
  if (item.egoSpace) return "compass-outline";
  if (item.kind === "browser") return "web";
  if (item.kind === "window") return "monitor";
  if (item.kind === "reveal") return "folder-open-outline";
  return "file-document-outline";
}

function parseMobileNumericDisplayId(displayId?: string | number): number | null {
  if (typeof displayId === "number") return Number.isFinite(displayId) ? displayId : null;
  if (typeof displayId !== "string") return null;
  const trimmed = displayId.trim().replace(/^display:/i, "");
  if (!/^\d+$/.test(trimmed)) return null;
  return Number.parseInt(trimmed, 10);
}

export function cuPlatformModeLabel(
  cu: Pick<PortalComputerUseState, "platform" | "mode" | "displayId">,
): string {
  switch (cu.platform) {
    case "macos":
      if (cu.mode === "agent-desktop") return "macOS 虚拟桌面";
      if (cu.mode === "foreground") return "macOS 前台";
      return "macOS 后台";
    case "windows":
      if (cu.mode === "agent-desktop") return "Windows 虚拟桌面";
      if (cu.mode === "background") return "Windows 后台";
      return "Windows 前台";
    case "linux":
      return "Linux X11";
    case "android": {
      const parsedDisplay = parseMobileNumericDisplayId(cu.displayId);
      if (parsedDisplay !== null) {
        return parsedDisplay > 0 ? "Android 虚拟屏" : "Android 主屏";
      }
      return cu.mode === "agent-desktop" ? "Android 虚拟屏" : "Android 主屏";
    }
    default:
      return "桌面操控";
  }
}

function cuOwnershipLabel(ownership: ComputerUseOwnership): string {
  switch (ownership) {
    case "agentWorking":
      return "AI 操作中";
    case "agentHandoff":
      return "等你接管";
    case "user":
      return "已接管";
    case "stoppedByPerson":
      return "已人工急停";
    default:
      return "AI 操作中";
  }
}

function cuOwnershipTone(
  ownership: ComputerUseOwnership,
  p: Palette,
): { bg: string; fg: string; border: string } {
  switch (ownership) {
    case "agentHandoff":
      return { bg: p.warnContainer, fg: p.warn, border: p.warn };
    case "user":
      return { bg: p.mintContainer, fg: p.mint, border: p.mint };
    case "stoppedByPerson":
      return { bg: p.errorContainer, fg: p.error, border: p.errorBorder };
    default:
      return { bg: p.accentContainer, fg: p.accentText, border: p.accentBorder };
  }
}

type MobileCursorOpKind = "click" | "dblclick" | "type" | "scroll" | "drag" | "hover" | "move";

export function classifyMobileCursorOp(rawOp?: string): MobileCursorOpKind {
  const op = (rawOp ?? "").trim().toLowerCase();
  if (!op) return "move";
  if (op === "dblclick" || op === "double_click" || op === "doubleclick") return "dblclick";
  if (
    op === "click" ||
    op === "mouse_click" ||
    op === "tap" ||
    op === "select" ||
    op === "upload" ||
    op === "perform_secondary_action" ||
    op === "right_click" ||
    op === "secondary"
  ) {
    return "click";
  }
  if (
    op === "fill" ||
    op === "type" ||
    op === "type_text" ||
    op === "input_text" ||
    op === "paste" ||
    op === "inserttext" ||
    op === "press" ||
    op === "press_key" ||
    op === "key" ||
    op === "set_value" ||
    op === "focus"
  ) {
    return "type";
  }
  if (op === "scroll" || op === "wheel") return "scroll";
  if (op === "drag" || op === "drag_and_drop" || op === "draganddrop" || op === "swipe") return "drag";
  if (op === "hover") return "hover";
  return "move";
}

function sanitizeCursorLabel(rawLabel?: string): string {
  if (!rawLabel) return "";
  const cleaned = rawLabel.replace(/[\r\n\t\u0000-\u001f]+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned.length > 18 ? `${cleaned.slice(0, 17)}…` : cleaned;
}

export function isFreshAiCursor(
  cursor: BrowserCursorOverlay | undefined,
  ownership: string | undefined,
  nowMs: number,
): cursor is BrowserCursorOverlay {
  if (ownership !== "agentWorking") return false;
  if (!cursor) return false;
  if (!Number.isFinite(cursor.x) || !Number.isFinite(cursor.y) || !Number.isFinite(cursor.at)) return false;
  return nowMs - cursor.at <= AI_CURSOR_STALE_MS;
}

const MOBILE_CURSOR_CLOCK_SKEW_CLAMP_MS = 500;

export interface MobileCursorClockEntry {
  sig: string;
  normalizedAt: number;
}

function rawMobileCursorSignature(c: BrowserCursorOverlay): string {
  return `${c.at}|${c.x}|${c.y}|${c.op ?? ""}|${c.label ?? ""}|${c.fromX ?? ""}|${c.fromY ?? ""}`;
}

/**
 * Normalizes a remote host's cursor timestamp against the local mobile viewer clock using
 * a raw host cursor cache (`lastRawCursorByKey`). Identical raw host cursor signatures reuse
 * their cached local timestamp so cross-host clock skew (>500ms) never keeps an idle cursor
 * alive forever.
 */
export function normalizeMobilePortalCursorClock(
  cursor: BrowserCursorOverlay | undefined,
  cacheKey: string,
  lastRawCursorByKey: Map<string, MobileCursorClockEntry>,
  nowMs = Date.now(),
): BrowserCursorOverlay | undefined {
  if (!cursor) {
    lastRawCursorByKey.delete(cacheKey);
    return undefined;
  }
  const sig = rawMobileCursorSignature(cursor);
  const cached = lastRawCursorByKey.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cursor.at === cached.normalizedAt ? cursor : { ...cursor, at: cached.normalizedAt };
  }
  const skew = Math.abs(nowMs - cursor.at);
  const normalizedAt =
    !Number.isFinite(cursor.at) || skew > MOBILE_CURSOR_CLOCK_SKEW_CLAMP_MS ? nowMs : cursor.at;
  lastRawCursorByKey.set(cacheKey, { sig, normalizedAt });
  return normalizedAt === cursor.at ? cursor : { ...cursor, at: normalizedAt };
}

export function normalizeIncomingPortalItemCursor(
  next: PortalItem,
  lastRawCursorByKey: Map<string, MobileCursorClockEntry>,
  nowMs = Date.now(),
): PortalItem {
  const nextCuCursor = next.computerUse
    ? normalizeMobilePortalCursorClock(next.computerUse.cursor, `${next.id}:cu`, lastRawCursorByKey, nowMs)
    : undefined;
  if (!next.computerUse) {
    lastRawCursorByKey.delete(`${next.id}:cu`);
  }
  const nextAibCursor = normalizeMobilePortalCursorClock(
    next.aiBrowserCursor,
    `${next.id}:aib`,
    lastRawCursorByKey,
    nowMs,
  );
  const cuChanged = Boolean(next.computerUse && nextCuCursor !== next.computerUse.cursor);
  const aibChanged = nextAibCursor !== next.aiBrowserCursor;
  if (!cuChanged && !aibChanged) return next;
  return {
    ...next,
    ...(cuChanged && next.computerUse
      ? { computerUse: { ...next.computerUse, cursor: nextCuCursor } }
      : {}),
    ...(aibChanged ? { aiBrowserCursor: nextAibCursor } : {}),
  };
}

const MOBILE_NON_INTERACTIVE_INPUT_TYPES = new Set<PortalInputAction["type"]>([
  "ack",
  "config",
  "promptPermission",
]);

/**
 * Returns true if mobile may send `portal.input` for `item`.
 * Stream control (`ack`/`config`/`promptPermission`) remains permitted while user input on
 * OpenCU `computerUse` portals strictly requires `ownership === "user"`.
 */
export function canSendMobilePortalInput(
  item: Pick<PortalItem, "canInteract" | "computerUse" | "egoSpace"> | null | undefined,
  input?: Pick<PortalInputAction, "type">,
): boolean {
  if (item?.egoSpace?.pagePreview) return input?.type === "ack" || input?.type === "config";
  if (!item || !item.canInteract) return false;
  if (input && MOBILE_NON_INTERACTIVE_INPUT_TYPES.has(input.type)) return true;
  if (item.computerUse) {
    return item.computerUse.ownership === "user";
  }
  return true;
}

/**
 * Returns true if `item` should surface under `agentKey` on mobile: strictly scoped by
 * `agentKey` for regular portals while also including unowned CLI Computer Use sessions.
 */
export function isPortalVisibleForMobileAgent(
  item: Pick<PortalItem, "agentKey" | "computerUse">,
  agentKey?: string,
): boolean {
  if (!agentKey) return true;
  if (item.agentKey === agentKey) return true;
  return Boolean(item.computerUse && !item.agentKey);
}

function MobileAiCursorOverlay({
  portalId,
  cursor,
  ownership,
  boxW,
  boxH,
  imgW,
  imgH,
  zoom,
  panOffsetX,
  panOffsetY,
  onActiveChange,
}: {
  portalId: string;
  cursor?: BrowserCursorOverlay;
  ownership?: string;
  boxW: number;
  boxH: number;
  imgW?: number;
  imgH?: number;
  zoom: number;
  panOffsetX: number;
  panOffsetY: number;
  onActiveChange?: (active: boolean) => void;
}) {
  const p = usePalette();
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [ripplePos, setRipplePos] = useState<{ x: number; y: number } | null>(null);

  const animX = useRef(new Animated.Value(0)).current;
  const animY = useRef(new Animated.Value(0)).current;
  const opacityAnim = useRef(new Animated.Value(0)).current;
  const pressScale = useRef(new Animated.Value(1)).current;
  const ripple1Scale = useRef(new Animated.Value(0.35)).current;
  const ripple1Opacity = useRef(new Animated.Value(0)).current;
  const ripple2Scale = useRef(new Animated.Value(0.35)).current;
  const ripple2Opacity = useRef(new Animated.Value(0)).current;

  const hasMountedPosRef = useRef(false);
  const lastPortalIdRef = useRef(portalId);
  const lastRippleSigRef = useRef("");

  useEffect(() => {
    if (!cursor || ownership !== "agentWorking") return;
    const now = Date.now();
    setNowTick(now);
    const remaining = AI_CURSOR_STALE_MS - Math.max(0, now - cursor.at);
    if (remaining <= 0) return;
    const timer = setTimeout(() => setNowTick(Date.now()), remaining + 32);
    return () => clearTimeout(timer);
  }, [cursor?.at, ownership]);

  const visible = isFreshAiCursor(cursor, ownership, nowTick) && boxW > 0 && boxH > 0;

  useEffect(() => {
    onActiveChange?.(visible);
    return () => {
      onActiveChange?.(false);
    };
  }, [onActiveChange, visible]);

  const projected = useMemo(() => {
    if (!visible || !cursor) return null;
    const box = computeContainedBox(boxW, boxH, imgW, imgH);
    const vw = Number.isFinite(cursor.viewportW) && cursor.viewportW > 0 ? cursor.viewportW : imgW || box.drawW;
    const vh = Number.isFinite(cursor.viewportH) && cursor.viewportH > 0 ? cursor.viewportH : imgH || box.drawH;
    const nx = Math.min(1, Math.max(0, cursor.x / Math.max(1, vw)));
    const ny = Math.min(1, Math.max(0, cursor.y / Math.max(1, vh)));
    const rawX = boxW / 2 + panOffsetX + (box.drawX + nx * box.drawW - boxW / 2) * zoom;
    const rawY = boxH / 2 + panOffsetY + (box.drawY + ny * box.drawH - boxH / 2) * zoom;
    const x = Math.min(boxW, Math.max(0, rawX));
    const y = Math.min(boxH, Math.max(0, rawY));

    let targetBox: { left: number; top: number; width: number; height: number } | undefined;
    if (
      cursor.box &&
      Number.isFinite(cursor.box.x) &&
      Number.isFinite(cursor.box.y) &&
      Number.isFinite(cursor.box.width) &&
      Number.isFinite(cursor.box.height) &&
      cursor.box.width > 0 &&
      cursor.box.height > 0
    ) {
      const bx0 = Math.min(1, Math.max(0, cursor.box.x / Math.max(1, vw)));
      const by0 = Math.min(1, Math.max(0, cursor.box.y / Math.max(1, vh)));
      const bx1 = Math.min(1, Math.max(0, (cursor.box.x + cursor.box.width) / Math.max(1, vw)));
      const by1 = Math.min(1, Math.max(0, (cursor.box.y + cursor.box.height) / Math.max(1, vh)));
      const left = boxW / 2 + panOffsetX + (box.drawX + bx0 * box.drawW - boxW / 2) * zoom;
      const top = boxH / 2 + panOffsetY + (box.drawY + by0 * box.drawH - boxH / 2) * zoom;
      const right = boxW / 2 + panOffsetX + (box.drawX + bx1 * box.drawW - boxW / 2) * zoom;
      const bottom = boxH / 2 + panOffsetY + (box.drawY + by1 * box.drawH - boxH / 2) * zoom;
      targetBox = {
        left: Math.max(0, left),
        top: Math.max(0, top),
        width: Math.max(8, Math.min(boxW, right) - Math.max(0, left)),
        height: Math.max(8, Math.min(boxH, bottom) - Math.max(0, top)),
      };
    }

    return {
      x,
      y,
      opKind: classifyMobileCursorOp(cursor.op),
      label: sanitizeCursorLabel(cursor.label),
      targetBox,
    };
  }, [boxH, boxW, cursor, imgH, imgW, panOffsetX, panOffsetY, visible, zoom]);

  useEffect(() => {
    if (lastPortalIdRef.current !== portalId) {
      lastPortalIdRef.current = portalId;
      hasMountedPosRef.current = false;
      lastRippleSigRef.current = "";
      setRipplePos(null);
    }
    if (!visible || !projected || !cursor) {
      hasMountedPosRef.current = false;
      opacityAnim.setValue(0);
      ripple1Opacity.setValue(0);
      ripple2Opacity.setValue(0);
      setRipplePos(null);
      return;
    }

    if (!hasMountedPosRef.current) {
      hasMountedPosRef.current = true;
      animX.setValue(projected.x);
      animY.setValue(projected.y);
      Animated.timing(opacityAnim, {
        toValue: 1,
        duration: 130,
        easing: Easing.out(Easing.quad),
        useNativeDriver: true,
      }).start();
    } else {
      Animated.parallel([
        Animated.timing(animX, {
          toValue: projected.x,
          duration: 190,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
        Animated.timing(animY, {
          toValue: projected.y,
          duration: 190,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
      ]).start();
    }

    if (projected.opKind === "click" || projected.opKind === "dblclick") {
      const sig = `${portalId}:${cursor.at}:${projected.opKind}`;
      if (lastRippleSigRef.current !== sig) {
        lastRippleSigRef.current = sig;
        setRipplePos({ x: projected.x, y: projected.y });

        pressScale.setValue(1);
        Animated.sequence([
          Animated.timing(pressScale, { toValue: 0.84, duration: 75, easing: Easing.out(Easing.quad), useNativeDriver: true }),
          Animated.timing(pressScale, { toValue: 1, duration: 135, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
        ]).start();

        ripple1Scale.setValue(0.35);
        ripple1Opacity.setValue(0.88);
        Animated.parallel([
          Animated.timing(ripple1Scale, { toValue: 1.85, duration: 430, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
          Animated.timing(ripple1Opacity, { toValue: 0, duration: 430, easing: Easing.out(Easing.quad), useNativeDriver: true }),
        ]).start();

        if (projected.opKind === "dblclick") {
          ripple2Scale.setValue(0.35);
          ripple2Opacity.setValue(0);
          Animated.sequence([
            Animated.delay(110),
            Animated.parallel([
              Animated.timing(ripple2Scale, { toValue: 2.05, duration: 440, easing: Easing.out(Easing.cubic), useNativeDriver: true }),
              Animated.sequence([
                Animated.timing(ripple2Opacity, { toValue: 0.8, duration: 40, useNativeDriver: true }),
                Animated.timing(ripple2Opacity, { toValue: 0, duration: 400, easing: Easing.out(Easing.quad), useNativeDriver: true }),
              ]),
            ]),
          ]).start();
        }
      }
    }
  }, [
    animX,
    animY,
    cursor,
    opacityAnim,
    portalId,
    pressScale,
    projected,
    ripple1Opacity,
    ripple1Scale,
    ripple2Opacity,
    ripple2Scale,
    visible,
  ]);

  if (!visible || !projected || ownership !== "agentWorking") return null;

  const flipPillLeft = projected.x > boxW - 116;

  return (
    <View pointerEvents="none" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, overflow: "hidden" }}>
      {projected.targetBox ? (
        <View
          style={{
            position: "absolute",
            left: projected.targetBox.left,
            top: projected.targetBox.top,
            width: projected.targetBox.width,
            height: projected.targetBox.height,
            borderRadius: 6,
            borderWidth: 1.5,
            borderColor: p.primary,
            backgroundColor: p.accentContainer,
            opacity: 0.24,
          }}
        />
      ) : null}

      {ripplePos ? (
        <>
          <Animated.View
            style={{
              position: "absolute",
              left: ripplePos.x - 18,
              top: ripplePos.y - 18,
              width: 36,
              height: 36,
              borderRadius: 18,
              borderWidth: 2,
              borderColor: p.primary,
              backgroundColor: p.accentContainer,
              opacity: ripple1Opacity,
              transform: [{ scale: ripple1Scale }],
            }}
          />
          <Animated.View
            style={{
              position: "absolute",
              left: ripplePos.x - 18,
              top: ripplePos.y - 18,
              width: 36,
              height: 36,
              borderRadius: 18,
              borderWidth: 1.5,
              borderColor: p.accentText,
              opacity: ripple2Opacity,
              transform: [{ scale: ripple2Scale }],
            }}
          />
        </>
      ) : null}

      <Animated.View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          opacity: opacityAnim,
          transform: [{ translateX: animX }, { translateY: animY }],
        }}
      >
        <Animated.View
          style={{
            marginLeft: -2.5,
            marginTop: -1.8,
            transform: [{ scale: pressScale }],
          }}
        >
          <Svg width={20} height={22} viewBox="0 0 20 22" fill="none">
            <Path
              d="M2.5 1.8L17.4 10.6L10.3 12.1L7.3 19.2L2.5 1.8Z"
              fill={p.primary}
              stroke={p.surface}
              strokeWidth={1.6}
              strokeLinejoin="round"
            />
          </Svg>
        </Animated.View>
        {projected.label ? (
          <View
            style={{
              position: "absolute",
              top: 18,
              ...(flipPillLeft ? { right: 6 } : { left: 14 }),
              maxWidth: 112,
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: radius.pill,
              backgroundColor: p.primary,
              borderWidth: 1,
              borderColor: p.surface,
            }}
          >
            <Text numberOfLines={1} style={{ fontSize: 10.5, fontFamily: fonts.bodyBold, color: p.onPrimary }}>
              {projected.label}
            </Text>
          </View>
        ) : null}
      </Animated.View>
    </View>
  );
}

function egoPhaseText(phase?: string): string {
  switch (phase) {
    case "handoff":
      return "等你接管";
    case "user":
      return "已移交";
    case "finished":
      return "已完成";
    case "idle":
      return "空间就绪";
    default:
      return "AI 操作中";
  }
}

function computeContainedBox(boxW: number, boxH: number, imgW?: number, imgH?: number): {
  drawX: number;
  drawY: number;
  drawW: number;
  drawH: number;
} {
  if (boxW <= 0 || boxH <= 0) return { drawX: 0, drawY: 0, drawW: 1, drawH: 1 };
  let drawX = 0;
  let drawY = 0;
  let drawW = boxW;
  let drawH = boxH;
  if (imgW && imgH && imgW > 0 && imgH > 0) {
    const imgAspect = imgW / imgH;
    const boxAspect = boxW / boxH;
    if (boxAspect > imgAspect) {
      drawH = boxH;
      drawW = boxH * imgAspect;
      drawX = (boxW - drawW) / 2;
    } else {
      drawW = boxW;
      drawH = boxW / imgAspect;
      drawY = (boxH - drawH) / 2;
    }
  }
  return { drawX, drawY, drawW: Math.max(1, drawW), drawH: Math.max(1, drawH) };
}

function mapContainedTap(opts: {
  locationX: number;
  locationY: number;
  boxW: number;
  boxH: number;
  imgW?: number;
  imgH?: number;
  zoom?: number;
  panX?: number;
  panY?: number;
}): { nx: number; ny: number } {
  const { locationX, locationY, boxW, boxH, imgW, imgH, zoom = 1, panX = 0, panY = 0 } = opts;
  const { drawX, drawY, drawW, drawH } = computeContainedBox(boxW, boxH, imgW, imgH);
  const z = Math.max(1, zoom);
  const ux = (locationX - boxW / 2 - panX) / z + boxW / 2;
  const uy = (locationY - boxH / 2 - panY) / z + boxH / 2;
  return {
    nx: Math.min(1, Math.max(0, (ux - drawX) / drawW)),
    ny: Math.min(1, Math.max(0, (uy - drawY) / drawH)),
  };
}

function stepMobileCursor(
  cur: { nx: number; ny: number },
  dx: number,
  dy: number,
  boxW: number,
  boxH: number,
): { nx: number; ny: number } {
  const speed = Math.hypot(dx, dy);
  const gain = speed > 14 ? 1.85 : speed > 5 ? 1.35 : 1.05;
  return {
    nx: Math.min(1, Math.max(0, cur.nx + (dx * gain) / Math.max(180, boxW))),
    ny: Math.min(1, Math.max(0, cur.ny + (dy * gain) / Math.max(140, boxH))),
  };
}

const unsupportedPortalHosts = new Map<string, string>();

function hostVersionKey(hostId: string, appVersion?: string): string {
  return `${hostId}:${appVersion ?? ""}`;
}

export function useAgentPortals(hostId: string, agentKey: string, hostVersion?: string): {
  items: PortalItem[];
  unsupported: boolean;
  refresh: () => void;
} {
  const [items, setItems] = useState<PortalItem[]>([]);
  const verKey = hostVersionKey(hostId, hostVersion);
  const [unsupported, setUnsupported] = useState(() => unsupportedPortalHosts.get(hostId) === verKey);
  const lastRawCursorByKeyRef = useRef<Map<string, MobileCursorClockEntry>>(new Map());

  const refresh = useCallback(() => {
    if (unsupportedPortalHosts.get(hostId) === verKey) {
      setUnsupported(true);
      setItems([]);
      return;
    }
    void call(hostId, "portal.list", {})
      .then((res) => {
        unsupportedPortalHosts.delete(hostId);
        setUnsupported(false);
        const visible = (res.items ?? []).filter((it) => isPortalVisibleForMobileAgent(it, agentKey));
        setItems(visible.map((it) => normalizeIncomingPortalItemCursor(it, lastRawCursorByKeyRef.current)));
      })
      .catch((e: { code?: string; message?: string }) => {
        if (e?.code === "unsupported" || /unknown method\s+portal\./i.test(String(e?.message ?? ""))) {
          unsupportedPortalHosts.set(hostId, verKey);
          setUnsupported(true);
          setItems([]);
        }
      });
  }, [agentKey, hostId, verKey]);

  useEffect(() => {
    lastRawCursorByKeyRef.current.clear();
    refresh();
    if (unsupportedPortalHosts.get(hostId) === verKey) return;
    const unsub = subscribe(hostId, "portal", {}, (raw) => {
      const ev = raw as Partial<PortalStreamEvent>;
      if (ev?.kind !== "portal_event" || !ev.item) return;
      const item = ev.item;
      const isUnownedComputerUse = Boolean(item.computerUse && !item.agentKey);
      if (!isUnownedComputerUse) {
        if (agentKey && item.agentKey !== agentKey) return;
      }
      if (ev.action === "closed" || ev.action === "opened") {
        lastRawCursorByKeyRef.current.delete(`${item.id}:cu`);
        lastRawCursorByKeyRef.current.delete(`${item.id}:aib`);
      }
      setItems((prev) => {
        if (ev.action === "closed") return prev.filter((x) => x.id !== item.id);
        const normalized = normalizeIncomingPortalItemCursor(item, lastRawCursorByKeyRef.current);
        const idx = prev.findIndex((x) => x.id === item.id);
        if (idx < 0) return [normalized, ...prev];
        const next = [...prev];
        next[idx] = normalized;
        return next;
      });
    });
    return unsub;
  }, [agentKey, hostId, refresh, verKey]);

  return { items, unsupported, refresh };
}

export function MobilePortalBanner({
  agent,
  items,
  onOpenModal,
}: {
  agent: Agent;
  items: PortalItem[];
  onOpenModal: (item?: PortalItem) => void;
}) {
  const p = usePalette();
  const portalDisplayMode = useSettings((x) => x.portalDisplayMode);
  const top = items[0];
  useLive((s) => s.direct[top?.hostId ?? agent.deviceId]);
  const transport = getDirectTransportInfo(top?.hostId ?? agent.deviceId);
  const cuTone = top?.computerUse ? cuOwnershipTone(top.computerUse.ownership, p) : null;
  if (!top || portalDisplayMode === "collapsed") {
    return (
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", paddingHorizontal: space.lg, paddingTop: 2 }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={top ? `展开跨端回传画面 (${items.length})` : "打开跨端回传画面"}
          onPress={() => onOpenModal(top ?? undefined)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            paddingHorizontal: 10,
            paddingVertical: 5,
            borderRadius: radius.pill,
            backgroundColor: pressed ? p.surface3 : cuTone ? cuTone.bg : top ? p.accentContainer : p.surface2,
            borderWidth: 1,
            borderColor: cuTone ? cuTone.border : p.divider,
          })}
        >
          <MaterialCommunityIcons name={top ? portalItemIcon(top) : "monitor"} size={14} color={cuTone ? cuTone.fg : p.accentText} />
          <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: cuTone ? cuTone.fg : p.accentText }}>
            {top
              ? top.computerUse
                ? `${cuPlatformModeLabel(top.computerUse)} · ${cuOwnershipLabel(top.computerUse.ownership)}`
                : top.egoSpace
                  ? `EG · ${egoPhaseText(top.egoSpace.phase)}`
                  : `回传窗口 · ${items.length}`
              : "回传窗口"}
          </Text>
        </Pressable>
      </View>
    );
  }
  const egoBannerSummary = top.egoSpace
    ? [
        egoPhaseText(top.egoSpace.phase),
        top.egoSpace.spaceId !== undefined ? `#${top.egoSpace.spaceId}` : undefined,
        top.egoSpace.activeTabTitle || top.egoSpace.lastAction,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const cuBannerSummary = top.computerUse
    ? [
        top.computerUse.targetApp,
        top.computerUse.ownership === "agentHandoff"
          ? top.computerUse.handoffReason
          : top.computerUse.statusText,
        top.computerUse.consentPending ? `待授权: ${top.computerUse.consentPending.app}` : undefined,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`展开回传窗口 ${top.title}`}
      onPress={() => onOpenModal(top)}
      style={({ pressed }) => ({
        marginHorizontal: space.lg,
        marginTop: space.xs,
        marginBottom: 2,
        paddingHorizontal: space.md,
        paddingVertical: 8,
        borderRadius: radius.md,
        backgroundColor: pressed ? p.surface3 : p.accentContainer,
        borderWidth: 1,
        borderColor: cuTone ? cuTone.border : p.divider,
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
      })}
    >
      <MaterialCommunityIcons name={portalItemIcon(top)} size={18} color={cuTone ? cuTone.fg : p.accentText} />
      <View style={{ flex: 1, minWidth: 0, gap: top.computerUse ? 3 : 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
            {top.title}
          </Text>
          {top.computerUse && cuTone ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 1,
                borderRadius: radius.pill,
                backgroundColor: cuTone.bg,
                borderWidth: 1,
                borderColor: cuTone.border,
              }}
            >
              <Text style={{ fontSize: 10.5, fontFamily: fonts.bodyBold, color: cuTone.fg }}>
                {cuOwnershipLabel(top.computerUse.ownership)}
              </Text>
            </View>
          ) : null}
        </View>
        <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
          {items.length > 1 ? `${items.length} 个回传会话 · ` : ""}
          {top.computerUse
            ? `${cuPlatformModeLabel(top.computerUse)}${cuBannerSummary ? ` · ${cuBannerSummary}` : " · 点击展开操作"}`
            : top.egoSpace
              ? egoBannerSummary
              : `${transport.label} · 点击展开操作`}
        </Text>
      </View>
      <MaterialCommunityIcons name="chevron-right" size={18} color={p.accentText} />
    </Pressable>
  );
}

export function MobilePortalModal({
  visible,
  agent,
  items,
  initialItem,
  onDismiss,
  onChanged,
}: {
  visible: boolean;
  agent: Agent;
  items: PortalItem[];
  initialItem?: PortalItem | null;
  onDismiss: () => void;
  onChanged: () => void;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  useLive((s) => s.direct[agent.deviceId]);
  const relayRttMs = useLive((s) => s.rttMs);
  const [selectedId, setSelectedId] = useState<string | null>(initialItem?.id ?? null);
  const [itemPatch, setItemPatch] = useState<PortalItem | null>(null);
  const [frame, setFrame] = useState<PortalFramePayload | null>(null);
  const [heartbeat, setHeartbeat] = useState<PortalHeartbeatPayload | null>(null);
  const [metrics, setMetrics] = useState<{ fps: number; kbps: number }>({ fps: 0, kbps: 0 });
  const [, setTransportTick] = useState(0);
  const [boxSize, setBoxSize] = useState({ width: 320, height: 240 });
  const [urlInput, setUrlInput] = useState("");
  const [textInput, setTextInput] = useState("");
  const [newUrlInput, setNewUrlInput] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cuActionBusy, setCuActionBusy] = useState<"takeover" | "resume" | "stop" | null>(null);
  const [aiCursorActive, setAiCursorActive] = useState(false);

  // UU-style remote controls
  const [windows, setWindows] = useState<RemoteWindowInfo[]>([]);
  const [caps, setCaps] = useState<HostPortalCapabilities | null>(null);
  const [controlMode, setControlMode] = useState<"trackpad" | "touch" | "view">("trackpad");
  const [presetId, setPresetId] = useState<string>("hd30");
  const [zoom, setZoom] = useState<1 | 2>(1);
  const [cursorNxNy, setCursorNxNy] = useState<{ nx: number; ny: number }>({ nx: 0.5, ny: 0.5 });
  const [dragLocked, setDragLocked] = useState(false);
  const [stageTouching, setStageTouching] = useState(false);
  const [latchedMods, setLatchedMods] = useState<string[]>([]);
  const [clipInfo, setClipInfo] = useState<string | null>(null);

  // Reveal / file preview state
  const [dirPath, setDirPath] = useState(agent.cwd || "~");
  const [parentDir, setParentDir] = useState<string | null>(null);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [previewTitle, setPreviewTitle] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const [p2pUrl, setP2pUrl] = useState<string | null>(null);
  const previewLoadAbortRef = useRef<AbortController | null>(null);
  const lastRawCursorByKeyRef = useRef<Map<string, MobileCursorClockEntry>>(new Map());

  useEffect(() => {
    if (!visible) {
      previewLoadAbortRef.current?.abort();
      previewLoadAbortRef.current = null;
      lastRawCursorByKeyRef.current.clear();
    }
    return () => {
      previewLoadAbortRef.current?.abort();
      previewLoadAbortRef.current = null;
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    if (initialItem) setSelectedId(initialItem.id);
    else if (!selectedId || !items.some((x) => x.id === selectedId)) setSelectedId(items[0]?.id ?? null);
  }, [initialItem, items, selectedId, visible]);

  useEffect(() => {
    if (!visible) return;
    ensureDirectLinkNow(agent.deviceId);
    const timer = setInterval(() => setTransportTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [agent.deviceId, visible]);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    void call(agent.deviceId, "portal.list", { includeWindows: true })
      .then((res) => {
        if (!alive) return;
        setWindows(res.windows ?? []);
        setCaps(res.capabilities ?? null);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [agent.deviceId, visible]);

  const baseActive = items.find((x) => x.id === selectedId) ?? items[0] ?? null;
  const active = baseActive && itemPatch && itemPatch.id === baseActive.id ? itemPatch : baseActive;

  const activePreset = MOBILE_PRESETS.find((x) => x.id === presetId) ?? MOBILE_PRESETS[1]!;
  const presetRef = useRef(activePreset);
  presetRef.current = activePreset;

  const fetchFrameOnce = useCallback(async () => {
    if (!active) return;
    try {
      const cfg = presetRef.current;
      const res = await call(
        agent.deviceId,
        "portal.frame",
        { portalId: active.id, maxWidth: cfg.maxWidth, quality: cfg.quality, showCursor: true },
        12_000,
      );
      if (res.item) setItemPatch(normalizeIncomingPortalItemCursor(res.item, lastRawCursorByKeyRef.current));
      if (res.frame) setFrame(res.frame);
    } catch (e) {
      setErr(friendlyError(e));
    }
  }, [active, agent.deviceId]);

  const statSamplesRef = useRef<Array<{ at: number; bytes: number }>>([]);
  const lastFrameSeqRef = useRef(-1);

  const recomputeMetrics = useCallback(() => {
    const now = Date.now();
    const kept = statSamplesRef.current.filter((s) => now - s.at <= 1000);
    statSamplesRef.current = kept;
    const fps = kept.length;
    const totalBytes = kept.reduce((acc, s) => acc + s.bytes, 0);
    const kbps = Math.round(totalBytes / 1024);
    setMetrics((prev) => (prev.fps === fps && prev.kbps === kbps ? prev : { fps, kbps }));
  }, []);

  useEffect(() => {
    setDragLocked(false);
    setLatchedMods([]);
    setClipInfo(null);
    setCuActionBusy(null);
    setZoom(1);
    setHeartbeat(null);
    statSamplesRef.current = [];
    lastFrameSeqRef.current = -1;
    lastRawCursorByKeyRef.current.clear();
    setMetrics({ fps: 0, kbps: 0 });
  }, [active?.id]);

  useEffect(() => {
    if (!visible || !active || (active.kind !== "browser" && active.kind !== "window")) return;
    const timer = setInterval(recomputeMetrics, 500);
    return () => clearInterval(timer);
  }, [active?.id, active?.kind, recomputeMetrics, visible]);

  useEffect(() => {
    if (!visible || !active) return;
    setErr(null);
    setItemPatch(null);
    setUrlInput(active.url ?? "");
    if (active.kind !== "browser" && active.kind !== "window") {
      setFrame(null);
      return;
    }
    let alive = true;
    let ackInFlight = false;
    let pendingAckSeq = 0;
    let lastAckedSeq = 0;
    const cfg = presetRef.current;

    const flushAck = () => {
      if (!alive || ackInFlight || pendingAckSeq <= lastAckedSeq) return;
      const seq = pendingAckSeq;
      ackInFlight = true;
      lastAckedSeq = seq;
      // The active transport bounds this receipt by the host's next probe.
      void call(agent.deviceId, "portal.input", { portalId: active.id, input: { type: "ack", seq } })
        .catch(() => {})
        .finally(() => {
          ackInFlight = false;
          if (alive && pendingAckSeq > lastAckedSeq) flushAck();
        });
    };

    const progress = new PortalFrameProgress();
    let capturing = false;
    const capture = () => {
      if (capturing || !alive) return;
      capturing = true;
      void call(
        agent.deviceId,
        "portal.frame",
        { portalId: active.id, maxWidth: cfg.maxWidth, quality: cfg.quality, showCursor: true },
        12_000,
      )
        .then((res) => {
          if (!alive) return;
          if (res.item) setItemPatch(normalizeIncomingPortalItemCursor(res.item, lastRawCursorByKeyRef.current));
          if (res.frame && res.frame.portalId === active.id && progress.accept(res.frame.seq)) setFrame(res.frame);
        })
        .catch(() => {})
        .finally(() => { capturing = false; });
    };
    capture();
    const unsub = subscribe(
      agent.deviceId,
      "portal",
      { portalId: active.id, fps: cfg.fps, maxWidth: cfg.maxWidth, quality: cfg.quality, showCursor: true },
      (raw) => {
        const ev = raw as Partial<PortalStreamEvent>;
        if (!alive || !ev) return;
        if (ev.kind === "portal_event" && ev.item && ev.item.id === active.id) {
          if (ev.action === "opened" || ev.action === "closed") {
            lastRawCursorByKeyRef.current.delete(`${ev.item.id}:cu`);
            lastRawCursorByKeyRef.current.delete(`${ev.item.id}:aib`);
          }
          setItemPatch(normalizeIncomingPortalItemCursor(ev.item, lastRawCursorByKeyRef.current));
        } else if (ev.kind === "portal_heartbeat" && ev.portalId === active.id) {
          setHeartbeat(ev as PortalHeartbeatPayload);
          if (ev.idle && !capturing && progress.requestRepair(ev.lastSentSeq)) capture();
        } else if (ev.kind === "portal_frame" && ev.portalId === active.id && ev.data) {
          const f = ev as PortalFramePayload;
          if (!progress.accept(f.seq)) return;
          setFrame(f);
          if (typeof f.seq === "number") {
            if (f.seq !== lastFrameSeqRef.current) {
              lastFrameSeqRef.current = f.seq;
              const bytes = f.byteLength ?? Math.round((f.data.length * 3) / 4);
              statSamplesRef.current.push({ at: Date.now(), bytes });
              recomputeMetrics();
            }
            if (f.seq > pendingAckSeq) {
              pendingAckSeq = f.seq;
              flushAck();
            }
          }
        }
      },
    );
    return () => {
      alive = false;
      unsub();
    };
  }, [active?.id, active?.kind, active?.url, agent.deviceId, recomputeMetrics, visible]);

  const loadPreviewFile = useCallback(
    async (relOrAbs: string) => {
      previewLoadAbortRef.current?.abort();
      const ctrl = new AbortController();
      previewLoadAbortRef.current = ctrl;
      setPreviewTitle(relOrAbs.split(/[\\/]/).pop() || relOrAbs);
      setPreviewText(null);
      setPreviewImg(null);
      setP2pUrl(null);
      try {
        const ep = getDirectEndpoint(agent.deviceId);
        const html = /\.html?$/i.test(relOrAbs);
        if (ep) {
          const ticket = await call(agent.deviceId, "portal.fileTicket", { agent: agent.key, path: relOrAbs }).catch(() => null);
          if (ctrl.signal.aborted) return;
          if (ticket) {
            const host = ep.addr.includes(":") ? `[${ep.addr}]` : ep.addr;
            const entry = ticket.entryPath ? `/${encodeURIComponent(ticket.entryPath)}` : "";
            setP2pUrl(`http://${host}:${ep.port}${DIRECT_PORTAL_FS_PREFIX}/${encodeURIComponent(ticket.token)}${entry}`);
            if (html) {
              const prefix = ticket.size ? await call(agent.deviceId, "files.read", {
                agent: agent.key, path: relOrAbs, offset: 0, maxBytes: HTML_SNIPPET_BYTES,
              }).catch(() => null) : null;
              if (!ctrl.signal.aborted) setPreviewText(mobileHtmlSummary(prefix?.text ?? "", ticket.size > 0));
              return;
            }
          }
        }
        if (html) {
          const b = await call(agent.deviceId, "portal.bundleHtml", { agent: agent.key, path: relOrAbs });
          if (!ctrl.signal.aborted) setPreviewText(mobileHtmlSummary(b?.html ?? "", false));
          return;
        }
        const full = await loadFileFull(
          ({ offset, maxBytes }) =>
            call(agent.deviceId, "files.read", {
              agent: agent.key,
              path: relOrAbs,
              offset,
              maxBytes,
            }),
          { signal: ctrl.signal },
        );
        if (ctrl.signal.aborted) return;
        const f = full.slice;
        if (f.kind === "image" && f.base64 && f.mime) {
          setPreviewImg(`data:${f.mime};base64,${f.base64}`);
        } else if (!f.binary && f.text !== undefined) {
          setPreviewText(
            full.cappedBySafetyCeiling
              ? `${full.text}\n\n[已截断：仅显示前 ${Math.round(full.loadedBytes / 1024)} KB]`
              : full.partialError
                ? `${full.text}\n\n[读取中断：${full.partialError.message}]`
                : full.text,
          );
        } else {
          setPreviewText(`(${f.mime ?? "binary"}, ${f.size} bytes)`);
        }
      } catch (e) {
        if (ctrl.signal.aborted || isAbortError(e)) return;
        setPreviewText(friendlyError(e));
      }
    },
    [agent.deviceId, agent.key],
  );

  useEffect(() => {
    if (!visible || !active || (active.kind !== "reveal" && active.kind !== "file" && active.kind !== "html")) return;
    if (active.kind === "reveal") {
      const startDir = active.parentDir || active.targetPath || agent.cwd || "~";
      setDirPath(startDir);
      void call(agent.deviceId, "portal.dirList", { portalId: active.id, agent: agent.key, path: startDir })
        .then((res) => {
          setDirPath(res.dirPath);
          setParentDir(res.parentDir);
          setEntries(res.entries);
        })
        .catch((e) => setErr(friendlyError(e)));
    }
    if (active.targetPath) void loadPreviewFile(active.targetPath);
  }, [active?.id, active?.kind, active?.parentDir, active?.targetPath, agent.cwd, agent.deviceId, agent.key, loadPreviewFile, visible]);

  const sendInput = useCallback(
    async (input: PortalInputAction): Promise<{ clipboardText?: string } | null> => {
      if (!active || !canSendMobilePortalInput(active, input)) return null;
      try {
        const res = await call(agent.deviceId, "portal.input", { portalId: active.id, input }, 10_000);
        if (res.url) setUrlInput(res.url);
        return res;
      } catch (e) {
        if (input.type !== "pointer" || (input.action !== "move" && input.action !== "drag")) {
          setErr(friendlyError(e));
        }
        return null;
      }
    },
    [active, agent.deviceId],
  );

  const openNew = useCallback(
    async (kind: "browser" | "window", target?: string, customTitle?: string) => {
      setBusy(true);
      setErr(null);
      try {
        const res = await call(agent.deviceId, "portal.open", {
          agent: agent.key,
          kind,
          ...(kind === "browser" ? { url: target } : { windowId: target || "screen:0", ...(customTitle ? { title: customTitle } : {}) }),
        });
        setSelectedId(res.item.id);
        onChanged();
      } catch (e) {
        const errObj = e as { code?: string; message?: string };
        if (errObj?.code === "unsupported" || /unknown method\s+portal\./i.test(String(errObj?.message ?? ""))) {
          setErr("这台电脑的 hrp 版本较旧，暂不支持跨端窗口回传，请先更新工具");
        } else {
          setErr(friendlyError(e));
        }
      } finally {
        setBusy(false);
      }
    },
    [agent.deviceId, agent.key, onChanged],
  );

  const closeCurrent = useCallback(async () => {
    if (!active) return;
    await call(agent.deviceId, "portal.close", { portalId: active.id }).catch(() => {});
    setSelectedId(null);
    onChanged();
  }, [active, agent.deviceId, onChanged]);

  const handleCuTakeover = useCallback(async () => {
    const cu = active?.computerUse;
    if (!active || !cu || cuActionBusy) return;
    if (cu.ownership !== "agentWorking" && cu.ownership !== "agentHandoff") return;
    setCuActionBusy("takeover");
    setErr(null);
    try {
      const res = await call(agent.deviceId, "cu.takeover", { sessionId: cu.sessionId, actor: "user" }, 10_000);
      setItemPatch((prev) => {
        const base = prev && prev.id === active.id ? prev : active;
        if (!base.computerUse) return base;
        return {
          ...base,
          computerUse: { ...base.computerUse, ownership: res.ownership, cursor: undefined },
        };
      });
      if (controlMode === "view") {
        setControlMode(cu.platform === "android" ? "touch" : "trackpad");
      }
      setClipInfo("已接管，可直接操作远端画面");
      onChanged();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setCuActionBusy(null);
    }
  }, [active, agent.deviceId, controlMode, cuActionBusy, onChanged]);

  const handleCuResume = useCallback(async () => {
    const cu = active?.computerUse;
    if (!active || !cu || cuActionBusy || cu.ownership !== "user") return;
    setCuActionBusy("resume");
    setErr(null);
    try {
      const res = await call(agent.deviceId, "cu.resume", { sessionId: cu.sessionId, actor: "user" }, 10_000);
      setItemPatch((prev) => {
        const base = prev && prev.id === active.id ? prev : active;
        if (!base.computerUse) return base;
        return {
          ...base,
          computerUse: { ...base.computerUse, ownership: res.ownership },
        };
      });
      setClipInfo("已交还 AI 继续执行");
      onChanged();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setCuActionBusy(null);
    }
  }, [active, agent.deviceId, cuActionBusy, onChanged]);

  const handleCuStop = useCallback(async () => {
    const cu = active?.computerUse;
    if (!active || !cu || cuActionBusy || cu.ownership === "stoppedByPerson") return;
    setCuActionBusy("stop");
    setErr(null);
    try {
      const res = await call(agent.deviceId, "cu.stop", { sessionId: cu.sessionId, actor: "user" }, 10_000);
      setItemPatch((prev) => {
        const base = prev && prev.id === active.id ? prev : active;
        if (!base.computerUse) return base;
        return {
          ...base,
          computerUse: {
            ...base.computerUse,
            ownership: res.ownership ?? "stoppedByPerson",
            stopCode: "STOPPED_BY_PERSON",
            cursor: undefined,
          },
        };
      });
      setClipInfo("已人工急停，AI 操作已终止");
      onChanged();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setCuActionBusy(null);
    }
  }, [active, agent.deviceId, cuActionBusy, onChanged]);

  const toggleMod = (mod: string) => {
    setLatchedMods((prev) => (prev.includes(mod) ? prev.filter((x) => x !== mod) : [...prev, mod]));
  };

  const sendQuickKey = (key: string, fixedMods: string[] = []) => {
    if (!canSendMobilePortalInput(active, { type: "key" })) return;
    const mods = Array.from(new Set([...fixedMods, ...latchedMods]));
    void sendInput({
      type: "key",
      key,
      action: "press",
      ...(mods.length ? { modifiers: mods } : {}),
    });
    if (latchedMods.length) setLatchedMods([]);
  };

  const handleToggleDragLock = () => {
    if (!canSendMobilePortalInput(active, { type: "pointer" })) return;
    const next = !dragLocked;
    setDragLocked(next);
    void sendInput({
      type: "pointer",
      action: next ? "down" : "up",
      nx: cursorNxNy.nx,
      ny: cursorNxNy.ny,
      button: "left",
    });
  };

  const handleSelectPreset = (nextId: string) => {
    setPresetId(nextId);
    const next = MOBILE_PRESETS.find((x) => x.id === nextId);
    if (!next || !active) return;
    void sendInput({
      type: "config",
      fps: next.fps,
      maxWidth: next.maxWidth,
      quality: next.quality,
      showCursor: true,
    });
  };

  const handlePushClipboard = async () => {
    if (!canSendMobilePortalInput(active, { type: "clipboard" })) return;
    try {
      const local = (await Clipboard.getStringAsync()) || textInput;
      if (!local) {
        setClipInfo("本机剪贴板为空，可先输入文字后再同步");
        return;
      }
      await sendInput({ type: "clipboard", action: "set", text: local });
      setClipInfo(`已同步到远端剪贴板（${local.length} 字符）`);
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  const handlePullClipboard = async () => {
    if (!canSendMobilePortalInput(active, { type: "clipboard" })) return;
    try {
      const res = await sendInput({ type: "clipboard", action: "get" });
      const txt = res?.clipboardText;
      if (!txt) {
        setClipInfo("远端剪贴板暂无文本内容");
        return;
      }
      await Clipboard.setStringAsync(txt);
      const preview = txt.replace(/\s+/g, " ").slice(0, 28);
      setClipInfo(`已拉取远端剪贴板：${preview}${txt.length > 28 ? "…" : ""}`);
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  const readOnlySpace = Boolean(active?.egoSpace && (!active.canInteract || active.egoSpace.pagePreview));
  const cuInteractive = !readOnlySpace && (!active?.computerUse || active.computerUse.ownership === "user");
  const effectiveControlMode: "trackpad" | "touch" | "view" = cuInteractive ? controlMode : "view";

  // Refs so PanResponder always accesses fresh coordinates & settings without recreating responder per move.
  const controlModeRef = useRef(effectiveControlMode);
  controlModeRef.current = effectiveControlMode;
  const cursorRef = useRef(cursorNxNy);
  cursorRef.current = cursorNxNy;
  const boxSizeRef = useRef(boxSize);
  boxSizeRef.current = boxSize;
  const dragLockRef = useRef(dragLocked);
  dragLockRef.current = dragLocked;
  const latchedModsRef = useRef(latchedMods);
  latchedModsRef.current = latchedMods;
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;
  const panStateRef = useRef({ prevDx: 0, prevDy: 0, downAt: 0, movedPx: 0, lastSentAt: 0 });
  const moveInFlightRef = useRef(false);
  const pendingMoveRef = useRef<{ action: "move" | "drag"; nx: number; ny: number } | null>(null);
  const deviceIdRef = useRef(agent.deviceId);
  deviceIdRef.current = agent.deviceId;

  const flushTrackpadMove = useCallback(() => {
    if (moveInFlightRef.current) return;
    const pend = pendingMoveRef.current;
    if (!pend) return;
    const now = Date.now();
    const minInterval = getDirectTransportInfo(deviceIdRef.current).isDirect ? 14 : 26;
    const wait = minInterval - (now - panStateRef.current.lastSentAt);
    if (wait > 0) {
      setTimeout(flushTrackpadMove, wait);
      return;
    }
    panStateRef.current.lastSentAt = now;
    pendingMoveRef.current = null;
    moveInFlightRef.current = true;
    void sendInputRef
      .current({
        type: "pointer",
        action: pend.action,
        nx: pend.nx,
        ny: pend.ny,
        button: "left",
      })
      .finally(() => {
        moveInFlightRef.current = false;
        if (pendingMoveRef.current) flushTrackpadMove();
      });
  }, []);
  const flushTrackpadMoveRef = useRef(flushTrackpadMove);
  flushTrackpadMoveRef.current = flushTrackpadMove;

  const trackpadResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => controlModeRef.current === "trackpad",
        onMoveShouldSetPanResponder: () => controlModeRef.current === "trackpad",
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: () => {
          setStageTouching(true);
          pendingMoveRef.current = null;
          panStateRef.current = { prevDx: 0, prevDy: 0, downAt: Date.now(), movedPx: 0, lastSentAt: 0 };
        },
        onPanResponderMove: (_evt, g) => {
          const st = panStateRef.current;
          const ddx = g.dx - st.prevDx;
          const ddy = g.dy - st.prevDy;
          st.prevDx = g.dx;
          st.prevDy = g.dy;
          st.movedPx += Math.hypot(ddx, ddy);
          const next = stepMobileCursor(cursorRef.current, ddx, ddy, boxSizeRef.current.width, boxSizeRef.current.height);
          cursorRef.current = next;
          setCursorNxNy(next);
          pendingMoveRef.current = {
            action: dragLockRef.current ? "drag" : "move",
            nx: next.nx,
            ny: next.ny,
          };
          flushTrackpadMoveRef.current();
        },
        onPanResponderRelease: (_evt, g) => {
          setStageTouching(false);
          const st = panStateRef.current;
          const dt = Date.now() - st.downAt;
          const pt = cursorRef.current;
          if (Math.hypot(g.dx, g.dy) < 8 && st.movedPx < 10 && dt < 260) {
            pendingMoveRef.current = null;
            const mods = latchedModsRef.current;
            void sendInputRef.current({
              type: "pointer",
              action: "click",
              nx: pt.nx,
              ny: pt.ny,
              button: "left",
              ...(mods.length ? { modifiers: mods } : {}),
            });
            if (mods.length) setLatchedMods([]);
          } else {
            pendingMoveRef.current = {
              action: dragLockRef.current ? "drag" : "move",
              nx: pt.nx,
              ny: pt.ny,
            };
            flushTrackpadMoveRef.current();
          }
        },
        onPanResponderTerminate: () => {
          setStageTouching(false);
        },
      }),
    [],
  );

  const containedBox = computeContainedBox(boxSize.width, boxSize.height, frame?.width, frame?.height);
  const panOffsetX = zoom > 1 ? Math.max(-containedBox.drawW * 0.45, Math.min(containedBox.drawW * 0.45, (0.5 - cursorNxNy.nx) * containedBox.drawW * 0.8)) : 0;
  const panOffsetY = zoom > 1 ? Math.max(-containedBox.drawH * 0.45, Math.min(containedBox.drawH * 0.45, (0.5 - cursorNxNy.ny) * containedBox.drawH * 0.8)) : 0;
  const cursorBoxX = boxSize.width / 2 + panOffsetX + (containedBox.drawX + cursorNxNy.nx * containedBox.drawW - boxSize.width / 2) * zoom;
  const cursorBoxY = boxSize.height / 2 + panOffsetY + (containedBox.drawY + cursorNxNy.ny * containedBox.drawH - boxSize.height / 2) * zoom;
  const isRemoteMac = caps?.sessionType === "macos";
  const primaryCopyMod = isRemoteMac ? ["meta"] : ["ctrl"];
  const transport = getDirectTransportInfo(agent.deviceId);
  const effectiveRtt = transport.rttMs ?? (typeof relayRttMs === "number" ? relayRttMs : null);
  const streamMetricsText =
    active && (active.kind === "browser" || active.kind === "window")
      ? metrics.fps > 0
        ? ` · ${metrics.fps}fps · ${metrics.kbps}KB/s`
        : frame
          ? ` · 静止省流 (${heartbeat?.fps ?? activePreset.fps}fps 就绪)`
          : " · 等待首帧"
      : "";

  const activeCu = active?.computerUse ?? null;
  const activeCuTone = activeCu ? cuOwnershipTone(activeCu.ownership, p) : null;
  const activeAiCursor = activeCu ? activeCu.cursor : active?.aiBrowserCursor;
  const activeAiOwnership = activeCu ? activeCu.ownership : active?.aiBrowserOwnership;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onDismiss}>
      <PageBackground>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingTop: Math.max(insets.top, space.md),
            paddingHorizontal: space.lg,
            paddingBottom: space.sm,
            borderBottomWidth: 1,
            borderBottomColor: p.divider,
            gap: space.sm,
          }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text numberOfLines={1} style={{ fontFamily: fonts.cute, fontSize: 18, color: p.ink }}>
              {active ? active.title : "跨端窗口与文件回传"}
            </Text>
            <Pressable
              disabled={transport.isDirect}
              onPress={() => {
                if (!transport.isDirect) {
                  ensureDirectLinkNow(agent.deviceId);
                  setClipInfo("正在尝试建立 P2P 直连…");
                }
              }}
            >
              <Text numberOfLines={1} style={{ fontSize: 12, color: transport.isDirect ? p.accentText : p.muted }}>
                {active
                  ? activeCu
                    ? `${[
                        cuPlatformModeLabel(activeCu),
                        cuOwnershipLabel(activeCu.ownership),
                        activeCu.targetApp,
                      ]
                        .filter(Boolean)
                        .join(" · ")} · ${transport.label}${streamMetricsText}`
                    : active.egoSpace
                      ? `${[
                          egoPhaseText(active.egoSpace.phase),
                          active.egoSpace.spaceId !== undefined ? `#${active.egoSpace.spaceId}` : undefined,
                          active.egoSpace.activeTabTitle || active.egoSpace.lastAction,
                        ]
                          .filter(Boolean)
                          .join(" · ")}${active.egoSpace?.pagePreview || active.canInteract ? ` · ${transport.label}${streamMetricsText}` : " · 仅同步 EG 空间状态"}`
                      : `${transport.label}${streamMetricsText}${effectiveRtt !== null ? ` · ${effectiveRtt}ms` : ""}${!transport.isDirect ? " · 点此重连 P2P" : ""}`
                  : "投屏 remote 浏览器 / 桌面窗口 / 文件"}
              </Text>
            </Pressable>
          </View>
          {active ? (
            <PocketButton size="sm" variant="danger" onPress={() => void closeCurrent()}>
              关闭回传
            </PocketButton>
          ) : null}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="收起"
            onPress={onDismiss}
            style={({ pressed }) => ({
              width: 38,
              height: 38,
              borderRadius: 19,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface2,
            })}
          >
            <MaterialCommunityIcons name="close" size={20} color={p.ink} />
          </Pressable>
        </View>

        <ScrollView
          scrollEnabled={!stageTouching}
          contentContainerStyle={{ padding: space.lg, paddingBottom: insets.bottom + space.xxl, gap: space.md }}
        >
          {items.length > 0 ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm }}>
              {items.map((it) => {
                const sel = it.id === active?.id;
                return (
                  <Pressable
                    key={it.id}
                    onPress={() => setSelectedId(it.id)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      paddingHorizontal: 12,
                      paddingVertical: 7,
                      borderRadius: radius.pill,
                      backgroundColor: sel ? p.primary : p.surface,
                      borderWidth: 1,
                      borderColor: sel ? p.primary : p.divider,
                    }}
                  >
                    <MaterialCommunityIcons name={portalItemIcon(it)} size={14} color={sel ? p.onPrimary : p.accentText} />
                    <Text numberOfLines={1} style={{ maxWidth: 140, fontSize: 12.5, fontFamily: fonts.bodyBold, color: sel ? p.onPrimary : p.ink }}>
                      {it.title}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          ) : null}

          {caps?.inputPermissionNote ? (
            <Card style={{ padding: space.md, backgroundColor: p.accentContainer, gap: space.xs }}>
              <Text style={{ color: p.ink, fontSize: 12.5 }}>{caps.inputPermissionNote}</Text>
              <View style={{ flexDirection: "row" }}>
                <PocketButton
                  size="sm"
                  onPress={() => void sendInput({ type: "promptPermission", kind: "accessibility" })}
                >
                  触发远端辅助功能授权
                </PocketButton>
              </View>
            </Card>
          ) : null}

          {err ? (
            <Card style={{ padding: space.md, backgroundColor: p.errorContainer }}>
              <Text style={{ color: p.error, fontSize: 13 }}>{err}</Text>
            </Card>
          ) : null}

          {active && (active.kind === "browser" || active.kind === "window") ? (
            <View style={{ gap: space.sm }}>
              {activeCu && activeCuTone ? (
                <Card
                  style={{
                    paddingHorizontal: space.md,
                    paddingVertical: space.sm,
                    gap: space.xs,
                    borderWidth: 1,
                    borderColor: activeCuTone.border,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingHorizontal: 8,
                        paddingVertical: 3,
                        borderRadius: radius.pill,
                        backgroundColor: p.surface2,
                        borderWidth: 1,
                        borderColor: p.divider,
                      }}
                    >
                      <MaterialCommunityIcons
                        name={activeCu.platform === "android" ? "cellphone" : "monitor"}
                        size={12}
                        color={p.accentText}
                      />
                      <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.ink }}>
                        {cuPlatformModeLabel(activeCu)}
                      </Text>
                    </View>
                    <View
                      style={{
                        paddingHorizontal: 8,
                        paddingVertical: 3,
                        borderRadius: radius.pill,
                        backgroundColor: activeCuTone.bg,
                        borderWidth: 1,
                        borderColor: activeCuTone.border,
                      }}
                    >
                      <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: activeCuTone.fg }}>
                        {cuOwnershipLabel(activeCu.ownership)}
                      </Text>
                    </View>
                    {activeCu.targetApp ? (
                      <View
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                          borderRadius: radius.pill,
                          backgroundColor: p.surface2,
                        }}
                      >
                        <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted }}>
                          {activeCu.targetApp}
                        </Text>
                      </View>
                    ) : null}
                    {activeCu.consentPending ? (
                      <View
                        style={{
                          paddingHorizontal: 8,
                          paddingVertical: 3,
                          borderRadius: radius.pill,
                          backgroundColor: p.warnContainer,
                          borderWidth: 1,
                          borderColor: p.warn,
                        }}
                      >
                        <Text numberOfLines={1} style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.warn }}>
                          {`待授权 · ${activeCu.consentPending.app}`}
                        </Text>
                      </View>
                    ) : null}
                  </View>
                  {activeCu.ownership === "agentHandoff" && activeCu.handoffReason ? (
                    <Text numberOfLines={2} style={{ fontSize: 12, color: p.warn }}>
                      {activeCu.handoffReason}
                    </Text>
                  ) : activeCu.statusText ? (
                    <Text numberOfLines={2} style={{ fontSize: 12, color: p.muted }}>
                      {activeCu.statusText}
                    </Text>
                  ) : null}
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs, paddingTop: 2 }}>
                    {activeCu.ownership === "agentWorking" || activeCu.ownership === "agentHandoff" ? (
                      <PocketButton
                        size="sm"
                        variant="primary"
                        icon="hand-back-right-outline"
                        loading={cuActionBusy === "takeover"}
                        disabled={cuActionBusy !== null}
                        onPress={() => void handleCuTakeover()}
                      >
                        接管
                      </PocketButton>
                    ) : null}
                    {activeCu.ownership === "user" ? (
                      <PocketButton
                        size="sm"
                        variant="primary"
                        icon="play-circle-outline"
                        loading={cuActionBusy === "resume"}
                        disabled={cuActionBusy !== null}
                        onPress={() => void handleCuResume()}
                      >
                        交还 AI
                      </PocketButton>
                    ) : null}
                    {activeCu.ownership !== "stoppedByPerson" ? (
                      <PocketButton
                        size="sm"
                        variant="danger"
                        icon="stop-circle-outline"
                        loading={cuActionBusy === "stop"}
                        disabled={cuActionBusy !== null}
                        onPress={() => void handleCuStop()}
                      >
                        停止
                      </PocketButton>
                    ) : null}
                    <Pressable
                      accessibilityRole="link"
                      accessibilityLabel="Powered by Daily-AC/opencu (MIT)"
                      onPress={() => {
                        const targetUrl =
                          activeCu.upstreamRepoUrl && /^https:\/\//.test(activeCu.upstreamRepoUrl)
                            ? activeCu.upstreamRepoUrl
                            : OPENCU_DEFAULT_REPO_URL;
                        void Linking.openURL(targetUrl).catch(() => {});
                      }}
                      hitSlop={6}
                      style={{ marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: 3, paddingVertical: 4 }}
                    >
                      <MaterialCommunityIcons name="open-in-new" size={11} color={p.faint} />
                      <Text style={{ fontSize: 11, color: p.faint }}>Daily-AC/opencu · MIT</Text>
                    </Pressable>
                  </View>
                </Card>
              ) : null}

              {active.kind === "browser" ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <PocketButton size="sm" variant="ghost" icon="arrow-left" onPress={() => void sendInput({ type: "navigate", action: "back" })}>
                    后退
                  </PocketButton>
                  <PocketButton size="sm" variant="ghost" icon="refresh" onPress={() => void sendInput({ type: "navigate", action: "reload" })}>
                    刷新
                  </PocketButton>
                  <TextInput
                    value={urlInput}
                    onChangeText={setUrlInput}
                    placeholder="https://..."
                    placeholderTextColor={p.faint}
                    style={{
                      flex: 1,
                      height: 36,
                      paddingHorizontal: 10,
                      borderRadius: radius.sm,
                      backgroundColor: p.surface,
                      borderWidth: 1,
                      borderColor: p.divider,
                      color: p.ink,
                      fontSize: 12.5,
                    }}
                  />
                  <PocketButton size="sm" onPress={() => void sendInput({ type: "navigate", action: "goto", url: urlInput.trim() })}>
                    前往
                  </PocketButton>
                </View>
              ) : !readOnlySpace && windows.length > 0 ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.xs }}>
                  {windows.map((w) => {
                    const selected = (active.windowId || "screen:0") === w.id;
                    return (
                      <Pressable
                        key={w.id}
                        onPress={() => void openNew("window", w.id, `${w.appName} · ${w.title}`)}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: radius.pill,
                          backgroundColor: selected ? p.accentContainer : p.surface,
                          borderWidth: 1,
                          borderColor: selected ? p.primary : p.divider,
                        }}
                      >
                        <Text numberOfLines={1} style={{ fontSize: 12, color: selected ? p.accentText : p.ink, fontFamily: selected ? fonts.bodyBold : undefined }}>
                          {w.appName} · {w.title}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              ) : null}

              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.xs, alignItems: "center" }}>
                {readOnlySpace ? <Text style={{ color:p.muted }}>只读</Text> : (
                  [
                    { id: "trackpad", label: "触控板" },
                    { id: "touch", label: "直点" },
                    { id: "view", label: "只读" },
                  ] as const
                ).map((m) => {
                  const sel = controlMode === m.id;
                  return (
                    <Pressable
                      key={m.id}
                      onPress={() => setControlMode(m.id)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: radius.pill,
                        backgroundColor: sel ? p.primary : p.surface2,
                        borderWidth: 1,
                        borderColor: sel ? p.primary : p.divider,
                      }}
                    >
                      <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: sel ? p.onPrimary : p.ink }}>{m.label}</Text>
                    </Pressable>
                  );
                })}
                {MOBILE_PRESETS.map((pr) => {
                  const sel = presetId === pr.id;
                  return (
                    <Pressable
                      key={pr.id}
                      onPress={() => handleSelectPreset(pr.id)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: radius.pill,
                        backgroundColor: sel ? p.accentContainer : p.surface,
                        borderWidth: 1,
                        borderColor: sel ? p.primary : p.divider,
                      }}
                    >
                      <Text style={{ fontSize: 11.5, color: sel ? p.accentText : p.muted }}>{pr.label}</Text>
                    </Pressable>
                  );
                })}
                <Pressable
                  onPress={() => setZoom((z) => (z === 1 ? 2 : 1))}
                  style={{
                    paddingHorizontal: 10,
                    paddingVertical: 6,
                    borderRadius: radius.pill,
                    backgroundColor: zoom === 2 ? p.accentContainer : p.surface,
                    borderWidth: 1,
                    borderColor: zoom === 2 ? p.primary : p.divider,
                  }}
                >
                  <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: zoom === 2 ? p.accentText : p.ink }}>{zoom}x</Text>
                </Pressable>
              </ScrollView>

              <View
                onLayout={(e) => {
                  const { width, height } = e.nativeEvent.layout;
                  setBoxSize({ width, height });
                }}
                {...(effectiveControlMode === "trackpad" ? trackpadResponder.panHandlers : {})}
                style={{
                  width: "100%",
                  height: 320,
                  borderRadius: radius.card,
                  overflow: "hidden",
                  backgroundColor: p.surface2,
                  borderWidth: activeCuTone ? 1.5 : 1,
                  borderColor: activeCuTone ? activeCuTone.border : p.divider,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {frame ? (
                  <Pressable
                    disabled={effectiveControlMode !== "touch"}
                    onPress={(e) => {
                      if (effectiveControlMode !== "touch") return;
                      const pt = mapContainedTap({
                        locationX: e.nativeEvent.locationX,
                        locationY: e.nativeEvent.locationY,
                        boxW: boxSize.width,
                        boxH: boxSize.height,
                        imgW: frame.width,
                        imgH: frame.height,
                        zoom,
                        panX: panOffsetX,
                        panY: panOffsetY,
                      });
                      setCursorNxNy(pt);
                      const mods = latchedMods;
                      void sendInput({
                        type: "pointer",
                        action: "click",
                        nx: pt.nx,
                        ny: pt.ny,
                        button: "left",
                        ...(mods.length ? { modifiers: mods } : {}),
                      });
                      if (mods.length) setLatchedMods([]);
                    }}
                    style={{ width: "100%", height: "100%", position: "relative" }}
                  >
                    <Image
                      source={{ uri: `data:${frame.mime};base64,${frame.data}` }}
                      resizeMode="contain"
                      style={{
                        width: "100%",
                        height: "100%",
                        transform: [{ translateX: panOffsetX }, { translateY: panOffsetY }, { scale: zoom }],
                      }}
                    />
                    <MobileAiCursorOverlay
                      portalId={active.id}
                      cursor={activeAiCursor}
                      ownership={activeAiOwnership}
                      boxW={boxSize.width}
                      boxH={boxSize.height}
                      imgW={frame.width}
                      imgH={frame.height}
                      zoom={zoom}
                      panOffsetX={panOffsetX}
                      panOffsetY={panOffsetY}
                      onActiveChange={setAiCursorActive}
                    />
                    {effectiveControlMode === "trackpad" && (!aiCursorActive || stageTouching) ? (
                      <View
                        pointerEvents="none"
                        style={{
                          position: "absolute",
                          left: Math.max(0, Math.min(boxSize.width - 18, cursorBoxX)),
                          top: Math.max(0, Math.min(boxSize.height - 18, cursorBoxY)),
                        }}
                      >
                        <Svg width={20} height={20} viewBox="0 0 24 24" fill="none">
                          <Path
                            d="M5 3L19 12.2L12.1 13.7L8.6 20L5 3Z"
                            fill="#FFFFFF"
                            stroke="#18121E"
                            strokeWidth={2}
                            strokeLinejoin="round"
                          />
                        </Svg>
                      </View>
                    ) : null}
                  </Pressable>
                ) : active.streamError ? (
                  <View style={{ alignItems: "center", gap: space.sm, paddingHorizontal: space.lg }}>
                    <Text style={{ color: p.error, fontSize: 13, fontFamily: fonts.bodyBold, textAlign: "center" }}>
                      暂时无法获取远端画面
                    </Text>
                    <Text style={{ color: p.muted, fontSize: 12, textAlign: "center" }}>{active.streamError}</Text>
                    <PocketButton size="sm" variant="soft" icon="refresh" onPress={() => void fetchFrameOnce()}>
                      重试捕获
                    </PocketButton>
                  </View>
                ) : active.egoSpace && !active.windowId ? (
                  <View style={{ alignItems: "center", gap: space.xs, paddingHorizontal: space.lg }}>
                    <MaterialCommunityIcons name="compass-outline" size={26} color={p.accentText} />
                    <Text style={{ color: p.ink, fontSize: 13.5, fontFamily: fonts.bodyBold, textAlign: "center" }}>
                      {`EG 空间「${active.egoSpace.spaceName}」· ${egoPhaseText(active.egoSpace.phase)}`}
                    </Text>
                    <Text style={{ color: p.muted, fontSize: 12, textAlign: "center" }}>
                      {[active.egoSpace.activeTabTitle, active.egoSpace.lastAction].filter(Boolean).join(" · ") || "当前仅同步 EG 空间状态"}
                    </Text>
                  </View>
                ) : (
                  <View style={{ alignItems: "center", gap: space.sm }}>
                    <PocketSpinner size={24} />
                    <Text style={{ color: p.muted, fontSize: 13 }}>正在等待远端画面…</Text>
                  </View>
                )}
              </View>

              {effectiveControlMode !== "view" ? (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.xs }}>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    onPress={() => {
                      void sendInput({
                        type: "pointer",
                        action: "click",
                        nx: cursorNxNy.nx,
                        ny: cursorNxNy.ny,
                        button: "left",
                        ...(latchedMods.length ? { modifiers: latchedMods } : {}),
                      });
                      if (latchedMods.length) setLatchedMods([]);
                    }}
                  >
                    左键
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="soft"
                    onPress={() => {
                      void sendInput({
                        type: "pointer",
                        action: "click",
                        nx: cursorNxNy.nx,
                        ny: cursorNxNy.ny,
                        button: "right",
                        ...(latchedMods.length ? { modifiers: latchedMods } : {}),
                      });
                      if (latchedMods.length) setLatchedMods([]);
                    }}
                  >
                    右键
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant={dragLocked ? "primary" : "ghost"}
                    onPress={handleToggleDragLock}
                  >
                    {dragLocked ? "松开拖拽" : "拖拽锁定"}
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    onPress={() => void sendInput({ type: "wheel", nx: cursorNxNy.nx, ny: cursorNxNy.ny, deltaX: 0, deltaY: -180 })}
                  >
                    上滚
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    onPress={() => void sendInput({ type: "wheel", nx: cursorNxNy.nx, ny: cursorNxNy.ny, deltaX: 0, deltaY: 180 })}
                  >
                    下滚
                  </PocketButton>
                </ScrollView>
              ) : null}

              {!readOnlySpace && <>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.xs }}>
                {MOBILE_MODS.map((m) => {
                  const sel = latchedMods.includes(m.id);
                  return (
                    <Pressable
                      key={m.id}
                      onPress={() => toggleMod(m.id)}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 5,
                        borderRadius: radius.pill,
                        backgroundColor: sel ? p.primary : p.surface,
                        borderWidth: 1,
                        borderColor: sel ? p.primary : p.divider,
                      }}
                    >
                      <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: sel ? p.onPrimary : p.ink }}>{m.label}</Text>
                    </Pressable>
                  );
                })}
                <PocketButton size="sm" variant="ghost" onPress={() => sendQuickKey("Escape")}>
                  Esc
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => sendQuickKey("Tab")}>
                  Tab
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => sendQuickKey("Tab", isRemoteMac ? ["meta"] : ["alt"])}>
                  切换应用
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => sendQuickKey("a", primaryCopyMod)}>
                  全选
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => sendQuickKey("c", primaryCopyMod)}>
                  复制
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => sendQuickKey("v", primaryCopyMod)}>
                  粘贴
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => sendQuickKey("z", primaryCopyMod)}>
                  撤销
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => sendQuickKey("Backspace")}>
                  退格
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => void handlePushClipboard()}>
                  推送剪贴板
                </PocketButton>
                <PocketButton size="sm" variant="ghost" onPress={() => void handlePullClipboard()}>
                  拉取剪贴板
                </PocketButton>
              </ScrollView>

              {clipInfo ? (
                <Text style={{ fontSize: 12, color: p.accentText }}>{clipInfo}</Text>
              ) : null}

              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <TextInput
                  value={textInput}
                  onChangeText={setTextInput}
                  editable={cuInteractive}
                  placeholder={cuInteractive ? "向远端窗口输入文字…" : "请先点击「接管」后再操作远端画面"}
                  placeholderTextColor={p.faint}
                  style={{
                    flex: 1,
                    height: 38,
                    paddingHorizontal: 10,
                    borderRadius: radius.sm,
                    backgroundColor: p.surface,
                    borderWidth: 1,
                    borderColor: p.divider,
                    color: p.ink,
                    fontSize: 13,
                  }}
                />
                <PocketButton
                  size="sm"
                  disabled={!cuInteractive || !textInput}
                  onPress={() => {
                    if (!canSendMobilePortalInput(active, { type: "text" })) return;
                    const txt = textInput;
                    if (!txt) return;
                    setTextInput("");
                    void sendInput({ type: "text", text: txt });
                  }}
                >
                  输入
                </PocketButton>
                <PocketButton size="sm" variant="soft" disabled={!cuInteractive} onPress={() => sendQuickKey("Enter")}>
                  回车
                </PocketButton>
              </View>
              </>}
            </View>
          ) : active ? (
            <View style={{ gap: space.md }}>
              {active.kind === "reveal" ? (
                <Card style={{ padding: space.md, gap: space.xs }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                    {parentDir ? (
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        icon="arrow-up"
                        onPress={() => {
                          void call(agent.deviceId, "portal.dirList", { portalId: active.id, agent: agent.key, path: parentDir })
                            .then((res) => {
                              setDirPath(res.dirPath);
                              setParentDir(res.parentDir);
                              setEntries(res.entries);
                            })
                            .catch((e) => setErr(friendlyError(e)));
                        }}
                      >
                        上级
                      </PocketButton>
                    ) : null}
                    <Text numberOfLines={1} style={{ flex: 1, fontSize: 12.5, color: p.muted }}>
                      {dirPath}
                    </Text>
                  </View>
                  {entries.map((ent) => {
                    const hl = active.highlightName && ent.name === active.highlightName;
                    return (
                      <Pressable
                        key={ent.path}
                        onPress={() => {
                          if (ent.kind === "dir") {
                            void call(agent.deviceId, "portal.dirList", { portalId: active.id, agent: agent.key, path: ent.path })
                              .then((res) => {
                                setDirPath(res.dirPath);
                                setParentDir(res.parentDir);
                                setEntries(res.entries);
                              })
                              .catch((e) => setErr(friendlyError(e)));
                          } else {
                            void loadPreviewFile(ent.path);
                          }
                        }}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: space.sm,
                          paddingVertical: 8,
                          paddingHorizontal: 8,
                          borderRadius: radius.sm,
                          backgroundColor: hl ? p.accentContainer : "transparent",
                        }}
                      >
                        <MaterialCommunityIcons
                          name={ent.kind === "dir" ? "folder-outline" : "file-document-outline"}
                          size={18}
                          color={hl ? p.accentText : p.muted}
                        />
                        <Text numberOfLines={1} style={{ flex: 1, fontSize: 13.5, fontFamily: hl ? fonts.bodyBold : undefined, color: p.ink }}>
                          {ent.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </Card>
              ) : null}

              <Card style={{ padding: space.md, gap: space.sm }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                  <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink, flex: 1 }}>
                    {previewTitle || active.title}
                  </Text>
                  {p2pUrl ? (
                    <PocketButton size="sm" variant="soft" icon="open-in-new" onPress={() => void Linking.openURL(p2pUrl)}>
                      P2P 原文
                    </PocketButton>
                  ) : null}
                </View>
                {previewImg ? <Image source={{ uri: previewImg }} resizeMode="contain" style={{ width: "100%", height: 220 }} /> : null}
                {previewText ? (
                  <Text selectable style={{ fontSize: 12.5, lineHeight: 19, color: p.ink }}>
                    {previewText}
                  </Text>
                ) : !previewImg ? (
                  <Text style={{ color: p.muted, fontSize: 13 }}>点选文件即可查看内容或通过 P2P 直连打开。</Text>
                ) : null}
              </Card>
            </View>
          ) : null}

          <Card style={{ padding: space.md, gap: space.sm }}>
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>主动拉起远端回传</Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <TextInput
                value={newUrlInput}
                onChangeText={setNewUrlInput}
                placeholder="输入远端机 localhost/内网 URL…"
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
                  if (!u) return;
                  void openNew("browser", u);
                }}
              >
                远端浏览器
              </PocketButton>
            </View>
            <PocketButton size="sm" variant="soft" icon="monitor" loading={busy} onPress={() => void openNew("window")}>
              抓取对端主屏幕画面
            </PocketButton>
          </Card>
        </ScrollView>
      </PageBackground>
    </Modal>
  );
}
