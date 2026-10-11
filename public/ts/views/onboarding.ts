import { esc } from "../utils.js";
import { toast, hideSplash } from "../ui.js";
import { t } from "../i18n/index.js";

/** First-start onboarding: public, checks `needed` on the server side. */
export async function renderOnboarding(): Promise<void> {
  hideSplash();
  const login = document.getElementById("login");
  const app = document.getElementById("app");
  if (login) login.style.display = "";
  if (app) app.style.display = "none";
  const form = document.getElementById("login-form");
  if (form) form.style.display = "none";


  let box = document.getElementById("ob-box");
  if (!box) {
    box = document.createElement("div");
    box.id = "ob-box";
    box.style.marginTop = "12px";
    login?.querySelector(".login-card")?.appendChild(box);
  }
  let needed = false;
  let defaults = { name: "default", uri: "", ssh: "", pool: "default" };
  try {
    const j = (await (await fetch("/api/onboarding")).json()) as {
      needed?: boolean;
      defaults?: { name: string; uri: string; ssh: string; pool: string } | null;
    };
    needed = !!j.needed;
    if (j.defaults) defaults = { ...defaults, ...j.defaults };
  } catch {
    /* backend unreachable */
  }
  if (!needed) {
    box.innerHTML = '<p class="card-d">' + t("ob_no_need") + "</p>";
    setTimeout(() => {
      location.hash = "#/dashboard";
      location.reload();
    }, 1200);
    return;
  }
  paintStep(box, 1, { setupToken: sessionStorage.getItem("vm_ob_setup") || "", defaults });
}

interface ObState {
  setupToken: string;
  defaults?: { name: string; uri: string; ssh: string; pool: string };
  hv?: { name: string; uri: string; ssh: string; pool: string };
}

function stepsBar(step: number): string {
  return (
    '<p class="card-d">' +
    [t("ob_step1"), t("ob_step2"), t("ob_step3")]
      .map((s, i) => (i + 1 === step ? "<b>" + esc(s) + "</b>" : esc(s)))
      .join(" → ") +
    "</p>"
  );
}

function paintStep(box: HTMLElement, step: number, st: ObState): void {
  if (step === 1) {
    box.innerHTML =
      "<h2>" +
      t("ob_title") +
      '</h2><p class="card-d">' +
      t("ob_d") +
      "</p>" +
      stepsBar(1) +
      '<div style="text-align:left"><label class="lbl">' +
      t("prof_first") +
      '</label><input id="ob-first" class="inp" maxlength="64" autocomplete="given-name"></div>' +
      '<div style="text-align:left;margin-top:8px"><label class="lbl">' +
      t("prof_last") +
      '</label><input id="ob-last" class="inp" maxlength="64" autocomplete="family-name"></div>' +
      '<div style="text-align:left;margin-top:8px"><label class="lbl">Email</label>' +
      '<input id="ob-email" class="inp mono" type="email" autocomplete="email"></div>' +
      '<div style="text-align:left;margin-top:8px"><label class="lbl">' +
      t("acct_new") +
      '</label><input id="ob-pw" type="password" class="inp mono" autocomplete="new-password"></div>' +
      '<div id="ob-err" class="err"></div>' +
      '<button class="btn btn-default" id="ob-go1" style="margin-top:12px">' +
      t("ob_next") +
      "</button>";
    document.getElementById("ob-go1")?.addEventListener("click", async () => {
      const g = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
      const err = document.getElementById("ob-err");
      try {
        const r = await fetch("/api/onboarding/admin", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ first_name: g("ob-first"), last_name: g("ob-last"), email: g("ob-email"), password: g("ob-pw") }),
        });
        const j = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; setupToken?: string } | null;
        if (!r.ok || !j?.ok || !j.setupToken) throw new Error((j && j.error) || "HTTP " + r.status);
        try {
          sessionStorage.setItem("vm_ob_setup", j.setupToken);
        } catch {
          /* storage unavailable */
        }
        paintStep(box, 2, { setupToken: j.setupToken, defaults: st.defaults });
      } catch (e) {
        if (err) err.textContent = e instanceof Error ? e.message : String(e);
      }
    });
    return;
  }
  if (step === 2) {
    const d = st.defaults ?? { name: "default", uri: "", ssh: "", pool: "default" };
    box.innerHTML =
      stepsBar(2) +
      '<div style="text-align:left"><label class="lbl">' +
      t("hv_name") +
      '</label><input id="ob-hvname" class="inp mono" maxlength="32" value="' +
      esc(d.name || "default") +
      '"></div>' +
      '<div style="text-align:left;margin-top:8px"><label class="lbl">' +
      t("hv_uri") +
      '</label><input id="ob-hvuri" class="inp mono" spellcheck="false" placeholder="qemu+ssh://root@192.168.50.10/system" value="' +
      esc(d.uri) +
      '"></div>' +
      '<div style="text-align:left;margin-top:8px"><label class="lbl">' +
      t("hv_ssh") +
      '</label><input id="ob-hvssh" class="inp mono" placeholder="root@192.168.50.10" value="' +
      esc(d.ssh) +
      '"></div>' +
      '<div style="text-align:left;margin-top:8px"><label class="lbl">' +
      t("hv_pool") +
      '</label><input id="ob-hvpool" class="inp mono" value="' +
      esc(d.pool || "default") +
      '"></div>' +
      '<div id="ob-hvres" style="margin-top:8px"></div>' +
      '<div id="ob-err" class="err"></div>' +
      '<div style="display:flex;gap:8px;margin-top:12px"><button class="btn btn-outline" id="ob-test">' +
      t("ob_test") +
      '</button><button class="btn btn-default" id="ob-go2">' +
      t("ob_next") +
      "</button></div>";
    const collect = () => {
      const g = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? "";
      return { name: g("ob-hvname") || "default", uri: g("ob-hvuri"), ssh: g("ob-hvssh"), pool: g("ob-hvpool") || "default" };
    };
    const postHv = async () => {
      const r = await fetch("/api/onboarding/hypervisor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setupToken: st.setupToken, ...collect() }),
      });
      const j = (await r.json().catch(() => null)) as {
        ok?: boolean;
        error?: string;
        test?: { fingerprint: string | null; virshOk: boolean; sshOk: boolean; error: string };
      } | null;
      if (!r.ok || !j?.ok) throw new Error((j && j.error) || "HTTP " + r.status);
      return j;
    };
    document.getElementById("ob-test")?.addEventListener("click", async () => {
      const res = document.getElementById("ob-hvres");
      const err = document.getElementById("ob-err");
      if (err) err.textContent = "";
      try {
        const j = await postHv();
        const tst = j.test;
        if (res && tst) {
          res.innerHTML =
            '<p class="card-d">' +
            (tst.virshOk && tst.sshOk ? t("hv_test_ok") : t("hv_fail")) +
            (tst.error ? " : " + esc(tst.error) : "") +
            "</p>" +
            (tst.fingerprint ? '<p class="mono" style="font-size:12px">' + t("hv_fp") + " : " + esc(tst.fingerprint) + "</p>" : "");
        }
      } catch (e) {
        if (err) err.textContent = e instanceof Error ? e.message : String(e);
      }
    });
    document.getElementById("ob-go2")?.addEventListener("click", async () => {
      const err = document.getElementById("ob-err");
      try {
        await postHv();
        paintStep(box, 3, st);
      } catch (e) {
        if (err) err.textContent = e instanceof Error ? e.message : String(e);
      }
    });
    return;
  }
  box.innerHTML =
    stepsBar(3) +
    '<p class="card-d">' +
    t("ob_done") +
    "</p>" +
    '<p class="card-d">' +
    t("ob_totp_hint") +
    "</p>" +
    '<div id="ob-err" class="err"></div>' +
    '<button class="btn btn-default" id="ob-go3" style="margin-top:12px">' +
    t("ob_enter") +
    "</button>";
  document.getElementById("ob-go3")?.addEventListener("click", async () => {
    const err = document.getElementById("ob-err");
    try {
      const r = await fetch("/api/onboarding/finish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setupToken: st.setupToken }),
      });
      const j = (await r.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!r.ok || !j?.ok) throw new Error((j && j.error) || "HTTP " + r.status);
      try {
        sessionStorage.removeItem("vm_ob_setup");
      } catch {
        /* storage unavailable */
      }
      toast(t("ob_done"));
      location.hash = "#/dashboard";
      location.reload();
    } catch (e) {
      if (err) err.textContent = e instanceof Error ? e.message : String(e);
      toast(t("ob_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
}
