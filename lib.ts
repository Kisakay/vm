// Pure (testable) parsers for virsh output. No side effects.
export interface NetStat { name: string; dev: string; rxBytes: number; txBytes: number; rxPkts: number; txPkts: number }
export interface BlockStat { name: string; dev: string; path: string; rdBytes: number; wrBytes: number }
export interface DomStats {
  cpuTimeNs: number; vcpus: number;
  memCurrentKib: number; memMaxKib: number;
  net: NetStat[]; block: BlockStat[];
}

const num = (v: string | undefined): number => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

// parse `virsh domstats --cpu-total --balloon --vcpu --interface --block`
export function parseDomstats(out: string): DomStats {
  const kv: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*([A-Za-z0-9_.-]+)=(\S+)\s*$/);
    if (m) kv[m[1]] = m[2];
  }
  const nets: Record<string, NetStat> = {};
  const blocks: Record<string, BlockStat> = {};
  for (const [k, v] of Object.entries(kv)) {
    let m = k.match(/^(net\.\d+)\.(rx\.bytes|tx\.bytes|rx\.pkts|tx\.pkts|name)$/);
    if (m) {
      const n = (nets[m[1]] ??= { name: m[1], dev: "", rxBytes: 0, txBytes: 0, rxPkts: 0, txPkts: 0 });
      if (m[2] === "rx.bytes") n.rxBytes = num(v);
      else if (m[2] === "tx.bytes") n.txBytes = num(v);
      else if (m[2] === "rx.pkts") n.rxPkts = num(v);
      else if (m[2] === "tx.pkts") n.txPkts = num(v);
      else if (v && n.dev === "") n.dev = v;
      continue;
    }
    m = k.match(/^(block\.\d+)\.(rd\.bytes|wr\.bytes|name|path)$/);
    if (m) {
      const b = (blocks[m[1]] ??= { name: m[1], dev: "", path: "", rdBytes: 0, wrBytes: 0 });
      if (m[2] === "rd.bytes") b.rdBytes = num(v);
      else if (m[2] === "wr.bytes") b.wrBytes = num(v);
      else if (m[2] === "name" && b.dev === "") b.dev = v;
      else if (m[2] === "path") b.path = v;
    }
  }
  for (const n of Object.values(nets)) if (!n.dev) n.dev = n.name;
  for (const b of Object.values(blocks)) if (!b.dev) b.dev = b.name;
  return {
    cpuTimeNs: num(kv["cpu.time"]),
    vcpus: num(kv["vcpu.current"]) || num(kv["vcpu.maximum"]) || 1,
    memCurrentKib: num(kv["balloon.current"]),
    memMaxKib: num(kv["balloon.maximum"]),
    net: Object.values(nets),
    block: Object.values(blocks),
  };
}

// parse `virsh dommemstat` / `virsh nodememstats` ("key value" or "key: value")
export function parseDommemstat(out: string): Record<string, number> {
  const m: Record<string, number> = {};
  for (const line of out.split("\n")) {
    const mm = line.match(/^\s*([a-z_]+)\s*:?\s*(\d+)/);
    if (mm) m[mm[1]] = Number(mm[2]);
  }
  return m;
}

const UNIT_B: Record<string, number> = {
  B: 1, KB: 1000, MB: 1000 ** 2, GB: 1000 ** 3, TB: 1000 ** 4,
  KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4,
  K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4,
};
export function sizeToBytes(n: number, unit: string): number {
  return Math.round(n * (UNIT_B[unit.toUpperCase()] ?? 1));
}

export interface PoolUsage { capacity: number; allocation: number; available: number }
// parse `virsh pool-info` (Capacity: 456.23 GiB …)
export function parsePoolInfo(out: string): PoolUsage | null {
  const kv: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*([A-Za-z]+)\s*:\s*([\d.]+)\s*([A-Za-z]+)?\s*$/);
    if (m) kv[m[1].toLowerCase()] = m[2] + " " + (m[3] ?? "B");
  }
  if (!kv.capacity) return null;
  const b = (s: string) => { const [n, u] = s.split(" "); return sizeToBytes(Number(n), u); };
  return { capacity: b(kv.capacity), allocation: b(kv.allocation ?? "0 B"), available: b(kv.available ?? "0 B") };
}

export interface QemuImgInfo { virtualBytes: number; diskBytes: number }
// parse `qemu-img info` ("virtual size: 40 GiB (42949672960 bytes)" + "disk size: 2.1 GiB").
export function parseQemuImgInfo(out: string): QemuImgInfo | null {
  const vm = out.match(/virtual size:\s*[\d.]+\s*[A-Za-z]+\s*\((\d+)\s*bytes\)/);
  if (!vm) return null;
  const dm = out.match(/disk size:\s*([\d.]+)\s*([A-Za-z]+)/);
  return {
    virtualBytes: Number(vm[1]),
    diskBytes: dm ? sizeToBytes(Number(dm[1]), dm[2]) : 0,
  };
}

export interface IfaceCounters { name: string; rx: number; tx: number }
// parse `virsh pool-list --all` (header + rules ignored).
export interface PoolEntry { name: string; state: string; autostart: string }
export function parsePoolList(out: string): PoolEntry[] {
  const rows: PoolEntry[] = [];
  for (const line of out.split("\n")) {
    const t = line.trim();
    if (!t || /^name\b/i.test(t) || /^-+$/.test(t)) continue;
    const f = t.split(/\s+/);
    if (f.length < 2 || !/^[A-Za-z0-9._-]+$/.test(f[0])) continue;
    rows.push({ name: f[0], state: f[1] ?? "", autostart: f[2] ?? "" });
  }
  return rows;
}
// parse /proc/net/dev (rx_bytes = field 1, tx_bytes = field 9 after ':')
export function parseProcNetDev(out: string): IfaceCounters[] {
  const rows: IfaceCounters[] = [];
  for (const line of out.split("\n")) {
    const ci = line.indexOf(":");
    if (ci === -1) continue;
    const name = line.slice(0, ci).trim();
    const f = line.slice(ci + 1).trim().split(/\s+/);
    if (!/^[a-zA-Z0-9_.-]+$/.test(name) || f.length < 9) continue;
    const rx = Number(f[0]), tx = Number(f[8]);
    if (!Number.isFinite(rx) || !Number.isFinite(tx)) continue;
    rows.push({ name, rx, tx });
  }
  return rows;
}

export interface OsInfo { family: "windows" | "linux" | "other"; label: string }

// OS detection from `virsh dumpxml` (+ name as fallback).
// virt-install writes the detected os-variant into libosinfo metadata.
export function detectOS(xml: string, name: string): OsInfo {
  const low = (xml + "\n" + name).toLowerCase();
  const meta = xml.match(/libosinfo:os[^>]*id="([^"]+)"/)?.[1]?.toLowerCase() ?? "";
  const desc = (xml.match(/<description>([\s\S]*?)<\/description>/)?.[1] ?? "").toLowerCase();
  const hay = meta + " " + desc + " " + low;
  if (/microsoft|win1[01]|win11|windows|win2k|win-/.test(hay)) {
    const v = hay.match(/windows\s?(11|10|8\.1|8|7|xp|server\s?\d*)/)?.[0] ?? "Windows";
    return { family: "windows", label: v.replace(/\s+/g, " ").trim().replace(/^./, (c) => c.toUpperCase()) };
  }
  const distro: Array<[RegExp, string]> = [
    [/ubuntu/, "Ubuntu"], [/debian/, "Debian"], [/fedora/, "Fedora"],
    [/rhel|red hat|centos|rocky|alma/, "RHEL"], [/arch/, "Arch"], [/nixos/, "NixOS"],
    [/opensuse|sles/, "openSUSE"], [/gentoo/, "Gentoo"], [/alpine/, "Alpine"],
    [/freebsd/, "FreeBSD"], [/macos|darwin/, "macOS"],
  ];
  for (const [re, label] of distro) if (re.test(hay)) return { family: "linux", label };
  if (/linux/.test(hay)) return { family: "linux", label: "Linux" };
  return { family: "other", label: "Other" };
}

export interface Graphics { type: string; port: number; listen: string; passwd: boolean };

// <graphics type='vnc' port='5901' autoport='yes' listen='0.0.0.0'>
// possible passwd='xxx' (inherited from an imported XML or set outside the panel): the panel
// uses passwordless VNC (security = ephemeral token + TLS + login).
export function parseGraphics(xml: string): Graphics | null {
  const g = xml.match(/<graphics\s+([^>]*?)\/?>/);
  if (!g) return null;
  const attr = (n: string) => g[1].match(new RegExp(n + "='([^']*)'"))?.[1] ?? g[1].match(new RegExp(n + '="([^"]*)"'))?.[1] ?? "";
  const pw = attr("passwd");
  return { type: attr("type") || "?", port: Number(attr("port")) || 0, listen: attr("listen") || "", passwd: pw.length > 0 };
}

/** Remove passwd='…' from <graphics> tags in libvirt XML (passwordless import). */
export function stripGraphicsPasswd(xml: string): { xml: string; stripped: boolean } {
  let stripped = false;
  const out = xml.replace(/<graphics\b([^>]*?)>/g, (tag) => {
    if (!/\spasswd=(["']).*?\1/.test(tag)) return tag;
    stripped = true;
    return tag.replace(/\s+passwd=(["']).*?\1/, "");
  });
  return { xml: out, stripped };
}

export interface DiskDev { type: string; device: string; target: string; source: string }

// parse `virsh domblklist --details` (header + rows)
export function parseDomblklist(out: string): DiskDev[] {
  const rows: DiskDev[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S.*?)\s*$/);
    if (!m) continue;
    if (/^type$/i.test(m[1]) || /^-+$/.test(m[1])) continue;
    rows.push({ type: m[1], device: m[2], target: m[3], source: m[4] });
  }
  return rows;
}

export interface IsoFile { path: string; size: number }

export interface IsoDistro { slug: string; label: string; version: string }

// Guess the distro from an ISO filename (gallery).
export function detectIsoDistro(filename: string): IsoDistro | null {
  const low = filename.toLowerCase();
  const ver = (re: RegExp): string => {
    const m = low.match(re);
    return m ? (m[1] || "").replace(/[-_]/g, ".") : "";
  };
  const rules: Array<{ re: RegExp; slug: string; label: string; vre: RegExp }> = [
    { re: /debian/, slug: "debian", label: "Debian", vre: /debian[-_ ]?(\d+[\.\d]*)/ },
    { re: /ubuntu/, slug: "ubuntu", label: "Ubuntu", vre: /ubuntu[-_ ]?(\d+[\.\d]*)/ },
    { re: /rocky/, slug: "rockylinux", label: "Rocky Linux", vre: /rocky[-_ ]?(\d+[\.\d]*)/ },
    { re: /alma/, slug: "almalinux", label: "AlmaLinux", vre: /alma(?:linux)?[-_ ]?(\d+[\.\d]*)/ },
    { re: /fedora/, slug: "fedora", label: "Fedora", vre: /fedora[-_ ]?(?:server[-_ ]?)?(\d+)/ },
    { re: /archlinux|arch-/, slug: "archlinux", label: "Arch Linux", vre: /(\d{4}\.\d{2}(?:\.\d+)?)/ },
    { re: /centos|centos-stream/, slug: "centos", label: "CentOS", vre: /centos(?:-stream)?[-_ ]?(\d+)/ },
    { re: /nixos/, slug: "nixos", label: "NixOS", vre: /nixos[-_ ]?(\d+[\.\d]*)/ },
    { re: /win(?:dows)?[-_ ]?(11|10|8\.1|8|7|xp|2025|2022|2019|2016)/, slug: "windows", label: "Windows", vre: /win(?:dows)?[-_ ]?(11|10|8\.1|8|7|xp|2025|2022|2019|2016)/ },
    { re: /windows|win10|win11|win7|win8/, slug: "windows", label: "Windows", vre: /(11|10|8\.1|8|7)/ },
  ];
  for (const r of rules) {
    if (r.re.test(low)) {
      const v = ver(r.vre);
      return { slug: r.slug, label: v ? `${r.label} ${v}` : r.label, version: v };
    }
  }
  return null;
}

/** cloud-init seed images (`<uuid>-seed.iso`): internal, never shown in the ISO library. */
export function isSeedIso(path: string): boolean {
  const base = (path.split("/").pop() ?? path).toLowerCase();
  return base.endsWith("-seed.iso");
}

// parse `ls -l --block-size=1` (regular .iso files, names with spaces OK,
// day/month order varies by locale).
export function parseLsL(out: string, dir: string): IsoFile[] {
  const rows: IsoFile[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^([bcdlsp-])[rwxst-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\S+\s+[\d:]+\s+(.+)$/);
    if (!m || m[1] !== "-") continue;
    if (!m[3].toLowerCase().endsWith(".iso")) continue;
    rows.push({ path: dir + "/" + m[3], size: Number(m[2]) });
  }
  return rows;
}

export interface Snapshot { name: string; created: string; state: string }

// parse `virsh snapshot-list` (table Name / Creation Time / State)
export function parseSnapshotList(out: string): Snapshot[] {
  const rows: Snapshot[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\S+)\s+(.+?)\s+(\S+)\s*$/);
    if (!m) continue;
    if (/^name$/i.test(m[1]) || /^-+$/.test(m[1])) continue;
    rows.push({ name: m[1], created: m[2], state: m[3] });
  }
  return rows;
}

// Safe ISO filename (basename, .iso, no shell characters).
export function sanitizeIsoName(input: string): string {
  const name = (input.split(/[\\/]/).pop() ?? "").trim();
  if (!name.toLowerCase().endsWith(".iso")) throw new Error("file must have .iso extension");
  if (name.length > 128 || name.length <= 4) throw new Error("invalid filename");
  if (name.startsWith("-") || name.startsWith(".")) throw new Error("invalid filename");
  if (!/^[A-Za-z0-9._+() @-]+$/.test(name)) throw new Error("invalid name (a-z, 0-9, spaces, . _ + ( ) @ -)");
  return name;
}

export interface VirtNet { name: string; state: string; autostart: boolean; persistent: boolean }

// parse `virsh net-list --all` (Name / State / Autostart / Persistent)
export function parseNetList(out: string): VirtNet[] {
  const rows: VirtNet[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s*$/);
    if (!m || /^name$/i.test(m[1]) || /^-+$/.test(m[1])) continue;
    rows.push({ name: m[1], state: m[2], autostart: /^(y|yes|true|1)$/i.test(m[3]), persistent: /^(y|yes|true|1)$/i.test(m[4]) });
  }
  return rows;
}

// Domain name from libvirt XML (<name>…</name>).
export function extractXmlName(xml: string): string | null {
  const m = xml.match(/<name>\s*([^<>\s]+)\s*<\/name>/);
  return m ? m[1] : null;
}

export interface ScheduleEntry { id: string; action: string; at: string; days: number[]; enabled: boolean; keep?: number }

// Entries due at the current minute (simple HH:MM format + days 0-6, no cron).
// Actions: start|shutdown|reboot (+ scheduled snapshot|backup, keep = retention).
export const SCHED_ACTIONS = ["start", "shutdown", "reboot", "snapshot", "backup"];
export function scheduleDue(entries: ScheduleEntry[], now: Date): ScheduleEntry[] {
  const hh = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
  const dow = now.getDay();
  return entries.filter(
    (e) => e.enabled !== false && e.at === hh && Array.isArray(e.days) && e.days.includes(dow) && SCHED_ACTIONS.includes(e.action)
  );
}

// ---------- TOTP RFC 6238 (SHA-1, 30s, no dependencies) ----------
export function b32decode(s: string): Uint8Array {
  const t = s.trim().replace(/\s+/g, "");
  if (!/^[A-Z2-7]+={0,6}$/i.test(t)) throw new Error("invalid base32 secret");
  const ALPH = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const ch of t.toUpperCase().replace(/=+$/, "")) {
    acc = (acc << 5) | ALPH.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return new Uint8Array(out);
}

async function hmacSha1(key: Uint8Array, msg: Uint8Array): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key as unknown as BufferSource, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, msg as unknown as BufferSource));
}

export async function totpVerify(secret: string, code: string, nowMs: number = Date.now(), window = 1): Promise<boolean> {
  if (!/^\d{6,8}$/.test(code.trim())) return false;
  const key = b32decode(secret);
  const digits = code.trim().length;
  for (let w = -window; w <= window; w++) {
    const counter = Math.floor(nowMs / 1000 / 30) + w;
    const msg = new Uint8Array(8);
    let c = counter;
    for (let i = 7; i >= 0; i--) {
      msg[i] = c & 0xff;
      c = Math.floor(c / 256);
    }
    const h = await hmacSha1(key, msg);
    const o = h[h.length - 1] & 0x0f;
    const v = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
    if (String(v % 10 ** digits).padStart(digits, "0") === code.trim()) return true;
  }
  return false;
}

export function newTotpSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  const ALPH = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let acc = 0;
  let out = "";
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPH[(acc >> bits) & 31];
    }
  }
  if (bits > 0) out += ALPH[(acc << (5 - bits)) & 31];
  return out;
}

// ---------- user accounts: pure helpers, tested in test.ts ----------

/** Plausible email (format only, no existence check). */
export function isValidEmail(email: string): boolean {
  if (typeof email !== "string" || email.length > 254) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

/** Password policy: returns null if OK, otherwise the rejection reason. */
export function passwordPolicy(pw: string): string | null {
  if (typeof pw !== "string" || pw.length < 12) return "12 characters minimum";
  if (pw.length > 256) return "256 characters maximum";
  if (!/[a-z\u00e0-\u00ff]/.test(pw) || !/[A-Z\u00c0-\u00de]/.test(pw)) return "lowercase + uppercase required";
  if (!/[0-9]/.test(pw)) return "at least one digit required";
  return null;
}

/** Per-account TOTP enrollment URL (manual entry in the authenticator app). */
export function totpAccountUrl(email: string, secret: string): string {
  return `otpauth://totp/kisavm:${encodeURIComponent(email)}?secret=${secret}&issuer=kisavm&digits=6&period=30`;
}

// ---------- SSH public keys (serial proxy, tested in test.ts) ----------

export interface ParsedSshKey {
  type: string;
  b64: string;
  fingerprint: string;
}

const SSH_KEY_TYPES = new Set([
  "ssh-ed25519",
  "ssh-rsa",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

/** OpenSSH fingerprint (SHA256:unpadded-base64) of the raw key bytes. */
export async function sshFingerprintBytes(raw: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", raw as unknown as ArrayBuffer);
  let bin = "";
  for (const b of new Uint8Array(digest)) bin += String.fromCharCode(b);
  return "SHA256:" + btoa(bin).replace(/=+$/, "");
}

function sshFingerprintBytesSync(raw: Uint8Array): string {
  // crypto.subtle is async: sync fallback via pure-JS hashing is off-limits -
  // use Bun.hash or node:crypto depending on the env. Here a minimal sync
  // version: uses the embedded hash below (JS SHA-256, slow but
  // keys < 1KB, called off the hot path).
  return "SHA256:" + sha256base64(raw).replace(/=+$/, "");
}

// Compact synchronous SHA-256 (public domain, ~60 lines) - avoids importing
// node:crypto in lib.ts (pure, testable everywhere).
function sha256base64(data: Uint8Array): string {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const bitLen = data.length * 8;
  const paddedLen = (((data.length + 8) >> 6) + 1) << 6;
  const m = new Uint8Array(paddedLen);
  m.set(data);
  m[data.length] = 0x80;
  const dv = new DataView(m.buffer);
  dv.setUint32(paddedLen - 4, bitLen >>> 0);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000));
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, hh = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) | 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + hh) | 0;
  }
  const out = new Uint8Array(32);
  const od = new DataView(out.buffer);
  od.setUint32(0, h0); od.setUint32(4, h1); od.setUint32(8, h2); od.setUint32(12, h3);
  od.setUint32(16, h4); od.setUint32(20, h5); od.setUint32(24, h6); od.setUint32(28, h7);
  let bin = "";
  for (const b of out) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Parse + validate an OpenSSH public key line (`type base64 [comment]`). Throws if invalid. */
export function parseSshPubkey(input: string): ParsedSshKey {
  const line = (input ?? "").trim().split("\n")[0]?.trim() ?? "";
  if (!line || line.startsWith("#")) throw new Error("empty SSH key");
  const parts = line.split(/\s+/);
  if (parts.length < 2) throw new Error("expected format: `<type> <base64> [comment]`");
  const [type, b64] = parts;
  if (!SSH_KEY_TYPES.has(type)) throw new Error("unsupported key type (ed25519/rsa/ecdsa/sk*)");
  if (b64.length < 20 || b64.length > 4096 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
    throw new Error("invalid base64 key");
  }
  let raw: Uint8Array;
  try {
    const bin = atob(b64);
    raw = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) raw[i] = bin.charCodeAt(i);
  } catch {
    throw new Error("invalid base64 key");
  }
  if (raw.length < 12 || raw.length > 2048) throw new Error("inconsistent key size");
  return { type, b64, fingerprint: sshFingerprintBytesSync(raw) };
}

/** Profile name (first/last): 1–64 chars after trim. Returns null if OK, otherwise the reason. */
export function validateProfileName(v: string): string | null {
  const s = (v ?? "").trim();
  if (!s) return "required";
  if (s.length > 64) return "64 characters maximum";
  // Angle brackets & co: rendering escapes anyway (esc()), but control
  // characters and line breaks are rejected (single-line fields).
  if (/[\x00-\x1f\x7f]/.test(s)) return "control characters not allowed";
  return null;
}

/** Image type by magic bytes (png/jpeg/webp). Null if unknown - SVG rejected (XSS). */
export function avatarKindFromBytes(b: Uint8Array): "png" | "jpeg" | "webp" | null {
  if (!b || b.length < 12) return null;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp";
  return null;
}

// ---------- cloud-init (creation method:"cloud", SSH-only) ----------

/** Catalog of official base images (pool cache, outside quota). */
export interface CloudImage {
  id: string;
  label: string;
  url: string;
  sumsUrl: string;
  sumsAlgo: "sha256" | "sha512";
  /** Volume name in the pool (deterministic, one per distro). */
  vol: string;
}
export const CLOUD_IMAGES: Record<string, CloudImage> = {
  "debian-13": {
    id: "debian-13",
    label: "Debian 13",
    url: "https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2",
    sumsUrl: "https://cloud.debian.org/images/cloud/trixie/latest/SHA512SUMS",
    sumsAlgo: "sha512",
    vol: "base-debian13.qcow2",
  },
  "ubuntu-24.04": {
    id: "ubuntu-24.04",
    label: "Ubuntu 24.04 LTS",
    url: "https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img",
    sumsUrl: "https://cloud-images.ubuntu.com/noble/current/SHA256SUMS",
    sumsAlgo: "sha256",
    vol: "base-ubuntu24.04.qcow2",
  },
};

/** Strict RFC 1123 hostname (lowercase, 1–63, no leading/trailing hyphen). */
export const CLOUD_HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
/** Safe Linux username for cloud-init. */
export const CLOUD_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;
/** Forbidden users (root, role-like, or collision with the image default user). */
export const CLOUD_RESERVED_USERS = ["root", "admin", "administrator", "toor", "debian", "ubuntu"];

/** Double-quoted YAML scalar (throws on control characters). */
export function yamlScalar(s: string): string {
  if (/[\x00-\x1f\x7f]/.test(s)) throw new Error("control characters not allowed in YAML");
  return '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
}

export interface CloudUserDataOpts {
  hostname: string;
  username: string;
  /** Raw OpenSSH public keys (already validated by parseSshPubkey). */
  sshKeys: string[];
  sudo: boolean;
  /** Shadow hash ($2b$, $6$…) of the console password. Null = locked account ("!"). */
  passwordHash?: string | null;
}

/** Structured #cloud-config user-data (never blind concatenation). */
export function buildCloudUserData(o: CloudUserDataOpts): string {
  if (!CLOUD_HOSTNAME_RE.test(o.hostname)) throw new Error("invalid hostname");
  if (!CLOUD_USER_RE.test(o.username) || CLOUD_RESERVED_USERS.includes(o.username)) {
    throw new Error("invalid or reserved username");
  }
  if ((!o.sshKeys.length && !o.passwordHash) || o.sshKeys.length > 10) throw new Error("1 to 10 SSH keys required (or console password)");
  const keys = o.sshKeys.map((k) => "      - " + yamlScalar(k)).join("\n");
  return (
    "#cloud-config\n" +
    "hostname: " + yamlScalar(o.hostname) + "\n" +
    "manage_etc_hosts: true\n" +
    "users:\n" +
    "  - name: " + yamlScalar(o.username) + "\n" +
    (o.sudo ? "    sudo: ALL=(ALL) NOPASSWD:ALL\n" : "") +
    "    shell: /bin/bash\n" +
    // Serial/TTY console password (never plaintext here: caller-provided hash).
    // "!" = locked, SSH-only. SSH stays keys-only in all
    // cases (ssh_pwauth: false): the password is only for local use (TTY/su).
    // lock_passwd MUST be false when a hash is provided (cloud-init default:
    // true = locked account, the password would never work).
    "    lock_passwd: " + (o.passwordHash ? "false" : "true") + "\n" +
    "    passwd: " + yamlScalar(o.passwordHash || "!") + "\n" +
    "    ssh_authorized_keys:\n" +
    keys + "\n" +
    "ssh_pwauth: false\n" +
    "packages: [qemu-guest-agent]\n" +
    "growpart:\n" +
    "  mode: auto\n" +
    '  devices: ["/"]\n' +
    // Serial console from boot: grub (menu + kernel) on ttyS0 from the NEXT
    // boot (update-grub), immediate getty. Without this, first boot is silent if
    // the image does not configure serial itself.
    "write_files:\n" +
    "  - path: /etc/default/grub.d/99-panel-serial.cfg\n" +
    "    owner: root:root\n" +
    "    permissions: \"0644\"\n" +
    "    content: |\n" +
    "      GRUB_CMDLINE_LINUX_DEFAULT=\"console=tty1 console=ttyS0,115200\"\n" +
    "      GRUB_TERMINAL=\"console serial\"\n" +
    "      GRUB_SERIAL_COMMAND=\"serial --speed=115200 --unit=0 --word=8 --parity=no --stop=1\"\n" +
    "runcmd:\n" +
    "  - [systemctl, enable, --now, serial-getty@ttyS0.service]\n" +
    "  - [update-grub]\n"
  );
}

/** NoCloud meta-data: instance-id = libvirt uuid (always fresh). */
export function buildCloudMetaData(uuid: string, hostname: string): string {
  if (!CLOUD_HOSTNAME_RE.test(hostname)) throw new Error("invalid hostname");
  return "instance-id: " + yamlScalar(uuid) + "\nlocal-hostname: " + yamlScalar(hostname) + "\n";
}

/** NoCloud network-config: DHCP IPv4 on the NIC (predictable en* names),
 *  without blocking boot. Without this file, Debian/Ubuntu images
 *  configure NO interface (no implicit DHCP). */
export function buildCloudNetworkConfig(): string {
  return (
    "# Guest network (NoCloud)\n" +
    "version: 2\n" +
    "ethernets:\n" +
    "  main:\n" +
    "    match:\n" +
    '      name: "en*"\n' +
    "    dhcp4: true\n" +
    "    dhcp6: false\n" +
    "    optional: true\n"
  );
}

/** Directory path of a pool from `virsh pool-dumpxml` (dir/fs pools). Null if not found. */
export function parseHvPoolPath(xml: string): string | null {
  const m = xml.match(/<target>\s*<path>([^<]+)<\/path>/);
  return m ? m[1].trim() : null;
}

/** Extract a `SHA256SUMS`-style `<hash>  <file>` line for a given filename. */
export function parseSumsLine(sumsText: string, filename: string): string | null {
  for (const line of sumsText.split("\n")) {
    const m = line.match(/^([0-9a-fA-F]{64,128})\s+\*?(.+)$/);
    if (m && m[2].trim().split("/").pop() === filename) return m[1].toLowerCase();
  }
  return null;
}

export type ClientDevice = "phone" | "tablet" | "laptop" | "desktop" | "server" | "unknown";

export interface ClientInfo {
  browser: string;
  os: string;
  device: ClientDevice;
  lang: string;
}

/** Non-browser agents (scripts/API): server icon, no useful OS. */
const SERVER_AGENTS = [/curl\//i, /\bwget\//i, /python-requests/i, /go-http-client/i, /undici\//i, /^node\//i, /^bun\//i, /^deno\//i];

/** Summarize a User-Agent + Accept-Language into bounded labels (sessions). Pure, tested. */
export function parseClient(ua: string, acceptLang: string): ClientInfo {
  const u = (ua || "").slice(0, 512);
  let lang = "?";
  const lm = /^\s*([A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})?)/.exec(acceptLang || "");
  if (lm) lang = lm[1];
  if (!u) return { browser: "?", os: "?", device: "unknown", lang };
  if (SERVER_AGENTS.some((re) => re.test(u))) {
    const m = /^([A-Za-z][A-Za-z0-9+_.-]*)(?:\/(\S+))?/.exec(u.trim());
    return { browser: m ? m[1] + (m[2] ? " " + m[2].split(".").slice(0, 2).join(".") : "") : "?", os: "?", device: "server", lang };
  }
  const isIPhone = /iPhone/i.test(u) || /iPod/i.test(u);
  const isIPad = /iPad/i.test(u);
  const isAndroid = /Android/i.test(u);
  const isMobile = /Mobile/i.test(u) || /IEMobile|Windows Phone/i.test(u);
  let device: ClientDevice;
  if (isIPhone || (isAndroid && isMobile) || (/Windows Phone/i.test(u))) device = "phone";
  else if (isIPad || (isAndroid && !isMobile) || /Tablet|PlayBook/i.test(u) || (/Macintosh/i.test(u) && isMobile)) device = "tablet";
  // macOS → laptop by heuristic (no distinct MacBook/iMac signal in the UA).
  else if (/Macintosh/i.test(u) || /CrOS/i.test(u)) device = "laptop";
  else if (/Windows NT/i.test(u) || /Linux|X11/i.test(u)) device = "desktop";
  else device = "unknown";
  let browser = "?";
  let m: RegExpMatchArray | null;
  if ((m = /EdgA?iOS?\/([\d.]+)/.exec(u)) || (m = /Edg\/([\d.]+)/.exec(u))) browser = "Edge " + m[1].split(".")[0];
  else if (/OPR\/([\d.]+)/.exec(u) || /\bOpera\//.exec(u)) browser = "Opera";
  else if ((m = /SamsungBrowser\/([\d.]+)/.exec(u))) browser = "Samsung " + m[1].split(".")[0];
  else if ((m = /CriOS\/([\d.]+)/.exec(u))) browser = "Chrome " + m[1].split(".")[0];
  else if ((m = /FxiOS\/([\d.]+)/.exec(u))) browser = "Firefox " + m[1].split(".")[0];
  else if (!/Chrome\/|Chromium\//.test(u) && (m = /Version\/([\d.]+).*Safari\//.exec(u))) browser = "Safari " + m[1].split(".")[0];
  else if ((m = /Firefox\/([\d.]+)/.exec(u))) browser = "Firefox " + m[1].split(".")[0];
  else if ((m = /(?:Chrome|Chromium)\/([\d.]+)/.exec(u))) browser = "Chrome " + m[1].split(".")[0];
  else if ((m = /^([A-Za-z][A-Za-z0-9+_.-]*)(?:\/(\S+))?/.exec(u.trim()))) browser = m[1] + (m[2] ? " " + m[2].split(".").slice(0, 2).join(".") : "");
  let os = "?";
  if (isIPhone) os = "iOS";
  else if (isIPad) os = "iPadOS";
  else if (isAndroid) os = "Android";
  else if (/Windows NT/i.test(u)) os = "Windows";
  else if (/Macintosh|Mac OS X/i.test(u)) os = "macOS";
  else if (/CrOS/i.test(u)) os = "ChromeOS";
  else if (/Linux|X11/i.test(u)) os = "Linux";
  return { browser, os, device, lang };
}

/** Local date YYYY-MM-DD (lexicographically safe comparisons). */
export function todayStr(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

/** Optional expiry: "" → null, otherwise valid non-past YYYY-MM-DD (throws otherwise). */
export function parseExpiryDate(s: string, today = todayStr()): string | null {
  const t = (s || "").trim();
  if (!t) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) throw new Error("invalid date (YYYY-MM-DD)");
  const [y, m, d] = t.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) {
    throw new Error("nonexistent date");
  }
  if (t < today) throw new Error("date already passed");
  return t;
}

/** True if expiry is reached (date comparison, not time). */
export function isExpired(expiresAt: string | null, today = todayStr()): boolean {
  return !!expiresAt && expiresAt <= today;
}

/** VM description: trim + 280 chars max (throws otherwise). */
export function checkVmDescription(s: string): string {
  const t = (s || "").trim();
  if (t.length > 280) throw new Error("description: 280 characters maximum");
  if (/[\x00-\x08\x0b\x0c\x0d\x0e-\x1f\x7f]/.test(t)) throw new Error("description: control characters not allowed");
  return t;
}
