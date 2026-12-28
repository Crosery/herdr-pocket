/**
 * Lightweight inline-Markdown React Native `<Text>` span renderer for assistant prose
 * and detail rows (`**bold**`, `*italic*`, `` `code` ``, `## Heading`, `[label](https://...)`).
 * Strictly rejects non-HTTP(S) link schemes (`javascript:`, `data:`), wires safe `https?://`
 * links to `Linking.openURL`, and preserves exact plain-text concatenation inside nested `<Text>`.
 */
import { memo, useMemo, useContext } from "react";
import { Text } from "react-native-paper";
import { InlineWebText, MarkdownWebContext, openMarkdownWebUrl } from "./MarkdownWebLinks";
import { parseMobileInlineMarkdownRuns } from "../lib/assistantInlineProse";
import { fonts, type Palette } from "../theme/tokens";

const SAFE_HTTP_URL_RE = /^https?:\/\//i;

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
  const onLinkPress = useContext(MarkdownWebContext);
  const runs = useMemo(() => parseMobileInlineMarkdownRuns(text), [text]);
  const monoColor = codeColor ?? boldColor;
  return (
    <>
      {runs.map((run, idx) => {
        const content = run.text.includes("://") && run.kind !== "link"
          ? <InlineWebText text={run.text} color={p.accentText} />
          : run.text;
        if (run.kind === "bold") {
          return (
            <Text key={idx} style={{ fontFamily: boldFont, color: boldColor }}>
              {content}
            </Text>
          );
        }
        if (run.kind === "code") {
          return (
            <Text
              key={idx}
              style={{ fontFamily: fonts.mono, backgroundColor: p.surface2, color: monoColor }}
            >
              {" "}{content}{" "}
            </Text>
          );
        }
        if (run.kind === "italic") {
          return (
            <Text key={idx} style={{ fontStyle: "italic" }}>
              {content}
            </Text>
          );
        }
        if (run.kind === "link" && run.href && SAFE_HTTP_URL_RE.test(run.href)) {
          const safeHref = run.href;
          return (
            <Text
              key={idx}
              accessibilityRole="link"
              onPress={() => openMarkdownWebUrl(safeHref, onLinkPress)}
              style={{ color: p.accentText, fontFamily: fonts.bodySemi }}
            >
              {content}
            </Text>
          );
        }
        return <Text key={idx}>{content}</Text>;
      })}
    </>
  );
});
