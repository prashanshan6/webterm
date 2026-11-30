import { describe, expect, test } from "bun:test";
import { deflateRawSync } from "node:zlib";
import { normalizeUrl, parseArgs } from "../src/cli.ts";
import { blendOver, parseColor, to16, to256 } from "../src/color.ts";
import { clipboardSequence, paintCaret } from "../src/app.ts";
import { selectedCells, selectionText } from "../src/select.ts";
import { compose, dominantColor, downsample, flatColor } from "../src/compose.ts";
import { installHint, missingLibraries } from "../src/doctor.ts";
import { writeTar } from "../scripts/bundle.ts";
import { ATTR_BOLD, ATTR_CONTINUATION, Grid, plainText, renderDiff, renderLines } from "../src/grid.ts";
import { InputParser, type InputEvent } from "../src/input.ts";
import { platformName, readZip } from "../src/install.ts";
import { keyAction, MODIFIER_CTRL, MODIFIER_SHIFT } from "../src/keys.ts";
import { hintLabels, LineEditor } from "../src/lineedit.ts";
import { decodePng, encodePng, type Image } from "../src/png.ts";
import { inputTextX, intersect, wrapText, type Scene } from "../src/scene.ts";
import { detectColorMode, detectGraphics } from "../src/terminal.ts";
import { charWidth, stringWidth } from "../src/width.ts";

const key = (name: string, modifiers: Partial<{ ctrl: boolean; alt: boolean; shift: boolean }> = {}) => ({
  type: "key" as const,
  key: name,
  ctrl: false,
  alt: false,
  shift: false,
  ...modifiers,
});

function parse(bytes: string): InputEvent[] {
  const parser = new InputParser();
  return [...parser.feed(bytes), ...parser.flush()];
}

describe("input parser", () => {
  test("plain text, control keys and UTF-8", () => {
    expect(parse("aZ")).toEqual([key("a"), key("Z")]);
    expect(parse("\r\t\x7f")).toEqual([key("Enter"), key("Tab"), key("Backspace")]);
    expect(parse("\x01\x0c\x11")).toEqual([key("a", { ctrl: true }), key("l", { ctrl: true }), key("q", { ctrl: true })]);
    expect(parse("é日😀")).toEqual([key("é"), key("日"), key("😀")]);
  });

  test("multi-byte characters split across reads", () => {
    const parser = new InputParser();
    const bytes = Buffer.from("日");
    expect(parser.feed(bytes.subarray(0, 1))).toEqual([]);
    expect(parser.feed(bytes.subarray(1))).toEqual([key("日")]);
  });

  test("cursor and function keys, with modifiers", () => {
    expect(parse("\x1b[A\x1b[D\x1bOC")).toEqual([key("ArrowUp"), key("ArrowLeft"), key("ArrowRight")]);
    expect(parse("\x1b[1;3D")).toEqual([key("ArrowLeft", { alt: true })]);
    expect(parse("\x1b[1;5C")).toEqual([key("ArrowRight", { ctrl: true })]);
    expect(parse("\x1b[Z")).toEqual([key("Tab", { shift: true })]);
    expect(parse("\x1b[3~\x1b[5~\x1b[15~")).toEqual([key("Delete"), key("PageUp"), key("F5")]);
    expect(parse("\x1bOP")).toEqual([key("F1")]);
  });

  test("a lone ESC is the Escape key only once no more bytes follow", () => {
    const parser = new InputParser();
    expect(parser.feed("\x1b")).toEqual([]);
    expect(parser.hasPending).toBe(true);
    expect(parser.flush()).toEqual([key("Escape")]);

    const split = new InputParser();
    expect(split.feed("\x1b")).toEqual([]);
    expect(split.feed("[B")).toEqual([key("ArrowDown")]);
  });

  test("Alt plus a character", () => {
    expect(parse("\x1bb")).toEqual([key("b", { alt: true })]);
  });

  test("SGR mouse reports", () => {
    expect(parse("\x1b[<0;10;5M")).toEqual([
      { type: "mouse", action: "down", button: 0, col: 9, row: 4, deltaX: 0, deltaY: 0, shift: false, alt: false, ctrl: false },
    ]);
    expect(parse("\x1b[<2;1;1m")[0]).toMatchObject({ action: "up", button: 2, col: 0, row: 0 });
    expect(parse("\x1b[<64;3;3M")[0]).toMatchObject({ action: "wheel", deltaY: -1 });
    expect(parse("\x1b[<65;3;3M")[0]).toMatchObject({ action: "wheel", deltaY: 1 });
    expect(parse("\x1b[<35;7;8M")[0]).toMatchObject({ action: "move", button: -1, col: 6, row: 7 });
    expect(parse("\x1b[<16;1;1M")[0]).toMatchObject({ action: "down", ctrl: true });
  });

  test("bracketed paste, including a terminator split across reads", () => {
    expect(parse("\x1b[200~line one\r\nline two\x1b[201~x")).toEqual([{ type: "paste", text: "line one\nline two" }, key("x")]);
    const parser = new InputParser();
    expect(parser.feed("\x1b[200~hello\x1b[20")).toEqual([]);
    expect(parser.feed("1~")).toEqual([{ type: "paste", text: "hello" }]);
  });

  test("terminal replies are recognised and never leak out as keys", () => {
    const events = parse("\x1bP1$r0;48:2::1:2:3m\x1b\\\x1bP>|WezTerm 2024\x1b\\\x1b[6;20;10t\x1b_Gi=31;OK\x1b\\\x1b[?62;4;22c");
    expect(events).toEqual([
      { type: "reply", kind: "sgr", data: "1$r0;48:2::1:2:3m" },
      { type: "reply", kind: "version", data: "WezTerm 2024" },
      { type: "reply", kind: "cell", data: "20;10" },
      { type: "reply", kind: "kitty", data: "i=31;OK" },
      { type: "reply", kind: "da1", data: "62;4;22" },
    ]);
  });
});

describe("key translation", () => {
  test("printable keys carry text", () => {
    expect(keyAction(key("a"))).toEqual({
      kind: "key",
      params: { type: "keyDown", key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: 0, text: "a", unmodifiedText: "a" },
    });
    const upper = keyAction(key("A"));
    expect(upper).toMatchObject({ params: { code: "KeyA", modifiers: MODIFIER_SHIFT, text: "A" } });
    expect(keyAction(key("?"))).toMatchObject({ params: { code: "Slash", windowsVirtualKeyCode: 191, modifiers: MODIFIER_SHIFT } });
    expect(keyAction(key("!"))).toMatchObject({ params: { code: "Digit1", windowsVirtualKeyCode: 49 } });
  });

  test("shortcuts do not insert text", () => {
    const action = keyAction(key("a", { ctrl: true }));
    expect(action).toMatchObject({ params: { type: "rawKeyDown", modifiers: MODIFIER_CTRL } });
    expect((action as any).params.text).toBeUndefined();
  });

  test("special keys", () => {
    expect(keyAction(key("Enter"))).toMatchObject({ params: { type: "keyDown", windowsVirtualKeyCode: 13, text: "\r" } });
    expect(keyAction(key("Tab", { shift: true }))).toMatchObject({ params: { type: "rawKeyDown", code: "Tab", modifiers: MODIFIER_SHIFT } });
    expect(keyAction(key("ArrowDown"))).toMatchObject({ params: { windowsVirtualKeyCode: 40 } });
  });

  test("characters with no key on a US layout are inserted as text", () => {
    expect(keyAction(key("é"))).toEqual({ kind: "text", text: "é" });
    expect(keyAction(key("😀"))).toEqual({ kind: "text", text: "😀" });
  });
});

describe("colour", () => {
  test("computed-style notations", () => {
    expect(parseColor("rgb(31, 58, 95)")).toEqual({ r: 31, g: 58, b: 95, a: 1 });
    expect(parseColor("rgba(0, 0, 0, 0)")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseColor("rgba(255, 0, 0, 0.5)")).toEqual({ r: 255, g: 0, b: 0, a: 0.5 });
    expect(parseColor("rgb(10 20 30 / 0.25)")).toEqual({ r: 10, g: 20, b: 30, a: 0.25 });
    expect(parseColor("color(srgb 1 0.5 0)")).toEqual({ r: 255, g: 128, b: 0, a: 1 });
    expect(parseColor("not-a-colour")).toBeNull();
  });

  test("oklch and oklab convert to sRGB", () => {
    // Reference values: oklch(1 0 0) is white, oklch(0 0 0) is black,
    // oklch(0.628 0.2577 29.23) is pure red.
    expect(parseColor("oklch(1 0 0)")).toMatchObject({ r: 255, g: 255, b: 255 });
    expect(parseColor("oklch(0 0 0)")).toMatchObject({ r: 0, g: 0, b: 0 });
    const red = parseColor("oklch(0.628 0.2577 29.23)")!;
    expect(red.r).toBeGreaterThan(250);
    expect(red.g).toBeLessThan(8);
    expect(red.b).toBeLessThan(8);
    expect(parseColor("oklab(0.628 0.2249 0.1258 / 0.5)")).toMatchObject({ a: 0.5 });
    expect(parseColor("lab(100 0 0)")).toMatchObject({ r: 255, g: 255, b: 255 });
  });

  test("blending and palette reduction", () => {
    expect(blendOver({ r: 0, g: 0, b: 0, a: 0.5 }, 1, 0xffffff)).toBe(0x808080);
    expect(blendOver({ r: 10, g: 20, b: 30, a: 1 }, 1, 0xffffff)).toBe(0x0a141e);
    expect(to256(0x000000)).toBe(16);
    expect(to256(0xffffff)).toBe(231);
    expect(to256(0xff0000)).toBe(196);
    expect(to256(0x808080)).toBe(244);
    expect(to16(0xff0000)).toBe(9);
    expect(to16(0x000000)).toBe(0);
  });
});

describe("text layout helpers", () => {
  test("character widths", () => {
    expect(charWidth("a".codePointAt(0)!)).toBe(1);
    expect(charWidth("日".codePointAt(0)!)).toBe(2);
    expect(charWidth(0x0301)).toBe(0);
    expect(charWidth("😀".codePointAt(0)!)).toBe(2);
    expect(stringWidth("ab日")).toBe(4);
  });

  test("textarea wrapping keeps track of where each line starts", () => {
    expect(wrapText("Maintenance window is Sunday 02:00 UTC.", 28)).toEqual([
      { start: 0, text: "Maintenance window is Sunday " },
      { start: 29, text: "02:00 UTC." },
    ]);
    expect(wrapText("a\n\nb", 10)).toEqual([
      { start: 0, text: "a" },
      { start: 2, text: "" },
      { start: 3, text: "b" },
    ]);
    expect(wrapText("abcdefghij", 4).map((line) => line.text)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrapText("abcdefghij", 4).map((line) => line.start)).toEqual([0, 4, 8]);
    expect(wrapText("", 10)).toEqual([{ start: 0, text: "" }]);
  });

  test("input text position follows alignment until it overflows", () => {
    const content = { x: 100, y: 0, w: 80, h: 16 };
    expect(inputTextX(content, 40, "left", 0)).toBe(100);
    expect(inputTextX(content, 40, "center", 0)).toBe(120);
    expect(inputTextX(content, 40, "right", 0)).toBe(140);
    expect(inputTextX(content, 200, "center", 120)).toBe(-20);
  });

  test("rectangle intersection", () => {
    expect(intersect({ x: 0, y: 0, w: 10, h: 10 }, { x: 5, y: 5, w: 10, h: 10 })).toEqual({ x: 5, y: 5, w: 5, h: 5 });
    expect(intersect({ x: 0, y: 0, w: 10, h: 10 }, { x: 20, y: 0, w: 5, h: 5 }).w).toBe(0);
  });
});

function solid(width: number, height: number, paint: (x: number, y: number) => [number, number, number]): Image {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      data.set([r, g, b, 255], (y * width + x) * 4);
    }
  }
  return { width, height, data };
}

describe("images", () => {
  test("PNG round trip", () => {
    const image = solid(7, 5, (x, y) => [x * 30, y * 50, (x + y) * 10]);
    const decoded = decodePng(encodePng(image));
    expect(decoded.width).toBe(7);
    expect(decoded.height).toBe(5);
    expect(Array.from(decoded.data)).toEqual(Array.from(image.data));
  });

  test("downsampling averages each half cell", () => {
    // 2 cells wide, 1 cell tall, cells of 8x16 pixels.
    const image = solid(16, 16, (x, y) => (y < 8 ? (x < 8 ? [255, 0, 0] : [0, 255, 0]) : [0, 0, 255]));
    expect(Array.from(downsample(image, 2, 1))).toEqual([0xff0000, 0x00ff00, 0x0000ff, 0x0000ff]);
  });
});

describe("compositing", () => {
  const options = { cols: 4, rows: 2, cellW: 8, cellH: 16 };
  const white = solid(32, 32, () => [255, 255, 255]);
  const everything = { x: 0, y: 0, w: 32, h: 32 };
  const text = (x: number, y: number, value: string, extra = {}) => ({
    kind: "text" as const, x, y, text: value, color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 1,
    bold: false, italic: false, underline: false, clip: everything, ...extra,
  });

  test("text lands on the cell grid with its colour and the page background", () => {
    const scene: Scene = { ops: [text(8, 16, "hi", { bold: true })], scrollX: 0, scrollY: 0 };
    const grid = compose(white, scene, options);
    expect(grid.toText()).toBe("\n hi");
    expect(grid.fg[5]).toBe(0x000000);
    expect(grid.bg[5]).toBe(0xffffff);
    expect(grid.attr[5]! & ATTR_BOLD).toBeTruthy();
  });

  test("an opaque box painted later hides earlier text; clipping cuts text off", () => {
    const scene: Scene = {
      ops: [
        text(0, 0, "abcd"),
        { kind: "box", rect: { x: 16, y: 0, w: 16, h: 16 }, clip: everything, erase: true, border: null },
        text(0, 16, "wxyz", { clip: { x: 0, y: 0, w: 16, h: 32 } }),
      ],
      scrollX: 0,
      scrollY: 0,
    };
    expect(compose(white, scene, options).toText()).toBe("ab\nwx");
  });

  test("wide characters take two cells", () => {
    const scene: Scene = { ops: [text(0, 0, "日a")], scrollX: 0, scrollY: 0 };
    const grid = compose(white, scene, options);
    expect(grid.ch[0]).toBe("日");
    expect(grid.attr[1]! & ATTR_CONTINUATION).toBeTruthy();
    expect(grid.ch[2]).toBe("a");
  });

  test("two different half-cell colours become a half block", () => {
    const image = solid(32, 32, (_x, y) => (y < 8 ? [255, 0, 0] : [0, 0, 255]));
    const grid = compose(image, { ops: [], scrollX: 0, scrollY: 0 }, options);
    expect(grid.ch[0]).toBe("▀");
    expect(grid.fg[0]).toBe(0xff0000);
    expect(grid.bg[0]).toBe(0x0000ff);
    expect(grid.ch[4]).toBe(" ");
    expect(grid.bg[4]).toBe(0x0000ff);
  });

  test("a hairline border is redrawn where it would otherwise average away", () => {
    const scene: Scene = {
      ops: [{
        kind: "box", rect: { x: 0, y: 0, w: 32, h: 32 }, clip: everything, erase: false,
        border: [{ r: 0, g: 0, b: 0, a: 1 }, null, null, null],
      }],
      scrollX: 0,
      scrollY: 0,
    };
    const grid = compose(white, scene, options);
    expect(grid.ch[0]).toBe("▀");
    expect(grid.fg[0]).toBe(0x666666); // top half: the line, softened
    expect(grid.bg[0]).toBe(0xffffff);
    expect(grid.ch[4]).toBe(" ");
  });
});

describe("text over a picture", () => {
  test("dominant colour ignores an edge the cell overlaps", () => {
    // A blue button whose top two rows are a grey border.
    const image = solid(8, 16, (_x, y) => (y < 2 ? [120, 120, 120] : [31, 111, 235]));
    expect(dominantColor(image, 0, 0, 8, 16)).toBe(0x1f6feb);
    expect(flatColor(image, 0, 0, 8, 16)).toBe(-1); // 87.5% is not flat enough
    expect(flatColor(image, 0, 2, 8, 16)).toBe(0x1f6feb);
    expect(flatColor(image, 0, 0, 8, 16, 0.8)).toBe(0x1f6feb);
  });

  test("the caret is a block that contrasts with what is under it", () => {
    const grid = new Grid(3, 1);
    grid.set(0, 0, "a", 0x000000, 0xffffff);
    grid.set(0, 1, "▀", 0x101010, 0x303030);
    paintCaret(grid, 0, 0);
    expect([grid.ch[0], grid.fg[0], grid.bg[0]]).toEqual(["a", 0xffffff, 0x1a1a1a]);
    paintCaret(grid, 0, 1);
    expect([grid.ch[1], grid.bg[1]]).toEqual([" ", 0xf2f2f2]);
    paintCaret(grid, 5, 5); // off screen: ignored
  });

  test("clipboard sequence", () => {
    expect(clipboardSequence("héllo")).toBe(`\x1b]52;c;${Buffer.from("héllo").toString("base64")}\x07`);
  });
});

describe("terminal output", () => {
  test("a full draw positions each row once and resets at the end", () => {
    const grid = new Grid(3, 1);
    grid.write(0, 0, "abc", 0xff0000, 0x000000);
    expect(renderDiff(null, grid, "truecolor")).toBe("\x1b[1;1H\x1b[0;38;2;255;0;0;48;2;0;0;0mabc\x1b[0m");
  });

  test("only changed cells are written", () => {
    const before = new Grid(5, 2);
    const after = new Grid(5, 2);
    after.set(1, 3, "x", 0xffffff, 0x000000);
    expect(renderDiff(before, after, "truecolor")).toBe("\x1b[2;4H\x1b[0;38;2;255;255;255;48;2;0;0;0mx\x1b[0m");
    expect(renderDiff(after, after, "truecolor")).toBe("");
  });

  test("colour depth follows the mode", () => {
    const grid = new Grid(1, 1);
    grid.set(0, 0, "x", 0xff0000, 0x000000, ATTR_BOLD);
    expect(renderLines(grid, "256")).toBe("\x1b[0;1;38;5;196;48;5;16mx\x1b[0m");
    expect(renderLines(grid, "16")).toBe("\x1b[0;1;91;40mx\x1b[0m");
    expect(renderLines(grid, "none")).toBe("\x1b[0;1mx");
  });

  test("colour detection", () => {
    expect(detectColorMode({ COLORTERM: "truecolor" }, "linux", undefined)).toBe("truecolor");
    expect(detectColorMode({ TERM: "xterm-256color" }, "linux", undefined)).toBe("256");
    // Over SSH only TERM survives, so the terminal's own answer decides.
    expect(detectColorMode({ TERM: "xterm-256color" }, "linux", "1$r0;48:2::1:2:3m")).toBe("truecolor");
    expect(detectColorMode({ TERM: "xterm-256color" }, "linux", "1$r0m")).toBe("256");
    expect(detectColorMode({ TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" }, "darwin", undefined)).toBe("256");
    expect(detectColorMode({}, "win32", undefined)).toBe("truecolor");
    expect(detectColorMode({ TERM: "linux" }, "linux", undefined)).toBe("16");
    expect(detectColorMode({ TERM: "dumb" }, "linux", undefined)).toBe("none");
    expect(detectColorMode({ NO_COLOR: "1", COLORTERM: "truecolor" }, "linux", undefined)).toBe("none");
  });

  test("graphics protocol detection", () => {
    expect(detectGraphics({}, { kitty: "i=31;OK", da1: "62;4" })).toBe("kitty");
    expect(detectGraphics({}, { version: "iTerm2 3.5.0", da1: "1;2" })).toBe("iterm");
    expect(detectGraphics({}, { da1: "61;4;6;7;14;21;22;23;24;28;32;42" })).toBe("sixel");
    expect(detectGraphics({}, { da1: "1;2" })).toBe("none");
    expect(detectGraphics({}, { kitty: "i=31;ENOTSUPPORTED" })).toBe("none");
  });
});

describe("prompts", () => {
  test("typing over untouched initial text replaces it", () => {
    const editor = new LineEditor("http://old");
    editor.handle(key("n"));
    editor.handle(key("e"));
    expect(editor.text).toBe("ne");
  });

  test("moving the cursor first keeps the initial text", () => {
    const editor = new LineEditor("abc");
    editor.handle(key("ArrowLeft"));
    editor.handle(key("X"));
    expect(editor.text).toBe("abXc");
    editor.handle(key("Backspace"));
    editor.handle(key("Home"));
    editor.handle(key("Delete"));
    expect(editor.text).toBe("bc");
    editor.handle(key("u", { ctrl: true }));
    expect(editor.text).toBe("");
  });

  test("the visible window follows the cursor", () => {
    const editor = new LineEditor("");
    editor.insert("0123456789");
    expect(editor.view(5)).toEqual({ text: "6789", cursor: 4 });
    expect(new LineEditor("secret").view(10, true).text).toBe("******");
  });

  test("hint labels are unique and prefix-free", () => {
    expect(hintLabels(3)).toEqual(["a", "s", "d"]);
    const many = hintLabels(100);
    expect(new Set(many).size).toBe(100);
    expect(many.every((label) => label.length === 2)).toBe(true);
  });
});

describe("command line", () => {
  test("options", () => {
    const options = parseArgs(["--dump", "--cols", "120", "--color", "256", "--insecure", "host:8080"]);
    expect(options).toMatchObject({ dump: true, cols: 120, color: "256", insecure: true, url: "host:8080", cellW: 8 });
    expect(() => parseArgs(["--cols"])).toThrow("--cols needs a value");
    expect(() => parseArgs(["--cols", "abc"])).toThrow();
    expect(() => parseArgs(["--nope"])).toThrow("unknown option --nope");
    expect(() => parseArgs(["a", "b"])).toThrow("unexpected argument b");
  });

  test("addresses without a scheme", () => {
    expect(normalizeUrl("https://example.com/x")).toBe("https://example.com/x");
    expect(normalizeUrl("example.com")).toBe("https://example.com");
    expect(normalizeUrl("localhost:8080/ui")).toBe("http://localhost:8080/ui");
    expect(normalizeUrl("10.0.0.5")).toBe("http://10.0.0.5");
    expect(normalizeUrl("console.internal:9000")).toBe("http://console.internal:9000");
    expect(normalizeUrl("about:blank")).toBe("about:blank");
  });
});

describe("deployment helpers", () => {
  test("doctor reads missing libraries from ldd output", () => {
    const output = [
      "\tlinux-vdso.so.1 (0x00007ffd)",
      "\tlibnss3.so => not found",
      "\tlibc.so.6 => /lib/x86_64-linux-gnu/libc.so.6 (0x00007f1)",
      "\tlibgbm.so.1 => not found",
      "\tlibnss3.so => not found",
    ].join("\n");
    expect(missingLibraries(output)).toEqual(["libnss3.so", "libgbm.so.1"]);
    expect(missingLibraries("\tlibc.so.6 => /lib/libc.so.6 (0x1)\n")).toEqual([]);
  });

  test("doctor suggests an install command for the package manager present", () => {
    const missing = ["libnss3.so", "libnssutil3.so", "libgbm.so.1"];
    expect(installHint(missing, (name) => name === "dnf")).toEqual([
      "Install them with:",
      "  dnf install 'libnss3.so()(64bit)' 'libnssutil3.so()(64bit)' 'libgbm.so.1()(64bit)'",
    ]);
    expect(installHint(missing, (name) => name === "apt-get")[1]).toBe("  apt-get install libnss3 libgbm1");
    expect(installHint(["libodd.so.9"], (name) => name === "apt-get").at(-1)).toBe("No package is known here for: libodd.so.9");
    expect(installHint(missing, () => false)).toHaveLength(1);
  });

  test("bundle archive keeps names, sizes and executable bits", () => {
    const longName = `webterm/${"d".repeat(60)}/${"f".repeat(60)}.pak`;
    const tar = writeTar([
      { name: "webterm/", data: new Uint8Array(0), mode: 0o755, directory: true },
      { name: "webterm/webterm", data: Buffer.from("binary!"), mode: 0o755 },
      { name: longName, data: Buffer.from("x".repeat(600)), mode: 0o644 },
    ]);
    const text = (offset: number, length: number) => Buffer.from(tar.subarray(offset, offset + length)).toString().replace(/\0.*$/, "");
    // Headers at 0 (directory), 512 (file, 1 data block), 1536 (long name, 2 data blocks).
    expect(text(0, 100)).toBe("webterm/");
    expect(text(156, 1)).toBe("5");
    expect(text(512, 100)).toBe("webterm/webterm");
    expect(parseInt(text(512 + 100, 8), 8)).toBe(0o755);
    expect(parseInt(text(512 + 124, 12), 8)).toBe(7);
    expect(text(1024, 7)).toBe("binary!");
    expect(text(1536 + 345, 155) + "/" + text(1536, 100)).toBe(longName);
    expect(parseInt(text(1536 + 124, 12), 8)).toBe(600);
    expect(text(512 + 257, 5)).toBe("ustar");
    // The checksum is the byte sum of the header with the field as spaces.
    const header = Buffer.from(tar.subarray(512, 1024));
    const stored = parseInt(header.subarray(148, 154).toString(), 8);
    header.fill(0x20, 148, 156);
    expect(header.reduce((sum, byte) => sum + byte, 0)).toBe(stored);
    // Archive: 3 headers + 1 + 2 data blocks + 2 end blocks.
    expect(tar.length).toBe(512 * 8);
  });
});

describe("browser download", () => {
  test("platform names", () => {
    expect(platformName("linux", "x64")).toBe("linux64");
    expect(platformName("darwin", "arm64")).toBe("mac-arm64");
    expect(platformName("win32", "x64")).toBe("win64");
    expect(platformName("linux", "arm64")).toBeUndefined();
  });

  test("zip archives with stored and deflated entries", () => {
    const files = [
      { name: "dir/plain.txt", data: Buffer.from("stored"), method: 0, mode: 0o644 },
      { name: "dir/run", data: Buffer.from("deflated ".repeat(50)), method: 8, mode: 0o755 },
    ];
    const locals: Buffer[] = [];
    const central: Buffer[] = [];
    let offset = 0;
    for (const file of files) {
      const body = file.method === 8 ? deflateRawSync(file.data) : file.data;
      const name = Buffer.from(file.name);
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(file.method, 8);
      local.writeUInt32LE(body.length, 18);
      local.writeUInt32LE(file.data.length, 22);
      local.writeUInt16LE(name.length, 26);
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(3 << 8, 4); // made on Unix
      header.writeUInt16LE(file.method, 10);
      header.writeUInt32LE(body.length, 20);
      header.writeUInt32LE(file.data.length, 24);
      header.writeUInt16LE(name.length, 28);
      header.writeUInt32LE((0o100000 | file.mode) * 65536, 38);
      header.writeUInt32LE(offset, 42);
      locals.push(local, name, body);
      central.push(header, name);
      offset += 30 + name.length + body.length;
    }
    const directory = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length, 8);
    end.writeUInt16LE(files.length, 10);
    end.writeUInt32LE(directory.length, 12);
    end.writeUInt32LE(offset, 16);

    const entries = readZip(Buffer.concat([...locals, directory, end]));
    expect(entries.map((entry) => entry.name)).toEqual(["dir/plain.txt", "dir/run"]);
    expect(Buffer.from(entries[0]!.data).toString()).toBe("stored");
    expect(Buffer.from(entries[1]!.data).toString()).toBe("deflated ".repeat(50));
    expect(entries[1]!.mode).toBe(0o755);
    expect(() => readZip(Buffer.from("not a zip file at all, really"))).toThrow("not a zip archive");
  });
});

describe("Select mode", () => {
  // Two columns side by side, six cells each with a two-cell gutter. The
  // left column holds a paragraph of three lines, the last of them short,
  // and a second paragraph after a blank row; the right column holds text
  // that comes later in the page.
  //
  //   col  0123456789ABCD
  //   row0 alpha   one
  //   row1 beta    two
  //   row2 ga      three
  //   row3         four
  //   row4 delta   five
  const cellW = 8;
  const cellH = 16;
  const options = { cols: 14, rows: 6, cellW, cellH };
  const white = solid(14 * cellW, 6 * cellH, () => [255, 255, 255]);
  const everything = { x: 0, y: 0, w: 14 * cellW, h: 6 * cellH };
  const text = (col: number, row: number, value: string, order: number) => ({
    kind: "text" as const, x: col * cellW, y: row * cellH, text: value, color: { r: 0, g: 0, b: 0, a: 1 }, opacity: 1,
    bold: false, italic: false, underline: false, clip: everything, order,
  });
  const box = (id: number, parent: number, col: number, row: number, cols: number, rows: number, from: number, to: number) => ({
    x: col * cellW, y: row * cellH, w: cols * cellW, h: rows * cellH, from, to, id, parent,
  });
  const scene: Scene = {
    ops: [
      // One paragraph wrapped onto three lines: "alpha beta ga".
      text(0, 0, "alpha", 10), text(0, 1, "beta", 16), text(0, 2, "ga", 21),
      text(0, 4, "delta", 30),
      text(8, 0, "one", 50), text(8, 1, "two", 60), text(8, 2, "three", 70), text(8, 3, "four", 80), text(8, 4, "five", 90),
    ],
    scrollX: 0,
    scrollY: 0,
    blocks: [
      box(0, -1, 0, 0, 14, 6, 10, 94), // the page
      box(1, 0, 0, 0, 6, 5, 10, 35), // left column
      box(2, 1, 0, 0, 6, 3, 10, 23), // its first paragraph
      box(3, 1, 0, 4, 6, 1, 30, 35), // its second paragraph
      box(4, 0, 8, 0, 6, 5, 50, 94), // right column
    ],
  };
  const grid = compose(white, scene, options);
  const copy = (fromCol: number, fromRow: number, toCol: number, toRow: number) =>
    selectionText(grid, selectedCells(grid, { col: fromCol, row: fromRow }, { col: toCol, row: toRow }));

  test("both ends are included, whichever way the drag goes", () => {
    expect(copy(1, 0, 3, 0)).toBe("lph");
    expect(copy(3, 0, 1, 0)).toBe("lph");
    expect(copy(2, 0, 2, 0)).toBe("p");
  });

  test("dragging down a column selects that column only", () => {
    // From "alpha" to the "t" of "beta": nothing from the right column,
    // although it shares those rows.
    expect(copy(0, 0, 3, 1)).toBe("alpha beta");
    expect(copy(3, 1, 0, 0)).toBe("alpha beta");
    const cells = selectedCells(grid, { col: 0, row: 0 }, { col: 3, row: 1 });
    expect(cells.every((cell) => cell % 14 < 6)).toBe(true);
    // And the same in the right column.
    expect(copy(8, 0, 10, 2)).toBe("one\ntwo\nthr");
    expect(copy(10, 2, 8, 0)).toBe("one\ntwo\nthr");
  });

  test("a wrapped line is copied as one line", () => {
    expect(copy(0, 0, 1, 2)).toBe("alpha beta ga");
  });

  test("past the end of a short line, the selection stays in its panel", () => {
    // Released at column 5 of the row holding "ga": nearer to "three" in
    // the right column than to "ga", but inside the left column's box.
    expect(copy(0, 0, 5, 2)).toBe("alpha beta ga");
    expect(copy(5, 2, 0, 0)).toBe("alpha beta ga");
    // Pressed past the end of one line and released past the end of another.
    expect(copy(5, 0, 5, 1)).toBe("beta");
  });

  test("an end on a blank row takes the nearest line in the same panel", () => {
    // Row 3 is blank on the left but holds "four" on the right.
    expect(copy(0, 0, 1, 3)).toBe("alpha beta ga");
    // Starting on the blank row and dragging down into the next paragraph.
    expect(copy(1, 3, 2, 4)).toBe("del");
    // Below everything: the last line above.
    expect(copy(8, 4, 13, 5)).toBe("five");
  });

  test("in the gutter between panels, the nearer text wins", () => {
    // Column 6 is beside the left column's box, two cells from the right one.
    expect(copy(0, 1, 6, 1)).toBe("beta");
    // Column 7 is next to the right column: the selection runs on through
    // the rest of the left column to the start of "two", as in a browser.
    expect(copy(0, 1, 7, 1)).toBe("beta ga\n\ndelta\none");
  });

  test("dragging onto another panel selects everything between in page order", () => {
    expect(copy(2, 4, 9, 0)).toBe("lta\non");
    expect(copy(9, 0, 2, 4)).toBe("lta\non");
  });

  test("separate lines stay separate, with a blank line where the page has a gap", () => {
    expect(copy(0, 2, 4, 4)).toBe("ga\n\ndelta");
    expect(copy(8, 3, 11, 4)).toBe("four\nfive");
  });

  test("a click that sweeps no text selects nothing", () => {
    expect(copy(5, 0, 5, 0)).toBe("");
    expect(copy(4, 3, 5, 3)).toBe("");
  });

  test("covered text and decoration are not selected; spaces and wide characters are", () => {
    const covered: Scene = {
      ops: [
        text(0, 0, "hidden", 10),
        { kind: "box", rect: { x: 0, y: 0, w: 3 * cellW, h: cellH }, clip: everything, erase: true, border: null },
        text(0, 1, "a b", 20),
        text(4, 1, "▼", -1),
        text(6, 1, "日本", 30),
      ],
      scrollX: 0,
      scrollY: 0,
      blocks: [box(0, -1, 0, 0, 14, 6, 10, 32)],
    };
    const page = compose(white, covered, options);
    const all = selectionText(page, selectedCells(page, { col: 0, row: 0 }, { col: 13, row: 1 }));
    expect(all).toBe("den\na b 日本");
    // The space between "a" and "b" is part of the selection.
    expect(selectedCells(page, { col: 0, row: 1 }, { col: 2, row: 1 })).toEqual([14, 15, 16]);
    // Either half of a wide character selects all of it.
    expect(selectionText(page, selectedCells(page, { col: 7, row: 1 }, { col: 7, row: 1 }))).toBe("日");
  });
});

describe("text from a page cannot give the terminal orders", () => {
  test("cells never hold control characters or direction overrides", () => {
    const grid = new Grid(8, 1);
    grid.write(0, 0, "a\x1b\x07\x7f\u009b\u0000b", 0, 0);
    expect(grid.ch.slice(0, 7)).toEqual(["a", " ", " ", " ", " ", " ", "b"]);
    // A character with marks attached keeps the harmless ones.
    grid.set(0, 7, "é‮\x1b", 0, 0);
    expect(grid.ch[7]).toBe("é ");
    // The empty second half of a wide character stays empty.
    grid.set(0, 7, "", 0, 0, ATTR_CONTINUATION);
    expect(grid.ch[7]).toBe("");
    for (const mode of ["truecolor", "256", "16", "none"] as const) {
      const out = renderLines(grid, mode);
      expect(out.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    }
  });

  test("text printed outside the grid has its control characters replaced", () => {
    expect(plainText("ok\x1b]52;c;QQ==\x07 \u009b31m‮ done\n\tnext")).toBe("ok?]52;c;QQ==? ?31m done\n\tnext");
  });

  test("a prompt's text is one line without control characters", () => {
    const editor = new LineEditor("D\x1b[2J default\u009b");
    expect(editor.text).toBe("D[2J default");
    editor.insert("x\x1b]52;c;QQ==\x07\r\ny");
    expect(editor.text).toBe("x]52;c;QQ== y");
  });
});
