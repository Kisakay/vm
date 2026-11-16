// Command that starts the KisaVM server under test (Rust binary).
// KISAVM_BIN overrides; otherwise server/target/{release,debug}/kisavm.
import { existsSync } from "node:fs";

export function serverCmd(root: string): [string, string[]] {
  const env = process.env.KISAVM_BIN;
  if (env) return [env, ["serve"]];
  for (const p of ["release", "debug"]) {
    const bin = `${root}/server/target/${p}/kisavm`;
    if (existsSync(bin)) return [bin, ["serve"]];
  }
  throw new Error("kisavm binary not found: run `cargo build` in server/ (or set KISAVM_BIN)");
}
