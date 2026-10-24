// mailer.ts - Best-effort sending (invitation, reset, assignment).
import { APP_URL, INVITE_TTL_LABEL, RESET_TTL_LABEL } from "./config.js";
import { smtpConfigFromEnv, sendMail, inviteMail, resetMail, assignedMail } from "./smtp.js";

export async function sendInvite(email: string, raw: string): Promise<void> {
  const cfg = smtpConfigFromEnv();
  if (!cfg) {
    console.error("[smtp] not configured - forward the invite manually to " + email);
    return;
  }
  const m = inviteMail(APP_URL, email, raw, INVITE_TTL_LABEL);
  try {
    await sendMail(cfg, email, m.subject, m.text, m.html);
  } catch (e: any) {
    console.error("[smtp] invite failed (" + email + "): " + (e?.message ?? e));
  }
}

export async function sendReset(email: string, raw: string): Promise<void> {
  const cfg = smtpConfigFromEnv();
  if (!cfg) {
    console.error("[smtp] not configured - reset requested for " + email + " (no mail sent)");
    return;
  }
  const m = resetMail(APP_URL, email, raw, RESET_TTL_LABEL);
  try {
    await sendMail(cfg, email, m.subject, m.text, m.html);
  } catch (e: any) {
    console.error("[smtp] reset failed (" + email + "): " + (e?.message ?? e));
  }
}

/** VM assignment: best-effort mail to the recipient account (never blocking). */
export async function sendAssigned(email: string, displays: string[]): Promise<boolean> {
  if (!displays.length) return false;
  const cfg = smtpConfigFromEnv();
  if (!cfg) {
    console.error("[smtp] not configured - forward the assignment manually to " + email + " (" + displays.join(", ") + ")");
    return false;
  }
  const m = assignedMail(APP_URL, email, displays);
  try {
    await sendMail(cfg, email, m.subject, m.text, m.html);
    return true;
  } catch (e: any) {
    console.error("[smtp] assignment failed (" + email + "): " + (e?.message ?? e));
    return false;
  }
}

// Passwordless VNC/SPICE (security = ephemeral token + TLS + login): if the VM
// XML sets a passwd (manual import, virt-manager…), remove it. Persisted via
// `virsh define` (takes effect on next boot) + live clear via the QEMU monitor
// for a running VM (`change vnc password ""` disables auth). Returns the XML