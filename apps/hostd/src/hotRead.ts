/** Bounded read-through cache with optional stale-while-revalidate (SWR) non-blocking refresh. */
import { HOST_SWR_STALE_WINDOW_MS, raceSwrBounded } from "./rpcProbeIsolation.ts";

const MAX_HOT_KEYS = 256; // bound retained per-daemon read projections

interface HotReadEntry<T> {
  promise: Promise<T>;
  until: number;
  inFlight: boolean;
  lastValue?: { value: T; storedAt: number };
}

export interface HotReadSwrOptions {
  /** Max age (ms) for serving stale values during background revalidation. */
  staleMaxAgeMs?: number;
  /** Optional bounded wait (ms) when serving fallback across key changes (defaults to 0 = immediate). */
  waitMs?: number | (() => number);
  /** When true, allows bounded fallback to the most recent cached key if a key-changed load stalls. */
  allowAnyKeyStale?: boolean;
}

export class HotRead<T> {
  private entries = new Map<string, HotReadEntry<T>>();
  private lastAny: { value: T; storedAt: number } | null = null;
  private ttl: number;
  private defaultSwr?: HotReadSwrOptions;
  constructor(ttlMs: number, opts?: { swr?: HotReadSwrOptions }) {
    this.ttl = ttlMs;
    this.defaultSwr = opts?.swr;
  }
  drop(key: string) {
    this.entries.delete(key);
  }
  clear() {
    this.entries.clear();
    this.lastAny = null;
  }
  private startLoad(key: string, load: () => Promise<T>, prior?: HotReadEntry<T>): HotReadEntry<T> {
    if (!prior && this.entries.size >= MAX_HOT_KEYS) this.entries.delete(this.entries.keys().next().value!);
    const entry: HotReadEntry<T> = {
      promise: Promise.resolve().then(load),
      until: Infinity,
      inFlight: true,
      ...(prior?.lastValue ? { lastValue: prior.lastValue } : {}),
    };
    this.entries.set(key, entry);
    entry.promise.then(
      (value) => {
        const storedAt = performance.now();
        entry.inFlight = false;
        entry.until = storedAt + this.ttl;
        entry.lastValue = { value, storedAt };
        this.lastAny = { value, storedAt };
      },
      () => {
        entry.inFlight = false;
        if (this.entries.get(key) === entry) {
          if (entry.lastValue) {
            entry.until = 0;
          } else {
            this.drop(key);
          }
        }
      },
    );
    return entry;
  }
  get(key: string, load: () => Promise<T>): Promise<T> {
    if (this.defaultSwr) return this.getSwr(key, load, this.defaultSwr);
    const hit = this.entries.get(key);
    if (hit && (hit.inFlight || performance.now() < hit.until)) return hit.promise;
    return this.startLoad(key, load, hit).promise;
  }
  /**
   * Stale-while-revalidate read: returns fresh hits immediately, serves unexpired stale values in
   * 0ms while coalescing one background refresh, and optionally bounds waits on key-change misses.
   */
  async getSwr(key: string, load: () => Promise<T>, opts?: HotReadSwrOptions): Promise<T> {
    const now = performance.now();
    const staleMaxAgeMs = Math.max(0, Math.floor(opts?.staleMaxAgeMs ?? HOST_SWR_STALE_WINDOW_MS));
    const hit = this.entries.get(key);
    if (hit && now < hit.until && !hit.inFlight) return hit.promise;
    if (hit?.lastValue && now - hit.lastValue.storedAt <= staleMaxAgeMs) {
      if (!hit.inFlight) {
        const refresh = this.startLoad(key, load, hit);
        void refresh.promise.catch(() => {});
      }
      return hit.lastValue.value;
    }
    const active = hit?.inFlight ? hit : this.startLoad(key, load, hit);
    if (opts?.allowAnyKeyStale && this.lastAny && now - this.lastAny.storedAt <= staleMaxAgeMs) {
      const rawWait = typeof opts.waitMs === "function" ? opts.waitMs() : (opts.waitMs ?? 0);
      const raced = await raceSwrBounded(active.promise, this.lastAny.value, rawWait);
      return raced.value;
    }
    return active.promise;
  }
}
