// audit.ts - Journal d'audit + webhooks.
import { AUDIT_FILE, WEBHOOK_URL } from "./config.js";
import { clientIp } from "./ratelimit.js";
import { appendFileSync, existsSync, statSync, renameSync } from "node:fs";

export function audit(action: string, target: string, detail: string, req?: Request): void {
  if (!AUDIT_FILE) return;
  try {
    // Simple rotation: beyond 5 MB, the old log becomes .old (one generation).
    try {
      if (existsSync(AUDIT_FILE) && statSync(AUDIT_FILE).size > 5 * 1024 * 1024) {
        renameSync(AUDIT_FILE, AUDIT_FILE + ".old");
      }
    } catch {}
    appendFileSync(
      AUDIT_FILE,
      JSON.stringify({ t: new Date().toISOString(), action, target, detail, ip: req ? clientIp(req) : undefined }) + "\n"
    );
  } catch (e: any) {
    console.error("[audit] write failed: " + (e?.message ?? e));
  }
}

// Same journal for the SSH proxy (no HTTP Request: IP passed in clear).
export function auditIp(action: string, target: string, detail: string, ip?: string): void {
  if (!AUDIT_FILE) return;
  try {
    try {
      if (existsSync(AUDIT_FILE) && statSync(AUDIT_FILE).size > 5 * 1024 * 1024) {
        renameSync(AUDIT_FILE, AUDIT_FILE + ".old");
      }
    } catch {}
    appendFileSync(
      AUDIT_FILE,
      JSON.stringify({ t: new Date().toISOString(), action, target, detail, ip }) + "\n"
    );
  } catch (e: any) {
    console.error("[audit] write failed: " + (e?.message ?? e));
  }
}

export function notify(event: string, data: Record<string, unknown>): void {
  if (!WEBHOOK_URL) return;
  fetch(WEBHOOK_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event, t: new Date().toISOString(), ...data }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

// ---------- jobs longs (backups, migrations) ----------