import { $, input } from "./utils.js";
import { getKey, setEnvInfo, setOnUnauthorized, loadPersistedView, loadPersistedHv, loadSession, setRole, setSession, setEmail, setProfile, setHVs, setHv, HVS, HV } from "./store.js";
import { api } from "./api.js";
import { t, paintStatic, toggleLang } from "./i18n/index.js";
import { showFatal } from "./ui.js";
import { initTheme, toggleTheme } from "./ui-theme.js";
import { initRouter } from "./router.js";
import { initPalette, openPalette } from "./palette.js";
import { doLogin, toggleShow, logout, changeKey, enterApp, setLoginMode, paintLoginMode, forgotPassword, renderSetPassword } from "./auth.js";
import { refresh, confirmDelete, bulkAct, askDel } from "./actions.js";
import { renderOnboarding } from "./views/onboarding.js";
import { SELECT } from "./store.js";
import { paintMachines } from "./views/machines.js";
import type { EnvInfo } from "./types.js";

function bindStatic(): void {
  const form = document.getElementById("login-form");
  form?.addEventListener("submit", (e) => void doLogin(e as unknown as SubmitEvent));
  document.getElementById("show-btn")?.addEventListener("click", toggleShow);
  document.getElementById("mode-key")?.addEventListener("click", () => setLoginMode("key"));
  document.getElementById("mode-user")?.addEventListener("click", () => setLoginMode("user"));
  document.getElementById("login-forgot")?.addEventListener("click", (e) => void forgotPassword(e));
  document.getElementById("palbtn")?.addEventListener("click", openPalette);
  document.getElementById("theme-btn")?.addEventListener("click", toggleTheme);
  document.getElementById("lang-btn")?.addEventListener("click", toggleLang);
  document.getElementById("refresh-btn")?.addEventListener("click", () => void refresh());
  document.getElementById("hv-sel")?.addEventListener("change", (e) => {
    setHv((e.target as HTMLSelectElement).value);
    location.reload();
  });
  document.getElementById("nav-changekey")?.addEventListener("click", (e) => {
    e.preventDefault();
    changeKey();
  });
  document.getElementById("nav-logout")?.addEventListener("click", (e) => {
    e.preventDefault();
    logout();
  });
  window.addEventListener("vm:changekey", () => changeKey());
  document.getElementById("del-cancel")?.addEventListener("click", () => {
    (document.getElementById("del-dialog") as HTMLDialogElement | null)?.close();
  });
  document.getElementById("del-confirm")?.addEventListener("click", () => void confirmDelete());
  document.getElementById("bulk-start")?.addEventListener("click", () => void bulkAct("start", t("bulk_start")));
  document.getElementById("bulk-stop")?.addEventListener("click", () => void bulkAct("shutdown", t("bulk_stop")));
  document.getElementById("bulk-del")?.addEventListener("click", () => {
    const n = Object.keys(SELECT);
    if (n.length) askDel(n);
  });
  document.getElementById("bulk-clear")?.addEventListener("click", () => {
    for (const k of Object.keys(SELECT)) delete SELECT[k];
    paintMachines();
  });
}

async function boot(): Promise<void> {
  try {
    await bootInner();
  } catch (e) {
    console.error(e);
    showFatal(
      "The page shell does not match the code (old cache?). Clear the browser cache then reload the page.",
      "Page shell does not match the code (stale cache?). Clear the browser cache, then reload."
    );
  }
}

async function bootInner(): Promise<void> {
  initTheme();
  loadPersistedView();
  loadSession();
  paintStatic();
  paintLoginMode();
  bindStatic();
  initRouter();
  initPalette(getKey);
  setOnUnauthorized(() => logout());
  // Public invite / reset link: no need to be logged in.
  const spm = (location.hash || "").match(/^#\/set-password\?token=([0-9a-f]+)/);
  if (spm) {
    renderSetPassword(spm[1]);
    return;
  }
  try {
    const h = (await (await fetch("/health")).json()) as {
      mode: string;
      host: string | null;
      console: boolean;
      totpRequired?: boolean;
      version?: string;
    };
    // Anti version-mix guard: the shell embeds the served version.
    // Shell WITHOUT meta tag = older than versioning → necessarily stale.
    const metaV = document.querySelector('meta[name="app-version"]')?.getAttribute("content") || "";
    if (!metaV) {
      showFatal(
        "This page is an old cached version. Clear the browser cache (Ctrl+Shift+R) then reload.",
        "This page is a stale cached copy. Clear the browser cache (Ctrl+Shift+R), then reload."
      );
      return;
    }
    if (metaV !== "dev" && h.version && h.version !== "dev" && metaV !== h.version) {
      showFatal(
        `Frontend ${metaV} vs backend ${h.version}: inconsistent versions, clear the cache (Ctrl+Shift+R).`,
        `Frontend ${metaV} vs backend ${h.version}: version mismatch, clear the cache (Ctrl+Shift+R).`
      );
      return;
    }
    const env: EnvInfo = { mode: h.mode, host: h.host || null, console: !!h.console, totpRequired: !!h.totpRequired };
    setEnvInfo(env);
    const lang = document.documentElement.lang === "en" ? "en" : "fr";
    $("env-text").textContent = h.mode === "remote" ? (lang === "fr" ? "remote · " + h.host : "remote · " + h.host) : "local";
    $("env-ic").innerHTML = '<svg class="ic"><use href="#i-' + (h.mode === "remote" ? "globe" : "laptop") + '"/></svg>';
  } catch {
    /* backend unreachable: the login will show the error */
  }
  if (!getKey() && !sessionStorage.getItem("vm_sess")) {
    // First start: onboarding rather than login.
    try {
      const ob = (await (await fetch("/api/onboarding")).json()) as { needed?: boolean };
      if (ob.needed) renderOnboarding();
    } catch {
      /* backend unreachable: the login will show the error */
    }
    return;
  }
  try {
    const v = (await api("/api/auth/verify")) as { role?: "admin" | "reader" | "user"; email?: string | null; first_name?: string; last_name?: string; avatar?: string };
    setRole(v.role || "admin");
    setEmail(v.email ?? null);
    setProfile({ first_name: v.first_name ?? "", last_name: v.last_name ?? "", avatar: v.avatar ?? "" });
    try {
      const hj = (await api("/api/hypervisors")) as { hypervisors: import("./types.js").Hypervisor[] };
      loadPersistedHv();
      setHVs(hj.hypervisors || []);
      if (HVS.length > 1) {
        const cur = HVS.find((h) => h.name === HV) ?? HVS[0];
        const lang = document.documentElement.lang === "en" ? "en" : "fr";
        const host = cur.host ? " · " + cur.host : "";
        $("env-text").textContent = cur.name + host + (lang === "fr" ? " (remote)" : " (remote)");
        $("env-ic").innerHTML = '<svg class="ic"><use href="#i-globe"/></svg>';
      }
    } catch {
      /* backend without multi-hv: single selection */
    }
    enterApp();
  } catch {
    sessionStorage.removeItem("vm_key");
    setSession(null);
    // Shows the TOTP field if required (the user retries with a code).
    input("key").value = getKey();
  }
}

// "Log in" button et al.: the auth module exposes doLogin via the form (bound here).
void boot();
