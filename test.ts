// Fixtures → assertions on lib.ts. Run: bun run test.ts (exit != 0 on failure)
import { parseDomstats, parseDommemstat, detectOS, parseGraphics, parseDomblklist, parseLsL, parseSnapshotList, sanitizeIsoName, parsePoolInfo, parseProcNetDev } from "./lib.ts";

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
eq(st.net, [{ name: "net.0", rxBytes: 104857600, txBytes: 52428800, rxPkts: 80000, txPkts: 60000 }], "net");
eq(st.block, [{ name: "block.0", rdBytes: 1073741824, wrBytes: 2147483648 }], "block");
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

eq(parseGraphics(WIN_XML), { type: "vnc", port: 5901, listen: "0.0.0.0" }, "graphics vnc");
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

eq(sanitizeIsoName("win10.iso"), "win10.iso", "iso ok");
eq(sanitizeIsoName("debian netinst (1).ISO"), "debian netinst (1).ISO", "iso spaces/parens/uppercase");
eq(sanitizeIsoName("../evil.iso"), "evil.iso", "traversal neutralized (basename)");
let threw = 0;
for (const bad of ["x.img", "a'b.iso", ".iso", "-x.iso", "a".repeat(130) + ".iso", "semi;colon.iso"]) {
  try { sanitizeIsoName(bad); } catch { threw++; }
}
eq(threw, 6, "invalid isos rejected");

if (fails) { console.error(fails + " failure(s)"); process.exit(1); }
console.log("all tests pass");
