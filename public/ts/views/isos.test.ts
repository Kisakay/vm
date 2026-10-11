// Non-regression: "Done" toasts only fire once per job.
// (Before: `seen` flag set on JSON objects re-created on each poll →
// spam every 2 s as long as the ISOs view stayed open.)
import { freshDownloads } from "./isos.js";
import type { IsoDownload } from "../types.js";

let fails = 0;
const eq = (got: unknown, want: unknown, label: string) => {
  const c = JSON.stringify(got) === JSON.stringify(want);
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};

const dl = (over: Partial<IsoDownload> = {}): IsoDownload => ({
  id: "a",
  name: "a.iso",
  url: "",
  received: 0,
  total: 0,
  started: 0,
  done: false,
  ok: false,
  error: "",
  ...over,
});

const notified = new Set<string>();
eq(freshDownloads([dl(), dl({ id: "b", done: true })], notified), [], "in-progress/failed ignored");
eq(freshDownloads([dl({ done: true, ok: true })], notified).length, 1, "1st poll: notified");
eq(freshDownloads([dl({ done: true, ok: true })], notified).length, 0, "2nd poll (fresh objects): silence");
eq(
  freshDownloads([dl({ done: true, ok: true }), dl({ id: "c", done: true, ok: true })], notified).map((d) => d.id),
  ["c"],
  "only the new job is notified"
);
eq(freshDownloads([], notified).length, 0, "empty list: nothing");
eq(notified.size, 0, "Set purged of vanished jobs");

if (fails) {
  throw new Error(fails + " failure(s)");
}
console.log("isos notifs OK");
