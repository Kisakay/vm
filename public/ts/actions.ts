import { api, fetchVMs, fetchISOs } from "./api.js";
import { toast, logA } from "./ui.js";
import { ic, esc } from "./utils.js";
import { SELECT, VM_CACHE, clearSelection } from "./store.js";
import { ctActionNeedsConfirm, type CtAction } from "./containers.js";
import { renderCurrent, go } from "./nav.js";
import { t, tr } from "./i18n/index.js";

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
    if (!silent) {
      await fetchVMs();
      renderCurrent();
    }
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
  const bar = document.getElementById("bulkbar");
  if (bar?.classList.contains("busy")) return;
  bar?.classList.add("busy");
  for (const b of ["bulk-start", "bulk-stop", "bulk-del"]) document.getElementById(b)?.classList.add("busy");
  let ok = 0;
  let ko = 0;
  try {
    for (const n of names) {
      if (await act(n, action, true)) ok++;
      else ko++;
    }
    clearSelection();
    toast(label + " : " + ok + " ok" + (ko ? " / " + ko + " " + t("msg_bulk_ko") : ""), names.join(", "), !ko);
    await fetchVMs();
  } catch (e) {
    // fetchVMs() can fail (network, 5xx): report it, never leave the bar stuck "busy".
    toast(t("msg_upd_fail"), e instanceof Error ? e.message : String(e), false);
  } finally {
    bar?.classList.remove("busy");
    for (const b of ["bulk-start", "bulk-stop", "bulk-del"]) document.getElementById(b)?.classList.remove("busy");
  }
  renderCurrent();
}

/** Generic confirmation modal (reboot/stop/force…): resolves true when confirmed. */
export interface ConfirmOpts {
  icon: string;
  title: string;
  name?: string;
  desc?: string;
  confirm: string;
  danger?: boolean;
  /** Irreversible action: the confirm button stays disabled until this exact text is typed. */
  typed?: string;
}

export function confirmDlg(o: ConfirmOpts): Promise<boolean> {
  return new Promise((resolve) => {
    const dlg = document.getElementById("cf-dialog");
    if (!(dlg instanceof HTMLDialogElement)) {
      resolve(false);
      return;
    }
    const set = (id: string, html: string) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = html;
    };
    set("cf-icon", ic(o.icon));
    const iconEl = document.getElementById("cf-icon");
    if (iconEl) (iconEl as HTMLElement).style.color = o.danger ? "var(--danger-txt)" : "";
    set("cf-title", esc(o.title));
    set("cf-name", esc(o.name ?? ""));
    set("cf-desc", esc(o.desc ?? ""));
    const ok = document.getElementById("cf-ok");
    if (ok) {
      ok.innerHTML = esc(o.confirm);
      ok.className = "btn " + (o.danger ? "btn-destructive" : "btn-default");
    }
    const cancel = document.getElementById("cf-cancel");
    if (cancel) cancel.textContent = t("del_cancel");
    // Optional typed confirmation (container deletion): reset on every open.
    const typeWrap = document.getElementById("cf-typewrap");
    const typed = document.getElementById("cf-typed") as HTMLInputElement | null;
    const typedLbl = document.getElementById("cf-typed-lbl");
    const need = o.typed ?? "";
    if (typeWrap) typeWrap.hidden = !need;
    if (typedLbl) typedLbl.textContent = need ? tr("cf_type_name", { name: need }) : "";
    if (typed) {
      typed.value = "";
      typed.placeholder = need;
    }
    const syncOk = () => {
      if (ok instanceof HTMLButtonElement) ok.disabled = !!need && (typed?.value ?? "") !== need;
    };
    syncOk();
    const onTyped = (e: Event) => {
      syncOk();
      if (e instanceof KeyboardEvent && e.key === "Enter" && ok instanceof HTMLButtonElement && !ok.disabled) {
        e.preventDefault();
        done(true);
      }
    };
    typed?.addEventListener("input", onTyped);
    typed?.addEventListener("keydown", onTyped);
    const done = (v: boolean) => {
      typed?.removeEventListener("input", onTyped);
      typed?.removeEventListener("keydown", onTyped);
      if (ok instanceof HTMLButtonElement) ok.disabled = false;
      ok?.removeEventListener("click", onOk);
      cancel?.removeEventListener("click", onCancel);
      dlg.removeEventListener("cancel", onEsc);
      dlg.removeEventListener("close", onClose);
      if (dlg.open) dlg.close();
      resolve(v);
    };
    const onOk = () => done(true);
    const onCancel = () => done(false);
    const onEsc = (e: Event) => {
      e.preventDefault();
      done(false);
    };
    const onClose = () => done(false);
    ok?.addEventListener("click", onOk);
    cancel?.addEventListener("click", onCancel);
    dlg.addEventListener("cancel", onEsc);
    dlg.addEventListener("close", onClose);
    try {
      dlg.showModal();
      if (need) typed?.focus();
    } catch {
      resolve(false);
    }
  });
}

/** Stop/reboot/force with confirmation (start goes through directly, harmless). */
export async function askAct(name: string, action: string): Promise<void> {
  if (action === "shutdown") {
    if (!(await confirmDlg({ icon: "power", title: t("cf_shutdown_t"), name, desc: t("cf_shutdown_d"), confirm: t("stop") }))) return;
  } else if (action === "reboot") {
    if (!(await confirmDlg({ icon: "rotate-ccw", title: t("cf_reboot_t"), name, desc: t("cf_reboot_d"), confirm: t("reboot") }))) return;
  } else if (action === "destroy") {
    if (!(await confirmDlg({ icon: "ban", title: t("cf_destroy_t"), name, desc: t("cf_destroy_d"), confirm: t("force"), danger: true }))) return;
  }
  await act(name, action);
}

/** Bulk stop with confirmation (count + names). */
export async function askBulkStop(): Promise<void> {
  const names = Object.keys(SELECT).filter((n) => SELECT[n]);
  if (!names.length) return;
  const ok = await confirmDlg({
    icon: "power",
    title: t("cf_shutdown_t"),
    name: names.join(", "),
    desc: tr("cf_bulk_d", { n: names.length }),
    confirm: t("stop"),
  });
  if (!ok) return;
  await bulkAct("shutdown", t("bulk_stop"));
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

export interface ConsoleLink {
  url: string;
  client: string;
  expiresIn: number;
}

/** POST /console: exchanges an ephemeral ticket for the noVNC/SPICE URL. */
export async function fetchConsole(name: string): Promise<ConsoleLink> {
  return (await api("/api/vms/" + encodeURIComponent(name) + "/console", { method: "POST" })) as ConsoleLink;
}

/**
 * Opens a blank tab synchronously, inside the user gesture (never popup-blocked
 * even when the ticket request takes a while). `window.open(…, "noopener")`
 * always returns null, so the opener link is severed by hand instead.
 */
export function openBlankTab(): Window | null {
  const w = window.open("about:blank", "_blank");
  if (w) {
    try {
      w.opener = null;
    } catch {
      /* cross-origin already */
    }
  }
  return w;
}

export async function openConsole(name: string): Promise<void> {
  const tab = openBlankTab();
  try {
    const j = await fetchConsole(name);
    toast(t("msg_console_ok") + " (" + j.client + ")", t("msg_console_open") + " " + j.expiresIn + "s " + t("msg_console_open2"));
    logA("console → " + name);
    if (tab && !tab.closed) tab.location.href = j.url;
    else if (!window.open(j.url, "_blank", "noopener")) {
      // noopener → null even on success: only warn when no tab could be pre-opened.
      if (!tab) toast(t("msg_console_fail"), t("msg_console_popup"), false);
    }
  } catch (e) {
    try {
      tab?.close();
    } catch {
      /* already closed */
    }
    toast(t("msg_console_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

// Freshness window of a prefetched href (90s token server-side).
const CONSOLE_HREF_TTL_MS = 60_000;

/** True console button-link: <a target=_blank> with a real href.
 * - href prefetched on hover (middle-click / copy link / screen reader);
 * - left click: fresh href → native navigation, else synchronous POST within the
 *   gesture (`about:blank` tab opened BEFORE the await → never blocked as popup).
 */
export function bindConsoleLink(el: HTMLAnchorElement, name: string): void {
  let at = 0;
  const fresh = () => at > 0 && Date.now() - at < CONSOLE_HREF_TTL_MS && el.href && !el.href.endsWith("#");
  el.addEventListener("mouseenter", () => {
    if (fresh()) return;
    fetchConsole(name)
      .then((j) => { el.href = j.url; at = Date.now(); })
      .catch(() => {});
  });
  el.addEventListener("click", async (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (fresh()) return; // real and fresh href: the browser navigates (new tab)
    e.preventDefault();
    const tab = openBlankTab();
    try {
      const j = await fetchConsole(name);
      el.href = j.url;
      at = Date.now();
      toast(t("msg_console_ok") + " (" + j.client + ")", t("msg_console_open") + " " + j.expiresIn + "s " + t("msg_console_open2"));
      logA("console → " + name);
      if (tab && !tab.closed) tab.location.href = j.url;
      else toast(t("msg_console_fail"), t("msg_console_popup"), false);
    } catch (err) {
      try { tab?.close(); } catch {}
      toast(t("msg_console_fail"), err instanceof Error ? err.message : String(err), false);
    }
  });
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
  try {
    await fetchVMs();
  } catch {
    /* the list view refetches anyway */
  }
  // go(), not location.hash=: from the machines list the hash is unchanged,
  // no hashchange would fire and the deleted VMs stayed on screen.
  go("#/machines");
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

/** Container lifecycle action (POST /api/containers/:name/action) + inventory refresh. */
export async function ctAct(name: string, action: CtAction): Promise<boolean> {
  try {
    await api("/api/containers/" + encodeURIComponent(name) + "/action", {
      method: "POST",
      body: JSON.stringify({ action }),
    });
    toast(t("ct_act_" + action) + " · " + name);
    logA("ct " + action + " → " + name);
    try {
      await fetchVMs();
    } catch {
      /* the live channel repaints anyway */
    }
    renderCurrent();
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    toast(t("msg_act_fail"), msg, false);
    logA("ct " + action + " → " + name + " : " + msg, false);
    return false;
  }
}

const CT_CONFIRM: Partial<Record<CtAction, { icon: string; title: string; desc: string; danger?: boolean }>> = {
  stop: { icon: "power", title: "ct_cf_stop_t", desc: "ct_cf_stop_d" },
  restart: { icon: "rotate-ccw", title: "ct_cf_restart_t", desc: "ct_cf_restart_d" },
  freeze: { icon: "snowflake", title: "ct_cf_freeze_t", desc: "ct_cf_freeze_d" },
  kill: { icon: "ban", title: "ct_cf_kill_t", desc: "ct_cf_kill_d", danger: true },
};

/** Container action with confirmation for anything that interrupts the workload. */
export async function askCtAct(name: string, action: CtAction): Promise<void> {
  const c = CT_CONFIRM[action];
  if (ctActionNeedsConfirm(action) && c) {
    if (!(await confirmDlg({ icon: c.icon, title: t(c.title), name, desc: t(c.desc), confirm: t("ct_act_" + action), danger: c.danger }))) return;
  }
  await ctAct(name, action);
}
