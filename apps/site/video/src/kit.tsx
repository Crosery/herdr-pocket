import React from "react";
import { AbsoluteFill, Img, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { loadFont } from "@remotion/fonts";

// Self-hosted monospace subset matching the website.
for (const [family, file, weight] of [
  ["Maple Mono", "maple-mono-400", "400"],
  ["Maple Mono", "maple-mono-700", "700"],
] as const) {
  loadFont({ family, url: staticFile(`fonts/${file}.woff2`), weight });
}

export const PALETTE = {
  obsidian: "#090A0D",
  obsidianCard: "rgba(18, 20, 26, 0.86)",
  obsidianLine: "rgba(255, 255, 255, 0.11)",
  obsidianGrid: "rgba(255, 255, 255, 0.048)",
  alabaster: "#F6F5F1",
  alabasterCard: "rgba(255, 255, 255, 0.82)",
  alabasterLine: "rgba(17, 18, 20, 0.11)",
  alabasterGrid: "rgba(17, 18, 20, 0.05)",
  inkDark: "#111214",
  inkDark2: "#555A64",
  inkDark3: "#858B96",
  inkLight: "#F4F5F8",
  inkLight2: "#9BA2B2",
  inkLight3: "#646C7C",
  ok: "#059669",
  okBright: "#34D399",
  warn: "#D97706",
  warnBright: "#FBBF24",
  termBg: "#0D0F14",
};

export const FONT_DISPLAY =
  '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "Noto Sans SC", system-ui, sans-serif';
export const FONT_BODY =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Noto Sans SC", system-ui, sans-serif';
export const FONT_MONO = '"Maple Mono", ui-monospace, "SF Mono", Menlo, monospace';

export const asset = (p: string) => staticFile(`assets/${p}`);

export const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
export const ramp = (f: number, a: number, b: number) => clamp01((f - a) / (b - a));
export const easeOut = (k: number) => 1 - Math.pow(1 - clamp01(k), 3);

export function useIn(delay = 0, damping = 16, durationInFrames?: number): number {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({ frame: Math.max(0, f - delay), fps, config: { damping, mass: 0.78 }, durationInFrames });
}

export const typed = (text: string, f: number, start: number, cps = 22, fps = 30) => {
  const chars = Array.from(text);
  const n = Math.max(0, Math.min(chars.length, Math.floor(((f - start) / fps) * cps)));
  return chars.slice(0, n).join("");
};

/** Full-frame architectural drafting field with drifting silver/graphite light beam. */
export const ArchitecturalField: React.FC<{ dark?: boolean; index?: string }> = ({ dark = true, index }) => {
  const f = useCurrentFrame();
  const driftX = Math.sin(f * 0.015) * 90;
  const driftY = Math.cos(f * 0.012) * 50;
  const bg = dark ? PALETTE.obsidian : PALETTE.alabaster;
  const grid = dark ? PALETTE.obsidianGrid : PALETTE.alabasterGrid;
  const rail = dark ? "rgba(255,255,255,0.12)" : "rgba(17,18,20,0.1)";
  const glowA = dark ? "rgba(240,244,252,0.085)" : "rgba(17,18,20,0.055)";
  const glowB = dark ? "rgba(154,164,184,0.075)" : "rgba(110,118,134,0.065)";

  return (
    <AbsoluteFill style={{ background: bg, overflow: "hidden" }}>
      <div
        style={{
          position: "absolute",
          inset: -64,
          backgroundImage: `linear-gradient(to right, ${grid} 1px, transparent 1px), linear-gradient(to bottom, ${grid} 1px, transparent 1px)`,
          backgroundSize: "72px 72px",
          transform: `translate3d(${(-f * 0.35) % 72}px, 0, 0)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: 1020 + driftX - 540,
          top: 240 + driftY - 380,
          width: 1080,
          height: 760,
          borderRadius: "50%",
          background: `radial-gradient(circle, ${glowA} 0%, transparent 68%)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: 340 - driftX - 460,
          top: 820 - driftY - 340,
          width: 920,
          height: 680,
          borderRadius: "50%",
          background: `radial-gradient(circle, ${glowB} 0%, transparent 70%)`,
        }}
      />
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0, opacity: 0.8 }}>
        <path d="M -40 160 Q 560 70 1120 190 T 1980 120" fill="none" stroke={rail} strokeWidth={1.2} />
        <path d="M -40 930 Q 640 1010 1260 880 T 1980 920" fill="none" stroke={rail} strokeWidth={1.2} />
        <line x1={960} y1={0} x2={960} y2={1080} stroke={rail} strokeWidth={1} strokeDasharray="4 14" />
      </svg>
      {index ? (
        <div
          style={{
            position: "absolute",
            right: 76,
            top: 52,
            fontFamily: FONT_MONO,
            fontSize: 18,
            fontWeight: 700,
            letterSpacing: "0.14em",
            color: dark ? PALETTE.inkLight3 : PALETTE.inkDark3,
          }}
        >
          {index}
        </div>
      ) : null}
    </AbsoluteFill>
  );
};

/** True alpha-transparent monochrome Japanese ink Xiaoyang artwork (zero box edges in any stacking context). */
export const InkIllustration: React.FC<{
  name: string;
  size: number;
  dark?: boolean;
  style?: React.CSSProperties;
}> = ({ name, size, dark = true, style }) => (
  <Img
    src={asset(`ink/${name}.webp`)}
    style={{
      width: size,
      height: size,
      objectFit: "contain",
      filter: dark ? "invert(1) brightness(1.06)" : "none",
      ...style,
    }}
  />
);

export const EditorialTitle: React.FC<{
  eyebrow: string;
  zh: string;
  en: string;
  dark?: boolean;
  size?: number;
  delay?: number;
  style?: React.CSSProperties;
}> = ({ eyebrow, zh, en, dark = true, size = 62, delay = 0, style }) => {
  const k0 = useIn(delay, 16);
  const k1 = useIn(delay + 6, 16);
  const k2 = useIn(delay + 12, 16);
  const fg = dark ? PALETTE.inkLight : PALETTE.inkDark;
  const muted = dark ? PALETTE.inkLight2 : PALETTE.inkDark2;
  const dim = dark ? PALETTE.inkLight3 : PALETTE.inkDark3;

  return (
    <div style={style}>
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 12,
          fontFamily: FONT_MONO,
          fontWeight: 700,
          fontSize: 19,
          letterSpacing: "0.14em",
          textTransform: "uppercase",
          color: dim,
          marginBottom: 16,
          opacity: k0,
          transform: `translateY(${(1 - k0) * 16}px)`,
        }}
      >
        <span style={{ width: 24, height: 1.5, background: muted }} />
        {eyebrow}
      </div>
      <div
        style={{
          fontFamily: FONT_DISPLAY,
          fontWeight: 780,
          fontSize: size,
          lineHeight: 1.12,
          letterSpacing: "-0.03em",
          color: fg,
          whiteSpace: "pre-line",
          opacity: k1,
          transform: `translateY(${(1 - k1) * 32}px)`,
        }}
      >
        {zh}
      </div>
      <div
        style={{
          marginTop: 14,
          fontFamily: FONT_BODY,
          fontWeight: 500,
          fontSize: Math.round(size * 0.42),
          lineHeight: 1.45,
          color: muted,
          whiteSpace: "pre-line",
          opacity: k2,
          transform: `translateY(${(1 - k2) * 20}px)`,
        }}
      >
        {en}
      </div>
    </div>
  );
};

export const VendorIcon: React.FC<{ name: string; size?: number }> = ({ name, size = 34 }) => (
  <Img src={asset(`vendors/${name}.webp`)} style={{ width: size, height: size, borderRadius: 9 }} />
);

export const StatusDot: React.FC<{ warn?: boolean; dark?: boolean; size?: number }> = ({
  warn = false,
  dark = true,
  size = 11,
}) => (
  <span
    style={{
      display: "inline-block",
      width: size,
      height: size,
      borderRadius: "50%",
      flex: "none",
      background: warn ? (dark ? PALETTE.warnBright : PALETTE.warn) : dark ? PALETTE.okBright : PALETTE.ok,
    }}
  />
);
