import { onLang, t } from "./i18n";

/** Optional reference gallery. No full-size capture loads before the reader is opened. */
export function initCaptureReader() {
  const gallery = document.querySelector<HTMLDialogElement>("#capture-reader")!;
  const images = Array.from(gallery.querySelectorAll<HTMLImageElement>("[data-capture]"));
  const fit = gallery.querySelector<HTMLButtonElement>("#read-fit")!;
  const body = gallery.querySelector<HTMLElement>(".read-body")!;
  const opener = document.querySelector<HTMLButtonElement>("[data-zoom=desktop]")!;
  let index = 0;
  function zoom(actual: boolean) {
    fit.setAttribute("aria-pressed", String(actual));
    fit.querySelector("span:last-child")!.textContent = actual ? t("适应窗口", "Fit") : t("原始尺寸", "Actual size");
    body.dataset.zoomed = String(actual);
    body.scrollTo(0, 0);
  }
  function show(next: number) {
    index = (next + images.length) % images.length;
    images.forEach((image, i) => {
      image.hidden = i !== index;
      if (i === index && !image.hasAttribute("src")) image.src = image.dataset.capture!;
    });
    gallery.querySelector("#read-index")!.textContent = (index + 1) + " / " + images.length;
    gallery.querySelector("#read-title")!.textContent = images[index].alt;
    zoom(false);
  }
  opener.onclick = () => {
    show(0);
    gallery.showModal();
    gallery.dispatchEvent(new Event("show-captures"));
  };
  gallery.querySelector<HTMLButtonElement>("#read-prev")!.onclick = () => show(index - 1);
  gallery.querySelector<HTMLButtonElement>("#read-next")!.onclick = () => show(index + 1);
  gallery.querySelector<HTMLButtonElement>("#read-back")!.onclick = () => gallery.close();
  fit.onclick = () => zoom(body.dataset.zoomed !== "true");
  gallery.onkeydown = e => {
    if (e.key === "ArrowLeft") show(index - 1);
    if (e.key === "ArrowRight") show(index + 1);
  };
  gallery.onclick = e => { if (e.target === gallery || e.target === body) gallery.close(); };
  gallery.onclose = () => opener.focus({ preventScroll: true });
  onLang(() => { if (gallery.open) show(index); });
}
