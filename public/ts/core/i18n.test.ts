import { test, expect } from "bun:test";
import { dictionaries, interpolate, t, tn, setLang } from "./i18n.js";

test("FR and EN have exactly the same keys, none empty", () => {
  const fr = Object.keys(dictionaries.fr).sort();
  const en = Object.keys(dictionaries.en).sort();
  expect(en).toEqual(fr);
  for (const l of ["fr", "en"] as const) for (const [k, v] of Object.entries(dictionaries[l])) expect([k, v.trim().length > 0]).toEqual([k, true]);
});

test("placeholders match between languages", () => {
  const vars = (s: string) => [...s.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
  for (const k of Object.keys(dictionaries.fr) as Array<keyof typeof dictionaries.fr>) expect([k, vars(dictionaries.en[k])]).toEqual([k, vars(dictionaries.fr[k])]);
});

test("interpolate and plural helper", () => {
  expect(interpolate("{name} started", { name: "web" })).toBe("web started");
  expect(interpolate("{a} {missing}", { a: 1 })).toBe("1 {missing}");
  setLang("en");
  expect(t("toast_vm_start", { name: "web" })).toBe("web started");
  expect(tn(1, "rack_count_one", "rack_count_many")).toBe("1 machine");
  expect(tn(3, "rack_count_one", "rack_count_many")).toBe("3 machines");
  setLang("fr");
  expect(t("toast_vm_start", { name: "web" })).toBe("web started");
});
