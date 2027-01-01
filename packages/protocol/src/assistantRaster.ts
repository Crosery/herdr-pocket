import type { AssistantAttachmentMime } from "./assistantAttachments.ts";

/** Maximum accepted width/height metadata value (guards malformed/absurd headers). */
export const ATTACHMENT_MAX_DIMENSION_PX = 65_536;

/** Sniffs verified raster MIME type from leading magic bytes; returns null for non-raster/spoofed payloads. */
export function sniffVerifiedRasterMime(buf: Uint8Array): AssistantAttachmentMime | null {
  if (buf.length < 4) return null;

  // Explicitly reject scriptable/executable signatures first.
  const headAscii = String.fromCharCode(...buf.subarray(0, 64))
    .trimStart()
    .toLowerCase();
  if (
    headAscii.startsWith("<svg") ||
    headAscii.startsWith("<?xml") ||
    headAscii.startsWith("<!doctype") ||
    headAscii.startsWith("<html") ||
    headAscii.startsWith("<script") ||
    headAscii.startsWith("#!")
  ) {
    return null;
  }
  // Reject PE ("MZ"), ELF (0x7F "ELF"), ZIP/JAR/APK ("PK\x03\x04"), and Mach-O headers.
  if (
    (buf[0] === 0x4d && buf[1] === 0x5a) ||
    (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) ||
    (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04)
  ) {
    return null;
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a or GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "image/webp";
  }

  return null;
}

/** Extracts pixel width/height from PNG, GIF, WebP, or JPEG header bytes when present. */
export function sniffRasterImageDimensions(
  buf: Uint8Array,
  mime: AssistantAttachmentMime,
): { width: number; height: number } | null {
  try {
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    if (mime === "image/png" && buf.length >= 24) {
      const width = view.getUint32(16, false);
      const height = view.getUint32(20, false);
      if (width > 0 && height > 0 && width <= ATTACHMENT_MAX_DIMENSION_PX && height <= ATTACHMENT_MAX_DIMENSION_PX) {
        return { width, height };
      }
      return null;
    }
    if (mime === "image/gif" && buf.length >= 10) {
      const width = view.getUint16(6, true);
      const height = view.getUint16(8, true);
      if (width > 0 && height > 0 && width <= ATTACHMENT_MAX_DIMENSION_PX && height <= ATTACHMENT_MAX_DIMENSION_PX) {
        return { width, height };
      }
      return null;
    }
    if (mime === "image/webp" && buf.length >= 30) {
      const chunk = String.fromCharCode(buf[12]!, buf[13]!, buf[14]!, buf[15]!);
      if (chunk === "VP8X" && buf.length >= 30) {
        const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
        const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
        if (width > 0 && height > 0 && width <= ATTACHMENT_MAX_DIMENSION_PX && height <= ATTACHMENT_MAX_DIMENSION_PX) {
          return { width, height };
        }
      } else if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = view.getUint16(26, true) & 0x3fff;
        const height = view.getUint16(28, true) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
        const bits = view.getUint32(21, true);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) return { width, height };
      }
      return null;
    }
    if (mime === "image/jpeg" && buf.length >= 10) {
      let offset = 2;
      while (offset + 4 < buf.length) {
        if (buf[offset] !== 0xff) break;
        while (offset < buf.length && buf[offset] === 0xff) offset += 1;
        if (offset >= buf.length) break;
        const marker = buf[offset]!;
        offset += 1;
        if (marker === 0xd9 || marker === 0xda) break;
        if (offset + 2 > buf.length) break;
        const segmentLen = view.getUint16(offset, false);
        if (segmentLen < 2 || offset + segmentLen > buf.length) break;
        const isSof =
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf);
        if (isSof && segmentLen >= 7) {
          const height = view.getUint16(offset + 3, false);
          const width = view.getUint16(offset + 5, false);
          if (width > 0 && height > 0 && width <= ATTACHMENT_MAX_DIMENSION_PX && height <= ATTACHMENT_MAX_DIMENSION_PX) {
            return { width, height };
          }
          return null;
        }
        offset += segmentLen;
      }
    }
  } catch {
    return null;
  }
  return null;
}
