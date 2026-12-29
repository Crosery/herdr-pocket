/**
 * Zero-dependency tap telemetry hook so pure UI components (`ExperimentalTabBar`,
 * `MobileSessionRow`) can report tap latency without pulling logging/SecureStore modules.
 */
type MobileTapTracker = (target: string) => void;

let activeTracker: MobileTapTracker | null = null;

export function registerMobileTapTracker(tracker: MobileTapTracker | null): void {
  activeTracker = tracker;
}

export function notifyMobileTap(target: string): void {
  activeTracker?.(target);
}
