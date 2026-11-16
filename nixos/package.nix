# KisaVM package: Rust server (server/) + prebuilt frontend (dist/js) +
# static assets (public/), laid out like a repo checkout so the module can
# keep using ${pkg}/public, ${pkg}/bin/vm and ${pkg}/nixos/iface-repair.sh.
{ lib, rustPlatform, bun, pkg-config, sqlite, cacert, src ? ../. }:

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

  nativeBuildInputs = [ bun pkg-config ];
  # The Nix sandbox links libsqlite3-sys against the system sqlite.
  buildInputs = [ sqlite ];

  # Frontend: TypeScript → ES modules, no bundler, no network (Bun.Transpiler).
  preBuild = ''
    export HOME=$TMPDIR
    bun scripts/build-front.ts
  '';

  # Unit tests run in the sandbox; the ones needing virsh/ssh do not exist.
  doCheck = true;
  # HTTP clients need a CA store to be built, even when tests stay offline.
  nativeCheckInputs = [ cacert ];
  preCheck = "export SSL_CERT_FILE=${cacert}/etc/ssl/certs/ca-bundle.crt";

  postInstall = ''
    mkdir -p $out/nixos
    cp -r public dist $out/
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
