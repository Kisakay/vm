/**
 * #/ct/:name - an Incus (LXC) container: header strip (LED, state, image,
 * power actions), then tabs: Overview (live usage, addresses, facts),
 * Limits (admin, applied live, disk grows only), Snapshots, Shell
 * (xterm over /ws/ct-shell, loaded on demand) and Manage (admin:
 * description, expiry, owner, deletion). The tab is mirrored in `?tab=`.
 *
 * Live data comes from the store inventory (/ws/live); the detail route is
 * only read once to resolve an Incus id typed in the URL.
 */
import { h, focusQuiet } from "../core/dom.js";
import { signal, computed, effect, untrack } from "../core/signal.js";
import { t, fmt, type Key } from "../core/i18n.js";
import { navigate, type ViewCtx } from "../core/router.js";
import { api, errorText, isStale, ApiError } from "../core/api.js";
import { resource } from "../core/resource.js";
import type { Scope } from "../core/scope.js";
import { ctActions, ctMachine, ctStateKind, normalizeContainer, type CtAction, type CtStateKind } from "../core/inventory.js";
import { validName } from "../core/validate.js";
import type { Container, CtSnapshot, UserAccount } from "../core/types.js";
import { button, iconButton, linkButton, led, bargraph, textField, selectField, form, FieldError, tabs, table, section, emptyState, skeleton, callout, facts, copyText, confirmDialog, toast, type Field } from "../ui/index.js";
import { setTitle } from "../shell/page.js";
import { inventory, inventoryReady, cpuOf, isAdmin, canOperate, role, refreshInventory } from "../store.js";
import { ctAction, logActivity, CT_ACTION_LABEL } from "../actions.js";
import { findContainer, limitsBody, sizeInput, usePct, type LimitsError } from "./parts/ct-model.js";
import type { ShellState, TermHandle } from "./parts/ct-terminal.js";

type Tab = "overview" | "limits" | "snapshots" | "shell" | "manage";

const STATE: Record<CtStateKind, Key> = { run: "ct_state_running", pause: "ct_state_frozen", crash: "ct_state_error", off: "ct_state_stopped", unknown: "ct_state_unknown" };
const ACT_ICON: Record<CtAction, "play" | "square" | "rotate-ccw" | "snowflake" | "ban"> = { start: "play", stop: "square", restart: "rotate-ccw", freeze: "snowflake", unfreeze: "play", kill: "ban" };
const LIMIT_ERR: Record<Exclude<LimitsError, "nothing">, Key> = { cpu: "ct_lim_err_cpu", memory: "ct_lim_err_memory", disk: "ct_lim_err_disk", disk_shrink: "ct_lim_err_shrink" };
const GIB = 1073741824;

const path = (c: Container, sub = "") => "/api/containers/" + encodeURIComponent(c.name) + sub;

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const key = ctx.params.name;
  setTitle(key);

  // Detail read once: resolves an Incus id typed in the URL, says 404 early.
  const detail = signal<Container | null>(null);
  const missing = signal(false);
  const missingWhy = signal<string | null>(null);
  api<{ container?: unknown }>("/api/containers/" + encodeURIComponent(key), { signal: ctx.scope.signal })
    .then((j) => detail.set(normalizeContainer(j.container)))
    .catch((e) => {
      if (!isStale(e)) missing.set(true);
      if (!(e instanceof ApiError && (e.status === 404 || e.status === 403)) && !isStale(e)) missingWhy.set(errorText(e));
    });

  const found = computed(() => findContainer(inventory().cts, key) ?? (detail() ? findContainer(inventory().cts, detail()!.name) : null));
  let last: Container | null = null;
  /** The container, never null once the page is built (keeps the last known copy). */
  const cur = (): Container => {
    const c = found();
    if (c) last = c;
    return last as Container;
  };

  const slot = h("div", { class: "ct" }, skeleton("panel", 2));
  root.append(slot);

  let built = false;
  let leaving = false;
  effect(() => {
    const c = found();
    const ready = inventoryReady();
    if (built) {
      // Deleted elsewhere, ownership removed, node switched: back to the rack.
      if (ready && !c && !leaving) {
        leaving = true;
        untrack(() => toast.error(t("ct_gone", { name: last?.name ?? key }), t("ct_gone_d")));
        navigate("#/machines");
      }
      return;
    }
    if (c) {
      built = true;
      last = c;
      untrack(() => {
        setTitle(c.name);
        slot.replaceChildren(ctx.scope.run(() => page(ctx, cur, (v) => (leaving = v))));
      });
    } else if (ready && missing()) {
      untrack(() =>
        slot.replaceChildren(
          emptyState({ icon: "box", title: t("ct_missing", { name: key }), body: missingWhy() ?? t("ct_missing_d"), action: linkButton({ label: t("placeholder_back"), href: "#/machines", icon: "server" }) })
        )
      );
    }
  });
}

// ------------------------------------------------------------------- page

function page(ctx: ViewCtx, c: () => Container, markLeaving: (v: boolean) => void): HTMLElement {
  const allowed: Tab[] = ["overview"];
  if (isAdmin()) allowed.push("limits");
  allowed.push("snapshots");
  if (role() !== "reader") allowed.push("shell");
  if (isAdmin()) allowed.push("manage");
  const q = ctx.query.get("tab") as Tab | null;
  const tab = signal<Tab>(q && allowed.includes(q) ? q : "overview");
  effect(() => {
    const v = tab();
    const want = "#/ct/" + encodeURIComponent(untrack(c).name) + (v === "overview" ? "" : "?tab=" + v);
    if (location.hash !== want) history.replaceState(null, "", want);
  });

  const defs = [
    { id: "overview" as Tab, label: t("ct_tab_overview"), render: () => overview(c) },
    { id: "limits" as Tab, label: t("ct_tab_limits"), render: () => limits(c) },
    { id: "snapshots" as Tab, label: t("ct_tab_snapshots"), render: (s: Scope) => snapshots(s, c) },
    { id: "shell" as Tab, label: t("ct_tab_shell"), render: (s: Scope) => shell(s, c) },
    { id: "manage" as Tab, label: t("ct_tab_manage"), render: (s: Scope) => manage(s, c, markLeaving) },
  ].filter((d) => allowed.includes(d.id));

  return h("div", { class: "ct__page" }, header(c, tab), tabs({ label: t("ct_tabs_label"), value: tab, tabs: defs }));
}

function header(c: () => Container, tab: { set(v: Tab): void }): HTMLElement {
  const kind = computed(() => ctStateKind(c().state));
  const m = computed(() => ctMachine(c()));
  const busy = signal<CtAction | null>(null);

  const acts = h("div", { class: "ct-head__actions", role: "group", "aria-label": t("ct_actions_label") });
  effect(() => {
    const st = kind();
    const list = canOperate() ? ctActions(c().state).filter((a) => a !== "kill" || isAdmin()) : [];
    untrack(() => {
      const had = (document.activeElement as HTMLElement | null)?.closest?.(".ct-head__actions [data-act]")?.getAttribute("data-act") ?? null;
      const btns = list.map((a, i) =>
        button({
          label: t(CT_ACTION_LABEL[a]),
          icon: ACT_ICON[a],
          size: "sm",
          variant: a === "kill" ? "danger" : i === 0 && (a === "start" || a === "unfreeze") ? "primary" : "quiet",
          busy: () => busy() === a,
          disabled: () => busy() !== null && busy() !== a,
          attrs: { "data-act": a },
          onClick: async () => {
            if (busy.peek()) return;
            busy.set(a);
            try {
              await ctAction(c().name, a);
            } finally {
              busy.set(null);
            }
          },
        })
      );
      if (st === "run" && role() !== "reader") btns.push(button({ label: t("act_shell"), icon: "terminal", size: "sm", attrs: { "data-act": "shell" }, onClick: () => tab.set("shell") }));
      acts.replaceChildren(...btns);
      if (had) focusQuiet(acts.querySelector<HTMLElement>(`[data-act="${had}"]`) ?? acts.querySelector<HTMLElement>("[data-act]"));
    });
  });

  const expired = () => !!c().expiresAt && new Date(c().expiresAt!).getTime() < Date.now();

  return h(
    "header",
    { class: "ct-head" },
    h(
      "div",
      { class: "ct-head__id" },
      led(() => m().led),
      h("span", { class: "ct-head__state" }, () => t(STATE[kind()])),
      h("span", { class: "tag" }, "LXC"),
      h("span", { class: "ct-head__image" }, () => c().image || c().os.label),
      h("span", { class: () => ["tag", expired() ? "tag--fault" : "tag--warn"], hidden: () => !c().expiresAt }, () => (expired() ? t("unit_expired") : c().expiresAt ? t("unit_expires", { date: fmt.date(c().expiresAt) }) : ""))
    ),
    acts,
    h("p", { class: "ct-head__desc", hidden: () => !c().description }, () => c().description ?? "")
  );
}

// --------------------------------------------------------------- overview

function overview(c: () => Container): HTMLElement {
  const m = computed(() => ctMachine(c()));
  const live = computed(() => {
    const k = ctStateKind(c().state);
    return k === "run" || k === "pause";
  });
  const cpu = () => (live() ? cpuOf(m()) : null);
  const memUsed = () => (live() && c().usage ? c().usage!.memBytes : null);
  const diskUsed = () => c().usage?.diskBytes || null;
  const diskCap = () => (c().diskGiB > 0 ? c().diskGiB * GIB : 0);

  const memReadout = () => {
    const u = memUsed();
    if (u === null) return "—";
    return c().memMiB > 0 ? fmt.bytesPair(u, c().memMiB * 1048576) : fmt.bytes(u);
  };
  const diskReadout = () => {
    const u = diskUsed();
    if (u === null) return "—";
    return diskCap() > 0 ? fmt.bytesPair(u, diskCap()) : fmt.bytes(u);
  };
  /** Label + live readout on one line, the segmented meter under it, the ceiling below. */
  const meter = (label: string, value: () => number | null, readout: () => string, cap: () => string) =>
    h(
      "div",
      { class: "ct-usage__row" },
      h("p", { class: "ct-usage__head", "aria-hidden": "true" }, h("span", { class: "ct-usage__label" }, label), h("span", { class: "ct-usage__value" }, readout)),
      bargraph({ label, size: "lg", hideLabel: true, value, valueText: readout }),
      h("p", { class: "ct-usage__cap" }, cap)
    );
  const meters = h(
    "div",
    { class: "ct-usage" },
    meter(t("unit_cpu"), cpu, () => (cpu() !== null ? fmt.pct(cpu()!) : "—"), () => (c().cpu > 0 ? t("ct_cap_cpu", { n: c().cpu }) : t("ct_cap_none"))),
    meter(t("unit_ram"), () => usePct(memUsed(), c().memMiB * 1048576), memReadout, () => (c().memMiB > 0 ? t("ct_cap_size", { size: fmt.mib(c().memMiB) }) : t("ct_cap_none"))),
    meter(t("ct_disk"), () => usePct(diskUsed(), diskCap()), diskReadout, () => (c().diskGiB > 0 ? t("ct_cap_size", { size: fmt.bytes(diskCap(), 0) }) : t("ct_cap_pool")))
  );

  const counters = facts([
    [t("ct_procs"), () => (live() && c().usage ? fmt.num(c().usage!.procs) : "—")],
    [t("ct_net_rx"), () => (c().usage ? fmt.bytes(c().usage!.rxBytes) : "—")],
    [t("ct_net_tx"), () => (c().usage ? fmt.bytes(c().usage!.txBytes) : "—")],
  ]);

  const ips = h("ul", { class: "ct-ips" });
  effect(() => {
    const list = [...c().ipv4.map((ip) => ["IPv4", ip] as const), ...c().ipv6.map((ip) => ["IPv6", ip] as const)];
    const on = live();
    untrack(() =>
      ips.replaceChildren(
        ...(list.length
          ? list.map(([fam, ip]) =>
              h("li", { class: "ct-ips__row" }, h("span", { class: "ct-ips__fam" }, fam), h("code", { class: "ct-ips__ip" }, ip), iconButton({ icon: "copy", size: "sm", label: t("copy_named", { what: ip }), onClick: () => void copyText(ip, ip) }))
            )
          : [h("li", { class: "ct-ips__none" }, on ? t("ct_ip_waiting") : t("ct_ip_none"))])
      )
    );
  });

  const rows: Array<[string, () => string]> = [
    [t("ct_image"), () => c().image || "—"],
    [t("ct_os"), () => c().os.label || "—"],
    [t("ct_created"), () => (c().createdAt ? fmt.dateTime(c().createdAt) : "—")],
    [t("ct_expires"), () => (c().expiresAt ? fmt.date(c().expiresAt) : t("ct_never"))],
  ];
  if (isAdmin()) rows.push([t("col_owner"), () => c().owner || t("ct_unassigned")]);
  const info = facts([...rows, [t("ct_incus_id"), h("code", { class: "mono" }, () => c().id)]]);

  return h(
    "div",
    { class: "ct-over" },
    section({ title: t("ct_usage"), description: t("ct_usage_d") }, meters, counters),
    h("div", { class: "ct-over__side" }, section({ title: t("ct_addresses") }, ips), section({ title: t("ct_details") }, info))
  );
}

// ----------------------------------------------------------------- limits

function limits(c: () => Container): HTMLElement {
  const cpu = textField({ label: t("ct_lim_cpu"), mono: true, inputmode: "numeric", maxlength: 2, placeholder: t("unit_no_limit"), hint: t("ct_lim_cpu_hint"), autocomplete: "off" });
  const mem = textField({ label: t("ct_lim_mem"), mono: true, maxlength: 12, placeholder: t("unit_no_limit"), hint: t("ct_lim_mem_hint"), autocomplete: "off" });
  const disk = textField({ label: t("ct_lim_disk"), mono: true, maxlength: 12, placeholder: t("ct_cap_pool"), hint: t("ct_lim_disk_hint"), autocomplete: "off" });
  const fill = () => {
    const x = untrack(c);
    cpu.set(x.cpu ? String(x.cpu) : "");
    mem.set(sizeInput(x.memMiB));
    disk.set(x.diskGiB ? x.diskGiB + "G" : "");
    for (const f of [cpu, mem, disk]) f.setError(null);
  };
  fill();
  const fieldOf: Record<Exclude<LimitsError, "nothing">, Field> = { cpu, memory: mem, disk_shrink: disk, disk };
  const f = form({
    label: t("ct_tab_limits"),
    fields: [cpu, mem, disk],
    validate: () => {
      const r = limitsBody(c(), { cpu: cpu.value(), memory: mem.value(), disk: disk.value() });
      return r.ok || r.error === "nothing" ? [] : [[fieldOf[r.error], t(LIMIT_ERR[r.error])]];
    },
    submit: async () => {
      const x = c();
      const r = limitsBody(x, { cpu: cpu.value(), memory: mem.value(), disk: disk.value() });
      if (!r.ok) {
        toast.info(t("ct_lim_nothing"));
        return;
      }
      await api(path(x, "/limits"), { method: "PUT", body: r.body });
      toast.ok(t("ct_lim_saved", { name: x.name }));
      logActivity(t("ct_lim_saved", { name: x.name }));
      await refreshInventory().catch(() => {});
      fill();
    },
    actions: (busy) => [button({ label: t("ct_lim_apply"), type: "submit", variant: "primary", icon: "check", busy }), button({ label: t("ct_lim_reset"), variant: "ghost", onClick: fill })],
  });
  return section({ title: t("ct_tab_limits"), description: t("ct_lim_d"), class: "ct-narrow" }, f.el);
}

// -------------------------------------------------------------- snapshots

function snapshots(scope: Scope, c: () => Container): HTMLElement {
  const list = resource(scope, (signal) => api<{ snapshots?: CtSnapshot[] }>(path(untrack(c), "/snapshots"), { signal }));
  const body = h("div", { class: "ct-snaps" });
  const rows = computed(() => (list.data()?.snapshots ?? []).filter((s) => s && typeof s.name === "string"));
  const busy = signal<string | null>(null);

  const restore = async (s: CtSnapshot) => {
    const x = c();
    if (!(await confirmDialog({ title: t("ct_snap_restore_t", { name: x.name, snap: s.name }), body: t("ct_snap_restore_d"), confirmLabel: t("ct_snap_restore"), danger: true }))) return;
    busy.set(s.name);
    try {
      await api(path(x, "/snapshots/" + encodeURIComponent(s.name) + "/restore"), { method: "POST" });
      toast.ok(t("ct_snap_restored", { name: x.name, snap: s.name }));
      logActivity(t("ct_snap_restored", { name: x.name, snap: s.name }));
      void refreshInventory().catch(() => {});
    } catch (e) {
      toast.error(t("ct_snap_restore_failed", { snap: s.name }), errorText(e));
    } finally {
      busy.set(null);
    }
  };
  const remove = async (s: CtSnapshot) => {
    const x = c();
    if (!(await confirmDialog({ title: t("ct_snap_del_t", { snap: s.name }), body: t("ct_snap_del_d"), confirmLabel: t("ct_snap_del"), danger: true }))) return;
    busy.set(s.name);
    try {
      await api(path(x, "/snapshots/" + encodeURIComponent(s.name)), { method: "DELETE" });
      toast.ok(t("ct_snap_deleted", { snap: s.name }));
      logActivity(t("ct_snap_deleted", { snap: s.name }) + " - " + x.name);
      await list.reload({ quiet: true });
    } catch (e) {
      toast.error(t("ct_snap_del_failed", { snap: s.name }), errorText(e));
    } finally {
      busy.set(null);
    }
  };

  const tbl = table<CtSnapshot>({
    label: t("ct_tab_snapshots"),
    rows,
    key: (s) => s.name,
    initialSort: { id: "created", dir: -1 },
    columns: [
      { id: "name", label: t("ct_snap_col_name"), cell: (s) => h("code", { class: "mono" }, s.name), sort: (s) => s.name },
      { id: "created", label: t("ct_snap_col_created"), cell: (s) => fmt.dateTime(s.createdAt), sort: (s) => s.createdAt },
      { id: "kind", label: t("ct_snap_col_kind"), wide: true, cell: (s) => (s.stateful ? h("span", { class: "tag" }, t("ct_snap_stateful")) : t("ct_snap_disk")) },
      ...(canOperate()
        ? [
            {
              id: "act",
              label: t("col_actions"),
              align: "end" as const,
              cell: (s: CtSnapshot) =>
                h(
                  "span",
                  { class: "ct-snaps__acts" },
                  button({ label: t("ct_snap_restore"), icon: "rotate-ccw", size: "sm", busy: () => busy() === s.name, disabled: () => busy() !== null, attrs: { "aria-label": t("ct_snap_restore_named", { snap: s.name }) }, onClick: () => void restore(s) }),
                  iconButton({ icon: "trash-2", size: "sm", label: t("ct_snap_del_named", { snap: s.name }), attrs: { disabled: () => busy() !== null }, onClick: () => void remove(s) })
                ),
            },
          ]
        : []),
    ],
    empty: () => emptyState({ icon: "camera", title: t("ct_snap_empty"), body: canOperate() ? t("ct_snap_empty_d") : undefined }),
  });

  effect(() => {
    if (list.loading()) return void body.replaceChildren(skeleton("lines", 3));
    if (list.error() && !list.data()) return void body.replaceChildren(callout({ tone: "fault", title: t("ct_snap_load_failed"), body: list.error()!, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void list.reload() }) }));
    body.replaceChildren(tbl);
  });

  let take: Node | null = null;
  if (canOperate()) {
    const name = textField({ label: t("ct_snap_name"), mono: true, maxlength: 63, placeholder: t("ct_snap_name_ph"), hint: t("ct_snap_name_hint"), required: true, autocomplete: "off" });
    const f = form({
      label: t("ct_snap_take"),
      class: "ct-snaps__take",
      fields: [name],
      validate: () => (validName(name.value().trim()) ? [] : [[name, t("ct_snap_bad_name")]]),
      submit: async () => {
        const x = c();
        const n = name.value().trim();
        try {
          await api(path(x, "/snapshots"), { method: "POST", body: { name: n } });
        } catch (e) {
          throw new FieldError(name, errorText(e));
        }
        toast.ok(t("ct_snap_taken", { name: x.name, snap: n }));
        logActivity(t("ct_snap_taken", { name: x.name, snap: n }));
        name.set("");
        await list.reload({ quiet: true });
      },
      actions: (b) => [button({ label: t("ct_snap_take"), type: "submit", icon: "camera", variant: "primary", busy: b })],
    });
    take = f.el;
  }
  return section({ title: t("ct_tab_snapshots"), description: t("ct_snap_d") }, take, body);
}

// ------------------------------------------------------------------ shell

const SHELL_TEXT: Record<ShellState, Key> = { connecting: "ct_shell_connecting", open: "ct_shell_open", closed: "ct_shell_closed", fail: "ct_shell_failed" };
const SHELL_LED: Record<ShellState, "busy" | "run" | "idle" | "fault"> = { connecting: "busy", open: "run", closed: "idle", fail: "fault" };

function shell(scope: Scope, c: () => Container): HTMLElement {
  const running = computed(() => ctStateKind(c().state) === "run");
  const state = signal<ShellState>("connecting");
  const term = h("div", { class: "ct-term", role: "region", "aria-label": t("ct_shell_term", { name: untrack(c).name }) });
  let handle: TermHandle | null = null;
  let sub: Scope | null = null;

  const connect = async () => {
    sub?.dispose();
    handle = null;
    const mine = scope.child();
    sub = mine;
    term.replaceChildren();
    state.set("connecting");
    try {
      const mod = await import("./parts/ct-terminal.js");
      if (!mine.alive) return;
      handle = mod.attachTerminal(
        term,
        mine,
        async () => {
          const j = await api<{ path?: string }>(path(c(), "/shell-ticket"), { method: "POST", signal: mine.signal });
          if (!j.path) throw new Error(t("ct_shell_noticket"));
          return { path: j.path };
        },
        (st, msg) => {
          state.set(st);
          if (st === "open") logActivity(t("ct_shell_log", { name: c().name }));
          if (st === "fail") toast.error(t("ct_shell_failed"), msg || "");
        }
      );
    } catch (e) {
      if (mine.alive) {
        state.set("fail");
        toast.error(t("ct_shell_failed"), errorText(e));
      }
    }
  };

  effect(() => {
    if (running()) {
      if (!sub) untrack(() => void connect());
    } else if (sub) {
      sub.dispose();
      sub = null;
      handle = null;
    }
  });

  const startBtn = canOperate() ? button({ label: t("act_start"), icon: "play", variant: "primary", onClick: () => void ctAction(c().name, "start") }) : undefined;
  const stopped = h("div", { hidden: () => running() }, callout({ tone: "info", title: t("ct_shell_stopped"), body: t("ct_shell_stopped_d"), action: startBtn }));
  const bar = h(
    "div",
    { class: "ct-shell__bar" },
    h("p", { class: "ct-shell__status", role: "status" }, led(() => SHELL_LED[state()]), h("span", null, () => t(SHELL_TEXT[state()]))),
    button({ label: t("ct_shell_reconnect"), icon: "refresh-cw", size: "sm", disabled: () => !running() || state() === "connecting", onClick: () => void connect() })
  );
  return section(
    { title: t("ct_tab_shell"), description: t("ct_shell_d") },
    stopped,
    h("div", { class: "ct-shell", hidden: () => !running() }, bar, h("div", { class: "ct-shell__frame", onClick: () => handle?.focus() }, term))
  );
}

// ----------------------------------------------------------------- manage

function manage(scope: Scope, c: () => Container, markLeaving: (v: boolean) => void): HTMLElement {
  // Description + expiry
  const desc = textField({ label: t("ct_desc"), maxlength: 280, value: untrack(c).description ?? "", hint: t("ct_desc_hint") });
  const exp = textField({ label: t("ct_expires"), mono: true, value: untrack(c).expiresAt ?? "", hint: t("ct_expires_hint"), attrs: { type: "date" } });
  const meta = form({
    label: t("ct_meta_title"),
    fields: [desc, exp],
    submit: async () => {
      const x = c();
      await api(path(x, "/meta"), { method: "PUT", body: { description: desc.value().trim(), expiresAt: exp.value() } });
      toast.ok(t("ct_meta_saved", { name: x.name }));
      logActivity(t("ct_meta_saved", { name: x.name }));
      void refreshInventory().catch(() => {});
    },
    actions: (busy) => [button({ label: t("ct_save"), type: "submit", variant: "primary", icon: "check", busy })],
  });

  // Owner (accounts list: best effort, the current owner stays selectable)
  const users = resource(scope, (signal) => api<{ users?: UserAccount[] }>("/api/users", { signal }));
  const list = computed(() => (users.data()?.users ?? []).filter((u) => u && u.id && u.email));
  const label = (u: UserAccount) => {
    const full = ((u.first_name || "") + " " + (u.last_name || "")).trim();
    return full ? full + " · " + u.email : u.email;
  };
  const owner = selectField({
    label: t("col_owner"),
    hint: t("ct_owner_hint"),
    options: () => [{ value: "", label: t("ct_unassigned") }, ...list().map((u) => ({ value: u.id, label: label(u) }))],
  });
  effect(() => {
    const us = list();
    const o = (untrack(c).owner || "").toLowerCase();
    // after the select has rebuilt its options
    if (users.data()) {
      const id = us.find((u) => u.email.toLowerCase() === o || u.id === untrack(c).owner)?.id ?? "";
      queueMicrotask(() => owner.set(id));
    }
  });
  const usersErr = h("div");
  effect(() => usersErr.replaceChildren(users.error() ? callout({ tone: "warn", title: t("ct_users_failed"), body: users.error()! }) : ""));
  const own = form({
    label: t("ct_owner_title"),
    fields: [owner],
    submit: async () => {
      const x = c();
      const v = owner.value();
      await api(path(x, "/owner"), { method: "PUT", body: { owner: v === "" ? null : v } });
      const msg = v ? t("ct_owner_saved", { name: x.name, owner: list().find((u) => u.id === v)?.email ?? v }) : t("ct_owner_cleared", { name: x.name });
      toast.ok(msg);
      logActivity(msg);
      void refreshInventory().catch(() => {});
    },
    actions: (busy) => [button({ label: t("ct_owner_apply"), type: "submit", icon: "user", busy })],
  });

  // Delete
  const del = async () => {
    const x = c();
    const ok = await confirmDialog({ title: t("ct_del_t", { name: x.name }), body: t("ct_del_d"), confirmLabel: t("act_delete_named", { name: x.name }), danger: true, typed: x.name });
    if (!ok) return;
    try {
      markLeaving(true);
      await api(path(x), { method: "DELETE" });
      toast.ok(t("ct_deleted", { name: x.name }));
      logActivity(t("ct_deleted", { name: x.name }));
      void refreshInventory().catch(() => {});
      navigate("#/machines");
    } catch (e) {
      markLeaving(false);
      toast.error(t("ct_del_failed", { name: x.name }), errorText(e));
    }
  };

  return h(
    "div",
    { class: "ct-narrow" },
    section({ title: t("ct_meta_title") }, meta.el),
    section({ title: t("ct_owner_title") }, usersErr, own.el),
    section(
      { title: t("ct_danger_title"), class: "ct-danger" },
      h("p", { class: "sec__desc" }, t("ct_del_hint")),
      button({ label: () => t("act_delete_named", { name: c().name }), icon: "trash-2", variant: "danger", onClick: () => void del() })
    )
  );
}
