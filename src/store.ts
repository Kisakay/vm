// store.ts - DB access + VM identities.
import { openUsersDb, resolveVmId, getVmDisplay } from "../users.js";
import { USERS_DB } from "./config.js";
import type { Database } from "bun:sqlite";

export let usersDbWarned = false;
export function udb(): Database | null {
  try {
    return openUsersDb(USERS_DB);
  } catch (e: any) {
    if (!usersDbWarned) {
      usersDbWarned = true;
      console.error("[users] database unusable (" + USERS_DB + "): " + (e?.message ?? e) + "; accounts disabled");
    }
    return null;
  }
}

// VM identities: the API/panel/SSH speak display names, libvirt speaks uuid.
// vmIdOf resolves (uuid or display → uuid, fallback = input as-is when DB
// unavailable); vmDisp does the reverse for display (fallback = uuid).
export function vmIdOf(input: string): string {
  try {
    if (udb()) return resolveVmId(input) ?? input;
  } catch {}
  return input;
}
export function vmDisp(id: string): string {
  try {
    if (udb()) return getVmDisplay(id) ?? id;
  } catch {}
  return id;
}
