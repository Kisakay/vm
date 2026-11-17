/**
 * Tiny signals (no dependency, ~150 lines).
 *
 *   const n = signal(1);
 *   const double = computed(() => n() * 2);
 *   effect(() => label.textContent = String(double()));   // re-runs on change
 *   n.set(2);                                               // label → "4"
 *   batch(() => { a.set(1); b.set(2); });                   // effects run once
 *
 * Ownership: an effect created while another effect runs belongs to it and
 * is disposed when the parent re-runs (so rebuilding a list inside an
 * effect never leaks the bindings of the old items). Otherwise effects
 * created while a Scope is current (view mount, `scope.run(…)`) are
 * disposed with that scope. `scope.run()` inside an effect starts a fresh
 * ownership root (long-lived children such as rack rows).
 */
import { currentScope, setOwnerSwap } from "./scope.js";

export interface ReadSignal<T> {
  (): T;
  /** Read without subscribing the running effect. */
  peek(): T;
}

export interface Signal<T> extends ReadSignal<T> {
  set(v: T): void;
  update(fn: (v: T) => T): void;
}

interface Source {
  observers: Set<Computation>;
}

class Computation {
  sources = new Set<Source>();
  /** Effects created while this one ran: disposed before it re-runs. */
  children: Array<() => void> = [];
  cleanup: (() => void) | void = undefined;
  disposed = false;
  constructor(public fn: () => void | (() => void)) {}

  disposeChildren(): void {
    const list = this.children;
    this.children = [];
    for (const d of list) d();
  }

  run(): void {
    if (this.disposed) return;
    this.unlink();
    this.disposeChildren();
    if (typeof this.cleanup === "function") {
      const c = this.cleanup;
      this.cleanup = undefined;
      c();
    }
    const prev = observer;
    const prevOwner = owner;
    observer = this;
    owner = this;
    try {
      this.cleanup = this.fn();
    } finally {
      observer = prev;
      owner = prevOwner;
    }
  }

  unlink(): void {
    for (const s of this.sources) s.observers.delete(this);
    this.sources.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unlink();
    this.disposeChildren();
    if (typeof this.cleanup === "function") this.cleanup();
    this.cleanup = undefined;
  }
}

let observer: Computation | null = null;
/** Effect currently running (owner of effects created now), untouched by untrack(). */
let owner: Computation | null = null;
setOwnerSwap((o) => {
  const p = owner;
  owner = o as Computation | null;
  return p;
});
let batchDepth = 0;
const queue = new Set<Computation>();

function track(src: Source): void {
  if (!observer) return;
  src.observers.add(observer);
  observer.sources.add(src);
}

function notify(src: Source): void {
  for (const o of [...src.observers]) queue.add(o);
  if (batchDepth === 0) flush();
}

let flushing = false;
function flush(): void {
  if (flushing) return;
  flushing = true;
  try {
    let guard = 0;
    while (queue.size) {
      if (++guard > 10000) throw new Error("signal: effect loop");
      const next = queue.values().next().value as Computation;
      queue.delete(next);
      next.run();
    }
  } finally {
    flushing = false;
  }
}

export function signal<T>(initial: T, equals: (a: T, b: T) => boolean = Object.is): Signal<T> {
  let value = initial;
  const src: Source = { observers: new Set() };
  const read = (() => {
    track(src);
    return value;
  }) as Signal<T>;
  read.peek = () => value;
  read.set = (v: T) => {
    if (equals(value, v)) return;
    value = v;
    notify(src);
  };
  read.update = (fn) => read.set(fn(value));
  return read;
}

/** Runs `fn` now and again whenever a signal it read changes. Returns dispose. */
export function effect(fn: () => void | (() => void)): () => void {
  const parent = owner;
  const c = new Computation(fn);
  const dispose = () => c.dispose();
  // Ownership: nested in a running effect → disposed when it re-runs;
  // otherwise attached to the current Scope (view, tab, row…).
  if (parent) parent.children.push(dispose);
  else currentScope()?.add(dispose);
  c.run();
  return dispose;
}

/** Derived value, recomputed eagerly when a dependency changes. */
export function computed<T>(fn: () => T, equals: (a: T, b: T) => boolean = Object.is): ReadSignal<T> {
  let s: Signal<T> | null = null;
  effect(() => {
    const v = fn();
    if (s) s.set(v);
    else s = signal(v, equals);
  });
  const out = (() => (s as Signal<T>)()) as ReadSignal<T>;
  out.peek = () => (s as Signal<T>).peek();
  return out;
}

/** Groups writes: dependent effects run once, after `fn`. */
export function batch<T>(fn: () => T): T {
  batchDepth++;
  try {
    return fn();
  } finally {
    batchDepth--;
    if (batchDepth === 0) flush();
  }
}

/** Reads signals inside `fn` without subscribing the current effect. */
export function untrack<T>(fn: () => T): T {
  const prev = observer;
  observer = null;
  try {
    return fn();
  } finally {
    observer = prev;
  }
}

/** A value or a getter (reactive props of `h()` and ui components). */
export type MaybeGetter<T> = T | (() => T);

export function read<T>(v: MaybeGetter<T>): T {
  return typeof v === "function" ? (v as () => T)() : v;
}
