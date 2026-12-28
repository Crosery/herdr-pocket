export const reducedMotion = (): boolean => matchMedia("(prefers-reduced-motion: reduce)").matches;
export const finePointer = (): boolean => matchMedia("(hover: hover) and (pointer: fine)").matches;
export const isNarrow = (): boolean => matchMedia("(max-width: 900px)").matches;

type Conn = { saveData?: boolean; effectiveType?: string };
const conn = (): Conn | undefined => (navigator as Navigator & { connection?: Conn }).connection;
/** Data saver on, or the browser rates the connection 3G or slower (Chromium only). */
export const slowNetwork = (): boolean => !!conn()?.saveData || /2g|3g/.test(conn()?.effectiveType ?? "");

/** Run `fn` once the page has loaded and the main thread is idle. */
export function afterLoad(fn: () => void): void {
  const idle = () =>
    "requestIdleCallback" in window ? requestIdleCallback(() => fn(), { timeout: 1500 }) : setTimeout(fn, 300);
  if (document.readyState === "complete") idle();
  else window.addEventListener("load", idle, { once: true });
}

export const $ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T | null =>
  root.querySelector<T>(sel);
export const $$ = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document): T[] =>
  Array.from(root.querySelectorAll<T>(sel));

export function h(html: string): HTMLElement {
  const tmpl = document.createElement("template");
  tmpl.innerHTML = html.trim();
  return tmpl.content.firstElementChild as HTMLElement;
}

export async function copyText(text: string, isCurrent: () => boolean = () => true): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return isCurrent();
  } catch {
    if (!isCurrent()) return false;
    const prev = document.activeElement;
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.readOnly = true;
    ta.style.cssText = "position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none";
    document.body.appendChild(ta);
    try {
      ta.focus({ preventScroll: true });
      ta.select();
      return isCurrent() && document.execCommand("copy");
    } catch {
      return false;
    } finally {
      ta.remove();
      if (prev instanceof HTMLElement && prev.isConnected) prev.focus({ preventScroll: true });
    }
  }
}

/** Roving tabindex + Arrow/Home/End navigation for ARIA tablists. */
export function bindTabKeys(tabs: HTMLButtonElement[]): void {
  for (const [index, tab] of tabs.entries()) {
    const syncTabIndex = () => {
      for (const btn of tabs) {
        btn.tabIndex = btn.getAttribute("aria-selected") === "true" ? 0 : -1;
      }
    };
    syncTabIndex();
    tab.addEventListener("click", syncTabIndex);
    tab.addEventListener("keydown", (event) => {
      const targets: Record<string, number> = {
        Home: 0,
        End: tabs.length - 1,
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
      };
      if (tab.parentElement?.getAttribute("aria-orientation") === "vertical") {
        targets.ArrowUp = targets.ArrowLeft;
        targets.ArrowDown = targets.ArrowRight;
      }
      if (event.altKey || event.metaKey || event.ctrlKey || !Object.hasOwn(targets, event.key)) return;
      event.preventDefault();
      const next = tabs[targets[event.key]];
      next.click();
      next.focus({ preventScroll: true });
    });
  }
}
