import { ic, input } from "./utils.js";
import { api } from "./api.js";
import { t } from "./i18n/index.js";
import { route } from "./router.js";
import { getKey, setRole, setSession, setEmail, setProfile, setNeedAdmin, ENV_INFO, ROLE } from "./store.js";
import type { Role } from "./types.js";
import { showFatal } from "./ui.js";
import { toast } from "./ui.js";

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

/** Login form mode: API key (admin/reader) or account email+password (user). */
export type LoginMode = "key" | "user";
let MODE: LoginMode = "key";

export function setLoginMode(m: LoginMode): void {
  MODE = m;
  const totpRow = document.getElementById("totp-row");
  if (totpRow) totpRow.style.display = "none";
  paintLoginMode();
}

export function paintLoginMode(): void {
  const k = document.getElementById("mode-key");
  const u = document.getElementById("mode-user");
  if (k) {
    k.classList.toggle("on", MODE === "key");
    k.textContent = t("login_mode_key");
  }
  if (u) {
    u.classList.toggle("on", MODE === "user");
    u.textContent = t("login_mode_user");
  }
  const kf = document.getElementById("login-key-fields");
  if (kf) kf.style.display = MODE === "key" ? "" : "none";
  const uf = document.getElementById("login-user-fields");
  if (uf) uf.style.display = MODE === "user" ? "" : "none";
  const fw = document.getElementById("login-forgot-wrap");
  if (fw) fw.style.display = MODE === "user" ? "" : "none";
  const fl = document.getElementById("login-forgot");
  if (fl) fl.textContent = t("login_forgot");
  const el = document.getElementById("login-email-lbl");
  if (el) el.textContent = t("login_email");
  const pl = document.getElementById("login-pass-lbl");
  if (pl) pl.textContent = t("login_password");
  const em = document.getElementById("email") as HTMLInputElement | null;
  if (em) em.placeholder = t("login_email_ph");
  const keyInput = document.getElementById("key") as HTMLInputElement | null;
  if (keyInput) keyInput.required = MODE === "key";
}

export async function forgotPassword(e: Event): Promise<void> {
  e.preventDefault();
  const email = input("email").value.trim().toLowerCase();
  if (!email) {
    loginFail(t("login_email_needed"));
    return;
  }
  try {
    await fetch("/api/auth/reset-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    toast(t("login_reset_sent"), email);
  } catch {
    loginFail(t("msg_err"));
  }
}

/** Public password-setting page (invite / reset links). */
export function renderSetPassword(token: string): void {
  const login = document.getElementById("login");
  const app = document.getElementById("app");
  if (login) login.style.display = "";
  if (app) app.style.display = "none";
  const form = document.getElementById("login-form");
  if (form) form.style.display = "none";
  const mode = document.getElementById("login-mode");
  if (mode) mode.style.display = "none";
  let box = document.getElementById("setpw-box");
  if (!box) {
    box = document.createElement("div");
    box.id = "setpw-box";
    box.style.marginTop = "12px";
    login?.querySelector(".login-card")?.appendChild(box);
  }
  box.innerHTML =
    '<div style="text-align:left"><label class="lbl">' +
    t("setpw_title") +
    '</label></div>' +
    '<div class="keywrap"><svg class="ic lead"><use href="#i-key-round"/></svg>' +
    '<input id="setpw-1" type="password" class="inp mono" autocomplete="new-password"></div>' +
    '<div class="keywrap" style="margin-top:12px"><svg class="ic lead"><use href="#i-key-round"/></svg>' +
    '<input id="setpw-2" type="password" class="inp mono" autocomplete="new-password"></div>' +
    '<div id="setpw-err" class="err"></div>' +
    '<button class="btn btn-default" id="setpw-go" style="margin-top:12px">' +
    t("setpw_btn") +
    "</button>";
  const err = (m: string) => {
    const e = document.getElementById("setpw-err");
    if (e) {
      e.innerHTML = ic("ban") + "<span>" + m + "</span>";
      e.classList.add("show");
    }
  };
  document.getElementById("setpw-go")?.addEventListener("click", () => {
    const a = (document.getElementById("setpw-1") as HTMLInputElement | null)?.value ?? "";
    const bEl = document.getElementById("setpw-2") as HTMLInputElement | null;
    const b2 = bEl?.value ?? "";
    if (a !== b2) {
      err(t("setpw_mismatch"));
      return;
    }
    fetch("/api/auth/set-password", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token, password: a }),
    })
      .then((r) => r.json().then((j) => ({ r, j })))
      .then(({ r, j }: { r: Response; j: { ok?: boolean; error?: string } }) => {
        if (!r.ok || !j.ok) {
          err(j.error || "HTTP " + r.status);
          return;
        }
        box!.innerHTML = "<p>" + t("setpw_ok") + '</p><button class="btn btn-default" id="setpw-back">' + t("setpw_back") + "</button>";
        document.getElementById("setpw-back")?.addEventListener("click", () => {
          location.hash = "#/dashboard";
          location.reload();
        });
      })
      .catch((e: unknown) => err(e instanceof Error ? e.message : String(e)));
  });
}

/** Account login email+password (direct fetch: a 401 here must not reload the page). */
async function doUserLogin(btn: HTMLButtonElement): Promise<void> {
  const totpRow = document.getElementById("totp-row");
  const totpInput = document.getElementById("totp") as HTMLInputElement | null;
  const needTotp = !!totpRow && totpRow.style.display !== "none";
  const email = input("email").value.trim().toLowerCase();
  const password = (document.getElementById("password") as HTMLInputElement | null)?.value ?? "";
  const code = totpInput?.value.trim() ?? "";
  btn.disabled = true;
  btn.textContent = t("connecting");
  try {
    const r = await fetch("/api/auth/user-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password, totp: code || undefined }),
    });
    const j = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; session?: string; email?: string; role?: Role; first_name?: string; last_name?: string; avatar?: string } | null;
    if (!r.ok || !j?.ok) {
      if (r.status === 401 && j?.error === "invalid TOTP code" && !needTotp) {
        if (totpRow) totpRow.style.display = "";
        totpInput?.focus();
        btn.disabled = false;
        btn.textContent = t("login_totp_go");
        return;
      }
      throw new Error((j && j.error) || "HTTP " + r.status);
    }
    if (j.session) setSession(j.session);
    setEmail(j.email || email);
    setRole(j.role === "admin" ? "admin" : "user");
    setProfile({ first_name: j.first_name ?? "", last_name: j.last_name ?? "", avatar: j.avatar ?? "" });
    const pw = document.getElementById("password") as HTMLInputElement | null;
    if (pw) pw.value = "";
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
}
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
  /** 2-step login if TOTP is required: key first, then code (same form). */
  if (MODE === "user") {
    await doUserLogin(btn);
    return false;
  }
  btn.disabled = true;
  btn.textContent = t("connecting");
  const totpRow = document.getElementById("totp-row");
  const totpInput = document.getElementById("totp") as HTMLInputElement | null;
  const needTotp = ENV_INFO.totpRequired && totpRow && totpRow.style.display !== "none";
  try {
    if (!getKey()) sessionStorage.setItem("vm_key", input("key").value.trim());
    const v = (await api("/api/auth/verify")) as { role: Role; email?: string | null; first_name?: string; last_name?: string; avatar?: string; needAdminAccount?: boolean };
    setEmail(v.email ?? null);
    setProfile({ first_name: v.first_name ?? "", last_name: v.last_name ?? "", avatar: v.avatar ?? "" });
    setNeedAdmin(v.needAdminAccount === true);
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
    })) as { session?: string; role: Role; needAdminAccount?: boolean };
    if (j.session) setSession(j.session);
    setRole(j.role || v.role || "admin");
    setNeedAdmin(j.needAdminAccount === true);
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
  setEmail(null);
  setProfile(null);
  setNeedAdmin(false);
  location.reload();
}

export function changeKey(): void {
  // User account: no key to change, go to the account settings.
  if (ROLE === "user") {
    location.hash = "#/settings";
    return;
  }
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
