/**
 * #/networks - libvirt virtual networks of the selected node.
 *
 * One row per network: LED + state, autostart switch, persistence, and the
 * start / stop action (admin; stopping cuts the machines attached to it,
 * so it asks first). Below, the NAT network creation form, which shows the
 * gateway and DHCP range the subnet will get before it is created.
 */
import { h } from "../core/dom.js";
import { computed, effect, signal } from "../core/signal.js";
import { t, tn } from "../core/i18n.js";
import type { ViewCtx } from "../core/router.js";
import { api, errorText } from "../core/api.js";
import { resource } from "../core/resource.js";
import type { VirtNet } from "../core/types.js";
import { section, table, led, skeleton, callout, emptyState, button, iconButton, confirmDialog, toast, textField, form, facts, type Field } from "../ui/index.js";
import { isAdmin, node } from "../store.js";
import { logActivity } from "../actions.js";
import { planSubnet, validObjectName } from "./parts/infra.js";

type NetAction = "start" | "destroy" | "autostart" | "noautostart";

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const { scope } = ctx;
  const admin = isAdmin();
  const nets = resource(scope, (signal) => api<{ networks: VirtNet[] }>("/api/networks", { signal }));
  scope.every(20_000, () => !document.hidden && void nets.reload({ quiet: true }));
  const busy = signal<ReadonlySet<string>>(new Set());
  const list = computed(() => nets.data()?.networks ?? []);

  const act = async (n: VirtNet, action: NetAction) => {
    if (action === "destroy") {
      const ok = await confirmDialog({ title: t("net_cf_stop_t", { name: n.name }), body: t("net_cf_stop_d"), confirmLabel: t("net_stop_named", { name: n.name }), danger: true });
      if (!ok) return;
    }
    busy.set(new Set([...busy.peek(), n.name]));
    const done: Record<NetAction, Parameters<typeof t>[0]> = { start: "net_started", destroy: "net_stopped", autostart: "net_autostart_on", noautostart: "net_autostart_off" };
    try {
      await api("/api/networks/" + encodeURIComponent(n.name) + "/" + action, { method: "POST" });
      toast.ok(t(done[action], { name: n.name }));
      logActivity(t(done[action], { name: n.name }));
      await nets.reload({ quiet: true });
    } catch (e) {
      toast.error(t("net_failed", { name: n.name }), errorText(e));
      logActivity(t("net_failed", { name: n.name }), false);
    } finally {
      const next = new Set(busy.peek());
      next.delete(n.name);
      busy.set(next);
    }
  };

  const body = h("div");
  effect(() => {
    if (nets.loading() && !nets.data()) return void body.replaceChildren(skeleton("lines", 3));
    if (nets.error() && !nets.data())
      return void body.replaceChildren(callout({ tone: "fault", title: t("net_load_failed"), body: nets.error()!, action: button({ label: t("retry"), size: "sm", onClick: () => void nets.reload() }) }));
    body.replaceChildren(
      table<VirtNet>({
        label: t("net_title"),
        rows: list,
        key: (n) => n.name,
        initialSort: { id: "name", dir: 1 },
        columns: [
          {
            id: "name",
            label: t("net_col_name"),
            sort: (n) => n.name,
            cell: (n) => h("span", { class: "net__name" }, led(n.state === "active" ? "run" : "idle", n.state === "active" ? t("net_active") : t("net_inactive")), h("code", null, n.name)),
          },
          { id: "state", label: t("col_state"), wide: true, sort: (n) => n.state, cell: (n) => h("span", { class: n.state === "active" ? "net__on" : "net__off" }, n.state === "active" ? t("net_active") : t("net_inactive")) },
          {
            id: "auto",
            label: t("net_col_autostart"),
            sort: (n) => (n.autostart ? 1 : 0),
            cell: (n) =>
              admin
                ? h("button", {
                    type: "button",
                    role: "switch",
                    class: "switch",
                    "aria-checked": n.autostart ? "true" : "false",
                    "aria-label": t("net_autostart_named", { name: n.name }),
                    disabled: () => busy().has(n.name),
                    onClick: () => void act(n, n.autostart ? "noautostart" : "autostart"),
                  }, h("span", { class: "switch__knob", "aria-hidden": "true" }))
                : n.autostart
                  ? t("net_yes")
                  : t("net_no"),
          },
          { id: "persist", label: t("net_col_persistent"), wide: true, cell: (n) => (n.persistent ? t("net_yes") : h("span", { class: "tag tag--warn" }, t("net_transient"))) },
          {
            id: "act",
            label: t("col_actions"),
            align: "end",
            cell: (n) =>
              admin
                ? n.state === "active"
                  ? button({ label: t("act_stop"), icon: "power", size: "sm", class: "net__act", busy: () => busy().has(n.name), attrs: { "aria-label": t("net_stop_named", { name: n.name }), title: t("net_stop_named", { name: n.name }) }, onClick: () => void act(n, "destroy") })
                  : button({ label: t("act_start"), icon: "play", size: "sm", class: "net__act", busy: () => busy().has(n.name), attrs: { "aria-label": t("net_start_named", { name: n.name }), title: t("net_start_named", { name: n.name }) }, onClick: () => void act(n, "start") })
                : "",
          },
        ],
        empty: () => emptyState({ icon: "network", title: t("net_empty"), body: admin ? t("net_empty_d") : undefined }),
      })
    );
  });

  const listSec = section(
    {
      title: t("net_title"),
      description: () => (nets.data() ? tn(list().length, "net_count_one", "net_count_many", { node: node() || "—" }) : t("net_hint")),
      actions: [iconButton({ icon: "refresh-cw", label: t("refresh"), size: "sm", onClick: () => void nets.reload() })],
    },
    body
  );
  const blocks: Node[] = [listSec];
  if (admin) blocks.push(createSection(() => nets.reload({ quiet: true }), list));
  root.append(h("div", { class: "infra" }, ...blocks));
}

function createSection(reload: () => Promise<void>, list: () => VirtNet[]): HTMLElement {
  const name = textField({ label: t("net_name"), required: true, mono: true, maxlength: 64, placeholder: "dmz", hint: t("net_name_hint"), attrs: { autocomplete: "off" } });
  const subnet = textField({ label: t("net_subnet"), required: true, mono: true, maxlength: 18, placeholder: "192.168.100.0/24", attrs: { autocomplete: "off", inputmode: "decimal" } });
  const sub = signal("");
  subnet.input.addEventListener("input", () => sub.set(subnet.value().trim()));
  const plan = computed(() => planSubnet(sub()));
  const preview = h("div", { class: "net-plan", "aria-live": "polite" });
  effect(() => {
    const p = plan();
    preview.replaceChildren(
      p
        ? facts([
            [t("net_gateway"), h("code", null, p.gateway)],
            [t("net_netmask"), h("code", null, p.netmask)],
            [t("net_dhcp"), h("code", null, p.dhcpFrom + " - " + p.dhcpTo)],
          ])
        : h("p", { class: "net-plan__hint" }, t("net_plan_hint"))
    );
  });
  const f = form({
    label: t("net_create_title"),
    fields: [name, subnet],
    extra: [preview],
    validate: () => {
      const out: Array<[Field<unknown>, string]> = [];
      const n = name.value().trim();
      if (!validObjectName(n)) out.push([name, t("net_bad_name")]);
      else if (list().some((x) => x.name === n)) out.push([name, t("net_name_taken")]);
      if (!planSubnet(subnet.value().trim())) out.push([subnet, t("net_bad_subnet")]);
      return out;
    },
    submit: async () => {
      const n = name.value().trim();
      await api("/api/networks", { method: "POST", body: { name: n, subnet: subnet.value().trim() } });
      toast.ok(t("net_created", { name: n }));
      logActivity(t("net_created", { name: n }));
      name.set("");
      subnet.set("");
      sub.set("");
      await reload();
    },
    actions: (busy) => [button({ label: t("net_create"), icon: "plus", type: "submit", variant: "primary", busy })],
    class: "net-form",
  });
  return section({ title: t("net_create_title"), description: t("net_create_d") }, f.el);
}
