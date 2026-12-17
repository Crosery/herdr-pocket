/**
 * Pure-Node visual grounding primitives for pixel-level Set-of-Mark landmarks
 * and quantized RGB555 visual evidence verification.
 *
 * Zero external native dependencies: uses only Node built-in `node:crypto` and `node:zlib`.
 */
import { createHash } from "node:crypto";
import { deflateSync, inflateSync } from "node:zlib";

// ---------------------------------------------------------------------------
// Centralized Constants (no scattered magic numbers)
// ---------------------------------------------------------------------------

/** Standard 8-byte PNG file signature. */
const PNG_SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const PNG_BIT_DEPTH_8 = 8;
const PNG_COLOR_GRAYSCALE = 0;
const PNG_COLOR_RGB = 2;
const PNG_COLOR_INDEXED = 3;
const PNG_COLOR_GRAYSCALE_ALPHA = 4;
const PNG_COLOR_RGBA = 6;
const PNG_FILTER_NONE = 0;
const PNG_FILTER_SUB = 1;
const PNG_FILTER_UP = 2;
const PNG_FILTER_AVERAGE = 3;
const PNG_FILTER_PAETH = 4;
const PNG_BYTES_PER_RGBA = 4;
const PNG_CHUNK_HEADER_BYTES = 8;
const PNG_CHUNK_CRC_BYTES = 4;
const PNG_IHDR_DATA_BYTES = 13;
const CRC32_POLY_REVERSED = 0xedb88320;
const CRC32_TABLE_SIZE = 256;
const BYTE_MASK = 0xff;
const FULL_ALPHA = 255;

/** Row-scanline contrast-edge thresholds for UI button/label landmark detection. */
export const EDGE_GREEN_DELTA = 14;
export const EDGE_RED_DELTA = 16;
export const EDGE_BLUE_DELTA = 16;

/** Physical pixel width above which captures are treated as Retina 2x for landmark box bounds. */
const RETINA_LANDMARK_WIDTH_THRESHOLD_PX = 1600;
const RETINA_LANDMARK_SCALE = 2;

/** Geometric and density bounds for contrast-edge Set-of-Mark landmark candidates. */
export const LANDMARK_MIN_WIDTH_PX = 14;
export const LANDMARK_MAX_WIDTH_PX = 240;
export const LANDMARK_MIN_HEIGHT_PX = 7;
export const LANDMARK_MAX_HEIGHT_PX = 36;
export const LANDMARK_MIN_ASPECT_RATIO = 1.25;
export const LANDMARK_MIN_TOP_PX = 20;
export const LANDMARK_MIN_COUNT = 2;
export const LANDMARK_MAX_COUNT = 80;
/** Horizontal and vertical scanline merge gaps bridging glyph strokes within one control. */
const LANDMARK_MERGE_GAP_X_PX = 8;
const LANDMARK_MERGE_GAP_Y_PX = 2;
/** Overlap threshold for deduplicating nested landmark boxes. */
const LANDMARK_IOU_DEDUP_THRESHOLD = 0.7;
/** Row grouping bucket height for stable top-to-bottom, left-to-right tag numbering. */
const LANDMARK_ROW_SORT_BUCKET_PX = 12;

/** Normalized coordinate scale (0..1000) independent of viewport/DPR resolution. */
export const NORMALIZED_COORD_MAX = 1000;

/** 2-digit magenta badge & outer outline geometry for Set-of-Mark overlays. */
export const BADGE_WIDTH_PX = 26;
export const BADGE_HEIGHT_PX = 18;
const BADGE_GLYPH_WIDTH = 5;
const BADGE_GLYPH_HEIGHT = 7;
const BADGE_GLYPH_SCALE = 2;
const BADGE_DIGIT_GAP_PX = 2;
/** Outer outline offset keeps 1px outline strictly 2px outside target pixels so target stays untouched. */
export const OUTLINE_OFFSET_PX = 2;
const BADGE_GAP_ABOVE_OUTLINE_PX = 1;
const BADGE_BG_RGBA: readonly [number, number, number, number] = [214, 24, 152, 255];
const BADGE_FG_RGBA: readonly [number, number, number, number] = [255, 255, 255, 255];
const OUTLINE_RGBA: readonly [number, number, number, number] = [214, 24, 152, 255];

/** RGB555 visual evidence thumbnail caps & comparison thresholds. */
export const EVIDENCE_MAX_WIDTH = 768;
export const EVIDENCE_MAX_HEIGHT = 512;
const RGB555_SHIFT_RIGHT = 3;
const RGB555_CHANNEL_MASK = 0x1f;
const RGB555_CHANNEL_MAX = 31;
/** Exclude outer 8% frame margin so OS clocks, scrollbars, and status chrome do not cause false diffs. */
export const VISUAL_BORDER_EXCLUSION_RATIO = 0.08;
/** 4x4 spatial bin grid for macro body-change spread evaluation. */
export const VISUAL_SPATIAL_GRID_DIM = 4;
/** Minimum changed spatial bins (out of 16) required to classify a frame delta as `bodyChanged`. */
export const VISUAL_MIN_BODY_CHANGED_BINS = 4;
/** Per-channel 5-bit RGB555 delta threshold (~24/255) that filters lossy subpixel jitter. */
const VISUAL_PIXEL_5BIT_DELTA = 3;
/** Per-bin changed pixel ratio required to count a spatial bin as changed. */
const VISUAL_BIN_CHANGED_RATIO_THRESHOLD = 0.015;
/** Overall interior changed ratio threshold for `changed`. */
const VISUAL_OVERALL_CHANGED_RATIO_THRESHOLD = 0.002;
/** Half-width of local patch (33x33 px) around a click point in evidence coordinates. */
const TARGET_PATCH_HALF_RADIUS_PX = 16;
/** Maximum mean normalized L1 RGB555 drift allowed before rejecting a stale target click point. */
export const TARGET_DRIFT_DELTA = 0.25;
/** Fraction of target patch pixels changed required to classify `targetChanged`. */
const TARGET_CHANGED_RATIO_THRESHOLD = 0.08;
/** Minimum horizontal and vertical contrast edges inside target patch to reject blank/obscured surfaces. */
export const MIN_TARGET_PATCH_EDGES = 4;
/** 5-bit channel contrast threshold for target-patch texture edge verification. */
const TARGET_PATCH_EDGE_5BIT_DELTA = 2;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
  edges: number;
}

export interface VisualTag {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
}

export interface DetectLandmarkOptions {
  minWidth?: number;
  maxWidth?: number;
  minHeight?: number;
  maxHeight?: number;
  minAspectRatio?: number;
  minTop?: number;
  minCount?: number;
  maxCount?: number;
  greenDelta?: number;
  redDelta?: number;
  blueDelta?: number;
}

export interface VisualEvidence {
  width: number;
  height: number;
  origWidth: number;
  origHeight: number;
  pixels: Uint16Array;
  digest: string;
}

export interface TargetPatchInspection {
  valid: boolean;
  drifted: boolean;
  hasTexture: boolean;
  distance: number;
  hEdges: number;
  vEdges: number;
  patchChangedRatio: number;
}

export interface VisualDiffSummary {
  changed: boolean;
  relevant: boolean;
  bodyChanged: boolean;
  targetChanged: boolean;
  changedRatio: number;
  digest: string;
  baselineDigest?: string;
}

export interface RenderedLandmarkImage {
  rgba: Uint8Array;
  pngBuffer: Buffer;
  pngBase64: string;
}

// ---------------------------------------------------------------------------
// Pure-JS PNG Codec (zero native deps, Node built-in zlib only)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(CRC32_TABLE_SIZE);
  for (let i = 0; i < CRC32_TABLE_SIZE; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? CRC32_POLY_REVERSED ^ (c >>> 1) : c >>> 1;
    }
    tbl[i] = c >>> 0;
  }
  return tbl;
})();

function crc32(parts: readonly Uint8Array[]): number {
  let c = 0xffffffff;
  for (const buf of parts) {
    for (let i = 0; i < buf.length; i += 1) {
      c = CRC32_TABLE[(c ^ buf[i]!) & BYTE_MASK]! ^ (c >>> 8);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.byteLength, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32([typeBuf, data]), 0);
  return Buffer.concat([lenBuf, typeBuf, Buffer.from(data.buffer, data.byteOffset, data.byteLength), crcBuf]);
}

/**
 * Decodes a standard 8-bit PNG buffer (Grayscale, RGB, Indexed/PLTE, Grayscale+Alpha, or RGBA)
 * into a contiguous RGBA `Uint8Array` using Node's built-in `zlib.inflateSync`.
 */
export function decodePngToRgba(pngBuf: Buffer): { rgba: Uint8Array; width: number; height: number } {
  if (!Buffer.isBuffer(pngBuf) || pngBuf.length < PNG_SIGNATURE.length + PNG_CHUNK_HEADER_BYTES + PNG_IHDR_DATA_BYTES + PNG_CHUNK_CRC_BYTES) {
    throw new Error("Invalid PNG buffer: too short");
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (pngBuf[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Invalid PNG signature");
    }
  }

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatChunks: Uint8Array[] = [];

  let offset = PNG_SIGNATURE.length;
  while (offset + PNG_CHUNK_HEADER_BYTES + PNG_CHUNK_CRC_BYTES <= pngBuf.length) {
    const length = pngBuf.readUInt32BE(offset);
    const type = pngBuf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + PNG_CHUNK_HEADER_BYTES;
    const dataEnd = dataStart + length;
    if (dataEnd + PNG_CHUNK_CRC_BYTES > pngBuf.length) {
      throw new Error(`Truncated PNG chunk: ${type}`);
    }
    const chunkData = pngBuf.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      if (length < PNG_IHDR_DATA_BYTES) throw new Error("Invalid PNG IHDR chunk");
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8]!;
      colorType = chunkData[9]!;
      interlace = chunkData[12]!;
    } else if (type === "PLTE") {
      palette = chunkData;
    } else if (type === "tRNS") {
      trns = chunkData;
    } else if (type === "IDAT") {
      idatChunks.push(chunkData);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + PNG_CHUNK_CRC_BYTES;
  }

  if (width <= 0 || height <= 0) throw new Error("Invalid PNG dimensions");
  if (bitDepth !== PNG_BIT_DEPTH_8) {
    throw new Error(`Unsupported PNG bit depth: ${bitDepth} (only 8-bit PNGs are supported)`);
  }
  if (interlace !== 0) {
    throw new Error("Unsupported interlaced PNG");
  }

  let bytesPerPixel: number;
  switch (colorType) {
    case PNG_COLOR_GRAYSCALE:
      bytesPerPixel = 1;
      break;
    case PNG_COLOR_RGB:
      bytesPerPixel = 3;
      break;
    case PNG_COLOR_INDEXED:
      bytesPerPixel = 1;
      if (!palette) throw new Error("Indexed PNG missing PLTE chunk");
      break;
    case PNG_COLOR_GRAYSCALE_ALPHA:
      bytesPerPixel = 2;
      break;
    case PNG_COLOR_RGBA:
      bytesPerPixel = 4;
      break;
    default:
      throw new Error(`Unsupported PNG color type: ${colorType}`);
  }

  const inflated = inflateSync(Buffer.concat(idatChunks));
  const rowBytes = width * bytesPerPixel;
  const expectedBytes = height * (rowBytes + 1);
  if (inflated.length < expectedBytes) {
    throw new Error(`PNG image data truncated: expected ${expectedBytes} bytes, got ${inflated.length}`);
  }

  const unfiltered = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y += 1) {
    const srcRowStart = y * (rowBytes + 1);
    const filterType = inflated[srcRowStart]!;
    const dstRowStart = y * rowBytes;
    const prevRowStart = (y - 1) * rowBytes;

    for (let i = 0; i < rowBytes; i += 1) {
      const raw = inflated[srcRowStart + 1 + i]!;
      const left = i >= bytesPerPixel ? unfiltered[dstRowStart + i - bytesPerPixel]! : 0;
      const up = y > 0 ? unfiltered[prevRowStart + i]! : 0;
      const upLeft = y > 0 && i >= bytesPerPixel ? unfiltered[prevRowStart + i - bytesPerPixel]! : 0;

      let recon: number;
      if (filterType === PNG_FILTER_NONE) {
        recon = raw;
      } else if (filterType === PNG_FILTER_SUB) {
        recon = (raw + left) & BYTE_MASK;
      } else if (filterType === PNG_FILTER_UP) {
        recon = (raw + up) & BYTE_MASK;
      } else if (filterType === PNG_FILTER_AVERAGE) {
        recon = (raw + ((left + up) >>> 1)) & BYTE_MASK;
      } else if (filterType === PNG_FILTER_PAETH) {
        recon = (raw + paethPredictor(left, up, upLeft)) & BYTE_MASK;
      } else {
        throw new Error(`Unsupported PNG filter type: ${filterType}`);
      }
      unfiltered[dstRowStart + i] = recon;
    }
  }

  if (colorType === PNG_COLOR_RGBA) {
    return { rgba: unfiltered, width, height };
  }

  const rgba = new Uint8Array(width * height * PNG_BYTES_PER_RGBA);
  const pixelCount = width * height;
  if (colorType === PNG_COLOR_RGB) {
    for (let p = 0; p < pixelCount; p += 1) {
      const si = p * 3;
      const di = p * 4;
      rgba[di] = unfiltered[si]!;
      rgba[di + 1] = unfiltered[si + 1]!;
      rgba[di + 2] = unfiltered[si + 2]!;
      rgba[di + 3] = FULL_ALPHA;
    }
  } else if (colorType === PNG_COLOR_GRAYSCALE) {
    for (let p = 0; p < pixelCount; p += 1) {
      const v = unfiltered[p]!;
      const di = p * 4;
      rgba[di] = v;
      rgba[di + 1] = v;
      rgba[di + 2] = v;
      rgba[di + 3] = FULL_ALPHA;
    }
  } else if (colorType === PNG_COLOR_GRAYSCALE_ALPHA) {
    for (let p = 0; p < pixelCount; p += 1) {
      const v = unfiltered[p * 2]!;
      const a = unfiltered[p * 2 + 1]!;
      const di = p * 4;
      rgba[di] = v;
      rgba[di + 1] = v;
      rgba[di + 2] = v;
      rgba[di + 3] = a;
    }
  } else if (colorType === PNG_COLOR_INDEXED && palette) {
    for (let p = 0; p < pixelCount; p += 1) {
      const idx = unfiltered[p]!;
      const pi = idx * 3;
      const di = p * 4;
      rgba[di] = palette[pi] ?? 0;
      rgba[di + 1] = palette[pi + 1] ?? 0;
      rgba[di + 2] = palette[pi + 2] ?? 0;
      rgba[di + 3] = trns && idx < trns.length ? trns[idx]! : FULL_ALPHA;
    }
  }
  return { rgba, width, height };
}

/**
 * Encodes an RGBA `Uint8Array` into a standard 8-bit RGBA PNG buffer using `zlib.deflateSync`.
 */
export function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Buffer {
  if (width <= 0 || height <= 0 || rgba.length < width * height * PNG_BYTES_PER_RGBA) {
    throw new Error("Invalid RGBA buffer or dimensions for PNG encoding");
  }
  const ihdr = Buffer.alloc(PNG_IHDR_DATA_BYTES);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = PNG_BIT_DEPTH_8;
  ihdr[9] = PNG_COLOR_RGBA;
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // standard filter method
  ihdr[12] = 0; // non-interlaced

  const rowBytes = width * PNG_BYTES_PER_RGBA;
  const raw = Buffer.alloc(height * (rowBytes + 1));
  for (let y = 0; y < height; y += 1) {
    const dstStart = y * (rowBytes + 1);
    raw[dstStart] = PNG_FILTER_NONE;
    const srcStart = y * rowBytes;
    raw.set(rgba.subarray(srcStart, srcStart + rowBytes), dstStart + 1);
  }
  const compressed = deflateSync(raw);

  return Buffer.concat([
    Buffer.from(PNG_SIGNATURE),
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", new Uint8Array(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Contrast-Edge Set-of-Mark Landmark Detection
// ---------------------------------------------------------------------------

interface EdgeCluster {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  edges: number;
  lastRow: number;
}

function boxIoU(a: PixelBox, b: PixelBox): number {
  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(a.x + a.width, b.x + b.width);
  const iy1 = Math.min(a.y + a.height, b.y + b.height);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * Detects clickable UI/canvas control landmarks via row-scanline contrast-edge clustering
 * (`|ΔG| >= EDGE_GREEN_DELTA || |ΔR| >= EDGE_RED_DELTA`), returning normalized `0..1000`
 * `VisualTag[]` plus their corresponding pixel boxes.
 */
export function detectContrastLandmarks(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts: DetectLandmarkOptions = {},
): { tags: VisualTag[]; boxes: PixelBox[] } {
  if (width <= 2 || height <= 2 || rgba.length < width * height * PNG_BYTES_PER_RGBA) {
    return { tags: [], boxes: [] };
  }

  const scale = width > RETINA_LANDMARK_WIDTH_THRESHOLD_PX ? RETINA_LANDMARK_SCALE : 1;
  const minWidth = opts.minWidth ?? LANDMARK_MIN_WIDTH_PX;
  const maxWidth = opts.maxWidth ?? LANDMARK_MAX_WIDTH_PX * scale;
  const minHeight = opts.minHeight ?? LANDMARK_MIN_HEIGHT_PX;
  const maxHeight = opts.maxHeight ?? LANDMARK_MAX_HEIGHT_PX * scale;
  const minAspect = opts.minAspectRatio ?? LANDMARK_MIN_ASPECT_RATIO;
  const minTop = Math.max(1, opts.minTop ?? LANDMARK_MIN_TOP_PX * scale);
  const minCount = opts.minCount ?? LANDMARK_MIN_COUNT;
  const maxCount = opts.maxCount ?? LANDMARK_MAX_COUNT;
  const greenDelta = opts.greenDelta ?? EDGE_GREEN_DELTA;
  const redDelta = opts.redDelta ?? EDGE_RED_DELTA;
  const blueDelta = opts.blueDelta ?? EDGE_BLUE_DELTA;
  const mergeGapX = LANDMARK_MERGE_GAP_X_PX * scale;
  const mergeGapY = LANDMARK_MERGE_GAP_Y_PX * scale;
  const rowSortBucket = LANDMARK_ROW_SORT_BUCKET_PX * scale;

  const activeClusters: EdgeCluster[] = [];
  const finishedClusters: EdgeCluster[] = [];
  const rowStride = width * PNG_BYTES_PER_RGBA;

  for (let y = minTop; y < height; y += 1) {
    const rowOff = y * rowStride;
    const prevRowOff = (y - 1) * rowStride;

    // Retire clusters too far above current scanline.
    for (let cIdx = activeClusters.length - 1; cIdx >= 0; cIdx -= 1) {
      if (y - activeClusters[cIdx]!.lastRow > mergeGapY) {
        finishedClusters.push(activeClusters[cIdx]!);
        activeClusters.splice(cIdx, 1);
      }
    }

    // Extract horizontal contrast-edge runs on this scanline.
    let runStart = -1;
    let runEnd = -1;
    let runEdges = 0;

    const commitRun = (x1: number, x2: number, edges: number) => {
      const matchingIndices: number[] = [];
      for (let i = 0; i < activeClusters.length; i += 1) {
        const cl = activeClusters[i]!;
        if (x1 <= cl.maxX + mergeGapX && x2 >= cl.minX - mergeGapX) {
          matchingIndices.push(i);
        }
      }
      if (matchingIndices.length === 0) {
        activeClusters.push({ minX: x1, minY: y, maxX: x2, maxY: y, edges, lastRow: y });
        return;
      }
      const primary = activeClusters[matchingIndices[0]!]!;
      primary.minX = Math.min(primary.minX, x1);
      primary.maxX = Math.max(primary.maxX, x2);
      primary.maxY = y;
      primary.lastRow = y;
      primary.edges += edges;
      // Merge any additional overlapping clusters into primary (from right to left so indices stay valid).
      for (let k = matchingIndices.length - 1; k >= 1; k -= 1) {
        const other = activeClusters[matchingIndices[k]!]!;
        primary.minX = Math.min(primary.minX, other.minX);
        primary.minY = Math.min(primary.minY, other.minY);
        primary.maxX = Math.max(primary.maxX, other.maxX);
        primary.maxY = Math.max(primary.maxY, other.maxY);
        primary.edges += other.edges;
        activeClusters.splice(matchingIndices[k]!, 1);
      }
    };

    for (let x = 1; x < width; x += 1) {
      const idx = rowOff + x * PNG_BYTES_PER_RGBA;
      const leftIdx = idx - PNG_BYTES_PER_RGBA;
      const upIdx = prevRowOff + x * PNG_BYTES_PER_RGBA;

      const r = rgba[idx]!;
      const g = rgba[idx + 1]!;
      const b = rgba[idx + 2]!;
      const drH = Math.abs(r - rgba[leftIdx]!);
      const dgH = Math.abs(g - rgba[leftIdx + 1]!);
      const dbH = Math.abs(b - rgba[leftIdx + 2]!);
      const drV = Math.abs(r - rgba[upIdx]!);
      const dgV = Math.abs(g - rgba[upIdx + 1]!);
      const dbV = Math.abs(b - rgba[upIdx + 2]!);

      const isEdge =
        dgH >= greenDelta ||
        drH >= redDelta ||
        dbH >= blueDelta ||
        dgV >= greenDelta ||
        drV >= redDelta ||
        dbV >= blueDelta;
      if (isEdge) {
        if (runStart < 0) {
          runStart = x;
          runEnd = x;
          runEdges = 1;
        } else if (x - runEnd <= mergeGapX) {
          runEnd = x;
          runEdges += 1;
        } else {
          commitRun(runStart, runEnd, runEdges);
          runStart = x;
          runEnd = x;
          runEdges = 1;
        }
      }
    }
    if (runStart >= 0) {
      commitRun(runStart, runEnd, runEdges);
    }
  }

  for (const cl of activeClusters) {
    finishedClusters.push(cl);
  }

  // Filter candidate bounding boxes against landmark geometry & edge-density criteria.
  const rawBoxes: PixelBox[] = [];
  for (const cl of finishedClusters) {
    const bw = cl.maxX - cl.minX + 1;
    const bh = cl.maxY - cl.minY + 1;
    if (cl.minY < minTop) continue;
    if (bw < minWidth || bw > maxWidth) continue;
    if (bh < minHeight || bh > maxHeight) continue;
    if (bw <= minAspect * bh) continue;
    if (cl.edges < bw) continue;
    rawBoxes.push({ x: cl.minX, y: cl.minY, width: bw, height: bh, edges: cl.edges });
  }

  // Deduplicate heavily overlapping boxes keeping the higher-edge candidate.
  rawBoxes.sort((a, b) => b.edges - a.edges);
  const deduped: PixelBox[] = [];
  for (const cand of rawBoxes) {
    if (deduped.some((kept) => boxIoU(kept, cand) >= LANDMARK_IOU_DEDUP_THRESHOLD)) {
      continue;
    }
    deduped.push(cand);
  }

  if (deduped.length < minCount) {
    return { tags: [], boxes: [] };
  }

  // Sort in stable reading order (top-to-bottom row buckets, left-to-right within row).
  deduped.sort((a, b) => {
    const rowA = Math.floor(a.y / rowSortBucket);
    const rowB = Math.floor(b.y / rowSortBucket);
    if (rowA !== rowB) return rowA - rowB;
    if (a.x !== b.x) return a.x - b.x;
    return a.y - b.y;
  });

  const limitedBoxes = deduped.slice(0, maxCount);
  const tags: VisualTag[] = limitedBoxes.map((b, idx) => {
    const cxPx = b.x + b.width / 2;
    const cyPx = b.y + b.height / 2;
    return {
      id: idx + 1,
      x: Math.max(0, Math.min(NORMALIZED_COORD_MAX, Math.round((b.x / width) * NORMALIZED_COORD_MAX))),
      y: Math.max(0, Math.min(NORMALIZED_COORD_MAX, Math.round((b.y / height) * NORMALIZED_COORD_MAX))),
      width: Math.max(1, Math.min(NORMALIZED_COORD_MAX, Math.round((b.width / width) * NORMALIZED_COORD_MAX))),
      height: Math.max(1, Math.min(NORMALIZED_COORD_MAX, Math.round((b.height / height) * NORMALIZED_COORD_MAX))),
      cx: Math.max(0, Math.min(NORMALIZED_COORD_MAX, Math.round((cxPx / width) * NORMALIZED_COORD_MAX))),
      cy: Math.max(0, Math.min(NORMALIZED_COORD_MAX, Math.round((cyPx / height) * NORMALIZED_COORD_MAX))),
    };
  });

  return { tags, boxes: limitedBoxes };
}

// ---------------------------------------------------------------------------
// Pure 5x7 Bitmap Font Renderer + Set-of-Mark Overlay
// ---------------------------------------------------------------------------

/** 5x7 bitmap font rows for digits '0'..'9' (each row uses lowest 5 bits, MSB on left). */
const DIGIT_5X7_FONT: ReadonlyArray<readonly number[]> = [
  [0b01110, 0b10001, 0b10011, 0b10101, 0b11001, 0b10001, 0b01110], // 0
  [0b00100, 0b01100, 0b00100, 0b00100, 0b00100, 0b00100, 0b01110], // 1
  [0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111], // 2
  [0b11110, 0b00001, 0b00001, 0b01110, 0b00001, 0b00001, 0b11110], // 3
  [0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010], // 4
  [0b11111, 0b10000, 0b11110, 0b00001, 0b00001, 0b10001, 0b01110], // 5
  [0b00110, 0b01000, 0b10000, 0b11110, 0b10001, 0b10001, 0b01110], // 6
  [0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000], // 7
  [0b01110, 0b10001, 0b10001, 0b01110, 0b10001, 0b10001, 0b01110], // 8
  [0b01110, 0b10001, 0b10001, 0b01111, 0b00001, 0b00010, 0b01100], // 9
];

function setPixel(
  buf: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  color: readonly [number, number, number, number],
): void {
  if (x < 0 || y < 0 || x >= width || y >= height) return;
  const idx = (y * width + x) * PNG_BYTES_PER_RGBA;
  buf[idx] = color[0];
  buf[idx + 1] = color[1];
  buf[idx + 2] = color[2];
  buf[idx + 3] = color[3];
}

function fillRect(
  buf: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  color: readonly [number, number, number, number],
): void {
  const sx = Math.max(0, x0);
  const sy = Math.max(0, y0);
  const ex = Math.min(width, x0 + w);
  const ey = Math.min(height, y0 + h);
  for (let y = sy; y < ey; y += 1) {
    for (let x = sx; x < ex; x += 1) {
      setPixel(buf, width, height, x, y, color);
    }
  }
}

function drawOuterOutline(
  buf: Uint8Array,
  width: number,
  height: number,
  boxX: number,
  boxY: number,
  boxW: number,
  boxH: number,
  color: readonly [number, number, number, number],
): void {
  // Positioned strictly OUTLINE_OFFSET_PX outside the target rect so zero interior target pixels change.
  const left = boxX - OUTLINE_OFFSET_PX;
  const top = boxY - OUTLINE_OFFSET_PX;
  const right = boxX + boxW - 1 + OUTLINE_OFFSET_PX;
  const bottom = boxY + boxH - 1 + OUTLINE_OFFSET_PX;

  for (let x = left; x <= right; x += 1) {
    setPixel(buf, width, height, x, top, color);
    setPixel(buf, width, height, x, bottom, color);
  }
  for (let y = top; y <= bottom; y += 1) {
    setPixel(buf, width, height, left, y, color);
    setPixel(buf, width, height, right, y, color);
  }
}

function drawDigit5x7Scaled(
  buf: Uint8Array,
  width: number,
  height: number,
  digit: number,
  originX: number,
  originY: number,
  color: readonly [number, number, number, number],
): void {
  const glyph = DIGIT_5X7_FONT[digit];
  if (!glyph) return;
  for (let row = 0; row < BADGE_GLYPH_HEIGHT; row += 1) {
    const bits = glyph[row]!;
    for (let col = 0; col < BADGE_GLYPH_WIDTH; col += 1) {
      if ((bits & (1 << (BADGE_GLYPH_WIDTH - 1 - col))) !== 0) {
        fillRect(
          buf,
          width,
          height,
          originX + col * BADGE_GLYPH_SCALE,
          originY + row * BADGE_GLYPH_SCALE,
          BADGE_GLYPH_SCALE,
          BADGE_GLYPH_SCALE,
          color,
        );
      }
    }
  }
}

/**
 * Renders 2-digit magenta Set-of-Mark ID badges (`26x18px`) above each landmark and an optional
 * 1px outer outline (`2px` outside target bounds so target pixels remain completely untouched),
 * returning the annotated RGBA buffer and base64-encoded PNG.
 */
export function renderLandmarkTagsOnRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  tags: readonly VisualTag[],
  opts: { outline?: boolean; boxes?: readonly PixelBox[] } = {},
): RenderedLandmarkImage {
  const out = new Uint8Array(rgba);
  const drawOutline = opts.outline !== false;

  for (let i = 0; i < tags.length; i += 1) {
    const tag = tags[i]!;
    const pxBox = opts.boxes?.[i];
    const bx = pxBox ? pxBox.x : Math.round((tag.x / NORMALIZED_COORD_MAX) * width);
    const by = pxBox ? pxBox.y : Math.round((tag.y / NORMALIZED_COORD_MAX) * height);
    const bw = pxBox ? pxBox.width : Math.max(1, Math.round((tag.width / NORMALIZED_COORD_MAX) * width));
    const bh = pxBox ? pxBox.height : Math.max(1, Math.round((tag.height / NORMALIZED_COORD_MAX) * height));

    if (drawOutline) {
      drawOuterOutline(out, width, height, bx, by, bw, bh, OUTLINE_RGBA);
    }

    // Center badge horizontally over target; prefer strictly above outer outline so target pixels stay untouched.
    const centerX = bx + Math.floor(bw / 2);
    const badgeX = Math.max(0, Math.min(width - BADGE_WIDTH_PX, centerX - Math.floor(BADGE_WIDTH_PX / 2)));
    const aboveY = by - OUTLINE_OFFSET_PX - BADGE_GAP_ABOVE_OUTLINE_PX - BADGE_HEIGHT_PX;
    const belowY = by + bh + OUTLINE_OFFSET_PX + BADGE_GAP_ABOVE_OUTLINE_PX;
    const badgeY =
      aboveY >= 0
        ? aboveY
        : belowY + BADGE_HEIGHT_PX <= height
          ? belowY
          : Math.max(0, Math.min(height - BADGE_HEIGHT_PX, aboveY));

    fillRect(out, width, height, badgeX, badgeY, BADGE_WIDTH_PX, BADGE_HEIGHT_PX, BADGE_BG_RGBA);

    const clampedId = Math.max(0, Math.min(99, Math.floor(tag.id)));
    const tens = Math.floor(clampedId / 10);
    const ones = clampedId % 10;
    const scaledW = BADGE_GLYPH_WIDTH * BADGE_GLYPH_SCALE;
    const scaledH = BADGE_GLYPH_HEIGHT * BADGE_GLYPH_SCALE;
    const totalDigitsW = scaledW * 2 + BADGE_DIGIT_GAP_PX;
    const startX = badgeX + Math.floor((BADGE_WIDTH_PX - totalDigitsW) / 2);
    const startY = badgeY + Math.floor((BADGE_HEIGHT_PX - scaledH) / 2);

    drawDigit5x7Scaled(out, width, height, tens, startX, startY, BADGE_FG_RGBA);
    drawDigit5x7Scaled(out, width, height, ones, startX + scaledW + BADGE_DIGIT_GAP_PX, startY, BADGE_FG_RGBA);
  }

  const pngBuffer = encodeRgbaToPng(out, width, height);
  return {
    rgba: out,
    pngBuffer,
    pngBase64: pngBuffer.toString("base64"),
  };
}

// ---------------------------------------------------------------------------
// Quantized RGB555 Visual Evidence & Structural Diff
// ---------------------------------------------------------------------------

function packRgb555(r: number, g: number, b: number): number {
  return ((r >>> RGB555_SHIFT_RIGHT) << 10) | ((g >>> RGB555_SHIFT_RIGHT) << 5) | (b >>> RGB555_SHIFT_RIGHT);
}

function rgb555Diffs(a: number, b: number): { dr: number; dg: number; db: number } {
  const ar = (a >>> 10) & RGB555_CHANNEL_MASK;
  const ag = (a >>> 5) & RGB555_CHANNEL_MASK;
  const ab = a & RGB555_CHANNEL_MASK;
  const br = (b >>> 10) & RGB555_CHANNEL_MASK;
  const bg = (b >>> 5) & RGB555_CHANNEL_MASK;
  const bb = b & RGB555_CHANNEL_MASK;
  return {
    dr: Math.abs(ar - br),
    dg: Math.abs(ag - bg),
    db: Math.abs(ab - bb),
  };
}

function rgb555PixelChanged(a: number, b: number): boolean {
  if (a === b) return false;
  const { dr, dg, db } = rgb555Diffs(a, b);
  return dr >= VISUAL_PIXEL_5BIT_DELTA || dg >= VISUAL_PIXEL_5BIT_DELTA || db >= VISUAL_PIXEL_5BIT_DELTA;
}

/**
 * Downscales an RGBA frame to at most `768x512`, quantizes pixels into a compact `Uint16Array`
 * RGB555 buffer, and computes a deterministic SHA-256 hex digest.
 */
export function buildVisualEvidence(rgba: Uint8Array, width: number, height: number): VisualEvidence {
  if (width <= 0 || height <= 0 || rgba.length < width * height * PNG_BYTES_PER_RGBA) {
    throw new Error("Invalid RGBA buffer for visual evidence");
  }
  const scale = Math.min(1, EVIDENCE_MAX_WIDTH / width, EVIDENCE_MAX_HEIGHT / height);
  const evW = Math.max(1, Math.round(width * scale));
  const evH = Math.max(1, Math.round(height * scale));
  const pixels = new Uint16Array(evW * evH);

  for (let y = 0; y < evH; y += 1) {
    const srcY = Math.min(height - 1, Math.floor(((y + 0.5) * height) / evH));
    const srcRow = srcY * width * PNG_BYTES_PER_RGBA;
    const dstRow = y * evW;
    for (let x = 0; x < evW; x += 1) {
      const srcX = Math.min(width - 1, Math.floor(((x + 0.5) * width) / evW));
      const si = srcRow + srcX * PNG_BYTES_PER_RGBA;
      pixels[dstRow + x] = packRgb555(rgba[si]!, rgba[si + 1]!, rgba[si + 2]!);
    }
  }

  // Deterministic little-endian digest including dimensions + quantized RGB555 bytes.
  const leBuf = Buffer.alloc(8 + pixels.length * 2);
  leBuf.writeUInt32LE(evW, 0);
  leBuf.writeUInt32LE(evH, 4);
  for (let i = 0; i < pixels.length; i += 1) {
    leBuf.writeUInt16LE(pixels[i]!, 8 + i * 2);
  }
  const digest = createHash("sha256").update(leBuf).digest("hex");

  return { width: evW, height: evH, origWidth: width, origHeight: height, pixels, digest };
}

function sampleEvidencePixel(ev: VisualEvidence, x: number, y: number, refW: number, refH: number): number {
  const sx = ev.width === refW ? x : Math.min(ev.width - 1, Math.floor((x * ev.width) / refW));
  const sy = ev.height === refH ? y : Math.min(ev.height - 1, Math.floor((y * ev.height) / refH));
  return ev.pixels[sy * ev.width + sx]!;
}

/**
 * Inspects a local RGB555 patch around a normalized `0..1000` click coordinate to verify:
 * 1. The target surface has not drifted (`distance < TARGET_DRIFT_DELTA`).
 * 2. The target surface contains real visual texture (`>= 4` horizontal and `>= 4` vertical edges),
 *    rejecting blank backgrounds or obscured click coordinates.
 */
export function inspectTargetPatch(
  before: VisualEvidence,
  after: VisualEvidence,
  point0To1000: { x: number; y: number },
): TargetPatchInspection {
  const clampedX = Math.max(0, Math.min(NORMALIZED_COORD_MAX, point0To1000.x));
  const clampedY = Math.max(0, Math.min(NORMALIZED_COORD_MAX, point0To1000.y));
  const cx = Math.min(after.width - 1, Math.floor((clampedX / NORMALIZED_COORD_MAX) * after.width));
  const cy = Math.min(after.height - 1, Math.floor((clampedY / NORMALIZED_COORD_MAX) * after.height));

  const x0 = Math.max(0, cx - TARGET_PATCH_HALF_RADIUS_PX);
  const y0 = Math.max(0, cy - TARGET_PATCH_HALF_RADIUS_PX);
  const x1 = Math.min(after.width - 1, cx + TARGET_PATCH_HALF_RADIUS_PX);
  const y1 = Math.min(after.height - 1, cy + TARGET_PATCH_HALF_RADIUS_PX);

  let totalNormDist = 0;
  let count = 0;
  let changedPixels = 0;
  let hEdges = 0;
  let vEdges = 0;

  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const a = sampleEvidencePixel(before, x, y, after.width, after.height);
      const b = after.pixels[y * after.width + x]!;
      const { dr, dg, db } = rgb555Diffs(a, b);
      totalNormDist += (dr + dg + db) / (3 * RGB555_CHANNEL_MAX);
      if (rgb555PixelChanged(a, b)) changedPixels += 1;
      count += 1;

      if (x > x0) {
        const left = after.pixels[y * after.width + (x - 1)]!;
        const hd = rgb555Diffs(b, left);
        if (hd.dr >= TARGET_PATCH_EDGE_5BIT_DELTA || hd.dg >= TARGET_PATCH_EDGE_5BIT_DELTA || hd.db >= TARGET_PATCH_EDGE_5BIT_DELTA) {
          hEdges += 1;
        }
      }
      if (y > y0) {
        const up = after.pixels[(y - 1) * after.width + x]!;
        const vd = rgb555Diffs(b, up);
        if (vd.dr >= TARGET_PATCH_EDGE_5BIT_DELTA || vd.dg >= TARGET_PATCH_EDGE_5BIT_DELTA || vd.db >= TARGET_PATCH_EDGE_5BIT_DELTA) {
          vEdges += 1;
        }
      }
    }
  }

  const distance = count > 0 ? totalNormDist / count : 1;
  const patchChangedRatio = count > 0 ? changedPixels / count : 0;
  const drifted = distance >= TARGET_DRIFT_DELTA;
  const hasTexture = hEdges >= MIN_TARGET_PATCH_EDGES && vEdges >= MIN_TARGET_PATCH_EDGES;
  return {
    valid: !drifted && hasTexture,
    drifted,
    hasTexture,
    distance: Number(distance.toFixed(4)),
    hEdges,
    vEdges,
    patchChangedRatio: Number(patchChangedRatio.toFixed(4)),
  };
}

/**
 * Compares two RGB555 visual evidence frames using:
 * - 8% outer border exclusion (ignores OS clocks, status bars, scroll chrome),
 * - 4x4 spatial bin spread (`>= 4` changed bins => `bodyChanged`),
 * - optional local target patch verification (`targetChanged`).
 */
export function compareVisualEvidence(
  before: VisualEvidence | null | undefined,
  after: VisualEvidence,
  point0To1000?: { x: number; y: number },
): VisualDiffSummary {
  if (!before) {
    return {
      changed: true,
      relevant: true,
      bodyChanged: true,
      targetChanged: false,
      changedRatio: 1,
      digest: after.digest,
    };
  }
  if (before.digest === after.digest && before.width === after.width && before.height === after.height) {
    return {
      changed: false,
      relevant: false,
      bodyChanged: false,
      targetChanged: false,
      changedRatio: 0,
      digest: after.digest,
      baselineDigest: before.digest,
    };
  }

  const w = after.width;
  const h = after.height;
  const padX = Math.floor(w * VISUAL_BORDER_EXCLUSION_RATIO);
  const padY = Math.floor(h * VISUAL_BORDER_EXCLUSION_RATIO);
  const x0 = Math.min(w - 1, padX);
  const x1 = Math.max(x0 + 1, w - padX);
  const y0 = Math.min(h - 1, padY);
  const y1 = Math.max(y0 + 1, h - padY);
  const innerW = x1 - x0;
  const innerH = y1 - y0;

  const totalBins = VISUAL_SPATIAL_GRID_DIM * VISUAL_SPATIAL_GRID_DIM;
  const binTotals = new Uint32Array(totalBins);
  const binChanged = new Uint32Array(totalBins);
  let totalInterior = 0;
  let totalInteriorChanged = 0;

  for (let y = y0; y < y1; y += 1) {
    const by = Math.min(VISUAL_SPATIAL_GRID_DIM - 1, Math.floor(((y - y0) * VISUAL_SPATIAL_GRID_DIM) / innerH));
    for (let x = x0; x < x1; x += 1) {
      const bx = Math.min(VISUAL_SPATIAL_GRID_DIM - 1, Math.floor(((x - x0) * VISUAL_SPATIAL_GRID_DIM) / innerW));
      const binIdx = by * VISUAL_SPATIAL_GRID_DIM + bx;
      binTotals[binIdx] = binTotals[binIdx]! + 1;
      totalInterior += 1;

      const a = sampleEvidencePixel(before, x, y, w, h);
      const b = after.pixels[y * w + x]!;
      if (rgb555PixelChanged(a, b)) {
        binChanged[binIdx] = binChanged[binIdx]! + 1;
        totalInteriorChanged += 1;
      }
    }
  }

  let changedBins = 0;
  for (let i = 0; i < totalBins; i += 1) {
    const tot = binTotals[i]!;
    if (tot > 0 && binChanged[i]! / tot >= VISUAL_BIN_CHANGED_RATIO_THRESHOLD) {
      changedBins += 1;
    }
  }

  const changedRatio = totalInterior > 0 ? totalInteriorChanged / totalInterior : 0;
  const bodyChanged = changedBins >= VISUAL_MIN_BODY_CHANGED_BINS;
  const targetChanged = point0To1000
    ? inspectTargetPatch(before, after, point0To1000).patchChangedRatio >= TARGET_CHANGED_RATIO_THRESHOLD
    : false;
  const changed = changedRatio >= VISUAL_OVERALL_CHANGED_RATIO_THRESHOLD || bodyChanged || targetChanged;
  const relevant = bodyChanged || targetChanged;

  return {
    changed,
    relevant,
    bodyChanged,
    targetChanged,
    changedRatio: Number(changedRatio.toFixed(4)),
    digest: after.digest,
    baselineDigest: before.digest,
  };
}
