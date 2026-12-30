/** Local browser hub: a saved link is not a WebView. Only sample visible, mounted panels.
 * The native bridge may settle after the Hub is dismissed. No pending promise owns the UI. */
export type CaptureThumbnail = (id: string, wanted: () => boolean) => Promise<unknown>;

/** Global concurrency cap across Hub mounts sharing the same native bridge capture function. */
const MAX_CONCURRENT_CAPTURES = 2;

interface SharedCaptureGate {
  readonly inFlight: Map<string, symbol>;
  readonly waiters: Set<BrowserHubPreviewBudget>;
}

const SHARED_CAPTURE_GATES = new WeakMap<CaptureThumbnail, SharedCaptureGate>();

function sharedGateFor(capture: CaptureThumbnail): SharedCaptureGate {
  let gate = SHARED_CAPTURE_GATES.get(capture);
  if (!gate) {
    gate = { inFlight: new Map<string, symbol>(), waiters: new Set<BrowserHubPreviewBudget>() };
    SHARED_CAPTURE_GATES.set(capture, gate);
  }
  return gate;
}

export class BrowserHubPreviewBudget {
  private readonly running = new Map<string, number>();
  private readonly attempted = new Set<string>();
  private visible = new Set<string>();
  private panels: ReadonlySet<string> = new Set();
  private listing: Promise<void> | null = null;
  private generation = 0;
  private paused = false;

  private readonly list: () => Promise<ReadonlySet<string>>;
  private readonly capture: CaptureThumbnail;
  private readonly gate: SharedCaptureGate;

  constructor(list: () => Promise<ReadonlySet<string>>, capture: CaptureThumbnail) {
    this.list = list;
    this.capture = capture;
    this.gate = sharedGateFor(capture);
  }

  setVisible(ids: Iterable<string>): void {
    this.visible = new Set(ids);
    this.pump();
  }

  pause(): void {
    this.paused = true;
    this.generation++;
    this.panels = new Set();
    this.listing = null;
    this.attempted.clear();
    this.gate.waiters.delete(this);
  }

  refresh(): Promise<void> {
    if (this.listing) return this.listing;
    this.paused = false;
    const generation = this.generation;
    const work = this.list()
      .then((panels) => {
        if (this.generation !== generation) return;
        this.panels = panels;
        this.attempted.clear();
        // Repeated foreground events do not queue another snapshot behind an in-flight one of this generation.
        for (const [id, startedGen] of this.running) {
          if (startedGen === generation) this.attempted.add(id);
        }
        this.pump();
      })
      .catch(() => {
        if (this.generation === generation) this.panels = new Set();
      })
      .finally(() => { if (this.listing === work) this.listing = null; });
    this.listing = work;
    return work;
  }

  private pump(): void {
    if (this.paused) {
      this.gate.waiters.delete(this);
      return;
    }
    const generation = this.generation;
    let waiting = false;
    for (const id of this.visible) {
      if (!this.panels.has(id) || this.attempted.has(id)) continue;
      if (this.gate.inFlight.has(id)) {
        // Deduplicate same native panel across close/reopen without marking it attempted here:
        // stale pre-close captures stay bound to the closed generation and are discarded, then
        // this active mount wakes on settlement and captures a fresh snapshot without starving.
        waiting = true;
        continue;
      }
      if (this.gate.inFlight.size >= MAX_CONCURRENT_CAPTURES) {
        waiting = true;
        break;
      }
      const token = Symbol(id);
      this.attempted.add(id);
      this.running.set(id, generation);
      this.gate.inFlight.set(id, token);
      const wanted = () => !this.paused && generation === this.generation && this.visible.has(id) && this.panels.has(id);
      let work: Promise<unknown>;
      try {
        work = Promise.resolve(this.capture(id, wanted));
      } catch {
        work = Promise.resolve(null);
      }
      void work.catch(() => null).finally(() => {
        if (this.running.get(id) === generation) this.running.delete(id);
        if (this.gate.inFlight.get(id) === token) this.gate.inFlight.delete(id);
        if (!wanted()) this.attempted.delete(id);
        this.pump();
        this.notifyOtherWaiters();
      });
    }
    if (waiting) this.gate.waiters.add(this);
    else this.gate.waiters.delete(this);
  }

  private notifyOtherWaiters(): void {
    if (this.gate.inFlight.size >= MAX_CONCURRENT_CAPTURES || this.gate.waiters.size === 0) return;
    // Wake most-recently-active mount first so reopened Hubs never starve behind stale mounts.
    const snapshot = Array.from(this.gate.waiters).reverse();
    for (const waiter of snapshot) {
      if (this.gate.inFlight.size >= MAX_CONCURRENT_CAPTURES) break;
      if (waiter === this || !this.gate.waiters.has(waiter)) continue;
      waiter.pump();
    }
  }
}
