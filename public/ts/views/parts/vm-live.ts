/**
 * Live side of the VM screen: the `/ws/stats` client (ticketed socket,
 * HTTP polling fallback, paused while the tab is hidden), the metric
 * series fed by it and by `/history`, and the tracker of server jobs
 * (backup, restore, revert, migration) polled through `/api/jobs/:id`.
 * Everything is bound to a Scope: leaving the view closes sockets, stops
 * timers and drops late responses.
 */
import { signal, batch, effect, untrack, type ReadSignal, type Signal } from "../../core/signal.js";
import type { Scope } from "../../core/scope.js";
import { api, isStale, ApiError } from "../../core/api.js";
import { backoffDelay } from "../../core/live.js";
import { getItem, setItem } from "../../core/storage.js";
import { parseJsonArray } from "../../core/format.js";
import type { Job, StatsSample } from "../../core/types.js";
import {
  countersOf,
  ratesBetween,
  pushPoint,
  rangeWindowMs,
  seriesFromHistory,
  emptySeries,
  liveJobs,
  jobsOf,
  type Counters,
  type HistPoint,
  type MetricSeries,
  type Range,
  type TrackedJob,
  type JobKind,
} from "./vm-model.js";

const vmPath = (name: string, sub = "") => "/api/vms/" + encodeURIComponent(name) + sub;

// ------------------------------------------------------------ stats link

export type LinkStatus = "connecting" | "live" | "polling" | "off";

/**
 * Streams stats samples of `name` until `scope` is disposed. Socket first
 * (`POST /stats-ticket` → `/ws/stats`); after two failures, or when the
 * ticket is refused (read-only accounts), HTTP `GET /stats` every 2 s.
 */
export function statsLink(scope: Scope, name: string, onSample: (s: StatsSample) => void, opts: { socket: boolean } = { socket: true }): ReadSignal<LinkStatus> {
  const status = signal<LinkStatus>("connecting");
  let ws: WebSocket | null = null;
  let fails = 0;
  let attempt = 0;
  let polling = false;
  let gen = 0;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const poll = async () => {
    if (!scope.alive || document.hidden) return;
    try {
      const s = await api<StatsSample>(vmPath(name, "/stats"), { signal: scope.signal });
      if (scope.alive && s && s.ok) onSample(s);
    } catch {
      /* next tick */
    }
  };
  const toPolling = () => {
    if (polling || !scope.alive) return;
    polling = true;
    status.set("polling");
    void poll();
    scope.every(2000, () => void poll());
  };
  const closeSocket = () => {
    gen++;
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
  };
  const schedule = () => {
    if (retry !== null) clearTimeout(retry);
    retry = setTimeout(() => {
      retry = null;
      void connect();
    }, backoffDelay(attempt++));
  };

  async function connect(): Promise<void> {
    if (!scope.alive || polling || ws || document.hidden) return;
    const my = ++gen;
    let path: string;
    try {
      path = (await api<{ path: string }>(vmPath(name, "/stats-ticket"), { method: "POST", signal: scope.signal })).path;
    } catch (e) {
      if (isStale(e) || !scope.alive) return;
      // 403 (read-only account) → straight to HTTP.
      if (e instanceof ApiError && e.status === 403) toPolling();
      else if (++fails >= 2) toPolling();
      else schedule();
      return;
    }
    if (my !== gen || !scope.alive) return;
    const sock = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + path);
    ws = sock;
    sock.onopen = () => {
      if (ws !== sock) return;
      fails = 0;
      attempt = 0;
      status.set("live");
    };
    sock.onmessage = (ev: MessageEvent) => {
      if (ws !== sock) return;
      try {
        const d = JSON.parse(String(ev.data)) as StatsSample;
        if (d && d.ok) onSample(d);
      } catch {
        /* malformed frame */
      }
    };
    sock.onclose = () => {
      if (ws !== sock) return;
      ws = null;
      if (!scope.alive || document.hidden) return;
      status.set("connecting");
      if (++fails >= 2) toPolling();
      else schedule();
    };
    sock.onerror = () => {
      try {
        sock.close();
      } catch {
        /* closed */
      }
    };
  }

  scope.on(document, "visibilitychange", () => {
    if (polling) return;
    if (document.hidden) closeSocket();
    else {
      attempt = 0;
      void connect();
    }
  });
  scope.add(() => {
    if (retry !== null) clearTimeout(retry);
    closeSocket();
    status.set("off");
  });
  // Read-only accounts cannot get a ticket: straight to HTTP polling.
  if (opts.socket) void connect();
  else toPolling();
  return status;
}

// ----------------------------------------------------------------- metrics

export interface Latest {
  t: number;
  cpu: number | null;
  memMiB: number;
  memMaxMiB: number;
  vcpus: number;
  rx: number;
  tx: number;
  rd: number;
  wr: number;
}

export type HistoryState = "loading" | "ok" | "empty" | "off" | "error";

export interface Metrics {
  range: Signal<Range>;
  /** Bumped on every change of `series` (arrays are mutated in place). */
  version: ReadSignal<number>;
  series(): MetricSeries;
  latest: ReadSignal<Latest | null>;
  history: ReadSignal<HistoryState>;
  /** Number of stored points and time of the first one (range hint). */
  histInfo: ReadSignal<{ n: number; from: number | null }>;
  ingest(s: StatsSample): void;
  /** Resets the live baseline (VM stopped / started). */
  reset(): void;
}

/**
 * Metric series for one VM: `/history` prefill per range + live samples
 * (live range). Call synchronously inside the owning scope (it creates an
 * effect).
 */
export function createMetrics(scope: Scope, name: string): Metrics {
  const range = signal<Range>("live");
  const version = signal(0);
  const latest = signal<Latest | null>(null);
  const history = signal<HistoryState>("loading");
  const histInfo = signal<{ n: number; from: number | null }>({ n: 0, from: null });
  let series = emptySeries();
  let prev: Counters | null = null;
  let loadSeq = 0;

  const bump = () => version.set(version.peek() + 1);

  async function load(r: Range, quiet = false): Promise<void> {
    const my = ++loadSeq;
    if (!quiet) history.set("loading");
    try {
      const j = await api<{ points: HistPoint[] }>(vmPath(name, "/history?range=" + r), { signal: scope.signal });
      if (my !== loadSeq || !scope.alive) return;
      const pts = (j.points || []).filter((p) => p && Number.isFinite(p.t));
      const fresh = seriesFromHistory(pts, rangeWindowMs(r));
      // Live: keep the samples received while the request ran.
      if (r === "live") for (const k of Object.keys(series) as Array<keyof MetricSeries>) for (const p of series[k]) pushPoint(fresh[k], p.t, p.v, rangeWindowMs(r));
      series = fresh;
      batch(() => {
        history.set(pts.length ? "ok" : "empty");
        histInfo.set({ n: pts.length, from: pts.length ? pts[0].t : null });
        bump();
      });
    } catch (e) {
      if (isStale(e) || my !== loadSeq || !scope.alive) return;
      // 404 = history disabled on the server (empty STATS_DB_FILE).
      if (r !== "live") series = emptySeries();
      batch(() => {
        history.set(e instanceof ApiError && e.status === 404 ? "off" : "error");
        bump();
      });
    }
  }

  // History on mount and on every range change (the live baseline stays).
  let first = true;
  effect(() => {
    const r = range();
    untrack(() => {
      if (!first) {
        series = emptySeries();
        bump();
      }
      first = false;
      void load(r);
    });
  });
  const metrics: Metrics = {
    range,
    version,
    series: () => series,
    latest,
    history,
    histInfo,
    ingest(s) {
      const cur = countersOf(s);
      const st = s.stats;
      const r = ratesBetween(prev, cur, st.vcpus);
      prev = cur;
      // Used RAM, never the allocation (balloon.current read 10/10 GiB forever).
      const memMiB = Math.round((st.memUsedKib ?? st.memCurrentKib ?? 0) / 1024);
      const memMaxMiB = Math.round((st.memMaxKib || 0) / 1024);
      // A counter reset (guest reboot) keeps the last reading rather than flickering to "—".
      const l: Latest = { t: s.t, cpu: r ? (r.cpu ?? latest.peek()?.cpu ?? null) : null, memMiB, memMaxMiB, vcpus: st.vcpus || 0, rx: r?.rx ?? 0, tx: r?.tx ?? 0, rd: r?.rd ?? 0, wr: r?.wr ?? 0 };
      batch(() => {
        latest.set(l);
        if (range.peek() === "live" && r) {
          const w = rangeWindowMs("live");
          if (r.cpu !== null) pushPoint(series.cpu, s.t, r.cpu, w);
          pushPoint(series.mem, s.t, memMiB, w);
          pushPoint(series.rx, s.t, r.rx, w);
          pushPoint(series.tx, s.t, r.tx, w);
          pushPoint(series.rd, s.t, r.rd, w);
          pushPoint(series.wr, s.t, r.wr, w);
          bump();
        }
      });
    },
    reset() {
      prev = null;
      latest.set(null);
    },
  };
  // Long ranges: refresh the stored history every minute.
  scope.every(60_000, () => {
    if (range.peek() !== "live" && !document.hidden) void load(range.peek(), true);
  });
  return metrics;
}

// -------------------------------------------------------------------- jobs

const JOBS_KEY = "vm_jobs";

function readJobs(): TrackedJob[] {
  return liveJobs(parseJsonArray<unknown>(getItem(JOBS_KEY, "session")), Date.now());
}

function writeJobs(list: TrackedJob[]): void {
  setItem(JOBS_KEY, list.length ? JSON.stringify(list) : null, "session");
}

export interface JobTracker {
  /** Jobs of this VM still running (started from this tab). */
  list: ReadSignal<TrackedJob[]>;
  /** Wall clock, ticking every second while a job runs (elapsed time). */
  now: ReadSignal<number>;
  track(kind: JobKind, id: string, target: string): void;
}

/**
 * Polls `/api/jobs/:id` for the jobs of one VM. Jobs are remembered in
 * sessionStorage, so leaving and coming back resumes the progress line.
 */
export function jobTracker(scope: Scope, hv: string, vm: string, onDone: (j: TrackedJob, job: Job | null) => void): JobTracker {
  const list = signal<TrackedJob[]>(jobsOf(readJobs(), hv, vm));
  const now = signal(Date.now());
  let polling = false;

  const drop = (id: string) => {
    writeJobs(readJobs().filter((j) => j.id !== id));
    list.set(list.peek().filter((j) => j.id !== id));
  };

  const tick = async () => {
    if (polling || !list.peek().length) return;
    polling = true;
    try {
      for (const j of list.peek()) {
        let job: Job | null = null;
        try {
          job = (await api<{ job: Job }>("/api/jobs/" + encodeURIComponent(j.id), { signal: scope.signal })).job;
        } catch (e) {
          if (isStale(e) || !scope.alive) return;
          // Unknown job (server restarted, expired): forget it quietly.
          if (e instanceof ApiError && e.status === 404) {
            drop(j.id);
            onDone(j, null);
          }
          continue;
        }
        if (!scope.alive) return;
        if (job && job.done) {
          drop(j.id);
          onDone(j, job);
        }
      }
    } finally {
      polling = false;
    }
  };

  scope.every(1000, () => {
    if (list.peek().length) now.set(Date.now());
  });
  scope.every(2500, () => void tick());
  if (list.peek().length) void tick();

  return {
    list,
    now,
    track(kind, id, target) {
      const j: TrackedJob = { id, kind, hv, vm, target, started: Date.now() };
      writeJobs([...readJobs().filter((x) => x.id !== id), j]);
      batch(() => {
        list.set([...list.peek(), j]);
        now.set(Date.now());
      });
    },
  };
}
