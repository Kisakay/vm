import { ic, esc } from "../utils.js";
import { api } from "../api.js";
import { view, toast, skelPage, skelRows } from "../ui.js";
import { t, memU, fmtDur } from "../i18n/index.js";
import { chartSVG } from "../charts.js";
import type { Hypervisor, HostStats } from "../types.js";

interface HvTest {
  fingerprint: string | null;
  virshOk: boolean;
  sshOk: boolean;
  trusted: boolean;
  error: string;
}

/** Hypervisor nodes (admin): add, test, trust, enable, delete. */
export async function vHypervisors(): Promise<void> {
  stopAdv();
  view(skelPage());
  try {
    const j = (await api("/api/hypervisors")) as { hypervisors: Hypervisor[] };
    paintHvs(j.hypervisors || []);
  } catch (e) {
    view('<div class="card empty">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</div>");
  }
}

/** Advanced panel of a node: kernel, storage (donut), per-interface throughput.
 *  Short history accumulated while open (sample / 5s). */
let ADV_TIMER: number | null = null;
let ADV_NAME = "";
const ADV_HIST = new Map<string, { rx: number[]; tx: number[] }>();

function stopAdv(): void {
  if (ADV_TIMER !== null) {
    clearInterval(ADV_TIMER);
    ADV_TIMER = null;
  }
  ADV_NAME = "";
}

function advBar(label: string, value: string, pct: number): string {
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

function advDonut(used: number, total: number): string {
  const pct = total > 0 ? Math.min(100, (used / total) * 100) : 0;
  const r = 34;
  const c = 2 * Math.PI * r;
  return (
    '<svg viewBox="0 0 84 84" class="donut" role="img"><circle cx="42" cy="42" r="' +
    r +
    '" class="donut-bg"/><circle cx="42" cy="42" r="' +
    r +
    '" class="donut-fg" stroke-dasharray="' +
    ((pct / 100) * c).toFixed(1) +
    " " +
    c.toFixed(1) +
    '" transform="rotate(-90 42 42)"/><text x="42" y="47" text-anchor="middle" class="donut-t">' +
    Math.round(pct) +
    " %</text></svg>"
  );
}

const advFmtR = (v: number): string => (v >= 1000 ? (v / 1000).toFixed(1) + " Mbit/s" : v.toFixed(0) + " kbit/s");

async function paintAdv(name: string): Promise<void> {
  const box = document.getElementById("hvadv-box-" + name) as HTMLElement | null;
  if (!box || ADV_NAME !== name) return;
  try {
    const j = (await api("/api/host/stats", { hv: name })) as HostStats;
    if (ADV_NAME !== name || !document.getElementById("hvadv-box-" + name)) return;
    const totalMiB = Math.round((j.mem.total || 0) / 1024);
    const freeMiB = Math.round((j.mem.free || 0) / 1024);
    const cacheMiB = Math.round(((j.mem.buffers || 0) + (j.mem.cached || 0)) / 1024);
    const usedMiB = Math.max(0, totalMiB - freeMiB - cacheMiB);
    const cores = String((j.info && (j.info.CPU || j.info["CPU(s)"])) || "?");
    const ifs = [...((j.net && j.net.ifaces) || [])].sort((a, b) => b.rxRate + b.txRate - (a.rxRate + a.txRate));
    let html =
      '<div class="adv-grid">' +
      '<div class="adv-main"><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px">' +
      (j.uptime && j.uptime.kernel ? '<span class="badge mono">' + esc(j.uptime.kernel) + "</span>" : "") +
      (j.uptime ? '<span class="badge">' + t("hv_uptime") + " · " + esc(fmtDur(j.uptime.sec || 0)) + "</span>" : "") +
      "</div>" +
      '<div style="display:grid;gap:10px">' +
      advBar(t("hv_cpu") + " · " + esc(cores) + " " + t("hv_cores"), (j.cpuPct || 0).toFixed(1) + " %", j.cpuPct || 0) +
      advBar(
        t("hv_mem"),
        (usedMiB / 1024).toFixed(1) + " / " + (totalMiB / 1024).toFixed(1) + " " + memU().g,
        totalMiB ? (usedMiB / totalMiB) * 100 : 0
      );
    if (j.pool) {
      const pc = j.pool.capacity / 1073741824;
      const pu = j.pool.allocation / 1073741824;
      html += advBar(t("hv_pool"), pu.toFixed(1) + " / " + pc.toFixed(1) + " " + memU().g, pc ? (pu / pc) * 100 : 0);
    }
    html +=
      "</div></div>" +
      '<div class="adv-donut"><b>' +
      t("hv_storage") +
      "</b>" +
      (j.pool ? advDonut(j.pool.allocation, j.pool.capacity) : '<p class="card-d">—</p>') +
      (j.pool
        ? '<small class="mono" style="color:var(--mut)">' +
          (j.pool.allocation / 1073741824).toFixed(1) +
          " / " +
          (j.pool.capacity / 1073741824).toFixed(1) +
          " " +
          memU().g +
          "</small>"
        : "") +
      "</div></div>";
    if (ifs.length) {
      html += '<b style="display:block;margin:12px 0 8px;font-size:13px">' + t("hv_net") + "</b>" + '<div class="adv-ifaces">';
      ifs.slice(0, 8).forEach((f, i) => {
        const key = name + ":" + f.name;
        let h = ADV_HIST.get(key);
        if (!h) {
          h = { rx: [], tx: [] };
          ADV_HIST.set(key, h);
        }
        h.rx.push((f.rxRate * 8) / 1000);
        h.tx.push((f.txRate * 8) / 1000);
        while (h.rx.length > 72) h.rx.shift();
        while (h.tx.length > 72) h.tx.shift();
        const gid = "hvi" + i + f.name.replace(/[^a-z0-9]/gi, "");
        html +=
          '<div class="chart"><div class="chead"><span class="mono">' +
          esc(f.name) +
          '</span><span style="margin-left:auto;white-space:nowrap">↓' +
          advFmtR((f.rxRate * 8) / 1000) +
          " ↑" +
          advFmtR((f.txRate * 8) / 1000) +
          "</span></div>" +
          '<div class="cbody">' +
          chartSVG(gid, [
            { values: h.rx, color: "#6ee7b7", label: "rx" },
            { values: h.tx, color: "#7dd3fc", label: "tx" },
          ], { fmt: advFmtR, windowSec: 360, nowLabel: t("chart_now"), emptyLabel: t("chart_empty") }) +
          "</div></div>";
      });
      html += "</div>";
      for (const k of [...ADV_HIST.keys()]) {
        if (!k.startsWith(name + ":") && ADV_HIST.size > 40) ADV_HIST.delete(k);
      }
    }
    box.innerHTML = html;
  } catch (e) {
    box.innerHTML = '<p class="card-d">' + esc(e instanceof Error ? e.message : String(e)) + "</p>";
  }
}

function toggleAdv(name: string): void {
  const row = document.getElementById("hvadv-" + name) as HTMLElement | null;
  if (ADV_NAME === name) {
    if (row) row.style.display = "none";
    stopAdv();
    return;
  }
  if (ADV_NAME) {
    const prev = document.getElementById("hvadv-" + ADV_NAME) as HTMLElement | null;
    if (prev) prev.style.display = "none";
  }
  stopAdv();
  ADV_NAME = name;
  if (row) row.style.display = "";
  const box = document.getElementById("hvadv-box-" + name) as HTMLElement | null;
  if (box) box.innerHTML = skelRows(3, 40);
  // Prefill from background DB history, then paint live on top (fallback: live only).
  void loadAdvHistory(name).finally(() => {
    if (ADV_NAME === name) void paintAdv(name);
  });
  ADV_TIMER = window.setInterval(() => {
    // Page left: stop instead of ticking forever on a vanished panel.
    if (!document.getElementById("hvadv-box-" + name)) {
      stopAdv();
      return;
    }
    if (!document.hidden && ADV_NAME === name) void paintAdv(name);
  }, 5000);
}

/** Prefills per-iface graphs from the background host_net history. */
async function loadAdvHistory(name: string): Promise<void> {
  try {
    const j = (await api("/api/host/net-history?range=live", { hv: name })) as {
      ifaces: Array<{ name: string; rx: number[]; tx: number[] }>;
    };
    if (ADV_NAME !== name) return;
    for (const f of j.ifaces || []) {
      ADV_HIST.set(name + ":" + f.name, { rx: (f.rx || []).slice(-72), tx: (f.tx || []).slice(-72) });
    }
  } catch {
    /* history disabled/empty: live samples fill in */
  }
}

function paintHvs(list: Hypervisor[]): void {
  view(
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("server") +
      t("hvs_title") +
      '</h2><p class="card-d">' +
      t("hv_d") +
      "</p></div>" +
      '<div class="card-c"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<input id="hv-name" class="inp mono" style="flex:1;min-width:120px" maxlength="32" autocomplete="off" placeholder="' +
      t("hv_name") +
      '">' +
      '<input id="hv-uri" class="inp mono" style="flex:2;min-width:200px" autocomplete="off" spellcheck="false" placeholder="qemu+ssh://root@192.168.50.11/system">' +
      '<input id="hv-ssh" class="inp mono" style="flex:1;min-width:140px" autocomplete="off" placeholder="root@192.168.50.11">' +
      '<input id="hv-pool" class="inp mono" style="flex:1;min-width:100px" autocomplete="off" placeholder="default">' +
      '<button class="btn btn-default btn-sm" id="hv-create">' +
      ic("plus") +
      t("hv_add") +
      "</button></div>" +
      '<div id="hv-new" style="margin-top:8px"></div></div></div>' +
      '<div class="card" style="margin-top:14px"><div class="card-c"><div class="tblwrap"><table class="tbl"><tr><th>' +
      t("hv_name") +
      "</th><th>" +
      t("hv_uri") +
      "</th><th>" +
      t("hvs_pool") +
      "</th><th>" +
      t("hv_state") +
      "</th><th></th></tr>" +
      list
        .map(
          (h) =>
            "<tr" +
            (h.active === 0 ? ' style="opacity:.55"' : "") +
            '><td class="mono"><b>' +
            esc(h.name) +
            "</b></td><td>" +
            '<div class="mono" style="font-size:12px">' +
            esc(h.host ?? (h.remote ? "?" : "local")) +
            '</div><div class="mono" style="font-size:11px;color:var(--faint);word-break:break-all">' +
            esc(h.uri ?? "") +
            "</div></td><td>" +
            esc(h.pool) +
            "</td><td>" +
            (h.active === 0
              ? '<span class="hv-live off"><span class="node-heart off" aria-hidden="true"><svg class="ic"><use href="#i-heart"/></svg></span>' + t("hv_inactive") + "</span>"
              : '<span class="hv-live"><span class="node-heart" aria-hidden="true"><svg class="ic"><use href="#i-heart"/></svg></span>' + t("hv_active") + "</span>") +
            '</td><td style="white-space:nowrap"><button class="btn btn-outline btn-sm" data-hvadv="' +
            esc(h.name) +
            '">' +
            ic("gauge") +
            t("hv_adv") +
            '</button> <button class="btn btn-outline btn-sm" data-hvtest="' +
            esc(h.name) +
            '">' +
            t("hv_test") +
            '</button> <button class="btn btn-ghost btn-sm" data-hvedit="' +
            esc(h.name) +
            '" title="' +
            t("hv_edit") +
            '">' +
            ic("settings") +
            "</button> " +
            (h.active === 0
              ? '<button class="btn btn-ghost btn-sm" data-hvon="' + esc(h.name) + '">' + ic("check") + "</button>"
              : '<button class="btn btn-ghost btn-sm" data-hvoff="' + esc(h.name) + '">' + ic("ban") + "</button>") +
            ' <button class="btn btn-ghost btn-sm" data-hvdel="' +
            esc(h.name) +
            '" title="' +
            t("hv_delete") +
            '">' +
            ic("trash-2") +
            "</button></td></tr>" +
            '<tr id="hvtest-' +
            esc(h.name) +
            '" style="display:none"><td colspan="5"><div id="hvtest-box-' +
            esc(h.name) +
            '"></div></td></tr>' +
            '<tr id="hvadv-' +
            esc(h.name) +
            '" style="display:none"><td colspan="5"><div id="hvadv-box-' +
            esc(h.name) +
            '"></div></td></tr>' +
            '<tr id="hvform-' +
            esc(h.name) +
            '" style="display:none"><td colspan="5"><div class="frow" data-hvform="' +
            esc(h.name) +
            '">' +
            '<label class="lbl">' +
            t("hv_name") +
            '<br><input class="inp mono" data-hvname maxlength="32" value="' +
            esc(h.name) +
            '"></label>' +
            '<label class="lbl">' +
            t("hv_uri") +
            '<br><input class="inp mono" data-hvuri style="min-width:220px" value="' +
            esc(h.uri ?? "") +
            '"></label>' +
            '<label class="lbl">' +
            t("hv_ssh") +
            '<br><input class="inp mono" data-hvssh value="' +
            esc(h.ssh ?? "") +
            '"></label>' +
            '<label class="lbl">' +
            t("hvs_pool") +
            '<br><input class="inp mono" data-hvpool value="' +
            esc(h.pool) +
            '"></label>' +
            '<button class="btn btn-default btn-sm" data-hvsave>' +
            ic("check") +
            t("users_save") +
            "</button></div></td></tr>"
        )
        .join("") +
      "</table></div>" +
      '<div style="margin-top:10px"><button class="btn btn-outline btn-sm" id="hv-reload">' +
      ic("refresh-cw") +
      t("hv_reload") +
      "</button></div></div></div>"
  );
  bindHvs(list);
}

function hvId(list: Hypervisor[], name: string): string {
  return list.find((h) => h.name === name)?.id ?? "";
}

function bindHvs(list: Hypervisor[]): void {
  document.querySelectorAll("[data-hvadv]").forEach((b) =>
    b.addEventListener("click", () => toggleAdv(b.getAttribute("data-hvadv") || ""))
  );
  document.getElementById("hv-create")?.addEventListener("click", async () => {
    const g = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? "";
    try {
      await api("/api/hypervisors", {
        method: "POST",
        body: JSON.stringify({ name: g("hv-name"), uri: g("hv-uri"), ssh: g("hv-ssh"), pool: g("hv-pool") || "default" }),
      });
      toast(t("hv_saved"));
      vHypervisors();
    } catch (e) {
      toast(t("hv_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  document.getElementById("hv-reload")?.addEventListener("click", async () => {
    try {
      await api("/api/hypervisors/reload", { method: "POST" });
      toast(t("hv_reloaded"));
      vHypervisors();
    } catch (e) {
      toast(t("hv_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  document.querySelectorAll("[data-hvtest]").forEach((b) =>
    b.addEventListener("click", async () => {
      const name = b.getAttribute("data-hvtest") || "";
      const id = hvId(list, name);
      const row = document.getElementById("hvtest-" + name);
      const box = document.getElementById("hvtest-box-" + name);
      if (row) row.style.display = "";
      if (box) box.innerHTML = skelRows(2, 40);
      try {
        const j = (await api("/api/hypervisors/" + encodeURIComponent(id) + "/test", { method: "POST" })) as { test: HvTest };
        const tst = j.test;
        if (box) {
          box.innerHTML =
            '<p class="card-d">' +
            (tst.virshOk && tst.sshOk ? t("hv_test_ok") : t("hv_fail")) +
            (tst.error ? " : " + esc(tst.error) : "") +
            "</p>" +
            (tst.fingerprint
              ? '<p class="mono" style="word-break:break-all;font-size:12px">' +
                t("hv_fp") +
                " : " +
                esc(tst.fingerprint) +
                (tst.trusted ? " ✓" : "") +
                "</p>" +
                (tst.trusted
                  ? ""
                  : '<button class="btn btn-default btn-sm" data-hvtrust="' +
                    esc(id) +
                    '" data-hvfp="' +
                    esc(tst.fingerprint) +
                    '">' +
                    t("hv_trust") +
                    "</button>")
              : "");
          box.querySelectorAll("[data-hvtrust]").forEach((tb) =>
            tb.addEventListener("click", async () => {
              try {
                await api("/api/hypervisors/" + encodeURIComponent(tb.getAttribute("data-hvtrust") || "") + "/trust", {
                  method: "POST",
                  body: JSON.stringify({ fingerprint: tb.getAttribute("data-hvfp") || "" }),
                });
                toast(t("hv_trusted"));
                vHypervisors();
              } catch (e) {
                toast(t("hv_fail"), e instanceof Error ? e.message : String(e), false);
              }
            })
          );
        }
      } catch (e) {
        if (box) box.innerHTML = '<p class="card-d">' + esc(e instanceof Error ? e.message : String(e)) + "</p>";
      }
    })
  );
  document.querySelectorAll("[data-hvedit]").forEach((b) =>
    b.addEventListener("click", () => {
      const row = document.getElementById("hvform-" + (b.getAttribute("data-hvedit") || ""));
      if (row) row.style.display = row.style.display === "none" ? "" : "none";
    })
  );
  document.querySelectorAll("[data-hvsave]").forEach((b) =>
    b.addEventListener("click", async () => {
      const wrap = b.closest("[data-hvform]");
      const name = wrap?.getAttribute("data-hvform") || "";
      const id = hvId(list, name);
      const q = (sel: string) => wrap?.querySelector<HTMLInputElement>(sel)?.value.trim() ?? "";
      try {
        await api("/api/hypervisors/" + encodeURIComponent(id), {
          method: "PUT",
          body: JSON.stringify({ name: q("[data-hvname]"), uri: q("[data-hvuri]"), ssh: q("[data-hvssh]"), pool: q("[data-hvpool]") }),
        });
        toast(t("hv_saved"));
        vHypervisors();
      } catch (e) {
        toast(t("hv_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
  document.querySelectorAll("[data-hvon]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await api("/api/hypervisors/" + encodeURIComponent(hvId(list, b.getAttribute("data-hvon") || "")), {
          method: "PUT",
          body: JSON.stringify({ active: true }),
        });
        toast(t("hv_trusted"));
        vHypervisors();
      } catch (e) {
        toast(t("hv_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
  document.querySelectorAll("[data-hvoff]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await api("/api/hypervisors/" + encodeURIComponent(hvId(list, b.getAttribute("data-hvoff") || "")), {
          method: "PUT",
          body: JSON.stringify({ active: false }),
        });
        toast(t("hv_saved"));
        vHypervisors();
      } catch (e) {
        toast(t("hv_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
  document.querySelectorAll("[data-hvdel]").forEach((b) =>
    b.addEventListener("click", async () => {
      const name = b.getAttribute("data-hvdel") || "";
      if (!confirm(t("hv_delete_q"))) return;
      try {
        await api("/api/hypervisors/" + encodeURIComponent(hvId(list, name)), { method: "DELETE" });
        toast(t("hv_deleted"));
        vHypervisors();
      } catch (e) {
        toast(t("hv_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
}
