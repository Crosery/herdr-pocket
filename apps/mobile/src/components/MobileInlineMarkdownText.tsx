/**
 * Lightweight inline-Markdown React Native `<Text>` span renderer for assistant prose
 * and detail rows (`**bold**`, `*italic*`, `` `code` ``, `## Heading`, `[label](https://...)`).
 * Strictly rejects non-HTTP(S) link schemes (`javascript:`, `data:`), wires safe `https?://`
 * links to `Linking.openURL`, and preserves exact plain-text concatenation inside nested `<Text>`.
 */
import { memo, useMemo } from "react";
import * as RN from "react-native";
import { Text } from "react-native-paper";
import { parseMobileInlineMarkdownRuns } from "../lib/assistantInlineProse";
import { fonts, type Palette } from "../theme/tokens";

const SAFE_HTTP_URL_RE = /^https?:\/\//i;

function openSafeMobileUrl(href: string): void {
  if (!SAFE_HTTP_URL_RE.test(href)) return;
  const linking = (RN as { Linking?: { openURL?: (url: string) => Promise<unknown> } }).Linking;
  if (typeof linking?.openURL !== "function") return;
  void Promise.resolve(linking.openURL(href)).catch(() => {});
}

export const MobileInlineMarkdownSpans = memo(function MobileInlineMarkdownSpans({
  text,
  palette: p,
  boldColor,
  boldFont = fonts.bodySemi,
  codeColor,
}: {
  text: string;
  palette: Palette;
  boldColor: string;
  boldFont?: string;
  codeColor?: string;
}) {
  const runs = useMemo(() => parseMobileInlineMarkdownRuns(text), [text]);
  const monoColor = codeColor ?? boldColor;
  return (
    <>
      {runs.map((run, idx) => {
        if (run.kind === "bold") {
          return (
            <Text key={idx} style={{ fontFamily: boldFont, color: boldColor }}>
              {run.text}
            </Text>
          );
        }
        if (run.kind === "code") {
          return (
            <Text
              key={idx}
              style={{ fontFamily: fonts.mono, backgroundColor: p.surface2, color: monoColor }}
            >
              {` ${run.text} `}
            </Text>
          );
        }
        if (run.kind === "italic") {
          return (
            <Text key={idx} style={{ fontStyle: "italic" }}>
              {run.text}
            </Text>
          );
        }
        if (run.kind === "link" && run.href && SAFE_HTTP_URL_RE.test(run.href)) {
          const safeHref = run.href;
          return (
            <Text
              key={idx}
              accessibilityRole="link"
              onPress={() => openSafeMobileUrl(safeHref)}
              style={{ color: p.accentText, fontFamily: fonts.bodySemi }}
            >
              {run.text}
            </Text>
          );
        }
        return <Text key={idx}>{run.text}</Text>;
      })}
    </>
  );
});
