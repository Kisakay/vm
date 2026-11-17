/**
 * Settings tabs of an account session (#/settings): profile (names, photo,
 * email change with a 6-digit code), security (password, TOTP enrolment
 * with a QR code, TOTP removal), SSH keys, signed-in sessions.
 * Endpoints: /api/auth/{profile,avatar,email-request,email-confirm,
 * password,totp-setup,totp-enable,totp-disable,ssh-keys,sessions}.
 */
import { h, icon, svg } from "../../core/dom.js";
import { effect, signal } from "../../core/signal.js";
import { t, fmt, type Key } from "../../core/i18n.js";
import { api, ApiError, endpoints, errorText } from "../../core/api.js";
import { resource } from "../../core/resource.js";
import type { Scope } from "../../core/scope.js";
import { passwordProblem, validEmail } from "../../core/validate.js";
import type { IconName } from "../../core/icons.js";
import { qrPath } from "../../core/qr.js";
import {
  avatar,
  bumpAvatar,
  button,
  callout,
  confirmDialog,
  copyField,
  emptyState,
  fileDrop,
  form,
  FieldError,
  iconButton,
  led,
  openDialog,
  section,
  skeleton,
  textareaField,
  textField,
  toast,
} from "../../ui/index.js";
import { me, patchMe, displayName } from "../../store.js";

const AVATAR_MAX = 512 * 1024;
const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp"];

// ----------------------------------------------------------------- profile

export function profileTab(scope: Scope): HTMLElement {
  return h("div", { class: "settings__panel" }, photoSection(), namesSection(), emailSection(scope));
}

function photoSection(): HTMLElement {
  const busy = signal(false);
  const face = h("div", { class: "settings-photo__face" });
  effect(() => {
    const m = me();
    face.replaceChildren(avatar({ userId: m?.userId, email: m?.email, name: displayName(m), hasAvatar: !!m?.avatar }, 96));
  });

  const upload = async (file: File) => {
    if (!AVATAR_TYPES.includes(file.type)) return void toast.error(t("settings_photo_bad_type"), t("settings_photo_d"));
    if (file.size > AVATAR_MAX) return void toast.error(t("settings_photo_too_big", { size: fmt.bytes(file.size) }), t("settings_photo_d"));
    busy.set(true);
    try {
      const fd = new FormData();
      fd.append("avatar", file);
      const j = await api<{ avatar: string }>("/api/auth/avatar", { method: "POST", body: fd, hv: null });
      bumpAvatar(me.peek()?.userId ?? "");
      patchMe({ avatar: j.avatar || "set" });
      toast.ok(t("settings_photo_saved"));
    } catch (e) {
      toast.error(t("settings_photo_failed"), errorText(e));
    } finally {
      busy.set(false);
    }
  };

  const remove = async () => {
    busy.set(true);
    try {
      await api("/api/auth/avatar", { method: "DELETE", hv: null });
      bumpAvatar(me.peek()?.userId ?? "");
      patchMe({ avatar: "" });
      toast.ok(t("settings_photo_removed"));
    } catch (e) {
      toast.error(t("settings_photo_failed"), errorText(e));
    } finally {
      busy.set(false);
    }
  };

  return section(
    { title: t("settings_photo") },
    h(
      "div",
      { class: "settings-photo" },
      face,
      h(
        "div",
        { class: "settings-photo__side" },
        fileDrop({ label: t("settings_photo_pick"), hint: t("settings_photo_d"), accept: AVATAR_TYPES.join(","), disabled: () => busy(), onFiles: (f) => void upload(f[0]) }),
        h("div", { hidden: () => !me()?.avatar }, button({ label: t("settings_photo_remove"), icon: "trash-2", size: "sm", variant: "ghost", busy: () => busy(), onClick: () => void remove() }))
      )
    )
  );
}

function namesSection(): HTMLElement {
  const m = me.peek();
  const first = textField({ label: t("field_first_name"), maxlength: 64, value: m?.firstName ?? "", autocomplete: "given-name" });
  const last = textField({ label: t("field_last_name"), maxlength: 64, value: m?.lastName ?? "", autocomplete: "family-name" });
  const f = form({
    label: t("settings_names"),
    fields: [first, last],
    submit: async () => {
      const j = await api<{ first_name: string; last_name: string }>("/api/auth/profile", { method: "PUT", body: { first_name: first.value(), last_name: last.value() }, hv: null });
      patchMe({ firstName: j.first_name ?? first.value().trim(), lastName: j.last_name ?? last.value().trim() });
      toast.ok(t("settings_names_saved"));
    },
    actions: (busy) => [button({ label: t("settings_save"), type: "submit", icon: "check", busy })],
    class: "form--narrow",
  });
  return section({ title: t("settings_names"), description: t("settings_names_d") }, f.el);
}

function emailSection(scope: Scope): HTMLElement {
  const step = signal<"idle" | "code">("idle");
  const pending = signal<{ email: string; code?: string } | null>(null);
  const current = h("p", { class: "settings-email__current" }, h("span", { class: "mono" }, () => me()?.email ?? "—"));

  const addr = textField({ label: t("settings_email_new"), type: "email", mono: true, required: true, autocomplete: "email", placeholder: t("acct_email_ph") });
  const ask = form({
    label: t("settings_email_change"),
    fields: [addr],
    validate: () => (validEmail(addr.value()) ? [] : [[addr, t("form_email_invalid")]]),
    submit: async () => {
      const email = addr.value().trim().toLowerCase();
      if (email === me.peek()?.email) throw new FieldError(addr, t("settings_email_same"));
      const j = await api<{ mailed: boolean; code?: string }>("/api/auth/email-request", { method: "POST", body: { email }, hv: null });
      pending.set({ email, code: j.mailed ? undefined : j.code });
      step.set("code");
      scope.after(0, () => code.focus());
    },
    actions: (busy) => [button({ label: t("settings_email_send"), type: "submit", icon: "send", busy })],
    class: "form--narrow",
  });

  const code = textField({ label: t("settings_email_code"), mono: true, required: true, inputmode: "numeric", autocomplete: "one-time-code", maxlength: 6, placeholder: "123456" });
  const confirm = form({
    label: t("settings_email_confirm"),
    fields: [code],
    validate: () => (/^\d{6}$/.test(code.value().trim()) ? [] : [[code, t("login_totp_invalid")]]),
    submit: async () => {
      const j = await api<{ email: string }>("/api/auth/email-confirm", { method: "POST", body: { code: code.value().trim() }, hv: null });
      patchMe({ email: j.email });
      toast.ok(t("settings_email_done", { email: j.email }));
      code.set("");
      addr.set("");
      pending.set(null);
      step.set("idle");
    },
    actions: (busy) => [
      button({
        label: t("cancel"),
        onClick: () => {
          pending.set(null);
          step.set("idle");
        },
      }),
      button({ label: t("settings_email_confirm"), type: "submit", variant: "primary", icon: "check", busy }),
    ],
    class: "form--narrow",
  });

  const sent = h("div");
  effect(() => {
    const p = pending();
    sent.replaceChildren(
      !p ? "" : p.code ? callout({ tone: "warn", title: t("settings_email_nosmtp", { code: p.code }), body: t("settings_email_nosmtp_d") }) : callout({ tone: "info", title: t("settings_email_sent", { email: p.email }), body: t("settings_email_sent_d") })
    );
  });

  return section(
    { title: t("settings_email"), description: t("settings_email_d") },
    current,
    h("div", { hidden: () => step() !== "idle" }, ask.el),
    h("div", { class: "settings-email__code", hidden: () => step() !== "code" }, sent, confirm.el)
  );
}

// ---------------------------------------------------------------- security

export function securityTab(scope: Scope): HTMLElement {
  return h("div", { class: "settings__panel" }, passwordSection(), totpSection(scope));
}

function passwordSection(): HTMLElement {
  const cur = textField({ label: t("settings_pw_current"), type: "password", required: true, autocomplete: "current-password" });
  const nw = textField({ label: t("setpw_new"), type: "password", required: true, autocomplete: "new-password", hint: t("pw_rules") });
  const again = textField({ label: t("setpw_again"), type: "password", required: true, autocomplete: "new-password" });
  const f = form({
    label: t("settings_pw"),
    fields: [cur, nw, again],
    validate: () => {
      const p = passwordProblem(nw.value());
      if (p) return [[nw, t(p)]];
      if (nw.value() !== again.value()) return [[again, t("setpw_mismatch")]];
      return [];
    },
    submit: async () => {
      try {
        await api("/api/auth/password", { method: "POST", body: { current: cur.value(), new: nw.value() }, hv: null });
      } catch (e) {
        if (e instanceof ApiError && e.status === 403) throw new FieldError(cur, t("settings_pw_wrong"));
        throw e;
      }
      cur.set("");
      nw.set("");
      again.set("");
      toast.ok(t("settings_pw_done"), t("settings_pw_done_d"));
    },
    actions: (busy) => [button({ label: t("settings_pw_submit"), type: "submit", icon: "check", busy })],
    class: "form--narrow",
  });
  return section({ title: t("settings_pw"), description: t("settings_pw_d") }, f.el);
}

type TotpState = { kind: "loading" } | { kind: "error"; msg: string } | { kind: "off" } | { kind: "on" } | { kind: "enrol"; secret: string; url: string };

function totpSection(scope: Scope): HTMLElement {
  const state = signal<TotpState>({ kind: "loading" });
  const load = async () => {
    try {
      const v = await endpoints.verify(scope.signal);
      state.set({ kind: v.totp ? "on" : "off" });
    } catch (e) {
      if (scope.alive) state.set({ kind: "error", msg: errorText(e) });
    }
  };
  void load();
  const busy = signal(false);

  const start = async () => {
    busy.set(true);
    try {
      const j = await api<{ secret: string; url: string }>("/api/auth/totp-setup", { hv: null });
      state.set({ kind: "enrol", secret: j.secret, url: j.url });
    } catch (e) {
      toast.error(t("settings_totp_failed"), errorText(e));
    } finally {
      busy.set(false);
    }
  };

  const disable = () => {
    const pw = textField({ label: t("settings_pw_current"), type: "password", required: true, autocomplete: "current-password" });
    const f = form({
      label: t("settings_totp_disable"),
      fields: [pw],
      submit: async () => {
        try {
          await api("/api/auth/totp-disable", { method: "POST", body: { password: pw.value() }, hv: null });
        } catch (e) {
          if (e instanceof ApiError && e.status === 403) throw new FieldError(pw, t("settings_pw_wrong"));
          throw e;
        }
        d.close("ok");
        state.set({ kind: "off" });
        toast.ok(t("settings_totp_disabled"), t("settings_totp_disabled_d"));
      },
      actions: (b) => [button({ label: t("cancel"), onClick: () => d.close() }), button({ label: t("settings_totp_disable"), type: "submit", variant: "danger", busy: b })],
    });
    const d = openDialog({ title: t("settings_totp_disable_t"), description: t("settings_totp_disable_d"), tone: "danger", body: f.el, dismissable: () => !f.busy() });
  };

  const box = h("div", { class: "totp" });
  effect(() => {
    const s = state();
    if (s.kind === "loading") return void box.replaceChildren(skeleton("lines", 2));
    if (s.kind === "error") return void box.replaceChildren(callout({ tone: "fault", title: t("settings_totp_failed"), body: s.msg, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void load() }) }));
    if (s.kind === "enrol") return void box.replaceChildren(scope.run(() => enrolPanel(s.secret, s.url, () => state.set({ kind: "on" }), () => state.set({ kind: "off" }))));
    const on = s.kind === "on";
    box.replaceChildren(
      h("p", { class: "settings__state totp__state" }, led(on ? "run" : "idle"), h("b", null, t(on ? "settings_totp_on" : "settings_totp_off")), h("span", null, t(on ? "settings_totp_on_d" : "settings_totp_off_d"))),
      h(
        "div",
        { class: "totp__actions" },
        on
          ? button({ label: t("settings_totp_disable"), icon: "ban", variant: "danger", onClick: disable })
          : button({ label: t("settings_totp_enable"), icon: "shield-check", variant: "primary", busy: () => busy(), onClick: () => void start() })
      )
    );
  });
  return section({ title: t("settings_totp"), description: t("settings_totp_d") }, box);
}

/** QR code of the otpauth:// URL: dark modules on a light quiet zone. */
function qrImage(url: string): Element {
  let q: { size: number; d: string };
  try {
    q = qrPath(url);
  } catch {
    return callout({ tone: "warn", title: t("settings_totp_noqr") });
  }
  const el = svg(
    "svg",
    { viewBox: "0 0 " + q.size + " " + q.size, width: 200, height: 200, class: "qr", role: "img", "aria-label": t("settings_totp_qr"), "shape-rendering": "crispEdges" },
    svg("rect", { width: q.size, height: q.size, class: "qr__bg" }),
    svg("path", { d: q.d, class: "qr__fg" })
  );
  return el;
}

function enrolPanel(secret: string, url: string, onEnabled: () => void, onCancel: () => void): HTMLElement {
  const code = textField({ label: t("settings_totp_code"), mono: true, required: true, inputmode: "numeric", autocomplete: "one-time-code", maxlength: 6, placeholder: "123456", hint: t("login_totp_hint") });
  const f = form({
    label: t("settings_totp_enable"),
    fields: [code],
    validate: () => (/^\d{6}$/.test(code.value().trim()) ? [] : [[code, t("login_totp_invalid")]]),
    submit: async () => {
      try {
        await api("/api/auth/totp-enable", { method: "POST", body: { code: code.value().trim() }, hv: null });
      } catch (e) {
        // The server discards the pending secret on a wrong code.
        toast.error(t("settings_totp_wrong"), t("settings_totp_wrong_d"));
        onCancel();
        throw e;
      }
      toast.ok(t("settings_totp_enabled"));
      onEnabled();
    },
    actions: (busy) => [button({ label: t("cancel"), onClick: onCancel }), button({ label: t("settings_totp_activate"), type: "submit", variant: "primary", icon: "shield-check", busy })],
  });
  const step = (n: number, title: Key, ...body: Node[]) => h("li", { class: "enrol__step" }, h("span", { class: "enrol__n", "aria-hidden": "true" }, String(n)), h("div", { class: "enrol__body" }, h("p", { class: "enrol__title" }, t(title)), ...body));
  const panel = h(
    "ol",
    { class: "enrol" },
    step(1, "settings_totp_step_scan", h("div", { class: "enrol__qr" }, qrImage(url))),
    step(2, "settings_totp_step_secret", copyField({ label: t("settings_totp_secret"), value: secret })),
    step(3, "settings_totp_step_code", f.el)
  );
  queueMicrotask(() => code.focus());
  return panel;
}

// --------------------------------------------------------------------- ssh

interface SshKey {
  id: string;
  label: string;
  key_type: string;
  fingerprint: string;
  created_at?: number;
}

export function sshTab(scope: Scope): HTMLElement {
  const keys = resource(scope, (s) => api<{ keys: SshKey[] }>("/api/auth/ssh-keys", { signal: s, hv: null }).then((j) => j.keys ?? []));
  const list = h("div");
  effect(() => {
    if (keys.loading() && !keys.data()) return void list.replaceChildren(skeleton("lines", 2));
    if (keys.error() && !keys.data()) return void list.replaceChildren(callout({ tone: "fault", title: t("settings_ssh_failed"), body: keys.error()!, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void keys.reload() }) }));
    const ks = keys.data() ?? [];
    list.replaceChildren(
      ks.length
        ? h(
            "ul",
            { class: "set-list", "aria-label": t("settings_ssh") },
            ks.map((k) =>
              h(
                "li",
                { class: "set-item" },
                h("span", { class: "set-item__icon", "aria-hidden": "true" }, icon("key-round")),
                h(
                  "div",
                  { class: "set-item__text" },
                  h("p", { class: "set-item__title" }, k.label || t("settings_ssh_nolabel"), h("span", { class: "tag" }, k.key_type)),
                  h("p", { class: "set-item__meta mono" }, k.fingerprint),
                  k.created_at ? h("p", { class: "set-item__meta" }, t("settings_ssh_added", { date: fmt.date(k.created_at) })) : null
                ),
                iconButton({ icon: "trash-2", label: t("settings_ssh_delete", { name: k.label || k.fingerprint }), onClick: () => void del(k) })
              )
            )
          )
        : emptyState({ icon: "key-round", title: t("settings_ssh_empty"), body: t("settings_ssh_empty_d") })
    );
  });

  const del = async (k: SshKey) => {
    const name = k.label || k.fingerprint;
    if (!(await confirmDialog({ title: t("settings_ssh_cf_t", { name }), body: t("settings_ssh_cf_d"), confirmLabel: t("settings_ssh_delete_btn"), danger: true }))) return;
    try {
      await api("/api/auth/ssh-keys/" + encodeURIComponent(k.id), { method: "DELETE", hv: null });
      toast.ok(t("settings_ssh_deleted", { name }));
      await keys.reload({ quiet: true });
    } catch (e) {
      toast.error(t("settings_ssh_delete_failed", { name }), errorText(e));
    }
  };

  const key = textareaField({ label: t("settings_ssh_key"), mono: true, required: true, rows: 3, placeholder: "ssh-ed25519 AAAA… you@laptop" });
  const label = textField({ label: t("settings_ssh_label"), maxlength: 64, placeholder: t("settings_ssh_label_ph"), autocomplete: "off" });
  const f = form({
    label: t("settings_ssh_add"),
    fields: [key, label],
    validate: () => (/^(ssh-|ecdsa-|sk-)\S+\s+\S+/.test(key.value().trim()) ? [] : [[key, t("settings_ssh_bad")]]),
    submit: async () => {
      await api("/api/auth/ssh-keys", { method: "POST", body: { key: key.value().trim(), label: label.value().trim() }, hv: null });
      toast.ok(t("settings_ssh_added_toast"));
      key.set("");
      label.set("");
      await keys.reload({ quiet: true });
    },
    actions: (busy) => [button({ label: t("settings_ssh_add"), type: "submit", icon: "plus", busy })],
  });

  return h("div", { class: "settings__panel" }, section({ title: t("settings_ssh"), description: t("settings_ssh_d") }, list), section({ title: t("settings_ssh_add") }, f.el));
}

// ---------------------------------------------------------------- sessions

interface Session {
  id: string;
  current: boolean;
  createdAt: number;
  ip: string;
  expires: number;
  client?: { browser?: string; os?: string; device?: string; lang?: string } | null;
  label?: string;
}

const DEVICE_ICON: Record<string, IconName> = { phone: "smartphone", tablet: "tablet", laptop: "laptop", server: "server" };

function sessionTitle(s: Session): string {
  if (s.label) return s.label;
  const parts = [s.client?.browser, s.client?.os].filter((p): p is string => !!p && p !== "?");
  return parts.length ? parts.join(" · ") : t("settings_sess_unknown");
}

export function sessionsTab(scope: Scope): HTMLElement {
  const sess = resource(scope, (s) => api<{ sessions: Session[] }>("/api/auth/sessions", { signal: s, hv: null }).then((j) => (j.sessions ?? []).sort((a, b) => Number(b.current) - Number(a.current) || b.createdAt - a.createdAt)));
  const reload = () => sess.reload({ quiet: true });

  const rename = (s: Session) => {
    const name = textField({ label: t("settings_sess_name"), maxlength: 64, value: s.label ?? "", placeholder: sessionTitle({ ...s, label: "" }), autocomplete: "off", hint: t("settings_sess_name_hint") });
    const f = form({
      label: t("settings_sess_rename"),
      fields: [name],
      submit: async () => {
        await api("/api/auth/sessions/" + encodeURIComponent(s.id), { method: "PUT", body: { label: name.value().trim() }, hv: null });
        d.close("ok");
        toast.ok(t("settings_sess_renamed"));
        await reload();
      },
      actions: (b) => [button({ label: t("cancel"), onClick: () => d.close() }), button({ label: t("settings_save"), type: "submit", variant: "primary", busy: b })],
    });
    const d = openDialog({ title: t("settings_sess_rename_t", { name: sessionTitle(s) }), body: f.el, dismissable: () => !f.busy() });
  };

  const revoke = async (s: Session) => {
    try {
      await api("/api/auth/sessions/" + encodeURIComponent(s.id), { method: "DELETE", hv: null });
      toast.ok(t("settings_sess_revoked", { name: sessionTitle(s) }));
      await reload();
    } catch (e) {
      toast.error(t("settings_sess_failed"), errorText(e));
    }
  };

  const revokeOthers = async () => {
    if (!(await confirmDialog({ title: t("settings_sess_others_t"), body: t("settings_sess_others_d"), confirmLabel: t("settings_sess_others"), danger: true }))) return;
    try {
      const j = await api<{ revoked: number }>("/api/auth/sessions?all=1", { method: "DELETE", hv: null });
      toast.ok(t("settings_sess_others_done", { n: j.revoked ?? 0 }));
      await reload();
    } catch (e) {
      toast.error(t("settings_sess_failed"), errorText(e));
    }
  };

  const list = h("div");
  effect(() => {
    if (sess.loading() && !sess.data()) return void list.replaceChildren(skeleton("lines", 3));
    if (sess.error() && !sess.data()) return void list.replaceChildren(callout({ tone: "fault", title: t("settings_sess_load_failed"), body: sess.error()!, action: button({ label: t("retry"), icon: "refresh-cw", onClick: () => void sess.reload() }) }));
    const ss = sess.data() ?? [];
    list.replaceChildren(
      h(
        "ul",
        { class: "set-list", "aria-label": t("settings_sess") },
        ss.map((s) =>
          h(
            "li",
            { class: ["set-item", s.current && "set-item--current"] },
            h("span", { class: "set-item__icon", "aria-hidden": "true" }, icon(DEVICE_ICON[s.client?.device ?? ""] ?? "monitor")),
            h(
              "div",
              { class: "set-item__text" },
              h("p", { class: "set-item__title" }, sessionTitle(s), s.current ? h("span", { class: "tag tag--warn" }, t("settings_sess_current")) : null),
              h(
                "p",
                { class: "set-item__meta" },
                h("span", { class: "mono" }, s.ip),
                " · ",
                t("settings_sess_since", { date: fmt.dateTime(s.createdAt) }),
                s.client?.lang && s.client.lang !== "?" ? " · " + s.client.lang : ""
              ),
              h("p", { class: "set-item__meta" }, t("settings_sess_expires", { date: fmt.dateTime(s.expires) }))
            ),
            h(
              "div",
              { class: "set-item__actions" },
              iconButton({ icon: "pencil", label: t("settings_sess_rename_named", { name: sessionTitle(s) }), onClick: () => rename(s) }),
              s.current ? null : iconButton({ icon: "log-out", label: t("settings_sess_revoke_named", { name: sessionTitle(s) }), onClick: () => void revoke(s) })
            )
          )
        )
      )
    );
  });

  const others = () => (sess.data() ?? []).filter((s) => !s.current).length;
  return h(
    "div",
    { class: "settings__panel" },
    section(
      {
        title: t("settings_sess"),
        description: t("settings_sess_d"),
        actions: [button({ label: t("settings_sess_others"), icon: "log-out", size: "sm", disabled: () => others() === 0, onClick: () => void revokeOthers() })],
      },
      list
    )
  );
}
