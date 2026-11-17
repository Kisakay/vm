import { ic, esc, input } from "../utils.js";
import { api, fetchISOs } from "../api.js";
import { view, toast, logA } from "../ui.js";
import { t, tr, fmtB, memU } from "../i18n/index.js";
import { go, viewAlive } from "../nav.js";
import { dropMenuHTML, bindDropMenu } from "../dropmenu.js";
import { brandTile } from "./isos.js";
import { HVS, HV, ENV_INFO } from "../store.js";
import { incusAvailable } from "../containers.js";
import { newCtWizard, ctWizardBody, bindCtWizard, createCt, saveCtForm, type CtWizard } from "./create-ct.js";
import type { IsoFile, PoolInfo, CtImage } from "../types.js";

export interface WizardState {
  step: 1 | 2 | 3;
  name: string;
  iso: string;
  isoManual: string;
  disk: number;
  mem: number;
  cpu: number;
  isos: IsoFile[];
  pools: PoolInfo[];
  pool: string;
  users: Array<{ id: string; email: string; first_name?: string; last_name?: string; avatar?: string }>;
  /** Assigned account (mandatory since owner is required). */
  owner: string;
  quota: string;
  method: string;
  distro: string;
  hostname: string;
  username: string;
  sshKeys: string;
  password: string;
  password2: string;
  description: string;
  expiresAt: string;
  /** Delegate the software step to the owner (pending setup). */
  delegate: boolean;
  sudo: boolean;
  cloudOk: boolean;
  cloudPool: string;
}

let WZ: WizardState | null = null;
/** Wizard path: kind chooser first (when the node has Incus), then VM steps or the container form. */
let KIND: "pick" | "vm" | "ct" = "vm";
/** Choice highlighted in the kind chooser. */
let KIND_PICK: "vm" | "ct" = "vm";
let CTW: CtWizard = newCtWizard();

function nodeHasIncus(): boolean {
  return incusAvailable(HVS, HV, ENV_INFO.incus);
}
/** True while the wizard is the displayed view (async loads finish late). */
let wzAlive: () => boolean = () => false;

export function vCreate(): void {
  let pre: string | null = null;
  try {
    pre = sessionStorage.getItem("vm_iso_preset");
    sessionStorage.removeItem("vm_iso_preset");
  } catch {
    /* storage unavailable */
  }
  wzAlive = viewAlive();
  // An ISO preset (ISO page → "create from this ISO") is a VM by definition.
  KIND = !pre && nodeHasIncus() ? "pick" : "vm";
  KIND_PICK = "vm";
  CTW = newCtWizard();
  WZ = { step: 1, name: "", iso: pre || "", isoManual: "", disk: 40, mem: 4, cpu: 2, isos: [], pools: [], pool: "", users: [], owner: "", quota: "", description: "", expiresAt: "", delegate: false, method: "iso", distro: "debian-13", hostname: "", username: "", sshKeys: "", password: "", password2: "", sudo: true, cloudOk: false, cloudPool: "" };
  paintWizard();
  fetchISOs().then((list) => {
    if (!WZ) return;
    saveStep1Form();
    saveSoftwareForm();
    WZ.isos = list;
    if (!WZ.iso && list.length) WZ.iso = list[0].path;
    paintWizard();
  });
  // Storage pools (remote creation): best-effort, the backend has its default otherwise.
  api("/api/pools")
    .then((j) => {
      if (!WZ) return;
      saveStep1Form();
      saveSoftwareForm();
      const pools = ((j as { pools: PoolInfo[] }).pools || []).filter((p) => /active/i.test(p.state));
      WZ.pools = pools;
      const def = (j as { defaultPool?: string }).defaultPool || "";
      if (!WZ.pool) WZ.pool = pools.some((p) => p.name === def) ? def : pools[0]?.name ?? "";
      paintWizard();
    })
    .catch(() => {});
  // Assignable accounts (admin only): best-effort, section hidden otherwise.
  api("/api/users")
    .then((j) => {
      const wz = WZ;
      if (!wz) return;
      saveStep1Form();
      saveSoftwareForm();
      const users = ((j as { users: Array<{ id: string; email: string; first_name?: string; last_name?: string; avatar?: string }> }).users || []).filter((u) => u && u.id && u.email);
      wz.users = users;
      if (wz.owner && !users.some((u) => u.id === wz.owner)) wz.owner = "";
      paintWizard();
    })
    .catch(() => {});
}

function paintWizard(): void {
  // ISOs / pools / accounts resolve after the user may have left #/create:
  // repainting then replaced the new page (dashboard…) with the wizard.
  if (!WZ || !wzAlive()) return;
  if (KIND !== "vm") {
    paintKindOrCt();
    return;
  }
  const s = WZ.step;
  // Order: 1 General → 2 Resources → 3 Software (image + possible delegation).
  const titles = [t("w_s1"), t("w_s3"), t("w_s2")];
  const steps = titles
    .map((tt, i) => {
      const n = i + 1;
      const cls = n < s ? "done" : n === s ? "cur" : "";
      return '<div class="step ' + cls + '"><span class="n">' + (n < s ? "✓" : n) + "</span>" + tt + "</div>";
    })
    .join("");
  let body = "";
  if (s === 1) {
    body =
      '<div class="card-c" style="display:grid;gap:14px">' +
      (nodeHasIncus() ? "" : '<div class="hint" id="w-ct-unavail">' + ic("box") + "<span>" + esc(t("ct_w_unavail")) + "</span></div>") +
      '<div><label class="lbl">' +
      t("w_name") +
      '</label><input id="w-name" class="inp mono" pattern="[a-zA-Z0-9._-]+" placeholder="win10" value="' +
      esc(WZ.name) +
      '">' +
      '<p class="card-d">' +
      t("w_name_hint") +
      "</p></div>" +
      '<div><label class="lbl">' +
      t("w_desc") +
      '</label><input id="w-desc" class="inp" maxlength="280" placeholder="' +
      t("w_desc_ph") +
      '" value="' +
      esc(WZ.description) +
      '">' +
      "</div>" +
      '<div><label class="lbl">' +
      t("w_expires") +
      '</label><input id="w-expires" class="inp mono" type="date" value="' +
      esc(WZ.expiresAt) +
      '">' +
      '<p class="card-d">' +
      t("w_expires_hint") +
      "</p></div>" +
      (WZ.users.length
        ? '<div><label class="lbl">' +
          t("w_owner") +
          "</label>" +
          dropMenuHTML(
            "w-owner-menu",
            ownerBtnLabel(),
            WZ.users.map((u) => ownerMenuOpt(u, WZ?.owner === u.id)).join(""),
            t("w_owner_search")
          ) +
          '<div class="owner-quota' +
          (WZ.owner ? "" : " off") +
          '" id="w-quota-row"><div><label class="lbl" for="w-quota">' +
          t("w_quota") +
          "</label>" +
          '<div class="stepper"><button type="button" data-stepfor="w-quota" data-step="-1" aria-label="−"' +
          (WZ.owner ? "" : " disabled") +
          ">" +
          ic("minus") +
          '</button><input id="w-quota" class="mono" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="–" title="' +
          t("w_quota_hint") +
          '" value="' +
          esc(WZ.quota) +
          '"' +
          (WZ.owner ? "" : " disabled") +
          '><button type="button" data-stepfor="w-quota" data-step="1" aria-label="+"' +
          (WZ.owner ? "" : " disabled") +
          ">" +
          ic("plus") +
          "</button></div></div>" +
          '<p class="card-d" style="margin:8px 0 0">' +
          t("w_owner_hint") +
          "</p></div>" +
          "</div>"
        : '<div><label class="lbl">' +
          t("w_owner") +
          '</label><p class="card-d">' +
          t("w_owner_nousers") +
          ' <a href="#/users">' +
          t("w_owner_create") +
          "</a></p></div>") +
      "</div>";
  }
  if (s === 3 && WZ) {
    const methodRow =
      '<div><label class="lbl">' +
      t("w_method") +
      '</label><div class="owner-list" role="radiogroup" aria-label="' +
      t("w_method") +
      '">' +
      '<button type="button" role="radio" aria-checked="' +
      (WZ.method !== "cloud" ? "true" : "false") +
      '" class="owner-opt' +
      (WZ.method !== "cloud" ? " on" : "") +
      '" data-m="iso"><span class="owner-meta"><b>' +
      t("w_method_iso") +
      "</b></span>" +
      '<span class="owner-check">' +
      ic("check") +
      "</span></button>" +
      '<button type="button" role="radio" aria-checked="' +
      (WZ.method === "cloud" ? "true" : "false") +
      '" class="owner-opt' +
      (WZ.method === "cloud" ? " on" : "") +
      '" data-m="cloud"><span class="owner-meta"><b>' +
      t("w_method_cloud") +
      "</b></span>" +
      '<span class="owner-check">' +
      ic("check") +
      "</span></button></div></div>";
    const cloudBody =
      '<div id="w-cloud">' +
      '<div><label class="lbl">' +
      t("w_distro") +
      "</label>" +
      dropMenuHTML(
        "w-distro-menu",
        distroBtnLabel(WZ!.distro),
        ["debian-13", "ubuntu-24.04"]
          .map(
            (d) =>
              '<div role="option" aria-selected="' +
              (WZ!.distro === d ? "true" : "false") +
              '" class="owner-opt' +
              (WZ!.distro === d ? " on" : "") +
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
      '<p class="card-d" id="w-cbase">' +
      t("msg_load") +
      "</p>" +
      '<button type="button" class="btn btn-outline btn-sm" id="w-cfetch" style="display:none">' +
      ic("download") +
      t("w_base_fetch") +
      "</button></div>" +
      '<div><label class="lbl">' +
      t("w_hostname") +
      '</label><input id="w-hostname" class="inp mono" maxlength="63" autocomplete="off" placeholder="' +
      esc(WZ.name.trim().toLowerCase() || "web-prod") +
      '" value="' +
      esc(WZ.hostname) +
      '"></div>' +
      '<div><label class="lbl">' +
      t("w_username") +
      '</label><input id="w-username" class="inp mono" maxlength="32" autocomplete="off" placeholder="admin" value="' +
      esc(WZ.username) +
      '"></div>' +
      '<div><label class="lbl">' +
      t("w_sshkeys") +
      '</label><textarea id="w-sshkeys" class="inp mono" rows="4" spellcheck="false" autocomplete="off" placeholder="' +
      t("w_sshkeys_ph") +
      '">' +
      esc(WZ.sshKeys) +
      "</textarea>" +
      '<div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap">' +
      '<div style="flex:1;min-width:180px">' +
      dropMenuHTML(
        "w-ckeys-menu",
        esc(t("w_keys_account")),
        '<div role="option" aria-selected="true" class="owner-opt on" data-dropval="" tabindex="-1">' +
          '<span class="owner-meta"><b>' +
          esc(t("w_keys_account")) +
          "</b></span>" +
          '<span class="owner-check">' +
          ic("check") +
          "</span></div>" +
          WZ.users
            .map(
              (u) =>
                '<div role="option" aria-selected="false" class="owner-opt" data-dropval="' +
                esc(u.id) +
                '" tabindex="-1">' +
                '<span class="owner-meta"><b class="mono">' +
                esc(u.email) +
                "</b></span>" +
                '<span class="owner-check">' +
                ic("check") +
                "</span></div>"
            )
            .join("")
      ) +
      "</div>" +
      '<button type="button" class="btn btn-outline btn-sm" id="w-ckeys-load">' +
      ic("key-round") +
      t("w_keys_load") +
      "</button></div></div>" +
      '<div><label class="lbl">' +
      t("w_pass") +
      '</label><input id="w-password" type="password" class="inp mono" maxlength="72" autocomplete="new-password" value="' +
      esc(WZ.password) +
      '"></div>' +
      '<div><label class="lbl">' +
      t("w_pass2") +
      '</label><input id="w-password2" type="password" class="inp mono" maxlength="72" autocomplete="new-password" value="' +
      esc(WZ.password2) +
      '"><p class="card-d" style="margin-top:6px">' +
      t("w_pass_hint") +
      "</p></div>" +
      '<div><label style="display:flex;gap:8px;align-items:center;font-size:13.5px;cursor:pointer">' +
      '<input type="checkbox" class="chk" id="w-sudo"' +
      (WZ.sudo ? " checked" : "") +
      ">" +
      t("w_sudo") +
      "</label></div></div>";
    body =
      '<div class="card-c" style="display:grid;gap:14px">' +
      (WZ.delegate ? '<div class="hint">' + ic("info") + "<span>" + esc(t("w_delegate_hint")) + "</span></div>" : "") +
      (WZ.delegate ? "" : methodRow) +
      '<div id="w-iso-sec" style="display:' +
      (WZ.delegate || WZ.method === "cloud" ? "none" : "") +
      '">' +
      "<div><label class=\"lbl\">" +
      t("w_iso") +
      '</label><div style="display:flex;gap:8px;align-items:start">' +
      '<div style="flex:1;min-width:0">' +
      (WZ.isos.length
        ? dropMenuHTML("w-iso-menu", isoBtnLabel(WZ.iso, WZ.isos), WZ.isos.map((f) => isoOpt(f, WZ?.iso === f.path)).join(""), WZ.isos.length > 5 ? t("w_iso_search") : undefined)
        : '<p class="card-d">' +
          t("w_iso_none") +
          ' <a href="#/isos">' +
          t("w_iso_goto") +
          "</a></p>") +
      "</div>" +
      '<button type="button" class="btn btn-outline btn-icon" id="w-rescan" title="' +
      t("w_rescan") +
      '">' +
      ic("refresh-cw") +
      "</button></div>" +
      "</div>" +
      '<div><label class="lbl">' +
      t("w_manual") +
      '</label><input id="w-iso-man" class="inp mono" placeholder="' +
      t("w_manual_ph") +
      '" value="' +
      esc(WZ.isoManual || "") +
      '"></div></div>' +
      (WZ.delegate ? "" : cloudBody) +
      '<div class="recap" style="margin-top:10px">' +
      '<div><b class="mono">' +
      esc(WZ.name) +
      '</b> <span style="color:var(--faint)">· ' +
      WZ.cpu +
      " vCPU · " +
      WZ.mem +
      " " +
      memU().g +
      " · " +
      WZ.disk +
      " " +
      memU().disk +
      (WZ.pool ? " · " + esc(WZ.pool) : "") +
      '<span id="w-recap-owner">' +
      (WZ.owner ? " · → " + esc(WZ.users.find((u) => u.id === WZ?.owner)?.email ?? WZ.owner) : "") +
      "</span>" +
      '<span id="w-recap-delegate">' +
      (WZ.delegate ? " · " + esc(t("w_delegate_on")) : "") +
      "</span>" +
      "</span></div>" +
      '<div class="mono" style="font-size:12px;color:var(--mut)">' +
      (WZ.delegate
        ? esc(t("w_delegate_hint"))
        : WZ.method === "cloud"
        ? "Cloud " +
          esc(WZ.distro === "ubuntu-24.04" ? "Ubuntu 24.04 LTS" : "Debian 13") +
          " · " +
          esc(cloudHostname()) +
          " · " +
          esc(WZ.username.trim()) +
          " · " +
          WZ.sshKeys.split("\n").filter((l) => l.trim()).length +
          " " +
          t("w_keys_n") +
          (WZ.cloudPool ? " · " + esc(WZ.cloudPool) : "")
        : esc(WZ.isoManual || shortIsoName(WZ.iso)) +
          (WZ.isoManual ? "" : " · " + esc(WZ.isos.find((f) => f.path === WZ?.iso)?.distro?.label ?? ""))) +
      "</div>" +
      "</div></div>";
  }
  if (s === 2 && WZ) {
    body =
      '<div class="card-c" style="display:grid;gap:6px">' +
      '<div><label style="display:flex;gap:8px;align-items:center;font-size:13.5px;cursor:pointer">' +
      '<input type="checkbox" class="chk" id="w-delegate"' +
      (WZ.delegate ? " checked" : "") +
      ">" +
      t("w_delegate") +
      '</label><p class="card-d" style="margin-top:6px">' +
      t("w_delegate_hint") +
      "</p></div>" +
      sliderRow("w-cpu", t("w_cpu"), "cpu", 1, 16, 1, WZ.cpu, "") +
      sliderRow("w-mem", t("w_ram"), "memory-stick", 1, 64, 1, WZ.mem, " " + memU().g) +
      sliderRow("w-disk", t("w_disk"), "hard-drive", 10, 500, 10, WZ.disk, " " + memU().disk) +
      (WZ.pools.length
        ? '<div><label class="lbl">' +
          t("w_pool") +
          "</label>" +
          dropMenuHTML(
            "w-pool-menu",
            esc(WZ.pool),
            WZ.pools
              .map(
                (p) =>
                  '<div role="option" aria-selected="' +
                  (WZ && WZ.pool === p.name ? "true" : "false") +
                  '" class="owner-opt' +
                  (WZ && WZ.pool === p.name ? " on" : "") +
                  '" data-dropval="' +
                  esc(p.name) +
                  '" tabindex="-1">' +
                  '<span class="owner-meta"><b class="mono">' +
                  esc(p.name) +
                  "</b></span>" +
                  '<span class="owner-check">' +
                  ic("check") +
                  "</span></div>"
              )
              .join("")
          ) +
          "</div>"
        : "") +
      "</div>";
  }
  view(
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("plus") +
      t("w_new") +
      "</h2></div>" +
      '<div class="card-c"><div class="steps">' +
      steps +
      "</div></div>" +
      body +
      '<div class="card-f" style="justify-content:space-between">' +
      '<button class="btn btn-ghost" id="w-back"' +
      (s === 1 && !nodeHasIncus() ? " disabled" : "") +
      ">" +
      ic("arrow-left") +
      t("w_back") +
      "</button>" +
      (s < 3
        ? '<button class="btn btn-default" id="w-next">' + t("w_next") + ic("chevron-right") + "</button>"
        : '<button class="btn btn-default" id="w-go">' + ic("check") + t("w_go") + "</button>") +
      "</div></div>"
  );
  if (s === 1) {
    document.getElementById("w-back")?.addEventListener("click", () => {
      if (!WZ || !nodeHasIncus()) return;
      saveStep1Form();
      KIND = "pick";
      KIND_PICK = "vm";
      paintWizard();
    });
    document.getElementById("w-next")?.addEventListener("click", () => {
      if (!WZ) return;
      const n = input("w-name").value.trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(n)) {
        toast(t("w_bad_name"), t("msg_invalid_name"), false);
        return;
      }
      WZ.name = n;
      WZ.description = input("w-desc").value;
      WZ.expiresAt = input("w-expires").value;
      // Owner required: blocks step 2 until an account is chosen.
      const wz = WZ;
      if (!wz.owner || !wz.users.some((u) => u.id === wz.owner)) {
        toast(t("w_owner"), t("w_owner_required"), false);
        return;
      }
      WZ.step = 2;
      paintWizard();
    });
    bindDropMenu("w-owner-menu", (v) => {
      if (!WZ) return;
      WZ.owner = v;
      const lbl = document.querySelector('#w-owner-menu [data-droplabel]') as HTMLElement | null;
      if (lbl) lbl.innerHTML = ownerBtnLabel();
      document.querySelectorAll("#w-owner-menu .owner-opt").forEach((o) => {
        const on = o.getAttribute("data-dropval") === v;
        o.classList.toggle("on", !!on);
        o.setAttribute("aria-selected", on ? "true" : "false");
      });
      const qr = document.getElementById("w-quota-row");
      const qi = document.getElementById("w-quota") as HTMLInputElement | null;
      const hasOwner = !!WZ.owner;
      if (qr) qr.classList.toggle("off", !hasOwner);
      if (qi) qi.disabled = !hasOwner;
      document.querySelectorAll('[data-stepfor="w-quota"]').forEach((b) => {
        (b as HTMLButtonElement).disabled = !hasOwner;
      });
    });
    document.getElementById("w-quota")?.addEventListener("input", (e) => {
      const el = e.target as HTMLInputElement;
      const clean = el.value.replace(/[^0-9]/g, "").slice(0, 3);
      if (clean !== el.value) el.value = clean;
      if (WZ) WZ.quota = clean;
    });
    bindStepper("w-quota", 0, 100);
  }
  if (s === 2) {
    bindSlider("w-cpu", (v) => {
      if (WZ) WZ.cpu = v;
    });
    bindSlider("w-mem", (v) => {
      if (WZ) WZ.mem = v;
    });
    bindSlider("w-disk", (v) => {
      if (WZ) WZ.disk = v;
    });
    document.getElementById("w-back")?.addEventListener("click", () => {
      if (!WZ) return;
      WZ.step = 1;
      paintWizard();
    });
    document.getElementById("w-next")?.addEventListener("click", () => {
      if (!WZ) return;
      WZ.step = 3;
      paintWizard();
    });
    bindDropMenu("w-pool-menu", (v) => {
      if (WZ) WZ.pool = v;
      document.querySelectorAll("#w-pool-menu .owner-opt").forEach((o) => {
        const on = o.getAttribute("data-dropval") === v;
        o.classList.toggle("on", !!on);
        o.setAttribute("aria-selected", on ? "true" : "false");
      });
      const lbl = document.querySelector('#w-pool-menu [data-droplabel]') as HTMLElement | null;
      if (lbl) lbl.textContent = v;
    });
    document.getElementById("w-delegate")?.addEventListener("change", (e) => {
      if (!WZ) return;
      WZ.delegate = (e.target as HTMLInputElement).checked;
      if (WZ.delegate && !WZ.owner) {
        WZ.delegate = false;
        (e.target as HTMLInputElement).checked = false;
        toast(t("w_delegate"), t("w_delegate_need_owner"), false);
      }
    });
  }
  if (s === 3) {
    document.querySelectorAll("[data-m]").forEach((b) => {
      b.addEventListener("click", () => {
        if (!WZ) return;
        saveSoftwareForm();
        WZ.method = b.getAttribute("data-m") === "cloud" ? "cloud" : "iso";
        paintWizard();
        if (WZ.method === "cloud") checkCloudBase();
      });
    });
    const cloudIn = (id: string): HTMLInputElement | null => document.getElementById(id) as HTMLInputElement | null;
    bindDropMenu("w-distro-menu", (v) => {
        if (!WZ) return;
        saveSoftwareForm();
        WZ.distro = v;
        document.querySelectorAll("#w-distro-menu .owner-opt").forEach((o) => {
          const on = o.getAttribute("data-dropval") === v;
          o.classList.toggle("on", !!on);
          o.setAttribute("aria-selected", on ? "true" : "false");
        });
        const lbl = document.querySelector('#w-distro-menu [data-droplabel]') as HTMLElement | null;
        if (lbl) lbl.innerHTML = distroBtnLabel(v);
        checkCloudBase();
      });
    cloudIn("w-hostname")?.addEventListener("input", (e) => {
      if (WZ) WZ.hostname = (e.target as HTMLInputElement).value;
    });
    cloudIn("w-username")?.addEventListener("input", (e) => {
      if (WZ) WZ.username = (e.target as HTMLInputElement).value;
    });
    cloudIn("w-password")?.addEventListener("input", (e) => {
      if (WZ) WZ.password = (e.target as HTMLInputElement).value;
    });
    cloudIn("w-password2")?.addEventListener("input", (e) => {
      if (WZ) WZ.password2 = (e.target as HTMLInputElement).value;
    });
    document.getElementById("w-sshkeys")?.addEventListener("input", (e) => {
      if (WZ) WZ.sshKeys = (e.target as HTMLTextAreaElement).value;
    });
    document.getElementById("w-sudo")?.addEventListener("change", (e) => {
      if (WZ) WZ.sudo = (e.target as HTMLInputElement).checked;
    });
    bindDropMenu("w-ckeys-menu", (v) => {
      const lbl = document.querySelector('#w-ckeys-menu [data-droplabel]') as HTMLElement | null;
      const opt = document.querySelector('#w-ckeys-menu [data-dropval="' + v.replace(/"/g, "") + '"]') as HTMLElement | null;
      if (lbl && opt) {
        lbl.innerHTML = "";
        const clone = opt.cloneNode(true) as HTMLElement;
        clone.querySelector(".owner-check")?.remove();
        lbl.appendChild(clone);
      }
      const btn = document.querySelector('#w-ckeys-menu [data-dropbtn]') as HTMLElement | null;
      if (btn) btn.dataset.value = v;
      document.querySelectorAll("#w-ckeys-menu .owner-opt").forEach((o) => {
        const on = o.getAttribute("data-dropval") === v;
        o.classList.toggle("on", !!on);
        o.setAttribute("aria-selected", on ? "true" : "false");
      });
    });
    document.getElementById("w-ckeys-load")?.addEventListener("click", async () => {
      const acc = (document.querySelector('#w-ckeys-menu [data-dropbtn]') as HTMLElement | null)?.dataset.value ?? "";
      if (!acc) {
        toast(t("w_keys_account"), t("w_keys_account_d"), false);
        return;
      }
      try {
        const j = (await api("/api/users/" + encodeURIComponent(acc) + "/ssh-keys")) as { keys: Array<{ key?: string; key_type?: string; key_b64?: string }> };
        const keys = (j.keys || [])
          .map((k) => String(k.key ?? (k.key_type && k.key_b64 ? k.key_type + " " + k.key_b64 : "")))
          .filter(Boolean);
        const ta = document.getElementById("w-sshkeys") as HTMLTextAreaElement | null;
        if (WZ) WZ.sshKeys = keys.join("\n");
        if (ta) ta.value = WZ?.sshKeys ?? "";
        toast(tr("w_keys_loaded", { n: String(keys.length) }));
      } catch (e) {
        toast(t("msg_err"), e instanceof Error ? e.message : String(e), false);
      }
    });
    document.getElementById("w-cfetch")?.addEventListener("click", async () => {
      if (!WZ) return;
      try {
        const j = (await api("/api/cloud-images/fetch", { method: "POST", body: JSON.stringify({ distro: WZ.distro }) })) as { job?: string; cached?: boolean };
        if (j.cached) {
          // Already on disk: the backend just rescanned the pool.
          toast(t("w_base_ready"));
          await checkCloudBase();
        } else if (j.job) {
          pollCloudBase(j.job);
          toast(t("w_base_fetching"));
        }
      } catch (e) {
        toast(t("w_base_fail"), e instanceof Error ? e.message : String(e), false);
      }
    });
    if (WZ && WZ.method === "cloud") checkCloudBase();
    document.getElementById("w-rescan")?.addEventListener("click", () => {
      saveSoftwareForm();
      fetchISOs().then((l) => {
        if (!WZ) return;
        WZ.isos = l;
        if (l.length && !WZ.iso) WZ.iso = l[0].path;
        paintWizard();
        toast(l.length + " " + t("w_iso_found"));
      });
    });
    document.getElementById("w-back")?.addEventListener("click", () => {
      if (!WZ) return;
      saveSoftwareForm();
      WZ.step = 2;
      paintWizard();
    });
    document.getElementById("w-go")?.addEventListener("click", () => {
      if (!WZ) return;
      saveSoftwareForm();
      // Belt and braces: step 1 already requires an account.
      if (!WZ.owner) {
        toast(t("w_owner"), t("w_owner_required"), false);
        return;
      }
      if (WZ.delegate && WZ.owner) {
        doCreate();
        return;
      }
      if (WZ.method === "cloud") {
        const err = validateCloudStep(WZ);
        if (err) {
          toast(t("w_bad_cloud"), err, false);
          return;
        }
        if (!WZ.cloudOk) {
          toast(t("w_base_missing"), t("w_base_missing_d"), false);
          return;
        }
        doCreate();
        return;
      }
      const manEl = document.getElementById("w-iso-man") as HTMLInputElement | null;
      const man = (manEl?.value ?? WZ.isoManual ?? "").trim();
      WZ.isoManual = man;
      if (man) WZ.iso = man;
      if (!WZ.iso) {
        toast(t("w_need_iso"), t("w_need_iso_d"), false);
        return;
      }
      doCreate();
    });
    bindDropMenu("w-iso-menu", (v) => {
      if (!WZ) return;
      WZ.iso = v;
      // The manual path always wins when filled (cleared on selection).
      const man = document.getElementById("w-iso-man") as HTMLInputElement | null;
      if (man) {
        man.value = "";
        WZ.isoManual = "";
      }
      document.querySelectorAll("#w-iso-menu .owner-opt").forEach((o) => {
        const on = o.getAttribute("data-dropval") === WZ?.iso;
        o.classList.toggle("on", !!on);
        o.setAttribute("aria-selected", on ? "true" : "false");
      });
      const lbl = document.querySelector('#w-iso-menu [data-droplabel]') as HTMLElement | null;
      if (lbl && WZ) lbl.innerHTML = isoBtnLabel(WZ.iso, WZ.isos);
    });
  }
}

/** Kind chooser (first step) or the container form, in the same wizard card. */
function paintKindOrCt(): void {
  if (!WZ) return;
  const users = WZ.users;
  const opt = (k: "vm" | "ct", icon: string, title: string, sub: string): string =>
    '<button type="button" role="radio" aria-checked="' +
    (KIND_PICK === k ? "true" : "false") +
    '" tabindex="' +
    (KIND_PICK === k ? "0" : "-1") +
    '" class="owner-opt' +
    (KIND_PICK === k ? " on" : "") +
    '" data-kind="' +
    k +
    '">' +
    '<span class="tile" style="width:38px;height:38px">' +
    ic(icon) +
    '</span><span class="owner-meta"><b>' +
    esc(title) +
    "</b><small>" +
    esc(sub) +
    '</small></span><span class="owner-check">' +
    ic("check") +
    "</span></button>";
  const picking = KIND === "pick";
  const body = picking
    ? '<div class="card-c" style="display:grid;gap:12px"><span class="lbl" id="w-kind-l">' +
      t("ct_w_kind") +
      '</span><div class="kindpick" role="radiogroup" aria-labelledby="w-kind-l">' +
      opt("vm", "monitor", t("ct_w_kind_vm"), t("ct_w_kind_vm_d")) +
      opt("ct", "box", t("ct_w_kind_ct"), t("ct_w_kind_ct_d")) +
      "</div></div>"
    : ctWizardBody(CTW, users);
  view(
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic(picking ? "plus" : "box") +
      esc(picking ? t("w_new") : t("ct_w_title")) +
      "</h2>" +
      (picking ? "" : '<p class="card-d">' + esc(t("ct_w_sub")) + "</p>") +
      "</div>" +
      body +
      '<div class="card-f" style="justify-content:space-between">' +
      '<button class="btn btn-ghost" id="w-back"' +
      (picking ? " disabled" : "") +
      ">" +
      ic("arrow-left") +
      t("w_back") +
      "</button>" +
      (picking
        ? '<button class="btn btn-default" id="w-next">' + t("w_next") + ic("chevron-right") + "</button>"
        : '<button class="btn btn-default" id="ct-w-go">' + ic("check") + t("ct_w_go") + "</button>") +
      "</div></div>"
  );
  if (picking) {
    const radios = Array.from(document.querySelectorAll<HTMLElement>("[data-kind]"));
    const pick = (k: "vm" | "ct", focus: boolean) => {
      KIND_PICK = k;
      radios.forEach((r) => {
        const on = r.getAttribute("data-kind") === k;
        r.classList.toggle("on", on);
        r.setAttribute("aria-checked", on ? "true" : "false");
        r.tabIndex = on ? 0 : -1;
        if (on && focus) r.focus();
      });
    };
    radios.forEach((r) => {
      r.addEventListener("click", () => pick(r.getAttribute("data-kind") === "ct" ? "ct" : "vm", false));
      r.addEventListener("dblclick", () => nextFromPick());
      r.addEventListener("keydown", (e) => {
        const k = (e as KeyboardEvent).key;
        if (k === "ArrowRight" || k === "ArrowDown" || k === "ArrowLeft" || k === "ArrowUp") {
          e.preventDefault();
          pick(KIND_PICK === "vm" ? "ct" : "vm", true);
        }
      });
    });
    document.getElementById("w-next")?.addEventListener("click", nextFromPick);
    return;
  }
  document.getElementById("w-back")?.addEventListener("click", () => {
    saveCtForm(CTW);
    KIND = "pick";
    KIND_PICK = "ct";
    paintWizard();
  });
  bindCtWizard(CTW, users, () => void createCt(CTW));
}

function nextFromPick(): void {
  KIND = KIND_PICK;
  paintWizard();
  if (KIND === "ct" && CTW.images === null) void loadCtImages();
}

/** Curated image catalog (admin route, best-effort). */
async function loadCtImages(): Promise<void> {
  try {
    const j = (await api("/api/containers/images")) as { images?: CtImage[] };
    const imgs = (j.images || []).filter((i) => i && typeof i.id === "string" && i.id);
    CTW.images = imgs;
    CTW.imagesErr = "";
    if (!CTW.image && imgs.length) CTW.image = imgs[0].id;
  } catch (e) {
    CTW.images = [];
    CTW.imagesErr = e instanceof Error ? e.message : String(e);
  }
  if (KIND !== "ct" || !wzAlive()) return;
  saveCtForm(CTW);
  paintWizard();
}

/** Saves the step-1 text fields before any re-render (async fetch). */
function saveStep1Form(): void {
  // Container form / kind chooser displayed: the VM fields are not in the DOM
  // (reading them would blank the VM name typed before switching path).
  if (KIND === "ct") {
    saveCtForm(CTW);
    return;
  }
  if (KIND !== "vm") return;
  if (!WZ || WZ.step !== 1) return;
  const g = (id: string): string => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
  WZ.name = g("w-name");
  WZ.description = g("w-desc");
  WZ.expiresAt = g("w-expires");
  WZ.quota = g("w-quota");
}

/** Saves the software fields before any re-render (method/distro toggle, async fetch). */
function saveSoftwareForm(): void {
  if (KIND !== "vm") return;
  if (!WZ || WZ.step !== 3) return;
  const g = (id: string): string => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
  WZ.hostname = g("w-hostname");
  WZ.username = g("w-username");
  WZ.password = g("w-password");
  WZ.password2 = g("w-password2");
  WZ.sshKeys = (document.getElementById("w-sshkeys") as HTMLTextAreaElement | null)?.value ?? WZ.sshKeys;
  WZ.isoManual = g("w-iso-man");
  const sudo = document.getElementById("w-sudo") as HTMLInputElement | null;
  if (sudo) WZ.sudo = sudo.checked;
}

const CLOUD_DISTROS = ["debian-13", "ubuntu-24.04"];
const CLOUD_RESERVED = ["root", "admin", "administrator", "toor", "debian", "ubuntu"];

/** Effective hostname (typed or lowercase display). */
function cloudHostname(): string {
  if (!WZ) return "";
  return (WZ.hostname.trim() || WZ.name.trim().toLowerCase()).trim();
}

/** Wizard-side cloud validation (backend mirror): null when OK, else a message. */
function validateCloudStep(wz: WizardState): string | null {
  if (!CLOUD_DISTROS.includes(wz.distro)) return t("w_bad_distro");
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(cloudHostname())) return t("w_bad_hostname");
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(wz.username.trim()) || CLOUD_RESERVED.includes(wz.username.trim())) {
    return t("w_bad_username");
  }
  const keys = wz.sshKeys.split("\n").map((l) => l.trim()).filter(Boolean);
  const pw = wz.password || "";
  if (!keys.length && !pw) return t("w_bad_keys");
  if (pw) {
    if (pw !== (wz.password2 || "")) return t("w_bad_passmatch");
    if (pw.length > 72) return t("w_bad_pass");
  }
  return null;
}

/** Base image state: updates the row + fetch button (no re-render). */
async function checkCloudBase(): Promise<void> {
  const line = document.getElementById("w-cbase");
  const btn = document.getElementById("w-cfetch") as HTMLButtonElement | null;
  if (!WZ || !line) return;
  const distro = WZ.distro;
  line.textContent = t("msg_load");
  if (btn) btn.style.display = "none";
  try {
    const j = (await api("/api/cloud-images")) as {
      pool?: string;
      images?: Array<{ id: string; label: string; present: boolean }>;
    };
    if (!WZ || WZ.distro !== distro) return;
    const img = (j.images || []).find((i) => i.id === distro);
    WZ.cloudOk = !!img?.present;
    WZ.cloudPool = img?.present ? String(j.pool ?? "") : "";
    line.textContent = img?.present
      ? t("w_base_ready") + " (" + (img.label || distro) + (WZ.cloudPool ? " · " + WZ.cloudPool : "") + ")"
      : t("w_base_missing_d");
    if (btn) btn.style.display = img?.present ? "none" : "";
  } catch (e) {
    if (!WZ || WZ.distro !== distro) return;
    WZ.cloudOk = false;
    line.textContent = t("msg_err") + " : " + (e instanceof Error ? e.message : String(e));
  }
}

/** Polls an image download's progress until present (no re-render). */
async function pollCloudBase(jobId: string): Promise<void> {
  const line = document.getElementById("w-cbase");
  const btn = document.getElementById("w-cfetch") as HTMLButtonElement | null;
  if (btn) btn.style.display = "none";
  for (let i = 0; i < 400; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    if (!WZ || !document.getElementById("w-cbase")) return;
    try {
      const j = (await api("/api/cloud-images")) as {
        images?: Array<{ id: string; present: boolean }>;
        downloads?: Array<{ id: string; received: number; total: number; done: boolean; ok: boolean; error: string }>;
      };
      const img = (j.images || []).find((x) => x.id === WZ?.distro);
      if (img?.present) {
        if (WZ) {
          WZ.cloudOk = true;
        }
        await checkCloudBase();
        return;
      }
      const dl = (j.downloads || []).find((x) => x.id === jobId);
      if (line) {
        line.textContent = dl
          ? t("w_base_fetching") + (dl.total > 0 ? " " + Math.round((100 * dl.received) / dl.total) + " %" : "…") +
            (dl.done && !dl.ok ? " - " + dl.error : "")
          : t("w_base_fetching") + "…";
      }
      if (dl?.done) {
        if (!dl.ok) {
          // Definitive failure (e.g. Permission denied on write): show
          // the error as-is instead of looping back on "missing".
          if (WZ) WZ.cloudOk = false;
          if (line) line.textContent = t("w_base_fail") + (dl.error ? " : " + dl.error : "");
          if (btn) btn.style.display = "";
          return;
        }
        await checkCloudBase();
        return;
      }
    } catch {
      /* retry */
    }
  }
}

function shortIsoName(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}

/** Stable avatar color per email (HSL hue derived from a simple hash). */
function avatarColor(email: string): string {
  let h = 0;
  for (let i = 0; i < email.length; i++) h = (h * 31 + email.charCodeAt(i)) >>> 0;
  return "hsl(" + (h % 360) + " 55% 45%)";
}

/** Account avatar badge: photo when set, initial otherwise. */
function ownerFace(u: { id: string; email: string; avatar?: string }): string {
  if (u.avatar) {
    return '<span class="owner-av"><img src="/api/avatar/' + esc(u.id) + '" alt="" loading="lazy"></span>';
  }
  const label = u.email || "?";
  const initial = (label.match(/[A-Za-z0-9]/) || ["?"])[0].toUpperCase();
  return '<span class="owner-av" style="--av:' + avatarColor(label) + '">' + esc(initial) + "</span>";
}

/** Account display name (profile, fallback = email). */
function ownerName(u: { email: string; first_name?: string; last_name?: string }): string {
  const full = ((u.first_name ?? "") + " " + (u.last_name ?? "")).trim();
  return full || u.email;
}

/** Selector button label (chosen account or placeholder). */
function ownerBtnLabel(): string {
  const u = WZ?.users.find((x) => x.id === WZ?.owner);
  if (!u) {
    return '<span class="owner-meta"><b style="color:var(--faint)">' + esc(t("w_owner_pick")) + "</b></span>";
  }
  return ownerFace(u) + '<span class="owner-meta"><b>' + esc(ownerName(u)) + "</b><small>" + esc(u.email) + "</small></span>";
}

/** One account-selector option (accessible custom dropdown). */
function ownerMenuOpt(u: { id: string; email: string; first_name?: string; last_name?: string; avatar?: string }, on: boolean): string {
  return (
    '<div role="option" aria-selected="' +
    (on ? "true" : "false") +
    '" class="owner-opt' +
    (on ? " on" : "") +
    '" data-dropval="' +
    esc(u.id) +
    '" tabindex="-1">' +
    ownerFace(u) +
    '<span class="owner-meta"><b>' +
    esc(ownerName(u)) +
    "</b><small>" +
    esc(u.email) +
    "</small></span>" +
    '<span class="owner-check">' +
    ic("check") +
    "</span></div>"
  );
}

/** ISO option (dropdown): distro logo + name + version + path + size. */
function isoOpt(f: IsoFile, on: boolean): string {
  const d = f.distro;
  return (
    '<div role="option" aria-selected="' +
    (on ? "true" : "false") +
    '" class="owner-opt' +
    (on ? " on" : "") +
    '" data-dropval="' +
    esc(f.path) +
    '" tabindex="-1">' +
    brandTile(d?.slug ?? null, 38) +
    '<span class="owner-meta"><b class="mono">' +
    esc(shortIsoName(f.path)) +
    "</b><small style=\"overflow:hidden;text-overflow:ellipsis;white-space:nowrap\">" +
    esc(d?.label ?? t("iso_unknown")) +
    " · " +
    esc(f.path) +
    "</small></span>" +
    '<span class="badge">' +
    fmtB(f.size) +
    "</span>" +
    '<span class="owner-check">' +
    ic("check") +
    "</span></div>"
  );
}

/** Compact distro label (dropdown button). */
function distroBtnLabel(distro: string): string {
  const deb = distro !== "ubuntu-24.04";
  return (
    brandTile(deb ? "debian" : "ubuntu", 30) +
    '<span class="owner-meta"><b>' +
    esc(deb ? "Debian 13" : "Ubuntu 24.04 LTS") +
    "</b></span>"
  );
}

/** Compact label of the selected ISO (dropdown button). */
function isoBtnLabel(path: string, isos: IsoFile[]): string {
  const f = isos.find((x) => x.path === path);
  if (!f) return esc(path || t("w_iso"));
  const d = f.distro;
  return (
    brandTile(d?.slug ?? null, 30) +
    '<span class="owner-meta"><b class="mono">' +
    esc(shortIsoName(f.path)) +
    "</b><small>" +
    esc(d?.label ?? "") +
    " · " +
    esc(fmtB(f.size)) +
    "</small></span>"
  );
}

function sliderRow(id: string, lbl: string, icon: string, min: number, max: number, step: number, val: number, unit: string): string {
  return (
    '<div class="sliderow"><span style="display:flex;align-items:center;gap:8px;color:var(--mut);font-size:13px">' +
    ic(icon) +
    lbl +
    '</span><input type="range" id="' +
    id +
    '" min="' +
    min +
    '" max="' +
    max +
    '" step="' +
    step +
    '" value="' +
    val +
    '"><output id="' +
    id +
    '-o">' +
    val +
    unit +
    "</output></div>"
  );
}

function bindStepper(id: string, min: number, max: number): void {
  const el = document.getElementById(id) as HTMLInputElement | null;
  if (!el) return;
  document.querySelectorAll('[data-stepfor="' + id + '"]').forEach((b) => {
    b.addEventListener("click", () => {
      if (el.disabled) return;
      const raw = el.value.trim();
      const cur = raw === "" ? min : Number(raw);
      const next = Math.min(max, Math.max(min, (Number.isFinite(cur) ? cur : min) + Number(b.getAttribute("data-step"))));
      el.value = String(next);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
  });
  el.addEventListener("change", () => {
    if (el.value.trim() === "") return;
    el.value = String(Math.min(max, Math.max(min, Number(el.value) || 0)));
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function bindSlider(id: string, set: (v: number) => void): void {
  const el = document.getElementById(id) as HTMLInputElement | null;
  if (!el) return;
  const unit = id === "w-cpu" ? "" : id === "w-mem" ? " " + memU().g : " " + memU().disk;
  el.addEventListener("input", () => {
    const o = document.getElementById(id + "-o");
    if (o) o.textContent = el.value + unit;
    set(Number(el.value));
  });
}

async function doCreate(): Promise<void> {
  if (!WZ) return;
  const btn = document.getElementById("w-go") as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = t("w_creating");
  }
  try {
    // Owner always defined (required from step 1): the quota applies.
    const quotaRaw = WZ.quota.trim();
    const quota = quotaRaw === "" ? undefined : Number(quotaRaw);
    if (quota !== undefined && (!Number.isInteger(quota) || quota < 0 || quota > 100)) {
      toast(t("w_quota"), t("w_quota_hint"), false);
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = ic("check") + t("w_go");
      }
      return;
    }
    const j = (await api("/api/vms", {
      method: "POST",
      body: JSON.stringify(
        WZ.delegate && WZ.owner
          ? {
            name: WZ.name,
            pending: true,
            diskSize: String(WZ.disk) + "G",
            memory: String(WZ.mem) + "G",
            cpu: WZ.cpu,
            pool: WZ.pool || undefined,
            owner: WZ.owner,
            backupQuota: quota,
            description: WZ.description.trim() || undefined,
            expiresAt: WZ.expiresAt || undefined,
          }
          : WZ.method === "cloud"
          ? {
            name: WZ.name,
            method: "cloud",
            diskSize: String(WZ.disk) + "G",
            memory: String(WZ.mem) + "G",
            cpu: WZ.cpu,
            pool: WZ.pool || undefined,
            owner: WZ.owner || undefined,
            backupQuota: quota,
            description: WZ.description.trim() || undefined,
            expiresAt: WZ.expiresAt || undefined,
            cloud: {
              distro: WZ.distro,
              hostname: cloudHostname(),
              username: WZ.username.trim(),
              sshKeys: WZ.sshKeys.split("\n").map((l) => l.trim()).filter(Boolean),
              password: WZ.password || undefined,
              sudo: WZ.sudo,
            },
          }
          : {
            name: WZ.name,
            iso: WZ.iso,
            diskSize: String(WZ.disk) + "G",
            memory: String(WZ.mem) + "G",
            cpu: WZ.cpu,
            pool: WZ.pool || undefined,
            owner: WZ.owner || undefined,
            backupQuota: quota,
            description: WZ.description.trim() || undefined,
            expiresAt: WZ.expiresAt || undefined,
          }
      ),
    })) as { message: string; pending?: boolean; mailed?: boolean; setupUrl?: string };
    toast(j.message, j.pending && j.setupUrl ? j.setupUrl : "", j.pending ? j.mailed !== false : true);
    logA("create " + WZ.name);
    if (WZ) {
      WZ.password = "";
      WZ.password2 = "";
    }
    if (j.pending) {
      go("#/machines");
      return;
    }
    go("#/vm/" + encodeURIComponent(WZ.name));
  } catch (e) {
    toast(t("msg_create_fail"), e instanceof Error ? e.message : String(e), false);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = ic("check") + t("w_go");
    }
  }
}
