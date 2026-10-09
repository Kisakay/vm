import { ic, input } from "./utils.js";
import { api } from "./api.js";
import { t } from "./i18n/index.js";
import { route } from "./router.js";
import { getKey, setRole, setSession, ENV_INFO } from "./store.js";
import type { Role } from "./types.js";
import { showFatal } from "./ui.js";

export function toggleShow(): void {
  const i = input("key");
  const show = i.type === "password";
  i.type = show ? "text" : "password";
  const on = document.getElementById("eye-on");
  const off = document.getElementById("eye-off");
  if (on) on.style.display = show ? "none" : "";
  if (off) off.style.display = show ? "" : "none";
}

function loginFail(msg: string): void {
  sessionStorage.removeItem("vm_key");
  setSession(null);
  const er2 = document.getElementById("login-err");
  const l = document.getElementById("login");
  if (!er2 || !l) {
    // Shell too old for this JS (mixed cache): clear message rather than a console crash.
    showFatal(
      "The interface files are mixed (old cache). Clear the browser cache (Ctrl+Shift+R) then reload.",
      "Interface files are mismatched (stale cache). Clear the browser cache (Ctrl+Shift+R), then reload."
    );
    return;
  }
  er2.innerHTML = ic("ban") + "<span>" + msg + "</span>";
  er2.classList.add("show");
  l.classList.remove("shake");
  void l.offsetWidth;
  l.classList.add("shake");
}

/** 2-step login if TOTP is required: key first, then code (same form). */
export async function doLogin(e: SubmitEvent): Promise<boolean> {
  e.preventDefault();
  const btn = document.getElementById("login-btn") as HTMLButtonElement | null;
  if (!btn || !document.getElementById("key")) {
    // Shell too old for this JS (mixed cache): clear message rather than a console crash.
    showFatal(
      "The interface files are mixed (old cache). Clear the browser cache then reload.",
      "Interface files are mismatched (stale cache). Clear the browser cache, then reload."
    );
    return false;
  }
  btn.disabled = true;
  btn.textContent = t("connecting");
  const totpRow = document.getElementById("totp-row");
  const totpInput = document.getElementById("totp") as HTMLInputElement | null;
  const needTotp = ENV_INFO.totpRequired && totpRow && totpRow.style.display !== "none";
  try {
    if (!getKey()) sessionStorage.setItem("vm_key", input("key").value.trim());
    const v = (await api("/api/auth/verify")) as { role: Role };
    if (ENV_INFO.totpRequired && !needTotp) {
      // Phase 1 OK: ask for the code, without entering.
      if (totpRow) totpRow.style.display = "";
      totpInput?.focus();
      btn.disabled = false;
      btn.textContent = t("login_totp_go");
      return false;
    }
    const code = totpInput && needTotp ? totpInput.value.trim() : "";
    const j = (await api("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ totp: code || undefined }),
    })) as { session?: string; role: Role };
    if (j.session) setSession(j.session);
    setRole(j.role || v.role || "admin");
    input("key").value = "";
    if (totpInput) totpInput.value = "";
    if (totpRow) totpRow.style.display = "none";
    const er = document.getElementById("login-err");
    if (er) {
      er.classList.remove("show");
      er.innerHTML = "";
    }
    enterApp();
  } catch (err) {
    loginFail(err instanceof Error ? err.message : String(err));
  }
  btn.disabled = false;
  btn.textContent = t("connect");
  return false;
}

export function logout(): void {
  const sess = sessionStorage.getItem("vm_sess");
  if (sess) {
    fetch("/api/auth/session", {
      method: "DELETE",
      headers: { Authorization: "Bearer " + sess },
    }).catch(() => {});
  }
  sessionStorage.removeItem("vm_key");
  sessionStorage.removeItem("vm_sess");
  location.reload();
}

export function changeKey(): void {
  logout();
}

export function enterApp(): void {
  const login = document.getElementById("login");
  const app = document.getElementById("app");
  if (!login || !app) {
    showFatal(
      "The interface files are mixed (old cache). Clear the browser cache (Ctrl+Shift+R) then reload.",
      "Interface files are mismatched (stale cache). Clear the browser cache (Ctrl+Shift+R), then reload."
    );
    return;
  }
  login.style.display = "none";
  app.style.display = "block";
  document.title = "VM Manager";
  if (!location.hash) {
    location.hash = "#/dashboard";
    return; // the hashchange triggers route()
  }
  route();
}
