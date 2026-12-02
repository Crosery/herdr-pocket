# File Viewer Full-Load Auto-Assembly & Truncation Elimination Bug Ledger

Executable failing-first 5-gate TDD specification for eliminating the file-viewer truncation defect across Desktop (`FileViewer` in `WorkbenchView.tsx`), Tauri local file IPC (`commands.rs` + `native.ts`), sibling Mobile Portal (`MobilePortalModal.tsx`), sibling PiP previews (`SessionPortalPiP.tsx`), and end-to-end `hostd` `readFileSlice` multi-byte UTF-8 assembly (`apps/hostd/src/files.ts`).

## Symptom Summary

Opening a `3,429 KB` HTML file (`design-preview-v5.html`) in the Desktop File Viewer (`预览 | 源码 | 内置浏览器`) displays a manual pagination footer `只显示了前 3072 KB  [继续加载]` after repeated user clicks (starting at `1024 KB` -> `2048 KB` -> `3072 KB`), forcing manual 1 MiB click-by-click loading instead of automatically assembling the complete file — even while HTML `预览` mode (`activeHtmlUrl`) is already rendering the full file, and while binary files (`PDF`/Office) in the exact same `FileViewer` already auto-loop up to `32 MiB`.

## Reproduction Commands

Run standalone from the repository root (zero external loader or `node_modules` required):

```sh
node --test tests/bugs/file-viewer-full-load-bugs.test.ts apps/desktop/test/fileViewerFullLoad.test.ts
```

Run repository verification gates:

```sh
node scripts/verify/test-guard.mjs
pnpm verify:hygiene
```

---

## Summary Ledger (`B-FVL-01`..`B-FVL-08`)

| Bug ID | Area | Severity | Target Files | Covered By | Mutation Target | Status |
| --- | --- | --- | --- | --- | --- | --- |
| `B-FVL-01` | Desktop `FileViewer` single-chunk truncation (`256 KB` / `1 MB` / `2 MB`) & missing shared `fileFullLoad` auto-loader | Critical | `apps/desktop/src/lib/fileFullLoad.ts` (new), `apps/desktop/src/views/WorkbenchView.tsx` | `file-viewer-full-load-bugs.test.ts`, `fileViewerFullLoad.test.ts` | `M-FVL-01` | Verified Failing |
| `B-FVL-02` | Manual click-by-click `继续加载` / `只显示了前 X KB` bar, bogus banner under live `activeHtmlUrl` HTML preview, and broken standalone local continuation | Critical | `apps/desktop/src/views/WorkbenchView.tsx`, `apps/desktop/src/lib/fileFullLoad.ts` | `file-viewer-full-load-bugs.test.ts`, `fileViewerFullLoad.test.ts` | `M-FVL-02` | Verified Failing |
| `B-FVL-03` | Truncated/in-progress HTML fed to `<iframe srcDoc>` and `registerMemHtmlPreview`, plus truncated remote text download | High | `apps/desktop/src/views/WorkbenchView.tsx`, `apps/desktop/src/lib/fileFullLoad.ts` | `file-viewer-full-load-bugs.test.ts`, `fileViewerFullLoad.test.ts` | `M-FVL-02`, `M-FVL-03` | Verified Failing |
| `B-FVL-04` | Missing `AbortController` / stale-request cancellation across multi-chunk text & binary loads on tab/file switch | High | `apps/desktop/src/lib/fileFullLoad.ts`, `apps/desktop/src/views/WorkbenchView.tsx` | `file-viewer-full-load-bugs.test.ts`, `fileViewerFullLoad.test.ts` | `M-FVL-03` | Verified Failing |
| `B-FVL-05` | Tauri `local_read_file` 2 MiB `MAX_LOCAL_READ_BYTES` cap, missing `offset` support, and 8 MiB `MEM_HTML_MAX_BYTES` cap | Critical | `apps/desktop/src-tauri/src/commands.rs`, `apps/desktop/src/lib/native.ts` | `file-viewer-full-load-bugs.test.ts` | `M-FVL-04` | Verified Failing |
| `B-FVL-06` | Large-file render perf trap: eager `split`/`tokenizeCodeLines` during HTML/MD preview and 5,000-line DOM explosion for >300 KB source files | High | `apps/desktop/src/views/WorkbenchView.tsx`, `apps/desktop/src/lib/fileFullLoad.ts` | `file-viewer-full-load-bugs.test.ts`, `fileViewerFullLoad.test.ts` | `M-FVL-05` | Verified Failing |
| `B-FVL-07` | Sibling Mobile Portal (`MobilePortalModal.tsx`) silent 256 KB single-chunk truncation & missing stale-request cancellation | High | `apps/mobile/src/lib/fileFullLoad.ts` (new), `apps/mobile/src/components/MobilePortalModal.tsx` | `file-viewer-full-load-bugs.test.ts` | `M-FVL-06` | Verified Failing |
| `B-FVL-08` | End-to-end `hostd` `readFileSlice` 3,429 KB multi-byte UTF-8 HTML full assembly + sibling `SessionPortalPiP.tsx` single-chunk 1.5 MiB image truncation ignoring `eof` | Medium | `apps/desktop/src/components/SessionPortalPiP.tsx`, `apps/hostd/src/files.ts` (verified clean; runtime contract pinned) | `file-viewer-full-load-bugs.test.ts` | `M-FVL-01` | Verified Failing |

---

## Verified Root-Cause Diagnosis & Sibling Audit

### 1. Desktop `FileViewer` (`apps/desktop/src/views/WorkbenchView.tsx`)
- **Single-chunk text cap (`WorkbenchView.tsx:1089-1155`)**:
  - Line 1089 sets `wantBytes = isCsv || isJsonLines || isJson || isHtml ? (isHtml ? 1024 * 1024 : 2 * 1024 * 1024) : undefined;`.
  - HTML requests stop at `1 MiB` (`1024 KB`), CSV/JSON/JSONL stop at `1 MiB` over RPC (clamped by `FILES_LIMITS.readMax`) or `2 MiB` locally, and Markdown/SVG/code files (`wantBytes === undefined`) stop at `256 KB` (RPC default) or `512 KB` (local default).
  - Meanwhile lines `1109-1139` already auto-loop binary files (`res.truncated && res.binary`) via `files.readChunk` up to `32 MiB`, leaving text/HTML/code files stranded at chunk 1.
- **Manual click-by-click pagination & bogus HTML preview banner (`WorkbenchView.tsx:1633-1654`)**:
  - Renders `<div className="viewer-more">只显示了前 {N} KB [继续加载]</div>` whenever `data?.truncated && !data.binary`, even while `<iframe src={activeHtmlUrl} />` (line 1581) is already serving the complete file via `pocket-local://localhost/cap/...` or P2P HTTP.
  - Because `offset === 0 && native.available()` (line 1091) skips `native.localReadFile` when `offset > 0`, clicking `继续加载` on a standalone local file (`!curAgent && tab.absPath`) throws `"这个文件所在的 Agent 已经不在了。"` at line 1102.
- **Truncated HTML `srcDoc` / `registerMemHtmlPreview` & truncated downloads (`WorkbenchView.tsx:865-896, 1270-1275, 1587-1593`)**:
  - `rawRemoteHtml = !isLocalOwner && isHtml ? (remoteBundledHtml || text || "") : ""` feeds incomplete `text` into `native.registerMemHtmlPreview` and `<iframe srcDoc={remoteBundledHtml || text}>`, rendering broken half-HTML missing closing tags and `<script>` blocks.
  - `handleDownloadRemote` (`WorkbenchView.tsx:1270`) checks `if (text || data?.text !== undefined)` without verifying `!data?.truncated`, silently downloading truncated prefixes instead of falling through to full P2P / `files.readChunk` download.
- **Missing cancellation on tab switch (`WorkbenchView.tsx:1109-1138, 1159-1205`)**:
  - `read(0).catch(...)` (line 1204) and the binary chunk loop (lines 1115-1128) have no `AbortController` or cancellation flag; switching tabs mid-load lets stale chunks overwrite the newly opened tab.
- **Large-file source render perf trap (`WorkbenchView.tsx:1220-1228, 1596-1632`)**:
  - `codeLines`, `tokenizedCodeLines`, and `lines` run eagerly even in HTML/Markdown/SVG/table `预览` mode when source view is not mounted.
  - `codeLines.length <= 5000` (lines 1596 & 1614) renders up to 5,000 per-line `<div className="code-line">` DOM subtrees even when `shownText.length > 300_000` (where `syntaxHighlight.tsx:843` already disables tokenization!).

### 2. Local Tauri Backend & Bridge (`apps/desktop/src-tauri/src/commands.rs`, `apps/desktop/src/lib/native.ts`)
- `commands.rs:724-725`: `DEFAULT_LOCAL_READ_BYTES = 512 * 1024`, `MAX_LOCAL_READ_BYTES = 2 * 1024 * 1024` (whereas `MAX_LOCAL_OFFICE_READ_BYTES = 32 * 1024 * 1024` on line 723!).
- `commands.rs:1593-1820` & `native.ts:1194-1205`: `local_read_file` / `read_local_file_sync` has NO `offset` parameter and hardcodes `offset: 0`, making local text files > 2 MiB impossible to read in full via Tauri IPC.
- `commands.rs:1271`: `MEM_HTML_MAX_BYTES = 8 * 1024 * 1024`, rejecting remote HTML previews between 8 MiB and 32 MiB.

### 3. Sibling File Viewers Full Audit
- **`apps/desktop/src/components/PortalViewerModal.tsx` (`:224, :1307`) & `PortalTabPane.tsx` (`:194`) & `ShellWork.tsx` (`:2563`)**: All reuse `<FileViewer />` from `WorkbenchView.tsx` — automatically fixed when `FileViewer` is fixed.
- **`apps/mobile/src/components/MobilePortalModal.tsx` (`:486-518`) — AFFECTED (`B-FVL-07`)**: `loadPreviewFile` calls `call(agent.deviceId, "files.read", { agent: agent.key, path: relOrAbs })` once with no `maxBytes` (256 KB default), ignores `f.truncated`, never loops for remaining chunks, and has no stale-request cancellation when tapping files rapidly.
- **`apps/desktop/src/components/SessionPortalPiP.tsx` (`:264-315`) — AFFECTED (`B-FVL-08`)**:
  - `isInlineImageFile` (`:272-281`) calls `files.readChunk` once with `offset: 0, length: 1536 * 1024` and ignores `c.eof`, rendering corrupted half-images for files > 1.5 MiB.
  - `isInlineTextFile` (`:300-306`) intentionally renders a compact 1,200-char card snippet (clicking expands into full `FileViewer`), but omits `maxBytes` so it downloads 256 KB only to discard 99.5% of it.
- **`apps/desktop/src/mobile/**` (H5 / HarmonyOS mobile shell)**: No separate file viewer (`MobileAgentDetail.tsx` does not call `files.read`). Clean.
- **`apps/desktop/src/components/ChatTimeline.tsx` (`:108`)**: Inline image/SVG thumbnail (`ChatImage`) calls `files.read` once; raster images up to 64 MiB are returned whole by `hostd`, while huge inline `.svg` > 256 KB is noted as minor low-impact (clicking opens full `FileViewer`).
- **`apps/hostd/src/files.ts` (`:627-635, :637-737`) & `apps/hostd/src/portal/p2pFiles.ts` (`:376-409, :415-544`) — VERIFIED CLEAN**:
  - `readFileSlice` clamps `maxBytes` to `FILES_LIMITS.readMax = 1 MiB`, aligns `offset` past continuation bytes, cuts trailing incomplete UTF-8 characters via `utf8Cut`, and returns accurate `{ offset, bytes, size, truncated }`. Keeping per-chunk RPC requests at `1 MiB` preserves full backward compatibility with deployed remote `hostd` instances and stays well below relay WebSocket `maxPayload = 32 MiB` (`apps/relay/src/server.ts:261`).
  - Minor note: `files.ts:690` caps `.rtf` plain-text fallback at `maxBytes` while returning `truncated: false` (binary `base64` + `previewHtml` remain complete).

---

## Pinned Target Architecture Specification

### 1. Shared Pure Async Full-File Auto-Loader (`apps/desktop/src/lib/fileFullLoad.ts`, NEW)

Zero DOM/React/Tauri runtime imports (only `import type { RpcResult } from "@herdr-pocket/protocol"`).

- **Constants**:
  - `export const FILE_FULL_LOAD_CHUNK_BYTES = 1024 * 1024;` (1 MiB)
  - `export const FILE_FULL_LOAD_MAX_BYTES = 32 * 1024 * 1024;` (32 MiB)
  - `export const FILE_SOURCE_RICH_MAX_LINES = 5000;`
  - `export const FILE_SOURCE_RICH_MAX_CHARS = 300_000;`
- **Types**:
  - `export type FileReadSlice = RpcResult<"files.read">;`
  - `export interface FileFullLoadProgress { loadedBytes: number; totalBytes: number; chunksLoaded: number; }`
  - `export interface FileFullLoadOptions { chunkBytes?: number; maxTotalBytes?: number; signal?: AbortSignal; onProgress?: (progress: FileFullLoadProgress) => void; }`
  - `export interface FileFullLoadResult { slice: FileReadSlice; text: string; complete: boolean; cappedBySafetyCeiling: boolean; stalled: boolean; chunksLoaded: number; loadedBytes: number; partialError?: Error; }`
- **Functions**:
  - `export function isAbortError(err: unknown): boolean` — returns `true` for errors with `name === "AbortError"`.
  - `export async function loadFileFull(readSlice: (req: { offset: number; maxBytes: number }) => Promise<FileReadSlice>, options?: FileFullLoadOptions): Promise<FileFullLoadResult>`:
    - Rejects immediately with `AbortError` before calling `readSlice` if `signal?.aborted`.
    - Issues sequential chunks starting at `offset = 0`, advancing `cursor = res.offset + res.bytes` (NEVER `cursor + chunkBytes`, preserving UTF-8 boundary cuts!).
    - Clamps each request's `maxBytes` to `Math.min(chunkBytes, maxTotalBytes - loadedBytes)` so total loaded bytes never exceed `maxTotalBytes`.
    - Returns immediately after chunk 1 for binary files (`res.binary === true`) or 0-byte text files.
    - Stops cleanly as `complete: true` when `!res.truncated` OR (`res.size > 0 && res.offset + res.bytes >= res.size`).
    - Guards against infinite loops: if `res.truncated` is true AND (`res.bytes <= 0` OR `res.offset + res.bytes <= cursor`), breaks immediately with `complete: false, stalled: true, cappedBySafetyCeiling: false, slice.truncated: true`.
    - If `loadedBytes >= maxTotalBytes` while more unread bytes remain, stops cleanly with `complete: false, cappedBySafetyCeiling: true, stalled: false, slice.truncated: true`.
    - Checks `signal?.aborted` before and after every `await readSlice(...)`; throws `AbortError` without calling `onProgress` after abort.
    - Error handling: chunk 1 non-abort error rejects; chunk >= 2 non-abort error preserves already-loaded `text` prefix and returns `{ slice: { ...first, offset: 0, bytes: loadedBytes, truncated: true, text }, text, complete: false, cappedBySafetyCeiling: false, stalled: false, chunksLoaded, loadedBytes, partialError }`.
    - Joins chunks once via `parts.join("")` to avoid quadratic copying.
  - `export function shouldUseRichCodeLines(input: { textLength: number; lineCount: number; hasLineHighlight?: boolean }): boolean` — `true` iff `lineCount <= FILE_SOURCE_RICH_MAX_LINES && textLength <= FILE_SOURCE_RICH_MAX_CHARS`.
  - `export function shouldShowTextTruncationNotice(input: { isBinary: boolean; isHtmlPreviewWithUrl: boolean; cappedBySafetyCeiling: boolean; stalled?: boolean; partialError?: boolean }): boolean` — `false` for binary files, `false` whenever `isHtmlPreviewWithUrl` is true, and `true` only when `cappedBySafetyCeiling || stalled || partialError`.
  - `export function resolveHtmlSrcDoc(input: { bundledHtml: string | null; text: string; textComplete: boolean }): string | null` — returns `bundledHtml` if non-empty, else `text` ONLY when `textComplete && text.length > 0`, else `null`.
  - `export function shouldComputeSourceView(input: { preview: boolean; isHtml: boolean; isMd: boolean; isSvg: boolean; isTextTable: boolean; isRichDocPreview: boolean }): boolean` — returns `false` when currently displaying a non-source rich preview (`preview && (isHtml || isMd || isSvg || isTextTable || isRichDocPreview)`).

### 2. Mobile Sibling Helper (`apps/mobile/src/lib/fileFullLoad.ts`, NEW)
- Exports the same pure `loadFileFull`, `FILE_FULL_LOAD_CHUNK_BYTES`, `FILE_FULL_LOAD_MAX_BYTES`, `isAbortError` contract for React Native (`apps/mobile` is intentionally outside the root pnpm workspace).
- `apps/mobile/src/components/MobilePortalModal.tsx` uses `loadFileFull` with an `AbortController` ref (cancelling previous `loadPreviewFile` calls on rapid file switching or modal close) so files > 256 KB (including 3,429 KB files) load end-to-end cleanly.

### 3. Local Tauri Backend (`apps/desktop/src-tauri/src/commands.rs`, `apps/desktop/src/lib/native.ts`)
- Raise `MAX_LOCAL_READ_BYTES` to `32 * 1024 * 1024` and `MEM_HTML_MAX_BYTES` to `32 * 1024 * 1024`.
- Add `offset: Option<u64>` to `local_read_file` backed by `read_local_file_slice_sync` (keeping 3-arg `read_local_file_sync` as a wrapper so existing inline Rust unit tests stay untouched!).
- When `offset > 0`: sniff file head bytes `0..SNIFF_LOCAL_BYTES`, seek to `offset.min(size)`, skip up to 3 leading UTF-8 continuation bytes (`(b & 0xc0) == 0x80`), advance `offset`, cut trailing partial UTF-8 char when `offset + valid < size`, and return `truncated = offset + (valid as u64) < size`.
- Forward `offset?: number` in `apps/desktop/src/lib/native.ts` (`localReadFile`).

### 4. Desktop `FileViewer` & `SessionPortalPiP`
- `WorkbenchView.tsx`:
  - Remove `const wantBytes = ...` single-chunk cap and remove manual `继续加载` / `只显示了前` pagination UI.
  - Drive all text/HTML/code/MD/JSON/CSV loading through `loadFileFull` with an `AbortController` per effect run (aborting in cleanup and checking `signal.aborted` in binary `files.readChunk` loop too).
  - Route local reads (`native.localReadFile`) for any `offset >= 0` (fixing standalone local files without `curAgent`).
  - Gate `rawRemoteHtml` & `<iframe srcDoc>` through `resolveHtmlSrcDoc`, source computations through `shouldComputeSourceView` & `shouldUseRichCodeLines`, truncation notice through `shouldShowTextTruncationNotice` (honest >32 MiB ceiling / partial-error guard, never over `activeHtmlUrl`), and `handleDownloadRemote` on `!data?.truncated`.
  - **Protected test compatibility**: keep `FileViewer` hook deps on primitive agent fields (`agentKey`, `agentDeviceId`, `agentCwd`), never `[agent]`, and keep `capHtmlResolvedFor` (`apps/desktop/test/splitAndSpaceTabs.test.ts:742-743`).
- `SessionPortalPiP.tsx`:
  - Fix `isInlineImageFile` so images > 1.5 MiB do not truncate mid-file by ignoring `c.eof` (either loop `files.readChunk` until `c.eof` with `alive` check, or use `files.read` full image base64).
  - Pass explicit small `maxBytes` (e.g. `4096`) in `isInlineTextFile` for the compact 1,200-char PiP card snippet.

---

## Gate 5 Mutation Targets (`M-FVL-01` .. `M-FVL-06`)

After Phase 2 turns every test GREEN, verify suite killing power against these concrete mutations:

| Mutation ID | Target File | Mutant Change | Must Be Killed By |
| --- | --- | --- | --- |
| `M-FVL-01` | `apps/desktop/src/lib/fileFullLoad.ts` | Stop `loadFileFull` loop after 1 chunk (or advance `cursor += chunkBytes` instead of `res.offset + res.bytes`) | `B-FVL-01`, `B-FVL-08`, `fileViewerFullLoad.test.ts` (3,429 KB CJK UTF-8 boundary + 8 MiB multi-chunk tests) |
| `M-FVL-02` | `apps/desktop/src/views/WorkbenchView.tsx` | Re-introduce manual `继续加载` / `只显示了前` banner or drop `isHtmlPreviewWithUrl` suppression in `shouldShowTextTruncationNotice` | `B-FVL-02`, `fileViewerFullLoad.test.ts` (`shouldShowTextTruncationNotice`) |
| `M-FVL-03` | `apps/desktop/src/lib/fileFullLoad.ts` | Remove `signal?.aborted` check between chunks or return incomplete `text` from `resolveHtmlSrcDoc` | `B-FVL-03`, `B-FVL-04`, `fileViewerFullLoad.test.ts` (abort race + `resolveHtmlSrcDoc`) |
| `M-FVL-04` | `apps/desktop/src-tauri/src/commands.rs` | Revert `MAX_LOCAL_READ_BYTES` to `2 * 1024 * 1024` or remove `offset: Option<u64>` from `local_read_file` | `B-FVL-05` |
| `M-FVL-05` | `apps/desktop/src/lib/fileFullLoad.ts` | Remove `FILE_SOURCE_RICH_MAX_CHARS` check in `shouldUseRichCodeLines` or always return `true` in `shouldComputeSourceView` | `B-FVL-06`, `fileViewerFullLoad.test.ts` (large-file perf policy) |
| `M-FVL-06` | `apps/mobile/src/lib/fileFullLoad.ts` / `MobilePortalModal.tsx` | Drop multi-chunk loop or revert to bare single-chunk `files.read` without `maxBytes` / `truncated` loop | `B-FVL-07` |
