// Assembles the folder that gets uploaded: online/zcash-classic/. It sends nothing by itself.
//   node scripts/deploy.mjs [https://site]      (the address is remembered in data/site.txt)
import { build } from "esbuild";
import { cpSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, "..", "..", "online", "zcash-classic");
const siteFile = join(root, "data", "site.txt");
const site = (process.argv[2] || (existsSync(siteFile) ? readFileSync(siteFile, "utf8").trim() : "")).replace(/\/+$/, "");
if (!/^https:\/\/[a-z0-9.-]+$/.test(site)) { console.error("Give the public address: node scripts/deploy.mjs https://example.com"); process.exit(1); }
writeFileSync(siteFile, site + "\n");
const links = JSON.parse(readFileSync(join(root, "site", "links.json"), "utf8"));

await import("./bundle.mjs");
for (const d of ["public", "api"]) rmSync(join(out, d), { recursive: true, force: true });
mkdirSync(join(out, "api"), { recursive: true });
cpSync(join(root, "site"), join(out, "public"), { recursive: true });

// Sources, readable by anyone.
const src = join(out, "public", "source");
for (const f of ["core/stealth.mjs", "core/tx.mjs", "core/layer.mjs", "core/quantum.mjs", "server/app.mjs", "server/layer.mjs", "server/rpc.mjs", "server/store-blob.mjs", "server/vercel.mjs", "server/pad.mjs", "server/pad-chain.mjs", "server/pad-api.mjs", "server/pad-store.mjs", "server/pad-fake.mjs", "test/pad.test.mjs", "scripts/check-pad-mainnet.mjs", "test/core.test.mjs", "test/layer.test.mjs", "test/api.test.mjs", "test/store.test.mjs", "test/quantum.test.mjs", "test/rpc.test.mjs", "test/token.test.mjs", "test/fixtures/first-block.json", "scripts/check-mainnet.mjs", "scripts/check-layer-mainnet.mjs", "scripts/check-token-mainnet.mjs", "scripts/check-live.mjs", "scripts/stress-live.mjs"]) { mkdirSync(dirname(join(src, f)), { recursive: true }); writeFileSync(join(src, f + ".txt"), readFileSync(join(root, f))); }

{
  // The layer has its own part in llms.txt once an operator is set up for this site.
  const op = existsSync(join(root, "data", "operator.json")) ? JSON.parse(readFileSync(join(root, "data", "operator.json"), "utf8")) : null;
  const layerPart = op ? [
    "", "## The layer", "",
    "A second ledger over Solana, for payments between one-time addresses with no fee and no minimum.",
    "SOL enters by a Solana transfer to the vault, moves inside by signed entries, and exits back to Solana.",
    "Custody: the vault is an ordinary Solana wallet and one operator holds its key, so SOL inside the layer is in that operator's custody.",
    "The operator seals the blocks. It cannot forge a payment or an exit; nothing on Solana forces it to pay an exit. This is not a rollup with proofs.",
    "Every block is public and anyone can replay them all with the published rules (" + site + "/source/core/layer.mjs.txt).", "",
    ...(links.ca ? ["The token: the layer carries $" + links.ticker + " (" + links.ca + "). It enters by a transfer to the vault's token account, pays between one-time addresses with no fee, and exits to a wallet's token account. Tokens inside are in the operator's custody, like the SOL."] : []),
    "Post-quantum addresses: inside the layer, SOL can sit behind an address (zcq1…) that is the hash of an ML-DSA-65 public key (FIPS 204).",
    "Every entry that moves it carries an ML-DSA signature, checked by the operator and by every replay (" + site + "/source/core/quantum.mjs.txt).",
    "That is all it covers: Solana, the vault and the operator sign with ed25519, the SOL stays in the operator's custody, and a zcq1 address is public.", "",
    "RPC: " + site + "/rpc speaks JSON-RPC 2.0 with no key (GET describes it; method zcc_methods lists the methods).",
    "It reads blocks, balances, the vault, exits and the last block written on Solana, and takes entries signed by their sender. It serves the layer's ledger and is not a Solana node.", "",
    "GET  " + site + "/api/layer                       head, vault, what is inside, what the vault holds, last block hash written on Solana",
    "GET  " + site + "/api/layer/blocks?from=&limit=   blocks with their entries",
    "POST " + site + "/api/layer/entries               one signed pay or exit entry", "",
    "## The launchpad", "",
    site + "/launchpad launches coins on Raydium LaunchLab in one signature. The pool's creator is a Solana wallet made for that coin alone.",
    "Its creator fee, 1% of every trade, is sent into the layer: four fifths stay in the coin's vault (an address of the layer), one fifth is paid to the launcher's private address.",
    "Burning the coin on Solana with the memo zcr:1:<coin id>:<one-time address>:<hint> makes the vault pay vault * burned / circulating to that address, inside the layer.",
    "Custody: each coin's wallet and vault are derived from the operator's secret. A burn is paid by the engine, not by a program.", "",
    "GET  " + site + "/api/pad                         the launchpad, its treasury and platform on Solana, its terms",
    "GET  " + site + "/api/pad/coins                   every coin launched here, with its curve and its vault",
    "GET  " + site + "/api/pad/coin?id=                one coin, with its burns and the fees moved into the layer", "",
    "Vault on Solana: " + op.vault,
    "Address that writes block hashes on Solana: " + op.anchor, "",
  ].join("\n") : "";
  writeFileSync(join(out, "public", "llms.txt"), readFileSync(join(root, "site", "llms.txt"), "utf8").split("%%SITE%%").join(site).replace("\n## Independence", layerPart + (links.ca ? "\n## Token\n\n$" + (links.ticker || "") + " on Solana: " + links.ca + "\n" : "") + "\n## Independence"));
}

// Date every asset address by its content, so a changed file is seen at once.
const stamp = (p) => createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 10);
const pub = join(out, "public");
for (const page of ["index.html", "docs.html", "launchpad.html", "style.css", "pad.css", "app.js", "pad.js"]) {
  let s = readFileSync(join(pub, page), "utf8");
  s = s.replace(/(["'(= ,])((?:\.\/)?(?:assets\/[\w.-]+\.(?:webp|png|jpg|js)|style\.css|pad\.css|app\.js|pad\.js))(?=["') ,])/g, (m, a, f) => existsSync(join(pub, f)) ? a + f + "?v=" + stamp(join(pub, f)) : m);
  if (page.endsWith(".html")) s = s.replace('content="assets/share.jpg', 'content="' + site + "/assets/share.jpg");
  writeFileSync(join(pub, page), s);
}

writeFileSync(join(root, "server", ".vercel-entry.mjs"), readFileSync(join(root, "server", "vercel.mjs"), "utf8").replace('"__SITE__"', JSON.stringify(site)).replace("__LINKS__", JSON.stringify(links)));
await build({ entryPoints: [join(root, "server", ".vercel-entry.mjs")], bundle: true, format: "esm", platform: "node", target: "node20", outfile: join(out, "api", "index.mjs"), legalComments: "none", banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' } });
rmSync(join(root, "server", ".vercel-entry.mjs"));
// The operator's clock: once a minute, and only when an operator has been set up for this site (data/operator.json holds its two public addresses).
const operator = existsSync(join(root, "data", "operator.json")) ? JSON.parse(readFileSync(join(root, "data", "operator.json"), "utf8")) : null;
writeFileSync(join(out, "vercel.json"), JSON.stringify({ ...(operator ? { crons: [{ path: "/api/layer/tick", schedule: "* * * * *" }, { path: "/api/pad/tick", schedule: "* * * * *" }] } : {}), functions: { "api/index.mjs": { maxDuration: 60 } }, cleanUrls: true, rewrites: [{ source: "/rpc", destination: "/api/index?__path=layer/rpc" }, { source: "/api/:path*", destination: "/api/index?__path=:path*" }], headers: [{ source: "/assets/(.*)", headers: [{ key: "cache-control", value: "public, max-age=31536000, immutable" }] }, { source: "/(.*)", headers: [{ key: "x-content-type-options", value: "nosniff" }, { key: "referrer-policy", value: "strict-origin-when-cross-origin" }] }] }, null, 2) + "\n");
writeFileSync(join(out, "package.json"), JSON.stringify({ name: "zcash-classic", private: true, type: "module" }, null, 2) + "\n");

// Refuse to ship a file that names something it must not.
const banned = existsSync(join(root, "data", "never-publish.txt")) ? readFileSync(join(root, "data", "never-publish.txt"), "utf8").split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l && !l.startsWith("#")) : [];
let bad = 0, count = 0;
(function walk(d) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (n === ".vercel" || n === "node_modules") continue;
    if (statSync(p).isDirectory()) { walk(p); continue; }
    count++;
    if (!/\.(html|css|js|mjs|json|txt|md)$/.test(n)) continue;
    const text = readFileSync(p, "utf8").toLowerCase();
    for (const w of banned) if (text.includes(w)) { bad++; console.error("REFUSED:", p, "contains", JSON.stringify(w)); }
  }
})(out);
if (bad) { console.error(bad + " problem(s). Nothing should be uploaded."); process.exit(1); }
console.log("ok", count, "files in", out, "for", site);
