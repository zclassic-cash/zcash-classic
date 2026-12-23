// Puts the token's address on the site (the "CA" box in the top bar), after checking on Solana that it is a token.
//   node scripts/set-ca.mjs <address> [--ticker NAME]   check, then write it in site/links.json
//   node scripts/set-ca.mjs <address> --dry             check only
//   node scripts/set-ca.mjs --clear                     take it off the site
// It changes one file. Publishing is a separate step: scripts/deploy.mjs, then the upload.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NODES } from "../server/app.mjs";

const file = join(dirname(fileURLToPath(import.meta.url)), "..", "site", "links.json");
const links = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(links).replace(/^\{/, "{ ").replace(/\}$/, " }").replace(/","/g, '", "') + "\n");
const args = process.argv.slice(2);
if (args.includes("--clear")) { links.ca = ""; save(); console.log("The token address was taken off site/links.json."); process.exit(0); }
const address = args.find((a) => !a.startsWith("--"));
const ticker = args.includes("--ticker") ? args[args.indexOf("--ticker") + 1] : "";
if (!address || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) { console.error("Give the token address: node scripts/set-ca.mjs <address>"); process.exit(1); }

async function ask(method, params) {
  let last;
  for (const url of [process.env.SOLANA_RPC, ...NODES].filter(Boolean)) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(12000) });
      const j = await r.json();
      if (j.error) { last = new Error(j.error.message); continue; }
      return j.result;
    } catch (e) { last = e; }
  }
  throw last || new Error("Solana did not answer.");
}
const PROGRAMS = { TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA: "Token program", TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb: "Token-2022 program" };
const account = (await ask("getAccountInfo", [address, { encoding: "jsonParsed", commitment: "confirmed" }])).value;
if (!account) { console.error("Solana knows no account at this address. Nothing was written."); process.exit(1); }
const info = account.data && account.data.parsed;
if (!PROGRAMS[account.owner] || !info || info.type !== "mint") { console.error("This address is not a token (it is owned by " + account.owner + "). Nothing was written."); process.exit(1); }
const m = info.info;
const whole = (BigInt(m.supply) / 10n ** BigInt(m.decimals)).toLocaleString("en-US");
console.log("token         " + address);
console.log("program       " + PROGRAMS[account.owner]);
console.log("supply        " + whole + "  (" + m.decimals + " decimals)");
console.log("can mint more " + (m.mintAuthority ? "yes, by " + m.mintAuthority : "no"));
console.log("can freeze    " + (m.freezeAuthority ? "yes, by " + m.freezeAuthority : "no"));
if (args.includes("--dry")) { console.log("\nChecked only. Nothing was written."); process.exit(0); }
links.ca = address;
if (ticker) links.ticker = ticker.replace(/^\$/, "").toUpperCase();
save();
console.log("\nWritten in site/links.json" + (ticker ? " with the ticker " + links.ticker : "") + ". Next: node scripts/deploy.mjs, then the upload.");
