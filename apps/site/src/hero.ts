// Hero stage bridge (for hero3d.ts WebGL canvas + architectural fallback)
// & Interactive Live Herdr Pocket Web Cockpit (#workbench-live).
import { onLang, t } from "./i18n";
import { $, $$, reducedMotion } from "./util";

type LiveMode = "workbench" | "xiaoyang" | "browser" | "terminal";

export function initHero(): void {
  const stage = $("#stage");
  const canvasHost = $("#hero-canvas");

  // Automatically fade out the non-WebGL architectural fallback once hero3d.ts mounts canvas.is-ready.
  if (stage && canvasHost) {
    const syncWebGL = () => {
      const ready = Boolean(canvasHost.querySelector("canvas.is-ready"));
      stage.classList.toggle("has-webgl", ready);
    };
    syncWebGL();
    const mo = new MutationObserver(syncWebGL);
    mo.observe(canvasHost, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  }

  initLiveWorkbench();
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
      "左侧按空间折叠多台电脑，点击切换 Agent 实时查看对话、Diff 与原生终端。",
      "Group multi-computer spaces into folders; click any agent to inspect chat, diffs, and live PTY.",
    ),
    xiaoyang: t(
      "云端模型与本地 Agent Harness 自由切换；点击快捷提问，体验小羊居中舞台与思考态。",
      "Switch between cloud LLMs and a bound local Agent Harness on one calm centered stage.",
    ),
    browser: t(
      "按空间隔离网页标签，虚拟光标实时可见；遇登录或验证码，一键「我来接管」即时暂停 AI。",
      "Space-isolated web tabs with a live AI cursor — click Take Over to freeze automation instantly.",
    ),
    terminal: t(
      "电脑与手机同源直连 PTY，点击紧凑键条直接向远端 Agent 发送 Esc、Tab、Ctrl+C 与回车。",
      "Stream real PTY sessions across desktop and phone; tap compact keys to steer remote agents.",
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

  // ---- Panel 1: Split Workbench & Space Folders
  const folderBtn = $<HTMLButtonElement>("#live-folder-toggle", root);
  const folderList = $("#live-folder-children", root);
  if (folderBtn && folderList) {
    folderBtn.addEventListener("click", () => {
      const collapsed = folderList.classList.toggle("is-collapsed");
      folderBtn.setAttribute("aria-expanded", String(!collapsed));
    });
  }

  const agentRows = $$<HTMLButtonElement>("[data-live-agent]", root);
  const wbTitle = $("#live-wb-agent-title", root);
  const wbHost = $("#live-wb-agent-host", root);
  const wbChat = $("#live-wb-chat", root);
  const wbTerm = $("#live-wb-term", root);

  const agentSpecs = (): Record<
    string,
    { title: string; host: string; status: string; chat: string; term: string }
  > => ({
    claude: {
      title: "Claude Code · checkout-api",
      host: "MacBook Pro · worktree/feat-retry",
      status: t("运行中", "Running"),
      chat: t(
        "已补齐 429 指数退避重试与幂等键回归测试，28/28 用例全绿，准备整理变更摘要。",
        "Added 429 exponential backoff and idempotency regression suite — 28/28 tests green.",
      ),
      term: "$ pnpm --filter @api test\n✔ retry-idempotency.test.ts (28/28) 312ms\n✔ git diff --stat: 3 files changed, +148 -19",
    },
    codex: {
      title: "Codex · ai-browser-stream",
      host: "Linux Workstation · P2P 11ms",
      status: t("待确认", "Needs OK"),
      chat: t(
        "轮询压测完成：P95 延迟从 419ms 降至 86ms，是否执行 git push 触发发布流水线？",
        "Loopback bench done: wheel-to-draw P95 419ms → 86ms. Approve git push to trigger CI?",
      ),
      term: "$ node bench/lan-wheel.mjs\n[p95] 85.9ms · draws/s 55.3 · relay 0 B\n? Push branch to origin [y/N] ▌",
    },
    gemini: {
      title: "Gemini CLI · site-redesign",
      host: "Cloud Box · Tokyo",
      status: t("已完成", "Done"),
      chat: t(
        "极简建筑风落地页与 3D 模型场景构建完成，亮暗双主题与窄屏布局验收通过。",
        "Architectural landing page and 3D hero stage built and verified in Light, Dark & narrow viewports.",
      ),
      term: "$ pnpm --dir apps/site build\n✓ dist/index.html 24.8 kB\n✓ built in 1.42s · zero warnings",
    },
  });

  let activeAgent = "claude";
  const renderAgent = (id: string) => {
    activeAgent = id;
    const spec = agentSpecs()[id] ?? agentSpecs().claude;
    agentRows.forEach((r) => r.classList.toggle("is-on", r.dataset.liveAgent === id));
    if (wbTitle) wbTitle.textContent = spec.title;
    if (wbHost) wbHost.textContent = `${spec.host} · ${spec.status}`;
    if (wbChat) wbChat.textContent = spec.chat;
    if (wbTerm) wbTerm.textContent = spec.term;
  };
  agentRows.forEach((r) => {
    r.addEventListener("click", () => {
      if (r.dataset.liveAgent) renderAgent(r.dataset.liveAgent);
    });
  });

  // ---- Panel 2: Xiaoyang Centered Assistant (Cloud vs Local Harness + Grok-Bot Thinking)
  const driverBtns = $$<HTMLButtonElement>("[data-live-driver]", root);
  const driverBadge = $("#live-xy-driver-badge", root);
  const xyPromptBtns = $$<HTMLButtonElement>("[data-live-prompt]", root);
  const xyUser = $("#live-xy-user", root);
  const xyThinking = $("#live-xy-thinking", root);
  const xyReply = $("#live-xy-reply", root);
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
      q: t("谁在等我？", "Who's waiting on me?"),
      a: t(
        "Linux 工作站上的 Codex 跑完压测了，停在推送确认前；MacBook 上的 Claude Code 测试全绿，不需要你管。",
        "Codex on Linux Workstation finished benchmarks and is waiting to push; Claude Code on MacBook passed 28/28 tests.",
      ),
    },
    cost: {
      q: t("今天花了多少？", "What did today cost?"),
      a: t(
        "今日累计 $3.40：checkout-api $1.90（Claude Code）、ai-browser $0.95（Codex）、site-redesign $0.55（Gemini CLI）。",
        "Today's total is $3.40: checkout-api $1.90 (Claude Code), ai-browser $0.95 (Codex), site-redesign $0.55 (Gemini CLI).",
      ),
    },
    watch: {
      q: t("帮我盯紧发布流水线", "Watch the release pipeline"),
      a: t(
        "好，已挂载定时巡检与状态监听。CI 7/7 通过或出现任何红灯，我第一时间发卡片叫你。",
        "On it — watching the CI matrix and release artifacts. I'll alert you the moment it turns green or hits an error.",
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

  // ---- Panel 3: Space AI Browser & Instant Human Takeover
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
        : t("我来接管", "Take Over");
      takeoverBtn.setAttribute("aria-pressed", String(humanTakeover));
    }
  };
  takeoverBtn?.addEventListener("click", () => {
    humanTakeover = !humanTakeover;
    syncBrowserState();
  });

  // ---- Panel 4: Live Cross-Device Terminal & Compact Keybar
  const termLog = $("#live-term-output", root);
  const keyBtns = $$<HTMLButtonElement>("[data-live-key]", root);
  const termLines: string[] = [
    "$ herdr-pocket attach macbook/codex --p2p",
    "[p2p] ChaCha20-Poly1305 direct · 11ms RTT",
    "▶ Running release gate (7/7 suites)...",
  ];
  const syncTerm = () => {
    if (termLog) termLog.textContent = termLines.slice(-6).join("\n");
  };
  keyBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const k = btn.dataset.liveKey || "Enter";
      const response =
        k === "Ctrl+C"
          ? "^C [sent SIGINT to macbook/codex]"
          : k === "Esc"
            ? "[ESC] dismissed menu · returned to prompt"
            : k === "Tab"
              ? "[TAB] autocomplete → pnpm verify:pr"
              : k === "Up"
                ? "[↑] recall: herdr-pocket status --json"
                : "[↵] confirmed · continuing execution";
      termLines.push(`> key(${k})  ${response}`);
      syncTerm();
    });
  });

  // Initial render + language sync
  renderAgent(activeAgent);
  setDriver(activeDriver);
  renderActivePrompt();
  syncBrowserState();
  syncTerm();
  setMode(activeMode);

  onLang(() => {
    renderAgent(activeAgent);
    setDriver(activeDriver);
    renderActivePrompt();
    syncBrowserState();
    setMode(activeMode);
  });
}
