import { useEffect, useMemo, useState, type RefObject } from "react";
import { ComposerAttachmentMark } from "./ComposerAttachmentMark";
import { compositionMarkRange, composerMirrorParts, type CompositionBase } from "../lib/composerMirror";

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
}: {
  backdropRef: RefObject<HTMLDivElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  /** Committed composer value (what the textarea holds outside a composition). */
  value: string;
  /** Placeholders of the currently staged attachments. */
  tokens: ReadonlySet<string>;
  visible: boolean;
}) {
  const [live, setLive] = useState<LiveComposition | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    let base: CompositionBase | null = null;
    const onStart = () => {
      const start = el.selectionStart ?? el.value.length;
      base = { length: el.value.length, start, end: el.selectionEnd ?? start };
    };
    const onInput = (e: Event) => {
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
  }, [textareaRef]);

  const shown = live?.value ?? value;
  const parts = useMemo(
    () => (visible ? composerMirrorParts(shown, tokens, live ? { start: live.start, end: live.end } : null) : null),
    [visible, shown, tokens, live],
  );

  return (
    <div ref={backdropRef} className={`composer-att-backdrop${visible ? "" : " is-hidden"}`} aria-hidden="true">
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
      {visible && shown.endsWith("\n") ? "​" : null}
    </div>
  );
}
