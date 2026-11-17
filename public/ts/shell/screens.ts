/**
 * Full-screen panels shown outside the app frame: sign in (+ TOTP step),
 * forgotten password, invitation/reset link (`#/set-password?token=`),
 * first admin account claim, fatal errors.
 *
 * Layout: a single "faceplate" unit centred on the slate. Its ear carries
 * a LED that mirrors the request: unlit → amber while signing in → green
 * on success, red on failure.
 */
import { h, icon, focusQuiet, prefersReducedMotion, type Child } from "../core/dom.js";
import { signal, type Signal } from "../core/signal.js";
import { t, lang, setLang } from "../core/i18n.js";
import { publicPost, api } from "../core/api.js";
import { passwordProblem, validEmail } from "../core/validate.js";
import type { Led } from "../core/inventory.js";
import type { Role } from "../core/types.js";
import { led } from "../ui/meter.js";
import { button } from "../ui/button.js";
import { textField, type Field } from "../ui/field.js";
import { form, FieldError } from "../ui/form.js";
import { callout } from "../ui/blocks.js";
import { setSession, me, needAdmin } from "../store.js";
import { brandMark } from "./frame.js";
import { cycleTheme, themePref, THEME_LABEL } from "./theme.js";

export interface Plate {
  el: HTMLElement;
  led: Signal<Led>;
  body: HTMLElement;
}

/** The faceplate: ear with LED + brand, then content. */
export function plate(title: string, intro: string | null, ...content: Child[]): Plate {
  const state = signal<Led>("idle");
  const body = h("div", { class: "plate__body" }, h("h1", { class: "plate__title", tabindex: "-1" }, title), intro ? h("p", { class: "plate__intro" }, intro) : null, ...content);
  const el = h(
    "div",
    { class: "plate" },
    h("div", { class: "plate__ear", "aria-hidden": "true" }, led(() => state()), h("span", { class: "plate__kind" }, "KVM")),
    h("div", { class: "plate__main" }, h("div", { class: "plate__brand" }, brandMark(24), h("span", null, "KisaVM")), body)
  );
  return { el, led: state, body };
}

/** Screen wrapper (slate background, language + theme in the corner). */
export function screen(root: HTMLElement, ...children: Child[]): void {
  const tools = h(
    "div",
    { class: "screen__tools" },
    h("button", { type: "button", class: "btn btn--ghost btn--sm", lang: lang() === "fr" ? "en" : "fr", onClick: () => setLang(lang() === "fr" ? "en" : "fr") }, icon("languages", { size: 16 }), h("span", { class: "btn__label" }, lang() === "fr" ? "English" : "French")),
    h("button", { type: "button", class: "btn btn--ghost btn--sm", onClick: cycleTheme, "aria-label": () => t("theme_cycle", { mode: t(THEME_LABEL[themePref()]) }) }, icon("contrast", { size: 16 }), h("span", { class: "btn__label" }, () => t(THEME_LABEL[themePref()])))
  );
  root.replaceChildren(h("main", { class: "screen" }, h("div", { class: "screen__center" }, ...children), tools));
  focusQuiet(root.querySelector(".plate__title"));
}

export function shake(p: Plate): void {
  p.led.set("fault");
  if (prefersReducedMotion()) return;
  p.el.classList.remove("is-shaking");
  void p.el.offsetWidth;
  p.el.classList.add("is-shaking");
}

interface LoginResult {
  session?: string;
  email?: string;
  role?: Role;
  first_name?: string;
  last_name?: string;
  avatar?: string;
  user_id?: string | null;
}

export function applyLogin(j: LoginResult, fallbackEmail: string): void {
  if (j.session) setSession(j.session);
  me.set({ role: j.role === "admin" ? "admin" : j.role === "reader" ? "reader" : "user", email: j.email || fallbackEmail, firstName: j.first_name ?? "", lastName: j.last_name ?? "", avatar: j.avatar ?? "", userId: j.user_id ?? "" });
}

/** Sign in: email + password, then a TOTP step when the account has 2FA. */
export function loginScreen(root: HTMLElement, onSignedIn: () => void, prefill = ""): void {
  const p = plate(t("login_title"), t("login_intro"));
  let totpStep = false;
  const email = textField({ label: t("login_email"), type: "email", autocomplete: "username", required: true, value: prefill, attrs: { autocapitalize: "off" } });
  const pw = textField({ label: t("login_password"), type: "password", autocomplete: "current-password", required: true });
  const totp = textField({ label: t("login_totp"), hint: t("login_totp_hint"), inputmode: "numeric", autocomplete: "one-time-code", maxlength: 8, mono: true, attrs: { pattern: "[0-9]*" } });
  totp.el.hidden = true;
  const forgot = h("button", { type: "button", class: "linkish", onClick: () => forgotScreen(root, onSignedIn, email.value()) }, t("login_forgot"));
  const f = form({
    label: t("login_title"),
    fields: [email, pw, totp],
    extra: [h("p", { class: "plate__aside" }, forgot)],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      if (!validEmail(email.value())) out.push([email, t("form_email_invalid")]);
      if (totpStep && !/^\d{6,8}$/.test(totp.value().trim())) out.push([totp, t("login_totp_invalid")]);
      return out;
    },
    submit: async () => {
      p.led.set("busy");
      const addr = email.value().trim().toLowerCase();
      const r = await publicPost<LoginResult>("/api/auth/user-login", { email: addr, password: pw.value(), totp: totpStep ? totp.value().trim() : undefined });
      if (!r.ok || !r.data) {
        const err = r.data?.error || "HTTP " + r.status;
        // The server answers 401 "invalid TOTP code" both when the code is
        // missing and when it is wrong: first time → reveal the TOTP step.
        if (r.status === 401 && /totp/i.test(err) && !totpStep) {
          totpStep = true;
          totp.el.hidden = false;
          p.led.set("busy");
          totp.focus();
          return;
        }
        shake(p);
        if (r.status === 401 && /totp/i.test(err)) throw new FieldError(totp, t("login_totp_wrong"));
        if (r.status === 401) throw new Error(t("login_bad_credentials"));
        if (r.status === 429) throw new Error(t("login_too_many"));
        throw new Error(err);
      }
      p.led.set("run");
      applyLogin(r.data, addr);
      setTimeout(onSignedIn, prefersReducedMotion() ? 0 : 280);
    },
    actions: (busy) => [button({ label: () => (busy() ? t("login_signing_in") : t("login_submit")), type: "submit", variant: "primary", busy, class: "btn--block" })],
  });
  p.body.appendChild(f.el);
  screen(root, p.el);
  if (prefill) pw.focus();
}

/** "Forgot password": sends a reset link (the answer never says whether the account exists). */
export function forgotScreen(root: HTMLElement, onSignedIn: () => void, prefill = ""): void {
  const p = plate(t("forgot_title"), t("forgot_intro"));
  const email = textField({ label: t("login_email"), type: "email", autocomplete: "username", required: true, value: prefill });
  const done = h("div", { hidden: true });
  const f = form({
    label: t("forgot_title"),
    fields: [email],
    validate: () => (validEmail(email.value()) ? [] : [[email, t("form_email_invalid")]]),
    submit: async () => {
      p.led.set("busy");
      const addr = email.value().trim().toLowerCase();
      await publicPost("/api/auth/reset-request", { email: addr });
      p.led.set("run");
      f.el.hidden = true;
      done.hidden = false;
      done.replaceChildren(callout({ tone: "info", title: t("forgot_sent", { email: addr }), body: t("forgot_sent_d") }));
    },
    actions: (busy) => [button({ label: t("forgot_submit"), type: "submit", variant: "primary", busy, class: "btn--block" })],
  });
  p.body.append(f.el, done, h("p", { class: "plate__aside" }, h("button", { type: "button", class: "linkish", onClick: () => loginScreen(root, onSignedIn, email.value()) }, icon("arrow-left", { size: 14 }), t("forgot_back"))));
  screen(root, p.el);
}

/** Invitation / reset link: choose a password (public). */
export function setPasswordScreen(root: HTMLElement, token: string): void {
  const p = plate(t("setpw_title"), t("setpw_intro"));
  const pw1 = textField({ label: t("setpw_new"), type: "password", autocomplete: "new-password", required: true, hint: t("pw_rules") });
  const pw2 = textField({ label: t("setpw_again"), type: "password", autocomplete: "new-password", required: true });
  const after = h("div");
  const f = form({
    label: t("setpw_title"),
    fields: [pw1, pw2],
    validate: () => {
      const prob = passwordProblem(pw1.value());
      if (prob) return [[pw1, t(prob)]];
      if (pw1.value() !== pw2.value()) return [[pw2, t("setpw_mismatch")]];
      return [];
    },
    submit: async () => {
      p.led.set("busy");
      const r = await publicPost("/api/auth/set-password", { token, password: pw1.value() });
      if (!r.ok) {
        shake(p);
        const code = r.data?.code;
        if (code === "expired" || code === "invalid") {
          f.el.hidden = true;
          after.replaceChildren(callout({ tone: "warn", title: code === "expired" ? t("setpw_expired") : t("setpw_invalid"), body: t("setpw_resend_d") }), resendForm());
          return;
        }
        throw new Error(r.data?.error || "HTTP " + r.status);
      }
      p.led.set("run");
      f.el.hidden = true;
      after.replaceChildren(
        callout({ tone: "info", title: t("setpw_done") }),
        button({ label: t("setpw_signin"), variant: "primary", class: "btn--block", onClick: () => (location.replace(location.pathname + "#/dashboard"), location.reload()) })
      );
    },
    actions: (busy) => [button({ label: t("setpw_submit"), type: "submit", variant: "primary", busy, class: "btn--block" })],
  });
  const resendForm = () => {
    const email = textField({ label: t("login_email"), type: "email", autocomplete: "username", required: true });
    const rf: ReturnType<typeof form> = form({
      label: t("setpw_resend"),
      fields: [email],
      validate: () => (validEmail(email.value()) ? [] : [[email, t("form_email_invalid")]]),
      submit: async () => {
        await publicPost("/api/auth/reset-request", { email: email.value().trim().toLowerCase() });
        rf.el.replaceWith(callout({ tone: "info", title: t("forgot_sent", { email: email.value().trim() }), body: t("forgot_sent_d") }));
      },
      actions: (busy) => [button({ label: t("setpw_resend"), type: "submit", busy, class: "btn--block" })],
    });
    return rf.el;
  };
  p.body.append(f.el, after);
  screen(root, p.el);
}

/**
 * Signed in with the API key while no admin account exists: everything is
 * locked until the first admin account is created (`claim-admin`).
 */
export function claimScreen(root: HTMLElement, onDone: () => void): void {
  const p = plate(t("claim_title"), t("claim_intro"));
  const first = textField({ label: t("field_first_name"), autocomplete: "given-name", required: true, maxlength: 64 });
  const last = textField({ label: t("field_last_name"), autocomplete: "family-name", required: true, maxlength: 64 });
  const email = textField({ label: t("login_email"), type: "email", autocomplete: "username", required: true });
  const pw = textField({ label: t("login_password"), type: "password", autocomplete: "new-password", required: true, hint: t("pw_rules") });
  const f = form({
    label: t("claim_title"),
    fields: [first, last, email, pw],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      if (!validEmail(email.value())) out.push([email, t("form_email_invalid")]);
      const prob = passwordProblem(pw.value());
      if (prob) out.push([pw, t(prob)]);
      return out;
    },
    submit: async () => {
      p.led.set("busy");
      const j = await api<LoginResult>("/api/auth/claim-admin", { method: "POST", body: { first_name: first.value().trim(), last_name: last.value().trim(), email: email.value().trim(), password: pw.value() } }).catch((e) => {
        shake(p);
        throw e;
      });
      p.led.set("run");
      applyLogin({ ...j, role: "admin" }, email.value().trim());
      needAdmin.set(false);
      onDone();
    },
    actions: (busy) => [button({ label: t("claim_submit"), type: "submit", variant: "primary", busy, class: "btn--block" })],
  });
  p.body.appendChild(f.el);
  screen(root, p.el);
}

/** Unrecoverable boot problem (stale cache, version mismatch, server down). */
export function fatalScreen(root: HTMLElement, title: string, body: string, actionLabel?: string): void {
  const p = plate(title, body);
  p.led.set("fault");
  p.body.appendChild(button({ label: actionLabel ?? t("fatal_reload"), icon: "refresh-cw", variant: "primary", onClick: () => location.reload() }));
  screen(root, p.el);
}
