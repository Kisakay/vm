/**
 * `/ws/live` client: one WebSocket for the whole app (inventory every
 * ~2 s, host stats for admins), opened with a single-use ticket
 * (`POST /api/live-ticket`, bound to the selected node).
 *
 * - Reconnects with exponential backoff + jitter (`backoffDelay`).
 * - Hidden tab → socket closed (the server stops its loop); visible again →
 *   reconnects immediately.
 * - After two failed connections, HTTP polling takes over (`poll`) until
 *   the socket comes back.
 * - `status` drives the "Live" indicator of the top bar.
 */
import { signal, type ReadSignal } from "./signal.js";

export type LiveStatus = "off" | "connecting" | "live" | "polling" | "paused";

export interface LiveFrame {
  type: string;
  [k: string]: unknown;
}

export interface LiveOptions {
  /** Fresh ticket path (`/ws/live?ticket=…`). */
  ticket: () => Promise<{ path: string }>;
  onFrame: (f: LiveFrame) => void;
  /** HTTP fallback tick (inventory + host). */
  poll: () => Promise<void>;
  pollEveryMs?: number;
}

/** Delay before reconnect attempt `n` (0-based): 1 s, 2 s, 4 s … capped at 30 s, ±20 % jitter. */
export function backoffDelay(attempt: number, rand: () => number = Math.random): number {
  const base = Math.min(30_000, 1000 * Math.pow(2, Math.max(0, attempt)));
  return Math.round(base * (0.8 + rand() * 0.4));
}

export interface LiveClient {
  status: ReadSignal<LiveStatus>;
  start(): void;
  stop(): void;
  /** Drop the socket and reconnect (node switched, role changed). */
  restart(): void;
}

export function createLive(opts: LiveOptions): LiveClient {
  const status = signal<LiveStatus>("off");
  let started = false;
  let ws: WebSocket | null = null;
  let attempt = 0;
  let fails = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let gen = 0;

  const stopPolling = () => {
    if (pollTimer !== null) clearInterval(pollTimer);
    pollTimer = null;
  };
  const startPolling = () => {
    if (pollTimer !== null) return;
    status.set("polling");
    void opts.poll().catch(() => {});
    pollTimer = setInterval(() => {
      if (!document.hidden) void opts.poll().catch(() => {});
    }, opts.pollEveryMs ?? 10_000);
  };
  const clearRetry = () => {
    if (retry !== null) clearTimeout(retry);
    retry = null;
  };
  const schedule = () => {
    clearRetry();
    if (!started || document.hidden) return;
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, backoffDelay(attempt++));
  };
  const failed = () => {
    fails++;
    if (fails >= 2) startPolling();
    else if (pollTimer === null) status.set("connecting");
    schedule();
  };

  async function connect(): Promise<void> {
    if (!started || ws || document.hidden) return;
    const my = ++gen;
    if (pollTimer === null) status.set("connecting");
    let path: string;
    try {
      path = (await opts.ticket()).path;
    } catch {
      if (my === gen) failed();
      return;
    }
    if (my !== gen || !started) return;
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    let sock: WebSocket;
    try {
      sock = new WebSocket(proto + location.host + path);
    } catch {
      failed();
      return;
    }
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      attempt = 0;
      fails = 0;
      stopPolling();
      status.set("live");
    };
    sock.onmessage = (ev: MessageEvent) => {
      if (ws !== sock) return;
      try {
        const f = JSON.parse(String(ev.data)) as LiveFrame;
        if (f && typeof f.type === "string") opts.onFrame(f);
      } catch {
        /* malformed frame ignored */
      }
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      if (!started) return;
      if (document.hidden) {
        status.set("paused");
        return;
      }
      failed();
    };
    sock.onerror = () => {
      try {
        sock.close();
      } catch {
        /* already closed */
      }
    };
  }

  const close = () => {
    gen++;
    clearRetry();
    const s = ws;
    ws = null;
    if (s) {
      s.onclose = null;
      try {
        s.close();
      } catch {
        /* already closed */
      }
    }
  };

  const onVisibility = () => {
    if (!started) return;
    if (document.hidden) {
      close();
      if (pollTimer === null) status.set("paused");
    } else {
      attempt = 0;
      void connect();
    }
  };

  return {
    status,
    start() {
      if (started) return;
      started = true;
      document.addEventListener("visibilitychange", onVisibility);
      void connect();
    },
    stop() {
      started = false;
      document.removeEventListener("visibilitychange", onVisibility);
      close();
      stopPolling();
      status.set("off");
    },
    restart() {
      if (!started) return;
      close();
      stopPolling();
      attempt = 0;
      fails = 0;
      void connect();
    },
  };
}
