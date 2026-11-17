/**
 * #/isos - the ISO library of the selected node and how images get there.
 *
 * 1. Library: every ISO on the node (distro plate, size), "New machine"
 *    from it (admin, `#/create?iso=<path>`), rescan.
 * 2. Add an image (admin): streamed upload with progress / cancel (keeps
 *    running across navigation, see parts/iso-upload.ts), or a link the
 *    node downloads itself - http(s) from an allow-listed mirror, a
 *    .torrent or a magnet: link (aria2c, no seeding).
 * 3. Official images (admin): one-click downloads from the mirrors, with
 *    live progress (`/api/isos/downloads`, polled every 2 s while active).
 * 4. Cloud images (admin): base images for cloud-init machines, checksum
 *    verified after download, cached in the node's pool.
 *
 * Deleting an ISO is not offered: the server has no endpoint for it.
 */
import { h, icon } from "../core/dom.js";
import { computed, effect, signal, type Signal } from "../core/signal.js";
import { t, tn, fmt } from "../core/i18n.js";
import type { ViewCtx } from "../core/router.js";
import { api, endpoints, errorText, isStale } from "../core/api.js";
import { resource, type Resource } from "../core/resource.js";
import type { IsoDownload, IsoFile } from "../core/types.js";
import { section, emptyState, skeleton, callout, button, linkButton, iconButton, textField, form, fileDrop, bargraph, led, toast, type Field } from "../ui/index.js";
import { distroLogo } from "../ui/distro.js";
import { setActions } from "../shell/page.js";
import { isAdmin, node } from "../store.js";
import { logActivity } from "../actions.js";
import { CATALOG, distroOf, detectDistro, isoBase, inLibrary, isoNameProblem, fetchKind, transferStats, downloadPct, freshDownloads, visibleDownloads, type CatalogEntry, type IsoNameProblem } from "./parts/infra.js";
import { upload, startUpload, cancelUpload, clearUpload, uploading } from "./parts/iso-upload.js";

interface CloudImage {
  id: string;
  label: string;
  vol: string;
  url: string;
  pool: string;
  present: boolean;
}

interface CloudList {
  pool: string;
  poolAuto: boolean;
  images: CloudImage[];
}

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const { scope } = ctx;
  const admin = isAdmin();

  const isos = resource(scope, (signal) => endpoints.isos(signal));
  const list = computed<IsoFile[]>(() => [...(isos.data()?.isos ?? [])].sort((a, b) => isoBase(a.path).localeCompare(isoBase(b.path))));

  // ------------------------------------------------------------ downloads
  const downloads = signal<IsoDownload[]>([]);
  const cloud = admin ? resource<CloudList>(scope, (signal) => api<CloudList>("/api/cloud-images", { signal })) : null;
  const notified = new Set<string>();
  let primed = false;
  const pollDownloads = async () => {
    try {
      const j = await api<{ downloads?: IsoDownload[] }>("/api/isos/downloads", { signal: scope.signal });
      const next = j.downloads ?? [];
      downloads.set(next);
      const fresh = freshDownloads(next, notified);
      // The first answer only primes the set: jobs finished earlier are not news.
      if (primed && fresh.length) {
        toast.ok(tn(fresh.length, "iso_fetched_one", "iso_fetched_many", { name: fresh.map((d) => d.name).join(", ") }));
        void isos.reload({ quiet: true });
        void cloud?.reload({ quiet: true });
      }
      primed = true;
    } catch (e) {
      if (!isStale(e)) primed = true; // older server without the endpoint: stay quiet
    }
  };
  const active = computed(() => downloads().some((d) => !d.done));
  let tick = 0;
  void pollDownloads();
  scope.every(2000, () => {
    tick++;
    if (document.hidden) return;
    if (active() || tick % 8 === 0) void pollDownloads();
  });
  const byName = computed(() => new Map(downloads().map((d) => [d.name, d] as const)));

  // ------------------------------------------------------------- library
  const libBody = h("div");
  effect(() => {
    if (isos.loading() && !isos.data()) return void libBody.replaceChildren(skeleton("lines", 3));
    if (isos.error() && !isos.data())
      return void libBody.replaceChildren(callout({ tone: "fault", title: t("iso_load_failed"), body: isos.error()!, action: button({ label: t("retry"), size: "sm", onClick: () => void isos.reload() }) }));
    const items = list();
    if (!items.length) return void libBody.replaceChildren(emptyState({ icon: "disc-3", title: t("iso_empty"), body: admin ? t("iso_empty_d") : t("iso_empty_reader") }));
    libBody.replaceChildren(h("ul", { class: "isolib", "aria-label": t("iso_lib") }, items.map((f) => isoRow(f, admin))));
  });
  const library = section(
    {
      title: t("iso_lib"),
      description: () => (isos.data() ? tn(list().length, "iso_count_one", "iso_count_many", { node: node() || "—" }) : ""),
      actions: [iconButton({ icon: "refresh-cw", label: t("iso_rescan"), size: "sm", onClick: () => void isos.reload() })],
      class: "iso-lib",
    },
    libBody
  );

  const blocks: Node[] = [library];

  if (admin) {
    const add = addSection(() => isos.reload({ quiet: true }), pollDownloads, downloads);
    blocks.push(add.el, catalogSection(list, byName, pollDownloads));
    if (cloud) blocks.push(cloudSection(cloud, byName, pollDownloads));
    setActions(button({ label: t("iso_upload_btn"), icon: "upload", variant: "primary", disabled: () => upload().phase === "sending", onClick: () => add.pick() }));
  }

  root.append(h("div", { class: "infra" }, ...blocks));
}

// ---------------------------------------------------------------- pieces

function nameProblemText(p: IsoNameProblem): string {
  return p === "ext" ? t("iso_bad_ext") : p === "chars" ? t("iso_bad_chars") : t("iso_bad_name");
}

function isoRow(f: IsoFile, admin: boolean): HTMLElement {
  const d = distroOf(f);
  const base = isoBase(f.path);
  return h(
    "li",
    { class: "isolib__row" },
    distroLogo(d?.slug),
    h("div", { class: "isolib__id" }, h("span", { class: "isolib__name" }, base), h("span", { class: "isolib__sub" }, d?.label ?? t("iso_distro_unknown"), h("code", { class: "isolib__path" }, f.path))),
    h("span", { class: "isolib__size" }, fmt.bytes(f.size)),
    admin ? linkButton({ label: t("iso_use"), href: "#/create?iso=" + encodeURIComponent(f.path), icon: "plus", size: "sm", attrs: { "aria-label": t("iso_use_named", { name: base }) } }) : null
  );
}

/** Progress of a node-side download (catalogue, link, cloud image). */
function downloadMeter(d: IsoDownload): HTMLElement {
  const pct = downloadPct(d);
  const s = transferStats(d.received, d.total, Date.now() - d.started);
  const status = d.done
    ? d.ok
      ? t("iso_dl_done", { size: fmt.bytes(d.received) })
      : t("iso_dl_failed", { error: d.error || "?" })
    : pct !== null
      ? t("iso_dl_progress", { done: fmt.bytes(d.received), total: fmt.bytes(d.total) }) + (s.eta !== null ? " · " + t("iso_eta", { time: fmt.duration(s.eta) }) : "")
      : t("iso_dl_unknown", { done: fmt.bytes(d.received) });
  return h(
    "div",
    { class: ["dlm", d.done && !d.ok && "dlm--ko"] },
    bargraph({ label: t("iso_dl_label", { name: d.name }), value: () => (d.done && !d.ok ? null : pct), readout: () => (pct !== null ? fmt.pct(pct) : "…"), valueText: () => status, count: 20, hotAt: 101, size: "sm", hideLabel: true }),
    h("span", { class: "dlm__status" }, status)
  );
}

interface AddSection {
  el: HTMLElement;
  pick(): void;
}

function addSection(reloadIsos: () => Promise<void>, poll: () => Promise<void>, downloads: () => IsoDownload[]): AddSection {
  // ---- upload
  const onFile = (files: File[]) => {
    const f = files[0];
    if (!f || uploading()) return;
    const p = isoNameProblem(f.name);
    if (p) {
      toast.error(t("iso_bad_file", { name: f.name }), nameProblemText(p));
      return;
    }
    logActivity(t("iso_sending", { name: f.name }));
    startUpload(f, (s) => {
      if (s.phase === "done") {
        toast.ok(t("iso_uploaded", { name: s.name }), s.result);
        logActivity(t("iso_uploaded", { name: s.name }));
        void reloadIsos();
      } else if (s.phase === "failed") {
        toast.error(t("iso_upload_failed", { name: s.name }), s.result || t("iso_upload_neterr"));
        logActivity(t("iso_upload_failed", { name: s.name }), false);
      } else if (s.phase === "cancelled") {
        toast.info(t("iso_upload_cancelled", { name: s.name }));
      }
    });
  };
  const picker = h("input", {
    type: "file",
    class: "sr-only",
    accept: ".iso",
    tabindex: "-1",
    "aria-hidden": "true",
    onChange: () => {
      if (picker.files?.length) onFile(Array.from(picker.files));
      picker.value = "";
    },
  });
  const drop = fileDrop({ label: t("iso_drop"), hint: () => t("iso_drop_hint", { node: node() || "—" }), accept: ".iso", onFiles: onFile, disabled: () => upload().phase === "sending" });

  // Screen readers hear phase changes, not every progress tick.
  const live = h("p", { class: "sr-only", "aria-live": "polite" });
  const panel = h("div", { class: "upl" });
  let built = "";
  effect(() => {
    const phase = upload().phase;
    if (phase === built) return;
    built = phase;
    const u = upload.peek();
    live.textContent =
      phase === "sending" ? t("iso_sending", { name: u.name }) : phase === "done" ? t("iso_uploaded", { name: u.name }) : phase === "failed" ? t("iso_upload_failed", { name: u.name }) : phase === "cancelled" ? t("iso_upload_cancelled", { name: u.name }) : "";
    if (phase === "idle") return void panel.replaceChildren(drop);
    const head = h(
      "div",
      { class: "upl__head" },
      led(phase === "sending" ? "busy" : phase === "done" ? "run" : phase === "failed" ? "fault" : "idle"),
      h("span", { class: "upl__name" }, u.name),
      h("span", { class: "upl__node" }, t("iso_to_node", { node: u.node || "—" }))
    );
    if (phase === "sending") {
      const stats = computed(() => {
        const x = upload();
        return transferStats(x.loaded, x.total, Date.now() - x.started);
      });
      panel.replaceChildren(
        head,
        bargraph({ label: t("iso_upload_meter", { name: u.name }), value: () => stats().pct, readout: () => fmt.pct(stats().pct ?? 0), count: 40, hotAt: 101, size: "lg", hideLabel: true }),
        h("div", { class: "upl__foot" }, h("span", { class: "upl__stats" }, () => uploadLine(upload().loaded, upload().total, stats().rate, stats().eta)), button({ label: t("iso_upload_cancel"), icon: "x", size: "sm", onClick: () => cancelUpload() }))
      );
      return;
    }
    const msg = phase === "done" ? t("iso_upload_done_d", { path: u.result }) : phase === "failed" ? t("iso_upload_failed_d", { error: u.result || t("iso_upload_neterr") }) : t("iso_upload_cancelled_d");
    panel.replaceChildren(head, h("p", { class: ["upl__msg", phase === "failed" && "upl__msg--ko"] }, msg), h("div", { class: "upl__foot" }, button({ label: t("iso_upload_another"), icon: "upload", size: "sm", onClick: () => clearUpload() })));
  });

  // ---- link
  const url = textField({ label: t("iso_url"), required: true, mono: true, placeholder: "https://…/image.iso", maxlength: 2048, attrs: { inputmode: "url", autocomplete: "off" } });
  const fname = textField({ label: t("iso_url_name"), hint: t("iso_url_name_hint"), mono: true, placeholder: "debian-13.iso", maxlength: 128, attrs: { autocomplete: "off" } });
  const kind = signal(fetchKind(""));
  url.input.addEventListener("input", () => kind.set(fetchKind(url.value())));
  const kindNote = h("p", { class: "iso-kind" }, () => {
    const k = kind();
    return k === "magnet" || k === "torrent" ? t("iso_kind_torrent") : k === "http" ? t("iso_kind_http") : t("iso_kind_hint");
  });
  const f = form({
    label: t("iso_from_link"),
    fields: [url, fname],
    extra: [kindNote],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      const k = fetchKind(url.value());
      if (!k) out.push([url, t("iso_url_bad")]);
      const n = fname.value().trim();
      if (n) {
        const p = isoNameProblem(k === "magnet" && !/\.iso$/i.test(n) ? n + ".iso" : n);
        if (p) out.push([fname, nameProblemText(p)]);
      }
      return out;
    },
    submit: async () => {
      const link = url.value().trim();
      const name = fname.value().trim();
      await api("/api/isos/fetch", { method: "POST", body: { url: link, filename: name || undefined } });
      const shown = name || shortLink(link);
      toast.ok(t("iso_fetch_started", { name: shown }), t("iso_fetch_started_d"));
      logActivity(t("iso_fetch_started", { name: shown }));
      url.set("");
      fname.set("");
      kind.set(null);
      void poll();
    },
    actions: (busy) => [button({ label: t("iso_fetch"), icon: "download", type: "submit", busy })],
    class: "iso-link",
  });

  // ---- downloads not shown elsewhere (links typed by hand)
  const elsewhere = new Set(CATALOG.map((c) => c.file).filter(Boolean));
  const other = h("div", { class: "dl-other" });
  effect(() => {
    const vis = visibleDownloads(downloads(), Date.now()).filter((d) => !elsewhere.has(d.name) && !/^base-.*\.qcow2$/.test(d.name));
    other.replaceChildren(
      ...(vis.length ? [h("h4", { class: "iso-add__h" }, t("iso_dl_title")), h("ul", { class: "dl-list" }, vis.map((d) => h("li", { class: "dl-list__row" }, h("span", { class: "dl-list__name" }, d.name), downloadMeter(d))))] : [])
    );
  });

  const tunnel = h("p", { class: "iso-tip" }, icon("shield-check", { size: 16 }), h("span", null, t("iso_tunnel"), " ", h("code", null, "ssh -L 13501:localhost:13501 user@server")));

  const el = section(
    { title: t("iso_add"), class: "iso-add" },
    h(
      "div",
      { class: "iso-add__grid" },
      h("div", { class: "iso-add__col" }, h("h3", { class: "iso-add__h" }, t("iso_from_file")), panel, picker, tunnel, live),
      h("div", { class: "iso-add__col" }, h("h3", { class: "iso-add__h" }, t("iso_from_link")), f.el, other)
    )
  );
  return {
    el,
    pick: () => {
      if (!uploading()) picker.click();
    },
  };
}

function uploadLine(loaded: number, total: number, rate: number | null, eta: number | null): string {
  let s = fmt.bytesPair(loaded, total);
  if (rate !== null) s += " · " + t("iso_rate", { rate: fmt.bytes(rate) });
  if (eta !== null) s += " · " + t("iso_eta", { time: fmt.duration(eta) });
  return s;
}

function shortLink(link: string): string {
  try {
    const u = new URL(link);
    return isoBase(u.pathname) || u.host;
  } catch {
    return link.slice(0, 40);
  }
}

function catalogSection(list: () => IsoFile[], byName: () => Map<string, IsoDownload>, poll: () => Promise<void>): HTMLElement {
  const start = async (c: CatalogEntry, busy: Signal<boolean>) => {
    if (!c.url) return;
    busy.set(true);
    try {
      await api("/api/isos/fetch", { method: "POST", body: { url: c.url, filename: c.file } });
      toast.ok(t("iso_fetch_started", { name: c.name }), t("iso_fetch_started_d"));
      logActivity(t("iso_fetch_started", { name: c.name }));
      await poll();
    } catch (e) {
      toast.error(t("iso_fetch_failed", { name: c.name }), errorText(e));
      logActivity(t("iso_fetch_failed", { name: c.name }), false);
    } finally {
      busy.set(false);
    }
  };
  const grid = h(
    "ul",
    { class: "cat", "aria-label": t("iso_catalog") },
    CATALOG.map((c) => {
      const busy = signal(false);
      const slot = h("div", { class: "cat__act" });
      effect(() => {
        const d = c.file ? byName().get(c.file) : undefined;
        if (!c.url) {
          slot.replaceChildren(linkButton({ label: t("iso_vendor_site"), href: c.site ?? "#", icon: "external-link", size: "sm", variant: "ghost", attrs: { target: "_blank", rel: "noopener noreferrer", "aria-label": t("iso_vendor_site_named", { name: c.name }) } }));
        } else if (d && !d.done) {
          slot.replaceChildren(downloadMeter(d));
        } else if (inLibrary(list(), c.file)) {
          slot.replaceChildren(h("span", { class: "cat__here" }, icon("check", { size: 16 }), t("iso_in_library")));
        } else {
          slot.replaceChildren(
            d && d.done && !d.ok ? h("span", { class: "cat__err" }, t("iso_dl_failed", { error: d.error || "?" })) : "",
            button({ label: t("iso_download"), icon: "download", size: "sm", busy, attrs: { "aria-label": t("iso_download_named", { name: c.name }) }, onClick: () => void start(c, busy) })
          );
        }
      });
      return h(
        "li",
        { class: "cat__item" },
        distroLogo(c.slug, { size: "lg" }),
        h("div", { class: "cat__id" }, h("span", { class: "cat__name" }, c.name), c.file ? h("code", { class: "cat__file" }, c.file) : h("span", { class: "cat__file" }, t("iso_vendor_only"))),
        slot
      );
    })
  );
  return section({ title: t("iso_catalog"), description: t("iso_catalog_d"), class: "iso-cat" }, grid);
}

function cloudSection(cloud: Resource<CloudList>, byName: () => Map<string, IsoDownload>, poll: () => Promise<void>): HTMLElement {
  const body = h("div");
  const fetching = signal<ReadonlySet<string>>(new Set());
  const start = async (img: CloudImage) => {
    fetching.set(new Set([...fetching.peek(), img.id]));
    try {
      const j = await api<{ cached?: boolean }>("/api/cloud-images/fetch", { method: "POST", body: { distro: img.id } });
      if (j.cached) toast.ok(t("iso_cloud_cached", { name: img.label }));
      else toast.ok(t("iso_cloud_started", { name: img.label }), t("iso_cloud_started_d"));
      logActivity(t("iso_cloud_started", { name: img.label }));
      await poll();
      await cloud.reload({ quiet: true });
    } catch (e) {
      toast.error(t("iso_cloud_failed", { name: img.label }), errorText(e));
      logActivity(t("iso_cloud_failed", { name: img.label }), false);
    } finally {
      const next = new Set(fetching.peek());
      next.delete(img.id);
      fetching.set(next);
    }
  };
  effect(() => {
    if (cloud.loading() && !cloud.data()) return void body.replaceChildren(skeleton("lines", 2));
    if (cloud.error() && !cloud.data())
      return void body.replaceChildren(callout({ tone: "warn", title: t("iso_cloud_load_failed"), body: cloud.error()!, action: button({ label: t("retry"), size: "sm", onClick: () => void cloud.reload() }) }));
    const data = cloud.data()!;
    if (!data.images.length) return void body.replaceChildren(emptyState({ icon: "database", title: t("iso_cloud_none") }));
    body.replaceChildren(
      h("p", { class: "cloud__pool" }, data.poolAuto ? t("iso_cloud_pool_auto", { pool: data.pool }) : t("iso_cloud_pool", { pool: data.pool })),
      h(
        "ul",
        { class: "cloud", "aria-label": t("iso_cloud") },
        data.images.map((img) => {
          const slot = h("div", { class: "cloud__state" });
          effect(() => {
            const d = byName().get(img.vol);
            if (d && !d.done) return void slot.replaceChildren(downloadMeter(d));
            if (img.present) return void slot.replaceChildren(h("span", { class: "cloud__ok" }, led("run"), t("iso_cloud_ready")));
            slot.replaceChildren(
              d && d.done && !d.ok ? h("span", { class: "cat__err" }, t("iso_dl_failed", { error: d.error || "?" })) : h("span", { class: "cloud__missing" }, led("idle"), t("iso_cloud_missing")),
              button({ label: t("iso_download"), icon: "download", size: "sm", busy: () => fetching().has(img.id), attrs: { "aria-label": t("iso_download_named", { name: img.label }) }, onClick: () => void start(img) })
            );
          });
          return h(
            "li",
            { class: "cloud__row" },
            distroLogo(detectDistro(img.id)?.slug ?? null),
            h("div", { class: "cloud__id" }, h("span", { class: "cloud__name" }, img.label), h("code", { class: "cloud__vol" }, img.vol)),
            slot
          );
        })
      )
    );
  });
  return section({ title: t("iso_cloud"), description: t("iso_cloud_d"), class: "iso-cloud" }, body);
}
