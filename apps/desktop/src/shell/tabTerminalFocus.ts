import type { MouseEvent } from "react";
import { getActivePointerCount } from "../lib/focusGuard";

/**
 * Mouse-down activates a tab before the browser focuses the tab itself. A warm
 * terminal's activation guard correctly leaves that control alone. Only a
 * completed pointer click can hand this particular tab's focus to its terminal.
 */
export function handOffTerminalTabClick(event: MouseEvent<HTMLDivElement>, overlayCount: number): void {
  const tab = event.currentTarget;
  const doc = tab.ownerDocument;
  if (event.defaultPrevented || event.button !== 0 || event.detail !== 1 ||
      doc.activeElement !== tab || tab.getAttribute("aria-selected") !== "true") return;
  if (overlayCount || getActivePointerCount() || doc.getSelection()?.isCollapsed === false) return;

  const layer = tab.closest(".v3-work")?.querySelector(
    '.v3-tab-layer.is-active .v3-pane.is-focused .term-pane-layer[aria-hidden="false"]',
  );
  if (!layer || layer.closest('[inert], [hidden], [aria-hidden="true"]') || layer.querySelector('[role="search"]')) return;
  const input = layer.querySelector<HTMLTextAreaElement>(".tp-term-host .xterm-helper-textarea");
  if (input?.getClientRects().length) input.focus({ preventScroll: true });
}
