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
    const localId = await ctx.resolveLocalHostId().catch(() => null);
    const isLocalHost = Boolean(localId && localId === ctx.agentDeviceId);
    const readClip = ctx.readNativeClipboard ?? native.readClipboardAttachments;
    const items = await readClip(!isLocalHost).catch(() => []);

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
