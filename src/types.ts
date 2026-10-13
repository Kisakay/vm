// types: Shared backend types.
import type { ClientInfo, ScheduleEntry } from "../lib.js";

export type Role = "admin" | "reader" | "user";

export interface HV {
  id: string;
  name: string;
  uri: string;
  ssh: string;
  pool: string;
  remote: boolean;
}

/** Persisted session row (memory + sqlite, indexed by fingerprint). */
export interface SessRec {
  role: Role;
  userId?: string;
  email?: string;
  expires: number;
  createdAt: number;
  ip: string;
  client: ClientInfo;
  label?: string;
}

/** Context of an API route (destructured at the top of each handler). */
export interface RouteCtx {
  req: Request;
  url: URL;
  p: string;
  role: Role;
  // Decoded session (null for the API key); deliberate `any` (variable shape).
  me: any;
  isUserSession: boolean;
  hv: HV;
  /** Audit prefix "hv/" (empty in single-node). */
  T: string;
}

export type { ClientInfo, ScheduleEntry };
