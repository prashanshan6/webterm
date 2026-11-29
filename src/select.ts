// Select mode: which cells a drag selects, and the text they hold.
//
// A selection follows the page's text order, as it does in a browser: it is
// the text between the two ends of the drag in the order the page holds it,
// not everything on the screen rows in between. Dragging down a column
// selects that column only, whatever sits beside it.

import { ATTR_CONTINUATION, ATTR_PICTURE, type CellBlock, type Grid, type TextMap } from "./grid.ts";

export interface Cell {
  col: number;
  row: number;
}

/** A half-open range of text-order positions. */
type Span = [number, number];

/**
 * The cells selected by a drag from one cell to another, in text order.
 * A character under either end is included, whichever way the drag went.
 */
export function selectedCells(grid: Grid, anchor: Cell, focus: Cell): number[] {
  const map = grid.textMap;
  if (!map) return [];
  const a = endSpan(grid, anchor);
  const f = endSpan(grid, focus);
  if (!a || !f) return [];
  const from = Math.min(a[0], f[0]);
  const to = Math.max(a[1], f[1]);
  if (to <= from) return [];
  const { order } = map;
  const cells: number[] = [];
  for (let i = 0; i < order.length; i++) if (order[i]! >= from && order[i]! < to) cells.push(i);
  return cells.sort((x, y) => order[x]! - order[y]! || x - y);
}

/**
 * What one end of a drag stands for. On a character, that character. On no
 * character, a gap between characters, found the way a browser finds one:
 * starting from the whole page, step into whichever box inside it is nearest
 * the pointer, again and again, and take the nearest text in the last. A
 * pointer past the end of a short line, or in the padding of a panel,
 * therefore stays with that panel instead of jumping to whatever text is
 * beside it.
 */
function endSpan(grid: Grid, cell: Cell): Span | null {
  const map = grid.textMap!;
  const { order } = map;
  if (cell.row < 0 || cell.row >= grid.rows || cell.col < 0 || cell.col >= grid.cols) return null;
  const here = order[cell.row * grid.cols + cell.col]!;
  if (here >= 0) return [here, here + 1];

  const { present, children, parents } = indexOf(map);
  // The boxes the pointer is certainly in: the topmost opaque one under it
  // and everything around that. A dialog over a page is the case that
  // matters; the page behind it also contains the pointer.
  const inside = new Set<number>();
  for (let id = map.owner?.[cell.row * grid.cols + cell.col] ?? -1; id >= 0 && !inside.has(id); id = parents.get(id) ?? -1) inside.add(id);
  const hasText = (block: CellBlock) => {
    const at = lowerBound(present, block.from);
    return at < present.length && present[at]! < block.to;
  };
  let from = 0;
  let to = Infinity;
  let level = children.get(-1) ?? [];
  for (;;) {
    const certain = level.find((block) => inside.has(block.id));
    if (certain && hasText(certain)) {
      from = certain.from;
      to = certain.to;
      level = children.get(certain.id) ?? [];
      continue;
    }
    let best: CellBlock | null = null;
    let bestDistance = Infinity;
    let bestArea = Infinity;
    for (const block of level) {
      if (!hasText(block)) continue;
      const distance = distanceTo(cell, block);
      const area = (block.col1 - block.col0 + 1) * (block.row1 - block.row0 + 1);
      if (distance < bestDistance || (distance === bestDistance && area < bestArea)) {
        best = block;
        bestDistance = distance;
        bestArea = area;
      }
    }
    // Text of this box that is in none of the boxes inside it.
    const boxes = level;
    const lo = from;
    const hi = to;
    const loose = (value: number) => value >= lo && value < hi && !within(boxes, value);
    if (!best || looseDistance(grid, cell, loose) < bestDistance) return gapNear(grid, cell, loose);
    from = best.from;
    to = best.to;
    level = children.get(best.id) ?? [];
  }
}

/** Distance from a cell to a box, in cell widths; a cell is twice as tall as wide. */
function distanceTo(cell: Cell, block: CellBlock): number {
  const dx = Math.max(block.col0 - cell.col, 0, cell.col - block.col1);
  const dy = Math.max(block.row0 - cell.row, 0, cell.row - block.row1);
  return dx + 2 * dy;
}

function looseDistance(grid: Grid, cell: Cell, wanted: (order: number) => boolean): number {
  const { order } = grid.textMap!;
  let best = Infinity;
  for (let i = 0; i < order.length; i++) {
    if (order[i]! < 0 || !wanted(order[i]!)) continue;
    const distance = Math.abs((i % grid.cols) - cell.col) + 2 * Math.abs(Math.floor(i / grid.cols) - cell.row);
    if (distance < best) best = distance;
  }
  return best;
}

/**
 * The gap nearest a cell among the wanted text. On the row the cell is in:
 * just after the text to its left or just before the text to its right,
 * whichever is nearer. With no such text on that row, the closest row that
 * has some: the end of its line if it is above the pointer, the start if it
 * is below.
 */
function gapNear(grid: Grid, cell: Cell, wanted: (order: number) => boolean): Span | null {
  const { order } = grid.textMap!;
  const { cols, rows } = grid;
  const inRow = (row: number): Span | null => {
    const has = (col: number) => col >= 0 && col < cols && order[row * cols + col]! >= 0 && wanted(order[row * cols + col]!);
    let col = -1;
    for (let distance = 0; distance < cols && col < 0; distance++) {
      // To the left first: at equal distance, the end of the text before
      // the pointer wins over the start of the text after it.
      if (has(cell.col - distance)) col = cell.col - distance;
      else if (has(cell.col + distance)) col = cell.col + distance;
    }
    if (col < 0) return null;
    if (row < cell.row) while (has(col + 1)) col++;
    if (row > cell.row) while (has(col - 1)) col--;
    const value = order[row * cols + col]!;
    const after = row < cell.row || (row === cell.row && col < cell.col);
    return after ? [value + 1, value + 1] : [value, value];
  };
  for (let distance = 0; distance < rows; distance++) {
    const above = cell.row - distance >= 0 ? inRow(cell.row - distance) : null;
    if (above) return above;
    const below = distance > 0 && cell.row + distance < rows ? inRow(cell.row + distance) : null;
    if (below) return below;
  }
  return null;
}

interface MapIndex {
  /** The order of every cell that shows text, ascending. */
  present: Int32Array;
  /** The boxes directly inside each box, by id, ascending by position; -1 holds the outermost. */
  children: Map<number, CellBlock[]>;
  /** The id of the box each box is inside. */
  parents: Map<number, number>;
}

const indexes = new WeakMap<TextMap, MapIndex>();

function indexOf(map: TextMap): MapIndex {
  let index = indexes.get(map);
  if (index) return index;
  const present = map.order.filter((value) => value >= 0).sort();
  const ids = new Set(map.blocks.map((block) => block.id));
  const children = new Map<number, CellBlock[]>();
  const parents = new Map<number, number>();
  for (const block of map.blocks) {
    const parent = ids.has(block.parent) && block.parent !== block.id ? block.parent : -1;
    parents.set(block.id, parent);
    let list = children.get(parent);
    if (!list) children.set(parent, (list = []));
    list.push(block);
  }
  for (const list of children.values()) list.sort((a, b) => a.from - b.from);
  index = { present, children, parents };
  indexes.set(map, index);
  return index;
}

/** The first index whose value is not below the target. */
function lowerBound(sorted: Int32Array, target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Whether a position falls inside one of some boxes, which are sorted and do not overlap. */
function within(boxes: CellBlock[], value: number): boolean {
  let lo = 0;
  let hi = boxes.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (boxes[mid]!.from <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 && value < boxes[lo - 1]!.to;
}

/**
 * The text held by selected cells, as returned by `selectedCells`. A line
 * the page wrapped comes out as one line, as it would from a browser;
 * separate lines stay separate, with one blank line where the page left a
 * gap between them.
 */
export function selectionText(grid: Grid, cells: number[]): string {
  const order = grid.textMap?.order;
  const { cols } = grid;
  let out = "";
  let previous = -1;
  for (const i of cells) {
    if (grid.attr[i]! & ATTR_CONTINUATION) continue;
    if (previous >= 0) {
      const row = Math.floor(i / cols);
      const previousRow = Math.floor(previous / cols);
      if (row !== previousRow) {
        const step = order ? order[i]! - order[previous]! : 0;
        if (step === 1) {
          // One word, broken across two lines.
        } else if (step === 2) {
          out += " "; // wrapped at a space, which was not laid out
        } else {
          out += row > previousRow + 1 ? "\n\n" : "\n";
        }
      } else {
        const wide = (i % cols) - (previous % cols) === 2 && (grid.attr[previous + 1]! & ATTR_CONTINUATION) !== 0;
        if (i !== previous + 1 && !wide) out += " ";
      }
    }
    const ch = grid.ch[i]!;
    out += grid.attr[i]! & ATTR_PICTURE || ch === "▀" || ch === "" ? " " : ch;
    previous = i;
  }
  return out
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}
