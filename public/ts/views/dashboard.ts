import { ic, esc } from "../utils.js";
import { VM_CACHE, CT_CACHE, ISO_CACHE, ENV_INFO, ROLE, HVS, HV } from "../store.js";
import { ctTotals, containersOf, fmtMiB } from "../containers.js";
import { api, fetchVMs, fetchISOs } from "../api.js";
import { view, skelCards, skelRows, statCard, kv, toast, emptyLine, errLine } from "../ui.js";
import { t, tr, fmtAgo, fmtDur, memU } from "../i18n/index.js";
import { getActs } from "../ui.js";
import { onLiveVms, onLiveHost } from "../live.js";
import { viewAlive } from "../nav.js";
import type { HostStats, VM, Container } from "../types.js";

export async function vDashboard(): Promise<void> {
  view(
    '<div class="stats" id="d-stats">' +
      skelCards(4) +
      "</div>" +
      '<div class="card needs-admin" id="d-global-card"><div class="card-h"><div style="display:flex;align-items:center;gap:10px"><h2 class="card-t">' +
      ic("server") +
      t("d_global") +
      ' <span class="card-hint">· ' +
      t("d_global_hint") +
      '</span></h2><span style="flex:1"></span><button class="btn btn-ghost btn-sm" id="d-global-rf" title="' +
      t("msg_refresh") +
      '">' +
      ic("refresh-cw") +
      "</button></div></div>" +
      '<div class="card-c" id="d-global">' +
      skelRows(3, 24) +
      "</div></div>" +
      '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("gauge") +
      t("hv_title") +
      ' <span class="card-hint">· ' +
      t("hv_live") +
      "</span></h2></div>" +
      '<div class="card-c" id="d-host">' +
      skelRows(3, 24) +
      "</div></div>" +
      '<div class="cols2"><div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("activity") +
      t("act_title") +
      "</h2></div>" +
      '<div class="card-c" id="d-acts">' +
      skelRows(3, 22) +
      "</div></div>" +
      '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("server") +
      t("dash_infos") +
      "</h2></div>" +
      '<div class="card-c" id="d-hv">' +
      skelRows(4, 22) +
      "</div>" +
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
  const alive = viewAlive();
  try {
    await Promise.all([fetchVMs(), fetchISOs()]);
    // Navigated away during the fetch: subscribing now would leak live
    // handlers (and HTTP fallback polling of host stats) into the next view.
    if (!alive()) return;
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
        : emptyLine("activity", t("act_none"));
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
    if (ROLE === "admin") {
      document.getElementById("d-global-rf")?.addEventListener("click", () => {
        void paintGlobalResources();
      });
      void paintGlobalResources();
    }
  } catch (e) {
    if (!alive()) return;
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
  const ct = ctTotals(CT_CACHE);
  const g = memU().g;
  const sub = (txt: string): string => '<small class="stat-sub">' + txt + "</small>";
  // Containers are listed apart: their limits are ceilings, not reservations
  // (summing them with VM allocations would overstate the committed host).
  box.innerHTML =
    statCard(
      ct.count ? "server" : "monitor",
      String(VM_CACHE.length + ct.count),
      ct.count ? esc(tr("st_split", { vms: VM_CACHE.length, cts: ct.count })) : t("st_vms"),
      false
    ) +
    statCard("play", String(on.length + ct.running), t("st_on") + (ct.count ? sub(esc(tr("st_split_on", { vms: on.length, cts: ct.running }))) : ""), true) +
    statCard(
      "cpu",
      String(cpu),
      t("st_cpu") +
        (ct.count
          ? sub(esc(ct.cpu ? tr("st_ct_cpu", { n: ct.cpu }) : t("st_ct_cpu_none")) + (ct.cpuUnlimited ? " · " + esc(tr("st_ct_unlim", { n: ct.cpuUnlimited })) : ""))
          : ""),
      false
    ) +
    statCard(
      "memory-stick",
      (ram / 1024 / 1024).toFixed(1) + ' <small style="font-size:12px;color:var(--faint)">' + g + "</small>",
      t("st_ram") +
        (ct.count
          ? sub(
              esc(tr("st_ct_ram", { used: fmtMiB(ct.memUsedMiB, memU()), lim: ct.memMiB ? fmtMiB(ct.memMiB, memU()) : "—" })) +
                (ct.memUnlimited ? " · " + esc(tr("st_ct_unlim", { n: ct.memUnlimited })) : "")
            )
          : ""),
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
    box.innerHTML = errLine(t("hv_unreach") + " : " + (e instanceof Error ? e.message : String(e)));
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
      '<div class="host-grid">' +
      bar(t("hv_cpu") + " · " + esc(cores) + " " + t("hv_cores"), cpu.toFixed(1) + " %", cpu) +
      bar(
        t("hv_mem"),
        (totalMiB ? (usedMiB / 1024).toFixed(1) : "?") +
          " / " +
          (totalMiB ? (totalMiB / 1024).toFixed(1) : "?") +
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
        '<p class="card-d" style="margin-top:10px">' +
        t("dash_uptime") +
        " " +
        fmtDur(j.uptime.sec || 0) +
        (j.uptime.kernel ? ' · <span class="mono">' + esc(j.uptime.kernel) + "</span>" : "") +
        "</p>";
    }
    box.innerHTML = html;
}

/** Global theoretical resources: forEach node (VM allocations vs physical
 *  capacity). Admin only (/api/host/stats is 403 for other roles). */
export async function paintGlobalResources(): Promise<void> {
  const box = document.getElementById("d-global");
  if (!box || ROLE !== "admin") return;
  const names = HVS.map((h) => h.name);
  if (!names.length) {
    box.innerHTML = '<p class="card-d">—</p>';
    return;
  }
  box.innerHTML = skelRows(3, 24);
  const rows = await Promise.all(
    names.map(async (n) => {
      try {
        const [vj, hj] = await Promise.all([
          api("/api/vms", { hv: n }) as Promise<{ vms: VM[] }>,
          api("/api/host/stats", { hv: n }) as Promise<HostStats>,
        ]);
        return { name: n, vms: vj.vms || [], cts: containersOf(vj), host: hj as HostStats | null, error: "" };
      } catch (e) {
        return { name: n, vms: [] as VM[], cts: [] as Container[], host: null as HostStats | null, error: e instanceof Error ? e.message : String(e) };
      }
    })
  );
  if (!document.getElementById("d-global")) return;
  let cpuA = 0, cpuT = 0, memA = 0, memT = 0, poolA = 0, poolT = 0;
  const ctAll = ctTotals(rows.flatMap((r) => r.cts));
  const per: string[] = [];
  for (const r of rows) {
    const aCpu = r.vms.reduce((s, v) => s + (v.cpu || 0), 0);
    const aMem = r.vms.reduce((s, v) => s + (v.maxMemKiB || 0), 0);
    cpuA += aCpu;
    memA += aMem;
    const cores = Number((r.host?.info && (r.host.info.CPU || r.host.info["CPU(s)"])) || 0) || 0;
    const totKiB = r.host?.mem.total || 0;
    cpuT += cores;
    memT += totKiB;
    const pc = r.host?.pool?.capacity || 0;
    const pu = r.host?.pool?.allocation || 0;
    poolA += pu;
    poolT += pc;
    per.push(
      '<div style="display:flex;justify-content:space-between;gap:8px;font-size:12px;color:var(--mut)"><span class="mono" style="overflow:hidden;text-overflow:ellipsis">' +
        esc(r.name) +
        "</span><span style=" +
        (r.error ? 'color:var(--danger-txt)' : "") +
        '>' +
        (r.error
          ? esc(t("d_node_unreach")) + " : " + esc(r.error)
          : "<b>" +
            aCpu +
            "</b>/" +
            (cores || "?") +
            " CPU · <b>" +
            (aMem / 1024 / 1024).toFixed(1) +
            "</b>/" +
            (totKiB ? (totKiB / 1024 / 1024).toFixed(1) : "?") +
            " " +
            memU().g +
            " · <b>" +
            (pu / 1073741824).toFixed(1) +
            "</b>/" +
            (pc ? (pc / 1073741824).toFixed(1) : "?") +
            " " +
            memU().g) +
        "</span></div>"
    );
  }
  const g = memU().g;
  box.innerHTML =
    '<div style="display:grid;gap:14px">' +
    bar(t("st_cpu"), cpuA + " / " + cpuT + " vCPU", cpuT ? (cpuA / cpuT) * 100 : 0) +
    bar(t("st_ram"), (memA / 1024 / 1024).toFixed(1) + " / " + (memT ? (memT / 1024 / 1024).toFixed(1) : "?") + " " + g, memT ? (memA / memT) * 100 : 0) +
    (poolT ? bar(t("hv_pool"), (poolA / 1073741824).toFixed(1) + " / " + (poolT / 1073741824).toFixed(1) + " " + g, (poolA / poolT) * 100) : "") +
    (ctAll.count
      ? '<p class="card-d" style="margin:0">' +
        ic("box") +
        " " +
        esc(
          tr("d_global_ct", {
            n: ctAll.count,
            cpu: ctAll.cpu,
            mem: ctAll.memMiB ? fmtMiB(ctAll.memMiB, memU()) : "—",
            used: fmtMiB(ctAll.memUsedMiB, memU()),
          })
        ) +
        "</p>"
      : "") +
    '<div style="display:grid;gap:3px;margin-top:2px">' +
    per.join("") +
    "</div></div>";
}

export function toastRefreshed(n: number): void {
  toast(t("msg_refreshed"), n + " " + t("msg_of"));
}
