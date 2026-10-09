import { ic, esc } from "../utils.js";
import { ENV_INFO, ROLE, EMAIL } from "../store.js";
import { api } from "../api.js";
import { view, toast } from "../ui.js";
import { t, lang, setLang } from "../i18n/index.js";
import { toggleTheme } from "../ui-theme.js";

export function vSettings(): void {
  view(
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("settings") +
      t("set_title") +
      "</h2></div><div class=\"card-c\">" +
      '<div class="setrow"><div class="grow"><b>' +
      t("set_theme") +
      "</b><p>" +
      t("set_theme_d") +
      '</p></div><button class="btn btn-outline btn-sm" id="set-theme">' +
      ic("sun") +
      t("set_switch") +
      "</button></div>" +
      '<div class="setrow"><div class="grow"><b>' +
      t("set_lang") +
      "</b><p>" +
      t("set_lang_d") +
      '</p></div><div class="seg"><button id="lg-fr">FR</button><button id="lg-en">EN</button></div></div>' +
      '<div class="setrow"><div class="grow"><b>' +
      t("set_version") +
      "</b><p>" +
      t("set_version_d") +
      '</p></div><span class="badge mono" id="set-version">…</span></div>' +
      '<div class="setrow"><div class="grow"><b>' +
      t("set_endpoint") +
      '</b><p class="mono">' +
      esc(location.origin) +
      "</p></div>" +
      '<span class="badge">' +
      esc(ENV_INFO.mode) +
      (ENV_INFO.host ? " · " + esc(ENV_INFO.host) : "") +
      "</span></div>" +
      '<div class="setrow"><div class="grow"><b>' +
      t("set_console") +
      "</b><p>" +
      (ENV_INFO.console ? t("set_console_on") : t("set_console_off")) +
      "</p></div></div>" +
      '<div class="setrow"><div class="grow"><b>' +
      t("set_chkey") +
      "</b><p>" +
      t("set_chkey_d") +
      '</p></div><button class="btn btn-outline btn-sm" id="set-chkey">' +
      ic("key-round") +
      t("set_change") +
      "</button></div>" +
      '<div class="setrow"><div class="grow"><b>' +
      t("set_clear") +
      "</b><p>" +
      t("set_clear_d") +
      '</p></div><button class="btn btn-outline btn-sm" id="set-clear">' +
      ic("trash-2") +
      t("set_clear_btn") +
      "</button></div>" +
      (ROLE === "admin"
        ? '<div class="setrow"><div class="grow"><b>' +
          t("set_smtp") +
          "</b><p>" +
          t("set_smtp_d") +
          '</p><div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">' +
          '<input id="smtp-to" class="inp mono" type="email" placeholder="test@example.com" style="flex:1;min-width:200px">' +
          '<button class="btn btn-outline btn-sm" id="smtp-go">' +
          ic("send") +
          t("set_smtp_go") +
          "</button></div>" +
          '<div id="smtp-res" style="margin-top:8px"></div></div></div>'
        : "") +
      "</div></div>" +
      (ROLE === "user" ? accountCard() : "") +
      '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("server") +
      t("set_about") +
      "</h2></div>" +
      '<div class="card-c"><p class="card-d">' +
      t("set_about_d") +
      "</p></div></div>"
  );
  document.getElementById("set-theme")?.addEventListener("click", toggleTheme);
  const fr = document.getElementById("lg-fr");
  const en = document.getElementById("lg-en");
  document.getElementById("set-chkey")?.addEventListener("click", () => {
    window.dispatchEvent(new CustomEvent("vm:changekey"));
  });
  document.getElementById("set-clear")?.addEventListener("click", () => {
    try {
      localStorage.removeItem("vm_acts");
    } catch {
      /* storage unavailable */
    }
    toast(t("msg_cleared"));
  });
  document.getElementById("smtp-go")?.addEventListener("click", async () => {
    const toEl = document.getElementById("smtp-to") as HTMLInputElement | null;
    const res = document.getElementById("smtp-res");
    const btn = document.getElementById("smtp-go") as HTMLButtonElement | null;
    if (!toEl || !res) return;
    const to = toEl.value.trim().toLowerCase();
    if (!to) {
      res.innerHTML = '<span class="badge">' + t("set_smtp_empty") + "</span>";
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = "…";
    }
    res.innerHTML = '<span class="badge">' + t("set_smtp_sending") + "</span>";
    try {
      await api("/api/smtp-test", { method: "POST", body: JSON.stringify({ to }) });
      res.innerHTML = '<span class="badge badge-ok">' + ic("check") + t("set_smtp_ok") + "</span>";
      toast(t("set_smtp_ok"), to);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.innerHTML = '<span class="badge" style="border-color:var(--danger-bd);color:var(--danger-txt)">' + ic("x") + esc(msg) + "</span>";
      toast(t("set_smtp_fail"), msg, false);
    }
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = ic("send") + t("set_smtp_go");
    }
  });
  const l = lang();
  if (fr) {
    fr.classList.toggle("on", l === "fr");
    fr.addEventListener("click", () => setLang("fr"));
  }
  if (en) {
    en.classList.toggle("on", l === "en");
    en.addEventListener("click", () => setLang("en"));
  }
  if (ROLE === "user") bindAccount();
/** "My account" card (user sessions): password + opt-in TOTP. */
function accountCard(): string {
  return (
    '<div class="card" style="margin-top:14px"><div class="card-h"><h2 class="card-t">' +
    ic("users") +
    t("acct_title") +
    '</h2></div><div class="card-c">' +
    '<div class="setrow"><div class="grow"><b>' +
    t("acct_email") +
    '</b></div><span class="badge mono">' +
    esc(EMAIL ?? "?") +
    "</span></div>" +
    '<div class="setrow"><div class="grow"><b>' +
    t("acct_chpw") +
    "</b><p>" +
    t("acct_chpw_d") +
    '</p><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">' +
    '<input id="ac-cur" type="password" class="inp mono" style="flex:1;min-width:140px" autocomplete="current-password" placeholder="' +
    t("acct_cur") +
    '">' +
    '<input id="ac-new" type="password" class="inp mono" style="flex:1;min-width:140px" autocomplete="new-password" placeholder="' +
    t("acct_new") +
    '"></div></div><button class="btn btn-outline btn-sm" id="ac-chpw">' +
    ic("check") +
    t("acct_chpw_btn") +
    "</button></div>" +
    '<div class="setrow"><div class="grow"><b>' +
    t("acct_totp") +
    '</b><p id="ac-totp-state">' +
    t("msg_load") +
    "</p>" +
    '<div id="ac-totp-box"></div></div><span id="ac-totp-actions"></span></div>' +
    "</div></div>"
  );
}

function bindAccount(): void {
  document.getElementById("ac-chpw")?.addEventListener("click", async () => {
    const cur = (document.getElementById("ac-cur") as HTMLInputElement | null)?.value ?? "";
    const nw = (document.getElementById("ac-new") as HTMLInputElement | null)?.value ?? "";
    try {
      await api("/api/auth/password", { method: "POST", body: JSON.stringify({ current: cur, new: nw }) });
      toast(t("acct_chpw_ok"));
      const c = document.getElementById("ac-cur") as HTMLInputElement | null;
      const n = document.getElementById("ac-new") as HTMLInputElement | null;
      if (c) c.value = "";
      if (n) n.value = "";
    } catch (e) {
      toast(t("acct_chpw_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  paintTotpState();
}

async function paintTotpState(): Promise<void> {
  const st = document.getElementById("ac-totp-state");
  const box = document.getElementById("ac-totp-box");
  const acts = document.getElementById("ac-totp-actions");
  if (!st || !box || !acts) return;
  let on = false;
  try {
    const v = (await api("/api/auth/verify")) as { totp?: boolean };
    on = !!v.totp;
  } catch {
    st.textContent = t("msg_err");
    return;
  }
  st.textContent = on ? t("acct_totp_on") : t("acct_totp_off");
  box.innerHTML = "";
  acts.innerHTML = "";
  if (on) {
    const dis = document.createElement("button");
    dis.className = "btn btn-outline btn-sm";
    dis.textContent = t("acct_totp_disable");
    dis.addEventListener("click", async () => {
      const pw = prompt(t("acct_cur"));
      if (!pw) return;
      try {
        await api("/api/auth/totp-disable", { method: "POST", body: JSON.stringify({ password: pw }) });
        toast(t("acct_totp_off"));
        paintTotpState();
      } catch (e) {
        toast(t("acct_totp_fail"), e instanceof Error ? e.message : String(e), false);
      }
    });
    acts.appendChild(dis);
    return;
  }
  const setup = document.createElement("button");
  setup.className = "btn btn-outline btn-sm";
  setup.textContent = t("acct_totp_setup");
  setup.addEventListener("click", async () => {
    try {
      const j = (await api("/api/auth/totp-setup")) as { secret: string; url: string };
      box.innerHTML =
        '<p class="card-d">' +
        t("acct_totp_scan") +
        '</p><p class="mono" style="word-break:break-all;font-size:13px">' +
        esc(j.secret) +
        '</p><p class="mono" style="word-break:break-all;font-size:11px;color:var(--faint)">' +
        esc(j.url) +
        '</p><div style="display:flex;gap:8px;margin-top:8px"><input id="ac-totp-code" class="inp mono" inputmode="numeric" placeholder="123456" maxlength="8" style="width:130px">' +
        '<button class="btn btn-default btn-sm" id="ac-totp-go">' +
        t("acct_totp_enable") +
        "</button></div>";
      document.getElementById("ac-totp-go")?.addEventListener("click", async () => {
        const code = (document.getElementById("ac-totp-code") as HTMLInputElement | null)?.value.trim() ?? "";
        try {
          await api("/api/auth/totp-enable", { method: "POST", body: JSON.stringify({ code }) });
          toast(t("acct_totp_on"));
          paintTotpState();
        } catch (e) {
          toast(t("acct_totp_fail"), e instanceof Error ? e.message : String(e), false);
        }
      });
    } catch (e) {
      toast(t("acct_totp_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  acts.appendChild(setup);
}
  fetch("/health")
    .then((r) => r.json())
    .then((h: unknown) => {
      const el = document.getElementById("set-version");
      const v = (h as { version?: string })?.version;
      if (el) el.textContent = typeof v === "string" && v ? v : "?";
    })
    .catch(() => {
      const el = document.getElementById("set-version");
      if (el) el.textContent = "?";
    });
}
