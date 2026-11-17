/**
 * Pure container helpers for #/ct/:name and the create wizard: size
 * parsing for the limits editor, the PUT /limits body (only what changed,
 * disk grow only), image catalogue capabilities. No DOM, no i18n → tested
 * in ct-model.test.ts.
 */
import type { Container, CtImage } from "../../core/types.js";

/**
 * Size typed in a form ("2G", "512M", "10 GiB", "1,5g", "2048" = MiB) → MiB.
 * `defUnit` is the unit of a bare number. null when unparsable or ≤ 0.
 */
export function parseSizeMiB(raw: string, defUnit: "m" | "g" = "m"): number | null {
  const m = String(raw ?? "")
    .trim()
    .match(/^(\d+(?:[.,]\d+)?)\s*([kmgt])?(?:i?b|o|io)?$/i);
  if (!m) return null;
  const v = Number(m[1].replace(",", "."));
  const mult: Record<string, number> = { k: 1 / 1024, m: 1, g: 1024, t: 1024 * 1024 };
  const mib = v * mult[(m[2] || defUnit).toLowerCase()];
  return Number.isFinite(mib) && mib >= 1 ? Math.round(mib) : null;
}

/** MiB → API size argument: "2G" for whole GiB, "<n>M" otherwise. */
export function sizeArg(mib: number): string {
  return mib % 1024 === 0 ? mib / 1024 + "G" : Math.round(mib) + "M";
}

/** MiB → editor value ("2G", "512M"); "" for 0 (= unlimited / default). */
export function sizeInput(mib: number): string {
  return mib > 0 ? sizeArg(mib) : "";
}

export interface LimitsInput {
  cpu: string;
  memory: string;
  disk: string;
}

export type LimitsError = "cpu" | "memory" | "disk" | "disk_shrink" | "nothing";
export interface LimitsBody {
  cpu?: number;
  memory?: string;
  disk?: string;
}
export type LimitsResult = { ok: true; body: LimitsBody } | { ok: false; error: LimitsError };

/**
 * `PUT /api/containers/:name/limits` body from the editor, sending only
 * what changed. cpu 1–64; memory / disk parsed as sizes (disk: a bare
 * number is GiB); the disk can only grow. Empty fields are left alone.
 */
export function limitsBody(cur: Pick<Container, "cpu" | "memMiB" | "diskGiB">, inp: LimitsInput): LimitsResult {
  const body: LimitsBody = {};
  const cpuS = inp.cpu.trim();
  if (cpuS !== "") {
    const n = Number(cpuS);
    if (!/^\d+$/.test(cpuS) || n < 1 || n > 64) return { ok: false, error: "cpu" };
    if (n !== cur.cpu) body.cpu = n;
  }
  const memS = inp.memory.trim();
  if (memS !== "") {
    const m = parseSizeMiB(memS);
    if (m === null) return { ok: false, error: "memory" };
    if (m !== cur.memMiB) body.memory = sizeArg(m);
  }
  const diskS = inp.disk.trim();
  if (diskS !== "") {
    const d = parseSizeMiB(diskS, "g");
    if (d === null) return { ok: false, error: "disk" };
    const curMiB = (cur.diskGiB || 0) * 1024;
    if (curMiB > 0 && d < curMiB) return { ok: false, error: "disk_shrink" };
    if (d !== curMiB) body.disk = sizeArg(d);
  }
  if (!Object.keys(body).length) return { ok: false, error: "nothing" };
  return { ok: true, body };
}

/** SSH keys only go into images with a cloud-init variant (unknown = allowed). */
export function imageTakesKeys(img: Pick<CtImage, "cloud"> | null | undefined): boolean {
  return !img || img.cloud !== false;
}

/** Distro slug of a catalogue image (`debian/13` → `debian`). */
export function imageSlug(img: Pick<CtImage, "id" | "os">): string {
  const base = String(img.id || "").split("/")[0].toLowerCase();
  if (base) return base;
  if (typeof img.os === "string") return img.os.toLowerCase();
  return (img.os?.label || "").toLowerCase();
}

/** Usable catalogue entries (an id is required), in server order. */
export function catalogue(raw: unknown): CtImage[] {
  const arr = raw && typeof raw === "object" ? (raw as { images?: unknown }).images : undefined;
  if (!Array.isArray(arr)) return [];
  return arr.filter((i): i is CtImage => !!i && typeof i === "object" && typeof (i as CtImage).id === "string" && !!(i as CtImage).id);
}

/** Used / total in % (0–100), null when either side is unknown. */
export function usePct(used: number | null | undefined, total: number | null | undefined): number | null {
  if (used === null || used === undefined || !(total && total > 0) || !Number.isFinite(used)) return null;
  return Math.min(100, Math.max(0, (used / total) * 100));
}

/** Resolves a container from the inventory by display name or Incus id. */
export function findContainer(list: readonly Container[], key: string): Container | null {
  return list.find((c) => c.name === key) ?? list.find((c) => c.id === key) ?? null;
}

/** Control frame telling the shell's PTY the terminal size (server:
 *  `pty::parse_resize`). The NUL prefix keeps it apart from keystrokes. */
export function resizeFrame(cols: number, rows: number): string {
  const c = Math.max(2, Math.min(500, Math.floor(cols) || 80));
  const r = Math.max(2, Math.min(300, Math.floor(rows) || 24));
  return "\u0000KISAVM:" + JSON.stringify({ resize: [c, r] });
}
