import { $, ic, input } from "./utils.js";
import { api } from "./api.js";
import { t, paintStatic } from "./i18n/index.js";
import { stopAllTimers } from "./timers.js";
import { stopDetail } from "./views/detail.js";
import { route } from "./router.js";

export function toggleShow(): void {
  const i = input("key");
  const show = i.type === "password";
  i.type = show ? "text" : "password";
  const on = document.getElementById("eye-on");
  const off = document.getElementById("eye-off");
  if (on) on.style.display = show ? "none" : "";
  if (off) off.style.display = show ? "" : "none";
}

export async function doLogin(e: SubmitEvent): Promise<boolean> {
  e.preventDefault();
  const btn = $("login-btn") as HTMLButtonElement;
  btn.disabled = true;
  btn.textContent = t("connecting");
  sessionStorage.setItem("vm_key", input("key").value.trim());
  try {
    await api("/api/auth/verify");
    input("key").value = "";
    const er = $("login-err");
    er.classList.remove("show");
    er.innerHTML = "";
    enterApp();
  } catch (err) {
    sessionStorage.removeItem("vm_key");
    const er2 = $("login-err");
    er2.innerHTML = ic("ban") + "<span>" + (err instanceof Error ? err.message : String(err)) + "</span>";
    er2.classList.add("show");
    const l = $("login");
    l.classList.remove("shake");
    void l.offsetWidth;
    l.classList.add("shake");
  }
  btn.disabled = false;
  btn.textContent = t("connect");
  return false;
}

export function logout(): void {
  sessionStorage.removeItem("vm_key");
  location.reload();
}

export function changeKey(): void {
  sessionStorage.removeItem("vm_key");
  stopDetail();
  stopAllTimers();
  $("#app").style.display = "none";
  $("#login").style.display = "grid";
  paintStatic();
  input("key").value = "";
  input("key").focus();
}

export function enterApp(): void {
  $("#login").style.display = "none";
  $("#app").style.display = "block";
  document.title = "VM Manager";
  if (!location.hash) {
    location.hash = "#/dashboard";
    return; // the hashchange triggers route()
  }
  route();
}
