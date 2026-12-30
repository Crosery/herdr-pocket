import { useLayoutEffect, useRef, useState } from "react";
import { ASSISTANT_PHONE_MODAL_BREAKPOINT, assistantPhoneStore, computeAssistantPhoneLayout } from "../lib/assistantPhoneState";
import { AssistantPhoneSurface } from "./AssistantPhoneSurface";

/** The mobile shell has no dock rail, even when the user keeps that layout in landscape. */
export function AssistantCompactPhone({ onOpenAdvancedMemories }: { onOpenAdvancedMemories?: (ctx?: { assistantId?: string; assistantName?: string; memoId?: string }) => void } = {}) {
  const anchor = useRef<HTMLDivElement>(null);
  const open = assistantPhoneStore.use(state => state.open);
  const [width, setWidth] = useState(() => window.innerWidth);
  useLayoutEffect(() => {
    const body = anchor.current?.closest(".mp-body");
    if (!body) return;
    // PocketModal portals into the document, outside the compact shell.
    document.body.dataset.compactPhone = "1";
    const measure = () => { if (body.clientWidth > 0) setWidth(body.clientWidth); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => {
      observer.disconnect();
      delete document.body.dataset.compactPhone;
    };
  }, []);
  const layout = computeAssistantPhoneLayout(Math.min(width, ASSISTANT_PHONE_MODAL_BREAKPOINT - 1), 0, open);
  return <div ref={anchor} className="asst-compact-phone"><AssistantPhoneSurface layout={layout} onOpenAdvancedMemories={onOpenAdvancedMemories} /></div>;
}
