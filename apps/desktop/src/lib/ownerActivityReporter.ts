/**
 * Lightweight, privacy-safe owner presence reporter for Desktop / HarmonyOS / Web clients.
 *
 * Emits throttled (`OWNER_ACTIVITY_REPORT_THROTTLE_MS = 5_000`) `viewer_activity` frames over
 * the active Relay WebSocket on window focus, view switches, typing start, and task actions.
 * Strictly NEVER reads or transmits input text, typed keys, or password/sensitive field content.
 */
import {
  createViewerActivityThrottler,
  type OwnerPocketSurface,
  type ViewerActivityKind,
  type ViewerActivityThrottler,
} from "@herdr-pocket/protocol";
import { isH5Web, isHarmony } from "./bridge";
import { onPageContextChanged } from "./pageTelemetry";
import { sendViewerActivity } from "./relay";

export interface DesktopActivityReportOptions {
  throttleMs?: number;
  now?: () => number;
  surface?: OwnerPocketSurface;
  send?: (frame: {
    surface: OwnerPocketSurface;
    kind: ViewerActivityKind;
    label?: string;
    agentKey?: string;
    ts?: number;
  }) => boolean;
}

function detectDesktopSurface(): OwnerPocketSurface {
  if (isHarmony()) return "harmony";
  if (isH5Web()) return "web";
  return "desktop";
}

function isSensitiveInputElement(el: Element): boolean {
  if (el.closest?.("[data-sensitive='true']")) return true;
  if (el.tagName.toLowerCase() === "input") {
    const type = (el.getAttribute("type") || "text").toLowerCase();
    if (type === "password") return true;
  }
  return false;
}

function safeTypingTargetLabel(el: Element): string {
  if (isSensitiveInputElement(el)) return "输入框";
  if (el.classList.contains("xterm-helper-textarea") || el.closest?.(".xterm")) {
    return "终端输入";
  }
  return "输入中";
}

/** Creates a deterministic, throttled activity reporter backed by the protocol SSOT throttler. */
export function createDesktopOwnerActivityController(
  opts: DesktopActivityReportOptions = {},
): ViewerActivityThrottler {
  return createViewerActivityThrottler({
    surface: opts.surface ?? detectDesktopSurface,
    throttleMs: opts.throttleMs,
    now: opts.now,
    send: opts.send ?? sendViewerActivity,
  });
}

const defaultController = createDesktopOwnerActivityController();

/** Reports an explicit privacy-safe owner activity event (e.g., task action) from Desktop UI. */
export function reportDesktopOwnerActivity(
  kind: ViewerActivityKind,
  label?: string,
  agentKey?: string,
): boolean {
  return defaultController.report(kind, label, agentKey);
}

/** Installs global focus, visibility, view-switch, and privacy-safe typing listeners. */
export function installDesktopOwnerActivityReporter(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  const onFocus = () => {
    defaultController.report("app_focus", "窗口聚焦");
  };

  const onVisibility = () => {
    if (document.visibilityState === "visible") {
      defaultController.report("app_focus", "回到前台");
    }
  };

  const onInputStart = (ev: Event) => {
    const rawTarget = ev.target;
    if (typeof Element === "undefined" || !(rawTarget instanceof Element)) return;
    const tag = rawTarget.tagName.toLowerCase();
    const isEditable =
      tag === "textarea" ||
      tag === "input" ||
      (rawTarget as HTMLElement).isContentEditable ||
      rawTarget.classList.contains("xterm-helper-textarea");
    if (!isEditable) return;
    // Strictly never read input `.value` or keystrokes — only emit a generic safe label.
    defaultController.report("typing", safeTypingTargetLabel(rawTarget));
  };

  const offPage = onPageContextChanged((ctx) => {
    defaultController.report("view_switch", ctx.pagePath);
  });

  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisibility);
  document.addEventListener("input", onInputStart, true);

  return () => {
    offPage();
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisibility);
    document.removeEventListener("input", onInputStart, true);
  };
}
