import { ic, esc } from "../utils.js";
import { ISO_CACHE } from "../store.js";
import { getBearer } from "../store.js";
import { api, fetchISOs } from "../api.js";
import { view, toast, logA, skelCards, emptyLine, errLine } from "../ui.js";
import { t, fmtB } from "../i18n/index.js";
import { go } from "../nav.js";
import type { IsoDownload } from "../types.js";

export interface OfficialIso {
  slug: string;
  name: string;
  file: string;
  url: string | null;
  site?: string;
}

/** Official catalog (stable URLs when possible; -latest beats pinned version). */
export const OFFICIAL: OfficialIso[] = [
  { slug: "debian", name: "Debian 13", file: "debian-13.7.0-amd64-netinst.iso", url: "https://cdimage.debian.org/debian-cd/current/amd64/iso-cd/debian-13.7.0-amd64-netinst.iso" },
  { slug: "ubuntu", name: "Ubuntu 24.04 LTS", file: "ubuntu-24.04.5-live-server-amd64.iso", url: "https://releases.ubuntu.com/24.04/ubuntu-24.04.5-live-server-amd64.iso" },
  { slug: "rockylinux", name: "Rocky Linux 9", file: "Rocky-9-latest-x86_64-minimal.iso", url: "https://download.rockylinux.org/pub/rocky/9/isos/x86_64/Rocky-9-latest-x86_64-minimal.iso" },
  { slug: "almalinux", name: "AlmaLinux 9", file: "AlmaLinux-9-latest-x86_64-minimal.iso", url: "https://repo.almalinux.org/almalinux/9/isos/x86_64/AlmaLinux-9-latest-x86_64-minimal.iso" },
  { slug: "fedora", name: "Fedora Server 41", file: "Fedora-Server-netinst-x86_64-41-1.4.iso", url: "https://download.fedoraproject.org/pub/fedora/linux/releases/41/Server/x86_64/iso/Fedora-Server-netinst-x86_64-41-1.4.iso" },
  { slug: "archlinux", name: "Arch Linux", file: "archlinux-x86_64.iso", url: "https://geo.mirror.pkgbuild.com/iso/latest/archlinux-x86_64.iso" },
  { slug: "centos", name: "CentOS Stream 9", file: "CentOS-Stream-9-latest-x86_64-dvd1.iso", url: null, site: "https://www.centos.org/download/" },
  { slug: "windows", name: "Windows 11", file: "", url: null, site: "https://www.microsoft.com/software-download/windows11" },
  { slug: "windows", name: "Windows 10", file: "", url: null, site: "https://www.microsoft.com/software-download/windows10" },
];

const BRAND_COLORS: Record<string, string> = {
  debian: "#A81D33",
  ubuntu: "#E95420",
  rockylinux: "#10B981",
  almalinux: "#FF6400",
  fedora: "#51A2DA",
  archlinux: "#1793D1",
  centos: "#932279",
  windows: "#0078D4",
  nixos: "#7EBAE4",
};

export function brandTile(slug: string | null, size = 40): string {
  if (!slug || !(slug in BRAND_COLORS)) {
    return '<div class="tile" style="width:' + size + 'px;height:' + size + 'px">' + ic("disc-3") + "</div>";
  }
  const c = BRAND_COLORS[slug];
  return (
    '<div class="tile" style="width:' +
    size +
    "px;height:" +
    size +
    "px;background:" +
    c +
    '22;color:' +
    c +
    '"><svg class="ic ic-fill" style="width:20px;height:20px"><use href="#b-' +
    slug +
    '"/></svg></div>'
  );
}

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
      '<div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap" class="needs-admin">' +
      '<input id="url-link" class="inp mono" placeholder="' +
      t("iso_url_ph") +
      '" style="flex:1;min-width:200px">' +
      '<input id="url-name" class="inp mono" placeholder="' +
      t("iso_url_name_ph") +
      '" style="width:170px">' +
      '<button class="btn btn-outline btn-sm" id="url-go">' +
      ic("download") +
      t("iso_url_go") +
      "</button></div>" +
      '<div id="url-stat" style="font-size:12.5px;color:var(--mut);margin-top:8px"></div>' +
      '<div class="hint">' +
      ic("shield-check") +
      "<span>" +
      t("iso_tunnel") +
      '<br><span class="mono">ssh -L 13501:localhost:13501 user@server</span> → <span class="mono">http://localhost:13501</span></span></div>' +
      "</div></div>" +
      '<div class="toolbar"><h2 class="card-t" style="font-size:15px">' +
      ic("rocket") +
      t("cat_title") +
      '</h2><span style="flex:1"></span><span class="card-d">' +
      t("cat_hint") +
      "</span></div>" +
      '<div class="grid" id="cat-list" style="grid-template-columns:repeat(auto-fill,minmax(230px,1fr))"></div>' +
      '<div class="toolbar"><h2 class="card-t" style="font-size:15px">' +
      ic("disc-3") +
      t("iso_lib") +
      '</h2><span style="flex:1"></span>' +
      '<button class="btn btn-outline btn-sm" id="iso-rescan">' +
      ic("refresh-cw") +
      t("iso_rescan") +
      "</button></div>" +
      '<div class="grid" id="iso-list" style="grid-template-columns:repeat(auto-fill,minmax(280px,1fr))">' +
      skelCards(3) +
      "</div>"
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
  document.getElementById("url-go")?.addEventListener("click", fetchUrl);
  document.getElementById("url-link")?.addEventListener("keydown", (e) => {
    if ((e as KeyboardEvent).key === "Enter") fetchUrl();
  });
  paintCatalogue();
  await refreshIsosView();
  void pollDownloads();
}

async function fetchUrl(): Promise<void> {
  const link = (document.getElementById("url-link") as HTMLInputElement | null)?.value.trim() ?? "";
  const name = (document.getElementById("url-name") as HTMLInputElement | null)?.value.trim() ?? "";
  const stat = document.getElementById("url-stat");
  if (!link) {
    if (stat) stat.textContent = t("iso_url_need");
    return;
  }
  try {
    const j = (await api("/api/isos/fetch", {
      method: "POST",
      body: JSON.stringify({ url: link, filename: name || undefined }),
    })) as { message: string };
    if (stat) stat.textContent = j.message;
    toast(t("cat_started"), link);
    logA("fetch ISO " + link);
    void pollDownloads();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (stat) stat.textContent = msg;
    toast(t("cat_fail"), msg, false);
  }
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
      /* already done */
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
  xhr.setRequestHeader("Authorization", "Bearer " + getBearer());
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
      stat.textContent = t("job_failed") + " : " + err;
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
      /* already done */
    }
  });
  xhr.send(file);
}

function paintCatalogue(): void {
  const box = document.getElementById("cat-list");
  if (!box) return;
  box.innerHTML = OFFICIAL.map((o, i) => {
    const done = o.file && [...ISO_CACHE].some((f) => f.path.endsWith("/" + o.file));
    const action = !o.url
      ? '<a class="btn btn-outline btn-sm" style="width:100%" href="' +
        o.site +
        '" target="_blank" rel="noopener">' +
        ic("globe") +
        t("cat_site") +
        "</a>"
      : done
        ? '<span class="badge badge-ok badge-btn" style="width:100%">' + ic("check") + t("cat_here") + "</span>"
        : '<button class="btn btn-outline btn-sm needs-admin" style="width:100%" data-dl="' +
          i +
          '">' +
          ic("download") +
          t("cat_dl") +
          "</button>";
    return (
      '<div class="card" style="display:flex;flex-direction:column"><div class="card-c" style="display:flex;gap:12px;align-items:center">' +
      brandTile(o.slug, 44) +
      '<div style="flex:1;min-width:0"><b style="font-size:13.5px">' +
      esc(o.name) +
      "</b>" +
      (o.file ? '<div class="mono" style="font-size:11px;color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(o.file) + "</div>" : "") +
      "</div>" +
      "</div>" +
      '<div class="card-f" style="margin-top:auto;display:grid;gap:8px">' +
      '<div id="dl-' +
      i +
      '" hidden></div>' +
      action +
      "</div></div>"
    );
  }).join("");
  box.querySelectorAll("[data-dl]").forEach((b) => {
    b.addEventListener("click", () => startFetch(Number(b.getAttribute("data-dl"))));
  });
  void pollDownloads();
}

async function startFetch(i: number): Promise<void> {
  const o = OFFICIAL[i];
  if (!o || !o.url) return;
  try {
    await api("/api/isos/fetch", {
      method: "POST",
      body: JSON.stringify({ url: o.url, filename: o.file }),
    });
    toast(t("cat_started"), o.file);
    logA("fetch ISO " + o.file);
    void pollDownloads();
  } catch (e) {
    toast(t("cat_fail"), e instanceof Error ? e.message : String(e), false);
  }
}

let dlPoll: number | null = null;

/** Finished OK downloads not yet notified. The Set persists at
 * module level: poll objects are recreated on each JSON response,
 * so a flag set on them would not survive the next poll ("Done" spam
 * every 2s while the view is open). */
export function freshDownloads(list: IsoDownload[], notified: Set<string>): IsoDownload[] {
  for (const id of [...notified]) {
    if (!list.some((d) => d.id === id)) notified.delete(id);
  }
  const fresh = list.filter((d) => d.done && d.ok && !notified.has(d.id));
  fresh.forEach((d) => notified.add(d.id));
  return fresh;
}

const dlNotified = new Set<string>();

async function pollDownloads(): Promise<void> {
  let list: IsoDownload[] = [];
  try {
    const j = (await api("/api/isos/downloads")) as { downloads: IsoDownload[] };
    list = j.downloads || [];
  } catch {
    return; // missing endpoint (old backend): silent
  }
  renderDownloads(list);
  const active = list.filter((d) => !d.done);
  if (active.length && dlPoll === null) {
    dlPoll = window.setInterval(() => {
      if (document.hidden) return;
      if (!document.getElementById("cat-list")) {
        if (dlPoll !== null) clearInterval(dlPoll);
        dlPoll = null;
        return;
      }
      void pollDownloads();
    }, 2000);
  }
  if (!active.length && dlPoll !== null) {
    clearInterval(dlPoll);
    dlPoll = null;
  }
  const fresh = freshDownloads(list, dlNotified);
  if (fresh.length) {
    toast(t("iso_done"), fresh.map((d) => d.name).join(", "));
    refreshIsosView();
  }
}

function renderDownloads(list: IsoDownload[]): void {
  const box = document.getElementById("cat-list");
  if (!box) return;
  // Per-card progress (dl-i slot); global fallback for off-catalog downloads.
  const byFile = new Map<string, number>();
  OFFICIAL.forEach((o, i) => {
    if (o.file) byFile.set(o.file, i);
  });
  const other: IsoDownload[] = [];
  for (const d of list) {
    const i = byFile.get(d.name);
    const slot = i !== undefined ? document.getElementById("dl-" + i) : null;
    const btn = box.querySelector('[data-dl="' + i + '"]') as HTMLButtonElement | null;
    if (i === undefined || !slot) {
      other.push(d);
      continue;
    }
    if (d.done && d.ok) {
      slot.hidden = true;
      slot.innerHTML = "";
      continue;
    }
    const pct = d.total > 0 ? Math.round((d.received / d.total) * 100) : -1;
    const status = d.done
      ? "✕ " + esc(d.error || "?")
      : pct >= 0
        ? pct + " % · " + fmtB(d.received) + " / " + fmtB(d.total)
        : fmtB(d.received) + " …";
    const w = d.done ? 0 : pct >= 0 ? pct : 30;
    slot.hidden = false;
    slot.innerHTML =
      '<div style="display:flex;justify-content:space-between;font-size:12px"><span style="color:var(--mut)">' +
      status +
      "</span></div>" +
      '<div class="prog" style="display:block;margin-top:6px"><i style="width:' +
      w +
      '%"></i></div>';
    if (btn) {
      if (!d.done) {
        btn.setAttribute("disabled", "");
        btn.innerHTML = ic("download") + (pct >= 0 ? pct + " %" : "…");
      } else {
        btn.removeAttribute("disabled");
        btn.innerHTML = ic("download") + t("cat_dl");
      }
    }
  }
  const old = document.getElementById("dl-active");
  if (old) old.remove();
  const vis = other.filter((x) => !x.done || Date.now() - x.started < 120000);
  if (!vis.length) return;
  const card = document.createElement("div");
  card.className = "card";
  card.id = "dl-active";
  card.innerHTML =
    '<div class="card-c" style="display:grid;gap:10px">' +
    vis
      .map((x) => {
        const pct = x.total > 0 ? Math.round((x.received / x.total) * 100) : -1;
        const right = x.done
          ? x.ok
            ? "✓ " + fmtB(x.received)
            : "✕ " + esc(x.error)
          : pct >= 0
            ? pct + " % · " + fmtB(x.received) + " / " + fmtB(x.total)
            : fmtB(x.received);
        const w = x.done ? (x.ok ? 100 : 0) : pct >= 0 ? pct : 30;
        return (
          '<div><div style="display:flex;justify-content:space-between;font-size:12.5px"><span class="mono">' +
          esc(x.name) +
          "</span><span>" +
          right +
          "</span></div>" +
          '<div class="prog" style="display:block;margin-top:6px"><i style="width:' +
          w +
          '%"></i></div></div>'
        );
      })
      .join("") +
    "</div>";
  box.prepend(card);
}

export async function refreshIsosView(): Promise<void> {
  try {
    await fetchISOs();
    paintCatalogue();
    const box = document.getElementById("iso-list");
    if (!box) return;
    if (!ISO_CACHE.length) {
      box.innerHTML = '<div style="grid-column:1/-1">' + emptyLine("disc-3", t("iso_none")) + "</div>";
      return;
    }
    box.innerHTML = ISO_CACHE.map((f) => {
      const dd = (f as { distro?: { slug?: string; label?: string } | null }).distro;
      return (
        '<div class="card"><div class="card-c" style="display:flex;gap:12px;align-items:center">' +
        brandTile(dd?.slug ?? null, 44) +
        '<div style="flex:1;min-width:0"><b class="mono" style="font-size:13.5px">' +
        esc(shortIso(f.path)) +
        "</b>" +
        (dd ? '<div style="font-size:12px;color:var(--mut)">' + esc(dd.label) + "</div>" : "") +
        '<code style="display:block;font-size:11px;color:var(--faint);overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' +
        esc(f.path) +
        "</code></div>" +
        '<div style="display:grid;gap:8px;justify-items:end"><span class="badge">' +
        fmtB(f.size) +
        '</span><button class="btn btn-outline btn-sm needs-admin" data-iso="' +
        esc(f.path) +
        '">' +
        ic("plus") +
        t("iso_use") +
        "</button></div></div></div>"
      );
    }).join("");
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
    const box2 = document.getElementById("iso-list");
    if (box2) box2.innerHTML = '<div style="grid-column:1/-1">' + errLine(t("msg_err") + " : " + (e instanceof Error ? e.message : String(e))) + "</div>";
  }
}

function shortIso(p: string): string {
  const i = p.lastIndexOf("/");
  return i === -1 ? p : p.slice(i + 1);
}
