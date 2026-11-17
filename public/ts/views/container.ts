/**
 * #/ct/:name (container: overview, limits, snapshots, shell, manage) - placeholder: being rebuilt on the "Slate" foundation.
 */
import type { ViewCtx } from "../core/router.js";
import { placeholder } from "./parts/placeholder.js";

export function mount(root: HTMLElement, ctx: ViewCtx): void {
  placeholder(root, { icon: "box", title: ctx.params.name });
  void ctx;
}
