/**
 * Markdown for chat bubbles, rendered the way react-native-markdown-display's <Markdown> does it,
 * minus its per-render setup. <Markdown> builds a new markdown-it parser and a new renderer (merging
 * some 40 style objects) every time it renders, because its default props are fresh objects on each
 * render. Here one parser serves every message and one renderer serves every message with the same
 * look, so a message only pays for parsing its own text.
 */
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import * as MarkdownDisplay from "react-native-markdown-display";
import { AstRenderer, MarkdownIt, parser, renderRules } from "react-native-markdown-display";
import { detectCodeLanguage, tokenizeCodeLine, type SyntaxTokenKind } from "../lib/codeHighlight";
import { isSafeMarkdownLink, preprocessMarkdownFileLinks } from "../lib/fileLinks";
import { fixCjkEmphasis } from "../lib/markdown";
import { normalizeMarkdownHtml, stripStrayHtmlTags } from "../lib/markdownHtml";
import { usePalette } from "../theme/theme";
import { fonts, radius, type Palette } from "../theme/tokens";

type StyleMap = Record<string, object>;
export type MdLinkPressHandler = (url: string) => boolean | void;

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
const CodeFenceBlock = memo(function CodeFenceBlock({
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

// Exported by the library but missing from its type declarations.
const lib = MarkdownDisplay as unknown as { styles: StyleMap; removeTextStyleProps: (s: object) => object };
const Renderer = AstRenderer as unknown as new (
  rules: typeof renderRules,
  style: StyleMap,
  onLinkPress: MdLinkPressHandler | undefined,
  maxTopLevelChildren: null,
  topLevelMaxExceededItem: React.ReactNode,
  allowedImageHandlers: string[],
  defaultImageHandler: string,
  debugPrintTree: boolean,
) => AstRenderer;

/** The parser <Markdown> uses by default, extended to permit safe `file://` links. */
const PARSER = MarkdownIt({ typographer: true });
PARSER.validateLink = isSafeMarkdownLink;
const RULES = {
  ...renderRules,
  fence: (node: { key: string; content?: string; sourceInfo?: string; info?: string }) => (
    <CodeFenceBlock key={node.key} content={node.content ?? ""} info={node.sourceInfo ?? node.info} />
  ),
  code_block: (node: { key: string; content?: string; sourceInfo?: string; info?: string }) => (
    <CodeFenceBlock key={node.key} content={node.content ?? ""} info={node.sourceInfo ?? node.info} />
  ),
  html_inline: (node: { key: string; content?: string }, _children: unknown, _parent: unknown, styles: StyleMap, inheritedStyles: object = {}) => {
    const clean = stripStrayHtmlTags(node.content ?? "");
    if (!clean) return null;
    return (
      <Text key={node.key} style={[inheritedStyles, styles.text]}>
        {clean}
      </Text>
    );
  },
  html_block: (node: { key: string; content?: string }, _children: unknown, _parent: unknown, styles: StyleMap, inheritedStyles: object = {}) => {
    const clean = stripStrayHtmlTags(node.content ?? "").trim();
    if (!clean) return null;
    return (
      <Text key={node.key} style={[inheritedStyles, styles.text]}>
        {clean}
      </Text>
    );
  },
};
const IMAGE_HANDLERS = ["data:image/png;base64", "data:image/gif;base64", "data:image/jpeg;base64", "https://", "http://"];
const TOO_LONG = <Text key="dotdotdot">...</Text>;

const compiledStyles = new WeakMap<object, StyleMap>();
const defaultRenderers = new WeakMap<object, AstRenderer>();
const handlerRenderers = new WeakMap<object, WeakMap<MdLinkPressHandler, AstRenderer>>();

function compiledStyleFor(style: StyleMap): StyleMap {
  let compiled = compiledStyles.get(style);
  if (compiled) return compiled;
  const merged: StyleMap = {};
  for (const k of Object.keys(style)) merged[k] = { ...StyleSheet.flatten(style[k]) };
  for (const k of Object.keys(lib.styles)) merged[k] = { ...lib.styles[k], ...StyleSheet.flatten(style[k]) };
  for (const k of Object.keys(merged)) merged[`_VIEW_SAFE_${k}`] = lib.removeTextStyleProps(merged[k]!);
  compiled = StyleSheet.create(merged);
  compiledStyles.set(style, compiled);
  return compiled;
}

/** <Markdown>'s renderer for a style + optional link handler, cached so messages share one instance. */
function rendererFor(style: StyleMap, onLinkPress?: MdLinkPressHandler): AstRenderer {
  if (!onLinkPress) {
    let r = defaultRenderers.get(style);
    if (!r) {
      r = new Renderer(RULES, compiledStyleFor(style), onLinkPress, null, TOO_LONG, IMAGE_HANDLERS, "https://", false);
      defaultRenderers.set(style, r);
    }
    return r;
  }
  let byHandler = handlerRenderers.get(style);
  if (!byHandler) {
    byHandler = new WeakMap<MdLinkPressHandler, AstRenderer>();
    handlerRenderers.set(style, byHandler);
  }
  let r = byHandler.get(onLinkPress);
  if (!r) {
    r = new Renderer(RULES, compiledStyleFor(style), onLinkPress, null, TOO_LONG, IMAGE_HANDLERS, "https://", false);
    byHandler.set(onLinkPress, r);
  }
  return r;
}

const TRUNCATED_LINE_RE = /^\s*<truncated\s+(\d+)\s+bytes>\s*$/i;

function normalizeTruncatedMarkers(raw: string): string {
  if (!raw.includes("<truncated ")) return raw;
  let inFence = false;
  return raw
    .split("\n")
    .map((line) => {
      if (/^\s*(?:```|~~~)/.test(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      const m = TRUNCATED_LINE_RE.exec(line);
      if (!m) return line;
      const n = Number(m[1]);
      return `> *已省略 ${Number.isFinite(n) && n > 0 ? n.toLocaleString() : m[1]} 字节*`;
    })
    .join("\n");
}

/** Markdown text; pass the same `style` object for the same look (see `mdStyles`) so the renderer is shared. */
export const Md = memo(function Md({
  children,
  style,
  onLinkPress,
}: {
  children: string;
  style: StyleMap;
  onLinkPress?: MdLinkPressHandler;
}): React.ReactNode {
  // The library's declarations type the render callback as taking one node; it gets the node list, as <Markdown> passes it.
  const render = rendererFor(style, onLinkPress).render as unknown as Parameters<typeof parser>[1];
  const prepared = preprocessMarkdownFileLinks(
    fixCjkEmphasis(normalizeMarkdownHtml(normalizeTruncatedMarkers(children))),
  );
  return parser(prepared, render, PARSER);
});
