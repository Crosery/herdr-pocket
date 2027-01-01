/**
 * ChatUI captured slash-command & interactive command card (P1).
 *
 * Parses structured outputs from `/session`, `/status`, `/context`, `/model`, `/help`, etc.
 * into clean read-only metadata rows and selectable item cards, with one-tap copy, raw-text
 * toggle, and inline navigation controls (`↑` / `↓` / `确认` / `切到终端` / `关闭 Esc`) when
 * an interactive TUI panel is open.
 */
import { memo, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { Platform, Pressable, View } from "react-native";
import { Text as PaperText } from "react-native-paper";
import { resolvePlatformTextSelectable } from "../lib/mobileRenderStability";
function Text({ selectable, ...rest }: ComponentProps<typeof PaperText>) {
  return <PaperText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
}
import { COPY_FEEDBACK_RESET_MS } from "../lib/copyFeedback";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { Row } from "../lib/chatFold";
import { parseCommandCardOutput } from "../lib/commandCardParser";
import { useCapturedCommands } from "../lib/outbox";
import { call } from "../lib/relay";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { PocketButton } from "./pocket";

const COLLAPSE_RAW_LINE_LIMIT = 14;
const COLLAPSE_LIST_ITEM_LIMIT = 6;

function formatClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export interface MobileCommandCardProps {
  row: Extract<Row, { type: "command_result" }>;
  agentKey?: string;
  deviceId?: string;
  onSwitchToTerminal?: () => void;
}

export const MobileCommandCard = memo(function MobileCommandCard({
  row,
  agentKey,
  deviceId,
  onSwitchToTerminal,
}: MobileCommandCardProps) {
  const p = usePalette();
  const [expanded, setExpanded] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [sendingNav, setSendingNav] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Reset per-row state when FlashList v2 recycles this cell for another command row.
  useEffect(() => {
    setExpanded(false);
    setShowRaw(false);
    setCopiedKey(null);
    setSendingNav(false);
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [row.id]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const parsed = useMemo(() => parseCommandCardOutput(row.command, row.text || ""), [row.command, row.text]);
  const lines = useMemo(() => (row.text ? row.text.split("\n") : []), [row.text]);
  const rawCollapsible = lines.length > COLLAPSE_RAW_LINE_LIMIT;
  const shownRawText = rawCollapsible && !expanded ? lines.slice(0, COLLAPSE_RAW_LINE_LIMIT).join("\n") : row.text;
  const interactive = row.panelState === "interactive_open";
  const canStructured = parsed.kind === "structured" && !showRaw;
  const listCollapsible = parsed.items.length > COLLAPSE_LIST_ITEM_LIMIT;
  const visibleItems =
    listCollapsible && !expanded ? parsed.items.slice(0, COLLAPSE_LIST_ITEM_LIMIT) : parsed.items;

  const copyValue = (key: string, value: string) => {
    if (!value) return;
    void Clipboard.setStringAsync(value);
    Haptics.selectionAsync().catch(() => {});
    setCopiedKey(key);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      setCopiedKey((cur) => (cur === key ? null : cur));
    }, COPY_FEEDBACK_RESET_MS);
  };

  const sendPanelKey = (key: "up" | "down" | "enter" | "esc") => {
    if (!deviceId || !agentKey || sendingNav) return;
    Haptics.selectionAsync().catch(() => {});
    setSendingNav(true);
    void call(deviceId, "terminal.keys", { agent: agentKey, keys: [key] })
      .catch(() => {})
      .finally(() => {
        setSendingNav(false);
        if (key === "esc" && row.captureId) {
          useCapturedCommands.getState().markPanelClosed(agentKey, row.captureId);
        }
      });
  };

  return (
    <View
      style={{
        borderRadius: radius.card,
        borderWidth: 1,
        borderColor: row.isError ? p.error : interactive ? p.accentText : p.divider,
        backgroundColor: p.surface2,
        padding: space.md,
        gap: space.sm,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
        <MaterialCommunityIcons
          name={row.isError ? "alert-circle-outline" : interactive ? "format-list-bulleted" : "console"}
          size={14}
          color={row.isError ? p.error : p.accentText}
        />
        <Text
          numberOfLines={1}
          style={{ flex: 1, minWidth: 0, fontFamily: fonts.monoBold, fontSize: 12, color: row.isError ? p.error : p.ink }}
        >
          {parsed.title ? `${row.command} · ${parsed.title}` : row.command}
        </Text>
        {parsed.kind === "structured" ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showRaw ? "切换为卡片视图" : "查看原始输出"}
            onPress={() => setShowRaw((v) => !v)}
            hitSlop={4}
            style={{
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: radius.pill,
              backgroundColor: p.surface,
              borderWidth: 1,
              borderColor: p.divider,
            }}
          >
            <Text style={{ fontSize: 10.5, color: p.muted, fontFamily: fonts.bodySemi }}>
              {showRaw ? "卡片" : "原文"}
            </Text>
          </Pressable>
        ) : null}
        {row.text ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="复制命令输出"
            onPress={() => copyValue("__all__", row.text)}
            hitSlop={4}
            style={{ padding: 2 }}
          >
            <MaterialCommunityIcons
              name={copiedKey === "__all__" ? "check" : "content-copy"}
              size={13.5}
              color={copiedKey === "__all__" ? p.accentText : p.muted}
            />
          </Pressable>
        ) : null}
        {row.ts > 0 ? <Text style={{ color: p.faint, fontSize: 11 }}>{formatClock(row.ts)}</Text> : null}
        {row.captureId && agentKey ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭输出卡片"
            onPress={() => useCapturedCommands.getState().dismiss(agentKey, row.captureId!)}
            style={{ padding: 2 }}
          >
            <MaterialCommunityIcons name="close" size={14} color={p.muted} />
          </Pressable>
        ) : null}
      </View>

      {canStructured ? (
        <View style={{ gap: space.xs }}>
          {parsed.fields.length > 0 ? (
            <View
              style={{
                borderRadius: radius.sm,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
                paddingHorizontal: space.sm,
                paddingVertical: 6,
                gap: 6,
              }}
            >
              {parsed.fields.map((field, idx) => {
                const fieldKey = `field-${idx}`;
                const copied = copiedKey === fieldKey;
                return (
                  <View
                    key={fieldKey}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.sm,
                      minWidth: 0,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ flexShrink: 0, maxWidth: 112, fontSize: 11.5, color: p.muted, fontFamily: fonts.bodySemi }}
                    >
                      {field.key}
                    </Text>
                    <Pressable
                      disabled={!field.copyable}
                      onPress={() => copyValue(fieldKey, field.value)}
                      style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 4 }}
                    >
                      <Text
                        selectable
                        numberOfLines={1}
                        ellipsizeMode="middle"
                        style={{ flexShrink: 1, minWidth: 0, fontFamily: fonts.mono, fontSize: 11.5, color: copied ? p.accentText : p.ink }}
                      >
                        {field.value}
                      </Text>
                      {field.copyable ? (
                        <MaterialCommunityIcons
                          name={copied ? "check" : "content-copy"}
                          size={11.5}
                          color={copied ? p.accentText : p.faint}
                        />
                      ) : null}
                    </Pressable>
                  </View>
                );
              })}
            </View>
          ) : null}

          {visibleItems.length > 0 ? (
            <View style={{ gap: 5 }}>
              {visibleItems.map((item) => (
                <View
                  key={item.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingHorizontal: space.sm,
                    paddingVertical: 7,
                    borderRadius: radius.sm,
                    backgroundColor: item.active ? p.accentContainer : p.surface,
                    borderWidth: 1,
                    borderColor: item.active ? p.primary : p.divider,
                    minWidth: 0,
                  }}
                >
                  <MaterialCommunityIcons
                    name={item.active ? "check-circle-outline" : "circle-small"}
                    size={15}
                    color={item.active ? p.accentText : p.faint}
                  />
                  <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <Text
                      numberOfLines={1}
                      ellipsizeMode="tail"
                      style={{
                        fontFamily: item.active ? fonts.bodyBold : fonts.bodySemi,
                        fontSize: 12.5,
                        color: item.active ? p.accentText : p.ink,
                      }}
                    >
                      {item.index !== undefined ? `${item.index}. ${item.label}` : item.label}
                    </Text>
                    {item.meta ? (
                      <Text numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, color: p.muted }}>
                        {item.meta}
                      </Text>
                    ) : null}
                  </View>
                  {item.active ? (
                    <Text style={{ fontSize: 10.5, fontFamily: fonts.bodyBold, color: p.accentText }}>当前</Text>
                  ) : null}
                </View>
              ))}
            </View>
          ) : null}

          {parsed.notes.length > 0 ? (
            <Text selectable style={{ fontSize: 11.5, lineHeight: 16.5, color: p.muted }}>
              {parsed.notes.join("\n")}
            </Text>
          ) : null}
        </View>
      ) : shownRawText ? (
        <View style={{ borderRadius: radius.sm, backgroundColor: p.surface, padding: space.sm, borderWidth: 1, borderColor: p.divider }}>
          <Text selectable style={{ fontFamily: fonts.mono, fontSize: 12, lineHeight: 17, color: p.ink }}>
            {shownRawText}
          </Text>
        </View>
      ) : null}

      {(canStructured ? listCollapsible : rawCollapsible) || interactive ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs, alignItems: "center" }}>
          {(canStructured ? listCollapsible : rawCollapsible) ? (
            <Pressable onPress={() => setExpanded((v) => !v)} hitSlop={4}>
              <Text style={{ color: p.accentText, fontSize: 12, fontWeight: "600" }}>
                {expanded
                  ? "收起"
                  : canStructured
                    ? `展开全部（${parsed.items.length} 项）`
                    : `展开全部（${lines.length} 行）`}
              </Text>
            </Pressable>
          ) : null}
          {interactive && agentKey && deviceId ? (
            <>
              <PocketButton size="sm" variant="ghost" disabled={sendingNav} onPress={() => sendPanelKey("up")}>
                上移
              </PocketButton>
              <PocketButton size="sm" variant="ghost" disabled={sendingNav} onPress={() => sendPanelKey("down")}>
                下移
              </PocketButton>
              <PocketButton size="sm" variant="soft" disabled={sendingNav} onPress={() => sendPanelKey("enter")}>
                确认
              </PocketButton>
            </>
          ) : null}
          {interactive && onSwitchToTerminal ? (
            <PocketButton size="sm" variant="primary" onPress={onSwitchToTerminal}>
              切到终端继续操作
            </PocketButton>
          ) : null}
          {interactive && agentKey && deviceId ? (
            <PocketButton size="sm" variant="ghost" disabled={sendingNav} onPress={() => sendPanelKey("esc")}>
              关闭面板 (Esc)
            </PocketButton>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
