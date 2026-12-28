import React from "react";
import { AbsoluteFill, Img, interpolate, useCurrentFrame } from "remotion";
import {
  FONT_BODY,
  FONT_DISPLAY,
  FONT_MONO,
  MangaPaperField,
  PALETTE,
  asset,
  useIn,
} from "./kit";

// Act 5 (34.0s -> 40.0s, 360f @ 60fps): Heroic Editorial Finale.
// Luminous manga-paper sky + official Atmamis sheep emblem + crisp Atmamis wordmark
// + atma CLI + calm breathing resolve synchronized with score.wav final cadence.
export const SceneFinale: React.FC = () => {
  const f = useCurrentFrame();
  const markIn = useIn(6, 16, 0.85);
  const wordIn = useIn(22, 18);
  const tagIn = useIn(40, 18);
  const metaIn = useIn(60, 18);

  const breathe = Math.sin(f * 0.032) * 3.5;
  const ringScale = interpolate(markIn, [0, 1], [0.84, 1]);

  return (
    <AbsoluteFill>
      <MangaPaperField skyOpacity={0.56} />

      <AbsoluteFill
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 24,
        }}
      >
        {/* Official Sheep Emblem Medallion */}
        <div
          style={{
            width: 196,
            height: 196,
            borderRadius: 48,
            background: "#FDFCFA",
            border: `1.5px solid ${PALETTE.paperLineStrong}`,
            boxShadow:
              "0 2px 8px rgba(17,18,20,0.06), 0 36px 80px -28px rgba(17,18,20,0.24), inset 0 2px 0 rgba(255,255,255,0.95)",
            display: "grid",
            placeItems: "center",
            padding: 18,
            opacity: markIn,
            transform: `translateY(${(1 - markIn) * 28 + breathe}px) scale(${ringScale})`,
          }}
        >
          <Img
            src={asset("brand/logo-mark-512.webp")}
            style={{ width: "100%", height: "100%", objectFit: "contain" }}
          />
        </div>

        {/* Crisp Editorial Wordmark */}
        <div
          style={{
            fontFamily: FONT_DISPLAY,
            fontWeight: 800,
            fontSize: 94,
            lineHeight: 1,
            letterSpacing: "-0.042em",
            color: PALETTE.ink,
            opacity: wordIn,
            transform: `translateY(${(1 - wordIn) * 22}px)`,
          }}
        >
          Atmamis
        </div>

        {/* Tagline */}
        <div
          style={{
            fontFamily: FONT_BODY,
            fontWeight: 560,
            fontSize: 30,
            color: PALETTE.ink2,
            letterSpacing: "-0.012em",
            opacity: tagIn,
            transform: `translateY(${(1 - tagIn) * 16}px)`,
          }}
        >
          所有电脑上的 AI 编程助手，尽在一处从容掌控。
        </div>

        {/* Clean CLI + Platform Metadata Pill Row */}
        <div
          style={{
            marginTop: 18,
            display: "inline-flex",
            alignItems: "center",
            gap: 14,
            opacity: metaIn,
            transform: `translateY(${(1 - metaIn) * 14}px)`,
          }}
        >
          <span
            style={{
              padding: "12px 24px",
              borderRadius: 999,
              background: PALETTE.ink,
              color: PALETTE.inkLight,
              fontFamily: FONT_MONO,
              fontWeight: 700,
              fontSize: 21,
              boxShadow: "0 16px 36px -14px rgba(17,18,20,0.42)",
            }}
          >
            $ atma
          </span>
          <span
            style={{
              padding: "12px 24px",
              borderRadius: 999,
              background: PALETTE.paperCard,
              border: `1px solid ${PALETTE.paperLineStrong}`,
              fontFamily: FONT_MONO,
              fontWeight: 700,
              fontSize: 18,
              color: PALETTE.ink2,
            }}
          >
            macOS · Windows · Linux · Android · iOS · HarmonyOS NEXT
          </span>
        </div>

        <div
          style={{
            marginTop: 8,
            fontFamily: FONT_MONO,
            fontSize: 15,
            fontWeight: 700,
            letterSpacing: "0.14em",
            color: PALETTE.ink3,
            opacity: metaIn,
          }}
        >
          SELF-HOSTED · ENCRYPTED DIRECT · E2EE · AGPL-3.0
        </div>
      </AbsoluteFill>
    </AbsoluteFill>
  );
};
