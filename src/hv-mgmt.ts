// hv-mgmt.ts - Node management (DB, SSH config).
import type { HV } from "./types.js";
import { parseHVs, setHVs, HVS } from "./hv.js";
import { udb } from "./store.js";
import { run, sshDir, hvKeyFile } from "./exec.js";
import { listHypervisors, getHypervisor, getHypervisorByName, getMeta, setMeta, updateHypervisor, setHypervisorActive, newId } from "../users.js";
import { SSH_KNOWN_HOSTS_FILE, SSH_STRICT } from "./config.js";
import { mkdirSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";

export function hvHostOf(hv: { ssh: string; uri: string }): string {  const s = (hv.ssh.split("@").pop() ?? "").trim();
  if (s) return s;
  const m = hv.uri.match(/@([^/:]+)/) ?? hv.uri.match(/:\/\/([^/:]+)/);
  return m ? m[1] : "";
}

/** Active node? (1 by default: env without DB, unknown node). */
export function hvActive(h: HV): number {
  try {
    if (!udb()) return 1;
    const r = getHypervisor(h.id);
    return r ? r.active : 1;
  } catch {
    return 1;
  }
}

/** Non-destructive probe: fingerprint (keyscan) + virsh + ssh. Nothing is written. */
export function validateHvInput(b: any): { name: string; uri: string; ssh: string; pool: string } | string {
  const name = String(b?.name ?? "").trim();
  if (!name || !/^[a-zA-Z0-9._-]+$/.test(name) || name.length > 32) return "invalid node name (a-z, 0-9, _ - ., max 32)";
  const uri = String(b?.uri ?? "").trim();
  if (uri && !/^qemu(\+ssh|\+tcp)?(;.*)?:\/\//.test(uri) && !uri.startsWith("qemu:///")) {
    if (!uri.startsWith("qemu")) return "invalid libvirt URI (qemu:///… or qemu+ssh://…)";
  }
  const ssh = String(b?.ssh ?? "").trim();
  if (ssh && !/^[^@\s]+@[^@\s]+$/.test(ssh)) return "invalid ssh (user@host expected)";
  if (/\+ssh/.test(uri) && !ssh) return "ssh required with a qemu+ssh:// URI";
  const pool = String(b?.pool ?? "").trim() || "default";
  if (!/^[a-zA-Z0-9._-]+$/.test(pool)) return "invalid pool (a-z, 0-9, _ - .)";
  return { name, uri, ssh, pool };
}

/** Load nodes from the DB. Empty/missing → env/Nix config (fallback). */
export function loadHVsFromDb(): HV[] {
  try {
    if (!udb()) return [];
    // Active only: an inactive node (or an emptied row) must
    // never become the live HVS (2026-10-10 incident: emptied legacy → all
    // virsh went local, panel fully broken).
    const rows = listHypervisors().filter((r) => r.active);
    if (!rows.length) return [];
    return rows.map((r) => ({
      id: r.id, name: r.name, uri: r.uri, ssh: r.ssh,
      pool: r.pool || "default", remote: r.uri !== "",
    }));
  } catch {
    return [];
  }
}

/** One-time import of Nix/env config into the DB (zero regression),
 * plus auto-repair of the emptied legacy row (Nix is authoritative for
 * the default node; a voluntary deactivation keeps its URI and
 * is never touched here). */
export function importNixHVs(): void {
  try {
    if (!udb()) return;
    const cur = parseHVs();
    if (getMeta("hv_imported") !== "1") {
      for (const h of cur) {
        if (getHypervisorByName(h.name)) continue;
        try {
          needDbForImport(h);
        } catch {}
      }
      setMeta("hv_imported", "1");
    }
    const leg = cur.find((h) => h.id === "legacy");
    if (leg && (leg.uri || leg.ssh)) {
      const ex = getHypervisor("legacy");
      if (ex && (!ex.uri || !ex.ssh) && (ex.uri !== leg.uri || ex.ssh !== leg.ssh)) {
        try {
          updateHypervisor("legacy", { uri: leg.uri, ssh: leg.ssh, pool: leg.pool || ex.pool });
          console.error(`[hv] legacy row repaired from Nix (${leg.ssh || leg.uri})`);
        } catch {}
        // Reactivation if the host is already trusted (activation known_hosts).
        const host = hvHostOf(leg);
        if (host && SSH_KNOWN_HOSTS_FILE) {
          void (async () => {
            try {
              const f = await run(["ssh-keygen", "-F", host, "-f", SSH_KNOWN_HOSTS_FILE]);
              if (f.code === 0 && f.out.trim()) {
                setHypervisorActive("legacy", true);
                reloadHVs();
                console.error("[hv] legacy reactivated (host already trusted)");
              }
            } catch {}
          })();
        }
      }
    }
  } catch {}
}

export function needDbForImport(h: HV): void {
  const db = udb();
  if (!db) return;
  const id = h.id === "legacy" ? "legacy" : newId();
  db.query("INSERT INTO hypervisors(id, name, uri, ssh, pool, active, created_at) VALUES(?,?,?,?,?,?,?)").run(
    id, h.name, h.uri, h.ssh, h.pool, 1, Date.now()
  );
}

/** Reload HVS from the DB (called at boot and by /api/hypervisors/reload). */
export function reloadHVs(): HV[] {
  const fromDb = loadHVsFromDb();
  if (fromDb.length) {
    setHVs(fromDb);
    if (HVS.length > 1) console.error(`[hv] ${HVS.length} hypervisors (base): ${HVS.map((h) => h.name).join(", ")}`);
  } else {
    // Nix fallback: disabling the only node never cuts off the panel
    // (intended - to cut it off, stop the service).
    try {
      if (udb() && listHypervisors().length) {
        console.error("[hv] no active node in database; falling back to Nix config");
      }
    } catch {}
  }
  writeHvSshConfig();
  return HVS;
}

/** SSH multiplexing config for remote nodes (included via static Include, see Nix module). */
export function writeHvSshConfig(): void {
  try {
    const dir = sshDir() + "/config.d";
    mkdirSync(dir, { recursive: true });
    const lines = ["# generated by vm-manager (reload HV), do not edit"];
    for (const h of HVS) {
      if (!h.remote || !h.ssh) continue;
      const host = hvHostOf(h);
      if (!host) continue;
      lines.push(`Host ${host}`);
      lines.push(`  ControlMaster auto`);
      lines.push(`  ControlPath ${sshDir()}/cm-%r@%h-%p`);
      lines.push(`  ControlPersist 300`);
      lines.push(`  ConnectTimeout 10`);
      lines.push(`  BatchMode yes`);
      const kf = hvKeyFile(h);
      if (kf) lines.push(`  IdentityFile ${kf}`);
      if (SSH_KNOWN_HOSTS_FILE) lines.push(`  UserKnownHostsFile ${SSH_KNOWN_HOSTS_FILE}`);
      lines.push(`  StrictHostKeyChecking ${SSH_STRICT}`);
    }
    writeFileSync(dir + "/hv.conf", lines.join("\n") + "\n");
  } catch (e: any) {
    console.error("[hv] SSH config write failed: " + (e?.message ?? e));
  }
}

/** Purge ControlMaster sockets (stale connections after reload/deletion). */
export function purgeHvControlMasters(): void {
  try {
    for (const f of readdirSync(sshDir())) {
      if (f.startsWith("cm-")) {
        try { unlinkSync(sshDir() + "/" + f); } catch {}
      }
    }
  } catch {}
}
