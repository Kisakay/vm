// exec.ts - virsh/SSH execution (commands, quoting, paths).
import type { HV } from "./types.js";
import { curHV } from "./hv.js";
import { REMOTE_ISO_DIRS, SSH_KEY_FILE, SSH_STRICT, SSH_KNOWN_HOSTS_FILE, LIBVIRT_KNOWN_HOSTS_VERIFY } from "./config.js";
import { dirname } from "node:path";

export async function remoteWritableIsoDir(hv: HV = curHV()): Promise<{ ok: boolean; dir?: string; error?: string }> {
  for (const d of REMOTE_ISO_DIRS) {
    const mk = await sshRun(["mkdir", "-p", d], hv);
    if (mk.code !== 0) continue;
    const w = await sshRun(["test", "-w", d], hv);
    if (w.code === 0) return { ok: true, dir: d };
  }
  const tried = REMOTE_ISO_DIRS.join(", ") || "(none configured)";
  const user = (hv.ssh.split("@")[0] || "user").trim() || "user";
  return {
    ok: false,
    error:
      `no writable ISO directory on the hypervisor (tried: ${tried}). ` +
      `On the hypervisor, as root: mkdir -p /var/lib/libvirt/isos && chown ${user}:libvirtd /var/lib/libvirt/isos && chmod 775 /var/lib/libvirt/isos`,
  };
}
// ---------- helpers virsh ----------
export async function run(cmd: string[]): Promise<{ code: number; out: string; err: string }> {
  try {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out: out.trim(), err: err.trim() };
  } catch (e: any) {
    return { code: 127, out: "", err: e?.message ?? String(e) };
  }
}
export function sshDir(): string {
  return dirname(SSH_KEY_FILE || "/var/lib/vm-manager/ssh/id_hv");
}
/** Node SSH private key: historic `id_hv` for legacy, `hv-<id>` otherwise. */
export function hvKeyFile(hv: HV): string {
  if (!hv.remote) return "";
  if (hv.id === "legacy" || !SSH_KEY_FILE) return SSH_KEY_FILE;
  return sshDir() + "/hv-" + hv.id;
}
export function effectiveUri(hv: HV = curHV()): string {
  if (!hv.remote) return "";
  const params: string[] = [];
  const kf = hvKeyFile(hv);
  if (kf) params.push(`keyfile=${kf}`);
  if (SSH_KNOWN_HOSTS_FILE) params.push(`known_hosts=${SSH_KNOWN_HOSTS_FILE}`);
  if (LIBVIRT_KNOWN_HOSTS_VERIFY === "ignore") params.push("known_hosts_verify=ignore");
  if (!params.length) return hv.uri;
  return hv.uri + (hv.uri.includes("?") ? "&" : "?") + params.join("&");
}

export function virshCmd(args: string[], hv: HV = curHV()): string[] {
  return hv.remote ? ["virsh", "-c", effectiveUri(hv), ...args] : ["virsh", ...args];
}

export function remoteHost(hv: HV = curHV()): string | null {
  if (!hv.remote) return null;
  const m = hv.uri.match(/@([^/:]+)/) ?? hv.uri.match(/:\/\/([^/:]+)/);
  return m ? m[1] : hv.uri;
}

// Concurrency limiter: parallel virsh bursts get rejected by the
// hypervisor's MaxStartups/fail2ban ("Connection reset by peer"). Used
// by listVMs (3xN processes without it).
export async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(n, items.length)) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await fn(items[k]);
    }
  });
  await Promise.all(workers);
  return out;
}

export function sshBase(hv: HV = curHV()): string[] {
  const a = ["ssh", "-o", "BatchMode=yes", "-o", `StrictHostKeyChecking=${SSH_STRICT}`, "-o", "ConnectTimeout=10"];
  const kf = hvKeyFile(hv);
  if (kf) a.push("-i", kf);
  if (SSH_KNOWN_HOSTS_FILE) a.push("-o", `UserKnownHostsFile=${SSH_KNOWN_HOSTS_FILE}`);
  return a;
}

// Command executed ON the remote hypervisor (ISO listing, debug…).
// Disk/VM operations go through libvirt (vol-create-as, virt-install --connect).
// Each argument is quoted for the remote shell (names with spaces OK).
export const sq = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
export async function sshRun(remoteCmd: string[], hv: HV = curHV()) {
  if (!hv.ssh) throw new Error("REMOTE_SSH not configured (required in remote mode)");
  return run([...sshBase(hv), hv.ssh, "--", ...remoteCmd.map(sq)]);
}
// Shell string executed as-is (redirections…). Only use with paths already quoted via sq().
export async function sshRaw(shell: string, hv: HV = curHV()) {
  if (!hv.ssh) throw new Error("REMOTE_SSH not configured (required in remote mode)");
  return run([...sshBase(hv), hv.ssh, shell]);
}

/** Node SSH host (from `user@host`, otherwise from the libvirt URI). */