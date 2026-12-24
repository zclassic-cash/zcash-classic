// The hosted function. The public address is written in by the deploy script, never taken from the request.
import { get, put } from "@vercel/blob";
import { createApp, NODES } from "./app.mjs";
import { createLayer, operatorKeys, solanaNode } from "./layer.mjs";
import { blobStore } from "./store-blob.mjs";
import { createPad, padSeeds } from "./pad.mjs";
import { createPadApi, PAD_MAX_BODY, PAD_PATHS } from "./pad-api.mjs";
import { blobDocs } from "./pad-store.mjs";
import { padChain, addressOf } from "./pad-chain.mjs";

const LINKS = __LINKS__;
const SITE = "__SITE__";
// The layer opens only where an operator key and a block store are both set. Its token is the one named in the site's links. Without them the site runs without a layer.
// The launchpad lives where the layer lives: its coin wallets and coin vaults come from the same operator secret, its records go in the same store.
let layer = null, pad = null;
if (process.env.ZCC_OPERATOR_KEY && process.env.BLOB_READ_WRITE_TOKEN) {
  const nodes = [process.env.SOLANA_RPC, ...NODES].filter(Boolean);
  layer = createLayer({ store: blobStore({ get, put }), solana: solanaNode(nodes), keys: operatorKeys(process.env.ZCC_OPERATOR_KEY), token: LINKS.ca ? { mint: LINKS.ca, symbol: LINKS.ticker, decimals: LINKS.decimals ?? 6 } : null });
  pad = createPad({ store: blobDocs({ get, put }), chain: padChain({ urls: nodes }), layer, seeds: padSeeds(process.env.ZCC_OPERATOR_KEY), site: SITE, addressOf, official: LINKS.ca ? { mint: LINKS.ca, symbol: LINKS.ticker } : null });
}
const padApi = createPadApi({ pad, tickSecret: process.env.CRON_SECRET || "" });
const app = createApp({ rpcUrl: process.env.SOLANA_RPC || undefined, site: SITE, links: LINKS, layer, pad, padPaths: PAD_PATHS, tickSecret: process.env.CRON_SECRET || "" });
const MAX_BODY = 16_000;
const answer = (res, status, code, message) => { res.statusCode = status; res.setHeader("content-type", "application/json; charset=utf-8"); res.setHeader("cache-control", "no-store"); res.end(JSON.stringify({ error: { code, message } })); };

export default async function handler(req, res) {
  try {
    const url = new URL(req.url, "http://x");
    const sub = url.searchParams.get("__path");
    url.searchParams.delete("__path");
    const path = sub !== null ? "/api/" + sub : url.pathname, most = path === "/api/pad/coins" ? PAD_MAX_BODY : MAX_BODY;
    if (Number(req.headers["content-length"] || 0) > most) return answer(res, 413, "too-large", "The request is too large.");
    let body;
    if (req.method === "POST") {
      // Reading req.body throws when the JSON is broken: that is a bad request, not a crash.
      try { body = req.body; } catch { body = null; }
      if (Buffer.isBuffer(body)) body = body.toString("utf8");
      if (typeof body === "string") { if (body.length > most) return answer(res, 413, "too-large", "The request is too large."); try { body = JSON.parse(body); } catch { body = null; } }
      if (body === undefined) body = null;
    }
    const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
    const asked = { method: req.method, path, query: Object.fromEntries(url.searchParams), body, ip, auth: String(req.headers.authorization || "") };
    const out = (await padApi(asked)) || (await app(asked));
    if (!out) return answer(res, 404, "not-found", "No such route. The list is in /api/health.");
    res.statusCode = out.status;
    for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
    res.end(req.method === "HEAD" ? "" : out.body);
  } catch {
    answer(res, 500, "internal", "Something went wrong on our side.");
  }
}
