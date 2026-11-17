/**
 * KisaVM panel entry module (`/js/app.js`, compiled from TypeScript by
 * server/build.rs - no bundler). Everything is mounted by the shell into
 * #app.
 */
import "./store.js";
import { boot } from "./shell/boot.js";

const root = document.getElementById("app");
if (root) {
  boot(root).catch((e: unknown) => {
    console.error(e);
    root.textContent = "KisaVM: " + (e instanceof Error ? e.message : String(e));
  });
}
