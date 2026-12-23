// The hosted function. The public address is written in by the deploy script, never taken from the request.
import { get, put } from "@vercel/blob";
import { createApp, NODES } from "./app.mjs";
import { createLayer, operatorKeys, solanaNode } from "./layer.mjs";
import { blobStore } from "./store-blob.mjs";

const LINKS = __LINKS__;
// The layer opens only where an operator key and a block store are both set. Its token is the one named in the site's links. Without them the site runs without a layer.
let layer = null;
if (process.env.ZCC_OPERATOR_KEY && process.env.BLOB_READ_WRITE_TOKEN) {
  const nodes = [process.env.SOLANA_RPC, ...NODES].filter(Boolean);
  layer = createLayer({ store: blobStore({ get, put }), solana: solanaNode(nodes), keys: operatorKeys(process.env.ZCC_OPERATOR_KEY), token: LINKS.ca ? { mint: LINKS.ca, symbol: LINKS.ticker, decimals: LINKS.decimals ?? 6 } : null });
}
const app = createApp({ rpcUrl: process.env.SOLANA_RPC || undefined, site: "__SITE__", links: LINKS, layer, tickSecret: process.env.CRON_SECRET || "" });
const MAX_BODY = 16_000;
const answer = (res, status, code, message) => { res.statusCode = status; res.setHeader("content-type", "application/json; charset=utf-8"); res.setHeader("cache-control", "no-store"); res.end(JSON.stringify({ error: { code, message } })); };

export default async function handler(req, res) {
  try {
    const url = new URL(req.url, "http://x");
    const sub = url.searchParams.get("__path");
    url.searchParams.delete("__path");
    if (Number(req.headers["content-length"] || 0) > MAX_BODY) return answer(res, 413, "too-large", "The request is too large.");
    let body;
    if (req.method === "POST") {
      // Reading req.body throws when the JSON is broken: that is a bad request, not a crash.
      try { body = req.body; } catch { body = null; }
      if (Buffer.isBuffer(body)) body = body.toString("utf8");
      if (typeof body === "string") { if (body.length > MAX_BODY) return answer(res, 413, "too-large", "The request is too large."); try { body = JSON.parse(body); } catch { body = null; } }
      if (body === undefined) body = null;
    }
    const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "unknown";
    const out = await app({ method: req.method, path: sub !== null ? "/api/" + sub : url.pathname, query: Object.fromEntries(url.searchParams), body, ip, auth: String(req.headers.authorization || "") });
    if (!out) return answer(res, 404, "not-found", "No such route. The list is in /api/health.");
    res.statusCode = out.status;
    for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
    res.end(req.method === "HEAD" ? "" : out.body);
  } catch {
    answer(res, 500, "internal", "Something went wrong on our side.");
  }
}
