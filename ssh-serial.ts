// SSH proxy → serial console (`virsh console --force <uuid>`).
// Fake SSH server (`ssh2` lib) embedded in the kisavm process:
// the SSH username is the VM uuidv4 (stable, never renamed - not the
// display name), auth is by public key of an active panel account assigned to
// this VM. 1 session = 1 console (--force steals the console, like the panel
// serial button).
import { Server } from "ssh2";
import { readFileSync } from "node:fs";

export interface SshSerialUser {
  id: string;
  email: string;
}

export interface SshSerialOpts {
  host: string;
  port: number;
  hostKeyFile: string;
  banner: string;
  lookupKeyOwner: (keyB64: string) => SshSerialUser | null;
  ownerOfVm: (vm: string) => string | null;
  virshArgs: (vm: string) => string[];
  audit: (action: string, target: string, detail: string, ip?: string) => void;
  notify?: (event: string, data: Record<string, unknown>) => void;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// IP anti-bruteforce shared with the API (same policy: 10 failures/min → 5 min ban).
const fails = new Map<string, { n: number; resetAt: number; banUntil: number }>();
function banned(ip: string): boolean {
  const st = fails.get(ip);
  return !!st && st.banUntil > Date.now();
}
function noteFail(ip: string): void {
  const now = Date.now();
  const st = fails.get(ip);
  const s = st && st.resetAt > now ? st : { n: 0, resetAt: now + 60_000, banUntil: 0 };
  s.n++;
  if (s.n >= 10) s.banUntil = now + 5 * 60_000;
  fails.set(ip, s);
}
function noteOk(ip: string): void {
  fails.delete(ip);
}

export function startSshSerialProxy(opts: SshSerialOpts): Server {
  const hostKeys = [readFileSync(opts.hostKeyFile)];
  const server = new Server({ hostKeys }, (client: any, info: any) => {
    const ip: string = info?.ip ?? "unknown";
    let authedUser: SshSerialUser | null = null;
    let authedVm = "";

    client.on("authentication", (ctx: any) => {
      if (banned(ip)) {
        opts.audit("ssh-login", ctx.username ?? "?", "rejected (IP ban)", ip);
        return ctx.reject();
      }
      // Pubkey only: everything else is rejected (no password).
      if (ctx.method !== "publickey" || !ctx.key?.data) {
        noteFail(ip);
        opts.audit("ssh-login", ctx.username ?? "?", `rejected (method ${ctx.method}, pubkey required)`, ip);
        return ctx.reject(["publickey"]);
      }
      // Username = VM uuidv4 (not the display name: renamable, ambiguous).
      const vm = String(ctx.username ?? "");
      if (!UUID_RE.test(vm)) {
        noteFail(ip);
        opts.audit("ssh-login", vm || "?", "rejected (VM UUID required, not display name)", ip);
        return ctx.reject();
      }
      const b64: string = ctx.key.data.toString("base64");
      const owner = opts.lookupKeyOwner(b64);
      if (!owner) {
        noteFail(ip);
        opts.audit("ssh-login", vm, "rejected (unknown key or disabled account)", ip);
        return ctx.reject();
      }
      const vmOwner = opts.ownerOfVm(vm);
      if (vmOwner !== owner.id) {
        noteFail(ip);
        opts.audit("ssh-login", vm, `rejected (${owner.email} not assigned)`, ip);
        return ctx.reject();
      }
      noteOk(ip);
      authedUser = owner;
      authedVm = vm;
      opts.audit("ssh-login", vm, `ok (${owner.email})`, ip);
      try {
        opts.notify?.("ssh.login", { vm, email: owner.email, ip });
      } catch {}
      ctx.accept();
    });

    client.on("ready", () => {
      // No TCP forwarding: only 'session' is listened for (direct-tcpip is
      // automatically rejected with ADMINISTRATIVELY_PROHIBITED).
      client.on("session", (accept: any, reject: any) => {
        const session = accept();
        session.on("pty", (acceptPty: any) => {
          try { acceptPty?.(); } catch {}
        });
        session.on("shell", (acceptShell: any) => {
          const stream = acceptShell();
          void runSerialBridge(stream, authedVm, authedUser!, ip, opts);
        });
        // exec + sftp cleanly refused in phase 1.
        session.on("exec", (_accept: any, rejectExec: any) => {
          try {
            if (typeof rejectExec === "function") rejectExec();
            else streamFail(session, "exec denied (serial shell only)\r\n");
          } catch {}
          opts.audit("ssh-session", authedVm, `exec denied (${authedUser?.email})`, ip);
        });
        session.on("sftp", (_accept: any, rejectSftp: any) => {
          try {
            if (typeof rejectSftp === "function") rejectSftp();
          } catch {}
          opts.audit("ssh-session", authedVm, `sftp denied (${authedUser?.email})`, ip);
        });
        (session as any).on("subsystem", (_accept: any, rejectSub: any) => {
          try {
            if (typeof rejectSub === "function") rejectSub();
          } catch {}
          opts.audit("ssh-session", authedVm, `subsystem denied (${authedUser?.email})`, ip);
        });
      });
    });

    client.on("error", () => {
      try { client.end(); } catch {}
    });
  });

  server.on("error", (e: any) => {
    console.error("[ssh-serial] listener error: " + (e?.message ?? e));
  });

  server.listen(opts.port, opts.host, () => {
    console.error(`[ssh-serial] serial proxy on ${opts.host}:${opts.port} (SSH user = VM uuid, pubkey only)`);
  });
  return server;
}

function streamFail(session: any, msg: string): void {
  // Fallback if the client offers no reject callback (should not happen).
  try { session.close(); } catch {}
  void msg;
}

async function runSerialBridge(
  stream: any, vm: string, user: SshSerialUser, ip: string, opts: SshSerialOpts
): Promise<void> {
  const dec = new TextDecoder();
  let proc: any = null;
  try {
    proc = Bun.spawn(opts.virshArgs(vm), { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  } catch (e: any) {
    try { stream.write("\r\n[cannot start virsh console: " + (e?.message ?? e) + "]\r\n"); } catch {}
    try { stream.exit(1); } catch {}
    try { stream.close(); } catch {}
    opts.audit("ssh-session", vm, `spawn failed (${user.email}): ${e?.message ?? e}`, ip);
    return;
  }
  opts.audit("ssh-session", vm, `console opened (${user.email})`, ip);
  try { opts.notify?.("ssh.session", { vm, email: user.email, ip }); } catch {}

  try {
    stream.write(
      `VM-serial-proxy ${vm} - serial console, not a real SSH shell\r\n` +
      `(--force: you take over the console, the other session is disconnected.\r\n` +
      ` exit = log out of the guest (console stays). Ctrl+] then Enter = detach (guest stays logged in).)\r\n`
    );
    if (opts.banner) stream.write(opts.banner + "\r\n");
  } catch {}

  let errText = "";
  (async () => {
    try { errText = await new Response(proc.stderr).text(); } catch {}
  })();
  (async () => {
    try {
      for await (const chunk of proc.stdout) {
        try { stream.write(dec.decode(chunk as Uint8Array, { stream: true })); }
        catch { break; }
      }
    } catch {}
  })();

  stream.on("data", (d: Buffer) => {
    try {
      const sink = proc.stdin as any;
      sink.write(typeof d === "string" ? d : (d as unknown as Uint8Array));
    } catch {}
  });
  const onClose = () => {
    serialDetach(proc);
    opts.audit("ssh-session", vm, `console closed (${user.email})`, ip);
  };
  stream.on("close", onClose);

  const code = await proc.exited.catch(() => -1);
  try { stream.removeListener("close", onClose); } catch {}
  if (errText.trim()) {
    try { stream.write("\r\n[virsh console: " + errText.trim().split("\n").slice(0, 3).join(" | ") + "]\r\n"); } catch {}
  } else if (code !== 0) {
    try { stream.write("\r\n[console closed (exit " + code + ") - Ctrl+] to detach]\r\n"); } catch {}
  }
  opts.audit("ssh-session", vm, `console closed exit=${code} (${user.email})`, ip);
  try { stream.exit(typeof code === "number" ? code : 0); } catch {}
  try { stream.close(); } catch {}
  // No kill here: stream close → serialDetach() (clean Ctrl+] detach).
}

// Clean detach: Ctrl+] (virsh escape) then safety kill -
// same logic as /ws/serial (the `virsh console` child of `script`
// would otherwise survive orphaned and keep the console busy).
function serialDetach(proc: any): void {
  if (!proc) return;
  try {
    (proc.stdin as any)?.write("\x1d");
  } catch {}
  setTimeout(() => {
    try { proc.kill(); } catch {}
  }, 500);
}
