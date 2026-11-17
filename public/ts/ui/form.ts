/**
 * Form helper: native <form> (Enter submits, password managers work),
 * client-side checks, busy state, one error line for server errors, focus
 * on the first invalid field.
 *
 *   const email = textField({ label: t("login_email"), type: "email", required: true });
 *   const pw = textField({ label: t("login_password"), type: "password", required: true });
 *   const f = form({
 *     fields: [email, pw],
 *     validate: () => (pw.value().length < 8 ? [[pw, t("pw_short")]] : []),
 *     submit: async () => { await api(…); toast.ok(t("setpw_done")); },
 *     actions: (busy) => [button({ label: t("setpw_submit"), type: "submit", variant: "primary", busy })],
 *   });
 *   root.append(f.el);
 *
 * `submit` may throw: the message lands in the form's alert line (role=
 * alert), unless it returns/throws a FieldError, which goes to the field.
 * Required fields are checked first (generic "required" message).
 */
import { h, icon } from "../core/dom.js";
import { signal, type ReadSignal } from "../core/signal.js";
import { t } from "../core/i18n.js";
import { errorText, isStale } from "../core/api.js";
import type { Field } from "./field.js";

export class FieldError extends Error {
  constructor(public field: Field<unknown>, message: string) {
    super(message);
  }
}

export interface FormOpts {
  fields: Field<unknown>[];
  /** Extra nodes between fields and actions. */
  extra?: Node[];
  validate?: () => Array<[Field<unknown>, string]>;
  submit: () => Promise<void> | void;
  actions: (busy: ReadSignal<boolean>) => Node[];
  class?: string;
  /** Accessible name of the form. */
  label?: string;
}

export interface FormHandle {
  el: HTMLFormElement;
  busy: ReadSignal<boolean>;
  setError(msg: string | null): void;
}

export function form(o: FormOpts): FormHandle {
  const busy = signal(false);
  const err = signal<string | null>(null);
  const alert = h("div", { class: "form__alert", role: "alert", hidden: () => !err() }, icon("circle-x", { size: 16 }), h("span", null, () => err() ?? ""));
  const el = h(
    "form",
    {
      class: ["form", o.class],
      novalidate: true,
      "aria-label": o.label,
      onSubmit: async (e: SubmitEvent) => {
        e.preventDefault();
        if (busy.peek()) return;
        err.set(null);
        const problems: Array<[Field<unknown>, string]> = [];
        for (const f of o.fields) {
          if (f.input.required && !String(f.value() ?? "").trim()) problems.push([f, t("form_required")]);
        }
        if (!problems.length && o.validate) problems.push(...o.validate());
        for (const f of o.fields) f.setError(null);
        if (problems.length) {
          for (const [f, m] of problems) f.setError(m);
          problems[0][0].focus();
          return;
        }
        busy.set(true);
        try {
          await o.submit();
        } catch (x) {
          if (isStale(x)) return;
          if (x instanceof FieldError) {
            x.field.setError(x.message);
            x.field.focus();
          } else {
            err.set(errorText(x));
          }
        } finally {
          busy.set(false);
        }
      },
    },
    o.fields.map((f) => f.el),
    o.extra ?? [],
    alert,
    h("div", { class: "form__actions" }, o.actions(busy))
  );
  return { el, busy, setError: (m) => err.set(m) };
}
