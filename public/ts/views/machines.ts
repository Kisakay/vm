import { ic, esc, mib, osIcon } from "../utils.js";
import { VM_CACHE, PENDING_CACHE, SELECT, MACH_Q, MACH_VIEW, MACH_SORT, MACH_OWNER, ROLE, EMAIL, setMachQuery, setMachView, setMachSort, setMachOwner } from "../store.js";
import { fetchVMs, api } from "../api.js";
import { view, toast, expiryBadge, emptyInner, stateBadge, skelCards } from "../ui.js";
import { t, memU } from "../i18n/index.js";
import { onLiveVms } from "../live.js";
import { go, viewAlive } from "../nav.js";
import { displayLabel } from "../format.js";
import { askAct, openConsole } from "../actions.js";
import type { VM, PendingVm } from "../types.js";

export async function vMachines(): Promise<void> {
  view(
    '<div class="toolbar"><div class="search">' +
      ic("search") +
      '<input id="q" class="inp" placeholder="' +
      t("filter") +
      '" value="' +
      esc(MACH_Q) +
      '"></div>' +
      '<div class="seg"><button id="v-grid" title="grid">' +
      ic("layout-grid") +
      '</button><button id="v-table" title="table">' +
      ic("list") +
      "</button></div>" +
      '<div class="seg needs-admin" id="owner-seg"><button id="o-all">' +
      t("f_own_all") +
      '</button><button id="o-mine">' +
      t("f_own_mine") +
      '</button><button id="o-others">' +
      t("f_own_others") +
      "</button></div>" +
      '<span style="flex:1"></span><button class="btn btn-default btn-sm needs-admin" data-go="#/create">' +
      ic("plus") +
      t("create") +
      "</button></div>" +
      '<div id="cards" class="grid" aria-busy="true">' +
      skelCards(3) +
      "</div>"
  );
  const q = document.getElementById("q");
  q?.addEventListener("input", () => {
    setMachQuery((q as HTMLInputElement).value);
    paintMachines();
  });
  document.getElementById("v-grid")?.addEventListener("click", () => {
    setMachView("grid");
    paintMachines();
  });
  document.getElementById("v-table")?.addEventListener("click", () => {
    setMachView("table");
    paintMachines();
  });
  document.getElementById("o-all")?.addEventListener("click", () => {
    setMachOwner("all");
    paintMachines();
  });
  document.getElementById("o-mine")?.addEventListener("click", () => {
    setMachOwner("mine");
    paintMachines();
  });
  document.getElementById("o-others")?.addEventListener("click", () => {
    setMachOwner("others");
    paintMachines();
  });
  paintViewSeg();
  const alive = viewAlive();
  try {
    await fetchVMs();
    // Left the list meanwhile: no paint, and above all no live subscription
    // leaking into the next view (clearLiveSubs already ran for it).
    if (!alive()) return;
    paintMachines();
    // Live updates (global WS channel, HTTP fallback): no polling here.
    onLiveVms(() => paintMachines());
  } catch (e) {
    if (!alive()) return;
    const box = document.getElementById("cards");
    if (box) box.innerHTML = '<div class="card empty">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</div>";
  }
}

function paintViewSeg(): void {
  const g = document.getElementById("v-grid");
  const tb = document.getElementById("v-table");
  if (!g || !tb) return;
  g.classList.toggle("on", MACH_VIEW === "grid");
  tb.classList.toggle("on", MACH_VIEW === "table");
}

export function paintMachines(): void {
  if (MACH_VIEW === "table") paintTable();
  else paintCards();
  paintViewSeg();
  paintOwnerSeg();
  paintBulk();
}

/** Admin owner scope segmented control (hidden for other roles via .needs-admin). */
function paintOwnerSeg(): void {
  const all = document.getElementById("o-all");
  if (!all) return;
  all.classList.toggle("on", MACH_OWNER === "all");
  document.getElementById("o-mine")?.classList.toggle("on", MACH_OWNER === "mine");
  document.getElementById("o-others")?.classList.toggle("on", MACH_OWNER === "others");
}

/** RAM: real usage (balloon) on a running VM, allocation otherwise.
 *  (When stopped, libvirt reports Used = Max: showing the allocation is the only honest figure.) */
function memUseHtml(v: VM, bar: boolean): string {
  const max = mib(v.maxMemKiB);
  const unit = memU().m;
  if (!/running/i.test(v.state) || !(v.maxMemKiB > 0)) {
    return "<b>" + max + "</b> " + unit;
  }
  const used = mib(Math.max(0, v.usedMemKiB || 0));
  const pct = Math.min(100, Math.round((used / Math.max(1, max)) * 100));
  const cls = pct > 85 ? "crit" : pct > 60 ? "warn" : "";
  return (
    '<span title="' + pct + ' %"><b>' + used + "</b> / " + max + " " + unit + "</span>" +
    (bar ? '<span class="bar membar ' + cls + '"><i style="width:' + pct + '%"></i></span>' : "")
  );
}

function sortVal(v: VM, k: string): string | number {  if (k === "cpu") return v.cpu || 0;
  if (k === "mem") return v.maxMemKiB || 0;
  if (k === "state") return /running/i.test(v.state) ? 0 : 1;
  if (k === "os") return ((v.os || { label: "" }).label || "").toLowerCase();
  return v.name.toLowerCase();
}

/** Admin owner scope: only applies when the backend sends owner info (admin role).
 *  "mine" = assigned to my account email, "others" = everything else (incl. unassigned). */
function inOwnerScope(v: VM): boolean {
  if (ROLE !== "admin" || MACH_OWNER === "all") return true;
  const me = (EMAIL || "").toLowerCase();
  if (!me) return true;
  const mine = (v.owner || "").toLowerCase() === me;
  return MACH_OWNER === "mine" ? mine : !mine;
}

export function filteredVMs(): VM[] {
  const q = (MACH_Q || "").toLowerCase();
  const vms = VM_CACHE.filter(
    (v) => (v.name.toLowerCase().indexOf(q) !== -1 || (v.description || "").toLowerCase().indexOf(q) !== -1) && inOwnerScope(v)
  );
  const k = MACH_SORT.key;
  const d = MACH_SORT.dir;
  vms.sort((a, b) => {
    const x = sortVal(a, k);
    const y = sortVal(b, k);
    return (x < y ? -1 : x > y ? 1 : 0) * d;
  });
  return vms;
}

function filteredPending(): PendingVm[] {
  const q = (MACH_Q || "").toLowerCase();
  return PENDING_CACHE.filter((p) => p.display.toLowerCase().indexOf(q) !== -1 || (p.description || "").toLowerCase().indexOf(q) !== -1);
}

/** "Pending setup" cards (above the list, in both modes). */
function paintPending(host: HTMLElement): void {
  const list = filteredPending();
  // Nothing pending: no wrapper at all (an empty grid item used to take the
  // first cell of #cards, shifting every VM card one column to the right).
  if (!list.length) return;
  const wrap = document.createElement("div");
  wrap.className = "grid";
  // Full-width row above the VM cards (it is itself a grid item of #cards).
  wrap.style.gridColumn = "1 / -1";
  list.forEach((p) => {
    const el = document.createElement("div");
    el.className = "card vmcard";
    el.style.display = "flex";
    el.style.flexDirection = "column";
    el.innerHTML =
      '<div class="card-h" style="display:flex;gap:10px;align-items:flex-start">' +
      '<div style="flex:1;min-width:0"><h2 class="card-t">' +
      ic("clock") +
      '<span class="mono" style="overflow:hidden;text-overflow:ellipsis">' +
      esc(p.display) +
      "</span></h2>" +
      '<div style="margin-top:9px;display:flex;gap:7px;flex-wrap:wrap"><span class="badge">' +
      t("w_delegate_on") +
      "</span>" +
      expiryBadge(p.expiresAt) +
      "</div>" +
      (p.description ? '<p class="card-d" style="margin-top:8px">' + esc(p.description) + "</p>" : "") +
      "</div></div>" +
      '<div class="card-c" style="padding-top:12px">' +
      '<div class="spec">' +
      ic("cpu") +
      "<span><b>" +
      p.cpu +
      "</b> vCPU · <b>" +
      Math.round(p.mem / 1024) +
      "</b> G · <b>" +
      p.disk +
      "G</b></span></div></div>" +
      '<div class="card-f" style="margin-top:auto"><button class="btn btn-default btn-sm needs-owner" data-setup="' +
      esc(p.id) +
      '">' +
      ic("plus") +
      t("pend_setup") +
      '</button><button class="btn btn-ghost btn-sm needs-owner" data-penddel="' +
      esc(p.id) +
      '" title="' +
      t("del_go") +
      '">' +
      ic("trash-2") +
      "</button></div>";
    el.querySelector("[data-setup]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      go("#/setup/" + encodeURIComponent(p.id));
    });
    el.querySelector("[data-penddel]")?.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        await api("/api/vms/pending/" + encodeURIComponent(p.id), { method: "DELETE" });
        toast(t("pend_cancelled"));
        await fetchVMs();
        paintMachines();
      } catch (e) {
        toast(t("msg_err"), e instanceof Error ? e.message : String(e), false);
      }
    });
    wrap.appendChild(el);
  });
  host.appendChild(wrap);
}

export function paintCards(): void {
  const box = document.getElementById("cards");
  if (!box) return;
  box.className = "grid";
  box.innerHTML = "";
  paintPending(box);
  const vms = filteredVMs();
  if (!vms.length && !filteredPending().length) {
    box.className = "";
    box.innerHTML =
      '<div class="card empty">' +
      emptyInner(
        "monitor",
        t("none_vm"),
        t("none_vm_d"),
        '<button class="btn btn-default btn-sm needs-admin" data-empty-create>' +
          ic("plus") +
          t("create") +
          "</button>"
      ) +
      "</div>";
    box.querySelector("[data-empty-create]")?.addEventListener("click", () => go("#/create"));
    return;
  }
  vms.forEach((v) => {
    const running = /running/i.test(v.state);
    const os = v.os || { family: "other", label: "?" };
    const el = document.createElement("div");
    el.className = "card vmcard" + (SELECT[v.name] ? " sel" : "");
    el.style.display = "flex";
    el.style.flexDirection = "column";
    el.innerHTML =
      '<div class="card-h" style="display:flex;gap:10px;align-items:flex-start">' +
      '<input type="checkbox" class="chk" data-sel="' +
      esc(v.name) +
      '"' +
      (SELECT[v.name] ? " checked" : "") +
      ' style="margin-top:4px">' +
      '<div style="flex:1;min-width:0"><h2 class="card-t">' +
      ic(osIcon(os.family)) +
      '<span class="mono" style="overflow:hidden;text-overflow:ellipsis">' +
      esc(v.name) +
      "</span></h2>" +
      '<div style="margin-top:9px;display:flex;gap:7px;flex-wrap:wrap">' +
      stateBadge(v.state) +
      '<span class="badge">' +
      esc(os.label) +
      "</span>" +
      expiryBadge(v.expiresAt) +
      "</div>" +
      (v.description ? '<p class="card-d" style="margin:8px 0 0;overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical">' + esc(v.description) + "</p>" : "") +
      "</div></div>" +
      '<div class="card-c" style="padding-top:12px">' +
      '<div class="spec">' +
      ic("cpu") +
      "<span><b>" +
      v.cpu +
      "</b> vCPU</span></div>" +
      '<div class="spec">' +
      ic("memory-stick") +
      '<span class="memuse">' +
      memUseHtml(v, true) +
      "</span></div></div>" +
      '<div class="card-f" style="margin-top:auto"><button class="btn btn-secondary btn-sm" data-open="' +
      esc(v.name) +
      '">' +
      ic("info") +
      t("details") +
      "</button>" +
      (running
        ? '<button class="btn btn-outline btn-sm needs-owner" data-act="shutdown" data-vm="' +
          esc(v.name) +
          '">' +
          ic("power") +
          t("stop") +
          "</button>"
        : '<button class="btn btn-default btn-sm needs-owner" data-act="start" data-vm="' +
          esc(v.name) +
          '">' +
          ic("play") +
          t("start") +
          "</button>") +
      "</div>";
    // [data-open] is wired once in bindCards (a 2nd handler here navigated twice:
    // double route() → two detail renders racing, one stats socket leaked).
    el.addEventListener("click", (ev) => {
      const tgt = ev.target as HTMLElement;
      if (tgt.closest("button") || tgt.closest("input")) return;
      go("#/vm/" + encodeURIComponent(v.name));
    });
    box.appendChild(el);
  });
  bindCards(box);
}

export function paintTable(): void {
  const box = document.getElementById("cards");
  if (!box) return;
  box.className = "";
  box.innerHTML = "";
  const pend = filteredPending();
  const vms = filteredVMs();
  const th = (k: string, l: string): string => {
    const a = MACH_SORT.key === k ? (MACH_SORT.dir === 1 ? " ▲" : " ▼") : "";
    return '<th class="sortable" data-sort="' + k + '">' + l + a + "</th>";
  };
  // Pending setups (delegated) as table rows - never grid cards in table mode.
  const pendRows = pend
    .map(
      (p) =>
        "<tr>" +
        "<td></td>" +
        '<td><span style="display:flex;align-items:center;gap:9px">' +
        ic("clock") +
        '<b class="mono">' +
        esc(p.display) +
        "</b></span>" +
        (p.description ? '<div style="font-size:12px;color:var(--faint)">' + esc(p.description) + "</div>" : "") +
        "</td>" +
        '<td><span class="badge">' +
        t("w_delegate_on") +
        "</span> " +
        expiryBadge(p.expiresAt) +
        "</td>" +
        '<td class="mono">' +
        p.cpu +
        '</td><td class="mono">' +
        Math.round(p.mem / 1024) +
        " " +
        memU().g +
        "</td><td></td>" +
        '<td style="white-space:nowrap"><button class="btn btn-ghost btn-sm needs-owner" data-setup="' +
        esc(p.id) +
        '">' +
        ic("plus") +
        t("pend_setup") +
        "</button> " +
        '<button class="btn btn-ghost btn-sm needs-owner" data-penddel="' +
        esc(p.id) +
        '" title="' +
        t("del_go") +
        '">' +
        ic("trash-2") +
        "</button></td></tr>"
    )
    .join("");
  const rows =
    pendRows +
    vms
    .map((v) => {
      const running = /running/i.test(v.state);
      const os = v.os || { family: "other", label: "?" };
      const gl = displayLabel(v.graphics);
      const g = gl ? '<span class="badge">' + esc(gl) + "</span>" : "";
      return (
        "<tr><td>" +
        '<input type="checkbox" class="chk" data-sel="' +
        esc(v.name) +
        '"' +
        (SELECT[v.name] ? " checked" : "") +
        "></td>" +
        '<td><span style="display:flex;align-items:center;gap:9px">' +
        ic(osIcon(os.family)) +
        '<b class="mono">' +
        esc(v.name) +
        "</b></span></td>" +
        "<td>" +
        stateBadge(v.state) +
        ' <span class="badge">' +
        esc(os.label) +
        "</span></td>" +
        '<td class="mono">' +
        v.cpu +
        '</td><td class="mono">' +
        memUseHtml(v, false) +
        "</td><td>" +
        g +
        '</td><td style="white-space:nowrap"><button class="btn btn-ghost btn-sm" data-open="' +
        esc(v.name) +
        '">' +
        ic("info") +
        t("details") +
        "</button> " +
        (running
          ? '<button class="btn btn-ghost btn-sm needs-owner" data-act="shutdown" data-vm="' +
            esc(v.name) +
            '" title="' +
            t("stop") +
            '">' +
            ic("power") +
            "</button>"
          : '<button class="btn btn-ghost btn-sm needs-owner" data-act="start" data-vm="' +
            esc(v.name) +
            '" title="' +
            t("start") +
            '">' +
            ic("play") +
            "</button>") +
        ' <button class="btn btn-ghost btn-sm needs-owner" data-console="' +
        esc(v.name) +
        '" title="Console">' +
        ic("monitor") +
        "</button></td></tr>"
      );
    })
    .join("");
  const card = document.createElement("div");
  card.className = "card mach-tbl";
  card.innerHTML =
    '<div class="tblwrap"><table class="tbl"><tr><th><input type="checkbox" class="chk" id="sel-all"></th>' +
    th("name", t("col_vm")) +
    th("state", t("col_state")) +
    th("cpu", t("col_cpu")) +
    th("mem", t("col_ram")) +
    "<th>" +
    t("col_display") +
    "</th><th></th></tr>" +
    (rows ||
      '<tr><td colspan="7"><div class="tempty">' +
        emptyInner(
          "monitor",
          t("none_vm"),
          t("none_vm_d"),
          '<button class="btn btn-default btn-sm needs-admin" data-empty-create>' +
            ic("plus") +
            t("create") +
            "</button>"
        ) +
        "</div></td></tr>") +
    "</table></div>";
  box.appendChild(card);
  box.querySelectorAll("[data-sort]").forEach((h) => {
    h.addEventListener("click", () => {
      setMachSort(h.getAttribute("data-sort") || "name");
      paintMachines();
    });
  });
  const all = document.getElementById("sel-all") as HTMLInputElement | null;
  if (all) {
    all.addEventListener("click", () => {
      const on = all.checked;
      filteredVMs().forEach((v) => {
        if (on) SELECT[v.name] = true;
        else delete SELECT[v.name];
      });
      paintMachines();
    });
  }
  box.querySelectorAll("[data-setup]").forEach((b) => {
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      go("#/setup/" + encodeURIComponent(b.getAttribute("data-setup") || ""));
    });
  });
  box.querySelectorAll("[data-penddel]").forEach((b) => {
    b.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      try {
        await api("/api/vms/pending/" + encodeURIComponent(b.getAttribute("data-penddel") || ""), { method: "DELETE" });
        toast(t("pend_cancelled"));
        await fetchVMs();
        paintMachines();
      } catch (e) {
        toast(t("msg_err"), e instanceof Error ? e.message : String(e), false);
      }
    });
  });
  bindCards(box);
}

function bindCards(box: HTMLElement): void {
  box.querySelector("[data-empty-create]")?.addEventListener("click", () => go("#/create"));
  box.querySelectorAll("[data-sel]").forEach((c) => {
    c.addEventListener("change", () => {
      const key = c.getAttribute("data-sel") || "";
      const checked = (c as HTMLInputElement).checked;
      if (checked) SELECT[key] = true;
      else delete SELECT[key];
      paintBulk();
      const card = c.closest(".vmcard");
      if (card) card.classList.toggle("sel", checked);
    });
  });
  box.querySelectorAll("[data-open]").forEach((b) => {
    if (b.tagName !== "BUTTON") return;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      go("#/vm/" + encodeURIComponent(b.getAttribute("data-open") || ""));
    });
  });
  box.querySelectorAll("[data-act]").forEach((b) => {
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      askAct(b.getAttribute("data-vm") || "", b.getAttribute("data-act") || "");
    });
  });
  box.querySelectorAll("[data-console]").forEach((b) => {
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openConsole(b.getAttribute("data-console") || "");
    });
  });
}

export function paintBulk(): void {
  // Purge vanished VMs (deleted / other hypervisor): else the counter lies.
  const alive = new Set(VM_CACHE.map((v) => v.name));
  for (const k of Object.keys(SELECT)) {
    if (!SELECT[k] || !alive.has(k)) delete SELECT[k];
  }
  const n = Object.keys(SELECT).length;
  const bar = document.getElementById("bulkbar");
  if (!bar) return;
  // The bar only makes sense on the machines list.
  const onMachines = (location.hash || "").startsWith("#/machines") || (location.hash || "") === "" || (location.hash || "") === "#";
  bar.classList.toggle("show", n > 0 && onMachines);
  bar.setAttribute("aria-hidden", n > 0 && onMachines ? "false" : "true");
  const lbl = document.getElementById("bulk-n");
  if (lbl) lbl.textContent = String(n);
  // "Select all" checkbox: checked / indeterminate per the real selection.
  const all = document.getElementById("sel-all") as HTMLInputElement | null;
  if (all) {
    const ids = filteredVMs().map((v) => v.name);
    const sel = ids.filter((id) => SELECT[id]).length;
    all.checked = ids.length > 0 && sel === ids.length;
    all.indeterminate = sel > 0 && sel < ids.length;
  }
}

/** Hides the bar outside the list (navigation) without losing the selection. */
export function hideBulk(): void {
  document.getElementById("bulkbar")?.classList.remove("show");
}
