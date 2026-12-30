import {
  createContext, memo, useCallback, useContext, useLayoutEffect, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type ReactElement, type ReactNode, type RefObject,
} from "react";
import { animate } from "motion";
import { motion, MotionConfig, useReducedMotion } from "motion/react";
import * as Popover from "@radix-ui/react-popover";
import * as Collapsible from "@radix-ui/react-collapsible";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { ChevronDown, Check } from "lucide-react";
import { overlayStore, PocketButton } from "./PocketUI";

// Critically damped at small distances, with no bouncing past an anchored control.
const settle = { type: "spring", stiffness: 400, damping: 40, mass: 1 } as const;
const paused = { duration: 0 } as const;
const active = createContext(false);
const inset = 12; // Three grid units between an overlay and the viewport edge.
const onscreen = createContext(true);

export function PocketMotionScope({ anchor, children }: {
  anchor: RefObject<HTMLElement | null>; children: ReactNode;
}) {
  const [visible, setVisible] = useState(() => typeof document !== "undefined" &&
    document.visibilityState === "visible" && document.documentElement.dataset.windowHidden !== "1");
  const reduce = useReducedMotion();
  const [reduced, setReduced] = useState(!!reduce);
  useLayoutEffect(() => {
    const target = anchor.current;
    if (!target || typeof document === "undefined") return;
    const layer = target.closest(".v3-tab-layer");
    const root = document.documentElement;
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      setReduced(media.matches);
      setVisible(document.visibilityState === "visible" && root.dataset.windowHidden !== "1" &&
        !layer?.classList.contains("is-hidden") && !target.closest("[inert]"));
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { attributes: true, attributeFilter: ["data-window-hidden"] });
    observer.observe(target, { attributes: true, attributeFilter: ["inert"] });
    if (layer) observer.observe(layer, { attributes: true, attributeFilter: ["class"] });
    document.addEventListener("visibilitychange", update);
    media.addEventListener?.("change", update);
    return () => {
      observer.disconnect();
      media.removeEventListener?.("change", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [anchor]);
  const enabled = visible && !reduced;
  return <onscreen.Provider value={visible}><active.Provider value={enabled}>
    <MotionConfig reducedMotion="user" transition={enabled ? settle : paused}>
      {children}
    </MotionConfig>
  </active.Provider></onscreen.Provider>;
}

export function PocketArrival({ children, className, interactive = false }: {
  children: ReactNode; className?: string; interactive?: boolean;
}) {
  const play = useContext(active);
  return <motion.div className={className}
    initial={play ? { opacity: 0, y: 4 } : false} animate={{ opacity: 1, y: 0 }}
    whileHover={play && interactive ? { y: -1 } : undefined}
    whileTap={play && interactive ? { scale: 0.99 } : undefined}
    transition={play ? settle : paused}>
    {children}
  </motion.div>;
}

// Long conversations can retain many closed traces. Share a single visibility
// observer; only traces in the viewport need their natural height monitored.
const traceListeners = new Map<Element, (visible: boolean) => void>();
let visibility: IntersectionObserver | undefined;
function observeTrace(target: Element, sync: (visible: boolean) => void) {
  if (typeof IntersectionObserver === "undefined") {
    sync(true);
    return () => sync(false);
  }
  visibility ??= new IntersectionObserver(entries => {
    for (const entry of entries) traceListeners.get(entry.target)?.(entry.isIntersecting);
  });
  traceListeners.set(target, sync);
  visibility.observe(target);
  return () => {
    sync(false);
    visibility?.unobserve(target);
    traceListeners.delete(target);
    if (!traceListeners.size) { visibility?.disconnect(); visibility = undefined; }
  };
}

// A child resize must not change its parent during the same observer delivery.
// Read the last natural size once per frame, including fast collapse / reopen.
export function trackTraceHeight(content: HTMLElement, onSize: (height: number) => void) {
  let frame: number | null = null;
  let alive = true;
  let last = content.offsetHeight;
  const resize = new ResizeObserver(() => {
    if (!alive || frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const next = content.offsetHeight;
      if (!alive || !next || next === last) return;
      last = next;
      onSize(next);
    });
  });
  resize.observe(content);
  return () => {
    alive = false;
    resize.disconnect();
    if (frame !== null) cancelAnimationFrame(frame);
  };
}

/**
 * Observe the natural content, not the animated shell. One allocation per visible resize;
 * no React state per frame and no scrolling or timers while the tab is hidden.
 * Settled historical traces (`active === false`) NEVER attach IntersectionObserver or mutate
 * inline `height`/`overflow` during passive scroll; height locking engages only while actively
 * streaming (`active === true`) or when the user explicitly interacts to toggle a trace.
 */
export const PocketTraceMotion = memo(function PocketTraceMotion({
  children,
  active: traceActive = false,
}: {
  children: ReactNode;
  active?: boolean;
}) {
  const shell = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const play = useContext(active);
  const interactionCleanupRef = useRef<(() => void) | null>(null);

  useLayoutEffect(() => {
    const target = shell.current, content = body.current;
    if (!play || !traceActive || !target || !content || typeof ResizeObserver === "undefined") {
      if (!traceActive && !interactionCleanupRef.current && target) {
        target.style.removeProperty("height");
        target.style.removeProperty("overflow");
      }
      return;
    }
    interactionCleanupRef.current?.();
    interactionCleanupRef.current = null;
    let disconnect: (() => void) | undefined;
    let cancel: (() => void) | undefined;
    return observeTrace(target, visible => {
      if (visible && !disconnect) {
        target.style.height = content.offsetHeight + "px";
        target.style.overflow = "clip";
        disconnect = trackTraceHeight(content, next => {
          const from = target.offsetHeight;
          cancel?.();
          const tween = animate(target, { height: [from, next] }, settle);
          const stop = () => tween.stop();
          cancel = stop;
          void tween.then(() => {
            if (cancel !== stop) return;
            target.style.height = next + "px";
            cancel = undefined;
          });
        });
      } else if (!visible) {
        disconnect?.();
        disconnect = undefined;
        cancel?.();
        cancel = undefined;
        target.style.removeProperty("height");
        target.style.removeProperty("overflow");
      }
    });
  }, [play, traceActive]);

  useLayoutEffect(() => () => {
    interactionCleanupRef.current?.();
    interactionCleanupRef.current = null;
  }, []);

  const armUserToggleTransition = useCallback(() => {
    if (!play || traceActive || typeof ResizeObserver === "undefined") return;
    const target = shell.current, content = body.current;
    if (!target || !content) return;
    interactionCleanupRef.current?.();
    let cancel: (() => void) | undefined;
    let resized = false;
    let idleRaf1: number | null = null;
    let idleRaf2: number | null = null;
    target.style.height = content.offsetHeight + "px";
    target.style.overflow = "clip";
    const teardown = () => {
      if (idleRaf1 !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(idleRaf1);
      if (idleRaf2 !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(idleRaf2);
      idleRaf1 = idleRaf2 = null;
      disconnect();
      cancel?.();
      cancel = undefined;
      target.style.removeProperty("height");
      target.style.removeProperty("overflow");
      if (interactionCleanupRef.current === teardown) interactionCleanupRef.current = null;
    };
    const disconnect = trackTraceHeight(content, next => {
      resized = true;
      const from = target.offsetHeight;
      cancel?.();
      const tween = animate(target, { height: [from, next] }, settle);
      const stop = () => tween.stop();
      cancel = stop;
      void tween.then(() => {
        if (cancel !== stop) return;
        teardown();
      });
    });
    interactionCleanupRef.current = teardown;
    if (typeof requestAnimationFrame === "function") {
      idleRaf1 = requestAnimationFrame(() => {
        idleRaf1 = null;
        idleRaf2 = requestAnimationFrame(() => {
          idleRaf2 = null;
          if (!resized) teardown();
        });
      });
    }
  }, [play, traceActive]);

  const handleKeyDownCapture = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") armUserToggleTransition();
  }, [armUserToggleTransition]);

  return (
    <div
      ref={shell}
      className="pk-trace-motion"
      onPointerDownCapture={armUserToggleTransition}
      onKeyDownCapture={handleKeyDownCapture}
    >
      <div ref={body}>{children}</div>
    </div>
  );
});

export function PocketDisclosure({ title, description, icon, children, defaultOpen = false, sectionId }: {
  title: string; description?: string; icon: ReactNode; children: ReactNode; defaultOpen?: boolean; sectionId?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const play = useContext(active);
  return <Collapsible.Root className="cb-section" data-section={sectionId} open={open} onOpenChange={setOpen}>
    <Collapsible.Trigger asChild>
      <PocketButton variant="ghost" className="cb-section-label">
        {icon}<span><strong>{title}</strong>{description && <small>{description}</small>}</span>
        <motion.span className="cb-chevron" animate={{ rotate: open ? 180 : 0 }} transition={play ? settle : paused}>
          <ChevronDown size={16} />
        </motion.span>
      </PocketButton>
    </Collapsible.Trigger>
    <Collapsible.Content asChild>
      <motion.div initial={play ? { height: 0, opacity: 0 } : false} animate={{ height: "auto", opacity: 1 }}
        className="cb-disclosure" transition={play ? settle : paused}>
        <div className="cb-fields">{children}</div>
      </motion.div>
    </Collapsible.Content>
  </Collapsible.Root>;
}

/** Keep native browser surfaces underneath an open portal just like a PocketSelect. */
function usePortalOverlay(open: boolean, change: (open: boolean) => void) {
  const visible = useContext(onscreen);
  useLayoutEffect(() => {
    if (open && !visible) change(false);
  }, [open, visible, change]);
  useLayoutEffect(() => {
    if (!open) return;
    overlayStore.set(prev => ({ open: prev.open + 1 }));
    return () => overlayStore.set(prev => ({ open: Math.max(0, prev.open - 1) }));
  }, [open]);
}

// A toolbar button is inside the editor. Opening directly against its top edge
// would cover the draft. Prefer the whole card as a vertical exclusion region.
const editorGap = 8;
export function composerClearance(buttonTop: number, editorTop: number, headerBottom: number) {
  const room = Math.max(0, buttonTop - Math.max(0, headerBottom) - inset - editorGap);
  const desired = Math.max(0, buttonTop - editorTop);
  // On very short viewports leave at least a search field and two rows scrollable.
  const rise = Math.min(desired, Math.max(0, room - 3 * 44));
  return { rise, height: room - rise };
}

function readComposerClearance(anchor: HTMLElement | null) {
  if (!anchor || typeof window === "undefined") return undefined;
  const editor = anchor.closest(".composer-card");
  if (!editor) return undefined;
  const pane = editor.closest(".assistant-pane-root");
  const header = pane?.querySelector(".cb-header, .asst-dot-mascot-anchor");
  const bounds = pane?.getBoundingClientRect();
  const top = Math.max(header?.getBoundingClientRect().bottom ?? 0, bounds?.top ?? 0);
  return {
    ...composerClearance(anchor.getBoundingClientRect().top, editor.getBoundingClientRect().top, top),
    left: (bounds?.left ?? 0) + editorGap,
    right: (bounds?.right ?? window.innerWidth) - editorGap,
  };
}

function useComposerClearance(button: RefObject<HTMLElement | null>, open: boolean) {
  const [space, setSpace] = useState<{ rise: number; height: number; left: number; right: number } | undefined>(() =>
    open ? readComposerClearance(button.current) : undefined,
  );
  useLayoutEffect(() => {
    const anchor = button.current;
    const editor = anchor?.closest(".composer-card");
    if (!open || !editor || !anchor) return;
    const pane = editor.closest(".assistant-pane-root");
    const header = pane?.querySelector(".cb-header, .asst-dot-mascot-anchor");
    const measure = () => {
      const next = readComposerClearance(anchor);
      if (!next) return;
      setSpace(prev => prev?.rise === next.rise && prev.height === next.height &&
        prev.left === next.left && prev.right === next.right ? prev : next);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    for (const el of [anchor, editor, pane, header]) if (el) observer?.observe(el);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [button, open]);
  return space ?? (open ? readComposerClearance(button.current) : undefined);
}

export function PocketComposerArrival({ trigger, children }: {
  trigger: RefObject<HTMLElement | null>; children: ReactNode;
}) {
  const space = useComposerClearance(trigger, true);
  return <div className="pk-composer-pop" style={{
    paddingBottom: space?.rise,
    paddingLeft: space ? "max(0px, " + space.left + "px - var(--composer-portal-left))" : undefined,
    paddingRight: space ? "max(0px, var(--composer-portal-left) + 100% - " + space.right + "px)" : undefined,
  }}>
    <PocketArrival>
      <div className="pk-composer-surface" style={{ maxHeight: space?.height || undefined }}>{children}</div>
    </PocketArrival>
  </div>;
}

export function PocketModelPopover({ open, onOpenChange, trigger, title, children }: {
  open: boolean; onOpenChange: (next: boolean) => void; trigger: ReactElement; title: string; children: ReactNode;
}) {
  usePortalOverlay(open, onOpenChange);
  const button = useRef<HTMLButtonElement | null>(null);
  const space = useComposerClearance(button, open);
  return <Popover.Root open={open} onOpenChange={onOpenChange}>
    <Popover.Trigger asChild ref={button}>{trigger}</Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" sideOffset={editorGap + (space?.rise ?? 0)} align="start"
        collisionPadding={space ? { top: inset, bottom: inset, left: Math.max(inset, space.left), right: Math.max(inset, window.innerWidth - space.right) } : inset}
        style={space?.height ? { maxHeight: "min(" + space.height + "px, var(--radix-popover-content-available-height))" } : undefined}
        aria-label={title} className="cb-popover" onOpenAutoFocus={event => event.preventDefault()}>
        <PocketArrival className="cb-fields"><strong>{title}</strong>{children}</PocketArrival>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

export function PocketActions({ trigger, title, choices }: {
  trigger: ReactElement; title: string;
  choices: Array<{ id: string; label: string; active?: boolean; icon: ReactNode; select: () => void }>;
}) {
  const [open, setOpen] = useState(false);
  usePortalOverlay(open, setOpen);
  return <Menu.Root open={open} onOpenChange={setOpen} modal={false}>
    <Menu.Trigger asChild>{trigger}</Menu.Trigger>
    <Menu.Portal>
      <Menu.Content aria-label={title} className="cb-menu" sideOffset={8} collisionPadding={inset} align="end">
        <PocketArrival>
          {choices.map(c => <Menu.Item key={c.id} onSelect={c.select} className="cb-menu-item">
            {c.icon}<span>{c.label}</span>{c.active && <Check size={16} aria-label="当前话题" />}
          </Menu.Item>)}
        </PocketArrival>
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}

export { playPocketTravel, pocketMotionAllowed } from "./PocketSurfaceMotion";
