// The terminal cell buffer and its conversion to escape sequences.

import { to16, to256 } from "./color.ts";

export const ATTR_BOLD = 1;
export const ATTR_ITALIC = 2;
export const ATTR_UNDERLINE = 4;
export const ATTR_INVERSE = 8;
/** Second cell of a double-width character; nothing is printed for it. */
export const ATTR_CONTINUATION = 16;
/**
 * Use the terminal's default background instead of `bg`. With a picture
 * placed underneath the text layer, this is what lets it show through.
 */
export const ATTR_DEFAULT_BG = 32;
/**
 * The cell holds no text and shows the page picture. Unless it also has
 * ATTR_DEFAULT_BG, the picture was drawn into the cell itself and printing
 * anything there would erase it.
 */
export const ATTR_PICTURE = 64;

export type ColorMode = "truecolor" | "256" | "16" | "none";

// Text from a web page must never be able to give the terminal orders. The
// characters that can: C0 controls (ESC starts every escape sequence, BEL
// ends some), DEL, and the C1 controls, which some terminals accept as
// one-character forms of the same sequences. Bidirectional overrides are
// removed too, since they can make text read as something it is not.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
const DIRECTION_MARKS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** What a cell may hold: the text given, with anything a terminal would act on taken out. */
function cellText(ch: string): string {
  if (ch.length === 1) {
    const code = ch.charCodeAt(0);
    if (code >= 0x20 && code < 0x7f) return ch;
  }
  if (!UNSAFE.test(ch)) return ch;
  // A control character becomes a space, so the cell stays one cell wide.
  return ch.replace(DIRECTION_MARKS, "").replace(CONTROLS, " ") || " ";
}

/**
 * Text that is safe to print outside the cell grid (a log line, an error
 * message): control characters are replaced, line breaks and tabs kept.
 */
export function plainText(text: string): string {
  return text.replace(DIRECTION_MARKS, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "?");
}

/** A box of the page in cells, with the text-order positions of the text inside it (-1 if none). */
export interface CellBlock {
  col0: number;
  col1: number;
  row0: number;
  row1: number;
  from: number;
  to: number;
  id: number;
  /** The id of the box this one is inside, or -1. */
  parent: number;
}

/**
 * Where the text in a grid of page cells stands in the page's text order:
 * what a selection needs to follow the page the way a browser does, instead
 * of sweeping across whole screen rows.
 */
export interface TextMap {
  /** For each cell, the position of its character in the page's text; -1 for none. */
  order: Int32Array;
  blocks: CellBlock[];
  /** For each cell, the id of the topmost opaque box covering it; -1 if unknown. */
  owner?: Int32Array;
}

export class Grid {
  readonly ch: string[];
  readonly fg: Uint32Array;
  readonly bg: Uint32Array;
  readonly attr: Uint8Array;
  /** Present on a grid composed from a page. */
  textMap?: TextMap;

  constructor(
    readonly cols: number,
    readonly rows: number,
  ) {
    const size = cols * rows;
    this.ch = new Array<string>(size).fill(" ");
    this.fg = new Uint32Array(size).fill(0xffffff);
    this.bg = new Uint32Array(size);
    this.attr = new Uint8Array(size);
  }

  set(row: number, col: number, ch: string, fg: number, bg: number, attr = 0): void {
    if (row < 0 || row >= this.rows || col < 0 || col >= this.cols) return;
    const i = row * this.cols + col;
    this.ch[i] = cellText(ch);
    this.fg[i] = fg;
    this.bg[i] = bg;
    this.attr[i] = attr;
  }

  /** Write a string of single-width characters, clipped to the row. */
  write(row: number, col: number, text: string, fg: number, bg: number, attr = 0): void {
    let c = col;
    for (const ch of text) this.set(row, c++, ch, fg, bg, attr);
  }

  /** Copy another grid in at a row offset. */
  blit(source: Grid, rowOffset: number): void {
    for (let row = 0; row < source.rows; row++) {
      const target = row + rowOffset;
      if (target < 0 || target >= this.rows) continue;
      for (let col = 0; col < Math.min(source.cols, this.cols); col++) {
        const from = row * source.cols + col;
        const to = target * this.cols + col;
        this.ch[to] = source.ch[from]!;
        this.fg[to] = source.fg[from]!;
        this.bg[to] = source.bg[from]!;
        this.attr[to] = source.attr[from]!;
      }
    }
  }

  /** Plain text of the grid, one line per row, trailing spaces removed. */
  toText(): string {
    const lines: string[] = [];
    for (let row = 0; row < this.rows; row++) {
      let line = "";
      for (let col = 0; col < this.cols; col++) {
        const i = row * this.cols + col;
        if (this.attr[i]! & ATTR_CONTINUATION) continue;
        const ch = this.ch[i]!;
        line += ch === "▀" ? " " : ch;
      }
      lines.push(line.trimEnd());
    }
    return lines.join("\n");
  }
}

function colorCode(color: number, background: boolean, mode: ColorMode): string {
  if (mode === "truecolor") {
    return `${background ? 48 : 38};2;${(color >> 16) & 255};${(color >> 8) & 255};${color & 255}`;
  }
  if (mode === "256") return `${background ? 48 : 38};5;${to256(color)}`;
  const index = to16(color);
  return String(index < 8 ? (background ? 40 : 30) + index : (background ? 100 : 90) + index - 8);
}

const DEFAULT_BG = -2;

/** Tracks the terminal's current SGR state so only changes are emitted. */
class Pen {
  private fg = -1;
  private bg = -1;
  private attr = -1;

  constructor(private mode: ColorMode) {}

  reset(): void {
    this.fg = this.bg = this.attr = -1;
  }

  move(fg: number, bg: number, attr: number): string {
    const style = attr & (ATTR_BOLD | ATTR_ITALIC | ATTR_UNDERLINE | ATTR_INVERSE);
    const codes: string[] = [];
    if (style !== this.attr) {
      // Attributes cannot all be switched off individually on every
      // terminal, so reset and reapply everything.
      codes.push("0");
      if (style & ATTR_BOLD) codes.push("1");
      if (style & ATTR_ITALIC) codes.push("3");
      if (style & ATTR_UNDERLINE) codes.push("4");
      if (style & ATTR_INVERSE) codes.push("7");
      this.attr = style;
      this.fg = this.bg = -1;
    }
    if (this.mode !== "none") {
      if (fg !== this.fg) {
        codes.push(colorCode(fg, false, this.mode));
        this.fg = fg;
      }
      const background = attr & ATTR_DEFAULT_BG ? DEFAULT_BG : bg;
      if (background !== this.bg) {
        codes.push(background === DEFAULT_BG ? "49" : colorCode(bg, true, this.mode));
        this.bg = background;
      }
    }
    return codes.length ? `\x1b[${codes.join(";")}m` : "";
  }
}

function sameCell(a: Grid, b: Grid, i: number): boolean {
  return a.ch[i] === b.ch[i] && a.fg[i] === b.fg[i] && a.bg[i] === b.bg[i] && a.attr[i] === b.attr[i];
}

/**
 * Escape sequences that turn the terminal from showing `previous` into
 * showing `next`. Only changed cells are written, which keeps redraws small
 * over slow links. Pass null to draw everything.
 */
export function renderDiff(previous: Grid | null, next: Grid, mode: ColorMode): string {
  const pen = new Pen(mode);
  const comparable = previous !== null && previous.cols === next.cols && previous.rows === next.rows;
  let out = "";
  for (let row = 0; row < next.rows; row++) {
    let cursorCol = -1;
    for (let col = 0; col < next.cols; col++) {
      const i = row * next.cols + col;
      if (comparable && sameCell(previous!, next, i)) continue;
      const attr = next.attr[i]!;
      if (attr & ATTR_CONTINUATION) continue;
      if (attr & ATTR_PICTURE && !(attr & ATTR_DEFAULT_BG)) continue;
      if (cursorCol !== col) out += `\x1b[${row + 1};${col + 1}H`;
      const ch = next.ch[i]!;
      out += pen.move(next.fg[i]!, next.bg[i]!, attr) + ch;
      // A wide character advances the cursor two cells.
      const wide = col + 1 < next.cols && (next.attr[i + 1]! & ATTR_CONTINUATION) !== 0;
      cursorCol = col + (wide ? 2 : 1);
    }
  }
  return out ? out + "\x1b[0m" : "";
}

/** The whole grid as lines of text with colour codes, for non-interactive output. */
export function renderLines(grid: Grid, mode: ColorMode): string {
  const pen = new Pen(mode);
  const lines: string[] = [];
  for (let row = 0; row < grid.rows; row++) {
    let line = "";
    pen.reset();
    for (let col = 0; col < grid.cols; col++) {
      const i = row * grid.cols + col;
      const attr = grid.attr[i]!;
      if (attr & ATTR_CONTINUATION) continue;
      line += pen.move(grid.fg[i]!, grid.bg[i]!, attr) + grid.ch[i]!;
    }
    lines.push(mode === "none" ? line.trimEnd() : line + "\x1b[0m");
  }
  return lines.join("\n");
}
