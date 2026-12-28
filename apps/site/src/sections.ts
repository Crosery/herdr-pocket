import { ScrollTrigger } from "gsap/ScrollTrigger";
import {
  SITE,
  commandHtml,
  commandPrompt,
  fillCommand,
  needsServer,
  parseServer,
  releaseAssetUrl,
  type CommandKey,
  type Server,
} from "./config";
import { getLang, onLang, t } from "./i18n";
import { $, $$, copyText, h, reducedMotion, renderQr, toast } from "./util";

// ------------------------------------------------------------------ hero title lines
export function wrapTitleLines(el: HTMLElement): HTMLElement[] {
  const parts = el.innerHTML.split(/<br\s*\/?>/i);
  el.innerHTML = parts.map((p) => `<span class="line"><span class="line-in">${p.trim()}</span></span>`).join("");
  return $$(".line-in", el);
}

// ------------------------------------------------------------------ subtle monochrome CLI strip
export function initMarquee(): void {
  const m = $("#marquee");
  if (!m) return;
  const list: [string, string][] = [
    ["claude-code", "Claude Code"],
    ["codex", "Codex"],
    ["gemini", "Gemini CLI"],
    ["opencode", "OpenCode"],
    ["kimi", "Kimi"],
    ["qwen", "Qwen Code"],
    ["cursor", "Cursor Agent"],
    ["pi", "pi"],
    ["factory", "Droid"],
    ["codebuddy", "CodeBuddy"],
    ["qoder", "Qoder"],
    ["omp", "omp"],
    ["hermes", "Hermes"],
    ["copilot", "Copilot"],
    ["amp", "Amp"],
    ["aider", "Aider"],
    ["goose", "Goose"],
    ["cline", "Cline"],
    ["roo", "Roo Code"],
    ["kilo", "Kilo Code"],
    ["crush", "Crush"],
    ["antigravity", "Antigravity"],
    ["kiro", "Kiro"],
    ["devin", "Devin"],
    ["workbuddy", "WorkBuddy"],
    ["iflow", "iFlow"],
    ["openclaw", "OpenClaw"],
    ["zcode", "ZCode"],
    ["minimax", "MiniMax Code"],
    ["mimocode", "MiMo Code"],
    ["dsh", "DeepSeek Harness"],
    ["commandcode", "Command Code"],
    ["reasonix", "Reasonix"],
    ["craft", "Craft Agents"],
    ["crosery", "Crosery Agent"],
    ["prime", "Prime Agent"],
    ["kodu", "Kodu"],
    ["deveco", "DevEco Code"],
    ["shell", "Shell"],
  ];
  m.style.setProperty("--marquee-dur", `${Math.round((list.length * 46) / 14)}s`);
  const track = () =>
    h(
      `<div class="marquee-track">${list
        .map(([v, n]) => `<span class="vendor"><img src="assets/vendors/${v}.webp" alt="" width="22" height="22" loading="lazy" />${n}</span>`)
        .join("")}</div>`,
    );
  m.append(track(), track());
  m.lastElementChild!.setAttribute("aria-hidden", "true");
}

// ------------------------------------------------------------------ compact 3-step self-host commands
export function initCommands(): void {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const input = $<HTMLInputElement>("#server-input");
  const field = $("#server-field");
  const msg = $("#server-msg");
  const admin = $("#srv-admin");
  const key = SITE.serverStorageKey;

  let server: Server | null = null;
  let state: "empty" | "ok" | "invalid" | "example" = "empty";

  const label = (k: CommandKey) =>
    k.startsWith("server")
      ? t("在服务器上运行", "Run on the server")
      : k === "computerInstallWindows"
        ? t("在 PowerShell 里运行", "Run in PowerShell")
        : t("在这台电脑的终端里运行", "Run in this computer's terminal");

  const text = (k: CommandKey) => fillCommand(SITE.commands[k], server, getLang());

  const fill = (box: HTMLElement) => {
    const k = box.dataset.cmd as CommandKey;
    const code = $(".cmd-text", box);
    if (code) code.innerHTML = commandHtml(text(k), commandPrompt(k));
    const lbl = $(".term-label", box);
    if (lbl) lbl.textContent = label(k);
    box.classList.toggle("needs-server", !server && needsServer(SITE.commands[k]));
  };

  const notes = (): Partial<Record<CommandKey, string>> => ({
    serverCompose: t(
      "7420 端口监听 HTTP：适合局域网或挂在已有反向代理后；首次启动打印一次性设置码。",
      "Listens on port 7420 for LAN or behind your reverse proxy; prints a one-time setup code on first start.",
    ),
    serverScript: t(
      "自动配好 HTTPS（Caddy 申请续期证书），请先将域名解析至服务器并开放 80/443。",
      "Configures HTTPS automatically via Caddy — point your domain at the server and open ports 80/443 first.",
    ),
    serverCloudflare: t(
      "无需开放公网端口：传入 Cloudflare Tunnel Token 即可零端口安全暴露。",
      "Zero open ports required: pass your Cloudflare Tunnel token to expose the relay cleanly.",
    ),
    computerInstall: t(
      "以当前普通用户运行，无需 sudo，自动注册并后台保活。",
      "Runs as your user with no sudo, registers this computer, and stays online in the background.",
    ),
    computerInstallWindows: t(
      "支持 Windows 10 1809+ / Windows 11，无需管理员权限。",
      "Supports Windows 10 1809+ and Windows 11 with no administrator rights.",
    ),
  });

  const showNotes = () => {
    const dict = notes();
    const sBox = $("#server-cmd");
    const sNote = $("#server-note");
    if (sBox && sNote) sNote.textContent = dict[sBox.dataset.cmd as CommandKey] ?? "";
    const pBox = $("#pc-cmd");
    const pNote = $("#pc-note");
    if (pBox && pNote) pNote.textContent = dict[pBox.dataset.cmd as CommandKey] ?? "";
  };

  const render = () => {
    $$("[data-cmd]").forEach(fill);
    showNotes();
    const url = `${server?.url ?? `https://${SITE.serverPlaceholder[getLang()]}`}/admin`;
    if (admin) {
      admin.innerHTML = server
        ? `<a href="${esc(url)}" target="_blank" rel="noopener"><code>${esc(url)}</code></a>`
        : `<code>${esc(url)}</code>`;
    }
    if (input) input.placeholder = t("例如 pocket.example.com", "e.g. pocket.example.com");
    if (field) field.dataset.state = state;
    if (msg) {
      const ph = `<mark class="ph">${esc(SITE.serverPlaceholder[getLang()])}</mark>`;
      msg.innerHTML =
        state === "ok"
          ? t(`命令将自动填入 <code>${esc(server!.url)}</code>`, `Commands will use <code>${esc(server!.url)}</code>`)
          : state === "invalid"
            ? t("地址格式无效：请填写域名或 IP（可带 https:// 与端口）", "Invalid address: enter a domain or IP, optionally with https:// and port")
            : state === "example"
              ? t("这是文档示例地址，请替换为你的真实服务器", "That is an example address; enter your own server")
              : t(`尚未填写：命令中的 ${ph} 会自动替换`, `Not set yet: ${ph} in commands updates live`);
    }
  };

  const read = (value: string) => {
    const r = parseServer(value);
    server = r && typeof r === "object" ? r : null;
    state = r === null ? "empty" : typeof r === "object" ? "ok" : r;
  };

  if (input) {
    try {
      const saved = localStorage.getItem(key);
      if (saved) {
        input.value = saved;
        read(saved);
      }
    } catch {}
    input.addEventListener("input", () => {
      read(input.value);
      try {
        if (server) localStorage.setItem(key, input.value.trim());
        else if (state === "empty") localStorage.removeItem(key);
      } catch {}
      render();
    });
  }

  render();
  onLang(render);

  // Step switcher (Relay / Host / Pair)
  const stepTabs = $$<HTMLButtonElement>("[data-deploy-step]");
  const stepPanes = $$<HTMLElement>("[data-deploy-pane]");
  stepTabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const step = btn.dataset.deployStep;
      stepTabs.forEach((b) => {
        const on = b.dataset.deployStep === step;
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-selected", String(on));
      });
      stepPanes.forEach((p) => p.classList.toggle("is-hidden", p.dataset.deployPane !== step));
      ScrollTrigger.refresh();
    });
  });

  // Sub-tabs (Docker/Script/Cloudflare, macOS·Linux/Windows)
  const selectSub = (tab: HTMLElement) => {
    const list = tab.closest<HTMLElement>(".sub-tabs");
    if (!list) return;
    const box = document.getElementById(list.dataset.target || "");
    if (!box || box.dataset.cmd === tab.dataset.tab) return;
    $$<HTMLElement>(".sub-tab", list).forEach((x) => {
      const on = x === tab;
      x.classList.toggle("is-on", on);
      x.setAttribute("aria-selected", String(on));
    });
    box.dataset.cmd = tab.dataset.tab!;
    fill(box);
    showNotes();
  };

  $$<HTMLElement>(".sub-tabs[data-target]").forEach((list) => {
    $$<HTMLElement>(".sub-tab", list).forEach((tab) => {
      tab.addEventListener("click", () => selectSub(tab));
    });
  });

  // Pre-select Windows host tab on Windows visitors
  const plat =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent;
  const winTab = $<HTMLElement>('.sub-tab[data-tab="computerInstallWindows"]');
  if (winTab && /win/i.test(plat)) selectSub(winTab);

  // Copy handlers
  const nudge = () => {
    toast(t("请先在上方填写你的服务器地址", "Enter your relay server address above first"));
    if (field) {
      field.classList.remove("is-nudged");
      void field.offsetWidth;
      field.classList.add("is-nudged");
    }
    input?.focus();
  };

  $$("[data-cmd]").forEach((box) => {
    $(".cmd-copy", box)?.addEventListener("click", async (e) => {
      const btn = e.currentTarget as HTMLElement;
      const k = box.dataset.cmd as CommandKey;
      if (!server && needsServer(SITE.commands[k])) return nudge();
      const ok = await copyText(text(k));
      toast(ok ? t("已复制到剪贴板", "Copied to clipboard") : t("复制失败，请手动选择", "Copy failed; select manually"));
      if (ok) {
        btn.classList.add("is-done");
        setTimeout(() => btn.classList.remove("is-done"), 1400);
      }
    });
  });

  // Wire static external links from SITE config
  $$<HTMLAnchorElement>("[data-href]").forEach((a) => {
    const prop = a.dataset.href as "githubUrl" | "releasesUrl" | "issuesUrl" | "docsUrl" | "licenseUrl" | "opencuUrl";
    if (SITE[prop]) a.href = SITE[prop];
  });

  const qr = $("#qr-ascii");
  if (qr) renderQr(qr, 21, 7);
}

// ------------------------------------------------------------------ reveal
export function initReveal(): void {
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          e.target.classList.add("is-in");
          io.unobserve(e.target);
        }
      }
    },
    { rootMargin: "0px 0px -6% 0px" },
  );
  $$("[data-reveal]").forEach((el) => io.observe(el));
}

// ------------------------------------------------------------------ cinema promo video modal (HLS)
export function initVideo(): void {
  const modal = $("#video-modal");
  const frame = $("#video-frame");
  const video = $<HTMLVideoElement>("#intro-video");
  if (!modal || !frame || !video) return;

  let loading: Promise<boolean> | undefined;
  const load = () =>
    (loading ??= (async () => {
      video.poster = SITE.video.poster;
      frame.style.backgroundImage = `url("${SITE.video.poster}")`;
      if (video.canPlayType("application/vnd.apple.mpegurl")) {
        video.preload = "auto";
        video.src = SITE.video.hls;
        return true;
      }
      try {
        const { default: Hls } = await import("hls.js/light");
        if (!Hls.isSupported()) return false;
        const hls = new Hls({ capLevelToPlayerSize: true, maxBufferLength: 12, maxMaxBufferLength: 24 });
        let retries = 3;
        hls.on(Hls.Events.ERROR, (_e, d) => {
          if (!d.fatal || retries-- <= 0) return;
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else hls.startLoad();
        });
        hls.loadSource(SITE.video.hls);
        hls.attachMedia(video);
        return true;
      } catch {
        return false;
      }
    })());

  const openModal = async () => {
    modal.hidden = false;
    modal.classList.remove("is-hidden");
    document.body.style.overflow = "hidden";
    const ok = await load();
    if (ok && !reducedMotion()) {
      video.currentTime = 0;
      video.muted = false;
      video.play().catch(() => {
        // Autoplay with audio may be blocked by strict browser policies; retry muted so playback always starts.
        video.muted = true;
        video.play().catch(() => {});
      });
    }
  };

  const closeModal = () => {
    video.pause();
    modal.classList.add("is-hidden");
    modal.hidden = true;
    document.body.style.overflow = "";
  };

  $$("[data-play-video]").forEach((btn) => btn.addEventListener("click", () => void openModal()));
  $$("[data-close-video]", modal).forEach((el) => el.addEventListener("click", closeModal));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal.hidden) closeModal();
  });
}

// ------------------------------------------------------------------ downloads hub (protected contract)
type VisitorOs = "macos" | "windows" | "linux" | "android" | "harmony" | "ios";

function detectVisitorOs(): VisitorOs | null {
  const ua = navigator.userAgent || "";
  const plat = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || "";
  const src = `${plat} ${ua}`;
  if (/OpenHarmony|HarmonyOS/i.test(src)) return "harmony";
  if (/Android/i.test(src)) return "android";
  if (/iPhone|iPad|iPod/i.test(src)) return "ios";
  if (/Mac/i.test(src)) return "macos";
  if (/Win/i.test(src)) return "windows";
  if (/Linux|X11/i.test(src)) return "linux";
  return null;
}

export function initDownloads(): void {
  const versionPill = $("#dl-version-pill");
  const notesLink = $<HTMLAnchorElement>("#dl-notes-link");
  const sumsLink = $<HTMLAnchorElement>("#dl-sums-link");
  const assetLinks = $$<HTMLAnchorElement>("a[data-asset]");

  const applyPinned = (version: string) => {
    const clean = version.trim().replace(/^v/i, "") || SITE.latestVersion;
    if (versionPill) versionPill.textContent = `v${clean}`;
    if (notesLink) notesLink.href = `${SITE.releasesUrl}/tag/v${clean}`;
    if (sumsLink) sumsLink.href = `https://github.com/${SITE.repo}/releases/download/v${clean}/SHA256SUMS`;
    // Unchanged platforms retain their original package names. Keep their static
    // links until the API supplies the actual asset URLs for this release.
  };

  applyPinned(SITE.latestVersion);

  const os = detectVisitorOs();
  if (os) {
    for (const card of $$<HTMLElement>(".dl-hub-card[data-os]")) {
      card.classList.toggle("is-recommended", card.dataset.os === os);
    }
  }

  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? window.setTimeout(() => ctrl.abort(), 4500) : 0;
  fetch(`https://api.github.com/repos/${SITE.repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json" },
    ...(ctrl ? { signal: ctrl.signal } : {}),
  })
    .then(async (res) => {
      if (!res.ok) return;
      const data = (await res.json()) as {
        tag_name?: unknown;
        html_url?: unknown;
        assets?: Array<{ name?: unknown; browser_download_url?: unknown }>;
      };
      const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
      if (!tag) return;
      const ver = tag.replace(/^v/i, "");
      if (ver) applyPinned(ver);
      if (notesLink && typeof data.html_url === "string" && data.html_url) {
        notesLink.href = data.html_url;
      }
      const assets = Array.isArray(data.assets) ? data.assets : [];
      const sums = assets.find((x) => x.name === "SHA256SUMS" && typeof x.browser_download_url === "string");
      if (sumsLink && typeof sums?.browser_download_url === "string") {
        sumsLink.href = sums.browser_download_url;
      }
      for (const a of assetLinks) {
        const suffix = a.dataset.asset;
        if (!suffix) continue;
        const found = assets.find(
          (x) => typeof x.name === "string" && x.name.endsWith(suffix) && typeof x.browser_download_url === "string",
        );
        if (found && typeof found.browser_download_url === "string") {
          a.href = found.browser_download_url;
        }
      }
    })
    .catch(() => {
      // Keep deterministic release URLs when GitHub API is unreachable or rate-limited.
    })
    .finally(() => {
      if (timer) window.clearTimeout(timer);
    });
}

// ------------------------------------------------------------------ auto-OS hero installer card sync
export function initDesktopShowcase(): void {
  const titleEl = $("#dl-hero-title");
  const btnEl = $<HTMLAnchorElement>("#dl-hero-primary");
  const labelEl = $("#dl-hero-btn-label");
  if (!titleEl || !btnEl || !labelEl) return;

  const os = detectVisitorOs() ?? "macos";
  const presets = (): Record<VisitorOs, { title: string; label: string; suffix: string }> => ({
    macos: {
      title: "macOS · Apple Silicon",
      label: t("下载 Apple Silicon (.dmg)", "Download for macOS (.dmg)"),
      suffix: "-macos-arm64.dmg",
    },
    windows: {
      title: "Windows · x64",
      label: t("下载安装向导 (.exe)", "Download for Windows (.exe)"),
      suffix: "-windows-x64-setup.exe",
    },
    linux: {
      title: "Linux · x64",
      label: t("下载 AppImage (x64)", "Download AppImage (x64)"),
      suffix: "-linux-x64.AppImage",
    },
    android: {
      title: "Android · arm64",
      label: t("下载 Android (.apk)", "Download APK (arm64)"),
      suffix: "-android-arm64.apk",
    },
    harmony: {
      title: "HarmonyOS NEXT",
      label: t("下载鸿蒙包 (.hap)", "Download HarmonyOS (.hap)"),
      suffix: "-harmonyos-arm64.hap",
    },
    ios: {
      title: "iOS · Sideload",
      label: t("下载侧载包 (.ipa)", "Download iOS (.ipa)"),
      suffix: "-ios-arm64.ipa",
    },
  });

  const sync = () => {
    const p = presets()[os];
    titleEl.textContent = p.title;
    labelEl.textContent = p.label;
    btnEl.dataset.asset = p.suffix;
    const matchCardLink = $<HTMLAnchorElement>(`.dl-hub-card a[data-asset="${p.suffix}"]`);
    btnEl.href = matchCardLink?.href || releaseAssetUrl(p.suffix);
  };

  sync();
  onLang(sync);
}

// ------------------------------------------------------------------ slim nav
export function initNav(): void {
  const nav = $("#nav");
  if (!nav) return;
  let lastY = window.scrollY;
  const onScroll = () => {
    const y = window.scrollY;
    nav.classList.toggle("is-scrolled", y > 20);
    nav.classList.toggle("is-hidden", y > 620 && y > lastY + 5);
    if (y < lastY - 4 || y < 620) nav.classList.remove("is-hidden");
    lastY = y;
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  const links = $$<HTMLAnchorElement>(".nav-links a");
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) {
          links.forEach((a) => a.classList.toggle("is-current", a.getAttribute("href") === `#${e.target.id}`));
        }
      }
    },
    { rootMargin: "-40% 0px -50% 0px" },
  );
  ["workbench-live", "handoff", "craft", "downloads"].forEach((id) => {
    const s = document.getElementById(id);
    if (s) io.observe(s);
  });
}
