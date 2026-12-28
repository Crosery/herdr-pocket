/**
 * Shared internal type definitions for `werift@0.22.2` SCTP & RTCSctpTransport runtime patches.
 * Kept separate from `webrtcSctpPatch.ts` so every production module stays strictly `<= 800` lines.
 */
import type { RTCDataChannel } from "werift";

export interface WeriftSctpChunk {
  tsn?: number;
  streamId?: number;
  streamSeqNum?: number;
  protocol?: number;
  userData?: Buffer;
  flags?: number;
  maxRetransmits?: number;
  expiry?: number;
  retransmit?: boolean;
  acked?: boolean;
  abandoned?: boolean;
  misses?: number;
  sentCount: number;
  sentTime?: number;
  bookSize?: number;
  __hpLastFastRtxAt?: number;
  __hpUnassignedTsn?: boolean;
  __hpPriority?: boolean;
}

export interface WeriftInboundStream {
  __hpPopPatched?: boolean;
  reassembly?: WeriftSctpChunk[];
  streamSequenceNumber: number;
  popMessages: () => Iterable<[number, number, Buffer]>;
  pruneChunks: (tsn: number) => number;
}
export interface WeriftSctpInternals {
  __hpPipelined?: boolean;
  __hpFastStreamIds?: Set<number>;
  __hpOnBulkResume?: () => void;
  __hpNextSendPriority?: boolean;
  __hpPurgeOutboundStream?: (streamId: number) => number;
  localTsn?: number;
  associationState?: number;
  timer3Handle?: ReturnType<typeof setTimeout>;
  timer3Expired?: () => void;
  timer3Start?: () => void;
  timer3Restart?: () => void;
  timer3Cancel?: () => void;
  timerReconfigHandleExpired?: () => Promise<void>;
  rto?: number;
  srtt?: number;
  rttvar?: number;
  ssthresh?: number;
  partialBytesAcked?: number;
  updateRto?: (R: number) => void;
  maybeAbandon?: (chunk: WeriftSctpChunk) => boolean;
  updateAdvancedPeerAckPoint?: () => void;
  lastReceivedTsn?: number;
  sackNeeded?: boolean;
  sackMisOrdered?: Set<number>;
  sackDuplicates?: number[];
  advertisedRwnd?: number;
  inboundStreams?: Record<string, WeriftInboundStream>;
  getInboundStream?: (streamId: number) => WeriftInboundStream;
  receive?: (streamId: number, ppId: number, data: Buffer) => void;
  markReceived?: (tsn: number) => boolean;
  receiveForwardTsnChunk?: (chunk: { cumulativeTsn: number; streams: Array<[number, number]> }) => void;
  onReconfigStreams?: { subscribe?: (cb: (ids: number[]) => void) => { unSubscribe?: () => void } };
  outboundStreamSeq?: Record<number, number>;
  reconfigQueue?: number[];
  reconfigRequest?: { requestSequence?: number; streams?: number[] };
  receiveReconfigParam?: (param: { type?: number; requestSequence?: number; streams?: number[] }) => Promise<void>;
  transmitReconfigRequest?: () => Promise<void>;
  outboundQueue?: WeriftSctpChunk[];
  sentQueue?: WeriftSctpChunk[];
  forwardTsnChunk?: unknown;
  fastRecoveryExit?: unknown;
  fastRecoveryTransmit?: boolean;
  flightSize?: number;
  cwnd?: number;
  flush?: { execute: () => void; subscribe?: (fn: () => void) => unknown };
  flightSizeIncrease?: (chunk: WeriftSctpChunk) => void;
  flightSizeDecrease?: (chunk: WeriftSctpChunk) => void;
  onSackReceived?: () => Promise<void>;
  receiveSackChunk?: (chunk: { cumulativeTsn: number; gaps?: Array<[number, number]> }) => Promise<void>;
  sendChunk?: (chunk: unknown) => Promise<void>;
  transmit?: () => Promise<void>;
  send?: (...args: unknown[]) => Promise<void>;
}

export type WeriftDataChannelInternal = RTCDataChannel & {
  id?: number;
  label?: string;
  ordered?: boolean;
  maxRetransmits?: number;
  maxPacketLifeTime?: number;
  readyState?: string;
  bufferedAmount?: number;
  setId?: (id: number) => void;
  setReadyState?: (state: string) => void;
  addBufferedAmount?: (delta: number) => void;
};

export interface WeriftSctpTransportInternals {
  __hpFlushPatched?: boolean;
  sctp?: WeriftSctpInternals;
  dataChannelId?: number;
  dataChannels?: Record<number, WeriftDataChannelInternal>;
  dataChannelQueue?: Array<[WeriftDataChannelInternal, number, Buffer]>;
  dataChannelFlush?: () => Promise<void>;
  datachannelSend?: (channel: WeriftDataChannelInternal, data: string | Buffer | Uint8Array) => void;
  dataChannelClose?: (channel: WeriftDataChannelInternal) => void;
}
