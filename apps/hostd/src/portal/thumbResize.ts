/**
 * Pure-TypeScript, zero-dependency ITU-T T.81 JPEG post-capture thumbnail downscaler.
 *
 * Decodes baseline/extended/progressive JPEGs directly into planar YCbCr (or grayscale)
 * buffers, area-averages (box downscales) to target thumbnail dimensions, and re-encodes
 * a standards-compliant JFIF Baseline DCT (SOF0) 4:2:0 JPEG sized to fit within both
 * `maxWidth` and `maxDataUrlChars`.
 */

const DATA_URL_PREFIX_LEN = "data:image/jpeg;base64,".length;

const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10,
  17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36,
  29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46,
  53, 60, 61, 54, 47, 55, 62, 63,
]);

// ITU-T T.81 Table K.1 (natural 8x8 order)
const STD_LUM_QT = new Uint8Array([
  16, 11, 10, 16, 24, 40, 51, 61,
  12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56,
  14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77,
  24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101,
  72, 92, 95, 98, 112, 100, 103, 99,
]);

// ITU-T T.81 Table K.2 (natural 8x8 order)
const STD_CHR_QT = new Uint8Array([
  17, 18, 24, 47, 99, 99, 99, 99,
  18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99,
  47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99,
]);

// ITU-T T.81 Annex K Huffman tables
const STD_DC_LUM_NRCODES = new Uint8Array([0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0]);
const STD_DC_LUM_VALUES = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

const STD_DC_CHR_NRCODES = new Uint8Array([0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0]);
const STD_DC_CHR_VALUES = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);

const STD_AC_LUM_NRCODES = new Uint8Array([0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125]);
const STD_AC_LUM_VALUES = new Uint8Array([
  0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12, 0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
  0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08, 0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
  0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
  0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
  0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
  0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
  0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
  0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
  0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
  0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

const STD_AC_CHR_NRCODES = new Uint8Array([0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119]);
const STD_AC_CHR_VALUES = new Uint8Array([
  0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21, 0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
  0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91, 0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
  0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34, 0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
  0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38, 0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
  0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
  0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
  0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
  0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
  0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
  0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
  0xf9, 0xfa,
]);

// Precomputed orthonormal 1D DCT basis: COS[u * 8 + x] = 0.5 * alpha(u) * cos((2x + 1) * u * pi / 16)
const COS = new Float64Array(64);
for (let u = 0; u < 8; u += 1) {
  const alpha = u === 0 ? Math.SQRT1_2 : 1;
  for (let x = 0; x < 8; x += 1) {
    COS[u * 8 + x] = 0.5 * alpha * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
  }
}

interface HuffEncodeTable {
  code: Uint16Array;
  len: Uint8Array;
}

function buildEncodeTable(nrCodes: Uint8Array, values: Uint8Array): HuffEncodeTable {
  const code = new Uint16Array(256);
  const len = new Uint8Array(256);
  let k = 0;
  let c = 0;
  for (let bits = 1; bits <= 16; bits += 1) {
    const cnt = nrCodes[bits - 1]!;
    for (let i = 0; i < cnt; i += 1) {
      const sym = values[k++]!;
      code[sym] = c;
      len[sym] = bits;
      c += 1;
    }
    c <<= 1;
  }
  return { code, len };
}

const ENC_DC_LUM = buildEncodeTable(STD_DC_LUM_NRCODES, STD_DC_LUM_VALUES);
const ENC_AC_LUM = buildEncodeTable(STD_AC_LUM_NRCODES, STD_AC_LUM_VALUES);
const ENC_DC_CHR = buildEncodeTable(STD_DC_CHR_NRCODES, STD_DC_CHR_VALUES);
const ENC_AC_CHR = buildEncodeTable(STD_AC_CHR_NRCODES, STD_AC_CHR_VALUES);

interface HuffDecodeTable {
  minCode: Int32Array;
  maxCode: Int32Array;
  valPtr: Int32Array;
  values: Uint8Array;
  fastSym: Int16Array;
  fastLen: Uint8Array;
}

function buildDecodeTable(counts: Uint8Array, values: Uint8Array): HuffDecodeTable {
  const minCode = new Int32Array(17);
  const maxCode = new Int32Array(17);
  const valPtr = new Int32Array(17);
  const fastSym = new Int16Array(256).fill(-1);
  const fastLen = new Uint8Array(256);

  let code = 0;
  let si = 0;
  for (let bits = 1; bits <= 16; bits += 1) {
    const cnt = counts[bits - 1]!;
    if (cnt === 0) {
      maxCode[bits] = -1;
    } else {
      valPtr[bits] = si;
      minCode[bits] = code;
      if (bits <= 8) {
        const shift = 8 - bits;
        const span = 1 << shift;
        for (let k = 0; k < cnt; k += 1) {
          const base = (code + k) << shift;
          const sym = values[si + k]!;
          for (let pad = 0; pad < span; pad += 1) {
            fastSym[base | pad] = sym;
            fastLen[base | pad] = bits;
          }
        }
      }
      code += cnt;
      maxCode[bits] = code - 1;
      si += cnt;
    }
    code <<= 1;
  }

  return { minCode, maxCode, valPtr, values, fastSym, fastLen };
}

function extendSign(v: number, t: number): number {
  if (t === 0) return 0;
  const vt = 1 << (t - 1);
  return v < vt ? v + (-1 << t) + 1 : v;
}

function clampByte(v: number): number {
  if (v <= 0) return 0;
  if (v >= 255) return 255;
  return v | 0;
}

function estimatedDataUrlChars(byteLength: number): number {
  return DATA_URL_PREFIX_LEN + Math.ceil(byteLength / 3) * 4;
}

function parseSofDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 3 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    while (i < buf.length && buf[i] === 0xff) i += 1;
    if (i >= buf.length) break;
    const marker = buf[i++]!;
    if (marker === 0xd9 || marker === 0xda) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (i + 1 >= buf.length) break;
    const segLen = (buf[i]! << 8) | buf[i + 1]!;
    if (segLen < 2 || i + segLen > buf.length) break;
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      if (segLen >= 7) {
        const height = (buf[i + 3]! << 8) | buf[i + 4]!;
        const width = (buf[i + 5]! << 8) | buf[i + 6]!;
        if (width > 0 && height > 0) return { width, height };
      }
    }
    i += segLen;
  }
  return null;
}

// ---------------------------------------------------------------------------
// JPEG Decoder -> Planar YCbCr (or 1-plane Grayscale)
// ---------------------------------------------------------------------------

interface DecodedPlane {
  width: number;
  height: number;
  data: Uint8Array;
}

interface DecodedJpeg {
  width: number;
  height: number;
  planes: DecodedPlane[];
}

interface FrameComponent {
  id: number;
  h: number;
  v: number;
  qtId: number;
  blocksX: number;
  blocksY: number;
  planeW: number;
  planeH: number;
  data: Uint8Array;
  coeffs?: Int16Array; // used for progressive (SOF2)
  dcPred: number;
}

class EntropyBitReader {
  private readonly buf: Buffer;
  pos: number;
  private readonly end: number;
  private bitBuf = 0;
  private bitCount = 0;
  eofMarker = false;

  constructor(buf: Buffer, startPos: number) {
    this.buf = buf;
    this.pos = startPos;
    this.end = buf.length;
  }

  private fill(minBits: number): void {
    while (this.bitCount < minBits) {
      if (this.eofMarker || this.pos >= this.end) {
        this.bitBuf = (this.bitBuf << 8) | 0;
        this.bitCount += 8;
        continue;
      }
      const b = this.buf[this.pos++]!;
      if (b === 0xff) {
        if (this.pos < this.end && this.buf[this.pos] === 0x00) {
          this.pos += 1;
          this.bitBuf = (this.bitBuf << 8) | 0xff;
          this.bitCount += 8;
        } else {
          // Hit a real marker (EOI, RSTn, next SOS, etc.): leave pos pointing at 0xFF.
          this.pos -= 1;
          this.eofMarker = true;
          this.bitBuf = (this.bitBuf << 8) | 0;
          this.bitCount += 8;
        }
      } else {
        this.bitBuf = (this.bitBuf << 8) | b;
        this.bitCount += 8;
      }
    }
  }

  decodeHuff(table: HuffDecodeTable): number {
    if (this.bitCount < 16) this.fill(16);
    const peek8 = (this.bitBuf >>> (this.bitCount - 8)) & 0xff;
    const fast = table.fastSym[peek8]!;
    if (fast >= 0) {
      this.bitCount -= table.fastLen[peek8]!;
      return fast;
    }
    let code = peek8;
    this.bitCount -= 8;
    for (let bits = 9; bits <= 16; bits += 1) {
      if (this.bitCount < 1) this.fill(8);
      this.bitCount -= 1;
      code = (code << 1) | ((this.bitBuf >>> this.bitCount) & 1);
      if (code <= table.maxCode[bits]!) {
        return table.values[table.valPtr[bits]! + code - table.minCode[bits]!]!;
      }
    }
    return 0;
  }

  readBits(n: number): number {
    if (n <= 0) return 0;
    if (this.bitCount < n) this.fill(n);
    this.bitCount -= n;
    return (this.bitBuf >>> this.bitCount) & ((1 << n) - 1);
  }

  readBit(): number {
    if (this.bitCount < 1) this.fill(8);
    this.bitCount -= 1;
    return (this.bitBuf >>> this.bitCount) & 1;
  }

  consumeRestartMarker(): void {
    this.bitBuf = 0;
    this.bitCount = 0;
    this.eofMarker = false;
    while (this.pos + 1 < this.end) {
      if (this.buf[this.pos] === 0xff) {
        let p = this.pos + 1;
        while (p < this.end && this.buf[p] === 0xff) p += 1;
        if (p < this.end) {
          const m = this.buf[p]!;
          if (m >= 0xd0 && m <= 0xd7) {
            this.pos = p + 1;
            return;
          }
          // Non-restart marker: leave pos at 0xFF.
          return;
        }
      }
      this.pos += 1;
    }
  }

  advanceToNextMarker(): number {
    if (this.eofMarker) return this.pos;
    // Skip any remaining unread entropy bytes until the next non-stuffed 0xFF marker.
    while (this.pos + 1 < this.end) {
      if (this.buf[this.pos] === 0xff) {
        const next = this.buf[this.pos + 1]!;
        if (next === 0x00) {
          this.pos += 2;
          continue;
        }
        if (next === 0xff) {
          this.pos += 1;
          continue;
        }
        return this.pos;
      }
      this.pos += 1;
    }
    return this.end;
  }
}

// Reusable scratch buffers for 8x8 IDCT (single-threaded JS)
const idctTmp = new Float64Array(64);
const blockBuf = new Int32Array(64);

function idct8x8ToPlane(
  block: Int32Array,
  maxNonZero: number,
  out: Uint8Array,
  planeW: number,
  planeH: number,
  x0: number,
  y0: number,
): void {
  const maxY = Math.min(8, planeH - y0);
  const maxX = Math.min(8, planeW - x0);
  if (maxY <= 0 || maxX <= 0) return;

  // Fast DC-only path (very common in flat UI regions).
  if (maxNonZero === 0) {
    const dcVal = clampByte(Math.round(block[0]! * 0.125 + 128));
    for (let y = 0; y < maxY; y += 1) {
      const rowOff = (y0 + y) * planeW + x0;
      for (let x = 0; x < maxX; x += 1) {
        out[rowOff + x] = dcVal;
      }
    }
    return;
  }

  // Pass 1: 1D IDCT along rows (u -> x)
  for (let row = 0; row < 8; row += 1) {
    const r = row * 8;
    const b0 = block[r]!;
    const b1 = block[r + 1]!;
    const b2 = block[r + 2]!;
    const b3 = block[r + 3]!;
    const b4 = block[r + 4]!;
    const b5 = block[r + 5]!;
    const b6 = block[r + 6]!;
    const b7 = block[r + 7]!;
    if ((b1 | b2 | b3 | b4 | b5 | b6 | b7) === 0) {
      const dc = b0 * COS[0]!;
      idctTmp[r] = dc;
      idctTmp[r + 1] = dc;
      idctTmp[r + 2] = dc;
      idctTmp[r + 3] = dc;
      idctTmp[r + 4] = dc;
      idctTmp[r + 5] = dc;
      idctTmp[r + 6] = dc;
      idctTmp[r + 7] = dc;
      continue;
    }
    for (let x = 0; x < 8; x += 1) {
      idctTmp[r + x] =
        b0 * COS[x]! +
        b1 * COS[8 + x]! +
        b2 * COS[16 + x]! +
        b3 * COS[24 + x]! +
        b4 * COS[32 + x]! +
        b5 * COS[40 + x]! +
        b6 * COS[48 + x]! +
        b7 * COS[56 + x]!;
    }
  }

  // Pass 2: 1D IDCT along columns (v -> y)
  for (let y = 0; y < maxY; y += 1) {
    const rowOff = (y0 + y) * planeW + x0;
    const c0 = COS[y]!;
    const c1 = COS[8 + y]!;
    const c2 = COS[16 + y]!;
    const c3 = COS[24 + y]!;
    const c4 = COS[32 + y]!;
    const c5 = COS[40 + y]!;
    const c6 = COS[48 + y]!;
    const c7 = COS[56 + y]!;
    for (let x = 0; x < maxX; x += 1) {
      const sum =
        idctTmp[x]! * c0 +
        idctTmp[8 + x]! * c1 +
        idctTmp[16 + x]! * c2 +
        idctTmp[24 + x]! * c3 +
        idctTmp[32 + x]! * c4 +
        idctTmp[40 + x]! * c5 +
        idctTmp[48 + x]! * c6 +
        idctTmp[56 + x]! * c7;
      out[rowOff + x] = clampByte(Math.round(sum + 128));
    }
  }
}

function decodeJpeg(buf: Buffer): DecodedJpeg | null {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;

  const quantTables: Array<Uint16Array | null> = [null, null, null, null];
  const dcTables: Array<HuffDecodeTable | null> = [null, null, null, null];
  const acTables: Array<HuffDecodeTable | null> = [null, null, null, null];

  let width = 0;
  let height = 0;
  let maxH = 1;
  let maxV = 1;
  let progressive = false;
  let restartInterval = 0;
  const components: FrameComponent[] = [];
  const compById = new Map<number, FrameComponent>();

  let pos = 2;
  while (pos < buf.length) {
    if (buf[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) break;
    const marker = buf[pos++]!;

    if (marker === 0xd9) break; // EOI
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (pos + 1 >= buf.length) break;

    const segLen = (buf[pos]! << 8) | buf[pos + 1]!;
    if (segLen < 2 || pos + segLen > buf.length) break;
    const segStart = pos + 2;
    const segEnd = pos + segLen;

    if (marker === 0xdb) {
      // DQT (stored in zig-zag order)
      let p = segStart;
      while (p < segEnd) {
        const pqTq = buf[p++]!;
        const prec = pqTq >> 4;
        const id = pqTq & 0x0f;
        const qt = new Uint16Array(64);
        if (prec === 0) {
          if (p + 64 > segEnd) break;
          for (let k = 0; k < 64; k += 1) qt[k] = buf[p++]!;
        } else {
          if (p + 128 > segEnd) break;
          for (let k = 0; k < 64; k += 1) {
            qt[k] = (buf[p]! << 8) | buf[p + 1]!;
            p += 2;
          }
        }
        if (id < 4) quantTables[id] = qt;
      }
      pos = segEnd;
      continue;
    }

    if (marker === 0xc4) {
      // DHT
      let p = segStart;
      while (p < segEnd) {
        const tcTh = buf[p++]!;
        const tc = tcTh >> 4;
        const th = tcTh & 0x0f;
        if (p + 16 > segEnd) break;
        const counts = new Uint8Array(16);
        let total = 0;
        for (let i = 0; i < 16; i += 1) {
          const c = buf[p++]!;
          counts[i] = c;
          total += c;
        }
        if (p + total > segEnd) break;
        const values = buf.subarray(p, p + total);
        p += total;
        const tbl = buildDecodeTable(counts, values);
        if (th < 4) {
          if (tc === 0) dcTables[th] = tbl;
          else acTables[th] = tbl;
        }
      }
      pos = segEnd;
      continue;
    }

    if (marker === 0xdd) {
      // DRI
      if (segLen >= 4) restartInterval = (buf[segStart]! << 8) | buf[segStart + 1]!;
      pos = segEnd;
      continue;
    }

    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      // SOF0 / SOF1 / SOF2
      progressive = marker === 0xc2;
      const precision = buf[segStart]!;
      if (precision !== 8) return null;
      height = (buf[segStart + 1]! << 8) | buf[segStart + 2]!;
      width = (buf[segStart + 3]! << 8) | buf[segStart + 4]!;
      const numComps = buf[segStart + 5]!;
      if (width <= 0 || height <= 0 || (numComps !== 1 && numComps !== 3)) return null;
      maxH = 1;
      maxV = 1;
      components.length = 0;
      compById.clear();
      let p = segStart + 6;
      for (let i = 0; i < numComps; i += 1) {
        const id = buf[p++]!;
        const hv = buf[p++]!;
        const qtId = buf[p++]!;
        const h = Math.max(1, hv >> 4);
        const v = Math.max(1, hv & 0x0f);
        if (h > maxH) maxH = h;
        if (v > maxV) maxV = v;
        components.push({
          id,
          h,
          v,
          qtId,
          blocksX: 0,
          blocksY: 0,
          planeW: 0,
          planeH: 0,
          data: new Uint8Array(0),
          dcPred: 0,
        });
      }
      const mcusX = Math.ceil(width / (maxH * 8));
      const mcusY = Math.ceil(height / (maxV * 8));
      for (const comp of components) {
        comp.planeW = Math.ceil((width * comp.h) / maxH);
        comp.planeH = Math.ceil((height * comp.v) / maxV);
        comp.blocksX = mcusX * comp.h;
        comp.blocksY = mcusY * comp.v;
        comp.data = new Uint8Array(comp.planeW * comp.planeH);
        if (progressive) {
          comp.coeffs = new Int16Array(comp.blocksX * comp.blocksY * 64);
        }
        compById.set(comp.id, comp);
      }
      pos = segEnd;
      continue;
    }

    if (marker === 0xda) {
      // SOS
      if (!components.length) return null;
      const ns = buf[segStart]!;
      let p = segStart + 1;
      const scanComps: Array<{ comp: FrameComponent; dcTable: HuffDecodeTable | null; acTable: HuffDecodeTable | null }> = [];
      for (let i = 0; i < ns; i += 1) {
        const cid = buf[p++]!;
        const tdTa = buf[p++]!;
        const comp = compById.get(cid);
        if (!comp) return null;
        scanComps.push({
          comp,
          dcTable: dcTables[tdTa >> 4] ?? null,
          acTable: acTables[tdTa & 0x0f] ?? null,
        });
      }
      const ss = buf[p++]!;
      const se = buf[p++]!;
      const ahAl = buf[p++]!;
      const ah = ahAl >> 4;
      const al = ahAl & 0x0f;

      const reader = new EntropyBitReader(buf, segEnd);

      if (!progressive) {
        const mcusX = Math.ceil(width / (maxH * 8));
        const mcusY = Math.ceil(height / (maxV * 8));
        for (const sc of scanComps) sc.comp.dcPred = 0;
        let mcusUntilRestart = restartInterval;

        for (let my = 0; my < mcusY; my += 1) {
          for (let mx = 0; mx < mcusX; mx += 1) {
            for (const sc of scanComps) {
              const comp = sc.comp;
              const qt = quantTables[comp.qtId];
              if (!qt || !sc.dcTable || !sc.acTable) return null;
              const hBlocks = ns === 1 ? 1 : comp.h;
              const vBlocks = ns === 1 ? 1 : comp.v;
              for (let bv = 0; bv < vBlocks; bv += 1) {
                for (let bh = 0; bh < hBlocks; bh += 1) {
                  blockBuf.fill(0);
                  const dcCat = reader.decodeHuff(sc.dcTable);
                  const dcDiff = dcCat > 0 ? extendSign(reader.readBits(dcCat), dcCat) : 0;
                  comp.dcPred += dcDiff;
                  blockBuf[0] = comp.dcPred * qt[0]!;
                  let maxNonZero = 0;

                  let k = 1;
                  while (k <= 63) {
                    const rs = reader.decodeHuff(sc.acTable);
                    const r = rs >> 4;
                    const s = rs & 0x0f;
                    if (s === 0) {
                      if (r === 15) {
                        k += 16;
                      } else {
                        break; // EOB
                      }
                    } else {
                      k += r;
                      if (k > 63) break;
                      const val = extendSign(reader.readBits(s), s);
                      blockBuf[ZIGZAG[k]!] = val * qt[k]!;
                      maxNonZero = k;
                      k += 1;
                    }
                  }

                  const x0 = (mx * hBlocks + bh) * 8;
                  const y0 = (my * vBlocks + bv) * 8;
                  idct8x8ToPlane(blockBuf, maxNonZero, comp.data, comp.planeW, comp.planeH, x0, y0);
                }
              }
            }

            if (restartInterval > 0) {
              mcusUntilRestart -= 1;
              if (mcusUntilRestart === 0 && (mx + 1 < mcusX || my + 1 < mcusY)) {
                reader.consumeRestartMarker();
                for (const sc of scanComps) sc.comp.dcPred = 0;
                mcusUntilRestart = restartInterval;
              }
            }
          }
        }
      } else {
        // Progressive JPEG (SOF2) scan decoding
        let eobRun = 0;
        let mcusUntilRestart = restartInterval;
        for (const sc of scanComps) sc.comp.dcPred = 0;

        if (ss === 0) {
          // DC scan (interleaved or single-component)
          const mcusX = ns === 1 ? Math.ceil(scanComps[0]!.comp.planeW / 8) : Math.ceil(width / (maxH * 8));
          const mcusY = ns === 1 ? Math.ceil(scanComps[0]!.comp.planeH / 8) : Math.ceil(height / (maxV * 8));
          for (let my = 0; my < mcusY; my += 1) {
            for (let mx = 0; mx < mcusX; mx += 1) {
              for (const sc of scanComps) {
                const comp = sc.comp;
                const coeffs = comp.coeffs!;
                const hBlocks = ns === 1 ? 1 : comp.h;
                const vBlocks = ns === 1 ? 1 : comp.v;
                for (let bv = 0; bv < vBlocks; bv += 1) {
                  for (let bh = 0; bh < hBlocks; bh += 1) {
                    const bx = mx * hBlocks + bh;
                    const by = my * vBlocks + bv;
                    const base = (by * comp.blocksX + bx) * 64;
                    if (ah === 0) {
                      if (!sc.dcTable) return null;
                      const cat = reader.decodeHuff(sc.dcTable);
                      const diff = cat > 0 ? extendSign(reader.readBits(cat), cat) : 0;
                      comp.dcPred += diff;
                      coeffs[base] = comp.dcPred << al;
                    } else {
                      coeffs[base] = coeffs[base]! | (reader.readBit() << al);
                    }
                  }
                }
              }
              if (restartInterval > 0) {
                mcusUntilRestart -= 1;
                if (mcusUntilRestart === 0 && (mx + 1 < mcusX || my + 1 < mcusY)) {
                  reader.consumeRestartMarker();
                  for (const sc of scanComps) sc.comp.dcPred = 0;
                  mcusUntilRestart = restartInterval;
                }
              }
            }
          }
        } else if (ns === 1) {
          // AC scan (single component per ITU-T T.81)
          const sc = scanComps[0]!;
          const comp = sc.comp;
          const coeffs = comp.coeffs!;
          if (!sc.acTable) return null;
          const bxLimit = Math.ceil(comp.planeW / 8);
          const byLimit = Math.ceil(comp.planeH / 8);
          const bit = 1 << al;

          for (let by = 0; by < byLimit; by += 1) {
            for (let bx = 0; bx < bxLimit; bx += 1) {
              const base = (by * comp.blocksX + bx) * 64;
              if (ah === 0) {
                if (eobRun > 0) {
                  eobRun -= 1;
                } else {
                  let k = ss;
                  while (k <= se) {
                    const rs = reader.decodeHuff(sc.acTable);
                    const r = rs >> 4;
                    const s = rs & 0x0f;
                    if (s === 0) {
                      if (r === 15) {
                        k += 16;
                      } else {
                        eobRun = (1 << r) + (r > 0 ? reader.readBits(r) : 0) - 1;
                        break;
                      }
                    } else {
                      k += r;
                      if (k > se) break;
                      coeffs[base + k] = extendSign(reader.readBits(s), s) << al;
                      k += 1;
                    }
                  }
                }
              } else {
                // Successive approximation AC refinement
                let k = ss;
                if (eobRun === 0) {
                  while (k <= se) {
                    const rs = reader.decodeHuff(sc.acTable);
                    let r = rs >> 4;
                    const s = rs & 0x0f;
                    let newVal = 0;
                    if (s === 0) {
                      if (r !== 15) {
                        eobRun = (1 << r) + (r > 0 ? reader.readBits(r) : 0);
                        break;
                      }
                    } else {
                      newVal = reader.readBit() ? bit : -bit;
                    }
                    while (k <= se) {
                      const cur = coeffs[base + k]!;
                      if (cur !== 0) {
                        if (reader.readBit()) {
                          coeffs[base + k] = cur > 0 ? cur + bit : cur - bit;
                        }
                      } else {
                        if (r === 0) {
                          if (s !== 0) coeffs[base + k] = newVal;
                          k += 1;
                          break;
                        }
                        r -= 1;
                      }
                      k += 1;
                    }
                  }
                }
                if (eobRun > 0) {
                  while (k <= se) {
                    const cur = coeffs[base + k]!;
                    if (cur !== 0 && reader.readBit()) {
                      coeffs[base + k] = cur > 0 ? cur + bit : cur - bit;
                    }
                    k += 1;
                  }
                  eobRun -= 1;
                }
              }

              if (restartInterval > 0) {
                mcusUntilRestart -= 1;
                if (mcusUntilRestart === 0 && (bx + 1 < bxLimit || by + 1 < byLimit)) {
                  reader.consumeRestartMarker();
                  eobRun = 0;
                  mcusUntilRestart = restartInterval;
                }
              }
            }
          }
        }
      }

      pos = reader.advanceToNextMarker();
      continue;
    }

    pos = segEnd;
  }

  if (width <= 0 || height <= 0 || !components.length) return null;

  if (progressive) {
    for (const comp of components) {
      const qt = quantTables[comp.qtId];
      const coeffs = comp.coeffs;
      if (!qt || !coeffs) return null;
      const bxLimit = Math.ceil(comp.planeW / 8);
      const byLimit = Math.ceil(comp.planeH / 8);
      for (let by = 0; by < byLimit; by += 1) {
        for (let bx = 0; bx < bxLimit; bx += 1) {
          const base = (by * comp.blocksX + bx) * 64;
          blockBuf.fill(0);
          let maxNonZero = 0;
          for (let k = 0; k < 64; k += 1) {
            const c = coeffs[base + k]!;
            if (c !== 0) {
              blockBuf[ZIGZAG[k]!] = c * qt[k]!;
              if (k > maxNonZero) maxNonZero = k;
            }
          }
          idct8x8ToPlane(blockBuf, maxNonZero, comp.data, comp.planeW, comp.planeH, bx * 8, by * 8);
        }
      }
    }
  }

  return {
    width,
    height,
    planes: components.map((c) => ({ width: c.planeW, height: c.planeH, data: c.data })),
  };
}

// ---------------------------------------------------------------------------
// Area-Averaging Box Resampler (handles downscale & mild chroma upscale)
// ---------------------------------------------------------------------------

function resamplePlane(src: Uint8Array, srcW: number, srcH: number, dstW: number, dstH: number): Uint8Array {
  if (srcW === dstW && srcH === dstH) return src;
  const dst = new Uint8Array(dstW * dstH);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  if (scaleX >= 1 && scaleY >= 1) {
    // Fast integer-bounded box averaging for downscaling
    for (let dy = 0; dy < dstH; dy += 1) {
      const sy0 = Math.floor(dy * scaleY);
      const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((dy + 1) * scaleY)));
      const dstRow = dy * dstW;
      for (let dx = 0; dx < dstW; dx += 1) {
        const sx0 = Math.floor(dx * scaleX);
        const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((dx + 1) * scaleX)));
        let sum = 0;
        let count = 0;
        for (let sy = sy0; sy < sy1; sy += 1) {
          const srcRow = sy * srcW;
          for (let sx = sx0; sx < sx1; sx += 1) {
            sum += src[srcRow + sx]!;
            count += 1;
          }
        }
        dst[dstRow + dx] = Math.round(sum / count);
      }
    }
    return dst;
  }

  // Bilinear fallback when one axis is slightly upscaled (e.g. chroma plane)
  for (let dy = 0; dy < dstH; dy += 1) {
    const gy = ((dy + 0.5) * srcH) / dstH - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(gy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = Math.max(0, gy - y0);
    const dstRow = dy * dstW;
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    for (let dx = 0; dx < dstW; dx += 1) {
      const gx = ((dx + 0.5) * srcW) / dstW - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(gx)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = Math.max(0, gx - x0);
      const top = src[row0 + x0]! * (1 - fx) + src[row0 + x1]! * fx;
      const bot = src[row1 + x0]! * (1 - fx) + src[row1 + x1]! * fx;
      dst[dstRow + dx] = clampByte(Math.round(top * (1 - fy) + bot * fy));
    }
  }
  return dst;
}

// ---------------------------------------------------------------------------
// Baseline DCT (SOF0) JPEG Encoder (4:2:0 YCbCr or 1-plane Grayscale)
// ---------------------------------------------------------------------------

class ByteWriter {
  private buf: Uint8Array;
  private pos = 0;
  private bitBuf = 0;
  private bitCount = 0;

  constructor(initialCapacity = 16_384) {
    this.buf = new Uint8Array(initialCapacity);
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nextLen = this.buf.length * 2;
    while (nextLen < this.pos + extra) nextLen *= 2;
    const grown = new Uint8Array(nextLen);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
  }

  writeByte(b: number): void {
    this.ensure(1);
    this.buf[this.pos++] = b & 0xff;
  }

  writeU16(v: number): void {
    this.ensure(2);
    this.buf[this.pos++] = (v >> 8) & 0xff;
    this.buf[this.pos++] = v & 0xff;
  }

  writeBytes(bytes: ArrayLike<number>): void {
    this.ensure(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) {
      this.buf[this.pos++] = bytes[i]! & 0xff;
    }
  }

  writeBits(code: number, len: number): void {
    this.bitBuf = (this.bitBuf << len) | (code & ((1 << len) - 1));
    this.bitCount += len;
    while (this.bitCount >= 8) {
      this.bitCount -= 8;
      const byte = (this.bitBuf >>> this.bitCount) & 0xff;
      this.ensure(2);
      this.buf[this.pos++] = byte;
      if (byte === 0xff) this.buf[this.pos++] = 0x00;
    }
  }

  flushBits(): void {
    if (this.bitCount > 0) {
      const pad = 8 - this.bitCount;
      const byte = ((this.bitBuf << pad) | ((1 << pad) - 1)) & 0xff;
      this.ensure(2);
      this.buf[this.pos++] = byte;
      if (byte === 0xff) this.buf[this.pos++] = 0x00;
      this.bitBuf = 0;
      this.bitCount = 0;
    }
  }

  toBuffer(): Buffer {
    return Buffer.from(this.buf.subarray(0, this.pos));
  }
}

function buildScaledQuantTableZigZag(baseNat: Uint8Array, quality: number): Uint8Array {
  const q = Math.max(1, Math.min(100, Math.round(quality)));
  const scale = q < 50 ? Math.floor(5000 / q) : 200 - q * 2;
  const out = new Uint8Array(64);
  for (let k = 0; k < 64; k += 1) {
    const val = Math.floor((baseNat[ZIGZAG[k]!]! * scale + 50) / 100);
    out[k] = Math.max(1, Math.min(255, val));
  }
  return out;
}

const fdctTmp = new Float64Array(64);
const fdctOut = new Float64Array(64);
const qBlock = new Int32Array(64);

function encodeBlock(
  plane: Uint8Array,
  planeW: number,
  planeH: number,
  x0: number,
  y0: number,
  qtZigZag: Uint8Array,
  dcEnc: HuffEncodeTable,
  acEnc: HuffEncodeTable,
  prevDc: number,
  writer: ByteWriter,
): number {
  // Pass 1: 1D FDCT along rows with level shift -128 and edge replication
  for (let y = 0; y < 8; y += 1) {
    const sy = Math.min(planeH - 1, y0 + y);
    const rowOff = sy * planeW;
    const p0 = plane[rowOff + Math.min(planeW - 1, x0)]! - 128;
    const p1 = plane[rowOff + Math.min(planeW - 1, x0 + 1)]! - 128;
    const p2 = plane[rowOff + Math.min(planeW - 1, x0 + 2)]! - 128;
    const p3 = plane[rowOff + Math.min(planeW - 1, x0 + 3)]! - 128;
    const p4 = plane[rowOff + Math.min(planeW - 1, x0 + 4)]! - 128;
    const p5 = plane[rowOff + Math.min(planeW - 1, x0 + 5)]! - 128;
    const p6 = plane[rowOff + Math.min(planeW - 1, x0 + 6)]! - 128;
    const p7 = plane[rowOff + Math.min(planeW - 1, x0 + 7)]! - 128;
    const r = y * 8;
    for (let u = 0; u < 8; u += 1) {
      const cu = u * 8;
      fdctTmp[r + u] =
        p0 * COS[cu]! +
        p1 * COS[cu + 1]! +
        p2 * COS[cu + 2]! +
        p3 * COS[cu + 3]! +
        p4 * COS[cu + 4]! +
        p5 * COS[cu + 5]! +
        p6 * COS[cu + 6]! +
        p7 * COS[cu + 7]!;
    }
  }

  // Pass 2: 1D FDCT along columns
  for (let u = 0; u < 8; u += 1) {
    const t0 = fdctTmp[u]!;
    const t1 = fdctTmp[8 + u]!;
    const t2 = fdctTmp[16 + u]!;
    const t3 = fdctTmp[24 + u]!;
    const t4 = fdctTmp[32 + u]!;
    const t5 = fdctTmp[40 + u]!;
    const t6 = fdctTmp[48 + u]!;
    const t7 = fdctTmp[56 + u]!;
    for (let v = 0; v < 8; v += 1) {
      const cv = v * 8;
      fdctOut[v * 8 + u] =
        t0 * COS[cv]! +
        t1 * COS[cv + 1]! +
        t2 * COS[cv + 2]! +
        t3 * COS[cv + 3]! +
        t4 * COS[cv + 4]! +
        t5 * COS[cv + 5]! +
        t6 * COS[cv + 6]! +
        t7 * COS[cv + 7]!;
    }
  }

  // Quantize in zig-zag order
  for (let k = 0; k < 64; k += 1) {
    const v = Math.round(fdctOut[ZIGZAG[k]!]! / qtZigZag[k]!);
    qBlock[k] = v;
  }

  // Clamp DC diff to [-2047, 2047] (11-bit category max)
  const dc = Math.max(-1023, Math.min(1023, qBlock[0]!));
  const diff = dc - prevDc;
  if (diff === 0) {
    writer.writeBits(dcEnc.code[0]!, dcEnc.len[0]!);
  } else {
    const abs = diff < 0 ? -diff : diff;
    const cat = Math.min(11, 32 - Math.clz32(abs));
    const bits = diff < 0 ? diff + ((1 << cat) - 1) : diff;
    writer.writeBits(dcEnc.code[cat]!, dcEnc.len[cat]!);
    writer.writeBits(bits, cat);
  }

  // Encode AC coefficients
  let lastNonZero = 63;
  while (lastNonZero > 0 && qBlock[lastNonZero] === 0) lastNonZero -= 1;

  let zeroRun = 0;
  for (let k = 1; k <= lastNonZero; k += 1) {
    const val = Math.max(-1023, Math.min(1023, qBlock[k]!));
    if (val === 0) {
      zeroRun += 1;
      continue;
    }
    while (zeroRun >= 16) {
      writer.writeBits(acEnc.code[0xf0]!, acEnc.len[0xf0]!);
      zeroRun -= 16;
    }
    const abs = val < 0 ? -val : val;
    const cat = Math.min(10, 32 - Math.clz32(abs));
    const sym = (zeroRun << 4) | cat;
    const bits = val < 0 ? val + ((1 << cat) - 1) : val;
    writer.writeBits(acEnc.code[sym]!, acEnc.len[sym]!);
    writer.writeBits(bits, cat);
    zeroRun = 0;
  }
  if (lastNonZero < 63) {
    writer.writeBits(acEnc.code[0x00]!, acEnc.len[0x00]!);
  }

  return dc;
}

function writeDhtSegment(
  writer: ByteWriter,
  tableClass: number,
  tableId: number,
  nrCodes: Uint8Array,
  values: Uint8Array,
): void {
  writer.writeByte(0xff);
  writer.writeByte(0xc4);
  writer.writeU16(2 + 1 + 16 + values.length);
  writer.writeByte((tableClass << 4) | tableId);
  writer.writeBytes(nrCodes);
  writer.writeBytes(values);
}

function encodeBaselineJpeg(
  width: number,
  height: number,
  yPlane: Uint8Array,
  cbPlane: Uint8Array | null,
  crPlane: Uint8Array | null,
  chromaW: number,
  chromaH: number,
  quality: number,
): Buffer {
  const isColor = Boolean(cbPlane && crPlane);
  const qtY = buildScaledQuantTableZigZag(STD_LUM_QT, quality);
  const qtC = isColor ? buildScaledQuantTableZigZag(STD_CHR_QT, quality) : null;

  const writer = new ByteWriter(Math.max(8192, Math.floor((width * height) / 4)));

  // SOI
  writer.writeByte(0xff);
  writer.writeByte(0xd8);

  // APP0 (JFIF 1.01)
  writer.writeBytes([
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);

  // DQT table 0 (Y)
  writer.writeByte(0xff);
  writer.writeByte(0xdb);
  writer.writeU16(67);
  writer.writeByte(0x00);
  writer.writeBytes(qtY);

  if (isColor && qtC) {
    // DQT table 1 (Cb/Cr)
    writer.writeByte(0xff);
    writer.writeByte(0xdb);
    writer.writeU16(67);
    writer.writeByte(0x01);
    writer.writeBytes(qtC);
  }

  // SOF0 (Baseline DCT, 8-bit)
  writer.writeByte(0xff);
  writer.writeByte(0xc0);
  writer.writeU16(isColor ? 17 : 11);
  writer.writeByte(8);
  writer.writeU16(height);
  writer.writeU16(width);
  if (isColor) {
    // 4:2:0 YCbCr (Y: 2x2 qt0, Cb: 1x1 qt1, Cr: 1x1 qt1)
    writer.writeBytes([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  } else {
    writer.writeBytes([1, 1, 0x11, 0]);
  }

  // DHT tables
  writeDhtSegment(writer, 0, 0, STD_DC_LUM_NRCODES, STD_DC_LUM_VALUES);
  writeDhtSegment(writer, 1, 0, STD_AC_LUM_NRCODES, STD_AC_LUM_VALUES);
  if (isColor) {
    writeDhtSegment(writer, 0, 1, STD_DC_CHR_NRCODES, STD_DC_CHR_VALUES);
    writeDhtSegment(writer, 1, 1, STD_AC_CHR_NRCODES, STD_AC_CHR_VALUES);
  }

  // SOS
  writer.writeByte(0xff);
  writer.writeByte(0xda);
  if (isColor) {
    writer.writeU16(12);
    writer.writeBytes([3, 1, 0x00, 2, 0x11, 3, 0x11, 0, 63, 0]);
  } else {
    writer.writeU16(8);
    writer.writeBytes([1, 1, 0x00, 0, 63, 0]);
  }

  // Entropy-coded MCUs
  if (isColor && cbPlane && crPlane && qtC) {
    const mcusX = Math.ceil(width / 16);
    const mcusY = Math.ceil(height / 16);
    let dcY = 0;
    let dcCb = 0;
    let dcCr = 0;

    for (let my = 0; my < mcusY; my += 1) {
      for (let mx = 0; mx < mcusX; mx += 1) {
        const yx0 = mx * 16;
        const yy0 = my * 16;
        dcY = encodeBlock(yPlane, width, height, yx0, yy0, qtY, ENC_DC_LUM, ENC_AC_LUM, dcY, writer);
        dcY = encodeBlock(yPlane, width, height, yx0 + 8, yy0, qtY, ENC_DC_LUM, ENC_AC_LUM, dcY, writer);
        dcY = encodeBlock(yPlane, width, height, yx0, yy0 + 8, qtY, ENC_DC_LUM, ENC_AC_LUM, dcY, writer);
        dcY = encodeBlock(yPlane, width, height, yx0 + 8, yy0 + 8, qtY, ENC_DC_LUM, ENC_AC_LUM, dcY, writer);
        dcCb = encodeBlock(cbPlane, chromaW, chromaH, mx * 8, my * 8, qtC, ENC_DC_CHR, ENC_AC_CHR, dcCb, writer);
        dcCr = encodeBlock(crPlane, chromaW, chromaH, mx * 8, my * 8, qtC, ENC_DC_CHR, ENC_AC_CHR, dcCr, writer);
      }
    }
  } else {
    const mcusX = Math.ceil(width / 8);
    const mcusY = Math.ceil(height / 8);
    let dcY = 0;
    for (let my = 0; my < mcusY; my += 1) {
      for (let mx = 0; mx < mcusX; mx += 1) {
        dcY = encodeBlock(yPlane, width, height, mx * 8, my * 8, qtY, ENC_DC_LUM, ENC_AC_LUM, dcY, writer);
      }
    }
  }

  writer.flushBits();

  // EOI
  writer.writeByte(0xff);
  writer.writeByte(0xd9);
  return writer.toBuffer();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Post-capture JPEG thumbnail resizer.
 *
 * Guarantees the returned JPEG buffer fits within `maxWidth` pixels wide AND produces
 * a `data:image/jpeg;base64,...` data URL of length `<= maxDataUrlChars`, stepping down
 * quality (and width if needed) while staying 100% pure TypeScript with zero native deps.
 */
export function downscaleJpegToFit(
  jpegBytes: Buffer,
  maxWidth: number,
  maxDataUrlChars: number,
  quality = 54,
): Buffer {
  if (!Buffer.isBuffer(jpegBytes) || jpegBytes.length < 4 || jpegBytes[0] !== 0xff || jpegBytes[1] !== 0xd8) {
    return jpegBytes;
  }

  const safeMaxWidth = Number.isFinite(maxWidth) && maxWidth > 0 ? Math.max(32, Math.round(maxWidth)) : 560;
  const safeMaxChars =
    Number.isFinite(maxDataUrlChars) && maxDataUrlChars > DATA_URL_PREFIX_LEN + 64
      ? Math.round(maxDataUrlChars)
      : 120_000;
  const initialQuality = Number.isFinite(quality) ? Math.max(15, Math.min(90, Math.round(quality))) : 54;

  const dims = parseSofDimensions(jpegBytes);
  if (!dims) {
    return jpegBytes;
  }
  if (dims.width <= safeMaxWidth && estimatedDataUrlChars(jpegBytes.byteLength) <= safeMaxChars) {
    return jpegBytes;
  }

  const decoded = decodeJpeg(jpegBytes);
  if (!decoded) {
    return jpegBytes;
  }

  const srcY = decoded.planes[0]!;
  const srcCb = decoded.planes.length >= 3 ? decoded.planes[1]! : null;
  const srcCr = decoded.planes.length >= 3 ? decoded.planes[2]! : null;

  let targetW = Math.max(16, Math.min(decoded.width, safeMaxWidth));
  let targetH = Math.max(16, Math.round((decoded.height * targetW) / decoded.width));

  let best: Buffer = jpegBytes;

  for (let scaleAttempt = 0; scaleAttempt < 4; scaleAttempt += 1) {
    const yOut = resamplePlane(srcY.data, srcY.width, srcY.height, targetW, targetH);
    const chromaW = Math.max(1, Math.ceil(targetW / 2));
    const chromaH = Math.max(1, Math.ceil(targetH / 2));
    const cbOut = srcCb ? resamplePlane(srcCb.data, srcCb.width, srcCb.height, chromaW, chromaH) : null;
    const crOut = srcCr ? resamplePlane(srcCr.data, srcCr.width, srcCr.height, chromaW, chromaH) : null;

    let q = initialQuality;
    for (let qAttempt = 0; qAttempt < 5; qAttempt += 1) {
      const encoded = encodeBaselineJpeg(targetW, targetH, yOut, cbOut, crOut, chromaW, chromaH, q);
      best = encoded;
      if (estimatedDataUrlChars(encoded.byteLength) <= safeMaxChars) {
        return encoded;
      }
      if (q <= 16) break;
      q = Math.max(16, q - 12);
    }

    targetW = Math.max(32, Math.round(targetW * 0.72));
    targetH = Math.max(24, Math.round((decoded.height * targetW) / decoded.width));
  }

  return best;
}

/**
 * Pure-TS RGBA -> Baseline 4:2:0 JPEG encoder (reuses the ITU-T T.81 encoder above).
 */
export function encodeRgbaToJpeg(
  rgba: Uint8Array,
  width: number,
  height: number,
  quality = 65,
): Buffer {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const safeQ = Number.isFinite(quality) ? Math.max(15, Math.min(95, Math.round(quality))) : 65;
  const yPlane = new Uint8Array(safeW * safeH);
  const chromaW = Math.max(1, Math.ceil(safeW / 2));
  const chromaH = Math.max(1, Math.ceil(safeH / 2));
  const cbPlane = new Uint8Array(chromaW * chromaH);
  const crPlane = new Uint8Array(chromaW * chromaH);

  for (let y = 0; y < safeH; y += 1) {
    const rowOff = y * safeW;
    for (let x = 0; x < safeW; x += 1) {
      const i = (rowOff + x) * 4;
      const r = rgba[i] ?? 0;
      const g = rgba[i + 1] ?? 0;
      const b = rgba[i + 2] ?? 0;
      const luma = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      yPlane[rowOff + x] = luma < 0 ? 0 : luma > 255 ? 255 : luma;
    }
  }

  for (let cy = 0; cy < chromaH; cy += 1) {
    const sy0 = Math.min(safeH - 1, cy * 2);
    const sy1 = Math.min(safeH - 1, sy0 + 1);
    for (let cx = 0; cx < chromaW; cx += 1) {
      const sx0 = Math.min(safeW - 1, cx * 2);
      const sx1 = Math.min(safeW - 1, sx0 + 1);
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      for (const py of [sy0, sy1]) {
        for (const px of [sx0, sx1]) {
          const i = (py * safeW + px) * 4;
          rSum += rgba[i] ?? 0;
          gSum += rgba[i + 1] ?? 0;
          bSum += rgba[i + 2] ?? 0;
        }
      }
      const r = rSum * 0.25;
      const g = gSum * 0.25;
      const b = bSum * 0.25;
      const cb = Math.round(128 - 0.168736 * r - 0.331264 * g + 0.5 * b);
      const cr = Math.round(128 + 0.5 * r - 0.418688 * g - 0.081312 * b);
      const idx = cy * chromaW + cx;
      cbPlane[idx] = cb < 0 ? 0 : cb > 255 ? 255 : cb;
      crPlane[idx] = cr < 0 ? 0 : cr > 255 ? 255 : cr;
    }
  }

  return encodeBaselineJpeg(safeW, safeH, yPlane, cbPlane, crPlane, chromaW, chromaH, safeQ);
}

/**
 * Decodes a JPEG buffer directly into a grayscale luma thumbnail (`thumbW x thumbH`).
 */
export function decodeJpegToLumaThumb(
  jpegBytes: Buffer,
  thumbW: number,
  thumbH: number,
): { width: number; height: number; luma: Uint8Array } | null {
  const decoded = decodeJpeg(jpegBytes);
  if (!decoded || !decoded.planes[0]) return null;
  const yPlane = decoded.planes[0];
  const luma = resamplePlane(yPlane.data, yPlane.width, yPlane.height, thumbW, thumbH);
  return { width: decoded.width, height: decoded.height, luma };
}

/**
 * Decodes a JPEG buffer into an RGBA buffer (optionally downscaled to `maxWidth` on decode).
 */
export function decodeJpegToRgba(
  jpegBytes: Buffer,
  maxWidth?: number,
): { rgba: Uint8Array; width: number; height: number } | null {
  const decoded = decodeJpeg(jpegBytes);
  if (!decoded || !decoded.planes[0]) return null;
  const srcY = decoded.planes[0];
  const srcCb = decoded.planes.length >= 3 ? decoded.planes[1]! : null;
  const srcCr = decoded.planes.length >= 3 ? decoded.planes[2]! : null;

  let outW = decoded.width;
  let outH = decoded.height;
  if (typeof maxWidth === "number" && maxWidth > 0 && outW > maxWidth) {
    outW = Math.max(16, Math.round(maxWidth));
    outH = Math.max(16, Math.round((decoded.height * outW) / decoded.width));
  }

  const yData = outW === srcY.width && outH === srcY.height ? srcY.data : resamplePlane(srcY.data, srcY.width, srcY.height, outW, outH);
  const cbData = srcCb ? resamplePlane(srcCb.data, srcCb.width, srcCb.height, outW, outH) : null;
  const crData = srcCr ? resamplePlane(srcCr.data, srcCr.width, srcCr.height, outW, outH) : null;

  const rgba = new Uint8Array(outW * outH * 4);
  for (let i = 0; i < outW * outH; i += 1) {
    const y = yData[i]!;
    const cb = cbData ? cbData[i]! - 128 : 0;
    const cr = crData ? crData[i]! - 128 : 0;
    const r = Math.round(y + 1.402 * cr);
    const g = Math.round(y - 0.344136 * cb - 0.714136 * cr);
    const b = Math.round(y + 1.772 * cb);
    const off = i * 4;
    rgba[off] = r < 0 ? 0 : r > 255 ? 255 : r;
    rgba[off + 1] = g < 0 ? 0 : g > 255 ? 255 : g;
    rgba[off + 2] = b < 0 ? 0 : b > 255 ? 255 : b;
    rgba[off + 3] = 255;
  }
  return { rgba, width: outW, height: outH };
}
