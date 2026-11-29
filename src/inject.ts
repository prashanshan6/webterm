// Code that runs inside the page: the stylesheet that snaps text to the
// terminal grid, and the script that reports where keyboard focus is.

import { CELL_FONT_BASE64 } from "./font-data.ts";
import { CELL_FONT_FAMILY } from "./scene.ts";

// Icon fonts draw pictures, not text, so they keep their own font and show up
// in the screenshot instead of being turned into meaningless characters.
const ICON_SELECTORS = [
  ".material-icons",
  ".material-icons-outlined",
  ".material-icons-round",
  ".material-symbols-outlined",
  ".material-symbols-rounded",
  ".material-symbols-sharp",
  ".fa", ".fas", ".far", ".fab", ".fal", ".fad",
  ".glyphicon",
  ".bi",
  ".mdi",
  ".codicon",
  '[class^="fa-"]', '[class*=" fa-"]',
  '[class^="icon-"]', '[class*=" icon-"]',
  "svg", "svg *",
].join(",");

/** Name of the function the page calls to report that it changed. */
export const DIRTY_BINDING = "__webtermDirty";

export function pageStyle(cellW: number, cellH: number): string {
  const text = `:not(${ICON_SELECTORS})`;
  return `
*${text},*${text}::before,*${text}::after,::placeholder,::marker{
  font-family:"${CELL_FONT_FAMILY}"!important;
  font-size:${cellW * 2}px!important;
  line-height:${cellH}px!important;
  letter-spacing:0!important;
  word-spacing:0!important;
  font-kerning:none!important;
  font-variant-ligatures:none!important;
}
/* The terminal's own cursor marks the caret; the page's would only make the
   screenshot change twice a second. */
*{caret-color:transparent!important}
/* Spelling squiggles would be drawn under text that is not in the picture. */
::spelling-error,::grammar-error{text-decoration:none!important}
input[type=checkbox],input[type=radio]{
  appearance:none!important;
  -webkit-appearance:none!important;
  width:${cellW * 3}px!important;
  min-width:${cellW * 3}px!important;
  height:${cellH}px!important;
  border:0!important;
  background:none!important;
  box-shadow:none!important;
  outline:none!important;
}
input[type=checkbox]::before,input[type=checkbox]::after,
input[type=radio]::before,input[type=radio]::after{display:none!important}
`;
}

/**
 * Script evaluated in every new document before any page script runs. It
 * installs the stylesheet in the document and in every shadow root, since
 * document styles do not reach into shadow trees.
 */
export function bootstrapScript(cellW: number, cellH: number): string {
  const face = `@font-face{font-family:"${CELL_FONT_FAMILY}";src:url(data:font/ttf;base64,${CELL_FONT_BASE64})}`;
  const style = pageStyle(cellW, cellH);
  return `(() => {
  if (window.__webterm) return;
  window.__webterm = true;
  const face = ${JSON.stringify(face)};
  const style = ${JSON.stringify(style)};

  const install = () => {
    const el = document.createElement("style");
    el.setAttribute("data-webterm", "");
    el.textContent = face + style;
    (document.head || document.documentElement).appendChild(el);
  };
  if (document.documentElement) install();
  else {
    new MutationObserver((_, observer) => {
      if (!document.documentElement) return;
      observer.disconnect();
      install();
    }).observe(document, { childList: true });
  }

  // Tell webterm when the page changes, at most once per animation frame.
  // Text set in the cell font is invisible to pixel comparison, so DOM
  // changes have to be reported directly.
  let queued = false;
  const changed = () => {
    if (queued) return;
    queued = true;
    const fire = () => {
      queued = false;
      try { window.${DIRTY_BINDING}(""); } catch {}
    };
    if (document.visibilityState === "visible") requestAnimationFrame(fire);
    else setTimeout(fire, 50);
  };
  const observer = new MutationObserver(changed);
  const watch = (node) => observer.observe(node, { subtree: true, childList: true, attributes: true, characterData: true });
  watch(document);
  addEventListener("scroll", changed, { capture: true, passive: true });
  addEventListener("input", changed, { capture: true, passive: true });
  addEventListener("focusin", changed, { capture: true, passive: true });
  addEventListener("focusout", changed, { capture: true, passive: true });
  document.addEventListener("selectionchange", changed, { passive: true });
  addEventListener("load", changed);

  let sheet;
  const shared = () => {
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(style);
    }
    return sheet;
  };
  const descriptor = Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "adoptedStyleSheets");
  const withOurs = (list) => {
    const own = shared();
    const rest = Array.from(list || []).filter((s) => s !== own);
    return [...rest, own];
  };
  if (descriptor && descriptor.set) {
    // Components that replace adoptedStyleSheets wholesale would otherwise
    // drop the cell stylesheet.
    Object.defineProperty(ShadowRoot.prototype, "adoptedStyleSheets", {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() { return descriptor.get.call(this); },
      set(value) { descriptor.set.call(this, withOurs(value)); },
    });
  }
  const attach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function (init) {
    const root = attach.call(this, init);
    try { root.adoptedStyleSheets = root.adoptedStyleSheets; } catch {}
    try { watch(root); } catch {}
    return root;
  };
})();`;
}

export interface FocusInfo {
  x: number;
  y: number;
  w: number;
  h: number;
  tag: string;
  type: string;
  /** "input" and "textarea" take typed text; "editable" is contenteditable. */
  kind: "input" | "textarea" | "select" | "editable" | "other";
  /** top, right, bottom, left */
  border: number[];
  padding: number[];
  value?: string;
  selection?: number;
  scrollLeft?: number;
  scrollTop?: number;
  align?: string;
  masked?: boolean;
  /** Caret rectangle for contenteditable content. */
  caret?: { x: number; y: number; h: number };
}

export interface HintTarget {
  x: number;
  y: number;
  w: number;
  h: number;
  /** A drop-down, which gets a terminal menu instead of a click. */
  select: boolean;
}

/**
 * Expression that lists the clickable elements currently visible, as JSON.
 * The elements themselves are kept in window.__webtermHints so one can be
 * acted on by index afterwards.
 */
export const HINTS_EXPRESSION = `(() => {
  const SELECTOR = 'a[href],button,input:not([type=hidden]),select,textarea,summary,label[for],[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[onclick],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
  const found = [];
  const seen = new Set();
  const collect = (root, ox, oy, view) => {
    for (const el of root.querySelectorAll("*")) {
      if (el.shadowRoot) collect(el.shadowRoot, ox, oy, view);
      if ((el.tagName === "IFRAME" || el.tagName === "FRAME")) {
        let inner = null;
        try { inner = el.contentDocument; } catch {}
        if (inner) {
          const r = el.getBoundingClientRect();
          collect(inner, ox + r.left + el.clientLeft, oy + r.top + el.clientTop, inner.defaultView);
        }
        continue;
      }
      if (!el.matches(SELECTOR) || seen.has(el) || el.disabled) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const x = r.left + ox, y = r.top + oy;
      if (x + r.width <= 0 || y + r.height <= 0 || x >= innerWidth || y >= innerHeight) continue;
      const cs = view.getComputedStyle(el);
      if (cs.visibility !== "visible" || cs.pointerEvents === "none" || parseFloat(cs.opacity) < 0.1) continue;
      // Skip elements covered by something else at their centre.
      const cx = Math.min(Math.max(r.left + r.width / 2, 0), view.innerWidth - 1);
      const cy = Math.min(Math.max(r.top + r.height / 2, 0), view.innerHeight - 1);
      let top = el.ownerDocument.elementFromPoint(cx, cy);
      while (top && top.shadowRoot && top.shadowRoot.elementFromPoint(cx, cy) && top.shadowRoot.elementFromPoint(cx, cy) !== top) top = top.shadowRoot.elementFromPoint(cx, cy);
      if (top && top !== el && !el.contains(top) && !top.contains(el)) {
        const host = top.getRootNode && top.getRootNode().host;
        if (!host || (host !== el && !el.contains(host))) continue;
      }
      seen.add(el);
      found.push({ el, x, y, w: r.width, h: r.height, select: el.tagName === "SELECT" && !el.multiple && el.size <= 1 });
    }
  };
  collect(document, 0, 0, window);
  window.__webtermHints = found.map((item) => item.el);
  return JSON.stringify(found.map(({ el, ...rest }) => rest));
})()`;

/**
 * Expression for the selected text: the selection inside the focused text
 * field if it has one, otherwise the page selection, looking into shadow
 * trees and same-origin frames.
 */
export const SELECTION_EXPRESSION = `(() => {
  const from = (doc) => {
    let el = doc.activeElement;
    while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
    if (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) {
      try { if (el.contentDocument) { const inner = from(el.contentDocument); if (inner) return inner; } } catch {}
    }
    if (el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT") && el.type !== "password") {
      try {
        if (el.selectionStart !== null && el.selectionEnd > el.selectionStart) return el.value.substring(el.selectionStart, el.selectionEnd);
      } catch {}
    }
    const selection = doc.getSelection && doc.getSelection();
    return selection ? selection.toString() : "";
  };
  return from(document);
})()`;

export interface SelectInfo {
  x: number;
  y: number;
  w: number;
  h: number;
  selectedIndex: number;
  options: { text: string; disabled: boolean }[];
}

const DESCRIBE_SELECT = `((el, ox, oy) => {
  if (!el || el.tagName !== "SELECT" || el.disabled || el.multiple || el.size > 1) return "null";
  window.__webtermSelect = el;
  const r = el.getBoundingClientRect();
  return JSON.stringify({
    x: r.left + ox, y: r.top + oy, w: r.width, h: r.height,
    selectedIndex: el.selectedIndex,
    options: Array.from(el.options).map((o) => ({ text: (o.label || o.text || "").replace(/\\s+/g, " ").trim(), disabled: o.disabled || (o.parentElement && o.parentElement.tagName === "OPTGROUP" && o.parentElement.disabled) })),
  });
})`;

/**
 * Headless Chromium does not draw the pop-up list of a drop-down, so these
 * expressions describe a <select> for a terminal menu to stand in for it.
 */
export function selectAtPointExpression(x: number, y: number): string {
  return `(() => {
  let doc = document, ox = 0, oy = 0, x = ${x}, y = ${y}, el = null;
  for (let guard = 0; guard < 20; guard++) {
    el = doc.elementFromPoint(x, y);
    while (el && el.shadowRoot) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (el && (el.tagName === "IFRAME" || el.tagName === "FRAME")) {
      let inner = null;
      try { inner = el.contentDocument; } catch {}
      if (!inner) break;
      const r = el.getBoundingClientRect();
      ox += r.left + el.clientLeft; oy += r.top + el.clientTop;
      x -= r.left + el.clientLeft; y -= r.top + el.clientTop;
      doc = inner;
      continue;
    }
    break;
  }
  if (el && el.tagName === "OPTION") el = el.closest("select");
  return ${DESCRIBE_SELECT}(el, ox, oy);
})()`;
}

export const SELECT_FOCUSED_EXPRESSION = `(() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  return ${DESCRIBE_SELECT}(el, 0, 0);
})()`;

export function selectHintExpression(index: number): string {
  return `${DESCRIBE_SELECT}(window.__webtermHints && window.__webtermHints[${index}], 0, 0)`;
}

/** Choose an option in the <select> most recently described. */
export function chooseOptionExpression(index: number): string {
  return `(() => {
  const el = window.__webtermSelect;
  if (!el || !el.isConnected) return false;
  el.focus();
  if (el.selectedIndex === ${index}) return true;
  el.selectedIndex = ${index};
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
})()`;
}

/** Expression that evaluates to a JSON string describing the focused element, or "null". */
export const FOCUS_EXPRESSION = `(() => {
  const TEXT_TYPES = new Set(["", "text", "search", "url", "tel", "email", "password", "number", "date", "time", "datetime-local", "month", "week"]);
  let el = document.activeElement;
  let ox = 0, oy = 0;
  for (let guard = 0; el && guard < 20; guard++) {
    if (el.shadowRoot && el.shadowRoot.activeElement) { el = el.shadowRoot.activeElement; continue; }
    if (el.tagName === "IFRAME" || el.tagName === "FRAME") {
      let inner = null;
      try { inner = el.contentDocument; } catch {}
      if (inner && inner.activeElement) {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        ox += r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
        oy += r.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop);
        el = inner.activeElement;
        continue;
      }
    }
    break;
  }
  if (!el || el.tagName === "BODY" || el.tagName === "HTML") return "null";
  const view = el.ownerDocument.defaultView;
  const r = el.getBoundingClientRect();
  const cs = view.getComputedStyle(el);
  const n = (v) => parseFloat(v) || 0;
  const out = {
    x: r.left + ox, y: r.top + oy, w: r.width, h: r.height,
    tag: el.tagName, type: (el.getAttribute("type") || "").toLowerCase(), kind: "other",
    border: [n(cs.borderTopWidth), n(cs.borderRightWidth), n(cs.borderBottomWidth), n(cs.borderLeftWidth)],
    padding: [n(cs.paddingTop), n(cs.paddingRight), n(cs.paddingBottom), n(cs.paddingLeft)],
  };
  const isTextInput = el.tagName === "INPUT" && TEXT_TYPES.has(out.type);
  if (isTextInput || el.tagName === "TEXTAREA") {
    out.kind = el.tagName === "TEXTAREA" ? "textarea" : "input";
    out.value = el.value;
    let selection = null;
    try { selection = el.selectionDirection === "backward" ? el.selectionStart : el.selectionEnd; } catch {}
    out.selection = selection === null || selection === undefined ? el.value.length : selection;
    out.scrollLeft = el.scrollLeft;
    out.scrollTop = el.scrollTop;
    out.align = cs.textAlign;
    out.masked = out.type === "password";
  } else if (el.tagName === "SELECT") {
    out.kind = "select";
  } else if (el.isContentEditable) {
    out.kind = "editable";
    const selection = view.getSelection();
    if (selection && selection.rangeCount) {
      const range = selection.getRangeAt(0).cloneRange();
      range.collapse(false);
      let rect = range.getClientRects()[0];
      if (!rect && range.startContainer.nodeType === 1) {
        const child = range.startContainer.childNodes[range.startOffset] || range.startContainer;
        if (child.getBoundingClientRect) rect = child.getBoundingClientRect();
      }
      if (rect) out.caret = { x: rect.left + ox, y: rect.top + oy, h: rect.height };
    }
  }
  return JSON.stringify(out);
})()`;
