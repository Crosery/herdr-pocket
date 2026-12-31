import { startTransition, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle, ArrowLeft, Blocks, Check, ChevronDown, ChevronRight, Columns2, Copy, Download,
  ExternalLink, File, FileSearch, FileText, Folder, FolderOpen, Globe, Hand, Lock, PanelLeftClose,
  PanelLeftOpen, Palette, Pencil, Pin, Plus, RotateCw, Rows2, Save, Search, Sparkles, Trash2, X,
} from "lucide-react";
import { FILES_LIMITS, estimateEncodedByteLength, getFileEncodingMeta, hasFileEncodingBom, normalizeFileEncoding, type Agent, type FileEncoding, type FileEntry, type PortalFileTicket, type RpcResult } from "@herdr-pocket/protocol";
import "../styles/file-editor.css";
import "../styles/space-close.css";
import { EmptyState, PocketButton, PocketInput, PocketModal, PocketSelect, overlayStore, useToast } from "../components/PocketUI";
import { PocketAudioPlayer, PocketVideoPlayer } from "../components/PocketMediaPlayer";
import { probeLocalMediaHttpStatus, shouldFallbackFromLocalMediaError } from "../lib/mediaPlayerController";
import { PocketDataGrid, PocketDocViewer, PocketImageViewer, PocketPdfViewer, PocketPptxViewer } from "../components/FilePreviewRenderers";
import { BrowserFindBar } from "../components/BrowserFindBar";
import { BrowserSpaceGovernanceBar } from "../components/BrowserSpaceGovernanceBar";
import { NativeBrowserOpenErrorCard } from "../components/NativeBrowserOpenErrorCard";
import { browserPanelHibernation, buildScrollRestoreScript, enforceNativePanelSoftLimit, installBrowserPanelMemoryPressureReaper, refreshBrowserPanelGovernanceSnapshot } from "../lib/browserPanelHibernation";
import { createBurstFocusCoalescer } from "../lib/cookieSyncCoalescer";
import {
  DISCONNECTED_REBIND_TARGET_CHANGED_MSG, DISCONNECTED_SAVE_NO_CANDIDATE_MSG,
  DISCONNECTED_SAVE_REBIND_AVAILABLE_MSG, isDisconnectedAgentFileError, validateExplicitRebindTarget,
} from "./detachedFileDraftRecovery";
import { DetachedFileRebindModal, DetachedFileRecoveryBanner, useDetachedFileRecovery } from "./DetachedFileRecovery";
import { BrowserParityMoreMenu, BrowserParityToolbar } from "../components/BrowserParityToolbar";
import { BrowserTabIndexStrip } from "../components/BrowserTabIndexStrip";
import { BrowserParityAnnotationDock, BrowserParityStageOverlays } from "../components/BrowserParityStageOverlays";
import { createNativeWebviewAdapter } from "../lib/browserEngineAdapter";
import { formatScenarioReproReport, trackBrowserStageGeometry, trackBrowserToolAction } from "../lib/browserDiagTelemetry";
import { useBrowserParityController } from "../lib/useBrowserParityController";
import { isLegacyUaDowngradeUrl, recoverLegacyUaDowngradeUrl, resolveDowngradeRecoveryAction, type BrowserSearchEngine } from "../lib/browserUx";
import { RichMarkdown } from "../lib/markdown";
import { RemoteLinkScope } from "../lib/inAppLinkRouter";
import { detectCodeLanguage, tokenizeCodeLines } from "../lib/syntaxHighlight";
import { VirtualizedCodeViewer } from "../components/VirtualizedCodeViewer";
import { appendComposerDraftText } from "../lib/composerDrafts";
import {
  PocketMonacoEditor,
  type MonacoInitialCursor,
  type PocketMonacoEditorHandle,
} from "../components/PocketMonacoEditor";
import { prewarmMonacoEngine } from "../lib/monacoPrewarm";
import { formatIsolatedHtmlSurfaceId, IsolatedHtmlPreviewStage } from "../components/IsolatedHtmlPreviewStage";
import { PaneFindBar } from "../components/PaneFindBar";
import { FileTypeIcon } from "../components/FileTypeIcon";
import { copyToClipboard, detectPlatform, isTauri, openExternalUrl } from "../lib/bridge";
import { assertFullFileReadViewerEpoch, buildConditionalFileReadParams, getCachedFullFileRead, getFullFileReadViewerEpoch, resolveConditionalFileReadResult } from "../lib/fullFileReadCache";
import {
  buildSafeSearchMatcher,
  DEFAULT_PANE_FIND_OPTIONS,
  isPaneElementActive,
  PANE_FIND_EVENT,
  type PaneFindEventDetail,
  type PaneFindOptions,
} from "../lib/paneFind";
import {
  analyzeHtmlPreviewComplexity,
  DIRECT_PREVIEW_TIMEOUT_MS,
  hasLocalRelativeHtmlAssets,
  hashHtmlPreviewSource,
  isWebHtmlPreview,
  resolveHtmlPreview,
  resolveInlineHtmlPreviewDecision,
  sanitizeHtmlPreviewTitle,
  shouldUseIsolatedNativeHtmlPreview,
  waitForDirectTicket,
  type HtmlPreview,
  type HtmlPreviewComplexityAnalysis,
} from "../lib/htmlPreview";

/** Delay before revoking a temporary Blob URL opened in a new browser tab so the target tab finishes loading. */
const WEB_HTML_NEWTAB_BLOB_REVOKE_MS = 60_000;
import {
  FILE_FULL_LOAD_CHUNK_BYTES,
  FILE_FULL_LOAD_MAX_BYTES,
  isAbortError,
  loadFileFull,
  receiveRelayFile,
  resolveHtmlSrcDoc,
  shouldComputeSourceView,
  shouldShowTextTruncationNotice,
  shouldUseRichCodeLines,
} from "../lib/fileFullLoad";
import { shouldSkipFileViewerReset, type LoadedFileInfo } from "../lib/fileViewerGuard";
import {
  decodeBase64Fast,
  estimatePdfPages,
  parseDelimitedTable,
  parseDocxBuffer,
  parseJsonTable,
  parseLegacyDocFallback,
  parseLegacyXlsBuffer,
  parseOdsBuffer,
  parseOdtBuffer,
  parsePptxBuffer,
  parseRtfText,
  parseXlsxBuffer,
  type DocPreviewData,
  type SlidePreviewData,
  type TablePreviewData,
} from "../lib/filePreview";
import { ensureLocalHostDeviceId, localHostIdStore, useLocalHostDeviceId } from "../lib/fonts";
import {
  canActOnLocalFile,
  openLocalFileDefault,
  openLocalFileInBuiltinBrowser,
  resolveLocalActionTarget,
  revealInFolderLabel,
  revealInFolderShortLabel,
  revealLocalFile,
} from "../lib/localFileActions";
import { isMockServer } from "../lib/mock";
import { native } from "../lib/native";
import { autoCookieSync } from "../lib/autoCookieSync";
import {
  formatNativeEngineBadge,
  useDisplayRefreshRate,
} from "../lib/displayRefreshRate";
import { useClientConfig } from "../lib/config";
import { openAgentFileTarget } from "../lib/openFileTarget";
import {
  DESKTOP_THUMB_DEFAULT_MAX_PX,
  DESKTOP_THUMB_RPC_TIMEOUT_MS,
  getCachedChatThumbnailUrl,
  loadCachedChatThumbnail,
  withPriorityFolderRead,
} from "../lib/mediaReadQueue";
import {
  buildScopedThumbnailCachePath,
  fetchFileChunksConcurrent,
  resolveMediaBlobUrlFromBytes,
} from "../lib/chunkedMediaFetch";
import {
  createBlobUrlPool, createFilePreviewTrace, DOWNLOAD_BLOB_REVOKE_DELAY_MS,
  formatPreviewRouteBadge, isDirectPreviewBreakerOpen, tripDirectPreviewBreaker,
  WORKBENCH_MAX_MOUNTED_WEB_PANES, type FilePreviewTraceHandle,
} from "../lib/filePreviewTelemetry";
import type { FileTransferRoute } from "@herdr-pocket/protocol";
import { buildPortalP2pUrl, fetchPortalFileP2p, requestDesktopRelayPortalStreamUrl } from "../lib/portalClient";
import {
  fetchRelayHttpStreamBytes,
  fetchRemoteHtmlBundleWithFallback,
  loadRemoteTextFileConcurrent,
  RELAY_SAFE_CHUNK_BYTES,
  REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES,
  resolveActiveHtmlPreview,
  resolveLockedRemotePreviewState,
  resolveRemoteP2pFilePreview,
  shouldRunRemotePreviewResolver,
  WEBRTC_FILE_TICKET_TIMEOUT_MS,
  WEBRTC_LARGE_TEXT_P2P_MIN_BYTES,
  type LockedRemotePreviewState,
} from "../lib/remoteFileFetch";
import { getActiveToken, getDirectEndpoint, getDirectLink, nudgeDirectForPortal, readCoalescer, rpcCall, RelayError } from "../lib/relay";
import {
  getOptimisticAgentsVersion,
  isOptimisticAgentKey,
  subscribeOptimisticAgents,
} from "../lib/optimisticAgents";
import { allAgents, createStore, liveStore, settingsStore, spacedTitle } from "../lib/store";
import {
  captureNativeSpacePreview,
  controlAiBrowserSpace,
  removeBrowserBookmark,
  useBrowserSpaces,
  type BrowserSpace,
} from "../lib/browserSpaces";
import { dirtyFilePanesStore, setDirtyFilePaneState, type DirtyFilePaneEntry } from "../shell/dirtyFilePanes";
import { fileAbsPath, normalizeFilePath } from "../shell/fileTabDedupe";
export { dirtyFilePanesStore, setDirtyFilePaneState, type DirtyFilePaneEntry };
import { isStillReferenced } from "../shell/browserSpaceLifecycle";
import { openFileTab, openSettingsFrame, openWebTab, shellStore, updateResolvedFilePanePath } from "../shell/shellStore";
import { useWindowHidden } from "../lib/layout";
import { endWorkspaceDrag, startWorkspaceDrag } from "../lib/fileDrag";
import {
  LARGE_EDITOR_FAST_COPY_CHARS,
  LARGE_EDITOR_VIRTUAL_SELECT_LINES,
  shouldUseLogicalEditorSelectAll,
} from "../lib/editorLogicalEdit";
import { logger } from "../lib/log";

type FileTab = { id: string; kind: "file"; agent: string; path: string; title: string; absPath?: string; line?: number; endLine?: number; pinned?: boolean };
type WebTab = { id: string; kind: "web"; url: string; title: string; pinned?: boolean };
type WbTab = FileTab | WebTab;

// Keep named threshold references visible for editor guardrails.
void LARGE_EDITOR_VIRTUAL_SELECT_LINES;
void LARGE_EDITOR_FAST_COPY_CHARS;

interface WorkbenchState {
  tabs: WbTab[];
  active: string | null;
  agent: string | null;
  treeOpen: boolean;
  history: string[];
  returnAgentByTab: Record<string, string>;
}

/** Lives for the app's lifetime so tabs survive switching pages. */
const wb = createStore<WorkbenchState>({ tabs: [], active: null, agent: null, treeOpen: true, history: [], returnAgentByTab: {} });
let tabSeq = 0;

function pushWbHistory(history: string[], fromId: string | null, toId: string): string[] {
  const base = history.filter((id) => id !== toId);
  if (fromId && fromId !== toId) {
    return [...base.filter((id) => id !== fromId), fromId, toId].slice(-64);
  }
  return [...base, toId].slice(-64);
}

const SEARCH: Record<string, string> = {
  bing: "https://www.bing.com/search?q=",
  baidu: "https://www.baidu.com/s?wd=",
  google: "https://www.google.com/search?q=",
  duckduckgo: "https://duckduckgo.com/?q=",
};

export function toUrl(input: string, engine: string): string {
  const t = input.trim();
  if (!t) return "about:blank";
  // Only web pages load directly; javascript:, file:, data: and other schemes become a search.
  if (/^https?:\/\//i.test(t) || t === "about:blank") return t;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/|$)/i.test(t)) return `http://${t}`;
  if (!/\s/.test(t) && /\.[a-z]{2,}(:\d+)?(\/|$)/i.test(t)) return `https://${t}`;
  return `${SEARCH[engine] ?? SEARCH.bing}${encodeURIComponent(t)}`;
}

function parseLocalFileAddress(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^file:\/\//i.test(t)) {
    try {
      const u = new URL(t);
      const p = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:\//.test(p)) return p.slice(1);
      return p;
    } catch {
      return null;
    }
  }
  if (t.startsWith("/") || t.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(t)) {
    return t;
  }
  return null;
}

function toFileUrl(filePath: string): string {
  const norm = filePath.replace(/\\/g, "/");
  return `file://${norm.startsWith("/") ? "" : "/"}${encodeURI(norm)}`;
}

function fileError(e: unknown, opts?: { agentDisconnected?: boolean }): string {
  const err = e as RelayError;
  if (err?.code === "unsupported") return "这台电脑的 atma 后台版本太旧，暂不支持该文件操作：在那台电脑上运行 atma update。";
  if (err?.code === "forbidden") return err.message || "这个文件可能含有密钥（如 .env、私钥），为了安全禁止操作。";
  if (isDisconnectedAgentFileError(err, opts)) return DISCONNECTED_SAVE_NO_CANDIDATE_MSG;
  if (err?.code === "not_found") return "找不到了：可能已被删除或改名，刷新文件树再试。";
  if (err?.code === "conflict") return err.message || "文件已被外部修改，请先重新加载或选择覆盖保存。";
  if (err?.code === "bad_request") return err.message || "这个路径不能这样操作。";
  if (err?.code === "offline" || err?.code === "timeout") {
    const base = err.message?.trim() || (err.code === "timeout" ? "请求超时" : "电脑当前离线");
    return /那台电脑可能离线了/.test(base) ? base : `${base}：那台电脑可能离线了。`;
  }
  return (e as Error)?.message || "操作失败";
}

const UTF8_ENCODER = new TextEncoder();

export function utf8ByteLength(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function formatFileBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${bytes} B`;
}

export function normalizeRelWorkspacePath(p: string): string {
  return p
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/^\/+|\/+$/g, "");
}

export function parentDirOfPath(relPath: string): string {
  const clean = normalizeRelWorkspacePath(relPath);
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : "";
}

export const FILE_TREE_SEARCH_DEBOUNCE_MS = 160;
export const FILE_TREE_SEARCH_LIMIT = 80;
export const FILE_TREE_SEARCH_EVENT = "pocket:filetree-search";
export const FILE_TREE_REVEAL_EVENT = "pocket:filetree-reveal";

export type WorkspaceSearchMode = "files" | "content";
export type WorkspaceSearchResultPayload = RpcResult<"files.search">;

export interface WorkspaceSearchState {
  mode: WorkspaceSearchMode;
  query: string;
  caseSensitive: boolean;
  loading: boolean;
  error: string | null;
  result: WorkspaceSearchResultPayload | null;
}

export function isDirectoryReadError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return /这是一个目录|无法当文件打开|\bEISDIR\b/i.test(msg);
}

/**
 * Determines whether a FileViewer tab belongs to THIS local computer.
 * Never treats an offline remote agent's `tab.absPath` as a local disk path.
 */
export function isLocalFileTabOwner(opts: {
  nativeAvailable: boolean;
  hasLiveAgent: boolean;
  agentDeviceId?: string;
  inferredDeviceId?: string;
  localHostId?: string | null;
  absPath?: string;
}): boolean {
  if (!opts.nativeAvailable) return false;
  if (opts.hasLiveAgent) {
    return Boolean(opts.localHostId && opts.agentDeviceId && opts.localHostId === opts.agentDeviceId);
  }
  if (!opts.absPath?.trim()) return false;
  if (!opts.inferredDeviceId || opts.inferredDeviceId === "local") return true;
  return Boolean(opts.localHostId && opts.inferredDeviceId === opts.localHostId);
}

/** Keeps `.html` preview enabled by default even when a `#L1` line suffix was attached to the link. */
export function shouldDefaultHtmlPreview(opts: {
  isHtml: boolean;
  isMd: boolean;
  isSvg: boolean;
  isCsv: boolean;
  isJsonLines: boolean;
  isRtfExt: boolean;
  line?: number;
}): boolean {
  return opts.isHtml || (!opts.line && (opts.isMd || opts.isSvg || opts.isCsv || opts.isJsonLines || opts.isRtfExt));
}

export function splitHighlightedSnippet(
  text: string,
  matchStart: number,
  matchEnd: number,
): { before: string; match: string; after: string } {
  const safeStart = Math.max(0, Math.min(Math.floor(matchStart), text.length));
  const safeEnd = Math.max(safeStart, Math.min(Math.floor(matchEnd), text.length));
  return {
    before: text.slice(0, safeStart),
    match: text.slice(safeStart, safeEnd),
    after: text.slice(safeEnd),
  };
}

export function createWorkspaceSearchController(deps: {
  runLocal?: (req: {
    query: string;
    mode: WorkspaceSearchMode;
    limit: number;
    caseSensitive: boolean;
  }) => Promise<WorkspaceSearchResultPayload | null>;
  runRpc: (req: {
    query: string;
    mode: WorkspaceSearchMode;
    limit: number;
    caseSensitive: boolean;
  }) => Promise<WorkspaceSearchResultPayload>;
  onState: (state: WorkspaceSearchState) => void;
}) {
  let requestSeq = 0;
  let state: WorkspaceSearchState = {
    mode: "files",
    query: "",
    caseSensitive: false,
    loading: false,
    error: null,
    result: null,
  };

  const emit = (patch: Partial<WorkspaceSearchState>) => {
    state = { ...state, ...patch };
    deps.onState(state);
  };

  const execute = async (override?: Partial<Pick<WorkspaceSearchState, "query" | "mode" | "caseSensitive">>) => {
    const query = override?.query ?? state.query;
    const mode = override?.mode ?? state.mode;
    const caseSensitive = override?.caseSensitive ?? state.caseSensitive;
    const trimmed = query.trim();
    const seq = ++requestSeq;
    if (!trimmed) {
      emit({ query, mode, caseSensitive, loading: false, error: null, result: null });
      return null;
    }
    emit({ query, mode, caseSensitive, loading: true, error: null });
    const req = { query: trimmed, mode, limit: FILE_TREE_SEARCH_LIMIT, caseSensitive };
    try {
      let res: WorkspaceSearchResultPayload | null = null;
      if (deps.runLocal) {
        try {
          res = await deps.runLocal(req);
        } catch {
          res = null;
        }
      }
      if (!res) {
        res = await deps.runRpc(req);
      }
      if (seq !== requestSeq) return null;
      emit({ loading: false, error: null, result: res });
      return res;
    } catch (err) {
      if (seq !== requestSeq) return null;
      emit({ loading: false, error: fileError(err), result: null });
      return null;
    }
  };

  return {
    getState: () => state,
    execute,
    cancel: () => {
      requestSeq += 1;
    },
    reset: () => {
      requestSeq += 1;
      emit({ query: "", loading: false, error: null, result: null });
    },
  };
}

export function matchesDeletedFilePath(
  openPath: string,
  deletedPath: string,
  isDir: boolean,
  agentCwd?: string,
): boolean {
  const del = normalizeRelWorkspacePath(deletedPath);
  if (!del) return false;
  const openNorm = openPath.replace(/\\/g, "/");
  const isAbsLike = /^(\/|~\/|~|[A-Za-z]:[\\/])/.test(openNorm);
  let openRel: string;
  if (isAbsLike) {
    if (!agentCwd) return false;
    const cwdNorm = agentCwd.replace(/\\/g, "/").replace(/\/+$/, "");
    if (!cwdNorm || !openNorm.startsWith(`${cwdNorm}/`)) return false;
    openRel = normalizeRelWorkspacePath(openNorm.slice(cwdNorm.length + 1));
  } else {
    openRel = normalizeRelWorkspacePath(openNorm);
  }
  if (!openRel) return false;
  if (openRel === del) return true;
  if (isDir && openRel.startsWith(`${del}/`)) return true;
  return false;
}

function stripFileUriToPath(raw: string): string {
  const trimmed = raw.trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  let rest = trimmed.replace(/^file:\/\//i, "");
  if (/^localhost\//i.test(rest)) {
    rest = rest.slice("localhost".length);
  }
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // Keep original bytes if percent-encoding is malformed.
  }
  if (/^\/[A-Za-z]:[\\/]/.test(rest)) {
    return rest.slice(1);
  }
  if (rest === "/~" || rest.startsWith("/~/")) {
    return rest.slice(1);
  }
  return rest;
}

function normalizePosixComparablePath(raw: string): { path: string; isAbs: boolean; isHome: boolean; winDrive: boolean } {
  const unwrapped = stripFileUriToPath(raw).replace(/\\/g, "/");
  if (!unwrapped) return { path: "", isAbs: false, isHome: false, winDrive: false };

  const winDriveMatch = /^([A-Za-z]):(\/.*|$)/.exec(unwrapped);
  const isUnc = unwrapped.startsWith("//") && !unwrapped.startsWith("///");
  const isHome = unwrapped === "~" || unwrapped.startsWith("~/");
  const isUnixAbs = !winDriveMatch && !isUnc && unwrapped.startsWith("/");
  const isAbs = Boolean(winDriveMatch || isUnc || isUnixAbs || isHome);

  let prefix = "";
  let body = unwrapped;
  if (winDriveMatch) {
    prefix = `${winDriveMatch[1]!.toUpperCase()}:`;
    body = winDriveMatch[2] || "/";
  } else if (isUnc) {
    prefix = "//";
    body = unwrapped.slice(2);
  } else if (isHome) {
    prefix = "~";
    body = unwrapped.slice(1);
  } else if (isUnixAbs) {
    prefix = "/";
    body = unwrapped.slice(1);
  }

  const rawSegments = body.split("/");
  const resolved: string[] = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i]!;
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") {
        resolved.pop();
      } else if (!isAbs) {
        resolved.push("..");
      }
      continue;
    }
    resolved.push(seg);
  }

  let joined: string;
  if (winDriveMatch) {
    joined = `${prefix}/${resolved.join("/")}`;
  } else if (isUnc) {
    joined = `${prefix}${resolved.join("/")}`;
  } else if (isHome) {
    joined = resolved.length > 0 ? `~/${resolved.join("/")}` : "~";
  } else if (isUnixAbs) {
    joined = `/${resolved.join("/")}`;
  } else {
    joined = resolved.join("/");
  }

  // Canonicalize macOS firmlink/symlink root aliases (/private/var <-> /var, /private/tmp <-> /tmp, /private/etc <-> /etc).
  if (isUnixAbs && /^\/private\/(?:var|tmp|etc)(?:\/|$)/.test(joined)) {
    joined = joined.slice("/private".length);
  }

  return { path: joined, isAbs, isHome, winDrive: Boolean(winDriveMatch) };
}

function hasGitPathSegment(p: string): boolean {
  return p
    .replace(/\\/g, "/")
    .split("/")
    .some((seg) => seg.toLowerCase() === ".git");
}

export function resolveWorkspaceWritePath(
  tabPath: string,
  resolvedPath: string | undefined,
  agentCwd?: string,
): string | null {
  const normTab = normalizePosixComparablePath(tabPath);
  if (!normTab.path) return null;

  if (!normTab.isAbs) {
    const normResolved = resolvedPath ? normalizePosixComparablePath(resolvedPath) : null;
    const candidate = normalizeRelWorkspacePath(
      normResolved && !normResolved.isAbs && normResolved.path ? normResolved.path : normTab.path,
    );
    if (!candidate || candidate.split("/").includes("..")) return null;
    return candidate;
  }

  if (agentCwd) {
    const normCwd = normalizePosixComparablePath(agentCwd);
    const cwdPath = normCwd.path.replace(/\/+$/, "");
    if (cwdPath) {
      const tabComparable = normTab.winDrive ? normTab.path.toLowerCase() : normTab.path;
      const cwdComparable = normCwd.winDrive ? cwdPath.toLowerCase() : cwdPath;
      if (tabComparable.startsWith(`${cwdComparable}/`)) {
        const rel = normalizeRelWorkspacePath(normTab.path.slice(cwdPath.length + 1));
        if (rel && !rel.split("/").includes("..")) return rel;
      }
    }
  }

  return null;
}

export type FileWriteTransport = "rpc" | "local";

export interface FileEditEligibility {
  canEdit: boolean;
  reason?: string;
  writePath: string | null;
  writeTransport?: FileWriteTransport | null;
}

export function shouldAutoEnterDirectEdit(opts: {
  canEdit: boolean;
  defaultPreview: boolean;
  preview: boolean;
  isDir: boolean;
  userExitedToReadOnly: boolean;
}): boolean {
  if (!opts.canEdit || opts.isDir || opts.userExitedToReadOnly) return false;
  if (opts.defaultPreview || opts.preview) return false;
  return true;
}

/**
 * Resolves the user-facing read-only reason for a loaded FileViewer.
 * Evaluates offline host, oversized deferred HTML, and direct-stream/direct-fetch binaries
 * BEFORE generic `editability.reason`, guaranteeing a loaded file never reports "文件尚未加载完成".
 */
export function resolveViewerReadOnlyReason(opts: {
  canEdit: boolean;
  isViewerLoaded: boolean;
  isDirView: boolean;
  hostOffline: boolean;
  canLocalDirectWrite: boolean;
  isHtml: boolean;
  fileSize: number | null | undefined;
  isDirectFetchBinary: boolean;
  isDirectStreamMedia: boolean;
  editabilityReason?: string;
}): string | null {
  if (opts.canEdit || !opts.isViewerLoaded || opts.isDirView) return null;
  if (opts.hostOffline && !opts.canLocalDirectWrite) {
    return "远程主机当前离线，文件为只读状态";
  }
  if (opts.isHtml && opts.fileSize != null && opts.fileSize > FILES_LIMITS.writeMax) {
    return `文件超过 ${Math.round(FILES_LIMITS.writeMax / (1024 * 1024))} MB 在线编辑上限`;
  }
  if (opts.isDirectFetchBinary || opts.isDirectStreamMedia) {
    return "仅支持编辑纯文本或代码文件";
  }
  if (opts.editabilityReason && opts.editabilityReason !== "文件尚未加载完成") {
    return opts.editabilityReason;
  }
  return "当前文件为只读状态";
}

/**
 * Symmetrically reconciles 1ms rounding skew between Rust `floor(mtimeMs)` and Node `Math.round(mtimeMs)`
 * when a file opened via one transport (`local` or `rpc`) is saved via the opposite transport.
 */
export function reconcileCrossRuntimeMtime(opts: {
  direction: "local-to-rpc" | "rpc-to-local";
  expectedMtime: number;
  currentSize: number;
  probeMtime: number;
  probeSize: number;
}): number | null {
  if (opts.probeSize !== opts.currentSize) return null;
  if (opts.direction === "local-to-rpc") {
    return opts.probeMtime === opts.expectedMtime || opts.probeMtime === opts.expectedMtime + 1
      ? opts.probeMtime
      : null;
  }
  return opts.probeMtime === opts.expectedMtime || opts.probeMtime + 1 === opts.expectedMtime
    ? opts.probeMtime
    : null;
}

export const MAX_EDITABLE_SINGLE_LINE_CHARS = 131_072;

export function findMaxSingleLineLength(text: string): number {
  let max = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 10 || code === 13) {
      const len = i - start;
      if (len > max) max = len;
      start = i + 1;
    }
  }
  const tail = text.length - start;
  return tail > max ? tail : max;
}

export function evaluateFileEditability(input: {
  hasAgent: boolean;
  hasLocalDirectWrite?: boolean;
  localWritePath?: string | null;
  hostOffline?: boolean;
  data: Pick<RpcResult<"files.read">, "path" | "binary" | "kind" | "truncated" | "text"> | null;
  text: string;
  textComplete: boolean;
  loadWarning: { cappedBySafetyCeiling: boolean; stalled: boolean; partialErrorMessage: string | null } | null;
  tabPath: string;
  agentCwd?: string;
}): FileEditEligibility {
  const hasLocalDirectWrite = Boolean(input.hasLocalDirectWrite);
  if (input.hostOffline && !hasLocalDirectWrite) {
    return {
      canEdit: false,
      reason: "远程主机当前离线，文件为只读状态",
      writePath: null,
      writeTransport: null,
    };
  }
  if (!input.hasAgent && !hasLocalDirectWrite) {
    return {
      canEdit: false,
      reason: "当前文件没有关联在线 Agent，且无本机直写通道",
      writePath: null,
      writeTransport: null,
    };
  }
  if (!input.data) {
    return { canEdit: false, reason: "文件尚未加载完成", writePath: null, writeTransport: null };
  }
  const isNonTextKind = Boolean(input.data.kind && input.data.kind !== "text");
  if (input.data.binary || isNonTextKind || input.data.text === undefined) {
    return { canEdit: false, reason: "仅支持编辑纯文本或代码文件", writePath: null, writeTransport: null };
  }
  if (
    !input.textComplete ||
    input.data.truncated ||
    input.loadWarning?.cappedBySafetyCeiling ||
    input.loadWarning?.stalled ||
    Boolean(input.loadWarning?.partialErrorMessage)
  ) {
    return {
      canEdit: false,
      reason: "文件未完整加载或已截断，禁止在线编辑",
      writePath: null,
      writeTransport: null,
    };
  }
  if (utf8ByteLength(input.text) > FILES_LIMITS.writeMax) {
    return {
      canEdit: false,
      reason: `文件超过 ${Math.round(FILES_LIMITS.writeMax / (1024 * 1024))} MB 在线编辑上限`,
      writePath: null,
      writeTransport: null,
    };
  }
  if (findMaxSingleLineLength(input.text) > MAX_EDITABLE_SINGLE_LINE_CHARS) {
    return {
      canEdit: false,
      reason: "文件包含超长单行内嵌数据（> 128 KB），为避免编辑器排版卡顿已禁用在线编辑",
      writePath: null,
      writeTransport: null,
    };
  }
  if (input.hasAgent && !input.hostOffline) {
    const writePath = resolveWorkspaceWritePath(input.tabPath, input.data.path, input.agentCwd);
    if (writePath) {
      if (hasGitPathSegment(writePath)) {
        return {
          canEdit: false,
          reason: "为防止仓库损坏，禁止直接编辑 .git 内部文件",
          writePath: null,
          writeTransport: null,
        };
      }
      return { canEdit: true, writePath, writeTransport: "rpc" };
    }
  }
  if (hasLocalDirectWrite) {
    const candidateLocal = (input.localWritePath?.trim() || input.tabPath.trim());
    if (candidateLocal) {
      if (hasGitPathSegment(candidateLocal)) {
        return {
          canEdit: false,
          reason: "为防止仓库损坏，禁止直接编辑 .git 内部文件",
          writePath: null,
          writeTransport: null,
        };
      }
      return { canEdit: true, writePath: candidateLocal, writeTransport: "local" };
    }
  }
  return {
    canEdit: false,
    reason: "仅支持编辑 Agent 工作目录内的文件",
    writePath: null,
    writeTransport: null,
  };
}

export function applyEditorTabIndent(
  value: string,
  selectionStart: number,
  selectionEnd: number,
  shiftKey: boolean,
): { value: string; selectionStart: number; selectionEnd: number } {
  const start = Math.max(0, Math.min(value.length, selectionStart));
  const end = Math.max(start, Math.min(value.length, selectionEnd));
  if (!shiftKey) {
    const selected = value.slice(start, end);
    if (start === end || !selected.includes("\n")) {
      const next = `${value.slice(0, start)}  ${value.slice(end)}`;
      return { value: next, selectionStart: start + 2, selectionEnd: start + 2 };
    }
    const lineStart = value.lastIndexOf("\n", start - 1) + 1;
    const block = value.slice(lineStart, end);
    const lines = block.split("\n");
    const indented = lines.map((line) => `  ${line}`).join("\n");
    const next = `${value.slice(0, lineStart)}${indented}${value.slice(end)}`;
    return {
      value: next,
      selectionStart: start + 2,
      selectionEnd: end + lines.length * 2,
    };
  }
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  const block = value.slice(lineStart, end);
  const lines = block.split("\n");
  let removedFirst = 0;
  let removedTotal = 0;
  const outdented = lines
    .map((line, idx) => {
      let remove = 0;
      if (line.startsWith("  ")) remove = 2;
      else if (line.startsWith("\t") || line.startsWith(" ")) remove = 1;
      if (idx === 0) removedFirst = remove;
      removedTotal += remove;
      return line.slice(remove);
    })
    .join("\n");
  const next = `${value.slice(0, lineStart)}${outdented}${value.slice(end)}`;
  return {
    value: next,
    selectionStart: Math.max(lineStart, start - removedFirst),
    selectionEnd: Math.max(lineStart, end - removedTotal),
  };
}

function openTab(tab: WbTab, opts?: { fromAgentKey?: string }): void {
  wb.set((s) => {
    const incomingAbs = tab.kind === "file" ? fileAbsPath(tab.path, tab.absPath) : undefined;
    const same = s.tabs.find((t) => {
      if (t.kind !== "file" || tab.kind !== "file") return false;
      const existingAbs = fileAbsPath(t.path, t.absPath);
      if (existingAbs && incomingAbs && existingAbs !== incomingAbs) return false;
      if (t.agent === tab.agent && normalizeFilePath(t.path) === normalizeFilePath(tab.path)) return true;
      return Boolean(incomingAbs && existingAbs === incomingAbs && (t.agent === tab.agent || t.agent.split("/")[0] === tab.agent.split("/")[0]));
    });
    const targetId = same ? same.id : tab.id;
    const nextTabs = same
      ? s.tabs.map((t) => {
          if (t.id !== same.id || t.kind !== "file" || tab.kind !== "file") return t;
          const next = { ...t, ...(tab.absPath ? { absPath: tab.absPath } : {}), ...(tab.line !== undefined ? { line: tab.line } : {}), ...(tab.endLine !== undefined ? { endLine: tab.endLine } : {}) };
          if (tab.line !== undefined && tab.endLine === undefined) delete next.endLine;
          return next;
        })
      : [...s.tabs, tab];
    const nextReturn = { ...s.returnAgentByTab };
    if (opts?.fromAgentKey) {
      nextReturn[targetId] = opts.fromAgentKey;
    } else if (nextReturn[targetId]) {
      delete nextReturn[targetId];
    }
    return {
      ...s,
      tabs: nextTabs,
      active: targetId,
      history: pushWbHistory(s.history, s.active, targetId),
      returnAgentByTab: nextReturn,
    };
  });
}

export function openWorkbenchFileFromAgent(
  agentKey: string,
  path: string,
  title: string,
  opts?: { absPath?: string; line?: number; endLine?: number },
): void {
  openTab(
    {
      id: `file-${++tabSeq}`,
      kind: "file",
      agent: agentKey,
      path,
      title,
      ...(opts?.absPath ? { absPath: opts.absPath } : {}),
      ...(opts?.line !== undefined ? { line: opts.line } : {}),
      ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
    },
    { fromAgentKey: agentKey },
  );
}

function closeTabs(ids: string[]): void {
  const idSet = new Set(ids);
  for (const id of ids) {
    const t = wb.get().tabs.find((x) => x.id === id);
    if (t?.kind === "web") void native.browserClose(t.id);
  }
  let backToAgentKey: string | undefined;
  wb.set((s) => {
    const wasActiveId = s.active && idSet.has(s.active) ? s.active : null;
    backToAgentKey = wasActiveId ? s.returnAgentByTab[wasActiveId] : undefined;
    const tabs = s.tabs.filter((t) => !idSet.has(t.id));
    const tabSet = new Set(tabs.map((t) => t.id));
    const history = s.history.filter((id) => tabSet.has(id));
    const nextReturn: Record<string, string> = {};
    for (const [k, v] of Object.entries(s.returnAgentByTab)) {
      if (tabSet.has(k)) nextReturn[k] = v;
    }
    let active = s.active && tabSet.has(s.active) ? s.active : null;
    if (wasActiveId) {
      let fromHist: string | null = null;
      for (let k = history.length - 1; k >= 0; k -= 1) {
        if (tabSet.has(history[k]!)) {
          fromHist = history[k]!;
          break;
        }
      }
      if (!fromHist) {
        const closedIdx = s.tabs.findIndex((t) => t.id === wasActiveId);
        fromHist = tabs[Math.min(Math.max(0, closedIdx), tabs.length - 1)]?.id ?? null;
      }
      active = fromHist;
    }
    return { ...s, tabs, active, history, returnAgentByTab: nextReturn };
  });
  if (backToAgentKey && typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("pocket:workbench-back-to-agent", { detail: { agentKey: backToAgentKey } }));
  }
}

export function newWebTab(url: string): void {
  openTab({ id: `web-${++tabSeq}`, kind: "web", url, title: url === "about:blank" ? "新标签页" : url });
}

// File tree ---------------------------------------------------------------------

type Listing = RpcResult<"files.list">;
export type FileTreeSlot = Listing | { error: string } | "loading";

export interface FileTreeStateSnapshot {
  lists: Record<string, FileTreeSlot>;
  open: Set<string>;
  /** Non-destructive refresh/timeout errors kept alongside preserved SWR cached listings. */
  refreshErrors?: Record<string, string>;
}

export interface FetchFileTreeListingDeps {
  isTauri: () => boolean;
  isMockMode: () => boolean;
  getLocalHostId: () => Promise<string | null> | string | null;
  localListFiles: (params: {
    cwd: string;
    path?: string;
    hidden?: boolean;
    all?: boolean;
    limit?: number;
  }) => Promise<Listing | null>;
  rpcListFiles: (
    deviceId: string,
    params: { agent: string; path: string; hidden: boolean; all: boolean },
  ) => Promise<Listing>;
  onWarn?: (message: string) => void;
}

/**
 * Resolves a directory listing using Tauri's millisecond native `local_list_files` fast path
 * whenever the target belongs to this computer (`isTauri() && deviceId === localHostId && cwd && !mock`),
 * falling back to `rpcCall(deviceId, "files.list")` ONLY when native returns `null` or is unsupported.
 */
export async function fetchFileTreeListing(
  deviceId: string,
  agentCwd: string | undefined,
  params: { agent: string; path: string; hidden: boolean; all: boolean },
  deps: FetchFileTreeListingDeps,
): Promise<Listing> {
  const cwd = agentCwd?.trim();
  if (deps.isTauri() && cwd && !deps.isMockMode()) {
    const localHostId = await deps.getLocalHostId();
    if (localHostId && deviceId === localHostId) {
      try {
        const localRes = await deps.localListFiles({
          cwd,
          path: params.path,
          hidden: params.hidden,
          all: params.all,
        });
        if (localRes) return localRes;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        const msg = err instanceof Error ? err.message : String(err);
        const isUnsupported =
          code === "unsupported" ||
          /command\s+local_list_files\s+not\s+found|unknown\s+command|not\s+supported|仅桌面端支持/i.test(msg);
        if (!isUnsupported) {
          throw err;
        }
        deps.onWarn?.(`local_list_files unsupported, falling back to rpc: ${msg}`);
      }
    }
  }
  return deps.rpcListFiles(deviceId, params);
}

export interface FileTreeLoadOptions {
  silent?: boolean;
  retryAttempt?: number;
}

export interface FileTreeSwrCache {
  get: (key: string, nowMs?: number) => Listing | undefined;
  set: (key: string, listing: Listing, nowMs?: number) => void;
  delete: (key: string) => void;
  invalidateWorkspacePath: (
    deviceId: string,
    cwd: string | undefined,
    relPath: string,
    opts?: { includeDescendants?: boolean },
  ) => void;
  clear: () => void;
  size: () => number;
}

export interface FileTreeLoadControllerDeps {
  callFilesList: (
    deviceId: string,
    params: { agent: string; path: string; hidden: boolean; all: boolean },
  ) => Promise<Listing>;
  isOptimistic?: (agentKey: string) => boolean;
  onStateChange: (snapshot: FileTreeStateSnapshot) => void;
  onWarn?: (message: string) => void;
  scheduleTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  now?: () => number;
  retryDelaysMs?: readonly number[];
  freshSwitchGraceMs?: number;
  /** Optional bounded SWR cache shared across pane switches/re-mounts (omitted in isolated unit tests by default). */
  swrCache?: FileTreeSwrCache;
}

const FILE_TREE_RETRY_DELAYS_MS = [250, 600] as const;
const FILE_TREE_FRESH_SWITCH_GRACE_MS = 2_000;
/** Max cached directory listings held in desktop FileTree SWR LRU cache across pane switches. */
export const FILE_TREE_SWR_CACHE_MAX = 128;
/** Stale-while-revalidate window (ms) for instant 0 ms directory rendering before silent refresh. */
export const FILE_TREE_SWR_TTL_MS = 60_000;
/** Max directory nesting depth rendered by FileTree to guarantee zero RangeError stack overflow on symlink/malformed loops. */
export const MAX_FILE_TREE_DEPTH = 32;

export function canDescendFileTreeDir(
  nextPath: string,
  nextDepth: number,
  ancestors: ReadonlySet<string>,
): boolean {
  if (nextDepth > MAX_FILE_TREE_DEPTH) return false;
  const norm = normalizeRelWorkspacePath(nextPath);
  return !ancestors.has(nextPath) && !ancestors.has(norm);
}
const AGENT_MISSING_ERR_RE = /找不到这个\s*agent|不在这台电脑上/i;
const FS_MISSING_ERR_RE =
  /\bENOENT\b|没有这个文件或目录|没有这个目录|工作目录已经不在了|没有工作目录|no such file or directory/i;

function normalizeFileTreeCwd(cwd: string | undefined): string {
  if (!cwd) return "";
  const trimmed = cwd.trim();
  if (!trimmed) return "";
  return trimmed.replace(/[\\/]+$/, "") || "/";
}

function makeFileTreeWorkspaceKey(agent: Pick<Agent, "deviceId" | "cwd">, showHidden: boolean, showIgnored: boolean): string {
  return `${agent.deviceId}\u0000${normalizeFileTreeCwd(agent.cwd)}\u0000${showHidden ? 1 : 0}\u0000${showIgnored ? 1 : 0}`;
}

export function makeFileTreeSwrKey(
  agent: Pick<Agent, "deviceId" | "cwd">,
  path: string,
  showHidden: boolean,
  showIgnored: boolean,
): string {
  return `${makeFileTreeWorkspaceKey(agent, showHidden, showIgnored)}\u0000${normalizeRelWorkspacePath(path)}`;
}

export function createFileTreeSwrCache(
  maxEntries = FILE_TREE_SWR_CACHE_MAX,
  ttlMs = FILE_TREE_SWR_TTL_MS,
): FileTreeSwrCache {
  const cap = Math.max(1, Math.floor(maxEntries));
  const ttl = Math.max(1, Math.floor(ttlMs));
  const entries = new Map<string, { at: number; listing: Listing }>();

  return {
    get(key, nowMs = Date.now()) {
      const hit = entries.get(key);
      if (!hit) return undefined;
      if (nowMs - hit.at >= ttl) {
        entries.delete(key);
        return undefined;
      }
      entries.delete(key);
      entries.set(key, hit);
      return hit.listing;
    },
    set(key, listing, nowMs = Date.now()) {
      if (entries.has(key)) {
        entries.delete(key);
      } else {
        while (entries.size >= cap) {
          const oldest = entries.keys().next().value;
          if (oldest === undefined) break;
          entries.delete(oldest);
        }
      }
      entries.set(key, { at: nowMs, listing });
    },
    delete(key) {
      entries.delete(key);
    },
    invalidateWorkspacePath(deviceId, cwd, relPath, opts) {
      const wsPrefix = `${deviceId}\u0000${normalizeFileTreeCwd(cwd)}\u0000`;
      const normPath = normalizeRelWorkspacePath(relPath);
      const descendantPrefix = normPath ? `${normPath}/` : "";
      for (const key of [...entries.keys()]) {
        if (!key.startsWith(wsPrefix)) continue;
        const parts = key.split("\u0000");
        const cachedPath = parts[4] ?? "";
        if (
          cachedPath === normPath ||
          (opts?.includeDescendants &&
            (normPath === "" || cachedPath.startsWith(descendantPrefix)))
        ) {
          entries.delete(key);
        }
      }
    },
    clear() {
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}

const sharedFileTreeSwrCache = createFileTreeSwrCache();

function isLoadedFileTreeListing(slot: FileTreeSlot | undefined): slot is Listing {
  return Boolean(slot && slot !== "loading" && !("error" in slot));
}

export interface FileTreeLoadController {
  getState: () => FileTreeStateSnapshot;
  getWorkspaceGen: () => number;
  getPathReqGen: (path: string) => number;
  getPendingRetryCount: () => number;
  activate: () => void;
  deactivate: () => void;
  syncTarget: (nextAgent: Agent, showHidden: boolean, showIgnored: boolean) => void;
  load: (path: string, opts?: FileTreeLoadOptions) => Promise<void>;
  toggleDir: (path: string) => void;
  revealPath: (dirPath: string) => void;
  pruneDeletedDir: (dirPath: string) => void;
  refreshAll: () => void;
}

/**
 * Stateful request-generation, workspace-keyed reset, and optimistic-race retry controller
 * powering `FileTree`. Guarantees:
 *  - Switching `agent.key` inside the same `deviceId:cwd` never wipes `lists` or collapses `open`.
 *  - Stale / out-of-order responses and errors are fenced by monotonic `workspaceGen` + per-path `pathReqGen`.
 *  - `not_found` during a live split / optimistic race never replaces an already-loaded listing
 *    with a red error, and retries unloaded paths with short bounded backoff or instant recovery
 *    when a confirmed agent arrives.
 */
export function createFileTreeLoadController(
  initialAgent: Agent,
  initialShowHidden: boolean,
  initialShowIgnored: boolean,
  deps: FileTreeLoadControllerDeps,
): FileTreeLoadController {
  const isOptimistic = deps.isOptimistic ?? isOptimisticAgentKey;
  const scheduleTimer = deps.scheduleTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimer = deps.cancelTimer ?? ((handle) => clearTimeout(handle));
  const now = deps.now ?? (() => Date.now());
  const retryDelaysMs = deps.retryDelaysMs ?? FILE_TREE_RETRY_DELAYS_MS;
  const freshSwitchGraceMs = deps.freshSwitchGraceMs ?? FILE_TREE_FRESH_SWITCH_GRACE_MS;

  let agent = initialAgent;
  let showHidden = initialShowHidden;
  let showIgnored = initialShowIgnored;
  let workspaceKey = makeFileTreeWorkspaceKey(initialAgent, initialShowHidden, initialShowIgnored);
  let workspaceGen = 0;
  let nextReqSeq = 0;
  const pathReqGen = new Map<string, number>();
  const activeReqWsGen = new Map<string, number>();
  const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  let agentSwitchedAt = now();
  let wasAgentOptimistic = isOptimistic(initialAgent.key);
  let started = false;
  let disposed = false;

  let lists: Record<string, FileTreeSlot> = {};
  let open = new Set<string>([""]);
  let refreshErrors: Record<string, string> = {};

  const emit = () => {
    if (disposed) return;
    deps.onStateChange({ lists, open, refreshErrors });
  };

  const clearRefreshError = (path: string): boolean => {
    if (!(path in refreshErrors)) return false;
    const next = { ...refreshErrors };
    delete next[path];
    refreshErrors = next;
    return true;
  };

  const cancelRetry = (path: string) => {
    const t = retryTimers.get(path);
    if (t !== undefined) {
      cancelTimer(t);
      retryTimers.delete(path);
    }
  };

  const cancelAllRetries = () => {
    for (const t of retryTimers.values()) cancelTimer(t);
    retryTimers.clear();
  };

  const load = async (path: string, opts?: FileTreeLoadOptions): Promise<void> => {
    if (disposed) return;
    const wsGen = workspaceGen;
    const reqGen = ++nextReqSeq;
    pathReqGen.set(path, reqGen);
    activeReqWsGen.set(path, wsGen);
    cancelRetry(path);

    const reqAgent = agent;
    const reqShowHidden = showHidden;
    const reqShowIgnored = showIgnored;
    const attempt = opts?.retryAttempt ?? 0;
    const wasOptimisticAtReq = isOptimistic(reqAgent.key);
    const swrKey = deps.swrCache
      ? makeFileTreeSwrKey(reqAgent, path, reqShowHidden, reqShowIgnored)
      : null;

    if (isLoadedFileTreeListing(lists[path])) {
      if (clearRefreshError(path)) {
        emit();
      }
    } else {
      const swrHit = swrKey ? deps.swrCache!.get(swrKey, now()) : undefined;
      if (swrHit) {
        clearRefreshError(path);
        lists = { ...lists, [path]: swrHit };
        emit();
      } else if (!opts?.silent) {
        clearRefreshError(path);
        lists = { ...lists, [path]: "loading" };
        emit();
      }
    }

    try {
      const res = await deps.callFilesList(reqAgent.deviceId, {
        agent: reqAgent.key,
        path,
        hidden: reqShowHidden,
        all: reqShowIgnored,
      });
      if (pathReqGen.get(path) === reqGen) activeReqWsGen.delete(path);
      if (disposed || workspaceGen !== wsGen || pathReqGen.get(path) !== reqGen) return;
      if (swrKey) {
        deps.swrCache!.set(swrKey, res, now());
      }
      clearRefreshError(path);
      lists = { ...lists, [path]: res };
      emit();
    } catch (e) {
      if (pathReqGen.get(path) === reqGen) activeReqWsGen.delete(path);
      if (disposed || workspaceGen !== wsGen || pathReqGen.get(path) !== reqGen) return;
      const errCode = (e as RelayError)?.code;
      const errMsg = (e as Error)?.message ?? "";
      const isNotFound = errCode === "not_found";
      const existing = lists[path];
      const currentAgent = agent;
      const agentSwitchedDuringFlight = currentAgent.key !== reqAgent.key;
      const isAgentMissingErr = isNotFound && AGENT_MISSING_ERR_RE.test(errMsg);
      const isFsMissingErr = isNotFound && FS_MISSING_ERR_RE.test(errMsg);
      const isAgentOptimistic =
        wasOptimisticAtReq || isOptimistic(reqAgent.key) || isOptimistic(currentAgent.key);
      // Only treat `not_found` as a transient split/optimistic agent race when it is NOT a filesystem ENOENT
      // and either the error explicitly says agent-missing, an optimistic agent is involved, the agent switched
      // mid-flight, or root `""` failed inside the fresh-switch grace window.
      const isOptimisticOrSplitRace =
        isNotFound &&
        !isFsMissingErr &&
        (isAgentMissingErr ||
          isAgentOptimistic ||
          agentSwitchedDuringFlight ||
          (path === "" && now() - agentSwitchedAt <= freshSwitchGraceMs));

      if (isLoadedFileTreeListing(existing) && isOptimisticOrSplitRace) {
        if (agentSwitchedDuringFlight && !isOptimistic(currentAgent.key) && attempt < retryDelaysMs.length) {
          void load(path, { silent: true, retryAttempt: attempt + 1 });
        }
        return;
      }

      if (!isLoadedFileTreeListing(existing) && isOptimisticOrSplitRace) {
        if (agentSwitchedDuringFlight && !isOptimistic(currentAgent.key) && attempt < retryDelaysMs.length) {
          if (lists[path] !== "loading") {
            lists = { ...lists, [path]: "loading" };
            emit();
          }
          void load(path, { silent: false, retryAttempt: attempt + 1 });
          return;
        }
        if (attempt < retryDelaysMs.length) {
          if (lists[path] !== "loading") {
            lists = { ...lists, [path]: "loading" };
            emit();
          }
          const delayMs = retryDelaysMs[attempt]!;
          const timer = scheduleTimer(() => {
            retryTimers.delete(path);
            if (disposed || workspaceGen !== wsGen || pathReqGen.get(path) !== reqGen) return;
            void load(path, { silent: false, retryAttempt: attempt + 1 });
          }, delayMs);
          retryTimers.set(path, timer);
          return;
        }
      }

      const formattedErr = fileError(e);
      if (swrKey && isFsMissingErr) {
        deps.swrCache!.delete(swrKey);
      }
      // Preserve an existing SWR cached listing during remote timeout/offline/transient errors
      // while surfacing a non-blocking retry banner so users never lose visibility of loaded files.
      if (isLoadedFileTreeListing(existing) && !isFsMissingErr && errCode !== "forbidden") {
        refreshErrors = { ...refreshErrors, [path]: formattedErr };
        emit();
        deps.onWarn?.(`files.list ${path || "/"} on ${reqAgent.deviceId}: ${errMsg}`);
        return;
      }
      clearRefreshError(path);
      lists = { ...lists, [path]: { error: formattedErr } };
      emit();
      deps.onWarn?.(`files.list ${path || "/"} on ${reqAgent.deviceId}: ${errMsg}`);
    }
  };

  const recoverUnloadedOpenPaths = () => {
    for (const p of open) {
      const slot = lists[p];
      if (!isLoadedFileTreeListing(slot)) {
        void load(p, { silent: slot === "loading", retryAttempt: 0 });
      }
    }
  };

  const syncTarget = (nextAgent: Agent, nextShowHidden: boolean, nextShowIgnored: boolean) => {
    const nextWsKey = makeFileTreeWorkspaceKey(nextAgent, nextShowHidden, nextShowIgnored);
    const prevAgentKey = agent.key;
    const prevWasOptimistic = wasAgentOptimistic;
    const nextIsOptimistic = isOptimistic(nextAgent.key);

    agent = nextAgent;
    showHidden = nextShowHidden;
    showIgnored = nextShowIgnored;
    wasAgentOptimistic = nextIsOptimistic;

    if (!started) {
      started = true;
      workspaceKey = nextWsKey;
      agentSwitchedAt = now();
      if (!disposed) void load("");
      return;
    }

    if (nextWsKey !== workspaceKey) {
      workspaceKey = nextWsKey;
      workspaceGen += 1;
      cancelAllRetries();
      pathReqGen.clear();
      activeReqWsGen.clear();
      agentSwitchedAt = now();
      const swrRoot = deps.swrCache
        ? deps.swrCache.get(makeFileTreeSwrKey(nextAgent, "", nextShowHidden, nextShowIgnored), now())
        : undefined;
      lists = swrRoot ? { "": swrRoot } : {};
      open = new Set([""]);
      refreshErrors = {};
      emit();
      if (!disposed) void load("", swrRoot ? { silent: true } : undefined);
      return;
    }

    const agentKeyChanged = nextAgent.key !== prevAgentKey;
    const promotedToConfirmed = prevWasOptimistic && !nextIsOptimistic;
    if (agentKeyChanged) {
      agentSwitchedAt = now();
    }

    if (!disposed && (promotedToConfirmed || (agentKeyChanged && !nextIsOptimistic))) {
      recoverUnloadedOpenPaths();
    } else if (!disposed && agentKeyChanged && nextIsOptimistic) {
      for (const p of open) {
        const slot = lists[p];
        if (slot && slot !== "loading" && "error" in slot) {
          void load(p, { silent: false, retryAttempt: 0 });
        }
      }
    }
  };

  const activate = () => {
    disposed = false;
    if (!started) return;
    // Recover EVERY open path (root "" AND any expanded subdirs) whose prior in-flight load
    // was fenced by deactivate()'s workspaceGen bump, preventing permanent "loading" deadlocks.
    for (const p of open) {
      const slot = lists[p];
      if (!isLoadedFileTreeListing(slot) && activeReqWsGen.get(p) !== workspaceGen && !retryTimers.has(p)) {
        void load(p, { silent: slot === "loading", retryAttempt: 0 });
      }
    }
  };

  const deactivate = () => {
    disposed = true;
    workspaceGen += 1;
    activeReqWsGen.clear();
    cancelAllRetries();
  };

  const toggleDir = (dirPath: string) => {
    const nextOpen = new Set(open);
    if (nextOpen.has(dirPath)) {
      nextOpen.delete(dirPath);
      open = nextOpen;
      emit();
      return;
    }
    nextOpen.add(dirPath);
    open = nextOpen;
    emit();
    const slot = lists[dirPath];
    const hasLiveInFlight = activeReqWsGen.get(dirPath) === workspaceGen;
    if (!isLoadedFileTreeListing(slot) && !hasLiveInFlight && !retryTimers.has(dirPath)) {
      void load(dirPath);
    }
  };

  const revealPath = (dirPath: string) => {
    if (disposed) return;
    const norm = normalizeRelWorkspacePath(dirPath);
    if (!norm) return;
    const segs = norm.split("/").filter(Boolean);
    if (!segs.length) return;
    const nextOpen = new Set(open);
    nextOpen.add("");
    let acc = "";
    const toLoad: string[] = [];
    for (const seg of segs) {
      acc = acc ? `${acc}/${seg}` : seg;
      nextOpen.add(acc);
      toLoad.push(acc);
    }
    open = nextOpen;
    emit();
    for (const p of toLoad) {
      void load(p, { silent: true });
    }
  };

  const pruneDeletedDir = (dirPath: string) => {
    const prefix = `${dirPath}/`;
    const nextOpen = new Set<string>();
    for (const item of open) {
      if (item !== dirPath && !item.startsWith(prefix)) nextOpen.add(item);
    }
    const nextLists: Record<string, FileTreeSlot> = {};
    const nextRefreshErrors: Record<string, string> = {};
    for (const [k, v] of Object.entries(lists)) {
      if (k !== dirPath && !k.startsWith(prefix)) nextLists[k] = v;
      else cancelRetry(k);
    }
    for (const [k, v] of Object.entries(refreshErrors)) {
      if (k !== dirPath && !k.startsWith(prefix)) nextRefreshErrors[k] = v;
    }
    if (deps.swrCache) {
      deps.swrCache.invalidateWorkspacePath(agent.deviceId, agent.cwd, dirPath, { includeDescendants: true });
      deps.swrCache.invalidateWorkspacePath(agent.deviceId, agent.cwd, parentDirOfPath(dirPath));
    }
    open = nextOpen;
    lists = nextLists;
    refreshErrors = nextRefreshErrors;
    emit();
  };

  const refreshAll = () => {
    void load("", { silent: isLoadedFileTreeListing(lists[""]) });
    for (const p of open) {
      if (p) void load(p, { silent: isLoadedFileTreeListing(lists[p]) });
    }
  };

  return {
    getState: () => ({ lists, open, refreshErrors }),
    getWorkspaceGen: () => workspaceGen,
    getPathReqGen: (path) => pathReqGen.get(path) ?? 0,
    getPendingRetryCount: () => retryTimers.size,
    activate,
    deactivate,
    syncTarget,
    load,
    toggleDir,
    revealPath,
    pruneDeletedDir,
    refreshAll,
  };
}

export interface ReconciledWorkspaceSearchOutcome {
  fileResult: WorkspaceSearchResultPayload | null;
  fileError: string | null;
  contentResult: WorkspaceSearchResultPayload | null;
  contentError: string | null;
  bothFailed: boolean;
}

/**
 * Reconciles parallel filename & content search outcomes independently so a partial failure
 * (e.g. `rg` unavailable while filename search succeeds, or vice versa) is NEVER masked as `0` hits.
 */
export function reconcileWorkspaceSearchOutcomes(
  filesSettled: PromiseSettledResult<WorkspaceSearchResultPayload>,
  contentSettled: PromiseSettledResult<WorkspaceSearchResultPayload>,
  formatErr: (err: unknown) => string = fileError,
): ReconciledWorkspaceSearchOutcome {
  const fileResult = filesSettled.status === "fulfilled" ? filesSettled.value : null;
  const fileErr = filesSettled.status === "rejected" ? formatErr(filesSettled.reason) : null;
  const contentResult = contentSettled.status === "fulfilled" ? contentSettled.value : null;
  const contentErr = contentSettled.status === "rejected" ? formatErr(contentSettled.reason) : null;
  return {
    fileResult,
    fileError: fileErr,
    contentResult,
    contentError: contentErr,
    bothFailed: !fileResult && !contentResult,
  };
}

export function FileTree({
  agent,
  onOpen,
  onOpenSplit,
  onDeleted,
}: {
  agent: Agent;
  onOpen: (path: string, name: string, absPath?: string, opts?: { line?: number; endLine?: number }) => void;
  onOpenSplit?: (
    path: string,
    name: string,
    direction: "right" | "down",
    absPath?: string,
    opts?: { line?: number; endLine?: number },
  ) => void;
  onDeleted?: (path: string, isDir: boolean) => void;
}) {
  const toast = useToast();
  const files = useClientConfig().files;
  const localHostId = useLocalHostDeviceId();
  const platform = detectPlatform();
  const revealLabel = revealInFolderLabel(platform);
  const optimisticVersion = useSyncExternalStore(
    subscribeOptimisticAgents,
    getOptimisticAgentsVersion,
    getOptimisticAgentsVersion,
  );
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const [lists, setLists] = useState<Record<string, FileTreeSlot>>({});
  const [open, setOpen] = useState<Set<string>>(() => new Set([""]));
  const [refreshErrors, setRefreshErrors] = useState<Record<string, string>>({});
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; path: string; name: string; absPath?: string; isDir: boolean } | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ path: string; name: string; isDir: boolean } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchLoading, setSearchLoading] = useState(false);
  const [fileSearchError, setFileSearchError] = useState<string | null>(null);
  const [contentSearchError, setContentSearchError] = useState<string | null>(null);
  const [fileSearchResult, setFileSearchResult] = useState<WorkspaceSearchResultPayload | null>(null);
  const [contentSearchResult, setContentSearchResult] = useState<WorkspaceSearchResultPayload | null>(null);
  const searchSeqRef = useRef(0);
  const searchDebounceTimerRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const controllerRef = useRef<FileTreeLoadController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createFileTreeLoadController(agent, files.showHidden, files.showIgnored, {
      callFilesList: (deviceId, params) =>
        fetchFileTreeListing(deviceId, agentRef.current.cwd, params, {
          isTauri,
          isMockMode: () => isMockServer(settingsStore.get().server),
          getLocalHostId: () => localHostIdStore.get() ?? ensureLocalHostDeviceId(),
          localListFiles: native.localListFiles,
          rpcListFiles: (targetDeviceId, rpcParams) =>
            withPriorityFolderRead(targetDeviceId, () => rpcCall(targetDeviceId, "files.list", rpcParams)),
          onWarn: (msg) => logger.warn("files", msg),
        }),
      isOptimistic: isOptimisticAgentKey,
      swrCache: sharedFileTreeSwrCache,
      onStateChange: (snapshot) => {
        setLists(snapshot.lists);
        setOpen(snapshot.open);
        setRefreshErrors(snapshot.refreshErrors ?? {});
      },
      onWarn: (msg) => logger.warn("files", msg),
    });
  }

  useEffect(() => {
    const ctrl = controllerRef.current!;
    ctrl.activate();
    return () => {
      ctrl.deactivate();
    };
  }, []);

  useEffect(() => {
    void optimisticVersion;
    controllerRef.current!.syncTarget(agent, files.showHidden, files.showIgnored);
  }, [agent, files.showHidden, files.showIgnored, optimisticVersion]);

  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    overlayStore.set((p) => ({ open: p.open + 1 }));
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
      overlayStore.set((p) => ({ open: Math.max(0, p.open - 1) }));
    };
  }, [ctxMenu]);

  const load = useCallback(async (path: string, opts?: FileTreeLoadOptions) => {
    await controllerRef.current!.load(path, opts);
  }, []);

  const manualRetryLoad = useCallback(async (path: string, opts?: FileTreeLoadOptions) => {
    readCoalescer.clearMethod(agentRef.current.deviceId, "files.list");
    await controllerRef.current!.load(path, opts);
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget || deleting) return;
    const target = deleteTarget;
    const curAgent = agentRef.current;
    setDeleting(true);
    try {
      await rpcCall(curAgent.deviceId, "files.delete", {
        agent: curAgent.key,
        path: target.path,
        recursive: target.isDir,
      });
      setDeleteTarget(null);
      if (target.isDir) {
        controllerRef.current!.pruneDeletedDir(target.path);
      }
      const parentDir = parentDirOfPath(target.path);
      sharedFileTreeSwrCache.invalidateWorkspacePath(curAgent.deviceId, curAgent.cwd, target.path, {
        includeDescendants: target.isDir,
      });
      sharedFileTreeSwrCache.invalidateWorkspacePath(curAgent.deviceId, curAgent.cwd, parentDir);
      if (parentDir !== "") {
        sharedFileTreeSwrCache.invalidateWorkspacePath(curAgent.deviceId, curAgent.cwd, "");
      }
      await load(parentDir, { silent: true });
      if (parentDir !== "") {
        void load("", { silent: true });
      }
      const staleWbIds = wb
        .get()
        .tabs.filter(
          (t) =>
            t.kind === "file" &&
            t.agent === curAgent.key &&
            matchesDeletedFilePath(t.path, target.path, target.isDir, curAgent.cwd),
        )
        .map((t) => t.id);
      if (staleWbIds.length > 0) closeTabs(staleWbIds);
      onDeleted?.(target.path, target.isDir);
      toast(target.isDir ? `已删除文件夹 ${target.name}` : `已删除 ${target.name}`);
    } catch (e) {
      toast(fileError(e), true);
      if ((e as RelayError)?.code === "not_found") {
        setDeleteTarget(null);
        void load(parentDirOfPath(target.path), { silent: true });
      }
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, deleting, load, onDeleted, toast]);

  const root = lists[""];
  const rootPath = root && root !== "loading" && !("error" in root) ? root.root : agent.cwd;

  const toggleRow = (e: FileEntry) => {
    if (e.private) return toast("这个文件可能含有密钥（如 .env、私钥），为了安全不能查看", true);
    if (e.kind === "link") return toast("这是指向文件夹外的链接，不会跟过去", true);
    if (e.kind === "dir") {
      controllerRef.current!.toggleDir(e.path);
    } else {
      const absPath = rootPath ? `${rootPath.replace(/[\\/]+$/, "")}/${e.path}` : undefined;
      onOpen(e.path, e.name, absPath);
    }
  };

  const render = (
    path: string,
    depth: number,
    ancestors: ReadonlySet<string> = new Set([path, normalizeRelWorkspacePath(path)]),
  ): React.ReactNode => {
    if (depth > MAX_FILE_TREE_DEPTH) {
      return <div className="tree-note" style={{ paddingLeft: 10 + depth * 14 }}>目录层级过深，已停止展开</div>;
    }
    const l = lists[path];
    if (!l || l === "loading") return <div className="tree-note" style={{ paddingLeft: 10 + depth * 14 }}>读取中…</div>;
    if ("error" in l) {
      return (
        <div
          className="tree-note err"
          role="alert"
          data-testid={path === "" ? "file-tree-error" : `file-tree-error-${path}`}
          style={{ paddingLeft: 10 + depth * 14, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
        >
          <span>{l.error}</span>
          <button
            type="button"
            className="link-btn"
            data-testid={path === "" ? "file-tree-retry-btn" : `file-tree-retry-btn-${path}`}
            onClick={() => void manualRetryLoad(path)}
          >
            重新加载
          </button>
        </div>
      );
    }
    const refreshErr = refreshErrors[path];
    return (
      <>
        {refreshErr ? (
          <div
            className="tree-note err"
            role="status"
            data-testid={path === "" ? "file-tree-stale-error" : `file-tree-stale-error-${path}`}
            style={{ paddingLeft: 10 + depth * 14, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
          >
            <span>刷新失败，已保留上次列表：{refreshErr}</span>
            <button
              type="button"
              className="link-btn"
              data-testid={path === "" ? "file-tree-retry-btn" : `file-tree-retry-btn-${path}`}
              onClick={() => void manualRetryLoad(path, { silent: true })}
            >
              重新加载
            </button>
          </div>
        ) : null}
        {l.entries.map((e: FileEntry) => {
          const isDir = e.kind === "dir";
          const expanded = open.has(e.path);
          const draggable = !e.private && e.kind !== "link";
          const absPath = rootPath ? `${rootPath.replace(/[\\/]+$/, "")}/${e.path}` : undefined;
          return (
            <div key={e.path}>
              <div
                role="button"
                tabIndex={0}
                draggable={draggable}
                className={`tree-row${e.private ? " locked" : ""}${e.ignored ? " dim" : ""}`}
                style={{ paddingLeft: 8 + depth * 14 }}
                title={e.private ? "可能含有密钥，不能查看" : e.path}
                onClick={(ev) => {
                  if (!isDir && !e.private && e.kind !== "link" && ev.altKey && onOpenSplit) {
                    ev.preventDefault();
                    onOpenSplit(e.path, e.name, ev.shiftKey ? "down" : "right", absPath);
                    return;
                  }
                  toggleRow(e);
                }}
                onContextMenu={(ev) => {
                  if (e.private || e.kind === "link") return;
                  ev.preventDefault();
                  setCtxMenu({
                    x: ev.clientX,
                    y: ev.clientY,
                    path: e.path,
                    name: e.name,
                    absPath: absPath ?? (agent.cwd ? `${agent.cwd.replace(/[\\/]+$/, "")}/${e.path}` : undefined),
                    isDir,
                  });
                }}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    toggleRow(e);
                  }
                }}
                onDragStart={(ev) => {
                  if (!draggable) return ev.preventDefault();
                  startWorkspaceDrag(ev, {
                    agentKey: agent.key,
                    hostId: agent.deviceId,
                    relPath: e.path,
                    absPath,
                    name: e.name,
                    kind: isDir ? "dir" : "file",
                  });
                }}
                onDragEnd={() => endWorkspaceDrag()}
              >
                {isDir ? expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : <span style={{ width: 13, flexShrink: 0 }} />}
                <FileTypeIcon name={e.name} isDir={isDir} expanded={expanded} isPrivate={Boolean(e.private)} size={15} />
                <span className="truncate">{e.name}</span>
                {e.gitStatus ? (
                  isDir ? (
                    <span className={`git-tree-dot st-${e.gitStatus === "?" ? "Q" : e.gitStatus}`} aria-label={`包含更改 (${e.gitStatus})`} />
                  ) : (
                    <span className={`git-tree-badge st-${e.gitStatus === "?" ? "Q" : e.gitStatus}`}>{e.gitStatus}</span>
                  )
                ) : null}
              </div>
              {isDir && expanded
                ? canDescendFileTreeDir(e.path, depth + 1, ancestors)
                  ? render(e.path, depth + 1, new Set([...ancestors, e.path, normalizeRelWorkspacePath(e.path)]))
                  : <div className="tree-note" style={{ paddingLeft: 10 + (depth + 1) * 14 }}>已跳过循环或过深目录</div>
                : null}
            </div>
          );
        })}
        {l.truncated ? <div className="tree-note" style={{ paddingLeft: 10 + depth * 14 }}>文件太多，只列出了前 {l.entries.length} 个</div> : null}
        {!l.entries.length ? <div className="tree-note" style={{ paddingLeft: 10 + depth * 14 }}>空文件夹</div> : null}
      </>
    );
  };

  const refreshAll = useCallback(() => {
    readCoalescer.clearMethod(agentRef.current.deviceId, "files.list");
    controllerRef.current!.refreshAll();
  }, []);

  const runWorkspaceSearchNow = useCallback(
    async (queryText: string, caseSensitive: boolean) => {
      if (searchDebounceTimerRef.current !== null) {
        window.clearTimeout(searchDebounceTimerRef.current);
        searchDebounceTimerRef.current = null;
      }
      const trimmed = queryText.trim();
      const seq = ++searchSeqRef.current;
      if (!trimmed) {
        setSearchLoading(false);
        setFileSearchError(null);
        setContentSearchError(null);
        setFileSearchResult(null);
        setContentSearchResult(null);
        return;
      }
      const curAgent = agentRef.current;
      const curRoot = rootPath || curAgent.cwd;
      setSearchLoading(true);
      setFileSearchError(null);
      setContentSearchError(null);

      const runSingleMode = async (mode: WorkspaceSearchMode): Promise<WorkspaceSearchResultPayload> => {
        let res: WorkspaceSearchResultPayload | null = null;
        const canUseLocalRust = Boolean(
          native.available() && curRoot && localHostId && localHostId === curAgent.deviceId,
        );
        if (canUseLocalRust && curRoot) {
          try {
            res =
              mode === "files"
                ? await native.localSearchFiles({
                    root: curRoot,
                    query: trimmed,
                    limit: FILE_TREE_SEARCH_LIMIT,
                    includeHidden: files.showHidden,
                  })
                : await native.localSearchContent({
                    root: curRoot,
                    query: trimmed,
                    limit: FILE_TREE_SEARCH_LIMIT,
                    caseSensitive,
                    includeHidden: files.showHidden,
                  });
          } catch (localErr) {
            logger.warn("files", "files.search.local.fallback", {
              mode,
              error: localErr instanceof Error ? localErr.message : String(localErr),
            });
            res = null;
          }
        }
        if (!res) {
          res = await rpcCall(curAgent.deviceId, "files.search", {
            agent: curAgent.key,
            ...(curRoot ? { cwd: curRoot } : {}),
            query: trimmed,
            mode,
            limit: FILE_TREE_SEARCH_LIMIT,
            caseSensitive,
            includeHidden: files.showHidden,
          });
        }
        return res;
      };

      try {
        const [filesSettled, contentSettled] = await Promise.allSettled([
          runSingleMode("files"),
          runSingleMode("content"),
        ]);
        if (seq !== searchSeqRef.current) return;
        const outcome = reconcileWorkspaceSearchOutcomes(filesSettled, contentSettled, fileError);
        if (outcome.fileError) {
          logger.warn("files", "files.search.failed", { mode: "files", error: outcome.fileError });
        }
        if (outcome.contentError) {
          logger.warn("files", "files.search.failed", { mode: "content", error: outcome.contentError });
        }
        setFileSearchResult(outcome.fileResult);
        setContentSearchResult(outcome.contentResult);
        setFileSearchError(outcome.fileError);
        setContentSearchError(outcome.contentError);
        setSearchLoading(false);
      } catch (err) {
        if (seq !== searchSeqRef.current) return;
        const msg = fileError(err);
        logger.warn("files", "files.search.failed", { mode: "all", error: msg });
        setFileSearchError(msg);
        setContentSearchError(msg);
        setFileSearchResult(null);
        setContentSearchResult(null);
        setSearchLoading(false);
      }
    },
    [files.showHidden, localHostId, rootPath],
  );

  useEffect(() => {
    if (searchDebounceTimerRef.current !== null) {
      window.clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      searchSeqRef.current += 1;
      setSearchLoading(false);
      setFileSearchError(null);
      setContentSearchError(null);
      setFileSearchResult(null);
      setContentSearchResult(null);
      return;
    }
    searchDebounceTimerRef.current = window.setTimeout(() => {
      searchDebounceTimerRef.current = null;
      void runWorkspaceSearchNow(trimmed, searchCaseSensitive);
    }, FILE_TREE_SEARCH_DEBOUNCE_MS);
    return () => {
      if (searchDebounceTimerRef.current !== null) {
        window.clearTimeout(searchDebounceTimerRef.current);
        searchDebounceTimerRef.current = null;
      }
    };
  }, [runWorkspaceSearchNow, searchCaseSensitive, searchQuery]);

  useEffect(() => {
    // Reset stale search results when switching to another workspace root or cwd.
    if (searchDebounceTimerRef.current !== null) {
      window.clearTimeout(searchDebounceTimerRef.current);
      searchDebounceTimerRef.current = null;
    }
    searchSeqRef.current += 1;
    setSearchQuery("");
    setFileSearchResult(null);
    setContentSearchResult(null);
    setFileSearchError(null);
    setContentSearchError(null);
    setSearchLoading(false);
  }, [agent.cwd, agent.key]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSeedSearch = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentKey?: string; query?: string; mode?: WorkspaceSearchMode }>).detail;
      if (!detail?.query) return;
      if (detail.agentKey && detail.agentKey !== agentRef.current.key) return;
      setSearchQuery(detail.query);
      requestAnimationFrame(() => searchInputRef.current?.focus());
    };
    const onRevealInTree = (ev: Event) => {
      const detail = (ev as CustomEvent<{ agentKey?: string; path?: string }>).detail;
      if (!detail?.path) return;
      if (detail.agentKey && detail.agentKey !== agentRef.current.key) return;
      setSearchQuery("");
      controllerRef.current?.revealPath(detail.path);
    };
    window.addEventListener(FILE_TREE_SEARCH_EVENT, onSeedSearch);
    window.addEventListener(FILE_TREE_REVEAL_EVENT, onRevealInTree);
    return () => {
      window.removeEventListener(FILE_TREE_SEARCH_EVENT, onSeedSearch);
      window.removeEventListener(FILE_TREE_REVEAL_EVENT, onRevealInTree);
    };
  }, []);

  const searchActive = searchQuery.trim().length > 0;

  return (
    <div className="tree">
      {root && root !== "loading" && !("error" in root) ? (
        <div className="tree-root-row">
          <div className="tree-root mono truncate" title={root.root}>{root.root}</div>
          <button
            type="button"
            className="tree-refresh-btn"
            aria-label="切换文件图标主题"
            title="切换或下载文件图标主题"
            onClick={() => openSettingsFrame("plugins", "icon-themes")}
          >
            <Palette size={12} />
          </button>
          <button type="button" className="tree-refresh-btn" aria-label="刷新文件与 Git 状态" title="刷新文件与 Git 状态" onClick={refreshAll}>
            <RotateCw size={12} />
          </button>
        </div>
      ) : null}
      <div
        data-testid="file-tree-search-bar"
        style={{
          padding: "6px 8px 7px",
          borderBottom: "1px solid var(--divider)",
          display: "flex",
          alignItems: "center",
          gap: 5,
          background: "var(--surface)",
        }}
      >
        <div style={{ position: "relative", display: "flex", alignItems: "center", minWidth: 0, flex: 1 }}>
          <Search
            size={12}
            aria-hidden="true"
            style={{ position: "absolute", left: 8, color: "var(--faint)", pointerEvents: "none" }}
          />
          <input
            ref={searchInputRef}
            type="text"
            className="pk-input"
            value={searchQuery}
            onChange={(ev) => setSearchQuery(ev.target.value)}
            onKeyDown={(ev) => {
              if (ev.key === "Escape" && searchQuery) {
                ev.preventDefault();
                setSearchQuery("");
              } else if (ev.key === "Enter" && searchQuery.trim()) {
                ev.preventDefault();
                void runWorkspaceSearchNow(searchQuery, searchCaseSensitive);
              }
            }}
            placeholder="搜索文件名或内容…"
            aria-label="同时搜文件名与搜文件内容"
            title="一次输入同时搜文件名与搜文件内容"
            data-testid="file-tree-search-input"
            style={{
              height: 28,
              fontSize: 12,
              paddingLeft: 26,
              paddingRight: searchQuery ? 24 : 8,
              width: "100%",
              appearance: "none",
            }}
          />
          {searchQuery ? (
            <button
              type="button"
              aria-label="清空搜索"
              title="清空搜索"
              onClick={() => setSearchQuery("")}
              style={{
                position: "absolute",
                right: 4,
                border: "none",
                background: "transparent",
                color: "var(--muted)",
                cursor: "pointer",
                padding: 3,
                display: "inline-flex",
                alignItems: "center",
              }}
            >
              <X size={12} />
            </button>
          ) : null}
        </div>
        <button
          type="button"
          aria-label="区分大小写"
          aria-pressed={searchCaseSensitive}
          title="区分大小写（作用于文件内容检索）"
          onClick={() => setSearchCaseSensitive((v) => !v)}
          className="tree-refresh-btn mono"
          style={{
            padding: "0 5px",
            minWidth: 26,
            height: 28,
            fontSize: 10.5,
            fontWeight: 700,
            borderRadius: 6,
            flexShrink: 0,
            border: `1px solid ${searchCaseSensitive ? "var(--primary)" : "var(--divider)"}`,
            background: searchCaseSensitive ? "var(--accent-soft)" : "transparent",
            color: searchCaseSensitive ? "var(--accent-text)" : "var(--muted)",
          }}
        >
          Aa
        </button>
      </div>
      {searchActive ? (
        <div data-testid="file-tree-search-results" style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
          {searchLoading ? (
            <div className="tree-note" style={{ paddingLeft: 10 }}>正在全搜文件名与内容…</div>
          ) : !fileSearchResult && !contentSearchResult && (fileSearchError || contentSearchError) ? (
            <div className="tree-note err" style={{ paddingLeft: 10 }}>
              <span>{fileSearchError || contentSearchError}</span>
              <button
                type="button"
                className="link-btn"
                onClick={() => void runWorkspaceSearchNow(searchQuery, searchCaseSensitive)}
              >
                重试
              </button>
            </div>
          ) : fileSearchResult || contentSearchResult ? (
            <>
              {(() => {
                const fileHits = fileSearchResult?.fileHits ?? [];
                const contentHits = contentSearchResult?.contentHits ?? [];
                const totalTookMs = Math.max(fileSearchResult?.tookMs ?? 0, contentSearchResult?.tookMs ?? 0);
                const engineLabel = fileSearchResult?.engine || contentSearchResult?.engine || "search";
                if (!fileHits.length && !contentHits.length && !fileSearchError && !contentSearchError) {
                  return (
                    <div className="tree-note" style={{ paddingLeft: 10 }}>
                      没有匹配的文件名或内容（{engineLabel} · {totalTookMs}ms）
                    </div>
                  );
                }
                return (
                  <>
                    <div
                      className="tree-note mono"
                      style={{ padding: "4px 10px", display: "flex", justifyContent: "space-between", fontSize: 10.5 }}
                    >
                      <span>
                        文件 {fileSearchError ? "失败" : `${fileHits.length}${fileSearchResult?.truncated ? "+" : ""}`} · 内容 {contentSearchError ? "失败" : `${contentHits.length}${contentSearchResult?.truncated ? "+" : ""}`}
                      </span>
                      <span>{engineLabel} · {totalTookMs}ms</span>
                    </div>
                    {fileSearchError ? (
                      <div className="tree-note err" style={{ paddingLeft: 10 }} data-testid="file-search-partial-error">
                        <span>文件名搜索失败：{fileSearchError}</span>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => void runWorkspaceSearchNow(searchQuery, searchCaseSensitive)}
                        >
                          重试
                        </button>
                      </div>
                    ) : null}
                    {fileHits.length > 0 ? (
                      <>
                        <div
                          className="tree-note"
                          style={{
                            padding: "3px 10px 2px",
                            fontSize: 10.5,
                            fontWeight: 600,
                            color: "var(--muted)",
                            borderTop: "1px solid color-mix(in srgb, var(--divider) 65%, transparent)",
                          }}
                        >
                          文件名命中（{fileHits.length}{fileSearchResult?.truncated ? "+" : ""}）
                        </div>
                        {fileHits.map((hit) => {
                          const parentDir = parentDirOfPath(hit.relPath);
                          return (
                            <div
                              key={hit.relPath}
                              role="button"
                              tabIndex={0}
                              className="tree-row"
                              title={hit.relPath}
                              style={{ paddingLeft: 10, paddingRight: 8, gap: 6, minWidth: 0 }}
                              onClick={(ev) => {
                                if (ev.altKey && onOpenSplit) {
                                  ev.preventDefault();
                                  onOpenSplit(hit.relPath, hit.name, ev.shiftKey ? "down" : "right", hit.absPath);
                                  return;
                                }
                                onOpen(hit.relPath, hit.name, hit.absPath);
                              }}
                              onKeyDown={(ev) => {
                                if (ev.key === "Enter" || ev.key === " ") {
                                  ev.preventDefault();
                                  onOpen(hit.relPath, hit.name, hit.absPath);
                                }
                              }}
                            >
                              <FileTypeIcon name={hit.name} isDir={false} size={14} />
                              <div style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
                                  <span className="truncate" style={{ fontWeight: hit.exact ? 600 : 500 }}>{hit.name}</span>
                                  {hit.exact ? (
                                    <span
                                      style={{
                                        fontSize: 9.5,
                                        padding: "0 4px",
                                        borderRadius: 4,
                                        background: "var(--accent-soft)",
                                        color: "var(--accent-text)",
                                        flexShrink: 0,
                                      }}
                                    >
                                      精确
                                    </span>
                                  ) : null}
                                </div>
                                {parentDir ? (
                                  <span className="mono truncate" style={{ fontSize: 10.5, color: "var(--faint)" }}>
                                    {parentDir}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          );
                        })}
                      </>
                    ) : null}
                    {contentSearchError ? (
                      <div className="tree-note err" style={{ paddingLeft: 10 }} data-testid="content-search-partial-error">
                        <span>内容搜索失败：{contentSearchError}</span>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => void runWorkspaceSearchNow(searchQuery, searchCaseSensitive)}
                        >
                          重试
                        </button>
                      </div>
                    ) : null}
                    {contentHits.length > 0 ? (
                      <>
                        <div
                          className="tree-note"
                          style={{
                            padding: "5px 10px 2px",
                            fontSize: 10.5,
                            fontWeight: 600,
                            color: "var(--muted)",
                            borderTop: "1px solid color-mix(in srgb, var(--divider) 65%, transparent)",
                          }}
                        >
                          文件内容命中（{contentHits.length}{contentSearchResult?.truncated ? "+" : ""}）
                        </div>
                        {contentHits.map((hit, idx) => {
                          const parts = splitHighlightedSnippet(hit.text, hit.matchStart, hit.matchEnd);
                          return (
                            <div
                              key={`${hit.relPath}:${hit.line}:${hit.column}:${idx}`}
                              role="button"
                              tabIndex={0}
                              className="tree-row"
                              title={`${hit.relPath}:${hit.line}`}
                              style={{
                                padding: "5px 8px 5px 10px",
                                height: "auto",
                                alignItems: "flex-start",
                                flexDirection: "column",
                                gap: 2,
                                minWidth: 0,
                                borderBottom: "1px solid color-mix(in srgb, var(--divider) 55%, transparent)",
                              }}
                              onClick={(ev) => {
                                if (ev.altKey && onOpenSplit) {
                                  ev.preventDefault();
                                  onOpenSplit(hit.relPath, hit.name, ev.shiftKey ? "down" : "right", hit.absPath, {
                                    line: hit.line,
                                  });
                                  return;
                                }
                                onOpen(hit.relPath, hit.name, hit.absPath, { line: hit.line });
                              }}
                              onKeyDown={(ev) => {
                                if (ev.key === "Enter" || ev.key === " ") {
                                  ev.preventDefault();
                                  onOpen(hit.relPath, hit.name, hit.absPath, { line: hit.line });
                                }
                              }}
                            >
                              <div style={{ display: "flex", alignItems: "center", gap: 5, width: "100%", minWidth: 0 }}>
                                <FileTypeIcon name={hit.name} isDir={false} size={13} />
                                <span className="truncate" style={{ fontSize: 11.5, fontWeight: 600 }}>{hit.name}</span>
                                <span
                                  className="mono"
                                  style={{
                                    fontSize: 10,
                                    color: "var(--accent-text)",
                                    background: "var(--accent-soft)",
                                    padding: "0 4px",
                                    borderRadius: 4,
                                    flexShrink: 0,
                                  }}
                                >
                                  :{hit.line}
                                </span>
                              </div>
                              <div
                                className="mono truncate"
                                style={{ width: "100%", fontSize: 11, color: "var(--muted)", lineHeight: 1.4 }}
                              >
                                <span>{parts.before}</span>
                                {parts.match ? (
                                  <mark
                                    style={{
                                      background: "var(--accent-soft)",
                                      color: "var(--ink)",
                                      borderRadius: 2,
                                      padding: "0 1px",
                                    }}
                                  >
                                    {parts.match}
                                  </mark>
                                ) : null}
                                <span>{parts.after}</span>
                              </div>
                            </div>
                          );
                        })}
                      </>
                    ) : null}
                  </>
                );
              })()}
            </>
          ) : null}
        </div>
      ) : (
        render("", 0)
      )}
      {ctxMenu && typeof document !== "undefined"
        ? (() => {
            const canLocalItem = canActOnLocalFile({
              nativeAvailable: native.available(),
              agentDeviceId: agent.deviceId,
              agentCwd: agent.cwd,
              localHostId,
              path: ctxMenu.path,
              absPath: ctxMenu.absPath,
            });
            return createPortal(
              <div
                className="ctx-menu v3-popup"
                role="menu"
                style={{
                  position: "fixed",
                  left: Math.max(8, Math.min(ctxMenu.x, window.innerWidth - 220 - 8)),
                  top: Math.max(8, Math.min(ctxMenu.y, window.innerHeight - 310)),
                  width: 220,
                }}
                onPointerDown={(ev) => ev.stopPropagation()}
              >
                {!ctxMenu.isDir ? (
                  <>
                    <button
                      type="button"
                      className="menu-item v3-menu-item"
                      role="menuitem"
                      onClick={() => {
                        const t = ctxMenu;
                        setCtxMenu(null);
                        onOpen(t.path, t.name, t.absPath);
                      }}
                    >
                      <FileText size={14} />
                      <span className="grow">在标签页中打开</span>
                    </button>
                    {onOpenSplit ? (
                      <>
                        <button
                          type="button"
                          className="menu-item v3-menu-item"
                          role="menuitem"
                          onClick={() => {
                            const t = ctxMenu;
                            setCtxMenu(null);
                            onOpenSplit(t.path, t.name, "right", t.absPath);
                          }}
                        >
                          <Columns2 size={14} />
                          <span className="grow">向右分屏打开</span>
                        </button>
                        <button
                          type="button"
                          className="menu-item v3-menu-item"
                          role="menuitem"
                          onClick={() => {
                            const t = ctxMenu;
                            setCtxMenu(null);
                            onOpenSplit(t.path, t.name, "down", t.absPath);
                          }}
                        >
                          <Rows2 size={14} />
                          <span className="grow">向下分屏打开</span>
                        </button>
                      </>
                    ) : null}
                    {canLocalItem ? (
                      <>
                        <div className="menu-sep" />
                        <button
                          type="button"
                          className="menu-item v3-menu-item"
                          role="menuitem"
                          onClick={() => {
                            const t = ctxMenu;
                            setCtxMenu(null);
                            void openLocalFileInBuiltinBrowser({
                              path: t.path,
                              absPath: t.absPath,
                              agentCwd: agent.cwd,
                              title: t.name,
                              spaceKey: shellStore.get().selectedSpace,
                            }).catch((err: Error) => toast(err.message || "无法用内置浏览器打开", true));
                          }}
                        >
                          <Globe size={14} />
                          <span className="grow">用内置浏览器打开</span>
                        </button>
                        <button
                          type="button"
                          className="menu-item v3-menu-item"
                          role="menuitem"
                          onClick={() => {
                            const t = ctxMenu;
                            setCtxMenu(null);
                            void openLocalFileDefault({
                              path: t.path,
                              absPath: t.absPath,
                              agentCwd: agent.cwd,
                            }).catch((err: Error) => toast(err.message || "无法用系统默认应用打开", true));
                          }}
                        >
                          <ExternalLink size={14} />
                          <span className="grow">用系统默认应用打开</span>
                        </button>
                      </>
                    ) : null}
                  </>
                ) : null}
                {canLocalItem ? (
                  <>
                    {ctxMenu.isDir ? (
                      <button
                        type="button"
                        className="menu-item v3-menu-item"
                        role="menuitem"
                        onClick={() => {
                          const t = ctxMenu;
                          setCtxMenu(null);
                          void openLocalFileDefault({
                            path: t.path,
                            absPath: t.absPath,
                            agentCwd: agent.cwd,
                          }).catch((err: Error) => toast(err.message || "无法打开文件夹", true));
                        }}
                      >
                        <ExternalLink size={14} />
                        <span className="grow">在系统默认应用中打开</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="menu-item v3-menu-item"
                      role="menuitem"
                      onClick={() => {
                        const t = ctxMenu;
                        setCtxMenu(null);
                        void revealLocalFile({
                          path: t.path,
                          absPath: t.absPath,
                          agentCwd: agent.cwd,
                        }).catch((err: Error) => toast(err.message || "打开所在目录失败", true));
                      }}
                    >
                      <FolderOpen size={14} />
                      <span className="grow">{revealLabel}</span>
                    </button>
                  </>
                ) : null}
                {(!ctxMenu.isDir || canLocalItem) ? <div className="menu-sep" /> : null}
                <button
                  type="button"
                  className="menu-item v3-menu-item"
                  role="menuitem"
                  onClick={() => {
                    const t = ctxMenu;
                    setCtxMenu(null);
                    void copyToClipboard(t.absPath || t.path).then((ok) => toast(ok ? "路径已复制" : "复制失败", !ok));
                  }}
                >
                  <Copy size={14} />
                  <span className="grow">复制路径</span>
                </button>
                <div className="menu-sep" />
                <button
                  type="button"
                  className="menu-item v3-menu-item danger"
                  role="menuitem"
                  disabled={normalizeRelWorkspacePath(ctxMenu.path).split("/").some((seg) => seg.toLowerCase() === ".git")}
                  title={normalizeRelWorkspacePath(ctxMenu.path).split("/").some((seg) => seg.toLowerCase() === ".git") ? "为防止仓库损坏，不能直接删除 .git 目录及其内容" : undefined}
                  onClick={() => {
                    const t = ctxMenu;
                    setCtxMenu(null);
                    setDeleteTarget({ path: t.path, name: t.name, isDir: t.isDir });
                  }}
                >
                  <Trash2 size={14} />
                  <span className="grow">{ctxMenu.isDir ? "删除文件夹" : "删除文件"}</span>
                </button>
              </div>,
              document.body,
            );
          })()
        : null}
      <PocketModal
        open={deleteTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !deleting) setDeleteTarget(null);
        }}
        title={deleteTarget?.isDir ? "删除文件夹" : "删除文件"}
        subtitle={
          deleteTarget?.isDir
            ? "确认后将永久移除该文件夹及其中所有文件与子目录。"
            : "确认后将永久删除该文件，操作无法撤销。"
        }
        width={440}
      >
        {deleteTarget ? (
          <>
            <div className="file-delete-target">
              <span className="file-delete-target-icon">
                <FileTypeIcon name={deleteTarget.name} isDir={deleteTarget.isDir} size={18} />
              </span>
              <div className="file-delete-target-meta">
                <div className="file-delete-target-name truncate">{deleteTarget.name}</div>
                <div className="file-delete-target-path mono">{deleteTarget.path}</div>
              </div>
            </div>
            {deleteTarget.isDir ? (
              <div className="file-delete-warn" role="alert">
                <AlertTriangle size={15} />
                <span>将递归删除该文件夹及其内全部内容，此操作不可撤销。</span>
              </div>
            ) : null}
            <div className="file-modal-actions">
              <PocketButton variant="ghost" disabled={deleting} onClick={() => setDeleteTarget(null)}>
                取消
              </PocketButton>
              <PocketButton variant="danger" disabled={deleting} onClick={() => void confirmDelete()}>
                <Trash2 size={14} />
                <span>{deleting ? "正在删除…" : deleteTarget.isDir ? "确认删除文件夹" : "确认删除"}</span>
              </PocketButton>
            </div>
          </>
        ) : null}
      </PocketModal>
    </div>
  );
}

// File viewer -------------------------------------------------------------------

/** Max character length (2 MiB) for synchronous JSON pretty-formatting in FileViewer. */
const JSON_PRETTY_MAX_CHARS = 2 * 1024 * 1024;
/** Max character length (4 MiB) for automatic synchronous CSV/JSON/JSONL table parsing in FileViewer. */
const TEXT_TABLE_AUTO_PARSE_MAX_CHARS = 4 * 1024 * 1024;
/** Max longest-edge pixel budget for Markdown embedded image assets & progressive remote previews. */
const MARKDOWN_AND_PROGRESSIVE_THUMB_MAX_PX = 1024;

function fetchCachedMarkdownAsset(
  deviceId: string,
  agentKey: string,
  relPath: string,
  cwd?: string,
): Promise<string | null> {
  // Route through the concurrency-capped, single-flight bounded LRU blob-URL thumbnail queue so
  // Markdown docs with many remote images never flood Relay or permanently cache transient misses.
  // Scope relative paths by workspace `cwd` so identical relative assets in different repos never collide.
  const scopedPath = buildScopedThumbnailCachePath(relPath, cwd);
  const req = loadCachedChatThumbnail({
    deviceId,
    path: scopedPath,
    maxPx: MARKDOWN_AND_PROGRESSIVE_THUMB_MAX_PX,
    fetcher: () =>
      rpcCall(
        deviceId,
        "files.read",
        {
          agent: agentKey,
          path: relPath,
          thumbnail: true,
          thumbMaxPx: MARKDOWN_AND_PROGRESSIVE_THUMB_MAX_PX,
          ...(cwd ? { cwd } : {}),
        },
        DESKTOP_THUMB_RPC_TIMEOUT_MS,
      ),
  });
  return req.promise.catch(() => null);
}

function parseJsonPreviewSafely(text: string): { pretty: string | null; parsed: unknown; ok: boolean } {
  if (!text || text.length > JSON_PRETTY_MAX_CHARS) {
    return { pretty: null, parsed: undefined, ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const formatted = JSON.stringify(parsed, null, 2);
    return { pretty: formatted !== text ? formatted : null, parsed, ok: true };
  } catch {
    return { pretty: null, parsed: undefined, ok: false };
  }
}

type ReadResult = RpcResult<"files.read">;

export interface FileViewerHeadState {
  size: number | null;
  binary: boolean;
  isMd: boolean;
  isDir?: boolean;
  isLoaded?: boolean;
  canPreview: boolean;
  previewLabel?: string;
  preview: boolean;
  setPreview: (v: boolean) => void;
  openInBrowserUrl?: string | null;
  canEdit?: boolean;
  editDisabledReason?: string;
  readOnlyReason?: string | null;
  editing?: boolean;
  dirty?: boolean;
  saving?: boolean;
  startEdit?: () => void;
  saveEdit?: () => Promise<boolean> | void;
  cancelEdit?: () => void;
}

const MAX_VIEWER_FIND_MATCHES = 2_000;
const MAX_MD_HIGHLIGHT_RECTS = 400;
const DEFAULT_EDITOR_LINE_HEIGHT_PX = 20;

interface ViewerMdHighlightRect {
  left: number;
  top: number;
  width: number;
  height: number;
  active: boolean;
}

export function FileViewer({ tab, agent, embedded = false, active = true, onHeadState, onRebindAgent }: {
  tab: { path: string; title: string; absPath?: string; line?: number; endLine?: number; agentKey?: string; agent?: string; deviceId?: string };
  agent: Agent | undefined; embedded?: boolean; active?: boolean;
  onHeadState?: (s: FileViewerHeadState) => void;
  onRebindAgent?: (nextAgent: Agent) => void;
}) {
  const toast = useToast();
  const windowHidden = useWindowHidden();
  const [data, setData] = useState<ReadResult | null>(null);
  const [text, setText] = useState("");
  const [textComplete, setTextComplete] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [fileEncoding, setFileEncoding] = useState<FileEncoding>("utf-8");
  const [detectedEncoding, setDetectedEncoding] = useState<FileEncoding>("utf-8");
  const [fileBom, setFileBom] = useState<boolean>(false);
  const [pendingReopenEncoding, setPendingReopenEncoding] = useState<FileEncoding | null>(null);
  const [reopeningEncoding, setReopeningEncoding] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveRev, setSaveRev] = useState(0);
  const [conflictOpen, setConflictOpen] = useState(false);
  const pendingConflictEncodingRef = useRef<FileEncoding | null>(null);
  const pendingConflictRebindAgentRef = useRef<Agent | null>(null);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [reloadingConflict, setReloadingConflict] = useState(false);
  const [mdSplitPreview, setMdSplitPreview] = useState(false);
  const mtimeSourceRef = useRef<"rpc" | "local">("rpc");
  const lastFullTextRef = useRef("");
  const savingRef = useRef(false);
  const editorRef = useRef<PocketMonacoEditorHandle | null>(null);
  const [initialEditCursor, setInitialEditCursor] = useState<MonacoInitialCursor | null>(null);
  const pendingInitialCursorRef = useRef<MonacoInitialCursor | null>(null);
  const autoEditAppliedKeyRef = useRef<string | null>(null);
  const userExitedEditKeyRef = useRef<string | null>(null);
  const editAutoFocusRef = useRef<boolean | "gentle">("gentle");
  const editingStateRef = useRef(false);
  editingStateRef.current = editing;
  const dirtyStateRef = useRef(false);
  dirtyStateRef.current = editing && draft !== text;
  const [editorAllSelected, setEditorAllSelected] = useState(false);
  useEffect(() => {
    setEditorAllSelected(false);
    setInitialEditCursor(null);
    setMdSplitPreview(false);
    autoEditAppliedKeyRef.current = null;
    userExitedEditKeyRef.current = null;
    pendingConflictEncodingRef.current = null;
  }, [tab.absPath, tab.path]);
  useEffect(() => {
    if (!editing) {
      setEditorAllSelected(false);
      setInitialEditCursor(null);
      setMdSplitPreview(false);
    }
  }, [editing]);
  const viewerRootRef = useRef<HTMLDivElement | null>(null);
  const mdContainerRef = useRef<HTMLDivElement | null>(null);
  const pendingExitPreviewRef = useRef<boolean | null>(null);
  const [viewerFindOpen, setViewerFindOpen] = useState(false);
  const [viewerFindQuery, setViewerFindQuery] = useState("");
  const [viewerFindOptions, setViewerFindOptions] = useState<PaneFindOptions>(DEFAULT_PANE_FIND_OPTIONS);
  const [viewerFindIdx, setViewerFindIdx] = useState(0);
  const [viewerFindFocusSeq, setViewerFindFocusSeq] = useState(0);
  const [mdFindState, setMdFindState] = useState<{ count: number; error?: string }>({ count: 0 });
  const [mdHighlightRects, setMdHighlightRects] = useState<ViewerMdHighlightRect[]>([]);
  const mdRangesRef = useRef<Array<{ node: Text; start: number; end: number }>>([]);
  const viewerFindOpenRef = useRef(viewerFindOpen);
  viewerFindOpenRef.current = viewerFindOpen;
  const [loadWarning, setLoadWarning] = useState<{
    cappedBySafetyCeiling: boolean;
    stalled: boolean;
    partialErrorMessage: string | null;
  } | null>(null);
  const [loadProgress, setLoadProgress] = useState<{
    loadedBytes: number;
    totalBytes: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retryRev, setRetryRev] = useState(0);
  const retryRevRef = useRef(0); retryRevRef.current = retryRev;
  const [streamError, setStreamError] = useState(false);
  const [fetchedBytes, setFetchedBytes] = useState<Uint8Array | null>(null);
  const fetchedBytesRef = useRef<Uint8Array | null>(null);
  fetchedBytesRef.current = fetchedBytes;
  const [fetchedSize, setFetchedSize] = useState<number | null>(null);
  const [progressiveImageSrc, setProgressiveImageSrc] = useState<string | null>(null);
  const [htmlResult, setHtmlResult] = useState<
    (HtmlPreview & {
      capHtmlResolvedFor: string;
      scopeKey?: string | null;
      complexity?: HtmlPreviewComplexityAnalysis;
      hasStreamedRelativeAssets?: boolean;
    }) | null
  >(null);
  const [forceInlineHtmlKey, setForceInlineHtmlKey] = useState<string | null>(null);
  const [editRequestedFor, setEditRequestedFor] = useState<string | null>(null);
  const [p2pStreamUrl, setP2pStreamUrl] = useState<string | null>(null);
  const [p2pResolvedFor, setP2pResolvedFor] = useState<string | null>(null);
  const p2pBlobSourceRef = useRef<{ scopeKey: string; blob: Blob } | null>(null);
  const [previewRoute, setPreviewRoute] = useState<FileTransferRoute | null>(null);
  const previewRouteRef = useRef<FileTransferRoute | null>(previewRoute);
  previewRouteRef.current = previewRoute;
  const previewTraceRef = useRef<FilePreviewTraceHandle | null>(null);
  const downloadBlobPoolRef = useRef(createBlobUrlPool());
  const downloadBlobTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => () => {
    for (const tid of downloadBlobTimersRef.current) clearTimeout(tid);
    downloadBlobTimersRef.current.clear();
    downloadBlobPoolRef.current.revokeAll();
  }, []);
  const localId = useLocalHostDeviceId();
  const agentRef = useRef(agent);
  agentRef.current = agent;
  const agentKey = agent?.key;
  const agentDeviceId = agent?.deviceId;
  const agentCwd = agent?.cwd;
  const dataRef = useRef(data);
  dataRef.current = data;
  const loadedInfoRef = useRef<LoadedFileInfo | null>(null);
  const isMd = /\.(md|markdown|mdx)$/i.test(tab.path);
  const isSvg = /\.svg$/i.test(tab.path);
  const isHtml = /\.html?$/i.test(tab.path);
  const isCsv = /\.(csv|tsv|psv)$/i.test(tab.path);
  const isTsv = /\.tsv$/i.test(tab.path);
  const isPsv = /\.psv$/i.test(tab.path);
  const isJsonLines = /\.(jsonl|ndjson)$/i.test(tab.path);
  const isJson = /\.json$/i.test(tab.path);
  const isImageExt = /\.(png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(tab.path);
  const isPdfExt = /\.pdf$/i.test(tab.path);
  const isAudioExt = /\.(mp3|wav|ogg|flac|m4a|aac|opus|weba|aiff|aif|caf)$/i.test(tab.path);
  const isVideoExt = /\.(mp4|webm|mov|m4v|mkv|avi|ogv|mpe?g)$/i.test(tab.path);
  const isDocxExt = /\.docx$/i.test(tab.path);
  const isDocExt = /\.doc$/i.test(tab.path);
  const isRtfExt = /\.rtf$/i.test(tab.path);
  const isOdtExt = /\.odt$/i.test(tab.path);
  const isXlsxExt = /\.xlsx$/i.test(tab.path);
  const isXlsExt = /\.xls$/i.test(tab.path);
  const isOdsExt = /\.ods$/i.test(tab.path);
  const isPptxExt = /\.pptx$/i.test(tab.path);
  const isDirectStreamMedia = isImageExt || isAudioExt || isVideoExt;
  const isDirectFetchBinary =
    isPdfExt || isDocxExt || isOdtExt || isXlsxExt || isXlsExt || isOdsExt || isPptxExt;
  const platform = detectPlatform();
  const revealLabel = revealInFolderLabel(platform);
  const revealShort = revealInFolderShortLabel(platform);
  const ownerKey = tab.agentKey ?? tab.agent;
  const inferredAgentDeviceId =
    agent?.deviceId ??
    tab.deviceId ??
    (ownerKey && ownerKey.includes("/") ? ownerKey.slice(0, ownerKey.indexOf("/")) : undefined);
  const canRevealLocal = canActOnLocalFile({
    nativeAvailable: native.available(),
    agentDeviceId: inferredAgentDeviceId,
    agentCwd: agent?.cwd,
    localHostId: localId,
    path: tab.path,
    absPath: tab.absPath,
  });
  const isLocalOwner = canRevealLocal;
  const effectiveRemoteDeviceId = agentDeviceId ?? (!isLocalOwner ? inferredAgentDeviceId : undefined);
  const directAddrForHost = liveStore.use((s) =>
    effectiveRemoteDeviceId ? s.direct[effectiveRemoteDeviceId] : undefined,
  );
  const hostOffline = liveStore.use((s) =>
    effectiveRemoteDeviceId ? s.devices[effectiveRemoteDeviceId]?.online === false : false,
  );
  const localTarget = resolveLocalActionTarget({
    path: tab.path,
    absPath: tab.absPath,
    agentCwd: agent?.cwd,
  });
  const handleRevealLocal = () => { void revealLocalFile({ path: tab.path, absPath: tab.absPath, agentCwd: agent?.cwd }).catch((e: Error) => toast(e.message || "打开所在目录失败", true)); };
  const handleOpenDefaultLocal = () => { void openLocalFileDefault({ path: tab.path, absPath: tab.absPath, agentCwd: agent?.cwd }).catch((e: Error) => toast(e.message || "无法用系统默认应用打开", true)); };
  const handleOpenBuiltinBrowserLocal = () => { void openLocalFileInBuiltinBrowser({ path: tab.path, absPath: tab.absPath, agentCwd: agent?.cwd, title: tab.title, spaceKey: shellStore.get().selectedSpace }).catch((e: Error) => toast(e.message || "无法用内置浏览器打开", true)); };
  const isRelWorkspaceTarget = !/^(?:\/|~\/|~|[A-Za-z]:[\\/]|file:\/\/)/i.test(tab.path);
  const localTargetPath = agentCwd && isRelWorkspaceTarget ? tab.path : tab.absPath || tab.path;
  const resolveMarkdownAssetUrl = useCallback(
    (relPath: string): string | null => {
      if (!isLocalOwner || !native.available()) return null;
      return native.localFileStreamUrl(relPath, agentCwd);
    },
    [agentCwd, isLocalOwner],
  );
  const loadMarkdownRelativeAsset = useCallback(
    (relPath: string): Promise<string | null> => {
      if (!agentDeviceId || !agentKey) return Promise.resolve(null);
      return fetchCachedMarkdownAsset(agentDeviceId, agentKey, relPath, agentCwd);
    },
    [agentCwd, agentDeviceId, agentKey],
  );
  const localStreamUrl = useMemo(() => {
    if (!isLocalOwner || !(isDirectStreamMedia || isDirectFetchBinary) || streamError) return null;
    return native.localFileStreamUrl(localTargetPath, agentCwd);
  }, [agentCwd, isDirectFetchBinary, isDirectStreamMedia, isLocalOwner, localTargetPath, streamError]);
  const [localHttpMediaUrl, setLocalHttpMediaUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!isLocalOwner || !(isVideoExt || isAudioExt) || streamError || !native.available()) {
      setLocalHttpMediaUrl(null);
      return;
    }
    let alive = true;
    void native.registerLocalMediaUrl(localTargetPath, agentCwd).then((u) => {
      if (alive) setLocalHttpMediaUrl(u);
    });
    return () => {
      alive = false;
    };
  }, [agentCwd, isAudioExt, isLocalOwner, isVideoExt, localTargetPath, streamError]);

  const [localChecked, setLocalChecked] = useState(false);
  const checkingOwner = isHtml && native.available() && !localId && !isLocalOwner && !localChecked;
  useEffect(() => {
    if (!checkingOwner) return;
    let alive = true;
    void ensureLocalHostDeviceId().then(() => { if (alive) setLocalChecked(true); });
    return () => { alive = false; };
  }, [checkingOwner]);

  useEffect(() => {
    if (
      isLocalOwner ||
      checkingOwner ||
      !effectiveRemoteDeviceId ||
      directAddrForHost ||
      !(isDirectStreamMedia || isDirectFetchBinary || isHtml)
    ) {
      return;
    }
    nudgeDirectForPortal(effectiveRemoteDeviceId);
  }, [checkingOwner, directAddrForHost, effectiveRemoteDeviceId, isDirectFetchBinary, isDirectStreamMedia, isHtml, isLocalOwner]);

  const relayServerUrl = settingsStore.use((s) => s.server);
  const hasDirectRoute = Boolean(
    effectiveRemoteDeviceId &&
      (Boolean(directAddrForHost) || Boolean(getDirectEndpoint(effectiveRemoteDeviceId))),
  );
  const hasDirectRouteRef = useRef(hasDirectRoute);
  hasDirectRouteRef.current = hasDirectRoute;
  const hasRelayStreamAuth = Boolean(relayServerUrl && getActiveToken(relayServerUrl));
  // File identity scope strictly excludes dynamic transport state (`hasDirectRoute` / `directAddrForHost`)
  // so background P2P connect/disconnect never tears down or re-downloads an in-flight or rendered preview.
  const fileIdentityScopeKey = effectiveRemoteDeviceId
    ? `${effectiveRemoteDeviceId}\u0000${agentKey ?? ""}\u0000${tab.absPath || tab.path}\u0000${retryRev}\u0000${saveRev}`
    : null;
  const htmlAttemptScopeKey = fileIdentityScopeKey;
  const p2pHtmlAttemptRef = useRef<{
    scopeKey: string;
    ticket: PortalFileTicket | null;
    hpGetFailed: boolean;
    streamedRelativeAssets?: boolean;
  } | null>(null);
  const loadedHtmlScopeRef = useRef<string | null>(null);
  const p2pLockedScopeRef = useRef<LockedRemotePreviewState | null>(null);

  if (streamError || !fileIdentityScopeKey) {
    if (streamError || loadedHtmlScopeRef.current !== fileIdentityScopeKey) {
      loadedHtmlScopeRef.current = null;
    }
  } else if (loadedHtmlScopeRef.current && loadedHtmlScopeRef.current !== fileIdentityScopeKey) {
    loadedHtmlScopeRef.current = null;
  }

  const wantsRemotePreviewResolverNow = shouldRunRemotePreviewResolver({
    checkingOwner,
    isLocalOwner,
    streamError,
    effectiveRemoteDeviceId,
    hasDirectRoute,
    hasRelayStreamAuth,
    isDirectStreamMedia,
    isDirectFetchBinary,
    isHtml,
  });

  const lockedPreviewResolution = resolveLockedRemotePreviewState({
    prev: p2pLockedScopeRef.current,
    scopeKey: fileIdentityScopeKey,
    checkingOwner,
    isLocalOwner,
    streamError,
    hasDirectRoute,
    hasRelayStreamAuth,
    isDirectStreamMedia,
    wantsResolverNow: wantsRemotePreviewResolverNow,
  });
  p2pLockedScopeRef.current = lockedPreviewResolution.next;

  const remotePreviewResolverActive = lockedPreviewResolution.active;

  const remoteP2pKey = remotePreviewResolverActive && fileIdentityScopeKey ? fileIdentityScopeKey : null;

  useEffect(() => {
    const initialRoute: FileTransferRoute = isLocalOwner ? "local-http" : hasDirectRouteRef.current ? "http-p2p" : "relay-rpc";
    setPreviewRoute(initialRoute);
    const trace = createFilePreviewTrace({
      pathOrName: tab.path,
      isLocal: isLocalOwner,
      hasDirect: hasDirectRouteRef.current,
      initialRoute,
    });
    previewTraceRef.current = trace;
    return () => {
      trace.cancel();
      if (previewTraceRef.current === trace) previewTraceRef.current = null;
    };
  }, [isLocalOwner, retryRev, saveRev, tab.absPath, tab.path]);

  useEffect(() => {
    if (!p2pStreamUrl?.startsWith("blob:")) return;
    const urlToRevoke = p2pStreamUrl;
    return () => URL.revokeObjectURL(urlToRevoke);
  }, [p2pStreamUrl]);

  useEffect(() => {
    if (!active && p2pStreamUrl?.startsWith("blob:")) {
      setP2pStreamUrl(null);
      setP2pResolvedFor(null);
    }
  }, [active, p2pStreamUrl]);

  useEffect(() => {
    if (p2pHtmlAttemptRef.current?.scopeKey !== htmlAttemptScopeKey) p2pHtmlAttemptRef.current = null;
    if (p2pBlobSourceRef.current?.scopeKey !== remoteP2pKey) p2pBlobSourceRef.current = null;
    if (!remoteP2pKey || !effectiveRemoteDeviceId) {
      setP2pStreamUrl(null);
      setP2pResolvedFor(null);
      return;
    }
    if (!active) return;
    if (p2pBlobSourceRef.current?.scopeKey === remoteP2pKey) {
      setP2pStreamUrl(URL.createObjectURL(p2pBlobSourceRef.current.blob));
      setP2pResolvedFor(remoteP2pKey);
      return;
    }
    let alive = true;
    const ctrl = new AbortController();
    const targetPath = tab.absPath || tab.path;
    const reportStage = (st: Parameters<FilePreviewTraceHandle["stage"]>[0], rt: FileTransferRoute, m?: { bytes?: number; reason?: string }) => {
      previewTraceRef.current?.stage(st, rt, m);
      setPreviewRoute(rt);
    };
    const requestRelayStream = (sig?: AbortSignal) => {
      const relayServer = settingsStore.get().server;
      return requestDesktopRelayPortalStreamUrl({
        server: relayServer, token: getActiveToken(relayServer), deviceId: effectiveRemoteDeviceId,
        ...(agentKey ? { agent: agentKey } : {}), path: targetPath, ...(agentCwd ? { cwd: agentCwd } : {}), signal: sig,
      });
    };

    // Pure Relay (no direct route) for remote audio/video/image: stream directly via Relay HTTP Range
    // (with 4-block parallel prefetch) instead of requiring a direct route or blocking >32 MiB media.
    if (!hasDirectRouteRef.current && isDirectStreamMedia) {
      void resolveRemoteP2pFilePreview({
        ticket: null,
        fallbackTitle: tab.title || tab.path,
        isDirectStreamMedia,
        isDirectFetchBinary: false,
        isHtml: false,
        nativeAvailable: native.available(),
        currentOrigin: typeof window !== "undefined" ? window.location?.origin : null,
        hasHealthyWebRtc: false,
        signal: ctrl.signal,
        onStage: reportStage,
        buildLanHttpUrl: () => null,
        fetchWebRtcFile: async () => null,
        requestRelayStreamUrl: requestRelayStream,
      })
        .then((resolved) => {
          if (!alive) return;
          setLoadProgress(null);
          setP2pStreamUrl(resolved.kind === "stream-url" ? resolved.url : null);
          setP2pResolvedFor(remoteP2pKey);
        })
        .catch(() => {
          if (!alive) return;
          setLoadProgress(null);
          setP2pStreamUrl(null);
          setP2pResolvedFor(remoteP2pKey);
        });
      return () => {
        alive = false;
        ctrl.abort();
      };
    }

    const ticketCtrl = new AbortController();
    const onParentAbort = () => ticketCtrl.abort();
    ctrl.signal.addEventListener("abort", onParentAbort, { once: true });
    const link = getDirectLink(effectiveRemoteDeviceId);
    const hasHealthyWebRtc = Boolean(
      link?.open && link.transportKind === "webrtc" && !link.isDegradedForFileTransfer() &&
      !isDirectPreviewBreakerOpen(effectiveRemoteDeviceId, "webrtc"),
    );
    const ticketTimeoutMs = hasHealthyWebRtc ? WEBRTC_FILE_TICKET_TIMEOUT_MS : DIRECT_PREVIEW_TIMEOUT_MS;
    const timeout = window.setTimeout(() => ticketCtrl.abort(), ticketTimeoutMs);
    const ticketRequest = rpcCall(
      effectiveRemoteDeviceId,
      "portal.fileTicket",
      { ...(agentKey ? { agent: agentKey } : {}), path: targetPath, ...(agentCwd ? { cwd: agentCwd } : {}) },
      ticketTimeoutMs,
    );
    void waitForDirectTicket(ticketRequest, ticketCtrl.signal)
      .then(async (ticket) => {
        if (!alive) return;
        if (!ticket.isDir) setFetchedSize(ticket.size);
        window.clearTimeout(timeout);
        const probeCtrl = new AbortController();
        const onLanParentAbort = () => probeCtrl.abort();
        ctrl.signal.addEventListener("abort", onLanParentAbort, { once: true });
        const lanTimer = window.setTimeout(() => probeCtrl.abort(), DIRECT_PREVIEW_TIMEOUT_MS);
        try {
          const liveLink = getDirectLink(effectiveRemoteDeviceId);
          const resolved = await resolveRemoteP2pFilePreview({
            ticket,
            fallbackTitle: tab.title || tab.path,
            isDirectStreamMedia,
            isDirectFetchBinary,
            isHtml,
            nativeAvailable: native.available(),
            currentOrigin: typeof window !== "undefined" ? window.location?.origin : null,
            hasHealthyWebRtc: Boolean(
              liveLink?.open && liveLink.transportKind === "webrtc" && !liveLink.isDegradedForFileTransfer() &&
              !isDirectPreviewBreakerOpen(effectiveRemoteDeviceId, "webrtc"),
            ),
            probeSignal: probeCtrl.signal,
            signal: ctrl.signal,
            onStage: reportStage,
            onTripDirectBreaker: (rt) => tripDirectPreviewBreaker(effectiveRemoteDeviceId, rt),
            buildLanHttpUrl: () => isDirectPreviewBreakerOpen(effectiveRemoteDeviceId, "http-p2p") ? null : buildPortalP2pUrl(effectiveRemoteDeviceId, ticket),
            probeLanHttpUrl: (url, sig) => {
              const onSigAbort = () => probeCtrl.abort();
              if (sig) { if (sig.aborted) probeCtrl.abort(); else sig.addEventListener("abort", onSigAbort, { once: true }); }
              return fetch(url, { method: "HEAD", signal: probeCtrl.signal, cache: "no-store" }).then((r) => r.ok, () => false).finally(() => sig?.removeEventListener("abort", onSigAbort));
            },
            requestRelayStreamUrl: () => {
              const s = settingsStore.get().server;
              return requestDesktopRelayPortalStreamUrl({ server: s, token: getActiveToken(s), deviceId: effectiveRemoteDeviceId, ...(agentKey ? { agent: agentKey } : {}), path: targetPath, ...(agentCwd ? { cwd: agentCwd } : {}), signal: ctrl.signal });
            },
            fetchWebRtcFile: (tkt, sig, onFirstByte) => {
              let sawFirstByte = false;
              return fetchPortalFileP2p(effectiveRemoteDeviceId, tkt, { signal: sig, onProgress: (loadedBytes, totalBytes) => { if (!sawFirstByte && loadedBytes > 0) { sawFirstByte = true; onFirstByte?.(); } if (alive && totalBytes > 0) setLoadProgress({ loadedBytes, totalBytes }); } });
            },
          });
          if (!alive) return;
          if (isHtml && htmlAttemptScopeKey) {
            p2pHtmlAttemptRef.current = {
              scopeKey: htmlAttemptScopeKey,
              ticket,
              hpGetFailed: resolved.kind === "none" && Boolean(resolved.webrtcHtmlAttemptedFailed),
              streamedRelativeAssets:
                resolved.kind === "p2p-html" && resolved.size > REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES
                  ? hasLocalRelativeHtmlAssets(resolved.html)
                  : false,
            };
          }
          setLoadProgress(null);
          if (resolved.kind === "stream-url") {
            setP2pStreamUrl(resolved.url);
          } else if (resolved.kind === "web-blob-html") {
            const htmlBlob = new Blob([resolved.html], { type: "text/html;charset=utf-8" });
            p2pBlobSourceRef.current = { scopeKey: remoteP2pKey, blob: htmlBlob };
            setP2pStreamUrl(URL.createObjectURL(htmlBlob));
          } else if (resolved.kind === "media-blob") {
            p2pBlobSourceRef.current = { scopeKey: remoteP2pKey, blob: resolved.blob };
            setP2pStreamUrl(URL.createObjectURL(resolved.blob));
          } else if (resolved.kind === "binary-bytes") {
            setFetchedSize(resolved.size);
            setFetchedBytes(resolved.bytes);
            setP2pStreamUrl(null);
          } else if (resolved.kind === "p2p-html") {
            const safeTitle = sanitizeHtmlPreviewTitle(resolved.title, tab.title || tab.path);
            let htmlUrl: string | null = null;
            if (native.available()) {
              htmlUrl = await native.registerMemHtmlPreview(safeTitle, resolved.html).catch(() => null);
            } else {
              const htmlBlob = new Blob([resolved.html], { type: "text/html;charset=utf-8" });
              p2pBlobSourceRef.current = { scopeKey: remoteP2pKey, blob: htmlBlob };
              htmlUrl = URL.createObjectURL(htmlBlob);
            }
            if (!alive) return;
            setFetchedSize(resolved.size);
            setP2pStreamUrl(htmlUrl);
          } else {
            setP2pStreamUrl(null);
          }
          setP2pResolvedFor(remoteP2pKey);
        } finally {
          window.clearTimeout(lanTimer);
          ctrl.signal.removeEventListener("abort", onLanParentAbort);
        }
      })
      .catch(() => {
        if (!alive) return;
        setLoadProgress(null);
        setP2pStreamUrl(null);
        setP2pResolvedFor(remoteP2pKey);
      })
      .finally(() => {
        window.clearTimeout(timeout);
        ctrl.signal.removeEventListener("abort", onParentAbort);
      });
    return () => {
      alive = false;
      window.clearTimeout(timeout);
      ctrl.signal.removeEventListener("abort", onParentAbort);
      ticketCtrl.abort();
      ctrl.abort();
    };
  }, [active, agentCwd, agentKey, effectiveRemoteDeviceId, htmlAttemptScopeKey, isDirectFetchBinary, isDirectStreamMedia, isHtml, remoteP2pKey, tab.absPath, tab.path, tab.title]);

  const waitingForDirect = checkingOwner || (remoteP2pKey !== null && p2pResolvedFor !== remoteP2pKey);
  const directHtmlUrl = remoteP2pKey && !waitingForDirect ? p2pStreamUrl : null;
  const htmlKey = isHtml && !waitingForDirect
    ? JSON.stringify([effectiveRemoteDeviceId, agentKey, isLocalOwner, agentCwd, tab.absPath, tab.path, directHtmlUrl, saveRev, retryRev])
    : null;
  const directHtmlSize = directHtmlUrl ? fetchedSize ?? undefined : undefined;
  useEffect(() => {
    if (!htmlKey) {
      if (!fileIdentityScopeKey || loadedHtmlScopeRef.current !== fileIdentityScopeKey) {
        setHtmlResult(null);
      }
      return;
    }
    let alive = true;
    const bundleCtrl = new AbortController();
    let blob: string | undefined;
    let bundledBytes: number | null = null;
    let bundledComplexity: HtmlPreviewComplexityAnalysis | undefined;
    const targetPath = tab.absPath || tab.path;
    const priorAttempt =
      htmlAttemptScopeKey && p2pHtmlAttemptRef.current?.scopeKey === htmlAttemptScopeKey
        ? p2pHtmlAttemptRef.current
        : null;
    let streamedRelativeAssets = Boolean(directHtmlUrl && priorAttempt?.streamedRelativeAssets);
    void resolveHtmlPreview({
      local: isLocalOwner ? () => native.localHtmlPreview(localTargetPath, agentCwd) : undefined,
      direct: directHtmlUrl ? { url: directHtmlUrl, size: directHtmlSize } : undefined,
      bundle: effectiveRemoteDeviceId
        ? async () => {
            const liveLink = getDirectLink(effectiveRemoteDeviceId);
            const hasHealthyWebRtc = Boolean(
              liveLink?.open && liveLink.transportKind === "webrtc" && !liveLink.isDegradedForFileTransfer() &&
              !isDirectPreviewBreakerOpen(effectiveRemoteDeviceId, "webrtc"),
            );
            const fetched = await fetchRemoteHtmlBundleWithFallback({
              fallbackTitle: tab.title || tab.path,
              knownSize: fetchedSize ?? priorAttempt?.ticket?.size ?? null,
              prefetchedTicket: priorAttempt?.ticket ?? null,
              skipWebRtcHpGet: Boolean(priorAttempt?.hpGetFailed),
              probeSizeFirst: true,
              signal: bundleCtrl.signal,
              hasHealthyWebRtc,
              onTripDirectBreaker: (rt) => tripDirectPreviewBreaker(effectiveRemoteDeviceId, rt),
              onStage: (st, rt, m) => {
                previewTraceRef.current?.stage(st, rt, m);
                setPreviewRoute(rt);
              },
              onProgress: (loadedBytes, totalBytes) => {
                if (alive && totalBytes > 0) setLoadProgress({ loadedBytes, totalBytes });
              },
              callBundleHtml: () =>
                rpcCall(effectiveRemoteDeviceId, "portal.bundleHtml", { ...(agentKey ? { agent: agentKey } : {}), path: targetPath, ...(agentCwd ? { cwd: agentCwd } : {}) }),
              callFileTicket: () =>
                rpcCall(effectiveRemoteDeviceId, "portal.fileTicket", { ...(agentKey ? { agent: agentKey } : {}), path: targetPath, ...(agentCwd ? { cwd: agentCwd } : {}) }),
              fetchWebRtcFile: (ticket, sig, onFirstByte) => {
                let sawFirstByte = false;
                return fetchPortalFileP2p(effectiveRemoteDeviceId, ticket, {
                  signal: sig,
                  onProgress: (loadedBytes, totalBytes) => {
                    if (!sawFirstByte && loadedBytes > 0) { sawFirstByte = true; onFirstByte?.(); }
                    if (alive && totalBytes > 0) setLoadProgress({ loadedBytes, totalBytes });
                  },
                });
              },
              requestRelayStreamUrl: (sig) => {
                const relayServer = settingsStore.get().server;
                return requestDesktopRelayPortalStreamUrl({
                  server: relayServer,
                  token: getActiveToken(relayServer),
                  deviceId: effectiveRemoteDeviceId,
                  ...(agentKey ? { agent: agentKey } : {}),
                  path: targetPath,
                  ...(agentCwd ? { cwd: agentCwd } : {}),
                  signal: sig,
                });
              },
              readChunk: (offset, length) =>
                rpcCall(effectiveRemoteDeviceId, "files.readChunk", {
                  ...(agentKey ? { agent: agentKey } : {}),
                  path: targetPath,
                  ...(agentCwd ? { cwd: agentCwd } : {}),
                  offset,
                  length,
                }),
            });
            if (
              (fetched.via === "webrtc" ||
                fetched.via === "relay-stream" ||
                fetched.via === "relay-chunks") &&
              fetched.size > REMOTE_HTML_INLINE_BUNDLE_MAX_BYTES
            ) {
              streamedRelativeAssets = hasLocalRelativeHtmlAssets(fetched.html);
            } else {
              streamedRelativeAssets = false;
            }
            return fetched;
          }
        : undefined,
      fallbackBundleOnLocalMiss: Boolean(effectiveRemoteDeviceId),
      fastFailLocalMissing: isLocalOwner,
      onLocalError: (err) => {
        logger.warn("files", "htmlPreview.local.failed", {
          path: localTargetPath,
          error: err instanceof Error ? err.message : String(err),
        });
      },
      register: async (title, html) => {
        if (!alive) return null;
        const safeTitle = sanitizeHtmlPreviewTitle(title, tab.title || tab.path);
        bundledBytes = utf8ByteLength(html);
        if (native.available()) return native.registerMemHtmlPreview(safeTitle, html);
        bundledComplexity = analyzeHtmlPreviewComplexity(html, bundledBytes);
        blob = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
        return blob;
      },
    }).then((result) => {
      if (alive) {
        setLoadProgress(null);
        const inferredBytes =
          result.size ?? bundledBytes ?? (result.srcDoc ? utf8ByteLength(result.srcDoc) : undefined);
        if (fileIdentityScopeKey && (result.url || result.srcDoc)) {
          loadedHtmlScopeRef.current = fileIdentityScopeKey;
        }
        setHtmlResult({
          ...result,
          ...(inferredBytes !== undefined ? { size: inferredBytes } : {}),
          ...(bundledComplexity ? { complexity: bundledComplexity } : {}),
          ...(streamedRelativeAssets ? { hasStreamedRelativeAssets: true } : {}),
          capHtmlResolvedFor: htmlKey,
          scopeKey: fileIdentityScopeKey,
        });
        if (result.url || result.srcDoc) {
          previewTraceRef.current?.ready(isLocalOwner ? "local-http" : (previewRouteRef.current ?? "relay-stream"), { bytes: inferredBytes ?? null });
        } else if (result.message) {
          previewTraceRef.current?.error(isLocalOwner ? "local-http" : (previewRouteRef.current ?? "relay-stream"), "render", new Error(result.message), true, inferredBytes ?? null);
        }
      }
    });
    return () => {
      alive = false;
      bundleCtrl.abort();
      if (blob) URL.revokeObjectURL(blob);
    };
  }, [agentCwd, agentKey, directHtmlSize, directHtmlUrl, effectiveRemoteDeviceId, fileIdentityScopeKey, htmlAttemptScopeKey, htmlKey, isLocalOwner, localTargetPath, tab.absPath, tab.path, tab.title]);

  // Only mount the iframe once its own document capability has resolved.
  const activeHtml = resolveActiveHtmlPreview({
    htmlResult,
    htmlKey,
    streamError,
    fileIdentityScopeKey,
    loadedHtmlScopeKey: loadedHtmlScopeRef.current,
  });
  const activeHtmlUrl = activeHtml?.url ?? null;
  const resolvedHtmlSrcDoc = isHtml && !activeHtmlUrl && activeHtml
    ? resolveHtmlSrcDoc({ bundledHtml: activeHtml.srcDoc ?? null, text, textComplete })
    : null;
  const fileSize = data?.size ?? activeHtml?.size ?? fetchedSize;
  const effectiveHtmlByteSize =
    fileSize ?? (resolvedHtmlSrcDoc ? utf8ByteLength(resolvedHtmlSrcDoc) : null);

  const jsonPreview = useMemo(() => {
    if (!isJson || !text) return { pretty: null as string | null, parsed: undefined as unknown, ok: false };
    return parseJsonPreviewSafely(text);
  }, [isJson, text]);
  const prettyJson = jsonPreview.pretty;

  const textTableData = useMemo<TablePreviewData | null>(() => {
    if (!text || text.length > TEXT_TABLE_AUTO_PARSE_MAX_CHARS) return null;
    if (isCsv) {
      const delimiter = isTsv ? "\t" : isPsv ? "|" : undefined;
      return parseDelimitedTable(text, delimiter, 100_000);
    }
    if (isJsonLines) return parseJsonTable(text, true, 50_000);
    if (isJson) {
      if (!jsonPreview.ok) return null;
      return parseJsonTable(text, false, 50_000);
    }
    return null;
  }, [isCsv, isJson, isJsonLines, isPsv, isTsv, jsonPreview.ok, text]);

  const rtfDocData = useMemo<DocPreviewData | null>(() => {
    if (!isRtfExt || !text) return null;
    return parseRtfText(text);
  }, [isRtfExt, text]);

  const isTextTable = Boolean(textTableData && (textTableData.sheets[0]?.rows.length ?? 0) > 0);
  const canPreviewText = Boolean(
    isHtml || (data?.text !== undefined &&
      (isMd || isSvg || isTextTable || Boolean(rtfDocData) || prettyJson !== null)),
  );
  const previewLabel = isTextTable ? "表格" : prettyJson !== null ? "格式化" : "预览";
  const defaultPreview = shouldDefaultHtmlPreview({
    isHtml,
    isMd,
    isSvg,
    isCsv,
    isJsonLines,
    isRtfExt,
    line: tab.line,
  });
  const [preview, setPreview] = useState(() => defaultPreview);
  const deferSource = isHtml && preview;
  const memUpgradeSourceHtml =
    isHtml &&
    preview &&
    native.browserSupported() &&
    (!activeHtmlUrl || /^blob:/i.test(activeHtmlUrl))
      ? resolvedHtmlSrcDoc ??
        resolveHtmlSrcDoc({ bundledHtml: activeHtml?.srcDoc ?? null, text, textComplete })
      : null;
  const memHtmlUpgradeSig = useMemo(
    () =>
      memUpgradeSourceHtml
        ? `${htmlKey ?? tab.path}\0${hashHtmlPreviewSource(memUpgradeSourceHtml)}:${retryRev}:${saveRev}`
        : null,
    [htmlKey, memUpgradeSourceHtml, retryRev, saveRev, tab.path],
  );
  const [memIsolatedHtmlState, setMemIsolatedHtmlState] = useState<{
    sig: string;
    url: string | null;
  } | null>(null);

  useEffect(() => {
    if (!memHtmlUpgradeSig || !memUpgradeSourceHtml || !native.browserSupported()) {
      setMemIsolatedHtmlState(null);
      return;
    }
    // Delegate dedup and LRU eviction exclusively to Rust `MemHtmlPreviewRegistry` so JS never serves a stale evicted token.
    let alive = true;
    void native
      .issueMemHtmlPreviewUrl(memUpgradeSourceHtml, tab.title || tab.path)
      .then((url) => {
        if (!alive) return;
        const normalized = url && !/^blob:/i.test(url) ? url : null;
        setMemIsolatedHtmlState({ sig: memHtmlUpgradeSig, url: normalized });
      })
      .catch((err: unknown) => {
        if (!alive) return;
        logger.warn("files", "htmlPreview.memUpgrade.failed", {
          path: tab.path,
          error: err instanceof Error ? err.message : String(err),
        });
        setMemIsolatedHtmlState({ sig: memHtmlUpgradeSig, url: null });
      });
    return () => {
      alive = false;
    };
  }, [memHtmlUpgradeSig, memUpgradeSourceHtml, tab.path, tab.title]);

  const effectiveIsolatedHtmlUrl =
    activeHtmlUrl && !/^blob:/i.test(activeHtmlUrl)
      ? activeHtmlUrl
      : memHtmlUpgradeSig && memIsolatedHtmlState?.sig === memHtmlUpgradeSig
        ? memIsolatedHtmlState.url
        : null;
  const pendingMemHtmlUpgrade = Boolean(
    memHtmlUpgradeSig &&
      !effectiveIsolatedHtmlUrl &&
      memIsolatedHtmlState?.sig !== memHtmlUpgradeSig,
  );
  const htmlComplexity = useMemo(() => {
    if (!isHtml || !preview) return null;
    if (activeHtml?.complexity) return activeHtml.complexity;
    return analyzeHtmlPreviewComplexity(
      resolvedHtmlSrcDoc ?? activeHtml?.srcDoc ?? (textComplete ? text : null),
      effectiveHtmlByteSize,
    );
  }, [activeHtml?.complexity, activeHtml?.srcDoc, effectiveHtmlByteSize, isHtml, preview, resolvedHtmlSrcDoc, text, textComplete]);
  const handleOpenWebHtmlNewTab = useCallback(() => {
    if (activeHtmlUrl) {
      window.open(activeHtmlUrl, "_blank", "noopener,noreferrer");
      return;
    }
    if (resolvedHtmlSrcDoc) {
      const blobUrl = URL.createObjectURL(
        new Blob([resolvedHtmlSrcDoc], { type: "text/html;charset=utf-8" }),
      );
      window.open(blobUrl, "_blank", "noopener,noreferrer");
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), WEB_HTML_NEWTAB_BLOB_REVOKE_MS);
    }
  }, [activeHtmlUrl, resolvedHtmlSrcDoc]);
  const headStateCbRef = useRef(onHeadState);
  headStateCbRef.current = onHeadState;

  useEffect(() => {
    setPreview(
      shouldDefaultHtmlPreview({
        isHtml,
        isMd,
        isSvg,
        isCsv,
        isJsonLines,
        isRtfExt,
        line: tab.line,
      }),
    );
  }, [isCsv, isHtml, isJsonLines, isMd, isRtfExt, isSvg, tab.line, tab.path]);

  useEffect(() => {
    setStreamError(false);
    setFetchedBytes(null);
    setFetchedSize(null);
  }, [agentKey, tab.absPath, tab.path]);

  // Decode remote or fallback base64 into Uint8Array once per read
  const rawBinaryBytes = useMemo(() => {
    if (fetchedBytes) return fetchedBytes;
    if (!data?.base64) return null;
    try {
      return decodeBase64Fast(data.base64);
    } catch {
      return null;
    }
  }, [data?.base64, fetchedBytes]);

  const [parsedDoc, setParsedDoc] = useState<DocPreviewData | null>(null);
  const [parsedSheet, setParsedSheet] = useState<TablePreviewData | null>(null);
  const [parsedSlides, setParsedSlides] = useState<SlidePreviewData | null>(null);
  const [binaryParseErr, setBinaryParseErr] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setBinaryParseErr(null);
    setParsedDoc((prev) => {
      prev?.mediaUrls.forEach((u) => URL.revokeObjectURL(u));
      return null;
    });
    setParsedSheet(null);
    setParsedSlides((prev) => {
      prev?.mediaUrls.forEach((u) => URL.revokeObjectURL(u));
      return null;
    });

    if (!rawBinaryBytes) return;

    const run = async () => {
      try {
        if (isXlsxExt) {
          const parsed = await parseXlsxBuffer(rawBinaryBytes);
          if (alive) setParsedSheet(parsed);
        } else if (isXlsExt) {
          const parsed = parseLegacyXlsBuffer(rawBinaryBytes);
          if (alive) setParsedSheet(parsed);
        } else if (isOdsExt) {
          const parsed = await parseOdsBuffer(rawBinaryBytes);
          if (alive) setParsedSheet(parsed);
        } else if (isDocxExt) {
          const parsed = await parseDocxBuffer(rawBinaryBytes);
          if (!alive) {
            parsed.mediaUrls.forEach((u) => URL.revokeObjectURL(u));
            return;
          }
          setParsedDoc(parsed);
        } else if (isOdtExt) {
          const parsed = await parseOdtBuffer(rawBinaryBytes);
          if (!alive) {
            parsed.mediaUrls.forEach((u) => URL.revokeObjectURL(u));
            return;
          }
          setParsedDoc(parsed);
        } else if (isDocExt && !data?.previewHtml) {
          const parsed = parseLegacyDocFallback(rawBinaryBytes);
          if (alive) setParsedDoc(parsed);
        } else if (isPptxExt) {
          const parsed = await parsePptxBuffer(rawBinaryBytes);
          if (!alive) {
            parsed.mediaUrls.forEach((u) => URL.revokeObjectURL(u));
            return;
          }
          setParsedSlides(parsed);
        }
      } catch (err) {
        if (alive) setBinaryParseErr((err as Error).message || "文件解析失败");
      }
    };
    void run();

    return () => {
      alive = false;
    };
  }, [data?.previewHtml, isDocExt, isDocxExt, isOdsExt, isOdtExt, isPptxExt, isXlsExt, isXlsxExt, rawBinaryBytes]);

  useEffect(() => {
    return () => {
      parsedDoc?.mediaUrls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [parsedDoc]);

  useEffect(() => {
    return () => {
      parsedSlides?.mediaUrls.forEach((u) => URL.revokeObjectURL(u));
    };
  }, [parsedSlides]);

  // Progressive instant remote image preview: show cached chat thumb or fast 1024px thumb immediately
  // while full-resolution bytes download concurrently over P2P or chunked Relay RPC.
  useEffect(() => {
    if (isLocalOwner || !isImageExt || !agentDeviceId || !agentKey) {
      setProgressiveImageSrc(null);
      return;
    }
    const targetPath = tab.absPath || tab.path;
    const scopedTargetPath = buildScopedThumbnailCachePath(targetPath, agentCwd);
    const cachedHi = getCachedChatThumbnailUrl(
      agentDeviceId,
      scopedTargetPath,
      MARKDOWN_AND_PROGRESSIVE_THUMB_MAX_PX,
    );
    const cachedChat =
      getCachedChatThumbnailUrl(agentDeviceId, scopedTargetPath, DESKTOP_THUMB_DEFAULT_MAX_PX) ||
      (scopedTargetPath !== targetPath
        ? getCachedChatThumbnailUrl(agentDeviceId, targetPath, DESKTOP_THUMB_DEFAULT_MAX_PX)
        : null);
    if (cachedHi) {
      setProgressiveImageSrc(cachedHi);
      return;
    }
    if (cachedChat || getCachedFullFileRead(agentDeviceId, tab.path, undefined, { deviceId: agentDeviceId, agentKey, cwd: agentCwd })) {
      if (cachedChat) setProgressiveImageSrc(cachedChat);
      return;
    }
    setProgressiveImageSrc(null);
    let alive = true;
    const req = loadCachedChatThumbnail({
      deviceId: agentDeviceId,
      path: scopedTargetPath,
      maxPx: MARKDOWN_AND_PROGRESSIVE_THUMB_MAX_PX,
      fetcher: () =>
        rpcCall(
          agentDeviceId,
          "files.read",
          {
            agent: agentKey,
            path: tab.path,
            ...(agentCwd ? { cwd: agentCwd } : {}),
            thumbnail: true,
            thumbMaxPx: MARKDOWN_AND_PROGRESSIVE_THUMB_MAX_PX,
          },
          DESKTOP_THUMB_RPC_TIMEOUT_MS,
        ),
    });
    void req.promise
      .then((url) => {
        if (alive && url) setProgressiveImageSrc(url);
      })
      .catch(() => {});
    return () => {
      alive = false;
      req.cancel();
    };
  }, [agentCwd, agentDeviceId, agentKey, isImageExt, isLocalOwner, tab.absPath, tab.path]);

  const blobUrl = useMemo(
    () =>
      active
        ? resolveMediaBlobUrlFromBytes({
            rawBinaryBytes,
            path: tab.path,
            mime: data?.mime,
            isPdfExt,
            isImageExt,
            isAudioExt,
            isVideoExt,
            skipDirectStream: Boolean(localStreamUrl && isDirectStreamMedia),
            fallbackBase64: data?.base64,
          })
        : null,
    [active, data?.base64, data?.mime, isAudioExt, isDirectStreamMedia, isImageExt, isPdfExt, isVideoExt, localStreamUrl, rawBinaryBytes, tab.path],
  );

  useEffect(() => {
    if (!blobUrl) return;
    return () => URL.revokeObjectURL(blobUrl);
  }, [blobUrl]);

  const pdfPageCount = useMemo(() => {
    if (!isPdfExt || !rawBinaryBytes) return null;
    return estimatePdfPages(rawBinaryBytes);
  }, [isPdfExt, rawBinaryBytes]);

  const read = useCallback(
    async (signal?: AbortSignal, overrideEncoding?: FileEncoding, overrideAgent?: Agent) => {
      const curAgent = overrideAgent ?? agentRef.current;
      const isRelWorkspace = !/^(?:\/|~\/|~|[A-Za-z]:[\\/]|file:\/\/)/i.test(tab.path);
      const localPathTarget = curAgent?.cwd && isRelWorkspace ? tab.path : tab.absPath || tab.path;
      const nativeReady = native.available();
      const localHostId = nativeReady ? (localHostIdStore.get() ?? (await ensureLocalHostDeviceId())) : null;
      if (signal?.aborted) return null;
      const isLocalDevice = isLocalFileTabOwner({
        nativeAvailable: nativeReady,
        hasLiveAgent: Boolean(curAgent),
        agentDeviceId: curAgent?.deviceId,
        inferredDeviceId: inferredAgentDeviceId,
        localHostId,
        absPath: tab.absPath,
      });

      const listDirAsReadResult = async (dirPath: string): Promise<ReadResult> => {
        if (!curAgent) throw new Error("这个目录所在的 Agent 已经不在了。");
        const listed = await fetchFileTreeListing(
          curAgent.deviceId,
          curAgent.cwd,
          { agent: curAgent.key, path: dirPath, hidden: false, all: false },
          {
            isTauri,
            isMockMode: () => isMockServer(settingsStore.get().server),
            getLocalHostId: () => localHostId,
            localListFiles: native.localListFiles,
            rpcListFiles: (targetDeviceId, rpcParams) =>
              rpcCall(targetDeviceId, "files.list", {
                ...rpcParams,
                ...(curAgent.cwd ? { cwd: curAgent.cwd } : {}),
              }),
          },
        );
        return {
          path: listed.path || dirPath,
          resolvedPath: listed.root ? `${listed.root.replace(/[\\/]+$/, "")}${listed.path ? `/${listed.path}` : ""}` : undefined,
          size: 0,
          mtime: Date.now(),
          binary: false,
          kind: "dir",
          truncated: listed.truncated,
          offset: 0,
          bytes: 0,
          entries: listed.entries
            .filter((e) => !e.private)
            .map((e) => ({
              name: e.name,
              path: e.path,
              kind: e.kind,
              ...(e.size !== undefined ? { size: e.size } : {}),
              ...(e.mtime !== undefined ? { mtime: e.mtime } : {}),
            })),
        };
      };

      let usedLocalRead = false;
      let chunkEncoding: FileEncoding | undefined = overrideEncoding;
      const rememberChunkEncoding = (slice: ReadResult): ReadResult => {
        if (!chunkEncoding && slice.encoding) {
          chunkEncoding = normalizeFileEncoding(slice.encoding) ?? undefined;
        }
        return slice;
      };
      const readDeviceId = curAgent?.deviceId ?? (!isLocalDevice ? effectiveRemoteDeviceId : undefined);
      const readRemoteSlice = async (offset: number, maxBytes: number): Promise<ReadResult> => {
        const encOpt = chunkEncoding ? { encoding: chunkEncoding } : {};
        if (!readDeviceId) throw new Error("这个文件所在的 Agent 已经不在了。");
        const primaryPath = curAgent ? tab.path : tab.absPath || tab.path;
        const fileScope = { deviceId: readDeviceId, agentKey: curAgent?.key, cwd: curAgent?.cwd, spaceId: curAgent?.spaceId, viewerEpoch: getFullFileReadViewerEpoch() };
        const condOpt = buildConditionalFileReadParams(readDeviceId, primaryPath, offset, chunkEncoding, fileScope);
        try {
          const rawSlice = await rpcCall(readDeviceId, "files.read", { ...(curAgent ? { agent: curAgent.key } : {}), path: primaryPath, offset, maxBytes, ...encOpt, ...condOpt });
          const resolved = resolveConditionalFileReadResult(readDeviceId, primaryPath, offset, chunkEncoding, rawSlice, fileScope);
          if (resolved.retry) {
            const fresh = await rpcCall(readDeviceId, "files.read", { ...(curAgent ? { agent: curAgent.key } : {}), path: primaryPath, offset, maxBytes, ...encOpt });
            return rememberChunkEncoding(resolveConditionalFileReadResult(readDeviceId, primaryPath, offset, chunkEncoding, fresh, fileScope));
          }
          return rememberChunkEncoding(resolved);
        } catch (rpcErr) {
          if (offset === 0 && isDirectoryReadError(rpcErr)) {
            return listDirAsReadResult(primaryPath);
          }
          if (
            offset === 0 &&
            (rpcErr as RelayError)?.code === "not_found" &&
            tab.absPath &&
            tab.absPath !== primaryPath
          ) {
            try {
              const absSlice = await rpcCall(readDeviceId, "files.read", {
                ...(curAgent ? { agent: curAgent.key } : {}),
                path: tab.absPath,
                offset,
                maxBytes,
                ...encOpt,
              });
              assertFullFileReadViewerEpoch(fileScope.viewerEpoch);
              return rememberChunkEncoding(absSlice);
            } catch (absErr) {
              if (isDirectoryReadError(absErr)) {
                return listDirAsReadResult(tab.absPath);
              }
              throw absErr;
            }
          }
          throw rpcErr;
        }
      };

      let full: {
        slice: ReadResult;
        text: string;
        complete: boolean;
        cappedBySafetyCeiling: boolean;
        stalled: boolean;
        partialError?: Error;
      };

      if (!isLocalDevice && readDeviceId) {
        // Remote files: small files (<=256 KiB on pure Relay, <=1 MiB on direct link) complete in
        // 1 RTT via `files.read`. Larger text/code (>256 KiB) immediately upgrades to P2P binary or
        // independent Relay HTTP `/v1/portal-fs/stream` (gzip), never saturating the Relay control WS.
        const initialDirectLink = getDirectLink(readDeviceId);
        const initialDirectHealthy = Boolean(
          initialDirectLink?.open && !initialDirectLink.isDegradedForFileTransfer(),
        );
        const initialReadMaxBytes = initialDirectHealthy
          ? FILE_FULL_LOAD_CHUNK_BYTES
          : WEBRTC_LARGE_TEXT_P2P_MIN_BYTES;
        const first = await readRemoteSlice(0, initialReadMaxBytes);
        if (signal?.aborted) return null;
        if (!first.binary && first.truncated && (first.size ?? 0) > 0) {
          const remoteTargetPath = first.resolvedPath || tab.absPath || tab.path;
          const resolvedFirstEncoding =
            normalizeFileEncoding(first.encoding) ?? overrideEncoding ?? "utf-8";
          try {
            const directTextLink = getDirectLink(readDeviceId);
            const concurrentText = await loadRemoteTextFileConcurrent({
              totalSize: first.size,
              encoding: resolvedFirstEncoding,
              hasDirectLink: Boolean(
                directTextLink?.open && !directTextLink.isDegradedForFileTransfer() &&
                !isDirectPreviewBreakerOpen(readDeviceId, "webrtc"),
              ),
              signal,
              onTripDirectBreaker: (rt) => tripDirectPreviewBreaker(readDeviceId, rt),
              onStage: (st, rt, m) => {
                previewTraceRef.current?.stage(st, rt, m);
                setPreviewRoute(rt);
              },
              onProgress: (loadedBytes, totalBytes) => {
                if (!signal?.aborted && totalBytes > 0) setLoadProgress({ loadedBytes, totalBytes });
              },
              callFileTicket: () =>
                rpcCall(readDeviceId, "portal.fileTicket", { ...(curAgent ? { agent: curAgent.key } : {}), path: remoteTargetPath, ...(curAgent?.cwd ? { cwd: curAgent.cwd } : {}) }),
              fetchP2pFile: (ticket, sig, onFirstByte) => {
                let sawFirstByte = false;
                return fetchPortalFileP2p(readDeviceId, ticket, {
                  signal: sig,
                  onProgress: (loadedBytes, totalBytes) => {
                    if (!sawFirstByte && loadedBytes > 0) { sawFirstByte = true; onFirstByte?.(); }
                    if (!signal?.aborted && totalBytes > 0) setLoadProgress({ loadedBytes, totalBytes });
                  },
                });
              },
              requestRelayStreamUrl: (sig) => {
                const relayServer = settingsStore.get().server;
                return requestDesktopRelayPortalStreamUrl({
                  server: relayServer,
                  token: getActiveToken(relayServer),
                  deviceId: readDeviceId,
                  ...(curAgent ? { agent: curAgent.key } : {}),
                  path: remoteTargetPath,
                  ...(curAgent?.cwd ? { cwd: curAgent.cwd } : {}),
                  signal: sig,
                });
              },
              readChunk: (offset, length) =>
                rpcCall(readDeviceId, "files.readChunk", {
                  ...(curAgent ? { agent: curAgent.key } : {}),
                  path: remoteTargetPath,
                  ...(curAgent?.cwd ? { cwd: curAgent.cwd } : {}),
                  offset,
                  length,
                }),
            });
            if (signal?.aborted) return null;
            full = {
              slice: {
                ...first,
                text: concurrentText.text,
                truncated: !concurrentText.complete,
                bytes: Math.min(first.size, FILE_FULL_LOAD_MAX_BYTES),
              },
              text: concurrentText.text,
              complete: concurrentText.complete,
              cappedBySafetyCeiling: concurrentText.cappedBySafetyCeiling,
              stalled: false,
            };
          } catch (concurrentErr) {
            if (signal?.aborted || isAbortError(concurrentErr)) return null;
            // Fallback to serial `loadFileFull` only for legacy hostd versions lacking `files.readChunk`.
            full = await loadFileFull(
              async ({ offset, maxBytes }) => (offset === 0 ? first : readRemoteSlice(offset, maxBytes)),
              {
                chunkBytes: FILE_FULL_LOAD_CHUNK_BYTES,
                maxTotalBytes: FILE_FULL_LOAD_MAX_BYTES,
                signal,
                onProgress: (p) => {
                  if (!signal?.aborted && p.chunksLoaded >= 1 && p.loadedBytes < p.totalBytes) {
                    setLoadProgress({ loadedBytes: p.loadedBytes, totalBytes: p.totalBytes });
                  }
                },
              },
            );
          }
        } else {
          full = {
            slice: first,
            text: first.text ?? "",
            complete: !first.truncated,
            cappedBySafetyCeiling: false,
            stalled: false,
          };
        }
      } else {
        full = await loadFileFull(
          async ({ offset, maxBytes }) => {
            const encOpt = chunkEncoding ? { encoding: chunkEncoding } : {};
            if (isLocalDevice) {
              if (!curAgent && tab.absPath) {
                const localRes = await native.localReadFile({
                  path: tab.absPath,
                  offset,
                  maxBytes,
                  ...encOpt,
                });
                if (localRes) {
                  usedLocalRead = true;
                  return rememberChunkEncoding(localRes);
                }
              } else if (curAgent) {
                const localRes = await native
                  .localReadFile({
                    cwd: curAgent.cwd,
                    path: localPathTarget,
                    offset,
                    maxBytes,
                    ...encOpt,
                  })
                  .catch((localErr) => {
                    logger.warn("files", "files.read.local.fallback", {
                      path: localPathTarget,
                      error: localErr instanceof Error ? localErr.message : String(localErr),
                    });
                    return null;
                  });
                if (localRes) {
                  usedLocalRead = true;
                  return rememberChunkEncoding(localRes);
                }
              }
            }
            return readRemoteSlice(offset, maxBytes);
          },
          {
            chunkBytes: FILE_FULL_LOAD_CHUNK_BYTES,
            maxTotalBytes: FILE_FULL_LOAD_MAX_BYTES,
            signal,
            onProgress: (p) => {
              if (!signal?.aborted && p.chunksLoaded >= 1 && p.loadedBytes < p.totalBytes) {
                setLoadProgress({ loadedBytes: p.loadedBytes, totalBytes: p.totalBytes });
              }
            },
          },
        );
      }
      if (signal?.aborted) return null;

      const res = full.slice;
      if (
        res.truncated &&
        res.binary &&
        readDeviceId &&
        (res.size ?? 0) > 0 &&
        res.size <= FILE_FULL_LOAD_MAX_BYTES
      ) {
        // Prefer independent Relay HTTP stream for >256 KiB remote PDF/Office binaries so multi-MB
        // reads never saturate the Relay control WS; fall back to 4-lane 256 KiB concurrent chunks.
        let streamedBinary: { bytes: Uint8Array; size: number } | null = null;
        if (res.size > WEBRTC_LARGE_TEXT_P2P_MIN_BYTES) {
          const relayServer = settingsStore.get().server;
          const relayUrl = await requestDesktopRelayPortalStreamUrl({
            server: relayServer,
            token: getActiveToken(relayServer),
            deviceId: readDeviceId,
            ...(curAgent ? { agent: curAgent.key } : {}),
            path: res.resolvedPath || (curAgent ? tab.path : tab.absPath || tab.path),
            ...(curAgent?.cwd ? { cwd: curAgent.cwd } : {}),
            signal,
          }).catch(() => null);
          if (signal?.aborted) return null;
          if (relayUrl) {
            const got = await fetchRelayHttpStreamBytes({
              url: relayUrl,
              expectedSize: res.size,
              maxBytes: FILE_FULL_LOAD_MAX_BYTES,
              signal,
              onProgress: (loadedBytes, totalBytes) => {
                if (!signal?.aborted && totalBytes > 0) setLoadProgress({ loadedBytes, totalBytes });
              },
            }).catch((err) => {
              if (signal?.aborted || isAbortError(err)) throw err;
              return null;
            });
            if (got && got.bytes.byteLength > 0) {
              streamedBinary = { bytes: got.bytes, size: got.size || res.size };
            }
          }
        }
        if (signal?.aborted) return null;
        if (streamedBinary) {
          setFetchedSize(streamedBinary.size);
          setFetchedBytes(streamedBinary.bytes);
        } else {
          // Download large remote PDF/Office/image/video/audio files concurrently with adaptive
          // chunk-size downgrade, exponential retry backoff, and zero-hole integrity verification.
          const chunked = await fetchFileChunksConcurrent({
            totalSize: res.size,
            maxTotalBytes: FILE_FULL_LOAD_MAX_BYTES,
            initialChunkBytes: RELAY_SAFE_CHUNK_BYTES,
            signal,
            onProgress: (loadedBytes, totalBytes) => {
              if (!signal?.aborted) setLoadProgress({ loadedBytes, totalBytes });
            },
            readChunk: (offset, length) =>
              rpcCall(readDeviceId, "files.readChunk", {
                ...(curAgent ? { agent: curAgent.key } : {}),
                path: curAgent ? tab.path : tab.absPath || tab.path,
                offset,
                length,
              }),
          });
          if (signal?.aborted) return null;
          if (chunked.bytes.byteLength > 0) {
            setFetchedSize(chunked.size);
            setFetchedBytes(chunked.bytes);
          }
        }
      }
      if (signal?.aborted) return null;

      loadedInfoRef.current = {
        agentKey: curAgent?.key ?? ownerKey ?? "",
        reqPath: tab.path,
        resolvedPath: res.path,
        streamUrl: localStreamUrl ?? null,
        retryRev: retryRevRef.current,
      };
      if (curAgent && res.path && res.path !== tab.path && isRelWorkspace) {
        updateResolvedFilePanePath(curAgent.key, tab.path, res.path, curAgent.cwd);
      }
      const resolvedEncoding: FileEncoding =
        normalizeFileEncoding(res.encoding) ?? overrideEncoding ?? "utf-8";
      const resolvedBom =
        typeof res.bom === "boolean" ? res.bom : hasFileEncodingBom(resolvedEncoding);
      mtimeSourceRef.current = usedLocalRead ? "local" : "rpc";
      lastFullTextRef.current = full.text;
      setFileEncoding(resolvedEncoding);
      setFileBom(resolvedBom);
      if (!overrideEncoding) {
        setDetectedEncoding(resolvedEncoding);
      }
      setData(res);
      setText(full.text);
      setTextComplete(!res.binary && full.complete);
      setLoadProgress(null);
      const readyRoute: FileTransferRoute = usedLocalRead ? "local-ipc" : (previewRouteRef.current ?? "relay-rpc");
      setPreviewRoute(readyRoute);
      previewTraceRef.current?.ready(readyRoute, { bytes: res.size ?? res.bytes });
      setLoadWarning(
        !res.binary && (full.cappedBySafetyCeiling || full.stalled || Boolean(full.partialError))
          ? {
              cappedBySafetyCeiling: full.cappedBySafetyCeiling,
              stalled: full.stalled,
              partialErrorMessage: full.partialError?.message ?? null,
            }
          : null,
      );
      return res;
    },
    [agentCwd, agentDeviceId, agentKey, effectiveRemoteDeviceId, inferredAgentDeviceId, localStreamUrl, tab.absPath, tab.path],
  );

  useEffect(() => {
    const sameLoadedFile = shouldSkipFileViewerReset({
      prev: loadedInfoRef.current, agentKey: agentKey || ownerKey || "", tabPath: tab.path,
      streamUrl: localStreamUrl ?? null, retryRev, hasData: Boolean(dataRef.current), isEditing: editingStateRef.current,
    });
    if (sameLoadedFile) return;
    if (
      editingStateRef.current &&
      dirtyStateRef.current &&
      loadedInfoRef.current &&
      (loadedInfoRef.current.reqPath === tab.path || loadedInfoRef.current.resolvedPath === tab.path)
    ) {
      return;
    }

    loadedInfoRef.current = null;
    setData(null);
    setError(null);
    setText("");
    setTextComplete(false);
    setEditing(false);
    setDraft("");
    setFileEncoding("utf-8");
    setDetectedEncoding("utf-8");
    setFileBom(false);
    setPendingReopenEncoding(null);
    setMdSplitPreview(false);
    autoEditAppliedKeyRef.current = null;
    userExitedEditKeyRef.current = null;
    setSaving(false);
    savingRef.current = false;
    pendingConflictEncodingRef.current = null;
    setConflictOpen(false);
    setDiscardOpen(false);
    pendingExitPreviewRef.current = null;
    setLoadWarning(null);
    setLoadProgress(null);
    if (deferSource) return;
    const activeDirectUrl = localStreamUrl || p2pStreamUrl;
    if (activeDirectUrl && isDirectStreamMedia) return;
    if (remoteP2pKey && (isDirectStreamMedia || isDirectFetchBinary) && p2pResolvedFor !== remoteP2pKey) {
      return;
    }
    if (isDirectFetchBinary && fetchedBytesRef.current) return;

    const ctrl = new AbortController();
    if (activeDirectUrl && isDirectFetchBinary && !activeDirectUrl.startsWith("blob:")) {
      fetch(activeDirectUrl, { cache: "no-store", signal: ctrl.signal })
        .then(async (r) => {
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const lenHdr = r.headers.get("content-length");
          const buf = await r.arrayBuffer();
          if (ctrl.signal.aborted) return;
          setFetchedSize(lenHdr ? Number.parseInt(lenHdr, 10) || buf.byteLength : buf.byteLength);
          setFetchedBytes(new Uint8Array(buf));
        })
        .catch((fetchErr) => {
          if (ctrl.signal.aborted || isAbortError(fetchErr)) return;
          read(ctrl.signal).catch((e) => {
            if (!ctrl.signal.aborted && !isAbortError(e)) {
              const msg = fileError(e);
              previewTraceRef.current?.error(previewRouteRef.current ?? "relay-rpc", "fetch_start", e, true);
              logger.warn("files", "files.read.failed", { path: tab.path, absPath: tab.absPath, deviceId: agentDeviceId, error: msg });
              setError(msg);
            }
          });
        });
      return () => {
        ctrl.abort();
      };
    }
    if (!agentKey && !effectiveRemoteDeviceId && !(isLocalOwner && tab.absPath)) {
      const msg = "这个文件所在的 Agent 已经不在了。";
      logger.warn("files", "files.read.failed", { path: tab.path, absPath: tab.absPath, deviceId: inferredAgentDeviceId, error: msg });
      setError(msg);
      return;
    }
    read(ctrl.signal).catch((e) => {
      if (!ctrl.signal.aborted && !isAbortError(e)) {
        const msg = fileError(e);
        previewTraceRef.current?.error(previewRouteRef.current ?? (isLocalOwner ? "local-ipc" : "relay-rpc"), "fetch_start", e, true);
        logger.warn("files", "files.read.failed", { path: tab.path, absPath: tab.absPath, deviceId: effectiveRemoteDeviceId, error: msg });
        setError(msg);
      }
    });
    return () => {
      ctrl.abort();
    };
  }, [agentDeviceId, agentKey, deferSource, effectiveRemoteDeviceId, inferredAgentDeviceId, isDirectFetchBinary, isDirectStreamMedia, isLocalOwner, localStreamUrl, p2pResolvedFor, p2pStreamUrl, read, remoteP2pKey, retryRev, tab.absPath, tab.path]);

  const localDirectWritePath = data?.resolvedPath || localTargetPath;
  const canLocalDirectWrite = Boolean(native.available() && isLocalOwner && Boolean(localDirectWritePath?.trim()));

  const editability = useMemo(
    () =>
      evaluateFileEditability({
        hasAgent: Boolean(agentKey && agentDeviceId),
        hasLocalDirectWrite: canLocalDirectWrite,
        localWritePath: localDirectWritePath,
        hostOffline,
        data,
        text,
        textComplete,
        loadWarning,
        tabPath: tab.path,
        agentCwd,
      }),
    [
      agentCwd,
      agentDeviceId,
      agentKey,
      canLocalDirectWrite,
      data,
      hostOffline,
      loadWarning,
      localDirectWritePath,
      tab.path,
      text,
      textComplete,
    ],
  );
  const dirty = editing && draft !== text;
  const { agentDisconnected, sameRootCandidates, rebindOpen, setRebindOpen, handleExportLocalCopy, hostLabel } = useDetachedFileRecovery({
    agentKey, agentDeviceId, agentCwd, canLocalDirectWrite, draft, fileEncoding, title: tab.title, path: tab.path,
    createUrl: (b) => downloadBlobPoolRef.current.create(b), revokeUrl: (u) => downloadBlobPoolRef.current.revoke(u),
    revokeDelayMs: DOWNLOAD_BLOB_REVOKE_DELAY_MS, timers: downloadBlobTimersRef.current, toast,
  });

  const canRequestEdit = Boolean(
    deferSource &&
      !data &&
      activeHtml &&
      (Boolean(agentKey && agentDeviceId && !hostOffline) || canLocalDirectWrite) &&
      (fileSize == null || fileSize <= FILES_LIMITS.writeMax),
  );
  const canEdit = editability.canEdit || canRequestEdit;
  const isViewerLoaded = Boolean(
    !error &&
      (data ||
        fetchedBytes ||
        activeHtmlUrl ||
        resolvedHtmlSrcDoc ||
        Boolean((localStreamUrl || p2pStreamUrl) && isDirectStreamMedia)),
  );
  const isDirView = data?.kind === "dir";
  const resolvedReadOnlyReason = useMemo(
    () =>
      resolveViewerReadOnlyReason({
        canEdit,
        isViewerLoaded,
        isDirView,
        hostOffline,
        canLocalDirectWrite,
        isHtml,
        fileSize,
        isDirectFetchBinary,
        isDirectStreamMedia,
        editabilityReason: editability.reason,
      }),
    [
      canEdit,
      canLocalDirectWrite,
      editability.reason,
      fileSize,
      hostOffline,
      isDirView,
      isDirectFetchBinary,
      isDirectStreamMedia,
      isHtml,
      isViewerLoaded,
    ],
  );

  const fileLoadKey = `${agentKey ?? "local"}\u0000${tab.absPath || tab.path}\u0000${data?.resolvedPath ?? data?.path ?? ""}\u0000${retryRev}`;

  // Prewarm the Monaco engine as soon as a readable/editable text or code file opens (skipping HTML preview mode so out-of-process rendering isn't contended).
  const isLikelyTextOrCodeFile = !isDirectStreamMedia && !isDirectFetchBinary && !isDocExt && !isDirView && !data?.binary && !deferSource;
  useEffect(() => {
    if (deferSource || (!isLikelyTextOrCodeFile && !canEdit)) return;
    void prewarmMonacoEngine();
  }, [canEdit, deferSource, isLikelyTextOrCodeFile]);

  // Zero-click direct edit: auto-enter Monaco editor once an editable non-previewable text/code file finishes loading.
  useEffect(() => {
    if (!data || error) return;
    if (editing) return;
    if (autoEditAppliedKeyRef.current === fileLoadKey) return;
    const shouldAuto = shouldAutoEnterDirectEdit({
      canEdit: editability.canEdit,
      defaultPreview,
      preview,
      isDir: data.kind === "dir",
      userExitedToReadOnly: userExitedEditKeyRef.current === fileLoadKey,
    });
    if (!shouldAuto) return;
    autoEditAppliedKeyRef.current = fileLoadKey;
    editAutoFocusRef.current = "gentle";
    setDraft(text);
    setInitialEditCursor(tab.line ? { lineNumber: tab.line, column: 1 } : null);
    setEditing(true);
    pendingConflictEncodingRef.current = null;
    setConflictOpen(false);
    setDiscardOpen(false);
    pendingExitPreviewRef.current = null;
  }, [data, defaultPreview, editability.canEdit, editing, error, fileLoadKey, preview, tab.line, text]);

  const startEditWithCursor = useCallback(
    (cursor: MonacoInitialCursor | null) => {
      if (canRequestEdit) {
        pendingInitialCursorRef.current = cursor;
        setEditRequestedFor(htmlKey);
        setPreview(false);
        return;
      }
      if (!editability.canEdit) {
        if (editability.reason) toast(editability.reason, true);
        return;
      }
      userExitedEditKeyRef.current = null;
      autoEditAppliedKeyRef.current = fileLoadKey;
      editAutoFocusRef.current = true;
      setDraft(text);
      setInitialEditCursor(cursor);
      setEditing(true);
      pendingConflictEncodingRef.current = null;
      setConflictOpen(false);
      setDiscardOpen(false);
      pendingExitPreviewRef.current = null;
      requestAnimationFrame(() => {
        if (cursor) {
          editorRef.current?.setPositionAndReveal(cursor.lineNumber, cursor.column, cursor.scrollTop);
        } else {
          editorRef.current?.focus();
        }
      });
    },
    [canRequestEdit, editability.canEdit, editability.reason, fileLoadKey, htmlKey, text, toast],
  );

  const startEdit = useCallback(() => {
    startEditWithCursor(null);
  }, [startEditWithCursor]);

  const handleDoubleClickCodeLine = useCallback(
    (cursor: MonacoInitialCursor) => {
      startEditWithCursor(cursor);
    },
    [startEditWithCursor],
  );

  useEffect(() => {
    if (!editRequestedFor) return;
    if (editRequestedFor !== htmlKey || preview || error) {
      setEditRequestedFor(null);
      pendingInitialCursorRef.current = null;
    } else if (data) {
      const nextCursor = pendingInitialCursorRef.current;
      pendingInitialCursorRef.current = null;
      setEditRequestedFor(null);
      startEditWithCursor(nextCursor); // Re-check eligibility against the actual, complete source.
    }
  }, [data, editRequestedFor, error, htmlKey, preview, startEditWithCursor]);

  const commitDiscardExit = useCallback(() => {
    setDiscardOpen(false);
    setDraft(text);
    const pendingPreview = pendingExitPreviewRef.current;
    pendingExitPreviewRef.current = null;
    if (pendingPreview !== null) {
      userExitedEditKeyRef.current = fileLoadKey;
      setEditing(false);
      setInitialEditCursor(null);
      setPreview(pendingPreview);
    } else if (canPreviewText && defaultPreview) {
      userExitedEditKeyRef.current = fileLoadKey;
      setEditing(false);
      setInitialEditCursor(null);
      setPreview(true);
    }
  }, [canPreviewText, defaultPreview, fileLoadKey, text]);

  const cancelEdit = useCallback(() => {
    if (!editing) return;
    if (dirty) {
      pendingExitPreviewRef.current = null;
      setDiscardOpen(true);
      return;
    }
    if (canPreviewText && defaultPreview) {
      userExitedEditKeyRef.current = fileLoadKey;
      setEditing(false);
      setInitialEditCursor(null);
      setDraft(text);
      setPreview(true);
    }
  }, [canPreviewText, defaultPreview, dirty, editing, fileLoadKey, text]);

  const requestPreviewMode = useCallback(
    (nextPreview: boolean) => {
      setEditRequestedFor(null);
      pendingInitialCursorRef.current = null;
      if (editing) {
        if (dirty) {
          pendingExitPreviewRef.current = nextPreview;
          setDiscardOpen(true);
          return;
        }
        userExitedEditKeyRef.current = fileLoadKey;
        setEditing(false);
        setInitialEditCursor(null);
        setDraft(text);
      }
      setPreview(nextPreview);
    },
    [dirty, editing, fileLoadKey, text],
  );

  const saveEdit = useCallback(
    async (force = false, targetEncoding?: FileEncoding, explicitRebindAgent?: Agent): Promise<boolean> => {
      if (savingRef.current) return false;
      const curAgent = agentRef.current;
      const writePath = editability.writePath;
      const transport = editability.writeTransport ?? (curAgent ? "rpc" : null);
      if (!writePath || !transport || (transport === "rpc" && !curAgent)) {
        toast(editability.reason || "当前文件不支持在线保存", true);
        return false;
      }
      let targetAgent = curAgent;
      if (transport === "rpc" && explicitRebindAgent) {
        const live = liveStore.get();
        const verified = validateExplicitRebindTarget(explicitRebindAgent.key, { sourceDeviceId: curAgent?.deviceId, sourceAgentKey: curAgent?.key, sourceCwd: curAgent?.cwd, agentsByHost: live.agents, devices: live.devices, isOptimistic: isOptimisticAgentKey });
        if (!verified) { pendingConflictRebindAgentRef.current = null; pendingConflictEncodingRef.current = null; setConflictOpen(false); setRebindOpen(false); toast(DISCONNECTED_REBIND_TARGET_CHANGED_MSG, true); return false; }
        targetAgent = verified;
      } else if (transport === "rpc" && agentDisconnected) {
        if (sameRootCandidates.length > 0) { setRebindOpen(true); toast(DISCONNECTED_SAVE_REBIND_AVAILABLE_MSG, true); }
        else toast(DISCONNECTED_SAVE_NO_CANDIDATE_MSG, true);
        return false;
      }
      const saveEncoding: FileEncoding = targetEncoding ?? fileEncoding;
      const bytes = estimateEncodedByteLength(draft, saveEncoding);
      if (bytes > FILES_LIMITS.writeMax) {
        toast(`文件内容超过 ${Math.round(FILES_LIMITS.writeMax / (1024 * 1024))} MB 保存上限`, true);
        return false;
      }
      savingRef.current = true;
      setSaving(true);
      try {
        const curData = dataRef.current;
        let expectedMtime = !force ? curData?.mtime : undefined;
        let saved: {
          path: string;
          size: number;
          mtime: number;
          resolvedPath?: string;
          encoding?: FileEncoding;
          bom?: boolean;
        };
        if (transport === "local") {
          // Symmetrically reconcile Node Math.round(mtimeMs) vs Rust floor(mtimeMs) when opened via RPC and saved locally.
          if (!force && expectedMtime !== undefined && mtimeSourceRef.current === "rpc") {
            const probe = await native
              .localReadFile({
                cwd: curAgent?.cwd,
                path: writePath,
                maxBytes: 4,
                offset: 0,
              })
              .catch(() => null);
            if (probe && curData) {
              const aligned = reconcileCrossRuntimeMtime({
                direction: "rpc-to-local",
                expectedMtime,
                currentSize: curData.size,
                probeMtime: probe.mtime,
                probeSize: probe.size,
              });
              if (aligned !== null) {
                expectedMtime = aligned;
                mtimeSourceRef.current = "local";
              }
            }
          }
          const localSaved = await native.localWriteFile({
            cwd: curAgent?.cwd,
            path: writePath,
            content: draft,
            encoding: saveEncoding,
            ...(force ? { force: true } : expectedMtime !== undefined ? { expectedMtime } : {}),
          });
          if (!localSaved) {
            toast("当前环境不支持本机直接保存", true);
            return false;
          }
          saved = localSaved;
          if (curAgent) {
            sharedFileTreeSwrCache.invalidateWorkspacePath(curAgent.deviceId, curAgent.cwd, parentDirOfPath(saved.path));
          }
          mtimeSourceRef.current = "local";
        } else {
          // Reconcile Rust floor(mtimeMs) vs Node Math.round(mtimeMs) for files opened via local fast-path.
          if (!force && expectedMtime !== undefined && mtimeSourceRef.current === "local") {
            const probe = await rpcCall(targetAgent!.deviceId, "files.read", {
              agent: targetAgent!.key,
              path: writePath,
              maxBytes: 4,
              offset: 0,
            }).catch(() => null);
            if (probe && curData) {
              const aligned = reconcileCrossRuntimeMtime({
                direction: "local-to-rpc",
                expectedMtime,
                currentSize: curData.size,
                probeMtime: probe.mtime,
                probeSize: probe.size,
              });
              if (aligned !== null) {
                expectedMtime = aligned;
                mtimeSourceRef.current = "rpc";
              }
            }
          }
          saved = await rpcCall(targetAgent!.deviceId, "files.write", {
            agent: targetAgent!.key,
            path: writePath,
            content: draft,
            encoding: saveEncoding,
            ...(force ? { force: true } : expectedMtime !== undefined ? { expectedMtime } : {}),
          });
          sharedFileTreeSwrCache.invalidateWorkspacePath(targetAgent!.deviceId, targetAgent!.cwd, parentDirOfPath(writePath));
          mtimeSourceRef.current = "rpc";
        }
        const savedEncoding: FileEncoding = normalizeFileEncoding(saved.encoding) ?? saveEncoding;
        const savedBom = typeof saved.bom === "boolean" ? saved.bom : hasFileEncodingBom(savedEncoding);
        const encodingChanged = Boolean(targetEncoding && savedEncoding !== fileEncoding);
        setFileEncoding(savedEncoding);
        setDetectedEncoding(savedEncoding);
        setFileBom(savedBom);
        setText(draft);
        setTextComplete(true);
        setLoadWarning(null);
        setData((prev) =>
          prev
            ? {
                ...prev,
                path: saved.path,
                ...(saved.resolvedPath ? { resolvedPath: saved.resolvedPath } : {}),
                size: saved.size,
                mtime: saved.mtime,
                bytes: saved.size,
                truncated: false,
                text: draft,
                encoding: savedEncoding,
                bom: savedBom,
              }
            : {
                path: saved.path,
                ...(saved.resolvedPath ? { resolvedPath: saved.resolvedPath } : {}),
                size: saved.size,
                mtime: saved.mtime,
                binary: false,
                kind: "text",
                truncated: false,
                offset: 0,
                bytes: saved.size,
                text: draft,
                encoding: savedEncoding,
                bom: savedBom,
              },
        );
        setSaveRev((v) => v + 1);
        pendingConflictEncodingRef.current = null; pendingConflictRebindAgentRef.current = null;
        setConflictOpen(false);
        if (explicitRebindAgent && targetAgent) { loadedInfoRef.current = { ...(loadedInfoRef.current ?? { reqPath: tab.path, resolvedPath: saved.resolvedPath || tab.path, streamUrl: localStreamUrl ?? null, retryRev }), agentKey: targetAgent.key }; onRebindAgent?.(targetAgent); setRebindOpen(false); }
        const savedMsg = explicitRebindAgent ? "已重新绑定到同目录连接并保存" : encodingChanged ? `已按 ${getFileEncodingMeta(savedEncoding).label} 保存` : "已保存";
        if (explicitRebindAgent && typeof window !== "undefined") window.setTimeout(() => toast(savedMsg), 0); else toast(savedMsg);
        return true;
      } catch (e) {
        const err = e as RelayError;
        if (err?.code === "conflict") { pendingConflictEncodingRef.current = targetEncoding ?? (force ? pendingConflictEncodingRef.current : null); pendingConflictRebindAgentRef.current = explicitRebindAgent ?? (force ? pendingConflictRebindAgentRef.current : null); setRebindOpen(false); setConflictOpen(true); }
        else toast(fileError(e, { agentDisconnected: !explicitRebindAgent && agentDisconnected }), true);
        return false;
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [agentDisconnected, draft, editability.reason, editability.writePath, editability.writeTransport, fileEncoding, localStreamUrl, onRebindAgent, retryRev, sameRootCandidates.length, tab.path, toast],
  );

  const performReopenWithEncoding = useCallback(
    async (targetEncoding: FileEncoding) => {
      if (reopeningEncoding) return;
      setReopeningEncoding(true);
      try {
        const fresh = await read(undefined, targetEncoding);
        if (fresh) {
          setDraft(lastFullTextRef.current);
          setPendingReopenEncoding(null);
          pendingConflictEncodingRef.current = null;
          setConflictOpen(false);
          toast(`已通过 ${getFileEncodingMeta(targetEncoding).label} 重新打开`);
        }
      } catch (e) {
        toast(fileError(e), true);
      } finally {
        setReopeningEncoding(false);
      }
    },
    [read, reopeningEncoding, toast],
  );

  const handleReopenWithEncoding = useCallback(
    (targetEncoding: FileEncoding) => {
      if (dirty) {
        setPendingReopenEncoding(targetEncoding);
        return;
      }
      void performReopenWithEncoding(targetEncoding);
    },
    [dirty, performReopenWithEncoding],
  );

  const handleSaveWithEncoding = useCallback(
    (targetEncoding: FileEncoding) => {
      void saveEdit(false, targetEncoding);
    },
    [saveEdit],
  );

  const reloadLatestFromConflict = useCallback(async () => {
    if (reloadingConflict) return;
    const rebindTarget = pendingConflictRebindAgentRef.current;
    let verifiedTarget: Agent | undefined;
    if (rebindTarget) {
      const cur = agentRef.current; const live = liveStore.get();
      const verified = validateExplicitRebindTarget(rebindTarget.key, { sourceDeviceId: cur?.deviceId, sourceAgentKey: cur?.key, sourceCwd: cur?.cwd, agentsByHost: live.agents, devices: live.devices, isOptimistic: isOptimisticAgentKey });
      if (!verified) { pendingConflictRebindAgentRef.current = null; pendingConflictEncodingRef.current = null; setConflictOpen(false); setRebindOpen(false); toast(DISCONNECTED_REBIND_TARGET_CHANGED_MSG, true); return; }
      verifiedTarget = verified;
    }
    setReloadingConflict(true);
    try {
      const fresh = await read(undefined, undefined, verifiedTarget);
      if (fresh) {
        setDraft(lastFullTextRef.current); pendingConflictEncodingRef.current = null; pendingConflictRebindAgentRef.current = null; setConflictOpen(false);
        if (verifiedTarget) { loadedInfoRef.current = { ...(loadedInfoRef.current ?? { reqPath: tab.path, resolvedPath: fresh.resolvedPath || tab.path, streamUrl: localStreamUrl ?? null, retryRev }), agentKey: verifiedTarget.key }; onRebindAgent?.(verifiedTarget); setRebindOpen(false); }
        toast(verifiedTarget ? "已重新绑定到同目录连接并加载最新内容" : "已重新加载最新内容");
      }
    } catch (e) { toast(fileError(e, { agentDisconnected: !verifiedTarget && agentDisconnected }), true); }
    finally { setReloadingConflict(false); }
  }, [agentDisconnected, localStreamUrl, onRebindAgent, read, reloadingConflict, retryRev, tab.path, toast]);

  const saveEditNoForce = useCallback(() => saveEdit(false), [saveEdit]);
  const [editorDocStats, setEditorDocStats] = useState<{ lineCount: number; byteSize: number }>({ lineCount: 0, byteSize: 0 });
  const draftSnapshotRef = useRef(draft);
  draftSnapshotRef.current = draft;

  // Seed editor line/byte stats strictly on entering edit mode or switching files (never per keystroke).
  useEffect(() => {
    if (!editing) return;
    const text = draftSnapshotRef.current;
    let lines = 1;
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) lines += 1;
    }
    setEditorDocStats({ lineCount: lines, byteSize: utf8ByteLength(text) });
  }, [editing, agent?.key, tab.absPath, tab.path]);

  const draftLineCount = editing ? editorDocStats.lineCount : 0;
  const draftByteSize = editing ? editorDocStats.byteSize : 0;

  useEffect(() => {
    headStateCbRef.current?.({
      size: editing ? draftByteSize : fileSize,
      binary: Boolean(data?.binary || (isDirectFetchBinary && fetchedBytes)),
      isMd: isMd && data?.text !== undefined,
      isDir: isDirView,
      isLoaded: isViewerLoaded,
      canPreview: canPreviewText,
      previewLabel,
      preview,
      setPreview: requestPreviewMode,
      openInBrowserUrl: isHtml ? activeHtmlUrl : undefined,
      canEdit,
      editDisabledReason: resolvedReadOnlyReason ?? editability.reason,
      readOnlyReason: resolvedReadOnlyReason,
      editing,
      dirty,
      saving,
      startEdit,
      saveEdit: saveEditNoForce,
      cancelEdit,
    });
  }, [
    activeHtmlUrl,
    canEdit,
    draftByteSize,
    fileSize,
    canPreviewText,
    cancelEdit,
    data?.binary,
    data?.size,
    data?.text,
    dirty,
    editability.canEdit,
    editability.reason,
    editing,
    fetchedBytes,
    fetchedSize,
    isDirView,
    isDirectFetchBinary,
    isHtml,
    isMd,
    isViewerLoaded,
    preview,
    previewLabel,
    requestPreviewMode,
    resolvedReadOnlyReason,
    saveEditNoForce,
    saving,
    startEdit,
  ]);

  const hlStart = tab.line;
  const hlEnd = tab.endLine ?? tab.line;
  const isPdf = data?.mime === "application/pdf" || isPdfExt;
  const isAudio = data?.kind === "audio" || Boolean(data?.mime?.startsWith("audio/"));
  const isVideo = data?.kind === "video" || Boolean(data?.mime?.startsWith("video/"));
  const isImage = data?.kind === "image" || Boolean(data?.mime?.startsWith("image/"));
  const isSpreadsheet = data?.kind === "spreadsheet" || isXlsxExt || isXlsExt || isOdsExt;
  const isRichDoc = data?.kind === "document" || isDocxExt || isDocExt || isOdtExt || isRtfExt;
  const isPresentation = data?.kind === "presentation" || isPptxExt;
  const isRichDocPreview = Boolean(
    isRichDoc && (preview || !data?.text) && (parsedDoc || (isRtfExt && rtfDocData) || data?.previewHtml),
  );

  const shownText = preview && prettyJson !== null ? prettyJson : text;
  const computeSourceView =
    !deferSource &&
    shouldComputeSourceView({
      preview,
      isHtml,
      isMd,
      isSvg,
      isTextTable,
      isRichDocPreview,
    });
  const codeLines = useMemo(
    () => (!deferSource && computeSourceView && shownText ? shownText.split(/\r?\n/) : []),
    [computeSourceView, deferSource, shownText],
  );
  const codeLang = useMemo(
    () => detectCodeLanguage(data?.language, tab.path || tab.title),
    [data?.language, tab.path, tab.title],
  );
  const useRichCodeLines = shouldUseRichCodeLines({
    textLength: shownText.length,
    lineCount: codeLines.length,
    hasLineHighlight: hlStart !== undefined,
  });
  const renderRichCodeLines = useRichCodeLines && (hlStart !== undefined || codeLang !== "plain");
  const tokenizedCodeLines = useMemo(
    () =>
      !deferSource && computeSourceView && renderRichCodeLines && codeLines.length > 0
        ? tokenizeCodeLines(codeLines, codeLang)
        : [],
    [codeLang, codeLines, computeSourceView, deferSource, renderRichCodeLines],
  );

  const handleDownloadRemote = () => {
    const filename = tab.title || tab.path.split("/").pop() || "download";
    const triggerUrl = (u: string) => {
      const a = document.createElement("a");
      a.href = u;
      a.download = filename;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    };
    const triggerBlobDownload = (blobObj: Blob) => {
      const obj = downloadBlobPoolRef.current.create(blobObj);
      triggerUrl(obj);
      const tid = setTimeout(() => {
        downloadBlobTimersRef.current.delete(tid);
        downloadBlobPoolRef.current.revoke(obj);
      }, DOWNLOAD_BLOB_REVOKE_DELAY_MS);
      downloadBlobTimersRef.current.add(tid);
    };
    if (blobUrl) { triggerUrl(blobUrl); return; }
    if (p2pStreamUrl) {
      void fetch(p2pStreamUrl, { cache: "no-store" }).then((r) => r.blob()).then(triggerBlobDownload).catch(() => triggerUrl(p2pStreamUrl));
      return;
    }
    if (textComplete && !data?.truncated && (text || data?.text !== undefined)) {
      triggerBlobDownload(new Blob([text || data?.text || ""], { type: "text/plain;charset=utf-8" }));
      return;
    }
    if (effectiveRemoteDeviceId) {
      const targetPath = tab.absPath || tab.path;
      void rpcCall(effectiveRemoteDeviceId, "portal.fileTicket", { ...(agentKey ? { agent: agentKey } : {}), path: targetPath, ...(agentCwd ? { cwd: agentCwd } : {}) })
        .then(async (ticket) => {
          const p2p = await fetchPortalFileP2p(effectiveRemoteDeviceId, ticket);
          if (p2p) { triggerBlobDownload(p2p.blob); return; }
          const file = await receiveRelayFile(ticket, (offset, length) =>
            rpcCall(effectiveRemoteDeviceId, "files.readChunk", { ...(agentKey ? { agent: agentKey } : {}), path: targetPath, ...(agentCwd ? { cwd: agentCwd } : {}), offset, length }),
          );
          triggerBlobDownload(file);
        })
        .catch((e: Error) => toast(e.message || "下载失败", true));
    }
  };

  const compactExternalAction = canRevealLocal ? (
    <>
      <PocketButton size="sm" variant="ghost" onClick={handleOpenBuiltinBrowserLocal} title="用内置浏览器打开">
        <Globe size={12} />
        <span>内置浏览器</span>
      </PocketButton>
      <PocketButton size="sm" variant="ghost" onClick={handleOpenDefaultLocal} title="用系统默认应用打开">
        <ExternalLink size={12} />
        <span>系统打开</span>
      </PocketButton>
      <PocketButton size="sm" variant="ghost" onClick={handleRevealLocal} title={`${revealLabel}（${localTarget.path}）`}>
        <FolderOpen size={12} />
        <span>{platform === "macos" ? "访达" : "目录"}</span>
      </PocketButton>
    </>
  ) : effectiveRemoteDeviceId ? (
    <>
      {isHtml && activeHtmlUrl ? (
        <PocketButton
          size="sm"
          variant="ghost"
          onClick={() => openWebTab(activeHtmlUrl, tab.title, { spaceKey: shellStore.get().selectedSpace })}
          title="用内置浏览器打开"
        >
          <Globe size={12} />
          <span>内置浏览器</span>
        </PocketButton>
      ) : null}
      <PocketButton size="sm" variant="ghost" onClick={handleDownloadRemote} title="通过加密直连或中继下载到本地">
        <Download size={12} />
        <span>下载</span>
      </PocketButton>
    </>
  ) : !native.available() && tab.absPath ? (
    <PocketButton
      size="sm"
      variant="ghost"
      onClick={() => void openExternalUrl(toFileUrl(tab.absPath!))}
      title="用系统默认应用打开"
    >
      <ExternalLink size={12} />
      <span>系统打开</span>
    </PocketButton>
  ) : null;

  const binaryActions = canRevealLocal ? (
    <div className="viewer-media-actions">
      <PocketButton size="sm" variant="soft" onClick={handleOpenBuiltinBrowserLocal}>
        <Globe size={13} />
        <span>用内置浏览器打开</span>
      </PocketButton>
      <PocketButton size="sm" variant="soft" onClick={handleRevealLocal}>
        <FolderOpen size={13} />
        <span>{revealLabel}</span>
      </PocketButton>
      <PocketButton size="sm" variant="ghost" onClick={handleOpenDefaultLocal}>
        <ExternalLink size={13} />
        <span>用系统默认应用打开</span>
      </PocketButton>
    </div>
  ) : effectiveRemoteDeviceId ? (
    <PocketButton size="sm" variant="soft" onClick={handleDownloadRemote}>
      <Download size={13} />
      <span>下载到本地</span>
    </PocketButton>
  ) : !native.available() && tab.absPath ? (
    <PocketButton size="sm" variant="soft" onClick={() => void openExternalUrl(toFileUrl(tab.absPath!))}>
      <ExternalLink size={13} />
      <span>用系统默认应用打开</span>
    </PocketButton>
  ) : null;

  const isolatedPreviewInstanceId = useId();

  const remoteDirectMedia = !isLocalOwner && isDirectStreamMedia ? p2pStreamUrl : null;
  const preferredLocalMedia = (isVideoExt || isAudioExt) ? (localHttpMediaUrl || localStreamUrl) : localStreamUrl;
  const fullMediaSrc =
    (preferredLocalMedia || remoteDirectMedia) && isDirectStreamMedia ? (preferredLocalMedia || remoteDirectMedia) : blobUrl;
  const effectiveMediaSrc = fullMediaSrc ?? (isImageExt ? progressiveImageSrc : null);
  const isFullFrameBody =
    !editing &&
    !error &&
    Boolean(data || fetchedBytes || effectiveMediaSrc || activeHtmlUrl || resolvedHtmlSrcDoc) &&
    ((preview &&
      isHtml &&
      Boolean(activeHtmlUrl || resolvedHtmlSrcDoc)) ||
      Boolean(blobUrl && isPdf));
  const isVirtualizedCodeBody = Boolean(
    !editing &&
      !error &&
      !(effectiveMediaSrc && (isVideo || isVideoExt || isAudio || isAudioExt || isImage || isImageExt)) &&
      Boolean(data || fetchedBytes) &&
      !(blobUrl && isPdf) &&
      !parsedSheet &&
      !isRichDocPreview &&
      !(isPresentation && parsedSlides) &&
      !(binaryParseErr && !data?.text) &&
      !(data?.base64 && data.mime?.startsWith("image/")) &&
      !(data?.binary && !data.text) &&
      !(preview && isMd) &&
      !(preview && isSvg) &&
      !(preview && isHtml) &&
      !(preview && isTextTable && textTableData),
  );
  const codeViewerKey = `${agent?.key ?? "local"}:${tab.absPath || tab.path}:${preview && prettyJson !== null ? "pretty" : "raw"}`;
  const isMarkdownPreviewActive = Boolean(
    !editing &&
      !error &&
      preview &&
      isMd &&
      Boolean(data || fetchedBytes) &&
      !(data?.binary && !data.text) &&
      !(effectiveMediaSrc && (isVideo || isVideoExt || isAudio || isAudioExt || isImage || isImageExt)),
  );
  const supportsViewerFind = editing || isMarkdownPreviewActive;

  useEffect(() => {
    if ((!isMarkdownPreviewActive || editing) && viewerFindOpen) {
      setViewerFindOpen(false);
    }
  }, [editing, isMarkdownPreviewActive, viewerFindOpen]);

  // Reset match index whenever query, options, or active find mode change.
  useEffect(() => {
    setViewerFindIdx(0);
  }, [isMarkdownPreviewActive, viewerFindOptions, viewerFindQuery]);

  // Measure non-destructive Range highlight rects over Markdown preview DOM (zero React DOM mutation).
  const syncMarkdownHighlights = useCallback((shouldScrollActive: boolean) => {
    const container = mdContainerRef.current;
    const hits = mdRangesRef.current;
    if (!container || hits.length === 0 || typeof document === "undefined" || typeof document.createRange !== "function") {
      setMdHighlightRects([]);
      return;
    }
    const count = hits.length;
    const activeIdx = ((viewerFindIdx % count) + count) % count;
    const containerRect = container.getBoundingClientRect();
    const rects: ViewerMdHighlightRect[] = [];
    const appendHitRects = (hit: { node: Text; start: number; end: number }, active: boolean) => {
      if (!hit.node.isConnected) return null;
      try {
        const range = document.createRange();
        const maxLen = hit.node.nodeValue?.length ?? 0;
        const start = Math.max(0, Math.min(maxLen, hit.start));
        const end = Math.max(start, Math.min(maxLen, hit.end));
        if (end <= start) return null;
        range.setStart(hit.node, start);
        range.setEnd(hit.node, end);
        const clientRects = range.getClientRects();
        for (let r = 0; r < clientRects.length; r += 1) {
          const box = clientRects[r]!;
          if (box.width <= 0 || box.height <= 0) continue;
          rects.push({
            left: box.left - containerRect.left + container.scrollLeft,
            top: box.top - containerRect.top + container.scrollTop,
            width: box.width,
            height: box.height,
            active,
          });
        }
        return hit.node.parentElement;
      } catch {
        return null;
      }
    };

    for (let i = 0; i < count; i += 1) {
      if (i === activeIdx) continue;
      if (rects.length >= MAX_MD_HIGHLIGHT_RECTS) break;
      appendHitRects(hits[i]!, false);
    }
    const activeEl = appendHitRects(hits[activeIdx]!, true);
    setMdHighlightRects(rects);
    if (shouldScrollActive && activeEl) {
      activeEl.scrollIntoView({ block: "center", inline: "nearest" });
    }
  }, [viewerFindIdx]);

  // Scan rendered Markdown text nodes whenever query/options/text change.
  useEffect(() => {
    if (!viewerFindOpen || !isMarkdownPreviewActive || !viewerFindQuery) {
      mdRangesRef.current = [];
      setMdFindState({ count: 0 });
      setMdHighlightRects([]);
      return;
    }
    const compiled = buildSafeSearchMatcher(viewerFindQuery, viewerFindOptions);
    if (compiled.error) {
      mdRangesRef.current = [];
      setMdFindState({ count: 0, error: compiled.error });
      setMdHighlightRects([]);
      return;
    }
    if (!compiled.regex || typeof document === "undefined" || typeof document.createTreeWalker !== "function") {
      mdRangesRef.current = [];
      setMdFindState({ count: 0 });
      setMdHighlightRects([]);
      return;
    }
    const container = mdContainerRef.current;
    if (!container) return;
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const hits: Array<{ node: Text; start: number; end: number }> = [];
    let current: Node | null;
    while ((current = walker.nextNode()) && hits.length < MAX_VIEWER_FIND_MATCHES) {
      const textNode = current as Text;
      const val = textNode.nodeValue;
      if (!val) continue;
      compiled.regex.lastIndex = 0;
      while (hits.length < MAX_VIEWER_FIND_MATCHES) {
        const m = compiled.regex.exec(val);
        if (!m) break;
        const len = m[0].length;
        if (len === 0) {
          compiled.regex.lastIndex += 1;
          if (compiled.regex.lastIndex > val.length) break;
          continue;
        }
        hits.push({ node: textNode, start: m.index, end: m.index + len });
      }
    }
    mdRangesRef.current = hits;
    setMdFindState({ count: hits.length });
  }, [isMarkdownPreviewActive, text, viewerFindOpen, viewerFindOptions, viewerFindQuery]);

  // Re-measure Markdown overlay rects on active index change and container resize.
  useEffect(() => {
    if (!viewerFindOpen || !isMarkdownPreviewActive || mdFindState.count === 0) {
      setMdHighlightRects([]);
      return;
    }
    syncMarkdownHighlights(true);
    const container = mdContainerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => syncMarkdownHighlights(false));
    ro.observe(container);
    return () => ro.disconnect();
  }, [isMarkdownPreviewActive, mdFindState.count, syncMarkdownHighlights, text, viewerFindOpen, viewerFindOptions, viewerFindQuery]);

  const activeViewerFindCount = mdFindState.count;
  const activeViewerFindError = mdFindState.error;

  const stepViewerFindMatch = useCallback(
    (delta: 1 | -1) => {
      if (activeViewerFindCount === 0) return;
      setViewerFindIdx((prev) => (prev + delta + activeViewerFindCount) % activeViewerFindCount);
    },
    [activeViewerFindCount],
  );

  const handleCloseViewerFind = useCallback(() => {
    setViewerFindOpen(false);
  }, []);

  const supportsViewerFindRef = useRef(supportsViewerFind);
  supportsViewerFindRef.current = supportsViewerFind;
  const stepViewerFindMatchRef = useRef(stepViewerFindMatch);
  stepViewerFindMatchRef.current = stepViewerFindMatch;
  const handleCloseViewerFindRef = useRef(handleCloseViewerFind);
  handleCloseViewerFindRef.current = handleCloseViewerFind;

  // Listen to unified PANE_FIND_EVENT when file editor or Markdown preview is active/visible.
  useEffect(() => {
    const onPaneFind = (ev: Event) => {
      const detail = (ev as CustomEvent<PaneFindEventDetail>).detail;
      if (!detail) return;
      if (!supportsViewerFindRef.current) return;
      if (!isPaneElementActive(viewerRootRef.current)) return;
      if (editingStateRef.current) {
        if (detail.action === "open") {
          editorRef.current?.openFind(detail.seedQuery);
        }
        return;
      }
      if (detail.action === "open") {
        if (detail.seedQuery) setViewerFindQuery(detail.seedQuery);
        setViewerFindOpen(true);
        setViewerFindFocusSeq((n) => n + 1);
      } else if (detail.action === "next") {
        if (viewerFindOpenRef.current) stepViewerFindMatchRef.current(1);
      } else if (detail.action === "prev") {
        if (viewerFindOpenRef.current) stepViewerFindMatchRef.current(-1);
      } else if (detail.action === "close") {
        if (viewerFindOpenRef.current) handleCloseViewerFindRef.current();
      }
    };
    window.addEventListener(PANE_FIND_EVENT, onPaneFind);
    return () => window.removeEventListener(PANE_FIND_EVENT, onPaneFind);
  }, []);

  const showTextTruncationNotice =
    !editing &&
    shouldShowTextTruncationNotice({
      isBinary: Boolean(data?.binary),
      isHtmlPreviewWithUrl: Boolean(preview && isHtml && activeHtmlUrl),
      cappedBySafetyCeiling: Boolean(loadWarning?.cappedBySafetyCeiling),
      stalled: Boolean(loadWarning?.stalled),
      partialError: Boolean(loadWarning?.partialErrorMessage),
    });

  const renderLoadingProgress = (fallbackLabel = "读取中…") => {
    const routeBadge = formatPreviewRouteBadge(previewRoute);
    if (!loadProgress || loadProgress.totalBytes <= 0) {
      return (
        <div className="faint" data-testid="file-loading-progress" style={{ padding: 16, display: "flex", alignItems: "center", gap: 8 }}>
          <span>{fallbackLabel}</span>
          {routeBadge ? <span className="pk-pv-badge" data-testid="file-loading-route-badge">{routeBadge}</span> : null}
        </div>
      );
    }
    const loaded = Math.min(loadProgress.loadedBytes, loadProgress.totalBytes);
    const pct = Math.max(0, Math.min(100, Math.round((loaded / loadProgress.totalBytes) * 100)));
    return (
      <div data-testid="file-loading-progress" style={{ padding: 16, display: "flex", flexDirection: "column", gap: 8, maxWidth: 360 }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, fontSize: 12 }}>
          <span className="faint" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span>读取中… {pct}%</span>
            {routeBadge ? <span className="pk-pv-badge" data-testid="file-loading-route-badge">{routeBadge}</span> : null}
          </span>
          <span className="faint mono num">{formatFileBytes(loaded)} / {formatFileBytes(loadProgress.totalBytes)}</span>
        </div>
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          style={{
            width: "100%",
            height: 4,
            borderRadius: 999,
            overflow: "hidden",
            background: "var(--surface-3)",
            border: "1px solid var(--divider)",
          }}
        >
          <div
            style={{
              width: `${pct}%`,
              height: "100%",
              borderRadius: 999,
              background: "var(--accent-text)",
              transition: "width 120ms ease-out",
            }}
          />
        </div>
      </div>
    );
  };

  return (
    <div ref={viewerRootRef} className="viewer">
      {!embedded ? (
        <div className="viewer-head">
          <span className="mono truncate grow" title={tab.absPath || tab.path}>{tab.path}</span>
          {editing && dirty ? (
            <span className="file-head-dirty-pill">
              <span className="file-head-dirty-dot" aria-hidden="true" />
              <span>未保存</span>
            </span>
          ) : null}
          {!editing && fileSize != null ? (
            <span className="faint num">
              {formatFileBytes(fileSize)}
            </span>
          ) : null}
          {canPreviewText ? (
            <div className="segmented">
              <button type="button" className={!editing && preview ? "active" : ""} onClick={() => requestPreviewMode(true)}>{previewLabel}</button>
              {!canEdit ? (
                <button type="button" className={!editing && !preview ? "active" : ""} onClick={() => requestPreviewMode(false)}>源码</button>
              ) : null}
              {canEdit ? (
                <button
                  type="button"
                  className={editing ? "active" : ""}
                  onPointerEnter={() => void prewarmMonacoEngine()}
                  onFocus={() => void prewarmMonacoEngine()}
                  onClick={() => { if (!editing) startEdit(); }}
                >
                  编辑
                </button>
              ) : null}
            </div>
          ) : editability.canEdit && !editing ? (
            <PocketButton
              size="sm"
              variant="soft"
              onPointerEnter={() => void prewarmMonacoEngine()}
              onFocus={() => void prewarmMonacoEngine()}
              onClick={startEdit}
              title="在线编辑该文件"
            >
              <Pencil size={12} />
              <span>编辑</span>
            </PocketButton>
          ) : null}
          {resolvedReadOnlyReason ? (
            <button
              type="button"
              className="file-head-readonly-pill"
              data-testid="file-readonly-badge"
              title={`只读：${resolvedReadOnlyReason}`}
              aria-label={`只读：${resolvedReadOnlyReason}`}
              onClick={() => toast(`只读：${resolvedReadOnlyReason}`)}
            >
              <Lock size={11} aria-hidden="true" />
              <span>只读</span>
            </button>
          ) : null}
          {editing ? (
            <>
              {dirty ? (
                <PocketButton
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={cancelEdit}
                  data-testid="file-discard-btn"
                >
                  <X size={12} />
                  <span>放弃修改</span>
                </PocketButton>
              ) : null}
              <PocketButton
                size="sm"
                variant="primary"
                disabled={saving || !dirty}
                onClick={() => void saveEdit(false)}
                title={`保存（${platform === "macos" ? "⌘S" : "Ctrl+S"}）`}
                data-testid="file-save-btn"
              >
                <Save size={12} />
                <span>{saving ? "保存中…" : "保存"}</span>
              </PocketButton>
            </>
          ) : null}
          {canRevealLocal ? (
            <>
              <button
                type="button"
                className="side-icon-btn"
                aria-label="用内置浏览器打开"
                title="用内置浏览器打开"
                onClick={handleOpenBuiltinBrowserLocal}
              >
                <Globe size={14} />
              </button>
              <button
                type="button"
                className="side-icon-btn"
                aria-label="用系统默认应用打开"
                title="用系统默认应用打开"
                onClick={handleOpenDefaultLocal}
              >
                <ExternalLink size={14} />
              </button>
              <button
                type="button"
                className="side-icon-btn"
                aria-label={revealShort}
                title={`${revealLabel}（${localTarget.path}）`}
                onClick={handleRevealLocal}
              >
                <FolderOpen size={14} />
              </button>
            </>
          ) : effectiveRemoteDeviceId ? (
            <>
              {isHtml && activeHtmlUrl ? (
                <button
                  type="button"
                  className="side-icon-btn"
                  aria-label="用内置浏览器打开"
                  title="用内置浏览器打开"
                  onClick={() => openWebTab(activeHtmlUrl, tab.title, { spaceKey: shellStore.get().selectedSpace })}
                >
                  <Globe size={14} />
                </button>
              ) : null}
              <button
                type="button"
                className="side-icon-btn"
                aria-label="下载到本地"
                title="下载到本地"
                onClick={handleDownloadRemote}
              >
                <Download size={14} />
              </button>
            </>
          ) : null}
          <button
            type="button"
            className="side-icon-btn"
            aria-label="复制路径"
            title="复制路径"
            onClick={async () => {
              const ok = await copyToClipboard(tab.absPath || tab.path);
              toast(ok ? "路径已复制" : "复制失败", !ok);
            }}
          >
            <Copy size={14} />
          </button>
        </div>
      ) : null}
      {isMarkdownPreviewActive && viewerFindOpen ? (
        <div
          style={{
            flex: "none",
            display: "flex",
            justifyContent: "flex-end",
            padding: "6px 12px",
            borderBottom: "1px solid var(--divider)",
            background: "var(--surface-2)",
          }}
        >
          <PaneFindBar
            open={viewerFindOpen}
            query={viewerFindQuery}
            onQueryChange={setViewerFindQuery}
            options={viewerFindOptions}
            onOptionsChange={setViewerFindOptions}
            matchCount={activeViewerFindCount}
            activeIndex={viewerFindIdx}
            error={activeViewerFindError}
            onNext={() => stepViewerFindMatch(1)}
            onPrev={() => stepViewerFindMatch(-1)}
            onClose={handleCloseViewerFind}
            placeholder="在 Markdown 中查找…"
            focusSeq={viewerFindFocusSeq}
          />
        </div>
      ) : null}
      <div className={`viewer-body${editing ? " is-editing" : isFullFrameBody || isVirtualizedCodeBody ? " is-frame" : ""}`}>
        {error ? (
          <div className="inline-alert" data-testid="file-viewer-error-banner" style={{ margin: 16, display: "flex", flexDirection: "column", gap: 10, alignItems: "flex-start" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span>{error}</span>
              {formatPreviewRouteBadge(previewRoute) ? (
                <span className="pk-pv-badge" data-testid="file-viewer-route-badge">{formatPreviewRouteBadge(previewRoute)}</span>
              ) : null}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              <PocketButton
                size="sm"
                variant="soft"
                onClick={() => {
                  loadedInfoRef.current = null;
                  setError(null);
                  setStreamError(false);
                  setRetryRev((v) => v + 1);
                }}
              >
                <RotateCw size={12} />
                <span>重试</span>
              </PocketButton>
              {agentKey ? (
                <PocketButton
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const baseName = (tab.title || tab.path).split(/[\\/]/).filter(Boolean).pop() || tab.path;
                    if (typeof window !== "undefined") {
                      window.dispatchEvent(
                        new CustomEvent(FILE_TREE_SEARCH_EVENT, {
                          detail: { agentKey, query: baseName, mode: "files" },
                        }),
                      );
                    }
                    toast(`已在工作区搜索「${baseName}」`);
                  }}
                >
                  <FileSearch size={12} />
                  <span>在工作区搜索同名文件</span>
                </PocketButton>
              ) : null}
              {canRevealLocal ? (
                <PocketButton
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    const rawTarget = tab.absPath || tab.path;
                    const norm = rawTarget.replace(/\\/g, "/").replace(/\/+$/, "");
                    const slash = norm.lastIndexOf("/");
                    const parentPath = slash > 0 ? norm.slice(0, slash) : agentCwd || rawTarget;
                    void revealLocalFile({
                      path: parentPath,
                      absPath: parentPath.startsWith("/") ? parentPath : undefined,
                      agentCwd: agent?.cwd,
                    }).catch((e: Error) => toast(e.message || "打开所在目录失败", true));
                  }}
                >
                  <FolderOpen size={12} />
                  <span>打开所在目录</span>
                </PocketButton>
              ) : null}
            </div>
          </div>
        ) : data?.kind === "dir" ? (
          <div
            data-testid="file-viewer-dir-view"
            style={{
              padding: 16,
              display: "flex",
              flexDirection: "column",
              gap: 12,
              minWidth: 0,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                flexWrap: "wrap",
                paddingBottom: 10,
                borderBottom: "1px solid var(--divider)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                <FolderOpen size={16} style={{ color: "var(--primary)", flexShrink: 0 }} />
                <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                  <span style={{ fontWeight: 600 }} className="truncate">
                    {tab.title || data.path || "目录"}
                  </span>
                  <span className="mono faint truncate" style={{ fontSize: 11 }}>
                    {data.resolvedPath || data.path || tab.path} · {data.entries?.length ?? 0}
                    {data.truncated ? "+" : ""} 项
                  </span>
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                {canRevealLocal ? (
                  <PocketButton size="sm" variant="soft" onClick={handleOpenDefaultLocal}>
                    <FolderOpen size={12} />
                    <span>{revealLabel}</span>
                  </PocketButton>
                ) : null}
                {agentKey ? (
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      if (typeof window !== "undefined") {
                        window.dispatchEvent(
                          new CustomEvent(FILE_TREE_REVEAL_EVENT, {
                            detail: { agentKey, path: data.path || tab.path },
                          }),
                        );
                      }
                      toast("已在文件树中定位目录");
                    }}
                  >
                    <Search size={12} />
                    <span>在文件树中定位</span>
                  </PocketButton>
                ) : null}
              </div>
            </div>
            {!(data.entries?.length) ? (
              <div className="faint" style={{ padding: "12px 4px" }}>空目录</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                {data.entries.map((entry) => {
                  const isEntryDir = entry.kind === "dir";
                  const baseDirAbs = (data.resolvedPath || tab.absPath || "").replace(/[\\/]+$/, "");
                  const nextAbs = baseDirAbs ? `${baseDirAbs}/${entry.name}` : undefined;
                  return (
                    <div
                      key={entry.path}
                      role="button"
                      tabIndex={0}
                      className="tree-row"
                      style={{
                        padding: "6px 10px",
                        borderRadius: 8,
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        minWidth: 0,
                      }}
                      onClick={() => {
                        if (entry.kind === "link") {
                          toast("这是指向外部的符号链接，无法直接打开", true);
                          return;
                        }
                        openFileTab(agentKey || "local", entry.path, entry.name, {
                          absPath: nextAbs,
                          spaceKey: shellStore.get().selectedSpace,
                        });
                      }}
                      onKeyDown={(ev) => {
                        if (ev.key === "Enter" || ev.key === " ") {
                          ev.preventDefault();
                          if (entry.kind === "link") return;
                          openFileTab(agentKey || "local", entry.path, entry.name, {
                            absPath: nextAbs,
                            spaceKey: shellStore.get().selectedSpace,
                          });
                        }
                      }}
                    >
                      <FileTypeIcon name={entry.name} isDir={isEntryDir} size={15} />
                      <span className="truncate" style={{ flex: 1, fontWeight: isEntryDir ? 600 : 400 }}>
                        {entry.name}
                      </span>
                      {!isEntryDir && typeof entry.size === "number" ? (
                        <span className="mono faint" style={{ fontSize: 11, flexShrink: 0 }}>
                          {formatFileBytes(entry.size)}
                        </span>
                      ) : isEntryDir ? (
                        <ChevronRight size={13} style={{ color: "var(--faint)", flexShrink: 0 }} />
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : editing ? (
          <div
            className="viewer-editor-shell"
            onKeyDown={(ev) => {
              if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "s") {
                ev.preventDefault();
                ev.stopPropagation();
                if (dirty && !saving) void saveEdit(false);
              }
            }}
            onCopy={(ev) => {
              const ed = editorRef.current?.getEditor();
              const model = ed?.getModel();
              const sel = ed?.getSelection();
              if (!model || !sel || sel.isEmpty()) return;
              const selected = model.getValueInRange(sel);
              if (selected.length < LARGE_EDITOR_FAST_COPY_CHARS) return;
              const useNativeMacOffload = isTauri() && detectPlatform() === "macos";
              ev.preventDefault();
              if (useNativeMacOffload) {
                void copyToClipboard(selected).then((ok) => toast(ok ? "已复制选中源码" : "复制失败", !ok));
                return;
              }
              try {
                ev.clipboardData.setData("text/plain", selected);
              } catch {
                void copyToClipboard(selected);
              }
            }}
            onCut={(ev) => {
              const ed = editorRef.current?.getEditor();
              const model = ed?.getModel();
              const sel = ed?.getSelection();
              if (!ed || !model || !sel || sel.isEmpty()) return;
              const selected = model.getValueInRange(sel);
              if (selected.length < LARGE_EDITOR_FAST_COPY_CHARS) return;
              const useNativeMacOffload = isTauri() && detectPlatform() === "macos";
              ev.preventDefault();
              const applyDelete = () => {
                ed.executeEdits("pocket-large-cut", [{ range: sel, text: "", forceMoveMarkers: true }]);
              };
              if (useNativeMacOffload) {
                void copyToClipboard(selected).then((ok) => {
                  if (ok) applyDelete();
                  toast(ok ? "已剪切选中源码" : "剪切失败", !ok);
                });
                return;
              }
              try {
                ev.clipboardData.setData("text/plain", selected);
                applyDelete();
              } catch {
                void copyToClipboard(selected).then((ok) => {
                  if (ok) applyDelete();
                });
              }
            }}
          >
            <div className="viewer-editor-bar">
              <span className="viewer-editor-meta mono">
                {codeLang.toUpperCase()} · {draftLineCount} 行 · {formatFileBytes(draftByteSize)}
              </span>
              {!dirty ? (
                <span className="viewer-editor-clean-pill">
                  <Check size={11} />
                  <span>已同步</span>
                </span>
              ) : null}
              <button
                type="button"
                className="file-head-btn viewer-editor-copy-btn"
                data-testid="viewer-editor-copy-all"
                title="异步复制全部文件内容（大文件不卡顿）"
                onMouseDown={(ev) => {
                  // Keep editor focus & geometry completely stationary from mousedown through click.
                  ev.preventDefault();
                }}
                onClick={() => {
                  void copyToClipboard(draft).then((ok) => toast(ok ? "已复制全部源码" : "复制失败", !ok));
                }}
              >
                <Copy size={11.5} />
                <span>复制全文</span>
              </button>
              {isMd ? (
                <button
                  type="button"
                  className={`file-head-btn${mdSplitPreview ? " soft" : ""}`}
                  data-testid="md-split-preview-toggle"
                  aria-pressed={mdSplitPreview}
                  title="切换 Markdown 实时分屏预览"
                  onMouseDown={(ev) => ev.preventDefault()}
                  onClick={() => setMdSplitPreview((v) => !v)}
                >
                  <Columns2 size={11.5} />
                  <span>分屏预览</span>
                </button>
              ) : null}
              {editorAllSelected ? (
                <span className="viewer-editor-selected-pill" data-testid="viewer-editor-all-selected">
                  已全选
                </span>
              ) : null}
              <span className="viewer-editor-hint">
                {platform === "macos" ? "⌘S 保存 · ⌘F 查找 · ⌘D 多光标 · Ctrl+G 跳行 · F1 命令" : "Ctrl+S 保存 · Ctrl+F 查找 · Ctrl+D 多光标 · Ctrl+G 跳行 · F1 命令"}
              </span>
            </div>
            {agentDisconnected ? <DetachedFileRecoveryBanner sourceCwd={agentCwd} candidatesCount={sameRootCandidates.length} saving={saving} onExportLocalCopy={handleExportLocalCopy} onOpenRebindModal={() => setRebindOpen(true)} /> : null}
            <div
              className={isMd && mdSplitPreview ? "viewer-editor-split" : "viewer-editor-single"}
              data-testid={isMd && mdSplitPreview ? "md-split-preview-layout" : undefined}
            >
              <div className="viewer-editor-split-pane">
                <PocketMonacoEditor
                  ref={editorRef}
                  fileKey={codeViewerKey}
                  filePath={tab.path || tab.title}
                  codeLang={codeLang}
                  value={draft}
                  onChange={setDraft}
                  onSave={() => {
                    if (dirty && !saving) void saveEdit(false);
                  }}
                  onRequestExit={cancelEdit}
                  onAllSelectedChange={setEditorAllSelected}
                  onDocStatsChange={setEditorDocStats}
                  initialCursor={initialEditCursor}
                  autoFocus={editAutoFocusRef.current}
                  encoding={fileEncoding}
                  detectedEncoding={detectedEncoding}
                  bom={fileBom}
                  onReopenWithEncoding={handleReopenWithEncoding}
                  onSaveWithEncoding={handleSaveWithEncoding}
                  statusBarMenuMode="popover"
                  dirty={dirty}
                  saving={saving}
                  active={active}
                />
              </div>
              {isMd && mdSplitPreview ? (
                <div className="viewer-editor-split-preview viewer-md" data-testid="md-split-preview-pane">
                  <RemoteLinkScope visible={active} sessionScopeKey={tab.path} notify={toast} deviceId={isLocalOwner ? undefined : tab.deviceId ?? effectiveRemoteDeviceId ?? ""} agentKey={isLocalOwner ? undefined : agentKey}>
                  <RichMarkdown
                    text={draft}
                    variant="document"
                    basePath={tab.path}
                    resolveAssetUrl={resolveMarkdownAssetUrl}
                    loadRelativeAsset={loadMarkdownRelativeAsset}
                    onOpenFile={(target) => void openAgentFileTarget(agent, target)}
                  /></RemoteLinkScope>
                </div>
              ) : null}
            </div>
          </div>
        ) : effectiveMediaSrc && (isVideo || isVideoExt) ? (
          !active ? (
            <div className="faint" style={{ padding: 16 }}>后台标签已暂停视频解码以释放内存</div>
          ) : (
            <PocketVideoPlayer
              src={effectiveMediaSrc}
              title={tab.title}
              onError={
                (localStreamUrl || remoteDirectMedia) && isDirectStreamMedia
                  ? (code) => {
                      if (shouldFallbackFromLocalMediaError(code)) { setStreamError(true); return; }
                      if (code === 4 && effectiveMediaSrc) {
                        void probeLocalMediaHttpStatus(effectiveMediaSrc).then((httpStatus) => {
                          if (shouldFallbackFromLocalMediaError(code, { httpStatus })) {
                            logger.warn("files", "media.local.404.fallback", { path: tab.path, httpStatus });
                            setStreamError(true);
                          }
                        });
                      }
                    }
                  : undefined
              }
              extraActions={compactExternalAction}
            />
          )
        ) : effectiveMediaSrc && (isAudio || isAudioExt) ? (
          !active ? (
            <div className="faint" style={{ padding: 16 }}>后台标签已暂停音频解码以释放内存</div>
          ) : (
            <div className="viewer-media">
              <PocketAudioPlayer
                src={effectiveMediaSrc}
                title={tab.title}
                onError={
                  (localStreamUrl || remoteDirectMedia) && isDirectStreamMedia
                    ? (code) => {
                        if (shouldFallbackFromLocalMediaError(code)) { setStreamError(true); return; }
                        if (code === 4 && effectiveMediaSrc) {
                          void probeLocalMediaHttpStatus(effectiveMediaSrc).then((httpStatus) => {
                            if (shouldFallbackFromLocalMediaError(code, { httpStatus })) {
                              logger.warn("files", "media.local.404.fallback", { path: tab.path, httpStatus });
                              setStreamError(true);
                            }
                          });
                        }
                      }
                    : undefined
                }
                extraActions={compactExternalAction}
              />
            </div>
          )
        ) : effectiveMediaSrc && (isImage || isImageExt) ? (
          <PocketImageViewer
            src={effectiveMediaSrc}
            alt={tab.title}
            active={active}
            onLoadReady={() => previewTraceRef.current?.ready(previewRouteRef.current ?? (isLocalOwner ? "local-http" : "relay-stream"), { bytes: fileSize ?? null })}
            onError={() => {
              const rt = previewRouteRef.current ?? (isLocalOwner ? "local-http" : "relay-stream");
              if ((localStreamUrl || remoteDirectMedia) && isDirectStreamMedia) {
                previewTraceRef.current?.stage("fallback", rt, { reason: "decode_failed" });
                setStreamError(true);
              } else {
                previewTraceRef.current?.error(rt, "decode", new Error("image decode failed"), true, fileSize ?? null);
              }
            }}
            actions={compactExternalAction}
          />
        ) : !data && !fetchedBytes && !(preview && isHtml) ? (
          renderLoadingProgress("读取中…")
        ) : blobUrl && isPdf ? (
          <PocketPdfViewer url={blobUrl} pageCount={pdfPageCount} title={tab.title} active={active} actions={compactExternalAction} />
        ) : parsedSheet ? (
          <PocketDataGrid data={parsedSheet} actions={compactExternalAction} />
        ) : isRichDoc && (preview || !data?.text) && (parsedDoc || (isRtfExt && rtfDocData) || data?.previewHtml) ? (
          <RemoteLinkScope visible={active} sessionScopeKey={tab.path} notify={toast} deviceId={isLocalOwner ? undefined : tab.deviceId ?? effectiveRemoteDeviceId ?? ""} agentKey={isLocalOwner ? undefined : agentKey}>
          <PocketDocViewer
            doc={isRtfExt ? (rtfDocData ?? parsedDoc) : parsedDoc}
            previewHtml={data?.previewHtml}
            fileName={tab.title}
            formatLabel={
              isDocxExt ? "Word (.docx)" : isDocExt ? "Word (.doc)" : isOdtExt ? "OpenDocument (.odt)" : "RTF 文档"
            }
            actions={compactExternalAction}
          /></RemoteLinkScope>
        ) : isPresentation && parsedSlides ? (
          <PocketPptxViewer data={parsedSlides} actions={compactExternalAction} />
        ) : binaryParseErr && !data?.text ? (
          <div className="viewer-media">
            <div className="faint">无法直接解析该文件（{binaryParseErr}）。</div>
            {binaryActions}
          </div>
        ) : data?.base64 && data.mime?.startsWith("image/") ? (
          <PocketImageViewer
            src={`data:${data.mime};base64,${data.base64}`}
            alt={tab.title}
            actions={compactExternalAction}
          />
        ) : data?.binary && (isImage || isPdf || isAudio || isVideo || isSpreadsheet || isRichDoc || isPresentation) && data.truncated ? (
          <div className="viewer-media">
            <div className="faint">
              这个{isPdf ? " PDF " : isAudio || isVideo ? "音视频" : isSpreadsheet ? "表格" : isRichDoc || isPresentation ? "文档" : "图片"}文件超过预览大小上限，无法直接内联加载。
            </div>
            {binaryActions}
          </div>
        ) : data?.binary && !data.text ? (
          <div className="viewer-media">
            <div className="faint">这是二进制文件，没法按文字显示。</div>
            {binaryActions}
          </div>
        ) : preview && isMd ? (
          <div
            ref={mdContainerRef}
            className="viewer-md"
            tabIndex={-1}
            style={{ position: "relative" }}
            onKeyDown={(ev) => {
              const targetEl = ev.target as HTMLElement | null;
              if (targetEl && (targetEl.tagName === "INPUT" || targetEl.tagName === "TEXTAREA" || targetEl.isContentEditable)) {
                return;
              }
              const mod = ev.metaKey || ev.ctrlKey;
              if (mod && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === "a" && shouldUseLogicalEditorSelectAll(text)) {
                ev.preventDefault();
                ev.stopPropagation();
                void copyToClipboard(text).then((ok) =>
                  toast(ok ? "大型文档已直接复制完整 Markdown 原文（避免页面选区卡顿）" : "复制失败", !ok),
                );
              }
            }}
          >
            <RemoteLinkScope visible={active} sessionScopeKey={tab.path} notify={toast} deviceId={isLocalOwner ? undefined : tab.deviceId ?? effectiveRemoteDeviceId ?? ""} agentKey={isLocalOwner ? undefined : agentKey}>
            <RichMarkdown
              text={text}
              variant="document"
              basePath={tab.path}
              resolveAssetUrl={resolveMarkdownAssetUrl}
              loadRelativeAsset={loadMarkdownRelativeAsset}
              onOpenFile={(target) => void openAgentFileTarget(agent, target)}
            /></RemoteLinkScope>
            {viewerFindOpen && mdHighlightRects.length > 0 ? (
              <div
                aria-hidden="true"
                data-testid="md-find-highlights"
                style={{
                  position: "absolute",
                  inset: 0,
                  pointerEvents: "none",
                  zIndex: 2,
                }}
              >
                {mdHighlightRects.map((r, i) => (
                  <span
                    key={i}
                    style={{
                      position: "absolute",
                      left: r.left,
                      top: r.top,
                      width: r.width,
                      height: r.height,
                      borderRadius: 3,
                      background: r.active
                        ? "color-mix(in srgb, var(--syn-tag) 34%, var(--warn-soft))"
                        : "color-mix(in srgb, var(--warn-text) 24%, transparent)",
                      boxShadow: r.active
                        ? "inset 0 0 0 1.5px var(--syn-tag)"
                        : "inset 0 0 0 1px color-mix(in srgb, var(--warn-text) 42%, transparent)",
                    }}
                  />
                ))}
              </div>
            ) : null}
          </div>
        ) : preview && isSvg ? (
          <PocketImageViewer
            src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`}
            alt={tab.title}
            actions={compactExternalAction}
          />
        ) : preview && isHtml ? (
          (() => {
            const htmlDecision = resolveInlineHtmlPreviewDecision({
              isHtml,
              preview,
              isTabActive: active,
              byteSize: effectiveHtmlByteSize,
              forceInline: Boolean(htmlKey && forceInlineHtmlKey === htmlKey),
            });
            if (!active) {
              return <div className="faint" style={{ padding: 16 }}>后台标签已暂停 HTML 内联渲染以释放内存</div>;
            }
            if (!activeHtml) {
              return renderLoadingProgress("读取中…");
            }
            const relativeAssetsHintBar = activeHtml.hasStreamedRelativeAssets ? (
              <div className="viewer-html-web-hint" data-testid="html-relative-assets-hint">
                <span className="viewer-html-web-hint-text">
                  此大体积 HTML 引用了本地相对资源，跨机流式预览仅加载主文件；如需完整样式与图片请下载到本地或用局域网直连查看
                </span>
                {effectiveRemoteDeviceId ? (
                  <button
                    type="button"
                    className="file-head-btn"
                    data-testid="html-relative-assets-download-btn"
                    onClick={handleDownloadRemote}
                  >
                    <Download size={12} aria-hidden="true" />
                    <span>下载</span>
                  </button>
                ) : null}
              </div>
            ) : null;
            const useIsolatedNative = shouldUseIsolatedNativeHtmlPreview({
              browserSupported: native.browserSupported(),
              previewUrl: effectiveIsolatedHtmlUrl,
              htmlDecision,
              forceInline: Boolean(htmlKey && forceInlineHtmlKey === htmlKey),
              complexity: htmlComplexity,
            });
            if (useIsolatedNative && effectiveIsolatedHtmlUrl) {
              const isolatedStage = (
                <IsolatedHtmlPreviewStage
                  surfaceId={formatIsolatedHtmlSurfaceId(
                    isolatedPreviewInstanceId,
                    tab.deviceId ?? "local",
                    tab.absPath ?? tab.path,
                  )}
                  url={`${effectiveIsolatedHtmlUrl}${effectiveIsolatedHtmlUrl.includes("#") ? "" : `#r${saveRev}`}`}
                  title={tab.title || tab.path}
                  byteSize={htmlDecision.byteSize}
                  active={active}
                  hidden={windowHidden}
                  onViewSource={() => requestPreviewMode(false)}
                  onOpenExternal={canRevealLocal ? handleOpenDefaultLocal : undefined}
                  onReady={() => previewTraceRef.current?.ready("local-ipc", { bytes: htmlDecision.byteSize ?? null })}
                  onError={(err) => previewTraceRef.current?.error("local-ipc", "render", err, false, htmlDecision.byteSize ?? null)}
                />
              );
              return relativeAssetsHintBar ? (
                <div className="viewer-html-web-wrap">
                  {relativeAssetsHintBar}
                  {isolatedStage}
                </div>
              ) : isolatedStage;
            }
            if (pendingMemHtmlUpgrade) {
              return <div className="faint" style={{ padding: 16 }}>正在准备独立进程预览…</div>;
            }
            if (htmlDecision.mode === "heavy-guard" && (activeHtmlUrl || resolvedHtmlSrcDoc)) {
              const canOpenIsolated = Boolean(canRevealLocal || (activeHtmlUrl && native.browserSupported()));
              const heavyGuardNode = (
                <div className="viewer-html-safe-guard" data-testid="html-heavy-safe-preview-card">
                  <div className="viewer-html-safe-card">
                    <div className="viewer-html-safe-head">
                      <span className="viewer-html-safe-icon"><Globe size={18} /></span>
                      <div className="viewer-html-safe-titles">
                        <div className="viewer-html-safe-title">{tab.title || tab.path}</div>
                        <div className="viewer-html-safe-meta mono">
                          {htmlDecision.byteSize !== null ? formatFileBytes(htmlDecision.byteSize) : "大型 HTML"} · 独立进程安全预览保护
                        </div>
                      </div>
                    </div>
                    <p className="viewer-html-safe-desc">
                      该 HTML 文件体积较大（可能内嵌多张高清截图或复杂图层），直接在主窗口内联渲染会占用主界面线程。使用独立进程浏览器打开可保持主界面全程零卡顿。
                    </p>
                    <div className="viewer-html-safe-actions">
                      {canOpenIsolated ? (
                        <PocketButton
                          size="sm"
                          variant="primary"
                          data-testid="html-heavy-open-isolated-btn"
                          onClick={() => {
                            if (canRevealLocal) {
                              handleOpenBuiltinBrowserLocal();
                            } else if (activeHtmlUrl) {
                              openWebTab(activeHtmlUrl, tab.title, { spaceKey: shellStore.get().selectedSpace });
                            }
                          }}
                        >
                          <Globe size={13} />
                          <span>在独立进程浏览器打开</span>
                        </PocketButton>
                      ) : null}
                      {canRevealLocal ? (
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid="html-heavy-open-system-btn"
                          onClick={handleOpenDefaultLocal}
                        >
                          <ExternalLink size={13} />
                          <span>用系统默认浏览器打开</span>
                        </PocketButton>
                      ) : effectiveRemoteDeviceId ? (
                        <PocketButton
                          size="sm"
                          variant="soft"
                          data-testid="html-heavy-download-btn"
                          onClick={handleDownloadRemote}
                        >
                          <Download size={13} />
                          <span>下载到本地打开</span>
                        </PocketButton>
                      ) : null}
                      <PocketButton
                        size="sm"
                        variant="ghost"
                        data-testid="html-heavy-view-source-btn"
                        onClick={() => requestPreviewMode(false)}
                      >
                        <span>查看折叠源码</span>
                      </PocketButton>
                      {htmlDecision.allowForceInline ? (
                        <PocketButton
                          size="sm"
                          variant="ghost"
                          data-testid="html-heavy-force-inline-btn"
                          onClick={() => setForceInlineHtmlKey(htmlKey)}
                        >
                          <span>仍在此处内联预览</span>
                        </PocketButton>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
              return relativeAssetsHintBar ? (
                <div className="viewer-html-web-wrap">
                  {relativeAssetsHintBar}
                  {heavyGuardNode}
                </div>
              ) : heavyGuardNode;
            }
            const showWebHeavyHint = Boolean(!native.browserSupported() && htmlComplexity?.isHeavy);
            const webHeavyHintBar = showWebHeavyHint ? (
              <div className="viewer-html-web-hint" data-testid="html-web-heavy-hint">
                <span className="viewer-html-web-hint-text">
                  复杂页面已启用隔离渲染，如觉卡顿可在新标签页打开
                </span>
                <button
                  type="button"
                  className="file-head-btn"
                  data-testid="html-web-open-new-tab-btn"
                  onClick={handleOpenWebHtmlNewTab}
                >
                  <ExternalLink size={12} aria-hidden="true" />
                  <span>新标签页打开</span>
                </button>
              </div>
            ) : null;
            if (activeHtmlUrl) {
              const frame = (
                <iframe
                  key={`${activeHtmlUrl}#r${saveRev}`}
                  sandbox={activeHtmlUrl.startsWith("blob:") ? "allow-scripts" : "allow-scripts allow-same-origin"}
                  src={activeHtmlUrl}
                  className="viewer-html-frame"
                  title={tab.title}
                  onError={p2pStreamUrl && activeHtmlUrl === p2pStreamUrl ? () => setStreamError(true) : undefined}
                />
              );
              return relativeAssetsHintBar || webHeavyHintBar ? (
                <div className="viewer-html-web-wrap">
                  {relativeAssetsHintBar}
                  {webHeavyHintBar}
                  {frame}
                </div>
              ) : frame;
            }
            if (resolvedHtmlSrcDoc) {
              const frame = (
                <iframe
                  sandbox="allow-scripts"
                  srcDoc={resolvedHtmlSrcDoc}
                  className="viewer-html-frame"
                  title={tab.title}
                />
              );
              return relativeAssetsHintBar || webHeavyHintBar ? (
                <div className="viewer-html-web-wrap">
                  {relativeAssetsHintBar}
                  {webHeavyHintBar}
                  {frame}
                </div>
              ) : frame;
            }
            return (
              <div
                data-testid="html-preview-fallback-panel"
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                  alignItems: "flex-start",
                  padding: 16,
                }}
              >
                <div className="faint" style={{ lineHeight: 1.5 }}>
                  {activeHtml.message || "预览失败，请查看源码"}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                  {canRevealLocal ? (
                    <>
                      <PocketButton size="sm" variant="soft" onClick={handleOpenBuiltinBrowserLocal}>
                        <Globe size={13} />
                        <span>用内置浏览器打开</span>
                      </PocketButton>
                      <PocketButton size="sm" variant="soft" onClick={handleOpenDefaultLocal}>
                        <ExternalLink size={13} />
                        <span>用系统默认应用打开</span>
                      </PocketButton>
                      <PocketButton size="sm" variant="ghost" onClick={handleRevealLocal}>
                        <FolderOpen size={13} />
                        <span>{revealLabel}</span>
                      </PocketButton>
                    </>
                  ) : effectiveRemoteDeviceId ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      data-testid="html-fallback-download-btn"
                      onClick={handleDownloadRemote}
                    >
                      <Download size={13} />
                      <span>下载到本地</span>
                    </PocketButton>
                  ) : !native.available() && tab.absPath ? (
                    <PocketButton
                      size="sm"
                      variant="soft"
                      onClick={() => void openExternalUrl(toFileUrl(tab.absPath!))}
                    >
                      <ExternalLink size={13} />
                      <span>用系统默认应用打开</span>
                    </PocketButton>
                  ) : null}
                  <PocketButton
                    size="sm"
                    variant="ghost"
                    data-testid="html-fallback-view-source-btn"
                    onClick={() => requestPreviewMode(false)}
                  >
                    <FileText size={13} />
                    <span>查看源码</span>
                  </PocketButton>
                  {effectiveRemoteDeviceId ? (
                    <PocketButton
                      size="sm"
                      variant="ghost"
                      data-testid="html-fallback-retry-btn"
                      onClick={() => {
                        setFetchedSize(null);
                        setStreamError(false);
                        setRetryRev((v) => v + 1);
                      }}
                    >
                      <RotateCw size={12} />
                      <span>重试</span>
                    </PocketButton>
                  ) : null}
                </div>
              </div>
            );
          })()
        ) : preview && isTextTable && textTableData ? (
          <PocketDataGrid data={textTableData} actions={compactExternalAction} />
        ) : (
          <VirtualizedCodeViewer
            fileKey={codeViewerKey}
            filePath={tab.path || tab.title}
            lines={codeLines}
            codeLang={codeLang}
            tokenizedLines={renderRichCodeLines ? tokenizedCodeLines : undefined}
            highlightStartLine={hlStart}
            highlightEndLine={hlEnd}
            onDoubleClickLine={canEdit ? handleDoubleClickCodeLine : undefined}
            readOnlyReason={resolvedReadOnlyReason}
            onQuoteToChat={agentKey || ownerKey ? (q) => { appendComposerDraftText((agentKey || ownerKey)!, q.payload); toast(`已引用 ${q.ref} 到对话输入框`); } : undefined}
          />
        )}
        {showTextTruncationNotice ? (
          <div className="viewer-more">
            <span className="faint">
              {loadWarning?.cappedBySafetyCeiling
                ? `文件超过 ${Math.round(FILE_FULL_LOAD_MAX_BYTES / (1024 * 1024))} MB 内联上限，已展示前 ${Math.round((data?.bytes ?? 0) / 1024)} KB`
                : loadWarning?.partialErrorMessage
                  ? `读取中断（${loadWarning.partialErrorMessage}），已展示前 ${Math.round((data?.bytes ?? 0) / 1024)} KB`
                  : `读取未完整结束，已展示前 ${Math.round((data?.bytes ?? 0) / 1024)} KB`}
            </span>
            {compactExternalAction}
          </div>
        ) : null}
      </div>
      <PocketModal
        open={conflictOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !saving && !reloadingConflict) {
            pendingConflictEncodingRef.current = null;
            pendingConflictRebindAgentRef.current = null;
            setConflictOpen(false);
          }
        }}
        title="文件已被外部修改"
        subtitle="在你编辑期间，磁盘上的文件已被 Agent 或其他程序更新。请选择重新加载最新内容，或使用当前内容强制覆盖保存。"
        width={460}
      >
        <div className="file-delete-target">
          <span className="file-delete-target-icon">
            <AlertTriangle size={16} />
          </span>
          <div className="file-delete-target-meta">
            <div className="file-delete-target-name truncate">{tab.title || tab.path}</div>
            <div className="file-delete-target-path mono">{editability.writePath || tab.path}</div>
          </div>
        </div>
        <div className="file-modal-actions">
          <PocketButton
            variant="ghost"
            disabled={saving || reloadingConflict}
            onClick={() => {
              pendingConflictEncodingRef.current = null;
              pendingConflictRebindAgentRef.current = null;
              setConflictOpen(false);
            }}
          >
            取消
          </PocketButton>
          <PocketButton variant="soft" disabled={saving || reloadingConflict} onClick={() => void reloadLatestFromConflict()}>
            <RotateCw size={13} />
            <span>{reloadingConflict ? "重新加载中…" : "重新加载最新内容"}</span>
          </PocketButton>
          <PocketButton
            variant="danger"
            disabled={saving || reloadingConflict}
            data-testid="conflict-force-save-btn"
            onClick={() => void saveEdit(true, pendingConflictEncodingRef.current ?? undefined, pendingConflictRebindAgentRef.current ?? undefined)}
          >
            <Save size={13} />
            <span>{saving ? "覆盖保存中…" : "强制覆盖保存"}</span>
          </PocketButton>
        </div>
      </PocketModal>
      <DetachedFileRebindModal open={rebindOpen} onOpenChange={setRebindOpen} hostLabel={hostLabel} sourceCwd={agentCwd} writePath={editability.writePath || tab.path} fileTitle={tab.title || tab.path} candidates={sameRootCandidates} saving={saving} onExportLocalCopy={handleExportLocalCopy} onConfirmRebindSave={(target) => { void saveEdit(false, undefined, target); }} />
      <PocketModal
        open={discardOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            pendingExitPreviewRef.current = null;
            setDiscardOpen(false);
          }
        }}
        title="放弃未保存的修改？"
        subtitle="当前文件包含尚未保存的改动，放弃修改将丢弃这些未保存的更改。"
        width={420}
      >
        <div className="file-modal-actions">
          <PocketButton
            variant="ghost"
            onClick={() => {
              pendingExitPreviewRef.current = null;
              setDiscardOpen(false);
            }}
          >
            继续编辑
          </PocketButton>
          <PocketButton variant="danger" onClick={commitDiscardExit}>
            放弃修改
          </PocketButton>
        </div>
      </PocketModal>
      <PocketModal
        open={pendingReopenEncoding !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen && !reopeningEncoding) {
            setPendingReopenEncoding(null);
          }
        }}
        title={
          pendingReopenEncoding
            ? `通过 ${getFileEncodingMeta(pendingReopenEncoding).label} 重新打开？`
            : "重新打开文件？"
        }
        subtitle="当前文件包含尚未保存的修改，按新编码重新打开将丢弃这些未保存的更改。"
        width={440}
      >
        <div className="file-modal-actions">
          <PocketButton
            variant="ghost"
            disabled={reopeningEncoding}
            onClick={() => setPendingReopenEncoding(null)}
          >
            取消
          </PocketButton>
          <PocketButton
            variant="danger"
            disabled={reopeningEncoding || !pendingReopenEncoding}
            data-testid="encoding-reopen-confirm-btn"
            onClick={() => {
              if (pendingReopenEncoding) void performReopenWithEncoding(pendingReopenEncoding);
            }}
          >
            {reopeningEncoding ? "重新打开中…" : "确认重新打开"}
          </PocketButton>
        </div>
      </PocketModal>
    </div>
  );
}

// Web pane ----------------------------------------------------------------------

/** The page's host name, for preselecting it in the cookie import ("" for blank pages). */
function hostOf(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname : undefined;
  } catch {
    return undefined;
  }
}

const QUICK_LOCAL_URLS = [
  { label: "localhost:3000", url: "http://localhost:3000" },
  { label: "localhost:5173", url: "http://localhost:5173" },
  { label: "localhost:8080", url: "http://localhost:8080" },
  { label: "127.0.0.1:7420", url: "http://127.0.0.1:7420" },
];

function normalizeSearchEngine(engine: string): BrowserSearchEngine {
  if (engine === "google" || engine === "baidu" || engine === "duckduckgo" || engine === "bing") {
    return engine;
  }
  return "bing";
}

export function WebPane({
  tab,
  active,
  onChange,
  layoutKey,
  browserSpace,
  onOpenHub,
  onSplitBeside,
  onSelectSubTab,
  onAddSubTab,
  onOpenSubTabUrl,
  onCloseSubTab,
  onCloseSpace,
  onSendToAgent,
}: {
  tab: Pick<WebTab, "id" | "url">;
  active: boolean;
  /** Where URL and title changes go (the shell's tabs); the workbench's own tabs by default. */
  onChange?: (patch: { url?: string; title?: string }) => void;
  /** Layout version string to force re-measuring native WebView bounds across split resizes. */
  layoutKey?: string;
  /** Optional owning browser space metadata (for live AI status, sub-tabs & takeover bar). */
  browserSpace?: BrowserSpace;
  /** Optional global Browser Spaces Hub trigger (top-left toolbar icon). */
  onOpenHub?: () => void;
  /** Optional split-beside-agent trigger (toolbar button + more menu). */
  onSplitBeside?: () => void;
  /** Optional native space sub-tab handlers (renders 28px sub-tab strip when space has >= 2 pages). */
  onSelectSubTab?: (tabId: string, url: string, title: string) => void;
  onAddSubTab?: () => void;
  /** Opens a target=_blank / window.open URL inside a new sub-tab of the owning native browser space. */
  onOpenSubTabUrl?: (url: string) => void;
  onCloseSubTab?: (tabId: string) => void;
  /** Optional handler to delete/close the owning native browser space. */
  onCloseSpace?: () => void;
  /** Optional callback delivering formatted annotations/grab context/markup to the paired agent. */
  onSendToAgent?: (text: string, opts?: { imageDataUrl?: string }) => Promise<boolean> | boolean | void;
}) {
  const toast = useToast();
  const update = useCallback(
    (patch: { url?: string; title?: string }) =>
      onChange
        ? onChange(patch)
        : wb.set((s) => ({
            ...s,
            tabs: s.tabs.map((t) => (t.id === tab.id && t.kind === "web" ? { ...t, ...patch } : t)),
          })),
    [onChange, tab.id],
  );
  const cfg = useClientConfig();
  const engine = cfg.browser.searchEngine;
  const searchEngine = normalizeSearchEngine(engine);
  const aiBrowserEnabled = cfg.plugins.aiBrowser;
  const bState = useBrowserSpaces();
  const hidden = useWindowHidden();
  const overlays = overlayStore.use((s) => s.open);
  const rootRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const urlFormRef = useRef<HTMLFormElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const wasVisibleRef = useRef(false);
  const visGenRef = useRef(0);
  const loadedSnapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevGoodUrlRef = useRef<string | null>(
    /^https?:\/\//i.test(tab.url) && !isLegacyUaDowngradeUrl(tab.url) ? tab.url : null,
  );
  const downgradeAttemptRef = useRef(0);
  const [startQuery, setStartQuery] = useState("");
  const [pageTitle, setPageTitle] = useState(() => {
    const sub = browserSpace?.tabs.find((t) => t.id === tab.id);
    return sub?.title || "";
  });
  const [loading, setLoading] = useState(false);
  const [nativeOpenError, setNativeOpenError] = useState<string | null>(null);
  const openingRef = useRef(false);
  const reopenNowRef = useRef<(() => Promise<boolean>) | null>(null);
  const pendingScrollRestoreRef = useRef<{ scrollX: number; scrollY: number } | null>(null);
  const [stageRect, setStageRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const [deleteSpaceConfirmOpen, setDeleteSpaceConfirmOpen] = useState(false);
  const supported = native.browserSupported();
  const localPath = useMemo(() => parseLocalFileAddress(tab.url), [tab.url]);
  const isBlankStart = !localPath && (!tab.url || tab.url === "about:blank");
  const localTitle = localPath ? localPath.split(/[\\/]/).pop() || localPath : "";
  const platform = detectPlatform();
  const revealLabel = revealInFolderLabel(platform);
  const revealShort = revealInFolderShortLabel(platform);
  const canRevealLocalPath = native.available() && Boolean(localPath);
  const showAiBar = Boolean(
    aiBrowserEnabled &&
      browserSpace &&
      (browserSpace.kind === "ai" || browserSpace.ownership !== "user"),
  );
  const showSubTabs = Boolean(browserSpace && browserSpace.tabs.length >= 2 && onSelectSubTab);
  const currentUrlRef = useRef(tab.url);
  currentUrlRef.current = tab.url;
  const activeRef = useRef(active);
  activeRef.current = active;
  const onOpenSubTabUrlRef = useRef(onOpenSubTabUrl);
  onOpenSubTabUrlRef.current = onOpenSubTabUrl;
  const lastGeomKeyRef = useRef("");
  const displayHz = useDisplayRefreshRate();

  const openTabsForOmnibox = useMemo(
    () =>
      (browserSpace?.tabs ?? []).map((st) => ({
        tabId: st.id,
        url: st.url || "",
        title: st.title || st.label || st.url || "新标签页",
      })),
    [browserSpace?.tabs],
  );

  const navigateWeb = useCallback(
    (input: string) => {
      const trimmed = input.trim();
      if (!trimmed) return;
      const local = parseLocalFileAddress(trimmed);
      if (local) {
        const fileUrl = toFileUrl(local);
        const name = local.split(/[\\/]/).pop() || local;
        update({ url: fileUrl, title: name });
        if (supported) void native.browserSetVisible(tab.id, false);
        return;
      }
      const rawUrl = toUrl(trimmed, engine);
      const url = recoverLegacyUaDowngradeUrl(rawUrl) ?? rawUrl;
      if (/^https?:\/\//i.test(url)) {
        prevGoodUrlRef.current = url;
        downgradeAttemptRef.current = 0;
      }
      update({ url, title: url });
      if (supported) {
        if (opened.current) {
          void native.browserNavigate(tab.id, { url }).catch(() => {
            opened.current = false;
            void reopenNowRef.current?.();
          });
        } else {
          void reopenNowRef.current?.();
        }
      }
    },
    [engine, supported, tab.id, update],
  );

  const adapter = useMemo(
    () =>
      createNativeWebviewAdapter(tab.id, {
        ensureOpen: () => reopenNowRef.current?.() ?? Promise.resolve(false),
        onNavError: (err) => {
          const msg = err instanceof Error ? err.message : String(err ?? "页面操作失败");
          logger.warn("browser", "native adapter nav error", { id: tab.id, error: msg });
        },
      }),
    [tab.id],
  );

  const parity = useBrowserParityController({
    pageId: tab.id,
    currentUrl: tab.url,
    currentTitle: pageTitle || localTitle || tab.url,
    initialAddress: parseLocalFileAddress(tab.url) ?? (tab.url === "about:blank" ? "" : tab.url),
    searchEngine,
    openTabs: openTabsForOmnibox,
    adapter,
    active,
    disabled: !supported || Boolean(localPath) || isBlankStart,
    overlays,
    cachedPreviewDataUrl: browserSpace?.previewDataUrl ?? null,
    onNavigateUrl: (url) => navigateWeb(url),
    onSelectOpenTab: (targetTabId) => {
      const found = browserSpace?.tabs.find((st) => st.id === targetTabId);
      if (found) onSelectSubTab?.(found.id, found.url, found.title);
    },
    onSelectSubTabIndex: (oneBasedIndex) => {
      const target = browserSpace?.tabs[oneBasedIndex - 1];
      if (target) onSelectSubTab?.(target.id, target.url, target.title);
    },
    onSendToAgent,
    onToast: (msg, isError) => toast(msg, isError),
    rootRef,
    barRef,
    urlFormRef,
  });

  const parityRef = useRef(parity);
  parityRef.current = parity;
  const activeViewportPresetRef = useRef(parity.activeViewportPreset);
  activeViewportPresetRef.current = parity.activeViewportPreset;

  const go = useCallback(
    (input: string) => {
      const trimmed = input.trim();
      if (!trimmed) return;
      const local = parseLocalFileAddress(trimmed);
      if (local) {
        parity.setAddress(local);
        navigateWeb(local);
        return;
      }
      parity.submitAddress(trimmed);
    },
    [navigateWeb, parity],
  );

  useEffect(() => {
    const parsed = parseLocalFileAddress(tab.url);
    if (parsed) parityRef.current.setAddress(parsed);
    else if (tab.url === "about:blank") parityRef.current.setAddress("");
    else if (tab.url) parityRef.current.setAddress(tab.url);
  }, [tab.url]);

  const canCapture = useCallback(() => {
    const r = hostRef.current?.getBoundingClientRect();
    return activeRef.current && Boolean(r && r.width >= 64 && r.height >= 64);
  }, []);

  useEffect(
    () =>
      native.onBrowserEvent((e) => {
        if (e.id !== tab.id) return;
        if (e.kind === "url" && e.url) {
          const recovery = resolveDowngradeRecoveryAction({
            currentUrl: e.url,
            previousUrl: prevGoodUrlRef.current,
            attemptCount: downgradeAttemptRef.current,
            maxAttempts: 1,
          });
          if (recovery.action === "recover" && recovery.targetUrl) {
            downgradeAttemptRef.current = recovery.nextAttemptCount;
            parityRef.current.setAddress(recovery.targetUrl);
            if (supported) {
              void native.browserNavigate(tab.id, { url: recovery.targetUrl });
            }
            return;
          }
          if (/^https?:\/\//i.test(e.url) && !isLegacyUaDowngradeUrl(e.url)) {
            prevGoodUrlRef.current = e.url;
          }
          parityRef.current.setAddress(e.url);
          parityRef.current.clearLoadFailure();
          update({ url: e.url });
        }
        if (e.kind === "title" && e.title) {
          setPageTitle(e.title);
          update({ title: e.title });
        }
        if (e.kind === "loading") setLoading(true);
        if (e.kind === "hibernated") {
          opened.current = false;
          openingRef.current = false;
          setLoading(false);
          browserPanelHibernation.markHibernated(tab.id, "native_evicted");
          refreshBrowserPanelGovernanceSnapshot();
          if (activeRef.current) void reopenNowRef.current?.();
          return;
        }
        if (e.kind === "loaded") {
          setLoading(false);
          const loadedUrl = (e.url || currentUrlRef.current || "").trim();
          if (/^https?:\/\//i.test(loadedUrl) && !isLegacyUaDowngradeUrl(loadedUrl)) {
            prevGoodUrlRef.current = loadedUrl;
            downgradeAttemptRef.current = 0;
          }
          const restore = pendingScrollRestoreRef.current;
          if (restore && (restore.scrollX > 0 || restore.scrollY > 0)) {
            pendingScrollRestoreRef.current = null;
            void native.browserEval(tab.id, buildScrollRestoreScript(restore.scrollX, restore.scrollY)).catch(() => {});
          }
          parityRef.current.clearLoadFailure();
          parityRef.current.resyncGuestOverlays();
        }
        if (e.kind === "loaded" && supported) {
          const u = (e.url || currentUrlRef.current || "").trim();
          if (activeRef.current && canCapture() && u !== "about:blank" && /^https?:\/\//i.test(u)) {
            clearTimeout(loadedSnapTimerRef.current ?? undefined);
            loadedSnapTimerRef.current = setTimeout(() => {
              loadedSnapTimerRef.current = null;
              if (canCapture()) void captureNativeSpacePreview(tab.id);
            }, 450);
          }
        }
        if (e.kind === "new_window" && e.url) {
          if (onOpenSubTabUrlRef.current) {
            onOpenSubTabUrlRef.current(e.url);
          } else {
            navigateWeb(e.url);
          }
          return;
        }
        if (e.kind === "error") {
          setLoading(false);
          parityRef.current.reportLoadError({
            errorDescription: e.error || "页面加载失败",
            url: e.url || currentUrlRef.current || tab.url,
          });
        }
      }),
    [canCapture, navigateWeb, supported, tab.id, tab.url, update],
  );

  useEffect(() => installBrowserPanelMemoryPressureReaper(), []);
  useEffect(() => {
    browserPanelHibernation.markActive(tab.id, active);
    refreshBrowserPanelGovernanceSnapshot();
  }, [active, tab.id]);
  useEffect(() => {
    return () => {
      if (loadedSnapTimerRef.current) { clearTimeout(loadedSnapTimerRef.current); loadedSnapTimerRef.current = null; }
    };
  }, []);

  // The native webview follows its placeholder (respecting centered viewport presets) and shrinks automatically when docked Find/Annotation bars mount.
  useLayoutEffect(() => {
    if (!active) return;
    const el = hostRef.current;
    if (!el) return;
    const computeBounds = () => {
      const r = el.getBoundingClientRect();
      const stageW = Math.round(r.width);
      const stageH = Math.round(r.height);
      if (stageW >= 64 && stageH >= 64) {
        setStageRect((prev) =>
          prev && prev.width === stageW && prev.height === stageH
            ? prev
            : { x: 0, y: 0, width: stageW, height: stageH },
        );
      }
      const preset = activeViewportPresetRef.current;
      if (preset && stageW >= 64 && stageH >= 64) {
        const w = Math.max(120, Math.min(stageW, preset.width));
        const h = Math.max(120, Math.min(stageH, preset.height));
        const x = Math.round(r.left + Math.max(0, (r.width - w) / 2));
        const y = Math.round(r.top + Math.max(0, (r.height - h) / 2));
        return { x, y, width: w, height: h };
      }
      return { x: Math.round(r.left), y: Math.round(r.top), width: stageW, height: stageH };
    };
    const openNativeWithBounds = (bounds: { x: number; y: number; width: number; height: number }): Promise<boolean> => {
      if (!activeRef.current || bounds.width < 64 || bounds.height < 64 || openingRef.current) return Promise.resolve(false);
      openingRef.current = true; setNativeOpenError(null);
      const openUrl = recoverLegacyUaDowngradeUrl(currentUrlRef.current || tab.url) ?? (currentUrlRef.current || tab.url);
      const prevCtx = browserPanelHibernation.getRestoreContext(tab.id);
      if (prevCtx && (prevCtx.scrollX > 0 || prevCtx.scrollY > 0)) pendingScrollRestoreRef.current = { scrollX: prevCtx.scrollX, scrollY: prevCtx.scrollY };
      if (!activeRef.current || bounds.width < 64 || bounds.height < 64) return Promise.resolve(false);
      return native.browserOpen(tab.id, openUrl, bounds).then(() => {
        openingRef.current = false;
        if (!isStillReferenced(tab.id)) { void native.browserClose(tab.id).catch(() => {}); return false; }
        opened.current = true; setNativeOpenError(null);
        browserPanelHibernation.registerOrTouch({ id: tab.id, spaceId: browserSpace?.id, url: openUrl, active: activeRef.current, live: true });
        refreshBrowserPanelGovernanceSnapshot(); void enforceNativePanelSoftLimit(tab.id);
        if (native.cookieImportSupported()) void autoCookieSync.syncTarget({ target: "native", isLocalHost: true, trigger: "first-panel", reloadPanels: false, targetUrl: openUrl });
        return true;
      }).catch((e: unknown) => {
          openingRef.current = false;
          opened.current = false;
          const msg = e instanceof Error ? e.message : String(e ?? "无法打开内置浏览器页面");
          logger.warn("browser", "native panel open failed", { id: tab.id, error: msg });
          setNativeOpenError(msg || "无法打开内置浏览器页面");
          parityRef.current.reportLoadError({ errorDescription: msg || "无法打开内置浏览器页面", url: openUrl });
          return false;
        });
    };
    reopenNowRef.current = () => {
      const b = computeBounds();
      return b.width >= 64 && b.height >= 64 ? openNativeWithBounds(b) : Promise.resolve(false);
    };
    const initialBounds = computeBounds();
    if (active && supported && !localPath && !isBlankStart && !opened.current && initialBounds.width >= 64 && initialBounds.height >= 64) {
      void openNativeWithBounds(initialBounds);
    }
    let frame = 0;
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (!activeRef.current) return;
        const bounds = computeBounds();
        if (bounds.width < 64 || bounds.height < 64) return;
        if (supported && !localPath && !isBlankStart) {
          if (!opened.current && !openingRef.current && !nativeOpenError) {
            void openNativeWithBounds(bounds);
          } else if (opened.current && bounds.width >= 64 && bounds.height >= 64) {
            void native.browserSetBounds(tab.id, bounds);
          }
          const geomKey = `${bounds.width}x${bounds.height}:${parityRef.current.zoom}`;
          if (lastGeomKeyRef.current !== geomKey) {
            lastGeomKeyRef.current = geomKey;
            trackBrowserStageGeometry({
              engine: "native",
              stageWidth: bounds.width,
              stageHeight: bounds.height,
              frameWidth: bounds.width,
              frameHeight: bounds.height,
              viewportWidth: bounds.width,
              viewportHeight: bounds.height,
              dpr: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1,
              zoom: parityRef.current.zoom,
            });
          }
        }
      });
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(el);
    window.addEventListener("resize", sync);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", sync);
      cancelAnimationFrame(frame);
    };
  }, [active, isBlankStart, layoutKey, localPath, parity.viewportPresetId, showSubTabs, supported, tab.id, tab.url]);

  useEffect(() => {
    if (!supported) return;
    const shouldShow = active && !hidden && overlays === 0 && !localPath && !isBlankStart && !nativeOpenError && !parity.overlayBlocksNativeSurface;
    const gen = ++visGenRef.current;
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = shouldShow;
    if (shouldShow) {
      if (opened.current) void native.browserSetVisible(tab.id, true).catch(() => { opened.current = false; void reopenNowRef.current?.(); });
      else void reopenNowRef.current?.();
      return;
    }
    if (wasVisible && opened.current && !localPath && !isBlankStart) {
      // Hide WKWebView immediately whenever any modal/popover/menu/markup/comment-card/failure overlay is open.
      if (overlays > 0 || parity.overlayBlocksNativeSurface) {
        void native.browserSetVisible(tab.id, false);
        return;
      }
      if (!/^https?:\/\//i.test(currentUrlRef.current)) {
        void native.browserSetVisible(tab.id, false);
        return;
      }
      void Promise.race([
        captureNativeSpacePreview(tab.id),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 220)),
      ]).finally(() => {
        if (visGenRef.current === gen) {
          void native.browserSetVisible(tab.id, false);
        }
      });
      return;
    }
    void native.browserSetVisible(tab.id, false);
  }, [
    supported,
    tab.id,
    active,
    hidden,
    overlays,
    localPath,
    isBlankStart,
    parity.overlayBlocksNativeSurface,
  ]);

  useEffect(() => () => void native.browserSetVisible(tab.id, false), [tab.id]);

  useEffect(() => {
    if (!supported || !active || hidden || localPath || isBlankStart || !native.cookieImportSupported()) return;
    const coalescer = createBurstFocusCoalescer(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void autoCookieSync.syncTarget({ target: "native", isLocalHost: true, trigger: "focus", reloadPanels: false, targetUrl: currentUrlRef.current });
    });
    const onFocusRefresh = () => coalescer.trigger();
    window.addEventListener("focus", onFocusRefresh);
    document.addEventListener("visibilitychange", onFocusRefresh);
    return () => { coalescer.cancel(); window.removeEventListener("focus", onFocusRefresh); document.removeEventListener("visibilitychange", onFocusRefresh); };
  }, [active, hidden, isBlankStart, localPath, supported]);

  const toolsDisabled = !supported || Boolean(localPath) || isBlankStart;
  const canCopyOrOpenUrl = !isBlankStart || Boolean(parity.address.trim());

  const openCurrentExternal = () => {
    if (localPath && native.available()) {
      void openLocalFileDefault({ path: localPath }).catch((e: Error) =>
        toast(e.message || "无法用系统默认应用打开", true),
      );
    } else {
      void openExternalUrl(localPath ? toFileUrl(localPath) : toUrl(parity.address || tab.url, engine));
    }
  };

  return (
    <div ref={rootRef} tabIndex={-1} className="web-pane" style={{ display: active ? undefined : "none" }}>
      <BrowserParityToolbar
        barRef={barRef}
        urlFormRef={urlFormRef}
        historyBtnRef={parity.historyBtnRef}
        moreBtnRef={parity.moreBtnRef}
        className="web-toolbar"
        address={parity.address}
        zoom={parity.zoom}
        viewportPreset={parity.activeViewportPreset}
        annotationCount={parity.pageAnnotations.length}
        engineLabel={supported && !localPath && !isBlankStart ? "原生" : undefined}
        engineTitle={formatNativeEngineBadge(displayHz)}
        engineTone="native"
        grabActive={parity.grabState.status !== "idle" && parity.grabState.intent === "copy"}
        annotateActive={parity.grabState.status !== "idle" && parity.grabState.intent === "annotate"}
        markupActive={parity.markupOpen}
        findOpen={parity.findState.open}
        historyOpen={parity.historyPos !== null}
        moreOpen={parity.morePos !== null}
        canGoBack={!toolsDisabled}
        canGoForward={!toolsDisabled}
        navDisabled={toolsDisabled}
        toolsDisabled={toolsDisabled}
        loading={loading}
        currentHost={hostOf(tab.url)}
        showCookieImport
        collapsedStages={parity.collapsedStages}
        omniboxSuggestions={parity.omniboxSuggestions}
        urlSuggestionsOpen={parity.urlSuggestionsOpen}
        omniboxActiveIdx={parity.omniboxActiveIdx}
        onAddressFocus={() => {
          parity.setUrlFocused(true);
          parity.setOmniboxActiveIdx(0);
          if (!toolsDisabled) void parity.captureBackdropNow();
        }}
        onAddressBlur={() => {
          window.setTimeout(() => parity.setUrlFocused(false), 120);
        }}
        onAddressChange={(val) => {
          parity.setAddress(val);
          parity.setOmniboxActiveIdx(0);
        }}
        onSubmitAddress={(val) => go(val)}
        onOmniboxActiveIdxChange={(idx) => parity.setOmniboxActiveIdx(idx)}
        onSelectSuggestion={(item) => {
          parity.setUrlFocused(false);
          if (item.kind === "open-tab" && item.tabId && browserSpace) {
            const sub = browserSpace.tabs.find((st) => st.id === item.tabId);
            if (sub) {
              onSelectSubTab?.(sub.id, sub.url, sub.title);
              return;
            }
          }
          go(item.url);
        }}
        onBack={() => {
          trackBrowserToolAction({ engine: "native", tool: "nav", phase: "start", detail: "back" });
          void adapter.back();
        }}
        onForward={() => {
          trackBrowserToolAction({ engine: "native", tool: "nav", phase: "start", detail: "forward" });
          void adapter.forward();
        }}
        onReload={() => {
          trackBrowserToolAction({ engine: "native", tool: "nav", phase: "start", detail: "reload" });
          void adapter.reload();
        }}
        onStop={() => {
          trackBrowserToolAction({ engine: "native", tool: "nav", phase: "start", detail: "stop" });
          void adapter.stop();
        }}
        onOpenHub={
          onOpenHub
            ? () => {
                trackBrowserToolAction({ engine: "native", tool: "hub", phase: "ok" });
                onOpenHub();
              }
            : undefined
        }
        onToggleGrab={() => parity.toggleGrabIntent("copy")}
        onToggleAnnotate={() => parity.toggleGrabIntent("annotate")}
        onToggleMarkup={parity.toggleMarkup}
        onToggleHistory={parity.toggleHistoryPopover}
        onToggleFind={parity.toggleFind}
        onOpenDevTools={() => void parity.openDevTools()}
        onResetZoom={() => parity.applyZoom("reset")}
        onResetViewport={() => {
          trackBrowserToolAction({ engine: "native", tool: "viewport", phase: "ok", detail: "default" });
          parity.setViewportPresetId("default");
        }}
        onSplitBeside={
          onSplitBeside
            ? () => {
                trackBrowserToolAction({ engine: "native", tool: "split", phase: "ok" });
                onSplitBeside();
              }
            : undefined
        }
        onToggleMore={parity.toggleMoreMenu}
        leadingActions={
          <>
            <BrowserTabIndexStrip
              pages={
                browserSpace && browserSpace.tabs.length > 0
                  ? browserSpace.tabs.map((st, idx) => ({
                      label: st.label || `p${idx + 1}`,
                      title: st.title,
                      url: st.url,
                      active: st.id === (browserSpace.activeTabId || tab.id),
                    }))
                  : [{ label: "p1", title: pageTitle || localTitle || tab.url, url: tab.url, active: true }]
              }
              maxVisible={6}
              aiWorking={browserSpace?.ownership === "agentWorking"}
              compact
              onSelectPage={(pg) => {
                const target = browserSpace?.tabs[pg.index - 1];
                if (target) onSelectSubTab?.(target.id, target.url, target.title);
              }}
            />
            {native.available() ? (
              <button
                type="button"
                className="side-icon-btn"
                aria-label="在内置查看器打开文件"
                title="选择本机文件在内置查看器打开 (PDF / 音视频 / HTML / SVG / 表格 / 文档)"
                onClick={async () => {
                  const picked = await native.pickFile();
                  if (picked) go(picked);
                }}
              >
                <FileSearch size={15} />
              </button>
            ) : null}
            {canRevealLocalPath && localPath ? (
              <button
                type="button"
                className="side-icon-btn"
                aria-label={revealShort}
                title={revealLabel}
                onClick={() =>
                  void revealLocalFile({ path: localPath }).catch((e: Error) => toast(e.message || "打开所在目录失败", true))
                }
              >
                <FolderOpen size={15} />
              </button>
            ) : null}
          </>
        }
      />
      {showSubTabs && browserSpace ? (
        <div className="aib-subtabs-row" data-testid="native-browser-subtabs">
          <div className="aib-subtabs-list" role="tablist" aria-label="浏览器空间子标签页">
            {browserSpace.tabs.map((st, idx) => {
              const activeSubId = browserSpace.activeTabId || tab.id;
              const isCur = st.id === activeSubId;
              const label =
                st.title && st.title !== "about:blank"
                  ? st.title
                  : st.url && st.url !== "about:blank"
                    ? hostOf(st.url) || st.url
                    : "新标签页";
              return (
                <div
                  key={st.id}
                  role="tab"
                  tabIndex={0}
                  aria-selected={isCur}
                  className={`aib-subtab${isCur ? " is-active" : ""}`}
                  title={st.url && st.url !== "about:blank" ? st.url : label}
                  onClick={() => {
                    onSelectSubTab?.(st.id, st.url, st.title);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectSubTab?.(st.id, st.url, st.title);
                    }
                  }}
                >
                  <span className="aib-subtab-idx mono">{idx + 1}</span>
                  <span className="aib-subtab-title">{label}</span>
                  {onCloseSubTab ? (
                    <button
                      type="button"
                      className="aib-subtab-x"
                      aria-label={`关闭子页 ${label}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseSubTab(st.id);
                      }}
                    >
                      <X size={11} />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
          {onAddSubTab ? (
            <button type="button" className="side-icon-btn aib-subtab-add" aria-label="在此空间新建子页" title="新建子标签页" onClick={onAddSubTab}><Plus size={13} /></button>
          ) : null}
          <BrowserSpaceGovernanceBar spaceId={browserSpace.id} compact onCleaned={(msg) => toast(msg)} />
        </div>
      ) : null}
      {showAiBar && browserSpace ? (
        <div
          className={`web-ai-bar ${
            browserSpace.ownership === "agentHandoff"
              ? "handoff"
              : browserSpace.ownership === "agentWorking"
                ? "working"
                : "paused"
          }`}
          role="status"
        >
          <span className="web-ai-status">
            {browserSpace.ownership === "agentHandoff" ? (
              <Hand size={14} className="web-ai-ico" />
            ) : browserSpace.ownership === "agentWorking" ? (
              <span className="web-ai-dot" aria-hidden />
            ) : (
              <Sparkles size={14} className="web-ai-ico" />
            )}
            <span className="truncate">
              {browserSpace.ownership === "agentHandoff"
                ? `需要你协助 · ${browserSpace.handoffReason || "请完成页面确认或手动操作后交还 AI"}`
                : browserSpace.ownership === "agentWorking"
                  ? `AI 正在操作 · ${browserSpace.statusText || "正在浏览网页"}`
                  : "已由你接管 · AI 处于暂停等待状态"}
            </span>
          </span>
          {browserSpace.ownership === "agentWorking" ? (
            <PocketButton size="sm" variant="soft" onClick={() => controlAiBrowserSpace(browserSpace.id, "takeover")}>
              我来接管
            </PocketButton>
          ) : (
            <PocketButton size="sm" variant="primary" onClick={() => controlAiBrowserSpace(browserSpace.id, "resume")}>
              已完成，交还 AI
            </PocketButton>
          )}
        </div>
      ) : null}
      {/* Docked Find-in-page strip outside hostRef so ResizeObserver shrinks WKWebView cleanly while keeping highlights visible */}
      {parity.findState.open && !toolsDisabled ? (
        <div className="web-docked-find" data-testid="web-docked-find">
          <BrowserFindBar
            state={parity.findState}
            onQueryChange={parity.setFindQueryText}
            onCommitQuery={(q) => void parity.commitFindQuery(q)}
            onFindNext={() => void parity.findNext()}
            onFindPrev={() => void parity.findPrev()}
            onClose={parity.closeFind}
          />
        </div>
      ) : null}
      <div ref={hostRef} className={`web-host${localPath ? " local" : isBlankStart ? " blank" : ""}`}>
        {localPath ? (
          <FileViewer
            key={localPath}
            tab={{ path: localPath, title: localTitle, absPath: localPath }}
            agent={undefined}
          />
        ) : isBlankStart ? (
          <div className="web-start">
            <div className="web-start-head">
              <div className="web-start-title">
                <Globe size={16} />
                <span>{browserSpace ? `${browserSpace.name} · 起始页` : "内置浏览器"}</span>
              </div>
              <p className="web-start-sub">输入网址、搜索关键词，或从本机开发服务与收藏书签快速打开。</p>
            </div>
            <form
              className="web-start-search"
              onSubmit={(e) => {
                e.preventDefault();
                go(startQuery);
              }}
            >
              <PocketInput
                value={startQuery}
                onChange={(e) => setStartQuery(e.target.value)}
                placeholder="输入 URL 或搜索内容…"
                spellCheck={false}
              />
              <PocketButton size="sm" variant="primary" type="submit">
                <Search size={13} />
                <span>打开</span>
              </PocketButton>
            </form>
            <div className="web-start-section">
              <div className="web-start-label">本机常用端口</div>
              <div className="web-start-chips">
                {QUICK_LOCAL_URLS.map((q) => (
                  <button
                    key={q.url}
                    type="button"
                    className="web-start-chip mono"
                    onClick={() => go(q.url)}
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            </div>
            {bState.bookmarks.length > 0 ? (
              <div className="web-start-section">
                <div className="web-start-label">最近访问与书签</div>
                <div className="web-start-bookmarks">
                  {bState.bookmarks.slice(0, 6).map((b) => (
                    <div key={b.url} className="web-start-bm">
                      <button type="button" className="web-start-bm-link truncate" title={b.url} onClick={() => go(b.url)}>
                        <span className="truncate">{b.title || b.url}</span>
                      </button>
                      <button
                        type="button"
                        className="web-start-bm-del"
                        aria-label={`移除书签 ${b.title || b.url}`}
                        onClick={() => removeBrowserBookmark(b.url)}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
            {!aiBrowserEnabled ? (
              <div className="web-start-plugin">
                <div className="web-start-plugin-copy">
                  <strong>AI 浏览器</strong>
                  <span>安装后可在标签栏操控页面与抓包</span>
                </div>
                <PocketButton size="sm" variant="soft" onClick={() => openSettingsFrame("plugins", "plugins")}>
                  <Blocks size={13} />
                  <span>扩展市场</span>
                </PocketButton>
              </div>
            ) : null}
          </div>
        ) : !supported && isWebHtmlPreview(tab.url, window.location.origin) ? (
          <iframe sandbox="allow-scripts" className="viewer-html-frame" src={tab.url} title={pageTitle || "HTML 预览"} />
        ) : !supported ? (
          <EmptyState
            mood="sleepy"
            title="内置浏览器在这里还用不了"
            body="这个版本或平台还不支持内置浏览器。可以先在系统浏览器里打开。"
            action={
              <PocketButton size="sm" variant="soft" onClick={openCurrentExternal}>
                <ExternalLink size={13} />
                <span>在系统浏览器打开</span>
              </PocketButton>
            }
          />
        ) : nativeOpenError ? (
          <NativeBrowserOpenErrorCard
            error={nativeOpenError}
            url={tab.url}
            onRetry={() => { setNativeOpenError(null); void reopenNowRef.current?.(); }}
            onOpenExternal={openCurrentExternal}
          />
        ) : null}

        <BrowserParityStageOverlays
          browserPageId={tab.id}
          currentUrl={tab.url}
          stageRect={stageRect}
          viewport={parity.overlayViewport}
          showFrozenBackdrop={!toolsDisabled && parity.overlayBlocksNativeSurface}
          frozenBackdropSrc={parity.frozenBackdropSrc}
          mountFindBar={false}
          findState={parity.findState}
          onFindQueryChange={parity.setFindQueryText}
          onFindCommitQuery={(q) => void parity.commitFindQuery(q)}
          onFindNext={() => void parity.findNext()}
          onFindPrev={() => void parity.findPrev()}
          onFindClose={parity.closeFind}
          grabState={parity.grabState}
          hoveredPayload={parity.hoveredPayload}
          annotations={parity.pageAnnotations}
          annotationLimitReached={parity.annotationLimitReached}
          selectedAnnotationId={parity.editingAnnotationId}
          onSelectedAnnotationChange={parity.setEditingAnnotationId}
          defaultTrayOpen={parity.trayExpanded}
          hidePickShield={!toolsDisabled}
          hidePins={!toolsDisabled && !parity.overlayBlocksNativeSurface}
          hideTray={!parity.trayExpanded}
          showGrabConfirmationSheet
          onPickAtPoint={(pt) => void parity.handlePickAtPoint(pt)}
          onAddAnnotation={parity.handleAddAnnotation}
          onUpdateAnnotation={parity.handleUpdateAnnotation}
          onDeleteAnnotation={parity.handleDeleteAnnotation}
          onClearAnnotations={parity.handleClearAnnotations}
          onCancelPending={parity.handleCancelPending}
          onCopyGrabContext={parity.handleCopyGrabContext}
          onCopyGrabScreenshot={(p) => void parity.handleCopyGrabScreenshot(p)}
          onAttachGrabToAgent={(p) => void parity.handleAttachGrabToAgent(p)}
          onSendAnnotationsToAgent={parity.handleSendAnnotationsToAgent}
          onDisarmGrab={parity.disarmGrab}
          markupOpen={parity.markupOpen}
          markupImageSrc={parity.markupImageSrc}
          markupCapturing={parity.markupCapturing}
          markupCaptureError={parity.markupCaptureError}
          onConfirmMarkup={parity.handleConfirmMarkup}
          onRetryMarkupCapture={() => void parity.retryMarkupCapture()}
          onCloseMarkup={parity.closeMarkup}
          loadFailure={parity.loadFailure}
          onRetryLoad={parity.retryLoadFailure}
          onDismissLoadFailure={parity.clearLoadFailure}
          historyOpen={parity.historyPos !== null}
          historyPos={parity.historyPos}
          historyState={parity.historyState}
          onHistoryNavigate={(url) => go(url)}
          onHistoryRemove={parity.removeHistoryEntry}
          onHistoryUndo={parity.undoRemoveHistory}
          onHistoryClearRange={parity.clearHistory}
          onHistoryClose={() => parity.setHistoryPos(null)}
        />
      </div>

      {/* Docked bottom Annotation/Grab bar outside hostRef so live WKWebView pins stay visible */}
      {!toolsDisabled ? (
        <BrowserParityAnnotationDock
          grabState={parity.grabState}
          annotations={parity.pageAnnotations}
          trayExpanded={parity.trayExpanded}
          onToggleTray={() => {
            if (!parity.trayExpanded) void parity.captureBackdropNow();
            parity.setTrayExpanded((v) => !v);
          }}
          onDisarmGrab={parity.disarmGrab}
          onSendAnnotations={parity.handleSendAnnotationsToAgent}
        />
      ) : null}

      <BrowserParityMoreMenu
        open={parity.morePos !== null}
        pos={parity.morePos}
        menuRef={parity.moreMenuRef}
        disabled={toolsDisabled}
        canCopyOrOpenUrl={canCopyOrOpenUrl}
        annotationCount={parity.pageAnnotations.length}
        markupActive={parity.markupOpen}
        zoom={parity.zoom}
        viewportPresetId={parity.viewportPresetId}
        activeViewportPreset={parity.activeViewportPreset}
        currentOrigin={parity.currentOrigin}
        activeSiteColorScheme={parity.activeSiteColorScheme}
        externalLabel={localPath ? "用系统默认应用打开" : "在系统浏览器打开"}
        onClose={() => parity.setMorePos(null)}
        onAddSubTab={onAddSubTab}
        onCopyUrl={() => {
          const target = localPath || parity.address || tab.url;
          if (target && target !== "about:blank") {
            void copyToClipboard(target);
            trackBrowserToolAction({ engine: "native", tool: "copy-url", phase: "ok" });
            toast("已复制当前网址");
          }
        }}
        onOpenFind={parity.openFind}
        onOpenHistory={parity.toggleHistoryPopover}
        onToggleGrab={() => parity.toggleGrabIntent("copy")}
        onToggleAnnotate={() => parity.toggleGrabIntent("annotate")}
        onToggleMarkup={parity.toggleMarkup}
        onZoomChange={parity.applyZoom}
        onViewportPresetChange={(presetId) => {
          trackBrowserToolAction({ engine: "native", tool: "viewport", phase: "ok", detail: presetId });
          parity.setViewportPresetId(presetId);
        }}
        onSiteColorSchemeChange={parity.setSiteColorSchemeMode}
        onOpenDevTools={() => {
          void parity.openDevTools();
        }}
        onCopyReproReport={() => {
          const activeTool = parity.markupOpen
            ? "markup"
            : parity.grabState.status !== "idle"
              ? parity.grabState.intent === "annotate"
                ? "annotate"
                : "grab"
              : parity.findState.open
                ? "find"
                : "none";
          const report = formatScenarioReproReport({
            engine: "native",
            url: tab.url,
            stageRect: stageRect ? { width: stageRect.width, height: stageRect.height } : undefined,
            viewport: parity.activeViewportPreset
              ? { width: parity.activeViewportPreset.width, height: parity.activeViewportPreset.height }
              : stageRect
                ? { width: stageRect.width, height: stageRect.height }
                : undefined,
            cursorOwner: "user",
            annotationCount: parity.pageAnnotations.length,
            activeTool,
          });
          void copyToClipboard(report);
          trackBrowserToolAction({ engine: "native", tool: "repro", phase: "ok" });
          toast("已复制场景复现报告");
        }}
        onSplitBeside={
          onSplitBeside
            ? () => {
                trackBrowserToolAction({ engine: "native", tool: "split", phase: "ok" });
                onSplitBeside();
              }
            : undefined
        }
        onOpenExternal={() => {
          trackBrowserToolAction({ engine: "native", tool: "external", phase: "ok" });
          openCurrentExternal();
        }}
        onRequestDeleteSpace={onCloseSpace ? () => setDeleteSpaceConfirmOpen(true) : undefined}
      />

      {onCloseSpace ? (
        <PocketModal
          open={deleteSpaceConfirmOpen}
          onOpenChange={setDeleteSpaceConfirmOpen}
          overlayClassName="space-close-overlay"
          title="删除浏览器空间"
          width={420}
        >
          <div className="aib-confirm-body">
            确认删除「{browserSpace?.name || "当前浏览器空间"}」？该空间下的全部网页标签页将被关闭，不会影响本地项目文件。
          </div>
          <div className="aib-confirm-actions">
            <PocketButton variant="ghost" onClick={() => setDeleteSpaceConfirmOpen(false)}>
              取消
            </PocketButton>
            <PocketButton
              variant="danger"
              onClick={() => {
                setDeleteSpaceConfirmOpen(false);
                onCloseSpace();
              }}
            >
              <Trash2 size={13} />
              <span>确认删除</span>
            </PocketButton>
          </div>
        </PocketModal>
      ) : null}
    </div>
  );
}

// Tab strip ---------------------------------------------------------------------

function TabMenu({ x, y, tab, onClose }: { x: number; y: number; tab: WbTab; onClose: () => void }) {
  const toast = useToast();
  const tabs = wb.use((s) => s.tabs);
  useEffect(() => {
    const off = () => onClose();
    window.addEventListener("pointerdown", off);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("pointerdown", off);
      window.removeEventListener("blur", off);
    };
  }, [onClose]);
  const item = (label: string, fn: () => void, disabled = false) => (
    <button
      className="menu-item"
      disabled={disabled}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={() => {
        fn();
        onClose();
      }}
    >
      {label}
    </button>
  );
  const others = tabs.filter((t) => t.id !== tab.id && !t.pinned).map((t) => t.id);
  return (
    <div className="ctx-menu" style={{ left: Math.min(x, window.innerWidth - 190), top: Math.min(y, window.innerHeight - 220) }} role="menu">
      {item("关闭", () => closeTabs([tab.id]))}
      {item("关闭其他", () => closeTabs(others), !others.length)}
      {item("关闭全部", () => closeTabs(tabs.filter((t) => !t.pinned).map((t) => t.id)))}
      <div className="menu-sep" />
      {tab.kind === "file"
        ? item("复制路径", () => void copyToClipboard(tab.path).then((ok) => toast(ok ? "路径已复制" : "复制失败", !ok)))
        : item("复制网址", () => void copyToClipboard(tab.url).then((ok) => toast(ok ? "网址已复制" : "复制失败", !ok)))}
      {item(tab.pinned ? "取消固定" : "固定", () => wb.set((s) => ({ ...s, tabs: s.tabs.map((t) => (t.id === tab.id ? { ...t, pinned: !t.pinned } : t)) })))}
    </div>
  );
}

// View ----------------------------------------------------------------------------

export function WorkbenchView({ agentKey, mobileLayout }: { agentKey: string | null; mobileLayout: boolean }) {
  const state = wb.use((s) => s);
  const agentsMap = liveStore.use((s) => s.agents);
  const devices = liveStore.use((s) => s.devices);
  const homePage = useClientConfig().browser.homePage;
  const [menu, setMenu] = useState<{ x: number; y: number; tab: WbTab } | null>(null);

  const agents = useMemo(() => allAgents(agentsMap).filter((a) => (!a.isShell || a.key === agentKey) && a.cwd), [agentKey, agentsMap]);

  useEffect(() => {
    if (agentKey) wb.set((s) => ({ ...s, agent: agentKey, treeOpen: true }));
  }, [agentKey]);

  const agent = agents.find((a) => a.key === state.agent) ?? agents[0];
  const sorted = useMemo(() => [...state.tabs.filter((t) => t.pinned), ...state.tabs.filter((t) => !t.pinned)], [state.tabs]);
  const active = sorted.find((t) => t.id === state.active) ?? null;

  const openFile = (
    path: string,
    name: string,
    absPath?: string,
    opts?: { line?: number; endLine?: number },
  ) => {
    if (!agent) return;
    openTab({
      id: `file-${++tabSeq}`,
      kind: "file",
      agent: agent.key,
      path,
      title: name,
      ...(absPath ? { absPath } : {}),
      ...(opts?.line !== undefined ? { line: opts.line } : {}),
      ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
    });
  };

  const onTabMenu = (e: ReactMouseEvent, tab: WbTab) => {
    e.preventDefault();
    setMenu({ x: e.clientX, y: e.clientY, tab });
  };

  const findAgent = (key: string) => allAgents(agentsMap).find((a) => a.key === key);
  const showTree = state.treeOpen && (!mobileLayout || !active);
  const mountedWebTabs = useMemo(() => {
    const webTabs = state.tabs.filter((t): t is WebTab => t.kind === "web");
    if (webTabs.length <= WORKBENCH_MAX_MOUNTED_WEB_PANES) return webTabs;
    const keepIds = new Set<string>(active?.kind === "web" ? [active.id] : []);
    for (let i = state.history.length - 1; i >= 0 && keepIds.size < WORKBENCH_MAX_MOUNTED_WEB_PANES; i -= 1) {
      const id = state.history[i]!;
      if (webTabs.some((t) => t.id === id)) keepIds.add(id);
    }
    for (const t of webTabs) { if (keepIds.size >= WORKBENCH_MAX_MOUNTED_WEB_PANES) break; keepIds.add(t.id); }
    return webTabs.filter((t) => keepIds.has(t.id));
  }, [active, state.history, state.tabs]);
  const selectTabTransition = useCallback((id: string) => {
    startTransition(() => wb.set((s) => ({ ...s, active: id, history: pushWbHistory(s.history, s.active, id) })));
  }, []);
  const closeTabTransition = useCallback((id: string) => startTransition(() => closeTabs([id])), []);

  return (
    <div className={`wb-shell${showTree && !mobileLayout ? " with-tree" : ""}${mobileLayout ? " mobile" : ""}`}>
      {showTree ? (
        <aside className="wb-tree" aria-label="文件">
          <div className="wb-tree-head">
            {agents.length ? (
              <PocketSelect
                value={agent?.key ?? ""}
                onValueChange={(v) => wb.set((s) => ({ ...s, agent: v }))}
                options={agents.map((a) => ({ value: a.key, label: `${devices[a.deviceId]?.name ?? a.deviceId} · ${spacedTitle(a)}` }))}
              />
            ) : null}
            {!mobileLayout ? (
              <button className="side-icon-btn" aria-label="收起文件树" title="收起文件树" onClick={() => wb.set((s) => ({ ...s, treeOpen: false }))}>
                <PanelLeftClose size={15} />
              </button>
            ) : null}
          </div>
          {agent ? (
            <FileTree key={agent.key} agent={agent} onOpen={openFile} />
          ) : (
            <div className="tree-note">还没有带工作目录的 Agent。连上电脑、开一个 Agent 后，这里会列出它的文件。</div>
          )}
        </aside>
      ) : null}

      <section className="wb-main" style={mobileLayout && showTree ? { display: "none" } : undefined}>
        <div className="wb-tabs" role="tablist" aria-label="工作台标签">
          {!state.treeOpen && !mobileLayout ? (
            <button className="side-icon-btn" aria-label="展开文件树" title="展开文件树" onClick={() => wb.set((s) => ({ ...s, treeOpen: true }))}>
              <PanelLeftOpen size={15} />
            </button>
          ) : null}
          {mobileLayout && active ? (
            <button
              className="side-icon-btn"
              aria-label="返回"
              onClick={() => {
                const s = wb.get();
                if (s.active && (s.returnAgentByTab[s.active] || s.history.some((id) => id !== s.active && s.tabs.some((t) => t.id === id)))) {
                  closeTabs([s.active]);
                  return;
                }
                wb.set((cur) => ({ ...cur, active: null, treeOpen: true }));
              }}
            >
              <ArrowLeft size={15} />
            </button>
          ) : null}
          <div className="wb-tab-list">
            {sorted.map((t) => (
              <div
                key={t.id}
                role="tab"
                aria-selected={t.id === state.active}
                className={`wb-tab${t.id === state.active ? " active" : ""}${t.pinned ? " pinned" : ""}`}
                onClick={() => selectTabTransition(t.id)}
                onAuxClick={(e) => e.button === 1 && !t.pinned && closeTabTransition(t.id)}
                onContextMenu={(e) => onTabMenu(e, t)}
                title={t.kind === "file" ? t.path : t.url}
              >
                {t.kind === "web" ? <Globe size={13} /> : <FileTypeIcon name={t.title || t.path} size={14} />}
                <span className="truncate">{t.title}</span>
                {t.pinned ? <Pin size={11} /> : (
                  <button className="wb-tab-x" aria-label={`关闭 ${t.title}`} onClick={(e) => { e.stopPropagation(); closeTabTransition(t.id); }}><X size={12} /></button>
                )}
              </div>
            ))}
          </div>
          <button className="side-icon-btn" aria-label="新建网页标签" title="新建网页标签" onClick={() => newWebTab(homePage || "about:blank")}>
            <Plus size={15} />
          </button>
        </div>

        <div className="wb-content">
          {!active ? (
            <EmptyState
              mood="hello"
              title="工作台"
              body={agent ? "在左边点一个文件查看，或点右上角的 + 打开网页。右键标签可以关闭其他、固定或复制路径。" : "点右上角的 + 打开网页。连上电脑后，这里还能看 Agent 的文件。"}
              action={
                <PocketButton size="sm" variant="soft" onClick={() => newWebTab(homePage || "about:blank")}>
                  <Globe size={13} />
                  <span>打开网页</span>
                </PocketButton>
              }
            />
          ) : null}
          {active?.kind === "file" ? <FileViewer key={active.id} tab={active} agent={findAgent(active.agent)} /> : null}
          {/* Bounded LRU of mounted web panes keeps active pages warm without unbounded DOM growth. */}
          {mountedWebTabs.map((t) => (
            <WebPane key={t.id} tab={t} active={t.id === state.active} />
          ))}
        </div>
      </section>
      {menu ? <TabMenu {...menu} onClose={() => setMenu(null)} /> : null}
    </div>
  );
}
