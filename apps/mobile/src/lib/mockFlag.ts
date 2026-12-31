/**
 * Ultra-lightweight mock server URL guard decoupled from `mock.ts` / `mockConfig.ts`
 * so mobile cold-start paths never eagerly evaluate ~4,000+ lines of demo data.
 */
export function isMockServer(server: string | null | undefined): boolean {
  return Boolean(server && (server.startsWith("mock://") || server.startsWith("demo://")));
}

export interface LazyLinkTarget {
  call(...args: any[]): Promise<unknown>;
  subscribe(...args: any[]): () => void;
  ping(): void;
  close(): void;
}

/** Lazily instantiates a demo link via a dynamic `import("./mock")` loader without eagerly pulling `mock.ts`. */
export function createLazyMockLink<T extends LazyLinkTarget>(loadMockLink: () => Promise<T>): T {
  let closed = false;
  let inner: T | null = null;
  const ready = loadMockLink().then((link) => {
    if (closed) {
      link.close();
      return null;
    }
    inner = link;
    return link;
  });
  return {
    call: (...args: any[]) =>
      inner ? inner.call(...args) : ready.then((l) => (l ? l.call(...args) : Promise.reject(new Error("连接已关闭")))),
    subscribe: (...args: any[]) => {
      if (inner) return inner.subscribe(...args);
      let unsub: (() => void) | null = null;
      let stopped = false;
      void ready.then((l) => {
        if (!stopped && l) unsub = l.subscribe(...args);
      });
      return () => {
        stopped = true;
        unsub?.();
      };
    },
    ping: () => {
      inner?.ping();
    },
    close: () => {
      closed = true;
      inner?.close();
      inner = null;
    },
  } as unknown as T;
}
