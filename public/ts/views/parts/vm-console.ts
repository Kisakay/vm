/**
 * VM console tab: the graphical console (noVNC / SPICE in a new tab, a
 * view-only link to share) and the serial terminal (xterm.js, loaded on
 * demand when someone connects).
 */
import { h } from "../../core/dom.js";
import { signal, effect } from "../../core/signal.js";
import type { Scope } from "../../core/scope.js";
import { t } from "../../core/i18n.js";
import { api } from "../../core/api.js";
import { vmStateKind } from "../../core/inventory.js";
import { button, section, facts, callout, led, toast, kbd } from "../../ui/index.js";
import { env } from "../../store.js";
import { openConsole, logActivity } from "../../actions.js";
import type { VmCtx } from "./vm-ctx.js";
import type { SerialState } from "./vm-serial.js";

export function consoleTab(c: VmCtx, scope: Scope): Node {
  return h("div", { class: "vm-tab" }, graphicsSection(c), serialSection(c, scope));
}

function graphicsSection(c: VmCtx): HTMLElement {
  const body = h("div", { class: "vm-stack" });
  const copying = signal(false);
  const copyViewLink = async () => {
    copying.set(true);
    try {
      const j = await api<{ url: string }>(c.path("/console"), { method: "POST", body: { viewOnly: true } });
      await navigator.clipboard.writeText(j.url);
      toast.ok(t("vm_volink_copied"), t("vm_volink_copied_d"));
      logActivity(t("vm_volink_copied") + " - " + c.name);
    } catch (e) {
      c.fail(t("toast_console_failed", { name: c.name }), e);
    } finally {
      copying.set(false);
    }
  };
  effect(() => {
    const v = c.vm();
    if (!v) return void body.replaceChildren();
    const g = v.graphics;
    const running = vmStateKind(v.state) === "run";
    const out: Node[] = [];
    if (!env().console) out.push(callout({ tone: "info", title: t("vm_gfx_disabled"), body: t("vm_gfx_disabled_d") }));
    else if (!g) out.push(callout({ tone: "info", title: t("vm_gfx_none"), body: t("vm_gfx_none_d") }));
    else {
      out.push(
        facts([
          [t("vm_f_protocol"), g.type.toUpperCase()],
          [t("vm_f_listen"), h("span", { class: "mono" }, (g.listen || "—") + (g.port > 0 ? ":" + g.port : ""))],
        ])
      );
      if (!running) out.push(callout({ tone: "info", title: t("vm_gfx_stopped"), body: t("vm_gfx_stopped_d") }));
      out.push(
        h(
          "div",
          { class: "vm-row" },
          button({ label: t("act_console"), icon: "external-link", disabled: !running, onClick: () => void openConsole(c.name) }),
          g.type === "vnc" ? button({ label: t("vm_volink"), icon: "eye", disabled: !running, busy: copying, onClick: () => void copyViewLink() }) : null
        )
      );
    }
    body.replaceChildren(...out);
  });
  return section({ title: t("vm_gfx"), description: t("vm_gfx_d") }, body);
}

const SERIAL_LED: Record<SerialState | "idle", "run" | "idle" | "busy" | "fault"> = { idle: "idle", loading: "busy", connecting: "busy", open: "run", closed: "idle", failed: "fault" };
const SERIAL_TEXT = {
  idle: "vm_serial_idle",
  loading: "vm_serial_loading",
  connecting: "vm_serial_connecting",
  open: "vm_serial_open",
  closed: "vm_serial_closed",
  failed: "vm_serial_failed",
} as const;

function serialSection(c: VmCtx, tabScope: Scope): HTMLElement {
  const state = signal<SerialState | "idle">("idle");
  const detail = signal("");
  let session: Scope | null = null;
  const screen = h("div", { class: "vm-term", hidden: true, "aria-label": t("vm_serial_screen", { name: c.name }) });

  const disconnect = () => {
    session?.dispose();
    session = null;
    screen.replaceChildren();
    screen.hidden = true;
    state.set("idle");
  };
  const connect = async () => {
    disconnect();
    const s = tabScope.child();
    session = s;
    state.set("loading");
    screen.hidden = false;
    try {
      const mod = await import("./vm-serial.js");
      if (!s.alive) return;
      mod.attachSerial(
        screen,
        s,
        c.path("/serial-ticket"),
        (st, d) => {
          if (session !== s) return;
          state.set(st);
          detail.set(d ?? "");
          if (st === "open") logActivity(t("vm_serial_log", { name: c.name }));
          if (st === "failed") toast.error(t("vm_serial_failed"), d);
        },
        () => toggle.focus()
      );
    } catch (e) {
      if (!s.alive) return;
      state.set("failed");
      detail.set(e instanceof Error ? e.message : String(e));
    }
  };
  const active = () => state() !== "idle" && state() !== "closed" && state() !== "failed";
  const toggle = button({
    label: () => (active() ? t("vm_serial_disconnect") : state() === "idle" ? t("vm_serial_connect") : t("vm_serial_reconnect")),
    icon: "terminal",
    disabled: () => !active() && vmStateKind(c.vm()?.state) !== "run",
    onClick: () => (active() ? disconnect() : void connect()),
  });
  const status = h(
    "p",
    { class: "vm-serial__status", role: "status" },
    led(() => SERIAL_LED[state()]),
    h("span", null, () => t(SERIAL_TEXT[state()])),
    h("span", { class: "vm-serial__detail", hidden: () => !detail() }, () => detail())
  );
  const notRunning = h("div", { hidden: () => vmStateKind(c.vm()?.state) === "run" }, callout({ tone: "info", title: t("vm_serial_stopped"), body: t("vm_serial_stopped_d") }));
  // Stop the terminal when the guest stops (the socket closes anyway).
  effect(() => {
    if (vmStateKind(c.vm()?.state) !== "run" && session) disconnect();
  });
  return section(
    { title: t("vm_serial"), description: t("vm_serial_d") },
    notRunning,
    h("div", { class: "vm-serial__bar" }, status, toggle),
    screen,
    h("p", { class: "vm-hint" }, t("vm_serial_keys_a"), " ", kbd("Ctrl", "]"), " ", t("vm_serial_keys_b"))
  );
}
