/**
 * Pieces shared by the two paths of the create wizard (views/create.ts):
 * the wizard context, error-code → message mapping, account options,
 * account SSH keys, image / choice pickers (radio lists).
 */
import { h, icon, uniqueId, focusQuiet } from "../../core/dom.js";
import { signal, effect, untrack, type ReadSignal, type Signal } from "../../core/signal.js";
import { t, type Key } from "../../core/i18n.js";
import { api } from "../../core/api.js";
import type { Scope } from "../../core/scope.js";
import type { IconName } from "../../core/icons.js";
import type { HostStats, UserAccount } from "../../core/types.js";
import type { Problems } from "./create-model.js";
import { keyLine } from "./create-model.js";

export interface WizardCtx {
  scope: Scope;
  /** Assignable accounts, null while loading. */
  users: ReadSignal<UserAccount[] | null>;
  usersError: ReadSignal<string | null>;
  /** Names already used by a machine of the node. */
  taken: () => string[];
  host: ReadSignal<HostStats | null>;
  /** Bumped on every input inside the wizard (recaps). */
  rev: ReadSignal<number>;
  touch(): void;
}

export interface StepPanel {
  el: HTMLElement;
  /** Shows field errors and focuses the first one; true when the step is valid. */
  check(): boolean;
  /** Called when the step becomes visible. */
  shown?(): void;
}

/** Thrown by a path's submit when an earlier step turned invalid (go back there). */
export class StepError extends Error {
  constructor(public step: string) {
    super(step);
  }
}

/** Anything that can show an error and take focus (fields, pickers). */
export interface ErrTarget {
  setError(msg: string | null): void;
  focus(): void;
}

const ERR: Record<string, Key> = {
  required: "form_required",
  bad_name: "create_err_name",
  name_taken: "create_err_taken",
  owner_required: "create_err_owner",
  bad_quota: "create_err_quota",
  need_iso: "create_err_iso",
  bad_distro: "create_err_distro",
  bad_hostname: "create_err_hostname",
  bad_username: "create_err_username",
  reserved_username: "create_err_username_reserved",
  bad_password: "create_err_password",
  password_mismatch: "setpw_mismatch",
  need_access: "create_err_access",
  need_image: "create_err_image",
  base_missing: "create_err_base",
  base_unavailable: "setup_err_base",
  need_iso_path: "setup_need_iso",
  need_public_ip: "create_err_public_ip",
};

/** Message of a problem code of create-model. */
export function problemText(code: string): string {
  return t(ERR[code] ?? "form_required");
}

/** Applies problems to targets (in `order`), focuses the first; true when none. */
export function applyProblems(p: Problems, targets: Record<string, ErrTarget>, order: string[]): boolean {
  let first: ErrTarget | null = null;
  for (const k of order) {
    const tgt = targets[k];
    if (!tgt) continue;
    const code = p[k];
    tgt.setError(code ? problemText(code) : null);
    if (code && !first) first = tgt;
  }
  first?.focus();
  return !first;
}

export function accountLabel(u: Pick<UserAccount, "email" | "first_name" | "last_name">): string {
  const full = ((u.first_name || "") + " " + (u.last_name || "")).trim();
  return full ? full + " · " + u.email : u.email;
}

/** Public keys registered on an account (admin route). */
export async function accountKeys(userId: string, signal?: AbortSignal): Promise<string[]> {
  const j = await api<{ keys?: Array<{ key?: string; key_type?: string; key_b64?: string }> }>("/api/users/" + encodeURIComponent(userId) + "/ssh-keys", { signal });
  return (j.keys || []).map(keyLine).filter(Boolean);
}

export interface Choice<V extends string> {
  value: V;
  title: string;
  detail?: string;
  icon?: IconName;
  /** Small tags after the title ("cloud-init"). */
  tags?: string[];
}

/**
 * Radio list of cards (kind chooser, container image catalogue): one tab
 * stop, arrows move and select, Home/End jump. Labelled by `label`.
 */
export function choiceList<V extends string>(o: { label: string; value: Signal<V | "">; choices: ReadSignal<readonly Choice<V>[]>; columns?: 1 | 2; onPick?: (v: V) => void }): ErrTarget & { el: HTMLElement } {
  const err = signal<string | null>(null);
  const errId = uniqueId("ch-err");
  const labelId = uniqueId("ch-l");
  const group = h("div", { class: ["choices", o.columns === 2 && "choices--2"], role: "radiogroup", "aria-labelledby": labelId, "aria-describedby": () => (err() ? errId : null), "aria-invalid": () => (err() ? "true" : null) });
  let btns: HTMLButtonElement[] = [];
  const pick = (v: V, focus: boolean) => {
    o.value.set(v);
    err.set(null);
    o.onPick?.(v);
    if (focus) focusQuiet(btns.find((b) => b.dataset.v === v));
  };
  effect(() => {
    const list = o.choices();
    untrack(() => {
      btns = list.map((c) =>
        h(
          "button",
          {
            type: "button",
            role: "radio",
            class: "choice",
            "data-v": c.value,
            "aria-checked": () => (o.value() === c.value ? "true" : "false"),
            tabindex: () => (o.value() === c.value || (!o.value() && c === list[0]) ? "0" : "-1"),
            onClick: () => pick(c.value, false),
          },
          c.icon ? h("span", { class: "choice__icon", "aria-hidden": "true" }, icon(c.icon, { size: 22 })) : null,
          h(
            "span",
            { class: "choice__text" },
            h("span", { class: "choice__title" }, c.title, ...(c.tags ?? []).map((tg) => h("span", { class: "tag choice__tag" }, tg))),
            c.detail ? h("span", { class: "choice__detail" }, c.detail) : null
          ),
          h("span", { class: "choice__check", "aria-hidden": "true" }, icon("check", { size: 16 }))
        )
      );
      group.replaceChildren(...btns);
    });
  });
  group.addEventListener("keydown", (e) => {
    const list = o.choices.peek();
    if (!list.length) return;
    const i = Math.max(0, list.findIndex((c) => c.value === o.value.peek()));
    let j = -1;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") j = (i + 1) % list.length;
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") j = (i - 1 + list.length) % list.length;
    else if (e.key === "Home") j = 0;
    else if (e.key === "End") j = list.length - 1;
    if (j < 0) return;
    e.preventDefault();
    pick(list[j].value, true);
  });
  const el = h(
    "div",
    { class: "field" },
    h("span", { class: "field__label", id: labelId }, o.label),
    group,
    h("p", { class: "field__error", id: errId, hidden: () => !err() }, icon("triangle-alert", { size: 14 }), h("span", null, () => err() ?? ""))
  );
  return { el, setError: (m) => err.set(m), focus: () => focusQuiet(btns.find((b) => b.dataset.v === o.value.peek()) ?? btns[0]) };
}
