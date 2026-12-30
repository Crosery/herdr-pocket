/**
 * Priority-Decoupled Mobile Portal Input Lane & Frame-ACK Coalescer (B-13).
 *
 * Strictly separates human interactive input (`pointer`, `key`, `wheel`, `text`) from
 * lower-priority frame delivery ACKs (`type: "ack"`) and capture pulls so heavy image
 * frames or slow-network ACKs can NEVER starve or blackhole clicks, wheels, or keystrokes.
 *
 * Also reconciles RPC-confirmed input delivery with 1Hz `portal_pulse.inputSeq`, preventing
 * false-positive `input_blackhole` evictions after stream rehome/transport switches while
 * performing deterministic automatic single-retry recovery on genuine silent blackholes.
 */
import {
  PORTAL_INPUT_RECOVERY_COOLDOWN_MS,
  classifyPortalInputLane,
  type PortalInputAction,
} from "@herdr-pocket/protocol";
import type { MobilePortalInputWatch } from "./portalFreezeWatch";

export interface PortalInputLaneDispatchOpts {
  readonly portalId: string;
  readonly input: PortalInputAction;
  readonly seq?: number;
}

export interface MobilePortalInputLaneControllerOptions {
  /** Dispatches an interactive or control `portal.input` RPC. */
  sendRpc: (input: PortalInputAction, opts: { priority: "interactive" | "background"; inputSeq?: number }) => Promise<{ url?: string; clipboardText?: string } | null>;
  /** Dispatches a coalesced frame delivery ACK RPC (`type: "ack"`). */
  sendAckRpc: (seq: number) => Promise<void>;
  /** Optional input watchdog tracking pending interactive sequences. */
  inputWatch?: () => MobilePortalInputWatch | null;
  /** Invoked when a genuine silent blackhole requires bypassing direct transport & poking the host. */
  onRecoverBlackhole?: (reason: string, stalledInput: PortalInputAction | null) => void;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

export interface MobilePortalInputLaneStats {
  interactiveDispatched: number;
  interactiveConfirmed: number;
  interactiveRecovered: number;
  ackSent: number;
  ackDeferredByInteractive: number;
  ackCoalesced: number;
}

function isCoalesciblePointerMove(input: PortalInputAction): boolean {
  return input.type === "pointer" && (input.action === "move" || input.action === "drag");
}

function isRetryableDiscreteInput(input: PortalInputAction): boolean {
  if (input.type === "key" || input.type === "text" || input.type === "wheel") return true;
  if (input.type === "pointer") {
    return input.action === "click" || input.action === "dblclick" || input.action === "down" || input.action === "up";
  }
  return false;
}

/**
 * Coordinates interactive input priority over frame ACKs and provides automatic
 * blackhole recovery without blocking or starving pointer/keyboard/wheel events.
 */
export class MobilePortalInputLaneController {
  private readonly sendRpc: MobilePortalInputLaneControllerOptions["sendRpc"];
  private readonly sendAckRpc: MobilePortalInputLaneControllerOptions["sendAckRpc"];
  private readonly getInputWatch: () => MobilePortalInputWatch | null;
  private readonly onRecoverBlackhole?: MobilePortalInputLaneControllerOptions["onRecoverBlackhole"];
  private readonly now: () => number;

  private activeInteractiveCount = 0;
  private ackInFlight = false;
  private ackStopped = false;
  private pendingAckSeq = 0;
  private lastAckedSeq = 0;
  private lastDiscreteInput: { input: PortalInputAction; seq: number; retried: boolean } | null = null;
  private lastRecoveryAtMs = 0;
  private closed = false;

  private interactiveDispatched = 0;
  private interactiveConfirmed = 0;
  private interactiveRecovered = 0;
  private ackSent = 0;
  private ackDeferredByInteractive = 0;
  private ackCoalesced = 0;

  constructor(opts: MobilePortalInputLaneControllerOptions) {
    this.sendRpc = opts.sendRpc;
    this.sendAckRpc = opts.sendAckRpc;
    this.getInputWatch = opts.inputWatch ?? (() => null);
    this.onRecoverBlackhole = opts.onRecoverBlackhole;
    this.now = opts.now ?? (() => Date.now());
  }

  get hasInFlightInteractive(): boolean {
    return this.activeInteractiveCount > 0;
  }

  get stats(): MobilePortalInputLaneStats {
    return {
      interactiveDispatched: this.interactiveDispatched,
      interactiveConfirmed: this.interactiveConfirmed,
      interactiveRecovered: this.interactiveRecovered,
      ackSent: this.ackSent,
      ackDeferredByInteractive: this.ackDeferredByInteractive,
      ackCoalesced: this.ackCoalesced,
    };
  }

  /**
   * Sends a `portal.input` action on its priority lane.
   * Interactive inputs (`pointer`/`key`/`wheel`/`text`) ALWAYS bypass frame ACK queueing
   * and immediately confirm their sequence in `MobilePortalInputWatch` upon RPC resolution.
   */
  async dispatchInput(input: PortalInputAction): Promise<{ url?: string; clipboardText?: string } | null> {
    if (this.closed) return null;
    const lane = classifyPortalInputLane(input);
    if (lane === "ack") {
      if (input.type === "ack" && typeof input.seq === "number") {
        this.enqueueFrameAck(input.seq);
      }
      return null;
    }

    if (lane !== "interactive") {
      return this.sendRpc(input, { priority: "interactive" });
    }

    const watch = this.getInputWatch();
    const seq = watch ? watch.recordInputDispatched(this.now()) : 0;
    this.interactiveDispatched += 1;
    this.activeInteractiveCount += 1;

    if (isRetryableDiscreteInput(input) && !isCoalesciblePointerMove(input)) {
      this.lastDiscreteInput = { input, seq, retried: false };
    }

    try {
      const res = await this.sendRpc(input, { priority: "interactive", ...(seq > 0 ? { inputSeq: seq } : {}) });
      if (seq > 0) {
        watch?.recordRpcConfirmed(seq);
      }
      this.interactiveConfirmed += 1;
      if (this.lastDiscreteInput && this.lastDiscreteInput.seq === seq) {
        this.lastDiscreteInput = null;
      }
      return res;
    } catch (err) {
      if (seq > 0) {
        watch?.recordRpcFailed(seq);
      }
      throw err;
    } finally {
      this.activeInteractiveCount = Math.max(0, this.activeInteractiveCount - 1);
      if (!this.closed && this.activeInteractiveCount === 0 && this.pendingAckSeq > this.lastAckedSeq) {
        this.flushFrameAck();
      }
    }
  }

  /**
   * Queues a frame delivery receipt (`type: "ack"`) on the low-priority lane.
   * Coalesces superseded sequence numbers and yields whenever an interactive input is in flight
   * so outbound bandwidth & WebSocket buffers stay strictly unblocked for user interaction.
   */
  enqueueFrameAck(seq: number): void {
    if (this.closed || this.ackStopped || !Number.isFinite(seq) || seq <= this.pendingAckSeq) return;
    if (this.pendingAckSeq > this.lastAckedSeq) {
      this.ackCoalesced += 1;
    }
    this.pendingAckSeq = seq;
    if (this.activeInteractiveCount > 0) {
      this.ackDeferredByInteractive += 1;
      return;
    }
    this.flushFrameAck();
  }

  private flushFrameAck(): void {
    if (this.closed || this.ackStopped || this.ackInFlight) return;
    if (this.activeInteractiveCount > 0) {
      this.ackDeferredByInteractive += 1;
      return;
    }
    if (this.pendingAckSeq <= this.lastAckedSeq) return;
    const seq = this.pendingAckSeq;
    this.ackInFlight = true;
    this.lastAckedSeq = seq;
    this.ackSent += 1;
    void this.sendAckRpc(seq)
      .catch((e: unknown) => {
        const code = (e as { code?: string } | null)?.code;
        if (code === "not_found" || code === "forbidden") this.ackStopped = true;
      })
      .finally(() => {
        this.ackInFlight = false;
        if (!this.closed && !this.ackStopped && this.activeInteractiveCount === 0 && this.pendingAckSeq > this.lastAckedSeq) {
          this.flushFrameAck();
        }
      });
  }

  /**
   * Handles a genuine blackhole bypass callback from `MobilePortalInputWatch`:
   * enforces recovery cooldown, invokes link bypass/poke callback, and performs one
   * deterministic retry of the stalled discrete interactive action (never silently lost).
   */
  handleBlackholeBypass(reason: string): boolean {
    if (this.closed) return false;
    const nowMs = this.now();
    if (this.lastRecoveryAtMs > 0 && nowMs - this.lastRecoveryAtMs < PORTAL_INPUT_RECOVERY_COOLDOWN_MS) {
      return false;
    }
    this.lastRecoveryAtMs = nowMs;
    this.interactiveRecovered += 1;
    const pendingDiscrete = this.lastDiscreteInput && !this.lastDiscreteInput.retried ? this.lastDiscreteInput : null;
    if (pendingDiscrete) pendingDiscrete.retried = true;
    this.onRecoverBlackhole?.(reason, pendingDiscrete?.input ?? null);
    if (pendingDiscrete) {
      void this.sendRpc(pendingDiscrete.input, { priority: "interactive", inputSeq: pendingDiscrete.seq })
        .then(() => {
          this.getInputWatch()?.recordRpcConfirmed(pendingDiscrete.seq);
          if (this.lastDiscreteInput?.seq === pendingDiscrete.seq) {
            this.lastDiscreteInput = null;
          }
        })
        .catch(() => {});
    }
    return true;
  }

  /** Resets frame ACK watermarks and reconciles watchdog state on transport switch / surface rebuild. */
  resetForRehome(): void {
    this.pendingAckSeq = 0;
    this.lastAckedSeq = 0;
    this.ackStopped = false;
    this.getInputWatch()?.resetForRehome();
  }

  close(): void {
    this.closed = true;
    this.ackStopped = true;
    this.lastDiscreteInput = null;
  }
}
