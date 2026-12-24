// The server holds no user key and no user data. With a layer it holds one key, the operator's, which controls the vault. What it does:
//   /api/health    what this is, the constants a client needs, and the latest Solana slot it has read
//   /api/feed      the registry's payment memos, read from Solana and cached for a few seconds
//   /api/payment   one transaction, read from Solana and checked: is it a payment made with this protocol?
//   /api/address   reads an address or a viewing key and says what is inside
//   /api/rpc       a narrow relay to a Solana node (a short list of methods, one call at a time)
//   /api/openapi.json
// It talks to more than one Solana node: when one is busy or silent, the next one is asked.
import { REGISTRY_ADDRESS, MEMO_PREFIX, NOTE_MAX, HRP, VIEW_HRP, VERSION, memosIn, decodeAddress, decodeViewKey, base58 } from "../core/stealth.mjs";
import { RENT_FLOOR, FEE } from "../core/tx.mjs";
import * as Q from "../core/quantum.mjs";
import { createRpc, METHODS, MAX_BATCH, RPC_VERSION } from "./rpc.mjs";

export const PRODUCT = "Zcash Classic";
export const NODES = ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"];
const ALLOWED = ["getLatestBlockhash", "getBalance", "getMultipleAccounts", "getSignatureStatuses", "sendTransaction", "simulateTransaction", "getSlot"];
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,90}$/;
const LIMITS = { rpc: 90, send: 20, feed: 40, payment: 30, address: 120, blocks: 120, entries: 60, lrpc: 120 };
const ROUTES = {
  "/api/health": ["GET"], "/api/feed": ["GET"], "/api/payment": ["GET"], "/api/address": ["GET"], "/api/openapi.json": ["GET"], "/api/rpc": ["POST"],
  "/api/layer": ["GET"], "/api/layer/blocks": ["GET"], "/api/layer/entries": ["POST"], "/api/layer/rpc": ["GET", "POST"], "/api/layer/tick": ["GET", "POST"], "/api/layer/dev/enter": ["POST"],
};
const OPEN = { "access-control-allow-origin": "*" };
const json = (status, body, extra = {}) => ({ status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra }, body: JSON.stringify(body) });
const fail = (status, code, message, extra = {}) => json(status, { error: { code, message } }, extra);
const sol = (lamports) => { const n = BigInt(lamports), whole = n / 1_000_000_000n, rest = (n % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, ""); return whole + (rest ? "." + rest : ""); };
class NodeError extends Error { constructor(message, status) { super(message); this.status = status; } }

export function createApp({ rpcUrl, rpcUrls, network = "mainnet-beta", site = "", links = {}, fetchImpl = fetch, layer = null, pad = null, padPaths = {}, tickSecret = "", now = () => Date.now(), timeoutMs = 9000 } = {}) {
  const nodes = (rpcUrls && rpcUrls.length ? rpcUrls : rpcUrl ? [rpcUrl, ...NODES.filter((n) => n !== rpcUrl)] : NODES).slice(0, 4);
  let id = 0, preferred = 0;
  const hits = new Map();
  const cache = new Map();
  let lastSlot = null;

  function limited(ip, bucket) {
    const t = now(), key = bucket + ":" + ip, perMinute = LIMITS[bucket];
    const list = (hits.get(key) || []).filter((at) => t - at < 60_000);
    if (list.length >= perMinute) { hits.set(key, list); return true; }
    list.push(t); hits.set(key, list);
    if (hits.size > 5000) hits.clear();
    return false;
  }
  const slow = () => fail(429, "slow-down", "Too many requests. Try again in a minute.", { "retry-after": "30" });

  // One call, asked of each node in turn until one gives a real answer.
  async function node(method, params) {
    let last = new NodeError("No Solana node answered.", 502);
    for (let turn = 0; turn < nodes.length; turn++) {
      const at = (preferred + turn) % nodes.length;
      let r, text;
      try {
        r = await fetchImpl(nodes[at], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs) });
        text = await r.text();
      } catch { last = new NodeError("The Solana node did not answer in time.", 504); continue; }
      let j = null;
      try { j = JSON.parse(text); } catch { /* not JSON: a gateway page */ }
      const refused = j && j.error ? j.error.code : null;
      const busy = r.status === 429 || r.status >= 500 || !j || refused === 429 || refused === -32005 || refused === -32603;
      if (busy) { last = new NodeError(r.status === 429 || refused === 429 ? "The Solana nodes are busy. Try again in a moment." : "The Solana node did not answer (HTTP " + r.status + ").", r.status === 429 || refused === 429 ? 429 : 502); continue; }
      preferred = at;
      return j;
    }
    throw last;
  }
  // Reads that may be a few seconds old: the last good answer is served while the nodes are silent.
  async function remembered(key, freshMs, read) {
    const hit = cache.get(key), t = now();
    if (hit && t - hit.at < freshMs) return hit.value;
    try {
      const value = await read();
      cache.delete(key); cache.set(key, { at: t, value });
      if (cache.size > 300) cache.delete(cache.keys().next().value);
      return value;
    } catch (e) { if (hit) return hit.value; throw e; }
  }

  async function feed(before, limit) {
    return remembered("feed:" + before + ":" + limit, before ? 60_000 : 8_000, async () => {
      const j = await node("getSignaturesForAddress", [REGISTRY_ADDRESS, { limit, commitment: "confirmed", ...(before ? { before } : {}) }]);
      if (j.error) throw new NodeError(j.error.message || "The Solana node refused the request.", 502);
      const rows = j.result || [];
      return {
        registry: REGISTRY_ADDRESS, network,
        payments: rows.filter((r) => !r.err).flatMap((r) => memosIn(r.memo).slice(0, 1).map((memo) => ({ signature: r.signature, slot: r.slot, ...(r.blockTime ? { time: r.blockTime } : {}), memo }))),
        read: rows.length,
        // a cursor only when there is more to read: an answer never carries an empty value
        ...(rows.length === limit ? { next: rows[rows.length - 1].signature } : {}),
        readAt: new Date(now()).toISOString(),
      };
    });
  }
  const slot = () => remembered("slot", 6_000, async () => {
    const j = await node("getSlot", [{ commitment: "confirmed" }]);
    if (!Number.isInteger(j.result)) throw new NodeError("The Solana node gave no slot.", 502);
    lastSlot = { slot: j.result, readAt: new Date(now()).toISOString() };
    return lastSlot;
  });

  // One transaction, read from Solana: is it a payment made with this protocol, and what does everyone see of it?
  async function payment(signature) {
    return remembered("pay:" + signature, 30_000, async () => {
      const j = await node("getTransaction", [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
      if (j.error) throw new NodeError(j.error.message || "The Solana node refused the request.", 502);
      const tx = j.result;
      if (!tx) return { found: false };
      const keys = (tx.transaction?.message?.accountKeys || []).map((k) => (typeof k === "string" ? k : k.pubkey));
      const ixs = tx.transaction?.message?.instructions || [];
      const memo = ixs.filter((i) => i.programId === MEMO_PROGRAM || i.program === "spl-memo").map((i) => (typeof i.parsed === "string" ? i.parsed : "")).flatMap((t) => memosIn(t))[0] || null;
      const moves = ixs.filter((i) => i.programId === SYSTEM_PROGRAM && i.parsed?.type === "transfer").map((i) => i.parsed.info);
      const base = { found: true, signature, slot: tx.slot, time: tx.blockTime ?? null, succeeded: !tx.meta?.err, feeLamports: String(tx.meta?.fee ?? FEE) };
      const reasons = [];
      if (tx.meta?.err) reasons.push("the transaction failed on Solana");
      if (!memo) reasons.push("it carries no memo starting with " + MEMO_PREFIX);
      if (!keys.includes(REGISTRY_ADDRESS)) reasons.push("it does not list the registry address");
      if (moves.length !== 1) reasons.push("it does not hold exactly one SOL transfer");
      if (reasons.length) return { ...base, isPayment: false, why: reasons };
      const move = moves[0];
      return {
        ...base, isPayment: true,
        everyoneSees: { from: move.source, oneTimeAddress: move.destination, lamports: String(move.lamports), sol: sol(move.lamports) },
        nobodySees: ["the recipient's published address", "the recipient's wallet", "the note"],
        memo, registryListed: true,
        explorer: "https://solscan.io/tx/" + signature,
      };
    });
  }

  function address(value) {
    const text = String(value || "").trim();
    if (!text) return fail(400, "bad-address", "Give ?value= an address (" + HRP + "1…) or a viewing key (" + VIEW_HRP + "1…).", OPEN);
    if (text.length > 400) return fail(400, "bad-address", "That is too long to be an address.", OPEN);
    try {
      if (layer && Q.isAddress(text.toLowerCase())) return json(200, { kind: "post-quantum address", valid: true, scheme: Q.SCHEME, standard: Q.STANDARD, where: "inside the layer", note: "The hash of an ML-DSA public key. SOL behind it in the layer moves only with an ML-DSA signature. It is a fixed, public address." }, OPEN);
      if (text.toLowerCase().startsWith(VIEW_HRP + "1")) {
        const k = decodeViewKey(text);
        return json(200, { kind: "viewing key", valid: true, canFindPayments: true, canSpend: false, spendPublicKey: base58.encode(k.S), note: "Whoever holds this key can list the payments of this address. It cannot move them." }, OPEN);
      }
      const a = decodeAddress(text);
      return json(200, { kind: "address", valid: true, version: VERSION, spendPublicKey: base58.encode(a.S), viewPublicKey: base58.encode(a.V), note: "Safe to publish. Neither key is a Solana account: payments land on one-time addresses derived from them." }, OPEN);
    } catch {
      return fail(400, "bad-address", "Not a valid address or viewing key. An address starts with " + HRP + "1 and a viewing key with " + VIEW_HRP + "1, and both carry a checksum.", OPEN);
    }
  }

  function openapi() {
    const ok = (description) => ({ 200: { description } });
    return {
      openapi: "3.0.3",
      info: { title: PRODUCT + " API", version: "1." + VERSION, description: layer
        ? "A layer 2 on Solana for private payments, and direct payments to private addresses. Direct payments are held by nobody. The layer is custodial: its SOL sits in a vault on Solana whose key one operator holds."
        : "Private addresses on Solana. The server holds no key and no funds: it reads Solana, relays signed transactions and answers questions about addresses and payments." },
      servers: [{ url: site || "/" }],
      paths: {
        ...(pad ? padPaths : {}),
        "/api/health": { get: { summary: "What this is, the constants a client needs, and the latest Solana slot read by the server.", responses: ok("JSON") } },
        "/api/feed": { get: { summary: "Payment memos listed at the registry address, newest first.", parameters: [{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 1000 } }, { name: "before", in: "query", description: "A transaction signature: read older entries.", schema: { type: "string" } }], responses: ok("JSON") } },
        "/api/payment": { get: { summary: "Reads one transaction from Solana and says whether it is a payment made with this protocol, and what everyone can see of it.", parameters: [{ name: "signature", in: "query", required: true, schema: { type: "string" } }], responses: { ...ok("JSON"), 404: { description: "Solana does not know this signature." } } } },
        "/api/address": { get: { summary: "Reads an address (" + HRP + "1…) or a viewing key (" + VIEW_HRP + "1…).", parameters: [{ name: "value", in: "query", required: true, schema: { type: "string" } }], responses: { ...ok("JSON"), 400: { description: "Not a valid address." } } } },
        "/api/rpc": { post: { summary: "One JSON-RPC call to Solana. Allowed methods: " + ALLOWED.join(", ") + ".", requestBody: { content: { "application/json": { schema: { type: "object", required: ["method"], properties: { method: { type: "string", enum: ALLOWED }, params: { type: "array", items: {} } } } } } }, responses: { ...ok("JSON-RPC answer"), 403: { description: "A method outside the list." } } } },
        "/api/openapi.json": { get: { summary: "This description.", responses: ok("JSON") } },
        ...(layer ? {
          "/api/layer": { get: { summary: "The layer's head: height, block hash, what is inside, what the vault holds on Solana.", responses: ok("JSON") } },
          "/api/layer/blocks": { get: { summary: "Blocks, oldest first.", parameters: [{ name: "from", in: "query", schema: { type: "integer", minimum: 1 } }, { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200 } }], responses: ok("JSON") } },
          "/api/layer/rpc": { get: { summary: "What the layer's RPC is, and its methods.", responses: ok("JSON") }, post: { summary: "The layer's RPC: JSON-RPC 2.0, one call or a batch of " + MAX_BATCH + ". Methods: " + METHODS.map((m) => m.name).join(", ") + ". Also served at /rpc.", responses: ok("JSON-RPC answer") } },
          "/api/layer/entries": { post: { summary: "One signed entry: pay, exit, lock, tpay or texit (signed by a one-time key), qpay or qexit (signed with ML-DSA-65 by a post-quantum address).", responses: ok("JSON") } },
        } : {}),
      },
    };
  }

  // The layer's RPC shares the readers of the other routes, so both always say the same thing.
  const rpc = layer ? createRpc({
    layer,
    readAddress: (text) => { const r = address(text), j = JSON.parse(r.body); if (r.status !== 200) throw Object.assign(new Error(j.error.message), { rpc: -32602 }); return j; },
    readPayment: (signature) => payment(signature),
  }) : null;
  const rpcAbout = () => ({
    name: PRODUCT + " layer RPC", version: RPC_VERSION, protocol: "JSON-RPC 2.0", url: (site || "") + "/rpc", also: (site || "") + "/api/layer/rpc",
    serves: "the layer's own ledger: the blocks its operator sealed, which anyone can download and replay. It is not a Solana node.",
    key: "none", batch: MAX_BATCH, perMinute: { reads: LIMITS.lrpc, entries: LIMITS.entries },
    example: { jsonrpc: "2.0", id: 1, method: "zcc_getLayer", params: [] },
    methods: METHODS,
  });

  return async function handle({ method, path, query = {}, body, ip = "local", auth = "" }) {
    try {
      if (path === "/rpc" && layer) path = "/api/layer/rpc";
      if (!path.startsWith("/api/") && path !== "/api") return null;
      if (method === "HEAD") method = "GET";
      // A route that does not exist on this server is unknown, whatever the method.
      const hidden = path.startsWith("/api/layer/") && (!layer || (path.includes("/dev/") && layer.mode !== "dev"));
      const known = hidden ? undefined : ROUTES[path];
      if (method === "OPTIONS") return { status: 204, headers: { ...OPEN, "access-control-allow-methods": (known || ["GET"]).join(", ") + ", OPTIONS", "access-control-allow-headers": "content-type", "access-control-max-age": "600", "cache-control": "no-store" }, body: "" };
      if (known && !known.includes(method)) return fail(405, "wrong-method", "This route answers " + known.join(", ") + ".", { allow: known.join(", ") });

      if (path === "/api/health") {
        let solana;
        try { solana = await slot(); } catch { solana = lastSlot; }
        // The launchpad, when there is one: said in the same answer as everything else this site holds.
        const launchpad = pad ? await pad.status().catch(() => null) : null;
        const padOpen = !!launchpad && launchpad.mode !== "closed";
        return json(200, {
          product: PRODUCT,
          summary: layer
            ? "A layer 2 on Solana for private payments: a second ledger whose block hashes are written on Solana. It is custodial: one operator seals the blocks and holds the key of the vault. Inside the layer, SOL behind a post-quantum address (zcq1…) moves only with an ML-DSA-65 signature; Solana, the vault and the operator sign with ed25519." + (layer.token ? " The layer also carries $" + layer.token.symbol + ": it enters from Solana, pays between one-time addresses at no cost, and exits back to Solana." : "") + (padOpen ? " Its launchpad launches coins on Raydium LaunchLab whose creator fees enter the layer, into a vault per coin that holders redeem by burning." : "") + " Payments made directly on Solana need no operator and no custody."
            : "Private addresses on Solana. One address to publish; each payment lands on a one-time Solana address that only the recipient's key can find and spend.",
          network, registry: REGISTRY_ADDRESS,
          ...(solana ? { solana } : {}),
          format: { address: HRP + "1…", viewingKey: VIEW_HRP + "1…", memo: MEMO_PREFIX + "<base64url: ephemeral key, tag, sealed note>", noteBytes: NOTE_MAX },
          protocolFee: 0, asset: "SOL",
          // Who holds what, said plainly. A direct payment is held by nobody; the layer's vault is held by its operator.
          custody: {
            directPayments: "none: a payment sits at a Solana address that only the recipient's key can spend",
            ...(layer ? { layer: "custodial: the vault is an ordinary Solana wallet and one operator holds its key" + (layer.token ? "; it holds the SOL and the $" + layer.token.symbol + " that are inside the layer" : ""), vault: layer.vault, operators: 1 } : {}),
            serverHoldsUserKeys: false, serverHoldsOperatorKey: !!layer,
          },
          smallestPayment: { lamports: String(RENT_FLOOR), sol: sol(RENT_FLOOR), why: "Solana's rent floor for a new account" },
          visibleOnChain: ["sender", "amount", "time", "one-time address"], notVisibleOnChain: ["recipient's address", "recipient's wallet", "note"],
          independent: "Not affiliated with Zcash, Electric Coin Co. or Zclassic.",
          ...(layer ? { layer: { open: true, vault: layer.vault, chain: layer.chain, status: "/api/layer" } } : {}),
          ...(layer ? { rpc: { url: (site || "") + "/rpc", protocol: "JSON-RPC 2.0", key: "none", methods: METHODS.length, serves: "the layer's ledger, not a Solana node" } } : {}),
          // The token's part in the protocol.
          ...(layer && layer.token ? { token: {
            symbol: layer.token.symbol, mint: layer.token.mint, decimals: layer.token.decimals,
            role: "carried by the layer: it enters from Solana, pays between one-time addresses with no fee, and exits back to Solana",
            vaultAccount: layer.token.account, custody: "the vault's token account, in the operator's custody like the vault's SOL", status: "/api/layer",
          } } : {}),
          ...(padOpen ? { launchpad: {
            open: launchpad.open, page: site + "/launchpad", status: "/api/pad", coins: launchpad.coins, inVaults: launchpad.inVaults,
            what: "coins launched on Raydium LaunchLab in one signature; 1% of every trade is the coin's creator fee, and it goes into the layer: four fifths to the coin's vault, one fifth to the launcher's private address; burning the coin pays vault * burned / circulating to a one-time address",
            custody: "custodial: each coin's Solana wallet and its vault inside the layer are derived from the operator's secret",
            treasury: launchpad.treasury, platform: launchpad.platform,
          } } : {}),
          // What is post-quantum, and what is not.
          ...(layer ? { postQuantum: {
            scheme: Q.SCHEME, standard: Q.STANDARD, publicKeyBytes: Q.PUBLIC_KEY_BYTES, signatureBytes: Q.SIGNATURE_BYTES, address: "zcq1…",
            covers: "SOL behind a post-quantum address inside the layer: every entry that moves it carries an ML-DSA signature, checked by the operator and by every replay",
            doesNotCover: ["Solana transactions (ed25519)", "the vault and the operator's keys (ed25519)", "one-time addresses (ed25519)", "privacy: a post-quantum address is public and reused"],
          } } : {}),
          routes: [...Object.keys(ROUTES).filter((r) => (layer ? !r.includes("/dev/") && !r.endsWith("/tick") : !r.startsWith("/api/layer"))), ...(padOpen ? Object.keys(padPaths) : [])],
          relay: { methods: ALLOWED, perMinute: LIMITS.rpc, sendsPerMinute: LIMITS.send },
          docs: site + "/docs", source: site + "/source/", openapi: site + "/api/openapi.json",
          site, links: Object.fromEntries(Object.entries(links).filter(([, v]) => v)), // a link that is not set is left out
        }, OPEN);
      }
      if (path === "/api/openapi.json") return json(200, openapi(), OPEN);
      if (path === "/api/address") {
        if (limited(ip, "address")) return slow();
        return address(query.value ?? query.address);
      }
      if (path === "/api/payment") {
        if (limited(ip, "payment")) return slow();
        const signature = String(query.signature || "");
        if (!SIGNATURE.test(signature)) return fail(400, "bad-signature", "Give ?signature= a Solana transaction signature.", OPEN);
        const p = await payment(signature);
        if (!p.found) return fail(404, "unknown-transaction", "Solana does not know this signature (yet).", OPEN);
        return json(200, p, OPEN);
      }
      if (path === "/api/layer") {
        if (!layer) return json(200, { open: false });
        let s = await layer.status();
        // No clock of its own: a reader wakes the operator when it has been idle for a while.
        // Where a clock calls the tick route, a reader only steps in when that clock has been silent for a while.
        if (now() - s.ticked > (tickSecret ? 150_000 : 20_000)) { await layer.tick().catch(() => {}); s = await layer.status(); }
        return json(200, s);
      }
      if (path.startsWith("/api/layer/")) {
        if (!layer) return fail(404, "layer-closed", "The layer is not open on this server.");
        if (path === "/api/layer/blocks") {
          if (limited(ip, "blocks")) return slow();
          const from = Math.max(1, Number.parseInt(query.from || "1", 10) || 1);
          const limit = Math.min(200, Math.max(1, Number.parseInt(query.limit || "200", 10) || 200));
          return json(200, await layer.blocks(from, limit));
        }
        if (path === "/api/layer/rpc") {
          if (method === "GET") return json(200, rpcAbout(), OPEN);
          const out = await rpc(body, (bucket) => limited(ip, bucket));
          return json(out.status, out.body, out.status === 429 ? { ...OPEN, "retry-after": "30" } : OPEN);
        }
        if (path === "/api/layer/entries") {
          if (limited(ip, "entries")) return slow();
          if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "bad-json", "One entry is expected.");
          try { return json(200, await layer.submit(body)); }
          catch (e) { if (e.code) return fail(400, e.code, e.message); throw e; }
        }
        if (path === "/api/layer/tick") {
          if (tickSecret && auth !== "Bearer " + tickSecret) return fail(401, "not-yours", "This route belongs to the operator's clock.");
          return json(200, await layer.tick());
        }
        if (path === "/api/layer/dev/enter") {
          if (layer.mode !== "dev" || !layer.solana.fake) return fail(404, "not-found", "No such route.");
          if (!body || typeof body.to !== "string" || !/^[1-9]\d{0,15}$/.test(String(body.amount ?? body.lamports))) return fail(400, "bad-json", "to and lamports (or amount, for the token) are expected.");
          let signature;
          try { signature = body.amount !== undefined && layer.token ? layer.solana.enterToken(layer.token.account, body.to, body.amount, body.hint || "") : layer.solana.enter(layer.vault, body.to, body.lamports, body.hint || ""); } catch (e) { return fail(400, e.code || "bad-entry", e.message); }
          await layer.tick();
          return json(200, { signature });
        }
        return fail(404, "not-found", "No such route.");
      }
      if (path === "/api/feed") {
        if (limited(ip, "feed")) return slow();
        const before = typeof query.before === "string" && SIGNATURE.test(query.before) ? query.before : "";
        if (query.before && !before) return fail(400, "bad-cursor", "The cursor is not a transaction signature.", OPEN);
        const asked = query.limit === undefined || query.limit === "" ? 1000 : Number(query.limit);
        if (!Number.isInteger(asked) || asked < 1 || asked > 1000) return fail(400, "bad-limit", "limit is a whole number from 1 to 1000.", OPEN);
        return json(200, await feed(before, asked), OPEN);
      }
      if (path === "/api/rpc") {
        if (body === null || body === undefined) return fail(400, "bad-json", "The body is not JSON. One JSON-RPC call is expected.");
        if (typeof body !== "object" || Array.isArray(body)) return fail(400, "bad-json", "One JSON-RPC call is expected, not a list.");
        if (body.method === undefined) return fail(400, "bad-json", "One JSON-RPC call is expected, with a method and a list of params.");
        if (typeof body.method !== "string" || !ALLOWED.includes(body.method)) return fail(403, "method-not-allowed", "This relay only carries: " + ALLOWED.join(", ") + ".");
        const params = body.params ?? [];
        if (!Array.isArray(params)) return fail(400, "bad-params", "params must be a list.");
        if (JSON.stringify(params).length > 6000) return fail(413, "too-large", "The request is too large.");
        if (body.method === "sendTransaction" || body.method === "simulateTransaction") {
          if (typeof params[0] !== "string" || params[0].length < 80 || params[0].length > 1700 || !/^[A-Za-z0-9+/=_-]+$/.test(params[0])) return fail(400, "bad-transaction", "The first parameter is one signed transaction, in base64 or base58.");
        }
        if (limited(ip, body.method === "sendTransaction" ? "send" : "rpc")) return slow();
        const j = await node(body.method, params);
        return json(200, { jsonrpc: "2.0", id: body.id ?? null, ...(j.error ? { error: j.error } : { result: j.result }) });
      }
      return fail(404, "not-found", "No such route. The list is in /api/health.", OPEN);
    } catch (e) {
      if (e instanceof NodeError) return fail(e.status, e.status === 429 ? "node-busy" : "upstream", e.message, e.status === 429 ? { "retry-after": "5" } : {});
      return fail(500, "internal", "Something went wrong on our side.");
    }
  };
}
