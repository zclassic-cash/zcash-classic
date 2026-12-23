// Packs the engine into one file for the page: site/assets/engine.js
import { build } from "esbuild";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
await build({ entryPoints: [join(root, "core", "browser.mjs")], bundle: true, format: "esm", minify: true, target: "es2022", outfile: join(root, "site", "assets", "engine.js"), legalComments: "none" });
console.log("ok site/assets/engine.js");
