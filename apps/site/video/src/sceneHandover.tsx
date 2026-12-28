import React from "react";
import { AbsoluteFill, Img, interpolate, useCurrentFrame } from "remotion";
import {
  DesktopFrame,
  FONT_BODY,
  FONT_DISPLAY,
  FONT_MONO,
  MangaPaperField,
  PALETTE,
  PhoneFrame,
  capture,
  easeInOutCubic,
  easeOutCubic,
  ramp,
} from "./kit";

// Act 2 (4.0s -> 14.5s, 648f @ 60fps): Seamless Desk-to-Phone Handover.
// - 0..235f: Close architectural inspection of real 2x Atmamis split ChatUI + Terminal.
// - 235..295f (on score.wav 8.0s downbeat): Desktop glides left, Paper-White Phone glides in right.
// - 295..385f: Phone transitions smoothly from multi-computer session hub -> clean Chat approval card.
// - 385..475f: Calm graphite touch ripple taps Option 1 ("严格校验 state 并拒绝旧令牌") — ZERO red popup!
// - 475..648f: Real post-approval mobile capture ("已完成") + quiet desktop sync badge.
export const SceneHandover: React.FC = () => {
  const f = useCurrentFrame();

  // Phase timings (relative to scene start at ~4.0s; 8.0s beat lands at f=240!)
  const splitT = easeInOutCubic(ramp(f, 215, 278));
  const navToChatT = easeInOutCubic(ramp(f, 325, 365));
  const tapApproach = easeOutCubic(ramp(f, 400, 442));
  const tapClick = ramp(f, 446, 466);
  const approvedT = easeOutCubic(ramp(f, 468, 496));

  // Desktop placement: starts centered large -> glides left smoothly on the 8s beat
  const desktopX = interpolate(splitT, [0, 1], [0, -252]);
  const desktopY = interpolate(splitT, [0, 1], [0, 26]);
  const desktopScale = interpolate(splitT, [0, 1], [1, 0.85]);

  // Subtle macro-pan inside 2880x1800 desktop during first 3.5s (pure 2x detail, zero upscaling!)
  const deskImgZoom = interpolate(f, [0, 200, 270], [1.0, 1.07, 1.0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const deskImgShiftX = interpolate(f, [0, 200, 270], [0, -18, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // Phone enters smoothly from right right on the 8s musical hit
  const phoneX = interpolate(splitT, [0, 1], [540, 0]);
  const phoneOpacity = interpolate(splitT, [0, 0.35, 1], [0, 0.9, 1]);

  // Caption crossfade from Desk Split -> Seamless Phone Handover
  const caption2T = easeInOutCubic(ramp(f, 225, 262));

  // Touch ripple coordinates on the 346x750 inner phone screen (aligned right over Option 1 button!)
  const touchX = interpolate(tapApproach, [0, 1], [235, 168]);
  const touchY = interpolate(tapApproach, [0, 1], [635, 535]);
  const touchVisible = f >= 398 && f <= 488;
  const rippleRadius = interpolate(tapClick, [0, 1], [12, 46]);
  const rippleAlpha = f >= 446 ? interpolate(tapClick, [0, 0.25, 1], [0.7, 0.55, 0]) : 0;

  return (
    <AbsoluteFill>
      <MangaPaperField skyOpacity={0.34} chapter="02 / SEAMLESS PHONE HANDOVER" />

      {/* Top Editorial Caption (switches cleanly on 8s beat) */}
      <div style={{ position: "absolute", left: 88, top: 52, width: 1460 }}>
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 10,
            fontFamily: FONT_MONO,
            fontSize: 15,
            fontWeight: 700,
            letterSpacing: "0.14em",
            color: PALETTE.ink3,
            marginBottom: 8,
          }}
        >
          <span style={{ width: 22, height: 1.5, background: PALETTE.ink2 }} />
          {f < 244 ? "SPLIT CHAT & LIVE PTY" : "PAPER-WHITE MOBILE · ZERO CONTEXT LOSS"}
        </div>

        <div style={{ position: "relative", height: 96 }}>
          <div
            style={{
              position: "absolute",
              inset: 0,
              opacity: 1 - caption2T,
              transform: `translateY(${-caption2T * 14}px)`,
            }}
          >
            <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 780, fontSize: 44, letterSpacing: "-0.03em", color: PALETTE.ink }}>
              对话、结构化确认与原生终端同屏联动
            </div>
            <div style={{ marginTop: 6, fontFamily: FONT_BODY, fontSize: 21, color: PALETTE.ink2 }}>
              MacBook 与 Linux 工作站的任务一目了然，随时查看每一步改动与终端输出。
            </div>
          </div>

          <div
            style={{
              position: "absolute",
              inset: 0,
              opacity: caption2T,
              transform: `translateY(${(1 - caption2T) * 16}px)`,
            }}
          >
            <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 780, fontSize: 44, letterSpacing: "-0.03em", color: PALETTE.ink }}>
              离开电脑，进度不停。手机随时接手同一条会话。
            </div>
            <div style={{ marginTop: 6, fontFamily: FONT_BODY, fontSize: 21, color: PALETTE.ink2 }}>
              Paper-White 移动端与桌面端实时同频：轻点确认策略，电脑端无感续跑。
            </div>
          </div>
        </div>
      </div>

      {/* Main Side-by-Side Stage */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          top: 174,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {/* Real 2x Atmamis Desktop Window (exact 2976x1952 aspect = 1.5246) */}
        <DesktopFrame
          src={capture("desktop-workbench")}
          width={1258}
          height={825}
          style={{
            transform: `translate3d(${desktopX}px, ${desktopY}px, 0) scale(${desktopScale})`,
            transformOrigin: "center center",
          }}
          imgStyle={{
            transform: `scale(${deskImgZoom}) translateX(${deskImgShiftX}px)`,
            transformOrigin: "48% 58%",
          }}
        >
          {/* Quiet sync confirmation toast overlay on desktop after phone tap */}
          {approvedT > 0.01 ? (
            <div
              style={{
                position: "absolute",
                right: 26,
                bottom: 52,
                padding: "13px 20px",
                borderRadius: 14,
                background: "rgba(17, 18, 20, 0.92)",
                color: "#F5F6F9",
                display: "inline-flex",
                alignItems: "center",
                gap: 12,
                fontFamily: FONT_MONO,
                fontSize: 16,
                fontWeight: 700,
                boxShadow: "0 18px 40px rgba(0,0,0,0.32)",
                opacity: approvedT,
                transform: `translateY(${(1 - approvedT) * 16}px)`,
              }}
            >
              <span style={{ width: 9, height: 9, borderRadius: "50%", background: PALETTE.okBright }} />
              已由手机端确认 · 严格校验 state · 继续执行中
            </div>
          ) : null}
        </DesktopFrame>

        {/* Real 3x Paper-White Smartphone Chassis */}
        <div
          style={{
            position: "absolute",
            right: 118,
            top: 46,
            opacity: phoneOpacity,
            transform: `translate3d(${phoneX}px, 0, 0)`,
          }}
        >
          <PhoneFrame width={376} height={810}>
            {/* Screen 1: Multi-computer session list (slides left cleanly) */}
            <Img
              src={capture("mobile-workspace")}
              style={{
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                objectFit: "cover",
                transform: `translateX(${-navToChatT * 28}%)`,
                opacity: 1 - navToChatT * 0.4,
              }}
            />

            {/* Screen 2: Clean Paper-White approval card (slides in from right) */}
            <Img
              src={capture("mobile-handover")}
              style={{
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                objectFit: "cover",
                transform: `translateX(${(1 - navToChatT) * 100}%)`,
                opacity: navToChatT > 0.01 ? 1 - approvedT : 0,
              }}
            />

            {/* Screen 3: Real post-approval confirmed mobile screen ("已完成") */}
            <Img
              src={capture("mobile-handover-done")}
              style={{
                position: "absolute",
                inset: 0,
                width: "100%",
                height: "100%",
                objectFit: "cover",
                opacity: approvedT,
              }}
            />

            {/* Clean minimalist touch tap indicator (NO red popup!) */}
            {touchVisible ? (
              <>
                <div
                  style={{
                    position: "absolute",
                    left: touchX - 18,
                    top: touchY - 18,
                    width: 36,
                    height: 36,
                    borderRadius: "50%",
                    background: "rgba(17, 18, 20, 0.22)",
                    border: "2px solid rgba(17, 18, 20, 0.65)",
                    transform: `scale(${f >= 446 && f <= 462 ? 0.82 : 1})`,
                    pointerEvents: "none",
                  }}
                />
                {rippleAlpha > 0.01 ? (
                  <div
                    style={{
                      position: "absolute",
                      left: touchX - rippleRadius,
                      top: touchY - rippleRadius,
                      width: rippleRadius * 2,
                      height: rippleRadius * 2,
                      borderRadius: "50%",
                      border: `2.5px solid ${PALETTE.ok}`,
                      opacity: rippleAlpha,
                      pointerEvents: "none",
                    }}
                  />
                ) : null}
              </>
            ) : null}
          </PhoneFrame>

          {/* Subtle bottom label under phone */}
          <div
            style={{
              marginTop: 14,
              textAlign: "center",
              fontFamily: FONT_MONO,
              fontSize: 14,
              fontWeight: 700,
              letterSpacing: "0.08em",
              color: PALETTE.ink2,
            }}
          >
            {approvedT > 0.5 ? "✓ 已放行 · 加密直连 11ms" : "PAPER-WHITE · ANDROID / iOS / HARMONYOS"}
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};
