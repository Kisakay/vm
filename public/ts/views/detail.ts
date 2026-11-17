/**
 * #/vm/:name (VM: overview, console, snapshots, backups, schedule, disks, migrate, XML, settings) - placeholder: being rebuilt on the "Slate" foundation.
 */
import type { ViewCtx } from "../core/router.js";
import { placeholder } from "./parts/placeholder.js";

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  placeholder(root, { icon: "monitor", title: ctx.params.name });
  void ctx;
}
