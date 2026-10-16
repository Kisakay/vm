import { ic, esc } from "../utils.js";
import { api, fetchVMs, fetchISOs } from "../api.js";
import { view, toast, logA, skelPage } from "../ui.js";
import { t, tr } from "../i18n/index.js";
import { go } from "../nav.js";
import { PENDING_CACHE } from "../store.js";
import { dropMenuHTML, bindDropMenu } from "../dropmenu.js";
import { brandTile } from "./isos.js";
import type { PendingVm, IsoFile } from "../types.js";

/** Software setup by a pending VM's owner (delegated wizard): ISO or cloud-init. */
export async function vSetup(id: string): Promise<void> {
  view(skelPage());
  try {
    await fetchVMs();
  } catch (e) {
    view('<div class="card empty">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</div>");
    return;
  }
  const pd = PENDING_CACHE.find((p) => p.id === id) ?? null;
  if (!pd) {
    view('<div class="card empty">' + t("setup_notfound") + ' <button class="btn btn-outline btn-sm" data-go="#/machines">' + t("err_back") + "</button></div>");
    document.querySelector("[data-go]")?.addEventListener("click", () => go("#/machines"));
    return;
  }
  paintSetup(pd);
  try {
    const isos = await fetchISOs();
    paintIsoOptions(isos);
  } catch {
    /* empty catalog: manual entry still possible */
  }
}

function paintSetup(pd: PendingVm): void {
  view(
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("plus") +
      t("setup_title") +
      " · " +
      '<span class="mono">' +
      esc(pd.display) +
      "</span></h2><p class=\"card-d\">" +
      (pd.description ? esc(pd.description) + " · " : "") +
      esc(pd.cpu) +
      " vCPU · " +
      esc(String(Math.round(pd.mem / 1024))) +
      "G · " +
      esc(pd.disk) +
      "G</p></div>" +
      '<div class="card-c" style="display:grid;gap:14px">' +
      '<div><div class="seg" id="s-method">' +
      '<button type="button" data-m="iso" class="on">' +
      t("w_method_iso") +
      '</button><button type="button" data-m="cloud">' +
      t("w_method_cloud") +
      "</button></div></div>" +
      '<div id="s-iso-sec"><div><label class="lbl">' +
      t("w_iso") +
      '</label><div id="s-iso-menu"></div></div>' +
      '<div style="margin-top:12px"><label class="lbl">' +
      t("w_manual") +
      '</label><input id="s-iso-man" class="inp mono" placeholder="' +
      t("w_manual_ph") +
      '"></div></div>' +
      '<div id="s-cloud-sec" style="display:none">' +
      '<div><label class="lbl">' +
      t("w_distro") +
      "</label>" +
      dropMenuHTML(
        "s-distro-menu",
        "Debian 13",
        ["debian-13", "ubuntu-24.04"]
          .map(
            (d) =>
              '<div role="option" class="owner-opt' +
              (d === "debian-13" ? " on" : "") +
              '" data-dropval="' +
              d +
              '" tabindex="-1">' +
              brandTile(d === "debian-13" ? "debian" : "ubuntu", 30) +
              '<span class="owner-meta"><b>' +
              esc(d === "debian-13" ? "Debian 13" : "Ubuntu 24.04 LTS") +
              "</b></span>" +
              '<span class="owner-check">' +
              ic("check") +
              "</span></div>"
          )
          .join("")
      ) +
      "</div>" +
      '<div style="margin-top:12px"><label class="lbl">' +
      t("w_hostname") +
      '</label><input id="s-hostname" class="inp mono" maxlength="63" autocomplete="off" placeholder="' +
      esc(pd.display.toLowerCase()) +
      '"></div>' +
      '<div style="margin-top:12px"><label class="lbl">' +
      t("w_username") +
      '</label><input id="s-username" class="inp mono" maxlength="32" autocomplete="off" placeholder="admin"></div>' +
      '<div style="margin-top:12px"><label class="lbl">' +
      t("w_sshkeys") +
      '</label><textarea id="s-sshkeys" class="inp mono" rows="4" spellcheck="false" autocomplete="off" placeholder="' +
      t("w_sshkeys_ph") +
      '"></textarea>' +
      '<div style="margin-top:8px"><button type="button" class="btn btn-outline btn-sm" id="s-keys-mine">' +
      ic("key-round") +
      t("setup_mykeys") +
      "</button></div></div>" +
      '<div style="margin-top:12px"><label class="lbl">' +
      t("w_pass") +
      '</label><input id="s-password" type="password" class="inp mono" maxlength="72" autocomplete="new-password"></div>' +
      '<div style="margin-top:12px"><label class="lbl">' +
      t("w_pass2") +
      '</label><input id="s-password2" type="password" class="inp mono" maxlength="72" autocomplete="new-password"></div>' +
      '<div style="margin-top:12px"><label style="display:flex;gap:8px;align-items:center;font-size:13.5px;cursor:pointer">' +
      '<input type="checkbox" class="chk" id="s-sudo" checked>' +
      t("w_sudo") +
      "</label></div></div>" +
      '<div><button class="btn btn-default" id="s-go">' +
      ic("check") +
      t("setup_go") +
      "</button></div>" +
      "</div></div>"
  );
  let method: "iso" | "cloud" = "iso";
  let distro = "debian-13";
  document.querySelectorAll("#s-method [data-m]").forEach((b) => {
    b.addEventListener("click", () => {
      method = b.getAttribute("data-m") === "cloud" ? "cloud" : "iso";
      document.querySelectorAll("#s-method [data-m]").forEach((o) => o.classList.toggle("on", o === b));
      (document.getElementById("s-iso-sec") as HTMLElement | null)?.style.setProperty("display", method === "cloud" ? "none" : "");
      (document.getElementById("s-cloud-sec") as HTMLElement | null)?.style.setProperty("display", method === "cloud" ? "" : "none");
    });
  });
  bindDropMenu("s-distro-menu", (v) => {
    distro = v;
    document.querySelectorAll("#s-distro-menu .owner-opt").forEach((o) => {
      const on = o.getAttribute("data-dropval") === v;
      o.classList.toggle("on", !!on);
    });
    const lbl = document.querySelector('#s-distro-menu [data-droplabel]') as HTMLElement | null;
    if (lbl) lbl.textContent = v === "ubuntu-24.04" ? "Ubuntu 24.04 LTS" : "Debian 13";
  });
  document.getElementById("s-keys-mine")?.addEventListener("click", async () => {
    try {
      const j = (await api("/api/auth/ssh-keys")) as { keys: Array<{ key?: string; key_type?: string; key_b64?: string }> };
      const keys = (j.keys || [])
        .map((k) => String(k.key ?? (k.key_type && k.key_b64 ? k.key_type + " " + k.key_b64 : "")))
        .filter(Boolean);
      const ta = document.getElementById("s-sshkeys") as HTMLTextAreaElement | null;
      if (ta) ta.value = keys.join("\n");
      toast(tr("w_keys_loaded", { n: String(keys.length) }));
    } catch (e) {
      toast(t("msg_err"), e instanceof Error ? e.message : String(e), false);
    }
  });
  document.getElementById("s-go")?.addEventListener("click", async () => {
    const btn = document.getElementById("s-go") as HTMLButtonElement | null;
    const g = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
    if (btn) {
      btn.disabled = true;
    }
    try {
      const isoPick = (document.querySelector('#s-iso-menu [data-dropbtn]') as HTMLElement | null)?.dataset.value ?? "";
      const body: Record<string, unknown> =
        method === "cloud"
          ? {
              method: "cloud",
              cloud: {
                distro,
                hostname: g("s-hostname").trim() || pd.display.toLowerCase(),
                username: g("s-username").trim(),
                sshKeys: g("s-sshkeys").split("\n").map((l) => l.trim()).filter(Boolean),
                password: g("s-password") || undefined,
                sudo: (document.getElementById("s-sudo") as HTMLInputElement | null)?.checked !== false,
              },
            }
          : { method: "iso", iso: g("s-iso-man").trim() || isoPick };
      // Local mirror of validation (the backend decides): avoids an empty round-trip.
      if (method === "cloud") {
        const cl = (body.cloud ?? {}) as { username?: string; sshKeys?: string[]; password?: string };
        const pw = String((document.getElementById("s-password") as HTMLInputElement | null)?.value ?? "");
        const pw2 = String((document.getElementById("s-password2") as HTMLInputElement | null)?.value ?? "");
        if (pw !== pw2) throw new Error(t("w_bad_passmatch"));
        if (pw && pw.length > 72) throw new Error(t("w_bad_pass"));
        if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(String(cl.username ?? ""))) throw new Error(t("w_bad_username"));
        if (!(cl.sshKeys ?? []).length && !pw) throw new Error(t("w_bad_keys"));
      } else if (!String((body as { iso?: string }).iso ?? "")) {
        throw new Error(t("w_need_iso"));
      }
      const j = (await api("/api/vms/pending/" + encodeURIComponent(pd.id) + "/setup", {
        method: "POST",
        body: JSON.stringify(body),
      })) as { message?: string };
      toast(j.message || t("setup_done"));
      logA("setup " + pd.display);
      go("#/machines");
    } catch (e) {
      toast(t("msg_create_fail"), e instanceof Error ? e.message : String(e), false);
      if (btn) btn.disabled = false;
    }
  });
}

function paintIsoOptions(isos: IsoFile[]): void {
  const box = document.getElementById("s-iso-menu");
  if (!box) return;
  box.innerHTML = dropMenuHTML(
    "s-iso-menu",
    t("w_iso"),
    isos.map((f) => isoRow(f)).join(""),
    isos.length > 5 ? t("w_iso_search") : undefined
  );
  bindDropMenu("s-iso-menu", (v) => {
    const lbl = document.querySelector('#s-iso-menu [data-droplabel]') as HTMLElement | null;
    const opt = document.querySelector('#s-iso-menu [data-dropval="' + v.replace(/"/g, "") + '"]') as HTMLElement | null;
    if (lbl && opt) {
      lbl.innerHTML = "";
      const clone = opt.cloneNode(true) as HTMLElement;
      clone.querySelector(".owner-check")?.remove();
      lbl.appendChild(clone);
    }
    document.querySelectorAll("#s-iso-menu .owner-opt").forEach((o) => {
      const on = o.getAttribute("data-dropval") === v;
      o.classList.toggle("on", !!on);
    });
    const man = document.getElementById("s-iso-man") as HTMLInputElement | null;
    if (man) man.value = "";
    const cur = document.querySelector('#s-iso-menu [data-dropbtn]') as HTMLElement | null;
    if (cur) cur.dataset.value = v;
  });
}

function isoRow(f: IsoFile): string {
  const name = f.path.split("/").pop() ?? f.path;
  return (
    '<div role="option" class="owner-opt" data-dropval="' +
    esc(f.path) +
    '" tabindex="-1">' +
    brandTile(f.distro?.slug ?? null, 30) +
    '<span class="owner-meta"><b class="mono">' +
    esc(name) +
    "</b></span>" +
    '<span class="owner-check">' +
    ic("check") +
    "</span></div>"
  );
}
