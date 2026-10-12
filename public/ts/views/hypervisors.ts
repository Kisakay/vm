import { ic, esc } from "../utils.js";
import { api } from "../api.js";
import { view, toast, skelPage, skelRows } from "../ui.js";
import { t } from "../i18n/index.js";
import type { Hypervisor } from "../types.js";

interface HvTest {
  fingerprint: string | null;
  virshOk: boolean;
  sshOk: boolean;
  trusted: boolean;
  error: string;
}

/** Hypervisor nodes (admin): add, test, trust, activate, delete. */
export async function vHypervisors(): Promise<void> {
  view(skelPage());
  try {
    const j = (await api("/api/hypervisors")) as { hypervisors: Hypervisor[] };
    paintHvs(j.hypervisors || []);
  } catch (e) {
    view('<div class="card empty">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</div>");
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
      '<div class="card" style="margin-top:14px"><div class="card-c"><table class="tbl"><tr><th>' +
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
            '><td class="mono"><span class="node-heart' +
            (h.active === 0 ? " off" : "") +
            '" aria-hidden="true"><svg><use href="#i-heart"/></svg></span><b>' +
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
              ? '<span class="hv-live off"><span class="node-heart off" aria-hidden="true"><svg><use href="#i-heart"/></svg></span>' + t("hv_inactive") + "</span>"
              : '<span class="hv-live"><span class="node-heart" aria-hidden="true"><svg><use href="#i-heart"/></svg></span>' + t("hv_active") + "</span>") +
            '</td><td style="white-space:nowrap"><button class="btn btn-outline btn-sm" data-hvtest="' +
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
            '<tr id="hvform-' +
            esc(h.name) +
            '" style="display:none"><td colspan="5"><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end" data-hvform="' +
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
      "</table>" +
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
