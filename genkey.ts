// Generates an API key `vm_<64 hex>` (256 bits) and stores it with chmod 600.
// Usage: bun run genkey [--print] [--force]
//   --print: only displays, writes nothing
//   --force: overwrites the existing file
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const args = new Set(process.argv.slice(2));
const file = process.env.VM_API_KEY_FILE ?? "./data/api.key";
const key = "vm_" + randomBytes(32).toString("hex"); // 256 bits

if (args.has("--print")) {
  console.log(key);
  process.exit(0);
}
if (existsSync(file) && !args.has("--force")) {
  console.error(`refusing: ${file} already exists (use --force to regenerate, --print to display without writing)`);
  process.exit(1);
}
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, key + "\n", { mode: 0o600 });
chmodSync(file, 0o600);
console.log(`key written to ${file} (chmod 600)`);
console.log(`key: ${key}`);
console.log("Keep it safe: it will not be shown again.");
