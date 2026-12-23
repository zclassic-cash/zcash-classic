// Zcash Classic · the layer's RPC. JSON-RPC 2.0 on one route, no key and no account.
//
// It answers from the layer's own ledger: the blocks the operator sealed, which anyone can download and
// replay. It also takes signed entries. It is not a Solana node: for Solana itself, ask a Solana node.
import * as L from "../core/layer.mjs";
import * as Q from "../core/quantum.mjs";
import { base58 } from "@scure/base";

export const RPC_VERSION = "1.0.0";
export const MAX_BATCH = 10;
const ERR = { parse: -32700, request: -32600, method: -32601, params: -32602, internal: -32603, refused: -32000, block: -32001, transaction: -32003, anchor: -32004, slow: -32005, token: -32006 };
class RpcError extends Error {
  constructor(code, message, data) { super(message); this.rpc = code; if (data) this.data = data; }
}
const sol = (lamports) => { const n = BigInt(lamports), whole = n / 1_000_000_000n, rest = (n % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, ""); return whole + (rest ? "." + rest : ""); };

const units = (n, decimals) => { const x = BigInt(n), one = 10n ** BigInt(decimals), frac = (x % one).toString().padStart(decimals, "0").replace(/0+$/, ""); return (x / one).toString() + (frac ? "." + frac : ""); };

// What each method takes and gives. This list is what zcc_methods returns and what the docs are written from.
export const METHODS = [
  { name: "zcc_getLayer", params: [], about: "The layer in one answer: its name on Solana, the vault, the head block, what is inside, who holds the vault." },
  { name: "zcc_chainId", params: [], about: "The layer's name: a hash of the vault address. Every entry is signed for it." },
  { name: "zcc_blockHeight", params: [], about: "The height of the latest sealed block." },
  { name: "zcc_getHead", params: [], about: "Height, hash and time of the latest sealed block." },
  { name: "zcc_getBlock", params: ["height | \"latest\""], about: "One block with its entries." },
  { name: "zcc_getBlocks", params: ["from", "limit (50 at most)"], about: "Blocks from a height, oldest first. Enough to replay the layer." },
  { name: "zcc_getBalance", params: ["address"], about: "What a one-time address or a post-quantum address (zcq1…) holds inside the layer, in SOL and in the layer's token, and its counter." },
  { name: "zcc_getNonce", params: ["address"], about: "The counter an address must sign its next entry with." },
  { name: "zcc_getVault", params: [], about: "The vault on Solana: its address, what it holds, what the layer owes, and whether one covers the other." },
  { name: "zcc_getExits", params: [], about: "Exits sealed in a block and not paid on Solana yet." },
  { name: "zcc_getAnchor", params: [], about: "The latest block whose hash is written on Solana, with the Solana transaction that carries it." },
  { name: "zcc_getToken", params: [], about: "The layer's token: its mint, how much is inside, what the vault's token account holds on Solana, and whether one covers the other." },
  { name: "zcc_getQuantum", params: [], about: "Post-quantum addresses: the signature scheme, its sizes, and how much SOL sits behind them." },
  { name: "zcc_estimateExit", params: ["lamports"], about: "What an exit of that size pays on Solana once the network fee is taken." },
  { name: "zcc_readAddress", params: ["text"], about: "Reads a private address (zcc1…), a viewing key (zccview1…) or a post-quantum address (zcq1…)." },
  { name: "zcc_getPayment", params: ["Solana signature"], about: "Reads one Solana transaction and says whether it is a direct payment made with this protocol." },
  { name: "zcc_sendEntry", params: ["entry"], about: "Takes one signed entry (pay, exit, lock, tpay, texit, qpay, qexit) and seals it in a block. The signature is made by the sender, never here." },
  { name: "zcc_methods", params: [], about: "This list." },
];

export function createRpc({ layer, readAddress, readPayment }) {
  const want = (params, n) => { if (!Array.isArray(params)) throw new RpcError(ERR.params, "params must be a list."); if (params.length > n) throw new RpcError(ERR.params, "This method takes " + n + " parameter" + (n === 1 ? "" : "s") + " at most."); return params; };
  const whole = (v, what) => { if (!Number.isSafeInteger(v) || v < 0) throw new RpcError(ERR.params, what + " must be a whole number."); return v; };
  function holder(state, address) {
    if (typeof address !== "string" || address.length > 200) throw new RpcError(ERR.params, "Give one address.");
    if (Q.isAddress(address)) return { kind: "post-quantum", ...(state.quantum.get(address) || { balance: 0n, nonce: 0 }) };
    if (/^zcc(view)?1/i.test(address)) throw new RpcError(ERR.params, "A private address has no balance anyone can read: only its viewing key finds its payments. Ask for a one-time address or a zcq1 address.");
    let raw = null;
    try { raw = base58.decode(address); } catch { /* not base58 */ }
    if (!raw || raw.length !== 32) throw new RpcError(ERR.params, "Not an address of the layer. A one-time address is 32 bytes in base58; a post-quantum address starts with zcq1.");
    return { kind: "one-time", ...(state.accounts.get(address) || { balance: 0n, nonce: 0 }), tokens: state.token.accounts.get(address) || 0n };
  }
  const run = {
    async zcc_methods() { return METHODS; },
    async zcc_chainId() { return layer.chain; },
    async zcc_getLayer() {
      const s = await layer.status();
      return { chain: s.chain, vault: s.vault, height: s.height, hash: s.hash, ...(s.time ? { time: s.time } : {}), insideLamports: s.inside, inside: sol(s.inside) + " SOL", addresses: s.addresses, custody: s.custody.kind, operators: s.custody.operators, ...(s.anchor ? { writtenOnSolana: s.anchor } : {}) };
    },
    async zcc_blockHeight() { return (await layer.ledger()).head.height; },
    async zcc_getHead() { const { head } = await layer.ledger(); return { height: head.height, hash: head.hash, ...(head.time ? { time: head.time } : {}) }; },
    async zcc_getBlock(params) {
      const [at = "latest"] = want(params, 1), { head } = await layer.ledger();
      const height = at === "latest" ? head.height : whole(at, "The height");
      if (height < 1 || height > head.height) throw new RpcError(ERR.block, "There is no block " + height + ". The latest is " + head.height + ".");
      const block = (await layer.blocks(height, 1)).blocks[0];
      if (!block) throw new RpcError(ERR.internal, "Block " + height + " could not be read just now.");
      return block;
    },
    async zcc_getBlocks(params) {
      const [from = 1, limit = 20] = want(params, 2);
      if (whole(from, "from") < 1) throw new RpcError(ERR.params, "Blocks start at 1.");
      if (whole(limit, "limit") < 1 || limit > 50) throw new RpcError(ERR.params, "limit goes from 1 to 50.");
      return layer.blocks(from, limit);
    },
    async zcc_getBalance(params) {
      const [address] = want(params, 1), { state, head } = await layer.ledger(), a = holder(state, address);
      return { address, kind: a.kind, lamports: a.balance.toString(), sol: sol(a.balance), ...(layer.token && a.kind === "one-time" ? { token: { symbol: layer.token.symbol, units: a.tokens.toString(), amount: units(a.tokens, layer.token.decimals) } } : {}), nonce: a.nonce, atBlock: head.height };
    },
    async zcc_getNonce(params) { const [address] = want(params, 1); return holder((await layer.ledger()).state, address).nonce; },
    async zcc_getVault() {
      const s = await layer.status();
      return { address: s.vault, kind: s.custody.vault, operators: s.custody.operators, ...(s.solvency ? { heldLamports: s.solvency.held, owedLamports: s.solvency.owed, covered: s.solvency.covered } : { owedLamports: (BigInt(s.inside) + BigInt(s.leaving.lamports)).toString() }), pendingExits: s.leaving.count };
    },
    async zcc_getExits() { return [...(await layer.ledger()).state.exits].map(([id, e]) => ({ id, to: e.to, lamports: e.lamports.toString() })); },
    async zcc_getAnchor() {
      const s = await layer.status();
      if (!s.anchor) throw new RpcError(ERR.anchor, "No block hash is written on Solana yet.");
      return s.anchor;
    },
    async zcc_getToken() {
      const s = await layer.status();
      if (!s.token) throw new RpcError(ERR.token, "This layer carries no token.");
      return { ...s.token, insideAmount: units(s.token.inside, s.token.decimals) + " " + s.token.symbol };
    },
    async zcc_getQuantum() { const s = await layer.status(); return { ...s.quantum, publicKeyBytes: Q.PUBLIC_KEY_BYTES, signatureBytes: Q.SIGNATURE_BYTES, address: "zcq1…" }; },
    async zcc_estimateExit(params) {
      const [amount] = want(params, 1);
      if (!/^[1-9]\d{0,18}$/.test(String(amount))) throw new RpcError(ERR.params, "Give the amount in lamports, a whole number above zero.");
      const n = BigInt(amount);
      if (n < L.MIN_EXIT) throw new RpcError(ERR.params, "An exit must be at least " + L.MIN_EXIT + " lamports (0.001 SOL).");
      return { lamports: n.toString(), networkFeeLamports: L.EXIT_FEE.toString(), protocolFeeLamports: "0", paidOnSolanaLamports: (n - L.EXIT_FEE).toString(), paidOnSolana: sol(n - L.EXIT_FEE) + " SOL" };
    },
    async zcc_readAddress(params) { const [text] = want(params, 1); return readAddress(text); },
    async zcc_getPayment(params) {
      const [signature] = want(params, 1);
      if (typeof signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(signature)) throw new RpcError(ERR.params, "Give one Solana transaction signature.");
      const p = await readPayment(signature);
      if (!p.found) throw new RpcError(ERR.transaction, "Solana does not know this signature (yet).");
      return p;
    },
    async zcc_sendEntry(params) {
      const [entry] = want(params, 1);
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new RpcError(ERR.params, "One signed entry is expected.");
      try { return await layer.submit(entry); }
      catch (e) { if (e.code) throw new RpcError(ERR.refused, e.message, { code: e.code }); throw e; }
    },
  };

  async function one(msg, limited) {
    const id = msg && typeof msg === "object" && !Array.isArray(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null;
    const fail = (code, message, data) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") return fail(ERR.request, "A JSON-RPC call is expected: {\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"zcc_getLayer\",\"params\":[]}.");
    if (!Object.hasOwn(run, msg.method)) return fail(ERR.method, "Unknown method. zcc_methods lists them.");
    if (msg.params !== undefined && !Array.isArray(msg.params)) return fail(ERR.params, "params must be a list.");
    if (limited(msg.method === "zcc_sendEntry" ? "entries" : "lrpc")) return fail(ERR.slow, "Too many requests. Try again in a minute.");
    try { return { jsonrpc: "2.0", id, result: await run[msg.method](msg.params ?? []) }; }
    catch (e) {
      if (e && typeof e.rpc === "number") return fail(e.rpc, e.message, e.data);
      if (e && e.status) return fail(ERR.internal, e.message); // a Solana node that did not answer
      return fail(ERR.internal, "Something went wrong on our side.");
    }
  }
  // Returns the HTTP status and the JSON to send back.
  return async function rpc(body, limited) {
    if (body === null || body === undefined) return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: ERR.parse, message: "The body is not JSON." } } };
    if (Array.isArray(body)) {
      if (!body.length || body.length > MAX_BATCH) return { status: 400, body: { jsonrpc: "2.0", id: null, error: { code: ERR.request, message: "A batch holds 1 to " + MAX_BATCH + " calls." } } };
      const out = [];
      for (const m of body) out.push(await one(m, limited));
      return { status: 200, body: out };
    }
    const out = await one(body, limited);
    return { status: out.error && out.error.code === ERR.slow ? 429 : 200, body: out };
  };
}
