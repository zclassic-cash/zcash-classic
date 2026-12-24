// The launchpad's routes, all under /api/pad. Reads are open to any page; nothing here signs for a visitor.
import { PadRefusal } from "./pad.mjs";

const OPEN = { "access-control-allow-origin": "*" };
const json = (status, body, extra = {}) => ({ status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...OPEN, ...extra }, body: JSON.stringify(body) });
const fail = (status, code, message, extra = {}, more = {}) => json(status, { error: { code, message, ...more } }, extra);
export const PAD_LIMITS = { read: 180, build: 40, create: 8, send: 40 }; // per caller and per minute
export const PAD_MAX_BODY = 330_000; // a launch carries its picture
export const PAD_ROUTES = {
  "GET /api/pad": "what the launchpad is, its terms, its treasury and platform on Solana",
  "GET /api/pad/coins": "every coin launched here, with its price, its curve and its vault",
  "GET /api/pad/coin?id=": "one coin, by id or by Solana address, with its burns and its sweeps",
  "GET /api/pad/holding?id=&owner=": "what a wallet holds of a coin, and its SOL",
  "GET /api/pad/quote?id=&side=&amount=": "what a buy (lamports) or a sell (smallest units) gives on the curve",
  "GET /api/pad/burn/quote?id=&amount=": "what the vault pays for a burn now",
  "GET /api/pad/meta/<id>.json": "the coin's metadata, as written in its Solana metadata account",
  "GET /api/pad/image/<id>": "the coin's picture",
  "POST /api/pad/coins": "prepare a launch: returns one transaction, signed by the coin's own key, for the launcher's wallet to sign",
  "POST /api/pad/launch/build": "the same transaction again, with a fresh blockhash",
  "POST /api/pad/launch/sent": "say the launch was sent; the coin is listed once Solana shows its curve",
  "POST /api/pad/trade/build": "an unsigned buy or sell on the curve, rehearsed on Solana first",
  "POST /api/pad/burn/build": "an unsigned burn with the memo naming who gets paid inside the layer",
  "POST /api/pad/burn/sent": "say a burn was sent; the vault pays once Solana made it final",
  "POST /api/pad/send": "relay a transaction its owner already signed",
};

// The same list, by path, for the site's OpenAPI description and its health answer.
export const PAD_PATHS = {};
for (const [route, summary] of Object.entries(PAD_ROUTES)) {
  const [method, rest] = route.split(" "), path = rest.split("?")[0].replace("<id>", "{id}");
  const parameters = [...(rest.split("?")[1] || "").matchAll(/(\w+)=/g)].map((m) => ({ name: m[1], in: "query", schema: { type: "string" } }));
  (PAD_PATHS[path] ||= {})[method.toLowerCase()] = { summary, ...(parameters.length ? { parameters } : {}), responses: { 200: { description: "JSON" } } };
}

export function createPadApi({ pad, tickSecret = "", now = () => Date.now(), afterTick = null }) {
  const hits = new Map();
  function limited(ip, bucket) {
    const t = now(), key = bucket + ":" + ip, list = (hits.get(key) || []).filter((at) => t - at < 60_000);
    if (list.length >= PAD_LIMITS[bucket]) { hits.set(key, list); return true; }
    list.push(t); hits.set(key, list);
    if (hits.size > 5000) hits.clear();
    return false;
  }
  const slow = () => fail(429, "slow-down", "Too many requests. Try again in a minute.", { "retry-after": "30" });
  const POSTS = { "/api/pad/coins": "create", "/api/pad/launch/build": "build", "/api/pad/launch/sent": "send", "/api/pad/trade/build": "build", "/api/pad/burn/build": "build", "/api/pad/burn/sent": "send", "/api/pad/send": "send" };
  const GETS = ["/api/pad", "/api/pad/coins", "/api/pad/coin", "/api/pad/holding", "/api/pad/quote", "/api/pad/burn/quote"];

  return async function padApi({ method, path, query = {}, body, ip = "local", auth = "" }) {
    if (path !== "/api/pad" && !path.startsWith("/api/pad/")) return null;
    if (!pad) return fail(404, "not-found", "No such route. The list is in /api/health.");
    if (method === "OPTIONS") return { status: 204, headers: { ...OPEN, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" }, body: "" };
    try {
      if (path === "/api/pad/tick") {
        if (tickSecret && auth !== "Bearer " + tickSecret) return fail(401, "not-yours", "This route belongs to the operator's clock.");
        const report = await pad.tick();
        if (afterTick) await afterTick().catch(() => {});
        return json(200, report);
      }
      const meta = /^\/api\/pad\/meta\/([0-9a-f]{12})\.json$/.exec(path), picture = /^\/api\/pad\/image\/([0-9a-f]{12})$/.exec(path);
      const reading = method === "GET" || method === "HEAD";
      if (meta || picture) {
        if (!reading) return fail(405, "bad-method", "This route is read with GET.", { allow: "GET, HEAD" });
        if (limited(ip, "read")) return slow();
        if (meta) { const m = await pad.meta(meta[1]); return m ? json(200, m, { "cache-control": "public, max-age=300, s-maxage=300" }) : fail(404, "no-coin", "No such coin."); }
        const img = await pad.image(picture[1]);
        return img ? { status: 200, headers: { "content-type": img.type, "cache-control": "public, max-age=31536000, s-maxage=31536000, immutable", ...OPEN, "x-content-type-options": "nosniff" }, body: Buffer.from(img.data, "base64") } : fail(404, "no-picture", "This coin has no picture.");
      }
      const takes = Object.hasOwn(POSTS, path), reads = GETS.includes(path);
      if ((takes || reads) && !(takes && method === "POST") && !(reads && reading)) return fail(405, "bad-method", takes && reads ? "This route is read with GET and written with POST." : takes ? "This route takes a POST." : "This route is read with GET.", { allow: [reads ? "GET, HEAD" : "", takes ? "POST" : ""].filter(Boolean).join(", ") });
      if (reads && reading) {
        if (limited(ip, "read")) return slow();
        if (path === "/api/pad") return json(200, { ...(await pad.status()), routes: PAD_ROUTES });
        if ((await pad.mode()) === "closed") return fail(404, "not-found", "No such route.");
        if (path === "/api/pad/coins") { const [coins, official] = await Promise.all([pad.list(), pad.officialToken()]); return json(200, { coins, ...(official ? { official } : {}) }); }
        if (path === "/api/pad/holding") return json(200, await pad.holding({ coin: query.id || query.mint, owner: query.owner }));
        if (path === "/api/pad/coin") return json(200, await pad.detail(query.id || query.mint));
        if (path === "/api/pad/quote") return json(200, await pad.quote({ coin: query.id || query.mint, side: query.side, amount: query.amount }));
        return json(200, await pad.burnQuote({ coin: query.id || query.mint, amount: query.amount }));
      }
      if (takes) {
        if (limited(ip, POSTS[path])) return slow();
        if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "bad-json", "A JSON object is expected.");
        if (path === "/api/pad/coins") return json(200, await pad.create(body));
        if (path === "/api/pad/launch/build") return json(200, await pad.rebuild(String(body.id || "")));
        if (path === "/api/pad/launch/sent") return json(200, await pad.launched(String(body.id || ""), body.signature));
        if (path === "/api/pad/trade/build") return json(200, await pad.trade({ coin: body.id || body.mint, owner: body.owner, side: body.side, amount: body.amount, slippageBps: body.slippageBps }));
        if (path === "/api/pad/burn/build") return json(200, await pad.burn({ coin: body.id || body.mint, owner: body.owner, amount: body.amount, to: body.to, hint: body.hint }));
        if (path === "/api/pad/burn/sent") return json(200, await pad.burned({ coin: body.id || body.mint, signature: body.signature }));
        return json(200, await pad.relay(body.transaction));
      }
      return fail(404, "not-found", "No such route. The list is in /api/pad.");
    } catch (e) {
      if (e instanceof PadRefusal) return fail(e.status, e.code, e.message, {}, e.extra);
      if (e && typeof e.code === "string" && /^[a-z-]+$/.test(e.code)) return fail(e.code === "solana-away" ? 502 : e.code === "refused" ? 409 : 400, e.code, e.message);
      return fail(502, "solana-away", "Solana did not answer. Try again in a moment.");
    }
  };
}
