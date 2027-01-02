/**
 * Pure-Node Protobuf Wire Codec (`pbbp2.Frame`) for Feishu / Lark WebSocket Long Connection.
 *
 * Extracted from `feishuBridge.ts` to keep transport encoding cohesive and strictly bounded.
 */

import { randomBytes } from "node:crypto";
import { parseFeishuInboundContent, type ParsedFeishuInboundContent } from "./feishuRecallAndContent.ts";

export { parseFeishuInboundContent, type ParsedFeishuInboundContent };

export const FEISHU_WS_METHOD_CONTROL = 0;
export const FEISHU_WS_METHOD_DATA = 1;
export const FEISHU_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const FEISHU_MAX_REPLY_CHARS = 3_500;
const FEISHU_PAIRING_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const FEISHU_PAIRING_CODE_LEN = 6;
const MAX_VARINT_SHIFT = 63n;

export interface FeishuFrameHeader {
  key: string;
  value: string;
}

export interface FeishuBotInfo {
  openId: string;
  appName: string;
  activateStatus: number;
  avatarUrl?: string;
}

export interface FeishuChatSummary {
  chatId: string;
  name: string;
  memberCount?: number;
  chatMode?: string;
}

export interface FeishuChatInfo extends FeishuChatSummary {
  description?: string;
  ownerId?: string;
  avatarUrl?: string;
}

export interface FeishuReplyMessageResult {
  messageId: string;
  threadId?: string;
}

/** Feishu OpenAPI rate-limit business error code (retryable, never permanent capability rejection). */
export const FEISHU_RATE_LIMIT_CODE = 99991400;

/** Structured Feishu OpenAPI error separating explicit HTTP/API rejection from retryable rate-limit or transport failure. */
export class FeishuApiError extends Error {
  readonly httpStatus: number;
  readonly feishuCode?: number;
  readonly isRateLimited: boolean;
  readonly isRejection: boolean;
  constructor(message: string, httpStatus: number, feishuCode?: number) {
    super(message);
    this.name = "FeishuApiError";
    this.httpStatus = httpStatus;
    this.feishuCode = feishuCode;
    this.isRateLimited = httpStatus === 429 || feishuCode === FEISHU_RATE_LIMIT_CODE;
    this.isRejection = !this.isRateLimited && ((httpStatus >= 400 && httpStatus < 500) || (feishuCode !== undefined && feishuCode !== 0));
  }
}

export interface FeishuWsEndpointResult {
  ok: boolean;
  url?: string;
  serviceId?: number;
  pingMs?: number;
  reconnectCount?: number;
  reconnectIntervalMs?: number;
  reconnectNonceMs?: number;
  retryable?: boolean;
  authRejected?: boolean;
  error?: string;
}

export interface FeishuWsFrame {
  seqId: bigint;
  logId: bigint;
  service: number;
  method: number;
  headers: FeishuFrameHeader[];
  payloadEncoding?: string;
  payloadType?: string;
  payload?: Buffer;
  logIdNew?: string;
}

function encodeVarint(val: bigint): Buffer {
  const bytes: number[] = [];
  let n = val < 0n ? BigInt.asUintN(64, val) : val;
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeVarintField(fieldNumber: number, val: bigint): Buffer {
  return Buffer.concat([encodeVarint(BigInt(fieldNumber << 3)), encodeVarint(val)]);
}

function encodeBytesField(fieldNumber: number, buf: Buffer): Buffer {
  return Buffer.concat([
    encodeVarint(BigInt((fieldNumber << 3) | 2)),
    encodeVarint(BigInt(buf.byteLength)),
    buf,
  ]);
}

function encodeStringField(fieldNumber: number, str: string): Buffer {
  return encodeBytesField(fieldNumber, Buffer.from(str, "utf8"));
}

export function encodeFeishuFrame(frame: FeishuWsFrame): Buffer {
  const parts: Buffer[] = [
    encodeVarintField(1, frame.seqId),
    encodeVarintField(2, frame.logId),
    encodeVarintField(3, BigInt(frame.service)),
    encodeVarintField(4, BigInt(frame.method)),
  ];
  for (const h of frame.headers) {
    parts.push(encodeBytesField(5, Buffer.concat([encodeStringField(1, h.key), encodeStringField(2, h.value)])));
  }
  if (frame.payloadEncoding !== undefined) parts.push(encodeStringField(6, frame.payloadEncoding));
  if (frame.payloadType !== undefined) parts.push(encodeStringField(7, frame.payloadType));
  if (frame.payload !== undefined) parts.push(encodeBytesField(8, frame.payload));
  if (frame.logIdNew !== undefined) parts.push(encodeStringField(9, frame.logIdNew));
  return Buffer.concat(parts);
}

function readVarint(buf: Buffer, offset: number, end: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < end) {
    const byte = buf[pos++]!;
    if (shift === MAX_VARINT_SHIFT && byte > 1) {
      throw new Error("pbbp2 varint exceeds 64 bits");
    }
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: pos };
    shift += 7n;
    if (shift > MAX_VARINT_SHIFT) throw new Error("pbbp2 varint exceeds 10 bytes");
  }
  throw new Error("pbbp2 truncated varint");
}

function readLengthDelimited(buf: Buffer, offset: number, end: number): { slice: Buffer; next: number } {
  const len = readVarint(buf, offset, end);
  if (len.value > BigInt(end - len.next)) {
    throw new Error("pbbp2 length-delimited field exceeds bounds");
  }
  const size = Number(len.value);
  return {
    slice: Buffer.from(buf.buffer, buf.byteOffset + len.next, size),
    next: len.next + size,
  };
}

function skipWireField(buf: Buffer, offset: number, end: number, wireType: number): number {
  if (wireType === 0) return readVarint(buf, offset, end).next;
  if (wireType === 2) return readLengthDelimited(buf, offset, end).next;
  if (wireType === 1 || wireType === 5) {
    const next = offset + (wireType === 1 ? 8 : 4);
    if (next > end) throw new Error("pbbp2 truncated fixed field");
    return next;
  }
  throw new Error(`pbbp2 unsupported wire type: ${wireType}`);
}

function decodeHeader(buf: Buffer): FeishuFrameHeader {
  let key = "";
  let value = "";
  let mask = 0;
  let pos = 0;
  const end = buf.byteLength;
  while (pos < end) {
    const tag = readVarint(buf, pos, end);
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 2 && (field === 1 || field === 2)) {
      const ld = readLengthDelimited(buf, tag.next, end);
      pos = ld.next;
      mask |= field;
      const text = ld.slice.toString("utf8");
      if (field === 1) key = text;
      else value = text;
    } else {
      pos = skipWireField(buf, tag.next, end, wire);
    }
  }
  if (mask !== 3) throw new Error("pbbp2 header missing key or value");
  return { key, value };
}

export function decodeFeishuFrame(raw: Buffer): FeishuWsFrame {
  if (raw.byteLength > FEISHU_MAX_FRAME_BYTES) {
    throw new Error("pbbp2 frame exceeds max allowed size");
  }
  const frame: FeishuWsFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
  };
  let requiredMask = 0;
  let pos = 0;
  const end = raw.byteLength;
  while (pos < end) {
    const tag = readVarint(raw, pos, end);
    const field = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (field === 0) throw new Error("pbbp2 invalid field number 0");
    if (wire === 0 && field >= 1 && field <= 4) {
      const v = readVarint(raw, tag.next, end);
      pos = v.next;
      requiredMask |= 1 << (field - 1);
      if (field === 1) frame.seqId = v.value;
      else if (field === 2) frame.logId = v.value;
      else if (field === 3) frame.service = Number(BigInt.asIntN(32, v.value));
      else frame.method = Number(BigInt.asIntN(32, v.value));
    } else if (wire === 2 && field >= 5 && field <= 9) {
      const ld = readLengthDelimited(raw, tag.next, end);
      pos = ld.next;
      if (field === 5) frame.headers.push(decodeHeader(ld.slice));
      else if (field === 8) frame.payload = Buffer.from(ld.slice);
      else if (field === 6) frame.payloadEncoding = ld.slice.toString("utf8");
      else if (field === 7) frame.payloadType = ld.slice.toString("utf8");
      else frame.logIdNew = ld.slice.toString("utf8");
    } else {
      pos = skipWireField(raw, tag.next, end, wire);
    }
  }
  if (requiredMask !== 0b1111) {
    throw new Error("pbbp2 frame missing required header fields");
  }
  return frame;
}

export function buildPingFrame(serviceId: number): Buffer {
  return encodeFeishuFrame({
    seqId: 0n,
    logId: 0n,
    service: serviceId,
    method: FEISHU_WS_METHOD_CONTROL,
    headers: [{ key: "type", value: "ping" }],
  });
}

export function buildEventAckFrame(
  inbound: FeishuWsFrame,
  code: number,
  bizRtMs: number,
  responseData?: unknown,
): Buffer {
  const body: { code: number; data?: string } = { code };
  if (responseData !== undefined && responseData !== null && responseData !== false && responseData !== "") {
    body.data = Buffer.from(JSON.stringify(responseData), "utf8").toString("base64");
  }
  return encodeFeishuFrame({
    ...inbound,
    headers: [...inbound.headers, { key: "biz_rt", value: String(Math.max(0, Math.round(bizRtMs))) }],
    payload: Buffer.from(JSON.stringify(body), "utf8"),
  });
}

export function getFrameHeader(headers: readonly FeishuFrameHeader[], key: string): string | undefined {
  for (let i = headers.length - 1; i >= 0; i -= 1) {
    if (headers[i]!.key === key) return headers[i]!.value;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Message Content Parsing, Reply Chunking & Pairing Helpers
// ---------------------------------------------------------------------------

export function parseFeishuMessageText(
  msgType: string,
  rawContent: string,
  botOpenId?: string,
  mentions?: Array<{ key?: string; name?: string; open_id?: string; id?: { open_id?: string } }>,
): { text: string | null; mentionedBot: boolean } {
  const parsed = parseFeishuInboundContent(msgType, rawContent, botOpenId, mentions);
  return { text: parsed.text, mentionedBot: parsed.mentionedBot };
}

export function splitFeishuReplyChunks(text: string, maxChars = FEISHU_MAX_REPLY_CHARS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < clean.length) {
    let end = Math.min(clean.length, cursor + maxChars);
    if (end < clean.length) {
      const nl = clean.lastIndexOf("\n", end);
      if (nl > cursor + Math.floor(maxChars * 0.5)) end = nl;
      // Never split a UTF-16 surrogate pair (e.g. astral CJK `𠮷`) across chunk boundaries.
      const prevCode = clean.charCodeAt(end - 1);
      const nextCode = clean.charCodeAt(end);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        end = end - 1 > cursor ? end - 1 : Math.min(clean.length, end + 1);
      }
    }
    const piece = clean.slice(cursor, end).trim();
    if (piece) chunks.push(piece);
    cursor = end;
  }
  return chunks;
}

export function generatePairingCode(): string {
  const bytes = randomBytes(FEISHU_PAIRING_CODE_LEN);
  let code = "";
  for (let i = 0; i < FEISHU_PAIRING_CODE_LEN; i += 1) {
    code += FEISHU_PAIRING_ALPHABET[bytes[i]! % FEISHU_PAIRING_ALPHABET.length]!;
  }
  return `HP-${code}`;
}

export function normalizePairingCandidate(text: string): string {
  return text.trim().toUpperCase().replace(/\s+/g, "");
}
