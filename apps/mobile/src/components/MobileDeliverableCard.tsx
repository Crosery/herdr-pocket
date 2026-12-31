/**
 * Cross-platform Mobile deliverable card for `file`, `photo`, and sandboxed `card` micro-widgets.
 *
 * Visual & functional parity with Desktop:
 * - Zero emoji; pink-accented Atmamis `usePalette()` tokens + `MaterialCommunityIcons`
 * - Action bar positioned strictly below Header so native WebView layers never cover buttons
 * - Micro-widget HTML automatically rewrites `:hover` rules into `@media (hover: hover)`
 *   to avoid sticky touch hover on iOS / Android
 */

import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Image, Linking, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Text } from "react-native-paper";
import { requireNativeView } from "expo";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import {
  CHAT_DELIVERABLE_LIMITS,
  buildDeliverableHttpUrl,
  parseChatDeliverableEvent,
  type ChatDeliverableCardItem,
  type ChatDeliverableFileItem,
  type ChatDeliverableItem,
  type ChatDeliverablePhotoItem,
} from "@herdr-pocket/protocol";
import { PocketNative } from "../../modules/pocket-native";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, type Palette } from "../theme/tokens";
import {
  buildMobileDeliverableWidgetHtml,
  formatMobileDeliverableBytes,
  resolveMobileDeliverableBaseUrl,
  shortMobileDeliverableMime,
} from "../lib/mobileDeliverableWidget";

export { buildMobileDeliverableWidgetHtml } from "../lib/mobileDeliverableWidget";

const NativeWidgetWebView = PocketNative?.supportsHtmlPreview
  ? requireNativeView<{ html: string; style: { flex: number; height?: number }; onPreviewError: () => void }>("PocketNative")
  : null;

function fileIconName(mime: string): keyof typeof MaterialCommunityIcons.glyphMap {
  const m = mime.toLowerCase();
  if (m.startsWith("image/")) return "image-outline";
  if (m.startsWith("video/")) return "filmstrip";
  if (m.startsWith("audio/")) return "music-note-outline";
  if (m.includes("zip") || m.includes("gzip") || m.includes("tar")) return "archive-outline";
  if (m.includes("spreadsheet") || m.includes("csv")) return "file-delimited-outline";
  if (m.includes("json") || m.includes("html") || m.includes("xml") || m.includes("yaml")) return "file-code-outline";
  return "file-document-outline";
}

function ActionPill({
  icon,
  label,
  primary = false,
  onPress,
  p,
}: {
  readonly icon: keyof typeof MaterialCommunityIcons.glyphMap;
  readonly label: string;
  readonly primary?: boolean;
  readonly onPress: () => void;
  readonly p: Palette;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      style={({ pressed }) => [
        styles.actionBtn,
        {
          backgroundColor: primary ? p.primary : pressed ? p.accentContainer : p.surface2,
          borderColor: primary ? p.primary : p.divider,
          opacity: pressed ? 0.88 : 1,
        },
      ]}
    >
      <MaterialCommunityIcons name={icon} size={14} color={primary ? p.onPrimary : p.ink} />
      <Text style={[styles.actionLabel, { color: primary ? p.onPrimary : p.ink }]}>{label}</Text>
    </Pressable>
  );
}

export interface MobileDeliverableCardProps {
  readonly item: ChatDeliverableItem;
  readonly directHttpBaseUrl?: string | null;
  readonly onOpenPath?: (targetPath: string, item?: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => void;
  readonly onDownloadFile?: (item: ChatDeliverableFileItem | ChatDeliverablePhotoItem, url: string | null) => void;
}

const MobileMicroWidgetCard = memo(function MobileMicroWidgetCard({
  item,
  p,
}: {
  readonly item: ChatDeliverableCardItem;
  readonly p: Palette;
}) {
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [nativeFailed, setNativeFailed] = useState(false);

  const built = useMemo(() => buildMobileDeliverableWidgetHtml(item, p), [item, p]);
  const widgetHeight = expanded
    ? Math.max(built.initialHeightPx, Math.min(CHAT_DELIVERABLE_LIMITS.maxWidgetHeightPx, 460))
    : built.initialHeightPx;

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1800);
    return () => clearTimeout(t);
  }, [copied]);

  const handleCopy = useCallback(() => {
    void Clipboard.setStringAsync(item.html);
    setCopied(true);
  }, [item.html]);

  const canRenderNative = Boolean(NativeWidgetWebView && !nativeFailed);

  return (
    <View style={[styles.card, { backgroundColor: p.surface, borderColor: p.accentBorder }]}>
      <View style={[styles.header, { backgroundColor: p.surface2, borderBottomColor: p.divider }]}>
        <View style={styles.headerMain}>
          <View style={[styles.iconBadge, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
            <MaterialCommunityIcons name="widgets-outline" size={16} color={p.accentText} />
          </View>
          <View style={styles.titleWrap}>
            <Text numberOfLines={1} style={[styles.title, { color: p.ink }]}>
              {item.title}
            </Text>
            {item.summary ? (
              <Text numberOfLines={1} style={[styles.metaText, { color: p.muted }]}>
                {item.summary}
              </Text>
            ) : null}
          </View>
        </View>
        <View style={[styles.badge, { backgroundColor: p.accentContainer }]}>
          <MaterialCommunityIcons name="shield-check-outline" size={12} color={p.accentText} />
          <Text style={[styles.badgeText, { color: p.accentText }]}>沙箱交互</Text>
        </View>
      </View>

      {/* Action bar strictly below Header so native WebView layers never occlude buttons. */}
      <View style={[styles.actionBar, { borderBottomColor: p.divider, backgroundColor: p.surface }]}>
        <ActionPill
          icon={viewMode === "preview" ? "code-tags" : "eye-outline"}
          label={viewMode === "preview" ? "查看源码" : "返回预览"}
          onPress={() => setViewMode((m) => (m === "preview" ? "source" : "preview"))}
          p={p}
        />
        <ActionPill
          icon={expanded ? "arrow-collapse-vertical" : "arrow-expand-vertical"}
          label={expanded ? "收起高度" : "展开高度"}
          onPress={() => setExpanded((v) => !v)}
          p={p}
        />
        <ActionPill
          icon={copied ? "check" : "content-copy"}
          label={copied ? "已复制" : "复制代码"}
          onPress={handleCopy}
          p={p}
        />
      </View>

      {viewMode === "preview" && canRenderNative && NativeWidgetWebView ? (
        <View style={[styles.widgetStage, { height: widgetHeight }]}>
          <NativeWidgetWebView
            html={built.html}
            style={{ flex: 1, height: widgetHeight }}
            onPreviewError={() => setNativeFailed(true)}
          />
        </View>
      ) : (
        <ScrollView style={[styles.sourceBox, { backgroundColor: p.surface2 }]} nestedScrollEnabled>
          {viewMode === "preview" && !canRenderNative ? (
            <Text style={[styles.fallbackNote, { color: p.muted }]}>
              当前环境未启用原生组件视图，已安全展示源码。
            </Text>
          ) : null}
          <Text selectable style={[styles.sourceCode, { color: p.ink }]}>
            {item.html}
          </Text>
        </ScrollView>
      )}
    </View>
  );
});

export const MobileDeliverableCard = memo(function MobileDeliverableCard({
  item,
  directHttpBaseUrl,
  onOpenPath,
  onDownloadFile,
}: MobileDeliverableCardProps) {
  const p = usePalette();
  const [pathCopied, setPathCopied] = useState(false);

  useEffect(() => {
    if (!pathCopied) return;
    const t = setTimeout(() => setPathCopied(false), 1800);
    return () => clearTimeout(t);
  }, [pathCopied]);

  const handleCopyPath = useCallback((path: string) => {
    void Clipboard.setStringAsync(path);
    setPathCopied(true);
  }, []);

  const handleDownload = useCallback(
    (target: ChatDeliverableFileItem | ChatDeliverablePhotoItem) => {
      const url = directHttpBaseUrl ? buildDeliverableHttpUrl(directHttpBaseUrl, target, { download: true }) : null;
      if (onDownloadFile) {
        onDownloadFile(target, url);
        return;
      }
      if (url) {
        void Linking.openURL(url).catch(() => {});
        return;
      }
      onOpenPath?.(target.path, target);
    },
    [directHttpBaseUrl, onDownloadFile, onOpenPath],
  );

  if (item.kind === "card") {
    return <MobileMicroWidgetCard item={item} p={p} />;
  }

  if (item.kind === "photo") {
    const previewUrl = directHttpBaseUrl ? buildDeliverableHttpUrl(directHttpBaseUrl, item) : null;
    const dimLabel = item.width && item.height ? `${item.width} × ${item.height}` : null;
    const sizeLabel = formatMobileDeliverableBytes(item.sizeBytes);

    return (
      <View style={[styles.card, { backgroundColor: p.surface, borderColor: p.accentBorder }]}>
        <View style={[styles.header, { backgroundColor: p.surface2, borderBottomColor: p.divider }]}>
          <View style={styles.headerMain}>
            <View style={[styles.iconBadge, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
              <MaterialCommunityIcons name="image-outline" size={16} color={p.accentText} />
            </View>
            <View style={styles.titleWrap}>
              <Text numberOfLines={1} style={[styles.title, { color: p.ink }]}>
                {item.fileName}
              </Text>
              <Text numberOfLines={1} style={[styles.metaMono, { color: p.muted }]}>
                {[dimLabel, sizeLabel].filter(Boolean).join(" · ")}
              </Text>
            </View>
          </View>
          <View style={[styles.badge, { backgroundColor: p.accentContainer }]}>
            <Text style={[styles.badgeText, { color: p.accentText }]}>{shortMobileDeliverableMime(item.mime)}</Text>
          </View>
        </View>

        <View style={[styles.actionBar, { borderBottomColor: p.divider, backgroundColor: p.surface }]}>
          <ActionPill icon="eye-outline" label="查看大图" primary onPress={() => onOpenPath?.(item.path, item)} p={p} />
          <ActionPill icon="download-outline" label="下载" onPress={() => handleDownload(item)} p={p} />
          <ActionPill
            icon={pathCopied ? "check" : "folder-search-outline"}
            label={pathCopied ? "已复制路径" : "定位路径"}
            onPress={() => handleCopyPath(item.path)}
            p={p}
          />
        </View>

        <View style={styles.photoStage}>
          {previewUrl ? (
            <Pressable onPress={() => onOpenPath?.(item.path, item)} accessibilityRole="imagebutton">
              <Image
                source={{ uri: previewUrl }}
                style={[styles.photoImg, { backgroundColor: p.surface2, borderColor: p.divider }]}
                resizeMode="contain"
              />
            </Pressable>
          ) : null}
          {item.caption ? <Text style={[styles.caption, { color: p.ink }]}>{item.caption}</Text> : null}
          <Text numberOfLines={1} style={[styles.pathMono, { color: p.muted }]}>
            {item.path}
          </Text>
        </View>
      </View>
    );
  }

  const displayTitle = item.title?.trim() || item.fileName;
  const sizeLabel = formatMobileDeliverableBytes(item.sizeBytes);

  return (
    <View style={[styles.card, { backgroundColor: p.surface, borderColor: p.accentBorder }]}>
      <View style={[styles.header, { backgroundColor: p.surface2, borderBottomColor: p.divider }]}>
        <View style={styles.headerMain}>
          <View style={[styles.iconBadge, { backgroundColor: p.accentContainer, borderColor: p.accentBorder }]}>
            <MaterialCommunityIcons name={fileIconName(item.mime)} size={16} color={p.accentText} />
          </View>
          <View style={styles.titleWrap}>
            <Text numberOfLines={1} style={[styles.title, { color: p.ink }]}>
              {displayTitle}
            </Text>
            <Text numberOfLines={1} style={[styles.metaMono, { color: p.muted }]}>
              {[item.title && item.title !== item.fileName ? item.fileName : null, sizeLabel].filter(Boolean).join(" · ")}
            </Text>
          </View>
        </View>
        <View style={[styles.badge, { backgroundColor: p.accentContainer }]}>
          <Text style={[styles.badgeText, { color: p.accentText }]}>{shortMobileDeliverableMime(item.mime)}</Text>
        </View>
      </View>

      <View style={[styles.actionBar, { borderBottomColor: p.divider, backgroundColor: p.surface }]}>
        <ActionPill icon="eye-outline" label="预览" primary onPress={() => onOpenPath?.(item.path, item)} p={p} />
        <ActionPill icon="download-outline" label="下载" onPress={() => handleDownload(item)} p={p} />
        <ActionPill
          icon={pathCopied ? "check" : "folder-search-outline"}
          label={pathCopied ? "已复制路径" : "定位路径"}
          onPress={() => handleCopyPath(item.path)}
          p={p}
        />
      </View>

      <View style={styles.pathFooter}>
        <Text numberOfLines={1} style={[styles.pathMono, { color: p.muted }]}>
          {item.path}
        </Text>
      </View>
    </View>
  );
});

export const MobileSystemDeliverableView = memo(function MobileSystemDeliverableView({
  text,
  directEndpoint,
  onOpenPath,
  fallback,
}: {
  text: string;
  directEndpoint?: { readonly addr: string; readonly port: number } | null;
  onOpenPath?: (path: string) => void;
  fallback: ReactNode;
}) {
  const item = parseChatDeliverableEvent({ kind: "system", text });
  if (!item) return <>{fallback}</>;
  return (
    <MobileDeliverableCard
      item={item}
      directHttpBaseUrl={resolveMobileDeliverableBaseUrl(directEndpoint)}
      onOpenPath={onOpenPath}
    />
  );
});

const styles = StyleSheet.create({
  card: {
    borderRadius: radius.md,
    borderWidth: 1,
    overflow: "hidden",
    marginVertical: space.xs,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderBottomWidth: 1,
  },
  headerMain: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
  },
  iconBadge: {
    width: 30,
    height: 30,
    borderRadius: radius.xs,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  titleWrap: {
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontFamily: fonts.bodyBold,
    fontSize: 13.5,
  },
  metaText: {
    fontFamily: fonts.body,
    fontSize: 11.5,
  },
  metaMono: {
    fontFamily: fonts.mono,
    fontSize: 11,
  },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: radius.pill,
  },
  badgeText: {
    fontFamily: fonts.bodySemi,
    fontSize: 11,
  },
  actionBar: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: space.md,
    paddingVertical: 7,
    borderBottomWidth: 1,
  },
  actionBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.pill,
    borderWidth: 1,
  },
  actionLabel: {
    fontFamily: fonts.bodySemi,
    fontSize: 12,
  },
  widgetStage: {
    width: "100%",
    overflow: "hidden",
  },
  sourceBox: {
    maxHeight: 280,
    padding: space.md,
  },
  fallbackNote: {
    fontFamily: fonts.body,
    fontSize: 11.5,
    marginBottom: 6,
  },
  sourceCode: {
    fontFamily: fonts.mono,
    fontSize: 11.5,
    lineHeight: 17,
  },
  photoStage: {
    padding: space.md,
    gap: 6,
  },
  photoImg: {
    width: "100%",
    height: 220,
    borderRadius: radius.sm,
    borderWidth: 1,
  },
  caption: {
    fontFamily: fonts.body,
    fontSize: 12.5,
  },
  pathFooter: {
    paddingHorizontal: space.md,
    paddingVertical: 8,
  },
  pathMono: {
    fontFamily: fonts.mono,
    fontSize: 11.5,
  },
});
