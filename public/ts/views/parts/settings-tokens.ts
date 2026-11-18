/**
 * Settings → API tokens (account session): personal access tokens of the
 * account. List (prefix, scopes, created, last use, expiry), creation
 * dialog (name, expiry, scope checklist grouped user / admin - the admin
 * group only for admins), one-time reveal card (copy + curl example),
 * revocation with confirmation. Also the read-only list + revoke used by
 * the accounts screen (`tokenRows`).
 * Endpoints: /api/auth/scopes, /api/auth/tokens[/:id].
 */
import { h, icon } from "../../core/dom.js";
import { effect, signal } from "../../core/signal.js";
import { t, fmt, lang } from "../../core/i18n.js";
import { api, errorText } from "../../core/api.js";
import { resource } from "../../core/resource.js";
import type { Scope } from "../../core/scope.js";
import { button, callout, checkbox, codeBlock, confirmDialog, copyField, emptyState, form, iconButton, openDialog, section, selectField, skeleton, textField, toast, type Field } from "../../ui/index.js";
import { curlExample, EXPIRY_CHOICES, expiryBody, groupScopes, isoDay, MAX_DAYS, scopeLabel, sortTokens, tokenState, validTokenName, type ApiToken, type ExpiryChoice, type ScopeInfo } from "./tokens-logic.js";

const EXPIRY_LABEL = { "30": "tok_exp_30", "90": "tok_exp_90", "365": "tok_exp_365", never: "tok_exp_never", date: "tok_exp_date" } as const;

/** One token row (shared with the accounts dialog). */
export function tokenRow(tk: ApiToken, catalogue: readonly ScopeInfo[], onRevoke: (tk: ApiToken) => void): HTMLElement {
  const now = Date.now();
  const st = tokenState(tk, now);
  const lg = lang.peek();
  return h(
    "li",
    { class: ["set-item", "tok", st === "expired" && "tok--expired"] },
    h("span", { class: "set-item__icon", "aria-hidden": "true" }, icon("key-round")),
    h(
      "div",
      { class: "set-item__text" },
      h(
        "p",
        { class: "set-item__title" },
        tk.name,
        st === "expired" ? h("span", { class: "tag tag--fault" }, t("tok_expired")) : st === "soon" ? h("span", { class: "tag tag--warn" }, t("tok_soon")) : null
      ),
      h("p", { class: "set-item__meta mono" }, tk.prefix + "…"),
      h(
        "ul",
        { class: "tok__scopes", "aria-label": t("tok_scopes") },
        tk.scopes.map((s) => h("li", { class: ["tag", s.startsWith("admin:") && "tag--warn"], title: s }, scopeLabel(s, catalogue, lg)))
      ),
      h(
        "p",
        { class: "set-item__meta" },
        t("tok_created", { date: fmt.date(tk.created_at) }),
        " · ",
        tk.last_used_at ? t("tok_used", { ago: fmt.ago(tk.last_used_at), ip: tk.last_used_ip || "?" }) : t("tok_never_used"),
        " · ",
        tk.expires_at === null ? t("tok_no_expiry") : t(st === "expired" ? "tok_expired_on" : "tok_expires_on", { date: fmt.date(tk.expires_at) })
      )
    ),
    h("div", { class: "set-item__actions" }, iconButton({ icon: "trash-2", label: t("tok_revoke_named", { name: tk.name }), onClick: () => onRevoke(tk) }))
  );
}

/** Revocation with confirmation; true when revoked. */
export async function revokeToken(tk: ApiToken, path: string, owner?: string): Promise<boolean> {
  const ok = await confirmDialog({
    title: t("tok_cf_t", { name: tk.name }),
    body: owner ? t("tok_cf_d_other", { email: owner }) : t("tok_cf_d"),
    confirmLabel: t("tok_revoke"),
    danger: true,
  });
  if (!ok) return false;
  try {
    await api(path, { method: "DELETE", hv: null });
    toast.ok(t("tok_revoked", { name: tk.name }));
    return true;
  } catch (e) {
    toast.error(t("tok_revoke_failed", { name: tk.name }), errorText(e));
    return false;
  }
}

export function tokensTab(scope: Scope): HTMLElement {
  const toks = resource(scope, (s) => api<{ tokens: ApiToken[]; max: number }>("/api/auth/tokens", { signal: s, hv: null }));
  const cat = resource(scope, (s) => api<{ scopes: ScopeInfo[] }>("/api/auth/scopes", { signal: s, hv: null }).then((j) => j.scopes ?? []));
  const reload = () => toks.reload({ quiet: true });
  /** The secret of the token just created: shown once, here only. */
  const fresh = signal<{ token: string; item: ApiToken } | null>(null);

  const revoke = async (tk: ApiToken) => {
    if (await revokeToken(tk, "/api/auth/tokens/" + encodeURIComponent(tk.id))) {
      if (fresh.peek()?.item.id === tk.id) fresh.set(null);
      await reload();
    }
  };

  const reveal = h("div");
  effect(() => {
    const f = fresh();
    reveal.replaceChildren(
      f
        ? h(
            "div",
            { class: "tok-reveal", role: "status" },
            h("p", { class: "tok-reveal__title" }, icon("key-round", { size: 16 }), t("tok_reveal_t", { name: f.item.name })),
            h("p", { class: "tok-reveal__hint" }, t("tok_reveal_d")),
            copyField({ label: t("tok_reveal_label"), value: f.token }),
            codeBlock(curlExample(location.origin, f.token, f.item.scopes), { label: t("tok_reveal_curl"), wrap: true }),
            h("div", { class: "tok-reveal__actions" }, button({ label: t("tok_reveal_done"), icon: "check", size: "sm", onClick: () => fresh.set(null) }))
          )
        : ""
    );
  });

  const list = h("div");
  effect(() => {
    if (toks.loading() && !toks.data()) return void list.replaceChildren(skeleton("lines", 3));
    if (toks.error() && !toks.data())
      return void list.replaceChildren(callout({ tone: "fault", title: t("tok_load_failed"), body: toks.error()!, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void toks.reload() }) }));
    const ts = sortTokens(toks.data()?.tokens ?? [], Date.now());
    const catalogue = cat.data() ?? [];
    list.replaceChildren(
      ts.length
        ? h("ul", { class: "set-list", "aria-label": t("tok_title") }, ts.map((tk) => tokenRow(tk, catalogue, (x) => void revoke(x))))
        : emptyState({ icon: "key-round", title: t("tok_empty"), body: t("tok_empty_d") })
    );
  });

  const live = () => (toks.data()?.tokens ?? []).filter((x) => tokenState(x, Date.now()) !== "expired").length;
  const max = () => toks.data()?.max ?? 20;
  const create = () => {
    if (!cat.data()) return void toast.error(t("tok_scopes_failed"), cat.error() ?? "");
    createDialog(cat.data()!, (r) => {
      fresh.set(r);
      void reload();
    });
  };

  return h(
    "div",
    { class: "settings__panel" },
    reveal,
    section(
      {
        title: t("tok_title"),
        description: t("tok_d"),
        actions: [button({ label: t("tok_new"), icon: "plus", size: "sm", disabled: () => !cat.data() || live() >= max(), onClick: create })],
      },
      h("p", { class: "tally", "aria-live": "polite" }, () => t("tok_count", { n: live(), max: max() })),
      list
    ),
    section({ title: t("tok_how"), description: t("tok_how_d") }, h("p", { class: "sec__desc" }, h("a", { href: "/docs", target: "_blank", rel: "noopener" }, t("tok_docs_link"))))
  );
}

function createDialog(catalogue: readonly ScopeInfo[], done: (r: { token: string; item: ApiToken }) => void): void {
  const lg = lang.peek();
  const groups = groupScopes(catalogue);
  const name = textField({ label: t("tok_name"), required: true, maxlength: 64, autocomplete: "off", placeholder: t("tok_name_ph"), hint: t("tok_name_hint") });
  const choice = signal<ExpiryChoice>("90");
  const expiry = selectField({
    label: t("tok_expiry"),
    value: "90",
    options: EXPIRY_CHOICES.map((c) => ({ value: c, label: t(EXPIRY_LABEL[c]) })),
    onChange: (v) => choice.set(v as ExpiryChoice),
  });
  const now = Date.now();
  const date = textField({ label: t("tok_expiry_date"), attrs: { type: "date", min: isoDay(now), max: isoDay(now + MAX_DAYS * 86_400_000) }, value: isoDay(now + 30 * 86_400_000) });
  effect(() => {
    date.el.hidden = choice() !== "date";
  });

  const boxes: Array<{ id: string; box: Field<boolean> }> = [];
  const picked = signal(0);
  const count = () => picked.set(boxes.filter((b) => b.box.value()).length);
  const group = (title: string, desc: string, list: ScopeInfo[], admin: boolean) =>
    h(
      "fieldset",
      { class: ["tok-group", admin && "tok-group--admin"] },
      h("legend", { class: "tok-group__title" }, title),
      h("p", { class: "tok-group__desc" }, desc),
      h(
        "div",
        { class: "tok-group__list" },
        list.map((s) => {
          const box = checkbox({ label: s.label[lg], hint: s.description[lg], name: "scope", onChange: count });
          boxes.push({ id: s.id, box });
          return h("div", { class: "tok-scope" }, box.el, h("code", { class: "tok-scope__id" }, s.id));
        })
      )
    );
  // Groups first: the "tick all" label below compares with boxes.length.
  const userGroup = group(t("tok_group_user"), t("tok_group_user_d"), groups.user, false);
  const adminGroup = groups.admin.length ? group(t("tok_group_admin"), t("tok_group_admin_d"), groups.admin, true) : null;
  const scopes = h(
    "div",
    { class: "tok-scopes" },
    h(
      "div",
      { class: "tok-scopes__head" },
      h("p", { class: "field__label" }, t("tok_scopes"), h("span", { class: "tok-scopes__n", "aria-live": "polite" }, () => t("tok_picked", { n: picked() }))),
      // No wildcard scope: "select all" just ticks every scope allowed.
      button({
        label: () => t(picked() === boxes.length ? "tok_none" : "tok_all"),
        size: "sm",
        variant: "ghost",
        onClick: () => {
          const on = picked.peek() !== boxes.length;
          for (const b of boxes) b.box.set(on);
          count();
        },
      })
    ),
    userGroup,
    adminGroup
  );

  const f = form({
    label: t("tok_new"),
    fields: [name, expiry, date],
    extra: [scopes],
    validate: () => {
      if (!validTokenName(name.value())) return [[name, t("tok_name_bad")]];
      const e = expiryBody(choice(), date.value(), Date.now());
      if ("error" in e) return [[date, t(e.error === "date_past" ? "tok_date_past" : e.error === "date_far" ? "tok_date_far" : "tok_date_invalid")]];
      return [];
    },
    submit: async () => {
      const ids = boxes.filter((b) => b.box.value()).map((b) => b.id);
      if (!ids.length) throw new Error(t("tok_pick_one"));
      const exp = expiryBody(choice(), date.value(), Date.now());
      const j = await api<{ token: string; item: ApiToken }>("/api/auth/tokens", { method: "POST", body: { name: name.value().trim(), scopes: ids, ...exp }, hv: null });
      d.close("ok");
      toast.ok(t("tok_created_toast", { name: j.item.name }));
      done(j);
    },
    actions: (busy) => [button({ label: t("cancel"), onClick: () => d.close() }), button({ label: t("tok_create"), type: "submit", variant: "primary", icon: "key-round", busy })],
    class: "tok-form",
  });
  const d = openDialog({ title: t("tok_new"), description: t("tok_new_d"), size: "lg", body: f.el, dismissable: () => !f.busy() });
}
