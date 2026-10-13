// ws.ts: Tickets + WebSocket loops (serial, stats, live).
import type { Role } from "./types.js";
import { hvByName, defaultHv, hvStore } from "./hv.js";
import type { HV } from "./types.js";
import { run, virshCmd, sq } from "./exec.js";
import { parseDomstats, parseDommemstat } from "../lib.js";
import { vmsPayload } from "./vms.js";
import { getHostStats } from "./host.js";
import { sessDelHash, sessions } from "./sessions.js";
import { udb } from "./store.js";
import { deleteExpiredSessions } from "../users.js";

export const consoleTokens = new Map<string, { host: string; port: number; expires: number }>();
export const statTickets = new Map<string, { name: string; hv: string; expires: number }>();
export const serialTickets = new Map<string, { name: string; hv: string; expires: number }>();
/** Ephemeral tickets of the global live channel (inventory + host stats). */
export const liveTickets = new Map<string, { role: Role; userId?: string; hv: string; expires: number }>();
setInterval(() => {
  const now = Date.now();
  for (const [t, s] of consoleTokens) if (s.expires < now) consoleTokens.delete(t);
  for (const [t, s] of statTickets) if (s.expires < now) statTickets.delete(t);
  for (const [t, s] of serialTickets) if (s.expires < now) serialTickets.delete(t);
  for (const [t, s] of liveTickets) if (s.expires < now) liveTickets.delete(t);
  for (const [t, s] of sessions) if (s.expires < now) sessDelHash(t);
  if (udb()) {
    try { deleteExpiredSessions(now); } catch {}
  }
}, 60_000);

export function serialDetach(proc: any): void {
  if (!proc) return;
  try {
    (proc.stdin as any)?.write("\x1d");
  } catch {}
  setTimeout(() => {
    try {
      proc.kill();
    } catch {}
  }, 500);
}

export async function startSerial(ws: any, name: string): Promise<void> {
  const hv: HV = hvByName(ws.data?.hvName) ?? defaultHv();
  const dec = new TextDecoder();
  let proc: any;
  // `virsh console` requires a controlling terminal: `script -qec` allocates a
  // PTY (stdin/stdout remain pipes on the Bun side). Without it: "Cannot run
  // interactive console without a controlling TTY".
  const cmd = virshCmd(["console", "--force", name], hv).map(sq).join(" ");
  try {
    proc = Bun.spawn(["script", "-qec", cmd, "/dev/null"], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e: any) {
    try { ws.send("\r\n[could not start virsh console: " + (e?.message ?? e) + "]\r\n"); } catch {}
    try { ws.close(); } catch {}
    return;
  }
  ws.data.serialProc = proc;
  let errText = "";
  (async () => {
    try {
      errText = await new Response(proc.stderr).text();
    } catch {}
  })();
  (async () => {
    try {
      for await (const chunk of proc.stdout) {
        try {
          ws.send(dec.decode(chunk as Uint8Array, { stream: true }));
        } catch {
          break;
        }
      }
    } catch {}
  })();
  const code = await proc.exited.catch(() => -1);
  try { ws.data.serialProc = null; } catch {}
  // Fast exit + stderr = the VM probably has no serial console.
  if (errText.trim()) {
    try { ws.send("\r\n[virsh console: " + errText.trim().split("\n").slice(0, 3).join(" | ") + "]\r\n"); } catch {}
  } else if (code !== 0) {
    try { ws.send("\r\n[console closed (exit " + code + "); Ctrl+] to detach]\r\n"); } catch {}
  }
  try { ws.close(); } catch {}
  // No kill here: close(ws) → serialDetach() handles it (clean detach).
}
export async function startStatLoop(ws: any) {  const name: string = ws.data.statName;
  const hv: HV = hvByName(ws.data.hvName) ?? defaultHv();
  let alive = true;
  ws.data.stopStat = () => { alive = false; };
  while (alive) {
    try {
      const [ds, mm] = await Promise.all([
        run(virshCmd(["domstats", name, "--cpu-total", "--balloon", "--vcpu", "--interface", "--block"], hv)),
        run(virshCmd(["dommemstat", name], hv)),
      ]);
      if (!alive) break;
      try {
        if (ds.code === 0) ws.send(JSON.stringify({ ok: true, t: Date.now(), stats: parseDomstats(ds.out), mem: parseDommemstat(mm.out) }));
        else ws.send(JSON.stringify({ ok: false, error: ds.err || "domstats failed" }));
      } catch { break; }
    } catch { break; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  try { ws.close(); } catch {}
}

/** Global live channel: host push / 5 s (admin), inventory / 10 s (filtered by role).
 *  The client subscribes at login; if it drops, HTTP fallback on the client. */
export async function startLiveLoop(ws: any) {
  const role = ws.data.liveRole as Role;
  const userId = ws.data.liveUserId as string | undefined;
  const hv: HV = hvByName(ws.data.liveHv) ?? defaultHv();
  let alive = true;
  ws.data.stopLive = () => { alive = false; };
  let n = 0;
  while (alive) {
    try {
      if (role === "admin") {
        try {
          const host = await hvStore.run(hv, () => getHostStats());
          if (!alive) break;
          ws.send(JSON.stringify({ type: "host", host }));
        } catch {
          if (!alive) break;
          try { ws.send(JSON.stringify({ type: "host", error: true })); } catch { break; }
        }
      }
      if (n % 2 === 0) {
        try {
          const payload = await hvStore.run(hv, () => vmsPayload(role, userId));
          if (!alive) break;
          ws.send(JSON.stringify({ type: "vms", ...payload }));
        } catch {
          if (!alive) break;
        }
      }
    } catch { break; }
    n++;
    await new Promise((r) => setTimeout(r, 5000));
  }
  try { ws.close(); } catch {}
}
