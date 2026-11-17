import { test, expect } from "bun:test";
import { signal, computed, effect, batch, untrack } from "./signal.js";
import { Scope } from "./scope.js";

test("effect re-runs on change, not on equal writes", () => {
  const n = signal(1);
  const seen: number[] = [];
  const stop = effect(() => void seen.push(n()));
  n.set(2);
  n.set(2);
  n.set(3);
  stop();
  n.set(4);
  expect(seen).toEqual([1, 2, 3]);
});

test("computed derives and batch coalesces", () => {
  const a = signal(1);
  const b = signal(2);
  const sum = computed(() => a() + b());
  const seen: number[] = [];
  effect(() => void seen.push(sum()));
  batch(() => {
    a.set(10);
    b.set(20);
  });
  expect(sum()).toBe(30);
  expect(seen).toEqual([3, 30]);
});

test("untrack and peek do not subscribe", () => {
  const a = signal(1);
  let runs = 0;
  effect(() => {
    runs++;
    untrack(() => a());
    a.peek();
  });
  a.set(2);
  expect(runs).toBe(1);
});

test("effect cleanup runs before re-run and on dispose", () => {
  const a = signal(0);
  const log: string[] = [];
  const stop = effect(() => {
    const v = a();
    log.push("run" + v);
    return () => log.push("clean" + v);
  });
  a.set(1);
  stop();
  expect(log).toEqual(["run0", "clean0", "run1", "clean1"]);
});

test("nested effects are owned by their parent", () => {
  const outer = signal(0);
  const inner = signal(0);
  let innerRuns = 0;
  effect(() => {
    outer();
    effect(() => {
      inner();
      innerRuns++;
    });
  });
  outer.set(1); // old inner disposed, a new one created
  innerRuns = 0;
  inner.set(1);
  expect(innerRuns).toBe(1); // only one live inner effect
});

test("effects created in a scope die with it; scope.run inside an effect is a new root", () => {
  const s = new Scope();
  const a = signal(0);
  let runs = 0;
  s.run(() => effect(() => void (a(), runs++)));
  a.set(1);
  s.dispose();
  a.set(2);
  expect(runs).toBe(2);

  const row = new Scope();
  const trigger = signal(0);
  let rowRuns = 0;
  effect(() => {
    trigger();
    if (rowRuns === 0) row.run(() => effect(() => void (a(), rowRuns++)));
  });
  trigger.set(1); // parent re-runs: the row effect must survive
  a.set(3);
  expect(rowRuns).toBe(2);
  row.dispose();
});

test("scope: alive, abort signal, cleanups in reverse, children", () => {
  const s = new Scope();
  const c = s.child();
  const log: string[] = [];
  s.add(() => log.push("a"));
  s.add(() => log.push("b"));
  c.add(() => log.push("child"));
  const sig = s.signal;
  s.dispose();
  expect(log).toEqual(["child", "b", "a"]);
  expect(s.alive).toBe(false);
  expect(c.alive).toBe(false);
  expect(sig.aborted).toBe(true);
  s.add(() => log.push("late"));
  expect(log.at(-1)).toBe("late");
});
