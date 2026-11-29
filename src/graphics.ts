// Terminal image protocols: Kitty graphics, iTerm2 inline images, and Sixel.
// Each function returns the escape sequence that draws an image with its
// top-left corner at the cursor.

import { deflateSync } from "node:zlib";
import { encodePng, type Image } from "./png.ts";

/** Copy a horizontal strip out of an image. */
export function cropRows(image: Image, y0: number, y1: number): Image {
  const top = Math.max(0, Math.min(image.height, Math.round(y0)));
  const bottom = Math.max(top, Math.min(image.height, Math.round(y1)));
  return {
    width: image.width,
    height: bottom - top,
    data: image.data.subarray(top * image.width * 4, bottom * image.width * 4),
  };
}

/** Resample to an exact size by averaging the source pixels under each target pixel. */
export function resize(image: Image, width: number, height: number): Image {
  if (image.width === width && image.height === height) return image;
  const out = new Uint8Array(width * height * 4);
  const sx = image.width / width;
  const sy = image.height / height;
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.min(image.height, Math.max(y0 + 1, Math.floor((y + 1) * sy)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.min(image.width, Math.max(x0 + 1, Math.floor((x + 1) * sx)));
      let r = 0, g = 0, b = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * image.width + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) {
          r += image.data[i]!;
          g += image.data[i + 1]!;
          b += image.data[i + 2]!;
        }
      }
      const count = (y1 - y0) * (x1 - x0);
      const o = (y * width + x) * 4;
      out[o] = r / count;
      out[o + 1] = g / count;
      out[o + 2] = b / count;
      out[o + 3] = 255;
    }
  }
  return { width, height, data: out };
}

/** FNV-1a over the pixel bytes; used to tell whether a strip changed. */
export function hashPixels(image: Image): number {
  let hash = 0x811c9dc5;
  const { data } = image;
  for (let i = 0; i < data.length; i++) {
    hash ^= data[i]!;
    hash = Math.imul(hash, 0x01000193);
  }
  // Zero is reserved for "nothing drawn yet".
  return hash >>> 0 || 1;
}

/**
 * Z-index below INT32_MIN / 2: Kitty draws such images underneath cells that
 * have a background colour, so menus and the status bar cover the picture
 * while cells with the default background let it show through behind text.
 */
const KITTY_UNDER_EVERYTHING = -1073741825;

/**
 * Kitty graphics: transmit and place an image scaled to `cols` x `rows`
 * cells. Reusing an id replaces the image previously shown under it.
 */
export function kittyImage(image: Image, id: number, cols: number, rows: number): string {
  const rgb = new Uint8Array(image.width * image.height * 3);
  for (let i = 0, o = 0; i < image.data.length; i += 4) {
    rgb[o++] = image.data[i]!;
    rgb[o++] = image.data[i + 1]!;
    rgb[o++] = image.data[i + 2]!;
  }
  const payload = Buffer.from(deflateSync(rgb)).toString("base64");
  const control = `a=T,f=24,o=z,s=${image.width},v=${image.height},i=${id},p=1,c=${cols},r=${rows},z=${KITTY_UNDER_EVERYTHING},C=1,q=2`;
  let out = "";
  for (let offset = 0; offset < payload.length || offset === 0; offset += 4096) {
    const chunk = payload.slice(offset, offset + 4096);
    const more = offset + 4096 < payload.length ? 1 : 0;
    out += `\x1b_G${offset === 0 ? `${control},` : ""}m=${more};${chunk}\x1b\\`;
  }
  return out;
}

/** Remove every image this program placed. */
export const KITTY_DELETE_ALL = "\x1b_Ga=d,d=A,q=2\x1b\\";

/** iTerm2 inline image (also WezTerm, mintty, VS Code), stretched to the given cells. */
export function itermImage(image: Image, cols: number, rows: number): string {
  const png = Buffer.from(encodePng(image));
  return `\x1b]1337;File=inline=1;size=${png.length};width=${cols};height=${rows};preserveAspectRatio=0:${png.toString("base64")}\x07`;
}

/**
 * Sixel. The picture is reduced to at most 255 colours by median cut over
 * 15-bit colour bins. Interface pages use few colours, so this is usually
 * exact; photographs are approximated.
 */
export function sixelImage(image: Image): string {
  const { width, height, data } = image;
  const pixelCount = width * height;

  const binOf = new Uint16Array(pixelCount);
  const counts = new Uint32Array(32768);
  const sums = new Float64Array(32768 * 3);
  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    const bin = ((data[i]! >> 3) << 10) | ((data[i + 1]! >> 3) << 5) | (data[i + 2]! >> 3);
    binOf[p] = bin;
    counts[bin]!++;
    sums[bin * 3] += data[i]!;
    sums[bin * 3 + 1] += data[i + 1]!;
    sums[bin * 3 + 2] += data[i + 2]!;
  }
  const used: number[] = [];
  for (let bin = 0; bin < 32768; bin++) if (counts[bin]) used.push(bin);

  // Median cut: repeatedly split the group of colours with the widest
  // spread at the point that halves its pixels.
  const channel = (bin: number, c: number) => (bin >> (10 - 5 * c)) & 31;
  interface Box { bins: number[]; axis: number; spread: number }
  const measure = (bins: number[]): Box => {
    let axis = 0;
    let spread = -1;
    for (let c = 0; c < 3; c++) {
      let lo = 31, hi = 0;
      for (const bin of bins) {
        const v = channel(bin, c);
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
      if (hi - lo > spread) {
        spread = hi - lo;
        axis = c;
      }
    }
    return { bins, axis, spread };
  };
  const boxes: Box[] = [measure(used)];
  while (boxes.length < 255) {
    let pick = -1;
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i]!.bins.length > 1 && (pick === -1 || boxes[i]!.spread > boxes[pick]!.spread)) pick = i;
    }
    if (pick === -1) break;
    const box = boxes[pick]!;
    box.bins.sort((a, b) => channel(a, box.axis) - channel(b, box.axis));
    let total = 0;
    for (const bin of box.bins) total += counts[bin]!;
    let cut = 0;
    for (let seen = 0; cut < box.bins.length - 1; cut++) {
      seen += counts[box.bins[cut]!]!;
      if (seen * 2 >= total) break;
    }
    cut = Math.min(box.bins.length - 1, Math.max(1, cut + 1));
    boxes[pick] = measure(box.bins.slice(0, cut));
    boxes.push(measure(box.bins.slice(cut)));
  }

  const indexOfBin = new Int16Array(32768).fill(-1);
  const paletteColor = boxes.map((box, index) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (const bin of box.bins) {
      indexOfBin[bin] = index;
      r += sums[bin * 3]!;
      g += sums[bin * 3 + 1]!;
      b += sums[bin * 3 + 2]!;
      n += counts[bin]!;
    }
    return [r / n, g / n, b / n];
  });

  // Raster attributes: 1:1 pixels and the image size.
  const parts: string[] = [`\x1bP0;1;0q"1;1;${width};${height}`];
  paletteColor.forEach((c, index) => {
    parts.push(`#${index};2;${Math.round((c[0]! * 100) / 255)};${Math.round((c[1]! * 100) / 255)};${Math.round((c[2]! * 100) / 255)}`);
  });

  const columns = new Map<number, Uint8Array>();
  for (let top = 0; top < height; top += 6) {
    columns.clear();
    const bandHeight = Math.min(6, height - top);
    for (let dy = 0; dy < bandHeight; dy++) {
      const rowStart = (top + dy) * width;
      for (let x = 0; x < width; x++) {
        const index = indexOfBin[binOf[rowStart + x]!]!;
        let bits = columns.get(index);
        if (!bits) columns.set(index, (bits = new Uint8Array(width)));
        bits[x]! |= 1 << dy;
      }
    }
    let first = true;
    for (const [index, bits] of columns) {
      // "$" returns to the start of the band to overprint the next colour.
      let line = `${first ? "" : "$"}#${index}`;
      first = false;
      let x = 0;
      while (x < width) {
        const value = bits[x]!;
        let run = 1;
        while (x + run < width && bits[x + run] === value) run++;
        // Trailing blank columns need not be sent.
        if (value === 0 && x + run === width) break;
        const ch = String.fromCharCode(63 + value);
        line += run > 3 ? `!${run}${ch}` : ch.repeat(run);
        x += run;
      }
      parts.push(line);
    }
    parts.push("-");
  }
  parts.push("\x1b\\");
  return parts.join("");
}

/** Decode a Sixel string back to pixels. Used to test the encoder. */
export function decodeSixel(sequence: string): Image {
  const start = sequence.indexOf("q") + 1;
  const end = sequence.lastIndexOf("\x1b\\");
  const body = sequence.slice(start, end);
  const raster = /^"(\d+);(\d+);(\d+);(\d+)/.exec(body);
  if (!raster) throw new Error("sixel image has no raster attributes");
  const width = Number(raster[3]);
  const height = Number(raster[4]);
  const data = new Uint8Array(width * height * 4);
  const palette = new Map<number, [number, number, number]>();
  let color: [number, number, number] = [0, 0, 0];
  let x = 0;
  let top = 0;
  let i = raster[0].length;
  const plot = (value: number, count: number) => {
    for (let n = 0; n < count; n++, x++) {
      for (let bit = 0; bit < 6; bit++) {
        if (!(value & (1 << bit)) || x >= width || top + bit >= height) continue;
        data.set([color[0], color[1], color[2], 255], ((top + bit) * width + x) * 4);
      }
    }
  };
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === "#") {
      const match = /^#(\d+)(?:;2;(\d+);(\d+);(\d+))?/.exec(body.slice(i))!;
      const index = Number(match[1]);
      if (match[2] !== undefined) {
        palette.set(index, [Math.round(Number(match[2]) * 2.55), Math.round(Number(match[3]) * 2.55), Math.round(Number(match[4]) * 2.55)]);
      } else {
        color = palette.get(index) ?? [0, 0, 0];
      }
      i += match[0].length;
    } else if (ch === "!") {
      const match = /^!(\d+)(.)/.exec(body.slice(i))!;
      plot(match[2]!.charCodeAt(0) - 63, Number(match[1]));
      i += match[0].length;
    } else if (ch === "$") {
      x = 0;
      i++;
    } else if (ch === "-") {
      x = 0;
      top += 6;
      i++;
    } else {
      plot(ch.charCodeAt(0) - 63, 1);
      i++;
    }
  }
  return { width, height, data };
}
