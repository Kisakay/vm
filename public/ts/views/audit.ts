import { ic, esc } from "../utils.js";
import { api } from "../api.js";
import { view, skelRows } from "../ui.js";
import { t } from "../i18n/index.js";
import type { AuditEntry } from "../types.js";
import { localStamp } from "../format.js";

let AUDIT_LIMIT = 100;

export async function vAudit(): Promise<void> {
  view(
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("scroll-text") +
      t("audit_title") +
      "</h2>" +
      '<p class="card-d">' +
      t("audit_hint") +
      "</p></div>" +
      '<div class="card-c"><div style="display:flex;gap:8px;align-items:center;margin-bottom:6px">' +
      '<select id="audit-limit" class="inp mono" style="width:130px">' +
      [50, 100, 500]
        .map((n) => '<option value="' + n + '"' + (AUDIT_LIMIT === n ? " selected" : "") + ">" + n + "</option>")
        .join("") +
      "</select>" +
      '<button class="btn btn-outline btn-sm" id="audit-go">' +
      ic("refresh-cw") +
      t("msg_refresh") +
      "</button></div>" +
      '<div id="audit-list">' +
      skelRows(4, 34) +
      "</div></div></div>"
  );
  document.getElementById("audit-limit")?.addEventListener("change", (e) => {
    AUDIT_LIMIT = Number((e.target as HTMLSelectElement).value) || 100;
    refreshAudit();
  });
  document.getElementById("audit-go")?.addEventListener("click", refreshAudit);
  await refreshAudit();
}

export async function refreshAudit(): Promise<void> {
  const box = document.getElementById("audit-list");
  if (!box) return;
  try {
    const j = (await api("/api/audit?limit=" + AUDIT_LIMIT)) as { entries: AuditEntry[] };
    const list = j.entries || [];
    box.innerHTML = list.length
      ? '<div class="tbl-scroll"><table class="tbl"><tr><th>' +
        t("audit_th_time") +
        "</th><th>" +
        t("audit_th_action") +
        "</th><th>" +
        t("audit_th_target") +
        "</th><th>" +
        t("audit_th_detail") +
        "</th></tr>" +
        list
          .map((e) =>
            e.raw
              ? '<tr><td colspan="4" class="mono" style="font-size:12px">' + esc(e.raw) + "</td></tr>"
              : "<tr><td class=\"mono\" style=\"font-size:12px;white-space:nowrap\">" +
                esc(localStamp(e.t)) +
                '</td><td><span class="badge">' +
                esc(e.action || "?") +
                '</span></td><td class="mono">' +
                esc(e.target || "") +
                '</td><td style="font-size:12.5px">' +
                esc(e.detail || "") +
                (e.ip ? ' <span style="color:var(--faint)">(' + esc(e.ip) + ")</span>" : "") +
                "</td></tr>"
          )
          .join("") +
        "</table></div>"
      : '<p class="card-d">' + t("audit_none") + "</p>";
  } catch (e) {
    box.innerHTML = '<p class="card-d">' + t("audit_fail") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</p>";
  }
}
