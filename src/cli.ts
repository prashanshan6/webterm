#!/usr/bin/env bun
// Command-line entry point.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome } from "./chrome.ts";
import { plainText, renderLines, type ColorMode } from "./grid.ts";
import { Session } from "./session.ts";

const VERSION = "0.1.1";

const HELP = `webterm ${VERSION} - render web pages in a terminal

Usage:
  webterm [options] <url>
  webterm --doctor
  webterm --install-browser

Options:
  --dump             Print one frame to stdout and exit (no interaction)
  --plain            With --dump: text only, no colour codes
  --cols <n>         Width in cells (default: terminal width)
  --rows <n>         Height in cells (default: terminal height)
  --cell <px>        CSS pixels per cell width, 6-12 (default 8). Larger
                     values fit more of a page on screen
  --color <mode>     truecolor, 256, 16 or none (default: detect)
  --graphics <mode>  How to draw images: auto, kitty, iterm, sixel or off.
                     auto (the default) uses the terminal's image protocol
                     when it has one, for sharp images, and block characters
                     otherwise. off always uses block characters
  --wait <ms>        With --dump: extra time to let the page settle
  --insecure         Accept invalid or self-signed TLS certificates, on every
                     site visited in the session
  --downloads <dir>  Where downloads are saved (default: webterm-downloads in
                     the current directory)
  --no-sandbox       Run the browser without its sandbox. Needed in most
                     containers; a page that breaks out of the browser then
                     has this user's access. Always on when run as root.
                     WEBTERM_NO_SANDBOX=1 does the same
  --browser <path>   Chromium, Chrome, Edge or chrome-headless-shell binary
  --profile <dir>    Browser profile directory (logins persist here)
  --temp-profile     Use a throwaway profile
  --log <file>       Write a diagnostic log: what the terminal reported, each
                     key and click received and what was done with it. Typed
                     characters and URL query strings are not recorded
  --install-browser  Download chrome-headless-shell for this machine
  --doctor           Check that the browser and its libraries are usable here
  -h, --help         Show this help
  -v, --version      Show the version

Keys while browsing:
  Ctrl+L  enter an address        Alt+Left / Alt+Right  back / forward
  Ctrl+R  reload                  Ctrl+F                follow a link by label
  Tab / Shift+Tab  move focus     Ctrl+Q                quit
  Ctrl+S  select mode: drag over text to copy it (Esc to leave)
  Ctrl+C  copy the selected text; it never quits
  Everything else goes to the page. The mouse clicks, and scrolls with the wheel.
`;

export interface CliOptions {
  url?: string;
  dump: boolean;
  plain: boolean;
  cols?: number;
  rows?: number;
  cellW: number;
  color?: ColorMode;
  graphics: "auto" | "kitty" | "iterm" | "sixel" | "off";
  waitMs: number;
  insecure: boolean;
  downloads?: string;
  noSandbox: boolean;
  browserPath?: string;
  profileDir?: string;
  tempProfile: boolean;
  /** File to append a diagnostic log to. */
  logFile?: string;
  installBrowser: boolean;
  doctor: boolean;
  help: boolean;
  version: boolean;
}

export function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    dump: false,
    plain: false,
    cellW: 8,
    graphics: "auto",
    waitMs: 0,
    insecure: false,
    noSandbox: process.env.WEBTERM_NO_SANDBOX === "1",
    tempProfile: false,
    installBrowser: false,
    doctor: false,
    help: false,
    version: false,
  };
  const value = (flag: string, i: number): string => {
    const next = argv[i + 1];
    if (next === undefined) throw new Error(`${flag} needs a value`);
    return next;
  };
  const integer = (flag: string, i: number, min: number, max: number): number => {
    const n = Number(value(flag, i));
    if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${flag} must be a whole number from ${min} to ${max}`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--dump": options.dump = true; break;
      case "--plain": options.plain = true; break;
      case "--cols": options.cols = integer(arg, i++, 20, 1000); break;
      case "--rows": options.rows = integer(arg, i++, 5, 1000); break;
      case "--cell": options.cellW = integer(arg, i++, 6, 12); break;
      case "--wait": options.waitMs = integer(arg, i++, 0, 600000); break;
      case "--color": {
        const mode = value(arg, i++);
        if (!["truecolor", "256", "16", "none"].includes(mode)) throw new Error("--color must be truecolor, 256, 16 or none");
        options.color = mode as ColorMode;
        break;
      }
      case "--graphics": {
        const mode = value(arg, i++);
        if (!["auto", "kitty", "iterm", "sixel", "off"].includes(mode)) throw new Error("--graphics must be auto, kitty, iterm, sixel or off");
        options.graphics = mode as CliOptions["graphics"];
        break;
      }
      case "--insecure": options.insecure = true; break;
      case "--downloads": options.downloads = value(arg, i++); break;
      case "--no-sandbox": options.noSandbox = true; break;
      case "--browser": options.browserPath = value(arg, i++); break;
      case "--profile": options.profileDir = value(arg, i++); break;
      case "--temp-profile": options.tempProfile = true; break;
      case "--log": options.logFile = value(arg, i++); break;
      case "--install-browser": options.installBrowser = true; break;
      case "--doctor": options.doctor = true; break;
      case "-h": case "--help": options.help = true; break;
      case "-v": case "--version": options.version = true; break;
      default:
        if (arg.startsWith("-")) throw new Error(`unknown option ${arg}`);
        if (options.url) throw new Error(`unexpected argument ${arg}`);
        options.url = arg;
    }
  }
  return options;
}

/** Accept "host:port/path" and bare host names as well as full URLs. */
export function normalizeUrl(input: string): string {
  const text = input.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^(about|data|file|view-source):/i.test(text)) return text;
  if (/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[)/i.test(text) || /^[^/]+:\d+(\/|$)/.test(text)) {
    return `http://${text}`;
  }
  return `https://${text}`;
}

async function main(): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`webterm: ${plainText((error as Error).message)}\nTry webterm --help\n`);
    return 2;
  }
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (options.installBrowser) {
    const { installBrowser } = await import("./install.ts");
    await installBrowser((line) => process.stderr.write(line + "\n"));
    return 0;
  }
  if (options.doctor) {
    const { runDoctor } = await import("./doctor.ts");
    const report = runDoctor(options.browserPath);
    process.stdout.write(report.lines.join("\n") + "\n");
    return report.ok ? 0 : 1;
  }
  if (!options.url) {
    process.stderr.write(HELP);
    return 2;
  }

  const url = normalizeUrl(options.url);
  let tempProfile: string | undefined;
  if (options.tempProfile) tempProfile = mkdtempSync(join(tmpdir(), "webterm-profile-"));
  const cleanup = () => {
    if (!tempProfile) return;
    try {
      rmSync(tempProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // The browser may still hold a lock for a moment; the OS clears temp.
    }
  };

  if (options.dump) {
    const cols = options.cols ?? process.stdout.columns ?? 100;
    const rows = options.rows ?? (process.stdout.rows ? process.stdout.rows - 1 : 40);
    const browser = await launchChrome({
      browserPath: options.browserPath,
      profileDir: tempProfile ?? options.profileDir,
      width: cols * options.cellW,
      height: rows * options.cellW * 2,
      insecure: options.insecure,
      noSandbox: options.noSandbox,
    });
    try {
      const session = await Session.create(browser, { cols, rows, cellW: options.cellW });
      await session.navigate(url);
      await session.settle();
      if (options.waitMs) await new Promise((resolve) => setTimeout(resolve, options.waitMs));
      const frame = await session.frame();
      if (process.env.WEBTERM_DEBUG) {
        const fonts = await session.evaluate<string>(
          `JSON.stringify({fonts:[...document.fonts].map(f=>f.family+":"+f.status),` +
            `family:getComputedStyle(document.body).fontFamily,` +
            `width:(()=>{const s=document.createElement("span");s.textContent="abcdefghij";document.body.appendChild(s);const w=s.getBoundingClientRect().width;s.remove();return w})()})`,
        );
        process.stderr.write(plainText(`debug: ${fonts}\n${browser.stderrTail()}\n`));
      }
      const mode: ColorMode = options.plain ? "none" : options.color ?? "truecolor";
      process.stdout.write((mode === "none" ? frame.grid.toText() : renderLines(frame.grid, mode)) + "\n");
    } finally {
      await browser.close();
      cleanup();
    }
    return 0;
  }

  const { runApp } = await import("./app.ts");
  try {
    return await runApp({ ...options, url, profileDir: tempProfile ?? options.profileDir });
  } finally {
    cleanup();
  }
}

if (import.meta.main) {
  // Waiting on the browser does not by itself keep the process alive; without
  // this, an unanswered request would end the program silently with status 0.
  const keepAlive = setInterval(() => {}, 1 << 30);
  main().finally(() => clearInterval(keepAlive)).then(
    (code) => process.exit(code),
    (error) => {
      process.stderr.write(`webterm: ${plainText((error as Error).message)}\n`);
      process.exit(1);
    },
  );
}
