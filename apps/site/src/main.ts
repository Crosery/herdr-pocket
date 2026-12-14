import "./styles/base.css";
import "./styles/sections.css";
import "./styles/phone.css";

import { gsap } from "gsap";
import { ScrollTrigger } from "gsap/ScrollTrigger";
import Lenis from "lenis";
import { initI18n, setLang, getLang, onLang } from "./i18n";
import { initHero } from "./hero";
import {
  initCommands,
  initDesktopShowcase,
  initDownloads,
  initMarquee,
  initNav,
  initReveal,
  initVideo,
  wrapTitleLines,
} from "./sections";
import { $, $$, afterLoad, finePointer, isNarrow, reducedMotion, slowNetwork } from "./util";

gsap.registerPlugin(ScrollTrigger);
document.documentElement.classList.add("js");

initI18n();

// ---- smooth wheel scrolling on desktop pointer devices
let lenis: Lenis | null = null;
if (!reducedMotion() && finePointer()) {
  lenis = new Lenis({ lerp: 0.1, smoothWheel: true, anchors: { offset: -72 } });
  lenis.on("scroll", ScrollTrigger.update);
  gsap.ticker.add((time) => lenis!.raf(time * 1000));
  gsap.ticker.lagSmoothing(0);
} else if (!reducedMotion()) {
  document.addEventListener("click", (e) => {
    const a = (e.target as Element).closest<HTMLAnchorElement>('a[href^="#"]');
    const target = a && !a.classList.contains("skip") ? document.getElementById(a.hash.slice(1)) : null;
    if (!target) return;
    e.preventDefault();
    target.scrollIntoView({ behavior: "smooth" });
  });
}

// ---- instant, stutter-free theme + language switches
const root = document.documentElement;
const themeMeta = () => document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
const setTheme = (next: "light" | "dark") => {
  root.dataset.theme = next;
  try {
    localStorage.setItem("hp-theme", next);
  } catch {}
  themeMeta().forEach((m) => (m.content = next === "dark" ? "#090A0D" : "#F6F5F1"));
};

$("#theme-toggle")?.addEventListener("click", () => {
  const next = root.dataset.theme === "dark" ? "light" : "dark";
  if (document.startViewTransition && finePointer() && !reducedMotion()) {
    document.startViewTransition(() => setTheme(next));
  } else {
    setTheme(next);
  }
});

$("#lang-toggle")?.addEventListener("click", () => setLang(getLang() === "zh" ? "en" : "zh"));

// ---- hero title entrance
const title = $(".hero-title");
const animateTitle = (first: boolean) => {
  if (!title) return;
  const lines = wrapTitleLines(title);
  if (!first || reducedMotion()) return;
  gsap.from(lines, { yPercent: 108, duration: 0.95, ease: "expo.out", stagger: 0.1, delay: 0.06 });
  gsap.from([".hero-sub", ".hero-ctas", ".hero-cue"], {
    y: 20,
    opacity: 0,
    duration: 0.8,
    ease: "power3.out",
    stagger: 0.08,
    delay: 0.24,
  });
  gsap.from("#stage", { y: 18, opacity: 0, duration: 0.95, ease: "expo.out", delay: 0.14 });
};
animateTitle(true);
onLang(() => animateTitle(false));
onLang(() => requestAnimationFrame(() => ScrollTrigger.refresh()));

// ---- pause ambient animations on offscreen sections
const offscreen = new IntersectionObserver(
  (entries) => entries.forEach((e) => e.target.classList.toggle("is-offscreen", !e.isIntersecting)),
  { rootMargin: "200px 0px" },
);
$$("main > section, body > footer").forEach((s) => offscreen.observe(s));

// ---- init core modules
initNav();
initHero();
initMarquee();
initCommands();
initDownloads();
initDesktopShowcase();
initVideo();
initReveal();

// ---- mount full-viewport 3D spatial command field (t4kr's hero3d.ts contract)
// Mounted immediately after load without waiting for a hero IntersectionObserver
// so scroll-restored pages initialize their full-viewport backdrop cleanly, and
// re-evaluated reactively when viewport width, pointer class, or reduced-motion changes.
const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8;
const hardwareEligible = (navigator.hardwareConcurrency || 4) >= 4 && memory >= 4;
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

window.addEventListener("load", () => ScrollTrigger.refresh());
document.fonts?.ready.then(() => ScrollTrigger.refresh());
