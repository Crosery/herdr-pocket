import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Loader2,
  Maximize2,
  Minimize2,
  Music,
  Pause,
  PictureInPicture2,
  Play,
  Repeat,
  RotateCcw,
  RotateCw,
  Volume1,
  Volume2,
  VolumeX,
} from "lucide-react";
import { formatMediaTimecode } from "../lib/filePreview";
import {
  createMediaScrubController,
  createSingleFrameLoop,
  releaseMediaElement,
  resolveLiveMediaDuration,
  type MediaScrubController,
} from "../lib/mediaPlayerController";
import { PocketSelect, type SelectOption } from "./PocketUI";
import { normalizeFileUriPath } from "../lib/chatImages";
import { log } from "../lib/log";
import { native } from "../lib/native";
import "../styles/media-player.css";

/** Extracts `path` and optional `cwd` from a `pocket-local://localhost/file?...` URL. */
function parsePocketLocalFileUrl(raw: string): { path: string; cwd?: string } | null {
  if (!raw || (!raw.startsWith("pocket-local://") && !raw.startsWith("http://pocket-local.localhost/"))) {
    return null;
  }
  try {
    const u = new URL(raw);
    const p = normalizeFileUriPath(u.searchParams.get("path") ?? "");
    if (!p) return null;
    const cwd = u.searchParams.get("cwd")?.trim() || undefined;
    return { path: p, ...(cwd ? { cwd } : {}) };
  } catch {
    return null;
  }
}

function classifyMediaSrcKind(src: string): string {
  if (src.startsWith("http://127.0.0.1:") || src.startsWith("http://localhost:")) return "loopback";
  if (src.startsWith("pocket-local://") || src.startsWith("http://pocket-local.localhost/")) return "pocket-local";
  if (src.startsWith("blob:")) return "blob";
  if (/^https?:\/\//i.test(src)) return "http";
  return "other";
}

const SPEED_OPTIONS: SelectOption[] = [
  { value: "0.25", label: "0.25x" },
  { value: "0.5", label: "0.5x" },
  { value: "0.75", label: "0.75x" },
  { value: "1", label: "1.0x" },
  { value: "1.25", label: "1.25x" },
  { value: "1.5", label: "1.5x" },
  { value: "2", label: "2.0x" },
];

const FRAME_STEP_SEC = 1 / 30;
const SCRUB_SEEK_THROTTLE_MS = 65;

function readBufferedPct(el: HTMLMediaElement, duration: number): number {
  if (!Number.isFinite(duration) || duration <= 0 || el.buffered.length === 0) return 0;
  const cur = el.currentTime;
  for (let i = el.buffered.length - 1; i >= 0; i -= 1) {
    if (el.buffered.start(i) <= cur + 0.25) {
      return Math.min(100, Math.max(0, (el.buffered.end(i) / duration) * 100));
    }
  }
  return Math.min(100, Math.max(0, (el.buffered.end(el.buffered.length - 1) / duration) * 100));
}

function clampRatio(clientX: number, rect: DOMRect): number {
  if (rect.width <= 0) return 0;
  return Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
}

function fastSeekIfAvailable(el: HTMLMediaElement, targetSec: number): void {
  const fast = (el as HTMLMediaElement & { fastSeek?: (t: number) => void }).fastSeek;
  if (typeof fast === "function") {
    try {
      fast.call(el, targetSec);
      return;
    } catch {
      // Fall back to standard currentTime assignment when fastSeek is rejected.
    }
  }
  el.currentTime = targetSec;
}

/** Custom non-occluding studio video player with 120fps coalesced scrubber, frame-step, speed, PiP & keyboard shortcuts. */
export function PocketVideoPlayer({
  src, title, autoPlay = false, onError, onOpenExternal, onRevealInFolder, revealLabel = "在访达中显示", extraActions,
}: {
  src: string; title?: string; autoPlay?: boolean; onError?: (mediaErrorCode?: number) => void;
  onOpenExternal?: () => void; onRevealInFolder?: () => void; revealLabel?: string; extraActions?: ReactNode;
}) {
  const shellRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const scrubRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);

  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [duration, setDuration] = useState(0);
  const [resolution, setResolution] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState("1");
  const [loop, setLoop] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [hudIdle, setHudIdle] = useState(false);
  const [pulseIcon, setPulseIcon] = useState<"play" | "pause" | null>(null);
  const [hasError, setHasError] = useState(false);
  const [resolvedSrc, setResolvedSrc] = useState(src);
  const [reloadNonce, setReloadNonce] = useState(0);
  const upgradedLoopbackRef = useRef(false);

  // On macOS WKWebView, upgrade `pocket-local://` video URLs to Tauri's loopback HTTP/1.1 Range
  // server so CoreMedia/AVPlayer hardware-decodes large & QuickTime-branded `.mp4`/`.mov` files reliably.
  useEffect(() => {
    upgradedLoopbackRef.current = false;
    setResolvedSrc(src);
    const parsed = parsePocketLocalFileUrl(src);
    if (!parsed || !native.available()) return;
    let alive = true;
    void native.registerLocalMediaUrl(parsed.path, parsed.cwd).then((httpUrl) => {
      if (!alive || !httpUrl) return;
      upgradedLoopbackRef.current = true;
      setHasError(false);
      setResolvedSrc(httpUrl);
    });
    return () => {
      alive = false;
    };
  }, [src]);

  const rateRef = useRef(rate);
  rateRef.current = rate;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const idleTimerRef = useRef(0);
  const pulseTimerRef = useRef(0);
  const scrubCtrlRef = useRef<MediaScrubController | null>(null);

  const paintScrub = useCallback((curTime: number, dur: number, bufferedPct?: number) => {
    const el = scrubRef.current;
    const pct = dur > 0 ? Math.min(100, Math.max(0, (curTime / dur) * 100)) : 0;
    if (el) {
      el.style.setProperty("--pk-pct", `${pct.toFixed(3)}%`);
      if (bufferedPct !== undefined) {
        el.style.setProperty("--pk-buf", `${bufferedPct.toFixed(2)}%`);
      }
      el.setAttribute("aria-valuenow", String(Math.round(curTime * 100) / 100));
    }
    if (timeRef.current) {
      timeRef.current.textContent = `${formatMediaTimecode(curTime)} / ${formatMediaTimecode(dur)}`;
    }
  }, []);

  if (!scrubCtrlRef.current) {
    scrubCtrlRef.current = createMediaScrubController({
      throttleMs: SCRUB_SEEK_THROTTLE_MS,
      onPaint: (target) => {
        const dur = resolveLiveMediaDuration(videoRef.current, durationRef.current);
        paintScrub(target, dur);
      },
      onFastSeek: (target) => {
        const v = videoRef.current;
        if (v && Number.isFinite(target)) fastSeekIfAvailable(v, target);
      },
      onExactSeek: (target) => {
        const v = videoRef.current;
        if (v && Number.isFinite(target)) v.currentTime = target;
      },
    });
  }

  const flashPulse = useCallback((kind: "play" | "pause") => {
    setPulseIcon(kind);
    window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(() => setPulseIcon(null), 420);
  }, []);

  const pokeHud = useCallback(() => {
    setHudIdle(false);
    window.clearTimeout(idleTimerRef.current);
    idleTimerRef.current = window.setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused && !scrubCtrlRef.current?.isDragging()) {
        setHudIdle(true);
      }
    }, 2200);
  }, []);

  useEffect(() => {
    scrubCtrlRef.current?.cancel();
    setHasError(false);
    setPlaying(false);
    setWaiting(false);
    setDuration(0);
    setResolution(null);
    paintScrub(0, 0, 0);
  }, [paintScrub, src]);

  // Apply playbackRate independently without tearing down media event listeners.
  useEffect(() => {
    const v = videoRef.current;
    if (v) v.playbackRate = Number(rate) || 1;
  }, [rate]);

  // Release hardware video decoder and Range stream cleanly on unmount or source/retry remount.
  useEffect(() => {
    const v = videoRef.current;
    return () => {
      releaseMediaElement(v);
    };
  }, [resolvedSrc, reloadNonce]);

  // 60/120fps direct CSS variable sync with strict single active frame-loop invariant.
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    let alive = true;
    const anyV = v as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
      cancelVideoFrameCallback?: (id: number) => void;
    };

    const syncNow = () => {
      if (!alive) return;
      const dur = resolveLiveMediaDuration(v, durationRef.current);
      if (!scrubCtrlRef.current?.isDragging()) {
        paintScrub(v.currentTime, dur, readBufferedPct(v, dur));
      }
    };

    const useRvfc = typeof anyV.requestVideoFrameCallback === "function" && typeof anyV.cancelVideoFrameCallback === "function";
    const frameLoop = createSingleFrameLoop<number>({
      schedule: (cb) => (useRvfc ? anyV.requestVideoFrameCallback!(cb) : requestAnimationFrame(cb)),
      cancel: (id) => {
        if (useRvfc) anyV.cancelVideoFrameCallback!(id);
        else cancelAnimationFrame(id);
      },
      onTick: syncNow,
      shouldContinue: () => alive && !v.paused && !v.ended,
    });

    const onPlay = () => {
      setPlaying(true);
      setWaiting(false);
      pokeHud();
      frameLoop.start();
    };
    const onPause = () => {
      setPlaying(false);
      setWaiting(false);
      setHudIdle(false);
      window.clearTimeout(idleTimerRef.current);
      frameLoop.stop();
      syncNow();
    };
    const onEnded = () => {
      setPlaying(false);
      setWaiting(false);
      setHudIdle(false);
      frameLoop.stop();
      syncNow();
    };
    const onLoadedMeta = () => {
      const dur = resolveLiveMediaDuration(v, 0);
      setDuration(dur);
      if (v.videoWidth > 0 && v.videoHeight > 0) {
        setResolution(`${v.videoWidth}×${v.videoHeight}`);
      }
      v.playbackRate = Number(rateRef.current) || 1;
      syncNow();
    };
    const onProgress = () => syncNow();
    const onTimeUpdate = () => syncNow();
    const onSeeked = () => {
      setWaiting(false);
      syncNow();
      if (!v.paused && !v.ended && !frameLoop.isRunning()) {
        frameLoop.start();
      }
    };
    const onWaiting = () => setWaiting(true);
    const onCanPlay = () => {
      setWaiting(false);
      syncNow();
    };
    const onVolumeChange = () => {
      setMuted(v.muted);
      setVolume(v.volume);
    };

    v.addEventListener("play", onPlay);
    v.addEventListener("playing", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("ended", onEnded);
    v.addEventListener("loadedmetadata", onLoadedMeta);
    v.addEventListener("durationchange", onLoadedMeta);
    v.addEventListener("progress", onProgress);
    v.addEventListener("timeupdate", onTimeUpdate);
    v.addEventListener("seeked", onSeeked);
    v.addEventListener("waiting", onWaiting);
    v.addEventListener("canplay", onCanPlay);
    v.addEventListener("volumechange", onVolumeChange);

    if (v.readyState >= 1) onLoadedMeta();
    if (!v.paused && !v.ended) onPlay();

    return () => {
      alive = false;
      frameLoop.stop();
      v.removeEventListener("play", onPlay);
      v.removeEventListener("playing", onPlay);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("ended", onEnded);
      v.removeEventListener("loadedmetadata", onLoadedMeta);
      v.removeEventListener("durationchange", onLoadedMeta);
      v.removeEventListener("progress", onProgress);
      v.removeEventListener("timeupdate", onTimeUpdate);
      v.removeEventListener("seeked", onSeeked);
      v.removeEventListener("waiting", onWaiting);
      v.removeEventListener("canplay", onCanPlay);
      v.removeEventListener("volumechange", onVolumeChange);
    };
  }, [paintScrub, pokeHud, resolvedSrc, reloadNonce]);

  useEffect(() => {
    const onFs = () => setFullscreen(document.fullscreenElement === shellRef.current);
    document.addEventListener("fullscreenchange", onFs);
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      window.clearTimeout(idleTimerRef.current);
      window.clearTimeout(pulseTimerRef.current);
    };
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused || v.ended) {
      void v.play().catch(() => {});
      flashPulse("play");
    } else {
      v.pause();
      flashPulse("pause");
    }
    pokeHud();
  }, [flashPulse, pokeHud]);

  const seekBy = useCallback(
    (deltaSec: number) => {
      const v = videoRef.current;
      if (!v) return;
      const dur = resolveLiveMediaDuration(v, durationRef.current);
      const next = Math.min(dur || Infinity, Math.max(0, v.currentTime + deltaSec));
      v.currentTime = next;
      paintScrub(next, dur);
      pokeHud();
    },
    [paintScrub, pokeHud],
  );

  const stepFrame = useCallback(
    (dir: -1 | 1) => {
      const v = videoRef.current;
      if (!v) return;
      if (!v.paused) v.pause();
      seekBy(dir * FRAME_STEP_SEC);
    },
    [seekBy],
  );

  const toggleMute = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !v.muted;
    if (!v.muted && v.volume === 0) v.volume = 0.7;
    pokeHud();
  }, [pokeHud]);

  const changeVolume = useCallback((val: number) => {
    const v = videoRef.current;
    if (!v) return;
    const clamped = Math.min(1, Math.max(0, val));
    v.volume = clamped;
    v.muted = clamped === 0;
  }, []);

  const changeRate = useCallback((next: string) => {
    setRate(next);
    if (videoRef.current) videoRef.current.playbackRate = Number(next) || 1;
  }, []);

  const toggleLoop = useCallback(() => {
    setLoop((prev) => {
      const next = !prev;
      if (videoRef.current) videoRef.current.loop = next;
      return next;
    });
  }, []);

  const toggleFullscreen = useCallback(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (document.fullscreenElement === shell) {
      void document.exitFullscreen().catch(() => {});
    } else {
      void shell.requestFullscreen?.().catch(() => {});
    }
  }, []);

  const togglePip = useCallback(() => {
    const v = videoRef.current as (HTMLVideoElement & { requestPictureInPicture?: () => Promise<unknown> }) | null;
    if (!v) return;
    if (document.pictureInPictureElement === v) {
      void document.exitPictureInPicture?.().catch(() => {});
    } else if (document.pictureInPictureEnabled && typeof v.requestPictureInPicture === "function") {
      void v.requestPictureInPicture().catch(() => {});
    }
  }, []);

  const updateTipAt = useCallback((clientX: number, rect: DOMRect) => {
    const ratio = clampRatio(clientX, rect);
    const dur = resolveLiveMediaDuration(videoRef.current, durationRef.current);
    const tip = tipRef.current;
    if (tip) {
      tip.style.left = `${(ratio * 100).toFixed(2)}%`;
      tip.textContent = formatMediaTimecode(ratio * dur);
    }
    return { ratio, dur };
  }, []);

  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

  return (
    <div
      ref={shellRef}
      tabIndex={0}
      aria-label={title || "视频播放器"}
      className={`pk-video-shell${fullscreen ? " is-fs" : ""}${hudIdle && playing && fullscreen ? " is-idle" : ""}`}
      onMouseMove={pokeHud}
      onKeyDown={(e) => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const k = e.key.toLowerCase();
        const dur = resolveLiveMediaDuration(videoRef.current, durationRef.current);
        if (k === " " || k === "k") {
          e.preventDefault();
          togglePlay();
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          seekBy(-5);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          seekBy(5);
        } else if (k === "j") {
          e.preventDefault();
          seekBy(-10);
        } else if (k === "l") {
          e.preventDefault();
          seekBy(10);
        } else if (e.key === ",") {
          e.preventDefault();
          stepFrame(-1);
        } else if (e.key === ".") {
          e.preventDefault();
          stepFrame(1);
        } else if (k === "m") {
          e.preventDefault();
          toggleMute();
        } else if (k === "r") {
          e.preventDefault();
          toggleLoop();
        } else if (k === "f") {
          e.preventDefault();
          toggleFullscreen();
        } else if (e.key === "Home" && videoRef.current) {
          e.preventDefault();
          videoRef.current.currentTime = 0;
          paintScrub(0, dur);
        } else if (e.key === "End" && videoRef.current && dur > 0) {
          e.preventDefault();
          videoRef.current.currentTime = dur;
          paintScrub(dur, dur);
        }
      }}
    >
      <div
        className="pk-video-stage"
        onClick={(e) => {
          e.currentTarget.closest<HTMLElement>(".pk-video-shell")?.focus();
          togglePlay();
        }}
        onDoubleClick={toggleFullscreen}
      >
        <video
          key={`${resolvedSrc}#${reloadNonce}`}
          ref={videoRef}
          className="pk-video-el"
          src={resolvedSrc}
          autoPlay={autoPlay}
          loop={loop}
          playsInline
          preload="metadata"
          onError={(e) => {
            const errCode = e.currentTarget.error?.code;
            const errMsg = e.currentTarget.error?.message || "";
            const parsed = !upgradedLoopbackRef.current ? parsePocketLocalFileUrl(resolvedSrc) : null;
            if (parsed && native.available()) {
              upgradedLoopbackRef.current = true;
              void native.registerLocalMediaUrl(parsed.path, parsed.cwd).then((httpUrl) => {
                if (httpUrl) {
                  setHasError(false);
                  setResolvedSrc(httpUrl);
                  return;
                }
                log("warn", "media.video", "video loopback fallback failed", {
                  code: errCode ?? null,
                  message: errMsg || undefined,
                  srcKind: classifyMediaSrcKind(resolvedSrc),
                  title: title || undefined,
                });
                setHasError(true);
                setWaiting(false);
                onError?.(errCode);
              });
              return;
            }
            log("warn", "media.video", "video decode/load failed", {
              code: errCode ?? null,
              message: errMsg || undefined,
              srcKind: classifyMediaSrcKind(resolvedSrc),
              title: title || undefined,
            });
            setHasError(true);
            setWaiting(false);
            onError?.(errCode);
          }}
        />
        {hasError ? (
          <div className="pk-video-badge-center err" onClick={(e) => e.stopPropagation()}>
            <span>无法解码此视频流，可重试或外部打开</span>
            <button type="button" className="pk-vc-btn" onClick={() => { setHasError(false); setReloadNonce((n) => n + 1); }}>重试</button>
            {onOpenExternal ? <button type="button" className="pk-vc-btn" data-testid="video-error-open-external" onClick={onOpenExternal}>外部打开</button> : null}
            {onRevealInFolder ? <button type="button" className="pk-vc-btn" data-testid="video-error-reveal-finder" onClick={onRevealInFolder}>{revealLabel}</button> : null}
          </div>
        ) : waiting ? (
          <div className="pk-video-badge-center">
            <Loader2 size={20} className="pk-spin" />
          </div>
        ) : pulseIcon ? (
          <div className="pk-video-badge-center pulse" key={pulseIcon}>
            {pulseIcon === "play" ? <Play size={22} /> : <Pause size={22} />}
          </div>
        ) : null}
      </div>

      <div className="pk-video-deck" onClick={(e) => e.stopPropagation()}>
        <div
          ref={scrubRef}
          className="pk-scrub"
          role="slider"
          tabIndex={0}
          aria-label="播放进度"
          aria-valuemin={0}
          aria-valuemax={Math.max(1, Math.round(duration * 100) / 100)}
          aria-valuenow={0}
          onPointerDown={(e) => {
            const bar = e.currentTarget;
            bar.setPointerCapture(e.pointerId);
            const { ratio, dur } = updateTipAt(e.clientX, bar.getBoundingClientRect());
            scrubCtrlRef.current?.start(ratio * dur);
          }}
          onPointerMove={(e) => {
            const bar = e.currentTarget;
            const { ratio, dur } = updateTipAt(e.clientX, bar.getBoundingClientRect());
            if (!scrubCtrlRef.current?.isDragging()) return;
            scrubCtrlRef.current.move(ratio * dur);
          }}
          onPointerUp={(e) => {
            const bar = e.currentTarget;
            const { ratio, dur } = updateTipAt(e.clientX, bar.getBoundingClientRect());
            if (scrubCtrlRef.current?.isDragging()) {
              scrubCtrlRef.current.commit(ratio * dur);
            }
            try {
              bar.releasePointerCapture(e.pointerId);
            } catch {
              // ignore
            }
          }}
          onPointerCancel={() => {
            scrubCtrlRef.current?.cancel();
          }}
        >
          <div className="pk-scrub-track">
            <div className="pk-scrub-buf" />
            <div className="pk-scrub-fill" />
          </div>
          <div className="pk-scrub-thumb" />
          <div ref={tipRef} className="pk-scrub-tip num">00:00.00</div>
        </div>

        <div className="pk-video-controls">
          <div className="pk-vc-group">
            <button
              type="button"
              className="pk-vc-btn primary"
              aria-label={playing ? "暂停" : "播放"}
              title={playing ? "暂停 (Space)" : "播放 (Space)"}
              onClick={togglePlay}
            >
              {playing ? <Pause size={14} /> : <Play size={14} />}
            </button>
            <button
              type="button"
              className="pk-vc-btn"
              aria-label="上一帧"
              title="上一帧 (,)"
              onClick={() => stepFrame(-1)}
            >
              <ChevronLeft size={14} />
            </button>
            <button
              type="button"
              className="pk-vc-btn"
              aria-label="下一帧"
              title="下一帧 (.)"
              onClick={() => stepFrame(1)}
            >
              <ChevronRight size={14} />
            </button>
            <button
              type="button"
              className="pk-vc-btn"
              aria-label="后退 5 秒"
              title="后退 5 秒 (←)"
              onClick={() => seekBy(-5)}
            >
              <RotateCcw size={13} />
            </button>
            <button
              type="button"
              className="pk-vc-btn"
              aria-label="前进 5 秒"
              title="前进 5 秒 (→)"
              onClick={() => seekBy(5)}
            >
              <RotateCw size={13} />
            </button>
            <span ref={timeRef} className="pk-vc-time num">
              00:00.00 / 00:00.00
            </span>
          </div>

          <div className="pk-vc-group">
            {resolution ? <span className="pk-vc-meta num">{resolution}</span> : null}
            <div className="pk-vol-wrap">
              <button
                type="button"
                className="pk-vc-btn"
                aria-label={muted ? "取消静音" : "静音"}
                title="静音 (M)"
                onClick={toggleMute}
              >
                <VolumeIcon size={14} />
              </button>
              <div
                className="pk-vol-bar"
                role="slider"
                tabIndex={0}
                aria-label="音量"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round((muted ? 0 : volume) * 100)}
                onPointerDown={(e) => {
                  const el = e.currentTarget;
                  el.setPointerCapture(e.pointerId);
                  changeVolume(clampRatio(e.clientX, el.getBoundingClientRect()));
                }}
                onPointerMove={(e) => {
                  if (e.buttons !== 1) return;
                  changeVolume(clampRatio(e.clientX, e.currentTarget.getBoundingClientRect()));
                }}
              >
                <div className="pk-vol-fill" style={{ width: `${Math.round((muted ? 0 : volume) * 100)}%` }} />
              </div>
            </div>

            <PocketSelect
              size="sm"
              mono
              ariaLabel="倍速"
              value={rate}
              onValueChange={changeRate}
              options={SPEED_OPTIONS}
              className="pk-vc-speed"
            />

            <button
              type="button"
              className={`pk-vc-btn${loop ? " on" : ""}`}
              aria-label="循环播放"
              aria-pressed={loop}
              title="循环播放 (R)"
              onClick={toggleLoop}
            >
              <Repeat size={13} />
            </button>

            {typeof document !== "undefined" && document.pictureInPictureEnabled ? (
              <button
                type="button"
                className="pk-vc-btn"
                aria-label="画中画"
                title="画中画"
                onClick={togglePip}
              >
                <PictureInPicture2 size={13} />
              </button>
            ) : null}

            <button
              type="button"
              className="pk-vc-btn"
              aria-label={fullscreen ? "退出全屏" : "全屏"}
              title="全屏 (F)"
              onClick={toggleFullscreen}
            >
              {fullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
            {extraActions}
          </div>
        </div>
      </div>
    </div>
  );
}

/** Styled Pocket studio audio player with full lifecycle parity, 120fps coalesced scrubbing & zero seeked->pause regressions. */
export function PocketAudioPlayer({
  src, title, autoPlay = false, onError, onOpenExternal, onRevealInFolder, revealLabel = "在访达中显示", extraActions,
}: {
  src: string; title?: string; autoPlay?: boolean; onError?: (mediaErrorCode?: number) => void;
  onOpenExternal?: () => void; onRevealInFolder?: () => void; revealLabel?: string; extraActions?: ReactNode;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const scrubRef = useRef<HTMLDivElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);

  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [duration, setDuration] = useState(0);
  const [muted, setMuted] = useState(false);
  const [volume, setVolume] = useState(1);
  const [rate, setRate] = useState("1");
  const [loop, setLoop] = useState(false);
  const [hasError, setHasError] = useState(false);

  const rateRef = useRef(rate);
  rateRef.current = rate;
  const durationRef = useRef(duration);
  durationRef.current = duration;
  const scrubCtrlRef = useRef<MediaScrubController | null>(null);

  const paintScrub = useCallback((cur: number, dur: number, bufferedPct?: number) => {
    const pct = dur > 0 ? Math.min(100, Math.max(0, (cur / dur) * 100)) : 0;
    if (scrubRef.current) {
      scrubRef.current.style.setProperty("--pk-pct", `${pct.toFixed(3)}%`);
      if (bufferedPct !== undefined) {
        scrubRef.current.style.setProperty("--pk-buf", `${bufferedPct.toFixed(2)}%`);
      }
      scrubRef.current.setAttribute("aria-valuenow", String(Math.round(cur * 100) / 100));
    }
    if (timeRef.current) {
      timeRef.current.textContent = `${formatMediaTimecode(cur)} / ${formatMediaTimecode(dur)}`;
    }
  }, []);

  if (!scrubCtrlRef.current) {
    scrubCtrlRef.current = createMediaScrubController({
      throttleMs: SCRUB_SEEK_THROTTLE_MS,
      onPaint: (target) => {
        const dur = resolveLiveMediaDuration(audioRef.current, durationRef.current);
        paintScrub(target, dur);
      },
      onExactSeek: (target) => {
        const a = audioRef.current;
        if (a && Number.isFinite(target)) a.currentTime = target;
      },
    });
  }

  // Reset UI & scrubber cleanly whenever track `src` changes.
  useEffect(() => {
    scrubCtrlRef.current?.cancel();
    setHasError(false);
    setPlaying(false);
    setWaiting(false);
    setDuration(0);
    paintScrub(0, 0, 0);
  }, [paintScrub, src]);

  // Apply playbackRate independently without tearing down event listeners.
  useEffect(() => {
    const a = audioRef.current;
    if (a) a.playbackRate = Number(rate) || 1;
  }, [rate]);

  // Stop audio and release underlying stream on unmount so ghost music never persists.
  useEffect(() => {
    const a = audioRef.current;
    return () => {
      releaseMediaElement(a);
    };
  }, []);

  useEffect(() => {
    const a = audioRef.current;
    if (!a) return;
    let alive = true;

    const syncNow = () => {
      if (!alive) return;
      const dur = resolveLiveMediaDuration(a, durationRef.current);
      if (!scrubCtrlRef.current?.isDragging()) {
        paintScrub(a.currentTime, dur, readBufferedPct(a, dur));
      }
    };

    const frameLoop = createSingleFrameLoop<number>({
      schedule: (cb) => requestAnimationFrame(cb),
      cancel: (id) => cancelAnimationFrame(id),
      onTick: syncNow,
      shouldContinue: () => alive && !a.paused && !a.ended,
    });

    const onPlay = () => {
      setPlaying(true);
      setWaiting(false);
      frameLoop.start();
    };
    const onPause = () => {
      setPlaying(false);
      setWaiting(false);
      frameLoop.stop();
      syncNow();
    };
    const onEnded = () => {
      setPlaying(false);
      setWaiting(false);
      frameLoop.stop();
      syncNow();
    };
    const onLoadedMeta = () => {
      const dur = resolveLiveMediaDuration(a, 0);
      setDuration(dur);
      a.playbackRate = Number(rateRef.current) || 1;
      syncNow();
    };
    const onProgress = () => syncNow();
    const onTimeUpdate = () => syncNow();
    // Dedicated seeked handler: never wire seeked to onPause (which falsely flipped playing=false!).
    const onSeeked = () => {
      setWaiting(false);
      syncNow();
      if (!a.paused && !a.ended && !frameLoop.isRunning()) {
        frameLoop.start();
      }
    };
    const onWaiting = () => setWaiting(true);
    const onCanPlay = () => {
      setWaiting(false);
      syncNow();
    };
    const onVol = () => {
      setMuted(a.muted);
      setVolume(a.volume);
    };

    a.addEventListener("play", onPlay);
    a.addEventListener("playing", onPlay);
    a.addEventListener("pause", onPause);
    a.addEventListener("ended", onEnded);
    a.addEventListener("loadedmetadata", onLoadedMeta);
    a.addEventListener("durationchange", onLoadedMeta);
    a.addEventListener("progress", onProgress);
    a.addEventListener("timeupdate", onTimeUpdate);
    a.addEventListener("seeked", onSeeked);
    a.addEventListener("waiting", onWaiting);
    a.addEventListener("canplay", onCanPlay);
    a.addEventListener("volumechange", onVol);

    if (a.readyState >= 1) onLoadedMeta();
    if (!a.paused && !a.ended) onPlay();

    return () => {
      alive = false;
      frameLoop.stop();
      a.removeEventListener("play", onPlay);
      a.removeEventListener("playing", onPlay);
      a.removeEventListener("pause", onPause);
      a.removeEventListener("ended", onEnded);
      a.removeEventListener("loadedmetadata", onLoadedMeta);
      a.removeEventListener("durationchange", onLoadedMeta);
      a.removeEventListener("progress", onProgress);
      a.removeEventListener("timeupdate", onTimeUpdate);
      a.removeEventListener("seeked", onSeeked);
      a.removeEventListener("waiting", onWaiting);
      a.removeEventListener("canplay", onCanPlay);
      a.removeEventListener("volumechange", onVol);
    };
  }, [paintScrub]);

  const togglePlay = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused || a.ended) void a.play().catch(() => {});
    else a.pause();
  }, []);

  const seekBy = useCallback(
    (deltaSec: number) => {
      const a = audioRef.current;
      if (!a) return;
      const dur = resolveLiveMediaDuration(a, durationRef.current);
      const next = Math.min(dur || Infinity, Math.max(0, a.currentTime + deltaSec));
      a.currentTime = next;
      paintScrub(next, dur);
    },
    [paintScrub],
  );

  const toggleMute = useCallback(() => {
    const a = audioRef.current;
    if (!a) return;
    a.muted = !a.muted;
    if (!a.muted && a.volume === 0) a.volume = 0.7;
  }, []);

  const toggleLoop = useCallback(() => {
    setLoop((prev) => {
      const next = !prev;
      if (audioRef.current) audioRef.current.loop = next;
      return next;
    });
  }, []);

  const updateTipAt = useCallback((clientX: number, rect: DOMRect) => {
    const ratio = clampRatio(clientX, rect);
    const dur = resolveLiveMediaDuration(audioRef.current, durationRef.current);
    const tip = tipRef.current;
    if (tip) {
      tip.style.left = `${(ratio * 100).toFixed(2)}%`;
      tip.textContent = formatMediaTimecode(ratio * dur);
    }
    return { ratio, dur };
  }, []);

  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

  return (
    <div
      className="pk-audio-card"
      tabIndex={0}
      aria-label={title || "音频播放器"}
      onKeyDown={(e) => {
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const k = e.key.toLowerCase();
        const dur = resolveLiveMediaDuration(audioRef.current, durationRef.current);
        if (k === " " || k === "k") {
          e.preventDefault();
          togglePlay();
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          seekBy(-5);
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          seekBy(5);
        } else if (k === "j") {
          e.preventDefault();
          seekBy(-10);
        } else if (k === "l") {
          e.preventDefault();
          seekBy(10);
        } else if (k === "m") {
          e.preventDefault();
          toggleMute();
        } else if (k === "r") {
          e.preventDefault();
          toggleLoop();
        } else if (e.key === "Home" && audioRef.current) {
          e.preventDefault();
          audioRef.current.currentTime = 0;
          paintScrub(0, dur);
        } else if (e.key === "End" && audioRef.current && dur > 0) {
          e.preventDefault();
          audioRef.current.currentTime = dur;
          paintScrub(dur, dur);
        }
      }}
    >
      <audio
        ref={audioRef}
        src={src}
        autoPlay={autoPlay}
        loop={loop}
        preload="metadata"
        onError={(e) => {
          setHasError(true);
          setWaiting(false);
          onError?.(e.currentTarget.error?.code);
        }}
      />
      <div className="pk-audio-top">
        <div className="pk-audio-icon" aria-hidden="true">
          {waiting ? <Loader2 size={16} className="pk-spin" /> : <Music size={18} />}
        </div>
        <div className="pk-audio-title truncate" title={title}>{title || "音频文件"}</div>
        <span ref={timeRef} className="pk-vc-time num">00:00.00 / 00:00.00</span>
      </div>

      {hasError ? (
        <div className="pk-audio-status err" role="alert" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span>无法解码此音频流，可尝试外部打开</span>
          {onOpenExternal ? <button type="button" className="pk-vc-btn" data-testid="audio-error-open-external" onClick={onOpenExternal}>外部打开</button> : null}
          {onRevealInFolder ? <button type="button" className="pk-vc-btn" data-testid="audio-error-reveal-finder" onClick={onRevealInFolder}>{revealLabel}</button> : null}
        </div>
      ) : null}

      <div
        ref={scrubRef}
        className="pk-scrub"
        role="slider"
        tabIndex={0}
        aria-label="播放进度"
        aria-valuemin={0}
        aria-valuemax={Math.max(1, Math.round(duration * 100) / 100)}
        aria-valuenow={0}
        onPointerDown={(e) => {
          const bar = e.currentTarget;
          bar.setPointerCapture(e.pointerId);
          const { ratio, dur } = updateTipAt(e.clientX, bar.getBoundingClientRect());
          scrubCtrlRef.current?.start(ratio * dur);
        }}
        onPointerMove={(e) => {
          const bar = e.currentTarget;
          const { ratio, dur } = updateTipAt(e.clientX, bar.getBoundingClientRect());
          if (!scrubCtrlRef.current?.isDragging()) return;
          scrubCtrlRef.current.move(ratio * dur);
        }}
        onPointerUp={(e) => {
          const bar = e.currentTarget;
          const { ratio, dur } = updateTipAt(e.clientX, bar.getBoundingClientRect());
          if (scrubCtrlRef.current?.isDragging()) {
            scrubCtrlRef.current.commit(ratio * dur);
          }
          try {
            bar.releasePointerCapture(e.pointerId);
          } catch {
            // ignore
          }
        }}
        onPointerCancel={() => {
          scrubCtrlRef.current?.cancel();
        }}
      >
        <div className="pk-scrub-track">
          <div className="pk-scrub-buf" />
          <div className="pk-scrub-fill" />
        </div>
        <div className="pk-scrub-thumb" />
        <div ref={tipRef} className="pk-scrub-tip num">00:00.00</div>
      </div>

      <div className="pk-video-controls">
        <div className="pk-vc-group">
          <button
            type="button"
            className="pk-vc-btn primary"
            aria-label={playing ? "暂停" : "播放"}
            title={playing ? "暂停 (Space)" : "播放 (Space)"}
            onClick={togglePlay}
          >
            {playing ? <Pause size={14} /> : <Play size={14} />}
          </button>
          <button
            type="button"
            className="pk-vc-btn"
            aria-label="后退 5 秒"
            title="后退 5 秒 (←)"
            onClick={() => seekBy(-5)}
          >
            <RotateCcw size={13} />
          </button>
          <button
            type="button"
            className="pk-vc-btn"
            aria-label="前进 5 秒"
            title="前进 5 秒 (→)"
            onClick={() => seekBy(5)}
          >
            <RotateCw size={13} />
          </button>
        </div>

        <div className="pk-vc-group">
          <div className="pk-vol-wrap">
            <button
              type="button"
              className="pk-vc-btn"
              aria-label={muted ? "取消静音" : "静音"}
              title="静音 (M)"
              onClick={toggleMute}
            >
              <VolumeIcon size={14} />
            </button>
            <div
              className="pk-vol-bar"
              role="slider"
              tabIndex={0}
              aria-label="音量"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round((muted ? 0 : volume) * 100)}
              onPointerDown={(e) => {
                const a = audioRef.current;
                if (!a) return;
                const el = e.currentTarget;
                el.setPointerCapture(e.pointerId);
                const val = clampRatio(e.clientX, el.getBoundingClientRect());
                a.volume = val;
                a.muted = val === 0;
              }}
              onPointerMove={(e) => {
                const a = audioRef.current;
                if (!a || e.buttons !== 1) return;
                const val = clampRatio(e.clientX, e.currentTarget.getBoundingClientRect());
                a.volume = val;
                a.muted = val === 0;
              }}
            >
              <div className="pk-vol-fill" style={{ width: `${Math.round((muted ? 0 : volume) * 100)}%` }} />
            </div>
          </div>

          <PocketSelect
            size="sm"
            mono
            ariaLabel="倍速"
            value={rate}
            onValueChange={(next) => {
              setRate(next);
              if (audioRef.current) audioRef.current.playbackRate = Number(next) || 1;
            }}
            options={SPEED_OPTIONS}
            className="pk-vc-speed"
          />

          <button
            type="button"
            className={`pk-vc-btn${loop ? " on" : ""}`}
            aria-label="循环播放"
            aria-pressed={loop}
            title="循环播放 (R)"
            onClick={toggleLoop}
          >
            <Repeat size={13} />
          </button>
          {extraActions}
        </div>
      </div>
    </div>
  );
}
