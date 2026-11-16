{
  description = "KisaVM - multi-host QEMU/KVM + libvirt dashboard (Rust server + TypeScript panel)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      packages = forAll (pkgs: rec {
        kisavm = pkgs.callPackage ./nixos/package.nix { src = self; };
        default = kisavm;
      });

      # `services.kisavm` - `package` defaults to this flake's build.
      nixosModules.default = { pkgs, lib, ... }: {
        imports = [ ./nixos/module.nix ];
        services.kisavm.package = lib.mkDefault self.packages.${pkgs.stdenv.hostPlatform.system}.default;
      };

      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = with pkgs; [ cargo rustc clippy rustfmt bun pkg-config sqlite libvirt openssh qemu-utils ];
        };
      });
    };
}
