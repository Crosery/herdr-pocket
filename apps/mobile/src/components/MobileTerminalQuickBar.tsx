/**
 * Mobile Terminal Quick Accessory Key Bar with Arrow Key Long-Press Auto-Repeat,
 * Anti-Misclick Paste Confirmation Guard, and Pinned Long-Press `Ctrl+C` (#116 P1).
 *
 * Extracted from `apps/mobile/src/components/detail.tsx` to keep `detail.tsx` strictly
 * below its file-size ratchet cap while upgrading terminal ergonomics.
 */
import { memo, useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View, type ViewStyle } from "react-native";
import { Text } from "react-native-paper";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { TermKey } from "../lib/termkeys";
import {
  TerminalPasteTapGuard,
  classifyTerminalPasteText,
  type TerminalPasteClassification,
} from "../lib/mobileTerminalUx";
import { usePalette } from "../theme/theme";
import { fonts, space, statusColors } from "../theme/tokens";
import { PocketDialog } from "./pocket";
import { IconTile } from "./ui";

const REPEATABLE_QUICK_KEYS = new Set(["up", "down", "left", "right", "backspace"]);
const ARROW_REPEAT_INTERVAL_MS = 80;
const ARROW_REPEAT_DELAY_MS = 320;

export interface MobileTerminalQuickBarProps {
  mode: "chat" | "terminal";
  online: boolean;
  boxOnly: boolean;
  extra: boolean;
  directOn: boolean;
  padOpen: boolean;
  keys: readonly TermKey[];
  keyStyle: ViewStyle;
  padLeft: number;
  padRight: number;
  coral: string;
  modelButton?: React.ReactNode;
  onToggleKeyboard: () => void;
  onOpenTuning: () => void;
  onPressKey: (key: string, haptic?: "select" | "heavy") => void;
  onSendRawPaste: (payload: string) => void;
  onToast: (msg: string) => void;
}

export const MobileTerminalQuickBar = memo(function MobileTerminalQuickBar({
  mode,
  online,
  boxOnly,
  extra,
  directOn,
  padOpen,
  keys,
  keyStyle,
  padLeft,
  padRight,
  coral,
  modelButton,
  onToggleKeyboard,
  onOpenTuning,
  onPressKey,
  onSendRawPaste,
  onToast,
}: MobileTerminalQuickBarProps) {
  const p = usePalette();
  const repeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pasteGuardRef = useRef(new TerminalPasteTapGuard());
  const [pendingPaste, setPendingPaste] = useState<Extract<TerminalPasteClassification, { kind: "confirm_required" }> | null>(null);

  const stopRepeat = () => {
    if (repeatRef.current) {
      clearInterval(repeatRef.current);
      repeatRef.current = null;
    }
  };
  useEffect(() => () => stopRepeat(), []);

  const handleTapPaste = async () => {
    if (!online) return;
    if (!pasteGuardRef.current.allow()) return;
    try {
      const raw = await Clipboard.getStringAsync();
      const verdict = classifyTerminalPasteText(raw);
      if (verdict.kind === "empty") {
        onToast("剪贴板为空");
        return;
      }
      if (verdict.kind === "direct_safe") {
        Haptics.selectionAsync().catch(() => undefined);
        onSendRawPaste(verdict.safePayload);
        onToast(`已安全粘贴 ${verdict.charCount} 字符（未自动回车）`);
        return;
      }
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
      setPendingPaste(verdict);
    } catch {
      onToast("读取剪贴板失败");
    }
  };

  return (
    <>
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <ScrollView
          horizontal
          style={{ flex: 1 }}
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ gap: space.sm, paddingLeft: padLeft, paddingRight: space.xs, paddingVertical: space.xs }}
          keyboardShouldPersistTaps="always"
        >
          {mode === "terminal" ? (
            <IconTile
              icon={(boxOnly ? extra : directOn || padOpen) ? "keyboardDown" : "keyboard"}
              size={40}
              disabled={!online}
              active={boxOnly ? extra : directOn || padOpen}
              onPress={onToggleKeyboard}
              a11y={boxOnly ? (extra ? "收起输入框" : "打字输入到终端") : directOn || padOpen ? "收起键盘" : "直接在终端里打字"}
            />
          ) : null}
          <IconTile icon="tune" size={40} tone="plain" onPress={onOpenTuning} a11y="调整按键" />
          {modelButton}
          {mode === "terminal" ? (
            <Pressable
              testID="terminal-quick-paste-btn"
              disabled={!online}
              onPress={() => void handleTapPaste()}
              accessibilityRole="button"
              accessibilityLabel="粘贴剪贴板内容到终端（含多行防误触确认）"
              style={({ pressed }) => [
                keyStyle,
                {
                  flexDirection: "row",
                  gap: 4,
                  backgroundColor: pressed ? p.accentContainer : p.surface,
                  borderWidth: 1,
                  borderColor: p.divider,
                  opacity: online ? 1 : 0.5,
                  transform: [{ scale: pressed ? 0.94 : 1 }],
                },
              ]}
            >
              <MaterialCommunityIcons name="content-paste" size={14} color={p.accentText} />
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink }}>粘贴</Text>
            </Pressable>
          ) : null}
          {keys.map((k) => {
            const repeatable = REPEATABLE_QUICK_KEYS.has(k.key);
            return (
              <Pressable
                key={k.key}
                disabled={!online}
                onPress={() => onPressKey(k.key)}
                delayLongPress={repeatable ? ARROW_REPEAT_DELAY_MS : undefined}
                onLongPress={
                  repeatable
                    ? () => {
                        stopRepeat();
                        onPressKey(k.key);
                        repeatRef.current = setInterval(() => onPressKey(k.key), ARROW_REPEAT_INTERVAL_MS);
                      }
                    : undefined
                }
                onPressOut={repeatable ? stopRepeat : undefined}
                accessibilityRole="button"
                accessibilityLabel={k.a11y}
                style={({ pressed }) => [
                  keyStyle,
                  {
                    backgroundColor: pressed ? p.accentContainer : p.surface,
                    borderWidth: 1,
                    borderColor: p.divider,
                    opacity: online ? 1 : 0.5,
                    transform: [{ scale: pressed ? 0.94 : 1 }],
                  },
                ]}
              >
                <Text style={{ fontFamily: k.mono ? fonts.mono : fonts.bodySemi, fontSize: 13.5, color: p.ink }}>{k.label}</Text>
              </Pressable>
            );
          })}
        </ScrollView>
        <View style={{ paddingRight: padRight, paddingLeft: space.xs }}>
          <Pressable
            disabled={!online}
            delayLongPress={500}
            onLongPress={() => onPressKey("ctrl+c", "heavy")}
            onPress={() => onToast("长按 0.5 秒发送 Ctrl+C，会打断它正在做的事")}
            accessibilityRole="button"
            accessibilityLabel="Ctrl+C，长按发送中断"
            style={({ pressed }) => [
              keyStyle,
              {
                borderWidth: 1.5,
                borderColor: coral,
                backgroundColor: pressed ? statusColors("blocked", p).bg : p.surface,
                opacity: online ? 1 : 0.5,
              },
            ]}
          >
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 13, color: coral }}>Ctrl+C</Text>
          </Pressable>
        </View>
      </View>

      <PocketDialog
        visible={Boolean(pendingPaste)}
        onDismiss={() => setPendingPaste(null)}
        title={
          pendingPaste?.reason === "multiline"
            ? `确认粘贴 ${pendingPaste.lineCount} 行文本？`
            : pendingPaste?.reason === "control_chars"
              ? "剪贴板含控制字符，确认粘贴？"
              : `确认粘贴长文本（${pendingPaste?.charCount ?? 0} 字符）？`
        }
        body={
          pendingPaste
            ? `预览：${pendingPaste.preview}\n\n将使用括号粘贴模式安全送入终端，降低误执行命令风险。`
            : undefined
        }
        actions={[
          { label: "取消", tone: "ghost", onPress: () => setPendingPaste(null) },
          {
            label: "安全粘贴",
            tone: "primary",
            onPress: () => {
              const target = pendingPaste;
              setPendingPaste(null);
              if (!target) return;
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => undefined);
              onSendRawPaste(target.safePayload);
              onToast(`已安全粘贴 ${target.charCount} 字符`);
            },
          },
        ]}
      />
    </>
  );
});
