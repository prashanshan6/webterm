// The interactive browser: draws frames, routes input to the page, and
// provides the few controls a terminal needs (address bar, link labels,
// menus for drop-downs, prompts for page dialogs).

import { appendFileSync, existsSync, renameSync, rmSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { launchChrome, type Browser } from "./chrome.ts";
import type { CliOptions } from "./cli.ts";
import { normalizeUrl } from "./cli.ts";
import { hashPixels, cropRows, itermImage, KITTY_DELETE_ALL, kittyImage, resize, sixelImage } from "./graphics.ts";
import { luma, mix } from "./color.ts";
import { flatColor } from "./compose.ts";
import { ATTR_BOLD, ATTR_CONTINUATION, ATTR_PICTURE, Grid, plainText, renderDiff, type ColorMode } from "./grid.ts";
import type { Image } from "./png.ts";
import type { HintTarget, SelectInfo } from "./inject.ts";
import type { InputEvent, KeyEvent, MouseEvent } from "./input.ts";
import { MODIFIER_ALT, MODIFIER_CTRL, MODIFIER_SHIFT } from "./keys.ts";
import { hintLabels, LineEditor } from "./lineedit.ts";
import { selectedCells, selectionText } from "./select.ts";
import { Session, type Frame } from "./session.ts";
import { Terminal, type Capabilities, type GraphicsProtocol } from "./terminal.ts";
import { stringWidth } from "./width.ts";

const STATUS_BG = 0x1f2430;
const STATUS_FG = 0xd8dee9;
const STATUS_DIM = 0x8b93a1;
const ACCENT_BG = 0xffd866;
const ACCENT_FG = 0x1a1a1a;
const MENU_BG = 0x2b303b;
const MENU_FG = 0xe6e6e6;
const MENU_SELECTED_BG = 0x4c9aff;
const MENU_DISABLED_FG = 0x7a8290;
const BUTTON_BG = 0x3a4254;
const BUTTON_DISABLED_FG = 0x6f7888;

type StatusAction = "back" | "forward" | "reload" | "copy";

/** Minimum time between frames, in milliseconds. */
const FRAME_INTERVAL = 50;

interface Prompt {
  label: string;
  editor: LineEditor;
  mask: boolean;
  submit: (text: string) => void;
  cancel: () => void;
}

export interface AppOptions {
  cols: number;
  rows: number;
  color: ColorMode;
  write: (data: string) => void;
  /** Directory that upload paths and the downloads directory are relative to. */
  cwd?: string;
  /** Where downloads are saved, relative to `cwd`. Default: webterm-downloads. */
  downloads?: string;
  /** Image protocol used for the page picture; "none" draws it with block characters. */
  graphics?: GraphicsProtocol;
  /** Size of a terminal cell in device pixels. Required for sixel. */
  cellPixels?: { width: number; height: number } | null;
  /** Receives one line per input event and action, for `--log`. */
  log?: (line: string) => void;
}

/**
 * A URL reduced to what is safe to write to a log: no query string or
 * fragment (they carry sign-in tokens) and no credentials.
 */
export function loggableUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search ? "?..." : ""}`;
  } catch {
    return url.slice(0, 80);
  }
}

/** Remove `user:password@` from any URL in the text, so it is never displayed. */
export function hideCredentials(text: string): string {
  return text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1");
}

/**
 * Draw the caret as a solid block in a colour that contrasts with what is
 * under it, keeping the character there readable.
 */
export function paintCaret(screen: Grid, row: number, col: number): void {
  if (row < 0 || row >= screen.rows || col < 0 || col >= screen.cols) return;
  const i = row * screen.cols + col;
  if (screen.attr[i]! & ATTR_CONTINUATION) return;
  const halfBlock = screen.ch[i] === "▀";
  const under = halfBlock ? mix(screen.fg[i]!, screen.bg[i]!, 0.5) : screen.bg[i]!;
  const ch = halfBlock || !screen.ch[i] ? " " : screen.ch[i]!;
  screen.set(row, col, ch, under, luma(under) > 128 ? 0x1a1a1a : 0xf2f2f2, screen.attr[i]! & ATTR_BOLD);
}

/** Escape sequence that puts text on the clipboard of the user's terminal (OSC 52). */
export function clipboardSequence(text: string): string {
  return `\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`;
}

const SPINNER = "|/-\\";

/** Rows per image strip. Only strips whose pixels changed are sent again. */
const STRIP_ROWS = 4;

export class App {
  /** The cells most recently drawn, including the status bar. */
  screen: Grid | null = null;
  /** Where the terminal cursor was last placed, or null when hidden. */
  cursor: { row: number; col: number } | null = null;

  private cols: number;
  private rows: number;
  private frame: Frame | null = null;
  /**
   * "select" is an open drop-down menu; "copy" is Select mode, in which the
   * mouse selects text instead of clicking.
   */
  private mode: "browse" | "prompt" | "hints" | "select" | "copy" = "browse";
  private prompt: Prompt | null = null;
  private hints: { targets: HintTarget[]; labels: string[]; typed: string } | null = null;
  private select: { info: SelectInfo; index: number; top: number } | null = null;
  private message = "";
  private messageUntil = 0;
  private queue: Promise<void> = Promise.resolve();
  private wanted = false;
  private running = false;
  private lastFrameAt = 0;
  private closed = false;
  private heartbeat: ReturnType<typeof setInterval> | undefined;
  private idleWaiters: (() => void)[] = [];
  private buttons = 0;
  private lastClick = { time: 0, col: -1, row: -1, count: 0 };
  private pendingMove: MouseEvent | null = null;
  private lastMoveLogged = 0;
  /** The mouse button currently held, until its release makes it a click. */
  private press: Press | null = null;
  /** In Select mode, the cell where the current selection started. */
  private copyFrom: { col: number; row: number } | null = null;
  /** In Select mode, the cell the pointer has been dragged to. */
  private copyTo: { col: number; row: number } | null = null;
  /** Where the buttons in the status bar were last drawn, for hit-testing clicks. */
  private statusButtons: { from: number; to: number; action: StatusAction }[] = [];
  /** When the page last became busy (0 when idle), and whether the indicator is up. */
  private busySince = 0;
  private showingBusy = false;
  private spinner: ReturnType<typeof setInterval> | undefined;
  /** Image strips cut from `stripsOf`, and the hash of what each one last showed. */
  private strips: { row: number; rows: number; image: Image; hash: number }[] = [];
  private stripsOf: Frame | null = null;
  private shownStrips: number[] = [];
  private finish: (code: number) => void = () => {};
  /** Resolves with the exit code when the user quits. */
  readonly done: Promise<number>;

  constructor(
    private browser: Browser,
    private session: Session,
    private options: AppOptions,
  ) {
    this.cols = options.cols;
    this.rows = options.rows;
    this.done = new Promise((resolveDone) => (this.finish = resolveDone));
  }

  private get pageRows(): number {
    return Math.max(1, this.rows - 1);
  }

  async start(): Promise<void> {
    const { session, browser } = this;
    session.events.dirty = () => this.requestFrame();
    let lastLogged = "";
    session.events.status = () => {
      const state = `${loggableUrl(session.url)} ${session.loading ? "loading" : "loaded"}`;
      if (this.options.log && state !== lastLogged) this.log(`page ${(lastLogged = state)}`);
      this.draw();
    };
    session.events.crashed = () => this.notify("The page crashed. Press Ctrl+R to reload it.", 60000);
    session.events.dialog = (dialog) => {
      if (dialog.type === "prompt") {
        this.openPrompt(
          `${dialog.message} `,
          dialog.defaultPrompt,
          (text) => void session.answerDialog(true, text),
          () => void session.answerDialog(false),
        );
      }
      this.draw();
    };
    session.listen("Page.fileChooserOpened", ({ backendNodeId }) => {
      this.openPrompt(
        "Upload file: ",
        "",
        (path) => {
          if (!path.trim()) return;
          session
            .send("DOM.setFileInputFiles", { files: [resolve(this.options.cwd ?? process.cwd(), path.trim())], backendNodeId })
            .catch((error) => this.notify(`Upload failed: ${(error as Error).message}`));
        },
        () => {},
      );
    });
    await session.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});

    // A page can start a download without being asked, under a name it
    // chooses, and a browser told simply to allow downloads replaces any
    // existing file of that name. So downloads go to a directory of their
    // own, where a file cannot pass for part of whatever is in the working
    // directory; the browser saves each under a random name; and it is
    // then given a cleaned form of the name the page asked for, or the next
    // free variation of it. No existing file is ever replaced.
    const downloads = resolve(this.options.cwd ?? process.cwd(), this.options.downloads ?? DOWNLOADS_DIR);
    const names = new Map<string, string>();
    browser.cdp.on("Browser.downloadWillBegin", ({ guid, suggestedFilename }) => {
      names.set(guid, downloadName(String(suggestedFilename ?? "")));
      this.notify(`Downloading ${names.get(guid)}...`);
    });
    browser.cdp.on("Browser.downloadProgress", ({ guid, state }) => {
      if (typeof guid !== "string" || !/^[0-9a-f-]+$/i.test(guid)) return;
      const name = names.get(guid) ?? "download";
      if (state === "completed") {
        names.delete(guid);
        try {
          const saved = freeName(downloads, name);
          renameSync(join(downloads, guid), join(downloads, saved));
          this.notify(`Saved ${saved} in ${downloads}`, 6000);
        } catch (error) {
          this.notify(`Could not save ${name}: ${(error as Error).message}`, 6000);
        }
      }
      if (state === "canceled") {
        names.delete(guid);
        rmSync(join(downloads, guid), { force: true });
        this.notify(`Download of ${name} failed`, 6000);
      }
    });
    await browser.cdp
      .send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true })
      .catch(() => {});

    await session.watch();
    this.heartbeat = setInterval(() => this.requestFrame(), 1000);
    // Animate the loading indicator, and take it down when activity stops.
    this.spinner = setInterval(() => {
      if (session.busy || this.showingBusy) this.draw();
    }, 120);
    this.requestFrame();
  }

  stop(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    clearInterval(this.spinner);
    if (this.options.graphics === "kitty") this.options.write(KITTY_DELETE_ALL);
  }

  /** Load an address typed by the user. */
  go(address: string): void {
    const url = normalizeUrl(address);
    this.enqueue(async () => {
      try {
        await this.session.navigate(url);
      } catch (error) {
        const message = (error as Error).message;
        // Headless Chromium has no sign-in dialog for HTTP authentication;
        // it just fails the request. Ask here and retry with the answer.
        if (message.includes("ERR_INVALID_AUTH_CREDENTIALS")) this.askCredentials(url);
        else this.notify(hideCredentials(message), 8000);
      }
    });
  }

  private askCredentials(url: string): void {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return;
    }
    this.openPrompt(`User name for ${target.host}: `, "", (user) => {
      this.openPrompt(
        "Password: ",
        "",
        (password) => {
          target.username = user;
          target.password = password;
          this.go(target.href);
        },
        () => {},
        true,
      );
    }, () => {});
  }

  async resize(cols: number, rows: number): Promise<void> {
    this.cols = cols;
    this.rows = rows;
    this.screen = null;
    this.frame = null;
    this.shownStrips = [];
    this.options.write((this.options.graphics === "kitty" ? KITTY_DELETE_ALL : "") + "\x1b[0m\x1b[2J");
    await this.session.resize(cols, this.pageRows);
    this.requestFrame();
  }

  /** Resolves once queued input has been delivered and a frame drawn after it. */
  async idle(): Promise<void> {
    // Input sent to a page that is blocked in alert() or confirm() is not
    // acknowledged until the dialog is answered, so an open dialog counts
    // as idle.
    let delivered = false;
    const queue = this.queue.then(() => void (delivered = true));
    while (!delivered && !this.session.dialog) {
      await Promise.race([queue, new Promise((resolveTick) => setTimeout(resolveTick, 20))]);
    }
    if (this.session.dialog) {
      this.draw();
      return;
    }
    this.requestFrame();
    await new Promise<void>((resolveIdle) => this.idleWaiters.push(resolveIdle));
  }

  // ---------------------------------------------------------------- frames

  private requestFrame(): void {
    this.wanted = true;
    if (!this.running) void this.loop();
  }

  private async loop(): Promise<void> {
    this.running = true;
    while (this.wanted && !this.closed) {
      this.wanted = false;
      const wait = FRAME_INTERVAL - (Date.now() - this.lastFrameAt);
      if (wait > 0) await new Promise((resolveWait) => setTimeout(resolveWait, wait));
      this.lastFrameAt = Date.now();
      // A page blocked in alert() cannot be captured until it is answered,
      // and a crashed one not until it is reloaded.
      if (!this.session.dialog && !this.session.crashed) {
        try {
          const frame = await this.session.frame();
          if (frame.grid.cols === this.cols && frame.grid.rows === this.pageRows) this.frame = frame;
        } catch (error) {
          // Captures interrupted by a navigation fail; try again shortly.
          if (process.env.WEBTERM_DEBUG) process.stderr.write(plainText(`frame failed: ${(error as Error).message}\n`));
          if (!this.closed && !this.browser.cdp.isClosed) setTimeout(() => this.requestFrame(), 100);
        }
      }
      this.draw();
    }
    this.running = false;
    if (!this.wanted) for (const waiter of this.idleWaiters.splice(0)) waiter();
  }

  /** Show a message in the status bar for a few seconds. */
  say(message: string): void {
    this.notify(message, 6000);
  }

  private notify(message: string, durationMs = 4000): void {
    this.message = message;
    this.messageUntil = Date.now() + durationMs;
    this.draw();
    setTimeout(() => this.draw(), durationMs + 20);
  }

  private draw(): void {
    if (this.closed) return;
    const { cols, rows } = this;
    const screen = new Grid(cols, rows);
    if (this.frame) screen.blit(this.frame.grid, 0);
    let cursor = this.mode === "browse" && this.frame ? this.frame.cursor : null;

    if (this.mode === "hints" && this.hints) this.drawHints(screen);
    if (this.mode === "copy") this.drawSelection(screen);
    if (this.mode === "select" && this.select) this.drawSelect(screen);
    const statusCursor = this.drawStatus(screen);
    if (statusCursor !== null) cursor = { row: rows - 1, col: statusCursor };

    // The terminal's own cursor can be invisible (a white bar on a white
    // page, or hidden behind an image), so the caret is also drawn as a cell.
    const kind = this.frame?.focus?.kind;
    const typing = statusCursor !== null || kind === "input" || kind === "textarea" || kind === "editable";
    if (cursor && typing) paintCaret(screen, cursor.row, cursor.col);

    let out = this.drawPicture(screen);
    out += renderDiff(this.screen, screen, this.options.color);
    const moved = cursor?.row !== this.cursor?.row || cursor?.col !== this.cursor?.col;
    if (out || moved) {
      out += cursor ? `\x1b[${cursor.row + 1};${cursor.col + 1}H\x1b[?25h` : "\x1b[?25l";
      // Synchronized output stops terminals that support it from showing a
      // half-drawn frame; others ignore the markers.
      this.options.write(`\x1b[?2026h\x1b[?25l${out}\x1b[?2026l`);
    }
    this.screen = screen;
    this.cursor = cursor;
  }

  /**
   * Send the strips of the page picture that changed, for terminals with an
   * image protocol. Returns the escape sequences; nothing in block mode.
   */
  private drawPicture(screen: Grid): string {
    const protocol = this.options.graphics ?? "none";
    const frame = this.frame;
    if (protocol === "none" || !frame) return "";
    const { cols } = this;
    const pageRows = this.pageRows;
    const pixelsPerRow = frame.image.height / pageRows;

    if (this.stripsOf !== frame) {
      this.stripsOf = frame;
      this.strips = [];
      for (let row = 0; row < pageRows; row += STRIP_ROWS) {
        const rows = Math.min(STRIP_ROWS, pageRows - row);
        const image = cropRows(frame.image, row * pixelsPerRow, (row + rows) * pixelsPerRow);
        this.strips.push({ row, rows, image, hash: hashPixels(image) });
      }
    }

    let out = "";
    const pixelsPerCol = frame.image.width / cols;
    this.strips.forEach((strip, index) => {
      let stale = this.shownStrips[index] !== strip.hash;
      // With images drawn into the cells, text printed over a strip erases
      // part of it. When such a cell goes back to showing the picture (the
      // caret moved on, a character was deleted, a menu closed) the picture
      // there has to be restored. Where it is one flat colour, a blank cell
      // of that colour does it; anything else needs the strip sent again.
      if (!stale && protocol !== "kitty" && this.screen) {
        const from = strip.row * cols;
        const to = (strip.row + strip.rows) * cols;
        for (let i = from; i < to; i++) {
          if ((screen.attr[i]! & ATTR_PICTURE) === 0 || (this.screen.attr[i]! & ATTR_PICTURE) !== 0) continue;
          const row = Math.floor(i / cols);
          const col = i % cols;
          const flat = flatColor(frame.image, col * pixelsPerCol, row * pixelsPerRow, (col + 1) * pixelsPerCol, (row + 1) * pixelsPerRow);
          if (flat < 0) {
            stale = true;
            break;
          }
          screen.set(row, col, " ", flat, flat, 0);
        }
      }
      if (!stale) return;
      this.shownStrips[index] = strip.hash;
      out += `\x1b[${strip.row + 1};1H`;
      if (protocol === "kitty") out += kittyImage(strip.image, index + 1, cols, strip.rows);
      else if (protocol === "iterm") out += itermImage(strip.image, cols, strip.rows);
      else {
        const cell = this.options.cellPixels!;
        out += sixelImage(resize(strip.image, cols * cell.width, strip.rows * cell.height));
      }
      if (protocol !== "kitty" && this.screen) {
        // The image covered every cell of the strip: reprint its text.
        for (let i = strip.row * cols; i < (strip.row + strip.rows) * cols; i++) this.screen.ch[i] = "\0";
      }
    });
    return out;
  }

  /** Draw the bottom row. Returns the cursor column when a prompt is open. */
  private drawStatus(screen: Grid): number | null {
    const row = this.rows - 1;
    const { cols, session } = this;
    this.statusButtons = [];
    for (let col = 0; col < cols; col++) screen.set(row, col, " ", STATUS_FG, STATUS_BG);

    const fit = (text: string, width: number) => {
      let out = "";
      let used = 0;
      for (const ch of text.replace(/\s+/g, " ")) {
        const w = stringWidth(ch);
        if (w !== 1) continue; // keep the status bar to single-width characters
        if (used + 1 > width) break;
        out += ch;
        used++;
      }
      return out;
    };

    if (this.mode === "prompt" && this.prompt) {
      const label = fit(this.prompt.label, Math.max(0, cols - 12));
      screen.write(row, 0, label, ACCENT_FG, ACCENT_BG, ATTR_BOLD);
      const view = this.prompt.editor.view(Math.max(1, cols - label.length - 2), this.prompt.mask);
      screen.write(row, label.length + 1, view.text, STATUS_FG, STATUS_BG);
      return Math.min(cols - 1, label.length + 1 + view.cursor);
    }

    const dialog = session.dialog;
    if (dialog && dialog.type !== "prompt") {
      const tail = dialog.type === "confirm" ? " [y/n]" : " [Enter]";
      screen.write(row, 0, fit(` ${dialog.message}`, cols - tail.length) + tail, ACCENT_FG, ACCENT_BG, ATTR_BOLD);
      return null;
    }
    if (this.mode === "hints" && this.hints) {
      screen.write(row, 0, fit(` Type a label to activate it, Esc to cancel: ${this.hints.typed}`, cols), ACCENT_FG, ACCENT_BG, ATTR_BOLD);
      return null;
    }
    if (this.mode === "select") {
      screen.write(row, 0, fit(" Up/Down to move, Enter to choose, Esc to cancel", cols), ACCENT_FG, ACCENT_BG, ATTR_BOLD);
      return null;
    }
    // Buttons, clickable with the mouse.
    let left = 0;
    const copying = this.mode === "copy";
    const buttons: { label: string; action: StatusAction; enabled: boolean; active?: boolean }[] = [
      { label: " < ", action: "back", enabled: session.canGoBack },
      { label: " > ", action: "forward", enabled: session.canGoForward },
      { label: cols >= 70 ? " Reload " : " R ", action: "reload", enabled: true },
      { label: cols >= 70 ? " Select " : " S ", action: "copy", enabled: true, active: copying },
    ];
    for (const button of buttons) {
      const fg = button.active ? ACCENT_FG : button.enabled ? STATUS_FG : BUTTON_DISABLED_FG;
      screen.write(row, left, button.label, fg, button.active ? ACCENT_BG : BUTTON_BG, button.enabled ? ATTR_BOLD : 0);
      this.statusButtons.push({ from: left, to: left + button.label.length, action: button.action });
      left += button.label.length + 1;
    }
    if (copying) {
      screen.write(row, left, fit(" Drag over text to copy it. Esc to cancel. ", cols - left), ACCENT_FG, ACCENT_BG);
      return null;
    }

    // Activity shorter than a moment is not worth flashing an indicator for.
    const busy = session.busy;
    if (!busy) this.busySince = 0;
    else if (!this.busySince) this.busySince = Date.now();
    this.showingBusy = busy && Date.now() - this.busySince >= 150;
    const badge = this.showingBusy ? ` ${SPINNER[Math.floor(Date.now() / 120) % SPINNER.length]} Loading ` : "";
    screen.write(row, left, badge, ACCENT_FG, ACCENT_BG, ATTR_BOLD);
    left += badge.length;

    if (this.message && Date.now() < this.messageUntil) {
      screen.write(row, left, fit(` ${this.message} `, cols - left), ACCENT_FG, ACCENT_BG);
      return null;
    }

    const help = " ^L address  ^F links  ^Q quit ";
    const showHelp = cols >= help.length + 50;
    const start = left + 1;
    const room = cols - (showHelp ? help.length : 0) - start;
    const url = fit(hideCredentials(session.url), room);
    screen.write(row, start, url, STATUS_FG, STATUS_BG);
    const title = session.title && session.title !== session.url ? fit(` - ${hideCredentials(session.title)}`, room - url.length) : "";
    screen.write(row, start + url.length, title, STATUS_DIM, STATUS_BG);
    if (showHelp) screen.write(row, cols - help.length, help, STATUS_DIM, STATUS_BG);
    return null;
  }

  private drawHints(screen: Grid): void {
    const { targets, labels, typed } = this.hints!;
    const { cellW, cellH } = this.session;
    targets.forEach((target, index) => {
      const label = labels[index]!;
      if (!label.startsWith(typed)) return;
      const row = Math.min(this.pageRows - 1, Math.max(0, Math.round(target.y / cellH)));
      const col = Math.min(this.cols - label.length, Math.max(0, Math.round(target.x / cellW)));
      for (let i = 0; i < label.length; i++) {
        const done = i < typed.length;
        screen.set(row, col + i, label[i]!, done ? 0x8a6d00 : ACCENT_FG, ACCENT_BG, ATTR_BOLD);
      }
    });
  }

  /** Position of the drop-down menu on screen. */
  private selectLayout(): { row: number; col: number; width: number; height: number } {
    const { info } = this.select!;
    const { cellW, cellH } = this.session;
    const longest = Math.max(4, ...info.options.map((option) => stringWidth(option.text)));
    const width = Math.min(this.cols, Math.max(longest + 2, Math.round(info.w / cellW)));
    const height = Math.max(1, Math.min(info.options.length, this.pageRows, 14));
    const col = Math.max(0, Math.min(this.cols - width, Math.round(info.x / cellW)));
    let row = Math.round((info.y + info.h) / cellH);
    if (row + height > this.pageRows) row = Math.round(info.y / cellH) - height;
    row = Math.max(0, Math.min(this.pageRows - height, row));
    return { row, col, width, height };
  }

  private drawSelect(screen: Grid): void {
    const state = this.select!;
    const layout = this.selectLayout();
    if (state.index < state.top) state.top = state.index;
    if (state.index >= state.top + layout.height) state.top = state.index - layout.height + 1;
    for (let line = 0; line < layout.height; line++) {
      const option = state.info.options[state.top + line];
      if (!option) break;
      const selected = state.top + line === state.index;
      const fg = selected ? ACCENT_FG : option.disabled ? MENU_DISABLED_FG : MENU_FG;
      const bg = selected ? MENU_SELECTED_BG : MENU_BG;
      for (let i = 0; i < layout.width; i++) screen.set(layout.row + line, layout.col + i, " ", fg, bg);
      let col = layout.col + 1;
      for (const ch of option.text) {
        if (stringWidth(ch) !== 1) continue;
        if (col >= layout.col + layout.width - 1) break;
        screen.set(layout.row + line, col++, ch, fg, bg);
      }
    }
  }

  // ----------------------------------------------------------------- input

  private enqueue(task: () => Promise<void>): void {
    this.queue = this.queue.then(task).catch((error) => {
      this.log(`  error: ${hideCredentials((error as Error).message)}`);
      if (!this.closed) this.notify((error as Error).message);
    });
  }

  /** Send something to the page, then redraw now and again once it settles. */
  private toPage(task: () => Promise<void>): void {
    this.enqueue(async () => {
      await task();
      this.requestFrame();
      setTimeout(() => this.requestFrame(), 200);
    });
  }

  handleEvents(events: InputEvent[]): void {
    for (const event of events) {
      this.logInput(event);
      if (event.type === "key") this.handleKey(event);
      else if (event.type === "mouse") this.handleMouse(event);
      else if (event.type === "paste") this.handlePaste(event.text);
    }
  }

  private log(line: string): void {
    this.options.log?.(line);
  }

  /** Record an input event. Typed characters are not recorded, only that a key was pressed. */
  private logInput(event: InputEvent): void {
    if (!this.options.log) return;
    if (event.type === "key") {
      const name = [...event.key].length === 1 && !event.ctrl && !event.alt ? "(character)" : event.key;
      this.log(`key ${event.ctrl ? "Ctrl+" : ""}${event.alt ? "Alt+" : ""}${event.shift ? "Shift+" : ""}${name} mode=${this.mode}`);
    } else if (event.type === "paste") {
      this.log(`paste ${event.text.length} characters`);
    } else if (event.type === "mouse" && event.action !== "move") {
      this.log(`mouse ${event.action} button=${event.button} cell=${event.col},${event.row} mode=${this.mode}`);
    } else if (event.type === "mouse") {
      // Motion is frequent; note only that it is arriving.
      const now = Date.now();
      if (now - this.lastMoveLogged > 1000) {
        this.lastMoveLogged = now;
        this.log(`mouse move cell=${event.col},${event.row} (further moves within 1s not logged)`);
      }
    } else if (event.type === "reply") {
      this.log(`terminal reply ${event.kind}: ${event.data.slice(0, 60)}`);
    }
  }

  private openPrompt(label: string, initial: string, submit: (text: string) => void, cancel: () => void, mask = false): void {
    this.mode = "prompt";
    this.prompt = { label, editor: new LineEditor(initial), mask, submit, cancel };
    this.draw();
  }

  private closeOverlay(): void {
    this.mode = "browse";
    this.prompt = null;
    this.hints = null;
    this.select = null;
    this.draw();
  }

  private handlePaste(text: string): void {
    if (this.mode === "prompt" && this.prompt) {
      this.prompt.editor.insert(text);
      this.draw();
    } else if (this.mode === "browse") {
      this.toPage(() => this.session.insertText(text));
    }
  }

  private handleKey(event: KeyEvent): void {
    const { session } = this;
    const { key, ctrl, alt } = event;

    if (ctrl && key === "q") return this.finish(0);
    if (ctrl && key === "c" && (this.mode === "browse" || this.mode === "copy")) {
      // Ctrl+C is "copy", as on any web page. It never quits: losing a
      // session to a copy attempt with nothing selected is too easy.
      const selection = Promise.race([
        session.dialog || session.crashed ? Promise.resolve("") : session.selectedText().catch(() => ""),
        new Promise<string>((resolveLate) => setTimeout(() => resolveLate(""), 400)),
      ]);
      void selection.then((text) => {
        this.setCopyMode(false);
        if (!text) return this.notify("Nothing is selected to copy. Ctrl+Q quits.", 2500);
        this.copyText(text);
      });
      return;
    }
    if (ctrl && key === "s" && (this.mode === "browse" || this.mode === "copy") && !session.dialog) {
      return this.setCopyMode(this.mode !== "copy");
    }
    if (this.mode === "copy" && !session.dialog) {
      if (key === "Escape") return this.setCopyMode(false);
      // Keys that scroll still reach the page; nothing else does, so a
      // stray key cannot change the page while text is being selected.
      const scrolls = ["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End"];
      if (scrolls.includes(key) && !ctrl && !alt) this.toPage(() => session.sendKey(event));
      return;
    }

    const dialog = session.dialog;
    if (dialog && dialog.type !== "prompt") {
      const accept = key === "Enter" || key === "y" || key === "Y" || key === " ";
      const dismiss = key === "Escape" || key === "n" || key === "N";
      if (dialog.type === "alert" ? accept || dismiss : accept) void session.answerDialog(true).then(() => this.requestFrame());
      else if (dismiss) void session.answerDialog(false).then(() => this.requestFrame());
      return;
    }

    if (this.mode === "prompt" && this.prompt) {
      const prompt = this.prompt;
      if (key === "Enter") {
        this.closeOverlay();
        prompt.submit(prompt.editor.text);
      } else if (key === "Escape" || (ctrl && (key === "c" || key === "g"))) {
        this.closeOverlay();
        prompt.cancel();
      } else {
        prompt.editor.handle(event);
        this.draw();
      }
      return;
    }

    if (this.mode === "hints" && this.hints) {
      const hints = this.hints;
      if (key === "Escape" || ctrl) return this.closeOverlay();
      if (key === "Backspace") hints.typed = hints.typed.slice(0, -1);
      else if (key.length === 1) hints.typed += key.toLowerCase();
      const matches = hints.labels.filter((label) => label.startsWith(hints.typed));
      if (matches.length === 0) return this.closeOverlay();
      const exact = hints.labels.indexOf(hints.typed);
      if (exact === -1) return this.draw();
      const target = hints.targets[exact]!;
      this.closeOverlay();
      if (target.select) {
        this.enqueue(async () => this.openSelect(await session.describeSelect({ hint: exact })));
      } else {
        this.toPage(() => session.clickAt(target.x + target.w / 2, target.y + target.h / 2));
      }
      return;
    }

    if (this.mode === "select" && this.select) {
      const state = this.select;
      const count = state.info.options.length;
      const step = (delta: number) => {
        let index = state.index;
        for (let i = 0; i < count; i++) {
          index = Math.min(count - 1, Math.max(0, index + delta));
          if (!state.info.options[index]!.disabled) break;
        }
        if (!state.info.options[index]!.disabled) state.index = index;
        this.draw();
      };
      if (key === "Escape") this.closeOverlay();
      else if (key === "Enter" || key === " ") this.chooseOption(state.index);
      else if (key === "ArrowUp") step(-1);
      else if (key === "ArrowDown" || key === "Tab") step(1);
      else if (key === "PageUp") step(-10);
      else if (key === "PageDown") step(10);
      else if (key === "Home") { state.index = 0; this.draw(); }
      else if (key === "End") { state.index = count - 1; this.draw(); }
      else if (key.length === 1 && !ctrl && !alt) {
        // Type a letter to jump to the next option starting with it.
        const wanted = key.toLowerCase();
        for (let i = 1; i <= count; i++) {
          const index = (state.index + i) % count;
          const option = state.info.options[index]!;
          if (!option.disabled && option.text.toLowerCase().startsWith(wanted)) {
            state.index = index;
            break;
          }
        }
        this.draw();
      }
      return;
    }

    if (ctrl && key === "l") {
      const current = session.url === "about:blank" ? "" : hideCredentials(session.url);
      this.openPrompt("Address: ", current, (text) => text.trim() && this.go(text), () => {});
      return;
    }
    if ((ctrl && key === "r") || key === "F5") return this.navigate("reload");
    if (alt && key === "ArrowLeft") return this.navigate("back");
    if (alt && key === "ArrowRight") return this.navigate("forward");
    if (ctrl && key === "f") {
      this.enqueue(async () => {
        const targets = await session.hints();
        if (targets.length === 0) return this.notify("Nothing to activate on this screen", 2000);
        this.hints = { targets, labels: hintLabels(targets.length), typed: "" };
        this.mode = "hints";
        this.draw();
      });
      return;
    }
    if ((key === "Enter" || key === " ") && !ctrl && !alt && this.frame?.focus?.kind === "select") {
      this.enqueue(async () => {
        const info = await session.describeSelect("focused");
        if (info) this.openSelect(info);
        else await session.sendKey(event);
      });
      return;
    }
    this.toPage(() => session.sendKey(event));
  }

  /** Go back, go forward or reload; shared by the keys and the status-bar buttons. */
  private navigate(action: StatusAction): void {
    const { session } = this;
    this.log(`  ${action}`);
    if (action === "copy") return this.setCopyMode(this.mode !== "copy");
    if (this.mode === "copy") this.setCopyMode(false);
    if (action === "reload") {
      this.message = "";
      this.enqueue(() => session.reload());
      return;
    }
    this.enqueue(async () => {
      const moved = action === "back" ? await session.back() : await session.forward();
      if (!moved) this.notify(action === "back" ? "No earlier page" : "No later page", 1500);
    });
  }

  /** Enter or leave Select mode, in which dragging selects text instead of the mouse clicking. */
  private setCopyMode(on: boolean): void {
    if (on && this.mode !== "browse") return;
    if (!on && this.mode !== "copy") return;
    this.mode = on ? "copy" : "browse";
    this.press = null;
    this.copyFrom = null;
    this.copyTo = null;
    this.draw();
  }

  /** Put text on the clipboard and say so. */
  private copyText(text: string): void {
    const limit = 200000;
    const kept = text.slice(0, limit);
    this.options.write(clipboardSequence(kept));
    const count = [...kept].length;
    this.notify(`Copied ${count} character${count === 1 ? "" : "s"}${text.length > limit ? " (truncated)" : ""}`, 2500);
    this.log(`  copied ${count} characters`);
  }

  private openSelect(info: SelectInfo | null): void {
    if (!info || info.options.length === 0) return;
    this.select = { info, index: Math.max(0, info.selectedIndex), top: 0 };
    this.mode = "select";
    this.draw();
  }

  private chooseOption(index: number): void {
    const option = this.select?.info.options[index];
    this.closeOverlay();
    if (!option || option.disabled) return;
    this.toPage(() => this.session.chooseOption(index));
  }

  private handleMouse(event: MouseEvent): void {
    const { session } = this;
    if (session.dialog) return;

    if (this.mode === "select" && this.select) {
      if (event.action === "wheel") {
        const count = this.select.info.options.length;
        this.select.index = Math.min(count - 1, Math.max(0, this.select.index + event.deltaY));
        return this.draw();
      }
      if (event.action !== "down") return;
      const layout = this.selectLayout();
      const inside = event.row >= layout.row && event.row < layout.row + layout.height && event.col >= layout.col && event.col < layout.col + layout.width;
      if (inside) this.chooseOption(this.select.top + event.row - layout.row);
      else this.closeOverlay();
      return;
    }
    if (this.mode !== "browse" && this.mode !== "copy") {
      if (event.action === "down") {
        this.prompt?.cancel();
        this.closeOverlay();
      }
      return;
    }

    if (event.row >= this.pageRows) {
      if (event.action !== "down") return;
      const button = this.statusButtons.find((b) => event.col >= b.from && event.col < b.to);
      if (button) this.navigate(button.action);
      // Anywhere else on the bar edits the address.
      else if (this.mode === "browse") this.handleKey({ type: "key", key: "l", ctrl: true, alt: false, shift: false });
      return;
    }

    let modifiers = 0;
    if (event.alt) modifiers |= MODIFIER_ALT;
    if (event.ctrl) modifiers |= MODIFIER_CTRL;
    if (event.shift) modifiers |= MODIFIER_SHIFT;

    if (event.action === "wheel") {
      this.toPage(() =>
        session.mouse("mouseWheel", event.col, event.row, {
          deltaY: event.deltaY * session.cellH * 3,
          deltaX: event.deltaX * session.cellW * 6,
          modifiers,
        }),
      );
      return;
    }

    if (this.mode === "copy") return this.handleCopyMouse(event);

    // Outside Select mode the mouse only clicks. A terminal reports the
    // pointer in whole cells, so the small slip of a hand during a click can
    // look like a move to the next cell; treating every press and release as
    // a click at the cell that was pressed means a link is never mistaken
    // for the start of a drag.
    if (event.action === "move") {
      if (this.press) return; // button held: not hovering
      // Motion arrives far faster than it is useful to forward; only the
      // latest position is sent.
      const sending = this.pendingMove !== null;
      this.pendingMove = event;
      if (sending) return;
      this.enqueue(async () => {
        const latest = this.pendingMove!;
        this.pendingMove = null;
        await session.mouse("mouseMoved", latest.col, latest.row, { modifiers });
      });
      return;
    }

    if (event.action === "down") {
      const now = Date.now();
      const repeat = now - this.lastClick.time < 400 && this.lastClick.col === event.col && this.lastClick.row === event.row;
      // Single, double (word) and triple (paragraph) clicks, then around again.
      const count = repeat ? (this.lastClick.count % 3) + 1 : 1;
      this.lastClick = { time: now, col: event.col, row: event.row, count };
      const press: Press = { col: event.col, row: event.row, button: event.button, count, modifiers, consumed: false };
      this.press = press;
      this.enqueue(async () => {
        const x = (press.col + 0.5) * session.cellW;
        const y = (press.row + 0.5) * session.cellH;
        if (this.options.log) {
          const target = await session.describePoint(x, y).catch((error) => `unknown (${(error as Error).message})`);
          this.log(`  press at page ${x},${y}: ${target}`);
        }
        if (press.button !== 0) return;
        const info = await session.describeSelect({ x, y }).catch(() => null);
        if (!info) return;
        // A drop-down: the terminal menu replaces the click.
        press.consumed = true;
        this.openSelect(info);
      });
      return;
    }

    // Release.
    const press = this.press;
    this.press = null;
    if (!press || press.button !== event.button) return;
    // Letting go well away from where the button went down cancels the
    // click, as it does in a browser.
    const cancelled = Math.abs(event.col - press.col) > CLICK_SLIP_COLS || Math.abs(event.row - press.row) > CLICK_SLIP_ROWS;
    this.toPage(async () => {
      if (press.consumed) return this.log("  release ignored: the press opened a menu");
      if (cancelled) return this.log(`  click cancelled: released at cell ${event.col},${event.row}`);
      const bit = press.button === 0 ? 1 : press.button === 2 ? 2 : 4;
      const options = { button: press.button, clickCount: press.count, modifiers: press.modifiers };
      await session.mouse("mousePressed", press.col, press.row, { ...options, buttons: bit });
      await session.mouse("mouseReleased", press.col, press.row, { ...options, buttons: 0 });
      this.log(`  click sent, count ${press.count}, pointer scale ${session.pointerScale ?? "not measured"}`);
    });
  }

  /**
   * Select mode: dragging selects the text between the two ends of the drag
   * in the page's own text order, as a browser does, both ends included,
   * and copies it when the button is released. The text is taken from the
   * cells on screen rather than from the page, so what is highlighted is
   * exactly what is copied, whatever the page says about its text being
   * selectable.
   */
  private handleCopyMouse(event: MouseEvent): void {
    if (event.button !== 0 && event.action === "down") return;
    const cell = { col: Math.max(0, Math.min(this.cols - 1, event.col)), row: Math.max(0, Math.min(this.pageRows - 1, event.row)) };

    if (event.action === "down") {
      this.copyFrom = cell;
      this.copyTo = cell;
      this.log(`  selection started at cell ${cell.col},${cell.row}`);
      return this.draw();
    }
    const from = this.copyFrom;
    if (!from) return;
    this.copyTo = cell;
    if (event.action === "move") return this.draw();

    // Release.
    this.copyFrom = null;
    this.copyTo = null;
    const moved = cell.col !== from.col || cell.row !== from.row;
    this.log(`  selection ended at cell ${cell.col},${cell.row}`);
    if (!moved || !this.frame) return this.draw(); // a plain click selects nothing; stay in Select mode
    const text = selectionText(this.frame.grid, selectedCells(this.frame.grid, from, cell));
    if (!text) {
      this.notify("No text there to select", 2000);
      return;
    }
    this.setCopyMode(false);
    this.copyText(text);
  }

  /** Highlight the cells selected so far in Select mode. */
  private drawSelection(screen: Grid): void {
    const from = this.copyFrom;
    const to = this.copyTo;
    const page = this.frame?.grid;
    if (!from || !to || !page) return;
    for (const cell of selectedCells(page, from, to)) {
      const row = Math.floor(cell / page.cols);
      const col = cell % page.cols;
      if (row >= this.pageRows || row >= screen.rows || col >= screen.cols) continue;
      const i = row * screen.cols + col;
      const attr = screen.attr[i]!;
      if (attr & ATTR_CONTINUATION) {
        screen.bg[i] = SELECTION_BG;
        screen.attr[i] = ATTR_CONTINUATION;
        continue;
      }
      const ch = attr & ATTR_PICTURE || screen.ch[i] === "▀" || !screen.ch[i] ? " " : screen.ch[i]!;
      screen.set(row, col, ch, SELECTION_FG, SELECTION_BG, attr & ATTR_BOLD);
    }
  }
}

interface Press {
  col: number;
  row: number;
  button: number;
  count: number;
  modifiers: number;
  /** The press was used for something else (a drop-down menu) and must not reach the page. */
  consumed: boolean;
}

/** Where downloads go, relative to the directory webterm was started in. */
export const DOWNLOADS_DIR = "webterm-downloads";

/**
 * A file name for a download, from the name the page asked for: one plain
 * name, with no directory in it, no control characters, nothing a shell or
 * Windows treats specially at its ends, and not hidden.
 */
export function downloadName(asked: string): string {
  const name = asked
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "_")
    .replace(/[\\/:*?"<>|]/g, "_")
    .replace(/^[.\s~-]+/, "")
    .replace(/[.\s]+$/, "")
    .slice(0, 200);
  return name || "download";
}

/** The name itself if nothing in the directory has it, otherwise "name (1).ext", "name (2).ext" and so on. */
export function freeName(directory: string, name: string): string {
  if (!existsSync(join(directory, name))) return name;
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let n = 1; ; n++) {
    const candidate = `${stem} (${n})${extension}`;
    if (!existsSync(join(directory, candidate))) return candidate;
  }
}

/** How far from the pressed cell the button may be released and still count as a click. */
const CLICK_SLIP_COLS = 3;
const CLICK_SLIP_ROWS = 1;

const SELECTION_BG = 0x2f65ca;
const SELECTION_FG = 0xffffff;

/**
 * Decide how the page picture is drawn, from what was asked for and what the
 * terminal reported. `scale` is screenshot pixels per CSS pixel.
 */
export function choosePicture(
  requested: CliOptions["graphics"],
  capabilities: Pick<Capabilities, "graphics" | "cellPixels">,
  cellW: number,
): { protocol: GraphicsProtocol; scale: number; note?: string } {
  if (requested === "off") return { protocol: "none", scale: 1 };
  const protocol = requested === "auto" ? capabilities.graphics : requested;
  // Falling back to block characters is the normal case in many terminals
  // and needs no comment.
  if (protocol === "none") return { protocol: "none", scale: 1 };
  const cell = capabilities.cellPixels;
  if (protocol === "sixel" && !cell) {
    // Sixel images cannot be scaled by the terminal, so the exact cell size
    // in pixels is needed to make them line up with the text.
    return { protocol: "none", scale: 1, note: "Sixel needs the terminal's cell size, which it did not report; using block characters" };
  }
  // Match the terminal's resolution when it is known; otherwise oversample
  // and let the terminal scale the image down.
  const scale = cell ? Math.min(3, Math.max(1, cell.width / cellW)) : 1.5;
  return { protocol, scale };
}

/** Run the interactive browser on the process's terminal. */
export async function runApp(options: CliOptions & { url: string }): Promise<number> {
  const terminal = new Terminal();
  if (!terminal.isInteractive) {
    throw new Error("an interactive terminal is required; use --dump to print a page without one");
  }
  const cols = options.cols ?? terminal.cols;
  const rows = options.rows ?? terminal.rows;

  const browser = await launchChrome({
    browserPath: options.browserPath,
    profileDir: options.profileDir,
    width: cols * options.cellW,
    height: rows * options.cellW * 2,
    insecure: options.insecure,
    noSandbox: options.noSandbox,
  });

  let app: App | undefined;
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    app?.stop();
    terminal.leave();
  };
  process.on("exit", restore);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
      restore();
      void browser.close().finally(() => process.exit(130));
    });
  }

  try {
    terminal.enter();
    const capabilities = await terminal.probe();
    const picture = choosePicture(options.graphics, capabilities, options.cellW);

    let log: ((line: string) => void) | undefined;
    if (options.logFile) {
      const started = Date.now();
      const file = options.logFile;
      log = (line) => {
        try {
          // Lines can carry text from a page or the terminal; nothing in
          // the log may act on the terminal it is later read in.
          appendFileSync(file, `${((Date.now() - started) / 1000).toFixed(3).padStart(8)}  ${plainText(line).replace(/\n/g, " ")}\n`, { mode: 0o600 });
        } catch {
          // A log that cannot be written must not break the session.
        }
      };
      const env = process.env;
      log(`webterm started on ${process.platform}-${process.arch}, screen ${cols}x${rows}, browser ${browser.path}`);
      log(`environment TERM=${env.TERM ?? ""} TERM_PROGRAM=${env.TERM_PROGRAM ?? ""} WT_SESSION=${env.WT_SESSION ? "set" : "unset"} SSH=${env.SSH_CONNECTION ? "yes" : "no"}`);
      log(`terminal reported: colour=${capabilities.color} graphics=${capabilities.graphics} cell=${capabilities.cellPixels ? `${capabilities.cellPixels.width}x${capabilities.cellPixels.height}px` : "unknown"} name=${capabilities.version || "unknown"}`);
      log(`drawing pictures with ${picture.protocol} at scale ${picture.scale}${picture.note ? ` (${picture.note})` : ""}`);
    }
    const session = await Session.create(browser, {
      cols,
      rows: Math.max(1, rows - 1),
      cellW: options.cellW,
      picture: picture.protocol === "none" ? "blocks" : picture.protocol === "kitty" ? "under" : "replace",
      scale: picture.scale,
    });
    app = new App(browser, session, {
      cols,
      rows,
      color: options.color ?? capabilities.color,
      write: (data) => terminal.write(data),
      graphics: picture.protocol,
      cellPixels: capabilities.cellPixels,
      downloads: options.downloads,
      log,
    });
    if (picture.note) setTimeout(() => app?.say(picture.note!), 500);
    const running = app;
    terminal.onInput((events) => running.handleEvents(events));
    terminal.onResized(() => {
      if (options.cols === undefined && options.rows === undefined) void running.resize(terminal.cols, terminal.rows);
    });
    const crashed = new Promise<number>((resolveCrash) => {
      browser.cdp.on("close", () => resolveCrash(1));
    });
    await running.start();
    running.go(options.url);
    const code = await Promise.race([running.done, crashed]);
    restore();
    if (code !== 0) process.stderr.write(`webterm: the browser exited unexpectedly\n${plainText(browser.stderrTail())}\n`);
    return code;
  } finally {
    restore();
    await browser.close();
  }
}
