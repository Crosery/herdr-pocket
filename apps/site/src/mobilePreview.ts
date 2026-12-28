import { onLang, t } from "./i18n";

type PhoneScreen = "list" | "detail";
type PhoneAppearance = "light" | "dark";

function bindSwipeGesture(
  img: HTMLImageElement,
  canAnimate: () => boolean,
  onSwipe: (next: PhoneScreen) => void,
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
        easing: "cubic-bezier(.2,.75,.3,1)",
      });
    }
    if (committed) {
      moved = true;
      onSwipe(dx < 0 ? "detail" : "list");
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

/** 01 / Mobile interactive light/dark + list/detail screenshot showcase. */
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
  let loadedKey = "";
  let anim: Animation | undefined;

  const canAnimate = () => visible && !motionQuery.matches && !document.hidden && document.hasFocus();

  const stopMotion = () => {
    resetSwipe();
    anim?.cancel();
    section.removeAttribute("data-moving");
  };

  const syncAlt = () => {
    if (!loadedKey) return;
    img.alt = [
      loadedKey.startsWith("list") ? t("会话列表", "Session list") : t("对话详情", "Conversation"),
      loadedKey.endsWith("dark") ? t("深色", "dark") : t("浅色", "light"),
    ].join(" · ");
  };

  const update = async () => {
    const token = ++seq;
    const key = `${screen}-${appearance}`;
    const shouldAnimate = !!loadedKey && canAnimate();
    section.toggleAttribute("data-moving", shouldAnimate);
    anim?.cancel();

    appearanceBtns.forEach((btn) => btn.setAttribute("aria-pressed", String(btn.dataset.appearance === appearance)));
    screenBtns.forEach((btn) => btn.setAttribute("aria-pressed", String(btn.dataset.screen === screen)));
    reloadBtn.hidden = true;

    if (key === loadedKey) {
      img.hidden = false;
      section.ariaBusy = "false";
      return;
    }

    section.ariaBusy = "true";
    const src = `assets/showcase/mobile-${key}.webp`;
    const loader = new Image();
    loader.src = src;
    try {
      await loader.decode();
      if (token !== seq) return;
      const screenChanged = loadedKey.split("-")[0] !== screen;
      section.dataset.picture = key;
      loadedKey = key;
      img.src = src;
      img.hidden = false;
      syncAlt();
      if (shouldAnimate && canAnimate()) {
        const shift = screenChanged ? `translateX(${screen === "list" ? "-4px" : "4px"})` : "none";
        anim = img.animate(
          [
            { opacity: 0.77, transform: shift },
            { opacity: 1, transform: "none" },
          ],
          { duration: 180, easing: "cubic-bezier(.2,.75,.3,1)" },
        );
      }
    } catch {
      if (token !== seq) return;
      img.hidden = true;
      reloadBtn.hidden = false;
    } finally {
      if (token === seq) section.ariaBusy = "false";
    }
  };

  const resetSwipe = bindSwipeGesture(img, canAnimate, (next) => {
    if (screen !== next) {
      screen = next;
      void update();
    }
  });

  appearanceBtns.forEach((btn) =>
    btn.addEventListener("click", () => {
      resetSwipe();
      appearance = (btn.dataset.appearance as PhoneAppearance) || "light";
      void update();
    }),
  );

  screenBtns.forEach((btn) =>
    btn.addEventListener("click", () => {
      resetSwipe();
      screen = (btn.dataset.screen as PhoneScreen) || "list";
      void update();
    }),
  );

  reloadBtn.addEventListener("click", () => {
    void update();
  });

  document.addEventListener("visibilitychange", stopMotion);
  motionQuery.addEventListener("change", stopMotion);
  window.addEventListener("blur", stopMotion);
  onLang(syncAlt);

  new IntersectionObserver(
    ([entry]) => {
      visible = entry.isIntersecting;
      if (visible) {
        if (!loadedKey && section.ariaBusy !== "true" && reloadBtn.hidden) void update();
      } else {
        stopMotion();
      }
    },
    { threshold: 0 },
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
