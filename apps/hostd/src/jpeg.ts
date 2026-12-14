export function sniffJpegDimensions(buf: Buffer): [number, number] {
  let i = 2;
  while (i + 1 < buf.length) {
    if (buf[i] !== 0xff) {
      i += 1;
      continue;
    }
    while (i < buf.length && buf[i] === 0xff) i += 1;
    if (i >= buf.length) break;
    const marker = buf[i]!;
    i += 1;
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) continue;
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      if (i + 7 <= buf.length) {
        return [buf.readUInt16BE(i + 5), buf.readUInt16BE(i + 3)];
      }
      break;
    }
    if (i + 2 <= buf.length) {
      const segLen = buf.readUInt16BE(i);
      if (segLen < 2) break;
      i += segLen;
    } else {
      break;
    }
  }
  return [0, 0];
}
