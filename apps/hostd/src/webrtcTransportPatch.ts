/**
 * Hardened `werift@0.22.2` RTCSctpTransport Flush, Close/Reuse Purge, UTF-8 Accounting & Drain Watchdog.
 *
 * Companion module to `webrtcSctpPatch.ts` (split to keep every production module strictly `<= 800` lines):
 *  1. Tracks exact UTF-8 `Buffer.byteLength` in `datachannelSend` & non-negative clamp in `safeFlush`
 *     (eliminating negative `dc.bufferedAmount` drift after CJK/UTF-8 JSON frames).
 *  2. Purges closed/closing dynamic DataChannels (`hp-get`/`hp-put`) on `dataChannelClose` and
 *     `onReconfigStreams` so reused `streamId`s never deadlock on stale queued chunks.
 *  3. Prioritizes DCEP, `hp-fast`, `hp-rpc` heartbeats, `hp-get` `meta`/`error`, and `hp-put` control frames.
 *  4. Provides progress-aware `waitBufferedAmountBelow` and SDP `a=max-message-size` parser.
 */
import {
  WEBRTC_GET_CHANNEL,
  WEBRTC_PUT_CHANNEL,
  WEBRTC_RPC_CHANNEL,
} from "@herdr-pocket/protocol";
import type { RTCPeerConnection } from "werift";
import {
  HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS,
  SCTP_ESTABLISHED_STATE,
  WEBRTC_FAST_CHANNEL,
  patchWeriftSctpInternals,
  type WeriftDataChannelInternal,
  type WeriftInboundStream,
  type WeriftSctpTransportInternals,
} from "./webrtcSctpPatch.ts";

const SCTP_DATA_LAST_FRAG = 0x01;
const SCTP_DATA_FIRST_FRAG = 0x02;
const SCTP_DATA_UNORDERED = 0x04;
const uint16Gt = (a: number, b: number): boolean => a !== b && (((a - b) & 0xffff) < 0x8000);

/**
 * Fixes `werift@0.22.2` `InboundStream.popMessages()` forgetting `startPos = undefined` after
 * `yield`, which permanently stranded a subsequent ordered message (e.g. `hp-get`/`hp-put` `eof`)
 * whenever another stream (`hp-portal`/`hp-rpc`) allocated TSNs in between the two messages.
 */
export function patchInboundStreamPop(stream: WeriftInboundStream | undefined): WeriftInboundStream | undefined {
  if (!stream || stream.__hpPopPatched || !Array.isArray(stream.reassembly)) return stream;
  stream.__hpPopPatched = true;
  stream.popMessages = function* popMessagesPatched(this: WeriftInboundStream): Generator<[number, number, Buffer]> {
    const q = this.reassembly!;
    let pos = 0;
    let startPos: number | undefined;
    let expectedTsn = 0;
    let ordered = true;
    while (pos < q.length) {
      const chunk = q[pos]!;
      if (startPos === undefined) {
        ordered = ((chunk.flags ?? 0) & SCTP_DATA_UNORDERED) === 0;
        if (((chunk.flags ?? 0) & SCTP_DATA_FIRST_FRAG) === 0) {
          if (ordered) break;
          pos += 1;
          continue;
        }
        if (ordered && uint16Gt(chunk.streamSeqNum ?? 0, this.streamSequenceNumber)) break;
        expectedTsn = chunk.tsn!;
        startPos = pos;
      } else if (chunk.tsn !== expectedTsn) {
        if (ordered) break;
        startPos = undefined;
        pos += 1;
        continue;
      }
      if (((chunk.flags ?? 0) & SCTP_DATA_LAST_FRAG) !== 0) {
        const slices = q.slice(startPos, pos + 1).map((c) => c.userData!);
        const userData = slices.length === 1 ? slices[0]! : Buffer.concat(slices);
        q.splice(startPos, pos + 1 - startPos);
        if (ordered && chunk.streamSeqNum === this.streamSequenceNumber) {
          this.streamSequenceNumber = (this.streamSequenceNumber + 1) & 0xffff;
        }
        pos = startPos;
        startPos = undefined;
        yield [chunk.streamId!, chunk.protocol!, userData];
      } else {
        pos += 1;
        expectedTsn = (expectedTsn + 1) >>> 0;
      }
    }
  };
  return stream;
}

/** Poll cadence (ms) for checking WebRTC DataChannel `bufferedAmount` drain progress. */
export const WEBRTC_DC_DRAIN_POLL_MS = 15;
/**
 * Maximum consecutive silence (ms) with zero `bufferedAmount` decrease before declaring a DataChannel
 * genuinely stalled (replaces the old 2s hard timer that falsely killed healthy 38ms WAN bulk transfers).
 */
export const WEBRTC_DC_PROGRESS_STALL_MS = 10_000;
/** Hard upper wall-clock bound (ms) for a single `waitBufferedAmountBelow` drain wait even under slow drip. */
export const WEBRTC_DC_MAX_WAIT_MS = 45_000;

const WEBRTC_DCEP_PPID = 50;
const WEBRTC_STRING_PPID = 51;
const WEBRTC_BINARY_PPID = 53;
const SCTP_RECONFIG_OUTGOING_SSN_RESET = 13;
const SCTP_RECONFIG_DRAIN_CAP_MS = 2_000;
const MAX_CONTROL_PRIORITY_BYTES = 4096;
const SDP_MAX_MSG_SIZE_RE = /^a=max-message-size:(\d+)\s*$/im;
const MIN_SAFE_WEBRTC_MSG_BYTES = 4 * 1024;

function clampReduceBufferedAmount(channel: WeriftDataChannelInternal | undefined, bytes: number): void {
  if (!channel || typeof channel.addBufferedAmount !== "function" || bytes <= 0) return;
  const cur =
    typeof channel.bufferedAmount === "number" && Number.isFinite(channel.bufferedAmount)
      ? channel.bufferedAmount
      : 0;
  const dec = cur > 0 ? Math.min(cur, bytes) : 0;
  if (dec > 0) channel.addBufferedAmount(-dec);
}

/**
 * Patches `werift`'s `RTCSctpTransport` to:
 * 1. Track UTF-8 `Buffer.byteLength` symmetrically in `datachannelSend` & `safeFlush` (fixes negative `bufferedAmount`).
 * 2. Purge closed/closing dynamic DataChannels (`hp-get`/`hp-put`) on `dataChannelClose` and `onReconfigStreams`
 *    so reused `streamId`s never deadlock on stale chunks/SSNs.
 * 3. Prioritize DCEP, `hp-fast`, `hp-rpc` heartbeats, `hp-get` `meta`/`error`, and `hp-put` control frames.
 */
export function patchWeriftSctpTransport(sctpTransport: WeriftSctpTransportInternals | undefined): void {
  if (!sctpTransport || sctpTransport.__hpFlushPatched) return;
  if (
    typeof sctpTransport.dataChannelFlush !== "function" ||
    !Array.isArray(sctpTransport.dataChannelQueue) ||
    !sctpTransport.sctp
  ) {
    return;
  }
  sctpTransport.__hpFlushPatched = true;
  const sctp = sctpTransport.sctp;
  const isRealWeriftSctp =
    typeof sctp.updateRto === "function" && typeof sctp.maybeAbandon === "function";
  let flushing = false;
  let flushAgain = false;

  const isControlHeartbeatPayload = (userData: Buffer | undefined): boolean => {
    if (!userData || userData.length === 0 || userData.length > MAX_CONTROL_PRIORITY_BYTES) return false;
    const prefix = userData.subarray(0, Math.min(userData.length, 32)).toString("utf8");
    return (
      prefix.startsWith('{"type":"pong"') ||
      prefix.startsWith('{"type":"ping"') ||
      prefix.startsWith('{"type":"welcome"')
    );
  };

  const isFileChannelControlPayload = (label: string | undefined, userData: Buffer | undefined): boolean => {
    if (!userData || userData.length === 0 || userData.length > MAX_CONTROL_PRIORITY_BYTES) return false;
    if (label !== WEBRTC_GET_CHANNEL && label !== WEBRTC_PUT_CHANNEL) return false;
    const prefix = userData.subarray(0, Math.min(userData.length, 28)).toString("utf8");
    return (
      prefix.startsWith('{"type":"meta"') ||
      prefix.startsWith('{"type":"ready"') ||
      prefix.startsWith('{"type":"done"') ||
      prefix.startsWith('{"type":"error"')
    );
  };

  const isHighPriority = (
    entry: NonNullable<WeriftSctpTransportInternals["dataChannelQueue"]>[number],
  ): boolean =>
    entry[1] === WEBRTC_DCEP_PPID ||
    entry[0]?.label === WEBRTC_FAST_CHANNEL ||
    (entry[0]?.label === WEBRTC_RPC_CHANNEL && isControlHeartbeatPayload(entry[2])) ||
    isFileChannelControlPayload(entry[0]?.label, entry[2]);

  const isClosedChannel = (ch: WeriftDataChannelInternal | undefined): boolean =>
    ch?.readyState === "closing" || ch?.readyState === "closed";

  const hasPendingChunksForStreams = (streams: readonly number[]): boolean => {
    if (streams.length === 0) return false;
    const target = new Set(streams);
    if (sctp.outboundQueue?.some((c) => typeof c.streamId === "number" && target.has(c.streamId))) {
      return true;
    }
    if (sctp.sentQueue?.some((c) => typeof c.streamId === "number" && target.has(c.streamId))) {
      return true;
    }
    return false;
  };

  const purgeClosedStream = (streamId?: number, targetChannel?: WeriftDataChannelInternal): void => {
    const q = sctpTransport.dataChannelQueue;
    if (Array.isArray(q) && q.length > 0) {
      let write = 0;
      for (let i = 0; i < q.length; i++) {
        const entry = q[i]!;
        const [ch, proto, userData] = entry;
        const match =
          proto !== WEBRTC_DCEP_PPID &&
          ((targetChannel !== undefined && ch === targetChannel) ||
            (streamId !== undefined && ch?.id === streamId && (targetChannel === undefined || isClosedChannel(ch))));
        if (match) {
          clampReduceBufferedAmount(ch, userData.length);
          continue;
        }
        q[write++] = entry;
      }
      q.length = write;
    }
    if (typeof streamId === "number") {
      sctp.__hpPurgeOutboundStream?.(streamId);
    }
  };

  // RFC 6525 §5.1.1 + RFC 8831 §6.7 two-phase stream-reset sequencing:
  // 1. Wait until all in-flight chunks of a closing stream drain from `outboundQueue` & `sentQueue`
  //    so `lastTsn` covers every old fragment and zero stale SSN fragments leak after peer reset.
  // 2. Complete our own `OutgoingSSNResetRequest` (resetting `outboundStreamSeq[sid]` to 0) BEFORE
  //    sending `ReconfigResponse` for the peer's reset, so when the peer marks the channel `closed`
  //    and immediately reuses `streamId`, both directions are already 100% reset with zero late
  //    `OutgoingSSNReset` killing the newly opened channel.
  const deferredIncomingResets: Array<{
    param: { type?: number; requestSequence?: number; streams?: number[] };
    streams: number[];
    outgoingInitiated: boolean;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  let reconfigDrainTimer: ReturnType<typeof setTimeout> | null = null;

  const hasActiveOutboundSsn = (streams: readonly number[]): boolean => {
    const seqMap = sctp.outboundStreamSeq;
    if (!seqMap) return false;
    return streams.some((sid) => Boolean(seqMap[sid]));
  };

  const origReceiveReconfigParam =
    isRealWeriftSctp && typeof sctp.receiveReconfigParam === "function"
      ? sctp.receiveReconfigParam.bind(sctp)
      : null;
  const origTransmitReconfigRequest =
    isRealWeriftSctp && typeof sctp.transmitReconfigRequest === "function"
      ? sctp.transmitReconfigRequest.bind(sctp)
      : null;

  const flushDeferredStreamResets = (): void => {
    if (origReceiveReconfigParam && deferredIncomingResets.length > 0) {
      let idx = 0;
      while (idx < deferredIncomingResets.length) {
        const item = deferredIncomingResets[idx]!;
        if (hasPendingChunksForStreams(item.streams)) {
          idx += 1;
          continue;
        }
        if (hasActiveOutboundSsn(item.streams)) {
          if (!item.outgoingInitiated) {
            item.outgoingInitiated = true;
            const q = (sctp.reconfigQueue ??= []);
            for (const sid of item.streams) {
              if (sctp.outboundStreamSeq?.[sid] && !q.includes(sid) && !sctp.reconfigRequest?.streams?.includes(sid)) {
                q.push(sid);
              }
            }
            void sctp.transmitReconfigRequest?.().catch(() => {});
          }
          idx += 1;
          continue;
        }
        deferredIncomingResets.splice(idx, 1);
        clearTimeout(item.timer);
        void origReceiveReconfigParam(item.param).catch(() => {});
      }
    }
    if (
      origTransmitReconfigRequest &&
      Array.isArray(sctp.reconfigQueue) &&
      sctp.reconfigQueue.length > 0 &&
      !sctp.reconfigRequest &&
      sctp.reconfigQueue.some((sid) => !hasPendingChunksForStreams([sid]))
    ) {
      void sctp.transmitReconfigRequest?.().catch(() => {});
    }
    if (
      deferredIncomingResets.length === 0 &&
      (!Array.isArray(sctp.reconfigQueue) || sctp.reconfigQueue.length === 0) &&
      reconfigDrainTimer
    ) {
      clearInterval(reconfigDrainTimer);
      reconfigDrainTimer = null;
    }
  };

  const ensureReconfigDrainPoll = (): void => {
    if (reconfigDrainTimer) return;
    reconfigDrainTimer = setInterval(flushDeferredStreamResets, 15);
    reconfigDrainTimer.unref?.();
  };

  if (origReceiveReconfigParam) {
    sctp.receiveReconfigParam = async (param) => {
      if (
        param?.type === SCTP_RECONFIG_OUTGOING_SSN_RESET &&
        Array.isArray(param.streams) &&
        param.streams.length > 0
      ) {
        const streams = param.streams.filter((id): id is number => typeof id === "number");
        for (const sid of streams) {
          const dc = sctpTransport.dataChannels?.[sid];
          if (dc && dc.readyState !== "closing" && dc.readyState !== "closed") {
            dc.setReadyState?.("closing");
          }
          purgeClosedStream(sid, dc);
        }
        const needDrain = hasPendingChunksForStreams(streams);
        const needOutboundResetFirst = hasActiveOutboundSsn(streams);
        if (needDrain || needOutboundResetFirst) {
          const dup = deferredIncomingResets.some(
            (e) =>
              param.requestSequence !== undefined &&
              e.param.requestSequence === param.requestSequence,
          );
          if (!dup) {
            const entry = {
              param,
              streams,
              outgoingInitiated: false,
              timer: setTimeout(() => {
                const pos = deferredIncomingResets.indexOf(entry);
                if (pos >= 0) {
                  deferredIncomingResets.splice(pos, 1);
                  void origReceiveReconfigParam(param).catch(() => {});
                }
              }, SCTP_RECONFIG_DRAIN_CAP_MS),
            };
            entry.timer.unref?.();
            deferredIncomingResets.push(entry);
            ensureReconfigDrainPoll();
          }
          if (needDrain) {
            void sctp.transmit?.().catch(() => {});
          } else {
            flushDeferredStreamResets();
          }
          return;
        }
      }
      await origReceiveReconfigParam(param);
      flushDeferredStreamResets();
    };
  }

  if (origTransmitReconfigRequest) {
    sctp.transmitReconfigRequest = async () => {
      const q = sctp.reconfigQueue;
      if (!Array.isArray(q) || q.length === 0 || sctp.reconfigRequest) {
        return origTransmitReconfigRequest();
      }
      const ready: number[] = [];
      const waiting: number[] = [];
      for (const sid of q) {
        purgeClosedStream(sid);
        if (hasPendingChunksForStreams([sid])) waiting.push(sid);
        else ready.push(sid);
      }
      if (ready.length === 0) {
        ensureReconfigDrainPoll();
        if (
          (sctp.outboundQueue?.length ?? 0) > 0 ||
          Boolean(sctp.sentQueue?.some((c) => c.retransmit))
        ) {
          void sctp.transmit?.().catch(() => {});
        }
        return;
      }
      sctp.reconfigQueue = ready;
      try {
        await origTransmitReconfigRequest();
      } finally {
        if (waiting.length > 0) {
          sctp.reconfigQueue = [...(sctp.reconfigQueue ?? []), ...waiting];
          ensureReconfigDrainPoll();
        }
      }
    };
  }

  if (typeof sctp.onSackReceived === "function") {
    const origOnSack = sctp.onSackReceived.bind(sctp);
    sctp.onSackReceived = async () => {
      flushDeferredStreamResets();
      await origOnSack();
    };
  }

  if (typeof sctpTransport.datachannelSend === "function") {
    sctpTransport.datachannelSend = (channel, data) => {
      if (isClosedChannel(channel)) return;
      const isStr = typeof data === "string";
      const userData = isStr ? Buffer.from(data, "utf8") : Buffer.isBuffer(data) ? data : Buffer.from(data);
      channel.addBufferedAmount?.(userData.length);
      sctpTransport.dataChannelQueue!.push([
        channel,
        isStr ? WEBRTC_STRING_PPID : WEBRTC_BINARY_PPID,
        userData,
      ]);
      void sctpTransport.dataChannelFlush?.();
    };
  }

  if (typeof sctpTransport.dataChannelClose === "function") {
    const origClose = sctpTransport.dataChannelClose.bind(sctpTransport);
    sctpTransport.dataChannelClose = (channel) => {
      purgeClosedStream(channel?.id, channel);
      origClose(channel);
    };
  }

  sctp.onReconfigStreams?.subscribe?.((ids) => {
    for (const id of ids) {
      purgeClosedStream(id);
    }
  });

  const pickNextIndex = (
    queue: NonNullable<WeriftSctpTransportInternals["dataChannelQueue"]>,
    bulkPaused: boolean,
  ): number => {
    for (let i = 0; i < queue.length; i++) {
      if (isHighPriority(queue[i]!)) return i;
    }
    return bulkPaused ? -1 : 0;
  };

  const safeFlush = async (): Promise<void> => {
    if (flushing) {
      flushAgain = true;
      return;
    }
    flushing = true;
    try {
      do {
        flushAgain = false;
        if (sctp.associationState !== SCTP_ESTABLISHED_STATE) return;
        const queue = sctpTransport.dataChannelQueue!;
        while (queue.length > 0) {
          const outboundLen = sctp.outboundQueue?.length ?? 0;
          const bulkPaused = outboundLen >= HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS;
          const idx = pickNextIndex(queue, bulkPaused);
          if (idx < 0) break;
          const entry = queue.splice(idx, 1)[0]!;
          const [channel, protocol, userData] = entry;
          if (protocol !== WEBRTC_DCEP_PPID && isClosedChannel(channel)) {
            clampReduceBufferedAmount(channel, userData.length);
            continue;
          }
          let streamId = channel.id;
          if (streamId === undefined) {
            streamId = sctpTransport.dataChannelId ?? 0;
            const map = sctpTransport.dataChannels ?? {};
            const busyReset = (id: number): boolean =>
              Object.hasOwn(map, String(id)) ||
              Boolean(sctp.reconfigRequest?.streams?.includes(id)) ||
              Boolean(sctp.reconfigQueue?.includes(id)) ||
              deferredIncomingResets.some((e) => e.streams.includes(id));
            while (busyReset(streamId)) {
              streamId += 2;
            }
            map[streamId] = channel;
            channel.setId?.(streamId);
          }
          if (channel.label === WEBRTC_FAST_CHANNEL && typeof streamId === "number") {
            (sctp.__hpFastStreamIds ??= new Set<number>()).add(streamId);
          }
          const priority = isHighPriority(entry);
          if (protocol === WEBRTC_DCEP_PPID) {
            sctp.__hpNextSendPriority = true;
            const p = sctp.send!(streamId, protocol, userData, { ordered: true });
            if (isRealWeriftSctp) {
              void p?.catch(() => {});
            } else {
              await p;
            }
          } else {
            const expiry = channel.maxPacketLifeTime
              ? Date.now() / 1000 + channel.maxPacketLifeTime / 1000
              : undefined;
            if (priority) sctp.__hpNextSendPriority = true;
            const p = sctp.send!(streamId, protocol, userData, {
              expiry,
              maxRetransmits: channel.maxRetransmits,
              ordered: channel.ordered,
            });
            if (isRealWeriftSctp) {
              void p?.catch(() => {});
            } else {
              await p;
            }
            if (typeof channel.bufferedAmount === "number") {
              clampReduceBufferedAmount(channel, userData.length);
            } else {
              channel.addBufferedAmount?.(-userData.length);
            }
          }
        }
      } while (flushAgain);
    } finally {
      flushing = false;
    }
  };

  sctpTransport.dataChannelFlush = safeFlush;
  sctp.__hpOnBulkResume = () => {
    if ((sctpTransport.dataChannelQueue?.length ?? 0) > 0) {
      void safeFlush().catch(() => {});
    }
  };
  sctp.flush?.subscribe?.(() => {
    if ((sctpTransport.dataChannelQueue?.length ?? 0) > 0) {
      void safeFlush().catch(() => {});
    }
  });
}

export function enableWeriftSctpPipelining(pc: RTCPeerConnection, log?: (msg: string) => void): void {
  const sctpTransport = (pc as unknown as { sctpTransport?: WeriftSctpTransportInternals }).sctpTransport;
  patchWeriftSctpInternals(sctpTransport?.sctp, log);
  patchWeriftSctpTransport(sctpTransport);
}

export interface WaitBufferedAmountOptions {
  pollMs?: number;
  progressStallMs?: number;
  maxWaitMs?: number;
  now?: () => number;
  onProgress?: () => void;
}

export interface BufferedAmountWatchChannel {
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold?: number;
  readonly bufferedAmountLow?: {
    subscribe: (cb: () => void) => { unSubscribe: () => void };
  };
}

/**
 * Progress-aware stall watchdog waiting for `dc.bufferedAmount <= threshold`.
 * Resets its stall clock whenever `bufferedAmount` drops below `minSeenBuffered`, so steady WAN
 * transfers continue cleanly without falsely triggering stall eviction.
 */
export async function waitBufferedAmountBelow(
  dc: BufferedAmountWatchChannel,
  threshold: number,
  opts?: WaitBufferedAmountOptions,
): Promise<boolean> {
  if (dc.readyState !== "open") return false;
  if (dc.bufferedAmount <= threshold) return true;
  const pollMs = Math.max(1, opts?.pollMs ?? WEBRTC_DC_DRAIN_POLL_MS);
  const progressStallMs = Math.max(pollMs, opts?.progressStallMs ?? WEBRTC_DC_PROGRESS_STALL_MS);
  const maxWaitMs = Math.max(progressStallMs, opts?.maxWaitMs ?? WEBRTC_DC_MAX_WAIT_MS);
  const nowFn = opts?.now ?? Date.now;
  try {
    dc.bufferedAmountLowThreshold = threshold;
  } catch {
    // ignore in minimal mock DataChannel shims
  }
  return await new Promise<boolean>((resolve) => {
    let done = false;
    const startedAt = nowFn();
    let lastProgressAt = startedAt;
    let minSeenBuffered = dc.bufferedAmount;

    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      sub?.unSubscribe?.();
      resolve(ok);
    };

    const check = () => {
      if (dc.readyState !== "open") {
        finish(false);
        return;
      }
      const cur = dc.bufferedAmount;
      if (cur <= threshold) {
        opts?.onProgress?.();
        finish(true);
        return;
      }
      const now = nowFn();
      if (cur < minSeenBuffered) {
        minSeenBuffered = cur;
        lastProgressAt = now;
        opts?.onProgress?.();
      }
      if (now - lastProgressAt >= progressStallMs || now - startedAt >= maxWaitMs) {
        finish(false);
      }
    };

    const sub = dc.bufferedAmountLow?.subscribe?.(() => check());
    const poll = setInterval(check, pollMs);
    poll.unref?.();
  });
}

/** Max wait (ms) for a newly opened dynamic file channel (`hp-get`/`hp-put`) to receive its initial command. */
export const WEBRTC_FILE_CHANNEL_OPEN_TIMEOUT_MS = 15_000;
/** Max inactivity (ms) on an active `hp-put` channel before aborting leaked writers and releasing withheld rwnd. */
export const WEBRTC_FILE_CHANNEL_IDLE_TIMEOUT_MS = 45_000;

export interface ResettableChannelTimer {
  arm(ms: number): void;
  clear(): void;
}

/** Creates an unref'd single-slot idle/open watchdog timer for dynamic WebRTC file channels. */
export function createResettableChannelTimer(onTimeout: () => void): ResettableChannelTimer {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return {
    arm(ms: number) {
      if (timer !== null) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        onTimeout();
      }, Math.max(10, ms));
      timer.unref?.();
    },
    clear() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/** Parses remote SDP `a=max-message-size:<N>` and bounds it safely against `defaultChunkBytes`. */
export function resolveRemoteWebRtcChunkBytes(sdp: string, defaultChunkBytes: number): number {
  const m = SDP_MAX_MSG_SIZE_RE.exec(sdp);
  if (!m?.[1]) return defaultChunkBytes;
  const parsed = Number(m[1]);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultChunkBytes;
  return Math.max(MIN_SAFE_WEBRTC_MSG_BYTES, Math.min(defaultChunkBytes, Math.floor(parsed)));
}
