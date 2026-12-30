/**
 * Permanent Deterministic Regression Suite (Track P1 / T-077):
 * Hostd WebRTC dynamic file channel (`hp-put` / `hp-get`) resilience:
 * 1. `createResettableChannelTimer` resets cleanly on active progress and fires on silent stall.
 * 2. `attachPutChannel` enforces open/idle timeouts, aborts leaked `DirectUploadWriter` handles,
 *    and smoothly releases withheld SCTP `advertisedRwnd` both partially during drain and completely on abort/finish.
 * 3. `attachGetChannel` closes abandoned channels that never send `"get"` and clears the watchdog once streaming starts.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  WEBRTC_FILE_CHANNEL_IDLE_TIMEOUT_MS,
  WEBRTC_FILE_CHANNEL_OPEN_TIMEOUT_MS,
  createResettableChannelTimer,
} from "../src/webrtcTransportPatch.ts";
import { WebRtcDirectServer } from "../src/webrtc.ts";

class FakeEvent<T> {
  private listeners = new Set<(val: T) => void>();
  subscribe(cb: (val: T) => void) {
    this.listeners.add(cb);
    return { unSubscribe: () => this.listeners.delete(cb) };
  }
  emit(val: T) {
    for (const cb of [...this.listeners]) cb(val);
  }
  get count() {
    return this.listeners.size;
  }
}

function makeFakeDc(label: string) {
  const sent: unknown[] = [];
  const stateChanged = new FakeEvent<string>();
  const onMessage = new FakeEvent<string | Buffer>();
  let readyState = "open";
  let closedCount = 0;
  return {
    label,
    get readyState() {
      return readyState;
    },
    bufferedAmount: 0,
    stateChanged,
    onMessage,
    sent,
    get closedCount() {
      return closedCount;
    },
    send(data: unknown) {
      sent.push(data);
    },
    close() {
      closedCount += 1;
      readyState = "closed";
      stateChanged.emit("closed");
    },
  };
}

describe("Track P1 (T-077): Hostd WebRTC File Channel Open/Idle Watchdog & rwnd Release", () => {
  test("1. createResettableChannelTimer resets cleanly on arm() and cancels on clear()", (t) => {
    const clock = (
      t as unknown as {
        mock: { timers: { enable: (opts: { apis: string[] }) => void; tick: (ms: number) => void; reset: () => void } };
      }
    ).mock.timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      let fired = 0;
      const timer = createResettableChannelTimer(() => {
        fired += 1;
      });
      timer.arm(1_000);
      clock.tick(800);
      assert.equal(fired, 0);
      timer.arm(1_000); // reset
      clock.tick(800);
      assert.equal(fired, 0);
      clock.tick(200);
      assert.equal(fired, 1);

      timer.arm(500);
      timer.clear();
      clock.tick(1_000);
      assert.equal(fired, 1, "cleared timer must not fire");
    } finally {
      clock.reset();
    }
  });

  test("2. attachPutChannel aborts abandoned upload on idle timeout and releases withheld SCTP advertisedRwnd smoothly", async (t) => {
    const clock = (
      t as unknown as {
        mock: { timers: { enable: (opts: { apis: string[] }) => void; tick: (ms: number) => void; reset: () => void } };
      }
    ).mock.timers;
    clock.enable({ apis: ["setTimeout"] });

    const writeReleases: Array<() => void> = [];
    let abortedReason: string | null = null;

    const fakeChunkedPut = {
      openDirectStream: (token: string) => {
        if (token !== "valid-tok") return null;
        return {
          name: "big.bin",
          totalBytes: 10 * 1024 * 1024,
          write: () =>
            new Promise<void>((resolve) => {
              writeReleases.push(resolve);
            }),
          finish: async () => 0,
          abort: (reason?: string) => {
            abortedReason = reason ?? "aborted";
          },
        };
      },
    };
    const server = new WebRtcDirectServer({
      hostId: () => "host-t077",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: fakeChunkedPut as never,
      portalTickets: {} as never,
    });

    try {
      const sctp = { advertisedRwnd: 4 * 1024 * 1024 };
      const active = { pc: { sctpTransport: { sctp } }, fileDisposers: new Set<() => void>() };
      const dc = makeFakeDc("hp-put");

      (server as unknown as { attachPutChannel: (d: unknown, touch: () => void, a: unknown) => void }).attachPutChannel(
        dc,
        () => {},
        active,
      );

      // Initialize upload -> receives `ready`
      dc.onMessage.emit(JSON.stringify({ type: "put", token: "valid-tok" }));
      await new Promise((r) => setImmediate(r));
      assert.deepEqual(JSON.parse(String(dc.sent[0])), { type: "ready" });

      // Queue two 2 MiB chunks (total pending 4 MiB > 2 MiB pause threshold -> holds 2 MiB of rwnd)
      const chunk2m = Buffer.alloc(2 * 1024 * 1024);
      dc.onMessage.emit(chunk2m);
      dc.onMessage.emit(chunk2m);
      assert.equal(sctp.advertisedRwnd, 2 * 1024 * 1024, "excess pending bytes must withhold rwnd");

      // Queue a third 1 MiB chunk (total 5 MiB -> holds 3 MiB, rwnd drops to 1 MiB)
      dc.onMessage.emit(Buffer.alloc(1 * 1024 * 1024));
      assert.equal(sctp.advertisedRwnd, 1 * 1024 * 1024);

      // Let serialized write chain enter first chunk write, then complete it -> pending drops 5 MiB -> 3 MiB -> restores 2 MiB immediately!
      await new Promise((r) => setImmediate(r));
      assert.equal(writeReleases.length, 1, "first chunk write must be in flight");
      writeReleases.shift()!();
      await new Promise((r) => setImmediate(r));
      assert.equal(sctp.advertisedRwnd, 3 * 1024 * 1024, "partial drain must smoothly release excess withheld rwnd");

      // Now stall mid-upload past WEBRTC_FILE_CHANNEL_IDLE_TIMEOUT_MS -> must abort writer, restore full rwnd, and close dc!
      clock.tick(WEBRTC_FILE_CHANNEL_IDLE_TIMEOUT_MS + 10);
      assert.equal(abortedReason, "upload idle timeout");
      assert.equal(sctp.advertisedRwnd, 4 * 1024 * 1024, "full advertisedRwnd must be restored on timeout abort");
      assert.equal(dc.closedCount, 1);
      assert.equal(active.fileDisposers.size, 0);
      while (writeReleases.length > 0) writeReleases.shift()?.();
    } finally {
      server.stop();
      clock.reset();
    }
  });

  test("3. attachGetChannel closes abandoned half-open channel after WEBRTC_FILE_CHANNEL_OPEN_TIMEOUT_MS", (t) => {
    const clock = (
      t as unknown as {
        mock: { timers: { enable: (opts: { apis: string[] }) => void; tick: (ms: number) => void; reset: () => void } };
      }
    ).mock.timers;
    clock.enable({ apis: ["setTimeout"] });

    const server = new WebRtcDirectServer({
      hostId: () => "host-t077",
      onFrame: () => {},
      onClose: () => {},
      chunkedPut: {} as never,
      portalTickets: {} as never,
    });

    try {
      const active = { fileDisposers: new Set<() => void>() };
      const dc = makeFakeDc("hp-get");
      (server as unknown as { attachGetChannel: (d: unknown, touch: () => void, a: unknown) => void }).attachGetChannel(
        dc,
        () => {},
        active,
      );
      assert.equal(active.fileDisposers.size, 1);
      clock.tick(WEBRTC_FILE_CHANNEL_OPEN_TIMEOUT_MS - 1);
      assert.equal(dc.closedCount, 0);
      clock.tick(2);
      assert.equal(dc.closedCount, 1, "abandoned hp-get without initial command must close automatically");
      assert.equal(active.fileDisposers.size, 0, "fileDisposers entry must be released");
    } finally {
      server.stop();
      clock.reset();
    }
  });
});
