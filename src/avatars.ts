// avatars.ts: Avatars (paths, validation).

export const AVATAR_DIR = process.env.AVATAR_DIR ?? "/var/lib/vm-manager/avatars";
export const AVATAR_MAX = 512 * 1024;
export function avatarPath(userId: string, ext: string): string {
  if (!/^[0-9a-f]+$/.test(userId)) throw new Error("invalid avatar");
  if (ext !== "png" && ext !== "jpg" && ext !== "webp") throw new Error("invalid avatar");
  return AVATAR_DIR + "/" + userId + "." + ext;
}
export function avatarFileOf(u: { id: string; avatar: string }): string | null {
  const m = /^([0-9a-f]+)\.(png|jpg|webp)$/.exec(u.avatar ?? "");
  if (!m || m[1] !== u.id) return null;
  return AVATAR_DIR + "/" + m[1] + "." + m[2];
}