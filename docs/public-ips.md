# Public IPs

Give a VM its own public IPv4 address, even when your hypervisors sit at home behind a single residential connection. The address lives on a cheap **edge** VPS (an additional or failover IP from the VPS provider). The edge forwards everything for that address 1:1 through a WireGuard tunnel to the VM, and the VM goes out to the Internet with that same address. Abuse reports therefore point at the edge's address, never at your home.

KisaVM manages the whole thing from the panel (**Public IPs** in the rail, admin only): it declares edges, registers addresses, assigns them to VMs, and pushes the result to the edge.

```
             public P                                     node (hypervisor)
Internet ──▶ edge VPS ──DNAT P→I──▶ wg tunnel ──▶ policy routing ──▶ libvirt network (bridge) ──▶ VM (I)
Internet ◀── edge VPS ◀─SNAT I→P─── wg tunnel ◀── tunnel only    ◀── DHCP reservation I ↔ MAC ◀──┘
```

- **Edge**: a VPS with WireGuard to the node, nftables, and the `kisavm-edge` helper. KisaVM reaches it over SSH as a dedicated user that may run **only** that helper through sudo.
- **Node**: the hypervisor that hosts the tenant VMs. It provides, statically, a libvirt network on the tenant subnet (e.g. `pub-m`, `10.99.1.0/24`), routes that subnet into the tunnel and isolates it. KisaVM drives it with `virsh` only (no root on the node).
- **Public IP**: an address registered in the panel on one edge, free or assigned to one VM. The VM has an **internal address** I in the tenant subnet, pinned to its NIC's MAC by a DHCP reservation.

## What an assignment does

1. Picks the internal address: the NIC's existing DHCP reservation if there is one, otherwise the lowest free host of the subnet (outside the dynamic DHCP range and other reservations). An admin can also type one.
2. Node: `virsh net-update <net> add-last ip-dhcp-host "<host mac=… ip=…/>" --config --live`, and, if the VM has no NIC on that network, `virsh attach-device` of a virtio NIC with libvirt's `clean-traffic` filter (no MAC/IP/ARP spoofing) when the node has it. Persistent, and live too when the VM runs: the guest then has to bring the new interface up with DHCP (or reboot).
3. Optionally, **public IP only** (dedicated): the VM's NICs on `default` are detached, so it can only go out through its public address. When it had exactly one, the edge NIC takes its PCI slot (detach first, attach at that address): the guest sees the same interface name (`ens3`, `enp1s0`…) and its existing DHCP configuration brings it up, instead of a new `ens7` it never configures. Release re-attaches one.
4. Edge: KisaVM sends the edge's complete desired state (`{subnet, interfaces, [{public, internal}…]}`) to `sudo -n /usr/local/sbin/kisavm-edge apply`. The helper validates it again and loads its own nftables table atomically.

Release does the reverse, **edge first** (the mapping disappears before the internal address can be reused). If the edge cannot be reached, nothing changes and the panel offers a forced release (node cleaned up, the edge keeps forwarding until its next successful **Sync**). Deleting a VM releases its address; reinstalling it keeps the address ([below](#reinstalling-a-vm-that-has-a-public-ip)); migrating a VM that has one is refused.

One public IP per VM, one internal address per edge, one edge per node network. Every step is audited (`edge-*`, `pubip-*`).

## Reinstalling a VM that has a public IP

*Reinstall* destroys the domain and its disk and leaves a pending setup for the owner. The networking is **kept**, so the address keeps working without any change on the node or the edge:

1. Before anything is destroyed, KisaVM reads the domain definition (`virsh dumpxml --inactive`) and stores every NIC on the pending reservation: type (`network`/`bridge`), network or bridge, **MAC**, model and nwfilter (with its `IP` parameter). The public IP row stays assigned (to the old domain), the DHCP reservation and the edge mapping are not touched.
2. Finishing the setup (ISO or cloud image, by the owner or an admin) recreates the domain with exactly those NICs (`virt-install --network network=pub-m,mac=…,model=virtio,filterref=clean-traffic`, then `virsh update-device` pins the filter's `IP`), and rebinds the public IP to the new domain. The existing reservation therefore matches the same MAC again and the guest gets the same internal address. A **public IP only** VM stays without a NIC on `default`. The network can not be chosen in the setup: it comes from the reservation only.
3. **Cancelling** the reservation (or its expiry) means the VM is gone for good: its public IP is released like on a delete, edge first.

KisaVM never silently moves such a VM to `default`. The reinstall is refused (nothing destroyed) when the definition cannot be read, a NIC cannot be recreated identically (e.g. a `direct` interface), its network is missing on the node, the edge is gone or the address's NIC is not on the edge network - release the public IP first, or fix the VM. Finishing the setup is refused (the reservation stays) when one of the saved networks no longer exists on the node, or when it runs on another node than the address. If an admin released the address while the setup was pending, the VM is recreated as a release would have left it (without the edge NIC KisaVM added, with a NIC on `default` back for a public-IP-only VM).

A reinstall of a VM without public IP keeps its NICs and MACs the same way when they can all be recreated; otherwise it falls back to the historical single NIC on `default`.

## One-time setup of a new edge

Example values: relay VPS `relay.example.net` with out interface `ens3`, WireGuard `wg0` (`10.99.0.1/24`), node `node2` reachable as `10.99.0.3`, tenant subnet `10.99.1.0/24` on libvirt network `pub-m`.

### 1. The node (once per node)

The node must provide, for the tenant subnet (any distro can):

- a **libvirt network** on the subnet, gateway `.1` on the bridge, MTU 1420 (tunnel), DHCP served by libvirt with a dynamic range **at least as large as the number of tenant VMs** (KisaVM pins each address with a host reservation, but libvirt sets dnsmasq's `dhcp-lease-max` to the size of the ranges only: with a one-address range the second tenant gets `DHCPNAK … no leases left`; KisaVM refuses an assignment the range cannot serve and prints the `virsh net-update` to run). Put the range at the top of the subnet, e.g. `.200-.250`: reserved addresses are allocated from the bottom, forward mode `open` or `route` (no NAT: the subnet must leave the node unchanged);
- **policy routing**: traffic *from* the subnet goes into the WireGuard tunnel only (a dedicated routing table with the edge as default route, `ip rule from 10.99.1.0/24 lookup <table>`), never to the home LAN or the node's own default route;
- **isolation**: tenants reach only the tunnel and the node's DHCP/DNS on the bridge; nothing towards the node's other networks or services. Accept replies to connections the node itself opens to tenants (`ct state established,related`), otherwise the SSH proxy's jump (`ssh -W` from the node) never reaches them. Tunnel-bound packets must carry a source inside the subnet (a tenant must not pose as the node's own WireGuard address);
- **L2 isolation between tenants**: traffic bridged from one tenant port to another crosses no IP firewall (`bridge-nf-call-iptables` is usually 0), so drop it at the bridge layer, e.g. an nftables `bridge` table with `meta ibrname "virbr-pub" meta obrname "virbr-pub" drop` in a forward hook (or `<port isolated='yes'/>` on every port). Without it, tenants scan and reach each other directly;
- **consoles**: KisaVM creates VNC consoles **without a password** (the panel's noVNC bridge connects directly to `node:5900+`). The node firewall must accept 5900-5999 from the panel host only, and never from guest bridges (a "trusted" libvirt/Incus bridge opens every port of the node to the guests);
- the WireGuard peer for the edge on the node allows `0.0.0.0/0` (or at least the Internet) **from** the edge, since tenant replies come from anywhere.

KisaVM's user on the node only needs to be in the `libvirtd` group (it already is for the rest of the panel).

### 2. WireGuard on the edge

The node's `[Peer]` on the edge must route the tenant subnet:

```ini
# /etc/wireguard/wg0.conf on the edge
[Peer]
# node2
PublicKey = …
AllowedIPs = 10.99.0.3/32, 10.99.1.0/24
```

Live, without restarting the tunnel: `wg set wg0 peer <node2 public key> allowed-ips 10.99.0.3/32,10.99.1.0/24`.

### 3. Static nftables prerequisites on the edge

The helper never touches your main ruleset; it adds its own table (`ip kisavm_pubip`) whose chains run **before** yours (`dstnat - 10`, `srcnat - 10`, `filter - 10`). Your main ruleset must still let the traffic through once:

```nft
# forward chain (policy drop): inbound only what was DNATed, outbound to the Internet
iifname "ens3" oifname "wg0" ip daddr 10.99.1.0/24 ct status dnat accept
iifname "wg0" ip saddr 10.99.1.0/24 oifname "ens3" accept      # or a generic wg0 → ens3 accept
iifname "wg0" ip saddr 10.99.1.0/24 oifname != "ens3" drop      # optional, the helper drops it too

# ip nat postrouting, BEFORE any masquerade towards wg0: tenants see the real client address
ip daddr 10.99.1.0/24 oifname "wg0" accept
ip saddr 10.99.1.0/24 oifname "ens3" drop                       # unmapped tenants never borrow the VPS address
```

A complete sanitized example is in [`edge/nftables-main.example.conf`](../edge/nftables-main.example.conf). Also needed: `net.ipv4.ip_forward = 1` (persist it in `/etc/sysctl.d/`), and MSS clamping on the tunnel (already in that example).

### 4. Declare the edge in the panel

**Public IPs → Add an edge**: name, SSH target (`kisavm@relay.example.net`), node, libvirt network, tenant subnet, interfaces. The panel checks that the network exists on the node and bridges that subnet, generates an SSH key for this edge (`<ssh dir>/edge-<id>`, never in the database) and opens the **Test** dialog, which shows the install commands below with the real public key and the helper's sha256.

### 5. Install the helper on the VPS (as root)

Download the helper from the test dialog (**Download kisavm-edge**, same file as `edge/kisavm-edge` in this repository), copy it to the VPS, then:

```sh
apt install jq nftables iproute2 wireguard-tools conntrack
id kisavm >/dev/null 2>&1 || useradd --system --create-home --shell /bin/sh kisavm
install -d -m 700 -o kisavm -g kisavm ~kisavm/.ssh
echo 'ssh-ed25519 AAAA… kisavm-edge-relay1' >> ~kisavm/.ssh/authorized_keys     # key shown by the panel
chown kisavm: ~kisavm/.ssh/authorized_keys && chmod 600 ~kisavm/.ssh/authorized_keys
echo '<sha256 shown by the panel>  kisavm-edge' | sha256sum -c -
install -m 755 -o root -g root kisavm-edge /usr/local/sbin/kisavm-edge
echo 'kisavm ALL=(root) NOPASSWD: /usr/local/sbin/kisavm-edge' > /etc/sudoers.d/kisavm-edge
chmod 440 /etc/sudoers.d/kisavm-edge && visudo -cf /etc/sudoers.d/kisavm-edge
```

The sudoers line is the **only** privilege KisaVM gets on the edge. Optional hardening: prefix the key in `authorized_keys` with `restrict,from="<panel address>"`.

### 6. Trust and check

Back in the test dialog: compare the host key fingerprint with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the VPS, **Trust** it (pinned in KisaVM's known_hosts, edge activated; every later SSH call uses `StrictHostKeyChecking=yes`). The dialog then runs `kisavm-edge check` and lists what is missing, in plain words: tools, IPv4 forwarding, interfaces, WireGuard AllowedIPs (blocking), main forward/NAT rules (warnings), table and boot unit (informative).

## Adding a public IP

1. At the VPS provider: order an additional IP and **route it to the edge VPS**. Nothing to configure on the VPS: the helper adds the `/32` on the out interface itself, and keeps it there: its unit follows `systemd-networkd` (which purges addresses it did not configure whenever it reconfigures the interface) and a one-minute `kisavm-edge-ensure.timer` puts back any managed address that went missing. A mapping that changes or disappears has its tracked connections flushed (`conntrack`, optional but recommended), so a long-lived UDP flow cannot keep reaching the old internal address.
2. Panel → **Public IPs → Add a public IP**: the address, the edge, a label (customer, purpose).
3. **Assign** it to a VM of the edge's node (or from the VM page, *Settings → Public IP*). Create the VM directly on the edge network if you want (creation wizard → *Network* = `pub-m`), then assign.
4. In the guest: DHCP on the NIC of the edge network (cloud images do it; a hot-plugged NIC may need `dhclient`/`networkctl reconfigure` or a reboot). `curl -4 ifconfig.me` from the VM shows the public address.

Another VPS provider works the same: route/attach the extra address to the VPS, add it in the panel.


## Reserving a VM with its public IP (the owner installs)

When the VM is created with **Let the owner install the system**, the public IP can be chosen in the wizard (*Network* = the edge network, then *Public IP*, optionally *Public IP only*). It is required there: a NIC on the edge network without a mapping has no Internet at all, so the owner could not even reach a mirror to install.

The reservation then holds the address exactly like a [reinstall](#reinstalling-a-vm-that-has-a-public-ip) does, before any domain exists: a random MAC, its DHCP reservation on the node, the mapping pushed to the edge, the public IP row pointing at the reservation (shown with its name in **Public IPs**). The owner's setup creates the domain with that NIC (`clean-traffic` pinned to the internal address) - plus one on `default` unless *Public IP only* - and rebinds the address to it: online from the first boot. Cancelling or expiring the reservation releases the address (edge first). Any failure while reserving (edge unreachable…) rolls everything back: no reservation, address still free.

API: `POST /api/vms` with `{pending: true, owner, …, publicIp: "46.105.43.240", dedicated: true}` (admin). `network` alone is accepted for a non-edge network; an edge network without `publicIp` is refused.

## Security notes

- **Tenants are strangers with root.** Isolation is enforced twice: on the node (policy routing + isolation of the subnet, L2 isolation between tenant ports, `clean-traffic` pinned to the internal address on every tenant NIC: added on NICs KisaVM attaches, on NICs created on the edge network, and on an existing NIC when its public IP is assigned) and on the edge (the helper's forward chain only lets out packets whose source is an assigned internal address, only through the out interface; inbound only replies and connections it DNATed; its input chain drops anything from the subnet to the edge itself).
- **Fail closed.** The helper refuses anything outside its schema (IPv4 only, private subnet /16–/29, internal addresses inside it and not network/gateway/broadcast, public addresses routable, interface names `[a-z0-9]{1,15}`, at most 256 mappings, 64 KiB of JSON), checks the rendered table with `nft -c` before loading it in one transaction, never touches the main ruleset, refuses to take the relay's own main address, and only removes addresses it added itself (an address configured by hand is *adopted* and left alone). An edge without any assignment still carries the table: the subnet is closed.
- **No shell from user input.** KisaVM runs `ssh … user@host -- sudo -n /usr/local/sbin/kisavm-edge apply|check|status` (constant words) and passes the state on stdin; node operations are `virsh` argv with validated names, MACs and addresses.
- **Abuse** is traced to the edge's public address: keep the label/notes of each address up to date (who rents it, since when) and watch the audit log (`pubip-assign`, `pubip-release`).
- A VM created on the edge network but not assigned has no Internet access (the edge drops unmapped sources).

## Troubleshooting

| Symptom | Look at |
|---|---|
| Edge LED red (*out of sync*) | the error under the edge name; fix it, then *Sync*. `sudo kisavm-edge status` on the VPS shows the saved state, managed addresses, table loaded or not |
| Test: "sudo refused" / "helper missing" / "SSH key refused" | sudoers line, `/usr/local/sbin/kisavm-edge` (root:root 0755), `authorized_keys` of the edge user |
| Test: "host key unknown or changed" | the VPS was reinstalled: compare the new fingerprint, trust again |
| VM unreachable from the Internet | `sudo kisavm-edge check` (WireGuard AllowedIPs, main forward rule with `ct status dnat`), `nft list table ip kisavm_pubip`, then on the node `virsh net-dumpxml pub-m` (reservation present?) and in the guest `ip a` (did it get I?) |
| Clients appear as `10.99.0.1` in the VM | missing `ip daddr <subnet> oifname "wg0" accept` before the masquerade of your nat postrouting |
| Everything vanished after editing `/etc/nftables.conf` | a `flush ruleset` in the main file removes the helper's table: `systemctl reload/restart nftables` re-applies it (the `kisavm-edge` unit follows `nftables.service`); after a manual `nft -f`, run `sudo kisavm-edge restore` |
| After a VPS reboot | the `kisavm-edge.service` oneshot (installed by the first apply) re-applies the saved state; `systemctl status kisavm-edge` |

Remove an edge cleanly: release and delete its addresses in the panel, delete the edge, then `sudo kisavm-edge uninstall` on the VPS (table, managed addresses, unit and state removed; your main ruleset is untouched).

## Reference

- Helper: [`edge/kisavm-edge`](../edge/kisavm-edge) (POSIX sh + jq + nft), tests: `sh edge/tests/run.sh` (golden files, real `nft -c`, rejection cases, apply/restore inside an unprivileged network namespace).
- API: [api.md](api.md#api--cli) (`/api/edges*`, `/api/public-ips*`, `/api/vms/:name/public-ip`).
- Server: `server/src/pubip.rs` (validation, allocation, orchestration), `server/src/routes/pubip.rs`, `server/src/db/pubip.rs`.
