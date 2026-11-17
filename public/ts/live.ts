import { api, fetchVMs } from "./api.js";
import { setVmCache, setPendingCache, setCtCache } from "./store.js";
import { containersOf } from "./containers.js";
import { startListTimer, startHostTimer, stopListTimer, stopHostTimer } from "./timers.js";
import type { VM, PendingVm, HostStats } from "./types.js";

/**
 * Global live channel (inventory + host stats): a single WebSocket for
 * the whole app, connected at login. Replaces list polling (15s)
 * and host polling (5s); automatic HTTP fallback if the socket drops.
 * Views subscribe on mount (subscriptions forgotten on each navigation).
 */

type VmsCb = () => void;
type HostCb = (h: HostStats) => void;

const vmsSubs = new Set<VmsCb>();
const hostSubs = new Set<HostCb>();
let ws: WebSocket | null = null;
let started = false;
let fails = 0;
let httpFallback = false;
let retryTimer: number | null = null;

/** Inventory push → repaint the current view (list, dashboard). */
export function onLiveVms(cb: VmsCb): () => void {
  vmsSubs.add(cb);
  ensureFallback();
  return () => {
    vmsSubs.delete(cb);
  };
}

/** Host stats push → dashboard. */
export function onLiveHost(cb: HostCb): () => void {
  hostSubs.add(cb);
  ensureFallback();
  return () => {
    hostSubs.delete(cb);
  };
}

/** Forgotten on each navigation (the socket itself survives). */
export function clearLiveSubs(): void {
  vmsSubs.clear();
  hostSubs.clear();
}

function emitVms(): void {
  vmsSubs.forEach((cb) => {
    try {
      cb();
    } catch {
      /* view gone meanwhile */
    }
  });
}

function emitHost(h: HostStats): void {
  hostSubs.forEach((cb) => {
    try {
      cb(h);
    } catch {
      /* view gone meanwhile */
    }
  });
}

async function vmsTick(): Promise<void> {
  try {
    await fetchVMs();
    emitVms();
  } catch {
    /* retry on next tick */
  }
}

async function hostTick(): Promise<void> {
  try {
    emitHost((await api("/api/host/stats")) as HostStats);
  } catch {
    /* retry on next tick */
  }
}

function ensureFallback(): void {
  if (!httpFallback || !started) return;
  startListTimer(() => void vmsTick());
  if (hostSubs.size) startHostTimer(() => void hostTick());
}

function enterFallback(): void {
  if (httpFallback) return;
  httpFallback = true;
  ensureFallback();
}

function laterRetry(): void {
  if (retryTimer !== null) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = null;
    if (started) void wsOnce();
  }, 15000);
}

async function wsOnce(): Promise<void> {
  if (!started || ws) return;
  if (document.hidden) return;
  try {
    const tk = (await api("/api/live-ticket", { method: "POST" })) as { path: string };
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    const sock = new WebSocket(proto + location.host + tk.path);
    ws = sock;
    sock.onmessage = (ev: MessageEvent) => {
      try {
        const d = JSON.parse(String(ev.data)) as {
          type?: string;
          vms?: VM[];
          pending?: PendingVm[];
          host?: HostStats;
        };
        if (d && d.type === "vms" && Array.isArray(d.vms)) {
          setVmCache(d.vms);
          setPendingCache(Array.isArray(d.pending) ? d.pending : []);
          setCtCache(containersOf(d));
          fails = 0;
          if (httpFallback) {
            httpFallback = false;
            stopListTimer();
            stopHostTimer();
          }
          emitVms();
        } else if (d && d.type === "host" && d.host) {
          emitHost(d.host);
        }
      } catch {
        /* frame ignored */
      }
    };
    const down = () => {
      if (ws === sock) ws = null;
      if (!started) return;
      fails++;
      if (fails >= 2) enterFallback();
      laterRetry();
    };
    sock.onclose = down;
    sock.onerror = () => {
      try {
        sock.close();
      } catch {
        /* already closed */
      }
    };
  } catch {
    if (!started) return;
    fails++;
    if (fails >= 2) enterFallback();
    laterRetry();
  }
}

/** To wire once the app is entered (enterApp): survives navigations. */
export function startLive(): void {
  if (started) return;
  started = true;
  // Hidden tab: cut the socket (the server stops its loop),
  // fallback timers already stay silent on their own.
  document.addEventListener("visibilitychange", () => {
    if (!started) return;
    if (document.hidden) {
      try {
        ws?.close();
      } catch {
        /* already closed */
      }
    } else {
      void wsOnce();
    }
  });
  void wsOnce();
}
