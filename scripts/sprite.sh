#!/usr/bin/env bash
# Regenerate the SVG sprite inlined in public/index.html.
# Usage: scripts/sprite.sh [--check]
# Sources: lucide-static (pinned, ISC) + simple-icons (CC0) for distro logos.
# Fetched at maintenance time only - nothing is loaded from a CDN at runtime.
set -euo pipefail

VERSION="0.545.0"
BASE="https://cdn.jsdelivr.net/npm/lucide-static@${VERSION}/icons"
SIBASE="https://cdn.jsdelivr.net/npm/simple-icons@latest/icons"
ICONS=(
  activity app-window arrow-left ban camera check chevron-right clock
  cpu disc-3 eye eye-off flag gauge globe hard-drive heart info key-round
  laptop layout-dashboard layout-grid list log-out memory-stick milestone
  monitor moon minus play plus power refresh-cw rocket rotate-ccw search
  server settings shield-check sun terminal trash-2 upload x zap
  database bell network scroll-text download calendar-clock send user users smartphone tablet pencil box snowflake
)
# Distro logos (filled, not stroked): ids b-<slug>.
BRANDS=(debian ubuntu rockylinux almalinux fedora archlinux centos windows nixos)

HTML="$(dirname "$0")/../public/index.html"
CHECK=0
[[ "${1:-}" == "--check" ]] && CHECK=1

# <svg …>INNER</svg> → <symbol id="ID" viewBox="0 0 24 24">INNER</symbol>
symbol() {
  local id=$1 url=$2 svg inner
  svg=$(curl -fsSL "$url") || { echo "missing icon: $id ($url)" >&2; exit 1; }
  inner=$(printf '%s' "$svg" | tr '\n' ' ' | sed -E 's#^.*<svg[^>]*>##; s#</svg>.*$##; s/^ +//; s/ +$//')
  [[ -n "$inner" ]] || { echo "empty icon: $id" >&2; exit 1; }
  printf '<symbol id="%s" viewBox="0 0 24 24">%s</symbol>\n' "$id" "$inner"
}

TMP=$(mktemp)
trap 'rm -f "$TMP" "$TMP.html"' EXIT
{
  echo '<svg width="0" height="0" style="position:absolute" aria-hidden="true">'
  for n in "${ICONS[@]}"; do symbol "i-$n" "$BASE/$n.svg"; done
  for n in "${BRANDS[@]}"; do symbol "b-$n" "$SIBASE/$n.svg"; done
  echo '</svg>'
} > "$TMP"

grep -q '<svg width="0" height="0" style="position:absolute" aria-hidden="true">' "$HTML" \
  || { echo "sprite block not found in $HTML" >&2; exit 1; }
# Replace the first sprite block (multi-line) with the new one.
SPRITE_FILE="$TMP" perl -0777 -pe '
  BEGIN { local $/; open my $f, "<", $ENV{SPRITE_FILE} or die; $s = <$f>; chomp $s }
  s{<svg width="0" height="0" style="position:absolute" aria-hidden="true">.*?</svg>}{$s}s
' "$HTML" > "$TMP.html"

if (( CHECK )); then
  echo "sprite OK (${#ICONS[@]} lucide + ${#BRANDS[@]} brands)"
else
  cp "$TMP.html" "$HTML"
  echo "sprite regenerated (${#ICONS[@]} lucide + ${#BRANDS[@]} brands) - rebuild the server to embed it"
fi
