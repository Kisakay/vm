import { ic, input } from "./utils.js";
import { t } from "./i18n/index.js";
import { route } from "./router.js";
import { startLive } from "./live.js";
import { setRole, setSession, setEmail, setProfile, setNeedAdmin } from "./store.js";
import type { Role } from "./types.js";
import { showFatal, hideSplash } from "./ui.js";
import { toast } from "./ui.js";

function loginFail(msg: string): void {
  sessionStorage.removeItem("vm_key");
  setSession(null);
  const er2 = document.getElementById("login-err");
  const l = document.getElementById("login");
  if (!er2 || !l) {
    // Shell too old for this JS (mixed cache): clear message instead of console crash.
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

/** Static form labels (account only, no more key mode). */
export function paintLogin(): void {
  const fl = document.getElementById("login-forgot");
  if (fl) fl.textContent = t("login_forgot");
  const el = document.getElementById("login-email-lbl");
  if (el) el.textContent = t("login_email");
  const pl = document.getElementById("login-pass-lbl");
  if (pl) pl.textContent = t("login_password");
  const em = document.getElementById("email") as HTMLInputElement | null;
  if (em) em.placeholder = t("login_email_ph");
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

/** Public password-setup page (invitation / reset links). */
export function renderSetPassword(token: string): void {
  hideSplash();
  const login = document.getElementById("login");
  const app = document.getElementById("app");
  if (login) login.style.display = "";
  if (app) app.style.display = "none";
  const form = document.getElementById("login-form");
  if (form) form.style.display = "none";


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
    "</button>" +
    '<div id="setpw-resend" style="margin-top:14px;display:none;text-align:left">' +
    '<div id="setpw-resend-msg" class="card-d" style="margin:0 0 8px"></div>' +
    '<div class="keywrap"><svg class="ic lead"><use href="#i-users"/></svg>' +
    '<input id="setpw-email" type="email" class="inp mono" autocomplete="email" placeholder="' +
    t("setpw_email_ph") +
    '"></div>' +
    '<button class="btn btn-outline btn-sm" id="setpw-newlink" style="margin-top:10px">' +
    t("setpw_newlink") +
    "</button></div>";
  const err = (m: string) => {
    const e = document.getElementById("setpw-err");
    if (e) {
      e.innerHTML = ic("ban") + "<span>" + m + "</span>";
      e.classList.add("show");
    }
  };
  // Dead link = dead end before: offer to send a fresh one right here.
  const showResend = (msg: string) => {
    const row = document.getElementById("setpw-resend");
    if (!row) return;
    row.style.display = "";
    const m = document.getElementById("setpw-resend-msg");
    if (m) m.textContent = msg;
  };
  const submit = () => {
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
      .then(({ r, j }: { r: Response; j: { ok?: boolean; error?: string; code?: string } }) => {
        if (!r.ok || !j.ok) {
          err(j.code === "expired" ? t("setpw_expired") : j.code === "invalid" ? t("setpw_invalid") : j.error || "HTTP " + r.status);
          if (j.code === "expired" || j.code === "invalid" || r.status === 400) showResend(t("setpw_expired"));
          return;
        }
        box!.innerHTML = "<p>" + t("setpw_ok") + '</p><button class="btn btn-default" id="setpw-back">' + t("setpw_back") + "</button>";
        document.getElementById("setpw-back")?.addEventListener("click", () => {
          location.hash = "#/dashboard";
          location.reload();
        });
      })
      .catch((e: unknown) => err(e instanceof Error ? e.message : String(e)));
  };
  document.getElementById("setpw-go")?.addEventListener("click", submit);
  // Enter submits (the login <form> does not wrap this box).
  ["setpw-1", "setpw-2"].forEach((id) =>
    document.getElementById(id)?.addEventListener("keydown", (e) => {
      if ((e as KeyboardEvent).key === "Enter") {
        e.preventDefault();
        submit();
      }
    })
  );
  document.getElementById("setpw-newlink")?.addEventListener("click", () => {
    const email = (document.getElementById("setpw-email") as HTMLInputElement | null)?.value.trim().toLowerCase() ?? "";
    const btn = document.getElementById("setpw-newlink") as HTMLButtonElement | null;
    const msg = document.getElementById("setpw-resend-msg");
    if (!email) {
      err(t("login_email_needed"));
      return;
    }
    if (btn) btn.disabled = true;
    fetch("/api/auth/reset-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    })
      .then(() => {
        if (msg) msg.textContent = t("setpw_newlink_ok");
        const e = document.getElementById("setpw-err");
        e?.classList.remove("show");
      })
      .catch(() => {
        if (msg) msg.textContent = t("msg_err");
      })
      .finally(() => {
        if (btn) btn.disabled = false;
      });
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
    const j = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; session?: string; email?: string; role?: Role; first_name?: string; last_name?: string; avatar?: string; user_id?: string | null } | null;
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
    setProfile({ first_name: j.first_name ?? "", last_name: j.last_name ?? "", avatar: j.avatar ?? "", user_id: j.user_id ?? "" });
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
  if (!btn || !document.getElementById("email")) {
    // Shell too old for this JS (mixed cache): clear message instead of console crash.
    showFatal(
      "The interface files are mixed (old cache). Clear the browser cache then reload.",
      "Interface files are mismatched (stale cache). Clear the browser cache, then reload."
    );
    return false;
  }
  // Account-only login (the API key is no longer entered in the UI).
  await doUserLogin(btn);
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

export function enterApp(): void {
  hideSplash();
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
  document.title = "KisaVM";
  startLive();
  if (!location.hash) {
    location.hash = "#/dashboard";
    return; // hashchange triggers route()
  }
  route();
}
