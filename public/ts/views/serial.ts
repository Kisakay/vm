import { api } from "../api.js";
import { view, toast, logA } from "../ui.js";
import { t } from "../i18n/index.js";
import { ic, esc } from "../utils.js";
import { go } from "../nav.js";

// Local vendored UMD (/xterm/*, 100% local, loaded on demand).
declare const Terminal: any;
declare const FitAddon: any;

let cleanup: (() => void) | null = null;

export function stopSerial(): void {
  try {
    cleanup?.();
  } catch {
    /* already cleaned up */
  }
  cleanup = null;
}

function loadScript(src: string, global: string): Promise<void> {
  if ((window as any)[global]) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = src;
    s.onload = () => resolve();
    s.onerror = () => reject(new Error("script " + src));
    document.head.appendChild(s);
  });
}

export async function vSerial(name: string): Promise<void> {
  stopSerial();
  view(
    '<button class="backlink" data-back>' +
      ic("arrow-left") +
      t("d_back") +
      "</button>" +
      '<div class="dhead"><div class="grow"><h2>' +
      ic("terminal") +
      '<span class="mono">' +
      esc(name) +
      "</span></h2>" +
      '<div style="margin-top:10px;display:flex;gap:7px;flex-wrap:wrap"><span class="badge" id="serial-st">' +
      t("serial_connecting") +
      "</span></div></div>" +
      '<button class="btn btn-outline btn-sm" data-detach>' +
      ic("x") +
      t("serial_detach") +
      "</button></div>" +
      '<div class="card" style="margin-top:16px"><div class="card-c" style="padding:12px">' +
      '<div id="term" style="height:min(60vh,560px)"></div>' +
      "</div></div>" +
      '<p class="card-d">' +
      t("serial_hint") +
      "</p>"
  );
  document.querySelector("[data-back]")?.addEventListener("click", () => go("#/vm/" + encodeURIComponent(name)));
  document.querySelector("[data-detach]")?.addEventListener("click", () => {
    stopSerial();
    go("#/vm/" + encodeURIComponent(name));
  });

  const setSt = (txt: string, ok: boolean | null) => {
    const el = document.getElementById("serial-st");
    if (!el) return;
    el.textContent = txt;
    el.classList.toggle("badge-ok", ok === true);
  };
  const el = document.getElementById("term");
  if (!el) return;
  const h = attachTerminal(
    el,
    async () => (await api("/api/vms/" + encodeURIComponent(name) + "/serial-ticket", { method: "POST" })) as { path: string },
    (st, msg) => {
      if (st === "open") {
        setSt(t("st_running"), true);
        logA("serial console → " + name);
      } else if (st === "closed") setSt(t("serial_closed"), false);
      else {
        setSt(t("serial_fail") + " : " + (msg || ""), false);
        toast(t("serial_fail"), msg || "", false);
      }
    }
  );
  cleanup = () => h.stop();
}

export interface TermHandle {
  /** Closes the socket, disposes xterm, removes the resize listener. Idempotent. */
  stop(): void;
}

/**
 * xterm.js terminal bound to a ticketed text WebSocket (serial console of a
 * VM, shell of a container: same framing). Cleanup is armed before the first
 * await and every await re-checks it: leaving the page while xterm or the
 * ticket was loading used to open the WebSocket afterwards - an orphan
 * attach (exclusive for `virsh console`) plus a resize listener and a
 * terminal never freed.
 */
export function attachTerminal(
  el: HTMLElement,
  getTicket: () => Promise<{ path: string }>,
  onState: (st: "open" | "closed" | "fail", msg?: string) => void
): TermHandle {
  let alive = true;
  let ws: WebSocket | null = null;
  let term: any = null;
  let onResize: (() => void) | null = null;
  const stop = () => {
    alive = false;
    if (onResize) window.removeEventListener("resize", onResize);
    onResize = null;
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    ws = null;
    try {
      term?.dispose();
    } catch {
      /* already disposed */
    }
    term = null;
  };
  void (async () => {
    try {
      await loadScript("/xterm/xterm.js", "Terminal");
      await loadScript("/xterm/addon-fit.js", "FitAddon");
      if (!alive || !el.isConnected) return;
      term = new Terminal({
        cursorBlink: true,
        fontSize: 14,
        scrollback: 5000,
        theme: { background: "#09090b", foreground: "#e4e4e7", cursor: "#fafafa" },
      });
      const tm = term;
      const fit = new FitAddon.FitAddon();
      tm.loadAddon(fit);
      tm.open(el);
      fit.fit();
      onResize = () => {
        try {
          fit.fit();
        } catch {
          /* hidden container */
        }
      };
      window.addEventListener("resize", onResize);

      const j = await getTicket();
      if (!alive) return;
      const proto = location.protocol === "https:" ? "wss://" : "ws://";
      const sock = new WebSocket(proto + location.host + j.path);
      // Binary frames (Rust backend may relay raw bytes): ArrayBuffer, not Blob.
      sock.binaryType = "arraybuffer";
      ws = sock;
      tm.onData((d: string) => {
        try {
          if (sock.readyState === WebSocket.OPEN) sock.send(d);
        } catch {
          /* socket closed */
        }
      });
      sock.onopen = () => {
        if (alive) onState("open");
      };
      sock.onmessage = (ev: MessageEvent) => {
        try {
          tm.write(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
        } catch {
          /* terminal closed */
        }
      };
      sock.onclose = () => {
        if (alive) onState("closed");
      };
      sock.onerror = () => {
        try {
          sock.close();
        } catch {
          /* already closed */
        }
      };
      tm.focus();
    } catch (e) {
      if (!alive) return;
      onState("fail", e instanceof Error ? e.message : String(e));
    }
  })();
  return { stop };
}
