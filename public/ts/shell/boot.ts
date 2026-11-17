/**
 * Boot sequence:
 *   1. theme + language, cross-tab session sync, logout hook;
 *   2. public invitation/reset link (`#/set-password?token=`) → its screen;
 *   3. `/health`: version-mix guard (shell vs backend), environment;
 *   4. no credentials → onboarding (first run) or sign in;
 *   5. `/api/auth/verify` → identity; API key without admin account →
 *      claim screen;
 *   6. nodes, app frame, router, live channel.
 */
import { focusQuiet } from "../core/dom.js";
import { Scope } from "../core/scope.js";
import { effect, untrack } from "../core/signal.js";
import { t, lang } from "../core/i18n.js";
import { endpoints, ApiError, errorText } from "../core/api.js";
import { createRouter, redirect, type Router } from "../core/router.js";
import { setItem } from "../core/storage.js";
import { toastHost } from "../ui/toast.js";
import { emptyState } from "../ui/blocks.js";
import { button } from "../ui/button.js";
import { session, bearer, setSession, me, needAdmin, env, setNodes, live, refreshInventory, hooks, role, SESSION_KEY } from "../store.js";
import { initTheme } from "./theme.js";
import { buildFrame, activeNav } from "./frame.js";
import { setTitle, setActions } from "./page.js";
import { ROUTES, ALIASES, type AppRoute } from "./routes.js";
import { bindPaletteShortcut, setPaletteLogout } from "./palette.js";
import { loginScreen, setPasswordScreen, claimScreen, fatalScreen } from "./screens.js";
import { onboardingScreen } from "./onboarding.js";
import type { RouteDef } from "../core/router.js";

let root!: HTMLElement;
let appScope: Scope | null = null;
let router: Router | null = null;

export async function boot(el: HTMLElement): Promise<void> {
  root = el;
  initTheme();
  document.documentElement.lang = lang.peek();
  hooks.sessionGone = () => signOut(false);
  setPaletteLogout(() => signOut(true));
  // Signing in or out in another tab updates this one.
  window.addEventListener("storage", (e) => {
    if (e.key === SESSION_KEY && e.newValue !== session.peek()) location.reload();
  });
  document.body.appendChild(toastHost());

  const spm = (location.hash || "").match(/^#\/set-password\?token=([0-9a-f]+)/);
  if (spm) {
    whileSignedOut(() => setPasswordScreen(root, spm[1]));
    return;
  }

  // Version-mix guard: the shell embeds the served version.
  const metaV = document.querySelector('meta[name="app-version"]')?.getAttribute("content") || "";
  if (!metaV) {
    fatalScreen(root, t("fatal_stale_t"), t("fatal_stale_d"));
    return;
  }
  try {
    const hl = await endpoints.health();
    if (metaV !== "dev" && hl.version && hl.version !== "dev" && metaV !== hl.version) {
      fatalScreen(root, t("fatal_version_t"), t("fatal_version_d", { front: metaV, back: hl.version }));
      return;
    }
    env.set({ mode: hl.mode, host: hl.host ?? null, console: !!hl.console, totpRequired: !!hl.totpRequired, serialSsh: hl.serialSsh ?? null, incus: hl.incus === true });
  } catch {
    fatalScreen(root, t("fatal_down_t"), t("fatal_down_d"), t("fatal_retry"));
    return;
  }

  if (!bearer()) {
    whileSignedOut(() => void onboardingScreen(root, enter));
    return;
  }
  await verifyAndEnter();
}

/** Signed-out screens are rebuilt when the language changes. */
function whileSignedOut(render: () => void): void {
  appScope?.dispose();
  const s = new Scope();
  appScope = s;
  let inner: Scope | null = null;
  s.run(() =>
    effect(() => {
      lang();
      untrack(() => {
        inner?.dispose();
        inner = s.child();
        inner.run(render);
      });
    })
  );
}

async function verifyAndEnter(): Promise<void> {
  try {
    const v = await endpoints.verify();
    me.set({ role: v.role ?? "admin", email: v.email ?? null, firstName: v.first_name ?? "", lastName: v.last_name ?? "", avatar: v.avatar ?? "", userId: v.user_id ?? "" });
    needAdmin.set(!!v.needAdminAccount);
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return; // sessionGone hook already showed the login
    fatalScreen(root, t("fatal_down_t"), errorText(e), t("fatal_retry"));
    return;
  }
  if (needAdmin.peek()) {
    whileSignedOut(() => claimScreen(root, enter));
    return;
  }
  await enter();
}

/** After a successful sign in (screens) or verify. */
async function enter(): Promise<void> {
  if (needAdmin.peek()) {
    whileSignedOut(() => claimScreen(root, enter));
    return;
  }
  try {
    const hj = await endpoints.hypervisors();
    // Switcher = active nodes only (inactive ones stay manageable on #/nodes).
    setNodes((hj.hypervisors || []).filter((n) => n.active !== 0));
  } catch {
    setNodes([]);
  }
  appScope?.dispose();
  const s = new Scope();
  appScope = s;
  s.run(() => {
    bindPaletteShortcut(s);
    // The frame is rebuilt when the language or the role changes.
    let inner: Scope | null = null;
    effect(() => {
      lang();
      role();
      untrack(() => {
        inner?.dispose();
        inner = s.child();
        inner.run(mountFrame);
      });
    });
  });
  live.start();
  refreshInventory().catch(() => {});
  s.add(() => live.stop());
}

function mountFrame(): void {
  router?.stop();
  const frame = buildFrame(() => signOut(true));
  root.replaceChildren(frame.root);
  if (!location.hash || location.hash === "#" || location.hash === "#/") history.replaceState(null, "", "#/dashboard");
  const aliasRoutes: RouteDef[] = Object.keys(ALIASES).map((p) => ({ path: p, load: () => Promise.reject(new Error("alias")), guard: () => ALIASES[p] }));
  router = createRouter({
    routes: [...ROUTES, ...aliasRoutes],
    outlet: () => frame.outlet,
    fallback: "#/dashboard",
    guard: (to) => {
      const r = to.route as AppRoute;
      if (r.roles && !r.roles.includes(role.peek())) return "#/dashboard";
      return null;
    },
    onRoute: (to) => {
      const r = to.route as AppRoute;
      setTitle(r.title ? t(r.title) : "");
      setActions();
      activeNav.set(r.nav ?? "");
    },
    afterMount: (_to, initial) => {
      if (!initial) focusQuiet(frame.title);
    },
    onError: (e, outlet) => {
      outlet.replaceChildren(
        emptyState({
          icon: "triangle-alert",
          tone: "fault",
          title: t("view_failed"),
          body: errorText(e),
          action: button({ label: t("fatal_reload"), icon: "refresh-cw", onClick: () => location.reload() }),
        })
      );
    },
  });
  router.start();
}

/** Revokes the session server-side (when asked), forgets it, back to sign in. */
export function signOut(revoke: boolean): void {
  const tok = session.peek();
  if (revoke && tok) void endpoints.logout(tok).catch(() => {});
  setItem("vm_key", null, "session");
  setSession(null);
  me.set(null);
  live.stop();
  router?.stop();
  router = null;
  if (location.hash.startsWith("#/set-password")) redirect("#/dashboard");
  whileSignedOut(() => loginScreen(root, enter));
}
