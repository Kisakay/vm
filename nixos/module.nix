# NixOS module for vm-manager.
# Imported from hosts/nixos/default.nix. The app code lives in /srv/vm
# (clone of the k/vm repo). The API key lives in /var/lib/vm-manager/api.key (600).
{ pkgs, ... }:
{
  virtualisation.libvirtd = {
    enable = true;
    qemu = {
      package = pkgs.qemu_kvm;
      runAsRoot = true;
      swtpm.enable = true;
    };
  };

  environment.systemPackages = with pkgs; [
    libvirt # virsh
    qemu_kvm # qemu-img
    virt-manager # virt-install, virt-clone
    bun
  ];

  systemd.services.vm-manager = {
    description = "vm-manager - frontend + API for libvirt (Bun)";
    after = [
      "network.target"
      "libvirtd.service"
    ];
    wants = [ "libvirtd.service" ];
    wantedBy = [ "multi-user.target" ];

    serviceConfig = {
      Type = "simple";
      User = "root";
      WorkingDirectory = "/srv/vm";
      StateDirectory = "vm-manager";
      ExecStart = "${pkgs.bun}/bin/bun run /srv/vm/server.ts";
      Restart = "on-failure";
      RestartSec = 5;

      # The API key is NEVER in the Nix store: 600 file read at runtime.
      Environment = [
        "PORT=13501"
        "HOST=127.0.0.1"
        "VM_API_KEY_FILE=/var/lib/vm-manager/api.key"
      ];

      NoNewPrivileges = true;
      ProtectSystem = "strict";
      ProtectHome = true;
      PrivateTmp = true;
      ReadWritePaths = [
        "/srv/vm/data"
        "/var/lib/libvirt"
      ];
    };

    # Fails explicitly if /srv/vm or the key are missing (rather than a broken service).
    preStart = ''
      test -f /srv/vm/server.ts || { echo "vm-manager: /srv/vm missing (git clone k/vm ?)"; exit 1; }
      test -f /var/lib/vm-manager/api.key || { echo "vm-manager: key missing; see README (genkey)"; exit 1; }
    '';
  };
}
