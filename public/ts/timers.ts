/** Auto-refresh timers (injected callbacks → no dependencies). */

let listTimer: number | null = null;
let hostTimer: number | null = null;

export function startListTimer(cb: () => void): void {
  stopListTimer();
  listTimer = window.setInterval(() => {
    if (!document.hidden) cb();
  }, 15000);
}

export function stopListTimer(): void {
  if (listTimer !== null) {
    clearInterval(listTimer);
    listTimer = null;
  }
}

export function startHostTimer(cb: () => void): void {
  stopHostTimer();
  cb();
  hostTimer = window.setInterval(() => {
    if (!document.hidden) cb();
  }, 5000);
}

export function stopHostTimer(): void {
  if (hostTimer !== null) {
    clearInterval(hostTimer);
    hostTimer = null;
  }
}

export function stopAllTimers(): void {
  stopListTimer();
  stopHostTimer();
}
