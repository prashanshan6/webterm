// Combine a screenshot and a scene into a grid of terminal cells.
//
// Each cell shows either a character drawn from the page's text, or two
// stacked "pixels" using the upper-half-block character, whose foreground and
// background colours are set independently.

import { blendOver, luma, mix, pack, type Rgba } from "./color.ts";
import { ATTR_BOLD, ATTR_CONTINUATION, ATTR_DEFAULT_BG, ATTR_ITALIC, ATTR_PICTURE, ATTR_UNDERLINE, Grid, type CellBlock } from "./grid.ts";
import type { Image } from "./png.ts";
import type { Rect, Scene } from "./scene.ts";
import { charWidth, isPrivateUse } from "./width.ts";

export interface ComposeOptions {
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
  /**
   * How the page picture reaches the screen. "blocks": as half-block
   * characters, which every terminal can show. "under": as an image placed
   * beneath the text layer. "replace": as an image drawn into the cells that
   * have no text.
   */
  picture?: "blocks" | "under" | "replace";
}

const UPPER_HALF = "▀";

/**
 * Average the screenshot down to one colour per half cell: `cols` wide and
 * `rows * 2` tall.
 */
export function downsample(image: Image, cols: number, rows: number): Uint32Array {
  const out = new Uint32Array(cols * rows * 2);
  const blockW = image.width / cols;
  const blockH = image.height / (rows * 2);
  const { data, width } = image;
  for (let py = 0; py < rows * 2; py++) {
    const y0 = Math.floor(py * blockH);
    const y1 = Math.max(y0 + 1, Math.floor((py + 1) * blockH));
    for (let pxl = 0; pxl < cols; pxl++) {
      const x0 = Math.floor(pxl * blockW);
      const x1 = Math.max(x0 + 1, Math.floor((pxl + 1) * blockW));
      let r = 0, g = 0, b = 0;
      for (let y = y0; y < y1; y++) {
        let offset = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, offset += 4) {
          r += data[offset]!;
          g += data[offset + 1]!;
          b += data[offset + 2]!;
        }
      }
      const count = (y1 - y0) * (x1 - x0);
      out[py * cols + pxl] = pack(Math.round(r / count), Math.round(g / count), Math.round(b / count));
    }
  }
  return out;
}

/**
 * The most common colour in a rectangle of the screenshot. A text cell drawn
 * over the picture is filled with this, so that it disappears into the button
 * or panel it sits on; an average would be tinted by any border or edge the
 * cell happens to overlap and show up as an off-colour block.
 */
export function dominantColor(image: Image, x0: number, y0: number, x1: number, y1: number): number {
  return tally(image, x0, y0, x1, y1).color;
}

/**
 * The colour of a rectangle if it is (nearly) one flat colour, otherwise -1.
 * A flat area can be repainted as a blank coloured cell instead of sending
 * that part of the picture again.
 */
export function flatColor(image: Image, x0: number, y0: number, x1: number, y1: number, share = 0.9): number {
  const { color, count, total } = tally(image, x0, y0, x1, y1);
  return count >= total * share ? color : -1;
}

function tally(image: Image, x0: number, y0: number, x1: number, y1: number): { color: number; count: number; total: number } {
  const left = Math.max(0, Math.floor(x0));
  const top = Math.max(0, Math.floor(y0));
  const right = Math.min(image.width, Math.max(left + 1, Math.ceil(x1)));
  const bottom = Math.min(image.height, Math.max(top + 1, Math.ceil(y1)));
  const counts = new Map<number, number>();
  let best = 0;
  let bestCount = 0;
  for (let y = top; y < bottom; y++) {
    let offset = (y * image.width + left) * 4;
    for (let x = left; x < right; x++, offset += 4) {
      const color = pack(image.data[offset]!, image.data[offset + 1]!, image.data[offset + 2]!);
      const count = (counts.get(color) ?? 0) + 1;
      counts.set(color, count);
      if (count > bestCount) {
        bestCount = count;
        best = color;
      }
    }
  }
  return { color: best, count: bestCount, total: (bottom - top) * (right - left) };
}

function close(a: number, b: number): boolean {
  return (
    Math.abs(((a >> 16) & 255) - ((b >> 16) & 255)) <= 4 &&
    Math.abs(((a >> 8) & 255) - ((b >> 8) & 255)) <= 4 &&
    Math.abs((a & 255) - (b & 255)) <= 4
  );
}

export function compose(image: Image, scene: Scene, options: ComposeOptions): Grid {
  const { cols, rows, cellW, cellH } = options;
  const halfH = cellH / 2;
  const pixels = downsample(image, cols, rows);
  // Borders are one CSS pixel wide and vanish when averaged, so they are
  // redrawn at half-cell thickness on top of the downsampled picture.
  const lines = new Int32Array(cols * rows * 2).fill(-1);

  const size = cols * rows;
  const textCh = new Array<string>(size).fill("");
  const textColor = new Array<Rgba | null>(size).fill(null);
  const textOpacity = new Float32Array(size);
  const textAttr = new Uint8Array(size);
  // Where each cell's character stands in the page's text order. Spaces are
  // not drawn as text cells but are recorded here, so that a selection
  // running through them is continuous and copies them.
  const textOrder = new Int32Array(size).fill(-1);
  // The topmost opaque box over each cell: the part of the page a pointer
  // there is in, whatever lies underneath.
  const cellOwner = new Int32Array(size).fill(-1);

  const clearText = (i: number) => {
    textCh[i] = "";
    textAttr[i] = 0;
    textOrder[i] = -1;
  };

  for (const op of scene.ops) {
    if (op.kind === "box") {
      const area = clipRect(op.rect, op.clip);
      if (area.w <= 0 || area.h <= 0) continue;

      if (op.erase) {
        // Cells and half-cells whose centre lies inside the box.
        const c0 = Math.max(0, Math.ceil(area.x / cellW - 0.5));
        const c1 = Math.min(cols - 1, Math.floor((area.x + area.w) / cellW - 0.5));
        const r0 = Math.max(0, Math.ceil(area.y / cellH - 0.5));
        const r1 = Math.min(rows - 1, Math.floor((area.y + area.h) / cellH - 0.5));
        for (let row = r0; row <= r1; row++) {
          for (let col = c0; col <= c1; col++) {
            clearText(row * cols + col);
            cellOwner[row * cols + col] = op.block ?? -1;
          }
        }
        const p0 = Math.max(0, Math.ceil(area.y / halfH - 0.5));
        const p1 = Math.min(rows * 2 - 1, Math.floor((area.y + area.h) / halfH - 0.5));
        for (let py = p0; py <= p1; py++) for (let col = c0; col <= c1; col++) lines[py * cols + col] = -1;
      }

      if (op.border) {
        const { rect } = op;
        const left = Math.floor(rect.x / cellW);
        const right = Math.floor((rect.x + rect.w - 1) / cellW);
        const top = Math.floor(rect.y / halfH);
        const bottom = Math.floor((rect.y + rect.h - 1) / halfH);
        const plot = (py: number, col: number, color: Rgba) => {
          if (py < 0 || py >= rows * 2 || col < 0 || col >= cols) return;
          const cx = (col + 0.5) * cellW;
          const cy = (py + 0.5) * halfH;
          // Stay inside the clip, allowing for the line being drawn thicker
          // than the border really is.
          if (cx < op.clip.x - cellW / 2 || cx > op.clip.x + op.clip.w + cellW / 2) return;
          if (cy < op.clip.y - halfH / 2 || cy > op.clip.y + op.clip.h + halfH / 2) return;
          const i = py * cols + col;
          // A full-strength line half a cell thick reads much heavier than
          // the hairline it stands for, so it is drawn lighter.
          lines[i] = blendOver(color, 0.6, pixels[i]!);
        };
        const [topColor, rightColor, bottomColor, leftColor] = op.border;
        if (leftColor) for (let py = top; py <= bottom; py++) plot(py, left, leftColor);
        if (rightColor) for (let py = top; py <= bottom; py++) plot(py, right, rightColor);
        if (topColor) for (let col = left; col <= right; col++) plot(top, col, topColor);
        if (bottomColor) for (let col = left; col <= right; col++) plot(bottom, col, bottomColor);
      }
      continue;
    }

    const row = Math.round(op.y / cellH);
    if (row < 0 || row >= rows) continue;
    const cy = (row + 0.5) * cellH;
    if (cy < op.clip.y || cy > op.clip.y + op.clip.h) continue;
    let attr = 0;
    if (op.bold) attr |= ATTR_BOLD;
    if (op.italic) attr |= ATTR_ITALIC;
    if (op.underline) attr |= ATTR_UNDERLINE;
    let col = Math.round(op.x / cellW);
    let last = -1;
    const base = op.order ?? -1;
    let offset = 0;
    for (const ch of op.text) {
      const order = base >= 0 ? base + offset : -1;
      offset += ch.length;
      const cp = ch.codePointAt(0)!;
      const width = charWidth(cp);
      if (width === 0) {
        // Combining marks attach to the character before them.
        if (last >= 0 && textCh[last] && cp >= 0x300) textCh[last] += ch;
        continue;
      }
      const cx = (col + width / 2) * cellW;
      const inside = col >= 0 && col + width <= cols && cx >= op.clip.x && cx <= op.clip.x + op.clip.w;
      if (inside) {
        const i = row * cols + col;
        const blank = ch === " " || ch === " " || ch === "\t" || isPrivateUse(cp);
        if (blank) {
          // Spaces only matter when they carry an underline.
          if (op.underline && !textCh[i]) {
            textCh[i] = " ";
            textColor[i] = op.color;
            textOpacity[i] = op.opacity;
            textAttr[i] = attr;
          }
          if ((!textCh[i] || textCh[i] === " ") && !(textAttr[i]! & ATTR_CONTINUATION) && order >= 0) textOrder[i] = order;
        } else {
          textCh[i] = ch;
          textOrder[i] = order;
          textColor[i] = op.color;
          textOpacity[i] = op.opacity;
          textAttr[i] = attr;
          last = i;
          if (width === 2) {
            textCh[i + 1] = "";
            textAttr[i + 1] = ATTR_CONTINUATION;
            textOrder[i + 1] = order;
          }
        }
      }
      col += width;
    }
  }

  const picture = options.picture ?? "blocks";
  const under = picture === "under" ? ATTR_DEFAULT_BG : 0;
  const pixelsPerCol = image.width / cols;
  const pixelsPerRow = image.height / rows;
  const grid = new Grid(cols, rows);
  // Page boxes as the cells whose centre they contain, the same rule that
  // decides which cells an opaque box covers.
  const blocks: CellBlock[] = [];
  for (const block of scene.blocks ?? []) {
    const col0 = Math.min(cols - 1, Math.max(0, Math.ceil(block.x / cellW - 0.5)));
    const row0 = Math.min(rows - 1, Math.max(0, Math.ceil(block.y / cellH - 0.5)));
    // A box thinner than a cell still counts as the cell it is nearest.
    const col1 = Math.max(col0, Math.min(cols - 1, Math.floor((block.x + block.w) / cellW - 0.5)));
    const row1 = Math.max(row0, Math.min(rows - 1, Math.floor((block.y + block.h) / cellH - 0.5)));
    blocks.push({ col0, col1, row0, row1, from: block.from, to: block.to, id: block.id, parent: block.parent });
  }
  grid.textMap = { order: textOrder, blocks, owner: cellOwner };
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const i = row * cols + col;
      const topIndex = row * 2 * cols + col;
      const bottomIndex = topIndex + cols;
      const baseTop = pixels[topIndex]!;
      const baseBottom = pixels[bottomIndex]!;

      if (textAttr[i]! & ATTR_CONTINUATION) {
        grid.set(row, col, "", 0, mix(baseTop, baseBottom, 0.5), ATTR_CONTINUATION | under);
        continue;
      }
      if (textCh[i]) {
        const bg =
          picture === "replace"
            ? dominantColor(image, col * pixelsPerCol, row * pixelsPerRow, (col + 1) * pixelsPerCol, (row + 1) * pixelsPerRow)
            : mix(baseTop, baseBottom, 0.5);
        const color = textColor[i];
        let fg = color ? blendOver(color, textOpacity[i]!, bg) : luma(bg) > 128 ? 0x000000 : 0xffffff;
        // Text that would be invisible against its background (white text
        // over an image that averaged out light, for instance) is nudged.
        if (Math.abs(luma(fg) - luma(bg)) < 24) fg = luma(bg) > 128 ? mix(fg, 0x000000, 0.6) : mix(fg, 0xffffff, 0.6);
        grid.set(row, col, textCh[i]!, fg, bg, textAttr[i]! | under);
        continue;
      }
      if (picture !== "blocks") {
        // The image shows the real pixels here; the colour is kept only so
        // that copies of the grid (tests, text dumps) remain meaningful.
        const color = mix(baseTop, baseBottom, 0.5);
        grid.set(row, col, " ", color, color, ATTR_PICTURE | under);
        continue;
      }
      const top = lines[topIndex]! >= 0 ? lines[topIndex]! : baseTop;
      const bottom = lines[bottomIndex]! >= 0 ? lines[bottomIndex]! : baseBottom;
      if (top === bottom || close(top, bottom)) {
        const color = top === bottom ? top : mix(top, bottom, 0.5);
        grid.set(row, col, " ", color, color, 0);
      } else {
        grid.set(row, col, UPPER_HALF, top, bottom, 0);
      }
    }
  }
  return grid;
}

function clipRect(rect: Rect, clip: Rect): Rect {
  const x = Math.max(rect.x, clip.x);
  const y = Math.max(rect.y, clip.y);
  return {
    x,
    y,
    w: Math.min(rect.x + rect.w, clip.x + clip.w) - x,
    h: Math.min(rect.y + rect.h, clip.y + clip.h) - y,
  };
}
