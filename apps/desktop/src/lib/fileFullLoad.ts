import { decodeBase64Fast } from "./filePreview";
import { createFileFullLoader, type PortalFileTicket, type RpcResult } from "@herdr-pocket/protocol";
export { FILE_FULL_LOAD_CHUNK_BYTES, isAbortError, type FileReadSlice, type FileFullLoadOptions,
  type FileFullLoadProgress, type FileFullLoadResult } from "@herdr-pocket/protocol";

export const FILE_FULL_LOAD_MAX_BYTES = 32 * 1024 * 1024;
export const loadFileFull = createFileFullLoader(FILE_FULL_LOAD_MAX_BYTES);

export const FILE_SOURCE_RICH_MAX_LINES = 5000;
export const FILE_SOURCE_RICH_MAX_CHARS = 300_000;

export function shouldUseRichCodeLines(input: {
  textLength: number;
  lineCount: number;
  hasLineHighlight?: boolean;
}): boolean {
  return (
    input.lineCount <= FILE_SOURCE_RICH_MAX_LINES &&
    input.textLength <= FILE_SOURCE_RICH_MAX_CHARS
  );
}

export function shouldShowTextTruncationNotice(input: {
  isBinary: boolean;
  isHtmlPreviewWithUrl: boolean;
  cappedBySafetyCeiling: boolean;
  stalled?: boolean;
  partialError?: boolean;
}): boolean {
  if (input.isBinary || input.isHtmlPreviewWithUrl) return false;
  return Boolean(input.cappedBySafetyCeiling || input.stalled || input.partialError);
}

export function resolveHtmlSrcDoc(input: {
  bundledHtml: string | null;
  text: string;
  textComplete: boolean;
}): string | null {
  if (input.bundledHtml) return input.bundledHtml;
  if (input.textComplete && input.text.length > 0) return input.text;
  return null;
}

export function shouldComputeSourceView(input: {
  preview: boolean;
  isHtml: boolean;
  isMd: boolean;
  isSvg: boolean;
  isTextTable: boolean;
  isRichDocPreview: boolean;
}): boolean {
  if (!input.preview) return true;
  return !(
    input.isHtml ||
    input.isMd ||
    input.isSvg ||
    input.isTextTable ||
    input.isRichDocPreview
  );
}

// Match the existing relay download ceiling and the host's files.readChunk maximum.
// A 4-lane concurrent sliding window pipelines chunks over high-RTT Relay links without
// buffering unbounded chunks in memory.
const RELAY_DOWNLOAD_MAX_BYTES = 128 * 1024 * 1024;
const RELAY_CHUNK_BYTES = 2 * 1024 * 1024;
/** Bounded concurrent `files.readChunk` worker count used by `receiveRelayFile`. */
export const RELAY_DOWNLOAD_CONCURRENCY = 4;

export async function receiveRelayFile(
  ticket: Pick<PortalFileTicket, "size" | "mime">,
  read: (offset: number, length: number) => Promise<RpcResult<"files.readChunk">>,
): Promise<Blob> {
  const { size } = ticket;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("文件大小无效");
  if (size > RELAY_DOWNLOAD_MAX_BYTES) throw new Error("超过中继下载上限，请直连文件所在电脑");
  if (size === 0) {
    return new Blob([], { type: ticket.mime || "application/octet-stream" });
  }
  const chunkCount = Math.ceil(size / RELAY_CHUNK_BYTES);
  const parts: Array<Blob | undefined> = new Array(chunkCount);
  let nextIndex = 0;
  let mtime: number | undefined;
  let mime = ticket.mime;
  let fatalError: unknown = null;

  const worker = async (): Promise<void> => {
    while (fatalError === null) {
      const idx = nextIndex;
      if (idx >= chunkCount) return;
      nextIndex += 1;
      const offset = idx * RELAY_CHUNK_BYTES;
      const length = Math.min(size - offset, RELAY_CHUNK_BYTES);
      try {
        const chunk = await read(offset, length);
        if (fatalError !== null) return;
        mtime ??= chunk.mtime;
        if (chunk.mtime !== mtime || chunk.size !== size) {
          throw new Error("文件已变化，请重新下载");
        }
        const bytes = decodeBase64Fast(chunk.base64);
        if (
          chunk.offset !== offset ||
          chunk.bytes !== length ||
          bytes.length !== length ||
          chunk.eof !== (offset + length === size)
        ) {
          throw new Error("文件不完整，请重新下载");
        }
        if (offset === 0 && chunk.mime) mime = chunk.mime;
        parts[idx] = new Blob([bytes as Uint8Array<ArrayBuffer>]);
      } catch (err) {
        if (fatalError === null) fatalError = err;
        return;
      }
    }
  };

  const workers = Math.min(RELAY_DOWNLOAD_CONCURRENCY, chunkCount);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  if (fatalError !== null) throw fatalError;
  const orderedParts: Blob[] = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const part = parts[i];
    if (!part) throw new Error("文件不完整，请重新下载");
    orderedParts.push(part);
  }
  return new Blob(orderedParts, { type: mime || "application/octet-stream" });
}
