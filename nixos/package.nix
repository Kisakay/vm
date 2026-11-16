# KisaVM package: the `kisavm` binary (Rust server with the panel embedded -
# server/build.rs compiles public/ts with oxc and embeds public/), plus the
# `vm` shell helper and the NIC repair script used by the NixOS module.
{ lib, rustPlatform, pkg-config, sqlite, cacert, src ? ../. }:

let
  manifest = (lib.importTOML ../server/Cargo.toml).package;
in
rustPlatform.buildRustPackage {
  pname = "kisavm";
  inherit (manifest) version;
  inherit src;

  cargoRoot = "server";
  buildAndTestSubdir = "server";
  cargoLock.lockFile = ../server/Cargo.lock;

  nativeBuildInputs = [ pkg-config ];
  # The Nix sandbox links libsqlite3-sys against the system sqlite.
  buildInputs = [ sqlite ];

  # Unit tests only: the integration tests (server/tests) spawn the binary
  # with fake shell tools and an SSH client, which the sandbox cannot run.
  doCheck = true;
  cargoTestFlags = [ "--bins" ];
  # HTTP clients need a CA store to be built, even when tests stay offline.
  nativeCheckInputs = [ cacert ];
  preCheck = "export SSL_CERT_FILE=${cacert}/etc/ssl/certs/ca-bundle.crt";

  postInstall = ''
    mkdir -p $out/nixos
    cp bin/vm $out/bin/vm
    cp nixos/iface-repair.sh $out/nixos/
  '';

  meta = {
    description = "KisaVM - multi-host QEMU/KVM + libvirt dashboard";
    license = lib.licenses.agpl3Only;
    mainProgram = "kisavm";
    platforms = lib.platforms.linux;
  };
}
