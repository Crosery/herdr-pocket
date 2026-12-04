import { createFileFullLoader } from "../../../../packages/protocol/src/fileFullLoad.ts";
export { FILE_FULL_LOAD_CHUNK_BYTES, isAbortError, type FileReadSlice, type FileFullLoadOptions,
  type FileFullLoadProgress, type FileFullLoadResult } from "../../../../packages/protocol/src/fileFullLoad.ts";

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
