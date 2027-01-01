import type { WeriftInboundStream } from "./webrtcSctpTypes.ts";

// The send and reassembly paths share the SCTP DATA flags (RFC 9260 §3.3.1).
export const SCTP_DATA_LAST_FRAG = 0x01;
export const SCTP_DATA_FIRST_FRAG = 0x02;
export const SCTP_DATA_UNORDERED = 0x04;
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
