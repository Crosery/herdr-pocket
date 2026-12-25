/**
 * Low-latency binary portal video framing (`PKV2` / `PKB2`) and pure bit-level
 * H.264 / HEVC bitstream helpers (zero-reorder SPS rewriter & HEVC VPS/SPS structural
 * normalizer) shared across Hostd, Relay, and Desktop/Web clients.
 *
 * Additive-only: preserves legacy `PKF1` JPEG/PNG packets and JSON stream paths 100%.
 */

/** FourCC `"PKV2"` (`0x504b5632`) — fixed-header binary portal video/image frame envelope. */
export const PORTAL_VIDEO_BIN_MAGIC = 0x504b5632;
/** FourCC `"PKB2"` (`0x504b4232`) — zero-copy micro-batch envelope wrapping <= 3 binary portal frames. */
export const PORTAL_BATCH_BIN_MAGIC = 0x504b4232;
/** Current wire version for `PKV2` binary frames. */
export const PORTAL_VIDEO_WIRE_VERSION = 1;
/** Fixed byte length of the `PKV2` binary header preceding streamId, portalId, and payload bytes. */
export const PORTAL_VIDEO_HEADER_BYTES = 36;
/** Maximum UTF-8 byte length permitted for streamId or portalId in `PKV2`. */
export const PORTAL_VIDEO_MAX_ID_BYTES = 256;
/** Maximum single encoded frame payload allowed on the binary portal wire (16 MiB). */
export const PORTAL_VIDEO_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
/** Relay micro-batch upper bound on frame count per WebSocket binary message. */
export const RELAY_BINARY_BATCH_MAX_FRAMES = 3;
/** Relay micro-batch upper bound on aggregate byte size (48 KiB) before immediate flush. */
export const RELAY_BINARY_BATCH_MAX_BYTES = 48 * 1024;

export type PortalVideoCodec = "jpeg" | "png" | "webp" | "h264" | "hevc";
export type PortalVideoMime = "image/jpeg" | "image/png" | "image/webp" | "video/h264" | "video/hevc";
export type PortalStreamFormat = "image" | "annexb" | "avcc" | "hvcc";

export const PORTAL_VIDEO_CODEC_IDS: Readonly<Record<PortalVideoCodec, number>> = {
  jpeg: 0, png: 1, webp: 2, h264: 3, hevc: 4,
};

const CODEC_ID_TO_NAME: readonly PortalVideoCodec[] = ["jpeg", "png", "webp", "h264", "hevc"];

export const PORTAL_VIDEO_FLAG_KEYFRAME = 0x01;
export const PORTAL_VIDEO_FLAG_LENGTH_PREFIXED = 0x02;
export const PORTAL_VIDEO_FLAG_SRGB = 0x04;
export const PORTAL_VIDEO_FLAG_REFINEMENT = 0x08;

/** Convert codec enum to wire MIME string. */
export function portalCodecToMime(codec: PortalVideoCodec): PortalVideoMime {
  switch (codec) {
    case "h264":
      return "video/h264";
    case "hevc":
      return "video/hevc";
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    default:
      return "image/jpeg";
  }
}

/** Convert MIME string to codec enum. */
export function portalMimeToCodec(mime: string): PortalVideoCodec {
  switch (mime) {
    case "video/h264":
      return "h264";
    case "video/hevc":
      return "hevc";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    default:
      return "jpeg";
  }
}

export interface PortalVideoBinaryFrame {
  streamId: string;
  portalId: string;
  codec: PortalVideoCodec;
  keyframe: boolean;
  lengthPrefixed: boolean;
  srgb: boolean;
  refinement: boolean;
  qpHint: number;
  seq: number;
  width: number;
  height: number;
  logicalWidth: number;
  logicalHeight: number;
  timestampUs: number;
  payload: Uint8Array;
}

export interface PortalBinaryPacketSummary {
  magic: "PKV2" | "PKF1";
  streamId: string;
  codec: PortalVideoCodec;
  keyframe: boolean;
  seq: number;
  payloadBytes: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Returns true when `packet` starts with `"PKV2"`. */
export function isPortalVideoPacket(packet: Uint8Array): boolean {
  return (
    packet.byteLength >= PORTAL_VIDEO_HEADER_BYTES &&
    packet[0] === 0x50 &&
    packet[1] === 0x4b &&
    packet[2] === 0x56 &&
    packet[3] === 0x32
  );
}

/** Returns true when `packet` starts with `"PKB2"`. */
export function isPortalBatchPacket(packet: Uint8Array): boolean {
  return (
    packet.byteLength >= 6 &&
    packet[0] === 0x50 &&
    packet[1] === 0x4b &&
    packet[2] === 0x42 &&
    packet[3] === 0x32
  );
}

/**
 * Encodes a binary portal video/image access unit using the fixed 36-byte `"PKV2"` header.
 * Zero JSON parsing and zero Base64 overhead on the wire.
 */
export function encodePortalVideoFrame(frame: PortalVideoBinaryFrame): Uint8Array {
  const streamIdBytes = textEncoder.encode(frame.streamId);
  const portalIdBytes = textEncoder.encode(frame.portalId);
  if (
    streamIdBytes.byteLength === 0 ||
    streamIdBytes.byteLength > PORTAL_VIDEO_MAX_ID_BYTES ||
    portalIdBytes.byteLength === 0 ||
    portalIdBytes.byteLength > PORTAL_VIDEO_MAX_ID_BYTES
  ) {
    throw new RangeError("portal binary frame streamId/portalId length out of range");
  }
  if (frame.payload.byteLength > PORTAL_VIDEO_MAX_PAYLOAD_BYTES) {
    throw new RangeError("portal binary frame payload exceeds maximum wire limit");
  }
  const totalLen =
    PORTAL_VIDEO_HEADER_BYTES +
    streamIdBytes.byteLength +
    portalIdBytes.byteLength +
    frame.payload.byteLength;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);

  dv.setUint32(0, PORTAL_VIDEO_BIN_MAGIC, false);
  out[4] = PORTAL_VIDEO_WIRE_VERSION;
  out[5] = PORTAL_VIDEO_CODEC_IDS[frame.codec] ?? 0;
  let flags = 0;
  if (frame.keyframe) flags |= PORTAL_VIDEO_FLAG_KEYFRAME;
  if (frame.lengthPrefixed) flags |= PORTAL_VIDEO_FLAG_LENGTH_PREFIXED;
  if (frame.srgb) flags |= PORTAL_VIDEO_FLAG_SRGB;
  if (frame.refinement) flags |= PORTAL_VIDEO_FLAG_REFINEMENT;
  out[6] = flags;
  out[7] = Math.max(0, Math.min(255, Math.round(frame.qpHint || 0)));
  dv.setUint32(8, frame.seq >>> 0, false);
  dv.setUint16(12, Math.max(0, Math.min(0xffff, Math.round(frame.width))), false);
  dv.setUint16(14, Math.max(0, Math.min(0xffff, Math.round(frame.height))), false);
  dv.setUint16(16, Math.max(0, Math.min(0xffff, Math.round(frame.logicalWidth || frame.width))), false);
  dv.setUint16(18, Math.max(0, Math.min(0xffff, Math.round(frame.logicalHeight || frame.height))), false);

  const safeTs = Math.max(0, Math.floor(Number.isFinite(frame.timestampUs) ? frame.timestampUs : 0));
  const hi = Math.floor(safeTs / 0x1_0000_0000) >>> 0;
  const lo = (safeTs >>> 0);
  dv.setUint32(20, hi, false);
  dv.setUint32(24, lo, false);

  dv.setUint16(28, streamIdBytes.byteLength, false);
  dv.setUint16(30, portalIdBytes.byteLength, false);
  dv.setUint32(32, frame.payload.byteLength >>> 0, false);

  let offset = PORTAL_VIDEO_HEADER_BYTES;
  out.set(streamIdBytes, offset);
  offset += streamIdBytes.byteLength;
  out.set(portalIdBytes, offset);
  offset += portalIdBytes.byteLength;
  out.set(frame.payload, offset);
  return out;
}

/** Decodes a `"PKV2"` binary portal frame using zero-copy `subarray` for payload bytes. */
export function decodePortalVideoFrame(packet: Uint8Array): PortalVideoBinaryFrame | null {
  if (!isPortalVideoPacket(packet)) return null;
  const dv = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const version = packet[4]!;
  if (version !== PORTAL_VIDEO_WIRE_VERSION) return null;
  const codec = CODEC_ID_TO_NAME[packet[5]!];
  if (!codec) return null;
  const flags = packet[6]!;
  const qpHint = packet[7]!;
  const seq = dv.getUint32(8, false);
  const width = dv.getUint16(12, false);
  const height = dv.getUint16(14, false);
  const logicalWidth = dv.getUint16(16, false);
  const logicalHeight = dv.getUint16(18, false);
  const tsHi = dv.getUint32(20, false);
  const tsLo = dv.getUint32(24, false);
  const timestampUs = tsHi * 0x1_0000_0000 + tsLo;
  const streamIdLen = dv.getUint16(28, false);
  const portalIdLen = dv.getUint16(30, false);
  const payloadLen = dv.getUint32(32, false);
  if (
    streamIdLen === 0 ||
    streamIdLen > PORTAL_VIDEO_MAX_ID_BYTES ||
    portalIdLen === 0 ||
    portalIdLen > PORTAL_VIDEO_MAX_ID_BYTES ||
    payloadLen > PORTAL_VIDEO_MAX_PAYLOAD_BYTES
  ) {
    return null;
  }
  const payloadStart = PORTAL_VIDEO_HEADER_BYTES + streamIdLen + portalIdLen;
  if (payloadStart + payloadLen !== packet.byteLength) return null;
  const streamId = textDecoder.decode(
    packet.subarray(PORTAL_VIDEO_HEADER_BYTES, PORTAL_VIDEO_HEADER_BYTES + streamIdLen),
  );
  const portalId = textDecoder.decode(
    packet.subarray(PORTAL_VIDEO_HEADER_BYTES + streamIdLen, payloadStart),
  );
  return {
    streamId,
    portalId,
    codec,
    keyframe: (flags & PORTAL_VIDEO_FLAG_KEYFRAME) !== 0,
    lengthPrefixed: (flags & PORTAL_VIDEO_FLAG_LENGTH_PREFIXED) !== 0,
    srgb: (flags & PORTAL_VIDEO_FLAG_SRGB) !== 0,
    refinement: (flags & PORTAL_VIDEO_FLAG_REFINEMENT) !== 0,
    qpHint,
    seq,
    width,
    height,
    logicalWidth,
    logicalHeight,
    timestampUs,
    payload: packet.subarray(payloadStart, payloadStart + payloadLen),
  };
}

/**
 * O(1) Relay header inspection for `"PKV2"` (and fallback support for `"PKF1"`).
 * For `"PKV2"`, performs zero `JSON.parse` and zero payload copies.
 */
export function inspectBinaryPortalPacket(packet: Uint8Array): PortalBinaryPacketSummary | null {
  if (isPortalVideoPacket(packet)) {
    const dv = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    if (packet[4] !== PORTAL_VIDEO_WIRE_VERSION) return null;
    const codec = CODEC_ID_TO_NAME[packet[5]!];
    if (!codec) return null;
    const streamIdLen = dv.getUint16(28, false);
    const portalIdLen = dv.getUint16(30, false);
    const payloadLen = dv.getUint32(32, false);
    if (
      streamIdLen === 0 ||
      streamIdLen > PORTAL_VIDEO_MAX_ID_BYTES ||
      portalIdLen === 0 ||
      portalIdLen > PORTAL_VIDEO_MAX_ID_BYTES ||
      PORTAL_VIDEO_HEADER_BYTES + streamIdLen + portalIdLen + payloadLen !== packet.byteLength
    ) {
      return null;
    }
    const streamId = textDecoder.decode(
      packet.subarray(PORTAL_VIDEO_HEADER_BYTES, PORTAL_VIDEO_HEADER_BYTES + streamIdLen),
    );
    const isImage = codec === "jpeg" || codec === "png" || codec === "webp";
    return {
      magic: "PKV2",
      streamId,
      codec,
      keyframe: isImage || (packet[6]! & PORTAL_VIDEO_FLAG_KEYFRAME) !== 0,
      seq: dv.getUint32(8, false),
      payloadBytes: payloadLen,
    };
  }
  // Legacy PKF1 image packet: [4B "PKF1"][4B jsonLen][UTF-8 JSON {id, meta}][imageBytes]
  if (
    packet.byteLength >= 8 &&
    packet[0] === 0x50 &&
    packet[1] === 0x4b &&
    packet[2] === 0x46 &&
    packet[3] === 0x31
  ) {
    const dv = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const jsonLen = dv.getUint32(4, false);
    if (jsonLen === 0 || jsonLen > 512 * 1024 || 8 + jsonLen > packet.byteLength) return null;
    try {
      const header = JSON.parse(textDecoder.decode(packet.subarray(8, 8 + jsonLen))) as {
        id?: string;
        meta?: { seq?: number; mime?: string };
      };
      if (typeof header?.id !== "string" || !header.id) return null;
      return {
        magic: "PKF1",
        streamId: header.id,
        codec: portalMimeToCodec(header.meta?.mime ?? "image/jpeg"),
        keyframe: true,
        seq: typeof header.meta?.seq === "number" ? header.meta.seq : 0,
        payloadBytes: packet.byteLength - (8 + jsonLen),
      };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Rewrites the `streamId` field of a `"PKV2"` or `"PKF1"` binary portal packet for Relay forwarding.
 * Returns the original buffer zero-copy when `streamId` already matches `nextStreamId`.
 */
export function rewriteBinaryPortalStreamId(
  packet: Uint8Array,
  nextStreamId: string,
): Uint8Array | null {
  if (isPortalVideoPacket(packet)) {
    const dv = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const oldLen = dv.getUint16(28, false);
    const portalIdLen = dv.getUint16(30, false);
    const payloadLen = dv.getUint32(32, false);
    const restStart = PORTAL_VIDEO_HEADER_BYTES + oldLen;
    if (restStart + portalIdLen + payloadLen !== packet.byteLength) return null;
    const currentId = textDecoder.decode(packet.subarray(PORTAL_VIDEO_HEADER_BYTES, restStart));
    if (currentId === nextStreamId) return packet;
    const nextBytes = textEncoder.encode(nextStreamId);
    if (nextBytes.byteLength === 0 || nextBytes.byteLength > PORTAL_VIDEO_MAX_ID_BYTES) return null;
    const tail = packet.subarray(restStart);
    const out = new Uint8Array(PORTAL_VIDEO_HEADER_BYTES + nextBytes.byteLength + tail.byteLength);
    out.set(packet.subarray(0, PORTAL_VIDEO_HEADER_BYTES), 0);
    const outDv = new DataView(out.buffer, out.byteOffset, out.byteLength);
    outDv.setUint16(28, nextBytes.byteLength, false);
    out.set(nextBytes, PORTAL_VIDEO_HEADER_BYTES);
    out.set(tail, PORTAL_VIDEO_HEADER_BYTES + nextBytes.byteLength);
    return out;
  }
  if (
    packet.byteLength >= 8 &&
    packet[0] === 0x50 &&
    packet[1] === 0x4b &&
    packet[2] === 0x46 &&
    packet[3] === 0x31
  ) {
    const dv = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
    const jsonLen = dv.getUint32(4, false);
    if (jsonLen === 0 || jsonLen > 512 * 1024 || 8 + jsonLen > packet.byteLength) return null;
    try {
      const header = JSON.parse(textDecoder.decode(packet.subarray(8, 8 + jsonLen))) as {
        id?: string;
        meta?: unknown;
      };
      if (!header || typeof header.id !== "string") return null;
      if (header.id === nextStreamId) return packet;
      const newHeaderBytes = textEncoder.encode(JSON.stringify({ id: nextStreamId, meta: header.meta }));
      const tail = packet.subarray(8 + jsonLen);
      const out = new Uint8Array(8 + newHeaderBytes.byteLength + tail.byteLength);
      out.set(packet.subarray(0, 4), 0);
      const outDv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      outDv.setUint32(4, newHeaderBytes.byteLength >>> 0, false);
      out.set(newHeaderBytes, 8);
      out.set(tail, 8 + newHeaderBytes.byteLength);
      return out;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Packs 1..N binary portal frames into a `"PKB2"` micro-batch packet:
 * `[4B "PKB2"][2B u16BE count]([4B u32BE len][frameBytes])*`.
 */
export function encodeBinaryPortalBatch(frames: readonly Uint8Array[]): Uint8Array {
  if (frames.length === 0 || frames.length > 0xffff) {
    throw new RangeError("portal binary batch frame count out of range");
  }
  let total = 6;
  for (const f of frames) total += 4 + f.byteLength;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(0, PORTAL_BATCH_BIN_MAGIC, false);
  dv.setUint16(4, frames.length, false);
  let offset = 6;
  for (const f of frames) {
    dv.setUint32(offset, f.byteLength >>> 0, false);
    offset += 4;
    out.set(f, offset);
    offset += f.byteLength;
  }
  return out;
}

/** Decodes a `"PKB2"` micro-batch packet into zero-copy `subarray` slices. */
export function decodeBinaryPortalBatch(packet: Uint8Array): Uint8Array[] | null {
  if (!isPortalBatchPacket(packet)) return null;
  const dv = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const count = dv.getUint16(4, false);
  if (count === 0) return null;
  const frames: Uint8Array[] = [];
  let offset = 6;
  for (let i = 0; i < count; i++) {
    if (offset + 4 > packet.byteLength) return null;
    const len = dv.getUint32(offset, false);
    offset += 4;
    if (len === 0 || offset + len > packet.byteLength) return null;
    frames.push(packet.subarray(offset, offset + len));
    offset += len;
  }
  if (offset !== packet.byteLength) return null;
  return frames;
}

// ============================================================================
// Pure Bit-Level H.264 / HEVC Bitstream Parsing, SPS Zero-Reorder Rewriting,
// and HEVC VPS/SPS Structural Normalization
// ============================================================================

const H264_HIGH_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135]);
/** ITU-T H.264 / H.265 VUI colour_primaries = BT.709. */
export const VUI_COLOUR_PRIMARIES_BT709 = 1;
/** ITU-T H.264 / H.265 VUI transfer_characteristics = IEC 61966-2-1 sRGB. */
export const VUI_TRANSFER_SRGB = 13;
/** ITU-T H.264 / H.265 VUI matrix_coefficients = BT.709. */
export const VUI_MATRIX_BT709 = 1;
/** Maximum log2 MV length accepted safely by all GPU hardware decoders (prevents 16-bit DXVA2 overflow). */
export const H264_MAX_SAFE_LOG2_MV_LENGTH = 15;
/** ITU-T H.264 spec upper bound on `num_ref_frames_in_pic_order_cnt_cycle`. */
export const H264_MAX_REF_FRAMES_IN_POC_CYCLE = 255;
/** ITU-T H.264 / H.265 spec upper bound on `cpb_cnt_minus1`. */
export const H264_MAX_CPB_CNT_MINUS1 = 31;
/** ITU-T H.265 spec upper bound on `vps_num_layer_sets_minus1`. */
export const HEVC_MAX_LAYER_SETS_MINUS1 = 1023;
/** ITU-T H.265 spec upper bound on `num_short_term_ref_pic_sets`. */
export const HEVC_MAX_SHORT_TERM_RPS = 64;
/** ITU-T H.265 spec upper bound on `num_long_term_ref_pics_sps`. */
export const HEVC_MAX_LONG_TERM_REF_PICS = 32;
/** ITU-T H.265 spec upper bound on `num_negative_pics` / `num_positive_pics` per RPS. */
export const HEVC_MAX_RPS_DELTA_POCS = 64;
/** ITU-T H.265 spec upper bound on `max_sub_layers_minus1`. */
export const HEVC_MAX_SUB_LAYERS_MINUS1 = 6;
/** ITU-T H.265 spec upper bound on `log2_max_pic_order_cnt_lsb_minus4`. */
export const HEVC_MAX_LOG2_POC_LSB_MINUS4 = 12;

export class BitstreamReader {
  private readonly data: Uint8Array;
  private readonly maxBits: number;
  private bitPos = 0;

  constructor(data: Uint8Array, maxBits = data.byteLength * 8) {
    this.data = data;
    this.maxBits = Math.min(maxBits, data.byteLength * 8);
  }

  get bitsRemaining(): number {
    return Math.max(0, this.maxBits - this.bitPos);
  }

  get position(): number {
    return this.bitPos;
  }

  readBit(): number {
    if (this.bitPos >= this.maxBits) throw new RangeError("bitstream_eof");
    const byteIdx = this.bitPos >>> 3;
    const shift = 7 - (this.bitPos & 7);
    this.bitPos += 1;
    return (this.data[byteIdx]! >>> shift) & 1;
  }

  readBits(n: number): number {
    if (n === 0) return 0;
    if (n < 0 || n > 32 || this.bitPos + n > this.maxBits) throw new RangeError("bitstream_eof");
    let v = 0;
    for (let i = 0; i < n; i++) {
      v = (v * 2) + this.readBit();
    }
    return v >>> 0;
  }

  readUE(): number {
    let zeros = 0;
    while (true) {
      if (this.bitPos >= this.maxBits) throw new RangeError("bitstream_eof");
      if (this.readBit() === 1) break;
      zeros += 1;
      if (zeros > 31) throw new RangeError("exp_golomb_overflow");
    }
    if (zeros === 0) return 0;
    const suffix = this.readBits(zeros);
    return ((1 << zeros) - 1 + suffix) >>> 0;
  }

  readSE(): number {
    const ue = this.readUE();
    return (ue & 1) !== 0 ? (ue + 1) >>> 1 : -(ue >>> 1);
  }
}

export class BitstreamWriter {
  private bytes: number[] = [];
  private curByte = 0;
  private bitCount = 0;

  writeBit(bit: number): void {
    this.curByte = (this.curByte << 1) | (bit & 1);
    this.bitCount += 1;
    if (this.bitCount === 8) {
      this.bytes.push(this.curByte);
      this.curByte = 0;
      this.bitCount = 0;
    }
  }

  writeBits(val: number, n: number): void {
    for (let i = n - 1; i >= 0; i--) {
      this.writeBit((val >>> i) & 1);
    }
  }

  writeUE(val: number): void {
    const v = (val >>> 0) + 1;
    let bits = 0;
    let tmp = v;
    while (tmp > 1) {
      tmp >>>= 1;
      bits += 1;
    }
    for (let i = 0; i < bits; i++) this.writeBit(0);
    this.writeBits(v, bits + 1);
  }

  writeSE(val: number): void {
    const mapped = val <= 0 ? (-val) * 2 : val * 2 - 1;
    this.writeUE(mapped);
  }

  finishRbsp(): Uint8Array {
    this.writeBit(1);
    while (this.bitCount !== 0) this.writeBit(0);
    return Uint8Array.from(this.bytes);
  }
}

/** Strips `0x00 0x00 0x03` emulation prevention bytes from a NAL payload (after NAL header). */
export function stripEmulationPrevention(nalPayload: Uint8Array): Uint8Array {
  const out = new Uint8Array(nalPayload.byteLength);
  let outLen = 0;
  let zeroCount = 0;
  for (let i = 0; i < nalPayload.byteLength; i++) {
    const b = nalPayload[i]!;
    if (zeroCount === 2 && b === 0x03) {
      zeroCount = 0;
      continue;
    }
    out[outLen++] = b;
    zeroCount = b === 0 ? Math.min(2, zeroCount + 1) : 0;
  }
  return out.subarray(0, outLen);
}

/** Inserts `0x00 0x00 0x03` emulation prevention bytes into an RBSP buffer. */
export function addEmulationPrevention(rbsp: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeroCount = 0;
  for (let i = 0; i < rbsp.byteLength; i++) {
    const b = rbsp[i]!;
    if (zeroCount === 2 && b <= 0x03) {
      out.push(0x03);
      zeroCount = 0;
    }
    out.push(b);
    zeroCount = b === 0 ? Math.min(2, zeroCount + 1) : 0;
  }
  return Uint8Array.from(out);
}

function findRbspMaxBits(rbsp: Uint8Array): number {
  let endByte = rbsp.byteLength - 1;
  while (endByte >= 0 && rbsp[endByte] === 0) endByte -= 1;
  if (endByte < 0) return 0;
  const last = rbsp[endByte]!;
  let trailingZeros = 0;
  while (((last >>> trailingZeros) & 1) === 0 && trailingZeros < 8) {
    trailingZeros += 1;
  }
  // Exclude the rbsp_stop_one_bit itself and any trailing zero padding bits.
  return endByte * 8 + (7 - trailingZeros);
}

/** Splits an Annex-B byte stream (`00 00 01` or `00 00 00 01`) into raw NALU slices (zero-copy). */
export function splitAnnexBNalus(annexB: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  const len = annexB.byteLength;
  let i = 0;
  let nalStart = -1;

  while (i < len) {
    let scLen = 0;
    if (i + 3 <= len && annexB[i] === 0 && annexB[i + 1] === 0) {
      if (annexB[i + 2] === 1) {
        scLen = 3;
      } else if (i + 4 <= len && annexB[i + 2] === 0 && annexB[i + 3] === 1) {
        scLen = 4;
      }
    }
    if (scLen > 0) {
      if (nalStart >= 0 && i > nalStart) {
        nalus.push(annexB.subarray(nalStart, i));
      }
      i += scLen;
      nalStart = i;
    } else {
      i += 1;
    }
  }
  if (nalStart >= 0 && nalStart < len) {
    nalus.push(annexB.subarray(nalStart, len));
  }
  return nalus;
}

function copyBits(r: BitstreamReader, w: BitstreamWriter, n: number): number {
  const v = r.readBits(n);
  w.writeBits(v, n);
  return v;
}

function copyUE(r: BitstreamReader, w: BitstreamWriter): number {
  const v = r.readUE();
  w.writeUE(v);
  return v;
}

function copySE(r: BitstreamReader, w: BitstreamWriter): number {
  const v = r.readSE();
  w.writeSE(v);
  return v;
}

function copyH264ScalingList(r: BitstreamReader, w: BitstreamWriter, size: number): void {
  let lastScale = 8;
  let nextScale = 8;
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const deltaScale = copySE(r, w);
      nextScale = (lastScale + deltaScale + 256) % 256;
    }
    lastScale = nextScale === 0 ? lastScale : nextScale;
  }
}

function copyH264Hrd(r: BitstreamReader, w: BitstreamWriter, zeroBitrates: boolean): void {
  const cpbCntMinus1 = copyUE(r, w);
  if (cpbCntMinus1 > H264_MAX_CPB_CNT_MINUS1) throw new RangeError("h264_cpb_cnt_out_of_range");
  if (zeroBitrates) {
    r.readBits(4);
    r.readBits(4);
    w.writeBits(0, 4);
    w.writeBits(0, 4);
  } else {
    copyBits(r, w, 4);
    copyBits(r, w, 4);
  }
  for (let i = 0; i <= cpbCntMinus1; i++) {
    if (zeroBitrates) {
      r.readUE();
      r.readUE();
      w.writeUE(0);
      w.writeUE(0);
    } else {
      copyUE(r, w);
      copyUE(r, w);
    }
    copyBits(r, w, 1);
  }
  copyBits(r, w, 5);
  copyBits(r, w, 5);
  copyBits(r, w, 5);
  copyBits(r, w, 5);
}

export interface H264SpsRewriteOptions {
  /** Inject VUI BT.709 primaries/matrix + sRGB (13) transfer characteristics for zero color shift. */
  forceSrgbVui?: boolean;
  /** Zero HRD bitrate/CPB fields for structural fingerprint comparison (prevents ABR decoder rebuilds). */
  zeroHrdBitrates?: boolean;
}

export interface H264SpsSummary {
  profileIdc: number;
  constraintFlags: number;
  levelIdc: number;
  maxNumRefFrames: number;
  width: number;
  height: number;
  vuiPresent: boolean;
  vuiTransferCharacteristics: number | null;
  bitstreamRestrictionPresent: boolean;
  log2MaxMvLengthH: number | null;
  log2MaxMvLengthV: number | null;
  maxNumReorderFrames: number | null;
  maxDecFrameBuffering: number | null;
}

/**
 * Pure bit-level H.264 SPS rewriter that guarantees:
 * - `vui_parameters_present_flag = 1`
 * - `bitstream_restriction_flag = 1`
 * - `max_num_reorder_frames = 0` (eliminates hardware DPB reorder buffering latency)
 * - `max_dec_frame_buffering = max(1, max_num_ref_frames)`
 * - `log2_max_mv_length_horizontal/vertical <= 15`
 * - Optional sRGB VUI (`transfer_characteristics = 13`) and HRD bitrate zeroing.
 *
 * Returns the original SPS unchanged if parsing fails on malformed input.
 */
export function rewriteH264SpsForZeroReorder(
  spsNal: Uint8Array,
  opts: H264SpsRewriteOptions = {},
): Uint8Array {
  if (spsNal.byteLength < 4 || (spsNal[0]! & 0x1f) !== 7) return spsNal;
  const forceSrgbVui = opts.forceSrgbVui ?? true;
  const zeroHrdBitrates = opts.zeroHrdBitrates ?? false;
  try {
    const rbsp = stripEmulationPrevention(spsNal.subarray(1));
    const maxBits = findRbspMaxBits(rbsp);
    if (maxBits < 24) return spsNal;

    const r = new BitstreamReader(rbsp, maxBits);
    const w = new BitstreamWriter();

    const profileIdc = copyBits(r, w, 8);
    copyBits(r, w, 8); // constraint_set flags + reserved
    copyBits(r, w, 8); // level_idc
    copyUE(r, w); // seq_parameter_set_id

    let chromaFormatIdc = 1;
    if (H264_HIGH_PROFILES.has(profileIdc)) {
      chromaFormatIdc = copyUE(r, w);
      if (chromaFormatIdc === 3) copyBits(r, w, 1); // separate_colour_plane_flag
      copyUE(r, w); // bit_depth_luma_minus8
      copyUE(r, w); // bit_depth_chroma_minus8
      copyBits(r, w, 1); // qpprime_y_zero_transform_bypass_flag
      const scalingPresent = copyBits(r, w, 1);
      if (scalingPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          const listPresent = copyBits(r, w, 1);
          if (listPresent) copyH264ScalingList(r, w, i < 6 ? 16 : 64);
        }
      }
    }

    copyUE(r, w); // log2_max_frame_num_minus4
    const pocType = copyUE(r, w);
    if (pocType === 0) {
      copyUE(r, w); // log2_max_pic_order_cnt_lsb_minus4
    } else if (pocType === 1) {
      copyBits(r, w, 1); // delta_pic_order_always_zero_flag
      copySE(r, w); // offset_for_non_ref_pic
      copySE(r, w); // offset_for_top_to_bottom_field
      const numRefInCycle = copyUE(r, w);
      if (numRefInCycle > H264_MAX_REF_FRAMES_IN_POC_CYCLE) {
        throw new RangeError("h264_poc_cycle_out_of_range");
      }
      for (let i = 0; i < numRefInCycle; i++) copySE(r, w);
    }

    const maxNumRefFrames = copyUE(r, w);
    copyBits(r, w, 1); // gaps_in_frame_num_value_allowed_flag
    copyUE(r, w); // pic_width_in_mbs_minus1
    copyUE(r, w); // pic_height_in_map_units_minus1
    const frameMbsOnly = copyBits(r, w, 1);
    if (!frameMbsOnly) copyBits(r, w, 1); // mb_adaptive_frame_field_flag
    copyBits(r, w, 1); // direct_8x8_inference_flag
    const frameCropping = copyBits(r, w, 1);
    if (frameCropping) {
      copyUE(r, w);
      copyUE(r, w);
      copyUE(r, w);
      copyUE(r, w);
    }

    const vuiPresent = r.readBit();
    w.writeBit(1); // Always emit VUI with zero-reorder bitstream_restriction

    let origMotionOverPicBoundaries = 1;
    let origMaxBytesPerPicDenom = 0;
    let origMaxBitsPerMbDenom = 0;
    let origMvH = H264_MAX_SAFE_LOG2_MV_LENGTH;
    let origMvV = H264_MAX_SAFE_LOG2_MV_LENGTH;

    if (vuiPresent) {
      const aspectPresent = copyBits(r, w, 1);
      if (aspectPresent) {
        const aspectIdc = copyBits(r, w, 8);
        if (aspectIdc === 255) {
          copyBits(r, w, 16);
          copyBits(r, w, 16);
        }
      }
      const overscanPresent = copyBits(r, w, 1);
      if (overscanPresent) copyBits(r, w, 1);

      const videoSignalPresent = r.readBit();
      let videoFormat = 5;
      let fullRange = 0;
      if (videoSignalPresent) {
        videoFormat = r.readBits(3);
        fullRange = r.readBit();
        const colourDescPresent = r.readBit();
        if (colourDescPresent) {
          const cp = r.readBits(8);
          const tc = r.readBits(8);
          const mc = r.readBits(8);
          if (!forceSrgbVui) {
            w.writeBit(1);
            w.writeBits(videoFormat, 3);
            w.writeBit(fullRange);
            w.writeBit(1);
            w.writeBits(cp, 8);
            w.writeBits(tc, 8);
            w.writeBits(mc, 8);
          }
        } else if (!forceSrgbVui) {
          w.writeBit(1);
          w.writeBits(videoFormat, 3);
          w.writeBit(fullRange);
          w.writeBit(0);
        }
      } else if (!forceSrgbVui) {
        w.writeBit(0);
      }

      if (forceSrgbVui) {
        w.writeBit(1);
        w.writeBits(videoFormat, 3);
        w.writeBit(fullRange);
        w.writeBit(1);
        w.writeBits(VUI_COLOUR_PRIMARIES_BT709, 8);
        w.writeBits(VUI_TRANSFER_SRGB, 8);
        w.writeBits(VUI_MATRIX_BT709, 8);
      }

      const chromaLocPresent = copyBits(r, w, 1);
      if (chromaLocPresent) {
        copyUE(r, w);
        copyUE(r, w);
      }
      const timingPresent = copyBits(r, w, 1);
      if (timingPresent) {
        copyBits(r, w, 32);
        copyBits(r, w, 32);
        copyBits(r, w, 1);
      }
      const nalHrdPresent = copyBits(r, w, 1);
      if (nalHrdPresent) copyH264Hrd(r, w, zeroHrdBitrates);
      const vclHrdPresent = copyBits(r, w, 1);
      if (vclHrdPresent) copyH264Hrd(r, w, zeroHrdBitrates);
      if (nalHrdPresent || vclHrdPresent) copyBits(r, w, 1); // low_delay_hrd_flag
      copyBits(r, w, 1); // pic_struct_present_flag

      const restrictionPresent = r.readBit();
      if (restrictionPresent) {
        origMotionOverPicBoundaries = r.readBit();
        origMaxBytesPerPicDenom = r.readUE();
        origMaxBitsPerMbDenom = r.readUE();
        origMvH = Math.min(H264_MAX_SAFE_LOG2_MV_LENGTH, r.readUE());
        origMvV = Math.min(H264_MAX_SAFE_LOG2_MV_LENGTH, r.readUE());
        r.readUE(); // original max_num_reorder_frames (discarded, replaced with 0)
        r.readUE(); // original max_dec_frame_buffering (replaced with max(1, maxNumRefFrames))
      }
    } else {
      w.writeBit(0); // aspect_ratio_info_present_flag
      w.writeBit(0); // overscan_info_present_flag
      if (forceSrgbVui) {
        w.writeBit(1); // video_signal_type_present_flag
        w.writeBits(5, 3); // unspecified video_format
        w.writeBit(0); // limited video_full_range_flag
        w.writeBit(1); // colour_description_present_flag
        w.writeBits(VUI_COLOUR_PRIMARIES_BT709, 8);
        w.writeBits(VUI_TRANSFER_SRGB, 8);
        w.writeBits(VUI_MATRIX_BT709, 8);
      } else {
        w.writeBit(0);
      }
      w.writeBit(0); // chroma_loc_info_present_flag
      w.writeBit(0); // timing_info_present_flag
      w.writeBit(0); // nal_hrd_parameters_present_flag
      w.writeBit(0); // vcl_hrd_parameters_present_flag
      w.writeBit(0); // pic_struct_present_flag
    }

    // Enforce zero reorder delay & bounded DPB size.
    w.writeBit(1); // bitstream_restriction_flag
    w.writeBit(origMotionOverPicBoundaries);
    w.writeUE(origMaxBytesPerPicDenom);
    w.writeUE(origMaxBitsPerMbDenom);
    w.writeUE(origMvH);
    w.writeUE(origMvV);
    w.writeUE(0); // max_num_reorder_frames = 0
    w.writeUE(Math.max(1, maxNumRefFrames)); // max_dec_frame_buffering

    const newRbsp = w.finishRbsp();
    const escaped = addEmulationPrevention(newRbsp);
    const out = new Uint8Array(1 + escaped.byteLength);
    out[0] = spsNal[0]!;
    out.set(escaped, 1);
    return out;
  } catch {
    return spsNal;
  }
}

/** Parses an H.264 SPS NALU into a structured summary for decoder validation and testing. */
export function parseH264SpsSummary(spsNal: Uint8Array): H264SpsSummary | null {
  if (spsNal.byteLength < 4 || (spsNal[0]! & 0x1f) !== 7) return null;
  try {
    const rbsp = stripEmulationPrevention(spsNal.subarray(1));
    const maxBits = findRbspMaxBits(rbsp);
    const r = new BitstreamReader(rbsp, maxBits);
    const profileIdc = r.readBits(8);
    const constraintFlags = r.readBits(8);
    const levelIdc = r.readBits(8);
    r.readUE(); // sps_id

    let chromaFormatIdc = 1;
    let separateColourPlane = 0;
    if (H264_HIGH_PROFILES.has(profileIdc)) {
      chromaFormatIdc = r.readUE();
      if (chromaFormatIdc === 3) separateColourPlane = r.readBit();
      r.readUE();
      r.readUE();
      r.readBit();
      if (r.readBit()) {
        const count = chromaFormatIdc !== 3 ? 8 : 12;
        for (let i = 0; i < count; i++) {
          if (r.readBit()) {
            let lastScale = 8;
            let nextScale = 8;
            const size = i < 6 ? 16 : 64;
            for (let j = 0; j < size; j++) {
              if (nextScale !== 0) nextScale = (lastScale + r.readSE() + 256) % 256;
              lastScale = nextScale === 0 ? lastScale : nextScale;
            }
          }
        }
      }
    }

    r.readUE(); // log2_max_frame_num_minus4
    const pocType = r.readUE();
    if (pocType === 0) r.readUE();
    else if (pocType === 1) {
      r.readBit();
      r.readSE();
      r.readSE();
      const n = r.readUE();
      if (n > H264_MAX_REF_FRAMES_IN_POC_CYCLE) throw new RangeError("h264_poc_cycle_out_of_range");
      for (let i = 0; i < n; i++) r.readSE();
    }

    const maxNumRefFrames = r.readUE();
    r.readBit();
    const picWidthInMbsMinus1 = r.readUE();
    const picHeightInMapUnitsMinus1 = r.readUE();
    const frameMbsOnly = r.readBit();
    if (!frameMbsOnly) r.readBit();
    r.readBit();
    let cropL = 0;
    let cropR = 0;
    let cropT = 0;
    let cropB = 0;
    if (r.readBit()) {
      cropL = r.readUE();
      cropR = r.readUE();
      cropT = r.readUE();
      cropB = r.readUE();
    }
    const subW = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1;
    const subH = chromaFormatIdc === 1 ? 2 : 1;
    const cropUnitX = separateColourPlane || chromaFormatIdc === 0 ? 1 : subW;
    const cropUnitY = (separateColourPlane || chromaFormatIdc === 0 ? 1 : subH) * (2 - frameMbsOnly);
    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropL + cropR) * cropUnitX;
    const height = (2 - frameMbsOnly) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropT + cropB) * cropUnitY;

    const vuiPresent = r.readBit() === 1;
    let vuiTransferCharacteristics: number | null = null;
    let bitstreamRestrictionPresent = false;
    let log2MaxMvLengthH: number | null = null;
    let log2MaxMvLengthV: number | null = null;
    let maxNumReorderFrames: number | null = null;
    let maxDecFrameBuffering: number | null = null;

    if (vuiPresent) {
      if (r.readBit()) {
        if (r.readBits(8) === 255) {
          r.readBits(16);
          r.readBits(16);
        }
      }
      if (r.readBit()) r.readBit();
      if (r.readBit()) {
        r.readBits(3);
        r.readBit();
        if (r.readBit()) {
          r.readBits(8);
          vuiTransferCharacteristics = r.readBits(8);
          r.readBits(8);
        }
      }
      if (r.readBit()) {
        r.readUE();
        r.readUE();
      }
      if (r.readBit()) {
        r.readBits(32);
        r.readBits(32);
        r.readBit();
      }
      const skipHrd = () => {
        const cnt = r.readUE();
        if (cnt > H264_MAX_CPB_CNT_MINUS1) throw new RangeError("h264_cpb_cnt_out_of_range");
        r.readBits(8);
        for (let i = 0; i <= cnt; i++) {
          r.readUE();
          r.readUE();
          r.readBit();
        }
        r.readBits(20);
      };
      const nalHrd = r.readBit();
      if (nalHrd) skipHrd();
      const vclHrd = r.readBit();
      if (vclHrd) skipHrd();
      if (nalHrd || vclHrd) r.readBit();
      r.readBit();
      bitstreamRestrictionPresent = r.readBit() === 1;
      if (bitstreamRestrictionPresent) {
        r.readBit();
        r.readUE();
        r.readUE();
        log2MaxMvLengthH = r.readUE();
        log2MaxMvLengthV = r.readUE();
        maxNumReorderFrames = r.readUE();
        maxDecFrameBuffering = r.readUE();
      }
    }

    return {
      profileIdc,
      constraintFlags,
      levelIdc,
      maxNumRefFrames,
      width,
      height,
      vuiPresent,
      vuiTransferCharacteristics,
      bitstreamRestrictionPresent,
      log2MaxMvLengthH,
      log2MaxMvLengthV,
      maxNumReorderFrames,
      maxDecFrameBuffering,
    };
  } catch {
    return null;
  }
}

export interface ParsedAvccAccessUnit {
  avccData: Uint8Array;
  sps: Uint8Array | null;
  pps: Uint8Array | null;
  isKeyframe: boolean;
  codecString: string | null;
}

/** Converts an H.264 Annex-B access unit to 4-byte length-prefixed AVCC + extracted SPS/PPS. */
export function parseAnnexBToAvcc(
  annexB: Uint8Array,
  spsOpts?: H264SpsRewriteOptions,
): ParsedAvccAccessUnit {
  const nalus = splitAnnexBNalus(annexB);
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  let isKeyframe = false;
  const vclNalus: Uint8Array[] = [];
  let totalAvccBytes = 0;

  for (const nalu of nalus) {
    if (nalu.byteLength === 0) continue;
    const nalType = nalu[0]! & 0x1f;
    if (nalType === 9) continue; // Strip AUD
    if (nalType === 7) {
      sps = spsOpts ? rewriteH264SpsForZeroReorder(nalu, spsOpts) : nalu;
      continue;
    }
    if (nalType === 8) {
      pps = nalu;
      continue;
    }
    if (nalType === 5) isKeyframe = true;
    vclNalus.push(nalu);
    totalAvccBytes += 4 + nalu.byteLength;
  }

  const avccData = new Uint8Array(totalAvccBytes);
  const dv = new DataView(avccData.buffer, avccData.byteOffset, avccData.byteLength);
  let offset = 0;
  for (const nalu of vclNalus) {
    dv.setUint32(offset, nalu.byteLength >>> 0, false);
    offset += 4;
    avccData.set(nalu, offset);
    offset += nalu.byteLength;
  }

  let codecString: string | null = null;
  if (sps && sps.byteLength >= 4) {
    const hex = (n: number) => n.toString(16).padStart(2, "0");
    codecString = `avc1.${hex(sps[1]!)}${hex(sps[2]!)}${hex(sps[3]!)}`;
  }

  return { avccData, sps, pps, isKeyframe, codecString };
}

/** Builds an ISO BMFF `avcC` decoder configuration record for WebCodecs `VideoDecoder.configure`. */
export function buildAvcCDescription(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const profile = sps.byteLength >= 2 ? sps[1]! : 0x42;
  const compat = sps.byteLength >= 3 ? sps[2]! : 0xe0;
  const level = sps.byteLength >= 4 ? sps[3]! : 0x2a;
  const out = new Uint8Array(11 + sps.byteLength + pps.byteLength);
  out[0] = 1; // configurationVersion
  out[1] = profile;
  out[2] = compat;
  out[3] = level;
  out[4] = 0xff; // 4-byte NALU lengthSizeMinusOne = 3
  out[5] = 0xe1; // 1 SPS
  out[6] = (sps.byteLength >>> 8) & 0xff;
  out[7] = sps.byteLength & 0xff;
  out.set(sps, 8);
  const ppsOff = 8 + sps.byteLength;
  out[ppsOff] = 1; // 1 PPS
  out[ppsOff + 1] = (pps.byteLength >>> 8) & 0xff;
  out[ppsOff + 2] = pps.byteLength & 0xff;
  out.set(pps, ppsOff + 3);
  return out;
}

// --- HEVC VPS (32) / SPS (33) structural normalization ---

function copyHevcProfileTierLevel(
  r: BitstreamReader,
  w: BitstreamWriter,
  profilePresent: boolean,
  maxSubLayersMinus1: number,
  normalizeTier: boolean,
): void {
  if (profilePresent) {
    copyBits(r, w, 2); // general_profile_space
    const tier = r.readBit();
    w.writeBit(normalizeTier ? 0 : tier); // normalize general_tier_flag to 0
    copyBits(r, w, 5); // general_profile_idc
    copyBits(r, w, 32); // general_profile_compatibility_flag[32]
    copyBits(r, w, 1); // general_progressive_source_flag
    copyBits(r, w, 1); // general_interlaced_source_flag
    copyBits(r, w, 1); // general_non_packed_constraint_flag
    copyBits(r, w, 1); // general_frame_only_constraint_flag
    // 44 reserved/constraint bits (32 + 12)
    copyBits(r, w, 32);
    copyBits(r, w, 12);
  }
  copyBits(r, w, 8); // general_level_idc
  const subProfilePresent: number[] = [];
  const subLevelPresent: number[] = [];
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    subProfilePresent.push(copyBits(r, w, 1));
    subLevelPresent.push(copyBits(r, w, 1));
  }
  if (maxSubLayersMinus1 > 0) {
    for (let i = maxSubLayersMinus1; i < 8; i++) copyBits(r, w, 2);
  }
  for (let i = 0; i < maxSubLayersMinus1; i++) {
    if (subProfilePresent[i]) {
      copyBits(r, w, 2);
      const subTier = r.readBit();
      w.writeBit(normalizeTier ? 0 : subTier);
      copyBits(r, w, 5);
      copyBits(r, w, 32);
      copyBits(r, w, 4);
      copyBits(r, w, 32);
      copyBits(r, w, 12);
    }
    if (subLevelPresent[i]) copyBits(r, w, 8);
  }
}

function skipHevcSubLayerHrd(r: BitstreamReader, cpbCnt: number, subPicHrd: boolean): void {
  if (cpbCnt > H264_MAX_CPB_CNT_MINUS1) throw new RangeError("hevc_cpb_cnt_out_of_range");
  for (let i = 0; i <= cpbCnt; i++) {
    r.readUE(); // bit_rate_value_minus1
    r.readUE(); // cpb_size_value_minus1
    if (subPicHrd) {
      r.readUE();
      r.readUE();
    }
    r.readBit(); // cbr_flag
  }
}

function skipHevcHrd(r: BitstreamReader, commonInfPresent: boolean, maxSubLayersMinus1: number): void {
  let nalHrd = false;
  let vclHrd = false;
  let subPicHrd = false;
  if (commonInfPresent) {
    nalHrd = r.readBit() === 1;
    vclHrd = r.readBit() === 1;
    if (nalHrd || vclHrd) {
      subPicHrd = r.readBit() === 1;
      if (subPicHrd) {
        r.readBits(8);
        r.readBits(5);
        r.readBit();
        r.readBits(5);
      }
      r.readBits(4); // bit_rate_scale
      r.readBits(4); // cpb_size_scale
      if (subPicHrd) r.readBits(4);
      r.readBits(5);
      r.readBits(5);
      r.readBits(5);
    }
  }
  for (let i = 0; i <= maxSubLayersMinus1; i++) {
    let fixedPicRate = r.readBit() === 1;
    if (!fixedPicRate) fixedPicRate = r.readBit() === 1;
    let lowDelay = false;
    if (fixedPicRate) r.readUE();
    else lowDelay = r.readBit() === 1;
    let cpbCnt = 0;
    if (!lowDelay) cpbCnt = r.readUE();
    if (nalHrd) skipHevcSubLayerHrd(r, cpbCnt, subPicHrd);
    if (vclHrd) skipHevcSubLayerHrd(r, cpbCnt, subPicHrd);
  }
}

/**
 * Structurally normalizes an HEVC VPS (NAL 32) or SPS (NAL 33) parameter set so that
 * dynamic encoder tier flips (`general_tier_flag`), timing info, and HRD bitrate updates
 * produce byte-identical structural fingerprints, preventing `VideoDecoder` rebuild storms.
 * True structural changes (resolution, bit depth, cropping, DPB ordering) remain intact.
 */
export function normalizeHevcStructuralParamSet(nalType: 32 | 33, rawNal: Uint8Array): Uint8Array {
  if (rawNal.byteLength < 6) return rawNal;
  const actualType = (rawNal[0]! >>> 1) & 0x3f;
  if (actualType !== nalType) return rawNal;
  try {
    const rbsp = stripEmulationPrevention(rawNal.subarray(2));
    const maxBits = findRbspMaxBits(rbsp);
    if (maxBits < 16) return rawNal;
    const r = new BitstreamReader(rbsp, maxBits);
    const w = new BitstreamWriter();

    if (nalType === 32) {
      // HEVC VPS
      copyBits(r, w, 4); // vps_video_parameter_set_id
      copyBits(r, w, 2); // vps_base_layer flags
      copyBits(r, w, 6); // vps_max_layers_minus1
      const maxSubLayersMinus1 = copyBits(r, w, 3);
      if (maxSubLayersMinus1 > HEVC_MAX_SUB_LAYERS_MINUS1) throw new RangeError("hevc_sublayers_out_of_range");
      copyBits(r, w, 1); // vps_temporal_id_nesting_flag
      copyBits(r, w, 16); // vps_reserved_0xffff_16bits
      copyHevcProfileTierLevel(r, w, true, maxSubLayersMinus1, true);
      const subLayerOrdering = copyBits(r, w, 1);
      for (let i = subLayerOrdering ? 0 : maxSubLayersMinus1; i <= maxSubLayersMinus1; i++) {
        copyUE(r, w); // max_dec_pic_buffering_minus1
        copyUE(r, w); // max_num_reorder_pics
        copyUE(r, w); // max_latency_increase_plus1
      }
      const maxLayerId = copyBits(r, w, 6);
      const numLayerSetsMinus1 = copyUE(r, w);
      if (numLayerSetsMinus1 > HEVC_MAX_LAYER_SETS_MINUS1) {
        throw new RangeError("hevc_layer_sets_out_of_range");
      }
      for (let i = 1; i <= numLayerSetsMinus1; i++) {
        for (let j = 0; j <= maxLayerId; j++) copyBits(r, w, 1);
      }
      // Strip volatile VPS timing/HRD & extension
      w.writeBit(0); // vps_timing_info_present_flag = 0
      w.writeBit(0); // vps_extension_flag = 0
    } else {
      // HEVC SPS
      copyBits(r, w, 4); // sps_video_parameter_set_id
      const maxSubLayersMinus1 = copyBits(r, w, 3);
      if (maxSubLayersMinus1 > HEVC_MAX_SUB_LAYERS_MINUS1) throw new RangeError("hevc_sublayers_out_of_range");
      copyBits(r, w, 1); // sps_temporal_id_nesting_flag
      copyHevcProfileTierLevel(r, w, true, maxSubLayersMinus1, true);
      copyUE(r, w); // sps_seq_parameter_set_id
      const chromaFormatIdc = copyUE(r, w);
      if (chromaFormatIdc === 3) copyBits(r, w, 1);
      copyUE(r, w); // pic_width_in_luma_samples
      copyUE(r, w); // pic_height_in_luma_samples
      if (copyBits(r, w, 1)) {
        // conformance_window_flag
        copyUE(r, w);
        copyUE(r, w);
        copyUE(r, w);
        copyUE(r, w);
      }
      copyUE(r, w); // bit_depth_luma_minus8
      copyUE(r, w); // bit_depth_chroma_minus8
      const log2MaxPocLsbMinus4 = copyUE(r, w);
      if (log2MaxPocLsbMinus4 > HEVC_MAX_LOG2_POC_LSB_MINUS4) {
        throw new RangeError("hevc_poc_lsb_out_of_range");
      }
      const subLayerOrdering = copyBits(r, w, 1);
      for (let i = subLayerOrdering ? 0 : maxSubLayersMinus1; i <= maxSubLayersMinus1; i++) {
        copyUE(r, w);
        copyUE(r, w);
        copyUE(r, w);
      }
      copyUE(r, w); // log2_min_luma_coding_block_size_minus3
      copyUE(r, w); // log2_diff_max_min_luma_coding_block_size
      copyUE(r, w); // log2_min_luma_transform_block_size_minus2
      copyUE(r, w); // log2_diff_max_min_luma_transform_block_size
      copyUE(r, w); // max_transform_hierarchy_depth_inter
      copyUE(r, w); // max_transform_hierarchy_depth_intra
      if (copyBits(r, w, 1)) {
        // scaling_list_enabled_flag
        if (copyBits(r, w, 1)) {
          // sps_scaling_list_data_present_flag
          for (let sizeId = 0; sizeId < 4; sizeId++) {
            const step = sizeId === 3 ? 3 : 1;
            for (let matrixId = 0; matrixId < 6; matrixId += step) {
              if (!copyBits(r, w, 1)) {
                copyUE(r, w);
              } else {
                const coefNum = Math.min(64, 1 << (4 + (sizeId << 1)));
                if (sizeId > 1) copySE(r, w);
                for (let k = 0; k < coefNum; k++) copySE(r, w);
              }
            }
          }
        }
      }
      copyBits(r, w, 1); // amp_enabled_flag
      copyBits(r, w, 1); // sample_adaptive_offset_enabled_flag
      if (copyBits(r, w, 1)) {
        // pcm_enabled_flag
        copyBits(r, w, 4);
        copyBits(r, w, 4);
        copyUE(r, w);
        copyUE(r, w);
        copyBits(r, w, 1);
      }
      const numShortTermRps = copyUE(r, w);
      if (numShortTermRps > HEVC_MAX_SHORT_TERM_RPS) {
        throw new RangeError("hevc_short_term_rps_out_of_range");
      }
      const numDeltaPocs: number[] = [];
      for (let stIdx = 0; stIdx < numShortTermRps; stIdx++) {
        const interPredict = stIdx !== 0 ? copyBits(r, w, 1) : 0;
        if (interPredict) {
          const refIdx = stIdx - 1;
          copyBits(r, w, 1); // delta_rps_sign
          copyUE(r, w); // abs_delta_rps_minus1
          const refCount = numDeltaPocs[refIdx] ?? 0;
          let curCount = 0;
          for (let j = 0; j <= refCount; j++) {
            const used = copyBits(r, w, 1);
            const useDelta = used ? 1 : copyBits(r, w, 1);
            if (used || useDelta) curCount += 1;
          }
          numDeltaPocs.push(curCount);
        } else {
          const numNeg = copyUE(r, w);
          const numPos = copyUE(r, w);
          if (numNeg > HEVC_MAX_RPS_DELTA_POCS || numPos > HEVC_MAX_RPS_DELTA_POCS || numNeg + numPos > HEVC_MAX_RPS_DELTA_POCS) {
            throw new RangeError("hevc_rps_delta_pocs_out_of_range");
          }
          for (let j = 0; j < numNeg; j++) {
            copyUE(r, w);
            copyBits(r, w, 1);
          }
          for (let j = 0; j < numPos; j++) {
            copyUE(r, w);
            copyBits(r, w, 1);
          }
          numDeltaPocs.push(numNeg + numPos);
        }
      }
      if (copyBits(r, w, 1)) {
        // long_term_ref_pics_present_flag
        const numLt = copyUE(r, w);
        if (numLt > HEVC_MAX_LONG_TERM_REF_PICS) {
          throw new RangeError("hevc_long_term_ref_pics_out_of_range");
        }
        for (let i = 0; i < numLt; i++) {
          copyBits(r, w, log2MaxPocLsbMinus4 + 4);
          copyBits(r, w, 1);
        }
      }
      copyBits(r, w, 1); // sps_temporal_mvp_enabled_flag
      copyBits(r, w, 1); // strong_intra_smoothing_enabled_flag
      const vuiPresent = copyBits(r, w, 1);
      if (vuiPresent) {
        if (copyBits(r, w, 1)) {
          const arIdc = copyBits(r, w, 8);
          if (arIdc === 255) {
            copyBits(r, w, 16);
            copyBits(r, w, 16);
          }
        }
        if (copyBits(r, w, 1)) copyBits(r, w, 1);
        if (copyBits(r, w, 1)) {
          copyBits(r, w, 3);
          copyBits(r, w, 1);
          if (copyBits(r, w, 1)) {
            copyBits(r, w, 8);
            copyBits(r, w, 8);
            copyBits(r, w, 8);
          }
        }
        if (copyBits(r, w, 1)) {
          copyUE(r, w);
          copyUE(r, w);
        }
        copyBits(r, w, 1); // neutral_chroma_indication_flag
        copyBits(r, w, 1); // field_seq_flag
        copyBits(r, w, 1); // frame_field_info_present_flag
        if (copyBits(r, w, 1)) {
          copyUE(r, w);
          copyUE(r, w);
          copyUE(r, w);
          copyUE(r, w);
        }
        // Strip volatile VUI timing & HRD blocks, preserve bitstream_restriction!
        const origTiming = r.readBit();
        w.writeBit(0);
        if (origTiming) {
          r.readBits(32); // num_units_in_tick
          r.readBits(32); // time_scale
          if (r.readBit()) r.readUE(); // poc_proportional_to_timing
          if (r.readBit()) skipHevcHrd(r, true, maxSubLayersMinus1);
        }
        if (r.bitsRemaining > 0 && copyBits(r, w, 1)) {
          // bitstream_restriction_flag
          copyBits(r, w, 1);
          copyBits(r, w, 1);
          copyBits(r, w, 1);
          copyUE(r, w);
          copyUE(r, w);
          copyUE(r, w);
          copyUE(r, w);
          copyUE(r, w);
        }
      }
      w.writeBit(0); // sps_extension_present_flag = 0
    }

    const normalizedRbsp = w.finishRbsp();
    const escaped = addEmulationPrevention(normalizedRbsp);
    const out = new Uint8Array(2 + escaped.byteLength);
    out[0] = rawNal[0]!;
    out[1] = rawNal[1]!;
    out.set(escaped, 2);
    return out;
  } catch {
    return rawNal;
  }
}

export interface ParsedHvccAccessUnit {
  hvccData: Uint8Array;
  vps: Uint8Array | null;
  sps: Uint8Array | null;
  pps: Uint8Array | null;
  normalizedVps: Uint8Array | null;
  normalizedSps: Uint8Array | null;
  isKeyframe: boolean;
}

/** Converts an HEVC Annex-B access unit into 4-byte length-prefixed HVCC + parameter sets. */
export function parseAnnexBToHvcc(annexB: Uint8Array): ParsedHvccAccessUnit {
  const nalus = splitAnnexBNalus(annexB);
  let vps: Uint8Array | null = null;
  let sps: Uint8Array | null = null;
  let pps: Uint8Array | null = null;
  let isKeyframe = false;
  const vclNalus: Uint8Array[] = [];
  let totalBytes = 0;

  for (const nalu of nalus) {
    if (nalu.byteLength < 2) continue;
    const nalType = (nalu[0]! >>> 1) & 0x3f;
    if (nalType === 35) continue; // AUD
    if (nalType === 32) {
      vps = nalu;
      continue;
    }
    if (nalType === 33) {
      sps = nalu;
      continue;
    }
    if (nalType === 34) {
      pps = nalu;
      continue;
    }
    if (nalType >= 16 && nalType <= 21) isKeyframe = true; // IRAP (BLA/IDR/CRA)
    vclNalus.push(nalu);
    totalBytes += 4 + nalu.byteLength;
  }

  const hvccData = new Uint8Array(totalBytes);
  const dv = new DataView(hvccData.buffer, hvccData.byteOffset, hvccData.byteLength);
  let offset = 0;
  for (const nalu of vclNalus) {
    dv.setUint32(offset, nalu.byteLength >>> 0, false);
    offset += 4;
    hvccData.set(nalu, offset);
    offset += nalu.byteLength;
  }

  return {
    hvccData,
    vps,
    sps,
    pps,
    normalizedVps: vps ? normalizeHevcStructuralParamSet(32, vps) : null,
    normalizedSps: sps ? normalizeHevcStructuralParamSet(33, sps) : null,
    isKeyframe,
  };
}

/** Builds an ISO BMFF `hvcC` decoder configuration record for WebCodecs `VideoDecoder.configure`. */
export function buildHvcCDescription(vps: Uint8Array, sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const arrays: Array<{ type: number; nal: Uint8Array }> = [
    { type: 32, nal: vps },
    { type: 33, nal: sps },
    { type: 34, nal: pps },
  ];
  let payloadLen = 23;
  for (const a of arrays) payloadLen += 3 + 2 + a.nal.byteLength;
  const out = new Uint8Array(payloadLen);
  out[0] = 1; // configurationVersion
  out[1] = 0x01; // general_profile_idc = Main (1)
  out[2] = 0x60; // profile_compatibility_flags
  out[12] = 120; // general_level_idc = Level 4.0 (120)
  out[13] = 0xf0; // min_spatial_segmentation_idc
  out[15] = 0xfc; // parallelismType
  out[16] = 0xfd; // chromaFormat = 4:2:0
  out[17] = 0xf8; // bitDepthLumaMinus8 = 0
  out[18] = 0xf8; // bitDepthChromaMinus8 = 0
  out[21] = 0x0f; // numTemporalLayers=1, temporalIdNested=1, lengthSizeMinusOne=3 (4 bytes)
  out[22] = arrays.length;
  let offset = 23;
  for (const a of arrays) {
    out[offset++] = 0x80 | (a.type & 0x3f);
    out[offset++] = 0;
    out[offset++] = 1; // numNalus = 1
    out[offset++] = (a.nal.byteLength >>> 8) & 0xff;
    out[offset++] = a.nal.byteLength & 0xff;
    out.set(a.nal, offset);
    offset += a.nal.byteLength;
  }
  return out;
}

/** Byte-equality helper for structural SPS/VPS comparison without allocating strings. */
export function uint8ArraysEqual(a: Uint8Array | null, b: Uint8Array | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export * from "./portalResilience.ts";
