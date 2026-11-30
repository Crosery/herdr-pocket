import type { Permission, Permissions } from "./native";

/**
 * macOS: a single-modifier wake hotkey (right Option, Fn) can be watched with either permission.
 * Input Monitoring allows a listen-only event tap; Accessibility alone allows a pass-through tap
 * (perms.rs `modifier_hotkey_state`). Accessibility survives app updates reliably, while an Input
 * Monitoring entry recorded for an older code signature can stay "denied" even with its switch on.
 */
export function modifierHotkeyState(perms: Pick<Permissions, "inputMonitoring" | "accessibility" | "modifierHotkey"> | null | undefined): Permission {
  if (!perms) return "unknown";
  if (perms.modifierHotkey) return perms.modifierHotkey;
  if (perms.inputMonitoring === "granted" || perms.accessibility === "granted") return "granted";
  return perms.inputMonitoring;
}

/** True when Input Monitoring itself is off but Accessibility already lets the hotkey work. */
export function inputMonitoringCoveredByAccessibility(
  perms: Pick<Permissions, "platform" | "inputMonitoring" | "accessibility" | "modifierHotkey"> | null | undefined,
): boolean {
  if (!perms || perms.platform !== "macos") return false;
  if (perms.inputMonitoring === "granted") return false;
  return perms.accessibility === "granted" && modifierHotkeyState(perms) === "granted";
}
