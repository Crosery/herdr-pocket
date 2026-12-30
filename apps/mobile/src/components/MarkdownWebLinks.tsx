import { createContext, useContext } from "react";
import * as RN from "react-native";
import { isQuickWebUrl, isSourceWebUrl, splitWebText } from "../lib/markdownQuickLinks";

export type MdLinkPressHandler = (url: string) => boolean | void;
export const MarkdownWebContext = createContext<MdLinkPressHandler | undefined>(undefined);

/** Match the renderer contract: a supplied handler owns dispatch unless it returns true. */
export function openMarkdownWebUrl(url: string, handler?: MdLinkPressHandler): void {
  if (!isSourceWebUrl(url) || (handler && handler(url) !== true)) return;
  if (!isQuickWebUrl(url)) return;
  void RN.Linking.openURL(url).catch(() => {});
}

export function InlineWebText({ text, color }: { text: string; color?: string }) {
  const onLinkPress = useContext(MarkdownWebContext);
  return (
    <>
      {splitWebText(text).map(({ text: label, href }, index) => href && (onLinkPress || isQuickWebUrl(href)) ? (
        <RN.Text
          key={index}
          accessibilityRole="link"
          accessibilityLabel={label}
          onPress={() => openMarkdownWebUrl(href, onLinkPress)}
          style={{ ...(color ? { color } : {}), textDecorationLine: "underline" }}
        >{label}</RN.Text>
      ) : label)}
    </>
  );
}
