// Regenerates the sprite inlined in public/index.html.
// Usage: bun run sprite [--check]
// Sources: pinned lucide-static (ISC) + simple-icons (CC0) for the distros.
// No CDN at runtime: everything is inlined.
const VERSION = "0.545.0";
const BASE = `https://cdn.jsdelivr.net/npm/lucide-static@${VERSION}/icons`;
const SIBASE = `https://cdn.jsdelivr.net/npm/simple-icons@latest/icons`;
const ICONS = [
  "activity", "app-window", "arrow-left", "ban", "camera", "check", "chevron-right", "clock",
  "cpu", "disc-3", "eye", "eye-off", "flag", "gauge", "globe", "hard-drive", "heart", "info", "key-round",
  "laptop", "layout-dashboard", "layout-grid", "list", "log-out", "memory-stick", "milestone",
  "monitor", "moon", "minus", "play", "plus", "power", "refresh-cw", "rocket", "rotate-ccw", "search",
  "server", "settings", "shield-check", "sun", "terminal", "trash-2", "upload", "x", "zap",
  "database", "bell", "network", "scroll-text", "download", "calendar-clock", "send", "user", "users", "smartphone", "tablet", "pencil",
];
// Distro logos (fill, not outline): ids b-<slug>.
const BRANDS = ["debian", "ubuntu", "rockylinux", "almalinux", "fedora", "archlinux", "centos", "windows"];

function symbol(id: string, svg: string): string {
  const inner = svg
    .replace(/^.*?<svg[^>]*>/s, "")
    .replace(/<\/svg>.*$/s, "")
    .trim();
  if (!inner) throw new Error(`empty icon: ${id}`);
  return `<symbol id="${id}" viewBox="0 0 24 24">${inner}</symbol>`;
}

const checkOnly = process.argv.includes("--check");
const parts: string[] = [];
for (const n of ICONS) {
  const r = await fetch(`${BASE}/${n}.svg`);
  if (!r.ok) throw new Error(`icon not found: ${n} (HTTP ${r.status})`);
  parts.push(symbol(`i-${n}`, await r.text()));
}
for (const n of BRANDS) {
  const r = await fetch(`${SIBASE}/${n}.svg`);
  if (!r.ok) throw new Error(`logo not found: ${n} (HTTP ${r.status})`);
  parts.push(symbol(`b-${n}`, await r.text()));
}
const sprite =
  '<svg width="0" height="0" style="position:absolute" aria-hidden="true">\n' + parts.join("\n") + "\n</svg>";

const path = import.meta.dir + "/../public/index.html";
const html = await Bun.file(path).text();
const next = html.replace(/<svg width="0" height="0" style="position:absolute" aria-hidden="true">[\s\S]*?<\/svg>/, () => sprite);
if (next === html) throw new Error("sprite block not found in index.html");
if (checkOnly) {
  console.log(`sprite OK (${ICONS.length} lucide + ${BRANDS.length} brands)`);
} else {
  await Bun.write(path, next);
  console.log(`sprite regenerated (${ICONS.length} lucide + ${BRANDS.length} brands)`);
}
