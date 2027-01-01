import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/chrome.css";
import "./styles/hero.css";
import "./styles/mobile.css";
import "./styles/sections.css";
import "./styles/deploy.css";
import "./styles/downloads.css";
import "./styles/modals.css";

import { initHandoff } from "./handoff";
import { initHero } from "./hero";
import { getLang, initI18n, setLang } from "./i18n";
import { initCaptureReader } from "./mobilePreview";
import { initProduct } from "./product";
import {
  initCommands,
  initDesktopShowcase,
  initDownloads,
  initMarquee,
  initNav,
  initReveal,
  initVideo,
} from "./sections";
import { $, $$, afterLoad, finePointer, isNarrow, reducedMotion, slowNetwork } from "./util";

document.documentElement.classList.add("js");

initI18n();
initHandoff();
initProduct();

// Lock site strictly to warm Japanese manga paper light theme.
const root = document.documentElement;
root.dataset.theme = "light";
try {
  localStorage.removeItem("hp-theme");
} catch {}

$("#lang-toggle")?.addEventListener("click", () => setLang(getLang() === "zh" ? "en" : "zh"));

// Pause ambient CSS animations when sections scroll out of viewport.
const offscreen = new IntersectionObserver(
  (entries) => entries.forEach((e) => e.target.classList.toggle("is-offscreen", !e.isIntersecting)),
  { rootMargin: "200px 0px" },
);
$$("main > section, body > footer").forEach((s) => offscreen.observe(s));

initNav();
initCaptureReader();
initHero();
initMarquee();
initCommands();
initDownloads();
initDesktopShowcase();
initVideo();
initReveal();

// Keep the serene paper landing page free of floating wireframe chrome by default.
// Optional WebGL field can be enabled explicitly via ?hero3d=1 with full reactive disposal.
const hero3dOptIn = new URLSearchParams(location.search).has("hero3d");
const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
const hardwareEligible = hero3dOptIn && (navigator.hardwareConcurrency || 4) >= 4 && memory >= 4;
let webglSupported: boolean | null = null;
const canWebGL = () => {
  if (webglSupported !== null) return webglSupported;
  try {
    const c = document.createElement("canvas");
    webglSupported = !!(c.getContext("webgl2") || c.getContext("webgl"));
  } catch {
    webglSupported = false;
  }
  return webglSupported;
};

const heroCanvas = $("#hero-canvas");
if (heroCanvas && hardwareEligible) {
  let disposeHero3D: (() => void) | null = null;
  let inFlightSeq: number | null = null;
  let mountSeq = 0;

  const isHero3DEligible = () => finePointer() && !isNarrow() && !reducedMotion() && !slowNetwork() && canWebGL();

  const syncHero3D = () => {
    if (!isHero3DEligible()) {
      mountSeq += 1;
      inFlightSeq = null;
      if (disposeHero3D) {
        const prev = disposeHero3D;
        disposeHero3D = null;
        prev();
      }
      return;
    }
    if (disposeHero3D || inFlightSeq !== null) return;
    const seq = ++mountSeq;
    inFlightSeq = seq;
    import("./hero3d")
      .then((m) => {
        if (seq !== mountSeq) return;
        inFlightSeq = null;
        if (!isHero3DEligible() || disposeHero3D) return;
        disposeHero3D = m.startHero3D(heroCanvas);
      })
      .catch((err) => {
        if (seq === mountSeq) inFlightSeq = null;
        console.warn("hero 3D disabled:", err);
      });
  };

  const watchMedia = (query: string) => {
    const mq = window.matchMedia(query);
    if (typeof mq.addEventListener === "function") mq.addEventListener("change", syncHero3D);
    else if (typeof mq.addListener === "function") mq.addListener(syncHero3D);
  };
  watchMedia("(prefers-reduced-motion: reduce)");
  watchMedia("(max-width: 900px)");
  watchMedia("(hover: hover) and (pointer: fine)");
  const netConn = (navigator as Navigator & { connection?: EventTarget }).connection;
  netConn?.addEventListener?.("change", syncHero3D);

  afterLoad(syncHero3D);
}
