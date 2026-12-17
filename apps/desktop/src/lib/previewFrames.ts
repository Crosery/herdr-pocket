export const LOCAL_PREVIEW_FPS = 60;
export const REMOTE_PREVIEW_DEFAULT_FPS = 15;
export const REMOTE_PREVIEW_DIRECT_FPS = 30;

/**
 * Keeps the default 15 Hz remote bandwidth budget (preserving protected preview cadence invariants),
 * uses 30 Hz when an explicit direct P2P remote link is requested, and 60 Hz for local previews.
 */
export function previewFps(hostId?: string, localHostId?: string | null, isDirect = false): number {
  if (hostId && hostId === localHostId) return LOCAL_PREVIEW_FPS;
  return isDirect ? REMOTE_PREVIEW_DIRECT_FPS : REMOTE_PREVIEW_DEFAULT_FPS;
}

/** Finish the current decode even under sustained load. Only one newer frame waits. */
export function createLatestFrameQueue<F, B extends object>(
  decode: (frame: F) => Promise<B>,
  draw: (frame: F, bitmap: B) => void,
) {
  function release(bitmap?: B) {
    if (bitmap && "close" in bitmap && typeof bitmap.close === "function") bitmap.close();
  }
  let pending: F | undefined;
  let busy = false;
  let stopped = false;
  async function drain() {
    busy = true;
    while (!stopped && pending !== undefined) {
      const frame = pending;
      pending = undefined;
      let bitmap: B | undefined;
      try {
        bitmap = await decode(frame);
        if (!stopped) draw(frame, bitmap);
        else release(bitmap);
      } catch {
        // Corrupt frames must not wedge the decoder or clear the previous image.
        release(bitmap);
      }
    }
    busy = false;
  }
  return {
    push(frame: F) {
      if (stopped) return;
      pending = frame;
      if (!busy) void drain();
    },
    stop() {
      stopped = true;
      pending = undefined;
    },
  };
}
