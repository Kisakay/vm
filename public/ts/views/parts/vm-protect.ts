/**
 * Protection tabs of the VM screen: snapshots (admin), backups (owner
 * and admin act, readers look), schedule (admin). Reverts and restores
 * run as server jobs followed by the faceplate.
 */
import { h } from "../../core/dom.js";
import { signal, effect, untrack, computed } from "../../core/signal.js";
import type { Scope } from "../../core/scope.js";
import { t, tn, fmt, lang, type Key } from "../../core/i18n.js";
import { locale } from "../../core/format.js";
import { api } from "../../core/api.js";
import { resource } from "../../core/resource.js";
import { vmStateKind } from "../../core/inventory.js";
import type { BackupInfo, SchedEntry, Snapshot } from "../../core/types.js";
import { button, iconButton, textField, selectField, checkbox, switchField, form, section, table, skeleton, callout, emptyState, confirmDialog, toast, type Field } from "../../ui/index.js";
import { logActivity } from "../../actions.js";
import {
  validSnapName,
  defaultSnapName,
  backupTime,
  scheduleWith,
  scheduleWithout,
  scheduleToggled,
  schedKeeps,
  schedDefaultKeep,
  validTime,
  daysPreset,
  sortDays,
  WEEK_ORDER,
  SCHED_ACTIONS,
} from "./vm-model.js";
import type { VmCtx } from "./vm-ctx.js";

/** A list that reloads quietly when a tracked job finishes. */
function onChanged(c: VmCtx, reload: () => void): void {
  let first = true;
  effect(() => {
    c.changed();
    if (first) first = false;
    else untrack(reload);
  });
}

function loadFailed(title: string, err: string, retry: () => void): HTMLElement {
  return callout({ tone: "fault", title, body: err, action: button({ label: t("retry"), size: "sm", icon: "refresh-cw", onClick: retry }) });
}

/** Disk-touching jobs need a quiescent disk: true when the VM is off. */
const isOff = (c: VmCtx) => {
  const k = vmStateKind(c.vm()?.state);
  return k === "off" || k === "crash";
};

// --------------------------------------------------------------- snapshots

export function snapshotsTab(c: VmCtx, scope: Scope): Node {
  const snaps = resource(scope, (signal) => api<{ snapshots: Snapshot[] }>(c.path("/snapshots"), { signal }));
  onChanged(c, () => void snaps.reload({ quiet: true }));

  const nameF = textField({ label: t("vm_snap_name"), mono: true, maxlength: 63, value: defaultSnapName(new Date()), hint: t("vm_snap_name_hint"), required: true });
  const diskOnly = checkbox({ label: t("vm_snap_disk_only"), hint: t("vm_snap_disk_only_d"), checked: true });
  const f = form({
    label: t("vm_snap_take"),
    class: "vm-inline-form",
    fields: [nameF],
    extra: [diskOnly.el],
    validate: () => (validSnapName(nameF.value().trim()) ? [] : [[nameF, t("vm_snap_bad_name")]]),
    submit: async () => {
      const n = nameF.value().trim();
      try {
        await api(c.path("/snapshots"), { method: "POST", body: { name: n, diskOnly: diskOnly.value() } });
      } catch (e) {
        c.fail(t("vm_snap_failed", { name: c.name }), e);
        return;
      }
      toast.ok(t("vm_snap_taken", { snap: n, name: c.name }));
      logActivity(t("vm_snap_taken", { snap: n, name: c.name }));
      nameF.set(defaultSnapName(new Date()));
      await snaps.reload({ quiet: true });
    },
    actions: (busy) => [button({ label: t("vm_snap_take"), icon: "camera", variant: "primary", type: "submit", busy })],
  });

  const revert = async (s: Snapshot) => {
    const ok = await confirmDialog({ title: t("vm_cf_revert_t", { name: c.name, snap: s.name }), body: t("vm_cf_revert_d"), confirmLabel: t("vm_act_revert"), danger: true });
    if (!ok) return;
    try {
      const j = await api<{ job: string }>(c.path("/snapshots/" + encodeURIComponent(s.name) + "/revert"), { method: "POST" });
      c.jobs.track("revert", j.job, s.name);
      toast.info(t("vm_revert_started", { name: c.name, snap: s.name }), t("vm_job_follow"));
      logActivity(t("vm_revert_started", { name: c.name, snap: s.name }));
    } catch (e) {
      c.fail(t("vm_revert_failed", { name: c.name }), e);
    }
  };
  const remove = async (s: Snapshot) => {
    const ok = await confirmDialog({ title: t("vm_cf_snapdel_t", { snap: s.name }), body: t("vm_cf_snapdel_d"), confirmLabel: t("act_delete"), danger: true });
    if (!ok) return;
    try {
      await api(c.path("/snapshots/" + encodeURIComponent(s.name)), { method: "DELETE" });
      toast.ok(t("vm_snap_deleted", { snap: s.name }));
      logActivity(t("vm_snap_deleted", { snap: s.name }) + " - " + c.name);
      await snaps.reload({ quiet: true });
    } catch (e) {
      c.fail(t("vm_snap_del_failed", { snap: s.name }), e);
    }
  };

  const list = h("div");
  effect(() => {
    if (snaps.loading()) return void list.replaceChildren(skeleton("lines", 3));
    if (snaps.error() && !snaps.data()) return void list.replaceChildren(loadFailed(t("vm_snap_load_failed"), snaps.error()!, () => void snaps.reload()));
    list.replaceChildren(
      table({
        label: t("vm_snaps"),
        rows: () => snaps.data()?.snapshots ?? [],
        key: (s) => s.name,
        columns: [
          { id: "name", label: t("vm_col_name"), cell: (s) => s.name, mono: true, sort: (s) => s.name },
          { id: "created", label: t("vm_col_created"), cell: (s) => fmt.dateTime(s.created) || s.created, sort: (s) => s.created },
          { id: "state", label: t("vm_col_kind"), cell: (s) => (/disk/i.test(s.state) ? t("vm_snap_kind_disk") : s.state) },
          {
            id: "act",
            label: t("col_actions"),
            align: "end",
            cell: (s) =>
              h(
                "span",
                { class: "vm-row-acts" },
                button({ label: t("vm_act_revert"), icon: "rotate-ccw", size: "sm", variant: "ghost", attrs: { "aria-label": t("vm_act_revert_named", { snap: s.name }) }, onClick: () => void revert(s) }),
                iconButton({ icon: "trash-2", label: t("vm_snap_delete_named", { snap: s.name }), size: "sm", onClick: () => void remove(s) })
              ),
          },
        ],
        empty: () => emptyState({ icon: "camera", title: t("vm_snap_none"), body: t("vm_snap_none_d") }),
      })
    );
  });

  return h("div", { class: "vm-tab" }, section({ title: t("vm_snap_take"), description: t("vm_snap_d") }, f.el), section({ title: t("vm_snaps") }, list));
}

// ----------------------------------------------------------------- backups

export function backupsTab(c: VmCtx, scope: Scope): Node {
  const bks = resource(scope, (signal) => api<{ backups: BackupInfo[] }>(c.path("/backups"), { signal }));
  onChanged(c, () => void bks.reload({ quiet: true }));
  const starting = signal(false);
  const running = computed(() => c.jobs.list().some((j) => j.kind === "backup" || j.kind === "restore"));

  const create = async () => {
    starting.set(true);
    try {
      const j = await api<{ job: string }>(c.path("/backups"), { method: "POST" });
      c.jobs.track("backup", j.job, "");
      toast.info(t("vm_bk_started", { name: c.name }), t("vm_job_follow"));
      logActivity(t("vm_bk_started", { name: c.name }));
    } catch (e) {
      c.fail(t("vm_bk_failed", { name: c.name }), e);
    } finally {
      starting.set(false);
    }
  };
  const restore = async (b: BackupInfo) => {
    const ok = await confirmDialog({ title: t("vm_cf_restore_t", { name: c.name }), body: t("vm_cf_restore_d", { file: b.name }), confirmLabel: t("vm_act_restore"), danger: true, typed: c.name });
    if (!ok) return;
    try {
      const j = await api<{ job: string }>(c.path("/backups/" + encodeURIComponent(b.name) + "/restore"), { method: "POST" });
      c.jobs.track("restore", j.job, b.name);
      toast.info(t("vm_restore_started", { name: c.name }), t("vm_job_follow"));
      logActivity(t("vm_restore_started", { name: c.name }) + " - " + b.name);
    } catch (e) {
      c.fail(t("vm_restore_failed", { name: c.name }), e);
    }
  };
  const remove = async (b: BackupInfo) => {
    const ok = await confirmDialog({ title: t("vm_cf_bkdel_t"), body: t("vm_cf_bkdel_d", { file: b.name }), confirmLabel: t("act_delete"), danger: true });
    if (!ok) return;
    try {
      await api(c.path("/backups/" + encodeURIComponent(b.name)), { method: "DELETE" });
      toast.ok(t("vm_bk_deleted"), b.name);
      logActivity(t("vm_bk_deleted") + " - " + b.name);
      await bks.reload({ quiet: true });
    } catch (e) {
      c.fail(t("vm_bk_del_failed"), e);
    }
  };

  const off = () => isOff(c);
  const quota = () => c.vm()?.quota;
  const count = () => bks.data()?.backups.length ?? 0;
  const head: Node[] = [];
  if (c.operate) {
    head.push(
      h(
        "div",
        { class: "vm-row" },
        button({ label: t("vm_bk_create"), icon: "database", variant: "primary", busy: () => starting() || running(), disabled: () => !off(), onClick: () => void create() }),
        h("p", { class: "vm-hint" }, () => (!off() ? t("vm_bk_need_off") : running() ? t("vm_bk_running") : ""))
      )
    );
  }
  const quotaLine = h("p", { class: "vm-hint", hidden: () => typeof quota() !== "number" || !bks.data() }, () => t("vm_bk_quota", { n: count(), q: quota() ?? 0 }));

  // File names start with the libvirt name (the uuid for panel-made VMs).
  const when = (b: BackupInfo) => backupTime(c.vm()?.uuid ?? c.name, b.name) ?? backupTime(c.name, b.name);
  const list = h("div");
  effect(() => {
    if (bks.loading()) return void list.replaceChildren(skeleton("lines", 3));
    if (bks.error() && !bks.data()) return void list.replaceChildren(loadFailed(t("vm_bk_load_failed"), bks.error()!, () => void bks.reload()));
    list.replaceChildren(
      table({
        label: t("vm_bks"),
        rows: () => bks.data()?.backups ?? [],
        key: (b) => b.name,
        columns: [
          { id: "when", label: t("vm_col_created"), cell: (b) => (when(b) === null ? "—" : fmt.dateTime(when(b))), sort: (b) => when(b) ?? 0 },
          { id: "file", label: t("vm_col_file"), cell: (b) => b.name, mono: true, wide: true },
          { id: "size", label: t("vm_col_size"), cell: (b) => fmt.bytes(b.size), align: "end", sort: (b) => b.size },
          ...(c.operate
            ? [
                {
                  id: "act",
                  label: t("col_actions"),
                  align: "end" as const,
                  cell: (b: BackupInfo) =>
                    h(
                      "span",
                      { class: "vm-row-acts" },
                      button({ label: t("vm_act_restore"), icon: "rotate-ccw", size: "sm", variant: "ghost", disabled: () => !off(), attrs: { "aria-label": t("vm_act_restore_named", { file: b.name }) }, onClick: () => void restore(b) }),
                      iconButton({ icon: "trash-2", label: t("vm_bk_delete_named", { file: b.name }), size: "sm", onClick: () => void remove(b) })
                    ),
                },
              ]
            : []),
        ],
        empty: () => emptyState({ icon: "database", title: t("vm_bk_none"), body: c.operate ? t("vm_bk_none_d") : t("vm_bk_none_reader") }),
      })
    );
  });

  return h("div", { class: "vm-tab" }, section({ title: t("vm_bks"), description: t("vm_bk_d") }, ...head, quotaLine, list));
}

// ---------------------------------------------------------------- schedule

const SCHED_LABEL: Record<string, Key> = { start: "act_start", shutdown: "act_shutdown", reboot: "act_reboot", snapshot: "vm_sched_snapshot", backup: "vm_sched_backup" };

function dayNames(): string[] {
  const f = new Intl.DateTimeFormat(locale(lang()), { weekday: "short" });
  // 7 January 2024 was a Sunday: index = 0 (Sunday) … 6 (Saturday).
  return [0, 1, 2, 3, 4, 5, 6].map((d) => f.format(new Date(2024, 0, 7 + d)));
}

function daysText(days: number[]): string {
  const p = daysPreset(days);
  if (p === "all") return t("vm_days_all");
  if (p === "weekdays") return t("vm_days_weekdays");
  if (p === "weekend") return t("vm_days_weekend");
  const n = dayNames();
  return sortDays(days)
    .map((d) => n[d])
    .join(", ");
}

export function scheduleTab(c: VmCtx, scope: Scope): Node {
  const sched = resource(scope, (signal) => api<{ schedules: SchedEntry[] }>(c.path("/schedule"), { signal }));
  const save = async (list: SchedEntry[], done: string): Promise<boolean> => {
    try {
      const j = await api<{ schedules: SchedEntry[] }>(c.path("/schedule"), { method: "PUT", body: { schedules: list } });
      sched.mutate(() => ({ schedules: j.schedules ?? list }));
      toast.ok(done);
      logActivity(done);
      return true;
    } catch (e) {
      c.fail(t("vm_sched_failed", { name: c.name }), e);
      return false;
    }
  };

  // ------------------------------------------------------------ add form
  const action = selectField({ label: t("vm_sched_action"), value: "backup", options: SCHED_ACTIONS.map((a) => ({ value: a, label: t(SCHED_LABEL[a]) })), onChange: (v) => kind.set(v) });
  const kind = signal(action.value());
  const at = textField({ label: t("vm_sched_at"), value: "03:00", mono: true, required: true, attrs: { type: "time" } });
  const keep = textField({ label: t("vm_sched_keep"), value: String(schedDefaultKeep("backup")), type: "number", hint: t("vm_sched_keep_hint"), attrs: { min: "1", max: "30", inputmode: "numeric" } });
  const keepWrap = h("div", { class: "vm-sched__keep", hidden: () => !schedKeeps(kind()) }, keep.el);
  effect(() => {
    const k = kind();
    untrack(() => keep.set(String(schedDefaultKeep(k))));
  });
  const names = dayNames();
  const days = WEEK_ORDER.map((d) => ({ d, box: checkbox({ label: names[d], checked: d >= 1 && d <= 5 }) }));
  const daysErr = signal<string | null>(null);
  const daysSet = h(
    "fieldset",
    { class: "vm-days", "aria-describedby": "vm-days-err" },
    h("legend", { class: "field__label" }, t("vm_sched_days")),
    h("div", { class: "vm-days__list" }, days.map((x) => x.box.el)),
    h("p", { class: "field__error", id: "vm-days-err", hidden: () => !daysErr() }, () => daysErr() ?? "")
  );
  for (const x of days) x.box.input.addEventListener("change", () => daysErr.set(null));
  const f = form({
    label: t("vm_sched_add"),
    class: "vm-sched__form",
    fields: [action, at, keep] as Field<unknown>[],
    extra: [daysSet],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      if (!validTime(at.value())) out.push([at, t("vm_sched_bad_time")]);
      const k = Number(keep.value());
      if (schedKeeps(kind.peek()) && !(Number.isInteger(k) && k >= 1 && k <= 30)) out.push([keep, t("vm_sched_bad_keep")]);
      daysErr.set(days.some((x) => x.box.value()) ? null : t("vm_sched_need_day"));
      return out;
    },
    submit: async () => {
      const picked = days.filter((x) => x.box.value()).map((x) => x.d);
      if (!picked.length) return;
      const list = scheduleWith(sched.data()?.schedules ?? [], { action: action.value(), at: at.value(), days: picked, keep: Number(keep.value()) });
      await save(list, t("vm_sched_added", { name: c.name }));
    },
    actions: (busy) => [button({ label: t("vm_sched_add"), icon: "plus", variant: "primary", type: "submit", busy })],
  });
  // Keep fields laid out in a row; the keep field shows only for rotations.
  keep.el.remove();
  action.el.after(at.el);
  at.el.after(keepWrap);

  const list = h("div");
  effect(() => {
    if (sched.loading()) return void list.replaceChildren(skeleton("lines", 2));
    if (sched.error() && !sched.data()) return void list.replaceChildren(loadFailed(t("vm_sched_load_failed"), sched.error()!, () => void sched.reload()));
    list.replaceChildren(
      table({
        label: t("vm_sched"),
        rows: () => sched.data()?.schedules ?? [],
        key: (s) => s.id,
        columns: [
          { id: "at", label: t("vm_sched_at"), cell: (s) => s.at, mono: true, sort: (s) => s.at },
          { id: "action", label: t("vm_sched_action"), cell: (s) => (SCHED_LABEL[s.action] ? t(SCHED_LABEL[s.action]) : s.action) + (schedKeeps(s.action) && s.keep ? " · " + tn(s.keep, "vm_sched_keeps_one", "vm_sched_keeps_many") : "") },
          { id: "days", label: t("vm_sched_days"), cell: (s) => daysText(s.days) },
          {
            id: "on",
            label: t("vm_sched_enabled"),
            cell: (s) =>
              switchField({
                label: t("vm_sched_enabled_named", { at: s.at }),
                checked: () => s.enabled !== false,
                onChange: (v) => void save(scheduleToggled(sched.data()?.schedules ?? [], s.id, v), v ? t("vm_sched_on", { at: s.at }) : t("vm_sched_off", { at: s.at })),
              }),
          },
          {
            id: "act",
            label: t("col_actions"),
            align: "end",
            cell: (s) => iconButton({ icon: "trash-2", label: t("vm_sched_delete_named", { at: s.at }), size: "sm", onClick: () => void save(scheduleWithout(sched.data()?.schedules ?? [], s.id), t("vm_sched_removed", { at: s.at })) }),
          },
        ],
        empty: () => emptyState({ icon: "calendar-clock", title: t("vm_sched_none"), body: t("vm_sched_none_d") }),
      })
    );
  });

  return h("div", { class: "vm-tab" }, section({ title: t("vm_sched"), description: t("vm_sched_d") }, list), section({ title: t("vm_sched_add") }, f.el));
}
