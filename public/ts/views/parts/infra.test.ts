import { test, expect } from "bun:test";
import {
  detectDistro,
  distroOf,
  isoBase,
  inLibrary,
  isoNameProblem,
  fetchKind,
  transferStats,
  downloadPct,
  freshDownloads,
  visibleDownloads,
  validObjectName,
  planSubnet,
  validNodeName,
  validPoolName,
  validSshTarget,
  uriProblem,
  sshFromUri,
  formatFingerprint,
  sameFingerprint,
  CATALOG,
} from "./infra.js";
import type { IsoDownload } from "../../core/types.js";

test("distro detection mirrors the server rules", () => {
  expect(detectDistro("debian-13.7.0-amd64-netinst.iso")).toEqual({ slug: "debian", label: "Debian 13.7.0", version: "13.7.0" });
  expect(detectDistro("ubuntu-24.04.5-live-server-amd64.iso")?.label).toBe("Ubuntu 24.04.5");
  expect(detectDistro("Rocky-9-latest-x86_64-minimal.iso")?.label).toBe("Rocky Linux 9");
  expect(detectDistro("AlmaLinux-9-latest-x86_64-minimal.iso")?.slug).toBe("almalinux");
  expect(detectDistro("Fedora-Server-netinst-x86_64-41-1.4.iso")?.label).toBe("Fedora 41");
  expect(detectDistro("archlinux-2026.11.01-x86_64.iso")?.label).toBe("Arch Linux 2026.11.01");
  expect(detectDistro("archlinux-x86_64.iso")?.label).toBe("Arch Linux");
  expect(detectDistro("Win11_24H2_French_x64.iso")?.label).toBe("Windows 11");
  expect(detectDistro("windows_server_2022.iso")?.label).toBe("Windows 2022");
  expect(detectDistro("nixos-minimal-25.05.iso")?.label).toBe("NixOS 25.05");
  expect(detectDistro("random-tools.iso")).toBeNull();
  // "alma" inside a word is not AlmaLinux.
  expect(detectDistro("dalmatian.iso")).toBeNull();
});

test("server distro wins, the file name is the fallback", () => {
  expect(distroOf({ path: "/srv/isos/x.iso", size: 1, distro: { slug: "nixos", label: "NixOS", version: "" } })?.slug).toBe("nixos");
  expect(distroOf({ path: "/srv/isos/debian-12.iso", size: 1 })?.label).toBe("Debian 12");
  expect(isoBase("/a/b/c.iso")).toBe("c.iso");
  expect(isoBase("c.iso")).toBe("c.iso");
  expect(inLibrary([{ path: "/srv/isos/archlinux-x86_64.iso", size: 1 }], "archlinux-x86_64.iso")).toBe(true);
  expect(inLibrary([{ path: "/srv/isos/archlinux-x86_64.iso", size: 1 }], "")).toBe(false);
  // Every direct catalogue link names a valid ISO file.
  for (const c of CATALOG) if (c.url) expect(isoNameProblem(c.file)).toBeNull();
});

test("ISO names follow sanitize_iso_name", () => {
  expect(isoNameProblem("debian.iso")).toBeNull();
  expect(isoNameProblem("C:\\Users\\me\\Win 11 (FR).ISO")).toBeNull();
  expect(isoNameProblem("notes.txt")).toBe("ext");
  expect(isoNameProblem(".iso")).toBe("length");
  expect(isoNameProblem("a".repeat(130) + ".iso")).toBe("length");
  expect(isoNameProblem("-rf.iso")).toBe("start");
  expect(isoNameProblem(".hidden.iso")).toBe("start");
  expect(isoNameProblem("d\u00e9bian.iso")).toBe("chars");
});

test("fetch links: http(s), .torrent, magnet", () => {
  expect(fetchKind("https://cdimage.debian.org/x.iso")).toBe("http");
  expect(fetchKind("https://h/a/x.TORRENT")).toBe("torrent");
  expect(fetchKind("MAGNET:?xt=urn:btih:abc")).toBe("magnet");
  expect(fetchKind("ftp://h/x.iso")).toBeNull();
  expect(fetchKind("-o/etc/passwd")).toBeNull();
  expect(fetchKind("")).toBeNull();
});

test("transfer maths: percent, rate, time left", () => {
  expect(transferStats(50, 200, 1000)).toEqual({ pct: 25, rate: 50, eta: 3 });
  expect(transferStats(0, 200, 1000)).toEqual({ pct: 0, rate: null, eta: null });
  expect(transferStats(100, 0, 2000)).toEqual({ pct: null, rate: 50, eta: null });
  expect(transferStats(300, 200, 1000).pct).toBe(100);
  expect(transferStats(300, 200, 1000).eta).toBe(0);
  // Too early to measure a rate.
  expect(transferStats(10, 100, 100).rate).toBeNull();
  expect(transferStats(Number.NaN, 100, 1000).pct).toBe(0);
});

const dl = (o: Partial<IsoDownload>): IsoDownload => ({ id: "a", name: "x.iso", url: "", received: 0, total: 0, started: 0, done: false, ok: false, error: "", ...o });

test("downloads: percent, fresh completions announced once, visibility", () => {
  expect(downloadPct(dl({ received: 1, total: 4 }))).toBe(25);
  expect(downloadPct(dl({ received: 9, total: 0 }))).toBeNull();
  expect(downloadPct(dl({ done: true, ok: true }))).toBe(100);
  const seen = new Set<string>();
  const list = [dl({ id: "a", done: true, ok: true }), dl({ id: "b" }), dl({ id: "c", done: true, ok: false })];
  expect(freshDownloads(list, seen).map((d) => d.id)).toEqual(["a"]);
  expect(freshDownloads(list, seen)).toEqual([]);
  freshDownloads([], seen);
  expect(seen.size).toBe(0);
  const now = 1_000_000;
  expect(visibleDownloads([dl({ id: "old", done: true, started: now - 200_000 }), dl({ id: "run", started: now - 200_000 })], now).map((d) => d.id)).toEqual(["run"]);
});

test("NAT subnet planning mirrors plan_subnet", () => {
  expect(planSubnet("192.168.100.0/24")).toEqual({ gateway: "192.168.100.1", netmask: "255.255.255.0", dhcpFrom: "192.168.100.2", dhcpTo: "192.168.100.254" });
  expect(planSubnet("10.1.2.77/16")?.gateway).toBe("10.1.0.1");
  expect(planSubnet("10.0.0.0/30")?.dhcpTo).toBe("10.0.0.2");
  expect(planSubnet("10.0.0.0/8")?.netmask).toBe("255.0.0.0");
  expect(planSubnet("172.16.0.0/12")?.dhcpTo).toBe("172.31.255.254");
  for (const bad of ["10.0.0.0/31", "10.0.0.0/7", "256.0.0.0/24", "10.0.0/24", "10.0.0.0", "10.0.0.0/", "a.b.c.d/24", "10.0.0.0/24'><x", "1.2.3.4/024", " 1.2.3.4/24"]) {
    expect(planSubnet(bad)).toBeNull();
  }
  expect(validObjectName("dmz-1.lab")).toBe(true);
  expect(validObjectName("..")).toBe(false);
  expect(validObjectName("a b")).toBe(false);
});

test("node fields mirror validate_hv_input", () => {
  expect(validNodeName("hv2")).toBe(true);
  expect(validNodeName("x".repeat(33))).toBe(false);
  expect(validPoolName("")).toBe(true);
  expect(validPoolName("-pool")).toBe(false);
  expect(validSshTarget("root@192.168.50.11")).toBe(true);
  expect(validSshTarget("svc.libvirt@hv-2.lan")).toBe(true);
  expect(validSshTarget("root@-oProxyCommand=x")).toBe(false);
  expect(validSshTarget("-l@h")).toBe(false);
  expect(validSshTarget("hostonly")).toBe(false);
  expect(uriProblem("")).toBeNull();
  expect(uriProblem("qemu:///system")).toBeNull();
  expect(uriProblem("qemu+ssh://root@192.168.50.11/system")).toBeNull();
  expect(uriProblem("qemu+ssh://root@[fe80::1]:2222/system?no_tty=1")).toBeNull();
  expect(uriProblem("qemu+ssh://root@h/system?command=/tmp/x")).toBe("param");
  expect(uriProblem("qemu+ssh:///system")).toBe("uri");
  expect(uriProblem("xen://h/system")).toBe("uri");
  expect(uriProblem("qemu+ssh://root@h/other")).toBe("uri");
  expect(uriProblem("qemu+ssh://root@h:port/system")).toBe("uri");
  expect(sshFromUri("qemu+ssh://root@192.168.50.11/system")).toBe("root@192.168.50.11");
  expect(sshFromUri("qemu+ssh://hv2.lan:2222/system")).toBe("root@hv2.lan");
  expect(sshFromUri("qemu:///system")).toBe("");
});

test("host key fingerprints are grouped for comparison", () => {
  const f = formatFingerprint("SHA256:AbCdEfGh1234ijkl+/90");
  expect(f.algo).toBe("SHA256");
  expect(f.groups).toEqual(["AbCd", "EfGh", "1234", "ijkl", "+/90"]);
  expect(f.raw).toBe("SHA256:AbCdEfGh1234ijkl+/90");
  expect(formatFingerprint("abcdef").groups).toEqual(["abcd", "ef"]);
  expect(formatFingerprint("abcdef").algo).toBe("");
  expect(sameFingerprint(" SHA256:AbCd EfGh ", "SHA256:AbCdEfGh")).toBe(true);
  expect(sameFingerprint("SHA256:abcd", "SHA256:ABCD")).toBe(false);
  expect(sameFingerprint("", "")).toBe(false);
});
