import { ic, esc, input, osIcon } from "../utils.js";
import { VM_CACHE } from "../store.js";
import { api, fetchVMs } from "../api.js";
import { view, toast, logA } from "../ui.js";
import { t } from "../i18n/index.js";
import { chartSVG, pushHist } from "../charts.js";
import { statsConnect, type Disconnect } from "../stats.js";
import { go } from "../nav.js";
import { act, setCfg, openConsole, askDel } from "../actions.js";
import type { StatsSample, Snapshot } from "../types.js";

/** Binds the declarative data-go links of the given scope (without depending on the router). */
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
  h: { cpu: number[]; mem: number[]; rx: number[]; tx: number[]; rd: number[]; wr: number[] };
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

function vmHead(name: string): string {
  const v = vmByName(name);
  if (!v) return "";
  const running = /running/i.test(v.state);
  const os = v.os || { family: "other", label: "?" };
  const g =
    v.graphics && v.graphics.type !== "?"
      ? '<span class="badge">' + esc(v.graphics.type) + " :" + (v.graphics.port - 5900) + "</span>"
      : "";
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
    '<div style="margin-top:10px;display:flex;gap:7px;flex-wrap:wrap"><span class="badge' +
    (running ? " badge-ok" : "") +
    '">' +
    (running ? t("st_running") : t("st_stopped")) +
    " · " +
    esc(v.state) +
    '</span><span class="badge">' +
    esc(os.label) +
    "</span>" +
    g +
    "</div></div>" +
    '<button class="btn btn-default" data-console>' +
    ic("monitor") +
    t("d_console") +
    "</button></div>" +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:14px" id="d-actions"></div>'
  );
}

export async function vDetail(name: string): Promise<void> {
  view('<div><div class="skel" style="height:120px"></div><div class="skel" style="height:200px;margin-top:12px"></div></div>');
  try {
    await fetchVMs();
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
    DETAIL = { name, stop: null, prev: null, prevNet: null, h: { cpu: [], mem: [], rx: [], tx: [], rd: [], wr: [] } };
    paintDetail();
    DETAIL.stop = statsConnect(name, ingestSample);
  } catch (e) {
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
    '<div class="cols2" style="margin-top:16px"><div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("activity") +
    t("d_metrics") +
    ' <span style="color:var(--faint);font-weight:400;font-size:12px">· socket</span></h2>' +
    "<p class=\"card-d\">" +
    t("d_sampling") +
    "</p></div>" +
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
    '<div style="display:grid;gap:14px;align-content:start">' +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("camera") +
    t("d_snaps") +
    "</h2><p class=\"card-d\">" +
    t("d_snap_hint") +
    "</p></div>" +
    '<div class="card-c"><div style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:6px">' +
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
    '<div id="snap-list"><p class="card-d">' +
    t("msg_load") +
    "</p></div></div></div>" +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("hard-drive") +
    t("d_storage") +
    "</h2></div>" +
    '<div class="card-c"><table class="tbl"><tr><th>' +
    t("d_th_target") +
    "</th><th>" +
    t("d_th_type") +
    "</th><th>" +
    t("d_th_source") +
    "</th></tr>" +
    disks +
    "</table></div></div>" +
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
    ic("cpu") +
    t("d_cfg") +
    "</h2><p class=\"card-d\">" +
    t("d_cfg_hint") +
    "</p></div>" +
    '<div class="card-c" style="display:grid;gap:2px">' +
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
    '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap"><button class="btn btn-outline btn-sm" id="d-apply">' +
    ic("check") +
    t("d_apply") +
    '</button><button class="btn btn-ghost btn-sm" id="d-autostart"></button></div>' +
    '<div class="dangerzone"><button class="btn btn-destructive btn-sm" id="d-del">' +
    ic("trash-2") +
    t("d_del") +
    "</button></div>" +
    "</div></div></div></div>";
  paintDetailActions(v.name);
  document.querySelector("[data-back]")?.addEventListener("click", () => go("#/machines"));
  document.querySelector("[data-console]")?.addEventListener("click", () => openConsole(v.name));
  document.getElementById("d-apply")?.addEventListener("click", () => {
    setCfg(v.name, Number(input("d-cpu").value), input("d-mem").value);
  });
  document.getElementById("d-autostart")?.addEventListener("click", () => {
    act(v.name, v.autostart ? "noautostart" : "autostart");
  });
  const auto = document.getElementById("d-autostart");
  if (auto) auto.innerHTML = ic(v.autostart ? "check" : "x") + (v.autostart ? t("d_auto_on") : t("d_auto_off"));
  document.getElementById("d-del")?.addEventListener("click", () => askDel([v.name]));
  document.getElementById("snap-go")?.addEventListener("click", createSnapshot);
  refreshSnapshots();
}

export function paintDetailHead(): void {
  if (!DETAIL) return;
  const v = vmByName(DETAIL.name);
  const top = document.getElementById("d-top");
  if (!v || !top || !document.getElementById("d-actions")) return;
  const tmp = document.createElement("div");
  tmp.innerHTML = vmHead(v.name);
  top.replaceWith(tmp.firstChild as HTMLElement);
  // replacing the header invalidates its listeners → rebind them
  document.querySelector("[data-back]")?.addEventListener("click", () => go("#/machines"));
  document.querySelector("[data-console]")?.addEventListener("click", () => openConsole(v.name));
  paintDetailActions(v.name);
  document.querySelector("[data-back]")?.addEventListener("click", () => go("#/machines"));
  document.querySelector("[data-console]")?.addEventListener("click", () => openConsole(v.name));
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
  box.innerHTML = running
    ? '<button class="btn btn-outline btn-sm" data-a="shutdown">' +
      ic("power") +
      t("stop") +
      '</button><button class="btn btn-outline btn-sm" data-a="reboot">' +
      ic("rotate-ccw") +
      t("reboot") +
      '</button><button class="btn btn-destructive btn-sm" data-a="destroy">' +
      ic("ban") +
      t("force") +
      "</button>"
    : '<button class="btn btn-default btn-sm" data-a="start">' + ic("play") + t("start") + "</button>";
  box.querySelectorAll("[data-a]").forEach((b) => {
    b.addEventListener("click", () => act(name, b.getAttribute("data-a") || ""));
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
      : '<p class="card-d">' + t("d_no_snap") + "</p>";
    box.querySelectorAll("[data-revert]").forEach((b) => {
      b.addEventListener("click", () => revertSnapshot(b.getAttribute("data-revert") || ""));
    });
    box.querySelectorAll("[data-snapdel]").forEach((b) => {
      b.addEventListener("click", () => delSnapshot(b.getAttribute("data-snapdel") || ""));
    });
  } catch (e) {
    box.innerHTML = '<p class="card-d">' + t("d_snap_na") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</p>";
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
  if (!confirm(t("d_revert_q") + " " + DETAIL.name + " '" + snap + "' " + t("d_revert_qd"))) return;
  try {
    const j = (await api("/api/vms/" + encodeURIComponent(DETAIL.name) + "/snapshots/" + encodeURIComponent(snap) + "/revert", {
      method: "POST",
    })) as { message: string };
    toast(j.message);
    logA("revert " + DETAIL.name + "@" + snap);
  } catch (e) {
    toast(t("msg_revert_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function delSnapshot(snap: string): Promise<void> {
  if (!DETAIL) return;
  if (!confirm(t("d_del_snap_q") + " '" + snap + "' ?")) return;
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

function ingestSample(d: StatsSample): void {
  const D = DETAIL;
  if (!D || !d.ok) return;
  const s = d.stats;
  const tm = d.t;
  let cpuPct: number | null = null;
  if (D.prev) {
    const dt = (tm - D.prev.t) / 1000;
    if (dt > 0) cpuPct = Math.max(0, Math.min(100, ((s.cpuTimeNs - D.prev.cpu) / (dt * 1e6) / Math.max(s.vcpus, 1)) * 100));
  }
  D.prev = { t: tm, cpu: s.cpuTimeNs };
  const memMiB = Math.round(s.memCurrentKib / 1024);
  const memMaxMiB = Math.round(s.memMaxKib / 1024) || 1;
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
  if (D.prevNet) {
    const dtn = (tm - D.prevNet.t) / 1000;
    if (dtn > 0) {
      lr.rx = Math.max(0, (rx - D.prevNet.rx) / dtn);
      lr.tx = Math.max(0, (tx - D.prevNet.tx) / dtn);
      lr.rd = Math.max(0, (rd - D.prevNet.rd) / dtn);
      lr.wr = Math.max(0, (wr - D.prevNet.wr) / dtn);
    }
  }
  D.prevNet = { t: tm, rx, tx, rd, wr };
  pushHist(D.h.cpu, cpuPct === null ? 0 : cpuPct);
  pushHist(D.h.mem, memMiB);
  pushHist(D.h.rx, (lr.rx * 8) / 1000);
  pushHist(D.h.tx, (lr.tx * 8) / 1000);
  pushHist(D.h.rd, lr.rd / 1024);
  pushHist(D.h.wr, lr.wr / 1024);
  if (!DETAIL || DETAIL.name !== D.name || !document.getElementById("d-cpu-v")) return;
  const cpuV = document.getElementById("d-cpu-v");
  const cpuG = document.getElementById("d-cpu-g");
  const memV = document.getElementById("d-mem-v");
  const memG = document.getElementById("d-mem-g");
  const netV = document.getElementById("d-net-v");
  const netG = document.getElementById("d-net-g");
  const diskV = document.getElementById("d-disk-v");
  const diskG = document.getElementById("d-disk-g");
  if (cpuV) cpuV.innerHTML = cpuPct === null ? "–" : cpuPct.toFixed(1) + " <small>% · " + s.vcpus + " vCPU</small>";
  if (cpuG)
    cpuG.innerHTML = chartSVG(
      "cpu",
      [{ values: D.h.cpu, color: "#6ee7b7", label: "CPU" }],
      { max: 100, fmt: (v) => v.toFixed(0) + " %", secsPerPt: 2, lines: [{ v: 80, color: "#fcd34d", label: "80 %" }] }
    );
  if (memV) memV.innerHTML = memMiB + " <small>/ " + memMaxMiB + " MiB</small>";
  if (memG)
    memG.innerHTML = chartSVG(
      "mem",
      [{ values: D.h.mem, color: "#7dd3fc", label: "RAM" }],
      { max: memMaxMiB, fmt: (v) => Math.round(v) + " M", secsPerPt: 2, lines: [{ v: memMaxMiB, color: "#7dd3fc", label: "max" }] }
    );
  const rxK = D.h.rx[D.h.rx.length - 1] || 0;
  const txK = D.h.tx[D.h.tx.length - 1] || 0;
  if (netV) netV.innerHTML = fmtRate(rxK + txK, true);
  if (netG)
    netG.innerHTML = chartSVG(
      "net",
      [
        { values: D.h.rx, color: "#6ee7b7", label: "rx" },
        { values: D.h.tx, color: "#7dd3fc", label: "tx" },
      ],
      { fmt: (v) => fmtRate(v, true), secsPerPt: 2 }
    );
  setTxt("#d-rx-v", fmtRate(rxK, true));
  setTxt("#d-tx-v", fmtRate(txK, true));
  const rdK = D.h.rd[D.h.rd.length - 1] || 0;
  const wrK = D.h.wr[D.h.wr.length - 1] || 0;
  if (diskV) diskV.innerHTML = fmtRate(rdK + wrK, false);
  if (diskG)
    diskG.innerHTML = chartSVG(
      "disk",
      [
        { values: D.h.rd, color: "#6ee7b7", label: t("d_read") },
        { values: D.h.wr, color: "#7dd3fc", label: t("d_write") },
      ],
      { fmt: (v) => fmtRate(v, false), secsPerPt: 2 }
    );
  setTxt("#d-rd-v", fmtRate(rdK, false));
  setTxt("#d-wr-v", fmtRate(wrK, false));
}

function fmtRate(v: number, bits: boolean): string {
  if (bits) {
    if (v >= 1000) return (v / 1000).toFixed(1) + " <small>Mbit/s</small>";
    return v.toFixed(0) + " <small>kbit/s</small>";
  }
  if (v >= 1024) return (v / 1024).toFixed(1) + " <small>Mo/s</small>";
  return v.toFixed(0) + " <small>Ko/s</small>";
}

function setTxt(sel: string, html: string): void {
  const el = document.querySelector(sel);
  if (el) el.innerHTML = html;
}
