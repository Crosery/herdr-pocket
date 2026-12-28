/**
 * Hardened `werift@0.22.2` SCTP & RTCSctpTransport Runtime Patch Module.
 *
 * Extracted from `webrtc.ts` to keep `webrtc.ts` strictly below its file-size ratchet while
 * eliminating every root-cause P0 deadlock/drift bug in `werift`'s bundled SCTP stack:
 *  1. Pipelined `send()` & strict RFC 9260 `cwnd` enforcement without wiping `outboundQueue`.
 *  2. Fixed `timer3Restart()` millisecond conversion (`rto * 1000`, never raw seconds) & bounded RTO.
 *  3. Deferred TSN assignment + RFC 9260 §6.9 message-boundary priority preemption (`hp-fast`,
 *     DCEP, `hp-rpc` heartbeats, `hp-get` `meta`/`error`, `hp-put` `ready`/`done`/`error`) so
 *     `sentQueue` stays strictly monotonic `+1` by TSN (eliminating out-of-order TSN deadlocks).
 *  4. Clean `dataChannelClose` & `onReconfigStreams` queue purging so closing/canceling dynamic
 *     `hp-get` / `hp-put` DataChannels never leaks stale chunks or corrupts reused `streamId` SSNs.
 *  5. Exact UTF-8 `Buffer.byteLength` tracking in `datachannelSend` + non-negative clamp in
 *     `safeFlush` (eliminating negative `dc.bufferedAmount` drift after CJK/UTF-8 JSON messages).
 *  6. Numeric RFC 1982 TSN ordering in SACK gap blocks + SACK+DATA piggybacking + batched-SACK
 *     fast retransmit with cooldown + exact per-message `maybeAbandon`.
 */
import { patchInboundStreamPop } from "./webrtcTransportPatch.ts";
import type { WeriftSctpChunk, WeriftSctpInternals } from "./webrtcSctpTypes.ts";
export type {
  WeriftDataChannelInternal,
  WeriftInboundStream,
  WeriftSctpChunk,
  WeriftSctpInternals,
  WeriftSctpTransportInternals,
} from "./webrtcSctpTypes.ts";

/** Optional high-priority interactive DataChannel (ping/pong, terminal.input/resize, interactive stream). */
export const WEBRTC_FAST_CHANNEL = "hp-fast";
/** Optional bulk DataChannel for large RPCs/streams (backwards-compatible with single `hp-rpc`). */
export const WEBRTC_BULK_CHANNEL = "hp-bulk";

export const WERIFT_USERDATA_MAX_LENGTH = 1200;
export const HP_SCTP_RTO_INITIAL_S = 0.16; // 160ms (<= 300ms)
const HP_SCTP_RTO_MIN_S = 0.08;            // 80ms (<= 150ms)
const HP_SCTP_RTO_MAX_S = 10;              // 10s cap
const HP_SCTP_RTO_ALPHA = 1 / 8;
const HP_SCTP_RTO_BETA = 1 / 4;
const HP_SCTP_MIN_CWND = 4 * WERIFT_USERDATA_MAX_LENGTH; // 4.8KB floor on timeout
/** Initial congestion window (38.4 KB) so 38ms WAN paths ramp bulk transfers smoothly without slow-start stalls. */
export const HP_SCTP_INIT_CWND = 32 * WERIFT_USERDATA_MAX_LENGTH;
/** Max normal-state burst chunks (38.4 KB) emitted per transmit turn; fast-recovery remains bounded at 4 chunks. */
export const HP_SCTP_NORMAL_BURST_CHUNKS = 32;
const HP_SCTP_FAST_RECOVERY_BURST_CHUNKS = 4;
const HP_SCTP_SACK_PIGGYBACK_COUNT = 4; // RFC 9260 §6.10 SACK+DATA bundling redundancy on lossy links
const HP_SCTP_FAST_RTX_MIN_COOLDOWN_MS = 80;
const HP_SCTP_FAST_RTX_RTO_RATIO = 0.75;
const HP_SCTP_DATA_LAST_FRAG = 0x01;
const HP_SCTP_DATA_FIRST_FRAG = 0x02;
const HP_SCTP_DATA_UNORDERED = 0x04;
/** High-water chunk depth at which `safeFlush` pauses dequeuing bulk frames so interactive frames keep headroom. */
export const HP_SCTP_OUTBOUND_BULK_PAUSE_CHUNKS = 96;
/** Low-water resume chunk depth (half of pause threshold) that immediately wakes `safeFlush` to keep the SCTP pipe full. */
export const HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS = 48;
/** werift SCTP_STATE.ESTABLISHED numeric constant. */
export const SCTP_ESTABLISHED_STATE = 4;

let loggedWeriftFieldMismatch = false;

const tsnCompare = (a: number, b: number): number => (a - b) | 0;
const tsnGt = (a: number, b: number): boolean => ((a - b) | 0) > 0;
const tsnGte = (a: number, b: number): boolean => ((a - b) | 0) >= 0;
const tsnPlusOne = (tsn: number): number => (tsn + 1) >>> 0;

function insertSentQueueByTsn(sentQueue: WeriftSctpChunk[], chunk: WeriftSctpChunk): void {
  const tsn = chunk.tsn;
  if (typeof tsn !== "number" || sentQueue.length === 0) {
    sentQueue.push(chunk);
    return;
  }
  let pos = sentQueue.length;
  while (pos > 0) {
    const prevTsn = sentQueue[pos - 1]?.tsn;
    if (typeof prevTsn !== "number" || tsnCompare(prevTsn, tsn) <= 0) break;
    pos -= 1;
  }
  if (pos === sentQueue.length) sentQueue.push(chunk);
  else sentQueue.splice(pos, 0, chunk);
}

/**
 * Patches `werift@0.22.2`'s SCTP engine (`sctp.js`):
 * - Pipelined `send()` + strict `cwnd` enforcement.
 * - Fixed `timer3Restart()` millisecond units + bounded initial/min RTO.
 * - Deferred TSN assignment + message-boundary priority preemption (never misorders `sentQueue`).
 * - Clean unsent-stream purge helper (`__hpPurgeOutboundStream`) for dynamic channel close/reuse.
 * - Numeric RFC 1982 SACK gap sorting + SACK+DATA bundling + batched-SACK fast-retransmit cooldown.
 */
export function patchWeriftSctpInternals(
  sctp: WeriftSctpInternals | undefined,
  log?: (msg: string) => void,
): boolean {
  if (!sctp) return false;
  if (sctp.__hpPipelined) return true;
  const hasRequired =
    typeof sctp.transmit === "function" &&
    typeof sctp.send === "function" &&
    typeof sctp.timer3Start === "function" &&
    typeof sctp.timer3Cancel === "function" &&
    typeof sctp.timer3Expired === "function" &&
    typeof sctp.sendChunk === "function" &&
    typeof sctp.flightSizeIncrease === "function" &&
    Array.isArray(sctp.outboundQueue) &&
    Array.isArray(sctp.sentQueue) &&
    typeof sctp.flush?.execute === "function";
  if (!hasRequired) {
    if (!loggedWeriftFieldMismatch) {
      loggedWeriftFieldMismatch = true;
      log?.("werift SCTP internals changed; skipping SCTP pipelining/T3 fix");
    }
    return false;
  }

  sctp.__hpPipelined = true;
  const fastStreamIds = (sctp.__hpFastStreamIds ??= new Set<number>());
  const isRealWeriftSctp =
    typeof sctp.updateRto === "function" && typeof sctp.maybeAbandon === "function";
  const useDeferredTsn = isRealWeriftSctp && typeof sctp.localTsn === "number";

  const rtoDelayMs = (): number => {
    if (isRealWeriftSctp) {
      const sec =
        typeof sctp.rto === "number" && Number.isFinite(sctp.rto) && sctp.rto > 0
          ? sctp.rto
          : HP_SCTP_RTO_INITIAL_S;
      return Math.max(
        Math.round(HP_SCTP_RTO_MIN_S * 1000),
        Math.min(Math.round(sec * 1000), HP_SCTP_RTO_MAX_S * 1000),
      );
    }
    return Math.max(50, Math.round((typeof sctp.rto === "number" && sctp.rto > 0 ? sctp.rto : 1) * 1000));
  };

  const syncFlightSize = (): void => {
    const sq = sctp.sentQueue!;
    if (sq.length === 0) {
      sctp.flightSize = 0;
      return;
    }
    if (!isRealWeriftSctp) return;
    let bytes = 0;
    for (const c of sq) {
      if (!c.acked && !c.abandoned && !c.retransmit && typeof c.bookSize === "number") {
        bytes += c.bookSize;
      }
    }
    sctp.flightSize = bytes;
  };

  if (isRealWeriftSctp) {
    if (typeof sctp.srtt === "number" && Number.isFinite(sctp.srtt) && sctp.srtt > 0) {
      const rv = typeof sctp.rttvar === "number" && Number.isFinite(sctp.rttvar) ? sctp.rttvar : sctp.srtt / 2;
      sctp.rto = Math.max(HP_SCTP_RTO_MIN_S, Math.min(sctp.srtt + 4 * rv, HP_SCTP_RTO_MAX_S));
    } else if (typeof sctp.rto !== "number" || sctp.rto > HP_SCTP_RTO_INITIAL_S) {
      sctp.rto = HP_SCTP_RTO_INITIAL_S;
    }
    if (!sctp.srtt && typeof sctp.cwnd === "number" && sctp.cwnd < HP_SCTP_INIT_CWND) {
      sctp.cwnd = HP_SCTP_INIT_CWND;
    }
    sctp.updateRto = (R: number) => {
      if (!Number.isFinite(R) || R < 0) return;
      if (!sctp.srtt) {
        sctp.rttvar = R / 2;
        sctp.srtt = R;
      } else {
        sctp.rttvar = (1 - HP_SCTP_RTO_BETA) * (sctp.rttvar ?? 0) + HP_SCTP_RTO_BETA * Math.abs(sctp.srtt - R);
        sctp.srtt = (1 - HP_SCTP_RTO_ALPHA) * sctp.srtt + HP_SCTP_RTO_ALPHA * R;
      }
      sctp.rto = Math.max(HP_SCTP_RTO_MIN_S, Math.min(sctp.srtt + 4 * (sctp.rttvar ?? 0), HP_SCTP_RTO_MAX_S));
    };

    sctp.timer3Start = () => {
      if (sctp.timer3Handle) return;
      sctp.timer3Handle = setTimeout(() => sctp.timer3Expired!(), rtoDelayMs());
      sctp.timer3Handle.unref?.();
    };

    sctp.maybeAbandon = (chunk: WeriftSctpChunk) => {
      if (chunk.abandoned) return true;
      const exceededRetransmits =
        typeof chunk.maxRetransmits === "number" &&
        Number.isFinite(chunk.maxRetransmits) &&
        chunk.maxRetransmits < chunk.sentCount;
      const expired =
        typeof chunk.expiry === "number" &&
        Number.isFinite(chunk.expiry) &&
        chunk.expiry > 0 &&
        chunk.expiry < Date.now() / 1000;
      if (!exceededRetransmits && !expired) return false;

      const sq = sctp.sentQueue!;
      const chunkPos = sq.indexOf(chunk);
      if (chunkPos < 0) {
        chunk.abandoned = true;
        chunk.retransmit = false;
        return true;
      }
      const sameMessage = (candidate: WeriftSctpChunk): boolean =>
        candidate === chunk ||
        (candidate.streamId === chunk.streamId &&
          chunk.streamSeqNum !== undefined &&
          candidate.streamSeqNum === chunk.streamSeqNum);

      for (let pos = chunkPos; pos >= 0; pos--) {
        const oChunk = sq[pos]!;
        if (!sameMessage(oChunk)) break;
        oChunk.abandoned = true;
        oChunk.retransmit = false;
        if (typeof oChunk.flags === "number" && (oChunk.flags & HP_SCTP_DATA_FIRST_FRAG) !== 0) {
          break;
        }
      }
      for (let pos = chunkPos; pos < sq.length; pos++) {
        const oChunk = sq[pos]!;
        if (!sameMessage(oChunk)) break;
        oChunk.abandoned = true;
        oChunk.retransmit = false;
        if (typeof oChunk.flags === "number" && (oChunk.flags & HP_SCTP_DATA_LAST_FRAG) !== 0) {
          break;
        }
      }
      syncFlightSize();
      return true;
    };

    sctp.timer3Expired = () => {
      sctp.timer3Handle = undefined;
      for (const chunk of sctp.sentQueue!) {
        if (chunk.acked || chunk.abandoned) continue;
        if (!sctp.maybeAbandon!(chunk)) {
          chunk.retransmit = true;
        }
      }
      sctp.updateAdvancedPeerAckPoint?.();
      sctp.fastRecoveryExit = undefined;
      sctp.flightSize = 0;
      sctp.partialBytesAcked = 0;
      const curCwnd =
        typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : HP_SCTP_MIN_CWND;
      sctp.ssthresh = Math.max(Math.floor(curCwnd / 2), HP_SCTP_MIN_CWND);
      sctp.cwnd = Math.max(HP_SCTP_MIN_CWND, sctp.ssthresh);
      const curRto =
        typeof sctp.rto === "number" && Number.isFinite(sctp.rto) && sctp.rto > 0
          ? sctp.rto
          : HP_SCTP_RTO_INITIAL_S;
      sctp.rto = Math.max(HP_SCTP_RTO_MIN_S, Math.min(curRto * 1.5, 2.0));
      void sctp.transmit!().catch(() => {});
    };

    if (typeof sctp.receiveSackChunk === "function") {
      const origReceiveSack = sctp.receiveSackChunk.bind(sctp);
      sctp.receiveSackChunk = async (chunk) => {
        await origReceiveSack(chunk);
        syncFlightSize();
        const sq = sctp.sentQueue;
        if (!chunk?.gaps?.length || !sq || sq.length < 3) {
          if (sq && sq.length === 0 && !sctp.forwardTsnChunk) sctp.timer3Cancel!();
          if (sctp.outboundQueue!.length > 0 && (sctp.flightSize ?? 0) < (sctp.cwnd ?? 0)) {
            await sctp.transmit!().catch(() => {});
          }
          return;
        }
        const now = Date.now();
        const cooldownMs = Math.max(
          HP_SCTP_FAST_RTX_MIN_COOLDOWN_MS,
          Math.round(rtoDelayMs() * HP_SCTP_FAST_RTX_RTO_RATIO),
        );
        let ackedAhead = 0;
        let triggered = false;
        let abandonedAny = false;
        for (let i = sq.length - 1; i >= 0; i--) {
          const item = sq[i]!;
          if (item.acked) {
            ackedAhead += 1;
          } else if (ackedAhead >= 2 && !item.abandoned && !item.retransmit) {
            if (item.__hpLastFastRtxAt !== undefined && now - item.__hpLastFastRtxAt < cooldownMs) {
              continue;
            }
            if (!sctp.maybeAbandon!(item)) {
              item.misses = 0;
              item.retransmit = true;
              item.__hpLastFastRtxAt = now;
              sctp.flightSizeDecrease?.(item);
              triggered = true;
            } else {
              abandonedAny = true;
            }
          }
        }
        if (abandonedAny) {
          sctp.updateAdvancedPeerAckPoint?.();
        }
        syncFlightSize();
        if (sctp.sentQueue!.length === 0 && !sctp.forwardTsnChunk) {
          sctp.timer3Cancel!();
        }
        if (triggered || Boolean(sctp.forwardTsnChunk) || (abandonedAny && sctp.outboundQueue!.length > 0)) {
          if (triggered) sctp.fastRecoveryTransmit = true;
          await sctp.transmit!().catch(() => {});
        }
      };
    }

    // NOTE: On Host peers `patchWeriftSctpInternals` runs during `acceptOffer` BEFORE SCTP INIT
    // arrives, when `sctp.lastReceivedTsn` is still `undefined` (`void 0`). Never gate receiver
    // patches on `typeof sctp.lastReceivedTsn === "number"` at patch time!
    if (sctp.sackMisOrdered instanceof Set) {
      let piggybackSackRemaining = sctp.sackNeeded ? HP_SCTP_SACK_PIGGYBACK_COUNT : 0;

      sctp.markReceived = (tsn: number) => {
        piggybackSackRemaining = HP_SCTP_SACK_PIGGYBACK_COUNT;
        if (typeof sctp.lastReceivedTsn !== "number") {
          sctp.lastReceivedTsn = tsn;
          return false;
        }
        if (tsnGte(sctp.lastReceivedTsn, tsn) || sctp.sackMisOrdered!.has(tsn)) {
          sctp.sackDuplicates?.push(tsn);
          return true;
        }
        sctp.sackMisOrdered!.add(tsn);
        for (const orderedTsn of [...sctp.sackMisOrdered!].sort(tsnCompare)) {
          if (orderedTsn === tsnPlusOne(sctp.lastReceivedTsn)) {
            sctp.lastReceivedTsn = orderedTsn;
          } else {
            break;
          }
        }
        const isObsolete = (x: number) => tsnGt(x, sctp.lastReceivedTsn!);
        if (Array.isArray(sctp.sackDuplicates)) {
          sctp.sackDuplicates = sctp.sackDuplicates.filter(isObsolete);
        }
        sctp.sackMisOrdered = new Set([...sctp.sackMisOrdered!].filter(isObsolete));
        return false;
      };

      if (typeof sctp.timerReconfigHandleExpired === "function") {
        const origReconfigExpired = sctp.timerReconfigHandleExpired.bind(sctp);
        sctp.timerReconfigHandleExpired = async () => {
          const savedRto = sctp.rto;
          try {
            await origReconfigExpired();
          } finally {
            if (typeof savedRto === "number" && Number.isFinite(savedRto) && savedRto > 0) {
              sctp.rto = savedRto;
            }
          }
        };
      }

      if (typeof sctp.getInboundStream === "function" && typeof sctp.receive === "function") {
        const origGetInboundStream = sctp.getInboundStream.bind(sctp);
        sctp.getInboundStream = (streamId: number) => patchInboundStreamPop(origGetInboundStream(streamId))!;
        if (sctp.inboundStreams) {
          for (const existing of Object.values(sctp.inboundStreams)) {
            patchInboundStreamPop(existing);
          }
        }
        sctp.receiveForwardTsnChunk = (chunk) => {
          sctp.sackNeeded = true;
          piggybackSackRemaining = HP_SCTP_SACK_PIGGYBACK_COUNT;
          if (typeof sctp.lastReceivedTsn === "number" && tsnGte(sctp.lastReceivedTsn, chunk.cumulativeTsn)) return;
          const isObsolete = (x: number) => tsnGt(x, sctp.lastReceivedTsn!);
          sctp.lastReceivedTsn = chunk.cumulativeTsn;
          sctp.sackMisOrdered = new Set([...sctp.sackMisOrdered!].filter(isObsolete));
          for (const orderedTsn of [...sctp.sackMisOrdered!].sort(tsnCompare)) {
            if (orderedTsn === tsnPlusOne(sctp.lastReceivedTsn!)) {
              sctp.lastReceivedTsn = orderedTsn;
            } else {
              break;
            }
          }
          if (Array.isArray(sctp.sackDuplicates)) {
            sctp.sackDuplicates = sctp.sackDuplicates.filter(isObsolete);
          }
          sctp.sackMisOrdered = new Set([...sctp.sackMisOrdered!].filter(isObsolete));
          // RFC 3758 §3.6: prune ONLY chunks abandoned by FORWARD-TSN (tsn <= chunk.cumulativeTsn).
          // NEVER prune up to `sctp.lastReceivedTsn`, which already merged live contiguous TSNs
          // from other reliable streams (`hp-get`/`hp-put`/`hp-rpc`) waiting on a later fragment!
          if (sctp.inboundStreams) {
            for (const inboundStream of Object.values(sctp.inboundStreams)) {
              const freed = inboundStream.pruneChunks(chunk.cumulativeTsn);
              if (typeof sctp.advertisedRwnd === "number") sctp.advertisedRwnd += freed;
            }
          }
          for (const [streamId, streamSeqNum] of chunk.streams) {
            const inboundStream = sctp.getInboundStream!(streamId);
            inboundStream.streamSequenceNumber = (streamSeqNum + 1) & 0xffff;
            for (const message of inboundStream.popMessages()) {
              if (typeof sctp.advertisedRwnd === "number") sctp.advertisedRwnd += message[2].length;
              sctp.receive!(...message);
            }
          }
        };
      }

      const rawSendChunk = sctp.sendChunk!.bind(sctp);
      sctp.sendChunk = (chunk: unknown) => {
        if (
          chunk &&
          typeof chunk === "object" &&
          Array.isArray((chunk as { gaps?: unknown }).gaps) &&
          typeof (chunk as { cumulativeTsn?: unknown }).cumulativeTsn === "number" &&
          sctp.sackMisOrdered instanceof Set
        ) {
          const sack = chunk as { cumulativeTsn: number; gaps: Array<[number, number]> };
          const gaps: Array<[number, number]> = [];
          let gapNext = -1;
          for (const tsn of [...sctp.sackMisOrdered].sort(tsnCompare)) {
            const pos = (tsn - sack.cumulativeTsn) >>> 0;
            if (pos === 0 || pos > 0xffff) continue;
            if (gaps.length > 0 && tsn === gapNext) {
              gaps[gaps.length - 1]![1] = pos;
            } else {
              gaps.push([pos, pos]);
            }
            gapNext = tsnPlusOne(tsn);
          }
          sack.gaps = gaps;
        } else if (
          piggybackSackRemaining > 0 &&
          sctp.associationState === SCTP_ESTABLISHED_STATE &&
          typeof sctp.lastReceivedTsn === "number" &&
          sctp.sackMisOrdered instanceof Set &&
          sctp.sackMisOrdered.size === 0 &&
          chunk &&
          typeof chunk === "object" &&
          (chunk as { type?: unknown }).type === 0 &&
          typeof (chunk as { tsn?: unknown }).tsn === "number" &&
          Buffer.isBuffer((chunk as { userData?: unknown }).userData)
        ) {
          const dataBytes = (chunk as { bytes?: unknown }).bytes;
          if (Buffer.isBuffer(dataBytes) && dataBytes.length <= WERIFT_USERDATA_MAX_LENGTH + 32) {
            piggybackSackRemaining -= 1;
            const sackBuf = Buffer.allocUnsafe(16);
            sackBuf.writeUInt8(3, 0);
            sackBuf.writeUInt8(0, 1);
            sackBuf.writeUInt16BE(16, 2);
            sackBuf.writeUInt32BE(sctp.lastReceivedTsn >>> 0, 4);
            const rwnd =
              typeof sctp.advertisedRwnd === "number" && Number.isFinite(sctp.advertisedRwnd)
                ? Math.max(0, Math.floor(sctp.advertisedRwnd)) >>> 0
                : 1024 * 1024;
            sackBuf.writeUInt32BE(rwnd, 8);
            sackBuf.writeUInt16BE(0, 12);
            sackBuf.writeUInt16BE(0, 14);
            return rawSendChunk({ bytes: Buffer.concat([sackBuf, dataBytes]) });
          }
        }
        return rawSendChunk(chunk);
      };
    }
  }

  sctp.timer3Restart = () => {
    sctp.timer3Cancel!();
    sctp.timer3Handle = setTimeout(() => sctp.timer3Expired!(), rtoDelayMs());
    sctp.timer3Handle.unref?.();
  };

  let transmitting = false;
  let transmitAgain = false;
  let stashedSendTimer: ReturnType<typeof setTimeout> | undefined;
  let deferringSend = false;
  let bulkResumeScheduled = false;
  // Tracks an in-progress multi-fragment SCTP message whose FIRST_FRAG already entered `sentQueue`
  // so remaining fragments get strictly consecutive TSNs per RFC 9260 §6.9.
  let activeFragmentStreamId: number | null = null;
  let activeFragmentSsn: number | undefined;

  const matchesActiveFragment = (c: WeriftSctpChunk | undefined): boolean =>
    activeFragmentStreamId !== null &&
    c !== undefined &&
    c.streamId === activeFragmentStreamId &&
    c.streamSeqNum === activeFragmentSsn;

  const maybeScheduleBulkResume = (): void => {
    if (
      bulkResumeScheduled ||
      sctp.outboundQueue!.length > HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS ||
      typeof sctp.__hpOnBulkResume !== "function"
    ) {
      return;
    }
    bulkResumeScheduled = true;
    queueMicrotask(() => {
      bulkResumeScheduled = false;
      if ((sctp.outboundQueue?.length ?? 0) <= HP_SCTP_OUTBOUND_BULK_RESUME_CHUNKS) {
        sctp.__hpOnBulkResume?.();
      }
    });
  };

  sctp.__hpPurgeOutboundStream = (streamId: number): number => {
    const q = sctp.outboundQueue;
    if (!q || q.length === 0) return 0;
    let removed = 0;
    let write = 0;
    for (let i = 0; i < q.length; i++) {
      const c = q[i]!;
      // Only drop unsent deferred-TSN chunks that do NOT belong to an already-started fragment sequence.
      if (
        c.streamId === streamId &&
        c.__hpUnassignedTsn === true &&
        !matchesActiveFragment(c)
      ) {
        removed += 1;
        continue;
      }
      q[write++] = c;
    }
    q.length = write;
    if (removed > 0) maybeScheduleBulkResume();
    return removed;
  };

  const isPriorityChunk = (c: WeriftSctpChunk | undefined): boolean => {
    if (!c) return false;
    if (c.__hpPriority) return true;
    const sid = c.streamId;
    return typeof sid === "number" && fastStreamIds.has(sid);
  };

  const dequeueNextOutbound = (): WeriftSctpChunk | undefined => {
    const q = sctp.outboundQueue!;
    if (q.length === 0) return undefined;
    if (useDeferredTsn) {
      if (activeFragmentStreamId !== null) {
        for (let i = 0; i < q.length; i++) {
          if (matchesActiveFragment(q[i])) {
            return q.splice(i, 1)[0];
          }
        }
        // No remaining fragments found in outboundQueue; clear guard.
        activeFragmentStreamId = null;
        activeFragmentSsn = undefined;
      }
      // Preempt bulk streams at message boundaries while preserving per-stream TSN/SSN monotonicity
      // (werift InboundStream sorts reassembly by TSN, so out-of-order SSNs on one ordered stream deadlock).
      for (let i = 0; i < q.length; i++) {
        const cand = q[i]!;
        if (!isPriorityChunk(cand)) continue;
        const isOrdered =
          typeof cand.flags !== "number" || (cand.flags & HP_SCTP_DATA_UNORDERED) === 0;
        let pickIdx = i;
        if (isOrdered && typeof cand.streamId === "number") {
          for (let j = 0; j < i; j++) {
            const earlier = q[j]!;
            if (
              earlier.streamId === cand.streamId &&
              (typeof earlier.flags !== "number" || (earlier.flags & HP_SCTP_DATA_UNORDERED) === 0)
            ) {
              pickIdx = j;
              break;
            }
          }
        }
        const picked = q[pickIdx]!;
        if (typeof picked.flags !== "number" || (picked.flags & HP_SCTP_DATA_FIRST_FRAG) !== 0) {
          return q.splice(pickIdx, 1)[0];
        }
      }
      return q.shift();
    }
    if (fastStreamIds.size > 0) {
      for (let i = 0; i < q.length; i++) {
        const sid = q[i]?.streamId;
        if (typeof sid === "number" && fastStreamIds.has(sid)) {
          return q.splice(i, 1)[0];
        }
      }
    }
    return q.shift();
  };

  const runTransmit = async () => {
    if (sctp.forwardTsnChunk) {
      await sctp.sendChunk!(sctp.forwardTsnChunk).catch(() => {});
      sctp.forwardTsnChunk = undefined;
      if (!sctp.timer3Handle) {
        sctp.timer3Start!();
      }
    }
    const burstSize = isRealWeriftSctp
      ? sctp.fastRecoveryExit !== undefined
        ? HP_SCTP_FAST_RECOVERY_BURST_CHUNKS * WERIFT_USERDATA_MAX_LENGTH
        : HP_SCTP_NORMAL_BURST_CHUNKS * WERIFT_USERDATA_MAX_LENGTH
      : sctp.fastRecoveryExit !== undefined
        ? 2 * WERIFT_USERDATA_MAX_LENGTH
        : 4 * WERIFT_USERDATA_MAX_LENGTH;
    const baseCwnd = typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : 3 * WERIFT_USERDATA_MAX_LENGTH;
    const cwnd = Math.min((sctp.flightSize ?? 0) + burstSize, baseCwnd);
    let retransmitEarliest = true;
    for (const dataChunk of sctp.sentQueue!) {
      if (dataChunk.retransmit) {
        if (sctp.fastRecoveryTransmit) {
          sctp.fastRecoveryTransmit = false;
        } else if ((sctp.flightSize ?? 0) >= cwnd) {
          if (!sctp.timer3Handle) sctp.timer3Start!();
          maybeScheduleBulkResume();
          return;
        }
        sctp.flightSizeIncrease!(dataChunk);
        dataChunk.misses = 0;
        dataChunk.retransmit = false;
        dataChunk.sentCount += 1;
        if (isRealWeriftSctp) {
          void sctp.sendChunk!(dataChunk).catch(() => {});
        } else {
          await sctp.sendChunk!(dataChunk).catch(() => {});
        }
        if (retransmitEarliest) {
          retransmitEarliest = false;
          sctp.timer3Restart!();
        }
      }
    }

    if (sctp.sentQueue!.length === 0) sctp.flightSize = 0;
    let sentNewFromOutbound = false;
    while (sctp.outboundQueue!.length > 0) {
      const inFlight = sctp.flightSize ?? 0;
      if (inFlight >= cwnd && inFlight > 0) {
        if (!sctp.timer3Handle && sctp.sentQueue!.length > 0) sctp.timer3Start!();
        maybeScheduleBulkResume();
        return;
      }
      const chunk = dequeueNextOutbound();
      if (!chunk) {
        maybeScheduleBulkResume();
        return;
      }
      sentNewFromOutbound = true;
      if (useDeferredTsn) {
        if (chunk.__hpUnassignedTsn) {
          chunk.tsn = sctp.localTsn!;
          sctp.localTsn = tsnPlusOne(sctp.localTsn!);
          chunk.__hpUnassignedTsn = false;
        }
        if (typeof chunk.flags === "number") {
          if ((chunk.flags & HP_SCTP_DATA_LAST_FRAG) === 0) {
            activeFragmentStreamId = typeof chunk.streamId === "number" ? chunk.streamId : null;
            activeFragmentSsn = chunk.streamSeqNum;
          } else if (matchesActiveFragment(chunk)) {
            activeFragmentStreamId = null;
            activeFragmentSsn = undefined;
          }
        }
      }
      insertSentQueueByTsn(sctp.sentQueue!, chunk);
      sctp.flightSizeIncrease!(chunk);
      chunk.sentCount += 1;
      chunk.sentTime = Date.now() / 1000;
      if (isRealWeriftSctp) {
        void sctp.sendChunk!(chunk).catch(() => {});
      } else {
        await sctp.sendChunk!(chunk).catch(() => {});
      }
      if (!sctp.timer3Handle) {
        sctp.timer3Start!();
      }
    }
    if (!sctp.timer3Handle && sctp.sentQueue!.length > 0) {
      sctp.timer3Start!();
    }
    maybeScheduleBulkResume();
    sctp.flush!.execute();
    if (sentNewFromOutbound && isRealWeriftSctp && typeof sctp.onSackReceived === "function") {
      queueMicrotask(() => {
        if (sctp.outboundQueue!.length === 0) {
          void sctp.onSackReceived?.().catch(() => {});
        }
      });
    }
  };

  const safeTransmit = async () => {
    if (deferringSend) return;
    const calledFromNonBlockingSend = stashedSendTimer !== undefined;
    if (calledFromNonBlockingSend) {
      sctp.timer3Handle = stashedSendTimer;
      stashedSendTimer = undefined;
      if (sctp.sentQueue!.length === 0) sctp.flightSize = 0;
      const curCwnd =
        typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : 3 * WERIFT_USERDATA_MAX_LENGTH;
      if (
        sctp.outboundQueue!.length === 0 ||
        (sctp.flightSize ?? 0) >= curCwnd ||
        sctp.sentQueue!.some((c) => Boolean(c.retransmit))
      ) {
        return;
      }
    }
    if (transmitting) {
      transmitAgain = true;
      return;
    }
    transmitting = true;
    try {
      do {
        transmitAgain = false;
        await runTransmit();
      } while (transmitAgain);
    } finally {
      transmitting = false;
    }
  };
  sctp.transmit = safeTransmit;

  const origSend = sctp.send!.bind(sctp);
  sctp.send = (...args: unknown[]) => {
    const markPriority = Boolean(sctp.__hpNextSendPriority);
    sctp.__hpNextSendPriority = false;
    if (useDeferredTsn) {
      const prevLen = sctp.outboundQueue!.length;
      const savedLocalTsn = sctp.localTsn!;
      const hadTimer = sctp.timer3Handle;
      if (hadTimer) {
        stashedSendTimer = hadTimer;
        sctp.timer3Handle = undefined;
      }
      deferringSend = true;
      let p: Promise<void>;
      try {
        p = origSend(...args);
      } finally {
        deferringSend = false;
        if (stashedSendTimer !== undefined) {
          if (!sctp.timer3Handle) sctp.timer3Handle = stashedSendTimer;
          stashedSendTimer = undefined;
        }
        const q = sctp.outboundQueue!;
        if (q.length > prevLen) {
          sctp.localTsn = savedLocalTsn;
          for (let i = prevLen; i < q.length; i++) {
            const c = q[i]!;
            c.tsn = undefined;
            c.__hpUnassignedTsn = true;
            if (markPriority) c.__hpPriority = true;
          }
        }
      }
      if (sctp.sentQueue!.length === 0) sctp.flightSize = 0;
      const curCwnd =
        typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : 3 * WERIFT_USERDATA_MAX_LENGTH;
      if (
        sctp.outboundQueue!.length > 0 &&
        (sctp.flightSize ?? 0) < curCwnd &&
        !sctp.sentQueue!.some((c) => Boolean(c.retransmit))
      ) {
        void safeTransmit().catch(() => {});
      }
      return p;
    }

    if (isRealWeriftSctp && sctp.timer3Handle) {
      stashedSendTimer = sctp.timer3Handle;
      sctp.timer3Handle = undefined;
      try {
        return origSend(...args);
      } finally {
        if (stashedSendTimer !== undefined) {
          if (!sctp.timer3Handle) sctp.timer3Handle = stashedSendTimer;
          stashedSendTimer = undefined;
        }
      }
    }
    const p = origSend(...args);
    const curCwnd = typeof sctp.cwnd === "number" && sctp.cwnd > 0 ? sctp.cwnd : 3 * WERIFT_USERDATA_MAX_LENGTH;
    if (
      sctp.timer3Handle &&
      sctp.outboundQueue!.length > 0 &&
      (sctp.flightSize ?? 0) < curCwnd &&
      !sctp.sentQueue!.some((c) => Boolean(c.retransmit))
    ) {
      void safeTransmit().catch(() => {});
    }
    return p;
  };
  return true;
}
