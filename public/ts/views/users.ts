import { ic, esc } from "../utils.js";
import { api, fetchVMs } from "../api.js";
import { view, toast } from "../ui.js";
import { t } from "../i18n/index.js";
import { VM_CACHE } from "../store.js";
import type { UserAccount } from "../types.js";

/** User accounts (admin): creation, profiles, roles, invitation, VM assignment + quotas. */
export async function vUsers(): Promise<void> {
  view('<div class="card empty">' + t("msg_load") + "</div>");
  try {
    const j = (await api("/api/users")) as { users: UserAccount[] };
    await fetchVMs();
    paintUsers(j.users || []);
    const s = document.getElementById("u-search") as HTMLInputElement | null;
    s?.addEventListener("input", () => {
      const q = (s.value || "").trim().toLowerCase();
      document.querySelectorAll<HTMLTableRowElement>("tr[data-urow]").forEach((row) => {
        const hay = row.getAttribute("data-search") || "";
        row.style.display = !q || hay.includes(q) ? "" : "none";
      });
    });
  } catch (e) {
    view('<div class="card empty">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</div>");
  }
}

function quotaOf(vm: string): number {
  return VM_CACHE.find((v) => v.name === vm)?.quota ?? 3;
}

function fullName(u: UserAccount): string {
  return ((u.first_name || "") + " " + (u.last_name || "")).trim();
}

function avatarImg(u: UserAccount, size: number): string {
  if (!u.avatar) return "";
  return (
    '<img src="/api/avatar/' +
    esc(u.id) +
    '" alt="" style="width:' +
    size +
    "px;height:" +
    size +
    'px;border-radius:50%;object-fit:cover;vertical-align:middle" onerror="this.remove()">'
  );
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
      '<input id="u-email" class="inp mono" style="flex:2;min-width:200px" placeholder="' +
      t("users_create_ph") +
      '" autocomplete="off">' +
      '<input id="u-first" class="inp" style="flex:1;min-width:120px" maxlength="64" placeholder="' +
      t("users_create_first_ph") +
      '" autocomplete="off">' +
      '<input id="u-last" class="inp" style="flex:1;min-width:120px" maxlength="64" placeholder="' +
      t("users_create_last_ph") +
      '" autocomplete="off">' +
      '<select id="u-role" class="inp" style="flex:0"><option value="user">' +
      t("users_role_user") +
      '</option><option value="admin">' +
      t("users_role_admin") +
      "</option></select>" +
      '<button class="btn btn-default btn-sm" id="u-create">' +
      ic("plus") +
      t("users_create_btn") +
      "</button></div>" +
      '<div id="u-new" style="margin-top:8px"></div></div></div>' +
      '<div class="card" style="margin-top:14px"><div class="card-c">' +
      '<div style="margin-bottom:8px"><input id="u-search" class="inp" style="width:100%;max-width:320px" placeholder="' +
      t("users_search_ph") +
      '"></div>' +
      '<table class="tbl"><tr><th>' +
      t("users_name") +
      "</th><th>" +
      t("users_state") +
      "</th><th>" +
      t("users_role") +
      "</th><th>" +
      t("users_vms") +
      "</th><th></th></tr>" +
      users
        .map(
          (u) =>
            '<tr data-urow data-search="' +
            esc((u.email + " " + fullName(u)).toLowerCase()) +
            '"' +
            (u.active ? "" : ' style="opacity:.55"') +
            '><td><div style="display:flex;gap:8px;align-items:center">' +
            avatarImg(u, 28) +
            "<div><div><b>" +
            esc(fullName(u) || "—") +
            '</b></div><div class="mono" style="font-size:12px;color:var(--faint)">' +
            esc(u.email) +
            "</div></div></div></td><td>" +
            (u.active
              ? '<span class="badge badge-ok">' + t("users_active") + "</span>"
              : '<span class="badge">' + t("users_disabled") + "</span>") +
            "</td><td>" +
            (u.role === "admin"
              ? '<span class="badge">' + t("users_role_admin") + "</span>"
              : '<span class="badge">' + t("users_role_user") + "</span>") +
            "</td><td>" +
            (u.vms.length
              ? u.vms.map((v) => '<span class="badge mono">' + esc(v) + " ×" + quotaOf(v) + "</span>").join(" ")
              : '<span style="color:var(--faint)">' + t("users_no_vms") + "</span>") +
            '</td><td style="white-space:nowrap"><button class="btn btn-outline btn-sm" data-assign="' +
            esc(u.id) +
            '">' +
            t("users_assign") +
            '</button> <button class="btn btn-ghost btn-sm" data-edit="' +
            esc(u.id) +
            '" title="' +
            t("users_edit") +
            '">' +
            t("users_edit") +
            "</button> " +
            '<button class="btn btn-ghost btn-sm" data-invite="' +
            esc(u.id) +
            '" title="' +
            t("users_invite") +
            '">' +
            ic("refresh-cw") +
            "</button> " +
            '<button class="btn btn-ghost btn-sm" data-reset="' +
            esc(u.id) +
            '" title="' +
            t("users_reset") +
            '">' +
            ic("key-round") +
            "</button> " +
            (u.active
              ? '<button class="btn btn-ghost btn-sm" data-disable="' + esc(u.id) + '">' + ic("ban") + "</button>"
              : '<button class="btn btn-ghost btn-sm" data-enable="' + esc(u.id) + '">' + ic("check") + "</button>") +
            "</td></tr>" +
            '<tr id="uedit-' +
            esc(u.id) +
            '" style="display:none"><td colspan="5"><div style="display:flex;gap:10px;flex-wrap:wrap">' +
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
            "</td></tr>" +
            '<tr id="uform-' +
            esc(u.id) +
            '" style="display:none"><td colspan="5"><div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end">' +
            '<label class="lbl">' +
            t("prof_first") +
            '<br><input class="inp" data-ufirst="' +
            esc(u.id) +
            '" maxlength="64" value="' +
            esc(u.first_name || "") +
            '"></label>' +
            '<label class="lbl">' +
            t("prof_last") +
            '<br><input class="inp" data-ulast="' +
            esc(u.id) +
            '" maxlength="64" value="' +
            esc(u.last_name || "") +
            '"></label>' +
            '<label class="lbl">' +
            t("users_email") +
            '<br><input class="inp mono" data-uemail="' +
            esc(u.id) +
            '" value="' +
            esc(u.email) +
            '"></label>' +
            '<label class="lbl">' +
            t("users_role") +
            '<br><select class="inp" data-urole="' +
            esc(u.id) +
            '"><option value="user"' +
            (u.role !== "admin" ? " selected" : "") +
            ">" +
            t("users_role_user") +
            '</option><option value="admin"' +
            (u.role === "admin" ? " selected" : "") +
            ">" +
            t("users_role_admin") +
            "</option></select></label>" +
            '<button class="btn btn-default btn-sm" data-usave="' +
            esc(u.id) +
            '">' +
            ic("check") +
            t("users_save") +
            "</button></div>" +
            '<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:end;margin-top:10px">' +
            '<label class="lbl">' +
            t("users_delete_transfer") +
            '<br><select class="inp" data-utransfer="' +
            esc(u.id) +
            '"><option value="">—</option>' +
            users
              .filter((o) => o.id !== u.id && o.active)
              .map((o) => '<option value="' + esc(o.id) + '">' + esc(fullName(o) || o.email) + "</option>")
              .join("") +
            "</select></label>" +
            '<button class="btn btn-outline btn-sm" data-udel="' +
            esc(u.id) +
            '" style="border-color:var(--danger-bd);color:var(--danger-txt)">' +
            ic("trash-2") +
            t("users_delete_go") +
            "</button></div></td></tr>"
        )
        .join("") +
      "</table></div></div>"
  );

  bindUsers(users);
}

function bindUsers(users: UserAccount[]): void {
  document.getElementById("u-create")?.addEventListener("click", async () => {
    const inp = document.getElementById("u-email") as HTMLInputElement | null;
    const f = document.getElementById("u-first") as HTMLInputElement | null;
    const l = document.getElementById("u-last") as HTMLInputElement | null;
    const r = document.getElementById("u-role") as HTMLSelectElement | null;
    const email = inp?.value.trim() ?? "";
    if (!email) return;
    try {
      const j = (await api("/api/users", {
        method: "POST",
        body: JSON.stringify({ email, first_name: f?.value ?? "", last_name: l?.value ?? "", role: r?.value ?? "user" }),
      })) as { inviteUrl: string };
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
      if (f) f.value = "";
      if (l) l.value = "";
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
  document.querySelectorAll("[data-edit]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.getAttribute("data-edit") || "";
      const row = document.getElementById("uform-" + id);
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
  document.querySelectorAll("[data-usave]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-usave") || "";
      const f = document.querySelector<HTMLInputElement>(`input[data-ufirst="${id}"]`)?.value ?? "";
      const l = document.querySelector<HTMLInputElement>(`input[data-ulast="${id}"]`)?.value ?? "";
      const e = document.querySelector<HTMLInputElement>(`input[data-uemail="${id}"]`)?.value ?? "";
      const r = document.querySelector<HTMLSelectElement>(`select[data-urole="${id}"]`)?.value ?? "user";
      try {
        await api("/api/users/" + encodeURIComponent(id), {
          method: "PUT",
          body: JSON.stringify({ first_name: f, last_name: l, email: e, role: r }),
        });
        toast(t("users_updated"));
        vUsers();
      } catch (err) {
        toast(t("users_update_fail"), err instanceof Error ? err.message : String(err), false);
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
  document.querySelectorAll("[data-reset]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-reset") || "";
      if (!confirm(t("users_reset_q"))) return;
      try {
        const j = (await api("/api/users/" + encodeURIComponent(id) + "/reset", { method: "POST" })) as { inviteUrl: string };
        toast(t("users_reset_ok"), j.inviteUrl);
      } catch (e) {
        toast(t("users_reset_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
  document.querySelectorAll("[data-udel]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-udel") || "";
      const u = users.find((x) => x.id === id);
      const tr = document.querySelector<HTMLSelectElement>(`select[data-utransfer="${id}"]`)?.value ?? "";
      if (!confirm(t("users_delete_q") + " " + (u ? fullName(u) || u.email : id) + " ?")) return;
      try {
        await api("/api/users/" + encodeURIComponent(id) + "?hard=true" + (tr ? "&transfer=" + encodeURIComponent(tr) : ""), {
          method: "DELETE",
        });
        toast(t("users_deleted"));
        vUsers();
      } catch (e) {
        toast(t("users_delete_fail"), e instanceof Error ? e.message : String(e), false);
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
