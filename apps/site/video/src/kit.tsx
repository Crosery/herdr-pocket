import React from "react";
import { AbsoluteFill, Img, interpolate, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { loadFont } from "@remotion/fonts";

// Self-hosted monospace subset matching the website.
for (const [family, file, weight] of [
  ["Maple Mono", "maple-mono-400", "400"],
  ["Maple Mono", "maple-mono-700", "700"],
] as const) {
  loadFont({ family, url: staticFile(`fonts/${file}.woff2`), weight });
}

export const PALETTE = {
  paper: "#F6F5F1",
  paperCard: "rgba(255, 255, 255, 0.88)",
  paperSolid: "#FDFCFA",
  paperLine: "rgba(17, 18, 20, 0.11)",
  paperLineStrong: "rgba(17, 18, 20, 0.18)",
  obsidian: "#0A0C10",
  obsidianCard: "rgba(18, 21, 28, 0.88)",
  obsidianLine: "rgba(255, 255, 255, 0.12)",
  ink: "#111214",
  ink2: "#4B505B",
  ink3: "#7C8390",
  inkLight: "#F5F6F9",
  inkLight2: "#9EA6B6",
  inkLight3: "#666E7E",
  ok: "#059669",
  okBright: "#34D399",
  accentSoft: "rgba(124, 92, 191, 0.12)",
  accentInk: "#5B3EA6",
  termBg: "#0D1017",
};

export const FONT_DISPLAY =
  '-apple-system, BlinkMacSystemFont, "SF Pro Display", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", system-ui, sans-serif';
export const FONT_BODY =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "HarmonyOS Sans SC", "Noto Sans SC", system-ui, sans-serif';
export const FONT_MONO = '"Maple Mono", ui-monospace, "SF Mono", Menlo, monospace';

export const asset = (p: string) => staticFile(`assets/${p}`);
export const capture = (name: string) => staticFile(`assets/captures/${name}.png`);

export const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
export const ramp = (f: number, a: number, b: number) => clamp01((f - a) / Math.max(1, b - a));
export const easeOutCubic = (k: number) => 1 - Math.pow(1 - clamp01(k), 3);
export const easeInOutCubic = (k: number) => {
  const t = clamp01(k);
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
};

export function useIn(delay = 0, damping = 18, mass = 0.8): number {
  const f = useCurrentFrame();
  const { fps } = useVideoConfig();
  return spring({ frame: Math.max(0, f - delay), fps, config: { damping, mass } });
}

export const typed = (text: string, f: number, start: number, cps = 28, fps = 60) => {
  const chars = Array.from(text);
  const n = Math.max(0, Math.min(chars.length, Math.floor(((f - start) / fps) * cps)));
  return chars.slice(0, n).join("");
};

/** Luminous Japanese manga-paper sky + subtle drafting dot tone + corner marks. */
export const MangaPaperField: React.FC<{
  skyOpacity?: number;
  chapter?: string;
  showSky?: boolean;
}> = ({ skyOpacity = 0.42, chapter, showSky = true }) => {
  const f = useCurrentFrame();
  const panX = Math.sin(f * 0.008) * 18;
  const panY = -f * 0.06;

  return (
    <AbsoluteFill style={{ background: PALETTE.paper, overflow: "hidden" }}>
      {showSky ? (
        <Img
          src={asset("ink/manga-sky-bg.webp")}
          style={{
            position: "absolute",
            left: -36,
            top: -36,
            width: 1992,
            height: 1152,
            objectFit: "cover",
            objectPosition: "center bottom",
            opacity: skyOpacity,
            transform: `translate3d(${panX}px, ${Math.max(-32, panY)}px, 0) scale(1.02)`,
          }}
        />
      ) : null}

      {/* Soft paper readability veil */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          background:
            "radial-gradient(ellipse 92% 76% at 50% 34%, rgba(246,245,241,0.72) 0%, rgba(246,245,241,0.34) 68%, rgba(246,245,241,0.78) 100%)",
        }}
      />

      {/* Japanese manga halftone dot screen */}
      <div
        style={{
          position: "absolute",
          inset: -24,
          backgroundImage: "radial-gradient(circle, rgba(17,18,20,0.06) 1px, transparent 1.15px)",
          backgroundSize: "16px 16px",
          opacity: 0.72,
        }}
      />

      {/* Architectural hairline light rails */}
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0, opacity: 0.42 }}>
        <path d="M -40 164 Q 560 92 1140 184 T 1980 128" fill="none" stroke="rgba(17,18,20,0.12)" strokeWidth={1.1} />
        <path d="M -40 946 Q 680 1012 1300 904 T 1980 936" fill="none" stroke="rgba(17,18,20,0.12)" strokeWidth={1.1} />
        <line x1={960} y1={0} x2={960} y2={1080} stroke="rgba(17,18,20,0.08)" strokeWidth={1} strokeDasharray="4 14" />
      </svg>

      {/* Corner registration crosshairs */}
      {[
        { left: 44, top: 38, bt: true, bl: true },
        { right: 44, top: 38, bt: true, br: true },
        { left: 44, bottom: 38, bb: true, bl: true },
        { right: 44, bottom: 38, bb: true, br: true },
      ].map((c, idx) => (
        <span
          key={idx}
          style={{
            position: "absolute",
            left: c.left,
            right: c.right,
            top: c.top,
            bottom: c.bottom,
            width: 16,
            height: 16,
            borderTop: c.bt ? "1.5px solid rgba(17,18,20,0.28)" : undefined,
            borderBottom: c.bb ? "1.5px solid rgba(17,18,20,0.28)" : undefined,
            borderLeft: c.bl ? "1.5px solid rgba(17,18,20,0.28)" : undefined,
            borderRight: c.br ? "1.5px solid rgba(17,18,20,0.28)" : undefined,
          }}
        />
      ))}

      {chapter ? (
        <div
          style={{
            position: "absolute",
            right: 76,
            top: 44,
            fontFamily: FONT_MONO,
            fontSize: 16,
            fontWeight: 700,
            letterSpacing: "0.14em",
            color: PALETTE.ink3,
          }}
        >
          {chapter}
        </div>
      ) : null}
    </AbsoluteFill>
  );
};

/** Deep carbon obsidian blueprint backdrop for Act 4 contrast. */
export const ObsidianField: React.FC<{ chapter?: string }> = ({ chapter }) => {
  const f = useCurrentFrame();
  const driftX = Math.sin(f * 0.01) * 76;
  const driftY = Math.cos(f * 0.008) * 42;
  return (
    <AbsoluteFill style={{ background: PALETTE.obsidian, overflow: "hidden" }}>
      <div
        style={{
          position: "absolute",
          inset: -72,
          backgroundImage:
            "linear-gradient(to right, rgba(255,255,255,0.042) 1px, transparent 1px), linear-gradient(to bottom, rgba(255,255,255,0.042) 1px, transparent 1px)",
          backgroundSize: "72px 72px",
          transform: `translate3d(${(-f * 0.25) % 72}px, 0, 0)`,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: 1080 + driftX - 540,
          top: 220 + driftY - 380,
          width: 1080,
          height: 760,
          borderRadius: "50%",
          background: "radial-gradient(circle, rgba(235,240,252,0.075) 0%, transparent 68%)",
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
          background: "radial-gradient(circle, rgba(167,139,250,0.085) 0%, transparent 70%)",
        }}
      />
      <svg width={1920} height={1080} style={{ position: "absolute", inset: 0, opacity: 0.52 }}>
        <path d="M -40 160 Q 560 70 1120 190 T 1980 120" fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth={1.1} />
        <path d="M -40 930 Q 640 1010 1260 880 T 1980 920" fill="none" stroke="rgba(255,255,255,0.12)" strokeWidth={1.1} />
      </svg>
      {chapter ? (
        <div
          style={{
            position: "absolute",
            right: 76,
            top: 44,
            fontFamily: FONT_MONO,
            fontSize: 16,
            fontWeight: 700,
            letterSpacing: "0.14em",
            color: PALETTE.inkLight3,
          }}
        >
          {chapter}
        </div>
      ) : null}
    </AbsoluteFill>
  );
};

export const BrandMark: React.FC<{ size?: number; dark?: boolean; label?: boolean }> = ({
  size = 44,
  dark = false,
  label = true,
}) => (
  <div style={{ display: "inline-flex", alignItems: "center", gap: 14 }}>
    <div
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.27),
        background: dark ? "rgba(255,255,255,0.08)" : "#FDFCFA",
        border: `1px solid ${dark ? PALETTE.obsidianLine : PALETTE.paperLineStrong}`,
        boxShadow: dark ? "0 12px 28px rgba(0,0,0,0.4)" : "0 8px 20px -10px rgba(17,18,20,0.22)",
        display: "grid",
        placeItems: "center",
        padding: Math.round(size * 0.08),
      }}
    >
      <Img
        src={asset("brand/logo-mark-512.webp")}
        style={{ width: "100%", height: "100%", objectFit: "contain" }}
      />
    </div>
    {label ? (
      <span
        style={{
          fontFamily: FONT_DISPLAY,
          fontWeight: 780,
          fontSize: Math.round(size * 0.66),
          letterSpacing: "-0.03em",
          color: dark ? PALETTE.inkLight : PALETTE.ink,
        }}
      >
        Atmamis
      </span>
    ) : null}
  </div>
);

/** Crisp hardware-grade desktop window framing a 2x Retina capture (zero upscaling artifacts). */
export const DesktopFrame: React.FC<{
  src: string;
  width: number;
  height: number;
  style?: React.CSSProperties;
  imgStyle?: React.CSSProperties;
  children?: React.ReactNode;
}> = ({ src, width, height, style, imgStyle, children }) => (
  <div
    style={{
      position: "relative",
      width,
      height,
      borderRadius: 22,
      background: "#FFFFFF",
      border: `1px solid ${PALETTE.paperLineStrong}`,
      boxShadow:
        "0 2px 6px rgba(17,18,20,0.06), 0 42px 96px -34px rgba(17,18,20,0.32), inset 0 1px 0 rgba(255,255,255,0.92)",
      overflow: "hidden",
      ...style,
    }}
  >
    <Img
      src={src}
      style={{
        width: "100%",
        height: "100%",
        objectFit: "contain",
        background: "#FFFFFF",
        display: "block",
        ...imgStyle,
      }}
    />
    {children}
  </div>
);

/** Sleek architectural Paper-White smartphone chassis for 3x real mobile captures. */
export const PhoneFrame: React.FC<{
  width?: number;
  height?: number;
  style?: React.CSSProperties;
  children: React.ReactNode;
}> = ({ width = 368, height = 772, style, children }) => (
  <div
    style={{
      position: "relative",
      width,
      height,
      padding: 11,
      borderRadius: 52,
      background: "linear-gradient(155deg, #2D313B 0%, #151820 52%, #0B0D11 100%)",
      boxShadow:
        "inset 0 0 0 1.5px rgba(255,255,255,0.16), 0 46px 96px -30px rgba(17,18,20,0.48)",
      ...style,
    }}
  >
    <div
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        borderRadius: 42,
        overflow: "hidden",
        background: "#FFFFFF",
      }}
    >
      {children}
    </div>
  </div>
);

export const EditorialBanner: React.FC<{
  eyebrow: string;
  headline: string;
  sub?: string;
  dark?: boolean;
  delay?: number;
  instant?: boolean;
  style?: React.CSSProperties;
}> = ({ eyebrow, headline, sub, dark = false, delay = 0, instant = false, style }) => {
  const f = useCurrentFrame();
  const inMain = useIn(delay, 18);
  const inSub = useIn(delay + 10, 18);
  const k = instant ? 1 : inMain;
  const kSub = instant ? interpolate(f, [0, 18], [0.85, 1], { extrapolateRight: "clamp" }) : inSub;
  const fg = dark ? PALETTE.inkLight : PALETTE.ink;
  const muted = dark ? PALETTE.inkLight2 : PALETTE.ink2;
  const dim = dark ? PALETTE.inkLight3 : PALETTE.ink3;

  return (
    <div style={style}>
      <div
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: 10,
          fontFamily: FONT_MONO,
          fontSize: 15,
          fontWeight: 700,
          letterSpacing: "0.14em",
          textTransform: "uppercase",
          color: dim,
          marginBottom: 10,
          opacity: k,
          transform: `translateY(${(1 - k) * 12}px)`,
        }}
      >
        <span style={{ width: 22, height: 1.5, background: muted }} />
        {eyebrow}
      </div>
      <div
        style={{
          fontFamily: FONT_DISPLAY,
          fontWeight: 780,
          fontSize: 48,
          lineHeight: 1.12,
          letterSpacing: "-0.03em",
          color: fg,
          opacity: k,
          transform: `translateY(${(1 - k) * 20}px)`,
        }}
      >
        {headline}
      </div>
      {sub ? (
        <div
          style={{
            marginTop: 10,
            fontFamily: FONT_BODY,
            fontSize: 22,
            fontWeight: 500,
            color: muted,
            opacity: kSub,
            transform: `translateY(${(1 - kSub) * 12}px)`,
          }}
        >
          {sub}
        </div>
      ) : null}
    </div>
  );
};

export const VendorIcon: React.FC<{ name: string; size?: number }> = ({ name, size = 34 }) => (
  <Img src={asset(`vendors/${name}.webp`)} style={{ width: size, height: size, borderRadius: 9 }} />
);
