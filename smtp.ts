// Minimal SMTP client (native Bun, zero deps): invitation + password reset.
// Modes: ssl (465, implicit TLS), starttls (587, upgrade via socket.upgradeTLS),
// off (25/local, no encryption). AUTH LOGIN if SMTP_USER/SMTP_PASS are set.
// Best-effort: errors are logged, the admin gets the URL in the API response.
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
    from: env.SMTP_FROM ?? `vm-manager <noreply@${host}>`,
    tls: env.SMTP_TLS === "ssl" ? "ssl" : env.SMTP_TLS === "off" ? "off" : "starttls",
  };
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64");

/** Email contents (pure, tested in test.ts). */
export function emailChangeMail(newEmail: string, code: string): { subject: string; text: string } {
  return {
    subject: "Confirm your new VM Manager email",
    text:
      `Hello,\n\nAn email change to ${newEmail} was requested on VM Manager.\n` +
      `Here is your confirmation code (valid 15 minutes, 5 attempts maximum):\n${code}\n\n` +
      `If you did not make this request, ignore this message.\n`,
  };
}

export function inviteMail(appUrl: string, email: string, token: string): { subject: string; text: string } {
  const link = `${appUrl.replace(/\/$/, "")}/#/set-password?token=${token}`;
  return {
    subject: "Your VM Manager access",
    text:
      `Hello,\n\nA VM Manager account was created for ${email}.\n` +
      `Set your password (12 characters minimum) via this link (valid 7 days, single use):\n${link}\n\n` +
      `If you did not make this request, ignore this message.\n`,
  };
}

export function resetMail(appUrl: string, email: string, token: string): { subject: string; text: string } {
  const link = `${appUrl.replace(/\/$/, "")}/#/set-password?token=${token}`;
  return {
    subject: "Reset your VM Manager password",
    text:
      `Hello,\n\nA password reset was requested for ${email}.\n` +
      `Choose a new password via this link (valid 1 hour, single use):\n${link}\n\n` +
      `If you did not make this request, ignore this message.\n`,
  };
}

/** An admin reserves a VM for you: it is up to you to install the software (pending install). */
export function pendingMail(appUrl: string, email: string, display: string, specs: string, pendingId: string): { subject: string; text: string } {
  const link = `${appUrl.replace(/\/$/, "")}/#/setup/${pendingId}`;
  return {
    subject: `Set up your VM '${display}' (VM Manager)`,
    text:
      `Hello,\n\nA machine '${display}' (${specs}) was reserved for ${email}.\n` +
      `It is up to you to set up the software (ISO or cloud install) via this link:\n${link}\n\n` +
      `If this does not concern you, ignore this message.\n`,
  };
}

/** One or more existing VMs have just been assigned to an account. */
export function assignedMail(appUrl: string, email: string, displays: string[]): { subject: string; text: string } {
  const link = `${appUrl.replace(/\/$/, "")}/#/machines`;
  const list = displays.map((d) => `- ${d}`).join("\n");
  const plural = displays.length > 1;
  return {
    subject: plural ? `${displays.length} VMs have been assigned to you (VM Manager)` : `VM '${displays[0] ?? "?"}' has been assigned to you (VM Manager)`,
    text:
      `Hello,\n\n${plural ? `The following machines have just been assigned to you` : `The following machine has just been assigned to you`} (${email}):\n${list}\n\n` +
      `Find them in the panel:\n${link}\n\n` +
      `If this does not concern you, ignore this message.\n`,
  };
}

function buildMessage(from: string, to: string, subject: string, text: string): string {
  const id = randomBytes(8).toString("hex");
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${id}@vm-manager>`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset=utf-8`,
    `Content-Transfer-Encoding: 8bit`,
    ``,
    text,
  ];
  // Dot-stuffing (lines starting with a dot).
  return lines.join("\r\n").replace(/\r\n\./g, "\r\n..") + "\r\n";
}

interface Sock {
  write(d: string): void;
  end(): void;
}

export async function sendMail(cfg: SmtpConfig, to: string, subject: string, text: string, timeoutMs = 15000): Promise<void> {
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
  // Possibly multiline response (250-... then 250 ...).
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
      "SMTP connection"
    );
    const greet = await readReply();
    if (greet.code !== 220) throw new Error("unexpected SMTP banner: " + greet.text);
    let ehlo = await cmd(`EHLO vm-manager`, [250]);
    if (cfg.tls === "starttls") {
      if (!/STARTTLS/i.test(ehlo)) throw new Error("STARTTLS not offered by the server (set SMTP_TLS=off if plaintext is intended)");
      await cmd("STARTTLS", [220]);
      if (typeof sock.upgradeTLS !== "function") throw new Error("upgradeTLS unavailable in this Bun");
      await sock.upgradeTLS({ serverName: cfg.host });
      ehlo = await cmd("EHLO vm-manager", [250]);
    }
    if (cfg.tls === "off") console.error("[smtp] sending in plaintext (SMTP_TLS=off); reserve for the local relay");
    if (cfg.user) {
      if (!/AUTH/i.test(ehlo)) throw new Error("AUTH not offered by the server");
      await cmd("AUTH LOGIN", [334]);
      await cmd(b64(cfg.user), [334]);
      await cmd(b64(cfg.pass), [235]);
    }
    await cmd(`MAIL FROM:<${extractAddr(cfg.from)}>`, [250]);
    await cmd(`RCPT TO:<${to.trim()}>`, [250, 251]);
    await cmd("DATA", [354]);
    (sock as Sock).write(buildMessage(cfg.from, to.trim(), subject, text) + ".\r\n");
    const r = await readReply();
    if (r.code !== 250) throw new Error("send refused: " + r.text);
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
