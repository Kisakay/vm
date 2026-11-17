import { $, ic, esc } from "./utils.js";
import { t } from "./i18n/index.js";
import { parseJsonArray, vmStateKind } from "./format.js";
import { ctStateKind } from "./containers.js";

/** Hides the loading screen (static overlay). Idempotent. */
export function hideSplash(): void {
  document.getElementById("splash")?.classList.add("hide");
}

export function view(html: string): void {
  $("#view-inner").innerHTML = html;
}

let lastToastSig = "";
let lastToastAt = 0;

export function toast(title: string, desc = "", ok = true): void {
  // Anti-spam: same repeated error (auto-poll down) = a single notification.
  const now = Date.now();
  const sig = (ok ? "ok:" : "err:") + title + "\n" + desc;
  if (!ok && sig === lastToastSig && now - lastToastAt < 15000) return;
  lastToastSig = sig;
  lastToastAt = now;
  const box = $("#toasts");
  while (box.children.length >= 4) box.firstChild?.remove();
  const el = document.createElement("div");
  el.className = "toast " + (ok ? "ok" : "err");
  // Errors interrupt assistive tech, successes are announced politely.
  el.setAttribute("role", ok ? "status" : "alert");
  // Title AND description are text: server messages embed VM names, ISO
  // names, emails… never trust them as markup.
  el.innerHTML =
    '<span class="toast-ic">' +
    ic(ok ? "check" : "x") +
    '</span><div class="toast-body"><div class="toast-t">' +
    esc(title) +
    "</div>" +
    (desc ? "<small>" + esc(desc) + "</small>" : "") +
    "</div>";
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity .3s";
    setTimeout(() => el.remove(), 320);
  }, 4200);
}

export interface ActEntry {
  t: number;
  text: string;
  ok: boolean;
}

export function logA(text: string, ok = true): void {
  try {
    const a = parseJsonArray<ActEntry>(localStorage.getItem("vm_acts"));
    a.unshift({ t: Date.now(), text, ok });
    localStorage.setItem("vm_acts", JSON.stringify(a.slice(0, 30)));
  } catch {
    /* storage unavailable */
  }
}

export function getActs(): ActEntry[] {
  try {
    return parseJsonArray<ActEntry>(localStorage.getItem("vm_acts")).filter(
      (a) => a && typeof a.text === "string" && Number.isFinite(a.t)
    );
  } catch {
    return [];
  }
}

export function skelCards(n = 3): string {
  let s = "";
  for (let i = 0; i < n; i++) {
    s +=
      '<div class="card"><div class="card-h"><div class="skel" style="height:20px;width:130px"></div>' +
      '<div class="skel" style="height:14px;width:90px;margin-top:10px"></div></div>' +
      '<div class="card-c" style="display:grid;gap:8px"><div class="skel" style="height:14px"></div>' +
      '<div class="skel" style="height:14px;width:65%"></div></div></div>';
  }
  return s;
}

/** Skeleton rows (lists: networks, audit, snapshots…): never raw text. */
export function skelRows(n = 3, h = 44): string {
  let s = "";
  for (let i = 0; i < n; i++) s += '<div class="skel" style="height:' + h + 'px"></div>';
  return '<div style="display:grid;gap:10px" aria-hidden="true">' + s + "</div>";
}

const STATE_KEY = { run: "st_running", pause: "st_paused", busy: "st_shutting", crash: "st_crashed", off: "st_stopped" } as const;

/** VM state badge: coloured dot + localized label (raw libvirt state in the tooltip). */
export function stateBadge(state: string): string {
  const k = vmStateKind(state);
  return (
    '<span class="badge badge-state s-' + k + '" title="' + esc(state || "") + '">' + esc(t(STATE_KEY[k])) + "</span>"
  );
}

const CT_STATE_KEY = { run: "st_running", pause: "ct_st_frozen", crash: "ct_st_error", off: "st_stopped", unknown: "ct_st_unknown" } as const;

/** Container state badge (running / stopped / frozen / error), same look as VMs. */
export function ctStateBadge(state: string): string {
  const k = ctStateKind(state);
  const cls = k === "unknown" ? "off" : k;
  return '<span class="badge badge-state s-' + cls + '" title="' + esc(state || "") + '">' + esc(t(CT_STATE_KEY[k])) + "</span>";
}

/** "LXC" kind badge (containers next to VMs in lists and headers). */
export function kindBadge(): string {
  return '<span class="badge badge-kind" title="' + esc(t("ct_kind_title")) + '">' + ic("box") + "LXC</span>";
}

/** Compact empty state inside a card (lists: snapshots, networks, audit…). */
export function emptyLine(icon: string, title: string, sub = ""): string {
  return (
    '<div class="empty-inline">' + ic(icon) + "<div><b>" + esc(title) + "</b>" + (sub ? "<span>" + esc(sub) + "</span>" : "") + "</div></div>"
  );
}

/** Inline error box (fetch failures inside a card). */
export function errLine(text: string): string {
  return '<div class="err-inline" role="alert">' + ic("ban") + "<span>" + esc(text) + "</span></div>";
}

/** Expiry badge (VM or pending): empty when no date. */
export function expiryBadge(expiresAt: string | null | undefined): string {
  if (!expiresAt) return "";
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const now = d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
  if (expiresAt <= now) return '<span class="badge badge-danger">' + t("pend_expired") + "</span>";
  return '<span class="badge">' + t("pend_expires") + " " + esc(expiresAt) + "</span>";
}
export function skelPage(): string {
  return (
    '<div class="card" aria-hidden="true"><div class="card-c" style="display:grid;gap:10px">' +
    '<div class="skel" style="height:22px;width:38%"></div>' +
    skelRows(3) +
    "</div></div>"
  );
}

export function statCard(icon: string, val: string, lbl: string, up: boolean): string {
  return (
    '<div class="card stat"><svg class="ic' +
    (up ? " up" : "") +
    '"><use href="#i-' +
    icon +
    '"/></svg><div><b>' +
    val +
    "</b><span>" +
    lbl +
    "</span></div></div>"
  );
}

/** Elegant empty state: medallion + title + help + optional CTA (no wrapper). */
export function emptyInner(icon: string, title: string, sub = "", cta = ""): string {
  return (
    '<div class="empty-ic">' +
    ic(icon) +
    "</div><b>" +
    esc(title) +
    "</b>" +
    (sub ? "<p>" + esc(sub) + "</p>" : "") +
    (cta || "")
  );
}

export function kv(k: string, v: string): string {
  return '<div class="kv"><span>' + k + "</span><b>" + v + "</b></div>";
}

/**
 * Unrecoverable error screen (incomplete shell, cached version mix…).
 * Replaces the whole UI with an actionable message instead of a dead page.
 */
export function showFatal(fr: string, en: string): void {
  const lang = document.documentElement.lang === "en" ? "en" : "fr";
  const msg = lang === "fr" ? fr : en;
  document.title = "KisaVM - error";
  document.body.innerHTML =
    '<div style="min-height:100vh;display:grid;place-items:center;padding:20px;background:#09090b;color:#fafafa;' +
    'font:14px/1.6 system-ui,sans-serif"><div style="max-width:460px;text-align:center;' +
    "border:1px solid #3f3f46;border-radius:14px;padding:32px 28px;background:#0e0e11\">" +
    '<div style="font-size:34px;margin-bottom:8px">⚠️</div>' +
    '<div style="font-weight:650;font-size:16px;margin-bottom:8px">' +
    (lang === "fr" ? "Incomplete frontend" : "Broken frontend") +
    "</div>" +
    '<div style="color:#a1a1aa;font-size:13px">' +
    msg +
    '</div><div class="mono" style="margin-top:14px;font-size:12px;color:#71717a">Ctrl + Maj + R</div>' +
    '<button onclick="location.reload()" style="margin-top:14px;background:#fafafa;color:#09090b;border:0;' +
    'border-radius:8px;padding:9px 18px;font-size:13px;font-weight:600;cursor:pointer">' +
    (lang === "fr" ? "Reload" : "Reload") +
    "</button></div></div>";
}
