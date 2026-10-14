import { ic, esc } from "../utils.js";
import { VM_CACHE, ISO_CACHE, ENV_INFO, ROLE, HVS, HV } from "../store.js";
import { api, fetchVMs, fetchISOs } from "../api.js";
import { view, skelCards, skelRows, statCard, kv, toast } from "../ui.js";
import { t, fmtAgo, fmtDur, memU } from "../i18n/index.js";
import { getActs } from "../ui.js";
import { onLiveVms, onLiveHost } from "../live.js";
import type { HostStats } from "../types.js";

export async function vDashboard(): Promise<void> {
  view(
    '<div class="stats" id="d-stats">' +
      skelCards(4) +
      "</div>" +
      '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("gauge") +
      t("hv_title") +
      ' <span style="color:var(--faint);font-weight:400;font-size:12px">· ' +
      t("hv_live") +
      "</span></h2></div>" +
      '<div class="card-c" id="d-host">' +
      skelRows(3, 24) +
      "</div></div>" +
      '<div class="cols2"><div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("activity") +
      t("act_title") +
      "</h2></div>" +
      '<div class="card-c" id="d-acts"></div></div>' +
      '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("server") +
      "Infos</h2></div>" +
      '<div class="card-c" id="d-hv"></div>' +
      '<div class="card-f"><button class="btn btn-outline btn-sm needs-admin" data-go="#/create">' +
      ic("plus") +
      t("quick_create") +
      '</button><button class="btn btn-outline btn-sm hide-user" data-go="#/isos">' +
      ic("disc-3") +
      t("quick_isos") +
      "</button></div></div></div>"
  );
  if (ROLE === "user") {
    // No host stats for user accounts (backend 403): hide the card.
    document.getElementById("d-host")?.closest(".card")?.remove();
  }
  try {
    await Promise.all([fetchVMs(), fetchISOs()]);
    paintDashStats();
    const acts = getActs();
    const box = document.getElementById("d-acts");
    if (box) {
      box.innerHTML = acts.length
        ? acts
            .slice(0, 8)
            .map(
              (a) =>
                '<div class="actrow ' +
                (a.ok ? "ok" : "ko") +
                '">' +
                ic(a.ok ? "check" : "x") +
                "<span>" +
                esc(a.text) +
                "</span><time>" +
                fmtAgo(a.t) +
                "</time></div>"
            )
            .join("")
        : '<p class="card-d">' + t("act_none") + "</p>";
    }
    const hv = document.getElementById("d-hv");
    if (hv) {
      // Node host: admin only (the /health endpoint no longer exposes it).
      const hvHost = ROLE === "admin" ? HVS.find((h) => h.name === HV)?.host ?? null : null;
      hv.innerHTML =
        kv(t("hv_mode"), ENV_INFO.mode === "remote" ? t("hv_remote") : t("hv_local")) +
        (ROLE === "admin" ? kv(t("hv_host"), hvHost ? '<span class="mono">' + esc(hvHost) + "</span>" : "—") : "") +
        kv(t("set_console"), ENV_INFO.console ? t("console_on") : t("console_off")) +
        kv(t("iso_count"), String(ISO_CACHE.length));
    }
    startLiveSubs();
    if (ROLE !== "user") void paintHost();
  } catch (e) {
    view('<div class="card empty">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</div>");
  }
}

/** Live subscriptions (hoisted here for readability: WS push or HTTP fallback). */
function startLiveSubs(): void {
  onLiveVms(() => paintDashStats());
  if (ROLE !== "user") onLiveHost((h) => paintHostData(h));
}

export function paintDashStats(): void {
  const box = document.getElementById("d-stats");
  if (!box) return;
  const on = VM_CACHE.filter((v) => /running/i.test(v.state));
  const cpu = VM_CACHE.reduce((a, v) => a + (v.cpu || 0), 0);
  const ram = VM_CACHE.reduce((a, v) => a + (v.maxMemKiB || 0), 0);
  box.innerHTML =
    statCard("monitor", String(VM_CACHE.length), t("st_vms"), false) +
    statCard("play", String(on.length), t("st_on"), true) +
    statCard("cpu", String(cpu), t("st_cpu"), false) +
    statCard(
      "memory-stick",
      (ram / 1024 / 1024).toFixed(1) + ' <small style="font-size:12px;color:var(--faint)">' + memU().g + "</small>",
      t("st_ram"),
      false
    );
}

function bar(label: string, value: string, pct: number): string {
  const cls = pct > 85 ? "crit" : pct > 60 ? "warn" : "";
  return (
    '<div><div style="display:flex;justify-content:space-between;font-size:13px"><span style="color:var(--mut)">' +
    label +
    "</span><b>" +
    value +
    "</b></div>" +
    '<div class="bar ' +
    cls +
    '"><i style="width:' +
    Math.min(100, Math.round(pct)) +
    '%"></i></div></div>'
  );
}

export async function paintHost(): Promise<void> {
  const box = document.getElementById("d-host");
  if (!box) return;
  try {
    paintHostData((await api("/api/host/stats")) as HostStats);
  } catch (e) {
    box.innerHTML = '<p class="card-d">' + t("hv_unreach") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</p>";
  }
}

/** Pure render of the host stats (initial fetch or live push). */
export function paintHostData(j: HostStats): void {
  const box = document.getElementById("d-host");
  if (!box) return;
  let alertHtml = "";
  if (j.poolAlert) {
    alertHtml +=
      '<div class="err show" style="margin-bottom:12px">' +
      ic("bell") +
      "<span>" +
      t("pool_alert") +
      " (" +
      j.poolAlert +
      " %)</span></div>";
  }
    const totalMiB = Math.round((j.mem.total || 0) / 1024);
    const freeMiB = Math.round((j.mem.free || 0) / 1024);
    // Like `free`: cache/buffers is reclaimable, not real consumption.
    const cacheMiB = Math.round(((j.mem.buffers || 0) + (j.mem.cached || 0)) / 1024);
    const usedMiB = Math.max(0, totalMiB - freeMiB - cacheMiB);
    const pct = totalMiB ? (usedMiB / totalMiB) * 100 : 0;
    const cpu = j.cpuPct || 0;
    const cores = String((j.info && (j.info.CPU || j.info["CPU(s)"])) || "?");
    let html =
      alertHtml +
      '<div style="display:grid;grid-template-columns:1fr 1fr;gap:8px 22px">' +
      bar(t("hv_cpu") + " · " + esc(cores) + " " + t("hv_cores"), cpu.toFixed(1) + " %", cpu) +
      bar(
        t("hv_mem"),
        (usedMiB / 1024).toFixed(1) +
          " / " +
          (totalMiB / 1024).toFixed(1) +
          " " +
          memU().g +
          (cacheMiB > 0 ? " <small>(+" + (cacheMiB / 1024).toFixed(1) + " cache)</small>" : ""),
        pct
      );
    if (j.pool) {
      const pc = Math.round((j.pool.capacity / 1073741824) * 10) / 10;
      const pu = Math.round((j.pool.allocation / 1073741824) * 10) / 10;
      const pp = j.pool.capacity ? (j.pool.allocation / j.pool.capacity) * 100 : 0;
      html += bar(t("hv_pool"), pu + " / " + pc + " " + memU().g, pp);
    }
    const rxK = j.net ? j.net.rxRate * 8 / 1000 : 0;
    const txK = j.net ? j.net.txRate * 8 / 1000 : 0;
    const fmtR = (v: number): string => (v >= 1000 ? (v / 1000).toFixed(1) + " Mbit/s" : v.toFixed(0) + " kbit/s");
    html +=
      '<div><div style="display:flex;justify-content:space-between;font-size:13px"><span style="color:var(--mut)">' +
      t("hv_net") +
      (j.net && j.net.primary ? " · " + esc(j.net.primary) : "") +
      "</span><b>↓" +
      fmtR(rxK) +
      " ↑" +
      fmtR(txK) +
      "</b></div>";
    // All interfaces as-is, sorted by throughput.
    const ifs = [...((j.net && j.net.ifaces) || [])].sort((a, b) => b.rxRate + b.txRate - (a.rxRate + a.txRate));
    if (ifs.length) {
      html += '<div style="margin-top:8px;display:grid;gap:3px">';
      for (const f of ifs.slice(0, 12)) {
        html +=
          '<div style="display:flex;justify-content:space-between;font-size:12px;gap:8px"><span class="mono" style="color:var(--mut);overflow:hidden;text-overflow:ellipsis">' +
          esc(f.name) +
          '</span><span style="white-space:nowrap">↓' +
          fmtR((f.rxRate * 8) / 1000) +
          " ↑" +
          fmtR((f.txRate * 8) / 1000) +
          "</span></div>";
      }
      html += "</div>";
    }
    html += "</div>";
    if (j.uptime) {
      html +=
        '<p class="card-d" style="margin-top:10px">uptime ' +
        fmtDur(j.uptime.sec || 0) +
        (j.uptime.kernel ? ' · <span class="mono">' + esc(j.uptime.kernel) + "</span>" : "") +
        "</p>";
    }
    box.innerHTML = html;
}

export function toastRefreshed(n: number): void {
  toast(t("msg_refreshed"), n + " " + t("msg_of"));
}
