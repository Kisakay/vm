// onboarding.ts - First boot.
import { bad } from "./respond.js";
import { clientIp, onboardLimited, onboardNoteFail, setupTokens, validSetupToken } from "./ratelimit.js";
import { udb } from "./store.js";
import { countAdmins, getMeta, setMeta, createUser, setUserProfile, setUserPassword, getUserByEmail } from "../users.js";
import { isValidEmail, passwordPolicy, validateProfileName } from "../lib.js";
import { probeHv } from "./probe.js";
import { hvKeyFile } from "./exec.js";
import { reloadHVs, validateHvInput } from "./hv-mgmt.js";
import { audit } from "./audit.js";
import { randomBytes } from "node:crypto";
import type { HV } from "./types.js";
import { deleteUserTokens, getHypervisor, setHypervisorActive, updateHypervisor } from "../users.js";

export function needAdmin(): boolean {
  try {
    if (!udb()) return false;
    return countAdmins() === 0;
  } catch {
    return false;
  }
}

/** Onboarding required? (never done AND no admin in DB). */
export function onboardingNeeded(): boolean {
  try {
    if (!udb()) return false;
    return getMeta("onboarded") !== "1" && countAdmins() === 0;
  } catch {
    return false;
  }
}

export async function onboardingRoute(p: string, req: Request): Promise<Response | null> {
  const d = udb();
  if (!d) return bad("accounts disabled", 503);
  const ip = clientIp(req);
  if (onboardLimited(ip)) return bad("too many attempts, try again in an hour", 429);
  const b = (await req.json().catch(() => ({}))) as any;

  if (p === "/api/onboarding/admin") {
    if (!onboardingNeeded()) {
      onboardNoteFail(ip);
      return bad("onboarding already done", 409);
    }
    const first = String(b.first_name ?? "");
    const last = String(b.last_name ?? "");
    const email = String(b.email ?? "").trim().toLowerCase();
    if (validateProfileName(first) || validateProfileName(last)) {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email || "?", "invalid first/last name", req);
      return bad("invalid first/last name (1-64 characters)", 400);
    }
    if (!isValidEmail(email)) {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email || "?", "invalid email", req);
      return bad("invalid email", 400);
    }
    const pol = passwordPolicy(String(b.password ?? ""));
    if (pol) {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email, "password refused: " + pol, req);
      return bad(pol, 400);
    }
    if (getUserByEmail(email)) {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email, "account exists", req);
      return bad("account exists", 409);
    }
    let u;
    try {
      u = createUser(email, "admin");
    } catch {
      onboardNoteFail(ip);
      audit("onboard-admin-fail", email, "account exists (race)", req);
      return bad("account exists", 409);
    }
    setUserProfile(u.id, first, last);
    setUserPassword(u.id, await Bun.password.hash(String(b.password)));
    deleteUserTokens(u.id);
    const setup = randomBytes(24).toString("hex");
    setupTokens.set(setup, Date.now() + 3600_000);
    audit("onboard-admin", u.email, "first admin created", req);
    return Response.json({ ok: true, user: { id: u.id, email: u.email }, setupToken: setup });
  }

  if (p === "/api/onboarding/hypervisor") {
    const setup = String(b.setupToken ?? "");
    if (!validSetupToken(setup)) {
      onboardNoteFail(ip);
      return bad("invalid or expired setup session", 403);
    }
    const v = validateHvInput({
      name: String(b.name ?? "default"),
      uri: String(b.uri ?? ""),
      ssh: String(b.ssh ?? ""),
      pool: String(b.pool ?? "default"),
    });
    if (typeof v === "string") {
      onboardNoteFail(ip);
      return bad(v, 400);
    }
    const hv: HV = { id: "legacy", name: v.name, uri: v.uri, ssh: v.ssh, pool: v.pool, remote: v.uri !== "" };
    // Probe BEFORE writing: never overwrite legacy with a dead endpoint
    // (otherwise the panel is fully broken - 2026-10-10 incident).
    // Both virsh AND ssh required (ssh is used for ISO listing, backups…); local:
    // sshOk is true by construction when no ssh is configured.
    const t = await probeHv(hv.uri, hv.ssh, hvKeyFile(hv));
    if (!t.virshOk || !t.sshOk) {
      // No rate limit here: a network failure is not an auth attempt.
      audit("onboard-hv-fail", v.name, t.error || "unreachable", req);
      return bad("hypervisor unreachable: " + (t.error || "check URI/SSH"), 502);
    }
    try {
      const ex = getHypervisor("legacy");
      if (ex) {
        updateHypervisor("legacy", { name: v.name, uri: v.uri, ssh: v.ssh, pool: v.pool });
      } else {
        d.query("INSERT INTO hypervisors(id, name, uri, ssh, pool, active, created_at) VALUES(?,?,?,?,?,?,?)").run(
          "legacy", v.name, v.uri, v.ssh, v.pool, 0, Date.now()
        );
      }
    } catch (e: any) {
      return bad("save failed: " + (e?.message ?? e), 500);
    }
    // Active iff reachable AND trusted (local = nothing to check; remote =
    // known_hosts, otherwise activation via the Nodes page after onboarding).
    setHypervisorActive("legacy", !hv.remote || t.trusted);
    reloadHVs();
    audit("onboard-hv", v.name, `${v.uri || "local"} (virsh:ok)`, req);
    return Response.json({ ok: true, test: t });
  }

  if (p === "/api/onboarding/finish") {
    const setup = String(b.setupToken ?? "");
    if (!validSetupToken(setup)) {
      onboardNoteFail(ip);
      return bad("invalid or expired setup session", 403);
    }
    setupTokens.delete(setup);
    setMeta("onboarded", "1");
    audit("onboard", "onboarding", "completed", req);
    return Response.json({ ok: true });
  }

  return null;
}
