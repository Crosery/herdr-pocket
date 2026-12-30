import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as ReactNative from "react-native";
import { Image, Linking, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import {
  getMobileAssistantAttachmentCacheEpoch,
  subscribeMobileAssistantAttachmentCacheEpoch,
} from "../lib/assistantAttachments";
import { formatMobileByteSize } from "../lib/filePreview";

export interface MobileMediaPalette {
  ink: string;
  muted: string;
  faint?: string;
  surface: string;
  surface2: string;
  surface3?: string;
  divider: string;
  accentText: string;
  accentContainer?: string;
  dusk?: string;
  duskContainer?: string;
  error?: string;
  errorContainer?: string;
}

export interface MobileAssistantMediaAttachmentsProps {
  attachments?: readonly AssistantItemAttachment[];
  palette: MobileMediaPalette;
  server?: string | null;
  viewerId?: string | null;
  resolvedMap?: Record<string, string>;
  includeImages?: boolean;
  getCachedUri?: (att: AssistantItemAttachment) => string | null;
  loadMediaUri?: (att: AssistantItemAttachment) => Promise<string | null>;
  onRetryMedia?: (att: AssistantItemAttachment) => void;
  onMediaLoadError?: (att: AssistantItemAttachment, failedUri: string, failedEpoch: number) => void;
  onOpenMedia?: (att: AssistantItemAttachment, uri?: string) => Promise<void> | void;
  onPreviewImage?: (att: AssistantItemAttachment, uri: string) => void;
  /** When true (e.g. inside the Companion Phone), never fall back to `Linking.openURL`. */
  blockExternalOpen?: boolean;
}

const STICKER_CARD_WIDTH_PX = 184;
const STICKER_IMG_SIZE_PX = 160;
const VISUAL_CARD_WIDTH_PX = 224;
const VISUAL_CARD_HEIGHT_PX = 156;
const VISUAL_MEDIA_KINDS = new Set<AssistantItemAttachment["kind"]>(["sticker", "svg", "image"]);

export function formatMobileMediaDuration(sec?: number): string | null {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return null;
  const total = Math.round(sec);
  if (total < 60) return `${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

/** Subtle pulse placeholder for loading media cards; safely renders static surface when Animated is unavailable. */
function MediaShimmerBox({
  width,
  height,
  borderRadius,
  bg,
  borderColor,
  icon,
  iconColor,
  label,
  labelColor,
}: {
  width: number;
  height: number;
  borderRadius: number;
  bg: string;
  borderColor: string;
  icon: keyof typeof MaterialCommunityIcons.glyphMap;
  iconColor: string;
  label: string;
  labelColor: string;
}) {
  const AnimatedApi = (ReactNative as { Animated?: typeof ReactNative.Animated }).Animated;
  const pulseRef = useRef<ReactNative.Animated.Value | null>(
    AnimatedApi?.Value ? new AnimatedApi.Value(0.62) : null,
  );

  useEffect(() => {
    const val = pulseRef.current;
    if (!AnimatedApi?.loop || !AnimatedApi.sequence || !AnimatedApi.timing || !val) return;
    const anim = AnimatedApi.loop(
      AnimatedApi.sequence([
        AnimatedApi.timing(val, { toValue: 1, duration: 760, useNativeDriver: true }),
        AnimatedApi.timing(val, { toValue: 0.56, duration: 760, useNativeDriver: true }),
      ]),
    );
    anim.start();
    return () => anim.stop();
  }, [AnimatedApi]);

  const inner = (
    <>
      <MaterialCommunityIcons name={icon} size={24} color={iconColor} />
      <Text numberOfLines={1} style={{ fontSize: 11.5, color: labelColor, paddingHorizontal: 10 }}>
        {label}
      </Text>
    </>
  );

  if (AnimatedApi?.View && pulseRef.current) {
    return (
      <AnimatedApi.View
        testID="mobile-media-shimmer"
        style={{
          width,
          height,
          borderRadius,
          backgroundColor: bg,
          borderWidth: 1,
          borderColor,
          alignItems: "center",
          justifyContent: "center",
          gap: 6,
          opacity: pulseRef.current,
        }}
      >
        {inner}
      </AnimatedApi.View>
    );
  }
  return (
    <View
      testID="mobile-media-shimmer"
      style={{
        width,
        height,
        borderRadius,
        backgroundColor: bg,
        borderWidth: 1,
        borderColor,
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
      }}
    >
      {inner}
    </View>
  );
}

export function MobileAssistantMediaAttachments({
  attachments,
  palette: p,
  server,
  viewerId,
  resolvedMap = {},
  includeImages = false,
  getCachedUri,
  loadMediaUri,
  onRetryMedia,
  onMediaLoadError,
  onOpenMedia,
  onPreviewImage,
  blockExternalOpen = false,
}: MobileAssistantMediaAttachmentsProps) {
  const items = useMemo(
    () =>
      (attachments ?? []).filter(
        (att) =>
          att.kind === "sticker" ||
          att.kind === "video" ||
          att.kind === "audio" ||
          att.kind === "svg" ||
          (includeImages && att.kind === "image"),
      ),
    [attachments, includeImages],
  );

  const [cacheEpoch, setCacheEpoch] = useState<number>(() => getMobileAssistantAttachmentCacheEpoch());
  useEffect(() => subscribeMobileAssistantAttachmentCacheEpoch(setCacheEpoch), []);

  const [loadedMap, setLoadedMap] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    if (getCachedUri) {
      for (const att of items) {
        if (!VISUAL_MEDIA_KINDS.has(att.kind)) continue;
        const hit = getCachedUri(att);
        if (hit) init[att.id] = hit;
      }
    }
    return init;
  });
  const [failedIds, setFailedIds] = useState<Record<string, true>>({});
  const [retryNonce, setRetryNonce] = useState(0);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const loadedRef = useRef(loadedMap);
  loadedRef.current = loadedMap;
  const failedRef = useRef(failedIds);
  failedRef.current = failedIds;
  const epochRef = useRef(cacheEpoch);
  epochRef.current = cacheEpoch;
  const inFlightRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const init: Record<string, string> = {};
    if (getCachedUri) {
      for (const att of items) {
        if (!VISUAL_MEDIA_KINDS.has(att.kind)) continue;
        const hit = getCachedUri(att);
        if (hit) init[att.id] = hit;
      }
    }
    loadedRef.current = init;
    failedRef.current = {};
    setLoadedMap(init);
    setFailedIds({});
    setOpeningId(null);
    inFlightRef.current.clear();
  }, [cacheEpoch, server, viewerId]);

  useEffect(() => {
    if (!loadMediaUri) return;
    let alive = true;
    const loadEpoch = cacheEpoch;
    const pending = items.filter(
      (att) =>
        VISUAL_MEDIA_KINDS.has(att.kind) &&
        !att.previewUrl &&
        !resolvedMap[att.id] &&
        !loadedRef.current[att.id] &&
        !failedRef.current[att.id] &&
        Boolean(att.url) &&
        !inFlightRef.current.has(att.id),
    );
    if (pending.length === 0) return;
    for (const att of pending) {
      inFlightRef.current.add(att.id);
      void loadMediaUri(att)
        .then((uri) => {
          inFlightRef.current.delete(att.id);
          if (!alive || epochRef.current !== loadEpoch) return;
          if (uri) {
            setLoadedMap((prev) => (prev[att.id] === uri ? prev : { ...prev, [att.id]: uri }));
            setFailedIds((prev) => {
              if (!prev[att.id]) return prev;
              const next = { ...prev };
              delete next[att.id];
              return next;
            });
          } else {
            setFailedIds((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: true }));
          }
        })
        .catch(() => {
          inFlightRef.current.delete(att.id);
          if (!alive || epochRef.current !== loadEpoch) return;
          setFailedIds((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: true }));
        });
    }
    return () => {
      alive = false;
      for (const att of pending) inFlightRef.current.delete(att.id);
    };
  }, [cacheEpoch, items, loadMediaUri, resolvedMap, retryNonce, server, viewerId]);

  const handleImageError = useCallback(
    (att: AssistantItemAttachment, failedUri: string, failedEpoch: number) => {
      // Late onError from an earlier cacheEpoch or superseded URI MUST NOT clear B's newer image or cache lock.
      if (epochRef.current !== failedEpoch) return;
      const currentDisplayed = att.previewUrl || resolvedMap[att.id] || loadedRef.current[att.id];
      if (currentDisplayed && currentDisplayed !== failedUri) return;
      onMediaLoadError?.(att, failedUri, failedEpoch);
      setLoadedMap((prev) => {
        if (prev[att.id] !== failedUri) return prev;
        const next = { ...prev };
        delete next[att.id];
        return next;
      });
      setFailedIds((prev) => (prev[att.id] ? prev : { ...prev, [att.id]: true }));
    },
    [onMediaLoadError, resolvedMap],
  );

  const handleRetry = useCallback(
    (att: AssistantItemAttachment) => {
      onRetryMedia?.(att);
      inFlightRef.current.delete(att.id);
      setLoadedMap((prev) => {
        if (!prev[att.id]) return prev;
        const next = { ...prev };
        delete next[att.id];
        return next;
      });
      setFailedIds((prev) => {
        if (!prev[att.id]) return prev;
        const next = { ...prev };
        delete next[att.id];
        return next;
      });
      setRetryNonce((n) => n + 1);
    },
    [onRetryMedia],
  );

  if (items.length === 0) return null;

  const openMedia = async (att: AssistantItemAttachment, uri?: string) => {
    if (onOpenMedia) {
      setOpeningId(att.id);
      try {
        await onOpenMedia(att, uri);
      } finally {
        setOpeningId((cur) => (cur === att.id ? null : cur));
      }
      return;
    }
    if (!blockExternalOpen && uri && /^https?:\/\//.test(uri)) {
      void Linking.openURL(uri).catch(() => undefined);
    }
  };

  return (
    <View
      testID="mobile-assistant-media-attachments"
      style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 4 }}
    >
      {items.map((att) => {
        const uri = att.previewUrl || resolvedMap[att.id] || loadedMap[att.id];
        const isFailed = Boolean(failedIds[att.id]);
        const isOpening = openingId === att.id;

        if (att.kind === "sticker") {
          const canTapSticker = Boolean(uri && !isFailed && (onPreviewImage || onOpenMedia));
          return (
            <View
              key={att.id}
              testID={`mobile-media-sticker-${att.id}`}
              style={{
                width: STICKER_CARD_WIDTH_PX,
                padding: 8,
                borderRadius: 16,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                alignItems: "center",
                gap: 6,
              }}
            >
              {uri && !isFailed ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`查看贴纸 ${att.caption || att.name}`}
                  disabled={!canTapSticker}
                  onPress={() => {
                    if (onPreviewImage) onPreviewImage(att, uri);
                    else void openMedia(att, uri);
                  }}
                  style={({ pressed }) => ({ opacity: pressed && canTapSticker ? 0.84 : 1 })}
                >
                  <Image
                    testID={`mobile-media-img-${att.id}`}
                    source={{ uri }}
                    style={{ width: STICKER_IMG_SIZE_PX, height: STICKER_IMG_SIZE_PX, borderRadius: 12 }}
                    resizeMode="contain"
                    onError={() => handleImageError(att, uri, cacheEpoch)}
                  />
                </Pressable>
              ) : isFailed ? (
                <Pressable
                  testID={`mobile-media-retry-${att.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={`重新加载贴纸 ${att.name}`}
                  onPress={() => handleRetry(att)}
                  style={({ pressed }) => ({
                    width: STICKER_IMG_SIZE_PX,
                    height: STICKER_IMG_SIZE_PX,
                    borderRadius: 12,
                    backgroundColor: pressed ? (p.surface3 ?? p.surface2) : p.surface2,
                    borderWidth: 1,
                    borderColor: p.divider,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 8,
                  })}
                >
                  <MaterialCommunityIcons name="image-broken-variant" size={24} color={p.muted} />
                  <Text style={{ fontSize: 11.5, color: p.muted }}>加载失败</Text>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 999,
                      backgroundColor: p.accentContainer ?? p.surface,
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  >
                    <MaterialCommunityIcons name="refresh" size={13} color={p.accentText} />
                    <Text style={{ fontSize: 11, fontWeight: "700", color: p.accentText }}>点此重试</Text>
                  </View>
                </Pressable>
              ) : (
                <MediaShimmerBox
                  width={STICKER_IMG_SIZE_PX}
                  height={STICKER_IMG_SIZE_PX}
                  borderRadius={12}
                  bg={p.surface2}
                  borderColor={p.divider}
                  icon="sticker-outline"
                  iconColor={p.accentText}
                  label="加载表情贴纸…"
                  labelColor={p.muted}
                />
              )}
              {att.caption || att.name ? (
                <Text numberOfLines={2} style={{ fontSize: 12.5, fontWeight: "700", color: p.ink, textAlign: "center" }}>
                  {att.caption || att.name}
                </Text>
              ) : null}
            </View>
          );
        }

        if (att.kind === "video") {
          const durText = formatMobileMediaDuration(att.durationSec);
          const sizeText = formatMobileByteSize(att.size);
          return (
            <Pressable
              key={att.id}
              testID={`mobile-media-video-${att.id}`}
              accessibilityRole="button"
              accessibilityLabel={`播放视频 ${att.caption || att.name}`}
              onPress={() => void openMedia(att, uri)}
              style={({ pressed }) => ({
                minWidth: 232,
                maxWidth: "100%",
                padding: 10,
                borderRadius: 16,
                backgroundColor: pressed ? (p.surface3 ?? p.surface2) : p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
              })}
            >
              <View
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 12,
                  backgroundColor: p.duskContainer ?? p.surface2,
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <MaterialCommunityIcons name="play-circle" size={26} color={p.dusk ?? p.accentText} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontSize: 13.5, fontWeight: "700", color: p.ink }}>
                  {att.caption || att.name}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <View
                    style={{
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: 5,
                      backgroundColor: p.duskContainer ?? p.surface2,
                    }}
                  >
                    <Text style={{ fontSize: 10, fontWeight: "700", color: p.dusk ?? p.accentText }}>
                      {durText ? `视频 ${durText}` : "视频"}
                    </Text>
                  </View>
                  <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted, flexShrink: 1 }}>
                    {isOpening ? "正在获取播放链接…" : sizeText ? `${sizeText} · 点击播放` : "点击播放"}
                  </Text>
                </View>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint ?? p.muted} />
            </Pressable>
          );
        }

        if (att.kind === "audio") {
          const durText = formatMobileMediaDuration(att.durationSec);
          const sizeText = formatMobileByteSize(att.size);
          return (
            <Pressable
              key={att.id}
              testID={`mobile-media-audio-${att.id}`}
              accessibilityRole="button"
              accessibilityLabel={`播放音频 ${att.name}`}
              onPress={() => void openMedia(att, uri)}
              style={({ pressed }) => ({
                minWidth: 224,
                maxWidth: "100%",
                padding: 10,
                borderRadius: 16,
                backgroundColor: pressed ? (p.surface3 ?? p.surface2) : p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
              })}
            >
              <View
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 12,
                  backgroundColor: p.accentContainer ?? p.surface2,
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <MaterialCommunityIcons name="waveform" size={22} color={p.accentText} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontSize: 13.5, fontWeight: "700", color: p.ink }}>
                  {att.name}
                </Text>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <View
                    style={{
                      paddingHorizontal: 6,
                      paddingVertical: 1,
                      borderRadius: 5,
                      backgroundColor: p.accentContainer ?? p.surface2,
                    }}
                  >
                    <Text style={{ fontSize: 10, fontWeight: "700", color: p.accentText }}>
                      {durText ? `语音 ${durText}` : "音频"}
                    </Text>
                  </View>
                  <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.muted, flexShrink: 1 }}>
                    {isOpening ? "正在获取播放链接…" : sizeText ? `${sizeText} · 点击收听` : "点击收听"}
                  </Text>
                </View>
              </View>
              <MaterialCommunityIcons name="chevron-right" size={18} color={p.faint ?? p.muted} />
            </Pressable>
          );
        }

        const canTapVisual = Boolean(uri && !isFailed && (onPreviewImage || onOpenMedia));
        return (
          <View
            key={att.id}
            testID={`mobile-media-${att.kind}-${att.id}`}
            style={{
              width: VISUAL_CARD_WIDTH_PX + 16,
              maxWidth: "100%",
              padding: 8,
              borderRadius: 16,
              backgroundColor: p.surface,
              borderWidth: 1,
              borderColor: p.divider,
              gap: 6,
            }}
          >
            {uri && !isFailed ? (
              <Pressable
                testID={`mobile-media-open-${att.id}`}
                accessibilityRole="button"
                accessibilityLabel={`查看图片 ${att.caption || att.name}`}
                disabled={!canTapVisual}
                onPress={() => {
                  if (onPreviewImage) onPreviewImage(att, uri);
                  else void openMedia(att, uri);
                }}
                style={({ pressed }) => ({
                  borderRadius: 11,
                  overflow: "hidden",
                  backgroundColor: p.surface2,
                  opacity: pressed && canTapVisual ? 0.86 : 1,
                })}
              >
                <Image
                  testID={`mobile-media-img-${att.id}`}
                  source={{ uri }}
                  style={{ width: VISUAL_CARD_WIDTH_PX, height: VISUAL_CARD_HEIGHT_PX }}
                  resizeMode="contain"
                  onError={() => handleImageError(att, uri, cacheEpoch)}
                />
              </Pressable>
            ) : isFailed ? (
              <Pressable
                testID={`mobile-media-retry-${att.id}`}
                accessibilityRole="button"
                accessibilityLabel={`重新加载图片 ${att.name}`}
                onPress={() => handleRetry(att)}
                style={({ pressed }) => ({
                  width: VISUAL_CARD_WIDTH_PX,
                  height: VISUAL_CARD_HEIGHT_PX,
                  borderRadius: 11,
                  backgroundColor: pressed ? (p.surface3 ?? p.surface2) : p.surface2,
                  borderWidth: 1,
                  borderColor: p.divider,
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 8,
                })}
              >
                <MaterialCommunityIcons name="image-broken-variant" size={24} color={p.muted} />
                <Text style={{ fontSize: 12, color: p.muted }}>加载失败</Text>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 10,
                    paddingVertical: 4,
                    borderRadius: 999,
                    backgroundColor: p.accentContainer ?? p.surface,
                    borderWidth: 1,
                    borderColor: p.divider,
                  }}
                >
                  <MaterialCommunityIcons name="refresh" size={13} color={p.accentText} />
                  <Text style={{ fontSize: 11, fontWeight: "700", color: p.accentText }}>点此重试</Text>
                </View>
              </Pressable>
            ) : (
              <MediaShimmerBox
                width={VISUAL_CARD_WIDTH_PX}
                height={VISUAL_CARD_HEIGHT_PX}
                borderRadius={11}
                bg={p.surface2}
                borderColor={p.divider}
                icon={att.kind === "svg" ? "vector-square" : "image-outline"}
                iconColor={p.accentText}
                label={`正在加载 ${att.name}…`}
                labelColor={p.muted}
              />
            )}
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6, paddingHorizontal: 2 }}>
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ flex: 1, minWidth: 0, fontSize: 12, color: p.muted }}>
                {att.caption || att.name}
              </Text>
              {att.kind === "svg" ? (
                <Text style={{ fontSize: 10, fontWeight: "700", color: p.accentText }}>SVG</Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}
