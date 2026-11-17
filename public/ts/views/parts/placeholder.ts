/**
 * Temporary screen for routes not rebuilt yet: says so plainly and points
 * back to what works. Replace the whole view file when building the screen.
 */
import { h } from "../../core/dom.js";
import { t } from "../../core/i18n.js";
import type { IconName } from "../../core/icons.js";
import { emptyState } from "../../ui/blocks.js";
import { linkButton } from "../../ui/button.js";
import { setTitle } from "../../shell/page.js";

export function placeholder(root: HTMLElement, o: { icon: IconName; title?: string }): void {
  if (o.title) setTitle(o.title);
  root.appendChild(
    h(
      "div",
      { class: "placeholder" },
      emptyState({
        icon: o.icon,
        title: t("placeholder_title"),
        body: t("placeholder_body"),
        action: linkButton({ label: t("placeholder_back"), href: "#/machines", icon: "server" }),
      })
    )
  );
}
