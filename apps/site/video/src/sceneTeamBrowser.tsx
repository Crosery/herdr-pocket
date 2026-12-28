import React from "react";
import { AbsoluteFill, Img, interpolate, useCurrentFrame } from "remotion";
import {
  DesktopFrame,
  FONT_BODY,
  FONT_DISPLAY,
  FONT_MONO,
  MangaPaperField,
  PALETTE,
  asset,
  capture,
  easeInOutCubic,
  easeOutCubic,
  ramp,
  useIn,
} from "./kit";

// Act 3 (14.5s -> 24.5s, 618f @ 60fps):
// - Part 3A (0..300f): Xiaoyang & Collaborative Companion Team across machines.
// - Part 3B (300..618f): Space AI Browser (virtual cursor + calm one-click takeover)
//   paired with live Hardware Telemetry & Direct Remote Desktop inset.
export const SceneTeamBrowser: React.FC = () => {
  const f = useCurrentFrame();

  // Smooth horizontal crossfade/slide from Part 3A (Xiaoyang Team) -> Part 3B (AI Browser + Telemetry)
  const swapT = easeInOutCubic(ramp(f, 286, 326));
  const fB = Math.max(0, f - 300);
  const deskIn = useIn(6, 18);
  const teamIns = [
    useIn(18, 18),
    useIn(32, 18),
    useIn(46, 18),
    useIn(60, 18),
    useIn(74, 18),
  ];

  const team = [
    { img: "companions/xiaoyang.webp", name: "小羊", role: "总控巡检 · 语音随时问", status: "在线" },
    { img: "companions/fox-architect.webp", name: "架构狐", role: "方案对比 · 架构评审", status: "就绪" },
    { img: "companions/shiba-dev.webp", name: "研发柴", role: "多机并行编码实现", status: "运行中" },
    { img: "companions/kuro-cat.webp", name: "巡检猫", role: "回归测试 · 日志排查", status: "通过" },
    { img: "companions/panda-ops.webp", name: "发布熊", role: "产物校验 · 定时守望", status: "待命" },
  ];

  // Part 3B virtual AI cursor glide towards "一键人工接管" then calm human takeover state
  const curGlide = easeInOutCubic(ramp(fB, 34, 150));
  const cursorX = interpolate(curGlide, [0, 1], [760, 998]);
  const cursorY = interpolate(curGlide, [0, 1], [462, 162]);
  const humanTakeover = fB >= 172;
  const telIn = easeOutCubic(ramp(fB, 96, 152));

  return (
    <AbsoluteFill>
      <MangaPaperField
        skyOpacity={0.34}
        chapter={swapT < 0.5 ? "03 / XIAOYANG & COMPANION TEAM" : "03 / SPACE AI BROWSER & TELEMETRY"}
      />

      {/* ================= PART 3A: XIAOYANG & COLLABORATIVE TEAM ================= */}
      {swapT < 0.99 ? (
        <AbsoluteFill
          style={{
            opacity: 1 - swapT,
            transform: `translateX(${-swapT * 90}px)`,
          }}
        >
          <div style={{ position: "absolute", left: 88, top: 52, width: 1520 }}>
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
              XIAOYANG · COLLABORATIVE COMPANION TEAM
            </div>
            <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 780, fontSize: 44, letterSpacing: "-0.03em", color: PALETTE.ink }}>
              小羊与协同小队，替你盯紧每台电脑。
            </div>
            <div style={{ marginTop: 6, fontFamily: FONT_BODY, fontSize: 21, color: PALETTE.ink2 }}>
              一句话查清谁在等你确认、今日花销与构建进度；按分工协作巡检，不打扰你的专注。
            </div>
          </div>

          {/* Left: Real 2x Xiaoyang Live Assistant Capture (exact 2976x1952 ratio) */}
          <DesktopFrame
            src={capture("desktop-xiaoyang")}
            width={1138}
            height={746}
            style={{
              position: "absolute",
              left: 88,
              top: 216,
              opacity: deskIn,
              transform: `translateY(${(1 - deskIn) * 28}px)`,
            }}
          />

          {/* Right: Real Companion Crew Roster */}
          <div
            style={{
              position: "absolute",
              right: 88,
              top: 220,
              width: 520,
              height: 740,
              borderRadius: 24,
              background: PALETTE.paperCard,
              border: `1px solid ${PALETTE.paperLineStrong}`,
              boxShadow: "0 28px 64px -28px rgba(17,18,20,0.22)",
              padding: "24px 24px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  paddingBottom: 14,
                  borderBottom: `1px solid ${PALETTE.paperLine}`,
                  marginBottom: 14,
                }}
              >
                <span style={{ fontFamily: FONT_DISPLAY, fontWeight: 760, fontSize: 22, color: PALETTE.ink }}>
                  协同伴随小队
                </span>
                <span
                  style={{
                    fontFamily: FONT_MONO,
                    fontSize: 13,
                    fontWeight: 700,
                    color: PALETTE.ok,
                    padding: "4px 10px",
                    borderRadius: 999,
                    background: "rgba(5,150,105,0.09)",
                  }}
                >
                  5 位搭档就绪
                </span>
              </div>

              <div style={{ display: "grid", gap: 12 }}>
                {team.map((m, idx) => {
                  const k = teamIns[idx] ?? 1;
                  return (
                    <div
                      key={m.name}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 14,
                        padding: "11px 14px",
                        borderRadius: 16,
                        background: idx === 0 ? "#FFFFFF" : "rgba(17,18,20,0.03)",
                        border: `1px solid ${idx === 0 ? PALETTE.paperLineStrong : PALETTE.paperLine}`,
                        boxShadow: idx === 0 ? "0 10px 24px -14px rgba(17,18,20,0.16)" : "none",
                        opacity: k,
                        transform: `translateX(${(1 - k) * 30}px)`,
                      }}
                    >
                      <Img
                        src={asset(m.img)}
                        style={{
                          width: 60,
                          height: 60,
                          borderRadius: 16,
                          objectFit: "cover",
                          background: "#FFFFFF",
                          border: `1px solid ${PALETTE.paperLine}`,
                          flex: "none",
                        }}
                      />
                      <div style={{ flex: 1 }}>
                        <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 750, fontSize: 20, color: PALETTE.ink }}>
                          {m.name}
                        </div>
                        <div style={{ fontFamily: FONT_BODY, fontSize: 15, color: PALETTE.ink2, marginTop: 2 }}>
                          {m.role}
                        </div>
                      </div>
                      <span
                        style={{
                          fontFamily: FONT_MONO,
                          fontSize: 13,
                          fontWeight: 700,
                          color: idx === 2 || idx === 3 ? PALETTE.ok : PALETTE.ink2,
                        }}
                      >
                        {m.status}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div
              style={{
                padding: "12px 16px",
                borderRadius: 14,
                background: PALETTE.ink,
                color: PALETTE.inkLight,
                fontFamily: FONT_MONO,
                fontSize: 14,
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <span>定时巡检 · 实时语音通话</span>
              <span style={{ color: PALETTE.okBright }}>● 2/2 HOSTS</span>
            </div>
          </div>
        </AbsoluteFill>
      ) : null}

      {/* ================= PART 3B: SPACE AI BROWSER + HARDWARE TELEMETRY & REMOTE DESKTOP ================= */}
      {swapT > 0.01 ? (
        <AbsoluteFill
          style={{
            opacity: swapT,
            transform: `translateX(${(1 - swapT) * 90}px)`,
          }}
        >
          <div style={{ position: "absolute", left: 88, top: 52, width: 1560 }}>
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
              SPACE AI BROWSER · REMOTE DESKTOP &amp; TELEMETRY
            </div>
            <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 780, fontSize: 44, letterSpacing: "-0.03em", color: PALETTE.ink }}>
              空间 AI 浏览器与远程桌面，随时一键人工接管。
            </div>
            <div style={{ marginTop: 6, fontFamily: FONT_BODY, fontSize: 21, color: PALETTE.ink2 }}>
              虚拟光标操作全程透明可见；按需查看多机 CPU / GPU / 温度遥测，一键直连远程画面。
            </div>
          </div>

          {/* Real 2x Space AI Browser Window */}
          <DesktopFrame
            src={capture("desktop-browser")}
            width={1264}
            height={790}
            style={{
              position: "absolute",
              left: 88,
              top: 212,
            }}
          >
            {/* Animated smooth cursor & calm takeover pill */}
            <div
              style={{
                position: "absolute",
                left: cursorX,
                top: cursorY,
                display: "inline-flex",
                alignItems: "center",
                gap: 8,
                pointerEvents: "none",
              }}
            >
              <svg width={22} height={24} viewBox="0 0 20 22" fill="none">
                <path
                  d="M2 2L17 11L9.5 13L6.5 20L2 2Z"
                  fill={humanTakeover ? PALETTE.ok : PALETTE.ink}
                  stroke="#FFFFFF"
                  strokeWidth={2}
                />
              </svg>
              <span
                style={{
                  padding: "6px 14px",
                  borderRadius: 999,
                  background: humanTakeover ? PALETTE.ok : PALETTE.ink,
                  color: "#FFFFFF",
                  fontFamily: FONT_MONO,
                  fontSize: 13,
                  fontWeight: 700,
                  whiteSpace: "nowrap",
                  boxShadow: "0 10px 24px rgba(0,0,0,0.22)",
                }}
              >
                {humanTakeover ? "人工已接管 · AI 即时退让" : "AI 浏览器 · 自动核验中"}
              </span>
            </div>
          </DesktopFrame>

          {/* Elevated Hardware Telemetry & Remote Desktop Card (Real 2x crop) */}
          <div
            style={{
              position: "absolute",
              right: 76,
              bottom: 66,
              width: 630,
              borderRadius: 22,
              background: "#FFFFFF",
              border: `1.5px solid ${PALETTE.paperLineStrong}`,
              boxShadow: "0 36px 86px -26px rgba(17,18,20,0.38)",
              overflow: "hidden",
              opacity: telIn,
              transform: `translateY(${(1 - telIn) * 44}px)`,
            }}
          >
            <div
              style={{
                padding: "13px 18px",
                background: PALETTE.ink,
                color: PALETTE.inkLight,
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                fontFamily: FONT_MONO,
                fontSize: 14,
                fontWeight: 700,
              }}
            >
              <span>LIVE HARDWARE · 加密直连远程桌面</span>
              <span style={{ color: PALETTE.okBright }}>● 60 FPS · 0 B 中转</span>
            </div>
            <div style={{ width: 630, height: 344, overflow: "hidden", position: "relative", background: "#FFFFFF" }}>
              {/* Zoom directly onto the real 2x buildbox hardware telemetry gauges in desktop-telemetry.png */}
              <Img
                src={capture("desktop-telemetry")}
                style={{
                  width: 960,
                  height: 600,
                  objectFit: "cover",
                  transform: "translate(-258px, -206px)",
                }}
              />
            </div>
          </div>
        </AbsoluteFill>
      ) : null}
    </AbsoluteFill>
  );
};
