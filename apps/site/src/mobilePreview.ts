import { onLang, t } from "./i18n";
import { slowNetwork } from "./util";

type PhoneScreen = "list" | "assistant" | "detail";
type PhoneAppearance = "light" | "dark";

const SCREEN_ORDER: readonly PhoneScreen[] = ["list", "assistant", "detail"];
const APPEARANCES: readonly PhoneAppearance[] = ["light", "dark"];

function screenSrc(screen: PhoneScreen, appearance: PhoneAppearance): string {
  return `assets/showcase/mobile-${screen}-${appearance}.webp`;
}

function bindSwipeGesture(
  img: HTMLImageElement,
  canAnimate: () => boolean,
  onStep: (delta: -1 | 1) => void,
): () => void {
  const frame = img.parentElement;
  if (!frame) return () => {};
  let drag: { id: number; x: number; y: number; width: number } | undefined;
  let moved = false;
  let bounce: Animation | undefined;

  const reset = () => {
    drag = undefined;
    frame.style.removeProperty("transform");
    bounce?.cancel();
  };

  img.addEventListener("pointerdown", (e) => {
    reset();
    if (!e.isPrimary) {
      moved = true;
      return;
    }
    moved = false;
    if (e.pointerType !== "mouse") {
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, width: frame.clientWidth };
      img.setPointerCapture(e.pointerId);
    }
  });

  img.addEventListener("pointermove", (e) => {
    if (e.pointerId !== drag?.id) return;
    const dx = e.clientX - drag.x;
    if (Math.abs(dx) <= Math.abs(e.clientY - drag.y)) return;
    if (Math.abs(dx) > drag.width / 16) moved = true;
    if (canAnimate()) {
      frame.style.transform = `translateX(${9 * Math.tanh((dx / drag.width) * 4)}px)`;
    }
  });

  img.addEventListener("pointerup", (e) => {
    if (e.pointerId !== drag?.id) return;
    const dx = e.clientX - drag.x;
    const committed = Math.abs(dx) >= drag.width / 6 && Math.abs(dx) > Math.abs(e.clientY - drag.y);
    const currentTransform = frame.style.transform;
    reset();
    if (currentTransform && canAnimate()) {
      bounce = frame.animate([{ transform: currentTransform }, { transform: "none" }], {
        duration: 180,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      });
    }
    if (committed) {
      moved = true;
      onStep(dx < 0 ? 1 : -1);
    }
  });

  img.addEventListener("lostpointercapture", () => {
    if (drag) reset();
  });

  img.addEventListener("click", (e) => {
    if (moved && e.detail) e.stopPropagation();
    moved = false;
  });

  return reset;
}

/** 01 / Mobile interactive light/dark + list/assistant/detail screenshot showcase. */
export function initMobilePreview(): void {
  const section = document.getElementById("pocket-preview");
  const img = document.querySelector<HTMLImageElement>("#phone-image");
  const reloadBtn = document.getElementById("phone-reload");
  if (!section || !img || !reloadBtn) return;

  const appearanceBtns = section.querySelectorAll<HTMLButtonElement>("[data-appearance]");
  const screenBtns = section.querySelectorAll<HTMLButtonElement>("[data-screen]");
  const motionQuery = matchMedia("(prefers-reduced-motion: reduce)");

  let screen: PhoneScreen = "list";
  let appearance: PhoneAppearance = "light";
  let visible = false;
  let seq = 0;
  let committedKey = "";
  let anim: Animation | undefined;
  let warmed = false;
  const preloadCache = new Map<string, HTMLImageElement>();

  const canAnimate = () => visible && !motionQuery.matches && !document.hidden;

  const stopMotion = () => {
    resetSwipe();
    anim?.cancel();
    section.removeAttribute("data-moving");
  };

  const altFor = (s: PhoneScreen, a: PhoneAppearance): string => {
    const screenLabel =
      s === "list"
        ? t("全部电脑与会话列表", "All computers and sessions")
        : s === "assistant"
          ? t("随身小羊助理", "Mobile Xiaoyang assistant")
          : t("现场确认与回复", "In-context approval and reply");
    return `${screenLabel} · ${a === "dark" ? t("深色", "dark") : t("浅色", "light")}`;
  };

  const syncAlt = () => {
    img.alt = altFor(screen, appearance);
  };

  const warmVariants = () => {
    if (warmed || slowNetwork()) return;
    warmed = true;
    for (const s of SCREEN_ORDER) {
      for (const a of APPEARANCES) {
        const key = `${s}-${a}`;
        if (preloadCache.has(key)) continue;
        const pre = new Image();
        pre.decoding = "async";
        pre.src = screenSrc(s, a);
        preloadCache.set(key, pre);
      }
    }
  };

  const animateSwap = (prevScreen: PhoneScreen | null, nextScreen: PhoneScreen) => {
    if (!prevScreen || !canAnimate()) return;
    const prevIdx = SCREEN_ORDER.indexOf(prevScreen);
    const nextIdx = SCREEN_ORDER.indexOf(nextScreen);
    const shift = prevIdx !== nextIdx ? `translateX(${nextIdx > prevIdx ? "5px" : "-5px"})` : "none";
    anim?.cancel();
    anim = img.animate(
      [
        { opacity: 0.84, transform: shift },
        { opacity: 1, transform: "none" },
      ],
      { duration: 165, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
    );
  };

  const applyView = (forceReload = false) => {
    const token = ++seq;
    const key = `${screen}-${appearance}`;
    const prevScreen = committedKey ? (committedKey.split("-")[0] as PhoneScreen) : null;
    const shouldAnimate = Boolean(committedKey) && canAnimate();

    section.toggleAttribute("data-moving", shouldAnimate);
    anim?.cancel();

    // Update controls, theme surface, and alt synchronously so rapid clicks never desync UI state.
    appearanceBtns.forEach((btn) => btn.setAttribute("aria-pressed", String(btn.dataset.appearance === appearance)));
    screenBtns.forEach((btn) => btn.setAttribute("aria-pressed", String(btn.dataset.screen === screen)));
    section.dataset.picture = key;
    syncAlt();
    reloadBtn.hidden = true;

    const baseSrc = screenSrc(screen, appearance);
    const targetSrc = forceReload ? `${baseSrc}?r=${Date.now()}` : baseSrc;

    if (!forceReload && key === committedKey && img.getAttribute("src") === baseSrc && img.complete && img.naturalWidth > 0) {
      img.hidden = false;
      section.ariaBusy = "false";
      return;
    }

    const finalizeOk = () => {
      if (token !== seq) return;
      committedKey = key;
      img.hidden = false;
      reloadBtn.hidden = true;
      section.ariaBusy = "false";
      animateSwap(prevScreen, screen);
    };

    const finalizeErr = () => {
      if (token !== seq) return;
      img.hidden = true;
      reloadBtn.hidden = false;
      section.ariaBusy = "false";
    };

    section.ariaBusy = "true";
    img.hidden = false;
    img.onload = finalizeOk;
    img.onerror = finalizeErr;
    img.setAttribute("src", targetSrc);

    if (img.complete && img.naturalWidth > 0) {
      finalizeOk();
    }
  };

  const resetSwipe = bindSwipeGesture(img, canAnimate, (delta) => {
    const idx = SCREEN_ORDER.indexOf(screen);
    const nextIdx = Math.max(0, Math.min(SCREEN_ORDER.length - 1, idx + delta));
    if (nextIdx !== idx) {
      screen = SCREEN_ORDER[nextIdx];
      applyView();
    }
  });

  appearanceBtns.forEach((btn) =>
    btn.addEventListener("click", () => {
      resetSwipe();
      const next = btn.dataset.appearance as PhoneAppearance | undefined;
      if (next === "light" || next === "dark") {
        appearance = next;
        warmVariants();
        applyView();
      }
    }),
  );

  screenBtns.forEach((btn) =>
    btn.addEventListener("click", () => {
      resetSwipe();
      const next = btn.dataset.screen as PhoneScreen | undefined;
      if (next && SCREEN_ORDER.includes(next)) {
        screen = next;
        warmVariants();
        applyView();
      }
    }),
  );

  reloadBtn.addEventListener("click", () => applyView(true));

  document.addEventListener("visibilitychange", stopMotion);
  motionQuery.addEventListener("change", stopMotion);
  window.addEventListener("blur", stopMotion);
  onLang(syncAlt);

  // Hydrate initial screen immediately so direct clicks or anchors never see a hidden placeholder.
  applyView();

  new IntersectionObserver(
    ([entry]) => {
      visible = entry.isIntersecting;
      if (visible) {
        warmVariants();
        if (!committedKey && section.ariaBusy !== "true" && reloadBtn.hidden) applyView();
      } else {
        stopMotion();
      }
    },
    { rootMargin: "320px 0px", threshold: 0 },
  ).observe(img.parentElement ?? section);
}

/** Native <dialog> high-resolution capture reader for phone & desktop screenshots. */
export function initCaptureReader(): void {
  const dialog = document.querySelector<HTMLDialogElement>("#capture-reader");
  const fitBtn = document.getElementById("read-fit");
  const titleEl = document.getElementById("read-title");
  const imageEl = document.querySelector<HTMLImageElement>("#read-image");
  const bodyEl = dialog?.querySelector<HTMLElement>(".read-body");
  if (!dialog || !fitBtn || !titleEl || !bodyEl || !imageEl) return;

  const selectors = {
    phone: "#phone-image",
    desktop: ".wb-panel:not(.is-hidden) .wb-scene-img",
  };
  let opener: HTMLElement | null = null;

  const setZoomed = (zoomed: boolean) => {
    fitBtn.setAttribute("aria-pressed", String(zoomed));
    const label = fitBtn.querySelector("span:last-child");
    if (label) label.textContent = zoomed ? t("适应窗口", "Fit") : t("原始尺寸", "Actual size");
    bodyEl.dataset.zoomed = String(zoomed);
    bodyEl.scrollTo({ left: 0, top: 0, behavior: "instant" });
  };

  const openFor = (trigger: HTMLButtonElement) => {
    const isPhone = trigger.dataset.zoom === "phone";
    const source = document.querySelector<HTMLImageElement>(isPhone ? selectors.phone : selectors.desktop);
    if (!source || !source.naturalWidth || source.hidden || dialog.open) return;
    opener = trigger;
    imageEl.src = source.currentSrc || source.src;
    imageEl.alt = source.alt;
    titleEl.textContent = isPhone
      ? source.alt
      : document.querySelector(".wb-chap.is-on strong")?.textContent || t("工作台", "Workbench");
    setZoomed(false);
    dialog.showModal();
  };

  fitBtn.addEventListener("click", () => setZoomed(bodyEl.dataset.zoomed !== "true"));
  dialog.querySelector("#read-back")?.addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog || e.target === bodyEl) dialog.close();
  });
  dialog.addEventListener("close", () => {
    imageEl.removeAttribute("src");
    opener?.focus({ preventScroll: true });
    opener = null;
  });

  for (const trigger of document.querySelectorAll<HTMLButtonElement>("[data-zoom]")) {
    const isPhone = trigger.dataset.zoom === "phone";
    const host = document.getElementById(isPhone ? "pocket-preview" : "workbench-live");
    if (!host) continue;
    trigger.addEventListener("click", () => openFor(trigger));
    const syncDisabled = () => {
      const target = host.querySelector<HTMLImageElement>(isPhone ? selectors.phone : selectors.desktop);
      trigger.disabled = !target || !target.naturalWidth || target.hidden || host.ariaBusy === "true";
    };
    new MutationObserver(syncDisabled).observe(host, {
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-busy", "class", "src", "hidden"],
    });
    host.addEventListener("load", syncDisabled, true);
    host.addEventListener("error", syncDisabled, true);
    host.addEventListener("click", (e) => {
      if (
        !trigger.disabled &&
        e.target instanceof HTMLImageElement &&
        e.target.matches(isPhone ? selectors.phone : selectors.desktop)
      ) {
        openFor(trigger);
      }
    });
    syncDisabled();
  }
}
