import type { StagedAttachment } from "./dropPreview";
import {
  shouldProbeNativeClipboardForPaste,
  stageOsDraggedItems,
  type ClipboardPasteProbeInput,
  type DraggedOsItem,
} from "./finderDrop";
import { native, type ClipboardAttachmentNative } from "./native";

export interface ChatPasteInsertRange {
  start: number;
  end: number;
  snapshotValue: string;
  /** True when the composer textarea held DOM focus when the paste/drop/pick started. */
  hadFocus?: boolean;
}

export interface ComposerSelectionSnapshot {
  value: string;
  start: number;
  end: number;
  direction: "forward" | "backward" | "none";
  hadFocus: boolean;
  selectionEpoch: number;
}

/**
 * Returns true when an async paste or attachment update may keep/restore focus on `textarea`:
 * - true if `textarea` is still `activeElement`;
 * - true if `hadFocus` was true AND focus fell back to `null` / `document.body` / `documentElement`
 *   (e.g. WebKit blur on reflow or an attachment remove button unmounting);
 * - strictly false whenever the user explicitly moved focus to another input, textarea, terminal,
 *   button, or modal dialog.
 */
export function shouldRestoreComposerFocus(
  textarea: HTMLTextAreaElement | null,
  activeElement: Element | null,
  hadFocus: boolean,
  body: Element | null = typeof document !== "undefined" ? document.body : null,
  documentElement: Element | null = typeof document !== "undefined" ? document.documentElement : null,
): boolean {
  if (!textarea) return false;
  if (activeElement === textarea) return true;
  if (!hadFocus) return false;
  return activeElement === null || activeElement === body || activeElement === documentElement;
}

/**
 * Returns true in a post-commit `requestAnimationFrame` ONLY when the textarea is still focused,
 * its value still matches `expectedValue`, the user did not explicitly navigate/click since the
 * programmatic write, and the browser erroneously reset the collapsed caret to index `0` while
 * `expectedCaret > 0`.
 */
export function shouldRecoverResetCaret(params: {
  isFocused: boolean;
  currentValue: string;
  expectedValue: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  expectedCaret: number;
  selectionEpoch?: number;
  expectedSelectionEpoch?: number;
}): boolean {
  if (!params.isFocused) return false;
  if (params.currentValue !== params.expectedValue) return false;
  if (
    params.selectionEpoch !== undefined &&
    params.expectedSelectionEpoch !== undefined &&
    params.selectionEpoch !== params.expectedSelectionEpoch
  ) {
    return false;
  }
  if (params.expectedCaret <= 0) return false;
  return params.selectionStart === 0 && params.selectionEnd === 0;
}

/**
 * Resolves the insertion `[start, end]` range when an async paste/drop finishes:
 * 1. Exact snapshot match -> honors the originally captured `[insertRange.start, insertRange.end]`.
 * 2. Interleaved typing or rapid multi-paste while focused -> uses the live textarea selection.
 * 3. Rapid multi-paste where focus briefly dropped to `body` after `hadFocus` -> uses `lastCaret`.
 * 4. Otherwise appends at `curInput.length`.
 */
export function resolveDeferredInsertionSelection(params: {
  curInput: string;
  insertRange?: ChatPasteInsertRange;
  isFocused: boolean;
  selectionStart: number | null;
  selectionEnd: number | null;
  lastCaret: number | null;
}): { start: number; end: number } {
  const { curInput, insertRange, isFocused, selectionStart, selectionEnd, lastCaret } = params;
  if (insertRange && curInput === insertRange.snapshotValue) {
    const start = Math.max(0, Math.min(curInput.length, insertRange.start));
    const end = Math.max(start, Math.min(curInput.length, insertRange.end));
    return { start, end };
  }
  if (isFocused) {
    const start = Math.max(0, Math.min(curInput.length, selectionStart ?? curInput.length));
    const end = Math.max(start, Math.min(curInput.length, selectionEnd ?? start));
    return { start, end };
  }
  if (insertRange?.hadFocus && typeof lastCaret === "number") {
    const clamped = Math.max(0, Math.min(curInput.length, lastCaret));
    return { start: clamped, end: clamped };
  }
  return { start: curInput.length, end: curInput.length };
}

/**
 * Maps `[selStart, selEnd]` cleanly from `prevInput` to `nextInput` after removing `removedToken`
 * so removing an attachment chip never resets the caret to `0` or jumps it to the end.
 */
export function computeCaretAfterTokenRemoval(
  prevInput: string,
  nextInput: string,
  removedToken: string,
  selStart: number,
  selEnd: number,
): { start: number; end: number } {
  const nextLen = nextInput.length;
  const tokenStart = removedToken ? prevInput.indexOf(removedToken) : -1;
  if (tokenStart < 0) {
    const start = Math.max(0, Math.min(nextLen, selStart));
    const end = Math.max(start, Math.min(nextLen, selEnd));
    return { start, end };
  }
  const tokenEnd = tokenStart + removedToken.length;
  const delta = prevInput.length - nextLen;
  const mapPos = (pos: number): number => {
    if (pos <= tokenStart) return Math.max(0, Math.min(nextLen, pos));
    if (pos >= tokenEnd) return Math.max(0, Math.min(nextLen, pos - delta));
    return Math.max(0, Math.min(nextLen, tokenStart));
  };
  const start = mapPos(selStart);
  const end = Math.max(start, mapPos(selEnd));
  return { start, end };
}

export function captureComposerSelectionSnapshot(
  textarea: HTMLTextAreaElement | null,
  activeElement: Element | null,
  selectionEpoch: number,
  extraFocusedContainer?: Element | null,
): ComposerSelectionSnapshot | null {
  if (!textarea) return null;
  const inExtra = Boolean(
    extraFocusedContainer && activeElement && extraFocusedContainer.contains(activeElement),
  );
  const hadFocus = activeElement === textarea || inExtra;
  const len = textarea.value.length;
  const start = Math.max(0, Math.min(len, textarea.selectionStart ?? len));
  const end = Math.max(start, Math.min(len, textarea.selectionEnd ?? start));
  const direction = (textarea.selectionDirection ?? "none") as "forward" | "backward" | "none";
  return {
    value: textarea.value,
    start,
    end,
    direction,
    hadFocus,
    selectionEpoch,
  };
}

/**
 * Refreshes a previously captured snapshot right before React commits an attachment strip mount/unmount:
 * returns `null` if the user explicitly moved focus to another input/modal, preserves `initialSnap`
 * if untouched, or updates to the live textarea selection if the user typed/navigated while awaiting.
 */
export function refreshComposerSelectionSnapshot(
  textarea: HTMLTextAreaElement | null,
  initialSnap: ComposerSelectionSnapshot | null,
  currentSelectionEpoch: number,
  activeElement: Element | null,
  body: Element | null = typeof document !== "undefined" ? document.body : null,
  documentElement: Element | null = typeof document !== "undefined" ? document.documentElement : null,
): ComposerSelectionSnapshot | null {
  if (!textarea) return null;
  const hadFocus = Boolean(initialSnap?.hadFocus || activeElement === textarea);
  if (!shouldRestoreComposerFocus(textarea, activeElement, hadFocus, body, documentElement)) {
    return null;
  }
  if (
    initialSnap &&
    textarea.value === initialSnap.value &&
    currentSelectionEpoch === initialSnap.selectionEpoch
  ) {
    return { ...initialSnap, hadFocus };
  }
  const len = textarea.value.length;
  const start = Math.max(0, Math.min(len, textarea.selectionStart ?? len));
  const end = Math.max(start, Math.min(len, textarea.selectionEnd ?? start));
  const direction = (textarea.selectionDirection ?? "none") as "forward" | "backward" | "none";
  return {
    value: textarea.value,
    start,
    end,
    direction,
    hadFocus,
    selectionEpoch: currentSelectionEpoch,
  };
}

export function isEditablePasteTarget(el: EventTarget | null): boolean {
  if (!el || typeof el !== "object") return false;
  const node = el as HTMLElement;
  const tag = node.tagName;
  if (tag === "TEXTAREA" || tag === "INPUT" || node.isContentEditable) return true;
  if (typeof node.closest === "function" && node.closest(".term-box, .xterm, .tp-term")) return true;
  return false;
}

/**
 * Determines whether a pane-level fallback `paste` event belongs to `paneRoot` without colliding
 * with its own composer `<textarea>` (which handles paste directly) or any other editable input,
 * textarea, contenteditable region, or terminal.
 */
export function isScopedPanePasteEligible(params: {
  paneRoot: HTMLElement | null;
  composerTextarea: HTMLTextAreaElement | null;
  eventTarget: EventTarget | null;
  activeElement: Element | null;
  selectionAnchorNode?: Node | null;
  allowBodyFallback?: boolean;
  body?: Element | null;
  documentElement?: Element | null;
  win?: EventTarget | null;
  doc?: EventTarget | null;
}): boolean {
  const {
    paneRoot,
    composerTextarea,
    eventTarget,
    activeElement,
    selectionAnchorNode,
    allowBodyFallback = false,
    body = typeof document !== "undefined" ? document.body : null,
    documentElement = typeof document !== "undefined" ? document.documentElement : null,
    win = typeof window !== "undefined" ? window : null,
    doc = typeof document !== "undefined" ? document : null,
  } = params;
  if (!paneRoot) return false;
  if (eventTarget === composerTextarea) return false;
  if (isEditablePasteTarget(eventTarget) || isEditablePasteTarget(activeElement)) return false;
  const targetNode =
    eventTarget && typeof eventTarget === "object" && "nodeType" in eventTarget
      ? (eventTarget as Node)
      : null;
  if (targetNode && paneRoot.contains(targetNode)) return true;
  if (activeElement && paneRoot.contains(activeElement)) return true;
  if (selectionAnchorNode && paneRoot.contains(selectionAnchorNode)) return true;
  if (
    allowBodyFallback &&
    (activeElement === null || activeElement === body || activeElement === documentElement) &&
    (eventTarget === null ||
      eventTarget === win ||
      eventTarget === doc ||
      eventTarget === body ||
      eventTarget === documentElement)
  ) {
    return true;
  }
  return false;
}

export interface ChatNativePasteContext {
  clipboardData: DataTransfer | ClipboardPasteProbeInput | null;
  preventDefault: () => void;
  agentDeviceId: string;
  existingAttachments: readonly StagedAttachment[];
  maxFiles: number;
  insertRange?: ChatPasteInsertRange;
  resolveLocalHostId: () => Promise<string | null>;
  stageAttachments: (added: StagedAttachment[], insertRange?: ChatPasteInsertRange) => void;
  handleFiles: (files: File[], insertRange?: ChatPasteInsertRange) => Promise<void> | void;
  onFallbackText?: (text: string, insertRange?: ChatPasteInsertRange) => void;
  onNotice?: (message: string, isError?: boolean) => void;
  /** Optional fence returning true when the originating composer has unmounted, hidden, or switched agent. */
  isStale?: () => boolean;
  /** Optional dependency injection overrides for hermetic unit tests. */
  probe?: typeof shouldProbeNativeClipboardForPaste;
  readNativeClipboard?: (includeBase64?: boolean) => Promise<ClipboardAttachmentNative[]>;
  nativeAvailable?: () => boolean;
}

/**
 * Extracts `File` objects from a browser `ClipboardEvent.clipboardData`, checking both
 * `clipboardData.files` and `clipboardData.items` (`kind === "file"`).
 */
export function extractClipboardDataFiles(data: DataTransfer | null | undefined): File[] {
  if (!data) return [];
  if (data.files && data.files.length > 0) return Array.from(data.files);
  const out: File[] = [];
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === "file") {
      const file = item.getAsFile();
      if (file) out.push(file);
    }
  }
  return out;
}

function decodeBase64ToBytes(raw: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(raw);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Converts native clipboard attachments that carry `base64` payloads (e.g. screenshots or
 * small copied files for remote hosts) into browser `File` objects.
 */
export function clipboardAttachmentsToFiles(items: readonly ClipboardAttachmentNative[]): File[] {
  const files: File[] = [];
  for (const item of items) {
    if (!item.base64) continue;
    const bytes = decodeBase64ToBytes(item.base64);
    if (!bytes || bytes.byteLength === 0) continue;
    const name = item.name?.trim() || "clipboard-image.png";
    const mime = item.mime?.trim() || "image/png";
    files.push(new File([bytes], name, { type: mime }));
  }
  return files;
}

function readPlainTextSafely(clipboardData: ClipboardPasteProbeInput | null | undefined): string {
  if (!clipboardData || typeof clipboardData.getData !== "function") return "";
  try {
    return clipboardData.getData("text/plain") ?? "";
  } catch {
    return "";
  }
}

/**
 * Executes the async native Linux GTK/Wayland/X11 clipboard read after a paste event has been
 * claimed by {@link tryHandleNativeClipboardPaste}.
 */
export async function runNativeClipboardPaste(
  ctx: ChatNativePasteContext,
  fallbackText: string,
): Promise<void> {
  const isNative = (ctx.nativeAvailable ?? native.available)();
  if (isNative) {
    if (ctx.isStale?.()) return;
    const localId = await ctx.resolveLocalHostId().catch(() => null);
    if (ctx.isStale?.()) return;
    const isLocalHost = Boolean(localId && localId === ctx.agentDeviceId);
    const readClip = ctx.readNativeClipboard ?? native.readClipboardAttachments;
    const items = await readClip(!isLocalHost).catch(() => []);
    if (ctx.isStale?.()) return;

    if (items.length > 0) {
      if (isLocalHost) {
        const osItems: DraggedOsItem[] = items.map((it) => ({
          path: it.path,
          name: it.name,
          isDir: it.isDir,
          size: it.size,
        }));
        const res = stageOsDraggedItems(ctx.existingAttachments, osItems, ctx.maxFiles);
        if (res.added.length > 0) {
          ctx.stageAttachments(res.added, ctx.insertRange);
        }
        if (res.notice) ctx.onNotice?.(res.notice, true);
        return;
      }

      const files = clipboardAttachmentsToFiles(items);
      if (files.length > 0) {
        await ctx.handleFiles(files, ctx.insertRange);
        return;
      }
      if (!fallbackText) {
        ctx.onNotice?.("远程主机暂不支持直接粘贴本地文件路径，请拖入或选择文件", true);
        return;
      }
    }
  }

  if (ctx.isStale?.()) return;
  if (fallbackText) {
    ctx.onFallbackText?.(fallbackText, ctx.insertRange);
  }
}

/**
 * Synchronous entry point for `AgentsView.tsx` `<textarea onPaste>` and `onWindowPaste`:
 * probes Linux WebKitGTK native clipboard when `clipboardData.files` is empty for screenshots
 * or copied `file://` URIs, while leaving normal plain-text paste untouched.
 *
 * Integration hook in `AgentsView.tsx` (for `release-integrator`):
 * 1) Inside `<textarea onPaste={(e) => ...}>`, when `files.length === 0`:
 * ```ts
 * tryHandleNativeClipboardPaste({
 *   clipboardData: e.clipboardData,
 *   preventDefault: () => e.preventDefault(),
 *   agentDeviceId: agent.deviceId,
 *   existingAttachments: attachmentsRef.current,
 *   maxFiles: PUT_LIMITS.files,
 *   insertRange: { start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length, snapshotValue: el.value },
 *   resolveLocalHostId: () => Promise.resolve(localHostIdStore.get()).then((id) => id ?? ensureLocalHostDeviceId()),
 *   stageAttachments: (added, range) => stageAttachmentsAtCursor(added, range),
 *   handleFiles,
 *   onNotice: toast,
 * });
 * ```
 * 2) Inside `onWindowPaste`, when `files.length === 0`, call the same helper without `insertRange`.
 */
export function tryHandleNativeClipboardPaste(
  ctx: ChatNativePasteContext,
  onSettled?: (promise: Promise<void>) => void,
): boolean {
  const shouldProbe = (ctx.probe ?? shouldProbeNativeClipboardForPaste)(ctx.clipboardData);
  if (!shouldProbe) return false;
  ctx.preventDefault();
  const fallbackText = readPlainTextSafely(ctx.clipboardData);
  const done = runNativeClipboardPaste(ctx, fallbackText);
  onSettled?.(done);
  return true;
}

export interface AssistantNativePasteContext {
  clipboardData: DataTransfer | ClipboardPasteProbeInput | null;
  preventDefault: () => void;
  maxFiles: number;
  onNativeItems: (items: ClipboardAttachmentNative[]) => Promise<void> | void;
  onFallbackText?: (text: string) => void;
  /** Optional dependency injection overrides for hermetic unit tests. */
  probe?: typeof shouldProbeNativeClipboardForPaste;
  readNativeClipboard?: (includeBase64?: boolean) => Promise<ClipboardAttachmentNative[]>;
  nativeAvailable?: () => boolean;
}

/**
 * Executes the async native clipboard attachment read for the Personal Assistant composer
 * after `tryHandleAssistantNativeClipboardPaste` claims the paste event.
 */
export async function runAssistantNativeClipboardPaste(
  ctx: AssistantNativePasteContext,
  fallbackText: string,
): Promise<void> {
  const isNative = (ctx.nativeAvailable ?? native.available)();
  if (isNative) {
    const readClip = ctx.readNativeClipboard ?? native.readClipboardAttachments;
    const items = await readClip(true).catch(() => []);
    if (items.length > 0) {
      await ctx.onNativeItems(items.slice(0, ctx.maxFiles));
      return;
    }
  }
  if (fallbackText) {
    ctx.onFallbackText?.(fallbackText);
  }
}

/**
 * Synchronous native clipboard fallback entry point for `AssistantView.tsx` when
 * `extractClipboardDataFiles(e.clipboardData)` returns empty for screenshots or `file://` URIs.
 */
export function tryHandleAssistantNativeClipboardPaste(
  ctx: AssistantNativePasteContext,
  onSettled?: (promise: Promise<void>) => void,
): boolean {
  const shouldProbe = (ctx.probe ?? shouldProbeNativeClipboardForPaste)(ctx.clipboardData);
  if (!shouldProbe) return false;
  ctx.preventDefault();
  const fallbackText = readPlainTextSafely(ctx.clipboardData);
  const done = runAssistantNativeClipboardPaste(ctx, fallbackText);
  onSettled?.(done);
  return true;
}
