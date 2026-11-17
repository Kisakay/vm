/**
 * Streamed ISO upload (`POST /api/isos/upload`, octet-stream + X-Filename).
 *
 * XHR rather than fetch: it reports upload progress. The state lives at
 * module level, not in the view: leaving #/isos does not kill a 5 GB
 * upload, and coming back shows it where it is. Closing the tab while it
 * runs asks the browser's "leave the page?" question.
 */
import { signal } from "../../core/signal.js";
import { withNode } from "../../core/api.js";
import { bearer, node } from "../../store.js";

export type UploadPhase = "idle" | "sending" | "done" | "failed" | "cancelled";

export interface UploadState {
  phase: UploadPhase;
  name: string;
  /** Node the file goes to (fixed when the upload starts). */
  node: string;
  loaded: number;
  total: number;
  started: number;
  /** Server path when done, error text when failed. */
  result: string;
}

const IDLE: UploadState = { phase: "idle", name: "", node: "", loaded: 0, total: 0, started: 0, result: "" };

export const upload = signal<UploadState>(IDLE);

let xhr: XMLHttpRequest | null = null;

const guard = (e: BeforeUnloadEvent) => {
  e.preventDefault();
};

function settle(patch: Partial<UploadState>, onDone?: (s: UploadState) => void): void {
  xhr = null;
  window.removeEventListener("beforeunload", guard);
  const next = { ...upload.peek(), ...patch };
  upload.set(next);
  onDone?.(next);
}

export function uploading(): boolean {
  return upload.peek().phase === "sending";
}

/**
 * Starts sending `file` to the selected node. `onEnd` runs once with the
 * final state (done / failed / cancelled), even if the view is gone.
 */
export function startUpload(file: File, onEnd?: (s: UploadState) => void): void {
  if (xhr) return;
  const target = node.peek();
  const req = new XMLHttpRequest();
  xhr = req;
  upload.set({ phase: "sending", name: file.name, node: target, loaded: 0, total: file.size, started: Date.now(), result: "" });
  window.addEventListener("beforeunload", guard);
  req.open("POST", withNode("/api/isos/upload", target));
  const tok = bearer();
  if (tok) req.setRequestHeader("Authorization", "Bearer " + tok);
  // Raw name: the server does not percent-decode X-Filename, and names are
  // checked beforehand (isoNameProblem: ASCII only, header-safe).
  req.setRequestHeader("X-Filename", file.name);
  req.setRequestHeader("Content-Type", "application/octet-stream");
  req.upload.onprogress = (e) => {
    if (xhr !== req) return;
    upload.set({ ...upload.peek(), loaded: e.loaded, total: e.lengthComputable ? e.total : file.size });
  };
  req.onload = () => {
    type Reply = { ok?: boolean; path?: string; size?: number; error?: string };
    let j: Reply | null;
    try {
      j = JSON.parse(req.responseText) as Reply;
    } catch {
      j = null;
    }
    if (req.status >= 200 && req.status < 300 && j?.ok) settle({ phase: "done", loaded: file.size, result: j.path || file.name }, onEnd);
    else settle({ phase: "failed", result: (j && j.error) || "HTTP " + req.status }, onEnd);
  };
  req.onerror = () => settle({ phase: "failed", result: "" }, onEnd);
  req.onabort = () => settle({ phase: "cancelled" }, onEnd);
  req.send(file);
}

export function cancelUpload(): void {
  xhr?.abort();
}

/** Forget a finished upload (the panel goes back to the drop zone). */
export function clearUpload(): void {
  if (!xhr) upload.set(IDLE);
}
