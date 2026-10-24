// Fixtures → assertions on src/lib.ts. Run: bun run tests/lib.test.ts (exit != 0 on failure)
import { parseDomstats, parseDommemstat, detectOS, parseGraphics, parseDomblklist, parseLsL, parseSnapshotList, sanitizeIsoName, isSeedIso, parsePoolInfo, parseQemuImgInfo, parsePoolList, parseProcNetDev, parseNetList, extractXmlName, scheduleDue, totpVerify, newTotpSecret, detectIsoDistro, isValidEmail, passwordPolicy, totpAccountUrl, stripGraphicsPasswd, parseSshPubkey, validateProfileName, avatarKindFromBytes, CLOUD_IMAGES, CLOUD_HOSTNAME_RE, CLOUD_USER_RE, CLOUD_RESERVED_USERS, yamlScalar, buildCloudUserData, buildCloudMetaData, buildCloudNetworkConfig, parseHvPoolPath, parseSumsLine, parseClient, todayStr, parseExpiryDate, isExpired, checkVmDescription } from "../src/lib";
import { inviteMail, resetMail, emailChangeMail, pendingMail, assignedMail } from "../src/smtp";
import { openAPIDocument } from "../src/openapi";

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

eq(isSeedIso("/var/lib/libvirt/isos/1bf5a77c-cf26-44f8-812c-8767c046d81e-seed.iso"), true, "seed iso detected");
eq(isSeedIso("/iso/debian-13.7.0-amd64-netinst.iso"), false, "real iso kept");
eq(isSeedIso("/iso/SEED.ISO"), false, "generic seed.iso kept");

const SNAPS = " Name                 Creation Time             State\n------------------------------------------------------------\n snap1                2026-10-09 12:00:00 +0200 shutoff\n snap2                2026-10-10 08:30:11 +0200 running\n";
eq(parseSnapshotList(SNAPS),
  [{ name: "snap1", created: "2026-10-09 12:00:00 +0200", state: "shutoff" },
   { name: "snap2", created: "2026-10-10 08:30:11 +0200", state: "running" }], "snapshot-list");
eq(parseSnapshotList(" Name Creation Time State\n------------------------------------------------------------\n"), [], "empty snapshot-list");

eq(parseDommemstat("total  :  15229132 KiB\nfree   :   8234567 KiB\n"), { total: 15229132, free: 8234567 }, "nodememstats colon");

eq(parsePoolInfo("Name:           default\nState:          running\nCapacity:       500 GiB\nAllocation:     100 GiB\nAvailable:      400 GiB\n"),
  { capacity: 536870912000, allocation: 107374182400, available: 429496729600 }, "pool-info");
eq(parsePoolInfo(""), null, "empty pool-info");
eq(parseQemuImgInfo("image: /v/d.qcow2\nfile format: qcow2\nvirtual size: 40 GiB (42949672960 bytes)\ndisk size: 2.10 GiB\ncluster_size: 65536\n"), { virtualBytes: 42949672960, diskBytes: Math.round(2.1 * 1024 ** 3) }, "qemu-img info");
eq(parseQemuImgInfo("virtual size: 512 MiB (536870912 bytes)\ndisk size: 193 KiB\n"), { virtualBytes: 536870912, diskBytes: 193 * 1024 }, "qemu-img info mib/kib");
eq(parseQemuImgInfo("garbage"), null, "empty qemu-img info");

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
eq(passwordPolicy("NoDigitsHereAA"), "at least one digit required", "password without digit");
eq(passwordPolicy("GoodPassword123"), null, "valid password");

eq(totpAccountUrl("u@x.com", "ABCDEF").startsWith("otpauth://totp/kisavm:u%40x.com?secret=ABCDEF"), true, "totp account url");

const inv = inviteMail("https://vm.example.com", "u@x.com", "TOK123");
eq(inv.subject.length > 0 && inv.text.includes("TOK123") && inv.text.includes("u@x.com"), true, "mail invitation");
eq(inv.html.includes("/r/TOK123") && inv.html.includes("Set my password") && inv.html.includes("<!DOCTYPE html>"), true, "invitation mail (HTML + button)");
const rst = resetMail("https://vm.example.com/", "u@x.com", "TOK456");
eq(rst.text.includes("/r/TOK456"), true, "reset mail (trailing base slash handled)");
eq(rst.html.includes("/r/TOK456") && rst.html.includes("Choose a new password"), true, "reset mail (HTML + button)");
const emc = emailChangeMail("new@x.com", "123456");
eq(emc.subject.length > 0 && emc.text.includes("123456") && emc.text.includes("new@x.com"), true, "email change mail");
eq(emc.html.includes("123456") && emc.html.includes("letter-spacing"), true, "email change mail (HTML + code)");
const pma = pendingMail("https://vm.example.com/", "u@x.com", "win10-ltsc", "2c/4096M/40G", "PID123");
eq(pma.subject.includes("win10-ltsc") && pma.text.includes("u@x.com") && pma.text.includes("#/setup/PID123") && pma.text.includes("2c/4096M/40G"), true, "pending install mail (trailing base slash handled)");
eq(pma.html.includes("#/setup/PID123") && pma.html.includes("Set up my VM") && pma.html.includes("win10-ltsc"), true, "pending install mail (HTML + button)");
const ama = assignedMail("https://vm.example.com/", "u@x.com", ["win10", "srv-web"]);
eq(ama.subject.includes("2 VMs") && ama.text.includes("win10") && ama.text.includes("srv-web") && ama.text.includes("#/machines"), true, "multi-VM assignment mail");
eq(ama.html.includes("#/machines") && ama.html.includes("View my machines") && ama.html.includes("<li"), true, "multi-VM assignment mail (HTML + list)");
const ama1 = assignedMail("https://vm.example.com", "u@x.com", ["win10"]);
eq(ama1.subject.includes("win10") && ama1.text.includes("- win10"), true, "single-VM assignment mail");
eq(ama1.html.includes("win10") && ama1.html.includes("<li") && ama1.html.includes("View my machines"), true, "single-VM assignment mail (HTML + list)");
const xss = inviteMail("https://vm.example.com", "a<b>&\"c@x.com", "T0");
eq(!xss.html.includes("<b>&\"c") && xss.html.includes("a&lt;b&gt;&amp;&quot;c@x.com"), true, "HTML mail escaped (injection)");
const ws = resetMail("https://vm.example.com/ \n", "u@x.com", "TOKWS");
eq(ws.text.includes("%20") === false && ws.text.includes("https://vm.example.com/r/TOKWS"), true, "reset mail (base URL with spaces → clean link)");
eq(ws.html.includes("%20") === false && ws.html.includes("https://vm.example.com/r/TOKWS"), true, "reset HTML mail (no %20 in the button)");
// Short links: the full URL stays under 78 chars (no mail-client soft-wrap
// that truncated the token → "invalid or expired link").
const shortTok = "a".repeat(32);
const sl = resetMail("https://vm.example.com", "u@x.com", shortTok);
const slUrl = (sl.text.match(/https?:\/\/\S+\/r\/[0-9a-f]+/) ?? [""])[0];
eq(slUrl.length > 0 && slUrl.length <= 78, true, "reset mail (short link < 78 chars)");
eq(slUrl.endsWith("/r/" + shortTok), true, "reset mail (full 32 hex token in the link)");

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

// ---------- cloud-init ----------
eq(Object.keys(CLOUD_IMAGES).sort(), ["debian-13", "ubuntu-24.04"], "catalogue cloud");
eq(CLOUD_IMAGES["debian-13"].sumsAlgo, "sha512", "debian sums sha512");
eq(CLOUD_IMAGES["ubuntu-24.04"].sumsAlgo, "sha256", "ubuntu sums sha256");
eq(CLOUD_HOSTNAME_RE.test("web-prod"), true, "hostname ok");
eq(CLOUD_HOSTNAME_RE.test("Web"), false, "uppercase hostname rejected");
eq(CLOUD_HOSTNAME_RE.test("-x"), false, "leading hyphen hostname rejected");
eq(CLOUD_HOSTNAME_RE.test("x-"), false, "trailing hyphen hostname rejected");
eq(CLOUD_HOSTNAME_RE.test("a".repeat(64)), false, "hostname too long rejected");
eq(CLOUD_USER_RE.test("soren"), true, "username ok");
eq(CLOUD_USER_RE.test("1abc"), false, "leading digit username rejected");
eq(CLOUD_RESERVED_USERS.includes("debian") && CLOUD_RESERVED_USERS.includes("root"), true, "reserved cover root + image users");
eq(yamlScalar('a"b\\c'), '"a\\"b\\\\c"', "yamlScalar escapes");
let yamlThrew = 0;
try { yamlScalar("a\nb"); } catch { yamlThrew++; }
eq(yamlThrew, 1, "yamlScalar rejects newlines");

const KEY1 = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGg1XlgYP2kAjzhxoaQIwgMbr/ovvVQFiFF7biG/L/pP user@laptop";
const ud = buildCloudUserData({ hostname: "web-prod", username: "soren", sshKeys: [KEY1], sudo: true });
eq(ud.includes("hostname: \"web-prod\""), true, "user-data hostname");
eq(ud.includes("- name: \"soren\""), true, "user-data username");
eq(ud.includes("sudo: ALL=(ALL) NOPASSWD:ALL"), true, "user-data sudo");
eq(ud.includes(KEY1), true, "user-data key intact");
eq(ud.includes("ssh_pwauth: false"), true, "user-data SSH-only");
eq(ud.includes("passwd: \"!\""), true, "user-data password locked");
eq(ud.includes("lock_passwd: true"), true, "user-data explicit lock without password");
const udPw = buildCloudUserData({ hostname: "web-prod", username: "soren", sshKeys: [KEY1], sudo: true, passwordHash: "$2b$10$abcdefghijklmnopqrstuuXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX" });
eq(udPw.includes('passwd: "$2b$10$'), true, "user-data password hash kept as is");
eq(udPw.includes('passwd: "!"'), false, "no lock when hash provided");
eq(udPw.includes("lock_passwd: false"), true, "user-data unlocked with password (otherwise no TTY)");
const ncfg = buildCloudNetworkConfig();
eq(ncfg.includes("version: 2") && ncfg.includes("dhcp4: true") && ncfg.includes('name: "en*"') && ncfg.includes("optional: true"), true, "network-config NoCloud (DHCP, non-blocking)");
eq(ud.includes("99-panel-serial.cfg"), true, "user-data serial grub");
eq(ud.includes("console=ttyS0,115200"), true, "user-data kernel on serial");
eq(ud.includes("[update-grub]"), true, "user-data update-grub");
eq(ud.includes("serial-getty@ttyS0"), true, "user-data serial getty");
eq(ud.includes("growpart"), true, "user-data growpart");
const udNosudo = buildCloudUserData({ hostname: "srv", username: "u1", sshKeys: [KEY1], sudo: false });
eq(udNosudo.includes("sudo:"), false, "user-data without sudo");
let udThrew = 0;
try { buildCloudUserData({ hostname: "Web", username: "soren", sshKeys: [KEY1], sudo: true }); } catch { udThrew++; }
try { buildCloudUserData({ hostname: "web", username: "root", sshKeys: [KEY1], sudo: true }); } catch { udThrew++; }
try { buildCloudUserData({ hostname: "web", username: "soren", sshKeys: [], sudo: true }); } catch { udThrew++; }
eq(udThrew, 3, "user-data rejections (hostname/user/empty)");
// Key contents validated server-side (parseSshPubkey), not in the builder:
let keyThrew = 0;
try { parseSshPubkey("$(reboot)"); } catch { keyThrew++; }
eq(keyThrew, 1, "injection key rejected by parseSshPubkey");
const md = buildCloudMetaData("123e4567-e89b-12d3-a456-426614174000", "web-prod");
eq(md, 'instance-id: "123e4567-e89b-12d3-a456-426614174000"\nlocal-hostname: "web-prod"\n', "meta-data");
eq(parseHvPoolPath("<pool><target><path>/var/lib/libvirt/images</path></target></pool>"), "/var/lib/libvirt/images", "pool path");
eq(parseHvPoolPath("<pool><name>x</name></pool>"), null, "pool path absent");
eq(parseSumsLine("abcd1234  debian-13-genericcloud-amd64.qcow2\n", "other.iso"), null, "sums of another file ignored");
eq(parseSumsLine("ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890ABCDEF1234567890  ./debian-13-genericcloud-amd64.qcow2\n", "debian-13-genericcloud-amd64.qcow2"), "abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890", "sums match basename + lowercase");

// Session client (User-Agent + language): bounded browser/OS/device.
const CHROME_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
eq(parseClient(CHROME_WIN, "fr-FR,fr;q=0.9"), { browser: "Chrome 131", os: "Windows", device: "desktop", lang: "fr-FR" }, "client chrome/windows");
const SAFARI_IOS = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1";
eq(parseClient(SAFARI_IOS, "en-US,en;q=0.9"), { browser: "Safari 17", os: "iOS", device: "phone", lang: "en-US" }, "client safari/iphone");
const FF_LINUX = "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0";
eq(parseClient(FF_LINUX, "de"), { browser: "Firefox 133", os: "Linux", device: "desktop", lang: "de" }, "client firefox/linux");
const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
eq(parseClient(ANDROID, ""), { browser: "Chrome 131", os: "Android", device: "phone", lang: "?" }, "client android phone");
const IPAD = "Mozilla/5.0 (iPad; CPU OS 17_2 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Mobile/15E148 Safari/604.1";
eq(parseClient(IPAD, "fr"), { browser: "Safari 17", os: "iPadOS", device: "tablet", lang: "fr" }, "client ipad tablet");
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
eq(parseClient(MAC, "fr-FR"), { browser: "Chrome 131", os: "macOS", device: "laptop", lang: "fr-FR" }, "client mac laptop");
eq(parseClient("curl/8.5.0", ""), { browser: "curl 8.5", os: "?", device: "server", lang: "?" }, "curl client = server");
eq(parseClient("", ""), { browser: "?", os: "?", device: "unknown", lang: "?" }, "empty client = unknown");
eq(parseClient("Wget/1.21 (linux-gnu)", "en"), { browser: "Wget 1.21", os: "?", device: "server", lang: "en" }, "wget client = server");

// Description + expiry (wizard step 1).
eq(checkVmDescription("  srv web  "), "srv web", "description trim");
let descThrew = 0;
try { checkVmDescription("x".repeat(281)); } catch { descThrew++; }
try { checkVmDescription("a\rb"); } catch { descThrew++; }
eq(descThrew, 2, "description rejections (length/control)");
eq(parseExpiryDate("", "2026-10-12"), null, "empty expiry = null");
eq(parseExpiryDate("2026-10-13", "2026-10-12"), "2026-10-13", "expiry future");
eq(parseExpiryDate("2026-10-12", "2026-10-12"), "2026-10-12", "expiry today");
let expThrew = 0;
try { parseExpiryDate("12/10/2026", "2026-10-12"); } catch { expThrew++; }
try { parseExpiryDate("2026-02-30", "2026-10-12"); } catch { expThrew++; }
try { parseExpiryDate("2026-10-11", "2026-10-12"); } catch { expThrew++; }
eq(expThrew, 3, "expiry rejections (format/nonexistent/past)");
eq(isExpired(null, "2026-10-12"), false, "no expiry = never expired");
eq(isExpired("2026-10-13", "2026-10-12"), false, "future = active");
eq(isExpired("2026-10-12", "2026-10-12"), true, "day D = expired");
eq(isExpired("2026-10-11", "2026-10-12"), true, "past = expired");
eq(/^\d{4}-\d{2}-\d{2}$/.test(todayStr()), true, "todayStr format");

// OpenAPI spec: shape + spot-checks (served at /api/openapi.json, rendered at /docs).
const SPEC = openAPIDocument() as { openapi: string; info: { title: string }; paths: Record<string, Record<string, unknown>> };
eq(SPEC.openapi, "3.1.0", "openapi version");
eq(SPEC.info.title, "KisaVM API", "openapi title");
const opCount = Object.values(SPEC.paths).reduce((n, m) => n + Object.keys(m).length, 0);
eq(opCount >= 70, true, `openapi op count >= 70 (${opCount})`);
for (const [p, m] of [["/api/vms", "post"], ["/api/vms/{name}/quota", "put"], ["/api/cloud-images/fetch", "post"], ["/api/auth/user-login", "post"], ["/api/hypervisors/{id}/trust", "post"], ["/api/vms/{name}/backups/{f}/restore", "post"]]) {
  eq(typeof (SPEC.paths[p] as any)?.[m], "object", `openapi ${m.toUpperCase()} ${p}`);
}

if (fails) { console.error(fails + " failure(s)"); process.exit(1); }
console.log("all tests pass");
