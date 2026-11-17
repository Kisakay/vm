/**
 * Distribution plate: the distro's logo engraved on a small square plate
 * (monochrome, currentColor - the panel keeps a single accent), a disc
 * glyph when the distribution is unknown. Decorative: always pair it with
 * the distribution name in text.
 *
 *   distroLogo("debian")      distroLogo(null, { size: "lg" })
 */
import { h, svg, icon } from "../core/dom.js";
import { DISTRO_LOGOS } from "./distro-logos.js";

export function hasDistroLogo(slug: string | null | undefined): boolean {
  return !!slug && Object.prototype.hasOwnProperty.call(DISTRO_LOGOS, slug);
}

export function distroLogo(slug: string | null | undefined, o: { size?: "md" | "lg" } = {}): HTMLElement {
  const known = hasDistroLogo(slug);
  const glyph = known
    ? svg("svg", { viewBox: "0 0 24 24", width: 20, height: 20, class: "distro__svg", "aria-hidden": "true", focusable: "false" }, svg("path", { d: DISTRO_LOGOS[slug as string], fill: "currentColor" }))
    : icon("disc-3", { size: 20 });
  return h("span", { class: ["distro", "distro--" + (o.size ?? "md"), !known && "distro--none"], "aria-hidden": "true", dataset: known ? { slug: slug as string } : undefined }, glyph);
}
