/**
 * #/accounts (admin) - every account of the panel: invite (the link is
 * shown to copy when the mail does not arrive), edit names / email / role,
 * resend the invitation, reset the access, disable / enable, delete with
 * transfer or release of the machines, and the machines (VMs and
 * containers) an account may use, with a per-machine quota.
 *
 * Rules that the server enforces (last active admin, self) are mirrored in
 * parts/accounts-logic.ts so the menu says why an action is unavailable;
 * the server stays the judge and its message lands in a toast.
 */
import { h, icon } from "../core/dom.js";
import { computed, effect, signal, type Signal } from "../core/signal.js";
import { t, tn, fmt, type Key } from "../core/i18n.js";
import type { ViewCtx } from "../core/router.js";
import { api, errorText } from "../core/api.js";
import { resource } from "../core/resource.js";
import { validEmail } from "../core/validate.js";
import type { UserAccount } from "../core/types.js";
import {
  avatar,
  button,
  callout,
  checkbox,
  confirmDialog,
  copyField,
  emptyState,
  form,
  led,
  menuButton,
  openDialog,
  searchBox,
  section,
  segmented,
  selectField,
  skeleton,
  table,
  textField,
  toast,
  type Field,
  type MenuEntry,
} from "../ui/index.js";
import { setActions } from "../shell/page.js";
import { me, machines, refreshInventory, inventoryReady } from "../store.js";
import {
  assignPayload,
  assignRows,
  canDelete,
  canDemote,
  canDisable,
  fullName,
  isActive,
  matchesAccount,
  parseQuota,
  roleOf,
  sortAccounts,
  transferTargets,
  type AccountRole,
  type AssignRow,
  type Refusal,
} from "./parts/accounts-logic.js";
import { revokeToken, tokenRow } from "./parts/settings-tokens.js";
import { sortTokens, type ApiToken, type ScopeInfo } from "./parts/tokens-logic.js";

/**
 * Last invitation / reset link, kept while the panel is open so the admin
 * can still copy it after a re-render (the 2.x screen lost it in a toast).
 */
const lastLink = signal<{ email: string; url: string; kind: "invite" | "reset" } | null>(null);

const REFUSAL: Record<Exclude<Refusal, null>, Key> = { self: "acct_refuse_self", last_admin: "acct_refuse_last_admin" };

function label(u: UserAccount): string {
  return fullName(u) || u.email;
}

const userPath = (u: UserAccount, rest = "") => "/api/users/" + encodeURIComponent(u.id) + rest;

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const users = resource(ctx.scope, (signal) => api<{ users: UserAccount[] }>("/api/users", { signal }).then((j) => j.users ?? []));
  const reload = () => users.reload({ quiet: true });
  const meId = () => me()?.userId ?? "";
  const query = signal("");

  setActions(button({ label: t("acct_invite"), icon: "plus", variant: "primary", onClick: () => inviteDialog(reload) }));
  // Machines + owners of the selected node, for the assignment dialog.
  void refreshInventory(ctx.scope.signal).catch(() => {});

  // ------------------------------------------------------------ link card
  const linkSlot = h("div");
  effect(() => {
    const l = lastLink();
    linkSlot.replaceChildren(
      l
        ? h(
            "div",
            { class: "acct-link", role: "status" },
            h("p", { class: "acct-link__title" }, icon("send", { size: 16 }), t(l.kind === "invite" ? "acct_link_invite" : "acct_link_reset", { email: l.email })),
            h("p", { class: "acct-link__hint" }, t("acct_link_hint")),
            copyField({ label: t("acct_link_label"), value: l.url }),
            h("div", { class: "acct-link__actions" }, button({ label: t("acct_link_hide"), icon: "x", size: "sm", variant: "ghost", onClick: () => lastLink.set(null) }))
          )
        : ""
    );
  });

  // ------------------------------------------------------------ list
  const all = computed(() => users.data() ?? []);
  const list = computed(() => sortAccounts(all().filter((u) => matchesAccount(u, query()))));
  const tally = h("p", { class: "tally", "aria-live": "polite" });
  effect(() => {
    const a = all();
    const admins = a.filter((u) => roleOf(u) === "admin").length;
    const off = a.filter((u) => !isActive(u)).length;
    tally.replaceChildren(
      h("span", { class: "tally__total" }, tn(a.length, "acct_count_one", "acct_count_many")),
      h("span", { class: "tally__item" }, h("b", null, String(admins)), " ", t("acct_admins")),
      ...(off ? [h("span", { class: "tally__item" }, led("idle"), h("b", null, String(off)), " ", t("acct_disabled_n"))] : [])
    );
  });

  const linkAction = async (u: UserAccount, kind: "invite" | "reset") => {
    if (kind === "reset" && !(await confirmDialog({ title: t("acct_cf_reset_t", { name: label(u) }), body: t("acct_cf_reset_d"), confirmLabel: t("acct_reset") }))) return;
    try {
      const j = await api<{ inviteUrl: string }>(userPath(u, "/" + kind), { method: "POST" });
      lastLink.set({ email: u.email, url: j.inviteUrl || "", kind });
      toast.ok(t(kind === "invite" ? "acct_toast_resent" : "acct_toast_reset", { email: u.email }));
    } catch (e) {
      toast.error(t(kind === "invite" ? "acct_fail_resend" : "acct_fail_reset", { email: u.email }), errorText(e));
    }
  };

  const rowMenu = (u: UserAccount): HTMLElement => {
    const items = (): MenuEntry[] => {
      const us = all();
      const dis = canDisable(us, u, meId());
      const del = canDelete(us, u, meId());
      const active = isActive(u);
      const off = active ? undefined : t("acct_off_short");
      return [
        { label: t("acct_edit"), icon: "pencil", onSelect: () => editDialog(u, us, meId(), reload) },
        { label: t("acct_tokens"), icon: "key-round", onSelect: () => tokensDialog(u) },
        "separator",
        { label: t("acct_resend"), icon: "send", disabled: !active, hint: off, onSelect: () => void linkAction(u, "invite") },
        { label: t("acct_reset"), icon: "key-round", disabled: !active, hint: off, onSelect: () => void linkAction(u, "reset") },
        active
          ? { label: t("acct_disable"), icon: "ban", disabled: !!dis, hint: dis ? t(REFUSAL[dis]) : undefined, onSelect: () => void disable(u, reload) }
          : { label: t("acct_enable"), icon: "check", onSelect: () => void enable(u, reload) },
        "separator",
        { label: t("acct_delete"), icon: "trash-2", danger: true, disabled: !!del, hint: del ? t(REFUSAL[del]) : undefined, onSelect: () => deleteDialog(u, us, reload) },
      ];
    };
    return menuButton({ label: t("acct_more", { name: label(u) }), icon: "ellipsis", size: "sm", items });
  };

  const theTable = table<UserAccount>({
    label: t("nav_accounts"),
    rows: () => list(),
    key: (u) => u.id,
    columns: [
      {
        id: "name",
        label: t("acct_col_account"),
        sort: (u) => label(u).toLowerCase(),
        cell: (u) =>
          h(
            "div",
            { class: "acct-who" },
            avatar({ userId: u.id, email: u.email, name: fullName(u), hasAvatar: !!u.avatar }, 32),
            h(
              "div",
              { class: "acct-who__text" },
              h("span", { class: "acct-who__name" }, fullName(u) || u.email, u.id === meId() ? h("span", { class: "tag" }, t("acct_you")) : null),
              fullName(u) ? h("span", { class: "acct-who__mail" }, u.email) : null
            )
          ),
      },
      { id: "role", label: t("acct_col_role"), sort: (u) => roleOf(u), cell: (u) => h("span", { class: ["tag", roleOf(u) === "admin" && "tag--warn"] }, t(roleOf(u) === "admin" ? "role_admin" : "role_user")) },
      {
        id: "state",
        label: t("acct_col_state"),
        sort: (u) => (isActive(u) ? 0 : 1),
        cell: (u) => h("span", { class: "acct-state" }, led(isActive(u) ? "run" : "idle"), t(isActive(u) ? "acct_active" : "acct_disabled")),
      },
      { id: "machines", label: t("acct_col_machines"), wide: true, sort: (u) => (u.vms ?? []).length, cell: machineCell },
      { id: "created", label: t("acct_col_created"), wide: true, sort: (u) => u.created_at, cell: (u) => h("time", { datetime: new Date(u.created_at).toISOString() }, fmt.date(u.created_at)) },
      {
        id: "act",
        label: t("col_actions"),
        align: "end",
        cell: (u) =>
          h(
            "div",
            { class: "acct-actions" },
            button({ label: t("acct_machines_btn"), icon: "server", size: "sm", onClick: () => assignDialog(u, reload), attrs: { "aria-label": t("acct_assign_named", { name: label(u) }) } }),
            rowMenu(u)
          ),
      },
    ],
    empty: () =>
      query().trim()
        ? emptyState({ icon: "search", title: t("acct_nomatch", { q: query().trim() }), action: button({ label: t("filter_clear"), icon: "x", onClick: () => query.set("") }) })
        : emptyState({ icon: "users", title: t("acct_empty"), body: t("acct_empty_d") }),
  });

  const body = h("div");
  effect(() => {
    if (users.loading() && !users.data()) return void body.replaceChildren(skeleton("lines", 5));
    if (users.error() && !users.data())
      return void body.replaceChildren(callout({ tone: "fault", title: t("acct_load_failed"), body: users.error()!, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void users.reload() }) }));
    body.replaceChildren(theTable);
  });

  root.append(
    h(
      "div",
      { class: "accounts" },
      linkSlot,
      section(
        { description: t("acct_intro") },
        h("div", { class: "toolbar", role: "search", "aria-label": t("acct_search") }, searchBox({ label: t("acct_search"), placeholder: t("acct_search_ph"), value: query })),
        tally,
        body
      )
    )
  );
}

function machineCell(u: UserAccount): HTMLElement {
  const names = u.vms ?? [];
  if (!names.length) return h("span", { class: "acct-none" }, t("acct_no_machine"));
  const shown = names.slice(0, 3);
  return h(
    "span",
    { class: "acct-machines" },
    shown.map((n) => h("code", { class: "acct-machine" }, n)),
    names.length > shown.length ? h("span", { class: "acct-more" }, t("acct_more_n", { n: names.length - shown.length })) : null
  );
}

const errorLine = (err: () => string | null) => h("div", { class: "form__alert", role: "alert", hidden: () => !err() }, icon("circle-x", { size: 16 }), h("span", null, () => err() ?? ""));

// ------------------------------------------------------------------ invite

function roleField(value: Signal<AccountRole>, refused: string | null = null): HTMLElement {
  const seg = segmented({
    label: t("acct_col_role"),
    value,
    options: [
      { value: "user", label: t("role_user") },
      { value: "admin", label: t("role_admin") },
    ],
  });
  if (refused) seg.querySelectorAll("button").forEach((b) => b.setAttribute("disabled", ""));
  return h(
    "div",
    { class: "field" },
    h("span", { class: "field__label", "aria-hidden": "true" }, t("acct_col_role")),
    seg,
    h("p", { class: "field__hint" }, () => refused ?? t(value() === "admin" ? "acct_role_admin_d" : "acct_role_user_d"))
  );
}

function inviteDialog(reload: () => Promise<void>): void {
  const email = textField({ label: t("login_email"), type: "email", autocomplete: "off", required: true, mono: true, placeholder: t("acct_email_ph") });
  const first = textField({ label: t("field_first_name"), maxlength: 64, autocomplete: "off" });
  const last = textField({ label: t("field_last_name"), maxlength: 64, autocomplete: "off" });
  const role = signal<AccountRole>("user");
  const f = form({
    label: t("acct_invite"),
    fields: [email, first, last],
    extra: [roleField(role)],
    validate: () => (validEmail(email.value().trim()) ? [] : [[email, t("form_email_invalid")]]),
    submit: async () => {
      const addr = email.value().trim().toLowerCase();
      const j = await api<{ inviteUrl: string }>("/api/users", { method: "POST", body: { email: addr, first_name: first.value().trim(), last_name: last.value().trim(), role: role.peek() } });
      lastLink.set({ email: addr, url: j.inviteUrl || "", kind: "invite" });
      toast.ok(t("acct_toast_invited", { email: addr }));
      d.close("ok");
      await reload();
    },
    actions: (busy) => [button({ label: t("cancel"), onClick: () => d.close() }), button({ label: t("acct_invite_submit"), type: "submit", variant: "primary", icon: "send", busy })],
  });
  const d = openDialog({ title: t("acct_invite"), description: t("acct_invite_d"), body: f.el, size: "md", dismissable: () => !f.busy() });
}

// -------------------------------------------------------------------- edit

function editDialog(u: UserAccount, all: readonly UserAccount[], meId: string, reload: () => Promise<void>): void {
  const first = textField({ label: t("field_first_name"), maxlength: 64, value: u.first_name || "", autocomplete: "off" });
  const last = textField({ label: t("field_last_name"), maxlength: 64, value: u.last_name || "", autocomplete: "off" });
  const email = textField({ label: t("login_email"), type: "email", mono: true, required: true, value: u.email, autocomplete: "off", hint: t("acct_email_edit_hint") });
  const role = signal<AccountRole>(roleOf(u));
  const refuse = canDemote(all, u, meId);
  const f = form({
    label: t("acct_edit"),
    fields: [first, last, email],
    extra: [roleField(role, refuse ? t(REFUSAL[refuse]) : null)],
    validate: () => (validEmail(email.value().trim()) ? [] : [[email, t("form_email_invalid")]]),
    submit: async () => {
      const body: Record<string, string> = {};
      if (first.value().trim() !== (u.first_name || "") || last.value().trim() !== (u.last_name || "")) {
        body.first_name = first.value().trim();
        body.last_name = last.value().trim();
      }
      const addr = email.value().trim().toLowerCase();
      if (addr !== u.email) body.email = addr;
      if (role.peek() !== roleOf(u)) body.role = role.peek();
      if (Object.keys(body).length) {
        await api(userPath(u), { method: "PUT", body });
        toast.ok(t("acct_toast_updated", { name: label(u) }));
        await reload();
      }
      d.close("ok");
    },
    actions: (busy) => [button({ label: t("cancel"), onClick: () => d.close() }), button({ label: t("acct_save"), type: "submit", variant: "primary", icon: "check", busy })],
  });
  const d = openDialog({ title: t("acct_edit_t", { name: label(u) }), body: f.el, size: "md", dismissable: () => !f.busy() });
}

// ------------------------------------------------------- enable / disable

async function disable(u: UserAccount, reload: () => Promise<void>): Promise<void> {
  if (!(await confirmDialog({ title: t("acct_cf_disable_t", { name: label(u) }), body: t("acct_cf_disable_d"), confirmLabel: t("acct_disable"), danger: true }))) return;
  try {
    await api(userPath(u), { method: "DELETE" });
    toast.ok(t("acct_toast_disabled", { name: label(u) }));
    await reload();
  } catch (e) {
    toast.error(t("acct_fail_disable", { name: label(u) }), errorText(e));
  }
}

async function enable(u: UserAccount, reload: () => Promise<void>): Promise<void> {
  try {
    await api(userPath(u, "/enable"), { method: "POST" });
    toast.ok(t("acct_toast_enabled", { name: label(u) }));
    await reload();
  } catch (e) {
    toast.error(t("acct_fail_enable", { name: label(u) }), errorText(e));
  }
}

// ------------------------------------------------------------------ delete

function deleteDialog(u: UserAccount, all: readonly UserAccount[], reload: () => Promise<void>): void {
  const owned = u.vms ?? [];
  const targets = transferTargets(all, u);
  const mode = signal<"transfer" | "release">(targets.length ? "transfer" : "release");
  const target = selectField({ label: t("acct_del_to"), options: targets.map((o) => ({ value: o.id, label: fullName(o) ? fullName(o) + " (" + o.email + ")" : o.email })) });
  const typedOk = signal(false);
  const typed = textField({ label: t("confirm_type", { text: u.email }), mono: true, autocomplete: "off", onInput: (v) => typedOk.set(v.trim() === u.email) });
  const busy = signal(false);
  const err = signal<string | null>(null);

  const choice = owned.length
    ? h(
        "div",
        { class: "acct-del" },
        h("p", null, tn(owned.length, "acct_del_owns_one", "acct_del_owns_many"), " ", h("span", { class: "acct-machines" }, owned.map((n) => h("code", { class: "acct-machine" }, n)))),
        targets.length
          ? segmented({
              label: t("acct_del_what"),
              value: mode,
              options: [
                { value: "transfer", label: t("acct_del_transfer") },
                { value: "release", label: t("acct_del_release") },
              ],
            })
          : null,
        h("div", { hidden: () => mode() !== "transfer" }, target.el),
        h("p", { class: "field__hint" }, () => t(mode() === "transfer" ? "acct_del_transfer_d" : "acct_del_release_d"))
      )
    : null;

  const go = async () => {
    if (!typedOk.peek() || busy.peek()) return;
    busy.set(true);
    err.set(null);
    try {
      // The server only deletes an owner with ?transfer=: releasing is an
      // empty assignment first (machines keep their quota and metadata).
      if (owned.length && mode.peek() === "release") await api(userPath(u, "/vms"), { method: "PUT", body: { vms: [] } });
      const tr = owned.length && mode.peek() === "transfer" ? "&transfer=" + encodeURIComponent(target.value()) : "";
      await api(userPath(u, "?hard=true" + tr), { method: "DELETE" });
      toast.ok(t("acct_toast_deleted", { name: label(u) }));
      d.close("ok");
      void refreshInventory().catch(() => {});
      await reload();
    } catch (e) {
      err.set(errorText(e));
      busy.set(false);
    }
  };

  const d = openDialog({
    title: t("acct_cf_delete_t", { name: label(u) }),
    description: t("acct_cf_delete_d"),
    tone: "danger",
    size: "md",
    dismissable: () => !busy(),
    body: h("div", { class: "form" }, choice, typed.el, errorLine(err)),
    actions: (close) => [
      button({ label: t("cancel"), onClick: () => close() }),
      button({ label: t("acct_delete_named", { name: label(u) }), variant: "danger", icon: "trash-2", busy: () => busy(), disabled: () => !typedOk(), onClick: () => void go() }),
    ],
  });
  typed.input.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") {
      e.preventDefault();
      void go();
    }
  });
}

// -------------------------------------------------------------- machines

function assignDialog(u: UserAccount, reload: () => Promise<void>): void {
  const node = machines()
    .filter((m) => m.kind === "vm" || m.kind === "ct")
    .map((m) => ({ name: m.name, kind: m.kind as "vm" | "ct", quota: m.vm?.quota ?? null, owner: m.owner ?? null }));
  const rows = assignRows(node, u.vms ?? [], u.email);
  const busy = signal(false);
  const err = signal<string | null>(null);
  const fields: Array<{ row: AssignRow; box: Field<boolean>; quota: Field }> = [];

  const line = (r: AssignRow) => {
    const box = checkbox({ label: r.name, checked: r.checked });
    const quota = textField({
      label: t(r.kind === "ct" ? "acct_quota_ct" : "acct_quota_vm", { name: r.name }),
      hideLabel: true,
      inputmode: "numeric",
      maxlength: 3,
      mono: true,
      value: r.quota === null ? "" : String(r.quota),
      placeholder: r.quota === null ? "3" : undefined,
      class: "assign__quota",
    });
    fields.push({ row: r, box, quota });
    const kind = r.kind === "ct" ? t("acct_kind_ct") : r.kind === "vm" ? t("acct_kind_vm") : t("acct_kind_elsewhere");
    return h(
      "li",
      { class: ["assign__row", !r.here && "assign__row--far"] },
      h("div", { class: "assign__name" }, box.el, h("span", { class: "tag" }, kind)),
      h("span", { class: "assign__owner" }, r.owner ? [icon("user", { size: 14 }), t("acct_owned_by", { email: r.owner })] : null),
      r.here ? quota.el : h("span", { class: "assign__keep" }, t("acct_quota_kept"))
    );
  };

  const here = rows.filter((r) => r.here);
  const far = rows.filter((r) => !r.here);
  const listBody = h(
    "div",
    { class: "assign" },
    !inventoryReady() ? callout({ tone: "info", title: t("acct_assign_loading") }) : null,
    here.length
      ? h(
          "div",
          { class: "assign__group" },
          h("p", { class: "assign__head", "aria-hidden": "true" }, h("span", null, t("col_machine")), h("span", null, t("acct_quota"))),
          h("ul", { class: "assign__list", "aria-label": t("acct_assign_here") }, here.map(line))
        )
      : emptyState({ icon: "server", title: t("acct_assign_none"), body: t("acct_assign_none_d") }),
    far.length ? h("div", { class: "assign__group" }, h("p", { class: "assign__sub" }, t("acct_assign_far")), h("ul", { class: "assign__list", "aria-label": t("acct_assign_far") }, far.map(line))) : null,
    h("p", { class: "field__hint" }, t("acct_quota_d")),
    errorLine(err)
  );

  const save = async () => {
    if (busy.peek()) return;
    err.set(null);
    let bad: Field | null = null;
    const next: AssignRow[] = fields.map(({ row, box, quota }) => {
      const q = row.here ? parseQuota(quota.value()) : null;
      quota.setError(null);
      if (box.value() && q !== null && Number.isNaN(q)) {
        quota.setError(t("acct_quota_bad"));
        bad ??= quota;
      }
      return { ...row, checked: box.value(), quota: q };
    });
    if (bad) return void (bad as Field).focus();
    busy.set(true);
    try {
      await api(userPath(u, "/vms"), { method: "PUT", body: assignPayload(next) });
      toast.ok(t("acct_toast_assigned", { name: label(u) }));
      d.close("ok");
      void refreshInventory().catch(() => {});
      await reload();
    } catch (e) {
      err.set(errorText(e));
      busy.set(false);
    }
  };

  const d = openDialog({
    title: t("acct_assign_t", { name: label(u) }),
    description: t("acct_assign_d"),
    size: "lg",
    dismissable: () => !busy(),
    body: listBody,
    actions: (close) => [button({ label: t("cancel"), onClick: () => close() }), button({ label: t("acct_save"), variant: "primary", icon: "check", busy: () => busy(), onClick: () => void save() })],
  });
}

// ------------------------------------------------------------ API tokens

/** An account's personal access tokens (read + revoke; creation is the owner's). */
function tokensDialog(u: UserAccount): void {
  const path = userPath(u, "/tokens");
  const state = signal<{ tokens: ApiToken[]; catalogue: ScopeInfo[] } | { error: string } | null>(null);
  const load = async () => {
    try {
      const [l, c] = await Promise.all([api<{ tokens: ApiToken[] }>(path, { hv: null }), api<{ scopes: ScopeInfo[] }>("/api/auth/scopes", { hv: null })]);
      state.set({ tokens: sortTokens(l.tokens ?? [], Date.now()), catalogue: c.scopes ?? [] });
    } catch (e) {
      state.set({ error: errorText(e) });
    }
  };
  const revoke = async (tk: ApiToken) => {
    if (await revokeToken(tk, path + "/" + encodeURIComponent(tk.id), u.email)) await load();
  };
  const body = h("div", { class: "tok-admin" });
  effect(() => {
    const s = state();
    if (!s) return void body.replaceChildren(skeleton("lines", 3));
    if ("error" in s) return void body.replaceChildren(callout({ tone: "fault", title: t("tok_load_failed"), body: s.error, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void load() }) }));
    body.replaceChildren(
      s.tokens.length
        ? h("ul", { class: "set-list", "aria-label": t("acct_tokens_t", { name: label(u) }) }, s.tokens.map((tk) => tokenRow(tk, s.catalogue, (x) => void revoke(x))))
        : emptyState({ icon: "key-round", title: t("acct_tokens_empty") })
    );
  });
  void load();
  openDialog({
    title: t("acct_tokens_t", { name: label(u) }),
    description: t("acct_tokens_d"),
    size: "lg",
    body,
    actions: (close) => [button({ label: t("close"), onClick: () => close() })],
  });
}
