import { fr } from "./fr.js";
import { en } from "./en.js";
import type { Dict, Lang } from "../types.js";
import { $all, ic } from "../utils.js";

const STR: Record<Lang, Dict> = { fr, en };

export function lang(): Lang {
  try {
    const l = localStorage.getItem("vm_lang");
    if (l === "fr" || l === "en") return l;
    return (navigator.language || "fr").toLowerCase().indexOf("en") === 0 ? "en" : "fr";
  } catch {
    return "fr";
  }
}

export function t(k: string): string {
  const L = STR[lang()] || STR.fr;
  if (L[k] !== undefined) return L[k];
  if (STR.fr[k] !== undefined) return STR.fr[k];
  return k;
}

export function tr(k: string, o: Record<string, string | number>): string {
  let s = t(k);
  for (const key of Object.keys(o)) s = s.split("{" + key + "}").join(String(o[key]));
  return s;
}

/** Localized memory/storage units. */
export function memU(): { m: string; g: string; disk: string } {
  return lang() === "fr" ? { m: "MiB", g: "GiB", disk: "GB" } : { m: "MiB", g: "GiB", disk: "GB" };
}

/** Localized short weekdays (0 = Sunday, cf. Date.getDay). */
export function dowShort(): string[] {
  return lang() === "fr"
    ? ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    : ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
}

function paintStatic(): void {
  document.documentElement.lang = lang();
  const lb = document.getElementById("lang-btn");
  if (lb) lb.textContent = lang() === "fr" ? "EN" : "FR";
  $all("[data-t]").forEach((el) => {
    el.textContent = t(el.getAttribute("data-t") || "");
  });
  const sub = document.getElementById("login-sub");
  if (sub) sub.innerHTML = t("app_sub");
  const tlbl = document.getElementById("login-totp-lbl");
  if (tlbl) tlbl.textContent = t("login_totp");
  const totp = document.getElementById("totp") as HTMLInputElement | null;
  if (totp) totp.placeholder = t("login_totp_ph");
  const btn = document.getElementById("login-btn");
  if (btn) btn.textContent = t("connect");
  const trust = document.getElementById("login-trust");
  if (trust) trust.textContent = t("trust");
  const navM = document.getElementById("nav-manage");
  if (navM) navM.textContent = t("nav_manage");
  const navF = document.getElementById("nav-follow");
  if (navF) navF.textContent = t("nav_follow");
  // Icon-only on phones: the accessible name must not depend on visible text.
  document.getElementById("palbtn")?.setAttribute("aria-label", t("search_btn"));
  document.getElementById("theme-btn")?.setAttribute("aria-label", t("set_theme"));
  document.getElementById("lang-btn")?.setAttribute("aria-label", lang() === "fr" ? "Switch to English" : "Switch to French");
  const pal = document.getElementById("pal-input") as HTMLInputElement | null;
  if (pal) pal.placeholder = t("pal_ph");
  const dc = document.getElementById("del-cancel");
  if (dc) dc.textContent = t("del_cancel");
  const dg = document.getElementById("del-confirm");
  if (dg) dg.innerHTML = ic("trash-2") + t("del_go");
  const dt = document.getElementById("del-title");
  if (dt) dt.textContent = t("del_title");
  const bl = document.getElementById("bulk-lbl");
  if (bl) bl.textContent = t("sel_n");
  const rb = document.getElementById("role-badge");
  if (rb) {
    const reader = document.body.classList.contains("reader");
    rb.style.display = reader ? "" : "none";
    if (reader) rb.textContent = t("role_reader");
  }
  const bs = document.getElementById("bulk-start");
  if (bs) {
    bs.innerHTML = ic("play") + '<span class="bulk-txt">' + t("bulk_start") + "</span>";
    bs.title = t("bulk_start");
    bs.setAttribute("aria-label", t("bulk_start"));
  }
  const bp = document.getElementById("bulk-stop");
  if (bp) {
    bp.innerHTML = ic("power") + '<span class="bulk-txt">' + t("bulk_stop") + "</span>";
    bp.title = t("bulk_stop");
    bp.setAttribute("aria-label", t("bulk_stop"));
  }
  const bd = document.getElementById("bulk-del");
  if (bd) {
    bd.innerHTML = ic("trash-2") + '<span class="bulk-txt">' + t("bulk_delete") + "</span>";
    bd.title = t("bulk_delete");
    bd.setAttribute("aria-label", t("bulk_delete"));
  }
}

export function setLang(l: Lang): void {
  try {
    localStorage.setItem("vm_lang", l);
  } catch {
    /* storage unavailable */
  }
  paintStatic();
  window.dispatchEvent(new CustomEvent("vm:langchange"));
}

export function toggleLang(): void {
  setLang(lang() === "fr" ? "en" : "fr");
}

/** Localized units. */
export function fmtB(b: number): string {
  const u = lang() === "fr" ? ["o", "Ko", "Mo", "Go", "To"] : ["B", "KB", "MB", "GB", "TB"];
  if (b === undefined || b === null) return "–";
  if (b < 1024) return b + " " + u[0];
  let i = 0;
  while (b >= 1024 && i < u.length - 1) {
    b /= 1024;
    i++;
  }
  return Math.round(b * 10) / 10 + " " + u[i];
}

export function fmtAgo(tms: number): string {
  const s = Math.max(1, Math.round((Date.now() - tms) / 1000));
  if (lang() === "fr") {
    if (s < 60) return "il y a " + s + "s";
    const m = Math.round(s / 60);
    if (m < 60) return "il y a " + m + " min";
    return "il y a " + Math.round(m / 60) + " h";
  }
  if (s < 60) return s + "s ago";
  const m2 = Math.round(s / 60);
  if (m2 < 60) return m2 + " min ago";
  return Math.round(m2 / 60) + " h ago";
}

export function fmtDur(s: number): string {
  s = Math.round(s);
  if (lang() === "fr") {
    if (s < 90) return s + "s";
    const m = Math.round(s / 60);
    if (m < 90) return m + " min";
    return Math.round(m / 60) + " h";
  }
  if (s < 90) return s + "s";
  const m2 = Math.round(s / 60);
  if (m2 < 90) return m2 + " min";
  return Math.round(m2 / 60) + " h";
}

export { paintStatic };
