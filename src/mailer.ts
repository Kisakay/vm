// mailer.ts: Best-effort sends (invitation, reset, assignment).
import { APP_URL } from "./config.js";
import { smtpConfigFromEnv, sendMail, inviteMail, resetMail, assignedMail } from "../smtp.js";

export async function sendInvite(email: string, raw: string): Promise<void> {
  const cfg = smtpConfigFromEnv();
  if (!cfg) {
    console.error("[smtp] not configured; invitation to be forwarded manually for " + email);
    return;
  }
  const m = inviteMail(APP_URL, email, raw);
  try {
    await sendMail(cfg, email, m.subject, m.text, m.html);
  } catch (e: any) {
    console.error("[smtp] invitation impossible (" + email + "): " + (e?.message ?? e));
  }
}

export async function sendReset(email: string, raw: string): Promise<void> {
  const cfg = smtpConfigFromEnv();
  if (!cfg) {
    console.error("[smtp] not configured; reset requested for " + email + " (no mail sent)");
    return;
  }
  const m = resetMail(APP_URL, email, raw);
  try {
    await sendMail(cfg, email, m.subject, m.text, m.html);
  } catch (e: any) {
    console.error("[smtp] reset impossible (" + email + "): " + (e?.message ?? e));
  }
}

/** VM assignment(s): best-effort mail to the recipient account (never blocking). */
export async function sendAssigned(email: string, displays: string[]): Promise<boolean> {
  if (!displays.length) return false;
  const cfg = smtpConfigFromEnv();
  if (!cfg) {
    console.error("[smtp] not configured; assignment to be forwarded manually for " + email + " (" + displays.join(", ") + ")");
    return false;
  }
  const m = assignedMail(APP_URL, email, displays);
  try {
    await sendMail(cfg, email, m.subject, m.text, m.html);
    return true;
  } catch (e: any) {
    console.error("[smtp] cannot send assignment (" + email + "): " + (e?.message ?? e));
    return false;
  }
}

// VNC/SPICE without password (security = ephemeral token + TLS + login): if the VM
// XML sets a passwd (manual import, virt-manager...), we remove it. Persistent via
// `virsh define` (takes effect at next boot) + live clear via the QEMU monitor
// for a running VM (`change vnc password ""` disables auth). Returns the XML