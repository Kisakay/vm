import { getKey, getBearer, setEnvInfo, setOnUnauthorized, loadPersistedView, loadPersistedHv, loadPersistedNav, loadSession, getSession, SESSION_KEY, setRole, setSession, setEmail, setProfile, setHVs, setHv } from "./store.js";
import { api } from "./api.js";
import { t, paintStatic, toggleLang } from "./i18n/index.js";
import { showFatal, hideSplash } from "./ui.js";
import { initTheme, initCustomTheme, toggleTheme } from "./ui-theme.js";
import { initRouter, renderCurrent } from "./router.js";
import { initPalette, openPalette } from "./palette.js";
import { doLogin, logout, enterApp, paintLogin, forgotPassword, renderSetPassword } from "./auth.js";
import { confirmDelete, bulkAct, askBulkStop, askDel } from "./actions.js";
import { renderOnboarding } from "./views/onboarding.js";
import { SELECT, clearSelection } from "./store.js";
import { paintMachines, paintBulk } from "./views/machines.js";
import type { EnvInfo } from "./types.js";

function bindStatic(): void {
  const form = document.getElementById("login-form");
  form?.addEventListener("submit", (e) => void doLogin(e as unknown as SubmitEvent));
  document.getElementById("login-forgot")?.addEventListener("click", (e) => void forgotPassword(e));
  document.getElementById("palbtn")?.addEventListener("click", openPalette);
  document.getElementById("theme-btn")?.addEventListener("click", toggleTheme);
  document.getElementById("lang-btn")?.addEventListener("click", toggleLang);
  document.getElementById("hv-sel")?.addEventListener("change", (e) => {
    setHv((e.target as HTMLSelectElement).value);
    location.reload();
  });
  document.getElementById("nav-logout")?.addEventListener("click", (e) => {
    e.preventDefault();
    logout();
  });
  document.getElementById("del-cancel")?.addEventListener("click", () => {
    (document.getElementById("del-dialog") as HTMLDialogElement | null)?.close();
  });
  document.getElementById("del-confirm")?.addEventListener("click", () => void confirmDelete());
  document.getElementById("bulk-start")?.addEventListener("click", () => void bulkAct("start", t("bulk_start")));
  document.getElementById("bulk-stop")?.addEventListener("click", () => void askBulkStop());
  document.getElementById("bulk-del")?.addEventListener("click", () => {
    const n = Object.keys(SELECT);
    if (n.length) askDel(n);
  });
  document.getElementById("bulk-clear")?.addEventListener("click", () => {
    clearSelection();
    paintBulk();
    paintMachines();
  });
  document.addEventListener("keydown", (e) => {
    // Escape closing a dialog / the palette / a dropdown must not also wipe
    // the machine selection (cancelling "stop 5 VMs?" lost the 5 VMs).
    if (e.key !== "Escape" || e.defaultPrevented) return;
    if (document.querySelector("dialog[open]") || document.getElementById("palette")?.classList.contains("open")) return;
    if ((e.target as Element | null)?.closest?.(".dropmenu, .colorpop")) return;
    if (Object.keys(SELECT).length) {
      clearSelection();
      paintBulk();
      paintMachines();
    }
  });
  // Language switch: re-renders the current view (settings tab is preserved).
  window.addEventListener("vm:langchange", () => {
    if (document.getElementById("view-inner")?.innerHTML) renderCurrent();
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
  initCustomTheme();
  loadPersistedView();
  loadPersistedNav();
  loadSession();
  paintStatic();
  paintLogin();
  bindStatic();
  initRouter();
  initPalette(getBearer);
  setOnUnauthorized(() => logout());
  // Shared session across tabs: logging out (or in) in one tab updates the others.
  window.addEventListener("storage", (e) => {
    if (e.key === SESSION_KEY && e.newValue !== getSession()) location.reload();
  });
  // Public invitation / reset link: no login required.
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
      serialSsh?: string | null;
      version?: string;
      incus?: boolean;
    };
    // Version-mix guard: the shell embeds the served version.
    // Shell WITHOUT meta tag = predates versioning → necessarily stale.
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
    const env: EnvInfo = { mode: h.mode, host: h.host || null, console: !!h.console, totpRequired: !!h.totpRequired, serialSsh: h.serialSsh || null, incus: h.incus === true };
    setEnvInfo(env);
  } catch {
    /* backend unreachable: login will show the error */
  }
  if (!getKey() && !getSession()) {
    // First boot: onboarding instead of login.
    try {
      const ob = (await (await fetch("/api/onboarding")).json()) as { needed?: boolean };
      if (ob.needed) renderOnboarding();
    } catch {
      /* backend unreachable: login will show the error */
    }
    hideSplash(); // login (or onboarding) visible, no more overlay
    return;
  }
  try {
    const v = (await api("/api/auth/verify")) as { role?: "admin" | "reader" | "user"; email?: string | null; first_name?: string; last_name?: string; avatar?: string; user_id?: string | null };
    setRole(v.role || "admin");
    setEmail(v.email ?? null);
    setProfile({ first_name: v.first_name ?? "", last_name: v.last_name ?? "", avatar: v.avatar ?? "", user_id: v.user_id ?? "" });
    try {
      const hj = (await api("/api/hypervisors")) as { hypervisors: import("./types.js").Hypervisor[] };
      loadPersistedHv();
      // Selector = active nodes only (inactive ones stay manageable on the Nodes page).
      setHVs((hj.hypervisors || []).filter((h) => h.active !== 0));
    } catch {
      /* backend without multi-hv: single selection */
    }
    enterApp();
  } catch {
    sessionStorage.removeItem("vm_key");
    setSession(null);
    hideSplash(); // stay on login, without overlay
  }
}

// "Sign in" button et al.: the auth module exposes doLogin via the form (bound here).
void boot();
