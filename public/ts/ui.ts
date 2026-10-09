import { $, ic, esc } from "./utils.js";

export function view(html: string): void {
  $("#view-inner").innerHTML = html;
}

export function toast(title: string, desc = "", ok = true): void {
  const box = $("#toasts");
  while (box.children.length >= 4) box.firstChild?.remove();
  const el = document.createElement("div");
  el.className = "toast " + (ok ? "ok" : "err");
  el.innerHTML =
    ic(ok ? "check" : "x") +
    '<div style="min-width:0"><div style="font-weight:600;overflow-wrap:anywhere">' +
    title +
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
    const a = JSON.parse(localStorage.getItem("vm_acts") || "[]") as ActEntry[];
    a.unshift({ t: Date.now(), text, ok });
    localStorage.setItem("vm_acts", JSON.stringify(a.slice(0, 30)));
  } catch {
    /* storage unavailable */
  }
}

export function getActs(): ActEntry[] {
  try {
    return JSON.parse(localStorage.getItem("vm_acts") || "[]") as ActEntry[];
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

export function kv(k: string, v: string): string {
  return '<div class="kv"><span>' + k + "</span><b>" + v + "</b></div>";
}
