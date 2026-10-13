// apikey.ts: API keys + front-end TOTP.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { API_KEYS_FILE, TOTP_FILE } from "./config.js";
import type { Role } from "./types.js";

export function loadApiKey(): string {
  const fromEnv = (process.env.VM_API_KEY ?? "").trim();
  if (fromEnv) return fromEnv;
  const file = process.env.VM_API_KEY_FILE ?? "./data/api.key";
  if (existsSync(file)) {
    const k = readFileSync(file, "utf8").trim().split("\n")[0]?.trim() ?? "";
    if (k) return k;
  }
  console.error(
    "ERROR: no API key configured.\n" +
    "  Generate one:  bun run genkey\n" +
    "  Then export VM_API_KEY or VM_API_KEY_FILE and restart.",
  );
  process.exit(1);
}
export const API_KEY: string = loadApiKey();
export const API_KEY_SOURCE = (process.env.VM_API_KEY ?? "").trim() ? "env" : "file";
console.error(`[auth] API key loaded (${API_KEY_SOURCE}, ${API_KEY.length} chars)`);
if (API_KEY.length < 32) {
  console.error("ERROR: VM_API_KEY too short (min 32 characters).");
  process.exit(1);
}
export const API_KEY_HASH = createHash("sha256").update(API_KEY).digest();
export const extraKeys: Array<{ role: Role; hash: Buffer }> = [];
export function loadExtraKeys(): void {
  extraKeys.length = 0;
  if (!API_KEYS_FILE || !existsSync(API_KEYS_FILE)) return;
  for (const line of readFileSync(API_KEYS_FILE, "utf8").split("\n")) {
    const m = line.trim().match(/^(admin|reader)\s*:\s*(\S+)\s*$/);
    if (m && m[2].length >= 32) extraKeys.push({ role: m[1] as Role, hash: createHash("sha256").update(m[2]).digest() });
  }
}
loadExtraKeys();

export function bearerOf(req: Request): string | null {
  const m = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(\S+)$/i);
  return m ? m[1] : null;
}

export const totpSecret =
  TOTP_FILE && existsSync(TOTP_FILE) ? (readFileSync(TOTP_FILE, "utf8").trim().split("\n")[0]?.trim() ?? "") : "";
export const TOTP_ON = totpSecret.length >= 16;