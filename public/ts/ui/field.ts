/**
 * Form controls. Every control has a visible <label> (or an aria-label
 * when the context makes it obvious, e.g. a search box), an optional hint
 * and an error line wired with aria-describedby / aria-invalid.
 *
 *   const email = textField({ label: t("login_email"), type: "email", autocomplete: "email", required: true });
 *   form.append(email.el);  email.value();  email.setError(t("form_email_invalid"));  email.focus();
 *
 *   segmented({ label: t("filter_kind"), options: [{ value: "all", label: t("filter_all") }, …], value: rackKind })
 *   switchField({ label: t("setup_sudo"), checked: sig, onChange })
 */
import { h, icon, uniqueId } from "../core/dom.js";
import { signal, effect, read, type MaybeGetter, type Signal } from "../core/signal.js";
import { t } from "../core/i18n.js";

export interface Field<V = string> {
  el: HTMLElement;
  input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  value(): V;
  set(v: V): void;
  setError(msg: string | null): void;
  focus(): void;
}

interface Common {
  label: MaybeGetter<string>;
  hint?: MaybeGetter<string>;
  name?: string;
  required?: boolean;
  disabled?: MaybeGetter<boolean>;
  /** Hide the label visually (still announced). */
  hideLabel?: boolean;
  class?: string;
}

function shell(c: Common, control: HTMLElement, input: HTMLElement, id: string): { el: HTMLElement; setError(m: string | null): void } {
  const hintId = id + "-hint";
  const errId = id + "-err";
  const err = signal<string | null>(null);
  const hint = c.hint !== undefined ? h("p", { class: "field__hint", id: hintId }, typeof c.hint === "function" ? (c.hint as () => string) : c.hint) : null;
  const errEl = h("p", { class: "field__error", id: errId, hidden: () => !err() }, icon("triangle-alert", { size: 14 }), h("span", null, () => err() ?? ""));
  effect(() => {
    const ids = [hint ? hintId : "", err() ? errId : ""].filter(Boolean).join(" ");
    if (ids) input.setAttribute("aria-describedby", ids);
    else input.removeAttribute("aria-describedby");
    if (err()) input.setAttribute("aria-invalid", "true");
    else input.removeAttribute("aria-invalid");
  });
  const el = h(
    "div",
    { class: ["field", c.class] },
    h("label", { class: ["field__label", c.hideLabel && "sr-only"], for: id }, typeof c.label === "function" ? (c.label as () => string) : c.label, c.required ? h("span", { class: "field__req", "aria-hidden": "true" }, " *") : null),
    control,
    hint,
    errEl
  );
  return { el, setError: (m) => err.set(m) };
}

export interface TextFieldOpts extends Common {
  type?: "text" | "email" | "password" | "url" | "search" | "number";
  value?: string;
  placeholder?: string;
  autocomplete?: string;
  inputmode?: string;
  maxlength?: number;
  mono?: boolean;
  /** Password fields get a show/hide toggle. */
  reveal?: boolean;
  onInput?: (v: string) => void;
  attrs?: Record<string, unknown>;
}

export function textField(o: TextFieldOpts): Field {
  const id = uniqueId("f");
  const input = h("input", {
    id,
    class: ["input", o.mono && "input--mono"],
    type: o.type ?? "text",
    name: o.name,
    value: o.value ?? "",
    placeholder: o.placeholder,
    autocomplete: o.autocomplete,
    inputmode: o.inputmode,
    maxlength: o.maxlength,
    required: o.required,
    disabled: o.disabled !== undefined ? () => read(o.disabled!) : undefined,
    spellcheck: o.mono ? "false" : undefined,
    onInput: o.onInput ? () => o.onInput!(input.value) : undefined,
    ...o.attrs,
  });
  let control: HTMLElement = input;
  if (o.type === "password" && o.reveal !== false) {
    const shown = signal(false);
    const toggle = h(
      "button",
      {
        type: "button",
        class: "input__reveal",
        "aria-pressed": () => (shown() ? "true" : "false"),
        "aria-label": () => (shown() ? t("field_hide_password") : t("field_show_password")),
        title: () => (shown() ? t("field_hide_password") : t("field_show_password")),
        onClick: () => {
          shown.set(!shown.peek());
          input.type = shown.peek() ? "text" : "password";
          input.focus();
        },
      }
    );
    effect(() => toggle.replaceChildren(icon(shown() ? "eye-off" : "eye", { size: 16 })));
    control = h("div", { class: "input-wrap" }, input, toggle);
  }
  const s = shell(o, control, input, id);
  input.addEventListener("input", () => s.setError(null));
  return { el: s.el, input, value: () => input.value, set: (v) => (input.value = v), setError: s.setError, focus: () => input.focus() };
}

export function textareaField(o: Common & { value?: string; rows?: number; placeholder?: string; mono?: boolean; maxlength?: number }): Field {
  const id = uniqueId("f");
  const input = h("textarea", {
    id,
    class: ["input", "input--area", o.mono && "input--mono"],
    name: o.name,
    rows: o.rows ?? 4,
    placeholder: o.placeholder,
    maxlength: o.maxlength,
    spellcheck: o.mono ? "false" : undefined,
    disabled: o.disabled !== undefined ? () => read(o.disabled!) : undefined,
  });
  input.value = o.value ?? "";
  const s = shell(o, input, input, id);
  input.addEventListener("input", () => s.setError(null));
  return { el: s.el, input, value: () => input.value, set: (v) => (input.value = v), setError: s.setError, focus: () => input.focus() };
}

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export function selectField(o: Common & { options: MaybeGetter<readonly SelectOption[]>; value?: string; onChange?: (v: string) => void }): Field {
  const id = uniqueId("f");
  const input = h("select", { id, class: "input input--select", name: o.name, required: o.required, disabled: o.disabled !== undefined ? () => read(o.disabled!) : undefined, onChange: () => o.onChange?.(input.value) });
  effect(() => {
    const keep = input.value || o.value || "";
    input.replaceChildren(...read(o.options).map((op) => h("option", { value: op.value, disabled: op.disabled }, op.label)));
    if (keep) input.value = keep;
  });
  const s = shell(o, h("div", { class: "select-wrap" }, input, icon("chevron-down", { size: 16, class: "select-wrap__chev" })), input, id);
  return { el: s.el, input, value: () => input.value, set: (v) => (input.value = v), setError: s.setError, focus: () => input.focus() };
}

/** Checkbox with its label on the right. */
export function checkbox(o: { label: MaybeGetter<string>; checked?: boolean; onChange?: (v: boolean) => void; hint?: string; name?: string }): Field<boolean> & { input: HTMLInputElement } {
  const id = uniqueId("c");
  const input = h("input", { id, type: "checkbox", class: "check__box", name: o.name, checked: !!o.checked, onChange: () => o.onChange?.(input.checked) });
  const el = h(
    "div",
    { class: "check" },
    input,
    h("label", { for: id, class: "check__label" }, typeof o.label === "function" ? (o.label as () => string) : o.label, o.hint ? h("span", { class: "check__hint" }, o.hint) : null)
  );
  return { el, input, value: () => input.checked, set: (v) => (input.checked = v), setError: () => {}, focus: () => input.focus() };
}

/** On/off switch (role="switch"). `checked` is the source of truth. */
export function switchField(o: { label: MaybeGetter<string>; checked: () => boolean; onChange: (v: boolean) => void; hint?: string; disabled?: MaybeGetter<boolean> }): HTMLElement {
  const id = uniqueId("s");
  const btn = h(
    "button",
    {
      type: "button",
      id,
      role: "switch",
      class: "switch",
      "aria-checked": () => (o.checked() ? "true" : "false"),
      disabled: o.disabled !== undefined ? () => read(o.disabled!) : undefined,
      onClick: () => o.onChange(!o.checked()),
    },
    h("span", { class: "switch__knob", "aria-hidden": "true" })
  );
  return h(
    "div",
    { class: "switch-row" },
    h("label", { for: id, class: "switch-row__label" }, typeof o.label === "function" ? (o.label as () => string) : o.label, o.hint ? h("span", { class: "switch-row__hint" }, o.hint) : null),
    btn
  );
}

export interface SegOption<V extends string> {
  value: V;
  label: MaybeGetter<string>;
}

/**
 * Segmented control: a radiogroup with roving focus (arrow keys move and
 * select). `value` is a signal the control reads and writes.
 */
export function segmented<V extends string>(o: { label: MaybeGetter<string>; options: readonly SegOption<V>[]; value: Signal<V>; size?: "sm" | "md" }): HTMLElement {
  const btns = o.options.map((op) =>
    h(
      "button",
      {
        type: "button",
        role: "radio",
        class: "seg__opt",
        "aria-checked": () => (o.value() === op.value ? "true" : "false"),
        tabindex: () => (o.value() === op.value ? "0" : "-1"),
        onClick: () => o.value.set(op.value),
      },
      typeof op.label === "function" ? (op.label as () => string) : op.label
    )
  );
  const group = h("div", { class: ["seg", o.size === "sm" && "seg--sm"], role: "radiogroup", "aria-label": typeof o.label === "function" ? () => (o.label as () => string)() : o.label }, btns);
  group.addEventListener("keydown", (e) => {
    const i = o.options.findIndex((op) => op.value === o.value.peek());
    let j = -1;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") j = (i + 1) % o.options.length;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") j = (i - 1 + o.options.length) % o.options.length;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = o.options.length - 1;
    if (j < 0) return;
    e.preventDefault();
    o.value.set(o.options[j].value);
    btns[j].focus();
  });
  return group;
}

/** Search box (icon + input, Escape clears). */
export function searchBox(o: { label: MaybeGetter<string>; value: Signal<string>; placeholder?: MaybeGetter<string> }): HTMLElement {
  const input = h("input", {
    type: "search",
    class: "input search__input",
    "aria-label": typeof o.label === "function" ? () => (o.label as () => string)() : o.label,
    placeholder: o.placeholder === undefined ? undefined : typeof o.placeholder === "function" ? () => (o.placeholder as () => string)() : o.placeholder,
    value: o.value.peek(),
    autocomplete: "off",
    spellcheck: "false",
    onInput: () => o.value.set(input.value),
    onKeydown: (e: KeyboardEvent) => {
      if (e.key === "Escape" && input.value) {
        e.preventDefault();
        e.stopPropagation();
        input.value = "";
        o.value.set("");
      }
    },
  });
  effect(() => {
    if (input.value !== o.value()) input.value = o.value();
  });
  return h("div", { class: "search" }, icon("search", { size: 16, class: "search__icon" }), input);
}
