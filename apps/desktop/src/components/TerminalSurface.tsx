import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { Terminal as XTerm, type IMarker } from "@xterm/xterm";
import { isInteractiveResizeActive, isSplitMotionActive, onInteractiveResizeSettled, onSplitMotionSettled, proposeGridFast } from "../shell/splitMotion";
import { createTerminalGridLease, ownsTerminalGrid, splitBoxInMotion, terminalGridInMotion } from "../lib/terminalGridLease";
import { FitAddon } from "@xterm/addon-fit";
import { ImageAddon } from "@xterm/addon-image";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { LARGE_PUT_LIMITS, PUT_LIMITS, applyRows, configKeySpec, createRotatingUtf8StreamDecoder, utf8Decode, type Agent, type TerminalDisplay } from "@herdr-pocket/protocol";
import { copyToClipboard, detectPlatform, isTauri, openExternalUrl } from "../lib/bridge";
import { hasFileJumpModifier, openAgentFileTarget } from "../lib/openFileTarget";
import { setConfig, useClientConfig } from "../lib/config";
import { computeExactTerminalGrid, getCachedActiveTerminalPaneBox, recordActiveTerminalPaneBox, recordMeasuredTerminalCellCss } from "../lib/terminalGrid";
import { COMPOSITION_FINALIZE_DELAY_MS, attachTerminalImeBridge, chunkTerminalInputPayload, isImeKeyEvent, patchXtermCompositionHelper, shouldResetTerminalImeOnKeyDown, type XtermCompositionHelperLike } from "../lib/terminalIme";
import { computeVerticalCenterMarginPx, createTerminalWheelController, focusTerminalWithoutScroll, hasXtermRendererDims, isTerminalBareModifierKey, isTerminalMouseReport, isTerminalNonInputReport, isTerminalRendererReady, measureTerminalCellCss, needsTerminalBottomSnap, paintTerminalViewportImmediate, reconcileTerminalBottomSticky, resolveLiveResizeContentWidth, safeFitTerminal, safeProposeDimensions, safeResizeTerminal, snapTerminalViewportImmediate, wakeTerminalRendererImmediate } from "../lib/terminalScroll";
import { shouldReportTerminalLayoutJump, trackTerminalImeEvent, trackTerminalLayoutJump, trackTerminalReveal } from "../lib/uiTelemetry";
import { canPromoteTerminal, createTerminalBacking, createTerminalReplay, hasTerminalPixels, paintTerminalHandoff } from "../lib/terminalFrameHandoff"; import { dispatchVoiceTranscriptToTerminal } from "../lib/terminalVoiceGuard"; import { isSubpixelBoxJitter, resolveStableTerminalGrid, shouldDeferReplayReset, shouldRecoverWebglToDom, shouldSendPtyResize } from "../lib/terminalStability";
import { formatFallbackScreenWrite, isRawTerminalSeqOutOfOrder } from "../lib/terminalSeq"; import { clampFloatingRect } from "../lib/viewportClamp";
import {
  classifyTerminalLink,
  findLinkAtCell,
  findTerminalLinksForBufferLine,
  findWordSelectionAtCell,
  readLogicalLineText,
  resolveBareTerminalFileLink,
  terminalLinkOrigin,
  type TerminalLinkKind,
  type TerminalOscLink,
} from "../lib/terminalLinks";
import { searchTerminalBuffer, type TerminalSearchMatch } from "../lib/terminalSearch";
import {
  DEFAULT_PANE_FIND_OPTIONS,
  DEFAULT_SELECTION_SEED_MAX_CHARS,
  PANE_FIND_EVENT,
  TERM_SEARCH_EVENT,
  buildSafeSearchMatcher,
  isPaneElementActive,
  pushFocusRestore,
  registerActivePaneFind,
  type PaneFindEventDetail,
  type PaneFindOptions,
} from "../lib/paneFind";
import { useImeKeyGuard } from "../lib/composerKeys";
import { extractPromptCommandFromXterm, feedLocalCommandLineBuffer } from "../lib/terminalCommandExtract";
import { canAutoFocusDomTarget } from "../lib/focusGuard";
import { overlayStore } from "../lib/overlayStore";
import { markLocalTerminalAttached, markLocalTerminalClosed, markLocalTerminalDetached } from "../lib/optimisticAgents";
import { isPendingAgentKeyFormat } from "../lib/spawnLifecycle";

/** Debounce interval for recomputing terminal search matches while live PTY output streams. */
const TERM_SEARCH_LIVE_RECOMPUTE_DEBOUNCE_MS = 150;
/** Pending offscreen byte threshold above which soft memory-pressure flushes inactive PTY buffers. */
const MEMORY_PRESSURE_SOFT_PENDING_TRIM_BYTES = 64 * 1024;
let termSearchInstanceSeq = 0;

/**
 * Ref-counted `.has-term-search` ownership per ancestor element (`.term-pane-layer` and `.v3-main`)
 * so multiple split terminal panes opening/closing search bars never clobber each other, replacing
 * expensive `:has(.tp-term-search)` ancestor selectors.
 */
const termSearchClassOwners = new WeakMap<Element, Set<symbol>>();

function acquireTermSearchClass(el: Element | null, token: symbol): void {
  if (!el) return;
  let owners = termSearchClassOwners.get(el);
  if (!owners) {
    owners = new Set<symbol>();
    termSearchClassOwners.set(el, owners);
  }
  owners.add(token);
  el.classList.add("has-term-search");
}

function releaseTermSearchClass(el: Element | null, token: symbol): void {
  if (!el) return;
  const owners = termSearchClassOwners.get(el);
  if (!owners) {
    el.classList.remove("has-term-search");
    return;
  }
  owners.delete(token);
  if (owners.size === 0) {
    termSearchClassOwners.delete(el);
    el.classList.remove("has-term-search");
  }
}

const TERM_SEARCH_TOGGLE_BASE: CSSProperties = {
  display: "inline-flex", alignItems: "center", justifyContent: "center", height: 22, minWidth: 22, padding: "0 4px",
  borderRadius: 5, border: "1px solid transparent", background: "transparent", color: "var(--muted)",
  fontFamily: "var(--font-mono)", fontSize: "calc(11px * var(--ts, 1))", fontWeight: 600, lineHeight: 1,
  cursor: "pointer", whiteSpace: "nowrap", flex: "none",
};

const TERM_SEARCH_TOGGLE_ACTIVE: CSSProperties = {
  ...TERM_SEARCH_TOGGLE_BASE,
  background: "var(--accent-soft)",
  border: "1px solid var(--line-pink, var(--accent, var(--accent-text)))",
  color: "var(--accent, var(--accent-text))",
};
export { extractPromptCommandFromXterm };
import { CROSS_HOST_WORKSPACE_DROP_ERROR, resolveSameHostWorkspaceDropPath } from "../lib/agentDeliveryGuard";
import { endWorkspaceDrag, hasPaneDrag, hasPanelDrag, hasTabDrag, hasWorkspaceDrag, readWorkspaceDrag } from "../lib/fileDrag";
import { collectDroppedFilesSafe, filterTrustedOsDraggedItems, readOsDraggedPaths, shouldProbeNativeClipboardForPaste, snapshotDroppedDataTransfer } from "../lib/finderDrop";
import { clipboardAttachmentsToFiles, extractClipboardDataFiles } from "../lib/chatPasteBridge";
import {
  buildTerminalFontFamily,
  ensureFontCatalog,
  ensureLocalHostDeviceId,
  ensureTerminalFontLoaded,
  fontCatalogStore,
  getLoadedFontFaceEpoch,
  localHostIdStore,
  useLocalHostDeviceId,
  useTerminalFontCatalog,
} from "../lib/fonts";
import {
  KITTY_SENTINEL_PREFIX,
  KittyApcSplitter,
  KittyKeyboardState,
  KittyUnicodePlaceholderRewriter,
  clearKittyVirtualPlacementsForScreen,
  collectVirtualSpriteBlocks,
  deleteKittyVirtualPlacements,
  encodeKittyKey,
  encodeRgbaBmpV4,
  lookupKittyVirtualPlacement,
  parseKittyGfxCommand,
  parseOsc66,
  parsePngDimensions,
  parsePocketMemPayload,
  pocketTermImageUrl,
  registerKittyVirtualPlacement,
  shellQuotePath,
  shouldCreateCursorPlacement,
  type KittyBufferCellSample,
  type KittyGfxCommand,
  type KittyVirtualPlacementDims,
} from "../lib/kittyProtocol";
import { logAction, logger } from "../lib/log";
import { native, type LocalTermCloseEvent, type LocalTermSizeEvent } from "../lib/native";
import { completeCmdTFirstPaint, markCmdTTerminalAttached, registerWebglCounter } from "../lib/perfTelemetry";
import {
  acquireWebglSlot,
  getActiveWebglPoolCount,
  isLinuxWebKitUserAgent,
  markWebglSlotInactive,
  releaseWebglSlot,
  resolveDesktopActiveWebglLimit,
} from "../lib/terminalWebglPool";
import {
  clearTerminalTextureAtlasSafe,
  isWebglAtlasBackingStoreHealthy,
  patchWebglAddonInstance,
  refreshWarmWebglAddon,
  unregisterWebglAddonInstance,
} from "../lib/terminalWebglPatch";
import {
  LOCAL_FONT_WAIT_MS,
  LOCAL_HOST_READY_FALLBACK_MS,
  MOUNT_SAFETY_REVEAL_MS,
  INACTIVE_RELAY_SUSPEND_MS,
  RELAY_HOST_READY_FALLBACK_MS,
  attachImmediateWebglContextLossListener,
  createRelayFallbackController,
  getWebglAddonContext,
  recoverActiveTerminalAfterWebglDispose,
  releaseWebglAddonContext,
  runTerminalActivationPhase0,
  runTerminalActivationPhase1,
  runTerminalStartupWithFallback,
  shouldEnableTerminalCursorBlink,
  type RelayFallbackController,
} from "../lib/terminalActivation";
import { ingestPortalStreamEvent } from "../lib/portalClient";
import { getInteractiveRpcRoute, isDirectConnected, rpcCall, subscribeStream } from "../lib/relay";
import {
  DIRECT_BINARY_UPLOAD_THRESHOLD_BYTES,
  formatUploadProgressLabel,
  uploadRemoteFile,
} from "../lib/uploadLargeFile";

/** Threshold (512 KiB) for streaming non-image attachments over Relay in Web/H5 mode. */
const RELAY_NON_RASTER_STREAM_THRESHOLD_BYTES = 512 * 1024;
/** Progress step (%) throttling terminal large-file upload toast notifications. */
const LARGE_UPLOAD_PROGRESS_TOAST_STEP_PCT = 25;
import { settingsStore } from "../lib/store";
import {
  deleteKittyPlacementsScoped,
  erasePlacementsInDisplay,
  erasePlacementsInLine,
  formatMode2031ColorSchemeDsr,
  formatOscColorQueryResponse,
  getTerminalThemeSpec,
  resolveEffectiveTerminalAppearance,
  resolveTerminalAppearance,
  terminalPaletteSig,
  type TerminalThemeSpec,
} from "../lib/terminalTheme";
import {
  applyTerminalModeResetToXterm,
  detectAgentTuiReturnToShell,
  type TerminalReturnSnapshot,
} from "../lib/terminalModeReset";
import { autoChatSwitchController } from "../lib/autoChatSwitchController";
import { themeStore } from "../lib/themes";
import { openChatOrDocUrl, openRemoteSourceFile, useSourceViewer } from "../lib/inAppLinkRouter";
import { openSettingsFrame } from "../shell/shellStore";
import { IS_MAC, matchShortcut } from "../shell/shortcuts";
import { useToast } from "./PocketUI";
import "../styles/terminal.css";

const tauriEventPromise = native.available() ? import("@tauri-apps/api/event") : null;

registerWebglCounter(() => getActiveWebglPoolCount());

export function getActiveWebglTerminalCount(): number {
  return getActiveWebglPoolCount();
}

export const LOCAL_ATTACH_HISTORY_DEFAULT_MIN = 160;
export const LOCAL_ATTACH_HISTORY_DEFAULT_MAX = 400;
export const LOCAL_ATTACH_HISTORY_LINUX_MIN = 96;
export const LOCAL_ATTACH_HISTORY_LINUX_MAX = 200;
export const TERMINAL_SCROLLBACK_DEFAULT = 1500;
export const TERMINAL_SCROLLBACK_LINUX_WEBKIT = 500;

export function resolveTerminalScrollback(opts?: { linuxWebKit?: boolean }): number {
  return (opts?.linuxWebKit ?? isLinuxWebKitUserAgent())
    ? TERMINAL_SCROLLBACK_LINUX_WEBKIT
    : TERMINAL_SCROLLBACK_DEFAULT;
}

export function resolveInitialLocalAttachHistory(rows: number, opts?: { linuxWebKit?: boolean }): number {
  const safeRows = Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 24;
  if (opts?.linuxWebKit ?? isLinuxWebKitUserAgent()) {
    return Math.min(LOCAL_ATTACH_HISTORY_LINUX_MAX, Math.max(LOCAL_ATTACH_HISTORY_LINUX_MIN, safeRows * 2));
  }
  return Math.min(LOCAL_ATTACH_HISTORY_DEFAULT_MAX, Math.max(LOCAL_ATTACH_HISTORY_DEFAULT_MIN, safeRows * 4));
}

const RELAY_INPUT_COALESCE_MAX_BYTES = 512;
const RELAY_INPUT_MAX_IN_FLIGHT = 2;
const RELAY_PENDING_COMPACT_THRESHOLD = 64;
// Frame-anchored pacing (~39ms) + idle flush (16ms) while pipelining on a single ordered TCP socket:
// coalesces rapid bursts without accumulating setTimeout drift while flushing short pauses quickly.
const RELAY_INPUT_PIPELINE_PACE_MS = 39;
const RELAY_INPUT_PIPELINE_IDLE_MS = 16;
const relayInputUtf8Encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

/** Pipelining is permitted ONLY on a single ordered TCP WebSocket route (`relay:*` or `ws:*`), never on WebRTC. */
function canPipelineOnTcpRoute(route: string): boolean {
  return route.startsWith("relay:") || route.startsWith("ws:");
}

function relayInputByteLen(s: string): number {
  if (relayInputUtf8Encoder) return relayInputUtf8Encoder.encode(s).byteLength;
  return s.length * 3;
}

interface RelayInputQueueItem {
  data: string;
  auto?: boolean;
  resolve?: () => void;
}

const localTermCloseListeners = new Set<(ev: LocalTermCloseEvent) => void>();
const localTermSizeListeners = new Map<string, Set<(ev: LocalTermSizeEvent) => void>>();
let localTermMuxPromise: Promise<void> | null = null;

function ensureLocalTermMux(): Promise<void> {
  if (!native.available()) return Promise.resolve();
  if (!localTermMuxPromise) {
    localTermMuxPromise = (async () => {
      const { listen } = await (tauriEventPromise ?? import("@tauri-apps/api/event"));
      await Promise.all([
        listen<LocalTermCloseEvent>("local-term://close", (e) => {
          for (const fn of localTermCloseListeners) fn(e.payload);
        }),
        listen<LocalTermSizeEvent>("local-term://size", (e) => {
          const set = localTermSizeListeners.get(e.payload.terminal);
          if (!set) return;
          for (const fn of set) fn(e.payload);
        }),
      ]);
    })().catch((err) => {
      localTermMuxPromise = null;
      throw err;
    });
  }
  return localTermMuxPromise;
}

function subscribeLocalTermEvents(
  terminalId: string,
  onClose: (ev: LocalTermCloseEvent) => void,
  onSize: (ev: LocalTermSizeEvent) => void,
): { offClose: () => void; offSize: () => void } {
  localTermCloseListeners.add(onClose);
  let sizeSet = localTermSizeListeners.get(terminalId);
  if (!sizeSet) {
    sizeSet = new Set();
    localTermSizeListeners.set(terminalId, sizeSet);
  }
  sizeSet.add(onSize);
  return {
    offClose: () => {
      localTermCloseListeners.delete(onClose);
    },
    offSize: () => {
      const cur = localTermSizeListeners.get(terminalId);
      if (!cur) return;
      cur.delete(onSize);
      if (cur.size === 0) localTermSizeListeners.delete(terminalId);
    },
  };
}

export { buildTerminalFontFamily };

interface KittyImageAsset {
  id: number;
  url: string;
  width: number;
  height: number;
  needsMeasure?: boolean;
}

interface KittyPlacement {
  key: string;
  alt: boolean;
  imageId: number;
  imageNumber?: number;
  placementId: number;
  bufferY: number;
  endMarker?: IMarker;
  col: number;
  cols: number;
  rows: number;
  zIndex: number;
  explicitCols?: number;
  explicitRows?: number;
  cropX?: number;
  cropY?: number;
  cropW?: number;
  cropH?: number;
  cellOffsetX?: number;
  cellOffsetY?: number;
}

const IS_WINDOWS = detectPlatform() === "windows";
const SYNC_OPEN_BYTES = [0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36, 0x68] as const;
const SYNC_CLOSE_BYTES = [0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36, 0x6c] as const;
const SYNC_PREFIX_LEN = SYNC_OPEN_BYTES.length - 1;
const SYNC_ESC_BYTE = SYNC_OPEN_BYTES[0];
const SYNC_OPEN_TAIL = SYNC_OPEN_BYTES[SYNC_PREFIX_LEN];
const SYNC_CLOSE_TAIL = SYNC_CLOSE_BYTES[SYNC_PREFIX_LEN];

export interface SyncOutputTracker {
  feed(chunk: Uint8Array): boolean;
  isOpen(): boolean;
  reset(): void;
}

/**
 * O(N) incremental DEC 2026 synchronized output tracker (`\x1b[?2026h` open vs `\x1b[?2026l` close)
 * with cross-chunk boundary carry and `indexOf(0x1b)` fast-skip.
 */
export function createSyncOutputTracker(): SyncOutputTracker {
  let matched = 0;
  let open = false;
  return {
    feed(chunk: Uint8Array): boolean {
      const len = chunk.length;
      let i = 0;
      while (i < len) {
        if (matched === 0) {
          const escIdx = chunk.indexOf(SYNC_ESC_BYTE, i);
          if (escIdx === -1) break;
          matched = 1;
          i = escIdx + 1;
          continue;
        }
        const b = chunk[i]!;
        i += 1;
        if (matched === SYNC_PREFIX_LEN) {
          if (b === SYNC_OPEN_TAIL) {
            open = true;
            matched = 0;
          } else if (b === SYNC_CLOSE_TAIL) {
            open = false;
            matched = 0;
          } else {
            matched = b === SYNC_ESC_BYTE ? 1 : 0;
          }
        } else if (b === SYNC_OPEN_BYTES[matched]) {
          matched += 1;
        } else {
          matched = b === SYNC_ESC_BYTE ? 1 : 0;
        }
      }
      return open;
    },
    isOpen(): boolean {
      return open;
    },
    reset(): void {
      matched = 0;
      open = false;
    },
  };
}

function matchSyncPrefixBackward(chunks: Uint8Array[], chunkIdx: number, tailPos: number): boolean {
  if (tailPos >= SYNC_PREFIX_LEN) {
    const chunk = chunks[chunkIdx]!;
    const base = tailPos - SYNC_PREFIX_LEN;
    return (
      chunk[base] === SYNC_OPEN_BYTES[0] &&
      chunk[base + 1] === SYNC_OPEN_BYTES[1] &&
      chunk[base + 2] === SYNC_OPEN_BYTES[2] &&
      chunk[base + 3] === SYNC_OPEN_BYTES[3] &&
      chunk[base + 4] === SYNC_OPEN_BYTES[4] &&
      chunk[base + 5] === SYNC_OPEN_BYTES[5] &&
      chunk[base + 6] === SYNC_OPEN_BYTES[6]
    );
  }
  let c = chunkIdx;
  let pos = tailPos - 1;
  for (let p = SYNC_PREFIX_LEN - 1; p >= 0; p -= 1) {
    while (pos < 0) {
      c -= 1;
      if (c < 0) return false;
      pos = chunks[c]!.length - 1;
    }
    if (chunks[c]![pos] !== SYNC_OPEN_BYTES[p]) return false;
    pos -= 1;
  }
  return true;
}

/**
 * Reverse-scan queued terminal chunks for the newest DEC 2026 synchronized output
 * marker (`\x1b[?2026h` open vs `\x1b[?2026l` close) in a single O(total bytes) pass
 * with cross-chunk boundary detection and immediate early exit on the latest marker.
 */
export function chunksHaveOpenSyncOutput(chunks: Uint8Array[]): boolean {
  for (let c = chunks.length - 1; c >= 0; c -= 1) {
    const chunk = chunks[c]!;
    for (let i = chunk.length - 1; i >= 0; i -= 1) {
      const tail = chunk[i];
      if (tail !== SYNC_OPEN_TAIL && tail !== SYNC_CLOSE_TAIL) continue;
      if (matchSyncPrefixBackward(chunks, c, i)) {
        return tail === SYNC_OPEN_TAIL;
      }
    }
  }
  return false;
}

interface Osc66Run {
  key: string;
  alt: boolean;
  bufferY: number;
  marker?: IMarker;
  col: number;
  widthCells: number;
  scale: number;
  ratio: number;
  verticalAlign: 0 | 1 | 2;
  text: string;
}

function decodeBase64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function decompressZlibIfNeeded(bytes: Uint8Array, compressed?: "z"): Promise<Uint8Array> {
  if (compressed !== "z" || typeof DecompressionStream === "undefined") return bytes;
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  for (const alg of ["deflate", "deflate-raw"] as const) {
    try {
      const ds = new DecompressionStream(alg);
      const stream = new Blob([ab]).stream().pipeThrough(ds);
      const out = new Uint8Array(await new Response(stream).arrayBuffer());
      if (out.length > 0) return out;
    } catch {
      /* try next deflate container */
    }
  }
  return bytes;
}

function buildBmpBlobUrl(width: number, height: number, bytes: Uint8Array, format: 24 | 32): string | null {
  const bmp = encodeRgbaBmpV4(width, height, bytes, format);
  if (!bmp) return null;
  return URL.createObjectURL(new Blob([bmp.buffer as ArrayBuffer], { type: "image/bmp" }));
}

function sniffImageMime(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp";
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) return "image/gif";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  return "image/png";
}

async function decodeKittyAsset(cmd: KittyGfxCommand, rawBytes: Uint8Array, id: number): Promise<KittyImageAsset | null> {
  const bytes = await decompressZlibIfNeeded(rawBytes, cmd.compression);
  if (!bytes.length) return null;

  if (cmd.format === 100) {
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const blob = new Blob([copy], { type: sniffImageMime(bytes) });
    const url = URL.createObjectURL(blob);
    const pngDims = parsePngDimensions(bytes);
    if (pngDims) {
      return { id, url, width: pngDims.width, height: pngDims.height };
    }
    const dims = await new Promise<{ w: number; h: number }>((resolve) => {
      const img = new Image();
      img.onload = () => resolve({ w: img.naturalWidth || 64, h: img.naturalHeight || 64 });
      img.onerror = () => resolve({ w: 64, h: 64 });
      img.src = url;
    });
    return { id, url, width: dims.w, height: dims.h };
  }

  const w = cmd.width ?? 0;
  const h = cmd.height ?? 0;
  const url = buildBmpBlobUrl(w, h, bytes, cmd.format === 24 ? 24 : 32);
  return url ? { id, url, width: w, height: h } : null;
}

interface LocalImageStat {
  urlPath: string;
  width: number;
  height: number;
  mime: string;
}

async function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

async function localTermFocus(id: string, focused: boolean): Promise<void> {
  if (!native.available()) return;
  await invokeTauri<void>("local_term_focus", { id, focused }).catch(() => {});
}

async function localTermAutoInput(id: string, data: string): Promise<void> {
  await invokeTauri<void>("local_term_auto_input", { id, data });
}

async function localTermStatImage(path: string, deleteAfter: boolean): Promise<LocalImageStat | null> {
  if (!native.available()) return null;
  return invokeTauri<LocalImageStat>("local_term_stat_image", { path, deleteAfter }).catch(() => null);
}

function revokeAssetUrl(url: string): void {
  if (url.startsWith("blob:")) URL.revokeObjectURL(url);
}

function hasDropFiles(dt: DataTransfer | null | undefined): boolean {
  if (!dt?.types) return false;
  const types = Array.from(dt.types);
  return types.includes("Files") || types.includes("public.file-url");
}

export { hasXtermRendererDims, safeFitTerminal, safeProposeDimensions, safeResizeTerminal };

export function isBenignCanceledRejection(reason: unknown): boolean {
  if (reason === "Canceled" || reason === "Cancelled") return true;
  if (reason && typeof reason === "object") {
    const r = reason as { name?: unknown; message?: unknown };
    return r.name === "Canceled" || r.name === "Cancelled" || r.message === "Canceled" || r.message === "Cancelled";
  }
  return false;
}

let benignCanceledRejectionGuardInstalled = false;
function ensureBenignCanceledRejectionGuard(): void {
  if (benignCanceledRejectionGuardInstalled || typeof window === "undefined") return;
  benignCanceledRejectionGuardInstalled = true;
  window.addEventListener("unhandledrejection", (ev) => {
    if (isBenignCanceledRejection(ev.reason)) ev.preventDefault();
  });
}

function measureCellCss(hostEl: HTMLElement | null, term: XTerm): [number, number] {
  if (!hasXtermRendererDims(term)) return [8, 16];
  try {
    return measureTerminalCellCss(hostEl, term);
  } catch {
    return [8, 16];
  }
}

/** Centers residual vertical sub-row slack like herdr-app's terminal renderer without detaching overlays. */
function centerScreenVerticalGap(hostEl: HTMLElement | null, term: XTerm): void {
  const screen = hostEl?.querySelector<HTMLElement>(".xterm-screen");
  if (!hostEl || !screen || term.rows <= 0 || !hasXtermRendererDims(term)) return;
  const [, cellH] = measureCellCss(hostEl, term);
  const margin = computeVerticalCenterMarginPx(hostEl.clientHeight, screen.clientHeight, term.rows, cellH);
  const nextMargin = margin > 0 ? `${margin}px` : "";
  if (screen.style.marginTop !== nextMargin) {
    screen.style.marginTop = nextMargin;
  }
}

export function TerminalSurface({
  agent,
  active,
  focused = true,
}: {
  agent: Agent;
  active: boolean;
  focused?: boolean;
}) {
  const toast = useToast();
  ensureBenignCanceledRejectionGuard();
  const termCfg = useClientConfig().terminal;
  const themeChoice = settingsStore.use((s) => s.theme);
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches),
  );
  const [domTheme, setDomTheme] = useState<string | null>(() =>
    typeof document !== "undefined" ? document.documentElement.getAttribute("data-theme") : null,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    setSystemDark(mq.matches);
    const onChange = (ev: MediaQueryListEvent) => setSystemDark(ev.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return;
    const root = document.documentElement;
    const syncDomTheme = () => {
      const next = root.getAttribute("data-theme");
      setDomTheme((prev) => (prev === next ? prev : next));
    };
    syncDomTheme();
    const mo = new MutationObserver(syncDomTheme);
    mo.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => mo.disconnect();
  }, []);
  // Installed themes (and imported ones being iterated on) repaint the xterm palette live.
  const appearance = resolveEffectiveTerminalAppearance(themeChoice, systemDark, domTheme);
  const selectTheme = useMemo(() => {
    let cached: { snapshot: ReturnType<typeof themeStore.get>; spec: TerminalThemeSpec } | undefined;
    return (snapshot: ReturnType<typeof themeStore.get>) => {
      if (cached?.snapshot !== snapshot) cached = { snapshot, spec: getTerminalThemeSpec(appearance) };
      return cached.spec;
    };
  }, [appearance]);
  const activeSpec = themeStore.use(selectTheme);
  const colorSchemeReportRef = useRef(false);
  const sendAutoInputRef = useRef<((data: string) => void) | null>(null);
  const lastReportedColorModeRef = useRef<string>(activeSpec.mode);

  useLocalHostDeviceId();
  const fontCatalog = useTerminalFontCatalog();
  const wrapRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const underlayRef = useRef<HTMLDivElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const attachWebglRef = useRef<(() => void) | null>(null); const fallbackToDomRef = useRef<(() => void) | null>(null);
  const detachWebglRef = useRef<(() => void) | null>(null);
  const markWebglInactiveRef = useRef<(() => void) | null>(null);
  const touchWarmWebglRef = useRef<(() => void) | null>(null);
  const dirtyWhileInactiveRef = useRef(false);
  const localConnRef = useRef<string | null>(null);
  const localAttachPendingRef = useRef(false);
  const relayActiveRef = useRef(false);
  const relayPendingRef = useRef<RelayInputQueueItem[]>([]);
  const relayPendingHeadRef = useRef(0);
  const relayInFlightRef = useRef(0);
  const relayInFlightRouteRef = useRef<string | null>(null);
  const relayPipelineTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const relayPipelineAnchorAtRef = useRef(0);
  const relayPipelineStepRef = useRef(0);
  const inputSeqRef = useRef(0);
  const resizeSeqRef = useRef(0);
  const kittyKeysRef = useRef(new KittyKeyboardState());
  const osc66Ref = useRef<Osc66Run[]>([]);
  const kittyAssetsRef = useRef<Map<number, KittyImageAsset>>(new Map());
  const kittyPlacementsRef = useRef<KittyPlacement[]>([]);
  const kittyVirtualDimsRef = useRef<Map<string, KittyVirtualPlacementDims>>(new Map());
  const kittyDimsByIdRef = useRef<Map<number, { cols: number; rows: number }>>(new Map());
  const overlayNodesRef = useRef<Map<string, { kind: "img" | "clip" | "osc66"; el: HTMLElement; img?: HTMLImageElement; sig: string }>>(new Map());
  const lastResizeSigRef = useRef("");
  const gridLeaseRef = useRef<ReturnType<typeof createTerminalGridLease> | null>(null);
  const appliedVisualSigRef = useRef("");
  const ptySizeRef = useRef<{ cols: number; rows: number } | null>(null);
  const lastPtyBoxRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const externalSizeOverrideRef = useRef(false);
  /** True while `ptySizeRef` reflects an external client resize (e.g. mobile), cleared on desktop's next PTY resize send. */
  const ptySizeFromExternalRef = useRef(false);
  const lastObservedBoxRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const resizeHudTimerRef = useRef<number>(0);
  const [resizeHud, setResizeHud] = useState<{ cols: number; rows: number } | null>(null);
  const reattachLocalRef = useRef<(() => void) | null>(null);
  const onActivatedAttachRef = useRef<(() => void) | null>(null);
  const onDeactivatedPauseRef = useRef<(() => void) | null>(null);
  const clearOverlaysRef = useRef<(() => void) | null>(null);
  const onMissingVirtualAssetRef = useRef<(() => void) | null>(null);
  const placementSeqRef = useRef(0);
  const [dragOver, setDragOver] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    link?: { text: string; kind: TerminalLinkKind; open: (external: boolean) => void };
    lineText?: string;
  } | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOptions, setSearchOptions] = useState<PaneFindOptions>(DEFAULT_PANE_FIND_OPTIONS);
  const [searchMatches, setSearchMatches] = useState<TerminalSearchMatch[]>([]);
  const [searchIdx, setSearchIdx] = useState(0);
  const [searchError, setSearchError] = useState<string | undefined>(undefined);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchOpenRef = useRef(searchOpen);
  searchOpenRef.current = searchOpen;
  const searchQueryRef = useRef(searchQuery);
  searchQueryRef.current = searchQuery;
  const searchOptionsRef = useRef(searchOptions);
  searchOptionsRef.current = searchOptions;
  const searchMatchesRef = useRef(searchMatches);
  searchMatchesRef.current = searchMatches;
  const searchIdxRef = useRef(searchIdx);
  searchIdxRef.current = searchIdx;
  const searchInstanceIdRef = useRef("");
  if (!searchInstanceIdRef.current) {
    termSearchInstanceSeq += 1;
    searchInstanceIdRef.current = `term-find:${termSearchInstanceSeq}`;
  }
  const searchRestoreFocusRef = useRef<(() => void) | null>(null);
  const searchLiveRecomputeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleLiveSearchRecomputeRef = useRef<() => void>(() => {});
  const searchIme = useImeKeyGuard();
  const dragDepthRef = useRef(0);
  const lastInputAtRef = useRef(0);
  const lastInputLenRef = useRef(0);

  const bracketedPasteRef = useRef(false);
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const hoveredOscLinkRef = useRef<TerminalOscLink | null>(null);
  const { present, modal } = useSourceViewer(agent.deviceId, agent.key, agent.sessionKey, active);
  const linkOrigin = () => terminalLinkOrigin(agentRef.current, localHostIdStore.get());
  const lastLinkOpenRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });
  const ctrlLinkConsumedAtRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const prevActiveRef = useRef(false);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const isShellRef = useRef(Boolean(agent.isShell));
  isShellRef.current = Boolean(agent.isShell);
  const prevReturnSnapRef = useRef<TerminalReturnSnapshot | null>(null);
  const exitedToShell = Boolean((agent as Agent & { exitedToShell?: boolean }).exitedToShell);

  useEffect(() => {
    const nextSnap: TerminalReturnSnapshot = {
      agentKey: agent.key,
      harness: agent.harness,
      isShell: Boolean(agent.isShell),
      exitedToShell,
      programPid: agent.programPid,
    };
    const returned = detectAgentTuiReturnToShell(prevReturnSnapRef.current, nextSnap);
    prevReturnSnapRef.current = nextSnap;
    if (!returned) return;
    const term = termRef.current;
    if (term) {
      applyTerminalModeResetToXterm(
        term,
        kittyKeysRef.current,
        (enabled) => {
          bracketedPasteRef.current = enabled;
        },
        { softReset: false },
      );
    } else {
      kittyKeysRef.current.reset();
      bracketedPasteRef.current = false;
    }
    if (isTauri() && agent.source === "hc" && agent.deviceId === localHostIdStore.get()) {
      void native.localTermSanitizeShellTermios(agent.localId);
    }
  }, [agent.deviceId, agent.harness, agent.isShell, agent.key, agent.localId, agent.programPid, agent.source, exitedToShell]);
  const wasAtBottomRef = useRef(true);
  const savedOffsetFromBottomRef = useRef(0);
  const userScrollUpUntilRef = useRef(0);
  const userScrollAdjustUntilRef = useRef(0);
  const scrollbarDraggingRef = useRef(false);
  const cancelWheelAnimRef = useRef<(() => void) | null>(null);
  const pendingViewportSyncRef = useRef(true);
  const localCmdBufRef = useRef("");

  const paneOwnsFocus = useCallback(() => {
    if (typeof document === "undefined" || !document.hasFocus()) return false;
    if (!activeRef.current || !focusedRef.current) return false;
    const hostEl = hostRef.current;
    if (!hostEl) return false;
    const ae = document.activeElement;
    return ae === termRef.current?.textarea || (ae !== null && hostEl.contains(ae));
  }, []);

  const windowOwnsActivePane = useCallback(
    () => ownsTerminalGrid(activeRef.current, focusedRef.current, document),
    [],
  );

  const wrapBracketedPaste = useCallback((text: string): string => {
    const t = termRef.current;
    const bp =
      bracketedPasteRef.current ||
      Boolean((t?.modes as { bracketedPasteMode?: boolean } | undefined)?.bracketedPasteMode);
    return bp ? `\x1b[200~${text}\x1b[201~` : text;
  }, []);

  const activateTerminalLink = useCallback((raw: string, forceExternal = false, hintAbsRow0?: number) => {
    const term = termRef.current;
    const isCurrent = () => termRef.current === term && agentRef.current.key === agent.key && agentRef.current.deviceId === agent.deviceId;
    if (!term || !isCurrent()) return;
    const text = raw.trim();
    const origin = linkOrigin();
    const kind = classifyTerminalLink(text, origin);
    if (kind === "blocked") return toast("无法确认链接或来源电脑，已停止打开。", true);
    const now = Date.now();
    if (lastLinkOpenRef.current.text === text && now - lastLinkOpenRef.current.at < 180) return;
    lastLinkOpenRef.current = { text, at: now };
    const source = { deviceId: agent.deviceId, agentKey: agent.key, notify: toast, present, isCurrent: origin === "remote" ? isCurrent : undefined };
    if (kind !== "file") {
      openChatOrDocUrl(text, { forceExternal, source });
      return;
    }
    const buffer = term.buffer.active;
    const row = hintAbsRow0 ?? buffer.baseY + buffer.cursorY;
    const resolvedText = resolveBareTerminalFileLink(buffer, text, row, undefined, origin);
    if (origin === "remote") {
      openRemoteSourceFile(source, resolvedText);
    } else if (origin === "local" && !openAgentFileTarget(agentRef.current, resolvedText) && /^file:\/\//i.test(resolvedText)) {
      void openExternalUrl(resolvedText);
    }
  }, [agent.deviceId, agent.key, toast, present]);

  const resolvePointerCell = useCallback(
    (
      hostEl: HTMLElement,
      term: XTerm,
      clientX: number,
      clientY: number,
      clampToGrid = false,
    ): { col: number; absRow: number; link: string | null } | null => {
      const screen = hostEl.querySelector<HTMLElement>(".xterm-screen") ?? hostEl;
      const rect = screen.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 || term.cols <= 0 || term.rows <= 0) return null;
      const rawX = clientX - rect.left;
      const rawY = clientY - rect.top;
      if (!clampToGrid && (rawX < 0 || rawY < 0 || rawX >= rect.width || rawY >= rect.height)) return null;
      const clampedX = Math.max(0, Math.min(rect.width - 0.01, rawX));
      const clampedY = Math.max(0, Math.min(rect.height - 0.01, rawY));
      const col = Math.max(0, Math.min(term.cols - 1, Math.floor((clampedX / rect.width) * term.cols)));
      const viewRow = Math.max(0, Math.min(term.rows - 1, Math.floor((clampedY / rect.height) * term.rows)));
      const absRow = term.buffer.active.viewportY + viewRow;
      const hit = findLinkAtCell(term.buffer.active, absRow, col, linkOrigin(), hoveredOscLinkRef.current);
      return { col, absRow, link: hit?.text ?? null };
    },
    [],
  );

  const fontFamily = useMemo(() => buildTerminalFontFamily(termCfg.fontFamily, fontCatalog), [termCfg.fontFamily, fontCatalog]);
  const lineHeight = useMemo(() => Number((termCfg.lineHeight / 100).toFixed(2)), [termCfg.lineHeight]);
  const cellSizeRef = useRef<[number, number]>([
    Math.max(5, termCfg.fontSize * 0.6),
    Math.max(10, termCfg.fontSize * lineHeight),
  ]);
  const visualSig = useCallback(
    (familyCss: string) =>
      `${familyCss}|${termCfg.fontSize}|${lineHeight}|${termCfg.fontWeight}|${activeSpec.minimumContrastRatio}|${terminalPaletteSig(activeSpec)}`,
    [activeSpec, lineHeight, termCfg.fontSize, termCfg.fontWeight],
  );
  // Seed new PTYs from the committed appearance. Later changes repaint the
  // existing xterm in the effect below; they must not restart its stream.
  const appearanceState = { activeSpec, termCfg, fontFamily, lineHeight, visualSig };
  const displayRef = useRef(appearanceState);
  useLayoutEffect(() => { displayRef.current = appearanceState; });
  const refreshCachedCellSize = useCallback((term: XTerm): [number, number] => {
    const next = measureCellCss(hostRef.current, term);
    cellSizeRef.current = next;
    recordMeasuredTerminalCellCss(displayRef.current.termCfg.fontSize, displayRef.current.lineHeight, next[0], next[1]);
    return next;
  }, []);

  const adjustFontSize = useCallback((action: "in" | "out" | "reset") => {
    const spec = configKeySpec("terminal.fontSize");
    const min = spec?.min ?? 10;
    const max = spec?.max ?? 28;
    const def = Number(spec?.default ?? 14);
    const cur = displayRef.current.termCfg.fontSize;
    const next = action === "reset" ? def : Math.min(max, Math.max(min, cur + (action === "in" ? 1 : -1)));
    if (next !== cur) {
      void setConfig("terminal.fontSize", next).catch(() => {});
    }
  }, []);

  const clearRelayPipelineTimer = useCallback(() => {
    if (relayPipelineTimerRef.current !== null) {
      clearTimeout(relayPipelineTimerRef.current);
      relayPipelineTimerRef.current = null;
    }
  }, []);

  const dispatchRelayBatchRef = useRef<() => void>(() => {});
  const lastInputErrToastAtRef = useRef(0);
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const notifyInputError = useCallback((msg: string) => {
    const now = Date.now();
    if (now - lastInputErrToastAtRef.current < 2_500) return;
    lastInputErrToastAtRef.current = now;
    toastRef.current(msg, true);
  }, []);
  const scheduleRelayCoalesceTimer = useCallback(() => {
    if (relayPendingHeadRef.current >= relayPendingRef.current.length) {
      clearRelayPipelineTimer();
      return;
    }
    const curRoute = getInteractiveRpcRoute(agent.deviceId);
    // Strict FIFO barrier: never pipeline on WebRTC or across any route/socket transition;
    // only allow a 2nd in-flight RPC on the exact same open TCP WebSocket (`relay:<gen>` or `ws:<id>`).
    if (relayInFlightRef.current > 0) {
      if (
        relayInFlightRef.current >= RELAY_INPUT_MAX_IN_FLIGHT ||
        !canPipelineOnTcpRoute(curRoute) ||
        relayInFlightRouteRef.current !== curRoute
      ) {
        clearRelayPipelineTimer();
        return;
      }
    }

    clearRelayPipelineTimer();
    const now = performance.now();
    const nextSlotAt =
      relayPipelineAnchorAtRef.current + (relayPipelineStepRef.current + 1) * RELAY_INPUT_PIPELINE_PACE_MS;
    const remainingSlotMs = Math.max(0, nextSlotAt - now);
    const delayMs = relayInFlightRef.current === 0 ? 0 : Math.min(remainingSlotMs, RELAY_INPUT_PIPELINE_IDLE_MS);
    if (delayMs <= 0) {
      dispatchRelayBatchRef.current();
      return;
    }
    relayPipelineTimerRef.current = setTimeout(() => {
      relayPipelineTimerRef.current = null;
      if (relayPendingHeadRef.current >= relayPendingRef.current.length) return;
      dispatchRelayBatchRef.current();
    }, delayMs);
  }, [agent.deviceId, clearRelayPipelineTimer]);

  const dispatchRelayBatch = useCallback(() => {
    clearRelayPipelineTimer();
    const queue = relayPendingRef.current;
    let head = relayPendingHeadRef.current;
    if (head >= queue.length) {
      if (queue.length > 0) {
        queue.length = 0;
        relayPendingHeadRef.current = 0;
      }
      return;
    }
    const curRoute = getInteractiveRpcRoute(agent.deviceId);
    if (relayInFlightRef.current > 0) {
      if (
        relayInFlightRef.current >= RELAY_INPUT_MAX_IN_FLIGHT ||
        !canPipelineOnTcpRoute(curRoute) ||
        relayInFlightRouteRef.current !== curRoute
      ) {
        return;
      }
    }

    const first = queue[head]!;
    queue[head] = undefined as unknown as RelayInputQueueItem;
    head += 1;
    const isAuto = Boolean(first.auto);
    let batch = first.data;
    let batchBytes = relayInputByteLen(batch);
    const resolvers: Array<() => void> = [];
    if (first.resolve) resolvers.push(first.resolve);
    // Coalesce all contiguous queued keystrokes with matching auto flag up to 512 UTF-8 bytes (Darwin PTY safe).
    while (head < queue.length && Boolean(queue[head]!.auto) === isAuto) {
      const next = queue[head]!;
      const nextBytes = relayInputByteLen(next.data);
      if (batchBytes + nextBytes > RELAY_INPUT_COALESCE_MAX_BYTES) break;
      queue[head] = undefined as unknown as RelayInputQueueItem;
      head += 1;
      batch += next.data;
      batchBytes += nextBytes;
      if (next.resolve) resolvers.push(next.resolve);
    }
    if (head >= queue.length) {
      queue.length = 0;
      relayPendingHeadRef.current = 0;
    } else if (head >= RELAY_PENDING_COMPACT_THRESHOLD && head * 2 >= queue.length) {
      relayPendingRef.current = queue.slice(head);
      relayPendingHeadRef.current = 0;
    } else {
      relayPendingHeadRef.current = head;
    }
    const directBefore = curRoute.startsWith("ws:") || curRoute.startsWith("webrtc:");
    const wasIdle = relayInFlightRef.current === 0;
    relayInFlightRef.current += 1;
    if (wasIdle) relayInFlightRouteRef.current = curRoute;

    const inputId = `${Date.now().toString(36)}-${++inputSeqRef.current}`;
    const inputT0 = performance.now();
    const expectedSlotAt =
      relayPipelineAnchorAtRef.current + (relayPipelineStepRef.current + 1) * RELAY_INPUT_PIPELINE_PACE_MS;
    if (wasIdle || relayPipelineAnchorAtRef.current === 0 || inputT0 >= expectedSlotAt + RELAY_INPUT_PIPELINE_PACE_MS) {
      relayPipelineAnchorAtRef.current = inputT0;
      relayPipelineStepRef.current = 0;
    } else {
      relayPipelineStepRef.current += 1;
    }
    void rpcCall(
      agent.deviceId,
      "terminal.input",
      { agent: agent.key, data: batch, ...(isAuto ? { auto: true } : {}), inputId },
      6_000,
    )
      .then(() => {
        const dur = Math.round(performance.now() - inputT0);
        if (!isAuto && dur >= 800) {
          logger.warn("perf.term_input", `slow terminal.input ${dur}ms (direct=${directBefore}, bytes=${batch.length})`);
        }
      })
      .catch(async (err) => {
        if (isAuto) return;
        const errCode = (err as { code?: string } | null)?.code;
        const errMsg = (err as { message?: string } | null)?.message || "终端输入发送失败";
        const uncertain = (err as { uncertain?: boolean } | null)?.uncertain;
        if (errCode === "not_found") {
          logger.warn("term.input", `terminal.input failed (not_found): ${errMsg}`);
          notifyInputError("终端已退出或不可用，输入未送达");
          return;
        }
        // Never double-send on an uncertain timeout (reliable SCTP/TCP may still deliver the original batch).
        if (errCode === "unsupported" || uncertain === false) {
          try {
            await rpcCall(agent.deviceId, "terminal.send", { agent: agent.key, text: batch, enter: false }, 6_000);
          } catch (fallbackErr) {
            logger.warn("term.input", `terminal.send fallback failed: ${String(fallbackErr)}`);
            notifyInputError((fallbackErr as Error)?.message || errMsg);
          }
        } else {
          logger.warn("term.input", `terminal.input failed (${errCode ?? "timeout"}): ${errMsg}`);
          notifyInputError(errCode === "timeout" ? "终端输入响应超时，请检查连接" : errMsg);
        }
      })
      .finally(() => {
        relayInFlightRef.current = Math.max(0, relayInFlightRef.current - 1);
        if (relayInFlightRef.current === 0) relayInFlightRouteRef.current = null;
        for (const done of resolvers) done();
        // Zero artificial setTimeout(4) pacing: when the channel is idle (`inFlight === 0`),
        // immediately drain any keystrokes that already coalesced during the previous RTT.
        if (relayPendingHeadRef.current < relayPendingRef.current.length) {
          if (relayInFlightRef.current === 0) {
            dispatchRelayBatchRef.current();
          } else {
            scheduleRelayCoalesceTimer();
          }
        }
      });
  }, [agent.deviceId, agent.key, clearRelayPipelineTimer, notifyInputError, scheduleRelayCoalesceTimer]);
  dispatchRelayBatchRef.current = dispatchRelayBatch;

  const enqueueRelayInput = useCallback(
    (items: Array<{ data: string; auto?: boolean }>): Promise<void> => {
      if (items.length === 0) return Promise.resolve();

      const donePromise = new Promise<void>((resolve) => {
        for (let i = 0; i < items.length; i += 1) {
          const item = items[i]!;
          relayPendingRef.current.push({
            data: item.data,
            ...(item.auto ? { auto: true } : {}),
            ...(i === items.length - 1 ? { resolve } : {}),
          });
        }
      });

      // When no terminal.input RPC is in flight, dispatch at 0ms latency; while an RPC is
      // in flight, rapid keystrokes coalesce cleanly and pipeline on the same ordered TCP socket.
      if (relayInFlightRef.current === 0) {
        dispatchRelayBatch();
      } else {
        scheduleRelayCoalesceTimer();
      }
      return donePromise;
    },
    [dispatchRelayBatch, scheduleRelayCoalesceTimer],
  );

  const sendInput = useCallback(
    async (data: string, opts?: { preserveViewport?: boolean }) => {
      if (!data || isPendingAgentKeyFormat(agent.key)) return;
      const preserveViewport = Boolean(opts?.preserveViewport);
      const term = termRef.current;
      if (!preserveViewport) {
        autoChatSwitchController.notifyTerminalUserInput(agent.key);
        lastInputAtRef.current = typeof performance !== "undefined" ? performance.now() : Date.now();
        lastInputLenRef.current = data.length;
        cancelWheelAnimRef.current?.();
        if (term) {
          if (term.hasSelection()) term.clearSelection();
          savedOffsetFromBottomRef.current = 0;
          wasAtBottomRef.current = true;
          userScrollUpUntilRef.current = 0;
          userScrollAdjustUntilRef.current = 0;
          snapTerminalViewportImmediate(term, true, 0);
        }
      }
      const screenCmd = !preserveViewport && /[\r\n]/.test(data) ? extractPromptCommandFromXterm(termRef.current) : "";
      const collectSubmittedCommands = (rawBytes: string): string[] => {
        if (preserveViewport) return [];
        const lines = feedLocalCommandLineBuffer(localCmdBufRef, rawBytes);
        const out: string[] = [];
        const seen = new Set<string>();
        const add = (c: string) => {
          const clean = c.trim();
          if (!clean || seen.has(clean)) return;
          seen.add(clean);
          out.push(clean);
        };
        if (screenCmd) add(screenCmd);
        for (const l of lines) add(l);
        return out;
      };

      const bpActive =
        bracketedPasteRef.current ||
        Boolean((term?.modes as { bracketedPasteMode?: boolean } | undefined)?.bracketedPasteMode);
      const chunks = chunkTerminalInputPayload(data, bpActive);
      const localConnId = localConnRef.current;
      if (localConnId) {
        try {
          for (let i = 0; i < chunks.length; i++) {
            await native.localTermInput(localConnId, chunks[i]!);
            if (i + 1 < chunks.length) {
              await new Promise((r) => setTimeout(r, 4));
            }
          }
          for (const cmdLine of collectSubmittedCommands(data)) {
            void rpcCall(agent.deviceId, "portal.observeCommand", { agent: agent.key, command: cmdLine }).catch(() => {});
          }
          return;
        } catch {
          // If local attach closed unexpectedly, clear and fall through to relay queue.
          if (localConnRef.current === localConnId) localConnRef.current = null;
        }
      }
      for (const cmdLine of collectSubmittedCommands(data)) {
        void rpcCall(agent.deviceId, "portal.observeCommand", { agent: agent.key, command: cmdLine }).catch(() => {});
      }
      await enqueueRelayInput(chunks.map((chunk) => ({ data: chunk })));
    },
    [agent.deviceId, agent.key, enqueueRelayInput],
  );

  const sendAutoInput = useCallback(
    async (data: string) => {
      if (!data || isPendingAgentKeyFormat(agent.key)) return;
      const localConnId = localConnRef.current;
      if (localConnId && native.available()) {
        try {
          await localTermAutoInput(localConnId, data);
          return;
        } catch {
          if (localConnRef.current === localConnId) localConnRef.current = null;
        }
      }
      await enqueueRelayInput([{ data, auto: true }]);
    },
    [agent.key, enqueueRelayInput],
  );

  const sendFilesToPty = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (!list.length) return;
      const toSend = list.slice(0, PUT_LIMITS.files);
      if (native.available()) {
        const localId = localHostIdStore.get() ?? (await ensureLocalHostDeviceId());
        if (localId && localId === agent.deviceId) {
          try {
            const landedPaths: string[] = [];
            for (const f of toSend) {
              if (f.size === 0) continue;
              const staged = await native.stageLocalAttachment({
                name: f.name || "file",
                mime: f.type || "application/octet-stream",
                bytes: new Uint8Array(await f.arrayBuffer()),
              });
              if (staged?.path) {
                landedPaths.push(staged.path);
              }
            }
            if (landedPaths.length) {
              await sendInput(`${landedPaths.map(shellQuotePath).join(" ")} `);
              return;
            }
          } catch (e) {
            toast((e as Error).message, true);
            return;
          }
        }
      }
      const smallFiles: File[] = [];
      const largeFiles: File[] = [];
      for (const f of toSend) {
        if (f.size > LARGE_PUT_LIMITS.maxFileBytes) {
          toast(`「${f.name}」超过 ${Math.floor(LARGE_PUT_LIMITS.maxFileBytes / 1024 / 1024)} MB 上限，无法发送`, true);
          continue;
        }
        const isRaster = f.type.startsWith("image/") || /\.(?:jpe?g|png|webp|gif)$/i.test(f.name);
        const directActive = isDirectConnected(agent.deviceId);
        const streamOverP2p =
          f.size > PUT_LIMITS.fileBytes ||
          (directActive && f.size > DIRECT_BINARY_UPLOAD_THRESHOLD_BYTES) ||
          (f.size > RELAY_NON_RASTER_STREAM_THRESHOLD_BYTES && !isRaster && !native.available());
        if (streamOverP2p) largeFiles.push(f);
        else smallFiles.push(f);
      }
      try {
        const landedPaths: string[] = [];
        if (smallFiles.length > 0) {
          const putFiles = await Promise.all(
            smallFiles.map(async (f) => {
              const buf = await f.arrayBuffer();
              const bytes = new Uint8Array(buf);
              let bin = "";
              for (let i = 0; i < bytes.length; i += 0x8000) {
                bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
              }
              return { name: f.name || "file", mime: f.type || "application/octet-stream", data: btoa(bin) };
            }),
          );
          const res = await rpcCall(agent.deviceId, "terminal.put", { agent: agent.key, files: putFiles }, 30_000);
          landedPaths.push(...res.paths);
        }
        for (const lf of largeFiles) {
          toast(`正在上传「${lf.name}」…`);
          let lastToastStep = 0;
          const path = await uploadRemoteFile(agent.deviceId, agent.key, lf, (pct, _viaDirect, mode) => {
            const step = Math.floor(pct / LARGE_UPLOAD_PROGRESS_TOAST_STEP_PCT);
            if (pct > 0 && pct < 100 && step > lastToastStep) {
              lastToastStep = step;
              toast(formatUploadProgressLabel(lf.name, pct, mode));
            }
          });
          landedPaths.push(path);
          if (largeFiles.length === 1) {
            toast(`已上传「${lf.name}」`);
          }
        }
        if (largeFiles.length > 1) {
          toast(`已上传 ${largeFiles.length} 个文件`);
        }
        if (landedPaths.length) {
          await sendInput(`${landedPaths.map(shellQuotePath).join(" ")} `);
        }
      } catch (e) {
        toast((e as Error).message, true);
      }
    },
    [agent.deviceId, agent.key, sendInput, toast],
  );

  const pasteNativeClipboardToPty = useCallback(
    async (fallbackText: string) => {
      if (native.available()) {
        const localHostId = localHostIdStore.get() ?? (await ensureLocalHostDeviceId());
        const isLocalHost = Boolean(localHostId && localHostId === agent.deviceId);
        const items = await native.readClipboardAttachments(!isLocalHost);
        if (items.length > 0) {
          if (isLocalHost) {
            await sendInput(wrapBracketedPaste(`${items.map((it) => shellQuotePath(it.path)).join(" ")} `));
            requestAnimationFrame(() => termRef.current?.focus());
            return;
          }
          const files = clipboardAttachmentsToFiles(items);
          if (files.length > 0) {
            await sendFilesToPty(files);
            requestAnimationFrame(() => termRef.current?.focus());
            return;
          }
          if (!fallbackText) {
            toast("远程终端暂不支持直接粘贴本地文件路径，请拖入文件", true);
            return;
          }
        }
      }
      if (fallbackText) {
        await sendInput(wrapBracketedPaste(fallbackText));
        requestAnimationFrame(() => termRef.current?.focus());
      }
    },
    [agent.deviceId, sendFilesToPty, sendInput, toast, wrapBracketedPaste],
  );

  const currentDisplay = useCallback(
    (_term: XTerm): TerminalDisplay & { cell: [number, number] } => {
      const [cw, ch] = cellSizeRef.current;
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const spec = displayRef.current.activeSpec;
      return {
        fg: spec.fg,
        bg: spec.bg,
        cursor: spec.cursor,
        cell: [Math.max(1, Math.round(cw * dpr)), Math.max(1, Math.round(ch * dpr))],
      };
    },
    [],
  );

  const sendPtyResizeNow = useCallback(
    (term: XTerm) => {
      if (term.cols < 24 || term.rows < 6 || !windowOwnsActivePane() || termRef.current !== term) return;
      const localConnId = localConnRef.current;
      if (!localConnId && (localAttachPendingRef.current || !relayActiveRef.current)) {
        return;
      }
      const display = currentDisplay(term);
      const sig = `${localConnId ?? "relay"}:${term.cols}x${term.rows}@${display.cell[0]}x${display.cell[1]}@${display.bg}`;
      const prevPty = ptySizeRef.current;
      if (!shouldSendPtyResize({ nextCols: term.cols, nextRows: term.rows, lastSentSig: lastResizeSigRef.current, nextSig: sig, ptyCols: prevPty?.cols ?? null, ptyRows: prevPty?.rows ?? null })) return;
      lastResizeSigRef.current = sig;
      const curBoxW = hostRef.current?.clientWidth ?? 0;
      const curBoxH = hostRef.current?.clientHeight ?? 0;
      const prevPtyBox = lastPtyBoxRef.current;
      const wasExternalResize = ptySizeFromExternalRef.current || externalSizeOverrideRef.current;
      ptySizeFromExternalRef.current = false;
      ptySizeRef.current = { cols: term.cols, rows: term.rows };
      lastPtyBoxRef.current = { w: curBoxW, h: curBoxH };
      if (!prevPty || prevPty.cols !== term.cols || prevPty.rows !== term.rows) {
        logger.debug("term", "term.resize", { cols: term.cols, rows: term.rows });
        if (
          prevPty &&
          shouldReportTerminalLayoutJump({
            prevCols: prevPty.cols,
            nextCols: term.cols,
            prevBoxW: prevPtyBox.w,
            curBoxW,
            wasExternalResize,
          })
        ) {
          trackTerminalLayoutJump({
            prevCols: prevPty.cols,
            prevRows: prevPty.rows,
            cols: term.cols,
            rows: term.rows,
            deltaCols: term.cols - prevPty.cols,
            deltaRows: term.rows - prevPty.rows,
            mode: localConnId ? "local" : "relay",
          });
        }
      }
      const seq = ++resizeSeqRef.current;
      const failed = () => {
        if (termRef.current === term && seq === resizeSeqRef.current && lastResizeSigRef.current === sig) lastResizeSigRef.current = "";
      };
      if (localConnId) {
        void native.localTermResize(localConnId, term.cols, term.rows, display as unknown as Record<string, unknown>).catch(failed);
        return;
      }
      void rpcCall(agent.deviceId, "terminal.resize", {
        agent: agent.key,
        cols: term.cols,
        rows: term.rows,
        display,
        resizeSeq: seq,
      }).catch(failed);
    },
    [agent.deviceId, agent.key, currentDisplay, windowOwnsActivePane],
  );

  const flushPtyResize = useCallback((term: XTerm) => {
    if (term === termRef.current && windowOwnsActivePane()) gridLeaseRef.current?.ask();
  }, [windowOwnsActivePane]);

  const syncResize = useCallback(
    (term: XTerm, forceReclaim = false) => {
      if (
        !activeRef.current ||
        !hostRef.current ||
        hostRef.current.clientWidth < 180 ||
        hostRef.current.clientHeight < 90
      ) {
        return;
      }
      if (externalSizeOverrideRef.current && (!windowOwnsActivePane() || !forceReclaim)) return;
      if (terminalGridInMotion(hostRef.current)) {
        flushPtyResize(term);
        return;
      }
      externalSizeOverrideRef.current = false;
      safeFitTerminal(fitRef.current, term);
      if (wasAtBottomRef.current) snapTerminalViewportImmediate(term, true, 0);
      refreshCachedCellSize(term);
      centerScreenVerticalGap(hostRef.current, term);
      flushPtyResize(term);
    },
    [flushPtyResize, refreshCachedCellSize, windowOwnsActivePane],
  );

  const paintOverlays = useCallback(() => {
    const term = termRef.current;
    const underlay = underlayRef.current;
    const overlay = overlayRef.current;
    const hostEl = hostRef.current;
    if (!term || !overlay || !hostEl) return;

    if (
      kittyPlacementsRef.current.length === 0 &&
      kittyVirtualDimsRef.current.size === 0 &&
      osc66Ref.current.length === 0
    ) {
      if (overlayNodesRef.current.size > 0) overlayNodesRef.current.clear();
      if (underlay && underlay.childElementCount > 0) underlay.replaceChildren();
      if (overlay.childElementCount > 0) overlay.replaceChildren();
      return;
    }

    const screen = hostEl.querySelector<HTMLElement>(".xterm-screen");
    if (screen) {
      if (underlay && underlay.parentElement !== screen) {
        screen.insertBefore(underlay, screen.firstChild);
      }
      if (overlay.parentElement !== screen) {
        screen.appendChild(overlay);
      }
    }

    const [cellW, cellH] = measureCellCss(hostEl, term);
    cellSizeRef.current = [cellW, cellH];
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
    const buf = term.buffer.active;
    const curAlt = buf === term.buffer.alternate;
    const topY = buf.viewportY;
    const botY = topY + term.rows;
    const maxBufLines = buf.length;

    // Drop items scrolled out of buffer retention cleanly.
    if (osc66Ref.current.some((r) => !r.alt && r.marker && (r.marker.isDisposed || r.marker.line < 0))) {
      osc66Ref.current = osc66Ref.current.filter((r) => {
        if (!r.alt && r.marker && (r.marker.isDisposed || r.marker.line < 0)) {
          r.marker.dispose();
          return false;
        }
        return true;
      });
    }
    const termScrollback = term.options.scrollback ?? resolveTerminalScrollback();
    if (osc66Ref.current.length > 0 && osc66Ref.current[0]!.bufferY < buf.length - termScrollback - term.rows) {
      osc66Ref.current = osc66Ref.current.filter((r) => r.alt || r.bufferY >= Math.max(0, maxBufLines - termScrollback));
    }

    const nodeMap = overlayNodesRef.current;
    const seenKeys = new Set<string>();
    const orderedUnderlayEls: HTMLElement[] = [];
    const orderedOverlayEls: HTMLElement[] = [];
    const pushLayeredEl = (zNum: number, el: HTMLElement) => {
      if (zNum < 0 && underlay) orderedUnderlayEls.push(el);
      else orderedOverlayEls.push(el);
    };

    const createKittyImg = (): HTMLImageElement => {
      const img = document.createElement("img");
      img.className = "tp-kitty-img";
      img.alt = "";
      img.decoding = "sync";
      img.loading = "eager";
      return img;
    };

    const bindMeasure = (img: HTMLImageElement, asset: KittyImageAsset, placement?: KittyPlacement) => {
      if (asset.needsMeasure) {
        img.onload = () => {
          asset.needsMeasure = false;
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            asset.width = img.naturalWidth;
            asset.height = img.naturalHeight;
            if (placement) {
              const cellPxW = Math.max(1, cellW * dpr);
              const cellPxH = Math.max(1, cellH * dpr);
              if (placement.explicitCols === undefined) {
                placement.cols = Math.max(1, Math.ceil(asset.width / cellPxW));
              }
              if (placement.explicitRows === undefined) {
                placement.rows = Math.max(1, Math.ceil(asset.height / cellPxH));
              }
            }
            if (activeRef.current && (typeof document === "undefined" || !document.hidden)) {
              requestAnimationFrame(paintOverlays);
            }
          }
        };
      } else if (img.onload) {
        img.onload = null;
      }
    };

    const upsertImgNode = (
      key: string,
      asset: KittyImageAsset,
      left: number,
      top: number,
      width: number,
      height: number,
      zNum: number,
      zIndex: string,
      placement?: KittyPlacement,
    ) => {
      const sig = `img|${asset.url}|${left}|${top}|${width}|${height}|${zIndex}|${zNum < 0 ? "u" : "o"}|${asset.needsMeasure ? 1 : 0}`;
      const existing = nodeMap.get(key);
      if (existing && existing.kind === "img" && existing.img) {
        if (existing.sig !== sig) {
          if (existing.img.getAttribute("src") !== asset.url) existing.img.src = asset.url;
          existing.img.style.left = `${left}px`;
          existing.img.style.top = `${top}px`;
          existing.img.style.width = `${width}px`;
          existing.img.style.height = `${height}px`;
          existing.img.style.zIndex = zIndex;
          bindMeasure(existing.img, asset, placement);
          existing.sig = sig;
        }
        seenKeys.add(key);
        pushLayeredEl(zNum, existing.el);
        return;
      }
      const img = createKittyImg();
      img.src = asset.url;
      img.style.left = `${left}px`;
      img.style.top = `${top}px`;
      img.style.width = `${width}px`;
      img.style.height = `${height}px`;
      img.style.zIndex = zIndex;
      bindMeasure(img, asset, placement);
      nodeMap.set(key, { kind: "img", el: img, img, sig });
      seenKeys.add(key);
      pushLayeredEl(zNum, img);
    };

    const upsertClipNode = (
      key: string,
      asset: KittyImageAsset,
      clipLeft: number,
      clipTop: number,
      clipWidth: number,
      clipHeight: number,
      zNum: number,
      zIndex: string,
      imgLeft: number,
      imgTop: number,
      imgWidth: number,
      imgHeight: number,
      placement?: KittyPlacement,
    ) => {
      const sig = `clip|${asset.url}|${clipLeft}|${clipTop}|${clipWidth}|${clipHeight}|${zIndex}|${zNum < 0 ? "u" : "o"}|${imgLeft}|${imgTop}|${imgWidth}|${imgHeight}|${asset.needsMeasure ? 1 : 0}`;
      const existing = nodeMap.get(key);
      if (existing && existing.kind === "clip" && existing.img) {
        if (existing.sig !== sig) {
          existing.el.style.left = `${clipLeft}px`;
          existing.el.style.top = `${clipTop}px`;
          existing.el.style.width = `${clipWidth}px`;
          existing.el.style.height = `${clipHeight}px`;
          existing.el.style.zIndex = zIndex;
          if (existing.img.getAttribute("src") !== asset.url) existing.img.src = asset.url;
          existing.img.style.left = `${imgLeft}px`;
          existing.img.style.top = `${imgTop}px`;
          existing.img.style.width = `${imgWidth}px`;
          existing.img.style.height = `${imgHeight}px`;
          bindMeasure(existing.img, asset, placement);
          existing.sig = sig;
        }
        seenKeys.add(key);
        pushLayeredEl(zNum, existing.el);
        return;
      }
      const clip = document.createElement("div");
      clip.className = "tp-kitty-clip";
      clip.style.left = `${clipLeft}px`;
      clip.style.top = `${clipTop}px`;
      clip.style.width = `${clipWidth}px`;
      clip.style.height = `${clipHeight}px`;
      clip.style.zIndex = zIndex;
      const img = createKittyImg();
      img.src = asset.url;
      img.style.left = `${imgLeft}px`;
      img.style.top = `${imgTop}px`;
      img.style.width = `${imgWidth}px`;
      img.style.height = `${imgHeight}px`;
      bindMeasure(img, asset, placement);
      clip.appendChild(img);
      nodeMap.set(key, { kind: "clip", el: clip, img, sig });
      seenKeys.add(key);
      pushLayeredEl(zNum, clip);
    };

    if (kittyPlacementsRef.current.length > 0) {
      const keptPlacements: KittyPlacement[] = [];
      let changedPlacements = false;
      for (const p of kittyPlacementsRef.current) {
        if (!p.alt && p.endMarker) {
          if (p.endMarker.isDisposed || p.endMarker.line < 0) {
            p.endMarker.dispose();
            changedPlacements = true;
            continue;
          }
          if (p.endMarker.line !== p.bufferY) {
            p.bufferY = p.endMarker.line;
          }
        }
        keptPlacements.push(p);
      }
      if (changedPlacements) {
        kittyPlacementsRef.current = keptPlacements;
      }
    }

    for (const p of kittyPlacementsRef.current) {
      if (p.alt !== curAlt || p.bufferY + p.rows <= topY || p.bufferY >= botY) continue;
      const asset = kittyAssetsRef.current.get(p.imageId);
      if (!asset) continue;
      const key = `kp:${p.key}`;
      const left = Math.round(p.col * cellW + (p.cellOffsetX ?? 0) / dpr);
      const top = Math.round((p.bufferY - topY) * cellH + (p.cellOffsetY ?? 0) / dpr);
      const isDirectPixel =
        p.explicitCols === undefined &&
        p.explicitRows === undefined &&
        !asset.needsMeasure &&
        asset.width > 0 &&
        asset.height > 0;
      const directSrcW = isDirectPixel ? (p.cropW && p.cropW > 0 ? p.cropW : asset.width) : 0;
      const directSrcH = isDirectPixel ? (p.cropH && p.cropH > 0 ? p.cropH : asset.height) : 0;
      const boxW = isDirectPixel ? Math.max(1, Math.round(directSrcW / dpr)) : Math.max(cellW, Math.round(p.cols * cellW));
      const boxH = isDirectPixel ? Math.max(1, Math.round(directSrcH / dpr)) : Math.max(cellH, Math.round(p.rows * cellH));
      const zNum = p.zIndex;
      const zIndex = zNum < 0 ? String(Math.max(1, 100 + Math.max(-99, zNum))) : String(Math.max(1, 5 + zNum));

      const hasExplicitCrop =
        !asset.needsMeasure &&
        (p.cropX !== undefined || p.cropY !== undefined || p.cropW !== undefined || p.cropH !== undefined);
      if (hasExplicitCrop && asset.width > 0 && asset.height > 0) {
        const sx = Math.max(0, Math.min(asset.width - 1, p.cropX ?? 0));
        const sy = Math.max(0, Math.min(asset.height - 1, p.cropY ?? 0));
        const maxSw = Math.max(1, asset.width - sx);
        const maxSh = Math.max(1, asset.height - sy);
        const sw = Math.max(1, Math.min(maxSw, p.cropW && p.cropW > 0 ? p.cropW : maxSw));
        const sh = Math.max(1, Math.min(maxSh, p.cropH && p.cropH > 0 ? p.cropH : maxSh));
        if (sx > 0 || sy > 0 || sw < asset.width || sh < asset.height) {
          const scale = Math.min(boxW / sw, boxH / sh);
          const clipW = Math.min(boxW, Math.max(1, Math.round(sw * scale)));
          const clipH = Math.min(boxH, Math.max(1, Math.round(sh * scale)));
          upsertClipNode(
            key,
            asset,
            left,
            top,
            clipW,
            clipH,
            zNum,
            zIndex,
            -Math.round(sx * scale),
            -Math.round(sy * scale),
            Math.max(1, Math.round(asset.width * scale)),
            Math.max(1, Math.round(asset.height * scale)),
            p,
          );
          continue;
        }
      }

      upsertImgNode(key, asset, left, top, boxW, boxH, zNum, zIndex, p);
    }

    if (kittyVirtualDimsRef.current.size > 0) {
      const scratch = buf.getNullCell();
      let cachedAbsY = -1;
      let cachedLine: ReturnType<typeof buf.getLine> | undefined;
      const virtualBlocks = collectVirtualSpriteBlocks(topY, botY, term.cols, (absY, x, out: KittyBufferCellSample) => {
        if (absY !== cachedAbsY) {
          cachedAbsY = absY;
          cachedLine = buf.getLine(absY);
        }
        if (!cachedLine) return false;
        const cell = cachedLine.getCell(x, scratch);
        if (!cell) return false;
        const chars = cell.getChars();
        if (!chars.startsWith(KITTY_SENTINEL_PREFIX)) return false;
        out.chars = chars;
        out.width = cell.getWidth();
        if (cell.isFgRGB()) {
          out.fgMode = "rgb";
          out.fgColor = cell.getFgColor();
        } else if (cell.isFgPalette()) {
          out.fgMode = "palette";
          out.fgColor = cell.getFgColor();
        } else {
          out.fgMode = "default";
          out.fgColor = 0;
        }
        const rawCell = cell as unknown as {
          hasExtendedAttrs?: () => number | boolean;
          extended?: { underlineColor?: number };
          isUnderlineColorDefault?: () => boolean;
          isUnderlineColorRGB?: () => boolean;
          isUnderlineColorPalette?: () => boolean;
          getUnderlineColor?: () => number;
        };
        let placementId = 0;
        if (
          rawCell.hasExtendedAttrs?.() &&
          rawCell.extended &&
          rawCell.extended.underlineColor !== undefined &&
          rawCell.extended.underlineColor !== -1 &&
          !rawCell.isUnderlineColorDefault?.() &&
          (rawCell.isUnderlineColorRGB?.() || rawCell.isUnderlineColorPalette?.())
        ) {
          placementId = rawCell.getUnderlineColor?.() ?? 0;
        }
        out.placementId = placementId;
        return true;
      });

      let missingVirtual = false;
      const kvOcc = new Map<string, number>();
      for (const block of virtualBlocks) {
        const asset = kittyAssetsRef.current.get(block.imageId);
        if (!asset) {
          missingVirtual = true;
          continue;
        }
        const vdims = lookupKittyVirtualPlacement(kittyVirtualDimsRef.current, block.imageId, block.placementId, curAlt);
        const fallbackDims = kittyDimsByIdRef.current.get(block.imageId);
        const fullCols = Math.max(vdims?.cols ?? fallbackDims?.cols ?? 0, block.startTileCol + block.cols, 1);
        const fullRows = Math.max(vdims?.rows ?? fallbackDims?.rows ?? 0, block.startTileRow + block.rows, 1);
        const zNum = vdims?.zIndex ?? 0;
        const zIndex = zNum < 0 ? String(Math.max(1, 100 + Math.max(-99, zNum))) : String(Math.max(1, 5 + zNum));

        const baseKey = `kv:${block.imageId}:${block.placementId}:${block.startX}:${block.startTileCol}:${block.startAbsY - block.startTileRow}`;
        const occ = kvOcc.get(baseKey) ?? 0;
        kvOcc.set(baseKey, occ + 1);
        const key = `${baseKey}:${occ}`;

        const visLeft = Math.round(block.startX * cellW);
        const visTop = Math.round((block.startAbsY - topY) * cellH);
        const visWidth = Math.max(1, Math.round(block.cols * cellW));
        const visHeight = Math.max(1, Math.round(block.rows * cellH));
        const fullWidth = Math.max(1, Math.round(fullCols * cellW));
        const fullHeight = Math.max(1, Math.round(fullRows * cellH));

        const isCropped =
          block.startTileCol > 0 ||
          block.startTileRow > 0 ||
          block.cols < fullCols ||
          block.rows < fullRows;

        if (isCropped) {
          upsertClipNode(
            key,
            asset,
            visLeft,
            visTop,
            visWidth,
            visHeight,
            zNum,
            zIndex,
            -Math.round(block.startTileCol * cellW),
            -Math.round(block.startTileRow * cellH),
            fullWidth,
            fullHeight,
          );
        } else {
          upsertImgNode(key, asset, visLeft, visTop, fullWidth, fullHeight, zNum, zIndex);
        }
      }
      if (missingVirtual) {
        onMissingVirtualAssetRef.current?.();
      }
    }

    const fs = term.options.fontSize ?? 14;
    const ff = term.options.fontFamily ?? displayRef.current.fontFamily;
    const fw = String(term.options.fontWeight ?? 400);
    const fg = displayRef.current.activeSpec.fg;
    for (const r of osc66Ref.current) {
      if (!r.alt && r.marker) {
        if (r.marker.isDisposed || r.marker.line < 0) continue;
        r.bufferY = r.marker.line;
      }
      if (r.alt !== curAlt || r.bufferY < topY || r.bufferY >= botY) continue;
      const key = `o66:${r.key}`;
      const left = Math.round(r.col * cellW);
      const top = Math.round((r.bufferY - topY) * cellH);
      const minW = Math.round(r.widthCells * cellW);
      const h = Math.round(r.scale * cellH);
      const fSize = Number((fs * r.scale * r.ratio).toFixed(2));
      const sig = `o66|${r.text}|${left}|${top}|${minW}|${h}|${ff}|${fSize}|${fw}|${fg}`;
      const existing = nodeMap.get(key);
      if (existing && existing.kind === "osc66") {
        if (existing.sig !== sig) {
          existing.el.textContent = r.text;
          existing.el.style.left = `${left}px`;
          existing.el.style.top = `${top}px`;
          existing.el.style.minWidth = `${minW}px`;
          existing.el.style.height = `${h}px`;
          existing.el.style.fontFamily = ff;
          existing.el.style.fontSize = `${fSize}px`;
          existing.el.style.fontWeight = fw;
          existing.el.style.color = fg;
          existing.sig = sig;
        }
        seenKeys.add(key);
        orderedOverlayEls.push(existing.el);
        continue;
      }
      const span = document.createElement("div");
      span.className = "tp-osc66-run";
      span.textContent = r.text;
      span.style.left = `${left}px`;
      span.style.top = `${top}px`;
      span.style.minWidth = `${minW}px`;
      span.style.height = `${h}px`;
      span.style.fontFamily = ff;
      span.style.fontSize = `${fSize}px`;
      span.style.fontWeight = fw;
      span.style.color = fg;
      span.style.lineHeight = "1";
      nodeMap.set(key, { kind: "osc66", el: span, sig });
      seenKeys.add(key);
      orderedOverlayEls.push(span);
    }

    for (const [key, entry] of nodeMap) {
      if (!seenKeys.has(key)) {
        nodeMap.delete(key);
        entry.el.remove();
      }
    }

    const syncContainerChildren = (container: HTMLElement | null, wantedEls: HTMLElement[]) => {
      if (!container) return;
      const children = container.children;
      let sameOrder = children.length === wantedEls.length;
      if (sameOrder) {
        for (let i = 0; i < wantedEls.length; i++) {
          if (children[i] !== wantedEls[i]) {
            sameOrder = false;
            break;
          }
        }
      }
      if (!sameOrder) {
        for (let i = 0; i < wantedEls.length; i++) {
          const wanted = wantedEls[i]!;
          const current = container.children[i] ?? null;
          if (current !== wanted) {
            container.insertBefore(wanted, current);
          }
        }
        while (container.childElementCount > wantedEls.length) {
          container.lastElementChild?.remove();
        }
      }
    };

    syncContainerChildren(underlay ?? null, orderedUnderlayEls);
    syncContainerChildren(overlay, orderedOverlayEls);
    if (orderedUnderlayEls.length > 0) {
      detachWebglRef.current?.();
    } else if (activeRef.current) {
      attachWebglRef.current?.();
    }
  }, []);

  // Keep font faces, theme colors, texture atlas, and overlay coordinates synchronized with live changes.
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    let cancelled = false;
    const apply = (familyCss: string) => {
      if (cancelled || termRef.current !== term) return;
      const nextSig = visualSig(familyCss);
      if (appliedVisualSigRef.current === nextSig) return;
      appliedVisualSigRef.current = nextSig;
      term.options.fontFamily = familyCss;
      term.options.fontSize = termCfg.fontSize;
      term.options.lineHeight = lineHeight;
      term.options.fontWeight = termCfg.fontWeight as 300 | 400 | 500 | 600 | 700;
      term.options.fontWeightBold = Math.min(900, Math.max(700, termCfg.fontWeight + 200)) as 700 | 800 | 900;
      term.options.customGlyphs = true;
      term.options.theme = activeSpec.theme;
      term.options.minimumContrastRatio = activeSpec.minimumContrastRatio;
      for (const entry of overlayNodesRef.current.values()) {
        if (entry.kind === "osc66") {
          entry.el.style.color = activeSpec.fg;
        }
      }
      clearTerminalTextureAtlasSafe(term, webglRef.current);
      if (activeRef.current && (typeof document === "undefined" || !document.hidden)) {
        term.refresh(0, Math.max(0, term.rows - 1));
      } else {
        dirtyWhileInactiveRef.current = true;
      }
      if (lastReportedColorModeRef.current !== activeSpec.mode) {
        lastReportedColorModeRef.current = activeSpec.mode;
        if (colorSchemeReportRef.current) {
          sendAutoInputRef.current?.(formatMode2031ColorSchemeDsr(activeSpec.mode));
        }
      }
      syncResize(term);
      if (activeRef.current && (typeof document === "undefined" || !document.hidden)) {
        requestAnimationFrame(paintOverlays);
      }
    };
    apply(fontFamily);
    void ensureTerminalFontLoaded(termCfg.fontFamily, termCfg.fontWeight >= 600).then((loaded) => {
      if (loaded && !cancelled && termRef.current === term) {
        apply(buildTerminalFontFamily(termCfg.fontFamily, fontCatalogStore.get()));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeSpec, fontFamily, lineHeight, paintOverlays, syncResize, termCfg.fontFamily, termCfg.fontSize, termCfg.fontWeight, visualSig]);

  useEffect(() => {
    const hostEl = hostRef.current;
    if (!hostEl) return;
    const { termCfg, fontFamily, lineHeight, activeSpec, visualSig } = displayRef.current;
    let alive = true;
    let sawRaw = false;
    let fallbackLines: string[] = [];
    const splitter = new KittyApcSplitter();
    const placeholderRewriter = new KittyUnicodePlaceholderRewriter();
    let textDecoder = createRotatingUtf8StreamDecoder();
    const syncOutputTracker = createSyncOutputTracker();
    let pendingBytes: Uint8Array[] = [];
    let flushRaf = 0;

    const initialBox =
      hostEl.clientWidth >= 120 && hostEl.clientHeight >= 80
        ? { width: hostEl.clientWidth, height: hostEl.clientHeight }
        : getCachedActiveTerminalPaneBox();
    const preSizedGrid = initialBox
      ? computeExactTerminalGrid({
          availWidthPx: Math.max(120, initialBox.width - 16),
          availHeightPx: initialBox.height,
          fontSize: termCfg.fontSize,
          lineHeightRatio: lineHeight,
        })
      : null;

    const term = new XTerm({
      allowProposedApi: true,
      ...(preSizedGrid ? { cols: preSizedGrid.cols, rows: preSizedGrid.rows } : {}),
      cursorBlink: shouldEnableTerminalCursorBlink({
        configBlink: termCfg.cursorBlink,
        active: activeRef.current,
        focused: focusedRef.current,
        windowFocused: typeof document === "undefined" || (!document.hidden && document.hasFocus()),
      }),
      cursorStyle: "block",
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
      fontFamily,
      fontSize: termCfg.fontSize,
      lineHeight,
      fontWeight: termCfg.fontWeight as 300 | 400 | 500 | 600 | 700,
      fontWeightBold: Math.min(900, Math.max(700, termCfg.fontWeight + 200)) as 700 | 800 | 900,
      scrollback: resolveTerminalScrollback(),
      scrollOnUserInput: false,
      minimumContrastRatio: activeSpec.minimumContrastRatio,
      macOptionIsMeta: true,
      macOptionClickForcesSelection: true,
      theme: activeSpec.theme,
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (ev, text) => {
          if (ev.button !== 0 || !hasFileJumpModifier(ev) || term.hasSelection()) return;
          activateTerminalLink(text, ev.altKey || ev.shiftKey);
        },
        hover: (_ev, text, range) => {
          hoveredOscLinkRef.current = { text, range };
        },
        leave: () => {
          hoveredOscLinkRef.current = null;
        },
      },
      windowOptions: {
        getWinSizePixels: true,
        getCellSizePixels: true,
        getWinSizeChars: true,
      },
    });
    const fitAddon = new FitAddon();
    const unicode11 = new Unicode11Addon();
    let imageAddonLoaded = false;
    let imageAddon: ImageAddon | null = null;
    const ensureImageAddonLoaded = () => {
      if (imageAddonLoaded || !alive || termRef.current !== term) return;
      imageAddonLoaded = true;
      try {
        const addon = new ImageAddon({
          enableSizeReports: true,
          storageLimit: 12,
          showPlaceholder: true,
          sixelSupport: true,
          iipSupport: true,
        });
        term.loadAddon(addon);
        imageAddon = addon;
      } catch {
        // ignore if terminal is tearing down or ImageAddon unsupported
      }
    };
    term.loadAddon(fitAddon);
    term.loadAddon(unicode11);
    term.unicode.activeVersion = "11";

    const isAlt = () => term.buffer.active === term.buffer.alternate;
    const numParam = (p: number | number[] | undefined, def = 0): number =>
      typeof p === "number" ? p : Array.isArray(p) ? (p[0] ?? def) : def;

    termRef.current = term;
    fitRef.current = fitAddon;
    const kittyKeys = kittyKeysRef.current;
    kittyKeys.reset();

    hostEl.dataset.ready = "false";
    let mountStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    let initialReadyDone = false;
    let initialAttachPending = false;
    let hostReadyFallback = 0;
    let safetyRevealTimer = 0;
    let lastFittedBox: { w: number; h: number } | null = null;
    const fitIfNeeded = (force = false) => {
      const w = hostEl.clientWidth;
      const h = hostEl.clientHeight;
      if (
        !force &&
        lastFittedBox &&
        w > 0 &&
        h > 0 &&
        Math.abs(lastFittedBox.w - w) <= 1 &&
        Math.abs(lastFittedBox.h - h) <= 1
      ) {
        return;
      }
      const proposed = safeProposeDimensions(fitAddon, term);
      if (!proposed || proposed.cols !== term.cols || proposed.rows !== term.rows) {
        safeFitTerminal(fitAddon, term);
      }
      if (w > 0 && h > 0) {
        lastFittedBox = { w, h };
        if (activeRef.current && focusedRef.current) {
          recordActiveTerminalPaneBox(w, h);
        }
      }
      refreshCachedCellSize(term);
      centerScreenVerticalGap(hostEl, term);
    };
    const gridLease = createTerminalGridLease({
      read: () => {
        if (!alive || !initialReadyDone || !windowOwnsActivePane() || termRef.current !== term ||
          !hostEl.isConnected || localAttachPendingRef.current || !hostEl.clientWidth || !hostEl.clientHeight) return null;
        if (terminalGridInMotion(hostEl)) return "moving";
        return [localConnRef.current, term.cols, term.rows, hostEl.clientWidth, hostEl.clientHeight].join(":");
      },
      publish: () => {
        if (externalSizeOverrideRef.current) return;
        fitIfNeeded(true);
        sendPtyResizeNow(term);
      },
    });
    gridLeaseRef.current = gridLease;
    term.open(hostEl);
    prevActiveRef.current = activeRef.current;
    appliedVisualSigRef.current = visualSig(fontFamily);
    fitIfNeeded(true);
    bracketedPasteRef.current = false;

    // GPU WebGL rendering uses a warm LRU pool (MAX_WEBGL_POOL = 14) so tab switches
    // reactivate cached contexts in O(1) without synchronous DomRenderer rebuilds.
    const poolKey = Symbol(agent.key);
    const backing = createTerminalBacking(term);
    let mountWebglRaf = 0;
    let removeWebglContextLostListener: (() => void) | null = null;

    const disposeWebglAddon = () => {
      backing.release();
      removeWebglContextLostListener?.();
      removeWebglContextLostListener = null;
      const addon = webglRef.current;
      if (!addon) return;
      webglRef.current = null;
      unregisterWebglAddonInstance(addon);
      const gl = getWebglAddonContext(addon);
      try {
        addon.dispose();
      } catch {
        // ignore already disposed addon
      }
      releaseWebglAddonContext(addon, gl);
      recoverActiveTerminalAfterWebglDispose(term, alive && activeRef.current && termRef.current === term);
    };
    const detachWebgl = () => {
      releaseWebglSlot(poolKey);
      disposeWebglAddon();
    };
    let stayOnDom = false;
    const fallbackToDom = () => {
      stayOnDom = true; // retry only on a new activation, not on every render
      detachWebgl();
    };
    const markHostReady = (mode: "local" | "relay" | "fallback" = "fallback") => {
      if (initialReadyDone) return;
      initialReadyDone = true;
      initialAttachPending = false;
      window.clearTimeout(safetyRevealTimer);
      safetyRevealTimer = 0;
      completeCmdTFirstPaint(agent.key);
      hostEl.dataset.ready = "true";
      if (webglRef.current && activeRef.current) paintTerminalHandoff(term, webglRef.current, fallbackToDom);
      else requestPromotion();
      flushPtyResize(term);
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      if (activeRef.current && (typeof document === "undefined" || !document.hidden)) trackTerminalReveal(now - mountStartedAt, mode);
    };
    const replay = createTerminalReplay(term, () => webglRef.current, fallbackToDom);
    const markWebglInactive = () => {
      backing.release();
      replay.release();
      stayOnDom = false;
      if (!webglRef.current) return;
      markWebglSlotInactive(poolKey, { maxIdleSlots: 0 });
    };
    const touchWarmWebgl = () => {
      if (!alive || termRef.current !== term || !activeRef.current || !webglRef.current) return;
      if ((underlayRef.current?.childElementCount ?? 0) > 0) {
        detachWebgl();
        return;
      }
      if (getWebglAddonContext(webglRef.current)?.isContextLost?.() || !acquireWebglSlot(poolKey, disposeWebglAddon, { maxSlots: resolveDesktopActiveWebglLimit() })) {
        releaseWebglSlot(poolKey);
        disposeWebglAddon();
      }
    };
    const attachWebgl = () => {
      if (!alive || termRef.current !== term) return;
      if ((underlayRef.current?.childElementCount ?? 0) > 0) {
        detachWebgl();
        return;
      }
      if (!activeRef.current) {
        markWebglInactive();
        return;
      }
      if (stayOnDom || replay.pending || !canPromoteTerminal(term, hostEl)) return;
      if (!acquireWebglSlot(poolKey, disposeWebglAddon, { maxSlots: resolveDesktopActiveWebglLimit() })) {
        if (webglRef.current) disposeWebglAddon();
        return;
      }
      if (webglRef.current) return;
      try {
        const addon = new WebglAddon(true);
        addon.onContextLoss(() => {
          if (webglRef.current === addon) fallbackToDom();
        });
        term.loadAddon(addon);
        webglRef.current = addon;
        patchWebglAddonInstance(addon, { onFatalGlyphFailure: () => { if (webglRef.current === addon) fallbackToDom(); } });
        removeWebglContextLostListener?.();
        removeWebglContextLostListener = attachImmediateWebglContextLossListener(addon, hostEl, () => {
          if (webglRef.current === addon) fallbackToDom();
        });
        wakeTerminalRendererImmediate(term);
        if (wasAtBottomRef.current) snapTerminalViewportImmediate(term, true, 0);
        if (paintTerminalHandoff(term, addon, fallbackToDom)) backing.paint(addon, 0, term.rows - 1, true);
      } catch {
        fallbackToDom();
      }
    };
    attachWebglRef.current = attachWebgl; fallbackToDomRef.current = fallbackToDom;
    detachWebglRef.current = detachWebgl;
    markWebglInactiveRef.current = markWebglInactive;
    touchWarmWebglRef.current = touchWarmWebgl;
    function promoteIfVisible() {
      mountWebglRaf = 0;
      if (alive && activeRef.current) attachWebgl();
    }
    // A just-created pane can become active before its first frame.
    if (activeRef.current) {
      attachWebgl();
    } else {
      mountWebglRaf = requestAnimationFrame(promoteIfVisible);
    }
    function requestPromotion() {
      if (activeRef.current && !mountWebglRaf && !webglRef.current && !stayOnDom)
        mountWebglRaf = requestAnimationFrame(promoteIfVisible);
    }

    // Only clear and rebuild the shared texture atlas when new FontFace bytes were actually registered or CSS font signature changed.
    const fontEpochBefore = getLoadedFontFaceEpoch();
    void ensureFontCatalog().then(() => ensureTerminalFontLoaded(termCfg.fontFamily, termCfg.fontWeight >= 600)).then((loaded) => {
      if (loaded && alive && termRef.current === term && displayRef.current.termCfg.fontFamily === termCfg.fontFamily) {
        const nextFamily = buildTerminalFontFamily(termCfg.fontFamily, fontCatalogStore.get());
        const nextSig = displayRef.current.visualSig(nextFamily);
        const didRegisterNewFaces = getLoadedFontFaceEpoch() !== fontEpochBefore;
        if (didRegisterNewFaces || appliedVisualSigRef.current !== nextSig) {
          appliedVisualSigRef.current = nextSig;
          term.options.fontFamily = nextFamily;
          clearTerminalTextureAtlasSafe(term, webglRef.current);
          if (activeRef.current && (typeof document === "undefined" || !document.hidden)) {
            term.refresh(0, Math.max(0, term.rows - 1));
            syncResize(term);
            requestAnimationFrame(paintOverlays);
          } else {
            dirtyWhileInactiveRef.current = true;
            pendingViewportSyncRef.current = true;
          }
        }
      }
    });

    let rafOverlay = 0;
    let overlayMicroQueued = false;
    let didOrphanNudge = false;
    let orphanNudgeTimer = 0;
    let nextImgId = 1;
    let lastUnnumberedImgId: number | null = null;
    const imageNumberToId = new Map<number, number>();
    const pendingKittyAssets = new Map<number, Promise<KittyImageAsset | null>>();
    const scheduleOrphanVirtualNudge = () => {
      if (didOrphanNudge || orphanNudgeTimer || !alive || !activeRef.current || !localConnRef.current) return;
      orphanNudgeTimer = window.setTimeout(() => {
        orphanNudgeTimer = 0;
        if (!alive || !activeRef.current || didOrphanNudge || termRef.current !== term) return;
        const buf = term.buffer.active;
        const scratch = buf.getNullCell();
        const blocks = collectVirtualSpriteBlocks(buf.viewportY, buf.viewportY + term.rows, term.cols, (absY, x, out) => {
          const line = buf.getLine(absY);
          const cell = line?.getCell(x, scratch);
          if (!cell) return false;
          const chars = cell.getChars();
          if (!chars.startsWith(KITTY_SENTINEL_PREFIX)) return false;
          out.chars = chars;
          out.width = cell.getWidth();
          if (cell.isFgRGB()) {
            out.fgMode = "rgb";
            out.fgColor = cell.getFgColor();
          } else if (cell.isFgPalette()) {
            out.fgMode = "palette";
            out.fgColor = cell.getFgColor();
          } else {
            out.fgMode = "default";
            out.fgColor = 0;
          }
          out.placementId = 0;
          return true;
        });
        const hasMissing = blocks.some(
          (b) => !kittyAssetsRef.current.has(b.imageId) && !pendingKittyAssets.has(b.imageId),
        );
        const connId = localConnRef.current;
        if (!hasMissing || !connId || !native.available() || externalSizeOverrideRef.current ||
            term.cols < 24 || term.rows < 6) return;
        didOrphanNudge = gridLease.pulse(() => {
          const cols = term.cols - 1, rows = term.rows;
          ptySizeRef.current = { cols, rows };
          lastResizeSigRef.current = "";
          return native.localTermResize(connId, cols, rows, currentDisplay(term) as unknown as Record<string, unknown>);
        });
      }, 90);
    };
    onMissingVirtualAssetRef.current = scheduleOrphanVirtualNudge;

    const hasOverlayContent = () =>
      kittyPlacementsRef.current.length > 0 ||
      kittyVirtualDimsRef.current.size > 0 ||
      kittyAssetsRef.current.size > 0 ||
      osc66Ref.current.length > 0 ||
      (underlayRef.current?.childElementCount ?? 0) > 0 ||
      (overlayRef.current?.childElementCount ?? 0) > 0;

    const scheduleOverlay = () => {
      if (!activeRef.current || (typeof document !== "undefined" && document.hidden)) return;
      if (!hasOverlayContent()) return;
      if (rafOverlay || overlayMicroQueued) return;
      rafOverlay = requestAnimationFrame(() => {
        rafOverlay = 0;
        if (alive && activeRef.current && (typeof document === "undefined" || !document.hidden) && termRef.current === term) {
          paintOverlays();
        }
      });
    };

    const flushOverlaySoon = () => {
      if (!activeRef.current || (typeof document !== "undefined" && document.hidden)) return;
      if (!hasOverlayContent()) {
        if (!didOrphanNudge && kittyAssetsRef.current.size === 0) {
          scheduleOrphanVirtualNudge();
        }
        return;
      }
      if (overlayMicroQueued) return;
      overlayMicroQueued = true;
      queueMicrotask(() => {
        overlayMicroQueued = false;
        if (!alive || !activeRef.current || (typeof document !== "undefined" && document.hidden) || termRef.current !== term) {
          return;
        }
        if (rafOverlay) {
          cancelAnimationFrame(rafOverlay);
          rafOverlay = 0;
        }
        paintOverlays();
      });
    };

    const wheelCtrl = createTerminalWheelController();
    cancelWheelAnimRef.current = wheelCtrl.cancelAnimation;

    let syncingSticky = false;
    const syncBottomSticky = () => {
      if (
        syncingSticky ||
        !initialReadyDone ||
        !activeRef.current ||
        hostEl.clientHeight <= 40 ||
        pendingViewportSyncRef.current ||
        !isTerminalRendererReady(term)
      ) {
        return;
      }
      const now = Date.now();
      const buf = term.buffer.active;
      const next = reconcileTerminalBottomSticky({
        prev: {
          wasAtBottom: wasAtBottomRef.current,
          savedOffsetFromBottom: savedOffsetFromBottomRef.current,
        },
        isAltBuffer: buf !== term.buffer.normal,
        baseY: term.buffer.normal.baseY,
        viewportY: term.buffer.normal.viewportY,
        hasUserScrollUpIntent: scrollbarDraggingRef.current || now <= userScrollUpUntilRef.current,
        hasUserScrollAdjustIntent: scrollbarDraggingRef.current || now <= userScrollAdjustUntilRef.current, allowNearBottomSnap: false,
      });
      wasAtBottomRef.current = next.wasAtBottom;
      savedOffsetFromBottomRef.current = next.savedOffsetFromBottom;
      if (next.wasAtBottom) {
        userScrollUpUntilRef.current = 0;
      }
      if (next.shouldSnapToBottom) {
        wheelCtrl.cancelAnimation();
        syncingSticky = true;
        try {
          snapTerminalViewportImmediate(term, true, 0);
        } finally {
          syncingSticky = false;
        }
      }
    };
    const dispScroll = term.onScroll(() => {
      syncBottomSticky();
      scheduleOverlay();
    });
    const dispRender = term.onRender(({ start, end }) => {
      replay.presented();
      if (activeRef.current && webglRef.current) backing.paint(webglRef.current, start, end);
      if (pendingViewportSyncRef.current && activeRef.current) {
        if (snapTerminalViewportImmediate(term, wasAtBottomRef.current, savedOffsetFromBottomRef.current)) {
          pendingViewportSyncRef.current = false;
        }
      }
      scheduleOverlay();
    });
    const dispResize = term.onResize(() => {
      refreshCachedCellSize(term);
      centerScreenVerticalGap(hostEl, term);
    });
    const dispWriteParsed = term.onWriteParsed(() => {
      if (!activeRef.current) dirtyWhileInactiveRef.current = true;
      const now = Date.now();
      const userScrollingUp = scrollbarDraggingRef.current || now <= userScrollUpUntilRef.current;
      if (
        wasAtBottomRef.current &&
        !userScrollingUp &&
        term.buffer.active === term.buffer.normal &&
        (pendingViewportSyncRef.current || needsTerminalBottomSnap(term))
      ) {
        wheelCtrl.cancelAnimation();
        snapTerminalViewportImmediate(term, true, 0);
      }
      syncBottomSticky();
      flushOverlaySoon();
      if (
        searchOpenRef.current &&
        searchQueryRef.current &&
        activeRef.current &&
        (typeof document === "undefined" || !document.hidden)
      ) {
        scheduleLiveSearchRecomputeRef.current();
      }
    });
    const clearOverlayMarkers = (altOnly = false) => {
      osc66Ref.current = osc66Ref.current.filter((r) => {
        if (altOnly && !r.alt) return true;
        r.marker?.dispose();
        return false;
      });
      kittyPlacementsRef.current = kittyPlacementsRef.current.filter((p) => {
        if (altOnly && !p.alt) return true;
        p.endMarker?.dispose();
        return false;
      });
    };

    const dispBuf = term.buffer.onBufferChange(() => {
      wheelCtrl.dispose();
      if (!isAlt()) {
        clearOverlayMarkers(true);
      }
      scheduleOverlay();
    });

    let invalidateInFlightAnchors = () => {};
    const clearAllTerminalOverlays = (altOnly = false) => {
      if (!altOnly) invalidateInFlightAnchors();
      clearOverlayMarkers(altOnly);
      if (!altOnly) {
        kittyVirtualDimsRef.current.clear();
        kittyDimsByIdRef.current.clear();
        imageNumberToId.clear();
        lastUnnumberedImgId = null;
        for (const a of kittyAssetsRef.current.values()) revokeAssetUrl(a.url);
        kittyAssetsRef.current.clear();
        overlayNodesRef.current.clear();
        placeholderRewriter.reset();
        if (underlayRef.current && underlayRef.current.childElementCount > 0) underlayRef.current.replaceChildren();
        if (overlayRef.current && overlayRef.current.childElementCount > 0) overlayRef.current.replaceChildren();
      }
      flushOverlaySoon();
    };
    clearOverlaysRef.current = () => clearAllTerminalOverlays(false);

    // Kitty Text Sizing Protocol (OSC 66)
    const dispOsc66 = term.parser.registerOscHandler(66, (data) => {
      const parsed = parseOsc66(data);
      if (!parsed) return false;
      const buf = term.buffer.active;
      const curAlt = buf === term.buffer.alternate;
      const absY = buf.baseY + buf.cursorY;
      const col = buf.cursorX;
      const marker = !curAlt ? term.registerMarker(0) : undefined;
      osc66Ref.current.push({
        key: `o66-${absY}-${col}-${osc66Ref.current.length}`,
        alt: curAlt,
        bufferY: absY,
        ...(marker && marker.line >= 0 ? { marker } : {}),
        col,
        widthCells: parsed.cellsWide,
        scale: parsed.scale,
        ratio: parsed.ratio,
        verticalAlign: parsed.verticalAlign,
        text: parsed.text,
      });
      if (osc66Ref.current.length > 400) {
        const trimmed = osc66Ref.current.splice(0, osc66Ref.current.length - 400);
        for (const t of trimmed) t.marker?.dispose();
      }
      // Advance xterm cursor cleanly across the reserved columns.
      const advance = Math.max(1, Math.min(term.cols - col, parsed.cellsWide));
      term.write(" ".repeat(advance));
      scheduleOverlay();
      return true;
    });

    // Kitty Keyboard Protocol CSI handlers (`> flags u`, `< n u`, `= flags ; mode u`, `? u`)
    const dispCsiPush = term.parser.registerCsiHandler({ prefix: ">", final: "u" }, (params) => {
      kittyKeys.push(isAlt(), numParam(params[0], 0));
      return true;
    });
    const dispCsiPop = term.parser.registerCsiHandler({ prefix: "<", final: "u" }, (params) => {
      kittyKeys.pop(isAlt(), Math.max(1, numParam(params[0], 1)));
      return true;
    });
    const dispCsiSet = term.parser.registerCsiHandler({ prefix: "=", final: "u" }, (params) => {
      kittyKeys.set(isAlt(), numParam(params[0], 0), numParam(params[1], 1));
      return true;
    });
    const dispCsiQuery = term.parser.registerCsiHandler({ prefix: "?", final: "u" }, () => {
      void sendAutoInput(`\x1b[?${kittyKeys.current(isAlt())}u`);
      return true;
    });
    const dispModifyOther = term.parser.registerCsiHandler({ prefix: ">", final: "m" }, (params) => {
      if (numParam(params[0], -1) === 4) {
        kittyKeys.modifyOtherKeys = numParam(params[1], 0);
        return true;
      }
      return false;
    });
    sendAutoInputRef.current = (data: string) => {
      void sendAutoInput(data);
    };
    const dispOsc10 = term.parser.registerOscHandler(10, (data) => {
      if (data.trim() !== "?") return false;
      const reply = formatOscColorQueryResponse(10, displayRef.current.activeSpec.fg);
      if (reply) void sendAutoInput(reply);
      return true;
    });
    const dispOsc11 = term.parser.registerOscHandler(11, (data) => {
      if (data.trim() !== "?") return false;
      const reply = formatOscColorQueryResponse(11, displayRef.current.activeSpec.bg);
      if (reply) void sendAutoInput(reply);
      return true;
    });
    const dispDsrColorScheme = term.parser.registerCsiHandler({ prefix: "?", final: "n" }, (params) => {
      if (numParam(params[0], -1) !== 996) return false;
      void sendAutoInput(formatMode2031ColorSchemeDsr(displayRef.current.activeSpec.mode));
      return true;
    });
    const dispOsc52 = term.parser.registerOscHandler(52, (data) => {
      const semi = data.indexOf(";");
      if (semi < 0) return false;
      const b64 = data.slice(semi + 1).trim();
      if (!b64 || b64 === "?") return true;
      try {
        const bytes = decodeBase64Bytes(b64);
        const text = utf8Decode(bytes);
        if (text) void copyToClipboard(text);
      } catch {
        /* ignore malformed OSC 52 payload */
      }
      return true;
    });
    const dispDecSet = term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      for (let i = 0; i < params.length; i++) {
        const v = numParam(params[i], -1);
        if (v === 9001) kittyKeys.win32InputMode = true;
        else if (v === 2004) bracketedPasteRef.current = true;
        else if (v === 2031) colorSchemeReportRef.current = true;
      }
      return false;
    });
    const dispDecRst = term.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      for (let i = 0; i < params.length; i++) {
        const v = numParam(params[i], -1);
        if (v === 9001) kittyKeys.win32InputMode = false;
        else if (v === 2004) bracketedPasteRef.current = false;
        else if (v === 2031) colorSchemeReportRef.current = false;
      }
      return false;
    });
    const dispCsiWindowOps = term.parser.registerCsiHandler({ final: "t" }, (params) => {
      const p0 = numParam(params[0], -1);
      const p1 = numParam(params[1], 0);
      if (p0 === 14 && p1 !== 2) {
        refreshCachedCellSize(term);
        const [cw, ch] = currentDisplay(term).cell;
        void sendAutoInput(`\x1b[4;${Math.max(1, term.rows * ch)};${Math.max(1, term.cols * cw)}t`);
        return true;
      }
      if (p0 === 16) {
        refreshCachedCellSize(term);
        const [cw, ch] = currentDisplay(term).cell;
        void sendAutoInput(`\x1b[6;${ch};${cw}t`);
        return true;
      }
      if (p0 === 18) {
        void sendAutoInput(`\x1b[8;${term.rows};${term.cols}t`);
        return true;
      }
      return false;
    });
    const handleEraseDisplay = (ps: number) => {
      const curAlt = isAlt();
      const buf = term.buffer.active;
      if (ps === 2 || ps === 3) {
        invalidateInFlightAnchors();
      }
      // Kitty spec & libghostty-vt never erase Kitty graphics placements on partial CSI 0 J / 1 J or inside alt screen TUI redraws except explicit full CSI 2 J.
      const erasableKitty = kittyPlacementsRef.current.filter((p) => {
        if (ps === 2 || ps === 3) return true;
        return !curAlt && !p.alt && p.zIndex >= 0 && ps === 0 && buf.cursorY === 0 && buf.cursorX === 0;
      });
      const preservedKitty = kittyPlacementsRef.current.filter((p) => !erasableKitty.includes(p));
      const kp =
        erasableKitty.length > 0
          ? erasePlacementsInDisplay(
              erasableKitty,
              ps,
              buf.baseY,
              term.rows,
              buf.baseY + buf.cursorY,
              buf.cursorX,
              term.cols,
              curAlt,
            )
          : { kept: [], removed: [] };
      if (kp.removed.length > 0) {
        for (const r of kp.removed) r.endMarker?.dispose();
        kittyPlacementsRef.current = [...preservedKitty, ...kp.kept];
      }
      const mappedOsc = osc66Ref.current.map((r) => ({
        alt: r.alt,
        bufferY: r.bufferY,
        col: r.col,
        cols: r.widthCells,
        rows: 1,
        orig: r,
      }));
      const o66 = erasePlacementsInDisplay(
        mappedOsc,
        ps,
        buf.baseY,
        term.rows,
        buf.baseY + buf.cursorY,
        buf.cursorX,
        term.cols,
        curAlt,
      );
      if (o66.removed.length > 0) {
        for (const r of o66.removed) r.orig.marker?.dispose();
        osc66Ref.current = o66.kept.map((x) => x.orig);
      }
      if (!curAlt && (ps === 2 || ps === 3) && kittyVirtualDimsRef.current.size > 0) {
        clearKittyVirtualPlacementsForScreen(kittyVirtualDimsRef.current, false);
      }
      if (kp.removed.length > 0 || o66.removed.length > 0) {
        flushOverlaySoon();
      }
      return false;
    };

    const handleEraseLine = (ps: number, isEch: boolean) => {
      if (osc66Ref.current.length === 0) return false;
      const curAlt = isAlt();
      const buf = term.buffer.active;
      const eraseCount = isEch ? Math.max(1, ps || 1) : null;
      // Per Kitty specification, CSI K (EL) and CSI X (ECH) never delete Kitty graphics placements (including KgpOld z=-1 overlays).
      const mappedOsc = osc66Ref.current.map((r) => ({
        alt: r.alt,
        bufferY: r.bufferY,
        col: r.col,
        cols: r.widthCells,
        rows: 1,
        orig: r,
      }));
      const o66 = erasePlacementsInLine(
        mappedOsc,
        ps,
        buf.baseY + buf.cursorY,
        buf.cursorX,
        eraseCount,
        curAlt,
      );
      if (o66.removed.length > 0) {
        for (const r of o66.removed) r.orig.marker?.dispose();
        osc66Ref.current = o66.kept.map((x) => x.orig);
        flushOverlaySoon();
      }
      return false;
    };

    const dispCsiEd = term.parser.registerCsiHandler({ final: "J" }, (params) => handleEraseDisplay(numParam(params[0], 0)));
    const dispCsiDecEd = term.parser.registerCsiHandler({ prefix: "?", final: "J" }, (params) => handleEraseDisplay(numParam(params[0], 0)));
    const dispCsiEl = term.parser.registerCsiHandler({ final: "K" }, (params) => handleEraseLine(numParam(params[0], 0), false));
    const dispCsiDecEl = term.parser.registerCsiHandler({ prefix: "?", final: "K" }, (params) => handleEraseLine(numParam(params[0], 0), false));
    const dispCsiEch = term.parser.registerCsiHandler({ final: "X" }, (params) => handleEraseLine(Math.max(1, numParam(params[0], 1)), true));
    const dispDecStr = term.parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
      kittyKeys.reset();
      bracketedPasteRef.current = false;
      return false;
    });
    const dispResetKeys = term.parser.registerEscHandler({ final: "c" }, () => {
      kittyKeys.reset();
      bracketedPasteRef.current = false;
      clearAllTerminalOverlays(false);
      return false;
    });

    const dispLinkProvider = term.registerLinkProvider({
      provideLinks(bufferLineNumber, cb) {
        const detected = findTerminalLinksForBufferLine(term.buffer.active, bufferLineNumber, linkOrigin());
        if (!detected.length) {
          cb(undefined);
          return;
        }
        cb(
          detected.map((item) => ({
            range: item.range,
            text: item.text,
            decorations: { pointerCursor: false, underline: true },
            activate: (ev, text) => {
              if (ev.button !== 0 || !hasFileJumpModifier(ev) || term.hasSelection()) return;
              activateTerminalLink(text, ev.altKey || ev.shiftKey, item.range.start.y - 1);
            },
          })),
        );
      },
    });

    // Capture native macOS Edit->Copy (`Cmd+C`) DOM copy events when xterm holds a selection.
    const onDocumentCopy = (e: ClipboardEvent) => {
      if (!activeRef.current || !focusedRef.current || !term.hasSelection()) return;
      const domSel = window.getSelection();
      const domText = domSel?.toString() ?? "";
      if (domText && domSel?.anchorNode && !hostEl.contains(domSel.anchorNode)) return;
      const sel = term.getSelection();
      if (!sel) return;
      e.preventDefault();
      e.stopPropagation();
      const offloadLargeMac = sel.length >= 4_096 && isTauri() && detectPlatform() === "macos";
      if (offloadLargeMac || !e.clipboardData) {
        void copyToClipboard(sel);
      } else {
        e.clipboardData.setData("text/plain", sel);
      }
    };
    document.addEventListener("copy", onDocumentCopy, true);

    const copyCurrentSelection = () => {
      if (!term.hasSelection()) return;
      const sel = term.getSelection();
      if (sel) void copyToClipboard(sel);
    };

    // Bridge drag-to-select, double/triple-click, Shift-override, copy-on-select, and Ctrl/Cmd+Click links.
    let activeDragCleanup: (() => void) | null = null;
    let activeScrollbarCleanup: (() => void) | null = null;
    let lastMouseHoverLink = false;
    const onHostMouseMoveHover = (e: MouseEvent) => {
      if (!hasFileJumpModifier(e)) {
        if (lastMouseHoverLink) {
          lastMouseHoverLink = false;
          term.element?.classList.remove("xterm-cursor-pointer");
        }
        return;
      }
      const cell = resolvePointerCell(hostEl, term, e.clientX, e.clientY, false);
      const hasLink = Boolean(cell?.link);
      if (hasLink !== lastMouseHoverLink) {
        lastMouseHoverLink = hasLink;
        term.element?.classList.toggle("xterm-cursor-pointer", hasLink);
      }
    };
    const onModifierKeyUp = (e: KeyboardEvent) => {
      if ((e.key === "Control" || e.key === "Meta") && !hasFileJumpModifier(e) && lastMouseHoverLink) {
        lastMouseHoverLink = false;
        term.element?.classList.remove("xterm-cursor-pointer");
      }
    };
    const onHostMouseLeaveHover = () => {
      if (lastMouseHoverLink) {
        lastMouseHoverLink = false;
        term.element?.classList.remove("xterm-cursor-pointer");
      }
    };
    const onHostMouseDownCapture = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest(".scrollbar")) {
        wheelCtrl.cancelAnimation();
        scrollbarDraggingRef.current = true;
        const now = Date.now();
        userScrollUpUntilRef.current = now + 900;
        userScrollAdjustUntilRef.current = now + 900;
        activeScrollbarCleanup?.();
        let cleanupScrollbar = () => {};
        const finishScrollbarDrag = () => {
          cleanupScrollbar();
          scrollbarDraggingRef.current = false;
          userScrollAdjustUntilRef.current = Date.now() + 250;
        };
        cleanupScrollbar = () => {
          window.removeEventListener("mouseup", finishScrollbarDrag, true);
          window.removeEventListener("blur", finishScrollbarDrag, true);
          if (activeScrollbarCleanup === cleanupScrollbar) activeScrollbarCleanup = null;
        };
        activeScrollbarCleanup = cleanupScrollbar;
        window.addEventListener("mouseup", finishScrollbarDrag, true);
        window.addEventListener("blur", finishScrollbarDrag, true);
      }
      if (e.button === 0 && hasFileJumpModifier(e)) {
        const modCell = resolvePointerCell(hostEl, term, e.clientX, e.clientY, false);
        const modLink = modCell?.link;
        if (modLink) {
          e.stopPropagation();
          e.preventDefault();
          ctrlLinkConsumedAtRef.current = Date.now();
          focusTerminalWithoutScroll(term);
          const startX = e.clientX;
          const startY = e.clientY;
          const absRow = modCell?.absRow;
          const onModUp = (up: MouseEvent) => {
            window.removeEventListener("mouseup", onModUp, true);
            if (Math.hypot(up.clientX - startX, up.clientY - startY) < 5) {
              up.stopPropagation();
              up.preventDefault();
              activateTerminalLink(modLink, up.altKey || up.shiftKey, absRow);
            }
          };
          window.addEventListener("mouseup", onModUp, true);
          return;
        }
      }
      if (e.button !== 0 || e.ctrlKey || (IS_MAC && e.altKey)) return;
      if (term.modes.mouseTrackingMode === "none") {
        window.addEventListener("mouseup", () => queueMicrotask(copyCurrentSelection), { once: true });
        return;
      }
      const startCell = resolvePointerCell(hostEl, term, e.clientX, e.clientY, false);
      if (!startCell) return;

      const bypassTuiMouse = e.shiftKey;
      if (!isShellRef.current && e.detail >= 2) {
        e.stopPropagation();
        e.preventDefault();
        focusTerminalWithoutScroll(term);
        if (e.detail === 2) {
          const word = findWordSelectionAtCell(term.buffer.active, startCell.absRow, startCell.col, term.cols, linkOrigin());
          if (word) {
            term.select(word.col, word.row, word.length);
            copyCurrentSelection();
          }
        } else {
          term.selectLines(startCell.absRow, startCell.absRow);
          copyCurrentSelection();
        }
        return;
      } else if (bypassTuiMouse) {
        e.stopPropagation();
        e.preventDefault();
        focusTerminalWithoutScroll(term);
      }

      activeDragCleanup?.();
      const startX = e.clientX;
      const startY = e.clientY;
      let draggingSelection = false;

      const onWinMove = (mv: MouseEvent) => {
        if (!draggingSelection && Math.hypot(mv.clientX - startX, mv.clientY - startY) < 5) return;
        draggingSelection = true;
        mv.stopPropagation();
        mv.preventDefault();
        const cur = resolvePointerCell(hostEl, term, mv.clientX, mv.clientY, true);
        if (!cur) return;
        const startOffset = startCell.absRow * term.cols + startCell.col;
        const curOffset = cur.absRow * term.cols + cur.col;
        const from = Math.min(startOffset, curOffset);
        const to = Math.max(startOffset, curOffset);
        const col0 = from % term.cols;
        const row0 = Math.floor(from / term.cols);
        const len = Math.max(1, to - from + 1);
        term.select(col0, row0, len);
      };

      let cleanup: () => void = () => {};

      const finishDrag = (up: MouseEvent) => {
        cleanup();
        if (draggingSelection) {
          up.stopPropagation();
          up.preventDefault();
          copyCurrentSelection();
          return;
        }
        if (term.hasSelection()) {
          term.clearSelection();
        }
      };

      cleanup = () => {
        window.removeEventListener("mousemove", onWinMove, true);
        window.removeEventListener("mouseup", finishDrag, true);
        window.removeEventListener("blur", cleanup, true);
        if (activeDragCleanup === cleanup) activeDragCleanup = null;
      };

      activeDragCleanup = cleanup;
      window.addEventListener("mousemove", onWinMove, true);
      window.addEventListener("mouseup", finishDrag, true);
      window.addEventListener("blur", cleanup, true);
    };

    const onHostWheelCapture = (e: WheelEvent) => {
      // Only ctrlKey represents trackpad pinch-to-zoom; allow metaKey (Command) scrolling for Cmd+Click file jumps.
      if (e.ctrlKey) return;
      if (isAlt() || term.modes.mouseTrackingMode !== "none") return;
      if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      const now = Date.now();
      userScrollAdjustUntilRef.current = now + 900;
      if (e.deltaY < 0) {
        userScrollUpUntilRef.current = now + 900;
      } else {
        userScrollUpUntilRef.current = 0;
      }
      const res = wheelCtrl.handleNormalWheel(term, e, () => {
        const stepNow = Date.now();
        userScrollUpUntilRef.current = stepNow + 900;
        userScrollAdjustUntilRef.current = stepNow + 900;
      });
      if (res.handled) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const onHostWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      if (!isAlt() || term.modes.mouseTrackingMode !== "none") return;
      if (e.deltaY === 0 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      e.stopPropagation();
      const ticks = wheelCtrl.consumeAltWheelTicks(e, cellSizeRef.current[1]);
      if (ticks === 0) return;
      const appCursor = Boolean(
        (term.modes as { applicationCursorKeysMode?: boolean }).applicationCursorKeysMode,
      );
      const unit = ticks < 0 ? (appCursor ? "\x1bOA" : "\x1b[A") : appCursor ? "\x1bOB" : "\x1b[B";
      void sendInput(unit.repeat(Math.abs(ticks)), { preserveViewport: true });
    };

    hostEl.addEventListener("mousemove", onHostMouseMoveHover);
    hostEl.addEventListener("mouseleave", onHostMouseLeaveHover);
    hostEl.addEventListener("mousedown", onHostMouseDownCapture, true);
    hostEl.addEventListener("wheel", onHostWheelCapture, { capture: true, passive: false });
    hostEl.addEventListener("wheel", onHostWheel, { passive: false });
    window.addEventListener("keyup", onModifierKeyUp, true);

    const reclaimFocusAndSize = () => {
      if (!windowOwnsActivePane()) return;
      const localConnId = localConnRef.current;
      if (localConnId) void localTermFocus(localConnId, true);
      syncResize(term, true);
    };
    const textarea = term.textarea;
    const imeBridge = attachTerminalImeBridge(
      textarea,
      (data) => {
        void sendInput(data);
      },
      {
        onTelemetry: (ev, meta) => trackTerminalImeEvent(ev, meta),
      },
    );
    const compHelper = (
      term as unknown as { _core?: { _compositionHelper?: XtermCompositionHelperLike } }
    )._core?._compositionHelper;
    patchXtermCompositionHelper(compHelper, imeBridge);
    let pendingDeferredResetTimer: number | null = null;
    const flushSendingCompositionBeforeCustomSend = (shouldReset: boolean) => {
      if (pendingDeferredResetTimer !== null) {
        window.clearTimeout(pendingDeferredResetTimer);
        pendingDeferredResetTimer = null;
      }
      if (compHelper?._isSendingComposition) {
        compHelper._finalizeComposition?.(false);
      }
      if (shouldReset) {
        imeBridge.resetBuffer();
      }
    };
    const onHostCaptureScroll = () => {
      if (hostEl.scrollLeft !== 0) hostEl.scrollLeft = 0;
    };
    hostEl.addEventListener("scroll", onHostCaptureScroll, true);
    const onTermFocus = reclaimFocusAndSize;
    const onTermBlur = () => {
      const localConnId = localConnRef.current;
      if (localConnId) void localTermFocus(localConnId, false);
    };
    const onWindowFocus = () => {
      if (!activeRef.current || !focusedRef.current) return;
      const ae = document.activeElement;
      if (ae === textarea || (ae !== null && hostEl.contains(ae))) {
        reclaimFocusAndSize();
      }
    };
    textarea?.addEventListener("focus", onTermFocus);
    textarea?.addEventListener("blur", onTermBlur);
    window.addEventListener("focus", onWindowFocus);

    // Key handling: preserve global app shortcuts (⌘T/⌘W/⌘P/...), Herdr macOS keys, and Kitty CSI u.
    term.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      // Bare modifier presses/releases never emit PTY input; return false without preventDefault so
      // global modifier hints & Cmd+Click still fire while xterm skips _keyDown scrollToBottom and _keyUp focus.
      if (isTerminalBareModifierKey(e)) return false;
      if (e.type === "keyup") return true;
      if (isImeKeyEvent(e) || imeBridge.isComposing()) return true;
      if (compHelper?._isComposing) return true;
      if (e.type !== "keydown") {
        // Prevent xterm's CoreBrowserTerminal._keyPress from emitting a stray "\r" after modified Enter.
        if (
          (e.key === "Enter" && (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey)) ||
          encodeKittyKey(
            e,
            kittyKeys.current(isAlt()),
            kittyKeys.modifyOtherKeys,
            IS_MAC,
            kittyKeys.win32InputMode,
            isShellRef.current,
          ) !== null
        ) {
          e.preventDefault();
          return false;
        }
        return true;
      }
      const consume = () => {
        e.preventDefault();
        return false;
      };
      if (e.key === "PageUp") {
        const now = Date.now();
        userScrollUpUntilRef.current = now + 900;
        userScrollAdjustUntilRef.current = now + 900;
      }
      const modTabJump = (IS_MAC ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) && !e.altKey && !e.shiftKey && /^[1-9]$/.test(e.key);
      if (modTabJump) {
        return false;
      }
      const appShortcut = matchShortcut(e);
      if (appShortcut) {
        // On Windows/Linux keep bare Ctrl+<letter> in the terminal (shell EOF/kill/etc.); Ctrl+Shift/Alt and Ctrl+punctuation shortcuts bubble.
        if (IS_MAC || e.shiftKey || e.altKey || !/^[a-z]$/i.test(e.key)) {
          if (e.key === "Enter") e.preventDefault();
          return false;
        }
      }
      const shouldResetIme = shouldResetTerminalImeOnKeyDown(e);
      if (shouldResetIme) {
        if (compHelper?._isSendingComposition) {
          if (pendingDeferredResetTimer !== null) window.clearTimeout(pendingDeferredResetTimer);
          pendingDeferredResetTimer = window.setTimeout(() => {
            pendingDeferredResetTimer = null;
            if (alive && !compHelper._isSendingComposition && !imeBridge.isComposing()) {
              imeBridge.resetBuffer();
            }
          }, COMPOSITION_FINALIZE_DELAY_MS);
        } else {
          imeBridge.resetBuffer();
        }
      }

      if (IS_MAC && e.metaKey && !e.ctrlKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === "c") {
          if (term.hasSelection()) {
            void copyToClipboard(term.getSelection());
          }
          return consume();
        }
        if (lower === "v") {
          // Allow WebKit native paste event to fire into capture listener / xterm textarea once.
          return true;
        }
        if (lower === "a") {
          term.selectAll();
          return consume();
        }
        if (e.key === "=" || e.key === "+") {
          adjustFontSize("in");
          return consume();
        }
        if (e.key === "-") {
          adjustFontSize("out");
          return consume();
        }
        if (e.key === "0") {
          adjustFontSize("reset");
          return consume();
        }
        // macOS terminal line-navigation & erase matching herdr-app/defaults/keys.macos.json
        if (e.key === "ArrowLeft") {
          flushSendingCompositionBeforeCustomSend(shouldResetIme);
          void sendInput("\x01");
          return consume();
        }
        if (e.key === "ArrowRight") {
          flushSendingCompositionBeforeCustomSend(shouldResetIme);
          void sendInput("\x05");
          return consume();
        }
        if (e.key === "Backspace") {
          flushSendingCompositionBeforeCustomSend(shouldResetIme);
          void sendInput("\x15");
          return consume();
        }
        return consume();
      }

      if (IS_MAC && e.altKey && !e.metaKey && !e.ctrlKey) {
        if (e.key === "ArrowLeft") {
          flushSendingCompositionBeforeCustomSend(shouldResetIme);
          void sendInput("\x1bb");
          return consume();
        }
        if (e.key === "ArrowRight") {
          flushSendingCompositionBeforeCustomSend(shouldResetIme);
          void sendInput("\x1bf");
          return consume();
        }
        if (e.key === "Backspace") {
          flushSendingCompositionBeforeCustomSend(shouldResetIme);
          void sendInput("\x17");
          return consume();
        }
      }

      if (!IS_MAC && e.ctrlKey && !e.altKey && !e.metaKey) {
        const lower = e.key.toLowerCase();
        if (lower === "c" && term.hasSelection()) {
          void copyToClipboard(term.getSelection());
          return consume();
        }
        if (e.shiftKey && lower === "c") {
          if (term.hasSelection()) void copyToClipboard(term.getSelection());
          return consume();
        }
        if (lower === "v") return true;
        if (e.key === "=" || e.key === "+") {
          adjustFontSize("in");
          return consume();
        }
        if (e.key === "-") {
          adjustFontSize("out");
          return consume();
        }
        if (e.key === "0") {
          adjustFontSize("reset");
          return consume();
        }
      }

      const kFlags = kittyKeys.current(isAlt());
      const encoded = encodeKittyKey(
        e,
        kFlags,
        kittyKeys.modifyOtherKeys,
        IS_MAC,
        kittyKeys.win32InputMode,
        isShellRef.current,
      );
      if (encoded) {
        flushSendingCompositionBeforeCustomSend(shouldResetIme);
        void sendInput(encoded);
        return consume();
      }
      return true;
    });

    const dispData = term.onData((data) => {
      // Never forward xterm mouse-tracking escape sequences when the terminal surface is hidden
      // (e.g. while user is in Chat mode) or hover-motion SGR sequences (`ESC[<35;...M`) while
      // unfocused; leaked mouse bytes land in Claude Code's prompt and corrupt `/model` commands.
      if (isTerminalMouseReport(data)) {
        if (!activeRef.current) return;
        if (!focusedRef.current && /^(?:\x1b\[<35;[0-9;]+[Mm])+$/.test(data)) return;
        void sendInput(data, { preserveViewport: true });
        return;
      }
      if (isTerminalNonInputReport(data)) {
        if (!activeRef.current && data !== "\x1b[O") return;
        void sendInput(data, { preserveViewport: true });
        return;
      }
      imeBridge.handleXtermData(data);
    });

    // Kitty Graphics APC command state
    type KittyAnchor = {
      bufferY: number;
      col: number;
      alt: boolean;
      colReady: boolean;
      rowReady: boolean;
      invalidated?: boolean;
    };
    let chunkActive: { cmd: KittyGfxCommand; parts: string[]; anchor: KittyAnchor } | null = null;
    const inFlightAnchors = new Set<KittyAnchor>();
    invalidateInFlightAnchors = () => {
      for (const a of inFlightAnchors) a.invalidated = true;
      inFlightAnchors.clear();
      chunkActive = null;
    };
    const formatReplyTarget = (id: number | undefined, num: number | undefined): string => {
      const parts: string[] = [];
      if (id !== undefined) parts.push(`i=${id}`);
      if (num !== undefined) parts.push(`I=${num}`);
      return parts.join(",");
    };

    const captureAnchor = (): KittyAnchor => {
      const buf = term.buffer.active;
      return { bufferY: buf.baseY + buf.cursorY, col: buf.cursorX, alt: isAlt(), colReady: true, rowReady: true };
    };

    const pushPlacement = (
      asset: KittyImageAsset,
      cmd: KittyGfxCommand,
      anchor: KittyAnchor,
      cols: number,
      rows: number,
    ) => {
      if (anchor.invalidated) return;
      const placementId = cmd.placementId ?? 1;
      const buf = term.buffer.active;
      const rawMarker = !anchor.alt ? term.registerMarker(anchor.bufferY - (buf.baseY + buf.cursorY)) : undefined;
      const endMarker = rawMarker && rawMarker.line >= 0 ? rawMarker : undefined;
      if (rawMarker && !endMarker) rawMarker.dispose();
      const next: KittyPlacement = {
        key: `kp-${asset.id}-${placementId}-${placementSeqRef.current++}`,
        alt: anchor.alt,
        imageId: asset.id,
        ...(cmd.imageNumber !== undefined ? { imageNumber: cmd.imageNumber } : {}),
        placementId,
        bufferY: endMarker ? endMarker.line : anchor.bufferY,
        ...(endMarker ? { endMarker } : {}),
        col: anchor.col,
        cols,
        rows,
        zIndex: cmd.zIndex,
        explicitCols: cmd.cols,
        explicitRows: cmd.rows,
        cropX: cmd.cropX,
        cropY: cmd.cropY,
        cropW: cmd.cropW,
        cropH: cmd.cropH,
        cellOffsetX: cmd.cellOffsetX,
        cellOffsetY: cmd.cellOffsetY,
      };
      if (cmd.placementId !== undefined && cmd.placementId > 0) {
        const idx = kittyPlacementsRef.current.findIndex(
          (p) => p.alt === anchor.alt && p.imageId === asset.id && p.placementId === placementId,
        );
        if (idx >= 0) {
          kittyPlacementsRef.current[idx]!.endMarker?.dispose();
          next.key = kittyPlacementsRef.current[idx]!.key;
          kittyPlacementsRef.current[idx] = next;
          logger.debug("term", "term.kitty.place", { cols, rows, alt: anchor.alt, replaced: true });
          flushOverlaySoon();
          return;
        }
      }
      kittyPlacementsRef.current.push(next);
      if (kittyPlacementsRef.current.length > 200) {
        const trimmed = kittyPlacementsRef.current.splice(0, kittyPlacementsRef.current.length - 200);
        for (const t of trimmed) t.endMarker?.dispose();
      }
      logger.debug("term", "term.kitty.place", { cols, rows, alt: anchor.alt });
      flushOverlaySoon();
    };

    const storeKittyAsset = (imgId: number, asset: KittyImageAsset) => {
      const prev = kittyAssetsRef.current.get(imgId);
      if (prev && prev.url !== asset.url) revokeAssetUrl(prev.url);
      kittyAssetsRef.current.set(imgId, asset);
      if (kittyAssetsRef.current.size > 64) {
        const oldest = kittyAssetsRef.current.keys().next().value;
        if (oldest !== undefined) {
          const old = kittyAssetsRef.current.get(oldest);
          if (old) revokeAssetUrl(old.url);
          kittyAssetsRef.current.delete(oldest);
        }
      }
    };

    const resolvePlacementCells = (
      cmd: KittyGfxCommand,
      rawBytes?: Uint8Array,
      asset?: KittyImageAsset,
    ): { cols: number; rows: number; colsKnown: boolean; rowsKnown: boolean } => {
      const [cellW, cellH] = cellSizeRef.current;
      const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
      const cellPxW = Math.max(1, cellW * dpr);
      const cellPxH = Math.max(1, cellH * dpr);
      let pxW = cmd.width;
      let pxH = cmd.height;
      if ((!pxW || !pxH) && asset) {
        pxW = asset.width;
        pxH = asset.height;
      }
      if ((!pxW || !pxH) && rawBytes && cmd.format === 100 && !cmd.compression) {
        const png = parsePngDimensions(rawBytes);
        if (png) {
          pxW = png.width;
          pxH = png.height;
        }
      }
      const cropSx = Math.max(0, cmd.cropX ?? 0);
      const cropSy = Math.max(0, cmd.cropY ?? 0);
      if (cmd.cropW && cmd.cropW > 0) {
        pxW = pxW ? Math.min(cmd.cropW, Math.max(1, pxW - cropSx)) : cmd.cropW;
      } else if (pxW && cropSx > 0) {
        pxW = Math.max(1, pxW - cropSx);
      }
      if (cmd.cropH && cmd.cropH > 0) {
        pxH = pxH ? Math.min(cmd.cropH, Math.max(1, pxH - cropSy)) : cmd.cropH;
      } else if (pxH && cropSy > 0) {
        pxH = Math.max(1, pxH - cropSy);
      }
      const colsKnown = cmd.cols !== undefined || Boolean(pxW);
      const rowsKnown = cmd.rows !== undefined || Boolean(pxH);
      let cols: number;
      let rows: number;
      if (cmd.cols !== undefined && cmd.rows !== undefined) {
        cols = cmd.cols;
        rows = cmd.rows;
      } else if (cmd.cols !== undefined && pxW && pxH) {
        cols = cmd.cols;
        rows = Math.max(1, Math.round((cmd.cols * cellPxW * pxH) / (pxW * cellPxH)));
      } else if (cmd.rows !== undefined && pxW && pxH) {
        rows = cmd.rows;
        cols = Math.max(1, Math.round((cmd.rows * cellPxH * pxW) / (pxH * cellPxW)));
      } else {
        cols = cmd.cols ?? (pxW ? Math.max(1, Math.ceil(pxW / cellPxW)) : 1);
        rows = cmd.rows ?? (pxH ? Math.max(1, Math.ceil(pxH / cellPxH)) : 1);
      }
      return { cols, rows, colsKnown, rowsKnown };
    };

    // PTY Stream: prefer direct `hc connect` for local mac/pc hc terminals, with Relay fallback.
    const writeSegmented = (rawText: string) => {
      if (!imageAddonLoaded && (rawText.includes("\x1bP") || rawText.includes("\x1b]1337;File="))) {
        ensureImageAddonLoaded();
      }
      const segments = splitter.push(rawText);
      for (const seg of segments) {
        if (seg.kind === "vt") {
          const rewritten = placeholderRewriter.push(seg.data);
          if (rewritten) term.write(rewritten);
          continue;
        }
        const flushed = placeholderRewriter.flush();
        if (flushed) term.write(flushed);

        const cmd = parseKittyGfxCommand(seg.raw);
        if (cmd.action === "d") {
          term.write("", () => {
            const buf = term.buffer.active;
            const curAlt = buf === term.buffer.alternate;
            const rawD = cmd.deleteWhat || "a";
            const d = rawD.toLowerCase();
            const res = deleteKittyPlacementsScoped(
              kittyPlacementsRef.current,
              curAlt,
              cmd,
              buf.cursorX,
              buf.baseY + buf.cursorY,
              buf.baseY,
            );
            for (const r of res.removed) r.endMarker?.dispose();
            kittyPlacementsRef.current = res.placements;
            if (res.removed.length > 0) {
              logger.debug("term", "term.kitty.delete", { count: res.removed.length, alt: curAlt });
            }

            let evictedVirtualIds: number[] = [];
            if (res.clearedActiveAll) {
              if (rawD === "A") {
                const vIds = new Set<number>();
                for (const key of kittyVirtualDimsRef.current.keys()) {
                  const id = Number.parseInt(key.split(":")[0] ?? "", 10);
                  if (Number.isFinite(id)) vIds.add(id);
                }
                evictedVirtualIds = Array.from(vIds);
              }
              clearKittyVirtualPlacementsForScreen(kittyVirtualDimsRef.current, curAlt);
            } else if ((d === "i" || d === "p") && cmd.id !== undefined) {
              deleteKittyVirtualPlacements(kittyVirtualDimsRef.current, cmd.id, cmd.placementId, curAlt);
              if (rawD === "I" && cmd.placementId === undefined) {
                evictedVirtualIds = [cmd.id];
              }
            } else if (d === "n" && cmd.imageNumber !== undefined) {
              const targetId = imageNumberToId.get(cmd.imageNumber);
              if (targetId !== undefined) {
                deleteKittyVirtualPlacements(kittyVirtualDimsRef.current, targetId, cmd.placementId, curAlt);
                if (rawD === "N" && cmd.placementId === undefined) {
                  evictedVirtualIds = [targetId];
                }
              }
            }

            const stillReferencedIds = new Set<number>(res.placements.map((p) => p.imageId));
            for (const key of kittyVirtualDimsRef.current.keys()) {
              const id = Number.parseInt(key.split(":")[0] ?? "", 10);
              if (Number.isFinite(id)) stillReferencedIds.add(id);
            }
            const evictIds = new Set([...res.evictAssetIds, ...evictedVirtualIds]);
            for (const id of evictIds) {
              if (stillReferencedIds.has(id)) continue;
              const prev = kittyAssetsRef.current.get(id);
              if (prev) revokeAssetUrl(prev.url);
              kittyAssetsRef.current.delete(id);
              kittyDimsByIdRef.current.delete(id);
              for (const [num, mapped] of imageNumberToId) {
                if (mapped === id) imageNumberToId.delete(num);
              }
              if (lastUnnumberedImgId === id) lastUnnumberedImgId = null;
            }
            flushOverlaySoon();
          });
          continue;
        }

        if (cmd.action === "p") {
          const targetId =
            cmd.id ??
            (cmd.imageNumber !== undefined ? imageNumberToId.get(cmd.imageNumber) : lastUnnumberedImgId ?? undefined);
          if (targetId === undefined) continue;
          const asset = kittyAssetsRef.current.get(targetId);
          const pendingAsset = !asset ? pendingKittyAssets.get(targetId) : undefined;
          const known = kittyDimsByIdRef.current.get(targetId);
          const resolved = asset ? resolvePlacementCells(cmd, undefined, asset) : null;
          const cols = cmd.cols ?? resolved?.cols ?? known?.cols ?? 1;
          const rows = cmd.rows ?? resolved?.rows ?? known?.rows ?? 1;
          const replyPlaceOk = () => {
            if (cmd.quiet === 0) {
              const tgt = formatReplyTarget(cmd.id, cmd.imageNumber);
              if (tgt) void sendAutoInput(`\x1b_G${tgt};OK\x1b\\`);
            }
          };
          if (!shouldCreateCursorPlacement(cmd)) {
            const vAnchor: KittyAnchor = { bufferY: 0, col: 0, alt: false, colReady: true, rowReady: true };
            inFlightAnchors.add(vAnchor);
            const commitVirtualPlace = (loadedAsset?: KittyImageAsset) => {
              inFlightAnchors.delete(vAnchor);
              if (vAnchor.invalidated || termRef.current !== term) return;
              const dims = loadedAsset ? resolvePlacementCells(cmd, undefined, loadedAsset) : null;
              registerKittyVirtualPlacement(
                kittyVirtualDimsRef.current,
                targetId,
                cmd.placementId,
                cmd.cols ?? dims?.cols ?? known?.cols ?? 1,
                cmd.rows ?? dims?.rows ?? known?.rows ?? 1,
                cmd.zIndex,
                isAlt(),
              );
              flushOverlaySoon();
              replyPlaceOk();
            };
            if (asset) {
              term.write("", () => commitVirtualPlace(asset));
            } else if (pendingAsset) {
              void pendingAsset.then((loaded) => {
                if (!loaded || vAnchor.invalidated || termRef.current !== term) {
                  inFlightAnchors.delete(vAnchor);
                  return;
                }
                term.write("", () => commitVirtualPlace(loaded));
              });
            } else {
              inFlightAnchors.delete(vAnchor);
            }
            continue;
          }
          const anchor: KittyAnchor = { bufferY: 0, col: 0, alt: false, colReady: false, rowReady: false };
          inFlightAnchors.add(anchor);
          const finishPlacementAsync = (targetAsset: KittyImageAsset, useCols: number, useRows: number) => {
            inFlightAnchors.delete(anchor);
            if (anchor.invalidated || termRef.current !== term) return;
            pushPlacement(targetAsset, { ...cmd, id: targetId }, anchor, useCols, useRows);
            replyPlaceOk();
          };
          term.write("", () => {
            if (anchor.invalidated) return;
            const a = captureAnchor();
            anchor.col = a.col;
            anchor.bufferY = a.bufferY;
            anchor.alt = a.alt;
            anchor.colReady = true;
            anchor.rowReady = true;
          });
          if (cmd.cursorMovement === 0) {
            const linesDown = Math.max(0, rows - 1);
            if (linesDown > 0) {
              anchor.rowReady = false;
              term.write("\n".repeat(linesDown));
              term.write("", () => {
                if (anchor.invalidated) return;
                const buf = term.buffer.active;
                anchor.bufferY = Math.max(0, buf.baseY + buf.cursorY - linesDown);
                anchor.rowReady = true;
              });
            }
            if (cols > 0) term.write(`\x1b[${cols}C`);
          }
          if (asset) {
            term.write("", () => {
              finishPlacementAsync(asset, cols, rows);
            });
          } else if (pendingAsset) {
            void pendingAsset.then((loaded) => {
              if (!loaded || anchor.invalidated || termRef.current !== term) {
                inFlightAnchors.delete(anchor);
                return;
              }
              const dims = resolvePlacementCells(cmd, undefined, loaded);
              const useCols = cmd.cols ?? dims.cols ?? known?.cols ?? 1;
              const useRows = cmd.rows ?? dims.rows ?? known?.rows ?? 1;
              if (anchor.colReady && anchor.rowReady) {
                finishPlacementAsync(loaded, useCols, useRows);
              } else {
                term.write("", () => {
                  finishPlacementAsync(loaded, useCols, useRows);
                });
              }
            });
          } else {
            inFlightAnchors.delete(anchor);
          }
          continue;
        }

        if (cmd.more) {
          if (!chunkActive) {
            const anchor: KittyAnchor = { bufferY: 0, col: 0, alt: false, colReady: !shouldCreateCursorPlacement(cmd), rowReady: true };
            inFlightAnchors.add(anchor);
            chunkActive = { cmd, parts: [cmd.payload], anchor };
            if (shouldCreateCursorPlacement(cmd)) {
              term.write("", () => {
                if (anchor.invalidated) return;
                const a = captureAnchor();
                anchor.col = a.col;
                anchor.bufferY = a.bufferY;
                anchor.alt = a.alt;
                anchor.colReady = true;
              });
            }
          } else {
            chunkActive.parts.push(cmd.payload);
          }
          continue;
        }

        const state = chunkActive;
        const firstCmd = state ? state.cmd : cmd;
        const fullB64 = state ? [...state.parts, cmd.payload].join("") : cmd.payload;
        chunkActive = null;

        if (firstCmd.action === "q") {
          if (firstCmd.quiet === 0) {
            const tgt = formatReplyTarget(firstCmd.id, firstCmd.imageNumber);
            if (tgt) void sendAutoInput(`\x1b_G${tgt};OK\x1b\\`);
          }
          continue;
        }

        const memRef = !firstCmd.compression && fullB64 ? parsePocketMemPayload(fullB64) : null;
        const isFileMedium = firstCmd.medium === "f" || firstCmd.medium === "t";
        const canReadLocalFile =
          Boolean(localConnRef.current) ||
          (native.available() && (localHostIdStore.get() === null || localHostIdStore.get() === agent.deviceId));
        if (!memRef && ((firstCmd.medium !== "d" && !(isFileMedium && canReadLocalFile)) || !fullB64)) {
          if (firstCmd.quiet < 2) {
            const tgt = formatReplyTarget(firstCmd.id, firstCmd.imageNumber);
            if (tgt) void sendAutoInput(`\x1b_G${tgt};ENOENT:unsupported\x1b\\`);
          }
          continue;
        }

        const imgId = firstCmd.id ?? nextImgId++;
        if (firstCmd.id === undefined) lastUnnumberedImgId = imgId;
        if (firstCmd.imageNumber !== undefined) imageNumberToId.set(firstCmd.imageNumber, imgId);
        let payloadBytes: Uint8Array | null = null;
        if (!memRef) {
          try {
            payloadBytes = decodeBase64Bytes(fullB64);
          } catch {
            continue;
          }
        }

        const dimCmd =
          memRef && memRef.width > 0 && memRef.height > 0 && (!firstCmd.width || !firstCmd.height)
            ? { ...firstCmd, width: memRef.width, height: memRef.height }
            : firstCmd;
        const syncDims =
          !memRef && firstCmd.medium === "d" && payloadBytes
            ? resolvePlacementCells(dimCmd, payloadBytes)
            : resolvePlacementCells(dimCmd);
        kittyDimsByIdRef.current.set(imgId, { cols: syncDims.cols, rows: syncDims.rows });
        const anchor: KittyAnchor = state
          ? state.anchor
          : { bufferY: 0, col: 0, alt: false, colReady: !shouldCreateCursorPlacement(firstCmd), rowReady: true };
        inFlightAnchors.add(anchor);
        if (!state && shouldCreateCursorPlacement(firstCmd)) {
          term.write("", () => {
            if (anchor.invalidated) return;
            const a = captureAnchor();
            anchor.col = a.col;
            anchor.bufferY = a.bufferY;
            anchor.alt = a.alt;
            anchor.colReady = true;
          });
        }

        // Reserve rows & cursor advance synchronously inside writeSegmented so subsequent
        // cursor-up sequences (e.g. fastfetch `\x1b[28A\x1b[57C`) run after row reservation.
        let reservedInline = false;
        if (shouldCreateCursorPlacement(firstCmd) && firstCmd.action === "T" && firstCmd.cursorMovement === 0 && syncDims.rowsKnown) {
          const linesDown = Math.max(0, syncDims.rows - 1);
          if (linesDown > 0) {
            anchor.rowReady = false;
            term.write("\n".repeat(linesDown));
            term.write("", () => {
              if (anchor.invalidated) return;
              const buf = term.buffer.active;
              anchor.bufferY = Math.max(0, buf.baseY + buf.cursorY - linesDown);
              anchor.rowReady = true;
            });
          }
          if (syncDims.colsKnown && syncDims.cols > 0) {
            term.write(`\x1b[${syncDims.cols}C`);
          }
          reservedInline = syncDims.colsKnown;
        }

        // Queue commit through term.write("", ...) so FIFO ordering with any earlier `a=d` callback is strictly preserved.
        const finishAsset = (asset: KittyImageAsset) => {
          if (anchor.invalidated || termRef.current !== term) {
            inFlightAnchors.delete(anchor);
            return;
          }
          const commit = () => {
            inFlightAnchors.delete(anchor);
            if (anchor.invalidated || termRef.current !== term) return;
            storeKittyAsset(imgId, asset);
            if (firstCmd.id === undefined) lastUnnumberedImgId = imgId;
            if (firstCmd.imageNumber !== undefined) imageNumberToId.set(firstCmd.imageNumber, imgId);
            const finalDims =
              firstCmd.cols && firstCmd.rows
                ? { cols: syncDims.cols, rows: syncDims.rows }
                : resolvePlacementCells(firstCmd, undefined, asset);
            kittyDimsByIdRef.current.set(imgId, { cols: finalDims.cols, rows: finalDims.rows });
            if (firstCmd.action === "T") {
              if (shouldCreateCursorPlacement(firstCmd)) {
                if (!reservedInline && firstCmd.cursorMovement === 0) {
                  if (!syncDims.rowsKnown) {
                    const linesDown = Math.max(0, finalDims.rows - 1);
                    if (linesDown > 0) term.write("\n".repeat(linesDown));
                  }
                  if (finalDims.cols > 0) term.write(`\x1b[${finalDims.cols}C`);
                }
                pushPlacement(asset, firstCmd, anchor, finalDims.cols, finalDims.rows);
              } else {
                registerKittyVirtualPlacement(
                  kittyVirtualDimsRef.current,
                  imgId,
                  firstCmd.placementId,
                  finalDims.cols,
                  finalDims.rows,
                  firstCmd.zIndex,
                  isAlt(),
                );
                flushOverlaySoon();
              }
            } else if (kittyVirtualDimsRef.current.size > 0) {
              flushOverlaySoon();
            }
            if (firstCmd.quiet === 0) {
              const tgt = formatReplyTarget(firstCmd.id, firstCmd.imageNumber);
              if (tgt) void sendAutoInput(`\x1b_G${tgt};OK\x1b\\`);
            }
          };
          term.write("", commit);
        };

        // Zero-copy Rust memory cache path (`pocket-mem:<id>/<W>x<H>`): <1ms synchronous handoff.
        if (memRef) {
          const w = memRef.width || firstCmd.width || 0;
          const h = memRef.height || firstCmd.height || 0;
          finishAsset({
            id: imgId,
            url: pocketTermImageUrl(memRef.id, IS_WINDOWS),
            width: w || 64,
            height: h || 64,
            needsMeasure: w <= 0 || h <= 0,
          });
          continue;
        }

        // Fast synchronous paths for `t=d` without zlib: PNG header parse or uncompressed BMP v4 wrapper.
        const rawDataFull = payloadBytes!;
        const sliceOff = firstCmd.dataOffset ?? 0;
        const rawData =
          sliceOff > 0 || firstCmd.dataSize !== undefined
            ? rawDataFull.subarray(
                sliceOff,
                firstCmd.dataSize !== undefined ? sliceOff + firstCmd.dataSize : undefined,
              )
            : rawDataFull;
        if (firstCmd.medium === "d" && !firstCmd.compression) {
          if (firstCmd.format === 100) {
            const pngDims = parsePngDimensions(rawData);
            const width = pngDims?.width ?? firstCmd.width;
            const height = pngDims?.height ?? firstCmd.height;
            if (width && height) {
              const copy = rawData.buffer.slice(
                rawData.byteOffset,
                rawData.byteOffset + rawData.byteLength,
              ) as ArrayBuffer;
              const url = URL.createObjectURL(new Blob([copy], { type: sniffImageMime(rawData) }));
              finishAsset({ id: imgId, url, width, height });
              continue;
            }
          } else if (firstCmd.format === 32 || firstCmd.format === 24) {
            const width = firstCmd.width ?? 0;
            const height = firstCmd.height ?? 0;
            const url = buildBmpBlobUrl(width, height, rawData, firstCmd.format === 24 ? 24 : 32);
            if (url) {
              finishAsset({ id: imgId, url, width, height });
              continue;
            }
          }
        }

        const assetPromise: Promise<KittyImageAsset | null> =
          firstCmd.medium === "d"
            ? decodeKittyAsset(firstCmd, rawData, imgId)
            : (() => {
                const decodedPath = utf8Decode(rawData).trim();
                if (firstCmd.format === 100) {
                  return localTermStatImage(decodedPath, firstCmd.medium === "t").then((stat) => {
                    if (!stat) return null;
                    const url = native.localFileStreamUrl(stat.urlPath);
                    if (!url) return null;
                    const measuredW = stat.width || firstCmd.width || 0;
                    const measuredH = stat.height || firstCmd.height || 0;
                    const needsMeasure = (!measuredW || !measuredH) && (!firstCmd.cols || !firstCmd.rows);
                    return {
                      id: imgId,
                      url,
                      width: measuredW || 64,
                      height: measuredH || 64,
                      needsMeasure,
                    };
                  });
                }
                return native
                  .localTermReadImage(decodedPath)
                  .then((buf) => (buf ? decodeKittyAsset(firstCmd, new Uint8Array(buf), imgId) : null));
              })();

        pendingKittyAssets.set(imgId, assetPromise);
        void assetPromise.then((asset) => {
          if (pendingKittyAssets.get(imgId) === assetPromise) {
            pendingKittyAssets.delete(imgId);
          }
          if (asset) finishAsset(asset);
          else inFlightAnchors.delete(anchor);
        });
      }
    };

    const writeFallbackScreen = (lines: string[]) => {
      if (sawRaw) return;
      fallbackLines = lines;
      term.write(formatFallbackScreenWrite(lines), () => {
        if (!alive || termRef.current !== term) return;
        if (!initialReadyDone || wasAtBottomRef.current) {
          wasAtBottomRef.current = true;
          savedOffsetFromBottomRef.current = 0;
          userScrollUpUntilRef.current = 0;
          userScrollAdjustUntilRef.current = 0;
          if (activeRef.current) {
            wakeTerminalRendererImmediate(term);
          }
          pendingViewportSyncRef.current = !snapTerminalViewportImmediate(term, true, 0);
          if (activeRef.current) {
            paintTerminalViewportImmediate(term);
          }
          if (!initialReadyDone) markHostReady("fallback");
        }
        if (activeRef.current && (typeof document === "undefined" || !document.hidden)) {
          paintOverlays();
        }
      });
    };

    let unsubRelay: (() => void) | null = null;
    let relayFallback: RelayFallbackController | null = null;
    let unsubLocalClose: (() => void) | null = null;
    let unsubLocalSize: (() => void) | null = null;
    let activeLocalConnId: string | null = null;
    let attachGen = 0;

    let flushMicroQueued = false;
    let flushTimer = 0;
    let pendingByteCount = 0;
    let sawAnyOutput = false;
    let syncHoldDeadline = 0;
    let initialBurstStartAt = 0;
    let initialRevealQueued = false;
    let pendingResetBeforeRawFlush = false;
    let reclaimAfterInitialRaw = false;
    const INPUT_FAST_MS = 200;
    const FLUSH_BYTE_CAP = 512 * 1024;
    const HIDDEN_PENDING_CAP = 256 * 1024;
    const HIDDEN_OUTPUT_CLOCK_MS = 500;
    const SYNC_HOLD_MAX_MS = 32;
    const INITIAL_BURST_MAX_MS = 80;

    const flushPendingBytes = () => {
      flushMicroQueued = false;
      syncHoldDeadline = 0;
      if (flushTimer) {
        window.clearTimeout(flushTimer);
        flushTimer = 0;
      }
      if (flushRaf) {
        cancelAnimationFrame(flushRaf);
        flushRaf = 0;
      }
      if (!pendingBytes.length) return;
      let merged: Uint8Array;
      if (pendingBytes.length === 1) {
        merged = pendingBytes[0]!;
      } else {
        merged = new Uint8Array(pendingByteCount);
        let off = 0;
        for (const chunk of pendingBytes) {
          merged.set(chunk, off);
          off += chunk.length;
        }
      }
      pendingBytes = [];
      pendingByteCount = 0;
      syncOutputTracker.reset();
      if (alive) {
        const needsInitialReveal = !initialReadyDone;
        const decodedText = textDecoder.decode(merged);
        const hasScreenClearOrAlt = /\x1b\[(?:2|3)J|\x1b\[\?1049[hl]|\x1bc/.test(decodedText);
        const resetForRaw = pendingResetBeforeRawFlush && (!shouldDeferReplayReset(decodedText) || hasScreenClearOrAlt);
        const doReclaimAfterRaw = reclaimAfterInitialRaw;
        if (resetForRaw && initialReadyDone && activeRef.current && webglRef.current) backing.paint(webglRef.current, 0, term.rows - 1, true);
        const closeBarrier = resetForRaw ? replay.begin(initialReadyDone && activeRef.current) : null;
        const anchor = resetForRaw && initialReadyDone && !wasAtBottomRef.current ? savedOffsetFromBottomRef.current : 0;
        if (resetForRaw) { pendingResetBeforeRawFlush = false; textDecoder = createRotatingUtf8StreamDecoder(); splitter.reset(); placeholderRewriter.reset(); }
        if (doReclaimAfterRaw) reclaimAfterInitialRaw = false;
        writeSegmented(decodedText);
        if ((needsInitialReveal && !initialRevealQueued) || resetForRaw || doReclaimAfterRaw) {
          if (needsInitialReveal) initialRevealQueued = true;
          term.write("", () => {
            if (needsInitialReveal) initialRevealQueued = false;
            if (!alive || termRef.current !== term) return;
            closeBarrier?.();
            wasAtBottomRef.current = !anchor;
            savedOffsetFromBottomRef.current = anchor;
            if (!anchor) userScrollUpUntilRef.current = userScrollAdjustUntilRef.current = 0;
            if (activeRef.current) {
              wakeTerminalRendererImmediate(term);
            }
            pendingViewportSyncRef.current = !snapTerminalViewportImmediate(term, !anchor, anchor);
            if (activeRef.current) {
              paintTerminalViewportImmediate(term);
            }
            if (!initialReadyDone) markHostReady(activeLocalConnId ? "local" : "relay");
            if (doReclaimAfterRaw && (paneOwnsFocus() || windowOwnsActivePane())) {
              externalSizeOverrideRef.current = false;
              syncResize(term, true);
            }
            if (activeRef.current && (typeof document === "undefined" || !document.hidden)) {
              paintOverlays();
            }
          });
        }
      }
    };

    const queueRawBytes = (bytes: Uint8Array) => {
      if (!bytes.length) return;
      pendingBytes.push(bytes);
      pendingByteCount += bytes.length;
      const hasOpenSyncOutput = syncOutputTracker.feed(bytes);
      if (!activeRef.current && pendingByteCount > HIDDEN_PENDING_CAP) {
        // Never drop head VT chunks (e.g. ?1049h or initial screen draw) on hidden tabs;
        // xterm's RenderService is paused while hidden, so flushing parses full VT state without painting.
        sawAnyOutput = true;
        flushPendingBytes();
        return;
      }
      const nowMs = typeof performance !== "undefined" ? performance.now() : Date.now();
      const hitCap = pendingByteCount >= FLUSH_BYTE_CAP;

      // Batch initial history bursts silently while data-ready="false" so xterm jumps
      // straight to the latest progress instead of replaying top-to-bottom on switch.
      if (!initialReadyDone) {
        if (!initialBurstStartAt) initialBurstStartAt = nowMs;
        const burstElapsed = nowMs - initialBurstStartAt;
        if (initialAttachPending && burstElapsed >= 120) {
          initialAttachPending = false;
        }
        const maxRemain = Math.max(0, INITIAL_BURST_MAX_MS - burstElapsed);
        if (!hitCap && (initialAttachPending || maxRemain > 2)) {
          if (flushRaf) {
            cancelAnimationFrame(flushRaf);
            flushRaf = 0;
          }
          if (!initialAttachPending && flushTimer) {
            return;
          }
          if (flushTimer) window.clearTimeout(flushTimer);
          const quietMs = initialAttachPending
            ? 40
            : hasOpenSyncOutput
              ? 24
              : activeLocalConnId
                ? 4
                : 18;
          flushTimer = window.setTimeout(
            flushPendingBytes,
            Math.min(quietMs, Math.max(4, Math.ceil(maxRemain))),
          );
          return;
        }
        sawAnyOutput = true;
        if (flushTimer) {
          window.clearTimeout(flushTimer);
          flushTimer = 0;
        }
        if (flushRaf) {
          cancelAnimationFrame(flushRaf);
          flushRaf = 0;
        }
        if (!flushMicroQueued) {
          flushMicroQueued = true;
          queueMicrotask(() => {
            if (flushMicroQueued) flushPendingBytes();
          });
        }
        return;
      }

      // DEC ?2026 synchronized output: hold briefly (<= 32ms) so full-screen TUI / SIGWINCH
      // redraws commit atomically on a single VSync frame without mid-frame blanking or tearing.
      if (!hitCap && hasOpenSyncOutput) {
        if (!syncHoldDeadline) syncHoldDeadline = nowMs + SYNC_HOLD_MAX_MS;
        const remainMs = syncHoldDeadline - nowMs;
        if (remainMs > 2) {
          if (flushRaf) {
            cancelAnimationFrame(flushRaf);
            flushRaf = 0;
          }
          if (!flushTimer) {
            flushTimer = window.setTimeout(flushPendingBytes, Math.min(SYNC_HOLD_MAX_MS, Math.ceil(remainMs)));
          }
          return;
        }
      }
      syncHoldDeadline = 0;

      const fastEcho =
        !sawAnyOutput ||
        (nowMs - lastInputAtRef.current < INPUT_FAST_MS && lastInputLenRef.current <= 4) ||
        hitCap;
      sawAnyOutput = true;
      if (fastEcho) {
        if (flushTimer) {
          window.clearTimeout(flushTimer);
          flushTimer = 0;
        }
        if (flushRaf) {
          cancelAnimationFrame(flushRaf);
          flushRaf = 0;
        }
        if (!flushMicroQueued) {
          flushMicroQueued = true;
          queueMicrotask(() => {
            if (flushMicroQueued) flushPendingBytes();
          });
        }
        return;
      }
      const isVisible =
        activeRef.current &&
        (typeof document === "undefined" || document.visibilityState === "visible");
      if (isVisible && typeof requestAnimationFrame === "function") {
        if (flushTimer) {
          window.clearTimeout(flushTimer);
          flushTimer = 0;
        }
        if (!flushMicroQueued && !flushRaf) {
          flushRaf = requestAnimationFrame(() => {
            flushRaf = 0;
            flushPendingBytes();
          });
        }
        return;
      }
      if (!flushMicroQueued && !flushTimer) {
        flushTimer = window.setTimeout(flushPendingBytes, HIDDEN_OUTPUT_CLOCK_MS);
      }
    };

    const waitLayoutAndFonts = async () => {
      if (hostEl.clientWidth > 0 && hostEl.clientHeight > 0 && (fontCatalogStore.get() !== null || !termCfg.fontFamily)) {
        fitIfNeeded(false);
        return;
      }
      if (hostEl.clientWidth <= 0 || hostEl.clientHeight <= 0) {
        await new Promise<void>((r) => {
          requestAnimationFrame(() => r());
        });
      }
      if (!alive) return;
      await Promise.race([
        ensureFontCatalog()
          .then(() => ensureTerminalFontLoaded(termCfg.fontFamily, termCfg.fontWeight >= 600))
          .catch(() => {}),
        new Promise<void>((r) => {
          window.setTimeout(r, LOCAL_FONT_WAIT_MS);
        }),
      ]);
      if (!alive || termRef.current !== term) return;
      fitIfNeeded(false);
    };

    let lastRawSeq: number | null = null;
    let pendingRelayOnActivate = false;
    let pendingRelayFallbackOnActivate = false;
    const armRelayFallback = () => {
      relayFallback?.dispose();
      relayFallback = createRelayFallbackController({
        isAlive: () => alive && activeRef.current,
        hasSawRaw: () => sawRaw,
        readScreen: () => rpcCall(agent.deviceId, "terminal.read", { agent: agent.key, lines: 200 }),
        onFallbackReadStart: () => {
          initialAttachPending = false;
        },
        onFallbackScreen: (res) => {
          writeFallbackScreen((res.ansi || res.text || "").split("\n"));
        },
        onFallbackReadError: () => {
          if (alive && !initialReadyDone) markHostReady("fallback");
        },
        onRawModeConfirmed: () => {
          initialAttachPending = false;
        },
        setTimeoutFn: (fn, ms) => window.setTimeout(fn, ms) as unknown as ReturnType<typeof setTimeout>,
        clearTimeoutFn: (id) => window.clearTimeout(id as unknown as number),
      });
      relayFallback.start();
    };
    const startRelayStream = () => {
      if (!alive || unsubRelay || agent.key.includes("/pending:")) return;
      if (!activeRef.current) {
        pendingRelayOnActivate = true;
        return;
      }
      pendingRelayOnActivate = false;
      pendingRelayFallbackOnActivate = false;
      lastRawSeq = null;
      if (!initialReadyDone) {
        initialAttachPending = true;
      }
      if (!initialReadyDone && !hostReadyFallback) {
        hostReadyFallback = window.setTimeout(() => markHostReady("relay"), RELAY_HOST_READY_FALLBACK_MS);
      }
      armRelayFallback();
      relayActiveRef.current = true;
      unsubRelay = subscribeStream(
        agent.deviceId,
        "terminal",
        {
          agent: agent.key,
          raw: true,
          cols: term.cols,
          rows: term.rows,
          history: 600,
          display: currentDisplay(term),
        },
        (ev) => {
          if (!alive || !ev) return;
          if (ev.kind === "terminal_data" && typeof ev.data === "string") {
            if (typeof ev.seq === "number") {
              if (isRawTerminalSeqOutOfOrder(lastRawSeq, ev.seq)) {
                logger.warn("term", `terminal_data seq gap/out-of-order (${lastRawSeq} -> ${ev.seq}); triggering full resync`);
                if (unsubRelay) {
                  const oldUnsub = unsubRelay;
                  unsubRelay = null;
                  oldUnsub();
                }
                sawRaw = false;
                lastRawSeq = null;
                pendingBytes = [];
                pendingByteCount = 0;
                syncOutputTracker.reset();
                pendingResetBeforeRawFlush = true;
                startRelayStream();
                return;
              }
              lastRawSeq = ev.seq;
            }
            let decoded: Uint8Array;
            try {
              decoded = decodeBase64Bytes(ev.data);
            } catch {
              return;
            }
            if (decoded.byteLength === 0) return;
            relayFallback?.onRawBytes();
            const evCols = typeof ev.cols === "number" && ev.cols >= 20 ? ev.cols : 0;
            const evRows = typeof ev.rows === "number" && ev.rows >= 5 ? ev.rows : 0;
            const wasFirstRaw = !sawRaw;
            if (wasFirstRaw) {
              sawRaw = true;
              completeCmdTFirstPaint(agent.key);
              if (fallbackLines.length) {
                pendingResetBeforeRawFlush = true;
                initialBurstStartAt = 0;
                initialRevealQueued = false;
              }
              if (evCols > 0 && evRows > 0 && (evCols !== term.cols || evRows !== term.rows)) {
                ptySizeRef.current = { cols: evCols, rows: evRows };
                ptySizeFromExternalRef.current = true;
                safeResizeTerminal(term, evCols, evRows);
                refreshCachedCellSize(term);
                if (paneOwnsFocus() || windowOwnsActivePane()) {
                  reclaimAfterInitialRaw = true;
                } else {
                  externalSizeOverrideRef.current = true;
                }
              }
            } else if (
              evCols > 0 &&
              evRows > 0 &&
              (evCols !== term.cols || evRows !== term.rows) &&
              !gridLease.pending
            ) {
              flushPendingBytes();
              ptySizeRef.current = { cols: evCols, rows: evRows };
              ptySizeFromExternalRef.current = true;
              lastResizeSigRef.current = "";
              externalSizeOverrideRef.current = true;
              safeResizeTerminal(term, evCols, evRows);
              refreshCachedCellSize(term);
              scheduleOverlay();
            }
            queueRawBytes(decoded);
          } else if (ev.kind === "terminal" && ev.screen) {
            writeFallbackScreen(String(ev.screen.ansi || ev.screen.text || "").split("\n"));
          } else if (ev.kind === "terminal_rows") {
            writeFallbackScreen(applyRows(fallbackLines, ev));
          } else if (ev.kind === "portal_event") {
            ingestPortalStreamEvent(ev);
          }
        },
        (state: { kind?: string; result?: { raw?: boolean } } | undefined) => {
          if (state?.kind === "live") {
            lastRawSeq = null;
            markCmdTTerminalAttached(agent.key);
          }
          relayFallback?.onStreamState(state);
        },
      );
    };

    const armSafetyReveal = () => {
      if (!alive || initialReadyDone || safetyRevealTimer) return;
      safetyRevealTimer = window.setTimeout(() => {
        safetyRevealTimer = 0;
        if (!alive || initialReadyDone || !activeRef.current) return;
        if (!activeLocalConnId && !unsubRelay) {
          localAttachPendingRef.current = false;
          try {
            startRelayStream();
          } catch {
            // fall through to markHostReady
          }
        }
        markHostReady("fallback");
      }, MOUNT_SAFETY_REVEAL_MS);
    };
    if (activeRef.current) {
      armSafetyReveal();
    }

    let readyToAttachResolve: (() => void) | null = null;
    const isLayoutAttachable = () =>
      activeRef.current && hostEl.clientWidth >= 60
        ? hostEl.clientHeight > 0
        : activeRef.current && hostEl.clientWidth > 0 && hostEl.clientHeight > 0;
    let inactiveRelaySuspendTimer = 0;
    const clearInactiveRelaySuspendTimer = () => {
      if (inactiveRelaySuspendTimer) {
        window.clearTimeout(inactiveRelaySuspendTimer);
        inactiveRelaySuspendTimer = 0;
      }
    };
    const suspendInactiveRelayStream = () => {
      clearInactiveRelaySuspendTimer();
      if (!alive || activeRef.current || !unsubRelay) return;
      const oldUnsub = unsubRelay;
      unsubRelay = null;
      relayActiveRef.current = false;
      sawRaw = false;
      lastRawSeq = null;
      pendingBytes = [];
      pendingByteCount = 0;
      syncOutputTracker.reset();
      pendingResetBeforeRawFlush = true;
      pendingRelayOnActivate = true;
      if (relayFallback) {
        relayFallback.dispose();
        relayFallback = null;
      }
      pendingRelayFallbackOnActivate = false;
      oldUnsub();
    };
    let resizeRaf = 0;
    let resizeSettleTimer = 0;
    const cancelPendingBackgroundFrames = () => {
      if (rafOverlay) {
        cancelAnimationFrame(rafOverlay);
        rafOverlay = 0;
      }
      if (resizeRaf) {
        cancelAnimationFrame(resizeRaf);
        resizeRaf = 0;
      }
      if (resizeSettleTimer) {
        window.clearTimeout(resizeSettleTimer);
        resizeSettleTimer = 0;
      }
      if (orphanNudgeTimer) {
        window.clearTimeout(orphanNudgeTimer);
        orphanNudgeTimer = 0;
      }
      if (searchLiveRecomputeTimerRef.current !== null) {
        clearTimeout(searchLiveRecomputeTimerRef.current);
        searchLiveRecomputeTimerRef.current = null;
      }
    };
    const verifyActiveWebglHealth = () => {
      const addon = webglRef.current;
      if (!alive || !activeRef.current || !addon || termRef.current !== term) return;
      const gl = getWebglAddonContext(addon);
      if (shouldRecoverWebglToDom({ hasWebgl: true, contextLost: Boolean(gl?.isContextLost?.()), hasPixels: hasTerminalPixels(term, addon) })) { fallbackToDom(); return; }
      if (!isWebglAtlasBackingStoreHealthy(addon)) clearTerminalTextureAtlasSafe(term, addon);
    };
    const onWindowIdleOrMemoryPressure = (ev?: Event) => {
      if (!alive) return;
      if (activeRef.current) { if (ev?.type === "pocket:memory-pressure") requestAnimationFrame(verifyActiveWebglHealth); return; }
      cancelPendingBackgroundFrames();
      if (unsubRelay) {
        suspendInactiveRelayStream();
      }
      if (ev?.type === "pocket:memory-pressure") {
        const detail = (ev as CustomEvent<{ level?: string } | string | null> | undefined)?.detail;
        const level =
          typeof detail === "string"
            ? detail
            : detail && typeof detail === "object" && typeof detail.level === "string"
              ? detail.level
              : "soft";
        // Release WebGL slot & GPU context for this inactive terminal (both "soft" and "hard" pressure).
        detachWebgl();
        // Clear cached xterm texture atlas and ImageAddon / Kitty image textures safely.
        try {
          clearTerminalTextureAtlasSafe(term, null);
        } catch {
          // ignore if terminal is tearing down
        }
        try {
          imageAddon?.reset();
        } catch {
          // ignore if ImageAddon already disposed
        }
        if (hasOverlayContent() || overlayNodesRef.current.size > 0 || pendingKittyAssets.size > 0) {
          pendingKittyAssets.clear();
          clearAllTerminalOverlays(false);
        }
        if (fallbackLines.length > 0) {
          fallbackLines = [];
        }
        // Trim oversized offscreen pending buffers safely into xterm's bounded scrollback without dropping head VT state.
        if (pendingByteCount > 0) {
          const trimThreshold = level === "hard" ? 0 : MEMORY_PRESSURE_SOFT_PENDING_TRIM_BYTES;
          if (pendingByteCount > trimThreshold) {
            flushPendingBytes();
          }
        }
        dirtyWhileInactiveRef.current = true;
      }
    };
    if (typeof window !== "undefined") {
      window.addEventListener("pocket:window-idle", onWindowIdleOrMemoryPressure);
      window.addEventListener("pocket:memory-pressure", onWindowIdleOrMemoryPressure);
    }
    const pauseInactiveRelay = () => {
      if (!alive || activeRef.current) return;
      cancelPendingBackgroundFrames();
      if (relayFallback) {
        relayFallback.dispose();
        relayFallback = null;
        if (unsubRelay && !sawRaw) {
          pendingRelayFallbackOnActivate = true;
        }
      }
      if (unsubRelay && !inactiveRelaySuspendTimer) {
        inactiveRelaySuspendTimer = window.setTimeout(() => {
          inactiveRelaySuspendTimer = 0;
          suspendInactiveRelayStream();
        }, INACTIVE_RELAY_SUSPEND_MS);
      }
    };
    const notifyAttachReady = () => {
      if (activeRef.current) {
        clearInactiveRelaySuspendTimer();
      }
      if (activeRef.current && !initialReadyDone) {
        armSafetyReveal();
      }
      if (activeRef.current && alive) {
        if (pendingRelayOnActivate && !unsubRelay && !activeLocalConnId) {
          pendingRelayOnActivate = false;
          startRelayStream();
        } else if (pendingRelayFallbackOnActivate && unsubRelay && !sawRaw && !relayFallback) {
          pendingRelayFallbackOnActivate = false;
          armRelayFallback();
        }
      }
      if (readyToAttachResolve && isLayoutAttachable()) {
        const resolve = readyToAttachResolve;
        readyToAttachResolve = null;
        resolve();
      }
    };
    onActivatedAttachRef.current = notifyAttachReady;
    onDeactivatedPauseRef.current = pauseInactiveRelay;
    const waitUntilAttachable = async (): Promise<void> => {
      if (isLayoutAttachable()) return;
      await new Promise<void>((resolve) => {
        readyToAttachResolve = resolve;
      });
    };

    let triggerLocalReattach: (() => void) | null = null;
    let localPinAcquired = false;
    if (native.available() && (agent.source === "hc" || agent.source === "herdr") && agent.localId && !isPendingAgentKeyFormat(agent.key)) {
      const localTermId = agent.localId;
      localAttachPendingRef.current = true;
      const connectLocal = async (attempt: number): Promise<void> => {
        const gen = ++attachGen;
        if (!alive) return;
        localAttachPendingRef.current = true;
        if (!initialReadyDone) {
          initialAttachPending = true;
        }
        if (!initialReadyDone && !hostReadyFallback) {
          hostReadyFallback = window.setTimeout(() => markHostReady("local"), LOCAL_HOST_READY_FALLBACK_MS);
        }
        fitIfNeeded(false);
        const reqCols = term.cols;
        const reqRows = term.rows;
        const connId = `${localTermId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        activeLocalConnId = connId;
        localConnRef.current = connId;
        localAttachPendingRef.current = false;
        relayActiveRef.current = false;
        let preResolveChunks: Uint8Array[] | null = [];
        try {
          const attRes = await native.localTermAttach({
            id: connId,
            terminal: localTermId,
            cols: reqCols,
            rows: reqRows,
            history: resolveInitialLocalAttachHistory(reqRows),
            focused: activeRef.current && focusedRef.current,
            display: currentDisplay(term) as unknown as Record<string, unknown>,
            onData: (bytes) => {
              if (!alive || activeLocalConnId !== connId || gen !== attachGen || bytes.byteLength === 0) return;
              if (preResolveChunks !== null) {
                preResolveChunks.push(bytes);
                return;
              }
              if (!sawRaw) sawRaw = true;
              queueRawBytes(bytes);
            },
          });
          if (!alive || activeLocalConnId !== connId || gen !== attachGen) {
            void native.localTermDetach(connId);
            return;
          }
          if (!localPinAcquired) { localPinAcquired = true; markLocalTerminalAttached(agent.key); }
          const dims = safeProposeDimensions(fitAddon, term);
          const wantCols = dims && dims.cols >= 20 ? dims.cols : reqCols;
          const wantRows = dims && dims.rows >= 5 ? dims.rows : reqRows;
          const ownsInitialSize = paneOwnsFocus() || windowOwnsActivePane();
          const buffered = preResolveChunks;
          preResolveChunks = null;
          initialAttachPending = false;
          const display = currentDisplay(term);
          ptySizeRef.current = { cols: attRes.cols, rows: attRes.rows };
          logger.info("term", "term.attach", { mode: "local", cols: attRes.cols, rows: attRes.rows });

          if (attRes.cols !== wantCols || attRes.rows !== wantRows) {
            if (buffered.length > 0) {
              // Parse pre-resolve history at `attRes` dimensions so wrapped lines & cursor-up rewrites stay aligned,
              // then reclaim the local pane's viewport dimensions once the snapshot commits.
              if (term.cols !== attRes.cols || term.rows !== attRes.rows) {
                safeResizeTerminal(term, attRes.cols, attRes.rows);
                if (wasAtBottomRef.current) snapTerminalViewportImmediate(term, true, 0);
                refreshCachedCellSize(term);
              }
              for (const chunk of buffered) {
                if (!sawRaw) sawRaw = true;
                queueRawBytes(chunk);
              }
              if (ownsInitialSize) {
                flushPendingBytes();
                term.write("", () => {
                  if (!alive || termRef.current !== term || activeLocalConnId !== connId) return;
                  ptySizeFromExternalRef.current = true;
                  externalSizeOverrideRef.current = false;
                  syncResize(term, true);
                });
              } else {
                flushPendingBytes();
                ptySizeFromExternalRef.current = true;
                externalSizeOverrideRef.current = true;
              }
            } else if (ownsInitialSize) {
              ptySizeFromExternalRef.current = true;
              externalSizeOverrideRef.current = false;
              syncResize(term, true);
            } else {
              ptySizeFromExternalRef.current = true;
              externalSizeOverrideRef.current = true;
              safeResizeTerminal(term, attRes.cols, attRes.rows);
              if (wasAtBottomRef.current) snapTerminalViewportImmediate(term, true, 0);
              refreshCachedCellSize(term);
            }
          } else {
            if (term.cols !== wantCols || term.rows !== wantRows) {
              safeFitTerminal(fitAddon, term);
              if (wasAtBottomRef.current) snapTerminalViewportImmediate(term, true, 0);
              refreshCachedCellSize(term);
              centerScreenVerticalGap(hostEl, term);
            }
            ptySizeRef.current = { cols: wantCols, rows: wantRows };
            lastResizeSigRef.current = `${connId}:${wantCols}x${wantRows}@${display.cell[0]}x${display.cell[1]}@${display.bg}`;
            for (const chunk of buffered) {
              if (!sawRaw) sawRaw = true;
              queueRawBytes(chunk);
            }
            if (buffered.length > 0) {
              flushPendingBytes();
            }
          }
          if (buffered.length === 0 && !initialReadyDone) {
            window.clearTimeout(hostReadyFallback);
            hostReadyFallback = window.setTimeout(() => markHostReady("local"), 80);
          }
          if (alive) {
            void localTermFocus(connId, activeRef.current && focusedRef.current);
          }
        } catch {
          preResolveChunks = null;
          initialAttachPending = false;
          localAttachPendingRef.current = false;
          if (localConnRef.current === connId) localConnRef.current = null;
          if (activeLocalConnId === connId) activeLocalConnId = null;
          if (alive && gen === attachGen) startRelayStream();
        }
      };

      triggerLocalReattach = () => {
        if (!alive) return;
        gridLease.cancel();
        const oldId = activeLocalConnId;
        activeLocalConnId = null;
        if (localPinAcquired) { localPinAcquired = false; markLocalTerminalDetached(agent.key); }
        if (localConnRef.current === oldId) localConnRef.current = null;
        externalSizeOverrideRef.current = false;
        reclaimAfterInitialRaw = false;
        relayActiveRef.current = false;
        localAttachPendingRef.current = true;
        flushPendingBytes();
        if (oldId) void native.localTermDetach(oldId);
        sawRaw = false;
        sawAnyOutput = false;
        didOrphanNudge = false;
        // The current frame remains valid until actual bytes arrive on this
        // same PTY. Do not hide it just because the transport is reconnecting.
        initialBurstStartAt = 0;
        initialRevealQueued = false;
        pendingResetBeforeRawFlush = true;
        pendingViewportSyncRef.current = true;
        window.clearTimeout(orphanNudgeTimer);
        orphanNudgeTimer = 0;
        pendingBytes = [];
        pendingByteCount = 0;
        syncOutputTracker.reset();
        lastResizeSigRef.current = "";
        localCmdBufRef.current = "";
        splitter.reset();
        clearAllTerminalOverlays(false);
        safeFitTerminal(fitAddon, term);
        refreshCachedCellSize(term);
        centerScreenVerticalGap(hostEl, term);
        void connectLocal(0);
      };
      reattachLocalRef.current = triggerLocalReattach;

      const startLocalAttach = async () => {
        if (!alive || activeLocalConnId || unsubRelay) return;
        const [resolvedLocalId] = await Promise.all([
          localHostIdStore.get() ? Promise.resolve(localHostIdStore.get()) : ensureLocalHostDeviceId(),
          waitLayoutAndFonts(),
          ensureLocalTermMux(),
        ]);
        if (!alive || activeLocalConnId || unsubRelay) return;
        if (!resolvedLocalId || resolvedLocalId !== agent.deviceId) {
          localAttachPendingRef.current = false;
          if (reattachLocalRef.current === triggerLocalReattach) reattachLocalRef.current = null;
          startRelayStream();
          return;
        }
        const { offClose, offSize } = subscribeLocalTermEvents(
          localTermId,
          (payload) => {
            if (!alive || !activeLocalConnId || payload.id !== activeLocalConnId) return;
            gridLease.cancel();
            const closedId = activeLocalConnId;
            if (localPinAcquired) { localPinAcquired = false; markLocalTerminalClosed(agent.key); }
            flushPendingBytes();
            if (localConnRef.current === closedId) localConnRef.current = null;
            activeLocalConnId = null;
            localAttachPendingRef.current = false;
            pendingResetBeforeRawFlush = sawRaw;
            sawRaw = false;
            startRelayStream();
          },
          (payload) => {
            if (!alive || payload.terminal !== localTermId) return;
            const { cols, rows } = payload;
            ptySizeRef.current = { cols, rows };
            if (cols === term.cols && rows === term.rows) return;
            ptySizeFromExternalRef.current = true;
            if (gridLease.pending && windowOwnsActivePane()) return;
            lastResizeSigRef.current = "";
            flushPendingBytes();
            externalSizeOverrideRef.current = true;
            if (hasXtermRendererDims(term)) { try { term.resize(cols, rows); } catch {} }
            if (wasAtBottomRef.current) snapTerminalViewportImmediate(term, true, 0);
            refreshCachedCellSize(term);
            scheduleOverlay();
          },
        );
        unsubLocalClose = offClose;
        unsubLocalSize = offSize;
        await connectLocal(0);
      };

      void runTerminalStartupWithFallback({
        isAlive: () => alive,
        waitUntilAttachable,
        resetMountStartedAt: () => {
          mountStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        },
        startPrimary: startLocalAttach,
        onError: (err) => {
          logger.warn("term", "term.local.startup_failed", {
            agent: agent.key,
            error: err instanceof Error ? err.message : String(err),
          });
        },
        clearLocalAttachPending: () => {
          localAttachPendingRef.current = false;
          if (reattachLocalRef.current === triggerLocalReattach) reattachLocalRef.current = null;
        },
        isLocalConnected: () => Boolean(activeLocalConnId),
        startRelayFallback: () => startRelayStream(),
        hasRelaySubscription: () => Boolean(unsubRelay),
        markHostReadyFallback: () => markHostReady("fallback"),
      });
    } else {
      void runTerminalStartupWithFallback({
        isAlive: () => alive,
        waitUntilAttachable,
        resetMountStartedAt: () => {
          mountStartedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        },
        startPrimary: async () => {
          if (!alive || unsubRelay) return;
          await waitLayoutAndFonts();
          if (alive && !unsubRelay) startRelayStream();
        },
        isLocalConnected: () => false,
        startRelayFallback: () => startRelayStream(),
        hasRelaySubscription: () => Boolean(unsubRelay),
        markHostReadyFallback: () => markHostReady("fallback"),
      });
    }

    let lastPtySyncAt = 0;
    let lastLiveResizeAt = 0;
    let lastResizeCostMs = 0;
    let pendingRectW = hostEl.clientWidth;
    let pendingRectH = hostEl.clientHeight;
    if (pendingRectW > 0 && pendingRectH > 0) {
      lastObservedBoxRef.current = { w: pendingRectW, h: pendingRectH };
    }
    let offSplitSettle: (() => void) | null = null;
    let offInteractiveSettle: (() => void) | null = null;

    const flashResizeHud = (cols: number, rows: number) => {
      if (!alive || !activeRef.current) return;
      setResizeHud((prev) => (prev && prev.cols === cols && prev.rows === rows ? prev : { cols, rows }));
      if (resizeHudTimerRef.current) window.clearTimeout(resizeHudTimerRef.current);
      resizeHudTimerRef.current = window.setTimeout(() => {
        resizeHudTimerRef.current = 0;
        if (alive) setResizeHud(null);
      }, 360);
    };

    const applyLiveResize = (rectW: number, rectH: number, showHud = false) => {
      if (!alive || !activeRef.current || !hostRef.current) return;
      const w = rectW > 0 ? rectW : hostRef.current.clientWidth;
      const h = rectH > 0 ? rectH : hostRef.current.clientHeight;
      if (w <= 0 || h <= 0) return;

      const prevBox = lastObservedBoxRef.current;
      const subpixelJitter = isSubpixelBoxJitter(prevBox.w, prevBox.h, w, h);
      const boxChanged = !subpixelJitter && (Math.abs(w - prevBox.w) >= 1 || Math.abs(h - prevBox.h) >= 1);
      const canClaimLayout = typeof document === "undefined" || document.hasFocus() || isInteractiveResizeActive();
      if (boxChanged) {
        lastObservedBoxRef.current = { w, h };
        if (canClaimLayout) externalSizeOverrideRef.current = false;
      } else if (subpixelJitter && ptySizeRef.current?.cols === term.cols && ptySizeRef.current?.rows === term.rows) {
        return;
      }
      if (externalSizeOverrideRef.current && !paneOwnsFocus() && !windowOwnsActivePane()) return;
      externalSizeOverrideRef.current = false;
      const [cw, ch] = refreshCachedCellSize(term);
      const availW = resolveLiveResizeContentWidth(w, term);
      const grid = resolveStableTerminalGrid({ fitProposed: safeProposeDimensions(fitAddon, term), fastProposed: proposeGridFast(availW, h, cw, ch) });
      if (!grid) { syncResize(term); return; }
      const dimsChanged = grid.cols !== term.cols || grid.rows !== term.rows;
      if (dimsChanged) {
        const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
        safeResizeTerminal(term, grid.cols, grid.rows);
        if (wasAtBottomRef.current) snapTerminalViewportImmediate(term, true, 0);
        lastResizeCostMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
        if (showHud && prevBox.w > 0 && prevBox.h > 0) flashResizeHud(grid.cols, grid.rows);
      }
      centerScreenVerticalGap(hostRef.current, term);
      paintOverlays();
      const ptyNeedsSync = dimsChanged || !ptySizeRef.current || ptySizeRef.current.cols !== term.cols || ptySizeRef.current.rows !== term.rows;
      const now = typeof performance !== "undefined" ? performance.now() : Date.now();
      const inInteractive = isInteractiveResizeActive() || Boolean(hostEl.closest('[data-sash-dragging="true"]'));
      if (ptyNeedsSync && now - lastPtySyncAt >= (inInteractive ? 65 : 55)) { lastPtySyncAt = now; flushPtyResize(term); }
    };

    const scheduleSettleFlush = (delayMs: number) => {
      if (resizeSettleTimer) window.clearTimeout(resizeSettleTimer);
      resizeSettleTimer = window.setTimeout(() => {
        resizeSettleTimer = 0;
        if (!alive || isSplitMotionActive() || isInteractiveResizeActive()) return;
        applyLiveResize(hostRef.current?.clientWidth ?? pendingRectW, hostRef.current?.clientHeight ?? pendingRectH, false);
        lastPtySyncAt = typeof performance !== "undefined" ? performance.now() : Date.now();
        flushPtyResize(term);
      }, delayMs);
    };

    const ro = new ResizeObserver((entries) => {
      const last = entries[entries.length - 1];
      if (last) {
        pendingRectW = last.contentRect.width;
        pendingRectH = last.contentRect.height;
      }
      if (activeRef.current && focusedRef.current && pendingRectW >= 120 && pendingRectH >= 80) {
        recordActiveTerminalPaneBox(pendingRectW, pendingRectH);
      }
      if (pendingRectW >= 60 && pendingRectH >= 40) {
        notifyAttachReady();
      }
      if (!activeRef.current || (typeof document !== "undefined" && document.hidden)) {
        pendingViewportSyncRef.current = true;
        return;
      }
      if (splitBoxInMotion(hostEl)) {
        if (windowOwnsActivePane()) externalSizeOverrideRef.current = false;
        flushPtyResize(term);
        return;
      }
      if (isSplitMotionActive()) {
        if (!offSplitSettle) {
          offSplitSettle = onSplitMotionSettled(() => {
            offSplitSettle = null;
            if (!alive || !activeRef.current || !hostRef.current) return;
            applyLiveResize(hostRef.current.clientWidth || pendingRectW, hostRef.current.clientHeight || pendingRectH, false);
            lastPtySyncAt = typeof performance !== "undefined" ? performance.now() : Date.now();
            flushPtyResize(term);
          });
        }
        return;
      }

      const inInteractive =
        isInteractiveResizeActive() || Boolean(hostEl.closest('[data-sash-dragging="true"]'));
      if (inInteractive && !offInteractiveSettle) {
        offInteractiveSettle = onInteractiveResizeSettled(() => {
          offInteractiveSettle?.();
          offInteractiveSettle = null;
          scheduleSettleFlush(24);
        });
      }

      const frameIntervalMs = lastResizeCostMs >= 6 ? 32 : 16;
      if (!resizeRaf) {
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = 0;
          if (isSplitMotionActive()) return;
          const now = typeof performance !== "undefined" ? performance.now() : Date.now();
          if (now - lastLiveResizeAt < frameIntervalMs) {
            scheduleSettleFlush(inInteractive ? 45 : 75);
            return;
          }
          lastLiveResizeAt = now;
          applyLiveResize(pendingRectW, pendingRectH, true);
        });
      }
      scheduleSettleFlush(inInteractive ? 85 : 100);
    });
    ro.observe(hostEl);

    let unwatchDpr: (() => void) | null = null;
    const watchDpr = () => {
      unwatchDpr?.();
      unwatchDpr = null;
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
      const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
      const onChange = () => {
        if (!alive || termRef.current !== term) return;
        lastResizeSigRef.current = "";
        if (activeRef.current && (typeof document === "undefined" || !document.hidden)) {
          syncResize(term);
          paintOverlays();
        } else {
          pendingViewportSyncRef.current = true;
          dirtyWhileInactiveRef.current = true;
        }
        watchDpr();
      };
      mq.addEventListener?.("change", onChange, { once: true });
      unwatchDpr = () => mq.removeEventListener?.("change", onChange);
    };
    watchDpr();

    const onDocumentVisibilityChange = () => {
      if (!alive || typeof document === "undefined") return;
      if (document.hidden) {
        cancelPendingBackgroundFrames();
        if (flushRaf) {
          cancelAnimationFrame(flushRaf);
          flushRaf = 0;
          if (pendingBytes.length > 0 && !flushMicroQueued && !flushTimer) {
            flushTimer = window.setTimeout(flushPendingBytes, HIDDEN_OUTPUT_CLOCK_MS);
          }
        }
      } else if (activeRef.current) {
        requestAnimationFrame(verifyActiveWebglHealth);
        if (pendingViewportSyncRef.current) scheduleSettleFlush(24);
        if (hasOverlayContent()) scheduleOverlay();
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onDocumentVisibilityChange);
    }

    if (activeRef.current && focusedRef.current) {
      requestAnimationFrame(() => term.focus());
    }

    const assets = kittyAssetsRef.current;
    const overlayCaches = [overlayNodesRef.current, kittyVirtualDimsRef.current, kittyDimsByIdRef.current];

    return () => {
      alive = false;
      gridLease.cancel();
      if (gridLeaseRef.current === gridLease) gridLeaseRef.current = null;
      ptySizeRef.current = null;
      replay.dispose();
      if (onActivatedAttachRef.current === notifyAttachReady) {
        onActivatedAttachRef.current = null;
      }
      if (onDeactivatedPauseRef.current === pauseInactiveRelay) {
        onDeactivatedPauseRef.current = null;
      }
      if (readyToAttachResolve) {
        const resolve = readyToAttachResolve;
        readyToAttachResolve = null;
        resolve();
      }
      window.clearTimeout(hostReadyFallback);
      window.clearTimeout(safetyRevealTimer);
      safetyRevealTimer = 0;
      clearInactiveRelaySuspendTimer();
      if (typeof window !== "undefined") {
        window.removeEventListener("pocket:window-idle", onWindowIdleOrMemoryPressure);
        window.removeEventListener("pocket:memory-pressure", onWindowIdleOrMemoryPressure);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onDocumentVisibilityChange);
      }
      imageAddon = null;
      prevActiveRef.current = false;
      relayFallback?.dispose();
      relayFallback = null;
      window.clearTimeout(flushTimer);
      window.clearTimeout(orphanNudgeTimer);
      onMissingVirtualAssetRef.current = null;
      clearOverlaysRef.current = null;
      if (mountWebglRaf) {
        cancelAnimationFrame(mountWebglRaf);
        mountWebglRaf = 0;
      }
      if (attachWebglRef.current === attachWebgl) attachWebglRef.current = null;
      if (fallbackToDomRef.current === fallbackToDom) fallbackToDomRef.current = null;
      if (detachWebglRef.current === detachWebgl) detachWebglRef.current = null;
      if (markWebglInactiveRef.current === markWebglInactive) markWebglInactiveRef.current = null;
      if (touchWarmWebglRef.current === touchWarmWebgl) touchWarmWebglRef.current = null;
      detachWebgl();
      offSplitSettle?.();
      offSplitSettle = null;
      offInteractiveSettle?.();
      offInteractiveSettle = null;
      if (resizeHudTimerRef.current) {
        window.clearTimeout(resizeHudTimerRef.current);
        resizeHudTimerRef.current = 0;
      }
      if (resizeSettleTimer) window.clearTimeout(resizeSettleTimer);
      if (resizeRaf) cancelAnimationFrame(resizeRaf);
      flushMicroQueued = false;
      overlayMicroQueued = false;
      if (flushRaf) {
        cancelAnimationFrame(flushRaf);
        flushRaf = 0;
      }
      pendingBytes = [];
      pendingByteCount = 0;
      syncOutputTracker.reset();
      if (rafOverlay) cancelAnimationFrame(rafOverlay);
      unwatchDpr?.();
      ro.disconnect();
      unsubRelay?.();
      unsubLocalClose?.();
      unsubLocalSize?.();
      if (triggerLocalReattach && reattachLocalRef.current === triggerLocalReattach) {
        reattachLocalRef.current = null;
      }
      if (localPinAcquired) { localPinAcquired = false; markLocalTerminalDetached(agent.key); }
      if (activeLocalConnId) {
        if (localConnRef.current === activeLocalConnId) localConnRef.current = null;
        void native.localTermDetach(activeLocalConnId);
      }
      localAttachPendingRef.current = false;
      relayActiveRef.current = false;
      lastResizeSigRef.current = "";
      clearRelayPipelineTimer();
      const pendingStart = relayPendingHeadRef.current;
      const pendingQueue = relayPendingRef.current;
      relayPendingRef.current = [];
      relayPendingHeadRef.current = 0;
      for (let i = pendingStart; i < pendingQueue.length; i += 1) {
        pendingQueue[i]?.resolve?.();
      }
      relayInFlightRef.current = 0;
      relayInFlightRouteRef.current = null;
      relayPipelineAnchorAtRef.current = 0;
      relayPipelineStepRef.current = 0;
      dispScroll.dispose();
      dispRender.dispose();
      dispResize.dispose();
      dispWriteParsed.dispose();
      dispBuf.dispose();
      sendAutoInputRef.current = null;
      colorSchemeReportRef.current = false;
      dispOsc10.dispose();
      dispOsc11.dispose();
      dispDsrColorScheme.dispose();
      dispOsc52.dispose();
      dispOsc66.dispose();
      dispCsiPush.dispose();
      dispCsiPop.dispose();
      dispCsiSet.dispose();
      dispCsiQuery.dispose();
      dispModifyOther.dispose();
      dispDecSet.dispose();
      dispDecRst.dispose();
      dispCsiWindowOps.dispose();
      dispCsiEd.dispose();
      dispCsiDecEd.dispose();
      dispCsiEl.dispose();
      dispCsiDecEl.dispose();
      dispCsiEch.dispose();
      dispDecStr.dispose();
      dispResetKeys.dispose();
      dispLinkProvider.dispose();
      hoveredOscLinkRef.current = null;
      dispData.dispose();
      if (pendingDeferredResetTimer !== null) {
        window.clearTimeout(pendingDeferredResetTimer);
        pendingDeferredResetTimer = null;
      }
      imeBridge.dispose();
      wheelCtrl.dispose();
      if (cancelWheelAnimRef.current === wheelCtrl.cancelAnimation) {
        cancelWheelAnimRef.current = null;
      }
      document.removeEventListener("copy", onDocumentCopy, true);
      activeDragCleanup?.();
      activeScrollbarCleanup?.();
      scrollbarDraggingRef.current = false;
      hostEl.removeEventListener("mousemove", onHostMouseMoveHover);
      hostEl.removeEventListener("mouseleave", onHostMouseLeaveHover);
      hostEl.removeEventListener("mousedown", onHostMouseDownCapture, true);
      hostEl.removeEventListener("wheel", onHostWheelCapture, true);
      hostEl.removeEventListener("wheel", onHostWheel);
      hostEl.removeEventListener("scroll", onHostCaptureScroll, true);
      window.removeEventListener("keyup", onModifierKeyUp, true);
      textarea?.removeEventListener("focus", onTermFocus);
      textarea?.removeEventListener("blur", onTermBlur);
      window.removeEventListener("focus", onWindowFocus);
      for (const a of assets.values()) revokeAssetUrl(a.url);
      assets.clear();
      for (const cache of overlayCaches) cache.clear();
      for (const p of kittyPlacementsRef.current) p.endMarker?.dispose();
      kittyPlacementsRef.current = [];
      placeholderRewriter.reset();
      for (const r of osc66Ref.current) r.marker?.dispose();
      osc66Ref.current = [];
      term.dispose();
      if (termRef.current === term) termRef.current = null;
      if (fitRef.current === fitAddon) fitRef.current = null;
    };
  }, [agent.deviceId, agent.key, agent.source, agent.localId, activateTerminalLink, adjustFontSize, clearRelayPipelineTimer,
    currentDisplay, flushPtyResize, paintOverlays, paneOwnsFocus, refreshCachedCellSize, resolvePointerCell,
    sendAutoInput, sendInput, sendPtyResizeNow, syncResize, windowOwnsActivePane]);

  // Only blink the terminal cursor when configured AND this pane and OS window are active/focused,
  // avoiding background WebKit wakeups without clearing the shared texture atlas.
  useEffect(() => {
    const syncCursorBlink = (windowFocused: boolean) => {
      const term = termRef.current;
      if (!term) return;
      const wantBlink = shouldEnableTerminalCursorBlink({
        configBlink: termCfg.cursorBlink,
        active: activeRef.current,
        focused: focusedRef.current,
        windowFocused,
      });
      if (term.options.cursorBlink !== wantBlink) {
        term.options.cursorBlink = wantBlink;
      }
    };
    const syncFromDocument = () => {
      syncCursorBlink(typeof document === "undefined" || (!document.hidden && document.hasFocus()));
    };
    const onFocus = () => syncCursorBlink(true);
    const onBlur = () => syncCursorBlink(false);
    syncFromDocument();
    if (typeof window === "undefined") return;
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", syncFromDocument);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", syncFromDocument);
    };
  }, [active, focused, termCfg.cursorBlink]);

  // Close context menu cleanly on outside pointer click, Escape, or blur.
  useEffect(() => {
    if (!ctxMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if ((e.target as HTMLElement | null)?.closest("[data-term-ctx-menu]")) return;
      setCtxMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCtxMenu(null);
    };
    const onBlur = () => setCtxMenu(null);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [ctxMenu]);

  // Phase 0 (synchronous before paint, ONLY on inactive -> active): touch warm WebGL slot, snap scroll, and paint visible rows.
  // Phase 1 (next animation frame): promote cold pane to WebGL, refresh only if needed, skip unchanged fit() reflows, focus, and sync PTY/overlays.
  useLayoutEffect(() => {
    const localConnId = localConnRef.current;
    if (!active || !termRef.current) {
      cancelWheelAnimRef.current?.();
      if (!active) {
        prevActiveRef.current = false;
        onDeactivatedPauseRef.current?.();
      }
      if (localConnId) {
        void localTermFocus(localConnId, false);
      }
      pendingViewportSyncRef.current = true;
      markWebglInactiveRef.current?.();
      return;
    }
    const term = termRef.current;
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = true;
    if (wasActive) {
      // Split-pane focus change on an already-active terminal: only update DOM/PTY focus
      // without re-running WebGL warm refresh, renderer wake, scroll snap, or full repaint.
      const id = requestAnimationFrame(() => {
        if (termRef.current !== term || !activeRef.current) return;
        const curConnId = localConnRef.current;
        if (focusedRef.current) {
          const focusEl = (term.textarea ?? hostRef.current) as HTMLElement | null;
          if (canAutoFocusDomTarget(focusEl, overlayStore.get().open)) {
            if (term.textarea) term.textarea.focus({ preventScroll: true });
            else term.focus();
          }
        }
        if (curConnId) {
          void localTermFocus(curConnId, focusedRef.current);
        }
      });
      return () => {
        cancelAnimationFrame(id);
      };
    }
    pendingViewportSyncRef.current = true;
    onActivatedAttachRef.current?.();
    const stickToBottom = wasAtBottomRef.current;
    const savedOffset = savedOffsetFromBottomRef.current;

    const hostEl = hostRef.current;
    const w0 = hostEl?.clientWidth ?? 0;
    const h0 = hostEl?.clientHeight ?? 0;
    const canOwnPane = windowOwnsActivePane();

    const phase0 = runTerminalActivationPhase0({
      getWebgl: () => webglRef.current,
      touchWarmWebgl: () => touchWarmWebglRef.current?.(),
      refreshWarmWebgl: (addon) => refreshWarmWebglAddon(addon, { deferUntilRender: true }),
      wakeRenderer: () => wakeTerminalRendererImmediate(term),
      maybeResize: () => {
        if (w0 >= 180 && h0 >= 90 && ((externalSizeOverrideRef.current && canOwnPane) || term.cols < 24 || term.rows < 6)) {
          lastObservedBoxRef.current = { w: w0, h: h0 };
          syncResize(term, canOwnPane);
        } else if (externalSizeOverrideRef.current) {
          lastResizeSigRef.current = "";
        }
      },
      snapViewport: () => {
        if (snapTerminalViewportImmediate(term, stickToBottom, savedOffset)) {
          pendingViewportSyncRef.current = false;
        }
      },
      isDirtyWhileInactive: () => dirtyWhileInactiveRef.current,
      clearDirtyWhileInactive: () => {
        dirtyWhileInactiveRef.current = false;
      },
      paintViewport: () => paintTerminalHandoff(term, webglRef.current, () => (fallbackToDomRef.current ?? detachWebglRef.current)?.()),
    });

    const id = requestAnimationFrame(() => {
      onActivatedAttachRef.current?.();
      if (termRef.current !== term || !activeRef.current) return;
      runTerminalActivationPhase1(
        {
          getWebgl: () => webglRef.current,
          attachWebgl: () => attachWebglRef.current?.(),
          isDirtyWhileInactive: () => dirtyWhileInactiveRef.current,
          clearDirtyWhileInactive: () => {
            dirtyWhileInactiveRef.current = false;
          },
          refreshFullViewport: () => {
            try {
              term.refresh(0, Math.max(0, term.rows - 1));
            } catch {
              // ignore if terminal is tearing down
            }
          },
        },
        phase0,
      );
      const w = hostRef.current?.clientWidth ?? 0;
      const h = hostRef.current?.clientHeight ?? 0;
      if (w >= 180 && h >= 90) {
        const sameBox =
          !externalSizeOverrideRef.current &&
          term.cols >= 24 &&
          term.rows >= 6 &&
          Math.abs(w - lastObservedBoxRef.current.w) < 1 &&
          Math.abs(h - lastObservedBoxRef.current.h) < 1;
        if (sameBox) {
          centerScreenVerticalGap(hostRef.current, term);
          const ptyMismatch =
            !ptySizeRef.current ||
            ptySizeRef.current.cols !== term.cols ||
            ptySizeRef.current.rows !== term.rows;
          if (ptyMismatch) {
            flushPtyResize(term);
          }
        } else {
          lastObservedBoxRef.current = { w, h };
          syncResize(term, focusedRef.current || windowOwnsActivePane());
        }
      }
      const curConnId = localConnRef.current;
      if (focusedRef.current) {
        const focusEl = (term.textarea ?? hostRef.current) as HTMLElement | null;
        if (canAutoFocusDomTarget(focusEl, overlayStore.get().open)) {
          if (term.textarea) term.textarea.focus({ preventScroll: true });
          else term.focus();
        }
      }
      if (curConnId) {
        void localTermFocus(curConnId, focusedRef.current);
      }
      if (snapTerminalViewportImmediate(term, wasAtBottomRef.current, savedOffsetFromBottomRef.current)) {
        pendingViewportSyncRef.current = false;
      }
      paintOverlays();
    });
    return () => {
      cancelAnimationFrame(id);
    };
  }, [active, focused, flushPtyResize, paintOverlays, syncResize, windowOwnsActivePane]);

  // Accept dictated text or virtual mobile pad keys whenever this terminal pane is active.
  useEffect(() => {
    const onVoiceInput = (ev: Event) => {
      const detail = (ev as CustomEvent<{ text?: string; noFocus?: boolean }>).detail;
      const text = detail?.text;
      if (!text || !activeRef.current) return;
      const hostEl = hostRef.current;
      if (!hostEl) return;
      if (!focusedRef.current && !detail?.noFocus) {
        const hasOtherFocused = typeof document !== "undefined" && Boolean(document.querySelector(".tp-term-host.focused"));
        if (hasOtherFocused) return;
      }
      if (hostEl.offsetParent === null && !detail?.noFocus) return;
      const term = termRef.current;
      void dispatchVoiceTranscriptToTerminal({ text, bracketedPaste: Boolean(term?.modes?.bracketedPasteMode), sendChunk: (chunk) => sendInput(chunk), clampTargets: [hostEl, term?.element, term?.textarea, hostEl.closest?.(".v3-pane-body") as HTMLElement | null] });
      if (!detail?.noFocus) requestAnimationFrame(() => termRef.current?.focus());
    };
    const onFocusTerminal = () => {
      if (!activeRef.current) return;
      const hostEl = hostRef.current;
      if (!hostEl) return;
      termRef.current?.focus();
    };
    window.addEventListener("pocket:voice-term-input", onVoiceInput);
    window.addEventListener("pocket:focus-terminal", onFocusTerminal);
    return () => {
      window.removeEventListener("pocket:voice-term-input", onVoiceInput);
      window.removeEventListener("pocket:focus-terminal", onFocusTerminal);
    };
  }, [sendInput]);

  const jumpToSearchMatch = useCallback((matches: TerminalSearchMatch[], idx: number) => {
    const term = termRef.current;
    if (!term || !matches.length) return;
    const clamped = ((idx % matches.length) + matches.length) % matches.length;
    const m = matches[clamped]!;
    term.select(m.col0, m.row0, m.length);
    const buf = term.buffer.active;
    const targetTop = Math.max(0, Math.min(buf.baseY, m.row0 - Math.floor(term.rows / 2)));
    const delta = targetTop - buf.viewportY;
    if (targetTop < buf.baseY - 1) {
      const now = Date.now();
      userScrollUpUntilRef.current = now + 900;
      userScrollAdjustUntilRef.current = now + 900;
    }
    if (delta !== 0) term.scrollLines(delta);
    setSearchIdx(clamped);
  }, []);

  const readTerminalSingleLineSelection = useCallback((): string => {
    const term = termRef.current;
    if (!term || typeof term.getSelection !== "function") return "";
    let raw = "";
    try {
      raw = term.getSelection() ?? "";
    } catch {
      return "";
    }
    if (!raw || /[\r\n]/.test(raw)) return "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > DEFAULT_SELECTION_SEED_MAX_CHARS) return "";
    return trimmed;
  }, []);

  const clearLiveSearchRecomputeTimer = useCallback(() => {
    if (searchLiveRecomputeTimerRef.current !== null) {
      clearTimeout(searchLiveRecomputeTimerRef.current);
      searchLiveRecomputeTimerRef.current = null;
    }
  }, []);

  const openSearch = useCallback(
    (seedQuery?: string) => {
      if (!searchRestoreFocusRef.current) {
        const priorEl =
          termRef.current?.textarea ??
          (typeof document !== "undefined" ? document.activeElement : null);
        searchRestoreFocusRef.current = pushFocusRestore(priorEl);
      }
      if (seedQuery !== undefined && seedQuery.length > 0) {
        setSearchQuery(seedQuery);
      } else if (!searchOpenRef.current) {
        const selected = readTerminalSingleLineSelection();
        if (selected) setSearchQuery(selected);
      }
      setSearchOpen(true);
      requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
    },
    [readTerminalSingleLineSelection],
  );
  const openSearchRef = useRef(openSearch);
  openSearchRef.current = openSearch;

  const closeSearch = useCallback(() => {
    clearLiveSearchRecomputeTimer();
    setSearchOpen(false);
    termRef.current?.clearSelection();
    const restore = searchRestoreFocusRef.current;
    searchRestoreFocusRef.current = null;
    restore?.();
    requestAnimationFrame(() => {
      if (activeRef.current && focusedRef.current) {
        focusTerminalWithoutScroll(termRef.current);
      }
    });
  }, [clearLiveSearchRecomputeTimer]);
  const closeSearchRef = useRef(closeSearch);
  closeSearchRef.current = closeSearch;

  const runTerminalSearch = useCallback(
    (mode: "jump_latest" | "preserve_index") => {
      const term = termRef.current;
      const query = searchQueryRef.current;
      const opts = searchOptionsRef.current;
      if (!term || !query) {
        setSearchError(undefined);
        setSearchMatches([]);
        setSearchIdx(0);
        if (!query) term?.clearSelection();
        return;
      }
      if (opts.regex) {
        const check = buildSafeSearchMatcher(query, opts);
        if (check.error) {
          setSearchError(check.error);
          setSearchMatches([]);
          setSearchIdx(0);
          term.clearSelection();
          return;
        }
      }
      setSearchError(undefined);
      const found = searchTerminalBuffer(term.buffer.active, query, term.cols, opts);
      setSearchMatches(found);
      if (found.length === 0) {
        setSearchIdx(0);
        term.clearSelection();
        return;
      }
      if (mode === "jump_latest") {
        jumpToSearchMatch(found, found.length - 1);
        return;
      }
      // Keep the user's current match index stable during streaming output recomputation.
      const clamped = Math.min(searchIdxRef.current, found.length - 1);
      setSearchIdx(clamped);
    },
    [jumpToSearchMatch],
  );

  scheduleLiveSearchRecomputeRef.current = () => {
    clearLiveSearchRecomputeTimer();
    searchLiveRecomputeTimerRef.current = setTimeout(() => {
      searchLiveRecomputeTimerRef.current = null;
      if (!searchOpenRef.current || !searchQueryRef.current) return;
      runTerminalSearch("preserve_index");
    }, TERM_SEARCH_LIVE_RECOMPUTE_DEBOUNCE_MS);
  };

  // Register active terminal find bar globally so Mod+G / Mod+Shift+G navigate matches.
  useEffect(() => {
    if (!searchOpen || !active) return;
    return registerActivePaneFind(searchInstanceIdRef.current);
  }, [active, searchOpen]);

  // Mirror open terminal search bar onto `.term-pane-layer` (for sibling `.session-portal-pip.in-term`)
  // and ref-counted onto `.v3-main` (for `.aib-pip.is-below-head`) to replace `:has(.tp-term-search)`.
  useLayoutEffect(() => {
    if (!searchOpen) return;
    const termLayer = wrapRef.current?.closest(".term-pane-layer") ?? null;
    if (!termLayer) return;
    const token = Symbol("term-pane-search");
    acquireTermSearchClass(termLayer, token);
    return () => {
      releaseTermSearchClass(termLayer, token);
    };
  }, [searchOpen]);

  useLayoutEffect(() => {
    if (!searchOpen || !active) return;
    const mainEl = wrapRef.current?.closest(".v3-main") ?? null;
    if (!mainEl) return;
    const token = Symbol("v3-main-term-search");
    acquireTermSearchClass(mainEl, token);
    return () => {
      releaseTermSearchClass(mainEl, token);
    };
  }, [active, searchOpen]);

  useEffect(() => {
    if (!searchOpen) {
      clearLiveSearchRecomputeTimer();
    }
  }, [clearLiveSearchRecomputeTimer, searchOpen]);

  useEffect(() => () => clearLiveSearchRecomputeTimer(), [clearLiveSearchRecomputeTimer]);

  useEffect(() => {
    const onPaneFind = (ev: Event) => {
      const detail = (ev as CustomEvent<PaneFindEventDetail>).detail;
      if (!detail || !activeRef.current) return;
      const hostEl = hostRef.current;
      if (!hostEl) return;
      if (detail.targetPaneId) {
        const paneEl = hostEl.closest<HTMLElement>(".v3-pane");
        const ownPaneId = paneEl?.getAttribute("data-pane-id");
        if (ownPaneId && ownPaneId !== detail.targetPaneId) return;
      }
      const matchesTarget = detail.targetAgentKey
        ? detail.targetAgentKey === agentRef.current.key &&
          (Boolean(detail.targetPaneId) || focusedRef.current || isPaneElementActive(hostEl))
        : isPaneElementActive(hostEl);
      if (!matchesTarget) return;
      if (detail.action === "open") {
        openSearchRef.current(detail.seedQuery);
      } else if (detail.action === "next") {
        if (searchOpenRef.current && searchMatchesRef.current.length > 0) {
          jumpToSearchMatch(searchMatchesRef.current, searchIdxRef.current + 1);
        }
      } else if (detail.action === "prev") {
        if (searchOpenRef.current && searchMatchesRef.current.length > 0) {
          jumpToSearchMatch(searchMatchesRef.current, searchIdxRef.current - 1);
        }
      } else if (detail.action === "close") {
        if (searchOpenRef.current) {
          closeSearchRef.current();
        }
      }
    };
    const onLegacyOpenSearch = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentKey?: string; seedQuery?: string; fromPaneFind?: boolean }>).detail;
      if (detail?.fromPaneFind) return;
      if (!activeRef.current) return;
      const matchesAgent = detail?.agentKey
        ? detail.agentKey === agentRef.current.key
        : activeRef.current && focusedRef.current;
      if (!matchesAgent) return;
      const hostEl = hostRef.current;
      if (!hostEl || hostEl.offsetParent === null) return;
      openSearchRef.current(detail?.seedQuery);
    };
    window.addEventListener(PANE_FIND_EVENT, onPaneFind);
    window.addEventListener(TERM_SEARCH_EVENT, onLegacyOpenSearch);
    return () => {
      window.removeEventListener(PANE_FIND_EVENT, onPaneFind);
      window.removeEventListener(TERM_SEARCH_EVENT, onLegacyOpenSearch);
    };
  }, [jumpToSearchMatch]);

  useEffect(() => {
    if (!searchOpen) return;
    runTerminalSearch("jump_latest");
  }, [runTerminalSearch, searchOpen, searchOptions, searchQuery]);

  const isSplitOnlyDrag = (e: DragEvent<HTMLDivElement>): boolean =>
    hasTabDrag(e) || hasPanelDrag(e) || hasPaneDrag(e) || (hasWorkspaceDrag(e) && e.altKey);

  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (isSplitOnlyDrag(e)) return;
    if (!hasDropFiles(e.dataTransfer) && !hasWorkspaceDrag(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragOver(true);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (isSplitOnlyDrag(e)) return;
    if (!hasDropFiles(e.dataTransfer) && !hasWorkspaceDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = (e: DragEvent<HTMLDivElement>) => {
    if (isSplitOnlyDrag(e)) return;
    if (!hasDropFiles(e.dataTransfer) && !hasWorkspaceDrag(e)) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragOver(false);
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    dragDepthRef.current = 0;
    setDragOver(false);
    if (isSplitOnlyDrag(e)) return;
    const wsItem = readWorkspaceDrag(e);
    if (wsItem) {
      e.preventDefault(); e.stopPropagation(); endWorkspaceDrag();
      const targetPath = resolveSameHostWorkspaceDropPath(wsItem, agent.deviceId);
      if (!targetPath) { toast(CROSS_HOST_WORKSPACE_DROP_ERROR, true); return; }
      void sendInput(wrapBracketedPaste(`${shellQuotePath(targetPath)} `));
      requestAnimationFrame(() => termRef.current?.focus());
      return;
    }
    const dt = e.dataTransfer;
    if (!dt) return;
    const hasFileItem = Array.from(dt.items ?? []).some((item) => item.kind === "file");
    const hasPayload = hasDropFiles(dt) || (dt.files?.length ?? 0) > 0 || hasFileItem;
    if (!hasPayload) return;
    e.preventDefault();
    e.stopPropagation();

    const snapshot = snapshotDroppedDataTransfer(dt);
    void (async () => {
      const localHostId =
        localHostIdStore.get() ?? (native.available() ? await ensureLocalHostDeviceId() : null);
      if (native.available() && localHostId === agent.deviceId) {
        const osItems = filterTrustedOsDraggedItems(snapshot, await readOsDraggedPaths());
        if (osItems.length > 0) {
          await sendInput(wrapBracketedPaste(`${osItems.map((it) => shellQuotePath(it.path)).join(" ")} `));
          requestAnimationFrame(() => termRef.current?.focus());
          return;
        }
      }
      const safe = await collectDroppedFilesSafe(snapshot, { maxFiles: 6 });
      if (safe.files.length > 0) {
        await sendFilesToPty(safe.files);
        if (safe.skippedDirs.length > 0) {
          toast(`已跳过空文件夹：${safe.skippedDirs.join("、")}`, true);
        }
      } else if (safe.skippedDirs.length > 0 || safe.folderNames.length > 0) {
        const names = (safe.skippedDirs.length ? safe.skippedDirs : safe.folderNames).join("、");
        toast(`不支持直接上传空文件夹：${names}`, true);
      }
      requestAnimationFrame(() => termRef.current?.focus());
    })();
  };

  const wrapStyle = useMemo(
    () =>
      ({
        "--tp-term-bg": activeSpec.bg,
        "--tp-term-fg": activeSpec.fg,
        "--tp-term-scroll": activeSpec.mode === "light" ? "rgba(0, 0, 0, 0.22)" : "rgba(255, 255, 255, 0.18)",
        "--tp-term-scroll-hover": activeSpec.mode === "light" ? "rgba(0, 0, 0, 0.42)" : "rgba(255, 255, 255, 0.34)",
        "--tp-term-drop-bg": activeSpec.mode === "light" ? "rgba(255, 255, 255, 0.88)" : "rgba(23, 25, 29, 0.86)",
        "--tp-term-drop-fg": activeSpec.mode === "light" ? "#25272c" : "#f0f0f2",
      }) as CSSProperties,
    [activeSpec.bg, activeSpec.fg, activeSpec.mode],
  );

  return (
    <div
      ref={wrapRef}
      className={`tp-term-wrap${dragOver ? " drop-over" : ""}`}
      style={wrapStyle}
      onMouseDown={(e) => {
        if ((e.target as HTMLElement | null)?.closest("[data-term-ctx-menu]")) return;
        if (ctxMenu) setCtxMenu(null);
        if ((e.target as HTMLElement | null)?.closest(".tp-term-search")) return;
        focusTerminalWithoutScroll(termRef.current);
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const term = termRef.current;
        const hostEl = hostRef.current;
        const cell = term && hostEl ? resolvePointerCell(hostEl, term, e.clientX, e.clientY, false) : null;
        const link = cell?.link;
        if (Date.now() - ctrlLinkConsumedAtRef.current < 400 || (e.ctrlKey && link)) {
          if (e.ctrlKey && link && Date.now() - ctrlLinkConsumedAtRef.current >= 400) {
            activateTerminalLink(link, e.altKey || e.shiftKey, cell?.absRow);
          }
          return;
        }
        const kind = classifyTerminalLink(link ?? "", linkOrigin());
        const open = (external: boolean) => {
          setCtxMenu(null);
          if (link) activateTerminalLink(link, external, cell?.absRow);
        };
        const lineText = term && cell ? readLogicalLineText(term.buffer.active, cell.absRow).trim() : "";
        setCtxMenu({
          x: e.clientX,
          y: e.clientY,
          ...(link && kind !== "blocked" ? { link: { text: link, kind, open } } : {}),
          ...(lineText ? { lineText } : {}),
        });
      }}
      onPasteCapture={(e) => {
        if ((e.target as HTMLElement | null)?.closest(".tp-term-search")) return;
        const files = extractClipboardDataFiles(e.clipboardData);
        if (files.length > 0) {
          e.preventDefault();
          e.stopPropagation();
          void sendFilesToPty(files);
          return;
        }
        if (shouldProbeNativeClipboardForPaste(e.clipboardData)) {
          e.preventDefault();
          e.stopPropagation();
          let fallbackText = "";
          try {
            fallbackText = e.clipboardData?.getData("text/plain") ?? "";
          } catch {
            fallbackText = "";
          }
          void pasteNativeClipboardToPty(fallbackText);
        }
      }}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <div ref={hostRef} className="tp-term-host" data-ready="false" />
      <div ref={underlayRef} className="tp-term-underlay" aria-hidden />
      <div ref={overlayRef} className="tp-term-overlay" aria-hidden />
      {resizeHud ? (
        <div className="tp-resize-hud num" aria-hidden="true">
          {resizeHud.cols} × {resizeHud.rows}
        </div>
      ) : null}
      {searchOpen ? (
        <div
          className="tp-term-search"
          role="search"
          aria-label="搜索终端输出"
          data-testid="terminal-find-bar"
          onMouseDown={(e) => e.stopPropagation()}
        >
          <input
            ref={searchInputRef}
            type="text"
            placeholder="搜索终端输出…"
            value={searchQuery}
            spellCheck={false}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="off"
            {...searchIme.compositionProps}
            onBlur={searchIme.onBlur}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (searchIme.isBlocked(e)) return;
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                closeSearch();
              } else if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                if (searchMatches.length > 0) {
                  jumpToSearchMatch(searchMatches, searchIdx + (e.shiftKey ? -1 : 1));
                }
              }
            }}
          />
          <span
            className="tp-term-search-count"
            title={searchError}
            style={searchError ? { color: "var(--blush-text)" } : undefined}
          >
            {searchError
              ? "正则无效"
              : searchQuery
                ? searchMatches.length > 0
                  ? `${searchIdx + 1}/${searchMatches.length}`
                  : "无结果"
                : ""}
          </span>
          <button
            type="button"
            title="区分大小写"
            aria-label="区分大小写"
            aria-pressed={searchOptions.caseSensitive}
            style={searchOptions.caseSensitive ? TERM_SEARCH_TOGGLE_ACTIVE : TERM_SEARCH_TOGGLE_BASE}
            onClick={() =>
              setSearchOptions((prev) => ({ ...prev, caseSensitive: !prev.caseSensitive }))
            }
          >
            Aa
          </button>
          <button
            type="button"
            title="全词匹配"
            aria-label="全词匹配"
            aria-pressed={searchOptions.wholeWord}
            style={searchOptions.wholeWord ? TERM_SEARCH_TOGGLE_ACTIVE : TERM_SEARCH_TOGGLE_BASE}
            onClick={() =>
              setSearchOptions((prev) => ({ ...prev, wholeWord: !prev.wholeWord }))
            }
          >
            Ab
          </button>
          <button
            type="button"
            title="正则表达式"
            aria-label="正则表达式"
            aria-pressed={searchOptions.regex}
            style={searchOptions.regex ? TERM_SEARCH_TOGGLE_ACTIVE : TERM_SEARCH_TOGGLE_BASE}
            onClick={() =>
              setSearchOptions((prev) => ({ ...prev, regex: !prev.regex }))
            }
          >
            .*
          </button>
          <button
            type="button"
            className="v3-icon-btn small"
            aria-label="上一处"
            title="上一处 (Shift+Enter)"
            disabled={searchMatches.length === 0 || Boolean(searchError)}
            onClick={() => jumpToSearchMatch(searchMatches, searchIdx - 1)}
          >
            <ChevronUp size={13} />
          </button>
          <button
            type="button"
            className="v3-icon-btn small"
            aria-label="下一处"
            title="下一处 (Enter)"
            disabled={searchMatches.length === 0 || Boolean(searchError)}
            onClick={() => jumpToSearchMatch(searchMatches, searchIdx + 1)}
          >
            <ChevronDown size={13} />
          </button>
          <button
            type="button"
            className="v3-icon-btn small"
            aria-label="关闭搜索"
            title="关闭 (Esc)"
            onClick={closeSearch}
          >
            <X size={13} />
          </button>
        </div>
      ) : null}
      {ctxMenu ? (
        <div
          className="ctx-menu"
          data-term-ctx-menu
          role="menu"
          style={(() => { const r = clampFloatingRect({ x: ctxMenu.x, y: ctxMenu.y, width: 210, height: 360, viewportWidth: typeof window !== "undefined" ? window.innerWidth : 800, viewportHeight: typeof window !== "undefined" ? window.innerHeight : 600 }); return { left: r.left, top: r.top, zIndex: 2300 }; })()}
        >
          {ctxMenu.link ? (
            <>
              <button type="button" className="menu-item" onClick={() => ctxMenu.link!.open(false)}>
                {ctxMenu.link.kind === "remote-web" ? "在来源电脑打开" : ctxMenu.link.kind === "local-web" ? "在内置浏览器打开"
                  : ctxMenu.link.kind === "external" ? "打开链接" : "打开文件"}
              </button>
              {ctxMenu.link.kind === "local-web" ? (
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => ctxMenu.link!.open(true)}
                >
                  在系统浏览器打开
                </button>
              ) : null}
              <button
                type="button"
                className="menu-item"
                onClick={() => {
                  const target = ctxMenu.link!.text;
                  setCtxMenu(null);
                  void copyToClipboard(target).then((ok) => toast(ok ? "已复制链接" : "复制失败", !ok));
                }}
              >
                复制链接
              </button>
              <div className="menu-sep" />
            </>
          ) : null}
          <button
            type="button"
            className="menu-item"
            disabled={!termRef.current?.hasSelection()}
            onClick={() => {
              const t = termRef.current;
              if (t?.hasSelection()) {
                void copyToClipboard(t.getSelection()).then((ok) => toast(ok ? "已复制" : "复制失败", !ok));
              }
              setCtxMenu(null);
            }}
          >
            复制
          </button>
          {ctxMenu.lineText ? (
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                const line = ctxMenu.lineText!;
                setCtxMenu(null);
                void copyToClipboard(line).then((ok) => toast(ok ? "已复制当前行" : "复制失败", !ok));
              }}
            >
              复制当前行
            </button>
          ) : null}
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              termRef.current?.selectAll();
              setCtxMenu(null);
              termRef.current?.focus();
            }}
          >
            全选
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              setCtxMenu(null);
              void navigator.clipboard
                ?.readText()
                .then((text) => {
                  if (text) void sendInput(wrapBracketedPaste(text));
                })
                .catch(() => {});
              termRef.current?.focus();
            }}
          >
            粘贴
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              clearOverlaysRef.current?.();
              termRef.current?.clear();
              setCtxMenu(null);
              termRef.current?.focus();
            }}
          >
            清屏
          </button>
          <button
            type="button"
            className="menu-item"
            data-testid="term-ctx-reset-btn"
            onClick={() => {
              clearOverlaysRef.current?.();
              const t = termRef.current;
              if (t) {
                applyTerminalModeResetToXterm(
                  t,
                  kittyKeysRef.current,
                  (enabled) => {
                    bracketedPasteRef.current = enabled;
                  },
                  { softReset: true },
                );
              } else {
                kittyKeysRef.current.reset();
                bracketedPasteRef.current = false;
              }
              if (isTauri() && agent.source === "hc" && agent.deviceId === localHostIdStore.get()) {
                void native.localTermSanitizeShellTermios(agent.localId, true);
              }
              setCtxMenu(null);
              termRef.current?.focus();
            }}
          >
            重置终端
          </button>
          <div className="menu-sep" />
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              adjustFontSize("in");
              setCtxMenu(null);
            }}
          >
            放大字号
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              adjustFontSize("out");
              setCtxMenu(null);
            }}
          >
            缩小字号
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              adjustFontSize("reset");
              setCtxMenu(null);
            }}
          >
            重置字号
          </button>
          <div className="menu-sep" />
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              setCtxMenu(null);
              openSettingsFrame("look");
            }}
          >
            切换终端字体…
          </button>
        </div>
      ) : null}
      {modal}
    </div>
  );
}
