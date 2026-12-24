import { createFileFullLoader } from "../../../../packages/protocol/src/fileFullLoad.ts";
export { FILE_FULL_LOAD_CHUNK_BYTES, isAbortError, type FileReadSlice, type FileFullLoadOptions,
  type FileFullLoadProgress, type FileFullLoadResult } from "../../../../packages/protocol/src/fileFullLoad.ts";

import { createMobileFilePreviewTrace, formatMobilePreviewRouteBadge } from "./mobileFilePreviewTelemetry";

export const FILE_FULL_LOAD_MAX_BYTES = 16 * 1024 * 1024;
export const loadFileFull = createFileFullLoader(FILE_FULL_LOAD_MAX_BYTES);
export { createMobileFilePreviewTrace, formatMobilePreviewRouteBadge };
export default { createMobileFilePreviewTrace, formatMobilePreviewRouteBadge };
