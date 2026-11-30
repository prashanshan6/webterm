// Shared test support: a fixture web server and a browser driven through the
// same App the terminal uses, with the terminal replaced by a capture buffer.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App, choosePicture } from "../src/app.ts";
import type { GraphicsProtocol } from "../src/terminal.ts";
import { launchChrome, type Browser } from "../src/chrome.ts";
import type { Grid } from "../src/grid.ts";
import { InputParser } from "../src/input.ts";
import { Session } from "../src/session.ts";

const FIXTURES = join(import.meta.dir, "fixtures");

/** React and ReactDOM as one script that sets them as globals, built once. */
let reactBundle: Promise<string> | undefined;
function buildReact(): Promise<string> {
  return (reactBundle ??= (async () => {
    const result = await Bun.build({
      entrypoints: [join(FIXTURES, "react-entry.js")],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": '"production"' },
    });
    if (!result.success) throw new Error(`cannot bundle React for the test page: ${result.logs.join("\n")}`);
    return await result.outputs[0]!.text();
  })());
}

export interface FixtureServer {
  url: string;
  /** JSON bodies posted to /api/settings, oldest first. */
  posts: any[];
  close(): Promise<void>;
}

export async function startServer(): Promise<FixtureServer> {
  const posts: any[] = [];
  const server: Server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (request.method === "POST" && path === "/api/settings") {
      let body = "";
      request.on("data", (chunk) => (body += chunk));
      request.on("end", () => {
        posts.push(JSON.parse(body));
        response.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
      });
      return;
    }
    if (path === "/vendor/react.js") {
      buildReact().then(
        (script) => response.writeHead(200, { "content-type": "text/javascript" }).end(script),
        (error) => response.writeHead(500, { "content-type": "text/plain" }).end(String(error)),
      );
      return;
    }
    if (path === "/download") {
      response
        .writeHead(200, { "content-type": "application/octet-stream", "content-disposition": 'attachment; filename="cluster-config.yaml"' })
        .end("name: prod-east\n");
      return;
    }
    if (path === "/download-as") {
      // A download whose name the page chooses: /download-as?name=<percent-encoded name>
      const name = (request.url ?? "").split("name=")[1] ?? "file";
      response
        .writeHead(200, { "content-type": "application/octet-stream", "content-disposition": `attachment; filename*=UTF-8''${name}` })
        .end("dropped\n");
      return;
    }
    if (path === "/slow") {
      const page =
        `<!doctype html><title>Slow</title><h1>Slow page</h1><button id="go">Fetch</button><p id="out">nothing yet</p>` +
        `<script>document.getElementById("go").onclick = () => fetch("/slow-data").then((r) => r.text()).then((t) => { document.getElementById("out").textContent = t; });</script>`;
      setTimeout(() => response.writeHead(200, { "content-type": "text/html" }).end(page), 900);
      return;
    }
    if (path === "/slow-data") {
      setTimeout(() => response.writeHead(200, { "content-type": "text/plain" }).end("data arrived"), 900);
      return;
    }
    if (path === "/private") {
      const expected = `Basic ${Buffer.from("admin:hunter2").toString("base64")}`;
      if (request.headers.authorization !== expected) {
        response.writeHead(401, { "www-authenticate": 'Basic realm="console"', "content-type": "text/html" }).end("<h1>Sign in required</h1>");
      } else {
        response.writeHead(200, { "content-type": "text/html" }).end("<h1>Private console</h1>");
      }
      return;
    }
    const file = path === "/" ? "form.html" : path.slice(1).replace(/[^a-z0-9.-]/gi, "");
    try {
      const content = readFileSync(join(FIXTURES, file.includes(".") ? file : `${file}.html`));
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(content);
    } catch {
      response.writeHead(404, { "content-type": "text/html" }).end("<h1>Not found</h1>");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

export interface Harness {
  browser: Browser;
  session: Session;
  app: App;
  /** Everything the app wrote to the "terminal". */
  output: string[];
  /** Directory downloads are saved to and upload paths are resolved against. */
  cwd: string;
  /** Feed bytes exactly as a terminal would send them, then wait for the redraw. */
  type(bytes: string): Promise<void>;
  /** Load a URL and wait for it to finish. */
  open(url: string): Promise<void>;
  screen(): Grid;
  text(): string;
  /** Zero-based cell of the first occurrence of `needle` on screen. */
  find(needle: string): { row: number; col: number };
  /** Wait until `check` passes, redrawing in between. */
  until(check: () => boolean, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

export async function startHarness(
  cols = 100,
  rows = 37,
  graphics: GraphicsProtocol = "none",
  cellPixels = { width: 10, height: 20 },
): Promise<Harness> {
  const profileDir = mkdtempSync(join(tmpdir(), "webterm-test-"));
  const browser = await launchChrome({ profileDir, width: cols * 8, height: rows * 16 });
  const picture = choosePicture(graphics === "none" ? "off" : graphics, { graphics, cellPixels }, 8);
  const session = await Session.create(browser, {
    cols,
    rows: rows - 1,
    cellW: 8,
    picture: graphics === "none" ? "blocks" : graphics === "kitty" ? "under" : "replace",
    scale: picture.scale,
  });
  const output: string[] = [];
  const app = new App(browser, session, {
    cols,
    rows,
    color: "truecolor",
    write: (data) => output.push(data),
    cwd: profileDir,
    graphics,
    cellPixels,
  });
  await app.start();
  const parser = new InputParser();

  const harness: Harness = {
    browser,
    session,
    app,
    output,
    cwd: profileDir,
    async type(bytes) {
      app.handleEvents([...parser.feed(bytes), ...parser.flush()]);
      await app.idle();
    },
    async open(url) {
      await session.navigate(url);
      await session.settle(15000, 150);
      await app.idle();
    },
    screen() {
      if (!app.screen) throw new Error("nothing has been drawn yet");
      return app.screen;
    },
    text() {
      return harness.screen().toText();
    },
    find(needle) {
      const lines = harness.text().split("\n");
      for (let row = 0; row < lines.length; row++) {
        const col = lines[row]!.indexOf(needle);
        if (col !== -1) return { row, col };
      }
      throw new Error(`"${needle}" is not on screen:\n${harness.text()}`);
    },
    async until(check, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        await app.idle();
        if (check()) return;
        if (Date.now() > deadline) throw new Error(`condition not met; screen was:\n${harness.text()}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
    async close() {
      app.stop();
      await browser.close();
      try {
        rmSync(profileDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
      } catch {
        // On Windows the browser can hold a profile file open briefly after
        // exiting; a leftover temp directory is not a test failure.
      }
    },
  };
  return harness;
}

/** SGR mouse press and release at a zero-based cell. */
export function click(col: number, row: number): string {
  return `\x1b[<0;${col + 1};${row + 1}M\x1b[<0;${col + 1};${row + 1}m`;
}

/** SGR reports for pressing at one cell, dragging along the row, and releasing at another. */
export function drag(fromCol: number, toCol: number, row: number): string {
  let out = `\x1b[<0;${fromCol + 1};${row + 1}M`;
  const step = toCol >= fromCol ? 1 : -1;
  for (let col = fromCol + step; col !== toCol + step; col += step) out += `\x1b[<32;${col + 1};${row + 1}M`;
  return out + `\x1b[<0;${toCol + 1};${row + 1}m`;
}

export function wheel(col: number, row: number, down: boolean): string {
  return `\x1b[<${down ? 65 : 64};${col + 1};${row + 1}M`;
}
