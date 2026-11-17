/**
 * Machine actions shared by the rack, the dashboard, the detail pages and
 * the ⌘K palette: confirmation when the action interrupts a workload,
 * the API call, a toast that repeats the verb, a refresh of the inventory
 * and a line in the local activity log.
 */
import { endpoints, errorText } from "./core/api.js";
import { t, tn } from "./core/i18n.js";
import { parseJsonArray } from "./core/format.js";
import { getItem, setItem } from "./core/storage.js";
import type { CtAction, VmAction } from "./core/inventory.js";
import type { PendingVm } from "./core/types.js";
import { confirmDialog } from "./ui/dialog.js";
import { toast } from "./ui/toast.js";
import { refreshInventory, clearSelection } from "./store.js";
import type { Key } from "./core/i18n.js";

// ------------------------------------------------------------ activity log

export interface Activity {
  t: number;
  text: string;
  ok: boolean;
}

const ACT_KEY = "vm_acts";

/** Local log of the last 30 actions taken from this browser. */
export function logActivity(text: string, ok = true): void {
  const list = parseJsonArray<Activity>(getItem(ACT_KEY));
  list.unshift({ t: Date.now(), text, ok });
  setItem(ACT_KEY, JSON.stringify(list.slice(0, 30)));
}

export function localActivity(): Activity[] {
  return parseJsonArray<Activity>(getItem(ACT_KEY)).filter((a) => a && typeof a.text === "string" && Number.isFinite(a.t));
}

/** Forgets this browser's activity log (Settings). */
export function clearActivity(): void {
  setItem(ACT_KEY, null);
}

const refresh = () => refreshInventory().catch(() => {});

// --------------------------------------------------------------------- VMs

const VM_DONE: Record<VmAction, Key> = {
  start: "toast_vm_start",
  shutdown: "toast_vm_shutdown",
  reboot: "toast_vm_reboot",
  destroy: "toast_vm_destroy",
  suspend: "toast_vm_suspend",
  resume: "toast_vm_resume",
};

export const VM_ACTION_LABEL: Record<VmAction, Key> = {
  start: "act_start",
  shutdown: "act_shutdown",
  reboot: "act_reboot",
  destroy: "act_destroy",
  suspend: "act_suspend",
  resume: "act_resume",
};

/** Runs a VM action, asking first for anything that interrupts the guest. */
export async function vmAction(name: string, action: VmAction, opts: { confirm?: boolean } = {}): Promise<boolean> {
  if (opts.confirm !== false) {
    if (action === "shutdown" && !(await confirmDialog({ title: t("cf_shutdown_t", { name }), body: t("cf_shutdown_d"), confirmLabel: t("act_shutdown") }))) return false;
    if (action === "reboot" && !(await confirmDialog({ title: t("cf_reboot_t", { name }), body: t("cf_reboot_d"), confirmLabel: t("act_reboot") }))) return false;
    if (action === "destroy" && !(await confirmDialog({ title: t("cf_destroy_t", { name }), body: t("cf_destroy_d"), confirmLabel: t("act_destroy"), danger: true }))) return false;
  }
  try {
    await endpoints.vmAction(name, action);
    if (opts.confirm !== false) toast.ok(t(VM_DONE[action], { name }));
    logActivity(t(VM_DONE[action], { name }));
    void refresh();
    return true;
  } catch (e) {
    toast.error(t("toast_action_failed", { name }), errorText(e));
    logActivity(t("toast_action_failed", { name }) + " - " + errorText(e), false);
    return false;
  }
}

/** Same action on several VMs (bulk bar). One confirmation, one summary toast. */
export async function bulkVmAction(names: string[], action: "start" | "shutdown"): Promise<void> {
  if (!names.length) return;
  if (action === "shutdown" && !(await confirmDialog({ title: tn(names.length, "cf_bulk_shutdown_one", "cf_bulk_shutdown_many"), body: names.join(", "), confirmLabel: t("act_shutdown") }))) return;
  let ok = 0;
  const failed: string[] = [];
  for (const n of names) {
    if (await vmAction(n, action, { confirm: false })) ok++;
    else failed.push(n);
  }
  clearSelection();
  const verb = action === "start" ? tn(ok, "toast_bulk_start_one", "toast_bulk_start_many") : tn(ok, "toast_bulk_shutdown_one", "toast_bulk_shutdown_many");
  if (failed.length) toast.error(verb, t("toast_bulk_failed", { names: failed.join(", ") }));
  else toast.ok(verb);
}

/** Deletes VMs and their disks, after a typed confirmation. */
export async function deleteVms(names: string[]): Promise<boolean> {
  if (!names.length) return false;
  const one = names.length === 1;
  const ok = await confirmDialog({
    title: one ? t("cf_delete_t", { name: names[0] }) : t("cf_delete_many_t", { n: names.length }),
    body: one ? t("cf_delete_d") : t("cf_delete_many_d", { names: names.join(", ") }),
    confirmLabel: one ? t("act_delete_named", { name: names[0] }) : t("act_delete_n", { n: names.length }),
    danger: true,
    typed: one ? names[0] : String(names.length),
  });
  if (!ok) return false;
  let done = 0;
  for (const n of names) {
    try {
      const j = await endpoints.vmDelete(n);
      if (j.warnings?.length) toast.error(t("toast_delete_kept", { name: n }), j.warnings.join(" · "));
      done++;
      logActivity(t("toast_deleted", { name: n }));
    } catch (e) {
      toast.error(t("toast_delete_failed", { name: n }), errorText(e));
    }
  }
  clearSelection();
  if (done) toast.ok(one ? t("toast_deleted", { name: names[0] }) : tn(done, "toast_deleted_one", "toast_deleted_many"));
  void refresh();
  return done > 0;
}

/**
 * Opens the VNC/SPICE console in a new tab. The tab is opened inside the
 * click (never popup-blocked), then pointed at the ticketed URL.
 */
export async function openConsole(name: string): Promise<void> {
  const tab = window.open("about:blank", "_blank");
  if (tab) {
    try {
      tab.opener = null;
    } catch {
      /* cross-origin already */
    }
  }
  try {
    const j = await endpoints.vmConsole(name);
    if (tab && !tab.closed) tab.location.href = j.url;
    else toast.error(t("toast_console_blocked"), t("toast_console_blocked_d"));
    logActivity(t("toast_console", { name }));
  } catch (e) {
    try {
      tab?.close();
    } catch {
      /* already closed */
    }
    toast.error(t("toast_console_failed", { name }), errorText(e));
  }
}

// -------------------------------------------------------------- containers

const CT_DONE: Record<CtAction, Key> = {
  start: "toast_ct_start",
  stop: "toast_ct_stop",
  restart: "toast_ct_restart",
  freeze: "toast_ct_freeze",
  unfreeze: "toast_ct_unfreeze",
  kill: "toast_ct_kill",
};

export const CT_ACTION_LABEL: Record<CtAction, Key> = {
  start: "act_start",
  stop: "act_stop",
  restart: "act_restart",
  freeze: "act_freeze",
  unfreeze: "act_unfreeze",
  kill: "act_kill",
};

export async function ctAction(name: string, action: CtAction): Promise<boolean> {
  const ask: Partial<Record<CtAction, [Key, Key, boolean]>> = {
    stop: ["cf_ct_stop_t", "cf_ct_stop_d", false],
    restart: ["cf_ct_restart_t", "cf_ct_restart_d", false],
    freeze: ["cf_ct_freeze_t", "cf_ct_freeze_d", false],
    kill: ["cf_ct_kill_t", "cf_ct_kill_d", true],
  };
  const q = ask[action];
  if (q && !(await confirmDialog({ title: t(q[0], { name }), body: t(q[1]), confirmLabel: t(CT_ACTION_LABEL[action]), danger: q[2] }))) return false;
  try {
    await endpoints.ctAction(name, action);
    toast.ok(t(CT_DONE[action], { name }));
    logActivity(t(CT_DONE[action], { name }));
    void refresh();
    return true;
  } catch (e) {
    toast.error(t("toast_action_failed", { name }), errorText(e));
    logActivity(t("toast_action_failed", { name }) + " - " + errorText(e), false);
    return false;
  }
}

// ----------------------------------------------------------------- pending

export async function cancelPending(p: PendingVm): Promise<boolean> {
  if (!(await confirmDialog({ title: t("cf_pending_t", { name: p.display }), body: t("cf_pending_d"), confirmLabel: t("act_cancel_setup"), danger: true }))) return false;
  try {
    await endpoints.pendingCancel(p.id);
    toast.ok(t("toast_pending_cancelled", { name: p.display }));
    logActivity(t("toast_pending_cancelled", { name: p.display }));
    void refresh();
    return true;
  } catch (e) {
    toast.error(t("toast_action_failed", { name: p.display }), errorText(e));
    return false;
  }
}
