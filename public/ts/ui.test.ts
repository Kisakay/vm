// Skeletons: never raw text, stable structure.
import { skelRows, skelPage, skelCards } from "./ui.js";

let fails = 0;
const eq = (got: unknown, want: unknown, label: string) => {
  const c = JSON.stringify(got) === JSON.stringify(want);
  console.log((c ? "ok  - " : "FAIL- ") + label);
  if (!c) fails++;
};

const rows = skelRows(3, 44);
eq((rows.match(/class="skel"/g) || []).length, 3, "3 barres");
eq(rows.includes("height:44px"), true, "configurable height");
eq(/Loading|…/.test(rows), false, "no loading text");
eq((skelRows(0).match(/class="skel"/g) || []).length, 0, "0 rows = empty");
const page = skelPage();
eq(page.includes('class="card"') && (page.match(/class="skel"/g) || []).length === 4, true, "page: card + title + 3 lines");
eq(skelCards(2).split('class="card"').length - 1, 2, "2 cards");

if (fails) {
  throw new Error(fails + " failure(s)");
}
console.log("ui skel OK");
