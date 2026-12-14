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
  const root = document.documentElement;
  if (reducedMotion()) {
    root.style.setProperty("--px", "0");
    root.style.setProperty("--py", "0");
    root.style.setProperty("--scroll-p", "0");
    return;
  }

  let targetX = 0;
  let targetY = 0;
  let curX = 0;
  let curY = 0;
  let pointerActive = false;
  let lastMoveAt = 0;
  let rafId = 0;
  let lastTs = 0;

  const tick = (now: number) => {
    rafId = 0;
    if (document.hidden) return;
    const dt = lastTs ? Math.min(0.08, (now - lastTs) / 1000) : 0.016;
    lastTs = now;

    // Gentle autonomous naked-eye 3D breathing when pointer is idle so depth is immediately felt.
    const idle = !pointerActive || now - lastMoveAt > 3600;
    const tx = idle ? Math.sin(now * 0.00062) * 0.34 : targetX;
    const ty = idle ? Math.cos(now * 0.00048) * 0.24 : targetY;
    const ease = 1 - Math.exp(-5.5 * dt);
    curX += (tx - curX) * ease;
    curY += (ty - curY) * ease;

    root.style.setProperty("--px", curX.toFixed(4));
    root.style.setProperty("--py", curY.toFixed(4));
    root.style.setProperty("--mx", `${(50 + curX * 32).toFixed(1)}%`);
    root.style.setProperty("--my", `${(36 + curY * 26).toFixed(1)}%`);

    rafId = requestAnimationFrame(tick);
  };

  const kick = () => {
    if (!rafId && !document.hidden) {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  };

  if (finePointer()) {
    window.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerType === "touch") return;
        pointerActive = true;
        lastMoveAt = performance.now();
        targetX = Math.max(-1, Math.min(1, (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1));
        targetY = Math.max(-1, Math.min(1, (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1));
        kick();
      },
      { passive: true },
    );
    document.documentElement.addEventListener("pointerleave", () => {
      pointerActive = false;
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      } else {
        kick();
      }
    });
    kick();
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
  const scrollyEl = $("#wb-scrolly", root);
  const storyStepEl = $("#wb-story-step", root);
  const shellEl = $("#wb-shell", root);
  const brCards = $$<HTMLElement>("[data-br-step]", root);
  const schedCards = $$<HTMLElement>(".lwb-sched-card", root);
  const modeOrder: LiveMode[] = ["workbench", "xiaoyang", "browser", "hardware"];
  let activeMode: LiveMode = "workbench";
  let manualRealLock = false;
  let manualHwHostLock = false;
  let manualScreenLock = false;
  let isRealShot = false;

  const captions = (): Record<LiveMode, string> => ({
    workbench: t(
      "01 / 04 · 左侧按空间折叠多台电脑，继续下滑将无缝切换至实机桌面视图与后续模块。",
      "01 / 04 · Group multi-computer spaces into folders; keep scrolling for the live Retina desktop view and next acts.",
    ),
    xiaoyang: t(
      "02 / 04 · 云端模型与本地 Agent Harness 自由切换，配水墨小羊思考态与日程定时唤醒。",
      "02 / 04 · Switch between cloud LLMs and a local Agent Harness on one calm monochrome ink stage with scheduled wakes.",
    ),
    browser: t(
      "03 / 04 · 按空间隔离网页标签，虚拟光标实时可见；遇登录或验证码，一键人工接管即刻暂停 AI。",
      "03 / 04 · Space-isolated web tabs with a live AI cursor — click Take Over to freeze automation immediately.",
    ),
    hardware: t(
      "04 / 04 · 实时掌握每台主机 CPU、内存、GPU 与温度，继续下滑自动点亮加密直连远程桌面。",
      "04 / 04 · Monitor live CPU, memory, GPU, and thermal telemetry across hosts and stream an encrypted direct desktop on demand.",
    ),
  });

  const setMode = (next: LiveMode) => {
    activeMode = next;
    const idx = Math.max(0, modeOrder.indexOf(next));
    document.documentElement.dataset.scrollyAct = String(idx);
    if (storyStepEl) storyStepEl.textContent = `0${idx + 1} / 04`;
    tabs.forEach((btn) => {
      const on = btn.dataset.liveTab === next;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", String(on));
    });
    panels.forEach((p) => {
      p.classList.toggle("is-hidden", p.dataset.livePanel !== next);
    });
    const rt = $("#live-wb-real-toggle", root);
    rt?.classList.toggle("is-hidden", next !== "workbench");
    if (captionEl) captionEl.textContent = captions()[next];
  };

  tabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.liveTab as LiveMode;
      if (!next) return;
      setMode(next);
      // When desktop sticky scrolly track is active, align scroll offset cleanly with clicked chapter.
      if (scrollyEl && window.innerWidth > 900 && !reducedMotion()) {
        const trackSpan = scrollyEl.offsetHeight - window.innerHeight;
        if (trackSpan > 220) {
          const anchors = [0.04, 0.34, 0.62, 0.86];
          const idx = Math.max(0, modeOrder.indexOf(next));
          const top = scrollyEl.getBoundingClientRect().top + window.scrollY;
          window.scrollTo({ top: top + trackSpan * anchors[idx], behavior: "smooth" });
        }
      }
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
  const wbTool = $("#live-wb-tool", root);
  const wbChat = $("#live-wb-chat", root);
  const wbDiff = $("#live-wb-diff", root);
  const wbTerm = $("#live-wb-term", root);
  const wbAsk = $("#live-wb-ask", root);
  const wbAskBadge = $("#live-wb-ask-badge", root);
  const wbAskQ = $("#live-wb-ask-q", root);
  const wbOpt1 = $("#live-wb-opt1", root);
  const wbOpt2 = $("#live-wb-opt2", root);
  const wbSbPending = $("#live-wb-sb-pending", root);
  const approveBtns = $$<HTMLButtonElement>("[data-live-approve]", root);
  const realToggle = $<HTMLButtonElement>("#live-wb-real-toggle", root);
  const interactiveView = $("#live-wb-interactive", root);
  const realShotView = $("#live-wb-real-shot", root);
  const keyBtns = $$<HTMLButtonElement>("[data-live-key]", root);

  const agentSpecs = (): Record<
    string,
    {
      title: string;
      host: string;
      status: string;
      tool: string;
      chat: string;
      diff: string;
      askQ: string;
      opt1: string;
      opt2: string;
      term: string[];
    }
  > => ({
    claude: {
      title: t("backend · 重构登录回调与权限校验", "backend · OAuth callback & token guard"),
      host: "~/work/demo-app · MacBook Pro",
      status: t("需要你", "Needs OK"),
      tool: t("读取文件 auth/callback.ts · 校验 state 空参数与令牌重放", "Read auth/callback.ts · empty state & replay audit"),
      chat: t(
        "旧回调允许空 state 参数，已补齐严格校验与 28/28 回归测试。请选择下一步兼容策略：",
        "Legacy callback accepted empty state. Added strict guard + 28/28 regressions. Pick rollout policy:",
      ),
      diff: "@@ -41,4 +41,6 @@ function verifyOAuth(req)\n-  if (!req.state) return next();\n+  if (!req.state) throw new AuthError(\"NO_STATE\");\n+  await assertNonceFresh(req.state);",
      askQ: t("确认 OAuth state 空参数兼容策略", "Confirm OAuth empty-state policy"),
      opt1: t("严格校验 state 并拒绝旧令牌", "Reject empty state & old tokens strictly"),
      opt2: t("开启 7 天兼容过渡期并记录告警日志", "7-day grace window with audit warnings"),
      term: [
        "$ pnpm --filter @api test auth/callback.test.ts",
        "✓ rejects empty state & replayed nonce (28/28) 312ms",
        "✓ git diff --stat: 3 files changed, +148 -19",
        "────────────────────────────────────────────",
        "~/work/demo-app $ tail -f relay.log",
        "[info] listening on :7420 · 2 hosts online",
        "[direct] ChaCha20-Poly1305 · 11ms · relay 0 B",
        "● waiting for confirmation [1/2] _",
      ],
    },
    codex: {
      title: t("direct-stream · 加密直连压测与 CI 回归", "direct-stream · Encrypted direct bench & CI"),
      host: t("Linux 工作站 · 直连 11ms", "Linux Workstation · direct 11ms"),
      status: t("运行中", "Running"),
      tool: t("运行命令 node bench/direct-stream.mjs · 60Mbps/8ms 回环压测", "Run node bench/direct-stream.mjs · 60Mbps/8ms"),
      chat: t(
        "加密直连压测完成：P95 延迟从 419ms 降至 86ms，4800px 滚动无丢帧。是否推送分支触发 CI？",
        "Direct link bench complete: P95 419ms → 86ms, zero drops over 4800px scroll. Push to CI?",
      ),
      diff: "@@ -102,3 +102,4 @@ export function flushFrame()\n-  queueMicrotask(dispatch);\n+  if (!pending) frameBus.scheduleCoalesced(dispatch);",
      askQ: t("是否推送压测分支并触发 7 平台 CI？", "Push branch to trigger 7-platform CI?"),
      opt1: t("立即 git push 并监听全部 CI 作业", "Push now and watch all 7 CI jobs"),
      opt2: t("先在本地跑完 200 轮混沌断线复测", "Run 200 local disconnect rounds first"),
      term: [
        "$ node bench/direct-stream.mjs --runs 12",
        "[direct] ChaCha20-Poly1305 · p95 85.9ms · relay 0 B",
        "[scroll] 12/12 runs exact 4800px · 0 reversals",
        "[idle]   8/8 stationary captures · 1 frame then quiet",
        "────────────────────────────────────────────",
        "$ git status -sb",
        "## perf/direct-stream  M apps/hostd/src/direct.ts",
        "? Push branch to origin [y/N] _",
      ],
    },
    gemini: {
      title: t("site-command · 日漫极简官网与全端验收", "site-command · Manga light site & parity"),
      host: "Cloud Node · Tokyo",
      status: t("已完成", "Done"),
      tool: t("构建校验 pnpm --dir apps/site build · 9 组视口溢出检测", "Build apps/site · 9 viewport overflow sweep"),
      chat: t(
        "黑白日漫风官网与 45 秒宣传片构建通过，320–1920px 全视口 0px 溢出，可直接发布至 Pages。",
        "Monochrome manga site & 45s promo built cleanly — 0px overflow across 320–1920px.",
      ),
      diff: "@@ -14,3 +14,4 @@ export const PAPER_TOKENS\n-  bg: \"#FAFAFA\",\n+  bg: \"#F8F7F3\", // Warm manga washi paper",
      askQ: t("确认发布新版官网并同步版本说明？", "Publish updated site and release notes?"),
      opt1: t("立即合入主分支并发布 GitHub Pages", "Merge to main and publish Pages"),
      opt2: t("先导出 1440px 与 390px 对比截图", "Capture 1440px & 390px stills first"),
      term: [
        "$ pnpm --dir apps/site build",
        "✓ dist/index.html built in 1.08s",
        "✓ 48/48 viewport checks · 0px horizontal overflow",
        "✓ 15/15 brand mirrors SHA-256 parity PASS",
        "────────────────────────────────────────────",
        "$ pnpm verify:hygiene",
        "PASS: 0 leak findings · 0 test-quality violations",
        "● ready to merge _",
      ],
    },
    opencode: {
      title: t("edge-relay · 自托管中继与令牌健康巡检", "edge-relay · Self-hosted relay & token health"),
      host: "Edge Relay · Frankfurt",
      status: t("在线巡检", "Monitoring"),
      tool: t("执行巡检 herdr-pocket status --hosts · 校验证书与直连率", "Run herdr-pocket status --hosts"),
      chat: t(
        "中转证书与设备令牌哈希校验正常，3 台受控电脑已全部升级为加密直连通道，中转流量 0 B。",
        "TLS & hashed device tokens healthy; all 3 hosts upgraded to encrypted direct channels (0 B relayed).",
      ),
      diff: "@@ -8,2 +8,3 @@ relay.health()\n   active_hosts: 3\n+  direct_upgraded: 3/3",
      askQ: t("是否将本轮巡检报告写入今日例行汇总？", "Archive health report into Today digest?"),
      opt1: t("写入汇总并同步小羊助理", "Save digest & notify Xiaoyang"),
      opt2: t("仅保留中继本地审计日志", "Keep local relay audit log only"),
      term: [
        "$ herdr-pocket status --hosts",
        "macbook-pro   direct 9ms    v0.3.26  [online]",
        "linux-work    direct 11ms   v0.3.26  [online]",
        "cloud-node    direct 18ms   v0.3.26  [online]",
        "────────────────────────────────────────────",
        "[relay] hashed tokens: 5/5 valid · 0 plaintext",
        "[relay] relayed media bytes: 0 B",
        "● watching fleet health _",
      ],
    },
  });

  let activeAgent = "claude";
  let liveTermLines: string[] = [];
  const approvedAgents = new Set<string>();

  const renderTerm = () => {
    if (wbTerm) wbTerm.textContent = liveTermLines.slice(-8).join("\n");
  };

  const renderAgent = (id: string) => {
    activeAgent = id;
    const spec = agentSpecs()[id] ?? agentSpecs().claude;
    agentRows.forEach((r) => r.classList.toggle("is-on", r.dataset.liveAgent === id));
    if (wbTitle) wbTitle.textContent = spec.title;
    if (wbHost) wbHost.textContent = `${spec.host} · ${spec.status}`;
    if (wbTool) wbTool.textContent = spec.tool;
    if (wbChat) wbChat.textContent = spec.chat;
    if (wbDiff) wbDiff.textContent = spec.diff;
    if (wbAskQ) wbAskQ.textContent = spec.askQ;
    if (wbOpt1) wbOpt1.textContent = spec.opt1;
    if (wbOpt2) wbOpt2.textContent = spec.opt2;
    const done = approvedAgents.has(id);
    wbAsk?.classList.toggle("is-approved", done);
    if (wbAskBadge) {
      wbAskBadge.textContent = done ? t("已确认 · 执行中", "Approved · Running") : t("需要你确认", "Needs Approval");
    }
    if (wbSbPending) {
      const remaining = approvedAgents.has("claude") ? 0 : 1;
      wbSbPending.textContent =
        remaining === 0 ? t("0 条待处理 · 全部畅通", "0 pending · All clear") : t("1 条待处理", "1 pending");
    }
    liveTermLines = [...spec.term];
    renderTerm();
  };

  agentRows.forEach((r) => {
    r.addEventListener("click", () => {
      if (r.dataset.liveAgent) renderAgent(r.dataset.liveAgent);
    });
  });

  approveBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const choice = btn.dataset.liveApprove || "1";
      approvedAgents.add(activeAgent);
      wbAsk?.classList.add("is-approved");
      if (wbAskBadge) wbAskBadge.textContent = t(`已选方案 ${choice} · 继续执行`, `Option ${choice} sent · Running`);
      if (wbSbPending && activeAgent === "claude") {
        wbSbPending.textContent = t("0 条待处理 · 全部畅通", "0 pending · All clear");
      }
      liveTermLines.push(
        t(`> approve(#${choice})  ✓ 已送入原生终端，继续执行任务`, `> approve(#${choice})  ✓ delivered to PTY, resuming run`),
      );
      renderTerm();
    });
  });

  const setRealView = (nextReal: boolean) => {
    if (!realToggle || !interactiveView || !realShotView) return;
    isRealShot = nextReal;
    realToggle.setAttribute("aria-pressed", String(nextReal));
    realToggle.classList.toggle("is-on", nextReal);
    realToggle.textContent = nextReal ? t("返回交互演练", "Live Interactive") : t("实机截图", "Real Capture");
    interactiveView.classList.toggle("is-hidden", nextReal);
    realShotView.classList.toggle("is-hidden", !nextReal);
    const side = $(".lwb-side", root);
    side?.classList.toggle("is-hidden", nextReal);
    const panel = $('[data-live-panel="workbench"]', root);
    panel?.classList.toggle("is-real-shot", nextReal);
  };

  if (realToggle && interactiveView && realShotView) {
    realToggle.addEventListener("click", () => {
      manualRealLock = true;
      setRealView(!isRealShot);
    });
  }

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
        manualHwHostLock = true;
        activeHwHost = next;
        renderHardware();
      }
    });
  });

  hwScreenBtn?.addEventListener("click", () => {
    manualScreenLock = true;
    screenOpen = !screenOpen;
    renderHardware();
  });

  // ---- Scroll-Choreographed Zero-Click Story Engine (desktop >= 901px, reduced-motion safe)
  let scrollyRaf = 0;
  const syncScrolly = () => {
    scrollyRaf = 0;
    if (!scrollyEl || reducedMotion() || window.innerWidth <= 900) {
      if (shellEl) shellEl.style.transform = "";
      tabs.forEach((tab) => tab.style.setProperty("--tab-p", "1"));
      return;
    }
    const rect = scrollyEl.getBoundingClientRect();
    const span = rect.height - window.innerHeight;
    if (span <= 160) return;

    // Gentle 3D entrance settle right before sticky pin locks into viewport.
    if (shellEl) {
      if (rect.top > 0 && rect.top < window.innerHeight * 0.72) {
        const approach = Math.max(0, Math.min(1, rect.top / (window.innerHeight * 0.72)));
        shellEl.style.transform = `perspective(1400px) rotateX(${(approach * 4.5).toFixed(2)}deg) scale(${(1 - approach * 0.028).toFixed(4)})`;
      } else {
        shellEl.style.transform = "";
      }
    }

    // Only auto-drive acts once user enters the scrolly track.
    if (rect.top > 120) {
      tabs.forEach((tab, i) => tab.style.setProperty("--tab-p", i === 0 ? "0.18" : "0"));
      return;
    }

    const p = Math.max(0, Math.min(1, -rect.top / span));
    let actIdx = 0;
    let local = 0;
    if (p < 0.28) {
      actIdx = 0;
      local = p / 0.28;
    } else if (p < 0.54) {
      actIdx = 1;
      local = (p - 0.28) / 0.26;
    } else if (p < 0.78) {
      actIdx = 2;
      local = (p - 0.54) / 0.24;
    } else {
      actIdx = 3;
      local = (p - 0.78) / 0.22;
    }

    const targetMode = modeOrder[actIdx];
    if (activeMode !== targetMode) setMode(targetMode);
    tabs.forEach((tab, i) => {
      const val = i < actIdx ? 1 : i === actIdx ? Math.max(0.08, Math.min(1, local)) : 0;
      tab.style.setProperty("--tab-p", val.toFixed(3));
    });

    // Sub-act animated reveals — zero clicks required!
    if (actIdx === 0 && !manualRealLock) {
      const wantReal = local >= 0.54;
      if (isRealShot !== wantReal) setRealView(wantReal);
    } else if (actIdx === 1 && schedCards.length >= 2) {
      const secondActive = local >= 0.52;
      schedCards[0]?.classList.toggle("is-active", !secondActive);
      schedCards[1]?.classList.toggle("is-active", secondActive);
    } else if (actIdx === 2 && brCards.length > 0) {
      const focusIdx = local < 0.34 ? 0 : local < 0.68 ? 1 : 2;
      brCards.forEach((c, i) => c.classList.toggle("is-focus", i === focusIdx));
    } else if (actIdx === 3) {
      let dirty = false;
      if (!manualHwHostLock) {
        const wantHost: HardwareHost = local >= 0.44 ? "linux" : "mac";
        if (activeHwHost !== wantHost) {
          activeHwHost = wantHost;
          dirty = true;
        }
      }
      if (!manualScreenLock) {
        const wantScreen = local >= 0.44;
        if (screenOpen !== wantScreen) {
          screenOpen = wantScreen;
          dirty = true;
        }
      }
      if (dirty) renderHardware();
    }
  };

  window.addEventListener(
    "scroll",
    () => {
      if (!scrollyRaf) scrollyRaf = requestAnimationFrame(syncScrolly);
    },
    { passive: true },
  );
  window.addEventListener("resize", () => {
    if (!scrollyRaf) scrollyRaf = requestAnimationFrame(syncScrolly);
  });

  // Initial render + language sync
  renderAgent(activeAgent);
  setDriver(activeDriver);
  renderActivePrompt();
  syncBrowserState();
  renderHardware();
  setMode(activeMode);
  setRealView(isRealShot);
  syncScrolly();

  onLang(() => {
    renderAgent(activeAgent);
    setDriver(activeDriver);
    renderActivePrompt();
    syncBrowserState();
    renderHardware();
    setMode(activeMode);
    setRealView(isRealShot);
  });
}
