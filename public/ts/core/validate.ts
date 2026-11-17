/**
 * Client-side mirrors of server validation rules (the server decides; these
 * only save a round-trip and give a precise message). Pure, tested.
 */

export type PasswordProblem = "pw_short" | "pw_long" | "pw_case" | "pw_digit";

/** Same policy as the server (`password_policy`): 12–256 chars, both cases, a digit. */
export function passwordProblem(pw: string): PasswordProblem | null {
  const len = [...pw].length;
  if (len < 12) return "pw_short";
  if (len > 256) return "pw_long";
  if (!/\p{Ll}/u.test(pw) || !/\p{Lu}/u.test(pw)) return "pw_case";
  if (!/[0-9]/.test(pw)) return "pw_digit";
  return null;
}

export function validEmail(s: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s.trim());
}

/** Display / snapshot names: `[a-zA-Z0-9._-]{1,63}` (server rule). */
export function validName(n: string): boolean {
  return /^[a-zA-Z0-9._-]{1,63}$/.test(n);
}

/** Linux user name for cloud-init. */
export function validUsername(n: string): boolean {
  return /^[a-z_][a-z0-9_-]{0,31}$/.test(n);
}

/** SSH keys textarea → list (blank lines and `#` comments dropped). */
export function sshKeyLines(raw: string): string[] {
  return String(raw || "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}
