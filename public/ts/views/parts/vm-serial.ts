/**
 * Serial terminal of a VM (xterm.js, vendored under /xterm/, loaded on
 * first use) bound to a ticketed WebSocket (`POST /serial-ticket` →
 * `/ws/serial`). Loaded with a dynamic import from the console tab so
 * the terminal costs nothing until someone opens it.
 *
 * Every await re-checks the scope: leaving while xterm or the ticket was
 * loading must never open the socket afterwards (`virsh console` is
 * exclusive: an orphan attach would lock the console for everyone).
 */
import type { Scope } from "../../core/scope.js";
import { api } from "../../core/api.js";

/* The vendored UMD bundles expose globals. */
interface XTerm {
  open(el: HTMLElement): void;
  write(d: string | Uint8Array): void;
  onData(fn: (d: string) => void): void;
  loadAddon(a: unknown): void;
  focus(): void;
  blur(): void;
  dispose(): void;
  attachCustomKeyEventHandler(fn: (e: KeyboardEvent) => boolean): void;
}
interface XTermGlobals {
  Terminal?: new (opts: Record<string, unknown>) => XTerm;
  FitAddon?: { FitAddon: new () => { fit(): void } };
}

export type SerialState = "loading" | "connecting" | "open" | "closed" | "failed";

function loadScript(src: string, ready: () => boolean): Promise<void> {
  if (ready()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error(src));
    document.head.appendChild(s);
  });
}

function ensureCss(): void {
  if (document.querySelector('link[data-xterm-css]')) return;
  const l = document.createElement("link");
  l.rel = "stylesheet";
  l.href = "/xterm/xterm.css";
  l.dataset.xtermCss = "";
  document.head.appendChild(l);
}

/** Terminal colours from the theme tokens (dark slate well, chalk text, accent cursor). */
function theme(el: HTMLElement): Record<string, string> {
  const cs = getComputedStyle(el);
  const v = (k: string, d: string) => cs.getPropertyValue(k).trim() || d;
  return { background: v("--term-bg", "#121a20"), foreground: v("--term-fg", "#e6ebee"), cursor: v("--accent", "#f2a541"), selectionBackground: v("--term-sel", "#37474f") };
}

/**
 * Attaches a terminal to `el` until `scope` is disposed. `onState`
 * reports the lifecycle (`detail` = reason of a failure). The terminal
 * keeps Tab for the guest; Ctrl+] (virsh's own detach key) hands the
 * keyboard back to the page through `onLeave`.
 */
export function attachSerial(el: HTMLElement, scope: Scope, path: string, onState: (s: SerialState, detail?: string) => void, onLeave: () => void): void {
  let ws: WebSocket | null = null;
  let term: XTerm | null = null;
  scope.add(() => {
    const s = ws;
    ws = null;
    if (s) {
      s.onclose = null;
      try {
        s.close();
      } catch {
        /* closed */
      }
    }
    try {
      term?.dispose();
    } catch {
      /* disposed */
    }
    term = null;
  });
  void (async () => {
    const g = globalThis as unknown as XTermGlobals;
    try {
      onState("loading");
      ensureCss();
      await loadScript("/xterm/xterm.js", () => !!g.Terminal);
      await loadScript("/xterm/addon-fit.js", () => !!g.FitAddon);
      if (!scope.alive || !el.isConnected || !g.Terminal || !g.FitAddon) return;
      const tm = new g.Terminal({ cursorBlink: true, fontSize: 14, fontFamily: '"JetBrains Mono", ui-monospace, monospace', scrollback: 5000, theme: theme(el) });
      term = tm;
      const fit = new g.FitAddon.FitAddon();
      tm.loadAddon(fit);
      tm.attachCustomKeyEventHandler((e) => {
        if (e.type === "keydown" && e.ctrlKey && (e.key === "]" || e.code === "BracketRight")) {
          tm.blur();
          onLeave();
          return false;
        }
        return true;
      });
      tm.open(el);
      const refit = () => {
        try {
          fit.fit();
        } catch {
          /* hidden */
        }
      };
      refit();
      const ro = new ResizeObserver(refit);
      ro.observe(el);
      scope.add(() => ro.disconnect());

      onState("connecting");
      const j = await api<{ path: string }>(path, { method: "POST", signal: scope.signal });
      if (!scope.alive) return;
      const sock = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + j.path);
      sock.binaryType = "arraybuffer";
      ws = sock;
      tm.onData((d) => {
        if (sock.readyState === WebSocket.OPEN) sock.send(d);
      });
      sock.onopen = () => scope.alive && onState("open");
      sock.onmessage = (ev: MessageEvent) => {
        try {
          tm.write(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
        } catch {
          /* disposed */
        }
      };
      sock.onclose = () => {
        if (ws === sock && scope.alive) onState("closed");
      };
      sock.onerror = () => {
        try {
          sock.close();
        } catch {
          /* closed */
        }
      };
      tm.focus();
    } catch (e) {
      if (!scope.alive) return;
      onState("failed", e instanceof Error ? e.message : String(e));
    }
  })();
}
