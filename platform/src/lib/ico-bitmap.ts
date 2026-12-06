/**
 * A bitmap inside an ICO file, as a PNG: most universities' `/favicon.ico` holds bitmaps, not PNGs, and we serve only
 * PNG, JPEG, WebP and SVG (`lib/favicon.ts`). Pure and synchronous, so it runs the same in a Worker and in Node: the PNG
 * is written with stored (uncompressed) deflate blocks, which every PNG reader takes, and an icon is small.
 *
 * Read: a `BITMAPINFOHEADER` of 1, 4, 8, 24 or 32 bits a pixel, uncompressed (`BI_RGB`, or `BI_BITFIELDS` at 32 bits,
 * read as BGRA), rows bottom-up, then the 1-bit AND mask that makes a pixel transparent. A 32-bit bitmap carries its own
 * alpha; one whose alpha is all zero uses the mask, as Windows does. Anything else is refused (null).
 */

/** The largest bitmap decoded, in pixels a side: an ICO entry is at most 256. */
const MAX_SIDE = 256;

export interface Bitmap {
  width: number;
  height: number;
  /** RGBA, top row first. */
  rgba: Uint8Array;
}

/** A `BITMAPINFOHEADER` bitmap and its AND mask, as an ICO entry holds them; null when it is not one this reads. */
export function decodeIcoBitmap(data: Uint8Array): Bitmap | null {
  if (data.length < 40) return null;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const headerSize = view.getUint32(0, true);
  if (headerSize < 40 || headerSize > data.length) return null;
  const width = view.getInt32(4, true);
  // The height counts the AND mask too: twice the picture's.
  const height = view.getInt32(8, true) / 2;
  const bits = view.getUint16(14, true);
  const compression = view.getUint32(16, true);
  const colorsUsed = view.getUint32(32, true);
  if (!Number.isInteger(height) || width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE) return null;
  if (![1, 4, 8, 24, 32].includes(bits)) return null;
  if (!(compression === 0 || (compression === 3 && bits === 32))) return null;

  const paletteSize = bits <= 8 ? colorsUsed || 1 << bits : 0;
  // With BI_BITFIELDS, three masks follow a 40-byte header.
  const paletteAt = headerSize + (compression === 3 && headerSize === 40 ? 12 : 0);
  const pixelsAt = paletteAt + paletteSize * 4;
  const stride = Math.ceil((width * bits) / 32) * 4;
  const maskStride = Math.ceil(width / 32) * 4;
  const maskAt = pixelsAt + stride * height;
  if (paletteSize > 256 || maskAt > data.length) return null;
  // Some ICOs leave the mask out of a 32-bit entry: its alpha is all there is.
  const hasMask = maskAt + maskStride * height <= data.length;
  if (!hasMask && bits !== 32) return null;

  const rgba = new Uint8Array(width * height * 4);
  let anyAlpha = false;
  for (let y = 0; y < height; y++) {
    const row = pixelsAt + (height - 1 - y) * stride;
    for (let x = 0; x < width; x++) {
      const out = (y * width + x) * 4;
      let b: number,
        g: number,
        r: number,
        a = 255;
      if (bits === 32 || bits === 24) {
        const at = row + x * (bits / 8);
        b = data[at];
        g = data[at + 1];
        r = data[at + 2];
        if (bits === 32) {
          a = data[at + 3];
          if (a !== 0) anyAlpha = true;
        }
      } else {
        const bit = x * bits;
        const byte = data[row + (bit >> 3)];
        const index = (byte >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
        if (index >= paletteSize) return null;
        const p = paletteAt + index * 4;
        b = data[p];
        g = data[p + 1];
        r = data[p + 2];
      }
      rgba[out] = r;
      rgba[out + 1] = g;
      rgba[out + 2] = b;
      rgba[out + 3] = a;
    }
  }
  // The mask, where the bitmap has no alpha of its own: a set bit is a transparent pixel.
  if (hasMask && !(bits === 32 && anyAlpha)) {
    for (let y = 0; y < height; y++) {
      const row = maskAt + (height - 1 - y) * maskStride;
      for (let x = 0; x < width; x++) {
        const transparent = (data[row + (x >> 3)] >> (7 - (x & 7))) & 1;
        rgba[(y * width + x) * 4 + 3] = transparent ? 0 : 255;
      }
    }
  }
  return { width, height, rgba };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(parts: Uint8Array[]): number {
  let c = 0xffffffff;
  for (const part of parts) for (const byte of part) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The bytes in a zlib stream of stored deflate blocks: no compression, just framing. */
function zlibStored(raw: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(raw.length / 65535));
  const out = new Uint8Array(2 + raw.length + blocks * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let at = 2;
  for (let i = 0; i < blocks; i++) {
    const chunk = raw.subarray(i * 65535, Math.min(raw.length, (i + 1) * 65535));
    out[at] = i === blocks - 1 ? 1 : 0;
    out[at + 1] = chunk.length & 0xff;
    out[at + 2] = chunk.length >> 8;
    out[at + 3] = ~chunk.length & 0xff;
    out[at + 4] = (~chunk.length >> 8) & 0xff;
    out.set(chunk, at + 5);
    at += 5 + chunk.length;
  }
  let a = 1;
  let b = 0;
  for (const byte of raw) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }
  new DataView(out.buffer).setUint32(at, ((b << 16) | a) >>> 0);
  return out;
}

function chunk(type: string, body: Uint8Array): Uint8Array {
  const name = new TextEncoder().encode(type);
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(name, 4);
  out.set(body, 8);
  view.setUint32(8 + body.length, crc32([name, body]));
  return out;
}

/** An RGBA bitmap as a PNG: 8 bits a channel, no filter. */
export function encodePng({ width, height, rgba }: Bitmap): Uint8Array {
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header[8] = 8; // bits a channel
  header[9] = 6; // RGBA
  const raw = new Uint8Array(height * (1 + width * 4));
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (1 + width * 4) + 1);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlibStored(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
