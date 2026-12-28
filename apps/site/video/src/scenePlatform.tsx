import React from "react";
import { AbsoluteFill, Img, useCurrentFrame } from "remotion";
import {
  EditorialBanner,
  FONT_BODY,
  FONT_DISPLAY,
  FONT_MONO,
  ObsidianField,
  PALETTE,
  PhoneFrame,
  VendorIcon,
  capture,
  typed,
  useIn,
} from "./kit";

// Act 4 (24.5s -> 34.0s, 588f @ 60fps): Private, Fast, Every Platform.
// High-contrast Deep Carbon Obsidian plane showcasing Encrypted Direct Link,
// Zero-Knowledge E2EE / Official OAuth, 30+ CLIs, all 6 platforms, and Paper-White Mobile Xiaoyang.
export const ScenePlatform: React.FC = () => {
  const f = useCurrentFrame();

  const pillars = [
    {
      num: "01",
      title: "加密直连 · 零中转延迟",
      stat: "11 ms · 0 B 中转",
      desc: "ChaCha20-Poly1305 加密通道，终端流与画面流自动优选低延迟直连路径。",
      at: 18,
    },
    {
      num: "02",
      title: "零知识 E2EE · 自托管 / OAuth",
      stat: "SHA-256 哈希令牌",
      desc: "自由选择自托管轻量中继或官方 OAuth 登录，密钥与会话归你所有。",
      at: 36,
    },
  ];

  const vendors: [string, string][] = [
    ["claude-code", "Claude Code"],
    ["codex", "Codex"],
    ["gemini", "Gemini CLI"],
    ["opencode", "OpenCode"],
    ["kimi", "Kimi"],
    ["qwen", "Qwen Code"],
    ["cursor", "Cursor"],
    ["deveco", "DevEco Code"],
    ["shell", "Native PTY"],
  ];

  const platforms = ["macOS", "Windows", "Linux", "Android", "iOS", "HarmonyOS NEXT"];
  const cliTyped = typed("atma pair  # 兼容 hrp pair · 扫码或 10 分钟一次性配对码", f, 120, 34, 60);

  return (
    <AbsoluteFill>
      <ObsidianField chapter="04 / PRIVATE · FAST · EVERY PLATFORM" />

      <EditorialBanner
        eyebrow="ENCRYPTED DIRECT · ZERO-KNOWLEDGE E2EE"
        headline="私密、极速、全平台统一"
        sub="自托管中继与官方 OAuth 自由切换，覆盖六大系统与 30+ 主流编程 CLI。"
        dark
        delay={4}
        style={{ position: "absolute", left: 96, top: 62, width: 1260 }}
      />

      {/* Left architectural proof stack */}
      <div
        style={{
          position: "absolute",
          left: 96,
          top: 256,
          width: 1210,
          display: "grid",
          gap: 20,
        }}
      >
        {/* Top 2 security & direct-link cards */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 20 }}>
          {pillars.map((p) => {
            const k = useIn(p.at, 18);
            return (
              <div
                key={p.num}
                style={{
                  padding: "26px 28px",
                  borderRadius: 24,
                  background: PALETTE.obsidianCard,
                  border: `1px solid ${PALETTE.obsidianLine}`,
                  boxShadow: "inset 0 1px 0 rgba(255,255,255,0.08)",
                  opacity: k,
                  transform: `translateY(${(1 - k) * 26}px)`,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontFamily: FONT_MONO, fontSize: 15, fontWeight: 700, color: PALETTE.inkLight3 }}>
                    {p.num}
                  </span>
                  <span
                    style={{
                      fontFamily: FONT_MONO,
                      fontSize: 15,
                      fontWeight: 700,
                      color: PALETTE.okBright,
                      padding: "4px 12px",
                      borderRadius: 999,
                      background: "rgba(52,211,153,0.12)",
                    }}
                  >
                    {p.stat}
                  </span>
                </div>
                <div
                  style={{
                    marginTop: 14,
                    fontFamily: FONT_DISPLAY,
                    fontWeight: 760,
                    fontSize: 27,
                    color: PALETTE.inkLight,
                    letterSpacing: "-0.02em",
                  }}
                >
                  {p.title}
                </div>
                <div style={{ marginTop: 10, fontFamily: FONT_BODY, fontSize: 19, lineHeight: 1.55, color: PALETTE.inkLight2 }}>
                  {p.desc}
                </div>
              </div>
            );
          })}
        </div>

        {/* Supported 30+ CLI Ecosystem Row */}
        <div
          style={{
            padding: "22px 26px",
            borderRadius: 24,
            background: PALETTE.obsidianCard,
            border: `1px solid ${PALETTE.obsidianLine}`,
            opacity: useIn(56, 18),
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 16 }}>
            <span style={{ fontFamily: FONT_MONO, fontSize: 14, fontWeight: 700, letterSpacing: "0.1em", color: PALETTE.inkLight3 }}>
              ZERO-WRAPPER NATIVE CLI ECOSYSTEM · 30+ HARNESSES
            </span>
            <span style={{ fontFamily: FONT_MONO, fontSize: 14, color: PALETTE.inkLight2 }}>零封装直连原生 PTY</span>
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 11 }}>
            {vendors.map(([v, label], idx) => {
              const k = useIn(66 + idx * 6, 18);
              return (
                <div
                  key={v}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 10,
                    padding: "8px 14px 8px 9px",
                    borderRadius: 999,
                    background: "rgba(255,255,255,0.06)",
                    border: `1px solid ${PALETTE.obsidianLine}`,
                    opacity: k,
                    transform: `translateY(${(1 - k) * 12}px)`,
                  }}
                >
                  <VendorIcon name={v} size={26} />
                  <span style={{ fontFamily: FONT_DISPLAY, fontWeight: 680, fontSize: 16, color: PALETTE.inkLight }}>
                    {label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* 6 Platforms Strip */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(6, 1fr)", gap: 12 }}>
          {platforms.map((plat, idx) => {
            const k = useIn(92 + idx * 8, 18);
            return (
              <div
                key={plat}
                style={{
                  padding: "16px 10px",
                  borderRadius: 16,
                  background: "rgba(255,255,255,0.055)",
                  border: `1px solid ${PALETTE.obsidianLine}`,
                  textAlign: "center",
                  fontFamily: FONT_DISPLAY,
                  fontWeight: 740,
                  fontSize: 19,
                  color: PALETTE.inkLight,
                  opacity: k,
                  transform: `translateY(${(1 - k) * 16}px)`,
                }}
              >
                {plat}
              </div>
            );
          })}
        </div>

        {/* atma CLI terminal snippet */}
        <div
          style={{
            padding: "20px 26px",
            borderRadius: 20,
            background: "#05070B",
            border: `1px solid ${PALETTE.obsidianLine}`,
            fontFamily: FONT_MONO,
            fontSize: 21,
            color: PALETTE.inkLight,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            opacity: useIn(112, 18),
          }}
        >
          <div>
            <span style={{ color: PALETTE.okBright }}>$ </span>
            {cliTyped}
          </div>
          {f >= 230 ? (
            <span style={{ color: PALETTE.okBright, fontSize: 16, fontWeight: 700 }}>✓ E2EE READY</span>
          ) : null}
        </div>
      </div>

      {/* Right: Sleek Paper-White Mobile Xiaoyang Frame */}
      <div
        style={{
          position: "absolute",
          right: 112,
          top: 146,
          opacity: useIn(42, 18),
          transform: `translateY(${(1 - useIn(42, 18)) * 38}px)`,
        }}
      >
        <PhoneFrame width={374} height={806}>
          <Img
            src={capture("mobile-xiaoyang")}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        </PhoneFrame>
      </div>
    </AbsoluteFill>
  );
};
