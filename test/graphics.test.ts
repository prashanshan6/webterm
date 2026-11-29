// Image-protocol output: the encoders on their own, and the full app writing
// to a captured "terminal". No real terminal interprets these sequences here.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { choosePicture } from "../src/app.ts";
import { cropRows, decodeSixel, hashPixels, itermImage, kittyImage, resize, sixelImage } from "../src/graphics.ts";
import { decodePng, type Image } from "../src/png.ts";
import { click, startHarness, startServer, wheel, type FixtureServer, type Harness } from "./helpers.ts";

function paint(width: number, height: number, color: (x: number, y: number) => [number, number, number]): Image {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set([...color(x, y), 255], (y * width + x) * 4);
  }
  return { width, height, data };
}

const quadrants = paint(20, 14, (x, y) => (y < 7 ? (x < 10 ? [255, 0, 0] : [0, 128, 0]) : x < 10 ? [0, 0, 255] : [250, 250, 250]));

describe("image helpers", () => {
  test("cropping and hashing", () => {
    const top = cropRows(quadrants, 0, 7);
    expect(top.height).toBe(7);
    expect(Array.from(top.data.subarray(0, 4))).toEqual([255, 0, 0, 255]);
    const bottom = cropRows(quadrants, 7, 14);
    expect(Array.from(bottom.data.subarray(0, 4))).toEqual([0, 0, 255, 255]);
    expect(hashPixels(top)).not.toBe(hashPixels(bottom));
    expect(hashPixels(top)).toBe(hashPixels(cropRows(quadrants, 0, 7)));
  });

  test("resizing averages source pixels", () => {
    const small = resize(quadrants, 2, 2);
    expect(Array.from(small.data)).toEqual([255, 0, 0, 255, 0, 128, 0, 255, 0, 0, 255, 255, 250, 250, 250, 255]);
    expect(resize(quadrants, 20, 14)).toBe(quadrants);
    const large = resize(quadrants, 40, 28);
    expect(Array.from(large.data.subarray(0, 4))).toEqual([255, 0, 0, 255]);
  });
});

describe("encoders", () => {
  test("sixel round trip", () => {
    const decoded = decodeSixel(sixelImage(quadrants));
    expect(decoded.width).toBe(20);
    expect(decoded.height).toBe(14);
    // Sixel colour components are percentages, so allow rounding error.
    for (let i = 0; i < quadrants.data.length; i++) {
      expect(Math.abs(decoded.data[i]! - quadrants.data[i]!)).toBeLessThanOrEqual(2);
    }
  });

  test("sixel reduces pictures with many colours to a 255-entry palette", () => {
    const gradient = paint(64, 12, (x, y) => [x * 4, y * 20, (x * y) % 256]);
    const sequence = sixelImage(gradient);
    const entries = sequence.match(/#\d+;2;/g) ?? [];
    expect(entries.length).toBeLessThanOrEqual(255);
    const decoded = decodeSixel(sequence);
    let worst = 0;
    for (let i = 0; i < gradient.data.length; i++) worst = Math.max(worst, Math.abs(decoded.data[i]! - gradient.data[i]!));
    expect(worst).toBeLessThan(64);
  });

  test("kitty image is chunked, compressed RGB placed under the text layer", () => {
    const big = paint(300, 200, (x, y) => [(x * 7) % 256, (y * 13) % 256, (x ^ y) % 256]);
    const sequence = kittyImage(big, 3, 80, 4);
    const chunks = [...sequence.matchAll(/\x1b_G([^;]*);([^\x1b]*)\x1b\\/g)];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]![1]).toContain("a=T,f=24,o=z,s=300,v=200,i=3,p=1,c=80,r=4,z=-1073741825,C=1,q=2");
    expect(chunks.every((chunk) => chunk[2]!.length <= 4096)).toBe(true);
    expect(chunks.slice(0, -1).every((chunk) => chunk[1]!.endsWith("m=1"))).toBe(true);
    expect(chunks.at(-1)![1]).toBe("m=0");
    const rgb = inflateSync(Buffer.from(chunks.map((chunk) => chunk[2]).join(""), "base64"));
    expect(rgb.length).toBe(300 * 200 * 3);
    expect([rgb[0], rgb[1], rgb[2]]).toEqual([0, 0, 0]);
    expect([rgb[3], rgb[4], rgb[5]]).toEqual([7, 0, 1]);
  });

  test("iTerm2 image carries a PNG stretched to the requested cells", () => {
    const sequence = itermImage(quadrants, 20, 2);
    const match = /^\x1b\]1337;File=inline=1;size=(\d+);width=20;height=2;preserveAspectRatio=0:(.+)\x07$/.exec(sequence)!;
    const png = Buffer.from(match[2]!, "base64");
    expect(png.length).toBe(Number(match[1]));
    expect(Array.from(decodePng(png).data)).toEqual(Array.from(quadrants.data));
  });

  test("choosing how to draw the picture", () => {
    const cell = { width: 10, height: 20 };
    expect(choosePicture("off", { graphics: "kitty", cellPixels: cell }, 8)).toEqual({ protocol: "none", scale: 1 });
    expect(choosePicture("auto", { graphics: "kitty", cellPixels: cell }, 8)).toEqual({ protocol: "kitty", scale: 1.25 });
    expect(choosePicture("auto", { graphics: "iterm", cellPixels: null }, 8)).toEqual({ protocol: "iterm", scale: 1.5 });
    expect(choosePicture("auto", { graphics: "none", cellPixels: cell }, 8).protocol).toBe("none");
    expect(choosePicture("sixel", { graphics: "none", cellPixels: null }, 8)).toMatchObject({ protocol: "none" });
    expect(choosePicture("sixel", { graphics: "none", cellPixels: cell }, 8)).toEqual({ protocol: "sixel", scale: 1.25 });
    expect(choosePicture("auto", { graphics: "sixel", cellPixels: { width: 40, height: 80 } }, 8).scale).toBe(3);
  });
});

describe("app output with an image protocol", () => {
  let server: FixtureServer;
  beforeAll(async () => {
    server = await startServer();
  });
  afterAll(async () => {
    await server.close();
  });

  const images = (h: Harness, pattern: RegExp) => (h.output.join("").match(pattern) ?? []).length;
  const KITTY_START = /\x1b_Ga=T/g;
  const SIXEL_START = /\x1bP0;1;0q/g;

  test("kitty: picture under the text, sent once, text still drawn as characters", async () => {
    const h = await startHarness(80, 21, "kitty");
    try {
      await h.open(server.url);
      await h.app.idle();
      const written = h.output.join("");
      // 20 page rows in strips of 4.
      expect(images(h, KITTY_START)).toBeGreaterThanOrEqual(5);
      const first = /\x1b_Ga=T,f=24,o=z,s=(\d+),v=(\d+),i=1,p=1,c=80,r=4/.exec(written)!;
      expect(Number(first[1])).toBe(800); // 80 columns x 10 device pixels
      expect(Number(first[2])).toBe(80); // 4 rows x 20 device pixels
      expect(h.text()).toContain("Cluster settings");
      expect(written).toContain("Cluster");
      // Text cells use the default background so the picture shows through.
      expect(written).toMatch(/\x1b\[[0-9;]*49m/);

      const name = h.find("prod-east");
      await h.type(click(name.col + 9, name.row));
      // Focusing the field draws its focus ring, which is a picture change;
      // let that reach the screen before counting.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await h.app.idle();
      h.output.length = 0;
      await h.type("z");
      await h.until(() => h.text().includes("prod-eastz"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await h.app.idle();
      // Typing changes text only, so no image is sent again.
      expect(images(h, KITTY_START)).toBe(0);
      expect(h.output.join("")).toContain("z");

      // The wheel scrolls by three rows of 16 CSS pixels at any pixel density.
      await h.open(`${server.url}/widgets`);
      await h.type(wheel(10, 10, true));
      await h.until(() => h.session.scrollY > 0);
      expect(h.session.scrollY).toBe(48);
    } finally {
      await h.close();
    }
  }, 60000);

  test("sixel: strips match the terminal's pixel size and are redrawn after a menu closes", async () => {
    const h = await startHarness(80, 21, "sixel", { width: 9, height: 19 });
    try {
      await h.open(server.url);
      await h.app.idle();
      expect(images(h, SIXEL_START)).toBeGreaterThanOrEqual(5);
      const raster = /\x1bP0;1;0q"1;1;(\d+);(\d+)/.exec(h.output.join(""))!;
      expect(Number(raster[1])).toBe(80 * 9);
      expect(Number(raster[2])).toBe(4 * 19);
      expect(h.text()).toContain("Cluster settings");

      // Text drawn over the picture is filled with the exact colour under
      // it, so a label does not show as an off-colour block on its button.
      // The fixture's submit button is styled #1f6feb.
      await h.session.evaluate(`document.querySelector("input[type=submit]").scrollIntoView({ block: "center" })`);
      await h.until(() => h.text().includes("Save settings"));
      const save = h.find("Save settings");
      const grid = h.screen();
      for (const offset of [0, 1, 2, 3, 5, 6, 12]) expect(grid.bg[save.row * grid.cols + save.col + offset]).toBe(0x1f6feb);

      // Deleting a character uncovers a flat piece of the picture, which is
      // repainted as a blank cell; the strip is not sent again.
      await h.open(`${server.url}/react`);
      const name = h.find("alpha");
      await h.type(click(name.col + 5, name.row));
      await new Promise((resolve) => setTimeout(resolve, 500));
      await h.app.idle();
      await h.type("zz");
      await h.until(() => h.text().includes("alphazz"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await h.app.idle();
      h.output.length = 0;
      await h.type("\x7f");
      await h.until(() => !h.text().includes("alphazz") && h.text().includes("alphaz"));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await h.app.idle();
      expect(images(h, SIXEL_START)).toBe(0);

      await h.open(server.url);
      const mode = h.find("High availability");
      h.output.length = 0;
      await h.type(click(mode.col + 2, mode.row));
      await h.until(() => h.text().includes("Standalone"));
      // The menu is text printed over the picture: no image needed.
      expect(images(h, SIXEL_START)).toBe(0);
      h.output.length = 0;
      await h.type("\x1b");
      await h.until(() => !h.text().includes("Standalone"));
      // Closing it uncovers picture cells, so those strips are sent again.
      const resent = images(h, SIXEL_START);
      expect(resent).toBeGreaterThanOrEqual(1);
      expect(resent).toBeLessThan(5);
    } finally {
      await h.close();
    }
  }, 60000);
});
