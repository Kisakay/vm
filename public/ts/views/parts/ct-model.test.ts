import { test, expect } from "bun:test";
import { parseSizeMiB, sizeArg, sizeInput, limitsBody, imageTakesKeys, imageSlug, catalogue, usePct, findContainer, resizeFrame } from "./ct-model.js";
import type { Container } from "../../core/types.js";

test("parseSizeMiB: suffixes, decimals, default unit", () => {
  expect(parseSizeMiB("2G")).toBe(2048);
  expect(parseSizeMiB("512M")).toBe(512);
  expect(parseSizeMiB("10 GiB")).toBe(10240);
  expect(parseSizeMiB("1,5g")).toBe(1536);
  expect(parseSizeMiB("1.5 GiB")).toBe(1536);
  expect(parseSizeMiB("2048")).toBe(2048);
  expect(parseSizeMiB("20", "g")).toBe(20480);
  expect(parseSizeMiB("1T")).toBe(1048576);
  expect(parseSizeMiB("")).toBeNull();
  expect(parseSizeMiB("0G")).toBeNull();
  expect(parseSizeMiB("-1G")).toBeNull();
  expect(parseSizeMiB("two")).toBeNull();
  expect(parseSizeMiB("12K")).toBeNull(); // under 1 MiB
});

test("sizeArg / sizeInput", () => {
  expect(sizeArg(2048)).toBe("2G");
  expect(sizeArg(1536)).toBe("1536M");
  expect(sizeInput(0)).toBe("");
  expect(sizeInput(512)).toBe("512M");
});

test("limitsBody sends only what changed", () => {
  const cur = { cpu: 2, memMiB: 2048, diskGiB: 10 };
  expect(limitsBody(cur, { cpu: "2", memory: "2G", disk: "10" })).toEqual({ ok: false, error: "nothing" });
  expect(limitsBody(cur, { cpu: "4", memory: "2G", disk: "10" })).toEqual({ ok: true, body: { cpu: 4 } });
  expect(limitsBody(cur, { cpu: "", memory: "1536M", disk: "" })).toEqual({ ok: true, body: { memory: "1536M" } });
  expect(limitsBody(cur, { cpu: "", memory: "", disk: "20" })).toEqual({ ok: true, body: { disk: "20G" } });
});

test("limitsBody validation: cpu range, sizes, disk grows only", () => {
  const cur = { cpu: 0, memMiB: 0, diskGiB: 10 };
  expect(limitsBody(cur, { cpu: "0", memory: "", disk: "" })).toEqual({ ok: false, error: "cpu" });
  expect(limitsBody(cur, { cpu: "65", memory: "", disk: "" })).toEqual({ ok: false, error: "cpu" });
  expect(limitsBody(cur, { cpu: "1.5", memory: "", disk: "" })).toEqual({ ok: false, error: "cpu" });
  expect(limitsBody(cur, { cpu: "", memory: "lots", disk: "" })).toEqual({ ok: false, error: "memory" });
  expect(limitsBody(cur, { cpu: "", memory: "", disk: "x" })).toEqual({ ok: false, error: "disk" });
  expect(limitsBody(cur, { cpu: "", memory: "", disk: "5" })).toEqual({ ok: false, error: "disk_shrink" });
  // pool default size (0): any size accepted
  expect(limitsBody({ cpu: 0, memMiB: 0, diskGiB: 0 }, { cpu: "", memory: "", disk: "5" })).toEqual({ ok: true, body: { disk: "5G" } });
});

test("image capability: SSH keys only with cloud-init (unknown allowed)", () => {
  expect(imageTakesKeys({ cloud: true })).toBe(true);
  expect(imageTakesKeys({ cloud: false })).toBe(false);
  expect(imageTakesKeys({})).toBe(true);
  expect(imageTakesKeys(null)).toBe(true);
  expect(imageTakesKeys(undefined)).toBe(true);
});

test("imageSlug and catalogue", () => {
  expect(imageSlug({ id: "debian/13", os: "Debian" })).toBe("debian");
  expect(imageSlug({ id: "archlinux", os: { family: "linux", label: "Arch" } })).toBe("archlinux");
  expect(imageSlug({ id: "", os: "Alpine" })).toBe("alpine");
  expect(catalogue({ images: [{ id: "debian/13", label: "Debian 13", os: "Debian" }, { label: "no id" }, null] }).map((i) => i.id)).toEqual(["debian/13"]);
  expect(catalogue(null)).toEqual([]);
  expect(catalogue({ images: "x" })).toEqual([]);
});

test("usePct", () => {
  expect(usePct(512, 1024)).toBe(50);
  expect(usePct(2048, 1024)).toBe(100);
  expect(usePct(null, 1024)).toBeNull();
  expect(usePct(10, 0)).toBeNull();
});

test("findContainer by display name or Incus id", () => {
  const c = (name: string, id: string) => ({ name, id }) as Container;
  const list = [c("web", "ct-aaaaaaaaaaaa"), c("db", "ct-bbbbbbbbbbbb")];
  expect(findContainer(list, "db")?.id).toBe("ct-bbbbbbbbbbbb");
  expect(findContainer(list, "ct-aaaaaaaaaaaa")?.name).toBe("web");
  expect(findContainer(list, "nope")).toBeNull();
});

test("resizeFrame matches the server's control format", () => {
  expect(resizeFrame(120, 40)).toBe('\u0000KISAVM:{"resize":[120,40]}');
  expect(resizeFrame(0, 99999)).toBe('\u0000KISAVM:{"resize":[80,300]}');
  expect(resizeFrame(1.9, 3.2)).toBe('\u0000KISAVM:{"resize":[2,3]}');
});
