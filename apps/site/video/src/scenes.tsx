import React from "react";
import { AbsoluteFill, Img } from "remotion";
import {
  BrandMark,
  DesktopFrame,
  FONT_BODY,
  FONT_DISPLAY,
  FONT_MONO,
  MangaPaperField,
  PALETTE,
  asset,
  capture,
} from "./kit";

export { SceneHook } from "./sceneHook";
export { SceneHandover } from "./sceneHandover";
export { SceneTeamBrowser } from "./sceneTeamBrowser";
export { ScenePlatform } from "./scenePlatform";
export { SceneFinale } from "./sceneFinale";

/** Clean 1200x630 Open Graph social card matching the manga-paper + real cockpit aesthetic. */
export const OgCard: React.FC = () => (
  <AbsoluteFill>
    <MangaPaperField skyOpacity={0.5} />
    <div style={{ position: "absolute", left: 62, top: 82, width: 540 }}>
      <BrandMark size={54} />
      <div
        style={{
          marginTop: 34,
          fontFamily: FONT_DISPLAY,
          fontWeight: 780,
          fontSize: 44,
          lineHeight: 1.15,
          letterSpacing: "-0.03em",
          color: PALETTE.ink,
          whiteSpace: "pre-line",
        }}
      >
        {"所有电脑上的\nAI 编程助手，\n尽在一处掌控。"}
      </div>
      <div style={{ marginTop: 18, fontFamily: FONT_BODY, fontSize: 20, color: PALETTE.ink2, lineHeight: 1.5 }}>
        Split Chat &amp; PTY · Xiaoyang Team · AI Browser · Paper-White Mobile · E2EE
      </div>
      <div
        style={{
          marginTop: 28,
          display: "inline-flex",
          padding: "8px 16px",
          borderRadius: 999,
          background: PALETTE.ink,
          color: PALETTE.inkLight,
          fontFamily: FONT_MONO,
          fontWeight: 700,
          fontSize: 15,
        }}
      >
        $ atma · ENCRYPTED DIRECT
      </div>
    </div>

    <DesktopFrame
      src={capture("desktop-workbench")}
      width={620}
      height={388}
      style={{ position: "absolute", right: -32, top: 118, borderRadius: 18 }}
    />
    <Img
      src={asset("companions/xiaoyang.webp")}
      style={{
        position: "absolute",
        right: 36,
        bottom: 42,
        width: 82,
        height: 82,
        borderRadius: 22,
        border: `2px solid #FFFFFF`,
        boxShadow: "0 14px 32px rgba(17,18,20,0.22)",
      }}
    />
  </AbsoluteFill>
);
