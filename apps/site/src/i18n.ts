import type { Lang } from "./config";

// Chinese is the source language in index.html; English lives here.
// At boot, Chinese HTML is captured from the DOM so toggling back is lossless.
const en: Record<string, string> = {
  "nav.skip": "Skip to content",
  "nav.workbench": "Workbench",
  "nav.craft": "Deploy",
  "nav.downloads": "Download",

  "hero.title": "Every coding agent,<br />one calm command plane.",
  "hero.sub":
    "Orchestrate Claude Code, Codex, Gemini, and native terminals across every computer over a self-hosted encrypted direct link.",
  "hero.ctaDownload": "Download",
  "hero.ctaFilm": "Watch Film",
  "hero.scrollCue": "Explore live workbench",
  "hero.stage.caption": "Encrypted direct · 11ms",
  "live.wb.sideFoot": "2 hosts online · Direct",
  "live.wb.tab1": "OAuth callback & token guard",
  "live.wb.tab2": "Direct stream bench & CI",
  "live.wb.tab3": "Site manga theme & parity",
  "live.wb.realToggle": "Real Capture",
  "live.wb.realCaption": "Live 2× Retina Desktop Capture",
  "live.wb.navXy": "Xiaoyang",
  "live.wb.navTasks": "Schedule",
  "live.wb.rec": "Recommended",
  "live.wb.composerPh": "Reply or send command (Enter submits to PTY)",
  "live.wb.pipTag": "PiP · OAuth Approval",
  "hero.stage.hub": "Self-Hosted Relay",
  "hero.stage.hubSub": "Zero open ports · hashed device tokens",
  "hero.stage.n1": "Running · 28/28 green",
  "hero.stage.n2": "Waiting for approval",
  "hero.stage.n3": "Build verified",

  "live.eyebrow": "01 / Live Product Workbench",
  "live.storyCue": "Scroll to play",
  "live.title": "Scroll through every capability live",
  "live.sub": "No clicking required: scroll smoothly across the split workbench, real desktop capture, Xiaoyang ink companion, AI browser takeover, and live hardware telemetry.",
  "live.t.wb": "Split Workbench",
  "live.t.xy": "Xiaoyang Companion",
  "live.t.br": "Space AI Browser",
  "live.t.hw": "Hardware & Desktop",
  "live.linkBadge": "Encrypted direct · 11ms",

  "live.wb.folders": "Space Folders",
  "live.wb.chat": "Structured Stream & Diff",
  "live.wb.term": "Live PTY · Quick Keys",

  "live.xy.name": "Xiaoyang · Ink Companion",
  "live.xy.cloud": "Cloud LLM",
  "live.xy.harness": "Local Harness",
  "live.xy.thinking": "Thinking",
  "live.xy.p1": "Who is waiting on me?",
  "live.xy.p2": "What did today cost?",
  "live.xy.p3": "Watch the release pipeline",
  "live.xy.schedTitle": "Calendar Scheduled Wakes",
  "live.xy.s1.t": "Daily CI & Diff Digest",
  "live.xy.s1.d": "Check all 3 hosts and summarize blocked agents.",
  "live.xy.s2.t": "Nightly Build Verification",
  "live.xy.s2.d": "Verify SHA256SUMS and alert only on regression.",

  "live.br.space": "Space: release-console",
  "live.br.wait": "Auto-pauses on login & verification",
  "live.br.c1": "01 · CI Matrix",
  "live.br.c2": "02 · Artifact Checksum",
  "live.br.c3": "03 · Human Auth Gate",
  "live.br.c3v": "Awaiting human takeover",

  "live.hw.hosts": "Connected Hosts",
  "live.hw.cpu": "CPU Load",
  "live.hw.mem": "Memory",
  "live.hw.gpu": "GPU Compute",
  "live.hw.temp": "Thermal",
  "live.hw.screenTitle": "Direct Remote Desktop",
  "live.hw.screenIdle": "Encrypted direct frame stream stays dormant until requested.",
  "live.hw.openScreen": "Open Direct Screen",
  "live.hw.closeScreen": "Disconnect Screen",
  "live.hw.fps": "60 fps · 0 B relayed",

  "craft.eyebrow": "02 / Quiet Craft & Self-Host",
  "craft.title": "Minimal architecture, yours from day one",
  "craft.p1.t": "Self-Hosted & Encrypted Direct Link",
  "craft.p1.d": "Deploy the lightweight relay on your own server. Devices authenticate with hashed tokens and upgrade to a low-latency encrypted direct link automatically.",
  "craft.p2.t": "Zero-Wrapper Multi-CLI Orchestration",
  "craft.p2.d": "Attach straight to native herdr sessions and real PTYs across 30+ coding CLIs — Claude Code, Codex, Gemini, OpenCode, Kimi, Qwen, DevEco Code, and more.",
  "craft.p3.t": "Opt-In Zero-Trust Plugins",
  "craft.p3.d": "Space AI Browser, workspace inspection, and webhooks ship disabled by default. Enable only what you need, with instant human takeover at every step.",
  "craft.vendorsLabel": "Native CLI & Harness Ecosystem",

  "dp.title": "Up and running in 3 steps",
  "dp.field.label": "Your relay address",
  "dp.field.help": "Saved locally in this browser to pre-fill commands below.",
  "dp.step1": "01 · Relay",
  "dp.step2": "02 · Host",
  "dp.step3": "03 · Pair",
  "dp.tab.script": "Install Script",
  "dp.pairHint": "Scan the terminal QR code from any signed-in client, or run the command to issue a 10-minute single-use pairing code.",
  "dp.adminPrefix": "Relay log console:",
  "ui.copy": "Copy",

  "dl.eyebrow": "03 / Multi-Platform Clients",
  "dl.title": "One shared workspace across every device",
  "dl.notes": "Release notes",
  "dl.hero.badge": "Detected for this device",
  "dl.hero.sub": "Signed installers and SHA256SUMS publish in lockstep on GitHub Releases.",
  "dl.recommended": "Recommended",
  "dl.macos.d": "Native Tauri v2 desktop cockpit for Apple Silicon & Intel.",
  "dl.windows.d": "x64 WebView2 split workbench with automatic local host pairing.",
  "dl.windows.exe": "Setup",
  "dl.linux.d": "Portable AppImage and Debian / Ubuntu packages for X11 & Wayland.",
  "dl.android.d": "Native arm64 APK with persistent alerts, Xiaoyang voice, and self-update.",
  "dl.android.apk": "Download APK",
  "dl.harmony.d": "HarmonyOS NEXT Stage-model ArkTS shell sharing the unified workbench.",
  "dl.harmony.hap": "Download HAP",
  "dl.ios.d": "Unsigned sideload IPA for AltStore, SideStore, TrollStore, or Xcode.",
  "dl.ios.ipa": "Download IPA",
  "dl.cli.t": "Relay & Hostd",
  "dl.cli.d": "Prebuilt server relay and per-computer daemon archive for custom deployments.",
  "dl.cli.guide": "Self-host commands",

  "video.title": "Herdr Pocket · Product Film",
  "video.sub": "45-second architectural walkthrough",
  "video.close": "Close",

  "footer.tag": "Open-source, self-hosted control plane for every coding agent.",
  "footer.releases": "Releases",
  "footer.issues": "Issues",
  "footer.license": "License",
  "footer.credit": "Remote control primitives inspired by",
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
      ? "Herdr Pocket · 多端统一的 Agent 控制台"
      : "Herdr Pocket · Every coding agent, one calm command plane";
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
