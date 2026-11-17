/**
 * Storage that never throws (private mode, disabled storage, SSR tests)
 * and signals persisted in localStorage.
 */
import { signal, type Signal } from "./signal.js";

function store(kind: "local" | "session"): Storage | null {
  try {
    return kind === "local" ? globalThis.localStorage ?? null : globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

export function getItem(key: string, kind: "local" | "session" = "local"): string | null {
  try {
    return store(kind)?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

export function setItem(key: string, value: string | null, kind: "local" | "session" = "local"): void {
  try {
    const s = store(kind);
    if (!s) return;
    if (value === null) s.removeItem(key);
    else s.setItem(key, value);
  } catch {
    /* storage unavailable: the value simply does not persist */
  }
}

/**
 * Signal mirrored to localStorage. `parse` validates what is read back
 * (return undefined to fall back to the default).
 */
export function persisted<T>(key: string, fallback: T, parse: (raw: string) => T | undefined, serialize: (v: T) => string = String): Signal<T> {
  const raw = getItem(key);
  const initial = raw === null ? fallback : (parse(raw) ?? fallback);
  const s = signal<T>(initial);
  const set = s.set;
  s.set = (v: T) => {
    set(v);
    setItem(key, serialize(v));
  };
  s.update = (fn) => s.set(fn(s.peek()));
  return s;
}

/** Parser for a string union: `persisted("k", "all", oneOf(["all", "vm", "ct"]))`. */
export function oneOf<T extends string>(values: readonly T[]): (raw: string) => T | undefined {
  return (raw) => (values as readonly string[]).includes(raw) ? (raw as T) : undefined;
}
