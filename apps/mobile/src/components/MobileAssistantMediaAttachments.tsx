import { Image, Linking, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItemAttachment } from "@herdr-pocket/protocol";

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
  resolvedMap?: Record<string, string>;
  includeImages?: boolean;
  onOpenMedia?: (att: AssistantItemAttachment, uri?: string) => void;
}

const STICKER_CARD_WIDTH_PX = 184;
const STICKER_IMG_SIZE_PX = 160;

export function MobileAssistantMediaAttachments({
  attachments,
  palette: p,
  resolvedMap = {},
  includeImages = false,
  onOpenMedia,
}: MobileAssistantMediaAttachmentsProps) {
  const items = (attachments ?? []).filter((att) =>
    att.kind === "sticker" ||
    att.kind === "video" ||
    att.kind === "audio" ||
    att.kind === "svg" ||
    (includeImages && att.kind === "image"),
  );
  if (items.length === 0) return null;

  const openMedia = (att: AssistantItemAttachment, uri?: string) => {
    if (onOpenMedia) {
      onOpenMedia(att, uri);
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
        const uri = att.previewUrl || resolvedMap[att.id];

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
              {uri ? (
                <Image
                  source={{ uri }}
                  style={{ width: STICKER_IMG_SIZE_PX, height: STICKER_IMG_SIZE_PX, borderRadius: 12 }}
                  resizeMode="contain"
                />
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
              onPress={() => openMedia(att, uri)}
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
                  {att.durationSec ? `视频 · ${att.durationSec}s · 点击播放` : "视频附件 · 点击播放"}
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
              onPress={() => openMedia(att, uri)}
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
                  {att.durationSec ? `语音 · ${att.durationSec}s` : "语音附件"}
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
            {uri ? (
              <Image
                source={{ uri }}
                style={{ width: 220, height: 150, borderRadius: 10 }}
                resizeMode="contain"
              />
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
