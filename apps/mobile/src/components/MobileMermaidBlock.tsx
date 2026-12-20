import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { SvgXml } from "react-native-svg";
import {
  renderMobileMermaidOffline,
  type MobileMermaidPalette,
  type MobileMermaidRenderResult,
} from "../lib/mermaidOffline";
import { usePalette } from "../theme/theme";
import { fonts, radius } from "../theme/tokens";

const COPY_FEEDBACK_MS = 1600;
const MIN_STAGE_HEIGHT_DP = 72;

type ValidMobileMermaid = Extract<MobileMermaidRenderResult, { kind: "svg" | "structured" }>;

export const MobileMermaidBlock = memo(function MobileMermaidBlock({
  content,
  streaming = false,
}: {
  content: string;
  streaming?: boolean;
}) {
  const p = usePalette();
  const [viewMode, setViewMode] = useState<"chart" | "code">("chart");
  const [copied, setCopied] = useState(false);
  const [zoomOpen, setZoomOpen] = useState(false);
  const [lockedHeight, setLockedHeight] = useState<number>(MIN_STAGE_HEIGHT_DP);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const raw = useMemo(() => (content.endsWith("\n") ? content.slice(0, -1) : content), [content]);

  const mermaidPalette = useMemo<MobileMermaidPalette>(
    () => ({
      dark: p.dark,
      surface: p.surface,
      surface2: p.surface2,
      border: p.divider,
      ink: p.ink,
      muted: p.muted,
      accent: p.accentText,
      accentSoft: p.accentContainer,
      edgeLabelBg: p.surface2,
    }),
    [p.accentContainer, p.accentText, p.dark, p.divider, p.ink, p.muted, p.surface, p.surface2],
  );

  const parsed = useMemo(
    () => renderMobileMermaidOffline(raw, mermaidPalette),
    [raw, mermaidPalette],
  );

  // React 19 StrictMode-pure double-buffer state (zero ref mutation inside render body).
  const [lastValid, setLastValid] = useState<ValidMobileMermaid | null>(() =>
    parsed.kind === "svg" || parsed.kind === "structured" ? parsed : null,
  );

  useEffect(() => {
    if (parsed.kind === "svg" || parsed.kind === "structured") {
      setLastValid(parsed);
    } else if (!streaming) {
      setLastValid(null);
      setLockedHeight(MIN_STAGE_HEIGHT_DP);
    }
  }, [parsed, streaming]);

  // Release streaming height lock once finalized so short diagrams never retain tall whitespace.
  useEffect(() => {
    if (!streaming) {
      setLockedHeight(MIN_STAGE_HEIGHT_DP);
    }
  }, [streaming]);

  const activeDiagram =
    parsed.kind !== "invalid" ? parsed : streaming ? lastValid : null;
  const isSvgReady = activeDiagram?.kind === "svg";
  const effectiveView: "chart" | "code" = activeDiagram ? viewMode : "code";

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const onCopy = useCallback(() => {
    void Clipboard.setStringAsync(raw);
    Haptics.selectionAsync().catch(() => {});
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), COPY_FEEDBACK_MS);
  }, [raw]);

  const diagramLabel = activeDiagram ? activeDiagram.diagramLabel : "源码视图";

  return (
    <View
      style={{
        marginVertical: 8,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: p.lineSoft,
        backgroundColor: p.dark ? p.surface : p.surface2,
        overflow: "hidden",
      }}
    >
      {/* Header Bar */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          paddingHorizontal: 10,
          paddingVertical: 7,
          backgroundColor: p.dark ? p.surface2 : p.surface,
          borderBottomWidth: 1,
          borderBottomColor: p.lineSoft,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 1 }}>
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: activeDiagram ? p.mint : p.faint,
            }}
          />
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.ink }}>Mermaid</Text>
          <Text numberOfLines={1} style={{ fontFamily: fonts.body, fontSize: 11, color: p.faint }}>
            {diagramLabel}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <View
            style={{
              flexDirection: "row",
              padding: 2,
              borderRadius: radius.xs,
              borderWidth: 1,
              borderColor: p.lineSoft,
              backgroundColor: p.surface2,
              gap: 2,
            }}
          >
            <Pressable
              disabled={!activeDiagram}
              onPress={() => setViewMode("chart")}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 6,
                backgroundColor: effectiveView === "chart" ? p.surface : "transparent",
                opacity: activeDiagram ? 1 : 0.45,
              }}
            >
              <Text
                style={{
                  fontFamily: fonts.bodyBold,
                  fontSize: 11,
                  color: effectiveView === "chart" ? p.ink : p.muted,
                }}
              >
                图表
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setViewMode("code")}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: 6,
                backgroundColor: effectiveView === "code" ? p.surface : "transparent",
              }}
            >
              <Text
                style={{
                  fontFamily: fonts.bodyBold,
                  fontSize: 11,
                  color: effectiveView === "code" ? p.ink : p.muted,
                }}
              >
                源码
              </Text>
            </Pressable>
          </View>

          <Pressable
            onPress={onCopy}
            hitSlop={6}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 8,
              paddingVertical: 4,
              borderRadius: radius.xs,
              backgroundColor: copied ? p.accentContainer : pressed ? p.surface3 : p.surface,
              borderWidth: 1,
              borderColor: copied ? p.accentBorder : p.lineSoft,
            })}
          >
            <MaterialCommunityIcons
              name={copied ? "check" : "content-copy"}
              size={12}
              color={copied ? p.accentText : p.muted}
            />
            <Text
              style={{
                fontFamily: fonts.bodyBold,
                fontSize: 11,
                color: copied ? p.accentText : p.muted,
              }}
            >
              {copied ? "已复制" : "复制"}
            </Text>
          </Pressable>

          {isSvgReady ? (
            <Pressable
              onPress={() => setZoomOpen(true)}
              hitSlop={6}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: radius.xs,
                backgroundColor: pressed ? p.surface3 : p.surface,
                borderWidth: 1,
                borderColor: p.lineSoft,
              })}
            >
              <MaterialCommunityIcons name="arrow-expand-all" size={12} color={p.muted} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11, color: p.muted }}>放大</Text>
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Body */}
      {effectiveView === "chart" && activeDiagram?.kind === "svg" ? (
        <ScrollView
          horizontal
          nestedScrollEnabled
          showsHorizontalScrollIndicator
          style={streaming ? { minHeight: lockedHeight } : undefined}
          contentContainerStyle={{
            padding: 12,
            alignItems: "center",
            justifyContent: "center",
            minWidth: "100%",
          }}
          onLayout={(ev) => {
            if (!streaming) return;
            const h = Math.ceil(ev.nativeEvent.layout.height);
            if (h > lockedHeight) setLockedHeight(h);
          }}
        >
          <SvgXml xml={activeDiagram.svg} width={activeDiagram.width} height={activeDiagram.height} />
        </ScrollView>
      ) : effectiveView === "chart" && activeDiagram?.kind === "structured" ? (
        <View style={{ padding: 12, gap: 6 }}>
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.ink }}>
            {activeDiagram.diagramLabel}预览
          </Text>
          {activeDiagram.lines.map((line, idx) => (
            <Text key={idx} numberOfLines={2} style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
              {line}
            </Text>
          ))}
        </View>
      ) : (
        <View>
          {!activeDiagram ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: 12,
                paddingVertical: 7,
                backgroundColor: p.surface3,
                borderBottomWidth: 1,
                borderBottomColor: p.lineSoft,
              }}
            >
              <MaterialCommunityIcons name="information-outline" size={13} color={p.muted} />
              <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted, flex: 1 }}>
                当前 Mermaid 语法已自动展示为源码视图
              </Text>
            </View>
          ) : null}
          <ScrollView
            horizontal
            nestedScrollEnabled
            showsHorizontalScrollIndicator
            contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 10 }}
          >
            <Text
              selectable
              style={{
                fontFamily: fonts.mono,
                fontSize: 12.5,
                lineHeight: 19,
                color: p.ink,
              }}
            >
              {raw}
            </Text>
          </ScrollView>
        </View>
      )}

      {/* Fullscreen Lightbox Modal */}
      {activeDiagram?.kind === "svg" ? (
        <Modal
          visible={zoomOpen}
          transparent
          animationType="fade"
          onRequestClose={() => setZoomOpen(false)}
        >
          <View
            style={{
              flex: 1,
              backgroundColor: "rgba(15, 23, 42, 0.56)",
              justifyContent: "center",
              padding: 16,
            }}
          >
            <View
              style={{
                maxHeight: "88%",
                borderRadius: radius.card,
                borderWidth: 1,
                borderColor: p.lineSoft,
                backgroundColor: p.surface,
                overflow: "hidden",
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderBottomWidth: 1,
                  borderBottomColor: p.lineSoft,
                }}
              >
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                  Mermaid 全尺寸预览 · {activeDiagram.diagramLabel}
                </Text>
                <Pressable
                  onPress={() => setZoomOpen(false)}
                  hitSlop={8}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 10,
                    paddingVertical: 5,
                    borderRadius: radius.xs,
                    backgroundColor: p.surface2,
                    borderWidth: 1,
                    borderColor: p.lineSoft,
                  }}
                >
                  <MaterialCommunityIcons name="close" size={14} color={p.ink} />
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.ink }}>关闭</Text>
                </Pressable>
              </View>
              <ScrollView contentContainerStyle={{ padding: 14 }}>
                <ScrollView horizontal contentContainerStyle={{ alignItems: "center", justifyContent: "center" }}>
                  <SvgXml xml={activeDiagram.svg} width={activeDiagram.width} height={activeDiagram.height} />
                </ScrollView>
              </ScrollView>
            </View>
          </View>
        </Modal>
      ) : null}
    </View>
  );
});
