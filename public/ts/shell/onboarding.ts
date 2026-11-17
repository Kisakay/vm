/**
 * First run (public, only while the server says `needed`): three steps -
 * admin account, first node (with a connection test), finish. The admin
 * is then signed in directly with the credentials typed in step 1.
 */
import { h, icon, focusQuiet } from "../core/dom.js";
import { t, type Key } from "../core/i18n.js";
import { publicPost, endpoints } from "../core/api.js";
import { getItem, setItem } from "../core/storage.js";
import { passwordProblem, validEmail } from "../core/validate.js";
import { button } from "../ui/button.js";
import { textField, type Field } from "../ui/field.js";
import { form } from "../ui/form.js";
import { callout } from "../ui/blocks.js";
import { plate, screen, shake, applyLogin, loginScreen, type Plate } from "./screens.js";

interface Defaults {
  name: string;
  uri: string;
  ssh: string;
  pool: string;
}

interface State {
  token: string;
  defaults: Defaults;
  email: string;
  password: string;
}

const STEPS: Key[] = ["ob_step_account", "ob_step_node", "ob_step_finish"];

function steps(current: number): HTMLElement {
  return h(
    "ol",
    { class: "steps", "aria-label": t("ob_progress") },
    STEPS.map((k, i) =>
      h(
        "li",
        { class: ["steps__item", i < current && "is-done", i === current && "is-current"], "aria-current": i === current ? "step" : undefined },
        h("span", { class: "steps__n", "aria-hidden": "true" }, i < current ? icon("check", { size: 14 }) : String(i + 1)),
        h("span", { class: "steps__label" }, t(k))
      )
    )
  );
}

export async function onboardingScreen(root: HTMLElement, onSignedIn: () => void): Promise<void> {
  let defaults: Defaults = { name: "default", uri: "", ssh: "", pool: "default" };
  let needed = false;
  try {
    const j = await endpoints.onboarding();
    needed = !!j.needed;
    if (j.defaults) defaults = { ...defaults, ...j.defaults };
  } catch {
    /* unreachable: the login screen will say so */
  }
  if (!needed) {
    setItem("vm_ob_setup", null, "session");
    loginScreen(root, onSignedIn);
    return;
  }
  const st: State = { token: getItem("vm_ob_setup", "session") || "", defaults, email: "", password: "" };
  if (st.token) stepNode(root, st, onSignedIn);
  else stepAccount(root, st, onSignedIn);
}

function stepAccount(root: HTMLElement, st: State, onSignedIn: () => void): void {
  const p = plate(t("ob_title"), t("ob_intro"), steps(0));
  const first = textField({ label: t("field_first_name"), autocomplete: "given-name", required: true, maxlength: 64 });
  const last = textField({ label: t("field_last_name"), autocomplete: "family-name", required: true, maxlength: 64 });
  const email = textField({ label: t("login_email"), type: "email", autocomplete: "username", required: true });
  const pw = textField({ label: t("login_password"), type: "password", autocomplete: "new-password", required: true, hint: t("pw_rules") });
  const f = form({
    label: t("ob_step_account"),
    fields: [first, last, email, pw],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      if (!validEmail(email.value())) out.push([email, t("form_email_invalid")]);
      const prob = passwordProblem(pw.value());
      if (prob) out.push([pw, t(prob)]);
      return out;
    },
    submit: async () => {
      p.led.set("busy");
      const r = await publicPost<{ setupToken?: string }>("/api/onboarding/admin", { first_name: first.value().trim(), last_name: last.value().trim(), email: email.value().trim(), password: pw.value() });
      if (!r.ok || !r.data?.setupToken) {
        shake(p);
        throw new Error(r.data?.error || "HTTP " + r.status);
      }
      st.token = r.data.setupToken;
      st.email = email.value().trim().toLowerCase();
      st.password = pw.value();
      setItem("vm_ob_setup", st.token, "session");
      stepNode(root, st, onSignedIn);
    },
    actions: (busy) => [button({ label: t("ob_next"), type: "submit", variant: "primary", busy, class: "btn--block" })],
  });
  p.body.appendChild(f.el);
  screen(root, p.el);
}

function stepNode(root: HTMLElement, st: State, onSignedIn: () => void): void {
  const p = plate(t("ob_node_title"), t("ob_node_intro"), steps(1));
  const d = st.defaults;
  const name = textField({ label: t("ob_node_name"), required: true, value: d.name || "default", maxlength: 32, mono: true });
  const uri = textField({ label: t("ob_node_uri"), hint: t("ob_node_uri_hint"), value: d.uri, mono: true, placeholder: "qemu+ssh://root@192.168.1.10/system" });
  const ssh = textField({ label: t("ob_node_ssh"), hint: t("ob_node_ssh_hint"), value: d.ssh, mono: true, placeholder: "root@192.168.1.10" });
  const pool = textField({ label: t("ob_node_pool"), value: d.pool || "default", mono: true });
  const result = h("div", { class: "ob-test", "aria-live": "polite" });
  const body = () => ({ setupToken: st.token, name: name.value().trim() || "default", uri: uri.value().trim(), ssh: ssh.value().trim(), pool: pool.value().trim() || "default" });
  const post = async () => {
    const r = await publicPost<{ test?: { fingerprint: string | null; virshOk: boolean; sshOk: boolean; error: string } }>("/api/onboarding/hypervisor", body());
    if (!r.ok) throw new Error(r.data?.error || "HTTP " + r.status);
    return r.data?.test ?? null;
  };
  const showTest = (tst: { fingerprint: string | null; virshOk: boolean; sshOk: boolean; error: string } | null) => {
    if (!tst) return;
    const ok = tst.virshOk && tst.sshOk;
    p.led.set(ok ? "run" : "fault");
    result.replaceChildren(
      callout({ tone: ok ? "info" : "warn", title: ok ? t("ob_test_ok") : t("ob_test_fail"), body: [tst.error, tst.fingerprint ? t("ob_fingerprint", { fp: tst.fingerprint }) : ""].filter(Boolean).join(" - ") })
    );
  };
  let testing = false;
  const testBtn = button({
    label: t("ob_test"),
    icon: "zap",
    onClick: async () => {
      if (testing) return;
      testing = true;
      p.led.set("busy");
      try {
        showTest(await post());
      } catch (e) {
        shake(p);
        f.setError(e instanceof Error ? e.message : String(e));
      } finally {
        testing = false;
      }
    },
  });
  const f = form({
    label: t("ob_step_node"),
    fields: [name, uri, ssh, pool],
    extra: [result],
    submit: async () => {
      p.led.set("busy");
      await post().catch((e) => {
        shake(p);
        throw e;
      });
      stepFinish(root, st, onSignedIn);
    },
    actions: (busy) => [testBtn, button({ label: t("ob_next"), type: "submit", variant: "primary", busy })],
  });
  p.body.appendChild(f.el);
  screen(root, p.el);
}

function stepFinish(root: HTMLElement, st: State, onSignedIn: () => void): void {
  const p: Plate = plate(t("ob_finish_title"), t("ob_finish_intro"), steps(2), callout({ tone: "info", title: t("ob_totp_title"), body: t("ob_totp_d") }));
  const f = form({
    label: t("ob_step_finish"),
    fields: [],
    submit: async () => {
      p.led.set("busy");
      const r = await publicPost("/api/onboarding/finish", { setupToken: st.token });
      if (!r.ok) {
        shake(p);
        throw new Error(r.data?.error || "HTTP " + r.status);
      }
      setItem("vm_ob_setup", null, "session");
      if (st.email && st.password) {
        const lr = await publicPost<{ session?: string }>("/api/auth/user-login", { email: st.email, password: st.password });
        st.password = "";
        if (lr.ok && lr.data) {
          p.led.set("run");
          applyLogin(lr.data, st.email);
          onSignedIn();
          return;
        }
      }
      loginScreen(root, onSignedIn, st.email);
    },
    actions: (busy) => [button({ label: t("ob_enter"), type: "submit", variant: "primary", busy, class: "btn--block" })],
  });
  p.body.appendChild(f.el);
  screen(root, p.el);
  focusQuiet(f.el.querySelector("button"));
}
