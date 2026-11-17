/**
 * Page chrome a view can drive: the title in the top bar (the page's
 * <h1>, also the document title) and the action slot next to it.
 * Both are reset by the router on every navigation.
 *
 *   setTitle(vm.name);
 *   setActions(button({ label: t("act_new_machine"), icon: "plus", variant: "primary", onClick }));
 */
import { signal } from "../core/signal.js";

export const pageTitle = signal("");
export const pageActions = signal<readonly Node[]>([]);

export function setTitle(text: string): void {
  pageTitle.set(text);
  document.title = text ? text + " · KisaVM" : "KisaVM";
}

export function setActions(...nodes: Node[]): void {
  pageActions.set(nodes);
}
