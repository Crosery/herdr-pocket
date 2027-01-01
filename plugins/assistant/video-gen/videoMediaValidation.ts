import type { AssistantMediaAssetRecord } from "../../../packages/protocol/src/public/plugin-sdk.ts";

export interface VideoValidationOptions {
  /**
   * When `true` (all real assistant/HTTP deliveries), requires a full playable video track
   * and media data (`moov` + `vide` track + non-empty samples + `mdat`/`moof` for MP4;
   * `EBML` + `Segment` + `Tracks(TrackType=1)` + `Cluster` for WebM).
   * When `false` (direct SDK protocol-only harnesses), still rejects truncated boxes and
   * audio-only containers while allowing exact minimal header-only protocol fixtures.
   */
  requirePlayableTrack?: boolean;
}

export type VideoContainerValidationResult =
  | { ok: true; mimeType: "video/mp4" | "video/webm" }
  | { ok: false; reason: string };

const RASTER_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function readMp4BoxHeader(buf: Buffer, offset: number, limit: number): { type: string; size: number; headerSize: number } | null {
  if (offset + 8 > limit) return null;
  const rawSize = buf.readUInt32BE(offset);
  const type = buf.toString("latin1", offset + 4, offset + 8);
  let size = rawSize;
  let headerSize = 8;
  if (rawSize === 1) {
    if (offset + 16 > limit) return null;
    const hi = buf.readUInt32BE(offset + 8);
    const lo = buf.readUInt32BE(offset + 12);
    size = hi * 0x100000000 + lo;
    headerSize = 16;
  } else if (rawSize === 0) {
    size = limit - offset;
  }
  if (!Number.isFinite(size) || size < headerSize || offset + size > limit) {
    return null;
  }
  return { type, size, headerSize };
}

interface Mp4TrackInspection {
  isVideo: boolean;
  hasStsdEntry: boolean;
  hasSamples: boolean;
  malformed: boolean;
}

function inspectMp4Stbl(buf: Buffer, start: number, end: number): { hasStsdEntry: boolean; hasSamples: boolean; malformed: boolean } {
  let hasStsdEntry = false;
  let hasSamples = false;
  let offset = start;
  while (offset < end) {
    const box = readMp4BoxHeader(buf, offset, end);
    if (!box) return { hasStsdEntry: false, hasSamples: false, malformed: true };
    const bodyStart = offset + box.headerSize;
    const bodyEnd = offset + box.size;
    if (box.type === "stsd" && bodyStart + 8 <= bodyEnd) {
      const entryCount = buf.readUInt32BE(bodyStart + 4);
      if (entryCount > 0) hasStsdEntry = true;
    } else if (box.type === "stsz" && bodyStart + 12 <= bodyEnd) {
      const sampleCount = buf.readUInt32BE(bodyStart + 8);
      if (sampleCount > 0) hasSamples = true;
    } else if (box.type === "stz2" && bodyStart + 12 <= bodyEnd) {
      const sampleCount = buf.readUInt32BE(bodyStart + 8);
      if (sampleCount > 0) hasSamples = true;
    } else if (box.type === "stts" && bodyStart + 8 <= bodyEnd) {
      const entryCount = buf.readUInt32BE(bodyStart + 4);
      if (entryCount > 0 && bodyStart + 16 <= bodyEnd) {
        const firstSampleCount = buf.readUInt32BE(bodyStart + 8);
        if (firstSampleCount > 0) hasSamples = true;
      }
    }
    offset = bodyEnd;
  }
  return { hasStsdEntry, hasSamples, malformed: false };
}

function inspectMp4Trak(buf: Buffer, start: number, end: number): Mp4TrackInspection {
  let isVideo = false;
  let hasStsdEntry = false;
  let hasSamples = false;
  let offset = start;
  while (offset < end) {
    const box = readMp4BoxHeader(buf, offset, end);
    if (!box) return { isVideo: false, hasStsdEntry: false, hasSamples: false, malformed: true };
    const bodyStart = offset + box.headerSize;
    const bodyEnd = offset + box.size;
    if (box.type === "mdia") {
      let mOff = bodyStart;
      while (mOff < bodyEnd) {
        const mBox = readMp4BoxHeader(buf, mOff, bodyEnd);
        if (!mBox) return { isVideo: false, hasStsdEntry: false, hasSamples: false, malformed: true };
        const mBody = mOff + mBox.headerSize;
        const mEnd = mOff + mBox.size;
        if (mBox.type === "hdlr" && mBody + 12 <= mEnd) {
          const handler = buf.toString("latin1", mBody + 8, mBody + 12);
          if (handler === "vide") isVideo = true;
        } else if (mBox.type === "minf") {
          let iOff = mBody;
          while (iOff < mEnd) {
            const iBox = readMp4BoxHeader(buf, iOff, mEnd);
            if (!iBox) return { isVideo: false, hasStsdEntry: false, hasSamples: false, malformed: true };
            if (iBox.type === "stbl") {
              const stbl = inspectMp4Stbl(buf, iOff + iBox.headerSize, iOff + iBox.size);
              if (stbl.malformed) return { isVideo: false, hasStsdEntry: false, hasSamples: false, malformed: true };
              hasStsdEntry = hasStsdEntry || stbl.hasStsdEntry;
              hasSamples = hasSamples || stbl.hasSamples;
            }
            iOff += iBox.size;
          }
        }
        mOff = mEnd;
      }
    }
    offset = bodyEnd;
  }
  return { isVideo, hasStsdEntry, hasSamples, malformed: false };
}

function validateMp4Container(buf: Buffer, opts: VideoValidationOptions): VideoContainerValidationResult {
  if (buf.byteLength < 12 || buf[4] !== 0x66 || buf[5] !== 0x74 || buf[6] !== 0x79 || buf[7] !== 0x70) {
    return { ok: false, reason: "不是有效的 MP4 容器文件" };
  }
  let offset = 0;
  let topLevelCount = 0;
  let hasFtyp = false;
  let hasMoov = false;
  let hasMvex = false;
  let hasMoof = false;
  let hasMdatPayload = false;
  let foundVideoTrack = false;
  let foundPlayableVideoTrack = false;

  while (offset < buf.byteLength) {
    const box = readMp4BoxHeader(buf, offset, buf.byteLength);
    if (!box) {
      return { ok: false, reason: "MP4 容器结构不完整或被截断，无法播放" };
    }
    topLevelCount += 1;
    const bodyStart = offset + box.headerSize;
    const bodyEnd = offset + box.size;

    if (box.type === "ftyp") {
      hasFtyp = true;
    } else if (box.type === "mdat") {
      if (box.size > box.headerSize) hasMdatPayload = true;
    } else if (box.type === "moof") {
      hasMoof = true;
    } else if (box.type === "moov") {
      hasMoov = true;
      let cOff = bodyStart;
      const tracks: Mp4TrackInspection[] = [];
      while (cOff < bodyEnd) {
        const child = readMp4BoxHeader(buf, cOff, bodyEnd);
        if (!child) {
          return { ok: false, reason: "MP4 moov 元数据不完整或已损坏" };
        }
        if (child.type === "mvex") {
          hasMvex = true;
        } else if (child.type === "trak") {
          const trak = inspectMp4Trak(buf, cOff + child.headerSize, cOff + child.size);
          if (trak.malformed) {
            return { ok: false, reason: "MP4 视频轨道表结构损坏" };
          }
          tracks.push(trak);
        }
        cOff += child.size;
      }
      for (const t of tracks) {
        if (t.isVideo) {
          foundVideoTrack = true;
          if (t.hasStsdEntry && (t.hasSamples || hasMvex)) {
            foundPlayableVideoTrack = true;
          }
        }
      }
    }
    offset = bodyEnd;
  }

  if (!hasFtyp) {
    return { ok: false, reason: "MP4 缺少 ftyp 头部" };
  }
  if (hasMoov) {
    if (!foundVideoTrack) {
      return { ok: false, reason: "MP4/M4A 文件不含视频轨（可能仅为音频），拒绝作为视频交付" };
    }
    if (!foundPlayableVideoTrack || (!hasMdatPayload && !hasMoof)) {
      return { ok: false, reason: "MP4 视频轨缺少有效帧样本或媒体数据（mdat），无法播放" };
    }
    return { ok: true, mimeType: "video/mp4" };
  }

  if (opts.requirePlayableTrack) {
    return { ok: false, reason: "MP4 缺少 moov 视频轨元数据与媒体数据，拒绝作为可播放视频交付" };
  }
  // Direct protocol-only harness fallback: permit only an exact, untrimmed single-ftyp sample.
  if (topLevelCount === 1 && offset === buf.byteLength) {
    return { ok: true, mimeType: "video/mp4" };
  }
  return { ok: false, reason: "MP4 缺少 moov 视频轨元数据，无法播放" };
}

function readEbmlId(buf: Buffer, pos: number, limit: number): { id: number; len: number } | null {
  if (pos >= limit) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let mask = 0x80;
  let len = 1;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 4 || pos + len > limit) return null;
  let id = 0;
  for (let i = 0; i < len; i += 1) {
    id = id * 256 + buf[pos + i]!;
  }
  return { id, len };
}

function readEbmlSize(buf: Buffer, pos: number, limit: number): { size: number | null; len: number } | null {
  if (pos >= limit) return null;
  const first = buf[pos]!;
  if (first === 0) return null;
  let mask = 0x80;
  let len = 1;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || pos + len > limit) return null;
  const firstData = first & (mask - 1);
  let allOnes = firstData === mask - 1;
  let size = firstData;
  for (let i = 1; i < len; i += 1) {
    const b = buf[pos + i]!;
    if (b !== 0xff) allOnes = false;
    size = size * 256 + b;
  }
  return { size: allOnes ? null : size, len };
}

function readEbmlElement(buf: Buffer, pos: number, limit: number): { id: number; bodyStart: number; bodyEnd: number; truncated: boolean } | null {
  const idInfo = readEbmlId(buf, pos, limit);
  if (!idInfo) return null;
  const sizeInfo = readEbmlSize(buf, pos + idInfo.len, limit);
  if (!sizeInfo) return null;
  const bodyStart = pos + idInfo.len + sizeInfo.len;
  if (sizeInfo.size === null) {
    return { id: idInfo.id, bodyStart, bodyEnd: limit, truncated: false };
  }
  const declaredEnd = bodyStart + sizeInfo.size;
  return {
    id: idInfo.id,
    bodyStart,
    bodyEnd: Math.min(declaredEnd, limit),
    truncated: declaredEnd > limit,
  };
}

function inspectWebmTracks(buf: Buffer, start: number, end: number): boolean {
  let pos = start;
  while (pos < end) {
    const el = readEbmlElement(buf, pos, end);
    if (!el || el.bodyEnd <= pos) break;
    if (el.id === 0xae) {
      let tPos = el.bodyStart;
      while (tPos < el.bodyEnd) {
        const sub = readEbmlElement(buf, tPos, el.bodyEnd);
        if (!sub || sub.bodyEnd <= tPos) break;
        if (sub.id === 0x83 && sub.bodyEnd > sub.bodyStart && sub.bodyEnd - sub.bodyStart <= 8) {
          let trackType = 0;
          for (let i = sub.bodyStart; i < sub.bodyEnd; i += 1) {
            trackType = trackType * 256 + buf[i]!;
          }
          if (trackType === 1) return true;
        }
        tPos = sub.bodyEnd;
      }
    }
    pos = el.bodyEnd;
  }
  return false;
}

function inspectWebmCluster(buf: Buffer, start: number, end: number): boolean {
  let pos = start;
  while (pos < end) {
    const el = readEbmlElement(buf, pos, end);
    if (!el || el.bodyEnd <= pos) break;
    if ((el.id === 0xa3 || el.id === 0xa0) && el.bodyEnd > el.bodyStart) {
      return true;
    }
    pos = el.bodyEnd;
  }
  return false;
}

function validateWebmContainer(buf: Buffer, opts: VideoValidationOptions): VideoContainerValidationResult {
  if (buf.byteLength < 12 || buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    return { ok: false, reason: "不是有效的 WebM 容器文件" };
  }
  const ebmlHeader = readEbmlElement(buf, 0, buf.byteLength);
  if (!ebmlHeader || ebmlHeader.id !== 0x1a45dfa3) {
    return { ok: false, reason: "WebM EBML 头部无效" };
  }
  if (ebmlHeader.truncated) {
    if (!opts.requirePlayableTrack && buf.byteLength <= 32) {
      return { ok: true, mimeType: "video/webm" };
    }
    return { ok: false, reason: "WebM 容器头部不完整或被截断" };
  }

  let hasSegment = false;
  let hasVideoTrack = false;
  let hasClusterData = false;
  let pos = ebmlHeader.bodyEnd;

  while (pos < buf.byteLength) {
    const top = readEbmlElement(buf, pos, buf.byteLength);
    if (!top || top.bodyEnd <= pos) {
      return { ok: false, reason: "WebM 容器顶层结构损坏" };
    }
    if (top.id === 0x18538067) {
      hasSegment = true;
      let sPos = top.bodyStart;
      while (sPos < top.bodyEnd) {
        const segEl = readEbmlElement(buf, sPos, top.bodyEnd);
        if (!segEl || segEl.bodyEnd <= sPos) break;
        if (segEl.id === 0x1654ae6b) {
          if (inspectWebmTracks(buf, segEl.bodyStart, segEl.bodyEnd)) hasVideoTrack = true;
        } else if (segEl.id === 0x1f43b675) {
          if (inspectWebmCluster(buf, segEl.bodyStart, segEl.bodyEnd)) hasClusterData = true;
        }
        sPos = segEl.bodyEnd;
      }
    }
    pos = top.bodyEnd;
  }

  if (hasSegment) {
    if (!hasVideoTrack) {
      return { ok: false, reason: "WebM 文件不含视频轨（TrackType=1），拒绝作为视频交付" };
    }
    if (!hasClusterData) {
      return { ok: false, reason: "WebM 文件缺少有效视频帧数据（Cluster），无法播放" };
    }
    return { ok: true, mimeType: "video/webm" };
  }

  if (opts.requirePlayableTrack) {
    return { ok: false, reason: "WebM 缺少 Segment 视频轨与帧数据，无法播放" };
  }
  if (ebmlHeader.bodyEnd === buf.byteLength) {
    return { ok: true, mimeType: "video/webm" };
  }
  return { ok: false, reason: "WebM 容器不完整，无法播放" };
}

/** Validates that a binary payload is a structurally sound MP4 or WebM video container. */
export function validateVideoContainer(
  bytes: Uint8Array,
  opts: VideoValidationOptions = {},
): VideoContainerValidationResult {
  if (bytes.byteLength < 12) {
    return { ok: false, reason: "上游返回内容体积过小，不是有效的 MP4/WebM 视频文件" };
  }
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    return validateMp4Container(buf, opts);
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return validateWebmContainer(buf, opts);
  }
  return { ok: false, reason: "上游返回内容不是有效的 MP4/WebM 视频文件（可能是错误页或损坏流）" };
}

export function sniffVerifiedVideoMime(
  bytes: Uint8Array,
  opts: VideoValidationOptions = {},
): "video/mp4" | "video/webm" | null {
  const res = validateVideoContainer(bytes, opts);
  return res.ok ? res.mimeType : null;
}

function sniffRasterImageMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  return null;
}

/** Ensures a referenced firstFrame/lastFrame asset is a real raster image before dispatching any POST. */
export function assertValidVideoKeyframeAsset(
  asset: { record: AssistantMediaAssetRecord; bytes: Uint8Array },
  roleLabel: string,
): void {
  const mime = String(asset.record.mimeType ?? "").split(";")[0]!.trim().toLowerCase();
  if (asset.record.kind === "video" || asset.record.kind === "audio" || !RASTER_IMAGE_MIMES.has(mime)) {
    throw new Error(`${roleLabel}必须是 PNG/JPEG/WebP/GIF 图片资产，当前类型为 ${asset.record.kind}/${mime || "unknown"}`);
  }
  if (!sniffRasterImageMime(asset.bytes)) {
    throw new Error(`${roleLabel}内容不是有效的图片二进制数据，已拒绝提交`);
  }
}
