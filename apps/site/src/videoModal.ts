import { SITE } from "./config";
import { $, $$, reducedMotion } from "./util";

/** Cinema promo video modal: HLS primary with stall watchdog, progressive 720p MP4 fallback, and actionable offline UI. */
export function initVideo(): void {
  const modal = $("#video-modal");
  const frame = $("#video-frame");
  const video = $<HTMLVideoElement>("#intro-video");
  const statusEl = $("#video-status");
  const unavailable = $("#video-unavailable");
  const retryBtn = $<HTMLButtonElement>("#video-retry-btn");
  const gotoWorkbenchBtn = $<HTMLButtonElement>("#video-goto-workbench");
  if (!modal || !frame || !video || !unavailable) return;

  const inertSiblings = $$<HTMLElement>("body > main, body > header, body > footer, body > .skip");
  let opener: HTMLElement | null = null;
  let prevOverflow = "";
  let session = 0;
  let cleanup: (() => void) | undefined;

  const clearPlayback = () => {
    cleanup?.();
    cleanup = undefined;
    video.pause();
    video.removeAttribute("src");
    video.load();
  };

  const stop = () => {
    session += 1;
    clearPlayback();
    if (statusEl) statusEl.hidden = true;
  };

  const attachAndPlay = async () => {
    const token = ++session;
    const isAlive = () => token === session && !modal.hidden;
    let mp4Tried = false;

    const hideStatus = () => {
      if (isAlive() && statusEl) statusEl.hidden = true;
    };

    const fail = () => {
      if (!isAlive()) return;
      clearPlayback();
      if (statusEl) statusEl.hidden = true;
      video.hidden = true;
      unavailable.hidden = false;
    };

    const tryPlay = () => {
      if (!isAlive()) return;
      if (video.readyState >= 2) hideStatus();
      if (reducedMotion()) return;
      try {
        if (video.currentTime > 0.25) video.currentTime = 0;
      } catch {}
      video.muted = false;
      video.play().catch(() => {
        if (!isAlive()) return;
        video.muted = true;
        video.play().catch(() => {});
      });
    };

    const switchToMp4Fallback = () => {
      if (!isAlive() || mp4Tried || !SITE.video.mp4) {
        fail();
        return;
      }
      mp4Tried = true;
      clearPlayback();
      if (!isAlive()) return;

      let settled = false;
      const onReady = () => {
        if (!isAlive()) return;
        settled = true;
        hideStatus();
        tryPlay();
      };
      const onError = () => {
        if (!isAlive()) return;
        settled = true;
        fail();
      };
      const watchdog = window.setTimeout(() => {
        if (!isAlive() || settled) return;
        if (video.readyState >= 2) onReady();
        else fail();
      }, 6500);

      video.addEventListener("loadeddata", onReady);
      video.addEventListener("canplay", onReady);
      video.addEventListener("playing", hideStatus);
      video.addEventListener("error", onError);
      cleanup = () => {
        window.clearTimeout(watchdog);
        video.removeEventListener("loadeddata", onReady);
        video.removeEventListener("canplay", onReady);
        video.removeEventListener("playing", hideStatus);
        video.removeEventListener("error", onError);
      };

      video.preload = "auto";
      video.src = SITE.video.mp4;
      video.load();
      tryPlay();
    };

    clearPlayback();
    unavailable.hidden = true;
    video.hidden = false;
    if (statusEl) statusEl.hidden = false;
    video.poster = SITE.video.poster;
    frame.style.backgroundImage = `url("${SITE.video.poster}")`;

    if (video.canPlayType("application/vnd.apple.mpegurl")) {
      let hlsReady = false;
      const onReady = () => {
        if (!isAlive()) return;
        hlsReady = true;
        hideStatus();
        tryPlay();
      };
      const onErr = () => switchToMp4Fallback();
      const watchdog = window.setTimeout(() => {
        if (!isAlive() || hlsReady) return;
        if (video.readyState >= 2) onReady();
        else switchToMp4Fallback();
      }, 3200);
      video.addEventListener("loadeddata", onReady);
      video.addEventListener("canplay", onReady);
      video.addEventListener("playing", hideStatus);
      video.addEventListener("error", onErr);
      cleanup = () => {
        window.clearTimeout(watchdog);
        video.removeEventListener("loadeddata", onReady);
        video.removeEventListener("canplay", onReady);
        video.removeEventListener("playing", hideStatus);
        video.removeEventListener("error", onErr);
      };
      video.preload = "auto";
      video.src = SITE.video.hls;
      video.load();
      tryPlay();
      return;
    }

    try {
      const { default: Hls } = await import("hls.js/light");
      if (!isAlive()) return;
      if (!Hls.isSupported()) {
        switchToMp4Fallback();
        return;
      }
      const hls = new Hls({
        startLevel: 0,
        capLevelToPlayerSize: true,
        maxBufferLength: 12,
        maxMaxBufferLength: 24,
      });
      let hlsReady = false;
      let retries = 2;
      const onReady = () => {
        if (!isAlive()) return;
        hlsReady = true;
        hideStatus();
      };
      const watchdog = window.setTimeout(() => {
        if (!isAlive() || hlsReady) return;
        if (video.readyState >= 2) onReady();
        else switchToMp4Fallback();
      }, 3200);

      video.addEventListener("loadeddata", onReady);
      video.addEventListener("canplay", onReady);
      video.addEventListener("playing", onReady);

      hls.on(Hls.Events.ERROR, (_e, d) => {
        if (!d.fatal || !isAlive()) return;
        const manifestFailed = d.details === "manifestLoadError" || d.details === "manifestLoadTimeOut";
        if (!manifestFailed && retries-- > 0) {
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else hls.startLoad();
        } else {
          switchToMp4Fallback();
        }
      });
      hls.on(Hls.Events.MANIFEST_PARSED, () => tryPlay());
      hls.loadSource(SITE.video.hls);
      hls.attachMedia(video);
      cleanup = () => {
        window.clearTimeout(watchdog);
        video.removeEventListener("loadeddata", onReady);
        video.removeEventListener("canplay", onReady);
        video.removeEventListener("playing", onReady);
        hls.destroy();
      };
    } catch {
      switchToMp4Fallback();
    }
  };

  const openModal = (trigger: HTMLElement) => {
    if (!modal.hidden) return;
    opener = trigger;
    prevOverflow = document.body.style.overflow;
    for (const el of inertSiblings) el.inert = true;
    modal.hidden = false;
    modal.classList.remove("is-hidden");
    document.body.style.overflow = "hidden";
    modal.querySelector<HTMLButtonElement>("button[data-close-video]")?.focus({ preventScroll: true });
    void attachAndPlay();
  };

  const closeModal = () => {
    if (modal.hidden) return;
    stop();
    modal.classList.add("is-hidden");
    modal.hidden = true;
    document.body.style.overflow = prevOverflow;
    for (const el of inertSiblings) el.inert = false;
    opener?.focus({ preventScroll: true });
    opener = null;
  };

  $$("[data-play-video]").forEach((btn) => btn.addEventListener("click", () => openModal(btn)));
  $$("[data-close-video]", modal).forEach((el) => el.addEventListener("click", closeModal));
  retryBtn?.addEventListener("click", () => void attachAndPlay());
  gotoWorkbenchBtn?.addEventListener("click", () => {
    closeModal();
    document.getElementById("workbench-live")?.scrollIntoView({ behavior: reducedMotion() ? "instant" : "smooth" });
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !modal.hidden) closeModal();
  });
}
