// Turn a DOMSnapshot into an ordered list of drawing operations in viewport
// pixel coordinates. The screenshot supplies backgrounds and images; this
// supplies everything that has to be drawn as terminal characters.

import { parseColor, type Rgba } from "./color.ts";
import { stringWidth } from "./width.ts";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BoxOp {
  kind: "box";
  rect: Rect;
  clip: Rect;
  /** The box paints an opaque background, hiding text painted before it. */
  erase: boolean;
  /** Border colours for top, right, bottom, left; null where there is none. */
  border: (Rgba | null)[] | null;
  /** The id of the page box this is, or is inside; see TextBlock. */
  block?: number;
}

export interface TextOp {
  kind: "text";
  x: number;
  y: number;
  text: string;
  color: Rgba | null;
  opacity: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  clip: Rect;
  /**
   * Where the first character stands in the page's text order, which is the
   * order a browser selects text in. Character n of the text is at order + n.
   * Absent or negative for text that is decoration and cannot be selected.
   */
  order?: number;
}

export type Op = BoxOp | TextOp;

/**
 * A box of the page (a paragraph, a panel, a table cell, a field) and the
 * range of text-order positions held by the text inside it; both are -1 if
 * it holds none. A pointer that is inside the box but not on a character
 * belongs to that text.
 */
export interface TextBlock extends Rect {
  from: number;
  to: number;
  id: number;
  /** The id of the nearest box this one is inside, or -1. */
  parent: number;
}

export interface Scene {
  ops: Op[];
  scrollX: number;
  scrollY: number;
  blocks?: TextBlock[];
}

/**
 * Text-order positions left unused between two pieces of text that are not
 * one line wrapped onto the next. Within a wrapped line, positions run on
 * (with one skipped where the line broke at a space), which is how a copy
 * can tell a wrapped line from two separate ones.
 */
export const ORDER_GAP = 3;

export interface SceneOptions {
  width: number;
  height: number;
  cellW: number;
  cellH: number;
}

/** Computed style properties requested with the snapshot, in this order. */
export const COMPUTED_STYLES = [
  "color",
  "background-color",
  "background-image",
  "visibility",
  "opacity",
  "font-weight",
  "font-style",
  "text-decoration-line",
  "overflow-x",
  "overflow-y",
  "position",
  "font-family",
  "text-align",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "clip",
  "clip-path",
  "-webkit-text-security",
  "display",
  "white-space-collapse",
  "white-space",
] as const;

const S = Object.fromEntries(COMPUTED_STYLES.map((name, index) => [name, index])) as Record<
  (typeof COMPUTED_STYLES)[number],
  number
>;

export const CELL_FONT_FAMILY = "webterm-cell";

const REPLACED = new Set(["IMG", "VIDEO", "CANVAS", "OBJECT", "EMBED", "svg", "PICTURE"]);
const BUTTON_INPUTS = new Set(["submit", "reset", "button"]);
const PIXEL_ONLY_INPUTS = new Set(["range", "color", "image", "hidden"]);

export function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  return { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) };
}

export interface WrappedLine {
  /** Index of the line's first character in the original text. */
  start: number;
  text: string;
}

/**
 * Wrap text the way a textarea does (`white-space: pre-wrap`): break at
 * newlines and between words, let trailing spaces hang, and split words that
 * are longer than a line.
 */
export function wrapText(text: string, width: number): WrappedLine[] {
  const lines: WrappedLine[] = [];
  const limit = Math.max(1, width);
  let offset = 0;
  for (const paragraph of text.split("\n")) {
    let lineStart = offset;
    let line = "";
    let lineWidth = 0;
    const flush = (nextStart: number) => {
      lines.push({ start: lineStart, text: line });
      lineStart = nextStart;
      line = "";
      lineWidth = 0;
    };
    let position = offset;
    for (const token of paragraph.match(/ +|[^ ]+/g) ?? []) {
      if (token[0] === " ") {
        line += token;
        lineWidth += token.length;
      } else {
        let word = token;
        let wordStart = position;
        let wordWidth = stringWidth(word);
        if (lineWidth > 0 && lineWidth + wordWidth > limit) flush(wordStart);
        while (wordWidth > limit) {
          // Split an over-long word across lines.
          let take = 0;
          let taken = 0;
          for (const ch of word) {
            const w = stringWidth(ch);
            if (taken + w > limit) break;
            taken += w;
            take += ch.length;
          }
          if (take === 0) break;
          line = word.slice(0, take);
          wordStart += take;
          flush(wordStart);
          word = word.slice(take);
          wordWidth = stringWidth(word);
        }
        line += word;
        lineWidth += wordWidth;
      }
      position += token.length;
    }
    lines.push({ start: lineStart, text: line });
    offset += paragraph.length + 1;
  }
  return lines;
}

export interface ControlBox {
  /** Border box in viewport pixels. */
  rect: Rect;
  /** top, right, bottom, left */
  border: number[];
  padding: number[];
}

export function contentBox(control: ControlBox): Rect {
  const { rect, border, padding } = control;
  const x = rect.x + border[3]! + padding[3]!;
  const y = rect.y + border[0]! + padding[0]!;
  return {
    x,
    y,
    w: Math.max(0, rect.w - border[3]! - padding[3]! - border[1]! - padding[1]!),
    h: Math.max(0, rect.h - border[0]! - padding[0]! - border[2]! - padding[2]!),
  };
}

/** Where a single-line control's text starts: vertically centred in its content box. */
export function singleLineOrigin(control: ControlBox, cellH: number): { x: number; y: number } {
  const content = contentBox(control);
  return { x: content.x, y: content.y + (content.h - cellH) / 2 };
}

/**
 * Left edge of the text in a single-line input. Text that fits follows the
 * control's alignment; text that overflows is positioned by the scroll offset.
 */
export function inputTextX(content: Rect, textWidth: number, align: string, scrollLeft: number): number {
  if (textWidth <= content.w) {
    if (align === "center") return content.x + (content.w - textWidth) / 2;
    if (align === "right" || align === "end") return content.x + content.w - textWidth;
  }
  return content.x - scrollLeft;
}

function compareKeys(a: number[], b: number[]): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

const PHASE_BOX = 0;
const PHASE_TEXT = 1;

export function buildScene(snapshot: any, options: SceneOptions): Scene {
  const strings: string[] = snapshot.strings;
  const str = (index: number | undefined): string => (index === undefined || index < 0 ? "" : strings[index] ?? "");
  const keyed: { key: number[]; op: Op }[] = [];
  const viewport: Rect = { x: 0, y: 0, w: options.width, h: options.height };
  const root = snapshot.documents[0];
  const blocks: TextBlock[] = [];
  let nextBlockId = 0;
  // Layout nodes are visited in document order, so a running counter gives
  // every piece of text its place in the order a browser would select it.
  let sequence = 0;
  const claim = (length: number): number => {
    const start = sequence + ORDER_GAP;
    sequence = start + length;
    return start;
  };

  const processDocument = (doc: any, originX: number, originY: number, docClip: Rect, prefix: number[], depth: number, outerBlock: number) => {
    const nodes = doc.nodes;
    const layout = doc.layout;
    const nodeCount: number = nodes.nodeName.length;
    const layoutCount: number = layout.nodeIndex.length;

    const layoutOf = new Int32Array(nodeCount).fill(-1);
    for (let li = 0; li < layoutCount; li++) {
      const ni = layout.nodeIndex[li];
      if (layoutOf[ni] === -1) layoutOf[ni] = li;
    }

    const rare = <T>(data: { index: number[]; value?: T[] } | undefined): Map<number, T | true> => {
      const map = new Map<number, T | true>();
      if (data) data.index.forEach((ni, i) => map.set(ni, data.value ? data.value[i]! : true));
      return map;
    };
    const inputValue = rare<number>(nodes.inputValue);
    const textValue = rare<number>(nodes.textValue);
    const inputChecked = rare(nodes.inputChecked);
    const optionSelected = rare(nodes.optionSelected);
    const contentDocument = rare<number>(nodes.contentDocumentIndex);

    const nodeName = (ni: number) => str(nodes.nodeName[ni]);
    const style = (li: number, property: keyof typeof S) => str(layout.styles[li][S[property]]);
    const px = (li: number, property: keyof typeof S) => parseFloat(style(li, property)) || 0;
    const attribute = (ni: number, name: string): string | undefined => {
      const list: number[] = nodes.attributes[ni] ?? [];
      for (let i = 0; i + 1 < list.length; i += 2) if (str(list[i]) === name) return str(list[i + 1]);
      return undefined;
    };
    const rectOf = (li: number): Rect => {
      const b = layout.bounds[li];
      return { x: b[0] + originX, y: b[1] + originY, w: b[2], h: b[3] };
    };

    // The range of text-order positions inside each node's subtree.
    const spanFrom = new Int32Array(nodeCount).fill(-1);
    const spanTo = new Int32Array(nodeCount).fill(-1);
    const noteSpan = (ni: number, from: number, to: number) => {
      if (ni < 0 || to <= from) return;
      spanFrom[ni] = spanFrom[ni]! < 0 ? from : Math.min(spanFrom[ni]!, from);
      spanTo[ni] = Math.max(spanTo[ni]!, to);
    };
    const boxes: { ni: number; rect: Rect; id: number }[] = [];
    // Text nodes that follow one another inside the same box, with no line
    // break or other box between them, are one run of text: a paragraph
    // with a link or a bold word in it is still one paragraph.
    let lastTextBlock = -2;
    let broken = true;
    // White space was passed over since the last character that was laid
    // out: the space a line wrapped at, usually.
    let skipped = false;
    const blockId = new Int32Array(nodeCount).fill(-1);
    /** The box a node is inside: its nearest ancestor that is one. */
    const blockAround = (ni: number): number => {
      for (let up = nodes.parentIndex[ni]; up >= 0; up = nodes.parentIndex[up]) if (blockId[up]! >= 0) return blockId[up]!;
      return outerBlock;
    };

    const children: number[][] = Array.from({ length: nodeCount }, () => []);
    for (let ni = 0; ni < nodeCount; ni++) {
      const parent = nodes.parentIndex[ni];
      if (parent >= 0) children[parent]!.push(ni);
    }

    // Opacity multiplies down the tree; clipping follows containing blocks.
    const opacityMemo = new Float32Array(nodeCount).fill(-1);
    const opacityOf = (ni: number): number => {
      if (ni < 0) return 1;
      if (opacityMemo[ni]! >= 0) return opacityMemo[ni]!;
      const li = layoutOf[ni]!;
      const own = li >= 0 && nodes.nodeType[ni] === 1 ? parseFloat(style(li, "opacity")) : 1;
      const value = (Number.isNaN(own) ? 1 : own) * opacityOf(nodes.parentIndex[ni]);
      opacityMemo[ni] = value;
      return value;
    };

    const clipMemo = new Map<number, Rect>();
    const childClipMemo = new Map<number, Rect>();
    const clipsChildren = (ni: number, li: number): boolean => {
      const name = nodeName(ni);
      if (name === "HTML" || name === "BODY") return false;
      return style(li, "overflow-x") !== "visible" || style(li, "overflow-y") !== "visible";
    };
    const clipOf = (ni: number): Rect => {
      const hit = clipMemo.get(ni);
      if (hit) return hit;
      const li = layoutOf[ni]!;
      const position = li >= 0 && nodes.nodeType[ni] === 1 ? style(li, "position") : "static";
      let result: Rect;
      if (position === "fixed") {
        result = docClip;
      } else if (position === "absolute") {
        let ancestor = nodes.parentIndex[ni];
        while (ancestor >= 0) {
          const ali = layoutOf[ancestor]!;
          if (ali >= 0 && nodes.nodeType[ancestor] === 1 && style(ali, "position") !== "static") break;
          ancestor = nodes.parentIndex[ancestor];
        }
        result = ancestor >= 0 ? childClipOf(ancestor) : docClip;
      } else {
        const parent = nodes.parentIndex[ni];
        result = parent >= 0 ? childClipOf(parent) : docClip;
      }
      clipMemo.set(ni, result);
      return result;
    };
    const childClipOf = (ni: number): Rect => {
      const hit = childClipMemo.get(ni);
      if (hit) return hit;
      const li = layoutOf[ni]!;
      let result = clipOf(ni);
      if (li >= 0 && nodes.nodeType[ni] === 1 && clipsChildren(ni, li)) result = intersect(result, rectOf(li));
      childClipMemo.set(ni, result);
      return result;
    };

    const isHidden = (li: number): boolean => {
      if (style(li, "visibility") !== "visible") return true;
      const clip = style(li, "clip");
      if (clip && clip !== "auto") return true;
      const clipPath = style(li, "clip-path");
      return clipPath !== "" && clipPath !== "none";
    };

    const pushText = (
      li: number,
      ni: number,
      x: number,
      y: number,
      text: string,
      clip: Rect,
      overrides: Partial<TextOp> = {},
    ) => {
      if (!text) return;
      const weight = style(li, "font-weight");
      const order = overrides.order ?? claim(text.length);
      if (order >= 0) noteSpan(ni, order, order + text.length);
      keyed.push({
        key: [...prefix, layout.paintOrders[li], PHASE_TEXT, li],
        op: {
          kind: "text",
          x,
          y,
          text,
          color: parseColor(style(li, "color")),
          opacity: opacityOf(ni),
          bold: weight === "bold" || parseInt(weight, 10) >= 600,
          italic: style(li, "font-style") === "italic",
          underline: style(li, "text-decoration-line").includes("underline"),
          clip,
          ...overrides,
          order,
        },
      });
    };

    const optionLabel = (ni: number): string => {
      const label = attribute(ni, "label");
      if (label) return label;
      let text = "";
      for (const child of children[ni]!) if (nodes.nodeType[child] === 3) text += str(nodes.nodeValue[child]);
      return text.replace(/\s+/g, " ").trim();
    };
    const selectedOptionLabel = (ni: number): string => {
      let first: number | undefined;
      let selected: number | undefined;
      const visit = (node: number) => {
        for (const child of children[node]!) {
          const name = nodeName(child);
          if (name === "OPTION") {
            first ??= child;
            if (selected === undefined && optionSelected.has(child)) selected = child;
          } else if (name === "OPTGROUP") visit(child);
        }
      };
      visit(ni);
      const chosen = selected ?? first;
      return chosen === undefined ? "" : optionLabel(chosen);
    };

    const pushControl = (li: number, ni: number, name: string, rect: Rect, clip: Rect) => {
      const control: ControlBox = {
        rect,
        border: [px(li, "border-top-width"), px(li, "border-right-width"), px(li, "border-bottom-width"), px(li, "border-left-width")],
        padding: [px(li, "padding-top"), px(li, "padding-right"), px(li, "padding-bottom"), px(li, "padding-left")],
      };
      const content = contentBox(control);
      const origin = singleLineOrigin(control, options.cellH);
      const scroll: number[] = layout.scrollRects?.[li] ?? [0, 0, 0, 0];
      const inner = intersect(clip, content);

      if (name === "TEXTAREA") {
        const value = str(textValue.get(ni) as number | undefined);
        const placeholder = attribute(ni, "placeholder") ?? "";
        const shown = value || placeholder;
        const columns = Math.max(1, Math.floor(content.w / options.cellW));
        wrapText(shown, columns).forEach((line, index) => {
          const y = content.y + index * options.cellH - (scroll[1] ?? 0);
          if (y + options.cellH <= inner.y || y >= inner.y + inner.h) return;
          pushText(li, ni, content.x, y, line.text, inner, value ? {} : { opacity: opacityOf(ni) * 0.55 });
        });
        return;
      }

      if (name === "SELECT") {
        const isListBox = attribute(ni, "multiple") !== undefined || parseInt(attribute(ni, "size") ?? "1", 10) > 1;
        if (isListBox) return; // options have their own layout boxes and text
        pushText(li, ni, origin.x, origin.y, selectedOptionLabel(ni), inner);
        const arrowClip = intersect(clip, rect);
        pushText(li, ni, rect.x + rect.w - control.border[1]! - options.cellW * 2, origin.y, "▼", arrowClip, { order: -1 });
        return;
      }

      const type = (attribute(ni, "type") ?? "text").toLowerCase();
      if (PIXEL_ONLY_INPUTS.has(type)) return;
      if (type === "checkbox" || type === "radio") {
        const on = inputChecked.has(ni);
        const mark = type === "checkbox" ? (on ? "[x]" : "[ ]") : on ? "(*)" : "( )";
        pushText(li, ni, rect.x, rect.y + (rect.h - options.cellH) / 2, mark, clip);
        return;
      }

      let value = str(inputValue.get(ni) as number | undefined);
      if (type === "file") {
        pushText(li, ni, origin.x, origin.y, "[Choose file]", inner);
        return;
      }
      if (BUTTON_INPUTS.has(type)) {
        if (!value) value = type === "submit" ? "Submit" : type === "reset" ? "Reset" : "";
        const width = stringWidth(value) * options.cellW;
        const align = style(li, "text-align");
        const x = align === "left" || align === "start" ? content.x : align === "right" || align === "end" ? content.x + content.w - width : content.x + (content.w - width) / 2;
        pushText(li, ni, x, origin.y, value, inner);
        return;
      }
      if (!value) {
        const placeholder = attribute(ni, "placeholder") ?? "";
        pushText(li, ni, origin.x, origin.y, placeholder, inner, { opacity: opacityOf(ni) * 0.55 });
        return;
      }
      if (type === "password" || (style(li, "-webkit-text-security") !== "none" && style(li, "-webkit-text-security") !== "")) {
        value = "*".repeat([...value].length);
      }
      const width = stringWidth(value) * options.cellW;
      const x = inputTextX(content, width, style(li, "text-align"), scroll[0] ?? 0);
      pushText(li, ni, x, origin.y, value, inner);
    };

    // Group inline text boxes by the layout node they belong to.
    const textBoxes = doc.textBoxes;
    const boxesOf = new Map<number, number[]>();
    for (let i = 0; i < textBoxes.layoutIndex.length; i++) {
      const li = textBoxes.layoutIndex[i];
      let list = boxesOf.get(li);
      if (!list) boxesOf.set(li, (list = []));
      list.push(i);
    }

    for (let li = 0; li < layoutCount; li++) {
      const ni: number = layout.nodeIndex[li];
      const rect = rectOf(li);
      const isElement = nodes.nodeType[ni] === 1;
      const name = nodeName(ni);
      if (name === "BR") {
        broken = true;
        continue;
      }

      if (isElement && layoutOf[ni] === li) {
        if (isHidden(li)) continue;
        const clip = clipOf(ni);
        const visible = intersect(rect, clip);
        if (visible.w > 0 && visible.h > 0) {
          const display = style(li, "display");
          if ((display !== "inline" && display !== "contents") || contentDocument.has(ni)) {
            blockId[ni] = nextBlockId++;
            boxes.push({ ni, rect: visible, id: blockId[ni]! });
            broken = true;
          }
          const background = parseColor(style(li, "background-color"));
          const backgroundAlpha = background ? background.a : style(li, "background-color") ? 1 : 0;
          const hasImage = style(li, "background-image") !== "none" && style(li, "background-image") !== "";
          const erase = (backgroundAlpha >= 0.5 || hasImage || REPLACED.has(name)) && opacityOf(ni) >= 0.5;

          const widths = [px(li, "border-top-width"), px(li, "border-right-width"), px(li, "border-bottom-width"), px(li, "border-left-width")];
          let border: (Rgba | null)[] | null = null;
          if (widths.some((w) => w > 0) && opacityOf(ni) >= 0.3) {
            const sides = ["border-top-color", "border-right-color", "border-bottom-color", "border-left-color"] as const;
            border = sides.map((side, i) => {
              if (widths[i]! <= 0) return null;
              const color = parseColor(style(li, side));
              return color && color.a >= 0.1 ? color : null;
            });
            if (border.every((side) => side === null)) border = null;
          }
          if (erase || border) {
            keyed.push({
              key: [...prefix, layout.paintOrders[li], PHASE_BOX, li],
              op: { kind: "box", rect, clip, erase, border, block: blockId[ni]! >= 0 ? blockId[ni]! : blockAround(ni) },
            });
          }

          if (opacityOf(ni) >= 0.1) {
            if (name === "INPUT" || name === "TEXTAREA" || name === "SELECT") pushControl(li, ni, name, rect, clip);
          }

          const childDocument = contentDocument.get(ni);
          if (typeof childDocument === "number" && depth < 8) {
            const inner = snapshot.documents[childDocument];
            const before = sequence;
            const frameBox = contentBox({
              rect,
              border: widths,
              padding: [px(li, "padding-top"), px(li, "padding-right"), px(li, "padding-bottom"), px(li, "padding-left")],
            });
            processDocument(
              inner,
              frameBox.x - (inner.scrollOffsetX ?? 0),
              frameBox.y - (inner.scrollOffsetY ?? 0),
              intersect(clip, frameBox),
              [...prefix, layout.paintOrders[li], PHASE_TEXT, li],
              depth + 1,
              blockId[ni]!,
            );
            noteSpan(ni, before, sequence);
            broken = true;
          }
        }
      }

      const lineBoxes = boxesOf.get(li);
      if (!lineBoxes) continue;
      if (isHidden(li)) continue;
      // Text set in another font (icon fonts are exempt from the cell font)
      // is visible in the screenshot and has no reliable cell positions.
      if (!style(li, "font-family").includes(CELL_FONT_FAMILY)) continue;
      const owner = isElement ? ni : nodes.parentIndex[ni];
      if (opacityOf(owner) < 0.1) continue;
      const clip = isElement ? childClipOf(ni) : owner >= 0 ? childClipOf(owner) : docClip;
      const text = str(layout.text[li]);
      const security = style(li, "-webkit-text-security");
      lineBoxes.sort((a, b) => textBoxes.start[a] - textBoxes.start[b]);
      // The text is the node's own, white space and all; the boxes are the
      // parts of it that were laid out. Unless the style says otherwise, a
      // run of white space is one space: its first character is in a box
      // (whatever character it is) and the rest are passed over, and at
      // the end of a wrapped line all of it is.
      const collapse = style(li, "white-space-collapse");
      const whiteSpace = style(li, "white-space");
      const keepsBreaks = collapse
        ? collapse === "preserve" || collapse === "preserve-breaks" || collapse === "break-spaces"
        : whiteSpace.startsWith("pre") || whiteSpace === "break-spaces";
      const inBlock = blockId[ni]! >= 0 ? blockId[ni]! : blockAround(ni);
      if (broken || inBlock !== lastTextBlock) {
        sequence += ORDER_GAP;
        skipped = false;
      }
      lastTextBlock = inBlock;
      broken = false;
      let previousEnd = 0;
      /** Text that no box holds: a line break the page asked for, or collapsed white space. */
      const passOver = (unboxed: string) => {
        if (!unboxed) return;
        if (keepsBreaks && unboxed.includes("\n")) {
          sequence += ORDER_GAP;
          skipped = false;
        } else {
          skipped = true;
        }
      };
      for (const index of lineBoxes) {
        const start: number = textBoxes.start[index];
        const length: number = textBoxes.length[index];
        passOver(text.slice(previousEnd, start));
        previousEnd = start + length;
        // Positions run on from one line to the next, with one left out
        // where white space was passed over. That is what lets a copy tell
        // a wrapped line (a step of one or two) from two separate lines.
        const order = sequence + (skipped ? 1 : 0);
        sequence = order + length;
        skipped = false;
        let piece = text.substr(start, length);
        if (keepsBreaks) {
          // A line break in preformatted text is reported as a box of its own.
          if (piece.includes("\n")) sequence += ORDER_GAP;
        } else {
          piece = piece.replace(/[\n\r\t]/g, " ");
        }
        const b = textBoxes.bounds[index];
        const x = b[0] + originX;
        const y = b[1] + originY;
        if (y + b[3] <= clip.y || y >= clip.y + clip.h || x + b[2] <= clip.x || x >= clip.x + clip.w) continue;
        if (security && security !== "none") piece = "*".repeat([...piece].length);
        pushText(li, owner, x, y, piece, clip, { order });
      }
      passOver(text.slice(previousEnd));
    }

    // Children come after their parents in the node list, so one pass from
    // the end carries every node's range up to all of its ancestors.
    for (let ni = nodeCount - 1; ni >= 0; ni--) {
      if (spanFrom[ni]! >= 0) noteSpan(nodes.parentIndex[ni], spanFrom[ni]!, spanTo[ni]!);
    }
    for (const { ni, rect, id } of boxes) {
      blocks.push({ ...rect, from: spanFrom[ni]!, to: spanTo[ni]!, id, parent: blockAround(ni) });
    }
  };

  const scrollX = root.scrollOffsetX ?? 0;
  const scrollY = root.scrollOffsetY ?? 0;
  processDocument(root, -scrollX, -scrollY, viewport, [], 0, -1);

  keyed.sort((a, b) => compareKeys(a.key, b.key));
  return { ops: keyed.map((entry) => entry.op), scrollX, scrollY, blocks };
}
