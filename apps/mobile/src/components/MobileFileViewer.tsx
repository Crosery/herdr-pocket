/**
 * PC-parity zero-dependency Mobile File Browser (`MobileFileBrowser`) and
 * Full-Screen Syntax-Highlighted File Viewer (`MobileFileViewerModal`).
 */
import * as React from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ComponentType } from "react";
import * as RN from "react-native";
import { Image, Linking, Modal, Pressable, RefreshControl, ScrollView, TextInput, View } from "react-native";
import { FlashList, type FlashListRef, type ListRenderItem } from "@shopify/flash-list";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { RELAY_PORTAL_STREAM_PREFIX, DIRECT_PORTAL_FS_PREFIX, FILES_LIMITS, type Agent, type FileEntry, type FileTransferRoute, type GitFileStatusCode, type RpcResult } from "@herdr-pocket/protocol";
import { PocketNative } from "../../modules/pocket-native";
import { detectCodeLanguage, tokenizeCodeLine, type SyntaxTokenKind } from "../lib/codeHighlight";
import { isAbortError, loadFileFull, type FileFullLoadProgress } from "../lib/fileFullLoad";
import { assertFullFileReadViewerEpoch, buildConditionalFileReadParams, getFullFileReadViewerEpoch, resolveConditionalFileReadResult } from "../lib/mobileFullFileReadCache.ts";
import { fetchMobileFileChunksConcurrent } from "../lib/chunkedBinaryFetch";
import { downloadMobileBinaryPreviewWithRtcOrRelay, downloadMobileMediaCacheWithRtcOrRelay } from "../lib/mobileRtcFileBridge.ts";
import type { ParsedFileTarget } from "../lib/fileLinks";
import {
  MOBILE_BINARY_CHUNK_REQUEST_BYTES,
  MOBILE_BINARY_PREVIEW_MAX_BYTES,
  MOBILE_LIGHTBOX_FIT_ZOOM,
  MOBILE_LIGHTBOX_ROTATION_STEP_DEG,
  MOBILE_LIGHTBOX_ZOOM_EPSILON,
  bytesToBase64,
  clampLightboxZoom,
  computeFittedImageBox,
  countPdfPages,
  decodeBase64ToBytes,
  detectMobilePreviewKind,
  formatJsonPreview,
  formatLightboxZoomPercent,
  getFileExtension,
  inferMobilePreviewMime,
  isMobileBinaryTablePath,
  isMobileImagePath,
  normalizeRotationDeg,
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
  shouldChunkFetchBinaryPreview,
  stepLightboxZoom,
  wrapLightboxIndex,
  type DocPreviewData,
  type LightboxSize,
  type SlidePreviewData,
  type TablePreviewData,
} from "../lib/filePreview";
import { fixCjkEmphasis } from "../lib/markdown";
import { horizontalPad } from "../lib/layoutMetrics";
import * as relayLink from "../lib/relay";
import { call, ensureDirectLinkNow, getDirectEndpoint } from "../lib/relay";
import {
  makeMobileDirSwrKey,
  sharedMobileDirSwrCache,
  withMobileFolderPriority,
} from "../lib/mediaReadQueue";
import {
  MOBILE_RELAY_MEDIA_MAX_BYTES, buildMobileMediaCacheKey, inferMobileMediaMime, isMobileAudioPath,
  isMobileStreamableMediaPath, isMobileVideoPath, resolveMobileDirectMediaStreamUrl,
  resolveMobileMediaStreamSource, shouldAutoLoadMobileMediaViaRelay, type MobileMediaStreamSource,
} from "../lib/videoAttachments";
import { loadToken } from "../lib/auth";
import sessionTelemetryBridge, { friendlyError } from "../lib/session";
const { createMobileFilePreviewTrace, formatMobilePreviewRouteBadge } = sessionTelemetryBridge;
import { useLive, useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import * as mdMod from "./md";
const { Md, MdImageContext } = mdMod;
const MarkdownWebContext = mdMod.MarkdownWebContext ?? (React.createContext ?? (() => ({ Provider: ({ children }: { children?: unknown }) => children })))<((url: string) => boolean | void) | undefined>(undefined);
import { checkedMobileMediaTicket, isAuthorizedMobileStream, usableMobileMediaEndpoint, resolveMobileRemoteLink, sourceFailureMessage } from "../lib/mobileRemoteLinkRouter.ts"; import { useMobileRemoteLinks } from "../lib/useMobileRemoteLinks.ts";
import { DocumentImage, useHtmlImageResolver } from "./DocumentImage";
import { chooseImageUri, imageReadKey, isDocumentIllustration, resolveDocumentLink } from "../lib/documentMedia";
import { MobileLightboxModal, type MobileLightboxItem } from "./MobileLightboxModal";
import { buildMobileViewerMetaSummary, formatMobileFileMtime, resolveMobileFileBadgeMeta } from "../lib/mobileFileBadgeMeta.ts";
import {
  buildMobileViewerMdStyles,
  buildMobileViewerSyntaxColors,
  computeMobileEditorKeyboardBottomInset,
  createInitialFileConflictState,
  reduceFileConflictState,
  resolveMobileFileViewerChromePlan,
  type MobileFileConflictAction,
  type MobileFileConflictState,
} from "../lib/mobileFileEditorState.ts";
import type { MobileFileConflictSheetProps } from "./MobileFileConflictSheet";
import {
  MobileDataGrid,
  MobileDocViewer,
  MobileHtmlPreviewView,
  MobileInteractiveImageStage,
  MobilePdfPreviewCard,
  MobileSlideViewer,
  MobileSvgViewer,
} from "./MobileRichPreviewRenderers";
import { PocketActionSheet, PocketButton, PocketDialog, PocketSpinner, type PocketIcon } from "./pocket";
import { EmptyState, PocketToast } from "./ui";

type FileReadSlice = RpcResult<"files.read">;

let cachedConflictSheet: ComponentType<MobileFileConflictSheetProps> | null = null;
try {
  if (typeof require === "function") {
    const mod = require("./MobileFileConflictSheet") as { MobileFileConflictSheet?: ComponentType<MobileFileConflictSheetProps> };
    if (mod?.MobileFileConflictSheet) cachedConflictSheet = mod.MobileFileConflictSheet;
  }
} catch { /* Loaded dynamically on open in ESM test environments. */ }

type RnRuntimeCompat = {
  Keyboard?: { addListener?: (ev: string, cb: (e?: { endCoordinates?: { height?: number; screenY?: number } }) => void) => { remove?: () => void } };
  Platform?: { OS?: string };
  Dimensions?: { get?: (dim: "window" | "screen") => { height?: number; width?: number } };
};

type PaletteWithSyntax = Palette & { syntax?: Record<string, string> };

function humanBytes(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function parentDirOf(filePath: string): string {
  const clean = filePath.length > 1 ? filePath.replace(/[\\/]+$/, "") : filePath;
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (idx > 0) return clean.slice(0, idx);
  if (idx === 0) return "/";
  return "";
}

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+|\/+$/g, "");
}

function utf8ByteCount(text: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(text).byteLength;
  }
  return unescape(encodeURIComponent(text)).length;
}

function hasGitPathSegment(p: string): boolean {
  return normalizeRelPath(p)
    .split("/")
    .some((seg) => seg.toLowerCase() === ".git");
}

function stripMobileFileUri(raw: string): string {
  const trimmed = raw.trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  let rest = trimmed.replace(/^file:\/\//i, "");
  if (/^localhost\//i.test(rest)) rest = rest.slice("localhost".length);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // Keep original string if malformed percent-encoding.
  }
  if (/^\/[A-Za-z]:[\\/]/.test(rest)) return rest.slice(1);
  if (rest === "/~" || rest.startsWith("/~/")) return rest.slice(1);
  return rest;
}

function normalizeMobileComparablePath(raw: string): { path: string; isAbs: boolean; winDrive: boolean } {
  const unwrapped = stripMobileFileUri(raw).replace(/\\/g, "/");
  if (!unwrapped) return { path: "", isAbs: false, winDrive: false };
  const winDriveMatch = /^([A-Za-z]):(\/.*|$)/.exec(unwrapped);
  const isHome = unwrapped === "~" || unwrapped.startsWith("~/");
  const isUnixAbs = !winDriveMatch && unwrapped.startsWith("/");
  const isAbs = Boolean(winDriveMatch || isUnixAbs || isHome);
  const prefix = winDriveMatch ? `${winDriveMatch[1]!.toUpperCase()}:` : isHome ? "~" : isUnixAbs ? "/" : "";
  const body = winDriveMatch ? (winDriveMatch[2] || "/") : isHome || isUnixAbs ? unwrapped.slice(1) : unwrapped;
  const resolved: string[] = [];
  for (const seg of body.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (resolved.length > 0 && resolved[resolved.length - 1] !== "..") resolved.pop();
      else if (!isAbs) resolved.push("..");
      continue;
    }
    resolved.push(seg);
  }
  let joined = winDriveMatch
    ? `${prefix}/${resolved.join("/")}`
    : isHome
      ? resolved.length > 0
        ? `~/${resolved.join("/")}`
        : "~"
      : isUnixAbs
        ? `/${resolved.join("/")}`
        : resolved.join("/");
  if (isUnixAbs && /^\/private\/(?:var|tmp|etc)(?:\/|$)/.test(joined)) {
    joined = joined.slice("/private".length);
  }
  return { path: joined, isAbs, winDrive: Boolean(winDriveMatch) };
}

function isAbsOrHomeLike(p: string): boolean {
  return /^(?:\/|~\/|~|[A-Za-z]:[\\/]|file:\/\/)/i.test(p.trim());
}

export function resolveMobileWorkspaceRelPath(
  rawPath: string,
  slicePath: string | undefined,
  workspaceRoot?: string | null,
): string | null {
  const normRaw = stripMobileFileUri(rawPath).replace(/\\/g, "/");
  if (isAbsOrHomeLike(normRaw)) {
    const fromAbs = toWorkspaceRelative(normRaw, workspaceRoot);
    if (!fromAbs || fromAbs.split("/").includes("..")) return null;
    return fromAbs;
  }
  const fromTarget = toWorkspaceRelative(normRaw, workspaceRoot);
  if (fromTarget && !fromTarget.split("/").includes("..")) {
    return fromTarget;
  }
  if (slicePath && !isAbsOrHomeLike(slicePath.replace(/\\/g, "/"))) {
    const clean = normalizeRelPath(slicePath);
    if (clean && !clean.split("/").includes("..")) return clean;
  }
  return null;
}

export function canEditMobileFile(input: {
  slice: FileReadSlice | null;
  fullText: string;
  loadNotice: string | null;
  isImage: boolean;
  isVideo: boolean;
  writePath: string | null;
}): boolean {
  if (!input.slice || input.isImage || input.isVideo) return false;
  if (input.slice.binary || (input.slice.kind && input.slice.kind !== "text")) return false;
  if (input.slice.truncated || Boolean(input.loadNotice)) return false;
  if (!input.writePath) return false;
  return utf8ByteCount(input.fullText) <= FILES_LIMITS.writeMax;
}

export interface MobileFileEditability {
  canEdit: boolean;
  reason: string | null;
}

export function evaluateMobileFileEditability(input: {
  slice: FileReadSlice | null;
  fullText: string;
  loadNotice: string | null;
  isImage: boolean;
  isVideo: boolean;
  writePath: string | null;
  hostOffline?: boolean;
}): MobileFileEditability {
  if (input.hostOffline) {
    return { canEdit: false, reason: "远程主机当前离线，文件为只读状态" };
  }
  if (!input.slice) {
    if (input.isImage || input.isVideo) {
      return { canEdit: false, reason: "仅支持编辑纯文本或代码文件" };
    }
    return { canEdit: false, reason: "文件尚未加载完成" };
  }
  if (input.isImage || input.isVideo || input.slice.binary || (input.slice.kind && input.slice.kind !== "text")) {
    return { canEdit: false, reason: "仅支持编辑纯文本或代码文件" };
  }
  if (input.slice.truncated || Boolean(input.loadNotice)) {
    return { canEdit: false, reason: "文件未完整加载或已截断，禁止在线编辑" };
  }
  if (!input.writePath) {
    return { canEdit: false, reason: "仅支持编辑 Agent 工作目录内的文件" };
  }
  if (hasGitPathSegment(input.writePath)) {
    return { canEdit: false, reason: "为防止仓库损坏，禁止直接编辑 .git 内部文件" };
  }
  if (utf8ByteCount(input.fullText) > FILES_LIMITS.writeMax) {
    return {
      canEdit: false,
      reason: `文件超过 ${Math.round(FILES_LIMITS.writeMax / (1024 * 1024))} MB 在线编辑上限`,
    };
  }
  return { canEdit: true, reason: null };
}

function toWorkspaceRelative(absOrRel: string, root?: string | null): string | null {
  const normObj = normalizeMobileComparablePath(absOrRel);
  if (!normObj.path) return null;
  if (!normObj.isAbs) {
    return normalizeRelPath(normObj.path);
  }
  if (!root) return null;
  const rootObj = normalizeMobileComparablePath(root);
  const cleanRoot = rootObj.path.replace(/\/+$/, "");
  if (!cleanRoot) return null;
  const normComparable = normObj.winDrive ? normObj.path.toLowerCase() : normObj.path;
  const rootComparable = rootObj.winDrive ? cleanRoot.toLowerCase() : cleanRoot;
  if (normComparable === rootComparable) return "";
  if (normComparable.startsWith(`${rootComparable}/`)) {
    return normalizeRelPath(normObj.path.slice(cleanRoot.length + 1));
  }
  return null;
}

function isMarkdownTarget(path: string, lang?: string): boolean {
  if (lang === "md" || lang === "markdown" || lang === "mdx") return true;
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

function buildSyntaxColors(p: Palette): Record<SyntaxTokenKind, string> {
  return buildMobileViewerSyntaxColors<SyntaxTokenKind>(p as PaletteWithSyntax);
}

function buildViewerMdStyles(p: Palette, scale: number) {
  return buildMobileViewerMdStyles(p as PaletteWithSyntax, scale, { fonts, radius, space });
}

// ---------------------------------------------------------------------------
// MobileFileBrowser
// ---------------------------------------------------------------------------

export interface MobileFileBrowserProps {
  agent: Agent;
  active?: boolean;
  /** Jump directly to a directory (workspace-relative or absolute, e.g. from viewer "所在目录"). */
  jumpDir?: { path: string; seq: number } | null;
  bottomInset?: number;
  onOpenFile: (target: ParsedFileTarget, meta?: { siblingImages?: ParsedFileTarget[] }) => void;
}

export function MobileFileBrowser({
  agent,
  active = true,
  jumpDir,
  bottomInset = 0,
  onOpenFile,
}: MobileFileBrowserProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);

  const [dirPath, setDirPath] = useState("");
  const [workspaceRoot, setWorkspaceRoot] = useState(agent.cwd ?? "");
  const [externalDir, setExternalDir] = useState<string | null>(null);
  const [externalParentDir, setExternalParentDir] = useState<string | null>(null);
  const [entries, setEntries] = useState<FileEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [filterQuery, setFilterQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [actionEntry, setActionEntry] = useState<FileEntry | null>(null);
  const [deleteEntry, setDeleteEntry] = useState<FileEntry | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const reqSeqRef = useRef(0);
  const lastJumpSeqRef = useRef(0);
  const breadcrumbScrollRef = useRef<ComponentRef<typeof ScrollView>>(null);

  const loadDirectory = useCallback(
    async (
      targetPath: string,
      opts: { hidden: boolean; isRefresh?: boolean; forcePortal?: boolean },
    ) => {
      const seq = ++reqSeqRef.current;
      const isAbs = targetPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(targetPath);
      const effectiveCwd = workspaceRoot || agent.cwd;
      const relInsideWorkspace = isAbs ? toWorkspaceRelative(targetPath, effectiveCwd) : normalizeRelPath(targetPath);
      const willUseWorkspaceList = !opts.forcePortal && (!isAbs || relInsideWorkspace !== null);
      const rel = relInsideWorkspace ?? "";
      const swrKey = willUseWorkspaceList
        ? makeMobileDirSwrKey(agent.deviceId, effectiveCwd, rel, opts.hidden)
        : null;
      const swrHit = swrKey && !opts.isRefresh ? sharedMobileDirSwrCache.get(swrKey) : undefined;

      if (opts.isRefresh) {
        setRefreshing(true);
      } else if (swrHit) {
        // Instant 0 ms SWR render from bounded LRU cache, then silently revalidate below.
        setExternalDir(null);
        setExternalParentDir(null);
        if (swrHit.root) setWorkspaceRoot(swrHit.root);
        setDirPath(swrHit.path ?? rel);
        setEntries(swrHit.entries ?? []);
        setTruncated(Boolean(swrHit.truncated));
        setLoading(false);
      } else {
        setLoading(true);
      }
      setError(null);

      const loadViaPortal = async (absPath: string) => {
        const portalRes = await withMobileFolderPriority(agent.deviceId, () =>
          call(agent.deviceId, "portal.dirList", {
            agent: agent.key,
            path: absPath,
          }),
        );
        if (seq !== reqSeqRef.current) return;
        setExternalDir(portalRes.dirPath);
        setExternalParentDir(portalRes.parentDir);
        setDirPath(portalRes.dirPath);
        setEntries(portalRes.entries ?? []);
        setTruncated(Boolean(portalRes.truncated));
      };

      try {
        if (!willUseWorkspaceList) {
          await loadViaPortal(targetPath);
          return;
        }

        try {
          const res = await withMobileFolderPriority(agent.deviceId, () =>
            call(agent.deviceId, "files.list", {
              agent: agent.key,
              path: rel,
              hidden: opts.hidden,
            }),
          );
          if (swrKey) {
            sharedMobileDirSwrCache.set(swrKey, res);
            if (res.root) {
              sharedMobileDirSwrCache.set(
                makeMobileDirSwrKey(agent.deviceId, res.root, res.path ?? rel, opts.hidden),
                res,
              );
            }
          }
          if (seq !== reqSeqRef.current) return;
          setExternalDir(null);
          setExternalParentDir(null);
          if (res.root) setWorkspaceRoot(res.root);
          setDirPath(res.path ?? rel);
          setEntries(res.entries ?? []);
          setTruncated(Boolean(res.truncated));
        } catch (firstErr) {
          if (isAbs) {
            await loadViaPortal(targetPath);
          } else {
            throw firstErr;
          }
        }
      } catch (e) {
        if (seq !== reqSeqRef.current) return;
        if (swrKey) sharedMobileDirSwrCache.delete(swrKey);
        setError(friendlyError(e));
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [agent.cwd, agent.deviceId, agent.key, workspaceRoot],
  );

  // Initial load or reload when agent / hidden filter changes while active
  useEffect(() => {
    if (!active) return;
    void loadDirectory(externalDir ?? dirPath, {
      hidden: showHidden,
      forcePortal: Boolean(externalDir),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, agent.key, showHidden]);

  // Handle external directory jump requests (e.g. from MobileFileViewerModal "所在目录")
  useEffect(() => {
    if (!jumpDir || jumpDir.seq === lastJumpSeqRef.current) return;
    lastJumpSeqRef.current = jumpDir.seq;
    setFilterQuery("");
    void loadDirectory(jumpDir.path, { hidden: showHidden });
  }, [jumpDir, loadDirectory, showHidden]);

  const navigateTo = useCallback(
    (nextPath: string, forcePortal = false) => {
      setFilterQuery("");
      void loadDirectory(nextPath, { hidden: showHidden, forcePortal });
    },
    [loadDirectory, showHidden],
  );

  const onRefresh = useCallback(() => {
    void loadDirectory(externalDir ?? dirPath, {
      hidden: showHidden,
      isRefresh: true,
      forcePortal: Boolean(externalDir),
    });
  }, [dirPath, externalDir, loadDirectory, showHidden]);

  const navigateUp = useCallback(() => {
    if (externalDir) {
      if (externalParentDir) navigateTo(externalParentDir, true);
      else navigateTo("", false);
      return;
    }
    if (!dirPath) return;
    const parent = parentDirOf(dirPath);
    navigateTo(parent === "/" ? "" : parent, false);
  }, [dirPath, externalDir, externalParentDir, navigateTo]);

  const breadcrumbs = useMemo(() => {
    if (externalDir) {
      const normalized = externalDir.replace(/\\/g, "/");
      const parts = normalized.split("/").filter(Boolean);
      const list: Array<{ label: string; path: string; portal: boolean }> = [
        { label: "/", path: "/", portal: true },
      ];
      let acc = "";
      for (const seg of parts) {
        acc += `/${seg}`;
        list.push({ label: seg, path: acc, portal: true });
      }
      return list;
    }
    const list: Array<{ label: string; path: string; portal: boolean }> = [
      { label: "根目录", path: "", portal: false },
    ];
    if (dirPath) {
      const segments = dirPath.split("/").filter(Boolean);
      let acc = "";
      for (const seg of segments) {
        acc = acc ? `${acc}/${seg}` : seg;
        list.push({ label: seg, path: acc, portal: false });
      }
    }
    return list;
  }, [dirPath, externalDir]);

  const sortedEntries = useMemo(() => {
    const q = filterQuery.trim().toLowerCase();
    const list = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;
    return [...list].sort((a, b) => {
      const ad = a.kind === "dir" ? 0 : 1;
      const bd = b.kind === "dir" ? 0 : 1;
      if (ad !== bd) return ad - bd;
      return a.name.localeCompare(b.name, "en", { numeric: true, sensitivity: "base" });
    });
  }, [entries, filterQuery]);

  const resolveEntryPath = useCallback(
    (entry: FileEntry): string => {
      if (externalDir) {
        if (entry.path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(entry.path)) return entry.path;
        const base = externalDir.replace(/\/+$/, "");
        return `${base}/${entry.name}`;
      }
      return entry.path || (dirPath ? `${dirPath}/${entry.name}` : entry.name);
    },
    [dirPath, externalDir],
  );

  const siblingImageTargets = useMemo<ParsedFileTarget[]>(() => {
    const out: ParsedFileTarget[] = [];
    for (const entry of sortedEntries) {
      if (entry.kind !== "file" || entry.private || !isMobileImagePath(entry.name)) continue;
      const targetPath = resolveEntryPath(entry);
      const isAbsolute = targetPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(targetPath);
      out.push({
        path: targetPath,
        displayName: entry.name,
        dirPath: parentDirOf(targetPath),
        isAbsolute,
      });
    }
    return out;
  }, [resolveEntryPath, sortedEntries]);

  const handlePressEntry = useCallback(
    (entry: FileEntry) => {
      if (entry.kind === "dir") {
        const nextPath = resolveEntryPath(entry);
        navigateTo(nextPath, Boolean(externalDir));
        return;
      }
      if (entry.kind === "link") return;
      const targetPath = resolveEntryPath(entry);
      const isAbsolute = targetPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(targetPath);
      const target: ParsedFileTarget = {
        path: targetPath,
        displayName: entry.name,
        dirPath: parentDirOf(targetPath),
        isAbsolute,
      };
      onOpenFile(target, isMobileImagePath(entry.name) ? { siblingImages: siblingImageTargets } : undefined);
    },
    [externalDir, navigateTo, onOpenFile, resolveEntryPath, siblingImageTargets],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteEntry || deleting) return;
    const target = deleteEntry;
    const relPath = normalizeRelPath(resolveEntryPath(target));
    if (!relPath) return;
    setDeleting(true);
    try {
      await call(agent.deviceId, "files.delete", {
        agent: agent.key,
        path: relPath,
        recursive: target.kind === "dir",
      });
      const parentRel = normalizeRelPath(parentDirOf(relPath));
      for (const rootCand of new Set([workspaceRoot, agent.cwd])) {
        sharedMobileDirSwrCache.invalidateWorkspacePath(agent.deviceId, rootCand, relPath, {
          includeDescendants: target.kind === "dir",
        });
        sharedMobileDirSwrCache.invalidateWorkspacePath(agent.deviceId, rootCand, parentRel);
      }
      setDeleteEntry(null);
      setToastMsg(target.kind === "dir" ? `已删除文件夹 ${target.name}` : `已删除 ${target.name}`);
      await loadDirectory(externalDir ?? dirPath, {
        hidden: showHidden,
        forcePortal: Boolean(externalDir),
      });
    } catch (e) {
      setToastMsg(friendlyError(e));
    } finally {
      setDeleting(false);
    }
  }, [agent.deviceId, agent.key, deleteEntry, deleting, dirPath, externalDir, loadDirectory, resolveEntryPath, showHidden]);

  const gitBadgeStyle = (code: GitFileStatusCode) =>
    code === "M" || code === "R" ? { fg: p.warn, bg: p.warnContainer }
      : code === "A" ? { fg: p.mint, bg: p.mintContainer }
      : code === "D" || code === "U" ? { fg: p.error, bg: p.errorContainer }
      : { fg: p.muted, bg: p.surface3 };

  const renderEntry: ListRenderItem<FileEntry> = useCallback(
    ({ item }) => {
      const badge = resolveMobileFileBadgeMeta({ name: item.name, kind: item.kind, private: item.private }, p);
      const gitBadge = item.gitStatus ? gitBadgeStyle(item.gitStatus) : null;
      const sizeText = item.kind === "file" ? humanBytes(item.size) : item.kind === "link" ? "外部链接" : "";
      const mtimeText = formatMobileFileMtime(item.mtime);
      const metaParts = [sizeText, mtimeText].filter(Boolean);
      const canActOnRow = !externalDir && !item.private && item.kind !== "link";

      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${item.kind === "dir" ? "文件夹" : "文件"} ${item.name}`}
          onPress={() => handlePressEntry(item)}
          onLongPress={canActOnRow ? () => setActionEntry(item) : undefined}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", gap: 10, minHeight: 52,
            paddingLeft: space.md, paddingRight: canActOnRow ? 6 : space.md, paddingVertical: 8,
            borderRadius: radius.md, backgroundColor: pressed ? p.surface3 : p.surface,
            borderWidth: 1, borderColor: p.divider, marginBottom: 6,
            opacity: item.private || item.kind === "link" ? 0.65 : 1,
          })}
        >
          <View style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: badge.bg, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
            <MaterialCommunityIcons name={badge.icon} size={18} color={badge.fg} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, minWidth: 0, color: p.ink, fontFamily: item.kind === "dir" ? fonts.bodyBold : fonts.bodySemi, fontSize: 13.5 }}>
                {item.name}
              </Text>
              {item.private ? <MaterialCommunityIcons name="lock-outline" size={12} color={p.faint} /> : null}
              {item.symlink ? <MaterialCommunityIcons name="link-variant" size={12} color={p.faint} /> : null}
            </View>
            {metaParts.length > 0 ? (
              <Text numberOfLines={1} style={{ color: p.faint, fontFamily: fonts.mono, fontSize: 11 }}>
                {metaParts.join(" · ")}
              </Text>
            ) : null}
          </View>
          {gitBadge && item.gitStatus ? (
            <View style={{ minWidth: 22, paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.xs, backgroundColor: gitBadge.bg, alignItems: "center" }}>
              <Text style={{ color: gitBadge.fg, fontFamily: fonts.monoBold, fontSize: 11 }}>{item.gitStatus}</Text>
            </View>
          ) : null}
          {canActOnRow ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`更多操作 ${item.name}`}
              hitSlop={4}
              onPress={() => setActionEntry(item)}
              style={({ pressed }) => ({ width: 36, height: 40, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
            >
              <MaterialCommunityIcons name="dots-vertical" size={17} color={p.faint} />
            </Pressable>
          ) : null}
          {item.kind === "dir" ? <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} /> : null}
        </Pressable>
      );
    },
    [externalDir, handlePressEntry, p],
  );

  const canGoUp = Boolean(externalDir ? externalParentDir : dirPath);
  const breadcrumbKey = breadcrumbs.map((b) => b.path).join("/");
  useEffect(() => {
    const timer = setTimeout(() => breadcrumbScrollRef.current?.scrollToEnd?.({ animated: true }), 30);
    return () => clearTimeout(timer);
  }, [breadcrumbKey]);

  return (
    <View style={{ flex: 1, minHeight: 0, paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, marginBottom: space.xs }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回上一级目录"
          disabled={!canGoUp}
          onPress={navigateUp}
          style={({ pressed }) => ({ width: 40, height: 40, borderRadius: radius.sm, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: 1, borderColor: p.divider, opacity: canGoUp ? 1 : 0.4 })}
        >
          <MaterialCommunityIcons name="arrow-up" size={18} color={p.ink} />
        </Pressable>

        <ScrollView
          ref={breadcrumbScrollRef}
          horizontal
          showsHorizontalScrollIndicator={false}
          onContentSizeChange={() => breadcrumbScrollRef.current?.scrollToEnd?.({ animated: false })}
          contentContainerStyle={{ alignItems: "center", gap: 2, paddingHorizontal: 6 }}
          style={{ flex: 1, minHeight: 40, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}
        >
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <View key={`${crumb.path}-${idx}`} style={{ flexDirection: "row", alignItems: "center" }}>
                {idx > 0 ? <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint} /> : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`打开目录 ${crumb.label}`}
                  onPress={() => navigateTo(crumb.path, crumb.portal)}
                  style={({ pressed }) => ({ paddingHorizontal: 8, paddingVertical: 6, borderRadius: radius.xs, backgroundColor: isLast ? p.surface : pressed ? p.surface3 : "transparent", borderWidth: isLast ? 1 : 0, borderColor: isLast ? p.divider : "transparent" })}
                >
                  <Text numberOfLines={1} style={{ color: isLast ? p.ink : p.accentText, fontFamily: isLast ? fonts.bodyBold : fonts.bodySemi, fontSize: 12.5 }}>
                    {crumb.label}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </ScrollView>

        {externalDir ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="回到工作区根目录"
            onPress={() => navigateTo("", false)}
            style={({ pressed }) => ({ height: 40, paddingHorizontal: 10, borderRadius: radius.sm, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: pressed ? p.surface3 : p.accentContainer, borderWidth: 1, borderColor: p.divider })}
          >
            <MaterialCommunityIcons name="home-outline" size={15} color={p.accentText} />
            <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>工作区</Text>
          </Pressable>
        ) : null}
      </View>

      {/* Search filter + Hidden toggle */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, marginBottom: space.sm }}>
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            height: 40,
            paddingHorizontal: space.sm,
            borderRadius: radius.sm,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <MaterialCommunityIcons name="magnify" size={16} color={p.faint} />
          <TextInput
            value={filterQuery}
            onChangeText={setFilterQuery}
            placeholder="筛选当前目录文件名…"
            placeholderTextColor={p.faint}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            style={{
              flex: 1,
              color: p.ink,
              fontFamily: fonts.body,
              fontSize: 13,
              paddingVertical: 0,
            }}
          />
          {filterQuery ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清空筛选"
              onPress={() => setFilterQuery("")}
              hitSlop={6}
            >
              <MaterialCommunityIcons name="close-circle" size={15} color={p.faint} />
            </Pressable>
          ) : null}
        </View>

        <Pressable
          accessibilityRole="switch"
          accessibilityState={{ checked: showHidden }}
          accessibilityLabel={showHidden ? "隐藏点文件" : "显示隐藏文件"}
          onPress={() => setShowHidden((v) => !v)}
          style={({ pressed }) => ({
            height: 40,
            paddingHorizontal: 11,
            borderRadius: radius.sm,
            flexDirection: "row",
            alignItems: "center",
            gap: 5,
            backgroundColor: showHidden ? p.accentContainer : pressed ? p.surface3 : p.surface2,
            borderWidth: 1,
            borderColor: showHidden ? p.accentText : p.divider,
          })}
        >
          <MaterialCommunityIcons
            name={showHidden ? "eye-outline" : "eye-off-outline"}
            size={15}
            color={showHidden ? p.accentText : p.muted}
          />
          <Text
            style={{
              color: showHidden ? p.accentText : p.muted,
              fontFamily: fonts.bodySemi,
              fontSize: 12,
            }}
          >
            隐藏
          </Text>
        </Pressable>
      </View>

      {/* Main directory listing */}
      {loading && entries.length === 0 ? (
        <View testID="mobile-file-browser-skeleton" style={{ flex: 1, paddingTop: 2, gap: 6 }}>
          {(["58%", "72%", "46%", "66%", "52%"] as const).map((w, idx) => (
            <View key={idx} style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 52, paddingHorizontal: space.md, paddingVertical: 8, borderRadius: radius.md, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}>
              <View style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: p.surface2 }} />
              <View style={{ flex: 1, gap: 6 }}>
                <View style={{ width: w, height: 12, borderRadius: 6, backgroundColor: p.surface2 }} />
                <View style={{ width: "32%", height: 9, borderRadius: 5, backgroundColor: p.surface3 }} />
              </View>
            </View>
          ))}
        </View>
      ) : error && entries.length === 0 ? (
        <View style={{ flex: 1, justifyContent: "center" }}>
          <EmptyState
            mood="waiting"
            title="目录读取失败"
            body={error}
            action={
              <PocketButton variant="soft" size="sm" onPress={onRefresh}>
                重试
              </PocketButton>
            }
          />
        </View>
      ) : (
        <View style={{ flex: 1, minHeight: 0 }}>
          {error ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: space.sm,
                paddingVertical: 6,
                marginBottom: space.xs,
                borderRadius: radius.xs,
                backgroundColor: p.errorContainer,
              }}
            >
              <MaterialCommunityIcons name="alert-circle-outline" size={14} color={p.error} />
              <Text numberOfLines={2} style={{ flex: 1, color: p.error, fontSize: 12 }}>
                {error}
              </Text>
            </View>
          ) : null}
          <FlashList
            data={sortedEntries}
            keyExtractor={(item) => `${item.kind}:${item.path || item.name}`}
            renderItem={renderEntry}
            refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} colors={[p.primary]} />}
            contentContainerStyle={{ paddingBottom: bottomInset + space.xl }}
            ListFooterComponent={
              truncated ? (
                <Text style={{ textAlign: "center", color: p.faint, fontSize: 11.5, paddingVertical: space.sm }}>
                  目录条目较多，已显示前 {entries.length} 项
                </Text>
              ) : null
            }
            ListEmptyComponent={
              <EmptyState
                mood="sleepy"
                title={filterQuery ? "没有匹配的文件" : "空目录"}
                body={filterQuery ? `当前目录下没有包含「${filterQuery}」的条目` : "这个目录下还没有可显示的文件"}
              />
            }
            keyboardShouldPersistTaps="handled"
          />
        </View>
      )}
      <PocketActionSheet
        visible={actionEntry !== null}
        onDismiss={() => setActionEntry(null)}
        title={actionEntry?.name ?? ""}
        sub={actionEntry ? resolveEntryPath(actionEntry) : undefined}
        actions={
          actionEntry
            ? [
                {
                  key: "copy",
                  label: "复制路径",
                  icon: "content-copy",
                  onPress: () => {
                    const targetPath = resolveEntryPath(actionEntry);
                    void Clipboard.setStringAsync(targetPath).then(() => {
                      setToastMsg("已复制路径");
                    });
                  },
                },
                {
                  key: "delete",
                  label: actionEntry.kind === "dir" ? "删除文件夹" : "删除文件",
                  sub: actionEntry.kind === "dir" ? "递归删除文件夹及内部全部内容" : "永久删除该文件，不可撤销",
                  icon: "trash-can-outline",
                  danger: true,
                  disabled: hasGitPathSegment(resolveEntryPath(actionEntry)),
                  onPress: () => setDeleteEntry(actionEntry),
                },
              ]
            : []
        }
      />
      <PocketDialog
        visible={deleteEntry !== null}
        onDismiss={() => {
          if (!deleting) setDeleteEntry(null);
        }}
        title={deleteEntry?.kind === "dir" ? "删除文件夹" : "删除文件"}
        body={
          deleteEntry
            ? deleteEntry.kind === "dir"
              ? `确定删除「${resolveEntryPath(deleteEntry)}」？将递归删除该文件夹及其内全部内容，此操作不可撤销。`
              : `确定删除「${resolveEntryPath(deleteEntry)}」？删除后无法撤销。`
            : undefined
        }
        actions={[
          {
            label: "取消",
            tone: "ghost",
            disabled: deleting,
            onPress: () => setDeleteEntry(null),
          },
          {
            label: deleting ? "删除中…" : "确认删除",
            tone: "danger",
            loading: deleting,
            disabled: deleting,
            onPress: () => void handleConfirmDelete(),
          },
        ]}
      />
      <PocketToast
        visible={Boolean(toastMsg)}
        message={toastMsg}
        tone="info"
        duration={1800}
        bottom={bottomInset + 20}
        onDismiss={() => setToastMsg(null)}
      />
    </View>
  );
}

// ---------------------------------------------------------------------------
// Memoized syntax-highlighted code row for FlashList virtualization
// ---------------------------------------------------------------------------

interface CodeLineItem {
  lineNumber: number;
  text: string;
}

interface CodeRowExtra {
  lang: string;
  syntaxColors: Record<SyntaxTokenKind, string>;
  gutterWidth: number;
  fontSize: number;
  lineHeight: number;
  softWrap: boolean;
  highlightStart?: number;
  highlightEnd?: number;
  activeSearchLine?: number;
  searchQueryLower: string;
  p: Palette;
}

const CodeLineRow = memo(function CodeLineRow({
  item,
  extra,
}: {
  item: CodeLineItem;
  extra: CodeRowExtra;
}) {
  const { p, lang, syntaxColors, gutterWidth, fontSize, lineHeight, softWrap } = extra;
  const spans = useMemo(() => tokenizeCodeLine(item.text, lang), [item.text, lang]);
  const isRangeHit =
    extra.highlightStart !== undefined &&
    item.lineNumber >= extra.highlightStart &&
    item.lineNumber <= (extra.highlightEnd ?? extra.highlightStart);
  const isActiveSearch = extra.activeSearchLine === item.lineNumber;
  const isSearchMatch =
    !isActiveSearch &&
    extra.searchQueryLower.length > 0 &&
    item.text.toLowerCase().includes(extra.searchQueryLower);

  const diffKind = lang === "diff" && spans.length > 0 ? spans[0]?.kind : undefined;
  let rowBg = "transparent";
  if (isActiveSearch) {
    rowBg = p.warnContainer;
  } else if (isRangeHit) {
    rowBg = p.accentContainer;
  } else if (isSearchMatch) {
    rowBg = p.surface3;
  } else if (diffKind === "diffAdd") {
    rowBg = p.dark ? "rgba(34, 197, 94, 0.14)" : "rgba(22, 163, 74, 0.10)";
  } else if (diffKind === "diffDel") {
    rowBg = p.dark ? "rgba(239, 68, 68, 0.16)" : "rgba(220, 38, 38, 0.10)";
  } else if (diffKind === "diffHunk") {
    rowBg = p.accentContainer;
  }

  const lineContent = (
    <Text
      selectable
      style={{
        fontFamily: fonts.mono,
        fontSize,
        lineHeight,
        color: p.ink,
        flexShrink: softWrap ? 1 : 0,
      }}
    >
      {spans.length === 0
        ? " "
        : spans.map((sp, idx) => (
            <Text key={idx} style={{ color: syntaxColors[sp.kind] ?? p.ink }}>
              {sp.text}
            </Text>
          ))}
    </Text>
  );

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "flex-start",
        backgroundColor: rowBg,
        borderLeftWidth: isRangeHit ? 3 : isActiveSearch ? 3 : 0,
        borderLeftColor: isActiveSearch ? p.warn : p.accentText,
        paddingRight: space.md,
        minHeight: lineHeight + 2,
      }}
    >
      <View
        style={{
          width: gutterWidth,
          paddingRight: 9,
          paddingLeft: isRangeHit || isActiveSearch ? 5 : 8,
          borderRightWidth: 1,
          borderRightColor: p.divider,
          backgroundColor: isRangeHit || isActiveSearch ? "transparent" : p.surface2,
          alignItems: "flex-end",
          alignSelf: "stretch",
          flexShrink: 0,
        }}
      >
        <Text
          style={{
            fontFamily: fonts.mono,
            fontSize: Math.max(10.5, fontSize - 1),
            lineHeight,
            color: isRangeHit ? p.accentText : isActiveSearch ? p.warn : p.faint,
          }}
        >
          {item.lineNumber}
        </Text>
      </View>
      {softWrap ? (
        <View style={{ flex: 1, minWidth: 0, paddingLeft: 12, paddingVertical: 1 }}>{lineContent}</View>
      ) : (
        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ paddingLeft: 12, paddingRight: space.lg, paddingVertical: 1 }}
          style={{ flex: 1 }}
        >
          {lineContent}
        </ScrollView>
      )}
    </View>
  );
});

// ---------------------------------------------------------------------------
// MobileFileViewerModal
// ---------------------------------------------------------------------------

const DIRECT_FILE_PROBE_TIMEOUT_MS = 1500;
const HTTP_URL_PREFIX_RE = /^https?:\/\//i;

export interface MobileFileViewerModalProps {
  visible: boolean;
  agent: Agent;
  target: ParsedFileTarget | null;
  siblingImages?: readonly ParsedFileTarget[];
  onSelectTarget?: (next: ParsedFileTarget) => void;
  onDismiss: () => void;
  onOpenFolder?: (dirPath: string) => void;
  onDeleted?: (path: string) => void;
}

export function MobileFileViewerModal({
  visible,
  agent,
  target,
  siblingImages,
  onSelectTarget,
  onDismiss,
  onOpenFolder,
  onDeleted,
}: MobileFileViewerModalProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const textScale = useSettings((s) => s.textScale);

  const [activeTarget, setActiveTarget] = useState<ParsedFileTarget | null>(target);
  const [slice, setSlice] = useState<FileReadSlice | null>(null);
  const readKey = imageReadKey(agent.deviceId, agent.key, activeTarget?.path ?? "");
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [fullText, setFullText] = useState<string>("");
  const [binaryBytes, setBinaryBytes] = useState<Uint8Array | null>(null);
  const [directFileUrl, setDirectFileUrl] = useState<string | null>(null);
  const [binaryCachedReady, setBinaryCachedReady] = useState(false);
  const [binaryCaching, setBinaryCaching] = useState(false);
  const [binaryCacheError, setBinaryCacheError] = useState<string | null>(null);
  const [parsedTable, setParsedTable] = useState<TablePreviewData | null>(null);
  const [parsedDoc, setParsedDoc] = useState<DocPreviewData | null>(null);
  const [parsedSlides, setParsedSlides] = useState<SlidePreviewData | null>(null);
  const [pdfPageCount, setPdfPageCount] = useState<number | null>(null);
  const [binaryParseErr, setBinaryParseErr] = useState<string | null>(null);
  const { openRemote, remotePanel, mediaScope } = useMobileRemoteLinks(agent, visible, readKey, { call, getDirectTransportInfo: relayLink.getDirectTransportInfo, useLive, useSettings });
  const [mediaMeta, setMediaMeta] = useState<{
    scope: string;
    expiresAt?: number;
    streamUrl: string | null;
    streamSource: MobileMediaStreamSource;
    size: number;
    mime: string;
    cacheKey: string;
    fileName: string;
    cachedReady: boolean;
  } | null>(null);
  const [relayCaching, setRelayCaching] = useState(false);
  const [relayCacheError, setRelayCacheError] = useState<string | null>(null);
  const [loadNotice, setLoadNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<FileFullLoadProgress | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryRev, setRetryRev] = useState(0);
  const [previewRoute, setPreviewRoute] = useState<FileTransferRoute | null>(null);

  const [softWrap, setSoftWrap] = useState(true);
  const [previewMode, setPreviewMode] = useState<"preview" | "source">("preview");
  const [jsonAsTable, setJsonAsTable] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatchIdx, setSearchMatchIdx] = useState(0);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const [imgScale, setImgScale] = useState(MOBILE_LIGHTBOX_FIT_ZOOM);
  const [imgRotation, setImgRotation] = useState(0);
  const [imgChecker, setImgChecker] = useState(false);
  const [imgNatural, setImgNatural] = useState<LightboxSize | null>(null);
  const [imgStage, setImgStage] = useState<LightboxSize>({ w: 0, h: 0 });
  const [lightboxState, setLightboxState] = useState<{
    items: MobileLightboxItem[];
    index: number;
    useSiblingGallery?: boolean;
  } | null>(null);

  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [conflictState, setConflictState] = useState<MobileFileConflictState>(createInitialFileConflictState);
  const [conflictSheetComp, setConflictSheetComp] = useState<ComponentType<MobileFileConflictSheetProps> | null>(() => cachedConflictSheet);
  const [discardOpen, setDiscardOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editorKb, setEditorKb] = useState<{ visible: boolean; height: number; screenY: number }>({ visible: false, height: 0, screenY: 0 });
  const [editorBox, setEditorBox] = useState<{ bottomY: number | null; height: number | null }>({ bottomY: null, height: null });
  const pendingDismissAfterDiscardRef = useRef(false);
  const savingRef = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const conflictCommitRef = useRef(false);
  const editorContainerRef = useRef<ComponentRef<typeof View>>(null);

  const dispatchConflict = useCallback((action: MobileFileConflictAction) => {
    setConflictState((prev) => reduceFileConflictState(prev, action));
  }, []);

  const listRef = useRef<FlashListRef<CodeLineItem>>(null);
  const abortRef = useRef<AbortController | null>(null);
  const relayAbortRef = useRef<AbortController | null>(null);
  const relayInFlightRef = useRef(false);
  const openAfterCacheRef = useRef(false);
  const scrolledKeyRef = useRef<string | null>(null);

  useEffect(() => {
    setActiveTarget(target);
  }, [target]);

  const openCachedMedia = useCallback(
    async (meta: { cacheKey: string; fileName: string; mime: string }) => {
      const opener = PocketNative?.openCachedMediaFile;
      if (!opener) {
        setToastMsg("当前客户端版本暂不支持本地缓存播放，请更新客户端或在局域网直连下打开");
        return;
      }
      try {
        const opened = await opener(meta.cacheKey, meta.fileName, meta.mime);
        if (!opened) setToastMsg("无法调起系统播放器");
      } catch (e) {
        setToastMsg("无法调起系统播放器");
      }
    },
    [],
  );

  const startRelayMediaDownload = useCallback(
    async (
      meta: NonNullable<typeof mediaMeta>,
      opts?: { openWhenDone?: boolean },
    ) => {
      if (!activeTarget || meta.scope !== mediaScope || !visible) return;
      if (opts?.openWhenDone) openAfterCacheRef.current = true;
      if (meta.cachedReady) {
        if (openAfterCacheRef.current) {
          openAfterCacheRef.current = false;
          await openCachedMedia(meta);
        }
        return;
      }
      const writeChunk = PocketNative?.writeMediaCacheChunk;
      const commitFile = PocketNative?.commitMediaCacheFile;
      if (!writeChunk || !commitFile) {
        if (opts?.openWhenDone) {
          openAfterCacheRef.current = false;
          setToastMsg("当前客户端版本暂不支持中继缓存播放，请更新客户端或在局域网直连下打开");
        }
        return;
      }
      if (meta.size > MOBILE_RELAY_MEDIA_MAX_BYTES) {
        setRelayCacheError("文件超过中继缓存上限（128 MB），请在局域网直连下播放");
        openAfterCacheRef.current = false;
        return;
      }
      if (relayInFlightRef.current) return;

      relayAbortRef.current?.abort();
      const ctrl = new AbortController();
      relayAbortRef.current = ctrl;
      relayInFlightRef.current = true;
      setRelayCaching(true);
      setRelayCacheError(null);
      setProgress({ loadedBytes: 0, totalBytes: meta.size, chunksLoaded: 0 });

      try {
        const loaded = await downloadMobileMediaCacheWithRtcOrRelay({
          expectedSize: meta.size, signal: ctrl.signal, hasDirectRtc: Boolean(relayLink.hasDirectRtcFileTransfer?.(agent.deviceId)),
          getTicket: () => call(agent.deviceId, "portal.fileTicket", { agent: agent.key, path: activeTarget.path }),
          rtcGetFile: (req, getOpts) => relayLink.directRtcGetFile ? relayLink.directRtcGetFile(agent.deviceId, req, getOpts) : Promise.resolve(null),
          readChunk: ({ offset, length }) => call(agent.deviceId, "files.readChunk", { agent: agent.key, path: activeTarget.path, offset, length }),
          writeChunk: (offset, base64, truncate) => writeChunk(meta.cacheKey, meta.fileName, offset, base64, truncate),
          commitFile: (expectedSize) => commitFile(meta.cacheKey, meta.fileName, expectedSize),
          onProgress: (prog) => { if (!ctrl.signal.aborted) setProgress(prog); },
        });
        if (ctrl.signal.aborted) return;
        if (loaded.route === "webrtc") setPreviewRoute("webrtc");
        const nextMime = inferMobileMediaMime(activeTarget.path, loaded.mime || meta.mime);
        const readyMeta = {
          ...meta,
          mime: nextMime,
          size: loaded.size || meta.size,
          cachedReady: true,
        };
        setMediaMeta((prev) =>
          prev && prev.cacheKey === meta.cacheKey ? readyMeta : prev,
        );
        if (openAfterCacheRef.current) {
          openAfterCacheRef.current = false;
          await openCachedMedia(readyMeta);
        }
      } catch (e) {
        if (ctrl.signal.aborted || isAbortError(e)) return;
        openAfterCacheRef.current = false;
        setRelayCacheError(sourceFailureMessage(e));
      } finally {
        relayInFlightRef.current = false;
        if (relayAbortRef.current === ctrl) relayAbortRef.current = null;
        if (!ctrl.signal.aborted) {
          setRelayCaching(false);
          setProgress(null);
        }
      }
    },
    [activeTarget, agent.deviceId, agent.key, mediaScope, openCachedMedia, visible],
  );
  const startRelayMediaDownloadRef = useRef(startRelayMediaDownload);
  startRelayMediaDownloadRef.current = startRelayMediaDownload;

  useEffect(() => {
    if (!visible || !activeTarget) {
      abortRef.current?.abort();
      abortRef.current = null;
      relayAbortRef.current?.abort();
      relayAbortRef.current = null;
      relayInFlightRef.current = false;
      openAfterCacheRef.current = false;
      return;
    }

    abortRef.current?.abort();
    relayAbortRef.current?.abort();
    relayAbortRef.current = null;
    relayInFlightRef.current = false;
    openAfterCacheRef.current = false;
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setSlice(null);
    setLoadedKey(null);
    setFullText("");
    setBinaryBytes(null);
    setDirectFileUrl(null);
    setBinaryCachedReady(false);
    setBinaryCaching(false);
    setBinaryCacheError(null);
    setParsedTable(null);
    setParsedDoc(null);
    setParsedSlides(null);
    setPdfPageCount(null);
    setBinaryParseErr(null);
    setMediaMeta(null);
    setRelayCaching(false);
    setRelayCacheError(null);
    setLoadNotice(null);
    setProgress(null);
    setError(null);
    setLoading(true);
    setSearchQuery("");
    setSearchMatchIdx(0);
    setSearchOpen(false);
    setEditing(false);
    draftRef.current = "";
    setDraft("");
    savingRef.current = false;
    setSaving(false);
    setConflictState(createInitialFileConflictState());
    conflictCommitRef.current = false;
    setEditorKb({ visible: false, height: 0, screenY: 0 });
    setDiscardOpen(false);
    setDeleteOpen(false);
    setDeleting(false);
    setImgScale(MOBILE_LIGHTBOX_FIT_ZOOM);
    setImgRotation(0);
    setImgNatural(null);
    setJsonAsTable(false);
    pendingDismissAfterDiscardRef.current = false;
    setPreviewMode(activeTarget.lineStart ? "source" : "preview");
    scrolledKeyRef.current = null;

    if (resolveMobileRemoteLink(activeTarget.path).kind !== "other") {
      setLoading(false);
      setError("此链接需要在来源电脑打开。");
      return;
    }
    if (isMobileStreamableMediaPath(activeTarget.path)) {
      const targetPath = activeTarget.path;
      const targetName = activeTarget.displayName || targetPath.split(/[\\/]/).filter(Boolean).pop() || "media";
      const targetIsAudio = isMobileAudioPath(targetPath);
      const targetIsVideo = isMobileVideoPath(targetPath);
      const trace = createMobileFilePreviewTrace({ pathOrName: targetPath, hasDirect: Boolean(getDirectEndpoint(agent.deviceId)) });
      setPreviewRoute(getDirectEndpoint(agent.deviceId) ? "http-p2p" : "relay-stream");

      void (async () => {
        try {
          trace.stage("ticket", getDirectEndpoint(agent.deviceId) ? "http-p2p" : "relay-stream");
          const ticket = checkedMobileMediaTicket(await call(agent.deviceId, "portal.fileTicket", { agent: agent.key, path: targetPath }), Date.now());
          if (ctrl.signal.aborted) return;

          const endpoint = getDirectEndpoint(agent.deviceId);
          const ep = usableMobileMediaEndpoint(endpoint) ? endpoint : null;
          const relayServer = useSettings.getState().server;
          const relayToken = await loadToken();
          if (ctrl.signal.aborted) return;

          const resolvedStream = await resolveMobileMediaStreamSource({
            endpoint: ep, ticket, server: relayServer, token: relayToken, deviceId: agent.deviceId, agent: agent.key,
            path: targetPath, prefix: DIRECT_PORTAL_FS_PREFIX, directTimeoutMs: DIRECT_FILE_PROBE_TIMEOUT_MS,
            signal: ctrl.signal, onMissingEndpoint: () => ensureDirectLinkNow(agent.deviceId),
          });
          if (ctrl.signal.aborted) return;

          if (!isAuthorizedMobileStream(resolvedStream, ep, ticket, relayServer, DIRECT_PORTAL_FS_PREFIX, RELAY_PORTAL_STREAM_PREFIX, Date.now())) throw { code: "invalid" };
          const expiresAt = resolvedStream.source === "direct" ? ticket.expiresAt : resolvedStream.expiresAt;
          const streamUrl = resolvedStream.streamUrl;
          const resolvedSize = resolvedStream.size ?? ticket.size;
          const resolvedMime = inferMobileMediaMime(targetPath, resolvedStream.mime || ticket.mime);
          const cacheKey = buildMobileMediaCacheKey(mediaScope, targetPath, resolvedSize);
          const hasNativeCache = Boolean(PocketNative?.writeMediaCacheChunk && PocketNative?.commitMediaCacheFile && PocketNative?.openCachedMediaFile);
          const alreadyCached = Boolean(hasNativeCache && PocketNative?.mediaCacheHas?.(cacheKey, targetName, resolvedSize));
          const route: FileTransferRoute = resolvedStream.source === "direct" ? "http-p2p" : "relay-stream";
          setPreviewRoute(route);
          trace.stage("first_byte", route, { bytes: resolvedSize });
          const meta = { scope: mediaScope, expiresAt, streamUrl, streamSource: resolvedStream.source, size: resolvedSize, mime: resolvedMime, cacheKey, fileName: targetName, cachedReady: alreadyCached };
          setMediaMeta(meta);
          setLoading(false);
          trace.ready(route, { bytes: resolvedSize });

          if (!alreadyCached && shouldAutoLoadMobileMediaViaRelay({ streamUrl, isAudio: targetIsAudio, isVideo: targetIsVideo, size: resolvedSize, hasNativeCache })) {
            void startRelayMediaDownloadRef.current(meta, { openWhenDone: false });
          }
        } catch (e) {
          if (ctrl.signal.aborted || isAbortError(e)) return;
          const message = sourceFailureMessage(e);
          trace.error(getDirectEndpoint(agent.deviceId) ? "http-p2p" : "relay-stream", "fetch_start", new Error(message), true);
          setError(message);
          setLoading(false);
        }
      })();
      return () => {
        trace.cancel();
        ctrl.abort();
        relayAbortRef.current?.abort();
      };
    }

    const targetPath = activeTarget.path;
    const targetName = activeTarget.displayName || targetPath.split(/[\\/]/).filter(Boolean).pop() || "file";
    const trace = createMobileFilePreviewTrace({ pathOrName: targetPath, hasDirect: Boolean(getDirectEndpoint(agent.deviceId)) });
    setPreviewRoute("relay-rpc");

    void (async () => {
      try {
        trace.stage("fetch_start", "relay-rpc");
        const res = await loadFileFull(
          (() => {
            const viewerEpoch = getFullFileReadViewerEpoch();
            return async ({ offset, maxBytes }) => {
              assertFullFileReadViewerEpoch(viewerEpoch);
              const fileScope = { deviceId: agent.deviceId, agentKey: agent.key, cwd: agent.cwd, spaceId: agent.spaceId, viewerEpoch };
              const rawSlice = await call(agent.deviceId, "files.read", { agent: agent.key, path: targetPath, offset, maxBytes, ...buildConditionalFileReadParams(agent.deviceId, targetPath, offset, undefined, fileScope) });
              const resolved = resolveConditionalFileReadResult(agent.deviceId, targetPath, offset, undefined, rawSlice, fileScope);
              if (!resolved.retry) return resolved;
              return resolveConditionalFileReadResult(agent.deviceId, targetPath, offset, undefined, await call(agent.deviceId, "files.read", { agent: agent.key, path: targetPath, offset, maxBytes }), fileScope);
            };
          })(),
          { signal: ctrl.signal, onProgress: (prog) => setProgress(prog) },
        );
        if (ctrl.signal.aborted) return;
        trace.stage("first_byte", "relay-rpc", { bytes: res.slice.size });
        setLoadedKey(imageReadKey(agent.deviceId, agent.key, targetPath));
        setSlice(res.slice);
        setFullText(res.text);
        if (res.cappedBySafetyCeiling) setLoadNotice(`文件较大，已安全载入前 ${humanBytes(res.loadedBytes)}`);
        else if (res.partialError) setLoadNotice(`部分读取中断：${res.partialError.message}`);
        else if (res.stalled) setLoadNotice(`已加载 ${humanBytes(res.loadedBytes)}，后续分片未返回更多字节`);

        const kindGuess = detectMobilePreviewKind(targetPath, { mime: res.slice.mime, language: res.slice.language, binary: res.slice.binary, kind: res.slice.kind });
        let ticketPromise: Promise<RpcResult<"portal.fileTicket"> | null> | null = null;
        if (res.slice.binary || kindGuess === "html" || kindGuess === "pdf" || kindGuess === "image") {
          const cacheKey = buildMobileMediaCacheKey(agent.deviceId, targetPath, res.slice.size);
          if (PocketNative?.mediaCacheHas?.(cacheKey, targetName, res.slice.size)) setBinaryCachedReady(true);
          ticketPromise = call(agent.deviceId, "portal.fileTicket", { agent: agent.key, path: targetPath }).catch(() => null);
          const candidate = getDirectEndpoint(agent.deviceId);
          void ticketPromise
            .then((ticket) =>
              !ticket || ctrl.signal.aborted ? null : resolveMobileDirectMediaStreamUrl({
                endpoint: usableMobileMediaEndpoint(candidate) ? candidate : null,
                ticket: checkedMobileMediaTicket(ticket, Date.now()), prefix: DIRECT_PORTAL_FS_PREFIX,
                timeoutMs: DIRECT_FILE_PROBE_TIMEOUT_MS, signal: ctrl.signal, onMissingEndpoint: () => ensureDirectLinkNow(agent.deviceId),
              }),
            )
            .then((url) => { if (!ctrl.signal.aborted && url) setDirectFileUrl(url); })
            .catch(() => {});
        }

        let resolvedRoute: FileTransferRoute = "relay-rpc";
        if (shouldChunkFetchBinaryPreview(res.slice, targetPath, { mime: res.slice.mime, kind: res.slice.kind })) {
          const totalSize = Math.max(0, res.slice.size);
          setProgress({ loadedBytes: 0, totalBytes: totalSize, chunksLoaded: 0 });
          const downloaded = await downloadMobileBinaryPreviewWithRtcOrRelay({
            totalSize, maxTotalBytes: MOBILE_BINARY_PREVIEW_MAX_BYTES, initialChunkBytes: MOBILE_BINARY_CHUNK_REQUEST_BYTES,
            signal: ctrl.signal, decodeBase64: decodeBase64ToBytes, onProgress: (prog) => setProgress(prog),
            hasDirectRtc: Boolean(relayLink.hasDirectRtcFileTransfer?.(agent.deviceId)),
            getTicket: () => ticketPromise ?? call(agent.deviceId, "portal.fileTicket", { agent: agent.key, path: targetPath }).catch(() => null),
            rtcGetFile: (req, getOpts) => relayLink.directRtcGetFile ? relayLink.directRtcGetFile(agent.deviceId, req, getOpts) : Promise.resolve(null),
            readChunk: (offset, length) => call(agent.deviceId, "files.readChunk", { agent: agent.key, path: targetPath, offset, length }),
            fetchChunksFallback: fetchMobileFileChunksConcurrent,
          });
          if (ctrl.signal.aborted) return;
          if (downloaded.loadedBytes !== totalSize) throw new Error("文件未完整加载，请重试");
          resolvedRoute = downloaded.route;
          if (downloaded.route === "webrtc") setPreviewRoute("webrtc");
          if (downloaded.bytes.byteLength > 0) setBinaryBytes(downloaded.bytes);
        } else if (res.slice.base64 && !res.slice.truncated) {
          try { setBinaryBytes(decodeBase64ToBytes(res.slice.base64)); } catch { /* ignore */ }
        }
        trace.ready(resolvedRoute, { bytes: res.slice.size });
      } catch (e) {
        if (ctrl.signal.aborted || isAbortError(e)) return;
        trace.error("relay-rpc", "fetch_start", e, true);
        setError(friendlyError(e));
      } finally {
        if (!ctrl.signal.aborted) { setLoading(false); setProgress(null); }
      }
    })();

    return () => {
      trace.cancel();
      ctrl.abort();
      relayAbortRef.current?.abort();
    };
  }, [activeTarget, agent.deviceId, agent.key, mediaScope, retryRev, visible]);

  const previewKind = useMemo(
    () =>
      activeTarget
        ? detectMobilePreviewKind(activeTarget.path, {
            mime: slice?.mime,
            language: slice?.language,
            binary: slice?.binary,
            kind: slice?.kind,
          })
        : "code",
    [activeTarget, slice?.binary, slice?.kind, slice?.language, slice?.mime],
  );
  const fileExt = useMemo(() => (activeTarget ? getFileExtension(activeTarget.path) : ""), [activeTarget]);

  // Parse rich Office / Table / Doc / Slides / PDF structures from loaded bytes or text
  useEffect(() => {
    setParsedTable(null);
    setParsedDoc(null);
    setParsedSlides(null);
    setPdfPageCount(null);
    setBinaryParseErr(null);

    if (!activeTarget || !slice) return;
    try {
      if (previewKind === "table") {
        if (isMobileBinaryTablePath(activeTarget.path)) {
          if (!binaryBytes) return;
          if (fileExt === "xlsx") setParsedTable(parseXlsxBuffer(binaryBytes));
          else if (fileExt === "xls") setParsedTable(parseLegacyXlsBuffer(binaryBytes));
          else if (fileExt === "ods") setParsedTable(parseOdsBuffer(binaryBytes));
        } else if (fileExt === "jsonl" || fileExt === "ndjson") {
          setParsedTable(parseJsonTable(fullText, true));
        } else {
          const explicitDelim = fileExt === "tsv" ? "\t" : fileExt === "psv" ? "|" : undefined;
          setParsedTable(parseDelimitedTable(fullText, explicitDelim));
        }
      } else if (previewKind === "doc") {
        if (fileExt === "rtf") {
          if (fullText) setParsedDoc(parseRtfText(fullText));
        } else if (fileExt === "docx") {
          if (binaryBytes) setParsedDoc(parseDocxBuffer(binaryBytes));
        } else if (fileExt === "odt") {
          if (binaryBytes) setParsedDoc(parseOdtBuffer(binaryBytes));
        } else if (fileExt === "doc") {
          if (!slice.previewHtml && binaryBytes) {
            setParsedDoc(parseLegacyDocFallback(binaryBytes));
          }
        }
      } else if (previewKind === "slides") {
        if (binaryBytes) setParsedSlides(parsePptxBuffer(binaryBytes));
      } else if (previewKind === "pdf") {
        if (binaryBytes) setPdfPageCount(countPdfPages(binaryBytes));
      }
    } catch (e) {
      setBinaryParseErr(friendlyError(e) || "文件解析失败");
    }
  }, [activeTarget, binaryBytes, fileExt, fullText, previewKind, slice]);

  const jsonInfo = useMemo(
    () => (previewKind === "json" && !slice?.binary && fullText ? formatJsonPreview(fullText) : null),
    [fullText, previewKind, slice?.binary],
  );
  const jsonTable = useMemo(
    () => (previewKind === "json" && !slice?.binary && fullText ? parseJsonTable(fullText, false) : null),
    [fullText, previewKind, slice?.binary],
  );

  const lang = useMemo(
    () => detectCodeLanguage(slice?.language || activeTarget?.path),
    [activeTarget?.path, slice?.language],
  );
  const isMarkdown = useMemo(
    () => Boolean(activeTarget && !slice?.binary && isMarkdownTarget(activeTarget.path, slice?.language)),
    [activeTarget, slice?.binary, slice?.language],
  );
  const resolvedImageUri = useMemo(() => {
    if (!activeTarget || previewKind !== "image") return null;
    return chooseImageUri(readKey, loadedKey, activeTarget.path, slice, binaryBytes, directFileUrl);
  }, [activeTarget, binaryBytes, directFileUrl, loadedKey, previewKind, readKey, slice]);

  const isImage = Boolean(previewKind === "image" && resolvedImageUri);
  const isAudio = Boolean(activeTarget && isMobileAudioPath(activeTarget.path));
  const isVideo = Boolean(activeTarget && isMobileVideoPath(activeTarget.path));
  const isMedia = isVideo || isAudio;
  const isPdf = previewKind === "pdf";
  const isSvg = previewKind === "svg" && !slice?.binary;
  const isHtml = previewKind === "html" && !slice?.binary;
  const isTextTable = previewKind === "table" && !slice?.binary && !isMobileBinaryTablePath(activeTarget?.path ?? "");
  const isTextRtf = previewKind === "doc" && fileExt === "rtf" && !slice?.binary;
  const hasRichPreviewToggle = Boolean(
    !slice?.binary &&
      (isMarkdown || isSvg || isHtml || isTextTable || isTextRtf || (previewKind === "json" && jsonInfo?.valid)),
  );
  const showingRichNonCodeBody = Boolean(
    isImage ||
      isMedia ||
      isPdf ||
      (previewKind === "table" && (slice?.binary || previewMode === "preview") && parsedTable) ||
      (previewKind === "doc" &&
        (slice?.binary || previewMode === "preview") &&
        (parsedDoc || Boolean(slice?.previewHtml))) ||
      (previewKind === "slides" && parsedSlides) ||
      (isSvg && previewMode === "preview") ||
      (isHtml && previewMode === "preview") ||
      (isMarkdown && previewMode === "preview") ||
      (previewKind === "json" && previewMode === "preview" && jsonAsTable && jsonTable),
  );

  const hostOffline = useLive((s) => s.devices[agent.deviceId]?.online === false);
  const writePath = useMemo(
    () => (activeTarget ? resolveMobileWorkspaceRelPath(activeTarget.path, slice?.path, agent.cwd) : null),
    [activeTarget, agent.cwd, slice?.path],
  );
  const editability = useMemo(
    () => evaluateMobileFileEditability({ slice, fullText, loadNotice, isImage, isVideo: isMedia, writePath, hostOffline }),
    [fullText, hostOffline, isImage, isMedia, loadNotice, slice, writePath],
  );
  const canEdit = editability.canEdit;
  const readOnlyReason = !loading && !error && Boolean(slice || mediaMeta) && !canEdit ? editability.reason : null;
  const canDelete = Boolean(writePath && !hasGitPathSegment(writePath));
  const dirty = editing && draft !== fullText;

  const siblingGallery = useMemo<readonly ParsedFileTarget[]>(() => {
    if (!siblingImages || siblingImages.length < 2 || !activeTarget) return [];
    return siblingImages.some((it) => it.path === activeTarget.path) ? siblingImages : [];
  }, [activeTarget, siblingImages]);
  const siblingIndex = useMemo(
    () => (activeTarget ? siblingGallery.findIndex((it) => it.path === activeTarget.path) : -1),
    [activeTarget, siblingGallery],
  );

  const navigateSiblingImage = useCallback(
    (delta: 1 | -1) => {
      if (siblingGallery.length < 2 || siblingIndex < 0) return;
      const nextIdx = wrapLightboxIndex(siblingIndex + delta, siblingGallery.length);
      const nextTarget = siblingGallery[nextIdx];
      if (!nextTarget) return;
      setActiveTarget(nextTarget);
      onSelectTarget?.(nextTarget);
    },
    [onSelectTarget, siblingGallery, siblingIndex],
  );

  const handleOpenExternalBinary = useCallback(
    async (opts?: { preferDirect?: boolean }) => {
      if (!activeTarget) return;
      const fileName = activeTarget.displayName || activeTarget.path.split(/[\\/]/).filter(Boolean).pop() || "file";
      const mime = inferMobilePreviewMime(activeTarget.path, slice?.mime);
      const size = slice?.size ?? binaryBytes?.length ?? 0;

      if (opts?.preferDirect && directFileUrl && HTTP_URL_PREFIX_RE.test(directFileUrl)) {
        try {
          await Linking.openURL(directFileUrl);
          return;
        } catch {
          setToastMsg("无法打开直连地址");
          return;
        }
      }

      const writeChunk = PocketNative?.writeMediaCacheChunk;
      const commitFile = PocketNative?.commitMediaCacheFile;
      const opener = PocketNative?.openCachedMediaFile;

      if (writeChunk && commitFile && opener) {
        const cacheKey = buildMobileMediaCacheKey(agent.deviceId, activeTarget.path, size);
        try {
          if (PocketNative?.mediaCacheHas?.(cacheKey, fileName, size)) {
            setBinaryCachedReady(true);
            const opened = await opener(cacheKey, fileName, mime);
            if (!opened) setToastMsg("无法调起系统应用打开该文件");
            return;
          }

          setBinaryCaching(true);
          setBinaryCacheError(null);

          if (binaryBytes && binaryBytes.length > 0) {
            const total = binaryBytes.length;
            let off = 0;
            while (off < total) {
              const end = Math.min(total, off + MOBILE_BINARY_CHUNK_REQUEST_BYTES);
              const b64 = bytesToBase64(binaryBytes.subarray(off, end));
              await writeChunk(cacheKey, fileName, off, b64, off === 0);
              off = end;
            }
            await commitFile(cacheKey, fileName, total);
            setBinaryCachedReady(true);
            const opened = await opener(cacheKey, fileName, mime);
            if (!opened) setToastMsg("无法调起系统应用打开该文件");
            return;
          }

          if (!slice?.binary && fullText.length > 0) {
            const encoded = typeof TextEncoder !== "undefined" ? new TextEncoder().encode(fullText) : null;
            if (encoded) {
              const b64 = bytesToBase64(encoded);
              await writeChunk(cacheKey, fileName, 0, b64, true);
              await commitFile(cacheKey, fileName, encoded.byteLength);
              setBinaryCachedReady(true);
              const opened = await opener(cacheKey, fileName, mime);
              if (!opened) setToastMsg("无法调起系统应用打开该文件");
              return;
            }
          }

          if (size > MOBILE_RELAY_MEDIA_MAX_BYTES) {
            setBinaryCacheError("文件超过中继缓存上限（128 MB），请在局域网直连下打开");
            return;
          }

          relayAbortRef.current?.abort();
          const ctrl = new AbortController();
          relayAbortRef.current = ctrl;
          setProgress({ loadedBytes: 0, totalBytes: size, chunksLoaded: 0 });
          const loaded = await downloadMobileMediaCacheWithRtcOrRelay({
            expectedSize: size, signal: ctrl.signal, hasDirectRtc: Boolean(relayLink.hasDirectRtcFileTransfer?.(agent.deviceId)),
            getTicket: () => call(agent.deviceId, "portal.fileTicket", { agent: agent.key, path: activeTarget.path }),
            rtcGetFile: (req, getOpts) => relayLink.directRtcGetFile ? relayLink.directRtcGetFile(agent.deviceId, req, getOpts) : Promise.resolve(null),
            readChunk: ({ offset, length }) => call(agent.deviceId, "files.readChunk", { agent: agent.key, path: activeTarget.path, offset, length }),
            writeChunk: (offset, base64, truncate) => writeChunk(cacheKey, fileName, offset, base64, truncate),
            commitFile: (expectedSize) => commitFile(cacheKey, fileName, expectedSize),
            onProgress: (prog) => { if (!ctrl.signal.aborted) setProgress(prog); },
          });
          if (ctrl.signal.aborted) return;
          setBinaryCachedReady(true);
          const opened = await opener(cacheKey, fileName, inferMobilePreviewMime(activeTarget.path, loaded.mime || mime));
          if (!opened) setToastMsg("无法调起系统应用打开该文件");
          return;
        } catch (e) {
          if (!isAbortError(e)) {
            const msg = friendlyError(e) || "系统打开失败";
            setBinaryCacheError(msg);
            setToastMsg(msg);
          }
          return;
        } finally {
          setBinaryCaching(false);
          setProgress(null);
        }
      }

      if (directFileUrl && HTTP_URL_PREFIX_RE.test(directFileUrl)) {
        try {
          await Linking.openURL(directFileUrl);
          return;
        } catch {
          setToastMsg("无法调起系统应用打开该文件");
          return;
        }
      }

      setToastMsg("当前客户端版本暂不支持本地缓存打开，请更新客户端或在局域网直连下打开");
    },
    [activeTarget, agent.deviceId, agent.key, binaryBytes, directFileUrl, fullText, slice?.binary, slice?.mime, slice?.size],
  );

  const openCurrentImageInLightbox = useCallback(() => {
    if (!activeTarget || !resolvedImageUri) return;
    if (siblingGallery.length > 1 && siblingIndex >= 0) {
      const items: MobileLightboxItem[] = siblingGallery.map((t) => ({
        id: t.path,
        name: t.displayName,
        path: t.path,
        ...(t.path === activeTarget.path
          ? {
              uri: resolvedImageUri,
              mime: inferMobilePreviewMime(t.path, slice?.mime),
              sizeBytes: slice?.size,
              width: imgNatural?.w,
              height: imgNatural?.h,
            }
          : {}),
      }));
      setLightboxState({ items, index: siblingIndex, useSiblingGallery: true });
      return;
    }
    setLightboxState({
      items: [
        {
          id: activeTarget.path,
          name: activeTarget.displayName,
          uri: resolvedImageUri,
          path: activeTarget.path,
          mime: inferMobilePreviewMime(activeTarget.path, slice?.mime),
          sizeBytes: slice?.size,
          width: imgNatural?.w,
          height: imgNatural?.h,
        },
      ],
      index: 0,
      useSiblingGallery: false,
    });
  }, [activeTarget, imgNatural?.h, imgNatural?.w, resolvedImageUri, siblingGallery, siblingIndex, slice?.mime, slice?.size]);

  const openEmbeddedImageInLightbox = useCallback((uri: string, alt?: string) => {
    setLightboxState({
      items: [{ id: `${alt || "img"}:${uri.slice(0, 48)}`, name: alt || "文档插图", uri }],
      index: 0,
      useSiblingGallery: false,
    });
  }, []);

  const liveLightboxItems = useMemo<MobileLightboxItem[]>(() => {
    if (!lightboxState) return [];
    if (!lightboxState.useSiblingGallery || siblingGallery.length < 2) return lightboxState.items;
    return siblingGallery.map((t) => ({
      id: t.path,
      name: t.displayName,
      path: t.path,
      ...(activeTarget && t.path === activeTarget.path && resolvedImageUri
        ? {
            uri: resolvedImageUri,
            mime: inferMobilePreviewMime(t.path, slice?.mime),
            sizeBytes: slice?.size,
            width: imgNatural?.w,
            height: imgNatural?.h,
          }
        : {}),
    }));
  }, [activeTarget, imgNatural?.h, imgNatural?.w, lightboxState, resolvedImageUri, siblingGallery, slice?.mime, slice?.size]);

  const liveLightboxIndex = useMemo(() => {
    if (!lightboxState) return 0;
    if (lightboxState.useSiblingGallery && siblingIndex >= 0) return siblingIndex;
    return lightboxState.index;
  }, [lightboxState, siblingIndex]);

  const fittedImg = useMemo(
    () => computeFittedImageBox(imgNatural, imgStage, imgRotation),
    [imgNatural, imgRotation, imgStage],
  );
  const isImgAtFit = Math.abs(imgScale - MOBILE_LIGHTBOX_FIT_ZOOM) <= MOBILE_LIGHTBOX_ZOOM_EPSILON;
  const isImgAtActual =
    imgNatural !== null && Math.abs(imgScale - fittedImg.actualScale) <= MOBILE_LIGHTBOX_ZOOM_EPSILON;

  const handleStartEdit = useCallback(() => {
    if (!canEdit) return;
    setDraft(fullText);
    setEditing(true);
    setSearchOpen(false);
  }, [canEdit, fullText]);

  const measureEditorContainer = useCallback(() => {
    const node = editorContainerRef.current as
      | { measureInWindow?: (cb: (x: number, y: number, w: number, h: number) => void) => void }
      | null;
    if (!node || typeof node.measureInWindow !== "function") return;
    node.measureInWindow((_x, y, _w, h) => {
      if (Number.isFinite(y) && Number.isFinite(h) && h > 0) {
        setEditorBox((prev) =>
          prev.bottomY !== null && Math.abs(prev.bottomY - (y + h)) <= 1 && prev.height !== null && Math.abs(prev.height - h) <= 1
            ? prev
            : { bottomY: y + h, height: h },
        );
      }
    });
  }, []);

  useEffect(() => {
    if (!visible || !editing) {
      setEditorKb({ visible: false, height: 0, screenY: 0 });
      return;
    }
    const kb = (RN as unknown as RnRuntimeCompat).Keyboard;
    if (!kb || typeof kb.addListener !== "function") return;
    const onShow = (e?: { endCoordinates?: { height?: number; screenY?: number } }) => {
      const h = Number(e?.endCoordinates?.height ?? 0);
      const sy = Number(e?.endCoordinates?.screenY ?? 0);
      if (h > 0 || sy > 0) {
        setEditorKb({ visible: true, height: Math.max(0, h), screenY: Math.max(0, sy) });
        measureEditorContainer();
      }
    };
    const onHide = () => setEditorKb({ visible: false, height: 0, screenY: 0 });
    const subs = [
      kb.addListener("keyboardWillShow", onShow),
      kb.addListener("keyboardDidShow", onShow),
      kb.addListener("keyboardDidChangeFrame", onShow),
      kb.addListener("keyboardWillHide", onHide),
      kb.addListener("keyboardDidHide", onHide),
    ];
    return () => {
      for (const s of subs) s?.remove?.();
    };
  }, [editing, measureEditorContainer, visible]);

  useEffect(() => {
    if (!conflictState.open || conflictSheetComp) return;
    let alive = true;
    void import("./MobileFileConflictSheet")
      .then((mod) => {
        if (alive && mod?.MobileFileConflictSheet) {
          cachedConflictSheet = mod.MobileFileConflictSheet;
          setConflictSheetComp(() => mod.MobileFileConflictSheet);
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [conflictSheetComp, conflictState.open]);

  const handleRequestCancelEdit = useCallback(() => {
    if (!editing || savingRef.current || saving || conflictState.committing) return;
    if (dirty) {
      pendingDismissAfterDiscardRef.current = false;
      setDiscardOpen(true);
      return;
    }
    setEditing(false);
    draftRef.current = fullText;
    setDraft(fullText);
  }, [conflictState.committing, dirty, editing, fullText, saving]);

  const handleRequestDismiss = useCallback(() => {
    if (savingRef.current || saving || conflictState.committing) return;
    if (editing && dirty) {
      pendingDismissAfterDiscardRef.current = true;
      setDiscardOpen(true);
      return;
    }
    onDismiss();
  }, [conflictState.committing, dirty, editing, onDismiss, saving]);

  const handleSaveEdit = useCallback(
    async (force = false): Promise<boolean> => {
      if (savingRef.current || saving || !writePath) return false;
      const submittedDraft = draftRef.current;
      if (utf8ByteCount(submittedDraft) > FILES_LIMITS.writeMax) {
        setToastMsg(`文件内容超过 ${Math.round(FILES_LIMITS.writeMax / (1024 * 1024))} MB 保存上限`);
        return false;
      }
      savingRef.current = true;
      setSaving(true);
      try {
        const res = await call(agent.deviceId, "files.write", {
          agent: agent.key,
          path: writePath,
          content: submittedDraft,
          ...(force ? { force: true } : slice?.mtime !== undefined ? { expectedMtime: slice.mtime } : {}),
        });
        sharedMobileDirSwrCache.invalidateWorkspacePath(
          agent.deviceId,
          agent.cwd,
          normalizeRelPath(parentDirOf(writePath)),
        );
        setFullText(submittedDraft);
        setSlice((prev) =>
          prev
            ? {
                ...prev,
                path: res.path,
                size: res.size,
                mtime: res.mtime,
                bytes: res.size,
                truncated: false,
                text: submittedDraft,
              }
            : prev,
        );
        setConflictState(createInitialFileConflictState());
        setToastMsg(draftRef.current !== submittedDraft ? "已保存上一版，当前仍有未保存改动" : "已保存");
        return true;
      } catch (e) {
        if ((e as { code?: string })?.code === "conflict") {
          dispatchConflict({ type: "OPEN" });
        } else {
          setToastMsg(friendlyError(e));
        }
        return false;
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    },
    [agent.cwd, agent.deviceId, agent.key, dispatchConflict, saving, slice?.mtime, writePath],
  );

  // Read-only disk peek for 409 comparison — NEVER mutates draft, fullText, or expectedMtime (slice.mtime).
  const handlePeekConflictRemote = useCallback(async () => {
    if (!activeTarget || conflictState.remoteLoading) return;
    dispatchConflict({ type: "REMOTE_FETCH_START" });
    try {
      const res = await loadFileFull(({ offset, maxBytes }) =>
        call(agent.deviceId, "files.read", {
          agent: agent.key,
          path: activeTarget.path,
          offset,
          maxBytes,
        }),
      );
      dispatchConflict({
        type: "REMOTE_FETCH_SUCCESS",
        text: res.text,
        mtime: res.slice.mtime,
        size: res.slice.size,
      });
    } catch (e) {
      dispatchConflict({ type: "REMOTE_FETCH_ERROR", error: friendlyError(e) });
    }
  }, [activeTarget, agent.deviceId, agent.key, conflictState.remoteLoading, dispatchConflict]);

  const handleCopyConflictDraft = useCallback(() => {
    void Clipboard.setStringAsync(draft).then(() => {
      dispatchConflict({ type: "MARK_DRAFT_COPIED" });
      setToastMsg("已复制当前草稿");
    });
  }, [dispatchConflict, draft]);

  // Explicit confirmed 「重新加载最新内容」 — executes strictly once after user step-2 confirmation.
  const handleConfirmConflictReload = useCallback(async () => {
    if (conflictCommitRef.current || !activeTarget) return;
    conflictCommitRef.current = true;
    dispatchConflict({ type: "COMMIT_START", kind: "reload" });
    try {
      const res = await loadFileFull(({ offset, maxBytes }) =>
        call(agent.deviceId, "files.read", {
          agent: agent.key,
          path: activeTarget.path,
          offset,
          maxBytes,
        }),
      );
      setSlice(res.slice);
      setFullText(res.text);
      setDraft(res.text);
      setConflictState(createInitialFileConflictState());
      setToastMsg("已重新加载最新内容");
    } catch (e) {
      dispatchConflict({ type: "COMMIT_END" });
      setToastMsg(friendlyError(e));
    } finally {
      conflictCommitRef.current = false;
    }
  }, [activeTarget, agent.deviceId, agent.key, dispatchConflict]);

  // Explicit confirmed 「强制覆盖保存」 — executes strictly once after user step-2 confirmation.
  const handleConfirmConflictOverwrite = useCallback(async () => {
    if (conflictCommitRef.current) return;
    conflictCommitRef.current = true;
    dispatchConflict({ type: "COMMIT_START", kind: "overwrite" });
    try {
      const ok = await handleSaveEdit(true);
      if (!ok) dispatchConflict({ type: "COMMIT_END" });
    } finally {
      conflictCommitRef.current = false;
    }
  }, [dispatchConflict, handleSaveEdit]);

  const handleConfirmDeleteFile = useCallback(async () => {
    if (deleting || !writePath) return;
    setDeleting(true);
    try {
      await call(agent.deviceId, "files.delete", {
        agent: agent.key,
        path: writePath,
        recursive: false,
      });
      sharedMobileDirSwrCache.invalidateWorkspacePath(
        agent.deviceId,
        agent.cwd,
        normalizeRelPath(parentDirOf(writePath)),
      );
      setDeleteOpen(false);
      setEditing(false);
      onDeleted?.(writePath);
      onDismiss();
    } catch (e) {
      setToastMsg(friendlyError(e));
    } finally {
      setDeleting(false);
    }
  }, [agent.deviceId, agent.key, deleting, onDeleted, onDismiss, writePath]);

  const displayedCodeText = useMemo(() => {
    if (previewKind === "json" && previewMode === "preview" && !jsonAsTable && jsonInfo?.valid) {
      return jsonInfo.formatted;
    }
    return fullText;
  }, [fullText, jsonAsTable, jsonInfo, previewKind, previewMode]);

  const lines = useMemo<CodeLineItem[]>(() => {
    if (!slice || slice.binary) return [];
    return displayedCodeText.split(/\r?\n/).map((text, idx) => ({
      lineNumber: idx + 1,
      text,
    }));
  }, [displayedCodeText, slice]);

  const matchLineIndices = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || lines.length === 0) return [];
    const hits: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]!.text.toLowerCase().includes(q)) hits.push(i);
    }
    return hits;
  }, [lines, searchQuery]);

  useEffect(() => {
    setSearchMatchIdx(0);
  }, [searchQuery]);

  const activeSearchLine = useMemo(() => {
    if (!matchLineIndices.length) return undefined;
    const clamped = Math.min(searchMatchIdx, matchLineIndices.length - 1);
    return lines[matchLineIndices[clamped]!]?.lineNumber;
  }, [lines, matchLineIndices, searchMatchIdx]);

  const scrollToLineIndex = useCallback((index: number) => {
    if (index < 0 || index >= lines.length) return;
    try {
      listRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.25 });
    } catch {
      // FlashList may not have laid out all rows yet.
    }
  }, [lines.length]);

  // Auto-jump to `#Lstart` line when file finishes loading in code view
  useEffect(() => {
    if (!visible || !activeTarget?.lineStart || lines.length === 0) return;
    if (showingRichNonCodeBody) return;
    const key = `${activeTarget.path}:${activeTarget.lineStart}:${activeTarget.lineEnd ?? ""}`;
    if (scrolledKeyRef.current === key) return;
    scrolledKeyRef.current = key;
    const targetIdx = Math.max(0, Math.min(lines.length - 1, activeTarget.lineStart - 1));
    const timer = setTimeout(() => {
      try {
        listRef.current?.scrollToIndex({ index: targetIdx, animated: false, viewPosition: 0.2 });
      } catch {
        // Ignore if dismissed during timeout
      }
    }, 80);
    return () => clearTimeout(timer);
  }, [activeTarget, lines.length, showingRichNonCodeBody, visible]);

  const jumpMatch = useCallback(
    (delta: 1 | -1) => {
      if (!matchLineIndices.length) return;
      const next = (searchMatchIdx + delta + matchLineIndices.length) % matchLineIndices.length;
      setSearchMatchIdx(next);
      const lineIdx = matchLineIndices[next];
      if (lineIdx !== undefined) scrollToLineIndex(lineIdx);
    },
    [matchLineIndices, scrollToLineIndex, searchMatchIdx],
  );

  const handleCopyPath = useCallback(() => {
    if (!activeTarget) return;
    void Clipboard.setStringAsync(activeTarget.path).then(() => {
      setToastMsg("已复制文件路径");
    });
  }, [activeTarget]);

  const handleCopyContent = useCallback(() => {
    if (!fullText) return;
    void Clipboard.setStringAsync(fullText).then(() => {
      setToastMsg("已复制文件全文");
    });
  }, [fullText]);

  const handleOpenParentFolder = useCallback(() => {
    if (!activeTarget || !onOpenFolder) return;
    const dir = activeTarget.dirPath || parentDirOf(activeTarget.path);
    onOpenFolder(dir);
  }, [activeTarget, onOpenFolder]);

  const documentDir = activeTarget?.dirPath ?? "";
  const resolveHtmlImage = useHtmlImageResolver(agent, documentDir);
  const syntaxColors = useMemo(() => buildSyntaxColors(p), [p]);
  const viewerMdStyle = useMemo(() => buildViewerMdStyles(p, textScale), [p, textScale]);

  const codeFontSize = Math.round(12.5 * textScale * 10) / 10;
  const codeLineHeight = Math.round(codeFontSize * 1.6);
  const gutterWidth = Math.max(36, String(Math.max(1, lines.length)).length * 8 + 16);

  const rowExtra = useMemo<CodeRowExtra>(
    () => ({
      lang,
      syntaxColors,
      gutterWidth,
      fontSize: codeFontSize,
      lineHeight: codeLineHeight,
      softWrap,
      highlightStart: activeTarget?.lineStart,
      highlightEnd: activeTarget?.lineEnd,
      activeSearchLine,
      searchQueryLower: searchQuery.trim().toLowerCase(),
      p,
    }),
    [
      activeSearchLine,
      activeTarget?.lineEnd,
      activeTarget?.lineStart,
      codeFontSize,
      codeLineHeight,
      gutterWidth,
      lang,
      p,
      searchQuery,
      softWrap,
      syntaxColors,
    ],
  );

  const renderCodeRow: ListRenderItem<CodeLineItem> = useCallback(
    ({ item }) => <CodeLineRow item={item} extra={rowExtra} />,
    [rowExtra],
  );

  const padLeft = horizontalPad(space.md, insets.left);
  const padRight = horizontalPad(space.md, insets.right);
  const rnCompat = RN as unknown as RnRuntimeCompat;
  const winHeight = Number(rnCompat.Dimensions?.get?.("window")?.height ?? 0);
  const scrHeight = Number(rnCompat.Dimensions?.get?.("screen")?.height ?? winHeight);
  const editorKbInset = computeMobileEditorKeyboardBottomInset({
    platform: String(rnCompat.Platform?.OS ?? "android"),
    keyboardVisible: editorKb.visible,
    keyboardHeight: editorKb.height,
    keyboardScreenY: editorKb.screenY,
    windowHeight: winHeight,
    screenHeight: scrHeight,
    bottomInset: insets.bottom,
    containerBottomY: editorBox.bottomY,
    containerHeight: editorBox.height,
    insideFullScreenModal: true,
  });
  const chromePlan = resolveMobileFileViewerChromePlan({
    editing,
    dirty,
    saving,
    canEdit,
    hasReadOnlyReason: Boolean(readOnlyReason),
    isImage,
    isMedia,
    isBinary: Boolean(slice?.binary),
  });
  const lineRangeTag =
    activeTarget?.lineStart !== undefined
      ? activeTarget.lineEnd && activeTarget.lineEnd !== activeTarget.lineStart
        ? `L${activeTarget.lineStart}-L${activeTarget.lineEnd}`
        : `L${activeTarget.lineStart}`
      : null;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={handleRequestDismiss}>
      <View
        style={{
          flex: 1,
          backgroundColor: p.page,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        }}
      >
        {/* Header — single source of truth for file meta & primary Edit / Save / Read-Only action */}
        {(() => {
          const headerBadge = resolveMobileFileBadgeMeta(
            { name: activeTarget?.displayName || activeTarget?.path || "file", kind: "file", mime: slice?.mime ?? mediaMeta?.mime },
            p,
          );
          const headerMeta = buildMobileViewerMetaSummary({
            ext: fileExt, lang, isImage, imgNatural,
            linesCount: editing ? draft.split(/\r?\n/).length : lines.length,
            isBinary: Boolean(slice?.binary || isMedia),
            isPdf, pdfPageCount,
            sizeBytes: editing ? utf8ByteCount(draft) : (slice?.size ?? mediaMeta?.size),
            routeBadge: formatMobilePreviewRouteBadge(previewRoute),
          });
          return (
            <View testID="mobile-file-viewer-header" style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: padLeft, paddingRight: padRight, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface }}>
              <Pressable
                testID="mobile-file-viewer-close-btn"
                accessibilityRole="button"
                accessibilityLabel="关闭文件查看器"
                disabled={chromePlan.closeDisabled}
                onPress={handleRequestDismiss}
                style={({ pressed }) => ({ width: 40, height: 40, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: 1, borderColor: p.divider, opacity: chromePlan.closeDisabled ? 0.45 : 1, flexShrink: 0 })}
              >
                <MaterialCommunityIcons name="close" size={20} color={p.ink} />
              </Pressable>

              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  {isImage && resolvedImageUri ? (
                    <Image source={{ uri: resolvedImageUri }} accessibilityLabel={activeTarget?.displayName || "图片缩略图"} resizeMode="cover" style={{ width: 22, height: 22, borderRadius: 6, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider, flexShrink: 0 }} />
                  ) : (
                    <View style={{ width: 22, height: 22, borderRadius: 6, backgroundColor: headerBadge.bg, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                      <MaterialCommunityIcons name={headerBadge.icon} size={13} color={headerBadge.fg} />
                    </View>
                  )}
                  <Text numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, minWidth: 0, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 15 }}>
                    {activeTarget?.displayName || "文件预览"}
                  </Text>
                  {editing && dirty ? (
                    <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.xs, backgroundColor: p.warnContainer, flexShrink: 0 }}>
                      <Text style={{ color: p.warn, fontFamily: fonts.bodyBold, fontSize: 10.5 }}>未保存</Text>
                    </View>
                  ) : null}
                  {lineRangeTag && !editing ? (
                    <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.xs, backgroundColor: p.accentContainer, flexShrink: 0 }}>
                      <Text style={{ color: p.accentText, fontFamily: fonts.monoBold, fontSize: 10.5 }}>{lineRangeTag}</Text>
                    </View>
                  ) : null}
                </View>
                <Text testID="mobile-file-viewer-meta" numberOfLines={1} ellipsizeMode="middle" style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 11 }}>
                  {headerMeta || activeTarget?.path || ""}
                </Text>
              </View>

              {chromePlan.headerPrimaryAction === "save" ? (
                <Pressable
                  testID="mobile-file-viewer-header-save-btn"
                  accessibilityRole="button"
                  accessibilityLabel={saving ? "保存中" : "保存修改"}
                  disabled={saving || !dirty}
                  onPress={() => void handleSaveEdit(false)}
                  style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 40, paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: dirty ? p.primary : p.surface2, opacity: saving || !dirty ? 0.55 : pressed ? 0.85 : 1, flexShrink: 0 })}
                >
                  <MaterialCommunityIcons name="content-save-outline" size={15} color={dirty ? p.onPrimary : p.muted} />
                  <Text style={{ color: dirty ? p.onPrimary : p.muted, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>{saving ? "保存中…" : "保存"}</Text>
                </Pressable>
              ) : chromePlan.headerPrimaryAction === "edit" ? (
                <Pressable
                  testID="mobile-file-viewer-header-edit-btn"
                  accessibilityRole="button"
                  accessibilityLabel="编辑文件"
                  onPress={handleStartEdit}
                  style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 40, paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: pressed ? p.primaryPressed : p.primary, flexShrink: 0 })}
                >
                  <MaterialCommunityIcons name="pencil-outline" size={14} color={p.onPrimary} />
                  <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>编辑</Text>
                </Pressable>
              ) : chromePlan.headerPrimaryAction === "readonly" && readOnlyReason ? (
                <Pressable
                  testID="mobile-file-viewer-header-readonly-btn"
                  accessibilityRole="button"
                  accessibilityLabel={`只读：${readOnlyReason}`}
                  onPress={() => setToastMsg(`只读：${readOnlyReason}`)}
                  style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 34, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: 1, borderColor: p.divider, flexShrink: 0 })}
                >
                  <MaterialCommunityIcons name="lock-outline" size={13} color={p.muted} />
                  <Text style={{ color: p.muted, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>只读</Text>
                </Pressable>
              ) : null}

              {chromePlan.showHeaderSearch ? (
                <Pressable
                  testID="mobile-file-viewer-header-search-btn"
                  accessibilityRole="button"
                  accessibilityLabel={searchOpen ? "关闭文内搜索" : "文内搜索"}
                  onPress={() => { if (showingRichNonCodeBody) { setPreviewMode("source"); setJsonAsTable(false); } setSearchOpen((v) => !v); }}
                  style={({ pressed }) => ({ width: 40, height: 40, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: searchOpen ? p.accentContainer : pressed ? p.surface3 : p.surface2, borderWidth: 1, borderColor: searchOpen ? p.accentText : p.divider, flexShrink: 0 })}
                >
                  <MaterialCommunityIcons name="magnify" size={19} color={searchOpen ? p.accentText : p.ink} />
                </Pressable>
              ) : null}
            </View>
          );
        })()}

        {/* Secondary Bar: slim edit status + exit-edit in Edit Mode; deduplicated tool strip in View Mode */}
        {chromePlan.editBar.visible ? (
          <View
            testID="mobile-file-viewer-edit-bar"
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingLeft: padLeft, paddingRight: padRight, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface2 }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
              <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: saving ? p.accentText : dirty ? p.warn : p.mint, flexShrink: 0 }} />
              <Text numberOfLines={1} style={{ color: dirty ? p.warn : p.muted, fontFamily: fonts.bodySemi, fontSize: 12 }}>
                {chromePlan.editBar.statusText}
              </Text>
            </View>
            <Pressable
              testID="mobile-file-viewer-exit-edit-btn"
              accessibilityRole="button"
              accessibilityLabel={chromePlan.editBar.exitAccessibilityLabel}
              disabled={chromePlan.editBar.exitDisabled}
              onPress={handleRequestCancelEdit}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 34, paddingHorizontal: 11, borderRadius: radius.pill, backgroundColor: pressed && !chromePlan.editBar.exitDisabled ? p.surface3 : p.surface, borderWidth: 1, borderColor: dirty ? p.warn : p.divider, opacity: chromePlan.editBar.exitDisabled ? 0.45 : 1, flexShrink: 0 })}
            >
              <MaterialCommunityIcons name="arrow-left" size={14} color={dirty ? p.warn : p.ink} />
              <Text style={{ color: dirty ? p.warn : p.ink, fontFamily: fonts.bodySemi, fontSize: 12 }}>
                {chromePlan.editBar.exitLabel}
              </Text>
            </Pressable>
          </View>
        ) : (
          <ScrollView
            testID="mobile-file-viewer-toolbar"
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flexGrow: 0, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface2 }}
            contentContainerStyle={{ paddingLeft: padLeft, paddingRight: padRight, paddingVertical: 7, gap: space.xs, alignItems: "center" }}
          >
            {isImage ? (
              <>
                {siblingGallery.length > 1 && siblingIndex >= 0 ? (
                  <>
                    <ToolbarChip icon="chevron-left" label="上一张" onPress={() => navigateSiblingImage(-1)} />
                    <View style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: p.accentContainer }}>
                      <Text style={{ color: p.accentText, fontFamily: fonts.monoBold, fontSize: 11 }}>{`${siblingIndex + 1} / ${siblingGallery.length}`}</Text>
                    </View>
                    <ToolbarChip icon="chevron-right" label="下一张" onPress={() => navigateSiblingImage(1)} />
                  </>
                ) : null}
                <ToolbarChip icon="magnify-minus-outline" label="缩小" onPress={() => setImgScale((cur) => stepLightboxZoom(cur, -1))} />
                <View style={{ paddingHorizontal: 8, paddingVertical: 4, borderRadius: radius.pill, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}>
                  <Text style={{ color: p.ink, fontFamily: fonts.monoBold, fontSize: 11 }}>{formatLightboxZoomPercent(imgScale)}</Text>
                </View>
                <ToolbarChip icon="magnify-plus-outline" label="放大" onPress={() => setImgScale((cur) => stepLightboxZoom(cur, 1))} />
                <ToolbarChip icon="fit-to-screen-outline" label="适应" active={isImgAtFit} onPress={() => setImgScale(MOBILE_LIGHTBOX_FIT_ZOOM)} />
                <ToolbarChip icon="image-size-select-actual" label="原尺寸" active={isImgAtActual} disabled={!imgNatural} onPress={() => { if (imgNatural) setImgScale(fittedImg.actualScale); }} />
                <ToolbarChip icon="rotate-right" label="旋转" onPress={() => setImgRotation((deg) => normalizeRotationDeg(deg + MOBILE_LIGHTBOX_ROTATION_STEP_DEG))} />
                <ToolbarChip icon="checkerboard" label="底纹" active={imgChecker} onPress={() => setImgChecker((v) => !v)} />
                <ToolbarChip icon="fullscreen" label="全屏看图" active onPress={openCurrentImageInLightbox} />
                <ToolbarChip icon="open-in-new" label="打开/保存" disabled={binaryCaching} onPress={() => void handleOpenExternalBinary()} />
              </>
            ) : null}

            {hasRichPreviewToggle ? (
              <ToolbarChip
                icon={previewMode === "preview" ? "code-tags" : "file-eye-outline"}
                label={previewMode === "preview" ? "源码" : previewKind === "json" ? "格式化" : "预览"}
                active={previewMode === "preview"}
                onPress={() => { setPreviewMode((m) => (m === "preview" ? "source" : "preview")); setJsonAsTable(false); }}
              />
            ) : null}

            {previewKind === "json" && jsonTable && !slice?.binary ? (
              <ToolbarChip
                icon="table"
                label={jsonAsTable && previewMode === "preview" ? "JSON 视图" : "表格视图"}
                active={jsonAsTable && previewMode === "preview"}
                onPress={() => { setPreviewMode("preview"); setJsonAsTable((v) => !v); }}
              />
            ) : null}

            {!isImage && !isMedia && !slice?.binary && !showingRichNonCodeBody ? (
              <ToolbarChip
                icon={softWrap ? "wrap" : "wrap-disabled"}
                label={softWrap ? "换行" : "横向滚动"}
                active={softWrap}
                onPress={() => setSoftWrap((v) => !v)}
              />
            ) : null}

            {!isImage && !isMedia && (slice?.binary || isHtml) ? (
              <ToolbarChip
                icon="open-in-new"
                label={binaryCaching ? "准备中…" : "系统打开"}
                disabled={binaryCaching}
                onPress={() => void handleOpenExternalBinary({ preferDirect: isHtml })}
              />
            ) : null}

            <ToolbarChip icon="content-copy" label="复制路径" onPress={handleCopyPath} />

            {!isImage && !isMedia && !slice?.binary && fullText.length > 0 ? (
              <ToolbarChip icon="file-document-multiple-outline" label="复制全文" onPress={handleCopyContent} />
            ) : null}

            {onOpenFolder && activeTarget ? (
              <ToolbarChip icon="folder-open-outline" label="所在目录" onPress={handleOpenParentFolder} />
            ) : null}

            {canDelete ? (
              <ToolbarChip icon="trash-can-outline" label="删除" danger onPress={() => setDeleteOpen(true)} />
            ) : null}
          </ScrollView>
        )}

        {/* Explicit read-only explanation strip for non-editable text/code files */}
        {!editing && readOnlyReason && slice && !slice.binary && !isImage && !isMedia ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingLeft: padLeft,
              paddingRight: padRight,
              paddingVertical: 6,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
              backgroundColor: p.warnContainer,
            }}
          >
            <MaterialCommunityIcons name="lock-outline" size={14} color={p.warn} />
            <Text numberOfLines={2} style={{ flex: 1, color: p.warn, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>
              {`只读 · ${readOnlyReason}`}
            </Text>
          </View>
        ) : null}

        {/* In-file search bar */}
        {!editing && searchOpen && !isImage && !isMedia && !slice?.binary ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              paddingLeft: padLeft,
              paddingRight: padRight,
              paddingVertical: 6,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
              backgroundColor: p.surface,
            }}
          >
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                height: 34,
                paddingHorizontal: space.sm,
                borderRadius: radius.sm,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <MaterialCommunityIcons name="magnify" size={15} color={p.faint} />
              <TextInput
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="在文件内搜索…"
                placeholderTextColor={p.faint}
                autoCapitalize="none"
                autoCorrect={false}
                autoFocus
                returnKeyType="search"
                onSubmitEditing={() => {
                  if (matchLineIndices.length > 0) scrollToLineIndex(matchLineIndices[0]!);
                }}
                style={{
                  flex: 1,
                  color: p.ink,
                  fontFamily: fonts.mono,
                  fontSize: 12.5,
                  paddingVertical: 0,
                }}
              />
              {searchQuery ? (
                <Text style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 11 }}>
                  {matchLineIndices.length > 0 ? `${searchMatchIdx + 1}/${matchLineIndices.length}` : "0 匹配"}
                </Text>
              ) : null}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="上一处匹配"
              disabled={matchLineIndices.length === 0}
              onPress={() => jumpMatch(-1)}
              style={({ pressed }) => ({
                width: 32,
                height: 32,
                borderRadius: radius.sm,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : p.surface2,
                opacity: matchLineIndices.length > 0 ? 1 : 0.4,
              })}
            >
              <MaterialCommunityIcons name="chevron-up" size={18} color={p.ink} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="下一处匹配"
              disabled={matchLineIndices.length === 0}
              onPress={() => jumpMatch(1)}
              style={({ pressed }) => ({
                width: 32,
                height: 32,
                borderRadius: radius.sm,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: pressed ? p.surface3 : p.surface2,
                opacity: matchLineIndices.length > 0 ? 1 : 0.4,
              })}
            >
              <MaterialCommunityIcons name="chevron-down" size={18} color={p.ink} />
            </Pressable>
          </View>
        ) : null}

        {/* Partial / ceiling notice */}
        {loadNotice ? (
          <View style={{ paddingLeft: padLeft, paddingRight: padRight, paddingVertical: 8, backgroundColor: p.warnContainer, borderBottomWidth: 1, borderBottomColor: p.divider, gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.warn} />
              <Text style={{ flex: 1, minWidth: 0, color: p.warn, fontFamily: fonts.bodySemi, fontSize: 12, lineHeight: 17 }}>{loadNotice}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel="重新加载全文" onPress={() => setRetryRev((v) => v + 1)} style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: 1, borderColor: p.warn, flexShrink: 0 })}>
                <Text style={{ color: p.warn, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>重试加载</Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        {remotePanel}
        <MarkdownWebContext.Provider value={openRemote}>
        <View style={{ flex: 1, minHeight: 0 }}>
          {loading || (mediaMeta && mediaMeta.scope !== mediaScope) || (slice && loadedKey !== readKey) ? (() => {
            const hasTotals = Boolean(progress && progress.totalBytes > 0);
            const pct = hasTotals && progress ? Math.min(100, Math.max(4, Math.round((progress.loadedBytes / progress.totalBytes) * 100))) : 16;
            const routeLabel = formatMobilePreviewRouteBadge(previewRoute);
            return (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
                <View style={{ width: "100%", maxWidth: 300, padding: space.lg, borderRadius: radius.card, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, alignItems: "center", gap: space.sm }}>
                  <PocketSpinner size={26} />
                  <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 13.5, textAlign: "center" }}>
                    {hasTotals && progress ? `正在加载全文 ${humanBytes(progress.loadedBytes)} / ${humanBytes(progress.totalBytes)}` : "正在读取文件…"}
                  </Text>
                  <View style={{ width: "100%", height: 6, borderRadius: radius.pill, backgroundColor: p.surface3, overflow: "hidden" }}>
                    <View style={{ width: `${pct}%`, height: "100%", borderRadius: radius.pill, backgroundColor: p.primary }} />
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    {hasTotals ? <Text style={{ color: p.muted, fontFamily: fonts.monoBold, fontSize: 11 }}>{`${pct}%`}</Text> : null}
                    {routeLabel ? (
                      <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
                        <Text style={{ color: p.muted, fontFamily: fonts.bodySemi, fontSize: 10.5 }}>{routeLabel}</Text>
                      </View>
                    ) : null}
                  </View>
                </View>
              </View>
            );
          })() : error ? (
            <View style={{ flex: 1, justifyContent: "center" }}>
              <EmptyState
                mood="waiting"
                title="文件读取失败"
                body={formatMobilePreviewRouteBadge(previewRoute) ? `${error}（${formatMobilePreviewRouteBadge(previewRoute)}）` : error}
                action={
                  <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
                    {activeTarget && resolveMobileRemoteLink(activeTarget.path).kind !== "other" ?
                      <PocketButton variant="soft" onPress={() => openRemote(activeTarget.path)}>在来源电脑打开</PocketButton> :
                      <PocketButton variant="soft" size="sm" icon="refresh" onPress={() => { setError(null); setRetryRev((v) => v + 1); }}>重试</PocketButton>}
                    {onOpenFolder && activeTarget ? (
                      <PocketButton variant="ghost" size="sm" icon="folder-open-outline" onPress={handleOpenParentFolder}>
                        查看所在目录
                      </PocketButton>
                    ) : null}
                  </View>
                }
              />
            </View>
          ) : isMedia && mediaMeta ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.lg, gap: space.md }}>
              <View
                style={{
                  width: 72,
                  height: 72,
                  borderRadius: radius.card,
                  backgroundColor: p.accentContainer,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons
                  name={isAudio ? "music-note-outline" : "play-circle-outline"}
                  size={40}
                  color={p.accentText}
                />
              </View>
              <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 16, textAlign: "center" }}>
                {activeTarget?.displayName || (isAudio ? "音频文件" : "视频文件")}
              </Text>
              <Text style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 12, textAlign: "center" }}>
                {[mediaMeta.mime, humanBytes(mediaMeta.size)].filter(Boolean).join(" · ")}
              </Text>
              {relayCaching ? (
                <View style={{ alignItems: "center", gap: space.xs, width: "100%", maxWidth: 280 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                    <PocketSpinner size={16} />
                    <Text style={{ color: p.muted, fontSize: 12.5 }}>
                      {progress && progress.totalBytes > 0
                        ? `正在通过中继加载 ${humanBytes(progress.loadedBytes)} / ${humanBytes(progress.totalBytes)}…`
                        : "正在通过中继加载…"}
                    </Text>
                  </View>
                  <View
                    style={{
                      width: "100%",
                      height: 6,
                      borderRadius: radius.pill,
                      backgroundColor: p.surface3,
                      overflow: "hidden",
                    }}
                  >
                    <View
                      style={{
                        width: `${
                          progress && progress.totalBytes > 0
                            ? Math.min(100, Math.round((progress.loadedBytes / progress.totalBytes) * 100))
                            : 12
                        }%`,
                        height: "100%",
                        backgroundColor: p.primary,
                      }}
                    />
                  </View>
                </View>
              ) : (
                <Text
                  style={{
                    color: relayCacheError ? p.error : p.muted,
                    fontSize: 12.5,
                    textAlign: "center",
                    maxWidth: 300,
                  }}
                >
                  {relayCacheError
                    ? `中继加载失败：${relayCacheError}`
                    : mediaMeta.streamUrl
                      ? mediaMeta.streamSource === "relay-stream"
                        ? "已建立中继流式播放通道，支持按 Range 边下边播与进度拖拽，无需整包下载。"
                        : "已建立直连流式地址，可直接调用系统播放器按 Range 分段播放，无需整包下载。"
                      : mediaMeta.cachedReady
                        ? "已通过中继安全缓存到应用缓存目录，可直接调用系统播放器打开。"
                        : mediaMeta.size > MOBILE_RELAY_MEDIA_MAX_BYTES
                          ? "当前处于非局域网环境且旧版中继不支持流式播放，文件超过本地缓存上限（128 MB）；请升级中继或在局域网直连下播放。"
                          : "当前处于非局域网环境（蜂窝/VPN），可通过中继并发分片缓存后调用系统播放器播放。"}
                </Text>
              )}
              <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
                {mediaMeta.streamUrl ? (
                  <PocketButton
                    variant="primary"
                    size="sm"
                    icon="play"
                    onPress={() => {
                      if (mediaMeta.expiresAt && mediaMeta.expiresAt <= Date.now()) {
                        setError("播放授权已过期，请重试。");
                      } else void Linking.openURL(mediaMeta.streamUrl!).catch(() => setError("无法调起系统播放器，请重试。"));
                    }}
                  >
                    {isAudio ? "播放音频" : "播放视频"}
                  </PocketButton>
                ) : mediaMeta.cachedReady ? (
                  <PocketButton
                    variant="primary"
                    size="sm"
                    icon="play"
                    onPress={() => {
                      void openCachedMedia(mediaMeta);
                    }}
                  >
                    {isAudio ? "播放音频" : "播放视频"}
                  </PocketButton>
                ) : (
                  <PocketButton
                    variant="primary"
                    size="sm"
                    icon="cloud-download-outline"
                    loading={relayCaching}
                    disabled={mediaMeta.size > MOBILE_RELAY_MEDIA_MAX_BYTES}
                    onPress={() => {
                      void startRelayMediaDownload(mediaMeta, { openWhenDone: true });
                    }}
                  >
                    通过中继加载并播放
                  </PocketButton>
                )}
                {onOpenFolder && activeTarget ? (
                  <PocketButton variant="soft" size="sm" icon="folder-open-outline" onPress={handleOpenParentFolder}>
                    查看所在目录
                  </PocketButton>
                ) : null}
              </View>
            </View>
          ) : isImage && resolvedImageUri ? (
            <MobileInteractiveImageStage
              key={readKey}
              uri={resolvedImageUri}
              alt={activeTarget?.displayName || "图片预览"}
              darkBackdrop
              checker={imgChecker}
              scale={imgScale}
              rotationDeg={imgRotation}
              onScaleChange={(next) => setImgScale(clampLightboxZoom(next))}
              onNaturalSize={setImgNatural}
              onStageSize={setImgStage}
              onSwipePrev={siblingGallery.length > 1 ? () => navigateSiblingImage(-1) : undefined}
              onSwipeNext={siblingGallery.length > 1 ? () => navigateSiblingImage(1) : undefined}
              onRetry={() => setRetryRev((v) => v + 1)}
              onOpenExternal={() => void handleOpenExternalBinary()}
            />
          ) : isPdf && slice ? (
            <MobilePdfPreviewCard
              fileName={activeTarget?.displayName || "PDF 文档"}
              sizeBytes={slice.size}
              pageCount={pdfPageCount}
              streamUrl={directFileUrl}
              cachedReady={binaryCachedReady}
              caching={binaryCaching}
              cacheProgress={progress}
              cacheError={binaryCacheError}
              overLimit={slice.size > MOBILE_RELAY_MEDIA_MAX_BYTES}
              onOpenDirect={directFileUrl ? () => void handleOpenExternalBinary({ preferDirect: true }) : undefined}
              onOpenCached={() => void handleOpenExternalBinary()}
              onDownloadAndOpen={() => void handleOpenExternalBinary()}
              onOpenFolder={onOpenFolder && activeTarget ? handleOpenParentFolder : undefined}
              onRetry={() => { setBinaryCacheError(null); void handleOpenExternalBinary(); }}
            />
          ) : previewKind === "table" && (slice?.binary || previewMode === "preview") && parsedTable ? (
            <MobileDataGrid data={parsedTable} onCopyNotice={(msg) => setToastMsg(msg)} />
          ) : previewKind === "json" && previewMode === "preview" && jsonAsTable && jsonTable ? (
            <MobileDataGrid data={jsonTable} onCopyNotice={(msg) => setToastMsg(msg)} />
          ) : previewKind === "doc" &&
            (slice?.binary || previewMode === "preview") &&
            (parsedDoc || Boolean(slice?.previewHtml)) ? (
            <MobileDocViewer
              doc={parsedDoc}
              previewHtml={slice?.previewHtml}
              fileName={activeTarget?.displayName || "文档"}
              formatLabel={
                fileExt === "docx"
                  ? "Word (.docx)"
                  : fileExt === "doc"
                    ? "Word (.doc)"
                    : fileExt === "odt"
                      ? "OpenDocument (.odt)"
                      : "RTF 文档"
              }
              onPreviewImage={openEmbeddedImageInLightbox}
              onOpenExternal={() => void handleOpenExternalBinary()}
            />
          ) : previewKind === "slides" && parsedSlides ? (
            <MobileSlideViewer
              data={parsedSlides}
              onPreviewImage={openEmbeddedImageInLightbox}
              onOpenExternal={() => void handleOpenExternalBinary()}
            />
          ) : slice?.binary ? (
            <View style={{ flex: 1, justifyContent: "center", paddingHorizontal: space.lg, gap: space.md }}>
              <EmptyState
                mood="sleepy"
                title={binaryParseErr ? "无法直接解析该文件" : "暂不支持直接预览此二进制文件"}
                body={
                  binaryParseErr
                    ? `${binaryParseErr} · ${humanBytes(slice.size)}`
                    : `${inferMobilePreviewMime(activeTarget?.path ?? "", slice.mime)} · ${humanBytes(slice.size)}`
                }
                action={
                  <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "center", gap: space.sm }}>
                    {binaryParseErr ? (
                      <PocketButton variant="soft" size="sm" icon="refresh" onPress={() => setRetryRev((v) => v + 1)}>
                        重新解析
                      </PocketButton>
                    ) : null}
                    <PocketButton
                      variant="primary"
                      size="sm"
                      icon="open-in-new"
                      loading={binaryCaching}
                      disabled={slice.size > MOBILE_RELAY_MEDIA_MAX_BYTES && !directFileUrl}
                      onPress={() => void handleOpenExternalBinary()}
                    >
                      用系统打开 / 保存
                    </PocketButton>
                    {onOpenFolder && activeTarget ? (
                      <PocketButton variant="soft" size="sm" icon="folder-open-outline" onPress={handleOpenParentFolder}>
                        查看所在目录
                      </PocketButton>
                    ) : null}
                  </View>
                }
              />
            </View>
          ) : editing ? (
            <View
              ref={editorContainerRef}
              testID="mobile-file-editor-container"
              collapsable={false}
              onLayout={() => measureEditorContainer()}
              style={{ flex: 1, backgroundColor: p.surface, paddingBottom: editorKbInset.containerPaddingBottom }}
            >
              <TextInput
                testID="mobile-file-editor-input"
                value={draft}
                onChangeText={(next) => { draftRef.current = next; setDraft(next); }}
                multiline
                autoCapitalize="none"
                autoCorrect={false}
                spellCheck={false}
                textAlignVertical="top"
                scrollEnabled
                accessibilityLabel={`编辑 ${activeTarget?.displayName || "文件"}`}
                style={{
                  flex: 1,
                  paddingLeft: padLeft,
                  paddingRight: padRight,
                  paddingTop: space.md,
                  paddingBottom: space.md + editorKbInset.inputInnerPaddingBottom,
                  color: p.ink,
                  backgroundColor: p.surface,
                  fontFamily: fonts.mono,
                  fontSize: codeFontSize,
                  lineHeight: codeLineHeight,
                }}
              />
            </View>
          ) : isSvg && previewMode === "preview" ? (
            <MobileSvgViewer
              svgText={fullText}
              fileName={activeTarget?.displayName || "SVG 矢量图"}
              onOpenExternal={() => void handleOpenExternalBinary()}
            />
          ) : isHtml && previewMode === "preview" ? (
            <MobileHtmlPreviewView
              key={readKey}
              resolveImage={resolveHtmlImage}
              htmlText={fullText}
              fileName={activeTarget?.displayName || "HTML 页面"}
              directUrl={directFileUrl}
              onOpenBrowser={directFileUrl ? () => void handleOpenExternalBinary({ preferDirect: true }) : undefined}
              onOpenCached={() => void handleOpenExternalBinary()}
              onPreviewImage={openEmbeddedImageInLightbox}
            />
          ) : isMarkdown && previewMode === "preview" ? (
            <MarkdownDocument key={readKey} agent={agent} directory={documentDir} fullText={fullText}
              style={viewerMdStyle} padLeft={padLeft} padRight={padRight} openFile={setActiveTarget}
              openImage={openEmbeddedImageInLightbox} onDeleted={onDeleted} />
          ) : (
            <FlashList
              ref={listRef}
              data={lines}
              keyExtractor={(item) => String(item.lineNumber)}
              renderItem={renderCodeRow}
              extraData={rowExtra}
              contentContainerStyle={{ paddingVertical: space.sm }}
              keyboardShouldPersistTaps="handled"
            />
          )}
        </View>
        </MarkdownWebContext.Provider>
        <MobileLightboxModal
          visible={lightboxState !== null}
          items={liveLightboxItems}
          index={liveLightboxIndex}
          onIndexChange={(nextIdx) => {
            if (lightboxState?.useSiblingGallery && siblingGallery.length > 1) {
              const targetItem = siblingGallery[wrapLightboxIndex(nextIdx, siblingGallery.length)];
              if (targetItem) {
                setActiveTarget(targetItem);
                onSelectTarget?.(targetItem);
              }
            } else {
              setLightboxState((prev) => (prev ? { ...prev, index: nextIdx } : prev));
            }
          }}
          onClose={() => setLightboxState(null)}
          onOpenExternal={
            lightboxState?.useSiblingGallery ||
            (activeTarget && lightboxState?.items[0]?.path === activeTarget.path)
              ? () => handleOpenExternalBinary()
              : undefined
          }
          loadingItem={Boolean(lightboxState?.useSiblingGallery && loading)}
          loadingLabel={
            progress && progress.totalBytes > 0
              ? `正在加载原图 ${humanBytes(progress.loadedBytes)} / ${humanBytes(progress.totalBytes)}…`
              : "正在加载原图…"
          }
          errorText={lightboxState?.useSiblingGallery ? error : null}
        />

        {conflictState.open && conflictSheetComp ? (() => {
          const ConflictSheet = conflictSheetComp;
          return (
            <ConflictSheet
              title="文件已被外部修改"
              fileName={activeTarget?.displayName || activeTarget?.path || "文件"}
              state={conflictState}
              draftText={draft}
              onCancel={() => dispatchConflict({ type: "CLOSE" })}
              onSelectTab={(tab) => dispatchConflict({ type: "SET_TAB", tab })}
              onPeekRemote={() => void handlePeekConflictRemote()}
              onCopyDraft={handleCopyConflictDraft}
              onRequestDiscardReload={() => dispatchConflict({ type: "REQUEST_DISCARD_RELOAD" })}
              onRequestForceOverwrite={() => dispatchConflict({ type: "REQUEST_FORCE_OVERWRITE" })}
              onBackToOverview={() => dispatchConflict({ type: "BACK_TO_OVERVIEW" })}
              onConfirmDiscardReload={() => void handleConfirmConflictReload()}
              onConfirmForceOverwrite={() => void handleConfirmConflictOverwrite()}
            />
          );
        })() : null}

        <PocketDialog
          visible={discardOpen}
          onDismiss={() => {
            pendingDismissAfterDiscardRef.current = false;
            setDiscardOpen(false);
          }}
          title="放弃未保存的修改？"
          body="当前文件包含尚未保存的改动，离开编辑模式将丢失这些更改。"
          actions={[
            {
              label: "继续编辑",
              tone: "ghost",
              onPress: () => {
                pendingDismissAfterDiscardRef.current = false;
                setDiscardOpen(false);
              },
            },
            {
              label: "放弃修改",
              tone: "danger",
              onPress: () => {
                const shouldDismiss = pendingDismissAfterDiscardRef.current;
                pendingDismissAfterDiscardRef.current = false;
                setDiscardOpen(false);
                setEditing(false);
                setDraft(fullText);
                if (shouldDismiss) onDismiss();
              },
            },
          ]}
        />

        <PocketDialog
          visible={deleteOpen}
          onDismiss={() => {
            if (!deleting) setDeleteOpen(false);
          }}
          title="删除文件"
          body={writePath ? `确定永久删除「${writePath}」？此操作不可撤销。` : "确定删除该文件？此操作不可撤销。"}
          actions={[
            {
              label: "取消",
              tone: "ghost",
              disabled: deleting,
              onPress: () => setDeleteOpen(false),
            },
            {
              label: deleting ? "删除中…" : "确认删除",
              tone: "danger",
              loading: deleting,
              disabled: deleting,
              onPress: () => void handleConfirmDeleteFile(),
            },
          ]}
        />

        <PocketToast
          visible={Boolean(toastMsg)}
          message={toastMsg}
          tone="info"
          duration={1800}
          bottom={insets.bottom + 24}
          onDismiss={() => setToastMsg(null)}
        />
      </View>
    </Modal>
  );
}

/** Leave the original ScrollView mounted while the full-resolution image is open. */
function MarkdownDocument({ agent, directory, fullText, style, padLeft, padRight, openFile, openImage, onDeleted }: {
  agent: Agent;
  directory: string;
  fullText: string;
  style: ReturnType<typeof buildViewerMdStyles>;
  padLeft: number;
  padRight: number;
  openFile: (target: ParsedFileTarget) => void;
  openImage: (uri: string, alt?: string) => void;
  onDeleted?: (path: string) => void;
}) {
  const openRemote = React.useContext?.(MarkdownWebContext);
  const [illustration, setIllustration] = useState<ParsedFileTarget | null>(null);
  const openTarget = useCallback((file: ParsedFileTarget) => {
    if (isDocumentIllustration(file)) setIllustration(file);
    else openFile(file);
  }, [openFile]);
  const renderImage = useCallback(({ src, alt }: { src: string; alt: string }) => (
    resolveMobileRemoteLink(src).kind !== "other" ?
    <PocketButton variant="soft" onPress={() => openRemote?.(src)}>在来源电脑查看图片</PocketButton> :
    <DocumentImage host={agent} directory={directory} src={src} alt={alt} openFile={openTarget} openImage={openImage} />
  ), [agent, directory, openTarget, openImage, openRemote]);
  const openLink = useCallback((url: string) => {
    if (resolveMobileRemoteLink(url).kind !== "other") { openRemote?.(url); return false; }
    const parsed = resolveDocumentLink(url, directory);
    if (parsed) openTarget(parsed);
    else if (/^(?:mailto|tel):/i.test(url.trim())) void Linking.openURL(url).catch(() => {});
    return false;
  }, [directory, openTarget, openRemote]);
  return (
    <>
      <ScrollView contentContainerStyle={{ paddingLeft: padLeft + space.xs, paddingRight: padRight + space.xs, paddingVertical: space.md }}>
        <MdImageContext.Provider value={renderImage}>
          <Md style={style} onLinkPress={openLink}>{fixCjkEmphasis(fullText)}</Md>
        </MdImageContext.Provider>
      </ScrollView>
      {illustration && (
        <MobileFileViewerModal visible agent={agent} target={illustration} onDeleted={onDeleted}
          onDismiss={() => setIllustration(null)} />
      )}
    </>
  );
}

function ToolbarChip({ icon, label, active, danger, disabled, onPress }: { icon: PocketIcon; label: string; active?: boolean; danger?: boolean; disabled?: boolean; onPress: () => void }) {
  const p = usePalette();
  const fg = danger ? p.error : active ? p.accentText : p.ink;
  const bg = danger ? p.errorContainer : active ? p.accentContainer : p.surface;
  const borderColor = danger ? p.error : active ? p.accentText : p.divider;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !!disabled, selected: active }}
      disabled={disabled}
      hitSlop={{ top: 4, bottom: 4, left: 2, right: 2 }}
      onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: 34, paddingHorizontal: 11, borderRadius: radius.pill, backgroundColor: pressed && !disabled ? p.surface3 : bg, borderWidth: 1, borderColor, opacity: disabled ? 0.45 : 1 })}
    >
      <MaterialCommunityIcons name={icon} size={15} color={fg} />
      <Text style={{ color: fg, fontFamily: active || danger ? fonts.bodyBold : fonts.bodySemi, fontSize: 12 }}>{label}</Text>
    </Pressable>
  );
}
