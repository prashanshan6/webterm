// Development tool: render a page to terminal cells, then draw those cells
// as an image so the result can be inspected without a terminal.
//
//   bun scripts/preview.ts <url> <out.png> [--cols n] [--rows n] [--cell px] [--eval js]

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchChrome, type Browser } from "../src/chrome.ts";
import { normalizeUrl } from "../src/cli.ts";
import {
  ATTR_BOLD,
  ATTR_CONTINUATION,
  ATTR_DEFAULT_BG,
  ATTR_INVERSE,
  ATTR_ITALIC,
  ATTR_PICTURE,
  ATTR_UNDERLINE,
  type Grid,
} from "../src/grid.ts";
import { encodePng } from "../src/png.ts";
import { Session } from "../src/session.ts";

const hex = (color: number) => "#" + color.toString(16).padStart(6, "0");
const escapeHtml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * `picture` is the page screenshot as a PNG, for the image-protocol modes:
 * it is laid behind the cells the way a terminal would show it.
 */
export function gridToHtml(grid: Grid, cursor: { row: number; col: number } | null, picture?: Uint8Array): string {
  let body = "";
  for (let row = 0; row < grid.rows; row++) {
    body += '<div class="r">';
    for (let col = 0; col < grid.cols; col++) {
      const i = row * grid.cols + col;
      const attr = grid.attr[i]!;
      if (attr & ATTR_CONTINUATION) continue;
      let fg = grid.fg[i]!;
      let bg = grid.bg[i]!;
      if (attr & ATTR_INVERSE) [fg, bg] = [bg, fg];
      const wide = col + 1 < grid.cols && grid.attr[i + 1]! & ATTR_CONTINUATION;
      const isCursor = cursor && cursor.row === row && cursor.col === col;
      const ch = grid.ch[i]!;
      let style = `color:${hex(fg)};background:${hex(bg)};`;
      if (attr & ATTR_BOLD) style += "font-weight:bold;";
      if (attr & ATTR_ITALIC) style += "font-style:italic;";
      if (attr & ATTR_UNDERLINE) style += "text-decoration:underline;";
      if (wide) style += "width:18px;";
      if (isCursor) style += "outline:2px solid #ff00ff;outline-offset:-2px;";
      // The half block is drawn as a gradient so font metrics cannot leave gaps.
      if (ch === "▀") style = `background:linear-gradient(${hex(fg)} 50%,${hex(bg)} 50%);` + (isCursor ? "outline:2px solid #ff00ff;outline-offset:-2px;" : "");
      if (attr & (ATTR_PICTURE | ATTR_DEFAULT_BG)) style = style.replace(/background:[^;]*;/, "");
      body += `<span style="${style}">${ch === "▀" || ch === " " ? "" : escapeHtml(ch)}</span>`;
    }
    body += "</div>";
  }
  const backdrop = picture
    ? `background:url(data:image/png;base64,${Buffer.from(picture).toString("base64")}) 0 0/${grid.cols * 9}px ${grid.rows * 18}px no-repeat`
    : "background:#000";
  return `<!doctype html><meta charset="utf-8"><style>
body{margin:0;${backdrop}}
.r{display:flex;height:18px}
.r span{display:inline-block;width:9px;height:18px;font:15px/18px Consolas,"DejaVu Sans Mono",monospace;text-align:center;overflow:hidden;white-space:pre}
</style>${body}`;
}

/** Draw a grid as a PNG using a second, unmodified browser tab. */
export async function gridToPng(
  browser: Browser,
  grid: Grid,
  cursor: { row: number; col: number } | null,
  picture?: Uint8Array,
): Promise<Buffer> {
  const { cdp } = browser;
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  const send = (method: string, params: object = {}) => cdp.send(method, params, sessionId);
  await send("Page.enable");
  const width = grid.cols * 9;
  const height = grid.rows * 18;
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  const { frameTree } = await send("Page.getFrameTree");
  await send("Page.setDocumentContent", { frameId: frameTree.frame.id, html: gridToHtml(grid, cursor, picture) });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const shot = await send("Page.captureScreenshot", { format: "png" });
  await cdp.send("Target.closeTarget", { targetId });
  return Buffer.from(shot.data, "base64");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string) => {
    const index = args.indexOf(name);
    if (index === -1) return fallback;
    const [, found] = args.splice(index, 2);
    return found ?? fallback;
  };
  const cols = Number(flag("--cols", "100"));
  const rows = Number(flag("--rows", "36"));
  const cellW = Number(flag("--cell", "8"));
  const script = flag("--eval", "");
  const picture = flag("--picture", "blocks") as "blocks" | "under" | "replace";
  const [url, out] = args;
  if (!url || !out) {
    console.error("usage: bun scripts/preview.ts <url> <out.png> [--cols n] [--rows n] [--cell px] [--eval js] [--picture blocks|under|replace]");
    process.exit(2);
  }

  const profileDir = mkdtempSync(join(tmpdir(), "webterm-preview-"));
  const browser = await launchChrome({ profileDir, width: cols * cellW, height: rows * cellW * 2 });
  try {
    // 9 preview pixels per 8 CSS pixels, so the picture matches the preview's cells.
    const session = await Session.create(browser, { cols, rows, cellW, picture, scale: picture === "blocks" ? 1 : 9 / 8 });
    await session.navigate(normalizeUrl(url));
    await session.settle();
    if (script) {
      await session.evaluate(script);
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const started = performance.now();
    const frame = await session.frame();
    console.log(`frame took ${(performance.now() - started).toFixed(0)}ms`);
    const backdrop = picture === "blocks" ? undefined : encodePng(frame.image);
    writeFileSync(out, await gridToPng(browser, frame.grid, frame.cursor, backdrop));
    console.log(`wrote ${out}`);
  } finally {
    await browser.close();
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
  process.exit(0);
}
