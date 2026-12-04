/**
 * Markdown for chat bubbles, rendered the way react-native-markdown-display's <Markdown> does it,
 * minus its per-render setup. <Markdown> builds a new markdown-it parser and a new renderer (merging
 * some 40 style objects) every time it renders, because its default props are fresh objects on each
 * render. Here one parser serves every message and one renderer serves every message with the same
 * look, so a message only pays for parsing its own text.
 */
import { memo } from "react";
import { StyleSheet, Text } from "react-native";
import * as MarkdownDisplay from "react-native-markdown-display";
import { AstRenderer, MarkdownIt, parser, renderRules } from "react-native-markdown-display";
import { isSafeMarkdownLink, preprocessMarkdownFileLinks } from "../lib/fileLinks";
import { fixCjkEmphasis } from "../lib/markdown";
import { normalizeMarkdownHtml, stripStrayHtmlTags } from "../lib/markdownHtml";

type StyleMap = Record<string, object>;
export type MdLinkPressHandler = (url: string) => boolean | void;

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
