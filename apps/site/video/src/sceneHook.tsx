import React from "react";
import { AbsoluteFill, interpolate, useCurrentFrame } from "remotion";
import {
  BrandMark,
  DesktopFrame,
  FONT_DISPLAY,
  FONT_MONO,
  MangaPaperField,
  PALETTE,
  VendorIcon,
  capture,
  easeOutCubic,
  ramp,
  useIn,
} from "./kit";

// Act 1 (0.0s -> 4.3s, 258f @ 60fps): Immediate Frame-0 visual comprehension.
// Zero blank intro: official sheep emblem + bold manga-paper editorial opener
// straight into the full-bleed real 2x Atmamis multi-computer split workbench.
export const SceneHook: React.FC = () => {
  const f = useCurrentFrame();

  // Frame 0 already shows crisp brand + headline; workbench rises smoothly from f=0..44.
  const settle = easeOutCubic(ramp(f, 0, 44));
  const titleY = interpolate(settle, [0, 1], [14, 0]);
  const deckY = interpolate(settle, [0, 1], [58, 0]);
  const deckRotX = interpolate(settle, [0, 1], [5.5, 0]);
  const deckScale = interpolate(f, [0, 258], [0.975, 1.018], { extrapolateRight: "clamp" });

  const pills = [
    { v: "claude-code", host: "MacBook Pro", role: "Claude Code · 分屏对话", at: 8 },
    { v: "codex", host: "Linux Work", role: "Codex · 原生 PTY 终端", at: 18 },
    { v: "gemini", host: "Home Mac", role: "Gemini · 并行巡检", at: 28 },
  ];

  return (
    <AbsoluteFill>
      <MangaPaperField skyOpacity={0.46} chapter="01 / MULTI-COMPUTER WORKBENCH" />

      {/* Top Editorial Header (readable from Frame 0!) */}
      <div
        style={{
          position: "absolute",
          left: 84,
          right: 84,
          top: 48,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          transform: `translateY(${titleY}px)`,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 22 }}>
          <BrandMark size={52} />
          <div style={{ width: 1.5, height: 32, background: PALETTE.paperLineStrong }} />
          <div
            style={{
              fontFamily: FONT_DISPLAY,
              fontWeight: 780,
              fontSize: 38,
              letterSpacing: "-0.028em",
              color: PALETTE.ink,
            }}
          >
            所有电脑上的 AI 编程助手，尽在一处从容掌控。
          </div>
        </div>
      </div>

      {/* Subtle connected host status pills right under header */}
      <div
        style={{
          position: "absolute",
          left: 84,
          top: 122,
          display: "flex",
          gap: 14,
        }}
      >
        {pills.map((p) => {
          const k = useIn(p.at, 18);
          return (
            <div
              key={p.host}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 10,
                padding: "8px 16px 8px 10px",
                borderRadius: 999,
                background: PALETTE.paperCard,
                border: `1px solid ${PALETTE.paperLineStrong}`,
                boxShadow: "0 10px 24px -14px rgba(17,18,20,0.18)",
                opacity: k,
                transform: `translateY(${(1 - k) * 14}px)`,
              }}
            >
              <VendorIcon name={p.v} size={26} />
              <span style={{ fontFamily: FONT_DISPLAY, fontWeight: 720, fontSize: 17, color: PALETTE.ink }}>
                {p.host}
              </span>
              <span style={{ fontFamily: FONT_MONO, fontSize: 14, color: PALETTE.ink2 }}>{p.role}</span>
            </div>
          );
        })}

        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 8,
            padding: "8px 16px",
            borderRadius: 999,
            background: PALETTE.ink,
            color: PALETTE.inkLight,
            fontFamily: FONT_MONO,
            fontWeight: 700,
            fontSize: 14,
            opacity: useIn(38, 18),
          }}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: PALETTE.okBright,
            }}
          />
          加密直连 · 端到端加密
        </div>
      </div>

      {/* Full-Bleed Real 2x (2880x1800) Atmamis Split Workbench */}
      <div
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          top: 192,
          display: "flex",
          justifyContent: "center",
          perspective: 1800,
        }}
      >
        <DesktopFrame
          src={capture("desktop-workbench")}
          width={1304}
          height={855}
          style={{
            transform: `translateY(${deckY}px) rotateX(${deckRotX}deg) scale(${deckScale})`,
            transformOrigin: "center top",
          }}
        />
      </div>
    </AbsoluteFill>
  );
};
