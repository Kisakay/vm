import { ic, esc } from "../utils.js";
import { api } from "../api.js";
import { view, toast, logA, skelRows, emptyLine, errLine } from "../ui.js";
import { t } from "../i18n/index.js";
import type { VirtNet } from "../types.js";

export async function vNetworks(): Promise<void> {
  view(
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("network") +
      t("net_title") +
      "</h2>" +
      '<p class="card-d">' +
      t("net_hint") +
      "</p></div>" +
      '<div class="card-c"><div style="display:flex;gap:8px;flex-wrap:wrap" class="needs-admin">' +
      '<input id="net-name" class="inp mono" placeholder="dmz" style="width:170px">' +
      '<input id="net-subnet" class="inp mono" placeholder="192.168.100.0/24" style="width:200px">' +
      '<button class="btn btn-outline btn-sm" id="net-go">' +
      ic("plus") +
      t("net_create") +
      "</button></div></div>" +
      '<div class="card-c" id="net-list">' +
      skelRows(2, 52) +
      "</div></div>"
  );
  document.getElementById("net-go")?.addEventListener("click", createNet);
  await refreshNets();
}

async function refreshNets(): Promise<void> {
  const box = document.getElementById("net-list");
  if (!box) return;
  try {
    const j = (await api("/api/networks")) as { networks: VirtNet[] };
    const list = j.networks || [];
    box.innerHTML = list.length
      ? '<div class="tblwrap"><table class="tbl"><tr><th>' +
        t("net_col_name") +
        "</th><th>" +
        t("col_state") +
        "</th><th>Autostart</th><th></th></tr>" +
        list
          .map((n) => {
            const on = n.state === "active";
            return (
              "<tr><td><b class=\"mono\">" +
              esc(n.name) +
              "</b></td>" +
              '<td><span class="badge' +
              (on ? " badge-ok" : "") +
              '">' +
              esc(n.state) +
              "</span></td>" +
              "<td>" +
              (n.autostart ? t("autostart_on") : t("autostart_off")) +
              "</td>" +
              '<td style="white-space:nowrap;text-align:right">' +
              (on
                ? '<button class="btn btn-ghost btn-sm needs-admin" data-nact="destroy" data-net="' + esc(n.name) + '" title="' + esc(t("stop")) + '" aria-label="' + esc(t("stop") + " " + n.name) + '">' + ic("power") + "</button>"
                : '<button class="btn btn-ghost btn-sm needs-admin" data-nact="start" data-net="' + esc(n.name) + '" title="' + esc(t("start")) + '" aria-label="' + esc(t("start") + " " + n.name) + '">' + ic("play") + "</button>") +
              '<button class="btn btn-ghost btn-sm needs-admin" data-nact="' +
              (n.autostart ? "noautostart" : "autostart") +
              '" data-net="' +
              esc(n.name) +
              '" title="autostart">' +
              ic(n.autostart ? "check" : "x") +
              "</button></td></tr>"
            );
          })
          .join("") +
        "</table></div>"
      : emptyLine("network", t("net_none"));
    box.querySelectorAll("[data-nact]").forEach((b) => {
      b.addEventListener("click", () => netAct(b.getAttribute("data-net") || "", b.getAttribute("data-nact") || ""));
    });
  } catch (e) {
    box.innerHTML = errLine(t("msg_err") + " : " + (e instanceof Error ? e.message : String(e)));
  }
}

async function netAct(net: string, action: string): Promise<void> {
  try {
    const j = (await api("/api/networks/" + encodeURIComponent(net) + "/" + action, { method: "POST" })) as { message: string };
    toast(j.message);
    logA("network " + net + " " + action);
    refreshNets();
  } catch (e) {
    toast(t("net_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

async function createNet(): Promise<void> {
  const name = (document.getElementById("net-name") as HTMLInputElement | null)?.value.trim() || "";
  const subnet = (document.getElementById("net-subnet") as HTMLInputElement | null)?.value.trim() || "";
  if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
    toast(t("w_bad_name"), t("msg_invalid_name"), false);
    return;
  }
  try {
    const j = (await api("/api/networks", {
      method: "POST",
      body: JSON.stringify({ name, subnet }),
    })) as { message: string };
    toast(j.message);
    logA("network " + name + " created");
    refreshNets();
  } catch (e) {
    toast(t("net_fail"), e instanceof Error ? e.message : String(e), false);
  }
}
