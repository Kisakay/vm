import { ic, esc } from "../utils.js";
import { ENV_INFO } from "../store.js";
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
      "</div></div>" +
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
  const l = lang();
  if (fr) {
    fr.classList.toggle("on", l === "fr");
    fr.addEventListener("click", () => setLang("fr"));
  }
  if (en) {
    en.classList.toggle("on", l === "en");
    en.addEventListener("click", () => setLang("en"));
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
