/**
 * PC-parity zero-dependency Mobile File Browser (`MobileFileBrowser`) and
 * Full-Screen Syntax-Highlighted File Viewer (`MobileFileViewerModal`).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  Linking,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  TextInput,
  View,
  useWindowDimensions,
} from "react-native";
import { FlashList, type FlashListRef, type ListRenderItem } from "@shopify/flash-list";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Agent, FileEntry, GitFileStatusCode, RpcResult } from "@herdr-pocket/protocol";
import { detectCodeLanguage, tokenizeCodeLine, type SyntaxTokenKind } from "../lib/codeHighlight";
import { isAbortError, loadFileFull, type FileFullLoadProgress } from "../lib/fileFullLoad";
import { parseClickableFileTarget, type ParsedFileTarget } from "../lib/fileLinks";
import { horizontalPad } from "../lib/layoutMetrics";
import { call } from "../lib/relay";
import { friendlyError } from "../lib/session";
import { useSettings } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import { Md } from "./md";
import { PocketButton, PocketSpinner, type PocketIcon } from "./pocket";
import { EmptyState, PocketToast } from "./ui";

type FileReadSlice = RpcResult<"files.read">;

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
  return p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function toWorkspaceRelative(absOrRel: string, root?: string | null): string | null {
  const norm = absOrRel.replace(/\\/g, "/");
  if (!norm.startsWith("/") && !/^[A-Za-z]:\//.test(norm)) {
    return normalizeRelPath(norm);
  }
  if (!root) return null;
  const cleanRoot = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!cleanRoot) return null;
  if (norm === cleanRoot) return "";
  if (norm.startsWith(`${cleanRoot}/`)) {
    return normalizeRelPath(norm.slice(cleanRoot.length + 1));
  }
  return null;
}

function isMarkdownTarget(path: string, lang?: string): boolean {
  if (lang === "md" || lang === "markdown" || lang === "mdx") return true;
  return /\.(?:md|markdown|mdx)$/i.test(path);
}

function fileEntryIcon(entry: FileEntry): { name: PocketIcon; tone: "accent" | "muted" | "sky" | "warn" | "dusk" } {
  if (entry.kind === "dir") return { name: "folder-outline", tone: "accent" };
  if (entry.kind === "link") return { name: "link-variant", tone: "muted" };
  const ext = entry.name.includes(".") ? entry.name.split(".").pop()?.toLowerCase() ?? "" : "";
  switch (ext) {
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return { name: "language-typescript", tone: "sky" };
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return { name: "language-javascript", tone: "warn" };
    case "css":
    case "scss":
    case "less":
      return { name: "language-css3", tone: "sky" };
    case "html":
    case "htm":
    case "xml":
    case "svg":
      return { name: "language-html5", tone: "warn" };
    case "json":
    case "jsonc":
      return { name: "code-json", tone: "warn" };
    case "md":
    case "markdown":
    case "mdx":
      return { name: "language-markdown-outline", tone: "dusk" };
    case "py":
      return { name: "language-python", tone: "sky" };
    case "rs":
      return { name: "language-rust", tone: "warn" };
    case "go":
      return { name: "language-go", tone: "sky" };
    case "sh":
    case "bash":
    case "zsh":
      return { name: "console", tone: "muted" };
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "bmp":
    case "avif":
      return { name: "file-image-outline", tone: "dusk" };
    case "pdf":
      return { name: "file-pdf-box", tone: "warn" };
    case "yaml":
    case "yml":
    case "toml":
    case "ini":
      return { name: "cog-outline", tone: "muted" };
    case "sql":
      return { name: "database-outline", tone: "sky" };
    case "diff":
    case "patch":
      return { name: "file-compare", tone: "dusk" };
    default:
      return { name: "file-document-outline", tone: "muted" };
  }
}

function toneColor(p: Palette, tone: "accent" | "muted" | "sky" | "warn" | "dusk"): string {
  switch (tone) {
    case "accent":
      return p.accentText;
    case "sky":
      return p.sky;
    case "warn":
      return p.warn;
    case "dusk":
      return p.dusk;
    default:
      return p.muted;
  }
}

function gitBadgeColors(code: GitFileStatusCode, p: Palette): { fg: string; bg: string } {
  switch (code) {
    case "M":
    case "R":
      return { fg: p.warn, bg: p.warnContainer };
    case "A":
      return { fg: p.accentText, bg: p.accentContainer };
    case "D":
    case "U":
      return { fg: p.error, bg: p.errorContainer };
    default:
      return { fg: p.muted, bg: p.surface3 };
  }
}

function buildSyntaxColors(p: Palette): Record<SyntaxTokenKind, string> {
  const syn = (p as PaletteWithSyntax).syntax;
  if (p.dark) {
    return {
      plain: p.ink,
      keyword: syn?.keyword ?? "#93C5FD",
      string: syn?.string ?? "#7EE2B8",
      comment: syn?.comment ?? p.faint,
      number: syn?.number ?? "#F8C078",
      boolean: syn?.number ?? "#F8C078",
      type: syn?.type ?? "#A5B4FC",
      property: syn?.property ?? syn?.prop ?? "#7CE0E8",
      tag: syn?.tag ?? "#FCA5A5",
      attr: syn?.attr ?? "#A5B4FC",
      operator: syn?.operator ?? "#93C5FD",
      punctuation: syn?.punctuation ?? syn?.punct ?? p.muted,
      diffAdd: syn?.diffAdd ?? "#7EE2B8",
      diffDel: syn?.diffDel ?? "#FDA4AF",
      diffHunk: syn?.keyword ?? "#93C5FD",
      heading: syn?.keyword ?? "#93C5FD",
    };
  }
  return {
    plain: p.ink,
    keyword: syn?.keyword ?? "#1D4ED8",
    string: syn?.string ?? "#157347",
    comment: syn?.comment ?? p.faint,
    number: syn?.number ?? "#A65200",
    boolean: syn?.number ?? "#A65200",
    type: syn?.type ?? "#4338CA",
    property: syn?.property ?? syn?.prop ?? "#0E6B74",
    tag: syn?.tag ?? "#B42352",
    attr: syn?.attr ?? "#4338CA",
    operator: syn?.operator ?? "#1D4ED8",
    punctuation: syn?.punctuation ?? syn?.punct ?? p.muted,
    diffAdd: syn?.diffAdd ?? "#15803D",
    diffDel: syn?.diffDel ?? "#B91C1C",
    diffHunk: syn?.keyword ?? "#1D4ED8",
    heading: syn?.keyword ?? "#1D4ED8",
  };
}

function buildViewerMdStyles(p: Palette, scale: number) {
  const base = 15 * scale;
  return {
    body: { color: p.ink, fontFamily: fonts.body, fontSize: base, lineHeight: base * 1.6 },
    strong: { fontFamily: fonts.bodyBold, fontWeight: "700" as const },
    em: { fontStyle: "italic" as const },
    heading1: { fontFamily: fonts.cute, fontSize: base * 1.4, lineHeight: base * 1.9, color: p.ink },
    heading2: { fontFamily: fonts.cute, fontSize: base * 1.25, lineHeight: base * 1.7, color: p.ink },
    heading3: { fontFamily: fonts.bodyBold, fontSize: base * 1.12, color: p.ink },
    link: { color: p.accentText },
    bullet_list_icon: { color: p.accentText, marginTop: 1 },
    ordered_list_icon: { color: p.accentText },
    code_inline: {
      fontFamily: fonts.mono,
      fontSize: base * 0.86,
      backgroundColor: p.surface3,
      color: p.ink,
      borderRadius: radius.xs,
      paddingHorizontal: 4,
    },
    fence: {
      fontFamily: fonts.mono,
      fontSize: 12.5 * scale,
      lineHeight: 12.5 * scale * 1.55,
      backgroundColor: p.surface2,
      color: p.ink,
      borderRadius: radius.sm,
      borderWidth: 1,
      borderColor: p.divider,
      padding: space.md,
    },
    code_block: {
      fontFamily: fonts.mono,
      fontSize: 12.5 * scale,
      backgroundColor: p.surface2,
      color: p.ink,
      borderRadius: radius.sm,
      padding: space.md,
      borderWidth: 0,
    },
    blockquote: {
      backgroundColor: p.surface2,
      borderLeftColor: p.accentText,
      borderLeftWidth: 3,
      paddingHorizontal: space.md,
      borderRadius: radius.xs,
    },
    hr: { backgroundColor: p.divider },
    table: { borderColor: p.divider, borderRadius: radius.xs },
    th: { padding: 6 },
    td: { padding: 6, borderColor: p.divider },
  };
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
  onOpenFile: (target: ParsedFileTarget) => void;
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
  const reqSeqRef = useRef(0);
  const lastJumpSeqRef = useRef(0);

  const loadDirectory = useCallback(
    async (
      targetPath: string,
      opts: { hidden: boolean; isRefresh?: boolean; forcePortal?: boolean },
    ) => {
      const seq = ++reqSeqRef.current;
      if (opts.isRefresh) setRefreshing(true);
      else setLoading(true);
      setError(null);

      const loadViaPortal = async (absPath: string) => {
        const portalRes = await call(agent.deviceId, "portal.dirList", {
          agent: agent.key,
          path: absPath,
        });
        if (seq !== reqSeqRef.current) return;
        setExternalDir(portalRes.dirPath);
        setExternalParentDir(portalRes.parentDir);
        setDirPath(portalRes.dirPath);
        setEntries(portalRes.entries ?? []);
        setTruncated(Boolean(portalRes.truncated));
      };

      try {
        const isAbs = targetPath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(targetPath);
        const relInsideWorkspace = isAbs ? toWorkspaceRelative(targetPath, workspaceRoot || agent.cwd) : normalizeRelPath(targetPath);

        if (opts.forcePortal || (isAbs && relInsideWorkspace === null)) {
          await loadViaPortal(targetPath);
          return;
        }

        const rel = relInsideWorkspace ?? "";
        try {
          const res = await call(agent.deviceId, "files.list", {
            agent: agent.key,
            path: rel,
            hidden: opts.hidden,
          });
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
      onOpenFile({
        path: targetPath,
        displayName: entry.name,
        dirPath: parentDirOf(targetPath),
        isAbsolute,
      });
    },
    [externalDir, navigateTo, onOpenFile, resolveEntryPath],
  );

  const renderEntry: ListRenderItem<FileEntry> = useCallback(
    ({ item }) => {
      const iconMeta = fileEntryIcon(item);
      const iconColor = item.private ? p.faint : toneColor(p, iconMeta.tone);
      const gitBadge = item.gitStatus ? gitBadgeColors(item.gitStatus, p) : null;
      const metaText = item.kind === "file" ? humanBytes(item.size) : item.kind === "link" ? "外部链接" : "";

      return (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${item.kind === "dir" ? "文件夹" : "文件"} ${item.name}`}
          onPress={() => handlePressEntry(item)}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            minHeight: 46,
            paddingHorizontal: space.md,
            paddingVertical: 8,
            borderRadius: radius.sm,
            backgroundColor: pressed ? p.surface3 : p.surface,
            borderWidth: 1,
            borderColor: p.divider,
            marginBottom: 6,
            opacity: item.private || item.kind === "link" ? 0.65 : 1,
          })}
        >
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: radius.xs,
              backgroundColor: item.kind === "dir" ? p.accentContainer : p.surface2,
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <MaterialCommunityIcons name={iconMeta.name} size={17} color={iconColor} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Text
                numberOfLines={1}
                style={{
                  flexShrink: 1,
                  color: p.ink,
                  fontFamily: item.kind === "dir" ? fonts.bodyBold : fonts.bodySemi,
                  fontSize: 13.5,
                }}
              >
                {item.name}
              </Text>
              {item.private ? <MaterialCommunityIcons name="lock-outline" size={12} color={p.faint} /> : null}
              {item.symlink ? <MaterialCommunityIcons name="link-variant" size={12} color={p.faint} /> : null}
            </View>
            {metaText ? (
              <Text numberOfLines={1} style={{ color: p.faint, fontFamily: fonts.mono, fontSize: 11 }}>
                {metaText}
              </Text>
            ) : null}
          </View>
          {gitBadge && item.gitStatus ? (
            <View
              style={{
                paddingHorizontal: 6,
                paddingVertical: 2,
                borderRadius: radius.xs,
                backgroundColor: gitBadge.bg,
              }}
            >
              <Text style={{ color: gitBadge.fg, fontFamily: fonts.monoBold, fontSize: 11 }}>
                {item.gitStatus}
              </Text>
            </View>
          ) : null}
          {item.kind === "dir" ? (
            <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} />
          ) : null}
        </Pressable>
      );
    },
    [handlePressEntry, p],
  );

  const canGoUp = Boolean(externalDir ? externalParentDir : dirPath);

  return (
    <View style={{ flex: 1, minHeight: 0, paddingLeft: padLeft, paddingRight: padRight, paddingTop: space.xs }}>
      {/* Breadcrumb bar + Up button */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.xs,
          marginBottom: space.xs,
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="返回上一级目录"
          disabled={!canGoUp}
          onPress={navigateUp}
          hitSlop={4}
          style={({ pressed }) => ({
            width: 34,
            height: 34,
            borderRadius: radius.sm,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: pressed ? p.surface3 : p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
            opacity: canGoUp ? 1 : 0.4,
          })}
        >
          <MaterialCommunityIcons name="arrow-up" size={17} color={p.ink} />
        </Pressable>

        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ alignItems: "center", gap: 2, paddingHorizontal: 2 }}
          style={{
            flex: 1,
            minHeight: 34,
            borderRadius: radius.sm,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <View key={`${crumb.path}-${idx}`} style={{ flexDirection: "row", alignItems: "center" }}>
                {idx > 0 ? <Text style={{ color: p.faint, fontSize: 12, paddingHorizontal: 1 }}>/</Text> : null}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`打开目录 ${crumb.label}`}
                  onPress={() => navigateTo(crumb.path, crumb.portal)}
                  style={({ pressed }) => ({
                    paddingHorizontal: 7,
                    paddingVertical: 5,
                    borderRadius: radius.xs,
                    backgroundColor: pressed ? p.surface3 : "transparent",
                  })}
                >
                  <Text
                    style={{
                      color: isLast ? p.ink : p.accentText,
                      fontFamily: isLast ? fonts.bodyBold : fonts.bodySemi,
                      fontSize: 12.5,
                    }}
                  >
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
            style={({ pressed }) => ({
              height: 34,
              paddingHorizontal: 9,
              borderRadius: radius.sm,
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              backgroundColor: pressed ? p.surface3 : p.accentContainer,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            <MaterialCommunityIcons name="home-outline" size={14} color={p.accentText} />
            <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>工作区</Text>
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
            height: 36,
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
            height: 36,
            paddingHorizontal: 10,
            borderRadius: radius.sm,
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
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
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
          <PocketSpinner size={24} />
          <Text style={{ color: p.faint, fontSize: 12.5 }}>正在读取目录…</Text>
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
          paddingRight: 8,
          paddingLeft: isRangeHit || isActiveSearch ? 5 : 8,
          borderRightWidth: 1,
          borderRightColor: p.divider,
          alignItems: "flex-end",
          flexShrink: 0,
        }}
      >
        <Text
          style={{
            fontFamily: fonts.mono,
            fontSize: Math.max(10.5, fontSize - 1),
            lineHeight,
            color: isRangeHit ? p.accentText : p.faint,
          }}
        >
          {item.lineNumber}
        </Text>
      </View>
      {softWrap ? (
        <View style={{ flex: 1, minWidth: 0, paddingLeft: 10 }}>{lineContent}</View>
      ) : (
        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ paddingLeft: 10, paddingRight: space.md }}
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

export interface MobileFileViewerModalProps {
  visible: boolean;
  agent: Agent;
  target: ParsedFileTarget | null;
  onDismiss: () => void;
  onOpenFolder?: (dirPath: string) => void;
}

export function MobileFileViewerModal({
  visible,
  agent,
  target,
  onDismiss,
  onOpenFolder,
}: MobileFileViewerModalProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { width: screenWidth, height: screenHeight } = useWindowDimensions();
  const textScale = useSettings((s) => s.textScale);

  const [activeTarget, setActiveTarget] = useState<ParsedFileTarget | null>(target);
  const [slice, setSlice] = useState<FileReadSlice | null>(null);
  const [fullText, setFullText] = useState<string>("");
  const [loadNotice, setLoadNotice] = useState<string | null>(null);
  const [progress, setProgress] = useState<FileFullLoadProgress | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [softWrap, setSoftWrap] = useState(true);
  const [mdMode, setMdMode] = useState<"preview" | "source">("preview");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchMatchIdx, setSearchMatchIdx] = useState(0);
  const [toastMsg, setToastMsg] = useState<string | null>(null);

  const listRef = useRef<FlashListRef<CodeLineItem>>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scrolledKeyRef = useRef<string | null>(null);

  useEffect(() => {
    setActiveTarget(target);
  }, [target]);

  useEffect(() => {
    if (!visible || !activeTarget) {
      abortRef.current?.abort();
      abortRef.current = null;
      return;
    }

    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setSlice(null);
    setFullText("");
    setLoadNotice(null);
    setProgress(null);
    setError(null);
    setLoading(true);
    setSearchQuery("");
    setSearchMatchIdx(0);
    setSearchOpen(false);
    setMdMode(activeTarget.lineStart ? "source" : "preview");
    scrolledKeyRef.current = null;

    void loadFileFull(
      ({ offset, maxBytes }) =>
        call(agent.deviceId, "files.read", {
          agent: agent.key,
          path: activeTarget.path,
          offset,
          maxBytes,
        }),
      {
        signal: ctrl.signal,
        onProgress: (prog) => setProgress(prog),
      },
    )
      .then((res) => {
        if (ctrl.signal.aborted) return;
        setSlice(res.slice);
        setFullText(res.text);
        if (res.cappedBySafetyCeiling) {
          setLoadNotice(`文件较大，已安全载入前 ${humanBytes(res.loadedBytes)}`);
        } else if (res.partialError) {
          setLoadNotice(`部分读取中断：${res.partialError.message}`);
        } else if (res.stalled) {
          setLoadNotice(`已加载 ${humanBytes(res.loadedBytes)}，后续分片未返回更多字节`);
        }
      })
      .catch((e) => {
        if (ctrl.signal.aborted || isAbortError(e)) return;
        setError(friendlyError(e));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });

    return () => {
      ctrl.abort();
    };
  }, [activeTarget, agent.deviceId, agent.key, visible]);

  const lang = useMemo(
    () => detectCodeLanguage(slice?.language || activeTarget?.path),
    [activeTarget?.path, slice?.language],
  );
  const isMarkdown = useMemo(
    () => Boolean(activeTarget && !slice?.binary && isMarkdownTarget(activeTarget.path, slice?.language)),
    [activeTarget, slice?.binary, slice?.language],
  );
  const isImage = Boolean(slice?.kind === "image" && slice.base64 && slice.mime);

  const lines = useMemo<CodeLineItem[]>(() => {
    if (!slice || slice.binary) return [];
    return fullText.split(/\r?\n/).map((text, idx) => ({
      lineNumber: idx + 1,
      text,
    }));
  }, [fullText, slice]);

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
    if (isMarkdown && mdMode === "preview") return;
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
  }, [activeTarget, isMarkdown, lines.length, mdMode, visible]);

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

  const handleMdLinkPress = useCallback(
    (url: string): boolean => {
      const parsed = parseClickableFileTarget(url);
      if (parsed) {
        setActiveTarget(parsed);
        return false;
      }
      if (/^(?:https?|mailto|tel):/i.test(url.trim())) {
        void Linking.openURL(url).catch(() => {});
      }
      return false;
    },
    [],
  );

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
  const lineRangeTag =
    activeTarget?.lineStart !== undefined
      ? activeTarget.lineEnd && activeTarget.lineEnd !== activeTarget.lineStart
        ? `L${activeTarget.lineStart}-L${activeTarget.lineEnd}`
        : `L${activeTarget.lineStart}`
      : null;

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="fullScreen" onRequestClose={onDismiss}>
      <View
        style={{
          flex: 1,
          backgroundColor: p.page,
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        }}
      >
        {/* Header */}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            paddingLeft: padLeft,
            paddingRight: padRight,
            paddingVertical: space.sm,
            borderBottomWidth: 1,
            borderBottomColor: p.divider,
            backgroundColor: p.surface,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭文件查看器"
            onPress={onDismiss}
            hitSlop={6}
            style={({ pressed }) => ({
              width: 36,
              height: 36,
              borderRadius: radius.pill,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: pressed ? p.surface3 : p.surface2,
            })}
          >
            <MaterialCommunityIcons name="close" size={20} color={p.ink} />
          </Pressable>

          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ flexShrink: 1, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 15 }}>
                {activeTarget?.displayName || "文件预览"}
              </Text>
              {lineRangeTag ? (
                <View
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 1,
                    borderRadius: radius.xs,
                    backgroundColor: p.accentContainer,
                  }}
                >
                  <Text style={{ color: p.accentText, fontFamily: fonts.monoBold, fontSize: 11 }}>
                    {lineRangeTag}
                  </Text>
                </View>
              ) : null}
            </View>
            <Text numberOfLines={1} style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 11.5 }}>
              {activeTarget?.path ?? ""}
            </Text>
          </View>

          {!isImage && !slice?.binary ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={searchOpen ? "关闭文内搜索" : "文内搜索"}
              onPress={() => {
                if (isMarkdown && mdMode === "preview") setMdMode("source");
                setSearchOpen((v) => !v);
              }}
              hitSlop={4}
              style={({ pressed }) => ({
                width: 36,
                height: 36,
                borderRadius: radius.pill,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: searchOpen ? p.accentContainer : pressed ? p.surface3 : p.surface2,
              })}
            >
              <MaterialCommunityIcons name="magnify" size={18} color={searchOpen ? p.accentText : p.ink} />
            </Pressable>
          ) : null}
        </View>

        {/* Toolbar strip */}
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{
            flexGrow: 0,
            borderBottomWidth: 1,
            borderBottomColor: p.divider,
            backgroundColor: p.surface2,
          }}
          contentContainerStyle={{
            paddingLeft: padLeft,
            paddingRight: padRight,
            paddingVertical: 7,
            gap: space.xs,
            alignItems: "center",
          }}
        >
          {slice ? (
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: radius.pill,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <Text style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 11 }}>
                {[lang.toUpperCase(), lines.length > 0 ? `${lines.length} 行` : null, humanBytes(slice.size)]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            </View>
          ) : null}

          {isMarkdown ? (
            <ToolbarChip
              icon={mdMode === "preview" ? "code-tags" : "file-eye-outline"}
              label={mdMode === "preview" ? "源码" : "预览"}
              active={mdMode === "preview"}
              onPress={() => setMdMode((m) => (m === "preview" ? "source" : "preview"))}
            />
          ) : null}

          {!isImage && !slice?.binary && (!isMarkdown || mdMode === "source") ? (
            <ToolbarChip
              icon={softWrap ? "wrap" : "wrap-disabled"}
              label={softWrap ? "换行" : "横向滚动"}
              active={softWrap}
              onPress={() => setSoftWrap((v) => !v)}
            />
          ) : null}

          <ToolbarChip icon="content-copy" label="复制路径" onPress={handleCopyPath} />

          {!isImage && !slice?.binary && fullText.length > 0 ? (
            <ToolbarChip icon="file-document-multiple-outline" label="复制全文" onPress={handleCopyContent} />
          ) : null}

          {onOpenFolder && activeTarget ? (
            <ToolbarChip icon="folder-open-outline" label="所在目录" onPress={handleOpenParentFolder} />
          ) : null}
        </ScrollView>

        {/* In-file search bar */}
        {searchOpen && !isImage && !slice?.binary ? (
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
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: padLeft,
              paddingVertical: 6,
              backgroundColor: p.warnContainer,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
            }}
          >
            <MaterialCommunityIcons name="information-outline" size={15} color={p.warn} />
            <Text style={{ flex: 1, color: p.warn, fontSize: 12 }}>{loadNotice}</Text>
          </View>
        ) : null}

        {/* Body */}
        <View style={{ flex: 1, minHeight: 0 }}>
          {loading ? (
            <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
              <PocketSpinner size={26} />
              <Text style={{ color: p.muted, fontSize: 13 }}>
                {progress && progress.totalBytes > 0
                  ? `正在加载 ${humanBytes(progress.loadedBytes)} / ${humanBytes(progress.totalBytes)}…`
                  : "正在读取文件…"}
              </Text>
            </View>
          ) : error ? (
            <View style={{ flex: 1, justifyContent: "center" }}>
              <EmptyState
                mood="waiting"
                title="文件读取失败"
                body={error}
                action={
                  onOpenFolder && activeTarget ? (
                    <PocketButton variant="soft" size="sm" icon="folder-open-outline" onPress={handleOpenParentFolder}>
                      查看所在目录
                    </PocketButton>
                  ) : undefined
                }
              />
            </View>
          ) : isImage && slice?.base64 && slice.mime ? (
            <ScrollView
              contentContainerStyle={{
                flexGrow: 1,
                alignItems: "center",
                justifyContent: "center",
                padding: space.lg,
                gap: space.md,
              }}
            >
              <Image
                source={{ uri: `data:${slice.mime};base64,${slice.base64}` }}
                accessibilityLabel={activeTarget?.displayName || "图片预览"}
                resizeMode="contain"
                style={{
                  width: Math.max(200, screenWidth - space.lg * 2),
                  height: Math.max(220, screenHeight * 0.62),
                  borderRadius: radius.sm,
                  backgroundColor: p.surface2,
                }}
              />
              <Text style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 12 }}>
                {slice.mime} · {humanBytes(slice.size)}
              </Text>
            </ScrollView>
          ) : slice?.binary ? (
            <View style={{ flex: 1, justifyContent: "center" }}>
              <EmptyState
                mood="sleepy"
                title="暂不支持直接预览此二进制文件"
                body={`${slice.mime ?? "application/octet-stream"} · ${humanBytes(slice.size)}`}
                action={
                  onOpenFolder && activeTarget ? (
                    <PocketButton variant="soft" size="sm" icon="folder-open-outline" onPress={handleOpenParentFolder}>
                      查看所在目录
                    </PocketButton>
                  ) : undefined
                }
              />
            </View>
          ) : isMarkdown && mdMode === "preview" ? (
            <ScrollView
              contentContainerStyle={{
                paddingLeft: padLeft + space.xs,
                paddingRight: padRight + space.xs,
                paddingVertical: space.md,
              }}
            >
              <Md style={viewerMdStyle} onLinkPress={handleMdLinkPress}>
                {fullText}
              </Md>
            </ScrollView>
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

function ToolbarChip({
  icon,
  label,
  active,
  onPress,
}: {
  icon: PocketIcon;
  label: string;
  active?: boolean;
  onPress: () => void;
}) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
        height: 30,
        paddingHorizontal: 10,
        borderRadius: radius.pill,
        backgroundColor: active ? p.accentContainer : pressed ? p.surface3 : p.surface,
        borderWidth: 1,
        borderColor: active ? p.accentText : p.divider,
      })}
    >
      <MaterialCommunityIcons name={icon} size={14} color={active ? p.accentText : p.ink} />
      <Text
        style={{
          color: active ? p.accentText : p.ink,
          fontFamily: active ? fonts.bodyBold : fonts.bodySemi,
          fontSize: 12,
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}
