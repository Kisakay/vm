/**
 * Pure rules of #/accounts (tested in accounts-logic.test.ts): who may be
 * demoted / disabled / deleted (client mirror of server/src/routes/users.rs,
 * the server stays the judge), search, and the desired-state payload of
 * `PUT /api/users/:id/vms`.
 */
import type { UserAccount } from "../../core/types.js";

export type AccountRole = "admin" | "user";

export function fullName(u: Pick<UserAccount, "first_name" | "last_name">): string {
  return ((u.first_name || "") + " " + (u.last_name || "")).trim();
}

export function roleOf(u: Pick<UserAccount, "role">): AccountRole {
  return u.role === "admin" ? "admin" : "user";
}

export function isActive(u: Pick<UserAccount, "active">): boolean {
  return Number(u.active) === 1;
}

/** Active admins (a disabled admin does not count, like `count_admins()`). */
export function activeAdmins(users: readonly UserAccount[]): number {
  return users.filter((u) => roleOf(u) === "admin" && isActive(u)).length;
}

/** Would removing admin rights from `u` leave no active admin? */
export function isLastAdmin(users: readonly UserAccount[], u: UserAccount): boolean {
  return roleOf(u) === "admin" && isActive(u) && activeAdmins(users) <= 1;
}

/** Why an action is refused (i18n key suffix), or null when allowed. */
export type Refusal = "self" | "last_admin" | null;

export function canDemote(users: readonly UserAccount[], u: UserAccount, meId: string): Refusal {
  if (roleOf(u) !== "admin") return null;
  if (u.id === meId) return "self";
  return isLastAdmin(users, u) ? "last_admin" : null;
}

export function canDisable(users: readonly UserAccount[], u: UserAccount, meId: string): Refusal {
  if (u.id === meId) return "self";
  return isLastAdmin(users, u) ? "last_admin" : null;
}

export function canDelete(users: readonly UserAccount[], u: UserAccount, meId: string): Refusal {
  return canDisable(users, u, meId);
}

/** Accounts that can receive another account's machines (active, not itself). */
export function transferTargets(users: readonly UserAccount[], u: UserAccount): UserAccount[] {
  return users.filter((o) => o.id !== u.id && isActive(o));
}

/** Case- and accent-insensitive search on name and email. */
export function matchesAccount(u: UserAccount, q: string): boolean {
  const norm = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
  const needle = norm(q.trim());
  if (!needle) return true;
  return norm(fullName(u) + " " + u.email).includes(needle);
}

/** Admins first, then by display name. */
export function sortAccounts(users: readonly UserAccount[]): UserAccount[] {
  return [...users].sort((a, b) => {
    const r = Number(roleOf(b) === "admin") - Number(roleOf(a) === "admin");
    if (r) return r;
    return (fullName(a) || a.email).localeCompare(fullName(b) || b.email);
  });
}

// ------------------------------------------------------------ assignment

export interface AssignRow {
  name: string;
  kind: "vm" | "ct" | "other";
  /** On the node shown in the inventory (else: assigned, lives elsewhere). */
  here: boolean;
  checked: boolean;
  /** Backup (VM) / snapshot (container) quota; null = unknown, keep the server's. */
  quota: number | null;
  /** Current owner (email) when another account has it. */
  owner: string | null;
}

export interface NodeMachine {
  name: string;
  kind: "vm" | "ct";
  quota?: number | null;
  owner?: string | null;
}

/**
 * Rows of the assignment dialog: every machine of the node, plus the
 * account's machines that are not on it (other nodes) - those must stay
 * in the payload, the PUT is a desired state and would release them.
 */
export function assignRows(machines: readonly NodeMachine[], assigned: readonly string[], email: string): AssignRow[] {
  const mine = new Set(assigned);
  const rows: AssignRow[] = machines.map((m) => ({
    name: m.name,
    kind: m.kind,
    here: true,
    checked: mine.has(m.name),
    quota: typeof m.quota === "number" && Number.isFinite(m.quota) ? m.quota : null,
    owner: m.owner && m.owner !== email ? m.owner : null,
  }));
  const seen = new Set(machines.map((m) => m.name));
  for (const name of assigned) if (!seen.has(name)) rows.push({ name, kind: "other", here: false, checked: true, quota: null, owner: null });
  return rows.sort((a, b) => Number(b.here) - Number(a.here) || a.name.localeCompare(b.name));
}

/** Quota field text → 0..100, null when empty (keep), NaN when invalid. */
export function parseQuota(raw: string): number | null {
  const s = raw.trim();
  if (!s) return null;
  if (!/^\d{1,3}$/.test(s)) return Number.NaN;
  const n = Number(s);
  return n <= 100 ? n : Number.NaN;
}

/** `{ vms: [{ vm, quota? }] }` - quota omitted when unknown (server keeps it). */
export function assignPayload(rows: readonly AssignRow[]): { vms: Array<{ vm: string; quota?: number }> } {
  return {
    vms: rows
      .filter((r) => r.checked)
      .map((r) => (r.quota === null || Number.isNaN(r.quota) ? { vm: r.name } : { vm: r.name, quota: r.quota })),
  };
}
