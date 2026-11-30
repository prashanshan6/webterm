// End-to-end tests: a real headless browser, driven by the bytes a terminal
// would send, checked against the cells that would be drawn.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ATTR_CONTINUATION } from "../src/grid.ts";
import { click, drag, startHarness, startServer, wheel, type FixtureServer, type Harness } from "./helpers.ts";

let server: FixtureServer;
let h: Harness;

beforeAll(async () => {
  server = await startServer();
  h = await startHarness();
}, 60000);

// Removing the browser's profile can take a few seconds on Windows.
afterAll(async () => {
  await h?.close();
  await server?.close();
}, 30000);

const CTRL_A = "\x01";
const CTRL_F = "\x06";
const CTRL_L = "\x0c";
const TAB = "\t";
const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";

describe("rendering", () => {
  test("page text and form values are drawn as characters", async () => {
    await h.open(server.url);
    const text = h.text();
    expect(text).toContain("Acme Console");
    expect(text).toContain("Cluster settings");
    expect(text).toContain("prod-east"); // input value
    expect(text).toContain("https://host:6443"); // placeholder
    expect(text).toContain("******"); // password is masked
    expect(text).not.toContain("s3cret");
    expect(text).toContain("High availability"); // selected option
    expect(text).toContain("[x] TLS");
    expect(text).toContain("(*) Tier A");
    expect(text).toContain("Maintenance window"); // textarea
    expect(text).toContain("Save settings"); // submit button label
    expect(text).toContain("node-01");
  });

  test("text keeps its page colours", async () => {
    await h.open(server.url);
    const grid = h.screen();
    const ready = h.find("Ready");
    expect(grid.fg[ready.row * grid.cols + ready.col]).toBe(0x1a7f37);
    const brand = h.find("Acme Console");
    const i = brand.row * grid.cols + brand.col;
    expect(grid.fg[i]).toBe(0xffffff);
    expect(grid.bg[i]).toBe(0x1f3a5f);
  });

  test("hidden, clipped and transparent text is not drawn", async () => {
    await h.open(`${server.url}/widgets`);
    const text = h.text();
    expect(text).toContain("visible-part");
    expect(text).not.toContain("clipped-away");
    expect(text).not.toContain("invisible words");
    expect(text).not.toContain("transparent words");
  });

  test("shadow DOM, iframes, wide characters and modern colour notation", async () => {
    await h.open(`${server.url}/widgets`);
    const text = h.text();
    expect(text).toContain("shadow component text");
    expect(text).toContain("inside the frame");
    expect(text).toContain("日本語 ok");

    const grid = h.screen();
    const wide = h.find("日");
    // toText() skips continuation cells, so the column is found on the grid.
    const start = grid.ch.indexOf("日", wide.row * grid.cols);
    expect(grid.attr[start + 1]! & ATTR_CONTINUATION).toBeTruthy();

    const modern = h.find("Modern colour");
    const fg = grid.fg[modern.row * grid.cols + modern.col]!;
    // oklch(0.55 0.2 260) is a saturated blue.
    expect(fg & 255).toBeGreaterThan(180);
    expect((fg >> 16) & 255).toBeLessThan(120);
  });

  test("content covered by a dialog box is hidden behind it", async () => {
    await h.open(server.url);
    expect(h.text()).toContain("prod-east");
    const advanced = h.find("Advanced");
    await h.type(click(advanced.col + 2, advanced.row));
    await h.until(() => h.text().includes("Changes here need a restart."));
    // The field values that sit under the dialog are no longer drawn.
    expect(h.text()).not.toContain("prod-east");
    expect(h.text()).not.toContain("https://host:6443");
    // Content beside and below the dialog is untouched.
    expect(h.text()).toContain("Cluster name");
    expect(h.text()).toContain("Replicas");

    const close = h.find("Close");
    await h.type(click(close.col + 1, close.row));
    await h.until(() => h.text().includes("prod-east"));
  });

  test("only changed cells are redrawn", async () => {
    await h.open(server.url);
    await h.app.idle();
    const name = h.find("prod-east");
    await h.type(click(name.col + 9, name.row));
    h.output.length = 0;
    await h.type("x");
    const written = h.output.join("");
    expect(written).toContain("x");
    // One typed character must not repaint the screen.
    expect(written.length).toBeLessThan(400);
  });
});

describe("interaction", () => {
  test("filling in and submitting a form sends the request the page would send", async () => {
    await h.open(server.url);
    server.posts.length = 0;

    const name = h.find("prod-east");
    await h.type(click(name.col + 2, name.row));
    await h.type(CTRL_A);
    await h.type("edge-7");
    await h.until(() => h.text().includes("edge-7"));
    expect(h.text()).not.toContain("prod-east");

    await h.type(TAB);
    await h.type("https://10.0.0.5:6443");
    await h.until(() => h.text().includes("https://10.0.0.5:6443"));

    await h.type(ENTER);
    await h.until(() => server.posts.length === 1);
    expect(server.posts[0]).toMatchObject({
      name: "edge-7",
      endpoint: "https://10.0.0.5:6443",
      token: "s3cret",
      replicas: "3",
      mode: "ha",
      tls: "on",
      tier: "a",
    });
    await h.until(() => h.text().includes("Saved edge-7"));
  });

  test("the cursor follows the caret in a text field", async () => {
    await h.open(server.url);
    const placeholder = h.find("https://host:6443");
    await h.type(click(placeholder.col + 3, placeholder.row));
    await h.until(() => h.app.cursor !== null);
    expect(h.app.cursor).toEqual({ row: placeholder.row, col: placeholder.col });
    await h.type("abc");
    await h.until(() => h.text().includes("abc"));
    const typed = h.find("abc");
    expect(h.app.cursor).toEqual({ row: typed.row, col: typed.col + 3 });
    await h.type("\x1b[D"); // left arrow
    await h.until(() => h.app.cursor?.col === typed.col + 2);
  });

  test("a drop-down opens as a terminal menu", async () => {
    await h.open(server.url);
    server.posts.length = 0;
    const mode = h.find("High availability");
    await h.type(click(mode.col + 2, mode.row));
    await h.until(() => h.text().includes("Standalone"));
    expect(h.text()).toContain("Edge");
    await h.type(DOWN);
    await h.type(ENTER);
    await h.until(() => !h.text().includes("Standalone"));
    await h.until(() => h.text().includes("Edge"));
    // Enter again, now on the focused drop-down, reopens the menu.
    await h.type(ENTER);
    await h.until(() => h.text().includes("Standalone"));
    await h.type(ESC);
    await h.until(() => !h.text().includes("Standalone"));

    const save = h.find("Save settings");
    await h.type(click(save.col + 2, save.row));
    await h.until(() => server.posts.length === 1);
    expect(server.posts[0].mode).toBe("edge");
  });

  test("checkboxes toggle and show their state", async () => {
    await h.open(server.url);
    expect(h.text()).toContain("[ ]  Audit log");
    const box = h.find("[ ]  Audit log");
    await h.type(click(box.col + 1, box.row));
    await h.until(() => h.text().includes("[x]  Audit log"));
    await h.type(" "); // space toggles the focused checkbox
    await h.until(() => h.text().includes("[ ]  Audit log"));
  });

  test("links can be followed from the keyboard with labels", async () => {
    await h.open(server.url);
    await h.type(CTRL_F);
    await h.until(() => h.text().includes("Type a label"));
    // Labels are drawn over the start of each target; "Nodes" is the first link.
    const grid = h.screen();
    const nodes = h.find("odes"); // its first letter is under the label
    const label = grid.ch[nodes.row * grid.cols + nodes.col - 1]!;
    expect(label).toMatch(/[a-z]/);
    await h.type(label);
    await h.until(() => h.text().includes("Nodes page"));
    expect(h.session.url).toBe(`${server.url}/nodes`);

    await h.type("\x1b[1;3D"); // Alt+Left goes back
    await h.until(() => h.text().includes("Cluster settings"));
  });

  test("the address bar loads a typed address", async () => {
    await h.open(server.url);
    await h.type(CTRL_L);
    await h.until(() => h.text().includes("Address:"));
    await h.type(`${server.url}/nodes`);
    await h.type(ENTER);
    await h.until(() => h.text().includes("Nodes page"));
  });

  test("links that open a new window load in the same view", async () => {
    await h.open(server.url);
    const logs = h.find("Logs");
    await h.type(click(logs.col + 1, logs.row));
    await h.until(() => h.text().includes("Logs page"), 8000);
  });

  test("the mouse wheel scrolls the page", async () => {
    await h.open(`${server.url}/widgets`);
    expect(h.text()).not.toContain("the very bottom");
    for (let i = 0; i < 40 && !h.text().includes("the very bottom"); i++) await h.type(wheel(10, 10, true));
    expect(h.text()).toContain("the very bottom");
    // The heading has scrolled away (the status bar still shows the title).
    expect(h.text().split("\n").slice(0, -1).join("\n")).not.toContain("Widgets");
  });

  test("a React form with controlled fields keeps what is entered", async () => {
    await h.open(`${server.url}/react`);
    server.posts.length = 0;
    expect(h.text()).toContain("state: alpha / ha / false");

    // Typing goes through React's onChange and survives the re-render.
    const name = h.find("alpha");
    await h.type(click(name.col + 1, name.row));
    await h.type(CTRL_A);
    await h.type("beta");
    await h.until(() => h.text().includes("state: beta / ha / false"));

    // The terminal menu sets the drop-down from script; React must see it.
    const mode = h.find("High availability");
    await h.type(click(mode.col + 2, mode.row));
    await h.until(() => h.text().includes("Standalone"));
    await h.type(DOWN);
    await h.type(ENTER);
    await h.until(() => h.text().includes("state: beta / edge / false"));
    // The control itself shows the new value after React re-rendered it.
    expect(h.text()).toMatch(/Mode\s+Edge/);

    const agree = h.find("[ ] Agree");
    await h.type(click(agree.col + 1, agree.row));
    await h.until(() => h.text().includes("state: beta / edge / true"));
    expect(h.text()).toContain("[x] Agree");

    const save = h.find("Save");
    await h.type(click(save.col + 1, save.row));
    await h.until(() => server.posts.length === 1);
    expect(server.posts[0]).toEqual({ name: "beta", mode: "edge", agree: true });
    await h.until(() => h.text().includes("Saved beta as edge"));
  }, 30000);

  test("pasted text goes into the focused field, line breaks included", async () => {
    await h.open(`${server.url}/files`);
    await h.session.evaluate(`document.getElementById("notes").focus()`);
    await h.type("\x1b[200~first line\r\nsecond line\x1b[201~");
    await h.until(() => h.text().includes("second line"));
    expect(await h.session.evaluate(`document.getElementById("notes").value`)).toBe("first line\nsecond line");
  });

  test("a file input asks for a path and uploads that file", async () => {
    writeFileSync(join(h.cwd, "license.key"), "KEY-1234\n");
    await h.open(`${server.url}/files`);
    const button = h.find("[Choose file]");
    await h.type(click(button.col + 2, button.row));
    await h.until(() => h.text().includes("Upload file:"));
    await h.type("license.key"); // relative to the directory webterm runs in
    await h.type(ENTER);
    await h.until(() => h.text().includes("chosen license.key containing KEY-1234"));
  }, 20000);

  test("a page cannot get control sequences onto the terminal", async () => {
    // Nothing webterm writes in this test may contain: an OSC 52 clipboard
    // write (nothing is copied), a BEL (graphics are off), a C1 control, a
    // direction override, or a sequence the page supplied.
    const leaks = () => {
      const out = h.output.join("");
      h.output.length = 0;
      return [
        out.includes("\x1b]52;") ? "clipboard write" : "",
        out.includes("\x07") ? "BEL" : "",
        /[\u0080-\u009f]/.test(out) ? "C1 control" : "",
        /[‪-‮]/.test(out) ? "direction override" : "",
        out.includes("\x1b[2J default") || out.includes("\x1b[31mTITLE") ? "page sequence" : "",
      ].filter(Boolean);
    };
    const bar = () => h.text().split("\n").at(-1)!;
    h.output.length = 0;
    await h.open(`${server.url}/hostile`);
    // The page's title, text and everything else it controls are on screen.
    await h.until(() => bar().includes("- T ]52") && h.text().includes("body"));
    expect(h.text()).toContain("bidi");
    expect(leaks()).toEqual([]);

    const ask = h.find("Ask");
    await h.type(click(ask.col + 1, ask.row));
    await h.until(() => bar().includes("alert"));
    expect(leaks()).toEqual([]);
    await h.type(ENTER);

    // The default answer of a prompt is editable text in the status bar.
    const question = h.find("Question");
    await h.type(click(question.col + 1, question.row));
    await h.until(() => bar().includes("prompt") && bar().includes("default"));
    expect(leaks()).toEqual([]);
    await h.type(ESC);
    await h.until(() => !bar().includes("prompt"));

    // A drop-down menu shows option text.
    const pick = h.find("O]52");
    await h.type(click(pick.col + 1, pick.row));
    await h.until(() => h.text().includes("two"));
    expect(leaks()).toEqual([]);
    await h.type(ESC);

    // Text pasted into the address prompt comes from the clipboard, which
    // a page may have filled.
    await h.type(CTRL_L);
    await h.until(() => bar().includes("Address:"));
    await h.type("\x1b[200~pasted\x1b]52;c;UEFTVEU=\x07\u009b31m text\x1b[201~");
    await h.until(() => bar().includes("pasted"));
    expect(leaks()).toEqual([]);
    await h.type(ESC);
  }, 30000);

  test("a download a page starts by itself cannot land among the user's files", async () => {
    const downloads = join(h.cwd, "webterm-downloads");
    // While it arrives, a download is a file with a random name.
    const saved = () => (existsSync(downloads) ? readdirSync(downloads).filter((name) => !/^[0-9a-f-]{36}(\.crdownload)?$/.test(name)) : []);
    /** Have a page send itself to a download of the given name, with no click; returns the name it was saved under. */
    const drop = async (name: string) => {
      const before = saved();
      await h.open(`${server.url}/nodes`);
      await h.session.evaluate(`setTimeout(() => { location.href = "/download-as?name=${name}"; }, 0)`);
      await h.until(() => saved().length === before.length + 1, 10000);
      return saved().find((file) => !before.includes(file))!;
    };
    const hidden = await drop(".bashrc");
    const climbing = await drop("..%2F..%2Foutside.txt");
    const control = await drop("a%1B%5D52%3Bc%3BRE9XTg%3D%3D%07b.txt");
    expect(hidden).toBe("bashrc");
    // A file already there is never replaced, whoever put it there.
    writeFileSync(join(downloads, hidden), "ORIGINAL\n");
    const again = await drop(".bashrc");
    expect(again).toBe("bashrc (1)");
    expect(readFileSync(join(downloads, hidden), "utf8")).toBe("ORIGINAL\n");
    expect(readFileSync(join(downloads, again), "utf8")).toBe("dropped\n");

    for (const name of [hidden, climbing, control, again]) {
      expect(name.startsWith(".")).toBe(false); // not a hidden file
      expect(name).not.toMatch(/[\\/\u0000-\u001f\u007f-\u009f]/); // one plain file name
    }
    // Nothing landed outside the downloads directory.
    const stray = (dir: string) => readdirSync(dir).filter((name) => /bashrc|outside/.test(name));
    expect(stray(h.cwd)).toEqual([]);
    expect(stray(join(h.cwd, ".."))).toEqual([]);
    expect(stray(join(h.cwd, "..", ".."))).toEqual([]);
  }, 60000);

  test("downloads are saved to a directory of their own", async () => {
    await h.open(`${server.url}/files`);
    const link = h.find("Download config");
    await h.type(click(link.col + 2, link.row));
    const target = join(h.cwd, "webterm-downloads", "cluster-config.yaml");
    await h.until(() => existsSync(target), 10000);
    await h.until(() => h.text().includes("Saved cluster-config.yaml"), 10000);
    expect(readFileSync(target, "utf8")).toBe("name: prod-east\n");
    // The page being viewed is still there.
    expect(h.text()).toContain("Files");
  }, 30000);

  test("a page behind HTTP basic authentication asks for a user name and password", async () => {
    await h.open(`${server.url}/nodes`);
    await h.type(CTRL_L);
    await h.type(`${server.url}/private`);
    await h.type(ENTER);
    await h.until(() => h.text().includes("User name for"));
    await h.type("admin");
    await h.type(ENTER);
    await h.until(() => h.text().includes("Password:"));
    await h.type("hunter2");
    await h.until(() => h.text().includes("*******"));
    expect(h.text()).not.toContain("hunter2");
    await h.type(ENTER);
    await h.until(() => h.text().includes("Private console"));
    // The password is never shown in the status bar or the address prompt.
    expect(h.text()).not.toContain("hunter2");
    await h.type(CTRL_L);
    await h.until(() => h.text().includes("Address:"));
    expect(h.text()).not.toContain("hunter2");
    await h.type(ESC);
  }, 20000);

  test("credentials given in the address are used directly", async () => {
    await h.open(`${server.url.replace("//", "//admin:hunter2@")}/private`);
    expect(h.text()).toContain("Private console");
    expect(h.text()).not.toContain("hunter2");
  }, 20000);

  test("a loading indicator shows while a page loads and while it fetches data", async () => {
    await h.open(`${server.url}/nodes`);
    h.output.length = 0;
    await h.type(CTRL_L);
    await h.type(`${server.url}/slow`);
    await h.type(ENTER);
    await h.until(() => h.text().includes("Slow page"));
    // The page takes 900 ms to answer; the indicator was drawn meanwhile.
    expect(h.output.join("")).toContain("Loading");
    await h.until(() => !h.text().includes("Loading"));

    // A request made by the page after it loaded counts as activity too.
    const fetchButton = h.find("Fetch");
    await h.type(click(fetchButton.col + 1, fetchButton.row));
    await h.until(() => h.text().includes("Loading"));
    expect(h.text()).toMatch(/[|\/\\-] Loading/);
    await h.until(() => h.text().includes("data arrived"));
    await h.until(() => !h.text().includes("Loading"));
  }, 30000);

  test("the caret is drawn as a contrasting block, on the page and in prompts", async () => {
    await h.open(server.url);
    const placeholder = h.find("https://host:6443");
    await h.type(click(placeholder.col + 3, placeholder.row));
    await h.until(() => h.app.cursor !== null);
    const grid = h.screen();
    const caret = h.app.cursor!;
    // Dark block on the white field; the character under it stays readable.
    expect(grid.bg[caret.row * grid.cols + caret.col]).toBe(0x1a1a1a);
    expect(grid.fg[caret.row * grid.cols + caret.col]).toBe(0xffffff);
    expect(grid.ch[caret.row * grid.cols + caret.col]).toBe("h");

    await h.type(CTRL_L);
    await h.until(() => h.text().includes("Address:"));
    const prompt = h.app.cursor!;
    // Light block on the dark status bar.
    expect(h.screen().bg[prompt.row * grid.cols + prompt.col]).toBe(0xf2f2f2);
    await h.type(ESC);
  });

  test("Ctrl+C copies the selection to the terminal's clipboard", async () => {
    const copied = () => {
      const all = [...h.output.join("").matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)];
      return all.length ? Buffer.from(all.at(-1)![1]!, "base64").toString("utf8") : null;
    };
    await h.open(server.url);
    h.output.length = 0;

    // Double-click selects a word on the page.
    const heading = h.find("Cluster settings");
    await h.type(click(heading.col + 2, heading.row) + click(heading.col + 2, heading.row));
    await h.type("\x03");
    await h.until(() => copied() !== null);
    expect(copied()!.trim()).toBe("Cluster");
    await h.until(() => h.text().includes("Copied"));

    // A selection inside a text field is copied from the field.
    const name = h.find("prod-east");
    await h.type(click(name.col + 2, name.row));
    await h.type(CTRL_A);
    h.output.length = 0;
    await h.type("\x03");
    await h.until(() => copied() !== null);
    expect(copied()).toBe("prod-east");

    // With nothing selected, Ctrl+C says so. It never quits, however often it is pressed.
    await h.open(`${server.url}/nodes`);
    h.output.length = 0;
    let finished = false;
    void h.app.done.then(() => (finished = true));
    await h.type("\x03");
    await h.type("\x03");
    await h.type("\x03");
    await h.until(() => h.text().includes("Nothing is selected to copy"));
    expect(copied()).toBeNull();
    expect(finished).toBe(false);
  }, 30000);

  test("Back, Forward and Reload buttons in the status bar", async () => {
    const bar = () => h.text().split("\n").at(-1)!;
    const press = async (label: string) => {
      const col = bar().indexOf(label);
      expect(col).toBeGreaterThanOrEqual(0);
      await h.type(click(col + 1, h.screen().rows - 1));
    };
    await h.open(`${server.url}/nodes`);
    expect(bar()).toMatch(/^ < {3}> {3}Reload /);
    const link = h.find("Back to settings");
    await h.type(click(link.col + 2, link.row));
    await h.until(() => h.text().includes("Cluster settings"));

    await press("<");
    await h.until(() => h.text().includes("Nodes page"));
    await press(">");
    await h.until(() => h.text().includes("Cluster settings"));

    // Reload fetches the page again, discarding its state.
    await h.session.evaluate(`document.querySelector("h1").textContent = "Edited heading"`);
    await h.until(() => h.text().includes("Edited heading"));
    await press("Reload");
    await h.until(() => h.text().includes("Cluster settings") && !h.text().includes("Edited heading"));

    // With nowhere to go forward to, the button says so instead of failing.
    await press(">");
    await h.until(() => bar().includes("No later page"));
    // Clicking the address still opens the address prompt.
    await new Promise((resolve) => setTimeout(resolve, 1600));
    await h.type(click(bar().indexOf("http") + 3, h.screen().rows - 1));
    await h.until(() => bar().includes("Address:"));
    await h.type(ESC);
  }, 30000);

  test("Select mode: dragging copies exactly the cells swept", async () => {
    const CTRL_S = "\x13";
    const bar = () => h.text().split("\n").at(-1)!;
    const copied = () => {
      const all = [...h.output.join("").matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)];
      return all.length ? Buffer.from(all.at(-1)![1]!, "base64").toString("utf8") : null;
    };
    await h.open(`${server.url}/widgets`);
    const words = h.find("Modern colour text");

    // The Select button in the status bar turns the mode on.
    h.output.length = 0;
    await h.type(click(bar().indexOf("Select") + 1, h.screen().rows - 1));
    await h.until(() => bar().includes("Drag over text to copy it"));

    // From the first letter of one word to the last letter of the next.
    // While the button is held, exactly the swept cells are highlighted.
    const last = words.col + "Modern colou".length;
    await h.type(`\x1b[<0;${words.col + 1};${words.row + 1}M\x1b[<32;${last + 1};${words.row + 1}M`);
    const grid = h.screen();
    const HIGHLIGHT = 0x2f65ca;
    expect(grid.bg[words.row * grid.cols + words.col]).toBe(HIGHLIGHT);
    expect(grid.bg[words.row * grid.cols + last]).toBe(HIGHLIGHT);
    expect(grid.bg[words.row * grid.cols + words.col - 1]).not.toBe(HIGHLIGHT);
    expect(grid.bg[words.row * grid.cols + last + 1]).not.toBe(HIGHLIGHT);
    expect(copied()).toBeNull(); // nothing is copied until the button is released
    await h.type(`\x1b[<0;${last + 1};${words.row + 1}m`);
    await h.until(() => copied() !== null);
    expect(copied()).toBe("Modern colour");
    expect(h.screen().bg[words.row * grid.cols + words.col]).not.toBe(HIGHLIGHT);
    // Copying ends Select mode, so the mouse clicks again.
    await h.until(() => bar().includes("Copied 13 characters"));
    expect(bar()).not.toContain("Drag over text");

    // Right to left, entered from the keyboard this time.
    h.output.length = 0;
    await h.type(CTRL_S);
    await h.until(() => bar().includes("Drag over text to copy it"));
    await h.type(drag(words.col + "Modern colour tex".length, words.col + "Modern ".length, words.row));
    await h.until(() => copied() !== null);
    expect(copied()).toBe("colour text");

    // A single cell step selects two characters; no minimum distance.
    h.output.length = 0;
    await h.type(CTRL_S);
    await h.type(drag(words.col, words.col + 1, words.row));
    await h.until(() => copied() !== null);
    expect(copied()).toBe("Mo");

    // Across lines: from a word on one line to a word on a later one.
    h.output.length = 0;
    const heading = h.find("Widgets");
    await h.type(CTRL_S);
    await h.type(`\x1b[<0;${heading.col + 1};${heading.row + 1}M\x1b[<32;${words.col + 6};${words.row + 1}M\x1b[<0;${words.col + 6};${words.row + 1}m`);
    await h.until(() => copied() !== null);
    expect(copied()!.replace(/\s+/g, " ")).toBe("Widgets Modern");

    // Esc leaves the mode without copying.
    h.output.length = 0;
    await h.type(CTRL_S);
    await h.until(() => bar().includes("Drag over text"));
    await h.type(ESC);
    await h.until(() => !bar().includes("Drag over text"));
    expect(copied()).toBeNull();
  }, 30000);

  test("Select mode follows the page's text, not the screen rows", async () => {
    const CTRL_S = "\x13";
    const HIGHLIGHT = 0x2f65ca;
    const copied = () => {
      const all = [...h.output.join("").matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)];
      return all.length ? Buffer.from(all.at(-1)![1]!, "base64").toString("utf8") : null;
    };
    const down = (col: number, row: number) => `\x1b[<0;${col + 1};${row + 1}M`;
    const move = (col: number, row: number) => `\x1b[<32;${col + 1};${row + 1}M`;
    const up = (col: number, row: number) => `\x1b[<0;${col + 1};${row + 1}m`;
    /** Enter Select mode, drag from one cell to another, and return what was copied. */
    const sweep = async (fromCol: number, fromRow: number, toCol: number, toRow: number) => {
      h.output.length = 0;
      await h.type(CTRL_S);
      await h.type(down(fromCol, fromRow) + move(toCol, toRow) + up(toCol, toRow));
      await h.until(() => copied() !== null);
      return copied()!;
    };
    await h.open(`${server.url}/columns`);
    const left = h.find("Alpha beta");
    const right = h.find("Right one");
    const lastLine = h.find("iota kappa.");
    const paragraph = "Alpha beta gamma delta epsilon zeta eta theta iota kappa.";
    expect(lastLine.row).toBe(left.row + 2);
    expect(right.row).toBe(left.row);

    // Down three lines of the left column, to the last letter: the wrapped
    // paragraph comes out as one line, with nothing from the column beside it.
    const end = lastLine.col + "iota kappa".length;
    h.output.length = 0;
    await h.type(CTRL_S);
    await h.type(down(left.col, left.row) + move(end, lastLine.row));
    const grid = h.screen();
    const lit = (col: number, row: number) => grid.bg[row * grid.cols + col] === HIGHLIGHT;
    expect(lit(left.col, left.row)).toBe(true);
    expect(lit(left.col + 21, left.row)).toBe(true); // the end of the first line
    expect(lit(left.col, left.row + 1)).toBe(true);
    expect(lit(end, lastLine.row)).toBe(true);
    // The right column shares these rows and is untouched.
    for (let row = left.row; row <= lastLine.row; row++) {
      for (let col = right.col; col < right.col + 25; col++) expect(lit(col, row)).toBe(false);
    }
    await h.type(up(end, lastLine.row));
    await h.until(() => copied() !== null);
    expect(copied()).toBe(paragraph);

    // The same drag backwards.
    expect(await sweep(end, lastLine.row, left.col, left.row)).toBe(paragraph);

    // Released well past the end of the short last line, nearer to the
    // right column's text than to the left's: still the left column only.
    expect(right.col - (left.col + 24)).toBeLessThan(left.col + 24 - end);
    expect(await sweep(left.col, left.row, left.col + 24, lastLine.row)).toBe(paragraph);
    // Pressed there instead, and dragged up to the first letter.
    expect(await sweep(left.col + 24, lastLine.row, left.col, left.row)).toBe(paragraph);

    // Released on the blank row under the paragraph.
    expect(await sweep(left.col, left.row, left.col + 3, lastLine.row + 1)).toBe(paragraph);
    // Pressed on that blank row and dragged into the next paragraph.
    const second = h.find("Second paragraph");
    expect(second.row).toBe(lastLine.row + 2);
    expect(await sweep(left.col + 3, lastLine.row + 1, second.col + 5, second.row)).toBe("Second");
    // Two paragraphs: separate lines, with the blank line between them.
    expect(await sweep(lastLine.col, lastLine.row, second.col + 5, second.row)).toBe("iota kappa.\n\nSecond");

    // The right column on its own, from either direction.
    const rightText = "Right one right two right three right four right five right six.";
    const six = h.find("five right six.");
    expect(await sweep(right.col, right.row, six.col + "five right six".length, six.row)).toBe(rightText);
    expect(await sweep(six.col + "five right six".length, six.row, right.col, right.row)).toBe(rightText);
    // Pressed in the margin left of the page text, on the left column's rows.
    expect(await sweep(0, left.row, left.col + 4, left.row)).toBe("Alpha");

    // Dragging from one column onto the other selects everything between
    // the two in page order, as a browser does.
    expect(await sweep(lastLine.col, lastLine.row, right.col + 4, right.row)).toBe("iota kappa.\n\nSecond paragraph here.\nRight");

    // A long value broken across lines mid-word is copied whole.
    const token = h.find("tok_0123");
    expect(await sweep(token.col, token.row, token.col + 24, token.row + 1)).toBe("tok_0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJ");
    // Lines the page itself breaks stay separate.
    const pre = h.find("line one");
    expect(await sweep(pre.col, pre.row, pre.col + 7, pre.row + 1)).toBe("line one\nline two");

    // In a panel's padding, the selection stays with the panel's text.
    const panel = h.find("Padded panel");
    expect(await sweep(panel.col - 2, panel.row, panel.col + 20, panel.row)).toBe("Padded panel");
    expect(await sweep(panel.col + 2, panel.row, panel.col + 2, panel.row + 1)).toBe("dded panel");

    // Cells of a table row are copied with a space between them.
    const name = h.find("Name");
    const value = h.find("prod-east");
    expect(await sweep(name.col, name.row, value.col + 8, value.row)).toBe("Name prod-east");
    expect(await sweep(value.col, value.row, value.col + 8, value.row)).toBe("prod-east");

    // Text covered by something opaque is not copied along with the rest.
    await h.session.evaluate(`(() => {
      const cover = document.createElement("div");
      cover.style.cssText = "position:fixed;left:16px;top:" + ${(left.row + 1) * 16} + "px;width:200px;height:16px;background:#fff";
      document.body.appendChild(cover);
    })()`);
    await h.until(() => !h.text().includes("epsilon"));
    // The row it was on is a gap on screen, and is copied as one.
    expect(await sweep(left.col, left.row, end, lastLine.row)).toBe("Alpha beta gamma delta\n\niota kappa.");
  }, 60000);

  test("Select mode: a dialog keeps its text to itself; lines wrapped at a link or bold word are joined", async () => {
    const CTRL_S = "\x13";
    const copied = () => {
      const all = [...h.output.join("").matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)];
      return all.length ? Buffer.from(all.at(-1)![1]!, "base64").toString("utf8") : null;
    };
    const sweep = async (fromCol: number, fromRow: number, toCol: number, toRow: number) => {
      h.output.length = 0;
      await h.type(CTRL_S);
      await h.type(`\x1b[<0;${fromCol + 1};${fromRow + 1}M\x1b[<32;${toCol + 1};${toRow + 1}M\x1b[<0;${toCol + 1};${toRow + 1}m`);
      await h.until(() => copied() !== null);
      return copied()!;
    };
    await h.open(`${server.url}/dialog`);
    // A line break in the page's source is a space on screen.
    expect(h.text()).toContain("fifteen behind");
    expect(h.text()).not.toContain("fifteenbehind");

    // The dialog sits over text of the page, which shows on both sides of
    // it on the same rows and also contains the pointer.
    const dialog = h.find("Delete the node now? This");
    const question = "Delete the node now? This cannot be undone.";
    const rowText = h.text().split("\n")[dialog.row]!;
    expect(rowText.slice(0, dialog.col).trim()).not.toBe("");
    expect(rowText.slice(dialog.col + 30).trim()).not.toBe("");
    expect(h.text().split("\n")[dialog.row + 1]).toContain("cannot be undone.");

    // Released past the end of the short last line, inside the dialog.
    expect(await sweep(dialog.col, dialog.row, dialog.col + 28, dialog.row + 1)).toBe(question);
    expect(await sweep(dialog.col + 28, dialog.row + 1, dialog.col, dialog.row)).toBe(question);
    // Pressed in its left padding and released in its bottom padding.
    expect(await sweep(dialog.col - 1, dialog.row, dialog.col + 10, dialog.row + 2)).toBe(question);
    // The text behind can still be selected where it shows.
    const behind = h.find("Behind one behind two");
    expect(await sweep(behind.col, behind.row, behind.col + 9, behind.row)).toBe("Behind one");

    // A paragraph holding a bold phrase and a link, wrapped where they
    // begin, is one line; the line break the page asked for is kept.
    const mixed = h.find("Please read the notes");
    expect(h.text().split("\n")[mixed.row + 1]).toContain("before upgrading the");
    const restart = h.find("Then restart.");
    expect(await sweep(mixed.col, mixed.row, restart.col + 12, restart.row)).toBe(
      "Please read the notes before upgrading the nodes.\nThen restart.",
    );
  }, 30000);

  test("Select mode works on link text and inside fields", async () => {
    const CTRL_S = "\x13";
    const copied = () => {
      const all = [...h.output.join("").matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/g)];
      return all.length ? Buffer.from(all.at(-1)![1]!, "base64").toString("utf8") : null;
    };
    // A link's text is selected, not followed and not dragged.
    await h.open(`${server.url}/nodes`);
    const link = h.find("Back to settings");
    h.output.length = 0;
    await h.type(CTRL_S);
    await h.type(drag(link.col, link.col + "Back to setting".length, link.row));
    await h.until(() => copied() !== null);
    expect(copied()).toBe("Back to settings");
    expect(h.text()).toContain("Nodes page");

    // In Select mode a plain click does not activate anything.
    await h.type(CTRL_S);
    await h.type(click(link.col + 2, link.row));
    await new Promise((resolve) => setTimeout(resolve, 400));
    await h.app.idle();
    expect(h.text()).toContain("Nodes page");
    await h.type(ESC);

    // Part of a field's value.
    await h.open(server.url);
    const name = h.find("prod-east");
    h.output.length = 0;
    await h.type(CTRL_S);
    await h.type(drag(name.col, name.col + 3, name.row));
    await h.until(() => copied() !== null);
    expect(copied()).toBe("prod");

    // Text the page marks as unselectable (button labels often are) is
    // copied all the same, because it is read from the screen.
    await h.session.evaluate(`document.getElementById("open").style.userSelect = "none"`);
    const button = h.find("Advanced");
    h.output.length = 0;
    await h.type(CTRL_S);
    await h.type(drag(button.col, button.col + "Advance".length, button.row));
    await h.until(() => copied() !== null);
    expect(copied()).toBe("Advanced");
    // Nothing on the page was activated by any of this.
    expect(h.text()).not.toContain("Changes here need a restart.");
  }, 30000);

  test("outside Select mode the mouse only clicks", async () => {
    await h.open(`${server.url}/nodes`);
    const link = h.find("Back to settings");
    const x = link.col + 3;
    const y = link.row + 1;
    // Press, slip sideways and down with the button held, release: a click.
    await h.type(`\x1b[<0;${x};${y}M\x1b[<32;${x + 1};${y}M\x1b[<32;${x + 2};${y + 1}M\x1b[<0;${x + 2};${y + 1}m`);
    await h.until(() => h.text().includes("Cluster settings"), 8000);
    expect(await h.session.selectedText()).toBe("");

    // Dragging across text selects nothing.
    await h.open(`${server.url}/widgets`);
    const words = h.find("Modern colour text");
    await h.type(drag(words.col, words.col + 12, words.row));
    expect(await h.session.selectedText()).toBe("");

    // Releasing far from where the button went down cancels the click.
    await h.open(`${server.url}/nodes`);
    const again = h.find("Back to settings");
    await h.type(drag(again.col + 1, again.col + 9, again.row));
    await new Promise((resolve) => setTimeout(resolve, 400));
    await h.app.idle();
    expect(h.text()).toContain("Nodes page");
    // An ordinary click still works afterwards.
    await h.type(click(again.col + 2, again.row));
    await h.until(() => h.text().includes("Cluster settings"), 8000);
  }, 30000);

  test("a crashed page is reported and can be reloaded", async () => {
    await h.open(`${server.url}/nodes`);
    h.session.navigate("chrome://crash").catch(() => {});
    await h.until(() => h.text().includes("The page crashed"), 10000);
    await expect(h.session.frame()).rejects.toThrow("the page crashed");
    await h.open(`${server.url}/nodes`);
    await h.until(() => h.text().includes("Nodes page"));
  }, 30000);

  test("confirm, alert and prompt dialogs are answered from the keyboard", async () => {
    await h.open(`${server.url}/widgets`);
    const ask = h.find("Ask");
    await h.type(click(ask.col + 1, ask.row));
    await h.until(() => h.text().includes("Apply the change? [y/n]"));
    await h.type("y");
    await h.until(() => h.text().includes("confirmed"));

    await h.type(click(ask.col + 1, ask.row));
    await h.until(() => h.text().includes("Apply the change? [y/n]"));
    await h.type("n");
    await h.until(() => h.text().includes("declined"));

    const tell = h.find("Tell");
    await h.type(click(tell.col + 1, tell.row));
    await h.until(() => h.text().includes("Heads up [Enter]"));
    await h.type(ENTER);
    await h.until(() => h.text().includes("alerted"));

    const name = h.find("Name");
    await h.type(click(name.col + 1, name.row));
    await h.until(() => h.text().includes("Your name?"));
    await h.type("Ada");
    await h.type(ENTER);
    await h.until(() => h.text().includes("hello Ada"));
  }, 30000);
});
