import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { assistantPhoneStore, saveAssistantPhoneScroll } from "./assistantPhoneState";

/** Follow the tail only while the reader is within one line of it. Never jump for a typing event. */
export function usePhoneReading(ref: RefObject<HTMLElement | null>, key: string | null, count: number) {
  const tail = useRef(true);
  const [pending, setPending] = useState(0);
  const previous = useRef(count);
  const latest = useCallback(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
    tail.current = true;
    setPending(0);
  }, [ref]);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element || !key) return;
    const saved = assistantPhoneStore.get().scrollByKey[key];
    element.scrollTop = saved == null || saved < 0 ? element.scrollHeight : saved;
    // The in-phone identity sheet temporarily hides the pane before unmount.
    // A hidden element reports zero dimensions, not the reader’s position.
    let position = element.scrollTop;
    const read = () => {
      if (!element.clientHeight) return;
      position = element.scrollTop;
      tail.current =
        element.scrollHeight - element.scrollTop - element.clientHeight <=
        parseFloat(getComputedStyle(element).fontSize) * 1.5;
      if (tail.current) setPending(0);
    };
    previous.current = count;
    setPending(0);
    read();
    element.addEventListener("scroll", read, { passive: true });
    return () => {
      element.removeEventListener("scroll", read);
      saveAssistantPhoneScroll(key, tail.current ? -1 : element.clientHeight ? element.scrollTop : position);
    };
  }, [key, ref]);
  useLayoutEffect(() => {
    if (count > previous.current) {
      if (tail.current) latest();
      else {
        const added = count - previous.current;
        setPending((n) => n + added);
      }
    }
    previous.current = count;
  }, [count, latest]);
  return { pending, latest };
}
