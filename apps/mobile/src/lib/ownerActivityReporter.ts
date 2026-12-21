/**
 * Lightweight, privacy-safe owner presence reporter for Mobile (iOS / Android) clients.
 *
 * Reports throttled (`OWNER_ACTIVITY_REPORT_THROTTLE_MS = 5_000`) `viewer_activity` frames on
 * AppState foreground focus, route transitions, typing start, and task actions.
 * Strictly NEVER transmits raw user input text or credentials.
 */
import { AppState, type AppStateStatus } from "react-native";
import {
  createViewerActivityThrottler,
  type OwnerPocketSurface,
  type ViewerActivityKind,
  type ViewerActivityThrottler,
} from "@herdr-pocket/protocol";
import { sendViewerActivity } from "./relay";

export function createMobileOwnerActivityController(opts?: {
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
}): ViewerActivityThrottler {
  return createViewerActivityThrottler({
    surface: opts?.surface ?? "mobile",
    throttleMs: opts?.throttleMs,
    now: opts?.now,
    send: opts?.send ?? sendViewerActivity,
  });
}

const defaultMobileController = createMobileOwnerActivityController();

/** Reports a throttled, privacy-safe mobile owner activity signal to Relay. */
export function reportMobileOwnerActivity(
  kind: ViewerActivityKind,
  label?: string,
  agentKey?: string,
): boolean {
  return defaultMobileController.report(kind, label, agentKey);
}

/** Subscribes to React Native `AppState` foreground transitions to emit `app_focus`. */
export function installMobileOwnerActivityReporter(): () => void {
  const sub = AppState.addEventListener("change", (nextState: AppStateStatus) => {
    if (nextState === "active") {
      defaultMobileController.report("app_focus", "回到前台");
    }
  });
  return () => {
    sub.remove();
  };
}
