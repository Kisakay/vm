import { api } from "./api.js";
import type { StatsSample } from "./types.js";

export type StatsHandler = (d: StatsSample) => void;
export type Disconnect = () => void;

/**
 * Live stats: real-time socket (ephemeral ticket) with HTTP fallback.
 * Since the browser cannot set a header on WS, auth goes through
 * POST /stats-ticket (API key) then wss://…/ws/stats?name=&ticket=.
 */
export function statsConnect(name: string, onData: StatsHandler): Disconnect {
  let stop = false;
  let timer: number | null = null;
  let ws: WebSocket | null = null;
  let useHttp = false;
  let fails = 0;

  function httpOnce(): void {
    api("/api/vms/" + encodeURIComponent(name) + "/stats")
      .then((d) => onData(d as StatsSample))
      .catch(() => {});
  }

  function toHttp(): void {
    if (useHttp) return;
    useHttp = true;
    httpOnce();
    timer = window.setInterval(() => {
      if (!stop && !document.hidden) httpOnce();
    }, 2000);
  }

  async function wsOnce(): Promise<void> {
    if (stop || useHttp) return;
    try {
      const tk = (await api("/api/vms/" + encodeURIComponent(name) + "/stats-ticket", { method: "POST" })) as {
        path: string;
      };
      const proto = location.protocol === "https:" ? "wss://" : "ws://";
      ws = new WebSocket(proto + location.host + tk.path);
      ws.onmessage = (ev: MessageEvent) => {
        try {
          const d = JSON.parse(String(ev.data)) as StatsSample;
          if (d && d.ok) onData(d);
        } catch {
          /* frame ignored */
        }
        fails = 0;
      };
      ws.onclose = () => {
        ws = null;
        if (stop) return;
        fails++;
        if (fails >= 2) toHttp();
        else setTimeout(wsOnce, 1500);
      };
      ws.onerror = () => {
        try {
          ws?.close();
        } catch {
          /* already closed */
        }
      };
    } catch {
      toHttp();
    }
  }

  wsOnce();
  return () => {
    stop = true;
    if (timer !== null) clearInterval(timer);
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
  };
}
