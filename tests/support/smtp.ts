// Minimal SMTP client (native Bun, zero deps): invitation + password reset.
// Modes: ssl (465, implicit TLS), starttls (587, upgrade via socket.upgradeTLS),
// off (25/local, no encryption). AUTH LOGIN if SMTP_USER/SMTP_PASS are set.
// Best-effort: errors are logged, the admin gets the URL from the API response.
import { randomBytes } from "node:crypto";

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
  tls: "ssl" | "starttls" | "off";
}

export function smtpConfigFromEnv(env: NodeJS.ProcessEnv = process.env): SmtpConfig | null {
  const host = (env.SMTP_HOST ?? "").trim();
  if (!host) return null;
  const port = Number(env.SMTP_PORT ?? (env.SMTP_TLS === "ssl" ? 465 : env.SMTP_TLS === "off" ? 25 : 587));
  return {
    host,
    port,
    user: env.SMTP_USER ?? "",
    pass: env.SMTP_PASS ?? "",
    from: env.SMTP_FROM ?? `KisaVM <noreply@${host}>`,
    tls: env.SMTP_TLS === "ssl" ? "ssl" : env.SMTP_TLS === "off" ? "off" : "starttls",
  };
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

const escHtml = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface MailContent {
  subject: string;
  /** Plain-text version (fallback + text clients). */
  text: string;
  /** HTML version (layout, buttons). */
  html: string;
}

/** Clean base URL for links (never any whitespace → never %20). */
function baseUrl(appUrl: string): string {
  return appUrl.trim().replace(/\/$/, "");
}

/**
 * Single-use link. Deliberately short (`/r/<token>` → 302 to the SPA page):
 * long `#/set-password?token=<64 hex>` URLs got soft-wrapped by some mail
 * clients/relays, and clicking the wrapped text truncated the token →
 * "invalid or expired link". 16-byte tokens keep the whole link < 78 chars.
 */
function recoveryLink(appUrl: string, token: string): string {
  return `${baseUrl(appUrl)}/r/${token}`;
}

/** Shared HTML shell (100% inline styles, mail-client compatible). */
function mailShell(subject: string, body: string): string {
  return (
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>' +
    '<body style="margin:0;padding:0;background:#eef2f7;font-family:-apple-system,\'Segoe UI\',Roboto,Helvetica,Arial,sans-serif;">' +
    '<div style="max-width:600px;margin:0 auto;padding:32px 16px;">' +
    '<div style="background:#0f172a;border-radius:12px 12px 0 0;padding:20px 28px;">' +
    '<div style="color:#ffffff;font-size:18px;font-weight:700;letter-spacing:-0.01em;">KisaVM</div>' +
    '<div style="color:#94a3b8;font-size:12.5px;margin-top:2px;">' +
    escHtml(subject) +
    "</div></div>" +
    '<div style="background:#ffffff;border-radius:0 0 12px 12px;padding:28px;color:#334155;font-size:14.5px;line-height:1.6;">' +
    body +
    "</div>" +
    '<div style="color:#94a3b8;font-size:12px;text-align:center;margin-top:16px;">Automated email - do not reply.</div>' +
    "</div></body></html>"
  );
}

/** Action button (single-use links / panel access). */
function mailBtn(href: string, label: string): string {
  return (
    '<div style="margin:24px 0 8px;"><a href="' +
    escHtml(href) +
    '" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 24px;border-radius:8px;">' +
    escHtml(label) +
    "</a></div>"
  );
}

/** Code to copy (email change). */
function mailCode(code: string): string {
  return (
    '<div style="margin:20px 0;text-align:center;"><span style="display:inline-block;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:28px;font-weight:700;letter-spacing:8px;background:#f1f5f9;border:1px solid #e2e8f0;border-radius:10px;padding:12px 20px 12px 28px;color:#0f172a;">' +
    escHtml(code) +
    "</span></div>"
  );
}

const mailIgnore = "<p>If you did not request this, ignore this message.</p>";

/** Mail contents (pure, tested in test.ts). */
export function emailChangeMail(newEmail: string, code: string): MailContent {
  return {
    subject: "Confirm your new KisaVM email",
    text:
      `Hello,\n\nAn email change to ${newEmail} was requested on KisaVM.\n` +
      `Here is your confirmation code (valid 15 minutes, 5 attempts max):\n${code}\n\n` +
      `If you did not request this, ignore this message.\n`,
    html: mailShell(
      "Confirm your new KisaVM email",
      "<p>Hello,</p>" +
        "<p>An email change to <b>" +
        escHtml(newEmail) +
        "</b> was requested on KisaVM.</p>" +
        "<p>Here is your confirmation code (valid 15 minutes, 5 attempts max):</p>" +
        mailCode(code) +
        mailIgnore
    ),
  };
}

export function inviteMail(appUrl: string, email: string, token: string, validFor = "7 days"): MailContent {
  const link = recoveryLink(appUrl, token);
  return {
    subject: "Your KisaVM access",
    text:
      `Hello,\n\nA KisaVM account was created for ${email}.\n` +
      `Set your password (12 characters minimum) via this link (valid ${validFor}, single use):\n${link}\n\n` +
      `If you did not request this, ignore this message.\n`,
    html: mailShell(
      "Your KisaVM access",
      "<p>Hello,</p>" +
        "<p>A KisaVM account was created for <b>" +
        escHtml(email) +
        "</b>.</p>" +
        "<p>Set your password (12 characters minimum) via this link (valid " +
        escHtml(validFor) +
        ", single use):</p>" +
        mailBtn(link, "Set my password") +
        mailIgnore
    ),
  };
}

export function resetMail(appUrl: string, email: string, token: string, validFor = "24 hours"): MailContent {
  const link = recoveryLink(appUrl, token);
  return {
    subject: "Reset your KisaVM password",
    text:
      `Hello,\n\nA password reset was requested for ${email}.\n` +
      `Choose a new password via this link (valid ${validFor}, single use):\n${link}\n\n` +
      `If you did not request this, ignore this message.\n`,
    html: mailShell(
      "Reset your KisaVM password",
      "<p>Hello,</p>" +
        "<p>A password reset was requested for <b>" +
        escHtml(email) +
        "</b>.</p>" +
        "<p>Choose a new password via this link (valid " +
        escHtml(validFor) +
        ", single use):</p>" +
        mailBtn(link, "Choose a new password") +
        mailIgnore
    ),
  };
}

/** An admin reserves a VM for you: you install the software (pending install). */
export function pendingMail(appUrl: string, email: string, display: string, specs: string, pendingId: string): MailContent {
  const link = `${baseUrl(appUrl)}/#/setup/${pendingId}`;
  return {
    subject: `Set up your VM '${display}' (KisaVM)`,
    text:
      `Hello,\n\nA machine '${display}' (${specs}) was reserved for ${email}.\n` +
      `Configure the software (ISO or cloud install) via this link:\n${link}\n\n` +
      `If this isn't for you, ignore this message.\n`,
    html: mailShell(
      `Set up your VM '${display}' (KisaVM)`,
      "<p>Hello,</p>" +
        "<p>A machine <b>" +
        escHtml(display) +
        "</b> (" +
        escHtml(specs) +
        ") was reserved for <b>" +
        escHtml(email) +
        "</b>.</p>" +
        "<p>Configure the software (ISO or cloud install) via this link:</p>" +
        mailBtn(link, "Set up my VM") +
        "<p>If this isn't for you, ignore this message.</p>"
    ),
  };
}

/** One or more existing VMs were just assigned to an account. */
export function assignedMail(appUrl: string, email: string, displays: string[]): MailContent {
  const link = `${baseUrl(appUrl)}/#/machines`;
  const list = displays.map((d) => `- ${d}`).join("\n");
  const plural = displays.length > 1;
  const head = plural ? "The following machines were just assigned to you" : "The following machine was just assigned to you";
  return {
    subject: plural ? `${displays.length} VMs assigned to you (KisaVM)` : `VM '${displays[0] ?? "?"}' assigned to you (KisaVM)`,
    text:
      `Hello,\n\n${head} (${email}):\n${list}\n\n` +
      `Find them in the panel:\n${link}\n\n` +
      `If this isn't for you, ignore this message.\n`,
    html: mailShell(
      plural ? `${displays.length} VMs assigned to you (KisaVM)` : `VM '${displays[0] ?? "?"}' assigned to you (KisaVM)`,
      "<p>Hello,</p>" +
        "<p>" +
        escHtml(head) +
        " (<b>" +
        escHtml(email) +
        "</b>) :</p>" +
        "<ul>" +
        displays.map((d) => '<li style="font-family:ui-monospace,Menlo,Consolas,monospace;">' + escHtml(d) + "</li>").join("") +
        "</ul>" +
        "<p>Find them in the panel:</p>" +
        mailBtn(link, "View my machines") +
        "<p>If this isn't for you, ignore this message.</p>"
    ),
  };
}

function buildMessage(from: string, to: string, subject: string, text: string, html: string | null): string {
  const id = randomBytes(8).toString("hex");
  const head = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${id}@kisavm>`,
    `MIME-Version: 1.0`,
  ];
  // Multipart text + HTML (HTML alone would exclude text clients).
  const lines =
    html === null
      ? [
        ...head,
        `Content-Type: text/plain; charset=utf-8`,
        `Content-Transfer-Encoding: 8bit`,
        ``,
        text,
      ]
      : [
        ...head,
        `Content-Type: multipart/alternative; boundary="vm-${id}"`,
        ``,
        `--vm-${id}`,
        `Content-Type: text/plain; charset=utf-8`,
        `Content-Transfer-Encoding: 8bit`,
        ``,
        text,
        `--vm-${id}`,
        `Content-Type: text/html; charset=utf-8`,
        `Content-Transfer-Encoding: 8bit`,
        ``,
        html,
        `--vm-${id}--`,
      ];
  // Dot-stuffing (lines starting with a dot).
  return lines.join("\r\n").replace(/\r\n\./g, "\r\n..") + "\r\n";
}

interface Sock {
  write(d: string): void;
  end(): void;
}

export async function sendMail(cfg: SmtpConfig, to: string, subject: string, text: string, html: string | null = null, timeoutMs = 15000): Promise<void> {
  const withTimeout = <T>(p: Promise<T>, what: string): Promise<T> =>
    Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error("timeout " + what)), timeoutMs))]);
  let sock: any = null;
  const lineQueue: string[] = [];
  const waiters: Array<(l: string) => void> = [];
  let buf = "";
  let failed: Error | null = null;
  const onData = (d: Uint8Array) => {
    buf += Buffer.from(d).toString("utf8");
    let i: number;
    while ((i = buf.indexOf("\r\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const w = waiters.shift();
      if (w) w(line);
      else lineQueue.push(line);
    }
  };
  const nextLine = (): Promise<string> => {
    const q = lineQueue.shift();
    if (q !== undefined) return Promise.resolve(q);
    return new Promise<string>((res, rej) => {
      waiters.push(res);
      if (failed) rej(failed);
    });
  };
  // Possibly multiline reply (250-… then 250 …).
  const readReply = async (): Promise<{ code: number; text: string }> => {
    const lines: string[] = [];
    for (;;) {
      const line = await withTimeout(nextLine(), "SMTP read");
      lines.push(line);
      const m = line.match(/^(\d{3})([ -])/);
      if (m && m[2] === " ") return { code: Number(m[1]), text: lines.join("\n") };
      if (!m) throw new Error("invalid SMTP response: " + line);
    }
  };
  const cmd = async (c: string, expect: number[]): Promise<string> => {
    (sock as Sock).write(c + "\r\n");
    const r = await readReply();
    if (!expect.includes(r.code)) throw new Error(`SMTP ${c.split(" ")[0]} -> ${r.code} (expected ${expect.join("/")}): ${r.text}`);
    return r.text;
  };
  try {
    sock = await withTimeout(
      Bun.connect({
        hostname: cfg.host,
        port: cfg.port,
        tls: cfg.tls === "ssl" ? { serverName: cfg.host } : false,
        socket: { data: (_s: unknown, d: Uint8Array) => onData(d), error: (_s: unknown, e: Error) => { failed = e; }, open() {}, close() {} },
      } as unknown as Parameters<typeof Bun.connect>[0]),
      "SMTP connect"
    );
    const greet = await readReply();
    if (greet.code !== 220) throw new Error("unexpected SMTP banner: " + greet.text);
    let ehlo = await cmd(`EHLO kisavm`, [250]);
    if (cfg.tls === "starttls") {
      if (!/STARTTLS/i.test(ehlo)) throw new Error("STARTTLS not offered by server (use SMTP_TLS=off if plaintext is intended)");
      await cmd("STARTTLS", [220]);
      if (typeof sock.upgradeTLS !== "function") throw new Error("upgradeTLS unavailable in this Bun");
      await sock.upgradeTLS({ serverName: cfg.host });
      ehlo = await cmd("EHLO kisavm", [250]);
    }
    if (cfg.tls === "off") console.error("[smtp] plaintext send (SMTP_TLS=off) - local relay only");
    if (cfg.user) {
      if (!/AUTH/i.test(ehlo)) throw new Error("AUTH not offered by server");
      await cmd("AUTH LOGIN", [334]);
      await cmd(b64(cfg.user), [334]);
      await cmd(b64(cfg.pass), [235]);
    }
    await cmd(`MAIL FROM:<${extractAddr(cfg.from)}>`, [250]);
    await cmd(`RCPT TO:<${to.trim()}>`, [250, 251]);
    await cmd("DATA", [354]);
    (sock as Sock).write(buildMessage(cfg.from, to.trim(), subject, text, html) + ".\r\n");
    const r = await readReply();
    if (r.code !== 250) throw new Error("send rejected: " + r.text);
    try {
      (sock as Sock).write("QUIT\r\n");
    } catch {}
  } finally {
    try {
      sock?.end();
    } catch {}
  }
}

function extractAddr(from: string): string {
  const m = from.match(/<([^>]+)>/);
  return (m ? m[1] : from).trim();
}
