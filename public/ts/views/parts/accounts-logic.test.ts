import { describe, expect, test } from "bun:test";
import type { UserAccount } from "../../core/types.js";
import { activeAdmins, assignPayload, assignRows, canDelete, canDemote, canDisable, matchesAccount, parseQuota, sortAccounts, transferTargets } from "./accounts-logic.js";

const u = (id: string, role: string, active = 1, extra: Partial<UserAccount> = {}): UserAccount => ({
  id,
  email: id + "@ex.com",
  role,
  active,
  created_at: 0,
  vms: [],
  first_name: "",
  last_name: "",
  avatar: "",
  updated_at: 0,
  ...extra,
});

describe("admin guard (mirror of routes/users.rs)", () => {
  const root = u("a1", "admin");
  const other = u("a2", "admin");
  const off = u("a3", "admin", 0);
  const member = u("m1", "user");

  test("disabled admins do not count", () => {
    expect(activeAdmins([root, off, member])).toBe(1);
  });

  test("the last active admin cannot be demoted, disabled or deleted", () => {
    const all = [root, off, member];
    expect(canDemote(all, root, "zz")).toBe("last_admin");
    expect(canDisable(all, root, "zz")).toBe("last_admin");
    expect(canDelete(all, root, "zz")).toBe("last_admin");
  });

  test("with two active admins, the other one can be demoted", () => {
    expect(canDemote([root, other], other, "a1")).toBe(null);
    expect(canDisable([root, other], other, "a1")).toBe(null);
  });

  test("nobody demotes, disables or deletes themself", () => {
    expect(canDemote([root, other], root, "a1")).toBe("self");
    expect(canDisable([root, other], root, "a1")).toBe("self");
    expect(canDelete([root, other, member], member, "m1")).toBe("self");
  });

  test("a disabled admin can be deleted even when it is the only other admin", () => {
    expect(canDelete([root, off], off, "a1")).toBe(null);
  });

  test("members are never demoted", () => {
    expect(canDemote([root, member], member, "a1")).toBe(null);
  });

  test("transfer targets: active accounts other than the deleted one", () => {
    expect(transferTargets([root, off, member], member).map((x) => x.id)).toEqual(["a1"]);
  });
});

describe("search and order", () => {
  test("matches name and email, accents and case ignored", () => {
    const x = u("x", "user", 1, { first_name: "Søren", last_name: "Berg", email: "soren@ex.com" });
    expect(matchesAccount(x, "soren")).toBe(true);
    expect(matchesAccount(x, "SOREN@")).toBe(true);
    expect(matchesAccount(x, "bob")).toBe(false);
    expect(matchesAccount(x, "  ")).toBe(true);
  });

  test("admins first, then by name", () => {
    const list = sortAccounts([u("b", "user", 1, { first_name: "Zo\u00e9" }), u("c", "admin", 1, { first_name: "Yann" }), u("d", "user", 1, { first_name: "Alix" })]);
    expect(list.map((x) => x.id)).toEqual(["c", "d", "b"]);
  });
});

describe("assignment (desired state)", () => {
  const node = [
    { name: "web", kind: "vm" as const, quota: 5, owner: "bob@ex.com" },
    { name: "db", kind: "ct" as const, owner: null },
    { name: "lab", kind: "vm" as const, quota: 3, owner: "me@ex.com" },
  ];

  test("keeps machines of other nodes checked", () => {
    const rows = assignRows(node, ["lab", "far-away"], "me@ex.com");
    expect(rows.map((r) => [r.name, r.here, r.checked])).toEqual([
      ["db", true, false],
      ["lab", true, true],
      ["web", true, false],
      ["far-away", false, true],
    ]);
    expect(rows.find((r) => r.name === "web")!.owner).toBe("bob@ex.com");
    expect(rows.find((r) => r.name === "lab")!.owner).toBe(null);
  });

  test("payload: checked rows only, unknown quota omitted", () => {
    const rows = assignRows(node, ["lab", "far-away"], "me@ex.com");
    rows.find((r) => r.name === "db")!.checked = true;
    expect(assignPayload(rows)).toEqual({ vms: [{ vm: "db" }, { vm: "lab", quota: 3 }, { vm: "far-away" }] });
  });

  test("quota parsing", () => {
    expect(parseQuota("")).toBe(null);
    expect(parseQuota(" 7 ")).toBe(7);
    expect(parseQuota("0")).toBe(0);
    expect(parseQuota("100")).toBe(100);
    expect(parseQuota("101")).toBeNaN();
    expect(parseQuota("2.5")).toBeNaN();
    expect(parseQuota("-1")).toBeNaN();
  });
});
