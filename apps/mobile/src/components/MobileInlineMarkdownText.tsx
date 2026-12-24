/**
 * Lightweight inline-Markdown React Native `<Text>` span renderer for assistant prose
 * and detail rows (`**bold**`, `*italic*`, `` `code` ``, `[label](https://...)`).
 * Strictly rejects non-HTTP(S) link schemes (`javascript:`, `data:`) and preserves exact
 * plain-text concatenation inside nested `<Text>` trees.
 */
import { memo, useMemo } from "react";
import { Text } from "react-native-paper";
import { parseMobileInlineMarkdownRuns } from "../lib/assistantInlineProse";
import { fonts, type Palette } from "../theme/tokens";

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
        if (run.kind === "link") {
          return (
            <Text key={idx} style={{ color: p.accentText, fontFamily: fonts.bodySemi }}>
              {run.text}
            </Text>
          );
        }
        return <Text key={idx}>{run.text}</Text>;
      })}
    </>
  );
});
