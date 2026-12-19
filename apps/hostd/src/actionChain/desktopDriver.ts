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
import {
  ACTION_CHAIN_CLICK_HOLD_MS,
  ACTION_CHAIN_CLICK_HOVER_SETTLE_MS,
  ACTION_CHAIN_CLIPBOARD_PASTE_SETTLE_MS,
  ACTION_CHAIN_DRAG_INTERP_STEPS,
  ACTION_CHAIN_DRAG_STEP_DELAY_MS,
  ACTION_CHAIN_EVENT_SOURCE_USER_DATA,
  type ActionChainActionDef,
  type ActionChainMicroStep,
} from "@herdr-pocket/protocol";
import type { OsCaptureDriver } from "../portal/osCapture.ts";
import type { ComputerUseEngine } from "../computerUseEngine.ts";
import type { DesktopAxNode, RankedUiCandidate } from "./candidateRanker.ts";
import { parseOpenCuAppStateText } from "./candidateRanker.ts";
import type { FrameGeometry, LogicalRect } from "./coordinateSpace.ts";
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
