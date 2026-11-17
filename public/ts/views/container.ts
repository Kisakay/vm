import { ic, esc, input } from "../utils.js";
import { CT_CACHE, ROLE, setCtCache } from "../store.js";
import { api, fetchVMs } from "../api.js";
import { view, toast, logA, skelRows, expiryBadge, ctStateBadge, kindBadge, emptyLine, errLine, kv } from "../ui.js";
import { t, tr, fmtB, memU } from "../i18n/index.js";
import { localStamp } from "../format.js";
import { go, viewAlive } from "../nav.js";
import { onLiveVms } from "../live.js";
import { askCtAct, confirmDlg } from "../actions.js";
import { attachTerminal, type TermHandle } from "./serial.js";
import { ctActions, ctMemUse, usageLevel, fmtMiB, limitsBody, validName, normalizeContainer, type CtAction } from "../containers.js";
import type { Container, CtSnapshot } from "../types.js";

/**
 * Container (Incus / LXC) detail page: `#/ct/<name>`.
 * Header + actions, overview (info, live usage, limits editor), snapshots,
 * shell (xterm over /ws/ct-shell, same framing as the VM serial console),
 * admin management (description, expiry, owner, deletion).
 */

type CtTab = "overview" | "snapshots" | "shell" | "manage";

interface CtState {
  name: string;
  tab: CtTab;
  term: TermHandle | null;
}

let CT: CtState | null = null;
/** Last tab, kept across containers for the session (like the VM detail tab). */
let lastTab: CtTab = "overview";

const ACT_ICON: Record<CtAction, string> = { start: "play", stop: "power", restart: "rotate-ccw", freeze: "snowflake", unfreeze: "play", kill: "ban" };

/** Opens a container page directly on its Shell tab (⌘K palette). */
export function goCtShell(name: string): void {
  lastTab = "shell";
  go("#/ct/" + encodeURIComponent(name));
}

export function stopContainer(): void {
  try {
    CT?.term?.stop();
  } catch {
    /* already stopped */
  }
  CT = null;
}

export function isCtOpen(name: string): boolean {
  return CT !== null && CT.name === name && !!document.getElementById("ct-actions");
}

function ctByName(n: string): Container | undefined {
  return CT_CACHE.find((c) => c.name === n || c.id === n);
}

/** Replaces (or adds) one container in the cache from a detail/limits response. */
function upsert(raw: unknown): void {
  const c = normalizeContainer(raw);
  if (!c) return;
  const list = CT_CACHE.slice();
  const i = list.findIndex((x) => x.id === c.id || x.name === c.name);
  if (i === -1) list.push(c);
  else list[i] = { ...list[i], ...c, owner: c.owner === undefined ? list[i].owner : c.owner };
  setCtCache(list);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export async function vContainer(name: string): Promise<void> {
  stopContainer();
  view('<div><div class="skel" style="height:120px"></div><div class="skel" style="height:200px;margin-top:12px"></div></div>');
  const alive = viewAlive();
  try {
    await fetchVMs();
    if (!alive()) return;
    // Fresh detail (also resolves an Incus id typed in the URL).
    try {
      const j = (await api("/api/containers/" + encodeURIComponent(name))) as { container?: unknown };
      if (!alive()) return;
      if (j.container) upsert(j.container);
    } catch {
      /* the inventory entry is enough to render */
    }
    const c = ctByName(name);
    if (!c) {
      view(
        '<div class="card empty">' +
          esc(t("ct_404")) +
          ' <button class="btn btn-outline btn-sm" data-back>' +
          t("err_back") +
          "</button></div>"
      );
      document.querySelector("[data-back]")?.addEventListener("click", () => go("#/machines"));
      return;
    }
    const tab = lastTab === "manage" && ROLE !== "admin" ? "overview" : lastTab === "shell" && ROLE === "reader" ? "overview" : lastTab;
    CT = { name: c.name, tab, term: null };
    paintPage();
    onLiveVms(() => paintLive());
  } catch (e) {
    if (!alive()) return;
    view('<div class="card empty">' + t("msg_err") + " : " + esc(errMsg(e)) + "</div>");
  }
}

function headHtml(c: Container): string {
  return (
    '<div class="dhead"><div class="grow"><h2>' +
    ic("box") +
    '<span class="mono">' +
    esc(c.name) +
    "</span></h2>" +
    '<div style="margin-top:10px;display:flex;gap:7px;flex-wrap:wrap">' +
    kindBadge() +
    ctStateBadge(String(c.state)) +
    (c.os.label ? '<span class="badge">' + esc(c.os.label) + "</span>" : "") +
    expiryBadge(c.expiresAt) +
    "</div>" +
    (c.description ? '<p class="card-d" style="margin-top:8px;max-width:640px">' + esc(c.description) + "</p>" : "") +
    "</div>" +
    '<div class="dhead-actions"><button class="btn btn-default btn-sm needs-owner" data-ct-shell>' +
    ic("terminal") +
    t("ct_shell") +
    "</button></div></div>"
  );
}

function actionsHtml(c: Container): string {
  return ctActions(c.state)
    .map((a, i) => {
      const primary = i === 0 && (a === "start" || a === "unfreeze");
      const cls = a === "kill" ? "btn-destructive needs-admin" : primary ? "btn-default needs-owner" : "btn-outline needs-owner";
      return '<button class="btn ' + cls + ' btn-sm" data-cta="' + a + '">' + ic(ACT_ICON[a]) + esc(t("ct_act_" + a)) + "</button>";
    })
    .join("");
}

function tabBtn(id: CtTab, icon: string, label: string, cls = ""): string {
  const on = CT?.tab === id;
  return (
    '<button role="tab" id="ct-tab-' +
    id +
    '" aria-controls="ct-panel-' +
    id +
    '" aria-selected="' +
    (on ? "true" : "false") +
    '" tabindex="' +
    (on ? "0" : "-1") +
    '" class="' +
    (on ? "on" : "") +
    (cls ? " " + cls : "") +
    '" data-cttab="' +
    id +
    '">' +
    ic(icon) +
    esc(label) +
    "</button>"
  );
}

/** Live usage card body (repainted on every inventory push). */
function usageHtml(c: Container): string {
  const u = memU();
  const m = ctMemUse(c);
  const live = /^(running|frozen)$/.test(String(c.state));
  const memVal = live
    ? fmtMiB(m.usedMiB, u) + " / " + (m.limitMiB ? fmtMiB(m.limitMiB, u) : esc(t("ct_unlimited")))
    : m.limitMiB
      ? fmtMiB(m.limitMiB, u) + " <small>" + esc(t("ct_limit")) + "</small>"
      : esc(t("ct_unlimited"));
  const diskUsed = c.usage?.diskBytes || 0;
  const diskCap = (c.diskGiB || 0) * 1073741824;
  const diskPct = diskCap > 0 && diskUsed > 0 ? Math.min(100, Math.round((diskUsed / diskCap) * 100)) : null;
  const meter = (label: string, icon: string, val: string, pct: number | null): string =>
    '<div><div style="display:flex;justify-content:space-between;gap:10px;font-size:13px"><span style="color:var(--mut);display:flex;align-items:center;gap:7px">' +
    ic(icon) +
    esc(label) +
    "</span><b>" +
    val +
    "</b></div>" +
    (pct !== null
      ? '<div class="bar ' + usageLevel(pct) + '" role="meter" aria-label="' + esc(label) + '" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + pct + '"><i style="width:' + pct + '%"></i></div>'
      : "") +
    "</div>";
  return (
    '<div class="host-grid">' +
    meter("CPU", "cpu", c.cpu > 0 ? c.cpu + " " + esc(t("ct_cpu_unit")) : esc(t("ct_unlimited")), null) +
    meter(t("hv_mem"), "memory-stick", memVal, live ? m.pct : null) +
    meter(
      t("d_disk"),
      "hard-drive",
      (diskUsed ? fmtB(diskUsed) + " / " : "") + (c.diskGiB ? c.diskGiB + " " + u.g : esc(t("ct_disk_default"))),
      diskPct
    ) +
    meter(t("ct_procs"), "activity", live && c.usage ? String(c.usage.procs) : "—", null) +
    meter(t("hv_net"), "globe", c.usage ? "↓" + fmtB(c.usage.rxBytes) + " ↑" + fmtB(c.usage.txBytes) : "—", null) +
    "</div>"
  );
}

function infoHtml(c: Container): string {
  return (
    kv(t("ct_image"), esc(c.image || c.os.label || "—")) +
    kv(t("ct_ipv4"), c.ipv4.length ? c.ipv4.map((ip) => '<span class="mono">' + esc(ip) + "</span>").join("<br>") : "—") +
    (c.ipv6.length ? kv(t("ct_ipv6"), c.ipv6.map((ip) => '<span class="mono" style="overflow-wrap:anywhere">' + esc(ip) + "</span>").join("<br>")) : "") +
    kv(t("ct_created"), c.createdAt ? esc(localStamp(c.createdAt)) : "—") +
    (ROLE === "admin" ? kv(t("manage_owner"), c.owner ? '<span class="mono">' + esc(c.owner) + "</span>" : esc(t("ct_unassigned"))) : "") +
    kv(t("w_expires"), c.expiresAt ? esc(c.expiresAt) : "—") +
    kv(t("ct_incus_id"), '<span class="mono">' + esc(c.id) + "</span>")
  );
}

function paintPage(): void {
  if (!CT) return;
  const c = ctByName(CT.name);
  if (!c) return;
  const reader = ROLE === "reader";
  const admin = ROLE === "admin";
  document.getElementById("view-inner")!.innerHTML =
    '<button class="backlink" data-back>' +
    ic("arrow-left") +
    t("d_back") +
    "</button>" +
    '<div id="ct-top">' +
    headHtml(c) +
    "</div>" +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px" id="ct-actions">' +
    actionsHtml(c) +
    "</div>" +
    '<div class="subnav ct-tabs" role="tablist" aria-label="' +
    esc(c.name) +
    '" id="ct-tabs">' +
    tabBtn("overview", "eye", t("d_tab_overview")) +
    tabBtn("snapshots", "camera", t("d_snaps")) +
    (reader ? "" : tabBtn("shell", "terminal", t("ct_shell"))) +
    (admin ? tabBtn("manage", "settings", t("manage_title")) : "") +
    "</div>" +
    // Overview
    '<div role="tabpanel" id="ct-panel-overview" aria-labelledby="ct-tab-overview" class="d-grid"><div class="d-col">' +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("activity") +
    t("ct_usage") +
    ' <span class="card-hint">· ' +
    t("hv_live") +
    '</span></h2></div><div class="card-c" id="ct-usage">' +
    usageHtml(c) +
    "</div></div>" +
    (admin
      ? '<div class="card"><div class="card-h"><h2 class="card-t">' +
        ic("cpu") +
        t("ct_limits") +
        '</h2><p class="card-d">' +
        t("ct_limits_hint") +
        "</p></div>" +
        '<div class="card-c" style="display:grid;gap:4px">' +
        '<div class="cfg-field"><label for="ct-cpu">CPU</label><input id="ct-cpu" class="inp mono" type="number" min="1" max="64" inputmode="numeric" placeholder="' +
        esc(t("ct_unlimited")) +
        '" value="' +
        (c.cpu || "") +
        '"></div>' +
        '<div class="cfg-field"><label for="ct-mem">RAM</label><input id="ct-mem" class="inp mono" autocomplete="off" placeholder="2G" value="' +
        (c.memMiB ? (c.memMiB % 1024 === 0 ? c.memMiB / 1024 + "G" : c.memMiB + "M") : "") +
        '"></div>' +
        '<div class="cfg-field"><label for="ct-disk">' +
        t("d_disk") +
        ' <small>(' +
        memU().g +
        ')</small></label><input id="ct-disk" class="inp mono" autocomplete="off" inputmode="decimal" placeholder="10" value="' +
        (c.diskGiB || "") +
        '" aria-describedby="ct-disk-hint"></div>' +
        '<p class="card-d" id="ct-disk-hint" style="margin:0">' +
        t("ct_disk_grow") +
        "</p>" +
        '<div style="margin-top:8px"><button class="btn btn-outline btn-sm" id="ct-lim-go">' +
        ic("check") +
        t("d_apply") +
        "</button></div></div></div>"
      : "") +
    "</div><div class=\"d-col\">" +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("info") +
    t("ct_info") +
    '</h2></div><div class="card-c" id="ct-info">' +
    infoHtml(c) +
    "</div></div></div></div>" +
    // Snapshots
    '<div role="tabpanel" id="ct-panel-snapshots" aria-labelledby="ct-tab-snapshots">' +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("camera") +
    t("d_snaps") +
    '</h2><p class="card-d">' +
    t("ct_snap_hint") +
    "</p></div>" +
    '<div class="card-c"><div class="needs-owner" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px">' +
    '<input id="ct-snap-name" class="inp mono" maxlength="63" autocomplete="off" aria-label="' +
    esc(t("d_snap_name")) +
    '" placeholder="' +
    t("d_snap_name") +
    '" style="flex:1;min-width:120px">' +
    '<button class="btn btn-outline btn-sm" id="ct-snap-go">' +
    ic("camera") +
    t("d_snap_create") +
    "</button></div>" +
    '<div id="ct-snap-list" aria-live="polite">' +
    skelRows(2, 36) +
    "</div></div></div></div>" +
    // Shell
    (reader
      ? ""
      : '<div role="tabpanel" id="ct-panel-shell" aria-labelledby="ct-tab-shell">' +
        '<div class="card"><div class="card-h"><div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap"><h2 class="card-t">' +
        ic("terminal") +
        t("ct_shell") +
        '</h2><span class="badge" id="ct-shell-st" role="status">' +
        t("serial_connecting") +
        '</span><span style="flex:1"></span><button class="btn btn-outline btn-sm" id="ct-shell-re">' +
        ic("refresh-cw") +
        t("ct_shell_reconnect") +
        '</button></div><p class="card-d">' +
        t("ct_shell_hint") +
        '</p></div><div class="card-c" style="padding:12px"><div id="ct-term" class="ct-term"></div></div></div></div>') +
    // Manage (admin)
    (admin
      ? '<div role="tabpanel" id="ct-panel-manage" aria-labelledby="ct-tab-manage">' +
        '<div class="card"><div class="card-h"><h2 class="card-t">' +
        ic("settings") +
        t("manage_title") +
        '</h2><p class="card-d">' +
        t("ct_manage_hint") +
        "</p></div>" +
        '<div class="card-c">' +
        '<div class="cfg-field"><label for="ct-desc">' +
        t("manage_desc") +
        '</label><div style="display:flex;gap:8px"><input id="ct-desc" class="inp" maxlength="280" value="' +
        esc(c.description || "") +
        '" style="flex:1;min-width:0"></div></div>' +
        '<div class="cfg-field"><label for="ct-exp">' +
        t("w_expires") +
        '</label><div style="display:flex;gap:8px"><input id="ct-exp" class="inp mono" type="date" value="' +
        esc(c.expiresAt || "") +
        '" style="flex:1;min-width:0"></div></div>' +
        '<div style="margin:6px 0 10px"><button class="btn btn-outline btn-sm" id="ct-meta-go">' +
        ic("check") +
        t("manage_apply") +
        "</button></div>" +
        '<div class="cfg-field"><label for="ct-owner">' +
        t("manage_owner") +
        '</label><div style="display:flex;gap:8px"><select id="ct-owner" class="inp" style="flex:1;min-width:0"><option value="">' +
        esc(t("ct_unassigned")) +
        "</option>" +
        (c.owner ? '<option value="' + esc(c.owner) + '" selected>' + esc(c.owner) + "</option>" : "") +
        '</select><button class="btn btn-outline btn-sm" id="ct-owner-go">' +
        t("manage_apply") +
        "</button></div></div>" +
        '<div class="dangerzone"><button class="btn btn-destructive btn-sm" id="ct-del">' +
        ic("trash-2") +
        t("ct_delete") +
        "</button></div></div></div></div>"
      : "");
  bindPage(c);
  applyTab();
  void refreshSnapshots();
  if (admin) void loadOwners(c);
}

function bindHead(c: Container): void {
  document.querySelector("[data-ct-shell]")?.addEventListener("click", () => setTab("shell"));
  document.querySelectorAll("#ct-actions [data-cta]").forEach((b) => {
    b.addEventListener("click", () => void askCtAct(c.name, (b.getAttribute("data-cta") || "start") as CtAction));
  });
}

function bindPage(c: Container): void {
  document.querySelector("[data-back]")?.addEventListener("click", () => go("#/machines"));
  bindHead(c);
  const tabs = Array.from(document.querySelectorAll<HTMLElement>("#ct-tabs [data-cttab]"));
  tabs.forEach((b, i) => {
    b.addEventListener("click", () => setTab((b.getAttribute("data-cttab") || "overview") as CtTab));
    // WAI-ARIA tabs: arrows move between tabs, Home/End jump.
    b.addEventListener("keydown", (e) => {
      const k = (e as KeyboardEvent).key;
      let n = -1;
      if (k === "ArrowRight") n = (i + 1) % tabs.length;
      else if (k === "ArrowLeft") n = (i - 1 + tabs.length) % tabs.length;
      else if (k === "Home") n = 0;
      else if (k === "End") n = tabs.length - 1;
      if (n < 0) return;
      e.preventDefault();
      setTab((tabs[n].getAttribute("data-cttab") || "overview") as CtTab);
      tabs[n].focus();
    });
  });
  document.getElementById("ct-lim-go")?.addEventListener("click", () => void applyLimits(c.name));
  document.getElementById("ct-snap-go")?.addEventListener("click", () => void createSnapshot());
  document.getElementById("ct-snap-name")?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") void createSnapshot();
  });
  document.getElementById("ct-shell-re")?.addEventListener("click", () => connectShell(true));
  document.getElementById("ct-meta-go")?.addEventListener("click", () => {
    const exp = input("ct-exp").value;
    void managePut(c.name, "meta", { description: input("ct-desc").value.trim(), expiresAt: exp });
  });
  document.getElementById("ct-owner-go")?.addEventListener("click", () => {
    const v = (document.getElementById("ct-owner") as HTMLSelectElement | null)?.value ?? "";
    void managePut(c.name, "owner", { owner: v === "" ? null : v });
  });
  document.getElementById("ct-del")?.addEventListener("click", () => void deleteCt(c.name));
}

function setTab(tab: CtTab): void {
  if (!CT) return;
  CT.tab = tab;
  lastTab = tab;
  applyTab();
}

function applyTab(): void {
  if (!CT) return;
  // Hidden tab (reader: no shell, non-admin: no manage) → overview.
  if (!document.getElementById("ct-panel-" + CT.tab)) CT.tab = "overview";
  const cur = CT.tab;
  document.querySelectorAll<HTMLElement>("#ct-tabs [data-cttab]").forEach((b) => {
    const on = b.getAttribute("data-cttab") === cur;
    b.classList.toggle("on", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
    b.tabIndex = on ? 0 : -1;
  });
  for (const id of ["overview", "snapshots", "shell", "manage"] as const) {
    const p = document.getElementById("ct-panel-" + id);
    if (p) p.hidden = id !== cur;
  }
  if (cur === "shell") connectShell(false);
}

/** Opens the shell once (kept while the page stays open), or forces a fresh one. */
function connectShell(force: boolean): void {
  if (!CT) return;
  if (CT.term && !force) return;
  CT.term?.stop();
  CT.term = null;
  const el = document.getElementById("ct-term");
  if (!el) return;
  el.innerHTML = "";
  const name = CT.name;
  const setSt = (txt: string, ok: boolean | null) => {
    const b = document.getElementById("ct-shell-st");
    if (!b) return;
    b.textContent = txt;
    b.classList.toggle("badge-ok", ok === true);
  };
  setSt(t("serial_connecting"), null);
  CT.term = attachTerminal(
    el,
    async () => {
      const j = (await api("/api/containers/" + encodeURIComponent(name) + "/shell-ticket", { method: "POST" })) as { path?: string };
      if (!j.path) throw new Error(t("ct_shell_noticket"));
      return { path: j.path };
    },
    (st, msg) => {
      if (st === "open") {
        setSt(t("ct_shell_open"), true);
        logA("shell → " + name);
      } else if (st === "closed") setSt(t("serial_closed"), false);
      else {
        setSt(t("ct_shell_fail"), false);
        toast(t("ct_shell_fail"), msg || "", false);
      }
    }
  );
}

/** Live push: header, actions, usage and info repainted; forms and the shell untouched. */
export function paintLive(): void {
  if (!CT) return;
  const c = ctByName(CT.name);
  const top = document.getElementById("ct-top");
  if (!top) return;
  if (!c) {
    // Deleted elsewhere (or ownership removed): back to the list.
    stopContainer();
    toast(t("ct_404"), "", false);
    go("#/machines");
    return;
  }
  const focusedAct = (document.activeElement as HTMLElement | null)?.closest?.("#ct-actions [data-cta]")?.getAttribute("data-cta") ?? null;
  top.innerHTML = headHtml(c);
  const acts = document.getElementById("ct-actions");
  if (acts) acts.innerHTML = actionsHtml(c);
  bindHead(c);
  // Keep keyboard focus on the action bar when it is rebuilt under the user.
  if (focusedAct !== null) (document.querySelector('#ct-actions [data-cta="' + focusedAct + '"]') as HTMLElement | null ?? document.querySelector("#ct-actions [data-cta]") as HTMLElement | null)?.focus();
  const u = document.getElementById("ct-usage");
  if (u) u.innerHTML = usageHtml(c);
  const inf = document.getElementById("ct-info");
  if (inf) inf.innerHTML = infoHtml(c);
}

async function applyLimits(name: string): Promise<void> {
  const c = ctByName(name);
  if (!c) return;
  const r = limitsBody(c, { cpu: input("ct-cpu").value, memory: input("ct-mem").value, disk: input("ct-disk").value });
  if (!r.ok) {
    if (r.error === "nothing") toast(t("ct_lim_nothing"));
    else toast(t("ct_limits"), t("ct_lim_err_" + r.error), false);
    return;
  }
  const btn = document.getElementById("ct-lim-go") as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  try {
    const j = (await api("/api/containers/" + encodeURIComponent(name) + "/limits", { method: "PUT", body: JSON.stringify(r.body) })) as { container?: unknown };
    if (j.container) upsert(j.container);
    toast(t("ct_lim_ok"), Object.entries(r.body).map(([k, v]) => k + " " + v).join(" · "));
    logA("ct limits " + name + " → " + JSON.stringify(r.body));
    try {
      await fetchVMs();
    } catch {
      /* the live push will follow */
    }
    const nc = ctByName(name);
    if (nc && CT?.name === name) {
      paintLive();
      input("ct-cpu").value = nc.cpu ? String(nc.cpu) : "";
      input("ct-mem").value = nc.memMiB ? (nc.memMiB % 1024 === 0 ? nc.memMiB / 1024 + "G" : nc.memMiB + "M") : "";
      input("ct-disk").value = nc.diskGiB ? String(nc.diskGiB) : "";
    }
  } catch (e) {
    toast(t("ct_limits"), errMsg(e), false);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function refreshSnapshots(): Promise<void> {
  const box = document.getElementById("ct-snap-list");
  if (!box || !CT) return;
  const name = CT.name;
  try {
    const j = (await api("/api/containers/" + encodeURIComponent(name) + "/snapshots")) as { snapshots?: CtSnapshot[] };
    if (CT?.name !== name || !document.getElementById("ct-snap-list")) return;
    const list = (j.snapshots || []).filter((s) => s && typeof s.name === "string");
    box.innerHTML = list.length
      ? list
          .map(
            (s) =>
              '<div class="snaprow" style="flex-wrap:wrap"><span class="mono" style="font-weight:600;overflow-wrap:anywhere">' +
              esc(s.name) +
              "</span>" +
              (s.stateful ? '<span class="badge">' + esc(t("ct_snap_stateful")) + "</span>" : "") +
              '<span style="color:var(--faint);font-size:12px">' +
              esc(localStamp(s.createdAt)) +
              '</span><span style="flex:1"></span>' +
              '<button class="btn btn-ghost btn-sm btn-icon needs-owner" data-ctrestore="' +
              esc(s.name) +
              '" title="' +
              esc(t("ct_snap_restore")) +
              '" aria-label="' +
              esc(t("ct_snap_restore") + " · " + s.name) +
              '">' +
              ic("rotate-ccw") +
              '</button><button class="btn btn-ghost btn-sm btn-icon needs-owner" data-ctsnapdel="' +
              esc(s.name) +
              '" title="' +
              esc(t("d_snapdel_t")) +
              '" aria-label="' +
              esc(t("d_snapdel_t") + " · " + s.name) +
              '">' +
              ic("trash-2") +
              "</button></div>"
          )
          .join("")
      : emptyLine("camera", t("d_no_snap"));
    box.querySelectorAll("[data-ctrestore]").forEach((b) => {
      b.addEventListener("click", () => void restoreSnapshot(b.getAttribute("data-ctrestore") || ""));
    });
    box.querySelectorAll("[data-ctsnapdel]").forEach((b) => {
      b.addEventListener("click", () => void delSnapshot(b.getAttribute("data-ctsnapdel") || ""));
    });
  } catch (e) {
    if (document.getElementById("ct-snap-list")) box.innerHTML = errLine(t("d_snap_na") + " : " + errMsg(e));
  }
}

async function createSnapshot(): Promise<void> {
  if (!CT) return;
  const n = input("ct-snap-name").value.trim();
  if (!validName(n)) {
    toast(t("w_bad_name"), t("msg_invalid_name"), false);
    return;
  }
  const name = CT.name;
  const btn = document.getElementById("ct-snap-go") as HTMLButtonElement | null;
  if (btn) btn.disabled = true;
  try {
    await api("/api/containers/" + encodeURIComponent(name) + "/snapshots", { method: "POST", body: JSON.stringify({ name: n }) });
    toast(t("ct_snap_ok"), name + "@" + n);
    logA("ct snapshot " + name + "@" + n);
    const el = document.getElementById("ct-snap-name") as HTMLInputElement | null;
    if (el) el.value = "";
    void refreshSnapshots();
  } catch (e) {
    toast(t("msg_snap_fail"), errMsg(e), false);
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function restoreSnapshot(snap: string): Promise<void> {
  if (!CT) return;
  const name = CT.name;
  if (!(await confirmDlg({ icon: "rotate-ccw", title: t("ct_snap_restore_t"), name: name + " → " + snap, desc: t("ct_snap_restore_d"), confirm: t("ct_snap_restore"), danger: true }))) return;
  try {
    await api("/api/containers/" + encodeURIComponent(name) + "/snapshots/" + encodeURIComponent(snap) + "/restore", { method: "POST" });
    toast(t("ct_snap_restored"), name + "@" + snap);
    logA("ct restore " + name + "@" + snap);
    try {
      await fetchVMs();
    } catch {
      /* live push */
    }
    paintLive();
    void refreshSnapshots();
  } catch (e) {
    toast(t("msg_revert_fail"), errMsg(e), false);
  }
}

async function delSnapshot(snap: string): Promise<void> {
  if (!CT) return;
  const name = CT.name;
  if (!(await confirmDlg({ icon: "trash-2", title: t("d_del_snap_q"), name: name + "@" + snap, desc: t("ct_snap_del_d"), confirm: t("del_go"), danger: true }))) return;
  try {
    await api("/api/containers/" + encodeURIComponent(name) + "/snapshots/" + encodeURIComponent(snap), { method: "DELETE" });
    toast(t("ct_snap_deleted"), name + "@" + snap);
    logA("ct snapshot " + name + "@" + snap + " ✕");
    void refreshSnapshots();
  } catch (e) {
    toast(t("msg_snapdel_fail"), errMsg(e), false);
  }
}

/** Assignable accounts for the owner selector (best-effort, admin only). */
async function loadOwners(c: Container): Promise<void> {
  try {
    const j = (await api("/api/users")) as { users?: Array<{ id: string; email: string; first_name?: string; last_name?: string }> };
    const sel = document.getElementById("ct-owner") as HTMLSelectElement | null;
    if (!sel || CT?.name !== c.name) return;
    const cur = (c.owner || "").toLowerCase();
    const users = (j.users || []).filter((u) => u && u.id && u.email);
    sel.innerHTML =
      '<option value="">' +
      esc(t("ct_unassigned")) +
      "</option>" +
      users
        .map((u) => {
          const full = ((u.first_name || "") + " " + (u.last_name || "")).trim();
          const on = u.email.toLowerCase() === cur || u.id === c.owner;
          return '<option value="' + esc(u.id) + '"' + (on ? " selected" : "") + ">" + esc(full ? full + " · " + u.email : u.email) + "</option>";
        })
        .join("");
  } catch {
    /* keep the minimal selector */
  }
}

async function managePut(name: string, path: "meta" | "owner", body: unknown): Promise<void> {
  try {
    await api("/api/containers/" + encodeURIComponent(name) + "/" + path, { method: "PUT", body: JSON.stringify(body) });
    toast(t("manage_title"), t("ct_saved"));
    logA("ct manage " + name + " → " + path);
    await fetchVMs();
    if (CT?.name === name) paintLive();
  } catch (e) {
    toast(t("manage_title"), errMsg(e), false);
    logA("ct manage " + name + " : " + errMsg(e), false);
  }
}

async function deleteCt(name: string): Promise<void> {
  const ok = await confirmDlg({
    icon: "trash-2",
    title: t("ct_delete"),
    name,
    desc: t("ct_delete_d"),
    confirm: t("del_go"),
    danger: true,
    typed: name,
  });
  if (!ok) return;
  try {
    await api("/api/containers/" + encodeURIComponent(name), { method: "DELETE" });
    toast(tr("ct_deleted", { name }));
    logA("ct delete " + name);
    stopContainer();
    try {
      await fetchVMs();
    } catch {
      /* the list refetches */
    }
    go("#/machines");
  } catch (e) {
    toast(t("msg_del_fail") + " " + name, errMsg(e), false);
    logA("ct delete " + name + " : " + errMsg(e), false);
  }
}
