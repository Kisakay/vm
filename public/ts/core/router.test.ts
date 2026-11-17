import { test, expect } from "bun:test";
import { parseHash, matchRoute, hrefOf, resolve, type RouteDef } from "./router.js";

test("parseHash", () => {
  expect(parseHash("").path).toBe("/");
  expect(parseHash("#/machines").path).toBe("/machines");
  expect(parseHash("#/machines/").path).toBe("/machines");
  const p = parseHash("#/set-password?token=ab12");
  expect(p.path).toBe("/set-password");
  expect(p.query.get("token")).toBe("ab12");
  expect(parseHash("#dashboard").path).toBe("/dashboard");
});

test("matchRoute with params, decoding, wildcard", () => {
  expect(matchRoute("/vm/:name", "/vm/web%20prod")).toEqual({ name: "web prod" });
  expect(matchRoute("/vm/:name", "/vm")).toBeNull();
  expect(matchRoute("/vm/:name", "/vm/a/b")).toBeNull();
  expect(matchRoute("/dashboard", "/dashboard")).toEqual({});
  expect(matchRoute("/files/*path", "/files/a/b%2Fc")).toEqual({ path: "a/b/c" });
  expect(matchRoute("/vm/:name", "/vm/%E0%A4%A")).toEqual({ name: "%E0%A4%A" });
});

test("hrefOf encodes params", () => {
  expect(hrefOf("/vm/:name", { name: "a b/c" })).toBe("#/vm/a%20b%2Fc");
  expect(hrefOf("/setup/:id", { id: "x" })).toBe("#/setup/x");
});

test("resolve picks the first matching route", () => {
  const load = () => Promise.resolve({ mount: () => {} });
  const routes: RouteDef[] = [
    { path: "/dashboard", load },
    { path: "/vm/:name", load, nav: "machines" },
  ];
  const r = resolve(routes, "#/vm/web?tab=snapshots");
  expect(r?.route.nav).toBe("machines");
  expect(r?.params.name).toBe("web");
  expect(r?.query.get("tab")).toBe("snapshots");
  expect(resolve(routes, "#/nope")).toBeNull();
});
