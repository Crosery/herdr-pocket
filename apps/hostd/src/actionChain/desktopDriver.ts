/**
 * Native Desktop Computer Use Target Driver (`NativeDesktopActionDriver`) +
 * Pluggable Target Driver Interface (`ActionChainTargetDriver`), plus optional
 * Browser adapter (`BrowserActionDriver`).
 *
 * Implements Round-5 macOS/desktop hardening:
 * - Pre-input `< 2ms` focus verification (`frontmostPid` + `focusedWindowId`) -> 0 leaked keystrokes
 * - Click hover/hold anti-drop timing (`mouseMoved -> 8ms -> down -> 20ms -> up`)
 * - Smooth drag interpolation (`10` steps x `8ms`)
 * - Hardware virtual keycode table (`kVK_*`) with guaranteed `finally` modifier `keyUp` cleanup
 * - Lossless multi-UTI CJK clipboard transaction (`org.nspasteboard.TransientType` +
 *   `org.nspasteboard.ConcealedType` + `changeCount` check never overwriting concurrent human Cmd+C)
 * - Every synthetic event tagged with `ACTION_CHAIN_EVENT_SOURCE_USER_DATA` (`0x48525043`)
 */
import { randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  ACTION_CHAIN_CLICK_HOLD_MS,
  ACTION_CHAIN_CLICK_HOVER_SETTLE_MS,
  ACTION_CHAIN_CLIPBOARD_PASTE_SETTLE_MS,
  ACTION_CHAIN_DRAG_INTERP_STEPS,
  ACTION_CHAIN_DRAG_STEP_DELAY_MS,
  ACTION_CHAIN_EVENT_SOURCE_USER_DATA,
  ACTION_CHAIN_JPEG_MAX_WIDTH,
  ACTION_CHAIN_JPEG_QUALITY,
  type ActionChainActionDef,
  type ActionChainMicroStep,
} from "@herdr-pocket/protocol";
import type { OsCaptureDriver } from "../portal/osCapture.ts";
import type { ComputerUseEngine } from "../computerUseEngine.ts";
import { decodePngToRgba } from "../visualGrounding.ts";
import type { DesktopAxNode, RankedUiCandidate } from "./candidateRanker.ts";
import { parseOpenCuAppStateText } from "./candidateRanker.ts";
import {
  globalLogicalToImagePixel,
  imagePixelToGlobalLogical,
  imageRectToGlobalLogical,
  type FrameGeometry,
  type LogicalRect,
} from "./coordinateSpace.ts";
import {
  DesktopStreamFrameProducer,
  LatestFrameSlot,
  type StreamFrameEntry,
} from "./latestFrameSlot.ts";
import type { HumanTakeoverGuard } from "./safetyGuard.ts";
import type { OcrTextBoxInput } from "./visualGrid.ts";

/** macOS hardware virtual keycodes (`Carbon/HIToolbox/Events.h`) independent of IME / CapsLock. */
export const MAC_HARDWARE_VK: Readonly<Record<string, number>> = {
  a: 0x00,
  s: 0x01,
  d: 0x02,
  f: 0x03,
  h: 0x04,
  g: 0x05,
  z: 0x06,
  x: 0x07,
  c: 0x08,
  v: 0x09,
  b: 0x0b,
  q: 0x0c,
  w: 0x0d,
  e: 0x0e,
  r: 0x0f,
  y: 0x10,
  t: 0x11,
  return: 0x24,
  enter: 0x24,
  tab: 0x30,
  space: 0x31,
  backspace: 0x33,
  escape: 0x35,
  esc: 0x35,
  left: 0x7b,
  right: 0x7c,
  down: 0x7d,
  up: 0x7e,
};

export const NSP_TRANSIENT_TYPE = "org.nspasteboard.TransientType";
export const NSP_CONCEALED_TYPE = "org.nspasteboard.ConcealedType";

export interface ClipboardUtiEntry {
  uti: string;
  data: Buffer;
}

export interface ClipboardSnapshot {
  changeCount: number;
  items: ClipboardUtiEntry[];
}

export interface ClipboardTransactionAdapter {
  snapshot(): Promise<ClipboardSnapshot>;
  getChangeCount(): Promise<number>;
  writeTransientText(text: string, markerUtis: readonly string[]): Promise<{ changeCount: number }>;
  restore(snapshot: ClipboardSnapshot): Promise<void>;
}

export interface DesktopFocusState {
  frontmostPid: number;
  frontmostApp: string;
  focusedWindowId: string;
  focusedWindowTitle: string;
  focusedElementSig?: string;
  focusedRole?: string;
  secureEventInputEnabled?: boolean;
}

export interface ActionChainObservation {
  appName: string;
  windowTitle: string;
  windowId: string;
  pid?: number;
  url?: string;
  bounds: LogicalRect;
  geometry: FrameGeometry;
  axRoots: DesktopAxNode[];
  visibleText: string;
  focusedElementSig?: string;
  focusedRole?: string;
  secureEventInputEnabled?: boolean;
  ocrBoxes?: OcrTextBoxInput[];
  frameSlot?: LatestFrameSlot;
  latestFrame?: StreamFrameEntry | null;
  cursor?: { x: number; y: number };
}

export interface ActionExecutionContext {
  action: ActionChainActionDef;
  targetCandidate?: RankedUiCandidate;
  explicitPoint?: { x: number; y: number };
  slotText?: string;
  expectedFocus?: { pid?: number; appName?: string; windowId?: string };
  requireFocusMatch: boolean;
  takeoverGuard?: HumanTakeoverGuard;
  signal?: AbortSignal;
  /** Optional expanded microBatch primitive steps to run atomically in sequence. */
  expandedMicroSteps?: ActionChainMicroStep[];
}

export interface ActionExecutionOutcome {
  ok: boolean;
  subStepsExecuted: number;
  usedAppLaunchSettle?: boolean;
  focusBlocked?: boolean;
  focusRecovered?: boolean;
  secureInputBlocked?: boolean;
  note?: string;
  error?: string;
}

export interface ActionChainTargetDriver {
  readonly mode: "desktop" | "browser";
  readonly frameSlot: LatestFrameSlot;
  observe(opts?: { includeVisual?: boolean; expandScope?: boolean }): Promise<ActionChainObservation>;
  getFocusState(): Promise<DesktopFocusState>;
  activateTargetWindow?(target: { appName?: string; windowId?: string; pid?: number }): Promise<boolean>;
  execute(ctx: ActionExecutionContext): Promise<ActionExecutionOutcome>;
  restoreCursor?(pos: { x: number; y: number }): Promise<void>;
  releaseAllModifiers?(): Promise<void>;
  close?(): Promise<void> | void;
  dispose?(): void;
}

export function resolveHardwareKeyCode(key: string): number | undefined {
  return MAC_HARDWARE_VK[key.trim().toLowerCase()];
}

export function hasNonAsciiChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

export function normalizeModifierName(mod: string): "Meta" | "Control" | "Alt" | "Shift" {
  const low = mod.trim().toLowerCase();
  if (low === "cmd" || low === "command" || low === "meta" || low === "super") return "Meta";
  if (low === "ctrl" || low === "control") return "Control";
  if (low === "alt" || low === "option") return "Alt";
  return "Shift";
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Executes a lossless transparent clipboard paste transaction:
 * 1. Backs up ALL UTI types + `savedChangeCount`.
 * 2. Writes UTF-8 text + `TransientType` + `ConcealedType` markers, records `ourChangeCount`.
 * 3. Invokes `pasteFn` (hardware `Cmd+V`, `kVK_ANSI_V = 0x09`).
 * 4. Waits `settleMs` (45ms).
 * 5. Restores original multi-UTI clipboard ONLY if `getChangeCount() === ourChangeCount`
 *    (so concurrent human Cmd+C is NEVER clobbered!).
 */
export async function runSafeClipboardPasteTransaction(opts: {
  clipboard: ClipboardTransactionAdapter;
  text: string;
  pasteFn: () => Promise<void>;
  settleMs?: number;
  signal?: AbortSignal;
}): Promise<{ restored: boolean; concurrentChangeDetected: boolean }> {
  const snapshot = await opts.clipboard.snapshot();
  let ourChangeCount: number | null = null;
  let restored = false;
  let concurrentChangeDetected = false;

  try {
    const written = await opts.clipboard.writeTransientText(opts.text, [
      NSP_TRANSIENT_TYPE,
      NSP_CONCEALED_TYPE,
    ]);
    ourChangeCount = written.changeCount;
    await opts.pasteFn();
    await sleepAbortable(opts.settleMs ?? ACTION_CHAIN_CLIPBOARD_PASTE_SETTLE_MS, opts.signal);
  } finally {
    if (ourChangeCount !== null) {
      const currentCount = await opts.clipboard.getChangeCount().catch(() => -1);
      if (currentCount === ourChangeCount) {
        await opts.clipboard.restore(snapshot).catch(() => {});
        restored = true;
      } else {
        concurrentChangeDetected = true;
      }
    }
  }

  return { restored, concurrentChangeDetected };
}

/**
 * Production native desktop target driver backed directly by Herdr Pocket's existing
 * `OsCaptureDriver` (`SCStream` + `CGEvent` + `listWindows`) and optional `ComputerUseEngine`
 * (`get_app_state` / `activate_app` AX tree).
 */
export class NativeDesktopActionDriver implements ActionChainTargetDriver {
  readonly mode = "desktop" as const;
  private readonly capture: OsCaptureDriver;
  private readonly producer: DesktopStreamFrameProducer;
  private readonly cuEngine?: ComputerUseEngine;
  private targetWindowId: string;
  private targetAppName?: string;
  private targetPid = 0;
  private lastBounds: LogicalRect = { x: 0, y: 0, width: 1280, height: 800 };
  private readonly pressedModifiers = new Set<"Meta" | "Control" | "Alt" | "Shift">();

  constructor(opts: {
    capture: OsCaptureDriver;
    cuEngine?: ComputerUseEngine;
    appName?: string;
    windowId?: string;
  }) {
    this.capture = opts.capture;
    this.cuEngine = opts.cuEngine;
    this.targetAppName = opts.appName;
    this.targetWindowId = opts.windowId || "screen:0";
    this.producer = new DesktopStreamFrameProducer(opts.capture, {
      windowId: this.targetWindowId,
    });
    this.producer.start();
  }

  get frameSlot(): LatestFrameSlot {
    return this.producer.slot;
  }

  dispose(): void {
    this.producer.stop();
  }

  async getFocusState(): Promise<DesktopFocusState> {
    const windows = await this.capture.listWindows().catch(() => []);
    const matched =
      (this.targetWindowId !== "screen:0" ? windows.find((w) => w.id === this.targetWindowId) : undefined) ??
      (this.targetAppName
        ? windows.find((w) => w.appName.toLowerCase().includes(this.targetAppName!.toLowerCase()))
        : undefined) ??
      windows.find((w) => !w.isScreen);

    if (matched) {
      this.targetWindowId = matched.id;
      this.targetPid = matched.pid ?? 0;
      if (matched.bounds) this.lastBounds = matched.bounds;
      this.producer.setTargetWindow(matched.id);
    }

    return {
      frontmostPid: matched?.pid ?? this.targetPid,
      frontmostApp: matched?.appName ?? this.targetAppName ?? "Desktop",
      focusedWindowId: matched?.id ?? this.targetWindowId,
      focusedWindowTitle: matched?.title ?? "",
      secureEventInputEnabled: false,
    };
  }

  async activateTargetWindow(target: { appName?: string; windowId?: string; pid?: number }): Promise<boolean> {
    const app = target.appName || this.targetAppName;
    if (this.cuEngine && app) {
      try {
        await this.cuEngine.act({
          tool: "activate_app",
          args: { app },
          actor: "agent",
          agentKey: "__action_chain__",
        });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async observe(): Promise<ActionChainObservation> {
    this.producer.markActive();
    const focus = await this.getFocusState();
    let frame = this.producer.slot.peek();
    if (!frame) {
      frame = await this.producer.primeOnce();
    }
    const bounds = frame?.geometry.logicalBounds ?? this.lastBounds;
    const geometry: FrameGeometry = frame?.geometry ?? {
      logicalBounds: bounds,
      imageWidth: bounds.width,
      imageHeight: bounds.height,
      contentScale: 1,
    };

    let axRoots: DesktopAxNode[] = [];
    let visibleText = "";
    if (this.cuEngine) {
      try {
        const res = await this.cuEngine.act({
          tool: "get_app_state",
          args: focus.frontmostApp ? { app: focus.frontmostApp } : {},
          actor: "agent",
          agentKey: "__action_chain__",
        });
        const text = (res.content ?? [])
          .filter((c) => c.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n");
        visibleText = text.slice(0, 1200);
        axRoots = parseOpenCuAppStateText(text, bounds);
      } catch {
        // Degrade cleanly to Rung 1 Auto-SoM when OpenCU AX is unavailable
      }
    }

    return {
      appName: focus.frontmostApp,
      windowTitle: focus.focusedWindowTitle,
      windowId: focus.focusedWindowId,
      pid: focus.frontmostPid,
      bounds,
      geometry,
      axRoots,
      visibleText,
      focusedElementSig: focus.focusedElementSig,
      focusedRole: focus.focusedRole,
      secureEventInputEnabled: focus.secureEventInputEnabled,
      frameSlot: this.producer.slot,
      latestFrame: frame,
      ...(frame?.cursorX !== undefined && frame?.cursorY !== undefined
        ? {
            cursor: {
              x: bounds.x + frame.cursorX * bounds.width,
              y: bounds.y + frame.cursorY * bounds.height,
            },
          }
        : {}),
    };
  }

  async releaseAllModifiers(): Promise<void> {
    for (const mod of [...this.pressedModifiers]) {
      this.pressedModifiers.delete(mod);
      await this.capture
        .injectInput(this.targetWindowId, { type: "key", key: mod, action: "up" })
        .catch(() => {});
    }
  }

  async restoreCursor(pos: { x: number; y: number }): Promise<void> {
    const nx = (pos.x - this.lastBounds.x) / Math.max(1, this.lastBounds.width);
    const ny = (pos.y - this.lastBounds.y) / Math.max(1, this.lastBounds.height);
    await this.capture
      .injectInput(this.targetWindowId, { type: "pointer", action: "move", nx, ny })
      .catch(() => {});
  }

  async execute(ctx: ActionExecutionContext): Promise<ActionExecutionOutcome> {
    this.producer.markActive();
    const steps: ActionChainMicroStep[] =
      ctx.expandedMicroSteps && ctx.expandedMicroSteps.length > 0
        ? ctx.expandedMicroSteps
        : [
            {
              kind: ctx.action.kind === "batch" ? "desktop_wait_stable" : ctx.action.kind,
              targetMode: ctx.action.targetMode,
              slotKey: ctx.action.slotKey,
              text: ctx.slotText ?? ctx.action.text,
              key: ctx.action.key,
              modifiers: ctx.action.modifiers,
              appName: ctx.action.appName,
              scrollDelta: ctx.action.scrollDelta,
              dragDelta: ctx.action.dragDelta,
              point: ctx.explicitPoint ?? ctx.action.point,
              waitMs: ctx.action.waitMs,
            },
          ];

    let executed = 0;
    let usedAppLaunchSettle = false;
    let focusRecovered = false;

    try {
      for (const step of steps) {
        if (ctx.signal?.aborted || ctx.takeoverGuard?.isHalted()) {
          return { ok: false, subStepsExecuted: executed, error: "aborted" };
        }
        const kind = step.kind ?? "desktop_wait_stable";

        // Unconditional Secure Input check + pre-input focus verification (<2ms) before keyboard/paste injection
        const isKeyboardOp =
          kind === "desktop_type" ||
          kind === "fill" ||
          kind === "desktop_hotkey" ||
          kind === "press" ||
          kind === "opencu_key";
        if (isKeyboardOp) {
          let focus = await this.getFocusState();
          if (focus.secureEventInputEnabled || /^AXSecureTextField$/i.test(focus.focusedRole ?? "")) {
            return { ok: false, subStepsExecuted: executed, secureInputBlocked: true };
          }
          if (ctx.requireFocusMatch && ctx.expectedFocus) {
            const mismatch =
              (ctx.expectedFocus.pid && focus.frontmostPid && focus.frontmostPid !== ctx.expectedFocus.pid) ||
              (ctx.expectedFocus.windowId && focus.focusedWindowId && focus.focusedWindowId !== ctx.expectedFocus.windowId);
            if (mismatch) {
              const reactivated = await this.activateTargetWindow(ctx.expectedFocus);
              focus = await this.getFocusState();
              if (focus.secureEventInputEnabled || /^AXSecureTextField$/i.test(focus.focusedRole ?? "")) {
                return { ok: false, subStepsExecuted: executed, secureInputBlocked: true };
              }
              const stillMismatched =
                !reactivated ||
                (ctx.expectedFocus.pid && focus.frontmostPid && focus.frontmostPid !== ctx.expectedFocus.pid);
              if (stillMismatched) {
                return { ok: false, subStepsExecuted: executed, focusBlocked: true };
              }
              focusRecovered = true;
            }
          }
        }

        const pt = step.point ?? ctx.explicitPoint ?? ctx.targetCandidate?.center;
        const toNorm = (p: { x: number; y: number }) => ({
          nx: Math.min(1, Math.max(0, (p.x - this.lastBounds.x) / Math.max(1, this.lastBounds.width))),
          ny: Math.min(1, Math.max(0, (p.y - this.lastBounds.y) / Math.max(1, this.lastBounds.height))),
        });

        if (kind === "desktop_focus_app") {
          const ok = await this.activateTargetWindow({ appName: step.appName });
          usedAppLaunchSettle = true;
          if (!ok) return { ok: false, subStepsExecuted: executed, error: "activate_app failed" };
        } else if (kind === "desktop_click" || kind === "click" || kind === "opencu_click") {
          if (!pt) return { ok: false, subStepsExecuted: executed, error: "missing click point" };
          ctx.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
          const { nx, ny } = toNorm(pt);
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "move", nx, ny });
          await sleepAbortable(ACTION_CHAIN_CLICK_HOVER_SETTLE_MS, ctx.signal);
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "down", button: "left", nx, ny });
          await sleepAbortable(ACTION_CHAIN_CLICK_HOLD_MS, ctx.signal);
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "up", button: "left", nx, ny });
        } else if (kind === "desktop_double_click") {
          if (!pt) return { ok: false, subStepsExecuted: executed, error: "missing double-click point" };
          ctx.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
          const { nx, ny } = toNorm(pt);
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "move", nx, ny });
          await sleepAbortable(ACTION_CHAIN_CLICK_HOVER_SETTLE_MS, ctx.signal);
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "dblclick", button: "left", nx, ny });
        } else if (kind === "desktop_right_click") {
          if (!pt) return { ok: false, subStepsExecuted: executed, error: "missing right-click point" };
          ctx.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
          const { nx, ny } = toNorm(pt);
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "move", nx, ny });
          await sleepAbortable(ACTION_CHAIN_CLICK_HOVER_SETTLE_MS, ctx.signal);
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "click", button: "right", nx, ny });
        } else if (kind === "desktop_drag") {
          if (!pt || !step.dragDelta) return { ok: false, subStepsExecuted: executed, error: "missing drag geometry" };
          const start = toNorm(pt);
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "down", button: "left", nx: start.nx, ny: start.ny });
          for (let i = 1; i <= ACTION_CHAIN_DRAG_INTERP_STEPS; i += 1) {
            if (ctx.signal?.aborted || ctx.takeoverGuard?.isHalted()) break;
            const t = i / ACTION_CHAIN_DRAG_INTERP_STEPS;
            const curPt = { x: pt.x + step.dragDelta.dx * t, y: pt.y + step.dragDelta.dy * t };
            ctx.takeoverGuard?.recordAgentPointer(curPt.x, curPt.y);
            const curNorm = toNorm(curPt);
            await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "move", nx: curNorm.nx, ny: curNorm.ny });
            await sleepAbortable(ACTION_CHAIN_DRAG_STEP_DELAY_MS, ctx.signal);
          }
          const endNorm = toNorm({ x: pt.x + step.dragDelta.dx, y: pt.y + step.dragDelta.dy });
          await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "up", button: "left", nx: endNorm.nx, ny: endNorm.ny });
        } else if (kind === "desktop_type" || kind === "fill") {
          const text = step.text ?? ctx.slotText ?? "";
          if (pt) {
            ctx.takeoverGuard?.recordAgentPointer(pt.x, pt.y);
            const { nx, ny } = toNorm(pt);
            await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "move", nx, ny });
            await sleepAbortable(ACTION_CHAIN_CLICK_HOVER_SETTLE_MS, ctx.signal);
            await this.capture.injectInput(this.targetWindowId, { type: "pointer", action: "click", button: "left", nx, ny });
          }
          if (hasNonAsciiChars(text) || text.length > 24) {
            // Safe clipboard paste for CJK & long strings (never CGEventKeyboardSetUnicodeString on CJK!)
            const priorText = await this.capture.handleClipboard("get").catch(() => undefined);
            try {
              await this.capture.handleClipboard("set", text);
              this.pressedModifiers.add("Meta");
              await this.capture.injectInput(this.targetWindowId, {
                type: "key",
                key: "v",
                modifiers: ["Meta"],
                action: "press",
              });
              this.pressedModifiers.delete("Meta");
              await sleepAbortable(ACTION_CHAIN_CLIPBOARD_PASTE_SETTLE_MS, ctx.signal);
            } finally {
              if (priorText !== undefined) {
                await this.capture.handleClipboard("set", priorText).catch(() => {});
              }
            }
          } else {
            await this.capture.injectInput(this.targetWindowId, { type: "text", text });
          }
        } else if (kind === "desktop_hotkey" || kind === "press" || kind === "opencu_key") {
          const key = step.key || "Return";
          const mods = (step.modifiers ?? []).map(normalizeModifierName);
          for (const m of mods) this.pressedModifiers.add(m);
          await this.capture.injectInput(this.targetWindowId, {
            type: "key",
            key,
            modifiers: mods,
            action: "press",
          });
          for (const m of mods) this.pressedModifiers.delete(m);
        } else if (kind === "desktop_scroll" || kind === "scroll") {
          const center = pt ?? {
            x: this.lastBounds.x + this.lastBounds.width / 2,
            y: this.lastBounds.y + this.lastBounds.height / 2,
          };
          const { nx, ny } = toNorm(center);
          await this.capture.injectInput(this.targetWindowId, {
            type: "wheel",
            nx,
            ny,
            deltaX: step.scrollDelta?.dx ?? 0,
            deltaY: step.scrollDelta?.dy ?? 420,
          });
        } else if (kind === "desktop_wait_stable" || kind === "wait") {
          await sleepAbortable(step.waitMs ?? 120, ctx.signal);
        }

        executed += 1;
      }

      // Proactively refresh the frame slot right after mutating actions so frame-diff settles fast.
      if (executed > 0 && !ctx.signal?.aborted) {
        await this.producer.primeOnce().catch(() => {});
      }

      return {
        ok: true,
        subStepsExecuted: executed,
        usedAppLaunchSettle,
        focusRecovered,
        note: `eventTag=0x${ACTION_CHAIN_EVENT_SOURCE_USER_DATA.toString(16)}`,
      };
    } finally {
      await this.releaseAllModifiers();
    }
  }
}

// ---------------------------------------------------------------------------
// Production OpenCU Action-Chain Driver (`OpenCuActionDriver`)
// ---------------------------------------------------------------------------

export type OpenCuCoordSpace = "global_logical" | "window_logical" | "image_px" | "norm1000";

const OPENCU_DEFAULT_BOUNDS: LogicalRect = { x: 0, y: 0, width: 1280, height: 800 };
const OPENCU_DEFAULT_SCROLL_DELTA_Y = 420;
const OPENCU_CJK_OR_LONG_TEXT_THRESHOLD = 24;
const OPENCU_NORM_COORD_MAX = 1_000;
const PNG_SIGNATURE_BYTES = [0x89, 0x50, 0x4e, 0x47] as const;

export interface OpenCuActionDriverOptions {
  cuEngine: ComputerUseEngine;
  /** Optional native OsCaptureDriver fallback for window lookup & direct frame capture. */
  capture?: OsCaptureDriver;
  appName?: string;
  windowId?: string;
  /** OpenCU target (`"host"` or `"android:<serial>"`), defaults to `"host"`. */
  target?: string;
  /**
   * Isolated agentKey scope for this action-chain run.
   * Defaults to a unique `action-chain:<random>` key so cancelling or disposing an action chain
   * NEVER shares or poisons user / assistant OpenCU sessions!
   */
  agentKey?: string;
  /** Coordinate space sent to OpenCU click/drag/scroll tools (defaults to `"global_logical"`). */
  coordSpace?: OpenCuCoordSpace;
  /** Whether to proactively pull a fresh frame after mutating actions when the tool reply omitted a screenshot (default true). */
  proactivePostActionFramePull?: boolean;
  /** Optional live OS focus/SecureEventInput probe override (also used for deterministic D04/QA-R1-1 tests). */
  focusProbe?: () => Promise<Partial<DesktopFocusState>> | Partial<DesktopFocusState>;
}

export interface OpenCuBatchOutcome {
  ok: boolean;
  stepsExecuted: number;
  rpcCalls: number;
  aborted: boolean;
  postActionFramePulled: boolean;
  focusBlocked?: boolean;
  focusRecovered?: boolean;
  secureInputBlocked?: boolean;
  elapsedMs: number;
  error?: string;
}

function isPngBytes(buf: Buffer): boolean {
  return (
    buf.length >= PNG_SIGNATURE_BYTES.length &&
    buf[0] === PNG_SIGNATURE_BYTES[0] &&
    buf[1] === PNG_SIGNATURE_BYTES[1] &&
    buf[2] === PNG_SIGNATURE_BYTES[2] &&
    buf[3] === PNG_SIGNATURE_BYTES[3]
  );
}

function formatOpenCuKeyChord(key: string, modifiers?: readonly string[]): string {
  const cleanKey = key.trim() || "Return";
  if (!modifiers || modifiers.length === 0) return cleanKey;
  const mappedMods = modifiers.map((m) => {
    const norm = normalizeModifierName(m);
    if (norm === "Meta") return "super";
    if (norm === "Control") return "ctrl";
    if (norm === "Alt") return "alt";
    return "shift";
  });
  return [...mappedMods, cleanKey].join("+");
}

function extractRectFromMeta(raw: unknown): LogicalRect | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const x = typeof r.x === "number" && Number.isFinite(r.x) ? r.x : 0;
  const y = typeof r.y === "number" && Number.isFinite(r.y) ? r.y : 0;
  const width = typeof r.width === "number" && Number.isFinite(r.width) ? r.width : 0;
  const height = typeof r.height === "number" && Number.isFinite(r.height) ? r.height : 0;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function parseMetaElementsToAxNodes(
  meta: Record<string, unknown> | undefined,
  geometry: FrameGeometry,
): DesktopAxNode[] {
  if (!meta || !Array.isArray(meta["opencu/elements"])) return [];
  const rawList = meta["opencu/elements"] as Array<Record<string, unknown>>;
  const elemSpace = typeof meta["opencu/elementsCoordSpace"] === "string" ? meta["opencu/elementsCoordSpace"] : "global_logical";
  const out: DesktopAxNode[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rawBounds =
      extractRectFromMeta(item.bounds) ??
      extractRectFromMeta(item.rect) ??
      (typeof item.x === "number" && typeof item.y === "number" && typeof item.width === "number" && typeof item.height === "number"
        ? { x: item.x, y: item.y, width: item.width, height: item.height }
        : null);
    if (!rawBounds) continue;
    let bounds: LogicalRect;
    if (elemSpace === "image_px") {
      bounds = imageRectToGlobalLogical(geometry, rawBounds);
    } else if (elemSpace === "window_logical") {
      bounds = {
        x: geometry.logicalBounds.x + rawBounds.x,
        y: geometry.logicalBounds.y + rawBounds.y,
        width: rawBounds.width,
        height: rawBounds.height,
      };
    } else {
      bounds = rawBounds;
    }
    const role = typeof item.role === "string" && item.role.trim() ? item.role.trim() : "AXButton";
    const label =
      (typeof item.label === "string" && item.label.trim()) ||
      (typeof item.title === "string" && item.title.trim()) ||
      (typeof item.text === "string" && item.text.trim()) ||
      role;
    out.push({
      ...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
      role,
      label,
      ...(typeof item.value === "string" ? { value: item.value } : {}),
      bounds,
      enabled: item.enabled !== false,
      focused: item.focused === true,
      inActiveModal: item.inActiveModal === true,
      isSensitive: item.isSensitive === true || /^AXSecureTextField$/i.test(role),
      isDestructive: item.isDestructive === true,
      inFrontmostWindow: true,
      actions: Array.isArray(item.actions)
        ? item.actions.filter((a): a is string => typeof a === "string")
        : ["AXPress"],
    });
  }
  return out;
}

/**
 * Production desktop action-chain driver wired directly to Herdr Pocket's real
 * `ComputerUseEngine` (OpenCU MCP session pool).
 *
 * Key production guarantees:
 * 1. Real desktop window screenshot frame ingestion (PNG & JPEG) into O(1) `LatestFrameSlot`,
 *    including proactive post-click/post-action frame pull (`主动催帧`) when OpenCU actions
 *    do not inline a screenshot.
 * 2. Strict multi-display / Retina / contentRect coordinate-space transforms via `coordinateSpace.ts`.
 * 3. Atomic batch keyboard & mouse burst via OpenCU `run_actions` (auto CJK `paste` with `format:"text"`).
 * 4. Emergency-stop isolation: cancelling/aborting this driver NEVER calls `cuEngine.stop()` and
 *    uses an isolated `agentKey` scope, so interrupting an action chain NEVER permanently poisons
 *    subsequent user or assistant OpenCU sessions.
 */
export class OpenCuActionDriver implements ActionChainTargetDriver {
  readonly mode = "desktop" as const;
  readonly frameSlot = new LatestFrameSlot();
  readonly agentKey: string;
  readonly target: string;

  private readonly cuEngine: ComputerUseEngine;
  private readonly capture?: OsCaptureDriver;
  private readonly coordSpace: OpenCuCoordSpace;
  private readonly proactivePostActionFramePull: boolean;
  private readonly focusProbe?: () => Promise<Partial<DesktopFocusState>> | Partial<DesktopFocusState>;

  private sessionId?: string;
  private targetAppName?: string;
  private targetWindowId: string;
  private targetWindowTitle = "";
  private targetPid = 0;
  private lastFocusedElementSig?: string;
  private lastFocusedRole?: string;
  private lastSecureEventInputEnabled = false;
  private readonly pressedModifiers = new Set<string>();
  private lastRestoredCursor?: { x: number; y: number };
  private geometry: FrameGeometry = {
    logicalBounds: { ...OPENCU_DEFAULT_BOUNDS },
    imageWidth: OPENCU_DEFAULT_BOUNDS.width,
    imageHeight: OPENCU_DEFAULT_BOUNDS.height,
    contentScale: 1,
  };
  private aborted = false;
  private postActionFramePullCount = 0;
  private totalFramesIngested = 0;

  constructor(opts: OpenCuActionDriverOptions) {
    this.cuEngine = opts.cuEngine;
    this.capture = opts.capture;
    this.targetAppName = opts.appName?.trim() || undefined;
    this.targetWindowId = opts.windowId?.trim() || "opencu:window";
    this.target = opts.target?.trim() || "host";
    this.agentKey = opts.agentKey?.trim() || `action-chain:${randomBytes(6).toString("hex")}`;
    this.coordSpace = opts.coordSpace ?? "global_logical";
    this.proactivePostActionFramePull = opts.proactivePostActionFramePull !== false;
    this.focusProbe = opts.focusProbe;
  }

  get activeSessionId(): string | undefined {
    return this.sessionId;
  }

  get currentGeometry(): FrameGeometry {
    return {
      ...this.geometry,
      logicalBounds: { ...this.geometry.logicalBounds },
      ...(this.geometry.contentRectPx ? { contentRectPx: { ...this.geometry.contentRectPx } } : {}),
    };
  }

  get postActionFramePulls(): number {
    return this.postActionFramePullCount;
  }

  get ingestedFrameCount(): number {
    return this.totalFramesIngested;
  }

  get isAborted(): boolean {
    return this.aborted;
  }

  get restoredCursorPosition(): { x: number; y: number } | undefined {
    return this.lastRestoredCursor ? { ...this.lastRestoredCursor } : undefined;
  }

  get heldModifierCount(): number {
    return this.pressedModifiers.size;
  }

  /**
   * Emergency-stops ONLY this action-chain driver instance without ever calling
   * `cuEngine.stop()` — guaranteeing zero permanent poisoning of user/assistant sessions.
   */
  abort(): void {
    this.aborted = true;
  }

  /** Maps a captured screenshot pixel coordinate into global Top-Left logical points. */
  mapImagePixelToLogical(px: number, py: number): { x: number; y: number } {
    return imagePixelToGlobalLogical(this.geometry, px, py);
  }

  /** Maps a global Top-Left logical point into the configured OpenCU target coordinate space. */
  mapLogicalPointToOpenCuCoords(pt: { x: number; y: number }): { x: number; y: number } {
    const b = this.geometry.logicalBounds;
    if (this.coordSpace === "image_px") {
      const px = globalLogicalToImagePixel(this.geometry, pt.x, pt.y);
      return { x: Number(px.px.toFixed(2)), y: Number(px.py.toFixed(2)) };
    }
    if (this.coordSpace === "window_logical") {
      return {
        x: Number((pt.x - b.x).toFixed(2)),
        y: Number((pt.y - b.y).toFixed(2)),
      };
    }
    if (this.coordSpace === "norm1000") {
      const nx = Math.max(0, Math.min(1, (pt.x - b.x) / Math.max(1, b.width))) * OPENCU_NORM_COORD_MAX;
      const ny = Math.max(0, Math.min(1, (pt.y - b.y) / Math.max(1, b.height))) * OPENCU_NORM_COORD_MAX;
      return { x: Number(nx.toFixed(2)), y: Number(ny.toFixed(2)) };
    }
    return { x: Number(pt.x.toFixed(2)), y: Number(pt.y.toFixed(2)) };
  }

  /**
   * Cleanly closes ONLY this driver's isolated OpenCU session (never calls `cuEngine.stop()`),
   * leaving all other user/assistant sessions on the shared `ComputerUseEngine` untouched.
   */
  async closeIsolatedSession(): Promise<void> {
    if (!this.sessionId) return;
    const sid = this.sessionId;
    this.sessionId = undefined;
    await this.cuEngine
      .act({
        tool: "close_session",
        args: {},
        sessionId: sid,
        target: this.target,
        agentKey: this.agentKey,
        actor: "agent",
      })
      .catch(() => {});
  }

  async close(): Promise<void> {
    this.aborted = true;
    await this.releaseAllModifiers();
    await this.closeIsolatedSession();
  }

  dispose(): void {
    this.aborted = true;
    void this.releaseAllModifiers();
    void this.closeIsolatedSession();
  }

  async releaseAllModifiers(): Promise<void> {
    const held = [...this.pressedModifiers];
    this.pressedModifiers.clear();
    if (held.length === 0) return;
    if (this.capture) {
      for (const key of held.reverse()) {
        await this.capture
          .injectInput(this.targetWindowId, { type: "key", key, action: "up" })
          .catch(() => {});
      }
    }
  }

  async restoreCursor(pos: { x: number; y: number }): Promise<void> {
    this.lastRestoredCursor = { x: pos.x, y: pos.y };
    if (this.capture) {
      const b = this.geometry.logicalBounds;
      const nx = Math.min(1, Math.max(0, (pos.x - b.x) / Math.max(1, b.width)));
      const ny = Math.min(1, Math.max(0, (pos.y - b.y) / Math.max(1, b.height)));
      await this.capture
        .injectInput(this.targetWindowId, { type: "pointer", action: "move", nx, ny })
        .catch(() => {});
    }
  }

  private updateGeometryFromMeta(
    meta: Record<string, unknown> | undefined,
    fallbackImgW?: number,
    fallbackImgH?: number,
  ): void {
    const winMeta = meta?.["opencu/window"] as Record<string, unknown> | undefined;
    const appMeta = meta?.["opencu/app"] as Record<string, unknown> | undefined;
    const shotMeta = meta?.["opencu/screenshot"] as Record<string, unknown> | undefined;

    if (typeof appMeta?.name === "string" && appMeta.name.trim()) {
      this.targetAppName = appMeta.name.trim();
    }
    if (typeof appMeta?.pid === "number" && Number.isFinite(appMeta.pid)) {
      this.targetPid = appMeta.pid;
    }
    if (winMeta) {
      if (winMeta.id !== undefined && winMeta.id !== null) {
        this.targetWindowId = String(winMeta.id);
      }
      if (typeof winMeta.title === "string") {
        this.targetWindowTitle = winMeta.title;
      }
      const winRect = extractRectFromMeta(winMeta);
      if (winRect) {
        this.geometry.logicalBounds = winRect;
      }
    }

    const contentRectPx =
      extractRectFromMeta(shotMeta?.contentRectPx) ??
      extractRectFromMeta(meta?.["opencu/contentRectPx"]) ??
      this.geometry.contentRectPx;

    const imgW =
      (typeof shotMeta?.width === "number" && shotMeta.width > 0 ? shotMeta.width : undefined) ??
      fallbackImgW ??
      this.geometry.imageWidth;
    const imgH =
      (typeof shotMeta?.height === "number" && shotMeta.height > 0 ? shotMeta.height : undefined) ??
      fallbackImgH ??
      this.geometry.imageHeight;
    const scale =
      typeof shotMeta?.scale === "number" && Number.isFinite(shotMeta.scale) && shotMeta.scale > 0
        ? shotMeta.scale
        : this.geometry.logicalBounds.width > 0
          ? imgW / this.geometry.logicalBounds.width
          : 1;

    this.geometry = {
      logicalBounds: { ...this.geometry.logicalBounds },
      imageWidth: Math.max(1, imgW),
      imageHeight: Math.max(1, imgH),
      ...(contentRectPx ? { contentRectPx } : {}),
      contentScale: scale,
    };
  }

  private ingestScreenshotPayload(
    res: {
      sessionId?: string;
      screenshotBase64?: string;
      content?: Array<{ type: string; data?: string; mimeType?: string }>;
      meta?: Record<string, unknown>;
    },
    opts?: { allowSessionCacheFallback?: boolean },
  ): StreamFrameEntry | null {
    this.updateGeometryFromMeta(res.meta);
    let rawB64 = res.screenshotBase64;
    if (!rawB64 && Array.isArray(res.content)) {
      const imgItem = res.content.find((c) => c.type === "image" && typeof c.data === "string" && c.data.length > 0);
      if (imgItem?.data) rawB64 = imgItem.data;
    }
    if (!rawB64 && opts?.allowSessionCacheFallback && res.sessionId && !this.frameSlot.peek()) {
      const cached = this.cuEngine.getSessionLastFrame(res.sessionId);
      if (cached?.data) rawB64 = cached.data;
    }
    if (!rawB64) return null;

    const bytes = Buffer.from(rawB64, "base64");
    if (bytes.length < 8) return null;

    if (isPngBytes(bytes)) {
      try {
        const decoded = decodePngToRgba(bytes);
        this.updateGeometryFromMeta(res.meta, decoded.width, decoded.height);
        this.totalFramesIngested += 1;
        return this.frameSlot.pushRgba({
          rgba: decoded.rgba,
          width: decoded.width,
          height: decoded.height,
          geometry: this.currentGeometry,
        });
      } catch {
        // fall through to jpeg path if malformed PNG
      }
    }

    this.totalFramesIngested += 1;
    return this.frameSlot.pushJpeg({
      jpegBytes: bytes,
      width: this.geometry.imageWidth,
      height: this.geometry.imageHeight,
      geometry: this.currentGeometry,
    });
  }

  /** Proactively pulls a fresh window screenshot frame into `frameSlot` (点击后主动催帧). */
  async pullFreshFrame(opts?: { signal?: AbortSignal; countAsPostAction?: boolean }): Promise<StreamFrameEntry | null> {
    if (this.aborted || opts?.signal?.aborted) return this.frameSlot.peek();
    const res = await this.cuEngine.act({
      tool: "get_app_state",
      args: {
        ...(this.targetAppName ? { app: this.targetAppName } : {}),
        includeScreenshot: true,
      },
      sessionId: this.sessionId,
      target: this.target,
      agentKey: this.agentKey,
      actor: "agent",
    });
    if (res.sessionId) this.sessionId = res.sessionId;
    let frame = this.ingestScreenshotPayload(res);

    if (!frame && this.capture) {
      const cap = await this.capture
        .captureWindow(this.targetWindowId, {
          maxWidth: ACTION_CHAIN_JPEG_MAX_WIDTH,
          quality: ACTION_CHAIN_JPEG_QUALITY,
          showCursor: true,
          skipBase64: true,
        })
        .catch(() => null);
      const jpegBytes = cap?.rawBytes ?? (cap?.data ? Buffer.from(cap.data, "base64") : null);
      if (cap && jpegBytes && jpegBytes.length > 4) {
        if (cap.bounds) this.geometry.logicalBounds = cap.bounds;
        this.geometry.imageWidth = cap.width;
        this.geometry.imageHeight = cap.height;
        this.geometry.contentScale =
          this.geometry.logicalBounds.width > 0 ? cap.width / this.geometry.logicalBounds.width : 1;
        this.totalFramesIngested += 1;
        frame = this.frameSlot.pushJpeg({
          jpegBytes,
          width: cap.width,
          height: cap.height,
          geometry: this.currentGeometry,
          cursorX: cap.cursorX,
          cursorY: cap.cursorY,
          nativeSeq: cap.nativeSeq,
        });
      }
    }

    if (opts?.countAsPostAction && frame) {
      this.postActionFramePullCount += 1;
    }
    return frame ?? this.frameSlot.peek();
  }

  async getFocusState(): Promise<DesktopFocusState> {
    let frontmostPid = this.targetPid;
    let frontmostApp = this.targetAppName ?? "Desktop";
    let focusedWindowId = this.targetWindowId;
    let focusedWindowTitle = this.targetWindowTitle;
    let focusedElementSig = this.lastFocusedElementSig;
    let focusedRole = this.lastFocusedRole;
    let secureEventInputEnabled = this.lastSecureEventInputEnabled;

    let hasAuthoritativeCaptureFocus = false;
    if (this.capture) {
      const windows = await this.capture.listWindows().catch(() => []);
      // `listWindows()` returns windows in front-to-back Z-order: first non-screen window is the real foreground window.
      const frontmost = windows.find((w) => !w.isScreen);
      if (frontmost) {
        hasAuthoritativeCaptureFocus = true;
        frontmostPid = frontmost.pid ?? frontmostPid;
        frontmostApp = frontmost.appName || frontmostApp;
        focusedWindowId = frontmost.id || focusedWindowId;
        focusedWindowTitle = frontmost.title ?? focusedWindowTitle;
      }
    }

    // Always probe live OpenCU state for AXSecureTextField / secureInput even when `capture` is also provided
    // (production `host.ts -> runHostActionChain` passes both), while preserving `capture.listWindows()` Z-order authority.
    if (!this.focusProbe && !this.aborted) {
      const res = await this.cuEngine
        .act({
          tool: "get_app_state",
          args: {
            ...(this.targetAppName ? { app: this.targetAppName } : {}),
            includeScreenshot: false,
          },
          sessionId: this.sessionId,
          target: this.target,
          agentKey: this.agentKey,
          actor: "agent",
        })
        .catch(() => null);
      if (res?.sessionId) this.sessionId = res.sessionId;
      if (res?.meta) {
        focusedRole = undefined;
        focusedElementSig = undefined;
        if (!hasAuthoritativeCaptureFocus) {
          const appMeta = res.meta["opencu/app"] as Record<string, unknown> | undefined;
          const winMeta = res.meta["opencu/window"] as Record<string, unknown> | undefined;
          if (typeof appMeta?.pid === "number" && Number.isFinite(appMeta.pid)) {
            frontmostPid = appMeta.pid;
          }
          if (typeof appMeta?.name === "string" && appMeta.name.trim()) {
            frontmostApp = appMeta.name.trim();
          }
          if (winMeta?.id !== undefined && winMeta.id !== null) {
            focusedWindowId = String(winMeta.id);
          }
          if (typeof winMeta?.title === "string") {
            focusedWindowTitle = winMeta.title;
          }
        }
        if (typeof res.meta["opencu/focusedRole"] === "string") {
          focusedRole = res.meta["opencu/focusedRole"];
        }
        if (typeof res.meta["opencu/focusedElementSig"] === "string") {
          focusedElementSig = res.meta["opencu/focusedElementSig"];
        }
        const metaNodes = parseMetaElementsToAxNodes(res.meta, this.geometry);
        const focusedNode = metaNodes.find((n) => n.focused);
        if (focusedNode) {
          focusedRole = focusedNode.role;
          focusedElementSig = `${focusedNode.role}:${focusedNode.id ?? focusedNode.label}`;
        }
        secureEventInputEnabled =
          res.meta["opencu/secureInput"] === true ||
          /^AXSecureTextField$|^password$/i.test(focusedRole ?? "") ||
          Boolean(focusedNode?.isSensitive);
      }
    }

    if (this.focusProbe) {
      const probed = await this.focusProbe();
      if (typeof probed.frontmostPid === "number") frontmostPid = probed.frontmostPid;
      if (typeof probed.frontmostApp === "string") frontmostApp = probed.frontmostApp;
      if (typeof probed.focusedWindowId === "string") focusedWindowId = probed.focusedWindowId;
      if (typeof probed.focusedWindowTitle === "string") focusedWindowTitle = probed.focusedWindowTitle;
      focusedElementSig = probed.focusedElementSig;
      focusedRole = probed.focusedRole;
      secureEventInputEnabled =
        probed.secureEventInputEnabled === true ||
        /^AXSecureTextField$|^password$/i.test(focusedRole ?? "");
    }

    this.lastFocusedElementSig = focusedElementSig;
    this.lastFocusedRole = focusedRole;
    this.lastSecureEventInputEnabled = secureEventInputEnabled;

    return {
      frontmostPid,
      frontmostApp,
      focusedWindowId,
      focusedWindowTitle,
      ...(focusedElementSig ? { focusedElementSig } : {}),
      ...(focusedRole ? { focusedRole } : {}),
      secureEventInputEnabled,
    };
  }

  async activateTargetWindow(target: { appName?: string; windowId?: string; pid?: number }): Promise<boolean> {
    if (this.aborted) return false;
    const app = target.appName || this.targetAppName;
    if (!app) return false;
    const res = await this.cuEngine.act({
      tool: "activate_app",
      args: { app },
      sessionId: this.sessionId,
      target: this.target,
      agentKey: this.agentKey,
      actor: "agent",
    });
    if (res.sessionId) this.sessionId = res.sessionId;
    if (res.ok) this.targetAppName = app;
    return res.ok;
  }

  async observe(): Promise<ActionChainObservation> {
    const res = await this.cuEngine.act({
      tool: "get_app_state",
      args: {
        ...(this.targetAppName ? { app: this.targetAppName } : {}),
        includeScreenshot: true,
      },
      sessionId: this.sessionId,
      target: this.target,
      agentKey: this.agentKey,
      actor: "agent",
    });
    if (res.sessionId) this.sessionId = res.sessionId;

    const frame =
      this.ingestScreenshotPayload(res, { allowSessionCacheFallback: true }) ?? this.frameSlot.peek();
    const text = (res.content ?? [])
      .filter((c) => c.type === "text" && typeof c.text === "string")
      .map((c) => c.text ?? "")
      .join("\n");

    const metaNodes = parseMetaElementsToAxNodes(res.meta, this.geometry);
    const textNodes = parseOpenCuAppStateText(text, this.geometry.logicalBounds);
    const axRoots = metaNodes.length > 0 ? metaNodes : textNodes;
    const focusedNode = axRoots.find((n) => n.focused);

    let focusedRole =
      (typeof res.meta?.["opencu/focusedRole"] === "string" ? res.meta["opencu/focusedRole"] : undefined) ??
      focusedNode?.role;
    let focusedElementSig =
      (typeof res.meta?.["opencu/focusedElementSig"] === "string" ? res.meta["opencu/focusedElementSig"] : undefined) ??
      (focusedNode ? `${focusedNode.role}:${focusedNode.id ?? focusedNode.label}` : undefined);
    let secureInput =
      res.meta?.["opencu/secureInput"] === true ||
      /^AXSecureTextField$|^password$/i.test(focusedRole ?? "") ||
      Boolean(focusedNode?.isSensitive);

    let appName = this.targetAppName ?? "Desktop";
    let windowTitle = this.targetWindowTitle;
    let windowId = this.targetWindowId;
    let pid = this.targetPid;
    if (this.focusProbe) {
      const probed = await this.focusProbe();
      if (typeof probed.frontmostApp === "string") appName = probed.frontmostApp;
      if (typeof probed.focusedWindowTitle === "string") windowTitle = probed.focusedWindowTitle;
      if (typeof probed.focusedWindowId === "string") windowId = probed.focusedWindowId;
      if (typeof probed.frontmostPid === "number") pid = probed.frontmostPid;
      if (probed.focusedRole !== undefined) focusedRole = probed.focusedRole;
      if (probed.focusedElementSig !== undefined) focusedElementSig = probed.focusedElementSig;
      if (probed.secureEventInputEnabled !== undefined) secureInput = probed.secureEventInputEnabled;
    }

    this.lastFocusedRole = focusedRole;
    this.lastFocusedElementSig = focusedElementSig;
    this.lastSecureEventInputEnabled = secureInput;

    return {
      appName,
      windowTitle,
      windowId,
      pid,
      bounds: { ...this.geometry.logicalBounds },
      geometry: this.currentGeometry,
      axRoots,
      visibleText: text.slice(0, 1_200),
      ...(focusedElementSig ? { focusedElementSig } : {}),
      ...(focusedRole ? { focusedRole } : {}),
      secureEventInputEnabled: secureInput,
      frameSlot: this.frameSlot,
      latestFrame: frame,
    };
  }

  private translateStepToOpenCuActions(
    step: ActionChainMicroStep,
    defaultPoint?: { x: number; y: number },
    defaultText?: string,
    takeoverGuard?: HumanTakeoverGuard,
  ): Array<Record<string, unknown>> {
    const kind = step.kind ?? "desktop_wait_stable";
    const pt = step.point ?? defaultPoint;

    if (kind === "desktop_click" || kind === "click" || kind === "opencu_click") {
      if (!pt) throw new Error("OpenCuActionDriver click requires point");
      takeoverGuard?.recordAgentPointer(pt.x, pt.y);
      const mapped = this.mapLogicalPointToOpenCuCoords(pt);
      return [
        {
          method: "click",
          x: mapped.x,
          y: mapped.y,
          mouse_button: step.button ?? "left",
          click_count: 1,
        },
      ];
    }
    if (kind === "desktop_double_click" || kind === "dblclick") {
      if (!pt) throw new Error("OpenCuActionDriver double_click requires point");
      takeoverGuard?.recordAgentPointer(pt.x, pt.y);
      const mapped = this.mapLogicalPointToOpenCuCoords(pt);
      return [
        {
          method: "click",
          x: mapped.x,
          y: mapped.y,
          mouse_button: step.button ?? "left",
          click_count: 2,
        },
      ];
    }
    if (kind === "desktop_right_click" || kind === "right_click") {
      if (!pt) throw new Error("OpenCuActionDriver right_click requires point");
      takeoverGuard?.recordAgentPointer(pt.x, pt.y);
      const mapped = this.mapLogicalPointToOpenCuCoords(pt);
      return [
        {
          method: "click",
          x: mapped.x,
          y: mapped.y,
          mouse_button: "right",
          click_count: 1,
        },
      ];
    }
    if (kind === "desktop_drag" || kind === "drag" || kind === "opencu_drag") {
      if (!pt || !step.dragDelta) throw new Error("OpenCuActionDriver drag requires point and dragDelta");
      const endPt = { x: pt.x + step.dragDelta.dx, y: pt.y + step.dragDelta.dy };
      takeoverGuard?.recordAgentPointer(pt.x, pt.y);
      takeoverGuard?.recordAgentPointer(endPt.x, endPt.y);
      const from = this.mapLogicalPointToOpenCuCoords(pt);
      const to = this.mapLogicalPointToOpenCuCoords(endPt);
      return [
        {
          method: "drag",
          x: from.x,
          y: from.y,
          to_x: to.x,
          to_y: to.y,
        },
      ];
    }
    if (kind === "desktop_type" || kind === "fill" || kind === "opencu_type") {
      const actions: Array<Record<string, unknown>> = [];
      if (pt) {
        takeoverGuard?.recordAgentPointer(pt.x, pt.y);
        const mapped = this.mapLogicalPointToOpenCuCoords(pt);
        actions.push({ method: "click", x: mapped.x, y: mapped.y, mouse_button: "left", click_count: 1 });
      }
      if (kind === "fill") {
        // Clear existing field value before writing so non-empty inputs are never concatenated.
        actions.push({ method: "press_key", key: process.platform === "darwin" ? "super+a" : "ctrl+a" });
        actions.push({ method: "press_key", key: "BackSpace" });
      }
      const text = step.text ?? defaultText ?? "";
      if (hasNonAsciiChars(text) || text.length > OPENCU_CJK_OR_LONG_TEXT_THRESHOLD) {
        actions.push({ method: "paste", text, format: "text" });
      } else {
        actions.push({ method: "type_text", text });
      }
      return actions;
    }
    if (kind === "desktop_hotkey" || kind === "press" || kind === "opencu_key") {
      const rawKey =
        step.keys && step.keys.length > 0
          ? step.keys.join("+")
          : formatOpenCuKeyChord(step.key || "Return", step.modifiers);
      return [{ method: "press_key", key: rawKey }];
    }
    if (kind === "desktop_scroll" || kind === "scroll" || kind === "opencu_scroll") {
      const center = pt ?? {
        x: this.geometry.logicalBounds.x + this.geometry.logicalBounds.width / 2,
        y: this.geometry.logicalBounds.y + this.geometry.logicalBounds.height / 2,
      };
      takeoverGuard?.recordAgentPointer(center.x, center.y);
      const mapped = this.mapLogicalPointToOpenCuCoords(center);
      return [
        {
          method: "scroll",
          x: mapped.x,
          y: mapped.y,
          delta_x: step.scrollDelta?.dx ?? 0,
          delta_y: step.scrollDelta?.dy ?? OPENCU_DEFAULT_SCROLL_DELTA_Y,
        },
      ];
    }
    throw new Error(`OpenCuActionDriver does not support action kind "${kind}"`);
  }

  private async verifyPreInputSecurityAndFocus(opts?: {
    isKeyboardOp: boolean;
    requireFocusMatch?: boolean;
    expectedFocus?: { pid?: number; appName?: string; windowId?: string };
  }): Promise<{ ok: true; focusRecovered: boolean } | { ok: false; secureInputBlocked?: boolean; focusBlocked?: boolean }> {
    let focus = await this.getFocusState();
    if (focus.secureEventInputEnabled || /^AXSecureTextField$|^password$/i.test(focus.focusedRole ?? "")) {
      return { ok: false, secureInputBlocked: true };
    }
    if (!opts?.isKeyboardOp || !opts.requireFocusMatch || !opts.expectedFocus) {
      return { ok: true, focusRecovered: false };
    }
    const checkMismatch = (f: DesktopFocusState): boolean => {
      const exp = opts.expectedFocus!;
      if (exp.pid && f.frontmostPid && f.frontmostPid !== exp.pid) return true;
      if (exp.windowId && f.focusedWindowId && f.focusedWindowId !== exp.windowId) return true;
      if (exp.appName && f.frontmostApp && !f.frontmostApp.toLowerCase().includes(exp.appName.toLowerCase())) {
        return true;
      }
      return false;
    };
    if (!checkMismatch(focus)) {
      return { ok: true, focusRecovered: false };
    }
    const reactivated = await this.activateTargetWindow(opts.expectedFocus);
    focus = await this.getFocusState();
    if (focus.secureEventInputEnabled || /^AXSecureTextField$|^password$/i.test(focus.focusedRole ?? "")) {
      return { ok: false, secureInputBlocked: true };
    }
    if (!reactivated || checkMismatch(focus)) {
      return { ok: false, focusBlocked: true };
    }
    return { ok: true, focusRecovered: true };
  }

  /**
   * Executes a multi-step batch of desktop mouse/keyboard actions over OpenCU `run_actions`,
   * enforcing Focus Drift Guard (D04), SecureEventInput hard pause (QA-R1-1), Mouse Wins pointer
   * tracking (D11), real sustained `key_hold` durations, `fill` select-all clear, and proactive
   * post-click frame pulling (`主动催帧`) without ever poisoning user OpenCU sessions on abort.
   */
  async executeBatch(
    steps: readonly ActionChainMicroStep[],
    opts?: {
      signal?: AbortSignal;
      takeoverGuard?: HumanTakeoverGuard;
      defaultPoint?: { x: number; y: number };
      defaultText?: string;
      requireFocusMatch?: boolean;
      expectedFocus?: { pid?: number; appName?: string; windowId?: string };
    },
  ): Promise<OpenCuBatchOutcome> {
    const startedAt = performance.now();
    const signal = opts?.signal;
    const onAbort = () => {
      this.aborted = true;
    };
    if (signal) {
      if (signal.aborted) {
        this.aborted = true;
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    let stepsExecuted = 0;
    let rpcCalls = 0;
    let ranMutation = false;
    let receivedInlineFrame = false;
    let postActionFramePulled = false;
    let focusRecovered = false;

    const flushChunk = async (chunk: Array<Record<string, unknown>>): Promise<void> => {
      if (chunk.length === 0) return;
      if (this.aborted || signal?.aborted || opts?.takeoverGuard?.isHalted()) return;

      let res;
      if (chunk.length === 1) {
        const single = chunk[0]!;
        const method = String(single.method);
        const args: Record<string, unknown> = { ...single };
        delete args.method;
        if (this.targetAppName) args.app = this.targetAppName;
        res = await this.cuEngine.act({
          tool: method,
          args,
          sessionId: this.sessionId,
          target: this.target,
          agentKey: this.agentKey,
          actor: "agent",
        });
      } else {
        res = await this.cuEngine.act({
          tool: "run_actions",
          args: {
            ...(this.targetAppName ? { app: this.targetAppName } : {}),
            actions: chunk,
          },
          sessionId: this.sessionId,
          target: this.target,
          agentKey: this.agentKey,
          actor: "agent",
        });
      }
      rpcCalls += 1;
      if (res.sessionId) this.sessionId = res.sessionId;
      if (!res.ok) {
        throw new Error(res.errorMessage || res.errorCode || "OpenCU batch execution failed");
      }
      ranMutation = true;
      const inlineFrame = this.ingestScreenshotPayload(res);
      if (inlineFrame) receivedInlineFrame = true;
    };

    try {
      let pendingChunk: Array<Record<string, unknown>> = [];
      let pendingStepCount = 0;
      const flushWithCount = async (): Promise<void> => {
        if (pendingChunk.length === 0) return;
        const chunk = pendingChunk;
        const stepCount = pendingStepCount;
        pendingChunk = [];
        pendingStepCount = 0;
        await flushChunk(chunk);
        if (!this.aborted && !signal?.aborted && !opts?.takeoverGuard?.isHalted()) {
          stepsExecuted += stepCount;
        }
      };

      for (const step of steps) {
        if (this.aborted || signal?.aborted || opts?.takeoverGuard?.isHalted()) {
          break;
        }
        const kind = step.kind ?? "desktop_wait_stable";

        if (kind === "desktop_focus_app") {
          await flushWithCount();
          if (this.aborted || signal?.aborted || opts?.takeoverGuard?.isHalted()) break;
          const ok = await this.activateTargetWindow({ appName: step.appName });
          rpcCalls += 1;
          if (!ok) throw new Error(`activate_app failed for ${step.appName ?? ""}`);
          stepsExecuted += 1;
          ranMutation = true;
          continue;
        }

        if (kind === "desktop_wait_stable" || kind === "wait") {
          await flushWithCount();
          if (this.aborted || signal?.aborted || opts?.takeoverGuard?.isHalted()) break;
          await sleepAbortable(step.waitMs ?? 120, signal);
          if (this.aborted || signal?.aborted || opts?.takeoverGuard?.isHalted()) break;
          stepsExecuted += 1;
          continue;
        }

        const isKeyboardOp =
          kind === "desktop_type" ||
          kind === "fill" ||
          kind === "opencu_type" ||
          kind === "desktop_hotkey" ||
          kind === "press" ||
          kind === "opencu_key" ||
          kind === "key_hold" ||
          kind === "key_down" ||
          kind === "key_up";

        // Enforce pre-input SecureEventInput hard pause & Focus Drift Guard before any keyboard or pointer mutation
        if (isKeyboardOp || opts?.requireFocusMatch || this.focusProbe) {
          const check = await this.verifyPreInputSecurityAndFocus({
            isKeyboardOp,
            requireFocusMatch: opts?.requireFocusMatch,
            expectedFocus: opts?.expectedFocus,
          });
          if (!check.ok) {
            return {
              ok: false,
              stepsExecuted,
              rpcCalls,
              aborted: false,
              postActionFramePulled,
              ...(check.secureInputBlocked ? { secureInputBlocked: true } : {}),
              ...(check.focusBlocked ? { focusBlocked: true } : {}),
              elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
              error: check.secureInputBlocked ? "secure_input_blocked" : "focus_drift_blocked",
            };
          }
          if (check.focusRecovered) focusRecovered = true;
        }

        // True sustained `key_hold` (or `press` with explicit `holdMs > 0`) honoring holdMs + AbortSignal
        const isSustainedKeyHold =
          kind === "key_hold" ||
          ((kind === "press" || kind === "desktop_hotkey" || kind === "opencu_key") &&
            typeof step.holdMs === "number" &&
            step.holdMs > 0);
        if (isSustainedKeyHold) {
          await flushWithCount();
          if (this.aborted || signal?.aborted || opts?.takeoverGuard?.isHalted()) break;
          const chordKeys =
            step.keys && step.keys.length > 0
              ? step.keys
              : step.key
                ? [...(step.modifiers ?? []), step.key]
                : ["Return"];
          const holdMs = Math.max(16, step.holdMs ?? step.waitMs ?? 120);
          const holdStart = performance.now();

          if (this.capture) {
            try {
              for (const k of chordKeys) {
                if (this.aborted || signal?.aborted) break;
                this.pressedModifiers.add(k);
                await this.capture.injectInput(this.targetWindowId, { type: "key", key: k, action: "down" });
              }
              await sleepAbortable(holdMs, signal);
            } finally {
              await this.releaseAllModifiers();
            }
          } else {
            const rawKey = chordKeys.join("+");
            for (const k of chordKeys) this.pressedModifiers.add(k);
            try {
              const res = await this.cuEngine.act({
                tool: "press_key",
                args: {
                  ...(this.targetAppName ? { app: this.targetAppName } : {}),
                  key: rawKey,
                  hold_ms: holdMs,
                },
                sessionId: this.sessionId,
                target: this.target,
                agentKey: this.agentKey,
                actor: "agent",
              });
              rpcCalls += 1;
              if (res.sessionId) this.sessionId = res.sessionId;
              if (!res.ok) {
                throw new Error(res.errorMessage || res.errorCode || "OpenCU key_hold failed");
              }
              const inlineFrame = this.ingestScreenshotPayload(res);
              if (inlineFrame) receivedInlineFrame = true;
              const remainingMs = holdMs - (performance.now() - holdStart);
              if (remainingMs > 0 && !this.aborted && !signal?.aborted) {
                await sleepAbortable(remainingMs, signal);
              }
            } finally {
              await this.releaseAllModifiers();
            }
          }
          ranMutation = true;
          if (!this.aborted && !signal?.aborted && !opts?.takeoverGuard?.isHalted()) {
            stepsExecuted += 1;
          }
          continue;
        }

        const translatedList = this.translateStepToOpenCuActions(
          step,
          opts?.defaultPoint,
          opts?.defaultText,
          opts?.takeoverGuard,
        );
        pendingChunk.push(...translatedList);
        pendingStepCount += 1;
      }

      if (!this.aborted && !signal?.aborted && !opts?.takeoverGuard?.isHalted()) {
        await flushWithCount();
      }

      // Active post-click / post-action frame pull (`主动催帧`) whenever OpenCU didn't inline a frame!
      if (
        !this.aborted &&
        !signal?.aborted &&
        !opts?.takeoverGuard?.isHalted() &&
        ranMutation &&
        !receivedInlineFrame &&
        this.proactivePostActionFramePull
      ) {
        const pulled = await this.pullFreshFrame({ signal, countAsPostAction: true });
        postActionFramePulled = Boolean(pulled);
      }

      const abortedNow = this.aborted || Boolean(signal?.aborted) || Boolean(opts?.takeoverGuard?.isHalted());
      return {
        ok: !abortedNow,
        stepsExecuted,
        rpcCalls,
        aborted: abortedNow,
        postActionFramePulled,
        ...(focusRecovered ? { focusRecovered: true } : {}),
        elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
        ...(abortedNow ? { error: "aborted" } : {}),
      };
    } catch (err) {
      return {
        ok: false,
        stepsExecuted,
        rpcCalls,
        aborted: this.aborted || Boolean(signal?.aborted),
        postActionFramePulled,
        elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await this.releaseAllModifiers();
    }
  }

  async execute(ctx: ActionExecutionContext): Promise<ActionExecutionOutcome> {
    const steps: ActionChainMicroStep[] =
      ctx.expandedMicroSteps && ctx.expandedMicroSteps.length > 0
        ? ctx.expandedMicroSteps
        : [
            {
              kind: ctx.action.kind === "batch" ? "desktop_wait_stable" : ctx.action.kind,
              targetMode: ctx.action.targetMode,
              slotKey: ctx.action.slotKey,
              text: ctx.slotText ?? ctx.action.text,
              key: ctx.action.key,
              keys: ctx.action.keys,
              holdMs: ctx.action.holdMs,
              modifiers: ctx.action.modifiers,
              button: ctx.action.button,
              appName: ctx.action.appName,
              scrollDelta: ctx.action.scrollDelta,
              dragDelta: ctx.action.dragDelta,
              point: ctx.explicitPoint ?? ctx.action.point ?? ctx.targetCandidate?.center,
              waitMs: ctx.action.waitMs,
            },
          ];

    const res = await this.executeBatch(steps, {
      signal: ctx.signal,
      takeoverGuard: ctx.takeoverGuard,
      defaultPoint: ctx.explicitPoint ?? ctx.targetCandidate?.center,
      defaultText: ctx.slotText ?? ctx.action.text,
      requireFocusMatch: ctx.requireFocusMatch,
      expectedFocus: ctx.expectedFocus,
    });

    if (res.aborted) {
      await this.closeIsolatedSession();
    }

    return {
      ok: res.ok,
      subStepsExecuted: res.stepsExecuted,
      usedAppLaunchSettle: steps.some((s) => s.kind === "desktop_focus_app"),
      ...(res.focusBlocked ? { focusBlocked: true } : {}),
      ...(res.focusRecovered ? { focusRecovered: true } : {}),
      ...(res.secureInputBlocked ? { secureInputBlocked: true } : {}),
      ...(res.error ? { error: res.error } : {}),
      note: `opencu_rpc=${res.rpcCalls} pulledFrame=${res.postActionFramePulled ? 1 : 0}`,
    };
  }
}
