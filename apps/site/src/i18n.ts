import type { Lang } from "./config";

// Chinese is the source language in index.html; English lives here.
// At boot, Chinese copy and accessible names are captured from the DOM so toggling back is lossless.
const en: Record<string, string> = {
  "name.chapters": "Sections",
  "name.language": "Switch to Chinese",
  "name.preview": "Phone screens",
  "name.previewTheme": "Phone appearance",
  "name.bench": "Workbench views",
  "name.ask": "Ask the assistant",
  "name.examples": "Example questions",
  "name.steps": "Self-hosting steps",
  "name.agents": "Supported tools",
  "name.platform": "Platform",
  "name.workspace": "Review chat changes beside terminal checks.",
  "name.assistant": "The assistant finds a color choice awaiting review across two computers.",
  "name.browser": "The project browser displays the live release console.",
  "name.desktop": "Hardware, live load and remote desktop controls on two computers.",

  "nav.skip": "Skip to content",
  "nav.index": "Chapters",
  "nav.phone": "Mobile",
  "nav.workbench": "Workbench",
  "nav.craft": "Deploy",
  "nav.downloads": "Download",

  "hero.sub": "Your agents keep working.<br />Check in or reply from your phone.",
  "hero.ctaDownload": "Download",
  "hero.ctaFilm": "Watch film",
  "hero.origin": "workstation",
  "hero.project": "auth/callback.ts",
  "hero.demo": "Needs review",
  "hero.mode.approval": "Approval",
  "hero.mode.assistant": "Xiaoyang",
  "hero.mode.terminal": "Live terminal",
  "hero.mode.headline": "Live edit",
  "hero.jumpWorkbench": "Explore workbench ↓",

  "phone.label": "01 / Mobile",
  "phone.heading": "Answer from<br />anywhere.",
  "phone.list": "See who needs you",
  "phone.list.desc": "Status and waiting requests from every host in one list.",
  "phone.assistant": "Ask Xiaoyang anytime",
  "phone.assistant.desc": "Triage machines, review memory, or start a voice call.",
  "phone.chat": "Approve in context",
  "phone.chat.desc": "Read the diff, tap to confirm, or jump straight to terminal.",
  "phone.caption": "Atmamis mobile capture · sample data",
  "phone.light": "Light",
  "phone.dark": "Dark",
  "phone.retry": "Reload",
  "photo.open": "Enlarge",
  "photo.close": "Close",

  "live.eyebrow": "02 / Workbench",
  "live.example": "Example",
  "live.title": "One workspace.<br />Every machine.",
  "live.sub": "Desktop app · Sample data",
  "live.t.wb": "Sessions",
  "live.t.xy": "Assistant",
  "live.t.br": "Browser",
  "live.t.hw": "Remote desktop",
  "live.d.wb": "Compare edits and output",
  "live.d.xy": "See what needs you",
  "live.d.br": "Watch or take over",
  "live.d.hw": "See load and connect",
  "live.xy.thinking": "Thinking",
  "live.xy.p1": "Who needs me?",
  "live.xy.p2": "Homepage status?",
  "live.xy.p3": "Hold the release",

  "cap.workbench": "What changed?",
  "cap.workbench.body": "Check files and terminal output next to the conversation.",
  "cap.browser": "Where did it click?",
  "cap.browser.body": "Follow the browser and take over the pointer when needed.",
  "cap.hardware": "Which machine is free?",
  "cap.hardware.body": "Check system load, then open a remote desktop.",

  "craft.eyebrow": "03 / Self-hosting",
  "craft.title": "Run your own relay.",
  "craft.vendorsLabel": "Compatible tools",

  "dp.title": "Relay address",
  "dp.field.label": "Your relay address",
  "dp.field.help": "Fills commands here. Saved in this browser only.",
  "dp.step1": "Relay",
  "dp.step1.tip": "Pair devices on your server.",
  "dp.step2": "Host",
  "dp.step2.tip": "Leave your code and tools in place.",
  "dp.step3": "Pair",
  "dp.step3.tip": "Scan to pick up the session.",
  "dp.tab.script": "Install Script",
  "dp.pairHint":
    "Run atma pair on your computer (hrp pair / herdr-pocket pair also work). Sign in on your phone and scan the QR code in the terminal.",
  "dp.adminPrefix": "Relay log console:",
  "ui.copy": "Copy",

  "dl.eyebrow": "04 / Downloads",
  "dl.title": "Download Atmamis",
  "dl.stable": "Latest preview",
  "dl.notes": "Release notes",
  "dl.recommended": "Recommended",
  "dl.macos.req": "macOS 11+ · Apple Silicon (arm64) & Intel (x64)",
  "dl.macos.d": "Check your chip in About This Mac.",
  "dl.macos.tip": "Open the disk image and drag Atmamis into Applications.",
  "dl.windows.req": "Windows 10 / 11 · x64",
  "dl.windows.d": "Recommended NSIS installer for desktop; full archives on GitHub Releases.",
  "dl.windows.exe": "Windows Setup (x64)",
  "dl.windows.all": "All versions / MSI",
  "dl.windows.tip": "Open the installer and follow the setup wizard.",
  "dl.linux.req": "Linux · x64 (AppImage / DEB)",
  "dl.linux.d": "Choose DEB for Debian/Ubuntu, or portable AppImage for other distros.",
  "dl.linux.tip": "For AppImage, allow execution in file properties first.",
  "dl.android.req": "Android · arm64 APK",
  "dl.android.d": "For 64-bit ARM phones and tablets.",
  "dl.android.apk": "Download Android (arm64)",
  "dl.android.tip": "Open the package on your device, then scan to pair.",
  "dl.harmony.req": "HarmonyOS NEXT · arm64 HAP",
  "dl.harmony.d": "Stage-model unsigned HAP; sign with your device profile before installing.",
  "dl.harmony.hap": "Download HarmonyOS NEXT (arm64)",
  "dl.harmony.tip": "Sign with a compatible certificate before installing.",
  "dl.ios.req": "iOS · arm64 IPA",
  "dl.ios.d": "Unsigned IPA for AltStore / SideStore / enterprise signing.",
  "dl.ios.ipa": "Download iOS (arm64)",
  "dl.ios.tip": "Sign and provision the package before installing.",
  "dl.cli.t": "Relay & Hostd",
  "dl.cli.req": "Relay / Hostd · Cross-platform",
  "dl.cli.d": "Run the relay on your server and connect your computers.",
  "dl.cli.guide": "Self-host commands",
  "dl.cli.tip": "Use the service bundle or the self-hosting guide on this page.",
  "dl.sums": "Check integrity",

  "video.title": "Atmamis · Product Film",
  "video.sub": "Real product walkthrough · 1080p60 / 720p fallback",
  "video.loading": "Loading film…",
  "video.close": "Close",
  "video.unavailable": "Unable to stream the film on this connection. You can retry or jump straight to the real product captures.",
  "video.retry": "Retry playback",
  "video.gotoWorkbench": "Explore workbench",

  "footer.tag": "An open-source, self-hosted workspace for your agents.",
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
  for (const el of document.querySelectorAll<HTMLElement>("[data-name]")) {
    const key = el.dataset.name!;
    zh[key] = el.getAttribute(el instanceof HTMLImageElement ? "alt" : "aria-label") ?? "";
  }
  const l: Lang = document.documentElement.dataset.lang === "en" ? "en" : "zh";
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
  for (const el of document.querySelectorAll<HTMLElement>("[data-name]")) {
    const key = el.dataset.name!;
    const attr = el instanceof HTMLImageElement ? "alt" : "aria-label";
    el.setAttribute(attr, dict[key] ?? zh[key] ?? "");
  }
  document.title =
    l === "zh" ? "Atmamis · 多端统一的 Agent 控制台" : "Atmamis · Your agents, wherever you are";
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
