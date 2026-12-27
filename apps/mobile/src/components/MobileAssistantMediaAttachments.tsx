import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Linking, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";
import {
  getMobileAssistantAttachmentCacheEpoch,
  subscribeMobileAssistantAttachmentCacheEpoch,
} from "../lib/assistantAttachments";

export interface MobileMediaPalette {
  ink: string;
  muted: string;
  surface: string;
  surface2: string;
  divider: string;
  accentText: string;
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
}

const STICKER_CARD_WIDTH_PX = 184;
const STICKER_IMG_SIZE_PX = 160;
const VISUAL_MEDIA_KINDS = new Set<AssistantItemAttachment["kind"]>(["sticker", "svg", "image"]);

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
    if (uri && /^https?:\/\//.test(uri)) {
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
          return (
            <View
              key={att.id}
              testID={`mobile-media-sticker-${att.id}`}
              style={{
                width: STICKER_CARD_WIDTH_PX,
                padding: 8,
                borderRadius: 16,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
                alignItems: "center",
                gap: 6,
              }}
            >
              {uri && !isFailed ? (
                <Image
                  testID={`mobile-media-img-${att.id}`}
                  source={{ uri }}
                  style={{ width: STICKER_IMG_SIZE_PX, height: STICKER_IMG_SIZE_PX, borderRadius: 12 }}
                  resizeMode="contain"
                  onError={() => handleImageError(att, uri, cacheEpoch)}
                />
              ) : isFailed ? (
                <Pressable
                  testID={`mobile-media-retry-${att.id}`}
                  onPress={() => handleRetry(att)}
                  style={{
                    width: STICKER_IMG_SIZE_PX,
                    height: 112,
                    borderRadius: 12,
                    backgroundColor: p.surface,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                  }}
                >
                  <MaterialCommunityIcons name="refresh" size={22} color={p.accentText} />
                  <Text style={{ fontSize: 11.5, color: p.muted }}>加载失败 · 点此重试</Text>
                </Pressable>
              ) : (
                <View
                  style={{
                    width: STICKER_IMG_SIZE_PX,
                    height: 112,
                    borderRadius: 12,
                    backgroundColor: p.surface,
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                  }}
                >
                  <MaterialCommunityIcons name="sticker-emoji" size={24} color={p.accentText} />
                  <Text style={{ fontSize: 11.5, color: p.muted }}>表情贴纸</Text>
                </View>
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
          return (
            <Pressable
              key={att.id}
              testID={`mobile-media-video-${att.id}`}
              onPress={() => void openMedia(att, uri)}
              style={{
                minWidth: 220,
                maxWidth: "100%",
                padding: 10,
                borderRadius: 14,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
              }}
            >
              <View
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 12,
                  backgroundColor: p.surface,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons name="play-circle-outline" size={24} color={p.accentText} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "700", color: p.ink }}>
                  {att.caption || att.name}
                </Text>
                <Text style={{ fontSize: 11.5, color: p.muted }}>
                  {isOpening
                    ? "正在获取播放链接…"
                    : att.durationSec
                      ? `视频 · ${att.durationSec}s · 点击播放`
                      : "视频附件 · 点击播放"}
                </Text>
              </View>
            </Pressable>
          );
        }

        if (att.kind === "audio") {
          return (
            <Pressable
              key={att.id}
              testID={`mobile-media-audio-${att.id}`}
              onPress={() => void openMedia(att, uri)}
              style={{
                minWidth: 210,
                maxWidth: "100%",
                padding: 10,
                borderRadius: 14,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
                flexDirection: "row",
                alignItems: "center",
                gap: 10,
              }}
            >
              <View
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 10,
                  backgroundColor: p.surface,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <MaterialCommunityIcons name="volume-high" size={20} color={p.accentText} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "700", color: p.ink }}>
                  {att.name}
                </Text>
                <Text style={{ fontSize: 11.5, color: p.muted }}>
                  {isOpening ? "正在获取播放链接…" : att.durationSec ? `语音 · ${att.durationSec}s` : "语音附件"}
                </Text>
              </View>
            </Pressable>
          );
        }

        return (
          <View
            key={att.id}
            testID={`mobile-media-${att.kind}-${att.id}`}
            style={{
              maxWidth: "100%",
              padding: 8,
              borderRadius: 14,
              backgroundColor: p.surface2,
              borderWidth: 1,
              borderColor: p.divider,
              gap: 6,
            }}
          >
            {uri && !isFailed ? (
              <Image
                testID={`mobile-media-img-${att.id}`}
                source={{ uri }}
                style={{ width: 220, height: 150, borderRadius: 10 }}
                resizeMode="contain"
                onError={() => handleImageError(att, uri, cacheEpoch)}
              />
            ) : isFailed ? (
              <Pressable
                testID={`mobile-media-retry-${att.id}`}
                onPress={() => handleRetry(att)}
                style={{
                  width: 220,
                  height: 110,
                  borderRadius: 10,
                  backgroundColor: p.surface,
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                }}
              >
                <MaterialCommunityIcons name="refresh" size={20} color={p.accentText} />
                <Text style={{ fontSize: 11.5, color: p.muted }}>加载失败 · 点此重试</Text>
              </Pressable>
            ) : (
              <View
                style={{
                  width: 220,
                  height: 110,
                  borderRadius: 10,
                  backgroundColor: p.surface,
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 4,
                }}
              >
                <MaterialCommunityIcons name="image-outline" size={22} color={p.accentText} />
                <Text style={{ fontSize: 11.5, color: p.muted }}>{att.name}</Text>
              </View>
            )}
            <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
              {att.caption || att.name}
            </Text>
          </View>
        );
      })}
    </View>
  );
}
