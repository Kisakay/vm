// Pure parsers (testable) for virsh output. No side effects.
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

// parse `virsh dommemstat` / `virsh nodememstats` ("key value" or "key : value")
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
// virt-install writes the detected os-variant in the libosinfo metadata.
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
// works with VNC without a password (security = ephemeral token + TLS + login).
export function parseGraphics(xml: string): Graphics | null {
  const g = xml.match(/<graphics\s+([^>]*?)\/?>/);
  if (!g) return null;
  const attr = (n: string) => g[1].match(new RegExp(n + "='([^']*)'"))?.[1] ?? g[1].match(new RegExp(n + '="([^"]*)"'))?.[1] ?? "";
  const pw = attr("passwd");
  return { type: attr("type") || "?", port: Number(attr("port")) || 0, listen: attr("listen") || "", passwd: pw.length > 0 };
}

/** Removes passwd='…' from the <graphics> tags of a libvirt XML (import without a password). */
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

// parse `virsh domblklist --details` (header + lines)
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

// Guesses the distro from an ISO file name (gallery).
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

// parse `ls -l --block-size=1` (regular .iso files, names with spaces OK,
// day/month order varies with the locale).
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

// Safe ISO file name (basename, .iso, no shell characters).
export function sanitizeIsoName(input: string): string {
  const name = (input.split(/[\\/]/).pop() ?? "").trim();
  if (!name.toLowerCase().endsWith(".iso")) throw new Error("the file must have the .iso extension");
  if (name.length > 128 || name.length <= 4) throw new Error("invalid file name");
  if (name.startsWith("-") || name.startsWith(".")) throw new Error("invalid file name");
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

// Domain name from a libvirt XML (<name>…</name>).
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

// ---------- TOTP RFC 6238 (SHA-1, 30 s, no dependency) ----------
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
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, msg));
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

/** Password policy: returns null if OK, otherwise the reason for refusal. */
export function passwordPolicy(pw: string): string | null {
  if (typeof pw !== "string" || pw.length < 12) return "12 characters minimum";
  if (pw.length > 256) return "256 characters maximum";
  if (!/[a-z\u00e0-\u00ff]/.test(pw) || !/[A-Z\u00c0-\u00de]/.test(pw)) return "lowercase + uppercase required";
  if (!/[0-9]/.test(pw)) return "at least one digit required";
  return null;
}

/** Per-account TOTP enrollment URL (manual entry in the authenticator app). */
export function totpAccountUrl(email: string, secret: string): string {
  return `otpauth://totp/vm-manager:${encodeURIComponent(email)}?secret=${secret}&issuer=vm-manager&digits=6&period=30`;
}
