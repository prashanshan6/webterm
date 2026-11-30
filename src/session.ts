// One browser tab: configures it for cell rendering, tracks its state, and
// produces frames.

import type { Browser } from "./chrome.ts";
import type { Cdp } from "./cdp.ts";
import { compose } from "./compose.ts";
import { ATTR_INVERSE, type Grid } from "./grid.ts";
import {
  bootstrapScript,
  chooseOptionExpression,
  DIRTY_BINDING,
  FOCUS_EXPRESSION,
  HINTS_EXPRESSION,
  SELECT_FOCUSED_EXPRESSION,
  SELECTION_EXPRESSION,
  selectAtPointExpression,
  selectHintExpression,
  type FocusInfo,
  type HintTarget,
  type SelectInfo,
} from "./inject.ts";
import type { KeyEvent } from "./input.ts";
import { keyAction } from "./keys.ts";
import { decodePng, type Image } from "./png.ts";
import { buildScene, COMPUTED_STYLES, contentBox, inputTextX, singleLineOrigin, wrapText } from "./scene.ts";
import { stringWidth } from "./width.ts";

export interface SessionOptions {
  cols: number;
  rows: number;
  /** Width of a terminal cell in CSS pixels; a cell is twice as tall. */
  cellW: number;
  /** See ComposeOptions.picture. */
  picture?: "blocks" | "under" | "replace";
  /**
   * Screenshot pixels per CSS pixel. Above 1 only when the screenshot is
   * shown as an image, to match the terminal's real resolution.
   */
  scale?: number;
}

export interface Dialog {
  type: "alert" | "confirm" | "prompt" | "beforeunload";
  message: string;
  defaultPrompt: string;
}

export interface Frame {
  grid: Grid;
  /** Where the terminal cursor belongs, or null to hide it. */
  cursor: { row: number; col: number } | null;
  focus: FocusInfo | null;
  /** The screenshot the frame was built from. */
  image: Image;
}

export interface SessionEvents {
  /** Something on the page may have changed; a new frame is worth drawing. */
  dirty?: () => void;
  dialog?: (dialog: Dialog) => void;
  /** URL, title or loading state changed. */
  status?: () => void;
  /** The page's process died. Loading a page again recovers. */
  crashed?: () => void;
}

export class Session {
  url = "about:blank";
  title = "";
  loading = false;
  dialog: Dialog | null = null;
  /** True from a page crash until the next navigation. */
  crashed = false;
  /** Whether there is an earlier or later page in this tab's history. */
  canGoBack = false;
  canGoForward = false;
  /** Scroll position of the page as of the last frame, in CSS pixels. */
  scrollX = 0;
  scrollY = 0;
  events: SessionEvents = {};

  private mainFrameId = "";
  /** Start times of requests that have not finished, by request id. */
  private requests = new Map<string, number>();
  private lastThumbnail = "";
  /** Multiplier from CSS pixels to the coordinates mouse events must be sent in. */
  private inputScale = 1;
  private inputCalibrated = false;
  private cancelFrame: (() => void) | null = null;
  private offs: (() => void)[] = [];

  private constructor(
    private cdp: Cdp,
    readonly targetId: string,
    private sessionId: string,
    private options: SessionOptions,
  ) {}

  /** True while the page is loading or has requests in flight. */
  get busy(): boolean {
    if (this.crashed) return false;
    // A request that never completes must not show activity forever.
    const cutoff = Date.now() - 20000;
    for (const [id, started] of this.requests) if (started < cutoff) this.requests.delete(id);
    return this.loading || this.requests.size > 0;
  }

  get cols(): number {
    return this.options.cols;
  }
  get rows(): number {
    return this.options.rows;
  }
  get cellW(): number {
    return this.options.cellW;
  }
  get cellH(): number {
    return this.options.cellW * 2;
  }

  static async create(browser: Browser, options: SessionOptions): Promise<Session> {
    const { cdp } = browser;
    const { targetInfos } = await cdp.send("Target.getTargets");
    let target = targetInfos.find((info: any) => info.type === "page");
    if (!target) {
      const created = await cdp.send("Target.createTarget", { url: "about:blank" });
      target = { targetId: created.targetId };
    }
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
    const session = new Session(cdp, target.targetId, sessionId, options);
    await session.setup();
    return session;
  }

  send<T = any>(method: string, params: object = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.sessionId);
  }

  private on(event: string, handler: (params: any) => void): void {
    this.offs.push(
      this.cdp.on(event, (params, sessionId) => {
        if (sessionId === this.sessionId) handler(params);
      }),
    );
  }

  private async setup(): Promise<void> {
    const version = await this.cdp.send("Browser.getVersion");
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    // The injected font is a data: URL, which a strict font-src would block.
    await this.send("Page.setBypassCSP", { enabled: true });
    await this.send("Emulation.setUserAgentOverride", {
      userAgent: String(version.userAgent).replace("HeadlessChrome", "Chrome"),
    });
    // Without this a headless page never believes it has focus, so carets
    // and :focus styles do not appear.
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
    await this.applyViewport();
    await this.send("Runtime.addBinding", { name: DIRTY_BINDING });
    await this.send("Page.addScriptToEvaluateOnNewDocument", {
      source: bootstrapScript(this.cellW, this.cellH),
    });

    const tree = await this.send("Page.getFrameTree");
    this.mainFrameId = tree.frameTree.frame.id;

    this.on("Page.frameStartedLoading", ({ frameId }) => {
      if (frameId !== this.mainFrameId) return;
      this.loading = true;
      this.cancelFrame?.();
      this.events.status?.();
    });
    this.on("Page.frameStoppedLoading", ({ frameId }) => {
      if (frameId !== this.mainFrameId) return;
      this.loading = false;
      this.events.status?.();
      this.events.dirty?.();
    });
    this.on("Page.frameNavigated", ({ frame }) => {
      if (frame.parentId) return;
      this.url = frame.url;
      this.requests.clear();
      void this.refreshHistory();
      this.cancelFrame?.();
      this.events.status?.();
      this.events.dirty?.();
    });
    this.on("Page.navigatedWithinDocument", ({ frameId, url }) => {
      if (frameId !== this.mainFrameId) return;
      this.url = url;
      void this.refreshHistory();
      this.events.status?.();
    });
    this.on("Page.javascriptDialogOpening", (params) => {
      if (params.type === "beforeunload") {
        void this.send("Page.handleJavaScriptDialog", { accept: true }).catch(() => {});
        return;
      }
      this.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt ?? "" };
      this.events.dialog?.(this.dialog);
    });
    this.on("Page.javascriptDialogClosed", () => {
      this.dialog = null;
      this.events.dirty?.();
    });
    // Requests in flight, so that work a page does after it has loaded (an
    // API call behind a button, say) can be shown as activity. Long-lived
    // connections such as event streams are left out, or the page would
    // look busy forever.
    const counted = new Set(["Document", "XHR", "Fetch", "Script", "Stylesheet"]);
    const settle = (requestId: string) => {
      if (this.requests.delete(requestId) && !this.busy) this.events.status?.();
    };
    this.on("Network.requestWillBeSent", ({ requestId, type }) => {
      if (!counted.has(type)) return;
      const wasBusy = this.busy;
      this.requests.set(requestId, Date.now());
      if (!wasBusy) this.events.status?.();
    });
    this.on("Network.loadingFinished", ({ requestId }) => settle(requestId));
    this.on("Network.loadingFailed", ({ requestId }) => settle(requestId));
    await this.send("Network.enable").catch(() => {});

    this.on("Inspector.targetCrashed", () => {
      this.crashed = true;
      this.loading = false;
      this.cdp.rejectSession(this.sessionId, "the page crashed");
      this.cancelFrame?.();
      this.events.crashed?.();
    });
    // The page reports DOM changes, scrolling and focus moves itself.
    this.on("Runtime.bindingCalled", ({ name }) => {
      if (name === DIRTY_BINDING) this.events.dirty?.();
    });
    // The screencast catches what the page cannot report: animations,
    // canvas drawing, images arriving. Its frames are requested tiny and
    // only compared, because taking a screenshot produces a frame too and
    // would otherwise make every redraw trigger another.
    this.on("Page.screencastFrame", ({ sessionId, data }) => {
      void this.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      if (data === this.lastThumbnail) return;
      this.lastThumbnail = data;
      this.events.dirty?.();
    });

    this.offs.push(
      this.cdp.on("Target.targetInfoChanged", ({ targetInfo }) => {
        if (targetInfo.targetId !== this.targetId) return;
        this.title = targetInfo.title ?? "";
        if (targetInfo.url) this.url = targetInfo.url;
        this.events.status?.();
      }),
    );
    // Links that open a new window have nowhere to go in a single-view
    // terminal, so the new page's address is loaded in this tab instead.
    this.offs.push(
      this.cdp.on("Target.targetCreated", ({ targetInfo }) => {
        if (targetInfo.type !== "page" || targetInfo.targetId === this.targetId) return;
        if (targetInfo.openerId !== this.targetId) return;
        setTimeout(() => void this.adoptPopup(targetInfo.targetId), 250);
      }),
    );
    await this.cdp.send("Target.setDiscoverTargets", { discover: true });
  }

  /**
   * Measure how the browser maps mouse coordinates onto the page. With the
   * device scale factor emulated, some builds read the coordinates in device
   * pixels and others in CSS pixels, so the factor is measured by sending one
   * mouse move and seeing where the page receives it.
   */
  private async calibrateInput(): Promise<void> {
    if (this.inputCalibrated) return;
    if ((this.options.scale ?? 1) === 1) {
      this.inputCalibrated = true;
      return;
    }
    try {
      await this.evaluate(
        `window.__webtermProbe = null; addEventListener("mousemove", (e) => { window.__webtermProbe = [e.clientX, e.clientY]; e.stopImmediatePropagation(); }, { capture: true, once: true }); 0`,
      );
      await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 200, y: 100, button: "none" });
      const seen = await this.evaluate<number[] | null>("window.__webtermProbe");
      // A page that is not ready yet receives nothing; try again next time.
      if (!seen || !(seen[0]! > 0)) return;
      // The browser reads coordinates either as CSS pixels or as device
      // pixels. Any other measurement came from a page in transition and
      // must not be trusted.
      const measured = 200 / seen[0]!;
      const scale = this.options.scale ?? 1;
      const near = (a: number, b: number) => Math.abs(a - b) < 0.04 * b;
      if (near(measured, 1)) this.inputScale = 1;
      else if (near(measured, scale)) this.inputScale = scale;
      else return;
      this.inputCalibrated = true;
    } catch {
      // Leave it uncalibrated and retry on the next mouse action.
    }
  }

  private async adoptPopup(targetId: string): Promise<void> {
    try {
      const { targetInfo } = await this.cdp.send("Target.getTargetInfo", { targetId });
      await this.cdp.send("Target.closeTarget", { targetId });
      if (targetInfo.url && targetInfo.url !== "about:blank") await this.navigate(targetInfo.url);
    } catch {
      // The popup closed itself first.
    }
  }

  /** Begin sending `dirty` events when the page repaints. */
  async watch(): Promise<void> {
    await this.send("Page.startScreencast", { format: "png", maxWidth: 48, maxHeight: 48 });
  }

  private async applyViewport(): Promise<void> {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width: this.cols * this.cellW,
      height: this.rows * this.cellH,
      deviceScaleFactor: this.options.scale ?? 1,
      mobile: false,
    });
  }

  async resize(cols: number, rows: number): Promise<void> {
    this.options = { ...this.options, cols, rows };
    await this.applyViewport();
  }

  /** Start loading a URL. Resolves once the navigation has been accepted. */
  async navigate(url: string): Promise<void> {
    this.crashed = false;
    const result = await this.send("Page.navigate", { url });
    if (result.errorText && result.errorText !== "net::ERR_ABORTED") {
      throw new Error(`${url}: ${result.errorText}`);
    }
  }

  /** Wait until the page has loaded and its network has gone quiet. */
  async settle(timeoutMs = 15000, quietMs = 400): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    await this.send("Page.setLifecycleEventsEnabled", { enabled: true });
    let idle = false;
    const off = this.cdp.on("Page.lifecycleEvent", (params, sessionId) => {
      if (sessionId !== this.sessionId || params.frameId !== this.mainFrameId) return;
      if (params.name === "networkIdle") idle = true;
      if (params.name === "init") idle = false;
    });
    // A page that is busy or blocked may not answer; never wait on it alone.
    const within = <T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> =>
      Promise.race([promise.catch(() => fallback), new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);
    try {
      while (Date.now() < deadline) {
        if (this.crashed) throw new Error("the page crashed while loading");
        const state = await within(this.evaluate<string>("document.readyState"), 2000, "loading");
        if (state === "complete" && (idle || !this.loading)) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await within(this.evaluate("document.fonts.ready.then(() => true)"), 3000, null);
      await new Promise((resolve) => setTimeout(resolve, quietMs));
    } finally {
      off();
    }
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    }
    return result.result.value as T;
  }

  async back(): Promise<boolean> {
    return this.stepHistory(-1);
  }

  async forward(): Promise<boolean> {
    return this.stepHistory(1);
  }

  /** Update canGoBack and canGoForward from the browser's history. */
  private async refreshHistory(): Promise<void> {
    try {
      const history = await this.send("Page.getNavigationHistory");
      const back = history.currentIndex > 0;
      const forward = history.currentIndex < history.entries.length - 1;
      if (back === this.canGoBack && forward === this.canGoForward) return;
      this.canGoBack = back;
      this.canGoForward = forward;
      this.events.status?.();
    } catch {
      // Mid-navigation; the next navigation event asks again.
    }
  }

  private async stepHistory(delta: number): Promise<boolean> {
    const history = await this.send("Page.getNavigationHistory");
    const entry = history.entries[history.currentIndex + delta];
    if (!entry) return false;
    await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
    return true;
  }

  async reload(): Promise<void> {
    if (this.crashed) return this.navigate(this.url);
    await this.send("Page.reload");
  }

  /** Subscribe to a raw protocol event on this tab. */
  listen(event: string, handler: (params: any) => void): void {
    this.on(event, handler);
  }

  /** Press and release a key on the page. */
  async sendKey(event: KeyEvent): Promise<void> {
    const action = keyAction(event);
    if (!action) return;
    if (action.kind === "text") {
      await this.send("Input.insertText", { text: action.text });
      return;
    }
    await this.send("Input.dispatchKeyEvent", action.params);
    const { text: _text, unmodifiedText: _unmodified, ...rest } = action.params;
    await this.send("Input.dispatchKeyEvent", { ...rest, type: "keyUp" });
  }

  /** Insert text at the caret, as a paste would. */
  async insertText(text: string): Promise<void> {
    await this.send("Input.insertText", { text });
  }

  /** Send a mouse event at the centre of a cell. */
  async mouse(
    type: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel",
    col: number,
    row: number,
    extra: {
      button?: number;
      buttons?: number;
      clickCount?: number;
      deltaX?: number;
      deltaY?: number;
      modifiers?: number;
      /** Where across the cell the pointer is, 0 (left edge) to 1; the centre by default. */
      across?: number;
    } = {},
  ): Promise<void> {
    const button = extra.button === 0 ? "left" : extra.button === 1 ? "middle" : extra.button === 2 ? "right" : "none";
    await this.calibrateInput();
    await this.send("Input.dispatchMouseEvent", {
      type,
      x: (col + (extra.across ?? 0.5)) * this.cellW * this.inputScale,
      y: (row + 0.5) * this.cellH * this.inputScale,
      button,
      buttons: extra.buttons ?? 0,
      clickCount: extra.clickCount ?? 0,
      deltaX: extra.deltaX ?? 0,
      deltaY: extra.deltaY ?? 0,
      modifiers: extra.modifiers ?? 0,
    });
  }

  /** Click at a point given in CSS pixels. */
  async clickAt(x: number, y: number): Promise<void> {
    await this.calibrateInput();
    const base = { x: x * this.inputScale, y: y * this.inputScale, button: "left", modifiers: 0 };
    await this.send("Input.dispatchMouseEvent", { ...base, type: "mouseMoved", buttons: 0 });
    await this.send("Input.dispatchMouseEvent", { ...base, type: "mousePressed", buttons: 1, clickCount: 1 });
    await this.send("Input.dispatchMouseEvent", { ...base, type: "mouseReleased", buttons: 0, clickCount: 1 });
  }

  /** For the diagnostic log: the mouse coordinate multiplier in use, or null before it is measured. */
  get pointerScale(): number | null {
    return this.inputCalibrated ? this.inputScale : null;
  }

  /** For the diagnostic log: a short description of the element at a point in CSS pixels. */
  async describePoint(x: number, y: number): Promise<string> {
    return this.evaluate<string>(`(() => {
      const el = document.elementFromPoint(${x}, ${y});
      if (!el) return "nothing";
      const r = el.getBoundingClientRect();
      const name = el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "");
      const clickable = el.closest("a,button,input,select,textarea,[role=button],[onclick]");
      return name + " at " + Math.round(r.left) + "," + Math.round(r.top) + " " + Math.round(r.width) + "x" + Math.round(r.height) +
        (clickable ? " inside " + clickable.tagName.toLowerCase() + (clickable.disabled ? " (disabled)" : "") : " (no clickable ancestor)");
    })()`);
  }

  /** The text currently selected on the page or in the focused field. */
  async selectedText(): Promise<string> {
    return (await this.evaluate<string>(SELECTION_EXPRESSION)) ?? "";
  }

  /** Clickable elements currently on screen. */
  async hints(): Promise<HintTarget[]> {
    return JSON.parse(await this.evaluate<string>(HINTS_EXPRESSION)) as HintTarget[];
  }

  /** The drop-down under a point, focused, or at a hint index; null if there is none. */
  async describeSelect(where: { x: number; y: number } | { hint: number } | "focused"): Promise<SelectInfo | null> {
    const expression =
      where === "focused"
        ? SELECT_FOCUSED_EXPRESSION
        : "hint" in where
          ? selectHintExpression(where.hint)
          : selectAtPointExpression(where.x, where.y);
    return JSON.parse(await this.evaluate<string>(expression)) as SelectInfo | null;
  }

  async chooseOption(index: number): Promise<void> {
    await this.evaluate(chooseOptionExpression(index));
  }

  async answerDialog(accept: boolean, promptText?: string): Promise<void> {
    this.dialog = null;
    await this.send("Page.handleJavaScriptDialog", { accept, promptText }).catch(() => {});
  }

  /**
   * Capture the page and convert it to terminal cells. Rejects if the page
   * navigates meanwhile: a capture that straddles a navigation may never be
   * answered by the browser, and would describe the wrong page anyway.
   */
  async frame(timeoutMs = 4000): Promise<Frame> {
    if (this.crashed) throw new Error("the page crashed");
    const { cols, rows, cellW, cellH } = this;
    let cancel: (reason: Error) => void = () => {};
    const interrupted = new Promise<never>((_, reject) => (cancel = reject));
    interrupted.catch(() => {});
    this.cancelFrame = () => cancel(new Error("page navigated during capture"));
    const timer = setTimeout(() => cancel(new Error("capture timed out")), timeoutMs);
    let captured: [any, any, string, string | null];
    try {
      const capture = Promise.all([
        this.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true }),
        this.send("DOMSnapshot.captureSnapshot", {
          computedStyles: COMPUTED_STYLES,
          includePaintOrder: true,
          includeDOMRects: true,
        }),
        this.evaluate<string>(FOCUS_EXPRESSION).catch(() => "null"),
        // The browser reports a changed title late or not at all for pages
        // that load quickly, so it is read along with every frame.
        this.evaluate<string>("document.title").catch(() => null),
      ]);
      capture.catch(() => {});
      captured = await Promise.race([capture, interrupted]);
    } finally {
      clearTimeout(timer);
      this.cancelFrame = null;
    }
    const [shot, snapshot, focusJson, title] = captured;
    if (typeof title === "string" && title !== "" && title !== this.title) {
      this.title = title;
      this.events.status?.();
    }
    const image = decodePng(Buffer.from(shot.data, "base64"));
    const scene = buildScene(snapshot, { width: cols * cellW, height: rows * cellH, cellW, cellH });
    this.scrollX = scene.scrollX;
    this.scrollY = scene.scrollY;
    const grid = compose(image, scene, { cols, rows, cellW, cellH, picture: this.options.picture });
    const focus = JSON.parse(focusJson) as FocusInfo | null;
    const cursor = focus ? this.placeCursor(focus, grid) : null;
    return { grid, cursor, focus, image };
  }

  /**
   * Work out the cursor cell for the focused element. Elements that do not
   * take text are highlighted instead, since their focus ring is too thin to
   * survive at cell resolution.
   */
  private placeCursor(focus: FocusInfo, grid: Grid): { row: number; col: number } | null {
    const { cellW, cellH, cols, rows } = this;
    const control = { rect: focus, border: focus.border, padding: focus.padding };
    const inView = (row: number, col: number) => (row >= 0 && row < rows && col >= 0 && col < cols ? { row, col } : null);

    if (focus.kind === "input") {
      const value = focus.value ?? "";
      const content = contentBox(control);
      const origin = singleLineOrigin(control, cellH);
      const x = inputTextX(content, stringWidth(value) * cellW, focus.align ?? "left", focus.scrollLeft ?? 0);
      const before = stringWidth(value.slice(0, focus.selection ?? value.length));
      const row = Math.round(origin.y / cellH);
      const lastCol = Math.floor((content.x + content.w) / cellW);
      return inView(row, Math.min(Math.round(x / cellW) + before, lastCol));
    }
    if (focus.kind === "textarea") {
      const value = focus.value ?? "";
      const content = contentBox(control);
      const lines = wrapText(value, Math.max(1, Math.floor(content.w / cellW)));
      const selection = focus.selection ?? value.length;
      let index = 0;
      for (let i = 0; i < lines.length; i++) if (lines[i]!.start <= selection) index = i;
      const line = lines[index] ?? { start: 0, text: "" };
      const row = Math.round((content.y + index * cellH - (focus.scrollTop ?? 0)) / cellH);
      const col = Math.round(content.x / cellW) + stringWidth(value.slice(line.start, selection));
      return inView(row, col);
    }
    if (focus.kind === "editable" && focus.caret) {
      return inView(Math.round(focus.caret.y / cellH), Math.round(focus.caret.x / cellW));
    }

    const r0 = Math.max(0, Math.round(focus.y / cellH));
    const r1 = Math.min(rows - 1, Math.max(r0, Math.round((focus.y + focus.h) / cellH) - 1));
    const c0 = Math.max(0, Math.round(focus.x / cellW));
    const c1 = Math.min(cols - 1, Math.max(c0, Math.round((focus.x + focus.w) / cellW) - 1));
    if (focus.h <= cellH * 4) {
      for (let row = r0; row <= r1; row++) {
        for (let col = c0; col <= c1; col++) {
          const i = row * cols + col;
          if (grid.ch[i] !== " " && grid.ch[i] !== "▀") grid.attr[i]! |= ATTR_INVERSE;
        }
      }
    }
    return inView(Math.round((focus.y + focus.h / 2 - cellH / 2) / cellH), c0);
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs = [];
  }
}
