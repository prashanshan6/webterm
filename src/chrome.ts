// Locate and launch a headless Chromium, and connect to it over CDP.

import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { Cdp, pipeTransport, webSocketTransport, type Transport } from "./cdp.ts";
import { CELL_FONT_BASE64 } from "./font-data.ts";

const isWindows = process.platform === "win32";
const isMac = process.platform === "darwin";
const exe = isWindows ? ".exe" : "";

/** Per-user directory for the downloaded browser and the profile. */
export function dataDir(): string {
  if (process.env.WEBTERM_HOME) return process.env.WEBTERM_HOME;
  if (isWindows) return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "webterm");
  if (isMac) return join(homedir(), "Library", "Application Support", "webterm");
  return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "webterm");
}

/**
 * Where this program really is. It is usually started through a link in a
 * directory on the PATH, and the browser sits beside the program itself.
 */
function ownPath(): string {
  try {
    return realpathSync(process.execPath);
  } catch {
    return process.execPath;
  }
}

function headlessShellIn(dir: string): string | undefined {
  // Matches the layout of the Chrome for Testing archives:
  //   <dir>/chrome-headless-shell-linux64/chrome-headless-shell
  if (!existsSync(dir)) return undefined;
  const direct = join(dir, `chrome-headless-shell${exe}`);
  if (existsSync(direct)) return direct;
  for (const entry of readdirSync(dir).sort().reverse()) {
    if (!entry.startsWith("chrome-headless-shell")) continue;
    const nested = join(dir, entry, `chrome-headless-shell${exe}`);
    if (existsSync(nested)) return nested;
  }
  return undefined;
}

function onPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name + exe);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Find a browser binary. Order: explicit path, WEBTERM_CHROME, a
 * chrome-headless-shell shipped next to the executable, one in the data
 * directory, then whatever Chromium-family browser is installed.
 */
export function findChrome(explicit?: string): string {
  const fromUser = explicit ?? process.env.WEBTERM_CHROME;
  if (fromUser) {
    if (!existsSync(fromUser)) throw new Error(`browser not found at ${fromUser}`);
    return fromUser;
  }

  const bundled = headlessShellIn(dirname(ownPath())) ?? headlessShellIn(join(dataDir(), "browser"));
  if (bundled) return bundled;

  for (const name of [
    "chrome-headless-shell",
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
    "microsoft-edge",
    "chrome",
  ]) {
    const found = onPath(name);
    if (found) return found;
  }

  const installed: string[] = [];
  if (isWindows) {
    for (const root of [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA]) {
      if (!root) continue;
      installed.push(join(root, "Google", "Chrome", "Application", "chrome.exe"));
      installed.push(join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
      installed.push(join(root, "Chromium", "Application", "chrome.exe"));
    }
  } else if (isMac) {
    installed.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    installed.push("/Applications/Chromium.app/Contents/MacOS/Chromium");
    installed.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
  } else {
    installed.push("/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium");
  }
  for (const candidate of installed) if (existsSync(candidate)) return candidate;

  throw new Error(
    "no Chromium-based browser found. Run `webterm --install-browser`, put a chrome-headless-shell " +
      "directory next to the webterm executable, or pass --browser <path>.",
  );
}

/**
 * Make sure the browser can find at least one font. On a server with no
 * fonts installed, Chromium's page process aborts as soon as a page contains
 * a form control. This writes the (blank) cell font to disk with a
 * fontconfig file that adds it to whatever the system already has, and
 * returns the environment variable that points the browser at it.
 */
export function fontEnvironment(env: Record<string, string | undefined> = process.env): Record<string, string> {
  if (process.platform !== "linux") return {};
  const dir = join(dataDir(), "fonts");
  const conf = join(dir, "fonts.conf");
  const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  // Build on the configuration already in effect, including one the user
  // selected with FONTCONFIG_FILE.
  const include = env.FONTCONFIG_FILE ?? join(env.FONTCONFIG_PATH ?? "/etc/fonts", "fonts.conf");
  if (include === conf) return { FONTCONFIG_FILE: conf };
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "webterm-cell.ttf"), Buffer.from(CELL_FONT_BASE64, "base64"));
    writeFileSync(
      conf,
      `<?xml version="1.0"?>\n<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n<fontconfig>\n` +
        `  <include ignore_missing="yes">${escapeXml(include)}</include>\n` +
        `  <dir>${escapeXml(dir)}</dir>\n` +
        `  <cachedir>${escapeXml(join(dir, "cache"))}</cachedir>\n` +
        `</fontconfig>\n`,
    );
  } catch {
    return {}; // read-only home directory: fall back to the system fonts
  }
  return { FONTCONFIG_FILE: conf };
}

export interface LaunchOptions {
  browserPath?: string;
  /** Profile directory; cookies and logins persist here between runs. */
  profileDir?: string;
  width: number;
  height: number;
  /** Accept self-signed and otherwise invalid TLS certificates. */
  insecure?: boolean;
  /** Start the browser without its sandbox, as a container usually requires. */
  noSandbox?: boolean;
  /**
   * Use a WebSocket on a loopback port instead of the debugging pipe. The
   * pipe is the default because any local user can connect to the port.
   */
  useWebSocket?: boolean;
  extraArgs?: string[];
}

export interface Browser {
  cdp: Cdp;
  process: ChildProcess;
  path: string;
  /** Last lines the browser wrote to stderr, for error reports. */
  stderrTail(): string;
  close(): Promise<void>;
}

export async function launchChrome(options: LaunchOptions): Promise<Browser> {
  const path = findChrome(options.browserPath);
  const profileDir = options.profileDir ?? join(dataDir(), "profile");
  mkdirSync(profileDir, { recursive: true });
  // The profile holds sign-in cookies. The browser keeps those files to
  // their owner; this keeps the rest of the directory to them as well.
  if (!isWindows) {
    try {
      chmodSync(profileDir, 0o700);
    } catch {
      // Not ours to change (a profile directory someone else created).
    }
  }

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const useWebSocket = options.useWebSocket ?? Boolean(process.env.WEBTERM_WEBSOCKET);

  const args = [
    /headless[-_]shell/i.test(path) ? "--headless" : "--headless=new",
    useWebSocket ? "--remote-debugging-port=0" : "--remote-debugging-pipe",
    `--user-data-dir=${profileDir}`,
    `--window-size=${options.width},${options.height}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--mute-audio",
    "--disable-gpu",
    "--force-color-profile=srgb",
    // Nothing below is needed to render a page, and on an isolated network
    // each of them would only produce failed requests to Google services.
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-breakpad",
    "--no-pings",
    "--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication",
  ];
  // Chromium refuses to start its sandbox as root, which is how on-prem
  // shells are commonly used.
  if (isRoot || options.noSandbox) args.push("--no-sandbox");
  // Containers are given a /dev/shm of 64 MB by default, which Chromium
  // outgrows on a large page and then crashes; this makes it use /tmp.
  if (process.platform === "linux") args.push("--disable-dev-shm-usage");
  if (options.insecure) args.push("--ignore-certificate-errors");
  if (options.extraArgs) args.push(...options.extraArgs);
  args.push("about:blank");

  const child = spawn(path, args, {
    stdio: useWebSocket ? ["ignore", "ignore", "pipe"] : ["ignore", "ignore", "pipe", "pipe", "pipe"],
    windowsHide: true,
    env: { ...process.env, ...fontEnvironment() },
  });

  const stderrLines: string[] = [];
  let stderrBuffer = "";
  let resolveWsUrl: (url: string) => void = () => {};
  const wsUrl = new Promise<string>((resolve) => (resolveWsUrl = resolve));
  child.stderr!.on("data", (chunk: Buffer) => {
    stderrBuffer += chunk.toString("utf8");
    const lines = stderrBuffer.split(/\r?\n/);
    stderrBuffer = lines.pop() ?? "";
    for (const line of lines) {
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(line);
      if (match) resolveWsUrl(match[1]!);
      stderrLines.push(line);
      if (stderrLines.length > 40) stderrLines.shift();
    }
  });
  // Include a final line that was not newline-terminated.
  const stderrTail = () => [...stderrLines, stderrBuffer].filter(Boolean).join("\n");

  const exited = new Promise<never>((_, reject) => {
    child.once("error", (error) => reject(new Error(`cannot start ${path}: ${error.message}`)));
    child.once("exit", (code) =>
      reject(new Error(`browser exited during startup (code ${code})\n${stderrTail()}`)),
    );
  });
  // The rejection is only interesting while starting up.
  exited.catch(() => {});

  let transport: Transport;
  if (useWebSocket) {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`browser did not report a DevTools port\n${stderrTail()}`)), 30000),
    );
    transport = await webSocketTransport(await Promise.race([wsUrl, exited, timeout]));
  } else {
    transport = pipeTransport(child.stdio[3] as Writable, child.stdio[4] as Readable);
  }

  const cdp = new Cdp(transport);
  try {
    await Promise.race([cdp.send("Browser.getVersion"), exited]);
  } catch (error) {
    // The connection usually drops a moment before the exit is reported, and
    // the browser's own last words say why: most often a missing shared
    // library on a minimal server.
    await Promise.race([exited.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1500))]);
    const said = stderrTail().trim();
    throw new Error(
      `the browser at ${path} did not start` +
        (said ? `:\n${said}` : ` (${(error as Error).message})`) +
        (/sandbox/i.test(said) ? "\nThe browser's sandbox cannot start here, as in most containers; --no-sandbox runs without it." : "") +
        "\nRun `webterm --doctor` to check what this machine is missing.",
    );
  }

  const close = async () => {
    if (child.exitCode !== null) return;
    const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    cdp.send("Browser.close").catch(() => {});
    const killer = setTimeout(() => child.kill("SIGKILL"), 3000);
    await gone;
    clearTimeout(killer);
  };

  return { cdp, process: child, path, stderrTail, close };
}
