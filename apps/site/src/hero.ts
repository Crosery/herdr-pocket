// Living atmospheric pointer/scroll controller, hero3d.ts WebGL bridge,
// and Scroll-Choreographed Real Product Showcase (#workbench-live).
import { onLang, t } from "./i18n";
import { $, $$, afterLoad, finePointer, isNarrow, reducedMotion, slowNetwork } from "./util";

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
  // Inherited custom properties on <html> invalidate the entire workbench.
  // Move only the three layers that follow the pointer. CSS interpolates their
  // transforms, and the 3D field and floating illustration own idle motion.
  const sky = $(".atmo-manga-sky");
  const beams = $(".atmo-beams");
  const grid = $(".atmo-grid");
  const stage = $(".hero-3d-stage");
  let x = 0;
  let y = 0;
  let pointerDirty = false;
  let scrollDirty = false;
  let frame = 0;

  function paint() {
    frame = 0;
    if (document.hidden) return;
    if (scrollDirty) {
      scrollDirty = false;
      const range = Math.max(1, document.documentElement.scrollHeight - window.innerHeight);
      const progress = String(Math.max(0, Math.min(1, window.scrollY / range)));
      sky?.style.setProperty("--scroll-p", progress);
      grid?.style.setProperty("--scroll-p", progress);
    }
    if (pointerDirty) {
      pointerDirty = false;
      for (const layer of [sky, beams]) {
        layer?.style.setProperty("--px", String(x));
        layer?.style.setProperty("--py", String(y));
      }
      if (stage) stage.style.transform = `rotateY(${x * 7.5}deg) rotateX(${-y * 5.2}deg)`;
    }
  }

  function schedule() {
    if (!frame && !document.hidden) frame = requestAnimationFrame(paint);
  }
  function onScroll() {
    scrollDirty = true;
    schedule();
  }
  function move(nextX: number, nextY: number) {
    if (nextX === x && nextY === y) return;
    x = nextX;
    y = nextY;
    pointerDirty = true;
    schedule();
  }
  function onPointerMove(e: PointerEvent) {
    if (e.pointerType === "touch") return;
    move(
      Math.max(-1, Math.min(1, (e.clientX / Math.max(1, window.innerWidth)) * 2 - 1)),
      Math.max(-1, Math.min(1, (e.clientY / Math.max(1, window.innerHeight)) * 2 - 1)),
    );
  }
  function center() {
    move(0, 0);
  }
  function cancel() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
  }
  function onVisibilityChange() {
    if (document.hidden) cancel();
    else onScroll();
  }
  function syncAtmosphereState() {
    cancel();
    window.removeEventListener("pointermove", onPointerMove);
    document.documentElement.removeEventListener("pointerleave", center);
    window.removeEventListener("blur", center);
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("resize", onScroll);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    x = y = 0;
    pointerDirty = scrollDirty = false;
    for (const layer of [sky, beams]) {
      layer?.style.removeProperty("--px");
      layer?.style.removeProperty("--py");
    }
    if (stage) stage.style.transform = "";
    if (reducedMotion()) {
      sky?.style.removeProperty("--scroll-p");
      grid?.style.removeProperty("--scroll-p");
      return;
    }
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll);
    document.addEventListener("visibilitychange", onVisibilityChange);
    if (finePointer()) {
      window.addEventListener("pointermove", onPointerMove, { passive: true });
      document.documentElement.addEventListener("pointerleave", center);
      window.addEventListener("blur", center);
    }
    onScroll();
  }

  syncAtmosphereState();
  watchMediaQuery("(prefers-reduced-motion: reduce)", syncAtmosphereState);
  watchMediaQuery("(hover: hover) and (pointer: fine)", syncAtmosphereState);
}

// A hidden lazy panel otherwise starts its first Retina decode on the exact
// frame that makes it visible. Warm only the three automatic chapters, after
// the initial page load. Failed decodes leave the normal image fallback intact.
async function prepareChapterImages(root: HTMLElement) {
  if (slowNetwork() || isNarrow() || reducedMotion()) return;
  for (const image of root.querySelectorAll<HTMLImageElement>('.wb-scene-img[loading="lazy"]')) {
    image.decoding = "async";
    image.loading = "eager";
    try {
      await image.decode();
    } catch {
      // A missing or unsupported image must not block subsequent panels.
    }
  }
}

function initLiveWorkbench(): void {
  const root = $("#workbench-live");
  if (!root) return;

  const tabs = $$<HTMLButtonElement>("[data-live-tab]", root);
  const panels = $$<HTMLElement>("[data-live-panel]", root);
  const scrollyEl = $("#wb-scrolly", root);
  const shellEl = $("#wb-shell", root);
  if (scrollyEl) afterLoad(() => void prepareChapterImages(root));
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
