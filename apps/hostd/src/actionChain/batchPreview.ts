import type { CdpSession } from "../portal/cdpBrowser.ts";
import { CdpStreamFrameProducer } from "./latestFrameSlot.ts";

type Subscription = { session: CdpSession; writers: number };

/**
 * A passive preview can trigger a sharp screenshot just as the next input
 * arrives. Mouse CDP must serialize behind that screenshot. Yield only this
 * driver's listener during a batch, never another viewer or an explicit pull.
 */
export class BatchPreview {
  private readonly producer = new CdpStreamFrameProducer();
  private binding?: Subscription;

  get slot() { return this.producer.slot; }
  get session() { return this.binding?.session; }

  attach(session: CdpSession) {
    if (session === this.session) return;
    this.detach();
    this.binding = { session, writers: 0 };
    this.subscribe(this.binding);
  }

  detach() {
    this.binding = undefined;
    this.producer.detach();
  }

  private subscribe(binding: Subscription) {
    // onFrame immediately replays the last cached frame. On resume that is
    // not a new observation and must not wake frame-diff waiters twice.
    let replay = true;
    try {
      this.producer.attach(cb => binding.session.onFrame(frame => {
        if (this.binding !== binding || binding.writers) return;
        if (replay && (this.slot.peek()?.tsMs ?? -Infinity) >= frame.at) return;
        cb({
          data: frame.data, at: frame.at, width: frame.width, height: frame.height,
          ...(frame.rawBytes ? { rawBytes: Buffer.from(frame.rawBytes) } : {}),
        });
      }));
    } catch (error) {
      this.binding = undefined;
      throw error;
    } finally {
      replay = false;
    }
  }

  yieldForInput(session: CdpSession): (() => void) | undefined {
    const binding = this.binding;
    if (!binding || binding.session !== session) return;
    if (++binding.writers === 1) {
      this.producer.detach();
      session.pauseScreencastIfIdle?.();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--binding.writers || this.binding !== binding) return;
      this.subscribe(binding);
    };
  }
}
