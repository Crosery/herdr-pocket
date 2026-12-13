const IME_PROCESS_KEY_CODE = 229;

export const CHAT_CTRL_C_BLOCKING_OVERLAY_SELECTOR =
  '[role="dialog"]:not([data-state="closed"]):not([hidden]), [role="alertdialog"], [role="menu"][data-state="open"]';

export const CHAT_CTRL_C_EXCLUDED_REGION_SELECTOR =
  '.session-portal-pip, [data-testid="pane-find-bar"], [role="search"], [role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"]';

export interface ChatCtrlCKeyLike {
  key: string;
  code?: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  defaultPrevented?: boolean;
}

export interface ChatCtrlCGuardInput extends ChatCtrlCKeyLike {
  activeMode: "chat" | "term";
  visible: boolean;
  focused: boolean;
  hostOnline: boolean;
  isShell: boolean;
  exitedToShell: boolean;
  sessionEnded: boolean;
  viewingSubagent: boolean;
  hasBlockingOverlay: boolean;
  targetInsideChatPane: boolean;
  targetIsComposer: boolean;
  targetIsOtherEditable: boolean;
  targetIsDocumentBody: boolean;
  hasTextSelection: boolean;
  imeGuarded?: boolean;
}

/**
 * Returns true when an unmodified Ctrl+C press in ChatUI should forward SIGINT
 * (`ctrl+c` / `\x03`) to the active Agent's PTY instead of running browser Copy.
 *
 * Parity rule with `TerminalSurface`:
 * - Non-empty text selection in the composer or chat timeline preserves native Copy.
 * - Empty selection inside the active ChatUI composer, `.chat-pane-layer`, or unfocused
 *   document body while this ChatUI pane is focused forwards `ctrl+c` in both `working`
 *   and `idle`/`done` states so double `Ctrl+C` exits interactive CLIs cleanly.
 */
export function shouldForwardChatCtrlC(input: ChatCtrlCGuardInput): boolean {
  if (input.defaultPrevented) return false;
  if (!input.ctrlKey || input.metaKey || input.altKey || input.shiftKey) return false;
  if (input.repeat || input.isComposing || input.imeGuarded || input.keyCode === IME_PROCESS_KEY_CODE) return false;
  const lower = input.key.toLowerCase();
  const isCKey = lower === "c" || input.key === "\x03" || input.code === "KeyC";
  if (!isCKey) return false;

  if (input.activeMode !== "chat") return false;
  if (!input.visible || !input.focused) return false;
  if (!input.hostOnline) return false;
  if (input.isShell || input.exitedToShell || input.sessionEnded) return false;
  if (input.viewingSubagent) return false;
  if (input.hasBlockingOverlay) return false;
  if (input.hasTextSelection) return false;
  if (input.targetIsOtherEditable) return false;

  return input.targetIsComposer || input.targetInsideChatPane || input.targetIsDocumentBody;
}

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
  contains?: (other: unknown) => boolean;
  selectionStart?: number | null;
  selectionEnd?: number | null;
}

interface DocumentLike {
  body?: unknown;
  documentElement?: unknown;
  activeElement?: unknown;
  querySelector?: (selector: string) => unknown;
  defaultView?: {
    getSelection?: () => { isCollapsed?: boolean; toString: () => string } | null;
  } | null;
}

function asElementLike(value: unknown): ElementLike | null {
  return value && typeof value === "object" ? (value as ElementLike) : null;
}

export function isOtherEditableTarget(
  target: unknown,
  composerEl: unknown,
  activeElement?: unknown,
): boolean {
  const candidates = [target, activeElement];
  for (const raw of candidates) {
    const el = asElementLike(raw);
    if (!el || raw === composerEl) continue;
    const tag = (el.tagName ?? "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (el.isContentEditable) return true;
    const ce = el.getAttribute?.("contenteditable");
    if (ce !== null && ce !== undefined && ce !== "false") return true;
    if (el.closest?.('.xterm, [contenteditable="true"], [contenteditable=""]')) return true;
  }
  return false;
}

export function hasActiveChatTextSelection(
  target: unknown,
  composerEl: unknown,
  doc: DocumentLike | null | undefined,
): boolean {
  const activeEl = doc?.activeElement ?? null;
  const textTargets = [target, activeEl];
  for (const raw of textTargets) {
    const el = asElementLike(raw);
    if (!el) continue;
    const tag = (el.tagName ?? "").toUpperCase();
    if (tag === "TEXTAREA" || tag === "INPUT") {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      if (typeof start === "number" && typeof end === "number" && start !== end) {
        return true;
      }
    }
  }
  // If composer is focused, double-check its selection directly even if target differed.
  if (composerEl && (target === composerEl || activeEl === composerEl)) {
    const el = asElementLike(composerEl);
    if (el && typeof el.selectionStart === "number" && typeof el.selectionEnd === "number" && el.selectionStart !== el.selectionEnd) {
      return true;
    }
  }
  const sel = doc?.defaultView?.getSelection?.();
  if (sel && !sel.isCollapsed && sel.toString().length > 0) {
    return true;
  }
  return false;
}

export function resolveChatCtrlCDomContext(params: {
  target: unknown;
  chatPaneEl: unknown;
  composerEl: unknown;
  doc: DocumentLike | null | undefined;
  shellOverlayOpen: boolean;
  localModalOpen: boolean;
}): Pick<
  ChatCtrlCGuardInput,
  | "hasBlockingOverlay"
  | "targetInsideChatPane"
  | "targetIsComposer"
  | "targetIsOtherEditable"
  | "targetIsDocumentBody"
  | "hasTextSelection"
> {
  const { target, chatPaneEl, composerEl, doc, shellOverlayOpen, localModalOpen } = params;
  const activeEl = doc?.activeElement ?? null;
  const focusNode = target && target !== doc?.body && target !== doc?.documentElement ? target : activeEl ?? target;
  const focusEl = asElementLike(focusNode);
  const paneEl = asElementLike(chatPaneEl);

  const targetIsComposer = Boolean(composerEl && (target === composerEl || activeEl === composerEl));
  const targetEl = asElementLike(target);
  const activeElementLike = asElementLike(activeEl);
  const insideExcludedRegion = Boolean(
    focusEl?.closest?.(CHAT_CTRL_C_EXCLUDED_REGION_SELECTOR) ||
      targetEl?.closest?.(CHAT_CTRL_C_EXCLUDED_REGION_SELECTOR) ||
      activeElementLike?.closest?.(CHAT_CTRL_C_EXCLUDED_REGION_SELECTOR),
  );
  const targetInsideChatPane = Boolean(!insideExcludedRegion && paneEl && focusNode && paneEl.contains?.(focusNode));
  const targetIsDocumentBody = Boolean(
    !insideExcludedRegion &&
      (!focusNode || focusNode === doc?.body || focusNode === doc?.documentElement),
  );
  const targetIsOtherEditable = isOtherEditableTarget(target, composerEl, activeEl);
  const hasDomOverlay = Boolean(doc?.querySelector?.(CHAT_CTRL_C_BLOCKING_OVERLAY_SELECTOR));
  const hasTextSelection = hasActiveChatTextSelection(target, composerEl, doc);

  return {
    hasBlockingOverlay: shellOverlayOpen || localModalOpen || hasDomOverlay,
    targetInsideChatPane,
    targetIsComposer,
    targetIsOtherEditable,
    targetIsDocumentBody,
    hasTextSelection,
  };
}
