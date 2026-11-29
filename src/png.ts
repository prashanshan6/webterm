// PNG decoding for browser screenshots, and a small encoder used by tests.
// Handles what Chromium emits: 8-bit, non-interlaced, RGB or RGBA (plus grey
// and palette images for completeness).

import { deflateSync, inflateSync } from "node:zlib";

export interface Image {
  width: number;
  height: number;
  /** RGBA, 4 bytes per pixel. */
  data: Uint8Array;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function decodePng(file: Uint8Array): Image {
  for (let i = 0; i < 8; i++) if (file[i] !== SIGNATURE[i]) throw new Error("not a PNG file");
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);

  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette: Uint8Array | undefined;
  let transparency: Uint8Array | undefined;
  const idat: Uint8Array[] = [];

  for (let offset = 8; offset + 8 <= file.length; ) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(file[offset + 4]!, file[offset + 5]!, file[offset + 6]!, file[offset + 7]!);
    const body = file.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      bitDepth = body[8]!;
      colorType = body[9]!;
      interlace = body[12]!;
    } else if (type === "PLTE") palette = body;
    else if (type === "tRNS") transparency = body;
    else if (type === "IDAT") idat.push(body);
    else if (type === "IEND") break;
    offset += 12 + length;
  }

  if (bitDepth !== 8) throw new Error(`unsupported PNG bit depth ${bitDepth}`);
  if (interlace !== 0) throw new Error("interlaced PNG is not supported");
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colorType];
  if (!channels) throw new Error(`unsupported PNG colour type ${colorType}`);

  const stride = width * channels;
  const raw = inflateSync(idat.length === 1 ? idat[0]! : Buffer.concat(idat));
  if (raw.length < (stride + 1) * height) throw new Error("truncated PNG data");

  // Undo the per-row filters in place.
  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    const up = dst - stride;
    switch (filter) {
      case 0:
        for (let i = 0; i < stride; i++) pixels[dst + i] = raw[src + i]!;
        break;
      case 1:
        for (let i = 0; i < stride; i++) {
          const left = i >= channels ? pixels[dst + i - channels]! : 0;
          pixels[dst + i] = raw[src + i]! + left;
        }
        break;
      case 2:
        for (let i = 0; i < stride; i++) pixels[dst + i] = raw[src + i]! + (y > 0 ? pixels[up + i]! : 0);
        break;
      case 3:
        for (let i = 0; i < stride; i++) {
          const left = i >= channels ? pixels[dst + i - channels]! : 0;
          const above = y > 0 ? pixels[up + i]! : 0;
          pixels[dst + i] = raw[src + i]! + ((left + above) >> 1);
        }
        break;
      case 4:
        for (let i = 0; i < stride; i++) {
          const left = i >= channels ? pixels[dst + i - channels]! : 0;
          const above = y > 0 ? pixels[up + i]! : 0;
          const corner = y > 0 && i >= channels ? pixels[up + i - channels]! : 0;
          const p = left + above - corner;
          const pa = Math.abs(p - left), pb = Math.abs(p - above), pc = Math.abs(p - corner);
          pixels[dst + i] = raw[src + i]! + (pa <= pb && pa <= pc ? left : pb <= pc ? above : corner);
        }
        break;
      default:
        throw new Error(`bad PNG filter ${filter}`);
    }
  }

  if (colorType === 6) return { width, height, data: pixels };

  const data = new Uint8Array(width * height * 4);
  for (let i = 0, o = 0; i < width * height; i++, o += 4) {
    if (colorType === 2) {
      data[o] = pixels[i * 3]!;
      data[o + 1] = pixels[i * 3 + 1]!;
      data[o + 2] = pixels[i * 3 + 2]!;
      data[o + 3] = 255;
    } else if (colorType === 0) {
      data[o] = data[o + 1] = data[o + 2] = pixels[i]!;
      data[o + 3] = 255;
    } else if (colorType === 4) {
      data[o] = data[o + 1] = data[o + 2] = pixels[i * 2]!;
      data[o + 3] = pixels[i * 2 + 1]!;
    } else {
      const index = pixels[i]!;
      data[o] = palette![index * 3]!;
      data[o + 1] = palette![index * 3 + 1]!;
      data[o + 2] = palette![index * 3 + 2]!;
      data[o + 3] = transparency && index < transparency.length ? transparency[index]! : 255;
    }
  }
  return { width, height, data };
}

let crcTable: Uint32Array | undefined;

function crc32(bytes: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]!) & 255]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Encode RGBA pixels as a PNG. */
export function encodePng(image: Image): Uint8Array {
  const { width, height, data } = image;
  const raw = new Uint8Array((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw.set(data.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  }
  const chunk = (type: string, body: Uint8Array): Uint8Array => {
    const out = new Uint8Array(12 + body.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, body.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(body, 8);
    view.setUint32(8 + body.length, crc32(out.subarray(4, 8 + body.length)));
    return out;
  };
  const header = new Uint8Array(13);
  const headerView = new DataView(header.buffer);
  headerView.setUint32(0, width);
  headerView.setUint32(4, height);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Uint8Array.from(SIGNATURE),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", new Uint8Array(0)),
  ]);
}
