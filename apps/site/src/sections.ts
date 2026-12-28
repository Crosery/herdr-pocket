import {
  SITE,
  commandHtml,
  commandPrompt,
  fillCommand,
  needsServer,
  parseServer,
  type CommandKey,
  type Server,
} from "./config";
import { getLang, onLang, t } from "./i18n";
import { $, $$, bindTabKeys, copyText, h, reducedMotion } from "./util";

// ------------------------------------------------------------------ 39-tool ecosystem grid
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

  const track = h(
    `<div class="marquee-track">${list
      .map(
        ([v, n]) =>
          `<span class="vendor"><img src="assets/vendors/${v}.webp" alt="" width="22" height="22" loading="lazy" />${n}</span>`,
      )
      .join("")}</div>`,
  );
  m.append(track);

  const toggle = $<HTMLButtonElement>("#vendor-toggle");
  if (!toggle) return;
  const syncToggle = () => {
    const expanded = toggle.getAttribute("aria-expanded") === "true";
    m.dataset.expanded = String(expanded);
    const label = toggle.querySelector("span");
    if (label) label.textContent = expanded ? t("收起", "Show less") : `${t("查看全部", "See all")} (${list.length})`;
  };
  toggle.addEventListener("click", () => {
    toggle.setAttribute("aria-expanded", String(toggle.getAttribute("aria-expanded") !== "true"));
    syncToggle();
  });
  onLang(syncToggle);
  syncToggle();
}

// ------------------------------------------------------------------ 3-step self-host commands
export function initCommands(): void {
  const esc = (s: string) =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const input = $<HTMLInputElement>("#server-input");
  const field = $("#server-field");
  const msg = $("#server-msg");
  const admin = $("#srv-admin");
  const storageKey = SITE.serverStorageKey;

  let server: Server | null = null;
  let state: "empty" | "ok" | "invalid" | "example" = "empty";

  const label = (k: CommandKey) =>
    k.startsWith("server")
      ? t("在服务器上运行", "Run on the server")
      : k === "computerInstallWindows"
        ? t("在 PowerShell 里运行", "Run in PowerShell")
        : t("在这台电脑的终端里运行", "Run in this computer's terminal");

  const text = (k: CommandKey) => fillCommand(SITE.commands[k], server, getLang());
  const copyTokens = new WeakMap<HTMLElement, object>();

  const resetCopy = (box: HTMLElement) => {
    copyTokens.delete(box);
    const btn = $<HTMLElement>(".cmd-copy", box);
    const copyLabel = $(".copy-label", box);
    if (btn) delete btn.dataset.state;
    if (copyLabel) copyLabel.textContent = t("复制", "Copy");
  };

  const fill = (box: HTMLElement) => {
    resetCopy(box);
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
      "自动设好 HTTPS（Caddy 申请续期证书），请先将域名解析至服务器并开放 80/443。",
      "Sets up HTTPS automatically via Caddy — point your domain at the server and open ports 80/443 first.",
    ),
    serverCloudflare: t(
      "在自己的终端替换令牌占位符。不要把令牌填入本页。",
      "Replace the token placeholder in your terminal. Never paste a token on this page.",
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
    input?.setAttribute("aria-invalid", String(state === "example" || state === "invalid"));
    if (input) input.placeholder = t("例如 pocket.example.com", "e.g. pocket.example.com");
    if (field) field.dataset.state = state;
    if (msg) {
      msg.innerHTML =
        state === "ok"
          ? t(`命令将自动填入 <code>${esc(server!.url)}</code>`, `Commands will use <code>${esc(server!.url)}</code>`)
          : state === "invalid"
            ? t(
                "地址格式无效：请填写域名或 IP（可带 https:// 与端口）",
                "Invalid address: enter a domain or IP, optionally with https:// and port",
              )
            : state === "example"
              ? t("这是文档示例地址，请替换为你的真实服务器", "That is an example address; enter your own server")
              : "";
    }
  };

  const read = (value: string) => {
    const r = parseServer(value);
    server = r && typeof r === "object" ? r : null;
    state = r === null ? "empty" : typeof r === "object" ? "ok" : r;
  };

  if (input) {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved) {
        input.value = saved;
        read(saved);
      }
    } catch {}
    input.addEventListener("input", () => {
      read(input.value);
      try {
        if (server) localStorage.setItem(storageKey, server.url);
        else localStorage.removeItem(storageKey);
      } catch {}
      render();
    });
  }

  render();
  onLang(render);

  const stepTabs = $$<HTMLButtonElement>("[data-deploy-step]");
  const stepPanes = $$<HTMLElement>("[data-deploy-pane]");
  stepTabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const step = btn.dataset.deployStep;
      $$("[data-cmd]").forEach(resetCopy);
      stepTabs.forEach((b) => {
        const on = b.dataset.deployStep === step;
        b.classList.toggle("is-on", on);
        b.setAttribute("aria-selected", String(on));
      });
      stepPanes.forEach((p) => p.classList.toggle("is-hidden", p.dataset.deployPane !== step));
    });
  });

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

  const plat =
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent;
  const winTab = $<HTMLElement>('.sub-tab[data-tab="computerInstallWindows"]');
  if (winTab && /win/i.test(plat)) selectSub(winTab);

  const nudge = () => {
    if (state === "empty" && msg) {
      msg.textContent = t("请先填写中继地址，再复制命令。", "Enter the relay address before copying.");
      input?.setAttribute("aria-invalid", "true");
    }
    if (field) {
      field.classList.remove("is-nudged");
      void field.offsetWidth;
      field.classList.add("is-nudged");
    }
    input?.focus({ preventScroll: true });
    input?.scrollIntoView({ block: "center", behavior: "instant" });
  };

  $$("[data-cmd]").forEach((box) => {
    $(".cmd-copy", box)?.addEventListener("click", async (e) => {
      const btn = e.currentTarget as HTMLElement;
      const k = box.dataset.cmd as CommandKey;
      if (!server && needsServer(SITE.commands[k])) return nudge();
      const token = {};
      copyTokens.set(box, token);
      const ok = await copyText(text(k), () => copyTokens.get(box) === token);
      if (copyTokens.get(box) !== token) return;
      btn.dataset.state = ok ? "copied" : "manual";
      const copyLabel = $(".copy-label", btn);
      if (copyLabel) copyLabel.textContent = ok ? t("已复制", "Copied") : t("请手动复制", "Select text");
    });
  });

  $$<HTMLAnchorElement>("[data-href]").forEach((a) => {
    const prop = a.dataset.href as "githubUrl" | "releasesUrl" | "issuesUrl" | "docsUrl" | "licenseUrl" | "opencuUrl";
    if (SITE[prop]) a.href = SITE[prop];
  });

  for (const bar of $$(".deploy-steps-bar, .sub-tabs")) {
    bindTabKeys($$<HTMLButtonElement>("button", bar));
  }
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
  const unavailable = $("#video-unavailable");
  if (!modal || !frame || !video || !unavailable) return;

  const inertSiblings = $$<HTMLElement>("body > main, body > header, body > footer, body > .skip");
  let opener: HTMLElement | null = null;
  let prevOverflow = "";
  let session = 0;
  let cleanup: (() => void) | undefined;

  const stop = () => {
    session += 1;
    video.pause();
    cleanup?.();
    cleanup = undefined;
    video.removeAttribute("src");
    video.load();
  };

  const attachAndPlay = async () => {
    const token = ++session;
    const isAlive = () => token === session && !modal.hidden;
    const fail = () => {
      if (!isAlive()) return;
      stop();
      video.hidden = true;
      unavailable.hidden = false;
    };

    unavailable.hidden = true;
    video.hidden = false;
    video.poster = SITE.video.poster;
    frame.style.backgroundImage = `url("${SITE.video.poster}")`;

    const tryPlay = () => {
      if (!isAlive() || reducedMotion()) return;
      video.currentTime = 0;
      video.muted = false;
      video.play().catch(() => {
        video.muted = true;
        video.play().catch(() => {});
      });
    };

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.addEventListener("error", fail);
      cleanup = () => video.removeEventListener("error", fail);
      video.preload = "auto";
      video.src = SITE.video.hls;
      tryPlay();
      return;
    }

    try {
      const { default: Hls } = await import("hls.js/light");
      if (!isAlive()) return;
      if (!Hls.isSupported()) {
        fail();
        return;
      }
      const hls = new Hls({ capLevelToPlayerSize: true, maxBufferLength: 12, maxMaxBufferLength: 24 });
      let retries = 3;
      hls.on(Hls.Events.ERROR, (_e, d) => {
        if (!d.fatal) return;
        if (retries-- > 0) {
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else hls.startLoad();
        } else {
          fail();
        }
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => tryPlay());
      hls.loadSource(SITE.video.hls);
      hls.attachMedia(video);
      cleanup = () => hls.destroy();
    } catch {
      fail();
    }
  };

  const openModal = (trigger: HTMLElement) => {
    if (!modal.hidden) return;
    opener = trigger;
    prevOverflow = document.body.style.overflow;
    for (const el of inertSiblings) el.inert = true;
    modal.hidden = false;
    modal.classList.remove("is-hidden");
    document.body.style.overflow = "hidden";
    modal.querySelector<HTMLButtonElement>("button[data-close-video]")?.focus({ preventScroll: true });
    void attachAndPlay();
  };

  const closeModal = () => {
    if (modal.hidden) return;
    stop();
    modal.classList.add("is-hidden");
    modal.hidden = true;
    document.body.style.overflow = prevOverflow;
    for (const el of inertSiblings) el.inert = false;
    opener?.focus({ preventScroll: true });
    opener = null;
  };

  $$("[data-play-video]").forEach((btn) => btn.addEventListener("click", () => openModal(btn)));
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
  const versionNumber = $("#dl-version-number");
  const notesLink = $<HTMLAnchorElement>("#dl-notes-link");
  const sumsLink = $<HTMLAnchorElement>("#dl-sums-link");
  const assetLinks = $$<HTMLAnchorElement>("a[data-asset]");

  const os = detectVisitorOs();
  if (os) {
    for (const card of $$<HTMLElement>(".dl-hub-card[data-os]")) {
      card.classList.toggle("is-recommended", card.dataset.os === os);
    }
  }

  if (typeof location !== "undefined" && location.protocol === "file:") return;

  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl && typeof window !== "undefined" ? window.setTimeout(() => ctrl.abort(), 4500) : 0;
  fetch(`https://api.github.com/repos/${SITE.repo}/releases/latest`, {
    headers: { Accept: "application/vnd.github+json" },
    ...(ctrl ? { signal: ctrl.signal } : {}),
  })
    .then(async (res) => {
      if (!res.ok) return;
      const data = (await res.json()) as {
        tag_name?: unknown;
        html_url?: unknown;
        draft?: unknown;
        prerelease?: unknown;
        assets?: Array<{ name?: unknown; browser_download_url?: unknown }>;
      };
      if (data.draft || data.prerelease) return;
      const tag = typeof data.tag_name === "string" ? data.tag_name.trim() : "";
      if (!tag.startsWith("v")) return;
      const ver = tag.slice(1);
      if (versionNumber && ver) versionNumber.textContent = ` v${ver}`;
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
      if (timer && typeof window !== "undefined") window.clearTimeout(timer);
    });
}

// ------------------------------------------------------------------ vertical platform download shelf
export function initDesktopShowcase(): void {
  const tabs = $$<HTMLButtonElement>(".shelf-tabs [data-device]");
  const tabList = $(".shelf-tabs");
  const panels = $$<HTMLElement>(".shelf-pages [data-os]");
  if (!tabList || !tabs.length || tabs.length !== panels.length) return;

  const select = (target: HTMLButtonElement) => {
    for (const btn of tabs) {
      const on = btn === target;
      btn.setAttribute("aria-selected", String(on));
      btn.tabIndex = on ? 0 : -1;
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.os !== target.dataset.device;
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", `os-${panel.dataset.os}`);
    }
  };

  const visitorOs = detectVisitorOs();
  tabList.hidden = false;
  const wideMq = matchMedia("(min-width: 961px)");
  const syncOrientation = () => tabList.setAttribute("aria-orientation", wideMq.matches ? "vertical" : "horizontal");
  syncOrientation();
  wideMq.addEventListener("change", syncOrientation);

  for (const btn of tabs) btn.addEventListener("click", () => select(btn));
  bindTabKeys(tabs);
  select(tabs.find((btn) => btn.dataset.device === visitorOs) ?? tabs[0]);
}

// ------------------------------------------------------------------ slim nav + mobile chapter drawer
export function initNav(): void {
  const nav = $("#nav");
  if (!nav) return;

  let lastY = window.scrollY;
  let anchorY = lastY;
  let goingDown = false;
  nav.addEventListener("focusin", () => nav.classList.remove("is-away"));

  const onScroll = () => {
    const y = window.scrollY;
    nav.classList.toggle("is-scrolled", y > 20);
    const down = y > lastY;
    if (down !== goingDown) anchorY = lastY;
    if (
      y < window.innerHeight / 2 ||
      nav.dataset.open === "true" ||
      nav.matches(":has(:focus-visible)") ||
      (!down && anchorY - y > nav.clientHeight / 4)
    ) {
      nav.classList.remove("is-away");
    } else if (down && y - anchorY > nav.clientHeight) {
      nav.classList.add("is-away");
    }
    goingDown = down;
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
  ["pocket-preview", "workbench-live", "craft", "downloads"].forEach((id) => {
    const section = document.getElementById(id);
    if (section) io.observe(section);
  });

  // Mobile collapsible chapter index
  const menu = $("#chapter-index");
  const toggle = $<HTMLButtonElement>("#chapter-toggle");
  if (!menu || !toggle) return;

  const narrowMq = matchMedia("(max-width: 900px)");
  let open = false;

  const syncDrawer = () => {
    nav.dataset.open = String(open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? t("收起章节", "Close chapters") : t("章节目录", "Chapters"));
    if (open) nav.classList.remove("is-away");
  };

  const closeDrawer = (restoreFocus = false) => {
    if (!open) return;
    open = false;
    syncDrawer();
    if (restoreFocus && narrowMq.matches) toggle.focus({ preventScroll: true });
  };

  toggle.addEventListener("click", (e) => {
    if (open) return closeDrawer(true);
    open = true;
    syncDrawer();
    if (e.detail === 0) menu.querySelector<HTMLAnchorElement>("a")?.focus({ preventScroll: true });
  });

  menu.addEventListener("click", (e) => {
    if (e.target instanceof Element && e.target.closest("a")) closeDrawer();
  });

  const handleOutside = (e: Event) => {
    if (!open || !(e.target instanceof Node)) return;
    if (!toggle.contains(e.target) && !menu.contains(e.target)) closeDrawer();
  };

  nav.addEventListener("keydown", (e) => {
    if (open && e.key === "Escape") {
      e.preventDefault();
      closeDrawer(true);
    }
  });
  document.addEventListener("pointerdown", handleOutside, { capture: true, passive: true });
  document.addEventListener("focusin", handleOutside);
  narrowMq.addEventListener("change", () => closeDrawer());
  onLang(syncDrawer);
  syncDrawer();
}
