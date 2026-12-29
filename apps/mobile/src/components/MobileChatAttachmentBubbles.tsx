/**
 * Modular sent-chat attachment bubble renderers for Mobile (`apps/mobile`):
 * - `resolveMobilePhotoGridLayout`: adaptive 1 / 2 / 3 / 4 / 5+ multi-image grid layout
 * - `MobileSentImageGrid`: crisp rounded local photo grid with +N overflow pill -> Lightbox
 * - `MobileSentFileChips`: semantic file-type icon badges, middle ellipsis & 1-tap FileViewer launch
 * - `MobileSentMediaCards`: crisp video/audio cards with play/waveform badge & 1-tap preview
 */
import { memo } from "react";
import { Image, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { MobileAudioAttachment, MobileVideoAttachment } from "../lib/videoAttachments";
import { cleanMobileAttachmentLine } from "../lib/videoAttachments";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { resolveMobileFileBadgeMeta } from "./MobileFilePreviewChrome";

export interface MobilePhotoGridLayout {
  tileWidth: number;
  tileHeight: number;
  maxGridWidth: number;
  visibleLimit: number;
  overflowCount: number;
}

const SOLO_IMG_W = 196;
const SOLO_IMG_H = 148;
const PAIR_IMG_W = 116;
const PAIR_IMG_H = 98;
const QUAD_IMG_W = 114;
const QUAD_IMG_H = 96;
const GRID_IMG_SIZE = 80;
const GRID_GAP = 6;
const MAX_VISIBLE_GRID_IMAGES = 9;

/** Computes responsive photo grid tile geometry for 1 / 2 / 3 / 4 / 5+ photos (never cramped 68×68 stamps). */
export function resolveMobilePhotoGridLayout(count: number): MobilePhotoGridLayout {
  const safe = Math.max(0, Math.floor(count));
  if (safe <= 1) {
    return {
      tileWidth: SOLO_IMG_W,
      tileHeight: SOLO_IMG_H,
      maxGridWidth: SOLO_IMG_W,
      visibleLimit: 1,
      overflowCount: 0,
    };
  }
  if (safe === 2) {
    return {
      tileWidth: PAIR_IMG_W,
      tileHeight: PAIR_IMG_H,
      maxGridWidth: PAIR_IMG_W * 2 + GRID_GAP,
      visibleLimit: 2,
      overflowCount: 0,
    };
  }
  if (safe === 4) {
    return {
      tileWidth: QUAD_IMG_W,
      tileHeight: QUAD_IMG_H,
      maxGridWidth: QUAD_IMG_W * 2 + GRID_GAP,
      visibleLimit: 4,
      overflowCount: 0,
    };
  }
  return {
    tileWidth: GRID_IMG_SIZE,
    tileHeight: GRID_IMG_SIZE,
    maxGridWidth: GRID_IMG_SIZE * 3 + GRID_GAP * 2,
    visibleLimit: Math.min(safe, MAX_VISIBLE_GRID_IMAGES),
    overflowCount: Math.max(0, safe - MAX_VISIBLE_GRID_IMAGES),
  };
}

/** Extracts a clean display basename & optional parent hint from a raw attachment line (no ugly full paths). */
export function formatMobileSentFileDisplay(rawLine: string): {
  cleanedPath: string;
  name: string;
  clickable: boolean;
} {
  const cleanedPath = cleanMobileAttachmentLine(rawLine);
  const parts = cleanedPath.split(/[\\/]/).filter(Boolean);
  const name = parts.pop() || cleanedPath || rawLine.trim();
  const clickable = /^(?:\/|~\/|[A-Za-z]:[\\/])/.test(cleanedPath);
  return { cleanedPath, name, clickable };
}

export const MobileSentImageGrid = memo(function MobileSentImageGrid({
  pictures,
  align = "flex-end",
  onOpenIndex,
}: {
  pictures: readonly string[];
  align?: "flex-start" | "flex-end";
  onOpenIndex: (index: number) => void;
}) {
  const p = usePalette();
  if (!pictures.length) return null;
  const layout = resolveMobilePhotoGridLayout(pictures.length);
  const visible = pictures.slice(0, layout.visibleLimit);

  return (
    <View
      testID="mobile-sent-image-grid"
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        justifyContent: align,
        gap: GRID_GAP,
        maxWidth: layout.maxGridWidth,
      }}
    >
      {visible.map((uri, i) => {
        const isOverflowTile = layout.overflowCount > 0 && i === visible.length - 1;
        return (
          <Pressable
            key={`${i}-${uri.slice(0, 32)}`}
            accessibilityRole="button"
            accessibilityLabel={
              isOverflowTile
                ? `预览第 ${i + 1} 张及另外 ${layout.overflowCount} 张图片`
                : `预览发送的第 ${i + 1} 张图片`
            }
            onPress={() => onOpenIndex(i)}
            style={({ pressed }) => ({
              width: layout.tileWidth,
              height: layout.tileHeight,
              borderRadius: radius.md,
              overflow: "hidden",
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              opacity: pressed ? 0.84 : 1,
            })}
          >
            <Image
              source={{ uri }}
              accessibilityLabel={`发送的第 ${i + 1} 张图片`}
              resizeMode="cover"
              style={{ width: "100%", height: "100%" }}
            />
            {isOverflowTile ? (
              <View
                style={{
                  position: "absolute",
                  top: 0,
                  left: 0,
                  right: 0,
                  bottom: 0,
                  backgroundColor: "rgba(15, 23, 42, 0.56)",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ color: "#FFFFFF", fontFamily: fonts.monoBold, fontSize: 16 }}>
                  {`+${layout.overflowCount}`}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
});

export const MobileSentMediaCards = memo(function MobileSentMediaCards({
  videos,
  audios,
  audioIcon = "music-note-outline",
  audioActionLabel = "点按播放音频",
  onOpenPath,
}: {
  videos: readonly MobileVideoAttachment[];
  audios: readonly MobileAudioAttachment[];
  audioIcon?: keyof typeof MaterialCommunityIcons.glyphMap;
  audioActionLabel?: string;
  onOpenPath?: (path: string) => void;
}) {
  const p = usePalette();
  const mediaItems = [
    ...videos.map((v) => ({ kind: "video" as const, ...v })),
    ...audios.map((a) => ({ kind: "audio" as const, ...a })),
  ];
  if (!mediaItems.length) return null;

  return (
    <View testID="mobile-sent-media-cards" style={{ alignItems: "flex-end", gap: space.xs, maxWidth: "88%" }}>
      {mediaItems.map((m) => {
        const badge = resolveMobileFileBadgeMeta({ name: m.name, kind: "file" }, p);
        return (
          <Pressable
            key={`${m.kind}:${m.path}`}
            accessibilityRole="button"
            accessibilityLabel={`${m.kind === "video" ? "预览视频" : "播放音频"} ${m.name}`}
            disabled={!onOpenPath}
            onPress={() => onOpenPath?.(m.path)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              minWidth: 210,
              maxWidth: "100%",
              paddingVertical: 9,
              paddingHorizontal: 11,
              borderRadius: radius.md,
              backgroundColor: pressed ? p.surface3 : p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            <View
              style={{
                width: 40,
                height: 40,
                borderRadius: 11,
                backgroundColor: badge.bg,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <MaterialCommunityIcons
                name={m.kind === "video" ? "play-circle-outline" : audioIcon}
                size={22}
                color={badge.fg}
              />
            </View>
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 13.5 }}
              >
                {m.name}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <View style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: radius.xs, backgroundColor: badge.bg }}>
                  <Text style={{ color: badge.fg, fontFamily: fonts.monoBold, fontSize: 10 }}>{m.ext}</Text>
                </View>
                <Text numberOfLines={1} style={{ color: p.muted, fontSize: 11.5 }}>
                  {m.kind === "video" ? "点按预览视频" : audioActionLabel}
                </Text>
              </View>
            </View>
            {onOpenPath ? (
              <MaterialCommunityIcons name="chevron-right" size={17} color={p.faint} />
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );
});

export const MobileSentFileChips = memo(function MobileSentFileChips({
  lines,
  onOpenPath,
}: {
  lines: readonly string[];
  onOpenPath?: (path: string) => void;
}) {
  const p = usePalette();
  if (!lines.length) return null;
  const visible = lines.slice(0, 6);
  const extraCount = Math.max(0, lines.length - visible.length);

  return (
    <View
      testID="mobile-sent-file-chips"
      style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 6, maxWidth: "88%" }}
    >
      {visible.map((line, idx) => {
        const { cleanedPath, name, clickable } = formatMobileSentFileDisplay(line);
        const canOpen = Boolean(clickable && onOpenPath);
        const badge = resolveMobileFileBadgeMeta({ name, kind: "file" }, p);

        return (
          <Pressable
            key={`${idx}-${cleanedPath.slice(0, 28)}`}
            accessibilityRole="button"
            accessibilityLabel={canOpen ? `打开文件 ${name}` : `附件 ${name}`}
            disabled={!canOpen}
            onPress={() => canOpen && onOpenPath?.(cleanedPath)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              maxWidth: "100%",
              paddingLeft: 8,
              paddingRight: canOpen ? 8 : 10,
              paddingVertical: 7,
              borderRadius: radius.md,
              backgroundColor: pressed ? p.surface3 : p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            })}
          >
            <View
              style={{
                width: 28,
                height: 28,
                borderRadius: 8,
                backgroundColor: badge.bg,
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <MaterialCommunityIcons name={badge.icon} size={16} color={badge.fg} />
            </View>
            <View style={{ flexShrink: 1, minWidth: 0, gap: 1 }}>
              <Text
                numberOfLines={1}
                ellipsizeMode="middle"
                style={{ color: p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}
              >
                {name}
              </Text>
              <Text numberOfLines={1} style={{ color: p.muted, fontSize: 10.5, fontFamily: fonts.mono }}>
                {badge.extLabel !== badge.categoryLabel ? `${badge.extLabel} · ${badge.categoryLabel}` : badge.categoryLabel}
              </Text>
            </View>
            {canOpen ? <MaterialCommunityIcons name="chevron-right" size={15} color={p.faint} /> : null}
          </Pressable>
        );
      })}
      {extraCount > 0 ? (
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 6,
            borderRadius: radius.pill,
            backgroundColor: p.surface2,
            borderWidth: 1,
            borderColor: p.divider,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: p.muted, fontFamily: fonts.monoBold, fontSize: 11 }}>{`+${extraCount} 文件`}</Text>
        </View>
      ) : null}
    </View>
  );
});
