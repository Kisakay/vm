import { test, expect } from "bun:test";
import { dictionaries, interpolate, t, tn } from "./i18n.js";

test("every key has a non-empty string", () => {
  for (const [k, v] of Object.entries(dictionaries.en)) expect([k, v.trim().length > 0]).toEqual([k, true]);
});

test("interpolate and plural helper", () => {
  expect(interpolate("{name} started", { name: "web" })).toBe("web started");
  expect(interpolate("{a} {missing}", { a: 1 })).toBe("1 {missing}");
  expect(t("toast_vm_start", { name: "web" })).toBe("web started");
  expect(tn(1, "rack_count_one", "rack_count_many")).toBe("1 machine");
  expect(tn(3, "rack_count_one", "rack_count_many")).toBe("3 machines");
});
