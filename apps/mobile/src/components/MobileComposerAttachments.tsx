/**
 * Modular mobile ChatUI attachment components (extracted to keep `detail.tsx` & `chat.tsx`
 * strictly within the file-size ratchet cap):
 * - `MobileAttachmentPreviewStrip`: mixed image thumbnails + generic file chips above composer
 * - `MobileQueuedAttachmentsSummary`: compact thumbnail/file summary inside queued prompt cards
 * - `MobileAttachPickerSheet`: Pocket action sheet offering "添加图片" and "添加文件"
 * - `MobilePendingFileChips`: non-image file badges on pending chat bubbles
 */
import { memo, useEffect, useState } from "react";
import { Image, Modal, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { PUT_LIMITS } from "@herdr-pocket/protocol";
import { PocketNative } from "../../modules/pocket-native";
import { isFileAttachment, isImageAttachment, type Attachment } from "../lib/attach";
import { formatMobileByteSize } from "../lib/filePreview";
import {
  loadMobileAttachmentPreview,
  resolveMobileAttachmentPreviewSync,
  type LocalFileChunkReader,
  type MobileAttachmentPreviewResult,
} from "../lib/mobileAttachmentPreview";
import type { PendingAttachmentMeta } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { resolveMobileFileBadgeMeta } from "./MobileFilePreviewChrome";
import { PocketActionSheet, PocketButton, type SheetAction } from "./pocket";

type MciIconName = keyof typeof MaterialCommunityIcons.glyphMap;

const IMAGE_THUMB_SIZE = 64;
const COMPACT_IMAGE_THUMB_SIZE = 36;
const FILE_CHIP_MIN_WIDTH = 148;
const FILE_CHIP_MAX_WIDTH = 228;
const FILE_CHIP_HEIGHT = 64;
const COMPACT_FILE_CHIP_HEIGHT = 36;
const REMOVE_BADGE_SIZE = 22;
const COMPACT_REMOVE_BADGE_SIZE = 18;
const QUEUED_THUMB_SIZE = 26;

const CODE_EXTS = new Set([
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "rs", "go", "java", "kt", "swift",
  "c", "h", "cpp", "cc", "hpp", "cs", "rb", "php", "sh", "zsh", "bash", "sql",
  "json", "yaml", "yml", "toml", "xml", "html", "htm", "css", "scss", "less",
]);
const ARCHIVE_EXTS = new Set(["zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar"]);
const SHEET_EXTS = new Set(["csv", "tsv", "xls", "xlsx", "ods"]);
const DOC_EXTS = new Set(["md", "markdown", "txt", "log", "doc", "docx", "rtf", "odt"]);
const VIDEO_EXTS = new Set(["mp4", "mov", "webm", "mkv", "avi", "m4v"]);
const AUDIO_EXTS = new Set(["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus"]);

/** Maps filename/MIME to a semantic MaterialCommunityIcons glyph (zero Emoji). */
export function fileAttachmentIcon(name: string, mime?: string): MciIconName {
  const cleanMime = (mime || "").split(";")[0]!.trim().toLowerCase();
  const ext = (name.replace(/\\/g, "/").split("/").pop() ?? "").split(".").pop()?.toLowerCase() ?? "";
  if (cleanMime === "application/pdf" || ext === "pdf") return "file-pdf-box";
  if (cleanMime.startsWith("video/") || VIDEO_EXTS.has(ext)) return "file-video-outline";
  if (cleanMime.startsWith("audio/") || AUDIO_EXTS.has(ext)) return "file-music-outline";
  if (cleanMime.startsWith("image/")) return "file-image-outline";
  if (SHEET_EXTS.has(ext) || cleanMime.includes("spreadsheet") || cleanMime === "text/csv") return "file-table-outline";
  if (ARCHIVE_EXTS.has(ext) || cleanMime.includes("zip") || cleanMime.includes("compressed")) return "folder-zip-outline";
  if (CODE_EXTS.has(ext) || cleanMime.includes("json") || cleanMime.includes("javascript") || cleanMime.includes("typescript")) {
    return "file-code-outline";
  }
  if (DOC_EXTS.has(ext) || cleanMime.startsWith("text/")) return "file-document-outline";
  return "file-outline";
}

export function formatQueuedAttachmentFallbackText(attachments: readonly Attachment[]): string {
  const imgCount = attachments.filter(isImageAttachment).length;
  const fileCount = attachments.filter(isFileAttachment).length;
  if (imgCount > 0 && fileCount > 0) return "（仅图片与文件）";
  if (fileCount > 0) return "（仅文件）";
  return "（仅图片）";
}

export function formatQueuedAttachmentBadge(attachments: readonly Attachment[]): string | null {
  if (attachments.length <= 1) return null;
  const imgCount = attachments.filter(isImageAttachment).length;
  const fileCount = attachments.filter(isFileAttachment).length;
  if (imgCount > 0 && fileCount === 0) return `+${attachments.length}图`;
  if (fileCount > 0 && imgCount === 0) return `+${attachments.length}文件`;
  return `+${attachments.length}附件`;
}

export const MobileAttachmentPreviewStrip = memo(function MobileAttachmentPreviewStrip({
  attachments,
  padLeft,
  padRight,
  compact = false,
  readLocalFileChunk,
  onRemove,
  onPreviewImage,
  onInspectFile,
}: {
  attachments: readonly Attachment[];
  padLeft: number;
  padRight: number;
  compact?: boolean;
  readLocalFileChunk?: LocalFileChunkReader;
  onRemove: (id: string) => void;
  onPreviewImage: (attachments: readonly Attachment[], index: number) => void;
  onInspectFile?: (attachment: Attachment) => void;
}) {
  const p = usePalette();
  const [inspectedFile, setInspectedFile] = useState<Attachment | null>(null);
  const [asyncPreview, setAsyncPreview] = useState<{ id: string; result: MobileAttachmentPreviewResult } | null>(null);

  const activeInspected = inspectedFile
    ? attachments.find((a) => a.id === inspectedFile.id) ?? null
    : null;
  const syncPreview = activeInspected ? resolveMobileAttachmentPreviewSync(activeInspected) : null;
  const effectivePreview =
    syncPreview ?? (activeInspected && asyncPreview?.id === activeInspected.id ? asyncPreview.result : null);

  useEffect(() => {
    if (!activeInspected || syncPreview !== null) return;
    let alive = true;
    const reader: LocalFileChunkReader | undefined =
      readLocalFileChunk ??
      (typeof PocketNative?.readFileChunk === "function"
        ? (uri, offset, length) => PocketNative!.readFileChunk!(uri, offset, length)
        : undefined);
    void loadMobileAttachmentPreview(activeInspected, reader).then((result) => {
      if (!alive) return;
      setAsyncPreview({ id: activeInspected.id, result });
    });
    return () => {
      alive = false;
    };
  }, [activeInspected, readLocalFileChunk, syncPreview]);

  if (!attachments.length) return null;

  const inspectedBadge = activeInspected
    ? resolveMobileFileBadgeMeta({ name: activeInspected.name || "文件", kind: "file", mime: activeInspected.mime }, p)
    : null;
  const thumbSize = compact ? COMPACT_IMAGE_THUMB_SIZE : IMAGE_THUMB_SIZE;
  const removeSize = compact ? COMPACT_REMOVE_BADGE_SIZE : REMOVE_BADGE_SIZE;

  return (
    <>
      <View
        testID="mobile-attachment-preview-strip"
        style={{ flexDirection: "row", alignItems: "center", marginTop: compact ? 2 : space.xs }}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{
            gap: compact ? space.sm : space.md,
            paddingLeft: padLeft,
            paddingRight: space.md,
            paddingTop: compact ? 4 : 10,
            paddingBottom: compact ? 2 : 4,
            alignItems: "center",
          }}
          keyboardShouldPersistTaps="always"
        >
          {attachments.map((att, i) => {
            if (isImageAttachment(att) && att.data) {
              return (
                <View key={att.id} style={{ width: thumbSize, height: thumbSize }}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`预览要发送的第 ${i + 1} 张图片`}
                    onPress={() => onPreviewImage(attachments, i)}
                    style={({ pressed }) => ({
                      opacity: pressed ? 0.82 : 1,
                      transform: [{ scale: pressed ? 0.96 : 1 }],
                    })}
                  >
                    <Image
                      source={{ uri: `data:${att.mime};base64,${att.data}` }}
                      accessibilityLabel={`要发送的第 ${i + 1} 张图片`}
                      resizeMode="cover"
                      style={{
                        width: thumbSize,
                        height: thumbSize,
                        borderRadius: compact ? radius.sm : radius.md,
                        backgroundColor: p.surface2,
                        borderWidth: 1,
                        borderColor: p.divider,
                      }}
                    />
                  </Pressable>
                  <Pressable
                    onPress={() => onRemove(att.id)}
                    hitSlop={10}
                    accessibilityRole="button"
                    accessibilityLabel={`移除第 ${i + 1} 张图片`}
                    style={({ pressed }) => ({
                      position: "absolute",
                      top: compact ? -5 : -7,
                      right: compact ? -5 : -7,
                      width: removeSize,
                      height: removeSize,
                      borderRadius: removeSize / 2,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? p.primaryPressed : p.primary,
                      borderWidth: 2,
                      borderColor: p.surface,
                    })}
                  >
                    <MaterialCommunityIcons name="close" size={compact ? 10 : 12} color={p.onPrimary} />
                  </Pressable>
                </View>
              );
            }

            const iconName = fileAttachmentIcon(att.name, att.mime);
            const badge = resolveMobileFileBadgeMeta({ name: att.name || "文件", kind: "file", mime: att.mime }, p);
            const sizeText = formatMobileByteSize(att.bytes) || `${att.bytes} B`;
            const isLarge = att.bytes > PUT_LIMITS.fileBytes;
            return (
              <View key={att.id} style={{ position: "relative" }}>
                <Pressable
                  testID={`mobile-staged-file-${att.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`查看待发送文件 ${att.name || "文件"}`}
                  onPress={() => {
                    if (onInspectFile) onInspectFile(att);
                    else setInspectedFile(att);
                  }}
                  style={({ pressed }) => ({
                    minWidth: compact ? 128 : FILE_CHIP_MIN_WIDTH,
                    maxWidth: compact ? 204 : FILE_CHIP_MAX_WIDTH,
                    height: compact ? COMPACT_FILE_CHIP_HEIGHT : FILE_CHIP_HEIGHT,
                    borderRadius: compact ? radius.pill : radius.md,
                    backgroundColor: pressed ? p.surface3 : p.surface,
                    borderWidth: 1,
                    borderColor: p.divider,
                    paddingHorizontal: compact ? 8 : 10,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: compact ? 6 : 9,
                  })}
                >
                  <View
                    style={{
                      width: compact ? 22 : 36,
                      height: compact ? 22 : 36,
                      borderRadius: compact ? 7 : 10,
                      backgroundColor: badge.bg,
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    <MaterialCommunityIcons name={iconName} size={compact ? 14 : 20} color={badge.fg} />
                  </View>
                  {compact ? (
                    <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 5 }}>
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="middle"
                        style={{ flex: 1, minWidth: 0, color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12 }}
                      >
                        {att.name || "文件"}
                      </Text>
                      <Text style={{ flexShrink: 0, color: p.muted, fontFamily: fonts.mono, fontSize: 10 }}>
                        {sizeText}
                      </Text>
                    </View>
                  ) : (
                    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                      <Text
                        numberOfLines={1}
                        ellipsizeMode="middle"
                        style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12.5 }}
                      >
                        {att.name || "文件"}
                      </Text>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                        {badge.extLabel ? (
                          <View
                            style={{
                              paddingHorizontal: 5,
                              paddingVertical: 1,
                              borderRadius: 4,
                              backgroundColor: badge.bg,
                            }}
                          >
                            <Text style={{ color: badge.fg, fontFamily: fonts.monoBold, fontSize: 9.5 }}>
                              {badge.extLabel}
                            </Text>
                          </View>
                        ) : null}
                        <Text numberOfLines={1} style={{ color: p.muted, fontFamily: fonts.mono, fontSize: 10.5, flexShrink: 1 }}>
                          {sizeText}
                        </Text>
                        {isLarge ? (
                          <View
                            style={{
                              paddingHorizontal: 5,
                              paddingVertical: 1,
                              borderRadius: 4,
                              backgroundColor: p.accentContainer,
                            }}
                          >
                            <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 9.5 }}>
                              分片
                            </Text>
                          </View>
                        ) : null}
                      </View>
                    </View>
                  )}
                </Pressable>
                <Pressable
                  onPress={() => onRemove(att.id)}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel={`移除文件 ${att.name || "附件"}`}
                  style={({ pressed }) => ({
                    position: "absolute",
                    top: compact ? -5 : -7,
                    right: compact ? -5 : -7,
                    width: removeSize,
                    height: removeSize,
                    borderRadius: removeSize / 2,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: pressed ? p.primaryPressed : p.primary,
                    borderWidth: 2,
                    borderColor: p.surface,
                  })}
                >
                  <MaterialCommunityIcons name="close" size={compact ? 10 : 12} color={p.onPrimary} />
                </Pressable>
              </View>
            );
          })}
        </ScrollView>
        <View
          style={{
            marginRight: padRight,
            paddingHorizontal: compact ? 7 : 8,
            paddingVertical: compact ? 2 : 3,
            borderRadius: radius.pill,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
            flexShrink: 0,
          }}
        >
          <Text accessibilityLiveRegion="polite" style={{ color: p.muted, fontFamily: fonts.monoBold, fontSize: 11 }}>
            {`${attachments.length}/${PUT_LIMITS.files}`}
          </Text>
        </View>
      </View>

      {activeInspected && inspectedBadge ? (
        <Modal
          visible
          transparent
          animationType="fade"
          onRequestClose={() => setInspectedFile(null)}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭附件详情"
            onPress={() => setInspectedFile(null)}
            style={{
              flex: 1,
              backgroundColor: p.scrim,
              justifyContent: "center",
              padding: space.lg,
            }}
          >
            <Pressable
              onPress={() => {}}
              testID="mobile-staged-file-inspector"
              style={{
                backgroundColor: p.surface,
                borderRadius: radius.card,
                borderWidth: 1,
                borderColor: p.divider,
                padding: space.lg,
                gap: space.md,
                maxHeight: "78%",
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                <View
                  style={{
                    width: 40,
                    height: 40,
                    borderRadius: 11,
                    backgroundColor: inspectedBadge.bg,
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <MaterialCommunityIcons
                    name={fileAttachmentIcon(activeInspected.name, activeInspected.mime)}
                    size={22}
                    color={inspectedBadge.fg}
                  />
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                  <Text numberOfLines={2} ellipsizeMode="middle" style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 15 }}>
                    {activeInspected.name || "文件"}
                  </Text>
                  <Text style={{ color: p.muted, fontSize: 12 }}>
                    {`${inspectedBadge.categoryLabel} · ${formatMobileByteSize(activeInspected.bytes) || `${activeInspected.bytes} B`}`}
                  </Text>
                </View>
              </View>

              {effectivePreview?.kind === "text" ? (
                <View
                  testID="mobile-staged-file-preview-text"
                  style={{
                    backgroundColor: p.surface2,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: p.divider,
                    overflow: "hidden",
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      paddingHorizontal: space.md,
                      paddingVertical: 6,
                      borderBottomWidth: 1,
                      borderBottomColor: p.divider,
                    }}
                  >
                    <Text style={{ color: p.muted, fontSize: 11.5, fontFamily: fonts.bodySemi }}>
                      {effectivePreview.sourceLabel}
                    </Text>
                    <Text style={{ color: p.faint, fontFamily: fonts.mono, fontSize: 11 }}>
                      {effectivePreview.truncated
                        ? `仅预览前 ${formatMobileByteSize(effectivePreview.shownBytes) || `${effectivePreview.shownBytes} B`}`
                        : `${effectivePreview.lineCount} 行`}
                    </Text>
                  </View>
                  <ScrollView
                    nestedScrollEnabled
                    style={{ maxHeight: 260 }}
                    contentContainerStyle={{ padding: space.md }}
                  >
                    <Text
                      selectable
                      style={{
                        color: p.ink,
                        fontFamily: effectivePreview.monospace ? fonts.mono : fonts.body,
                        fontSize: effectivePreview.monospace ? 12.5 : 13.5,
                        lineHeight: effectivePreview.monospace ? 19 : 21,
                      }}
                    >
                      {effectivePreview.text}
                    </Text>
                    {effectivePreview.truncated ? (
                      <Text style={{ color: p.muted, fontSize: 11.5, marginTop: space.sm }}>
                        已截断显示，完整内容将在发送时按原文件传出。
                      </Text>
                    ) : null}
                  </ScrollView>
                </View>
              ) : effectivePreview?.kind === "unsupported" ? (
                <View
                  testID="mobile-staged-file-preview-unsupported"
                  style={{
                    backgroundColor: p.surface2,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: p.divider,
                    padding: space.md,
                    gap: 6,
                  }}
                >
                  <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 13 }}>
                    {effectivePreview.title}
                  </Text>
                  <Text style={{ color: p.muted, fontSize: 12, lineHeight: 18 }}>
                    {effectivePreview.detail}
                  </Text>
                  {activeInspected.bytes > PUT_LIMITS.fileBytes ? (
                    <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, paddingTop: 4 }}>
                      <Text style={{ color: p.muted, fontSize: 12 }}>大文件处理</Text>
                      <Text style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 12 }}>
                        大文件分片并发传输
                      </Text>
                    </View>
                  ) : null}
                </View>
              ) : (
                <View
                  style={{
                    backgroundColor: p.surface2,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: p.divider,
                    padding: space.md,
                  }}
                >
                  <Text style={{ color: p.muted, fontSize: 12.5 }}>正在读取本地预览…</Text>
                </View>
              )}

              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                <PocketButton
                  size="sm"
                  variant="danger"
                  onPress={() => {
                    const id = activeInspected.id;
                    setInspectedFile(null);
                    onRemove(id);
                  }}
                >
                  移除附件
                </PocketButton>
                <PocketButton size="sm" variant="soft" onPress={() => setInspectedFile(null)}>
                  关闭
                </PocketButton>
              </View>
            </Pressable>
          </Pressable>
        </Modal>
      ) : null}
    </>
  );
});

export const MobileQueuedAttachmentsSummary = memo(function MobileQueuedAttachmentsSummary({
  attachments,
  text,
  onPreviewImages,
}: {
  attachments: readonly Attachment[];
  text: string;
  onPreviewImages: (attachments: readonly Attachment[], index: number) => void;
}) {
  const p = usePalette();
  const firstImageIndex = attachments.findIndex((x) => isImageAttachment(x) && Boolean(x.data));
  const firstImage = firstImageIndex >= 0 ? attachments[firstImageIndex] : undefined;
  const firstFile = attachments.find(isFileAttachment);
  const badge = formatQueuedAttachmentBadge(attachments);

  return (
    <>
      {firstImage ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`预览排队消息的附件`}
          onPress={() => onPreviewImages(attachments, firstImageIndex)}
          hitSlop={4}
          style={({ pressed }) => ({ flexShrink: 0, opacity: pressed ? 0.78 : 1 })}
        >
          <Image
            source={{ uri: `data:${firstImage.mime};base64,${firstImage.data}` }}
            style={{ width: QUEUED_THUMB_SIZE, height: QUEUED_THUMB_SIZE, borderRadius: 5, backgroundColor: p.surface3 }}
          />
        </Pressable>
      ) : firstFile ? (
        <View
          accessibilityLabel={`排队消息附带文件 ${firstFile.name}`}
          style={{
            flexShrink: 0,
            width: QUEUED_THUMB_SIZE,
            height: QUEUED_THUMB_SIZE,
            borderRadius: 5,
            backgroundColor: p.accentContainer,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <MaterialCommunityIcons name={fileAttachmentIcon(firstFile.name, firstFile.mime)} size={14} color={p.accentText} />
        </View>
      ) : null}
      <Text numberOfLines={2} style={{ flex: 1, flexShrink: 1, minWidth: 0, fontSize: 13, lineHeight: 17.5, color: p.ink }}>
        {text || (attachments.length ? formatQueuedAttachmentFallbackText(attachments) : "")}
      </Text>
      {badge ? (
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: 6,
            paddingVertical: 2,
            borderRadius: radius.pill,
            backgroundColor: p.surface,
            borderWidth: 1,
            borderColor: p.divider,
          }}
        >
          <Text style={{ fontSize: 11, color: p.muted }}>{badge}</Text>
        </View>
      ) : null}
    </>
  );
});

export const MobileAttachPickerSheet = memo(function MobileAttachPickerSheet({
  visible,
  count,
  disabled,
  onDismiss,
  onPickImages,
  onPickFiles,
}: {
  visible: boolean;
  count: number;
  disabled: boolean;
  onDismiss: () => void;
  onPickImages: () => void;
  onPickFiles: () => void;
}) {
  if (!visible) return null;
  const actions: SheetAction[] = [
    {
      key: "pick-images",
      label: "添加图片",
      sub: count ? `已选 ${count}/${PUT_LIMITS.files} 个附件` : "从相册选取图片并压缩发送",
      icon: "image-outline",
      disabled,
      deferForNativeModal: true,
      onPress: onPickImages,
    },
    {
      key: "pick-files",
      label: "添加文件",
      sub: "支持 PDF、代码、文档、表格、压缩包等任意文件",
      icon: "file-plus-outline",
      disabled,
      deferForNativeModal: true,
      onPress: onPickFiles,
    },
  ];
  return (
    <PocketActionSheet
      visible
      onDismiss={onDismiss}
      title="添加附件"
      sub={`单条消息最多发送 ${PUT_LIMITS.files} 个图片或文件`}
      actions={actions}
    />
  );
});

/** Renders non-image file attachment chips on an optimistic / pending user chat bubble. */
export const MobilePendingFileChips = memo(function MobilePendingFileChips({
  attachments,
}: {
  attachments: readonly PendingAttachmentMeta[];
}) {
  const p = usePalette();
  const files = attachments.filter((a) => a.kind === "file");
  if (!files.length) return null;
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6, maxWidth: "88%" }}>
      {files.map((f) => {
        const sizeLabel = formatMobileByteSize(f.bytes);
        const badge = resolveMobileFileBadgeMeta({ name: f.name, kind: "file", mime: f.mime }, p);
        return (
          <View
            key={f.id}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 7,
              maxWidth: "100%",
              paddingLeft: 7,
              paddingRight: 10,
              paddingVertical: 6,
              borderRadius: radius.md,
              backgroundColor: p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            }}
          >
            <View
              style={{
                width: 26,
                height: 26,
                borderRadius: 7,
                backgroundColor: badge.bg,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <MaterialCommunityIcons name={fileAttachmentIcon(f.name, f.mime)} size={15} color={badge.fg} />
            </View>
            <View style={{ flexShrink: 1, minWidth: 0, gap: 1 }}>
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
                {f.name}
              </Text>
              <Text numberOfLines={1} style={{ color: p.muted, fontSize: 10.5, fontFamily: fonts.mono }}>
                {[badge.extLabel, sizeLabel].filter(Boolean).join(" · ")}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
});
