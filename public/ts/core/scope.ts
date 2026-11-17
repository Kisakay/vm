/**
 * Cleanup scopes. Every view (and every long-lived piece of UI) owns a
 * Scope: timers, global listeners, sockets, effects and in-flight requests
 * are registered on it and disposed together when the view goes away.
 *
 *   const scope = new Scope();
 *   scope.on(window, "resize", relayout);
 *   scope.every(5000, poll);
 *   const j = await api("/api/vms", { signal: scope.signal });
 *   if (!scope.alive) return;           // stale response: never paint
 *   scope.dispose();                    // everything above is undone
 *
 * Pure (no DOM access at import time) so it runs under `bun test`.
 */

type Cleanup = () => void;

let current: Scope | null = null;

/** Set by signal.ts: swaps the owning effect (a scope run resets it). */
let swapOwner: (o: unknown) => unknown = () => null;
export function setOwnerSwap(fn: (o: unknown) => unknown): void {
  swapOwner = fn;
}

/** Scope that effects / reactive bindings created right now attach to. */
export function currentScope(): Scope | null {
  return current;
}

export class Scope {
  private cleanups: Cleanup[] = [];
  private children = new Set<Scope>();
  private ctrl: AbortController | null = null;
  private dead = false;
  readonly parent: Scope | null;

  constructor(parent: Scope | null = null) {
    this.parent = parent;
    parent?.children.add(this);
  }

  /** False once disposed: check it after every `await`. */
  get alive(): boolean {
    return !this.dead;
  }

  /** Aborted on dispose: pass it to `fetch` / `api()` to cancel stale requests. */
  get signal(): AbortSignal {
    if (!this.ctrl) {
      this.ctrl = new AbortController();
      if (this.dead) this.ctrl.abort();
    }
    return this.ctrl.signal;
  }

  /** Registers a cleanup (runs immediately when the scope is already dead). */
  add(fn: Cleanup): void {
    if (this.dead) {
      safe(fn);
      return;
    }
    this.cleanups.push(fn);
  }

  /** Child scope, disposed with this one (or earlier, on its own). */
  child(): Scope {
    return new Scope(this);
  }

  /** Runs `fn` with this scope as the current one (effects created inside attach here). */
  run<T>(fn: () => T): T {
    const prev = current;
    current = this;
    const prevOwner = swapOwner(null);
    try {
      return fn();
    } finally {
      current = prev;
      swapOwner(prevOwner);
    }
  }

  /** addEventListener, removed on dispose. */
  on<K extends keyof WindowEventMap>(target: Window, type: K, fn: (e: WindowEventMap[K]) => void, opts?: AddEventListenerOptions): void;
  on<K extends keyof DocumentEventMap>(target: Document, type: K, fn: (e: DocumentEventMap[K]) => void, opts?: AddEventListenerOptions): void;
  on(target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void;
  on(target: EventTarget, type: string, fn: (e: Event) => void, opts?: AddEventListenerOptions): void {
    target.addEventListener(type, fn, opts);
    this.add(() => target.removeEventListener(type, fn, opts));
  }

  /** setInterval, cleared on dispose. */
  every(ms: number, fn: () => void): void {
    const id = setInterval(fn, ms);
    this.add(() => clearInterval(id));
  }

  /** setTimeout, cleared on dispose. */
  after(ms: number, fn: () => void): void {
    const id = setTimeout(fn, ms);
    this.add(() => clearTimeout(id));
  }

  dispose(): void {
    if (this.dead) return;
    this.dead = true;
    for (const c of [...this.children]) c.dispose();
    this.children.clear();
    this.ctrl?.abort();
    const list = this.cleanups;
    this.cleanups = [];
    for (let i = list.length - 1; i >= 0; i--) safe(list[i]);
    this.parent?.children.delete(this);
  }
}

function safe(fn: Cleanup): void {
  try {
    fn();
  } catch (e) {
    console.error(e);
  }
}
