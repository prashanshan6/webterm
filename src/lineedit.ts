// Single-line text editing for the prompts in the status bar.

import type { KeyEvent } from "./input.ts";

/**
 * Text as it may be edited on one line: line breaks become spaces, and
 * control characters, which have no place in a line of text and which a
 * terminal would act on, are removed. The text can come from a page (the
 * default answer of a prompt) or from the clipboard.
 */
function oneLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ").replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

export class LineEditor {
  /** Characters, so that the cursor never lands inside a surrogate pair. */
  private chars: string[];
  cursor: number;
  /**
   * True until the first edit or cursor movement. Typing over untouched
   * initial text replaces it, as in a browser's address bar.
   */
  private untouched: boolean;

  constructor(initial = "") {
    this.chars = [...oneLine(initial)];
    this.cursor = this.chars.length;
    this.untouched = initial.length > 0;
  }

  get text(): string {
    return this.chars.join("");
  }

  insert(text: string): void {
    if (this.untouched) {
      this.chars = [];
      this.cursor = 0;
      this.untouched = false;
    }
    const added = [...oneLine(text)];
    this.chars.splice(this.cursor, 0, ...added);
    this.cursor += added.length;
  }

  /** Apply a key. Returns false when the key is not an editing key. */
  handle(event: KeyEvent): boolean {
    const { key, ctrl, alt } = event;
    if (ctrl && key === "u") {
      this.chars = [];
      this.cursor = 0;
    } else if (ctrl && key === "a") this.cursor = 0;
    else if (ctrl && key === "e") this.cursor = this.chars.length;
    else if (ctrl && key === "k") this.chars.length = this.cursor;
    else if (ctrl && key === "w") {
      let start = this.cursor;
      while (start > 0 && this.chars[start - 1] === " ") start--;
      while (start > 0 && this.chars[start - 1] !== " ") start--;
      this.chars.splice(start, this.cursor - start);
      this.cursor = start;
    } else if (key === "Backspace") {
      if (this.cursor > 0) this.chars.splice(--this.cursor, 1);
    } else if (key === "Delete") this.chars.splice(this.cursor, 1);
    else if (key === "ArrowLeft") this.cursor = Math.max(0, this.cursor - 1);
    else if (key === "ArrowRight") this.cursor = Math.min(this.chars.length, this.cursor + 1);
    else if (key === "Home") this.cursor = 0;
    else if (key === "End") this.cursor = this.chars.length;
    else if (!ctrl && !alt && [...key].length === 1) {
      this.insert(key);
      return true;
    } else return false;
    this.untouched = false;
    return true;
  }

  /**
   * The part of the text that fits in `width` cells, scrolled so the cursor
   * stays visible, and the cursor's offset within it.
   */
  view(width: number, mask = false): { text: string; cursor: number } {
    const shown = mask ? this.chars.map(() => "*") : this.chars;
    const start = Math.max(0, this.cursor - Math.max(1, width - 1));
    return { text: shown.slice(start, start + width).join(""), cursor: this.cursor - start };
  }
}

const HINT_KEYS = "asdfghjklqwertyuiopzxcvbnm";

/** Short labels of equal length, so that no label is a prefix of another. */
export function hintLabels(count: number): string[] {
  let length = 1;
  while (HINT_KEYS.length ** length < count) length++;
  const labels: string[] = [];
  for (let i = 0; i < count; i++) {
    let label = "";
    let n = i;
    for (let d = 0; d < length; d++) {
      label = HINT_KEYS[n % HINT_KEYS.length] + label;
      n = Math.floor(n / HINT_KEYS.length);
    }
    labels.push(label);
  }
  return labels;
}
