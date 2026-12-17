import { configKeySpec } from "@herdr-pocket/protocol";

/** Reuse labels from the same configuration schema as the controls. */
export function lookSettings(desktop: boolean) {
  const keys = [
    "general.textScale",
    "general.fontFamily",
    "general.chatDisplayMode",
    "general.portalDisplayMode",
    "general.showShells",
    "terminal.fontFamily",
    "terminal.fontSize",
    "terminal.lineHeight",
    "terminal.fontWeight",
    "terminal.cursorBlink",
    "terminal.autoSwitchToChat",
  ];
  if (desktop) keys.push("general.launchAtLogin", "general.closeToTray", "general.useLocalLogin");
  return keys.map((key) => configKeySpec(key)?.label).join(" ");
}

/** An open queue owns navigation even if no row matches the filter. */
export function nextVisibleAttention<T extends { category: string }>(
  items: readonly T[],
  filter: string | undefined,
  peek: T | null,
) {
  if (!filter) return items[0] ?? peek ?? undefined;
  return filter === "all" ? items[0] : items.find((item) => item.category === filter);
}

export function canInterruptFocused(status: string | undefined, focused: boolean, obscured: boolean) {
  return status === "working" && focused && !obscured;
}

export function nextSetting<T>(items: readonly T[], index: number, key: string) {
  const count = items.length;
  if (count === 0) return;
  if (key === "Home" || key === "Enter") return items[0];
  if (key === "End") return items[count - 1];
  if (key === "ArrowUp") return items[index <= 0 ? count - 1 : index - 1];
  if (key === "ArrowDown") return items[(index + 1) % count];
}
