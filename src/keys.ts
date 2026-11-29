// Translate decoded terminal keys into DevTools Protocol key events.

import type { KeyEvent } from "./input.ts";

export const MODIFIER_ALT = 1;
export const MODIFIER_CTRL = 2;
export const MODIFIER_SHIFT = 8;

interface KeyDefinition {
  code: string;
  keyCode: number;
  /** Text the key inserts, if any. */
  text?: string;
}

const SPECIAL: Record<string, KeyDefinition> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Escape: { code: "Escape", keyCode: 27 },
  Delete: { code: "Delete", keyCode: 46 },
  Insert: { code: "Insert", keyCode: 45 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  F1: { code: "F1", keyCode: 112 }, F2: { code: "F2", keyCode: 113 }, F3: { code: "F3", keyCode: 114 },
  F4: { code: "F4", keyCode: 115 }, F5: { code: "F5", keyCode: 116 }, F6: { code: "F6", keyCode: 117 },
  F7: { code: "F7", keyCode: 118 }, F8: { code: "F8", keyCode: 119 }, F9: { code: "F9", keyCode: 120 },
  F10: { code: "F10", keyCode: 121 }, F11: { code: "F11", keyCode: 122 }, F12: { code: "F12", keyCode: 123 },
};

// US keyboard layout: [unshifted, shifted, code, keyCode].
const PUNCTUATION: [string, string, string, number][] = [
  ["`", "~", "Backquote", 192], ["-", "_", "Minus", 189], ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219], ["]", "}", "BracketRight", 221], ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186], ["'", '"', "Quote", 222], [",", "<", "Comma", 188],
  [".", ">", "Period", 190], ["/", "?", "Slash", 191],
];
const SHIFTED_DIGITS = ")!@#$%^&*(";

function printable(ch: string): (KeyDefinition & { shift: boolean }) | undefined {
  if (ch === " ") return { code: "Space", keyCode: 32, shift: false };
  if (ch >= "a" && ch <= "z") return { code: `Key${ch.toUpperCase()}`, keyCode: ch.toUpperCase().charCodeAt(0), shift: false };
  if (ch >= "A" && ch <= "Z") return { code: `Key${ch}`, keyCode: ch.charCodeAt(0), shift: true };
  if (ch >= "0" && ch <= "9") return { code: `Digit${ch}`, keyCode: ch.charCodeAt(0), shift: false };
  const digit = SHIFTED_DIGITS.indexOf(ch);
  if (digit !== -1) return { code: `Digit${digit}`, keyCode: 48 + digit, shift: true };
  for (const [plain, shifted, code, keyCode] of PUNCTUATION) {
    if (ch === plain) return { code, keyCode, shift: false };
    if (ch === shifted) return { code, keyCode, shift: true };
  }
  return undefined;
}

export type KeyAction =
  /** Parameters for a keyDown; the matching keyUp reuses them without text. */
  | { kind: "key"; params: Record<string, unknown> }
  /** Text with no key on a US layout (accented letters, CJK, emoji). */
  | { kind: "text"; text: string };

export function keyAction(event: KeyEvent): KeyAction | null {
  let modifiers = 0;
  if (event.alt) modifiers |= MODIFIER_ALT;
  if (event.ctrl) modifiers |= MODIFIER_CTRL;
  if (event.shift) modifiers |= MODIFIER_SHIFT;

  const special = SPECIAL[event.key];
  if (special) {
    const text = modifiers & (MODIFIER_ALT | MODIFIER_CTRL) ? undefined : special.text;
    return {
      kind: "key",
      params: {
        type: text ? "keyDown" : "rawKeyDown",
        key: event.key,
        code: special.code,
        windowsVirtualKeyCode: special.keyCode,
        modifiers,
        ...(text ? { text, unmodifiedText: text } : {}),
      },
    };
  }

  const definition = printable(event.key);
  if (!definition) {
    if ([...event.key].length !== 1) return null;
    return { kind: "text", text: event.key };
  }
  if (definition.shift) modifiers |= MODIFIER_SHIFT;
  // With Ctrl or Alt held the key is a shortcut, not text to insert.
  const insertsText = (modifiers & (MODIFIER_ALT | MODIFIER_CTRL)) === 0;
  return {
    kind: "key",
    params: {
      type: insertsText ? "keyDown" : "rawKeyDown",
      key: event.key,
      code: definition.code,
      windowsVirtualKeyCode: definition.keyCode,
      modifiers,
      ...(insertsText ? { text: event.key, unmodifiedText: event.key } : {}),
    },
  };
}
