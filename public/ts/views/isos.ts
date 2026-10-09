import { ic, esc } from "../utils.js";
import { ISO_CACHE } from "../store.js";
import { fetchISOs } from "../api.js";
import { view, toast, logA } from "../ui.js";
import { t, fmtB } from "../i18n/index.js";
import { go } from "../nav.js";

let UPL_XHR: XMLHttpRequest | null = null;

export async function vIsos(): Promise<void> {
  view(
    '<div class="card needs-admin"><div class="card-h"><h2 class="card-t">' +
      ic("upload") +
      t("iso_add") +
      "</h2>" +
      '<p class="card-d">' +
      t("iso_desc") +
      "</p></div>" +
      '<div class="card-c"><div class="drop" id="drop" role="button" tabindex="0">' +
      ic("upload") +
      "<div><b>" +
      t("iso_drop_b") +
      "</b></div><div style=\"font-size:12px\">" +
      t("iso_drop_s") +
      "</div></div>" +
      '<input type="file" id="up-file" accept=".iso" style="display:none">' +
      '<div class="prog" id="up-prog"><i id="up-bar"></i></div>' +
      '<div id="up-stat" style="font-size:12.5px;color:var(--mut);margin-top:8px"></div>' +
      '<div class="hint">' +
      ic("shield-check") +
      "<span>" +
      t("iso_tunnel") +
      '<br><span class="mono">ssh -L 13501:localhost:13501 user@server</span> → <span class="mono">http://localhost:13501</span></span></div>' +
      "</div></div>" +
      '<div class="toolbar"><h2 class="card-t" style="font-size:15px">' +
      ic("disc-3") +
      t("iso_lib") +
      '</h2><span style="flex:1"></span>' +
      '<button class="btn btn-outline btn-sm" id="iso-rescan">' +
      ic("refresh-cw") +
      t("iso_rescan") +
      "</button></div>" +
      '<div class="card"><div class="card-c" id="iso-list" style="display:grid;gap:4px;padding-top:18px">' +
      t("msg_load") +
      "</div></div>"
  );
  const dz = document.getElementById("drop");
  const fi = document.getElementById("up-file") as HTMLInputElement | null;
  dz?.addEventListener("click", () => fi?.click());
  dz?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") fi?.click();
  });
  fi?.addEventListener("change", () => {
    if (fi.files && fi.files[0]) uploadIso(fi.files[0]);
    fi.value = "";
  });
  for (const ev of ["dragover", "dragenter"]) {
    dz?.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.add("over");
    });
  }
  for (const ev of ["dragleave", "drop"]) {
    dz?.addEventListener(ev, (e) => {
      e.preventDefault();
      dz.classList.remove("over");
    });
  }
  dz?.addEventListener("drop", (e) => {
    const f = (e as DragEvent).dataTransfer?.files?.[0];
    if (f) uploadIso(f);
  });
  document.getElementById("iso-rescan")?.addEventListener("click", refreshIsosView);
  await refreshIsosView();
}

export function uploadIso(file: File): void {
  if (!/\.iso$/i.test(file.name)) {
    toast(t("iso_bad"), t("iso_bad_d"), false);
    return;
  }
  if (UPL_XHR) {
    try {
      UPL_XHR.abort();
    } catch {
      /* already finished */
    }
  }
  const prog = document.getElementById("up-prog");
  const bar = document.getElementById("up-bar");
  const stat = document.getElementById("up-stat");
  if (!prog || !bar || !stat) return;
  prog.style.display = "block";
  bar.style.width = "0%";
  stat.innerHTML =
    t("iso_sending") +
    ' <b class="mono">' +
    esc(file.name) +
    "</b> (" +
    fmtB(file.size) +
    ')… <button class="btn btn-ghost btn-sm" id="up-cancel">✕</button>';
  const xhr = new XMLHttpRequest();
  UPL_XHR = xhr;
  xhr.open("POST", "/api/isos/upload");
  const key = sessionStorage.getItem("vm_key") || "";
  xhr.setRequestHeader("Authorization", "Bearer " + key);
  xhr.setRequestHeader("X-Filename", encodeURIComponent(file.name));
  xhr.setRequestHeader("Content-Type", "application/octet-stream");
  xhr.upload.onprogress = (e) => {
    if (!e.lengthComputable) return;
    bar.style.width = Math.round((e.loaded / e.total) * 100) + "%";
  };
  xhr.onload = () => {
    UPL_XHR = null;
    let j: { ok?: boolean; path?: string; size?: number; error?: string } | null = null;
    try {
      j = JSON.parse(xhr.responseText) as { ok?: boolean; path?: string; size?: number; error?: string };
    } catch {
      j = null;
    }
    if (xhr.status >= 200 && xhr.status < 300 && j && j.ok) {
      bar.style.width = "100%";
      stat.textContent = t("iso_done") + " : " + (j.path || "") + " (" + fmtB(j.size || 0) + ")";
      toast(t("iso_done"), j.path || "");
      logA("upload ISO " + file.name);
      refreshIsosView();
    } else {
      const err = (j && j.error) || "HTTP " + xhr.status;
      stat.textContent = "Failed: " + err;
      toast("Upload", err, false);
    }
    setTimeout(() => {
      const p = document.getElementById("up-prog");
      if (p) p.style.display = "none";
    }, 4000);
  };
  xhr.onerror = () => {
    UPL_XHR = null;
    stat.textContent = t("iso_neterr");
    toast("Upload", t("iso_neterr"), false);
  };
  xhr.onabort = () => {
    UPL_XHR = null;
    stat.textContent = t("iso_cancelled");
  };
  document.getElementById("up-cancel")?.addEventListener("click", () => {
    try {
      xhr.abort();
    } catch {
      /* already finished */
    }
  });
  xhr.send(file);
}

export async function refreshIsosView(): Promise<void> {
  try {
    await fetchISOs();
    const box = document.getElementById("iso-list");
    if (!box) return;
    if (!ISO_CACHE.length) {
      box.innerHTML = '<p class="card-d">' + t("iso_none") + "</p>";
      return;
    }
    box.innerHTML = ISO_CACHE.map(
      (f) =>
        '<div class="isorow-card" style="border:1px solid var(--border-soft);border-radius:10px">' +
        '<div class="tile">' +
        ic("disc-3") +
        '</div><div class="grow"><b class="mono">' +
        esc(shortIso(f.path)) +
        "</b><code>" +
        esc(f.path) +
        "</code></div>" +
        '<span class="badge">' +
        fmtB(f.size) +
        '</span><button class="btn btn-outline btn-sm needs-admin" data-iso="' +
        esc(f.path) +
        '">' +
        ic("plus") +
        t("iso_use") +
        "</button></div>"
    ).join("");
    box.querySelectorAll("[data-iso]").forEach((b) => {
      b.addEventListener("click", () => {
        try {
          sessionStorage.setItem("vm_iso_preset", b.getAttribute("data-iso") || "");
        } catch {
          /* storage unavailable */
        }
        go("#/create");
      });
    });
  } catch (e) {
    const box = document.getElementById("iso-list");
    if (box) box.innerHTML = '<p class="card-d">' + t("msg_err") + " : " + esc(e instanceof Error ? e.message : String(e)) + "</p>";
  }
}

function shortIso(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}
