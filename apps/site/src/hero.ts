// Living atmospheric pointer/scroll controller, hero3d.ts WebGL bridge,
// and Scroll-Choreographed Real Product Showcase (#workbench-live).
import { onLang, t } from "./i18n";
import { $, $$, afterLoad, finePointer, isNarrow, reducedMotion, slowNetwork } from "./util";

type LiveMode = "workbench" | "xiaoyang" | "browser" | "hardware";

export function initHero(): void {
  const stage = $("#stage");
  const canvasHost = $("#hero-canvas");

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

// Warm lazy desktop chapter captures after initial page load so scroll transitions do not decode synchronously.
async function prepareChapterImages(root: HTMLElement) {
  if (slowNetwork() || isNarrow() || reducedMotion()) return;
  for (const image of root.querySelectorAll<HTMLImageElement>('.wb-scene-img[loading="lazy"]')) {
    image.decoding = "async";
    image.loading = "eager";
    try {
      await image.decode();
    } catch {
      // Leave fallback image handling intact if any still fails.
    }
  }
}

function initLiveWorkbench(): void {
  const root = $("#workbench-live");
  if (!root) return;

  const tabs = $$<HTMLButtonElement>("[data-live-tab]", root);
  const panels = $$<HTMLElement>("[data-live-panel]", root);
  const notes = $$<HTMLElement>("[data-bench-note]", root);
  const scrollyEl = $("#wb-scrolly", root);
  const shellEl = $("#wb-shell", root);
  const primaryCapture = root.querySelector<HTMLImageElement>("[data-capture]");

  const ensurePrimaryCapture = () => {
    if (primaryCapture && primaryCapture.dataset.capture && !primaryCapture.getAttribute("src")) {
      primaryCapture.src = primaryCapture.dataset.capture;
    }
  };

  if (scrollyEl) {
    afterLoad(() => {
      const io = new IntersectionObserver(
        ([entry]) => {
          if (entry.isIntersecting) {
            io.disconnect();
            ensurePrimaryCapture();
            void prepareChapterImages(root);
          }
        },
        { rootMargin: `0px 0px ${Math.round(window.innerHeight / 2)}px 0px` },
      );
      io.observe(root);
    });
  }

  const modeOrder: LiveMode[] = ["workbench", "xiaoyang", "browser", "hardware"];
  let activeMode: LiveMode = "workbench";

  const setMode = (next: LiveMode) => {
    if (next === "workbench" && root.getBoundingClientRect().top <= window.innerHeight) ensurePrimaryCapture();
    for (const note of notes) note.hidden = note.dataset.benchNote !== next;
    activeMode = next;
    const idx = Math.max(0, modeOrder.indexOf(next));
    document.documentElement.dataset.scrollyAct = String(idx);
    const manualMode = !scrollyEl || reducedMotion() || window.innerWidth <= 900;
    tabs.forEach((btn) => {
      const on = btn.dataset.liveTab === next;
      btn.classList.toggle("is-on", on);
      btn.setAttribute("aria-selected", String(on));
      btn.tabIndex = on ? 0 : -1;
      if (manualMode) btn.style.setProperty("--chap-p", on ? "1" : "0");
      else if (window.innerHeight <= 545) btn.style.setProperty("--chap-p", on ? "1" : "0");
    });
    panels.forEach((p) => {
      p.classList.toggle("is-hidden", p.dataset.livePanel !== next);
    });
  };

  const desktopMq = matchMedia("(min-width: 901px)");
  const syncOrientation = () => {
    tabs[0]?.parentElement?.setAttribute("aria-orientation", desktopMq.matches ? "vertical" : "horizontal");
  };
  syncOrientation();
  desktopMq.addEventListener("change", syncOrientation);

  tabs.forEach((btn, idx) => {
    const mode = btn.dataset.liveTab as LiveMode;
    const panel = panels.find((p) => p.dataset.livePanel === mode);
    if (panel) {
      btn.id = `tab-${mode}`;
      panel.id = `panel-${mode}`;
      btn.setAttribute("aria-controls", panel.id);
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", btn.id);
    }

    btn.addEventListener("keydown", (e) => {
      const nextIndex =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? tabs.length - 1
            : e.key === "ArrowRight" || e.key === "ArrowDown"
              ? (idx + 1) % tabs.length
              : e.key === "ArrowLeft" || e.key === "ArrowUp"
                ? (idx - 1 + tabs.length) % tabs.length
                : -1;
      if (nextIndex < 0) return;
      e.preventDefault();
      tabs[nextIndex].focus({ preventScroll: true });
      tabs[nextIndex].click();
    });

    btn.addEventListener("click", () => {
      const next = btn.dataset.liveTab as LiveMode;
      if (!next) return;
      ensurePrimaryCapture();
      setMode(next);
      if (scrollyEl && window.innerWidth > 900 && window.innerHeight > 545 && !reducedMotion()) {
        const trackSpan = scrollyEl.offsetHeight - window.innerHeight;
        if (trackSpan > 220) {
          const actIdx = Math.max(0, modeOrder.indexOf(next));
          const top = scrollyEl.getBoundingClientRect().top + window.scrollY;
          window.scrollTo({ top: top + trackSpan * ((actIdx + 0.5) / modeOrder.length), behavior: "instant" });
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
      q: t("谁在等我？", "Who needs me?"),
      a: t(
        "工作室那台电脑在等你定深色模式的字色。",
        "The studio session needs a text color for dark mode.",
      ),
    },
    cost: {
      q: t("首页改好了吗？", "Homepage status?"),
      a: t(
        "标题换好了，两种窄屏尺寸都已检查。改动还在本地。",
        "The headline is in. Both narrow layouts passed. Changes are local.",
      ),
    },
    watch: {
      q: t("先别发布", "Hold the release"),
      a: t(
        "好，先保留在工作电脑上，等你确认再发布。",
        "The preview stays on your work computer until you approve it.",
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
    for (const btn of xyPromptBtns) {
      const active = btn.dataset.livePrompt === activePromptKey;
      btn.classList.toggle("is-on", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  };

  const askPrompt = (key: string) => {
    activePromptKey = key;
    clearTimeout(thinkTimer);
    isThinking = true;
    renderActivePrompt();
    const delay = reducedMotion() ? 0 : 260;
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

  // ---- Scroll-Choreographed 4-Chapter Story Engine
  let scrollyRaf = 0;
  const syncScrolly = () => {
    scrollyRaf = 0;
    if (!scrollyEl || reducedMotion() || window.innerWidth <= 900 || window.innerHeight <= 545) {
      if (shellEl) shellEl.style.transform = "";
      tabs.forEach((tab) => tab.style.setProperty("--chap-p", tab.classList.contains("is-on") ? "1" : "0"));
      return;
    }
    const rect = scrollyEl.getBoundingClientRect();
    const span = rect.height - window.innerHeight;
    if (span <= 160) return;

    if (shellEl) {
      if (rect.top > 0 && rect.top < window.innerHeight * 0.72) {
        const approach = Math.max(0, Math.min(1, rect.top / (window.innerHeight * 0.72)));
        shellEl.style.transform = `perspective(1400px) rotateX(${(approach * 4.2).toFixed(2)}deg) scale(${(
          1 -
          approach * 0.025
        ).toFixed(4)})`;
      } else {
        shellEl.style.transform = "";
      }
    }

    if (rect.top > 120) {
      if (activeMode !== modeOrder[0]) setMode(modeOrder[0]);
      tabs.forEach((tab, i) => tab.style.setProperty("--chap-p", i === 0 ? "0.2" : "0"));
      return;
    }

    const p = Math.max(0, Math.min(1, -rect.top / span));
    const actIdx = Math.min(modeOrder.length - 1, Math.floor(p * modeOrder.length));
    const local = Math.max(0.08, Math.min(1, p * modeOrder.length - actIdx));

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
