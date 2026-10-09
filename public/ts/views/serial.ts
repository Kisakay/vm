import { api } from "../api.js";
import { view, toast, logA } from "../ui.js";
import { t } from "../i18n/index.js";
import { ic, esc } from "../utils.js";
import { go } from "../nav.js";

// UMD vendored locally (/xterm/*, 100% local, loaded on demand).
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

  try {
    await loadScript("/xterm/xterm.js", "Terminal");
    await loadScript("/xterm/addon-fit.js", "FitAddon");
    const el = document.getElementById("term");
    if (!el) return;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 14,
      scrollback: 5000,
      theme: { background: "#09090b", foreground: "#e4e4e7", cursor: "#fafafa" },
    });
    const fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    const onResize = () => {
      try {
        fit.fit();
      } catch {
        /* container hidden */
      }
    };
    window.addEventListener("resize", onResize);

    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/serial-ticket", { method: "POST" })) as {
      path: string;
    };
    const proto = location.protocol === "https:" ? "wss://" : "ws://";
    const ws = new WebSocket(proto + location.host + j.path);
    let alive = true;
    cleanup = () => {
      alive = false;
      window.removeEventListener("resize", onResize);
      try {
        ws.close();
      } catch {
        /* already closed */
      }
      try {
        term.dispose();
      } catch {
        /* already disposed */
      }
    };
    term.onData((d: string) => {
      try {
        if (ws.readyState === WebSocket.OPEN) ws.send(d);
      } catch {
        /* socket closed */
      }
    });
    ws.onopen = () => setSt(t("st_running"), true);
    ws.onmessage = (ev: MessageEvent) => {
      try {
        term.write(typeof ev.data === "string" ? ev.data : new Uint8Array(ev.data as ArrayBuffer));
      } catch {
        /* terminal closed */
      }
    };
    ws.onclose = () => {
      if (!alive) return;
      setSt(t("serial_closed"), false);
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    };
    term.focus();
    logA("serial console → " + name);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    setSt(t("serial_fail") + " : " + msg, false);
    toast(t("serial_fail"), msg, false);
  }
}
