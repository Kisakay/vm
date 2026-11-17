/**
 * xterm.js terminal bound to a ticketed text WebSocket (container shell:
 * `/ws/ct-shell`, same framing as the VM serial console). Loaded lazily by
 * the Shell tab (`await import("./parts/ct-terminal.js")`); xterm itself is
 * the vendored UMD build under /xterm/, injected on first use with its CSS.
 *
 * Everything is bound to `scope`: leaving the tab while xterm or the ticket
 * is loading never opens an orphan socket, and the resize observer, the
 * socket and the terminal are released with the scope.
 */
import type { Scope } from "../../core/scope.js";
import { resizeFrame } from "./ct-model.js";

/* The vendored UMD globals. */
interface XTerm {
  loadAddon(a: unknown): void;
  open(el: HTMLElement): void;
  write(d: string | Uint8Array): void;
  onData(fn: (d: string) => void): void;
  onResize(fn: (s: { cols: number; rows: number }) => void): void;
  readonly cols: number;
  readonly rows: number;
  focus(): void;
  dispose(): void;
  options: Record<string, unknown>;
}
interface XtermGlobals {
  Terminal?: new (o: Record<string, unknown>) => XTerm;
  FitAddon?: { FitAddon: new () => { fit(): void } };
}

export type ShellState = "connecting" | "open" | "closed" | "fail";

export interface TermHandle {
  focus(): void;
  /** Closes the socket and disposes the terminal (idempotent). */
  stop(): void;
}

const loaded = new Map<string, Promise<void>>();

function loadScript(src: string): Promise<void> {
  let p = loaded.get(src);
  if (!p) {
    p = new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => {
        loaded.delete(src);
        s.remove();
        reject(new Error("script " + src));
      };
      document.head.appendChild(s);
    });
    loaded.set(src, p);
  }
  return p;
}

function ensureCss(): void {
  if (document.querySelector('link[href="/xterm/xterm.css"]')) return;
  document.head.appendChild(Object.assign(document.createElement("link"), { rel: "stylesheet", href: "/xterm/xterm.css" }));
}

/** Terminal colours from the "Slate" tokens (follow the theme). */
function theme(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const v = (k: string, d: string) => cs.getPropertyValue(k).trim() || d;
  return { background: v("--well", "#18232b"), foreground: v("--chalk", "#e6ebee"), cursor: v("--accent", "#f2a541"), cursorAccent: v("--well", "#18232b"), selectionBackground: v("--seam-strong", "#4b5e69") };
}

export function attachTerminal(el: HTMLElement, scope: Scope, getTicket: () => Promise<{ path: string }>, onState: (st: ShellState, msg?: string) => void): TermHandle {
  let alive = true;
  let ws: WebSocket | null = null;
  let term: XTerm | null = null;
  let ro: ResizeObserver | null = null;
  const stop = () => {
    alive = false;
    ro?.disconnect();
    ro = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    ws = null;
    try {
      term?.dispose();
    } catch {
      /* already disposed */
    }
    term = null;
  };
  scope.add(stop);
  onState("connecting");
  void (async () => {
    try {
      ensureCss();
      await loadScript("/xterm/xterm.js");
      await loadScript("/xterm/addon-fit.js");
      const g = window as unknown as XtermGlobals;
      if (!alive || !el.isConnected) return;
      if (!g.Terminal || !g.FitAddon) throw new Error("xterm.js");
      const tm = new g.Terminal({ cursorBlink: true, fontSize: 14, fontFamily: '"JetBrains Mono", ui-monospace, monospace', scrollback: 5000, theme: theme() });
      term = tm;
      const fit = new g.FitAddon.FitAddon();
      tm.loadAddon(fit);
      tm.open(el);
      const refit = () => {
        try {
          if (el.offsetParent !== null) fit.fit();
        } catch {
          /* hidden */
        }
      };
      refit();
      ro = new ResizeObserver(refit);
      ro.observe(el);

      const j = await getTicket();
      if (!alive) return;
      const proto = location.protocol === "https:" ? "wss://" : "ws://";
      const sock = new WebSocket(proto + location.host + j.path);
      sock.binaryType = "arraybuffer";
      ws = sock;
      tm.onData((d) => {
        if (sock.readyState === WebSocket.OPEN) sock.send(d);
      });
      // The server owns a real PTY: tell it our size now and on every resize
      // so readline, top or vim draw correctly inside the container.
      const sendSize = () => {
        if (sock.readyState === WebSocket.OPEN) sock.send(resizeFrame(tm.cols, tm.rows));
      };
      tm.onResize(sendSize);
      sock.onopen = () => {
        if (!alive) return;
        sendSize();
        onState("open");
      };
      sock.onmessage = (ev: MessageEvent) => {
        try {
          tm.write(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
        } catch {
          /* disposed */
        }
      };
      sock.onclose = () => alive && onState("closed");
      sock.onerror = () => {
        try {
          sock.close();
        } catch {
          /* already closed */
        }
      };
      tm.focus();
    } catch (e) {
      if (alive) onState("fail", e instanceof Error ? e.message : String(e));
    }
  })();
  return { stop, focus: () => term?.focus() };
}
