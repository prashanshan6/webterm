// The controlling terminal: raw mode, screen setup and teardown, input
// decoding, and capability detection.

import type { ColorMode } from "./grid.ts";
import { InputParser, type InputEvent, type ReplyEvent } from "./input.ts";

const ENTER =
  "\x1b[?1049h" + // alternate screen
  "\x1b[?25l" + // hide cursor
  "\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h" + // mouse: buttons, drag, motion, SGR coordinates
  "\x1b[?2004h"; // bracketed paste

const LEAVE =
  "\x1b[?2004l" +
  "\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l" +
  "\x1b[0m\x1b[?25h" +
  "\x1b[?1049l";

export type GraphicsProtocol = "kitty" | "iterm" | "sixel" | "none";

export interface Capabilities {
  color: ColorMode;
  graphics: GraphicsProtocol;
  /** Size of one cell in device pixels, when the terminal reports it. */
  cellPixels: { width: number; height: number } | null;
  /** Terminal name and version, when the terminal reports it. */
  version: string;
}

/**
 * Decide the colour depth. Environment variables are not forwarded over SSH,
 * so when they say nothing the terminal's own answer to a truecolour probe
 * (`sgrReply`) decides, and 256 colours is the fallback every terminal
 * handles.
 */
export function detectColorMode(
  env: Record<string, string | undefined>,
  platform: string,
  sgrReply: string | undefined,
): ColorMode {
  const term = env.TERM ?? "";
  if (env.NO_COLOR) return "none";
  if (term === "dumb") return "none";
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? "")) return "truecolor";
  if (env.WT_SESSION) return "truecolor";
  if (/^(iTerm\.app|WezTerm|vscode|ghostty|Hyper|rio)$/i.test(env.TERM_PROGRAM ?? "")) return "truecolor";
  if (/(-direct|^xterm-kitty|^alacritty|^foot|^wezterm|ghostty|^contour)/.test(term)) return "truecolor";
  // The probe sets background 1;2;3 and reads the SGR state back.
  if (sgrReply && /48[:;]2[:;]+1[:;]2[:;]3/.test(sgrReply)) return "truecolor";
  if (env.TERM_PROGRAM === "Apple_Terminal") return "256";
  // Windows consoles have handled 24-bit colour since Windows 10.
  if (platform === "win32") return "truecolor";
  if (term === "linux") return "16";
  return "256";
}

export function detectGraphics(
  env: Record<string, string | undefined>,
  replies: { da1?: string; kitty?: string; version?: string },
): GraphicsProtocol {
  if (replies.kitty && /;OK$/.test(replies.kitty)) return "kitty";
  const name = `${replies.version ?? ""} ${env.TERM_PROGRAM ?? ""} ${env.LC_TERMINAL ?? ""}`;
  if (/iTerm|WezTerm|mintty|VSCode|vscode/i.test(name)) return "iterm";
  // Attribute 4 in the device attributes means sixel graphics.
  if (replies.da1 && replies.da1.split(";").slice(1).includes("4")) return "sixel";
  return "none";
}

export class Terminal {
  private parser = new InputParser();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private inputHandler: (events: InputEvent[]) => void = () => {};
  private resizeHandler: () => void = () => {};
  private active = false;
  private onData = (chunk: Buffer) => this.receive(chunk);
  private onResize = () => this.resizeHandler();

  constructor(
    private stdin: NodeJS.ReadStream = process.stdin,
    private stdout: NodeJS.WriteStream = process.stdout,
  ) {}

  get cols(): number {
    return this.stdout.columns || 80;
  }

  get rows(): number {
    return this.stdout.rows || 24;
  }

  get isInteractive(): boolean {
    return Boolean(this.stdin.isTTY && this.stdout.isTTY);
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.stdin.setRawMode(true);
    this.stdin.resume();
    this.stdin.on("data", this.onData);
    this.stdout.on("resize", this.onResize);
    this.stdout.write(ENTER);
  }

  leave(): void {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.flushTimer);
    this.stdin.off("data", this.onData);
    this.stdout.off("resize", this.onResize);
    this.stdout.write(LEAVE);
    try {
      this.stdin.setRawMode(false);
    } catch {
      // The terminal has already gone away.
    }
    this.stdin.pause();
  }

  write(data: string): void {
    this.stdout.write(data);
  }

  onInput(handler: (events: InputEvent[]) => void): void {
    this.inputHandler = handler;
  }

  onResized(handler: () => void): void {
    this.resizeHandler = handler;
  }

  private receive(chunk: Buffer): void {
    clearTimeout(this.flushTimer);
    const events = this.parser.feed(chunk);
    if (events.length) this.inputHandler(events);
    if (this.parser.hasPending) {
      this.flushTimer = setTimeout(() => {
        const rest = this.parser.flush();
        if (rest.length) this.inputHandler(rest);
      }, 40);
    }
  }

  /**
   * Ask the terminal what it supports. Every terminal answers the final
   * device-attributes query, so its reply marks the end of the answers and
   * unsupported queries cost no waiting time.
   */
  async probe(env: Record<string, string | undefined> = process.env, timeoutMs = 700): Promise<Capabilities> {
    const replies: Partial<Record<ReplyEvent["kind"], string>> = {};
    const previous = this.inputHandler;
    const pendingKeys: InputEvent[] = [];
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.inputHandler = (events) => {
        for (const event of events) {
          if (event.type !== "reply") {
            pendingKeys.push(event);
            continue;
          }
          replies[event.kind] ??= event.data;
          if (event.kind === "da1") {
            clearTimeout(timer);
            resolve();
          }
        }
      };
      this.stdout.write(
        "\x1b[48;2;1;2;3m\x1bP$qm\x1b\\\x1b[0m" + // truecolour probe
          "\x1b[>q" + // terminal name and version
          "\x1b[16t" + // cell size in pixels
          "\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\" + // kitty graphics
          "\x1b[c", // device attributes, answered last
      );
    });
    this.inputHandler = previous;
    // Terminals that do not understand a query may have printed part of it.
    this.stdout.write("\x1b[0m\x1b[2J\x1b[H");
    if (pendingKeys.length) queueMicrotask(() => this.inputHandler(pendingKeys));

    let cellPixels: Capabilities["cellPixels"] = null;
    if (replies.cell) {
      const [height, width] = replies.cell.split(";").map(Number);
      if (height && width) cellPixels = { width, height };
    }
    return {
      color: detectColorMode(env, process.platform, replies.sgr),
      graphics: detectGraphics(env, replies),
      cellPixels,
      version: replies.version ?? "",
    };
  }
}
