import { api, fetchVMs, fetchISOs } from "./api.js";
import { toast, logA } from "./ui.js";
import { SELECT, VM_CACHE, clearSelection } from "./store.js";
import { renderCurrent } from "./nav.js";
import { t } from "./i18n/index.js";

let DEL_TARGETS: string[] = [];

function delDialog(): HTMLDialogElement {
  const el = document.getElementById("del-dialog");
  if (!(el instanceof HTMLDialogElement)) throw new Error("missing dialog: del-dialog");
  return el;
}

export async function act(name: string, action: string, silent = false): Promise<boolean> {
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/action", {
      method: "POST",
      body: JSON.stringify({ action }),
    })) as { message: string };
    if (!silent) toast(j.message);
    logA(action + " → " + name);
    await fetchVMs();
    renderCurrent();
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!silent) toast(t("msg_act_fail"), msg, false);
    logA(action + " → " + name + " : " + msg, false);
    return false;
  }
}

export async function bulkAct(action: string, label: string): Promise<void> {
  const names = Object.keys(SELECT).filter((n) => SELECT[n]);
  if (!names.length) return;
  let ok = 0;
  let ko = 0;
  for (const n of names) {
    if (await act(n, action, true)) ok++;
    else ko++;
  }
  clearSelection();
  toast(label + " : " + ok + " ok" + (ko ? " / " + ko + " " + t("msg_bulk_ko") : ""), names.join(", "), !ko);
  await fetchVMs();
  renderCurrent();
}

export async function setCfg(name: string, cpu: number, memory: string): Promise<void> {
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/config", {
      method: "POST",
      body: JSON.stringify({ cpu, memory }),
    })) as { message?: string; warnings?: string[] };
    toast(j.message || "OK", (j.warnings || []).join("; "), !(j.warnings || []).length);
    logA("config " + name + " → " + (j.message || "ok"));
    await fetchVMs();
    renderCurrent();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    toast(t("msg_cfg_fail"), msg, false);
    logA("config " + name + " : " + msg, false);
  }
}

export async function openConsole(name: string): Promise<void> {
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/console", { method: "POST" })) as {
      url: string;
      client: string;
      expiresIn: number;
    };
    toast(t("msg_console_ok") + " (" + j.client + ")", t("msg_console_open") + " " + j.expiresIn + "s " + t("msg_console_open2"));
    logA("console → " + name);
    window.open(j.url, "_blank", "noopener");
  } catch (e) {
    toast(t("msg_console_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

export function askDel(names: string[]): void {
  DEL_TARGETS = names.slice();
  const nameEl = document.getElementById("del-name");
  const descEl = document.getElementById("del-desc");
  if (nameEl) nameEl.textContent = names.length === 1 ? names[0] : names.length + " " + t("msg_of");
  if (descEl) descEl.textContent = names.length === 1 ? t("del_one_d") : t("del_many_d");
  delDialog().showModal();
}

export async function confirmDelete(): Promise<void> {
  delDialog().close();
  let ok = 0;
  let ko = 0;
  for (const n of DEL_TARGETS) {
    try {
      const j = (await api("/api/vms/" + encodeURIComponent(n) + "?deleteStorage=true", { method: "DELETE" })) as {
        message?: string;
        warnings?: string[];
      };
      if (j.warnings?.length) toast("⚠ " + n, t("msg_del_disk_kept") + " : " + j.warnings.join(" ; "), false);
      ok++;
    } catch (e) {
      ko++;
      toast(t("msg_del_fail") + " " + n, e instanceof Error ? e.message : String(e), false);
    }
  }
  if (ok) toast(ok + " " + t("msg_deleted"), DEL_TARGETS.join(", "), !ko);
  logA("delete " + DEL_TARGETS.join(", ") + (ko ? " (" + ko + " " + t("msg_bulk_ko") + ")" : ""), !ko);
  clearSelection();
  await fetchVMs();
  location.hash = "#/machines";
}

export async function refresh(): Promise<void> {
  try {
    await fetchVMs();
    await fetchISOs();
    toast(t("msg_refreshed"), VM_CACHE.length + " " + t("msg_of"));
  } catch (e) {
    toast(t("msg_upd_fail"), e instanceof Error ? e.message : String(e), false);
  }
  renderCurrent();
}
