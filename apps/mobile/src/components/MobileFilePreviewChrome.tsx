/**
 * Shared File Browser & File Viewer UI Chrome for Mobile (`apps/mobile`):
 * - `MobileFileBrowserRow`, `MobileFileBreadcrumbBar`, `MobileFileBrowserLoadingSkeleton`
 * - `MobileFileViewerHeader`, `MobileFileViewerProgressBanner`, `MobileFileViewerToolbarChip`
 * - `MobileTableScrollHint` for wide spreadsheet/table horizontal scroll affordance
 */
import { memo, useEffect, useRef, type ComponentRef, type ReactNode } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { FileEntry, GitFileStatusCode } from "@herdr-pocket/protocol";
import type { FileFullLoadProgress } from "../lib/fileFullLoad";
import { formatMobileByteSize } from "../lib/filePreview";
import {
  buildMobileViewerMetaSummary,
  formatMobileFileMtime,
  resolveMobileFileBadgeMeta,
  type MobileFileBadgeMeta,
  type MobileFileCategory,
} from "../lib/mobileFileBadgeMeta";
import { resolveMobileFileViewerChromePlan } from "../lib/mobileFileEditorState";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import type { PocketIcon } from "./pocket";

export {
  buildMobileViewerMetaSummary,
  formatMobileFileMtime,
  resolveMobileFileBadgeMeta,
  type MobileFileBadgeMeta,
  type MobileFileCategory,
};

const TOUCH_MIN_DP = 40;
const SKELETON_ROW_COUNT = 5;
const SKELETON_NAME_WIDTHS = ["58%", "72%", "46%", "66%", "52%"] as const;
const SKELETON_META_WIDTHS = ["30%", "38%", "24%", "34%", "28%"] as const;

function gitStatusStyle(code: GitFileStatusCode, p: Palette): { fg: string; bg: string } {
  switch (code) {
    case "M": case "R": return { fg: p.warn, bg: p.warnContainer };
    case "A": return { fg: p.mint, bg: p.mintContainer };
    case "D": case "U": return { fg: p.error, bg: p.errorContainer };
    default: return { fg: p.muted, bg: p.surface3 };
  }
}

export const MobileFileBrowserRow = memo(function MobileFileBrowserRow({
  item,
  canAct,
  onPress,
  onMore,
}: {
  item: FileEntry;
  canAct: boolean;
  onPress: (entry: FileEntry) => void;
  onMore: (entry: FileEntry) => void;
}) {
  const p = usePalette();
  const badge = resolveMobileFileBadgeMeta({ name: item.name, kind: item.kind, private: item.private }, p);
  const git = item.gitStatus ? gitStatusStyle(item.gitStatus, p) : null;
  const sizeText = item.kind === "file" ? formatMobileByteSize(item.size) : item.kind === "link" ? "外部链接" : "";
  const mtimeText = formatMobileFileMtime(item.mtime);
  const metaParts = [sizeText, mtimeText].filter(Boolean);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${item.kind === "dir" ? "文件夹" : "文件"} ${item.name}`}
      onPress={() => onPress(item)}
      onLongPress={canAct ? () => onMore(item) : undefined}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 10,
        minHeight: 52,
        paddingLeft: space.md,
        paddingRight: canAct ? 6 : space.md,
        paddingVertical: 8,
        borderRadius: radius.md,
        backgroundColor: pressed ? p.surface3 : p.surface,
        borderWidth: 1,
        borderColor: p.divider,
        marginBottom: 6,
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
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {metaParts.map((part, idx) => (
              <Text key={`${idx}-${part}`} numberOfLines={1} style={{ color: p.faint, fontFamily: fonts.mono, fontSize: 11 }}>
                {idx > 0 ? `· ${part}` : part}
              </Text>
            ))}
          </View>
        ) : null}
      </View>

      {git && item.gitStatus ? (
        <View style={{ minWidth: 22, paddingHorizontal: 6, paddingVertical: 2, borderRadius: radius.xs, backgroundColor: git.bg, alignItems: "center" }}>
          <Text style={{ color: git.fg, fontFamily: fonts.monoBold, fontSize: 11 }}>{item.gitStatus}</Text>
        </View>
      ) : null}

      {canAct ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`更多操作 ${item.name}`}
          hitSlop={4}
          onPress={() => onMore(item)}
          style={({ pressed }) => ({ width: 36, height: TOUCH_MIN_DP, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : "transparent" })}
        >
          <MaterialCommunityIcons name="dots-vertical" size={17} color={p.faint} />
        </Pressable>
      ) : null}

      {item.kind === "dir" ? <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint} /> : null}
    </Pressable>
  );
});

export interface MobileBreadcrumbItem {
  label: string;
  path: string;
  portal: boolean;
}

export const MobileFileBreadcrumbBar = memo(function MobileFileBreadcrumbBar({
  breadcrumbs,
  canGoUp,
  isExternalDir,
  onNavigateUp,
  onNavigateTo,
}: {
  breadcrumbs: readonly MobileBreadcrumbItem[];
  canGoUp: boolean;
  isExternalDir: boolean;
  onNavigateUp: () => void;
  onNavigateTo: (path: string, portal: boolean) => void;
}) {
  const p = usePalette();
  const scrollRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const pathKey = breadcrumbs.map((b) => b.path).join("/");

  useEffect(() => {
    const timer = setTimeout(() => {
      scrollRef.current?.scrollToEnd?.({ animated: true });
    }, 30);
    return () => clearTimeout(timer);
  }, [pathKey]);

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, marginBottom: space.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="返回上一级目录"
        disabled={!canGoUp}
        onPress={onNavigateUp}
        style={({ pressed }) => ({ width: TOUCH_MIN_DP, height: TOUCH_MIN_DP, borderRadius: radius.sm, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: 1, borderColor: p.divider, opacity: canGoUp ? 1 : 0.4 })}
      >
        <MaterialCommunityIcons name="arrow-up" size={18} color={p.ink} />
      </Pressable>

      <ScrollView
        ref={scrollRef}
        horizontal
        showsHorizontalScrollIndicator={false}
        onContentSizeChange={() => scrollRef.current?.scrollToEnd?.({ animated: false })}
        contentContainerStyle={{ alignItems: "center", gap: 2, paddingHorizontal: 6 }}
        style={{ flex: 1, minHeight: TOUCH_MIN_DP, borderRadius: radius.sm, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}
      >
        {breadcrumbs.map((crumb, idx) => {
          const isLast = idx === breadcrumbs.length - 1;
          return (
            <View key={`${crumb.path}-${idx}`} style={{ flexDirection: "row", alignItems: "center" }}>
              {idx > 0 ? <MaterialCommunityIcons name="chevron-right" size={14} color={p.faint} /> : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`打开目录 ${crumb.label}`}
                onPress={() => onNavigateTo(crumb.path, crumb.portal)}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  borderRadius: radius.xs,
                  backgroundColor: isLast ? p.surface : pressed ? p.surface3 : "transparent",
                  borderWidth: isLast ? 1 : 0,
                  borderColor: isLast ? p.divider : "transparent",
                })}
              >
                <Text numberOfLines={1} style={{ color: isLast ? p.ink : p.accentText, fontFamily: isLast ? fonts.bodyBold : fonts.bodySemi, fontSize: 12.5 }}>
                  {crumb.label}
                </Text>
              </Pressable>
            </View>
          );
        })}
      </ScrollView>

      {isExternalDir ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="回到工作区根目录"
          onPress={() => onNavigateTo("", false)}
          style={({ pressed }) => ({ height: TOUCH_MIN_DP, paddingHorizontal: 10, borderRadius: radius.sm, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: pressed ? p.surface3 : p.accentContainer, borderWidth: 1, borderColor: p.divider })}
        >
          <MaterialCommunityIcons name="home-outline" size={15} color={p.accentText} />
          <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 12 }}>工作区</Text>
        </Pressable>
      ) : null}
    </View>
  );
});

export const MobileFileBrowserLoadingSkeleton = memo(function MobileFileBrowserLoadingSkeleton() {
  const p = usePalette();
  return (
    <View testID="mobile-file-browser-skeleton" style={{ flex: 1, paddingTop: 2, gap: 6 }}>
      {Array.from({ length: SKELETON_ROW_COUNT }, (_, idx) => (
        <View
          key={idx}
          style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 52, paddingHorizontal: space.md, paddingVertical: 8, borderRadius: radius.md, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider }}
        >
          <View style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: p.surface2 }} />
          <View style={{ flex: 1, gap: 6 }}>
            <View style={{ width: SKELETON_NAME_WIDTHS[idx], height: 12, borderRadius: 6, backgroundColor: p.surface2 }} />
            <View style={{ width: SKELETON_META_WIDTHS[idx], height: 9, borderRadius: 5, backgroundColor: p.surface3 }} />
          </View>
        </View>
      ))}
    </View>
  );
});

export const MobileFileViewerHeader = memo(function MobileFileViewerHeader({
  displayName,
  path,
  mime,
  metaSummary,
  leadingVisual,
  editing,
  dirty,
  saving,
  canEdit,
  readOnlyReason,
  lineRangeTag,
  showSearchBtn,
  searchOpen,
  padLeft,
  padRight,
  onClose,
  onSave,
  onStartEdit,
  onReadOnlyPress,
  onToggleSearch,
}: {
  displayName: string;
  path: string;
  mime?: string;
  metaSummary: string;
  leadingVisual?: ReactNode;
  editing: boolean;
  dirty: boolean;
  saving: boolean;
  canEdit: boolean;
  readOnlyReason: string | null;
  lineRangeTag: string | null;
  showSearchBtn: boolean;
  searchOpen: boolean;
  padLeft: number;
  padRight: number;
  onClose: () => void;
  onSave: () => void;
  onStartEdit: () => void;
  onReadOnlyPress: () => void;
  onToggleSearch: () => void;
}) {
  const p = usePalette();
  const badge = resolveMobileFileBadgeMeta({ name: displayName || path, kind: "file", mime }, p);
  const chromePlan = resolveMobileFileViewerChromePlan({
    editing,
    dirty,
    saving,
    canEdit,
    hasReadOnlyReason: Boolean(readOnlyReason),
    isImage: false,
    isMedia: false,
    isBinary: false,
  });

  return (
    <View
      testID="mobile-file-viewer-header"
      style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: padLeft, paddingRight: padRight, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface }}
    >
      <Pressable
        testID="mobile-file-viewer-close-btn"
        accessibilityRole="button"
        accessibilityLabel="关闭文件查看器"
        disabled={chromePlan.closeDisabled}
        onPress={onClose}
        style={({ pressed }) => ({ width: TOUCH_MIN_DP, height: TOUCH_MIN_DP, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: 1, borderColor: p.divider, opacity: chromePlan.closeDisabled ? 0.45 : 1, flexShrink: 0 })}
      >
        <MaterialCommunityIcons name="close" size={20} color={p.ink} />
      </Pressable>

      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {leadingVisual ?? (
            <View style={{ width: 22, height: 22, borderRadius: 6, backgroundColor: badge.bg, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <MaterialCommunityIcons name={badge.icon} size={13} color={badge.fg} />
            </View>
          )}
          <Text numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, minWidth: 0, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 15 }}>
            {displayName || "文件预览"}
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
          {metaSummary || path}
        </Text>
      </View>

      {chromePlan.headerPrimaryAction === "save" ? (
        <Pressable
          testID="mobile-file-viewer-header-save-btn"
          accessibilityRole="button"
          accessibilityLabel={saving ? "保存中" : "保存修改"}
          disabled={saving || !dirty}
          onPress={onSave}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: TOUCH_MIN_DP, paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: dirty ? p.primary : p.surface2, opacity: saving || !dirty ? 0.55 : pressed ? 0.85 : 1, flexShrink: 0 })}
        >
          <MaterialCommunityIcons name="content-save-outline" size={15} color={dirty ? p.onPrimary : p.muted} />
          <Text style={{ color: dirty ? p.onPrimary : p.muted, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>
            {saving ? "保存中…" : "保存"}
          </Text>
        </Pressable>
      ) : chromePlan.headerPrimaryAction === "edit" ? (
        <Pressable
          testID="mobile-file-viewer-header-edit-btn"
          accessibilityRole="button"
          accessibilityLabel="编辑文件"
          onPress={onStartEdit}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: TOUCH_MIN_DP, paddingHorizontal: 12, borderRadius: radius.pill, backgroundColor: pressed ? p.primaryPressed : p.primary, flexShrink: 0 })}
        >
          <MaterialCommunityIcons name="pencil-outline" size={14} color={p.onPrimary} />
          <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 12.5 }}>编辑</Text>
        </Pressable>
      ) : chromePlan.headerPrimaryAction === "readonly" && readOnlyReason ? (
        <Pressable
          testID="mobile-file-viewer-header-readonly-btn"
          accessibilityRole="button"
          accessibilityLabel={`只读：${readOnlyReason}`}
          onPress={onReadOnlyPress}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 34, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface2, borderWidth: 1, borderColor: p.divider, flexShrink: 0 })}
        >
          <MaterialCommunityIcons name="lock-outline" size={13} color={p.muted} />
          <Text style={{ color: p.muted, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>只读</Text>
        </Pressable>
      ) : null}

      {showSearchBtn ? (
        <Pressable
          testID="mobile-file-viewer-header-search-btn"
          accessibilityRole="button"
          accessibilityLabel={searchOpen ? "关闭文内搜索" : "文内搜索"}
          onPress={onToggleSearch}
          style={({ pressed }) => ({ width: TOUCH_MIN_DP, height: TOUCH_MIN_DP, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: searchOpen ? p.accentContainer : pressed ? p.surface3 : p.surface2, borderWidth: 1, borderColor: searchOpen ? p.accentText : p.divider, flexShrink: 0 })}
        >
          <MaterialCommunityIcons name="magnify" size={19} color={searchOpen ? p.accentText : p.ink} />
        </Pressable>
      ) : null}
    </View>
  );
});

export const MobileFileViewerEditBar = memo(function MobileFileViewerEditBar({
  dirty,
  saving,
  padLeft,
  padRight,
  onExitEdit,
}: {
  dirty: boolean;
  saving: boolean;
  padLeft: number;
  padRight: number;
  onExitEdit: () => void;
}) {
  const p = usePalette();
  const plan = resolveMobileFileViewerChromePlan({
    editing: true,
    dirty,
    saving,
    canEdit: true,
    hasReadOnlyReason: false,
    isImage: false,
    isMedia: false,
    isBinary: false,
  }).editBar;

  return (
    <View
      testID="mobile-file-viewer-edit-bar"
      style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingLeft: padLeft, paddingRight: padRight, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: p.divider, backgroundColor: p.surface2 }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: saving ? p.accentText : dirty ? p.warn : p.mint, flexShrink: 0 }} />
        <Text numberOfLines={1} style={{ color: dirty ? p.warn : p.muted, fontFamily: fonts.bodySemi, fontSize: 12 }}>
          {plan.statusText}
        </Text>
      </View>
      <Pressable
        testID="mobile-file-viewer-exit-edit-btn"
        accessibilityRole="button"
        accessibilityLabel={plan.exitAccessibilityLabel}
        disabled={plan.exitDisabled}
        onPress={onExitEdit}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 34, paddingHorizontal: 11, borderRadius: radius.pill, backgroundColor: pressed && !plan.exitDisabled ? p.surface3 : p.surface, borderWidth: 1, borderColor: dirty ? p.warn : p.divider, opacity: plan.exitDisabled ? 0.45 : 1, flexShrink: 0 })}
      >
        <MaterialCommunityIcons name="arrow-left" size={14} color={dirty ? p.warn : p.ink} />
        <Text style={{ color: dirty ? p.warn : p.ink, fontFamily: fonts.bodySemi, fontSize: 12 }}>
          {plan.exitLabel}
        </Text>
      </Pressable>
    </View>
  );
});

export const MobileFileViewerProgressBanner = memo(function MobileFileViewerProgressBanner({
  mode,
  progress,
  routeBadge,
  notice,
  spinner,
  padLeft,
  padRight,
  onRetry,
}: {
  mode: "loading" | "notice";
  progress?: FileFullLoadProgress | null;
  routeBadge?: string | null;
  notice?: string | null;
  spinner?: ReactNode;
  padLeft: number;
  padRight: number;
  onRetry?: () => void;
}) {
  const p = usePalette();
  const hasTotals = Boolean(progress && progress.totalBytes > 0);
  const pct = hasTotals && progress ? Math.min(100, Math.max(4, Math.round((progress.loadedBytes / progress.totalBytes) * 100))) : 16;

  if (mode === "loading") {
    return (
      <View testID="mobile-file-viewer-loading" style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: space.xl }}>
        <View style={{ width: "100%", maxWidth: 300, padding: space.lg, borderRadius: radius.card, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, alignItems: "center", gap: space.sm }}>
          {spinner ?? <MaterialCommunityIcons name="file-download-outline" size={26} color={p.accentText} />}
          <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 13.5, textAlign: "center" }}>
            {hasTotals && progress
              ? `正在加载全文 ${formatMobileByteSize(progress.loadedBytes)} / ${formatMobileByteSize(progress.totalBytes)}`
              : "正在读取文件…"}
          </Text>
          <View style={{ width: "100%", height: 6, borderRadius: radius.pill, backgroundColor: p.surface3, overflow: "hidden" }}>
            <View style={{ width: `${pct}%`, height: "100%", borderRadius: radius.pill, backgroundColor: p.primary }} />
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {hasTotals ? <Text style={{ color: p.muted, fontFamily: fonts.monoBold, fontSize: 11 }}>{`${pct}%`}</Text> : null}
            {routeBadge ? (
              <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: radius.pill, backgroundColor: p.surface2, borderWidth: 1, borderColor: p.divider }}>
                <Text style={{ color: p.muted, fontFamily: fonts.bodySemi, fontSize: 10.5 }}>{routeBadge}</Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>
    );
  }

  if (!notice) return null;
  return (
    <View testID="mobile-file-viewer-truncation-banner" style={{ paddingLeft: padLeft, paddingRight: padRight, paddingVertical: 8, backgroundColor: p.warnContainer, borderBottomWidth: 1, borderBottomColor: p.divider, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <MaterialCommunityIcons name="alert-circle-outline" size={16} color={p.warn} />
        <Text style={{ flex: 1, minWidth: 0, color: p.warn, fontFamily: fonts.bodySemi, fontSize: 12, lineHeight: 17 }}>{notice}</Text>
        {onRetry ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="重新加载全文"
            onPress={onRetry}
            style={({ pressed }) => ({ paddingHorizontal: 10, paddingVertical: 5, borderRadius: radius.pill, backgroundColor: pressed ? p.surface3 : p.surface, borderWidth: 1, borderColor: p.warn, flexShrink: 0 })}
          >
            <Text style={{ color: p.warn, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>重试加载</Text>
          </Pressable>
        ) : null}
      </View>
      {hasTotals && progress ? (
        <View style={{ height: 4, borderRadius: radius.pill, backgroundColor: p.surface, overflow: "hidden" }}>
          <View style={{ width: `${pct}%`, height: "100%", borderRadius: radius.pill, backgroundColor: p.warn }} />
        </View>
      ) : null}
    </View>
  );
});

export const MobileFileViewerToolbarChip = memo(function MobileFileViewerToolbarChip({
  icon,
  label,
  active,
  danger,
  disabled,
  onPress,
}: {
  icon: PocketIcon;
  label: string;
  active?: boolean;
  danger?: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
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
});

export const MobileTableScrollHint = memo(function MobileTableScrollHint({ columnCount }: { columnCount: number }) {
  const p = usePalette();
  return (
    <View testID="mobile-table-scroll-hint" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: space.md, paddingVertical: 5, backgroundColor: p.surface2, borderBottomWidth: 1, borderBottomColor: p.divider }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
        <MaterialCommunityIcons name="gesture-swipe-horizontal" size={14} color={p.muted} />
        <Text style={{ color: p.muted, fontFamily: fonts.bodySemi, fontSize: 11 }}>
          {`左右滑动查看全部 ${columnCount} 列 · 点按单元格可复制`}
        </Text>
      </View>
    </View>
  );
});
