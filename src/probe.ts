// probe.ts: Non-destructive node probe.
import { run } from "./exec.js";
import { SSH_KNOWN_HOSTS_FILE } from "./config.js";
import { existsSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { hvHostOf } from "./hv-mgmt.js";

export async function probeHv(uri: string, ssh: string, keyFile: string): Promise<{ fingerprint: string | null; virshOk: boolean; sshOk: boolean; trusted: boolean; error: string }> {
  let fingerprint: string | null = null;
  const host = hvHostOf({ ssh, uri });
  if (host) {
    const ks = await run(["ssh-keyscan", "-t", "ed25519", host]);
    const lines = (ks.out || "").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (ks.code === 0 && lines.length) {
      const tmp = tmpdir() + "/hvfp-" + randomBytes(6).toString("hex");
      try {
        writeFileSync(tmp, lines.join("\n") + "\n");
        const lf = await run(["ssh-keygen", "-lf", tmp]);
        const m = (lf.out || "").match(/SHA256:\S+/);
        if (m) fingerprint = m[0];
      } catch {} finally {
        try { unlinkSync(tmp); } catch {}
      }
    }
  }
  let trusted = !uri; // local: nothing to verify
  if (SSH_KNOWN_HOSTS_FILE && host && existsSync(SSH_KNOWN_HOSTS_FILE)) {
    const f = await run(["ssh-keygen", "-F", host, "-f", SSH_KNOWN_HOSTS_FILE]);
    trusted = f.code === 0 && !!f.out.trim();
  }
  let virshOk = false;
  let error = "";
  if (!uri) {
    const v = await run(["virsh", "list", "--name"]);
    virshOk = v.code === 0;
    if (!virshOk) error = "no local libvirt (normal without daemon): enter a qemu+ssh://user@host/system URI";
  } else {
    const params: string[] = [];
    if (keyFile && existsSync(keyFile)) params.push(`keyfile=${keyFile}`);
    if (SSH_KNOWN_HOSTS_FILE) params.push(`known_hosts=${SSH_KNOWN_HOSTS_FILE}`);
    // Connectivity probe: the fingerprint is verified separately (explicit trust).
    params.push("known_hosts_verify=ignore");
    const v = await run(["virsh", "-c", uri + (uri.includes("?") ? "&" : "?") + params.join("&"), "list", "--name"]);
    virshOk = v.code === 0;
    if (!virshOk) error = v.err || "virsh unreachable";
  }
  let sshOk = true;
  if (ssh) {
    const s = await run([
      "ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8",
      "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null",
      ...((keyFile && existsSync(keyFile)) ? ["-i", keyFile] : []),
      ssh, "--", "echo", "ok",
    ]);
    sshOk = s.code === 0 && s.out.trim() === "ok";
    if (!sshOk && !error) error = s.err || "ssh unreachable";
  }
  return { fingerprint, virshOk, sshOk, trusted, error };
}