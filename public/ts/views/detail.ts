import { ic, esc, input, osIcon } from "../utils.js";
import { VM_CACHE, ENV_INFO, DETAIL_MODE, DETAIL_TAB, setDetailMode, setDetailTab } from "../store.js";
import { api, fetchVMs } from "../api.js";
import { view, toast, logA, skelRows, expiryBadge, stateBadge, emptyLine, errLine } from "../ui.js";
import { t, fmtB, memU, dowShort, lang } from "../i18n/index.js";
import { cpuPercent, rateHtml, rateText, displayLabel } from "../format.js";
import { chartSVG } from "../charts.js";
import { statsConnect, type Disconnect } from "../stats.js";
import { go, viewAlive } from "../nav.js";
import { act, askAct, setCfg, openConsole, askDel, confirmDlg } from "../actions.js";
import type { StatsSample, Snapshot, TimedVal, HistPoint, Job, BackupInfo, SchedEntry } from "../types.js";

/** Binds the scope's declarative data-go links (without depending on the router). */
function bindLocalGo(root: ParentNode = document): void {
  root.querySelectorAll("[data-go]").forEach((el) => {
    el.addEventListener("click", () => go(el.getAttribute("data-go") || "#/dashboard"));
  });
}

interface DetailState {
  name: string;
  stop: Disconnect | null;
  prev: { t: number; cpu: number } | null;
  prevNet: { t: number; rx: number; tx: number; rd: number; wr: number } | null;
  /** After prefill: counters unknown, skip recompute on the 1st live tick. */
  prevNetRaw: boolean;
  h: { cpu: TimedVal[]; mem: TimedVal[]; rx: TimedVal[]; tx: TimedVal[]; rd: TimedVal[]; wr: TimedVal[] };
  range: string;
  winSec: number;
  vcpus: number;
  memMax: number;
}

let DETAIL: DetailState | null = null;

export function stopDetail(): void {
  if (DETAIL?.stop) {
    try {
      DETAIL.stop();
    } catch {
      /* already stopped */
    }
  }
  DETAIL = null;
}

export function isDetailOpen(name: string): boolean {
  return DETAIL !== null && DETAIL.name === name && !!document.getElementById("d-actions");
}

function vmByName(n: string) {
  return VM_CACHE.find((v) => v.name === n);
}

/** VM page: mode bar (widget/minimal) + sub-section menu (minimal). */
function modeBarHtml(): string {
  const tabBtn = (id: string, icon: string, label: string): string =>
    '<button data-dtab="' + id + '">' + ic(icon) + esc(label) + "</button>";
  return (
    '<div class="d-toolbar"><div class="seg" id="d-mode">' +
    '<button data-dmode="widget" title="' +
    esc(t("d_mode_widget")) +
    '">' +
    ic("layout-grid") +
    "<span>" +
    t("d_mode_widget") +
    "</span></button>" +
    '<button data-dmode="compact" title="' +
    esc(t("d_mode_compact")) +
    '">' +
    ic("list") +
    "<span>" +
    t("d_mode_compact") +
    "</span></button>" +
    "</div></div>" +
    '<div class="subnav" id="d-tabs" style="display:none">' +
    tabBtn("overview", "eye", t("d_tab_overview")) +
    tabBtn("system", "cpu", t("d_tab_system")) +
    tabBtn("protect", "shield-check", t("d_tab_protect")) +
    tabBtn("advanced", "zap", t("d_tab_advanced")) +
    "</div>"
  );
}

function bindDetailModes(): void {
  document.querySelectorAll("#d-mode button").forEach((b) => {
    b.addEventListener("click", () => {
      setDetailMode(b.getAttribute("data-dmode") === "compact" ? "compact" : "widget");
      applyDetailMode();
    });
  });
  document.querySelectorAll("#d-tabs button").forEach((b) => {
    b.addEventListener("click", () => {
      const v = b.getAttribute("data-dtab") || "overview";
      setDetailTab(v === "system" || v === "protect" || v === "advanced" ? (v as "system" | "protect" | "advanced") : "overview");
      applyDetailMode();
    });
  });
}

/** Applies the mode without re-render (same cards, simple filtering by section). */
export function applyDetailMode(): void {
  const compact = DETAIL_MODE === "compact";
  document
    .querySelectorAll("#d-mode button")
    .forEach((b) => b.classList.toggle("on", (b.getAttribute("data-dmode") || "") === DETAIL_MODE));
  const tabs = document.getElementById("d-tabs");
  if (tabs) tabs.style.display = compact ? "" : "none";
  document
    .querySelectorAll("#d-tabs button")
    .forEach((b) => b.classList.toggle("on", (b.getAttribute("data-dtab") || "") === DETAIL_TAB));
  document.getElementById("d-grid")?.classList.toggle("d-compact-grid", compact);
  document.querySelectorAll("section[data-dsec]").forEach((s) => {
    (s as HTMLElement).style.display = !compact || s.getAttribute("data-dsec") === DETAIL_TAB ? "" : "none";
  });
}

/** "SSH access via serial proxy" card (SSH user = VM uuid, stable).
 * Hidden when the proxy is not publicly exposed (serialSsh null). */
function sshCard(uuid: string): string {
  const ep = ENV_INFO.serialSsh;
  if (!ep) return "";
  const i = ep.lastIndexOf(":");
  const host = i === -1 ? ep : ep.slice(0, i);
  const port = i === -1 ? "22" : ep.slice(i + 1);
  const cmd = "ssh -p " + port + " " + uuid + "@" + host;
  return (
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("key-round") +
    t("d_access") +
    '</h2><p class="card-d">' +
    t("d_access_hint") +
    "</p></div>" +
    '<div class="card-c"><div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
    '<input id="d-ssh-cmd" class="inp mono" readonly value="' +
    esc(cmd) +
    '" style="flex:1;min-width:0">' +
    '<button class="btn btn-outline btn-sm" id="d-ssh-copy">' +
    t("d_copy") +
    "</button></div>" +
    '<div id="d-ssh-warn"></div>' +
    '<p class="card-d" style="margin-top:10px">' +
    t("d_access_key") +
    "</p></div></div>"
  );
}

async function copySshCmd(): Promise<void> {
  const el = document.getElementById("d-ssh-cmd") as HTMLInputElement | null;
  if (!el) return;
  try {
    await navigator.clipboard.writeText(el.value);
    toast(t("d_copied"));
  } catch (e) {
    toast(t("msg_err"), e instanceof Error ? e.message : String(e), false);
  }
}

function vmHead(name: string): string {
  const v = vmByName(name);
  if (!v) return "";
  const os = v.os || { family: "other", label: "?" };
  const gl = displayLabel(v.graphics);
  const g = gl ? '<span class="badge">' + esc(gl) + "</span>" : "";
  return (
    '<button class="backlink" data-back>' +
    ic("arrow-left") +
    t("d_back") +
    "</button>" +
    '<div class="dhead"><div class="grow"><h2>' +
    ic(osIcon(os.family)) +
    '<span class="mono">' +
    esc(v.name) +
    "</span></h2>" +
    '<div style="margin-top:10px;display:flex;gap:7px;flex-wrap:wrap">' +
    stateBadge(v.state) +
    '<span class="badge">' +
    esc(os.label) +
    "</span>" +
    expiryBadge(v.expiresAt) +
    g +
    "</div>" +
    (v.description ? '<p class="card-d" style="margin-top:8px;max-width:640px">' + esc(v.description) + "</p>" : "") +
    "</div>" +
    '<div class="dhead-actions"><button class="btn btn-default btn-sm needs-owner" data-console>' +
    ic("monitor") +
    t("d_console") +
    '</button><button class="btn btn-outline btn-sm needs-owner" data-serial>' +
    ic("terminal") +
    t("serial_open") +
    '</button><button class="btn btn-outline btn-sm needs-owner" data-reinstall>' +
    ic("refresh-cw") +
    t("reinstall") +
    "</button></div></div>" +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px" id="d-actions"></div>'
  );
}

export async function vDetail(name: string): Promise<void> {
  view('<div><div class="skel" style="height:120px"></div><div class="skel" style="height:200px;margin-top:12px"></div></div>');
  const alive = viewAlive();
  try {
    await fetchVMs();
    // Switched VM / page meanwhile: a late response must not repaint VM A
    // over VM B (nor open a stats socket nobody will ever close).
    if (!alive()) return;
    const v = vmByName(name);
    if (!v) {
      view(
        '<div class="card empty">' +
          t("err_vm_404") +
          ' <button class="btn btn-outline btn-sm" data-go="#/machines">' +
          t("err_back") +
          "</button></div>"
      );
      bindLocalGo();
      return;
    }
    DETAIL = { name, stop: null, prev: null, prevNet: null, prevNetRaw: false, h: { cpu: [], mem: [], rx: [], tx: [], rd: [], wr: [] }, range: "live", winSec: 900, vcpus: 1, memMax: 1 };
    paintDetail();
    loadHistory();
    DETAIL.stop = statsConnect(name, (d) => {
      if (DETAIL && DETAIL.name === name) ingestSample(d);
    });
  } catch (e) {
    if (!alive()) return;
    view('<div class="card empty">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</div>");
  }
}

function paintDetail(): void {
  if (!DETAIL) return;
  const v = vmByName(DETAIL.name);
  if (!v) return;
  const disks = v.disks.length
    ? v.disks
        .map(
          (d) =>
            '<tr><td class="mono">' +
            esc(d.target) +
            "</td><td>" +
            esc(d.device) +
            '</td><td class="mono" style="font-size:12px">' +
            esc(d.source) +
            "</td></tr>"
        )
        .join("")
    : '<tr><td colspan="3" style="color:var(--faint)">' + t("d_no_disk") + "</td></tr>";
  document.getElementById("view-inner")!.innerHTML =
    '<div id="d-top">' +
    vmHead(v.name) +
    "</div>" +
    '<div class="card d-metrics"><div class="card-h"><div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap"><h2 class="card-t">' +
    ic("activity") +
    t("d_metrics") +
    '</h2><span style="flex:1"></span><div class="seg" id="d-ranges">' +
    '<button data-range="live">Live</button><button data-range="1h">1h</button><button data-range="24h">24h</button><button data-range="7d">7d</button>' +
    "</div></div>" +
    "<p class=\"card-d\">" +
    t("d_sampling") +
    ' <span id="d-hist-hint" style="color:var(--faint)"></span></p></div>' +
    '<div class="card-c"><div class="charts">' +
    '<div class="chart"><div class="chead">' +
    ic("activity") +
    'CPU</div><div class="cval" id="d-cpu-v">–</div><div class="cbody" id="d-cpu-g"></div><div class="cfoot"></div></div>' +
    '<div class="chart"><div class="chead">' +
    ic("memory-stick") +
    t("hv_mem") +
    '</div><div class="cval" id="d-mem-v">–</div><div class="cbody" id="d-mem-g"></div><div class="cfoot"></div></div>' +
    '<div class="chart"><div class="chead">' +
    ic("globe") +
    t("hv_net") +
    '</div><div class="cval" id="d-net-v">–</div><div class="cbody" id="d-net-g"></div>' +
    '<div class="cfoot legend"><span><span class="dotk" style="background:#6ee7b7"></span>rx <b id="d-rx-v">–</b></span>' +
    '<span><span class="dotk" style="background:#7dd3fc"></span>tx <b id="d-tx-v">–</b></span></div></div>' +
    '<div class="chart"><div class="chead">' +
    ic("hard-drive") +
    t("d_disk") +
    '</div><div class="cval" id="d-disk-v">–</div><div class="cbody" id="d-disk-g"></div>' +
    '<div class="cfoot legend"><span><span class="dotk" style="background:#6ee7b7"></span>' +
    t("d_read") +
    ' <b id="d-rd-v">–</b></span>' +
    '<span><span class="dotk" style="background:#7dd3fc"></span>' +
    t("d_write") +
    ' <b id="d-wr-v">–</b></span></div></div>' +
    "</div></div></div>" +
    modeBarHtml() +
    '<div class="d-grid" id="d-grid"><div class="d-col">' +
    '<section data-dsec="system">' +
    '<div class="card needs-admin"><div class="card-h"><h2 class="card-t">' +
    ic("settings") +
    t("manage_title") +
    '</h2><p class="card-d">' +
    t("manage_hint") +
    "</p></div>" +
    '<div class="card-c">' +
    '<div class="cfg-field"><span>' +
    t("manage_name") +
    '</span><div style="display:flex;gap:8px"><input id="m-name" class="inp mono" value="' +
    esc(v.name) +
    '" style="flex:1;min-width:0"><button class="btn btn-outline btn-sm" id="m-name-go">' +
    t("manage_apply") +
    "</button></div></div>" +
    '<div class="cfg-field"><span>' +
    t("manage_desc") +
    '</span><div style="display:flex;gap:8px"><input id="m-desc" class="inp" value="' +
    esc(v.description || "") +
    '" style="flex:1;min-width:0"><button class="btn btn-outline btn-sm" id="m-desc-go">' +
    t("manage_apply") +
    "</button></div></div>" +
    '<div class="cfg-field"><span>' +
    t("manage_owner") +
    '</span><div style="display:flex;gap:8px"><input id="m-owner" class="inp mono" placeholder="' +
    t("manage_owner_ph") +
    '" value="' +
    esc(v.owner || "") +
    '" style="flex:1;min-width:0"><button class="btn btn-outline btn-sm" id="m-owner-go">' +
    t("manage_apply") +
    "</button></div></div>" +
    '<div class="cfg-field"><span>' +
    t("manage_disks") +
    '</span><div id="disk-list" style="display:grid;gap:8px">' +
    skelRows(1, 36) +
    "</div></div>" +
    '<div class="dangerzone"><button class="btn btn-destructive btn-sm" id="m-reinstall">' +
    ic("refresh-cw") +
    t("reinstall_force") +
    "</button></div>" +
    "</div></div>" +
    '</section><section data-dsec="protect">' +
    '<div class="card needs-admin"><div class="card-h"><h2 class="card-t">' +
    ic("camera") +
    t("d_snaps") +
    "</h2><p class=\"card-d\">" +
    t("d_snap_hint") +
    "</p></div>" +
    '<div class="card-c"><div class="needs-admin" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px">' +
    '<input id="snap-name" class="inp mono" placeholder="' +
    t("d_snap_name") +
    '" style="flex:1;min-width:120px">' +
    '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--mut)">' +
    '<input type="checkbox" class="chk" id="snap-disk" checked> ' +
    t("d_diskonly") +
    "</label>" +
    '<button class="btn btn-outline btn-sm" id="snap-go">' +
    ic("camera") +
    t("d_snap_create") +
    "</button></div>" +
    '<div id="snap-list">' +
    skelRows(2, 36) +
    "</div></div></div>" +
    '</section><section data-dsec="protect">' +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("database") +
    t("bk_title") +
    '</h2><p class="card-d">' +
    t("bk_hint") +
    "</p></div>" +
    '<div class="card-c"><div style="display:flex;gap:8px;margin-bottom:6px">'
    + '<button class="btn btn-outline btn-sm needs-owner" id="bk-go">' +
    ic("database") +
    t("bk_create") +
    "</button></div>" +
    '<div id="bk-list">' +
    skelRows(2, 36) +
    "</div></div></div>" +
    '</section><section data-dsec="protect">' +
    '<div class="card needs-admin"><div class="card-h"><h2 class="card-t">' +
    ic("calendar-clock") +
    t("sched_title") +
    '</h2><p class="card-d">' +
    t("sched_hint") +
    "</p></div>" +
    '<div class="card-c"><div id="sched-list">' + skelRows(1, 36) + '</div>'
    + '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px;align-items:end" class="needs-admin">'
    + '<label style="display:grid;gap:4px;font-size:12px;color:var(--mut)">' + t("sched_what")
    + '<select id="sched-action" class="inp mono" style="width:130px"><option value="start">' +
    t("start") +
    '</option><option value="shutdown">' +
    t("stop") +
    '</option><option value="reboot">' +
    t("reboot") +
    '</option><option value="snapshot">' +
    t("sched_snapshot") +
    '</option><option value="backup">' +
    t("sched_backup") +
    "</option></select></label>"
    + '<label style="display:grid;gap:4px;font-size:12px;color:var(--mut)">' + t("sched_when")
    + '<input id="sched-at" class="inp mono" type="time" value="03:00" style="width:110px"></label>'
    + '<label id="sched-keep-wrap" style="display:grid;gap:4px;font-size:12px;color:var(--mut)">' + t("sched_keep")
    + '<input id="sched-keep" class="inp mono" type="number" min="1" max="30" value="7" style="width:80px"></label>'
    + '<button class="btn btn-outline btn-sm" id="sched-add">' +
    ic("plus") +
    t("sched_add") +
    "</button></div>"
    + '<div id="sched-days" style="display:flex;gap:6px;margin-top:8px;flex-wrap:wrap" class="needs-admin"></div>'
    + "</div></div>" +
    '</section><section data-dsec="advanced">' +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("zap") +
    t("adv_title") +
    "</h2></div>" +
    '<div class="card-c" style="display:grid;gap:12px">'
    + '<div style="display:flex;gap:10px;flex-wrap:wrap"><button class="btn btn-outline btn-sm" id="d-xml">' +
    ic("download") +
    t("adv_xml") +
    '</button><button class="btn btn-outline btn-sm" id="d-volink">' +
    ic("monitor") +
    t("adv_volink") +
    "</button></div>"
    + '<div style="display:flex;gap:10px;flex-wrap:wrap" class="needs-admin">'
    + '<input id="d-migdest" class="inp mono" placeholder="qemu+ssh://user@host/system" style="flex:1;min-width:200px">'
    + '<button class="btn btn-outline btn-sm" id="d-mig">' +
    ic("rocket") +
    t("adv_migrate") +
    "</button></div>"
    + '<div id="d-migstat" style="font-size:12.5px;color:var(--mut)"></div>'
    + "</div></div>" +
    '</section></div><div class="d-col"><section data-dsec="overview">' +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("hard-drive") +
    t("d_storage") +
    "</h2></div>" +
    '<div class="card-c"><div style="overflow-x:auto"><table class="tbl"><tr><th>' +
    t("d_th_target") +
    "</th><th>" +
    t("d_th_type") +
    "</th><th>" +
    t("d_th_source") +
    "</th></tr>" +
    disks +
    "</table></div></div></div>" +
    "</section>" +
    '<section data-dsec="overview">' +
    sshCard(v.uuid) +
    "</section>" +
    '<section data-dsec="system">' +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("cpu") +
    t("d_cfg") +
    "</h2><p class=\"card-d\">" +
    t("d_cfg_hint") +
    "</p></div>" +
    '<div class="card-c" style="display:grid;gap:10px">' +
    '<div class="cfg-field"><span>CPU ' +
    ic("cpu") +
    '</span><input id="d-cpu" class="inp mono" type="number" min="1" max="64" value="' +
    v.cpu +
    '"></div>' +
    '<div class="cfg-field"><span>RAM ' +
    ic("memory-stick") +
    '</span><input id="d-mem" class="inp mono" value="' +
    Math.round(v.maxMemKiB / 1024) +
    'M"></div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap" class="needs-admin"><button class="btn btn-outline btn-sm" id="d-apply">' +
    ic("check") +
    t("d_apply") +
    '</button><button class="btn btn-ghost btn-sm needs-admin" id="d-autostart"></button></div>' +
    '<div class="dangerzone needs-admin"><button class="btn btn-destructive btn-sm" id="d-del">' +
    ic("trash-2") +
    t("d_del") +
    "</button></div>" +
    "</div></div>" +
    "</section></div></div>";
  paintDetailActions(v.name);
  bindDetailModes();
  applyDetailMode();
  document.querySelector("[data-back]")?.addEventListener("click", () => go("#/machines"));
  document.querySelector("[data-console]")?.addEventListener("click", () => openConsole(v.name));
  document.querySelector("[data-serial]")?.addEventListener("click", () => go("#/serial/" + encodeURIComponent(v.name)));
  document.querySelector("[data-reinstall]")?.addEventListener("click", () => {
    void reinstallVm(v.name);
  });
  document.getElementById("d-apply")?.addEventListener("click", () => {
    setCfg(v.name, Number(input("d-cpu").value), input("d-mem").value);
  });
  document.getElementById("m-name-go")?.addEventListener("click", () => {
    void managePut(v.name, "rename", { display: input("m-name").value.trim() });
  });
  document.getElementById("m-desc-go")?.addEventListener("click", () => {
    void managePut(v.name, "meta", { description: input("m-desc").value });
  });
  document.getElementById("m-owner-go")?.addEventListener("click", () => {
    const raw = input("m-owner").value.trim();
    void managePut(v.name, "owner", { owner: raw === "" ? null : raw });
  });
  document.getElementById("d-autostart")?.addEventListener("click", () => {
    act(v.name, v.autostart ? "noautostart" : "autostart");
  });
  const auto = document.getElementById("d-autostart");
  if (auto) auto.innerHTML = ic(v.autostart ? "check" : "x") + (v.autostart ? t("d_auto_on") : t("d_auto_off"));
  document.getElementById("d-del")?.addEventListener("click", () => askDel([v.name]));
  document.getElementById("snap-go")?.addEventListener("click", createSnapshot);
  document.querySelectorAll("[data-range]").forEach((b) => {
    if ((b.getAttribute("data-range") || "") === (DETAIL?.range || "live")) b.classList.add("on");
    b.addEventListener("click", () => setRange(b.getAttribute("data-range") || "live"));
  });
  document.getElementById("bk-go")?.addEventListener("click", createBackup);
  document.getElementById("sched-add")?.addEventListener("click", addSchedule);
  paintSchedDays();
  document.getElementById("d-xml")?.addEventListener("click", () => downloadXml(v.name));
  document.getElementById("d-ssh-copy")?.addEventListener("click", () => copySshCmd());
  // SSH proxy = account key: no registered key means no connection.
  // Warn (best-effort, silent for the API key).
  api("/api/auth/ssh-keys")
    .then((j) => {
      const keys = ((j as { keys?: unknown[] }).keys || []).length;
      const w = document.getElementById("d-ssh-warn");
      if (w && !keys) {
        w.innerHTML =
          '<div class="hint" style="margin-top:10px">' +
          ic("key-round") +
          "<span>" +
          t("d_ssh_nokey") +
          ' <a href="#/settings">' +
          t("d_ssh_keys_go") +
          "</a></span></div>";
      }
    })
    .catch(() => {});
  document.getElementById("d-volink")?.addEventListener("click", () => copyViewLink(v.name));
  document.getElementById("d-mig")?.addEventListener("click", startMigration);
  refreshSnapshots();
  refreshBackups();
  refreshSched();
  refreshDisks();
}

export function paintDetailHead(): void {
  if (!DETAIL) return;
  const v = vmByName(DETAIL.name);
  const top = document.getElementById("d-top");
  if (!v || !top || !document.getElementById("d-actions")) return;
  const tmp = document.createElement("div");
  tmp.innerHTML = vmHead(v.name);
  top.replaceWith(tmp.firstChild as HTMLElement);
  // replacing the header invalidates its listeners → rewire them
  document.querySelector("[data-back]")?.addEventListener("click", () => go("#/machines"));
  document.querySelector("[data-console]")?.addEventListener("click", () => openConsole(v.name));
  document.querySelector("[data-serial]")?.addEventListener("click", () => go("#/serial/" + encodeURIComponent(v.name)));
  document.querySelector("[data-reinstall]")?.addEventListener("click", () => {
    void reinstallVm(v.name);
  });
  paintDetailActions(v.name);
  const c = document.getElementById("d-cpu") as HTMLInputElement | null;
  const m = document.getElementById("d-mem") as HTMLInputElement | null;
  if (c) c.value = String(v.cpu);
  if (m) m.value = Math.round(v.maxMemKiB / 1024) + "M";
  const a = document.getElementById("d-autostart");
  if (a) a.innerHTML = ic(v.autostart ? "check" : "x") + (v.autostart ? t("d_auto_on") : t("d_auto_off"));
}

function paintDetailActions(name: string): void {
  const v = vmByName(name);
  const box = document.getElementById("d-actions");
  if (!v || !box) return;
  const running = /running/i.test(v.state);
  const paused = /paus/i.test(v.state);
  box.innerHTML = running
    ? '<button class="btn btn-outline btn-sm needs-owner" data-a="shutdown">' +
      ic("power") +
      t("stop") +
      '</button><button class="btn btn-outline btn-sm needs-owner" data-a="reboot">' +
      ic("rotate-ccw") +
      t("reboot") +
      '</button><button class="btn btn-outline btn-sm needs-owner" data-a="suspend">' +
      ic("moon") +
      t("suspend") +
      '</button><button class="btn btn-destructive btn-sm needs-admin" data-a="destroy">' +
      ic("ban") +
      t("force") +
      "</button>"
    : paused
      ? '<button class="btn btn-default btn-sm needs-owner" data-a="resume">' +
        ic("play") +
        t("resume") +
        "</button>"
      : '<button class="btn btn-default btn-sm needs-owner" data-a="start">' + ic("play") + t("start") + "</button>";
  box.querySelectorAll("[data-a]").forEach((b) => {
    b.addEventListener("click", () => askAct(name, b.getAttribute("data-a") || ""));
  });
}

async function refreshSnapshots(): Promise<void> {
  const box = document.getElementById("snap-list");
  if (!box || !DETAIL) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/snapshots")) as { snapshots: Snapshot[] };
    const list = j.snapshots || [];
    box.innerHTML = list.length
      ? list
          .map(
            (s) =>
              '<div class="snaprow"><span class="mono" style="font-weight:600">' +
              esc(s.name) +
              '</span><span class="badge">' +
              esc(s.state) +
              '</span><span style="color:var(--faint);font-size:12px">' +
              esc(s.created) +
              '</span><span style="flex:1"></span>' +
              '<button class="btn btn-ghost btn-sm" data-revert="' +
              esc(s.name) +
              '" title="' +
              t("d_revert_t") +
              '">' +
              ic("rotate-ccw") +
              '</button><button class="btn btn-ghost btn-sm" data-snapdel="' +
              esc(s.name) +
              '" title="' +
              t("d_snapdel_t") +
              '">' +
              ic("trash-2") +
              "</button></div>"
          )
          .join("")
      : emptyLine("camera", t("d_no_snap"));
    box.querySelectorAll("[data-revert]").forEach((b) => {
      b.addEventListener("click", () => revertSnapshot(b.getAttribute("data-revert") || ""));
    });
    box.querySelectorAll("[data-snapdel]").forEach((b) => {
      b.addEventListener("click", () => delSnapshot(b.getAttribute("data-snapdel") || ""));
    });
  } catch (e) {
    box.innerHTML = errLine(t("d_snap_na") + " : " + (e instanceof Error ? e.message : String(e)));
  }
}

async function createSnapshot(): Promise<void> {
  if (!DETAIL) return;
  const n = input("snap-name").value.trim();
  if (!/^[a-zA-Z0-9._-]+$/.test(n)) {
    toast(t("w_bad_name"), t("msg_invalid_name"), false);
    return;
  }
  const disk = document.getElementById("snap-disk") as HTMLInputElement | null;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/snapshots", {
      method: "POST",
      body: JSON.stringify({ name: n, diskOnly: disk ? disk.checked : true }),
    })) as { message: string };
    toast(j.message);
    logA("snapshot " + DETAIL.name + "@" + n);
    input("snap-name").value = "";
    refreshSnapshots();
  } catch (e) {
    toast(t("msg_snap_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function revertSnapshot(snap: string): Promise<void> {
  if (!DETAIL) return;
  const msg = t("d_revert_qd") + " " + t("d_revert_clean");
  if (!(await confirmDlg({ icon: "rotate-ccw", title: t("d_revert_t"), name: DETAIL.name + " → " + snap, desc: msg, confirm: t("d_revert_q") }))) return;
  const name = DETAIL.name;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/snapshots/" + encodeURIComponent(snap) + "/revert", {
      method: "POST",
    })) as { job: string; message: string };
    toast(t("d_revert_started"), t("bk_poll"));
    logA("revert " + name + "@" + snap);
    void pollJob(j.job, t("d_revert_t"), () => {
      refreshSnapshots();
      void fetchVMs().then(() => {
        if (DETAIL && DETAIL.name === name) paintDetailHead();
      });
    });
  } catch (e) {
    toast(t("msg_revert_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function delSnapshot(snap: string): Promise<void> {
  if (!DETAIL) return;
  if (!(await confirmDlg({ icon: "trash-2", title: t("d_del_snap_q"), name: DETAIL.name + "@" + snap, desc: t("d_snapdel_d"), confirm: t("del_go"), danger: true }))) return;
  if (!DETAIL) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/snapshots/" + encodeURIComponent(snap), {
      method: "DELETE",
    })) as { message: string };
    toast(j.message);
    logA("snapshot " + DETAIL.name + "@" + snap + " ✕");
    refreshSnapshots();
  } catch (e) {
    toast(t("msg_snapdel_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

function pushT(a: TimedVal[], t: number, v: number, winMs: number): void {
  // Central guard: a single NaN/undefined (sqlite NULL, missing field)
  // was enough to break the whole SVG render (cx="NaN"). Skip the point.
  if (!Number.isFinite(t) || !Number.isFinite(v)) return;
  a.push({ t, v });
  const cut = t - winMs - 60000;
  while (a.length > 2 && a[0].t < cut) a.shift();
  while (a.length > 600) a.shift();
}

/** Prefills from sqlite (persisted): graphs are full right at open. */
async function loadHistory(): Promise<void> {
  if (!DETAIL) return;
  const D = DETAIL;
  // Range clicked again meanwhile (Live → 24h → 1h…): only the latest request paints.
  const range = D.range;
  const hint = document.getElementById("d-hist-hint");
  const setHint = (txt: string) => {
    if (hint && (!DETAIL || DETAIL.name === D.name)) hint.textContent = txt;
  };
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(D.name) + "/history?range=" + D.range)) as { points: HistPoint[] };
    if (DETAIL !== D || D.range !== range) return;
    const pts = j.points || [];
    const winMs = D.winSec * 1000;
    D.h = { cpu: [], mem: [], rx: [], tx: [], rd: [], wr: [] };
    for (const p of pts) {
      pushT(D.h.cpu, p.t, p.cpu, winMs);
      pushT(D.h.mem, p.t, p.mem, winMs);
      pushT(D.h.rx, p.t, p.rx, winMs);
      pushT(D.h.tx, p.t, p.tx, winMs);
      pushT(D.h.rd, p.t, p.rd, winMs);
      pushT(D.h.wr, p.t, p.wr, winMs);
      D.vcpus = p.vcpus || D.vcpus;
      if (p.mem > 0) D.memMax = Math.max(D.memMax, p.mem);
    }
    if (pts.length) {
      const last = pts[pts.length - 1];
      D.prevNet = { t: last.t, rx: 0, tx: 0, rd: 0, wr: 0 };
      D.prevNetRaw = true;
      const first = new Date(pts[0].t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      setHint("· " + pts.length + " pts " + t("hist_points") + " (" + first + " →)");
    } else {
      setHint("· " + t("hist_none"));
    }
    paintCharts();
  } catch {
    if (DETAIL !== D || D.range !== range) return;
    setHint("· " + t("hist_off"));
    /* no history: live fills in */
  }
}

export function setRange(r: string): void {
  if (!DETAIL) return;
  DETAIL.range = r;
  DETAIL.winSec = r === "7d" ? 7 * 86400 : r === "24h" ? 86400 : r === "1h" ? 3600 : 900;
  document.querySelectorAll("[data-range]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-range") === r));
  loadHistory();
}

async function pollJob(id: string, label: string, done: () => void): Promise<void> {
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 5000));
    if (!document.getElementById("d-top")) return;
    try {
      const j = (await api("/api/jobs/" + id)) as { job: Job };
      if (j.job.done) {
        if (j.job.ok) {
          const res = (j.job.result ?? {}) as Record<string, unknown>;
          const warn = Array.isArray(res.warnings) ? (res.warnings as string[]).join("; ") : "";
          const extra = warn || (typeof res.file === "string" ? res.file : "");
          toast(label + " OK", extra);
        } else toast(label + " : " + t("job_failed"), j.job.error, false);
        done();
        return;
      }
    } catch {
      return;
    }
  }
}

async function refreshBackups(): Promise<void> {
  const box = document.getElementById("bk-list");
  if (!box || !DETAIL) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/backups")) as {
      backups: BackupInfo[];
    };
    const list = j.backups || [];
    box.innerHTML = list.length
      ? list
          .map(
            (b) =>
              '<div class="snaprow"><span class="mono" style="font-weight:600">' +
              esc(b.name) +
              '</span><span class="badge">' +
              fmtB(b.size) +
              '</span><span style="flex:1"></span>' +
              '<button class="btn btn-ghost btn-sm needs-owner" data-restore="' +
              esc(b.name) +
              '" title="' +
              t("bk_restore") +
              '">' +
              ic("rotate-ccw") +
              '</button><button class="btn btn-ghost btn-sm needs-owner" data-bkdel="' +
              esc(b.name) +
              '" title="' +
              t("d_del") +
              '">' +
              ic("trash-2") +
              "</button></div>"
          )
          .join("")
      : emptyLine("database", t("bk_none"));
    box.querySelectorAll("[data-restore]").forEach((el) => {
      el.addEventListener("click", () => restoreBackup(el.getAttribute("data-restore") || ""));
    });
    box.querySelectorAll("[data-bkdel]").forEach((el) => {
      el.addEventListener("click", () => delBackup(el.getAttribute("data-bkdel") || ""));
    });
  } catch (e) {
    box.innerHTML = errLine(t("bk_na") + " : " + (e instanceof Error ? e.message : String(e)));
  }
}

async function createBackup(): Promise<void> {
  if (!DETAIL) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/backups", { method: "POST" })) as { job: string };
    toast(t("bk_started"), t("bk_poll"));
    void pollJob(j.job, t("bk_title"), refreshBackups);
  } catch (e) {
    toast(t("bk_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function restoreBackup(file: string): Promise<void> {
  if (!DETAIL) return;
  if (!(await confirmDlg({ icon: "database", title: t("bk_restore"), name: file, desc: t("bk_revert_q") + " " + file + ".", confirm: t("bk_restore"), danger: true }))) return;
  if (!DETAIL) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/backups/" + encodeURIComponent(file) + "/restore", {
      method: "POST",
    })) as { job: string };
    toast(t("bk_started"), t("bk_poll"));
    void pollJob(j.job, t("bk_restore"), refreshBackups);
  } catch (e) {
    toast(t("bk_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function delBackup(file: string): Promise<void> {
  if (!DETAIL) return;
  if (!(await confirmDlg({ icon: "trash-2", title: t("bk_del_q"), name: file, desc: t("bk_del_d"), confirm: t("del_go"), danger: true }))) return;
  if (!DETAIL) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/backups/" + encodeURIComponent(file), {
      method: "DELETE",
    })) as { message: string };
    toast(j.message);
    refreshBackups();
  } catch (e) {
    toast(t("bk_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function refreshSched(): Promise<void> {
  const box = document.getElementById("sched-list");
  if (!box || !DETAIL) return;
  const DOW = dowShort();
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/schedule")) as {
      schedules: SchedEntry[];
    };
    const list = j.schedules || [];
    (DETAIL as { sched?: import("../types.js").SchedEntry[] }).sched = list;
    box.innerHTML = list.length
      ? list
          .map(
            (s, i) =>
              '<div class="snaprow"><span class="badge">' +
              esc(s.action) +
              '</span><span class="mono">' +
              esc(s.at) +
              "</span>" +
              '<span style="color:var(--faint);font-size:12px">' +
              s.days
                .map((d) => DOW[d] || d)
                .join(" ") +
              ((s.action === "snapshot" || s.action === "backup") && s.keep ? " · ×" + s.keep : "") +
              (s.enabled === false ? " · off" : "") +
              '</span><span style="flex:1"></span>' +
              '<button class="btn btn-ghost btn-sm needs-admin" data-schedel="' +
              i +
              '">' +
              ic("trash-2") +
              "</button></div>"
          )
          .join("")
      : emptyLine("calendar-clock", t("sched_none"));
    box.querySelectorAll("[data-schedel]").forEach((el) => {
      el.addEventListener("click", () => delSchedEntry(Number(el.getAttribute("data-schedel"))));
    });
  } catch (e) {
    box.innerHTML = errLine(t("sched_na") + " : " + (e instanceof Error ? e.message : String(e)));
  }
}

function paintSchedDays(): void {
  const box = document.getElementById("sched-days");
  if (!box) return;
  const DOW = dowShort();
  const sel = new Set([1, 2, 3, 4, 5]);
  box.innerHTML = DOW.map(
    (d, i) =>
      '<label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;color:var(--mut);cursor:pointer">' +
      '<input type="checkbox" class="chk" data-day="' +
      i +
      '"' +
      (sel.has(i) ? " checked" : "") +
      "> " +
      d +
      "</label>"
  ).join("");
}

async function addSchedule(): Promise<void> {
  if (!DETAIL) return;
  const at = (document.getElementById("sched-at") as HTMLInputElement | null)?.value || "";
  const action = (document.getElementById("sched-action") as HTMLSelectElement | null)?.value || "start";
  const days: number[] = [];
  document.querySelectorAll("#sched-days [data-day]").forEach((c) => {
    if ((c as HTMLInputElement).checked) days.push(Number(c.getAttribute("data-day")));
  });
  const cur = ((DETAIL as { sched?: SchedEntry[] }).sched || []).map((s) => ({
    id: s.id,
    action: s.action,
    at: s.at,
    days: s.days,
    enabled: s.enabled,
    ...(s.keep !== undefined ? { keep: s.keep } : {}),
  }));
  const keepEl = document.getElementById("sched-keep") as HTMLInputElement | null;
  const keep = keepEl ? Math.max(1, Math.min(30, Number(keepEl.value) || 7)) : 7;
  cur.push({ id: "", action, at, days, enabled: true, ...((action === "snapshot" || action === "backup") ? { keep } : {}) });
  try {
    await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/schedule", {
      method: "PUT",
      body: JSON.stringify({ schedules: cur }),
    });
    toast(t("sched_saved"));
    logA("schedule " + DETAIL.name);
    refreshSched();
  } catch (e) {
    toast(t("sched_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function delSchedEntry(i: number): Promise<void> {
  if (!DETAIL) return;
  const cur = (((DETAIL as { sched?: SchedEntry[] }).sched) || []).filter((_, x) => x !== i);
  try {
    await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/schedule", {
      method: "PUT",
      body: JSON.stringify({ schedules: cur }),
    });
    refreshSched();
  } catch (e) {
    toast(t("sched_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function downloadXml(name: string): Promise<void> {
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/xml")) as { xml: string };
    const blob = new Blob([j.xml], { type: "application/xml" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = name + ".xml";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    toast(t("xml_saved"), name + ".xml");
  } catch (e) {
    toast(t("xml_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function copyViewLink(name: string): Promise<void> {
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/console", {
      method: "POST",
      body: JSON.stringify({ viewOnly: true }),
    })) as { url: string };
    await navigator.clipboard.writeText(j.url);
    toast(t("volink_copied"));
    logA("read-only link → " + name);
  } catch (e) {
    toast(t("msg_console_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function startMigration(): Promise<void> {
  if (!DETAIL) return;
  const dest = (document.getElementById("d-migdest") as HTMLInputElement | null)?.value.trim() || "";
  if (!dest) {
    toast(t("mig_need_dest"), "", false);
    return;
  }
  if (!(await confirmDlg({ icon: "rocket", title: t("mig_confirm"), name: DETAIL.name + " → " + dest, desc: t("mig_confirm_d"), confirm: t("mig_confirm") }))) return;
  if (!DETAIL) return;
  const stat = document.getElementById("d-migstat");
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/migrate", {
      method: "POST",
      body: JSON.stringify({ dest }),
    })) as { job: string };
    if (stat) stat.textContent = t("bk_started") + " (job " + j.job + ")";
    toast(t("mig_started"));
    logA("migration " + DETAIL.name + " → " + dest);
    void pollJob(j.job, t("adv_migrate"), () => {
      if (stat) stat.textContent = "";
    });
  } catch (e) {
    toast(t("mig_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

function ingestSample(d: StatsSample): void {
  const D = DETAIL;
  if (!D || !d.ok) return;
  const s = d.stats;
  const tm = d.t;
  // cpu.time is in ns: busy seconds = Δns / 1e9 (was / 1e6 → ×1000, any
  // VM above 0.1 % showed pegged at 100 %).
  const cpuPct = D.prev ? cpuPercent(D.prev.cpu, s.cpuTimeNs, (tm - D.prev.t) / 1000, s.vcpus) : null;
  D.prev = { t: tm, cpu: s.cpuTimeNs };
  const memMiB = Math.round(s.memCurrentKib / 1024);
  const memMaxMiB = Math.round(s.memMaxKib / 1024) || 1;
  D.vcpus = s.vcpus;
  D.memMax = memMaxMiB;
  let rx = 0;
  let tx = 0;
  (s.net || []).forEach((n) => {
    rx += n.rxBytes;
    tx += n.txBytes;
  });
  let rd = 0;
  let wr = 0;
  (s.block || []).forEach((b) => {
    rd += b.rdBytes;
    wr += b.wrBytes;
  });
  const lr = { rx: 0, tx: 0, rd: 0, wr: 0 };
  // After a sqlite prefill (counters already rates), no recompute.
  if (D.prevNet && !D.prevNetRaw) {
    const dtn = (tm - D.prevNet.t) / 1000;
    if (dtn > 0) {
      lr.rx = Math.max(0, (rx - D.prevNet.rx) / dtn);
      lr.tx = Math.max(0, (tx - D.prevNet.tx) / dtn);
      lr.rd = Math.max(0, (rd - D.prevNet.rd) / dtn);
      lr.wr = Math.max(0, (wr - D.prevNet.wr) / dtn);
    }
  }
  D.prevNet = { t: tm, rx, tx, rd, wr };
  D.prevNetRaw = false;
  const winMs = D.winSec * 1000;
  pushT(D.h.cpu, tm, cpuPct === null ? 0 : cpuPct, winMs);
  pushT(D.h.mem, tm, memMiB, winMs);
  pushT(D.h.rx, tm, (lr.rx * 8) / 1000, winMs);
  pushT(D.h.tx, tm, (lr.tx * 8) / 1000, winMs);
  pushT(D.h.rd, tm, lr.rd / 1024, winMs);
  pushT(D.h.wr, tm, lr.wr / 1024, winMs);
  paintCharts();
}

function lastVal(a: TimedVal[]): number {
  return a.length ? a[a.length - 1].v : 0;
}

/** Admin manage card: rename / description / owner (PUT + refresh). */
async function managePut(name: string, path: "rename" | "meta" | "owner", body: unknown): Promise<void> {
  try {
    await api("/api/vms/" + encodeURIComponent(name) + "/" + path, { method: "PUT", body: JSON.stringify(body) });
    toast(t("manage_title"));
    logA("manage " + name + " → " + path);
    await fetchVMs();
    paintDetail();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    toast(t("manage_title"), msg, false);
    logA("manage " + name + " : " + msg, false);
  }
}

interface DiskRow {
  target: string;
  source: string;
  virtualBytes: number;
  diskBytes: number;
}

async function refreshDisks(): Promise<void> {
  const D = DETAIL;
  const box = document.getElementById("disk-list");
  if (!D || !box) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(D.name) + "/disks")) as { disks?: DiskRow[] };
    const rows = j.disks || [];
    box.innerHTML = rows.length
      ? rows
          .map(
            (d) =>
              '<div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap"><span class="mono" style="min-width:34px">' +
              esc(d.target) +
              '</span><span style="color:var(--mut);font-size:12.5px">' +
              esc(fmtB(d.virtualBytes)) +
              '</span><input class="inp mono" style="flex:1;min-width:90px" placeholder="' +
              t("disk_new_size") +
              '" data-disktarget="' +
              esc(d.target) +
              '"><button class="btn btn-outline btn-sm" data-grow="' +
              esc(d.target) +
              '">' +
              t("disk_grow") +
              "</button></div>"
          )
          .join("")
      : '<span style="color:var(--faint);font-size:12.5px">–</span>';
    box.querySelectorAll("[data-grow]").forEach((b) => {
      b.addEventListener("click", () => {
        const tgt = b.getAttribute("data-grow") || "";
        const inp = box.querySelector('input[data-disktarget="' + tgt + '"]') as HTMLInputElement | null;
        void growDisk(D.name, tgt, (inp?.value || "").trim());
      });
    });
  } catch {
    box.innerHTML = '<span style="color:var(--faint);font-size:12.5px">–</span>';
  }
}

async function growDisk(name: string, target: string, size: string): Promise<void> {
  if (!size) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/disks/resize", {
      method: "POST",
      body: JSON.stringify({ target, size }),
    })) as { message?: string };
    toast(j.message || "OK");
    logA("disk-resize " + name + ":" + target + " → " + size);
    void refreshDisks();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    toast(t("disk_grow"), msg, false);
    logA("disk-resize " + name + " : " + msg, false);
  }
}

/** Reinstall: confirm, destroy + reserve identical pending setup, open it. */
async function reinstallVm(name: string): Promise<void> {
  const v = vmByName(name);
  const ok = await confirmDlg({
    icon: "refresh-cw",
    title: t("cf_reinstall_t"),
    name: v ? v.name : name,
    desc: t("cf_reinstall_d"),
    confirm: t("reinstall"),
    danger: true,
  });
  if (!ok) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(name) + "/reinstall", { method: "POST" })) as {
      message?: string;
      pending?: string;
    };
    toast(j.message || "OK");
    logA("reinstall " + name);
    if (j.pending) go("#/setup/" + encodeURIComponent(j.pending));
    else {
      await fetchVMs();
      go("#/machines");
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    toast(t("reinstall"), msg, false);
    logA("reinstall " + name + " : " + msg, false);
  }
}

function paintCharts(): void {
  const D = DETAIL;
  if (!D || !document.getElementById("d-cpu-v")) return;
  if (DETAIL && DETAIL.name !== D.name) return;
  const S = (a: TimedVal[], color: string, label: string) => ({ values: a.map((p) => p.v), times: a.map((p) => p.t), color, label });
  const cpuV = document.getElementById("d-cpu-v");
  const cpuG = document.getElementById("d-cpu-g");
  const memV = document.getElementById("d-mem-v");
  const memG = document.getElementById("d-mem-g");
  const netV = document.getElementById("d-net-v");
  const netG = document.getElementById("d-net-g");
  const diskV = document.getElementById("d-disk-v");
  const diskG = document.getElementById("d-disk-g");
  const cpuLast = lastVal(D.h.cpu);
  if (cpuV) cpuV.innerHTML = (D.h.cpu.length < 2 ? "–" : cpuLast.toFixed(1) + " <small>% · " + D.vcpus + " vCPU</small>");
  if (cpuG)
    cpuG.innerHTML = chartSVG("cpu", [S(D.h.cpu, "#6ee7b7", "CPU")], {
      max: 100,
      fmt: (v) => v.toFixed(0) + " %",
      windowSec: D.winSec, nowLabel: t("chart_now"), emptyLabel: t("chart_empty"),
      lines: [
        { v: 80, color: "#fcd34d", label: "80 %" },
        { v: 100, color: "#64748b", label: "max" },
      ],
    });
  if (memV) memV.innerHTML = Math.round(lastVal(D.h.mem)) + " <small>/ " + D.memMax + " " + memU().m + "</small>";
  if (memG)
    memG.innerHTML = chartSVG(
      "mem",
      [S(D.h.mem, "#7dd3fc", "RAM")],
      { max: D.memMax, fmt: (v) => Math.round(v) + " M", windowSec: D.winSec, nowLabel: t("chart_now"), emptyLabel: t("chart_empty"), lines: [{ v: D.memMax, color: "#64748b", label: "max " + D.memMax + " " + memU().m }] }
    );
  const rxK = lastVal(D.h.rx);
  const txK = lastVal(D.h.tx);
  if (netV) netV.innerHTML = fmtRate(rxK + txK, true);
  if (netG)
    netG.innerHTML = chartSVG(
      "net",
      [S(D.h.rx, "#6ee7b7", "rx"), S(D.h.tx, "#7dd3fc", "tx")],
      { fmt: (v) => fmtRateTxt(v, true), windowSec: D.winSec, nowLabel: t("chart_now"), emptyLabel: t("chart_empty") }
    );
  setTxt("#d-rx-v", fmtRate(rxK, true));
  setTxt("#d-tx-v", fmtRate(txK, true));
  const rdK = lastVal(D.h.rd);
  const wrK = lastVal(D.h.wr);
  if (diskV) diskV.innerHTML = fmtRate(rdK + wrK, false);
  if (diskG)
    diskG.innerHTML = chartSVG(
      "disk",
      [S(D.h.rd, "#6ee7b7", t("d_read")), S(D.h.wr, "#7dd3fc", t("d_write"))],
      { fmt: (v) => fmtRateTxt(v, false), windowSec: D.winSec, nowLabel: t("chart_now"), emptyLabel: t("chart_empty") }
    );
  setTxt("#d-rd-v", fmtRate(rdK, false));
  setTxt("#d-wr-v", fmtRate(wrK, false));
}
/** Value tiles: unit in <small>. Chart axes use the plain-text variant
 *  (chartSVG escapes labels: markup showed up as literal "<small>"). */
function fmtRate(v: number, bits: boolean): string {
  return rateHtml(v, bits, lang());
}

function fmtRateTxt(v: number, bits: boolean): string {
  return rateText(v, bits, lang());
}

function setTxt(sel: string, html: string): void {
  const el = document.querySelector(sel);
  if (el) el.innerHTML = html;
}
