// Sets up the layer's operator for the hosted site. It never prints a secret.
//   node scripts/open-layer.mjs            creates what is missing, changes nothing that exists
//   node scripts/open-layer.mjs --again    sets the same values again (after the hosted project was recreated)
// What it does: makes the operator secret (once: a second one would point at another vault, and the first vault's
// SOL would be stranded), stores it in data/ (never published), sets it on the hosted project, makes the private
// block store if the project has none, and prints the two public addresses.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { operatorKeys } from "../server/layer.mjs";
import { chainOf } from "../core/layer.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hosted = join(root, "..", "..", "online", "zcash-classic");
const again = process.argv.includes("--again");
if (!existsSync(join(hosted, ".vercel"))) { console.error("The hosted folder is not linked yet: deploy the site once first."); process.exit(1); }
const vercel = (args, input) => spawnSync("npx vercel " + args, { cwd: hosted, input, encoding: "utf8", shell: true });
const said = (r) => (r.stdout || "") + (r.stderr || "");

// A secret is made once and then only read back.
function secret(file, bytes) {
  const path = join(root, "data", file);
  if (existsSync(path)) return { value: readFileSync(path, "utf8").trim(), fresh: false };
  const value = randomBytes(bytes).toString("hex");
  writeFileSync(path, value + "\n", { mode: 0o600 });
  return { value, fresh: true };
}
const key = secret("operator-key.txt", 32), clock = secret("cron-secret.txt", 24);
const keys = operatorKeys(key.value);
writeFileSync(join(root, "data", "operator.json"), JSON.stringify({ vault: keys.vault.address, anchor: keys.anchor.address, chain: chainOf(keys.vault.address) }, null, 2) + "\n");

const listed = said(vercel("env ls production"));
if (!/BLOB_READ_WRITE_TOKEN/.test(listed)) {
  const made = vercel("blob create-store zcash-classic-layer --access private --yes --environment production");
  console.log(made.status === 0 ? "block store   created (private) and linked" : "block store   NOT created: " + said(made).trim().split("\n").slice(-2).join(" "));
} else console.log("block store   already linked");
for (const [name, s] of [["ZCC_OPERATOR_KEY", key], ["CRON_SECRET", clock]]) {
  if (new RegExp(name).test(listed) && !again) { console.log(name.padEnd(13) + " already set"); continue; }
  const r = vercel("env add " + name + " production --sensitive --force --yes", s.value);
  console.log(name.padEnd(13) + (r.status === 0 ? " set (sensitive, production)" : " NOT set: " + said(r).trim().split("\n").slice(-2).join(" ").split(s.value).join("***")));
}
console.log("\nvault         " + keys.vault.address + "   holds the SOL that is inside the layer");
console.log("anchor payer  " + keys.anchor.address + "   pays the Solana fee of each block hash");
console.log("\nNext: deploy again, then send a little SOL to both addresses (see the README).");
