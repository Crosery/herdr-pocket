import type { Lang } from "./config";

// Chinese is the source language in index.html; English lives here.
// At boot, Chinese HTML is captured from the DOM so toggling back is lossless.
const en: Record<string, string> = {
  "nav.skip": "Skip to content",
  "nav.workbench": "Workbench",
  "nav.handoff": "Mobile & Team",
  "nav.craft": "Deploy",
  "nav.downloads": "Download",

  "hero.title": "Every coding agent,<br />one calm command plane.",
  "hero.sub":
    "Orchestrate Claude Code, Codex, Gemini, and native terminals across every computer — split Chat & PTY, Xiaoyang companion team, AI Browser, Remote Desktop, and E2EE encrypted direct links.",
  "hero.ctaDownload": "Download",
  "hero.ctaFilm": "Watch Film",
  "hero.scrollCue": "Explore the cockpit",
  "hero.stage.caption": "Encrypted direct · E2EE",

  "live.eyebrow": "01 / Inside the Cockpit",
  "live.title": "Every machine, every agent, one real cockpit",
  "live.sub":
    "Split agent chats and native terminals, Xiaoyang & companion team check-ins, Space AI Browser takeover, and live host telemetry — all in one app.",
  "live.t.wb": "Split Workbench",
  "live.t.xy": "Xiaoyang & Team",
  "live.t.br": "Space AI Browser",
  "live.t.hw": "Hardware & Desktop",
  "live.d.wb": "Group computers by space; inspect chats, diffs, and PTYs side by side",
  "live.d.xy": "Ask who is blocked or what today cost, with companion team digests",
  "live.d.br": "Dedicated browser spaces with visible AI cursor and one-click takeover",
  "live.d.hw": "On-demand CPU, GPU & thermal telemetry with direct desktop stream",

  "live.xy.thinking": "Thinking",
  "live.xy.p1": "Who is waiting on me?",
  "live.xy.p2": "What did today cost?",
  "live.xy.p3": "Watch the release pipeline",

  "handoff.eyebrow": "02 / Mobile Handoff & Companion Team",
  "handoff.title": "Step away from your desk without breaking flow",
  "handoff.sub":
    "Android, iOS, and HarmonyOS NEXT share the calm Paper-White interface — review pending approvals, steer any session, or inspect terminal output with zero lost context.",
  "handoff.teamLabel": "Xiaoyang & Collaborative Companion Team",
  "handoff.teamSub": "Specialized patrol roles · instant human takeover",
  "team.xiaoyang": "Xiaoyang",
  "team.xiaoyang.r": "Orchestrator",
  "team.fox": "Architect",
  "team.fox.r": "Design review",
  "team.shiba": "Builder",
  "team.shiba.r": "Parallel dev",
  "team.cat": "Verifier",
  "team.cat.r": "Test patrol",
  "team.panda": "Release",
  "team.panda.r": "Ship check",

  "craft.eyebrow": "03 / Quiet Craft & Self-Host",
  "craft.title": "Minimal architecture, yours from day one",
  "craft.p1.t": "Self-Hosted Relay, Official OAuth & E2EE",
  "craft.p1.d":
    "Run the lightweight relay on your own server or sign in with official OAuth. Device tokens stay hashed, data stays end-to-end encrypted, and sessions upgrade to an encrypted direct link.",
  "craft.p2.t": "Zero-Wrapper Multi-CLI & atma Workflow",
  "craft.p2.d":
    "Attach straight to native sessions and real PTYs via atma CLI (with hrp compatibility) across 30+ coding CLIs — Claude Code, Codex, Gemini, OpenCode, Kimi, Qwen, DevEco Code, and more.",
  "craft.p3.t": "Opt-In Zero-Trust Capabilities",
  "craft.p3.d":
    "Space AI Browser, direct Remote Desktop, and read-only workspace checks stay silent by default. Enable only what you need, with instant human takeover at every step.",
  "craft.vendorsLabel": "Native CLI & Harness Ecosystem",

  "dp.title": "Up and running in 3 steps",
  "dp.field.label": "Your relay address",
  "dp.field.help": "Saved locally in this browser to pre-fill commands below.",
  "dp.step1": "01 · Relay",
  "dp.step2": "02 · Host",
  "dp.step3": "03 · Pair",
  "dp.tab.script": "Install Script",
  "dp.pairHint":
    "Run atma pair (hrp pair compatible), scan the terminal QR from any signed-in client, or issue a 10-minute single-use pairing code.",
  "dp.adminPrefix": "Relay log console:",
  "ui.copy": "Copy",

  "dl.eyebrow": "04 / Multi-Platform Clients",
  "dl.title": "One shared workspace across every device",
  "dl.notes": "Release notes",
  "dl.hero.badge": "Detected for this device",
  "dl.hero.sub": "Signed installers and SHA256SUMS publish in lockstep on GitHub Releases.",
  "dl.recommended": "Recommended",
  "dl.macos.d": "Native Tauri v2 desktop cockpit for Apple Silicon & Intel.",
  "dl.windows.d": "x64 WebView2 split workbench with automatic local host pairing.",
  "dl.windows.exe": "Setup",
  "dl.linux.d": "Portable AppImage and Debian / Ubuntu packages for X11 & Wayland.",
  "dl.android.d": "Paper-White native arm64 APK with persistent alerts, Xiaoyang voice, and self-update.",
  "dl.android.apk": "Download APK",
  "dl.harmony.d": "HarmonyOS NEXT Stage-model ArkTS shell sharing the unified workbench.",
  "dl.harmony.hap": "Download HAP",
  "dl.ios.d": "Paper-White unsigned sideload IPA for AltStore, SideStore, TrollStore, or Xcode.",
  "dl.ios.ipa": "Download IPA",
  "dl.cli.t": "atma CLI · Relay & Hostd",
  "dl.cli.d": "Prebuilt server relay and per-computer daemon archive (includes atma & hrp commands).",
  "dl.cli.guide": "Self-host commands",

  "video.title": "Atmamis · Flagship Product Film",
  "video.sub": "40-second walkthrough · 1080p60 stereo",
  "video.close": "Close",

  "footer.tag": "Open-source, self-hosted control plane for every coding agent.",
  "footer.releases": "Releases",
  "footer.issues": "Issues",
  "footer.license": "License",
  "footer.credit": "Remote control primitives powered by",
};

const zh: Record<string, string> = {};
let current: Lang = "zh";
const listeners = new Set<(l: Lang) => void>();

export function initI18n(): Lang {
  for (const el of document.querySelectorAll<HTMLElement>("[data-i18n]")) {
    const key = el.dataset.i18n!;
    if (!(key in zh)) zh[key] = el.innerHTML.trim();
  }
  const l = document.documentElement.dataset.lang === "en" ? "en" : "zh";
  setLang(l, false);
  return l;
}

export function getLang(): Lang {
  return current;
}

export function setLang(l: Lang, persist = true): void {
  current = l;
  const root = document.documentElement;
  root.dataset.lang = l;
  root.lang = l === "zh" ? "zh-CN" : "en";
  const dict = l === "zh" ? zh : en;
  for (const el of document.querySelectorAll<HTMLElement>("[data-i18n]")) {
    const v = dict[el.dataset.i18n!] ?? zh[el.dataset.i18n!];
    if (v != null && el.innerHTML !== v) el.innerHTML = v;
  }
  document.title =
    l === "zh"
      ? "Atmamis · 多端统一的 AI 编程助手控制台"
      : "Atmamis · Every coding agent, one calm command plane";
  if (persist) {
    try {
      localStorage.setItem("hp-lang", l);
    } catch {}
  }
  for (const fn of listeners) fn(l);
}

export function onLang(fn: (l: Lang) => void): void {
  listeners.add(fn);
}

export function t(zhText: string, enText: string): string {
  return current === "zh" ? zhText : enText;
}
