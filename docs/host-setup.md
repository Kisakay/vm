# Host setup (hypervisor)

The panel only drives libvirt. Each host must provide **KVM + libvirtd + storage pools + networking**.

## Check virtualization

```bash
egrep -c '(vmx|svm)' /proc/cpuinfo   # > 0, otherwise enable VT-x / AMD-V in BIOS
ls -l /dev/kvm                        # must exist
```

## Debian / Ubuntu host

```bash
sudo apt install -y qemu-kvm libvirt-daemon-system libvirt-clients virtinst \
  qemu-utils dnsmasq ebtables
sudo systemctl enable --now libvirtd
sudo adduser "$USER" libvirt libvirt-qemu   # re-login afterwards
sudo adduser kisavm libvirt kvm          # if the panel runs on the host
```

Storage pools and directories (the panel uses `default`, `/var/lib/libvirt/isos`, `/var/lib/libvirt/backups`):

```bash
sudo mkdir -p /var/lib/libvirt/isos /var/lib/libvirt/backups
sudo chown -R root:kvm /var/lib/libvirt/isos /var/lib/libvirt/backups
sudo chmod 775 /var/lib/libvirt/isos /var/lib/libvirt/backups
virsh pool-list --all
virsh pool-info default
virsh pool-start default 2>/dev/null || true
virsh pool-autostart default
```

Default NAT network:

```bash
virsh net-list --all
virsh net-start default 2>/dev/null || true
virsh net-autostart default
```

Checklist:

```bash
virsh list --all
virsh pool-list --all
virsh net-list --all
virt-install --version && qemu-img --version
```

## NixOS host

```nix
virtualisation.libvirtd.enable = true;
virtualisation.libvirtd.qemu.package = pkgs.qemu_kvm;
environment.systemPackages = [ pkgs.libvirt pkgs.virtinst pkgs.qemu_kvm ];
users.users.myuser.extraGroups = [ "libvirtd" "kvm" ];
systemd.tmpfiles.rules = [
  "d /var/lib/libvirt/isos 0755 root root -"
  "d /var/lib/libvirt/backups 0755 root root -"
];
```

The bundled NixOS module does this automatically when `manageLibvirtd = true` (default). See [deployment](deployment.md).

## Remote mode (panel != hypervisor)

Nodes added from the panel (*Nodes → Add*) need no manual key: KisaVM generates one SSH key per node and the check dialog shows its public key, the command to add it to `authorized_keys` and the NixOS option. Install it on the node, check again, compare the host key fingerprint, trust. The steps below are for the node declared by environment (`LIBVIRT_URI` / `HYPERVISORS`), which uses `SSH_KEY_FILE`.

1. On the panel machine, generate a dedicated key (never your personal key):

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/id_hv -C "kisavm-panel"
   ssh-keyscan -t ed25519 192.168.50.10 >> ~/.ssh/known_hosts_hv
   ssh -i ~/.ssh/id_hv -o UserKnownHostsFile=~/.ssh/known_hosts_hv root@192.168.50.10 'virsh list --all'
   ```

2. On the hypervisor, add `id_hv.pub` to the remote user's `authorized_keys`.
3. Export `LIBVIRT_URI=qemu+ssh://root@192.168.50.10/system`, `REMOTE_SSH=root@192.168.50.10`, `SSH_KEY_FILE`, `SSH_KNOWN_HOSTS_FILE`.
4. End-to-end test: `LIBVIRT_URI=… virsh list --all`, then `/health` should report `mode: remote`.

In remote mode, ISOs must already exist **on the hypervisor** (remote path in the form).

## Firewall notes

- VM VNC/SPICE consoles have **no password** and are created with `--graphics vnc,listen=127.0.0.1` (`VNC_LISTEN`). On a remote node the panel reaches them through `ssh -W 127.0.0.1:<port>` on the node (same key and ControlMaster as virsh), so **no console port needs to be open** on the node: close 5900+ entirely. Allowing them from the panel host is not enough of a boundary - everything sharing its address (Docker containers NATed behind it) would reach them.
- The SSH proxy (`SERIAL_SSH_PORT`, e.g. 2222) is the only port to expose to the WAN for `ssh -J <uuid>@panel <user>@<uuid>` (real SSH to the guest) and `ssh <uuid>@panel` (serial console). For `-J`, the node's sshd must allow TCP forwarding for the `REMOTE_SSH` user (`AllowTcpForwarding yes`, the OpenSSH default).
- The panel listens on localhost - expose it publicly only behind a TLS reverse proxy with IP restrictions.
