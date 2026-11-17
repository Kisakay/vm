import { ic, esc } from "../utils.js";
import { api, fetchVMs } from "../api.js";
import { toast, logA, skelRows, errLine } from "../ui.js";
import { t, tr, memU } from "../i18n/index.js";
import { go } from "../nav.js";
import { dropMenuHTML, bindDropMenu } from "../dropmenu.js";
import { brandTile } from "./isos.js";
import { validName, sshKeyLines, imageTakesKeys } from "../containers.js";
import type { CtImage } from "../types.js";

/**
 * Container creation form (wizard path "Container (LXC)"): a single step,
 * containers need no installer. POST /api/containers.
 */

interface CtUser {
  id: string;
  email: string;
  first_name?: string;
  last_name?: string;
}

export interface CtWizard {
  name: string;
  image: string;
  cpu: number;
  /** GiB. */
  mem: number;
  /** GiB. */
  disk: number;
  owner: string;
  description: string;
  expiresAt: string;
  sshKeys: string;
  images: CtImage[] | null;
  imagesErr: string;
  busy: boolean;
}

export function newCtWizard(): CtWizard {
  return { name: "", image: "", cpu: 2, mem: 1, disk: 10, owner: "", description: "", expiresAt: "", sshKeys: "", images: null, imagesErr: "", busy: false };
}

/** Distro slug of a catalog image (`debian/13` → `debian`) for the brand tile. */
export function imageSlug(img: Pick<CtImage, "id" | "os">): string {
  const base = String(img.id || "").split("/")[0].toLowerCase();
  if (base) return base;
  return typeof img.os === "string" ? img.os.toLowerCase() : "";
}

function imgOpt(img: CtImage, on: boolean): string {
  return (
    '<div role="option" aria-selected="' +
    (on ? "true" : "false") +
    '" class="owner-opt' +
    (on ? " on" : "") +
    '" data-dropval="' +
    esc(img.id) +
    '" tabindex="-1">' +
    brandTile(imageSlug(img), 30) +
    '<span class="owner-meta"><b>' +
    esc(img.label || img.id) +
    '</b><small class="mono">' +
    esc(img.id) +
    "</small></span>" +
    '<span class="owner-check">' +
    ic("check") +
    "</span></div>"
  );
}

function imgBtnLabel(w: CtWizard): string {
  const img = (w.images || []).find((i) => i.id === w.image);
  if (!img) return '<span class="owner-meta"><b style="color:var(--faint)">' + esc(t("ct_w_image_pick")) + "</b></span>";
  return brandTile(imageSlug(img), 30) + '<span class="owner-meta"><b>' + esc(img.label || img.id) + '</b><small class="mono">' + esc(img.id) + "</small></span>";
}

function userLabel(u: CtUser): string {
  const full = ((u.first_name || "") + " " + (u.last_name || "")).trim();
  return full ? full + " · " + u.email : u.email;
}

function slider(id: string, lbl: string, icon: string, min: number, max: number, val: number, unit: string): string {
  return (
    '<div class="sliderow"><label for="' +
    id +
    '" style="display:flex;align-items:center;gap:8px;color:var(--mut);font-size:13px">' +
    ic(icon) +
    esc(lbl) +
    '</label><input type="range" id="' +
    id +
    '" min="' +
    min +
    '" max="' +
    max +
    '" step="1" value="' +
    val +
    '"><output id="' +
    id +
    '-o" for="' +
    id +
    '">' +
    val +
    unit +
    "</output></div>"
  );
}

/** Body of the container form (inside the wizard card). */
export function ctWizardBody(w: CtWizard, users: CtUser[]): string {
  const u = memU();
  const images =
    w.images === null
      ? skelRows(1, 40)
      : w.imagesErr
        ? errLine(t("ct_w_images_fail") + " : " + w.imagesErr)
        : w.images.length
          ? dropMenuHTML("ct-w-image", imgBtnLabel(w), w.images.map((i) => imgOpt(i, i.id === w.image)).join(""), w.images.length > 6 ? t("w_iso_search") : undefined)
          : '<p class="card-d">' + esc(t("ct_w_images_none")) + "</p>";
  const owner = users.length
    ? '<select id="ct-w-owner" class="inp"><option value="">' +
      esc(t("ct_unassigned")) +
      "</option>" +
      users.map((x) => '<option value="' + esc(x.id) + '"' + (x.id === w.owner ? " selected" : "") + ">" + esc(userLabel(x)) + "</option>").join("") +
      "</select>"
    : '<p class="card-d">' + t("w_owner_nousers") + ' <a href="#/users">' + t("w_owner_create") + "</a></p>";
  return (
    '<div class="card-c" style="display:grid;gap:14px">' +
    '<div><label class="lbl" for="ct-w-name">' +
    t("w_name") +
    '</label><input id="ct-w-name" class="inp mono" maxlength="63" autocomplete="off" pattern="[a-zA-Z0-9._-]+" placeholder="web-ct" aria-describedby="ct-w-name-h" value="' +
    esc(w.name) +
    '"><p class="card-d" id="ct-w-name-h">' +
    t("w_name_hint") +
    "</p></div>" +
    '<div><span class="lbl" id="ct-w-image-l">' +
    t("ct_image") +
    "</span>" +
    images +
    "</div>" +
    '<div style="display:grid;gap:6px">' +
    slider("ct-w-cpu", t("w_cpu"), "cpu", 1, 16, w.cpu, "") +
    slider("ct-w-mem", t("w_ram"), "memory-stick", 1, 64, w.mem, " " + u.g) +
    slider("ct-w-disk", t("w_disk"), "hard-drive", 1, 200, w.disk, " " + u.g) +
    '<div class="hint">' +
    ic("info") +
    "<span>" +
    esc(t("ct_w_ceiling")) +
    "</span></div></div>" +
    '<div><label class="lbl" for="ct-w-owner">' +
    t("w_owner") +
    "</label>" +
    owner +
    "</div>" +
    '<div><label class="lbl" for="ct-w-desc">' +
    t("w_desc") +
    '</label><input id="ct-w-desc" class="inp" maxlength="280" placeholder="' +
    t("w_desc_ph") +
    '" value="' +
    esc(w.description) +
    '"></div>' +
    '<div><label class="lbl" for="ct-w-exp">' +
    t("w_expires") +
    '</label><input id="ct-w-exp" class="inp mono" type="date" value="' +
    esc(w.expiresAt) +
    '"><p class="card-d">' +
    t("ct_w_expires_hint") +
    "</p></div>" +
    '<div><label class="lbl" for="ct-w-keys">' +
    t("ct_w_keys") +
    '</label><textarea id="ct-w-keys" class="inp mono" rows="3" spellcheck="false" autocomplete="off" placeholder="' +
    t("w_sshkeys_ph") +
    '" aria-describedby="ct-w-keys-h">' +
    esc(w.sshKeys) +
    '</textarea><div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap">' +
    '<button type="button" class="btn btn-outline btn-sm" id="ct-w-keys-load">' +
    ic("key-round") +
    t("ct_w_keys_owner") +
    '</button><p class="card-d" id="ct-w-keys-h" style="margin:0">' +
    t("ct_w_keys_hint") +
    "</p></div></div>" +
    '<div class="hint" id="ct-w-keys-off" hidden>' +
    ic("info") +
    "<span>" +
    esc(t("ct_w_keys_nocloud")) +
    "</span></div>" +
    '<div class="recap" id="ct-w-recap">' +
    recapHtml(w, users) +
    "</div></div>"
  );
}

function recapHtml(w: CtWizard, users: CtUser[]): string {
  const img = (w.images || []).find((i) => i.id === w.image);
  const own = users.find((x) => x.id === w.owner);
  const keys = imageTakesKeys(img) ? sshKeyLines(w.sshKeys).length : 0;
  return (
    '<div><b class="mono">' +
    esc(w.name || "—") +
    '</b> <span style="color:var(--faint)">· LXC · ' +
    w.cpu +
    " CPU · " +
    w.mem +
    " " +
    memU().g +
    " · " +
    w.disk +
    " " +
    memU().g +
    (own ? " · → " + esc(own.email) : "") +
    "</span></div>" +
    '<div class="mono" style="font-size:12px;color:var(--mut)">' +
    esc(img ? img.label || img.id : t("ct_w_image_pick")) +
    (keys ? " · " + keys + " " + esc(t("w_keys_n")) : "") +
    "</div>"
  );
}

function curImage(w: CtWizard): CtImage | undefined {
  return (w.images || []).find((i) => i.id === w.image);
}

/** SSH keys only for images with a cloud-init variant: field disabled + hint otherwise. */
function syncKeysField(w: CtWizard): void {
  const ok = imageTakesKeys(curImage(w));
  const ta = document.getElementById("ct-w-keys") as HTMLTextAreaElement | null;
  const btn = document.getElementById("ct-w-keys-load") as HTMLButtonElement | null;
  const off = document.getElementById("ct-w-keys-off");
  if (ta) ta.disabled = !ok;
  if (btn) btn.disabled = !ok;
  if (off) off.hidden = ok;
  ta?.setAttribute("aria-describedby", ok ? "ct-w-keys-h" : "ct-w-keys-h ct-w-keys-off");
}

/** Reads the form fields into the state (before any repaint). */
export function saveCtForm(w: CtWizard): void {
  const g = (id: string): string | null => (document.getElementById(id) as HTMLInputElement | null)?.value ?? null;
  const set = <K extends "name" | "description" | "expiresAt" | "sshKeys" | "owner">(k: K, id: string) => {
    const v = g(id);
    if (v !== null) w[k] = v;
  };
  set("name", "ct-w-name");
  set("description", "ct-w-desc");
  set("expiresAt", "ct-w-exp");
  set("sshKeys", "ct-w-keys");
  set("owner", "ct-w-owner");
}

/** Wires the form (called after every paint). */
export function bindCtWizard(w: CtWizard, users: CtUser[], onCreate: () => void): void {
  const recap = () => {
    saveCtForm(w);
    const r = document.getElementById("ct-w-recap");
    if (r) r.innerHTML = recapHtml(w, users);
  };
  const sl = (id: string, unit: string, setv: (v: number) => void) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    el?.addEventListener("input", () => {
      const o = document.getElementById(id + "-o");
      if (o) o.textContent = el.value + unit;
      setv(Number(el.value));
      recap();
    });
  };
  sl("ct-w-cpu", "", (v) => (w.cpu = v));
  sl("ct-w-mem", " " + memU().g, (v) => (w.mem = v));
  sl("ct-w-disk", " " + memU().g, (v) => (w.disk = v));
  for (const id of ["ct-w-name", "ct-w-keys", "ct-w-owner"]) document.getElementById(id)?.addEventListener("input", recap);
  document.getElementById("ct-w-owner")?.addEventListener("change", recap);
  // The image dropdown button is labelled by the field caption.
  document.querySelector("#ct-w-image [data-dropbtn]")?.setAttribute("aria-labelledby", "ct-w-image-l");
  bindDropMenu("ct-w-image", (v) => {
    w.image = v;
    const lbl = document.querySelector("#ct-w-image [data-droplabel]") as HTMLElement | null;
    if (lbl) lbl.innerHTML = imgBtnLabel(w);
    document.querySelectorAll("#ct-w-image .owner-opt").forEach((o) => {
      const on = o.getAttribute("data-dropval") === v;
      o.classList.toggle("on", on);
      o.setAttribute("aria-selected", on ? "true" : "false");
    });
    recap();
    syncKeysField(w);
  });
  syncKeysField(w);
  document.getElementById("ct-w-keys-load")?.addEventListener("click", async () => {
    saveCtForm(w);
    if (!w.owner) {
      toast(t("ct_w_keys_owner"), t("ct_w_keys_need_owner"), false);
      return;
    }
    try {
      const j = (await api("/api/users/" + encodeURIComponent(w.owner) + "/ssh-keys")) as { keys?: Array<{ key?: string; key_type?: string; key_b64?: string }> };
      const keys = (j.keys || []).map((k) => String(k.key ?? (k.key_type && k.key_b64 ? k.key_type + " " + k.key_b64 : ""))).filter(Boolean);
      const merged = Array.from(new Set([...sshKeyLines(w.sshKeys), ...keys]));
      w.sshKeys = merged.join("\n");
      const ta = document.getElementById("ct-w-keys") as HTMLTextAreaElement | null;
      if (ta) ta.value = w.sshKeys;
      recap();
      toast(tr("w_keys_loaded", { n: String(keys.length) }));
    } catch (e) {
      toast(t("msg_err"), e instanceof Error ? e.message : String(e), false);
    }
  });
  document.getElementById("ct-w-go")?.addEventListener("click", onCreate);
}

/** Validates then POSTs. Returns once the request settled. */
export async function createCt(w: CtWizard): Promise<void> {
  saveCtForm(w);
  const name = w.name.trim();
  if (!validName(name)) {
    toast(t("w_bad_name"), t("msg_invalid_name"), false);
    document.getElementById("ct-w-name")?.focus();
    return;
  }
  if (!w.image) {
    toast(t("ct_image"), t("ct_w_image_pick"), false);
    (document.querySelector("#ct-w-image [data-dropbtn]") as HTMLElement | null)?.focus();
    return;
  }
  if (w.busy) return;
  w.busy = true;
  const btn = document.getElementById("ct-w-go") as HTMLButtonElement | null;
  if (btn) {
    btn.disabled = true;
    btn.textContent = t("w_creating");
  }
  try {
    const keys = imageTakesKeys(curImage(w)) ? sshKeyLines(w.sshKeys) : [];
    const j = (await api("/api/containers", {
      method: "POST",
      body: JSON.stringify({
        name,
        image: w.image,
        cpu: w.cpu,
        memory: w.mem + "G",
        disk: w.disk + "G",
        owner: w.owner || undefined,
        description: w.description.trim() || undefined,
        expiresAt: w.expiresAt || undefined,
        sshKeys: keys.length ? keys : undefined,
      }),
    })) as { warnings?: unknown };
    toast(tr("ct_created_ok", { name }));
    // Non-fatal server notes (e.g. SSH keys ignored for an image without cloud-init).
    const warns = Array.isArray(j.warnings) ? j.warnings.filter((x): x is string => typeof x === "string" && !!x) : [];
    if (warns.length) toast(t("ct_created_warn"), warns.join(" · "), false);
    logA("container creation " + name);
    try {
      await fetchVMs();
    } catch {
      /* the detail page refetches */
    }
    go("#/ct/" + encodeURIComponent(name));
  } catch (e) {
    toast(t("msg_create_fail"), e instanceof Error ? e.message : String(e), false);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = ic("check") + t("ct_w_go");
    }
  } finally {
    w.busy = false;
  }
}
