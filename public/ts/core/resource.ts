/**
 * Data loading bound to a view scope.
 *
 *   const snaps = resource(ctx.scope, (signal) => api<{ snapshots: Snapshot[] }>(url, { signal }));
 *   effect(() => { if (snaps.loading()) …; else if (snaps.error()) …; else render(snaps.data()!) });
 *   await snaps.reload();            // after a mutation
 *   ctx.scope.every(10_000, () => void snaps.reload({ quiet: true }));   // polling
 *
 * - Requests are aborted when the scope is disposed (stale responses never
 *   land) and when a newer reload starts (last call wins).
 * - `quiet` reloads keep the current data on screen (no skeleton flash);
 *   a failed quiet reload keeps the data and sets `error`.
 */
import { signal, batch, type ReadSignal } from "./signal.js";
import { isStale, errorText } from "./api.js";
import type { Scope } from "./scope.js";

export interface Resource<T> {
  data: ReadSignal<T | undefined>;
  error: ReadSignal<string | null>;
  /** True while the first load (or a non-quiet reload) runs. */
  loading: ReadSignal<boolean>;
  reload(opts?: { quiet?: boolean }): Promise<void>;
  /** Local update after a mutation (optimistic UI). */
  mutate(fn: (cur: T | undefined) => T): void;
}

export function resource<T>(scope: Scope, fetcher: (signal: AbortSignal) => Promise<T>, opts: { lazy?: boolean } = {}): Resource<T> {
  const data = signal<T | undefined>(undefined);
  const error = signal<string | null>(null);
  const loading = signal(!opts.lazy);
  let ctrl: AbortController | null = null;

  async function reload(o: { quiet?: boolean } = {}): Promise<void> {
    if (!scope.alive) return;
    ctrl?.abort();
    const mine = new AbortController();
    ctrl = mine;
    const onDispose = () => mine.abort();
    scope.signal.addEventListener("abort", onDispose);
    if (!o.quiet) loading.set(true);
    try {
      const v = await fetcher(mine.signal);
      if (mine.signal.aborted || !scope.alive) return;
      batch(() => {
        data.set(v);
        error.set(null);
        loading.set(false);
      });
    } catch (e) {
      if (isStale(e) || mine.signal.aborted || !scope.alive) return;
      batch(() => {
        error.set(errorText(e));
        loading.set(false);
      });
    } finally {
      scope.signal.removeEventListener("abort", onDispose);
    }
  }

  if (!opts.lazy) void reload();
  return { data, error, loading, reload, mutate: (fn) => data.set(fn(data.peek())) };
}
