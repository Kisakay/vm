# iface-repair.sh - repoint VM NICs (and libvirt networks) that still name a
# physical host interface which no longer exists, onto $HOST_IFACE.
#
# Why this exists: when the hypervisor's LAN NIC is a USB adapter, the kernel
# renames it whenever it moves port (enp1s0u1 -> enp2s0u2). Every domain
# whose <interface> still carries the old name then refuses to start with
# "Unable to get index for interface <old>: No such device" - the panel looks
# healthy while no VM boots.
#
# Idempotent and deliberately narrow: a dev= is rewritten only when it sits
# inside an <interface> (or a network <forward>) AND the device is absent from
# the hypervisor. A NIC pointing at a live interface is never touched.
#
# Contract (the Nix wrapper injects the defaults):
#   HOST_IFACE       target interface; empty = disabled (auto-detect mode)
#   HV_URI           libvirt URI with its keyfile/known_hosts params; empty = local
#   HV_SSH           user@host of the hypervisor (remote mode)
#   HV_KEY           SSH private key towards the hypervisor
#   HV_KNOWN_HOSTS   known_hosts for that host
set -euo pipefail

say() { echo "iface-repair: $*"; }

if [ -z "${HOST_IFACE:-}" ]; then
  say "HOST_IFACE empty (auto-detect) - nothing to repoint."
  exit 0
fi

virsh_hv() {
  if [ -n "${HV_URI:-}" ]; then virsh -c "$HV_URI" "$@"; else virsh "$@"; fi
}

# Interfaces that actually exist on the hypervisor.
if [ -n "${HV_URI:-}" ]; then
  if ! devs=$(ssh -i "$HV_KEY" -o BatchMode=yes \
      -o "UserKnownHostsFile=$HV_KNOWN_HOSTS" -o StrictHostKeyChecking=accept-new \
      -o ConnectTimeout=10 "$HV_SSH" -- ls -1 /sys/class/net 2>&1); then
    # Transient at boot (hypervisor down, LAN not up yet): never a hard failure,
    # the next rebuild/boot retries.
    say "hypervisor unreachable, skipped ($devs)"
    exit 0
  fi
else
  devs=$(ls -1 /sys/class/net)
fi

if ! printf '%s\n' "$devs" | grep -qx -- "$HOST_IFACE"; then
  say "'$HOST_IFACE' is absent from the hypervisor" >&2
  say "  interfaces seen: $(printf '%s ' $devs)" >&2
  say "  fix vars.hvIface / services.kisavm.hostIface" >&2
  exit 1
fi

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
present=$(printf '%s ' $devs)

# Only <source dev=…> inside an <interface> block: a block device disk is also
# <source dev='/dev/…'>, and rewriting one into an interface name would be
# catastrophic - hence both the block scoping and the "/" guard.
cat > "$tmp/nic.awk" <<'AWK'
BEGIN { n = split(have, a, " "); for (i = 1; i <= n; i++) present[a[i]] = 1 }
/<interface/ { inif = 1 }
/<\/interface>/ { inif = 0 }
{
  if (inif && match($0, /<source[^>]*dev='[^']*'/)) {
    seg = substr($0, RSTART, RLENGTH)
    match(seg, /dev='[^']*'/)
    v = substr(seg, RSTART + 5, RLENGTH - 6)
    if (v != new && v !~ /\// && !(v in present)) sub(/dev='[^']*'/, "dev='" new "'")
  }
  print
}
AWK

cat > "$tmp/net.awk" <<'AWK'
BEGIN { n = split(have, a, " "); for (i = 1; i <= n; i++) present[a[i]] = 1 }
{
  if ($0 ~ /<forward/) infwd = 1
  # The forward uplink itself, plus the <interface dev=…> pool list a macvtap
  # network carries (same stale name, same breakage).
  if (match($0, /<forward[^>]*dev='[^']*'/) || (infwd && match($0, /<interface[^>]*dev='[^']*'/))) {
    seg = substr($0, RSTART, RLENGTH)
    match(seg, /dev='[^']*'/)
    v = substr(seg, RSTART + 5, RLENGTH - 6)
    if (v != new && !(v in present)) sub(/dev='[^']*'/, "dev='" new "'")
  }
  if ($0 ~ /<\/forward>/ || $0 ~ /<forward[^>]*\/>/) infwd = 0
  print
}
AWK

changed=0

for d in $(virsh_hv list --all --name); do
  [ -n "$d" ] || continue
  virsh_hv dumpxml --inactive "$d" > "$tmp/in.xml"
  awk -v have="$present" -v new="$HOST_IFACE" -f "$tmp/nic.awk" "$tmp/in.xml" > "$tmp/out.xml"
  if cmp -s "$tmp/in.xml" "$tmp/out.xml"; then continue; fi
  # define = persistent config only; a running domain keeps its live NIC until
  # the next boot (nothing is yanked from under a guest).
  virsh_hv define "$tmp/out.xml" >/dev/null
  say "VM $d -> $HOST_IFACE"
  changed=1
done

for n in $(virsh_hv net-list --all --name); do
  [ -n "$n" ] || continue
  virsh_hv net-dumpxml --inactive "$n" > "$tmp/in.xml" 2>/dev/null \
    || virsh_hv net-dumpxml "$n" > "$tmp/in.xml"
  awk -v have="$present" -v new="$HOST_IFACE" -f "$tmp/net.awk" "$tmp/in.xml" > "$tmp/out.xml"
  if cmp -s "$tmp/in.xml" "$tmp/out.xml"; then continue; fi
  # Such a network is already broken (its uplink is gone), so bouncing it
  # costs nothing; autostart survives net-define.
  virsh_hv net-destroy "$n" >/dev/null 2>&1 || true
  virsh_hv net-define "$tmp/out.xml" >/dev/null
  virsh_hv net-start "$n" >/dev/null
  say "network $n -> $HOST_IFACE"
  changed=1
done

[ "$changed" = 1 ] || say "nothing to repoint (every NIC names a live interface)"
