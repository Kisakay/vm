/**
 * #/create - the wizard, a real sequence with a numbered stepper:
 *   Type (only when the node runs Incus) → VM: General → Resources → System
 *                                         → container: General → Limits → Access
 * Every step is built once and kept in the DOM (hidden), so going back
 * keeps what was typed. "Continue" validates the step inline (errors under
 * the fields, focus on the first); the last step creates the machine and
 * opens its page. An ISO preset from #/isos (`#/create?iso=<path>`, or
 * `vm_iso_preset` in sessionStorage) starts a VM directly on its ISO install
 * with that ISO selected (no Type step).
 */
import { h, icon, focusQuiet } from "../core/dom.js";
import { signal, computed, effect, untrack } from "../core/signal.js";
import { t, type Key } from "../core/i18n.js";
import { navigate, hrefOf, type ViewCtx } from "../core/router.js";
import { api, endpoints, errorText, isStale } from "../core/api.js";
import { getItem, setItem } from "../core/storage.js";
import type { HostStats, UserAccount } from "../core/types.js";
import { button, section, callout, copyField, openDialog, toast } from "../ui/index.js";
import { setTitle } from "../shell/page.js";
import { host, machines, incusAvailable, refreshInventory } from "../store.js";
import { stepsOf, type Kind, type VmStep, type CtStep } from "./parts/create-model.js";
import { choiceList, StepError, type WizardCtx, type StepPanel } from "./parts/create-common.js";
import { vmPath, type VmCreated } from "./parts/create-vm.js";
import { ctPath } from "./parts/create-ct.js";

type StepId = VmStep | CtStep;

const STEP_LABEL: Record<Kind, Record<string, Key>> = {
  vm: { kind: "create_step_kind", general: "create_step_general", resources: "create_step_resources", system: "create_step_system" },
  ct: { kind: "create_step_kind", general: "create_step_general", limits: "create_step_limits", access: "create_step_access" },
};
const STEP_DESC: Record<Kind, Record<string, Key>> = {
  vm: { kind: "create_kind_d", general: "create_vm_general_d", resources: "create_vm_resources_d", system: "create_vm_system_d" },
  ct: { kind: "create_kind_d", general: "create_ct_general_d", limits: "create_ct_limits_d", access: "create_ct_access_d" },
};

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  const { scope } = ctx;
  setTitle(t("create_title"));

  // ISO preset: `#/create?iso=<path>` (ISO library), or the 1.x sessionStorage hand-off.
  const preset = (ctx.query.get("iso") || "").trim() || getItem("vm_iso_preset", "session") || "";
  setItem("vm_iso_preset", null, "session");

  // ---------------------------------------------------------------- context
  const users = signal<UserAccount[] | null>(null);
  const usersError = signal<string | null>(null);
  api<{ users?: UserAccount[] }>("/api/users", { signal: scope.signal })
    .then((j) => users.set((j.users || []).filter((u) => u && u.id && u.email)))
    .catch((e) => {
      if (isStale(e)) return;
      usersError.set(errorText(e));
      users.set([]);
    });
  // Host capacity: the live channel feeds it; read once if it has not yet.
  const fetchedHost = signal<HostStats | null>(null);
  if (!host.peek()) endpoints.hostStats({ signal: scope.signal }).then((x) => fetchedHost.set(x), () => {});
  const rev = signal(0);
  const w: WizardCtx = {
    scope,
    users,
    usersError,
    taken: () => machines.peek().map((m) => m.name),
    host: computed(() => host() ?? fetchedHost()),
    rev,
    touch: () => rev.update((n) => n + 1),
  };

  // ----------------------------------------------------------------- paths
  const withKind = computed(() => incusAvailable() && !preset);
  const kind = signal<Kind>("vm");
  const kindPick = signal<Kind | "">("vm");
  effect(() => kind.set(kindPick() || "vm"));
  const steps = computed<StepId[]>(() => stepsOf(kind(), withKind()));
  const idx = signal(0);
  const current = computed(() => steps()[Math.min(idx(), steps().length - 1)]);
  const busy = signal(false);
  const failure = signal<string | null>(null);

  const kindList = choiceList<Kind>({
    label: t("create_kind"),
    value: kindPick,
    columns: 2,
    choices: computed(() => [
      { value: "vm" as const, title: t("create_kind_vm"), detail: t("create_kind_vm_d"), icon: "monitor" as const },
      { value: "ct" as const, title: t("create_kind_ct"), detail: t("create_kind_ct_d"), icon: "box" as const },
    ]),
  });
  const kindPanel: StepPanel = { el: h("div", { class: "cw-grid" }, kindList.el), check: () => true };
  const vm = vmPath(w, preset);
  const ct = ctPath(w);
  const panelOf = (k: Kind, s: StepId): StepPanel => {
    if (s === "kind") return kindPanel;
    if (k === "vm") return vm[s as "general" | "resources" | "system"];
    return ct[s as "general" | "limits" | "access"];
  };

  // Every panel lives in its own section, shown when it is the current step.
  const sections = new Map<StepPanel, HTMLElement>();
  const body = h("div", { class: "cw__body" });
  const sectionOf = (k: Kind, s: StepId): HTMLElement => {
    const p = panelOf(k, s);
    let el = sections.get(p);
    if (!el) {
      el = section({ title: t(STEP_LABEL[k][s]), description: t(STEP_DESC[k][s]), class: "cw__step" }, p.el);
      el.querySelector("h2")?.setAttribute("tabindex", "-1");
      sections.set(p, el);
      body.appendChild(el);
    }
    return el;
  };
  let first = true;
  effect(() => {
    const k = kind();
    const s = current();
    untrack(() => {
      const show = sectionOf(k, s);
      for (const el of sections.values()) el.hidden = el !== show;
      panelOf(k, s).shown?.();
      if (!first) focusQuiet(show.querySelector("h2"));
      first = false;
      failure.set(null);
    });
  });

  // ---------------------------------------------------------------- stepper
  const stepper = h("ol", { class: "steps cw__steps", "aria-label": t("create_progress") });
  effect(() => {
    const list = steps();
    const i = idx();
    const k = kind();
    stepper.replaceChildren(
      ...list.map((s, n) =>
        h(
          "li",
          { class: ["steps__item", n < i && "is-done", n === i && "is-current"], "aria-current": n === i ? "step" : undefined },
          h("span", { class: "steps__n", "aria-hidden": "true" }, n < i ? icon("check", { size: 14 }) : String(n + 1)),
          h("span", { class: "steps__label" }, t(STEP_LABEL[k][s])),
          n < i ? h("span", { class: "sr-only" }, " - " + t("create_step_done")) : null
        )
      )
    );
  });

  // ------------------------------------------------------------ navigation
  const isLast = computed(() => idx() >= steps().length - 1);
  const goTo = (s: StepId) => {
    const i = steps.peek().indexOf(s);
    if (i >= 0) idx.set(i);
  };
  const next = async () => {
    if (busy.peek()) return;
    const p = panelOf(kind.peek(), current.peek());
    if (!p.check()) return;
    if (!isLast.peek()) {
      idx.set(idx.peek() + 1);
      return;
    }
    await create();
  };
  const back = () => {
    if (busy.peek() || idx.peek() === 0) return;
    idx.set(idx.peek() - 1);
  };

  const create = async () => {
    busy.set(true);
    failure.set(null);
    try {
      if (kind.peek() === "ct") {
        const name = await ct.submit();
        await refreshInventory().catch(() => {});
        if (scope.alive) navigate(hrefOf("/ct/:name", { name }));
      } else {
        const r = await vm.submit();
        await refreshInventory().catch(() => {});
        if (!scope.alive) return;
        if (r.pending) await pendingDone(r);
        else {
          toast.ok(t("create_vm_done", { name: r.name }), r.message);
          navigate(hrefOf("/vm/:name", { name: r.name }));
        }
      }
    } catch (e) {
      if (isStale(e)) return;
      if (e instanceof StepError) {
        goTo(e.step as StepId);
        // focus the invalid field now that its step is visible
        queueMicrotask(() => panelOf(kind.peek(), current.peek()).check());
        return;
      }
      failure.set(errorText(e));
      toast.error(kind.peek() === "ct" ? t("create_ct_failed") : t("create_vm_failed"), errorText(e));
    } finally {
      if (scope.alive) busy.set(false);
    }
  };

  /** Delegated VM: the owner gets a mail; the admin can forward the link. */
  const pendingDone = async (r: VmCreated) => {
    toast.ok(t("create_vm_pending", { name: r.name }), r.mailed ? t("create_pending_mailed") : t("create_pending_not_mailed"));
    if (r.setupUrl) {
      const d = openDialog({
        title: t("create_pending_t", { name: r.name }),
        description: r.mailed ? t("create_pending_mailed") : t("create_pending_not_mailed"),
        body: copyField({ label: t("create_pending_link"), value: r.setupUrl }),
        actions: (close) => [button({ label: t("create_pending_open"), variant: "primary", icon: "server", onClick: () => close("ok") })],
      });
      await d.closed;
    }
    if (scope.alive) navigate("#/machines");
  };

  const alert = h("div");
  effect(() => alert.replaceChildren(failure() ? callout({ tone: "fault", title: kind() === "ct" ? t("create_ct_failed") : t("create_vm_failed"), body: failure()! }) : ""));

  const nextLabel = () => {
    if (!isLast()) return t("create_next");
    if (kind() === "ct") return t("create_ct_go");
    return t("create_vm_go");
  };
  const actions = h(
    "div",
    { class: "cw__actions" },
    button({ label: t("create_back"), icon: "arrow-left", variant: "ghost", disabled: () => idx() === 0 || busy(), onClick: back }),
    h("span", { class: "cw__count", "aria-hidden": "true" }, () => t("create_step_of", { n: idx() + 1, total: steps().length })),
    button({ label: nextLabel, type: "submit", variant: "primary", busy })
  );

  const noIncus = h("p", { class: "cw__note", hidden: () => incusAvailable() || !!preset }, icon("info", { size: 14 }), h("span", null, t("create_no_incus")));

  const wiz = h(
    "form",
    {
      class: "cw",
      novalidate: true,
      "aria-label": t("create_title"),
      onSubmit: (e: SubmitEvent) => {
        e.preventDefault();
        void next();
      },
    },
    stepper,
    noIncus,
    body,
    alert,
    actions
  );
  root.append(wiz);
}
