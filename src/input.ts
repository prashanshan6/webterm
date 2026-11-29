// Decode the byte stream a terminal sends: keys, mouse reports, pasted text,
// and replies to capability queries.

import { StringDecoder } from "node:string_decoder";

export interface KeyEvent {
  type: "key";
  /** A DOM-style key name ("Enter", "ArrowUp", "F5") or a single character. */
  key: string;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export interface MouseEvent {
  type: "mouse";
  action: "down" | "up" | "move" | "wheel";
  /** 0 left, 1 middle, 2 right; -1 when no button is involved. */
  button: number;
  /** Zero-based cell position. */
  col: number;
  row: number;
  /** Wheel direction in rows: negative is up. */
  deltaY: number;
  deltaX: number;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export interface PasteEvent {
  type: "paste";
  text: string;
}

export interface ReplyEvent {
  type: "reply";
  /**
   * da1: device attributes; sgr: DECRQSS report of the current SGR state;
   * kitty: graphics protocol answer; pixels: text area size in pixels;
   * cell: cell size in pixels; version: terminal name and version.
   */
  kind: "da1" | "sgr" | "kitty" | "pixels" | "cell" | "version";
  data: string;
}

export type InputEvent = KeyEvent | MouseEvent | PasteEvent | ReplyEvent;

const ESC = "\x1b";

const CSI_FINAL_KEYS: Record<string, string> = {
  A: "ArrowUp", B: "ArrowDown", C: "ArrowRight", D: "ArrowLeft",
  H: "Home", F: "End", P: "F1", Q: "F2", R: "F3", S: "F4", Z: "Tab",
};

const CSI_TILDE_KEYS: Record<string, string> = {
  1: "Home", 2: "Insert", 3: "Delete", 4: "End", 5: "PageUp", 6: "PageDown", 7: "Home", 8: "End",
  11: "F1", 12: "F2", 13: "F3", 14: "F4", 15: "F5", 17: "F6", 18: "F7", 19: "F8",
  20: "F9", 21: "F10", 23: "F11", 24: "F12",
};

function key(name: string, modifiers: Partial<Pick<KeyEvent, "ctrl" | "alt" | "shift">> = {}): KeyEvent {
  return { type: "key", key: name, ctrl: false, alt: false, shift: false, ...modifiers };
}

/** xterm encodes modifiers as 1 + (shift 1 | alt 2 | ctrl 4). */
function decodeModifiers(parameter: string | undefined) {
  const bits = Math.max(0, (parseInt(parameter ?? "1", 10) || 1) - 1);
  return { shift: (bits & 1) !== 0, alt: (bits & 2) !== 0, ctrl: (bits & 4) !== 0 };
}

export class InputParser {
  private decoder = new StringDecoder("utf8");
  private buffer = "";
  private pasting = false;
  private paste = "";

  /** Feed raw bytes; returns the complete events decoded so far. */
  feed(chunk: Uint8Array | string): InputEvent[] {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(Buffer.from(chunk));
    return this.drain(false);
  }

  /**
   * Call a short while after the last feed. A lone ESC byte is ambiguous
   * (the Escape key, or the start of a sequence still in transit); once no
   * more bytes arrive it is the Escape key.
   */
  flush(): InputEvent[] {
    return this.drain(true);
  }

  get hasPending(): boolean {
    return this.buffer.length > 0;
  }

  private drain(final: boolean): InputEvent[] {
    const events: InputEvent[] = [];
    for (;;) {
      if (this.pasting) {
        const end = this.buffer.indexOf(`${ESC}[201~`);
        if (end === -1) {
          // Keep a possible partial terminator in the buffer.
          const keep = Math.min(this.buffer.length, 5);
          this.paste += this.buffer.slice(0, this.buffer.length - keep);
          this.buffer = this.buffer.slice(this.buffer.length - keep);
          break;
        }
        this.paste += this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 6);
        events.push({ type: "paste", text: this.paste.replace(/\r\n?/g, "\n") });
        this.paste = "";
        this.pasting = false;
        continue;
      }
      if (!this.buffer) break;
      const consumed = this.next(events, final);
      if (consumed === 0) break;
      this.buffer = this.buffer.slice(consumed);
    }
    return events;
  }

  /** Decode one event from the front of the buffer; 0 means "need more bytes". */
  private next(events: InputEvent[], final: boolean): number {
    const text = this.buffer;
    const first = text[0]!;

    if (first !== ESC) {
      const code = first.charCodeAt(0);
      if (code === 0x0d || code === 0x0a) events.push(key("Enter"));
      else if (code === 0x09) events.push(key("Tab"));
      else if (code === 0x7f || code === 0x08) events.push(key("Backspace"));
      else if (code === 0x00) events.push(key(" ", { ctrl: true }));
      else if (code < 0x20) events.push(key(String.fromCharCode(code + (code <= 26 ? 0x60 : 0x40)), { ctrl: true }));
      else {
        const ch = String.fromCodePoint(text.codePointAt(0)!);
        events.push(key(ch));
        return ch.length;
      }
      return 1;
    }

    if (text.length === 1) {
      if (!final) return 0;
      events.push(key("Escape"));
      return 1;
    }

    const second = text[1]!;
    if (second === "[") return this.csi(events, final);
    if (second === "O") {
      if (text.length < 3) return final ? this.altKey(events) : 0;
      const name = CSI_FINAL_KEYS[text[2]!];
      if (name) events.push(key(name));
      return 3;
    }
    if (second === "P" || second === "_" || second === "]") {
      // String sequences end with ESC \ (or BEL for OSC).
      let end = text.indexOf(`${ESC}\\`, 2);
      let terminator = 2;
      if (second === "]") {
        const bell = text.indexOf("\x07", 2);
        if (bell !== -1 && (end === -1 || bell < end)) {
          end = bell;
          terminator = 1;
        }
      }
      if (end === -1) {
        if (!final) return 0;
        return text.length;
      }
      const body = text.slice(2, end);
      if (second === "P" && /^[01]\$r/.test(body)) events.push({ type: "reply", kind: "sgr", data: body });
      else if (second === "P" && body.startsWith(">|")) events.push({ type: "reply", kind: "version", data: body.slice(2) });
      else if (second === "_" && body.startsWith("G")) events.push({ type: "reply", kind: "kitty", data: body.slice(1) });
      return end + terminator;
    }
    if (second === ESC) {
      // The first ESC is the Escape key; the second starts something new.
      events.push(key("Escape"));
      return 1;
    }
    return this.altKey(events);
  }

  private altKey(events: InputEvent[]): number {
    const text = this.buffer;
    const code = text.charCodeAt(1);
    if (code === 0x7f || code === 0x08) events.push(key("Backspace", { alt: true }));
    else if (code === 0x0d) events.push(key("Enter", { alt: true }));
    else if (code < 0x20) events.push(key(String.fromCharCode(code + 0x60), { ctrl: true, alt: true }));
    else {
      const ch = String.fromCodePoint(text.codePointAt(1)!);
      events.push(key(ch, { alt: true }));
      return 1 + ch.length;
    }
    return 2;
  }

  private csi(events: InputEvent[], final: boolean): number {
    const text = this.buffer;
    const match = /^\x1b\[([<?>=]?)([0-9;:]*)([ -/]*)([@-~])/.exec(text);
    if (!match) {
      // Incomplete, unless it has run on too long to be a sequence at all.
      if (!final && text.length < 64) return 0;
      events.push(key("[", { alt: true }));
      return 2;
    }
    const [whole, prefix, parameterText, , finalByte] = match;
    const parameters = parameterText!.split(";");

    if (prefix === "<" && (finalByte === "M" || finalByte === "m")) {
      const code = parseInt(parameters[0] ?? "0", 10);
      const col = parseInt(parameters[1] ?? "1", 10) - 1;
      const row = parseInt(parameters[2] ?? "1", 10) - 1;
      const modifiers = { shift: (code & 4) !== 0, alt: (code & 8) !== 0, ctrl: (code & 16) !== 0 };
      const base = { type: "mouse" as const, col, row, deltaX: 0, deltaY: 0, ...modifiers };
      if (code & 64) {
        const direction = code & 3;
        events.push({
          ...base,
          action: "wheel",
          button: -1,
          deltaY: direction === 0 ? -1 : direction === 1 ? 1 : 0,
          deltaX: direction === 2 ? -1 : direction === 3 ? 1 : 0,
        });
      } else if (code & 32) {
        const held = code & 3;
        events.push({ ...base, action: "move", button: held === 3 ? -1 : held });
      } else {
        events.push({ ...base, action: finalByte === "M" ? "down" : "up", button: code & 3 });
      }
      return whole!.length;
    }

    if (prefix === "?" && finalByte === "c") {
      events.push({ type: "reply", kind: "da1", data: parameterText! });
      return whole!.length;
    }
    if (prefix === "" && finalByte === "t") {
      if (parameters[0] === "4") events.push({ type: "reply", kind: "pixels", data: parameters.slice(1).join(";") });
      if (parameters[0] === "6") events.push({ type: "reply", kind: "cell", data: parameters.slice(1).join(";") });
      return whole!.length;
    }
    if (prefix !== "") return whole!.length;

    if (finalByte === "~") {
      if (parameters[0] === "200") {
        this.pasting = true;
        return whole!.length;
      }
      const name = CSI_TILDE_KEYS[parameters[0]!];
      if (name) events.push(key(name, decodeModifiers(parameters[1])));
      return whole!.length;
    }
    const name = CSI_FINAL_KEYS[finalByte!];
    if (name) {
      const modifiers = decodeModifiers(parameters[1]);
      if (finalByte === "Z") modifiers.shift = true;
      events.push(key(name, modifiers));
    }
    return whole!.length;
  }
}
