import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal, Pressable, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { horizontalPad } from "../lib/layoutMetrics";
import { resolveCopySelectionPayload, type TextSelectionRange } from "../lib/textSelection";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketButton } from "./pocket";
import { IconTile } from "./ui";

export interface MobileTextSelectModalProps {
  visible: boolean;
  text: string;
  title?: string;
  onClose: () => void;
}

/**
 * Dedicated read-only selection modal so users can freely drag-select any
 * substring (including across paragraphs/code fences) on both iOS and Android.
 * Deliberately uses a plain `<Modal>` without swipe-dismiss pan handlers so
 * vertical handle drags never fight sheet dismissal.
 */
export function MobileTextSelectModal({
  visible,
  text,
  title = "选择文本",
  onClose,
}: MobileTextSelectModalProps) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const padLeft = horizontalPad(space.lg, insets.left);
  const padRight = horizontalPad(space.lg, insets.right);
  const [selection, setSelection] = useState<TextSelectionRange | null>(null);
  const [copiedMode, setCopiedMode] = useState<"partial" | "all" | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectionEpochRef = useRef(0);

  useEffect(() => {
    selectionEpochRef.current += 1;
    if (!visible) {
      setSelection(null);
      setCopiedMode(null);
      setCopyFailed(false);
    }
  }, [visible, text]);

  useEffect(() => {
    return () => {
      selectionEpochRef.current += 1;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const payload = useMemo(
    () => resolveCopySelectionPayload(text, selection),
    [text, selection],
  );

  const handleCopy = useCallback(async () => {
    if (!payload.text) return;
    const epoch = selectionEpochRef.current;
    if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
    let ok = false;
    try {
      ok = (await Clipboard.setStringAsync(payload.text)) !== false;
    } catch {
      ok = false;
    }
    if (selectionEpochRef.current !== epoch) return;
    if (ok) {
      Haptics.selectionAsync().catch(() => undefined);
      setCopyFailed(false);
      setCopiedMode(payload.isPartial ? "partial" : "all");
    } else {
      setCopiedMode(null);
      setCopyFailed(true);
    }
    copyTimerRef.current = setTimeout(() => {
      if (selectionEpochRef.current !== epoch) return;
      setCopiedMode(null);
      setCopyFailed(false);
      copyTimerRef.current = null;
    }, ok ? 1500 : 2400);
  }, [payload]);

  const buttonLabel = copiedMode === "partial"
    ? "已复制选中"
    : copiedMode === "all"
      ? "已复制全部"
      : copyFailed
        ? "复制失败，重试"
        : payload.isPartial
          ? `复制选中（${payload.length} 字）`
          : "复制全部";

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={onClose}
    >
      <View style={{ flex: 1, backgroundColor: p.scrim, justifyContent: "flex-end" }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭文本选择"
          onPress={onClose}
          style={{ flex: 1 }}
        />
        <View
          style={{
            maxHeight: "86%",
            minHeight: "48%",
            backgroundColor: p.surface,
            borderTopLeftRadius: radius.xl,
            borderTopRightRadius: radius.xl,
            borderTopWidth: 1,
            borderColor: p.divider,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.md,
              paddingLeft: padLeft,
              paddingRight: horizontalPad(space.md, insets.right),
              paddingTop: space.md,
              paddingBottom: space.sm,
              borderBottomWidth: 1,
              borderBottomColor: p.divider,
            }}
          >
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text
                accessibilityRole="header"
                numberOfLines={1}
                style={{ fontFamily: fonts.bodyBold, fontSize: 17, color: p.ink }}
              >
                {title}
              </Text>
              <Text style={{ fontSize: 12, color: p.muted }}>
                长按文字并拖动光标即可自由选取任意片段（支持跨段落）
              </Text>
            </View>
            <IconTile icon="close" tone="plain" size={38} onPress={onClose} a11y="关闭" />
          </View>

          <View style={{ flex: 1, paddingHorizontal: space.lg, paddingVertical: space.md }}>
            <TextInput
              value={text}
              editable={false}
              multiline
              scrollEnabled
              showSoftInputOnFocus={false}
              selectTextOnFocus={false}
              textAlignVertical="top"
              selectionColor={p.accentText}
              onSelectionChange={(e) => {
                selectionEpochRef.current += 1;
                setSelection(e.nativeEvent.selection);
                setCopiedMode(null);
                setCopyFailed(false);
                if (copyTimerRef.current) { clearTimeout(copyTimerRef.current); copyTimerRef.current = null; }
              }}
              accessibilityLabel="可选择的消息正文"
              style={{
                flex: 1,
                backgroundColor: p.surface2,
                borderWidth: 1,
                borderColor: p.divider,
                borderRadius: radius.md,
                paddingHorizontal: space.md,
                paddingVertical: space.md,
                color: p.ink,
                fontFamily: fonts.body,
                fontSize: 15,
                lineHeight: 22.5,
              }}
            />
          </View>

          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "flex-end",
              gap: space.sm,
              paddingLeft: padLeft,
              paddingRight: padRight,
              paddingTop: space.sm,
              paddingBottom: insets.bottom + space.md,
              borderTopWidth: 1,
              borderTopColor: p.divider,
            }}
          >
            <PocketButton size="sm" variant="soft" onPress={onClose}>
              关闭
            </PocketButton>
            <PocketButton
              size="sm"
              variant="primary"
              icon={copiedMode ? "check" : "content-copy"}
              disabled={!payload.text}
              onPress={handleCopy}
            >
              {buttonLabel}
            </PocketButton>
          </View>
        </View>
      </View>
    </Modal>
  );
}
