/**
 * What every tab of the VM screen shares: the VM (live from the store),
 * the roles, the metrics, the job tracker, and the error reporting that
 * turns the server's "a job is running" refusal (409) into a clear busy
 * state instead of a raw message.
 */
import type { ReadSignal, Signal } from "../../core/signal.js";
import type { Scope } from "../../core/scope.js";
import { ApiError, api, endpoints, errorText, isStale } from "../../core/api.js";
import { t, type Key } from "../../core/i18n.js";
import { navigate, hrefOf } from "../../core/router.js";
import type { VmAction } from "../../core/inventory.js";
import type { VM } from "../../core/types.js";
import { toast } from "../../ui/toast.js";
import { confirmDialog } from "../../ui/dialog.js";
import { logActivity, deleteVms } from "../../actions.js";
import { refreshInventory } from "../../store.js";
import { isBusyRefusal, type JobKind } from "./vm-model.js";
import type { JobTracker, Metrics } from "./vm-live.js";

export interface VmCtx {
  /** Display name (route parameter, used in API paths). */
  name: string;
  /** Node the VM lives on (captured at mount). */
  hv: string;
  scope: Scope;
  vm: ReadSignal<VM | null>;
  /** Admin: everything. */
  admin: boolean;
  /** Admin or the owner account: power, console, backups, reinstall. */
  operate: boolean;
  metrics: Metrics;
  jobs: JobTracker;
  /** Set when the server refused an action because a job runs on the VM. */
  busy: Signal<boolean>;
  /** Bumped when a tracked job finishes: lists reload quietly. */
  changed: ReadSignal<number>;
  /** `/api/vms/<name><sub>` */
  path(sub?: string): string;
  /** Reports a failed action (toast + activity log); 409 "job running" → busy state. */
  fail(title: string, e: unknown): void;
  /** Re-reads the inventory after a change (header, facts). */
  refresh(): void;
}

export function vmPath(name: string, sub = ""): string {
  return "/api/vms/" + encodeURIComponent(name) + sub;
}

export function reportFailure(name: string, busy: Signal<boolean>, title: string, e: unknown): void {
  if (isStale(e)) return;
  const msg = errorText(e);
  if (e instanceof ApiError && isBusyRefusal(e.status, msg)) {
    busy.set(true);
    toast.error(t("vm_busy_t", { name }), t("vm_busy_d"));
    logActivity(title + " - " + t("vm_busy_t", { name }), false);
    return;
  }
  toast.error(title, msg);
  logActivity(title + " - " + msg, false);
}

export function refreshSoon(): void {
  void refreshInventory().catch(() => {});
}

/** Label of a running job ("Backup in progress"). */
export const JOB_RUNNING: Record<JobKind, Key> = {
  backup: "vm_job_backup",
  restore: "vm_job_restore",
  revert: "vm_job_revert",
  migrate: "vm_job_migrate",
};

export const JOB_OK: Record<JobKind, Key> = {
  backup: "vm_job_backup_ok",
  restore: "vm_job_restore_ok",
  revert: "vm_job_revert_ok",
  migrate: "vm_job_migrate_ok",
};

export const JOB_FAILED: Record<JobKind, Key> = {
  backup: "vm_job_backup_failed",
  restore: "vm_job_restore_failed",
  revert: "vm_job_revert_failed",
  migrate: "vm_job_migrate_failed",
};

// ----------------------------------------------------------------- actions

const DONE: Record<VmAction, Key> = {
  start: "toast_vm_start",
  shutdown: "toast_vm_shutdown",
  reboot: "toast_vm_reboot",
  destroy: "toast_vm_destroy",
  suspend: "toast_vm_suspend",
  resume: "toast_vm_resume",
};

const ASK: Partial<Record<VmAction, [Key, Key, Key, boolean]>> = {
  shutdown: ["cf_shutdown_t", "cf_shutdown_d", "act_shutdown", false],
  reboot: ["cf_reboot_t", "cf_reboot_d", "act_reboot", false],
  destroy: ["cf_destroy_t", "cf_destroy_d", "act_destroy", true],
};

/**
 * Power action with the shared confirmations (same wording as the rack);
 * unlike `vmAction`, a refusal because a job runs shows the busy state.
 */
export async function power(c: VmCtx, action: VmAction): Promise<void> {
  const q = ASK[action];
  if (q && !(await confirmDialog({ title: t(q[0], { name: c.name }), body: t(q[1]), confirmLabel: t(q[2]), danger: q[3] }))) return;
  try {
    await endpoints.vmAction(c.name, action);
    toast.ok(t(DONE[action], { name: c.name }));
    logActivity(t(DONE[action], { name: c.name }));
    c.refresh();
  } catch (e) {
    c.fail(t("toast_action_failed", { name: c.name }), e);
  }
}

/** Reinstall: the VM and its system disk are destroyed, an identical setup is reserved. */
export async function reinstallVm(c: VmCtx): Promise<void> {
  const ok = await confirmDialog({ title: t("vm_cf_reinstall_t", { name: c.name }), body: t("vm_cf_reinstall_d"), confirmLabel: t("vm_act_reinstall"), danger: true, typed: c.name });
  if (!ok) return;
  try {
    const j = await api<{ message?: string; pending?: string }>(c.path("/reinstall"), { method: "POST" });
    toast.ok(t("vm_reinstalled", { name: c.name }), j.message);
    logActivity(t("vm_reinstalled", { name: c.name }));
    refreshSoon();
    if (c.scope.alive) navigate(j.pending ? hrefOf("/setup/:id", { id: j.pending }) : "#/machines");
  } catch (e) {
    c.fail(t("vm_reinstall_failed", { name: c.name }), e);
  }
}

export async function deleteVm(c: VmCtx): Promise<void> {
  if ((await deleteVms([c.name])) && c.scope.alive) navigate("#/machines");
}
