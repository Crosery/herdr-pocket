// Living atmospheric pointer/scroll controller, hero3d.ts WebGL bridge,
// and Interactive Live Product Workbench (#workbench-live).
import { SITE } from "./config";
import { onLang, t } from "./i18n";
import { $, $$, finePointer, reducedMotion } from "./util";

type LiveMode = "workbench" | "xiaoyang" | "browser" | "hardware";
type HardwareHost = "mac" | "linux" | "win";

export function initHero(): void {
  const stage = $("#stage");
  const canvasHost = $("#hero-canvas");

  // Crossfade architectural fallback out once hero3d.ts mounts canvas.is-ready.
  if (canvasHost) {
    const syncWebGL = () => {
      const ready = Boolean(canvasHost.querySelector("canvas.is-ready"));
      stage?.classList.toggle("has-webgl", ready);
      document.documentElement.classList.toggle("has-webgl", ready);
    };
    syncWebGL();
    const mo = new MutationObserver(syncWebGL);
    mo.observe(canvasHost, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }

  initAtmosphere();
  initLiveWorkbench();
}

function initAtmosphere(): void {
  if (reducedMotion()) return;
  const root = document.documentElement;
  let pointerRaf = 0;
  let nextX = 52;
  let nextY = 28;

  if (finePointer()) {
    window.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerType === "touch") return;
        nextX = (e.clientX / Math.max(1, window.innerWidth)) * 100;
        nextY = (e.clientY / Math.max(1, window.innerHeight)) * 100;
        if (pointerRaf) return;
        pointerRaf = requestAnimationFrame(() => {
          pointerRaf = 0;
          root.style.setProperty("--mx", `${nextX.toFixed(1)}%`);
          root.style.setProperty("--my", `${nextY.toFixed(1)}%`);
        });
      },
      { passive: true },
    );
  }

  let scrollRaf = 0;
  const syncScroll = () => {
    scrollRaf = 0;
    const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const p = Math.max(0, Math.min(1, window.scrollY / max));
    root.style.setProperty("--scroll-p", p.toFixed(4));
  };
  window.addEventListener(
    "scroll",
    () => {
      if (!scrollRaf) scrollRaf = requestAnimationFrame(syncScroll);
    },
    { passive: true },
  );
  syncScroll();
}

function initLiveWorkbench(): void {
  const root = $("#workbench-live");
  if (!root) return;

  const tabs = $$<HTMLButtonElement>("[data-live-tab]", root);
  const panels = $$<HTMLElement>("[data-live-panel]", root);
  const captionEl = $("#live-wb-caption");
  let activeMode: LiveMode = "workbench";

  const captions = (): Record<LiveMode, string> => ({
    workbench: t(
      "左侧按空间折叠多台电脑，点击切换 Agent 实时查看对话、Diff 与原生终端快捷键条。",
      "Group multi-computer spaces into folders; inspect structured streams, diffs, and live PTY keys side by side.",
    ),
    xiaoyang: t(
      "云端模型与本地 Agent Harness 自由切换；点击快捷提问，体验水墨小羊思考态与日程定时唤醒。",
      "Switch between cloud LLMs and a local Agent Harness on one calm monochrome ink stage with scheduled wakes.",
    ),
    browser: t(
      "按空间隔离网页标签，虚拟光标实时可见；遇登录或验证码，一键「人工接管」即时暂停 AI。",
      "Space-isolated web tabs with a live AI cursor — click Take Over to freeze automation immediately.",
    ),
    hardware: t(
      "实时掌握每台主机的 CPU、内存、GPU 与核心温度，按需一键发起加密直连远程桌面预览。",
      "Monitor live CPU, memory, GPU, and thermal telemetry across hosts and open an encrypted direct desktop preview on demand.",
    ),
  });

  const setMode = (next: LiveMode) => {
    activeMode = next;
    tabs.forEach((btn) => {
      const on = btn.dataset.liveTab === next;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", String(on));
    });
    panels.forEach((p) => {
      p.classList.toggle("is-hidden", p.dataset.livePanel !== next);
    });
    if (captionEl) captionEl.textContent = captions()[next];
  };

  tabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.liveTab as LiveMode;
      if (next) setMode(next);
    });
  });

  // ---- Mode 1: Split Workbench & Space Folders
  const bindFolder = (btnSel: string, listSel: string) => {
    const btn = $<HTMLButtonElement>(btnSel, root);
    const list = $(listSel, root);
    if (!btn || !list) return;
    btn.addEventListener("click", () => {
      const collapsed = list.classList.toggle("is-collapsed");
      btn.setAttribute("aria-expanded", String(!collapsed));
    });
  };
  bindFolder("#live-folder-toggle", "#live-folder-children");
  bindFolder("#live-folder-infra", "#live-folder-infra-list");

  const agentRows = $$<HTMLButtonElement>("[data-live-agent]", root);
  const wbTitle = $("#live-wb-agent-title", root);
  const wbHost = $("#live-wb-agent-host", root);
  const wbChat = $("#live-wb-chat", root);
  const wbDiff = $("#live-wb-diff", root);
  const wbTerm = $("#live-wb-term", root);
  const keyBtns = $$<HTMLButtonElement>("[data-live-key]", root);

  const agentSpecs = (): Record<
    string,
    { title: string; host: string; status: string; chat: string; diff: string; term: string[] }
  > => ({
    claude: {
      title: "Claude Code · checkout-api",
      host: "MacBook Pro · worktree/feat-retry",
      status: t("运行中", "Running"),
      chat: t(
        "已补齐 429 指数退避重试与幂等键回归测试，28/28 用例全绿，准备整理变更摘要。",
        "Added 429 exponential backoff and idempotency regression suite — 28/28 tests green.",
      ),
      diff: "@@ -41,4 +41,6 @@ export async function charge()\n-  return post(url, payload);\n+  return retryWithBackoff(() => post(url, payload), {\n+    idempotencyKey: order.id,\n+  });",
      term: [
        "$ pnpm --filter @api test",
        "✓ retry-idempotency.test.ts (28/28) 312ms",
        "✓ git diff --stat: 3 files changed, +148 -19",
      ],
    },
    codex: {
      title: "Codex · direct-stream",
      host: t("Linux 工作站 · 直连 11ms", "Linux Workstation · direct 11ms"),
      status: t("待确认", "Needs OK"),
      chat: t(
        "加密直连压测完成：P95 延迟从 419ms 降至 86ms，是否执行 git push 触发发布流水线？",
        "Encrypted direct link bench done: P95 latency 419ms → 86ms. Approve git push to trigger CI?",
      ),
      diff: "@@ -102,3 +102,4 @@ export function flushFrame()\n-  queueMicrotask(dispatch);\n+  if (!pending) frameBus.scheduleCoalesced(dispatch);",
      term: [
        "$ node bench/direct-stream.mjs",
        "[direct] ChaCha20-Poly1305 · p95 85.9ms · relay 0 B",
        "? Push branch to origin [y/N] _",
      ],
    },
    gemini: {
      title: "Gemini CLI · site-command",
      host: "Cloud Node · Tokyo",
      status: t("已完成", "Done"),
      chat: t(
        "全视口建筑极简官网与亮暗双主题构建完成，390px 窄屏与无障碍检查全部通过。",
        "Full-viewport architectural site and Light/Dark themes verified cleanly across desktop and 390px mobile.",
      ),
      diff: "@@ -14,3 +14,4 @@ export const THEME_TOKENS\n-  bg: \"#FAFAFA\",\n+  bg: \"#F6F5F1\", // Alabaster porcelain",
      term: [
        "$ pnpm --dir apps/site build",
        "✓ dist/index.html built in 1.18s",
        "✓ 0 errors · 0 horizontal overflow",
      ],
    },
    opencode: {
      title: "OpenCode · edge-relay",
      host: "Edge Relay · Frankfurt",
      status: t("在线巡检", "Monitoring"),
      chat: t(
        "中转证书与令牌哈希校验正常，当前 3 台电脑全部升级至加密直连通道，中转流量 0 B。",
        "Relay TLS and hashed device tokens healthy; all 3 hosts upgraded to encrypted direct channels (0 B relayed).",
      ),
      diff: "@@ -8,2 +8,3 @@ relay.health()\n   active_hosts: 3\n+  direct_upgraded: 3/3",
      term: [
        "$ herdr-pocket status --hosts",
        "macbook-pro   direct 9ms   [ok]",
        "linux-work    direct 11ms  [wait]",
      ],
    },
  });

  let activeAgent = "claude";
  let liveTermLines: string[] = [];

  const renderTerm = () => {
    if (wbTerm) wbTerm.textContent = liveTermLines.slice(-6).join("\n");
  };

  const renderAgent = (id: string) => {
    activeAgent = id;
    const spec = agentSpecs()[id] ?? agentSpecs().claude;
    agentRows.forEach((r) => r.classList.toggle("is-on", r.dataset.liveAgent === id));
    if (wbTitle) wbTitle.textContent = spec.title;
    if (wbHost) wbHost.textContent = `${spec.host} · ${spec.status}`;
    if (wbChat) wbChat.textContent = spec.chat;
    if (wbDiff) wbDiff.textContent = spec.diff;
    liveTermLines = [...spec.term];
    renderTerm();
  };

  agentRows.forEach((r) => {
    r.addEventListener("click", () => {
      if (r.dataset.liveAgent) renderAgent(r.dataset.liveAgent);
    });
  });

  keyBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const k = btn.dataset.liveKey || "Enter";
      const response =
        k === "Ctrl+C"
          ? "^C [sent SIGINT to active session]"
          : k === "Esc"
            ? "[ESC] dismissed prompt menu"
            : k === "Tab"
              ? "[TAB] autocomplete → pnpm verify:pr"
              : k === "Up"
                ? "[↑] recall: herdr-pocket status --json"
                : "[↵] confirmed · continuing run";
      liveTermLines.push(`> key(${k})  ${response}`);
      renderTerm();
    });
  });

  // ---- Mode 2: Xiaoyang Monochrome Ink Companion (Protected Locale Contract)
  const driverBtns = $$<HTMLButtonElement>("[data-live-driver]", root);
  const driverBadge = $("#live-xy-driver-badge", root);
  const xyPromptBtns = $$<HTMLButtonElement>("[data-live-prompt]", root);
  const xyUser = $("#live-xy-user", root);
  const xyThinking = $("#live-xy-thinking", root);
  const xyReply = $("#live-xy-reply", root);
  const xyVideo = $<HTMLVideoElement>("#live-xy-video", root);
  let activeDriver: "cloud" | "harness" = "cloud";
  let activePromptKey = "waiting";
  let isThinking = false;
  let thinkTimer = 0;

  const setDriver = (d: "cloud" | "harness") => {
    activeDriver = d;
    driverBtns.forEach((b) => b.classList.toggle("is-on", b.dataset.liveDriver === d));
    if (driverBadge) {
      driverBadge.textContent =
        d === "cloud"
          ? t("云端模型 · DeepSeek", "Cloud · DeepSeek")
          : t("本地 Agent · Codex", "Local Harness · Codex");
    }
  };
  driverBtns.forEach((b) => {
    b.addEventListener("click", () => {
      const d = b.dataset.liveDriver === "harness" ? "harness" : "cloud";
      setDriver(d);
    });
  });

  const promptAnswers = (): Record<string, { q: string; a: string }> => ({
    waiting: {
      q: t("谁在等我？", "Who is waiting on me?"),
      a: t(
        "Linux 工作站上的 Codex 跑完压测了，停在推送确认前；MacBook 上的 Claude Code 测试全绿，不需要你管。",
        "Codex on Linux Workstation finished benchmarks and is waiting to push; Claude Code on MacBook passed 28/28 tests.",
      ),
    },
    cost: {
      q: t("今天花了多少？", "What did today cost?"),
      a: t(
        "今日累计 $3.40：checkout-api $1.90（Claude Code）、direct-stream $0.95（Codex）、site-command $0.55（Gemini CLI）。",
        "Today's total is $3.40: checkout-api $1.90 (Claude Code), direct-stream $0.95 (Codex), site-command $0.55 (Gemini CLI).",
      ),
    },
    watch: {
      q: t("帮我盯紧发布流水线", "Watch the release pipeline"),
      a: t(
        "好，已挂载定时巡检与状态监听。CI 7/7 通过或出现任何红灯，我第一时间发通知叫你。",
        "On it — watching the CI matrix and release artifacts. I will notify you immediately if anything blocks.",
      ),
    },
  });

  const renderActivePrompt = () => {
    const entry = promptAnswers()[activePromptKey] ?? promptAnswers().waiting;
    if (xyUser) xyUser.textContent = entry.q;
    if (xyThinking) xyThinking.classList.toggle("is-hidden", !isThinking);
    if (xyReply) {
      xyReply.textContent = entry.a;
      xyReply.classList.toggle("is-hidden", isThinking);
    }
    if (xyVideo && !reducedMotion()) {
      const targetSrc = isThinking ? SITE.video.xiaoyangThinking : SITE.video.xiaoyangIdle;
      if (xyVideo.getAttribute("src") !== targetSrc) {
        xyVideo.setAttribute("src", targetSrc);
        xyVideo.play().catch(() => {});
      }
    }
  };

  const askPrompt = (key: string) => {
    activePromptKey = key;
    clearTimeout(thinkTimer);
    isThinking = true;
    renderActivePrompt();
    const delay = reducedMotion() ? 60 : 620;
    thinkTimer = window.setTimeout(() => {
      isThinking = false;
      renderActivePrompt();
    }, delay);
  };
  xyPromptBtns.forEach((b) => {
    b.addEventListener("click", () => {
      if (b.dataset.livePrompt) askPrompt(b.dataset.livePrompt);
    });
  });

  // ---- Mode 3: Space AI Browser & Instant Human Takeover
  const takeoverBtn = $<HTMLButtonElement>("#live-br-takeover", root);
  const brStatus = $("#live-br-status", root);
  const brStage = $("#live-br-stage", root);
  let humanTakeover = false;

  const syncBrowserState = () => {
    if (brStage) brStage.classList.toggle("is-human", humanTakeover);
    if (brStatus) {
      brStatus.textContent = humanTakeover
        ? t("人工接管中 · AI 已立即冻结", "Human control · AI paused")
        : t("AI 操作中 · 虚拟光标实时可见", "AI active · virtual cursor live");
      brStatus.classList.toggle("is-human", humanTakeover);
    }
    if (takeoverBtn) {
      takeoverBtn.textContent = humanTakeover
        ? t("交还 AI 继续", "Resume AI")
        : t("人工接管", "Take Over");
      takeoverBtn.setAttribute("aria-pressed", String(humanTakeover));
    }
  };
  takeoverBtn?.addEventListener("click", () => {
    humanTakeover = !humanTakeover;
    syncBrowserState();
  });

  // ---- Mode 4: Live Hardware Telemetry & 1-Click Direct Remote Desktop
  const hwHostBtns = $$<HTMLButtonElement>("[data-hw-host]", root);
  const hwRtt = $("#live-hw-rtt", root);
  const hwScreenBtn = $<HTMLButtonElement>("#live-hw-screen-btn", root);
  const hwDormant = $("#live-hw-dormant", root);
  const hwLive = $("#live-hw-live", root);
  const hwRemoteHost = $("#hw-remote-host", root);

  let activeHwHost: HardwareHost = "mac";
  let screenOpen = false;

  const hwSpecs = (): Record<
    HardwareHost,
    {
      rtt: string;
      cpu: string;
      cpuPct: number;
      cpuSub: string;
      mem: string;
      memPct: number;
      memSub: string;
      gpu: string;
      gpuPct: number;
      gpuSub: string;
      temp: string;
      tempPct: number;
      tempSub: string;
      screenTitle: string;
    }
  > => ({
    mac: {
      rtt: t("加密直连 9ms", "Direct 9ms"),
      cpu: "34%",
      cpuPct: 34,
      cpuSub: "16-core · 3.8 GHz",
      mem: "41 / 64 GB",
      memPct: 64,
      memSub: "Unified · 64%",
      gpu: "28%",
      gpuPct: 28,
      gpuSub: "Metal · 40-core",
      temp: "52°C",
      tempPct: 52,
      tempSub: "Quiet · 1,450 RPM",
      screenTitle: "MacBook Pro · 2560×1600",
    },
    linux: {
      rtt: t("加密直连 14ms", "Direct 14ms"),
      cpu: "62%",
      cpuPct: 62,
      cpuSub: "24-core · 5.1 GHz",
      mem: "78 / 128 GB",
      memPct: 61,
      memSub: "DDR5 ECC · 61%",
      gpu: "74%",
      gpuPct: 74,
      gpuSub: "CUDA · 18.2 / 24 GB",
      temp: "64°C",
      tempPct: 64,
      tempSub: "Balanced · 1,920 RPM",
      screenTitle: "Linux Workstation · 3840×2160",
    },
    win: {
      rtt: t("加密直连 18ms", "Direct 18ms"),
      cpu: "29%",
      cpuPct: 29,
      cpuSub: "16-core · 4.6 GHz",
      mem: "24 / 64 GB",
      memPct: 38,
      memSub: "DDR5 · 38%",
      gpu: "19%",
      gpuPct: 19,
      gpuSub: "DX12 · 4.1 / 16 GB",
      temp: "47°C",
      tempPct: 47,
      tempSub: "Silent · 1,100 RPM",
      screenTitle: "Windows Studio · 2560×1440",
    },
  });

  const setGauge = (prefix: string, val: string, pct: number, sub: string) => {
    const v = $(`#hw-${prefix}-val`, root);
    const b = $(`#hw-${prefix}-bar`, root);
    const s = $(`#hw-${prefix}-sub`, root);
    if (v) v.textContent = val;
    if (b) b.style.width = `${pct}%`;
    if (s) s.textContent = sub;
  };

  const renderHardware = () => {
    const spec = hwSpecs()[activeHwHost];
    hwHostBtns.forEach((b) => b.classList.toggle("is-on", b.dataset.hwHost === activeHwHost));
    if (hwRtt) hwRtt.textContent = spec.rtt;
    setGauge("cpu", spec.cpu, spec.cpuPct, spec.cpuSub);
    setGauge("mem", spec.mem, spec.memPct, spec.memSub);
    setGauge("gpu", spec.gpu, spec.gpuPct, spec.gpuSub);
    setGauge("temp", spec.temp, spec.tempPct, spec.tempSub);
    if (hwRemoteHost) hwRemoteHost.textContent = spec.screenTitle;
    if (hwDormant) hwDormant.classList.toggle("is-hidden", screenOpen);
    if (hwLive) hwLive.classList.toggle("is-hidden", !screenOpen);
    if (hwScreenBtn) {
      hwScreenBtn.textContent = screenOpen
        ? t("断开桌面预览", "Disconnect Screen")
        : t("发起直连预览", "Open Direct Screen");
      hwScreenBtn.setAttribute("aria-pressed", String(screenOpen));
    }
  };

  hwHostBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.hwHost as HardwareHost;
      if (next) {
        activeHwHost = next;
        renderHardware();
      }
    });
  });

  hwScreenBtn?.addEventListener("click", () => {
    screenOpen = !screenOpen;
    renderHardware();
  });

  // Initial render + language sync
  renderAgent(activeAgent);
  setDriver(activeDriver);
  renderActivePrompt();
  syncBrowserState();
  renderHardware();
  setMode(activeMode);

  onLang(() => {
    renderAgent(activeAgent);
    setDriver(activeDriver);
    renderActivePrompt();
    syncBrowserState();
    renderHardware();
    setMode(activeMode);
  });
}
