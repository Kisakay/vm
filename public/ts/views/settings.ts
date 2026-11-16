import { ic, esc, acctAvatar } from "../utils.js";
import { ENV_INFO, ROLE, EMAIL, PROFILE, NEED_ADMIN, setNeedAdmin, getBearer, setProfile, setSession, setRole, setEmail, NAV_POS, setNavPos } from "../store.js";
import { api } from "../api.js";
import { view, toast } from "../ui.js";
import { t, lang, setLang } from "../i18n/index.js";
import { theme, setTheme, ACCENTS, BGS, accent, setAccent, bgPreset, bgCustom, setBg, setBgCustom, hexToHsv, hsvToHex } from "../ui-theme.js";
import { qrSvg } from "../qr.js";

/** Current settings tab (module state, like DETAIL/WZ). */
let SET_TAB = "prefs";

/** Opens settings on a given tab (used by the ⌘K palette). Unknown tabs fall back in paintSetTab. */
export function setSettingsTab(tab: string): void {
  SET_TAB = tab;
}

export function vSettings(): void {
  view(
    (NEED_ADMIN ? claimCard() : "") +
    settingsNav() +
    '<div class="card" id="set-card-prefs" data-tab="prefs"><div class="card-h"><h2 class="card-t">' +
    ic("settings") +
    t("set_title") +
    "</h2></div><div class=\"card-c\">" +
    '<div class="setrow"><div class="grow"><b>' +
    t("set_lang") +
    "</b><p>" +
    t("set_lang_d") +
    '</p></div><div class="seg"><button id="lg-fr">FR</button><button id="lg-en">EN</button></div></div>' +
    '<div class="setrow"><div class="grow"><b>' +
    t("set_version") +
    "</b><p>" +
    t("set_version_d") +
    '</p></div><span class="badge mono" id="set-version">…</span></div>' +
    '<div class="setrow"><div class="grow"><b>' +
    t("set_endpoint") +
    '</b><p class="mono">' +
    esc(location.origin) +
    "</p></div>" +
    '<span class="badge">' +
    esc(ENV_INFO.mode) +
    (ENV_INFO.host ? " · " + esc(ENV_INFO.host) : "") +
    "</span></div>" +
    '<div class="setrow"><div class="grow"><b>' +
    t("set_console") +
    "</b><p>" +
    (ENV_INFO.console ? t("set_console_on") : t("set_console_off")) +
    "</p></div></div>" +
    '<div class="setrow"><div class="grow"><b>' +
    t("set_clear") +
    "</b><p>" +
    t("set_clear_d") +
    '</p></div><button class="btn btn-outline btn-sm" id="set-clear">' +
    ic("trash-2") +
    t("set_clear_btn") +
    "</button></div>" +
    "</div></div>" +
    appearanceCard() +
    (EMAIL ? accountCard() : "") +
    (ROLE === "admin" ? smtpCard() + testsCard() : "") +
    '<div class="card" style="margin-top:14px" id="set-card-about" data-tab="about"><div class="card-h"><h2 class="card-t">' +
    ic("server") +
    t("set_about") +
    "</h2></div>" +
    '<div class="card-c"><p class="card-d">' +
    t("set_about_d") +
    "</p></div></div>"
  );
  document.querySelectorAll("[data-settab]").forEach((b) => {
    b.addEventListener("click", () => {
      SET_TAB = b.getAttribute("data-settab") || "prefs";
      paintSetTab();
      document.getElementById("view")?.scrollTo({ top: 0 });
    });
  });
  paintSetTab();
  document.querySelectorAll("[data-acc]").forEach((b) => {
    b.addEventListener("click", () => {
      const p = ACCENTS.find((a) => a.id === b.getAttribute("data-acc"));
      setAccent(p?.color ?? null);
      paintThemeUI();
    });
  });
  mountColorPop("ac-accent-custom", () => accent() ?? "#38bdf8", (hex) => setAccent(hex));
  mountColorPop("ac-bg-custom", () => bgCustom() ?? "#0b1220", (hex) => setBgCustom(hex));
  // The "Custom" tag opens the same popover as the swatch (no OS dialog).
  document.getElementById("ac-bg-tag")?.addEventListener("click", (e) => {
    e.stopPropagation();
    const root = document.getElementById("ac-bg-custom");
    const pop = root?.querySelector(".colorpop") as HTMLElement | null;
    const well = root?.querySelector("[data-well]") as HTMLElement | null;
    if (!pop) return;
    const open = pop.hidden;
    document.querySelectorAll(".colorpop").forEach((x) => (x as HTMLElement).hidden = true);
    if (open) (well as HTMLElement | null)?.click();
  });
  document.querySelectorAll("[data-mode]").forEach((b) => {
    b.addEventListener("click", () => {
      const m = b.getAttribute("data-mode");
      if (m === "light" || m === "dark") { setTheme(m); paintThemeUI(); }
    });
  });
  document.querySelectorAll("[data-navpos]").forEach((b) => {
    b.addEventListener("click", () => {
      const v = b.getAttribute("data-navpos");
      if (v === "left" || v === "top") { setNavPos(v); paintNavPos(); }
    });
  });
  paintNavPos();
  document.querySelectorAll("[data-bg]").forEach((b) => {
    b.addEventListener("click", () => {
      setBg(b.getAttribute("data-bg") || "default");
      paintThemeUI();
    });
  });
  paintThemeUI();
  const fr = document.getElementById("lg-fr");
  const en = document.getElementById("lg-en");
  document.getElementById("set-clear")?.addEventListener("click", () => {
    try {
      localStorage.removeItem("vm_acts");
    } catch {
      /* storage unavailable */
    }
    toast(t("msg_cleared"));
  });
  document.getElementById("smtp-go")?.addEventListener("click", async () => {
    const toEl = document.getElementById("smtp-to") as HTMLInputElement | null;
    const res = document.getElementById("smtp-res");
    const btn = document.getElementById("smtp-go") as HTMLButtonElement | null;
    if (!toEl || !res) return;
    const to = toEl.value.trim().toLowerCase();
    if (!to) {
      res.innerHTML = '<span class="badge">' + t("set_smtp_empty") + "</span>";
      return;
    }
    if (btn) {
      btn.disabled = true;
      btn.textContent = "…";
    }
    res.innerHTML = '<span class="badge">' + t("set_smtp_sending") + "</span>";
    try {
      await api("/api/smtp-test", { method: "POST", body: JSON.stringify({ to }) });
      res.innerHTML = '<span class="badge badge-ok">' + ic("check") + t("set_smtp_ok") + "</span>";
      toast(t("set_smtp_ok"), to);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.innerHTML = '<span class="badge badge-danger">' + ic("x") + esc(msg) + "</span>";
      toast(t("set_smtp_fail"), msg, false);
    }
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = ic("send") + t("set_smtp_go");
    }
  });
  const l = lang();
  if (fr) {
    fr.classList.toggle("on", l === "fr");
    fr.addEventListener("click", () => setLang("fr"));
  }
  if (en) {
    en.classList.toggle("on", l === "en");
    en.addEventListener("click", () => setLang("en"));
  }
  if (EMAIL) bindAccount();
  if (ROLE === "admin") paintTests();

/** "Appearance" card: mode, accent, background + live preview (exact mirror, live CSS vars). */
function appearanceCard(): string {
  const accItems = ACCENTS.map(
    (a) =>
      '<button type="button" class="acc-item" data-acc="' +
      a.id +
      '" title="' +
      esc(t("th_acc_" + a.id)) +
      '">' +
      '<span class="swatch"' +
      (a.color ? ' style="background:' + a.color + '"' : ' style="background:conic-gradient(var(--txt) 50%, var(--bg) 50%)"') +
      '></span><span>' +
      esc(t("th_acc_" + a.id)) +
      "</span></button>"
  ).join("");
  const bgItems = BGS.map((b) => {
    const v = b.vars;
    const st = v
      ? ' style="--pv-bg:' + v["--bg"] + ";--pv-card:" + v["--card"] + ";--pv-mut:" + v["--mut"] + '"'
      : "";
    return (
      '<button type="button" class="bg-item" data-bg="' +
      b.id +
      '"' +
      st +
      '><span class="bg-mini" aria-hidden="true"><i></i><em></em></span><span class="bg-name">' +
      esc(t("th_bg_" + b.id)) +
      "</span></button>"
    );
  }).join("");
  return (
    '<div class="card appear" id="set-card-appearance" data-tab="appearance"><div class="card-h"><h2 class="card-t">' +
    ic("sun") +
    t("th_appearance") +
    '</h2><p class="card-d">' +
    t("th_appearance_d") +
    "</p></div>" +
    '<div class="card-c">' +
    '<div class="appear-sec"><div class="appear-secrow"><div class="grow"><b>' +
    t("th_mode") +
    "</b><p>" +
    t("set_theme_d") +
    '</p></div><div class="seg"><button type="button" data-mode="light">' +
    ic("sun") +
    t("th_mode_light") +
    '</button><button type="button" data-mode="dark">' +
    ic("moon") +
    t("th_mode_dark") +
    "</button></div></div>" +
    '<div class="appear-secrow" style="margin-top:12px"><div class="grow"><b>' +
    t("th_navpos") +
    "</b><p>" +
    t("th_navpos_d") +
    '</p></div><div class="seg"><button type="button" data-navpos="left">' +
    t("th_nav_left") +
    '</button><button type="button" data-navpos="top">' +
    t("th_nav_top") +
    "</button></div></div></div>" +
    '<div class="appear-sec"><b>' +
    t("th_accent") +
    "</b><p>" +
    t("th_accent_d") +
    '</p><div class="acc-grid">' +
    accItems +
    '<div class="colorpick" id="ac-accent-custom">' +
    '<button type="button" class="swatch" data-well title="' +
    esc(t("th_custom")) +
    '" aria-label="' +
    esc(t("th_custom")) +
    '"></button>' +
    '<div class="colorpop" hidden><div class="sv" data-sv><span data-cursor></span></div>' +
    '<input type="range" class="hue" data-hue min="0" max="360" step="1">' +
    '<div class="hexrow"><span class="hexprev" data-preview></span>' +
    '<input class="inp mono" data-hex maxlength="7" spellcheck="false" autocomplete="off" placeholder="#38bdf8"></div>' +
    "</div></div>" +
    "</div></div>" +
    '<div class="appear-sec"><b>' +
    t("th_bg") +
    "</b><p>" +
    t("th_bg_d") +
    '</p><div class="bg-grid">' +
    bgItems +
    "</div>" +
    '<div class="appear-customrow">' +
    '<div class="colorpick" id="ac-bg-custom" data-custom-wrap>' +
    '<button type="button" class="swatch" data-well title="' +
    esc(t("th_custom")) +
    '" aria-label="' +
    esc(t("th_custom")) +
    '"></button>' +
    '<div class="colorpop" hidden><div class="sv" data-sv><span data-cursor></span></div>' +
    '<input type="range" class="hue" data-hue min="0" max="360" step="1">' +
    '<div class="hexrow"><span class="hexprev" data-preview></span>' +
    '<input class="inp mono" data-hex maxlength="7" spellcheck="false" autocomplete="off" placeholder="#0b1220"></div>' +
    "</div></div>" +
    '<button type="button" class="badge badge-custom" id="ac-bg-tag" data-custom-open>' +
    esc(t("th_custom")) +
    "</button></div></div>" +
    '<div class="appear-sec"><b>' +
    t("th_preview") +
    "</b><p>" +
    t("th_preview_d") +
    "</p>" +
    '<div class="appear-preview" aria-hidden="true">' +
    '<div class="pv-top"><span class="pv-logo"></span><span class="pv-line"></span><span class="pv-search"></span></div>' +
    '<div class="pv-body"><div class="pv-card"><b>VM-01</b><p>Debian 12 · 2 vCPU · 4 GiB</p>' +
    '<div class="pv-btns"><button type="button" class="btn btn-default btn-sm" tabindex="-1">' +
    t("start") +
    '</button><button type="button" class="btn btn-outline btn-sm" tabindex="-1">' +
    t("stop") +
    '</button></div><div class="pv-badges"><span class="badge badge-ok">' +
    t("st_running") +
    '</span><span class="badge">linux</span><span class="badge mono">4 GiB</span></div></div>' +
    '<div class="pv-kpis"><div class="pv-kpi"><b>8</b><span>' +
    t("st_vms") +
    "</span></div>" +
    '<div class="pv-kpi"><b>16</b><span>vCPU</span></div>' +
    '<div class="pv-kpi"><span class="node-heart" aria-hidden="true"><svg class="ic"><use href="#i-heart"/></svg></span><span>live</span></div>' +
    "</div></div></div>" +
    "</div>" +
    "</div></div>"
  );
}
/** "SMTP" card (admin): send test, kept out of preferences to separate admin/user. */
function smtpCard(): string {
  return (
    '<div class="card" style="margin-top:14px" id="set-card-smtp" data-tab="smtp"><div class="card-h"><h2 class="card-t">' +
    ic("send") +
    t("set_smtp") +
    '</h2><p class="card-d">' +
    t("set_smtp_d") +
    "</p></div>" +
    '<div class="card-c"><div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<input id="smtp-to" class="inp mono" type="email" placeholder="test@example.com" style="flex:1;min-width:200px">' +
    '<button class="btn btn-outline btn-sm" id="smtp-go">' +
    ic("send") +
    t("set_smtp_go") +
    "</button></div>" +
    '<div id="smtp-res" style="margin-top:8px"></div></div></div>'
  );
}

/** Settings sub-navigation: tabs (a single section visible). */
function settingsNav(): string {
  const chips: Array<[string, string]> = [["prefs", t("set_title")], ["appearance", t("th_appearance")]];
  if (EMAIL) chips.push(["profile", t("prof_title")], ["security", t("sec_security")], ["ssh", t("acct_ssh")], ["sess", t("acct_sessions")]);
  if (ROLE === "admin") chips.push(["smtp", t("set_smtp")], ["tests", t("tst_title")]);
  chips.push(["about", t("set_about")]);
  return (
    '<div class="subnav">' +
    chips.map(([id, label]) => '<button type="button" data-settab="' + id + '">' + esc(label) + "</button>").join("") +
    "</div>"
  );
}

/** Reflects the navigation position on the seg (left/top). */
function paintNavPos(): void {
  document.querySelectorAll("[data-navpos]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-navpos") === NAV_POS));
}

/** Reflects the current accent/background on the swatches (dots + seg). */
function paintThemeUI(): void {
  const mode = theme();
  document.querySelectorAll("[data-mode]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-mode") === mode));
  const cur = accent();
  document.querySelectorAll("[data-acc]").forEach((b) => {
    const p = ACCENTS.find((a) => a.id === b.getAttribute("data-acc"));
    b.classList.toggle("on", (p?.color ?? null) === cur);
  });
  paintWell("ac-accent-custom", cur);
  const bg = bgPreset();
  document.querySelectorAll("[data-bg]").forEach((b) => b.classList.toggle("on", b.getAttribute("data-bg") === bg));
  const bc = document.getElementById("ac-bg-custom");
  bc?.classList.toggle("on", bg === "custom");
  paintWell("ac-bg-custom", bgCustom());
  const tag = document.getElementById("ac-bg-tag");
  if (tag) {
    const custom = bg === "custom";
    tag.classList.toggle("badge-ok", custom);
  }
}

/** Reflects the color on the swatch + popover fields. */
function paintWell(id: string, hex: string | null): void {
  const root = document.getElementById(id);
  if (!root) return;
  const well = root.querySelector("[data-well]") as HTMLElement | null;
  if (well) {
    well.style.background = hex ?? "conic-gradient(var(--txt) 50%, var(--bg) 50%)";
    well.classList.toggle("on", id === "ac-bg-custom" ? bgPreset() === "custom" : !!hex);
  }
  if (hex) syncColorPop(root, hex);
}

/** Mounts the custom popover (SV square + hue + hex, live). */
function mountColorPop(id: string, get: () => string, set: (hex: string) => void): void {
  const root = document.getElementById(id);
  if (!root) return;
  const well = root.querySelector("[data-well]") as HTMLElement | null;
  const pop = root.querySelector(".colorpop") as HTMLElement | null;
  const sv = root.querySelector("[data-sv]") as HTMLElement | null;
  const cursor = root.querySelector("[data-cursor]") as HTMLElement | null;
  const hue = root.querySelector("[data-hue]") as HTMLInputElement | null;
  const hexIn = root.querySelector("[data-hex]") as HTMLInputElement | null;
  const preview = root.querySelector("[data-preview]") as HTMLElement | null;
  if (!well || !pop || !sv || !cursor || !hue || !hexIn || !preview) return;
  let hsv = hexToHsv(get()) ?? { h: 210, s: 70, v: 90 };

  const render = () => {
    const hex = hsvToHex(hsv.h, hsv.s, hsv.v);
    well.style.background = hex;
    sv.style.background =
      "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, hsl(" + hsv.h + ",100%,50%))";
    cursor.style.left = hsv.s + "%";
    cursor.style.top = 100 - hsv.v + "%";
    if (document.activeElement !== hue) hue.value = String(hsv.h);
    if (document.activeElement !== hexIn) hexIn.value = hex;
    preview.style.background = hex;
  };
  const pick = () => {
    const hex = hsvToHex(hsv.h, hsv.s, hsv.v);
    set(hex);
    render();
    paintThemeUI();
  };
  const fromEvent = (e: PointerEvent) => {
    const r = sv.getBoundingClientRect();
    hsv.s = Math.max(0, Math.min(100, ((e.clientX - r.left) / Math.max(1, r.width)) * 100));
    hsv.v = Math.max(0, Math.min(100, 100 - ((e.clientY - r.top) / Math.max(1, r.height)) * 100));
  };
  well.addEventListener("click", (e) => {
    e.stopPropagation();
    const open = pop.hidden;
    document.querySelectorAll(".colorpop").forEach((p) => (p as HTMLElement).hidden = true);
    if (open) {
      hsv = hexToHsv(get()) ?? hsv;
      render();
      pop.hidden = false;
    } else {
      pop.hidden = true;
    }
  });
  sv.addEventListener("pointerdown", (e) => {
    (sv as HTMLElement).setPointerCapture?.((e as PointerEvent).pointerId);
    fromEvent(e as PointerEvent);
    pick();
    const move = (m: PointerEvent) => {
      fromEvent(m);
      pick();
    };
    const up = () => {
      sv.removeEventListener("pointermove", move as EventListener);
      sv.removeEventListener("pointerup", up as EventListener);
      sv.removeEventListener("pointercancel", up as EventListener);
    };
    sv.addEventListener("pointermove", move as EventListener);
    sv.addEventListener("pointerup", up as EventListener);
    sv.addEventListener("pointercancel", up as EventListener);
  });
  hue.addEventListener("input", () => {
    hsv.h = Number(hue.value) || 0;
    pick();
  });
  hexIn.addEventListener("change", () => {
    let v = hexIn.value.trim();
    if (/^[0-9a-fA-F]{3}$/.test(v) || /^[0-9a-fA-F]{6}$/.test(v)) v = "#" + v;
    const parsed = hexToHsv(v);
    if (parsed) {
      hsv = parsed;
      pick();
    } else {
      render();
    }
  });
  // Self-removing document listeners: re-rendering the appearance tab used
  // to stack a new pair per colour picker (detached pickers never freed).
  const onDown = (e: PointerEvent) => {
    if (!root.isConnected) return off();
    if (!pop.hidden && !root.contains(e.target as Node)) pop.hidden = true;
  };
  const onKey = (e: KeyboardEvent) => {
    if (!root.isConnected) return off();
    if (e.key === "Escape" && !pop.hidden) {
      e.stopPropagation();
      pop.hidden = true;
    }
  };
  const off = (): void => {
    document.removeEventListener("pointerdown", onDown);
    document.removeEventListener("keydown", onKey);
  };
  document.addEventListener("pointerdown", onDown);
  document.addEventListener("keydown", onKey);
  render();
}

/** Syncs an open/mounted popover with an external color (presets). */
function syncColorPop(root: Element, hex: string): void {
  const parsed = hexToHsv(hex);
  if (!parsed) return;
  const hue = root.querySelector("[data-hue]") as HTMLInputElement | null;
  const hexIn = root.querySelector("[data-hex]") as HTMLInputElement | null;
  const preview = root.querySelector("[data-preview]") as HTMLElement | null;
  const sv = root.querySelector("[data-sv]") as HTMLElement | null;
  const cursor = root.querySelector("[data-cursor]") as HTMLElement | null;
  if (hue) hue.value = String(parsed.h);
  if (hexIn) hexIn.value = hex;
  if (preview) preview.style.background = hex;
  if (sv) {
    sv.style.background =
      "linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, hsl(" + parsed.h + ",100%,50%))";
  }
  if (cursor) {
    cursor.style.left = parsed.s + "%";
    cursor.style.top = 100 - parsed.v + "%";
  }
}

/** Shows the current tab (pre-rendered content: instant switch, no loader). */
function paintSetTab(): void {
  const chips = Array.from(document.querySelectorAll("[data-settab]"));
  if (!chips.some((b) => b.getAttribute("data-settab") === SET_TAB)) {
    SET_TAB = chips[0]?.getAttribute("data-settab") ?? "prefs";
  }
  chips.forEach((b) => b.classList.toggle("on", b.getAttribute("data-settab") === SET_TAB));
  document.querySelectorAll("[data-tab]").forEach((el) => {
    el.classList.toggle("on", el.getAttribute("data-tab") === SET_TAB);
  });
}

/** "24h test health" card (admin): last run of the vm-tests timer. */
function testsCard(): string {
  return (
    '<div class="card" style="margin-top:14px" id="set-card-tests" data-tab="tests"><div class="card-h"><h2 class="card-t">' +
    ic("activity") +
    t("tst_title") +
    '</h2></div><div class="card-c"><p class="card-d">' +
    t("tst_d") +
    '</p><div id="tst-box"><div class="skel" style="height:64px"></div></div></div></div>'
  );
}

interface TestSuiteUI {
  name: string;
  ok: boolean;
  ms: number;
  tail: string;
}

async function paintTests(): Promise<void> {
  const box = document.getElementById("tst-box");
  if (!box) return;
  try {
    const j = (await api("/api/tests/status")) as {
      status: { t: string; ok: boolean; suites: TestSuiteUI[] } | null;
    };
    if (!j.status) {
      box.innerHTML = '<p class="card-d">' + t("tst_none") + "</p>";
      return;
    }
    const st = j.status;
    box.innerHTML =
      '<p><span class="badge ' +
      (st.ok ? "badge-ok" : "") +
      '">' +
      (st.ok ? t("tst_ok") : t("tst_fail")) +
      "</span> " +
      '<span class="mono" style="font-size:12px">' +
      esc(st.t) +
      "</span></p>" +
      st.suites
        .map(
          (s) =>
            "<details><summary>" +
            '<span class="badge ' +
            (s.ok ? "badge-ok" : "") +
            '">' +
            esc(s.name) +
            "</span> " +
            '<span class="mono" style="font-size:11px">' +
            s.ms +
            "ms</span></summary>" +
            '<pre class="mono" style="font-size:11px;white-space:pre-wrap;word-break:break-all">' +
            esc(s.tail || "—") +
            "</pre></details>"
        )
        .join("");
  } catch {
    box.innerHTML = '<p class="card-d">' + t("msg_err") + "</p>";
  }
}
  if (NEED_ADMIN) bindClaim();

/** "Admin account required" card: the API key has no email - create the 1st admin account. */
function claimCard(): string {
  return (
    '<div class="card card-danger" style="margin-top:14px"><div class="card-h"><h2 class="card-t">' +
    ic("shield-check") +
    t("claim_title") +
    '</h2></div><div class="card-c"><p class="card-d">' +
    t("claim_d") +
    "</p>" +
    '<div style="display:flex;gap:8px;flex-wrap:wrap">' +
    '<input id="cl-first" class="inp" style="flex:1;min-width:120px" maxlength="64" autocomplete="given-name" placeholder="' +
    t("prof_first") +
    '">' +
    '<input id="cl-last" class="inp" style="flex:1;min-width:120px" maxlength="64" autocomplete="family-name" placeholder="' +
    t("prof_last") +
    '"></div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">' +
    '<input id="cl-email" class="inp mono" style="flex:1;min-width:180px" type="email" autocomplete="email" placeholder="admin@example.com">' +
    '<input id="cl-pw" type="password" class="inp mono" style="flex:1;min-width:140px" autocomplete="new-password" placeholder="' +
    t("acct_new") +
    '"></div>' +
    '<div id="cl-err" class="err"></div>' +
    '<button class="btn btn-default btn-sm" id="cl-go" style="margin-top:8px">' +
    ic("check") +
    t("claim_go") +
    "</button></div></div>"
  );
}

function bindClaim(): void {
  document.getElementById("cl-go")?.addEventListener("click", async () => {
    const g = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value ?? "";
    const err = document.getElementById("cl-err");
    try {
      const j = (await api("/api/auth/claim-admin", {
        method: "POST",
        body: JSON.stringify({ first_name: g("cl-first"), last_name: g("cl-last"), email: g("cl-email"), password: g("cl-pw") }),
      })) as { session?: string; role?: string; email?: string; first_name?: string; last_name?: string; avatar?: string; user_id?: string | null };
      if (j.session) setSession(j.session);
      setRole("admin");
      setEmail(j.email ?? null);
      setProfile({ first_name: j.first_name ?? "", last_name: j.last_name ?? "", avatar: j.avatar ?? "", user_id: j.user_id ?? "" });
      setNeedAdmin(false);
      toast(t("claim_ok"));
      location.hash = "#/dashboard";
      location.reload();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (err) err.textContent = msg;
      else toast(t("claim_fail"), msg, false);
    }
  });
}
/** "My account" card (account sessions): profile, password, TOTP, SSH, sessions. */
function accountCard(): string {
  return (
    '<div class="card" style="margin-top:14px" id="set-card-profile" data-tab="profile"><div class="card-h"><h2 class="card-t">' +
    ic("user") +
    t("prof_title") +
    '</h2></div><div class="card-c">' +
    '<div class="setrow"><div class="grow"><b>' +
    t("prof_title") +
    "</b><p>" +
    t("prof_d") +
    '</p><div class="prof-avatar-row">' +
    acctAvatar(
      {
        id: PROFILE.user_id,
        email: EMAIL ?? "",
        first_name: PROFILE.first_name,
        last_name: PROFILE.last_name,
        avatar: PROFILE.avatar,
      },
      64,
      "acct-av-lg",
      "ac-avatar"
    ) +
    '<div class="prof-avatar-btns"><label class="btn btn-outline btn-sm" style="cursor:pointer">' +
    t("prof_avatar") +
    '<input id="ac-avatar-file" type="file" accept=".png,.jpg,.jpeg,.webp" style="display:none"></label>' +
    '<button class="btn btn-ghost btn-sm" id="ac-avatar-rm">' +
    t("prof_avatar_rm") +
    "</button></div></div>" +
    '<p class="card-d prof-avatar-hint">' +
    t("prof_avatar_d") +
    '</p><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">' +
    '<input id="ac-first" class="inp" style="flex:1;min-width:140px" maxlength="64" autocomplete="given-name" placeholder="' +
    t("prof_first") +
    '">' +
    '<input id="ac-last" class="inp" style="flex:1;min-width:140px" maxlength="64" autocomplete="family-name" placeholder="' +
    t("prof_last") +
    '"></div></div><button class="btn btn-outline btn-sm" id="ac-prof-save">' +
    ic("check") +
    t("prof_save") +
    "</button></div>" +
    '<div class="setrow email-row"><div class="grow"><b>' +
    t("acct_email") +
    '</b><div id="ac-email-box" class="email-form" style="display:none">' +
    '<input id="ac-email-new" type="email" class="inp mono" autocomplete="email" placeholder="' +
    t("acct_email_new_ph") +
    '">' +
    '<button class="btn btn-outline btn-sm" id="ac-email-send">' +
    ic("send") +
    t("acct_email_send") +
    "</button></div>" +
    '<div id="ac-email-codebox" class="email-form" style="display:none">' +
    '<input id="ac-email-code" class="inp mono" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="' +
    t("acct_email_code_ph") +
    '">' +
    '<button class="btn btn-default btn-sm" id="ac-email-confirm">' +
    ic("check") +
    t("acct_email_confirm") +
    "</button></div>" +
    '<div id="ac-email-status" class="email-status"></div></div><div class="email-side"><span class="badge mono" id="ac-email-badge">' +
    esc(EMAIL ?? "?") +
    "</span>" +
    '<button class="btn btn-outline btn-sm" id="ac-email-change">' +
    t("acct_email_change") +
    "</button></div></div>" +
    "</div></div>" +
    '<div class="card" style="margin-top:14px" id="set-card-security" data-tab="security"><div class="card-h"><h2 class="card-t">' +
    ic("shield-check") +
    t("sec_security") +
    '</h2></div><div class="card-c">' +
    '<div class="setrow"><div class="grow"><b>' +
    t("acct_chpw") +
    "</b><p>" +
    t("acct_chpw_d") +
    '</p><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">' +
    '<input id="ac-cur" type="password" class="inp mono" style="flex:1;min-width:140px" autocomplete="current-password" placeholder="' +
    t("acct_cur") +
    '">' +
    '<input id="ac-new" type="password" class="inp mono" style="flex:1;min-width:140px" autocomplete="new-password" placeholder="' +
    t("acct_new") +
    '"></div></div><button class="btn btn-outline btn-sm" id="ac-chpw">' +
    ic("check") +
    t("acct_chpw_btn") +
    "</button></div>" +
    '<div class="setrow totp-row"><div class="grow"><b>' +
    t("acct_totp") +
    '</b><div id="ac-totp-state"><div class="skel" style="height:20px"></div></div>' +
    '<div id="ac-totp-box"></div><div id="ac-totp-actions" class="totp-actions"></div></div></div>' +
    "</div></div>" +
    '<div class="card" style="margin-top:14px" id="set-card-ssh" data-tab="ssh"><div class="card-h"><h2 class="card-t">' +
    ic("key-round") +
    t("acct_ssh") +
    '</h2></div><div class="card-c"><p class="card-d">' +
    t("acct_ssh_d") +
    '</p><div id="ac-ssh-list"><div class="skel" style="height:56px"></div></div>' +
    '<div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">' +
    '<input id="ac-ssh-key" class="inp mono" style="flex:2;min-width:200px" autocomplete="off" spellcheck="false" placeholder="' +
    t("acct_ssh_add_ph") +
    '">' +
    '<input id="ac-ssh-label" class="inp" style="flex:1;min-width:120px" maxlength="64" placeholder="' +
    t("acct_ssh_label_ph") +
    '">' +
    '<button class="btn btn-default btn-sm" id="ac-ssh-add">' +
    ic("plus") +
    t("acct_ssh_add") +
    "</button></div></div></div>" +
    '<div class="card" style="margin-top:14px" id="set-card-sess" data-tab="sess"><div class="card-h"><h2 class="card-t">' +
    ic("laptop") +
    t("acct_sessions") +
    '</h2></div><div class="card-c"><p class="card-d">' +
    t("acct_sessions_d") +
    '</p><div id="ac-sess-list"><div class="skel" style="height:56px"></div></div>' +
    '<button class="btn btn-outline btn-sm" id="ac-sess-all" style="margin-top:8px">' +
    t("acct_sess_revoke_all") +
    "</button></div></div>"
  );
}

function bindAccount(): void {
  // Avatar is always displayed (photo or initial placeholder); repaint after
  // every profile change so the placeholder follows first/last name edits.
  const paintAcAvatar = () => {
    const slot = document.getElementById("ac-avatar");
    if (slot) {
      slot.outerHTML = acctAvatar(
        {
          id: PROFILE.user_id,
          email: EMAIL ?? "",
          first_name: PROFILE.first_name,
          last_name: PROFILE.last_name,
          avatar: PROFILE.avatar,
        },
        64,
        "acct-av-lg",
        "ac-avatar"
      );
    }
    const rm = document.getElementById("ac-avatar-rm") as HTMLButtonElement | null;
    if (rm) rm.style.display = PROFILE.avatar ? "" : "none";
  };
  // Profile: prefills from /api/auth/verify.
  api("/api/auth/verify")
    .then((v: unknown) => {
      const o = v as { first_name?: string; last_name?: string; avatar?: string; user_id?: string };
      const f = document.getElementById("ac-first") as HTMLInputElement | null;
      const l = document.getElementById("ac-last") as HTMLInputElement | null;
      if (f) f.value = o.first_name ?? "";
      if (l) l.value = o.last_name ?? "";
      if (o.user_id) {
        setProfile({
          first_name: o.first_name ?? "",
          last_name: o.last_name ?? "",
          avatar: o.avatar ?? "",
          user_id: o.user_id,
        });
        paintAcAvatar();
      }
    })
    .catch(() => {});
  document.getElementById("ac-prof-save")?.addEventListener("click", async () => {
    const f = (document.getElementById("ac-first") as HTMLInputElement | null)?.value ?? "";
    const l = (document.getElementById("ac-last") as HTMLInputElement | null)?.value ?? "";
    try {
      await api("/api/auth/profile", { method: "PUT", body: JSON.stringify({ first_name: f, last_name: l }) });
      setProfile({ first_name: f.trim(), last_name: l.trim(), avatar: PROFILE.avatar });
      toast(t("prof_saved"));
    } catch (e) {
      toast(t("prof_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  document.getElementById("ac-avatar-file")?.addEventListener("change", async (e) => {
    const inp = e.target as HTMLInputElement | null;
    const file = inp?.files?.[0];
    if (!file) return;
    const fd = new FormData();
    fd.append("avatar", file);
    try {
      const r = await fetch("/api/auth/avatar", {
        method: "POST",
        headers: { Authorization: "Bearer " + getBearer() },
        body: fd,
      });
      const j = (await r.json().catch(() => null)) as { ok?: boolean; error?: string; avatar?: string } | null;
      if (!r.ok || !j?.ok) throw new Error((j && j.error) || "HTTP " + r.status);
      setProfile({ first_name: PROFILE.first_name, last_name: PROFILE.last_name, avatar: j.avatar ?? "" });
      paintAcAvatar();
      toast(t("prof_saved"));
    } catch (err) {
      toast(t("prof_avatar_fail"), err instanceof Error ? err.message : String(err), false);
    }
    if (inp) inp.value = "";
  });
  document.getElementById("ac-avatar-rm")?.addEventListener("click", async () => {
    try {
      await api("/api/auth/avatar", { method: "DELETE" });
      setProfile({ first_name: PROFILE.first_name, last_name: PROFILE.last_name, avatar: "" });
      paintAcAvatar();
      toast(t("prof_saved"));
    } catch (e) {
      toast(t("prof_avatar_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  document.getElementById("ac-chpw")?.addEventListener("click", async () => {
    const cur = (document.getElementById("ac-cur") as HTMLInputElement | null)?.value ?? "";
    const nw = (document.getElementById("ac-new") as HTMLInputElement | null)?.value ?? "";
    try {
      await api("/api/auth/password", { method: "POST", body: JSON.stringify({ current: cur, new: nw }) });
      toast(t("acct_chpw_ok"));
      const c = document.getElementById("ac-cur") as HTMLInputElement | null;
      const n = document.getElementById("ac-new") as HTMLInputElement | null;
      if (c) c.value = "";
      if (n) n.value = "";
    } catch (e) {
      toast(t("acct_chpw_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  const emailStatus = (html: string) => {
    const st = document.getElementById("ac-email-status");
    if (st) st.innerHTML = html;
  };
  document.getElementById("ac-email-change")?.addEventListener("click", () => {
    const box = document.getElementById("ac-email-box") as HTMLElement | null;
    if (!box) return;
    const open = box.style.display === "none";
    box.style.display = open ? "flex" : "none";
    if (open) document.getElementById("ac-email-new")?.focus();
  });
  document.getElementById("ac-email-send")?.addEventListener("click", async () => {
    const inp = document.getElementById("ac-email-new") as HTMLInputElement | null;
    const email = inp?.value.trim().toLowerCase() ?? "";
    if (!email) return;
    try {
      await api("/api/auth/email-request", { method: "POST", body: JSON.stringify({ email }) });
      emailStatus('<span class="badge badge-ok">' + t("acct_email_sent") + " " + esc(email) + "</span>");
      (document.getElementById("ac-email-codebox") as HTMLElement | null)?.style.setProperty("display", "flex");
      document.getElementById("ac-email-code")?.focus();
    } catch (e) {
      emailStatus('<span class="badge badge-danger">' + esc(e instanceof Error ? e.message : String(e)) + "</span>");
    }
  });
  document.getElementById("ac-email-confirm")?.addEventListener("click", async () => {
    const code = (document.getElementById("ac-email-code") as HTMLInputElement | null)?.value.trim() ?? "";
    if (!code) return;
    try {
      const j = (await api("/api/auth/email-confirm", { method: "POST", body: JSON.stringify({ code }) })) as { email?: string };
      if (j.email) {
        const badge = document.getElementById("ac-email-badge");
        if (badge) badge.textContent = j.email;
        setEmail(j.email);
      }
      emailStatus('<span class="badge badge-ok">' + t("acct_email_ok") + "</span>");
      const codeBox = document.getElementById("ac-email-codebox") as HTMLElement | null;
      if (codeBox) codeBox.style.display = "none";
      const codeInp = document.getElementById("ac-email-code") as HTMLInputElement | null;
      if (codeInp) codeInp.value = "";
    } catch (e) {
      emailStatus('<span class="badge badge-danger">' + esc(e instanceof Error ? e.message : String(e)) + "</span>");
    }
  });
  document.getElementById("ac-ssh-add")?.addEventListener("click", async () => {
    const key = (document.getElementById("ac-ssh-key") as HTMLInputElement | null)?.value.trim() ?? "";
    const label = (document.getElementById("ac-ssh-label") as HTMLInputElement | null)?.value.trim() ?? "";
    if (!key) return;
    try {
      await api("/api/auth/ssh-keys", { method: "POST", body: JSON.stringify({ key, label }) });
      const ki = document.getElementById("ac-ssh-key") as HTMLInputElement | null;
      const li = document.getElementById("ac-ssh-label") as HTMLInputElement | null;
      if (ki) ki.value = "";
      if (li) li.value = "";
      toast(t("acct_ssh_added"));
      paintSshKeys();
    } catch (e) {
      toast(t("acct_ssh_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  document.getElementById("ac-sess-all")?.addEventListener("click", async () => {
    try {
      await api("/api/auth/sessions?all=1", { method: "DELETE" });
      toast(t("acct_sess_revoked"));
      paintSessions();
    } catch (e) {
      toast(t("acct_sess_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  paintTotpState();
  paintSshKeys();
  paintSessions();
}

interface SshKeyUI {
  id: string;
  label: string;
  key_type: string;
  fingerprint: string;
}

async function paintSshKeys(): Promise<void> {
  const box = document.getElementById("ac-ssh-list");
  if (!box) return;
  let keys: SshKeyUI[] = [];
  try {
    const j = (await api("/api/auth/ssh-keys")) as { keys: SshKeyUI[] };
    keys = j.keys || [];
  } catch {
    box.innerHTML = '<p class="card-d">' + t("msg_err") + "</p>";
    return;
  }
  box.innerHTML = keys.length
    ? keys
        .map(
          (k) =>
            '<div class="setrow"><div class="grow"><b>' +
            esc(k.label) +
            '</b><p class="mono" style="word-break:break-all">' +
            esc(k.key_type) +
            " " +
            esc(k.fingerprint) +
            '</p></div><button class="btn btn-ghost btn-sm" data-sshdel="' +
            esc(k.id) +
            '" title="' +
            t("acct_ssh_del") +
            '">' +
            ic("trash-2") +
            "</button></div>"
        )
        .join("")
    : '<p class="card-d">' + t("acct_ssh_none") + "</p>";
  box.querySelectorAll("[data-sshdel]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await api("/api/auth/ssh-keys/" + encodeURIComponent(b.getAttribute("data-sshdel") || ""), { method: "DELETE" });
        toast(t("acct_ssh_removed"));
        paintSshKeys();
      } catch (e) {
        toast(t("acct_ssh_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
}

interface SessUI {
  id: string;
  current: boolean;
  createdAt: number;
  ip: string;
  expires: number;
  client?: { browser: string; os: string; device: string; lang: string };
  label?: string;
}

/** Lucide icon for the session device (see parseClient). */
function deviceIcon(device: string): string {
  if (device === "phone") return "smartphone";
  if (device === "tablet") return "tablet";
  if (device === "laptop") return "laptop";
  if (device === "server") return "server";
  return "monitor";
}

/** Readable session title (browser · OS), never empty. */
function sessTitle(c: SessUI["client"]): string {
  if (!c) return t("sess_unknown");
  const parts = [c.browser, c.os].filter((p) => p && p !== "?");
  return parts.length ? parts.join(" · ") : t("sess_unknown");
}

async function paintSessions(): Promise<void> {
  const box = document.getElementById("ac-sess-list");
  if (!box) return;
  let list: SessUI[] = [];
  try {
    const j = (await api("/api/auth/sessions")) as { sessions: SessUI[] };
    list = j.sessions || [];
  } catch {
    box.innerHTML = '<p class="card-d">' + t("msg_err") + "</p>";
    return;
  }
  list.sort((a, b) => Number(b.current || false) - Number(a.current || false));
  box.innerHTML = list.length
    ? list
        .map(
          (s) =>
            '<div class="setrow"><span style="display:grid;place-items:center;width:34px;height:34px;flex:none;border-radius:9px;background:var(--hover2);color:var(--mut);font-size:16px">' +
            ic(deviceIcon(s.client?.device ?? "unknown")) +
            '</span><div class="grow sess-grow"><b class="sess-title" data-sesstitle="' +
            esc(s.id) +
            '">' +
            esc(s.label || sessTitle(s.client)) +
            (s.current ? '<span class="sess-cur">' + t("acct_sess_current") + "</span>" : "") +
            '</b><div data-sessedit="' +
            esc(s.id) +
            '" style="display:none;gap:6px;margin-top:6px"><input class="inp mono" maxlength="64" value="' +
            esc(s.label || "") +
            '" placeholder="' +
            esc(sessTitle(s.client)) +
            '" style="flex:1;min-width:0;height:32px;font-size:13px">' +
            '<button class="btn btn-default btn-sm" data-sesssave="' +
            esc(s.id) +
            '">' +
            ic("check") +
            '</button><button class="btn btn-ghost btn-sm" data-sesscancel="' +
            esc(s.id) +
            '">✕</button></div><p class="mono" style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="' +
            esc(s.id + " · " + s.ip) +
            '">#' +
            esc(s.id.slice(0, 8)) +
            " · " +
            esc(s.ip) +
            " · " +
            esc(new Date(s.createdAt || 0).toLocaleString()) +
            (s.client?.lang && s.client.lang !== "?" ? " · " + esc(s.client.lang) : "") +
            "</p></div>" +
            '<button class="btn btn-ghost btn-sm" data-sessrename="' +
            esc(s.id) +
            '" title="' +
            t("acct_sess_rename") +
            '">' +
            ic("pencil") +
            "</button>" +
            (s.current
              ? ""
              : '<button class="btn btn-ghost btn-sm" data-sessdel="' +
                esc(s.id) +
                '" title="' +
                t("acct_sess_revoke") +
                '">' +
                ic("ban") +
                "</button>") +
            "</div>"
        )
        .join("")
    : '<p class="card-d">' + t("acct_sess_none") + "</p>";
  box.querySelectorAll("[data-sessrename]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.getAttribute("data-sessrename") || "";
      box.querySelectorAll("[data-sessedit]").forEach((e) => {
        (e as HTMLElement).style.display = e.getAttribute("data-sessedit") === id ? "flex" : "none";
      });
      const inp = box.querySelector('[data-sessedit="' + id + '"] input') as HTMLInputElement | null;
      inp?.focus();
      inp?.select();
    })
  );
  box.querySelectorAll("[data-sesscancel]").forEach((b) =>
    b.addEventListener("click", () => {
      const ed = box.querySelector('[data-sessedit="' + (b.getAttribute("data-sesscancel") || "") + '"]') as HTMLElement | null;
      if (ed) ed.style.display = "none";
    })
  );
  box.querySelectorAll("[data-sesssave]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.getAttribute("data-sesssave") || "";
      const inp = box.querySelector('[data-sessedit="' + id + '"] input') as HTMLInputElement | null;
      try {
        await api("/api/auth/sessions/" + encodeURIComponent(id), { method: "PUT", body: JSON.stringify({ label: inp?.value ?? "" }) });
        toast(t("acct_sess_renamed"));
        paintSessions();
      } catch (e) {
        toast(t("acct_sess_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
  box.querySelectorAll("[data-sessdel]").forEach((b) =>
    b.addEventListener("click", async () => {
      try {
        await api("/api/auth/sessions/" + encodeURIComponent(b.getAttribute("data-sessdel") || ""), { method: "DELETE" });
        toast(t("acct_sess_revoked"));
        paintSessions();
      } catch (e) {
        toast(t("acct_sess_fail"), e instanceof Error ? e.message : String(e), false);
      }
    })
  );
}

async function paintTotpState(): Promise<void> {
  const st = document.getElementById("ac-totp-state");
  const box = document.getElementById("ac-totp-box");
  const acts = document.getElementById("ac-totp-actions");
  if (!st || !box || !acts) return;
  let on = false;
  try {
    const v = (await api("/api/auth/verify")) as { totp?: boolean };
    on = !!v.totp;
  } catch {
    st.textContent = t("msg_err");
    return;
  }
  st.textContent = on ? t("acct_totp_on") : t("acct_totp_off");
  box.innerHTML = "";
  acts.innerHTML = "";
  if (on) {
    const dis = document.createElement("button");
    dis.className = "btn btn-outline btn-sm";
    dis.textContent = t("acct_totp_disable");
    dis.addEventListener("click", async () => {
      const pw = prompt(t("acct_cur"));
      if (!pw) return;
      try {
        await api("/api/auth/totp-disable", { method: "POST", body: JSON.stringify({ password: pw }) });
        toast(t("acct_totp_off"));
        paintTotpState();
      } catch (e) {
        toast(t("acct_totp_fail"), e instanceof Error ? e.message : String(e), false);
      }
    });
    acts.appendChild(dis);
    return;
  }
  const setup = document.createElement("button");
  setup.className = "btn btn-outline btn-sm";
  setup.textContent = t("acct_totp_setup");
  setup.addEventListener("click", async () => {
    try {
      const j = (await api("/api/auth/totp-setup")) as { secret: string; url: string };
      let qr = "";
      try {
        qr = qrSvg(j.url, 5);
      } catch {
        qr = ""; // fallback: secret + URL as text
      }
      box.innerHTML =
        '<div class="totp-setup">' +
        '<p class="card-d">' +
        t("acct_totp_scan") +
        "</p>" +
        (qr ? '<div class="totp-qr">' + qr + "</div>" : "") +
        '<div class="totp-secret"><code class="mono">' +
        esc(j.secret) +
        '</code><button class="btn btn-outline btn-sm" id="ac-totp-copy">' +
        t("d_copy") +
        "</button></div>" +
        '<div class="totp-confirm"><input id="ac-totp-code" class="inp mono" inputmode="numeric" placeholder="123456" maxlength="8">' +
        '<button class="btn btn-default btn-sm" id="ac-totp-go">' +
        t("acct_totp_enable") +
        "</button></div></div>";
      document.getElementById("ac-totp-copy")?.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(j.secret);
          toast(t("d_copied"));
        } catch {
          toast(t("msg_err"), "", false);
        }
      });
      document.getElementById("ac-totp-go")?.addEventListener("click", async () => {
        const code = (document.getElementById("ac-totp-code") as HTMLInputElement | null)?.value.trim() ?? "";
        try {
          await api("/api/auth/totp-enable", { method: "POST", body: JSON.stringify({ code }) });
          toast(t("acct_totp_on"));
          paintTotpState();
        } catch (e) {
          toast(t("acct_totp_fail"), e instanceof Error ? e.message : String(e), false);
        }
      });
    } catch (e) {
      toast(t("acct_totp_fail"), e instanceof Error ? e.message : String(e), false);
    }
  });
  acts.appendChild(setup);
}
  fetch("/health")
    .then((r) => r.json())
    .then((h: unknown) => {
      const el = document.getElementById("set-version");
      const v = (h as { version?: string })?.version;
      if (el) el.textContent = typeof v === "string" && v ? v : "?";
    })
    .catch(() => {
      const el = document.getElementById("set-version");
      if (el) el.textContent = "?";
    });
}
