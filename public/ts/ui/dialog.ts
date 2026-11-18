/**
 * Modal dialogs on native <dialog>.showModal(): the rest of the page is
 * inert, Escape cancels, Tab cycles inside (explicit trap), focus returns
 * to the opener on close. A dialog opened from a view closes when the view
 * goes away.
 *
 *   const d = openDialog({
 *     title: t("setup_title"),
 *     body: [nameField.el],
 *     actions: (close) => [button({ label: t("cancel"), onClick: () => close() }), button({ label: t("setpw_submit"), variant: "primary", onClick: save })],
 *   });
 *   await d.closed;
 *
 *   if (await confirmDialog({ title: t("cf_delete_t", { name }), body: t("cf_delete_d"), confirmLabel: t("act_delete_named", { name }), danger: true, typed: name })) …
 */
import { h, icon, uniqueId, focusQuiet, type Child } from "../core/dom.js";
import { currentScope } from "../core/scope.js";
import { signal } from "../core/signal.js";
import { t } from "../core/i18n.js";
import { button } from "./button.js";

export interface DialogOpts {
  title: string;
  /** Intro paragraph under the title. */
  description?: string;
  body?: Child;
  actions?: (close: (result?: string) => void) => Node[];
  size?: "sm" | "md" | "lg";
  tone?: "danger";
  /** Return false to refuse Escape / backdrop dismissal (e.g. while busy). */
  dismissable?: () => boolean;
  /** Element focused on open (default: first field, else first button). */
  initialFocus?: (dlg: HTMLDialogElement) => HTMLElement | null | undefined;
}

export interface DialogHandle {
  el: HTMLDialogElement;
  close(result?: string): void;
  /** Resolves with the result passed to close() ("" when dismissed). */
  closed: Promise<string>;
}

const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]):not([type="hidden"]),select:not([disabled]),textarea:not([disabled]),[tabindex]:not([tabindex="-1"])';

export function openDialog(o: DialogOpts): DialogHandle {
  const opener = document.activeElement as HTMLElement | null;
  const titleId = uniqueId("dlg-t");
  const descId = o.description ? uniqueId("dlg-d") : undefined;
  let resolve!: (v: string) => void;
  const closed = new Promise<string>((r) => (resolve = r));
  let done = false;

  const close = (result = "") => {
    if (done) return;
    done = true;
    if (el.open) el.close();
    el.remove();
    if (opener && opener.isConnected) focusQuiet(opener);
    resolve(result);
  };

  const el = h(
    "dialog",
    { class: ["dlg", "dlg--" + (o.size ?? "sm"), o.tone === "danger" && "dlg--danger"], "aria-labelledby": titleId, "aria-describedby": descId },
    h(
      "div",
      { class: "dlg__panel" },
      h(
        "header",
        { class: "dlg__head" },
        h("h2", { class: "dlg__title", id: titleId }, o.title),
        h("button", { type: "button", class: "btn btn--ghost btn--icon btn--sm dlg__x", "aria-label": t("close"), title: t("close"), onClick: () => tryDismiss() }, icon("x"))
      ),
      o.description ? h("p", { class: "dlg__desc", id: descId }, o.description) : null,
      o.body !== undefined ? h("div", { class: "dlg__body" }, o.body) : null,
      o.actions ? h("footer", { class: "dlg__actions" }, o.actions(close)) : null
    )
  );

  const tryDismiss = () => {
    if (o.dismissable && !o.dismissable()) return;
    close("");
  };

  el.addEventListener("cancel", (e) => {
    e.preventDefault();
    tryDismiss();
  });
  // Backdrop click (the <dialog> itself is the backdrop area).
  el.addEventListener("mousedown", (e) => {
    if (e.target === el) tryDismiss();
  });
  el.addEventListener("keydown", (e) => {
    if (e.key !== "Tab") return;
    const items = Array.from(el.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((x) => x.offsetParent !== null);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  });

  document.body.appendChild(el);
  el.showModal();
  const pick = (...sels: string[]) => sels.map((q) => el.querySelector<HTMLElement>(q)).find((x) => !!x) ?? null;
  const target = o.initialFocus?.(el) ?? pick(".dlg__body input:not([readonly]), .dlg__body select, .dlg__body textarea", ".dlg__actions .btn--primary:not(:disabled)", ".dlg__actions button");
  focusQuiet(target ?? el);
  currentScope()?.add(() => close(""));
  return { el, close, closed };
}

export interface ConfirmOpts {
  title: string;
  /** What will happen, in one or two sentences. */
  body?: string;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  /**
   * Irreversible action: the confirm button stays disabled until this
   * exact text is typed (the machine name, a count…).
   */
  typed?: string;
}

/** Resolves true when confirmed, false when cancelled / dismissed. */
export async function confirmDialog(o: ConfirmOpts): Promise<boolean> {
  const typedOk = signal(!o.typed);
  let body: Child = undefined;
  if (o.typed) {
    const id = uniqueId("cf");
    const input = h("input", {
      id,
      class: "input input--mono",
      autocomplete: "off",
      spellcheck: "false",
      onInput: () => typedOk.set(input.value.trim() === o.typed),
    });
    body = h("div", { class: "field" }, h("label", { class: "field__label", for: id }, t("confirm_type", { text: o.typed })), input);
  }
  const d = openDialog({
    title: o.title,
    description: o.body,
    body,
    tone: o.danger ? "danger" : undefined,
    // Destructive: start on Cancel (Enter must not destroy by accident).
    initialFocus: o.danger && !o.typed ? (dlg) => dlg.querySelector<HTMLElement>(".dlg__actions button") : undefined,
    actions: (close) => [
      button({ label: o.cancelLabel ?? t("cancel"), onClick: () => close("") }),
      button({ label: o.confirmLabel, variant: o.danger ? "danger" : "primary", disabled: () => !typedOk(), onClick: () => close("ok") }),
    ],
  });
  if (o.typed) {
    d.el.querySelector("input")?.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter" && typedOk.peek()) {
        e.preventDefault();
        d.close("ok");
      }
    });
  }
  return (await d.closed) === "ok";
}
