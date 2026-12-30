import type { ChatSearchMatch } from "./chatSearch";

const HIGHLIGHT = "pocket-chat-find";

/** Preserve React-owned markup, focus and native selection. Never modify innerHTML or selection. */
function markRange(range: Range): () => void {
  if (typeof Highlight === "undefined" || typeof CSS === "undefined" || !CSS.highlights) return () => {};
  const marks = CSS.highlights.get(HIGHLIGHT) ?? new Highlight();
  marks.add(range);
  CSS.highlights.set(HIGHLIGHT, marks);
  return () => {
    marks.delete(range);
    if (!marks.size && CSS.highlights.get(HIGHLIGHT) === marks) CSS.highlights.delete(HIGHLIGHT);
  };
}

/** Match the same occurrence after Markdown removes formatting, even across multiple text nodes. */
export function renderedOccurrence(text: string, source: string, match: ChatSearchMatch): number {
  const needle = source.slice(match.start, match.end);
  if (!needle) return -1;
  if (text.startsWith(needle, match.start)) return match.start;
  let offset = -1;
  for (let i = 0; i < match.start;) {
    const prior = source.indexOf(needle, i);
    if (prior < 0 || prior >= match.start) break;
    offset = text.indexOf(needle, offset < 0 ? 0 : offset + needle.length);
    if (offset < 0) return -1;
    i = prior + needle.length;
  }
  return text.indexOf(needle, offset < 0 ? 0 : offset + needle.length);
}

export function chatMatchRange(row: HTMLElement, match: ChatSearchMatch, source: string): Range | undefined {
  const body = row.querySelector<HTMLElement>(".user-msg-body, .t3-assistant-body") ?? row;
  const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement?.closest("button, .bubble-time-meta, [aria-hidden=true]")) continue;
    nodes.push(node as Text);
  }
  let start = renderedOccurrence(nodes.map((node) => node.data).join(""), source, match);
  if (start < 0) return;
  let end = start + match.end - match.start;
  const range = body.ownerDocument.createRange();
  for (const node of nodes) {
    if (start >= 0 && start < node.length) range.setStart(node, start);
    if (end <= node.length) {
      range.setEnd(node, end);
      return range;
    }
    start -= node.length;
    end -= node.length;
  }
}

function openFold(row: HTMLElement, range: Range | undefined): boolean {
  if (row instanceof HTMLDetailsElement && !row.open) {
    row.open = true;
    return true;
  }
  const fold = row.querySelector<HTMLElement>(".bubble.user.is-folded > .user-fold-btn");
  if (fold) {
    const body = row.querySelector(".user-msg-body");
    const visible = body?.getBoundingClientRect();
    const hit = range?.getClientRects()[0];
    if (!visible || !hit || hit.bottom > visible.bottom || hit.top < visible.top) {
      fold.click();
      return true;
    }
  }
  // Only reveal dedicated transcript disclosures, never arbitrary controls in a message.
  const disclosure = row.querySelector<HTMLButtonElement>(
    ':scope > .t3-work-row-wrap > .t3-work-row[aria-expanded="false"], :scope > .t3-work-row[aria-expanded="false"]',
  );
  if (disclosure) {
    disclosure.click();
    return true;
  }
  return false;
}

/** Re-measure after React commits expansion and the chat window adjusts its spacers. */
export function revealChatRange(
  row: HTMLElement,
  match: ChatSearchMatch,
  source: string,
  scroll: HTMLElement,
  align: (delta: number) => void,
  report: (status?: string) => void,
): () => void {
  let frame = 0;
  let attempts = 0;
  let removeMark = () => {};
  let cancelled = false;
  const measure = () => {
    if (cancelled || !row.isConnected || !scroll.contains(row)) return;
    attempts++;
    const range = chatMatchRange(row, match, source);
    const expanding = attempts === 1 && openFold(row, range);
    if (!expanding) {
      const hit = range?.getClientRects()[0];
      const box = scroll.getBoundingClientRect();
      const rect = hit ?? row.getBoundingClientRect();
      if (attempts === 1 || rect.top < box.top + 2 || rect.bottom > box.bottom - 2) {
        align(rect.top - box.top - Math.max(0, (box.height - rect.height) / 2));
      }
      if (hit && range) {
        removeMark();
        removeMark = markRange(range);
        report();
      } else if (attempts === 3) {
        report("已定位消息，原文未展示");
      }
    }
    if (attempts < 3 && !cancelled) frame = requestAnimationFrame(measure);
  };
  const stop = () => {
    cancelled = true;
    cancelAnimationFrame(frame);
  };
  scroll.addEventListener("wheel", stop, { passive: true, once: true });
  scroll.addEventListener("touchstart", stop, { passive: true, once: true });
  measure();
  return () => {
    stop();
    removeMark();
    scroll.removeEventListener("wheel", stop);
    scroll.removeEventListener("touchstart", stop);
  };
}
