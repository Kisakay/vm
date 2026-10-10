// Fixtures → assertions on lib.ts. Run: bun run test.ts (exit != 0 on failure)
import { parseDomstats, parseDommemstat, detectOS, parseGraphics, parseDomblklist, parseLsL, parseSnapshotList, sanitizeIsoName, parsePoolInfo, parsePoolList, parseProcNetDev, parseNetList, extractXmlName, scheduleDue, totpVerify, newTotpSecret, detectIsoDistro, isValidEmail, passwordPolicy, totpAccountUrl, stripGraphicsPasswd, parseSshPubkey, validateProfileName, avatarKindFromBytes } from "./lib.ts";
import { inviteMail, resetMail } from "./smtp.ts";

let fails = 0;
function eq(got: unknown, want: unknown, label: string) {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a === b) console.log("ok  - " + label);
  else { console.log("FAIL- " + label + "\n  got:  " + a + "\n  want: " + b); fails++; }
}

const DOMSTATS = `Domain: 'win10'
  state.state=1
  state.reason=1
  cpu.time=123456789000
  cpu.user=100000000
  cpu.system=20000000
  balloon.current=4194304
  balloon.maximum=4194304
  balloon.swap_in=0
  vcpu.current=2
  vcpu.maximum=2
  net.count=1
  net.0.name=vnet3
  net.0.rx.bytes=104857600
  net.0.rx.pkts=80000
  net.0.tx.bytes=52428800
  net.0.tx.pkts=60000
  block.count=1
  block.0.name=vda
  block.0.rd.bytes=1073741824
  block.0.wr.bytes=2147483648
`;
const st = parseDomstats(DOMSTATS);
eq(st.cpuTimeNs, 123456789000, "cpu.time");
eq(st.vcpus, 2, "vcpus");
eq(st.memCurrentKib, 4194304, "balloon.current");
eq(st.memMaxKib, 4194304, "balloon.maximum");
eq(st.net, [{ name: "net.0", dev: "vnet3", rxBytes: 104857600, txBytes: 52428800, rxPkts: 80000, txPkts: 60000 }], "net");
eq(st.block, [{ name: "block.0", dev: "vda", path: "", rdBytes: 1073741824, wrBytes: 2147483648 }], "block");
eq(parseDomstats("Domain: 'x'\n  cpu.time=5\n"), { cpuTimeNs: 5, vcpus: 1, memCurrentKib: 0, memMaxKib: 0, net: [], block: [] }, "partial domstats");
eq(parseDomstats(""), { cpuTimeNs: 0, vcpus: 1, memCurrentKib: 0, memMaxKib: 0, net: [], block: [] }, "empty domstats");

eq(parseDommemstat("actual 4194304\nrss 3012345\nswap_in 0\n"), { actual: 4194304, rss: 3012345, swap_in: 0 }, "dommemstat");

const WIN_XML = `<domain><name>win10</name><os><type arch='x86_64'>hvm</type></os>
<metadata><libosinfo:libosinfo xmlns:libosinfo="x"><libosinfo:os id="http://microsoft.com/win/10"/></libosinfo:libosinfo></metadata>
<devices><graphics type='vnc' port='5901' autoport='yes' listen='0.0.0.0'/></devices></domain>`;
eq(detectOS(WIN_XML, "win10").family, "windows", "os windows via libosinfo");
eq(detectOS("<domain><name>srv</name></domain>", "debian12").family, "linux", "os via name");
eq(detectOS("<domain><name>x</name><description>Ubuntu 24.04 LTS</description></domain>", "x"), { family: "linux", label: "Ubuntu" }, "os via description");
eq(detectOS("<domain/>", "???"), { family: "other", label: "Other" }, "unknown os");

eq(parseGraphics(WIN_XML), { type: "vnc", port: 5901, listen: "0.0.0.0", passwd: false }, "graphics vnc");
eq(parseGraphics("<domain/>"), null, "no graphics");

eq(parseDomblklist("Type Device Target Source\n------------------------------------------------\nfile disk vda /var/lib/libvirt/images/win10.qcow2\nfile cdrom sda -\n"),
  [{ type: "file", device: "disk", target: "vda", source: "/var/lib/libvirt/images/win10.qcow2" },
   { type: "file", device: "cdrom", target: "sda", source: "-" }], "domblklist");
eq(parseDomblklist(""), [], "empty domblklist");

const LS = "total 8\n-rw-r--r-- 1 root root 4831838208 oct.  9 2025 win10.iso\n-rw-r--r-- 1 root root  2341234 oct.  9 12:00 debian netinst.iso\ndrwxr-xr-x 2 root root 4096 oct. 9 12:00 subdir\n-rw-r--r-- 1 root root 123 oct. 9 12:00 notes.txt\n-rw-r--r-- 1 root root 999999999 9 oct.  13:43 fr-locale.iso\n";
eq(parseLsL(LS, "/iso"),
  [{ path: "/iso/win10.iso", size: 4831838208 }, { path: "/iso/debian netinst.iso", size: 2341234 }, { path: "/iso/fr-locale.iso", size: 999999999 }], "ls -l iso");

const SNAPS = " Name                 Creation Time             State\n------------------------------------------------------------\n snap1                2026-10-09 12:00:00 +0200 shutoff\n snap2                2026-10-10 08:30:11 +0200 running\n";
eq(parseSnapshotList(SNAPS),
  [{ name: "snap1", created: "2026-10-09 12:00:00 +0200", state: "shutoff" },
   { name: "snap2", created: "2026-10-10 08:30:11 +0200", state: "running" }], "snapshot-list");
eq(parseSnapshotList(" Name Creation Time State\n------------------------------------------------------------\n"), [], "empty snapshot-list");

eq(parseDommemstat("total  :  15229132 KiB\nfree   :   8234567 KiB\n"), { total: 15229132, free: 8234567 }, "nodememstats colon");

eq(parsePoolInfo("Name:           default\nState:          running\nCapacity:       500 GiB\nAllocation:     100 GiB\nAvailable:      400 GiB\n"),
  { capacity: 536870912000, allocation: 107374182400, available: 429496729600 }, "pool-info");
eq(parsePoolInfo(""), null, "empty pool-info");

const NETDEV = "Inter-|   Receive                                                |  Transmit\n face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n  eth0: 104857600    80000    0    0    0     0          0         0  52428800    60000    0    0    0     0       0          0\n    lo: 1000 10 0 0 0 0 0 0 1000 10 0 0 0 0 0 0\n";
eq(parseProcNetDev(NETDEV),
  [{ name: "eth0", rx: 104857600, tx: 52428800 }, { name: "lo", rx: 1000, tx: 1000 }], "/proc/net/dev");

eq(parseNetList(" Name      State    Autostart   Persistent\n------------------------------------------------\n default   active   yes         yes\n iso-net   inactive no          yes\n"),
  [{ name: "default", state: "active", autostart: true, persistent: true },
   { name: "iso-net", state: "inactive", autostart: false, persistent: true }], "net-list");

eq(detectIsoDistro("debian-12.10.0-amd64-netinst.iso"), { slug: "debian", label: "Debian 12.10.0", version: "12.10.0" }, "iso debian");
eq(detectIsoDistro("ubuntu-24.04.2-live-server-amd64.iso"), { slug: "ubuntu", label: "Ubuntu 24.04.2", version: "24.04.2" }, "iso ubuntu");
eq(detectIsoDistro("Rocky-9.5-x86_64-minimal.iso"), { slug: "rockylinux", label: "Rocky Linux 9.5", version: "9.5" }, "iso rocky");
eq(detectIsoDistro("Win11_French_x64.iso"), { slug: "windows", label: "Windows 11", version: "11" }, "iso windows");
eq(detectIsoDistro("archlinux-2025.10.01-x86_64.iso"), { slug: "archlinux", label: "Arch Linux 2025.10.01", version: "2025.10.01" }, "iso arch");
eq(detectIsoDistro("random-tool.iso"), null, "unknown iso");

eq(extractXmlName("<domain type='kvm'><name>win10</name><os/></domain>"), "win10", "xml name");
eq(extractXmlName("<domain/>"), null, "xml without name");

const SCHED = [
  { id: "a", action: "start", at: "08:00", days: [1, 2, 3, 4, 5], enabled: true },
  { id: "b", action: "shutdown", at: "20:00", days: [1, 2, 3, 4, 5], enabled: true },
  { id: "c", action: "reboot", at: "08:00", days: [0, 6], enabled: true },
  { id: "d", action: "start", at: "08:00", days: [1], enabled: false },
  { id: "e", action: "snapshot", at: "03:00", days: [1, 2, 3, 4, 5, 6, 0], enabled: true, keep: 7 },
  { id: "f", action: "backup", at: "04:00", days: [0], enabled: true, keep: 3 },
  { id: "g", action: "format", at: "08:00", days: [1], enabled: true },
];
// Monday 2026-10-12 08:00
eq(scheduleDue(SCHED, new Date(2026, 9, 12, 8, 0)).map((e) => e.id), ["a"], "schedule Monday 8h");
eq(scheduleDue(SCHED, new Date(2026, 9, 12, 20, 0)).map((e) => e.id), ["b"], "schedule Monday 20h");
eq(scheduleDue(SCHED, new Date(2026, 9, 11, 8, 0)).map((e) => e.id), ["c"], "schedule Sunday 8am");
eq(scheduleDue(SCHED, new Date(2026, 9, 12, 3, 0)).map((e) => e.id), ["e"], "schedule daily snapshot");
eq(scheduleDue(SCHED, new Date(2026, 9, 11, 4, 0)).map((e) => e.id), ["f"], "schedule weekly backup");

// RFC 6238, SHA-1 vector: ASCII secret "12345678901234567890", T=59s → 94287082 (8 digits)
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
const tv = await totpVerify(RFC_SECRET, "94287082", 59_000, 0);
eq(tv, true, "totp RFC vector (8 digits)");
eq(await totpVerify(RFC_SECRET, "287082", 59_000, 0), true, "totp RFC vector (6 digits)");
eq(await totpVerify(RFC_SECRET, "000000", 59_000, 0), false, "totp wrong code");
eq(await totpVerify(RFC_SECRET, "94287082", 29_000, 0), false, "totp outside window (window=0)");
eq(await totpVerify(RFC_SECRET, "94287082", 29_000, 1), true, "totp tolerance ±1");
eq(newTotpSecret().length >= 32, true, "secret generated (32+ base32 chars)");

eq(sanitizeIsoName("win10.iso"), "win10.iso", "iso ok");
eq(sanitizeIsoName("debian netinst (1).ISO"), "debian netinst (1).ISO", "iso spaces/parens/uppercase");
eq(sanitizeIsoName("../evil.iso"), "evil.iso", "traversal neutralized (basename)");
let threw = 0;
for (const bad of ["x.img", "a'b.iso", ".iso", "-x.iso", "a".repeat(130) + ".iso", "semi;colon.iso"]) {
  try { sanitizeIsoName(bad); } catch { threw++; }
}
eq(threw, 6, "invalid isos rejected");

eq(isValidEmail("user@example.com"), true, "email ok");
eq(isValidEmail("a.b+tag@sub.domain.com"), true, "complex email ok");
eq(isValidEmail("not-an-email"), false, "email without @ rejected");
eq(isValidEmail("x@y"), false, "email without TLD rejected");
eq(isValidEmail(""), false, "empty email rejected");

eq(passwordPolicy("short1A"), "12 characters minimum", "password too short");
eq(passwordPolicy("nouppercase123"), "lowercase + uppercase required", "password without uppercase");
eq(passwordPolicy("SansChiffresIciAA"), "at least one digit required", "password without digit");
eq(passwordPolicy("GoodPassword123"), null, "valid password");

eq(totpAccountUrl("u@x.com", "ABCDEF").startsWith("otpauth://totp/vm-manager:u%40x.com?secret=ABCDEF"), true, "totp account url");

const inv = inviteMail("https://vm.example.com", "u@x.com", "TOK123");
eq(inv.subject.length > 0 && inv.text.includes("TOK123") && inv.text.includes("u@x.com"), true, "mail invitation");
const rst = resetMail("https://vm.example.com/", "u@x.com", "TOK456");
eq(rst.text.includes("#/set-password?token=TOK456"), true, "reset mail (trailing base slash handled)");

eq(parseGraphics("<graphics type='vnc' port='5901' listen='0.0.0.0'/>")?.passwd, false, "vnc without passwd");
eq(parseGraphics('<graphics type="vnc" port="5901" passwd="secret"/>')?.passwd, true, "vnc with passwd (quotes)");
eq(parseGraphics("<graphics type='spice' port='5900' passwd='x'/>")?.passwd, true, "spice with passwd");
const stripped = stripGraphicsPasswd("<domain><graphics type='vnc' port='5901' passwd='s3cret' listen='0.0.0.0'/></domain>");
eq(stripped.stripped, true, "strip detected");
eq(stripped.xml.includes("passwd"), false, "passwd removed from the XML");
eq(stripGraphicsPasswd("<graphics type='vnc' port='5901'/>").stripped, false, "strip no-op without passwd");
eq(parsePoolList(" Name                 State      Autostart\n-------------------------------------------\n default              active     yes\n images               inactive   no\n"), [{ name: "default", state: "active", autostart: "yes" }, { name: "images", state: "inactive", autostart: "no" }], "pool-list");
eq(parsePoolList(""), [], "empty pool-list");

const ED = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";
const parsed = parseSshPubkey(ED);
eq(parsed.type, "ssh-ed25519", "ssh type");
eq(parsed.b64, ED.split(" ")[1], "ssh b64");
eq(parsed.fingerprint.startsWith("SHA256:") && parsed.fingerprint.length > 10, true, "ssh fingerprint");
eq(parseSshPubkey(ED + "\n").fingerprint, parsed.fingerprint, "ssh trailing newline ignored");
let sshThrew = 0;
for (const badKey of ["", "not-a-key", "ssh-ed25519 !!!", "ssh-foo AAAAC3NzaC1lZDI1NTE5AAAAIAN4", "ssh-ed25519 aGVsbG8="]) {
  try { parseSshPubkey(badKey); } catch { sshThrew++; }
}
eq(sshThrew, 5, "invalid ssh keys rejected");

eq(validateProfileName("Søren"), null, "profile name ok");
eq(validateProfileName("  x  "), null, "profile trim ok");
eq(validateProfileName(""), "required", "empty profile rejected");
eq(validateProfileName("a".repeat(65)), "64 characters maximum", "profile too long rejected");
eq(validateProfileName("a\nb"), "control characters not allowed", "multiline profile rejected");

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
const webp = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg> padded...");
eq(avatarKindFromBytes(png), "png", "avatar png");
eq(avatarKindFromBytes(jpg), "jpeg", "avatar jpeg");
eq(avatarKindFromBytes(webp), "webp", "avatar webp");
eq(avatarKindFromBytes(svg), null, "svg avatar rejected");
eq(avatarKindFromBytes(new Uint8Array([1, 2, 3])), null, "too short avatar rejected");

if (fails) { console.error(fails + " failure(s)"); process.exit(1); }
console.log("all tests pass");
