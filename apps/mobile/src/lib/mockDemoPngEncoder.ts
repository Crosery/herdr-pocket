/**
 * Zero-dependency pure TypeScript indexed-palette PNG encoder & 5x7 pixel canvas.
 * Runs identically in React Native Hermes (Android/iOS), Node.js, and Web without DOM/Canvas.
 */

// 16-color indexed palette (RGB triplets) — crisp porcelain/obsidian + brand pink UI tokens.
export const DEMO_PNG_PALETTE: readonly [number, number, number][] = [
  [248, 250, 252], // 0: porcelain canvas bg
  [255, 255, 255], // 1: elevated white surface / crisp white ink
  [203, 213, 225], // 2: light hairline border
  [15, 23, 42],    // 3: slate ink / obsidian canvas bg
  [71, 85, 105],   // 4: muted slate text
  [236, 72, 153],  // 5: brand pink primary action
  [252, 231, 243], // 6: soft pink active fill
  [131, 24, 67],   // 7: deep rose top chrome
  [16, 185, 129],  // 8: emerald active indicator
  [209, 250, 229], // 9: soft emerald pill fill
  [30, 41, 59],    // 10: obsidian elevated card
  [51, 65, 85],    // 11: dark border
  [59, 130, 246],  // 12: sky cobalt scrollbar / tab accent
  [219, 234, 254], // 13: soft sky selected row fill
  [245, 158, 11],  // 14: amber slider knob
  [225, 29, 72],   // 15: crimson tap feedback ring
];

const FONT_5X7: Record<string, readonly number[]> = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  "0": [14, 17, 19, 21, 25, 17, 14], "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 2, 4, 8, 31], "3": [30, 1, 1, 14, 1, 1, 30],
  "4": [2, 6, 10, 18, 31, 2, 2], "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [14, 16, 30, 17, 17, 17, 14], "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14], "9": [14, 17, 17, 15, 1, 2, 12],
  "A": [14, 17, 17, 31, 17, 17, 17], "B": [30, 17, 17, 30, 17, 17, 30],
  "C": [14, 17, 16, 16, 16, 17, 14], "D": [30, 17, 17, 17, 17, 17, 30],
  "E": [31, 16, 16, 30, 16, 16, 31], "F": [31, 16, 16, 30, 16, 16, 16],
  "G": [14, 17, 16, 23, 17, 17, 15], "H": [17, 17, 17, 31, 17, 17, 17],
  "I": [14, 4, 4, 4, 4, 4, 14], "J": [7, 2, 2, 2, 18, 18, 12],
  "K": [17, 18, 20, 24, 20, 18, 17], "L": [16, 16, 16, 16, 16, 16, 31],
  "M": [17, 27, 21, 21, 17, 17, 17], "N": [17, 25, 21, 19, 17, 17, 17],
  "O": [14, 17, 17, 17, 17, 17, 14], "P": [30, 17, 17, 30, 16, 16, 16],
  "Q": [14, 17, 17, 17, 21, 18, 13], "R": [30, 17, 17, 30, 20, 18, 17],
  "S": [15, 16, 16, 14, 1, 1, 30], "T": [31, 4, 4, 4, 4, 4, 4],
  "U": [17, 17, 17, 17, 17, 17, 14], "V": [17, 17, 17, 17, 17, 10, 4],
  "W": [17, 17, 17, 21, 21, 27, 17], "X": [17, 17, 10, 4, 10, 17, 17],
  "Y": [17, 17, 10, 4, 4, 4, 4], "Z": [31, 1, 2, 4, 8, 16, 31],
  ":": [0, 4, 4, 0, 4, 4, 0], ".": [0, 0, 0, 0, 0, 12, 12],
  "-": [0, 0, 0, 31, 0, 0, 0], "+": [0, 4, 4, 31, 4, 4, 0],
  "/": [1, 2, 2, 4, 8, 8, 16], "%": [25, 26, 2, 4, 8, 11, 19],
  "|": [4, 4, 4, 4, 4, 4, 4], "#": [10, 31, 10, 10, 31, 10, 0],
  "[": [14, 8, 8, 8, 8, 8, 14], "]": [14, 2, 2, 2, 2, 2, 14],
  "(": [2, 4, 8, 8, 8, 4, 2], ")": [8, 4, 2, 2, 2, 4, 8],
  "_": [0, 0, 0, 0, 0, 0, 31], ">": [16, 8, 4, 2, 4, 8, 16],
  "<": [2, 4, 8, 16, 8, 4, 2], "^": [4, 10, 17, 0, 0, 0, 0],
  "v": [0, 0, 0, 0, 17, 10, 4],
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i += 1) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let s1 = 1;
  let s2 = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    s1 = (s1 + bytes[i]!) % 65521;
    s2 = (s2 + s1) % 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function writeU32BE(buf: Uint8Array, off: number, val: number): void {
  buf[off] = (val >>> 24) & 0xff;
  buf[off + 1] = (val >>> 16) & 0xff;
  buf[off + 2] = (val >>> 8) & 0xff;
  buf[off + 3] = val & 0xff;
}

function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeU32BE(out, 0, data.length);
  out[4] = type.charCodeAt(0);
  out[5] = type.charCodeAt(1);
  out[6] = type.charCodeAt(2);
  out[7] = type.charCodeAt(3);
  out.set(data, 8);
  writeU32BE(out, 8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function deflateStoredZlib(raw: Uint8Array): Uint8Array {
  const maxBlock = 65535;
  const blocks = Math.max(1, Math.ceil(raw.length / maxBlock));
  const out = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let pos = 2;
  let src = 0;
  for (let b = 0; b < blocks; b += 1) {
    const len = Math.min(maxBlock, raw.length - src);
    const nlen = (~len) & 0xffff;
    out[pos++] = b === blocks - 1 ? 1 : 0;
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    if (len > 0) {
      out.set(raw.subarray(src, src + len), pos);
      pos += len;
      src += len;
    }
  }
  writeU32BE(out, pos, adler32(raw));
  return out;
}

const B64_ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function demoBytesToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  let part = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const trip = (b0 << 16) | (b1 << 8) | b2;
    part += B64_ALPHA[(trip >>> 18) & 63];
    part += B64_ALPHA[(trip >>> 12) & 63];
    part += i + 1 < bytes.length ? B64_ALPHA[(trip >>> 6) & 63] : "=";
    part += i + 2 < bytes.length ? B64_ALPHA[trip & 63] : "=";
    if (part.length >= 16_384) {
      chunks.push(part);
      part = "";
    }
  }
  if (part) chunks.push(part);
  return chunks.join("");
}

/** Encodes a palette-indexed pixel buffer (`width * height` bytes, values `0..15`) into a valid PNG. */
export function encodeIndexedPng(width: number, height: number, pixels: Uint8Array): Uint8Array {
  const stride = width + 1;
  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    raw.set(pixels.subarray(y * width, (y + 1) * width), rowOff + 1);
  }
  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdrData = new Uint8Array(13);
  writeU32BE(ihdrData, 0, width);
  writeU32BE(ihdrData, 4, height);
  ihdrData[8] = 8;
  ihdrData[9] = 3;
  const ihdr = makeChunk("IHDR", ihdrData);

  const plteData = new Uint8Array(DEMO_PNG_PALETTE.length * 3);
  for (let i = 0; i < DEMO_PNG_PALETTE.length; i += 1) {
    const [r, g, b] = DEMO_PNG_PALETTE[i]!;
    plteData[i * 3] = r;
    plteData[i * 3 + 1] = g;
    plteData[i * 3 + 2] = b;
  }
  const plte = makeChunk("PLTE", plteData);
  const idat = makeChunk("IDAT", deflateStoredZlib(raw));
  const iend = makeChunk("IEND", new Uint8Array(0));

  const out = new Uint8Array(sig.length + ihdr.length + plte.length + idat.length + iend.length);
  let off = 0;
  for (const part of [sig, ihdr, plte, idat, iend]) {
    out.set(part, off);
    off += part.length;
  }
  return out;
}

export class DemoPixelCanvas {
  readonly width: number;
  readonly height: number;
  readonly buf: Uint8Array;

  constructor(width: number, height: number, fillColor: number) {
    this.width = width;
    this.height = height;
    this.buf = new Uint8Array(width * height);
    this.buf.fill(fillColor);
  }

  fillRect(x: number, y: number, w: number, h: number, color: number): void {
    const x0 = Math.max(0, Math.floor(x));
    const y0 = Math.max(0, Math.floor(y));
    const x1 = Math.min(this.width, Math.ceil(x + w));
    const y1 = Math.min(this.height, Math.ceil(y + h));
    for (let row = y0; row < y1; row += 1) {
      this.buf.fill(color, row * this.width + x0, row * this.width + x1);
    }
  }

  strokeRect(x: number, y: number, w: number, h: number, color: number, thickness = 1): void {
    this.fillRect(x, y, w, thickness, color);
    this.fillRect(x, y + h - thickness, w, thickness, color);
    this.fillRect(x, y, thickness, h, color);
    this.fillRect(x + w - thickness, y, thickness, h, color);
  }

  drawCircleRing(cx: number, cy: number, radius: number, color: number, thickness = 2): void {
    const rOuterSq = (radius + thickness * 0.5) ** 2;
    const rInnerSq = Math.max(0, radius - thickness * 0.5) ** 2;
    const minY = Math.max(0, Math.floor(cy - radius - thickness));
    const maxY = Math.min(this.height - 1, Math.ceil(cy + radius + thickness));
    const minX = Math.max(0, Math.floor(cx - radius - thickness));
    const maxX = Math.min(this.width - 1, Math.ceil(cx + radius + thickness));
    for (let y = minY; y <= maxY; y += 1) {
      const dy = y - cy;
      for (let x = minX; x <= maxX; x += 1) {
        const d2 = (x - cx) * (x - cx) + dy * dy;
        if (d2 >= rInnerSq && d2 <= rOuterSq) this.buf[y * this.width + x] = color;
      }
    }
  }

  drawText(text: string, x: number, y: number, color: number, scale = 1): void {
    const clean = text.toUpperCase();
    let cx = Math.floor(x);
    const cy = Math.floor(y);
    const advance = 6 * scale;
    for (let i = 0; i < clean.length; i += 1) {
      const glyph = FONT_5X7[clean[i]!] ?? FONT_5X7[" "]!;
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row] ?? 0;
        for (let col = 0; col < 5; col += 1) {
          if ((bits & (1 << (4 - col))) !== 0) {
            this.fillRect(cx + col * scale, cy + row * scale, scale, scale, color);
          }
        }
      }
      cx += advance;
    }
  }

  drawCursor(nx: number, ny: number): void {
    const x = Math.round(nx * this.width);
    const y = Math.round(ny * this.height);
    const rows = [1, 2, 3, 4, 5, 6, 7, 8, 9, 5, 3, 2];
    for (let dy = 0; dy < rows.length; dy += 1) {
      this.fillRect(x - 1, y + dy - 1, rows[dy]! + 2, 3, 1);
    }
    for (let dy = 0; dy < rows.length; dy += 1) {
      this.fillRect(x, y + dy, rows[dy]!, 1, 3);
    }
  }
}
