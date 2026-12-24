// Local server: the site and the API on one origin. node server/serve.mjs  (PORT, SOLANA_RPC)
import http from "node:http";
import { readFileSync, existsSync, statSync } from "node:fs";
import { join, extname, normalize, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.mjs";
import { createLayer, operatorKeys, diskStore, fakeSolana, solanaNode } from "./layer.mjs";
import { randomBytes } from "node:crypto";
import * as L from "../core/layer.mjs";
import { createPad, padSeeds } from "./pad.mjs";
import { createPadApi, PAD_MAX_BODY, PAD_PATHS } from "./pad-api.mjs";
import { memoryDocs, diskDocs } from "./pad-store.mjs";
import { fakePadChain, fakeAddressOf } from "./pad-fake.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "site");
const links = JSON.parse(readFileSync(join(root, "links.json"), "utf8"));
const port = Number((process.argv.find((a) => a.startsWith("--port=")) || "").slice(7) || process.env.PORT || 8815);
// The layer. --layer-dev: a throwaway key and a stand-in for Solana, nothing leaves the machine.
// ZCC_OPERATOR_KEY (64 hex characters): the real operator, against Solana itself.
const here = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
let layer = null, pad = null;
const devSecret = randomBytes(32), site = "http://localhost:" + port;
if (process.argv.includes("--layer-dev")) layer = createLayer({ store: diskStore(join(here, "layer-dev-" + Date.now())), solana: fakeSolana(), keys: operatorKeys(devSecret), mode: "dev", token: { mint: links.ca || "So11111111111111111111111111111111111111112", symbol: links.ticker || "TOKEN", decimals: links.decimals ?? 6 } });
else if (process.env.ZCC_OPERATOR_KEY) layer = createLayer({ store: diskStore(join(here, "layer")), solana: solanaNode(process.env.SOLANA_RPC || undefined), keys: operatorKeys(process.env.ZCC_OPERATOR_KEY), token: links.ca ? { mint: links.ca, symbol: links.ticker, decimals: links.decimals ?? 6 } : null });
// The launchpad. With --layer-dev: a stand-in for Raydium, wallets that are rich from the start, and a clock every few seconds.
// With the real operator key: Raydium LaunchLab itself.
if (layer && layer.mode === "dev") {
  const chain = fakePadChain({ rich: true, onVault: (words, lamports) => { const m = L.readEnterMemo(words); layer.solana.enter(layer.vault, m.to, lamports, m.hint); } });
  pad = createPad({ store: memoryDocs(), chain, layer, seeds: padSeeds(devSecret), site, addressOf: fakeAddressOf, official: links.ca ? { mint: links.ca, symbol: links.ticker } : null });
  let busy = false;
  setInterval(async () => { if (busy) return; busy = true; try { await pad.tick(); await layer.tick(); } catch (e) { console.error("clock:", e.message); } busy = false; }, 3000);
} else if (layer) {
  const { padChain, addressOf } = await import("./pad-chain.mjs");
  const { NODES } = await import("./app.mjs");
  pad = createPad({ store: diskDocs(join(here, "pad")), chain: padChain({ urls: [process.env.SOLANA_RPC, ...NODES].filter(Boolean) }), layer, seeds: padSeeds(process.env.ZCC_OPERATOR_KEY), site: process.env.ZCC_SITE || site, addressOf, official: links.ca ? { mint: links.ca, symbol: links.ticker } : null });
}
const padApi = createPadApi({ pad, tickSecret: process.env.ZCC_TICK_SECRET || "", afterTick: layer && layer.mode === "dev" ? () => layer.tick() : null });
const app = createApp({ rpcUrl: process.env.SOLANA_RPC || undefined, site, links, layer, pad, padPaths: PAD_PATHS, tickSecret: process.env.ZCC_TICK_SECRET || "" });
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".txt": "text/plain; charset=utf-8", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let body;
  if (req.method === "POST") {
    const chunks = []; let size = 0;
    const most = url.pathname === "/api/pad/coins" ? PAD_MAX_BODY : 16_000;
    for await (const c of req) { size += c.length; if (size > most) { res.writeHead(413, { "content-type": "application/json; charset=utf-8" }).end('{"error":{"code":"too-large","message":"The request is too large."}}'); return; } chunks.push(c); }
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { body = null; }
  }
  const asked = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body, ip: req.socket.remoteAddress || "local", auth: req.headers.authorization || "" };
  const out = (await padApi(asked)) || (await app(asked));
  if (out) { res.writeHead(out.status, out.headers).end(req.method === "HEAD" ? "" : out.body); return; }
  let file = normalize(join(root, decodeURIComponent(url.pathname)));
  if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, "index.html");
  if (!existsSync(file) && existsSync(file + ".html")) file += ".html";
  if (!existsSync(file)) { res.writeHead(404, { "content-type": "text/plain" }).end("Not found"); return; }
  res.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] || "application/octet-stream", "cache-control": "no-store" }).end(readFileSync(file));
}).listen(port, () => console.log("Zcash Classic · http://localhost:" + port + (layer ? " · layer " + layer.mode + " · vault " + layer.vault : "") + (pad ? " · launchpad treasury " + pad.treasury : "")));
