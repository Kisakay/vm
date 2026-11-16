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

  // Cleanup is registered up-front and every await re-checks it: leaving the
  // page while xterm or the ticket was loading used to open the WebSocket
  // afterwards - an orphan `virsh console` attach (exclusive: the next
  // attach on that VM failed) plus a resize listener and terminal never freed.
  let alive = true;
  let ws: WebSocket | null = null;
  let term: any = null;
  let onResize: (() => void) | null = null;
  cleanup = () => {
    alive = false;
    if (onResize) window.removeEventListener("resize", onResize);
    try {
      ws?.close();
    } catch {
      /* already closed */
    }
    try {
      term?.dispose();
    } catch {
      /* already disposed */
    }
  };
  try {
    await loadScript("/xterm/xterm.js", "Terminal");
    await loadScript("/xterm/addon-fit.js", "FitAddon");
    const el = document.getElementById("term");
    if (!alive || !el) return;
    term = new Terminal({
      cursorBlink: true,
      fontSize: 14,
      scrollback: 5000,
      theme: { background: "#09090b", foreground: "#e4e4e7", cursor: "#fafafa" },
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    onResize = () => {
      try {
        fit.fit();
      } catch {
        /* hidden container */
      }
    };
    window.addEventListener("resize", onResize);

    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/serial-ticket", { method: "POST" })) as {
      path: string;
    };
    if (!alive) return;
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    const sock = new WebSocket(proto + location.host + j.path);
    // Binary frames (Rust backend may relay raw bytes): ArrayBuffer, not Blob.
    sock.binaryType = "arraybuffer";
    ws = sock;
    term.onData((d: string) => {
      try {
        if (sock.readyState === WebSocket.OPEN) sock.send(d);
      } catch {
        /* socket closed */
      }
    });
    sock.onopen = () => setSt(t("st_running"), true);
    sock.onmessage = (ev: MessageEvent) => {
      try {
        term.write(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
      } catch {
        /* terminal closed */
      }
    };
    sock.onclose = () => {
      if (!alive) return;
      setSt(t("serial_closed"), false);
    };
    sock.onerror = () => {
      try {
        sock.close();
      } catch {
        /* already closed */
      }
    };
    term.focus();
    logA("serial console → " + name);
  } catch (e) {
    if (!alive) return;
    const msg = e instanceof Error ? e.message : String(e);
    setSt(t("serial_fail") + " : " + msg, false);
    toast(t("serial_fail"), msg, false);
  }
}
