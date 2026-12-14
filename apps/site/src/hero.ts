// Living atmospheric pointer/scroll controller, hero3d.ts WebGL bridge,
// and Scroll-Choreographed Real Product Showcase (#workbench-live).
import { onLang, t } from "./i18n";
import { $, $$, finePointer, reducedMotion } from "./util";

type LiveMode = "workbench" | "xiaoyang" | "browser" | "hardware";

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

function watchMediaQuery(query: string, onChange: () => void): void {
  if (typeof window.matchMedia !== "function") return;
  const mq = window.matchMedia(query);
  if (typeof mq.addEventListener === "function") mq.addEventListener("change", onChange);
  else if (typeof mq.addListener === "function") mq.addListener(onChange);
}

function initAtmosphere(): void {
  const root = document.documentElement;
  let targetX = 0;
  let targetY = 0;
  let curX = 0;
  let curY = 0;
  let pointerActive = false;
  let lastMoveAt = 0;
  let rafId = 0;
  let lastTs = 0;
  let scrollRaf = 0;
  let scrollBound = false;
  let pointerBound = false;

  const resetVars = () => {
    targetX = 0;
    targetY = 0;
    curX = 0;
    curY = 0;
    pointerActive = false;
    root.style.setProperty("--px", "0");
    root.style.setProperty("--py", "0");
    root.style.setProperty("--mx", "50%");
    root.style.setProperty("--my", "36%");
    root.style.setProperty("--scroll-p", "0");
  };

  const tick = (now: number) => {
    rafId = 0;
    if (document.hidden || reducedMotion() || !pointerBound) return;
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
    if (!rafId && !document.hidden && !reducedMotion() && pointerBound) {
      lastTs = 0;
      rafId = requestAnimationFrame(tick);
    }
  };

  const onPointerMove = (e: PointerEvent) => {
    if (e.pointerType === "touch" || reducedMotion()) return;
    pointerActive = true;
    lastMoveAt = performance.now();
    targetX = Math.max(-1, Math.min(1, (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1));
    targetY = Math.max(-1, Math.min(1, (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1));
    kick();
  };

  const onPointerLeave = () => {
    pointerActive = false;
  };

  const onVisibilityChange = () => {
    if (document.hidden) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    } else {
      kick();
    }
  };

  const syncScroll = () => {
    scrollRaf = 0;
    if (reducedMotion()) {
      root.style.setProperty("--scroll-p", "0");
      return;
    }
    const max = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
    const p = Math.max(0, Math.min(1, window.scrollY / max));
    root.style.setProperty("--scroll-p", p.toFixed(4));
  };

  const onScroll = () => {
    if (!scrollRaf && !reducedMotion()) scrollRaf = requestAnimationFrame(syncScroll);
  };

  const unbindPointer = () => {
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (pointerBound) {
      window.removeEventListener("pointermove", onPointerMove);
      document.documentElement.removeEventListener("pointerleave", onPointerLeave);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      pointerBound = false;
    }
  };

  const unbindScroll = () => {
    if (scrollRaf) {
      cancelAnimationFrame(scrollRaf);
      scrollRaf = 0;
    }
    if (scrollBound) {
      window.removeEventListener("scroll", onScroll);
      scrollBound = false;
    }
  };

  const syncAtmosphereState = () => {
    if (reducedMotion()) {
      unbindPointer();
      unbindScroll();
      resetVars();
      return;
    }
    if (!scrollBound) {
      window.addEventListener("scroll", onScroll, { passive: true });
      scrollBound = true;
    }
    syncScroll();

    if (finePointer()) {
      if (!pointerBound) {
        window.addEventListener("pointermove", onPointerMove, { passive: true });
        document.documentElement.addEventListener("pointerleave", onPointerLeave);
        document.addEventListener("visibilitychange", onVisibilityChange);
        pointerBound = true;
      }
      kick();
    } else {
      unbindPointer();
      targetX = 0;
      targetY = 0;
      curX = 0;
      curY = 0;
      pointerActive = false;
      root.style.setProperty("--px", "0");
      root.style.setProperty("--py", "0");
      root.style.setProperty("--mx", "50%");
      root.style.setProperty("--my", "36%");
    }
  };

  syncAtmosphereState();
  watchMediaQuery("(prefers-reduced-motion: reduce)", syncAtmosphereState);
  watchMediaQuery("(pointer: fine)", syncAtmosphereState);
}

function initLiveWorkbench(): void {
  const root = $("#workbench-live");
  if (!root) return;

  const tabs = $$<HTMLButtonElement>("[data-live-tab]", root);
  const panels = $$<HTMLElement>("[data-live-panel]", root);
  const scrollyEl = $("#wb-scrolly", root);
  const shellEl = $("#wb-shell", root);
  const modeOrder: LiveMode[] = ["workbench", "xiaoyang", "browser", "hardware"];
  let activeMode: LiveMode = "workbench";

  const setMode = (next: LiveMode) => {
    activeMode = next;
    const idx = Math.max(0, modeOrder.indexOf(next));
    document.documentElement.dataset.scrollyAct = String(idx);
    const manualMode = !scrollyEl || reducedMotion() || window.innerWidth <= 900;
    tabs.forEach((btn) => {
      const on = btn.dataset.liveTab === next;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", String(on));
      if (manualMode) btn.style.setProperty("--chap-p", on ? "1" : "0");
    });
    panels.forEach((p) => {
      p.classList.toggle("is-hidden", p.dataset.livePanel !== next);
    });
  };

  tabs.forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.liveTab as LiveMode;
      if (!next) return;
      setMode(next);
      if (scrollyEl && window.innerWidth > 900 && !reducedMotion()) {
        const trackSpan = scrollyEl.offsetHeight - window.innerHeight;
        if (trackSpan > 220) {
          const anchors = [0.06, 0.34, 0.60, 0.88];
          const idx = Math.max(0, modeOrder.indexOf(next));
          const top = scrollyEl.getBoundingClientRect().top + window.scrollY;
          window.scrollTo({ top: top + trackSpan * anchors[idx], behavior: "smooth" });
        }
      }
    });
  });

  // ---- Scene 2: Xiaoyang Quick-Ask Dock (Protected Locale Contract)
  const xyPromptBtns = $$<HTMLButtonElement>("[data-live-prompt]", root);
  const xyUser = $("#live-xy-user", root);
  const xyThinking = $("#live-xy-thinking", root);
  const xyReply = $("#live-xy-reply", root);
  let activePromptKey = "waiting";
  let isThinking = false;
  let thinkTimer = 0;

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
    for (const btn of xyPromptBtns) btn.classList.toggle("is-on", btn.dataset.livePrompt === activePromptKey);
  };

  const askPrompt = (key: string) => {
    activePromptKey = key;
    clearTimeout(thinkTimer);
    isThinking = true;
    renderActivePrompt();
    const delay = reducedMotion() ? 60 : 520;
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

  // ---- Scroll-Choreographed Zero-Click Story Engine (desktop >= 901px, reduced-motion safe)
  let scrollyRaf = 0;
  const syncScrolly = () => {
    scrollyRaf = 0;
    if (!scrollyEl || reducedMotion() || window.innerWidth <= 900) {
      if (shellEl) shellEl.style.transform = "";
      tabs.forEach((tab) => tab.style.setProperty("--chap-p", tab.classList.contains("is-on") ? "1" : "0"));
      return;
    }
    const rect = scrollyEl.getBoundingClientRect();
    const span = rect.height - window.innerHeight;
    if (span <= 160) return;

    // Gentle 3D entrance settle right before sticky pin locks into viewport.
    if (shellEl) {
      if (rect.top > 0 && rect.top < window.innerHeight * 0.72) {
        const approach = Math.max(0, Math.min(1, rect.top / (window.innerHeight * 0.72)));
        shellEl.style.transform = `perspective(1400px) rotateX(${(approach * 4.2).toFixed(2)}deg) scale(${(1 - approach * 0.025).toFixed(4)})`;
      } else {
        shellEl.style.transform = "";
      }
    }

    if (rect.top > 120) {
      tabs.forEach((tab, i) => tab.style.setProperty("--chap-p", i === 0 ? "0.2" : "0"));
      return;
    }

    const p = Math.max(0, Math.min(1, -rect.top / span));
    const actIdx = Math.min(3, Math.floor(p * 4));
    const local = Math.max(0.08, Math.min(1, p * 4 - actIdx));

    const targetMode = modeOrder[actIdx];
    if (activeMode !== targetMode) setMode(targetMode);
    tabs.forEach((tab, i) => {
      const val = i < actIdx ? 1 : i === actIdx ? local : 0;
      tab.style.setProperty("--chap-p", val.toFixed(3));
    });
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
  watchMediaQuery("(prefers-reduced-motion: reduce)", () => {
    if (scrollyRaf) {
      cancelAnimationFrame(scrollyRaf);
      scrollyRaf = 0;
    }
    syncScrolly();
  });

  // Initial render + language sync
  renderActivePrompt();
  setMode(activeMode);
  syncScrolly();

  onLang(() => {
    renderActivePrompt();
    setMode(activeMode);
  });
}
