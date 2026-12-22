import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { ComposerAttachmentMark } from "./ComposerAttachmentMark";
import {
  compositionMarkRange,
  composerMirrorParts,
  syncComposerMirrorGeometry,
  type CompositionBase,
} from "../lib/composerMirror";
import { logger } from "../lib/log";

interface LiveComposition {
  value: string;
  start: number;
  end: number;
}

/**
 * Mirror layer behind the composer textarea that draws staged `[图片 #n]` / `[视频 #n]` / `[文件 #n]`
 * tokens as pills. While an IME composition is open the textarea holds text the composer state has
 * not committed yet, so the mirror follows the live textarea value itself (with the marked text
 * underlined) instead of disappearing: hiding it showed the raw `[图片 #1]` text under every
 * composition and made the pills flash. The live value is kept here so composing keystrokes only
 * re-render this layer, not the whole agent view.
 */
export function ComposerAttBackdrop({
  backdropRef,
  textareaRef,
  value,
  tokens,
  visible,
  drifted = false,
  onDriftChange,
}: {
  backdropRef: RefObject<HTMLDivElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Committed composer value (what the textarea holds outside a composition). */
  value: string;
  /** Placeholders of the currently staged attachments. */
  tokens: ReadonlySet<string>;
  visible: boolean;
  /** True while geometry drift fallback is active (hides mirror paint while still keeping geometry measurement alive). */
  drifted?: boolean;
  /** Called when geometry verification detects (or clears) a wrapping mismatch so the caller can reveal native textarea text immediately. */
  onDriftChange?: (drifted: boolean) => void;
}) {
  const [live, setLive] = useState<LiveComposition | null>(null);
  const driftLoggedRef = useRef(false);
  const onDriftRef = useRef(onDriftChange);
  onDriftRef.current = onDriftChange;

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    let base: CompositionBase | null = null;
    const syncNow = () => {
      const bd = backdropRef.current;
      if (bd) syncComposerMirrorGeometry(el, bd);
    };
    const onStart = () => {
      const start = el.selectionStart ?? el.value.length;
      base = { length: el.value.length, start, end: el.selectionEnd ?? start };
      syncNow();
    };
    const onInput = (e: Event) => {
      syncNow();
      if (!base) return;
      if (!(e as InputEvent).isComposing) {
        // A committed edit (or a composition that never reported its end): back to the committed value.
        base = null;
        setLive(null);
        return;
      }
      setLive({ value: el.value, ...compositionMarkRange(base, el.value.length) });
    };
    const onEnd = () => {
      base = null;
      setLive(null);
      syncNow();
    };
    el.addEventListener("compositionstart", onStart);
    el.addEventListener("input", onInput);
    el.addEventListener("compositionend", onEnd);
    el.addEventListener("blur", onEnd);
    return () => {
      el.removeEventListener("compositionstart", onStart);
      el.removeEventListener("input", onInput);
      el.removeEventListener("compositionend", onEnd);
      el.removeEventListener("blur", onEnd);
    };
  }, [backdropRef, textareaRef]);

  const shown = live?.value ?? value;
  const parts = useMemo(
    () => (visible ? composerMirrorParts(shown, tokens, live ? { start: live.start, end: live.end } : null) : null),
    [visible, shown, tokens, live],
  );

  // Lock backdrop inner width (excluding textarea's vertical scrollbar) and scroll offsets every
  // frame that content or layout changes; if any OS font/IME edge case still causes wrap drift,
  // log structured telemetry and yield back to native textarea rendering so the caret never detaches.
  useLayoutEffect(() => {
    const bd = backdropRef.current;
    const ta = textareaRef.current;
    if (!visible || !bd || !ta) {
      if (driftLoggedRef.current) {
        driftLoggedRef.current = false;
        onDriftRef.current?.(false);
      }
      return;
    }
    const verify = () => {
      const report = syncComposerMirrorGeometry(ta, bd);
      if (report.drifted) {
        if (!driftLoggedRef.current) {
          driftLoggedRef.current = true;
          logger.warn("ui.composer", "composer.mirror.drift", {
            widthDelta: report.widthDelta,
            scrollHeightDelta: report.scrollHeightDelta,
            scrollTopDelta: report.scrollTopDelta,
            textLen: shown.length,
          });
        }
        onDriftRef.current?.(true);
      } else if (driftLoggedRef.current) {
        driftLoggedRef.current = false;
        onDriftRef.current?.(false);
      }
    };
    verify();
    const raf = requestAnimationFrame(verify);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(verify) : null;
    ro?.observe(ta);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [backdropRef, shown, textareaRef, tokens, visible]);

  return (
    <div ref={backdropRef} className={`composer-att-backdrop${visible && !drifted ? "" : " is-hidden"}`} aria-hidden="true">
      {parts
        ? parts.map((part, idx) =>
            part.kind === "token" ? (
              <ComposerAttachmentMark key={idx} token={part.text} kind={part.attKind || "image"} />
            ) : (
              <span key={idx} className={part.marked ? "composer-att-ime" : undefined}>
                {part.text}
              </span>
            ),
          )
        : null}
      {visible && shown.endsWith("\n") ? "\u200B" : null}
    </div>
  );
}
