// Minimal Chrome DevTools Protocol client.
//
// Two transports: the debugging pipe (preferred, because nothing listens on a
// TCP port that other local users could connect to) and a WebSocket.

import type { Readable, Writable } from "node:stream";

export interface Transport {
  send(message: string): void;
  onMessage(handler: (message: string) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

/** CDP over `--remote-debugging-pipe`: NUL-terminated JSON on two pipes. */
export function pipeTransport(toChrome: Writable, fromChrome: Readable): Transport {
  let onMessage: (message: string) => void = () => {};
  let onClose: () => void = () => {};
  let pending: Buffer[] = [];

  fromChrome.on("data", (chunk: Buffer) => {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(0, start);
      if (end === -1) {
        if (start < chunk.length) pending.push(chunk.subarray(start));
        return;
      }
      pending.push(chunk.subarray(start, end));
      const message = Buffer.concat(pending).toString("utf8");
      pending = [];
      start = end + 1;
      onMessage(message);
    }
  });
  fromChrome.on("close", () => onClose());
  fromChrome.on("error", () => onClose());
  toChrome.on("error", () => onClose());

  return {
    send: (message) => {
      toChrome.write(message + "\0");
    },
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: (handler) => {
      onClose = handler;
    },
    close: () => {
      toChrome.end();
    },
  };
}

export function webSocketTransport(url: string): Promise<Transport> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let onMessage: (message: string) => void = () => {};
    let onClose: () => void = () => {};
    ws.addEventListener("message", (event) => onMessage(String(event.data)));
    ws.addEventListener("close", () => onClose());
    ws.addEventListener("error", () => reject(new Error(`cannot connect to ${url}`)));
    ws.addEventListener("open", () =>
      resolve({
        send: (message) => ws.send(message),
        onMessage: (handler) => {
          onMessage = handler;
        },
        onClose: (handler) => {
          onClose = handler;
        },
        close: () => ws.close(),
      }),
    );
  });
}

export class CdpError extends Error {
  constructor(
    public method: string,
    public code: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

type Listener = (params: any, sessionId: string | undefined) => void;

export class Cdp {
  private nextId = 1;
  private pending = new Map<
    number,
    { method: string; sessionId?: string; resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  private listeners = new Map<string, Set<Listener>>();
  private closed = false;

  constructor(private transport: Transport) {
    transport.onMessage((raw) => this.dispatch(raw));
    transport.onClose(() => this.handleClose());
  }

  /** Send a command; `sessionId` routes it to an attached target. */
  send<T = any>(method: string, params: object = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`${method}: browser connection is closed`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, sessionId, resolve, reject });
      this.transport.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }

  /**
   * Fail every command still waiting on one target. A crashed page never
   * answers, so its callers would otherwise wait forever.
   */
  rejectSession(sessionId: string, reason: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.sessionId !== sessionId) continue;
      this.pending.delete(id);
      entry.reject(new Error(`${entry.method}: ${reason}`));
    }
  }

  on(event: string, listener: Listener): () => void {
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(listener);
    return () => set.delete(listener);
  }

  /** Resolve the next time `event` fires and `match` accepts it. */
  once(event: string, match: (params: any) => boolean = () => true, timeoutMs = 30000): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`timed out waiting for ${event}`));
      }, timeoutMs);
      const off = this.on(event, (params) => {
        if (!match(params)) return;
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.transport.close();
    this.handleClose();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private dispatch(raw: string): void {
    const message = JSON.parse(raw);
    if (typeof message.id === "number") {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      if (message.error) {
        entry.reject(new CdpError(entry.method, message.error.code, message.error.message));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    const set = this.listeners.get(message.method);
    if (!set) return;
    for (const listener of [...set]) listener(message.params, message.sessionId);
  }

  private handleClose(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      entry.reject(new Error(`${entry.method}: browser connection closed`));
    }
    this.pending.clear();
    const set = this.listeners.get("close");
    if (set) for (const listener of [...set]) listener({}, undefined);
  }
}
