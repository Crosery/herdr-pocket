/** Bounded read-through cache. Entry identity is the invalidation token, not elapsed time. */
const MAX_HOT_KEYS = 256; // bound retained per-daemon read projections
export class HotRead<T> {
  private entries = new Map<string, { promise: Promise<T>; until: number }>();
  private ttl: number;
  constructor(ttlMs: number) {
    this.ttl = ttlMs;
  }
  drop(key: string) {
    this.entries.delete(key);
  }
  clear() {
    this.entries.clear();
  }
  get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && performance.now() < hit.until) return hit.promise;
    if (!hit && this.entries.size >= MAX_HOT_KEYS) this.entries.delete(this.entries.keys().next().value!);
    const entry = { promise: Promise.resolve().then(load), until: Infinity };
    this.entries.set(key, entry);
    entry.promise.then(
      () => {
        entry.until = performance.now() + this.ttl;
      },
      () => {
        if (this.entries.get(key) === entry) this.drop(key);
      },
    );
    return entry.promise;
  }
}
