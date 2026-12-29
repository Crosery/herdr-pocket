import type { BrowserEngineAdapter } from "./browserEngineAdapter";
import type { BrowserEvent } from "./bridge";
import { trackBrowserToolAction } from "./browserDiagTelemetry";
import { clampZoomFactor, stepZoomFactor } from "./browserUx";

// browser_set_zoom clamps native panels to 300%; the other engine supports 500%.
const NATIVE_ZOOM_LIMIT = 3;
type Direction = "in" | "out" | "reset";

interface PanelZoomEvents {
  read(id: string): Promise<number>;
  listen(cb: (event: BrowserEvent) => void): () => void;
}

/** One live panel, not one React mount. Never feed a pinch percentage back
 * into page zoom on reload: WebKit owns magnification separately. */
export function createBrowserZoom(
  id: string,
  adapter: Pick<BrowserEngineAdapter, "kind" | "setZoom">,
  events: PanelZoomEvents,
) {
  const native = adapter.kind === "native-wkwebview";
  const listeners = new Set<() => void>();
  let zoom = 1;
  let revision = 0;
  const update = (factor: number) => {
    revision++;
    const next = native ? Math.min(NATIVE_ZOOM_LIMIT, clampZoomFactor(factor)) : clampZoomFactor(factor);
    if (zoom === next) return;
    zoom = next;
    for (const listener of listeners) listener();
  };
  const step = (direction: Direction) => {
    update(stepZoomFactor(zoom, direction));
    // Even if the percentage already says 100%, reset must clear an independent pinch.
    void adapter.setZoom(zoom);
    trackBrowserToolAction({
      engine: native ? "native" : "ai", tool: "zoom", phase: "ok",
      detail: `${direction}:${Math.round(zoom * 100)}%`,
    });
  };
  return {
    value: () => zoom,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    step,
    connect() {
      if (!native) return;
      let live = true;
      const initial = revision;
      const off = events.listen((event) => {
        if (!live || event.id !== id) return;
        if (event.kind === "zoom") update(event.zoom);
        if (event.kind === "zoom-step") step(event.step);
      });
      // browser_open may have finished before Tauri registered the event listener.
      void events.read(id).then((saved) => {
        if (live && revision === initial) update(saved);
      }).catch(() => {});
      return () => { live = false; off(); };
    },
  };
}
