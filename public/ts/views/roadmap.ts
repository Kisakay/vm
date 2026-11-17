/**
 * #/roadmap (admin) - where KisaVM comes from and where it goes, as one
 * numbered timeline (a real sequence): what shipped, what is being done
 * now, what comes next, what comes later.
 */
import { h } from "../core/dom.js";
import { t, type Key } from "../core/i18n.js";
import type { ViewCtx } from "../core/router.js";
import type { Led } from "../core/inventory.js";
import { led } from "../ui/index.js";

type Status = "done" | "now" | "next" | "later";

interface Stage {
  status: Status;
  title: Key;
  intro: Key;
  items: Array<[Key, Key]>;
}

const STAGES: Stage[] = [
  {
    status: "done",
    title: "roadmap_s1",
    intro: "roadmap_s1_d",
    items: [
      ["roadmap_s1_i1", "roadmap_s1_i1_d"],
      ["roadmap_s1_i2", "roadmap_s1_i2_d"],
      ["roadmap_s1_i3", "roadmap_s1_i3_d"],
      ["roadmap_s1_i4", "roadmap_s1_i4_d"],
      ["roadmap_s1_i5", "roadmap_s1_i5_d"],
      ["roadmap_s1_i6", "roadmap_s1_i6_d"],
      ["roadmap_s1_i7", "roadmap_s1_i7_d"],
    ],
  },
  {
    status: "done",
    title: "roadmap_s2",
    intro: "roadmap_s2_d",
    items: [
      ["roadmap_s2_i1", "roadmap_s2_i1_d"],
      ["roadmap_s2_i2", "roadmap_s2_i2_d"],
      ["roadmap_s2_i3", "roadmap_s2_i3_d"],
      ["roadmap_s2_i4", "roadmap_s2_i4_d"],
    ],
  },
  {
    status: "done",
    title: "roadmap_s3",
    intro: "roadmap_s3_d",
    items: [
      ["roadmap_s3_i1", "roadmap_s3_i1_d"],
      ["roadmap_s3_i2", "roadmap_s3_i2_d"],
      ["roadmap_s3_i3", "roadmap_s3_i3_d"],
      ["roadmap_s3_i4", "roadmap_s3_i4_d"],
    ],
  },
  {
    status: "now",
    title: "roadmap_s4",
    intro: "roadmap_s4_d",
    items: [
      ["roadmap_s4_i1", "roadmap_s4_i1_d"],
      ["roadmap_s4_i2", "roadmap_s4_i2_d"],
      ["roadmap_s4_i3", "roadmap_s4_i3_d"],
    ],
  },
  {
    status: "next",
    title: "roadmap_s5",
    intro: "roadmap_s5_d",
    items: [
      ["roadmap_s5_i1", "roadmap_s5_i1_d"],
      ["roadmap_s5_i2", "roadmap_s5_i2_d"],
      ["roadmap_s5_i3", "roadmap_s5_i3_d"],
      ["roadmap_s5_i4", "roadmap_s5_i4_d"],
      ["roadmap_s5_i5", "roadmap_s5_i5_d"],
      ["roadmap_s5_i6", "roadmap_s5_i6_d"],
    ],
  },
  {
    status: "later",
    title: "roadmap_s6",
    intro: "roadmap_s6_d",
    items: [
      ["roadmap_s6_i1", "roadmap_s6_i1_d"],
      ["roadmap_s6_i2", "roadmap_s6_i2_d"],
      ["roadmap_s6_i3", "roadmap_s6_i3_d"],
      ["roadmap_s6_i4", "roadmap_s6_i4_d"],
      ["roadmap_s6_i5", "roadmap_s6_i5_d"],
      ["roadmap_s6_i6", "roadmap_s6_i6_d"],
      ["roadmap_s6_i7", "roadmap_s6_i7_d"],
      ["roadmap_s6_i8", "roadmap_s6_i8_d"],
    ],
  },
];

const STATUS: Record<Status, { led: Led; label: Key }> = {
  done: { led: "run", label: "roadmap_done" },
  now: { led: "busy", label: "roadmap_now" },
  next: { led: "idle", label: "roadmap_next" },
  later: { led: "idle", label: "roadmap_later" },
};

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  void ctx;
  root.append(
    h(
      "div",
      { class: "roadmap" },
      h("p", { class: "sec__desc roadmap__intro" }, t("roadmap_intro")),
      h(
        "ol",
        { class: "roadmap__line" },
        STAGES.map((s, i) => {
          const st = STATUS[s.status];
          const id = "rm-" + (i + 1);
          return h(
            "li",
            { class: ["rm-stage", "rm-stage--" + s.status], "aria-labelledby": id },
            h("span", { class: "rm-stage__n", "aria-hidden": "true" }, String(i + 1)),
            h(
              "div",
              { class: "rm-stage__body" },
              h("header", { class: "rm-stage__head" }, h("h2", { class: "rm-stage__title", id }, t(s.title)), s.status === "done" || s.status === "now" ? h("span", { class: "rm-stage__status" }, led(st.led), t(st.label)) : null),
              h("p", { class: "rm-stage__intro" }, t(s.intro)),
              h(
                "ul",
                { class: "rm-items" },
                s.items.map(([title, desc]) => h("li", { class: "rm-item" }, h("p", { class: "rm-item__title" }, t(title)), h("p", { class: "rm-item__desc" }, t(desc))))
              )
            )
          );
        })
      )
    )
  );
}
