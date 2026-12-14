import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import {
  ArchitecturalField,
  EditorialTitle,
  FONT_BODY,
  FONT_DISPLAY,
  FONT_MONO,
  InkIllustration,
  PALETTE,
  StatusDot,
  VendorIcon,
  easeOut,
  ramp,
  typed,
  useIn,
} from "./kit";
import { VectorQr } from "./screens";
import { SITE } from "../../src/config";

// ------------------------------------------------------------------ 1. Open (Obsidian Title + Command Constellation)
export const SceneOpen: React.FC = () => {
  const f = useCurrentFrame();
  const brandIn = useIn(4, 16);
  const deckIn = useIn(14, 15);
  const floatY = Math.sin(f * 0.045) * 6;
  const hosts = [
    { v: "claude-code", name: "MacBook Pro", sub: "Claude Code · 28/28 green", warn: false, at: 26 },
    { v: "codex", name: "Linux Workstation", sub: "Codex · waiting for push OK", warn: true, at: 36 },
    { v: "gemini", name: "Cloud Node", sub: "Gemini CLI · build verified", warn: false, at: 46 },
  ];

  return (
    <AbsoluteFill>
      <ArchitecturalField dark index="01 / COMMAND PLANE" />

      {/* Left architectural statement */}
      <div style={{ position: "absolute", left: 108, top: 205, width: 790 }}>
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 14,
            marginBottom: 34,
            opacity: brandIn,
            transform: `translateY(${(1 - brandIn) * 16}px)`,
          }}
        >
          <span
            style={{
              display: "inline-grid",
              placeItems: "center",
              width: 48,
              height: 48,
              borderRadius: 14,
              border: `1px solid ${PALETTE.obsidianLine}`,
              background: "rgba(255,255,255,0.06)",
              fontFamily: FONT_MONO,
              fontWeight: 700,
              fontSize: 20,
              color: PALETTE.inkLight,
            }}
          >
            &gt;_
          </span>
          <span
            style={{
              fontFamily: FONT_DISPLAY,
              fontWeight: 760,
              fontSize: 32,
              letterSpacing: "-0.025em",
              color: PALETTE.inkLight,
            }}
          >
            Herdr Pocket
          </span>
          <span
            style={{
              marginLeft: 10,
              padding: "6px 14px",
              borderRadius: 999,
              border: `1px solid ${PALETTE.obsidianLine}`,
              fontFamily: FONT_MONO,
              fontSize: 16,
              color: PALETTE.inkLight2,
            }}
          >
            DIRECT · 11ms
          </span>
        </div>

        <EditorialTitle
          eyebrow="OPEN SOURCE · SELF-HOSTED"
          zh={"所有电脑上的 Agent，\n尽在一处从容掌控。"}
          en={"Every coding agent across macOS, Linux, Windows & mobile,\nunified over an encrypted direct link."}
          dark
          size={68}
          delay={10}
        />

        <div
          style={{
            marginTop: 42,
            display: "flex",
            gap: 20,
            fontFamily: FONT_MONO,
            fontSize: 19,
            color: PALETTE.inkLight3,
            opacity: useIn(48, 16),
          }}
        >
          <span>CHACHA20-POLY1305</span>
          <span>·</span>
          <span>ZERO OPEN PORTS</span>
          <span>·</span>
          <span>AGPL-3.0</span>
        </div>
      </div>

      {/* Right frosted architectural obsidian command deck */}
      <div
        style={{
          position: "absolute",
          right: 100,
          top: 175,
          width: 820,
          borderRadius: 34,
          background: PALETTE.obsidianCard,
          border: `1px solid ${PALETTE.obsidianLine}`,
          boxShadow: "0 48px 110px -36px rgba(0,0,0,0.9), inset 0 1px 0 rgba(255,255,255,0.09)",
          padding: "28px 32px",
          opacity: deckIn,
          transform: `translateY(${(1 - deckIn) * 44}px)`,
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            paddingBottom: 20,
            borderBottom: `1px solid ${PALETTE.obsidianLine}`,
            fontFamily: FONT_MONO,
            fontSize: 16,
            color: PALETTE.inkLight3,
          }}
        >
          <span>COORD · 00.14 / 03.25</span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 10, color: PALETTE.inkLight2 }}>
            <StatusDot dark size={10} />
            ENCRYPTED DIRECT · 3/3 HOSTS
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 24, padding: "24px 0" }}>
          <div style={{ flex: "0 0 385px", display: "grid", placeItems: "center", transform: `translateY(${floatY}px)` }}>
            <InkIllustration name="ink-command" size={385} dark />
          </div>

          <div style={{ flex: 1, display: "grid", gap: 16 }}>
            {hosts.map((h) => {
              const k = useIn(h.at, 15);
              return (
                <div
                  key={h.name}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 14,
                    padding: "16px 18px",
                    borderRadius: 18,
                    background: h.warn ? "rgba(255,255,255,0.085)" : "rgba(255,255,255,0.04)",
                    border: `1px solid ${h.warn ? "rgba(255,255,255,0.22)" : PALETTE.obsidianLine}`,
                    opacity: k,
                    transform: `translateX(${(1 - k) * 36}px)`,
                  }}
                >
                  <VendorIcon name={h.v} size={40} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 720, fontSize: 22, color: PALETTE.inkLight }}>{h.name}</div>
                    <div style={{ fontFamily: FONT_MONO, fontSize: 16, color: PALETTE.inkLight2, marginTop: 3 }}>{h.sub}</div>
                  </div>
                  <StatusDot warn={h.warn} dark size={12} />
                </div>
              );
            })}

            <div
              style={{
                padding: "16px 18px",
                borderRadius: 18,
                background: PALETTE.inkLight,
                color: PALETTE.inkDark,
                display: "flex",
                alignItems: "center",
                gap: 14,
                opacity: useIn(58, 15),
              }}
            >
              <span
                style={{
                  width: 38,
                  height: 38,
                  borderRadius: 10,
                  background: "rgba(17,18,20,0.1)",
                  display: "grid",
                  placeItems: "center",
                  fontFamily: FONT_MONO,
                  fontWeight: 700,
                  fontSize: 18,
                }}
              >
                &gt;_
              </span>
              <div>
                <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 760, fontSize: 20 }}>自托管中转 · Self-Hosted Relay</div>
                <div style={{ fontFamily: FONT_MONO, fontSize: 15, opacity: 0.72 }}>SHA-256 device tokens · 0 B relayed on direct path</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

// ------------------------------------------------------------------ 2. Split Workbench & Space Folders (Alabaster)
export const SceneWorkbench: React.FC = () => {
  const f = useCurrentFrame();
  const shellIn = useIn(8, 16);
  const switched = f >= 120;
  const keyPress = f >= 175 && f < 192;

  return (
    <AbsoluteFill>
      <ArchitecturalField dark={false} index="02 / SPLIT WORKBENCH" />

      <EditorialTitle
        eyebrow="MULTI-COMPUTER WORKSPACE"
        zh="空间文件夹 · 对话、Diff 与原生终端同屏联动"
        en="Fold hosts into clean spaces — inspect structured diffs and steer live PTYs in one calm deck."
        dark={false}
        size={54}
        delay={2}
        style={{ position: "absolute", left: 108, top: 68, width: 1540 }}
      />

      <div
        style={{
          position: "absolute",
          left: 108,
          right: 108,
          top: 286,
          bottom: 76,
          borderRadius: 32,
          background: PALETTE.alabasterCard,
          border: `1px solid ${PALETTE.alabasterLine}`,
          boxShadow: "0 42px 90px -36px rgba(17,18,20,0.22), inset 0 1px 0 rgba(255,255,255,0.9)",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          opacity: shellIn,
          transform: `translateY(${(1 - shellIn) * 44}px)`,
        }}
      >
        {/* Window chrome */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "18px 26px",
            borderBottom: `1px solid ${PALETTE.alabasterLine}`,
            background: "rgba(17,18,20,0.03)",
          }}
        >
          <div style={{ display: "flex", gap: 9 }}>
            {[0, 1, 2].map((i) => (
              <span key={i} style={{ width: 12, height: 12, borderRadius: "50%", background: "rgba(17,18,20,0.18)" }} />
            ))}
          </div>
          <span style={{ fontFamily: FONT_MONO, fontSize: 18, color: PALETTE.inkDark3 }}>herdr-pocket / split-workbench</span>
          <span style={{ display: "inline-flex", alignItems: "center", gap: 8, fontFamily: FONT_MONO, fontSize: 17, fontWeight: 700, color: PALETTE.inkDark2 }}>
            <StatusDot dark={false} size={10} />
            加密直连 · 11ms
          </span>
        </div>

        <div style={{ flex: 1, display: "flex" }}>
          {/* Sidebar */}
          <div
            style={{
              width: 370,
              padding: 24,
              borderRight: `1px solid ${PALETTE.alabasterLine}`,
              background: "rgba(17,18,20,0.025)",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div>
              <div style={{ fontFamily: FONT_MONO, fontSize: 15, fontWeight: 700, letterSpacing: "0.1em", color: PALETTE.inkDark3, marginBottom: 14 }}>
                SPACE FOLDERS / release · core
              </div>
              {[
                { v: "claude-code", title: "Claude Code", host: "MacBook Pro", on: !switched, warn: false },
                { v: "codex", title: "Codex", host: "Linux Workstation", on: switched, warn: true },
                { v: "gemini", title: "Gemini CLI", host: "Cloud Node", on: false, warn: false },
              ].map((item) => (
                <div
                  key={item.title}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 14,
                    padding: "13px 15px",
                    marginBottom: 10,
                    borderRadius: 16,
                    background: item.on ? "#FFFFFF" : "transparent",
                    border: `1px solid ${item.on ? "rgba(17,18,20,0.16)" : "transparent"}`,
                    boxShadow: item.on ? "0 10px 24px -14px rgba(17,18,20,0.18)" : "none",
                  }}
                >
                  <VendorIcon name={item.v} size={36} />
                  <div style={{ flex: 1 }}>
                    <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 720, fontSize: 20, color: PALETTE.inkDark }}>{item.title}</div>
                    <div style={{ fontFamily: FONT_MONO, fontSize: 15, color: PALETTE.inkDark3 }}>{item.host}</div>
                  </div>
                  <StatusDot warn={item.warn} dark={false} size={10} />
                </div>
              ))}
            </div>
            <div style={{ display: "grid", placeItems: "center" }}>
              <InkIllustration name="ink-workbench" size={200} dark={false} />
            </div>
          </div>

          {/* Center structured diff pane */}
          <div style={{ flex: 1, padding: 28, display: "flex", flexDirection: "column", gap: 18 }}>
            <div style={{ fontFamily: FONT_MONO, fontSize: 15, fontWeight: 700, color: PALETTE.inkDark3 }}>
              STRUCTURED STREAM &amp; DIFF
            </div>
            <div style={{ fontFamily: FONT_BODY, fontSize: 25, lineHeight: 1.55, color: PALETTE.inkDark, fontWeight: 500 }}>
              {switched
                ? "加密直连压测完成：P95 延迟从 419ms 降至 86ms，等待确认推送。"
                : "已补齐 429 指数退避重试与幂等键回归测试，28/28 用例全绿。"}
            </div>
            <div
              style={{
                marginTop: "auto",
                padding: "20px 22px",
                borderRadius: 18,
                background: "rgba(17,18,20,0.04)",
                border: `1px solid ${PALETTE.alabasterLine}`,
                fontFamily: FONT_MONO,
                fontSize: 19,
                lineHeight: 1.7,
                color: PALETTE.inkDark2,
                whiteSpace: "pre",
              }}
            >
              {switched
                ? "@@ -102,3 +102,4 @@ flushFrame()\n-  queueMicrotask(dispatch);\n+  frameBus.scheduleCoalesced(dispatch);"
                : "@@ -41,4 +41,6 @@ charge()\n-  return post(url, payload);\n+  return retryWithBackoff(() => post(url, payload));"}
            </div>
          </div>

          {/* Right obsidian PTY pane */}
          <div
            style={{
              width: 630,
              margin: 22,
              marginLeft: 0,
              borderRadius: 22,
              background: PALETTE.termBg,
              color: PALETTE.inkLight,
              padding: "22px 26px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
            }}
          >
            <div>
              <div style={{ fontFamily: FONT_MONO, fontSize: 15, color: PALETTE.inkLight3, marginBottom: 16 }}>
                LIVE PTY · ENCRYPTED DIRECT
              </div>
              <div style={{ fontFamily: FONT_MONO, fontSize: 21, lineHeight: 1.8 }}>
                <div style={{ color: "#9BA2B2" }}>$ {typed("pnpm --filter @api test", f, 16, 26)}</div>
                {f >= 54 ? <div style={{ color: PALETTE.okBright }}>✓ retry-idempotency.test.ts (28/28) 312ms</div> : null}
                {f >= 74 ? <div style={{ color: "#E2E8F0" }}>✓ git diff --stat: 3 files, +148 -19</div> : null}
                {f >= 122 ? <div style={{ color: PALETTE.warnBright, marginTop: 12 }}>? Push branch to origin [y/N]</div> : null}
                {f >= 184 ? <div style={{ color: PALETTE.okBright }}>&gt; key(Enter) ✓ pushed · CI triggered</div> : null}
              </div>
            </div>

            <div style={{ display: "flex", gap: 10, paddingTop: 18, borderTop: "1px solid rgba(255,255,255,0.1)" }}>
              {["Esc", "Tab", "↑", "Ctrl+C", "Enter ↵"].map((k) => {
                const active = k === "Enter ↵" && keyPress;
                return (
                  <span
                    key={k}
                    style={{
                      padding: "10px 18px",
                      borderRadius: 11,
                      fontFamily: FONT_MONO,
                      fontSize: 18,
                      fontWeight: 700,
                      marginLeft: k === "Enter ↵" ? "auto" : 0,
                      background: active ? PALETTE.okBright : k === "Enter ↵" ? "#F4F5F8" : "rgba(255,255,255,0.09)",
                      color: active || k === "Enter ↵" ? "#090A0D" : "#E8ECF4",
                      transform: active ? "scale(0.95)" : "none",
                    }}
                  >
                    {k}
                  </span>
                );
              })}
            </div>
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

// ------------------------------------------------------------------ 3. Xiaoyang Monochrome Ink Companion (Obsidian)
export const SceneXiaoyang: React.FC = () => {
  const f = useCurrentFrame();
  const thinking = f >= 68 && f < 118;
  const replied = f >= 118;
  const q = typed("谁在等我？", f, 20, 14);
  const a = typed("Linux 工作站上的 Codex 跑完压测了，停在推送确认前；MacBook 上的 Claude Code 测试全绿。", f, 120, 32);

  return (
    <AbsoluteFill>
      <ArchitecturalField dark index="03 / XIAOYANG COMPANION" />

      <EditorialTitle
        eyebrow="CALM INK COMPANION · SCHEDULED WAKES"
        zh="云端模型与本地 Harness 随时切换，小羊主动巡检"
        en="Ask who is blocked, inspect daily spend, or schedule quiet morning digests."
        dark
        size={54}
        delay={2}
        style={{ position: "absolute", left: 108, top: 68, width: 1580 }}
      />

      {/* Main companion stage */}
      <div
        style={{
          position: "absolute",
          left: 108,
          top: 294,
          width: 1120,
          height: 690,
          borderRadius: 34,
          background: PALETTE.obsidianCard,
          border: `1px solid ${PALETTE.obsidianLine}`,
          padding: "36px 42px",
          display: "flex",
          flexDirection: "column",
          gap: 28,
          opacity: useIn(10, 16),
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 26, paddingBottom: 24, borderBottom: `1px solid ${PALETTE.obsidianLine}` }}>
          <InkIllustration name="ink-calendar" size={142} dark />
          <div style={{ flex: 1 }}>
            <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 760, fontSize: 32, color: PALETTE.inkLight }}>小羊 · 水墨伴随助理</div>
            <div style={{ fontFamily: FONT_MONO, fontSize: 19, color: PALETTE.inkLight2, marginTop: 6 }}>
              {f >= 150 ? "Local Harness · Codex" : "Cloud LLM · DeepSeek"}
            </div>
          </div>
          <div style={{ display: "flex", gap: 10, padding: 6, borderRadius: 999, border: `1px solid ${PALETTE.obsidianLine}` }}>
            <span
              style={{
                padding: "9px 20px",
                borderRadius: 999,
                fontFamily: FONT_BODY,
                fontSize: 19,
                fontWeight: 700,
                background: f < 150 ? PALETTE.inkLight : "transparent",
                color: f < 150 ? PALETTE.inkDark : PALETTE.inkLight2,
              }}
            >
              云端模型
            </span>
            <span
              style={{
                padding: "9px 20px",
                borderRadius: 999,
                fontFamily: FONT_BODY,
                fontSize: 19,
                fontWeight: 700,
                background: f >= 150 ? PALETTE.inkLight : "transparent",
                color: f >= 150 ? PALETTE.inkDark : PALETTE.inkLight2,
              }}
            >
              本地 Harness
            </span>
          </div>
        </div>

        <div style={{ flex: 1, display: "flex", flexDirection: "column", gap: 22 }}>
          {f >= 20 ? (
            <div
              style={{
                alignSelf: "flex-end",
                padding: "18px 26px",
                borderRadius: 22,
                background: PALETTE.inkLight,
                color: PALETTE.inkDark,
                fontFamily: FONT_BODY,
                fontWeight: 700,
                fontSize: 26,
              }}
            >
              {q}
            </div>
          ) : null}

          {thinking ? (
            <div
              style={{
                alignSelf: "flex-start",
                display: "inline-flex",
                alignItems: "center",
                gap: 16,
                padding: "16px 24px",
                borderRadius: 20,
                border: `1px solid ${PALETTE.obsidianLine}`,
                background: "rgba(255,255,255,0.05)",
                fontFamily: FONT_MONO,
                fontSize: 22,
                color: PALETTE.inkLight2,
              }}
            >
              <span
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: "50%",
                  border: "2.5px solid #F4F5F8",
                  borderTopColor: "transparent",
                  transform: `rotate(${f * 12}deg)`,
                }}
              />
              正在巡检 3 台主机…
            </div>
          ) : null}

          {replied ? (
            <div
              style={{
                alignSelf: "flex-start",
                maxWidth: "90%",
                padding: "22px 28px",
                borderRadius: 22,
                border: `1px solid ${PALETTE.obsidianLine}`,
                background: "rgba(255,255,255,0.06)",
                fontFamily: FONT_BODY,
                fontSize: 26,
                lineHeight: 1.6,
                color: PALETTE.inkLight,
              }}
            >
              {a}
            </div>
          ) : null}
        </div>
      </div>

      {/* Right scheduled wakes column */}
      <div style={{ position: "absolute", right: 108, top: 294, width: 540, display: "grid", gap: 20 }}>
        {[
          { time: "09:30 · MON–FRI", title: "每日晨间巡检与摘要", desc: "自动扫描全部主机，只汇报真正需要决策的阻塞任务。", at: 32 },
          { time: "22:00 · DAILY", title: "夜间构建与校验复核", desc: "核对 Release 产物 SHA256SUMS，发现异常立即推送提醒。", at: 48 },
          { time: "ON DEMAND · VOICE", title: "低延迟实时语音通话", desc: "支持 MOSS-Live 与 OpenAI Realtime，音频与密钥仅过自建中转。", at: 64 },
        ].map((card) => {
          const k = useIn(card.at, 15);
          return (
            <div
              key={card.time}
              style={{
                padding: "28px 30px",
                borderRadius: 26,
                background: PALETTE.obsidianCard,
                border: `1px solid ${PALETTE.obsidianLine}`,
                opacity: k,
                transform: `translateX(${(1 - k) * 40}px)`,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontFamily: FONT_MONO, fontSize: 17, color: PALETTE.inkLight3 }}>
                <span>{card.time}</span>
                <StatusDot dark size={10} />
              </div>
              <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 740, fontSize: 26, color: PALETTE.inkLight, marginTop: 12 }}>{card.title}</div>
              <div style={{ fontFamily: FONT_BODY, fontSize: 20, color: PALETTE.inkLight2, lineHeight: 1.5, marginTop: 8 }}>{card.desc}</div>
            </div>
          );
        })}
      </div>
    </AbsoluteFill>
  );
};

// ------------------------------------------------------------------ 4. Space AI Browser & Instant Human Takeover (Alabaster)
export const SceneBrowser: React.FC = () => {
  const f = useCurrentFrame();
  const human = f >= 148;
  const p1 = easeOut(ramp(f, 24, 72));
  const p2 = easeOut(ramp(f, 84, 134));
  const cursorX = 160 + p1 * 360 + p2 * 360;
  const cursorY = 188 - Math.sin(p1 * Math.PI) * 32 + Math.sin(p2 * Math.PI) * 24;

  return (
    <AbsoluteFill>
      <ArchitecturalField dark={false} index="04 / SPACE AI BROWSER" />

      <EditorialTitle
        eyebrow="OPT-IN ZERO-TRUST PLUGIN"
        zh="空间隔离 AI 浏览器，一键「人工接管」即时冻结"
        en="Watch every virtual cursor click live — step in immediately for logins or verification gates."
        dark={false}
        size={54}
        delay={2}
        style={{ position: "absolute", left: 108, top: 68, width: 1580 }}
      />

      <div
        style={{
          position: "absolute",
          left: 108,
          right: 108,
          top: 294,
          bottom: 84,
          borderRadius: 34,
          background: PALETTE.alabasterCard,
          border: `1.5px solid ${human ? PALETTE.warn : PALETTE.alabasterLine}`,
          boxShadow: "0 42px 90px -36px rgba(17,18,20,0.22)",
          padding: 30,
          display: "flex",
          flexDirection: "column",
          gap: 24,
          opacity: useIn(8, 16),
        }}
      >
        {/* Browser top bar */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 18,
            padding: "16px 22px",
            borderRadius: 20,
            background: "rgba(17,18,20,0.04)",
            border: `1px solid ${PALETTE.alabasterLine}`,
          }}
        >
          <span style={{ padding: "8px 16px", borderRadius: 12, background: "#FFFFFF", border: `1px solid ${PALETTE.alabasterLine}`, fontFamily: FONT_MONO, fontWeight: 700, fontSize: 18, color: PALETTE.inkDark }}>
            Space: release-console
          </span>
          <span style={{ flex: 1, fontFamily: FONT_MONO, fontSize: 18, color: PALETTE.inkDark3 }}>https://deploy.internal.test/releases</span>
          <span style={{ fontFamily: FONT_MONO, fontWeight: 700, fontSize: 19, color: human ? PALETTE.warn : PALETTE.ok }}>
            {human ? "人工接管中 · AI 已立即冻结" : "AI 操作中 · 虚拟光标实时可见"}
          </span>
          <span
            style={{
              padding: "12px 24px",
              borderRadius: 999,
              background: human ? PALETTE.warn : PALETTE.inkDark,
              color: "#FFFFFF",
              fontFamily: FONT_DISPLAY,
              fontWeight: 740,
              fontSize: 20,
              transform: f >= 142 && f < 154 ? "scale(0.95)" : "none",
            }}
          >
            {human ? "已人工接管" : "人工接管"}
          </span>
        </div>

        {/* Embedded console + Xiaoyang ink illustration */}
        <div style={{ flex: 1, display: "flex", gap: 26, alignItems: "center" }}>
          <div
            style={{
              position: "relative",
              flex: 1,
              height: "100%",
              borderRadius: 24,
              background: "#FFFFFF",
              border: `1px solid ${PALETTE.alabasterLine}`,
              padding: 34,
              display: "flex",
              gap: 22,
              alignItems: "center",
              overflow: "hidden",
            }}
          >
            {[
              { step: "01 · CI MATRIX", value: "7 / 7 PASS", sub: "darwin · linux · win32", gate: false },
              { step: "02 · CHECKSUM", value: "SHA-256 Verified", sub: "0 mismatches · signed", gate: false },
              { step: "03 · AUTH GATE", value: human ? "Human Active" : "Awaiting Takeover", sub: "自动退让，绝不越权", gate: true },
            ].map((c) => (
              <div
                key={c.step}
                style={{
                  flex: 1,
                  padding: "30px 26px",
                  borderRadius: 20,
                  background: "rgba(17,18,20,0.03)",
                  border: c.gate ? `2px dashed ${human ? PALETTE.warn : "rgba(17,18,20,0.28)"}` : `1px solid ${PALETTE.alabasterLine}`,
                }}
              >
                <div style={{ fontFamily: FONT_MONO, fontSize: 16, color: PALETTE.inkDark3 }}>{c.step}</div>
                <div style={{ fontFamily: FONT_DISPLAY, fontWeight: 760, fontSize: 28, color: PALETTE.inkDark, marginTop: 12 }}>{c.value}</div>
                <div style={{ fontFamily: FONT_MONO, fontSize: 17, color: PALETTE.inkDark2, marginTop: 10 }}>{c.sub}</div>
              </div>
            ))}

            {/* Animated Virtual AI Cursor */}
            <div
              style={{
                position: "absolute",
                left: cursorX,
                top: cursorY,
                display: "inline-flex",
                alignItems: "center",
                gap: 10,
                opacity: human ? 0.35 : 1,
              }}
            >
              <span
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: "4px 16px 16px 16px",
                  background: PALETTE.inkDark,
                  boxShadow: "0 0 0 6px #FFFFFF",
                }}
              />
              <span
                style={{
                  padding: "5px 14px",
                  borderRadius: 999,
                  background: PALETTE.inkDark,
                  color: "#FFFFFF",
                  fontFamily: FONT_MONO,
                  fontWeight: 700,
                  fontSize: 16,
                }}
              >
                {human ? "PAUSED" : "AI"}
              </span>
            </div>
          </div>

          <div style={{ width: 340, display: "grid", placeItems: "center" }}>
            <InkIllustration name="ink-browser" size={320} dark={false} />
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

// ------------------------------------------------------------------ 5. Hardware Telemetry & Direct Remote Desktop (Obsidian)
export const SceneTelemetry: React.FC = () => {
  const f = useCurrentFrame();
  const streamOn = f >= 96;
  const metrics = [
    { label: "CPU 负载", val: "34%", pct: 34 + Math.sin(f * 0.08) * 3, sub: "16-core · 3.8 GHz" },
    { label: "内存占用", val: "41 / 64 GB", pct: 64, sub: "Unified · 64%" },
    { label: "GPU 算力", val: "28%", pct: 28 + Math.cos(f * 0.06) * 4, sub: "Metal · 40-core" },
    { label: "核心温度", val: "52°C", pct: 52, sub: "Quiet · 1,450 RPM" },
  ];

  return (
    <AbsoluteFill>
      <ArchitecturalField dark index="05 / TELEMETRY & REMOTE DESKTOP" />

      <EditorialTitle
        eyebrow="LIVE HARDWARE · ENCRYPTED DIRECT STREAM"
        zh="实时硬件遥测，一键发起低延迟远程桌面"
        en="Inspect CPU, memory, GPU, and thermals across hosts — open a direct screen stream only when needed."
        dark
        size={54}
        delay={2}
        style={{ position: "absolute", left: 108, top: 68, width: 1580 }}
      />

      <div
        style={{
          position: "absolute",
          left: 108,
          right: 108,
          top: 294,
          bottom: 84,
          display: "flex",
          gap: 28,
          opacity: useIn(8, 16),
        }}
      >
        {/* Left gauges + Xiaoyang telemetry illustration */}
        <div
          style={{
            flex: 1.05,
            borderRadius: 32,
            background: PALETTE.obsidianCard,
            border: `1px solid ${PALETTE.obsidianLine}`,
            padding: 32,
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontFamily: FONT_MONO, fontSize: 18 }}>
            <span style={{ color: PALETTE.inkLight, fontWeight: 700 }}>MacBook Pro · M4 Max</span>
            <span style={{ color: PALETTE.okBright, fontWeight: 700 }}>加密直连 · 9ms</span>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18, marginTop: 22 }}>
            {metrics.map((m) => (
              <div
                key={m.label}
                style={{
                  padding: "22px 24px",
                  borderRadius: 20,
                  background: "rgba(255,255,255,0.04)",
                  border: `1px solid ${PALETTE.obsidianLine}`,
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                  <span style={{ fontFamily: FONT_BODY, fontSize: 19, color: PALETTE.inkLight2 }}>{m.label}</span>
                  <span style={{ fontFamily: FONT_MONO, fontWeight: 700, fontSize: 26, color: PALETTE.inkLight }}>{m.val}</span>
                </div>
                <div style={{ marginTop: 14, height: 7, borderRadius: 999, background: "rgba(255,255,255,0.1)", overflow: "hidden" }}>
                  <div style={{ width: `${Math.round(m.pct)}%`, height: "100%", borderRadius: 999, background: PALETTE.inkLight }} />
                </div>
                <div style={{ marginTop: 10, fontFamily: FONT_MONO, fontSize: 16, color: PALETTE.inkLight3 }}>{m.sub}</div>
              </div>
            ))}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
            <InkIllustration name="ink-telemetry" size={206} dark />
          </div>
        </div>

        {/* Right remote desktop preview */}
        <div
          style={{
            flex: 0.95,
            borderRadius: 32,
            background: PALETTE.termBg,
            border: `1px solid ${streamOn ? "rgba(52,211,153,0.45)" : PALETTE.obsidianLine}`,
            padding: 32,
            display: "flex",
            flexDirection: "column",
            gap: 22,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontFamily: FONT_DISPLAY, fontWeight: 740, fontSize: 26, color: PALETTE.inkLight }}>加密直连远程桌面</span>
            <span
              style={{
                padding: "10px 22px",
                borderRadius: 999,
                background: streamOn ? PALETTE.okBright : PALETTE.inkLight,
                color: PALETTE.inkDark,
                fontFamily: FONT_DISPLAY,
                fontWeight: 740,
                fontSize: 19,
              }}
            >
              {streamOn ? "直连推流中 · 60 fps" : "发起直连预览"}
            </span>
          </div>

          <div
            style={{
              flex: 1,
              borderRadius: 22,
              background: "#13161E",
              border: `1px solid ${PALETTE.obsidianLine}`,
              padding: 28,
              display: "flex",
              flexDirection: "column",
              justifyContent: streamOn ? "space-between" : "center",
              alignItems: streamOn ? "stretch" : "center",
            }}
          >
            {streamOn ? (
              <>
                <div style={{ display: "flex", justifyContent: "space-between", fontFamily: FONT_MONO, fontSize: 18, color: PALETTE.inkLight2 }}>
                  <span>MacBook Pro · 2560×1600</span>
                  <span style={{ color: PALETTE.okBright }}>● 60 fps · 0 B 中转</span>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18, flex: 1, marginTop: 22 }}>
                  <div style={{ padding: 22, borderRadius: 16, background: "rgba(255,255,255,0.04)", border: `1px solid ${PALETTE.obsidianLine}`, fontFamily: FONT_MONO, fontSize: 18, lineHeight: 1.8 }}>
                    <div style={{ color: PALETTE.inkLight3 }}>herdr · split</div>
                    <div style={{ color: PALETTE.okBright }}>claude-code: 28/28 pass</div>
                    <div style={{ color: PALETTE.inkLight }}>git status: clean</div>
                  </div>
                  <div style={{ padding: 22, borderRadius: 16, background: "rgba(255,255,255,0.04)", border: `1px solid ${PALETTE.obsidianLine}`, fontFamily: FONT_MONO, fontSize: 18, lineHeight: 1.8 }}>
                    <div style={{ color: PALETTE.inkLight3 }}>preview · :5180</div>
                    <div style={{ color: PALETTE.inkLight }}>render 1.8ms · 0 err</div>
                    <div style={{ color: PALETTE.okBright }}>direct stream ready</div>
                  </div>
                </div>
              </>
            ) : (
              <div style={{ textAlign: "center", fontFamily: FONT_MONO, fontSize: 21, color: PALETTE.inkLight3 }}>
                画面流默认静默 · 按需在加密直连通道内开启
              </div>
            )}
          </div>
        </div>
      </div>
    </AbsoluteFill>
  );
};

// ------------------------------------------------------------------ 6. All Platforms & Self-Host Outro (Alabaster)
export const SceneOutro: React.FC = () => {
  const f = useCurrentFrame();
  const cmd = typed("curl -fsSL …/install-relay.sh | sudo bash -s -- --domain <your-server>", f, 20, 36);
  const platforms = ["macOS", "Windows", "Linux", "Android", "HarmonyOS NEXT", "iOS"];

  return (
    <AbsoluteFill>
      <ArchitecturalField dark={false} index="06 / ALL PLATFORMS" />

      <EditorialTitle
        eyebrow="SELF-HOSTED · AGPL-3.0-ONLY"
        zh="六大平台同步构建，三步部署归你所有"
        en="One shared command plane across desktop, mobile, and HarmonyOS NEXT."
        dark={false}
        size={58}
        delay={4}
        style={{ position: "absolute", left: 108, top: 88, width: 1320 }}
      />

      {/* Platform strip */}
      <div style={{ position: "absolute", left: 108, top: 326, display: "flex", gap: 14 }}>
        {platforms.map((p, i) => {
          const k = useIn(18 + i * 5, 15);
          return (
            <span
              key={p}
              style={{
                padding: "14px 24px",
                borderRadius: 16,
                background: "#FFFFFF",
                border: `1px solid ${PALETTE.alabasterLine}`,
                fontFamily: FONT_DISPLAY,
                fontWeight: 740,
                fontSize: 22,
                color: PALETTE.inkDark,
                opacity: k,
                transform: `translateY(${(1 - k) * 20}px)`,
              }}
            >
              {p}
            </span>
          );
        })}
      </div>

      {/* Self-host terminal + QR */}
      <div
        style={{
          position: "absolute",
          left: 108,
          top: 432,
          width: 1120,
          borderRadius: 28,
          background: PALETTE.termBg,
          color: PALETTE.inkLight,
          padding: "30px 34px",
          display: "flex",
          alignItems: "center",
          gap: 32,
          boxShadow: "0 40px 84px -32px rgba(17,18,20,0.35)",
          opacity: useIn(22, 16),
        }}
      >
        <div style={{ flex: 1 }}>
          <div style={{ fontFamily: FONT_MONO, fontSize: 16, color: PALETTE.inkLight3, marginBottom: 14 }}>
            STEP 01 · SELF-HOSTED RELAY
          </div>
          <div style={{ fontFamily: FONT_MONO, fontSize: 23, lineHeight: 1.65 }}>
            <span style={{ color: PALETTE.inkLight3 }}>$ </span>
            {cmd}
          </div>
          {f >= 82 ? (
            <div style={{ marginTop: 18, fontFamily: FONT_MONO, fontSize: 20, color: PALETTE.okBright }}>
              ✓ Relay ready · Scan one-time QR to pair every computer
            </div>
          ) : null}
        </div>
        <div style={{ opacity: useIn(76, 15) }}>
          <VectorQr size={172} />
        </div>
      </div>

      {/* Right mobile ink Xiaoyang */}
      <div style={{ position: "absolute", right: 112, top: 240, opacity: useIn(14, 15) }}>
        <InkIllustration name="ink-mobile" size={440} dark={false} />
      </div>

      {/* Closing brand lockup */}
      <div
        style={{
          position: "absolute",
          left: 108,
          right: 108,
          bottom: 72,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          paddingTop: 26,
          borderTop: `1px solid ${PALETTE.alabasterLine}`,
          opacity: useIn(52, 16),
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <span
            style={{
              display: "inline-grid",
              placeItems: "center",
              width: 48,
              height: 48,
              borderRadius: 14,
              background: PALETTE.inkDark,
              color: "#FFFFFF",
              fontFamily: FONT_MONO,
              fontWeight: 700,
              fontSize: 20,
            }}
          >
            &gt;_
          </span>
          <span style={{ fontFamily: FONT_DISPLAY, fontWeight: 780, fontSize: 38, letterSpacing: "-0.03em", color: PALETTE.inkDark }}>
            Herdr Pocket
          </span>
        </div>
        <div
          style={{
            padding: "16px 32px",
            borderRadius: 999,
            background: PALETTE.inkDark,
            color: "#FFFFFF",
            fontFamily: FONT_MONO,
            fontSize: 26,
            fontWeight: 700,
          }}
        >
          github.com/{SITE.repo}
        </div>
      </div>
    </AbsoluteFill>
  );
};

// Optional architectural OG still (only rendered if RENDER_OG=1).
export const OgCard: React.FC = () => (
  <AbsoluteFill>
    <ArchitecturalField dark />
    <div style={{ position: "absolute", left: 76, top: 150, width: 650 }}>
      <EditorialTitle
        eyebrow="HERDR POCKET"
        zh={"所有电脑上的 Agent，\n尽在一处从容掌控。"}
        en="Every coding agent, one calm command plane."
        dark
        size={52}
      />
    </div>
    <div style={{ position: "absolute", right: 64, top: 115 }}>
      <InkIllustration name="ink-command" size={400} dark />
    </div>
  </AbsoluteFill>
);
