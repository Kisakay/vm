import { ic, esc } from "../utils.js";
import { api, fetchVMs } from "../api.js";
import { view, toast } from "../ui.js";
import { t } from "../i18n/index.js";
import { VM_CACHE } from "../store.js";
import type { UserAccount } from "../types.js";

/** User accounts (admin): creation, invitation, VM assignment + quotas. */
export async function vUsers(): Promise<void> {
  view('<div class="card empty">' + t("msg_load") + "</div>");
  try {
    const j = (await api("/api/users")) as { users: UserAccount[] };
    await fetchVMs();
    paintUsers(j.users || []);
  } catch (e) {
    view('<div class="card empty">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</div>");
  }
}

function quotaOf(vm: string): number {
  return VM_CACHE.find((v) => v.name === vm)?.quota ?? 3;
}

function paintUsers(users: UserAccount[]): void {
  const allVms = VM_CACHE.map((v) => v.name).sort();
  view(
    '<div class="card"><div class="card-h"><h2 class="card-t">' +
      ic("users") +
      t("users_title") +
      '</h2><p class="card-d">' +
      t("users_d") +
      "</p></div>" +
      '<div class="card-c"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
      '<input id="u-email" class="inp mono" style="flex:1;min-width:200px" placeholder="' +
      t("users_create_ph") +
      '" autocomplete="off">' +
      '<button class="btn btn-default btn-sm" id="u-create">' +
      ic("plus") +
      t("users_create_btn") +
      "</button></div>" +
      '<div id="u-new" style="margin-top:8px"></div></div></div>' +
      '<div class="card" style="margin-top:14px"><div class="card-c"><table class="tbl"><tr><th>' +
      t("users_email") +
      "</th><th>" +
      t("users_state") +
      "</th><th>" +
      t("users_vms") +
      "</th><th></th></tr>" +
      users
        .map(
          (u) =>
            "<tr" +
            (u.active ? "" : ' style="opacity:.55"') +
            '><td class="mono">' +
            esc(u.email) +
            "</td><td>" +
            (u.active
              ? '<span class="badge badge-ok">' + t("users_active") + "</span>"
              : '<span class="badge">' + t("users_disabled") + "</span>") +
            "</td><td>" +
            (u.vms.length
              ? u.vms.map((v) => '<span class="badge mono">' + esc(v) + " ×" + quotaOf(v) + "</span>").join(" ")
              : '<span style="color:var(--faint)">' + t("users_no_vms") + "</span>") +
            '</td><td style="white-space:nowrap"><button class="btn btn-outline btn-sm" data-assign="' +
            esc(u.id) +
            '">' +
            t("users_assign") +
            "</button> " +
            '<button class="btn btn-ghost btn-sm" data-invite="' +
            esc(u.id) +
            '" title="' +
            t("users_invite") +
            '">' +
            ic("refresh-cw") +
            "</button> " +
            (u.active
              ? '<button class="btn btn-ghost btn-sm" data-disable="' + esc(u.id) + '">' + ic("ban") + "</button>"
              : '<button class="btn btn-ghost btn-sm" data-enable="' + esc(u.id) + '">' + ic("check") + "</button>") +
            "</td></tr>" +
            '<tr id="uedit-' +
            esc(u.id) +
            '" style="display:none"><td colspan="4"><div style="display:flex;gap:10px;flex-wrap:wrap">' +
            allVms
              .map(
                (v) =>
                  '<label style="display:inline-flex;align-items:center;gap:6px;font-size:12.5px"><input type="checkbox" class="chk" data-uvm="' +
                  esc(u.id) +
                  '" value="' +
                  esc(v) +
                  '"' +
                  (u.vms.includes(v) ? " checked" : "") +
                  '> <span class="mono">' +
                  esc(v) +
                  '</span> <input type="number" class="inp mono" style="width:56px" min="0" max="100" value="' +
                  quotaOf(v) +
                  '" data-uquota="' +
                  esc(u.id) +
                  '" data-qvm="' +
                  esc(v) +
                  '" title="' +
                  t("users_quota") +
                  '"></label>'
              )
              .join("") +
            "</div>" +
            (allVms.length
              ? '<div style="margin-top:8px"><button class="btn btn-default btn-sm" data-save="' +
                esc(u.id) +
                '">' +
                ic("check") +
                t("users_save") +
                "</button></div>"
              : '<p class="card-d">' + t("users_no_vm_at_all") + "</p>") +
            "</td></tr>"
        )
        .join("") +
      "</table></div></div>"
  );

  document.getElementById("u-create")?.addEventListener("click", async () => {
    const inp = document.getElementById("u-email") as HTMLInputElement | null;
    const email = inp?.value.trim() ?? "";
    if (!email) return;
    try {
      const j = (await api("/api/users", { method: "POST", body: JSON.stringify({ email }) })) as {
        inviteUrl: string;
      };
      const box = document.getElementById("u-new");
      if (box) {
        box.innerHTML =
          '<p class="card-d">' +
          t("users_created") +
          '</p><p class="mono" style="word-break:break-all;font-size:12px">' +
          esc(j.inviteUrl) +
          "</p>";
      }
      if (inp) inp.value = "";
      vUsers();
    } catch (e) {
      toast(t("users_create_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });

  document.querySelectorAll("[data-assign]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.getAttribute("data-assign") || "";
      const row = document.getElementById("uedit-" + id);
      if (row) row.style.display = row.style.display === "none" ? "" : "none";
    })
  );
  document.querySelectorAll("[data-save]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-save") || "";
      const payload: Array<{ vm: string; quota: number }> = [];
      document.querySelectorAll<HTMLInputElement>(`input[data-uvm="${id}"]:checked`).forEach((c) => {
        const q = document.querySelector<HTMLInputElement>(`input[data-uquota="${id}"][data-qvm="${c.value}"]`);
        payload.push({ vm: c.value, quota: Math.max(0, Math.min(100, Number(q?.value ?? 3) || 0)) });
      });
      try {
        await api("/api/users/" + encodeURIComponent(id) + "/vms", { method: "PUT", body: JSON.stringify({ vms: payload }) });
        toast(t("users_saved"));
        vUsers();
      } catch (e) {
        toast(t("users_save_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
  document.querySelectorAll("[data-invite]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-invite") || "";
      try {
        const j = (await api("/api/users/" + encodeURIComponent(id) + "/invite", { method: "POST" })) as { inviteUrl: string };
        toast(t("users_invited"), j.inviteUrl);
      } catch (e) {
        toast(t("users_invite_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
  document.querySelectorAll("[data-disable]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-disable") || "";
      if (!confirm(t("users_disable_q"))) return;
      try {
        await api("/api/users/" + encodeURIComponent(id), { method: "DELETE" });
        vUsers();
      } catch (e) {
        toast(t("users_disable_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
  document.querySelectorAll("[data-enable]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-enable") || "";
      try {
        await api("/api/users/" + encodeURIComponent(id) + "/enable", { method: "POST" });
        vUsers();
      } catch (e) {
        toast(t("users_enable_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
}
