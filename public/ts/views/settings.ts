/**
 * #/settings - tabs mirrored in `?tab=`:
 *   general   language, appearance (theme auto/light/dark, accent preset),
 *             this browser's activity log, about (version, endpoint, mode,
 *             console);
 *   profile   names, photo, email change with a code   (account session)
 *   security  password, two-factor (TOTP with QR code)  (account session)
 *   ssh       SSH keys of the serial console            (account session)
 *   sessions  signed-in devices: rename, revoke         (account session)
 *   tokens    personal API tokens with scopes           (account session)
 *   admin    SMTP test, round-the-clock test status    (admin)
 *
 * The 2.x free-form palette (custom accent / background colour pickers,
 * background presets) and the navigation position are gone: "Slate"
 * has one rail layout and a single accent from the token presets.
 */
import { h } from "../core/dom.js";
import { effect, signal } from "../core/signal.js";
import { t, fmt, lang, setLang, type Lang } from "../core/i18n.js";
import type { ViewCtx } from "../core/router.js";
import { api, endpoints, errorText, isStale } from "../core/api.js";
import { resource } from "../core/resource.js";
import { validEmail } from "../core/validate.js";
import { button, callout, emptyState, facts, form, section, segmented, skeleton, tabs, textField, toast, led, type TabDef } from "../ui/index.js";
import { setTitle } from "../shell/page.js";
import { themePref, accent, THEMES, THEME_LABEL, ACCENTS, ACCENT_LABEL, type ThemePref, type Accent } from "../shell/theme.js";
import { env, isAdmin, me } from "../store.js";
import { clearActivity } from "../actions.js";
import { profileTab, securityTab, sshTab, sessionsTab } from "./parts/settings-account.js";
import { tokensTab } from "./parts/settings-tokens.js";

type TabId = "general" | "profile" | "security" | "ssh" | "sessions" | "tokens" | "admin";

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  setTitle(t("nav_settings"));
  const account = !!me()?.userId;
  const defs: TabDef<TabId>[] = [{ id: "general", label: t("settings_tab_general"), render: () => generalTab() }];
  if (account) {
    defs.push(
      { id: "profile", label: t("settings_tab_profile"), render: (scope) => profileTab(scope) },
      { id: "security", label: t("settings_tab_security"), render: (scope) => securityTab(scope) },
      { id: "ssh", label: t("settings_tab_ssh"), render: (scope) => sshTab(scope) },
      { id: "sessions", label: t("settings_tab_sessions"), render: (scope) => sessionsTab(scope) },
      { id: "tokens", label: t("settings_tab_tokens"), render: (scope) => tokensTab(scope) }
    );
  }
  if (isAdmin()) defs.push({ id: "admin", label: t("settings_tab_admin"), render: (scope) => adminTab(scope) });

  const want = ctx.query.get("tab");
  const tab = signal<TabId>(defs.find((d) => d.id === want)?.id ?? "general");
  effect(() => {
    const id = tab();
    history.replaceState(history.state, "", id === "general" ? "#/settings" : "#/settings?tab=" + id);
  });
  root.append(h("div", { class: "settings" }, tabs({ label: t("nav_settings"), value: tab, tabs: defs })));
}

// ----------------------------------------------------------------- general

const LANGS: Array<{ value: Lang; label: string }> = [
  { value: "fr", label: "French" },
  { value: "en", label: "English" },
];

function generalTab(): HTMLElement {
  // Language: the shell rebuilds the frame and re-mounts this view on switch.
  const lg = signal<Lang>(lang.peek());
  effect(() => {
    if (lg() !== lang.peek()) setLang(lg());
  });
  const langSeg = segmented({ label: t("settings_lang"), value: lg, options: LANGS });
  for (const b of langSeg.querySelectorAll<HTMLElement>(".seg__opt")) b.lang = b.textContent === "French" ? "fr" : "en";

  const themeSeg = segmented<ThemePref>({ label: t("settings_theme"), value: themePref, options: THEMES.map((v) => ({ value: v, label: t(THEME_LABEL[v]) })) });
  const accentSeg = segmented<Accent>({ label: t("settings_accent"), value: accent, options: ACCENTS.map((v) => ({ value: v, label: t(ACCENT_LABEL[v]) })) });
  accentSeg.classList.add("swatches");
  accentSeg.querySelectorAll<HTMLElement>(".seg__opt").forEach((b, i) => (b.dataset.swatch = ACCENTS[i]));

  const version = signal<string>("…");
  endpoints
    .health()
    .then((hl) => version.set(hl.version || "?"))
    .catch(() => version.set("?"));

  const e = env();
  return h(
    "div",
    { class: "settings__panel" },
    section(
      { title: t("settings_appearance") },
      row(t("settings_lang"), t("settings_lang_d"), langSeg),
      row(t("settings_theme"), t("settings_theme_d"), themeSeg),
      row(t("settings_accent"), t("settings_accent_d"), accentSeg)
    ),
    section(
      { title: t("settings_browser") },
      row(
        t("settings_clear"),
        t("settings_clear_d"),
        button({
          label: t("settings_clear_btn"),
          icon: "trash-2",
          onClick: () => {
            clearActivity();
            toast.ok(t("settings_cleared"));
          },
        })
      )
    ),
    section(
      { title: t("settings_about") },
      facts([
        [t("settings_version"), h("span", { class: "mono" }, () => version())],
        [t("settings_endpoint"), h("span", { class: "mono" }, location.origin)],
        [t("settings_mode"), e.mode + (e.host ? " · " + e.host : "")],
        [t("settings_console"), h("span", { class: "settings__state" }, led(e.console ? "run" : "idle"), t(e.console ? "host_console_on" : "settings_console_off"))],
      ]),
      h("p", { class: "sec__desc" }, t("settings_about_d"))
    )
  );
}

/** Label + explanation on the left, control on the right (stacks on phones). */
export function row(title: string, desc: string | null, ...control: Node[]): HTMLElement {
  return h("div", { class: "set-row" }, h("div", { class: "set-row__text" }, h("p", { class: "set-row__title" }, title), desc ? h("p", { class: "set-row__desc" }, desc) : null), h("div", { class: "set-row__control" }, control));
}

// ------------------------------------------------------------------- admin

interface Suite {
  name: string;
  ok: boolean;
  ms: number;
  tail: string;
}

function adminTab(scope: ViewCtx["scope"]): HTMLElement {
  // SMTP test
  const to = textField({ label: t("settings_smtp_to"), type: "email", mono: true, required: true, autocomplete: "email", value: me()?.email ?? "" });
  const result = signal<{ ok: boolean; text: string } | null>(null);
  const smtp = form({
    label: t("settings_smtp"),
    fields: [to],
    validate: () => (validEmail(to.value()) ? [] : [[to, t("form_email_invalid")]]),
    submit: async () => {
      result.set(null);
      const addr = to.value().trim().toLowerCase();
      try {
        await api("/api/smtp-test", { method: "POST", body: { to: addr }, hv: null });
        result.set({ ok: true, text: t("settings_smtp_ok", { email: addr }) });
        toast.ok(t("settings_smtp_ok", { email: addr }));
      } catch (e) {
        if (isStale(e)) return;
        result.set({ ok: false, text: errorText(e) });
      }
    },
    actions: (busy) => [button({ label: t("settings_smtp_send"), type: "submit", icon: "send", busy })],
  });
  const resultSlot = h("div");
  effect(() => {
    const r = result();
    resultSlot.replaceChildren(r ? (r.ok ? callout({ tone: "info", title: r.text }) : callout({ tone: "fault", title: t("settings_smtp_fail"), body: r.text })) : "");
  });

  // Round-the-clock tests (vm-tests timer)
  const tests = resource(scope, (s) => api<{ status: { t: string; ok: boolean; suites: Suite[] } | null }>("/api/tests/status", { signal: s, hv: null }));
  const testBox = h("div", { class: "tests" });
  effect(() => {
    if (tests.loading()) return void testBox.replaceChildren(skeleton("lines", 3));
    if (tests.error()) return void testBox.replaceChildren(callout({ tone: "warn", title: t("settings_tests_failed"), body: tests.error()! }));
    const st = tests.data()?.status;
    if (!st) return void testBox.replaceChildren(emptyState({ icon: "activity", title: t("settings_tests_none"), body: t("settings_tests_none_d") }));
    const suites = Array.isArray(st.suites) ? st.suites : [];
    testBox.replaceChildren(
      h(
        "p",
        { class: "tests__head" },
        led(st.ok ? "run" : "fault"),
        h("b", null, t(st.ok ? "settings_tests_ok" : "settings_tests_ko")),
        h("time", { class: "tests__when", datetime: st.t }, t("settings_tests_when", { when: fmt.dateTime(st.t), ago: fmt.ago(new Date(st.t).getTime()) }))
      ),
      h(
        "ul",
        { class: "tests__list" },
        suites.map((s) =>
          h(
            "li",
            null,
            h(
              "details",
              { class: "tests__suite" },
              h("summary", null, led(s.ok ? "run" : "fault", t(s.ok ? "settings_tests_suite_ok" : "settings_tests_suite_ko")), h("span", { class: "tests__name" }, s.name), h("span", { class: "tests__ms" }, fmt.num(s.ms) + " ms")),
              h("pre", { class: "tests__tail", tabindex: "0" }, s.tail || "—")
            )
          )
        )
      )
    );
  });

  return h(
    "div",
    { class: "settings__panel" },
    section({ title: t("settings_smtp"), description: t("settings_smtp_d") }, smtp.el, resultSlot),
    section({ title: t("settings_tests"), description: t("settings_tests_d"), actions: [button({ label: t("refresh"), icon: "refresh-cw", size: "sm", variant: "ghost", onClick: () => void tests.reload() })] }, testBox)
  );
}
