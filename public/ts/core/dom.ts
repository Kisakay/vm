/**
 * DOM construction without HTML strings.
 *
 *   h("button", { class: "btn", type: "button", onClick: go }, icon("play"), t("act_start"))
 *   h("p", { class: ["note", { "note--warn": warn }] }, () => t("rack_count_many", { n: count() }))
 *
 * - Text children are text nodes (`textContent` semantics): user data can
 *   never become markup. There is no innerHTML anywhere in the panel.
 * - A function child or prop value is reactive: it is wrapped in an effect
 *   bound to the current Scope (see scope.ts) and updated when the signals
 *   it reads change.
 * - `on<Event>` props attach listeners (they die with the element).
 */
import { effect, type MaybeGetter } from "./signal.js";
import { ICONS, type IconName } from "./icons.js";

export { Scope, currentScope } from "./scope.js";

export type Child = Node | string | number | null | undefined | false | (() => string | number | null | undefined) | Child[];

type ClassValue = string | null | undefined | false | Record<string, boolean | undefined> | ClassValue[];

export interface Props {
  class?: MaybeGetter<ClassValue>;
  /** Custom properties only (`{"--i": 3}`): layout lives in CSS. */
  vars?: Record<string, string | number>;
  dataset?: Record<string, string>;
  /** Called with the element once created. */
  ref?: (el: HTMLElement) => void;
  [attr: string]: unknown;
}

export function cls(v: ClassValue): string {
  if (!v) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(cls).filter(Boolean).join(" ");
  return Object.keys(v)
    .filter((k) => v[k])
    .join(" ");
}

/** Properties set as DOM properties rather than attributes. */
const PROPS = new Set(["value", "checked", "disabled", "selected", "indeterminate", "hidden", "multiple", "readOnly", "required"]);

function setAttr(el: Element, key: string, v: unknown): void {
  if (key === "class") {
    el.setAttribute("class", cls(v as ClassValue));
    return;
  }
  if (PROPS.has(key) && key in el) {
    (el as unknown as Record<string, unknown>)[key] = key === "value" ? (v ?? "") : !!v;
    return;
  }
  if (v === false || v === null || v === undefined) el.removeAttribute(key);
  else el.setAttribute(key, v === true ? "" : String(v));
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Props | null, ...children: Child[]): HTMLElementTagNameMap[K];
export function h(tag: string, props?: Props | null, ...children: Child[]): HTMLElement;
export function h(tag: string, props?: Props | null, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  applyProps(el, props);
  append(el, children);
  return el;
}

function applyProps(el: Element, props?: Props | null): void {
  if (!props) return;
  for (const key of Object.keys(props)) {
    const v = props[key];
    if (v === undefined) continue;
    if (key === "ref") continue;
    if (key === "vars") {
      const vars = v as Record<string, string | number>;
      for (const k of Object.keys(vars)) (el as HTMLElement).style.setProperty(k, String(vars[k]));
      continue;
    }
    if (key === "dataset") {
      Object.assign((el as HTMLElement).dataset, v);
      continue;
    }
    if (key.length > 2 && key.startsWith("on") && key[2] === key[2].toUpperCase() && typeof v === "function") {
      el.addEventListener(key.slice(2).toLowerCase(), v as EventListener);
      continue;
    }
    if (typeof v === "function") {
      const getter = v as () => unknown;
      effect(() => setAttr(el, key, getter()));
      continue;
    }
    setAttr(el, key, v);
  }
  if (typeof props.ref === "function") (props.ref as (e: Element) => void)(el);
}

/** Appends children (strings → text nodes, functions → live text). */
export function append(parent: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) {
      append(parent, c);
    } else if (typeof c === "function") {
      const node = document.createTextNode("");
      const getter = c;
      effect(() => {
        const v = getter();
        node.data = v === null || v === undefined ? "" : String(v);
      });
      parent.appendChild(node);
    } else if (typeof c === "object") {
      parent.appendChild(c);
    } else {
      parent.appendChild(document.createTextNode(String(c)));
    }
  }
}

/** Replaces every child of `el`. */
export function replace(el: Element, ...children: Child[]): void {
  el.replaceChildren();
  append(el, children);
}

const SVG_NS = "http://www.w3.org/2000/svg";

/** SVG element (charts, icons). */
export function svg(tag: string, attrs: Record<string, string | number | null | undefined> = {}, ...children: SVGElement[]): SVGElement {
  const el = document.createElementNS(SVG_NS, tag);
  for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v !== null && v !== undefined) el.setAttribute(k, String(v));
  }
  for (const c of children) el.appendChild(c);
  return el;
}

/**
 * Lucide icon as inline SVG. Decorative by default (aria-hidden); pass
 * `label` when the icon is the only content of a control.
 */
export function icon(name: IconName, opts: { size?: number; label?: string; class?: string } = {}): SVGElement {
  const size = opts.size ?? 18;
  const el = svg("svg", {
    viewBox: "0 0 24 24",
    width: size,
    height: size,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 2,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    class: "ic" + (opts.class ? " " + opts.class : ""),
    focusable: "false",
  });
  if (opts.label) {
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", opts.label);
  } else {
    el.setAttribute("aria-hidden", "true");
  }
  for (const [tag, attrs] of ICONS[name]) el.appendChild(svg(tag, attrs));
  return el;
}

/**
 * Keyed list reconciliation: keeps the DOM node (and focus) of items whose
 * key survives, creates new ones, removes the rest, fixes order.
 *
 *   reconcile(list, rows, (m) => m.name, (m) => createRow(m), (el, m) => updateRow(el, m))
 */
export function reconcile<T, E extends Element>(
  parent: Element,
  items: readonly T[],
  key: (item: T) => string,
  create: (item: T, index: number) => E,
  update?: (el: E, item: T, index: number) => void
): E[] {
  const old = new Map<string, E>();
  for (const child of Array.from(parent.children)) {
    const k = (child as HTMLElement).dataset?.key;
    if (k !== undefined) old.set(k, child as E);
  }
  const out: E[] = [];
  items.forEach((item, i) => {
    const k = key(item);
    let el = old.get(k);
    if (el) {
      old.delete(k);
      update?.(el, item, i);
    } else {
      el = create(item, i);
      (el as unknown as HTMLElement).dataset.key = k;
    }
    out.push(el);
  });
  for (const el of old.values()) el.remove();
  out.forEach((el, i) => {
    if (parent.children[i] !== el) parent.insertBefore(el, parent.children[i] ?? null);
  });
  return out;
}

/** Unique id for aria wiring (`aria-labelledby`, `aria-controls`…). */
let uid = 0;
export function uniqueId(prefix = "u"): string {
  return prefix + "-" + (++uid).toString(36);
}

/** Visually hidden text (screen readers only). */
export function srOnly(...children: Child[]): HTMLElement {
  return h("span", { class: "sr-only" }, ...children);
}

/** Moves focus without scrolling the page (focus restoration, dialogs). */
export function focusQuiet(el: Element | null | undefined): void {
  if (el && "focus" in el) (el as HTMLElement).focus({ preventScroll: true });
}

export function prefersReducedMotion(): boolean {
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}
