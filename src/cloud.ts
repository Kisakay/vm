// cloud.ts - Cloud-init: validation, seeds, images.
import type { HV } from "./types.js";
import { run, sshRun, sshBase, sq } from "./exec.js";
import { bad } from "./respond.js";
import { CLOUD_IMAGES, CLOUD_HOSTNAME_RE, CLOUD_USER_RE, CLOUD_RESERVED_USERS, parseSshPubkey, parseSumsLine } from "../lib.js";
import { ISO_DIR } from "./config.js";
import { fetches } from "./jobs.js";
import { audit, notify } from "./audit.js";
import { remoteWritableIsoDir } from "./exec.js";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";

export interface CloudCreateOpts {
  distro: string;
  hostname: string;
  username: string;
  sshKeys: string[];
  sudo: boolean;
  /** Console password in PLAIN TEXT, transient (hashed before user-data, never logged). */
  password: string | null;
}

// Validate the `cloud` block of POST /api/vms (SSH-only: never a password).
// Same convention as checkOwner: fills out, returns a Response on error.
export function checkCloud(
  b: any,
  fallbackHostname: string,
  out: { opts: CloudCreateOpts | null }
): Response | null {
  out.opts = null;
  const cl = (b?.cloud ?? {}) as any;
  const distro = String(cl.distro ?? "").trim();
  if (!CLOUD_IMAGES[distro]) {
    return bad(`unknown distro (choices: ${Object.keys(CLOUD_IMAGES).join(", ")})`, 400);
  }
  const hostname = String(cl.hostname ?? fallbackHostname.trim().toLowerCase()).trim();
  if (!CLOUD_HOSTNAME_RE.test(hostname)) {
    return bad("invalid hostname (lowercase, digits, dashes, 1-63, no leading/trailing dash)", 400);
  }
  const username = String(cl.username ?? "").trim();
  if (!CLOUD_USER_RE.test(username) || CLOUD_RESERVED_USERS.includes(username)) {
    return bad("invalid or reserved username (a-z, _, 1-32; root/debian/ubuntu forbidden)", 400);
  }
  const rawKeys = Array.isArray(cl.sshKeys) ? cl.sshKeys : [];
  // Serial/TTY console password (optional, no complexity enforced:
  // just the bcrypt limit so verification stays exact). SSH stays
  // keys-only in all cases (ssh_pwauth: false): with neither key nor password,
  // no login is possible.
  const password = String(cl.password ?? "");
  if (password.length > 72) return bad("password: 72 chars max (bcrypt limit)", 400);
  if ((!rawKeys.length && !password) || rawKeys.length > 10) return bad("access required: 1-10 SSH keys and/or a password (serial console)", 400);
  const sshKeys: string[] = [];
  for (const k of rawKeys) {
    try {
      parseSshPubkey(String(k ?? ""));
      sshKeys.push(String(k).trim().split("\n")[0].trim());
    } catch (e: any) {
      return bad("invalid SSH key: " + (e?.message ?? e), 400);
    }
  }
  out.opts = { distro, hostname, username, sshKeys, sudo: cl.sudo !== false, password: password || null };
  return null;
}

/** Verify the checksum of a downloaded base image (best-effort: warn if sums are unreachable). */
export async function verifyCloudImage(id: string, imgId: string, path: string, hv: HV): Promise<void> {
  const job = fetches.get(id);
  const img = CLOUD_IMAGES[imgId];
  if (!job || !job.ok || !img) return;
  try {
    const sums = await fetchText(img.sumsUrl);
    const upstreamBase = img.url.split("?")[0].split("/").pop() ?? "";
    const want = sums ? parseSumsLine(sums, upstreamBase) : null;
    if (!want) {
      audit("cloud-fetch", img.vol, "checksum unavailable, accepted best-effort", undefined);
      return;
    }
    const got = await hashFile(path, img.sumsAlgo, hv, hv.remote);
    if (!got || got !== want) {
      if (hv.remote) await sshRun(["rm", "-f", path], hv);
      else await run(["rm", "-f", path]);
      job.done = true;
      job.ok = false;
      job.error = "checksum " + img.sumsAlgo + " mismatch (file deleted)";
      audit("cloud-fetch", img.vol, "failed: checksum mismatch", undefined);
      notify("iso.fetched", { file: img.vol, ok: false, error: job.error });
      return;
    }
    audit("cloud-fetch", img.vol, "checksum " + img.sumsAlgo + " ok", undefined);
  } catch (e: any) {
    audit("cloud-fetch", img.vol, "verification unavailable (best-effort): " + (e?.message ?? e), undefined);
  }
}

// Account routes WITHOUT prior auth (user login, invitation, reset): behind the
// same IP anti-bruteforce (fails + ban), called before isAuthorized().
export async function putFileRemote(hv: HV, remotePath: string, data: Uint8Array): Promise<{ ok: boolean; error?: string }> {
  const partP = remotePath + ".part";
  const mk = await sshRun(["mkdir", "-p", dirname(remotePath)], hv);
  if (mk.code !== 0) return { ok: false, error: "remote directory creation failed: " + (mk.err || ("exit " + mk.code)) };
  const proc = Bun.spawn([...sshBase(hv), hv.ssh, "cat > " + sq(partP)], { stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  const stdin = (proc as any).stdin;
  if (!stdin) return { ok: false, error: "ssh stdin unavailable" };
  try {
    await stdin.write(data);
    stdin.end();
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  }
  const [err, code] = await Promise.all([(new Response((proc as any).stderr).text()), (proc as any).exited]);
  if (code !== 0) {
    await sshRun(["rm", "-f", partP], hv);
    return { ok: false, error: "remote write failed: " + (err || ("exit " + code)) };
  }
  const mv = await sshRun(["mv", partP, remotePath], hv);
  if (mv.code !== 0) {
    await sshRun(["rm", "-f", partP], hv);
    return { ok: false, error: "remote finalize failed: " + mv.err };
  }
  return { ok: true };
}

/** Build the NoCloud seed (user-data/meta-data/network-config) and drop it on the hypervisor.
 * The seed STAYS attached to the VM (persistent cdrom, ~360 KB): deleting it
 * would break boot (QEMU requires the backing file). Returns its hv path. */
export async function buildAndUploadSeed(hv: HV, vmId: string, userData: string, metaData: string, networkConfig: string): Promise<{ ok: boolean; seedPath?: string; error?: string }> {
  const work = tmpdir() + "/vm-seed-" + randomBytes(6).toString("hex");
  try {
    mkdirSync(work, { recursive: true });
    writeFileSync(work + "/user-data", userData);
    writeFileSync(work + "/meta-data", metaData);
    writeFileSync(work + "/network-config", networkConfig);
    const localIso = work + "/seed.iso";
    const mk = await makeSeedIso(work, localIso);
    if (!mk.ok) return { ok: false, error: mk.error };
    if (hv.remote) {
      if (!hv.ssh) return { ok: false, error: "REMOTE_SSH not configured (required in remote mode)" };
      const wd = await remoteWritableIsoDir(hv);
      if (!wd.ok || !wd.dir) return { ok: false, error: wd.error ?? "no writable ISO directory" };
      const seedPath = wd.dir + "/" + vmId + "-seed.iso";
      const data = readFileSync(localIso);
      const put = await putFileRemote(hv, seedPath, data);
      if (!put.ok) return { ok: false, error: put.error };
      await sshRun(["chmod", "600", seedPath], hv);
      return { ok: true, seedPath };
    }
    const seedPath = ISO_DIR + "/" + vmId + "-seed.iso";
    mkdirSync(ISO_DIR, { recursive: true });
    const data = readFileSync(localIso);
    writeFileSync(seedPath, data);
    return { ok: true, seedPath };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? String(e) };
  } finally {
    try {
      await run(["rm", "-rf", work]);
    } catch {}
  }
}

export async function makeSeedIso(workDir: string, outIso: string): Promise<{ ok: boolean; error?: string }> {
  let lastErr = "no ISO tool available (mkisofs/genisoimage/xorrisofs)";
  for (const maker of [["mkisofs"], ["genisoimage"], ["xorrisofs", "-as", "mkisofs"]]) {
    const r = await run([...maker, "-o", outIso, "-volid", "cidata", "-joliet", "-rock", "-graft-points", "user-data=" + workDir + "/user-data", "meta-data=" + workDir + "/meta-data", "network-config=" + workDir + "/network-config"]);
    if (r.code === 0 && existsSync(outIso)) return { ok: true };
    lastErr = r.err || ("exit " + r.code);
  }
  return { ok: false, error: lastErr };
}

/** Small text GET (checksums), 60s timeout. Null on failure. */
export async function fetchText(url: string): Promise<string | null> {
  const r = await run(["curl", "-sSLf", "--max-time", "60", url]);
  return r.code === 0 ? r.out : null;
}

/** SHA of a local or remote file (`sha256sum`/`sha512sum`). Null on failure. */
export async function hashFile(path: string, algo: "sha256" | "sha512", hv: HV, remote: boolean): Promise<string | null> {
  const r = remote ? await sshRun([algo + "sum", path], hv) : await run([algo + "sum", path]);
  if (r.code !== 0) return null;
  const m = r.out.split(/\s+/)[0].trim().toLowerCase();
  return /^[0-9a-f]{64,128}$/.test(m) ? m : null;
}
