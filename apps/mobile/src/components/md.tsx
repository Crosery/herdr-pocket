/**
 * Markdown for chat bubbles, rendered the way react-native-markdown-display's <Markdown> does it,
 * minus its per-render setup. <Markdown> builds a new markdown-it parser and a new renderer (merging
 * some 40 style objects) every time it renders, because its default props are fresh objects on each
 * render. Here one parser serves every message and one renderer serves every message with the same
 * look, so a message only pays for parsing its own text.
 */
import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Image, Platform, Pressable, ScrollView, StyleSheet, Text as RNText, View, type TextProps } from "react-native";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import * as MarkdownDisplay from "react-native-markdown-display";
import { AstRenderer, MarkdownIt, parser, renderRules } from "react-native-markdown-display";
import { detectCodeLanguage, tokenizeCodeLine, type SyntaxTokenKind } from "../lib/codeHighlight";
import { isSafeMarkdownLink, parseClickableFileTarget, preprocessMarkdownFileLinks } from "../lib/fileLinks";
import { fixCjkEmphasis } from "../lib/markdown";
import { resolvePlatformTextSelectable } from "../lib/mobileRenderStability";
import { isMermaidFenceInfo } from "../lib/mermaidOffline";
import { closeStreamingMarkdown } from "../lib/streamingMarkdownHelper";
import { MobileMermaidBlock } from "./MobileMermaidBlock";
import {
  createMdTableRules,
  isNumericTableCellContext,
  isNumericTableValue,
  preventNumericDecimalWrap,
  TABULAR_NUMS_TEXT_STYLE,
  type MdTableAstNode,
} from "./MdTableBlock";
import { installMarkdownImageRule, markdownImageKind } from "../lib/markdownImages";
export { preventNumericDecimalWrap } from "./MdTableBlock";
import {
  decodeHtmlEntities,
  normalizeMarkdownHtml,
  parseGitHubAlertHeading,
  parseTaskListMarker,
  splitMarkdownDetailsBlocks,
  stripStrayHtmlTags,
  type GitHubAlertKind,
} from "../lib/markdownHtml";
import { usePalette } from "../theme/theme";
import { fonts, radius, type Palette } from "../theme/tokens";

type StyleMap = Record<string, object>;
export type MdLinkPressHandler = (url: string) => boolean | void;
function Text({ selectable, ...rest }: TextProps) {
  return <RNText {...rest} selectable={resolvePlatformTextSelectable(selectable, Platform.OS)} />;
}

const HIGHLIGHT_MAX_LINES = 180;
const FOLD_MAX_LINES = 40;
/** Bounded LRU capacity for preprocessed Markdown strings (keyed by dark flag + raw text). */
export const MD_PREPARED_LRU_MAX = 384;
/** Bounded LRU capacity per AstRenderer instance for parsed & rendered Markdown React trees. */
export const MD_RENDERED_LRU_MAX = 256;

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

const ALERT_META: Record<
  GitHubAlertKind,
  { label: string; icon: React.ComponentProps<typeof MaterialCommunityIcons>["name"] }
> = {
  note: { label: "说明", icon: "information-outline" },
  tip: { label: "提示", icon: "lightbulb-on-outline" },
  important: { label: "重要", icon: "alert-circle-outline" },
  warning: { label: "注意", icon: "alert-outline" },
  caution: { label: "警告", icon: "alert-octagon-outline" },
};

const GitHubAlertCard = memo(function GitHubAlertCard({
  kind,
  children,
}: {
  kind: GitHubAlertKind;
  children: React.ReactNode;
}) {
  const p = usePalette();
  const meta = ALERT_META[kind];
  const tone =
    kind === "tip"
      ? { fg: p.mint, bg: p.mintContainer }
      : kind === "warning"
        ? { fg: p.warn, bg: p.warnContainer }
        : kind === "caution"
          ? { fg: p.error, bg: p.errorContainer }
          : kind === "important"
            ? { fg: p.primary, bg: p.accentContainer }
            : { fg: p.accentText, bg: p.accentContainer };
  return (
    <View
      style={{
        marginVertical: 6,
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderLeftWidth: 3,
        borderLeftColor: tone.fg,
        borderTopRightRadius: radius.md,
        borderBottomRightRadius: radius.md,
        backgroundColor: tone.bg,
        gap: 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <MaterialCommunityIcons name={meta.icon} size={14} color={tone.fg} />
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: tone.fg }}>{meta.label}</Text>
      </View>
      <View>{children}</View>
    </View>
  );
});

const TaskItemRow = memo(function TaskItemRow({
  checked,
  children,
}: {
  checked: boolean;
  children: React.ReactNode;
}) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, marginVertical: 2 }}>
      <MaterialCommunityIcons
        name={checked ? "checkbox-marked" : "checkbox-blank-outline"}
        size={17}
        color={checked ? p.primary : p.muted}
        style={{ marginTop: 2 }}
      />
      <View style={{ flex: 1, minWidth: 0 }}>{children}</View>
    </View>
  );
});

const DetailsDisclosureCard = memo(function DetailsDisclosureCard({
  summary,
  body,
  defaultOpen,
  style,
  onLinkPress,
}: {
  summary: string;
  body: string;
  defaultOpen: boolean;
  style: StyleMap;
  onLinkPress?: MdLinkPressHandler;
}) {
  const p = usePalette();
  const [open, setOpen] = useState(defaultOpen);
  return (
    <View
      style={{
        marginVertical: 6,
        borderRadius: radius.md,
        borderWidth: 1,
        borderColor: p.lineSoft,
        backgroundColor: p.dark ? p.surface : p.surface2,
        overflow: "hidden",
      }}
    >
      <Pressable
        onPress={() => setOpen((v) => !v)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
          paddingHorizontal: 10,
          paddingVertical: 8,
          backgroundColor: pressed ? p.surface3 : p.dark ? p.surface2 : p.surface,
        })}
      >
        <MaterialCommunityIcons
          name={open ? "chevron-down" : "chevron-right"}
          size={16}
          color={p.accentText}
        />
        <Text
          style={{
            flex: 1,
            fontFamily: fonts.bodyBold,
            fontSize: 13.5,
            color: p.ink,
          }}
        >
          {summary}
        </Text>
      </Pressable>
      {open && body ? (
        <View
          style={{
            paddingHorizontal: 10,
            paddingVertical: 8,
            borderTopWidth: 1,
            borderTopColor: p.lineSoft,
          }}
        >
          <Md style={style} onLinkPress={onLinkPress}>
            {body}
          </Md>
        </View>
      ) : null}
    </View>
  );
});

interface MdAstNode {
  key: string;
  type?: string;
  content?: string;
  sourceInfo?: string;
  info?: string;
  children?: MdAstNode[];
}

function extractFirstLeafText(node: MdAstNode | undefined): string {
  if (!node) return "";
  if (typeof node.content === "string" && node.content.length > 0) return node.content;
  if (Array.isArray(node.children)) {
    for (const ch of node.children) {
      const t = extractFirstLeafText(ch);
      if (t) return t;
    }
  }
  return "";
}

// Exported by the library but missing from its type declarations.
const lib = MarkdownDisplay as unknown as { styles: StyleMap; removeTextStyleProps: (s: object) => object };
const Renderer = AstRenderer as unknown as new (
  rules: typeof renderRules,
  style: StyleMap,
  onLinkPress: MdLinkPressHandler | undefined,
  maxTopLevelChildren: null,
  topLevelMaxExceededItem: React.ReactNode,
  allowedImageHandlers: string[],
  defaultImageHandler: null,
  debugPrintTree: boolean,
) => AstRenderer;

type MdImageInput = { src: string; alt: string };

/** Keep host-specific file access outside the shared, cached Markdown renderer. */
export const MdImageContext = createContext<((input: MdImageInput) => React.ReactNode) | null>(null);
const MdStreamingContext = createContext<boolean>(false);

function MdMermaidFence({ content }: { content: string }) {
  const streaming = useContext(MdStreamingContext);
  return <MobileMermaidBlock content={content} streaming={streaming} />;
}

function MdImage({ src, alt }: MdImageInput) {
  const renderImage = useContext(MdImageContext);
  const p = usePalette();
  const [failed, setFailed] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(1);
  const kind = markdownImageKind(src);
  if (kind && renderImage) return renderImage({ src, alt });
  if (!failed && (kind === "network" || kind === "raster")) {
    return (
      <Image
        accessible
        accessibilityLabel={alt || "图片"}
        source={{ uri: src }}
        resizeMode="contain"
        style={{ width: "100%", aspectRatio }}
        onLoad={({ nativeEvent: { source } }) => {
          if (source.width > 0 && source.height > 0) setAspectRatio(source.width / source.height);
        }}
        onError={() => setFailed(true)}
      />
    );
  }
  const name = alt || (kind === "local" ? parseClickableFileTarget(src)?.displayName : null);
  return <Text selectable style={{ color: p.muted }}>{name ? `图片：${name}` : "图片暂不可用"}</Text>;
}

/** The parser <Markdown> uses by default, extended to permit safe `file://` links. */
const PARSER = MarkdownIt({ typographer: true });
PARSER.validateLink = isSafeMarkdownLink;
installMarkdownImageRule(PARSER);
const RULES = {
  ...renderRules,
  image: (node: MarkdownDisplay.ASTNode) => (
    <MdImage key={node.key} src={node.attributes.src ?? ""} alt={node.attributes.alt || node.content || ""} />
  ),
  fence: (node: MdAstNode) => {
    const info = node.sourceInfo ?? node.info;
    if (isMermaidFenceInfo(info)) return <MdMermaidFence key={node.key} content={node.content ?? ""} />;
    return <CodeFenceBlock key={node.key} content={node.content ?? ""} info={info} />;
  },
  code_block: (node: MdAstNode) => {
    const info = node.sourceInfo ?? node.info;
    if (isMermaidFenceInfo(info)) return <MdMermaidFence key={node.key} content={node.content ?? ""} />;
    return <CodeFenceBlock key={node.key} content={node.content ?? ""} info={info} />;
  },
  blockquote: (
    node: MdAstNode,
    children: React.ReactNode,
    parent: unknown,
    styles: StyleMap,
  ) => {
    const firstText = extractFirstLeafText(node.children?.[0]);
    const alert = parseGitHubAlertHeading(firstText);
    if (alert) {
      return (
        <GitHubAlertCard key={node.key} kind={alert.kind}>
          {children}
        </GitHubAlertCard>
      );
    }
    return (renderRules.blockquote as unknown as (n: unknown, c: unknown, p: unknown, s: StyleMap) => React.ReactNode)(
      node,
      children,
      parent,
      styles,
    );
  },
  list_item: (
    node: MdAstNode,
    children: React.ReactNode,
    parent: unknown,
    styles: StyleMap,
    inheritedStyles: object = {},
  ) => {
    const firstText = extractFirstLeafText(node.children?.[0]);
    const task = parseTaskListMarker(firstText);
    if (task) {
      return (
        <TaskItemRow key={node.key} checked={task.checked}>
          {children}
        </TaskItemRow>
      );
    }
    return (
      renderRules.list_item as unknown as (
        n: unknown,
        c: unknown,
        p: unknown,
        s: StyleMap,
        i: object,
      ) => React.ReactNode
    )(node, children, parent, styles, inheritedStyles);
  },
  ...createMdTableRules(),
  code_inline: (node: MdAstNode, _children: unknown, parent: MdTableAstNode[], styles: StyleMap, inheritedStyles: object = {}) => {
    const raw = node.content ?? "";
    const isNumericInline = isNumericTableValue(raw.trim());
    const tabular = isNumericTableCellContext(parent, raw) ? TABULAR_NUMS_TEXT_STYLE : undefined;
    return <Text key={node.key} style={[inheritedStyles, styles.code_inline, tabular]}>{isNumericInline ? preventNumericDecimalWrap(raw) : raw}</Text>;
  },
  textgroup: (node: MdAstNode, children: React.ReactNode, _parent: unknown, styles: StyleMap) => (
    <Text key={node.key} selectable style={styles.textgroup}>
      {children}
    </Text>
  ),
  text: (
    node: MdAstNode,
    _children: unknown,
    parent: MdAstNode[],
    styles: StyleMap,
    inheritedStyles: object = {},
  ) => {
    let content = node.content ?? "";
    const inBlockquote = Array.isArray(parent) && parent.some((p) => p?.type === "blockquote");
    if (inBlockquote) {
      const alert = parseGitHubAlertHeading(content);
      if (alert) content = alert.rest;
    }
    const inListItem = Array.isArray(parent) && parent.some((p) => p?.type === "list_item");
    if (inListItem) {
      const task = parseTaskListMarker(content);
      if (task) content = task.rest;
    }
    if (!content) return null;
    const inLink = Array.isArray(parent) && parent.some((p) => p?.type === "link");
    const tabular = isNumericTableCellContext(parent as MdTableAstNode[], content) ? TABULAR_NUMS_TEXT_STYLE : undefined;
    return (
      <Text key={node.key} style={[inheritedStyles, styles.text, tabular]}>
        {inLink ? content : preventNumericDecimalWrap(content)}
      </Text>
    );
  },
  html_inline: (node: MdAstNode, _children: unknown, _parent: unknown, styles: StyleMap, inheritedStyles: object = {}) => {
    const clean = decodeHtmlEntities(stripStrayHtmlTags(node.content ?? ""));
    if (!clean) return null;
    return (
      <Text key={node.key} style={[inheritedStyles, styles.text]}>
        {clean}
      </Text>
    );
  },
  html_block: (node: MdAstNode, _children: unknown, _parent: unknown, styles: StyleMap, inheritedStyles: object = {}) => {
    const clean = decodeHtmlEntities(stripStrayHtmlTags(node.content ?? "")).trim();
    if (!clean) return null;
    return (
      <Text key={node.key} selectable style={[inheritedStyles, styles.text]}>
        {clean}
      </Text>
    );
  },
};
const IMAGE_HANDLERS = ["https://", "http://"];
const TOO_LONG = <Text key="dotdotdot">...</Text>;

const compiledStyles = new WeakMap<object, StyleMap>();
const defaultRenderers = new WeakMap<object, AstRenderer>();
const handlerRenderers = new WeakMap<object, WeakMap<MdLinkPressHandler, AstRenderer>>();
const preparedMarkdownLru = new Map<string, string>();
const renderedMarkdownByRenderer = new WeakMap<AstRenderer, Map<string, React.ReactNode>>();

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
  const hit = map.get(key);
  if (hit === undefined) return undefined;
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export function clearMobileMarkdownCaches(): void {
  preparedMarkdownLru.clear();
}

export function getMobileMarkdownCacheStats(): { preparedEntries: number } {
  return { preparedEntries: preparedMarkdownLru.size };
}

function compiledStyleFor(style: StyleMap): StyleMap {
  let compiled = compiledStyles.get(style);
  if (compiled) return compiled;
  const merged: StyleMap = {};
  for (const k of Object.keys(style)) merged[k] = { ...StyleSheet.flatten(style[k]) };
  for (const k of Object.keys(lib.styles)) {
    const baseRule =
      k === "code_inline"
        ? { ...lib.styles[k], borderWidth: 0, borderColor: "transparent", padding: 0 }
        : k === "th" || k === "td" || k === "tr" || k === "table"
          ? {}
          : lib.styles[k];
    merged[k] = { ...baseRule, ...StyleSheet.flatten(style[k]) };
  }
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
      r = new Renderer(RULES, compiledStyleFor(style), onLinkPress, null, TOO_LONG, IMAGE_HANDLERS, null, false);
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
    r = new Renderer(RULES, compiledStyleFor(style), onLinkPress, null, TOO_LONG, IMAGE_HANDLERS, null, false);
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

/**
 * Runs all Markdown preprocessors with lossless fast-path guards and bounded LRU memoization
 * (`MD_PREPARED_LRU_MAX = 384`) so repeated renders & FlashList recycles skip regex work.
 */
export function prepareMobileMarkdownText(raw: string, dark: boolean, skipCache = false): string {
  if (!raw) return raw;
  const cacheKey = skipCache ? "" : `${dark ? "1" : "0"}\u0000${raw}`;
  if (!skipCache) {
    const cached = lruGet(preparedMarkdownLru, cacheKey);
    if (cached !== undefined) return cached;
  }
  let s = raw.includes("<truncated ") ? normalizeTruncatedMarkers(raw) : raw;
  if (s.includes("<") || s.includes("&")) s = normalizeMarkdownHtml(s, { dark });
  if (s.includes("*")) s = fixCjkEmphasis(s);
  if (s.includes("://")) s = preprocessMarkdownFileLinks(s);
  if (!skipCache) lruSet(preparedMarkdownLru, cacheKey, s, MD_PREPARED_LRU_MAX);
  return s;
}

function renderPreparedMarkdownCached(prepared: string, renderer: AstRenderer, skipCache = false): React.ReactNode {
  const render = renderer.render as unknown as Parameters<typeof parser>[1];
  if (skipCache) return parser(prepared, render, PARSER);
  let byText = renderedMarkdownByRenderer.get(renderer);
  if (!byText) {
    byText = new Map<string, React.ReactNode>();
    renderedMarkdownByRenderer.set(renderer, byText);
  }
  const cached = lruGet(byText, prepared);
  if (cached !== undefined) return cached;
  const node = parser(prepared, render, PARSER);
  lruSet(byText, prepared, node, MD_RENDERED_LRU_MAX);
  return node;
}

/** Markdown text; pass the same `style` object for the same look (see `mdStyles`) so the renderer is shared. */
export const Md = memo(function Md({
  children,
  style,
  onLinkPress,
  streaming = false,
}: {
  children: string;
  style: StyleMap;
  onLinkPress?: MdLinkPressHandler;
  streaming?: boolean;
}): React.ReactNode {
  const p = usePalette();
  const dark = p.dark;
  const source = useMemo(() => (streaming ? closeStreamingMarkdown(children) : children), [children, streaming]);
  const segments = useMemo(() => splitMarkdownDetailsBlocks(source), [source]);
  const renderer = useMemo(() => rendererFor(style, onLinkPress), [style, onLinkPress]);

  const singleRendered = useMemo(() => {
    if (segments.length !== 1 || segments[0]!.kind !== "markdown") return null;
    const prepared = prepareMobileMarkdownText(source, dark, streaming);
    return renderPreparedMarkdownCached(prepared, renderer, streaming);
  }, [segments, source, dark, renderer, streaming]);

  const content =
    segments.length === 1 && segments[0]!.kind === "markdown" ? (
      singleRendered
    ) : (
      <View>
        {segments.map((seg, idx) =>
          seg.kind === "details" ? (
            <DetailsDisclosureCard
              key={`det-${idx}`}
              summary={seg.summary}
              body={seg.body}
              defaultOpen={seg.defaultOpen}
              style={style}
              onLinkPress={onLinkPress}
            />
          ) : (
            <View key={`md-${idx}`}>
              {renderPreparedMarkdownCached(prepareMobileMarkdownText(seg.text, dark, streaming), renderer, streaming)}
            </View>
          ),
        )}
      </View>
    );

  return streaming ? <MdStreamingContext.Provider value={true}>{content}</MdStreamingContext.Provider> : content;
});
