import { forwardRef, memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as ReactNative from "react-native";
import { Animated, AppState, Dimensions, Easing, Image, Linking, Modal, PanResponder, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import Svg, { Path } from "react-native-svg";
import {
  DIRECT_PORTAL_FS_PREFIX, PORTAL_PULSE_INTERVAL_MS, PORTAL_SHARP_HOLD_PRESET, PortalFrameProgress,
  formatRoutePreferenceLabel, sanitizePortalPulseMessage,
  type Agent, type BrowserCursorOverlay, type ComputerUseOwnership, type Device, type DirectRoutePreference,
  type FileEntry, type HostPortalCapabilities, type PortalComputerUseState, type PortalFramePayload,
  type PortalHeartbeatPayload, type PortalInputAction, type PortalItem, type PortalMobileZoomMode,
  type PortalStreamEvent, type RemoteWindowInfo,
} from "@herdr-pocket/protocol";
import { encodeBytesToBase64Native } from "../lib/direct";
import { MobilePortalFreezeWatch, MobilePortalInputWatch, type MobileFreezeBannerState } from "../lib/portalFreezeWatch";
import {
  MobileFastReprobeScheduler, computeMobileZoomScale, enforceMobileRoutePreferenceOnActiveLink,
  evictMobileDirectLinkForBypass, mobileRouteMemory,
} from "../lib/routeMemory";
import { MobilePortalControlsBar } from "./MobilePortalControlsBar";
import { HTML_SNIPPET_BYTES, mobileHtmlSummary } from "../lib/portalHtml";
import { isAbortError, loadFileFull } from "../lib/fileFullLoad";
import {
  scheduleAfterMobileInteractions,
  type MobileInteractionRunner,
} from "../lib/mobileSessionEventsCache";
import {
  DIRECT_REMOTE_DESKTOP_WINDOW_ID,
  buildDirectRemoteDesktopOpenParams,
} from "../lib/hostMetricsFormat";
import {
  PORTAL_LONG_PRESS_DRAG_MS,
  PORTAL_ZOOM_MIN,
  PortalGestureClassifier,
  clampPortalViewport,
  computeLandscapeStageGeometry,
  mapTouchToLogicalStage,
  measurePortalFrameBytes,
  resolveMobilePortalFrameUri,
  type PortalViewportTransform,
  type TouchSample,
} from "../lib/portalGestures";
import {
  call,
  ensureDirectLinkNow,
  getDirectEndpoint,
  getDirectTransportInfo,
  subscribe,
  type StreamSubscription,
} from "../lib/relay";
import { friendlyError } from "../lib/session";
import { useLive, useSettings, type MobilePortalControlMode } from "../lib/store";
import {
  MOBILE_TRACKPAD_HINT_COPY,
  normalizeMobilePortalControlMode,
  resolveMobilePortalBannerState,
  resolveMobilePortalControlState,
  shouldShowMobileTrackpadHint,
} from "../lib/portalCapabilities";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { PocketButton, PocketSpinner } from "./pocket";
import { Card, PageBackground } from "./ui";

// ---------------------------------------------------------------------------
// Named Presets & Protocol / Interaction Constants
// ---------------------------------------------------------------------------

export interface MobilePortalPreset {
  readonly id: "crisp30" | "ultra24" | "saver15";
  readonly label: string;
  readonly shortLabel: string;
  readonly desc: string;
  readonly fps: number;
  readonly maxWidth: number;
  readonly quality: number;
}

export const DEFAULT_MOBILE_PORTAL_PRESET_ID: MobilePortalPreset["id"] = "crisp30";

export const MOBILE_PRESETS: readonly MobilePortalPreset[] = [
  {
    id: "crisp30",
    label: "清晰 30帧",
    shortLabel: "清晰",
    desc: "默认推荐 · 1440p 清晰流畅平衡",
    fps: 30,
    maxWidth: 1440,
    quality: 78,
  },
  {
    id: "ultra24",
    label: "超清 24帧",
    shortLabel: "超清",
    desc: "1920p 文字更锐利 · 适合代码与文档",
    fps: 24,
    maxWidth: 1920,
    quality: 86,
  },
  {
    id: "saver15",
    label: "省流 15帧",
    shortLabel: "省流",
    desc: "1080p 弱网稳定 · 降低流量消耗",
    fps: 15,
    maxWidth: 1080,
    quality: 68,
  },
] as const;

const MOBILE_MODS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "meta", label: "Cmd" },
  { id: "ctrl", label: "Ctrl" },
  { id: "alt", label: "Opt" },
  { id: "shift", label: "Shift" },
];

/** Maximum age (ms) an AI remote cursor overlay stays visible without fresh movement. */
const AI_CURSOR_STALE_MS = 5_500;
/** Threshold (ms) above which a host cursor timestamp is normalized to local mobile clock. */
const MOBILE_CURSOR_CLOCK_SKEW_CLAMP_MS = 500;
/** Minimum spacing (ms) between coalesced two-finger wheel RPCs. */
const WHEEL_FLUSH_INTERVAL_MS = 32;
/** Minimum spacing (ms) between coalesced pointer moves over direct vs relay transports. */
const POINTER_MOVE_INTERVAL_DIRECT_MS = 14;
const POINTER_MOVE_INTERVAL_RELAY_MS = 26;
/** Sliding window (ms) for computing displayed FPS and KB/s stream throughput. */
const STREAM_METRICS_WINDOW_MS = 1_000;
/** Refresh cadence (ms) for top-bar RTT and throughput stats while modal is open. */
const STREAM_STATS_POLL_INTERVAL_MS = 1_000;
/** RPC timeouts (ms) for single-frame capture and interactive input commands. */
const PORTAL_FRAME_CAPTURE_TIMEOUT_MS = 12_000;
const PORTAL_INPUT_RPC_TIMEOUT_MS = 10_000;
/** Swipe-down sheet dismiss thresholds (distance in dp or downward fling velocity). */
export const PORTAL_DRAWER_DISMISS_DISTANCE_PX = 96;
export const PORTAL_DRAWER_DISMISS_VELOCITY = 0.65;
const PORTAL_DRAWER_ANIM_MS = 180;
const PORTAL_DRAWER_OFFSCREEN_Y = 640;
const OPENCU_DEFAULT_REPO_URL = "https://github.com/Daily-AC/opencu";
const INITIAL_VIEWPORT: PortalViewportTransform = { zoom: PORTAL_ZOOM_MIN, panX: 0, panY: 0 };

export function shouldDismissPortalDrawer(dy: number, vy: number): boolean {
  return dy >= PORTAL_DRAWER_DISMISS_DISTANCE_PX || (dy > 16 && vy >= PORTAL_DRAWER_DISMISS_VELOCITY);
}

/** Formats the truthful top-bar transport pill (直连/中继). */
export function formatMobileTransportPill(
  transport: { isDirect: boolean },
  effectiveRttMs: number | null,
): string {
  const base = transport.isDirect ? "直连" : "中继";
  if (typeof effectiveRttMs === "number" && Number.isFinite(effectiveRttMs) && effectiveRttMs >= 0) {
    return `${base} ${Math.round(effectiveRttMs)}ms`;
  }
  return base;
}

/**
 * Resolves a `<Image source={{ uri }}>` URI using native Android/iOS Base64 encoding when
 * available (~8x faster on Hermes) and seamlessly falls back to `resolveMobilePortalFrameUri`.
 */
export function resolveFastMobilePortalFrameUri(
  frame: Pick<PortalFramePayload, "mime" | "data" | "rawBytes"> | null | undefined,
): string | null {
  if (!frame) return null;
  if (frame.rawBytes && frame.rawBytes.byteLength > 0) {
    const nativeB64 = encodeBytesToBase64Native(frame.rawBytes);
    if (nativeB64 !== null) {
      const mime = frame.mime && frame.mime.trim() ? frame.mime.trim() : "image/jpeg";
      return `data:${mime};base64,${nativeB64}`;
    }
  }
  return resolveMobilePortalFrameUri(frame);
}

// ---------------------------------------------------------------------------
// Double-Buffered Frame Stage State Machine (Pure, Deterministic, Zero Blanks)
// ---------------------------------------------------------------------------

export interface PortalBufferFrame {
  portalId: string;
  deviceId?: string;
  seq: number;
  uri: string;
  width?: number;
  height?: number;
}

export interface PortalBufferSlot {
  frame: PortalBufferFrame | null;
  generation: number;
  loaded: boolean;
}

export interface PortalDoubleBufferState {
  portalId: string | null;
  deviceId: string | null;
  frontIndex: 0 | 1;
  frontReady: boolean;
  slots: [PortalBufferSlot, PortalBufferSlot];
  loadingSlot: 0 | 1 | null;
  loadingGen: number;
  pending: PortalBufferFrame | null;
  maxEnqueuedSeq: number;
  lastAckedSeq: number;
  nextGen: number;
}

export interface PortalBufferTransition {
  state: PortalDoubleBufferState;
  /** Frame sequence ready to ACK (emitted strictly after onLoad / decode recovery / identical-frame hit). */
  ackSeq: number | null;
  /** True when the visible front slot changed or became ready. */
  swapped: boolean;
}

export function createInitialPortalDoubleBufferState(nextGen = 1): PortalDoubleBufferState {
  return {
    portalId: null,
    deviceId: null,
    frontIndex: 0,
    frontReady: false,
    slots: [
      { frame: null, generation: 0, loaded: false },
      { frame: null, generation: 0, loaded: false },
    ],
    loadingSlot: null,
    loadingGen: 0,
    pending: null,
    maxEnqueuedSeq: -1,
    lastAckedSeq: -1,
    nextGen: Math.max(1, nextGen),
  };
}

/**
 * Resets double-buffer slots for a target/window switch while STRICTLY preserving and advancing
 * `nextGen` so stale in-flight `<Image>` callbacks from the previous window can never match the
 * new window's generation (even when both windows start at `seq = 1`).
 */
export function resetPortalDoubleBufferState(
  prev?: PortalDoubleBufferState | null,
): PortalDoubleBufferState {
  const prevNextGen = prev && Number.isFinite(prev.nextGen) ? prev.nextGen : 0;
  return createInitialPortalDoubleBufferState(Math.max(1, prevNextGen) + 1);
}

/**
 * Evicts superseded coalesced frame byte-size entries so the map stays strictly bounded to
 * active front/back slots + at most one pending slot (<= 3 entries even under 50,000+ stalled frames).
 */
export function prunePortalFrameBytesMap(
  map: Map<number, number>,
  state: PortalDoubleBufferState,
  keepSeq: number | null = null,
): void {
  const live0 = state.slots[0].frame?.seq;
  const live1 = state.slots[1].frame?.seq;
  const pendingSeq = state.pending?.seq;
  for (const seq of map.keys()) {
    if (seq !== live0 && seq !== live1 && seq !== pendingSeq && seq !== keepSeq) {
      map.delete(seq);
    }
  }
}

export interface PortalFrameResponseFence {
  requestEpoch: number;
  currentEpoch: number;
  requestDeviceId: string;
  currentDeviceId: string;
  requestPortalId: string;
  currentPortalId: string;
  responsePortalId?: string | null;
  visible: boolean;
}

/**
 * Fences async `portal.frame` RPC responses against window/target switches and modal dismissal.
 * Rejects late responses from window A after switching to window B (preventing frame overwrite & cross-window ACK).
 */
export function isPortalFrameResponseCurrent(fence: PortalFrameResponseFence): boolean {
  if (!fence.visible) return false;
  if (fence.requestEpoch !== fence.currentEpoch) return false;
  if (!fence.requestDeviceId || fence.requestDeviceId !== fence.currentDeviceId) return false;
  if (!fence.requestPortalId || fence.requestPortalId !== fence.currentPortalId) return false;
  if (fence.responsePortalId && fence.responsePortalId !== fence.currentPortalId) return false;
  return true;
}

function startDecodeOnIdleState(
  state: PortalDoubleBufferState,
  incoming: PortalBufferFrame,
): PortalBufferTransition {
  const gen = state.nextGen;

  if (!state.frontReady) {
    const slots: [PortalBufferSlot, PortalBufferSlot] = [
      { frame: incoming, generation: gen, loaded: false },
      state.slots[1],
    ];
    return {
      state: {
        ...state,
        portalId: incoming.portalId,
        deviceId: incoming.deviceId ?? state.deviceId,
        frontIndex: 0,
        frontReady: false,
        slots,
        loadingSlot: 0,
        loadingGen: gen,
        pending: null,
        maxEnqueuedSeq: Math.max(state.maxEnqueuedSeq, incoming.seq),
        nextGen: gen + 1,
      },
      ackSeq: null,
      swapped: false,
    };
  }

  const frontSlot = state.slots[state.frontIndex];
  if (frontSlot.loaded && frontSlot.frame?.uri === incoming.uri) {
    const nextSlots: [PortalBufferSlot, PortalBufferSlot] = [state.slots[0], state.slots[1]];
    nextSlots[state.frontIndex] = { ...frontSlot, frame: incoming };
    return {
      state: {
        ...state,
        slots: nextSlots,
        maxEnqueuedSeq: Math.max(state.maxEnqueuedSeq, incoming.seq),
        lastAckedSeq: Math.max(state.lastAckedSeq, incoming.seq),
      },
      ackSeq: incoming.seq,
      swapped: false,
    };
  }

  const backIndex: 0 | 1 = state.frontIndex === 0 ? 1 : 0;
  const backSlot = state.slots[backIndex];
  if (backSlot.loaded && backSlot.frame?.uri === incoming.uri) {
    // Frame matches the already-decoded back buffer (e.g., A -> B -> A): flip immediately without stalling onLoad.
    const nextSlots: [PortalBufferSlot, PortalBufferSlot] = [state.slots[0], state.slots[1]];
    nextSlots[backIndex] = { ...backSlot, frame: incoming };
    return {
      state: {
        ...state,
        frontIndex: backIndex,
        frontReady: true,
        slots: nextSlots,
        loadingSlot: null,
        loadingGen: 0,
        maxEnqueuedSeq: Math.max(state.maxEnqueuedSeq, incoming.seq),
        lastAckedSeq: Math.max(state.lastAckedSeq, incoming.seq),
      },
      ackSeq: incoming.seq,
      swapped: true,
    };
  }

  const nextSlots: [PortalBufferSlot, PortalBufferSlot] = [state.slots[0], state.slots[1]];
  nextSlots[backIndex] = { frame: incoming, generation: gen, loaded: false };
  return {
    state: {
      ...state,
      portalId: incoming.portalId,
      deviceId: incoming.deviceId ?? state.deviceId,
      slots: nextSlots,
      loadingSlot: backIndex,
      loadingGen: gen,
      pending: null,
      maxEnqueuedSeq: Math.max(state.maxEnqueuedSeq, incoming.seq),
      nextGen: gen + 1,
    },
    ackSeq: null,
    swapped: false,
  };
}

/**
 * Enqueues an incoming decoded-URI frame into the double buffer.
 * - Never mutates the visible front slot.
 * - Never cancels an in-flight back-buffer decode: coalesces burst arrivals into a single `pending` latest frame.
 * - Resets cleanly when switching to a different `portalId`.
 */
export function enqueuePortalBufferFrame(
  state: PortalDoubleBufferState,
  incoming: PortalBufferFrame,
): PortalBufferTransition {
  const deviceSwitched =
    state.deviceId !== null && incoming.deviceId !== undefined && state.deviceId !== incoming.deviceId;
  if ((state.portalId !== null && state.portalId !== incoming.portalId) || deviceSwitched) {
    const resetState = resetPortalDoubleBufferState(state);
    return startDecodeOnIdleState(resetState, incoming);
  }
  if (state.portalId === incoming.portalId && incoming.seq <= state.maxEnqueuedSeq) {
    return { state, ackSeq: null, swapped: false };
  }
  if (state.loadingSlot !== null) {
    return {
      state: {
        ...state,
        pending: incoming,
        maxEnqueuedSeq: Math.max(state.maxEnqueuedSeq, incoming.seq),
      },
      ackSeq: null,
      swapped: false,
    };
  }
  return startDecodeOnIdleState(state, incoming);
}

/**
 * Called when `<Image>` fires `onLoad` for `slotIndex` at `generation`.
 * Flips the visible front layer atomically, emits the frame ACK, and immediately starts
 * decoding any coalesced `pending` frame on the other layer.
 */
export function completePortalBufferLoad(
  state: PortalDoubleBufferState,
  slotIndex: 0 | 1,
  generation: number,
  expectedSeq?: number,
): PortalBufferTransition {
  if (state.loadingSlot !== slotIndex || state.loadingGen !== generation) {
    return { state, ackSeq: null, swapped: false };
  }
  const slot = state.slots[slotIndex];
  const loadedFrame = slot.frame;
  if (!loadedFrame) {
    return {
      state: { ...state, loadingSlot: null, loadingGen: 0 },
      ackSeq: null,
      swapped: false,
    };
  }
  if (expectedSeq !== undefined && loadedFrame.seq !== expectedSeq) {
    return { state, ackSeq: null, swapped: false };
  }
  const nextSlots: [PortalBufferSlot, PortalBufferSlot] = [state.slots[0], state.slots[1]];
  nextSlots[slotIndex] = { ...slot, loaded: true };
  const ackSeq = loadedFrame.seq;
  const promoted: PortalDoubleBufferState = {
    ...state,
    frontIndex: slotIndex,
    frontReady: true,
    slots: nextSlots,
    loadingSlot: null,
    loadingGen: 0,
    pending: null,
    lastAckedSeq: Math.max(state.lastAckedSeq, ackSeq),
  };
  if (state.pending) {
    const follow = startDecodeOnIdleState(promoted, state.pending);
    return {
      state: follow.state,
      ackSeq: follow.ackSeq !== null ? Math.max(ackSeq, follow.ackSeq) : ackSeq,
      swapped: true,
    };
  }
  return { state: promoted, ackSeq, swapped: true };
}

/**
 * Called when `<Image>` fires `onError` (or settles via `onLoadEnd` without `onLoad`) for the
 * in-flight back buffer. Preserves the last valid visible front layer (zero blank flash),
 * unblocks hostd's ACK window, and immediately advances to any coalesced `pending` frame.
 */
export function failPortalBufferLoad(
  state: PortalDoubleBufferState,
  slotIndex: 0 | 1,
  generation: number,
  expectedSeq?: number,
): PortalBufferTransition {
  if (state.loadingSlot !== slotIndex || state.loadingGen !== generation) {
    return { state, ackSeq: null, swapped: false };
  }
  const failedFrame = state.slots[slotIndex].frame;
  if (expectedSeq !== undefined && failedFrame && failedFrame.seq !== expectedSeq) {
    return { state, ackSeq: null, swapped: false };
  }
  const nextSlots: [PortalBufferSlot, PortalBufferSlot] = [state.slots[0], state.slots[1]];
  nextSlots[slotIndex] = { frame: null, generation: state.nextGen, loaded: false };
  const ackSeq = failedFrame ? failedFrame.seq : null;
  const recovered: PortalDoubleBufferState = {
    ...state,
    slots: nextSlots,
    loadingSlot: null,
    loadingGen: 0,
    pending: null,
    lastAckedSeq: ackSeq !== null ? Math.max(state.lastAckedSeq, ackSeq) : state.lastAckedSeq,
    nextGen: state.nextGen + 1,
  };
  if (state.pending) {
    const follow = startDecodeOnIdleState(recovered, state.pending);
    const mergedAck =
      ackSeq !== null && follow.ackSeq !== null
        ? Math.max(ackSeq, follow.ackSeq)
        : (follow.ackSeq ?? ackSeq);
    return {
      state: follow.state,
      ackSeq: mergedAck,
      swapped: follow.swapped,
    };
  }
  return { state: recovered, ackSeq, swapped: false };
}

export interface PortalFrameStageHandle {
  pushFrame: (frame: PortalFramePayload) => void;
  reset: () => void;
}

interface PortalFrameStageProps {
  deviceId?: string;
  zoom: number;
  panOffsetX: number;
  panOffsetY: number;
  onAckFrame: (seq: number, bytes: number, portalId?: string | null, deviceId?: string | null) => void;
  onFrameVisualReady: (frame: { width?: number; height?: number }) => void;
}

/**
 * Isolated `React.memo` double-buffered remote desktop frame renderer.
 * Maintains two stacked `<Image fadeDuration={0} resizeMode="contain">` layers: the front layer
 * stays untouched with referentially stable `source` while the back layer decodes the next frame,
 * swapping atomically on `onLoad` and gating hostd frame ACKs strictly on decode completion.
 */
export const PortalFrameStage = memo(
  forwardRef<PortalFrameStageHandle, PortalFrameStageProps>(function PortalFrameStage(
    { deviceId, zoom, panOffsetX, panOffsetY, onAckFrame, onFrameVisualReady },
    ref,
  ) {
    const [buf, setBuf] = useState<PortalDoubleBufferState>(() => createInitialPortalDoubleBufferState());
    const bufRef = useRef<PortalDoubleBufferState>(buf);
    const deviceIdRef = useRef(deviceId);
    const bytesBySeqRef = useRef<Map<number, number>>(new Map());
    const onAckRef = useRef(onAckFrame);
    const onVisualReadyRef = useRef(onFrameVisualReady);
    useLayoutEffect(() => {
      deviceIdRef.current = deviceId;
      onAckRef.current = onAckFrame;
      onVisualReadyRef.current = onFrameVisualReady;
    }, [deviceId, onAckFrame, onFrameVisualReady]);

    const emitAck = useCallback((seq: number | null, state: PortalDoubleBufferState) => {
      if (seq === null) return;
      const bytes = bytesBySeqRef.current.get(seq) ?? 0;
      bytesBySeqRef.current.delete(seq);
      prunePortalFrameBytesMap(bytesBySeqRef.current, state);
      onAckRef.current(seq, bytes, state.portalId, state.deviceId);
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        pushFrame(frame: PortalFramePayload) {
          const uri = resolveFastMobilePortalFrameUri(frame);
          if (!uri) return;
          const seq = typeof frame.seq === "number" ? frame.seq : 0;
          bytesBySeqRef.current.set(seq, measurePortalFrameBytes(frame));
          const res = enqueuePortalBufferFrame(bufRef.current, {
            portalId: frame.portalId,
            deviceId: deviceIdRef.current,
            seq,
            uri,
            width: frame.width,
            height: frame.height,
          });
          prunePortalFrameBytesMap(bytesBySeqRef.current, res.state, res.ackSeq);
          if (res.state !== bufRef.current) {
            bufRef.current = res.state;
            setBuf(res.state);
          }
          if (res.swapped) {
            const visible = res.state.slots[res.state.frontIndex].frame;
            if (visible) onVisualReadyRef.current({ width: visible.width, height: visible.height });
          }
          emitAck(res.ackSeq, res.state);
        },
        reset() {
          bytesBySeqRef.current.clear();
          const fresh = resetPortalDoubleBufferState(bufRef.current);
          bufRef.current = fresh;
          setBuf(fresh);
        },
      }),
      [emitAck],
    );

    const handleLoad = useCallback(
      (slotIndex: 0 | 1, generation: number, slotSeq?: number) => {
        const res = completePortalBufferLoad(bufRef.current, slotIndex, generation, slotSeq);
        prunePortalFrameBytesMap(bytesBySeqRef.current, res.state, res.ackSeq);
        if (res.state !== bufRef.current) {
          bufRef.current = res.state;
          setBuf(res.state);
        }
        if (res.swapped) {
          const visible = res.state.slots[res.state.frontIndex].frame;
          if (visible) onVisualReadyRef.current({ width: visible.width, height: visible.height });
        }
        emitAck(res.ackSeq, res.state);
      },
      [emitAck],
    );

    const handleError = useCallback(
      (slotIndex: 0 | 1, generation: number, slotSeq?: number) => {
        const res = failPortalBufferLoad(bufRef.current, slotIndex, generation, slotSeq);
        prunePortalFrameBytesMap(bytesBySeqRef.current, res.state, res.ackSeq);
        if (res.state !== bufRef.current) {
          bufRef.current = res.state;
          setBuf(res.state);
        }
        if (res.swapped) {
          const visible = res.state.slots[res.state.frontIndex].frame;
          if (visible) onVisualReadyRef.current({ width: visible.width, height: visible.height });
        }
        emitAck(res.ackSeq, res.state);
      },
      [emitAck],
    );

    const handleLoadEnd = useCallback(
      (slotIndex: 0 | 1, generation: number, slotSeq?: number) => {
        // Defensive recovery: if RN completes a decode cycle without firing onLoad or onError,
        // settle the in-flight slot so the double buffer can never deadlock.
        if (bufRef.current.loadingSlot === slotIndex && bufRef.current.loadingGen === generation) {
          handleError(slotIndex, generation, slotSeq);
        }
      },
      [handleError],
    );

    const slot0 = buf.slots[0];
    const slot1 = buf.slots[1];
    const seq0 = slot0.frame?.seq;
    const seq1 = slot1.frame?.seq;
    const uri0 = slot0.frame?.uri ?? null;
    const uri1 = slot1.frame?.uri ?? null;
    const source0 = useMemo(() => (uri0 ? { uri: uri0 } : undefined), [uri0]);
    const source1 = useMemo(() => (uri1 ? { uri: uri1 } : undefined), [uri1]);

    const frontIs0 = buf.frontIndex === 0;
    const opacity0 = buf.frontReady ? (frontIs0 ? 1 : 0) : 1;
    const opacity1 = buf.frontReady ? (frontIs0 ? 0 : 1) : 0;

    return (
      <View
        collapsable={false}
        pointerEvents="none"
        style={{
          width: "100%",
          height: "100%",
          transform: [{ translateX: panOffsetX }, { translateY: panOffsetY }, { scale: zoom }],
        }}
      >
        {source0 ? (
          <Image
            source={source0}
            fadeDuration={0}
            resizeMode="contain"
            onLoad={() => handleLoad(0, slot0.generation, seq0)}
            onError={() => handleError(0, slot0.generation, seq0)}
            onLoadEnd={() => handleLoadEnd(0, slot0.generation, seq0)}
            style={[
              portalStageStyles.layer,
              { opacity: opacity0, zIndex: frontIs0 ? 2 : 1 },
            ]}
          />
        ) : null}
        {source1 ? (
          <Image
            source={source1}
            fadeDuration={0}
            resizeMode="contain"
            onLoad={() => handleLoad(1, slot1.generation, seq1)}
            onError={() => handleError(1, slot1.generation, seq1)}
            onLoadEnd={() => handleLoadEnd(1, slot1.generation, seq1)}
            style={[
              portalStageStyles.layer,
              { opacity: opacity1, zIndex: frontIs0 ? 1 : 2 },
            ]}
          />
        ) : null}
      </View>
    );
  }),
);

const portalStageStyles = StyleSheet.create({
  layer: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    width: "100%",
    height: "100%",
  },
});

// ---------------------------------------------------------------------------
// Swipe-Down Bottom Drawer Sheet (Native-Driver Finger Tracking)
// ---------------------------------------------------------------------------

function PortalDrawerSheet({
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

// ---------------------------------------------------------------------------
// Portal Helpers & OpenCU Exported Contracts
// ---------------------------------------------------------------------------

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
      return { bg: p.accentContainer, fg: p.accentText, border: p.accentBorder };
    case "stoppedByPerson":
      return { bg: p.errorContainer, fg: p.error, border: p.errorBorder };
    default:
      return { bg: p.surface2, fg: p.ink, border: p.divider };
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
  persistWhileWorking = false,
): cursor is BrowserCursorOverlay {
  if (ownership !== "agentWorking") return false;
  if (!cursor) return false;
  if (!Number.isFinite(cursor.x) || !Number.isFinite(cursor.y) || !Number.isFinite(cursor.at)) return false;
  if (persistWhileWorking) return true;
  return nowMs - cursor.at <= AI_CURSOR_STALE_MS;
}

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
  persistWhileWorking = true,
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
  /** Keep the virtual cursor persistently rendered across thinking gaps while `ownership === "agentWorking"` (default `true`). */
  persistWhileWorking?: boolean;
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
    if (persistWhileWorking || !cursor || ownership !== "agentWorking") return;
    const now = Date.now();
    setNowTick(now);
    const remaining = AI_CURSOR_STALE_MS - Math.max(0, now - cursor.at);
    if (remaining <= 0) return;
    const timer = setTimeout(() => setNowTick(Date.now()), remaining + 32);
    return () => clearTimeout(timer);
  }, [cursor?.at, ownership, persistWhileWorking]);

  const visible = isFreshAiCursor(cursor, ownership, nowTick, persistWhileWorking) && boxW > 0 && boxH > 0;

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
    let cancelled = false;
    let unsub: (() => void) | null = null;
    const runAfterInteractions = (
      ReactNative as { InteractionManager?: { runAfterInteractions?: MobileInteractionRunner } }
    ).InteractionManager?.runAfterInteractions;
    // Defer non-critical portal.list + portal stream subscription until after screen navigation
    // & initial chat first-paint settle so session.events gets unobstructed WS & JS thread priority.
    const cancelDeferred = scheduleAfterMobileInteractions(runAfterInteractions, () => {
      if (cancelled) return;
      refresh();
      if (unsupportedPortalHosts.get(hostId) === verKey) return;
      unsub = subscribe(hostId, "portal", {}, (raw) => {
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
    });
    return () => {
      cancelled = true;
      cancelDeferred();
      unsub?.();
    };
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
          accessibilityLabel={top ? `展开远程画面 (${items.length})` : "打开远程画面"}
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
                  : `远程画面 · ${items.length}`
              : "远程画面"}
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
      accessibilityLabel={`展开远程画面 ${top.title}`}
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
          {items.length > 1 ? `${items.length} 个会话 · ` : ""}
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

// ---------------------------------------------------------------------------
// Main Modal (Hidden Short-Circuit Prevents Background Re-Renders)
// ---------------------------------------------------------------------------

export interface MobilePortalModalProps {
  visible: boolean;
  agent?: Agent | null;
  host?: Device | null;
  items?: PortalItem[];
  initialItem?: PortalItem | null;
  initialWindowId?: string;
  autoOpenScreen?: boolean;
  onDismiss: () => void;
  onChanged?: () => void;
}

export function MobilePortalModal(props: MobilePortalModalProps) {
  if (!props.visible) return null;
  return <MobilePortalModalContent {...props} />;
}

function MobilePortalModalContent({
  visible,
  agent,
  host,
  items: propItems,
  initialItem,
  initialWindowId,
  autoOpenScreen = false,
  onDismiss,
  onChanged,
}: MobilePortalModalProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const deviceId = agent?.deviceId ?? host?.id ?? "";
  const agentKey = agent?.key;
  const hostName = host?.name ?? "";
  useLive((s) => (deviceId ? s.direct[deviceId] : undefined));
  const relayRttMs = useLive((s) => s.rttMs);
  const [hostItems, setHostItems] = useState<PortalItem[]>([]);
  const items = propItems ?? hostItems;
  const [selectedId, setSelectedId] = useState<string | null>(initialItem?.id ?? null);
  const [itemPatch, setItemPatch] = useState<PortalItem | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const [frameDims, setFrameDims] = useState<{ width?: number; height?: number }>({});
  const [heartbeat, setHeartbeat] = useState<PortalHeartbeatPayload | null>(null);
  const [metrics, setMetrics] = useState<{ fps: number; kbps: number }>({ fps: 0, kbps: 0 });
  const [, setTransportTick] = useState(0);
  const [boxSize, setBoxSize] = useState(() => {
    const win = Dimensions.get("window");
    return { width: Math.max(320, win.width || 360), height: Math.max(360, (win.height || 720) - 180) };
  });
  const [urlInput, setUrlInput] = useState("");
  const [textInput, setTextInput] = useState("");
  const [newUrlInput, setNewUrlInput] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cuActionBusy, setCuActionBusy] = useState<"takeover" | "resume" | "stop" | null>(null);
  const [aiCursorActive, setAiCursorActive] = useState(false);

  // Remote desktop controls, sheets, fullscreen & multi-touch viewport
  const [windows, setWindows] = useState<RemoteWindowInfo[]>([]);
  const [caps, setCaps] = useState<HostPortalCapabilities | null>(null);
  const savedControlMode = useSettings((s) => s.portalControlMode);
  const trackpadHintSeen = useSettings((s) => s.portalTrackpadHintSeen);
  const [controlMode, setControlModeState] = useState<MobilePortalControlMode>(() =>
    normalizeMobilePortalControlMode(savedControlMode),
  );
  const setControlMode = useCallback(
    (next: MobilePortalControlMode | ((prev: MobilePortalControlMode) => MobilePortalControlMode)) => {
      setControlModeState((prev) => {
        const resolved = typeof next === "function" ? next(prev) : next;
        const normalized = normalizeMobilePortalControlMode(resolved);
        useSettings.getState().set({
          portalControlMode: normalized,
          ...(normalized === "touch" ? { portalTrackpadHintSeen: true } : {}),
        });
        return normalized;
      });
    },
    [],
  );
  useEffect(() => {
    setControlModeState(normalizeMobilePortalControlMode(savedControlMode));
  }, [savedControlMode]);
  const [presetId, setPresetId] = useState<MobilePortalPreset["id"]>(DEFAULT_MOBILE_PORTAL_PRESET_ID);
  const [sharpHoldActive, setSharpHoldActive] = useState(false);
  const [zoomMode, setZoomMode] = useState<PortalMobileZoomMode>("fit");
  const [hideRemoteCursor, setHideRemoteCursor] = useState(false);
  const [routePref, setRoutePref] = useState<DirectRoutePreference>(() => mobileRouteMemory.getRoutePreference());
  const [freezeBanner, setFreezeBanner] = useState<MobileFreezeBannerState | null>(null);
  const [surfaceEpoch, setSurfaceEpoch] = useState(0);
  const freezeWatchRef = useRef<MobilePortalFreezeWatch | null>(null);
  const inputWatchRef = useRef<MobilePortalInputWatch | null>(null);
  const hasSeenPulseRef = useRef(false);
  const hideRemoteCursorRef = useRef(hideRemoteCursor);
  hideRemoteCursorRef.current = hideRemoteCursor;
  const [viewport, setViewport] = useState<PortalViewportTransform>(INITIAL_VIEWPORT);
  const [fullscreen, setFullscreen] = useState(false);
  const [landscapeRotated, setLandscapeRotated] = useState(false);
  const [fullscreenToolbarVisible, setFullscreenToolbarVisible] = useState(true);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [qualitySheetOpen, setQualitySheetOpen] = useState(false);
  const [moreSheetOpen, setMoreSheetOpen] = useState(false);
  const [longPressDragging, setLongPressDragging] = useState(false);
  const [cursorNxNy, setCursorNxNy] = useState<{ nx: number; ny: number }>({ nx: 0.5, ny: 0.5 });
  const [dragLocked, setDragLocked] = useState(false);
  const [stageTouching, setStageTouching] = useState(false);
  const [latchedMods, setLatchedMods] = useState<string[]>([]);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // Reveal / file preview state
  const [dirPath, setDirPath] = useState(agent?.cwd || "~");
  const [parentDir, setParentDir] = useState<string | null>(null);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [previewTitle, setPreviewTitle] = useState<string | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewImg, setPreviewImg] = useState<string | null>(null);
  const [directFileUrl, setDirectFileUrl] = useState<string | null>(null);

  const stageRef = useRef<PortalFrameStageHandle | null>(null);
  const lastFrameRef = useRef<PortalFramePayload | null>(null);
  const streamSubRef = useRef<StreamSubscription | null>(null);
  const ackSinkRef = useRef<((seq: number) => void) | null>(null);
  const previewLoadAbortRef = useRef<AbortController | null>(null);
  const lastRawCursorByKeyRef = useRef<Map<string, MobileCursorClockEntry>>(new Map());
  const autoOpenedForRef = useRef<string | null>(null);
  const gestureClassifierRef = useRef<PortalGestureClassifier>(new PortalGestureClassifier());
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastWheelSentAtRef = useRef(0);
  const pendingWheelDeltaYRef = useRef(0);

  const resetViewport = useCallback(() => {
    const next = gestureClassifierRef.current.setViewport(INITIAL_VIEWPORT);
    setViewport(next);
  }, []);

  useEffect(() => {
    return () => {
      previewLoadAbortRef.current?.abort();
      previewLoadAbortRef.current = null;
      lastRawCursorByKeyRef.current.clear();
      autoOpenedForRef.current = null;
      if (longPressTimerRef.current) {
        clearTimeout(longPressTimerRef.current);
        longPressTimerRef.current = null;
      }
      gestureClassifierRef.current.reset();
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    if (initialItem) setSelectedId(initialItem.id);
    else if (!selectedId || !items.some((x) => x.id === selectedId)) setSelectedId(items[0]?.id ?? null);
  }, [initialItem, items, selectedId, visible]);

  useEffect(() => {
    if (!visible || !deviceId) return;
    ensureDirectLinkNow(deviceId);
    const timer = setInterval(() => setTransportTick((n) => n + 1), STREAM_STATS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [deviceId, visible]);

  // Host-direct portal inventory + optional auto-open of screen:0 without requiring an active Agent.
  useEffect(() => {
    if (!visible || !deviceId) return;
    let alive = true;
    const managedByModal = propItems === undefined;
    const targetWindowId = initialWindowId || DIRECT_REMOTE_DESKTOP_WINDOW_ID;

    void call(deviceId, "portal.list", { includeWindows: true })
      .then(async (res) => {
        if (!alive) return;
        const listed = (res.items ?? []).map((it) =>
          normalizeIncomingPortalItemCursor(it, lastRawCursorByKeyRef.current),
        );
        setWindows(res.windows ?? []);
        setCaps(res.capabilities ?? null);
        if (managedByModal) {
          setHostItems(listed);
        }
        const openKey = `${deviceId}:${targetWindowId}`;
        if (autoOpenScreen && autoOpenedForRef.current !== openKey) {
          autoOpenedForRef.current = openKey;
          const existingScreen = listed.find(
            (it) => it.kind === "window" && (it.windowId || DIRECT_REMOTE_DESKTOP_WINDOW_ID) === targetWindowId && !it.agentKey,
          );
          if (existingScreen) {
            setSelectedId(existingScreen.id);
            return;
          }
          setBusy(true);
          setErr(null);
          try {
            const openParams = buildDirectRemoteDesktopOpenParams({ id: deviceId, name: hostName || deviceId });
            const opened = await call(deviceId, "portal.open", {
              kind: "window",
              windowId: targetWindowId,
              title: targetWindowId === DIRECT_REMOTE_DESKTOP_WINDOW_ID ? openParams.title : `${hostName || "远端电脑"} · ${targetWindowId}`,
            });
            if (!alive) return;
            const norm = normalizeIncomingPortalItemCursor(opened.item, lastRawCursorByKeyRef.current);
            if (managedByModal) {
              setHostItems((prev) => [norm, ...prev.filter((x) => x.id !== norm.id)]);
            }
            setSelectedId(norm.id);
            onChanged?.();
          } catch (e) {
            if (!alive) return;
            const errObj = e as { code?: string; message?: string };
            if (errObj?.code === "unsupported" || /unknown method\s+portal\./i.test(String(errObj?.message ?? ""))) {
              setErr("这台电脑的 hrp 版本较旧，暂不支持远程桌面回传，请先更新 hostd");
            } else {
              setErr(friendlyError(e));
            }
          } finally {
            if (alive) setBusy(false);
          }
        }
      })
      .catch((e) => {
        if (!alive || !autoOpenScreen) return;
        setErr(friendlyError(e));
      });

    let unsubHostList: (() => void) | undefined;
    if (managedByModal) {
      unsubHostList = subscribe(deviceId, "portal", {}, (raw) => {
        const ev = raw as Partial<PortalStreamEvent>;
        if (!alive || ev?.kind !== "portal_event" || !ev.item) return;
        const item = ev.item;
        setHostItems((prev) => {
          if (ev.action === "closed") return prev.filter((x) => x.id !== item.id);
          const norm = normalizeIncomingPortalItemCursor(item, lastRawCursorByKeyRef.current);
          const idx = prev.findIndex((x) => x.id === norm.id);
          if (idx < 0) return [norm, ...prev];
          const next = [...prev];
          next[idx] = norm;
          return next;
        });
      });
    }

    return () => {
      alive = false;
      unsubHostList?.();
    };
  }, [autoOpenScreen, deviceId, hostName, initialWindowId, onChanged, propItems, visible]);

  const baseActive = items.find((x) => x.id === selectedId) ?? items[0] ?? null;
  const active = baseActive && itemPatch && itemPatch.id === baseActive.id ? itemPatch : baseActive;

  const activePreset = MOBILE_PRESETS.find((x) => x.id === presetId) ?? MOBILE_PRESETS[0]!;
  const presetRef = useRef<MobilePortalPreset>(activePreset);
  useLayoutEffect(() => {
    presetRef.current = activePreset;
  }, [activePreset]);

  const frameSizeRef = useRef<{ width?: number; height?: number }>({});
  const statSamplesRef = useRef<Array<{ at: number; bytes: number }>>([]);
  const lastFrameSeqRef = useRef(-1);
  const currentPortalId = active?.id ?? "";
  const activeTargetRef = useRef<{ epoch: number; visible: boolean; deviceId: string; portalId: string }>({
    epoch: 1,
    visible,
    deviceId,
    portalId: currentPortalId,
  });
  useLayoutEffect(() => {
    const prev = activeTargetRef.current;
    if (
      prev.visible !== visible ||
      prev.deviceId !== deviceId ||
      prev.portalId !== currentPortalId
    ) {
      activeTargetRef.current = {
        epoch: prev.epoch + 1,
        visible,
        deviceId,
        portalId: currentPortalId,
      };
    }
  }, [currentPortalId, deviceId, visible]);

  const recomputeMetrics = useCallback(() => {
    const now = Date.now();
    const kept = statSamplesRef.current.filter((s) => now - s.at <= STREAM_METRICS_WINDOW_MS);
    statSamplesRef.current = kept;
    const fps = kept.length;
    const totalBytes = kept.reduce((acc, s) => acc + s.bytes, 0);
    const kbps = Math.round(totalBytes / 1024);
    setMetrics((prev) => (prev.fps === fps && prev.kbps === kbps ? prev : { fps, kbps }));
  }, []);

  const handleStageAckFrame = useCallback(
    (seq: number, bytes: number, portalId?: string | null, ackDeviceId?: string | null) => {
      if (portalId && portalId !== activeTargetRef.current.portalId) return;
      if (ackDeviceId && ackDeviceId !== activeTargetRef.current.deviceId) return;
      if (seq !== lastFrameSeqRef.current) {
        lastFrameSeqRef.current = seq;
        statSamplesRef.current.push({ at: Date.now(), bytes });
      }
      ackSinkRef.current?.(seq);
    },
    [],
  );

  const handleStageVisualReady = useCallback((dims: { width?: number; height?: number }) => {
    frameSizeRef.current = dims;
    setHasFrame(true);
    freezeWatchRef.current?.recordRenderedFrame();
    setFrameDims((prev) => (prev.width === dims.width && prev.height === dims.height ? prev : dims));
  }, []);

  const fetchFrameOnce = useCallback(async () => {
    if (!visible || !active || !deviceId) return;
    const reqEpoch = activeTargetRef.current.epoch;
    const reqDeviceId = deviceId;
    const reqPortalId = active.id;
    try {
      const cfg = presetRef.current;
      const res = await call(
        reqDeviceId,
        "portal.frame",
        { portalId: reqPortalId, maxWidth: cfg.maxWidth, quality: cfg.quality, showCursor: true },
        PORTAL_FRAME_CAPTURE_TIMEOUT_MS,
      );
      if (
        !isPortalFrameResponseCurrent({
          requestEpoch: reqEpoch,
          currentEpoch: activeTargetRef.current.epoch,
          requestDeviceId: reqDeviceId,
          currentDeviceId: activeTargetRef.current.deviceId,
          requestPortalId: reqPortalId,
          currentPortalId: activeTargetRef.current.portalId,
          responsePortalId: res.frame?.portalId ?? res.item?.id,
          visible: activeTargetRef.current.visible,
        })
      ) {
        return;
      }
      if (res.item && res.item.id === reqPortalId) {
        setItemPatch(normalizeIncomingPortalItemCursor(res.item, lastRawCursorByKeyRef.current));
      }
      if (res.frame && res.frame.portalId === reqPortalId && (res.frame.data || res.frame.rawBytes?.byteLength)) {
        lastFrameRef.current = res.frame;
        frameSizeRef.current = { width: res.frame.width, height: res.frame.height };
        stageRef.current?.pushFrame(res.frame);
      }
    } catch (e) {
      if (
        !isPortalFrameResponseCurrent({
          requestEpoch: reqEpoch,
          currentEpoch: activeTargetRef.current.epoch,
          requestDeviceId: reqDeviceId,
          currentDeviceId: activeTargetRef.current.deviceId,
          requestPortalId: reqPortalId,
          currentPortalId: activeTargetRef.current.portalId,
          visible: activeTargetRef.current.visible,
        })
      ) {
        return;
      }
      setErr(friendlyError(e));
    }
  }, [active, deviceId, visible]);

  useEffect(() => {
    setDragLocked(false);
    setLongPressDragging(false);
    setLatchedMods([]);
    setStatusNotice(null);
    setCuActionBusy(null);
    resetViewport();
    setHeartbeat(null);
    setHasFrame(false);
    setFrameDims({});
    lastFrameRef.current = null;
    frameSizeRef.current = {};
    statSamplesRef.current = [];
    lastFrameSeqRef.current = -1;
    lastRawCursorByKeyRef.current.clear();
    stageRef.current?.reset();
    setMetrics({ fps: 0, kbps: 0 });
  }, [active?.id, deviceId, resetViewport]);

  useEffect(() => {
    if (!visible || !active || (active.kind !== "browser" && active.kind !== "window")) return;
    const timer = setInterval(recomputeMetrics, STREAM_STATS_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [active?.id, active?.kind, recomputeMetrics, visible]);

  useEffect(() => {
    if (!visible || !active || !deviceId) return;
    setErr(null);
    setItemPatch(null);
    setUrlInput(active.url ?? "");
    if (active.kind !== "browser" && active.kind !== "window") {
      stageRef.current?.reset();
      setHasFrame(false);
      return;
    }
    let alive = true;
    let ackInFlight = false;
    let pendingAckSeq = 0;
    let lastAckedSeq = 0;

    const flushAck = () => {
      if (!alive || ackInFlight || pendingAckSeq <= lastAckedSeq) return;
      const seq = pendingAckSeq;
      ackInFlight = true;
      lastAckedSeq = seq;
      // Frame ACK is gated by PortalFrameStage onLoad so hostd paces capture to real decode speed.
      void call(deviceId, "portal.input", { portalId: active.id, input: { type: "ack", seq } })
        .catch(() => {})
        .finally(() => {
          ackInFlight = false;
          if (alive && pendingAckSeq > lastAckedSeq) flushAck();
        });
    };

    ackSinkRef.current = (seq: number) => {
      if (!alive || seq <= pendingAckSeq) return;
      pendingAckSeq = seq;
      flushAck();
    };

    const progress = new PortalFrameProgress();
    let capturing = false;
    const capture = () => {
      if (capturing || !alive) return;
      capturing = true;
      // Always read the latest presetRef so idle tail repairs never revert to the initial preset.
      const latestCfg = presetRef.current;
      void call(
        deviceId,
        "portal.frame",
        { portalId: active.id, maxWidth: latestCfg.maxWidth, quality: latestCfg.quality, showCursor: !hideRemoteCursorRef.current },
        PORTAL_FRAME_CAPTURE_TIMEOUT_MS,
      )
        .then((res) => {
          if (!alive) return;
          if (res.item) setItemPatch(normalizeIncomingPortalItemCursor(res.item, lastRawCursorByKeyRef.current));
          if (
            res.frame &&
            res.frame.portalId === active.id &&
            (res.frame.data || res.frame.rawBytes?.byteLength) &&
            progress.accept(res.frame.seq)
          ) {
            lastFrameRef.current = res.frame;
            frameSizeRef.current = { width: res.frame.width, height: res.frame.height };
            stageRef.current?.pushFrame(res.frame);
          }
        })
        .catch(() => {})
        .finally(() => {
          capturing = false;
        });
    };
    capture();

    const buildStreamParams = () => {
      const latestCfg = presetRef.current;
      return {
        portalId: active.id, fps: latestCfg.fps, maxWidth: latestCfg.maxWidth, quality: latestCfg.quality,
        showCursor: !hideRemoteCursorRef.current, binaryFrames: true,
      };
    };

    const emitViewerLog = (entry: unknown) => {
      void call(deviceId, "portal.input", { portalId: active.id, input: { type: "config", viewerLog: entry } as unknown as PortalInputAction }).catch(() => {});
    };
    const fw = new MobilePortalFreezeWatch({
      portalId: active.id,
      callbacks: {
        onBannerChange: setFreezeBanner,
        onRebuildSurface: (nextEpoch) => { setSurfaceEpoch(nextEpoch); stageRef.current?.reset(); capture(); },
        onViewerLog: emitViewerLog,
      },
    });
    const iw = new MobilePortalInputWatch({
      portalId: active.id,
      onBypassFallback: () => { evictMobileDirectLinkForBypass(deviceId); },
      onViewerLog: emitViewerLog,
    });
    hasSeenPulseRef.current = false;
    freezeWatchRef.current = fw; inputWatchRef.current = iw;
    const freezeTimer = setInterval(() => { if (alive) { fw.evaluate(); iw.evaluate(); } }, PORTAL_PULSE_INTERVAL_MS);
    const appStateSub = typeof AppState?.addEventListener === "function"
      ? AppState.addEventListener("change", (nextState) => {
          if (!alive) return;
          void call(deviceId, "portal.input", { portalId: active.id, input: { type: "config", viewerHidden: nextState !== "active" } as unknown as PortalInputAction }).catch(() => {});
        })
      : null;

    const unsub = subscribe(
      deviceId,
      "portal",
      buildStreamParams,
      (raw) => {
        const ev = raw as Partial<PortalStreamEvent> & { kind?: string };
        if (!alive || !ev) return;
        const pulse = sanitizePortalPulseMessage(raw);
        if (pulse && pulse.portalId === active.id) { hasSeenPulseRef.current = true; fw.recordPulse(pulse); iw.recordPulseInputSeq(pulse.inputSeq); return; }
        if ((raw as { kind?: string } | null)?.kind === "host_resumed") { void call(deviceId, "portal.input", { portalId: active.id, input: { type: "config", keyframe: true } }).catch(() => {}); capture(); return; }
        if (ev.kind === "portal_event" && ev.item && ev.item.id === active.id) {
          if (ev.action === "opened" || ev.action === "closed") {
            lastRawCursorByKeyRef.current.delete(`${ev.item.id}:cu`); lastRawCursorByKeyRef.current.delete(`${ev.item.id}:aib`);
          }
          setItemPatch(normalizeIncomingPortalItemCursor(ev.item, lastRawCursorByKeyRef.current));
        } else if (ev.kind === "portal_heartbeat" && ev.portalId === active.id) {
          fw.recordHeartbeat();
          setHeartbeat(ev as PortalHeartbeatPayload);
          if (ev.idle && !capturing && progress.requestRepair(ev.lastSentSeq)) capture();
        } else if (ev.kind === "portal_frame" && ev.portalId === active.id && (Boolean(ev.data) || Boolean(ev.rawBytes?.byteLength))) {
          const f = ev as PortalFramePayload;
          fw.recordPacketReceived();
          if (!progress.accept(f.seq)) return;
          lastFrameRef.current = f; frameSizeRef.current = { width: f.width, height: f.height };
          stageRef.current?.pushFrame(f);
        }
      },
    );
    streamSubRef.current = unsub;
    return () => {
      alive = false; clearInterval(freezeTimer); appStateSub?.remove?.();
      freezeWatchRef.current = null; inputWatchRef.current = null; setFreezeBanner(null);
      ackSinkRef.current = null; streamSubRef.current = null; unsub();
    };
  }, [active?.id, active?.kind, active?.url, deviceId, visible]);

  const loadPreviewFile = useCallback(
    async (relOrAbs: string) => {
      if (!deviceId || !agentKey) return;
      previewLoadAbortRef.current?.abort();
      const ctrl = new AbortController();
      previewLoadAbortRef.current = ctrl;
      setPreviewTitle(relOrAbs.split(/[\\/]/).pop() || relOrAbs);
      setPreviewText(null);
      setPreviewImg(null);
      setDirectFileUrl(null);
      try {
        const ep = getDirectEndpoint(deviceId);
        const html = /\.html?$/i.test(relOrAbs);
        if (ep) {
          const ticket = await call(deviceId, "portal.fileTicket", { agent: agentKey, path: relOrAbs }).catch(() => null);
          if (ctrl.signal.aborted) return;
          if (ticket) {
            const hostAddr = ep.addr.includes(":") ? `[${ep.addr}]` : ep.addr;
            const entry = ticket.entryPath ? `/${encodeURIComponent(ticket.entryPath)}` : "";
            setDirectFileUrl(`http://${hostAddr}:${ep.port}${DIRECT_PORTAL_FS_PREFIX}/${encodeURIComponent(ticket.token)}${entry}`);
            if (html) {
              const prefix = ticket.size
                ? await call(deviceId, "files.read", {
                    agent: agentKey,
                    path: relOrAbs,
                    offset: 0,
                    maxBytes: HTML_SNIPPET_BYTES,
                  }).catch(() => null)
                : null;
              if (!ctrl.signal.aborted) setPreviewText(mobileHtmlSummary(prefix?.text ?? "", ticket.size > 0));
              return;
            }
          }
        }
        if (html) {
          const b = await call(deviceId, "portal.bundleHtml", { agent: agentKey, path: relOrAbs });
          if (!ctrl.signal.aborted) setPreviewText(mobileHtmlSummary(b?.html ?? "", false));
          return;
        }
        const full = await loadFileFull(
          ({ offset, maxBytes }) =>
            call(deviceId, "files.read", {
              agent: agentKey,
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
    [agentKey, deviceId],
  );

  useEffect(() => {
    if (!visible || !active || !deviceId || (active.kind !== "reveal" && active.kind !== "file" && active.kind !== "html")) return;
    if (active.kind === "reveal" && agentKey) {
      const startDir = active.parentDir || active.targetPath || agent?.cwd || "~";
      setDirPath(startDir);
      void call(deviceId, "portal.dirList", { portalId: active.id, agent: agentKey, path: startDir })
        .then((res) => {
          setDirPath(res.dirPath);
          setParentDir(res.parentDir);
          setEntries(res.entries);
        })
        .catch((e) => setErr(friendlyError(e)));
    }
    if (active.targetPath) void loadPreviewFile(active.targetPath);
  }, [active?.id, active?.kind, active?.parentDir, active?.targetPath, agent?.cwd, agentKey, deviceId, loadPreviewFile, visible]);

  const sendInput = useCallback(
    async (input: PortalInputAction): Promise<{ clipboardText?: string } | null> => {
      if (!active || !deviceId || !canSendMobilePortalInput(active, input)) return null;
      const isInteractive = input.type === "pointer" || input.type === "key" || input.type === "wheel" || input.type === "text";
      if (isInteractive) freezeWatchRef.current?.recordUserInput();
      const seq = isInteractive ? (inputWatchRef.current?.recordInputDispatched() ?? 0) : 0;
      try {
        const res = await call(deviceId, "portal.input", { portalId: active.id, input }, PORTAL_INPUT_RPC_TIMEOUT_MS);
        if (seq > 0 && !hasSeenPulseRef.current) inputWatchRef.current?.recordInputConfirmed(seq);
        if (res.url) setUrlInput(res.url);
        return res;
      } catch (e) {
        if (input.type !== "pointer" || (input.action !== "move" && input.action !== "drag")) setErr(friendlyError(e));
        return null;
      }
    },
    [active, deviceId],
  );

  const openNew = useCallback(
    async (kind: "browser" | "window", target?: string, customTitle?: string) => {
      if (!deviceId) return;
      setBusy(true);
      setErr(null);
      try {
        const res = await call(deviceId, "portal.open", {
          ...(agentKey ? { agent: agentKey } : {}),
          kind,
          ...(kind === "browser"
            ? { url: target }
            : { windowId: target || DIRECT_REMOTE_DESKTOP_WINDOW_ID, ...(customTitle ? { title: customTitle } : {}) }),
        });
        if (propItems === undefined) {
          const norm = normalizeIncomingPortalItemCursor(res.item, lastRawCursorByKeyRef.current);
          setHostItems((prev) => [norm, ...prev.filter((x) => x.id !== norm.id)]);
        }
        setSelectedId(res.item.id);
        setMoreSheetOpen(false);
        onChanged?.();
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
    [agentKey, deviceId, onChanged, propItems],
  );

  const closeCurrent = useCallback(async () => {
    if (!active || !deviceId) return;
    setMoreSheetOpen(false);
    await call(deviceId, "portal.close", { portalId: active.id }).catch(() => {});
    if (propItems === undefined) {
      setHostItems((prev) => prev.filter((x) => x.id !== active.id));
    }
    setSelectedId(null);
    onChanged?.();
  }, [active, deviceId, onChanged, propItems]);

  const handleCuTakeover = useCallback(async () => {
    const cu = active?.computerUse;
    if (!active || !deviceId || !cu || cuActionBusy) return;
    if (cu.ownership !== "agentWorking" && cu.ownership !== "agentHandoff") return;
    setCuActionBusy("takeover");
    setErr(null);
    try {
      const res = await call(deviceId, "cu.takeover", { sessionId: cu.sessionId, actor: "user" }, PORTAL_INPUT_RPC_TIMEOUT_MS);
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
      setStatusNotice("已接管，可直接操作远端画面");
      onChanged?.();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setCuActionBusy(null);
    }
  }, [active, controlMode, cuActionBusy, deviceId, onChanged]);

  const handleCuResume = useCallback(async () => {
    const cu = active?.computerUse;
    if (!active || !deviceId || !cu || cuActionBusy || cu.ownership !== "user") return;
    setCuActionBusy("resume");
    setErr(null);
    try {
      const res = await call(deviceId, "cu.resume", { sessionId: cu.sessionId, actor: "user" }, PORTAL_INPUT_RPC_TIMEOUT_MS);
      setItemPatch((prev) => {
        const base = prev && prev.id === active.id ? prev : active;
        if (!base.computerUse) return base;
        return {
          ...base,
          computerUse: { ...base.computerUse, ownership: res.ownership },
        };
      });
      setStatusNotice("已交还 AI 继续执行");
      onChanged?.();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setCuActionBusy(null);
    }
  }, [active, cuActionBusy, deviceId, onChanged]);

  const handleCuStop = useCallback(async () => {
    const cu = active?.computerUse;
    if (!active || !deviceId || !cu || cuActionBusy || cu.ownership === "stoppedByPerson") return;
    setCuActionBusy("stop");
    setErr(null);
    try {
      const res = await call(deviceId, "cu.stop", { sessionId: cu.sessionId, actor: "user" }, PORTAL_INPUT_RPC_TIMEOUT_MS);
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
      setStatusNotice("已人工急停，AI 操作已终止");
      onChanged?.();
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setCuActionBusy(null);
    }
  }, [active, cuActionBusy, deviceId, onChanged]);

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

  const handleSelectPreset = (nextId: MobilePortalPreset["id"]) => {
    const next = MOBILE_PRESETS.find((x) => x.id === nextId);
    if (!next) return;
    presetRef.current = next; setPresetId(next.id); setSharpHoldActive(false);
    if (!active) return;
    const showCursor = !hideRemoteCursorRef.current;
    streamSubRef.current?.updateParams?.({ portalId: active.id, fps: next.fps, maxWidth: next.maxWidth, quality: next.quality, showCursor, binaryFrames: true });
    void sendInput({ type: "config", fps: next.fps, maxWidth: next.maxWidth, quality: next.quality, showCursor, qualityMode: "hd60" } as unknown as PortalInputAction);
    setStatusNotice(`画质已切换为「${next.label}」`);
  };

  const handlePushClipboard = async () => {
    if (!canSendMobilePortalInput(active, { type: "clipboard" })) return;
    try {
      const local = (await Clipboard.getStringAsync()) || textInput;
      if (!local) {
        setStatusNotice("本机剪贴板为空，可先输入文字后再同步");
        return;
      }
      await sendInput({ type: "clipboard", action: "set", text: local });
      setStatusNotice(`已发送到远端剪贴板（${local.length} 字符）`);
      setMoreSheetOpen(false);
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
        setStatusNotice("远端剪贴板暂无文本内容");
        return;
      }
      await Clipboard.setStringAsync(txt);
      const preview = txt.replace(/\s+/g, " ").slice(0, 28);
      setStatusNotice(`已拉取远端剪贴板：${preview}${txt.length > 28 ? "…" : ""}`);
      setMoreSheetOpen(false);
    } catch (e) {
      setErr(friendlyError(e));
    }
  };

  const readOnlySpace = Boolean(active?.egoSpace && (!active.canInteract || active.egoSpace.pagePreview));
  const cuOwnedByUser = !active?.computerUse || active.computerUse.ownership === "user";
  const inputBanner = useMemo(
    () => resolveMobilePortalBannerState(caps, active?.kind ?? null),
    [active?.kind, caps],
  );
  const portalControlState = useMemo(
    () =>
      resolveMobilePortalControlState({
        caps,
        activeKind: active?.kind ?? null,
        preferredMode: controlMode,
        readOnlySpace,
        cuOwnedByUser,
      }),
    [active?.kind, caps, controlMode, cuOwnedByUser, readOnlySpace],
  );
  const cuInteractive = portalControlState.canInteract;
  const effectiveControlMode: MobilePortalControlMode = portalControlState.effectiveMode;
  const isMissingInputComponent = portalControlState.isMissingInputComponent;

  const stageGeom = useMemo(
    () =>
      computeLandscapeStageGeometry({
        containerW: boxSize.width,
        containerH: boxSize.height,
        rotatedLandscape: fullscreen && landscapeRotated,
      }),
    [boxSize.height, boxSize.width, fullscreen, landscapeRotated],
  );

  useEffect(() => {
    gestureClassifierRef.current.setStageSize(stageGeom.width, stageGeom.height);
    setViewport((prev) => clampPortalViewport(prev, stageGeom.width, stageGeom.height));
  }, [stageGeom.height, stageGeom.width]);

  // Refs so PanResponder always accesses fresh coordinates & settings without recreating responder per move.
  const controlModeRef = useRef(effectiveControlMode);
  controlModeRef.current = effectiveControlMode;
  const cursorRef = useRef(cursorNxNy);
  cursorRef.current = cursorNxNy;
  const boxSizeRef = useRef(boxSize);
  boxSizeRef.current = boxSize;
  const stageGeomRef = useRef(stageGeom);
  stageGeomRef.current = stageGeom;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const dragLockRef = useRef(dragLocked);
  dragLockRef.current = dragLocked;
  const latchedModsRef = useRef(latchedMods);
  latchedModsRef.current = latchedMods;
  const sendInputRef = useRef(sendInput);
  sendInputRef.current = sendInput;
  const lastMoveSentAtRef = useRef(0);
  const moveInFlightRef = useRef(false);
  const pendingMoveRef = useRef<{ action: "move" | "drag"; nx: number; ny: number } | null>(null);
  const deviceIdRef = useRef(deviceId);
  deviceIdRef.current = deviceId;

  const flushTrackpadMove = useCallback(() => {
    if (moveInFlightRef.current) return;
    const pend = pendingMoveRef.current;
    if (!pend) return;
    const now = Date.now();
    const minInterval = getDirectTransportInfo(deviceIdRef.current).isDirect
      ? POINTER_MOVE_INTERVAL_DIRECT_MS
      : POINTER_MOVE_INTERVAL_RELAY_MS;
    const wait = minInterval - (now - lastMoveSentAtRef.current);
    if (wait > 0) {
      setTimeout(flushTrackpadMove, wait);
      return;
    }
    lastMoveSentAtRef.current = now;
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

  const clearLongPressTimer = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  }, []);

  const stageResponder = useMemo(() => {
    const extractLogicalTouches = (evt: {
      nativeEvent: {
        locationX?: number;
        locationY?: number;
        touches?: ReadonlyArray<{ identifier?: string | number; locationX?: number; locationY?: number }>;
      };
    }): TouchSample[] => {
      const box = boxSizeRef.current;
      const geom = stageGeomRef.current;
      const rawTouches = evt.nativeEvent.touches;
      const list =
        rawTouches && rawTouches.length > 0
          ? rawTouches
          : [
              {
                identifier: 0,
                locationX: evt.nativeEvent.locationX ?? box.width / 2,
                locationY: evt.nativeEvent.locationY ?? box.height / 2,
              },
            ];
      return list.map((t, idx) => {
        const mapped = mapTouchToLogicalStage({
          x: typeof t.locationX === "number" ? t.locationX : box.width / 2,
          y: typeof t.locationY === "number" ? t.locationY : box.height / 2,
          containerW: box.width,
          containerH: box.height,
          rotateDeg: geom.rotateDeg,
        });
        return { id: t.identifier ?? idx, x: mapped.x, y: mapped.y };
      });
    };

    const resolveTargetNxNy = (x: number, y: number): { nx: number; ny: number } => {
      if (controlModeRef.current === "trackpad") {
        return cursorRef.current;
      }
      const geom = stageGeomRef.current;
      const vp = viewportRef.current;
      const fs = frameSizeRef.current;
      return mapContainedTap({
        locationX: x,
        locationY: y,
        boxW: geom.width,
        boxH: geom.height,
        imgW: fs.width,
        imgH: fs.height,
        zoom: vp.zoom,
        panX: vp.panX,
        panY: vp.panY,
      });
    };

    const emitWheel = (deltaY: number, x: number, y: number) => {
      if (controlModeRef.current === "view") return;
      pendingWheelDeltaYRef.current += deltaY;
      const now = Date.now();
      if (now - lastWheelSentAtRef.current < WHEEL_FLUSH_INTERVAL_MS) return;
      const dy = pendingWheelDeltaYRef.current;
      pendingWheelDeltaYRef.current = 0;
      lastWheelSentAtRef.current = now;
      if (dy === 0) return;
      const pt = resolveTargetNxNy(x, y);
      void sendInputRef.current({ type: "wheel", nx: pt.nx, ny: pt.ny, deltaX: 0, deltaY: dy });
    };

    return PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderTerminationRequest: () => false,
      onPanResponderGrant: (evt) => {
        setStageTouching(true);
        pendingMoveRef.current = null;
        pendingWheelDeltaYRef.current = 0;
        clearLongPressTimer();
        const touches = extractLogicalTouches(evt);
        const nowMs = Date.now();
        gestureClassifierRef.current.setStageSize(stageGeomRef.current.width, stageGeomRef.current.height);
        gestureClassifierRef.current.setViewport(viewportRef.current);
        const decision = gestureClassifierRef.current.begin(touches, nowMs);
        if (decision.kind === "drag_end") {
          setLongPressDragging(false);
          if (controlModeRef.current !== "view") {
            const pt =
              controlModeRef.current === "trackpad"
                ? cursorRef.current
                : resolveTargetNxNy(decision.x, decision.y);
            pendingMoveRef.current = null;
            void sendInputRef.current({ type: "pointer", action: "up", nx: pt.nx, ny: pt.ny, button: "left" });
          }
        }
        if (touches.length === 1 && controlModeRef.current !== "view") {
          longPressTimerRef.current = setTimeout(() => {
            longPressTimerRef.current = null;
            const lp = gestureClassifierRef.current.checkLongPress(Date.now());
            if (lp.kind === "drag_start") {
              const pt = resolveTargetNxNy(lp.x, lp.y);
              cursorRef.current = pt;
              setCursorNxNy(pt);
              setLongPressDragging(true);
              void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
              void sendInputRef.current({
                type: "pointer",
                action: "down",
                nx: pt.nx,
                ny: pt.ny,
                button: "left",
              });
            }
          }, PORTAL_LONG_PRESS_DRAG_MS);
        }
      },
      onPanResponderStart: (evt) => {
        const touches = extractLogicalTouches(evt);
        if (touches.length < 2) return;
        // Staggered second finger landing after initial single-finger grant: cancel pending
        // single-finger long-press immediately and escalate to two-finger session without waiting for MOVE.
        clearLongPressTimer();
        if (gestureClassifierRef.current.getTwoFingerMode() !== null) return;
        gestureClassifierRef.current.setStageSize(stageGeomRef.current.width, stageGeomRef.current.height);
        gestureClassifierRef.current.setViewport(viewportRef.current);
        const decision = gestureClassifierRef.current.begin(touches, Date.now());
        if (decision.kind === "drag_end") {
          setLongPressDragging(false);
          if (controlModeRef.current !== "view") {
            const pt =
              controlModeRef.current === "trackpad"
                ? cursorRef.current
                : resolveTargetNxNy(decision.x, decision.y);
            pendingMoveRef.current = null;
            void sendInputRef.current({ type: "pointer", action: "up", nx: pt.nx, ny: pt.ny, button: "left" });
          }
        }
      },
      onPanResponderMove: (evt) => {
        const touches = extractLogicalTouches(evt);
        if (touches.length >= 2) clearLongPressTimer();
        const decision = gestureClassifierRef.current.move(touches, Date.now());
        switch (decision.kind) {
          case "viewport": {
            viewportRef.current = decision.viewport;
            setViewport(decision.viewport);
            break;
          }
          case "wheel": {
            emitWheel(decision.deltaY, decision.midX, decision.midY);
            break;
          }
          case "drag_start": {
            clearLongPressTimer();
            if (controlModeRef.current === "view") break;
            const pt = resolveTargetNxNy(decision.x, decision.y);
            cursorRef.current = pt;
            setCursorNxNy(pt);
            setLongPressDragging(true);
            void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
            void sendInputRef.current({
              type: "pointer",
              action: "down",
              nx: pt.nx,
              ny: pt.ny,
              button: "left",
            });
            break;
          }
          case "drag_move": {
            if (controlModeRef.current === "view") break;
            const next =
              controlModeRef.current === "trackpad"
                ? stepMobileCursor(
                    cursorRef.current,
                    decision.dx,
                    decision.dy,
                    stageGeomRef.current.width,
                    stageGeomRef.current.height,
                  )
                : resolveTargetNxNy(decision.x, decision.y);
            cursorRef.current = next;
            setCursorNxNy(next);
            pendingMoveRef.current = { action: "drag", nx: next.nx, ny: next.ny };
            flushTrackpadMoveRef.current();
            break;
          }
          case "drag_end": {
            setLongPressDragging(false);
            if (controlModeRef.current === "view") break;
            const pt = resolveTargetNxNy(decision.x, decision.y);
            void sendInputRef.current({ type: "pointer", action: "up", nx: pt.nx, ny: pt.ny, button: "left" });
            break;
          }
          case "move": {
            if (controlModeRef.current === "trackpad") {
              const next = stepMobileCursor(
                cursorRef.current,
                decision.dx,
                decision.dy,
                stageGeomRef.current.width,
                stageGeomRef.current.height,
              );
              cursorRef.current = next;
              setCursorNxNy(next);
              pendingMoveRef.current = {
                action: dragLockRef.current ? "drag" : "move",
                nx: next.nx,
                ny: next.ny,
              };
              flushTrackpadMoveRef.current();
            }
            break;
          }
          default:
            break;
        }
      },
      onPanResponderRelease: () => {
        setStageTouching(false);
        clearLongPressTimer();
        if (pendingWheelDeltaYRef.current !== 0 && controlModeRef.current !== "view") {
          const dy = pendingWheelDeltaYRef.current;
          pendingWheelDeltaYRef.current = 0;
          void sendInputRef.current({
            type: "wheel",
            nx: cursorRef.current.nx,
            ny: cursorRef.current.ny,
            deltaX: 0,
            deltaY: dy,
          });
        }
        const decision = gestureClassifierRef.current.end(Date.now());
        if (decision.kind === "drag_end") {
          setLongPressDragging(false);
          if (controlModeRef.current !== "view") {
            const pt =
              controlModeRef.current === "trackpad"
                ? cursorRef.current
                : resolveTargetNxNy(decision.x, decision.y);
            pendingMoveRef.current = null;
            void sendInputRef.current({ type: "pointer", action: "up", nx: pt.nx, ny: pt.ny, button: "left" });
          }
          return;
        }
        if (decision.kind === "right_click") {
          if (controlModeRef.current !== "view") {
            const pt = resolveTargetNxNy(decision.x, decision.y);
            cursorRef.current = pt;
            setCursorNxNy(pt);
            const mods = latchedModsRef.current;
            void sendInputRef.current({
              type: "pointer",
              action: "click",
              nx: pt.nx,
              ny: pt.ny,
              button: "right",
              ...(mods.length ? { modifiers: mods } : {}),
            });
            if (mods.length) setLatchedMods([]);
          }
          return;
        }
        if (decision.kind === "left_click") {
          if (controlModeRef.current !== "view") {
            pendingMoveRef.current = null;
            const pt = resolveTargetNxNy(decision.x, decision.y);
            cursorRef.current = pt;
            setCursorNxNy(pt);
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
          }
          return;
        }
        if (controlModeRef.current === "trackpad") {
          const pt = cursorRef.current;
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
        clearLongPressTimer();
        const decision = gestureClassifierRef.current.end(Date.now());
        setLongPressDragging(false);
        if (decision.kind === "drag_end" && controlModeRef.current !== "view") {
          const pt = cursorRef.current;
          void sendInputRef.current({ type: "pointer", action: "up", nx: pt.nx, ny: pt.ny, button: "left" });
        }
      },
    });
  }, [clearLongPressTimer]);

  const zoom = viewport.zoom;
  const panOffsetX = viewport.panX;
  const panOffsetY = viewport.panY;
  const containedBox = computeContainedBox(stageGeom.width, stageGeom.height, frameDims.width, frameDims.height);
  const cursorBoxX =
    stageGeom.width / 2 + panOffsetX + (containedBox.drawX + cursorNxNy.nx * containedBox.drawW - stageGeom.width / 2) * zoom;
  const cursorBoxY =
    stageGeom.height / 2 + panOffsetY + (containedBox.drawY + cursorNxNy.ny * containedBox.drawH - stageGeom.height / 2) * zoom;
  const isRemoteMac = caps?.sessionType === "macos" || host?.platform === "darwin";
  const primaryCopyMod = isRemoteMac ? ["meta"] : ["ctrl"];
  const transport = getDirectTransportInfo(deviceId);
  const effectiveRtt = transport.rttMs ?? (typeof relayRttMs === "number" ? relayRttMs : null);
  const transportPillText = formatMobileTransportPill(transport, effectiveRtt);

  const activeCu = active?.computerUse ?? null;
  const activeCuTone = activeCu ? cuOwnershipTone(activeCu.ownership, p) : null;
  const activeAiCursor = activeCu ? activeCu.cursor : active?.aiBrowserCursor;
  const activeAiOwnership = activeCu ? activeCu.ownership : active?.aiBrowserOwnership;
  const isRemoteStageKind = Boolean(active && (active.kind === "browser" || active.kind === "window"));
  const showFullscreen = fullscreen && isRemoteStageKind;

  // Re-seed the newly mounted PortalFrameStage immediately when toggling fullscreen/landscape
  // so a static desktop stays visible without waiting for the host to emit a fresh frame.
  useEffect(() => {
    const cached = lastFrameRef.current;
    if (isRemoteStageKind && active && cached && cached.portalId === active.id) {
      stageRef.current?.pushFrame(cached);
    }
  }, [active?.id, isRemoteStageKind, showFullscreen]);

  const enterFullscreen = (rotated = true) => {
    setQualitySheetOpen(false);
    setMoreSheetOpen(false);
    setLandscapeRotated(rotated);
    setFullscreenToolbarVisible(true);
    setFullscreen(true);
  };

  const exitFullscreen = () => {
    setFullscreen(false);
    setLandscapeRotated(false);
    setKeyboardOpen(false);
    resetViewport();
  };

  const toggleControlMode = () => {
    if (!cuInteractive) return;
    setControlMode((prev) => (prev === "trackpad" ? "touch" : "trackpad"));
  };

  const toggleQuickZoom = () => {
    const nextZoom = zoom > PORTAL_ZOOM_MIN + 0.05 ? PORTAL_ZOOM_MIN : 2;
    const clamped = gestureClassifierRef.current.setViewport({ zoom: nextZoom, panX: 0, panY: 0 });
    viewportRef.current = clamped;
    setViewport(clamped);
  };

  const handleSelectZoomMode = (mode: PortalMobileZoomMode) => {
    setZoomMode(mode);
    const nextZoom = computeMobileZoomScale(mode, frameDims, boxSize);
    const clamped = gestureClassifierRef.current.setViewport({ zoom: nextZoom, panX: 0, panY: 0 });
    viewportRef.current = clamped; setViewport(clamped);
  };
  const handleToggleHideRemoteCursor = () => {
    const next = !hideRemoteCursor; setHideRemoteCursor(next);
    if (!active) return;
    void sendInput({ type: "config", showCursor: !next });
  };
  const handleToggleSharpHold = () => {
    const next = !sharpHoldActive; setSharpHoldActive(next);
    if (!active) return;
    const cfg = next ? PORTAL_SHARP_HOLD_PRESET : presetRef.current;
    const showCursor = !hideRemoteCursorRef.current;
    streamSubRef.current?.updateParams?.({ portalId: active.id, fps: cfg.fps, maxWidth: cfg.maxWidth, quality: cfg.quality, showCursor, binaryFrames: true });
    void sendInput({ type: "config", fps: cfg.fps, maxWidth: cfg.maxWidth, quality: cfg.quality, showCursor, qualityMode: next ? "sharp_hold" : "hd60" } as unknown as PortalInputAction);
  };
  const handleSelectRoutePref = (pref: DirectRoutePreference) => {
    const next = mobileRouteMemory.setRoutePreference(pref); setRoutePref(next);
    if (deviceId) {
      enforceMobileRoutePreferenceOnActiveLink(deviceId, next);
      if (next !== "relay_only") ensureDirectLinkNow(deviceId);
    }
    setStatusNotice(`连接策略已切换为「${formatRoutePreferenceLabel(next)}」`);
  };
  useEffect(() => {
    if (!visible || !deviceId || transport.isDirect || routePref === "relay_only") return;
    const sched = new MobileFastReprobeScheduler();
    sched.schedule(() => ensureDirectLinkNow(deviceId), () => mobileRouteMemory.getRoutePreference() !== "relay_only" && !getDirectTransportInfo(deviceId).isDirect);
    return () => sched.stop();
  }, [deviceId, routePref, transport.isDirect, visible]);
  const sendTypedText = (appendEnter = false) => {
    if (!canSendMobilePortalInput(active, { type: "text" })) return;
    const txt = textInput; if (!txt) return;
    setTextInput("");
    void sendInput({ type: "text", text: txt }).then(() => { if (appendEnter) void sendInput({ type: "key", key: "Enter", action: "press" }); });
  };

  const renderRemoteStageSurface = (isFull: boolean) => {
    const rotated = isFull && stageGeom.rotateDeg === 90;
    const showPlaceholder = !hasFrame;
    return (
      <View
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          if (width > 0 && height > 0) setBoxSize({ width, height });
        }}
        {...stageResponder.panHandlers}
        style={{
          flex: 1,
          width: "100%",
          height: "100%",
          overflow: "hidden",
          backgroundColor: p.termBg,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          pointerEvents="none"
          style={{
            width: stageGeom.width,
            height: stageGeom.height,
            position: "relative",
            overflow: "hidden",
            transform: rotated ? [{ rotate: "90deg" }] : undefined,
          }}
        >
          <PortalFrameStage key={surfaceEpoch} ref={stageRef} deviceId={deviceId} zoom={zoom} panOffsetX={panOffsetX} panOffsetY={panOffsetY} onAckFrame={handleStageAckFrame} onFrameVisualReady={handleStageVisualReady} />
          {hasFrame && active ? (
            <MobileAiCursorOverlay
              portalId={active.id}
              cursor={activeAiCursor}
              ownership={activeAiOwnership}
              boxW={stageGeom.width}
              boxH={stageGeom.height}
              imgW={frameDims.width}
              imgH={frameDims.height}
              zoom={zoom}
              panOffsetX={panOffsetX}
              panOffsetY={panOffsetY}
              onActiveChange={setAiCursorActive}
              persistWhileWorking
            />
          ) : null}
          {hasFrame && effectiveControlMode === "trackpad" && (!aiCursorActive || stageTouching) ? (
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: Math.max(0, Math.min(stageGeom.width - 18, cursorBoxX)),
                top: Math.max(0, Math.min(stageGeom.height - 18, cursorBoxY)),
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
        </View>

        {showPlaceholder ? (
          <View
            pointerEvents="box-none"
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              alignItems: "center",
              justifyContent: "center",
              paddingHorizontal: space.lg,
            }}
          >
            {active?.streamError ? (
              <View style={{ alignItems: "center", gap: space.sm }}>
                <Text style={{ color: p.error, fontSize: 13.5, fontFamily: fonts.bodyBold, textAlign: "center" }}>
                  暂时无法获取远端画面
                </Text>
                <Text style={{ color: p.termChromeMuted, fontSize: 12, textAlign: "center" }}>
                  {active.streamError}
                </Text>
                <PocketButton size="sm" variant="soft" icon="refresh" onPress={() => void fetchFrameOnce()}>
                  重试连接
                </PocketButton>
              </View>
            ) : active?.egoSpace && !active.windowId ? (
              <View style={{ alignItems: "center", gap: space.xs }}>
                <MaterialCommunityIcons name="compass-outline" size={26} color={p.accentText} />
                <Text style={{ color: p.termFg, fontSize: 13.5, fontFamily: fonts.bodyBold, textAlign: "center" }}>
                  {`EG 空间「${active.egoSpace.spaceName}」· ${egoPhaseText(active.egoSpace.phase)}`}
                </Text>
                <Text style={{ color: p.termChromeMuted, fontSize: 12, textAlign: "center" }}>
                  {[active.egoSpace.activeTabTitle, active.egoSpace.lastAction].filter(Boolean).join(" · ") ||
                    "当前仅同步 EG 空间状态"}
                </Text>
              </View>
            ) : (
              <View style={{ alignItems: "center", gap: space.sm }}>
                <PocketSpinner size={24} />
                <Text style={{ color: p.termChromeMuted, fontSize: 13 }}>正在连接远端画面…</Text>
              </View>
            )}
          </View>
        ) : null}

        {longPressDragging ? (
          <View
            pointerEvents="none"
            style={{
              position: "absolute",
              top: isFull ? Math.max(insets.top, space.sm) + 8 : 10,
              left: 12,
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 10,
              paddingVertical: 4,
              borderRadius: radius.pill,
              backgroundColor: p.primary,
            }}
          >
            <MaterialCommunityIcons name="drag" size={14} color={p.onPrimary} />
            <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.onPrimary }}>长按拖拽中</Text>
          </View>
        ) : null}

        {zoom > PORTAL_ZOOM_MIN + 0.05 && !isFull ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重置画面缩放"
            onPress={resetViewport}
            style={{
              position: "absolute",
              top: 10,
              right: 12,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 10,
              paddingVertical: 5,
              borderRadius: radius.pill,
              backgroundColor: p.glass,
              borderWidth: 1,
              borderColor: p.divider,
            }}
          >
            <MaterialCommunityIcons name="fit-to-screen-outline" size={13} color={p.ink} />
            <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: p.ink }}>{`${zoom.toFixed(1)}x`}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const renderKeyboardDock = (insideFullscreen: boolean) => (
    <MobilePortalControlsBar
      palette={p} insideFullscreen={insideFullscreen} readOnlySpace={readOnlySpace} cuInteractive={cuInteractive}
      keyboardOpen={keyboardOpen} textInput={textInput} onChangeText={setTextInput}
      onSendText={(appendEnter) => sendTypedText(appendEnter)} onSendQuickKey={(key) => sendQuickKey(key)}
      zoomMode={zoomMode} onSelectZoomMode={handleSelectZoomMode}
      hideRemoteCursor={hideRemoteCursor} onToggleHideRemoteCursor={handleToggleHideRemoteCursor}
      sharpHoldActive={sharpHoldActive} onToggleSharpHold={handleToggleSharpHold}
      routePreference={routePref} onSelectRoutePreference={handleSelectRoutePref}
      freezeBanner={freezeBanner}
      onManualRebuild={() => { setSurfaceEpoch((e) => e + 1); stageRef.current?.reset(); void sendInput({ type: "config", keyframe: true }); }}
    />
  );

  const controlActionLabel = portalControlState.controlActionLabel;
  const controlActionIcon = !cuInteractive
    ? "eye-outline"
    : effectiveControlMode === "trackpad"
      ? "gesture-tap-box"
      : effectiveControlMode === "touch"
        ? "cursor-default-click-outline"
        : "eye-outline";
  const showTrackpadFirstRunHint = shouldShowMobileTrackpadHint({
    visible,
    isRemoteStage: isRemoteStageKind && Boolean(active),
    effectiveMode: effectiveControlMode,
    hintSeen: trackpadHintSeen,
    isMissingInputComponent,
  });
  const handleCopyInputInstallCommand = useCallback(async (cmd: string) => {
    try {
      await Clipboard.setStringAsync(cmd);
      setStatusNotice(`已复制安装命令：${cmd}`);
    } catch {
      setStatusNotice(`请在宿主机执行：${cmd}`);
    }
  }, []);
  const handleDismissTrackpadHint = useCallback(() => {
    useSettings.getState().set({ portalTrackpadHintSeen: true });
  }, []);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="fullScreen"
      onRequestClose={() => {
        if (qualitySheetOpen) setQualitySheetOpen(false);
        else if (moreSheetOpen) setMoreSheetOpen(false);
        else if (showFullscreen) exitFullscreen();
        else onDismiss();
      }}
    >
      {showFullscreen ? (
        <View style={{ flex: 1, backgroundColor: p.termBg }}>
          {renderRemoteStageSurface(true)}

          <View
            style={{
              position: "absolute",
              top: Math.max(insets.top, space.sm) + 6,
              right: Math.max(insets.right, space.md),
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={fullscreenToolbarVisible ? "隐藏快捷工具栏" : "显示快捷工具栏"}
              onPress={() => setFullscreenToolbarVisible((v) => !v)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 10,
                paddingVertical: 6,
                borderRadius: radius.pill,
                backgroundColor: pressed ? p.surface3 : p.glass,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons
                name={fullscreenToolbarVisible ? "chevron-down" : "keyboard-outline"}
                size={15}
                color={p.ink}
              />
              <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: p.ink }}>{`${zoom.toFixed(1)}x`}</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="退出全屏"
              onPress={exitFullscreen}
              style={({ pressed }) => ({
                width: 34,
                height: 34,
                borderRadius: 17,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : p.glass,
                borderWidth: 1,
                borderColor: p.divider,
              })}
            >
              <MaterialCommunityIcons name="fullscreen-exit" size={18} color={p.ink} />
            </Pressable>
          </View>

          {fullscreenToolbarVisible ? (
            <View
              style={{
                position: "absolute",
                left: Math.max(insets.left, space.md),
                right: Math.max(insets.right, space.md),
                bottom: Math.max(insets.bottom, space.sm) + 8,
                gap: space.xs,
              }}
            >
              {renderKeyboardDock(true)}

              <View
                style={{
                  borderRadius: radius.pill,
                  backgroundColor: p.glass,
                  borderWidth: 1,
                  borderColor: p.divider,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                }}
              >
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 6, alignItems: "center" }}
                >
                  {!readOnlySpace ? (
                    <>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="发送 Esc"
                        onPress={() => sendQuickKey("Escape")}
                        style={({ pressed }) => ({
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: radius.pill,
                          backgroundColor: pressed ? p.surface3 : p.surface,
                          borderWidth: 1,
                          borderColor: p.divider,
                        })}
                      >
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>Esc</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="发送 Tab"
                        onPress={() => sendQuickKey("Tab")}
                        style={({ pressed }) => ({
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: radius.pill,
                          backgroundColor: pressed ? p.surface3 : p.surface,
                          borderWidth: 1,
                          borderColor: p.divider,
                        })}
                      >
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>Tab</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="发送 Ctrl+C"
                        onPress={() => sendQuickKey("c", ["ctrl"])}
                        style={({ pressed }) => ({
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: radius.pill,
                          backgroundColor: pressed ? p.surface3 : p.surface,
                          borderWidth: 1,
                          borderColor: p.divider,
                        })}
                      >
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>Ctrl+C</Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={isRemoteMac ? "发送 Cmd+Tab" : "发送 Alt+Tab"}
                        onPress={() => sendQuickKey("Tab", isRemoteMac ? ["meta"] : ["alt"])}
                        style={({ pressed }) => ({
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: radius.pill,
                          backgroundColor: pressed ? p.surface3 : p.surface,
                          borderWidth: 1,
                          borderColor: p.divider,
                        })}
                      >
                        <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.ink }}>
                          {isRemoteMac ? "Cmd+Tab" : "Alt+Tab"}
                        </Text>
                      </Pressable>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="切换键盘输入"
                        onPress={() => setKeyboardOpen((v) => !v)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: radius.pill,
                          backgroundColor: keyboardOpen ? p.primary : pressed ? p.surface3 : p.surface,
                          borderWidth: 1,
                          borderColor: keyboardOpen ? p.primary : p.divider,
                        })}
                      >
                        <MaterialCommunityIcons
                          name="keyboard-outline"
                          size={14}
                          color={keyboardOpen ? p.onPrimary : p.ink}
                        />
                        <Text
                          style={{
                            fontSize: 11.5,
                            fontFamily: fonts.bodyBold,
                            color: keyboardOpen ? p.onPrimary : p.ink,
                          }}
                        >
                          键盘
                        </Text>
                      </Pressable>
                    </>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={landscapeRotated ? "切回竖屏" : "横屏适配"}
                    onPress={() => {
                      setLandscapeRotated((v) => !v);
                      resetViewport();
                    }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: radius.pill,
                      backgroundColor: landscapeRotated ? p.accentContainer : pressed ? p.surface3 : p.surface,
                      borderWidth: 1,
                      borderColor: landscapeRotated ? p.primary : p.divider,
                    })}
                  >
                    <MaterialCommunityIcons
                      name="phone-rotate-landscape"
                      size={14}
                      color={landscapeRotated ? p.accentText : p.ink}
                    />
                    <Text
                      style={{
                        fontSize: 11.5,
                        fontFamily: fonts.bodyBold,
                        color: landscapeRotated ? p.accentText : p.ink,
                      }}
                    >
                      {landscapeRotated ? "竖屏" : "横屏"}
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="适配并重置缩放"
                    onPress={resetViewport}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: radius.pill,
                      backgroundColor: pressed ? p.surface3 : p.surface,
                      borderWidth: 1,
                      borderColor: p.divider,
                    })}
                  >
                    <MaterialCommunityIcons name="fit-to-screen-outline" size={14} color={p.ink} />
                    <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.ink }}>适配</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="退出全屏"
                    onPress={exitFullscreen}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: radius.pill,
                      backgroundColor: pressed ? p.surface3 : p.accentContainer,
                      borderWidth: 1,
                      borderColor: p.accentBorder,
                    })}
                  >
                    <MaterialCommunityIcons name="fullscreen-exit" size={14} color={p.accentText} />
                    <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.accentText }}>退出全屏</Text>
                  </Pressable>
                </ScrollView>
              </View>
            </View>
          ) : null}
        </View>
      ) : (
        <PageBackground>
          {/* Clean Apple-grade Top Bar: Crisp Title + Truthful Transport Pill + Close */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingTop: Math.max(insets.top, space.sm) + 4,
              paddingHorizontal: space.lg,
              paddingBottom: space.sm,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
              gap: space.sm,
            }}
          >
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 16.5, color: p.ink }}>
                {active ? active.title : hostName ? `${hostName} · 远程桌面` : "远程桌面"}
              </Text>
              {portalControlState.statusBadgeLabel ? (
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.error, marginTop: 1 }}>
                  {portalControlState.statusBadgeLabel}
                </Text>
              ) : null}
            </View>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`当前链路 ${transportPillText}`}
              disabled={transport.isDirect || !deviceId}
              onPress={() => {
                if (!transport.isDirect && deviceId) {
                  ensureDirectLinkNow(deviceId);
                  setStatusNotice("正在尝试建立直连…");
                }
              }}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingHorizontal: 10,
                paddingVertical: 5,
                borderRadius: radius.pill,
                backgroundColor: pressed
                  ? p.surface3
                  : transport.isDirect
                    ? p.accentContainer
                    : p.surface2,
                borderWidth: 1,
                borderColor: transport.isDirect ? p.accentBorder : p.divider,
              })}
            >
              <MaterialCommunityIcons
                name={transport.isDirect ? "lan-connect" : "cloud-outline"}
                size={13}
                color={transport.isDirect ? p.accentText : p.muted}
              />
              <Text
                numberOfLines={1}
                style={{
                  fontSize: 12,
                  fontFamily: fonts.mono,
                  color: transport.isDirect ? p.accentText : p.ink,
                }}
              >
                {transportPillText}
              </Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="关闭"
              onPress={onDismiss}
              style={({ pressed }) => ({
                width: 36,
                height: 36,
                borderRadius: 18,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : p.surface2,
              })}
            >
              <MaterialCommunityIcons name="close" size={19} color={p.ink} />
            </Pressable>
          </View>

          {/* Optional Multi-Session Switcher (only shown when > 1 session exists) */}
          {items.length > 1 ? (
            <View
              style={{
                borderBottomWidth: 1,
                borderBottomColor: p.divider,
                paddingVertical: space.xs,
              }}
            >
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={{ paddingHorizontal: space.lg, gap: space.xs }}
              >
                {items.map((it) => {
                  const sel = it.id === active?.id;
                  return (
                    <Pressable
                      key={it.id}
                      onPress={() => setSelectedId(it.id)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 11,
                        paddingVertical: 5,
                        borderRadius: radius.pill,
                        backgroundColor: sel ? p.primary : p.surface,
                        borderWidth: 1,
                        borderColor: sel ? p.primary : p.divider,
                      }}
                    >
                      <MaterialCommunityIcons
                        name={portalItemIcon(it)}
                        size={13}
                        color={sel ? p.onPrimary : p.accentText}
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          maxWidth: 140,
                          fontSize: 12,
                          fontFamily: fonts.bodyBold,
                          color: sel ? p.onPrimary : p.ink,
                        }}
                      >
                        {it.title}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}

          {/* Optional Compact Status / Permission / Missing Input Component / First-Run Mode Strip */}
          {inputBanner.kind === "macos_accessibility" ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: space.lg,
                paddingVertical: space.xs,
                backgroundColor: p.accentContainer,
                borderBottomWidth: 1,
                borderBottomColor: p.accentBorder,
                gap: space.sm,
              }}
            >
              <Text numberOfLines={2} style={{ flex: 1, color: p.ink, fontSize: 12 }}>
                {inputBanner.message}
              </Text>
              <PocketButton
                size="sm"
                onPress={() => void sendInput({ type: "promptPermission", kind: "accessibility" })}
              >
                授权
              </PocketButton>
            </View>
          ) : inputBanner.kind === "missing_input_component" ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: space.lg,
                paddingVertical: space.xs,
                backgroundColor: p.surface2,
                borderBottomWidth: 1,
                borderBottomColor: p.divider,
                gap: space.sm,
              }}
            >
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>
                  {inputBanner.badgeLabel}
                </Text>
                <Text numberOfLines={3} style={{ color: p.ink, fontSize: 12 }}>
                  {inputBanner.message}
                </Text>
              </View>
              {inputBanner.installCommand ? (
                <PocketButton
                  size="sm"
                  variant="soft"
                  onPress={() => void handleCopyInputInstallCommand(inputBanner.installCommand!)}
                >
                  复制安装命令
                </PocketButton>
              ) : null}
            </View>
          ) : null}

          {showTrackpadFirstRunHint ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: space.lg,
                paddingVertical: 6,
                backgroundColor: p.surface2,
                borderBottomWidth: 1,
                borderBottomColor: p.divider,
                gap: space.xs,
              }}
            >
              <Text numberOfLines={2} style={{ flex: 1, color: p.muted, fontSize: 11.5 }}>
                {MOBILE_TRACKPAD_HINT_COPY}
              </Text>
              <PocketButton
                size="sm"
                variant="ghost"
                onPress={() => setControlMode("touch")}
              >
                切换直触
              </PocketButton>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="关闭触控板模式提示"
                onPress={handleDismissTrackpadHint}
              >
                <MaterialCommunityIcons name="close" size={15} color={p.muted} />
              </Pressable>
            </View>
          ) : null}

          {err ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: space.lg,
                paddingVertical: space.xs,
                backgroundColor: p.errorContainer,
                gap: space.sm,
              }}
            >
              <Text numberOfLines={2} style={{ flex: 1, color: p.error, fontSize: 12.5 }}>
                {err}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="关闭错误提示" onPress={() => setErr(null)}>
                <MaterialCommunityIcons name="close" size={16} color={p.error} />
              </Pressable>
            </View>
          ) : null}

          {statusNotice ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: space.lg,
                paddingVertical: 6,
                backgroundColor: p.surface2,
                borderBottomWidth: 1,
                borderBottomColor: p.divider,
                gap: space.sm,
              }}
            >
              <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: p.accentText }}>
                {statusNotice}
              </Text>
              <Pressable accessibilityRole="button" accessibilityLabel="关闭提示" onPress={() => setStatusNotice(null)}>
                <MaterialCommunityIcons name="close" size={15} color={p.muted} />
              </Pressable>
            </View>
          ) : null}

          {/* Main Area: Edge-to-Edge Remote Stage OR File Preview / Empty Launcher */}
          {isRemoteStageKind && active ? (
            <View style={{ flex: 1 }}>
              {/* Compact OpenCU Ownership Strip (only shown during AI Computer Use sessions) */}
              {activeCu && activeCuTone ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: space.xs,
                    paddingHorizontal: space.lg,
                    paddingVertical: space.xs,
                    backgroundColor: p.surface,
                    borderBottomWidth: 1,
                    borderBottomColor: p.divider,
                  }}
                >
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
                      {`${cuPlatformModeLabel(activeCu)} · ${cuOwnershipLabel(activeCu.ownership)}`}
                    </Text>
                  </View>
                  {activeCu.consentPending ? (
                    <Text numberOfLines={1} style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.warn }}>
                      {`待授权 · ${activeCu.consentPending.app}`}
                    </Text>
                  ) : activeCu.ownership === "agentHandoff" && activeCu.handoffReason ? (
                    <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: p.warn }}>
                      {activeCu.handoffReason}
                    </Text>
                  ) : null}
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, marginLeft: "auto" }}>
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
                  </View>
                </View>
              ) : null}

              {/* Compact Browser Address Bar (only shown for remote browser portals) */}
              {active.kind === "browser" ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: space.xs,
                    paddingHorizontal: space.md,
                    paddingVertical: space.xs,
                    backgroundColor: p.surface,
                    borderBottomWidth: 1,
                    borderBottomColor: p.divider,
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="后退"
                    onPress={() => void sendInput({ type: "navigate", action: "back" })}
                    style={({ pressed }) => ({
                      width: 34,
                      height: 34,
                      borderRadius: radius.sm,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.surface3 : p.surface2,
                    })}
                  >
                    <MaterialCommunityIcons name="arrow-left" size={17} color={p.ink} />
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="刷新"
                    onPress={() => void sendInput({ type: "navigate", action: "reload" })}
                    style={({ pressed }) => ({
                      width: 34,
                      height: 34,
                      borderRadius: radius.sm,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.surface3 : p.surface2,
                    })}
                  >
                    <MaterialCommunityIcons name="refresh" size={17} color={p.ink} />
                  </Pressable>
                  <TextInput
                    value={urlInput}
                    onChangeText={setUrlInput}
                    returnKeyType="go"
                    onSubmitEditing={() => void sendInput({ type: "navigate", action: "goto", url: urlInput.trim() })}
                    placeholder="https://..."
                    placeholderTextColor={p.faint}
                    style={{
                      flex: 1,
                      height: 34,
                      paddingHorizontal: 10,
                      borderRadius: radius.sm,
                      backgroundColor: p.surface2,
                      borderWidth: 1,
                      borderColor: p.divider,
                      color: p.ink,
                      fontSize: 12.5,
                    }}
                  />
                  <PocketButton
                    size="sm"
                    onPress={() => void sendInput({ type: "navigate", action: "goto", url: urlInput.trim() })}
                  >
                    前往
                  </PocketButton>
                </View>
              ) : null}

              {/* Edge-to-Edge Double-Buffered Stage */}
              <View style={{ flex: 1 }}>{renderRemoteStageSurface(false)}</View>

              {/* Inline Keyboard Input Dock (only visible when user taps 键盘) */}
              {renderKeyboardDock(false)}

              {/* Single Clean 5-Button Chinese-Labeled Bottom Action Bar */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: space.sm,
                  paddingTop: space.xs,
                  paddingBottom: Math.max(insets.bottom, space.sm),
                  backgroundColor: p.surface,
                  borderTopWidth: 1,
                  borderTopColor: p.divider,
                  gap: space.xs,
                }}
              >
                {[
                  {
                    key: "control",
                    label: controlActionLabel,
                    icon: controlActionIcon as "gesture-tap-box" | "cursor-default-click-outline" | "eye-outline",
                    active: cuInteractive && controlMode === "touch",
                    disabled: !cuInteractive,
                    a11y: controlMode === "trackpad" ? "切换为直点模式" : "切换为触控板模式",
                    onPress: toggleControlMode,
                  },
                  {
                    key: "keyboard",
                    label: "键盘",
                    icon: "keyboard-outline" as const,
                    active: keyboardOpen,
                    disabled: readOnlySpace || !cuInteractive,
                    a11y: "切换文字输入键盘",
                    onPress: () => setKeyboardOpen((v) => !v),
                  },
                  {
                    key: "landscape",
                    label: "横屏",
                    icon: "phone-rotate-landscape" as const,
                    active: false,
                    disabled: false,
                    a11y: "横屏全屏查看",
                    onPress: () => enterFullscreen(true),
                  },
                  {
                    key: "quality",
                    label: "画质",
                    icon: "tune-variant" as const,
                    active: qualitySheetOpen,
                    disabled: false,
                    a11y: "调整清晰度与帧率",
                    onPress: () => setQualitySheetOpen(true),
                  },
                  {
                    key: "more",
                    label: "更多",
                    icon: "dots-horizontal-circle-outline" as const,
                    active: moreSheetOpen || latchedMods.length > 0 || dragLocked,
                    disabled: false,
                    a11y: "更多操作与快捷键",
                    onPress: () => setMoreSheetOpen(true),
                  },
                ].map((btn) => (
                  <Pressable
                    key={btn.key}
                    accessibilityRole="button"
                    accessibilityLabel={btn.a11y}
                    accessibilityState={{ selected: btn.active, disabled: btn.disabled }}
                    disabled={btn.disabled}
                    onPress={btn.onPress}
                    style={({ pressed }) => ({
                      flex: 1,
                      minHeight: 50,
                      alignItems: "center",
                      justifyContent: "center",
                      gap: 3,
                      borderRadius: radius.md,
                      backgroundColor: btn.active
                        ? p.accentContainer
                        : pressed
                          ? p.surface3
                          : "transparent",
                      opacity: btn.disabled ? 0.42 : 1,
                    })}
                  >
                    <MaterialCommunityIcons
                      name={btn.icon}
                      size={20}
                      color={btn.active ? p.accentText : p.ink}
                    />
                    <Text
                      numberOfLines={1}
                      style={{
                        fontSize: 11.5,
                        fontFamily: fonts.bodyBold,
                        color: btn.active ? p.accentText : p.muted,
                      }}
                    >
                      {btn.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            </View>
          ) : (
            <ScrollView
              scrollEnabled={!stageTouching}
              contentContainerStyle={{
                padding: space.lg,
                paddingBottom: insets.bottom + space.xxl,
                gap: space.md,
              }}
            >
              {active ? (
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
                              if (!deviceId || !agentKey) return;
                              void call(deviceId, "portal.dirList", { portalId: active.id, agent: agentKey, path: parentDir })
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
                                if (!deviceId || !agentKey) return;
                                void call(deviceId, "portal.dirList", { portalId: active.id, agent: agentKey, path: ent.path })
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
                            <Text
                              numberOfLines={1}
                              style={{
                                flex: 1,
                                fontSize: 13.5,
                                fontFamily: hl ? fonts.bodyBold : undefined,
                                color: p.ink,
                              }}
                            >
                              {ent.name}
                            </Text>
                          </Pressable>
                        );
                      })}
                    </Card>
                  ) : null}

                  <Card style={{ padding: space.md, gap: space.sm }}>
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: space.sm }}>
                      <Text numberOfLines={1} style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink, flex: 1 }}>
                        {previewTitle || active.title}
                      </Text>
                      {directFileUrl ? (
                        <PocketButton size="sm" variant="soft" icon="open-in-new" onPress={() => void Linking.openURL(directFileUrl)}>
                          直连原文件
                        </PocketButton>
                      ) : null}
                    </View>
                    {previewImg ? <Image source={{ uri: previewImg }} resizeMode="contain" style={{ width: "100%", height: 220 }} /> : null}
                    {previewText ? (
                      <Text selectable style={{ fontSize: 12.5, lineHeight: 19, color: p.ink }}>
                        {previewText}
                      </Text>
                    ) : !previewImg ? (
                      <Text style={{ color: p.muted, fontSize: 13 }}>点选文件即可查看内容或通过直连打开。</Text>
                    ) : null}
                  </Card>
                </View>
              ) : null}

              <Card style={{ padding: space.md, gap: space.sm }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 15, color: p.ink }}>打开远端画面</Text>
                <PocketButton size="md" icon="monitor" loading={busy} onPress={() => void openNew("window")}>
                  连接电脑主屏幕
                </PocketButton>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <TextInput
                    value={newUrlInput}
                    onChangeText={setNewUrlInput}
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
                    variant="soft"
                    loading={busy}
                    onPress={() => {
                      const u = newUrlInput.trim();
                      if (!u) return;
                      void openNew("browser", u);
                    }}
                  >
                    打开网页
                  </PocketButton>
                </View>
              </Card>
            </ScrollView>
          )}

          {/* Swipe-Down Sheet: 画质 (Quality Preset + Live Stream Diagnostics + Zoom) */}
          <PortalDrawerSheet
            visible={qualitySheetOpen}
            title="画质与显示"
            sub={`${transport.label}${effectiveRtt !== null ? ` · ${effectiveRtt}ms` : ""}${metrics.fps > 0 ? ` · ${metrics.fps}fps · ${metrics.kbps}KB/s` : hasFrame ? ` · 静止省流 (${heartbeat?.fps ?? activePreset.fps}fps 就绪)` : ""}`}
            onDismiss={() => setQualitySheetOpen(false)}
          >
            <View style={{ gap: space.sm }}>
              {MOBILE_PRESETS.map((pr) => {
                const selected = presetId === pr.id;
                return (
                  <Pressable
                    key={pr.id}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: selected }}
                    onPress={() => {
                      handleSelectPreset(pr.id);
                      setQualitySheetOpen(false);
                    }}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: space.md,
                      paddingVertical: space.md,
                      borderRadius: radius.md,
                      backgroundColor: selected
                        ? p.accentContainer
                        : pressed
                          ? p.surface3
                          : p.surface,
                      borderWidth: 1,
                      borderColor: selected ? p.primary : p.divider,
                      gap: space.sm,
                    })}
                  >
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14.5, color: selected ? p.accentText : p.ink }}>
                        {pr.label}
                      </Text>
                      <Text style={{ fontSize: 12, color: p.muted }}>{pr.desc}</Text>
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

            <View style={{ flexDirection: "row", gap: space.sm }}>
              <PocketButton
                grow
                size="sm"
                variant="ghost"
                icon="magnify-plus-outline"
                onPress={() => {
                  toggleQuickZoom();
                  setQualitySheetOpen(false);
                }}
              >
                {zoom > PORTAL_ZOOM_MIN + 0.05 ? "恢复 1.0x" : "放大 2.0x"}
              </PocketButton>
              <PocketButton
                grow
                size="sm"
                variant="ghost"
                icon="fullscreen"
                onPress={() => enterFullscreen(false)}
              >
                竖屏全屏
              </PocketButton>
            </View>
          </PortalDrawerSheet>

          {/* Swipe-Down Sheet: 更多 (Clean Chinese-Labeled Secondary Tools) */}
          <PortalDrawerSheet
            visible={moreSheetOpen}
            title="更多工具"
            sub="鼠标辅助、常用快捷键、剪贴板与屏幕切换"
            onDismiss={() => setMoreSheetOpen(false)}
          >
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
                        setControlMode(opt.id);
                        setMoreSheetOpen(false);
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
                  <PocketButton
                    size="sm"
                    variant="soft"
                    icon="cursor-default-click-outline"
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
                      setMoreSheetOpen(false);
                    }}
                  >
                    右键点击
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant={dragLocked ? "primary" : "ghost"}
                    icon="drag"
                    onPress={() => {
                      handleToggleDragLock();
                      setMoreSheetOpen(false);
                    }}
                  >
                    {dragLocked ? "松开拖拽" : "拖拽锁定"}
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    icon="arrow-up"
                    onPress={() => void sendInput({ type: "wheel", nx: cursorNxNy.nx, ny: cursorNxNy.ny, deltaX: 0, deltaY: -180 })}
                  >
                    向上滚动
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    icon="arrow-down"
                    onPress={() => void sendInput({ type: "wheel", nx: cursorNxNy.nx, ny: cursorNxNy.ny, deltaX: 0, deltaY: 180 })}
                  >
                    向下滚动
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    icon="refresh"
                    onPress={() => {
                      void fetchFrameOnce();
                      setMoreSheetOpen(false);
                    }}
                  >
                    刷新画面
                  </PocketButton>
                </View>
              </View>
            ) : null}

            {!readOnlySpace && cuInteractive ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>常用快捷键</Text>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                  <PocketButton size="sm" variant="ghost" onPress={() => { sendQuickKey("Escape"); setMoreSheetOpen(false); }}>
                    Esc
                  </PocketButton>
                  <PocketButton size="sm" variant="ghost" onPress={() => { sendQuickKey("Tab"); setMoreSheetOpen(false); }}>
                    Tab
                  </PocketButton>
                  <PocketButton size="sm" variant="ghost" onPress={() => { sendQuickKey("c", ["ctrl"]); setMoreSheetOpen(false); }}>
                    Ctrl+C
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    onPress={() => {
                      sendQuickKey("Tab", isRemoteMac ? ["meta"] : ["alt"]);
                      setMoreSheetOpen(false);
                    }}
                  >
                    {isRemoteMac ? "Cmd+Tab 切应用" : "Alt+Tab 切应用"}
                  </PocketButton>
                  <PocketButton size="sm" variant="ghost" onPress={() => { sendQuickKey("a", primaryCopyMod); setMoreSheetOpen(false); }}>
                    全选
                  </PocketButton>
                  <PocketButton size="sm" variant="ghost" onPress={() => { sendQuickKey("c", primaryCopyMod); setMoreSheetOpen(false); }}>
                    复制
                  </PocketButton>
                  <PocketButton size="sm" variant="ghost" onPress={() => { sendQuickKey("v", primaryCopyMod); setMoreSheetOpen(false); }}>
                    粘贴
                  </PocketButton>
                  <PocketButton size="sm" variant="ghost" onPress={() => { sendQuickKey("z", primaryCopyMod); setMoreSheetOpen(false); }}>
                    撤销
                  </PocketButton>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs, paddingTop: 4 }}>
                  <Text style={{ fontSize: 11.5, color: p.faint }}>组合修饰键：</Text>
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
                        <Text style={{ fontSize: 11.5, fontFamily: fonts.mono, color: sel ? p.onPrimary : p.ink }}>
                          {m.label}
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
                  <PocketButton grow size="sm" variant="soft" icon="clipboard-arrow-up-outline" onPress={() => void handlePushClipboard()}>
                    发送到电脑
                  </PocketButton>
                  <PocketButton grow size="sm" variant="ghost" icon="clipboard-arrow-down-outline" onPress={() => void handlePullClipboard()}>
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
                    const selected = (active?.windowId || DIRECT_REMOTE_DESKTOP_WINDOW_ID) === w.id;
                    return (
                      <Pressable
                        key={w.id}
                        onPress={() => void openNew("window", w.id, `${w.appName} · ${w.title}`)}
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
                  onChangeText={setNewUrlInput}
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
                    if (!u) return;
                    void openNew("browser", u);
                  }}
                >
                  打开
                </PocketButton>
              </View>
            </View>

            <View style={{ gap: space.xs }}>
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.muted }}>连接与会话</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                {!transport.isDirect && deviceId ? (
                  <PocketButton
                    size="sm"
                    variant="soft"
                    icon="lan-connect"
                    onPress={() => {
                      ensureDirectLinkNow(deviceId);
                      setStatusNotice("正在尝试建立直连…");
                      setMoreSheetOpen(false);
                    }}
                  >
                    重连直连
                  </PocketButton>
                ) : null}
                {active ? (
                  <PocketButton size="sm" variant="danger" icon="close-circle-outline" onPress={() => void closeCurrent()}>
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
                        : OPENCU_DEFAULT_REPO_URL;
                    void Linking.openURL(targetUrl).catch(() => {});
                  }}
                  style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingTop: 4 }}
                >
                  <MaterialCommunityIcons name="open-in-new" size={12} color={p.faint} />
                  <Text style={{ fontSize: 11.5, color: p.faint }}>Powered by Daily-AC/opencu · MIT</Text>
                </Pressable>
              ) : null}
            </View>
          </PortalDrawerSheet>
        </PageBackground>
      )}
    </Modal>
  );
}
