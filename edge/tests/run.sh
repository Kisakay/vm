#!/bin/sh
# Test harness of edge/kisavm-edge (POSIX sh, needs jq; nft + unshare for the
# optional parts). Run: sh edge/tests/run.sh   (exit 0 = all green)
#
# 1. render: golden files, and the nft text is checked by the real `nft -c`
#    inside an unprivileged user+net namespace when available;
# 2. rejection: every malformed / hostile desired state fails closed;
# 3. plan_addrs: address bookkeeping (add / keep / adopt / del);
# 4. apply end to end inside `unshare -rn` (dummy interfaces, temp state dir):
#    table loaded, /32 addresses added then removed, foreign address adopted
#    and never removed, relay main address refused.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
EDGE="$HERE/../kisavm-edge"
FIX="$HERE/fixtures"
ORIG_PATH=$PATH
export KISAVM_EDGE_PATH="$PATH"
PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); printf 'ok   - %s\n' "$1"; }
ko() { FAIL=$((FAIL + 1)); printf 'FAIL - %s\n' "$1"; }

command -v jq >/dev/null 2>&1 || { echo "SKIP: jq not installed"; exit 0; }

HAVE_NS=0
if command -v unshare >/dev/null 2>&1 && command -v nft >/dev/null 2>&1 && unshare -rn nft list ruleset >/dev/null 2>&1; then HAVE_NS=1; fi

# ------------------------------------------------------------------ render
for f in two empty; do
	out=$(sh "$EDGE" render <"$FIX/$f.json" 2>&1)
	if [ "$out" = "$(cat "$FIX/$f.nft")" ]; then ok "render $f matches golden file"; else ko "render $f differs from golden file"; fi
	if [ $HAVE_NS = 1 ]; then
		if printf '%s\n' "$out" | unshare -rn nft -c -f - >/dev/null 2>&1; then ok "nft -c accepts $f"; else ko "nft -c rejects $f"; fi
	fi
done

# Mapping order does not matter (sorted by public address).
rev='{"version":1,"subnet":"10.99.1.0/24","outIface":"ens3","wgIface":"wg0","mappings":[{"public":"11.22.35.9","internal":"10.99.1.3"},{"public":"11.22.33.34","internal":"10.99.1.2"}]}'
if [ "$(printf '%s' "$rev" | sh "$EDGE" render 2>&1)" = "$(cat "$FIX/two.nft")" ]; then ok "render is order independent"; else ko "render depends on mapping order"; fi

# ------------------------------------------------------------------ rejection
reject() {
	# $1 label, $2 JSON, $3 expected error substring
	out=$(printf '%s' "$2" | sh "$EDGE" render 2>/dev/null)
	rc=$?
	if [ $rc -ne 0 ] && printf '%s' "$out" | grep -qF "$3" && ! printf '%s' "$out" | grep -q 'table ip'; then
		ok "reject: $1"
	else
		ko "reject: $1 (rc=$rc, out=$out)"
	fi
}
B='"version":1,"subnet":"10.99.1.0/24","outIface":"ens3","wgIface":"wg0"'
reject "empty input" '' "empty desired state"
reject "not JSON" 'nope' "invalid desired state"
reject "array" '[]' "must be a JSON object"
reject "unknown key" "{$B,\"mappings\":[],\"cmd\":\"rm -rf /\"}" "unknown key"
reject "version 2" '{"version":2,"subnet":"10.99.1.0/24","outIface":"ens3","wgIface":"wg0","mappings":[]}' "version must be 1"
reject "public subnet" '{"version":1,"subnet":"11.22.33.0/24","outIface":"ens3","wgIface":"wg0","mappings":[]}' "not a private range"
reject "host bits" '{"version":1,"subnet":"10.99.1.1/24","outIface":"ens3","wgIface":"wg0","mappings":[]}' "host bits"
reject "prefix /8" '{"version":1,"subnet":"10.0.0.0/8","outIface":"ens3","wgIface":"wg0","mappings":[]}' "/16 to /29"
reject "prefix /30" '{"version":1,"subnet":"10.99.1.0/30","outIface":"ens3","wgIface":"wg0","mappings":[]}' "/16 to /29"
reject "octet 256" '{"version":1,"subnet":"10.99.256.0/24","outIface":"ens3","wgIface":"wg0","mappings":[]}' "not an IPv4"
reject "iface newline" '{"version":1,"subnet":"10.99.1.0/24","outIface":"ens3\nfoo","wgIface":"wg0","mappings":[]}' "outIface"
reject "iface quote" '{"version":1,"subnet":"10.99.1.0/24","outIface":"ens3\"; flush ruleset; \"","wgIface":"wg0","mappings":[]}' "outIface"
reject "iface uppercase" '{"version":1,"subnet":"10.99.1.0/24","outIface":"ENS3","wgIface":"wg0","mappings":[]}' "outIface"
reject "iface too long" '{"version":1,"subnet":"10.99.1.0/24","outIface":"abcdefghijklmnop","wgIface":"wg0","mappings":[]}' "outIface"
reject "same ifaces" '{"version":1,"subnet":"10.99.1.0/24","outIface":"wg0","wgIface":"wg0","mappings":[]}' "must differ"
reject "mappings not array" "{$B,\"mappings\":{}}" "must be an array"
reject "mapping extra key" "{$B,\"mappings\":[{\"public\":\"11.22.33.34\",\"internal\":\"10.99.1.2\",\"port\":22}]}" "exactly {public, internal}"
reject "mapping number" "{$B,\"mappings\":[{\"public\":1,\"internal\":\"10.99.1.2\"}]}" "exactly {public, internal}"
reject "leading zero" "{$B,\"mappings\":[{\"public\":\"11.22.33.034\",\"internal\":\"10.99.1.2\"}]}" "exactly {public, internal}"
reject "ipv6 public" "{$B,\"mappings\":[{\"public\":\"2001:db8::1\",\"internal\":\"10.99.1.2\"}]}" "exactly {public, internal}"
reject "cidr public" "{$B,\"mappings\":[{\"public\":\"11.22.33.34/32\",\"internal\":\"10.99.1.2\"}]}" "exactly {public, internal}"
reject "trailing newline in ip" "{$B,\"mappings\":[{\"public\":\"11.22.33.34\\n\",\"internal\":\"10.99.1.2\"}]}" "exactly {public, internal}"
reject "private public" "{$B,\"mappings\":[{\"public\":\"192.168.1.10\",\"internal\":\"10.99.1.2\"}]}" "private or reserved"
reject "cgnat public" "{$B,\"mappings\":[{\"public\":\"100.64.0.1\",\"internal\":\"10.99.1.2\"}]}" "private or reserved"
reject "loopback public" "{$B,\"mappings\":[{\"public\":\"127.0.0.1\",\"internal\":\"10.99.1.2\"}]}" "private or reserved"
reject "multicast public" "{$B,\"mappings\":[{\"public\":\"224.0.0.1\",\"internal\":\"10.99.1.2\"}]}" "private or reserved"
reject "broadcast public" "{$B,\"mappings\":[{\"public\":\"255.255.255.255\",\"internal\":\"10.99.1.2\"}]}" "private or reserved"
reject "documentation public" "{$B,\"mappings\":[{\"public\":\"203.0.113.5\",\"internal\":\"10.99.1.2\"}]}" "private or reserved"
reject "internal outside" "{$B,\"mappings\":[{\"public\":\"11.22.33.34\",\"internal\":\"10.99.2.2\"}]}" "outside"
reject "internal network" "{$B,\"mappings\":[{\"public\":\"11.22.33.34\",\"internal\":\"10.99.1.0\"}]}" "network, gateway or broadcast"
reject "internal gateway" "{$B,\"mappings\":[{\"public\":\"11.22.33.34\",\"internal\":\"10.99.1.1\"}]}" "network, gateway or broadcast"
reject "internal broadcast" "{$B,\"mappings\":[{\"public\":\"11.22.33.34\",\"internal\":\"10.99.1.255\"}]}" "network, gateway or broadcast"
reject "duplicate public" "{$B,\"mappings\":[{\"public\":\"11.22.33.34\",\"internal\":\"10.99.1.2\"},{\"public\":\"11.22.33.34\",\"internal\":\"10.99.1.3\"}]}" "duplicate public"
reject "duplicate internal" "{$B,\"mappings\":[{\"public\":\"11.22.33.34\",\"internal\":\"10.99.1.2\"},{\"public\":\"11.22.35.9\",\"internal\":\"10.99.1.2\"}]}" "duplicate internal"
big=$(awk 'BEGIN { printf "{\"version\":1,\"subnet\":\"10.99.0.0/16\",\"outIface\":\"ens3\",\"wgIface\":\"wg0\",\"mappings\":["; for (i = 0; i < 257; i++) { if (i) printf ","; printf "{\"public\":\"11.22.%d.%d\",\"internal\":\"10.99.%d.%d\"}", int(i/200), i%200+1, int(i/200)+1, i%200+2 } printf "]}" }')
reject "257 mappings" "$big" "too many mappings"
huge=$(awk 'BEGIN { printf "{\"version\":1,\"pad\":\""; for (i = 0; i < 70000; i++) printf "a"; printf "\"}" }')
reject "oversized input" "$huge" "larger than"

# ------------------------------------------------------------------ plan_addrs
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
(
	KISAVM_EDGE_LIB=1
	. "$EDGE"
	exec 3>/dev/null
	printf '11.22.33.34\n11.22.35.9\n11.22.35.10\n' >"$T/desired"
	printf '11.22.35.9\n11.22.35.99\n' >"$T/managed"
	printf '51.0.0.10\n11.22.35.9\n11.22.35.10\n' >"$T/present"
	plan_addrs "$T/desired" "$T/managed" "$T/present" 51.0.0.10 | sort >"$T/plan"
	printf 'add 11.22.33.34\nadopt 11.22.35.10\ndel 11.22.35.99\nkeep 11.22.35.9\n' >"$T/want"
	cmp -s "$T/plan" "$T/want"
) && ok "plan_addrs add/keep/adopt/del" || ko "plan_addrs add/keep/adopt/del"
(
	KISAVM_EDGE_LIB=1
	. "$EDGE"
	exec 3>/dev/null
	printf '51.0.0.10\n' >"$T/desired"
	: >"$T/managed"
	printf '51.0.0.10\n' >"$T/present"
	plan_addrs "$T/desired" "$T/managed" "$T/present" 51.0.0.10 >/dev/null 2>&1
) && ko "plan_addrs refuses the relay main address" || ok "plan_addrs refuses the relay main address"

# ------------------------------------------------------------------ apply (namespace)
if [ $HAVE_NS = 1 ]; then
	cat >"$T/ns.sh" <<'EOF'
set -u
KISAVM_EDGE_LIB=1
. "$EDGE"
PATH=$ORIG_PATH
STATE_DIR="$T/etc"
STATE="$STATE_DIR/edge-state.json"
MANAGED="$STATE_DIR/edge-managed"
UNIT="$T/kisavm-edge.service"
ENSURE_UNIT="$T/kisavm-edge-ensure.service"
ENSURE_TIMER="$T/kisavm-edge-ensure.timer"
LOCK="$T/lock"
systemctl() { echo "$*" >>"$T/systemctl.log"; case "$1" in is-active) return 3 ;; esac; return 0; }
exec 3>/dev/null
ip link add ens3 type dummy && ip link set ens3 up
ip link add wg0 type dummy && ip link set wg0 up
ip addr add 51.0.0.10/24 dev ens3
ip route add default via 51.0.0.1 dev ens3
ip addr add 11.22.35.10/32 dev ens3   # configured by hand: must be adopted, never removed
addrs() { ip -4 -o addr show dev ens3 | awk '{print $4}' | sort | paste -sd ' ' -; }
B='"version":1,"subnet":"10.99.1.0/24","outIface":"ens3","wgIface":"wg0"'
printf '{%s,"mappings":[{"public":"11.22.33.34","internal":"10.99.1.2"},{"public":"11.22.35.10","internal":"10.99.1.3"}]}' "$B" >"$T/s1.json"
out=$(apply_file "$T/s1.json") || { echo "FAIL apply1 $out"; exit 1; }
echo "apply1 $out"
nft list table ip kisavm_pubip | grep -q 'ip daddr 11.22.33.34 dnat to 10.99.1.2' || { echo "FAIL table1"; exit 1; }
grep -qx 'start --no-block kisavm-edge.service' "$T/systemctl.log" || { echo "FAIL unit not started after first apply (a later nftables reload would wipe the table)"; exit 1; }
chk=$(cmd_check </dev/null) || { echo "FAIL check $chk"; exit 1; }
[ "$(printf '%s\n' "$chk" | wc -l)" = 1 ] || { echo "FAIL check output spans several lines (the panel parses one JSON line)"; exit 1; }
[ "$(addrs)" = "11.22.33.34/32 11.22.35.10/32 51.0.0.10/24" ] || { echo "FAIL addrs1 $(addrs)"; exit 1; }
[ "$(cat "$MANAGED")" = "11.22.33.34" ] || { echo "FAIL managed1"; exit 1; }
jq -e '.mappings | length == 2' "$STATE" >/dev/null || { echo "FAIL state1"; exit 1; }
[ -f "$UNIT" ] || { echo "FAIL unit"; exit 1; }
# Second state: everything released -> managed address removed, adopted kept, table still closed.
printf '{%s,"mappings":[]}' "$B" >"$T/s2.json"
out=$(apply_file "$T/s2.json") || { echo "FAIL apply2 $out"; exit 1; }
echo "apply2 $out"
[ "$(addrs)" = "11.22.35.10/32 51.0.0.10/24" ] || { echo "FAIL addrs2 $(addrs)"; exit 1; }
nft list table ip kisavm_pubip | grep -q 'ip saddr 10.99.1.0/24 drop' || { echo "FAIL closed table"; exit 1; }
nft list table ip kisavm_pubip | grep -q 'dnat to' && { echo "FAIL stale dnat"; exit 1; }
# Relay main address: refused, nothing changed.
printf '{%s,"mappings":[{"public":"51.0.0.10","internal":"10.99.1.2"}]}' "$B" >"$T/s3.json"
( apply_file "$T/s3.json" ) >/dev/null 2>&1 && { echo "FAIL main address accepted"; exit 1; }
jq -e '.mappings | length == 0' "$STATE" >/dev/null || { echo "FAIL state changed after refusal"; exit 1; }
# Restore from the saved state re-creates a deleted table.
nft delete table ip kisavm_pubip
apply_file "$STATE" >/dev/null || { echo "FAIL restore"; exit 1; }
nft list table ip kisavm_pubip >/dev/null 2>&1 || { echo "FAIL restore table"; exit 1; }
# Purged managed address: `ensure` puts it back without touching the table.
printf '{%s,"mappings":[{"public":"11.22.33.34","internal":"10.99.1.2"}]}' "$B" >"$T/s4.json"
out=$( (apply_file "$T/s4.json") 2>&1 ) || { echo "FAIL apply4 $out"; exit 1; }
ip -4 addr del 11.22.33.34/32 dev ens3
cmd_ensure 2>/dev/null || { echo "FAIL ensure"; exit 1; }
addrs | grep -q '11.22.33.34/32' || { echo "FAIL ensure did not put back the purged address $(addrs)"; exit 1; }
grep -q 'OnUnitActiveSec=1min' "$ENSURE_TIMER" && grep -q 'ExecStart=/usr/local/sbin/kisavm-edge ensure' "$ENSURE_UNIT" || { echo "FAIL ensure timer/unit not written"; exit 1; }
grep -q 'PartOf=nftables.service systemd-networkd.service' "$UNIT" || { echo "FAIL unit does not follow networkd"; exit 1; }
# Boot race: the address appears between the plan and the add (another
# service adding it): not a failure, and not recorded as ours.
REAL_IP=$(command -v ip)
ip() { if [ "$*" = "-4 addr add 11.22.33.50/32 dev ens3" ]; then "$REAL_IP" -4 addr add 11.22.33.50/32 dev ens3; fi; "$REAL_IP" "$@"; }
printf '{%s,"mappings":[{"public":"11.22.33.34","internal":"10.99.1.2"},{"public":"11.22.33.50","internal":"10.99.1.4"}]}' "$B" >"$T/s5.json"
out=$(apply_file "$T/s5.json" 2>&1) || { echo "FAIL race apply $out"; exit 1; }
unset -f ip
grep -qx '11.22.33.50' "$MANAGED" && { echo "FAIL address added by another tool recorded as managed"; exit 1; }
# set -e really stops an apply: a failing step mid-transaction is an error, never ok:true.
render_nft() { return 1; }
set +e
( printf '{%s,"mappings":[]}' "$B" | cmd_apply ) >"$T/out6" 2>&1
rc=$?
set -e
out=$(cat "$T/out6")
[ $rc -ne 0 ] || { echo "FAIL apply went on after a failing step: $out"; exit 1; }
printf '%s' "$out" | grep -q '"ok":true' && { echo "FAIL ok:true after a failing step"; exit 1; }
echo NS_OK
EOF
	out=$(EDGE="$EDGE" T="$T" ORIG_PATH="$ORIG_PATH" unshare -rn sh "$T/ns.sh" 2>&1)
	if printf '%s' "$out" | grep -q NS_OK; then ok "apply/restore end to end in a network namespace"; else ko "apply in namespace: $out"; fi
else
	echo "SKIP: apply end to end (needs unshare -rn + nft)"
fi

echo "edge tests: $PASS passed, $FAIL failed"
[ $FAIL -eq 0 ]
