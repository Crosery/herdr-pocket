import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, ScrollView, Text as RNText, View, type TextProps } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { detectCodeLanguage, tokenizeCodeLine, type SyntaxTokenKind } from "../lib/codeHighlight";
import { webSpans } from "../lib/markdownQuickLinks";
import { resolvePlatformTextSelectable } from "../lib/mobileRenderStability";
import { usePalette } from "../theme/theme";
import { fonts, radius, type Palette } from "../theme/tokens";
import { MarkdownWebContext, openMarkdownWebUrl } from "./MarkdownWebLinks";

function Text({ selectable, ...rest }: TextProps) {
  return <RNText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
}

const HIGHLIGHT_MAX_LINES = 180;
const FOLD_MAX_LINES = 40;

function buildCodeSyntaxColors(p: Palette): Record<SyntaxTokenKind, string> {
  if (p.dark) {
    return {
      plain: p.ink,
      keyword: "#93C5FD",
      string: "#7EE2B8",
      comment: p.faint,
      number: "#F8C078",
      boolean: "#F8C078",
      type: "#A5B4FC",
      property: "#7CE0E8",
      tag: "#FCA5A5",
      attr: "#A5B4FC",
      operator: "#93C5FD",
      punctuation: p.muted,
      diffAdd: "#7EE2B8",
      diffDel: "#FDA4AF",
      diffHunk: "#93C5FD",
      heading: "#93C5FD",
    };
  }
  return {
    plain: p.ink,
    keyword: "#1D4ED8",
    string: "#157347",
    comment: p.faint,
    number: "#A65200",
    boolean: "#A65200",
    type: "#4338CA",
    property: "#0E6B74",
    tag: "#B42352",
    attr: "#4338CA",
    operator: "#1D4ED8",
    punctuation: p.muted,
    diffAdd: "#15803D",
    diffDel: "#B91C1C",
    diffHunk: "#1D4ED8",
    heading: "#1D4ED8",
  };
}

/** PC-aligned Markdown fenced code card: language header, 1-tap Copy, horizontal scroll, lossless syntax highlight. */
export const CodeFenceBlock = memo(function CodeFenceBlock({
  content,
  info,
}: {
  content: string;
  info?: string;
}) {
  const p = usePalette();
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const raw = useMemo(() => (content.endsWith("\n") ? content.slice(0, -1) : content), [content]);
  const onLinkPress = useContext(MarkdownWebContext);
  const links = useMemo(() => [...new Set(webSpans(raw).map(span => span.href))], [raw]);
  const rawLang = (info ?? "").trim().split(/\s+/)[0] ?? "";
  const lang = useMemo(() => detectCodeLanguage(rawLang), [rawLang]);
  const displayLang = rawLang ? rawLang.toLowerCase() : lang !== "text" ? lang : "code";

  const allLines = useMemo(() => raw.split("\n"), [raw]);
  const isLong = allLines.length > FOLD_MAX_LINES;
  const visibleLines = isLong && !expanded ? allLines.slice(0, FOLD_MAX_LINES) : allLines;
  const canHighlight = lang !== "text" && visibleLines.length <= HIGHLIGHT_MAX_LINES;
  const colors = useMemo(() => buildCodeSyntaxColors(p), [p]);

  const highlighted = useMemo(() => {
    if (!canHighlight) return null;
    return visibleLines.map((line) => tokenizeCodeLine(line, lang));
  }, [canHighlight, lang, visibleLines]);

  const onCopy = useCallback(() => {
    void Clipboard.setStringAsync(raw);
    Haptics.selectionAsync().catch(() => {});
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1600);
  }, [raw]);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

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
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 10,
          paddingVertical: 6,
          backgroundColor: p.dark ? p.surface2 : p.surface3,
          borderBottomWidth: 1,
          borderBottomColor: p.lineSoft,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 1 }}>
          <MaterialCommunityIcons name="code-tags" size={13} color={p.faint} />
          <Text
            numberOfLines={1}
            style={{
              fontFamily: fonts.mono,
              fontSize: 11,
              color: p.muted,
              textTransform: "uppercase",
              letterSpacing: 0.4,
            }}
          >
            {displayLang}
          </Text>
          {allLines.length > 1 ? (
            <Text style={{ fontFamily: fonts.mono, fontSize: 10, color: p.faint }}>
              {allLines.length} 行
            </Text>
          ) : null}
        </View>
        <Pressable
          onPress={onCopy}
          hitSlop={8}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            gap: 4,
            paddingHorizontal: 8,
            paddingVertical: 3,
            borderRadius: radius.pill,
            backgroundColor: copied ? p.accentContainer : pressed ? p.surface3 : p.surface,
            borderWidth: 1,
            borderColor: copied ? p.primary : p.lineSoft,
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
      </View>

      <ScrollView
        horizontal
        nestedScrollEnabled
        showsHorizontalScrollIndicator
        contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 10 }}
      >
        {highlighted ? (
          <Text
            selectable
            style={{
              fontFamily: fonts.mono,
              fontSize: 12.5,
              lineHeight: 19,
              color: p.ink,
            }}
          >
            {highlighted.map((spans, li) => (
              <Text key={li}>
                {spans.length > 0
                  ? spans.map((sp, si) => (
                      <Text key={si} style={sp.kind === "plain" ? undefined : { color: colors[sp.kind] }}>
                        {sp.text}
                      </Text>
                    ))
                  : " "}
                {li < highlighted.length - 1 ? "\n" : ""}
              </Text>
            ))}
          </Text>
        ) : (
          <Text
            selectable
            style={{
              fontFamily: fonts.mono,
              fontSize: 12.5,
              lineHeight: 19,
              color: p.ink,
            }}
          >
            {visibleLines.join("\n")}
          </Text>
        )}
      </ScrollView>

      {links.length ? (
        <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false} style={{ borderTopColor: p.lineSoft, borderTopWidth: 1 }}>
          {links.map(href => (
            <Pressable
              key={href}
              accessibilityRole="link"
              accessibilityLabel={`打开链接 ${href}`}
              onPress={() => openMarkdownWebUrl(href, onLinkPress)}
              style={({ pressed }) => ({
                minHeight: 44, maxWidth: 264, paddingHorizontal: 12, gap: 6, flexDirection: "row", alignItems: "center",
                backgroundColor: pressed ? p.accentContainer : "transparent",
              })}
            >
              <MaterialCommunityIcons name="open-in-new" size={16} color={p.accentText} />
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.accentText }}>打开链接</Text>
              <Text numberOfLines={1} ellipsizeMode="middle" style={{ flexShrink: 1, fontSize: 12, color: p.muted }}>
                {href.replace(/^https?:\/\//i, "")}
              </Text>
            </Pressable>
          ))}
        </ScrollView>
      ) : null}
      {isLong ? (
        <Pressable
          onPress={() => setExpanded((v) => !v)}
          style={({ pressed }) => ({
            paddingVertical: 6,
            alignItems: "center",
            borderTopWidth: 1,
            borderTopColor: p.lineSoft,
            backgroundColor: pressed ? p.surface3 : p.dark ? p.surface2 : p.surface,
          })}
        >
          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 11.5, color: p.accentText }}>
            {expanded ? "收起代码" : `展开全部 ${allLines.length} 行代码`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
});
