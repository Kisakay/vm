// Generates a TOTP secret (chmod 600) + otpauth:// URL to enroll in your app.
// Usage: TOTP_FILE=./data/totp.key bun run scripts/totp.ts [--print]
//   --print: only displays (secret + URL), writes nothing
//   --force: overwrites the existing file
import { existsSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { newTotpSecret } from "../lib.ts";

const args = new Set(process.argv.slice(2));
const file = process.env.TOTP_FILE ?? "./data/totp.key";
const secret = newTotpSecret();
const url = `otpauth://totp/vm-manager?secret=${secret}&issuer=vm-manager&digits=6&period=30`;

if (args.has("--print")) {
  console.log("secret: " + secret);
  console.log("url:    " + url);
  process.exit(0);
}
if (existsSync(file) && !args.has("--force")) {
  console.error(`refused: ${file} already exists (use --force to regenerate)`);
  process.exit(1);
}
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, secret + "\n", { mode: 0o600 });
chmodSync(file, 0o600);
console.log(`secret written to ${file} (chmod 600)`);
console.log("Enroll this URL in your authenticator app:");
console.log(url);
