{ lib, pkgs, config, ... }:
let
  cfg = config.services.kisavm;
  # `package` may be a built derivation or (legacy) a raw repo checkout such
  # as `inputs.kisavm`: the latter is compiled with ./package.nix.
  pkg = if lib.isDerivation cfg.package then cfg.package
        else pkgs.callPackage ./package.nix { src = cfg.package; };
  json = pkgs.formats.json { };
  hypervisorsJson = json.generate "hypervisors.json" cfg.hypervisors;
  # First node = the one whose NICs the repair walks (single-host deployments).
  hv0 = if cfg.hypervisors == [ ] then null else builtins.head cfg.hypervisors;
  repairUri =
    if hv0 == null then ""
    else hv0.uri + (if lib.hasInfix "?" hv0.uri then "&" else "?")
         + "keyfile=${cfg.dataDir}/ssh/id_hv&known_hosts=${cfg.dataDir}/ssh/known_hosts_hv";
  # A renamed host NIC (USB adapter moving port) leaves every VM unable to
  # start; the script repoints the dead names onto hostIface. Also installed as
  # a command so it can be run by hand after re-plugging a cable.
  ifaceRepair = pkgs.writeShellScriptBin "kisavm-iface-repair" (''
    export PATH=${lib.makeBinPath (with pkgs; [ libvirt openssh coreutils gnugrep gawk ])}:$PATH
    HOST_IFACE="''${HOST_IFACE:-${cfg.hostIface}}"
    HV_URI="''${HV_URI:-${repairUri}}"
    HV_SSH="''${HV_SSH:-${if hv0 == null then "" else hv0.ssh}}"
    HV_KEY="''${HV_KEY:-${cfg.dataDir}/ssh/id_hv}"
    HV_KNOWN_HOSTS="''${HV_KNOWN_HOSTS:-${cfg.dataDir}/ssh/known_hosts_hv}"
  '' + builtins.readFile "${pkg}/nixos/iface-repair.sh");
in
{
  options.services.kisavm = {
    enable = lib.mkEnableOption "KisaVM - QEMU/KVM dashboard";

    package = lib.mkOption {
      type = lib.types.either lib.types.package lib.types.path;
      default = pkgs.callPackage ./package.nix { };
      defaultText = lib.literalExpression "pkgs.callPackage ./package.nix { }";
      description = "KisaVM package (Rust server + built frontend), or a repo checkout (e.g. inputs.kisavm) that is built with nixos/package.nix.";
    };

    user = lib.mkOption {
      type = lib.types.str;
      default = "kisavm";
      description = "System user for the service.";
    };

    dataDir = lib.mkOption {
      type = lib.types.path;
      default = "/var/lib/kisavm";
      description = "State directory: api.key, ssh/, *.db, schedules.json, backup metadata.";
    };

    host = lib.mkOption {
      type = lib.types.str;
      default = "127.0.0.1";
      description = "Panel listen address (keep on localhost behind a reverse proxy).";
    };

    port = lib.mkOption {
      type = lib.types.port;
      default = 13501;
      description = "Panel listen port.";
    };

    appUrl = lib.mkOption {
      type = lib.types.str;
      default = "";
      example = "https://vm.example.com";
      description = "Public URL (invite/reset links + CONSOLE_URL_BASE when identical).";
    };

    hypervisors = lib.mkOption {
      type = lib.types.listOf (lib.types.submodule {
        options = {
          name = lib.mkOption { type = lib.types.str; example = "hv1"; };
          uri = lib.mkOption { type = lib.types.str; example = "qemu+ssh://root@192.168.50.10/system"; };
          ssh = lib.mkOption { type = lib.types.str; default = ""; example = "root@192.168.50.10"; };
          pool = lib.mkOption { type = lib.types.str; default = "default"; };
        };
      });
      default = [ ];
      description = ''
        Remote libvirt nodes. Empty = local daemon (empty LIBVIRT_URI/REMOTE_SSH).
        Exposed to the service via HYPERVISORS (JSON). Every bound API request takes ?hv=<name>.
      '';
    };

    libvirtPool = lib.mkOption { type = lib.types.str; default = "default"; description = "Default libvirt pool (single-host mode)."; };
    hostIface = lib.mkOption {
      type = lib.types.str;
      default = "";
      example = "enp2s0u2";
      description = ''
        Physical LAN interface of the hypervisor (HOST_IFACE). Exposed because
        a hardware change renames it (USB NIC, new slot) and every VM NIC bound
        to the old name then fails to start. Empty = auto-detect.
      '';
    };
    isoDirs = lib.mkOption { type = lib.types.listOf lib.types.str; default = [ "/var/lib/libvirt/isos" ]; description = "Remote ISO directories (REMOTE_ISO_DIRS)."; };
    backupDir = lib.mkOption { type = lib.types.str; default = "/var/lib/libvirt/backups"; description = "qcow2 backup directory (on the hypervisor in remote mode)."; };
    backupKeep = lib.mkOption { type = lib.types.int; default = 3; description = "Backup rotation count per VM."; };

    manageLibvirtd = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Enable virtualisation.libvirtd + qemu on this machine (panel + host combined). Set to false when the hypervisor is remote.";
    };

    openFirewallForSerialSsh = lib.mkOption {
      type = lib.types.bool;
      default = false;
      description = "Open SERIAL_SSH_PORT in the firewall.";
    };

    serialSsh = lib.mkOption {
      type = lib.types.nullOr (lib.types.submodule {
        options = {
          port = lib.mkOption { type = lib.types.port; default = 2222; };
          publicEndpoint = lib.mkOption { type = lib.types.str; default = ""; example = "vm-ssh.example.com:2222"; };
        };
      });
      default = null;
      description = "SSH → serial console proxy (auth = public key of an account assigned to the VM).";
    };

    smtp = lib.mkOption {
      type = lib.types.nullOr (lib.types.submodule {
        options = {
          host = lib.mkOption { type = lib.types.str; example = "mail.example.com"; };
          port = lib.mkOption { type = lib.types.port; default = 587; };
          user = lib.mkOption { type = lib.types.str; default = ""; };
          passwordFile = lib.mkOption { type = lib.types.nullOr lib.types.path; default = null; description = "File containing SMTP_PASS (outside the store)."; };
          from = lib.mkOption { type = lib.types.str; default = ""; example = "KisaVM <noreply@example.com>"; };
          tls = lib.mkOption { type = lib.types.enum [ "ssl" "starttls" "off" ]; default = "starttls"; };
        };
      });
      default = null;
      description = "Outbound relay (invites + password reset). Null = emails disabled (admin copies the URL from the API response).";
    };

    extraEnv = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      example = { POOL_ALERT_PCT = "90"; VNC_LISTEN = "127.0.0.1"; };
      description = "Free-form environment variables (WEBHOOK_URL, TOTP_FILE, FETCH_ALLOW_HOSTS, …).";
    };

    apiKeyFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "Pre-provisioned VM_API_KEY file (sops/agenix). Otherwise generated on activation at dataDir/api.key (600).";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = cfg.hypervisors == [ ] || builtins.all (h: h.uri != "") cfg.hypervisors;
        message = "services.kisavm.hypervisors: every entry must define uri.";
      }
    ];

    users.users.${cfg.user} = {
      isSystemUser = true;
      group = cfg.user;
      home = cfg.dataDir;
      description = "KisaVM panel";
    };
    users.groups.${cfg.user} = { };

    # Local hypervisor (optional): libvirtd + qemu + client tools.
    virtualisation.libvirtd.enable = lib.mkIf cfg.manageLibvirtd true;
    virtualisation.libvirtd.qemu.package = lib.mkIf cfg.manageLibvirtd pkgs.qemu_kvm;
    users.users.${cfg.user}.extraGroups = lib.optionals cfg.manageLibvirtd [ "libvirtd" "kvm" ]
      # Local LXC containers: the Incus socket is group incus-admin.
      ++ lib.optionals (config.virtualisation.incus.enable or false) [ "incus-admin" ];

    environment.systemPackages = [
      (pkgs.writeShellScriptBin "vm" ''
        exec ${pkgs.bash}/bin/bash ${pkg}/bin/vm "$@"
      '')
    ] ++ lib.optionals (cfg.hostIface != "") [ ifaceRepair ]
      ++ lib.optionals cfg.manageLibvirtd [ pkgs.libvirt pkgs.virt-manager pkgs.qemu_kvm ];

    systemd.tmpfiles.rules = [
      "d ${cfg.dataDir} 0700 ${cfg.user} ${cfg.user} -"
      "d ${cfg.dataDir}/ssh 0700 ${cfg.user} ${cfg.user} -"
      "d ${cfg.dataDir}/avatars 0700 ${cfg.user} ${cfg.user} -"
      "d /var/lib/libvirt/isos 0755 root root -"
      "d /var/lib/libvirt/backups 0755 root root -"
    ];

    # Secrets outside the store: 256-bit API key + SSH keypair towards the hypervisor(s).
    system.activationScripts.kisavm-secrets = {
      text = ''
        set -eu
        DIR="${cfg.dataDir}"
        install -d -m 0700 -o ${cfg.user} -g ${cfg.user} "$DIR" "$DIR/ssh"
        ${lib.optionalString (cfg.apiKeyFile != null) ''
          install -m 0600 -o ${cfg.user} -g ${cfg.user} "${cfg.apiKeyFile}" "$DIR/api.key"
        ''}
        if [ ! -s "$DIR/api.key" ]; then
          # (The Bun era called `genkey.ts --out …`, an option genkey.ts never
          # had: the key landed in /data/api.key and activation aborted.)
          rm -f "$DIR/api.key"
          ${pkg}/bin/kisavm genkey "$DIR/api.key" >/dev/null || {
            KEY="vm_$(${pkgs.openssl}/bin/openssl rand -hex 32)"
            printf '%s\n' "$KEY" > "$DIR/api.key"
          }
          chmod 600 "$DIR/api.key"
          chown ${cfg.user}:${cfg.user} "$DIR/api.key"
          echo "[kisavm] API key generated: sudo cat $DIR/api.key" >&2
        fi
        if [ ! -f "$DIR/ssh/id_hv" ]; then
          ${pkgs.openssh}/bin/ssh-keygen -t ed25519 -N "" -f "$DIR/ssh/id_hv" -C "kisavm@$(hostname)"
          chmod 600 "$DIR/ssh/id_hv"
          chown ${cfg.user}:${cfg.user} "$DIR/ssh/id_hv" "$DIR/ssh/id_hv.pub"
          echo "[kisavm] SSH keypair generated: sudo cat $DIR/ssh/id_hv.pub (add it to the hypervisor authorized_keys)" >&2
        fi
        ${lib.optionalString (cfg.serialSsh != null) ''
          # Host key of the SSH → serial proxy (was never generated: the
          # proxy always started disabled with "host key missing").
          if [ ! -f "$DIR/ssh/serial_host_ed25519" ]; then
            ${pkgs.openssh}/bin/ssh-keygen -t ed25519 -N "" -f "$DIR/ssh/serial_host_ed25519" -C "kisavm-serial@$(hostname)" >/dev/null
            chmod 600 "$DIR/ssh/serial_host_ed25519"
            chown ${cfg.user}:${cfg.user} "$DIR/ssh/serial_host_ed25519" "$DIR/ssh/serial_host_ed25519.pub"
          fi
        ''}
        # known_hosts: keyscan every remote host (TOFU on activation, verified afterwards).
        ${lib.concatMapStringsSep "\n" (h:
          let m = builtins.match ".*@([^:/]+).*" (if h.ssh != "" then h.ssh else h.uri);
              host = if m == null then "" else builtins.head m;
          in lib.optionalString (host != "") ''
            ${pkgs.openssh}/bin/ssh-keyscan -t ed25519 ${lib.escapeShellArg host} 2>/dev/null \
              | ${pkgs.gnugrep}/bin/grep -v "^#" >> "$DIR/ssh/known_hosts_hv" || true
          '') cfg.hypervisors}
        [ -f "$DIR/ssh/known_hosts_hv" ] && { chmod 600 "$DIR/ssh/known_hosts_hv"; chown ${cfg.user}:${cfg.user} "$DIR/ssh/known_hosts_hv"; sort -u "$DIR/ssh/known_hosts_hv" -o "$DIR/ssh/known_hosts_hv" || true; }
      '';
      deps = [ ];
    };

    # SSH client locked towards hypervisors (dedicated key + known_hosts).
    programs.ssh.extraConfig = lib.mkIf (cfg.hypervisors != [ ]) (
      lib.concatMapStringsSep "\n" (h:
        let m = builtins.match ".*@([^:/]+).*" (if h.ssh != "" then h.ssh else h.uri);
            host = if m == null then "" else builtins.head m;
        in lib.optionalString (host != "") ''
          Host ${host}
            IdentityFile ${cfg.dataDir}/ssh/id_hv
            UserKnownHostsFile ${cfg.dataDir}/ssh/known_hosts_hv
            IdentitiesOnly yes
        '') cfg.hypervisors
    );

    networking.firewall.allowedTCPPorts = lib.mkIf (cfg.serialSsh != null && cfg.openFirewallForSerialSsh) [ cfg.serialSsh.port ];


    # Repoint stale VM NICs before the panel comes up: the hypervisor's NIC is
    # renamed by hardware changes, and a VM left on the old name only fails at
    # start time ("Unable to get index for interface …"). No-op when every NIC
    # already names a live interface.
    systemd.services.kisavm-iface-repair = lib.mkIf (cfg.hostIface != "") {
      description = "KisaVM - repoint stale VM NICs onto hostIface";
      wantedBy = [ "multi-user.target" ];
      before = [ "kisavm.service" ];
      after = [ "network-online.target" ] ++ lib.optionals cfg.manageLibvirtd [ "libvirtd.service" ];
      wants = [ "network-online.target" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = "${ifaceRepair}/bin/kisavm-iface-repair";
      };
    };

    systemd.services.kisavm = {
      description = "KisaVM - QEMU/KVM VM dashboard";
      wantedBy = [ "multi-user.target" ];
      after = [ "network.target" ] ++ lib.optionals cfg.manageLibvirtd [ "libvirtd.service" ];
      # External tools spawned by the server (virsh, ssh, qemu-img, `script`
      # for the serial PTY, seed ISO builder, ISO downloaders). Without an
      # explicit path the unit only had coreutils/findutils/grep/sed.
      # `incus` client: containers on a local Incus node (remote nodes run it over ssh).
      path = with pkgs; [ libvirt openssh qemu-utils util-linux cdrkit curl aria2 coreutils incus.client ];
      environment =
        {
          HOST = cfg.host;
          PORT = toString cfg.port;
          VM_API_KEY_FILE = "${cfg.dataDir}/api.key";
          USERS_DB_FILE = "${cfg.dataDir}/users.db";
          STATS_DB_FILE = "${cfg.dataDir}/stats.db";
          AUDIT_FILE = "${cfg.dataDir}/audit.jsonl";
          SCHEDULE_FILE = "${cfg.dataDir}/schedules.json";
          AVATAR_DIR = "${cfg.dataDir}/avatars";
          SSH_KEY_FILE = "${cfg.dataDir}/ssh/id_hv";
          SSH_KNOWN_HOSTS_FILE = "${cfg.dataDir}/ssh/known_hosts_hv";
          LIBVIRT_POOL = cfg.libvirtPool;
          HOST_IFACE = cfg.hostIface;
          REMOTE_ISO_DIRS = lib.concatStringsSep "," cfg.isoDirs;
          BACKUP_DIR = cfg.backupDir;
          BACKUP_KEEP = toString cfg.backupKeep;
          APP_URL = if cfg.appUrl != "" then cfg.appUrl else "http://${cfg.host}:${toString cfg.port}";
          CONSOLE_URL_BASE = if cfg.appUrl != "" then cfg.appUrl else "";
          HYPERVISORS = if cfg.hypervisors == [ ] then "" else builtins.readFile hypervisorsJson;
        }
        // lib.optionalAttrs (cfg.serialSsh != null) {
          SERIAL_SSH_PORT = toString cfg.serialSsh.port;
          SERIAL_SSH_HOST = cfg.host;
          SERIAL_SSH_HOST_KEY_FILE = "${cfg.dataDir}/ssh/serial_host_ed25519";
          SERIAL_SSH_PUBLIC = cfg.serialSsh.publicEndpoint;
        }
        // lib.optionalAttrs (cfg.smtp != null) {
          SMTP_HOST = cfg.smtp.host;
          SMTP_PORT = toString cfg.smtp.port;
          SMTP_USER = cfg.smtp.user;
          SMTP_FROM = if cfg.smtp.from != "" then cfg.smtp.from else "KisaVM <noreply@${cfg.smtp.host}>";
          SMTP_TLS = cfg.smtp.tls;
        }
        // cfg.extraEnv;
      serviceConfig = {
        Type = "simple";
        User = cfg.user;
        Group = cfg.user;
        WorkingDirectory = pkg;
        ExecStart = "${pkg}/bin/kisavm serve";
        Restart = "on-failure";
        RestartSec = "3s";
        # File-based secrets (never in the store / Nix env):
        EnvironmentFile = lib.mkIf (cfg.smtp != null && cfg.smtp.passwordFile != null) [ "-${cfg.smtp.passwordFile}" ];
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = "read-only";
        PrivateTmp = true;
        ProtectKernelTunables = true;
        ProtectControlGroups = true;
        RestrictSUIDSGID = true;
        ReadWritePaths = [ cfg.dataDir "/var/lib/libvirt" ];
        UMask = "0077";
      };
    };
  };

  meta.maintainers = [ ];
}
